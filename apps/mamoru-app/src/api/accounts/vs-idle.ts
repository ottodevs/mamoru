// otto/mamoru#380: the Portfolio's "vs idle USDC": what the owner has now against leaving the net deposited USDC
// untouched, and where the difference comes from. Pure D1 reads (value-series, income ledger, flows); never the operator.
//
//   Total value = total value read - Mamoru fee owed                (what a withdrawal now would pay out, otto/mamoru#481)
//   net = Total value - net deposited
//   net = yield + price move - costs - Mamoru fee                   (rows add up to net by construction)
//
// - total value read: every chain of the owner, bucket + rewards + uncollected fees (value-series.ts). A withdrawal
//   collects the positions' uncollected fees, so the owner receives them: they are in Total value (coordinator, 1 Dec,
//   on the spec's "what you'd receive withdrawing now, net of the Mamoru fee owed").
// - yield: collected fees plus vault share growth (earned.ts, without the uncollected fees it adds), plus the uncollected
//   fees of that day's close: they are in Total value, so the row that explains them is yield, not the price move.
//   `pendingUsd` still says how much of it is uncollected. The Mamoru fee is on realized income only (below).
// - Mamoru fee: MAMORU_FEE_BPS of the income realized from MAMORU_FEE_FROM on, never earlier. This is the one place the
//   figure is made. A fee already paid left the Safe in a withdrawal, which the flows count as out (flows.ts), so the
//   whole fee owed is subtracted here once. The operator-side fee rule (otto/mamoru#433) replaces `mamoruFeeUsdc` here, nothing else reads it.
// - APR, 30-day average: the owner's real net APR, not the pool rate: realized income of the last 30 days, net of the
//   fee, over the capital that worked in that window times its time (worked.ts, in range only), annualised. Null for the
//   first 30 days of the account ('first-30-days': the app shows the Mamoru average then) and while nothing worked.
// - price move: the residual that makes the rows exact (what the volatile side of the pools did to the value).
// - costs: the gas the user's Safe paid (a userOp with no paymaster; relayer-sponsored owner transactions are not a user
//   cost and are not counted), in USDC as the operator priced it per op (receipts `gasUsdc`, summed over the owner's
//   chains), plus the realized slippage of the engine's swaps (otto/mamoru#441: receipts `slippageUsdc`, the quoted
//   output less what the receipt paid, priced by the operator when it read the receipt; signed, so a swap that paid
//   more than quoted lowers it). A day with gas not priced yet makes 'costs' partial (named in `notCounted`), never a
//   zero. Slippage is never "not priced yet" (it is priced as it is read); a day or an op read before it existed has
//   none (NULL) and counts 0, without making costs partial: those swaps' slippage stays in the price move, as before.
//   Costs are inside the value already; the price move row is the residual, so it gives the costs back (value change =
//   price move - costs).
// - net deposited is the baseline; when it is not complete (value before the first known flow, or no flow) the rows and
//   the series are null/empty, never a figure against a wrong baseline. `series` is net by day, ending on `net`.
// - otto/mamoru#468: each series point also carries the rows up to that day's end (yield, costs, fee; price move is the
//   residual), so a period (1W, 1M) is the difference of two points and its rows add up to its net exactly. The last
//   point's rows are `breakdown`'s. `valueUsd` is Total value as the Portfolio shows it: the value read (uncollected
//   fees in) less the Mamoru fee owed, so with a complete baseline it is `deposited + net`. `apr24h` is APR · last 24 h, the same
//   definition as the 30-day one over the last day of income (realized only) and of worked capital.
import type { Db } from '../env.ts'
import type { BenchmarkView } from './benchmarks.ts'
import { loadEarned } from '../earned.ts'
import { loadVaultSavingsUsd } from '../savings-ledger.ts'
import { sleevesOfUser } from './store.ts'
import { loadWorked } from './worked.ts'
import { COVERAGE_MIN, coverage, sampledIntervals, sampledShare, type Interval } from './sampled.ts'
import { loadPoolEarnings, type PoolEarning } from './pool-earnings.ts'
import { loadValueSeriesDetail, type Flow, type NetDeposited, type WaitReason } from './value-series.ts'

