// otto/mamoru#512: the recovery file as a guardian of the account's Safe, with a 7-day delay, instead of an owner.
//
// The module is Candide's SocialRecoveryModule 0.0.1 (registry `SocialRecoveryModule`, same runtime code on Base and
// Monad, recoveryPeriod 604800 s baked into the code). What it does, read from the verified source:
//
// - The Safe enables it (`enableModule`, a Safe self-call) and then calls `addGuardianWithThreshold(guardian, 1)` on it.
//   The module keeps the guardians per Safe (msg.sender); it refuses a guardian that is an owner of that Safe.
// - A guardian approves a new owner set by signing the EIP-712 `ExecuteRecovery(wallet, newOwners, newThreshold, nonce)`
//   (domain: "Social Recovery Module", "0.0.1", chain id, the module). Anyone can submit that signature with
//   `multiConfirmRecovery(..., execute = true)`: the guardian needs no gas, the relayer sends it. The signature is
//   checked with OpenZeppelin SignatureChecker (an EOA, or ERC-1271 for a contract guardian).
// - That starts a request: `executeAfter = now + 7 days`, and the module nonce for the Safe moves on, so the signature
//   cannot be used twice. While it waits the owners keep every power they had: nothing is frozen, withdrawals included.
// - Any owner-signed Safe transaction can call `cancelRecovery()` on the module (msg.sender is the Safe) during the wait.
// - After the wait anyone can call `finalizeRecovery(wallet)`. The module then, through `execTransactionFromModule` with
//   operation CALL, removes every owner but the first, swaps the first for `newOwners[0]`, adds the rest and sets the
//   threshold. A CALL cannot `configure` SafeWebAuthnSharedSigner (that is a delegatecall into the Safe's storage), so the
//   new owner cannot be a passkey on the shared signer directly. Here it is an EOA derived from the recovery file
//   (`deriveRecoveryOwner`), which right after signs the hand-over (`handoverTx`): configure the new passkey on the shared
//   signer and swap itself out. The guardian stays a guardian through all of it.
//
// Recovery is per chain: each deployed Safe has its own guardians, nonce and request, so each needs its own signature,
// its own wait and its own finalize. Pure builders and reads; nothing here signs with a passkey or sends anything.
import { encodeFunctionData, encodePacked, getAddress, hashTypedData, isAddressEqual, keccak256, parseAbi, size, concat, stringToHex, zeroAddress, type LocalAccount } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { Address, Hex } from '@mamoru/domain'
import { address, baseRegistry, multiSendCallOnlyAbi, safeAbi, type Registry } from '@mamoru/registry'
import { configureSharedSigner, multiSendCallOnly, OPERATION_CALL, OPERATION_DELEGATECALL, type MultiSendCall, type SafeTx, type WebAuthnSigner } from '../safe/index.ts'
import { readSafe, safeTxHashOf, SENTINEL, type OwnerClient, type SafeRead, type SafeTarget } from '../backup-owner/index.ts'

/** The module's recovery period, read from its runtime code on Base and Monad (PUSH32 0x093a80). */
export const RECOVERY_PERIOD_SECONDS = 604_800n
export const RECOVERY_MODULE_NAME = 'Social Recovery Module'
export const RECOVERY_MODULE_VERSION = '0.0.1'

