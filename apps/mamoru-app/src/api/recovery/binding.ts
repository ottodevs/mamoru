import type { Context } from 'hono'
import { decodeFunctionResult, encodeFunctionData, getAddress, isAddressEqual, type Hex } from 'viem'
import { RECOVERY_MODULE, RECOVERY_PERIOD_SECONDS, socialRecoveryModuleAbi } from '@mamoru/account/guardian'
import type { Address } from '@mamoru/domain'
import type { AppEnv } from '../context.ts'
import type { Db } from '../env.ts'
import { missingSchema } from '../ops-flags.ts'
import type { AccountRow } from '../accounts/store.ts'
import { fundingRpcUrls, rpc } from '../accounts/chain-funding.ts'
import { readSafeOwners } from '../accounts/owner-set.ts'
import type { AssertionBody } from '../auth/owner-assertion.ts'
import { checkClaims, decodeB64url, verifyP256, type Expected } from '../auth/webauthn.ts'

// otto/mamoru#497: the account a recovered passkey signs in to. A recovery with the recovery file makes the new passkey's
// SafeWebAuthnSignerProxy the home Safe's one owner; the account row keeps the passkey it was created with (that key
// derives the address). The new passkey was named, with its credential id and key, by a prepare whose recovery-file
// text checked out (guardian_recovery_challenges), and proved there that it signs (`newPasskeyProof`). It signs in once
// the chain shows the recovery done: the home Safe's owners are exactly [that proxy], read by the Worker itself, and the
// binding is kept (bound_at). From then on the old passkey no longer signs in.

type RecoveryRow = { nonce: string; account_key: string; new_owner: string; credential_id: string; passkey_x: string; passkey_y: string; bound_at: string | null; checked_at: string | null; sign_count: number | null }

/** A recovered credential's account row: its passkey fields are the new passkey's, its counter kept on the recovery row. */
export type RecoveredRow = AccountRow & { recoveryNonce: string }

/** How long a bound recovered passkey signs in on its last owners read before the chain is read again. */
export const RECOVERED_OWNER_CHECK_MS = 10 * 60_000

/**
 * The account a recovered credential signs in to, with its passkey fields replaced by the new passkey's; null when no
 * recovery named it, when more than one account's recovery did (ambiguous: refused), when it is not the account's latest
 * bound recovery, or when the home Safe's owners do not show its proxy. First sign-in: the owners must be exactly
 * [proxy] (the recovery is done), and the binding is kept; every older binding of the account is cleared, so only the
 * latest recovery counts. After that: the owners must still include the proxy, read again at most every
 * RECOVERED_OWNER_CHECK_MS; a read that nobody answers past that refuses.
 */
export async function recoveredAccount(c: Context<AppEnv>, chainId: number, credentialId: string): Promise<RecoveredRow | null> {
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
    const owners = await readSafeOwners(c.var.chainFetch, fundingRpcUrls(c.env, chainId), row.address)
    if (!owners || owners.length !== 1 || !isAddressEqual(owners[0]!, proxy)) return null
    await bindRecovered(db, r.account_key, r.nonce, false, now.toISOString())
  } else {
    const latest = await db.prepare('SELECT nonce FROM guardian_recovery_challenges WHERE account_key = ? AND bound_at IS NOT NULL ORDER BY bound_at DESC LIMIT 1').bind(r.account_key).first<{ nonce: string }>()
    if (latest?.nonce !== r.nonce) return null
    if (!r.checked_at || now.getTime() - Date.parse(r.checked_at) > RECOVERED_OWNER_CHECK_MS) {
      const owners = await readSafeOwners(c.var.chainFetch, fundingRpcUrls(c.env, chainId), row.address)
      if (!owners || !owners.some((o) => isAddressEqual(o, proxy))) return null
      await bindRecovered(db, r.account_key, r.nonce, true, now.toISOString())
    }
  }
  return { ...row, passkey_credential_id: r.credential_id, passkey_x: r.passkey_x as AccountRow['passkey_x'], passkey_y: r.passkey_y as AccountRow['passkey_y'], passkey_sign_count: r.sign_count ?? 0, recoveryNonce: r.nonce }
}

