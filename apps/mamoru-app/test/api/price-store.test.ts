import { describe, expect, test } from 'bun:test'
import { BACKFILL_FROM, readPrices, refreshPrices, type Fetcher } from '../../src/api/prices/store.ts'
import { runPriceStore } from '../../src/worker.ts'
import type { Env } from '../../src/api/env.ts'
import { memoryD1 } from './d1.ts'

// otto/mamoru#519: Mamoru's daily price store. A fake DefiLlama: the chart answers a price per 00:00 UTC point (ETH =
// 2,000 + day index, BTC = 60,000 + day index), `current` answers 2,500 / 70,000.
const DAY = 86_400
const idx = (s: number) => Math.round((s - Date.parse(`${BACKFILL_FROM}T00:00:00Z`) / 1000) / DAY)
function llama() {
  const calls: string[] = []
  const fetcher: Fetcher = async (url) => {
    calls.push(url)
    const u = new URL(url)
    if (u.pathname.startsWith('/prices/current/')) return Response.json({ coins: { 'coingecko:ethereum': { price: 2500, timestamp: 1 }, 'coingecko:bitcoin': { price: 70_000, timestamp: 1 } } })
    const start = Number(u.searchParams.get('start'))
    const span = Number(u.searchParams.get('span'))
    const pts = (base: number) => Array.from({ length: span }, (_, i) => ({ timestamp: start + i * DAY, price: base + idx(start + i * DAY) }))
    return Response.json({ coins: { 'coingecko:ethereum': { prices: pts(2000) }, 'coingecko:bitcoin': { prices: pts(60_000) } } })
  }
  return { fetcher, calls }
}

describe('price store (otto/mamoru#519)', () => {
  test('first run backfills every closed day from BACKFILL_FROM, and today is the latest price', async () => {
    const db = memoryD1()
    const { fetcher, calls } = llama()
    const now = new Date('2026-08-11T15:00:00Z')
    expect(await refreshPrices(db, fetcher, now)).toBe(2 * 10 + 2) // 08-01..08-10 closed, plus today
    const p = await readPrices(db, BACKFILL_FROM)
    // A day's close is the next day's 00:00 point: 08-01 is index 1.
    expect(p.get('ETH')!.get('2026-08-01')).toBe(2001)
    expect(p.get('BTC')!.get('2026-08-10')).toBe(60_010)
    expect(p.get('ETH')!.get('2026-08-11')).toBe(2500)
    expect(calls.filter((c) => c.includes('/chart/')).length).toBe(1)
  })

  test('within the hour nothing is fetched; later only the days still missing and today', async () => {
    const db = memoryD1()
    const { fetcher, calls } = llama()
    await refreshPrices(db, fetcher, new Date('2026-08-11T15:00:00Z'))
    expect(await refreshPrices(db, fetcher, new Date('2026-08-11T15:30:00Z'))).toBe(0)
    expect(calls.length).toBe(2)
    // Next day: 08-11 closes (the chart replaces the latest price written for it) and 08-12 is today.
    expect(await refreshPrices(db, fetcher, new Date('2026-08-12T01:00:00Z'))).toBe(4)
    const chart = calls.filter((c) => c.includes('/chart/')).at(-1)!
    expect(new URL(chart).searchParams.get('span')).toBe('1')
    const p = await readPrices(db, '2026-08-11')
    expect(p.get('ETH')!.get('2026-08-11')).toBe(2011)
    const src = db.raw.query(`SELECT source FROM price_daily WHERE asset = 'ETH' AND day = '2026-08-11'`).get() as { source: string }
    expect(src.source).toBe('llama:chart')
  })

  test('an upstream failure throws and writes nothing', async () => {
    const db = memoryD1()
    await expect(refreshPrices(db, async () => new Response('down', { status: 503 }), new Date('2026-08-11T15:00:00Z'))).rejects.toThrow('503')
    expect((await readPrices(db, BACKFILL_FROM)).size).toBe(0)
  })

  test('the cron keeps the store only while vs_benchmarks is on for anyone', async () => {
    const db = memoryD1()
    const env = { DB: db } as Env
    const { fetcher, calls } = llama()
    await runPriceStore(env, fetcher, new Date('2026-08-11T15:00:00Z'))
    expect(calls.length).toBe(0)
    db.raw.query(`INSERT INTO ops_flag_changes (flag, enabled, author, reason, created_at, accounts) VALUES ('vs_benchmarks', 1, 'ot', 'test', '2026-08-11T00:00:00Z', 'base-u1')`).run()
    await runPriceStore(env, fetcher, new Date('2026-08-11T15:00:00Z'))
    expect(calls.length).toBe(2)
  })
})
