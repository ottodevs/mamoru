// otto/mamoru#497: a recovery started with the recovery file, which is a guardian of the account's SocialRecoveryModule
// (otto/mamoru#512), for a NEW passkey as the owner.
//
// The owner a recovery installs is the new passkey's SafeWebAuthnSignerProxy (otto/mamoru#496): `finalizeRecovery`
// changes owners with plain CALLs, so it can add a proxy (an address) but cannot configure the shared signer (a
// delegatecall). The proxy is the same address on every chain (one factory, one CREATE2), so the owner set after a
// recovery is the same everywhere it runs. No hand-over and no owner derived from the file: the new passkey is the owner
// from the first block after the finalize.
//
// 1. The file proves it is held here and names the new passkey: it signs (EIP-191) `recoveryRequestMessage`, a
//    SIWE-style text bound to the site, the account, the guardian, the new owner, the chains, a server nonce and a time.
//    That is the only credential the relay asks for: whoever asks for a recovery has no session (the passkey is lost).
// 2. The file signs the module's EIP-712 `ExecuteRecovery` for that owner on one chain (`recoveryTypedData` in ./index.ts).
//    Mamoru's relayer sends `requestToPasskeyCall`: Multicall3 with `multiConfirmRecovery(..., execute = true)` (the
//    module's wait starts) and `createSigner` for the proxy (so the new owner can sign the moment the wait ends). Both or
//    neither.
// 3. While it waits, any owner cancels (`cancelRecoveryTx`). After it, anyone finalizes; Mamoru's operator sends
//    `finalizeToPasskeyCall` (createSigner again, a no-op when the proxy exists, then `finalizeRecovery`).
//
// Pure builders and checks; nothing here signs with a key or sends anything.
import { encodeAbiParameters, encodeEventTopics, encodeFunctionData, getAddress, isAddress, isAddressEqual, keccak256, pad, parseAbi, recoverMessageAddress, recoverTypedDataAddress, type Hex } from 'viem'
import type { Address } from '@mamoru/domain'
import { address, baseRegistry, type Registry } from '@mamoru/registry'
import { createSignerCall, passkeyOwner, type PasskeyOwner } from '../passkey-owner/index.ts'
import { checkPasskey, finalizeRecoveryCall, GuardianError, RECOVERY_MODULE, recoveryRequestCall, recoveryTypedData, socialRecoveryModuleAbi, waitText, type GuardianRead, type RecoveryRequest } from './index.ts'

/** How long the file's signed request text is good for (the Worker's challenge lives as long). */
export const RECOVERY_PROOF_MAX_AGE_MS = 10 * 60_000

/** The new passkey's owner: its SafeWebAuthnSignerProxy with the account's verifiers. Refuses a key off the curve. */
export function recoveryPasskeyOwner(x: bigint, y: bigint, registry: Registry = baseRegistry): PasskeyOwner {
  const owner = passkeyOwner(x, y, registry)
  checkPasskey(owner.webauthn)
  return owner
}

/** A new passkey as it travels: two 32-byte hex words (x, y). Null when it is not that. */
export function parsePasskeyKey(raw: unknown): { x: bigint; y: bigint } | null {
  const p = raw as { x?: unknown; y?: unknown } | null
  const word = (v: unknown) => (typeof v === 'string' && /^0x[0-9a-fA-F]{1,64}$/.test(v) ? BigInt(v) : null)
  const x = word(p?.x)
  const y = word(p?.y)
  return x && y ? { x, y } : null
}

export type RecoveryRequestText = {
  /** The site the request is made on (app.mamoru.lol or beta.mamoru.lol): a text signed for one never works on another. */
  domain: string
  account: Address
  guardian: Address
  newOwner: Address
  chainIds: readonly number[]
  /** otto/mamoru#615: how long the current passkey can cancel it: the wait of the module the account has on, in seconds. */
  waitSeconds: number
  nonce: string
  issuedAt: string
}

