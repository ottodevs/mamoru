import { allFlagsOff, OPS_FLAGS, SCOPABLE_FLAGS, type OpsFlagName } from '@mamoru/policy'
import type { Db } from './env.ts'

/**
 * Runtime flags set from /ops (mamoru-astro), D1-backed (migrations/d1/0012_ops_flags.sql). Append-only: a flag's
 * current value is its newest row; no row ever means off. Replaces the env-var gating the yield ledger used
 * before (otto/mamoru#129): see apps/mamoru-app/src/worker.ts and apps/mamoru-operator/src/boot.ts.
 */

type FlagRow = { flag: string; enabled: number; accounts?: string | null }

const missingTable = (e: unknown) => /no such (table|column)/i.test(e instanceof Error ? e.message : String(e))

/** otto/mamoru#217: the flags that honor an account scope (`scopable` in packages/policy/src/ops-flags.ts). Every other flag ignores the `accounts` column. */
export { SCOPABLE_FLAGS }

/** Column value meaning "everyone", explicit. NULL means "carry the previous row's scope" (see effectiveScope). */
export const SCOPE_EVERYONE = '*'

/** Scope of an enabled scopable flag: null = everyone, a list = only those accounts (empty = nobody). */
export type FlagScope = string[] | null

export type OpsFlagState = {
  /** Booleans. A scoped flag reads FALSE here, so an operator that predates scopes sees it off (fail closed). */
  flags: Record<OpsFlagName, boolean>
  /** Enabled scopable flags only: null = everyone (explicit), list = only those accounts. Absent = not offered. */
  scopedFlags: Partial<Record<OpsFlagName, FlagScope>>
}

const allOff = (): OpsFlagState => ({ flags: allFlagsOff(), scopedFlags: {} })

/**
 * Every known flag, defaulted off; missing table (migration 0012 not applied yet) answers the same as no rows.
 * Missing `accounts` column (0021_ops_flag_accounts.sql not applied yet): no scopes, flags read as before, never an error.
 *
 * Scope of a scopable flag (otto/mamoru#217), from its rows in id order: the newest row's `accounts` when set (`*` =
 * everyone, else a list); when NULL it INHERITS the previous non-NULL scope, so an /ops flip (which writes NULL)
 * never silently widens a scoped flag. No scope ever set: everyone.
 */
export async function readOpsFlagState(db: Db): Promise<OpsFlagState> {
  const out = allOff()
  let rows: FlagRow[]
  try {
    rows = (await db.prepare(`SELECT flag, enabled, accounts FROM ops_flag_changes ORDER BY id`).all<FlagRow>()).results
  } catch (e) {
    if (!missingTable(e)) throw e
    try {
      rows = (await db.prepare(`SELECT flag, enabled FROM ops_flag_changes ORDER BY id`).all<FlagRow>()).results
    } catch (e2) {
      if (missingTable(e2)) return out
      throw e2
    }
  }
  const latest = new Map<string, FlagRow>()
  const scope = new Map<string, FlagScope>()
  for (const r of rows) {
    if (!(r.flag in OPS_FLAGS)) continue
    latest.set(r.flag, r)
    if (r.accounts !== null && r.accounts !== undefined) scope.set(r.flag, r.accounts.trim() === SCOPE_EVERYONE ? null : parseScope(r.accounts))
  }
  for (const [flag, r] of latest) {
    const on = r.enabled === 1
    const name = flag as OpsFlagName
    if (!SCOPABLE_FLAGS.includes(name)) {
      out.flags[name] = on
      continue
    }
    if (!on) continue
    const s = scope.get(flag) ?? null
    out.flags[name] = s === null
    out.scopedFlags[name] = s
  }
  return out
}

/**
 * otto/mamoru#495: whether a new account on this environment needs a proven second method. `second_method_required` is
 * scoped by environment (`prod`, `beta`), not by account: on for everyone, or on with this env in its scope.
 */
export async function secondMethodRequired(db: Db, env: 'prod' | 'beta'): Promise<boolean> {
  const state = await readOpsFlagState(db)
  if (state.flags.second_method_required) return true
  return state.scopedFlags.second_method_required?.includes(env) ?? false
}

/**
 * otto/mamoru#531: whether the sign-in screens of this environment tell production from beta. Scoped by environment like
 * second_method_required. A failed or slow read answers false: the hint is a nicety, never a reason for /api/config to fail.
 */
export async function signinEnvHint(db: Db, env: 'prod' | 'beta', timeoutMs = 1500): Promise<boolean> {
  return (await envFlagsFor(db, ['signin_env_hint'], env, timeoutMs)).signin_env_hint ?? false
}

/**
 * otto/mamoru#531, #520: the environment-scoped app flags /api/config carries, from one read: on for everyone, or on with
 * this environment in the flag's scope. A failed or slow read answers every flag off: never a reason for /api/config to fail.
 */
