import type { ReasonCode } from '@mamoru/domain'
import type { PolicyVersion } from '@mamoru/policy'
import { vaultFloorOf } from './allocate/index.ts'
import { capRoomOf } from './cap.ts'
import { safeSavings } from './enter/index.ts'
import { pausedBuckets } from './guard/pause.ts'
import { holdReserved } from './hold/index.ts'
import { bucketObs } from './savings/index.ts'
import type { Observation } from './types.ts'
import { bucketVaults } from './value.ts'

/**
 * otto/mamoru#655: the idle USDC the last review left because of one comparison, `spare >= vaultMin` in `allocate` (the
 * deposit into the plan's vault): it is above zero and under the smallest vault deposit. It only reads (observation, policy,
 * the decision) and nothing in a decision or its record carries it: the operator reports it beside them. The engine stops at
 * that comparison, before it looks at the vault's room, the vault ratio or the V4 reserve, so none of them is asked here.
 *
 * What counts is the USDC that is not pending savings (they have their own minimum), not named by a wait, not kept for a held
 * token's purchase and not above the account's limit. Null when anything moves this review, a deposit is still unsafe, the
 * plan has no vault bucket, or that bucket is held still (a fall, a schedule, a depeg), paused, unread, or has no vault that
 * takes a deposit of the minimum.
 */
export function idleWaitOf(
  observation: Observation,
  policy: PolicyVersion,
  d: { proposal: unknown; buckets: { bucket: string; code: ReasonCode }[]; waiting?: { amount: bigint }[] },
): { amount: bigint; floor: bigint } | null {
  if (d.proposal || observation.deposits.some((x) => !x.safe)) return null
  const obs = bucketObs(observation, policy)
  const b = policy.buckets.find((x) => x.vaults?.length)
  if (!b) return null
  if (obs.vaultsUnread?.some((n) => b.vaults?.includes(n as never))) return null
  const code = d.buckets.find((x) => x.bucket === b.id)?.code
  if (pausedBuckets(obs, policy).has(b.id) || code === 'DECIDE_ENTRY_PAUSED_FALL' || code === 'DECIDE_ENTRY_PAUSED_SCHEDULED' || code === 'RISK_DEPEG_PAIRED') return null
  const floor = vaultFloorOf(obs, policy)
  if (!bucketVaults(obs, b).some((v) => v.maxDeposit >= floor)) return null
  const named = (d.waiting ?? []).reduce((s, w) => s + w.amount, 0n)
  const free = safeSavings(obs, policy)
  const kept = named + holdReserved(obs, policy)
  let amount = free > kept ? free - kept : 0n
  const limit = capRoomOf(obs, policy)
  if (limit !== null && limit < amount) amount = limit > 0n ? limit : 0n
  return amount > 0n && amount < floor ? { amount, floor } : null
}