/** Mamoru's yield fee, 10 %. Mirrors the operator's rule (apps/mamoru-operator/src/yield-fee.ts); read here, never charged here. */
export const MAMORU_FEE_BPS = 1_000n
/** Income realized from here on (UTC, unix s) owes the fee. Nothing before 5 Nov is charged. */
export const MAMORU_FEE_FROM = Math.floor(Date.parse('2026-11-05T00:00:00.000Z') / 1000)

type IncomeRow = { t_s: number; usd: number; source?: string; from_s?: number | null; chain_id?: number; event_id?: string }

/** The fee owed on income realized up to `until` (unix s, exclusive): the seam for the operator-side change (#433). */
export function mamoruFeeUsdc(income: readonly IncomeRow[], until: number): bigint {
  let base = 0n
  // History rows (source 'backfill': a day's collected fees known only as a total, a vault's first-sample yield) are income
  // from before it was observed, not income realized from 5 Nov: only events of the operator's own record enter the base.
  for (const r of income) if (r.t_s >= MAMORU_FEE_FROM && r.t_s < until && r.source !== 'backfill' && !r.event_id?.startsWith('backfill:') && !r.event_id?.startsWith('vault-backfill:')) base += BigInt(Math.round(r.usd))
  return (base * MAMORU_FEE_BPS) / 10_000n
}

export type NotCounted = 'flows' | 'fees' | 'vault-yield' | 'history' | 'costs' | 'value'
/** `pct` null: `first-30-days` (the account is younger than the window) or `not-measured` (no worked capital or no read yet). */
/**
 * otto/mamoru#413: harvested yield kept in the Stable vault as a separate savings layer. It is already inside total value
 * and inside `feesUsd` (it is earned), so no row changes; `savingsUsd` is only what the Working capital Stable row shows
 * next to the bucket amount: the vault part of the operator's savings books (account_savings_daily, otto/mamoru#481,
 * savings-ledger.ts loadVaultSavingsUsd). Savings never count toward a share or mix.
 */

export type AprView = { pct: number | null; reason: 'first-30-days' | 'not-measured' | null }
export type VsIdleView = {
  asOf: string | null
  /** otto/mamoru#682: the block on Base that the value is of: the page tells by it whether a withdrawal is in it. Absent with no day read there. */
  block?: number
  /** Total value now, USDC (2 decimals). Null before the first read. */
  totalUsd: number | null
  netDeposited: NetDeposited
  /** The first day with a value. */
  since: string | null
  /** Rows in USDC (2 decimals), signed: yield (collected, vault growth and uncollected fees) +, price move ±, costs -, Mamoru fee -. Price move and net are null while the baseline is not complete. */
  /** otto/mamoru#633: the net is missing only because the operator's cover has not caught up with the last read; ask again shortly (a reason, not a text): 'cover-behind' asks again in 20 s, 'movement' (a deposit or withdrawal inside the read's span) clears with the next pull. */
  wait?: WaitReason
  breakdown: { feesUsd: number; priceMoveUsd: number | null; costsUsd: number; mamoruFeeUsd: number; netUsd: number | null } | null
  /** Uncollected fees inside the total value, shown apart from `breakdown`. */
  pendingUsd: number
  /** Per pool or vault: what it earned the owner (net) and its APR 30d, for the Working capital table. */
  pools: PoolEarning[]
  /** Savings inside the owner's vaults, from the operator's savings books (0 without a vouched, recent row). */
  savingsUsd: number
  /** APR · 30-day avg, net of the fee (see the header). */
  apr: AprView
  /** APR · last 24 h, net of the fee: realized income of the last day over the capital that worked in it (otto/mamoru#468). */
  apr24h: AprView
  /** Total value: the value read, uncollected fees in, less the Mamoru fee owed (otto/mamoru#481). Null while the fee is unknown. */
  valueUsd: number | null
  status: 'complete' | 'partial'
  notCounted: NotCounted[]
  /**
   * Net at the end of each UTC day; its last point is `breakdown.netUsd`. Empty while the baseline is not complete.
   * `yieldUsd`, `costsUsd` (≤ 0) and `feeUsd` (≤ 0) are the rows up to that day; the price move is the residual.
   */
  series: SeriesPoint[]
  /**
   * otto/mamoru#481: Total value by day as the Portfolio shows it (uncollected fees in, less the Mamoru fee
   * owed up to it), so its last point is `valueUsd`. It needs no baseline: the chart the top row draws while net
   * deposited is not vouched yet. Gross closes (value-series) when the fee is unknown, as Total value then is.
   */
  values: { day: string; usd: number }[]
  /**
   * otto/mamoru#519, only while the /ops flag vs_benchmarks covers the account (routes.ts): the other benchmarks the
   * pill can select, each on the days of `series` (accounts/benchmarks.ts). Absent: the pill is vs. idle USDC alone.
   */
  benchmarks?: BenchmarkView[]
  /** otto/mamoru#519: why vs. mix is not among `benchmarks` (recorded provenance does not cover the history, or a token has no price). */
  mixUnavailable?: 'provenance' | 'price'
}
export type SeriesPoint = { day: string; netUsd: number; yieldUsd: number; costsUsd: number; feeUsd: number }

