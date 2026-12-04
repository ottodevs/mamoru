// otto/mamoru#476: the figures of the one-page account report, for any UTC days `from`..`to`. Pure D1 reads, never the
// operator, and never a second way to compute a figure the app already shows:
// - balance, result and its rows (yield, price movement, network, Mamoru fee): GET .../vs-idle (loadVsIdle), cut to the
//   range by the same period math as the Portfolio's top row (web/lib/period.ts rangeView/rowsBetween);
// - deposits and withdrawals: the account_flows rows the net deposited is made of (value-series.ts), bucketed by UTC day
//   end as it does; their net is checked against the net deposited of the two closes, so the equation
//   start + deposits − withdrawals + yield + price − network − fee = end holds to the cent;
// - yield per position: the same income rows as the Working capital's Earned (pool-earnings.ts rowsOf);
// - where the money is: the latest snapshot per chain, split as Stats splits it (positions, vault = the rest, idle);
// - the engine, time in range, market: account_worked_samples, yield_ledger_income, yield_ledger_bridges, account_daily,
//   account_savings_daily, yield_ledger_position_daily.
// Money is in cents (integers) so the layout adds nothing up itself. Anything not known is null, never 0.
import { registryFor } from '@mamoru/registry'
import type { Db } from '../env.ts'
import { rangeView, type RowsPoint } from '../../web/lib/period.ts'
import { loadVsIdle, type NotCounted } from '../accounts/vs-idle.ts'
import { rowsOf } from '../accounts/pool-earnings.ts'
import { COVERAGE_MIN, overlapS, sampledIntervals, sampledShare } from '../accounts/sampled.ts'
import { bridgeMoves } from '../accounts/value-series.ts'
import { sleevesOfUser, type AccountRow } from '../accounts/store.ts'

export type Cents = number
const DAY_S = 86_400
const CHAIN_NAME: Record<number, string> = { 8453: 'Base', 143: 'Monad' }
const NATIVE: Record<number, string> = { 8453: 'ETH', 143: 'MON' }

export type ReportMove = { at: string; kind: 'in' | 'out'; cents: Cents; chain: string; tx: string | null }
export type ReportPlace = { label: string; chain: string; cents: Cents; pct: number; kind: 'pool' | 'vault' | 'idle'; savingsCents?: Cents }
export type ReportInRange = { label: string; chain: string; pct: number; outHours: number; backInRange: number; missedCents: Cents | null }
/** 'none': no pool held in the range; 'measured': rows below; 'not-measured': a pool was held but its samples are gone. */
export type InRangeState = 'measured' | 'none' | 'not-measured'

