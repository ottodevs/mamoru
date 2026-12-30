// otto/mamoru#508: the recovery file's guardian on every Safe of an account, not only on the Base home.
//
// How each Safe of an account gets the guardian (Candide SocialRecoveryModule, ./module.ts):
//
// - Base home, created with it (#512 onboarding): in its Safe setup (`accountSetup(..., guardian)`); a V4 home created in
//   setup mode the same way (`v4CreateSetup(..., guardian)`). The address commits to it.
// - Ethereum copy (V4 sibling): deployed with the home's original initializer on another chain (backup-owner SafeTarget
//   'sibling'), so it holds whatever the home's setup holds. Not forked here; the module and SafeModuleSetup on Ethereum
//   were read for #512.
// - Design-C remote on Monad: its own setup (`remoteSafe` with `guardian`), so its address commits to it like the home's.
// - V4 remote on Monad: its initializer is MamoruActionPolicyV4's own derivation (MamoruRemoteSafe.initializer, in the
//   deployed contract), which has no place for a module. It cannot carry the guardian in its setup. What V4 binds it to
//   is the home's owners hash (owners, threshold, passkey): a guardian is not part of it, so a home with a guardian has
//   the same V4 remote as without one, and adding the guardian to the remote changes neither its address nor what
//   `announceReady` proves (MamoruV4Helper.readBack reads Safe7579, SmartSession and the owners hash, nothing else).
//   The remote gets the guardian from ONE owner Safe transaction at nonce 0 (`v4RemoteGuardianTx`), signed by the
//   passkey before the remote exists: the hash commits to the chain, the remote's address and nonce 0, all known from the
//   home's keys, V4's session key and C. A Safe's nonce moves only with `execTransaction` (Safe7579 userOps go through
//   `execTransactionFromModule`), so the signature stays good until it is used. The relayer sends the deploy and that
//   transaction in one Multicall3 call (`v4RemoteGuardianDeploy`), neither allowed to fail: a remote deployed this way
//   never exists without its guardian. Anyone can still deploy the bare remote first (V4's createCall is permissionless);
//   then the same signed transaction is sent alone (`v4RemoteGuardianExec`). Either way the operator's rule is the read:
//   nothing is bridged to a remote until `remoteHoldsGuardian` says the module holds the file there.
//
// Pure building and checking. Signing and sending are passed in, as in backup-owner and guardian.
import { decodeFunctionData, encodeFunctionData, getAddress, isAddressEqual, parseAbi, type Hex } from 'viem'
import type { Address } from '@mamoru/domain'
import { address, monadRegistry, safeAbi, type Registry } from '@mamoru/registry'
// First: the account modules import one another, and the guardian module must be initialized before its importers.
import { GuardianError, guardianChangeTx, planGuardian, recoveryModule, type GuardianRead, type GuardianStep } from './index.ts'
import { execTransactionData, type SafeTx } from '../safe/index.ts'
import { safeTxHashOf } from '../backup-owner/index.ts'
import type { V4Remote } from '../one-auth/index.ts'

const multicall3Abi = parseAbi(['struct Call3 { address target; bool allowFailure; bytes callData; }', 'function aggregate3(Call3[] calls) payable returns ((bool success, bytes returnData)[] returnData)'])

/** One guardian, or every one its home holds (the recovery file and the team's Safe), each enough alone. */
export type Guardians = Address | readonly Address[]
const listOf = (g: Guardians): Address[] => (typeof g === 'string' ? [g as Address] : [...g])

/** Longest signature the relay forwards (a passkey contract signature is a few hundred bytes): no calldata padding at our cost. */
export const MAX_REMOTE_GUARDIAN_SIGNATURE_BYTES = 2048

/**
 * The V4 remote's owner Safe transaction that enables the module and adds `guardian`, or each of them (threshold 1): nonce 0, the
 * remote just deployed. Always in the order of their addresses, not in the one they are given in: the home lists its own by when
 * they were added, and a signature kept for the same ones has to stay good.
 */
export function v4RemoteGuardianTx(remote: Pick<V4Remote, 'address'>, owners: readonly Address[], guardian: Guardians, registry: Registry = monadRegistry): SafeTx {
  return guardianChangeTx(getAddress(remote.address), { module: recoveryModule(registry), enable: true, add: listOf(guardian).sort((a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : 1)) }, 0n, { owners, registry })
}

/**
 * The hash the passkey signs: EIP-712 SafeTx of `v4RemoteGuardianTx` on the remote's chain and address. Rebuilt here from
 * the owners and the guardian, never taken from a caller, so a signing flow cannot be handed any other nonce-0 transaction.
 */
