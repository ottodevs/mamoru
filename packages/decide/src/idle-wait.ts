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
 * Ends of `decide` that did not reach the comparison below, by their reason: a busy slot and a pause end before `allocate`
 * acts, an unsafe deposit and a depeg stop it. Every other hold comes out of `holdReason()` after `allocate` ran and proposed
 * nothing, whatever its code (`STRATEGY_PREFERENCE` for an account with no pool position, a wait, a range hold). Two ends
 * can carry a code a hold also carries, and are told apart by something else (see `idleWaitOf`).
 */
const BEFORE = new Set<ReasonCode>(['DECIDE_SLOT_BUSY', 'DECIDE_PAUSED', 'OBS_DEPOSIT_UNSAFE', 'RISK_DEPEG_PAIRED'])
const DEPTH = new Set<ReasonCode>(['DECIDE_WAIT_DEPTH', 'REMOTE_DEPTH_BELOW_BUDGET'])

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
 * not reach the comparison (`BEFORE`, a dropped proposal), anything moves, a deposit is still unsafe, the plan does not allocate by target
 * weights or has no vault bucket, or that bucket is held still (a fall, a schedule, a depeg), paused, unread, or has no vault
 * that takes a deposit of the minimum.
 */
export function idleWaitOf(
  observation: Observation,
  policy: PolicyVersion,
  d: { proposal: unknown; reason: ReasonCode; trail?: { gate: string; verdict: string; reason: ReasonCode }[]; buckets: { bucket: string; code: ReasonCode }[]; waiting?: { bucket: string; code?: ReasonCode; amount: bigint }[] },
): { amount: bigint; floor: bigint } | null {
  if (d.proposal || BEFORE.has(d.reason) || observation.slot || observation.intents.paused || policy.allocation !== 'target-weights' || observation.deposits.some((x) => !x.safe)) return null
  // A proposal the preliminary gate dropped ends with the gate's own reason: the money was being used, not waiting.
  if (d.trail?.some((g) => g.gate === 'ehg' && g.verdict !== 'GO' && g.reason === d.reason)) return null
  // `DECIDE_WAIT_DEPTH` is also what a proposal cut to nothing by its pool's room ends with: without a wait of depth beside it, it is that.
  if (d.reason === 'DECIDE_WAIT_DEPTH' && !(d.waiting ?? []).some((w) => w.code !== undefined && DEPTH.has(w.code))) return null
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
