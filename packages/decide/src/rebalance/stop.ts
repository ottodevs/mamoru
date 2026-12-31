// otto/mamoru#553 (spec 023): the automatic stop of a strategy that has one (`policy.stop`). Pure: the operator and the Lab
// keep the state and call `stopStep` at every review; `decide` reads only what it gives (`Observation.stop`).
import { preferenceTotal, STOP_SLACK_BPS, type PolicyVersion, type Stop } from '@mamoru/policy'
import { sqrtRatioAtTick } from '@mamoru/uniswap-v3/quote'
import { DEFAULT_MIN_ENTRY } from '../allocate/index.ts'
import { bucketValues } from '../rerange/index.ts'
import type { Observation } from '../types.ts'
import { inSavings, volatileOf } from '../value.ts'

const DAY = 86_400
/** Time constant of the 7-day average, as the Lab's `emaTickOf`. */
const EMA_TAU = 3.5 * DAY
/**
 * SP-05: the share moves in steps of this size, always down to the step. A share that followed every price would ask for a
 * trade, and give the decision another premise, at each review.
 */
export const STOP_STEP_BPS = 500
/** What the pools may hold over their target with a sale of the stop behind them and still count as sold: half a point. */
const SOLD_BPS = 50

/** What the stop cuts. Not the USDC/USDT an account holds until it opts in to leave it: that is Stable (`exitOptIn`). */
export const isVolatile = (b: PolicyVersion['buckets'][number]) => b.id !== 'stables' && b.pools.length > 0 && !b.exitOptIn
const volatileWeight = (policy: PolicyVersion): bigint => BigInt(policy.buckets.filter(isVolatile).reduce((s, b) => s + b.preference, 0))

/** SP-06: what the policy manages of the account, raw savings units; the part of it the stop cuts; and the price of each pool as a tick that goes up with its token. */
export type StopValue = { value: bigint; volatile: bigint; ups: Record<string, number> }

/** The account with every pool at its TWAP: the price of one block neither makes a high nor sells. */
export const atTwap = (obs: Observation): Observation => ({ ...obs, pools: obs.pools.map((p) => (p.twapTick === null ? p : { ...p, tick: p.twapTick, sqrtPriceX96: sqrtRatioAtTick(p.twapTick) })) })

/** The TWAP of each pool of a read, by name; of one that has none now, the one of `last`. */
export type StopPrices = Readonly<Record<string, number>>
export const stopPricesOf = (obs: Pick<Observation, 'pools'>, last: StopPrices = {}): StopPrices =>
  Object.fromEntries(obs.pools.flatMap((p) => { const tick = p.twapTick ?? last[p.name]; return tick === undefined ? [] : [[p.name, tick]] }))

/** The account at `prices`. A pool without one is left out, with its token and its positions: a spot price is what one block says. */
const pricedAt = (obs: Observation, prices: StopPrices): Observation => ({ ...obs, pools: obs.pools.flatMap((p) => { const tick = prices[p.name]; return tick === undefined ? [] : [{ ...p, tick, twapTick: tick, sqrtPriceX96: sqrtRatioAtTick(tick) }] }) })
/** Less than this is an account with nothing in it. */
const dustOf = (policy: PolicyVersion): bigint => policy.minEntry ?? DEFAULT_MIN_ENTRY
const poolsOf = (policy: PolicyVersion) => new Set<string>(policy.buckets.flatMap((b) => b.pools))

/** What the policy manages of an account, whatever it holds, at `prices` (raw savings units). `obs`: without the savings layer (`bucketObs`). */
export const stopWorthAt = (obs: Observation, prices: StopPrices, policy: PolicyVersion): bigint => bucketValues(pricedAt(obs, prices), policy, poolsOf(policy)).total