const DOMAIN = /^[a-z0-9.-]{1,253}(:[0-9]{1,5})?$/
const NONCE = /^[A-Za-z0-9_-]{16,64}$/

/**
 * The text the recovery file signs (personal_sign) to ask for a recovery. SIWE-shaped so a wallet that opens the file
 * shows it as a sign-in request for this site, and it says what happens in words: a new passkey becomes the owner after
 * the wait unless the current passkey cancels.
 */
export function recoveryRequestMessage(t: RecoveryRequestText): string {
  if (!DOMAIN.test(t.domain)) throw new GuardianError('BAD_OWNERS', 'bad domain')
  if (!NONCE.test(t.nonce)) throw new GuardianError('BAD_OWNERS', 'bad nonce')
  if (!t.chainIds.length || t.chainIds.some((c) => !Number.isSafeInteger(c) || c <= 0)) throw new GuardianError('BAD_OWNERS', 'bad chains')
  if (!Number.isSafeInteger(t.waitSeconds) || t.waitSeconds <= 0) throw new GuardianError('BAD_OWNERS', 'bad wait')
  return [
    `${t.domain} wants you to start a recovery of your Mamoru account with your recovery file:`,
    getAddress(t.guardian),
    '',
    `A new passkey becomes the owner of this account after ${waitText(t.waitSeconds)}. Until then the current passkey can cancel it.`,
    '',
    `Account: ${getAddress(t.account)}`,
    `New owner: ${getAddress(t.newOwner)}`,
    `Chain IDs: ${t.chainIds.join(',')}`,
    `Nonce: ${t.nonce}`,
    `Issued At: ${t.issuedAt}`,
  ].join('\n')
}

/**
 * The file's signed request text, checked: it is exactly `recoveryRequestMessage(expected)`, it is recent, and the file's
 * key signed it. Throws GuardianError('BAD_GUARDIAN') otherwise.
 */
export async function verifyRecoveryRequestProof(proof: { message: unknown; signature: unknown }, expected: RecoveryRequestText, now: number, maxAgeMs = RECOVERY_PROOF_MAX_AGE_MS): Promise<void> {
  if (typeof proof.message !== 'string' || typeof proof.signature !== 'string' || !/^0x[0-9a-fA-F]{130}$/.test(proof.signature)) throw new GuardianError('BAD_GUARDIAN', 'The request is not signed.')
  let want: string
  try {
    want = recoveryRequestMessage(expected)
  } catch {
    throw new GuardianError('BAD_GUARDIAN', 'The request does not name this account.')
  }
  if (proof.message !== want) throw new GuardianError('BAD_GUARDIAN', 'The signed text is not this request.')
  const at = Date.parse(expected.issuedAt)
  if (!Number.isFinite(at) || at > now + 60_000 || now - at > maxAgeMs) throw new GuardianError('BAD_GUARDIAN', 'The request expired. Start again.')
  let signer: Address
  try {
    signer = await recoverMessageAddress({ message: proof.message, signature: proof.signature as Hex })
  } catch {
    throw new GuardianError('BAD_GUARDIAN', 'The signature could not be read.')
  }
  if (!isAddressEqual(signer, expected.guardian)) throw new GuardianError('BAD_GUARDIAN', 'The request was not signed by this recovery file.')
}

/** Who signed the module's EIP-712 request for these parameters (an EOA: the recovery file). Null when unreadable. */
export async function recoveryRequestSigner(p: { chainId: number; safe: Address; newOwner: Address; nonce: bigint; module?: Address }, signature: Hex): Promise<Address | null> {
  try {
    if (!/^0x[0-9a-fA-F]{130}$/.test(signature)) return null
    return await recoverTypedDataAddress({ ...recoveryTypedData({ chainId: p.chainId, safe: p.safe, newOwners: [p.newOwner], nonce: p.nonce, ...(p.module ? { module: p.module } : {}) }), signature })
  } catch {
    return null
  }
}

