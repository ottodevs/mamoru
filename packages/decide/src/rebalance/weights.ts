// Lab (#101, experiment 6): bucket preferences after a volatility target or CPPI. Pure; read only by a policy with
// `volTarget`, `cppi` or `stagedExit`. Live (otto/mamoru#552): the same scaling by the engine settings' exposure
// (`volatileExposureBps`), by the owner's strategy (otto/mamoru#617) and by the automatic stop (otto/mamoru#553), the ones
// of these a live policy can carry.
import { preferenceTotal, strategyCovers, type PolicyVersion } from '@mamoru/policy'
import { bucketValues } from '../rerange/index.ts'
import type { Observation } from '../types.ts'
import { inSavings, volatileOf } from '../value.ts'
import { stopShareOf } from './stop.ts'

const SCALE = 1_000_000

/**
 * The policy's buckets with the volatile preferences scaled down and the difference given to `stables`, or null when
 * the policy sets neither rule (or has no stables bucket to take the difference). Every allocation step then reads
 * these preferences, so a bucket over its new target is reduced, one operation per review, by the usual reduce.
 * - volTarget: scale = min(1, targetVolBps / realized 24 h volatility of the bucket's pool), with the bucket's
 *   current weight kept inside the band (see `VolTarget`); no volatility: 1.
 * - cppi: all volatile buckets share scale = min(1, multiplier * cushion / (account value * volatile share)), with
 *   cushion = value - floorBps of max(peak, value).
 * - stop (#553): the share of it the operator or the Lab keeps (`stopStep`), the rule of cppi in steps and at the TWAP. With
 *   volatileExposureBps, the smaller of the two: the share is measured on the whole weight, so times it nobody asked for less.
 * - stagedExit: times (3 - thirds out) / 3, the thirds the engine reports in `guard.stages`.
 * - volatileExposureBps (#552): times that share of 10000, on top of the others but the stop; 0 leaves every pool bucket at 0.
 *   "Volatile" is what it is for the rules above: every bucket with a pool whose id is not `stables`.
 */
/**
 * A scale on the grid of `step`: the grid level nearest the current weight among those inside [lo, hi], or the level
 * nearest the middle of the band when none is inside. On a grid, a price move of the holdings never moves the target.
 */
export function levelOf(lo: number, hi: number, cur: number, step: number): number {
  const s = Math.max(1, Math.min(SCALE, step))
  const levels: number[] = []
  for (let k = 0; k * s <= SCALE; k++) levels.push(k * s)
  if (levels.at(-1) !== SCALE) levels.push(SCALE)
  const inside = levels.filter((l) => l >= lo && l <= hi)
  const near = (to: number) => (best: number, l: number) => (Math.abs(l - to) < Math.abs(best - to) ? l : best)
  return inside.length > 0 ? inside.reduce(near(cur)) : levels.reduce(near((lo + hi) / 2))
}

/**
 * otto/mamoru#552: the share of the volatile weight in force, or null for none set. `withEngineSettings` only ever puts
 * a whole number from 0 to 9999 on the policy; anything else (a policy built some other way) is no setting at all, so a
 * value that makes no sense never sells. Under the `vault` strategy (otto/mamoru#617) it is 0, whatever the settings say.
 */
export function exposureOf(policy: PolicyVersion): number | null {
  if (policy.strategy === 'vault') return 0
  const x = policy.volatileExposureBps
  return typeof x === 'number' && Number.isInteger(x) && x >= 0 && x < 10_000 ? x : null
}

