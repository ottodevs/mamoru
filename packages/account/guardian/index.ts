// otto/mamoru#512: the recovery file as a guardian of the account's Safe, with a delay, instead of an owner.
//
// The module is Candide's SocialRecoveryModule 0.0.1, whose wait is baked into the code: one deployment per wait (./module.ts,
// otto/mamoru#615). What it does, read from the verified source:
//
// - The Safe enables it (`enableModule`, a Safe self-call) and then calls `addGuardianWithThreshold(guardian, 1)` on it.
//   The module keeps the guardians per Safe (msg.sender); it refuses a guardian that is an owner of that Safe.
// - A guardian approves a new owner set by signing the EIP-712 `ExecuteRecovery(wallet, newOwners, newThreshold, nonce)`
//   (domain: "Social Recovery Module", "0.0.1", chain id, the module). Anyone can submit that signature with
//   `multiConfirmRecovery(..., execute = true)`: the guardian needs no gas, the relayer sends it. The signature is
//   checked with OpenZeppelin SignatureChecker (an EOA, or ERC-1271 for a contract guardian).
// - That starts a request: `executeAfter = now + the wait`, and the module nonce for the Safe moves on, so the signature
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
import { concat, encodeFunctionData, encodePacked, getAddress, hashTypedData, isAddress, isAddressEqual, keccak256, parseAbi, size, zeroAddress, type LocalAccount } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { Address, Hex } from '@mamoru/domain'
import { address, baseRegistry, multiSendCallOnlyAbi, safeAbi, type Registry } from '@mamoru/registry'
import { configureSharedSigner, execTransactionData, multiSendCallOnly, OPERATION_CALL, OPERATION_DELEGATECALL, type MultiSendCall, type SafeTx, type WebAuthnSigner } from '../safe/index.ts'
import { readSafe, safeTxHashOf, SENTINEL, type OwnerClient, type SafeRead, type SafeTarget } from '../backup-owner/index.ts'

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
export { longerModule, longestWaitSeconds, readRecoveryWait, RecoveryModuleCodeError, RECOVERY_MODULE, RECOVERY_WAIT_OFFSET, recoveryModule, recoveryModulePin, recoveryModules, recoveryWaits, setUpWaitSeconds, waitText } from './module.ts'
import { longerModule, RECOVERY_MODULE, recoveryModule, recoveryModulePin, recoveryModules } from './module.ts'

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
  const bad = [...RESERVED, safe, ...recoveryModules(registry).map((m) => m.address), address('SafeWebAuthnSharedSigner', registry), ...owners]
  if (bad.some((b) => isAddressEqual(b, g))) throw new GuardianError('BAD_GUARDIAN', 'This address cannot be the guardian of this account.')
  return g
}

// ---- (a) and (b): setting the guardian ----------------------------------------------------------------------------------

/**
 * What one approval of the owner does to the guardians of a Safe (otto/mamoru#615). The guardians in `add` go on `module`,
 * each at threshold 1, so any one of them opens a recovery alone. `enable`: the Safe turns `module` on first. `from`: the
 * recovery module the account leaves in the same transaction, with every guardian it holds there (as `getGuardians` lists
 * them) and the module before it in the Safe's list; those guardians are in `add` too, so none is lost on the way.
 */
export type GuardianChange = { module: Address; enable: boolean; add: Address[]; from?: { module: Address; prev: Address; guardians: Address[] } }

const moduleCall = (to: Address, call: { functionName: 'addGuardianWithThreshold'; args: readonly [Address, bigint] } | { functionName: 'revokeGuardianWithThreshold'; args: readonly [Address, Address, bigint] }): MultiSendCall => ({ to, value: 0n, data: encodeFunctionData({ abi: socialRecoveryModuleAbi, ...call }) })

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

/** The owner Safe transaction of `change`: one plain call, or several through MultiSendCallOnly 1.4.1. */
export function guardianChangeTx(safe: Address, change: GuardianChange, nonce: bigint, opts: { owners?: readonly Address[]; registry?: Registry } = {}): SafeTx {
  const registry = opts.registry ?? baseRegistry
  const calls = guardianChangeCalls(safe, change, { ...opts, registry })
  if (calls.length === 1) return { to: calls[0]!.to, value: 0n, data: calls[0]!.data, operation: OPERATION_CALL, nonce }
  const b = multiSendCallOnly(calls, registry)
  return { to: b.to, value: 0n, data: b.data, operation: b.operation, nonce }
}

/** The relay's allowlist: true only for exactly `guardianChangeTx(safe, change)`. Nothing else is sent under this name. */
export function isGuardianChangeOnly(tx: SafeTx, safe: Address, change: GuardianChange, registry: Registry = baseRegistry): boolean {
  if (tx.value !== 0n || tx.refund !== undefined) return false
  try {
    const want = guardianChangeTx(safe, change, tx.nonce, { registry })
    return isAddressEqual(want.to, tx.to) && want.operation === tx.operation && want.data.toLowerCase() === tx.data.toLowerCase()
  } catch {
    return false
  }
}

