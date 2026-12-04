// otto/mamoru#519: Mamoru's own daily price history (D1 `price_daily`), the one place the Portfolio's benchmarks read a
// price. The app Worker's cron keeps it (refreshPrices); every account reads the same rows (readPrices); no account ever
// fetches a price. Source: DefiLlama's coins API (free, no key; the app already reads DefiLlama yields).
//
// A closed day's row is the asset's USD close of that UTC day: DefiLlama's daily point at 00:00 UTC of the next day
// (`llama:chart`). A live quote (`llama:current`) is stored on the UTC day of its own timestamp, never over a close, and
// only over an older live quote. Two parts, each committed on its own (review of #530):
// - closes: every closed day from BACKFILL_FROM to yesterday that has no close for some asset is a gap. The gaps are
//   fetched as runs of days, at most CHART_DAYS_MAX days per request (DefiLlama refuses more than 500 points; two coins)
//   and at most CHART_REQUESTS_MAX requests per run, each chunk written as it arrives, so a long backfill makes progress
//   and a gap upstream fills later is fetched again. After a run that succeeded the next is at least REFRESH_EVERY_MS
//   later (a day upstream never has is asked for once an hour, not every tick); a failed run is retried on the next tick.
// - the live quote: at most once per REFRESH_EVERY_MS after the last one that was written; a failure retries next tick.
import type { Db, DbStatement } from '../env.ts'

export type Fetcher = (input: string, init?: RequestInit) => Promise<Response>
export type PriceAsset = 'ETH' | 'BTC'
/** DefiLlama coin ids. USDC is not stored: it is 1. */
export const PRICE_COINS: Record<PriceAsset, string> = { ETH: 'coingecko:ethereum', BTC: 'coingecko:bitcoin' }
const ASSETS = Object.keys(PRICE_COINS) as PriceAsset[]
/** Before the first Mamoru account; every flow and every value day is after it. */
export const BACKFILL_FROM = '2026-08-01'
/** Each part of the refresh runs at most this often after it succeeded (the cron ticks every 10 minutes). */
export const REFRESH_EVERY_MS = 60 * 60 * 1000
/** Days per chart request: DefiLlama answers at most 500 points, one per coin and day (250 verified, 251 refused). */
export const CHART_DAYS_MAX = Math.floor(500 / ASSETS.length) - 25
/** Chart requests per run: a backfill longer than this many chunks continues on the next run. */
export const CHART_REQUESTS_MAX = 4
/** A live quote older than this is not stored (a stale answer is not today's price). */
const QUOTE_MAX_AGE_S = 6 * 3600

const LLAMA = 'https://coins.llama.fi'
const UA = { accept: 'application/json', 'user-agent': 'mamoru-app/1.0 (+https://mamoru.lol)' }
const DAY_S = 86_400
const META = '_refresh' // price_refresh row id

const dayOf = (s: number) => new Date(s * 1000).toISOString().slice(0, 10)
const startOf = (day: string) => Date.parse(`${day}T00:00:00.000Z`) / 1000
const addDays = (day: string, n: number) => dayOf(startOf(day) + n * DAY_S)

/** Every asset's prices from `fromDay` on, by day. A table not migrated yet reads as no prices. */
export async function readPrices(db: Db, fromDay: string): Promise<Map<string, Map<string, number>>> {
  const out = new Map<string, Map<string, number>>()
  let rows: { asset: string; day: string; usd: number }[] = []
  try {
    rows = (await db.prepare('SELECT asset, day, usd FROM price_daily WHERE day >= ? ORDER BY asset, day').bind(fromDay).all<{ asset: string; day: string; usd: number }>()).results
  } catch (e) {
    if (!/no such table/i.test(e instanceof Error ? e.message : String(e))) throw e
  }
  for (const r of rows) {
    const m = out.get(r.asset) ?? new Map<string, number>()
    m.set(r.day, r.usd)
    out.set(r.asset, m)
  }
  return out
}

type ChartBody = { coins?: Record<string, { prices?: { timestamp?: number; price?: number }[] }> }
type CurrentBody = { coins?: Record<string, { price?: number; timestamp?: number }> }
type Row = { asset: string; day: string; usd: number; at: number }

const good = (p: unknown): p is number => typeof p === 'number' && Number.isFinite(p) && p > 0

/** The closed days `from`..`to` that lack a close for some asset, as runs of consecutive days. */
export async function missingRuns(db: Db, from: string, to: string): Promise<{ from: string; to: string }[]> {
  if (from > to) return []
  const rows = (await db.prepare("SELECT day, COUNT(*) AS n FROM price_daily WHERE source = 'llama:chart' AND day >= ? AND day <= ? GROUP BY day").bind(from, to).all<{ day: string; n: number }>()).results
  const full = new Set(rows.filter((r) => r.n >= ASSETS.length).map((r) => r.day))
  const runs: { from: string; to: string }[] = []
  for (let d = from; d <= to; d = addDays(d, 1)) {
    if (full.has(d)) continue
    const last = runs.at(-1)
    if (last && addDays(last.to, 1) === d) last.to = d
    else runs.push({ from: d, to: d })
  }
  return runs
}

