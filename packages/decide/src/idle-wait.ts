import type { ReasonCode } from '@mamoru/domain'
import type { PolicyVersion } from '@mamoru/policy'
import { vaultFloorOf } from './allocate/index.ts'
import { capRoomOf } from './cap.ts'
import { safeSavings } from './enter/index.ts'
import { pausedBuckets } from './guard/pause.ts'
import { principalObs } from './harvest/index.ts'
import { holdReserved } from './hold/index.ts'
import { bucketObs } from './savings/index.ts'
import type { Observation } from './types.ts'
import { bucketVaults } from './value.ts'

/**
 * What a hold of `decide` may say and still have reached the comparison below: only these hold reasons come out of
 * `holdReason()` after `allocate` ran and proposed nothing. Every other end (a busy slot, a pause, an unsafe deposit, a
 * depeg, a gate's NO GO, a depth cut, a bridge, a release, a chain being left) did not get there, or acted on the money.
 */
const REACHED = new Set<ReasonCode>([
  'DECIDE_IN_RANGE',
  'DECIDE_NO_CAPITAL',
  'OBS_POSITION_OUT_OF_RANGE',
  'DECIDE_RANGE_COOLDOWN',
  'DECIDE_RANGE_WAIT',
  'DECIDE_RANGE_WEEKLY_CAP',
  'DECIDE_RANGE_EXIT_ONLY',
  'DECIDE_RANGE_BELOW_COST',
  'DECIDE_RANGE_NO_FEE_HISTORY',
  'DECIDE_WAIT_GAS',
  'DECIDE_WAIT_BUDGET',
  'DECIDE_WAIT_VAULT_LIQUIDITY',
  'DECIDE_ENTRY_PAUSED_SCHEDULED',
])

/**
 * otto/mamoru#655: the idle USDC the last review left because of one comparison, `spare >= vaultMin` in `allocate` (the
 * deposit into the plan's vault): `spare` is the free USDC less the waits of the buckets other than the vault bucket (its own
 * wait, as in `allocate`, does not count), and it is under the smallest vault deposit. It only reads (observation, policy, the
 * decision) and nothing in a decision or its record carries it: the operator reports it beside them. The engine stops at that
 * comparison before it looks at the vault's room, the vault ratio or the V4 reserve, so none of them is asked here.
 *
 * The amount reported is what no one else names: not pending savings (their own minimum), not named by any wait, not kept
 * for a held token's purchase and not above the account's limit. The books and the cap are read as `decide` reads them (the
 * cap on the observation with its savings counted as placed, so no room looks larger than it is). Null when the decision did
 * not reach the comparison (`REACHED`), anything moves, a deposit is still unsafe, the plan does not allocate by target
 * weights or has no vault bucket, or that bucket is held still (a fall, a schedule, a depeg), paused, unread, or has no vault
 * that takes a deposit of the minimum.
 */
export function idleWaitOf(
  observation: Observation,
  policy: PolicyVersion,
  d: { proposal: unknown; reason: ReasonCode; buckets: { bucket: string; code: ReasonCode }[]; waiting?: { bucket: string; amount: bigint }[] },
): { amount: bigint; floor: bigint } | null {
  if (d.proposal || !REACHED.has(d.reason) || policy.allocation !== 'target-weights' || observation.deposits.some((x) => !x.safe)) return null
  const principal = principalObs(observation)
  const obs = bucketObs(principal, policy)
  const b = policy.buckets.find((x) => x.vaults?.length)
  if (!b) return null
  if (obs.vaultsUnread?.some((n) => b.vaults?.includes(n as never))) return null
  const code = d.buckets.find((x) => x.bucket === b.id)?.code
  if (pausedBuckets(obs, policy).has(b.id) || code === 'DECIDE_ENTRY_PAUSED_FALL' || code === 'DECIDE_ENTRY_PAUSED_SCHEDULED' || code === 'RISK_DEPEG_PAIRED') return null
  const floor = vaultFloorOf(obs, policy)
  if (!bucketVaults(obs, b).some((v) => v.maxDeposit >= floor)) return null
  const waits = d.waiting ?? []
  const free = safeSavings(obs, policy)
  // The comparison of `allocate`: the vault bucket's own wait is not in what is kept aside.
  const others = waits.filter((w) => w.bucket !== b.id).reduce((s, w) => s + w.amount, 0n)
  if ((free > others ? free - others : 0n) >= floor) return null
  const kept = waits.reduce((s, w) => s + w.amount, 0n) + holdReserved(observation, policy)
  let amount = free > kept ? free - kept : 0n
  const limit = capRoomOf(principal, policy)
  if (limit !== null && limit < amount) amount = limit > 0n ? limit : 0n
  return amount > 0n && amount < floor ? { amount, floor } : null
}
