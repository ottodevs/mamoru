import type { Context } from 'hono'
import { approves, approvingSigner, proofKey } from '@mamoru/account/passkey-owner'
import { baseRegistry } from '@mamoru/registry'
import type { PasskeysOnSafe } from '@mamoru/account/security'
import type { AccountContext, Address, Hex } from '@mamoru/domain'
import type { AppEnv } from '../context.ts'
import type { Db } from '../env.ts'
import { apiError } from '../errors.ts'
import { missingSchema, readOpsFlagState, type OpsFlagState } from '../ops-flags.ts'
import { ownerRpcUrls, readOwnersTwice, type OwnersRead } from './safe-owners.ts'
import { ownersOf, type AccountRow } from './store.ts'

// otto/mamoru#613 (spec 018 RC-02, RC-07, RC-08): which passkeys of an account may approve, and where.
//
// The Worker knows an account's passkeys by credential id: the one it was created with, its second passkeys, and the one
// a recovery installed. An approval names the credential that answered; the Worker turns it into that passkey's key and
// puts the key, never an owner address, in the context it signs for the operator (AccountContext.approver). The operator
// decides from the chain whether that key approves on that Safe (RC-03). A credential that is none of the account's is
// refused here, before the operator is called.
//
// Behind the /ops flags: with second_passkey_live off nothing here says anything and every request is what it was. With
// it on, any passkey of the account may cancel a recovery; every other approval by a passkey that is not the creation one
// also needs approve_any_passkey for that account, the same two rules the operators apply.

const BASE = 8453
const CREDENTIAL_ID = /^[A-Za-z0-9_-]{16,1366}$/

/** The header a prepare carries with the credential this device signed in with: a hint of who will approve, never proof. */
export const PASSKEY_HINT_HEADER = 'x-mamoru-passkey'

export type AccountPasskey = { kind: 'creation' | 'second' | 'recovery'; credentialId: string; x: Hex; y: Hex }
export type ApproverKey = NonNullable<AccountContext['approver']>

/**
 * Whether second passkeys are live, for a gate that must not fail open: a flags table that is missing is off; any other
 * failure throws. Until migration 0055 is applied the flag has nothing to work with and is off too.
 */
export async function secondPasskeyLive(db: Db): Promise<boolean> {
  if (!(await readOpsFlagState(db)).flags.second_passkey_live) return false
  try {
    await db.prepare('SELECT (SELECT session_epoch FROM accounts LIMIT 1) AS a, (SELECT sign_count FROM second_passkeys LIMIT 1) AS b').first()
    return true
  } catch (e) {
    if (!missingSchema(e)) throw e
    console.error('second_passkey_live is on without migration 0055: read as off')
    return false
  }
}

/** approve_any_passkey for the account of `row`, read as the operators read it: a list naming the home covers its Safes elsewhere. */
export function approvesAny(state: OpsFlagState, row: Pick<AccountRow, 'account_key' | 'address'>): boolean {
  const scope = state.scopedFlags.approve_any_passkey
  if (scope === null) return state.flags.approve_any_passkey
  const key = row.account_key.toLowerCase()
  return !!scope && [key, key.split('@')[0]!, row.address.toLowerCase()].some((k) => scope.includes(k))
}

const creationOf = (row: AccountRow): AccountPasskey => ({ kind: 'creation', credentialId: row.passkey_credential_id, x: row.passkey_x, y: row.passkey_y })

/**
 * The account's passkeys, the creation one first. A recovery's counts once its account is bound to it (`bound_at`): until
 * then the recovery is not done. An id that is there twice keeps its first key only; sign-in refuses such an id.
 */
export async function passkeysOf(db: Db, home: AccountRow): Promise<AccountPasskey[]> {
  const read = async (kind: 'second' | 'recovery', sql: string): Promise<AccountPasskey[]> => {
    try {
      const r = await db.prepare(sql).bind(home.account_key).all<{ credential_id: string; x: Hex; y: Hex }>()
      return r.results.map((p) => ({ kind, credentialId: p.credential_id, x: p.x, y: p.y }))
    } catch (e) {
      if (!missingSchema(e)) throw e
      return []
    }
  }
  const all = [
    creationOf(home),
    ...(await read('second', 'SELECT credential_id, x, y FROM second_passkeys WHERE account_key = ? ORDER BY created_at, proxy')),
    ...(await read('recovery', 'SELECT credential_id, passkey_x AS x, passkey_y AS y FROM guardian_recovery_challenges WHERE account_key = ? AND new_owner IS NOT NULL AND bound_at IS NOT NULL ORDER BY bound_at DESC LIMIT 1')),
  ]
  return all.filter((p, i) => all.findIndex((q) => q.credentialId === p.credentialId) === i)
}

