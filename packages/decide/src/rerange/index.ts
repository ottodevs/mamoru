import type { ReasonCode } from '@mamoru/domain'
import { grantKeyFor, hasIncrease, hasManageAny, preferenceTotal, type LazyRerange, type PolicyVersion } from '@mamoru/policy'
import type { RegistryName } from '@mamoru/registry'
import { keccak256 } from 'viem'
import { sqrtRatioAtTick } from '@mamoru/uniswap-v3/quote'
import { edgeBpsOf, rangeFor, widenEarly } from '../geometry/index.ts'
import type { EnterSwapProposal, Observation, PoolObs, PositionObs, RerangeProposal, ReduceProposal, VaultRedeemProposal } from '../types.ts'
import { bucketVaults, inSavings, opCostInSavings, vaultValue, volatileOf } from '../value.ts'
import { rerangeWorth } from '../rebalance/lazy.ts'
import { localTarget, remoteSpill } from '../remote-spill.ts'

const Q96 = 1n << 96n
const WEEK = 7n * 86_400n

/** Eager (#218): the cost test with no buffer, no dwell, a day of fees and LVR at full weight; no estimate = no test. */
const EAGER_COST_TEST = { edgeBufferTicks: 0, minDwellSeconds: 0, horizonSeconds: 86_400, lvrWeightBps: 10_000, requireCostEstimate: false } as const

/**
 * otto/mamoru#218: seconds added to the lazy dwell for this account, so accounts that cross an edge in the same block do
 * not all close in the same block. Deterministic in the address: the first 4 bytes of keccak256(address) modulo
 * `minDwellSeconds / 2 + 1`; 0 when there is no dwell.
 */
export function dwellJitterSeconds(address: string, minDwellSeconds: number): number {
  if (minDwellSeconds <= 0) return 0
  const h = keccak256(address.toLowerCase() as `0x${string}`)
  return Number(BigInt(h.slice(0, 10)) % BigInt(Math.floor(minDwellSeconds / 2) + 1))
}

/** Whether `pool` already had `policy.range.maxPerWeek` re-ranges in the 7 days before `obs.block.timestamp`. */
function atWeeklyCap(obs: Observation, policy: PolicyVersion, pool: PoolObs): boolean {
  const max = policy.range.maxPerWeek
  if (max === undefined) return false
  const since = obs.block.timestamp - WEEK
  return (obs.recentReranges ?? []).filter((r) => r.pool === pool.name && r.at > since && !r.merge).length >= max
}

/** Session key of a live manage grant for `pool`: `name`, or `name:<pool>` on a multi-pool policy. */
export function anyKey<N extends 'manage-any' | 'convert-any'>(policy: PolicyVersion, name: N, pool: string): N | `${N}:${string}` {
  return grantKeyFor(policy, name, pool) as N | `${N}:${string}`
}

/**
 * The session that converts a volatile token back to savings in `pool`: `convert-any` where the policy has one (v1 to
 * v3), else the pool's `manage-any`. Spec 007 v4 merges convert-any into manage-any, one session per pool that holds
 * the harvest/convert swap; asking v4 for convert-any threw "no convert-any grant" on every harvest, re-range convert
 * and idle convert (otto/mamoru#189).
 */
export function convertKey(policy: PolicyVersion, pool: string): ConvertKey {
  const own = policy.session.grants.some((g) => g.name === 'convert-any' && (g.pool === pool || !g.pool))
  return (own ? grantKeyFor(policy, 'convert-any', pool) : grantKeyFor(policy, 'manage-any', pool)) as ConvertKey
}
export type ConvertKey = 'convert-any' | `convert-any:${string}` | 'manage-any' | `manage-any:${string}`
/** Re-range when the price is within this share of the width from an edge. */
export const EDGE_BPS = 1000
/** Reduce a bucket that sits more than this many basis points of total value above its target. */
export const DRIFT_BPS = 500

/**
 * Owner decision 2026-09-26: with the live `manage-any` grant every position
 * the Safe holds in a policy pool is managed, not only the ids the owner
 * activated one by one.
 */
export function isManaged(p: PositionObs, policy: PolicyVersion, policyPools: ReadonlySet<string>): boolean {
  if (!p.pool || !policyPools.has(p.pool)) return false
  return p.managed || hasManageAny(policy)
}

