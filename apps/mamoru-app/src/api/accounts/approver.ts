import type { Context } from 'hono'
import { isAddressEqual } from 'viem'
import { approves, approvingSigner, proofKey } from '@mamoru/account/passkey-owner'
import { address, baseRegistry } from '@mamoru/registry'
import type { PasskeysOnSafe } from '@mamoru/account/security'
import { isV4RemoteSpec } from '@mamoru/account/remote'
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
// Behind the /ops flags: with second_passkey_live off (or without migrations 0055 and 0056) nothing here says anything and every request is what it was. With
// it on, any passkey of the account may cancel a recovery; every other approval by a passkey that is not the creation one
// also needs approve_any_passkey for that account, the same two rules the operators apply.

const BASE = 8453
const SHARED = address('SafeWebAuthnSharedSigner', baseRegistry) as Address
const CREDENTIAL_ID = /^[A-Za-z0-9_-]{16,1366}$/

/** The header a prepare carries with the credential this device signed in with: a hint of who will approve, never proof. */
export const PASSKEY_HINT_HEADER = 'x-mamoru-passkey'

export type AccountPasskey = { kind: 'creation' | 'second' | 'recovery'; credentialId: string; x: Hex; y: Hex }
export type ApproverKey = NonNullable<AccountContext['approver']>

/**
 * The flags while second passkeys are live, else null. For gates that must not fail open: a flags table that is missing is
 * off; any other failure throws. Migrations 0055 and 0056 not applied read as off (readOpsFlagState), here and everywhere.
 */
async function liveState(db: Db): Promise<OpsFlagState | null> {
  const state = await readOpsFlagState(db)
  return state.flags.second_passkey_live ? state : null
}

export const secondPasskeyLive = async (db: Db): Promise<boolean> => (await liveState(db)) !== null

/** The home, as its owners were last kept (session-owners.ts), no longer has the passkey the account was created with. */
const firstGone = (home: Pick<AccountRow, 'session_owners'>): boolean => !!home.session_owners && !(JSON.parse(home.session_owners) as string[]).includes(SHARED.toLowerCase())

/**
 * approve_any_passkey for the account of `home` on the Safe of `row`, read as the operators read it: a list naming the home
 * by its key covers its Safes elsewhere. An account whose first passkey is gone is in scope whatever the flag says: nobody
 * could approve for it otherwise, so taking it off the list, or the flag off, would lock it.
 */
export function approvesAny(state: OpsFlagState, home: AccountRow, row: Pick<AccountRow, 'account_key' | 'address'> = home): boolean {
  if (firstGone(home)) return true
  const scope = state.scopedFlags.approve_any_passkey
  if (scope === null) return state.flags.approve_any_passkey
  const key = row.account_key.toLowerCase()
  return !!scope && [key, key.split('@')[0]!, row.address.toLowerCase()].some((k) => scope.includes(k))
}

/**
 * The scopes as the operators are told them (engine-settings.ts): with the accounts whose first passkey is gone in the one of
 * approve_any_passkey, so an operator accepts for them what `approvesAny` lets through here.
 */
