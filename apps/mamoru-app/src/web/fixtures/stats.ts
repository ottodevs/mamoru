// Fixture Stats (dev and screenshots only): the public GET /api/stats of 1 Dec 2026 09:07Z, in the StatsView shape, with
// the fields added by otto/mamoru#474 (apr30d: earned over the last 30 days on their mean total value, as a yearly
// rate; since: the first day of the series). The Total value and Earned per day series start on 18 Oct with no 25 Oct
// (beta's own days: 25 Oct has no daily close; otto/mamoru#474). Never served by the API.
import type { StatsView } from '@mamoru/domain'

const AT = '2026-12-01T09:07:26.351Z'
export const fixtureStats: StatsView = {
  dataAsOf: AT,
  since: '2026-10-18',
  snapshots: {
    totalDeposits: { value: 9824, dataAsOf: AT },
    moneyWorking: { value: 9360, dataAsOf: AT },
    idleCapital: { value: 461, dataAsOf: AT },
    earned24h: { value: 11.15, dataAsOf: AT },
    totalEarned: { value: 213.14, dataAsOf: AT },
    apr7d: { value: 35.5, dataAsOf: AT },
    apr30d: { value: 44.6, dataAsOf: AT },
    totalAccounts: { value: 75, dataAsOf: '2026-12-01T09:12:25.629Z' },
    averageAccount: { value: 702, dataAsOf: AT },
    largestAccount: { value: 2925, dataAsOf: AT },
    inStablecoins: { value: 78.6, dataAsOf: AT },
  },
  distributions: {
    byToken: [
      { key: 'USDC', usd: 7723, pct: 78.6 },
      { key: 'WETH', usd: 1299, pct: 13.2 },
      { key: 'Other', usd: 801, pct: 8.2, parts: [{ key: 'USDT', usd: 412, pct: 4.2 }, { key: 'WMON', usd: 236, pct: 2.4 }, { key: 'cbBTC', usd: 153, pct: 1.6 }] },
    ],
    byChain: [
      { key: 'Base', usd: 9431, pct: 96 },
      { key: 'Monad', usd: 393, pct: 4 },
    ],
    byPlace: [
      { key: 'Stable vaults', usd: 5010, pct: 51 },
      { key: 'Volatile pairs', usd: 4352, pct: 44.3 },
      { key: 'Other', usd: 461, pct: 4.7, parts: [{ key: 'Idle', usd: 460, pct: 4.7 }, { key: 'Stable pairs', usd: 1, pct: 0 }] },
    ],
  },
  series: {
    apr: {
      all: [
        { day: '2026-10-26', apr: 11.7 },
        { day: '2026-10-27', apr: 9.9 },
        { day: '2026-10-28', apr: 11.6 },
        { day: '2026-10-29', apr: 31.5 },
        { day: '2026-10-30', apr: 80.8 },
        { day: '2026-10-31', apr: 4 },
        { day: '2026-11-01', apr: 6.3, apr7d: 22.2 },
        { day: '2026-11-02', apr: 10.1, apr7d: 20.5 },
        { day: '2026-11-03', apr: 38.9, apr7d: 27.3 },
        { day: '2026-11-04', apr: 51.2, apr7d: 36.5 },
        { day: '2026-11-05', apr: 62.4, apr7d: 45 },
        { day: '2026-11-06', apr: 19.7, apr7d: 28.1 },
        { day: '2026-11-07', apr: 9.5, apr7d: 17.8 },
        { day: '2026-11-08', apr: 32.1, apr7d: 23.3 },
        { day: '2026-11-09', apr: 39.3, apr7d: 27.9 },
        { day: '2026-11-10', apr: 37.2, apr7d: 30.3 },
        { day: '2026-11-11', apr: 31.3, apr7d: 30.3 },
        { day: '2026-11-12', apr: 47.4, apr7d: 33.4 },
        { day: '2026-11-13', apr: 67.5, apr7d: 40.2 },
        { day: '2026-11-14', apr: 97.6, apr7d: 52.8 },
        { day: '2026-11-15', apr: 85.3, apr7d: 59.9 },
        { day: '2026-11-16', apr: 53.2, apr7d: 60.8 },
        { day: '2026-11-17', apr: 55.7, apr7d: 62.8 },
        { day: '2026-11-18', apr: 42.9, apr7d: 64.3 },
        { day: '2026-11-19', apr: 82.9, apr7d: 69.3 },
        { day: '2026-11-20', apr: 107.7, apr7d: 74.9 },
        { day: '2026-11-21', apr: 80.8, apr7d: 72.4 },
        { day: '2026-11-22', apr: 28.5, apr7d: 64.7 },
        { day: '2026-11-23', apr: 44.9, apr7d: 63.7 },
        { day: '2026-11-24', apr: 42, apr7d: 61.8 },
        { day: '2026-11-25', apr: 56.4, apr7d: 63.9 },
        { day: '2026-11-26', apr: 23.7, apr7d: 55.1 },
        { day: '2026-11-27', apr: 38.1, apr7d: 44.7 },
        { day: '2026-11-28', apr: 13.2, apr7d: 34.9 },
        { day: '2026-11-29', apr: 31.2, apr7d: 35.2 },
        { day: '2026-11-30', apr: 44.7, apr7d: 35.5 },
      ],
      base: [
        { day: '2026-10-26', apr: 11.7 },
        { day: '2026-10-27', apr: 9.9 },
        { day: '2026-10-28', apr: 11.6 },
        { day: '2026-10-29', apr: 31.5 },
        { day: '2026-10-30', apr: 80.8 },
        { day: '2026-10-31', apr: 4 },
        { day: '2026-11-01', apr: 5.5, apr7d: 22.1 },
        { day: '2026-11-02', apr: 8.7, apr7d: 20.1 },
        { day: '2026-11-03', apr: 13.7, apr7d: 19.2 },
        { day: '2026-11-04', apr: 28.9, apr7d: 22.8 },
        { day: '2026-11-05', apr: 33.8, apr7d: 25.6 },
        { day: '2026-11-06', apr: 11.9, apr7d: 15.6 },
        { day: '2026-11-07', apr: 5.6, apr7d: 10 },
        { day: '2026-11-08', apr: 26.3, apr7d: 16.4 },
        { day: '2026-11-09', apr: 28.7, apr7d: 20 },
        { day: '2026-11-10', apr: 27.4, apr7d: 22 },
        { day: '2026-11-11', apr: 24.2, apr7d: 22.5 },
        { day: '2026-11-12', apr: 24, apr7d: 22.7 },
        { day: '2026-11-13', apr: 48.2, apr7d: 27.7 },
        { day: '2026-11-14', apr: 73.9, apr7d: 37.3 },
        { day: '2026-11-15', apr: 67.1, apr7d: 42.9 },
        { day: '2026-11-16', apr: 38.7, apr7d: 43.7 },
        { day: '2026-11-17', apr: 44.4, apr7d: 45.7 },
        { day: '2026-11-18', apr: 31.9, apr7d: 46.9 },
        { day: '2026-11-19', apr: 41.7, apr7d: 49.4 },
        { day: '2026-11-20', apr: 80.2, apr7d: 53.9 },
        { day: '2026-11-21', apr: 69.2, apr7d: 53.2 },
        { day: '2026-11-22', apr: 28.5, apr7d: 47.7 },
        { day: '2026-11-23', apr: 44.9, apr7d: 48.5 },
        { day: '2026-11-24', apr: 42, apr7d: 48.2 },
        { day: '2026-11-25', apr: 56.4, apr7d: 51.7 },
        { day: '2026-11-26', apr: 23.7, apr7d: 48.8 },
        { day: '2026-11-27', apr: 38.1, apr7d: 42.9 },
        { day: '2026-11-28', apr: 13.2, apr7d: 34.9 },
        { day: '2026-11-29', apr: 31.2, apr7d: 35.2 },
        { day: '2026-11-30', apr: 44.7, apr7d: 35.5 },
      ],
    },
    earnedPerDay: [
      { day: '2026-10-18', usd: 0.01, collectedUsd: 0 },
      { day: '2026-10-19', usd: 0.02, collectedUsd: 0 },
      { day: '2026-10-20', usd: 0.03, collectedUsd: 0 },
      { day: '2026-10-21', usd: 0.03, collectedUsd: 0 },
      { day: '2026-10-22', usd: 0.02, collectedUsd: 0 },
      { day: '2026-10-23', usd: 0.02, collectedUsd: 0 },
      { day: '2026-10-24', usd: 0, collectedUsd: 0 },
      { day: '2026-10-26', usd: 0.02, collectedUsd: 0.06 },
      { day: '2026-10-27', usd: 0.02, collectedUsd: 0 },
      { day: '2026-10-28', usd: 0.02, collectedUsd: 0 },
      { day: '2026-10-29', usd: 0.06, collectedUsd: 0 },
      { day: '2026-10-30', usd: 0.15, collectedUsd: 0 },
      { day: '2026-10-31', usd: 0.01, collectedUsd: 0 },
      { day: '2026-11-01', usd: 0.01 },
      { day: '2026-11-02', usd: 0.04, collectedUsd: 0.41 },
      { day: '2026-11-03', usd: 0.23 },
      { day: '2026-11-04', usd: 0.45, collectedUsd: 0.4 },
      { day: '2026-11-05', usd: 0.7, collectedUsd: 0.32 },
      { day: '2026-11-06', usd: 1.18, collectedUsd: 0.91 },
      { day: '2026-11-07', usd: 1.12, collectedUsd: 0.36 },
      { day: '2026-11-08', usd: 4.13, collectedUsd: 1.84 },
      { day: '2026-11-09', usd: 5.09, collectedUsd: 2.63 },
      { day: '2026-11-10', usd: 6.09, collectedUsd: 4.25 },
      { day: '2026-11-11', usd: 6.18, collectedUsd: 3.44 },
      { day: '2026-11-12', usd: 9.52, collectedUsd: 15.75 },
      { day: '2026-11-13', usd: 13.93, collectedUsd: 7.7 },
      { day: '2026-11-14', usd: 20.1, collectedUsd: 14.48 },
      { day: '2026-11-15', usd: 17.41, collectedUsd: 28.55 },
      { day: '2026-11-16', usd: 10.91, collectedUsd: 10.52 },
      { day: '2026-11-17', usd: 11.44, collectedUsd: 10.67 },
      { day: '2026-11-18', usd: 8.78, collectedUsd: 8.23 },
      { day: '2026-11-19', usd: 16.84, collectedUsd: 16.11 },
      { day: '2026-11-20', usd: 21.62, collectedUsd: 15.54 },
      { day: '2026-11-21', usd: 15.6, collectedUsd: 20.72 },
      { day: '2026-11-22', usd: 5.35, collectedUsd: 4.72 },
      { day: '2026-11-23', usd: 8.57, collectedUsd: 8.45 },
      { day: '2026-11-24', usd: 8.14, collectedUsd: 7.34 },
      { day: '2026-11-25', usd: 10.92, collectedUsd: 10.01 },
      { day: '2026-11-26', usd: 4.8, collectedUsd: 4.91 },
      { day: '2026-11-27', usd: 8.1, collectedUsd: 6.9 },
      { day: '2026-11-28', usd: 2.81, collectedUsd: 2.88 },
      { day: '2026-11-29', usd: 6.64, collectedUsd: 5.13 },
      { day: '2026-11-30', usd: 10.45, collectedUsd: 10.68 },
    ],
    totalDeposits: [
      { day: '2026-10-18', usd: 65 },
      { day: '2026-10-19', usd: 65 },
      { day: '2026-10-20', usd: 70 },
      { day: '2026-10-21', usd: 71 },
      { day: '2026-10-22', usd: 70 },
      { day: '2026-10-23', usd: 70 },
      { day: '2026-10-24', usd: 70 },
      { day: '2026-10-26', usd: 70 },
      { day: '2026-10-27', usd: 70 },
      { day: '2026-10-28', usd: 70 },
      { day: '2026-10-29', usd: 69 },
      { day: '2026-10-30', usd: 69 },
      { day: '2026-10-31', usd: 69 },
      { day: '2026-11-01', usd: 70 },
      { day: '2026-11-02', usd: 234 },
      { day: '2026-11-03', usd: 234 },
      { day: '2026-11-04', usd: 419 },
      { day: '2026-11-05', usd: 411 },
      { day: '2026-11-06', usd: 4365 },
      { day: '2026-11-07', usd: 5311 },
      { day: '2026-11-08', usd: 5347 },
      { day: '2026-11-09', usd: 5370 },
      { day: '2026-11-10', usd: 8216 },
      { day: '2026-11-11', usd: 8233 },
      { day: '2026-11-12', usd: 8210 },
      { day: '2026-11-13', usd: 8130 },
      { day: '2026-11-14', usd: 7912 },
      { day: '2026-11-15', usd: 7984 },
      { day: '2026-11-16', usd: 7966 },
      { day: '2026-11-17', usd: 7997 },
      { day: '2026-11-18', usd: 7923 },
      { day: '2026-11-19', usd: 7900 },
      { day: '2026-11-20', usd: 7757 },
      { day: '2026-11-21', usd: 8082 },
      { day: '2026-11-22', usd: 8106 },
      { day: '2026-11-23', usd: 8337 },
      { day: '2026-11-24', usd: 8181 },
      { day: '2026-11-25', usd: 8201 },
      { day: '2026-11-26', usd: 8859 },
      { day: '2026-11-27', usd: 8238 },
      { day: '2026-11-28', usd: 8221 },
      { day: '2026-11-29', usd: 8243 },
      { day: '2026-11-30', usd: 9762 },
    ],
  },
}

