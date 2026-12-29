import type { PolicyVersion } from '@mamoru/policy'
import type { Observation } from '../types.ts'
import { stoppedBuckets, stopUnread } from '../rebalance/stop.ts'

const NONE: ReadonlySet<string> = new Set()

/**
 * otto/mamoru#415: buckets ops paused for new money until a set time (`policy.entryPauseUntil`), still in force at this
 * observation's block. Read from the block timestamp, so a replay of the same observation decides the same; the
 * pause lifts by itself at the first block at or past its end.
 *
 * otto/mamoru#617 (spec 019 ST-06): with the owner's strategy not known, every bucket but the ones held in vaults, here
 * and on other chains, for as long as it is not.
 *
 * otto/mamoru#553 (spec 021 SP-07): with the automatic stop on and its high or the account's value not known, the buckets it cuts.
 */
export function pausedBuckets(obs: Observation, policy: PolicyVersion): ReadonlySet<string> {
  if (policy.strategy === 'unknown') return new Set([...policy.buckets.filter((b) => !b.vaults?.length), ...(policy.remoteBuckets ?? [])].map((b) => b.id))
  const until = policy.entryPauseUntil
  const out = new Set<string>(stopUnread(obs, policy) ? stoppedBuckets(policy) : [])
  if (!until) return out.size ? out : NONE
  for (const [bucket, end] of Object.entries(until)) if (end !== undefined && obs.block.timestamp < BigInt(end)) out.add(bucket)
  return out.size ? out : NONE
}
