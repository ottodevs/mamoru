// otto/mamoru#512: the watch on recovery requests of the accounts this operator holds, on its own chain.
//
// A recovery file is a guardian of the account's SocialRecoveryModule. Whoever holds the file (its owner, or a thief
// who has it and its password) can start a recovery: through Mamoru's relay (guardian-recovery.ts), or straight on chain,
// paying the gas themselves. Either way the module then holds a request for the Safe: new owners after `executeAfter`.
// The watch reads that request for every Safe the operator holds, so a recovery nobody asked Mamoru for is seen too, and
// keeps one entry per request: when it was first seen, and how it ended (cancelled or finalized). The Worker pulls the
// list (GET /recoveries), alerts ops and shows the owner a banner with the cancel.
//
// The chain decides every step. A read that fails changes nothing. A request that is gone ends its entry only when the
// read is not behind it: the module's nonce moves when a request lands and never goes back, so a read whose nonce is below
// the one seen with the request is a lagging node, not a cancel. Gone with the owners set to the request's new owners is
// `finalized`; gone with any other owners is `cancelled`. An end is for good once a final block shows it (`final`): until then
// the block that had it can still be dropped, and a later read that shows the request waiting opens its entry again.
import { getAddress, isAddressEqual, type PublicClient } from 'viem'
import { aggregateReads, contractRead, multicall3Of } from '@mamoru/rpc'
import type { Address } from '@mamoru/domain'
import { safeAbi, type Registry } from '@mamoru/registry'
import { SENTINEL } from '@mamoru/account/backup-owner'
import { RECOVERY_MODULE, recoveryModules, socialRecoveryModuleAbi, unknownModules, type GuardianRead, type RecoveryRequest } from '@mamoru/account/guardian'

/** How long an ended request stays listed (the Worker edits its alert and closes the banner from it). */
export const RECOVERY_WATCH_KEEP_MS = 30 * 24 * 60 * 60_000

/** One recovery request seen on chain for a Safe of an account. */
export type WatchedRecovery = {
  chainId: number
  safe: string
  newOwners: string[]
  newThreshold: string
  /** Unix seconds, from the module: from then on anyone can finalize it. */
  executeAfter: string
  /** Unix seconds, when the request landed: `executeAfter` less the wait of the module it is on, or when it was first seen while that wait is not known (`waitOf`). */
  startedAt: string
  /** The module's nonce read with the request (already moved past the request's own). */
  recoveryNonce: string
  /** otto/mamoru#615: the recovery module it waits on (absent: an entry of a version that knew one). */
  module?: string
  firstSeenAt: string
  status: 'pending' | 'cancelled' | 'finalized'
  endedAt?: string
  /** A final block shows the end: no later read opens it again. */
  final?: true
  /** Mamoru relayed it (the recovery file through the app, guardian-recovery.ts): the account's own record names it. */
  ours: boolean
}

export type WatchEvent = { kind: 'started' | 'waits again' | 'cancelled' | 'finalized'; entry: WatchedRecovery }

const sameSet = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((x) => b.some((y) => isAddressEqual(x as Address, y as Address)))

const sameRequest = (e: WatchedRecovery, r: RecoveryRequest) => e.executeAfter === r.executeAfter.toString() && e.newThreshold === r.newThreshold.toString() && sameSet(e.newOwners, r.newOwners)

/** How an entry that is no longer on chain ended, from the Safe as read now. */
function ending(e: WatchedRecovery, r: Extract<GuardianRead, { kind: 'safe' }>): 'cancelled' | 'finalized' {
  return sameSet(r.owners, e.newOwners) && r.threshold.toString() === e.newThreshold ? 'finalized' : 'cancelled'
}

/** How long after its end an entry is asked about at a final block: far more than a chain takes. A node that keeps no state that old never says. */
export const RECOVERY_FINAL_ASK_MS = 24 * 60 * 60_000

/**
 * What the Safe, read at a final block, says of an entry that ended: how, for good. Null: that block is from before the end (or from
 * before the request), or it was not read.
 */
export function endedForGood(e: WatchedRecovery, r: GuardianRead): 'cancelled' | 'finalized' | null {
  if (r.kind !== 'safe' || r.recoveryNonce < BigInt(e.recoveryNonce) || (r.request && sameRequest(e, r.request))) return null
  return ending(e, r)
}

