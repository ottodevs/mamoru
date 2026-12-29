import type { Hex } from '@mamoru/domain'
import { marketOf, meanTickAt, realizedVolOf, thirdsOut, type CumulativePoint, type Observation, type PoolGeometryObs, type PoolGuardObs, type PoolObs, type SessionObs } from '@mamoru/decide'
import { grantKey, hasIncrease, type PolicyVersion } from '@mamoru/policy'
import { baseRegistry, address, entry, type RegistryName } from '@mamoru/registry'
import { booksObs, clampBooks, holdObs } from './books.ts'
import type { Dataset, Sample } from './types.ts'
import { vaultObs, type VaultNow } from './vaults.ts'
import type { World } from './world.ts'

/** Gas budget of one engine userOp (verification + call + pre-verification), the figure `decide` prices a harvest with. */
export const OP_GAS_UNITS = 5_100_000n
export const ETH_PRICE_POOL = 'pool:WETH/USDC/3000'
const ACCOUNT = '0x00000000000000000000000000000000000051a7' as const
const ID = (`0x${'00'.repeat(32)}`) as Hex
/** Sessions never lapse in a run; how many uses each grant took is reported against its limit instead. */
const FOREVER = 2 ** 40

/** Uniswap v3's MAX_TICK: a TWAP outside ±this is a bad read, not a price. */
const MAX_TWAP_TICK = 887_272n

/** Mean tick over the policy window from the oracle cumulatives of the samples, rounded toward negative infinity. */
export function twapTick(ds: Dataset, poolIndex: number, i: number, windowSeconds: number): number {
  const now = ds.samples[i]!
  const cur = now.pools[poolIndex]!
  if (cur.twap?.seconds === windowSeconds) return cur.twap.tick
  if (cur.tickCumulative === null) return cur.tick
  // The oldest sample still inside the window, or the first one before it.
  let j = i
  while (j > 0 && now.time - ds.samples[j]!.time < windowSeconds) j--
  const old = ds.samples[j]!
  const before = old.pools[poolIndex]
  const secs = BigInt(now.time - old.time)
  if (!before || before.tickCumulative === null || secs <= 0n) return cur.tick
  const delta = cur.tickCumulative - before.tickCumulative
  let tick = delta / secs
  if (delta < 0n && delta % secs !== 0n) tick -= 1n
  // otto/mamoru#127: two samples whose cumulatives disagree (read from different providers of a public pool) give a
  // mean no pool can have; that window is unread and the spot tick stands in, as without cumulatives.
  if (tick > MAX_TWAP_TICK || tick < -MAX_TWAP_TICK) return cur.tick
  return Number(tick)
}

/**
 * otto/mamoru#127: the smallest active liquidity of the samples inside the TWAP window. The datasets keep no
 * secondsPerLiquidity cumulative, so the Lab stands in for the harmonic mean with the minimum, which is never larger.
 */
export function windowMinLiquidity(ds: Dataset, poolIndex: number, i: number, windowSeconds: number): bigint {
  const now = ds.samples[i]!
  let min = now.pools[poolIndex]!.liquidity
  for (let j = i - 1; j >= 0 && now.time - ds.samples[j]!.time < windowSeconds; j--) {
    const p = ds.samples[j]!.pools[poolIndex]
    if (p && p.liquidity < min) min = p.liquidity
  }
  return min
}

/**
 * The pool's tick cumulative at time `t`: the last sample at or before `t`, if it is less than one TWAP window old
 * and the pool oracle answered there. A gap in the data is missing history, not a flat price.
 */
export function cumulativeAt(ds: Dataset, poolIndex: number, t: number, windowSeconds: number): CumulativePoint | null {
  let lo = 0
  let hi = ds.samples.length - 1
  if (hi < 0 || ds.samples[0]!.time > t) return null
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (ds.samples[mid]!.time <= t) lo = mid
    else hi = mid - 1
  }
  const s = ds.samples[lo]!
  const ps = s.pools[poolIndex]
  if (!ps || ps.tickCumulative === null || t - s.time >= windowSeconds) return null
  return { time: s.time, tickCumulative: ps.tickCumulative }
}