/** RC-09: whether anything but this account's own passkey `proxy` names the credential: another account, a sign-up, a recovery. */
export async function credentialElsewhere(db: Db, accountKey: string, proxy: Address, credentialId: string): Promise<boolean> {
  const r = await db
    .prepare(
      `SELECT EXISTS (SELECT 1 FROM accounts WHERE passkey_credential_id = ?) OR EXISTS (SELECT 1 FROM onboarding_pending WHERE passkey_credential_id = ?)
        OR EXISTS (SELECT 1 FROM guardian_recovery_challenges WHERE credential_id = ? AND new_owner IS NOT NULL)
        OR EXISTS (SELECT 1 FROM second_passkeys WHERE credential_id = ? AND NOT (account_key = ? AND lower(proxy) = ?)) AS taken`,
    )
    .bind(credentialId, credentialId, credentialId, credentialId, accountKey, proxy.toLowerCase())
    .first<{ taken: number }>()
  return r?.taken !== 0
}

/** The Base account of a row: itself, or the account whose Safe on another network the row is. */
async function homeOf(db: Db, row: AccountRow): Promise<AccountRow> {
  if (row.chain_id === BASE) return row
  return (await db.prepare('SELECT * FROM accounts WHERE account_key = ? AND user_id = ? AND chain_id = ?').bind(row.account_key.split('@')[0]!, row.user_id, BASE).first<AccountRow>()) ?? row
}

/** Who may approve one request of one Safe's row; null: the flag is off, and the request is what it always was. */
export type Approvals = { row: AccountRow; passkeys: AccountPasskey[]; hint: string | null }

/**
 * `cancel`: the cancel of a recovery, which any passkey of the account may approve. `owner`: everything else. A flags read
 * that fails answers null: the creation passkey alone, as before the flag.
 */
export async function approvalsOf(c: Context<AppEnv>, row: AccountRow, what: 'cancel' | 'owner'): Promise<Approvals | null> {
  try {
    const state = await readOpsFlagState(c.env.DB)
    if (!state.flags.second_passkey_live) return null
    const home = await homeOf(c.env.DB, row)
    const any = what === 'cancel' || approvesAny(state, row)
    const hint = c.req.header(PASSKEY_HINT_HEADER)
    return { row, passkeys: any ? await passkeysOf(c.env.DB, home) : [creationOf(home)], hint: hint && CREDENTIAL_ID.test(hint) ? hint : null }
  } catch (e) {
    console.error('approving passkeys read failed', e instanceof Error ? e.message : String(e))
    return null
  }
}

/** What goes in the signed context: a key and nothing else; the creation passkey is not named, as in every request before. */
const approverOf = (p: AccountPasskey): ApproverKey | undefined => (p.kind === 'creation' ? undefined : { x: p.x, y: p.y })

/**
 * RC-02: the key of the credential an approval names. None named (an older app): the creation passkey. One that is not of
 * this account, or that may not approve this yet, is refused here with one answer.
 */
export function approverNamed(c: Context<AppEnv>, a: Approvals | null, credentialId: unknown): ApproverKey | undefined | Response {
  if (!a || credentialId === undefined || credentialId === null) return undefined
  const p = a.passkeys.find((k) => k.credentialId === credentialId)
  if (p) return approverOf(p)
  console.log(`approval refused for ${a.row.account_key}: the credential named is not one that approves for it`)
  return apiError(c, 409, 'This passkey cannot approve for your account. Nothing was sent. Approve with another one.', 'SIGNER_NOT_OWNER')
}