export async function envFlagsFor<F extends OpsFlagName>(db: Db, flags: readonly F[], env: 'prod' | 'beta', timeoutMs = 1500): Promise<Partial<Record<F, boolean>>> {
  try {
    // A slow D1 must not hold up /api/config (the SPA boots on it): past the timeout every flag is off.
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), timeoutMs)))
    const state = await Promise.race([readOpsFlagState(db), late]).finally(() => clearTimeout(timer))
    if (!state) return {}
    return Object.fromEntries(flags.map((f) => [f, state.flags[f] || (state.scopedFlags[f]?.includes(env) ?? false)])) as Partial<Record<F, boolean>>
  } catch (e) {
    console.error('ops flags read failed', e instanceof Error ? e.message : String(e))
    return {}
  }
}

/**
 * otto/mamoru#521: whether this account gets the deposit-first screen when it is empty. On for everyone, or on with the
 * account's key or Safe address in its scope. A failed read answers false: the screen it gates is a nicety, never a reason
 * for /api/session to fail.
 */
export async function depositFirstFor(db: Db, account: { accountKey: string; address?: string | null }): Promise<boolean> {
  return accountFlagFor(db, 'deposit_first_empty', account)
}

/** otto/mamoru#475: whether this account gets the REPORT action and its PDF. Same rule as depositFirstFor. */
export async function userReportFor(db: Db, account: { accountKey: string; address?: string | null }): Promise<boolean> {
  return accountFlagFor(db, 'user_report', account)
}

/** otto/mamoru#519: whether this account's vs. idle pill offers ETH, BTC and mix. Same rule as depositFirstFor. */
export async function vsBenchmarksFor(db: Db, account: { accountKey: string; address?: string | null }): Promise<boolean> {
  return accountFlagFor(db, 'vs_benchmarks', account)
}

/** otto/mamoru#519: on for anyone (everyone or a scope): the price store is kept only then. A failed read is off. */
export async function vsBenchmarksAnywhere(db: Db): Promise<boolean> {
  try {
    const s = await readOpsFlagState(db)
    return s.flags.vs_benchmarks || (s.scopedFlags.vs_benchmarks?.length ?? 0) > 0
  } catch {
    return false
  }
}

/** An account-scoped app flag: on for everyone, or on with the account's key or Safe address in its scope; a failed read is off. */
async function accountFlagFor(db: Db, flag: OpsFlagName, account: { accountKey: string; address?: string | null }): Promise<boolean> {
  return (await accountFlagsFor(db, [flag], account))[flag] ?? false
}

/** Several account-scoped app flags from one read of the flags table (the session asks for two). */
export async function accountFlagsFor<F extends OpsFlagName>(db: Db, flags: readonly F[], account: { accountKey: string; address?: string | null }): Promise<Partial<Record<F, boolean>>> {
  let state: OpsFlagState
  try {
    state = await readOpsFlagState(db)
  } catch (e) {
    console.error('ops flags read failed', e instanceof Error ? e.message : String(e))
    return {}
  }
  return Object.fromEntries(flags.map((f) => [f, scopedOn(state, f, account)])) as Partial<Record<F, boolean>>
}

function scopedOn(state: OpsFlagState, flag: OpsFlagName, account: { accountKey: string; address?: string | null }): boolean {
  if (state.flags[flag]) return true
  const scope = state.scopedFlags[flag]
  if (!scope) return false
  return scope.includes(account.accountKey.toLowerCase()) || (!!account.address && scope.includes(account.address.toLowerCase()))
}

/**
 * otto/mamoru#497: whether this account may start (and see) a recovery with its recovery file. On for everyone, or on with
 * the account's key or Safe address in its scope. A failed read answers false: closed.
 */
export async function guardianRecoveryFor(db: Db, account: { accountKey: string; address?: string | null }): Promise<boolean> {
  let state: OpsFlagState
  try {
    state = await readOpsFlagState(db)
  } catch (e) {
    console.error('ops flags read failed', e instanceof Error ? e.message : String(e))
    return false
  }
  if (state.flags.guardian_recovery) return true
  const scope = state.scopedFlags.guardian_recovery
  if (!scope) return false
  return scope.includes(account.accountKey.toLowerCase()) || (!!account.address && scope.includes(account.address.toLowerCase()))
}

export async function readOpsFlags(db: Db): Promise<Record<OpsFlagName, boolean>> {
  return (await readOpsFlagState(db)).flags
}

export function parseScope(raw: unknown): string[] {
  if (typeof raw !== 'string') return []
  const t = raw.trim()
  if (t.startsWith('{')) return []
  let items: unknown[]
  if (t.startsWith('[')) {
    try {
      const j: unknown = JSON.parse(t)
      if (!Array.isArray(j)) return []
      items = j
    } catch {
      return []
    }
    if (!items.every((x) => typeof x === 'string')) return []
  } else items = t.split(',')
  return (items as string[]).map((x) => x.trim().toLowerCase()).filter(Boolean)
}
