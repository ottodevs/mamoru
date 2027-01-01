import { describe, expect, test } from 'bun:test'
import { QueryClient, QueryObserver } from '@tanstack/react-query'
import { ApiRequestError } from '../../src/web/api/client.ts'
import { approveOnce, lostSends } from '../../src/web/lib/lost-answer.ts'
import { afterSignOut } from '../../src/web/lib/use-log-out.ts'
import { afterForeignLockChange } from '../../src/web/routes/root.tsx'
import { clearForUnlock, lockNow } from '../../src/web/components/settings-menu.tsx'
import { envelopeOf, VS_IDLE_BEHIND_MS, VS_IDLE_RETRY_MS, VS_IDLE_WAIT_LIMIT_MS, vsIdleHeld, vsIdleNext, type VsIdleEnvelope, VS_IDLE_MAX_OLD_MS, VS_IDLE_SAY_AGE_MS, vsIdleComing, vsIdleNextChange, vsIdleOldSince, vsIdleQuery, vsIdleShown } from '../../src/web/api/queries.ts'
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
    expect(envelopeOf(r.data as never)?.answer).toEqual(v)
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
    expect(envelopeOf(r.data as never)?.answer).toEqual(v)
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
    const got = envelopeOf(qc.getQueryData(opts.queryKey) as never)!.answer as typeof answer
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
    expect(envelopeOf(r.data as never)?.answer).toEqual(v)
    expect(vsIdleShown({ ...r, data: envelopeOf(r.data as never)?.answer })).toEqual(v)
    // Rendered from what the page now passes, the pill is there, not n/a.
    const { html, text } = render(<TopRow v={vsIdleShown({ ...r, data: envelopeOf(r.data as never)?.answer }) as typeof v | null} loading={false} total="1,039.16" mamoruAprPct={null} />)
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
      expect(vsIdleShown({ ...r, data: envelopeOf(r.data as never)?.answer })).toEqual(v)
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

