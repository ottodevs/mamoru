// otto/mamoru#468: the Portfolio's top row as prototype v23 (Rowan and Ot, 30 Nov): actions, Total value with its
// `deposited` line, the vs. idle USDC pill that opens the breakdown card, the two APRs, and the chart by period.
// Figures come from GET .../vs-idle (api/accounts/vs-idle.ts). The selected period (1W / 1M / ALL, ALL by default)
// drives the pill, `since` and the breakdown together, from the same two series points, so the rows add up to the pill
// to the cent. A figure that is not known says n/a.
// otto/mamoru#486 (mockup v32): v23 proportions a step smaller, buttons with a key edge (v28), the breakdown without a
// Costs row (Network and Mamoru fee rows), tap the total to mask the money, and the chart is Total value by day against
// the net deposited by day (a step on each deposit or withdrawal), not the period's net.
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import type { VsIdleView } from '../api/client.ts'
import { setAmountsHidden, useAmountsHidden } from '../lib/mask.ts'
import { InfoTip } from './info-tip.tsx'
import { Fig, MaskText, RollPct, RollUsd, useArrival } from './motion.tsx'
import { dayLabel, EMERALD } from './charts.tsx'
import { useDayLabel, useSinceLabel } from '../lib/example-frame.ts'
import { PERIOD_DAYS, PERIODS, periodView, type Period, type PeriodView } from '../lib/period.ts'
import { pop } from '../lib/pop.ts'
import '../top-row.css'
// otto/mamoru#519: the figures' skeleton is the tabs' loading look (TabSkeleton, /stats), same shimmer.
import '../tabs.css'

export const topRowCopy = {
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
  // otto/mamoru#519: the pill's benchmarks (behind the /ops flag vs_benchmarks).
  benchLabel: 'Compare with',
  // otto/mamoru#519 (Ot, 7 Dec): one line, "vs. idle USDC", where only the token word opens the list of benchmarks.
  benchPrefix: 'vs. idle',
  benchToken: { USDC: 'USDC', ETH: 'ETH', BTC: 'BTC', mix: 'mix' } as Record<Bench, string>,
  bench: { USDC: 'vs. idle USDC', ETH: 'vs. idle ETH', BTC: 'vs. idle BTC', mix: 'vs. mix' } as Record<Bench, string>,
  benchBase: { USDC: 'deposited', ETH: 'held as ETH', BTC: 'held as BTC', mix: 'held as entered' } as Record<Bench, string>,
  benchDiff: { USDC: '', ETH: 'USDC vs. ETH', BTC: 'USDC vs. BTC', mix: 'USDC vs. mix' } as Record<Bench, string>,
  benchFoot: { USDC: '', ETH: 'Compared with holding ETH: each deposit bought at its day\'s price, each withdrawal sold.', BTC: 'Compared with holding BTC: each deposit bought at its day\'s price, each withdrawal sold.', mix: 'Compared with holding the tokens each position entered with, as if never put to work.' } as Record<Bench, string>,
}

/** otto/mamoru#519: what the pill compares with; USDC is today's figure. */
export type Bench = 'USDC' | 'ETH' | 'BTC' | 'mix'
type BenchSeries = NonNullable<VsIdleView['benchmarks']>[number]

/**
 * otto/mamoru#519: a benchmark's period, on the same two points as the USDC period (the series share their days): its
 * net is `net(end) − net(base)` (zero before the first day for ALL); `diff` is what it adds to the USDC net, so
 * `usdc + diff = net` to the cent. Null when the benchmark does not reach the USDC series' days.
 */
export function benchView(v: Pick<VsIdleView, 'series'>, b: BenchSeries, p: PeriodView, period: Period): (PeriodView & { usdc: number; diff: number }) | null {
  const s = v.series
  if (b.series.length !== s.length || b.series.some((x, i) => x.day !== s[i]!.day)) return null
  const n = period === 'ALL' ? Infinity : PERIOD_DAYS[period]
  const all = s.length <= n
  const end = c(b.series.at(-1)!.netUsd)
  const base = all ? 0 : c(b.series[s.length - n - 1]!.netUsd)
  const net = end - base
  return { ...p, usdc: p.net, diff: net - p.net, net }
}

// otto/mamoru#476: the period math lives in lib/period.ts, shared with the account report.
export { PERIODS, periodView, type Period, type PeriodView } from '../lib/period.ts'

