// otto/mamoru#553 (spec 021): the automatic stop of a strategy that has one (`policy.stop`). Pure: the operator and the Lab
// keep the state and call `stopStep` at every review; `decide` only reads the high it gives (`Observation.guard.peakValue`).
import { preferenceTotal, type PolicyVersion, type Stop } from '@mamoru/policy'
import { sqrtRatioAtTick } from '@mamoru/uniswap-v3/quote'
import { bucketValues } from '../rerange/index.ts'
import type { Observation } from '../types.ts'

const DAY = 86_400
/** Time constant of the 7-day average, as the Lab's `emaTickOf`. */
const EMA_TAU = 3.5 * DAY
/**
 * SP-05: the share moves in steps of this size, always down to the step. A share that followed every price would ask for a
 * trade, and give the decision another premise, at each review.
 */
export const STOP_STEP_BPS = 500

const isVolatile = (b: PolicyVersion['buckets'][number]) => b.id !== 'stables' && b.pools.length > 0

/**
 * SP-06: what the policy manages of the account, raw savings units, or null when a part of it was not read. At the TWAP: the
 * price of one block neither makes a high nor sells. `obs`: without the savings layer (`bucketObs`).
 */
export function stopValueOf(obs: Observation, policy: PolicyVersion): bigint | null {
  const pools = new Set<string>(policy.buckets.flatMap((b) => b.pools))
  const vaults = policy.buckets.flatMap((b) => b.vaults ?? [])
  if (vaults.some((v) => obs.vaultsUnread?.includes(v) || !obs.vaults?.some((x) => x.name === v))) return null
  if ([...pools].some((name) => (obs.pools.find((p) => p.name === name)?.twapTick ?? null) === null)) return null
  const priced = { ...obs, pools: obs.pools.map((p) => (p.twapTick === null ? p : { ...p, sqrtPriceX96: sqrtRatioAtTick(p.twapTick) })) }
  return bucketValues(priced, policy, pools).total
}

/** SP-05: the share of the volatile weight the stop leaves in force, bps in steps of STOP_STEP_BPS. */
export function stopShareAt(value: bigint, high: bigint, policy: PolicyVersion, stop: Stop): number {
  const volatile = policy.buckets.filter(isVolatile).reduce((s, b) => s + b.preference, 0)
  if (value <= 0n || volatile <= 0) return 10_000
  const floor = ((high > value ? high : value) * BigInt(stop.floorBps)) / 10_000n
  const room = value > floor ? ((value - floor) * BigInt(Math.round(stop.multiplier * 1000))) / 1000n : 0n
  const share = (room * 10_000n * BigInt(preferenceTotal(policy))) / (value * BigInt(volatile))
  return share >= 10_000n ? 10_000 : Number(share) - (Number(share) % STOP_STEP_BPS)
}

/** The share in force at this observation, or null when its value or its high is not known. `policy`: with its own weights. */
export function stopShareOf(obs: Observation, policy: PolicyVersion, stop: Stop): number | null {
  const high = obs.guard?.peakValue
  const value = high === undefined ? null : stopValueOf(obs, policy)
  return high === undefined || value === null ? null : stopShareAt(value, high, policy, stop)
}

/** SP-07: the stop does not know its high or the value: it sells nothing, and nothing is bought into what it cuts. */
export function stopUnread(obs: Observation, policy: PolicyVersion): boolean {
  return policy.stop !== undefined && (obs.guard?.peakValue === undefined || stopValueOf(obs, policy) === null)
}

/** What `stopUnread` keeps new money out of. */
export const stoppedBuckets = (policy: PolicyVersion): string[] => policy.buckets.filter(isVolatile).map((b) => b.id)

type PoolAverage = { tick: number; from: number; at: number }
/** What is kept per account while its stop is on. `since`: when `high` was made (unix s); a deposit or a withdrawal is not a new one. */
export type StopState = {
  high: bigint
  since: number
  /** `ema` only: the 7-day average per pool, and whether one was under it since the high. */
  averages?: Record<string, PoolAverage>
  under?: true
}
/** `flow`: what came in less what went out since the last step, already in `value`. `ups`: `upTicksOf`. */
export type StopRead = { now: number; value: bigint; flow: bigint; ups: Record<string, number> }

/** The TWAP of each pool the stop cuts, as a tick that goes up with the price of the volatile token. */
export function upTicksOf(obs: Observation, policy: PolicyVersion): Record<string, number> {
  const out: Record<string, number> = {}
  for (const b of policy.buckets) {
    const p = isVolatile(b) && b.preference > 0 ? obs.pools.find((x) => x.name === b.pools[0]) : undefined
    if (p && p.twapTick !== null) out[p.name] = p.token0 === policy.savingsAsset ? -p.twapTick : p.twapTick
  }
  return out
}

function averagesOf(before: StopState['averages'], r: StopRead): NonNullable<StopState['averages']> {
  return Object.fromEntries(
    Object.entries(r.ups).map(([pool, up]) => {
      const a = before?.[pool]
      return [pool, a ? { tick: a.tick + (1 - Math.exp(-Math.max(0, r.now - a.at) / EMA_TAU)) * (up - a.tick), from: a.from, at: r.now } : { tick: up, from: r.now, at: r.now }]
    }),
  )
}

/**
 * SP-06, SP-08: the high after this read. Money in or out moves it in proportion, so neither is a gain or a fall. It starts
 * again from the current value when that is over it, when there is none that counts, and when `reentry` or `rearmAt` says so.
 */
export function stopStep(prev: StopState | null, r: StopRead, stop: Stop): StopState {
  const averages = stop.reentry === 'ema' ? averagesOf(prev?.averages, r) : undefined
  const fresh: StopState = { high: r.value, since: r.now, ...(averages ? { averages } : {}) }
  const before = r.value - r.flow
  if (!prev || prev.high <= 0n || before <= 0n || r.value <= 0n) return fresh
  const high = r.flow === 0n ? prev.high : (prev.high * r.value) / before
  if (r.value >= high) return fresh
  if (stop.rearmAt !== undefined && prev.since < stop.rearmAt && r.now >= stop.rearmAt) return fresh
  if (typeof stop.reentry === 'object' && r.now - prev.since >= stop.reentry.decayDays * DAY) return fresh
  if (!averages) return { high, since: prev.since }
  const sides = Object.entries(averages).map(([pool, a]) => ({ below: r.ups[pool]! < a.tick, known: r.now - a.from >= DAY }))
  const under = prev.under === true || sides.some((s) => s.known && s.below)
  if (under && sides.length > 0 && sides.every((s) => s.known && !s.below)) return fresh
  return { high, since: prev.since, averages, ...(under ? { under: true as const } : {}) }
}

/** The high the stop measures from now: under `decayDays`, on its way down to the current value. */
export function stopHighAt(s: StopState, now: number, value: bigint, stop: Stop): bigint {
  if (typeof stop.reentry !== 'object' || value >= s.high) return s.high
  const span = stop.reentry.decayDays * DAY
  const gone = Math.min(span, Math.max(0, now - s.since))
  return s.high - ((s.high - value) * BigInt(gone)) / BigInt(span)
}
