// otto/mamoru#613 (spec 018 RC-20 to RC-25): a recovery of every Safe of an account, started from one opening of the file.
//
// 1. The file signs a short proof that it is held here (`fileProofMessage`). Until it does, nothing is said of the account.
// 2. The server answers which Safes the file recovers and which it leaves out. The browser builds the request text from that
//    (`everyRecoveryMessage`: a line for each network and Safe, those left out too) and one module request for each target, for
//    the new passkey it made itself, and the file signs them all.
// 3. The operator of the home builds the same list from its own records and from what the other operators say, and takes the text
//    only when it is exactly that list's.
//
// Pure builders and checks; nothing here signs with a key or sends anything.
import { getAddress, isAddressEqual, recoverMessageAddress, type Hex } from 'viem'
import type { Address } from '@mamoru/domain'
import { registryFor } from '@mamoru/registry'
import { SAFE_NETWORKS, type SafeChainId } from './every-safe.ts'
import { GuardianError, waitText } from './index.ts'
import { recoveryModulePin } from './module.ts'
import { addressOrNull, RECOVERY_PROOF_MAX_AGE_MS } from './recovery.ts'

/**
 * Spec 018 RC-13: whether this version recovers an account on every Safe it has. While it does not, no account with a Safe on another
 * network takes a recovery file: the file would bring back a part of it. The operators ask one another, so one that is behind keeps it
 * closed for the accounts it has a Safe of. The browser starts a recovery this way once it does: the operators are deployed before it.
 */
export const RECOVERS_EVERY_SAFE = false

/** Why a Safe is left out of a recovery. `other-guardians`: the file is one of its guardians and does not recover it alone, for another one that Mamoru did not add, for two that have to ask, or for two modules that are on. `another-home`: the operator of its network knows it as the Safe of another account on Base, and would take no request for it. `unread`: of two that are on, one was not read and the file is not on the other, so which of the two reasons it is nobody knows. */
export type LeftOutWhy = 'no-file' | 'no-passkey-signer' | 'not-deployed' | 'other-guardians' | 'another-home' | 'unread'
/** A Safe the file recovers, with what its request is signed for: the module it has on, its wait and its nonce now. */
export type RecoveryTarget = { chainId: SafeChainId; safe: Address; module: Address; waitSeconds: number; recoveryNonce: string }
/** `hasMoney`: it holds some, and then `moneyRead` is there, or nobody could say that it does not. An operator of before says both with `hasMoney` alone. */
export type RecoveryLeftOut = { chainId: SafeChainId; safe: Address; reason: LeftOutWhy; hasMoney: boolean; moneyRead?: true }
/** The home first in `targets`: it is always one of them. */
export type RecoveryTargets = { targets: RecoveryTarget[]; leftOut: RecoveryLeftOut[] }

const REASONS: readonly LeftOutWhy[] = ['no-file', 'no-passkey-signer', 'not-deployed', 'other-guardians', 'another-home', 'unread']

/** What one recovery module says of a Safe, and whether it is on there. */
export type ModuleOfSafe = { on: boolean; guardians: readonly Address[]; threshold: bigint }

/**
 * RC-22: whether the file recovers a Safe by itself. One recovery module is on, one approval is enough for it, and whoever else is a guardian is a
 * Safe of the team. The operator names a Safe by this and the browser asks the network by this: by two rules, a reason that is so could be refused
 * at each try, and the home with it.
 */
export function recoversAlone(modules: readonly ModuleOfSafe[], file: Address, isTeam: (guardian: Address) => boolean): boolean {
  const [one, ...more] = modules.filter((m) => m.on)
  const isFile = (g: Address) => isAddressEqual(g, file)
  return !!one && !more.length && one.threshold === 1n && one.guardians.some(isFile) && one.guardians.every((g) => isFile(g) || isTeam(g))
}