const multicall3Abi = parseAbi(['struct Call3 { address target; bool allowFailure; bytes callData; }', 'struct Result { bool success; bytes returnData; }', 'function aggregate3(Call3[] calls) payable returns (Result[] returnData)'])

const aggregate = (registry: Registry, calls: { to: Address; data: Hex }[]): { to: Address; data: Hex } => ({
  to: address('Multicall3', registry),
  data: encodeFunctionData({ abi: multicall3Abi, functionName: 'aggregate3', args: [calls.map((c) => ({ target: c.to, allowFailure: false, callData: c.data }))] }),
})

/**
 * The relayer's one transaction that starts the recovery on one chain: `multiConfirmRecovery(safe, [proxy], 1, [file
 * signature], true)` then `createSigner(new passkey)`, through Multicall3, neither allowed to fail. Anyone may send it
 * (both calls are permissionless); the module checks the file's signature itself.
 */
export function requestToPasskeyCall(p: { chainId: number; safe: Address; owner: PasskeyOwner; guardian: Address; signature: Hex; guardians: readonly Address[]; nonce: bigint; module?: Address; registry?: Registry }): { to: Address; data: Hex } {
  const registry = p.registry ?? baseRegistry
  checkPasskey(p.owner.webauthn)
  if (!isAddressEqual(passkeyOwner(p.owner.webauthn.x, p.owner.webauthn.y, registry).address, p.owner.address)) throw new GuardianError('BAD_PASSKEY', 'The new owner is not this passkey.')
  const request = recoveryRequestCall({ chainId: p.chainId, safe: p.safe, newOwners: [p.owner.address], nonce: p.nonce, guardian: p.guardian, signature: p.signature, guardians: p.guardians, ...(p.module ? { module: p.module } : {}), registry })
  return aggregate(registry, [request, createSignerCall(p.owner.webauthn, registry)])
}

/** After the wait: `createSigner` (a no-op once the proxy exists) then `finalizeRecovery`, both or neither. */
export function finalizeToPasskeyCall(safe: Address, owner: PasskeyOwner, registry: Registry = baseRegistry, module?: Address): { to: Address; data: Hex } {
  checkPasskey(owner.webauthn)
  return aggregate(registry, [createSignerCall(owner.webauthn, registry), finalizeRecoveryCall(safe, module)])
}

/**
 * The logs of a finalize say that `module` left this Safe with this one owner, threshold 1, by the request signed with
 * `nonce`: it says so once it changed the owners. True of the block that holds the transaction whatever is done to the Safe
 * after it, in that block too, and needs no state of that block.
 */
export function finalizedToPasskey(logs: readonly { address: Address; topics: readonly Hex[]; data: Hex }[], safe: Address, owner: Address, nonce: bigint, module: Address = RECOVERY_MODULE): boolean {
  const [event] = encodeEventTopics({ abi: socialRecoveryModuleAbi, eventName: 'RecoveryFinalized' })
  // An indexed array is in the topics as the hash of its elements, each in one word.
  const topics = [event, pad(safe), keccak256(pad(owner))].map((t) => String(t).toLowerCase())
  // The threshold and the nonce of the request.
  const data = encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }], [1n, nonce])
  return logs.some((l) => isAddressEqual(l.address, module) && l.topics.length === 3 && topics.every((t, i) => l.topics[i]!.toLowerCase() === t) && l.data.toLowerCase() === data)
}

/** The pending request is exactly the one for this owner: one new owner, threshold 1. */
export function isRequestFor(request: RecoveryRequest | null, owner: Address): boolean {
  return !!request && request.newOwners.length === 1 && isAddressEqual(request.newOwners[0]!, owner) && request.newThreshold === 1n
}

