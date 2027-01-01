// otto/mamoru#508: the recovery guardian on an account's V4 remote, on the remote's chain (the Monad operator).
//
// A V4 remote's address is V4's own derivation and has no place for the guardian (guardian/remote.ts). It gets the home's
// guardian from one owner Safe transaction signed by the passkey:
// - not deployed yet: the nonce-0 transaction, signed ahead (`prepare` answers `presign`). `submit` checks it with an
//   eth_call of the whole deploy-and-add, then keeps the signature; `atProvision` deploys the remote with it in one
//   Multicall3 call (eth_call first again). The remote is never deployed bare by this operator (`deployCall` refuses).
// - deployed (someone deployed it bare, or it was deployed before): the transaction at its current nonce (`setup`),
//   checked by eth_call and sent at `submit`; a kept nonce-0 signature is used at provisioning while the nonce is still 0.
// After either, the remote is read again; it counts only when `remoteHoldsGuardian` says so (the guardian with threshold
// 1, the module on, no recovery waiting, the owners unchanged). The provisioning, the announce and the home's bridge all
// ask that read.
// A node that is behind can say "no Safe" of one that is there. What is signed then is of nonce 0, which that Safe takes only while no
// guardian was ever put on it or taken off, so it brings no file back.
import { getAddress, isAddressEqual, type Hex } from 'viem'
import type { Address } from '@mamoru/domain'
import type { Registry } from '@mamoru/registry'
import type { GuardianRead } from '@mamoru/account/guardian'
import { planV4RemoteGuardian, remoteHoldsGuardian, v4RemoteGuardianDeploy, v4RemoteGuardianExec } from '@mamoru/account/guardian/remote'
import { execTransactionData, type SafeTx } from '@mamoru/account/safe'
import type { V4Remote } from '@mamoru/account/one-auth'

/** The passkey's signature over the remote's nonce-0 guardian transaction, kept by the remote's operator until it deploys. */
/** `guardians`: every one it adds, when they are more than `guardian`. */
export type RemoteGuardianSignature = { guardian: Address; guardians?: Address[]; remote: Address; signature: Hex; at: string }

export type RemoteGuardianView = {
  chainId: number
  remote: Address
  guardian: Address
  /** Every one the signature adds (otto/mamoru#613: the recovery file and the team's Safe), `guardian` first. */
  guardians?: Address[]
  /** presign: sign `safeTxHash` now (nonce 0, before the remote exists); setup: sign it, sent at once; present: nothing to sign; blocked: see `reason`. */
  step: 'presign' | 'setup' | 'present' | 'blocked'
  tx?: { to: Address; value: '0'; data: Hex; operation: 0 | 1; nonce: string }
  safeTxHash?: Hex
  reason?: string
  /** A nonce-0 signature is kept for this remote and guardian (deployed with it at provisioning). */
  signed?: boolean
}

export type RemoteGuardianPorts = {
  /** A transaction that sets the guardians is about to go out, with this nonce of the remote: it throws where they may not go there or that is not kept, and nothing is sent. */
  sending: (nonce: bigint) => void | Promise<void>
  read(safe: Address): Promise<GuardianRead>
  /** eth_call from the relayer; throws when it would revert. */
  preflight(call: { to: Address; data: Hex }): Promise<void>
  /** The relayer sends it; resolves once mined. */
  send(call: { to: Address; data: Hex }): Promise<{ hash: Hex; status: 'success' | 'reverted' }>
}

export class RemoteGuardianError extends Error {
  constructor(
    readonly status: number,
    readonly code: 'REMOTE_GUARDIAN_UNSIGNED' | 'REMOTE_GUARDIAN_MISSING' | 'REMOTE_GUARDIAN_BLOCKED' | 'REMOTE_GUARDIAN_BAD_SIGNATURE' | 'REMOTE_GUARDIAN_UNREADABLE' | 'REMOTE_GUARDIAN_SEND_FAILED',
    message: string,
  ) {
    super(message)
    this.name = 'RemoteGuardianError'
  }
}

