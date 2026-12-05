// Spec 013 STATS-R9 with amendment A1: the k >= 3 owner guard, and the only way a stats figure leaves the server. The
// queries build a GuardInput (every figure with the set of owners behind it and whether it is complete); the route
// sends only what `guardStats` returns. A figure is published only if it is complete, finite, fresh (data at most 1 h
// old) and backed by at least 3 distinct owners (allow-if: anything else withholds). Withheld means absent: A1 has no
// "not counted" state. Distributions merge slices below k into "Other"; while "Other" is itself below k, the smallest
// shown slice joins it (so a hidden slice can never be read as the total minus the rest); if no slice is left to join,
// the whole split is withheld.
// APR series keep their longest run of valid days ending at the last one; the Total value and Earned per day series
// skip incomplete days as gaps but still end at a day the owner guard withholds (otto/mamoru#474). Accepted on purpose (owners' decisions): the
// largest account's value (S9) and the accounts count (S7) are exact, and two readings can be subtracted (plan §3.7).
import type { StatsAprPoint, StatsFigure, StatsSlice, StatsSnapshots, StatsView } from '@mamoru/domain'

export const MIN_OWNERS = 3
export const STALE_MS = 60 * 60 * 1000

/** Allow-if: only a whole number of owners at or above k publishes. NaN, undefined, negatives and fractions withhold. */
export const enoughOwners = (owners: unknown): owners is number => Number.isInteger(owners) && (owners as number) >= MIN_OWNERS

export type Rounding = 'dollars' | 'cents' | 'pct' | 'count'
/** A figure as the queries computed it: plain number (USD, percent or count) with the owners behind it. */
export type GuardFigure = { value: number; owners: ReadonlySet<string>; complete: boolean; dataAsOf: string | null; /** Why it is not complete, for the log (otto/mamoru#518): "run 27 of 30 days". Never published. */ note?: string }
export type GuardSlice = { key: string; usd: number; owners: ReadonlySet<string> }
export type GuardSplit = { slices: GuardSlice[]; complete: boolean; dataAsOf: string | null }
export type GuardAprDay = { day: string; earned: number; capital: number; owners: ReadonlySet<string>; complete: boolean }
/** `collectors`: owners behind `collectedUsd`; the collected part goes out only with 3 of them (review P0). */
export type GuardEarnedDay = { day: string; usd: number; collectedUsd: number; owners: ReadonlySet<string>; collectors: ReadonlySet<string>; complete: boolean }
export type GuardDepositsDay = { day: string; usd: number; owners: ReadonlySet<string>; complete: boolean }

export type SnapshotKey = keyof StatsView['snapshots']
export const ROUNDING: Record<SnapshotKey, Rounding> = {
  totalDeposits: 'dollars', netDeposited: 'dollars', moneyWorking: 'dollars', idleCapital: 'dollars', earned24h: 'cents', totalEarned: 'cents',
  apr7d: 'pct', apr30d: 'pct', totalAccounts: 'count', averageAccount: 'dollars', largestAccount: 'dollars', inStablecoins: 'pct',
}

export type GuardInput = {
  now: Date
  snapshots: Partial<Record<SnapshotKey, GuardFigure>>
  distributions: Partial<Record<keyof StatsView['distributions'], GuardSplit>>
  apr: { all: GuardAprDay[]; base?: GuardAprDay[]; monad?: GuardAprDay[] }
  earnedPerDay: GuardEarnedDay[]
  totalDeposits: GuardDepositsDay[]
  /** The first day of the daily history (the earned figures count from it). */
  since?: string | null
}

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
export const round = (v: number, r: Rounding): number => (r === 'cents' ? Math.round(v * 100) / 100 : r === 'pct' ? Math.round(v * 10) / 10 : Math.round(v))
const fresh = (dataAsOf: string | null, now: Date) => dataAsOf !== null && Number.isFinite(Date.parse(dataAsOf)) && now.getTime() - Date.parse(dataAsOf) <= STALE_MS