/**
 * ?stalestats (dev and screenshots only, otto/mamoru#518): read just now, with the 30-day APR withheld; the API sends its
 * last published value, from yesterday, under `last` (`hero`: Total value and Money working withheld as well).
 */
export function staleFixtureStats(now = Date.now(), hero = false): StatsView {
  const at = new Date(now - 60_000).toISOString()
  const before = new Date(now - 26 * 3_600_000).toISOString()
  const snapshots = Object.fromEntries(Object.entries(fixtureStats.snapshots).map(([k, f]) => [k, { ...f, dataAsOf: at }])) as StatsView['snapshots']
  const { apr30d, totalDeposits, moneyWorking, ...rest } = snapshots
  // &stalehero: Total value and Money working withheld too.
  const last: StatsView['snapshots'] = { apr30d: { value: apr30d!.value, dataAsOf: before } }
  if (hero) Object.assign(last, { totalDeposits: { value: totalDeposits!.value, dataAsOf: before }, moneyWorking: { value: moneyWorking!.value, dataAsOf: before } })
  return { ...fixtureStats, dataAsOf: at, snapshots: hero ? rest : { ...rest, totalDeposits, moneyWorking }, last }
}

/**
 * &aprgap (dev and screenshots only, otto/mamoru#518): one incomplete day (25 Nov) inside the series, as the API serves
 * it (Ot, 5 Dec): that day has no daily point and no EARNED PER DAY bar, only its 7-day figure from the days around it;
 * the 30-day and 7-day averages count 29 of 30 and 6 of 7 days.
 */
export function gapFixtureStats(v: StatsView, gap = '2026-11-25'): StatsView {
  const apr = v.series.apr
  const strip = (xs: NonNullable<typeof apr>['all']) => xs.map((p) => (p.day === gap ? { day: p.day, ...(p.apr7d !== undefined ? { apr7d: p.apr7d } : {}) } : p))
  return {
    ...v,
    aprWindow: { apr7d: { days: 6, of: 7, min: 4 }, apr30d: { days: 29, of: 30, min: 15 } },
    series: {
      ...v.series,
      ...(apr ? { apr: { ...apr, all: strip(apr.all) } } : {}),
      ...(v.series.earnedPerDay ? { earnedPerDay: v.series.earnedPerDay.filter((p) => p.day !== gap) } : {}),
    },
  }
}

/**
 * &aprshort (dev and screenshots only, otto/mamoru#518): only 12 of the last 30 days have data points, under the 15 an
 * average needs, so the API withholds the 30-day APR and says how many days it had.
 */
export function shortFixtureStats(v: StatsView): StatsView {
  const { apr30d: _withheld, ...snapshots } = v.snapshots
  return { ...v, snapshots, aprWindow: { apr30d: { days: 12, of: 30, min: 15 } } }
}