/** Closes of `from`..`to` (at most CHART_DAYS_MAX days) of every asset, from DefiLlama's daily chart. */
async function chartChunk(fetcher: Fetcher, from: string, to: string): Promise<Row[]> {
  const span = Math.round((startOf(to) - startOf(from)) / DAY_S) + 1
  // A day's close is the point at 00:00 UTC of the next day.
  const url = `${LLAMA}/chart/${Object.values(PRICE_COINS).join(',')}?start=${startOf(from) + DAY_S}&span=${span}&period=1d`
  const res = await fetcher(url, { headers: UA })
  if (!res.ok) throw new Error(`price chart ${res.status}`)
  const body = (await res.json()) as ChartBody
  const out: Row[] = []
  for (const asset of ASSETS) {
    for (const p of body.coins?.[PRICE_COINS[asset]]?.prices ?? []) {
      if (!good(p.price) || typeof p.timestamp !== 'number') continue
      const day = dayOf(Math.round(p.timestamp / DAY_S) * DAY_S - DAY_S)
      if (day >= from && day <= to) out.push({ asset, day, usd: p.price, at: p.timestamp })
    }
  }
  return out
}

// A close always wins over a live quote; a live quote only replaces an older live quote, never a close.
const PUT_CLOSE = "INSERT INTO price_daily (asset, day, usd, source, price_at, updated_at) VALUES (?, ?, ?, 'llama:chart', ?, ?) ON CONFLICT (asset, day) DO UPDATE SET usd = excluded.usd, source = excluded.source, price_at = excluded.price_at, updated_at = excluded.updated_at"
const PUT_QUOTE = "INSERT INTO price_daily (asset, day, usd, source, price_at, updated_at) VALUES (?, ?, ?, 'llama:current', ?, ?) ON CONFLICT (asset, day) DO UPDATE SET usd = excluded.usd, price_at = excluded.price_at, updated_at = excluded.updated_at WHERE price_daily.source = 'llama:current' AND excluded.price_at > price_daily.price_at"

async function meta(db: Db): Promise<{ chart_ok_at: string | null; quote_ok_at: string | null }> {
  return (await db.prepare('SELECT chart_ok_at, quote_ok_at FROM price_refresh WHERE id = ?').bind(META).first<{ chart_ok_at: string | null; quote_ok_at: string | null }>()) ?? { chart_ok_at: null, quote_ok_at: null }
}
const mark = (db: Db, col: 'chart_ok_at' | 'quote_ok_at', at: string): DbStatement =>
  db.prepare(`INSERT INTO price_refresh (id, ${col}) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET ${col} = excluded.${col}`).bind(META, at)

const recent = (at: string | null, now: Date) => at !== null && now.getTime() - Date.parse(at) < REFRESH_EVERY_MS

/**
 * Brings `price_daily` up to `now` (see the header). Returns the rows written. Each part fails on its own: the first
 * error is thrown after the other part ran, so the caller (worker.ts) logs it and the next tick tries again.
 */
export async function refreshPrices(db: Db, fetcher: Fetcher, now: Date): Promise<number> {
  const at = now.toISOString()
  const today = at.slice(0, 10)
  const m = await meta(db)
  let written = 0
  let failure: unknown = null

  // Closes: the gaps, a chunk at a time, each written as it arrives.
  if (!recent(m.chart_ok_at, now)) {
    try {
      const chunks: { from: string; to: string }[] = []
      for (const run of await missingRuns(db, BACKFILL_FROM, addDays(today, -1)))
        for (let d = run.from; d <= run.to; d = addDays(d, CHART_DAYS_MAX)) chunks.push({ from: d, to: addDays(d, CHART_DAYS_MAX - 1) < run.to ? addDays(d, CHART_DAYS_MAX - 1) : run.to })
      for (const ch of chunks.slice(0, CHART_REQUESTS_MAX)) {
        const rows = await chartChunk(fetcher, ch.from, ch.to)
        if (rows.length) await db.batch(rows.map((r) => db.prepare(PUT_CLOSE).bind(r.asset, r.day, r.usd, r.at, at)))
        written += rows.length
      }
      // A backfill cut at CHART_REQUESTS_MAX goes on at the next tick; otherwise wait the hour.
      if (chunks.length <= CHART_REQUESTS_MAX) await mark(db, 'chart_ok_at', at).run()
    } catch (e) {
      failure = e
    }
  }

  // Live quote: on the day of its own timestamp, never over a close, never over a newer quote.
  if (!recent(m.quote_ok_at, now)) {
    try {
      const res = await fetcher(`${LLAMA}/prices/current/${Object.values(PRICE_COINS).join(',')}`, { headers: UA })
      if (!res.ok) throw new Error(`price current ${res.status}`)
      const body = (await res.json()) as CurrentBody
      const nowS = Math.floor(now.getTime() / 1000)
      const rows: Row[] = []
      for (const asset of ASSETS) {
        const q = body.coins?.[PRICE_COINS[asset]]
        if (!q || !good(q.price) || typeof q.timestamp !== 'number' || q.timestamp > nowS + 300 || nowS - q.timestamp > QUOTE_MAX_AGE_S) continue
        rows.push({ asset, day: dayOf(q.timestamp), usd: q.price, at: q.timestamp })
      }
      if (rows.length) {
        await db.batch([...rows.map((r) => db.prepare(PUT_QUOTE).bind(r.asset, r.day, r.usd, r.at, at)), ...(rows.length === ASSETS.length ? [mark(db, 'quote_ok_at', at)] : [])])
        written += rows.length
      }
    } catch (e) {
      failure ??= e
    }
  }
  if (failure) throw failure
  return written
}