/** What one recovery module holds for a Safe, on or off: a guardian it keeps while it is off is one again once it is on. */
export type ModuleHolds = { module: Address; on: boolean; guardians: readonly Address[]; threshold: bigint; /** A recovery waits on it. */ waits: boolean }

/** The guardians a Safe has now: the ones of the modules it has on. */
export const guardiansOn = (holds: readonly ModuleHolds[]): Address[] => holds.flatMap((h) => (h.on ? h.guardians : []))

/**
 * What a person asked a set-up for: the guardians they named (`want`), and what every recovery module of the network holds for
 * the Safe (`holds`), read by whoever checks and never taken from who built the transaction. Absent: not read (a browser).
 */
export type GuardiansAsked = { want: readonly Address[]; holds?: readonly ModuleHolds[] }

/**
 * Whether `change` is one a person agreed to. It adds the guardians they asked for and nobody else, whatever is said of the ones
 * the account has: a guardian can take the account. The one exception carries its own proof: with `from`, those the same
 * transaction revokes on the module it leaves, where one that is not there reverts all of it, and it leaves it only for a longer
 * wait. It goes on a recovery module this chain's registry knows, the one for new set-ups unless the Safe has its module on
 * already. `holds` only narrows (`changeOnHeld`). Null, or what is wrong with it.
 */
export function guardianChangeProblem(change: GuardianChange, asked: GuardiansAsked, registry: Registry = baseRegistry): string | null {
  const among = (a: Address, list: readonly Address[]) => list.some((x) => isAddressEqual(x, a))
  if (!recoveryModulePin(change.module, registry)) return 'the module is not a recovery module of this network'
  if (change.enable && !isAddressEqual(change.module, recoveryModule(registry))) return 'the module is not the one new set-ups use'
  if (change.from && !recoveryModulePin(change.from.module, registry)) return 'the module it leaves is not a recovery module of this network'
  if (change.from && !longerModule(change.from.module, registry)) return 'it leaves a module for one that does not wait longer'
  const carried = change.from?.guardians ?? []
  if (change.add.some((g) => !among(g, asked.want) && !among(g, carried))) return 'it adds a guardian nobody asked for'
  if (asked.want.some((g) => !among(g, change.add) && !among(g, guardiansOn(asked.holds ?? [])))) return 'it leaves out a guardian that was asked for'
  return asked.holds ? changeOnHeld(change, asked.holds) : null
}

/**
 * `change` against what the modules hold: it adds to a module that is on, or turns on one that holds nothing (what it kept while
 * off would count again), with no other left on beside it; a move takes along exactly the guardians there are; and it changes
 * nothing under a recovery that waits, on any of them.
 */
function changeOnHeld(change: GuardianChange, holds: readonly ModuleHolds[]): string | null {
  const same = (a: readonly Address[], b: readonly Address[]) => a.length === b.length && a.every((x) => b.some((y) => isAddressEqual(x, y)))
  const target = holds.find((h) => isAddressEqual(h.module, change.module))
  const from = change.from && holds.find((h) => isAddressEqual(h.module, change.from!.module))
  if (!target || (change.from && !from)) return 'what the module holds was not read'
  if (holds.some((h) => h.waits)) return 'a recovery waits on the account'
  if (target.on === change.enable) return change.enable ? 'the module it turns on is on already' : 'the module it adds to is not on'
  if (change.enable ? target.guardians.length || target.threshold !== 0n : target.threshold !== (target.guardians.length ? 1n : 0n)) return 'the module holds guardians or a threshold nobody asked for'
  if (from ? !from.on : holds.some((h) => h.on && h !== target)) return from ? 'the module it leaves is not on' : 'the account has another recovery module on'
  if (from && from.threshold !== (from.guardians.length ? 1n : 0n)) return 'the module it leaves has another threshold'
  if (from && !same(from.guardians, change.from!.guardians)) return 'it does not take along exactly the guardians the account has'
  return null
}

/**
 * The recovery module a prepared transaction or a request names, as it travels: one of this chain's registry, or null. Absent: an
 * operator, a Worker or a page from before otto/mamoru#615, which knew one.
 */
export function preparedModule(module: unknown, registry: Registry = baseRegistry): Address | null {
  if (module === undefined) return RECOVERY_MODULE
  return typeof module === 'string' && isAddress(module, { strict: false }) ? (recoveryModulePin(module as Address, registry)?.address ?? null) : null
}

/** A prepared setup as it travels (the operator's GuardianToSign), as far as its guardians go. */
export type PreparedGuardians = { guardian?: unknown; guardians?: unknown; enables?: unknown; module?: unknown; waitSeconds?: unknown; from?: unknown }

/**
 * Why the wait said beside a prepared transaction or request is not the one its module fixes, or null: whoever signs is shown
 * that wait. Both absent: an operator from before otto/mamoru#615, which said neither.
 */
export function preparedWaitMismatch(p: { module?: unknown; waitSeconds?: unknown }, registry: Registry = baseRegistry): string | null {
  const module = preparedModule(p.module, registry)
  if (!module) return 'the module is not a recovery module of this network'
  if (p.module === undefined && p.waitSeconds === undefined) return null
  return p.waitSeconds === recoveryModulePin(module, registry)!.waitSeconds ? null : 'the wait is not the one its module has'
}

