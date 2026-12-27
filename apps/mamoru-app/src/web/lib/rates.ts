import { HOLD_SAMPLE, type ApyView, type FundingView, type WorkedView } from '@mamoru/domain'
import { POLICIES, type BucketId } from '@mamoru/policy'
import { registries } from '@mamoru/registry'
import { cbbtcToUsdc, DUST_USDC, MIN_ENTRY_USDC, type Split } from './money.ts'
import { isMultichainTarget, poolTargets } from './policies.ts'
import { isVault, poolName, poolTokens, vaultName } from './positions.ts'

// otto/mamoru#193: the dashboard's rates, per position and for the account, from data the app already has:
// each position's USDC value (funding view) and each plan pool's own rates (apyView.byPool). Nothing here
// guesses: a rate without a source is null and the screen says n/a with the reason.

type Position = FundingView['positions'][number]

export type Bucket = 'Stable' | 'Balanced' | 'Growth'

// 'exit-only' (#348): a V4 pool held but not eligible now; never a plan's bucket, sorted with Balanced.
const BUCKET_LABEL: Record<BucketId, Bucket> = { stables: 'Stable', 'stables-lp': 'Stable', 'btc-usdc': 'Balanced', risk: 'Growth', 'exit-only': 'Balanced' }
const STABLES = new Set(['USDC', 'USDT', 'EURC', 'DAI'])

/** The bucket a pool belongs to in Mamoru's plans; a pool no plan names is sorted by its tokens. */
export function bucketOf(pool: string | undefined, amounts?: Position['amounts'], policyId?: string, chainId?: number): Bucket {
  const name = poolName(pool, chainId)
  // otto/mamoru#201: in the mix with Monad (v6), WETH/USDC is the Balance bucket and Growth lives on Monad.
  if (isMultichainTarget(policyId)) {
    const [a, b] = poolTokens(pool, amounts)
    if (STABLES.has(a) && STABLES.has(b)) return 'Stable'
    return a === 'WMON' || b === 'WMON' ? 'Growth' : 'Balanced'
  }
  if (name) {
    for (const p of Object.values(POLICIES)) {
      const b = p.buckets.find((x) => x.pools.includes(name as never))
      if (b) return BUCKET_LABEL[b.id]
    }
  }
  const [a, b] = poolTokens(pool, amounts)
  if (STABLES.has(a) && STABLES.has(b)) return 'Stable'
  return a === 'cbBTC' || b === 'cbBTC' ? 'Balanced' : 'Growth'
}

export type PositionRate = {
  tokenId: string
  pool: string
  bucket: Bucket
  inRange: boolean
  /** USDC base units; null when a leg cannot be priced (see `unpriced`). */
  valueUsdc: bigint | null
  /** Tokens of this position with no USDC price in the view; empty when the value is known. */
  unpriced: string[]
  /** Share of working capital, a token held on purpose included, 0..100; null when any position cannot be valued (a share of a partial total would be wrong). */
  sharePct: number | null
  /** otto/mamoru#216: share of the whole account (`totalUsdc`), 0..100; null without a total or a value. */
  accountPct: number | null
  /** otto/mamoru#216: the target of this position's bucket in the account's policy, 0..100; null when unknown. */
  targetPct: number | null
  /** Today's rate: 0 while out of range (it earns nothing), null when its pool has no rate today. */
  currentPct: number | null
  /** The pool's 30-day mean; null when the pool has no history. */
  monthlyPct: number | null
}

/**
 * A position's value in USDC base units from what the view carries: the operator's `valueUsdc`, else each leg's
 * own value, USDC at face, cbBTC at the observed pool price. A leg that none of those prices (USDT or WETH in a view
 * without values, or cbBTC with no price observed) leaves the value unknown, never counted as 0.
 */
export function valueOf(p: Position, price: bigint | null): { value: bigint | null; unpriced: string[] } {
  if (p.valueUsdc !== undefined) return { value: BigInt(p.valueUsdc), unpriced: [] }
  let sum = 0n
  const unpriced: string[] = []
  const leg = (token: string, amount: string | null, valueUsdc?: string) => {
    if (amount === '0') return
    if (valueUsdc !== undefined) sum += BigInt(valueUsdc)
    else if (token === 'USDC' && amount !== null) sum += BigInt(amount)
    else if (token === 'cbBTC' && amount !== null && price !== null) sum += cbbtcToUsdc(BigInt(amount), price)
    else unpriced.push(token)
  }
  if (p.amounts?.length) for (const a of p.amounts) leg(a.token, a.amount, a.valueUsdc)
  // An older view without `amounts` only carries the USDC and cbBTC legs: any other token's amount is unknown.
  else for (const t of poolTokens(p.pool)) leg(t, t === 'USDC' ? p.amountUsdc : t === 'cbBTC' ? p.amountCbbtc : null)
  return { value: unpriced.length ? null : sum, unpriced }
}

