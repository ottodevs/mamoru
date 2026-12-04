// otto/mamoru#519: Mamoru's own daily price history (D1 `price_daily`), the one place the Portfolio's benchmarks read a
// price. The app Worker's cron keeps it (refreshPrices): a backfill from BACKFILL_FROM on the first run, then at most once
// an hour the closed days still missing and today's latest price. Every account reads the same rows (readPrices); no
// account ever fetches a price. Source: DefiLlama's coins API (free, no key; the app already reads DefiLlama yields).
//
// A day's row is the asset's USD close of that UTC day: DefiLlama's daily point at 00:00 UTC of the next day. Today's row
// is the latest price (`llama:current`), rewritten until the day closes; the first refresh after midnight writes the
// closed day from the chart over it.
import type { Db } from '../env.ts'

export type Fetcher = (input: string, init?: RequestInit) => Promise<Response>
export type PriceAsset = 'ETH' | 'BTC'
/** DefiLlama coin ids. USDC is not stored: it is 1. */
export const PRICE_COINS: Record<PriceAsset, string> = { ETH: 'coingecko:ethereum', BTC: 'coingecko:bitcoin' }
/** Before the first Mamoru account; every flow and every value day is after it. */
export const BACKFILL_FROM = '2026-08-01'
/** A refresh within this long of the last one is skipped (the cron ticks every 10 minutes). */
export const REFRESH_EVERY_MS = 60 * 60 * 1000
/** DefiLlama's chart answers up to this many points per call. */
const SPAN_MAX = 300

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

const good = (p: unknown): p is number => typeof p === 'number' && Number.isFinite(p) && p > 0

/** Closes of `from`..`to` (UTC days, inclusive) of every asset, from DefiLlama's daily chart. */
async function closes(fetcher: Fetcher, from: string, to: string): Promise<{ asset: PriceAsset; day: string; usd: number }[]> {
  const out: { asset: PriceAsset; day: string; usd: number }[] = []
  for (let d = from; d <= to; d = addDays(d, SPAN_MAX)) {
    const last = addDays(d, SPAN_MAX - 1) < to ? addDays(d, SPAN_MAX - 1) : to
    const span = Math.round((startOf(last) - startOf(d)) / DAY_S) + 1
    // A day's close is the point at 00:00 UTC of the next day.
    const url = `${LLAMA}/chart/${Object.values(PRICE_COINS).join(',')}?start=${startOf(d) + DAY_S}&span=${span}&period=1d`
    const res = await fetcher(url, { headers: UA })
    if (!res.ok) throw new Error(`price chart ${res.status}`)
    const body = (await res.json()) as ChartBody
    for (const [asset, coin] of Object.entries(PRICE_COINS) as [PriceAsset, string][]) {
      for (const p of body.coins?.[coin]?.prices ?? []) {
        if (!good(p.price) || typeof p.timestamp !== 'number') continue
        const day = dayOf(Math.round(p.timestamp / DAY_S) * DAY_S - DAY_S)
        if (day >= d && day <= last) out.push({ asset, day, usd: p.price })
      }
    }
  }
  return out
}

/**
 * Brings `price_daily` up to `now`: the closed days missing since each asset's last closed row (since BACKFILL_FROM on
 * the first run), then today's latest price. Skipped when today's row is younger than REFRESH_EVERY_MS. Returns the rows
 * written. Throws on an upstream failure; the caller (worker.ts) logs it and the next tick tries again.
 */
export async function refreshPrices(db: Db, fetcher: Fetcher, now: Date): Promise<number> {
  const today = now.toISOString().slice(0, 10)
  const yesterday = addDays(today, -1)
  const fresh = await db.prepare('SELECT MIN(updated_at) AS at, COUNT(*) AS n FROM price_daily WHERE day = ?').bind(today).first<{ at: string | null; n: number }>()
  if (fresh && fresh.n === Object.keys(PRICE_COINS).length && fresh.at && now.getTime() - Date.parse(fresh.at) < REFRESH_EVERY_MS) return 0
  const lastClosed = await db.prepare("SELECT MIN(d) AS d FROM (SELECT MAX(day) AS d FROM price_daily WHERE source = 'llama:chart' GROUP BY asset HAVING COUNT(*) > 0)").first<{ d: string | null }>()
  const known = (await db.prepare("SELECT COUNT(DISTINCT asset) AS n FROM price_daily WHERE source = 'llama:chart'").first<{ n: number }>())?.n ?? 0
  const from = known === Object.keys(PRICE_COINS).length && lastClosed?.d ? addDays(lastClosed.d, 1) : BACKFILL_FROM
  const at = now.toISOString()
  const rows: { asset: string; day: string; usd: number; source: string }[] = []
  if (from <= yesterday) for (const r of await closes(fetcher, from, yesterday)) rows.push({ ...r, source: 'llama:chart' })
  const res = await fetcher(`${LLAMA}/prices/current/${Object.values(PRICE_COINS).join(',')}`, { headers: UA })
  if (!res.ok) throw new Error(`price current ${res.status}`)
  const body = (await res.json()) as CurrentBody
  for (const [asset, coin] of Object.entries(PRICE_COINS)) {
    const p = body.coins?.[coin]?.price
    if (good(p)) rows.push({ asset, day: today, usd: p, source: 'llama:current' })
  }
  if (!rows.length) return 0
  const put = 'INSERT INTO price_daily (asset, day, usd, source, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (asset, day) DO UPDATE SET usd = excluded.usd, source = excluded.source, updated_at = excluded.updated_at'
  await db.batch(rows.map((r) => db.prepare(put).bind(r.asset, r.day, r.usd, r.source, at)))
  return rows.length
}