/** The module an entry waits on. */
export const watchedModule = (e: Pick<WatchedRecovery, 'module'>): Address => getAddress(e.module ?? RECOVERY_MODULE)

/**
 * One read of one Safe, on one recovery module, against what the watch holds for it there. Pure: returns the entries to keep
 * and what changed. `ours` says whether a request on chain is the one the account's relayed record names. `waitOf`: the wait of a
 * module, in seconds, once its code was read; undefined before, or when it is not the pinned one. A date is put right once it is known.
 */
export function stepWatch(
  prev: readonly WatchedRecovery[],
  read: GuardianRead,
  at: { chainId: number; safe: Address; waitOf: (module: Address) => number | undefined; nowMs: number; ours: (r: RecoveryRequest) => boolean },
): { next: WatchedRecovery[]; events: WatchEvent[]; changed: boolean } {
  const iso = new Date(at.nowMs).toISOString()
  let next = prev.map((e) => ({ ...e }))
  const events: WatchEvent[] = []
  let changed = false
  // Ended entries are dropped once old enough, whatever the read says.
  const kept = next.filter((e) => e.status === 'pending' || !e.endedAt || at.nowMs - Date.parse(e.endedAt) < RECOVERY_WATCH_KEEP_MS)
  if (kept.length !== next.length) {
    next = kept
    changed = true
  }
  if (read.kind !== 'safe') return { next, events, changed }
  const here = (e: WatchedRecovery) => e.chainId === at.chainId && isAddressEqual(e.safe as Address, at.safe) && isAddressEqual(watchedModule(e), read.module)
  const pending = next.find((e) => e.status === 'pending' && here(e))
  const req = read.request
  const wait = at.waitOf(read.module)
  const began = (due: bigint) => (wait === undefined ? undefined : due > BigInt(wait) ? due - BigInt(wait) : 0n)
  if (pending && req && sameRequest(pending, req)) {
    const ours = at.ours(req)
    const startedAt = began(req.executeAfter)?.toString() ?? pending.startedAt
    if (ours !== pending.ours || startedAt !== pending.startedAt) {
      Object.assign(pending, { ours, startedAt })
      changed = true
    }
    return { next, events, changed }
  }
  if (pending) {
    // The read must not be behind the request it no longer shows (or shows replaced).
    if (read.recoveryNonce < BigInt(pending.recoveryNonce)) return { next, events, changed }
    const how = ending(pending, read)
    pending.status = how
    pending.endedAt = iso
    events.push({ kind: how, entry: { ...pending } })
    changed = true
  }
  const was = req && next.find((e) => e.status !== 'pending' && here(e) && sameRequest(e, req))
  if (was) {
    // One request, one entry. Ended in a final block, this read is of a node that is behind.
    if (was.final) return { next, events, changed }
    was.status = 'pending'
    delete was.endedAt
    events.push({ kind: 'waits again', entry: { ...was } })
    return { next, events, changed: true }
  }
  if (req) {
    const seen = BigInt(Math.floor(at.nowMs / 1000))
    const startedAt = began(req.executeAfter) ?? (seen < req.executeAfter ? seen : req.executeAfter)
    const entry: WatchedRecovery = {
      chainId: at.chainId,
      safe: getAddress(at.safe),
      newOwners: req.newOwners.map((o) => getAddress(o)),
      newThreshold: req.newThreshold.toString(),
      executeAfter: req.executeAfter.toString(),
      startedAt: startedAt.toString(),
      recoveryNonce: read.recoveryNonce.toString(),
      module: read.module,
      firstSeenAt: iso,
      status: 'pending',
      ours: at.ours(req),
    }
    next.push(entry)
    events.push({ kind: 'started', entry: { ...entry } })
    changed = true
  }
  return { next, events, changed }
}

const requestOn = (safe: Address, module: Address) => ({ address: module, abi: socialRecoveryModuleAbi, functionName: 'getRecoveryRequest', args: [safe] }) as const
const waits = (r: unknown): boolean => BigInt((r as { executeAfter: bigint | number }).executeAfter) > 0n

/** Every recovery module of the chain's registry, whichever ones Mamoru sets up: an owner, or whoever got one signature, can turn on any of them outside Mamoru. */
const watched = (registry: Registry): Address[] => registry.recoveryModules.map((m) => m.address)

/**
 * What the watch reads of a Safe every pass. `waiting`: the recovery modules that hold a request for it. `unread`: the ones that
 * did not answer, about which nothing is said: the others stand without them. `modules`: the first page of what the Safe has on,
 * or null when it did not say (a Safe that is not deployed says nothing).
 */