/** Whether the account holds something of the policy's pools that `prices` has no price for: what that is worth is not known. */
function unpriced(obs: Observation, prices: StopPrices, policy: PolicyVersion): boolean {
  const pools = obs.pools.filter((p) => poolsOf(policy).has(p.name))
  const known = new Set<string>([policy.savingsAsset, ...pools.flatMap((p) => (prices[p.name] === undefined ? [] : [p.token0, p.token1]))])
  return pools.some((p) => prices[p.name] === undefined && ([p.token0, p.token1].some((t) => !known.has(t) && (obs.balances[t] ?? 0n) > 0n) || obs.positions.some((x) => x.pool === p.name && (x.liquidity > 0n || x.collectable0 > 0n || x.collectable1 > 0n))))
}

/**
 * SP-06: the account as the stop reads it, or null when a part of it was not read. At the TWAP. `obs`: without the savings
 * layer (`bucketObs`). Only a pool with weight has to have one now: anybody can send a token or a position of any other, so that
 * is worth what its last TWAP says (`last`), or nothing without one, and never keeps the stop from seeing the rest. When there is
 * no rest, the account is not empty: it is not read.
 */
export function stopValueOf(obs: Observation, policy: PolicyVersion, last?: StopPrices): StopValue | null {
  const vaults = policy.buckets.flatMap((b) => b.vaults ?? [])
  if (vaults.some((v) => obs.vaultsUnread?.includes(v) || !obs.vaults?.some((x) => x.name === v))) return null
  const savings = policy.savingsAsset
  if (policy.buckets.some((b) => b.preference > 0 && b.pools.some((name) => (obs.pools.find((p) => p.name === name)?.twapTick ?? null) === null))) return null
  const prices = stopPricesOf(obs, last)
  const priced = pricedAt(obs, prices)
  const { total, buckets } = bucketValues(priced, policy, poolsOf(policy))
  if (total < dustOf(policy) && unpriced(obs, prices, policy)) return null
  const ups: StopValue['ups'] = {}
  let volatile = 0n
  const counted = new Set<string>()
  for (const b of policy.buckets) {
    const p = b.pools[0] ? priced.pools.find((x) => x.name === b.pools[0]) : undefined
    if (!p) continue
    ups[p.name] = p.token0 === savings ? -p.tick : p.tick
    const token = volatileOf(p, savings)
    const idle = counted.has(token) ? 0n : inSavings(p, token, obs.balances[token] ?? 0n, savings)
    counted.add(token)
    if (isVolatile(b)) volatile += (buckets.find((x) => x.bucket === b.id)?.value ?? 0n) + idle
  }
  return { value: total, volatile, ups }
}

/** What the stop lets the pools hold, bps of the volatile weight, rounded down once: multiplier x (value - floor), over 10000 where it cuts nothing. */
export function stopLimitAt(value: bigint, high: bigint, policy: PolicyVersion, stop: Stop): number {
  const weight = volatileWeight(policy)
  if (value <= 0n || weight <= 0n) return 10_000
  const cushion = value * 10_000n - (high > value ? high : value) * BigInt(stop.floorBps)
  return cushion <= 0n ? 0 : Number((cushion * BigInt(Math.round(stop.multiplier * 1000)) * BigInt(preferenceTotal(policy))) / (1000n * value * weight))
}

/** What the pools hold on the same measure, rounded up. */
export function stopHeldAt(r: Pick<StopValue, 'value' | 'volatile'>, policy: PolicyVersion): number {
  const per = r.value * volatileWeight(policy)
  return per <= 0n ? 0 : Number((r.volatile * 10_000n * BigInt(preferenceTotal(policy)) + per - 1n) / per)
}

/** What `decide` acts on, or null when it is not known: absent, or not a share. */
export function stopShareOf(obs: Observation): number | null {
  const x = obs.stop?.shareBps
  return typeof x === 'number' && Number.isInteger(x) && x >= 0 && x <= 10_000 ? x : null
}

/** SP-07: the policy has a stop and where it stands is not known. */
export const stopUnread = (obs: Observation, policy: PolicyVersion): boolean => policy.stop !== undefined && stopShareOf(obs) === null