const DAY = 86_400
const U256 = 1n << 256n

/**
 * Lab (#101 lazy re-range): fee growth globals of a pool from the first sample at or after 24 h ago to now. Null when
 * the pool was not read at either end or the history covers less than 12 h.
 */
export function feeGrowthOf(ds: Dataset, poolIndex: number, i: number): PoolGuardObs['feeGrowth24h'] {
  const now = ds.samples[i]!
  const cur = now.pools[poolIndex]
  if (!cur) return null
  let lo = 0
  let hi = i
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (ds.samples[mid]!.time >= now.time - DAY) hi = mid
    else lo = mid + 1
  }
  const old = ds.samples[lo]!.pools[poolIndex]
  const seconds = now.time - ds.samples[lo]!.time
  if (!old || seconds < DAY / 2) return null
  const growth = (a: bigint, b: bigint) => (((a - b) % U256) + U256) % U256
  return { growth0X128: growth(cur.feeGrowthGlobal0X128, old.feeGrowthGlobal0X128), growth1X128: growth(cur.feeGrowthGlobal1X128, old.feeGrowthGlobal1X128), seconds }
}

/** A policy that reads `Observation.guard`: loss-control guards, or a Lab rebalance rule (#101). */
export function readsGuard(policy: PolicyVersion): boolean {
  return !!(policy.guards || policy.range.lazy || policy.volTarget || policy.cppi || policy.depegGuard || policy.stagedExit)
}

/** Spec 004 `Observation.guard` from the dataset, as the engine would build it from its snapshot history. */
export function guardOf(ds: Dataset, i: number, windowSeconds: number, lab?: { feeGrowth?: boolean; peakValue?: bigint; peg?: NonNullable<Observation['guard']>['peg']; stages?: NonNullable<Observation['guard']>['stages'] }): NonNullable<Observation['guard']> {
  const now = ds.samples[i]!.time
  const pools: Partial<Record<RegistryName, PoolGuardObs>> = {}
  ds.pools.forEach((name, k) => {
    if (!ds.samples[i]!.pools[k]) return
    const m: PoolGuardObs = marketOf(now, windowSeconds, (t) => cumulativeAt(ds, k, t, windowSeconds))
    pools[name] = lab?.feeGrowth ? { ...m, feeGrowth24h: feeGrowthOf(ds, k, i) } : m
  })
  return { pools, ...(lab?.peakValue !== undefined ? { peakValue: lab.peakValue } : {}), ...(lab?.peg ? { peg: lab.peg } : {}), ...(lab?.stages ? { stages: lab.stages } : {}) }
}

const HOUR = 3_600
/** Segment of the geometry volatilities: 10 minutes, the step of most Lab windows. */
export const GEOMETRY_SEGMENT = 600
/** Time constant of the 7-day EMA (span 7 days: a time constant of half of it). */
const EMA_TAU = 3.5 * DAY

/** Per dataset: the EMA of the TWAP tick at each sample, per pool (null before a day of history), and the observations built. */
const geometryCache = new WeakMap<Dataset, { ema: Map<string, (number | null)[]>; byIndex: Map<string, NonNullable<Observation['geometry']>> }>()

function emaSeries(ds: Dataset, k: number, windowSeconds: number): (number | null)[] {
  const out: (number | null)[] = []
  let ema: number | null = null
  let last = 0
  let first: number | null = null
  for (let i = 0; i < ds.samples.length; i++) {
    const s = ds.samples[i]!
    if (!s.pools[k]) {
      out.push(null)
      continue
    }
    const tick = twapTick(ds, k, i, windowSeconds)
    if (ema === null) {
      ema = tick
      first = s.time
    } else ema += (1 - Math.exp(-(s.time - last) / EMA_TAU)) * (tick - ema)
    last = s.time
    out.push(s.time - first! >= DAY ? ema : null)
  }
  return out
}