/** Token amounts of `liquidity` between two ticks at `sqrtPriceX96`. */
export function amountsOf(sqrtPriceX96: bigint, tickLower: number, tickUpper: number, liquidity: bigint): { amount0: bigint; amount1: bigint } {
  const a = sqrtRatioAtTick(tickLower)
  const b = sqrtRatioAtTick(tickUpper)
  const s = sqrtPriceX96 < a ? a : sqrtPriceX96 > b ? b : sqrtPriceX96
  const amount0 = s < b ? ((liquidity << 96n) * (b - s)) / b / s : 0n
  const amount1 = s > a ? (liquidity * (s - a)) / Q96 : 0n
  return { amount0, amount1 }
}

/** Value of a position in the savings asset: principal at the pool price plus what is collectable. */
export function positionValue(p: PositionObs, pool: PoolObs, savings: RegistryName): bigint {
  const { amount0, amount1 } = amountsOf(pool.sqrtPriceX96, p.tickLower, p.tickUpper, p.liquidity)
  return inSavings(pool, pool.token0, amount0 + p.collectable0, savings) + inSavings(pool, pool.token1, amount1 + p.collectable1, savings)
}

/** The lazy buffer for a range of `width` ticks: `edgeBufferTicks`, capped at `edgeBufferBps` of the width when set. */
export function lazyBufferTicks(lazy: LazyRerange, width: number): number {
  if (lazy.edgeBufferBps === undefined) return lazy.edgeBufferTicks
  return Math.min(lazy.edgeBufferTicks, Math.ceil((width * lazy.edgeBufferBps) / 10_000))
}

/**
 * Whether the price sits inside `p`'s range but within the eager re-range trigger's edge band (EDGE_BPS of the width;
 * Lab geometry #101: a skewed placement's own smaller threshold on that edge), where `rerangeOf` moves it. Never under
 * a lazy policy, whose only trigger is out of range. otto/mamoru#220: an entry does not add to such a position, the
 * re-range would take the new money straight back out.
 */
export function inEdgeBand(policy: PolicyVersion, pool: PoolObs, p: Pick<PositionObs, 'tickLower' | 'tickUpper'>): boolean {
  if (policy.range.lazy || policy.range.adjust !== 'on_out_of_range') return false
  const width = p.tickUpper - p.tickLower
  const edgeBps = policy.geometry ? edgeBpsOf(policy, pool, EDGE_BPS) : { lower: EDGE_BPS, upper: EDGE_BPS }
  return (pool.tick - p.tickLower) * 10_000 < width * edgeBps.lower || (p.tickUpper - pool.tick) * 10_000 < width * edgeBps.upper
}

/**
 * Re-range (policy.range.adjust = on_out_of_range, live grant manage-any):
 * the price left the range, or sits within 10% of the width from an edge,
 * and the cooldown since the last re-range passed. The op takes the whole
 * position back into the Safe (decrease all, collect to the Safe, burn);
 * the next review's entry mints a new centred range from the freed tokens.
 */
