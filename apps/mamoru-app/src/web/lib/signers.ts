// otto/mamoru#594: the browser side of removing a signer. Whatever the Worker prepares is checked again here before the
// account's passkey signs it: exactly `removeOwner(prev, owner, 1)` on this Safe on Base (then the same removal on the
// account's other Safes, one approval each: lib/account-security.ts nextFollow), or exactly the recovery module's
// `revokeGuardianWithThreshold(prev, file, n)` for the recovery file. The passkey asked is the account's own.
import { isAddressEqual } from 'viem'
import type { Address, OwnerSignature } from '@mamoru/domain'
import { safeTxHashOf } from '@mamoru/account/backup-owner'
import { isRevokeGuardianOnly, preparedModule, prevGuardianOf, RECOVERY_MODULE } from '@mamoru/account/guardian'
import { baseRegistry } from '@mamoru/registry'
import type { ApiClient } from '../api/client.ts'
import { checkNext, checkRemovePrepared, NOT_CONFIRMED, sendWithRest, signWithAccountPasskey, type BackupDone, type BackupToSign, type Given } from './account-security.ts'
import type { GuardianToSign } from './guardian.ts'
import { sendApproval } from './owner-flow.ts'

const BASE = 8453

/** A removal prepared and checked, ready for the account's passkey. */
export type ReadyRemoval = { kind: 'owner'; owner: Address; prepared: BackupToSign } | { kind: 'recovery-file'; guardian: Address; guardians: Address[]; module: string; prepared: GuardianToSign }

/**
 * Throws unless `p` is exactly the revoke of `guardian` on the Base home, with the hash recomputed here. `on` (otto/mamoru#615): the
 * recovery module of the account the owner was shown, where those guardians are. A revoke on another one would take nobody off.
 */
export function checkGuardianRemovePrepared(p: GuardianToSign, safe: Address, guardian: Address, guardians: readonly Address[], on: string): void {
  try {
    if (p.action !== 'remove' || p.chainId !== BASE || !isAddressEqual(p.safe, safe) || !p.guardian || !isAddressEqual(p.guardian, guardian)) throw new Error()
    if (p.tx.value !== '0' || p.tx.operation !== 0 || !/^[0-9]{1,30}$/.test(p.tx.nonce)) throw new Error()
    const prev = prevGuardianOf(guardians, guardian)
    if (!prev) throw new Error()
    const tx = { to: p.tx.to, value: 0n, data: p.tx.data, operation: 0 as const, nonce: BigInt(p.tx.nonce) }
    const module = preparedModule(p.module, baseRegistry)
    if (!module || module.toLowerCase() !== on.toLowerCase() || !isRevokeGuardianOnly(tx, prev, guardian, BigInt(guardians.length - 1), module)) throw new Error()
    if (safeTxHashOf(safe, BASE, tx).toLowerCase() !== p.safeTxHash.toLowerCase()) throw new Error()
  } catch {
    throw new Error(NOT_CONFIRMED)
  }
}

export async function prepareOwnerRemoval(api: Pick<ApiClient, 'signerRemovePrepare'>, accountKey: string, safe: Address, owner: Address): Promise<ReadyRemoval> {
  const prepared = await api.signerRemovePrepare(accountKey, { owner })
  checkRemovePrepared(prepared, safe, owner)
  checkNext(prepared, safe, { op: 'remove', owner })
  return { kind: 'owner', owner, prepared }
}

/** `shown`: the module the page showed those guardians on. An operator from before said none, and knew the 7-day one. */
export async function prepareFileRemoval(api: Pick<ApiClient, 'guardianRemovePrepare'>, accountKey: string, safe: Address, guardian: Address, guardians: Address[], shown: string | null | undefined): Promise<ReadyRemoval> {
  const module = shown ?? RECOVERY_MODULE
  const prepared = await api.guardianRemovePrepare(accountKey, { guardian })
  checkGuardianRemovePrepared(prepared, safe, guardian, guardians, module)
  return { kind: 'recovery-file', guardian, guardians, module, prepared }
}

/** The last tap: the account's passkey approves the checked removal (checked again), and it is sent. */
export async function approveRemoval(api: Pick<ApiClient, 'signerRemove' | 'guardianRemove'>, accountKey: string, safe: Address, ready: ReadyRemoval, credentialId: string | undefined, now = Date.now(), waitMs?: number, onSigned?: () => void, rest?: (by: OwnerSignature) => Promise<Given[]>): Promise<BackupDone | { state: 'done'; next?: undefined }> {
  if (ready.kind === 'owner') {
    checkRemovePrepared(ready.prepared, safe, ready.owner)
    return sendWithRest(await signWithAccountPasskey(ready.prepared, credentialId, now), (body) => api.signerRemove(accountKey, body), onSigned, rest)
  }
  checkGuardianRemovePrepared(ready.prepared, safe, ready.guardian, ready.guardians, ready.module)
  const sig = await signWithAccountPasskey(ready.prepared, credentialId, now)
  return sendApproval(() => api.guardianRemove(accountKey, sig), waitMs)
}