/** The credential named by a submit's body, as forwarded; undefined when it names none or is not JSON (the operator refuses that). */
export function credentialNamed(body: string): unknown {
  try {
    return (JSON.parse(body) as { credentialId?: unknown } | null)?.credentialId
  } catch {
    return undefined
  }
}

type Answer = { status: number; text: string }

/** The operator said this passkey does not approve on that Safe: another one of the account may. */
function refusedPasskey(r: Answer): boolean {
  if (r.status !== 409) return false
  try {
    const code = (JSON.parse(r.text) as { code?: unknown }).code
    return code === 'SIGNER_NOT_OWNER' || code === 'SIGNER_FACTORY_MISSING'
  } catch {
    return false
  }
}

/**
 * A prepare, asked for the passkey most likely to approve it: the one this device signed in with, then the creation one,
 * then the others, until the operator finds one that approves on that Safe. `by`: that passkey. When none does, the first
 * refusal is the answer. With the flag off, one call as before.
 */
export async function prepareFor<R extends Answer>(a: Approvals | null, call: (approver: ApproverKey | undefined) => Promise<R | Response>): Promise<{ r: R | Response; by: AccountPasskey | null }> {
  if (!a) return { r: await call(undefined), by: null }
  const order = [...a.passkeys].sort((p, q) => Number(q.credentialId === a.hint) - Number(p.credentialId === a.hint))
  let first: R | null = null
  for (const p of order) {
    const r = await call(approverOf(p))
    if (r instanceof Response || !refusedPasskey(r)) return { r, by: p }
    first ??= r
  }
  return { r: first!, by: null }
}

/** The approvals of a removal of `owner` from a Safe with `owners`: the passkey that goes does not approve it. */
export function withoutOwner(a: Approvals | null, owners: readonly Address[], owner: Address): Approvals | null {
  const creation = a && proofKey(a.passkeys[0])
  if (!a || !creation) return a
  const passkeys = a.passkeys.filter((p) => {
    const key = proofKey(p)
    return !key || !approves(approvingSigner(creation, key, owners, baseRegistry), [owner])
  })
  return passkeys.length ? { ...a, passkeys } : a
}

/** The passkeys of `passkeys` that approve on a Safe read as `read`, for the account created as `home`. */
function approving(home: AccountRow, passkeys: readonly AccountPasskey[], read: OwnersRead): { passkey: AccountPasskey; owner: Address }[] {
  const creation = proofKey({ x: home.passkey_x, y: home.passkey_y })
  if (read.kind === 'unread' || !creation) return []
  const owners = read.kind === 'safe' ? read.owners : ownersOf(home)
  return passkeys.flatMap((passkey) => {
    const key = proofKey(passkey)
    const signer = key && approvingSigner(creation, key, owners, baseRegistry)
    // RC-05: a proxy signs only where the factory that creates it is.
    return signer && approves(signer, owners) && (signer.kind === 'shared' || read.factory) ? [{ passkey, owner: signer.address }] : []
  })
}

/**
 * RC-07: a prepared approval with `credentialIds`, the credentials that can approve on its Safe now, for the passkey prompt:
 * the one the operator just accepted, then every other one the Worker reads as an owner there. The Safe and its chain are
 * the answer's own. A read that fails leaves the accepted one alone.
 */
export async function withCredentials(c: Context<AppEnv>, a: Approvals | null, by: AccountPasskey | null, prepared: unknown): Promise<unknown> {
  if (!a || !by || typeof prepared !== 'object' || prepared === null) return prepared
  const { ownerTx } = prepared as { ownerTx?: unknown }
  if (typeof ownerTx === 'object' && ownerTx !== null) return { ...prepared, ownerTx: await withCredentials(c, a, by, ownerTx) }
  const { safe, chainId } = prepared as { safe?: unknown; chainId?: unknown }
  const ids = [by.credentialId]
  if (a.passkeys.length > 1 && typeof safe === 'string' && typeof chainId === 'number') {
    const home = await homeOf(c.env.DB, a.row)
    const read = await readOwnersTwice(c.var.chainFetch, ownerRpcUrls(c.env, chainId), chainId, safe as Address)
    for (const s of approving(home, a.passkeys, read)) if (!ids.includes(s.passkey.credentialId)) ids.push(s.passkey.credentialId)
  }
  return { ...prepared, credentialIds: ids }
}

