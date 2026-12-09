import { describe, expect, test } from 'bun:test'
import { aprWindowFigure, guardApr, guardSplit, aprRun, guardStats, minWindowDays, validRun, validSuffix, withoutStale, type GuardAprDay, type GuardInput } from '../../src/api/stats/privacy.ts'

// Spec 013 STATS-R9 with amendment A1: k >= 3 allow-if; withheld = absent; slices below k merged into "Other".

const NOW = new Date('2026-11-06T19:00:00.000Z')
const AS_OF = '2026-11-06T18:55:00.000Z'
const users = (n: number) => new Set(Array.from({ length: n }, (_, i) => `u${i}`))
const fig = (value: number, n: number, complete = true, at: string | null = AS_OF) => ({ value, owners: users(n), complete, dataAsOf: at })
const empty = (): GuardInput => ({ now: NOW, snapshots: {}, distributions: {}, apr: { all: [] }, earnedPerDay: [], totalDeposits: [] })

describe('figures', () => {
  test('published only when complete, fresh, finite and backed by 3 owners; rounding per figure', () => {
    const v = guardStats({ ...empty(), snapshots: {
      totalDeposits: fig(4363.34, 15), earned24h: fig(0.984, 9), apr7d: fig(27.64, 12), totalAccounts: fig(65, 65),
      moneyWorking: fig(100, 2), idleCapital: fig(100, 9, false), largestAccount: fig(1728.27, 15, true, '2026-11-06T17:00:00.000Z'), inStablecoins: fig(Number.NaN, 9),
    } })
    expect(v.snapshots).toEqual({
      totalDeposits: { value: 4363, dataAsOf: AS_OF }, earned24h: { value: 0.98, dataAsOf: AS_OF }, apr7d: { value: 27.6, dataAsOf: AS_OF }, totalAccounts: { value: 65, dataAsOf: AS_OF },
    })
    expect(JSON.stringify(v)).not.toMatch(/not counted|NOT_COUNTED|owners/i)
  })
  test('the 30-day APR follows the same rule as the 7-day one', () => {
    const v = guardStats({ ...empty(), snapshots: { apr30d: fig(24.64, 12) } })
    expect(v.snapshots.apr30d).toEqual({ value: 24.6, dataAsOf: AS_OF })
    expect(guardStats({ ...empty(), snapshots: { apr30d: fig(24.64, 2) } }).snapshots.apr30d).toBeUndefined()
    expect(guardStats({ ...empty(), snapshots: { apr30d: fig(Number.NaN, 12, false) } }).snapshots.apr30d).toBeUndefined()
  })
  test('"since" goes out only with Total earned, and leaves with it when that goes stale', () => {
    expect(guardStats({ ...empty(), since: '2026-10-26', snapshots: { totalEarned: fig(213.14, 9) } }).since).toBe('2026-10-26')
    expect(guardStats({ ...empty(), since: '2026-10-26', snapshots: { totalEarned: fig(213.14, 2) } }).since).toBeUndefined()
    expect(guardStats({ ...empty(), since: 'not a day', snapshots: { totalEarned: fig(213.14, 9) } }).since).toBeUndefined()
    const v = guardStats({ ...empty(), since: '2026-10-26', snapshots: { totalEarned: fig(213.14, 9) } })
    expect(withoutStale(v, NOW).since).toBe('2026-10-26')
    expect(withoutStale(v, new Date(NOW.getTime() + 2 * 3_600_000)).since).toBeUndefined()
  })
})