/** One target as it travels. Null: not a recovery module of that network, not the wait that it has, or no nonce. */
export function recoveryTargetAt(at: { chainId: SafeChainId; safe: Address }, x: Record<string, unknown> | null): RecoveryTarget | null {
  const module = addressOrNull(x?.module)
  const pin = module && recoveryModulePin(module, registryFor(at.chainId))
  if (!pin || x!.waitSeconds !== pin.waitSeconds || typeof x!.recoveryNonce !== 'string' || !/^[0-9]{1,30}$/.test(x!.recoveryNonce)) return null
  return { ...at, module: pin.address, waitSeconds: pin.waitSeconds, recoveryNonce: x!.recoveryNonce }
}

/**
 * The list as it travels, for whoever gives it on or signs from it: null when it is not one. The home is the first target and is the
 * account; the Safe on Ethereum has the account's address; an account has one Safe of its own on a network, so none is named twice; each
 * module is a recovery module of its network and has the wait that is said beside it. Whose the one on Monad is cannot be told from its
 * address: the Worker compares it with the one it keeps for the account (routes.ts), and the browser relies on that. It asks each network
 * itself whether the file is a guardian of that Safe and which nonce comes next (recovery-nodes.ts).
 */
export function recoveryTargetsOf(raw: unknown, account: Address): RecoveryTargets | null {
  const r = raw as { targets?: unknown; leftOut?: unknown } | null | undefined
  if (!Array.isArray(r?.targets) || !Array.isArray(r.leftOut) || !r.targets.length || r.targets.length + r.leftOut.length > 8) return null
  const seen = new Set<number>()
  const place = (x: Record<string, unknown> | null): { chainId: SafeChainId; safe: Address } | null => {
    const safe = addressOrNull(x?.safe)
    if (!safe || typeof x?.chainId !== 'number' || !Object.hasOwn(SAFE_NETWORKS, x.chainId) || seen.has(x.chainId)) return null
    if (x.chainId !== 143 && !isAddressEqual(safe, account)) return null
    seen.add(x.chainId)
    return { chainId: x.chainId as SafeChainId, safe }
  }
  const targets: RecoveryTarget[] = []
  for (const x of r.targets as (Record<string, unknown> | null)[]) {
    const at = place(x)
    const target = at && recoveryTargetAt(at, x)
    if (!target) return null
    targets.push(target)
  }
  if (targets[0]!.chainId !== 8453) return null
  const leftOut: RecoveryLeftOut[] = []
  for (const x of r.leftOut as (Record<string, unknown> | null)[]) {
    const at = place(x)
    if (!at || !REASONS.includes(x!.reason as LeftOutWhy) || typeof x!.hasMoney !== 'boolean') return null
    leftOut.push({ ...at, reason: x!.reason as LeftOutWhy, hasMoney: x!.hasMoney, ...(x!.moneyRead === true && { moneyRead: true as const }) })
  }
  return { targets, leftOut }
}

const DOMAIN = /^[a-z0-9.-]{1,253}(:[0-9]{1,5})?$/
const NONCE = /^[A-Za-z0-9_-]{16,64}$/
const bad = (why: string): never => {
  throw new GuardianError('BAD_OWNERS', why)
}
export const checkSite = (t: { domain: string; nonce: string }) => {
  if (!DOMAIN.test(t.domain)) bad('bad domain')
  if (!NONCE.test(t.nonce)) bad('bad nonce')
}

export type FileProofText = { domain: string; account: Address; guardian: Address; nonce: string; issuedAt: string }

/** The first text the file signs: that it is held here, for this account, on this site. It asks for nothing. */
export function fileProofMessage(t: FileProofText): string {
  checkSite(t)
  return [
    `${t.domain} asks if this is the recovery file of your Mamoru account:`,
    getAddress(t.guardian),
    '',
    'Signing this changes nothing. It shows which networks this file can recover.',
    '',
    `Account: ${getAddress(t.account)}`,
    `Nonce: ${t.nonce}`,
    `Issued At: ${t.issuedAt}`,
  ].join('\n')
}

export type EveryRecoveryText = FileProofText & {
  newOwner: Address
  targets: readonly Pick<RecoveryTarget, 'chainId' | 'safe' | 'waitSeconds'>[]
  leftOut: readonly Pick<RecoveryLeftOut, 'chainId' | 'safe'>[]
}