/** `guardians`: every one the home holds, each enough alone. */
export type RemoteGuardianTarget = { remote: V4Remote; owners: readonly Address[]; guardians: readonly Address[]; registry: Registry }
type Target = RemoteGuardianTarget

const txJson = (tx: SafeTx) => ({ to: tx.to, value: '0' as const, data: tx.data, operation: tx.operation, nonce: tx.nonce.toString() })

/** Every guardian a kept signature adds. */
export const signedFor = (sig: RemoteGuardianSignature): Address[] => (sig.guardians ?? [sig.guardian]).map((g) => getAddress(g) as Address)

/** The kept signature, when it is for this remote and for exactly the guardians it has to hold. */
export function keptFor(t: Target, sig: RemoteGuardianSignature | undefined): RemoteGuardianSignature | undefined {
  return sig && sameGuardians(signedFor(sig), t.guardians) && isAddressEqual(sig.remote, t.remote.address) ? sig : undefined
}

/** The same guardians, in any order: each Safe lists its own by when they were added. */
export function sameGuardians(a: readonly string[], b: readonly string[]): boolean {
  const [x, y] = [a, b].map((l) => new Set(l.map((g) => g.toLowerCase()))) as [Set<string>, Set<string>]
  return x.size === y.size && [...x].every((g) => y.has(g))
}
const named = (t: Target) => ({ guardian: getAddress(t.guardians[0]!), ...(t.guardians.length > 1 ? { guardians: t.guardians.map((g) => getAddress(g)) } : {}) })

/** What the passkey must sign for this remote now (read from chain first). */
export async function prepareRemoteGuardian(t: Target, ports: RemoteGuardianPorts, sig?: RemoteGuardianSignature): Promise<RemoteGuardianView> {
  const read = await ports.read(t.remote.address)
  if (read.kind === 'unread') throw new RemoteGuardianError(503, 'REMOTE_GUARDIAN_UNREADABLE', 'your Safe on the other network could not be read just now: try again in a minute')
  const step = planV4RemoteGuardian(t.remote, t.owners, read, t.guardians, t.registry)
  const base = { chainId: t.remote.chainId, remote: getAddress(t.remote.address), ...named(t), ...(keptFor(t, sig) ? { signed: true } : {}) }
  if (step.kind === 'presign' || step.kind === 'setup') return { ...base, step: step.kind, tx: txJson(step.tx), safeTxHash: step.safeTxHash }
  if (step.kind === 'present') return remoteHoldsGuardian(read, t.remote, t.owners, t.guardians, t.registry) ? { ...base, step: 'present' } : { ...base, step: 'blocked', reason: 'OWNERS_CHANGED' }
  return { ...base, step: 'blocked', reason: step.reason }
}

/**
 * The passkey's signature over what `prepareRemoteGuardian` gave. Not deployed: checked by an eth_call of the deploy with it,
 * then returned to be kept (the remote is deployed at provisioning). Deployed: the transaction at its nonce, checked by an
 * eth_call, then sent.
 */
export async function submitRemoteGuardian(t: Target, signature: Hex, ports: RemoteGuardianPorts): Promise<{ keep?: RemoteGuardianSignature; txHash?: Hex; view: RemoteGuardianView }> {
  const read = await ports.read(t.remote.address)
  if (read.kind === 'unread') throw new RemoteGuardianError(503, 'REMOTE_GUARDIAN_UNREADABLE', 'your Safe on the other network could not be read just now: try again in a minute')
  const step = planV4RemoteGuardian(t.remote, t.owners, read, t.guardians, t.registry)
  let call: { to: Address; data: Hex }
  try {
    if (step.kind === 'presign') call = v4RemoteGuardianDeploy(t.remote, t.owners, t.guardians, signature, t.registry)
    else if (step.kind === 'setup') call = { to: getAddress(t.remote.address), data: execTransactionData(step.tx, signature) }
    else throw new RemoteGuardianError(409, 'REMOTE_GUARDIAN_BLOCKED', step.kind === 'present' ? 'your Safe on the other network already has its recovery file' : 'your Safe on the other network cannot take the recovery file now')
  } catch (e) {
    if (e instanceof RemoteGuardianError) throw e
    throw new RemoteGuardianError(400, 'REMOTE_GUARDIAN_BAD_SIGNATURE', 'that is not a passkey signature of this change')
  }
  try {
    await ports.preflight(call)
  } catch {
    throw new RemoteGuardianError(400, 'REMOTE_GUARDIAN_BAD_SIGNATURE', 'that signature does not authorize this change on your Safe on the other network')
  }
  if (step.kind === 'presign') {
    const keep = { ...named(t), remote: getAddress(t.remote.address), signature, at: new Date().toISOString() }
    return { keep, view: await prepareRemoteGuardian(t, ports, keep) }
  }
  await ports.sending(step.tx.nonce)
  const sent = await ports.send(call)
  if (sent.status !== 'success') throw new RemoteGuardianError(502, 'REMOTE_GUARDIAN_SEND_FAILED', 'the change could not be sent just now: nothing changed, try again')
  return { txHash: sent.hash, view: await prepareRemoteGuardian(t, ports) }
}