export function v4RemoteGuardianHash(remote: Pick<V4Remote, 'address' | 'chainId'>, owners: readonly Address[], guardian: Guardians, registry: Registry = monadRegistry): Hex {
  checkChain(remote, registry)
  return safeTxHashOf(getAddress(remote.address), remote.chainId, v4RemoteGuardianTx(remote, owners, guardian, registry))
}

/**
 * The relayer's one transaction for a V4 remote not deployed yet: Multicall3.aggregate3 with V4's own createCall, then
 * `remote.execTransaction(guardian tx, passkey signature)`, neither allowed to fail. The guardian tx carries no refund, so
 * a bad signature or a failing inner call reverts the whole transaction, the deploy with it. The relay runs it as an
 * eth_call first and sends `v4RemoteGuardianExec` instead when the remote already has code (someone deployed it bare).
 */
export function v4RemoteGuardianDeploy(remote: Pick<V4Remote, 'address' | 'chainId' | 'createCall'>, owners: readonly Address[], guardian: Guardians, signature: Hex, registry: Registry = monadRegistry): { to: Address; data: Hex } {
  const exec = v4RemoteGuardianExec(remote, owners, guardian, signature, registry)
  return {
    to: address('Multicall3', registry),
    data: encodeFunctionData({
      abi: multicall3Abi,
      functionName: 'aggregate3',
      args: [
        [
          { target: remote.createCall.to, allowFailure: false, callData: remote.createCall.data },
          { target: exec.to, allowFailure: false, callData: exec.data },
        ],
      ],
    }),
  }
}

/** The same signed transaction alone, for a remote someone deployed bare (still at nonce 0). Anyone sends it. */
export function v4RemoteGuardianExec(remote: Pick<V4Remote, 'address' | 'chainId'>, owners: readonly Address[], guardian: Guardians, signature: Hex, registry: Registry = monadRegistry): { to: Address; data: Hex } {
  checkChain(remote, registry)
  checkSignature(signature)
  return { to: getAddress(remote.address), data: execTransactionData(v4RemoteGuardianTx(remote, owners, guardian, registry), signature) }
}

function checkChain(remote: Pick<V4Remote, 'chainId'>, registry: Registry): void {
  if (registry.chainId !== remote.chainId) throw new Error(`registry of chain ${registry.chainId}, remote on ${remote.chainId}`)
}

function checkSignature(signature: Hex): void {
  if (!/^0x[0-9a-fA-F]*$/.test(signature) || signature.length % 2 !== 0 || signature.length < 2 + 2 * 65 || signature.length > 2 + 2 * MAX_REMOTE_GUARDIAN_SIGNATURE_BYTES) {
    throw new GuardianError('BAD_PASSKEY', 'Not a passkey signature of the remote guardian transaction.')
  }
}

/**
 * The relay's allowlist: true only when `call` is exactly what `v4RemoteGuardianDeploy` or `v4RemoteGuardianExec` builds
 * for this remote, this guardian and these owners, with a signature of a sane length (the Safe checks the signature
 * itself), and no value (the relay sends 0, never a value from the request). Nothing else is sent for a remote under
 * this name. Never throws: anything malformed is false.
 */
export function isV4RemoteGuardianCall(call: { to: Address; data: Hex; value?: bigint }, remote: Pick<V4Remote, 'address' | 'chainId' | 'createCall'>, owners: readonly Address[], guardian: Guardians, registry: Registry = monadRegistry): boolean {
  try {
    if (call.value !== undefined && call.value !== 0n) return false
    checkChain(remote, registry)
    const want = v4RemoteGuardianTx(remote, owners, guardian, registry)
    const isExec = (target: Address, data: Hex): boolean => {
      if (!isAddressEqual(target, remote.address)) return false
      const d = decodeFunctionData({ abi: safeAbi, data })
      if (d.functionName !== 'execTransaction') return false
      const [to, value, inner, operation, safeTxGas, baseGas, gasPrice, gasToken, refundReceiver, signature] = d.args as readonly [Address, bigint, Hex, number, bigint, bigint, bigint, Address, Address, Hex]
      checkSignature(signature)
      // Exactly the encoding `v4RemoteGuardianExec` gives (no trailing bytes).
      if (data.toLowerCase() !== execTransactionData(want, signature).toLowerCase()) return false
      return isAddressEqual(to, want.to) && value === 0n && inner.toLowerCase() === want.data.toLowerCase() && operation === want.operation && safeTxGas === 0n && baseGas === 0n && gasPrice === 0n && BigInt(gasToken) === 0n && BigInt(refundReceiver) === 0n
    }
    if (isAddressEqual(call.to, remote.address)) return isExec(call.to, call.data)
    if (!isAddressEqual(call.to, address('Multicall3', registry))) return false
    const d = decodeFunctionData({ abi: multicall3Abi, data: call.data })
    if (d.functionName !== 'aggregate3') return false
    const [calls] = d.args as readonly [readonly { target: Address; allowFailure: boolean; callData: Hex }[]]
    if (calls.length !== 2 || calls.some((c) => c.allowFailure)) return false
    const [create, exec] = calls as [(typeof calls)[number], (typeof calls)[number]]
    if (!isAddressEqual(create.target, remote.createCall.to) || create.callData.toLowerCase() !== remote.createCall.data.toLowerCase() || !isExec(exec.target, exec.callData)) return false
    const sig = (decodeFunctionData({ abi: safeAbi, data: exec.callData }).args as readonly unknown[])[9] as Hex
    return call.data.toLowerCase() === v4RemoteGuardianDeploy(remote, owners, guardian, sig, registry).data.toLowerCase()
  } catch {
    return false
  }
}

