import { allFlagsOff, ENV_SCOPED_ACCOUNT_FLAGS, KEPT_LIST_FLAGS, NAMED_ACCOUNT_FLAGS, OPS_FLAGS, SCOPABLE_FLAGS, type OpsFlagName } from '@mamoru/policy'
import type { Db } from './env.ts'

/**
 * Runtime flags set from /ops (mamoru-astro), D1-backed (migrations/d1/0012_ops_flags.sql). Append-only: a flag's
 * current value is its newest row; no row ever means off. Replaces the env-var gating the yield ledger used
 * before (otto/mamoru#129): see apps/mamoru-app/src/worker.ts and apps/mamoru-operator/src/boot.ts.
 */

type FlagRow = { flag: string; enabled: number; accounts?: string | null }

/** A table or column a migration not applied yet would have added. */
export const missingSchema = (e: unknown) => /no such (table|column)/i.test(e instanceof Error ? e.message : String(e))

/** otto/mamoru#217: the flags that honor an account scope (`scopable` in packages/policy/src/ops-flags.ts). Every other flag ignores the `accounts` column. */
export { SCOPABLE_FLAGS }

/** Column value meaning "everyone", explicit. NULL means "carry the previous row's scope" (see effectiveScope). */
export const SCOPE_EVERYONE = '*'

/** The account a scoped flag is asked for: its key, its Safe and, for the recovery flags, its environment (accounts.env). */
export type AccountScopeRef = { accountKey: string; address?: string | null; env?: string | null }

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
 * never silently widens a scoped flag. No scope ever set: everyone. A flag of NAMED_ACCOUNT_FLAGS: only the accounts its newest row
 * names, else off. One of KEPT_LIST_FLAGS: the accounts of its newest row that names some or turns it off (then an empty list);
 * absent without rows or without the column.
 *
 * otto/mamoru#613: `second_passkey_live` on without its schema (secondPasskeySchema) reads as off here, so everyone has one
 * reading of it: sign-in, approvals, the flags that need it (scopedOn) and what the operators are sent.
 */
export async function readOpsFlagState(db: Db): Promise<OpsFlagState> {
  const out = allOff()
  let rows: FlagRow[]
  try {
    rows = (await db.prepare(`SELECT flag, enabled, accounts FROM ops_flag_changes ORDER BY id`).all<FlagRow>()).results
  } catch (e) {
    if (!missingSchema(e)) throw e
    try {
      rows = (await db.prepare(`SELECT flag, enabled FROM ops_flag_changes ORDER BY id`).all<FlagRow>()).results
    } catch (e2) {
      if (missingSchema(e2)) return out
      throw e2
    }
  }
  const latest = new Map<string, FlagRow>()
  const scope = new Map<string, FlagScope>()
  for (const r of rows) {
    if (!(r.flag in OPS_FLAGS)) continue
    if (KEPT_LIST_FLAGS.includes(r.flag as OpsFlagName)) {
      const named = r.enabled === 1 ? namedIn(r.accounts) : []
      if (r.accounts !== undefined && (named.length || r.enabled !== 1 || !out.scopedFlags[r.flag as OpsFlagName])) out.scopedFlags[r.flag as OpsFlagName] = named
      continue
    }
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
    if (NAMED_ACCOUNT_FLAGS.includes(name)) {
      // otto/mamoru#615: the accounts this very change names, or it is off.
      const named = namedIn(r.accounts)
      if (named.length) out.scopedFlags[name] = named
      continue
    }
    const s = scope.get(flag) ?? null
    out.flags[name] = s === null
    out.scopedFlags[name] = s
  }
  if (out.flags.second_passkey_live) out.flags.second_passkey_live = await secondPasskeySchema(db)
  return out
}

/** The accounts a change names one by one: never everybody nor an environment. */
const namedIn = (accounts: unknown) => parseScope(accounts).filter((x) => ![SCOPE_EVERYONE, 'prod', 'beta'].includes(x))

/** The triggers of migration 0056: one credential id, one account, refused by D1 itself. */
const CREDENTIAL_GUARDS = [
  'accounts_credential_once',
  'accounts_credential_once_update',
  'onboarding_pending_credential_once',
  'onboarding_pending_credential_once_update',
  'second_passkeys_credential_once',
  'second_passkeys_credential_once_update',
  'second_passkeys_verified_kept',
  'guardian_recovery_credential_once',
  'guardian_recovery_credential_once_update',
]

