import type { Context } from 'hono'
import { getAddress, isAddressEqual } from 'viem'
import { longestWaitSeconds } from '@mamoru/account/guardian'
import type { OwnerSet } from '@mamoru/account/guardian/recovery-alone'
import { recoveryTargetsOf, type RecoveryTarget, type RecoveryTargets } from '@mamoru/account/guardian/recovery-every'
import { registryFor } from '@mamoru/registry'
import type { Address } from '@mamoru/domain'
import type { AppEnv } from '../context.ts'
import type { Db } from '../env.ts'
import { missingSchema } from '../ops-flags.ts'
import type { AccountRow } from '../accounts/store.ts'
import { fundingRpcUrls } from '../accounts/chain-funding.ts'
import { readSafeOwners } from '../accounts/owner-set.ts'
import { ownerRpcUrls, readGuardiansTwice, readOwnersTwice, readRequestableTwice, readWaysInTwice } from '../accounts/safe-owners.ts'
import { sessionEpochOf } from '../accounts/session-owners.ts'
import type { AssertionBody, SigningKey } from '../auth/owner-assertion.ts'
import { checkClaims, decodeB64url, verifyP256, type Expected } from '../auth/webauthn.ts'
import { recoveryWaitOf } from './wait.ts'

// otto/mamoru#497: the account a recovered passkey signs in to. A recovery with the recovery file makes the new passkey's
// SafeWebAuthnSignerProxy the home Safe's one owner; the account row keeps the passkey it was created with (that key
// derives the address). The new passkey was named, with its credential id and key, by a prepare whose recovery-file
// text checked out (guardian_recovery_challenges), and proved there that it signs (`newPasskeyProof`). It signs in once
// the operator says the recovery is home ready (bound_at, written by recovery/state.ts alone, otto/mamoru#613). From then on
// the old passkey no longer signs in.

type RecoveryRow = { nonce: string; account_key: string; new_owner: string; credential_id: string; passkey_x: string; passkey_y: string; bound_at: string | null; checked_at: string | null; sign_count: number | null }

/**
 * The account a recovered credential signs in to, as stored (its passkey fields derive its address), the key that signs for it
 * now, and the epoch of its session, read before the recovery was found to be the latest one.
 */
export type Recovered = { account: AccountRow; key: SigningKey; epoch: number }

/** How long a bound recovered passkey signs in on its last owners read before the chain is read again. */
export const RECOVERED_OWNER_CHECK_MS = 10 * 60_000

/**
 * The account a recovered credential signs in to; null when no recovery named it, when more than one account's recovery did
 * (ambiguous: refused), when it is not the account's latest bound recovery, or when the home Safe's owners do not show its
 * proxy: read again at most every RECOVERED_OWNER_CHECK_MS, and a read that nobody answers past that refuses.
 */