describe('distributions (otto/mamoru#455: named up to 3, USDC and WETH always named)', () => {
  const slice = (key: string, usd: number, n: number, offset = 0) => ({ key, usd, owners: new Set(Array.from({ length: n }, (_, i) => `u${i + offset}`)) })
  const PIN = ['USDC', 'WETH']
  test('three slices or fewer: every one named, whatever its owners', () => {
    expect(guardSplit({ complete: true, dataAsOf: AS_OF, slices: [slice('USDC', 7900, 15), slice('WETH', 416, 1), slice('cbBTC', 120, 1, 9)] }, NOW, PIN)).toEqual([
      { key: 'USDC', usd: 7900, pct: 93.6 }, { key: 'WETH', usd: 416, pct: 4.9 }, { key: 'cbBTC', usd: 120, pct: 1.4 },
    ])
    expect(guardSplit({ complete: true, dataAsOf: AS_OF, slices: [slice('Base', 3972.86, 14), slice('Monad', 390.48, 2)] }, NOW)).toEqual([
      { key: 'Base', usd: 3973, pct: 91.1 }, { key: 'Monad', usd: 390, pct: 8.9 },
    ])
  })
  test('all on one chain is shown as 100%', () => {
    expect(guardSplit({ complete: true, dataAsOf: AS_OF, slices: [slice('Base', 4000, 14), slice('Monad', 0.2, 1)] }, NOW)).toEqual([{ key: 'Base', usd: 4000, pct: 100 }])
  })
  test('past three: USDC and WETH named, the rest in Other with its parts largest first, ties by name', () => {
    const d = guardSplit({ complete: true, dataAsOf: AS_OF, slices: [slice('cbBTC', 900, 1), slice('USDC', 3000, 15), slice('WMON', 400.4, 1, 21), slice('WETH', 200, 1, 22), slice('Alpha', 400.4, 1, 23)] }, NOW, PIN)
    expect(d).toEqual([
      { key: 'USDC', usd: 3000, pct: 61.2 }, { key: 'WETH', usd: 200, pct: 4.1 },
      { key: 'Other', usd: 1701, pct: 34.7, parts: [{ key: 'cbBTC', usd: 900, pct: 18.4 }, { key: 'Alpha', usd: 400, pct: 8.2 }, { key: 'WMON', usd: 400, pct: 8.2 }] },
    ])
    expect(JSON.stringify(d)).not.toMatch(/owner|u\d/)
  })
  test('past three with nothing pinned: the two largest named', () => {
    const d = guardSplit({ complete: true, dataAsOf: AS_OF, slices: [slice('Idle', 1468, 15), slice('Vaults', 1626, 7), slice('Volatile', 1268, 12), slice('Stable pairs', 10, 1)] }, NOW)!
    expect(d.map((x) => x.key)).toEqual(['Vaults', 'Idle', 'Other'])
    expect(d[2]!.parts).toEqual([{ key: 'Volatile', usd: 1268, pct: 29.0 }, { key: 'Stable pairs', usd: 10, pct: 0.2 }])
  })
  test('dust is left out; incomplete, stale or negative withholds the split', () => {
    expect(guardSplit({ complete: true, dataAsOf: AS_OF, slices: [slice('A', 10, 5), slice('B', 0.4, 1), slice('C', 5, 4), slice('D', 1, 1)] }, NOW)!.map((x) => x.key)).toEqual(['A', 'C', 'D'])
    expect(guardSplit({ complete: false, dataAsOf: AS_OF, slices: [slice('A', 10, 5)] }, NOW)).toBeUndefined()
    expect(guardSplit({ complete: true, dataAsOf: AS_OF, slices: [slice('A', 10, 5), slice('B', -1, 5)] }, NOW)).toBeUndefined()
    expect(guardSplit({ complete: true, dataAsOf: AS_OF, slices: [slice('A', 0.2, 5)] }, NOW)).toBeUndefined()
    // S17: three owners behind what is published, not behind dust that is left out.
    expect(guardSplit({ complete: true, dataAsOf: AS_OF, slices: [slice('A', 5000, 1), slice('B', 0.2, 1, 1), slice('C', 0.3, 1, 2)] }, NOW)).toBeUndefined()
    expect(guardSplit({ complete: true, dataAsOf: '2026-01-01T00:00:00Z', slices: [slice('A', 10, 5)] }, NOW)).toBeUndefined()
  })
})