export function rerangeOf(obs: Observation, policy: PolicyVersion, p: PositionObs, pool: PoolObs): { code: ReasonCode | null; proposal: RerangeProposal | null } {
  // A position with no liquidity has no range to keep: its tokens are only owed, not at risk of the price.
  if (!hasManageAny(policy) || policy.range.adjust !== 'on_out_of_range' || p.liquidity === 0n) return { code: null, proposal: null }
  // otto/mamoru#213: a bucket at preference 0 is being left (v6's USDC/cbBTC): `reduce` empties it, a re-range would
  // put its money back in (and its exit-only grant has no mint).
  if (policy.buckets.find((b) => b.pools.includes(pool.name as never))?.preference === 0) return { code: pool.tick < p.tickLower || pool.tick >= p.tickUpper ? 'DECIDE_RANGE_EXIT_ONLY' : null, proposal: null }
  // Built only when proposed: a pool without its own manage-any grant must not throw before the trigger says so.
  const proposal = (why: NonNullable<RerangeProposal['why']>): RerangeProposal => ({ kind: 'rerange', grant: anyKey(policy, 'manage-any', pool.name), pool: pool.name, tokenId: p.tokenId, liquidity: p.liquidity, why, tickLower: p.tickLower, tickUpper: p.tickUpper })
  const lazy = policy.range.lazy
  if (lazy) {
    // Lab (#101 experiment 4): past the edge by the buffer, out long enough, and worth its cost; no near-edge trigger.
    const buffer = lazyBufferTicks(lazy, p.tickUpper - p.tickLower)
    const past = pool.tick < p.tickLower - buffer || pool.tick >= p.tickUpper + buffer
    const since = p.outOfRangeSince ?? null
    // Live wait rule: out this long, any distance past the edge is no passing swing.
    const waited = lazy.maxWaitSeconds !== undefined && since !== null && (pool.tick < p.tickLower || pool.tick >= p.tickUpper) && obs.block.timestamp - since >= BigInt(lazy.maxWaitSeconds)
    if (!past && !waited) return { code: pool.tick < p.tickLower || pool.tick >= p.tickUpper ? 'DECIDE_RANGE_WAIT' : null, proposal: null }
    const lastAt = obs.lastRerangeAt ?? null
    if (lastAt !== null && obs.block.timestamp - lastAt < BigInt(policy.range.cooldownSeconds)) return { code: 'DECIDE_RANGE_COOLDOWN', proposal: null }
    if (atWeeklyCap(obs, policy, pool)) return { code: 'DECIDE_RANGE_WEEKLY_CAP', proposal: null }
    const dwell = BigInt(lazy.minDwellSeconds + dwellJitterSeconds(obs.account.address, lazy.minDwellSeconds))
    if (lazy.minDwellSeconds > 0 && (since === null || obs.block.timestamp - since < dwell)) return { code: 'DECIDE_RANGE_COOLDOWN', proposal: null }
    if (lazy.costTest === 'off') return { code: 'DECIDE_RANGE_ADJUST', proposal: proposal('out') }
    const w = rerangeWorth(obs, policy, p, pool, lazy)
    // Live (#172): no estimate is no re-range. The Lab keeps its measured rule (abstain) unless a variant sets the flag.
    if (!w && lazy.requireCostEstimate) return { code: 'DECIDE_RANGE_NO_FEE_HISTORY', proposal: null }
    if (w && !w.worth) return { code: 'DECIDE_RANGE_BELOW_COST', proposal: null }
    return { code: 'DECIDE_RANGE_ADJUST', proposal: proposal('out') }
  }
  const width = p.tickUpper - p.tickLower
  const outside = pool.tick < p.tickLower || pool.tick >= p.tickUpper
  const near = !outside && inEdgeBand(policy, pool, p)
  // Lab geometry: volatility spiking widens a narrow range before the price leaves it.
  const widen = !outside && !near && policy.geometry !== undefined && widenEarly(obs, policy, pool, width)
  if (!outside && !near && !widen) return { code: null, proposal: null }
  const last = obs.lastRerangeAt ?? null
  if (last !== null && obs.block.timestamp - last < BigInt(policy.range.cooldownSeconds)) return { code: 'DECIDE_RANGE_COOLDOWN', proposal: null }
  if (atWeeklyCap(obs, policy, pool)) return { code: 'DECIDE_RANGE_WEEKLY_CAP', proposal: null }
  // otto/mamoru#218: eager pays for itself too; no fee history keeps today's behaviour (re-range).
  const w = rerangeWorth(obs, policy, p, pool, EAGER_COST_TEST)
  if (w && !w.worth) return { code: 'DECIDE_RANGE_BELOW_COST', proposal: null }
  return { code: 'DECIDE_RANGE_ADJUST', proposal: proposal(outside ? 'out' : near ? 'edge' : 'widen') }
}

/** A live session named `grant`: enabled, not expired, uses left (as allocate's). */
function liveSession(obs: Observation, grant: string): boolean {
  return obs.sessions.some((s) => s.grant === grant && s.active && BigInt(s.validUntil) > obs.block.timestamp && (s.usesLeft ?? 1) > 0)
}

/**
 * otto/mamoru#220: merges per pool in 24 h, a guard only. A merge's money goes back into the position that stays
 * (`reusablePosition` takes any in-range admitted one), so a merge is followed by a new NFT only if the keeper leaves
 * its range before the entry. The week this was counted over left 5a7e0031 with two NFTs for 7 days after the 2 Nov loop.
 */
export const MERGES_PER_DAY = 2
const DAY = 86_400n