const ALERT = '#9b2c2c'
const STONE = '#8a8578'
const num = (n: number) => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const c = (usd: number | undefined) => Math.round((usd ?? 0) * 100)
/** A signed figure as the mock writes it: +19.16 and −8.44 (a real minus sign). */
export const signed = (n: number) => `${n < 0 ? '−' : '+'}${num(Math.abs(n))}`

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
export function chartRows(v: Pick<VsIdleView, 'values' | 'series' | 'netDeposited'>, period: Period, bench?: BenchSeries | null): ChartRow[] | null {
  const values = v.values ?? []
  if (v.netDeposited.status !== 'complete' || !v.series.length) return lastDays<ChartRow>(values, period)
  // otto/mamoru#519: with a benchmark selected the dashed line is what the deposits would be worth held in it (value − its net).
  const net = new Map((bench ? bench.series : v.series).map((p) => [p.day, p.netUsd]))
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

/**
 * REPORT · ADD CAPITAL · WITHDRAW in one row; buttons as mockup v28. `report` is the REPORT action with its card
 * (components/report-dialog.tsx), given only on Portfolio and while the /ops flag user_report covers the account (otto/mamoru#475).
 */
/** `onWithdraw` null: no Withdraw at all (an account with nothing to withdraw; otto/mamoru#521, Ot 4 Dec), never a disabled one. */
export function TopActions({ onAdd, onWithdraw, addOff, withdrawOff, report }: { onAdd: () => void; onWithdraw: (() => void) | null; addOff: boolean; withdrawOff: boolean; report?: ReactNode }) {
  return (
    <div className="tr-acts">
      {report ?? null}
      {/* otto/mamoru#208: the add dialog needs the live read (address, cap); off while only a past one shows. */}
      <button type="button" className="tr-btn dark" onClick={onAdd} disabled={addOff}>
        <Icon d={DOWN} />
        {topRowCopy.add}
      </button>
      {/* otto/mamoru#135: never disabled on the poll's balance; the operator's prepare reads the chain and says why. */}
      {onWithdraw ? (
        <button type="button" className="tr-btn" data-testid="withdraw-button" onClick={onWithdraw} disabled={withdrawOff}>
          <Icon d={UP} />
          {topRowCopy.withdraw}
        </button>
      ) : null}
    </div>
  )
}

/**
 * The breakdown card (v32): Yield · Price movement · Network · Mamoru fee, one size, then vs. idle USDC. Network and
 * Mamoru fee: label in ink, figure in red. The rows add up to the total.
 */
export function BreakdownCard({ p, deposited, onClose, bench = 'USDC' }: { p: PeriodView & { usdc?: number; diff?: number }; deposited: number; onClose?: () => void; bench?: Bench }) {
  const since = useSinceLabel()
  const row = (id: string, label: string, cents: number, cls: string) => (
    <tr data-testid={id}>
      <td>{label}</td>
      <td className={`v ${cls}`}>
        <Fig text={signed(cents / 100)} />
      </td>
    </tr>
  )
  return (
    <div ref={pop} className="tr-card" role="dialog" aria-label={`${topRowCopy.breakdown} · ${topRowCopy.since} ${since(p.since, dayLabel(p.since))}`} data-testid="breakdown">
      <div className="tr-ph">
        <span>
          {topRowCopy.breakdown} · {topRowCopy.since} {since(p.since, dayLabel(p.since))}
        </span>
        {onClose ? (
          <button type="button" className="tr-x" aria-label={topRowCopy.close} onClick={onClose}>
            ×
          </button>
        ) : null}
      </div>
      <table>
        <tbody>
          {bench !== 'USDC' && p.usdc !== undefined && p.diff !== undefined ? (
            <>
              {/* otto/mamoru#519: the USDC net, then what the benchmark adds to it: the two add up to the total. */}
              {row('bd-usdc', topRowCopy.vsIdle, p.usdc, p.usdc < 0 ? 'a' : 'p')}
              {row('bd-diff', topRowCopy.benchDiff[bench], p.diff, p.diff < 0 ? 'a' : 'p')}
            </>
          ) : (
            <>
          {row('bd-yield', topRowCopy.yield, p.yield, p.yield < 0 ? 'n' : 'p')}
          {row('bd-price', topRowCopy.price, p.price, p.price < 0 ? 'n' : 'p')}
          {row('bd-network', topRowCopy.network, p.network, 'a')}
          {row('bd-fee', topRowCopy.fee, p.fee, 'a')}
            </>
          )}
          <tr className="t" data-testid="bd-net">
            <td>{topRowCopy.bench[bench]}</td>
            <td className={`v ${p.net < 0 ? 'a' : 'e'}`}>
              <Fig text={signed(p.net / 100)} />
            </td>
          </tr>
        </tbody>
      </table>
      <div className="tr-foot">
        {bench === 'USDC' ? <MaskText text={topRowCopy.foot(num(deposited))} amount={num(deposited)} /> : topRowCopy.benchFoot[bench]}
      </div>
    </div>
  )
}

/** The pill: ▲ +19.16 USDC with the chevron that opens the breakdown; red and ▼ below the baseline. */
function Pill({ p, of, loading, open, onToggle, cardId }: { p: PeriodView | null; /** Its period and benchmark. */ of: string; loading: boolean; open: boolean; onToggle: () => void; cardId: string }) {
  const arrives = useArrival(!p && loading)
  // The arrow's room gives it the height it has with the figure in it.
  if (!p && loading) {
    return (
      <span className="tr-pill wait" data-testid="vs-idle-net">
        <FigSkeleton className="tr-sk-pill" />
        <span className="chev" aria-hidden="true" />
      </span>
    )
  }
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
        <RollUsd raw={String(Math.abs(p.net) * 10_000)} prefix={down ? '−' : '+'} of={of} arrives={arrives} />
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

function Apr({ pct, loading, what, info, testid }: { pct: number | null; loading: boolean; what: string; info?: ReactNode; testid: string }) {
  const arrives = useArrival(pct === null && loading)
  return (
    <div className="tr-apr">
      <p className={`n${pct === null ? ' na' : ''}`} data-testid={testid}>
        {pct !== null ? <RollPct value={pct} arrives={arrives} /> : loading ? <FigSkeleton className="tr-sk-apr" /> : topRowCopy.na}
      </p>
      <p className="c">
        <b>APR</b> · {what} {info}
      </p>
    </div>
  )
}

/**
 * otto/mamoru#519 (Ot, 7 Dec): a figure not read yet, in the tabs' loading look (TabSkeleton's shimmer, as on /stats).
 * Only before the first answer: n/a is for a read that came back without the figure.
 */
export function FigSkeleton({ className = '' }: { className?: string }) {
  return <span className={`tab-skel-fig${className ? ` ${className}` : ''}`} role="status" aria-busy="true" aria-label="Loading" data-testid="fig-skeleton" />
}

/** otto/mamoru#634: the room of a line that comes with the read, so what is under it does not move when it does. */
const LineRoom = ({ className }: { className: string }) => (
  <p className={className} aria-hidden="true">
    &nbsp;
  </p>
)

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
 * otto/mamoru#519 (Ot, 7 Dec; mockup B without the chip): the label reads as one line, "vs. idle USDC". Only the token
 * word is a control: a button that opens a short list anchored under it (arrow keys, Home/End, Escape, focus back on the
 * token). The token's box is as wide as the longest token (every token stacked in one grid cell, only the chosen one
 * visible), so switching never moves anything. A benchmark the API did not send is not listed.
 */
export function BenchPicker({ value: asked, options, onPick }: { value: Bench; options: readonly Bench[]; onPick: (b: Bench) => void }) {
  // A choice the API stopped sending falls back to the first one listed (USDC), never to an empty token box.
  const value = options.includes(asked) ? asked : (options[0] ?? 'USDC')
  const [open, setOpen] = useState(false)
  const listId = useId()
  const wrap = useRef<HTMLSpanElement>(null)
  const btn = useRef<HTMLButtonElement>(null)
  const items = useRef<(HTMLButtonElement | null)[]>([])
  items.current.length = options.length
  const focusAt = (i: number) => items.current[(i + options.length) % options.length]?.focus()
  const focusChosen = () => focusAt(Math.max(0, options.indexOf(value)))
  const close = (refocus: boolean) => {
    setOpen(false)
    if (refocus) btn.current?.focus()
  }
  // Opened, the chosen benchmark takes the focus (the list is short: no search, no typeahead).
  useEffect(() => {
    if (open) focusChosen()
  }, [open])
  // While open: a press anywhere outside closes it without picking (pointerdown in the capture phase, so a tap on a
  // phone and a control that stops propagation both count), and Escape closes it wherever the focus is.
  useEffect(() => {
    if (!open) return
    const onDown = (e: PointerEvent) => wrap.current && !wrap.current.contains(e.target as Node) && setOpen(false)
    const onEsc = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      close(true)
    }
    window.addEventListener('pointerdown', onDown, true)
    window.addEventListener('keydown', onEsc, true)
    return () => {
      window.removeEventListener('pointerdown', onDown, true)
      window.removeEventListener('keydown', onEsc, true)
    }
  }, [open])
  const onListKey = (e: ReactKeyboardEvent) => {
    const at = items.current.findIndex((el) => el === document.activeElement)
    if (e.key === 'ArrowDown') focusAt(at < 0 ? 0 : at + 1)
    else if (e.key === 'ArrowUp') focusAt(at < 0 ? options.length - 1 : at - 1)
    else if (e.key === 'Home') focusAt(0)
    else if (e.key === 'End') focusAt(options.length - 1)
    // Tab leaves from the token: the focus goes back to it first, then the browser moves on from there.
    else if (e.key === 'Tab') return close(true)
    else return
    e.preventDefault()
    e.stopPropagation()
  }
  return (
    <p className="tr-lbl sm tr-bench" data-testid="vs-bench-line">
      <span className="pre">{topRowCopy.benchPrefix}</span>{' '}
      <span className="tr-bw" ref={wrap}>
        <button
          ref={btn}
          type="button"
          className="tok"
          aria-haspopup="menu"
          aria-expanded={open}
          aria-controls={open ? listId : undefined}
          aria-label={`${topRowCopy.benchLabel}: ${topRowCopy.benchPrefix} ${topRowCopy.benchToken[value]}`}
          onClick={() => setOpen((o) => !o)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault()
              if (open) focusChosen()
              else setOpen(true)
            }
          }}
          data-testid="vs-bench"
          data-value={value}
        >
          {/* Every token in one cell: the box takes the widest, the chosen one shows. */}
          {options.map((b) => (
            <span key={b} className={b === value ? 'on' : undefined} aria-hidden="true">
              {topRowCopy.benchToken[b]}
            </span>
          ))}
        </button>
        {open ? (
          <span ref={pop} className="tr-bmenu" id={listId} role="menu" aria-label={topRowCopy.benchLabel} onKeyDown={onListKey} data-testid="vs-bench-menu">
            {options.map((b, i) => (
              <button
                key={b}
                ref={(el) => {
                  items.current[i] = el
                }}
                type="button"
                role="menuitemradio"
                aria-checked={b === value}
                tabIndex={-1}
                onClick={() => {
                  onPick(b)
                  close(true)
                }}
                data-testid={`vs-bench-${b}`}
              >
                <span className="ck" aria-hidden="true">
                  {b === value ? '✓' : ''}
                </span>
                {/* The list belongs to the token: each row is the token alone, under the token word. */}
                {topRowCopy.benchToken[b]}
              </button>
            ))}
          </span>
        ) : null}
      </span>
    </p>
  )
}

