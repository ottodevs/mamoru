// otto/mamoru#493 (behind the /ops flag account_security): the browser side of the security panel's actions, over routes
// that exist (otto/mamoru#507 backup owner, #496 second passkey, #512 guardian cancel). Each action is split where the
// passkey is asked, so every passkey prompt runs inside its own tap. Whatever the Worker prepares is checked again here
// before the passkey signs it: exactly `addOwnerWithThreshold(backup, 1)` on this Safe on Base, with the hash about to be
// signed, or exactly the cancel of a recovery.
import type { EIP1193Provider } from 'viem'
import { getAddress, isAddressEqual } from 'viem'
import type { Address, Hex, OwnerSignature } from '@mamoru/domain'
import { isAddOwnerOnly, ownersAfterAdd, safeTxHashOf, sameOwners, type BackupProof } from '@mamoru/account/backup-owner'
import type { ApiClient } from '../api/client.ts'
import { walletProof, type Challenge } from './backup-owner.ts'
import { checkPrepared as checkGuardianPrepared, type GuardianToSign } from './guardian.ts'
import { base64url, createOwnerPasskey, shortAddress } from './passkey.ts'
import { signOwnerTx } from './passkey-sign.ts'
import { secondPasskey, secondPasskeyProof, type SecondPasskey } from './second-passkey.ts'

const BASE = 8453

/** What the Worker answers a backup-owner challenge with. */
export type BackupChallenge = { nonce: string; issuedAt: string; expiresAt: string; backup: Address; message: string }

/** What the Worker answers a backup-owner prepare with (the operator's BackupOwnerToSign, checked by the Worker). */
export type BackupToSign = {
  prepareId: string
  safe: Address
  chainId: number
  safeTxHash: Hex
  tx: { to: Address; value: '0'; data: Hex; operation: 0; nonce: string }
  backup: Address
  owners: Address[]
  expectedOwners: Address[]
  expiresAt: string
}

export type BackupDone = { state: 'done'; chainId: number; safe: Address; backup: Address; owners: Address[]; txHash?: Hex }

export const NOT_CONFIRMED = 'Mamoru could not confirm what you are about to approve. Nothing was signed.'

/** Throws unless `p` is exactly the add of `backup` on `safe` on Base, with the hash the passkey is about to sign. */
export function checkBackupPrepared(p: BackupToSign, safe: Address, backup: Address): void {
  try {
    if (p.chainId !== BASE || !isAddressEqual(p.safe, safe) || !isAddressEqual(p.backup, backup)) throw new Error()
    if (p.tx.value !== '0' || p.tx.operation !== 0 || !/^[0-9]{1,30}$/.test(p.tx.nonce)) throw new Error()
    const tx = { to: getAddress(p.tx.to), value: 0n, data: p.tx.data, operation: 0 as const, nonce: BigInt(p.tx.nonce) }
    if (!isAddOwnerOnly(tx, safe, backup)) throw new Error()
    if (safeTxHashOf(safe, BASE, tx).toLowerCase() !== p.safeTxHash.toLowerCase()) throw new Error()
    if (!sameOwners(p.expectedOwners, ownersAfterAdd(p.owners, backup))) throw new Error()
  } catch {
    throw new Error(NOT_CONFIRMED)
  }
}

/** The challenge the Worker issued must be the text the backup is about to sign for this account. */
function checkChallenge(c: BackupChallenge, backup: Address): BackupChallenge {
  if (!isAddressEqual(c.backup, backup)) throw new Error(NOT_CONFIRMED)
  return c
}

/** A prepared add, ready for the account's passkey. */
export type ReadyAdd = { kind: 'wallet' | 'passkey'; backup: Address; prepared: BackupToSign }

async function prepareAdd(api: Pick<ApiClient, 'backupOwnerChallenge' | 'backupOwnerPrepare'>, accountKey: string, safe: Address, kind: 'wallet' | 'passkey', backup: Address, prove: (c: Challenge) => Promise<BackupProof>): Promise<ReadyAdd> {
  const issued = checkChallenge(await api.backupOwnerChallenge(accountKey, { address: backup, kind }), backup)
  const proof = await prove({ account: safe, nonce: issued.nonce, issuedAt: issued.issuedAt })
  // The proof signs the text this browser built from the challenge; it must be the one the Worker will check.
  if (proof.message !== issued.message || !isAddressEqual(proof.address, backup)) throw new Error(NOT_CONFIRMED)
  const prepared = await api.backupOwnerPrepare(accountKey, { nonce: issued.nonce, proof })
  checkBackupPrepared(prepared, safe, backup)
  return { kind, backup, prepared }
}