/** The parts of SocialRecoveryModule 0.0.1 the account uses, as in its verified source. */
export const socialRecoveryModuleAbi = parseAbi([
  'struct SignatureData { address signer; bytes signature; }',
  'struct RecoveryRequest { uint256 guardiansApprovalCount; uint256 newThreshold; uint64 executeAfter; address[] newOwners; }',
  'function addGuardianWithThreshold(address _guardian, uint256 _threshold)',
  'function revokeGuardianWithThreshold(address _prevGuardian, address _guardian, uint256 _threshold)',
  'function confirmRecovery(address _wallet, address[] _newOwners, uint256 _newThreshold, bool _execute)',
  'function multiConfirmRecovery(address _wallet, address[] _newOwners, uint256 _newThreshold, SignatureData[] _signatures, bool _execute)',
  'function executeRecovery(address _wallet, address[] _newOwners, uint256 _newThreshold)',
  'function finalizeRecovery(address _wallet)',
  'function cancelRecovery()',
  'function getRecoveryRequest(address _wallet) view returns (RecoveryRequest request)',
  'function getRecoveryHash(address _wallet, address[] _newOwners, uint256 _newThreshold, uint256 _nonce) view returns (bytes32)',
  'function getRecoveryApprovals(address _wallet, address[] _newOwners, uint256 _newThreshold) view returns (uint256)',
  'function getGuardians(address _wallet) view returns (address[])',
  'function guardiansCount(address _wallet) view returns (uint256)',
  'function threshold(address _wallet) view returns (uint256)',
  'function isGuardian(address _wallet, address _guardian) view returns (bool)',
  'function nonce(address _wallet) view returns (uint256)',
  'event RecoveryExecuted(address indexed wallet, address[] indexed newOwners, uint256 newThreshold, uint256 nonce, uint64 executeAfter, uint256 guardiansApprovalCount)',
  'event RecoveryFinalized(address indexed wallet, address[] indexed newOwners, uint256 newThreshold, uint256 nonce)',
  'event RecoveryCanceled(address indexed wallet, uint256 nonce)',
  'event GuardianAdded(address indexed wallet, address indexed guardian)',
])

export function recoveryModule(registry: Registry = baseRegistry): Address {
  return address('SocialRecoveryModule', registry)
}

export class GuardianError extends Error {
  constructor(
    readonly code: 'BAD_GUARDIAN' | 'BAD_OWNERS' | 'BAD_PASSKEY',
    message: string,
  ) {
    super(message)
    this.name = 'GuardianError'
  }
}

const RESERVED = [zeroAddress, SENTINEL]

/** A guardian must be a real address that is not the Safe, the module, the passkey signer or one of the given owners. */
function checkGuardian(safe: Address, guardian: Address, owners: readonly Address[], registry: Registry): Address {
  const g = getAddress(guardian)
  const bad = [...RESERVED, safe, recoveryModule(registry), address('SafeWebAuthnSharedSigner', registry), ...owners]
  if (bad.some((b) => isAddressEqual(b, g))) throw new GuardianError('BAD_GUARDIAN', 'This address cannot be the guardian of this account.')
  return g
}

// ---- (a) and (b): setting the guardian ----------------------------------------------------------------------------------

/**
 * The calls that make `guardian` the account's one guardian, threshold 1: `enableModule(module)` on the Safe (left out
 * when it is already enabled), then `addGuardianWithThreshold(guardian, 1)` on the module. Both must run from the Safe:
 * in the deploy userOp's callData (Safe7579 executes them as the Safe), or in an owner Safe transaction.
 */
export function guardianSetupCalls(safe: Address, guardian: Address, opts: { moduleEnabled?: boolean; owners?: readonly Address[]; registry?: Registry } = {}): MultiSendCall[] {
  const registry = opts.registry ?? baseRegistry
  const module = recoveryModule(registry)
  const g = checkGuardian(getAddress(safe), guardian, opts.owners ?? [], registry)
  const enable: MultiSendCall = { to: getAddress(safe), value: 0n, data: encodeFunctionData({ abi: safeAbi, functionName: 'enableModule', args: [module] }) }
  const add: MultiSendCall = { to: module, value: 0n, data: encodeFunctionData({ abi: socialRecoveryModuleAbi, functionName: 'addGuardianWithThreshold', args: [g, 1n] }) }
  return opts.moduleEnabled ? [add] : [enable, add]
}

/**
 * The relay's allowlist for (b): true only for exactly `guardianSetupCalls(safe, guardian)` (with or without the enable),
 * as the owner Safe transaction `guardianSetupTx` builds it. Nothing else is sent on the owner's behalf under this name.
 */
export function isGuardianSetupOnly(tx: SafeTx, safe: Address, guardian: Address, registry: Registry = baseRegistry): boolean {
  if (tx.value !== 0n || tx.refund !== undefined) return false
  let ok = false
  for (const moduleEnabled of [false, true]) {
    let want: SafeTx
    try {
      want = guardianSetupTx(safe, guardian, tx.nonce, { moduleEnabled, registry })
    } catch {
      return false
    }
    ok ||= isAddressEqual(want.to, tx.to) && want.operation === tx.operation && want.data.toLowerCase() === tx.data.toLowerCase()
  }
  return ok
}

