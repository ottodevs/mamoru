// otto/mamoru#519: Mamoru's own daily price history (D1 `price_daily`), the one place the Portfolio's benchmarks read a
// price. The app Worker's cron keeps it (refreshPrices); every account reads the same rows (readPrices); no account ever
// fetches a price. Source: DefiLlama's coins API (free, no key; the app already reads DefiLlama yields).
//
// A closed day's row is the asset's USD close of that UTC day: DefiLlama's daily point at 00:00 UTC of the next day
// (`llama:chart`). A live quote (`llama:current`) is stored on the UTC day of its own timestamp, never over a close, and
// only over an older live quote. Two parts, each committed on its own (review of #530):
// - closes: every closed day from BACKFILL_FROM to yesterday that has no close for some asset is a gap. The gaps are
//   fetched as runs of days, at most CHART_DAYS_MAX days per request (DefiLlama refuses more than 500 points; two coins)
//   and at most CHART_REQUESTS_MAX requests per run, newest days first, each chunk written as it arrives, so a long
//   backfill makes progress and a gap upstream fills later is fetched again. A day an answer still lacks backs off
//   (price_gap: 2 h, doubling, at most a week), so days upstream never has cannot take the requests of the others. After a run that succeeded the next is at least REFRESH_EVERY_MS
//   later (a day upstream never has is asked for once an hour, not every tick); a failed run is retried on the next tick.
// - the live quote, per asset: at most once per REFRESH_EVERY_MS after a run that wrote that asset's quote on today;
//   otherwise next tick. A chart chunk that fails backs off its days like a gap and the run goes on to older gaps.
import type { Db, DbStatement } from '../env.ts'

export type Fetcher = (input: string, init?: RequestInit) => Promise<Response>
export type PriceAsset = 'ETH' | 'BTC' | 'MON'
/** DefiLlama coin ids. USDC is not stored: it is 1. */
export const PRICE_COINS: Record<PriceAsset, string> = { ETH: 'coingecko:ethereum', BTC: 'coingecko:bitcoin', MON: 'coingecko:monad' }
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

/** The closed days `from`..`to` with a close for every asset. */
async function fullDays(db: Db, from: string, to: string): Promise<Set<string>> {
  const rows = (await db.prepare("SELECT day, COUNT(*) AS n FROM price_daily WHERE source = 'llama:chart' AND day >= ? AND day <= ? GROUP BY day").bind(from, to).all<{ day: string; n: number }>()).results
  return new Set(rows.filter((r) => r.n >= ASSETS.length).map((r) => r.day))
}

/**
 * The closed days `from`..`to` that lack a close for some asset, as runs of consecutive days, oldest first. A day
 * upstream did not have when it was last asked (price_gap) is left out until its `retry_at` (review #530 r2: a day
 * upstream never has must not take the requests of the days it does have).
 */