export function weightTargets(obs: Observation, policy: PolicyVersion): PolicyVersion['buckets'] | null {
  const exposure = exposureOf(policy)
  if (!policy.volTarget && !policy.cppi && !policy.stagedExit && !policy.stop && exposure === null) return null
  if (!policy.buckets.some((b) => b.id === 'stables')) return null
  // The owner's own choice: no rule below lowers it further. Every other bucket, with a pool or without one. Not where
  // Stable is a pool: all of its weight there would buy into it (`strategyCovers`). The remote weight is in Stable here
  // and off the remote buckets in `weightedPolicy`, the one a decision reads.
  if (policy.strategy === 'vault' && !strategyCovers(policy)) return null
  if (policy.strategy === 'vault') return policy.buckets.map((b) => ({ ...b, preference: b.id === 'stables' ? preferenceTotal(policy) : 0 }))
  let cppiScale = SCALE
  const values = bucketValues(obs, policy, new Set(policy.buckets.flatMap((b) => b.pools)))
  const prefTotal = preferenceTotal(policy)
  if (policy.cppi) {
    const total = values.total
    const volPref = policy.buckets.filter((b) => b.id !== 'stables' && b.pools[0]).reduce((s, b) => s + b.preference, 0)
    if (total > 0n && volPref > 0) {
      const peak = obs.guard?.peakValue !== undefined && obs.guard.peakValue > total ? obs.guard.peakValue : total
      const floor = (peak * BigInt(policy.cppi.floorBps)) / 10_000n
      const cushion = total > floor ? total - floor : 0n
      const room = (cushion * BigInt(Math.round(policy.cppi.multiplier * 1000))) / 1000n
      const base = (total * BigInt(volPref)) / BigInt(prefTotal)
      cppiScale = base === 0n ? SCALE : Math.min(SCALE, Number((room * BigInt(SCALE)) / base))
    }
  }
  // Not known: `decide` proposes nothing then (`stopUnread`), whatever these say.
  if (policy.stop) cppiScale = Math.min(cppiScale, Math.min(stopShareOf(obs) ?? 10_000, exposure ?? 10_000) * (SCALE / 10_000))
  let freed = 0
  const out = policy.buckets.map((b) => {
    if (b.id === 'stables' || !b.pools[0]) return { ...b }
    let scale = cppiScale
    const vol = policy.volTarget ? (obs.guard?.pools[b.pools[0]]?.realizedVol24hBps ?? null) : null
    if (policy.volTarget && vol !== null && vol > 0) {
      const { targetVolBps, bandBps } = policy.volTarget
      const at = (v: number) => Math.min(SCALE, Math.floor((targetVolBps * SCALE) / v))
      const lo = at((vol * (10_000 + bandBps)) / 10_000)
      const hi = at((vol * 10_000) / (10_000 + bandBps))
      // The bucket's current weight (positions and the idle token of its pool, as allocate values it) against its
      // preference: kept while inside [lo, hi].
      const v = values.buckets.find((x) => x.bucket === b.id)
      const pool = obs.pools.find((x) => x.name === b.pools[0])
      const token = pool ? volatileOf(pool, policy.savingsAsset) : null
      const idle = pool && token ? inSavings(pool, token, obs.balances[token] ?? 0n, policy.savingsAsset) : 0n
      const held = (v?.value ?? 0n) + idle
      const cur = values.total === 0n ? 0 : Number((held * BigInt(prefTotal) * BigInt(SCALE)) / (values.total * BigInt(b.preference || 1)))
      scale = Math.min(scale, levelOf(lo, hi, cur, policy.volTarget.stepBps * (SCALE / 10_000)))
    }
    // Staged exits (#101 round 3): a third of the preference per step in force, on top of the other rules.
    const out3 = policy.stagedExit ? Math.max(0, Math.min(3, obs.guard?.stages?.[b.id] ?? 0)) : 0
    const ruled = Math.floor((b.preference * Math.min(scale, SCALE) * (3 - out3)) / (SCALE * 3))
    // Only when set: without it the preference is the one the Lab rules gave, to the unit.
    const preference = exposure === null || policy.stop ? ruled : Math.floor((ruled * exposure) / 10_000)
    freed += b.preference - preference
    return { ...b, preference }
  })
  for (const b of out) if (b.id === 'stables') b.preference += freed
  return out
}

/**
 * `policy` with the weights every step of the decision reads, or null when no rule changes them. Under the `vault`
 * strategy the buckets on other chains are at 0 too (their weight is in Stable): nothing is bridged out, and what a
 * sleeve still holds is over its target, so the return that exists (otto/mamoru#278) asks for it.
 */
export function weightedPolicy(obs: Observation, policy: PolicyVersion): PolicyVersion | null {
  const buckets = weightTargets(obs, policy)
  if (!buckets) return null
  if (policy.strategy !== 'vault' || !policy.remoteBuckets) return { ...policy, buckets }
  return { ...policy, buckets, remoteBuckets: policy.remoteBuckets.map((b) => ({ ...b, preference: 0 })) }
}