const cents = (usd: number) => Math.round(usd * 100)
const toCents = (raw: bigint) => Number((raw + (raw < 0n ? -5_000n : 5_000n)) / 10_000n)
const usd = (c: number) => c / 100

/**
 * The net deposited can claim a gain only when it is complete (otto/mamoru#438 makes it so; value-series reports recorded
 * flows only, `partial`, until then): a withdrawal recorded without the principal it returned would read as a gain.
 * Without it, everything that needs the baseline (net, price move, the series) is null/empty and the app says n/a; fees
 * earned, costs, the Mamoru fee and the APR do not need it and are still given. `baselineComplete` is how #438's
 * evidence will reach this function; tests pass it to exercise the arithmetic.
 */
const isComplete = (nd: { status: string }) => nd.status === 'complete'

/** Rows up to a day's end that need no baseline (yield, costs ≤ 0, Mamoru fee ≤ 0), on every day of `values`. */
export type RunningPoint = { day: string; yieldUsd: number; costsUsd: number; feeUsd: number }

/**
 * `snapshot`, when given, receives the flows this view was built from (otto/mamoru#519: the benchmarks use the same ones)
 * and, otto/mamoru#476, `running`: the rows that need no baseline by day, also while net deposited is not complete (the
 * report computes a period from them and the period's own recorded moves). Absent while the income cannot be read.
 */