/** (b): the owner Safe transaction for an existing Safe. Two calls go through MultiSendCallOnly 1.4.1; one is a plain call. */
export function guardianSetupTx(safe: Address, guardian: Address, nonce: bigint, opts: { moduleEnabled?: boolean; owners?: readonly Address[]; registry?: Registry } = {}): SafeTx {
  const registry = opts.registry ?? baseRegistry
  const calls = guardianSetupCalls(safe, guardian, { ...opts, registry })
  if (calls.length === 1) return { to: calls[0]!.to, value: 0n, data: calls[0]!.data, operation: OPERATION_CALL, nonce }
  const b = multiSendCallOnly(calls, registry)
  return { to: b.to, value: 0n, data: b.data, operation: b.operation, nonce }
}

// ---- reading -------------------------------------------------------------------------------------------------------------

export type RecoveryRequest = { approvals: bigint; newThreshold: bigint; executeAfter: bigint; newOwners: Address[] }

/** The Safe (backup-owner `readSafe`) plus what the module holds for it. */
export type GuardianRead =
  | (Extract<SafeRead, { kind: 'safe' }> & { moduleEnabled: boolean; guardians: Address[]; guardianThreshold: bigint; recoveryNonce: bigint; request: RecoveryRequest | null })
  | { kind: 'none' }
  | { kind: 'unread'; error: string }

/** What `readGuardian` needs from a client: a viem PublicClient fits. */
export type GuardianClient = {
  getCode(args: { address: Address }): Promise<Hex | undefined>
  readContract(args: { address: Address; abi: readonly unknown[]; functionName: string; args?: readonly unknown[] }): Promise<unknown>
}

/** Never throws: a failed read is `unread`. */
export async function readGuardian(client: GuardianClient, safe: Address, registry: Registry = baseRegistry): Promise<GuardianRead> {
  const s = await readSafe(client as OwnerClient, safe)
  if (s.kind !== 'safe') return s
  const module = recoveryModule(registry)
  try {
    const m = (functionName: string, args: readonly unknown[]) => client.readContract({ address: module, abi: socialRecoveryModuleAbi, functionName, args })
    const [moduleEnabled, guardians, guardianThreshold, recoveryNonce, req] = await Promise.all([
      client.readContract({ address: safe, abi: safeAbi, functionName: 'isModuleEnabled', args: [module] }) as Promise<boolean>,
      m('getGuardians', [safe]) as Promise<readonly Address[]>,
      m('threshold', [safe]) as Promise<bigint>,
      m('nonce', [safe]) as Promise<bigint>,
      m('getRecoveryRequest', [safe]) as Promise<{ guardiansApprovalCount: bigint; newThreshold: bigint; executeAfter: bigint; newOwners: readonly Address[] }>,
    ])
    const request = req.executeAfter > 0n ? { approvals: req.guardiansApprovalCount, newThreshold: req.newThreshold, executeAfter: BigInt(req.executeAfter), newOwners: req.newOwners.map((o) => getAddress(o)) } : null
    return { ...s, moduleEnabled, guardians: guardians.map((g) => getAddress(g)), guardianThreshold, recoveryNonce, request }
  } catch (e) {
    return { kind: 'unread', error: e instanceof Error ? e.message.split('\n')[0]! : String(e) }
  }
}

export type GuardianMethods = { signing: number; recovery: number; ok: boolean }

/**
 * The account rule on one deployed Safe, counting the guardian: owners that can sign, plus 1 when the module is enabled
 * and its guardians (none of them an owner) can reach their threshold. It holds when one method can be lost and the rest
 * still reach the Safe threshold or recover (`owners - threshold + recovery >= 1`), the same rule as `methodsOf`.
 */
export function guardianMethods(r: Extract<GuardianRead, { kind: 'safe' }>): GuardianMethods {
  const independent = r.guardians.filter((g) => !r.owners.some((o) => isAddressEqual(o, g)))
  const recovery = r.moduleEnabled && r.guardianThreshold >= 1n && BigInt(independent.length) >= r.guardianThreshold ? 1 : 0
  const signing = r.owners.length
  return { signing, recovery, ok: BigInt(signing) >= r.threshold && BigInt(signing) - r.threshold + BigInt(recovery) >= 1n }
}

