import { describe, expect, test } from 'bun:test'
import { BACKFILL_FROM, CHART_DAYS_MAX, readPrices, refreshPrices, type Fetcher } from '../../src/api/prices/store.ts'
import { runPriceStore, runYieldLedger, tickFlags } from '../../src/worker.ts'
import type { Env } from '../../src/api/env.ts'
import { memoryD1 } from './d1.ts'

// otto/mamoru#519: Mamoru's daily price store. A fake DefiLlama that behaves like the real one where it matters: the
// chart answers one point per coin and 00:00 UTC (ETH = 2,000 + day index, BTC = 60,000 + day index) and refuses more
// than 500 points (HTTP 400); `current` answers 2,500 / 70,000 at `quoteAt`. `skip` drops chart days; `down` fails a path.
const DAY = 86_400
const D0 = Date.parse(`${BACKFILL_FROM}T00:00:00Z`) / 1000
const idx = (s: number) => Math.round((s - D0) / DAY)
const dayAt = (s: number) => new Date(s * 1000).toISOString().slice(0, 10)
function llama(opts: { quoteAt?: () => number; skip?: Set<string>; down?: { chart?: boolean; current?: boolean } } = {}) {
  const calls: string[] = []
  const fetcher: Fetcher = async (url) => {
    calls.push(url)
    const u = new URL(url)
    if (u.pathname.startsWith('/prices/current/')) {
      if (opts.down?.current) return new Response('rate limited', { status: 429 })
      const ts = opts.quoteAt?.() ?? Math.floor(Date.now() / 1000)
      return Response.json({ coins: { 'coingecko:ethereum': { price: 2500, timestamp: ts }, 'coingecko:bitcoin': { price: 70_000, timestamp: ts } } })
    }
    if (opts.down?.chart) return new Response('down', { status: 503 })
    const start = Number(u.searchParams.get('start'))
    const span = Number(u.searchParams.get('span'))
    if (span * 2 > 500) return Response.json({ message: 'too many points' }, { status: 400 })
    const pts = (base: number) =>
      Array.from({ length: span }, (_, i) => start + i * DAY)
        .filter((ts) => !opts.skip?.has(dayAt(ts - DAY)))
        .map((ts) => ({ timestamp: ts, price: base + idx(ts) }))
    return Response.json({ coins: { 'coingecko:ethereum': { prices: pts(2000) }, 'coingecko:bitcoin': { prices: pts(60_000) } } })
  }
  return { fetcher, calls }
}
const at = (iso: string) => new Date(iso)
const secs = (iso: string) => Math.floor(Date.parse(iso) / 1000)
const row = (db: ReturnType<typeof memoryD1>, asset: string, day: string) => db.raw.query(`SELECT usd, source FROM price_daily WHERE asset = ? AND day = ?`).get(asset, day) as { usd: number; source: string } | null
const closes = (db: ReturnType<typeof memoryD1>) => (db.raw.query(`SELECT COUNT(*) AS n FROM price_daily WHERE source = 'llama:chart'`).get() as { n: number }).n

