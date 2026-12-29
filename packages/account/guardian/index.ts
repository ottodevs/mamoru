// otto/mamoru#512: the recovery file as a guardian of the account's Safe, with a 7-day delay, instead of an owner.
//
// The module is Candide's SocialRecoveryModule 0.0.1 (`RECOVERY_MODULE`, same runtime code on Base, Monad and Ethereum,
// recoveryPeriod 604800 s baked into the code). What it does, read from the verified source:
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
//   new owner cannot be a passkey on the shared signer directly. Here it is an EOA derived from the recovery file's key
//   (`deriveRecoveryOwner`), which signs, with the request, one hand-over Safe transaction (`handoverTx`) that
//   configures the new passkey on the shared signer, adds it and removes itself. The relayer sends finalize and that
//   hand-over in one transaction (`finalizeWithHandoverCall`); finalize is permissionless, so a lone finalize by someone
//   else is followed by the hand-over alone (`nextRecoveryStep`). The guardian stays a guardian through all of it.
//
// Recovery is per chain: each deployed Safe has its own guardians, nonce and request, so each needs its own signature,
// its own wait and its own finalize. Pure builders and reads; nothing here signs with a passkey or sends anything.
import { concat, encodeFunctionData, encodePacked, getAddress, hashTypedData, isAddressEqual, keccak256, parseAbi, size, zeroAddress, type LocalAccount } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { Address, Hex } from '@mamoru/domain'
import { address, baseRegistry, multiSendCallOnlyAbi, safeAbi, type Registry } from '@mamoru/registry'
import { configureSharedSigner, execTransactionData, multiSendCallOnly, OPERATION_CALL, OPERATION_DELEGATECALL, type MultiSendCall, type SafeTx, type WebAuthnSigner } from '../safe/index.ts'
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

// The module's address and the chains it was read on live in ./module.ts, a leaf module: the account's setup derivation
// (recovery/) needs them, and importing this file from there would close an import cycle through backup-owner and live.
export { RECOVERY_MODULE, RECOVERY_MODULE_CODEHASH, RECOVERY_MODULE_CHAINS, recoveryModule } from './module.ts'
import { recoveryModule } from './module.ts'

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
 * The account rule on one deployed Safe, counting the guardian: it holds when any one method can be lost and the rest
 * still reach the Safe threshold, or can still recover. Methods: each owner, and the recovery file. The file is the
 * guardian (when the module is enabled and its guardians, none of them an owner, reach their threshold) together with
 * every owner derived from it (`fileOwners`, e.g. `deriveRecoveryOwner` right after a finalize): one secret, one method,
 * so losing or leaking the file takes all of them at once. Without `fileOwners` it is the rule of `methodsOf`.
 */
export function guardianMethods(r: Extract<GuardianRead, { kind: 'safe' }>, fileOwners: readonly Address[] = []): GuardianMethods {
  const independent = r.guardians.filter((g) => !r.owners.some((o) => isAddressEqual(o, g)))
  const guardianOk = r.moduleEnabled && r.guardianThreshold >= 1n && BigInt(independent.length) >= r.guardianThreshold
  const ofFile = r.owners.filter((o) => fileOwners.some((f) => isAddressEqual(f, o))).length
  const total = BigInt(r.owners.length)
  // Each method lost in turn: an owner other than the file's, or the file (its owners and the guardian together).
  const losses: { signers: number; keepsRecovery: boolean }[] = [
    ...r.owners.filter((o) => !fileOwners.some((f) => isAddressEqual(f, o))).map(() => ({ signers: 1, keepsRecovery: guardianOk })),
    ...(guardianOk || ofFile ? [{ signers: ofFile, keepsRecovery: false }] : []),
  ]
  const ok = total >= r.threshold && losses.length > 0 && losses.every((l) => total - BigInt(l.signers) >= r.threshold || l.keepsRecovery)
  return { signing: r.owners.length, recovery: guardianOk ? 1 : 0, ok }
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
      reason: 'NOT_READ' | 'GUARD_SET' | 'NO_PASSKEY_OWNER' | 'THRESHOLD_NOT_ONE' | 'GUARDIAN_IS_OWNER' | 'OTHER_GUARDIANS' | 'RECOVERY_PENDING' | 'MODULE_STATE' | 'UNKNOWN_MODULE'
    }