/** Lab (#101 round 3 staged exits): the 7-day EMA of the TWAP tick of pool `k` at sample `i`; null before a day of history. */
export function emaTickOf(ds: Dataset, k: number, i: number, windowSeconds: number): number | null {
  let cache = geometryCache.get(ds)
  if (!cache) geometryCache.set(ds, (cache = { ema: new Map(), byIndex: new Map() }))
  const key = `${k}:${windowSeconds}`
  let ema = cache.ema.get(key)
  if (!ema) cache.ema.set(key, (ema = emaSeries(ds, k, windowSeconds)))
  return ema[i] ?? null
}

/**
 * Lab (#101) `Observation.geometry` from the dataset: what history the window holds, as the engine would read it
 * from its snapshot loop. The 7-day figures use the history there is (at least 24 h): a Lab window is cut at its
 * start, so the first days of a 7-day window see less than 7 days.
 */
export function geometryOf(ds: Dataset, i: number, windowSeconds: number): NonNullable<Observation['geometry']> {
  let cache = geometryCache.get(ds)
  if (!cache) geometryCache.set(ds, (cache = { ema: new Map(), byIndex: new Map() }))
  const key = `${i}:${windowSeconds}`
  const hit = cache.byIndex.get(key)
  if (hit) return hit
  const now = ds.samples[i]!.time
  const since = now - ds.samples[0]!.time
  const pools: Partial<Record<RegistryName, PoolGeometryObs>> = {}
  ds.pools.forEach((name, k) => {
    if (!ds.samples[i]!.pools[k]) return
    const at = (t: number) => cumulativeAt(ds, k, t, GEOMETRY_SEGMENT)
    const emaKey = `${k}:${windowSeconds}`
    let ema = cache!.ema.get(emaKey)
    if (!ema) cache!.ema.set(emaKey, (ema = emaSeries(ds, k, windowSeconds)))
    pools[name] = {
      twap24hAgoTick: meanTickAt(now - DAY, windowSeconds, (t) => cumulativeAt(ds, k, t, windowSeconds)),
      emaTick: ema[i] ?? null,
      vol1hBps: realizedVolOf(now, HOUR, GEOMETRY_SEGMENT, at),
      vol24hBps: realizedVolOf(now, DAY, GEOMETRY_SEGMENT, at),
      vol7dBps: since < DAY ? null : realizedVolOf(now, Math.min(7 * DAY, since), GEOMETRY_SEGMENT, at),
    }
  })
  const g = { pools }
  cache.byIndex.set(key, g)
  return g
}

function sessions(policy: PolicyVersion, w: World): SessionObs[] {
  const keys = policy.session.grants.filter((g) => !g.perPosition).map((g) => grantKey(g))
  for (const p of w.positions) keys.push(`manage:${p.tokenId}`)
  return [...new Set(keys)].map((grant) => ({ grant, permissionId: ID, validUntil: FOREVER, active: true }))
}

const TOKENS = baseRegistry.entries.filter((e) => e.kind === 'token').map((e) => e.name)

/** otto/mamoru#623: what a policy with vaults or a held token reads beside the samples. */
export type Beside = { vaults: readonly VaultNow[]; holdLimits?: { perWindow: bigint; total: bigint } }