export async function loadVsIdle(db: Db, userId: string, now: Date, baselineComplete?: boolean, snapshot?: { flows?: Flow[]; running?: RunningPoint[] }): Promise<VsIdleView> {
  const { view, pending, flows, block } = await loadValueSeriesDetail(db, userId, now)
  if (snapshot) snapshot.flows = flows
  const complete = baselineComplete ?? isComplete(view.netDeposited)
  const last = view.points.at(-1)
  const empty: VsIdleView = { ...(view.netDeposited.wait ? { wait: view.netDeposited.wait } : {}), asOf: view.asOf, ...(block !== undefined ? { block } : {}), totalUsd: last?.usd ?? null, netDeposited: view.netDeposited, since: view.points[0]?.day ?? null, breakdown: null, pendingUsd: last ? usd(toCents(BigInt(pending.get(last.day) ?? 0))) : 0, savingsUsd: 0, pools: [], apr: { pct: null, reason: 'not-measured' }, apr24h: { pct: null, reason: 'not-measured' }, valueUsd: null, status: 'partial', notCounted: [], series: [], values: [] }
  if (!last) return empty
  const notCounted = new Set<NotCounted>()
  // The value itself is stale or carries a chain forward (value-series `partial`): the figure is an estimate.
  if (last.partial) notCounted.add('value')
  if (!complete) notCounted.add('flows')

  const sleeves = await sleevesOfUser(db, userId)
  let realized = 0n
  let costUsdc = 0n
  let gasKnown = true
  let earnedKnown = true
  const income: IncomeRow[] = []
  const costByDay: { day: string; usdc: bigint }[] = []
  const last24 = new Map<number, bigint>()
  for (const s of sleeves) {
    const earned = await loadEarned(db, s.chain_id, s.account_key)
    const snap = await db.prepare('SELECT fees_usdc FROM account_snapshot_latest WHERE chain_id = ? AND account_key = ?').bind(s.chain_id, s.account_key).first<{ fees_usdc: number }>()
    if (!earned || !snap) {
      // A sleeve with value rows but no snapshot or income read cannot be counted: its fees and gas are unknown, never 0.
      const hasValue = await db.prepare('SELECT 1 AS x FROM account_daily WHERE chain_id = ? AND account_key = ? LIMIT 1').bind(s.chain_id, s.account_key).first<{ x: number }>()
      if (snap || earned || hasValue) {
        earnedKnown = false
        gasKnown = false
      }
      continue
    }
    realized += BigInt(Math.round(Number(earned.totalUsd))) - BigInt(Math.round(snap.fees_usdc))
    last24.set(s.chain_id, (last24.get(s.chain_id) ?? 0n) + BigInt(earned.last24hUsd))
    for (const n of earned.notCounted) if (n !== 'accrued-24h') notCounted.add(n) // that one belongs to the 24 h figure only
    income.push(...(await incomeRows(db, s.chain_id, s.account_key)))
    const gas = await gasRows(db, s.chain_id, s.account_key, last.day)
    for (const g of gas) {
      if (g.gas_paid_usdc === null) {
        if (BigInt(g.gas_paid_wei) > 0n) gasKnown = false
      } else {
        costUsdc += BigInt(g.gas_paid_usdc)
        costByDay.push({ day: g.day, usdc: BigInt(g.gas_paid_usdc) })
      }
      // otto/mamoru#441: NULL is "no swap with the figure", 0, whatever the gas of the day.
      if (g.slippage_usdc !== null) {
        costUsdc += BigInt(g.slippage_usdc)
        costByDay.push({ day: g.day, usdc: BigInt(g.slippage_usdc) })
      }
    }
  }
  if (!earnedKnown) notCounted.add('fees')
  if (!gasKnown) notCounted.add('costs')
  empty.pools = await loadPoolEarnings(db, sleeves)
  empty.savingsUsd = await loadVaultSavingsUsd(db, sleeves, now)
  empty.apr = await netApr30d(db, sleeves, income, view.points[0]?.day ?? null)
  // A sleeve whose income cannot be read would leave its capital in the denominator with none of its income: not measured.
  empty.apr24h = earnedKnown ? await netApr24h(db, sleeves, last24) : { pct: null, reason: 'not-measured' }
  const status = (): 'complete' | 'partial' => (notCounted.size ? 'partial' : 'complete')
  const out = { ...empty, notCounted: [...notCounted].sort(), status: status(), values: view.points.map((p) => ({ day: p.day, usd: p.usd })) }
  if (!earnedKnown) return out

  const dayEnd = (day: string) => Date.parse(`${day}T00:00:00.000Z`) / 1000 + 86_400
  // Income newer than the balance read is not in the value yet: the fee is cut at that read, as earned.ts cuts the income.
  const readS = view.asOf ? Math.floor(Date.parse(view.asOf) / 1000) : Number.MAX_SAFE_INTEGER
  const feeAt = (day: string) => toCents(mamoruFeeUsdc(income, Math.min(dayEnd(day), Number.isFinite(readS) ? readS + 1 : dayEnd(day))))
  const netAt = (day: string, total: number, deposited: number) => cents(total) - cents(deposited) - feeAt(day)
  const pendingAt = (day: string) => toCents(BigInt(pending.get(day) ?? 0))
  const fee = feeAt(last.day)
  const fees = toCents(realized) + pendingAt(last.day)
  const costs = toCents(costUsdc)
  const valueAt = (day: string, total: number) => usd(cents(total) - feeAt(day))
  const valueUsd = valueAt(last.day, last.usd)
  out.values = view.points.map((p) => ({ day: p.day, usd: valueAt(p.day, p.usd) }))
  const readCut = Number.isFinite(readS) ? readS : Number.MAX_SAFE_INTEGER
  const yieldAt = (day: string) => {
    const end = dayEnd(day)
    let later = 0n
    for (const r of income) if (r.t_s >= end && r.t_s <= readCut) later += BigInt(Math.round(r.usd))
    return toCents(realized - later) + pendingAt(day)
  }
  const costsAt = (day: string) => toCents(costByDay.reduce((n, g) => (g.day <= day ? n + g.usdc : n), 0n))
  if (snapshot) snapshot.running = view.points.map((p) => (p.day === last.day ? { day: p.day, yieldUsd: usd(fees), costsUsd: usd(-costs) || 0, feeUsd: usd(-fee) || 0 } : { day: p.day, yieldUsd: usd(yieldAt(p.day)), costsUsd: usd(-costsAt(p.day)) || 0, feeUsd: usd(-feeAt(p.day)) || 0 }))
  if (!complete) return { ...out, valueUsd, breakdown: { feesUsd: usd(fees), priceMoveUsd: null, costsUsd: usd(-costs), mamoruFeeUsd: usd(-fee), netUsd: null } }
  // Rows up to a day's end (yieldAt, costsAt, feeAt above): the realized total less the income booked after that day (up
  // to the read, as realized is cut) plus that day's uncollected fees, the costs (gas and slippage) of the days up to it,
  // the fee on the income up to it.
  const series: SeriesPoint[] = view.points.filter((p) => p.deposited !== undefined).map((p) => ({ day: p.day, netUsd: usd(netAt(p.day, p.usd, p.deposited!)), yieldUsd: usd(yieldAt(p.day)), costsUsd: usd(-costsAt(p.day)) || 0, feeUsd: usd(-feeAt(p.day)) || 0 }))
  // The last point is today's running read: the figure shown now is that point, and the rows add up to it.
  const net = netAt(last.day, last.usd, last.deposited ?? view.netDeposited.usd)
  const breakdown = { feesUsd: usd(fees), priceMoveUsd: usd(net - fees + fee + costs), costsUsd: usd(-costs), mamoruFeeUsd: usd(-fee), netUsd: usd(net) }
  const end = series.at(-1)
  if (end && end.day === last.day) Object.assign(end, { netUsd: breakdown.netUsd, yieldUsd: breakdown.feesUsd, costsUsd: breakdown.costsUsd || 0, feeUsd: breakdown.mamoruFeeUsd || 0 })
  return { ...out, valueUsd, breakdown, series }
}