/**
 * The change a prepared setup makes: the one it says it is, once `tx` is rebuilt from it to the last byte. So its `add` is every
 * guardian a passkey's signature would put there, which is what a person is shown before it. Otherwise, why it is not one.
 */
export function preparedGuardianChange(tx: SafeTx, safe: Address, p: PreparedGuardians, registry: Registry = baseRegistry): GuardianChange | string {
  const at = (v: unknown) => (typeof v === 'string' && isAddress(v, { strict: false }) ? getAddress(v) : null)
  const list = (v: unknown) => (Array.isArray(v) && v.length <= 10 && v.every((x) => at(x)) ? v.map((x) => at(x)!) : null)
  const module = preparedModule(p.module, registry)
  const add = list(p.guardians === undefined ? [p.guardian] : p.guardians)
  if (!module) return 'the module is not a recovery module of this network'
  if (!add) return 'its guardians are malformed'
  let from: GuardianChange['from']
  if (p.from !== undefined) {
    const f = p.from as { module?: unknown; prev?: unknown; guardians?: unknown } | null
    const [m, prev, guardians] = [preparedModule(f?.module ?? null, registry), at(f?.prev), list(f?.guardians)]
    if (!m || !prev || !guardians) return 'the module it leaves is malformed'
    from = { module: m, prev, guardians }
  }
  // An older operator does not always say whether it turns the module on: either is the setup.
  for (const enable of p.enables === undefined ? [true, false] : [p.enables === true]) {
    const change: GuardianChange = { module, enable, add, ...(from ? { from } : {}) }
    if (isGuardianChangeOnly(tx, safe, change, registry)) return change
  }
  return 'not the guardian setup alone'
}

/**
 * What the Worker and the browser check of a prepared setup before a passkey signs it: `tx` is exactly the change it says it
 * is, that change is what was asked for (`guardianChangeProblem`), and the wait it says is its module's. Null, or why not.
 */
export function guardianSetupMismatch(tx: SafeTx, safe: Address, p: PreparedGuardians, asked: GuardiansAsked, registry: Registry = baseRegistry): string | null {
  const change = preparedGuardianChange(tx, safe, p, registry)
  return typeof change === 'string' ? change : (guardianChangeProblem(change, asked, registry) ?? preparedWaitMismatch(p, registry))
}

/**
 * The calls that make `guardian` the account's one guardian, threshold 1, on the module new set-ups use: `enableModule` on
 * the Safe (left out when it is already on), then `addGuardianWithThreshold(guardian, 1)`. Both must run from the Safe: in
 * the deploy userOp's callData (Safe7579 executes them as the Safe), or in an owner Safe transaction.
 */
export function guardianSetupCalls(safe: Address, guardian: Address, opts: { moduleEnabled?: boolean; owners?: readonly Address[]; registry?: Registry } = {}): MultiSendCall[] {
  const registry = opts.registry ?? baseRegistry
  return guardianChangeCalls(safe, { module: recoveryModule(registry), enable: !opts.moduleEnabled, add: [guardian] }, { ...opts, registry })
}

/** `isGuardianChangeOnly` for one guardian on the module new set-ups use, with or without turning it on. */
export function isGuardianSetupOnly(tx: SafeTx, safe: Address, guardian: Address, registry: Registry = baseRegistry): boolean {
  return [true, false].some((enable) => isGuardianChangeOnly(tx, safe, { module: recoveryModule(registry), enable, add: [guardian] }, registry))
}

/** (b): the owner Safe transaction of `guardianSetupCalls` for an existing Safe. */
export function guardianSetupTx(safe: Address, guardian: Address, nonce: bigint, opts: { moduleEnabled?: boolean; owners?: readonly Address[]; registry?: Registry } = {}): SafeTx {
  const registry = opts.registry ?? baseRegistry
  return guardianChangeTx(safe, { module: recoveryModule(registry), enable: !opts.moduleEnabled, add: [guardian] }, nonce, { ...opts, registry })
}

// ---- reading -------------------------------------------------------------------------------------------------------------

export type RecoveryRequest = { approvals: bigint; newThreshold: bigint; executeAfter: bigint; newOwners: Address[] }

/** A request that waits, and the module it waits on: its cancel is a call to that one. */
export type ModuleRequest = RecoveryRequest & { module: Address }

/**
 * The Safe (backup-owner `readSafe`) plus what its recovery module holds for it. `module`: the one that was read, which is the
 * one the Safe has on (`moduleEnabled`), or, with none on, the one a set-up would turn on. `recoveryModulesOn`: every
 * deployment of the registry the Safe has on (`isModuleEnabled`, however long its list of modules is; of a read of one module, that
 * one or none); more than one is nothing Mamoru did. `request`: the one on `module`. `requests`: every one that waits, on any module of the registry, on or off (one
 * that is off can be turned on again); the first is the one a person is shown: on a module that is on, and the next to end.
 * `modulesNotRead`: the modules about which nothing is said, because one of their reads failed. A `safe` read has some only
 * beside a request that was seen, so its empty `requests` always means none; an `unread` one keeps what it saw all the same.
 */
