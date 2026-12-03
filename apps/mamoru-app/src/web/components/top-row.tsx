// otto/mamoru#468: the Portfolio's top row as prototype v23 (Brais and Ot, 30 Nov): actions, Total value with its
// `deposited` line, the vs. idle USDC pill that opens the breakdown card, the two APRs, and the chart by period.
// Figures come from GET .../vs-idle (api/accounts/vs-idle.ts). The selected period (1W / 1M / ALL, ALL by default)
// drives the pill, `since` and the breakdown together, from the same two series points, so the rows add up to the pill
// to the cent. A figure that is not known says n/a.
// otto/mamoru#486 (mockup v32): v23 proportions a step smaller, buttons with a key edge (v28), the breakdown without a
// Costs row (Network and Mamoru fee rows), tap the total to mask the money, and the chart is Total value by day against
// the net deposited by day (a step on each deposit or withdrawal), not the period's net.
import { useEffect, useId, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import type { VsIdleView } from '../api/client.ts'
import { setAmountsHidden, useAmountsHidden } from '../lib/mask.ts'
import { InfoPopover } from './ui.tsx'
import { Fig, MaskText, TweenPct, TweenUsd } from './motion.tsx'
import { dayLabel, EMERALD } from './charts.tsx'
import '../top-row.css'

export const topRowCopy = {
  report: 'Report',
  add: 'Add capital',
  withdraw: 'Withdraw',
  total: 'Total value',
  deposited: 'deposited',
  vsIdle: 'vs. idle USDC',
  since: 'since',
  apr30: '30-day avg',
  apr24: 'last 24h',
  aprTip: 'Your own figures, read from the blockchain: fees collected, vault growth, deposits and withdrawals. First 30 days: Mamoru average.',
  breakdown: 'Breakdown',
  yield: 'Yield',
  price: 'Price movement',
  network: 'Network',
  fee: 'Mamoru fee',
  foot: (deposited: string) => `Compared with keeping ${deposited} USDC idle.`,
  close: 'Close',
  // otto/mamoru#517 (7, mock v26): the privacy toggle next to TOTAL VALUE, one fixed width for both words.
  hide: 'Hide',
  show: 'Show',
  hideLabel: 'Hide amounts',
  na: 'n/a',
}

/** REPORT ships with the "User report v1" milestone (otto/mamoru#475); until then it is not shown. */
export const REPORT_READY = false

export type Period = '1W' | '1M' | 'ALL'
export const PERIODS: readonly Period[] = ['1W', '1M', 'ALL']
const PERIOD_DAYS: Record<Exclude<Period, 'ALL'>, number> = { '1W': 7, '1M': 30 }

const ALERT = '#9b2c2c'
const STONE = '#8a8578'
const num = (n: number) => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const c = (usd: number | undefined) => Math.round((usd ?? 0) * 100)
/** A signed figure as the mock writes it: +19.16 and −8.44 (a real minus sign). */
export const signed = (n: number) => `${n < 0 ? '−' : '+'}${num(Math.abs(n))}`

/** One period's figures, in cents: the rows add up to `net` by construction. */
export type PeriodView = {
  since: string
  yield: number
  price: number
  network: number
  fee: number
  net: number
}

/**
 * The period's rows from the series: the difference between its last point and the point before the period (the zero
 * before the first day for ALL, or when the account is younger than the period). The price move is the residual.
 * Null when there is no series (the baseline is not complete) or the points do not carry their rows.
 */
export function periodView(v: Pick<VsIdleView, 'series' | 'since'>, period: Period): PeriodView | null {
  const s = v.series
  if (!s.length || s.some((p) => p.yieldUsd === undefined)) return null
  const n = period === 'ALL' ? Infinity : PERIOD_DAYS[period]
  const all = s.length <= n
  const rows = all ? s : s.slice(-(n + 1))
  const base = all ? { netUsd: 0, yieldUsd: 0, costsUsd: 0, feeUsd: 0 } : rows[0]!
  const end = s[s.length - 1]!
  const net = c(end.netUsd) - c(base.netUsd)
  const yld = c(end.yieldUsd) - c(base.yieldUsd)
  // Network is the costs row of the API: the gas the Safe paid plus the engine's realized slippage (vs-idle.ts).
  const network = c(end.costsUsd) - c(base.costsUsd)
  const fee = c(end.feeUsd) - c(base.feeUsd)
  return {
    since: all ? (v.since ?? s[0]!.day) : rows[0]!.day,
    yield: yld,
    price: net - yld - network - fee,
    network,
    fee,
    net,
  }
}

/** The last n days plus the day before (all of it for ALL); one point is no chart. */
function lastDays<T>(s: T[], period: Period): T[] | null {
  const n = period === 'ALL' ? Infinity : PERIOD_DAYS[period]
  const rows = s.length <= n ? s : s.slice(-(n + 1))
  return rows.length > 1 ? rows : null
}

/** otto/mamoru#481: Total value by day for the period, from `values` (its last point is the Total value shown). */
export function valueRows(v: Pick<VsIdleView, 'values'>, period: Period): { day: string; usd: number }[] | null {
  return lastDays(v.values ?? [], period)
}

/** One day of the chart: Total value, and the net deposited that day when the baseline is vouched. */
export type ChartRow = { day: string; usd: number; dep?: number }

/**
 * otto/mamoru#486: the chart's days. The line is Total value by day (`values`, ending on the figure shown). With a
 * complete baseline each day also carries its net deposited, value − net vs. idle of that day (`series`, the same
 * close), so it steps on each deposit or withdrawal day; days the series does not reach are left out. While net
 * deposited is not complete (Ot, 2 Dec): the value line alone.
 */
export function chartRows(v: Pick<VsIdleView, 'values' | 'series' | 'netDeposited'>, period: Period): ChartRow[] | null {
  const values = v.values ?? []
  if (v.netDeposited.status !== 'complete' || !v.series.length) return lastDays<ChartRow>(values, period)
  const net = new Map(v.series.map((p) => [p.day, p.netUsd]))
  const rows: ChartRow[] = []
  for (const p of values) {
    const n = net.get(p.day)
    if (n !== undefined) rows.push({ day: p.day, usd: p.usd, dep: (c(p.usd) - c(n)) / 100 })
  }
  return lastDays(rows, period)
}

const Icon = ({ d, size = 16 }: { d: string; size?: number }) => (
  <svg className="ic" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
    <path d={d} />
  </svg>
)
const DOWN = 'M8 2v9M4.5 7.5 8 11l3.5-3.5M2.5 14h11'
const UP = 'M8 11V2M4.5 5.5 8 2l3.5 3.5M2.5 14h11'

/** REPORT · ADD CAPITAL · WITHDRAW in one row (REPORT once the report ships); buttons as mockup v28. */
export function TopActions({ onAdd, onWithdraw, addOff, withdrawOff, onReport }: { onAdd: () => void; onWithdraw: () => void; addOff: boolean; withdrawOff: boolean; onReport?: () => void }) {
  return (
    <div className="tr-acts">
      {REPORT_READY && onReport ? (
        <button type="button" className="tr-rep" onClick={onReport} data-testid="report-button">
          <Icon d="M8 2v8M4.5 6.5 8 10l3.5-3.5M2.5 13.5h11" size={14} />
          <span>{topRowCopy.report}</span>
        </button>
      ) : null}
      {/* otto/mamoru#208: the add dialog needs the live read (address, cap); off while only a past one shows. */}
      <button type="button" className="tr-btn dark" onClick={onAdd} disabled={addOff}>
        <Icon d={DOWN} />
        {topRowCopy.add}
      </button>
      {/* otto/mamoru#135: never disabled on the poll's balance; the operator's prepare reads the chain and says why. */}
      <button type="button" className="tr-btn" data-testid="withdraw-button" onClick={onWithdraw} disabled={withdrawOff}>
        <Icon d={UP} />
        {topRowCopy.withdraw}
      </button>
    </div>
  )
}

/**
 * The breakdown card (v32): Yield · Price movement · Network · Mamoru fee, one size, then vs. idle USDC. Network and
 * Mamoru fee: label in ink, figure in red. The rows add up to the total.
 */
export function BreakdownCard({ p, deposited, onClose }: { p: PeriodView; deposited: number; onClose?: () => void }) {
  const row = (id: string, label: string, cents: number, cls: string) => (
    <tr data-testid={id}>
      <td>{label}</td>
      <td className={`v ${cls}`}>
        <Fig text={signed(cents / 100)} />
      </td>
    </tr>
  )
  return (
    <div className="tr-card" role="dialog" aria-label={`${topRowCopy.breakdown} · ${topRowCopy.since} ${dayLabel(p.since)}`} data-testid="breakdown">
      <div className="tr-ph">
        <span>
          {topRowCopy.breakdown} · {topRowCopy.since} {dayLabel(p.since)}
        </span>
        {onClose ? (
          <button type="button" className="tr-x" aria-label={topRowCopy.close} onClick={onClose}>
            ×
          </button>
        ) : null}
      </div>
      <table>
        <tbody>
          {row('bd-yield', topRowCopy.yield, p.yield, p.yield < 0 ? 'n' : 'p')}
          {row('bd-price', topRowCopy.price, p.price, p.price < 0 ? 'n' : 'p')}
          {row('bd-network', topRowCopy.network, p.network, 'a')}
          {row('bd-fee', topRowCopy.fee, p.fee, 'a')}
          <tr className="t" data-testid="bd-net">
            <td>{topRowCopy.vsIdle}</td>
            <td className={`v ${p.net < 0 ? 'a' : 'e'}`}>
              <Fig text={signed(p.net / 100)} />
            </td>
          </tr>
        </tbody>
      </table>
      <div className="tr-foot">
        <MaskText text={topRowCopy.foot(num(deposited))} amount={num(deposited)} />
      </div>
    </div>
  )
}

/** The pill: ▲ +19.16 USDC with the chevron that opens the breakdown; red and ▼ below the baseline. */
function Pill({ p, open, onToggle, cardId }: { p: PeriodView | null; open: boolean; onToggle: () => void; cardId: string }) {
  if (!p) return <span className="tr-pill na" data-testid="vs-idle-net">{topRowCopy.na}</span>
  const down = p.net < 0
  return (
    <button type="button" className={`tr-pill ${down ? 'down' : 'up'}`} aria-expanded={open} aria-controls={cardId} onClick={onToggle} data-testid="vs-idle-toggle">
      <span className="tri" aria-hidden="true">
        <svg viewBox="0 0 18 13">
          <path d={down ? 'M9 13l9-13H0z' : 'M9 0l9 13H0z'} fill="currentColor" />
        </svg>
      </span>
      <span data-testid="vs-idle-net">
        <TweenUsd raw={String(Math.abs(p.net) * 10_000)} prefix={down ? '−' : '+'} countUp />
      </span>
      <span className="u">USDC</span>
      {/* otto/mamoru#517 (2, mock v26): a round button with an ink ring at rest, a thick arrow; half a turn when open. */}
      <span className={`chev${open ? ' is-open' : ''}`} aria-hidden="true" data-testid="vs-idle-chev">
        <svg viewBox="0 0 20 13">
          <path d="M3 3.5 10 10l7-6.5" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </span>
    </button>
  )
}

function Apr({ pct, what, info, testid }: { pct: number | null; what: string; info?: ReactNode; testid: string }) {
  return (
    <div className="tr-apr">
      <p className={`n${pct === null ? ' na' : ''}`} data-testid={testid}>
        {pct === null ? topRowCopy.na : <TweenPct value={pct} countUp />}
      </p>
      <p className="c">
        <b>APR</b> · {what} {info}
      </p>
    </div>
  )
}

const EYE = 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z'
/** otto/mamoru#517 (7, mock v26): HIDE / SHOW beside TOTAL VALUE, one fixed width, so switching moves nothing. */
function PrivacyToggle({ hidden }: { hidden: boolean }) {
  return (
    <button type="button" className="tr-eye" aria-pressed={hidden} aria-label={topRowCopy.hideLabel} onClick={() => setAmountsHidden(!hidden)} data-testid="mask-toggle">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
        <path d={EYE} />
        {hidden ? <path d="M4 4l16 16" /> : <circle cx="12" cy="12" r="3" />}
      </svg>
      <span className="t" aria-hidden="true">
        {hidden ? topRowCopy.show : topRowCopy.hide}
      </span>
    </button>
  )
}

/**
 * Total value, vs. idle USDC with its breakdown, the two APRs, and the chart; `total` is what Total value shows (the
 * caller picks the figure), `under` what goes under the deposited line (past reading, transfers, scope notes).
 */
export function TopRow({ v, total, totalPast = false, under, mamoruAprPct }: { v: VsIdleView | null | undefined; total: ReactNode; totalPast?: boolean; under?: ReactNode; mamoruAprPct: number | null }) {
  const [period, setPeriod] = useState<Period>('ALL')
  const [open, setOpen] = useState(false)
  const hidden = useAmountsHidden()
  const cardId = useId()
  const wrap = useRef<HTMLDivElement>(null)
  const p = v && v.breakdown?.netUsd != null ? periodView(v, period) : null
  const complete = !!v && v.netDeposited.status === 'complete'
  const apr30 = v ? (v.apr.pct ?? (v.apr.reason === 'first-30-days' ? mamoruAprPct : null)) : null
  const apr24 = v?.apr24h?.pct ?? null
  const rows = v ? chartRows(v, period) : null
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false)
    const onDown = (e: MouseEvent) => wrap.current && !wrap.current.contains(e.target as Node) && setOpen(false)
    window.addEventListener('keydown', onKey)
    window.addEventListener('mousedown', onDown)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('mousedown', onDown)
    }
  }, [open])
  return (
    <div className="tr-main">
      <div className="tr-left">
        <div>
          <div className="tr-lbl">
            <span id="total-title">{topRowCopy.total}</span>
            {/* otto/mamoru#486 (12), #517 (7): the toggle masks every money figure on the page; again to show them. */}
            <PrivacyToggle hidden={hidden} />
          </div>
          <p className={`tr-tv${totalPast ? ' past' : ''}`} data-testid="total">
            <span className="n">{typeof total === 'string' ? <Fig text={total} /> : total}</span>
            <span className="u">USDC</span>
          </p>
          {/* otto/mamoru#481: until the operator vouches for every flow, the net deposited is the one figure not known. */}
          {v ? (
            <p className="tr-dep" data-testid="deposited">
              {topRowCopy.deposited} <b>{complete ? <Fig text={num(v.netDeposited.usd)} /> : topRowCopy.na}</b>
            </p>
          ) : null}
          {under}
        </div>
        <div className="tr-blk" data-testid="vs-idle">
          <p className="tr-lbl sm">{topRowCopy.vsIdle}</p>
          <div className="tr-pw" ref={wrap}>
            <Pill p={p} open={open} onToggle={() => setOpen((o) => !o)} cardId={cardId} />
            {open && p ? (
              <div id={cardId}>
                <BreakdownCard p={p} deposited={v!.netDeposited.usd} onClose={() => setOpen(false)} />
              </div>
            ) : null}
          </div>
          {p ? (
            <p className="tr-cap" data-testid="vs-idle-since">
              {topRowCopy.since} {dayLabel(p.since)}
            </p>
          ) : null}
        </div>
        <div className="tr-aprs">
          <Apr pct={apr30} what={topRowCopy.apr30.toUpperCase()} testid="vs-idle-apr" info={<InfoPopover label={`About "APR · ${topRowCopy.apr30}"`}>{topRowCopy.aprTip}</InfoPopover>} />
          <Apr pct={apr24} what={topRowCopy.apr24.toUpperCase()} testid="vs-idle-apr24" />
        </div>
      </div>
      <div className="tr-right">
        <div className="tr-tabs" role="group" aria-label="Period">
          {PERIODS.map((o) => (
            <button key={o} type="button" aria-pressed={period === o} onClick={() => setPeriod(o)}>
              {o}
            </button>
          ))}
        </div>
        <div className="tr-plate">
          {rows ? (
            <ValueChart rows={rows} period={period} />
          ) : (
            <>
              <div className="tr-chart empty" aria-hidden="true" />
              <div className="tr-ax" aria-hidden="true" />
            </>
          )}
        </div>
      </div>
    </div>
  )
}