// ---- (b): the plan for existing accounts, one Safe transaction per deployed chain -----------------------------------------

export type GuardianStep =
  /** Deployed, the passkey can sign: one Safe transaction, its hash for the passkey. */
  | { kind: 'setup'; target: SafeTarget; tx: SafeTx; safeTxHash: Hex; enables: boolean }
  /** The guardian is already this Safe's guardian with threshold 1 and the module enabled. */
  | { kind: 'present'; target: SafeTarget }
  /** Not deployed: the deploy userOp carries `calls` (`guardianSetupCalls`). */
  | { kind: 'at-deploy'; target: SafeTarget; calls: MultiSendCall[] }
  | {
      kind: 'blocked'
      target: SafeTarget
      reason: 'NOT_READ' | 'GUARD_SET' | 'NO_PASSKEY_OWNER' | 'THRESHOLD_NOT_ONE' | 'GUARDIAN_IS_OWNER' | 'OTHER_GUARDIANS' | 'RECOVERY_PENDING' | 'MODULE_STATE'
    }

/**
 * One step per target. Refuses to guess: a chain not read, a guard, a Safe with other guardians or a recovery under
 * way, or a guardian that is already an owner there (the #495 file-as-owner path: removing it is its own owner change)
 * is `blocked` with the reason. Planning again from fresh reads redoes only what is missing.
 */
export function planGuardian(targets: readonly SafeTarget[], reads: readonly GuardianRead[], guardian: Address, registry: Registry = baseRegistry): GuardianStep[] {
  if (targets.length !== reads.length) throw new Error('planGuardian: one read per target')
  const signer = address('SafeWebAuthnSharedSigner', registry)
  return targets.map((target, i): GuardianStep => {
    const r = reads[i]!
    const g = checkGuardian(target.safe, guardian, [], registry)
    if (r.kind === 'unread') return { kind: 'blocked', target, reason: 'NOT_READ' }
    if (r.kind === 'none') return { kind: 'at-deploy', target, calls: guardianSetupCalls(target.safe, g, { registry }) }
    if (r.owners.some((o) => isAddressEqual(o, g))) return { kind: 'blocked', target, reason: 'GUARDIAN_IS_OWNER' }
    if (r.request) return { kind: 'blocked', target, reason: 'RECOVERY_PENDING' }
    const has = r.guardians.some((x) => isAddressEqual(x, g))
    if (r.guardians.length > (has ? 1 : 0)) return { kind: 'blocked', target, reason: 'OTHER_GUARDIANS' }
    if (has && r.moduleEnabled && r.guardianThreshold === 1n) return { kind: 'present', target }
    // The guardian is stored but the module is off or its threshold is not 1: an owner change we did not plan.
    if (has) return { kind: 'blocked', target, reason: 'MODULE_STATE' }
    if (!isAddressEqual(r.guard, zeroAddress)) return { kind: 'blocked', target, reason: 'GUARD_SET' }
    if (r.threshold !== 1n) return { kind: 'blocked', target, reason: 'THRESHOLD_NOT_ONE' }
    if (!r.owners.some((o) => isAddressEqual(o, signer))) return { kind: 'blocked', target, reason: 'NO_PASSKEY_OWNER' }
    const tx = guardianSetupTx(target.safe, g, r.nonce, { moduleEnabled: r.moduleEnabled, owners: r.owners, registry })
    return { kind: 'setup', target, tx, safeTxHash: safeTxHashOf(target.safe, target.chainId, tx), enables: !r.moduleEnabled }
  })
}

// ---- (c): the recovery request, signed by the guardian, sent by anyone -------------------------------------------------

export type RecoveryParams = { chainId: number; safe: Address; newOwners: readonly Address[]; newThreshold?: bigint; nonce: bigint; registry?: Registry }