export async function recoveredAccount(c: Context<AppEnv>, chainId: number, credentialId: string): Promise<Recovered | null> {
  const db = c.env.DB
  const rows = (
    await db
      .prepare('SELECT nonce, account_key, new_owner, credential_id, passkey_x, passkey_y, bound_at, checked_at, sign_count FROM guardian_recovery_challenges WHERE credential_id = ? AND new_owner IS NOT NULL AND used_at IS NOT NULL ORDER BY bound_at IS NULL, used_at DESC')
      .bind(credentialId)
      .all<RecoveryRow>()
  ).results
  if (!rows.length) return null
  if (new Set(rows.map((r) => r.account_key)).size > 1) {
    console.warn('signin: a recovered credential is named by recoveries of more than one account: refused')
    return null
  }
  const r = rows[0]!
  const row = await db.prepare('SELECT * FROM accounts WHERE account_key = ? AND chain_id = ? AND remote_json IS NULL').bind(r.account_key, chainId).first<AccountRow>()
  if (!row) return null
  const now = c.var.now()
  const proxy = getAddress(r.new_owner) as Address
  if (!r.bound_at) {
    console.log(`signin: the recovery of ${r.account_key} is not home ready yet; its passkey does not sign in`)
    return null
  }
  const epoch = await sessionEpochOf(db, row.user_id)
  const latest = await db.prepare('SELECT nonce FROM guardian_recovery_challenges WHERE account_key = ? AND bound_at IS NOT NULL ORDER BY bound_at DESC LIMIT 1').bind(r.account_key).first<{ nonce: string }>()
  if (latest?.nonce !== r.nonce) return null
  if (!r.checked_at || now.getTime() - Date.parse(r.checked_at) > RECOVERED_OWNER_CHECK_MS) {
    const owners = await readSafeOwners(c.var.chainFetch, fundingRpcUrls(c.env, chainId), row.address)
    if (!owners || !owners.some((o) => isAddressEqual(o, proxy))) return null
    await recoveredSeen(db, r.nonce, now.toISOString())
  }
  return { account: row, epoch, key: { x: r.passkey_x, y: r.passkey_y, count: r.sign_count ?? 0, advance: (n) => advanceRecoveredSignCount(db, r.nonce, n) } }
}

/** Keeps when the home's owners last showed the passkey of a bound recovery. */
export async function recoveredSeen(db: Db, nonce: string, at: string): Promise<void> {
  await db.prepare('UPDATE guardian_recovery_challenges SET checked_at = ? WHERE nonce = ? AND bound_at IS NOT NULL').bind(at, nonce).run()
}

/** The recovered credential's signature counter, kept on its recovery row (never the lost passkey's): only ever up. */
export async function advanceRecoveredSignCount(db: Db, nonce: string, count: number): Promise<boolean> {
  const r = await db.prepare('UPDATE guardian_recovery_challenges SET sign_count = ? WHERE nonce = ? AND COALESCE(sign_count, 0) < ? RETURNING nonce').bind(count, nonce, count).first<{ nonce: string }>()
  return r !== null
}

/** How long a finished recovery the operator never called home ready blocks the next one, after its own wait. */
export const UNBOUND_BLOCK_S = 7 * 86_400

/**
 * A finished recovery whose passkey cannot sign in yet: a recovery of this account that named a passkey, never bound,
 * whose proxy the home Safe holds as an owner now. While there is one, no new recovery starts (its holder, the real owner,
 * could not cancel it). 'unknown' when there are candidates and the chain cannot say.
 */
export async function unboundFinishedRecovery(c: Context<AppEnv>, row: AccountRow): Promise<boolean | 'unknown'> {
  const db = c.env.DB
  // Candidates: every recovery that named a passkey after the operator prepared it (the challenge row; also one whose
  // request's answer never reached the Worker), never bound, not lifted by ops, and prepared less than
  // UNBOUND_BLOCK_S after its own wait, which its challenge has (a row from before that column: the longest one accounts of the
  // chain have): one that is never bound must not lock the account for good (the next recovery waits too, and its passkey can cancel it if it still exists). One that names the passkey the account is bound to is
  // that same recovery, prepared twice: it signs in. The chain decides which of the others finished: its proxy is an owner now.
  const longest = longestWaitSeconds(registryFor(row.chain_id))
  const rows = (
    await db
      .prepare('SELECT new_owner FROM guardian_recovery_challenges WHERE account_key = ? AND new_owner IS NOT NULL AND used_at IS NOT NULL AND bound_at IS NULL AND unblocked_at IS NULL AND used_at + (COALESCE(wait_seconds, ?) + ?) * 1000 > ? AND lower(new_owner) NOT IN (SELECT lower(new_owner) FROM guardian_recovery_challenges WHERE account_key = ? AND new_owner IS NOT NULL AND bound_at IS NOT NULL)')
      .bind(row.account_key, longest, UNBOUND_BLOCK_S, c.var.now().getTime(), row.account_key)
      .all<{ new_owner: string }>()
  ).results
  if (!rows.length) return false
  const owners = await readSafeOwners(c.var.chainFetch, fundingRpcUrls(c.env, row.chain_id), row.address)
  if (!owners) return 'unknown'
  return rows.some((r) => owners.some((o) => isAddressEqual(o, getAddress(r.new_owner) as Address)))
}