// otto/mamoru#633: an answer that waits for the operator's cover is not shown; the last whole one stays, whole. All that the page keeps
// of it is in the query's own data (the QueryClient), so every purge takes it away.
describe('an answer that waits for the cover', () => {
  const whole = v
  const waiting = { ...v, wait: 'cover-behind' as const, breakdown: v.breakdown ? { ...v.breakdown, netUsd: null } : null } as unknown as typeof v & { wait: 'cover-behind' }
  const read = (data: typeof v | undefined, extra: Record<string, unknown> = {}) => ({ data, dataUpdatedAt: 5_000, ...extra })
  const env = (e: Partial<VsIdleEnvelope> & { answer: typeof v }): VsIdleEnvelope => e as VsIdleEnvelope

  test('it is asked again in 20 s within the limit, not at the 5-minute poll; a whole answer or an error keeps its own pace', () => {
    const opts = vsIdleQuery({ vsIdle: async () => v } as never, 'k')
    expect(opts.refetchInterval({ state: { status: 'success', error: null, data: env({ answer: waiting, since: Date.now() }) } })).toBe(VS_IDLE_BEHIND_MS)
    expect(opts.refetchInterval({ state: { status: 'success', error: null, data: env({ answer: waiting, since: Date.now() - VS_IDLE_WAIT_LIMIT_MS - 1 }) } })).toBe(5 * 60_000)
    expect(opts.refetchInterval({ state: { status: 'success', error: null, data: env({ answer: whole }) } })).toBe(5 * 60_000)
    // The error state is read first: a 404 never polls at 20 s, another failure at the retry pace.
    const waitingEnv = env({ answer: waiting, since: Date.now() })
    expect(opts.refetchInterval({ state: { status: 'error', error: new ApiRequestError(404, null), data: waitingEnv } })).toBe(5 * 60_000)
    expect(opts.refetchInterval({ state: { status: 'error', error: new ApiRequestError(503, null), data: waitingEnv } })).toBe(VS_IDLE_RETRY_MS)
  })

  test('the envelope: a whole answer is kept and ends a run; a wait keeps the last whole one; a silence of more than two polls restarts the count', () => {
    const w1 = vsIdleNext(undefined, whole, 1_000)
    expect(w1.whole).toEqual({ data: whole, at: 1_000 })
    expect(w1.since).toBeUndefined()
    const a = vsIdleNext(w1, waiting, 2_000)
    expect(a).toMatchObject({ answer: waiting, whole: w1.whole, since: 2_000, seen: 2_000 })
    const b = vsIdleNext(a, waiting, 22_000)
    expect(b.since).toBe(2_000) // the same run
    const c = vsIdleNext(b, waiting, 22_000 + 5 * 60_000)
    expect(c.since).toBe(2_000) // a 5-minute poll after the limit is the same run: no new skeleton every five minutes
    const d = vsIdleNext(c, waiting, 22_000 + 5 * 60_000 + 61 * 60_000)
    expect(d.since).toBe(22_000 + 5 * 60_000 + 61 * 60_000) // a tab back after an hour: a new run
    expect(vsIdleNext(d, whole, 99_000).since).toBeUndefined() // a whole answer ends it
    expect(envelopeOf(whole)).toEqual({ answer: whole }) // the example account's bare answer
  })

  test('only an answer with its net is kept as the whole one: an n/a answer with no wait in between does not push the good one out', () => {
    const good = vsIdleNext(undefined, whole, 1_000)
    const na = { ...whole, breakdown: whole.breakdown ? { ...whole.breakdown, netUsd: null } : null } as unknown as typeof v
    const after = vsIdleNext(good, na, 2_000)
    expect(after.whole).toEqual({ data: whole, at: 1_000 })
    expect(after.answer).toBe(na)
    expect(after.since).toBeUndefined()
  })

  test('a movement inside the span: the whole answer stays; with none the answer shows at once (n/a), no skeleton and no 20 s poll', () => {
    const movement = { ...waiting, wait: 'movement' as const } as unknown as typeof waiting
    const e = env({ answer: movement, whole: { data: whole, at: 1_000 }, since: 2_000, seen: 2_000 })
    expect((vsIdleHeld(read(movement) as never, e, 60_000) as unknown as { data: unknown }).data).toBe(whole)
    const none = vsIdleHeld(read(movement) as never, env({ answer: movement, since: 2_000, seen: 2_000 }), 60_000) as unknown as { data: unknown; netComing?: boolean }
    expect(none.data).toEqual(movement)
    expect(none.netComing).toBeUndefined()
    const opts = vsIdleQuery({ vsIdle: async () => v } as never, 'k')
    expect(opts.refetchInterval({ state: { status: 'success', error: null, data: env({ answer: movement, since: Date.now() }) } })).toBe(5 * 60_000)
  })

  test('with a whole answer before it: that one, figure, rows and chart together, as old as it is', () => {
    const e = env({ answer: waiting, whole: { data: whole, at: 1_000 }, since: 2_000, seen: 2_000 })
    const held = vsIdleHeld(read(waiting, { dataUpdatedAt: 2_000 }) as never, e, 60_000) as unknown as { data: typeof v; dataUpdatedAt: number; netComing?: boolean }
    expect(held.data).toBe(whole)
    expect(held.data.breakdown?.netUsd).not.toBeNull()
    expect(held.dataUpdatedAt).toBe(1_000)
    expect(held.netComing).toBeUndefined()
  })

  test('with none: only what depends on the net is on its way, for the run\'s limit, ended by the clock; the rest of the answer shows; after it, the answer', () => {
    const e = env({ answer: waiting, since: 1_000, seen: 1_000 })
    const soon = vsIdleHeld(read(waiting) as never, e, 1_000 + 60_000) as unknown as { data: unknown; netComing?: boolean; waitLeftMs?: number }
    expect(soon.data).toEqual(waiting)
    expect(soon.netComing).toBe(true)
    expect(soon.waitLeftMs).toBe(VS_IDLE_WAIT_LIMIT_MS - 60_000)
    expect(vsIdleNextChange(soon as never, 1_000 + 60_000)).toBe(VS_IDLE_WAIT_LIMIT_MS - 60_000 + 50)
    const late = vsIdleHeld(read(waiting) as never, e, 1_000 + VS_IDLE_WAIT_LIMIT_MS + 1) as unknown as { data: typeof waiting; netComing?: boolean }
    expect(late.data).toEqual(waiting)
    expect(late.netComing).toBeUndefined()
  })

  test('a whole answer that has expired counts as none: a tab back after an hour in the gap shows skeletons for the net, never n/a at once', () => {
    const e = env({ answer: waiting, whole: { data: whole, at: 1_000 }, since: 1_000 + VS_IDLE_MAX_OLD_MS + 10, seen: 1_000 + VS_IDLE_MAX_OLD_MS + 10 })
    const back = vsIdleHeld(read(waiting) as never, e, 1_000 + VS_IDLE_MAX_OLD_MS + 20) as unknown as { data: unknown; netComing?: boolean }
    expect(back.data).toEqual(waiting)
    expect(back.netComing).toBe(true)
  })
})

