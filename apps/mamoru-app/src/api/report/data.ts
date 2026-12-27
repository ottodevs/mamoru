// otto/mamoru#476: the figures of the one-page account report, for any UTC days `from`..`to`. Pure D1 reads, never the
// operator, and never a second way to compute a figure the app already shows:
// - balance, result and its rows (yield, price movement, network, Mamoru fee): GET .../vs-idle (loadVsIdle), cut to the
//   range by the same period math as the Portfolio's top row (web/lib/period.ts rangeView/rowsBetween);
// - deposits and withdrawals: the account_flows rows the net deposited is made of (value-series.ts), bucketed by UTC day
//   end as it does; their net is checked against the net deposited of the two closes, so the equation
//   start + deposits − withdrawals + yield + price − network − fee = end holds to the cent;
// - yield per position: the same income rows as the Working capital's Earned (pool-earnings.ts rowsOf);
// - where the money is: the latest snapshot per chain, split as Stats splits it (positions, vault = the rest, idle);
// - the engine, time in range: account_worked_samples, yield_ledger_income, yield_ledger_bridges, account_daily,
//   account_savings_daily;
// - prices (market, gas in USDC): Mamoru's own daily price history (prices/store.ts price_daily: ETH, BTC, MON), the
//   one place the app reads a price; never a price derived here.
// Tokens other than USDC are always in USDC at the close of their day (the operator values every read at its block); the
// gas reserve (native ETH or MON the Safe keeps for fees) is not money of the account and is never counted.
// Money is in cents (integers) so the layout adds nothing up itself. Anything not known is null, never 0, and a figure
// that cannot be given says why (`unavailable`), never a bare n/a.
import { HOLD_SAMPLE } from '@mamoru/domain'
import { registryFor } from '@mamoru/registry'
import type { Db } from '../env.ts'
import { rangeView, rowsBetween, type RowsPoint } from '../../web/lib/period.ts'
import { loadVsIdle, type NotCounted, type RunningPoint } from '../accounts/vs-idle.ts'
import type { Flow } from '../accounts/value-series.ts'
import { readPrices } from '../prices/store.ts'
import { priceOn } from '../../web/lib/benchmark.ts'
import { rowsOf } from '../accounts/pool-earnings.ts'
import { COVERAGE_MIN, overlapS, sampledIntervals, sampledShare } from '../accounts/sampled.ts'
import { bridgeMoves } from '../accounts/value-series.ts'
import { HELD_AT } from '../accounts/worked.ts'
import { sleevesOfUser, type AccountRow } from '../accounts/store.ts'
import { bridgesOf, EMPTY_USDC } from '../flow-cover.ts'

export type Cents = number
const DAY_S = 86_400
const CHAIN_NAME: Record<number, string> = { 8453: 'Base', 143: 'Monad' }
const NATIVE: Record<number, string> = { 8453: 'ETH', 143: 'MON' }
/** The volatile tokens of the registry and the asset whose price they follow (price_daily). Stablecoins are not in it. */
const ASSET_OF: Record<string, Asset> = { WETH: 'ETH', ETH: 'ETH', cbBTC: 'BTC', WBTC: 'BTC', WMON: 'MON', MON: 'MON' }
const ASSET_ORDER: Asset[] = ['ETH', 'BTC', 'MON']
/** Native gas tokens: the reserve the Safe keeps for fees, never money of the account (the operator leaves it out of idle). */
const GAS_TOKENS = new Set(['ETH', 'MON'])
export type Asset = 'ETH' | 'BTC' | 'MON'
/** The volatile assets of a pool or token name ("pool:USDC/cbBTC/500" -> BTC). */
export function assetsOf(name: string): Asset[] {
  const m = /^pool:([^/]+)\/([^/]+)\//.exec(name)
  const toks = m ? [m[1]!, m[2]!] : [name]
  return toks.map((t) => ASSET_OF[t]).filter((a): a is Asset => !!a)
}

export type ReportMove = { at: string; kind: 'in' | 'out'; cents: Cents; chain: string; tx: string | null }
export type ReportPlace = { label: string; chain: string; cents: Cents; pct: number; kind: 'pool' | 'vault' | 'held' | 'idle'; savingsCents?: Cents }
export type ReportInRange = { label: string; chain: string; pct: number; outHours: number; backInRange: number; missedCents: Cents | null }
/**
 * Why the result (and the price effect, its residual) cannot be given for the range:
 * - 'before': the range starts the account and money came in before the first deposit on record (`since`);
 * - 'gap': a deposit or withdrawal after the range's start is not on record yet (the operator says so);
 * - 'unvouched': the operator's cover does not vouch that every move of the range is recorded (windowVouched);
 * - 'income': the income of a network is not read yet (yield, costs and the fee are unknown too);
 * - 'no-value': no balance was read for these days.
 */
export type Unavailable = { reason: 'before' | 'gap' | 'unvouched' | 'income' | 'no-value'; since?: string }
/** 'none': no pool held in the range; 'measured': rows below; 'not-measured': a pool was held but its samples are gone. */
export type InRangeState = 'measured' | 'none' | 'not-measured'