/**
 * For an account's own credential at sign-in, in one statement (sign-in does the same work whatever the outcome): whether
 * the account was recovered to another passkey, and whether a recovery also names this credential (ambiguous).
 */
export async function ownCredentialState(db: Db, accountKey: string, credentialId: string): Promise<{ replaced: boolean; ambiguous: boolean }> {
  const r = await db
    .prepare('SELECT (SELECT COUNT(*) FROM guardian_recovery_challenges WHERE account_key = ? AND bound_at IS NOT NULL) AS replaced, (SELECT COUNT(*) FROM guardian_recovery_challenges WHERE credential_id = ? AND new_owner IS NOT NULL) AS named')
    .bind(accountKey, credentialId)
    .first<{ replaced: number; named: number }>()
  return { replaced: (r?.replaced ?? 0) > 0, ambiguous: (r?.named ?? 0) > 0 }
}

/**
 * otto/mamoru#613 (spec 018 RC-09): an account keeps this credential as its second passkey. A credential named twice signs
 * in to neither account, so nothing else may take it, whatever second_passkey_live says: one taken while it is off would
 * lock its owner out once it is on.
 */
export async function credentialOnSecondPasskey(db: Db, credentialId: string): Promise<boolean> {
  try {
    return !!(await db.prepare('SELECT 1 AS x FROM second_passkeys WHERE credential_id = ? LIMIT 1').bind(credentialId).first<{ x: number }>())
  } catch (e) {
    if (!missingSchema(e)) throw e
    return false
  }
}

/** A recovery names this credential as its new passkey: no account (or pending sign-up) may take it. */
export async function credentialOnRecovery(db: Db, credentialId: string): Promise<boolean> {
  return !!(await db.prepare('SELECT 1 AS x FROM guardian_recovery_challenges WHERE credential_id = ? AND new_owner IS NOT NULL LIMIT 1').bind(credentialId).first<{ x: number }>())
}

/**
 * Whether `credentialId` may be named as the new passkey of `accountKey`'s recovery: not an account's (or a pending
 * sign-up's) credential, not on
 * another account's recovery, and not a passkey this account was already recovered to. A retry of this account's own
 * recovery with the same passkey takes the name over from its earlier, unbound rows.
 */
export async function credentialFree(db: Db, accountKey: string, credentialId: string, nonce: string): Promise<boolean> {
  if (await db.prepare('SELECT 1 AS x FROM accounts WHERE passkey_credential_id = ? LIMIT 1').bind(credentialId).first<{ x: number }>()) return false
  if (await db.prepare('SELECT 1 AS x FROM onboarding_pending WHERE passkey_credential_id = ? LIMIT 1').bind(credentialId).first<{ x: number }>()) return false
  const other = await db.prepare('SELECT account_key, bound_at FROM guardian_recovery_challenges WHERE credential_id = ? AND new_owner IS NOT NULL AND nonce != ?').bind(credentialId, nonce).all<{ account_key: string; bound_at: string | null }>()
  return !other.results.some((r) => r.account_key !== accountKey || r.bound_at)
}

/**
 * Names the new passkey on the challenge row the prepare spent, once the operator answered: the account's earlier unbound
 * rows that named the same credential give the name up first (one row per credential, the partial unique index). False
 * when another request took it in between (the index refuses).
 */