/** Which guard withholds a figure, first that applies; null when it is published. No owner, address or amount in it. */
export type WithheldWhy = 'missing' | 'incomplete' | 'not-finite' | 'negative' | 'owners' | 'stale'
export function withheldWhy(f: GuardFigure | undefined, now: Date): WithheldWhy | null {
  if (!f) return 'missing'
  if (!f.complete) return 'incomplete'
  if (!finite(f.value)) return 'not-finite'
  if (f.value < 0) return 'negative'
  if (!enoughOwners(f.owners.size)) return 'owners'
  if (!fresh(f.dataAsOf, now)) return 'stale'
  return null
}

/**
 * otto/mamoru#518: one line per built view naming each snapshot figure withheld and the guard that withheld it (with
 * the APR's run of valid days), so a figure that comes and goes can be traced to its guard in the Worker's logs. Counts
 * only: no owner, address or amount.
 */
export function withheldReport(input: GuardInput): Partial<Record<SnapshotKey, string>> {
  const out: Partial<Record<SnapshotKey, string>> = {}
  for (const key of Object.keys(ROUNDING) as SnapshotKey[]) {
    const f = input.snapshots[key]
    const why = withheldWhy(f, input.now)
    if (why) out[key] = why === 'incomplete' && f?.note ? `${why} (${f.note})` : why === 'owners' ? `${why} (${f!.owners.size})` : why
  }
  return out
}

export function guardFigure(f: GuardFigure | undefined, r: Rounding, now: Date): StatsFigure | undefined {
  if (!f || !f.complete || !finite(f.value) || f.value < 0 || !enoughOwners(f.owners.size) || !fresh(f.dataAsOf, now)) return undefined
  return { value: round(f.value, r), dataAsOf: f.dataAsOf! }
}

export function guardSplit(s: GuardSplit | undefined, now: Date): StatsSlice[] | undefined {
  if (!s || !s.complete || !fresh(s.dataAsOf, now)) return undefined
  const slices = s.slices.filter((x) => finite(x.usd) && x.usd > 0)
  if (!slices.length || s.slices.some((x) => !finite(x.usd) || x.usd < 0)) return undefined
  const shown = slices.filter((x) => enoughOwners(x.owners.size)).sort((a, b) => b.usd - a.usd)
  const hidden = slices.filter((x) => !enoughOwners(x.owners.size))
  const ownersOf = (xs: readonly GuardSlice[]) => new Set(xs.flatMap((x) => [...x.owners])).size
  while (hidden.length && !enoughOwners(ownersOf(hidden)) && shown.length) hidden.push(shown.pop()!)
  if (hidden.length && !enoughOwners(ownersOf(hidden))) return undefined
  const out = shown.map((x) => ({ key: x.key, usd: x.usd }))
  if (hidden.length) out.push({ key: 'Other', usd: hidden.reduce((a, x) => a + x.usd, 0) })
  // Everything merged: a split of one slice says nothing; it is withheld.
  if (!shown.length) return undefined
  const total = out.reduce((a, x) => a + x.usd, 0)
  return out.sort((a, b) => (a.key === 'Other' ? 1 : b.key === 'Other' ? -1 : b.usd - a.usd)).map((x) => ({ key: x.key, usd: round(x.usd, 'dollars'), pct: round((x.usd / total) * 100, 'pct') }))
}

/** The longest run of valid points that ends at the last point; nothing if the last point is not valid. */
export function validSuffix<T>(points: readonly T[], ok: (p: T) => boolean): T[] {
  let i = points.length
  while (i > 0 && ok(points[i - 1]!)) i--
  return points.slice(i)
}

/** How many closed days at the end of a series may be missing or incomplete before the series is considered stale. */
export const MAX_TRAILING_GAP = 3

/**
 * The points a chart may show: trailing incomplete days are dropped (at most MAX_TRAILING_GAP of them: a day whose figures
 * are not all known is not published, and it must not blank the days that are), then the longest valid run ending at
 * the new last point. Contiguity is kept, so a 7-day window never spans a hole. Nothing if more than MAX_TRAILING_GAP
 * days at the end are invalid (the data would be stale).
 */