export async function missingRuns(db: Db, from: string, to: string, now: Date = new Date()): Promise<{ from: string; to: string }[]> {
  if (from > to) return []
  const full = await fullDays(db, from, to)
  const waiting = new Set((await db.prepare('SELECT day FROM price_gap WHERE retry_at > ?').bind(now.toISOString()).all<{ day: string }>()).results.map((r) => r.day))
  const runs: { from: string; to: string }[] = []
  for (let d = from; d <= to; d = addDays(d, 1)) {
    if (full.has(d) || waiting.has(d)) continue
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
const PUT_GAP = `INSERT INTO price_gap (day, tries, retry_at) VALUES (?, 1, strftime('%Y-%m-%dT%H:%M:%fZ', ?, '+2 hours'))
  ON CONFLICT (day) DO UPDATE SET tries = price_gap.tries + 1, retry_at = strftime('%Y-%m-%dT%H:%M:%fZ', ?, '+' || MIN(168, 2 << MIN(price_gap.tries, 7)) || ' hours')`
const PUT_QUOTE = "INSERT INTO price_daily (asset, day, usd, source, price_at, updated_at) VALUES (?, ?, ?, 'llama:current', ?, ?) ON CONFLICT (asset, day) DO UPDATE SET usd = excluded.usd, price_at = excluded.price_at, updated_at = excluded.updated_at WHERE price_daily.source = 'llama:current' AND excluded.price_at > price_daily.price_at"

/** When each part last succeeded: 'chart', and 'quote:<asset>' per asset (review #530 r3: one asset's quote is not another's). */
async function meta(db: Db): Promise<Map<string, string>> {
  return new Map((await db.prepare('SELECT id, ok_at FROM price_refresh').all<{ id: string; ok_at: string }>()).results.map((r) => [r.id, r.ok_at]))
}
const mark = (db: Db, id: string, at: string): DbStatement => db.prepare('INSERT INTO price_refresh (id, ok_at) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET ok_at = excluded.ok_at').bind(id, at)

const recent = (at: string | undefined, now: Date) => at !== undefined && now.getTime() - Date.parse(at) < REFRESH_EVERY_MS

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
  if (!recent(m.get('chart'), now)) {
    try {
      // Newest first: the days a benchmark needs soonest (today's flows, the last week) never wait behind old gaps.
      const chunks: { from: string; to: string }[] = []
      for (const run of (await missingRuns(db, BACKFILL_FROM, addDays(today, -1), now)).reverse())
        for (let e = run.to; e >= run.from; e = addDays(e, -CHART_DAYS_MAX)) chunks.push({ from: addDays(e, -(CHART_DAYS_MAX - 1)) > run.from ? addDays(e, -(CHART_DAYS_MAX - 1)) : run.from, to: e })
      let chunkFailed = false
      for (const ch of chunks.slice(0, CHART_REQUESTS_MAX)) {
        let rows: Row[] = []
        try {
          rows = await chartChunk(fetcher, ch.from, ch.to)
        } catch (e) {
          // Review #530 r3: a chunk that fails backs off like a day upstream lacks, and the loop goes on to older gaps.
          failure ??= e
          chunkFailed = true
        }
        if (rows.length) await db.batch(rows.map((r) => db.prepare(PUT_CLOSE).bind(r.asset, r.day, r.usd, r.at, at)))
        written += rows.length
        // A day the answer still lacks waits before it is asked again (2 h, doubling, at most a week); a filled one is cleared.
        const full = await fullDays(db, ch.from, ch.to)
        const gaps: DbStatement[] = []
        for (let d = ch.from; d <= ch.to; d = addDays(d, 1)) gaps.push(full.has(d) ? db.prepare('DELETE FROM price_gap WHERE day = ?').bind(d) : db.prepare(PUT_GAP).bind(d, at, at))
        await db.batch(gaps)
      }
      // A backfill cut at CHART_REQUESTS_MAX, or a chunk that failed, goes on at the next tick; otherwise wait the hour.
      if (chunks.length <= CHART_REQUESTS_MAX && !chunkFailed) await mark(db, 'chart', at).run()
    } catch (e) {
      failure ??= e
    }
  }

  // Live quote: on the day of its own timestamp, never over a close, never over a newer quote.
  const stale = ASSETS.filter((a) => !recent(m.get(`quote:${a}`), now))
  if (stale.length) {
    try {
      const res = await fetcher(`${LLAMA}/prices/current/${Object.values(PRICE_COINS).join(',')}`, { headers: UA })
      if (!res.ok) throw new Error(`price current ${res.status}`)
      const body = (await res.json()) as CurrentBody
      const nowS = Math.floor(now.getTime() / 1000)
      const rows: Row[] = []
      for (const asset of stale) {
        const q = body.coins?.[PRICE_COINS[asset]]
        if (!q || !good(q.price) || typeof q.timestamp !== 'number' || q.timestamp > nowS + 300 || nowS - q.timestamp > QUOTE_MAX_AGE_S) continue
        rows.push({ asset, day: dayOf(q.timestamp), usd: q.price, at: q.timestamp })
      }
      if (rows.length) await db.batch(rows.map((r) => db.prepare(PUT_QUOTE).bind(r.asset, r.day, r.usd, r.at, at)))
      // Success only when this run wrote a quote on today (review #530 r2): quotes stamped before midnight, kept off
      // yesterday's closes, leave today without a price, so the next tick asks again.
      // Per asset (review #530 r3): only an asset whose quote landed on today is done for the hour.
      const wrote = (await db.prepare("SELECT asset FROM price_daily WHERE day = ? AND source = 'llama:current' AND updated_at = ?").bind(today, at).all<{ asset: string }>()).results.map((r) => r.asset)
      written += wrote.length
      if (wrote.length) await db.batch(wrote.map((a) => mark(db, `quote:${a}`, at)))
    } catch (e) {
      failure ??= e
    }
  }
  if (failure) throw failure
  return written
}