/** The EIP-712 data the guardian signs. Bound to the chain, the module, the Safe, the new owners and the module nonce. */
export function recoveryTypedData(p: RecoveryParams) {
  return {
    domain: { name: RECOVERY_MODULE_NAME, version: RECOVERY_MODULE_VERSION, chainId: p.chainId, verifyingContract: recoveryModule(p.registry ?? baseRegistry) },
    types: {
      ExecuteRecovery: [
        { name: 'wallet', type: 'address' },
        { name: 'newOwners', type: 'address[]' },
        { name: 'newThreshold', type: 'uint256' },
        { name: 'nonce', type: 'uint256' },
      ],
    },
    primaryType: 'ExecuteRecovery' as const,
    message: { wallet: getAddress(p.safe), newOwners: p.newOwners.map((o) => getAddress(o)), newThreshold: p.newThreshold ?? 1n, nonce: p.nonce },
  }
}

/** The module's `getRecoveryHash` for the same arguments. */
export function recoveryHash(p: RecoveryParams): Hex {
  return hashTypedData(recoveryTypedData(p))
}

/** New owners the module accepts and our account can live with: non-empty, distinct, none reserved, none a guardian. */
function checkNewOwners(safe: Address, newOwners: readonly Address[], guardians: readonly Address[], newThreshold: bigint, registry: Registry): Address[] {
  const owners = newOwners.map((o) => getAddress(o))
  if (!owners.length || newThreshold < 1n || BigInt(owners.length) < newThreshold) throw new GuardianError('BAD_OWNERS', 'The new owners do not reach the threshold.')
  if (new Set(owners.map((o) => o.toLowerCase())).size !== owners.length) throw new GuardianError('BAD_OWNERS', 'An owner is listed twice.')
  const bad = [...RESERVED, getAddress(safe), recoveryModule(registry), ...guardians]
  if (owners.some((o) => bad.some((b) => isAddressEqual(b, o)))) throw new GuardianError('BAD_OWNERS', 'A guardian, the account itself or a reserved address cannot be a new owner.')
  return owners
}

/**
 * The guardian's request as one call anyone can send (the relayer pays): `multiConfirmRecovery` with the signature and
 * `execute = true`, which starts the 7-day wait. `guardians` are the Safe's guardians as read; the module refuses a
 * guardian among the new owners at finalize, so it is refused here first.
 */
export function recoveryRequestCall(p: RecoveryParams & { guardian: Address; signature: Hex; guardians: readonly Address[] }): { to: Address; data: Hex } {
  const registry = p.registry ?? baseRegistry
  const newOwners = checkNewOwners(p.safe, p.newOwners, p.guardians, p.newThreshold ?? 1n, registry)
  if (!p.guardians.some((g) => isAddressEqual(g, p.guardian))) throw new GuardianError('BAD_GUARDIAN', 'The signer is not a guardian of this account.')
  if (size(p.signature) === 0) throw new GuardianError('BAD_GUARDIAN', 'The request has no signature.')
  return {
    to: recoveryModule(registry),
    data: encodeFunctionData({
      abi: socialRecoveryModuleAbi,
      functionName: 'multiConfirmRecovery',
      args: [getAddress(p.safe), newOwners, p.newThreshold ?? 1n, [{ signer: getAddress(p.guardian), signature: p.signature }], true],
    }),
  }
}

/** The guardian (a recovery file's key, a LocalAccount) signs the request for one chain. */
export async function signRecoveryRequest(guardian: LocalAccount, p: RecoveryParams): Promise<Hex> {
  if (!guardian.signTypedData) throw new Error('the guardian cannot sign typed data')
  return guardian.signTypedData(recoveryTypedData(p))
}

/** After the wait, anyone (the operator) finalizes. */
export function finalizeRecoveryCall(safe: Address, registry: Registry = baseRegistry): { to: Address; data: Hex } {
  return { to: recoveryModule(registry), data: encodeFunctionData({ abi: socialRecoveryModuleAbi, functionName: 'finalizeRecovery', args: [getAddress(safe)] }) }
}

/** True when the request can be finalized at `now` (seconds): the module's own `block.timestamp >= executeAfter`. */
export function canFinalize(request: RecoveryRequest | null, now: bigint): boolean {
  return !!request && now >= request.executeAfter
}

// ---- the owner after recovery -------------------------------------------------------------------------------------------

