// otto/mamoru#468: a period's rows (yield, price movement, network, Mamoru fee, net vs. idle USDC) from the vs-idle
// series, as the difference of two of its points. Pure, no DOM: the Portfolio's top row and the account report
// (otto/mamoru#476, api/report/data.ts) both read their figures here, so the report says what the top row says.

export type Period = '1W' | '1M' | 'ALL'
export const PERIODS: readonly Period[] = ['1W', '1M', 'ALL']
export const PERIOD_DAYS: Record<Exclude<Period, 'ALL'>, number> = { '1W': 7, '1M': 30 }

/** One point of GET .../vs-idle `series` (api/accounts/vs-idle.ts SeriesPoint): rows up to that UTC day's end. */
export type RowsPoint = { day: string; netUsd: number; yieldUsd?: number; costsUsd?: number; feeUsd?: number }

/** One period's figures, in cents: the rows add up to `net` by construction. */
export type PeriodView = {
  since: string
  yield: number
  price: number
  network: number
  fee: number
  net: number
}

const c = (usd: number | undefined) => Math.round((usd ?? 0) * 100)
/** The point before the first day: nothing earned, nothing deposited. */
const ZERO: RowsPoint = { day: '', netUsd: 0, yieldUsd: 0, costsUsd: 0, feeUsd: 0 }

/** The rows between two points: each the difference of its running totals; the price move is the residual. */
export function rowsBetween(base: RowsPoint, end: RowsPoint, since: string): PeriodView {
  const net = c(end.netUsd) - c(base.netUsd)
  const yld = c(end.yieldUsd) - c(base.yieldUsd)
  // Network is the costs row of the API: the gas the Safe paid plus the engine's realized slippage (vs-idle.ts).
  const network = c(end.costsUsd) - c(base.costsUsd)
  const fee = c(end.feeUsd) - c(base.feeUsd)
  return { since, yield: yld, price: net - yld - network - fee, network, fee, net }
}

/**
 * The period's rows from the series: the difference between its last point and the point before the period (the zero
 * before the first day for ALL, or when the account is younger than the period). The price move is the residual.
 * Null when there is no series (the baseline is not complete) or the points do not carry their rows.
 */
export function periodView(v: { series: RowsPoint[]; since: string | null }, period: Period): PeriodView | null {
  const s = v.series
  if (!s.length || s.some((p) => p.yieldUsd === undefined)) return null
  const n = period === 'ALL' ? Infinity : PERIOD_DAYS[period]
  const all = s.length <= n
  const rows = all ? s : s.slice(-(n + 1))
  return rowsBetween(all ? ZERO : rows[0]!, s[s.length - 1]!, all ? (v.since ?? s[0]!.day) : rows[0]!.day)
}

/**
 * otto/mamoru#476: the same rows for any UTC days `from`..`to` (inclusive): the last point on or before `to` against the
 * last point before `from` (the zero when there is none: the account started inside the range). `base` and `end` are
 * the points used (null base: the zero), so a caller can read the balance and the deposits at the same two closes.
 */
export function rangeView(series: RowsPoint[], from: string, to: string): { rows: PeriodView; base: RowsPoint | null; end: RowsPoint } | null {
  if (!series.length || series.some((p) => p.yieldUsd === undefined)) return null
  const end = series.filter((p) => p.day <= to).at(-1)
  if (!end || end.day < from) return null
  const base = series.filter((p) => p.day < from).at(-1) ?? null
  return { rows: rowsBetween(base ?? ZERO, end, base ? base.day : series[0]!.day), base, end }
}
