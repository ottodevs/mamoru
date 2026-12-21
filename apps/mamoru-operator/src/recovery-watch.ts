// otto/mamoru#512: the watch on recovery requests of the accounts this operator holds, on its own chain.
//
// A recovery file is a guardian of the account's 7-day SocialRecoveryModule. Whoever holds the file (its owner, or a thief
// who has it and its password) can start a recovery: through Mamoru's relay (guardian-recovery.ts), or straight on chain,
// paying the gas themselves. Either way the module then holds a request for the Safe: new owners after `executeAfter`.
// The watch reads that request for every Safe the operator holds, so a recovery nobody asked Mamoru for is seen too, and
// keeps one entry per request: when it was first seen, and how it ended (cancelled or finalized). The Worker pulls the
// list (GET /recoveries), alerts ops and shows the owner a banner with the cancel.
//
// The chain decides every step. A read that fails changes nothing. A request that is gone ends its entry only when the
// read is not behind it: the module's nonce moves when a request lands and never goes back, so a read whose nonce is below
// the one seen with the request is a lagging node, not a cancel. Gone with the owners set to the request's new owners is
// `finalized`; gone with any other owners is `cancelled`.
import { getAddress, isAddressEqual, type PublicClient } from 'viem'
import { aggregateReads, contractRead, multicall3Of } from '@mamoru/rpc'
import type { Address } from '@mamoru/domain'
import type { Registry } from '@mamoru/registry'
import { RECOVERY_PERIOD_SECONDS, recoveryModule, socialRecoveryModuleAbi, type GuardianRead, type RecoveryRequest } from '@mamoru/account/guardian'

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
  /** Unix seconds: `executeAfter` less the module's 7-day period, when the request landed. */
  startedAt: string
  /** The module's nonce read with the request (already moved past the request's own). */
  recoveryNonce: string
  firstSeenAt: string
  status: 'pending' | 'cancelled' | 'finalized'
  endedAt?: string
  /** Mamoru relayed it (the recovery file through the app, guardian-recovery.ts): the account's own record names it. */
  ours: boolean
}

export type WatchEvent = { kind: 'started' | 'cancelled' | 'finalized'; entry: WatchedRecovery }

const sameSet = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((x) => b.some((y) => isAddressEqual(x as Address, y as Address)))

const sameRequest = (e: WatchedRecovery, r: RecoveryRequest) => e.executeAfter === r.executeAfter.toString() && e.newThreshold === r.newThreshold.toString() && sameSet(e.newOwners, r.newOwners)

/** How an entry that is no longer on chain ended, from the Safe as read now. */
function ending(e: WatchedRecovery, r: Extract<GuardianRead, { kind: 'safe' }>): 'cancelled' | 'finalized' {
  return sameSet(r.owners, e.newOwners) && r.threshold.toString() === e.newThreshold ? 'finalized' : 'cancelled'
}

/**
 * One read of one Safe against what the watch holds for it. Pure: returns the entries to keep and what changed. `ours`
 * says whether a request on chain is the one the account's relayed record names.
 */
export function stepWatch(
  prev: readonly WatchedRecovery[],
  read: GuardianRead,
  at: { chainId: number; safe: Address; nowMs: number; ours: (r: RecoveryRequest) => boolean },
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
  const pending = next.find((e) => e.status === 'pending' && e.chainId === at.chainId && isAddressEqual(e.safe as Address, at.safe))
  const req = read.request
  if (pending && req && sameRequest(pending, req)) {
    const ours = at.ours(req)
    if (ours !== pending.ours) {
      pending.ours = ours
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
  if (req) {
    const entry: WatchedRecovery = {
      chainId: at.chainId,
      safe: getAddress(at.safe),
      newOwners: req.newOwners.map((o) => getAddress(o)),
      newThreshold: req.newThreshold.toString(),
      executeAfter: req.executeAfter.toString(),
      startedAt: (req.executeAfter > RECOVERY_PERIOD_SECONDS ? req.executeAfter - RECOVERY_PERIOD_SECONDS : 0n).toString(),
      recoveryNonce: read.recoveryNonce.toString(),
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

/**
 * Whether the module holds a request for the Safe, in one call: what the watch reads every pass for a Safe with nothing
 * pending. Throws when the read fails (the caller then changes nothing).
 */
export async function requestWaits(client: Pick<PublicClient, 'readContract'>, safe: Address, registry: Registry): Promise<boolean> {
  const r = (await client.readContract({ address: recoveryModule(registry), abi: socialRecoveryModuleAbi, functionName: 'getRecoveryRequest', args: [safe] })) as { executeAfter: bigint | number }
  return BigInt(r.executeAfter) > 0n
}

/**
 * otto/mamoru#607: `requestWaits` for many Safes in Multicall3 batches (one eth_call per ~100 Safes instead of one per
 * Safe). A Safe whose read failed or did not decode is left out of the map, and so is every Safe when the batch itself
 * fails or the registry has no Multicall3: the caller then reads that Safe on its own with `requestWaits`, exactly as
 * before, so a batch can only save requests, never answer differently.
 */
export async function requestsWaiting(client: PublicClient, safes: readonly Address[], registry: Registry): Promise<Map<Address, boolean>> {
  const out = new Map<Address, boolean>()
  const mc3 = multicall3Of(registry)
  if (!mc3 || safes.length < 2) return out
  const module = recoveryModule(registry)
  const reads = safes.map((safe) => contractRead(client, { address: module, abi: socialRecoveryModuleAbi, functionName: 'getRecoveryRequest', args: [safe] }))
  let settled
  try {
    settled = await aggregateReads(client, mc3, undefined, reads)
  } catch (e) {
    // Visible, so a batch that always fails (and costs N+1 reads) does not go unnoticed.
    console.error('[recovery-watch] batch failed, reading each Safe on its own:', e instanceof Error ? e.message : e)
    return out
  }
  settled.forEach((r, i) => {
    if (!r.ok) return
    const v = r.value as { executeAfter: bigint | number }
    out.set(safes[i]!, BigInt(v.executeAfter) > 0n)
  })
  return out
}

/** The list GET /recoveries serves to the Worker. */
export type RecoveriesView = {
  chainId: number
  generatedAt: string
  /** When the last full pass over every account ended; null before the first one. */
  passAt: string | null
  /** `checkedAt`: the last full read of that Safe that succeeded, this boot (null before one); for a pending entry it is when the chain last showed it pending. */
  requests: (WatchedRecovery & { accountKey: string; checkedAt: string | null })[]
}