/** The chart box's size, followed as it resizes. */
function useBox() {
  const ref = useRef<HTMLDivElement>(null)
  const [box, setBox] = useState({ w: 0, h: 0 })
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const read = () => setBox({ w: el.clientWidth, h: el.clientHeight })
    read()
    const ro = new ResizeObserver(read)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  return { ref, ...box }
}

/** Four dates under the chart, first and last at the ends (fewer when there are fewer days). */
export function axisDays(n: number): number[] {
  const last = n - 1
  return [...new Set([0, Math.round(last / 3), Math.round((2 * last) / 3), last])]
}

/**
 * otto/mamoru#486: the period's scale. 1W is the week's own range (the deposited line may fall outside it); 1M and ALL
 * take the deposited line in. Padded so the line never touches the edges; never below 0.
 */
export function chartScale(rows: ChartRow[], period: Period): { lo: number; hi: number } {
  const vals = rows.map((r) => r.usd)
  if (period !== '1W') for (const r of rows) if (r.dep !== undefined) vals.push(r.dep)
  const hi = Math.max(...vals)
  const lo = Math.min(...vals)
  const pad = Math.max((hi - lo) * 0.12, Math.abs(hi) * 0.002, 0.01)
  return { lo: Math.max(0, lo - pad), hi: hi + pad }
}

