import type { Context } from 'hono'
import { getAddress, isAddressEqual } from 'viem'
import type { Address } from '@mamoru/domain'
import type { AppEnv } from '../context.ts'
import type { Db } from '../env.ts'
import type { AccountRow } from '../accounts/store.ts'
import { fundingRpcUrls } from '../accounts/chain-funding.ts'
import { readSafeOwners } from '../accounts/owner-set.ts'
import type { AssertionBody } from '../auth/owner-assertion.ts'
import { checkClaims, decodeB64url, verifyP256, type Expected } from '../auth/webauthn.ts'

// otto/mamoru#497: the account a recovered passkey signs in to. A recovery with the recovery file makes the new passkey's
// SafeWebAuthnSignerProxy the home Safe's one owner; the account row keeps the passkey it was created with (that key
// derives the address). The new passkey was named, with its credential id and key, by a prepare whose recovery-file
// text checked out (guardian_recovery_challenges), and proved there that it signs (`newPasskeyProof`). It signs in once
// the chain shows the recovery done: the home Safe's owners are exactly [that proxy], read by the Worker itself, and the
// binding is kept (bound_at). From then on the old passkey no longer signs in.

type RecoveryRow = { nonce: string; account_key: string; new_owner: string; credential_id: string; passkey_x: string; passkey_y: string; bound_at: string | null }

/** The newest recovery that named this credential, with its account; null when none did. */
async function recoveryOf(db: Db, credentialId: string): Promise<RecoveryRow | null> {
  return db
    .prepare('SELECT nonce, account_key, new_owner, credential_id, passkey_x, passkey_y, bound_at FROM guardian_recovery_challenges WHERE credential_id = ? AND new_owner IS NOT NULL AND used_at IS NOT NULL ORDER BY bound_at IS NULL, used_at DESC LIMIT 1')
    .bind(credentialId)
    .first<RecoveryRow>()
}

/**
 * The account row the recovered credential signs in as (its passkey fields replaced by the new passkey's), or null: no
 * recovery named it, or the home Safe is not (yet) owned by exactly its proxy, or nobody could say.
 */
export async function recoveredAccount(c: Context<AppEnv>, chainId: number, credentialId: string): Promise<AccountRow | null> {
  const db = c.env.DB
  const r = await recoveryOf(db, credentialId)
  if (!r) return null
  const row = await db.prepare('SELECT * FROM accounts WHERE account_key = ? AND chain_id = ? AND remote_json IS NULL').bind(r.account_key, chainId).first<AccountRow>()
  if (!row) return null
  if (!r.bound_at) {
    const owners = await readSafeOwners(c.var.chainFetch, fundingRpcUrls(c.env, chainId), row.address)
    if (!owners || owners.length !== 1 || !isAddressEqual(owners[0]!, getAddress(r.new_owner) as Address)) return null
    await db.prepare('UPDATE guardian_recovery_challenges SET bound_at = ? WHERE nonce = ? AND bound_at IS NULL').bind(c.var.now().toISOString(), r.nonce).run()
  }
  return { ...row, passkey_credential_id: r.credential_id, passkey_x: r.passkey_x as AccountRow['passkey_x'], passkey_y: r.passkey_y as AccountRow['passkey_y'] }
}

/** The account's owner is a recovered passkey now: the passkey it was created with no longer signs in. */
export async function replacedByRecovery(db: Db, accountKey: string): Promise<boolean> {
  return !!(await db.prepare('SELECT 1 AS x FROM guardian_recovery_challenges WHERE account_key = ? AND bound_at IS NOT NULL LIMIT 1').bind(accountKey).first<{ x: number }>())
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