export function positionRates(f: FundingView, apy: ApyView | undefined, price: bigint | null = null, totalUsdc: bigint | null = null): PositionRate[] {
  const policyId = f.approval?.policyId
  const targets = poolTargets(policyId)
  const valued = f.positions.map((p) => valueOf(p, price))
  const values = valued.map((v) => v.value)
  const known = values.every((v) => v !== null)
  // otto/mamoru#618: a token held on purpose is a row of the same list, so the shares count it.
  const held = (f.idle ?? []).reduce((a, t) => a + (t.held ? BigInt(t.valueUsdc) : 0n), 0n)
  const total = known ? values.reduce<bigint>((a, v) => a + v!, held) : 0n
  return f.positions.map((p, i) => {
    const chainId = (p as { chainId?: number }).chainId
    // otto/mamoru#210: a vault row is rated under its own registry name.
    const name = p.vault?.name ?? poolName(p.pool, chainId)
    const src = name ? apy?.byPool?.find((b) => b.pool === name) : undefined
    const value = values[i]!
    return {
      tokenId: p.tokenId,
      pool: p.pool,
      bucket: p.vault ? 'Stable' : bucketOf(p.pool, p.amounts, policyId, chainId),
      inRange: p.inRange,
      valueUsdc: value,
      unpriced: valued[i]!.unpriced,
      sharePct: known && total > 0n ? Number((value! * 10_000n) / total) / 100 : null,
      accountPct: value !== null && totalUsdc !== null && totalUsdc > 0n ? Number((value * 10_000n) / totalUsdc) / 100 : null,
      targetPct: name ? (targets.get(name) ?? null) : null,
      currentPct: !p.inRange ? 0 : src?.currentPct ?? null,
      monthlyPct: src?.monthlyPct ?? null,
    }
  })
}

/** Why a rate is n/a; null when there is a figure. */
// 'no-read' (otto/mamoru#208): the live balance read failed, so there is nothing to rate.
export type RateGap = 'loading' | 'no-read' | 'no-positions' | 'no-data' | 'no-value'

/** `baseOnly` (otto/mamoru#343): a worked-capital figure that leaves out money working on another chain, which has no samples yet. */
export type AccountRate = { pct: number | null; gap: RateGap | null; covered: number; of: number; baseOnly?: boolean; /** otto/mamoru#363: pools that worked but have no rate, left out of `pct` (value-weighted over the rest); empty when every pool has one. */ unrated?: string[]; /** Whole percent of the window's capital (by value x time) that `unrated` pools carried, 1..99. */ unratedPct?: number }

/** Chain of a registry pool name ("pool:WMON/USDC/3000" -> "Monad"); null for a vault or an unknown name. */
function chainOfPool(name: string): string | null {
  return registries.find((r) => r.entries.some((e) => e.name === name))?.chain ?? null
}
const chainTitle = (c: string) => c.charAt(0).toUpperCase() + c.slice(1)

/**
 * otto/mamoru#363: short labels for the pools left out of a rate. "pool:WMON/USDC/3000" -> "WMON/USDC"; the fee tier
 * is added only when two pools of the list share a pair ("WETH/USDC 0.05%" and "WETH/USDC 0.3%"), the chain only when
 * the same pair is also a registry pool on another chain. Duplicates collapse.
 */
export function unratedLabels(pools: string[]): string[] {
  const parts = [...new Set(pools)].map((name) => {
    const m = /^pool:(.+)\/(\d+)$/.exec(name)
    return { name, pair: m ? m[1]! : name.replace(/^vault:/, ''), fee: m ? Number(m[2]) : null }
  })
  const pairCount = new Map<string, number>()
  for (const x of parts) pairCount.set(x.pair, (pairCount.get(x.pair) ?? 0) + 1)
  const chains = (pair: string) => new Set(registries.flatMap((r) => (r.entries.some((e) => e.name.startsWith(`pool:${pair}/`)) ? [r.chain] : [])))
  const labels = parts.map((x) => {
    let l = x.pair
    if (x.fee !== null && (pairCount.get(x.pair) ?? 0) > 1) l += ` ${x.fee / 10_000}%`
    const cs = chains(x.pair)
    const own = chainOfPool(x.name)
    if (own && cs.size > 1) l += ` on ${chainTitle(own)}`
    return l
  })
  return [...new Set(labels)]
}