describe('series', () => {
  const day = (d: number, earned: number, capital: number, n = 5, complete = true): GuardAprDay => ({ day: `2026-11-${String(d).padStart(2, '0')}`, earned, capital, owners: users(n), complete })
  test('the longest valid run ending at the last day; 7-day APR from 7-day sums once 7 days exist', () => {
    const days = [day(1, 1, 100, 5, false), ...Array.from({ length: 8 }, (_, i) => day(i + 2, 0.1, 365))]
    const a = guardApr(days)!
    expect(a.map((p) => p.day)).toEqual(days.slice(1).map((d) => d.day))
    expect(a[0]).toEqual({ day: '2026-11-02', apr: 10 })
    expect(a[6]).toEqual({ day: '2026-11-08', apr: 10, apr7d: 10 })
  })
  test('a last day under 3 owners withholds the whole series', () => {
    expect(guardApr([day(1, 1, 100), day(2, 1, 100, 2)])).toBeUndefined()
    expect(validSuffix([1, 2, 3], (x) => x !== 2)).toEqual([3])
  })
  test('the 7-day window applies the series rule: a 2-owner day inside it is not published', () => {
    const days = [...Array.from({ length: 6 }, (_, i) => day(i + 2, 0.1, 365, 3)), day(8, 0.1, 365, 2), day(9, 0.1, 365, 5, false)]
    expect(guardApr(days)).toBeUndefined()
    expect(aprRun(days)).toEqual([])
  })
  test('#474: an incomplete day is a gap and keeps the days before it; a day the owner guard withholds still ends the series', () => {
    const dep = (day: string, owners: number, complete = true) => ({ day, usd: 70, owners: new Set(Array.from({ length: owners }, (_, i) => `o${i}`)), complete })
    const earn = (day: string, owners: number, complete = true) => ({ ...dep(day, owners, complete), collectedUsd: 0, collectors: new Set<string>() })
    // 25 Oct has no daily close (incomplete): a gap, 18 and 24 Oct stay.
    const v = guardStats({ ...empty(), totalDeposits: [dep('2026-10-18', 3), dep('2026-10-24', 4), dep('2026-10-25', 0, false), dep('2026-10-26', 4)], earnedPerDay: [earn('2026-10-18', 5), earn('2026-10-24', 3), earn('2026-10-25', 0, false), earn('2026-10-26', 6), earn('2026-10-27', 6, false)] })
    expect(v.series.totalDeposits?.map((p) => p.day)).toEqual(['2026-10-18', '2026-10-24', '2026-10-26'])
    expect(v.series.earnedPerDay?.map((p) => p.day)).toEqual(['2026-10-18', '2026-10-24', '2026-10-26'])
  })

  test('#474: a day withheld for fewer than 3 owners cannot be derived by differencing Total earned and the published days', () => {
    const earn = (day: string, usd: number, owners: number, complete = true) => ({ day, usd, owners: new Set(Array.from({ length: owners }, (_, i) => `o${i}`)), complete, collectedUsd: 0, collectors: new Set<string>() })
    // 21 Oct: complete but 2 owners. Publishing 20 and 22 Oct around it would give 21 Oct = total - published days.
    const days = [earn('2026-10-20', 5, 5), earn('2026-10-21', 7, 2), earn('2026-10-22', 3, 5), earn('2026-10-23', 0, 0, false), earn('2026-10-24', 4, 5)]
    const v = guardStats({ ...empty(), snapshots: { totalEarned: fig(19, 5) }, earnedPerDay: days })
    const published = v.series.earnedPerDay ?? []
    expect(published.map((p) => p.day)).toEqual(['2026-10-22', '2026-10-24'])
    // What differencing yields is 20 and 21 Oct together (5 owners), never 21 Oct alone.
    const rest = 19 - published.reduce((a, p) => a + p.usd, 0)
    expect(rest).toBe(5 + 7)
    expect(published.some((p) => p.day < '2026-10-21')).toBe(false)
  })

  test('#518: an incomplete day inside the APR series is a gap: the days before it stay, and the 7-day figure averages the days around it', () => {
    // Beta, 5 Dec: one unpriced vault interval made 3 Dec incomplete, and APR over time kept only 4 Dec.
    const days = [...Array.from({ length: 9 }, (_, i) => day(i + 1, 0.1, 365)), day(10, 1, 100, 5, false), ...Array.from({ length: 7 }, (_, i) => day(i + 11, 0.2, 365))]
    const a = guardApr(days)!
    expect(a.map((p) => p.day)).toEqual(days.map((d) => d.day))
    expect(a.find((p) => p.day === '2026-11-09')).toEqual({ day: '2026-11-09', apr: 10, apr7d: 10 })
    // 10 Nov has no data points: no daily point, its 7-day figure from 4 to 9 Nov (6 of 7 days).
    expect(a.find((p) => p.day === '2026-11-10')).toEqual({ day: '2026-11-10', apr7d: 10 })
    // 11 Nov: 5 to 11 Nov without 10 Nov, capital-weighted: (5 x 0.1 + 0.2) / (6 x 365) a year.
    expect(a.find((p) => p.day === '2026-11-11')).toEqual({ day: '2026-11-11', apr: 20, apr7d: 11.7 })
    expect(a.find((p) => p.day === '2026-11-17')).toEqual({ day: '2026-11-17', apr: 20, apr7d: 20 })
    // A complete day the owner guard withholds still ends the series (no differencing around it).
    expect(guardApr([day(1, 1, 100), day(2, 1, 100, 2), day(3, 1, 100, 5, false), day(4, 1, 100)])?.map((p) => p.day)).toEqual(['2026-11-04'])
  })

  test('#518: the 7-day figure needs 4 of its 7 days; a gap day with neither figure is left to the page', () => {
    // 1 to 3 Nov, then 4 to 7 Nov missing, then 8 Nov: 8 Nov's window (2 to 8 Nov) holds 3 published days.
    const days = [day(1, 0.1, 365), day(2, 0.1, 365), day(3, 0.1, 365), ...[4, 5, 6, 7].map((d) => day(d, 0, 0, 0, false)), day(8, 0.1, 365)]
    const a = guardApr(days)!
    expect(minWindowDays(7)).toBe(4)
    expect(a.map((p) => p.day)).toEqual(['2026-11-01', '2026-11-02', '2026-11-03', '2026-11-08'])
    expect(a.every((p) => p.apr7d === undefined)).toBe(true)
  })

  test('validRun drops up to 3 invalid trailing points, then keeps the run; a hole inside cuts the run; a longer tail is stale', () => {
    const ok = (x: number) => x > 0
    expect(validRun([1, 1, 0, 1, 1, 0], ok)).toEqual([1, 1])
    expect(validRun([1, 1, 1, 0, 0, 0], ok)).toEqual([1, 1, 1])
    expect(validRun([1, 1, 1, 0, 0, 0, 0], ok)).toEqual([])
    expect(validRun([1, 1], ok)).toEqual([1, 1])
    expect(guardApr([day(1, 1, 100), day(2, 1, 100, 5, false)])?.map((p) => p.day)).toEqual(['2026-11-01'])
  })
})