/**
 * The text the file signs to ask for the recovery (RC-21): every network and Safe it covers with its wait, and every one that it
 * leaves out. The home is the first target and is the account's own address. The order is the text's: the home, then by chain.
 */
export function everyRecoveryMessage(t: EveryRecoveryText): string {
  checkSite(t)
  const home = t.targets[0]
  if (!home || home.chainId !== 8453 || !isAddressEqual(home.safe, t.account)) bad('the first Safe is not the account')
  const all = [...t.targets, ...t.leftOut]
  if (all.some((s) => !(s.chainId in SAFE_NETWORKS))) bad('bad chains')
  if (new Set(all.map((s) => `${s.chainId} ${s.safe.toLowerCase()}`)).size !== all.length) bad('a Safe is named twice')
  if (t.targets.some((s) => !Number.isSafeInteger(s.waitSeconds) || s.waitSeconds <= 0)) bad('bad wait')
  const byChain = <S extends { chainId: number; safe: Address }>(list: readonly S[]) => [...list].sort((a, b) => a.chainId - b.chainId || (a.safe.toLowerCase() < b.safe.toLowerCase() ? -1 : 1))
  return [
    `${t.domain} wants you to start a recovery of your Mamoru account with your recovery file:`,
    getAddress(t.guardian),
    '',
    'A new passkey becomes the only owner of each account below after its wait. Until then the current passkey can cancel it.',
    '',
    `Account: ${getAddress(t.account)}`,
    `New owner: ${getAddress(t.newOwner)}`,
    ...[home!, ...byChain(t.targets.slice(1))].map((s) => `Recover on ${SAFE_NETWORKS[s.chainId]} (${s.chainId}): ${getAddress(s.safe)} after ${waitText(s.waitSeconds)}`),
    ...byChain(t.leftOut).map((s) => `Left out on ${SAFE_NETWORKS[s.chainId]} (${s.chainId}): ${getAddress(s.safe)}`),
    `Nonce: ${t.nonce}`,
    `Issued At: ${t.issuedAt}`,
  ].join('\n')
}

/** Whoever signed it is `guardian`: asked before anything is read or paid for because of it. What it says is for `verifyText`. */
export async function signedBy(proof: { message: unknown; signature: unknown }, guardian: Address): Promise<boolean> {
  if (typeof proof.message !== 'string' || typeof proof.signature !== 'string' || !/^0x[0-9a-fA-F]{130}$/.test(proof.signature)) return false
  return recoverMessageAddress({ message: proof.message, signature: proof.signature as Hex }).then((who) => isAddressEqual(who, guardian), () => false)
}

/** `message` is exactly `want()`, it is recent and `guardian` signed it. Throws GuardianError('BAD_GUARDIAN') otherwise. */
export async function verifyText(proof: { message: unknown; signature: unknown }, want: () => string, t: { guardian: Address; issuedAt: string }, now: number): Promise<void> {
  const refuse = (why: string): never => {
    throw new GuardianError('BAD_GUARDIAN', why)
  }
  if (typeof proof.message !== 'string' || typeof proof.signature !== 'string' || !/^0x[0-9a-fA-F]{130}$/.test(proof.signature)) return refuse('The request is not signed.')
  let text = ''
  try {
    text = want()
  } catch {
    refuse('The request does not name this account.')
  }
  if (proof.message !== text) refuse('The signed text is not this request.')
  const at = Date.parse(t.issuedAt)
  if (!Number.isFinite(at) || at > now + 60_000 || now - at > RECOVERY_PROOF_MAX_AGE_MS) refuse('The request expired. Start again.')
  const signer = await recoverMessageAddress({ message: text, signature: proof.signature as Hex }).catch(() => refuse('The signature could not be read.'))
  if (!isAddressEqual(signer, t.guardian)) refuse('The request was not signed by this recovery file.')
}

export const verifyFileProof = (proof: { message: unknown; signature: unknown }, t: FileProofText, now: number): Promise<void> => verifyText(proof, () => fileProofMessage(t), t, now)
export const verifyEveryRecovery = (proof: { message: unknown; signature: unknown }, t: EveryRecoveryText, now: number): Promise<void> => verifyText(proof, () => everyRecoveryMessage(t), t, now)