export type ReportData = {
  account: { key: string; chains: string[]; preset: string }
  range: { from: string; to: string; days: number; generatedAt: string; asOf: string | null }
  /** 'partial' when vs-idle is (a value carried, flows not vouched, gas unpriced...) or the flows of the range do not add up. */
  status: 'complete' | 'partial'
  notCounted: (NotCounted | 'moves' | 'placement' | 'recorded')[]
  /** Total value at the close before the range (0: the account started inside it) and at the range's last close. */
  startCents: Cents | null
  endCents: Cents | null
  /** Moves in the range; `deposits − withdrawals` is the change in net deposited between the two closes. */
  moves: { depositCents: Cents; withdrawalCents: Cents; list: ReportMove[] }
  /**
   * The Portfolio's rows for the range (`rowsBasis` 'complete': the top row's very figures). While net deposited is not
   * vouched complete they are computed from the range's own closes and recorded moves ('recorded'), when those are known
   * to hold every move of the range; otherwise null and `unavailable` says why.
   */
  rows: { yieldCents: Cents; priceCents: Cents; networkCents: Cents; feeCents: Cents; resultCents: Cents } | null
  rowsBasis: 'complete' | 'recorded' | null
  /** The rows that need no baseline (yield, network, fee), also when `rows` is null; null only while income is unread. */
  known: { yieldCents: Cents; networkCents: Cents; feeCents: Cents } | null
  unavailable: Unavailable | null
  /** The volatile assets the account held in the range (pools, idle tokens), in USDC at their day's close in every figure. */
  assets: Asset[]
  /** Result over the average Total value of the range's days, percent (1 decimal); null without rows. */
  resultPct: number | null
  /** Net change of the savings basis in the range (in less out), signed, cents; null with no books. */
  savingsMovedCents: Cents | null
  daily: { day: string; cents: Cents; depCents?: Cents }[]
  yieldByDay: { day: string; cents: Cents }[]
  byPosition: { label: string; chain: string; cents: Cents }[]
  /** Yield of the range not in any position's collected income: fees not collected yet (their change), rounding. */
  byPositionRest: Cents
  placement: ReportPlace[]
  placementCents: Cents
  /** Mamoru's fee owed now (not charged yet): placementCents less it is Balance today. Null while the fee is unknown. */
  placementFeeCents: Cents | null
  /** Operations, each counted once by its transaction. `gas`: what the account's own Safe paid, in native units, and in USDC at each day's close (null: a day without a price). */
  engine: { collects: number; reRanges: number; bridges: number; bridgedCents: Cents; gas: { token: string; amount: number; cents: Cents | null }[] }
  inRange: ReportInRange[]
  inRangeState: InRangeState
  /** Chains that held a pool in the range whose samples are not kept any more (31 days) or are too few. */
  inRangeNotMeasured: string[]
  market: { token: string; points: { day: string; usd: number }[] }[]
}

const cents = (usd: number) => Math.round(usd * 100)
const rawToCents = (raw: number) => Math.round(raw / 10_000)
const dayStart = (day: string) => Date.parse(`${day}T00:00:00.000Z`) / 1000
const dayEnd = (day: string) => dayStart(day) + DAY_S - 1
const utcDayOf = (t: number) => new Date(t * 1000).toISOString().slice(0, 10)
const missing = (e: unknown) => /no such (table|column)/i.test(e instanceof Error ? e.message : String(e))
async function orEmpty<T>(p: Promise<{ results: T[] }>): Promise<T[]> {
  try {
    return (await p).results
  } catch (e) {
    if (missing(e)) return []
    throw e
  }
}

const PRESET: Record<string, string> = { conservador: 'Conservative', conservative: 'Conservative', balanceado: 'Balanced', balanced: 'Balanced', agresivo: 'Growth', growth: 'Growth' }

type Entry = { name: string; kind: string; decimals?: number; token0?: string; token1?: string; label?: string | null }
function entriesOf(chainId: number): Entry[] {
  try {
    return registryFor(chainId).entries as unknown as Entry[]
  } catch {
    return []
  }
}

/** "WETH/USDC pool", "Morpho USDC vault" (mockup of 4 Dec). */
export function placeLabel(name: string, chainId: number): string {
  if (name.startsWith('vault:')) {
    const label = entriesOf(chainId).find((e) => e.kind === 'vault' && e.name === name)?.label
    return `${label?.split(' · ')[0] ?? 'Stable'} USDC vault`
  }
  const m = /^pool:([^/]+)\/([^/]+)\//.exec(name)
  return m ? `${m[1]}/${m[2]} pool` : name
}

type DayRow = { day: string; block_open: number; block_close: number; total_close_usdc: number }
type CoverRowR = { from_block: number; through_block: number | null; open_json: string; mints_json: string }

/**
 * Positive evidence that every deposit and withdrawal between the close `baseDay` (null: the account's start) and the
 * close `endDay` is in account_flows, chain by chain (review of #546: the absence of a gap row proves nothing). For every
 * chain in play in the period, the operator's cover (account_flow_cover, otto/mamoru#438) must:
 * - start at or before the period's first block on that chain (the block after its base close, whatever that close
 *   held, or the block its first row of the period opened at): every incoming USDC transfer from there on is recorded;
 * - be current (`through_block` set) and reach the period's last close on that chain;
 * - hold nothing it cannot vouch for (`open_json` empty);
 * - have every USDC mint into the Safe inside the period matched, by block and amount, by a transfer between the owner's
 *   own Safes (each transfer used once, as flow-cover.ts coverComplete matches them).
 * A chain is in play when it has a close in the period (even a dust one: money can pass through an empty chain), a
 * recorded move in it, or a transfer between networks burned in it. Fails closed: a chain in play without a cover or
 * without closes is not vouched. Null when vouched; otherwise why not ('before' with the day the cover starts).
 */
