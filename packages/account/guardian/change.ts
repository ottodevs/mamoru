// The calls that change the guardians of a Safe, and nothing that reads a chain or knows an account: a leaf, as ./module.ts. The
// set-up of the account's Safe on Ethereum (one-auth/) runs them in its own transaction, and importing ./index.ts from there would
// close an import cycle through backup-owner and live. ./index.ts gives all of it again.
import { encodeFunctionData, getAddress, isAddressEqual, parseAbi, zeroAddress } from 'viem'
import type { Address } from '@mamoru/domain'
import { address, baseRegistry, safeAbi, type Registry } from '@mamoru/registry'
import { OPERATION_CALL, type MultiSendCall } from '../safe/index.ts'
import { recoveryModule, recoveryModulePin, recoveryModules } from './module.ts'

/** The first link of a Safe's lists, and of the module's (backup-owner/ has the same). */
const SENTINEL = '0x0000000000000000000000000000000000000001' as Address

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

export class GuardianError extends Error {
  constructor(
    readonly code: 'BAD_GUARDIAN' | 'BAD_OWNERS' | 'BAD_PASSKEY' | 'NOT_READ',
    message: string,
  ) {
    super(message)
    this.name = 'GuardianError'
  }
}

export const RESERVED = [zeroAddress, SENTINEL]

/** A guardian must be a real address that is not the Safe, the module, the passkey signer or one of the given owners. */
export function checkGuardian(safe: Address, guardian: Address, owners: readonly Address[], registry: Registry): Address {
  const g = getAddress(guardian)
  const bad = [...RESERVED, safe, ...recoveryModules(registry).map((m) => m.address), address('SafeWebAuthnSharedSigner', registry), ...owners]
  if (bad.some((b) => isAddressEqual(b, g))) throw new GuardianError('BAD_GUARDIAN', 'This address cannot be the guardian of this account.')
  return g
}

/**
 * What one approval of the owner does to the guardians of a Safe (otto/mamoru#615). The guardians in `add` go on `module`,
 * each at threshold 1, so any one of them opens a recovery alone. `enable`: the Safe turns `module` on first. `from`: the
 * recovery module the account leaves in the same transaction, with every guardian it holds there (as `getGuardians` lists
 * them) and the module before it in the Safe's list; those guardians are in `add` too, so none is lost on the way.
 */
export type GuardianChange = { module: Address; enable: boolean; add: Address[]; from?: { module: Address; prev: Address; guardians: Address[] } }

export const moduleCall = (to: Address, call: { functionName: 'addGuardianWithThreshold'; args: readonly [Address, bigint] } | { functionName: 'revokeGuardianWithThreshold'; args: readonly [Address, Address, bigint] }): MultiSendCall => ({ to, value: 0n, data: encodeFunctionData({ abi: socialRecoveryModuleAbi, ...call }) })

/** The calls of `change`, in order; all must run from the Safe, together or not at all. */
export function guardianChangeCalls(safe: Address, change: GuardianChange, opts: { owners?: readonly Address[]; registry?: Registry } = {}): MultiSendCall[] {
  const registry = opts.registry ?? baseRegistry
  const self = getAddress(safe)
  const module = getAddress(change.module)
  const add = change.add.map((g) => checkGuardian(self, g, opts.owners ?? [], registry))
  if (!add.length || new Set(add).size !== add.length) throw new GuardianError('BAD_GUARDIAN', 'The guardians to add are none, or one is listed twice.')
  const own = (call: { functionName: 'enableModule'; args: readonly [Address] } | { functionName: 'disableModule'; args: readonly [Address, Address] }): MultiSendCall => ({ to: self, value: 0n, data: encodeFunctionData({ abi: safeAbi, ...call }) })
  const calls: MultiSendCall[] = []
  if (change.from) {
    const from = getAddress(change.from.module)
    if (isAddressEqual(from, module) || !change.enable) throw new GuardianError('BAD_GUARDIAN', 'The account does not change its recovery module here.')
    if (change.from.guardians.some((g) => !add.some((a) => isAddressEqual(a, g)))) throw new GuardianError('BAD_GUARDIAN', 'A guardian of the account would be lost with its old module.')
    // Each one is the first of the list by the time it is its turn, so the one before it is always the sentinel.
    change.from.guardians.forEach((g, i) => calls.push(moduleCall(from, { functionName: 'revokeGuardianWithThreshold', args: [SENTINEL, getAddress(g), i < change.from!.guardians.length - 1 ? 1n : 0n] })))
    calls.push(own({ functionName: 'disableModule', args: [getAddress(change.from.prev), from] }))
  }
  if (change.enable) calls.push(own({ functionName: 'enableModule', args: [module] }))
  for (const g of add) calls.push(moduleCall(module, { functionName: 'addGuardianWithThreshold', args: [g, 1n] }))
  return calls
}

/**
 * otto/mamoru#613 (spec 018 RC-13): what leaves a Safe with its home's guardians, run in the same Safe transaction as something
 * else its owner signs there (the set-up of the account's Safe on Ethereum, before any money moves through it). `drop`: a file
 * the account was created with and its home has no more (that Safe starts with it: the set-up it copies names it), with the
 * guardian before it in the module's list, and the threshold the module is left with: 1 while another one stays, 0 when it was the
 * last. `add`, each at threshold 1. JSON-safe: whoever checks rebuilds it.
 */
export type GuardianFollow = { module: Address; enable: boolean; drop: { prev: Address; guardian: Address; threshold: 0 | 1 }[]; add: Address[] }

/** The calls of `follow`, from the Safe. The new guardians go first, so the file that leaves is never the only one it can count on. `owners`: the ones known, none of them can be a guardian. */
export function guardianFollowCalls(safe: Address, follow: GuardianFollow, registry: Registry = baseRegistry, owners: readonly Address[] = []): MultiSendCall[] {
  const module = recoveryModulePin(follow.module, registry)?.address
  if (!module) throw new GuardianError('BAD_GUARDIAN', 'The module is not a recovery module of this network.')
  if (follow.drop.length > 1 || (!follow.drop.length && !follow.add.length) || (follow.enable && (follow.drop.length || !isAddressEqual(module, recoveryModule(registry))))) throw new GuardianError('BAD_GUARDIAN', 'Not a change that follows the home.')
  const calls = follow.add.length ? guardianChangeCalls(safe, { module, enable: follow.enable, add: follow.add }, { registry, owners }) : []
  for (const d of follow.drop) {
    if (follow.add.some((g) => isAddressEqual(g, d.guardian))) throw new GuardianError('BAD_GUARDIAN', 'A guardian cannot leave and stay.')
    if (d.threshold !== 1 && (d.threshold !== 0 || follow.add.length)) throw new GuardianError('BAD_GUARDIAN', 'Not a threshold Mamoru sets.')
    // The module puts a new guardian first: the one before the file is the first of those added, when it was at the head.
    const last = follow.add[0]
    const prev = last && isAddressEqual(d.prev, SENTINEL) ? last : d.prev
    calls.push(moduleCall(module, { functionName: 'revokeGuardianWithThreshold', args: [getAddress(prev), getAddress(d.guardian), BigInt(d.threshold)] }))
  }
  return calls
}
