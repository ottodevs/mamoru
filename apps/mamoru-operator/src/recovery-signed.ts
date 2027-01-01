// otto/mamoru#648 (spec 018 RC-14, RC-28): what a recovery file signed for one nonce of one module has no expiry. Whoever has the
// signature can send it for as long as that nonce is unspent, the module is on and the file is a guardian there. The account's
// recovery record names one request, so a request that never landed is kept here once the record goes on to another one or ops
// releases it: the file is not set up there again, and the watch says when it can start.
import { getAddress, isAddressEqual } from 'viem'
import type { Address } from '@mamoru/domain'
import { RECOVERY_MODULE, type GuardianRead } from '@mamoru/account/guardian'
import { isHomeState, type RecoveryRecord } from './guardian-recovery.ts'
import type { AccountState } from './state.ts'

/** A request a file signed that is on no record, by all that the signature fixes. `live`: it could start at the last look, and that was said. */
export type SignedRecovery = { chainId: number; safe: string; module: string; recoveryNonce: string; guardian: string; owner: string; at: string; live?: true }

export const signedOf = (r: RecoveryRecord): SignedRecovery => ({ chainId: r.chainId, safe: r.safe, module: getAddress(r.module ?? RECOVERY_MODULE), recoveryNonce: r.recoveryNonce, guardian: r.guardian, owner: r.owner, at: new Date().toISOString() })

const at = (a: string, b: string) => isAddressEqual(a as Address, b as Address)

/**
 * Whether what was signed for this record may still be good. The nonce of one that is `taken`, `recovered`, home, bound or split was spent
 * in a block that is final, and so was that of one stopped as `spent`. `done` is said before that, and a request nobody can send now (its
 * file off, or its module) is a `sending` one.
 */
export const mayBeGood = (r: RecoveryRecord): boolean => r.stopped !== 'spent' && r.state !== 'taken' && r.state !== 'recovered' && !isHomeState(r.state)

/** Whether the two are one request: what was signed for one is good for the other. */
export const sameSigned = (a: SignedRecovery, b: SignedRecovery): boolean => a.chainId === b.chainId && at(a.safe, b.safe) && at(a.module, b.module) && a.recoveryNonce === b.recoveryNonce && at(a.guardian, b.guardian) && at(a.owner, b.owner)

/** `kept` with this one in it, once. */
export const keepSigned = (kept: readonly SignedRecovery[] | undefined, s: SignedRecovery): SignedRecovery[] => [...(kept ?? []).filter((k) => !sameSigned(k, s)), s]

/** The record of `r` lets go of its Safe with the nonce unspent: what was signed for it goes on in the account's list, in the same write. */
export const keepFor = (acc: AccountState, r: RecoveryRecord): void => void (acc.recoverySigned = keepSigned(acc.recoverySigned, signedOf(r)))

/** `next` takes the place of `had` on its Safe: what was signed for that one, if it may still be good, goes on in the account's list. */
export function withSigned(acc: AccountState, had: RecoveryRecord | undefined, next: RecoveryRecord): void {
  if (had && mayBeGood(had) && !sameSigned(signedOf(had), signedOf(next))) keepFor(acc, had)
}

/** Whether the Safe, as its module was read, has the nonce that was signed for unspent. One that was not read has. */
export const unspent = (s: SignedRecovery, r: GuardianRead): boolean => r.kind !== 'safe' || r.recoveryNonce <= BigInt(s.recoveryNonce)

/** Whether it could start a recovery on the Safe as its module was read: the module takes a signature for the nonce it has, and no later one. */
export const canStart = (s: SignedRecovery, r: GuardianRead): boolean => r.kind === 'safe' && at(r.module, s.module) && r.moduleEnabled && r.recoveryNonce === BigInt(s.recoveryNonce) && r.guardians.some((g) => at(g, s.guardian))