export async function windowVouched(db: Db, sleeves: { chain_id: number; account_key: string }[], flows: readonly { kind: string; t_s: number; chain_id: number }[], baseDay: string | null, from: string, endDay: string): Promise<Unavailable | null> {
  const bridges = await bridgesOf(db, sleeves)
  const inPeriod = (day: string) => (baseDay !== null ? day > baseDay : day >= from) && day <= endDay
  const used = new Set<object>()
  for (const s of sleeves) {
    const rows = await orEmpty(db.prepare('SELECT day, block_open, block_close, total_close_usdc FROM account_daily WHERE chain_id = ? AND account_key = ? AND day <= ? ORDER BY day').bind(s.chain_id, s.account_key, endDay).all<DayRow>())
    const baseRow = baseDay !== null ? rows.filter((r) => r.day <= baseDay).at(-1) : undefined
    const inside = rows.filter((r) => inPeriod(r.day))
    const moved = flows.some((f) => f.chain_id === s.chain_id && f.kind !== 'gap' && inPeriod(utcDayOf(f.t_s)))
    // A transfer between networks burned in the period puts both its legs in play (its source and its destination).
    const bridged = (bridges ?? []).some((b) => b.burn_at !== null && inPeriod(b.burn_at.slice(0, 10)) && (s.chain_id === 8453 || s.chain_id === 143))
    if (!inside.length && !moved && !bridged) continue
    if (bridges === null) return { reason: 'unvouched' }
    // In play without a close in the period: nothing to hold the cover against (review of #546 r3). Not vouched.
    if (!inside.length) return { reason: 'unvouched' }
    const endRow = rows.at(-1)
    const startBlock = baseRow ? baseRow.block_close + 1 : inside[0]?.block_open
    let cover: CoverRowR | null = null
    try {
      cover = await db.prepare('SELECT from_block, through_block, open_json, mints_json FROM account_flow_cover WHERE chain_id = ? AND account_key = ?').bind(s.chain_id, s.account_key).first<CoverRowR>()
    } catch (e) {
      if (!missing(e)) throw e
    }
    if (!cover || startBlock === undefined || !endRow) return { reason: 'unvouched' }
    if (cover.from_block > startBlock) {
      // The day the cover starts: the moves before it are the ones not vouched.
      const since = rows.find((r) => r.block_close >= cover.from_block)?.day
      return since ? { reason: 'before', since } : { reason: 'unvouched' }
    }
    if (cover.through_block === null || cover.through_block < endRow.block_close) return { reason: 'unvouched' }
    let open: unknown[] = []
    let mints: { block: number; usdc: string }[] = []
    try {
      open = JSON.parse(cover.open_json) as unknown[]
      mints = JSON.parse(cover.mints_json) as { block: number; usdc: string }[]
    } catch {
      return { reason: 'unvouched' }
    }
    if (!Array.isArray(open) || open.length || !Array.isArray(mints)) return { reason: 'unvouched' }
    for (const m of mints) {
      if (!(m.block >= startBlock && m.block <= endRow.block_close)) continue
      const amount = Number(m.usdc)
      const b = (bridges ?? []).find((x) => !used.has(x) && x.state === 'minted' && x.minted_block === m.block && (x.direction === 'out' ? 143 : 8453) === s.chain_id && amount <= x.amount_usdc && amount >= x.amount_usdc - Math.floor(x.amount_usdc / 100))
      if (!b) return { reason: 'unvouched' }
      used.add(b)
    }
  }
  return null
}

/** `target` cents shared over `parts` in proportion (largest remainder): the shares add up to `target` exactly. */
export function shareCents(parts: readonly number[], target: number): number[] {
  const sum = parts.reduce((n, v) => n + Math.max(0, v), 0)
  if (!(sum > 0) || target <= 0) return parts.map(() => 0)
  const exact = parts.map((v) => (Math.max(0, v) / sum) * target)
  const out = exact.map(Math.floor)
  let left = target - out.reduce((n, v) => n + v, 0)
  for (const k of exact.map((v, k) => [v - Math.floor(v), k] as const).sort((a, b) => b[0] - a[0]).map(([, k]) => k)) {
    if (left <= 0) break
    out[k]!++
    left--
  }
  return out
}

/** UTC days from..to inclusive. */
export const daysBetween = (from: string, to: string) => Math.round((dayStart(to) - dayStart(from)) / DAY_S) + 1

