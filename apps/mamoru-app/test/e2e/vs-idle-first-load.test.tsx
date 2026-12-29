import { describe, expect, test } from 'bun:test'
import { QueryClient, QueryObserver } from '@tanstack/react-query'
import { ApiRequestError } from '../../src/web/api/client.ts'
import { VS_IDLE_MAX_OLD_MS, VS_IDLE_SAY_AGE_MS, vsIdleComing, vsIdleNextChange, vsIdleOldSince, vsIdleQuery, vsIdleShown } from '../../src/web/api/queries.ts'
import { TopRow } from '../../src/web/components/top-row.tsx'
import { vsIdleFixture } from '../../src/web/fixtures/client.ts'
import { render } from './render.ts'

// otto/mamoru#519 (review round 2, Ot on beta): the first load after a reload showed n/a in the pill until two more
// reloads, and n/a everywhere while the figures loaded.

const v = vsIdleFixture()
const fast = (o: ReturnType<typeof vsIdleQuery>) => ({ ...o, retryDelay: () => 1 })

/** Follows the query as the Portfolio does, until `done` or 2 s. */
async function watch(qc: QueryClient, opts: ReturnType<typeof vsIdleQuery>, done: (r: { status: string; data?: unknown }) => boolean) {
  const obs = new QueryObserver(qc, opts as never)
  return await new Promise<{ status: string; data?: unknown; failureCount: number }>((resolve, reject) => {
    const t = setTimeout(() => (unsub(), reject(new Error(`stuck at ${obs.getCurrentResult().status}`))), 2_000)
    const unsub = obs.subscribe((r) => {
      if (done(r)) {
        clearTimeout(t)
        unsub()
        resolve(r)
      }
    })
  })
}

describe('vs. idle on the first load after a reload (#519 round 2)', () => {
  test('the first read fails (the heavy first load), the next answers: the pill gets its figure without a reload', async () => {
    let calls = 0
    const api = { vsIdle: async () => (++calls === 1 ? Promise.reject(new ApiRequestError(503, null)) : v) }
    const qc = new QueryClient()
    const r = await watch(qc, fast(vsIdleQuery(api as never, 'k', true)), (x) => x.status !== 'pending')
    expect(r.status).toBe('success')
    expect(r.data).toEqual(v)
    expect(calls).toBe(2)
    qc.clear()
  })

  test('a 404 is not asked again (it answers the same), so it ends at n/a at once', async () => {
    let calls = 0
    const api = { vsIdle: async () => (++calls, Promise.reject(new ApiRequestError(404, null))) }
    const qc = new QueryClient()
    const r = await watch(qc, fast(vsIdleQuery(api as never, 'k')), (x) => x.status !== 'pending')
    expect(r.status).toBe('error')
    expect(calls).toBe(1)
    qc.clear()
  })

  test('the benchmarks flag arriving keeps the answer on screen while the new read loads (no n/a flash)', async () => {
    let second = false
    const api = { vsIdle: (_k: string, b?: boolean) => (b ? ((second = true), new Promise(() => {})) : Promise.resolve(v)) }
    const qc = new QueryClient()
    const obs = new QueryObserver(qc, vsIdleQuery(api as never, 'k', false) as never)
    const unsub = obs.subscribe(() => {})
    while (obs.getCurrentResult().status !== 'success') await new Promise((r) => setTimeout(r, 5))
    obs.setOptions(vsIdleQuery(api as never, 'k', true) as never)
    await new Promise((r) => setTimeout(r, 10))
    const r = obs.getCurrentResult()
    expect(second).toBe(true)
    expect(r.data).toEqual(v)
    expect(r.isPlaceholderData).toBe(true)
    unsub()
    qc.clear()
  })
})

describe('the top row before its figures (#519 round 2)', () => {
  test('loading with no answer yet: skeletons in the pill and both APRs, no n/a', () => {
    const { html, text } = render(<TopRow v={null} loading total="1,039.16" mamoruAprPct={null} />)
    expect(text).not.toContain('n/a')
    expect(html.split('data-testid="fig-skeleton"').length - 1).toBe(3)
    expect(html).toContain('class="tab-skel-fig tr-sk-pill"')
  })

  test('loaded without the figures: n/a, as /stats says it, and no skeleton', () => {
    const { html, text } = render(<TopRow v={null} total="1,039.16" mamoruAprPct={null} />)
    expect(text.match(/n\/a/g)?.length).toBe(3)
    expect(html).not.toContain('fig-skeleton')
  })

  test('an answer in hand: the figures, never a skeleton, even while it is read again', () => {
    const { html } = render(<TopRow v={v} loading total="1,039.16" mamoruAprPct={null} />)
    expect(html).not.toContain('fig-skeleton')
    expect(html).toContain('data-testid="vs-idle-toggle"')
  })
})