/**
 * Total value, vs. idle USDC with its breakdown, the two APRs, and the chart; `total` is what Total value shows (the
 * caller picks the figure), `under` what goes under the deposited line (past reading, transfers, scope notes).
 */
export function TopRow({ v, loading = false, netComing = false, total, totalPast = false, under, mamoruAprPct }: { v: VsIdleView | null | undefined; /** otto/mamoru#519: the vs-idle read has no answer yet: skeletons, not n/a. */ loading?: boolean; /** otto/mamoru#633: the figures that depend on the net are on their way (the operator's cover has not caught up): skeletons for those, the rest as it is. */ netComing?: boolean; total: ReactNode; totalPast?: boolean; under?: ReactNode; mamoruAprPct: number | null }) {
  const sinceLabel = useSinceLabel()
  const [period, setPeriod] = useState<Period>('ALL')
  const [open, setOpen] = useState(false)
  const [bench, setBench] = useState<Bench>('USDC')
  const hidden = useAmountsHidden()
  const waiting = loading && !v
  const cardId = useId()
  const wrap = useRef<HTMLDivElement>(null)
  const pUsdc = v && v.breakdown?.netUsd != null ? periodView(v, period) : null
  // otto/mamoru#519: the select is there only while the API sends benchmarks (the /ops flag vs_benchmarks); otherwise USDC alone, as before.
  const benches = v?.benchmarks ?? []
  const chosen = bench === 'USDC' ? null : (benches.find((b) => b.asset === bench) ?? null)
  const sel: Bench = chosen ? bench : 'USDC'
  const p = pUsdc && chosen && v ? benchView(v, chosen, pUsdc, period) : pUsdc
  const complete = !!v && v.netDeposited.status === 'complete'
  const apr30 = v ? (v.apr.pct ?? (v.apr.reason === 'first-30-days' ? mamoruAprPct : null)) : null
  const apr24 = v?.apr24h?.pct ?? null
  const rows = v ? chartRows(v, period, chosen) : null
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
              {topRowCopy.deposited} <b>{complete ? <Fig text={num(v.netDeposited.usd)} /> : netComing ? <FigSkeleton className="tr-sk-apr" /> : topRowCopy.na}</b>
            </p>
          ) : waiting ? (
            <LineRoom className="tr-dep" />
          ) : null}
          {under}
        </div>
        <div className="tr-blk" data-testid="vs-idle">
          {benches.length ? (
            <BenchPicker value={sel} options={['USDC', ...benches.map((b) => b.asset)] as Bench[]} onPick={setBench} />
          ) : (
            <p className="tr-lbl sm">{topRowCopy.vsIdle}</p>
          )}
          <div className="tr-pw" ref={wrap}>
            <Pill p={p} of={`${period} ${sel}`} loading={waiting || netComing} open={open} onToggle={() => setOpen((o) => !o)} cardId={cardId} />
            {open && p ? (
              <div id={cardId}>
                <BreakdownCard p={p} deposited={v!.netDeposited.usd} onClose={() => setOpen(false)} bench={sel} />
              </div>
            ) : null}
          </div>
          {p ? (
            <p className="tr-cap" data-testid="vs-idle-since">
              {topRowCopy.since} {sinceLabel(p.since, dayLabel(p.since))}
            </p>
          ) : waiting || netComing ? (
            <LineRoom className="tr-cap" />
          ) : null}
        </div>
        <div className="tr-aprs">
          <Apr pct={apr30} loading={waiting} what={topRowCopy.apr30.toUpperCase()} testid="vs-idle-apr" info={<InfoTip label={`About "APR · ${topRowCopy.apr30}"`}>{topRowCopy.aprTip}</InfoTip>} />
          <Apr pct={apr24} loading={waiting} what={topRowCopy.apr24.toUpperCase()} testid="vs-idle-apr24" />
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
            <ValueChart rows={rows} period={period} baseLabel={topRowCopy.benchBase[sel]} stepped={sel === 'USDC'} />
          ) : (
            <>
              <div className="tr-chart empty" aria-hidden="true" />
              <div className="tr-ax" aria-hidden="true">
                <span>&nbsp;</span>
              </div>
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
 * otto/mamoru#519: with a benchmark the dashed line is its hold by day, `baseLabel` names it, and it is drawn day to day (`stepped` off).
 */
export function ValueChart({ rows, period, baseLabel = topRowCopy.deposited, stepped = true }: { rows: ChartRow[]; period: Period; baseLabel?: string; stepped?: boolean }) {
  const day = useDayLabel()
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
            {out ? null : <path d={path(stepped ? step(y) : rows.map((r, i) => [x(i), y(r.dep!)] as [number, number]))} fill="none" stroke={STONE} strokeDasharray="5 6" clipPath={`url(#cb${gid})`} data-testid="deposited-line" />}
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
            {baseLabel} <Fig text={num(last.dep!)} />
          </span>
        ) : null}
        {at !== null && w > 0 ? (
          <span className="tr-tip" data-testid="chart-tip" style={{ left: Math.max(70, Math.min(w - 70, pts[at]![0])) }}>
            {day(rows[at]!.day, dayLabel(rows[at]!.day))} · <b>
              <Fig text={num(rows[at]!.usd)} />
            </b> USDC
          </span>
        ) : null}
      </div>
      <div className="tr-ax">
        {ax.map((i) => (
          <span key={i}>{day(rows[i]!.day, dayLabel(rows[i]!.day)).toUpperCase()}</span>
        ))}
      </div>
    </>
  )
}