export async function scopesForOperators(db: Db, state: OpsFlagState): Promise<OpsFlagState['scopedFlags']> {
  const scope = state.scopedFlags.approve_any_passkey
  if (!state.flags.second_passkey_live || scope === null) return state.scopedFlags
  try {
    const { results } = await db.prepare('SELECT account_key, session_owners FROM accounts WHERE session_owners IS NOT NULL AND chain_id = ?').bind(BASE).all<Pick<AccountRow, 'account_key' | 'session_owners'>>()
    const gone = results.filter(firstGone).map((r) => r.account_key.toLowerCase())
    return gone.length ? { ...state.scopedFlags, approve_any_passkey: [...new Set([...(scope ?? []), ...gone])] } : state.scopedFlags
  } catch (e) {
    if (!missingSchema(e)) throw e
    return state.scopedFlags
  }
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

/**
 * RC-09: whether anything but this account's own passkey `proxy` names the credential: another account, a sign-up, a
 * recovery. Asked whatever second_passkey_live says: an id named twice while it is off signs in to neither once it is on.
 */
export async function credentialElsewhere(db: Db, accountKey: string, proxy: Address, credentialId: string): Promise<boolean> {
  const named = async (sql: string, ...more: string[]): Promise<boolean> => {
    try {
      return (await db.prepare(sql).bind(credentialId, ...more).first()) !== null
    } catch (e) {
      if (!missingSchema(e)) throw e
      return false
    }
  }
  return (
    (await named('SELECT 1 AS x FROM accounts WHERE passkey_credential_id = ? LIMIT 1')) ||
    (await named('SELECT 1 AS x FROM onboarding_pending WHERE passkey_credential_id = ? LIMIT 1')) ||
    (await named('SELECT 1 AS x FROM guardian_recovery_challenges WHERE credential_id = ? AND new_owner IS NOT NULL LIMIT 1')) ||
    (await named('SELECT 1 AS x FROM second_passkeys WHERE credential_id = ? AND NOT (account_key = ? AND lower(proxy) = ?) LIMIT 1', accountKey, proxy.toLowerCase()))
  )
}

/** D1's own refusal of a credential id that something else names (migration 0056), whoever asked first. */
export const takenElsewhere = (e: unknown): boolean => /UNIQUE constraint failed/i.test(e instanceof Error ? e.message : String(e))

/** The block the home's owners are known at (session-owners.ts): an answer from before it is a provider that is behind. */
const sinceOf = (home: AccountRow): number => home.session_owners_block ?? 0

/** The Base account of a row: itself, or the account whose Safe on another network the row is. */
async function homeOf(db: Db, row: AccountRow): Promise<AccountRow> {
  if (row.chain_id === BASE) return row
  return (await db.prepare('SELECT * FROM accounts WHERE account_key = ? AND user_id = ? AND chain_id = ?').bind(row.account_key.split('@')[0]!, row.user_id, BASE).first<AccountRow>()) ?? row
}

/** A row of the account that is its V4 remote. A design-C Safe has a `remote_json` too, and exists since its row does (designCRow). */
function onV4Remote(row: AccountRow): boolean {
  if (!row.remote_json) return false
  try {
    return isV4RemoteSpec(JSON.parse(row.remote_json) as { policyId: string })
  } catch {
    return false
  }
}

/** Who may approve one request of one Safe's row; null: the flag is off, and the request is what it always was. */
export type Approvals = { row: AccountRow; creation: AccountPasskey; passkeys: AccountPasskey[]; hint: string | null }

/**
 * Who may approve could not be read. Thrown, not answered as "the creation passkey": with second_passkey_live on that is a
 * guess, and an approval another passkey signed would go to the operator as that one's. app.ts answers it, a 503.
 */
export class ApproversUnread extends Error {}

/** `cancel`: the cancel of a recovery, which any passkey of the account may approve. `owner`: everything else. */
export async function approvalsOf(c: Context<AppEnv>, row: AccountRow, what: 'cancel' | 'owner'): Promise<Approvals | null> {
  try {
    const state = await liveState(c.env.DB)
    if (!state) return null
    const home = await homeOf(c.env.DB, row)
    const creation = creationOf(home)
    const any = what === 'cancel' || approvesAny(state, home, row)
    const hint = c.req.header(PASSKEY_HINT_HEADER)
    return { row, creation, passkeys: any ? await passkeysOf(c.env.DB, home) : [creation], hint: hint && CREDENTIAL_ID.test(hint) ? hint : null }
  } catch (e) {
    throw new ApproversUnread(`approving passkeys not read: ${e instanceof Error ? e.message : String(e)}`)
  }
}

/** What goes in the signed context: a key and nothing else; the creation passkey is not named, as in every request before. */
const approverOf = (p: AccountPasskey): ApproverKey | undefined => (p.kind === 'creation' ? undefined : { x: p.x, y: p.y })

export const cannotApprove = (c: Context<AppEnv>) => apiError(c, 409, 'This passkey cannot approve for your account. Nothing was sent. Approve with another one.', 'SIGNER_NOT_OWNER')
/** RC-05, as the operator says it: the passkey owns the Safe on a network where nothing can check its signature yet. */
const noFactory = (c: Context<AppEnv>) => apiError(c, 409, 'This passkey cannot approve on this network yet. Nothing was sent. Approve with another one.', 'SIGNER_FACTORY_MISSING')

/**
 * RC-02: the key of the credential an approval names. None named (an older app): the creation passkey. One that is not of
 * this account, or that may not approve this yet, is refused here with one answer.
 */
export function approverNamed(c: Context<AppEnv>, a: Approvals | null, credentialId: unknown): ApproverKey | undefined | Response {
  if (!a || credentialId === undefined || credentialId === null) return undefined
  const p = a.passkeys.find((k) => k.credentialId === credentialId)
  if (p) return approverOf(p)
  console.log(`approval refused for ${a.row.account_key}: the credential named is not one that approves for it`)
  return cannotApprove(c)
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

/** The operator said this passkey does not approve on that Safe: another one of the account may. Null: any other answer. */
function refusedPasskey(r: Answer): 'SIGNER_NOT_OWNER' | 'SIGNER_FACTORY_MISSING' | null {
  if (r.status !== 409) return null
  try {
    const { code } = JSON.parse(r.text) as { code?: unknown }
    return code === 'SIGNER_NOT_OWNER' || code === 'SIGNER_FACTORY_MISSING' ? code : null
  } catch {
    return null
  }
}

/** The owner passkey `p` is on a Safe with `owners`, or null when it is none there. */
function ownerOn(creation: Pick<AccountPasskey, 'x' | 'y'>, p: AccountPasskey, owners: readonly Address[]): Address | null {
  const first = proofKey(creation)
  const key = proofKey(p)
  const signer = first && key && approvingSigner(first, key, owners, baseRegistry)
  return signer && approves(signer, owners) ? signer.address : null
}

/** The passkey this device signed in with first, then the creation one, then the others. */
const hintedFirst = (a: Approvals): AccountPasskey[] => [...a.passkeys].sort((p, q) => Number(q.credentialId === a.hint) - Number(p.credentialId === a.hint))

/**
 * A prepare, asked for the passkey most likely to approve it: the one this device signed in with, then the creation one,
 * then the others, until the operator finds one that approves on that Safe. `by`: that passkey. `owners`: that Safe's, when
 * the caller has read them: only the passkeys that own it are asked for. A refused prepare leaves nothing behind at the
 * operator (it looks at the key before it holds anything). When none approves, the refusal that says why wins: a passkey
 * that owns the Safe on a network with no factory yet (RC-05), else the first one, and `by` is null. With the flag off, one
 * call as before.
 */
export async function prepareFor<R extends Answer>(a: Approvals | null, call: (approver: ApproverKey | undefined) => Promise<R | Response>, owners?: readonly Address[]): Promise<{ r: R | Response; by: AccountPasskey | null }> {
  if (!a) return { r: await call(undefined), by: null }
  const order = hintedFirst(a)
  const own = owners ? order.filter((p) => ownerOn(a.creation, p, owners)) : order
  let refusal: R | null = null
  // None of them owns it as the caller read it: the operator, which reads it again, says so for one.
  for (const p of own.length ? own : order.slice(0, 1)) {
    const r = await call(approverOf(p))
    const why = r instanceof Response ? null : refusedPasskey(r)
    if (r instanceof Response || !why) return { r, by: own.length ? p : null }
    if (!refusal || why === 'SIGNER_FACTORY_MISSING') refusal = r
  }
  return { r: refusal!, by: null }
}

/**
 * The approvals of a removal of `owner` from a Safe with `owners`: when that owner is a passkey of the account, only the
 * others that own the Safe. With none left the caller refuses (removesItself): asking for the one that goes would be asking
 * it to remove itself.
 */
export function withoutOwner(a: Approvals | null, owners: readonly Address[], owner: Address): Approvals | null {
  if (!a) return null
  const goes = (p: AccountPasskey) => isOwner(a, p, owners, owner)
  if (!a.passkeys.some(goes)) return a
  return { ...a, passkeys: a.passkeys.filter((p) => !goes(p) && ownerOn(a.creation, p, owners)) }
}

/** `p` is `owner` on a Safe with `owners`. */
function isOwner(a: Approvals, p: AccountPasskey, owners: readonly Address[], owner: Address): boolean {
  const at = ownerOn(a.creation, p, owners)
  return at !== null && isAddressEqual(at, owner)
}

export const removesItself = (c: Context<AppEnv>) => apiError(c, 409, 'The passkey you sign in with cannot remove itself.', 'SIGNER_REMOVE_SELF')

/**
 * approverNamed for the submit of a removal of `owner`: the same rule as its prepare, on the passkey that did sign (none
 * named: the creation one). A prepare names a passkey by a hint, which the client chooses.
 */
export function approverOfRemoval(c: Context<AppEnv>, a: Approvals | null, owners: readonly Address[], owner: Address, credentialId: unknown): ApproverKey | undefined | Response {
  const signed = a?.passkeys.find((p) => p.credentialId === (credentialId ?? a.creation.credentialId))
  return a && signed && isOwner(a, signed, owners, owner) ? removesItself(c) : approverNamed(c, a, credentialId)
}

/** The owner that signed on a Safe with `owners`: the passkey of the credential an approval names (none: the creation one). */
export function ownerThatSigned(a: Approvals, owners: readonly Address[], credentialId: unknown): Address | null {
  const signed = a.passkeys.find((p) => p.credentialId === (credentialId ?? a.creation.credentialId))
  return signed ? ownerOn(a.creation, signed, owners) : null
}

/**
 * otto/mamoru#617: the credentials whose passkey approves for the account of `row` (`a`, asked for `owner`; null, the flag
 * is off: the creation one) and is an owner of its Safe with `owners`, this device's first. For an approval that is an
 * assertion and no transaction, so no operator says it.
 */
export function credentialsThatApprove(a: Approvals | null, row: AccountRow, owners: readonly Address[]): string[] {
  const creation = creationOf(row)
  return hintedFirst(a ?? { row, creation, passkeys: [creation], hint: null })
    .filter((p) => ownerOn(a?.creation ?? creation, p, owners))
    .map((p) => p.credentialId)
}

/**
 * The passkeys of `passkeys` that approve on a Safe read as `read`, for the account created as `home`. `created`: the owners
 * it will have when it is not deployed yet.
 */
function approving(home: AccountRow, passkeys: readonly AccountPasskey[], read: OwnersRead, created: readonly Address[] = ownersOf(home)): { passkey: AccountPasskey; owner: Address }[] {
  if (read.kind === 'unread') return []
  const owners = read.kind === 'safe' ? read.owners : created
  return passkeys.flatMap((passkey) => {
    const owner = ownerOn(creationOf(home), passkey, owners)
    // RC-05: a proxy signs only where the factory that creates it is.
    return owner && (isAddressEqual(owner, SHARED) || read.factory) ? [{ passkey, owner }] : []
  })
}

/**
 * otto/mamoru#613: the owners (lowercase) of one Safe of the account, read as `read`, that are a passkey able to approve there now.
 * None while second passkeys do not approve, unless `off`: then with the flags off too, as the Safe itself takes them. Null: the flags or
 * the passkeys could not be read.
 */
export async function approvingThere(db: Db, home: AccountRow, read: OwnersRead, off = false): Promise<Set<string> | null> {
  try {
    const flags = off ? null : await liveState(db)
    return new Set(off || (flags && approvesAny(flags, home)) ? approving(home, await passkeysOf(db, home), read).map((p) => p.owner.toLowerCase()) : [])
  } catch (e) {
    console.error('approving passkeys of a Safe not read', e instanceof Error ? e.message : String(e))
    return null
  }
}

/**
 * RC-07: a prepared approval with `credentialIds`, the credentials that can approve on its Safe now, for the passkey prompt:
 * the one the operator just accepted, then every other one the Worker reads as an owner there. The Safe and its chain are
 * the answer's own. A read that fails leaves the accepted one alone, and never an answer unsent: what was prepared may
 * already be held.
 */
export async function withCredentials(c: Context<AppEnv>, a: Approvals | null, by: AccountPasskey | null, prepared: unknown): Promise<unknown> {
  if (!a || !by || typeof prepared !== 'object' || prepared === null) return prepared
  const { ownerTx } = prepared as { ownerTx?: unknown }
  if (typeof ownerTx === 'object' && ownerTx !== null) return { ...prepared, ownerTx: await withCredentials(c, a, by, ownerTx) }
  const { safe, chainId } = prepared as { safe?: unknown; chainId?: unknown }
  const ids = [by.credentialId]
  try {
    if (a.passkeys.length > 1 && typeof safe === 'string' && typeof chainId === 'number') {
      const home = await homeOf(c.env.DB, a.row)
      const read = await readOwnersTwice(c.var.chainFetch, ownerRpcUrls(c.env, chainId), chainId, safe as Address, chainId === BASE ? sinceOf(home) : 0)
      for (const s of approving(home, a.passkeys, read)) if (!ids.includes(s.passkey.credentialId)) ids.push(s.passkey.credentialId)
    }
  } catch (e) {
    console.error('approving credentials not read', e instanceof Error ? e.message : String(e))
  }
  return { ...prepared, credentialIds: ids }
}

/**
 * Spec 024 (otto/mamoru#676): the credentials that can approve on the account's Safe `safe` on `chainId` now, this device's
 * first, for an approval that no operator has prepared yet. By the Worker's own read, so none when it cannot be read.
 */
export async function credentialsOn(c: Context<AppEnv>, a: Approvals, chainId: number, safe: Address): Promise<string[]> {
  const home = await homeOf(c.env.DB, a.row)
  const read = await readOwnersTwice(c.var.chainFetch, ownerRpcUrls(c.env, chainId), chainId, safe)
  return approving(home, hintedFirst(a), read).map((s) => s.passkey.credentialId)
}

/** withCredentials over an operator's 200, as text; anything that is not an object passes as it came. */
export async function answerWithCredentials<R extends Answer>(c: Context<AppEnv>, a: Approvals | null, by: AccountPasskey | null, r: R): Promise<R> {
  if (!a || !by || r.status !== 200) return r
  let prepared: unknown
  try {
    prepared = JSON.parse(r.text)
  } catch {
    return r
  }
  return { ...r, text: JSON.stringify(await withCredentials(c, a, by, prepared)) }
}

/**
 * RC-05, RC-07: the credentials that can approve on the account's V4 remote `remote`, for the one prepare whose operator does
 * not look at the key (the remote itself checks the signature, later). So nothing is offered on a guess: only a passkey that
 * is an owner there now, or is one of `created`, the owners it will have, while it is not deployed. A refusal otherwise.
 */
export async function credentialsOnRemote(c: Context<AppEnv>, a: Approvals, home: AccountRow, chainId: number, remote: Address, created: readonly Address[]): Promise<string[] | Response> {
  const read = await readOwnersTwice(c.var.chainFetch, ownerRpcUrls(c.env, chainId), chainId, remote)
  if (read.kind === 'unread') return apiError(c, 503, 'Your account on the other network could not be read just now. Nothing was signed. Try again in a minute.', 'CHAIN_UNREADABLE')
  const can = approving(home, hintedFirst(a), read, created)
  if (can.length) return can.map((s) => s.passkey.credentialId)
  // The same with the factory there: one that owns it and only waits for that.
  return approving(home, a.passkeys, { ...read, factory: true }, created).length ? noFactory(c) : cannotApprove(c)
}

/**
 * The owner this request's passkey is, as far as it says (the hint, else the creation passkey, else another that is one):
 * what cannot be removed with it. Null with the flag off, or when none is an owner: the caller keeps the shared signer. The
 * operator checks the passkey that signs again, at the submit.
 */
export function hintedOwner(a: Approvals | null, owners: readonly Address[]): Address | null {
  for (const p of a ? hintedFirst(a) : []) {
    const owner = ownerOn(a!.creation, p, owners)
    if (owner) return owner
  }
  return null
}

/**
 * RC-07, RC-08: for the Security panel. `perSafe`: on each Safe of the account, the passkeys that can approve there now.
 * `counted`: the owners (lowercase) that are a passkey able to approve on every one of them, so each counts as a way to
 * sign; one that is missing on a Safe, or on one that could not be read, does not. Null while the flag is off, or when it
 * cannot be read. `onHome`: the home's owners, when the caller has just read them; when only the creation passkey approves
 * for the account, that is said for the home alone, so the app does not take it for the one that signed in. `perSafe` null:
 * the account has no other passkey, and there is nothing to tell apart. `unread`: a Safe of the account, or its passkeys,
 * could not be read, so one that is not counted may be able to approve on all of them.
 */
export async function approvingPasskeys(c: Context<AppEnv>, home: AccountRow, onHome?: OwnersRead): Promise<{ perSafe: PasskeysOnSafe[] | null; counted: Set<string>; unread: boolean } | null> {
  const db = c.env.DB
  let state: OpsFlagState | null
  try {
    state = await liveState(db)
  } catch (e) {
    console.error('approving passkeys: flags not read', e instanceof Error ? e.message : String(e))
    return null
  }
  if (!state) return null
  const flags = state
  try {
    const { results: rows } = await db.prepare('SELECT * FROM accounts WHERE user_id = ? AND account_key != ? AND chain_id != ? ORDER BY chain_id, created_at').bind(home.user_id, home.account_key, BASE).all<AccountRow>()
    const elsewhere = rows.filter((r) => r.account_key.split('@')[0] === home.account_key)
    const passkeys = await passkeysOf(db, home)
    const named = (can: ReturnType<typeof approving>) => can.map((p) => ({ owner: p.owner.toLowerCase(), credentialId: p.passkey.credentialId }))
    if (passkeys.length < 2 || ![home, ...elsewhere].every((r) => approvesAny(flags, home, r))) {
      const one = onHome?.kind === 'safe' ? [{ chainId: BASE, passkeys: named(approving(home, [creationOf(home)], onHome)) }] : []
      return { perSafe: passkeys.length > 1 ? one : null, counted: new Set(), unread: false }
    }
    // The Safe on Ethereum is at the home's address and has no row; once an owner change was prepared there, it exists.
    const onEthereum = !!(await db.prepare('SELECT 1 AS k FROM backup_follow_holds WHERE account_key = ? AND chain_id = 1').bind(home.account_key).first<{ k: number }>())
    const safes = [...[home, ...elsewhere].map((r) => ({ chainId: r.chain_id, safe: r.address, known: r !== home && !onV4Remote(r) })), { chainId: 1, safe: home.address, known: onEthereum }]
    const reads = await Promise.all(
      // A row of the account says its Safe is there, unless it is the V4 remote's, created by its first use.
      safes.map(async (s, i) => {
        const read = (i === 0 && onHome) || (await readOwnersTwice(c.var.chainFetch, ownerRpcUrls(c.env, s.chainId), s.chainId, s.safe, i === 0 ? sinceOf(home) : 0))
        return { ...s, read: read.kind === 'none' && s.known ? ({ kind: 'unread' } as const) : read }
      }),
    )
    // No Safe there: nothing to approve.
    const there = reads.filter((s, i) => i === 0 || s.read.kind !== 'none').map((s) => ({ ...s, can: approving(home, passkeys, s.read) }))
    const atHome = there[0]!.can
    return {
      perSafe: there.filter((s) => s.read.kind !== 'unread').map((s) => ({ chainId: s.chainId, passkeys: named(s.can) })),
      counted: new Set(atHome.filter((p) => there.every((s) => s.can.some((q) => q.passkey === p.passkey))).map((p) => p.owner.toLowerCase())),
      unread: there.some((s) => s.read.kind === 'unread'),
    }
  } catch (e) {
    // Nothing is counted on a guess.
    console.error('approving passkeys not read', e instanceof Error ? e.message : String(e))
    return { perSafe: [], counted: new Set(), unread: true }
  }
}