export type WatchRead = { waiting: Address[]; unread: Address[]; modules: SafeModules | null }
export type SafeModules = { modules: Address[]; moreModules: boolean }

/** The first page of a Safe's modules, as long as readSafe's. */
const modulesOf = (safe: Address) => ({ address: safe, abi: safeAbi, functionName: 'getModulesPaginated', args: [SENTINEL, 10n] }) as const
const page = (r: unknown): SafeModules => {
  const [modules, next] = r as readonly [readonly Address[], Address]
  return { modules: modules.map((m) => getAddress(m)), moreModules: BigInt(next) > 1n }
}

/** One Safe on its own, one call per read. Never throws: each read that failed is only its own. */
export async function watchOne(client: Pick<PublicClient, 'readContract'>, safe: Address, registry: Registry, asked: readonly Address[] = watched(registry)): Promise<WatchRead> {
  const [modules, ...got] = await Promise.all([
    client.readContract(modulesOf(safe)).then(page).catch(() => null),
    ...asked.map((m) => client.readContract(requestOn(safe, m)).then(waits).catch(() => null)),
  ])
  return { waiting: asked.filter((_, i) => got[i] === true), unread: asked.filter((_, i) => got[i] === null), modules }
}

/**
 * otto/mamoru#607: the same for many Safes in Multicall3 batches (one eth_call per ~100 reads instead of one per read), so one
 * more module is one more read in the same request. What failed or did not decode is `unread` for that Safe and that module
 * alone; when the batch itself fails, or the registry has no Multicall3, the map is empty: the caller then reads what is missing
 * on its own with `watchOne`, so a batch can only save requests, never answer differently.
 */
export async function watchMany(client: PublicClient, safes: readonly Address[], registry: Registry): Promise<Map<Address, WatchRead>> {
  const out = new Map<Address, WatchRead>()
  const mc3 = multicall3Of(registry)
  const modules = watched(registry)
  if (!mc3 || !safes.length) return out
  const each = modules.length + 1
  const reads = safes.flatMap((safe) => [contractRead(client, modulesOf(safe)), ...modules.map((m) => contractRead(client, requestOn(safe, m)))])
  let settled
  try {
    settled = await aggregateReads(client, mc3, undefined, reads)
  } catch (e) {
    // Visible, so a batch that always fails (and costs N+1 reads) does not go unnoticed.
    console.error('[recovery-watch] batch failed, reading each Safe on its own:', e instanceof Error ? e.message : e)
    return out
  }
  safes.forEach((safe, i) => {
    const [list, ...mine] = settled.slice(i * each, (i + 1) * each)
    out.set(safe, {
      waiting: modules.filter((_, k) => mine[k]?.ok && waits((mine[k] as { value: unknown }).value)),
      unread: modules.filter((_, k) => !mine[k]?.ok),
      modules: list?.ok ? page((list as { value: unknown }).value) : null,
    })
  })
  return out
}

/**
 * otto/mamoru#615: what is wrong with the modules a Safe has on (`unknownModules`: one Mamoru does not know, or two recovery
 * modules), in words that stay the same while it does, so it is reported once. Null: nothing.
 */
export function moduleProblem(on: SafeModules, registry: Registry): string | null {
  const recoveryModulesOn = recoveryModules(registry).map((m) => m.address).filter((m) => on.modules.some((x) => isAddressEqual(x, m)))
  const unknown = unknownModules({ ...on, recoveryModulesOn }, registry)
  if (!unknown) return null
  return [
    ...(unknown.modules.length ? [`modules Mamoru does not know: ${unknown.modules.join(',')}`] : []),
    ...(on.moreModules ? ['more modules than one page lists'] : []),
    ...(recoveryModulesOn.length > 1 ? [`${recoveryModulesOn.length} recovery modules: ${recoveryModulesOn.join(',')}`] : []),
  ].join('; ')
}

/** The list GET /recoveries serves to the Worker. */
export type RecoveriesView = {
  chainId: number
  generatedAt: string
  /** When the last full pass over every account ended; null before the first one. */
  passAt: string | null
  /** `checkedAt`: the last full read of that Safe on the entry's module that succeeded, this boot (null before one); for a pending entry it is when the chain last showed it pending. */
  requests: (WatchedRecovery & { accountKey: string; checkedAt: string | null })[]
}