/** The text the recovery file signs to derive the recovery owner. Names the account, so each account gets its own key. */
export function recoveryOwnerMessage(account: Address): string {
  return `Mamoru recovery owner\nAccount: ${getAddress(account)}\nVersion: 1`
}

const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n

/**
 * The EOA a recovery makes the owner, derived from the recovery file's key: keccak256 of its signature over
 * `recoveryOwnerMessage(account)`. ECDSA signing here is deterministic (RFC 6979), so the same file gives the same owner
 * on every chain and on every try, and the file is all the user needs during the wait. It is never the guardian (the
 * module forbids that) and is used once: to hand over to the new passkey (`handoverTx`).
 */
export async function deriveRecoveryOwner(file: LocalAccount, account: Address): Promise<LocalAccount> {
  if (!file.signMessage) throw new Error('the recovery file cannot sign')
  const sig = await file.signMessage({ message: recoveryOwnerMessage(account) })
  const key = keccak256(concat([stringToHex('mamoru-recovery-owner-v1'), sig]))
  const k = BigInt(key)
  if (k === 0n || k >= SECP256K1_N) throw new Error('derived key out of range; sign again')
  const owner = privateKeyToAccount(key)
  if (isAddressEqual(owner.address, file.address)) throw new Error('derived owner equals the guardian')
  return owner
}

/**
 * After `finalizeRecovery` with `newOwners = [recoveryOwner]`: the Safe transaction the recovery owner signs to put the
 * new passkey in its place. MultiSend 1.4.1 (it allows the delegatecall `configure` needs): configure
 * SafeWebAuthnSharedSigner with the new passkey for this Safe, then `swapOwner(SENTINEL, recoveryOwner, sharedSigner)`.
 * The owners end as `[sharedSigner]`, threshold 1, the guardian still set: one signer and one recovery.
 * `nonce` is the Safe nonce after finalize (module transactions do not move it), so it can be signed before finalize.
 */
export function handoverTx(safe: Address, recoveryOwner: Address, passkey: WebAuthnSigner, nonce: bigint, registry: Registry = baseRegistry): SafeTx {
  if (passkey.x === 0n || passkey.y === 0n) throw new GuardianError('BAD_PASSKEY', 'The new passkey has no public key.')
  const signer = address('SafeWebAuthnSharedSigner', registry)
  const cfg = configureSharedSigner(passkey.x, passkey.y, passkey.verifiers, registry)
  const swap = { to: getAddress(safe), data: encodeFunctionData({ abi: safeAbi, functionName: 'swapOwner', args: [SENTINEL, getAddress(recoveryOwner), signer] }), operation: OPERATION_CALL }
  const packed = concat([cfg, swap].map((c) => encodePacked(['uint8', 'address', 'uint256', 'uint256', 'bytes'], [c.operation, c.to, 0n, BigInt(size(c.data)), c.data])))
  return {
    to: address('MultiSend_141', registry),
    value: 0n,
    data: encodeFunctionData({ abi: multiSendCallOnlyAbi, functionName: 'multiSend', args: [packed] }),
    operation: OPERATION_DELEGATECALL,
    nonce,
  }
}

// ---- (d): the owner cancels ----------------------------------------------------------------------------------------------

/** The owner Safe transaction that cancels a pending request on this chain (msg.sender is the Safe). Any owner signs it. */
export function cancelRecoveryTx(nonce: bigint, registry: Registry = baseRegistry): SafeTx {
  return { to: recoveryModule(registry), value: 0n, data: encodeFunctionData({ abi: socialRecoveryModuleAbi, functionName: 'cancelRecovery' }), operation: OPERATION_CALL, nonce }
}

/** The relay's allowlist for (d): exactly `cancelRecoveryTx`, a plain call with no value and no refund. */
export function isCancelRecoveryOnly(tx: SafeTx, registry: Registry = baseRegistry): boolean {
  const want = cancelRecoveryTx(tx.nonce, registry)
  return isAddressEqual(tx.to, want.to) && tx.value === 0n && tx.operation === OPERATION_CALL && tx.refund === undefined && tx.data.toLowerCase() === want.data.toLowerCase()
}