/** `up`: the price at the last read. */
type PoolAverage = { tick: number; from: number; at: number; up: number }
/** What is kept per account while its stop is on. `since`: when `high` was made (unix s); a deposit or a withdrawal is not a new one. */
export type StopState = {
  high: bigint
  since: number
  /** The account at this read: what the next one needs to agree with before the high or the share goes up. */
  seen: bigint
  /** SP-05: the part of the volatile weight in force, bps. */
  share: number
  /** The pools are being sold down to that share. Until they are there, no band holds a sale back. */
  selling?: true
  /** There is a sale in hand, and this read has room for what is left of it: which of the two is wrong, the next one says. */
  waits?: true
  /** At this read the pools held more than the limit. */
  over?: true
  /** `hand` only: how many reads in a row left a share of 0 and no room for more, up to two. From the second it waits for a person. */
  zeros?: 1 | 2
  /** `ema` only: the 7-day average per pool, and whether one was under it since the high. */
  averages?: Record<string, PoolAverage>
  under?: true
}
/**
 * `flow`: what came in (over 0) or went out (under 0) since the last step, already in `value`. One number: in which order things
 * moved is not known.
 */
export type StopRead = StopValue & { now: number; flow: bigint }

/** Whether this read or the last one saw nothing but dust: from there on it is another account. What a price left is no answer to that. */
const stopEmptied = (prev: StopState, r: StopRead, policy: PolicyVersion): boolean => r.value < dustOf(policy) || prev.seen < dustOf(policy)

/** The TWAP of each pool the stop cuts. */
const upsOf = (r: StopRead, policy: PolicyVersion): [string, number][] => policy.buckets.flatMap((b) => (isVolatile(b) && b.preference > 0 && r.ups[b.pools[0]!] !== undefined ? [[b.pools[0]!, r.ups[b.pools[0]!]!] as [string, number]] : []))

function averagesOf(before: StopState['averages'], now: number, ups: [string, number][]): NonNullable<StopState['averages']> {
  return Object.fromEntries(
    ups.map(([pool, up]) => {
      const a = before?.[pool]
      return [pool, a ? { tick: a.tick + (1 - Math.exp(-Math.max(0, now - a.at) / EMA_TAU)) * (up - a.tick), from: a.from, at: now, up } : { tick: up, from: now, at: now, up }]
    }),
  )
}

/** `high` after money came in or went out of an account worth `before`: in proportion, rounded up, so it is neither a gain nor a fall. */
export const movedHigh = (high: bigint, before: bigint, after: bigint): bigint => (before <= 0n ? after : (high * after + before - 1n) / before)

/**
 * SP-06, SP-08: the high after this read. Money in or out moves it in proportion. It starts again from the current value when
 * that is over it, when there is none, when this read or the last one saw an emptied account (what a dust remainder lost says nothing of
 * the next deposit), and when `reentry` or `rearmAt` says so. `low`: the value this read and the one before agree on. Only that
 * makes a high: a price read too high once would make one that the next read has fallen from. After two zeros of `hand` no
 * value makes one: only `rearmAt`, or an account that was emptied.
 */
function highStep(prev: StopState | null, r: StopRead, low: bigint, policy: PolicyVersion, stop: Stop): Omit<StopState, 'share' | 'selling' | 'waits' | 'over' | 'zeros' | 'seen'> & { fresh: 'start' | 'again' | null } {
  const ups = upsOf(r, policy)
  const averages = stop.reentry === 'ema' ? averagesOf(prev?.averages, r.now, ups) : undefined
  const fresh = (how: 'start' | 'again') => ({ high: how === 'start' ? r.value : low, since: r.now, fresh: how, ...(averages ? { averages } : {}) })
  if (!prev || prev.high <= 0n || stopEmptied(prev, r, policy)) return fresh('start')
  const high = r.flow ? movedHigh(prev.high, r.value - r.flow, r.value) : prev.high
  if (low >= high && prev.zeros !== 2) return fresh('again')
  if (stop.rearmAt !== undefined && prev.since < stop.rearmAt && r.now >= stop.rearmAt) return fresh('again')
  if (typeof stop.reentry === 'object' && r.now - prev.since >= stop.reentry.decayDays * DAY) return fresh('again')
  if (!averages) return { high, since: prev.since, fresh: null }
  // Back over it at two reads in a row, as anything else that goes up.
  const sides = ups.map(([pool, up]) => {
    const { tick, from } = averages[pool]!
    return { below: up < tick, back: Math.min(up, prev.averages?.[pool]?.up ?? up) >= tick, known: r.now - from >= DAY }
  })
  const under = prev.under === true || sides.some((s) => s.known && s.below)
  if (under && sides.length > 0 && sides.every((s) => s.known && s.back)) return fresh('again')
  return { high, since: prev.since, fresh: null, averages, ...(under ? { under: true as const } : {}) }
}