export async function nameNewPasskey(db: Db, accountKey: string, nonce: string, p: { guardian: string; newOwner: string; credentialId: string; x: string; y: string; prepareId: string }): Promise<boolean> {
  // One batch, one transaction: if the second refuses (the unique index), the first did not happen either.
  try {
    await db.batch([
      db.prepare('UPDATE guardian_recovery_challenges SET new_owner = NULL WHERE account_key = ? AND credential_id = ? AND nonce != ? AND bound_at IS NULL').bind(accountKey, p.credentialId, nonce),
      db
        .prepare('UPDATE guardian_recovery_challenges SET guardian = ?, new_owner = ?, credential_id = ?, passkey_x = ?, passkey_y = ?, prepare_id = ? WHERE nonce = ?')
        .bind(p.guardian, p.newOwner, p.credentialId, p.x, p.y, p.prepareId, nonce),
    ])
    return true
  } catch {
    return false
  }
}

/**
 * otto/mamoru#613: the recovery that `attempt` (the nonce of its challenge) was asked with, by the row that has the name of its
 * passkey now: its own, or a later one of the account that was prepared with the same passkey and took the name over
 * (nameNewPasskey). A request whose answer was lost can land after that. Null: no such challenge, or it never named a passkey.
 * `overtaken`: a later recovery of the account is bound (state.ts), so this one opens nothing, bound before or not.
 */
export async function attemptOf(db: Db, attempt: string): Promise<{ nonce: string; account_key: string; new_owner: string; used_at: number; bound_at: string | null; overtaken: 0 | 1 } | null> {
  return db
    .prepare(
      `SELECT r.nonce, r.account_key, r.new_owner, r.used_at, r.bound_at,
         EXISTS (SELECT 1 FROM guardian_recovery_challenges l WHERE l.account_key = r.account_key AND l.bound_at IS NOT NULL AND l.used_at > r.used_at) AS overtaken
       FROM guardian_recovery_challenges a
       JOIN guardian_recovery_challenges r ON r.credential_id = a.credential_id AND r.new_owner IS NOT NULL AND r.account_key = a.account_key AND r.passkey_x = a.passkey_x AND r.passkey_y = a.passkey_y
       WHERE a.nonce = ?`,
    )
    .bind(attempt)
    .first()
}

/**
 * The Safes that the recovery of this challenge was asked for, as they were listed. Null: it was of the home alone. How a recovery
 * stands is asked every minute, of one with no list too, and must not wait for the column that has it: while the table has none, nor has any.
 */
export async function targetsKept(db: Db, nonce: string, account: Address): Promise<RecoveryTargets | null> {
  try {
    const r = await db.prepare('SELECT targets_json FROM guardian_recovery_challenges WHERE nonce = ?').bind(nonce).first<{ targets_json: string | null }>()
    return r?.targets_json ? recoveryTargetsOf(JSON.parse(r.targets_json), account) : null
  } catch (e) {
    if (missingSchema(e) || e instanceof SyntaxError) return null
    throw e
  }
}

/** The home's owners now, as two providers say; null while no two of them say it. */
export async function homeOwners(c: Context<AppEnv>, row: Pick<AccountRow, 'chain_id' | 'address'>): Promise<readonly Address[] | null> {
  const read = await readOwnersTwice(c.var.chainFetch, ownerRpcUrls(c.env, row.chain_id), row.chain_id, getAddress(row.address) as Address)
  return read.kind === 'safe' ? read.owners : null
}

/** The same with how many of them sign, of the same block. */
export async function homeOwnerSet(c: Context<AppEnv>, row: Pick<AccountRow, 'chain_id' | 'address'>): Promise<OwnerSet | null> {
  const read = await readWaysInTwice(c.var.chainFetch, ownerRpcUrls(c.env, row.chain_id), row.chain_id, getAddress(row.address) as Address)
  return read.kind === 'safe' ? { owners: read.owners, threshold: Number(read.threshold) } : null
}

/** Whether `owner` is one of them; null while that is not known. */
export async function ownsHome(c: Context<AppEnv>, row: Pick<AccountRow, 'chain_id' | 'address'>, owner: Address): Promise<boolean | null> {
  return (await homeOwners(c, row))?.some((o) => isAddressEqual(o, owner)) ?? null
}