describe('#518 APR averages over the days with data points', () => {
  const day = (d: number, earned: number, capital: number, n = 5, complete = true): GuardAprDay => ({ day: new Date(Date.UTC(2026, 9, 31 + d)).toISOString().slice(0, 10), earned, capital, owners: users(n), complete })
  const month = (bad: (i: number) => boolean) => Array.from({ length: 30 }, (_, i) => (bad(i) ? day(i + 1, 5, 100, 0, false) : day(i + 1, 0.1, 365)))

  test('full window: every day counts, no window note', () => {
    const f = aprWindowFigure(month(() => false), 30)
    expect(f.complete).toBe(true)
    expect(f.value).toBeCloseTo(10, 9)
    expect(f.window).toBeUndefined()
    const v = guardStats({ ...empty(), snapshots: { apr30d: { ...f, dataAsOf: AS_OF } }, aprWindow: {} })
    expect(v.snapshots.apr30d).toEqual({ value: 10, dataAsOf: AS_OF })
    expect(v.aprWindow).toBeUndefined()
  })

  test('one gap: the average is over the other 29 days and says so', () => {
    const f = aprWindowFigure(month((i) => i === 12), 30)
    // The incomplete day (5 on 100, 1825%) is left out, not averaged in.
    expect(f).toMatchObject({ complete: true, window: { days: 29, of: 30, min: 15 } })
    expect(f.value).toBeCloseTo(10, 9)
    const v = guardStats({ ...empty(), snapshots: { apr30d: { ...f, dataAsOf: AS_OF } }, aprWindow: { apr30d: f.window! } })
    expect(v.snapshots.apr30d).toEqual({ value: 10, dataAsOf: AS_OF })
    expect(v.aprWindow).toEqual({ apr30d: { days: 29, of: 30, min: 15 } })
    // A day the owner guard withholds is left out the same way.
    expect(aprWindowFigure([...month(() => false).slice(0, 29), day(30, 1, 100, 2)], 30)).toMatchObject({ complete: true, window: { days: 29 } })
  })

  test('many gaps below the minimum: withheld, with the count of days as the reason', () => {
    const f = aprWindowFigure(month((i) => i % 2 === 0 || i === 1), 30)
    expect(f.complete).toBe(false)
    expect(f.note).toBe('days 14 of 30')
    expect(f.window).toEqual({ days: 14, of: 30, min: 15 })
    const v = guardStats({ ...empty(), snapshots: { apr30d: { ...f, dataAsOf: AS_OF } }, aprWindow: { apr30d: f.window! } })
    expect(v.snapshots.apr30d).toBeUndefined()
    expect(v.aprWindow).toEqual({ apr30d: { days: 14, of: 30, min: 15 } })
    // Exactly half the window is enough.
    expect(aprWindowFigure(month((i) => i % 2 === 0), 30)).toMatchObject({ complete: true, window: { days: 15 } })
  })

  test('a late daily close (up to 3 incomplete days at the end) moves the window back; more than 3 is stale, withheld', () => {
    const late = [day(0, 0.1, 365), ...month(() => false), day(31, 0, 0, 0, false)]
    expect(aprWindowFigure(late, 30)).toMatchObject({ complete: true })
    expect(aprWindowFigure(late, 30).window).toBeUndefined()
    const stale = [...month(() => false), ...[31, 32, 33, 34].map((d) => day(d, 0, 0, 0, false))]
    expect(aprWindowFigure(stale, 30)).toMatchObject({ complete: false })
  })

  test('review of 78bc4da: no 7-day figure before the series spans 7 days, even with no gap', () => {
    const a = guardApr(month(() => false))!
    expect(a.filter((p) => p.apr7d !== undefined)[0]?.day).toBe(a[6]!.day)
    expect(guardApr(month(() => false).slice(0, 5))!.every((p) => p.apr7d === undefined)).toBe(true)
  })

  test('review of 78bc4da: a window goes out only with its published average, or alone as the reason on fresh data', () => {
    const one = aprWindowFigure(month((i) => i === 12), 30)
    const stale = '2026-11-06T17:00:00.000Z'
    // Published: the window goes with it.
    expect(guardStats({ ...empty(), snapshots: { apr30d: { ...one, dataAsOf: AS_OF } }, aprWindow: { apr30d: one.window! } }).aprWindow).toEqual({ apr30d: { days: 29, of: 30, min: 15 } })
    // Withheld for staleness or owners: no window beside it.
    expect(guardStats({ ...empty(), snapshots: { apr30d: { ...one, dataAsOf: stale } }, aprWindow: { apr30d: one.window! } }).aprWindow).toBeUndefined()
    expect(guardStats({ ...empty(), snapshots: { apr30d: { ...one, owners: users(2), dataAsOf: AS_OF } }, aprWindow: { apr30d: one.window! } }).aprWindow).toBeUndefined()
    // Too few days: the reason goes out on fresh data, not on stale data.
    const few = aprWindowFigure(month((i) => i % 2 === 0 || i === 1), 30)
    const v = guardStats({ ...empty(), snapshots: { apr30d: { ...few, dataAsOf: AS_OF } }, aprWindow: { apr30d: few.window! } })
    expect(v.aprWindow).toEqual({ apr30d: { days: 14, of: 30, min: 15 } })
    expect(guardStats({ ...empty(), snapshots: { apr30d: { ...few, dataAsOf: stale } }, aprWindow: { apr30d: few.window! } }).aprWindow).toBeUndefined()
    // A cached view: the window leaves with its figure once that is stale.
    const pub = guardStats({ ...empty(), snapshots: { apr30d: { ...one, dataAsOf: AS_OF } }, aprWindow: { apr30d: one.window! } })
    expect(withoutStale(pub, NOW).aprWindow).toEqual({ apr30d: { days: 29, of: 30, min: 15 } })
    expect(withoutStale(pub, new Date(NOW.getTime() + 2 * 3_600_000)).aprWindow).toBeUndefined()
  })

  test('a history shorter than the window is withheld as before; malformed windows never leave the guard', () => {
    expect(aprWindowFigure(month(() => false).slice(0, 20), 30)).toMatchObject({ complete: false, note: 'history 20 of 30 days' })
    expect(aprWindowFigure(month(() => false).slice(0, 20), 30).window).toBeUndefined()
    const bad = guardStats({ ...empty(), aprWindow: { apr30d: { days: 30, of: 30, min: 15 }, apr7d: { days: 2.5, of: 7, min: 4 } } })
    expect(bad.aprWindow).toBeUndefined()
  })
})
