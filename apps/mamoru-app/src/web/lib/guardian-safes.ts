// otto/mamoru#613 (spec 018 RC-10 to RC-15): the guardians on every Safe of an account, in the browser. The home goes first
// (guardian.ts); then each other Safe takes what the home holds, one approval each, in the order they come in. A set-up that stopped
// half way goes on from what `accountGuardians` reads: there is nothing else to remember. A recovery is stopped on each Safe where it is,
// the home too (RC-26, RC-28).
import type { Address, Hex, OwnerSignature } from '@mamoru/domain'
import { getAddress, isAddressEqual } from 'viem'
import { safeTxHashOf } from '@mamoru/account/backup-owner'
import { isCancelRecoveryOnly, isRevokeGuardianOnly, preparedModule, prevGuardianOf } from '@mamoru/account/guardian'
import { accountGuardians as joined, guardianBlockOf, type AccountGuardiansJson, type AccountSafeJson } from '@mamoru/account/guardian/every-safe'
import { BUILT_TEAM_SAFES, type BuiltTeamSafe } from '@mamoru/account/team-safe/built'
import { registryFor } from '@mamoru/registry'
import { call, checkPrepared, passkeyApprove, sameEnd, type GuardianToSign, type SetupChecked } from './guardian.ts'
import { sendApproval } from './owner-flow.ts'

const UNCONFIRMED = 'Mamoru could not confirm what you are about to approve. Nothing was signed.'
const among = (a: string, list: readonly string[]) => list.some((x) => x.toLowerCase() === a.toLowerCase())

/** The account with its team only when this build knows that Safe. One it does not know is a guardian nobody knows, on every Safe that has it. */
export function withBuiltTeamThere(b: AccountGuardiansJson, built: readonly BuiltTeamSafe[] = BUILT_TEAM_SAFES): AccountGuardiansJson {
  const at = b.team.address
  if (!at) return b
  const known = built.find((t) => t.address === at.toLowerCase())
  if (known) return { ...b, team: { ...b.team, keys: known.keys === 2 && b.team.keys === 2 ? 2 : 1 } }
  const safes = b.safes.map((s) =>
    s.guardians.some((g) => isAddressEqual(g.address, at))
      ? { ...s, guardians: s.guardians.map((g) => (isAddressEqual(g.address, at) ? { ...g, kind: 'other' as const } : g)), holdsFile: false, holdsTeam: false, blocked: s.blocked ?? guardianBlockOf('OTHER_GUARDIANS') }
      : s,
  )
  const { file, waitSeconds, uncovered } = b
  return { ...joined(safes, { file: file.address, team: null, teamOffered: false, teamKeys: null, teamCounts: false, createdWith: null, removing: file.removing, waitSeconds }), uncovered }
}

/** Every Safe of the account and what it holds, read from each network by its operator. Asked as the panel opens and after each approval, never on a timer. */
export const accountGuardians = async (accountKey: string, signal?: AbortSignal, built?: readonly BuiltTeamSafe[]): Promise<AccountGuardiansJson> => withBuiltTeamThere(await call<AccountGuardiansJson>('GET', accountKey, '/safes', undefined, signal), built)

type Target = Pick<AccountSafeJson, 'chainId' | 'safe' | 'role' | 'state' | 'guardians'>

/** A Safe where a recovery is stopped: one of `accountGuardians`, a request of the banner or a network of the recovery's progress. */
type StopTarget = Pick<AccountSafeJson, 'chainId' | 'safe'>

/**
 * An approval on one of the account's other Safes, checked here and ready for the passkey. `creates`: that Safe is not there yet and gets
 * its guardians with its creation. One that stops a recovery is on any Safe of the account.
 */
export type ReadyThere = { prepared: GuardianToSign; creates: boolean } & (
  | { action: 'setup'; target: Target; asked: Address[]; checked: SetupChecked }
  | { action: 'remove'; target: Target; guardian: Address }
  | { action: 'cancel' | 'close'; target: StopTarget; module: Address }
)