/**
 * SP-05: the state after this read. The share goes down as soon as the limit is 1/20 under it. It goes up only once the limit
 * of two reads in a row is that much over the next step, so neither a price at an edge nor one read too high flips it; a new
 * high takes it to its own step. `hand`: after two reads in a row that leave it at 0 it does not move until the high starts
 * again (`highStep`). The pools are sold to their target when the share went down, and when they hold that much over the limit
 * at two reads in a row however they got there: it is no fall that did it, and a price read too high does.
 */
export function stopStep(prev: StopState | null, r: StopRead, policy: PolicyVersion, stop: Stop): StopState {
  // What this read and the last one agree on, with the money that moved in proportion, as the high.
  const before = r.value - r.flow
  // Rounded as the high is, or an account at its high would miss its new date by a unit.
  const low = prev && before > 0n && prev.seen < before ? movedHigh(prev.seen, before, r.value) : r.value
  const { fresh, ...state } = highStep(prev, r, low, policy, stop)
  const limitAt = (value: bigint) => stopLimitAt(value, stopHighAt(state, r.now, value, stop), policy, stop)
  const limit = limitAt(r.value)
  const step = (x: number) => Math.min(10_000, x - (x % STOP_STEP_BPS))
  const near = (x: number) => Math.floor((x * (10_000 - STOP_SLACK_BPS)) / 10_000)
  // A start is a move from no stop at all.
  const was = fresh === 'start' || !prev ? 10_000 : prev.share
  const kept = fresh || stop.reentry !== 'hand' ? undefined : prev?.zeros
  const share = fresh || limit < near(was) ? step(limit) : kept === 2 ? 0 : Math.max(was, step(near(limitAt(low))))
  // Of the share in force, not of the limit alone: one that the 1/20 keeps is no zero.
  const zeros = stop.reentry !== 'hand' ? undefined : kept === 2 ? 2 : share > 0 || step(limit) > 0 ? undefined : kept === 1 ? 2 : 1
  const held = stopHeldAt(r, policy)
  const over = near(held) > limit
  // Two reads that agree on a higher share end the sale that was in hand.
  const goesOn = prev?.selling === true && share === was && held > share + SOLD_BPS
  const selling = held > share && (share < was || (over && prev?.over === true) || goesOn)
  // One read too low took the share down: this one does not agree, so what is left is not sold on that one alone.
  const waits = goesOn && !over && zeros !== 2 && step(near(limit)) > share
  return { ...state, seen: r.value, share, ...(selling ? { selling: true as const } : {}), ...(waits ? { waits: true as const } : {}), ...(over ? { over: true as const } : {}), ...(zeros ? { zeros } : {}) }
}

/** What `decide` acts on after a read (`Observation.stop`). */
export const stopActs = (s: { share: number; selling?: true | undefined; waits?: true | undefined }): NonNullable<Observation['stop']> => ({ shareBps: s.share, ...(s.waits ? { only: true as const } : s.selling ? { selling: true as const } : {}) })

/** The high the stop measures from now: under `decayDays`, on its way down to the current value. */
export function stopHighAt(s: Pick<StopState, 'high' | 'since'>, now: number, value: bigint, stop: Stop): bigint {
  if (typeof stop.reentry !== 'object' || value >= s.high) return s.high
  const span = stop.reentry.decayDays * DAY
  const gone = Math.min(span, Math.max(0, now - s.since))
  return s.high - ((s.high - value) * BigInt(gone)) / BigInt(span)
}