/** The observation the live engine would have read at this sample, for the simulated account. */
export function observe(ds: Dataset, i: number, w: World, policy: PolicyVersion, priorityFeeWei: bigint, beside: Beside = { vaults: [] }): Observation {
  const s: Sample = ds.samples[i]!
  const pools: PoolObs[] = []
  ds.pools.forEach((name, k) => {
    const ps = s.pools[k]
    if (!ps) return
    const e = entry(name, baseRegistry)
    pools.push({
      name,
      address: e.address,
      token0: e.token0!,
      token1: e.token1!,
      fee: e.fee!,
      tickSpacing: e.tickSpacing!,
      sqrtPriceX96: ps.sqrtPriceX96,
      tick: ps.tick,
      liquidity: ps.liquidity,
      twapTick: twapTick(ds, k, i, policy.execution.twapWindowSeconds),
      twapLiquidity: windowMinLiquidity(ds, k, i, policy.execution.twapWindowSeconds),
      identity: { factoryPool: e.address, token0: address(e.token0!, baseRegistry), token1: address(e.token1!, baseRegistry), fee: e.fee!, tickSpacing: e.tickSpacing! },
    })
  })
  const eth = s.pools[ds.pools.indexOf(ETH_PRICE_POOL)]
  if (!eth) throw new Error(`sample ${i} (block ${s.block}) has no ${ETH_PRICE_POOL}: gas cannot be priced`)
  const weekAgo = BigInt(s.time) - 7n * 86_400n
  const recent = (w.reranges ?? []).filter((r) => r.at > weekAgo)
  // Every token of the registry, zeros too, as the engine reads them: the held layer takes a missing balance for unread.
  const balances: Record<RegistryName, bigint> = { ...Object.fromEntries(TOKENS.map((t) => [t, 0n])), ...w.balances }
  clampBooks(w)
  const obs: Observation = {
    chainId: ds.chainId,
    block: { number: BigInt(s.block), hash: s.hash, timestamp: BigInt(s.time) },
    safeBlock: { number: BigInt(s.block), hash: s.hash },
    account: { address: w.account ?? ACCOUNT, deployed: true, nonceKey: 0n, nonce: 0n },
    sessions: sessions(policy, w),
    // The run assumes the gas reserve is kept topped up; what the operations cost is charged to the result.
    native: policy.gasReserveWei,
    balances,
    positions: w.positions.map((p) => ({
      tokenId: p.tokenId, pool: p.pool, tickLower: p.tickLower, tickUpper: p.tickUpper, liquidity: p.liquidity,
      collectable0: p.owed0, collectable1: p.owed1, principalOwed0: 0n, principalOwed1: 0n, managed: true,
      // otto/mamoru#171: every position of the run was minted by its engine, so under a policy that increases through
      // MamoruActionPolicyV2 the policy admitted it.
      ...(hasIncrease(policy, p.pool) ? { admitted: true } : {}),
      ...(policy.range.lazy ? { outOfRangeSince: p.outSince === undefined || p.outSince === null ? null : BigInt(p.outSince) } : {}),
    })),
    pools,
    ethPrice: { pool: ETH_PRICE_POOL, sqrtPriceX96: eth.sqrtPriceX96, token0: entry(ETH_PRICE_POOL, baseRegistry).token0! },
    gas: { maxFeePerGas: s.baseFeeWei * 2n + priorityFeeWei, opGasUnits: OP_GAS_UNITS },
    deposits: [],
    intents: { paused: false, exitRequested: false },
    slot: null,
    lastRerangeAt: w.lastRerangeAt,
    // otto/mamoru#406: what the engine passes for the weekly cap; absent with none in the last 7 days, as there.
    ...(recent.length > 0 ? { recentReranges: recent } : {}),
    ...(readsGuard(policy) ? { guard: guardOf(ds, i, policy.execution.twapWindowSeconds, { feeGrowth: !!policy.range.lazy, ...(policy.cppi ? { peakValue: w.peakValue ?? 0n } : {}), ...(policy.depegGuard && w.peg ? { peg: { tripped: w.peg.tripped, deviationBps: w.pegDeviationBps ?? null } } : {}), ...(policy.stagedExit && w.stages ? { stages: Object.fromEntries(Object.entries(w.stages).map(([b, st]) => [b, thirdsOut(st)])) } : {}) }) } : {}),
    ...(policy.geometry ? { geometry: geometryOf(ds, i, policy.execution.twapWindowSeconds) } : {}),
    ...(beside.vaults.length ? { vaults: beside.vaults.map((v) => vaultObs(v, w.vaults?.[v.name] ?? 0n)) } : {}),
    ...(w.exitOptIn ? { exitOptIn: true } : {}),
    ...(w.cap ? { cap: w.cap } : {}),
    ...(w.books ? booksObs(w.books, balances[policy.savingsAsset] ?? 0n) : {}),
  }
  // Read last, over the rest of the observation, as the engine does.
  const hold = w.hold && beside.holdLimits ? holdObs(w.hold, obs, policy, beside.holdLimits) : undefined
  return hold ? { ...obs, hold } : obs
}
