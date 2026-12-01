// otto/mamoru#468: the Portfolio's top row as prototype v23 (Brais and Ot, 30 Nov): actions, Total value with its
// `deposited` line, the vs. idle USDC pill that opens the breakdown card, the two APRs, and the chart by period.
// Figures come from GET .../vs-idle (api/accounts/vs-idle.ts). The selected period (1W / 1M / ALL, ALL by default)
// drives the pill, `since`, the breakdown and the chart together, from the same two series points, so the rows add up
// to the pill and the pill is the chart's end, to the cent. A figure that is not known says n/a.
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import type { VsIdleView } from '../api/client.ts'
import { InfoPopover } from './ui.tsx'
import { TweenPct, TweenUsd } from './motion.tsx'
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
  costs: 'Costs',
  costsSub: (network: string, fee: string) => `network ${network} · Mamoru fee ${fee}`,
  foot: (deposited: string) => `Compared with keeping ${deposited} USDC idle.`,
  close: 'Close',
  na: 'n/a',
}

/** REPORT ships with the "User report v1" milestone (otto/mamoru#475); until then it is not shown. */
export const REPORT_READY = false

export type Period = '1W' | '1M' | 'ALL'
export const PERIODS: readonly Period[] = ['1W', '1M', 'ALL']
const PERIOD_DAYS: Record<Exclude<Period, 'ALL'>, number> = { '1W': 7, '1M': 30 }

const ALERT = '#9b2c2c'
const num = (n: number) => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const c = (usd: number | undefined) => Math.round((usd ?? 0) * 100)
/** A signed figure as the mock writes it: +19.16 and −8.44 (a real minus sign). */
export const signed = (n: number) => `${n < 0 ? '−' : '+'}${num(Math.abs(n))}`

/** One period's figures, in cents: the rows add up to `net` by construction, and `chart` ends on `net`. */
export type PeriodView = {
  since: string
  yield: number
  price: number
  network: number
  fee: number
  net: number
  chart: { day: string; net: number }[]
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
  const network = c(end.costsUsd) - c(base.costsUsd)
  const fee = c(end.feeUsd) - c(base.feeUsd)
  return {
    since: all ? (v.since ?? s[0]!.day) : rows[0]!.day,
    yield: yld,
    price: net - yld - network - fee,
    network,
    fee,
    net,
    chart: rows.map((p) => ({ day: p.day, net: c(p.netUsd) - c(base.netUsd) })),
  }
}

/**
 * otto/mamoru#481: Total value by day for the period, from `values` (its last point is the Total value shown). The top
 * row draws it while net deposited is not vouched (no net series): the value is known, only the baseline is not.
 */
export function valueRows(v: Pick<VsIdleView, 'values'>, period: Period): { day: string; usd: number }[] | null {
  const s = v.values ?? []
  const n = period === 'ALL' ? Infinity : PERIOD_DAYS[period]
  const rows = s.length <= n ? s : s.slice(-(n + 1))
  return rows.length > 1 ? rows : null
}

/** ADD CAPITAL · WITHDRAW, with ↓ REPORT before them once the report ships. */
export function TopActions({ onAdd, onWithdraw, addOff, withdrawOff, onReport }: { onAdd: () => void; onWithdraw: () => void; addOff: boolean; withdrawOff: boolean; onReport?: () => void }) {
  return (
    <div className="tr-acts">
      {REPORT_READY && onReport ? (
        <button type="button" className="tr-btn ghost" onClick={onReport} data-testid="report-button">
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
            <path d="M8 2v8M4.5 6.5 8 10l3.5-3.5M2.5 13.5h11" />
          </svg>
          <span className="lbl2">{topRowCopy.report}</span>
        </button>
      ) : null}
      {/* otto/mamoru#208: the add dialog needs the live read (address, cap); off while only a past one shows. */}
      <button type="button" className="tr-btn dark" onClick={onAdd} disabled={addOff}>
        {topRowCopy.add}
      </button>
      {/* otto/mamoru#135: never disabled on the poll's balance; the operator's prepare reads the chain and says why. */}
      <button type="button" className="tr-btn" data-testid="withdraw-button" onClick={onWithdraw} disabled={withdrawOff}>
        {topRowCopy.withdraw}
      </button>
    </div>
  )
}