describe('switching the benchmark token (#519 round 2, Ot)', () => {
  test('one vs-idle answer carries every token\'s figures: switching only picks one, never reads again', async () => {
    const { fixtureBenchmarks } = await import('../../src/web/fixtures/client.ts')
    const { benchView, periodView } = await import('../../src/web/components/top-row.tsx')
    const answer = { ...v, benchmarks: fixtureBenchmarks(v) }
    let reads = 0
    const api = { vsIdle: async () => (reads++, answer) }
    const qc = new QueryClient()
    const opts = vsIdleQuery(api as never, 'k', true)
    // The key and the read take no token: the token is the top row's own state, outside the query.
    expect(opts.queryKey).toEqual(['vs-idle', 'k', 'benchmarks'])
    await qc.fetchQuery(opts as never)
    expect(reads).toBe(1)
    const got = qc.getQueryData(opts.queryKey) as typeof answer
    expect(got.benchmarks!.map((b) => b.asset).sort()).toEqual(['BTC', 'ETH', 'mix'])
    // Every token's pill comes from that one answer.
    const p = periodView(got, 'ALL')!
    for (const b of got.benchmarks!) expect(benchView(got, b, p, 'ALL')).not.toBeNull()
    // The top row paints from the answer in hand: no skeleton, no n/a, even while it is read again.
    const { html, text } = render(<TopRow v={got} loading total="1,039.16" mamoruAprPct={null} />)
    expect(html).not.toContain('fig-skeleton')
    expect(text).not.toContain('n/a')
    expect(reads).toBe(1)
    qc.clear()
  })
})

describe('vs-idle query edges (#519 round 2 review)', () => {
  test('a 401/403/404 is polled at the normal pace, not every 15 s; another failure every 15 s', () => {
    const o = vsIdleQuery({ vsIdle: async () => v } as never, 'k')
    const at = (error: unknown) => o.refetchInterval({ state: { status: 'error', error } })
    expect(at(new ApiRequestError(404, null))).toBe(5 * 60_000)
    expect(at(new ApiRequestError(401, null))).toBe(5 * 60_000)
    expect(at(new ApiRequestError(503, null))).toBe(15_000)
    expect(o.refetchInterval({ state: { status: 'success', error: null } })).toBe(5 * 60_000)
  })

  test('another account\'s answer never stands in; the same account\'s does', () => {
    const o = vsIdleQuery({ vsIdle: async () => v } as never, 'k2', true)
    expect(o.placeholderData(v, { queryKey: ['vs-idle', 'k1', 'benchmarks'] })).toBeUndefined()
    expect(o.placeholderData(v, { queryKey: ['vs-idle', 'k2', 'usdc'] })).toBe(v)
  })
})

// otto/mamoru#633: "vs USDC" sometimes missing. A read that fails after one that worked (a poll, or the phone back to the tab
// with its network still waking) leaves the query in `error` with the last good answer in `data`; the page dropped it and
// showed n/a until the next read, 15 s on.
describe('the pill after a failed refetch (#633)', () => {
  test('error with the last good answer in hand: the answer stands; a query that never answered shows nothing', async () => {
    let fail = false
    const api = { vsIdle: async () => (fail ? Promise.reject(new ApiRequestError(503, null)) : v) }
    const qc = new QueryClient()
    const opts = { ...vsIdleQuery(api as never, 'k', true), retry: false as const, refetchInterval: false as const }
    const obs = new QueryObserver(qc, opts as never)
    const unsub = obs.subscribe(() => {})
    while (obs.getCurrentResult().status !== 'success') await new Promise((r) => setTimeout(r, 5))
    fail = true
    await obs.refetch()
    const r = obs.getCurrentResult()
    // The cause: TanStack keeps `data` next to the error, and `isError` is true.
    expect(r.isError).toBe(true)
    expect(r.data).toEqual(v)
    expect(vsIdleShown(r)).toEqual(v)
    // Rendered from what the page now passes, the pill is there, not n/a.
    const { html, text } = render(<TopRow v={vsIdleShown(r) as typeof v | null} loading={false} total="1,039.16" mamoruAprPct={null} />)
    expect(html).toContain('data-testid="vs-idle-toggle"')
    expect(text).not.toContain('n/a')
    unsub()
    qc.clear()
    const never = new QueryClient()
    const o2 = new QueryObserver(never, { ...opts, queryKey: ['vs-idle', 'other', 'usdc'] } as never)
    const u2 = o2.subscribe(() => {})
    await o2.refetch()
    expect(vsIdleShown(o2.getCurrentResult())).toBeNull()
    u2()
    never.clear()
  })
})

