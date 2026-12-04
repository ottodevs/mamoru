// otto/mamoru#508: the recovery file's guardian on every Safe of an account, not only on the Base home.
//
// How each Safe of an account gets the guardian (Candide SocialRecoveryModule, 7 days, `RECOVERY_MODULE`):
//
// - Base home, created with it (#512 onboarding): in its Safe setup (`accountSetup(..., guardian)`); a V4 home created in
//   setup mode the same way (`v4CreateSetup(..., guardian)`). The address commits to it.
// - Ethereum copy (V4 sibling): the home's own initializer on another chain, so it holds whatever the home's setup holds.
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
import { GuardianError, guardianSetupTx, planGuardian, type GuardianRead, type GuardianStep } from './index.ts'
import { execTransactionData, type SafeTx } from '../safe/index.ts'
import { safeTxHashOf } from '../backup-owner/index.ts'
import type { V4Remote } from '../one-auth/index.ts'

const multicall3Abi = parseAbi(['struct Call3 { address target; bool allowFailure; bytes callData; }', 'function aggregate3(Call3[] calls) payable returns ((bool success, bytes returnData)[] returnData)'])

/** The V4 remote's owner Safe transaction that enables the module and adds `guardian` (threshold 1): nonce 0, the remote just deployed. */
export function v4RemoteGuardianTx(remote: Pick<V4Remote, 'address'>, owners: readonly Address[], guardian: Address, registry: Registry = monadRegistry): SafeTx {
  return guardianSetupTx(getAddress(remote.address), guardian, 0n, { moduleEnabled: false, owners, registry })
}

/** The hash the passkey signs for `v4RemoteGuardianTx`: EIP-712 SafeTx on the remote's chain and address. */
export function v4RemoteGuardianHash(remote: Pick<V4Remote, 'address' | 'chainId'>, tx: SafeTx): Hex {
  if (tx.nonce !== 0n) throw new GuardianError('BAD_GUARDIAN', 'The remote guardian transaction is the first one of the remote (nonce 0).')
  return safeTxHashOf(getAddress(remote.address), remote.chainId, tx)
}

/**
 * The relayer's one transaction for a V4 remote not deployed yet: Multicall3.aggregate3 with V4's own createCall, then
 * `remote.execTransaction(guardian tx, passkey signature)`, neither allowed to fail. The guardian tx carries no refund, so
 * a bad signature or a failing inner call reverts the whole transaction, the deploy with it.
 */
export function v4RemoteGuardianDeploy(remote: Pick<V4Remote, 'address' | 'createCall'>, tx: SafeTx, signature: Hex, registry: Registry = monadRegistry): { to: Address; data: Hex } {
  checkTx(tx)
  return {
    to: address('Multicall3', registry),
    data: encodeFunctionData({
      abi: multicall3Abi,
      functionName: 'aggregate3',
      args: [
        [
          { target: remote.createCall.to, allowFailure: false, callData: remote.createCall.data },
          { target: getAddress(remote.address), allowFailure: false, callData: execTransactionData(tx, signature) },
        ],
      ],
    }),
  }
}

/** The same signed transaction alone, for a remote someone deployed bare (still at nonce 0). Anyone sends it. */
export function v4RemoteGuardianExec(remote: Pick<V4Remote, 'address'>, tx: SafeTx, signature: Hex): { to: Address; data: Hex } {
  checkTx(tx)
  return { to: getAddress(remote.address), data: execTransactionData(tx, signature) }
}

function checkTx(tx: SafeTx): void {
  if (tx.nonce !== 0n || tx.value !== 0n || tx.refund !== undefined) throw new GuardianError('BAD_GUARDIAN', 'The remote guardian transaction has nonce 0, no value and no refund.')
}

/**
 * The relay's allowlist: true only when `call` is exactly what `v4RemoteGuardianDeploy` or `v4RemoteGuardianExec` builds
 * for this remote, this guardian and these owners (whatever the signature, which the Safe checks). Nothing else is sent
 * for a remote under this name.
 */
export function isV4RemoteGuardianCall(call: { to: Address; data: Hex }, remote: Pick<V4Remote, 'address' | 'createCall'>, owners: readonly Address[], guardian: Address, registry: Registry = monadRegistry): boolean {
  let want: SafeTx
  try {
    want = v4RemoteGuardianTx(remote, owners, guardian, registry)
  } catch {
    return false
  }
  const isExec = (target: Address, data: Hex): boolean => {
    if (!isAddressEqual(target, remote.address)) return false
    try {
      const d = decodeFunctionData({ abi: safeAbi, data })
      if (d.functionName !== 'execTransaction') return false
      const [to, value, inner, operation, safeTxGas, baseGas, gasPrice, gasToken, refundReceiver] = d.args as readonly [Address, bigint, Hex, number, bigint, bigint, bigint, Address, Address, Hex]
      return isAddressEqual(to, want.to) && value === 0n && inner.toLowerCase() === want.data.toLowerCase() && operation === want.operation && safeTxGas === 0n && baseGas === 0n && gasPrice === 0n && BigInt(gasToken) === 0n && BigInt(refundReceiver) === 0n
    } catch {
      return false
    }
  }
  if (isExec(call.to, call.data)) return true
  if (!isAddressEqual(call.to, address('Multicall3', registry))) return false
  try {
    const d = decodeFunctionData({ abi: multicall3Abi, data: call.data })
    if (d.functionName !== 'aggregate3') return false
    const [calls] = d.args as readonly [readonly { target: Address; allowFailure: boolean; callData: Hex }[]]
    if (calls.length !== 2 || calls.some((c) => c.allowFailure)) return false
    const [create, exec] = calls as [(typeof calls)[number], (typeof calls)[number]]
    return isAddressEqual(create.target, remote.createCall.to) && create.callData.toLowerCase() === remote.createCall.data.toLowerCase() && isExec(exec.target, exec.callData)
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
export function planV4RemoteGuardian(remote: Pick<V4Remote, 'address' | 'chainId'>, owners: readonly Address[], read: GuardianRead, guardian: Address, registry: Registry = monadRegistry): RemoteGuardianStep {
  if (registry.chainId !== remote.chainId) throw new Error(`planV4RemoteGuardian: registry of chain ${registry.chainId}, remote on ${remote.chainId}`)
  if (read.kind === 'none') {
    const tx = v4RemoteGuardianTx(remote, owners, guardian, registry)
    return { kind: 'presign', tx, safeTxHash: v4RemoteGuardianHash(remote, tx) }
  }
  const [step] = planGuardian([{ chainId: remote.chainId, safe: getAddress(remote.address), role: 'remote' }], [read], guardian, registry)
  if (!step || step.kind === 'at-deploy') throw new Error('planV4RemoteGuardian: a deployed remote planned as not deployed')
  return step
}

/**
 * The operator's rule before anything is bridged to a remote of an account with a guardian: the remote, read now, holds
 * exactly that guardian with threshold 1, the module enabled, no recovery under way (a request waiting is the owner's
 * to cancel first, and an alert, never a bridge), and nothing `planGuardian` would block.
 */
export function remoteHoldsGuardian(read: GuardianRead, remote: Pick<V4Remote, 'address' | 'chainId'>, guardian: Address, registry: Registry = monadRegistry): boolean {
  if (read.kind !== 'safe' || read.request) return false
  const [step] = planGuardian([{ chainId: remote.chainId, safe: getAddress(remote.address), role: 'remote' }], [read], guardian, registry)
  return step?.kind === 'present'
}
