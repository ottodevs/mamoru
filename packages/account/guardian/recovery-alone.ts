// otto/mamoru#613 (spec 018 RC-37): one Safe of an account that was left behind by its recovery, recovered alone.
//
// No passkey is made: its new owners and its threshold are those that the home shows in a final block. The browser reads them from the
// chain itself and signs for those, and the operator takes the request only while they are the home's. The file is opened once, as for a
// recovery of all: it signs that it is held here, and then this text and the module's request.
//
// Pure builders and checks; nothing here signs with a key or sends anything.
import { getAddress, isAddressEqual, type Hex } from 'viem'
import type { Address } from '@mamoru/domain'
import { SAFE_NETWORKS, type SafeChainId } from './every-safe.ts'
import { GuardianError, recoveryHash, waitText } from './index.ts'
import { addressOrNull } from './recovery.ts'
import { checkSite, recoveryTargetAt, verifyText, type FileProofText, type RecoveryTarget } from './recovery-every.ts'

/** The owners of a Safe in the order it gives them, and how many of them sign. */
export type OwnerSet = { owners: Address[]; threshold: number }
export type AskedAlone = { chainId: SafeChainId; safe: Address }
/** The Safe that was left behind, with what its request is signed for, and the owners that the home has. */
export type AloneRecovery = OwnerSet & { target: RecoveryTarget }

/** At most this many owners, and as many passkeys: the text names each one. */
export const MOST_OWNERS = 10

/** Owners that a Safe can have, as they travel. Null when they are not. */
export function ownerSetOf(raw: unknown): OwnerSet | null {
  const r = raw as { owners?: unknown; threshold?: unknown } | null | undefined
  if (!Array.isArray(r?.owners) || r.owners.length > MOST_OWNERS) return null
  const owners = r.owners.map(addressOrNull).filter((o) => o !== null)
  if (owners.length !== r.owners.length || new Set(owners).size !== owners.length) return null
  // With none of them no threshold is one that they reach.
  return Number.isInteger(r.threshold) && Number(r.threshold) >= 1 && Number(r.threshold) <= owners.length ? { owners, threshold: Number(r.threshold) } : null
}

/** The same owners in any order, and as many to sign. */
export const sameOwnerSet = (a: OwnerSet, b: OwnerSet): boolean => a.threshold === b.threshold && a.owners.length === b.owners.length && a.owners.every((o) => b.owners.some((x) => isAddressEqual(o, x)))

/** The Safe that is named: one of a network of ours, and not the home. */
export function askedAloneOf(raw: unknown, account: Address): AskedAlone | null {
  const r = raw as { chainId?: unknown; safe?: unknown } | null | undefined
  const safe = addressOrNull(r?.safe)
  if (!safe || typeof r?.chainId !== 'number' || r.chainId === 8453 || !Object.hasOwn(SAFE_NETWORKS, r.chainId)) return null
  return r.chainId !== 1 || isAddressEqual(safe, account) ? { chainId: r.chainId as SafeChainId, safe } : null
}

/** What the operator answers about the Safe that was asked for, for whoever gives it on or signs from it. Null when it is another one, or no such answer. */
export function aloneRecoveryOf(raw: unknown, asked: AskedAlone): AloneRecovery | null {
  const r = raw as { target?: unknown } | null | undefined
  const x = (r?.target ?? null) as Record<string, unknown> | null
  const safe = addressOrNull(x?.safe)
  const target = safe && x!.chainId === asked.chainId && isAddressEqual(safe, asked.safe) ? recoveryTargetAt({ chainId: asked.chainId, safe }, x) : null
  const set = ownerSetOf(raw)
  return target && set ? { target, ...set } : null
}

export type AloneRecoveryText = FileProofText & OwnerSet & { target: Pick<RecoveryTarget, 'chainId' | 'safe' | 'waitSeconds'> }

/** The text the file signs to recover that Safe alone: which one, its wait, and every owner that it will have. */
export function aloneRecoveryMessage(t: AloneRecoveryText): string {
  checkSite(t)
  const at = askedAloneOf(t.target, t.account)
  const set = ownerSetOf(t)
  if (!at || !set) throw new GuardianError('BAD_OWNERS', 'the Safe or its new owners are not of this account')
  if (!Number.isSafeInteger(t.target.waitSeconds) || t.target.waitSeconds <= 0) throw new GuardianError('BAD_OWNERS', 'bad wait')
  return [
    `${t.domain} wants you to recover one account that was left behind, with your recovery file:`,
    getAddress(t.guardian),
    '',
    'After its wait its only owners are those below, the ones that your account on Base has. Until then an owner it has now can cancel it.',
    '',
    `Account: ${getAddress(t.account)}`,
    `Recover on ${SAFE_NETWORKS[at.chainId]} (${at.chainId}): ${at.safe} after ${waitText(t.target.waitSeconds)}`,
    ...set.owners.map((o) => `Owner: ${o}`),
    `Owners that sign: ${set.threshold} of ${set.owners.length}`,
    `Nonce: ${t.nonce}`,
    `Issued At: ${t.issuedAt}`,
  ].join('\n')
}

export const verifyAloneRecovery = (proof: { message: unknown; signature: unknown }, t: AloneRecoveryText, now: number): Promise<void> => verifyText(proof, () => aloneRecoveryMessage(t), t, now)

/** What the file signs for the module: the owners in the order that the text names them. */
export const aloneRequestHash = ({ target: { chainId, safe, module, recoveryNonce }, owners, threshold }: AloneRecovery): Hex => recoveryHash({ chainId, safe, newOwners: owners, newThreshold: BigInt(threshold), nonce: BigInt(recoveryNonce), module })