describe('how long the last good answer stands (#633)', () => {
  const at = 1_000_000
  const failed = { data: v, isError: true, dataUpdatedAt: at }
  test('while the latest read failed: shown with its age, until the limit; past it, n/a', () => {
    expect(vsIdleShown(failed, at + 60_000)).toEqual(v)
    expect(vsIdleOldSince(failed, at + 60_000)).toBe(new Date(at).toISOString())
    expect(vsIdleShown(failed, at + VS_IDLE_MAX_OLD_MS - 1)).toEqual(v)
    expect(vsIdleShown(failed, at + VS_IDLE_MAX_OLD_MS)).toBeNull()
    expect(vsIdleOldSince(failed, at + VS_IDLE_MAX_OLD_MS)).toBeNull()
  })
  const good = { data: v, isError: false, dataUpdatedAt: at }
  test('offline: the polls pause and none fails, and the answer still says its age after two of them and goes at the limit', () => {
    const paused = { ...good, fetchStatus: 'paused' }
    expect(vsIdleOldSince(paused, at + VS_IDLE_SAY_AGE_MS - 1)).toBeNull()
    expect(vsIdleOldSince(paused, at + VS_IDLE_SAY_AGE_MS)).toBe(new Date(at).toISOString())
    expect(vsIdleShown(paused, at + VS_IDLE_MAX_OLD_MS)).toBeNull()
    expect(vsIdleComing(paused, at + VS_IDLE_MAX_OLD_MS)).toBe(false)
  })
  test('back on the tab, the new read under way: no note for a moment, and skeletons (never n/a) when the old answer is past the limit', () => {
    const back = { ...good, fetchStatus: 'fetching' }
    expect(vsIdleShown(back, at + VS_IDLE_SAY_AGE_MS)).toEqual(v)
    expect(vsIdleOldSince(back, at + VS_IDLE_SAY_AGE_MS)).toBeNull()
    expect(vsIdleComing(back, at + VS_IDLE_SAY_AGE_MS)).toBe(false)
    expect(vsIdleShown(back, at + 4 * VS_IDLE_MAX_OLD_MS)).toBeNull()
    expect(vsIdleComing(back, at + 4 * VS_IDLE_MAX_OLD_MS)).toBe(true)
    // Its first try failed (a bad network): the age is said while it tries again.
    expect(vsIdleOldSince({ ...back, failureCount: 1 }, at + VS_IDLE_SAY_AGE_MS)).toBe(new Date(at).toISOString())
    // That read failed: n/a, and it stays so through its retries.
    expect(vsIdleComing({ ...back, isError: true }, at + 4 * VS_IDLE_MAX_OLD_MS)).toBe(false)
  })
  test("an answer that stands in for a read on its way has no age: it is shown", () => {
    const standIn = { data: v, isError: false, dataUpdatedAt: 0, fetchStatus: 'fetching' }
    expect(vsIdleShown(standIn, at)).toEqual(v)
    expect(vsIdleOldSince(standIn, at)).toBeNull()
    expect(vsIdleNextChange(standIn, at)).toBeNull()
  })
  test('the page looks again when the clock alone changes what it shows, and not before', () => {
    expect(vsIdleNextChange(good, at + 60_000)).toBe(VS_IDLE_SAY_AGE_MS - 60_000)
    expect(vsIdleNextChange(good, at + VS_IDLE_SAY_AGE_MS)).toBe(60_000)
    expect(vsIdleNextChange(failed, at + 90_000)).toBe(30_000)
    expect(vsIdleNextChange(failed, at + VS_IDLE_MAX_OLD_MS - 10_000)).toBe(10_000)
    expect(vsIdleNextChange(failed, at + VS_IDLE_MAX_OLD_MS)).toBeNull()
    expect(vsIdleNextChange({ data: undefined }, at)).toBeNull()
  })
  test('several failures in a row, then a read that answers: the note goes', async () => {
    let calls = 0
    const api = { vsIdle: async () => (++calls <= 1 || calls > 5 ? v : Promise.reject(new ApiRequestError(503, null))) }
    const qc = new QueryClient()
    const opts = { ...vsIdleQuery(api as never, 'k', true), retry: false as const, refetchInterval: false as const }
    const obs = new QueryObserver(qc, opts as never)
    const unsub = obs.subscribe(() => {})
    while (obs.getCurrentResult().status !== 'success') await new Promise((r) => setTimeout(r, 5))
    for (let i = 0; i < 4; i++) {
      await obs.refetch()
      const r = obs.getCurrentResult()
      expect(vsIdleShown(r)).toEqual(v)
      expect(vsIdleOldSince(r)).not.toBeNull()
    }
    await obs.refetch()
    const ok = obs.getCurrentResult()
    expect(ok.isError).toBe(false)
    expect(vsIdleOldSince(ok)).toBeNull()
    unsub()
    qc.clear()
  })
})