/** The Safe on Ethereum is at the home's address. Which one is the account's on Monad is the Worker's to say, from its keys. */
function targetOf(home: Address, t: Target): void {
  if ((t.chainId !== 1 && t.chainId !== 143) || t.role === 'home' || (t.chainId === 1 && !isAddressEqual(t.safe, home))) throw new Error(UNCONFIRMED)
}

type RemotePrepared = { step?: string; reason?: string; remote?: string; tx?: GuardianToSign['tx']; safeTxHash?: Hex; guardian?: Address; guardians?: Address[]; credentialIds?: string[] }

/**
 * The approval that gives `target` the guardians the home holds (`onHome`, as the owner sees them): the ones it does not have yet, and
 * nobody else. A Safe of the team that is not offered to the account now (`team.offered`) stays on the home, and is not one of them.
 * Null: it has them already, or its owner signed for them before.
 */
export async function prepareGuardianOn(accountKey: string, home: Address, target: Target, onHome: readonly Address[]): Promise<ReadyThere | null> {
  targetOf(home, target)
  const asked = onHome.filter((g) => !among(g, target.guardians.map((x) => x.address))).map((g) => getAddress(g) as Address)
  if (!asked.length) return null
  if (target.state === 'not-read') throw new Error('Mamoru could not read your account on this network just now. Try again in a minute.')
  if (target.state === 'deployed') {
    const prepared = await call<GuardianToSign>('POST', accountKey, '/prepare', { chainId: target.chainId, safe: target.safe })
    return { target, action: 'setup', asked, checked: checkPrepared(prepared, target.safe, asked, target.chainId), prepared, creates: false }
  }
  if (target.role !== 'v4-remote') throw new Error('Your account is not created on this network yet.')
  const p = await call<RemotePrepared>('POST', accountKey, '/remote/prepare', {})
  if (p.step === 'present') return null
  if (p.step !== 'presign' || !p.tx || !p.safeTxHash || p.tx.nonce !== '0' || p.remote?.toLowerCase() !== target.safe.toLowerCase()) throw new Error('This cannot be set up on this network just now. Try again in a minute.')
  // That first transaction puts them in the order of their addresses, whatever order they are named in (guardian/remote.ts).
  const guardians = [...(p.guardians ?? (p.guardian ? [p.guardian] : []))].sort((a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : 1))
  const prepared: GuardianToSign = { prepareId: '', action: 'setup', safe: target.safe, chainId: target.chainId, safeTxHash: p.safeTxHash, tx: p.tx, guardians, enables: true, expiresAt: '', ...(p.credentialIds ? { credentialIds: p.credentialIds } : {}) }
  const checked = checkPrepared(prepared, target.safe, asked, target.chainId)
  if (checked.from || checked.adds.length !== asked.length) throw new Error(UNCONFIRMED)
  return { target, action: 'setup', asked, checked, prepared, creates: true }
}

/** The approval that takes `guardian` off `target`, and does nothing else. */
export async function prepareRemoveOn(accountKey: string, home: Address, target: Target, guardian: Address): Promise<ReadyThere> {
  targetOf(home, target)
  const prev = prevGuardianOf(target.guardians.map((g) => g.address), guardian)
  if (target.state !== 'deployed' || !prev) throw new Error('This is not a recovery method of your account on this network.')
  const p = await call<GuardianToSign>('POST', accountKey, '/remove/prepare', { chainId: target.chainId, safe: target.safe, guardian })
  const tx = { to: p.tx.to, value: 0n, data: p.tx.data, operation: p.tx.operation, nonce: BigInt(p.tx.nonce) }
  const module = p.module === undefined ? null : preparedModule(p.module, registryFor(target.chainId))
  if (p.action !== 'remove' || p.chainId !== target.chainId || !isAddressEqual(p.safe, target.safe) || !module || !p.guardian || !isAddressEqual(p.guardian, guardian) || !isRevokeGuardianOnly(tx, prev, guardian, BigInt(target.guardians.length - 1), module) || safeTxHashOf(target.safe, target.chainId, tx).toLowerCase() !== p.safeTxHash.toLowerCase()) throw new Error(UNCONFIRMED)
  return { target, action: 'remove', guardian: getAddress(guardian) as Address, prepared: p, creates: false }
}

