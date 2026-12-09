// Spec 013 STATS-R9 with amendment A1: the k >= 3 owner guard, and the only way a stats figure leaves the server. The
// queries build a GuardInput (every figure with the set of owners behind it and whether it is complete); the route
// sends only what `guardStats` returns. A figure is published only if it is complete, finite, fresh (data at most 1 h
// old) and backed by at least 3 distinct owners (allow-if: anything else withholds). Withheld means absent: A1 has no
// "not counted" state. Distributions (by asset, chain, place): since otto/mamoru#455 (Ot, 9 Dec) a slice is named
// whatever its owners; the whole split still needs 3 (see guardSplit).
// The APR, Total value and Earned per day series skip incomplete days as gaps but still end at a day the owner guard
// withholds (otto/mamoru#474, #518); APR averages count the days of their window that have data points (#518). Accepted on purpose (owners' decisions): the
// largest account's value (S9) and the accounts count (S7) are exact, and two readings can be subtracted (plan §3.7).
import type { StatsAprPoint, StatsFigure, StatsSlice, StatsSnapshots, StatsView, StatsWindow } from '@mamoru/domain'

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
  /** otto/mamoru#518: the APR averages' windows, from aprWindowFigure (published only when a day was missing). */
  aprWindow?: Partial<Record<'apr7d' | 'apr30d', StatsWindow>>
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

/** otto/mamoru#455 (Ot, 9 Dec): up to this many slices every one is named; past it the rest go into Other. */
export const MAX_NAMED_SLICES = 3
/** Slices named even past MAX_NAMED_SLICES (Ot, 9 Dec: USDC and WETH are never grouped). */
export const PINNED_SLICES: Partial<Record<keyof StatsView['distributions'], readonly string[]>> = { byToken: ['USDC', 'WETH'] }

/**
 * A distribution as published: complete and fresh, or nothing. otto/mamoru#455 (Ot, 9 Dec): the split is aggregate
 * figures anyone can read on chain, so the owner guard no longer groups a slice (the whole split still needs 3 owners); every slice is named while
 * there are at most MAX_NAMED_SLICES, a split of one slice (all on one chain) is shown as 100%, and past that the
 * pinned slices (or the two largest, with none pinned) stay named and the rest go into Other with its parts.
 */