// otto/mamoru#680: an approval that is still looked for may be on its way: whoever signs in to the same account again waits for it.
// How much it was goes.
for (const [name, leave] of [
  ['a lock (lockNow)', (qc: QueryClient) => lockNow(qc, 'acct-a', () => undefined, async () => true)],
  ['a sign-out (afterSignOut)', (qc: QueryClient) => afterSignOut(qc, async () => undefined, () => undefined)],
] as const)
  test(`${name}: a lost approval is still looked for, and how much it was is gone`, async () => {
    const api = { approval: async () => ({ state: 'in-hand' }) } as never
    void approveOnce({ api, qc: new QueryClient(), what: { id: 'p_5a7e', accountKey: 'acct-a', kind: 'transfer', amountUsdc: '50000000' }, sign: async () => 'signed', send: () => Promise.reject(new ApiRequestError(504, { error: 'x', code: 'SEND_UNKNOWN' })) }).catch(() => undefined)
    await new Promise((r) => setTimeout(r, 1))
    expect(lostSends.checking('acct-a', 'transfer')).toBe(true)
    await leave(new QueryClient())
    expect(lostSends.checking('acct-a', 'transfer')).toBe(true)
    expect(lostSends.get('acct-a')[0]!.amountUsdc).toBeUndefined()
    lostSends.drop('p_5a7e')
  })