/**
 * One step per target. Refuses to guess: a chain not read, a guard, a Safe with other guardians or a recovery under
 * way, or a guardian that is already an owner there (the #495 file-as-owner path: removing it is its own owner change)
 * is `blocked` with the reason. Planning again from fresh reads redoes only what is missing.
 * otto/mamoru#613: with `approver`, an owner of one Safe, one target at a time (as planBackupOwner).
 */
export function planGuardian(targets: readonly SafeTarget[], reads: readonly GuardianRead[], guardian: Address, registry: Registry = baseRegistry, approver?: Address): GuardianStep[] {
  if (targets.length !== reads.length) throw new Error('planGuardian: one read per target')
  if (approver && targets.length > 1) throw new Error('planGuardian: one target when the owner that signs is given')
  // otto/mamoru#613: the owner that signs the setup (the passkey the account was created with, unless another one approves).
  const signer = approver ?? address('SafeWebAuthnSharedSigner', registry)
  return targets.map((target, i): GuardianStep => {
    const r = reads[i]!
    const g = checkGuardian(target.safe, guardian, [], registry)
    if (r.kind === 'unread') return { kind: 'blocked', target, reason: 'NOT_READ' }
    if (r.kind === 'none') return { kind: 'at-deploy', target, calls: guardianSetupCalls(target.safe, g, { registry }) }
    if (r.owners.some((o) => isAddressEqual(o, g))) return { kind: 'blocked', target, reason: 'GUARDIAN_IS_OWNER' }
    if (r.request) return { kind: 'blocked', target, reason: 'RECOVERY_PENDING' }
    // A Safe module other than Safe7579 and this one can act for the Safe outside the owners: not ours to vouch for.
    const known = [address('Safe7579', registry), recoveryModule(registry)]
    if (r.moreModules || r.modules.some((m) => !known.some((k) => isAddressEqual(k, m)))) return { kind: 'blocked', target, reason: 'UNKNOWN_MODULE' }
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
  // SafeWebAuthnSharedSigner would come back with the lost passkey's configuration: the module cannot configure it.
  const bad = [...RESERVED, getAddress(safe), recoveryModule(registry), address('SafeWebAuthnSharedSigner', registry), ...guardians]
  if (owners.some((o) => bad.some((b) => isAddressEqual(b, o)))) throw new GuardianError('BAD_OWNERS', 'A guardian, the passkey signer, the account itself or a reserved address cannot be a new owner.')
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

/** True when `finalizeRecovery` can run at `now` (seconds): the module's own `block.timestamp >= executeAfter`. */
export function canFinalize(request: RecoveryRequest | null, now: bigint): boolean {
  return !!request && now >= request.executeAfter
}

// ---- the owner after recovery -------------------------------------------------------------------------------------------

const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n
const RECOVERY_OWNER_TAG = 'mamoru-recovery-owner-v1'

/**
 * The EOA a recovery makes the owner, derived from the recovery file's private key and the account:
 * `keccak256(tag ‖ fileKey ‖ account)`. No signature is involved, so no other site can get it signed out of the file,
 * and no signing library changes it. The same file gives the same owner on every chain and every try; each account its
 * own. It is never the guardian (the module forbids that) and is used once, to sign the hand-over to a new passkey (`handoverTx`).
 */
export function deriveRecoveryOwner(fileKey: Hex, account: Address): LocalAccount {
  if (size(fileKey) !== 32) throw new Error('the recovery file key must be 32 bytes')
  const key = keccak256(encodePacked(['string', 'bytes32', 'address'], [RECOVERY_OWNER_TAG, fileKey, getAddress(account)]))
  const k = BigInt(key)
  if (k === 0n || k >= SECP256K1_N) throw new Error('derived key out of range')
  const owner = privateKeyToAccount(key)
  if (isAddressEqual(owner.address, privateKeyToAccount(fileKey).address)) throw new Error('derived owner equals the guardian')
  return owner
}

// P-256 (secp256r1): y^2 = x^3 - 3x + b over p.
const P256_P = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn
const P256_B = 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn
const mod = (a: bigint) => ((a % P256_P) + P256_P) % P256_P

/** A passkey public key that SafeWebAuthnSharedSigner can verify: a point on P-256 and a verifier set. */
export function checkPasskey(p: WebAuthnSigner): void {
  const onCurve = p.x > 0n && p.y > 0n && p.x < P256_P && p.y < P256_P && mod(p.y * p.y) === mod(p.x * p.x * p.x - 3n * p.x + P256_B)
  if (!onCurve) throw new GuardianError('BAD_PASSKEY', 'The new passkey is not a P-256 public key.')
  const precompile = p.verifiers >> 160n
  const fallback = p.verifiers & ((1n << 160n) - 1n)
  if (p.verifiers >> 176n !== 0n || (precompile === 0n && fallback === 0n)) throw new GuardianError('BAD_PASSKEY', 'The new passkey has no verifier.')
}

/**
 * After `finalizeRecovery` with `newOwners = [recoveryOwner]`: ONE Safe transaction, signed by the recovery owner when
 * the request is made, that puts the new passkey in its place. MultiSend 1.4.1 (MultiSendCallOnly refuses the
 * delegatecall `configure` needs), delegatecalled by the Safe:
 *   1. delegatecall SafeWebAuthnSharedSigner.configure(new passkey) (the Safe's own storage),
 *   2. call Safe.addOwnerWithThreshold(sharedSigner, 1)      -> owners [sharedSigner, recoveryOwner],
 *   3. call Safe.removeOwner(sharedSigner, recoveryOwner, 1) -> owners [sharedSigner].
 * Module transactions do not move the Safe nonce, so `nonce` is the Safe nonce when the request is made. The relayer
 * sends it together with finalize (`finalizeWithHandoverCall`). `finalizeRecovery` is permissionless, though: if someone
 * else finalizes alone, the recovery owner is the only owner until the relayer sends this hand-over alone
 * (`nextRecoveryStep` says which), and whoever holds the recovery file can sign with it meanwhile.
 */
export function handoverTx(safe: Address, recoveryOwner: Address, passkey: WebAuthnSigner, nonce: bigint, registry: Registry = baseRegistry): SafeTx {
  checkPasskey(passkey)
  const signer = address('SafeWebAuthnSharedSigner', registry)
  const owner = getAddress(recoveryOwner)
  const self = getAddress(safe)
  if ([...RESERVED, self, signer, recoveryModule(registry)].some((b) => isAddressEqual(b, owner))) throw new GuardianError('BAD_OWNERS', 'This address cannot be the recovery owner.')
  const cfg = configureSharedSigner(passkey.x, passkey.y, passkey.verifiers, registry)
  const entries = [
    cfg,
    { to: self, data: encodeFunctionData({ abi: safeAbi, functionName: 'addOwnerWithThreshold', args: [signer, 1n] }), operation: OPERATION_CALL },
    { to: self, data: encodeFunctionData({ abi: safeAbi, functionName: 'removeOwner', args: [signer, owner, 1n] }), operation: OPERATION_CALL },
  ]
  const packed = concat(entries.map((c) => encodePacked(['uint8', 'address', 'uint256', 'uint256', 'bytes'], [c.operation, c.to, 0n, BigInt(size(c.data)), c.data])))
  return { to: address('MultiSend_141', registry), value: 0n, data: encodeFunctionData({ abi: multiSendCallOnlyAbi, functionName: 'multiSend', args: [packed] }), operation: OPERATION_DELEGATECALL, nonce }
}

/** True only for exactly `handoverTx(safe, recoveryOwner, passkey, tx.nonce)`: no value, no refund. The relay's allowlist. */
export function isHandoverOnly(tx: SafeTx, safe: Address, recoveryOwner: Address, passkey: WebAuthnSigner, registry: Registry = baseRegistry): boolean {
  let want: SafeTx
  try {
    want = handoverTx(safe, recoveryOwner, passkey, tx.nonce, registry)
  } catch {
    return false
  }
  return isAddressEqual(tx.to, want.to) && tx.value === 0n && tx.operation === want.operation && tx.refund === undefined && tx.data.toLowerCase() === want.data.toLowerCase()
}

const multicall3Abi = parseAbi(['struct Call3 { address target; bool allowFailure; bytes callData; }', 'struct Result { bool success; bytes returnData; }', 'function aggregate3(Call3[] calls) payable returns (Result[] returnData)'])

/**
 * The relayer's one transaction after the wait: Multicall3.aggregate3 with `finalizeRecovery(safe)` then
 * `safe.execTransaction(handover, recoveryOwnerSignature)`, neither allowed to fail. Both land in the same transaction
 * or neither does: when the relayer finalizes, the recovery owner is never an owner at the end of any block. The hand-over has no refund
 * (safeTxGas = gasPrice = 0), so a failing inner call reverts execTransaction (GS013) and with it the finalize.
 */
export function finalizeWithHandoverCall(safe: Address, handover: SafeTx, recoveryOwnerSignature: Hex, registry: Registry = baseRegistry): { to: Address; data: Hex } {
  if (handover.refund !== undefined || handover.value !== 0n) throw new GuardianError('BAD_OWNERS', 'The hand-over must carry no value and no refund.')
  const fin = finalizeRecoveryCall(safe, registry)
  return {
    to: address('Multicall3', registry),
    data: encodeFunctionData({
      abi: multicall3Abi,
      functionName: 'aggregate3',
      args: [
        [
          { target: fin.to, allowFailure: false, callData: fin.data },
          { target: getAddress(safe), allowFailure: false, callData: execTransactionData(handover, recoveryOwnerSignature) },
        ],
      ],
    }),
  }
}

/** The hand-over alone, for a Safe someone else already finalized (`nextRecoveryStep` = `handover`). Anyone sends it. */
export function handoverCall(safe: Address, handover: SafeTx, recoveryOwnerSignature: Hex): { to: Address; data: Hex } {
  if (handover.refund !== undefined || handover.value !== 0n) throw new GuardianError('BAD_OWNERS', 'The hand-over must carry no value and no refund.')
  return { to: getAddress(safe), data: execTransactionData(handover, recoveryOwnerSignature) }
}

export type RecoveryNext =
  /** No request and the recovery owner is not an owner: nothing to send. */
  | { kind: 'none' }
  /** A request for this recovery owner, still in its wait. */
  | { kind: 'wait'; executeAfter: bigint }
  /** The wait is over: send `finalizeWithHandoverCall`. */
  | { kind: 'finalize-with-handover' }
  /** Someone finalized alone: the recovery owner is an owner now; send `handoverCall` at once. */
  | { kind: 'handover' }
  /** The Safe nonce moved since the hand-over was signed: it can never execute; the recovery file must sign it again. */
  | { kind: 're-sign'; safeNonce: bigint }
  /** The pending request is for other owners than this recovery: not ours to finalize (an owner should cancel it). */
  | { kind: 'foreign-request'; newOwners: Address[] }

/**
 * What the relayer (operator) does next for one Safe, from a fresh read, the signed hand-over and `now` (seconds).
 * Checked before every send, so a stale hand-over never takes a finalize with it and a lone finalize never waits.
 */
export function nextRecoveryStep(r: Extract<GuardianRead, { kind: 'safe' }>, handover: SafeTx, recoveryOwner: Address, now: bigint): RecoveryNext {
  const fresh = handover.nonce === r.nonce
  if (r.owners.some((o) => isAddressEqual(o, recoveryOwner))) return fresh ? { kind: 'handover' } : { kind: 're-sign', safeNonce: r.nonce }
  const req = r.request
  if (!req) return { kind: 'none' }
  if (req.newOwners.length !== 1 || !isAddressEqual(req.newOwners[0]!, recoveryOwner)) return { kind: 'foreign-request', newOwners: req.newOwners }
  if (now < req.executeAfter) return { kind: 'wait', executeAfter: req.executeAfter }
  return fresh ? { kind: 'finalize-with-handover' } : { kind: 're-sign', safeNonce: r.nonce }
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

// ---- otto/mamoru#594: the owner removes the recovery file ----------------------------------------------------------------

/**
 * The owner Safe transaction that revokes `guardian` on the module (msg.sender is the Safe), keeping the guardian
 * threshold at the guardians left (0 when none is: the module then holds no way to recover). `prev` is the guardian before
 * it in the module's list (SENTINEL for the first). The module stays enabled: only the guardian goes.
 */
export function revokeGuardianTx(prev: Address, guardian: Address, remaining: bigint, nonce: bigint, registry: Registry = baseRegistry): SafeTx {
  const threshold = remaining > 0n ? 1n : 0n
  return { to: recoveryModule(registry), value: 0n, data: encodeFunctionData({ abi: socialRecoveryModuleAbi, functionName: 'revokeGuardianWithThreshold', args: [getAddress(prev), getAddress(guardian), threshold] }), operation: OPERATION_CALL, nonce }
}

/** The relay's allowlist for the removal: exactly `revokeGuardianTx`, a plain call with no value and no refund. */
export function isRevokeGuardianOnly(tx: SafeTx, prev: Address, guardian: Address, remaining: bigint, registry: Registry = baseRegistry): boolean {
  const want = revokeGuardianTx(prev, guardian, remaining, tx.nonce, registry)
  return isAddressEqual(tx.to, want.to) && tx.value === 0n && tx.operation === OPERATION_CALL && tx.refund === undefined && tx.data.toLowerCase() === want.data.toLowerCase()
}

/** The guardian before `guardian` in the module's list (`getGuardians` order): SENTINEL for the first; null when it is not one. */
export function prevGuardianOf(guardians: readonly Address[], guardian: Address): Address | null {
  const i = guardians.findIndex((g) => isAddressEqual(g, guardian))
  if (i < 0) return null
  return i === 0 ? SENTINEL : getAddress(guardians[i - 1]!)
}

// ---- the read as plain JSON ----------------------------------------------------------------------------------------------

/** What the app and the operator answer about one Safe's guardian: read from chain, never from a record. */
export type GuardianStatusJson =
  | {
      state: 'deployed'
      chainId: number
      safe: string
      owners: string[]
      threshold: string
      /** The Safe's nonce. */
      nonce: string
      moduleEnabled: boolean
      guardians: string[]
      guardianThreshold: string
      recoveryNonce: string
      /** A recovery under way on this chain: its new owners and the unix second after which anyone can finalize it. */
      request: { newOwners: string[]; newThreshold: string; approvals: string; executeAfter: string } | null
      methods: GuardianMethods
      /**
       * Security panel round 2, the operator's live check now: every guardian is the recovery file's plain key or a trusted
       * Safe that still passes its checks (owners outside the account, no contract owner, no module). Absent: not checked.
       */
      guardiansIndependent?: boolean
      /** Spec 018 RC-38, from the operator's record: a recovery ended with owners Mamoru does not know as this account's. */
      heldByOthers?: true
    }
  | { state: 'not-deployed'; chainId: number; safe: string }
  | { state: 'not-read'; chainId: number; safe: string }

/** `readGuardian`'s answer as plain JSON (addresses lowercase, integers as decimal strings). */
export function guardianStatusJson(chainId: number, safe: Address, r: GuardianRead): GuardianStatusJson {
  const at = { chainId, safe: safe.toLowerCase() }
  if (r.kind === 'none') return { state: 'not-deployed', ...at }
  if (r.kind === 'unread') return { state: 'not-read', ...at }
  const lower = (a: readonly Address[]) => a.map((x) => x.toLowerCase())
  return {
    state: 'deployed',
    ...at,
    owners: lower(r.owners),
    threshold: r.threshold.toString(),
    nonce: r.nonce.toString(),
    moduleEnabled: r.moduleEnabled,
    guardians: lower(r.guardians),
    guardianThreshold: r.guardianThreshold.toString(),
    recoveryNonce: r.recoveryNonce.toString(),
    request: r.request ? { newOwners: lower(r.request.newOwners), newThreshold: r.request.newThreshold.toString(), approvals: r.request.approvals.toString(), executeAfter: r.request.executeAfter.toString() } : null,
    methods: guardianMethods(r),
  }
}