export type RemoteGuardianStep =
  /** Not deployed: the passkey signs `safeTxHash` now; the relayer deploys with it (`v4RemoteGuardianDeploy`). */
  | { kind: 'presign'; tx: SafeTx; safeTxHash: Hex }
  /** `planGuardian`'s answer for a deployed remote (`setup` at its nonce, `present`, or `blocked` with the reason). */
  | Exclude<GuardianStep, { kind: 'at-deploy' }>

/**
 * One V4 remote, from a fresh read of it: what gives it the guardian. A deployed remote follows `planGuardian` (the
 * #512 rules: a guard, other guardians, a recovery under way, an unknown module all block); one not deployed yet gets the
 * nonce-0 transaction to presign (never `at-deploy`: a V4 remote is deployed by its factory call, not by a userOp).
 */
export function planV4RemoteGuardian(remote: Pick<V4Remote, 'address' | 'chainId'>, owners: readonly Address[], read: GuardianRead, guardian: Guardians, registry: Registry = monadRegistry): RemoteGuardianStep {
  if (registry.chainId !== remote.chainId) throw new Error(`planV4RemoteGuardian: registry of chain ${registry.chainId}, remote on ${remote.chainId}`)
  if (read.kind === 'none') return { kind: 'presign', tx: v4RemoteGuardianTx(remote, owners, guardian, registry), safeTxHash: v4RemoteGuardianHash(remote, owners, guardian, registry) }
  const [step] = planGuardian([{ chainId: remote.chainId, safe: getAddress(remote.address), role: 'remote' }], [read], guardian, registry)
  if (!step || step.kind === 'at-deploy') throw new Error('planV4RemoteGuardian: a deployed remote planned as not deployed')
  return step
}

/**
 * The operator's rule before anything is bridged to a remote of an account with a guardian, on a fresh read of THAT
 * remote on its chain: it holds exactly that guardian (or those) with threshold 1 and the module enabled, nothing `planGuardian`
 * would block (no recovery under way: a request waiting is the owner's to cancel and an alert, never a bridge), and its
 * owners are still exactly the set `owners` at threshold 1 (a finalized recovery leaves the guardian listed but changes
 * the owners). Compared as sets: Safe's addOwner prepends, so order differs between chains for the same owners (V4's
 * readiness checks the exact order itself, through the owners hash). `read` carries no address: the caller reads
 * `remote.address` and nothing else. With no guardian (the home holds none, or none any more): that no one there can open a
 * recovery, on the module that is on.
 */
export function remoteHoldsGuardian(read: GuardianRead, remote: Pick<V4Remote, 'address' | 'chainId'>, owners: readonly Address[], guardian: Guardians, registry: Registry = monadRegistry): boolean {
  if (registry.chainId !== remote.chainId) return false
  if (read.kind !== 'safe' || read.requests.length || read.threshold !== 1n) return false
  const want = new Set(owners.map((o) => o.toLowerCase()))
  const got = new Set(read.owners.map((o) => o.toLowerCase()))
  if (!want.size || want.size !== owners.length || got.size !== read.owners.length || got.size !== want.size || [...got].some((o) => !want.has(o))) return false
  if (!listOf(guardian).length) return !read.recoveryModulesOn.length || (read.recoveryModulesOn.length === 1 && read.moduleEnabled && !read.guardians.length)
  const [step] = planGuardian([{ chainId: remote.chainId, safe: getAddress(remote.address), role: 'remote' }], [read], guardian, registry)
  return step?.kind === 'present'
}
