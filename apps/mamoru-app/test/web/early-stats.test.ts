import { afterEach, describe, expect, test } from 'bun:test'
import type { StatsView } from '@mamoru/domain'
import { EARLY_STATS_MAX_MS, earlyStats, earlyStatsView } from '../../src/web/api/client.ts'
import { ownCall } from '../own-call.ts'

// otto/mamoru#595: index.html asks for /api/stats as /stats starts; the app takes that answer once, at its first paint
// when it is already here, else at its first Stats read.
type Early = { at: number; res: Promise<StatsView | null>; view?: StatsView | null }
const g = globalThis as { __mamoruStats?: Early; fetch: typeof fetch }
const realFetch = g.fetch
const view = (from: string) => ({ dataAsOf: null, snapshots: {}, distributions: {}, series: {}, from }) as unknown as StatsView
const fromOf = (v: StatsView | undefined) => (v as unknown as { from: string } | undefined)?.from
let fetched: string[] = []
const fakeFetch = () => {
  fetched = []
  g.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!ownCall(input)) return realFetch(input, init)
    fetched.push(String(input))
    return new Response(JSON.stringify(view('fetch')), { status: 200 })
  }) as typeof fetch
}
afterEach(() => {
  g.fetch = realFetch
  delete g.__mamoruStats
})

describe('early Stats read', () => {
  test('none started: nothing, the read goes out as usual', () => {
    expect(earlyStatsView()).toBeUndefined()
    expect(earlyStats()).toBeUndefined()
  })

  test('already answered as the app starts: the view for the first paint, once', () => {
    const v = view('early')
    g.__mamoruStats = { at: 1_000, res: Promise.resolve(v), view: v }
    expect(fromOf(earlyStatsView(2_000))).toBe('early')
    expect(earlyStatsView(2_000)).toBeUndefined()
    expect(earlyStats(2_000)).toBeUndefined()
  })

  test('still on its way as the app starts: left for the first read, which takes it without a second request', async () => {
    fakeFetch()
    let answer: (v: StatsView) => void = () => {}
    g.__mamoruStats = { at: 1_000, res: new Promise((r) => (answer = r)) }
    expect(earlyStatsView(2_000)).toBeUndefined()
    const read = earlyStats(2_000)
    answer(view('early'))
    expect(fromOf(await read)).toBe('early')
    expect(fetched).toEqual([])
    expect(earlyStats(2_000)).toBeUndefined()
  })

  test('a refused or failed early answer is not served: the read goes out again', async () => {
    fakeFetch()
    g.__mamoruStats = { at: 1_000, res: Promise.resolve(null), view: null }
    expect(earlyStatsView(2_000)).toBeUndefined()
    expect(fromOf(await earlyStats(2_000))).toBe('fetch')
    g.__mamoruStats = { at: 1_000, res: Promise.reject(new Error('offline')) }
    expect(fromOf(await earlyStats(2_000))).toBe('fetch')
    expect(fetched).toEqual(['/api/stats', '/api/stats'])
  })

  test('an early answer older than EARLY_STATS_MAX_MS is dropped', () => {
    const v = view('early')
    g.__mamoruStats = { at: 1_000, res: Promise.resolve(v), view: v }
    expect(earlyStatsView(1_000 + EARLY_STATS_MAX_MS)).toBeUndefined()
    expect(g.__mamoruStats).toBeUndefined()
  })
})