// The purges the app has (a lock in this tab, a lock or unlock from another tab, a sign-out and a sign-in with another account) remove the
// queries; the held answer and the start of a wait are the query's own data, so they go with it, and a read that ends later writes nothing.
describe('what the page keeps of vs-idle leaves with the cache', () => {
  const waiting = { ...v, wait: 'cover-behind' as const } as typeof v
  const ours = (qc: QueryClient) => qc.getQueryCache().findAll({ queryKey: ['vs-idle'] })
  // The purges the app has, the real functions: this tab's lock (settings-menu lockNow), another tab's lock and unlock (root afterForeignLockChange),
  // the unlock's clear (clearForUnlock) and the sign-out (use-log-out afterSignOut).
  const purges: [string, (qc: QueryClient) => Promise<unknown>][] = [
    ['lock from this tab (lockNow)', (qc) => lockNow(qc, 'acct-a', () => undefined, async () => true)],
    ['lock from another tab (afterForeignLockChange locked)', (qc) => afterForeignLockChange(qc, 'locked')],
    ['unlock from another tab (afterForeignLockChange unlocked)', (qc) => afterForeignLockChange(qc, 'unlocked')],
    ['unlock here (clearForUnlock)', (qc) => clearForUnlock(qc, null)],
    ['sign-out (afterSignOut)', (qc) => afterSignOut(qc, async () => undefined, () => undefined)],
  ]
  for (const [name, purge] of purges) {
    test(`${name}: with a held answer, none of it stays`, async () => {
      const qc = new QueryClient()
      let step = 0
      const opts = vsIdleQuery({ vsIdle: async () => (step++ === 0 ? v : waiting) } as never, 'acct-a')
      await qc.fetchQuery({ ...opts, staleTime: 0 } as never)
      await qc.fetchQuery({ ...opts, staleTime: 0 } as never)
      const held = envelopeOf(qc.getQueryData(opts.queryKey) as VsIdleEnvelope)
      expect(held?.whole?.data).toEqual(v) // the held answer is there ...
      await purge(qc)
      expect(ours(qc)).toHaveLength(0) // ... and nothing of it is, after
    })
    test(`${name}: with a read under way, its late end writes nothing back`, async () => {
      const qc = new QueryClient()
      let release!: (x: typeof v) => void
      const opts = vsIdleQuery({ vsIdle: () => new Promise<typeof v>((r) => (release = r)) } as never, 'acct-a')
      const reading = qc.fetchQuery({ ...opts, staleTime: 0 } as never).catch(() => undefined)
      await new Promise((r) => setTimeout(r, 5))
      await purge(qc)
      release(waiting) // the read ends after the purge
      await reading
      await new Promise((r) => setTimeout(r, 5))
      expect(ours(qc)).toHaveLength(0)
    })
  }
  test('a sign-out whose unlock or navigation fails or is slow: the account\'s reads are already gone and cancelled (nothing is left behind)', async () => {
    const qc = new QueryClient()
    let release!: (x: typeof v) => void
    const opts = vsIdleQuery({ vsIdle: () => new Promise<typeof v>((r) => (release = r)) } as never, 'acct-a')
    const reading = qc.fetchQuery({ ...opts, staleTime: 0 } as never).catch(() => undefined)
    await new Promise((r) => setTimeout(r, 5))
    let seenAtUnlock = -1
    await afterSignOut(qc, async () => { throw new Error('navigation failed') }, () => { seenAtUnlock = ours(qc).length }).catch(() => undefined)
    expect(seenAtUnlock).toBe(0) // before the unlock ran, the reads were already cancelled and dropped
    release(waiting)
    await reading
    expect(ours(qc)).toHaveLength(0)
  })

  test('another tab unlocks while the first config read is on its way: it finishes (not left cancelled)', async () => {
    const qc = new QueryClient()
    let config!: (x: unknown) => void
    const configRead = qc.fetchQuery({ queryKey: ['config'], queryFn: () => new Promise((r) => (config = r)) })
    await new Promise((r) => setTimeout(r, 5))
    await afterForeignLockChange(qc, 'unlocked')
    config({ envHint: null })
    expect(await configRead).toEqual({ envHint: null })
  })

  test('another tab locks while the first session and config reads are on their way: they finish (the tab ends in the lock screen, not blank), the vs-idle read is cancelled', async () => {
    const qc = new QueryClient()
    let session!: (x: unknown) => void
    let config!: (x: unknown) => void
    const sessionRead = qc.fetchQuery({ queryKey: ['session'], queryFn: () => new Promise((r) => (session = r)) })
    const configRead = qc.fetchQuery({ queryKey: ['config'], queryFn: () => new Promise((r) => (config = r)) })
    let release!: (x: typeof v) => void
    const opts = vsIdleQuery({ vsIdle: () => new Promise<typeof v>((r) => (release = r)) } as never, 'acct-a')
    const reading = qc.fetchQuery({ ...opts, staleTime: 0 } as never).catch(() => undefined)
    await new Promise((r) => setTimeout(r, 5))
    await afterForeignLockChange(qc, 'locked')
    session({ accountKey: 'acct-a' })
    config({ envHint: null })
    expect(await sessionRead).toEqual({ accountKey: 'acct-a' }) // not cancelled: nothing would start it again
    expect(await configRead).toEqual({ envHint: null })
    release(waiting)
    await reading
    expect(qc.getQueryData(['session']) as unknown).toEqual({ accountKey: 'acct-a' })
    expect(ours(qc)).toHaveLength(0)
  })

  test('sign out and in with another account: nothing of the first is held for the second', async () => {
    const qc = new QueryClient()
    const a = vsIdleQuery({ vsIdle: async () => v } as never, 'acct-a')
    await qc.fetchQuery({ ...a, staleTime: 0 } as never)
    await afterSignOut(qc, async () => undefined, () => undefined)
    let step = 0
    const b = vsIdleQuery({ vsIdle: async () => (step++ === 0 ? waiting : waiting) } as never, 'acct-b')
    await qc.fetchQuery({ ...b, staleTime: 0 } as never)
    const e = envelopeOf(qc.getQueryData(b.queryKey) as VsIdleEnvelope)
    expect(e?.whole).toBeUndefined() // the first account's whole answer never stands in for the second's
    expect(ours(qc).map((q) => q.queryKey[1])).toEqual(['acct-b'])
  })
})