/** withCredentials over an operator's 200, as text; anything that is not an object passes as it came. */
export async function answerWithCredentials<R extends Answer>(c: Context<AppEnv>, a: Approvals | null, by: AccountPasskey | null, r: R): Promise<R> {
  if (!a || !by || r.status !== 200) return r
  try {
    return { ...r, text: JSON.stringify(await withCredentials(c, a, by, JSON.parse(r.text))) }
  } catch (e) {
    console.error('approving credentials not added', e instanceof Error ? e.message : String(e))
    return r
  }
}

/**
 * The owner this request's passkey is, as far as it says (the hint, else the creation passkey): what cannot be removed with
 * it. Null with the flag off, or when nothing says so: the caller keeps the shared signer. The operator checks the passkey
 * that signs again, at the submit.
 */
export function hintedOwner(a: Approvals | null, owners: readonly Address[]): Address | null {
  if (!a) return null
  const creation = proofKey(a.passkeys[0])
  const key = proofKey(a.passkeys.find((p) => p.credentialId === a.hint) ?? a.passkeys[0])
  return creation && key && approvingSigner(creation, key, owners, baseRegistry).address
}

/**
 * RC-07, RC-08: for the Security panel. `perSafe`: on each Safe of the account, the passkeys that can approve there now.
 * `counted`: the owners (lowercase) that are a passkey able to approve on every one of them, so each counts as a way to
 * sign; one that is missing on a Safe, or on one that could not be read, does not. Null while the flag is off.
 */
export async function approvingPasskeys(c: Context<AppEnv>, home: AccountRow): Promise<{ perSafe: PasskeysOnSafe[]; counted: Set<string> } | null> {
  const db = c.env.DB
  try {
    const state = await readOpsFlagState(db)
    if (!state.flags.second_passkey_live) return null
    const { results: rows } = await db.prepare('SELECT * FROM accounts WHERE user_id = ? AND account_key != ? AND chain_id != ? ORDER BY chain_id, created_at').bind(home.user_id, home.account_key, BASE).all<AccountRow>()
    const elsewhere = rows.filter((r) => r.account_key.split('@')[0] === home.account_key)
    const passkeys = await passkeysOf(db, home)
    if (passkeys.length < 2 || ![home, ...elsewhere].every((r) => approvesAny(state, r))) return { perSafe: [], counted: new Set() }
    // The Safe on Ethereum is at the home's address and has no row; once an owner change was prepared there, it exists.
    const onEthereum = !!(await db.prepare('SELECT 1 AS k FROM backup_follow_holds WHERE account_key = ? AND chain_id = 1').bind(home.account_key).first<{ k: number }>())
    const safes = [...[home, ...elsewhere].map((r) => ({ chainId: r.chain_id, safe: r.address, known: r !== home && !r.remote_json })), { chainId: 1, safe: home.address, known: onEthereum }]
    const reads = await Promise.all(
      // A row of the account says its Safe is there, unless it is the V4 remote's, created by its first use.
      safes.map(async (s) => {
        const read = await readOwnersTwice(c.var.chainFetch, ownerRpcUrls(c.env, s.chainId), s.chainId, s.safe)
        return { ...s, read: read.kind === 'none' && s.known ? ({ kind: 'unread' } as const) : read }
      }),
    )
    // No Safe there: nothing to approve.
    const there = reads.filter((s, i) => i === 0 || s.read.kind !== 'none').map((s) => ({ ...s, can: approving(home, passkeys, s.read) }))
    const onHome = there[0]!.can
    return {
      perSafe: there.filter((s) => s.read.kind !== 'unread').map((s) => ({ chainId: s.chainId, passkeys: s.can.map((p) => ({ owner: p.owner.toLowerCase(), credentialId: p.passkey.credentialId })) })),
      counted: new Set(onHome.filter((p) => there.every((s) => s.can.some((q) => q.passkey === p.passkey))).map((p) => p.owner.toLowerCase())),
    }
  } catch (e) {
    // Nothing is counted on a guess.
    console.error('approving passkeys not read', e instanceof Error ? e.message : String(e))
    return { perSafe: [], counted: new Set() }
  }
}