/**
 * Whether migrations 0055 and 0056 are applied, all of them: without them the flag has nothing to work with, for sign-in,
 * sessions, approvals and the count of signers alike. The way back of 0056 leaves its column, so the view and each trigger
 * are asked for as well: without one of them D1 would take a credential id named twice, whether the way back stopped halfway
 * or the trigger was dropped by hand. Asked of the schema, so an empty table answers the same. Any other failure throws.
 */
async function secondPasskeySchema(db: Db): Promise<boolean> {
  try {
    const there = await db
      .prepare(`SELECT a.session_epoch, a.session_owners, a.session_owners_block, p.sign_count, p.verified_at, p.backup_eligible, p.backed_up, (SELECT credential_id FROM credential_names LIMIT 0) AS named,
        (SELECT COUNT(*) FROM sqlite_schema WHERE type = 'trigger' AND name IN (${CREDENTIAL_GUARDS.map(() => '?').join(', ')})) AS guards
        FROM (SELECT 1) LEFT JOIN accounts a ON 0 LEFT JOIN second_passkeys p ON 0`)
      .bind(...CREDENTIAL_GUARDS)
      .first<{ guards: number }>()
    if (there?.guards === CREDENTIAL_GUARDS.length) return true
    console.error('second_passkey_live is on without every trigger of migration 0056: read as off')
    return false
  } catch (e) {
    if (!missingSchema(e)) throw e
    console.error('second_passkey_live is on without migrations 0055 and 0056: read as off')
    return false
  }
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
export async function depositFirstFor(db: Db, account: AccountScopeRef): Promise<boolean> {
  return accountFlagFor(db, 'deposit_first_empty', account)
}

/** otto/mamoru#475: whether this account gets the REPORT action and its PDF. Same rule as depositFirstFor. */
export async function userReportFor(db: Db, account: AccountScopeRef): Promise<boolean> {
  return accountFlagFor(db, 'user_report', account)
}

/** An account-scoped app flag: on for everyone, or on with the account's key or Safe address in its scope; a failed read is off. */
async function accountFlagFor(db: Db, flag: OpsFlagName, account: AccountScopeRef): Promise<boolean> {
  return (await accountFlagsFor(db, [flag], account))[flag] ?? false
}

/** Several account-scoped app flags from one read of the flags table (the session asks for two). */
export async function accountFlagsFor<F extends OpsFlagName>(db: Db, flags: readonly F[], account: AccountScopeRef): Promise<Partial<Record<F, boolean>>> {
  let state: OpsFlagState
  try {
    state = await readOpsFlagState(db)
  } catch (e) {
    console.error('ops flags read failed', e instanceof Error ? e.message : String(e))
    return {}
  }
  return Object.fromEntries(flags.map((f) => [f, scopedOn(state, f, account)])) as Partial<Record<F, boolean>>
}

export function scopedOn(state: OpsFlagState, flag: OpsFlagName, account: AccountScopeRef): boolean {
  // otto/mamoru#613 (spec 018 RC-50): without these two the passkey a recovery installs could neither sign in nor approve.
  // The operator's inScope reads it the same way.
  if (flag === 'guardian_recovery' && !(state.flags.second_passkey_live && scopedOn(state, 'approve_any_passkey', account))) return false
  if (state.flags[flag]) return true
  const scope = state.scopedFlags[flag]
  if (!scope) return false
  if (scope.includes(account.accountKey.toLowerCase()) || (!!account.address && scope.includes(account.address.toLowerCase()))) return true
  // otto/mamoru#493: `beta` in the scope of a recovery flag covers every beta account. Only `beta`, as in the operator: a
  // `prod` the Worker honored and the operator did not would open a route the operator then refuses.
  return ENV_SCOPED_ACCOUNT_FLAGS.includes(flag) && account.env === 'beta' && scope.includes('beta')
}

/**
 * otto/mamoru#497: which accounts of `env` may start a recovery with its recovery file there, from one read of the flags. On prod
 * only while the flag is on for everyone; on beta also those named one by one, by account key or Safe address. Null when it is
 * offered to nobody there, or the flags cannot be read: closed.
 */
export async function guardianRecoveryOffered(db: Db, env: 'prod' | 'beta'): Promise<((account: AccountScopeRef) => boolean) | null> {
  let state: OpsFlagState
  try {
    state = await readOpsFlagState(db)
  } catch (e) {
    console.error('ops flags read failed', e instanceof Error ? e.message : String(e))
    return null
  }
  const open = state.flags.guardian_recovery || (env === 'beta' && !!state.scopedFlags.guardian_recovery?.length)
  if (!state.flags.second_passkey_live || !open) return null
  return (account) => account.env === env && scopedOn(state, 'guardian_recovery', account)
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