/**
 * otto/mamoru#220: one position per pool. Where the account holds more than one live position in a pool, all of them
 * in range, the one furthest from the range a new entry would get now is closed (ties: the newer tokenId), one per
 * review, after the re-range cooldown and at most MERGES_PER_DAY times a day per pool (not counted toward the
 * re-range cap). Its money goes back in through the entry, into the position that stays (#171, #220). A position out of range is the re-range rule's,
 * with its wait. Only where the policy can add to a held position (spec 007 `increase`): without it every top-up is a
 * new NFT, and a merge would close one review after review. Pools in `skip` (depegged, frozen by a fall, under a staged
 * exit) are left as they are.
 */
export function mergeOf(obs: Observation, policy: PolicyVersion, policyPools: ReadonlySet<string>, skip?: ReadonlySet<string>): RerangeProposal | null {
  if (!hasManageAny(policy)) return null
  const last = obs.lastRerangeAt ?? null
  if (last !== null && obs.block.timestamp - last < BigInt(policy.range.cooldownSeconds)) return null
  const since = obs.block.timestamp - DAY
  for (const pool of obs.pools) {
    if (!policyPools.has(pool.name) || skip?.has(pool.name) || !hasIncrease(policy, pool.name)) continue
    // A bucket at preference 0 is being left: `reduce` empties it.
    if (policy.buckets.find((b) => b.pools.includes(pool.name as never))?.preference === 0) continue
    const grant = anyKey(policy, 'manage-any', pool.name)
    if (!liveSession(obs, grant)) continue
    // Only positions the policy admitted (spec 007): it refuses to decrease or add to any other, so a merge of one
    // would fail review after review, and one could never take the entry.
    const live = obs.positions.filter((p) => p.pool === pool.name && p.liquidity > 0n && p.admitted === true && isManaged(p, policy, policyPools))
    if (live.length < 2 || live.some((p) => pool.tick < p.tickLower || pool.tick >= p.tickUpper)) continue
    if ((obs.recentReranges ?? []).filter((r) => r.pool === pool.name && r.at > since && r.merge).length >= MERGES_PER_DAY) continue
    const fresh = rangeFor(obs, policy, pool)
    const distance = (p: PositionObs) => Math.abs(p.tickLower - fresh.tickLower) + Math.abs(p.tickUpper - fresh.tickUpper)
    let far = live[0]!
    for (const p of live.slice(1)) if (distance(p) > distance(far) || (distance(p) === distance(far) && p.tokenId > far.tokenId)) far = p
    return { kind: 'rerange', grant, pool: pool.name, tokenId: far.tokenId, liquidity: far.liquidity, why: 'merge', tickLower: far.tickLower, tickUpper: far.tickUpper }
  }
  return null
}

export type BucketValue = { bucket: string; target: bigint; value: bigint; pool: RegistryName | null; vault?: true }

/**
 * Bucket values against their targets. A bucket's value is its managed
 * positions; a vault bucket's, its shares at the vault's rate (otto/mamoru#210);
 * a bucket with no pool and no vault holds the free savings asset. Idle
 * volatile tokens count only in the total.
 */
export function bucketValues(obs: Observation, policy: PolicyVersion, policyPools: ReadonlySet<string>): { total: bigint; buckets: BucketValue[] } {
  const savings = policy.savingsAsset
  const free = obs.balances[savings] ?? 0n
  let total = free + (obs.remote?.value ?? 0n)
  const counted = new Set<string>()
  for (const pool of obs.pools) {
    if (!policyPools.has(pool.name)) continue
    const v = volatileOf(pool, savings)
    if (counted.has(v)) continue
    counted.add(v)
    total += inSavings(pool, v, obs.balances[v] ?? 0n, savings)
  }
  const byPool = new Map<string, bigint>()
  for (const p of obs.positions) {
    const pool = p.pool ? obs.pools.find((x) => x.name === p.pool) : undefined
    if (!pool || !isManaged(p, policy, policyPools)) continue
    const v = positionValue(p, pool, savings)
    total += v
    byPool.set(pool.name, (byPool.get(pool.name) ?? 0n) + v)
  }
  for (const b of policy.buckets) total += vaultValue(obs, b)
  const totalPreference = BigInt(preferenceTotal(policy))
  // otto/mamoru#401: the same targets as allocate's: the remote share above the sleeve's cap is placed here.
  const spill = remoteSpill(obs, policy, total, totalPreference)
  const remotePref = (policy.remoteBuckets ?? []).reduce((s, b) => s + b.preference, 0)
  const buckets = policy.buckets.map((b): BucketValue => {
    const target = localTarget(total, b.preference, totalPreference, remotePref, spill)
    if (b.vaults?.length) return { bucket: b.id, target, value: vaultValue(obs, b), pool: null, vault: true }
    const pool = b.pools[0] ?? null
    const value = pool ? (byPool.get(pool) ?? 0n) : b.id === 'stables' ? free : 0n
    return { bucket: b.id, target, value, pool }
  })
  return { total, buckets }
}