export type RecoveryPlan =
  /** The owner set is exactly [the new passkey], threshold 1: the recovery is done here. */
  | { kind: 'done' }
  /** No request and the passkey is not the owner: cancelled (or never landed). */
  | { kind: 'none' }
  /** Our request, still in its wait. */
  | { kind: 'wait'; executeAfter: bigint }
  /** Our request, its wait over: send `finalizeToPasskeyCall`. */
  | { kind: 'finalize'; executeAfter: bigint }
  /** A request for other owners: not ours to finalize; an owner should look at it (and cancel it if it is not theirs). */
  | { kind: 'foreign'; newOwners: Address[]; executeAfter: bigint }

/** What the operator does next for one Safe and one recovery, from a fresh read and the chain's `now` (seconds). */
export function planRecovery(r: Extract<GuardianRead, { kind: 'safe' }>, owner: Address, now: bigint): RecoveryPlan {
  if (r.owners.length === 1 && isAddressEqual(r.owners[0]!, owner) && r.threshold === 1n) return { kind: 'done' }
  const req = r.request
  if (!req) return { kind: 'none' }
  if (!isRequestFor(req, owner)) return { kind: 'foreign', newOwners: req.newOwners, executeAfter: req.executeAfter }
  return now >= req.executeAfter ? { kind: 'finalize', executeAfter: req.executeAfter } : { kind: 'wait', executeAfter: req.executeAfter }
}

/** The account rule holds once the recovery is done: the passkey's proxy signs, the file is still the guardian. */
export function recoveredHoldsRule(r: Extract<GuardianRead, { kind: 'safe' }>, owner: Address, guardian: Address): boolean {
  return (
    r.owners.length === 1 &&
    isAddressEqual(r.owners[0]!, owner) &&
    r.threshold === 1n &&
    r.moduleEnabled &&
    r.guardianThreshold === 1n &&
    r.guardians.some((g) => isAddressEqual(g, guardian)) &&
    !r.guardians.some((g) => isAddressEqual(g, owner))
  )
}

/**
 * Spec 018 RC-31: the two states of a recovery that the operator decides from finalized blocks and tells the Worker.
 * `home_ready`: the home's one owner is the new passkey's proxy, threshold 1. `bound`: so is every other Safe's of the account.
 */
export type RecoveredState = 'home_ready' | 'bound'

/** RC-33: where the operator tells them, again until the Worker answers that it applied them (signed: @mamoru/operator-auth opsRequestSignature). */
export const RECOVERY_STATE_PATH = '/api/internal/recovery-state'
/**
 * `block`: the finalized one that showed the home's one owner is `newOwner`. `nonce`: of the Worker's challenge the recovery
 * that ran came with, when the operator kept it.
 */
export type RecoveryStateMessage = { accountKey: string; chainId: number; safe: Address; newOwner: Address; state: RecoveredState; block: number; nonce?: string }

/** That message as it arrives; null when any field is not what it must be. */
export function parseRecoveryState(raw: unknown): RecoveryStateMessage | null {
  const m = raw as Record<string, unknown> | null
  if (typeof m !== 'object' || m === null) return null
  const safe = addressOrNull(m.safe)
  const newOwner = addressOrNull(m.newOwner)
  if (typeof m.accountKey !== 'string' || !m.accountKey || !Number.isSafeInteger(m.chainId) || !Number.isSafeInteger(m.block) || (m.block as number) <= 0 || !safe || !newOwner || (m.state !== 'home_ready' && m.state !== 'bound')) return null
  if (m.nonce !== undefined && (typeof m.nonce !== 'string' || !m.nonce || m.nonce.length > 200)) return null
  return { accountKey: m.accountKey, chainId: m.chainId as number, safe, newOwner, state: m.state, block: m.block as number, ...(m.nonce ? { nonce: m.nonce as string } : {}) }
}

/** An address as it travels, checksummed; null when it is not one. */
export function addressOrNull(raw: unknown): Address | null {
  return typeof raw === 'string' && isAddress(raw, { strict: false }) ? (getAddress(raw) as Address) : null
}