export function validRun<T>(points: readonly T[], ok: (p: T) => boolean, incomplete: (p: T) => boolean = (p) => !ok(p), maxTrailing = MAX_TRAILING_GAP): T[] {
  let end = points.length
  while (end > 0 && points.length - end < maxTrailing && incomplete(points[end - 1]!)) end--
  return validSuffix(points.slice(0, end), ok)
}

const aprOk = (p: GuardAprDay) => p.complete && finite(p.earned) && finite(p.capital) && p.capital > 0 && enoughOwners(p.owners.size)

/** The APR days behind the 7-day snapshot figure: a figure for now, so at most MAX_TRAILING_GAP days may be missing. */
export const aprRun = (days: readonly GuardAprDay[]): GuardAprDay[] => validRun(days, aprOk, (p) => !p.complete)

/**
 * The days a TOTAL VALUE or EARNED PER DAY chart publishes (otto/mamoru#474): from the last day back, every valid day;
 * a day that is not complete (no daily close, a figure not known: 25 Oct 2026) is skipped as a gap and no longer blanks
 * the days before it. A complete day withheld by the owner guard (or not finite) still ends the series there, as
 * before: published days on both sides of it would let Total earned minus the published days give that one day.
 * The APR series use it too (otto/mamoru#518); their 7-day figure is given only where its 7 days are all published.
 */
export function seriesDays<T>(points: readonly T[], ok: (p: T) => boolean, incomplete: (p: T) => boolean): T[] {
  const out: T[] = []
  for (let i = points.length - 1; i >= 0; i--) {
    const p = points[i]!
    if (incomplete(p)) continue
    if (!ok(p)) break
    out.push(p)
  }
  return out.reverse()
}

const DAY_MS = 86_400_000
const dayIndex = (day: string): number => Math.round(Date.parse(`${day}T00:00:00Z`) / DAY_MS)

/**
 * Daily APR (percent) and, once 7 valid days exist, the 7-day figure from 7-day sums (capital-weighted, no compounding).
 * otto/mamoru#518 (beta, 5 Dec): an incomplete day (one unpriced vault interval on 3 Dec) is a gap, as in EARNED PER
 * DAY: that day has no point and the days before it stay. A complete day withheld by the owner guard still ends the
 * series there (seriesDays). The 7-day figure is given only on a day whose 7 calendar days are all published, so it
 * never spans a gap.
 */
export function guardApr(days: readonly GuardAprDay[] | undefined): StatsAprPoint[] | undefined {
  const run = seriesDays(days ?? [], aprOk, (p) => !p.complete)
  if (!run.length) return undefined
  return run.map((p, i) => {
    const point: StatsAprPoint = { day: p.day, apr: round((p.earned / p.capital) * 365 * 100, 'pct') }
    if (i >= 6 && dayIndex(p.day) - dayIndex(run[i - 6]!.day) === 6) {
      const w = run.slice(i - 6, i + 1)
      const owners = new Set(w.flatMap((x) => [...x.owners]))
      if (enoughOwners(owners.size)) point.apr7d = round((w.reduce((a, x) => a + x.earned, 0) / w.reduce((a, x) => a + x.capital, 0)) * 365 * 100, 'pct')
    }
    return point
  })
}