/**
 * Reduce (owner rule 2026-09-26, live grant manage-any): a bucket whose
 * positions sit more than 5 percentage points of total value above its
 * target gives back the excess, as a partial decrease collected to the
 * Safe. The freed savings flow to the under-weight buckets through the
 * normal entries. Below the op cost times the harvest factor it holds.
 */
export function reduceOf(obs: Observation, policy: PolicyVersion, policyPools: ReadonlySet<string>, lab?: { skip?: ReadonlySet<string>; driftBps?: Partial<Record<string, number>>; emptied?: ReadonlySet<string> }, admit: (p: ReduceProposal | VaultRedeemProposal) => boolean = () => true, waits: (p: ReduceProposal) => boolean = () => false): { code: ReasonCode | null; proposal: ReduceProposal | VaultRedeemProposal | null } {
  // `admit` (otto/mamoru#569, spec 016 OBK-G1): false for a candidate waiting out its backoff (and noted as stepped over);
  // the next vault, position or bucket over its band is looked at instead. `waits` asks the same without noting it.
  if (!hasManageAny(policy)) return { code: null, proposal: null }
  // otto/mamoru#352: a vault of the policy that could not be read leaves the bucket weights unknown: nothing is reduced
  // on them. An unread vault no bucket names is outside the weights (it holds only cap room, capRoomOf).
  const named = new Set(policy.buckets.flatMap((b) => b.vaults ?? []))
  if (obs.vaultsUnread?.some((v) => named.has(v))) return { code: null, proposal: null }
  const { total, buckets } = bucketValues(obs, policy, policyPools)
  if (total === 0n) return { code: null, proposal: null }
  // A vault bucket that cannot give back now (no liquidity, or below the op cost) says so, but never holds the other
  // buckets' reduce back (the v7 USDC/USDT migration among them): its code is returned only when nothing else acts.
  let vaultCode: ReasonCode | null = null
  // otto/mamoru#210 (review of #174): a held `exitOptIn` bucket (v7's USDC/USDT, not opted in) counts toward the vault
  // bucket's share, as in allocate, so the Stable share is one share whichever form it is in.
  const held = obs.exitOptIn === true ? 0n : buckets.filter((b) => policy.buckets.some((x) => x.id === b.bucket && x.preference === 0 && x.exitOptIn)).reduce((s, b) => s + b.value, 0n)
  let credited = false
  for (const b of buckets) {
    if (b.vault) {
      const drift = BigInt(lab?.driftBps?.[b.bucket] ?? DRIFT_BPS)
      const credit = credited ? 0n : held
      credited = true
      const stable = b.value + credit
      if (stable * 10_000n <= b.target * 10_000n + total * drift) continue
      const over = stable - b.target
      const r = vaultRedeemOf(obs, policy, b.bucket, over < b.value ? over : b.value, admit)
      if (r.proposal) return r
      vaultCode ??= r.code
      continue
    }
    // Lab (#101 round 3): a depegged pool is left alone; a bucket under a staged exit is reduced at its own band.
    if (b.pool && lab?.skip?.has(b.pool)) continue
    const drift = BigInt(lab?.driftBps?.[b.bucket] ?? DRIFT_BPS)
    // otto/mamoru#210: a bucket being left by opt-in (`exitOptIn`, preference 0: v7's USDC/USDT) is held until the account
    // opts in (`obs.exitOptIn`), then emptied whatever its size: under the drift band its last few percent would stay in
    // a pool no policy enters any more. Any other bucket at 0 (v6's USDC/cbBTC) is reduced as before, at the drift band.
    const def = policy.buckets.find((x) => x.id === b.bucket)
    const optIn = def?.preference === 0 && def.exitOptIn === true
    if (optIn && obs.exitOptIn !== true) continue
    // otto/mamoru#552: a bucket the exposure setting empties (`lab.emptied`) leaves the same way: whatever its size, and
    // its dust never holds the other buckets back.
    const leaving = optIn || lab?.emptied?.has(b.bucket) === true
    if (!b.pool || (leaving ? b.value === 0n : b.value * 10_000n <= b.target * 10_000n + total * drift)) continue
    const pool = obs.pools.find((x) => x.name === b.pool)
    const inPool = obs.positions.filter((x) => x.pool === b.pool && x.liquidity > 0n && isManaged(x, policy, policyPools))
    if (!pool || inPool.length === 0) continue
    const excess = b.value - b.target
    if (excess * 10_000n <= opCostInSavings(obs, policy.savingsAsset) * BigInt(policy.harvest.costFactorBps)) {
      // Dust left in a pool being left is not worth its op, and must not hold the other buckets back (review of #153).
      if (leaving) continue
      return { code: 'DECIDE_HARVEST_BELOW_COST', proposal: null }
    }
    // A bucket being left takes its largest position out first: dust in front of it would otherwise be all this ever
    // looked at, and the bucket would never empty (two positions in a pool are not merged once its weight is 0). The
    // sort is stable, so the first of equal positions goes first, as before.
    const order = leaving ? [...inPool].sort((x, y) => { const vx = positionValue(x, pool, policy.savingsAsset); const vy = positionValue(y, pool, policy.savingsAsset); return vx === vy ? 0 : vy > vx ? 1 : -1 }) : inPool
    // otto/mamoru#569 (spec 016 OBK-G1): a reduce waiting out its backoff gives way to the next position, then the next
    // bucket. Only a reduce that would be proposed is asked about (never one below the floor or of no liquidity).
    // A waiting position is as if absent: the first one that does not wait is the one the rule looks at, as before
    // (a cut of nothing from it leaves this bucket, as it did).
    for (const p of order) {
      const pv = positionValue(p, pool, policy.savingsAsset)
      const liquidity = pv === 0n ? 0n : (p.liquidity * (excess < pv ? excess : pv)) / pv
      const cut: ReduceProposal = { kind: 'reduce', grant: anyKey(policy, 'manage-any', pool.name), pool: pool.name, tokenId: p.tokenId, liquidity }
      if (liquidity === 0n) {
        if (waits(cut)) continue
        break
      }
      if (admit(cut)) return { code: 'STRATEGY_PREFERENCE_DEVIATION', proposal: cut }
    }
  }
  return { code: vaultCode, proposal: null }
}