/**
 * RC-26: the cancel of the recovery that waits on `target`, which may be the home: that one and no other. `request`: the one its owner
 * was shown (`AccountSafeJson.request`): the module it waits on and the unix second it ends at, which a later one does not have.
 */
export async function prepareCancelOn(accountKey: string, home: Address, target: StopTarget, request: { module: Address; executeAfter: string }): Promise<ReadyThere> {
  stopsOn(home, target)
  const module = preparedModule(request.module, registryFor(target.chainId))
  if (!module) throw new Error(UNCONFIRMED)
  const ready = await prepareStop(accountKey, home, target, 'cancel', { module })
  if (!isAddressEqual(ready.module, module) || !sameEnd(ready.prepared.executeAfter, request.executeAfter)) throw new Error(UNCONFIRMED)
  return ready
}

/**
 * RC-28: closes what a recovery left signed on `target` and never got there (its progress says `open`, or `unsettled` while it goes on):
 * Mamoru sends it and its cancel in one transaction, so nobody can send it later. What the owner signs is the cancel.
 */
export const prepareCloseOn = (accountKey: string, home: Address, target: StopTarget): Promise<ReadyThere & { module: Address }> => prepareStop(accountKey, home, target, 'close', {})

/** Which one is the account's on Monad is the Worker's to say, from its keys. */
function stopsOn(home: Address, { chainId, safe }: StopTarget): void {
  if (![8453, 1, 143].includes(chainId) || (chainId !== 143 && !isAddressEqual(safe, home))) throw new Error(UNCONFIRMED)
}

async function prepareStop(accountKey: string, home: Address, target: StopTarget, action: 'cancel' | 'close', named: { module?: Address }): Promise<Extract<ReadyThere, { action: 'cancel' | 'close' }>> {
  const { chainId, safe } = target
  stopsOn(home, target)
  const p = await call<GuardianToSign>('POST', accountKey, `/${action}/prepare`, { chainId, safe, ...named })
  const tx = { to: p.tx.to, value: 0n, data: p.tx.data, operation: p.tx.operation, nonce: BigInt(p.tx.nonce) }
  const module = preparedModule(p.module, registryFor(chainId))
  if (p.action !== action || p.chainId !== chainId || !isAddressEqual(p.safe, safe) || !module || p.tx.value !== '0' || !isCancelRecoveryOnly(tx, module) || safeTxHashOf(safe, chainId, tx).toLowerCase() !== p.safeTxHash.toLowerCase()) throw new Error(UNCONFIRMED)
  return { target, action, module, prepared: p, creates: false }
}

/** The passkey's approval of a checked one. Nothing leaves the browser. */
export const signThere = (ready: ReadyThere, credentialId: string | undefined): Promise<OwnerSignature> => passkeyApprove(ready.prepared, credentialId)

/**
 * Sends it. `kept`: that Safe is not created yet; Mamoru keeps the approval and sends it with the creation, and no money goes there
 * before. `done`: it is on its network. Read `accountGuardians` again after either, and after an error that does not say why.
 */
export async function sendThere(accountKey: string, ready: ReadyThere, signature: OwnerSignature): Promise<{ state: 'done' | 'kept' }> {
  const { chainId, safe } = ready.target
  if (ready.creates) {
    const { authenticatorData, clientDataJSON, credentialId } = signature
    await sendApproval(() => call('POST', accountKey, '/remote', { authenticatorData, clientDataJSON, signature: signature.signature, credentialId, safeTxHash: ready.prepared.safeTxHash }, AbortSignal.timeout(120_000)))
    return { state: 'kept' }
  }
  await sendApproval(() => call('POST', accountKey, ready.action === 'setup' ? '' : `/${ready.action}`, { ...signature, chainId, safe, ...(ready.action === 'remove' ? { guardian: ready.guardian } : {}), ...('module' in ready && ready.prepared.offer ? { offer: ready.prepared.offer } : {}) }, AbortSignal.timeout(120_000)))
  return { state: 'done' }
}

/** Both, for a tap that asks the passkey at once. */
export async function approveThere(accountKey: string, ready: ReadyThere, credentialId: string | undefined): Promise<{ state: 'done' | 'kept' }> {
  return sendThere(accountKey, ready, await signThere(ready, credentialId))
}