/** The recovery module an account has on, the wait it fixes and its guardians. */
export type RecoveryOnSafe = { module: Address; waitSeconds: number; guardians: Address[] }

/**
 * otto/mamoru#615: the recovery module of the account's Safe, as two providers say. `none`: there is not exactly one on, so
 * nothing recovers it through Mamoru. `unread`: no two providers say the same, or nobody gives the module's code, which has its wait.
 */
export async function recoveryOnSafe(c: Context<AppEnv>, row: { chain_id: number; address: string }): Promise<RecoveryOnSafe | 'none' | 'unread'> {
  const read = await readGuardiansTwice(c.var.chainFetch, ownerRpcUrls(c.env, row.chain_id), row.chain_id, getAddress(row.address) as Address)
  if (read.kind === 'unread') return 'unread'
  const on = read.kind === 'safe' ? read.modules.filter((m) => m.on) : []
  if (on.length !== 1) return 'none'
  const { module, guardians } = on[0]!
  const waitSeconds = await recoveryWaitOf(c, row.chain_id, module)
  return waitSeconds === null ? 'unread' : { module, waitSeconds, guardians: [...guardians] }
}

/**
 * RC-20: the file signs only for the Safes where it is a guardian at that moment, and for the nonce that their module has. The operator says which
 * those are, so this Worker asks each chain itself: a signature for a nonce to come, or for a Safe that takes the file later, would be good on that
 * day. What is not so of the list, also when another network is not read; `unread` while two providers of one do not say the same and the rest is so.
 */
export async function notAsListed(c: Context<AppEnv>, targets: readonly RecoveryTarget[], guardian: Address): Promise<string | 'unread' | null> {
  const said = await Promise.all(targets.map((t) => readRequestableTwice(c.var.chainFetch, ownerRpcUrls(c.env, t.chainId), t.chainId, t.safe, t.module)))
  const why: string[] = []
  for (const [i, t] of targets.entries()) {
    const r = said[i]!
    if (r.kind === 'unread') continue
    if (r.kind === 'none') why.push(`chain ${t.chainId}: there is no such Safe or no such recovery module`)
    else if (!r.on || !r.guardians.some((g) => isAddressEqual(g, guardian))) why.push(`chain ${t.chainId}: the file is no guardian there now`)
    // Alone it opens nothing: its request would wait for a second guardian that nobody asks.
    else if (r.threshold !== 1n) why.push(`chain ${t.chainId}: a recovery there takes ${r.threshold} guardians`)
    else if (r.recoveryNonce !== BigInt(t.recoveryNonce)) why.push(`chain ${t.chainId}: its module is at nonce ${r.recoveryNonce}, not ${t.recoveryNonce}`)
  }
  return why.length ? why.join('; ') : said.some((r) => r.kind === 'unread') ? 'unread' : null
}

/**
 * The new passkey's proof that it signs, given at prepare: a WebAuthn assertion (navigator.credentials.get, user
 * verified) over the Worker's nonce, checked against the key it names. A key that was never kept by an authenticator
 * cannot make it, so a recovery can never install an owner nobody holds.
 */
export async function newPasskeyProof(raw: unknown, key: { x: string; y: string }, expected: Expected): Promise<boolean> {
  const p = raw as { authenticatorData?: unknown; clientDataJSON?: unknown; signature?: unknown } | null
  const authenticatorData = decodeB64url(p?.authenticatorData, 2048)
  const clientDataJSON = decodeB64url(p?.clientDataJSON, 4096)
  const signature = decodeB64url(p?.signature, 256)
  if (!authenticatorData || !clientDataJSON || !signature) return false
  const a: Omit<AssertionBody, 'credentialId'> = { authenticatorData, clientDataJSON, signature }
  const claims = await checkClaims(a, expected)
  if (claims.reason) return false
  return verifyP256(key, claims.signed, signature)
}