/**
 * At provisioning (before anything runs on the remote): deploys it with its guardian, or gives a bare one the kept nonce-0
 * transaction, then requires the guardian held. Refused (nothing deployed) without a kept signature for a remote that does
 * not exist yet. Returns the transaction sent, if any.
 */
export async function remoteGuardianAtProvision(t: Target, ports: RemoteGuardianPorts, sig: RemoteGuardianSignature | undefined): Promise<{ txHash?: Hex; deployedBy?: 'guardian-deploy' }> {
  const read = await ports.read(t.remote.address)
  if (read.kind === 'unread') throw new RemoteGuardianError(503, 'REMOTE_GUARDIAN_UNREADABLE', 'the remote Safe could not be read just now: it is retried')
  if (remoteHoldsGuardian(read, t.remote, t.owners, t.guardians, t.registry)) return {}
  const s = keptFor(t, sig)
  let call: { to: Address; data: Hex } | null = null
  if (read.kind === 'none') {
    if (!s) throw new RemoteGuardianError(409, 'REMOTE_GUARDIAN_UNSIGNED', 'the remote Safe waits for the owner to sign its recovery file: nothing was deployed')
    call = v4RemoteGuardianDeploy(t.remote, t.owners, t.guardians, s.signature, t.registry)
  } else if (s && read.nonce === 0n) {
    call = v4RemoteGuardianExec(t.remote, t.owners, t.guardians, s.signature, t.registry)
  }
  if (!call) throw new RemoteGuardianError(409, 'REMOTE_GUARDIAN_MISSING', 'the remote Safe does not hold the recovery file: nothing runs on it')
  try {
    await ports.preflight(call)
  } catch {
    throw new RemoteGuardianError(409, 'REMOTE_GUARDIAN_MISSING', 'the kept signature no longer sets the recovery file on the remote Safe: the owner signs again')
  }
  // Either way what the passkey signed spends the first nonce.
  await ports.sending(0n)
  const sent = await ports.send(call)
  if (sent.status !== 'success') throw new RemoteGuardianError(502, 'REMOTE_GUARDIAN_SEND_FAILED', 'the remote Safe with its recovery file could not be sent just now: it is retried')
  const after = await ports.read(t.remote.address)
  if (!remoteHoldsGuardian(after, t.remote, t.owners, t.guardians, t.registry)) throw new RemoteGuardianError(409, 'REMOTE_GUARDIAN_MISSING', 'the remote Safe does not hold the recovery file after its transaction: nothing runs on it')
  return { txHash: sent.hash, ...(read.kind === 'none' ? { deployedBy: 'guardian-deploy' as const } : {}) }
}

/** Whether the remote holds the guardian now: `unknown` when the chain could not be read (the home then keeps its last read, which ages out). */
export async function remoteGuardianHeld(t: Target, ports: Pick<RemoteGuardianPorts, 'read'>): Promise<'held' | 'missing' | 'unknown'> {
  const read = await ports.read(t.remote.address)
  if (read.kind === 'unread') return 'unknown'
  return remoteHoldsGuardian(read, t.remote, t.owners, t.guardians, t.registry) ? 'held' : 'missing'
}