/** The breakdown card (v17 layout, literal): Yield · Price movement · Costs (network · Mamoru fee) · vs. idle USDC. */
export function BreakdownCard({ p, deposited, onClose }: { p: PeriodView; deposited: number; onClose?: () => void }) {
  const cost = p.network + p.fee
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
          <tr data-testid="bd-yield">
            <td>{topRowCopy.yield}</td>
            <td className={`v ${p.yield < 0 ? 'n' : 'p'}`}>{signed(p.yield / 100)}</td>
          </tr>
          <tr data-testid="bd-price">
            <td>{topRowCopy.price}</td>
            <td className={`v ${p.price < 0 ? 'n' : 'p'}`}>{signed(p.price / 100)}</td>
          </tr>
          <tr data-testid="bd-costs">
            <td>{topRowCopy.costs}</td>
            <td className={`v ${cost > 0 ? 'p' : 'n'}`}>{signed(cost / 100)}</td>
          </tr>
          <tr className="sub" data-testid="bd-costs-sub">
            <td>{topRowCopy.costsSub(num(Math.abs(p.network) / 100), num(Math.abs(p.fee) / 100))}</td>
            <td />
          </tr>
          <tr className="t" data-testid="bd-net">
            <td>{topRowCopy.vsIdle}</td>
            <td className={`v ${p.net < 0 ? 'a' : 'e'}`}>{signed(p.net / 100)}</td>
          </tr>
        </tbody>
      </table>
      <div className="tr-foot">{topRowCopy.foot(num(deposited))}</div>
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
        <svg width="18" height="15" viewBox="0 0 18 15">
          <path d={down ? 'M9 15l9-15H0z' : 'M9 0l9 15H0z'} fill="currentColor" />
        </svg>
      </span>
      <span data-testid="vs-idle-net">
        <TweenUsd raw={String(Math.abs(p.net) * 10_000)} prefix={down ? '−' : '+'} countUp />
      </span>
      <span className="u">USDC</span>
      <span className="chev" aria-hidden="true">
        <svg width="16" height="10" viewBox="0 0 16 10">
          <path d={open ? 'M2 8l6-6 6 6' : 'M2 2l6 6 6-6'} fill="none" stroke="currentColor" strokeWidth="2" />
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

/**
 * Total value, vs. idle USDC with its breakdown, the two APRs, and the chart; `total` is what Total value shows (the
 * caller picks the figure), `under` what goes under the deposited line (past reading, transfers, scope notes).
 */
export function TopRow({ v, total, totalPast = false, under, mamoruAprPct }: { v: VsIdleView | null | undefined; total: ReactNode; totalPast?: boolean; under?: ReactNode; mamoruAprPct: number | null }) {
  const [period, setPeriod] = useState<Period>('ALL')
  const [open, setOpen] = useState(false)
  const cardId = useId()
  const wrap = useRef<HTMLDivElement>(null)
  const p = v && v.breakdown?.netUsd != null ? periodView(v, period) : null
  const complete = !!v && v.netDeposited.status === 'complete'
  const apr30 = v ? (v.apr.pct ?? (v.apr.reason === 'first-30-days' ? mamoruAprPct : null)) : null
  const apr24 = v?.apr24h?.pct ?? null
  // Only while the baseline is not vouched: with a complete one the chart is the net over deposited, or nothing.
  const values = v && !complete ? valueRows(v, period) : null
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
          <p className="tr-lbl" id="total-title">
            {topRowCopy.total}
          </p>
          <p className={`tr-tv${totalPast ? ' past' : ''}`} data-testid="total">
            {total}
            <span className="u">USDC</span>
          </p>
          {/* otto/mamoru#481: until the operator vouches for every flow, the net deposited is the one figure not known. */}
          {v ? (
            <p className="tr-dep" data-testid="deposited">
              {topRowCopy.deposited} <b>{complete ? num(v.netDeposited.usd) : topRowCopy.na}</b>
            </p>
          ) : null}
          {under}
        </div>
        <div className="tr-blk" data-testid="vs-idle">
          <p className="tr-lbl">{topRowCopy.vsIdle}</p>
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
        {p && p.chart.length > 1 && complete ? (
          <NetChart rows={p.chart} deposited={v!.netDeposited.usd} />
        ) : values ? (
          <ValueChart rows={values} />
        ) : (
          <div className="tr-chart empty" aria-hidden="true" />
        )}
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

/**
 * otto/mamoru#481: Total value by day while the baseline is not vouched: the same line, area and hollow end dot as the
 * net chart, scaled to the period's own range, with no `deposited` line (that figure is the unknown one).
 */
export function ValueChart({ rows }: { rows: { day: string; usd: number }[] }) {
  const { ref, w, h: H } = useBox()
  const gid = useId().replace(/:/g, '')
  const vals = rows.map((r) => r.usd)
  const hi = Math.max(...vals)
  const lo = Math.min(...vals)
  const pad = Math.max((hi - lo) * 0.08, hi * 0.002, 0.01)
  const top = hi + pad
  const bot = Math.max(0, lo - pad)
  const x = (i: number) => (w * i) / Math.max(1, rows.length - 1)
  const y = (n: number) => H * (1 - (n - bot) / (top - bot || 1))
  const pts = rows.map((r, i) => [x(i), y(r.usd)] as const)
  const line = 'M' + pts.map(([a, b]) => `${a.toFixed(1)},${b.toFixed(1)}`).join(' L')
  const end = pts[pts.length - 1]!
  return (
    <>
      <div className="tr-chart" ref={ref} data-testid="value-chart">
        {w > 0 && H > 0 ? (
          <svg viewBox={`0 0 ${w} ${H}`} role="img" aria-label={`${topRowCopy.total} by day`}>
            <defs>
              <linearGradient id={`v${gid}`} x1="0" y1="0" x2="0" y2={H} gradientUnits="userSpaceOnUse">
                <stop offset="0" stopColor={EMERALD} stopOpacity=".22" />
                <stop offset="1" stopColor={EMERALD} stopOpacity=".02" />
              </linearGradient>
            </defs>
            <path d={`${line} L${end[0]},${H} L${pts[0]![0]},${H} Z`} fill={`url(#v${gid})`} />
            <path d={line} fill="none" stroke={EMERALD} strokeWidth="2.5" strokeLinejoin="round" />
          </svg>
        ) : null}
        {w > 0 && H > 0 ? <span className="tr-dot" data-testid="value-end" style={{ top: end[1] - 6, borderColor: EMERALD }} /> : null}
      </div>
      <div className="tr-ax">
        <span>{dayLabel(rows[0]!.day).toUpperCase()}</span>
        <span>{dayLabel(rows[rows.length - 1]!.day).toUpperCase()}</span>
      </div>
    </>
  )
}

/**
 * The period's net by day over the dashed `deposited` baseline at 0: daily points, straight lines, the area green above
 * and red below, the end a hollow dot with no figure. The `deposited` label sits under the baseline, or above it when
 * there is no room there; never on the axis.
 */
export function NetChart({ rows, deposited }: { rows: { day: string; net: number }[]; deposited: number }) {
  const { ref, w, h: H } = useBox()
  const gid = useId().replace(/:/g, '')
  const vals = rows.map((r) => r.net)
  const span = Math.max(...vals, 0) - Math.min(...vals, 0)
  const pad = Math.max(span * 0.05, 1)
  const top = Math.max(...vals, 0) + pad
  const bot = Math.min(...vals, 0) - pad
  const x = (i: number) => (w * i) / Math.max(1, rows.length - 1)
  const y = (n: number) => H * (1 - (n - bot) / (top - bot))
  const pts = rows.map((r, i) => [x(i), y(r.net)] as const)
  const line = 'M' + pts.map(([a, b]) => `${a.toFixed(1)},${b.toFixed(1)}`).join(' L')
  const y0 = y(0)
  const end = pts[pts.length - 1]!
  const downEnd = rows[rows.length - 1]!.net < 0
  // The label is ~16 px tall: under the baseline when there are 30 px to the axis, otherwise above it.
  const labelAbove = H - y0 < 30
  return (
    <>
      <div className="tr-chart" ref={ref} data-testid="net-chart">
        {w > 0 && H > 0 ? (
          <svg viewBox={`0 0 ${w} ${H}`} role="img" aria-label={`${topRowCopy.vsIdle} by day`}>
            <defs>
              <linearGradient id={`u${gid}`} x1="0" y1="0" x2="0" y2={y0} gradientUnits="userSpaceOnUse">
                <stop offset="0" stopColor={EMERALD} stopOpacity=".22" />
                <stop offset="1" stopColor={EMERALD} stopOpacity=".02" />
              </linearGradient>
              <linearGradient id={`d${gid}`} x1="0" y1={y0} x2="0" y2={H} gradientUnits="userSpaceOnUse">
                <stop offset="0" stopColor={ALERT} stopOpacity=".03" />
                <stop offset="1" stopColor={ALERT} stopOpacity=".22" />
              </linearGradient>
              <clipPath id={`cu${gid}`}>
                <rect x="0" y="0" width={w} height={Math.max(0, y0)} />
              </clipPath>
              <clipPath id={`cd${gid}`}>
                <rect x="0" y={y0} width={w} height={Math.max(0, H - y0)} />
              </clipPath>
            </defs>
            <path d={`${line} L${end[0]},${y0} L${pts[0]![0]},${y0} Z`} fill={`url(#u${gid})`} clipPath={`url(#cu${gid})`} />
            <path d={`${line} L${end[0]},${y0} L${pts[0]![0]},${y0} Z`} fill={`url(#d${gid})`} clipPath={`url(#cd${gid})`} />
            <path d={line} fill="none" stroke={EMERALD} strokeWidth="2.5" strokeLinejoin="round" clipPath={`url(#cu${gid})`} />
            <path d={line} fill="none" stroke={ALERT} strokeWidth="2.5" strokeLinejoin="round" clipPath={`url(#cd${gid})`} />
            <line x1="0" x2={w} y1={y0} y2={y0} stroke="#8a8578" strokeDasharray="5 6" />
          </svg>
        ) : null}
        {w > 0 && H > 0 ? <span className="tr-dot" data-testid="net-end" style={{ top: end[1] - 6, borderColor: downEnd ? ALERT : EMERALD }} /> : null}
        {H > 0 ? (
          <span className="tr-base" data-testid="chart-deposited" style={{ top: labelAbove ? y0 - 22 : y0 + 8 }}>
            {topRowCopy.deposited} {num(deposited)}
          </span>
        ) : null}
      </div>
      <div className="tr-ax">
        <span>{dayLabel(rows[0]!.day).toUpperCase()}</span>
        <span>{dayLabel(rows[rows.length - 1]!.day).toUpperCase()}</span>
      </div>
    </>
  )
}
