// otto/mamoru#475: the REPORT dialog's period (Last 7 days · Last 30 days · Since start · Custom) as the UTC days the
// report route takes, and the page-side throttle of its DOWNLOAD (the Worker has its own limit, REPORT_LIMIT, 4 a minute
// per account: the page never gets near it, so a refusal there means another tab or a script).

export type ReportPeriod = 'last7' | 'last30' | 'start' | 'custom'
export const REPORT_PERIODS: readonly ReportPeriod[] = ['last7', 'last30', 'start', 'custom']
/** The route's longest range (api/report/route.ts REPORT_MAX_DAYS). */
export const REPORT_MAX_DAYS = 400

const DAY_MS = 86_400_000
export const utcDay = (t: number) => new Date(t).toISOString().slice(0, 10)
const shift = (day: string, days: number) => utcDay(Date.parse(`${day}T00:00:00.000Z`) + days * DAY_MS)
const isDay = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && utcDay(Date.parse(`${s}T00:00:00.000Z`)) === s

/** `opened`: a custom start before the account's first day was moved to it (mockup of 4 Dec: start at opening + a note). */
export type ReportRange = { from: string; to: string; preset: 'last' | 'start' | 'custom'; opened?: string }

/**
 * The days of a period, today included. `since`: the account's first day with a value (vs-idle `since`); without it,
 * Since start is the longest range. Custom: the days typed, or null when they are not a range the route takes.
 */
export function reportRange(period: ReportPeriod, now: number, since: string | null, custom: { from: string; to: string }): ReportRange | null {
  const today = utcDay(now)
  const floor = shift(today, -(REPORT_MAX_DAYS - 1))
  if (period === 'last7') return { from: shift(today, -6), to: today, preset: 'last' }
  if (period === 'last30') return { from: shift(today, -29), to: today, preset: 'last' }
  if (period === 'start') return { from: since && since > floor ? since : floor, to: today, preset: 'start' }
  const { from, to } = custom
  if (!isDay(from) || !isDay(to) || from > to || to > today) return null
  if (since && from < since) return since > to || since < floor ? null : { from: since, to, preset: 'custom', opened: since }
  if (from < floor) return null
  return { from, to, preset: 'custom' }
}

export const REPORT_GAP_MS = 15_000
export const REPORT_WINDOW_MS = 60_000
export const REPORT_BURST = 3

/** Pure: whether a download at `now` goes, given when the earlier ones went. One at a time is the caller's busy flag. */
export function reportAllowed(now: number, past: readonly number[]): boolean {
  const last = past.length ? past[past.length - 1]! : 0
  if (last && now - last < REPORT_GAP_MS) return false
  return past.filter((t) => now - t < REPORT_WINDOW_MS).length < REPORT_BURST
}