export function guardSplit(s: GuardSplit | undefined, now: Date, pinned: readonly string[] = []): StatsSlice[] | undefined {
  if (!s || !s.complete || !fresh(s.dataAsOf, now)) return undefined
  if (s.slices.some((x) => !finite(x.usd) || x.usd < 0)) return undefined
  const byUsd = (a: GuardSlice, b: GuardSlice) => b.usd - a.usd || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
  // A slice that rounds to $0 says nothing (dust): left out, also from Other's parts.
  const slices = s.slices.filter((x) => round(x.usd, 'dollars') > 0).sort(byUsd)
  // S17 stays: the slices add up to the platform's total, so they go out only with 3 owners behind what is published.
  if (!slices.length || !enoughOwners(new Set(slices.flatMap((x) => [...x.owners])).size)) return undefined
  let named = slices
  let rest: GuardSlice[] = []
  if (slices.length > MAX_NAMED_SLICES) {
    const pin = slices.filter((x) => pinned.includes(x.key))
    const keep = new Set([...pin, ...slices.filter((x) => !pinned.includes(x.key)).slice(0, Math.max(0, 2 - pin.length))])
    named = slices.filter((x) => keep.has(x))
    rest = slices.filter((x) => !keep.has(x))
  }
  const total = slices.reduce((a, x) => a + x.usd, 0)
  const share = (usd: number) => round((usd / total) * 100, 'pct')
  const out: StatsSlice[] = named.map((x) => ({ key: x.key, usd: round(x.usd, 'dollars'), pct: share(x.usd) }))
  if (rest.length) {
    const usd = rest.reduce((a, x) => a + x.usd, 0)
    out.push({ key: 'Other', usd: round(usd, 'dollars'), pct: share(usd), parts: rest.map((x) => ({ key: x.key, usd: round(x.usd, 'dollars'), pct: share(x.usd) })) })
  }
  return out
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
 * otto/mamoru#518 (Ot, 5 Dec): the fewest days with data points an average over `of` days needs: half the window,
 * rounded up (4 of 7, 15 of 30). Below it the average is withheld, with the reason.
 */
export const minWindowDays = (of: number): number => Math.ceil(of / 2)

const aprOf = (w: readonly GuardAprDay[]): number => (w.reduce((a, x) => a + x.earned, 0) / w.reduce((a, x) => a + x.capital, 0)) * 365 * 100

/**
 * otto/mamoru#518 (Ot, 5 Dec): an APR snapshot figure over the last `of` closed days (S6: 7, S6b: 30), capital-weighted.
 * It is computed over the days of that window that have data points (complete and backed by 3 owners); a day without
 * them is left out, not a reason to withhold the whole figure. `window` says how many days it covers when one was
 * missing. Under minWindowDays, or with a history shorter than the window, it is not complete and the note says why.
 * As before, up to MAX_TRAILING_GAP incomplete days at the end (a daily close not written yet) move the window back
 * instead of counting as missing, so a late close does not put a note on the card every night.
 */
export function aprWindowFigure(days: readonly GuardAprDay[], of: number): { value: number; owners: Set<string>; complete: boolean; note?: string; window?: StatsWindow } {
  let end = days.length
  while (end > 0 && days.length - end < MAX_TRAILING_GAP && !days[end - 1]!.complete) end--
  const span = days.slice(0, end).slice(-of)
  const valid = span.filter(aprOk)
  const owners = new Set(valid.flatMap((d) => [...d.owners]))
  const min = minWindowDays(of)
  // More incomplete days at the end than that: the data is stale, not a gap; the figure for now is withheld.
  if (end > 0 && !days[end - 1]!.complete) return { value: Number.NaN, owners, complete: false, note: `stale: over ${MAX_TRAILING_GAP} trailing days incomplete` }
  if (span.length < of) return { value: Number.NaN, owners, complete: false, note: `history ${span.length} of ${of} days` }
  const window = valid.length < of ? { days: valid.length, of, min } : undefined
  if (valid.length < min) return { value: Number.NaN, owners, complete: false, note: `days ${valid.length} of ${of}`, window }
  return { value: aprOf(valid), owners, complete: true, ...(window ? { window } : {}) }
}

/**
 * Daily APR (percent) and its 7-day figure from 7-day sums (capital-weighted, no compounding).
 * otto/mamoru#518 (beta, 5 Dec): an incomplete day (one unpriced vault interval on 3 Dec) is a gap, as in EARNED PER
 * DAY: that day has no daily point and the days before it stay. A complete day withheld by the owner guard still ends
 * the series there (seriesDays). Ot, 5 Dec: the 7-day figure averages the published days of its 7 calendar days, given
 * only with at least minWindowDays(7) of them; a gap day inside the series gets a point with that figure alone
 * (averaged from the days around it), so the line keeps going and the page can mark the date.
 */
export function guardApr(days: readonly GuardAprDay[] | undefined): StatsAprPoint[] | undefined {
  const run = seriesDays(days ?? [], aprOk, (p) => !p.complete)
  if (!run.length) return undefined
  const byIndex = new Map(run.map((p) => [dayIndex(p.day), p]))
  const first = dayIndex(run[0]!.day)
  const last = dayIndex(run[run.length - 1]!.day)
  const out: StatsAprPoint[] = []
  for (let i = first; i <= last; i++) {
    const p = byIndex.get(i)
    const point: StatsAprPoint = { day: new Date(i * DAY_MS).toISOString().slice(0, 10) }
    if (p) point.apr = round((p.earned / p.capital) * 365 * 100, 'pct')
    const w: GuardAprDay[] = []
    for (let j = i - 6; j <= i; j++) if (byIndex.has(j)) w.push(byIndex.get(j)!)
    // Only once the series spans 7 calendar days, as the snapshot figure (aprWindowFigure: a shorter history is withheld).
    if (i >= first + 6 && w.length >= minWindowDays(7) && enoughOwners(new Set(w.flatMap((x) => [...x.owners])).size)) point.apr7d = round(aprOf(w), 'pct')
    // A gap day with no 7-day figure either carries nothing: it is left to the page's empty slot.
    if (point.apr !== undefined || point.apr7d !== undefined) out.push(point)
  }
  return out
}

const isWindow = (w: unknown): w is StatsWindow =>
  typeof w === 'object' && w !== null && [w as StatsWindow].every((x) => Number.isInteger(x.days) && Number.isInteger(x.of) && Number.isInteger(x.min) && x.days >= 0 && x.days < x.of && x.min > 0 && x.min <= x.of)

export function guardStats(input: GuardInput): StatsView {
  const now = input.now
  const snapshots: StatsView['snapshots'] = {}
  for (const key of Object.keys(ROUNDING) as SnapshotKey[]) {
    const f = guardFigure(input.snapshots[key], ROUNDING[key], now)
    if (f) snapshots[key] = f
  }
  const distributions: StatsView['distributions'] = {}
  for (const key of ['byToken', 'byChain', 'byPlace'] as const) {
    const d = guardSplit(input.distributions[key], now, PINNED_SLICES[key])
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
  const aprWindow: NonNullable<StatsView['aprWindow']> = {}
  // A window goes out with its published average, or alone as the reason the average is withheld (too few days, on
  // fresh data); never beside an average withheld for another reason (review of 78bc4da).
  for (const key of ['apr7d', 'apr30d'] as const) {
    const w = input.aprWindow?.[key]
    if (isWindow(w) && (snapshots[key] || (w.days < w.min && fresh(input.snapshots[key]?.dataAsOf ?? null, now)))) aprWindow[key] = { days: w.days, of: w.of, min: w.min }
  }
  // The view's time is its oldest chain read; the accounts count is read at request time and does not set it.
  const since = snapshots.totalEarned && input.since && /^\d{4}-\d{2}-\d{2}$/.test(input.since) ? input.since : undefined
  const times = Object.entries(snapshots).filter(([k]) => k !== 'totalAccounts').map(([, f]) => f.dataAsOf).sort()
  return { dataAsOf: times[0] ?? null, ...(since ? { since } : {}), snapshots, ...(Object.keys(aprWindow).length ? { aprWindow } : {}), distributions, series }
}

/**
 * A view as it may be served at `now`: snapshot figures whose data is older than STALE_MS are dropped, and if the
 * view's own data is stale the distributions go too (review P1: a cached copy must not outlive its figures).
 */
export function withoutStale(view: StatsView, now: Date): StatsView {
  const ok = (at: string | null) => at !== null && now.getTime() - Date.parse(at) <= STALE_MS
  const snapshots = Object.fromEntries(Object.entries(view.snapshots).filter(([k, f]) => k === 'totalAccounts' || ok(f.dataAsOf))) as StatsView['snapshots']
  const { since, aprWindow, ...rest } = view
  // otto/mamoru#518: an average's window leaves with its figure, or with the view's data when it is the reason alone.
  const windows: NonNullable<StatsView['aprWindow']> = {}
  for (const key of ['apr7d', 'apr30d'] as const) {
    const w = aprWindow?.[key]
    if (w && (snapshots[key] || (w.days < w.min && ok(view.dataAsOf)))) windows[key] = w
  }
  return { ...rest, ...(since && snapshots.totalEarned ? { since } : {}), snapshots, ...(Object.keys(windows).length ? { aprWindow: windows } : {}), distributions: ok(view.dataAsOf) ? view.distributions : {} }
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