export type ReportData = {
  account: { key: string; chains: string[]; preset: string }
  range: { from: string; to: string; days: number; generatedAt: string; asOf: string | null }
  /** 'partial' when vs-idle is (a value carried, flows not vouched, gas unpriced...) or the flows of the range do not add up. */
  status: 'complete' | 'partial'
  notCounted: (NotCounted | 'moves' | 'placement')[]
  /** Total value at the close before the range (0: the account started inside it) and at the range's last close. */
  startCents: Cents | null
  endCents: Cents | null
  /** Moves in the range; `deposits − withdrawals` is the change in net deposited between the two closes. */
  moves: { depositCents: Cents; withdrawalCents: Cents; list: ReportMove[] }
  /** The Portfolio's rows for the range; null while the baseline (net deposited) is not complete. */
  rows: { yieldCents: Cents; priceCents: Cents; networkCents: Cents; feeCents: Cents; resultCents: Cents } | null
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
  /** Operations, each counted once by its transaction. `gas`: what the account's own Safe paid, in native units. */
  engine: { collects: number; reRanges: number; bridges: number; bridgedCents: Cents; gas: { token: string; amount: number }[] }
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

/** "Pool WETH/USDC", "Morpho vault", as the app names them (web/lib/positions.ts). */
export function placeLabel(name: string, chainId: number): string {
  if (name.startsWith('vault:')) {
    const label = entriesOf(chainId).find((e) => e.kind === 'vault' && e.name === name)?.label
    return `${label?.split(' · ')[0] ?? 'Stable'} vault`
  }
  const m = /^pool:([^/]+)\/([^/]+)\//.exec(name)
  return m ? `Pool ${m[1]}/${m[2]}` : name
}

/** UTC days from..to inclusive. */
export const daysBetween = (from: string, to: string) => Math.round((dayStart(to) - dayStart(from)) / DAY_S) + 1

export async function loadReport(db: Db, userId: string, account: AccountRow, range: { from: string; to: string }, now: Date): Promise<ReportData> {
  const sleeves = await sleevesOfUser(db, userId)
  const vs = await loadVsIdle(db, userId, now)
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

  const rows = rv ? { yieldCents: rv.rows.yield, priceCents: rv.rows.price, networkCents: rv.rows.network, feeCents: rv.rows.fee, resultCents: rv.rows.net } : null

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

  // Yield per day: the change of the running yield row, day on day.
  const yieldByDay: ReportData['yieldByDay'] = []
  if (rv) {
    let prev = rv.base ? cents(rv.base.yieldUsd ?? 0) : 0
    for (const p of vs.series) {
      if (p.day < from || p.day > rv.end.day) continue
      const y = cents(p.yieldUsd)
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
  const byPositionRest = rows ? rows.yieldCents - byPosition.reduce((n, p) => n + p.cents, 0) : 0

  // Where the money is now: the latest snapshot per chain. A transfer between networks that the source's last read still
  // holds and the destination already holds (Leave Monad: the Monad read is not refreshed after it) is taken out of the
  // source once, as value-series.ts does for the closes; a transfer in neither read makes the split partial.
  type Snap = { idle_usdc: number; lp_usdc: number; fees_usdc: number; owed_usdc: number; total_usdc: number; positions_json: string; block: number }
  const snaps = new Map<number, Snap>()
  for (const s of sleeves) {
    const r = await db.prepare('SELECT idle_usdc, lp_usdc, fees_usdc, owed_usdc, total_usdc, positions_json, block FROM account_snapshot_latest WHERE chain_id = ? AND account_key = ?').bind(s.chain_id, s.account_key).first<Snap>()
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
    for (const [pool, v] of pools) if (v * keep >= 10_000) placement.push({ label: placeLabel(pool, s.chain_id), chain, cents: rawToCents(v * keep), pct: 0, kind: 'pool' })
    // Vaults are USDC vaults: what the row holds beyond idle, positions and their fees (Stats rowExposure).
    const vault = r.total_usdc - r.idle_usdc - r.lp_usdc - r.fees_usdc - r.owed_usdc
    if (vault * keep >= 10_000) {
      const name = (await db.prepare("SELECT pool FROM account_worked_samples WHERE chain_id = ? AND account_key = ? AND pool LIKE 'vault:%' ORDER BY t_s DESC, value_usd DESC LIMIT 1").bind(s.chain_id, s.account_key).first<{ pool: string }>())?.pool
      placement.push({ label: name ? placeLabel(name, s.chain_id) : 'Stable vault', chain, cents: rawToCents(vault * keep), pct: 0, kind: 'vault' })
    }
    if (r.idle_usdc * keep >= 10_000) placement.push({ label: 'Not invested', chain, cents: rawToCents(r.idle_usdc * keep), pct: 0, kind: 'idle' })
  }
  const placementCents = placement.reduce((n, p) => n + p.cents, 0)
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

  // What the engine did in the range.
  let collects = 0
  let reRanges = 0
  const gas: { token: string; amount: number }[] = []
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
    for (const r of await orEmpty(db.prepare('SELECT gas_paid_wei FROM account_daily WHERE chain_id = ? AND account_key = ? AND day >= ? AND day <= ? AND gas_paid_wei IS NOT NULL').bind(s.chain_id, s.account_key, from, to).all<{ gas_paid_wei: string }>())) {
      if (/^\d+$/.test(r.gas_paid_wei)) wei += BigInt(r.gas_paid_wei)
    }
    if (wei > 0n) gas.push({ token: NATIVE[s.chain_id] ?? 'gas', amount: Number(wei / 10n ** 12n) / 1e6 })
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

  // Market: each volatile token's close by day, read off the account's own positions (their entry amounts revalued at the
  // close: hold_value_usd), where it held one; days without a position in that token have no point.
  const market = new Map<string, Map<string, number[]>>()
  for (const s of sleeves) {
    const tokens = new Map(entriesOf(s.chain_id).filter((e) => e.kind === 'token').map((e) => [e.name, e.decimals ?? 18]))
    const pools = new Map(entriesOf(s.chain_id).filter((e) => e.kind === 'pool').map((e) => [e.name, e]))
    const rowsD = await orEmpty(
      db
        .prepare('SELECT d.day AS day, d.pool AS pool, d.hold_value_usd AS hold, e.entry_amount0 AS a0, e.entry_amount1 AS a1 FROM yield_ledger_position_daily d JOIN yield_ledger_position_entry e ON e.chain_id = d.chain_id AND e.token_id = d.token_id WHERE d.chain_id = ? AND d.account_key = ? AND d.day >= ? AND d.day <= ?')
        .bind(s.chain_id, s.account_key, from, to)
        .all<{ day: string; pool: string; hold: number; a0: string; a1: string }>(),
    )
    for (const r of rowsD) {
      const p = pools.get(r.pool)
      if (!p?.token0 || !p.token1) continue
      const usdcFirst = p.token0 === 'USDC'
      const vol = usdcFirst ? p.token1 : p.token0
      if (vol === 'USDC' || (p.token0 !== 'USDC' && p.token1 !== 'USDC') || /^(USDT|EURC|EURW|JPYT)$/.test(vol)) continue
      const usdcAmt = Number(usdcFirst ? r.a0 : r.a1) / 1e6
      const volAmt = Number(usdcFirst ? r.a1 : r.a0) / 10 ** (tokens.get(vol) ?? 18)
      if (!(volAmt > 0)) continue
      const price = (r.hold / 1e6 - usdcAmt) / volAmt
      if (!(price > 0) || !Number.isFinite(price)) continue
      const label = vol === 'WETH' ? 'ETH' : vol === 'WMON' ? 'MON' : vol === 'cbBTC' ? 'BTC' : vol
      const byDay = market.get(label) ?? new Map<string, number[]>()
      byDay.set(r.day, [...(byDay.get(r.day) ?? []), price])
      market.set(label, byDay)
    }
  }
  const median = (xs: number[]) => {
    const s = [...xs].sort((a, b) => a - b)
    return s.length % 2 ? s[(s.length - 1) / 2]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2
  }
  const marketOut = [...market].map(([token, byDay]) => ({ token, points: [...byDay].sort(([a], [b]) => a.localeCompare(b)).map(([day, ps]) => ({ day, usd: median(ps) })) })).filter((m) => m.points.length >= 2)

  const chains = [...new Set([...placement.map((p) => p.chain), ...list.map((m) => m.chain), ...inRangeRows.map((r) => r.chain)])]
  const order = ['Base', 'Monad']
  chains.sort((a, b) => order.indexOf(a) - order.indexOf(b))
  return {
    account: { key: account.account_key.slice(0, 8), chains: chains.length ? chains : ['Base'], preset: PRESET[account.preset?.toLowerCase()] ?? account.preset },
    range: { from, to, days: daysBetween(from, to), generatedAt: now.toISOString(), asOf: vs.asOf },
    status: notCounted.size || vs.status === 'partial' ? 'partial' : 'complete',
    notCounted: [...notCounted].sort(),
    startCents,
    endCents,
    moves: { depositCents, withdrawalCents, list },
    rows,
    resultPct,
    savingsMovedCents,
    daily,
    yieldByDay,
    byPosition,
    byPositionRest,
    placement,
    placementCents,
    engine: { collects, reRanges, bridges: bridgeRows.length, bridgedCents: rawToCents(bridgeRows.reduce((n, b) => n + b.amount_usdc, 0)), gas },
    inRange: inRangeRows,
    inRangeState,
    inRangeNotMeasured,
    market: marketOut,
  }
}