/**
 * otto/mamoru#486: Total value by day (the line; its end is the figure shown), over the net deposited by day (dashed,
 * a step on each deposit or withdrawal day): green above it, red below, area and line. `deposited X` sits above the
 * dashed line on the right; when the week's range leaves it out, no line, a mark `↑ deposited X` inside the edge.
 * Hover or touch: a crosshair and that day's total. Rows without `dep` (net deposited not vouched): the line alone.
 */
export function ValueChart({ rows, period }: { rows: ChartRow[]; period: Period }) {
  const { ref, w, h: H } = useBox()
  const gid = useId().replace(/:/g, '')
  const [hover, setAt] = useState<number | null>(null)
  // The pointer's day from the chart before (a period switch from the keyboard keeps it): never past this one's end.
  const at = hover !== null && hover < rows.length ? hover : null
  const withDep = rows.every((r) => r.dep !== undefined)
  const { lo, hi } = chartScale(rows, period)
  const n = rows.length - 1
  const x = (i: number) => (w * i) / Math.max(1, n)
  const y = (v: number) => H * (1 - (v - lo) / (hi - lo || 1))
  const clampY = (v: number) => Math.max(0, Math.min(H, y(v)))
  const pts = rows.map((r, i) => [x(i), y(r.usd)] as const)
  const line = 'M' + pts.map(([a, b]) => `${a.toFixed(1)},${b.toFixed(1)}`).join(' L')
  const end = pts[n]!
  const last = rows[n]!
  // The deposited step: flat until the day it changed, then straight up or down on that day.
  const step = (yy: (v: number) => number) => {
    const out: [number, number][] = []
    rows.forEach((r, i) => {
      if (i > 0) out.push([x(i), yy(rows[i - 1]!.dep!)])
      out.push([x(i), yy(r.dep!)])
    })
    return out
  }
  const path = (p: [number, number][]) => p.map(([a, b], i) => `${i ? 'L' : 'M'}${a.toFixed(1)},${b.toFixed(1)}`).join(' ')
  const up = (r: ChartRow) => (r.dep === undefined ? true : r.usd >= r.dep)
  const depY = withDep ? y(last.dep!) : 0
  const out = withDep ? (depY < 0 ? 'up' : depY > H ? 'down' : null) : null
  const yb = withDep ? clampY(last.dep!) : H
  const color = withDep ? (up(last) ? EMERALD : ALERT) : EMERALD
  const pick = (e: ReactPointerEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect()
    setAt(Math.max(0, Math.min(n, Math.round(((e.clientX - r.left) / Math.max(1, r.width)) * n))))
  }
  const ax = axisDays(rows.length)
  let svg: ReactNode = null
  if (w > 0 && H > 0) {
    // Green or red follows that day's net (value − deposited): the fill and the colour switch on the deposited of each
    // day joined day to day, so a deposit day never paints the line red for the half day before the step.
    const dep: [number, number][] = withDep ? rows.map((r, i) => [x(i), clampY(r.dep!)]) : []
    const valueArea = withDep ? `${line} ${path(dep.slice().reverse()).replace(/^M/, 'L')} Z` : `${line} L${end[0]},${H} L0,${H} Z`
    const above = withDep ? `M0,-20 L${w},-20 ${path(dep.slice().reverse()).replace(/^M/, 'L')} Z` : ''
    const below = withDep ? `M0,${H + 20} L${w},${H + 20} ${path(dep.slice().reverse()).replace(/^M/, 'L')} Z` : ''
    const hv = at !== null ? pts[at]! : null
    svg = (
      <svg viewBox={`0 0 ${w} ${H}`} role="img" aria-label={`${topRowCopy.total} by day`}>
        <defs>
          <linearGradient id={`u${gid}`} x1="0" y1="0" x2="0" y2={withDep ? Math.max(1, yb) : H} gradientUnits="userSpaceOnUse">
            <stop offset="0" stopColor={EMERALD} stopOpacity=".22" />
            <stop offset="1" stopColor={EMERALD} stopOpacity=".02" />
          </linearGradient>
          <linearGradient id={`d${gid}`} x1="0" y1={Math.min(H - 1, yb)} x2="0" y2={H} gradientUnits="userSpaceOnUse">
            <stop offset="0" stopColor={ALERT} stopOpacity=".03" />
            <stop offset="1" stopColor={ALERT} stopOpacity=".2" />
          </linearGradient>
          {withDep ? (
            <>
              <clipPath id={`cu${gid}`}>
                <path d={above} />
              </clipPath>
              <clipPath id={`cd${gid}`}>
                <path d={below} />
              </clipPath>
              <clipPath id={`cb${gid}`}>
                <rect x="0" y="0" width={w} height={H} />
              </clipPath>
            </>
          ) : null}
        </defs>
        {withDep ? (
          <>
            <path d={valueArea} fill={`url(#u${gid})`} clipPath={`url(#cu${gid})`} />
            <path d={valueArea} fill={`url(#d${gid})`} clipPath={`url(#cd${gid})`} />
            <path d={line} fill="none" stroke={EMERALD} strokeWidth="2.2" strokeLinejoin="round" clipPath={`url(#cu${gid})`} />
            <path d={line} fill="none" stroke={ALERT} strokeWidth="2.2" strokeLinejoin="round" clipPath={`url(#cd${gid})`} />
            {out ? null : <path d={path(step(y))} fill="none" stroke={STONE} strokeDasharray="5 6" clipPath={`url(#cb${gid})`} data-testid="deposited-line" />}
          </>
        ) : (
          <>
            <path d={valueArea} fill={`url(#u${gid})`} />
            <path d={line} fill="none" stroke={EMERALD} strokeWidth="2.2" strokeLinejoin="round" />
          </>
        )}
        {hv ? (
          <>
            <line x1={hv[0]} x2={hv[0]} y1="0" y2={H} stroke="#0f0f0e" strokeWidth="1" />
            <circle cx={hv[0]} cy={hv[1]} r="4.5" fill="#f4f0e6" stroke={up(rows[at!]!) ? EMERALD : ALERT} strokeWidth="2" />
          </>
        ) : null}
        <circle cx={end[0]} cy={end[1]} r="5" fill="#f4f0e6" stroke={color} strokeWidth="2" data-testid="value-end" />
      </svg>
    )
  }
  return (
    <>
      <div className="tr-chart" ref={ref} data-testid={withDep ? 'net-chart' : 'value-chart'} onPointerDown={pick} onPointerMove={pick} onPointerLeave={() => setAt(null)} onPointerCancel={() => setAt(null)}>
        {svg}
        {withDep && H > 0 && at === null ? (
          <span className="tr-base" data-testid="chart-deposited" style={{ top: out === 'up' ? 4 : out === 'down' ? H - 20 : depY - 19 }}>
            {out === 'up' ? '↑ ' : out === 'down' ? '↓ ' : ''}
            {topRowCopy.deposited} <Fig text={num(last.dep!)} />
          </span>
        ) : null}
        {at !== null && w > 0 ? (
          <span className="tr-tip" data-testid="chart-tip" style={{ left: Math.max(70, Math.min(w - 70, pts[at]![0])) }}>
            {dayLabel(rows[at]!.day)} · <b>
              <Fig text={num(rows[at]!.usd)} />
            </b> USDC
          </span>
        ) : null}
      </div>
      <div className="tr-ax">
        {ax.map((i) => (
          <span key={i}>{dayLabel(rows[i]!.day).toUpperCase()}</span>
        ))}
      </div>
    </>
  )
}