/** Keeps that the home's owners showed this recovery's passkey at `at`; `bound` false: for the first time, which binds the account to it. */
export async function bindRecovered(db: Db, accountKey: string, nonce: string, bound: boolean, at: string): Promise<void> {
  if (bound) {
    await db.prepare('UPDATE guardian_recovery_challenges SET checked_at = ? WHERE nonce = ?').bind(at, nonce).run()
    return
  }
  await db.prepare('UPDATE guardian_recovery_challenges SET bound_at = ?, checked_at = ? WHERE nonce = ?').bind(at, at, nonce).run()
  // Only the latest recovery counts: an older binding of this account no longer signs in.
  await db.prepare('UPDATE guardian_recovery_challenges SET bound_at = NULL, checked_at = NULL WHERE account_key = ? AND nonce != ? AND bound_at IS NOT NULL').bind(accountKey, nonce).run()
}

/** The recovered credential's signature counter, kept on its recovery row (never the lost passkey's): only ever up. */
export async function advanceRecoveredSignCount(db: Db, nonce: string, count: number): Promise<boolean> {
  const r = await db.prepare('UPDATE guardian_recovery_challenges SET sign_count = ? WHERE nonce = ? AND COALESCE(sign_count, 0) < ? RETURNING nonce').bind(count, nonce, count).first<{ nonce: string }>()
  return r !== null
}

/** How long a finished recovery whose passkey never signed in blocks the next one, after its own 7-day wait. */
export const UNBOUND_BLOCK_S = 7 * 86_400

/**
 * A finished recovery whose passkey has not signed in yet: a recovery of this account that named a passkey, never bound,
 * whose proxy the home Safe holds as an owner now. While there is one, no new recovery starts (its holder, the real owner, signs in and
 * binds first; then it can cancel anything that follows). 'unknown' when there are candidates and the chain cannot say.
 */
export async function unboundFinishedRecovery(c: Context<AppEnv>, row: AccountRow): Promise<boolean | 'unknown'> {
  const db = c.env.DB
  // Candidates: every recovery that named a passkey after the operator prepared it (the challenge row; also one whose
  // request's answer never reached the Worker), never bound, not lifted by ops, and prepared less than
  // UNBOUND_BLOCK_S after its own 7-day wait: a passkey lost before it ever signed in must not lock the account for
  // good (the next recovery still waits 7 days, which that passkey can cancel if it still exists). The chain decides
  // which of them finished: its proxy is an owner now.
  const cutoff = c.var.now().getTime() - (Number(RECOVERY_PERIOD_SECONDS) + UNBOUND_BLOCK_S) * 1000
  const rows = (
    await db
      .prepare('SELECT new_owner FROM guardian_recovery_challenges WHERE account_key = ? AND new_owner IS NOT NULL AND used_at IS NOT NULL AND bound_at IS NULL AND unblocked_at IS NULL AND used_at > ?')
      .bind(row.account_key, cutoff)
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

/** The recovery module's guardians of the account's Safe, read by the Worker itself; null when no provider answers. */
export async function readGuardians(c: Context<AppEnv>, row: AccountRow): Promise<Address[] | null> {
  const data = encodeFunctionData({ abi: socialRecoveryModuleAbi, functionName: 'getGuardians', args: [row.address] })
  for (const url of fundingRpcUrls(c.env, row.chain_id).slice(0, 3)) {
    try {
      const raw = await rpc(c.var.chainFetch, url, 'eth_call', [{ to: RECOVERY_MODULE, data }, 'latest'])
      return (decodeFunctionResult({ abi: socialRecoveryModuleAbi, functionName: 'getGuardians', data: raw as Hex }) as readonly string[]).map((g) => getAddress(g) as Address)
    } catch {
      // next provider
    }
  }
  return null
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