function weighted(rows: PositionRate[], pick: (r: PositionRate) => number | null): { pct: number | null; covered: number } {
  let sum = 0
  let w = 0
  let covered = 0
  for (const r of rows) {
    const v = pick(r)
    if (v === null || r.valueUsdc === null || r.valueUsdc <= 0n) continue
    const wi = Number(r.valueUsdc)
    sum += v * wi
    w += wi
    covered++
  }
  return { pct: w > 0 ? Math.round((sum / w) * 100) / 100 : null, covered }
}

/**
 * Current rate: the whole balance's rate now, as an APY (otto/mamoru#198, Rowan 23 Oct). An estimate from the
 * present state, not the account's history: each position earning now (in range) at its pool's rate today,
 * weighted by its USDC value, over the whole balance; paused positions and idle money count at 0%, since that is
 * what they earn. A position earning now whose pool has no rate today leaves the figure unknown (n/a), never
 * dropped from the base. Replaces the 20 Oct reading (in-range positions only), which showed a rate that could
 * cover a tenth of the money as if it were the account's.
 */
export function currentRate(rows: PositionRate[], apy: ApyView | undefined, idle: Pick<Split, 'idle' | 'idleTokens'> | null = null): AccountRate {
  if (!apy) return { pct: null, gap: 'loading', covered: 0, of: 0 }
  if (rows.length === 0) return { pct: null, gap: 'no-positions', covered: 0, of: 0 }
  const earning = rows.filter((r) => r.inRange)
  // Every position and every idle token is in the denominator now: one that cannot be valued makes the rate n/a.
  if (rows.some((r) => r.valueUsdc === null) || idle?.idleTokens.some((t) => t.unpriced)) return { pct: null, gap: 'no-value', covered: 0, of: earning.length }
  // #112 review: a position earning at an unknown rate makes the whole balance's rate unknown too.
  const covered = earning.filter((r) => r.currentPct !== null).length
  if (covered < earning.length) return { pct: null, gap: 'no-data', covered, of: earning.length }
  let earned = 0
  let base = Number(idle?.idle ?? 0n)
  for (const r of rows) {
    const v = Number(r.valueUsdc!)
    base += v
    if (r.inRange) earned += r.currentPct! * v
  }
  if (base <= 0) return { pct: null, gap: 'no-value', covered, of: earning.length }
  return { pct: Math.round((earned / base) * 100) / 100, gap: null, covered, of: earning.length }
}

/**
 * Monthly rate: each position's pool 30-day mean weighted by its USDC value, paused ones included (they hold
 * capital for the month). Before any position is open, the plan pools' mean the API already blends by bucket.
 */
export function monthlyRate(rows: PositionRate[], apy: ApyView | undefined): AccountRate & { plan: boolean } {
  if (!apy) return { pct: null, gap: 'loading', covered: 0, of: 0, plan: false }
  if (rows.length === 0) return { pct: apy.monthlyPct, gap: apy.monthlyPct === null ? 'no-data' : null, covered: 0, of: 0, plan: true }
  // Every position counts for the month, paused ones too: any unvalued one makes the rate n/a.
  if (rows.some((r) => r.valueUsdc === null)) return { pct: null, gap: 'no-value', covered: 0, of: rows.length, plan: false }
  const { pct, covered } = weighted(rows, (r) => r.monthlyPct)
  return { pct, gap: pct === null ? 'no-data' : null, covered, of: rows.length, plan: false }
}

export const DAY_S = 86_400
export const MONTH_S = 30 * DAY_S

/**
 * Rowan, 2 Nov: an account rate counts only the money that works, so idle money is left out. It is each pool's rate
 * (`pick`: the pool's 24 h fee APR, or its 30-day mean), weighted by the capital that worked in that pool during
 * the window and by how long it worked. Capital that worked earlier at another rate still counts. Those weights
 * are measured at each snapshot (`worked`, otto/mamoru#343: LP positions in range and vaults, a vault under its
 * `vault:*` name, which is also its key in `apy.byPool`). Money working on another chain has samples only when that
 * chain's operator runs the snapshot loop (`otherMeasured`, the window has samples of the owner's Monad sleeve, phase B):
 * without them the figure covers Base and says so (`baseOnly`), it never invents capital.
 * With nothing measured for the window, the positions open now stand in, every chain. If a pool that worked has no
 * rate, the figure leaves it out and names it (`unrated`, otto/mamoru#363): n/a only when none of them has a rate.
 * The fallback for an empty measured window is deliberate (otto/mamoru#343, review r3): a new position is sampled
 * within one cron tick, and n/a in that gap is what product asked to avoid.
 * otto/mamoru#618 (spec 020 HB-20): a token held on purpose is capital in place that earns nothing, so it counts at 0 %.
 */