export function guardStats(input: GuardInput): StatsView {
  const now = input.now
  const snapshots: StatsView['snapshots'] = {}
  for (const key of Object.keys(ROUNDING) as SnapshotKey[]) {
    const f = guardFigure(input.snapshots[key], ROUNDING[key], now)
    if (f) snapshots[key] = f
  }
  const distributions: StatsView['distributions'] = {}
  for (const key of ['byToken', 'byChain', 'byPlace'] as const) {
    const d = guardSplit(input.distributions[key], now)
    if (d) distributions[key] = d
  }
  const all = guardApr(input.apr.all)
  const base = guardApr(input.apr.base)
  const monad = guardApr(input.apr.monad)
  const earnedPerDay = seriesDays(input.earnedPerDay, (p) => p.complete && finite(p.usd) && finite(p.collectedUsd) && enoughOwners(p.owners.size), (p) => !p.complete).map((p) => ({
    day: p.day,
    usd: round(p.usd, 'cents'),
    ...(enoughOwners(p.collectors.size) || p.collectedUsd === 0 ? { collectedUsd: round(p.collectedUsd, 'cents') } : {}),
  }))
  const totalDeposits = seriesDays(input.totalDeposits, (p) => p.complete && finite(p.usd) && enoughOwners(p.owners.size), (p) => !p.complete).map((p) => ({ day: p.day, usd: round(p.usd, 'dollars') }))
  const series: StatsView['series'] = {}
  if (all) series.apr = { all, ...(base ? { base } : {}), ...(monad ? { monad } : {}) }
  if (earnedPerDay.length) series.earnedPerDay = earnedPerDay
  if (totalDeposits.length) series.totalDeposits = totalDeposits
  // The view's time is its oldest chain read; the accounts count is read at request time and does not set it.
  const since = snapshots.totalEarned && input.since && /^\d{4}-\d{2}-\d{2}$/.test(input.since) ? input.since : undefined
  const times = Object.entries(snapshots).filter(([k]) => k !== 'totalAccounts').map(([, f]) => f.dataAsOf).sort()
  return { dataAsOf: times[0] ?? null, ...(since ? { since } : {}), snapshots, distributions, series }
}

/**
 * A view as it may be served at `now`: snapshot figures whose data is older than STALE_MS are dropped, and if the
 * view's own data is stale the distributions go too (review P1: a cached copy must not outlive its figures).
 */
export function withoutStale(view: StatsView, now: Date): StatsView {
  const ok = (at: string | null) => at !== null && now.getTime() - Date.parse(at) <= STALE_MS
  const snapshots = Object.fromEntries(Object.entries(view.snapshots).filter(([k, f]) => k === 'totalAccounts' || ok(f.dataAsOf))) as StatsView['snapshots']
  const { since, ...rest } = view
  return { ...rest, ...(since && snapshots.totalEarned ? { since } : {}), snapshots, distributions: ok(view.dataAsOf) ? view.distributions : {} }
}

const published = (f: unknown): f is StatsFigure =>
  typeof f === 'object' && f !== null && finite((f as StatsFigure).value) && (f as StatsFigure).value >= 0 && typeof (f as StatsFigure).dataAsOf === 'string' && Number.isFinite(Date.parse((f as StatsFigure).dataAsOf))

/**
 * otto/mamoru#518 (prototype v26e): the last value published for each snapshot figure, newest per figure, across the
 * given sets (a view's snapshots, the `last` a stored view carries). Only values that left the guard reach these sets.
 * Sets go oldest publication first: on a dataAsOf tie the later set wins, so a recomputed figure replaces the older one.
 */
export function lastPublished(...sets: (StatsSnapshots | undefined | null)[]): StatsSnapshots {
  const out: StatsSnapshots = {}
  for (const set of sets) {
    if (!set || typeof set !== 'object') continue
    for (const key of Object.keys(ROUNDING) as SnapshotKey[]) {
      const f: unknown = set[key]
      const had = out[key]
      if (published(f) && (!had || Date.parse(f.dataAsOf) >= Date.parse(had.dataAsOf))) out[key] = { value: f.value, dataAsOf: f.dataAsOf }
    }
  }
  return out
}

/**
 * The view as served at `now` (withoutStale), and otto/mamoru#518 (prototype v26e): for each snapshot figure it does not
 * carry now, the last value published for it under `last`, so the card keeps it, dated, instead of going blank.
 */
export function servedView(view: StatsView, now: Date): StatsView {
  const { last: kept, ...rest } = view
  const out = withoutStale(rest, now)
  const known = lastPublished(kept, view.snapshots)
  const last: StatsSnapshots = {}
  for (const key of Object.keys(known) as SnapshotKey[]) if (!out.snapshots[key]) last[key] = known[key]
  return Object.keys(last).length ? { ...out, last } : out
}