export type GuardianRead =
  | (Extract<SafeRead, { kind: 'safe' }> & { module: Address; recoveryModulesOn: Address[]; moduleEnabled: boolean; guardians: Address[]; guardianThreshold: bigint; recoveryNonce: bigint; request: RecoveryRequest | null; requests: ModuleRequest[]; modulesNotRead?: Address[] })
  | { kind: 'none' }
  | { kind: 'unread'; error: string; requests?: ModuleRequest[]; modulesNotRead?: Address[] }

/** What `readGuardian` needs from a client: a viem PublicClient fits. */
export type GuardianClient = {
  getCode(args: { address: Address }): Promise<Hex | undefined>
  readContract(args: { address: Address; abi: readonly unknown[]; functionName: string; args?: readonly unknown[] }): Promise<unknown>
}

/**
 * Modules on the Safe that nobody here can vouch for: any but Safe7579 and one recovery module of the registry. Null when there
 * is none. Any module acts for the Safe without its owners, so one of these can hold a recovery (or worse) that no read
 * of ours shows: a status must say so, never "no recovery". `modules`: the ones not known, as far as the first page lists them.
 */
export function unknownModules(r: Pick<Extract<GuardianRead, { kind: 'safe' }>, 'modules' | 'moreModules' | 'recoveryModulesOn'>, registry: Registry = baseRegistry): { modules: Address[] } | null {
  const known = [address('Safe7579', registry), ...recoveryModules(registry).map((m) => m.address)]
  const modules = r.modules.filter((m) => !known.some((k) => isAddressEqual(k, m)))
  return modules.length || r.moreModules || r.recoveryModulesOn.length > 1 ? { modules } : null
}

/**
 * Never throws: a failed read is `unread`. `at`: this module and no other, whichever the Safe has on: nothing is asked of the
 * others, so none that does not answer keeps a request on this one from being read or cancelled.
 * Without it, what waits is asked of every module on its own, and every request seen is in the answer whatever else failed:
 * never "no recovery" for a module nobody could ask, and never hidden, one that was seen.
 */
export async function readGuardian(client: GuardianClient, safe: Address, registry: Registry = baseRegistry, at?: Address): Promise<GuardianRead> {
  try {
    return await readModules(client, safe, registry, at)
  } catch (e) {
    return { kind: 'unread', error: e instanceof Error ? e.message.split('\n')[0]! : String(e) }
  }
}