/**
 * otto/mamoru#210: `excess` (raw savings units) of a vault bucket back to the account, from its last vault first so
 * the first one keeps the bucket. One vault per op, never more than that vault can pay now (`maxWithdraw`): what it
 * cannot pay waits for a later review (DECIDE_WAIT_VAULT_LIQUIDITY), so an exit is never left half built. Below the
 * op cost times the harvest factor it holds, like a reduce. The redeem amount is in shares: the excess at the vault's
 * own rate, or every share when the excess is the whole holding.
 */
export function vaultRedeemOf(obs: Observation, policy: PolicyVersion, bucket: string, excess: bigint, admit: (p: VaultRedeemProposal) => boolean = () => true): { code: ReasonCode | null; proposal: VaultRedeemProposal | null } {
  const b = policy.buckets.find((x) => x.id === bucket)
  if (!b) return { code: null, proposal: null }
  const floor = opCostInSavings(obs, policy.savingsAsset) * BigInt(policy.harvest.costFactorBps)
  if (excess * 10_000n <= floor) return { code: 'DECIDE_HARVEST_BELOW_COST', proposal: null }
  let short = false
  for (const v of bucketVaults(obs, b).reverse()) {
    if (v.shares === 0n || v.assets === 0n) continue
    const want = excess < v.assets ? excess : v.assets
    const assets = want < v.maxWithdraw ? want : v.maxWithdraw
    if (assets < want) short = true
    if (assets * 10_000n <= floor) continue
    // Never more shares than the vault redeems now (maxRedeem rounds the way the vault will): asked for more, the engine
    // would refuse it at prepare on every review and the available liquidity would never come out (review of #153).
    const sized = assets === v.assets ? v.shares : (v.shares * assets) / v.assets
    // A vault short of liquidity is asked for 99 % of what it redeems, not its edge: a borrow before inclusion would revert it.
    const cap = v.maxRedeem >= v.shares ? v.shares : (v.maxRedeem * 9_900n) / 10_000n
    const shares = sized < cap ? sized : cap
    if (shares === 0n) continue
    const redeem: VaultRedeemProposal = { kind: 'vault_redeem', grant: grantKeyFor(policy, 'vault-supply', v.name) as `vault-supply:${string}`, bucket, pool: v.name, vault: v.name, shares, assets }
    // otto/mamoru#569 (spec 016 OBK-G1): a vault whose redeem waits out its backoff leaves the next vault to pay.
    if (!admit(redeem)) continue
    return { code: 'STRATEGY_PREFERENCE_DEVIATION', proposal: redeem }
  }
  return { code: short ? 'DECIDE_WAIT_VAULT_LIQUIDITY' : null, proposal: null }
}