async function incomeRows(db: Db, chainId: number, accountKey: string): Promise<IncomeRow[]> {
  return (await db.prepare('SELECT t_s, usd, source, from_s, chain_id, event_id FROM yield_ledger_income WHERE chain_id = ? AND account_key = ? AND usd IS NOT NULL').bind(chainId, accountKey).all<IncomeRow>()).results
}

const DAY_S = 86_400
const MONTH_S = 30 * DAY_S
const YEAR_S = 365 * DAY_S

/** See the header. Income rows are the owner's, every chain; `firstDay` the first day with a value. */
async function netApr30d(db: Db, sleeves: { chain_id: number; account_key: string }[], allIncome: readonly IncomeRow[], firstDay: string | null): Promise<AprView> {
  const base = sleeves.find((s) => s.chain_id === 8453) ?? sleeves[0]
  const worked = base ? await loadWorked(db, base.chain_id, base.account_key) : null
  if (!worked || firstDay === null) return { pct: null, reason: 'not-measured' }
  let income = allIncome
  // Income only of the chains whose samples are in the capital-time below (Base, plus the sleeves loadWorked says contributed).
  const counted = new Set([base!.chain_id, ...(worked.chains?.month ?? [])])
  income = income.filter((r) => r.chain_id === undefined || counted.has(r.chain_id))
  const end = Math.floor(Date.parse(worked.asOf) / 1000)
  const start = end - MONTH_S
  if (!Number.isFinite(end) || Date.parse(`${firstDay}T00:00:00.000Z`) / 1000 > start) return { pct: null, reason: 'first-30-days' }
  // The capital-time below only exists where samples were taken, so the income counted is the income of those same
  // sampled intervals (per sleeve), and every contributing sleeve must have most of the window sampled (COVERAGE_MIN).
  const intervals = new Map<number, Interval[]>()
  for (const sl of sleeves) {
    if (!counted.has(sl.chain_id)) continue
    const iv = await sampledIntervals(db, sl.chain_id, sl.account_key, start, end)
    if (coverage(iv, start, end) < COVERAGE_MIN) return { pct: null, reason: 'not-measured' }
    intervals.set(sl.chain_id, iv)
  }
  const capitalSeconds = worked.month.reduce((n, p) => n + p.usdSeconds, 0) / 1e6
  if (!(capitalSeconds > 0)) return { pct: null, reason: 'not-measured' }
  let earned = 0
  for (const r of income) {
    // History rows hold income of days before per-event detail: no time inside the window to credit.
    if (r.source === 'backfill') continue
    const share = sampledShare(intervals.get(r.chain_id ?? base!.chain_id) ?? [], { kind: r.source === 'vault-yield' ? 'span' : 'point', t: r.t_s, from: r.from_s }, start, end)
    const gross = (r.usd / 1e6) * share
    earned += r.t_s >= MAMORU_FEE_FROM ? gross * (1 - Number(MAMORU_FEE_BPS) / 10_000) : gross
  }
  return { pct: Math.round((earned / capitalSeconds) * YEAR_S * 1000) / 10, reason: null }
}