export async function loadReport(db: Db, userId: string, account: AccountRow, range: { from: string; to: string }, now: Date): Promise<ReportData> {
  const sleeves = await sleevesOfUser(db, userId)
  const snapshot: { flows?: Flow[]; running?: RunningPoint[] } = {}
  const vs = await loadVsIdle(db, userId, now, undefined, snapshot)
  const { from, to } = range
  const startS = dayStart(from)
  const endS = dayEnd(to)
  const notCounted = new Set<ReportData['notCounted'][number]>(vs.notCounted)

  // Total value by day, as the Portfolio shows it (uncollected fees in, the Mamoru fee owed out).
  const valueAt = new Map(vs.values.map((p) => [p.day, cents(p.usd)]))
  const rv = rangeView(vs.series as RowsPoint[], from, to)
  const lastValue = vs.values.filter((p) => p.day <= to).at(-1)
  const beforeValue = vs.values.filter((p) => p.day < from).at(-1)
  const endDay = rv?.end.day ?? lastValue?.day ?? null
  const baseDay = rv ? (rv.base?.day ?? null) : (beforeValue?.day ?? null)
  const endCents = endDay !== null ? (valueAt.get(endDay) ?? null) : null
  const startCents = baseDay !== null ? (valueAt.get(baseDay) ?? null) : endDay !== null ? 0 : null
  // Net deposited at a close = Total value − net vs. idle of that close (the top row's chart does the same).
  const depAt = (p: RowsPoint | null) => (p ? (valueAt.get(p.day) ?? 0) - cents(p.netUsd) : 0)

  // Deposits and withdrawals between the two closes (the whole history up to the end when the range starts the account).
  const flows: { kind: 'in' | 'out'; t_s: number; usd: number; chain_id: number; flow_id: string }[] = []
  for (const s of sleeves) {
    flows.push(...(await orEmpty(db.prepare("SELECT kind, t_s, usd, chain_id, flow_id FROM account_flows WHERE chain_id = ? AND account_key = ? AND kind IN ('in', 'out') AND t_s <= ? ORDER BY t_s").bind(s.chain_id, s.account_key, endDay !== null ? dayEnd(endDay) : endS).all<{ kind: 'in' | 'out'; t_s: number; usd: number; chain_id: number; flow_id: string }>())))
  }
  const after = baseDay !== null ? dayEnd(baseDay) : -Infinity
  const inRange = flows.filter((f) => f.t_s > after).sort((a, b) => a.t_s - b.t_s)
  let depositCents = rawToCents(inRange.filter((f) => f.kind === 'in').reduce((n, f) => n + f.usd, 0))
  let withdrawalCents = rawToCents(inRange.filter((f) => f.kind === 'out').reduce((n, f) => n + f.usd, 0))
  if (rv) {
    // The flows must be the change in net deposited between the two closes; a cent or two of rounding goes to the larger side.
    const diff = depAt(rv.end) - depAt(rv.base) - (depositCents - withdrawalCents)
    if (Math.abs(diff) <= 2) {
      if (depositCents >= withdrawalCents) depositCents += diff
      else withdrawalCents -= diff
    } else notCounted.add('moves')
  }
  const list: ReportMove[] = inRange.map((f) => ({ at: new Date(f.t_s * 1000).toISOString(), kind: f.kind, cents: rawToCents(f.usd), chain: CHAIN_NAME[f.chain_id] ?? String(f.chain_id), tx: /^(?:in|out):(0x[0-9a-f]{64})/i.exec(f.flow_id)?.[1] ?? null }))

  // Without a vouched net deposited the top row has no figure, but a range still has one when its own moves are known:
  // result = end − start − (deposits − withdrawals of the range), yield, network and fee from the running rows (which
  // need no baseline), price the residual, exactly as rowsBetween makes them. Known when the range starts after a close
  // (or the account started inside it with its first deposit on record) and no move after that close is unvouched.
  let rows: ReportData['rows'] = rv ? { yieldCents: rv.rows.yield, priceCents: rv.rows.price, networkCents: rv.rows.network, feeCents: rv.rows.fee, resultCents: rv.rows.net } : null
  let rowsBasis: ReportData['rowsBasis'] = rv ? 'complete' : null
  let unavailable: Unavailable | null = null
  const running = snapshot.running
  const runAt = new Map((running ?? []).map((p) => [p.day, p]))
  const ZERO_RUN: RunningPoint = { day: '', yieldUsd: 0, costsUsd: 0, feeUsd: 0 }
  const runBase = baseDay !== null ? (runAt.get(baseDay) ?? null) : ZERO_RUN
  const runEnd = endDay !== null ? (runAt.get(endDay) ?? null) : null
  const known: ReportData['known'] = rv
    ? { yieldCents: rv.rows.yield, networkCents: rv.rows.network, feeCents: rv.rows.fee }
    : runBase && runEnd
      ? (({ yield: y, network, fee }) => ({ yieldCents: y, networkCents: network, feeCents: fee }))(rowsBetween({ ...runBase, netUsd: 0 }, { ...runEnd, netUsd: 0 }, from))
      : null
  // Fail closed (review of #546): even with net deposited vouched for the whole history, the period's own cover is checked.
  if (rv) {
    const why = await windowVouched(db, sleeves, snapshot.flows ?? [], baseDay, from, rv.end.day)
    if (why) {
      rows = null
      rowsBasis = null
      unavailable = why
    }
  } else {
    const recorded = snapshot.flows ?? []
    if (endDay === null || endCents === null) unavailable = { reason: 'no-value' }
    else if (!running || !runBase || !runEnd || !known) unavailable = { reason: 'income' }
    else if (recorded.some((f) => f.kind === 'gap' && f.t_s > after)) unavailable = { reason: 'gap' }
    else unavailable = await windowVouched(db, sleeves, recorded, baseDay, from, endDay)
    if (!unavailable && known && endCents !== null) {
      const resultCents = endCents - (startCents ?? 0) - (depositCents - withdrawalCents)
      rows = { yieldCents: known.yieldCents, priceCents: resultCents - known.yieldCents - known.networkCents - known.feeCents, networkCents: known.networkCents, feeCents: known.feeCents, resultCents }
      rowsBasis = 'recorded'
    }
  }

  // The daily balance: the close before the range (where the line starts) to the last close.
  const netAt = new Map(vs.series.map((p) => [p.day, cents(p.netUsd)]))
  const daily = vs.values
    .filter((p) => (baseDay !== null ? p.day >= baseDay : p.day >= from) && p.day <= (endDay ?? to))
    .map((p) => {
      const n = netAt.get(p.day)
      return { day: p.day, cents: cents(p.usd), ...(n !== undefined ? { depCents: cents(p.usd) - n } : {}) }
    })
  const inside = daily.filter((d) => d.day >= from)
  const avg = inside.length ? inside.reduce((n, d) => n + d.cents, 0) / inside.length : 0
  const resultPct = rows && avg > 0 ? Math.round((rows.resultCents / avg) * 1000) / 10 : null

  // Yield per day: the change of the running yield row, day on day (the top row's series, or the running rows without it).
  const yieldByDay: ReportData['yieldByDay'] = []
  const runSeries: { day: string; yieldUsd?: number }[] | null = rv ? vs.series : known && runEnd ? running! : null
  if (runSeries && endDay !== null) {
    let prev = rv ? (rv.base ? cents(rv.base.yieldUsd ?? 0) : 0) : cents(runBase!.yieldUsd)
    for (const p of runSeries) {
      if (p.day < from || p.day > endDay) continue
      const y = cents(p.yieldUsd ?? 0)
      yieldByDay.push({ day: p.day, cents: y - prev })
      prev = y
    }
  }

  // Yield per position: the income rows of the Working capital's Earned, inside the range.
  const byKey = new Map<string, { label: string; chain: string; cents: number }>()
  for (const s of sleeves) {
    let rowsOfSleeve: Awaited<ReturnType<typeof rowsOf>> = []
    try {
      rowsOfSleeve = await rowsOf(db, s.chain_id, s.account_key)
    } catch (e) {
      if (!missing(e)) throw e
    }
    for (const r of rowsOfSleeve) {
      if (r.t < startS || r.t > endS) continue
      const k = `${s.chain_id}:${r.pool}`
      const cur = byKey.get(k) ?? { label: placeLabel(r.pool, s.chain_id), chain: CHAIN_NAME[s.chain_id] ?? String(s.chain_id), cents: 0 }
      cur.cents += r.usd / 10_000
      byKey.set(k, cur)
    }
  }
  const byPosition = [...byKey.values()].map((p) => ({ ...p, cents: Math.round(p.cents) })).filter((p) => p.cents !== 0).sort((a, b) => b.cents - a.cents)
  const yieldKnown = rows?.yieldCents ?? known?.yieldCents ?? null
  const byPositionRest = yieldKnown !== null ? yieldKnown - byPosition.reduce((n, p) => n + p.cents, 0) : 0

  // Where the money is now: the latest snapshot per chain. A transfer between networks that the source's last read still
  // holds and the destination already holds (Leave Monad: the Monad read is not refreshed after it) is taken out of the
  // source once, as value-series.ts does for the closes; a transfer in neither read makes the split partial.
  type Snap = { idle_usdc: number; lp_usdc: number; fees_usdc: number; owed_usdc: number; total_usdc: number; positions_json: string; block: number; read_at?: string; tokens_json?: string | null }
  const snaps = new Map<number, Snap>()
  for (const s of sleeves) {
    let r: Snap | null
    try {
      r = await db.prepare('SELECT idle_usdc, lp_usdc, fees_usdc, owed_usdc, total_usdc, positions_json, block, read_at, tokens_json FROM account_snapshot_latest WHERE chain_id = ? AND account_key = ?').bind(s.chain_id, s.account_key).first<Snap>()
    } catch (e) {
      if (!missing(e)) throw e
      r = await db.prepare('SELECT idle_usdc, lp_usdc, fees_usdc, owed_usdc, total_usdc, positions_json, block FROM account_snapshot_latest WHERE chain_id = ? AND account_key = ?').bind(s.chain_id, s.account_key).first<Snap>()
    }
    if (r) snaps.set(s.chain_id, r)
  }
  const baseKeyP = sleeves.find((s) => s.chain_id === 8453)?.account_key
  const bridgesP = baseKeyP && sleeves.some((s) => s.chain_id === 143) ? await orEmpty(db.prepare("SELECT direction, amount_usdc, state, burn_block, minted_block FROM yield_ledger_bridges WHERE account_key = ? AND state IN ('sending', 'requested', 'burned', 'minted')").bind(baseKeyP).all<{ direction: string; amount_usdc: number; state: string; burn_block: number | null; minted_block: number | null }>()) : []
  const closeOf = (id: number) => (snaps.has(id) ? { total: snaps.get(id)!.total_usdc, fees: snaps.get(id)!.fees_usdc, block: snaps.get(id)!.block } : undefined)
  const moved = bridgeMoves(bridgesP, closeOf(8453), closeOf(143))
  // A transfer on its way while one side has no read yet is in neither split: say so rather than leave it out silently.
  // So is one whose destination has no read at all: minted there, it is in no snapshot.
  const dst = (b: { direction: string }) => (b.direction === 'out' ? 143 : 8453)
  if (moved.unplaced || ((!snaps.has(8453) || !snaps.has(143)) && bridgesP.some((b) => b.state !== 'minted' || !snaps.has(dst(b))))) notCounted.add('placement')
  const placement: ReportPlace[] = []
  // Each chain's parts in raw USDC, scaled to what the chain places (its total less money already counted on the other
  // chain) and rounded to cents within that chain (largest remainder), so a chain's lines add up to its own total and
  // never carry another chain's cents (review of #546 r3). The split total is the sum of the chains.
  for (const s of sleeves) {
    const r = snaps.get(s.chain_id)
    if (!r) continue
    // What this chain still places once the money already counted on the other is taken out, spread over its parts.
    const out = moved.out.get(s.chain_id) ?? 0
    const keep = r.total_usdc > 0 ? Math.max(0, r.total_usdc - out) / r.total_usdc : 0
    const chain = CHAIN_NAME[s.chain_id] ?? String(s.chain_id)
    let positions: { pool?: string; valueUsdc?: string; feesUsdc?: string; owedUsdc?: string }[] = []
    try {
      positions = JSON.parse(r.positions_json) as typeof positions
    } catch {
      positions = []
    }
    const pools = new Map<string, number>()
    for (const p of positions) {
      const v = Number(p.valueUsdc ?? 0) + Number(p.feesUsdc ?? 0) + Number(p.owedUsdc ?? 0)
      if (p.pool && v > 0) pools.set(p.pool, (pools.get(p.pool) ?? 0) + v)
    }
    // This chain's parts in raw USDC; below they are scaled to the chain's placed total and rounded so that the rows add
    // up to it to the cent (review of #546).
    const parts: { label: string; kind: ReportPlace['kind']; raw: number }[] = []
    for (const [pool, v] of pools) parts.push({ label: placeLabel(pool, s.chain_id), kind: 'pool', raw: v })
    // Vaults are USDC vaults: what the row holds beyond idle, positions and their fees (Stats rowExposure).
    const vault = r.total_usdc - r.idle_usdc - r.lp_usdc - r.fees_usdc - r.owed_usdc
    if (vault > 0) {
      const name = (await db.prepare("SELECT pool FROM account_worked_samples WHERE chain_id = ? AND account_key = ? AND pool LIKE 'vault:%' ORDER BY t_s DESC, value_usd DESC LIMIT 1").bind(s.chain_id, s.account_key).first<{ pool: string }>())?.pool
      parts.push({ label: name ? placeLabel(name, s.chain_id) : 'Stable USDC vault', kind: 'vault', raw: vault })
    }
    // Idle, by the token it is held in (tokens_json: {symbol: raw USDC at the read's prices}, the operator's split of
    // idle_usdc): idle cbBTC or WMON is not "Idle USDC". The split only shares out idle_usdc (scaled to it, so a split
    // priced at another moment never adds or loses money). The gas reserve is not in idle; a native token listed by
    // mistake is still left out. Without the split (an older read) the row only says idle.
    let byToken: [string, number][] | null = null
    try {
      const t = r.tokens_json ? (JSON.parse(r.tokens_json) as Record<string, string | number>) : null
      if (t && typeof t === 'object' && !Array.isArray(t)) byToken = Object.entries(t).map(([k, v]) => [k, Number(v)] as [string, number]).filter(([k, v]) => !GAS_TOKENS.has(k) && Number.isFinite(v) && v > 0)
    } catch {
      byToken = null
    }
    const split = byToken?.reduce((n, [, v]) => n + v, 0) ?? 0
    // otto/mamoru#618 (HB-23): the token the account holds on purpose, by its last sample up to this read, is no idle money.
    const holds = r.read_at ? new Set((await orEmpty(db.prepare(`SELECT ${HELD_AT} AS held FROM (SELECT ? AS chain_id, ? AS account_key, ? AS read_at) l`).bind(s.chain_id, s.account_key, r.read_at).all<{ held: string | null }>())).flatMap((x) => (x.held ? [x.held.slice(HOLD_SAMPLE.length)] : []))) : new Set<string>()
    if (r.idle_usdc > 0) {
      if (byToken && split > 0) for (const [tok, v] of byToken) parts.push({ ...(holds.has(tok) ? { label: `Held ${tok}`, kind: 'held' as const } : { label: `Idle ${tok}`, kind: 'idle' as const }), raw: (v / split) * r.idle_usdc })
      else parts.push({ label: byToken ? 'Idle USDC' : 'Idle', kind: 'idle', raw: r.idle_usdc })
    }
    const placedCents = rawToCents(r.total_usdc * keep)
    const partsRaw = parts.reduce((n, q) => n + Math.max(0, q.raw), 0)
    if (partsRaw <= 0) {
      // Money on the chain that no part explains: left out of the split, and the split says it is not complete.
      if (placedCents > 0) notCounted.add('placement')
      continue
    }
    for (const [k, c] of shareCents(parts.map((q) => q.raw), placedCents).entries()) if (c > 0) placement.push({ label: parts[k]!.label, chain, cents: c, pct: 0, kind: parts[k]!.kind })
  }
  const placementCents = placement.reduce((n, p) => n + p.cents, 0)
  // Split less the Mamoru fee owed = Balance today, said on the page only when it holds to the cent: the range ends on the
  // latest close, the fee is known, and the latest reads are that close (otherwise the split is shown on its own).
  const feeOwedCents = vs.breakdown ? Math.round(-vs.breakdown.mamoruFeeUsd * 100) : null
  const latestDay = vs.values.at(-1)?.day ?? null
  const placementFeeCents = feeOwedCents !== null && !notCounted.has('placement') && endDay !== null && endDay === latestDay && endCents !== null && placementCents - feeOwedCents === endCents ? feeOwedCents : null
  for (const p of placement) p.pct = placementCents > 0 ? Math.round((p.cents / placementCents) * 1000) / 10 : 0
  placement.sort((a, b) => (a.kind === 'idle' ? 1 : 0) - (b.kind === 'idle' ? 1 : 0) || b.cents - a.cents)
  const vaultRow = placement.find((p) => p.kind === 'vault')
  if (vaultRow && vs.savingsUsd > 0) vaultRow.savingsCents = cents(vs.savingsUsd)

  // Savings in the range: the books' basis at the end less at the close before (each chain's latest row by then). The basis
  // falls with a withdrawal from savings, so this is a signed net change, never "moved to savings" on its own.
  let savingsMovedCents: Cents | null = null
  for (const s of sleeves) {
    const at = async (day: string) => (await orEmpty(db.prepare('SELECT basis_usdc FROM account_savings_daily WHERE chain_id = ? AND account_key = ? AND day <= ? ORDER BY day DESC LIMIT 1').bind(s.chain_id, s.account_key, day).all<{ basis_usdc: number }>()))[0]?.basis_usdc
    const end = await at(to)
    if (end === undefined) continue
    const before = (await at(new Date((startS - DAY_S) * 1000).toISOString().slice(0, 10))) ?? 0
    savingsMovedCents = (savingsMovedCents ?? 0) + rawToCents(end - before)
  }

  // Mamoru's price history from a few days before the range (a day without a close takes the last earlier one, as the
  // benchmarks do: priceOn).
  const prices = await readPrices(db, utcDayOf(startS - 7 * DAY_S))

  // What the engine did in the range.
  let collects = 0
  let reRanges = 0
  const gas: ReportData['engine']['gas'] = []
  for (const s of sleeves) {
    // One income row per Collect log; an operation is its transaction. A collect in an owner withdrawal is not a range move.
    const outTx = new Set(flows.filter((f) => f.kind === 'out' && f.chain_id === s.chain_id).map((f) => /^out:(0x[0-9a-f]{64})/i.exec(f.flow_id)?.[1]?.toLowerCase()).filter(Boolean))
    const txs = { harvest: new Set<string>(), 're-range': new Set<string>() }
    for (const r of await orEmpty(db.prepare("SELECT source, event_id FROM yield_ledger_income WHERE chain_id = ? AND account_key = ? AND source IN ('harvest', 're-range') AND t_s >= ? AND t_s <= ?").bind(s.chain_id, s.account_key, startS, endS).all<{ source: 'harvest' | 're-range'; event_id: string }>())) {
      const tx = (/^(0x[0-9a-f]{64})/i.exec(r.event_id)?.[1] ?? r.event_id).toLowerCase()
      if (!outTx.has(tx)) txs[r.source].add(tx)
    }
    collects += txs.harvest.size
    reRanges += txs['re-range'].size
    let wei = 0n
    const gasDays: [string, bigint][] = []
    for (const r of await orEmpty(db.prepare('SELECT day, gas_paid_wei FROM account_daily WHERE chain_id = ? AND account_key = ? AND day >= ? AND day <= ? AND gas_paid_wei IS NOT NULL').bind(s.chain_id, s.account_key, from, to).all<{ day: string; gas_paid_wei: string }>())) {
      if (!/^\d+$/.test(r.gas_paid_wei) || r.gas_paid_wei === '0') continue
      wei += BigInt(r.gas_paid_wei)
      gasDays.push([r.day, BigInt(r.gas_paid_wei)])
    }
    if (wei > 0n) {
      const token = NATIVE[s.chain_id] ?? 'gas'
      // In USDC at each day's close (price_daily); a day without a price leaves the USDC figure unknown, never 0.
      let usd: number | null = 0
      for (const [day, w] of gasDays) {
        const px = priceOn(prices, token, day)
        usd = px === null || usd === null ? null : usd + (Number(w / 10n ** 12n) / 1e6) * px
      }
      gas.push({ token, amount: Number(wei / 10n ** 12n) / 1e6, cents: usd === null ? null : cents(usd) })
    }
  }
  const baseKey = sleeves.find((s) => s.chain_id === 8453)?.account_key ?? account.account_key
  const bridgeRows = await orEmpty(db.prepare("SELECT amount_usdc, burn_at FROM yield_ledger_bridges WHERE account_key = ? AND state = 'minted' AND burn_at >= ? AND burn_at <= ?").bind(baseKey, new Date(startS * 1000).toISOString(), new Date(endS * 1000 + 999).toISOString()).all<{ amount_usdc: number; burn_at: string }>())

  // Time in range per position: the sampled intervals (worked.ts rules), each standing for the state at its sample.
  // The samples are kept 31 days: a range they do not cover (COVERAGE_MIN of it, on every chain that held a pool) is
  // said to be not measured, never "no position", and the fees missed count only the earnings of the sampled intervals.
  const inRangeRows: ReportInRange[] = []
  let inRangeState: InRangeState = 'none'
  const earnedIn = new Map<string, number>()
  const clipEnd = Math.min(endS, Math.floor(now.getTime() / 1000))
  const inRangeNotMeasured: string[] = []
  for (const s of sleeves) {
    // Coverage is judged on the days a pool was held through the whole UTC day: held at that day's close and at the close
    // before (a day with no close row between two held ones counts as held, so an outage of both jobs is not skipped).
    // Every such day that is over must be COVERAGE_MIN sampled. Opening and closing days are not judged (the pool was
    // there part of the day). With no such day (a short range or a short holding), the span the pool's own samples cover
    // is judged as one. A pool seen only in samples (held inside a day) still counts as held.
    const prevDay = utcDayOf(startS - DAY_S)
    const rowsD = await orEmpty(db.prepare('SELECT day, lp_close_usdc AS lp FROM account_daily WHERE chain_id = ? AND account_key = ? AND day >= ? AND day <= ?').bind(s.chain_id, s.account_key, prevDay, to).all<{ day: string; lp: number }>())
    const lpOn = new Map(rowsD.map((r) => [r.day, r.lp > 0]))
    const known = [...lpOn.keys()].sort()
    const heldAt = (day: string): boolean => {
      const v = lpOn.get(day)
      if (v !== undefined) return v
      const before = known.filter((d) => d < day).at(-1)
      const after = known.find((d) => d > day)
      return !!before && !!after && lpOn.get(before)! && lpOn.get(after)!
    }
    const poolT = await db.prepare("SELECT MIN(t_s) AS a, MAX(t_s) AS z FROM account_worked_samples WHERE chain_id = ? AND account_key = ? AND pool LIKE 'pool:%' AND value_usd > 0 AND t_s > ? AND t_s <= ?").bind(s.chain_id, s.account_key, startS, clipEnd).first<{ a: number | null; z: number | null }>()
    const days: string[] = []
    for (let t = startS; t <= Math.min(endS, clipEnd); t += DAY_S) days.push(utcDayOf(t))
    if (!days.some(heldAt) && poolT?.a == null) continue
    const iv = await sampledIntervals(db, s.chain_id, s.account_key, startS, clipEnd)
    // The part of [a, b] the intervals cover (sampled.ts `coverage` assumes intervals inside its window; these span the range).
    const cov = (a: number, b: number) => (b > a ? overlapS(iv, a, b) / (b - a) : 0)
    const judged = days.filter((day) => dayEnd(day) <= clipEnd && heldAt(day) && heldAt(utcDayOf(dayStart(day) - DAY_S)))
    let measured: boolean
    if (judged.length) measured = judged.every((day) => cov(dayStart(day), dayEnd(day) + 1) >= COVERAGE_MIN)
    else if (poolT?.a != null && poolT.z != null) {
      const from0 = heldAt(prevDay) ? startS : poolT.a
      // To the last close the pool was held at (through that whole day), or the pool's last sample, whichever is later.
      const lastHeld = days.filter((day) => dayEnd(day) <= clipEnd && heldAt(day)).at(-1)
      const to0 = Math.max(poolT.z, lastHeld ? Math.min(clipEnd, dayEnd(lastHeld) + 1) : 0)
      measured = to0 > from0 && cov(from0, to0) >= COVERAGE_MIN
    } else measured = false
    if (!measured) {
      inRangeNotMeasured.push(CHAIN_NAME[s.chain_id] ?? String(s.chain_id))
      continue
    }
    let rowsS: Awaited<ReturnType<typeof rowsOf>> = []
    try {
      rowsS = await rowsOf(db, s.chain_id, s.account_key)
    } catch (e) {
      if (!missing(e)) throw e
    }
    for (const r of rowsS) if (!r.vault) earnedIn.set(`${s.chain_id}:${r.pool}`, (earnedIn.get(`${s.chain_id}:${r.pool}`) ?? 0) + (r.usd / 10_000) * sampledShare(iv, { kind: 'day', t: r.t }, startS, clipEnd))
    const samples = await orEmpty(db.prepare("SELECT t_s, pool, value_usd, in_range FROM account_worked_samples WHERE chain_id = ? AND account_key = ? AND pool LIKE 'pool:%' AND t_s > ? AND t_s <= ?").bind(s.chain_id, s.account_key, startS, endS).all<{ t_s: number; pool: string; value_usd: number; in_range: number }>())
    const at = new Map<number, Map<string, { v: number; inR: boolean }>>()
    for (const r of samples) {
      if (r.value_usd <= 0) continue
      const m = at.get(r.t_s) ?? new Map<string, { v: number; inR: boolean }>()
      const cur = m.get(r.pool)
      m.set(r.pool, { v: (cur?.v ?? 0) + r.value_usd, inR: (cur?.inR ?? false) || r.in_range === 1 })
      at.set(r.t_s, m)
    }
    const acc = new Map<string, { held: number; inS: number; inUsdS: number; outUsdS: number; back: number; wasOut: boolean }>()
    for (const x of iv) {
      const dt = x.to - x.from
      for (const [pool, st] of at.get(x.to) ?? []) {
        const a = acc.get(pool) ?? { held: 0, inS: 0, inUsdS: 0, outUsdS: 0, back: 0, wasOut: false }
        a.held += dt
        if (st.inR) {
          a.inS += dt
          a.inUsdS += (st.v / 1e6) * dt
          if (a.wasOut) a.back++
        } else a.outUsdS += (st.v / 1e6) * dt
        a.wasOut = !st.inR
        acc.set(pool, a)
      }
    }
    for (const [pool, a] of acc) {
      if (!a.held) continue
      const earned = earnedIn.get(`${s.chain_id}:${pool}`) ?? 0
      // Fees missed while out: what this position earned per dollar and second in range in the range, over its time out.
      const missedCents = a.outUsdS > 0 ? (a.inUsdS > 0 ? Math.round((earned / a.inUsdS) * a.outUsdS) : null) : 0
      inRangeRows.push({ label: placeLabel(pool, s.chain_id), chain: CHAIN_NAME[s.chain_id] ?? String(s.chain_id), pct: Math.round((a.inS / a.held) * 1000) / 10, outHours: Math.round((a.held - a.inS) / 360) / 10, backInRange: a.back, missedCents })
    }
  }
  inRangeRows.sort((a, b) => a.pct - b.pct)
  inRangeState = inRangeRows.length ? 'measured' : inRangeNotMeasured.length ? 'not-measured' : 'none'

  // The volatile assets held in the range: the pools of the range's income, closes and samples, the latest positions and
  // idle tokens when the range ends today. Market: each one's daily close from price_daily (never derived here).
  const held = new Set<Asset>()
  const addName = (name: string) => assetsOf(name.replace(HOLD_SAMPLE, '')).forEach((a) => held.add(a))
  for (const s of sleeves) {
    for (const r of await orEmpty(db.prepare('SELECT DISTINCT pool FROM yield_ledger_position_daily WHERE chain_id = ? AND account_key = ? AND day >= ? AND day <= ?').bind(s.chain_id, s.account_key, from, to).all<{ pool: string }>())) addName(r.pool)
    for (const r of await orEmpty(db.prepare("SELECT DISTINCT pool FROM account_worked_samples WHERE chain_id = ? AND account_key = ? AND (pool LIKE 'pool:%' OR pool LIKE 'hold:%') AND value_usd > 0 AND t_s > ? AND t_s <= ?").bind(s.chain_id, s.account_key, startS, endS).all<{ pool: string }>())) addName(r.pool)
  }
  for (const k of byKey.keys()) addName(k.slice(k.indexOf(':') + 1))
  if (to >= utcDayOf(Math.floor(now.getTime() / 1000))) {
    for (const r of snaps.values()) {
      try {
        for (const p of JSON.parse(r.positions_json) as { pool?: string }[]) if (p.pool) addName(p.pool)
      } catch {
        /* no positions */
      }
      try {
        const t = r.tokens_json ? (JSON.parse(r.tokens_json) as Record<string, string>) : {}
        for (const [k, v] of Object.entries(t)) if (!GAS_TOKENS.has(k) && Number(v) >= 10_000) addName(k)
      } catch {
        /* no split */
      }
    }
  }
  const assets = ASSET_ORDER.filter((a) => held.has(a))
  const marketOut: ReportData['market'] = []
  for (const a of assets) {
    const points = [...(prices.get(a) ?? new Map<string, number>())].filter(([day]) => day >= from && day <= to).sort(([x], [y]) => x.localeCompare(y)).map(([day, usd]) => ({ day, usd }))
    if (points.length >= 2) marketOut.push({ token: a, points })
  }

  const chains = [...new Set([...placement.map((p) => p.chain), ...list.map((m) => m.chain), ...inRangeRows.map((r) => r.chain)])]
  const order = ['Base', 'Monad']
  chains.sort((a, b) => order.indexOf(a) - order.indexOf(b))
  return {
    account: { key: account.account_key.slice(0, 8), chains: chains.length ? chains : ['Base'], preset: PRESET[account.preset?.toLowerCase()] ?? account.preset },
    range: { from, to, days: daysBetween(from, to), generatedAt: now.toISOString(), asOf: vs.asOf },
    status: notCounted.size || vs.status === 'partial' || rowsBasis !== 'complete' ? 'partial' : 'complete',
    notCounted: [...notCounted].map((n) => (n === 'flows' && rowsBasis === 'recorded' ? 'recorded' : n)).sort() as ReportData['notCounted'],
    startCents,
    endCents,
    moves: { depositCents, withdrawalCents, list },
    rows,
    rowsBasis,
    known,
    unavailable,
    assets,
    resultPct,
    savingsMovedCents,
    daily,
    yieldByDay,
    byPosition,
    byPositionRest,
    placement,
    placementCents,
    placementFeeCents,
    engine: { collects, reRanges, bridges: bridgeRows.length, bridgedCents: rawToCents(bridgeRows.reduce((n, b) => n + b.amount_usdc, 0)), gas },
    inRange: inRangeRows,
    inRangeState,
    inRangeNotMeasured,
    market: marketOut,
  }
}