/**
 * After a re-range the freed tokens are one-sided. With the volatile side
 * well above half the bucket target and too little of the savings asset,
 * convert the volatile excess back first (grant convert-any), so the entry
 * can mint a centred range with both tokens.
 */
export function ratioConvertOf(obs: Observation, policy: PolicyVersion, preference: number, pool: PoolObs, free: bigint): EnterSwapProposal | null {
  if (!hasManageAny(policy)) return null
  const savings = policy.savingsAsset
  const volatile = volatileOf(pool, savings)
  const held = obs.balances[volatile] ?? 0n
  const value = inSavings(pool, volatile, held, savings)
  const capital = free + value
  if (capital === 0n || value === 0n) return null
  const totalPreference = preferenceTotal(policy)
  const half = (capital * BigInt(preference)) / BigInt(totalPreference) / 2n
  if (value * 2n <= half * 3n || free >= half) return null
  const amountIn = (held * (value - half)) / value
  if (amountIn === 0n) return null
  return { kind: 'enter_swap', grant: convertKey(policy, pool.name), pool: pool.name, tokenIn: volatile, tokenOut: savings, fee: pool.fee, amountIn }
}

/**
 * After a reduce, the freed volatile side sits idle in the Safe. When its
 * bucket is not under-weight (positions within 5 points of the target), the
 * idle volatile goes back to the savings asset (grant convert-any), so the
 * freed value flows to the under-weight buckets through the normal entries.
 * Below the op cost times the harvest factor it stays. `keep` names the pools
 * whose idle volatile the allocation can mint now: there it waits for that
 * mint. Idle volatile the allocation cannot pair is still converted.
 */
export function idleConvertOf(obs: Observation, policy: PolicyVersion, policyPools: ReadonlySet<string>, keep?: ReadonlySet<string>): EnterSwapProposal | null {
  if (!hasManageAny(policy)) return null
  const savings = policy.savingsAsset
  const { total, buckets } = bucketValues(obs, policy, policyPools)
  const floor = opCostInSavings(obs, savings) * BigInt(policy.harvest.costFactorBps)
  for (const b of buckets) {
    if (!b.pool || b.value * 10_000n + total * BigInt(DRIFT_BPS) < b.target * 10_000n) continue
    // Bought for a top-up and about to be minted: selling it back would undo the entry.
    if (keep?.has(b.pool)) continue
    // otto/mamoru#348 (review of #247): an exit-only V4 pool is not eligible now and V4 refuses a swap there; its idle
    // token is sold through a bucket whose pool is eligible, or waits.
    if (policy.buckets.find((x) => x.id === b.bucket)?.exitOnly) continue
    // otto/mamoru#213: a bucket being left (preference 0) sells its idle token even once its last position is gone.
    const leaving = policy.buckets.find((x) => x.id === b.bucket)?.preference === 0
    if (!leaving && !obs.positions.some((p) => p.pool === b.pool && p.liquidity > 0n && isManaged(p, policy, policyPools))) continue
    const pool = obs.pools.find((x) => x.name === b.pool)
    if (!pool) continue
    const volatile = volatileOf(pool, savings)
    const held = obs.balances[volatile] ?? 0n
    if (held === 0n || inSavings(pool, volatile, held, savings) * 10_000n <= floor) continue
    return { kind: 'enter_swap', grant: convertKey(policy, pool.name), pool: pool.name, tokenIn: volatile, tokenOut: savings, fee: pool.fee, amountIn: held }
  }
  return null
}