export function workedRate(f: FundingView, worked: WorkedView['day'] | null | undefined, apy: ApyView | undefined, pick: 'currentPct' | 'monthlyPct', windowS: number, price: bigint | null = null, otherChain = false, otherMeasured = false): AccountRate {
  // Nothing but a token held on purpose: its rate is 0 % whatever the pools and the vaults pay.
  const onlyHeld = worked?.length ? worked.every((w) => w.pool.startsWith(HOLD_SAMPLE)) : f.positions.length === 0 && !!f.idle?.some((t) => t.held && BigInt(t.valueUsdc) > 0n)
  if (!apy && !onlyHeld) return { pct: null, gap: 'loading', covered: 0, of: 0 }
  const weights = new Map<string, number>()
  const add = (pool: string, w: number) => weights.set(pool, (weights.get(pool) ?? 0) + w)
  const fromLedger = !!worked?.length
  for (const w of worked ?? []) add(w.pool, w.usdSeconds)
  // `otherChain`: the owner has a sleeve off Base, so money that worked there earlier in the window and closed is absent from the samples too.
  let baseOnly = fromLedger && otherChain
  for (const p of f.positions) {
    if (fromLedger) {
      const chainId = (p as { chainId?: number }).chainId
      if (chainId !== undefined && chainId !== 8453 && (valueOf(p, price).value ?? 0n) > 0n) baseOnly = true
      continue
    }
    // Only money working now stands in: a position out of range, emptied or worth nothing earns nothing.
    if (!p.vault && (!p.inRange || BigInt(p.liquidity || '0') <= 0n)) continue
    const name = p.vault?.name ?? poolName(p.pool)
    const { value } = valueOf(p, price)
    if (value === null || !name) return { pct: null, gap: 'no-value', covered: 0, of: 0 }
    if (value > 0n) add(name, Number(value) * windowS)
  }
  if (!fromLedger) for (const t of f.idle ?? []) if (t.held && BigInt(t.valueUsdc) > 0n) add(`${HOLD_SAMPLE}${t.token}`, Number(t.valueUsdc) * windowS)
  if (otherMeasured) baseOnly = false
  const of = weights.size
  if (of === 0) return { pct: null, gap: 'no-positions', covered: 0, of: 0 }
  let sum = 0
  let w = 0
  let covered = 0
  const unrated: string[] = []
  let wOut = 0
  for (const [pool, wi] of weights) {
    const rate = pool.startsWith(HOLD_SAMPLE) ? 0 : (apy?.byPool?.find((b) => b.pool === pool)?.[pick] ?? null)
    if (rate === null) {
      unrated.push(pool)
      wOut += wi
      continue
    }
    sum += rate * wi
    w += wi
    covered++
  }
  // otto/mamoru#363: n/a only when no pool that worked has a rate; otherwise the figure covers the rated ones and names the rest.
  if (covered === 0 || w <= 0) return { pct: null, gap: 'no-data', covered, of }
  return { pct: Math.round((sum / w) * 100) / 100, gap: null, covered, of, ...(unrated.length ? { unrated, unratedPct: Math.min(99, Math.max(1, Math.round((wOut / (w + wOut)) * 100))) } : {}), ...(baseOnly ? { baseOnly } : {}) }
}

/** The data source named in an ApyView source line ("Plan pools, 30-day mean · DefiLlama" -> "DefiLlama"). */
export function sourceName(line: string | undefined): string | null {
  if (!line) return null
  const i = line.lastIndexOf('·')
  return i >= 0 ? line.slice(i + 1).trim() : null
}

/** What the idle line says after the amount. */
export function idleReason(f: FundingView, s: Split): string {
  // A listed token (unpriced cbBTC, say) is idle even when its USDC value is unknown.
  if (s.idle < DUST_USDC && s.idleTokens.length === 0) return 'nothing idle'
  // otto/mamoru#238: a read from chain knows nothing of the engine.
  if (f.source === 'chain') return 'engine status not known'
  if (!f.active) return f.positions.length > 0 ? 'Mamoru is stopped' : 'Mamoru is not running yet'
  // otto/mamoru#194: under the smallest entry, what is outside is swap and mint rounding, not money on its way.
  if (s.idle < MIN_ENTRY_USDC && !s.idleTokens.some((t) => t.unpriced)) return 'left over, under the 0.10 USDC minimum'
  // otto/mamoru#472: a vault deposit in flight is where the idle USDC is going.
  if (f.progress?.step === 'opening' && isVault(f.progress.pool)) return `going into the ${vaultName(f.progress.pool)}`
  if (f.engine?.placing || f.progress) return 'being placed'
  return 'waiting to be placed'
}