/**
 * otto/mamoru#468: APR · last 24 h, as the 30-day one over the last day: the realized income of the last 24 h (earned.ts,
 * per chain), net of the fee, over the capital that worked in the day window (worked.ts), annualised. Only the chains whose
 * samples are in that capital count their income. Approximate by the same decision as earned.ts's 24 h figure.
 */
async function netApr24h(db: Db, sleeves: { chain_id: number; account_key: string }[], last24: ReadonlyMap<number, bigint>): Promise<AprView> {
  const base = sleeves.find((s) => s.chain_id === 8453) ?? sleeves[0]
  const worked = base ? await loadWorked(db, base.chain_id, base.account_key) : null
  if (!worked) return { pct: null, reason: 'not-measured' }
  const capitalSeconds = worked.day.reduce((n, p) => n + p.usdSeconds, 0) / 1e6
  if (!(capitalSeconds > 0)) return { pct: null, reason: 'not-measured' }
  const counted = new Set([base!.chain_id, ...(worked.chains?.day ?? [])])
  let raw = 0n
  for (const [chainId, v] of last24) if (counted.has(chainId)) raw += v
  const asOf = Date.parse(worked.asOf) / 1000
  const net = (Number(raw) / 1e6) * (asOf - DAY_S >= MAMORU_FEE_FROM ? 1 - Number(MAMORU_FEE_BPS) / 10_000 : 1)
  return { pct: Math.round((net / capitalSeconds) * YEAR_S * 1000) / 10, reason: null }
}

type CostRow = { day: string; gas_paid_wei: string; gas_paid_usdc: number | null; slippage_usdc: number | null }
const missing = (e: unknown) => /no such (table|column)|has no column named/i.test(e instanceof Error ? e.message : String(e))

/** Gas and slippage of the days up to the value's last day: a later op is not in the balance shown. */
async function gasRows(db: Db, chainId: number, accountKey: string, throughDay: string): Promise<CostRow[]> {
  const read = (cols: string) => db.prepare(`SELECT day, gas_paid_wei, ${cols} FROM yield_ledger_account_receipts WHERE chain_id = ? AND account_key = ? AND day <= ?`).bind(chainId, accountKey, throughDay).all<CostRow>()
  try {
    return (await read('gas_paid_usdc, slippage_usdc')).results
  } catch (e) {
    if (!missing(e)) throw e
  }
  try {
    // otto/mamoru#441 not migrated yet: no slippage figure exists, which counts 0 (as for a day before it).
    return (await read('gas_paid_usdc, NULL AS slippage_usdc')).results
  } catch (e) {
    if (!missing(e)) throw e
    return [{ day: throughDay, gas_paid_wei: '1', gas_paid_usdc: null, slippage_usdc: null }] // not migrated: gas is unknown, not zero
  }
}