async function readModules(client: GuardianClient, safe: Address, registry: Registry, at?: Address): Promise<GuardianRead> {
  const s = await readSafe(client as OwnerClient, safe)
  if (s.kind !== 'safe') return s
  const all = at ? [getAddress(at)] : recoveryModules(registry).map((m) => m.address)
  const ask = (address: Address, functionName: string) => client.readContract({ address, abi: socialRecoveryModuleAbi, functionName, args: [safe] })
  const requestOn = async (m: Address): Promise<ModuleRequest | null> => {
    const req = (await ask(m, 'getRecoveryRequest')) as { guardiansApprovalCount: bigint; newThreshold: bigint; executeAfter: bigint; newOwners: readonly Address[] }
    return req.executeAfter > 0n ? { module: m, approvals: req.guardiansApprovalCount, newThreshold: req.newThreshold, executeAfter: BigInt(req.executeAfter), newOwners: req.newOwners.map((o) => getAddress(o)) } : null
  }
  const [isOn, asked] = await Promise.all([
    Promise.allSettled(all.map((m) => client.readContract({ address: safe, abi: safeAbi, functionName: 'isModuleEnabled', args: [m] }) as Promise<boolean>)),
    Promise.allSettled(all.map(requestOn)),
  ])
  const recoveryModulesOn = all.filter((_, i) => isOn[i]!.status === 'fulfilled' && (isOn[i] as PromiseFulfilledResult<boolean>).value)
  const on = (m: Address) => recoveryModulesOn.some((x) => isAddressEqual(x, m))
  const requests = asked
    .flatMap((r) => (r.status === 'fulfilled' && r.value ? [r.value] : []))
    .sort((a, b) => Number(on(b.module)) - Number(on(a.module)) || (a.executeAfter < b.executeAfter ? -1 : a.executeAfter > b.executeAfter ? 1 : 0))
  const notRead = new Set(all.filter((_, i) => isOn[i]!.status === 'rejected' || asked[i]!.status === 'rejected'))
  const unread = (e: unknown): GuardianRead => ({ kind: 'unread', error: e instanceof Error ? e.message.split('\n')[0]! : String(e), ...(requests.length ? { requests } : {}), modulesNotRead: all.filter((m) => notRead.has(m)) })
  const module = recoveryModulesOn[0] ?? (at ? all[0]! : recoveryModule(registry))
  // Which one is the account's is known only when every one said whether it is on; and what it holds only from itself.
  const failed = isOn.find((r) => r.status === 'rejected') ?? asked[all.findIndex((m) => isAddressEqual(m, module))]
  if (failed?.status === 'rejected') return unread(failed.reason)
  if (!requests.length && notRead.size) return unread('whether a recovery waits was not read on every recovery module')
  try {
    const [guardians, guardianThreshold, recoveryNonce] = await Promise.all([ask(module, 'getGuardians') as Promise<readonly Address[]>, ask(module, 'threshold') as Promise<bigint>, ask(module, 'nonce') as Promise<bigint>])
    const { module: _, ...own } = requests.find((r) => isAddressEqual(r.module, module)) ?? { module }
    return {
      ...s,
      module,
      recoveryModulesOn,
      moduleEnabled: on(module),
      guardians: guardians.map((g) => getAddress(g)),
      guardianThreshold,
      recoveryNonce,
      request: 'executeAfter' in own ? own : null,
      requests,
      ...(notRead.size ? { modulesNotRead: all.filter((m) => notRead.has(m)) } : {}),
    }
  } catch (e) {
    notRead.add(module)
    return unread(e)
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
  // With the threshold met by the others, the recovery outlives any one guardian (the file and the team's Safe, either alone).
  const spare = guardianOk && BigInt(independent.length) > r.guardianThreshold
  // Each method lost in turn: an owner other than the file's, or the file (its owners and the guardian together).
  const losses: { signers: number; keepsRecovery: boolean }[] = [
    ...r.owners.filter((o) => !fileOwners.some((f) => isAddressEqual(f, o))).map(() => ({ signers: 1, keepsRecovery: guardianOk })),
    ...(guardianOk || ofFile ? [{ signers: ofFile, keepsRecovery: spare }] : []),
  ]
  const ok = total >= r.threshold && losses.length > 0 && losses.every((l) => total - BigInt(l.signers) >= r.threshold || l.keepsRecovery)
  return { signing: r.owners.length, recovery: guardianOk ? independent.length - Number(r.guardianThreshold) + 1 : 0, ok }
}

// ---- (b): the plan for existing accounts, one Safe transaction per deployed chain -----------------------------------------

export type GuardianStep =
  /** Deployed, the passkey can sign: one Safe transaction, its hash for the passkey. */
  | { kind: 'setup'; target: SafeTarget; tx: SafeTx; safeTxHash: Hex; enables: boolean; change: GuardianChange }
  /** They are already this Safe's guardians, threshold 1, on a recovery module that is on. */
  | { kind: 'present'; target: SafeTarget }
  /** Not deployed: the deploy userOp carries `calls` (`guardianSetupCalls`). */
  | { kind: 'at-deploy'; target: SafeTarget; calls: MultiSendCall[] }
  | {
      kind: 'blocked'
      target: SafeTarget
      reason: GuardianPlanBlock
    }

export type GuardianPlanBlock = 'NOT_READ' | 'GUARD_SET' | 'NO_PASSKEY_OWNER' | 'THRESHOLD_NOT_ONE' | 'GUARDIAN_IS_OWNER' | 'OTHER_GUARDIANS' | 'RECOVERY_PENDING' | 'MODULE_STATE' | 'UNKNOWN_MODULE'

/** The guardians that have power on a Safe now: a module that is off keeps its list, and nobody on it can do anything until it is turned on again. */
export const inPower = <A extends string>(r: { moduleEnabled: boolean; guardians: readonly A[] }): readonly A[] => (r.moduleEnabled ? r.guardians : [])

/**
 * Why nothing can be set up on a Safe as it was read, or null. `want`: the guardians asked for (none yet: only what stops any).
 * `signer`: the owner that would sign, null when nobody was named. What no approval can change comes first.
 */
export function guardianBlock(r: Extract<GuardianRead, { kind: 'safe' }>, o: { want: readonly Address[]; beside: readonly Address[]; signer: Address | null }, registry: Registry = baseRegistry): GuardianPlanBlock | null {
  const among = (a: Address, list: readonly Address[]) => list.some((x) => isAddressEqual(x, a))
  if (o.want.some((g) => among(g, r.owners))) return 'GUARDIAN_IS_OWNER'
  if (r.requests.length) return 'RECOVERY_PENDING'
  // A Safe module other than Safe7579 and one recovery module can act for the Safe outside the owners: not ours to vouch for.
  if (unknownModules(r, registry)) return 'UNKNOWN_MODULE'
  if (r.guardians.some((x) => !among(x, o.want) && !among(x, o.beside))) return 'OTHER_GUARDIANS'
  // Guardians stored while the module is off, or a threshold that is not 1: a change we did not plan.
  if (r.guardians.length ? !(r.moduleEnabled && r.guardianThreshold === 1n) : r.guardianThreshold !== 0n) return 'MODULE_STATE'
  if (!isAddressEqual(r.guard, zeroAddress)) return 'GUARD_SET'
  if (r.threshold !== 1n) return 'THRESHOLD_NOT_ONE'
  return o.signer && !among(o.signer, r.owners) ? 'NO_PASSKEY_OWNER' : null
}

export type GuardianPlanOptions = {
  /** otto/mamoru#613: the owner that signs. Absent: the passkey the account was created with. */
  approver?: Address
  /** otto/mamoru#615: guardians that may be on the Safe beside the ones asked for (the team's Safe, or the file beside it). */
  beside?: readonly Address[]
  /**
   * otto/mamoru#615: what each Safe holds on the module new set-ups use (`readGuardian(..., at)`), for a Safe that has one with
   * a shorter wait on (`longerModule`): it moves in the same transaction. Without it such a Safe keeps the module it has.
   */
  onSetUpModule?: readonly GuardianRead[]
}

/**
 * One step per target, for one guardian or for several at once. Refuses to guess: a chain not read, a guard, a Safe with
 * other guardians or a recovery under way, or a guardian that is already an owner there (the #495 file-as-owner path:
 * removing it is its own owner change) is `blocked` with the reason. Planning again from fresh reads redoes only what is
 * missing. otto/mamoru#613: with `approver`, one target at a time (as planBackupOwner).
 */
export function planGuardian(targets: readonly SafeTarget[], reads: readonly GuardianRead[], guardian: Address | readonly Address[], registry: Registry = baseRegistry, opts: GuardianPlanOptions = {}): GuardianStep[] {
  if (targets.length !== reads.length || (opts.onSetUpModule && targets.length !== opts.onSetUpModule.length)) throw new Error('planGuardian: one read per target')
  if (opts.approver && targets.length > 1) throw new Error('planGuardian: one target when the owner that signs is given')
  const signer = opts.approver ?? address('SafeWebAuthnSharedSigner', registry)
  const among = (a: Address, list: readonly Address[]) => list.some((x) => isAddressEqual(x, a))
  return targets.map((target, i): GuardianStep => {
    const r = reads[i]!
    const blocked = (reason: Extract<GuardianStep, { kind: 'blocked' }>['reason']): GuardianStep => ({ kind: 'blocked', target, reason })
    const want = (typeof guardian === 'string' ? [guardian as Address] : [...guardian]).map((g) => checkGuardian(target.safe, g, [], registry))
    if (r.kind === 'unread') return blocked('NOT_READ')
    const setUp = recoveryModule(registry)
    if (r.kind === 'none') return { kind: 'at-deploy', target, calls: guardianChangeCalls(target.safe, { module: setUp, enable: true, add: want }, { registry }) }
    const block = guardianBlock(r, { want, beside: opts.beside ?? [], signer }, registry)
    // A guard, a threshold or a signer stops an approval, not what the Safe holds already.
    const signing = block === 'GUARD_SET' || block === 'THRESHOLD_NOT_ONE' || block === 'NO_PASSKEY_OWNER'
    if (block && !signing) return blocked(block)
    const missing = want.filter((g) => !among(g, r.guardians))
    const next = r.moduleEnabled && longerModule(r.module, registry) ? opts.onSetUpModule?.[i] : undefined
    if (!missing.length && !next) return { kind: 'present', target }
    if (block) return blocked(block)
    let change: GuardianChange = { module: r.moduleEnabled ? r.module : setUp, enable: !r.moduleEnabled, add: missing }
    if (next) {
      if (next.kind !== 'safe' || !isAddressEqual(next.module, setUp)) return blocked('NOT_READ')
      // Whatever it already holds for this Safe would be live the moment it is turned on.
      if (next.guardians.length || next.guardianThreshold !== 0n || next.request) return blocked('MODULE_STATE')
      const at = r.modules.findIndex((m) => isAddressEqual(m, r.module))
      change = { module: setUp, enable: true, add: [...r.guardians, ...missing], from: { module: r.module, prev: at > 0 ? r.modules[at - 1]! : SENTINEL, guardians: [...r.guardians] } }
    }
    const tx = guardianChangeTx(target.safe, change, r.nonce, { owners: r.owners, registry })
    return { kind: 'setup', target, tx, safeTxHash: safeTxHashOf(target.safe, target.chainId, tx), enables: change.enable, change }
  })
}

// ---- (c): the recovery request, signed by the guardian, sent by anyone -------------------------------------------------

/** `module`: the recovery module the Safe has on. Always said: a request signed for another one is good nowhere. */
export type RecoveryParams = { chainId: number; safe: Address; newOwners: readonly Address[]; newThreshold?: bigint; nonce: bigint; module: Address; registry?: Registry }

/** The EIP-712 data the guardian signs. Bound to the chain, the module, the Safe, the new owners and the module nonce. */
export function recoveryTypedData(p: RecoveryParams) {
  return {
    domain: { name: RECOVERY_MODULE_NAME, version: RECOVERY_MODULE_VERSION, chainId: p.chainId, verifyingContract: getAddress(p.module) },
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
  const bad = [...RESERVED, getAddress(safe), ...recoveryModules(registry).map((m) => m.address), address('SafeWebAuthnSharedSigner', registry), ...guardians]
  if (owners.some((o) => bad.some((b) => isAddressEqual(b, o)))) throw new GuardianError('BAD_OWNERS', 'A guardian, the passkey signer, the account itself or a reserved address cannot be a new owner.')
  return owners
}

/**
 * The guardian's request as one call anyone can send (the relayer pays): `multiConfirmRecovery` with the signature and
 * `execute = true`, which starts the module's wait. `guardians` are the Safe's guardians as read; the module refuses a
 * guardian among the new owners at finalize, so it is refused here first.
 */
export function recoveryRequestCall(p: RecoveryParams & { guardian: Address; signature: Hex; guardians: readonly Address[] }): { to: Address; data: Hex } {
  const registry = p.registry ?? baseRegistry
  const newOwners = checkNewOwners(p.safe, p.newOwners, p.guardians, p.newThreshold ?? 1n, registry)
  if (!p.guardians.some((g) => isAddressEqual(g, p.guardian))) throw new GuardianError('BAD_GUARDIAN', 'The signer is not a guardian of this account.')
  if (size(p.signature) === 0) throw new GuardianError('BAD_GUARDIAN', 'The request has no signature.')
  return {
    to: getAddress(p.module),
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

/** After the wait, anyone (the operator) finalizes, on the module that holds the request. */
export function finalizeRecoveryCall(safe: Address, module: Address): { to: Address; data: Hex } {
  return { to: getAddress(module), data: encodeFunctionData({ abi: socialRecoveryModuleAbi, functionName: 'finalizeRecovery', args: [getAddress(safe)] }) }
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
  if ([...RESERVED, self, signer, ...recoveryModules(registry).map((m) => m.address)].some((b) => isAddressEqual(b, owner))) throw new GuardianError('BAD_OWNERS', 'This address cannot be the recovery owner.')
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
export function finalizeWithHandoverCall(safe: Address, module: Address, handover: SafeTx, recoveryOwnerSignature: Hex, registry: Registry = baseRegistry): { to: Address; data: Hex } {
  if (handover.refund !== undefined || handover.value !== 0n) throw new GuardianError('BAD_OWNERS', 'The hand-over must carry no value and no refund.')
  const fin = finalizeRecoveryCall(safe, module)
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

/** The owner Safe transaction that cancels the request waiting on `module` (msg.sender is the Safe). Any owner signs it. */
export function cancelRecoveryTx(nonce: bigint, module: Address): SafeTx {
  return { to: getAddress(module), value: 0n, data: encodeFunctionData({ abi: socialRecoveryModuleAbi, functionName: 'cancelRecovery' }), operation: OPERATION_CALL, nonce }
}

/** The relay's allowlist for (d): exactly `cancelRecoveryTx`, a plain call with no value and no refund. */
export function isCancelRecoveryOnly(tx: SafeTx, module: Address): boolean {
  const want = cancelRecoveryTx(tx.nonce, module)
  return isAddressEqual(tx.to, want.to) && tx.value === 0n && tx.operation === OPERATION_CALL && tx.refund === undefined && tx.data.toLowerCase() === want.data.toLowerCase()
}

// ---- otto/mamoru#594: the owner removes the recovery file ----------------------------------------------------------------

/**
 * The owner Safe transaction that revokes `guardian` on the module (msg.sender is the Safe), keeping the guardian
 * threshold at the guardians left (0 when none is: the module then holds no way to recover). `prev` is the guardian before
 * it in the module's list (SENTINEL for the first). The module stays enabled: only the guardian goes.
 */
export function revokeGuardianTx(prev: Address, guardian: Address, remaining: bigint, nonce: bigint, module: Address): SafeTx {
  const threshold = remaining > 0n ? 1n : 0n
  return { to: getAddress(module), value: 0n, data: encodeFunctionData({ abi: socialRecoveryModuleAbi, functionName: 'revokeGuardianWithThreshold', args: [getAddress(prev), getAddress(guardian), threshold] }), operation: OPERATION_CALL, nonce }
}

/** The relay's allowlist for the removal: exactly `revokeGuardianTx`, a plain call with no value and no refund. */
export function isRevokeGuardianOnly(tx: SafeTx, prev: Address, guardian: Address, remaining: bigint, module: Address): boolean {
  const want = revokeGuardianTx(prev, guardian, remaining, tx.nonce, module)
  return isAddressEqual(tx.to, want.to) && tx.value === 0n && tx.operation === OPERATION_CALL && tx.refund === undefined && tx.data.toLowerCase() === want.data.toLowerCase()
}

/** The guardian before `guardian` in the module's list (`getGuardians` order): SENTINEL for the first; null when it is not one. */
export function prevGuardianOf(guardians: readonly Address[], guardian: Address): Address | null {
  const i = guardians.findIndex((g) => isAddressEqual(g, guardian))
  if (i < 0) return null
  return i === 0 ? SENTINEL : getAddress(guardians[i - 1]!)
}

// ---- the read as plain JSON ----------------------------------------------------------------------------------------------

/** `module`: the recovery module it waits on, which its cancel names. Absent: an operator from before otto/mamoru#615, which knew one. */
export type RecoveryRequestJson = { newOwners: string[]; newThreshold: string; approvals: string; executeAfter: string; module?: string }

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
      /** otto/mamoru#615: the recovery module the Safe has on (null: none), and the wait it fixes, in seconds, from its code (null: not read). */
      module?: string | null
      waitSeconds?: number | null
      guardians: string[]
      guardianThreshold: string
      recoveryNonce: string
      /**
       * A recovery under way on this chain: its new owners and the unix second after which anyone can finalize it. With several,
       * the first of `requests`. Null only when no recovery module of the registry holds one, on or off.
       */
      request: RecoveryRequestJson | null
      /** otto/mamoru#615: all of them, when there is more than one (each on its own module, each cancelled on its own). */
      requests?: RecoveryRequestJson[]
      /** otto/mamoru#615: beside a request that was seen, the recovery modules that could not be read: whether another one waits there is not known. */
      modulesNotRead?: string[]
      /**
       * otto/mamoru#615: the Safe has a module on that Mamoru does not know, or two recovery modules (`unknownModules`). With it,
       * `request: null` says only that the modules Mamoru knows hold none. Absent: every module is known.
       */
      moduleProblem?: { code: 'UNKNOWN_MODULE'; modules: string[] }
      methods: GuardianMethods
      /**
       * Security panel round 2, the operator's live check now: every guardian is the recovery file's plain key or a trusted
       * Safe that still passes its checks (owners outside the account, no contract owner, no module). One of the team that does not
       * count (`uncountedGuardians`) is not looked at, and with no other guardian the answer is false. Absent: not checked.
       */
      guardiansIndependent?: boolean
      /**
       * otto/mamoru#615, from the operator's record: the guardians that are on this Safe and nobody has shown Mamoru whose they are:
       * neither the file that signed for the account, nor a Safe its owner chose here, nor the team's. Not to be
       * counted as a way back the owner has. Empty: every guardian is known. Absent: an operator from before does not say.
       */
      foundGuardians?: string[]
      /** Spec 018 RC-38, from the operator's record: a recovery ended with owners Mamoru does not know as this account's. */
      heldByOthers?: true
      /**
       * otto/mamoru#615: the guardians of the team that are no way back to count on, though each can recover the account: one that a single
       * key can act for, one of before, and one that is not as it should be now or could not be read for a while. Absent: none is known.
       */
      uncountedGuardians?: string[]
      /**
       * otto/mamoru#615: the team's Safe as a guardian. `offered`: this account can ask for it now, by name. `on`: it, or one the team
       * had before, is a guardian of this Safe, whatever is offered. `address`: that one, else the one that is offered. `keys`: how many
       * people it takes to act for it; null with no address. Two only for one created with two owners whose state shows that it sent
       * nothing, and while it counts: one that is on and is not as it should be now, or was not read for a while, is 1 whatever it was
       * created with. With 1 nobody can rule out that one person alone starts a recovery, also after a second one was added.
       */
      team?: { offered: boolean; address: string | null; on: boolean; keys?: 1 | 2 | null }
    }
  | { state: 'not-deployed'; chainId: number; safe: string }
  | {
      state: 'not-read'
      chainId: number
      safe: string
      /**
       * otto/mamoru#615: a recovery that was seen all the same (`requests`: all of them, when there is more than one), which can be
       * cancelled. Absent says nothing: not that there is none.
       */
      request?: RecoveryRequestJson
      requests?: RecoveryRequestJson[]
      /** The recovery modules that could not be read. Absent: the Safe itself was not. */
      modulesNotRead?: string[]
    }

/** `readGuardian`'s answer as plain JSON (addresses lowercase, integers as decimal strings). `waitSeconds`: `readRecoveryWait` of its module. `registry`: the one it was read with. */
export function guardianStatusJson(chainId: number, safe: Address, r: GuardianRead, waitSeconds: number | null = null, registry: Registry = baseRegistry): GuardianStatusJson {
  const at = { chainId, safe: safe.toLowerCase() }
  if (r.kind === 'none') return { state: 'not-deployed', ...at }
  const lower = (a: readonly Address[]) => a.map((x) => x.toLowerCase())
  const notRead = r.modulesNotRead?.length ? { modulesNotRead: lower(r.modulesNotRead) } : {}
  const requests = (r.requests ?? []).map((q): RecoveryRequestJson => ({ newOwners: lower(q.newOwners), newThreshold: q.newThreshold.toString(), approvals: q.approvals.toString(), executeAfter: q.executeAfter.toString(), module: q.module.toLowerCase() }))
  const all = requests.length > 1 ? { requests } : {}
  if (r.kind === 'unread') return { state: 'not-read', ...at, ...(requests[0] ? { request: requests[0] } : {}), ...all, ...notRead }
  const unknown = unknownModules(r, registry)
  return {
    state: 'deployed',
    ...at,
    owners: lower(r.owners),
    threshold: r.threshold.toString(),
    nonce: r.nonce.toString(),
    moduleEnabled: r.moduleEnabled,
    module: r.moduleEnabled ? r.module.toLowerCase() : null,
    waitSeconds: r.moduleEnabled ? waitSeconds : null,
    guardians: lower(r.guardians),
    guardianThreshold: r.guardianThreshold.toString(),
    recoveryNonce: r.recoveryNonce.toString(),
    request: requests[0] ?? null,
    ...all,
    ...notRead,
    ...(unknown ? { moduleProblem: { code: 'UNKNOWN_MODULE' as const, modules: lower(unknown.modules) } } : {}),
    methods: guardianMethods(r),
  }
}