describe('price store (otto/mamoru#519)', () => {
  test('first run backfills every closed day from BACKFILL_FROM; the live quote is on its own day', async () => {
    const db = memoryD1()
    const now = at('2026-08-11T15:00:00Z')
    const { fetcher, calls } = llama({ quoteAt: () => secs('2026-08-11T14:58:00Z') })
    await refreshPrices(db, fetcher, now)
    const p = await readPrices(db, BACKFILL_FROM)
    // A day's close is the next day's 00:00 point: 08-01 is index 1.
    expect(p.get('ETH')!.get('2026-08-01')).toBe(2001)
    expect(p.get('BTC')!.get('2026-08-10')).toBe(60_010)
    expect(p.get('ETH')!.get('2026-08-11')).toBe(2500)
    expect(closes(db)).toBe(20)
    expect(calls.filter((c) => c.includes('/chart/')).length).toBe(1)
  })

  test('review #530 (1): a backfill longer than DefiLlama takes in one request is chunked and progresses', async () => {
    const db = memoryD1()
    const { fetcher, calls } = llama()
    // 400 closed days: one request would be 800 points (refused); two chunks of at most CHART_DAYS_MAX days each.
    const now = new Date((D0 + 400 * DAY + 3600) * 1000)
    await refreshPrices(db, fetcher, now)
    expect(closes(db)).toBe(800)
    const spans = calls.filter((c) => c.includes('/chart/')).map((c) => Number(new URL(c).searchParams.get('span')))
    expect(spans.every((s) => s <= CHART_DAYS_MAX && s * 2 <= 500)).toBe(true)
    expect(spans.reduce((a, b) => a + b, 0)).toBe(400)
  })

  test('review #530 (2): a gap in a successful answer is fetched again later, by itself', async () => {
    const db = memoryD1()
    const skip = new Set(['2026-08-04', '2026-08-05'])
    const { fetcher, calls } = llama({ skip })
    await refreshPrices(db, fetcher, at('2026-08-11T15:00:00Z'))
    expect(row(db, 'BTC', '2026-08-04')).toBeNull()
    skip.clear() // upstream fills it
    calls.length = 0
    await refreshPrices(db, fetcher, at('2026-08-11T16:05:00Z'))
    expect(row(db, 'BTC', '2026-08-04')!.usd).toBe(60_004)
    const chart = calls.filter((c) => c.includes('/chart/'))
    expect(chart.length).toBe(1)
    expect(new URL(chart[0]!).searchParams.get('span')).toBe('2')
    expect(new URL(chart[0]!).searchParams.get('start')).toBe(String(secs('2026-08-05T00:00:00Z')))
  })

  test('review #530 (3): a live quote failure keeps the closes; the next tick asks only for the quote', async () => {
    const db = memoryD1()
    const down = { current: true }
    const { fetcher, calls } = llama({ down, quoteAt: () => secs('2026-08-11T15:09:00Z') })
    await expect(refreshPrices(db, fetcher, at('2026-08-11T15:00:00Z'))).rejects.toThrow('429')
    expect(closes(db)).toBe(20)
    calls.length = 0
    down.current = false
    await refreshPrices(db, fetcher, at('2026-08-11T15:10:00Z'))
    expect(calls.map((c) => new URL(c).pathname.split('/')[1])).toEqual(['prices'])
    expect(row(db, 'ETH', '2026-08-11')!.source).toBe('llama:current')
    calls.length = 0
    await refreshPrices(db, fetcher, at('2026-08-11T15:20:00Z'))
    expect(calls.length).toBe(0) // both parts succeeded within the hour
  })

  test('review #530 (4): a quote stamped after midnight goes on the new day and never replaces a close; an older quote never replaces a newer one', async () => {
    const db = memoryD1()
    let quoteAt = secs('2026-08-12T00:00:30Z')
    const { fetcher } = llama({ quoteAt: () => quoteAt })
    // A 23:59:50 run whose quote answers at 00:00:30: the quote is the 12th's, the 11th stays without a live price.
    await refreshPrices(db, fetcher, at('2026-08-11T23:59:50Z'))
    expect(row(db, 'ETH', '2026-08-12')!.source).toBe('llama:current')
    expect(row(db, 'ETH', '2026-08-11')).toBeNull()
    // The 11th's close arrives; a late quote stamped on the 11th must not replace it.
    await refreshPrices(db, fetcher, at('2026-08-12T01:30:00Z'))
    expect(row(db, 'ETH', '2026-08-11')).toEqual({ usd: 2011, source: 'llama:chart' })
    quoteAt = secs('2026-08-11T23:59:00Z')
    await refreshPrices(db, fetcher, at('2026-08-12T02:40:00Z'))
    expect(row(db, 'ETH', '2026-08-11')).toEqual({ usd: 2011, source: 'llama:chart' })
    // A newer quote on the 12th replaces the older one; an older one does not.
    db.raw.exec(`UPDATE price_daily SET usd = 2400, price_at = ${secs('2026-08-12T03:00:00Z')} WHERE asset = 'ETH' AND day = '2026-08-12'`)
    quoteAt = secs('2026-08-12T02:00:00Z')
    await refreshPrices(db, fetcher, at('2026-08-12T03:50:00Z'))
    expect(row(db, 'ETH', '2026-08-12')!.usd).toBe(2400)
    quoteAt = secs('2026-08-12T04:55:00Z')
    await refreshPrices(db, fetcher, at('2026-08-12T05:00:00Z'))
    expect(row(db, 'ETH', '2026-08-12')!.usd).toBe(2500)
  })

  test('a chart failure throws, writes nothing, and is retried at the next tick', async () => {
    const db = memoryD1()
    const down = { chart: true }
    const { fetcher, calls } = llama({ down })
    await expect(refreshPrices(db, fetcher, at('2026-08-11T15:00:00Z'))).rejects.toThrow('503')
    expect(closes(db)).toBe(0)
    down.chart = false
    calls.length = 0
    await refreshPrices(db, fetcher, at('2026-08-11T15:10:00Z'))
    expect(closes(db)).toBe(20)
  })

  test('the cron keeps the store only while vs_benchmarks is on for anyone', async () => {
    const db = memoryD1()
    const env = { DB: db } as Env
    const { fetcher, calls } = llama()
    await runPriceStore(env, fetcher, at('2026-08-11T15:00:00Z'))
    expect(calls.length).toBe(0)
    db.raw.query(`INSERT INTO ops_flag_changes (flag, enabled, author, reason, created_at, accounts) VALUES ('vs_benchmarks', 1, 'ot', 'test', '2026-08-11T00:00:00Z', 'base-u1')`).run()
    await runPriceStore(env, fetcher, at('2026-08-11T15:00:00Z'))
    expect(calls.length).toBe(2)
  })

  test('review #530 (7): one tick reads the flags once, shared by the yield ledger and the price store', async () => {
    const db = memoryD1()
    let flagReads = 0
    const prepare = db.prepare
    db.prepare = (sql: string) => {
      if (sql.includes('ops_flag_changes')) flagReads++
      return prepare(sql)
    }
    const env = { DB: db, OPERATOR_URL: 'https://op.test', OPERATOR_SECRET: 's' } as Env
    const flags = tickFlags(env)
    await runYieldLedger(env, async () => new Response('no', { status: 503 }), flags)
    await runPriceStore(env, llama().fetcher, at('2026-08-11T15:00:00Z'), flags)
    expect(flagReads).toBe(1)
  })
})