/** The owner's own wallet as signer: the wallet shares its address, signs the account's challenge, the add is prepared. */
export async function prepareWalletAdd(api: Pick<ApiClient, 'backupOwnerChallenge' | 'backupOwnerPrepare'>, accountKey: string, safe: Address, provider: EIP1193Provider): Promise<ReadyAdd> {
  const [first] = await provider.request({ method: 'eth_requestAccounts' })
  if (!first) throw new Error('The wallet shared no address.')
  const backup = getAddress(first)
  if (isAddressEqual(backup, safe)) throw new Error('That address is your Mamoru account. Use another wallet.')
  return prepareAdd(api, accountKey, safe, 'wallet', backup, (c) => walletProof(provider, c))
}

/** Tap 1 of a second passkey: the browser creates it. Named "Mamoru backup 0x…" where the browser can rename it. */
export async function createSecondPasskey(accountAddress: string | undefined): Promise<SecondPasskey> {
  const made = await createOwnerPasskey({ challenge: base64url(crypto.getRandomValues(new Uint8Array(32))), token: 'second-passkey', rpId: location.hostname, expiresAt: new Date(Date.now() + 300_000).toISOString() })
  if (accountAddress && /^0x[0-9a-fA-F]{40}$/.test(accountAddress)) {
    const signal = (PublicKeyCredential as unknown as { signalCurrentUserDetails?: (o: { rpId: string; userId: string; name: string; displayName: string }) => Promise<void> }).signalCurrentUserDetails
    const label = `Mamoru backup ${shortAddress(accountAddress)}`
    if (typeof signal === 'function') void signal.call(PublicKeyCredential, { rpId: location.hostname, userId: made.userId, name: label, displayName: label }).catch(() => undefined)
  }
  return secondPasskey(made.passkey.credentialId, made.passkey.x, made.passkey.y)
}

/** Tap 2 of a second passkey: it signs the account's challenge (proof it is held here) and the add is prepared. */
export function prepareSecondPasskeyAdd(api: Pick<ApiClient, 'backupOwnerChallenge' | 'backupOwnerPrepare'>, accountKey: string, safe: Address, second: SecondPasskey): Promise<ReadyAdd> {
  return prepareAdd(api, accountKey, safe, 'passkey', getAddress(second.owner.address), (c) => secondPasskeyProof(second, c))
}

/** The last tap: the account's passkey approves the checked add, and it is sent. */
export async function approveAdd(api: Pick<ApiClient, 'backupOwner'>, accountKey: string, ready: ReadyAdd, credentialId: string | undefined, now = Date.now()): Promise<BackupDone> {
  const p = ready.prepared
  if (Date.parse(p.expiresAt) < now) throw new Error('That approval expired. Start again.')
  const sig: OwnerSignature = await signOwnerTx({ safe: p.safe, chainId: p.chainId, safeTxHash: p.safeTxHash, summary: [], expiresAt: p.expiresAt, prepareId: p.prepareId }, credentialId)
  return api.backupOwner(accountKey, sig)
}

/** The cancel of a recovery that waits, prepared and checked; the passkey approves it with `approveCancel`. */
export async function prepareCancel(api: Pick<ApiClient, 'guardianCancelPrepare'>, accountKey: string, safe: Address): Promise<GuardianToSign> {
  const p = await api.guardianCancelPrepare(accountKey)
  checkGuardianPrepared(p, safe)
  return p
}

export async function approveCancel(api: Pick<ApiClient, 'guardianCancel'>, accountKey: string, p: GuardianToSign, credentialId: string | undefined, now = Date.now()) {
  if (Date.parse(p.expiresAt) < now) throw new Error('That approval expired. Start again.')
  const sig = await signOwnerTx({ safe: p.safe, chainId: p.chainId, safeTxHash: p.safeTxHash, summary: [], expiresAt: p.expiresAt, prepareId: p.prepareId }, credentialId)
  return api.guardianCancel(accountKey, sig)
}
