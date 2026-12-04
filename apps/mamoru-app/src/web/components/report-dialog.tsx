// otto/mamoru#475 (mock-3 desktop and mock-3b phone, 30 Nov): ↓ REPORT left of ADD CAPITAL in Portfolio, behind the /ops
// flag user_report. It opens the same floating card as the breakdown, anchored to the button: PERIOD (Last 7 days · Last
// 30 days · Since start · Custom from/to), then `<from> → <to> · PDF · your account only` and DOWNLOAD. No contents or
// format choice: the report is everything, always a PDF, of the signed-in account only (GET .../report, otto/mamoru#476).
// Every press says what happened next to the button: preparing, downloaded, wait a moment, or why it failed.
import { useEffect, useId, useRef, useState } from 'react'
import { ApiRequestError, useApi } from '../api/client.ts'
import { downloadBlob } from '../lib/download.ts'
import { REPORT_PERIODS, reportAllowed, reportRange, utcDay, type ReportPeriod } from '../lib/report.ts'
import { dayLabel } from './charts.tsx'
import '../report.css'

export const reportCopy = {
  button: 'Report',
  title: 'Report',
  period: 'Period',
  periods: { last7: 'Last 7 days', last30: 'Last 30 days', start: 'Since start', custom: 'Custom' } as Record<ReportPeriod, string>,
  from: 'From',
  to: 'To',
  foot: (from: string, to: string) => `${dayLabel(from)} → ${dayLabel(to)} · PDF · your account only`,
  badRange: 'Pick a start and an end day, up to today.',
  opened: (day: string) => `Your account opened on ${dayLabel(day)}, so the report starts there.`,
  download: 'Download',
  working: 'Preparing…',
  done: 'Downloaded',
  wait: 'A report was just made. Try again in a moment.',
  failed: 'Could not make the report. Try again.',
  signIn: 'Your session ended. Sign in again to download the report.',
  close: 'Close',
}

type Status = { kind: 'idle' } | { kind: 'working' } | { kind: 'done' } | { kind: 'note'; text: string }

const DownIcon = () => (
  <svg className="ic" width={14} height={14} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
    <path d="M8 2v8M4.5 6.5 8 10l3.5-3.5M2.5 13.5h11" />
  </svg>
)

/** The REPORT text button and, open, its card. `since`: the account's first day with a value (vs-idle), for Since start. */
export function ReportAction({ accountKey, since }: { accountKey: string; since: string | null }) {
  const [open, setOpen] = useState(false)
  // Kept here, not in the card: closing and opening the card again neither resets the throttle nor forgets a download
  // on its way.
  const gate = useRef<ReportGate>({ past: [], busy: false })
  const wrap = useRef<HTMLSpanElement>(null)
  const id = useId()
  useEffect(() => {
    if (!open) return
    const out = (e: MouseEvent) => {
      if (wrap.current && !wrap.current.contains(e.target as Node)) setOpen(false)
    }
    const esc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', out)
    document.addEventListener('keydown', esc)
    return () => {
      document.removeEventListener('mousedown', out)
      document.removeEventListener('keydown', esc)
    }
  }, [open])
  return (
    <span className="tr-rep-wrap" ref={wrap}>
      <button type="button" className="tr-rep" aria-expanded={open} aria-controls={id} onClick={() => setOpen((o) => !o)} data-testid="report-button">
        <DownIcon />
        <span>{reportCopy.button}</span>
      </button>
      {open ? <ReportCard id={id} accountKey={accountKey} since={since} gate={gate.current} onClose={() => setOpen(false)} /> : null}
    </span>
  )
}

/** When downloads went (successful or refused by the Worker) and whether one is on its way: the page throttle's state. */
export type ReportGate = { past: number[]; busy: boolean }

export function ReportCard({ id, accountKey, since, onClose, gate = { past: [], busy: false }, now = Date.now }: { id: string; accountKey: string; since: string | null; onClose: () => void; gate?: ReportGate; now?: () => number }) {
  const api = useApi()
  const today = utcDay(now())
  const [period, setPeriod] = useState<ReportPeriod>('last30')
  const [custom, setCustom] = useState({ from: since && since > utcDay(now() - 29 * 86_400_000) ? since : utcDay(now() - 29 * 86_400_000), to: today })
  const [status, setStatus] = useState<Status>(gate.busy ? { kind: 'working' } : { kind: 'idle' })
  const alive = useRef(true)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const first = useRef<HTMLButtonElement>(null)
  useEffect(() => first.current?.focus(), [])
  useEffect(() => () => {
    alive.current = false
    clearTimeout(timer.current)
  }, [])
  const range = reportRange(period, now(), since, custom)
  const settle = (s: Status) => {
    if (!alive.current) return
    setStatus(s)
    clearTimeout(timer.current)
    if (s.kind === 'done' || s.kind === 'note') timer.current = setTimeout(() => setStatus({ kind: 'idle' }), 4_000)
  }
  const download = async () => {
    if (!range || gate.busy) return
    const t = now()
    if (!reportAllowed(t, gate.past)) return settle({ kind: 'note', text: reportCopy.wait })
    // A download counts against the throttle when it went (or the Worker refused it); a failure can be tried again.
    const count = () => (gate.past = [...gate.past.filter((x) => t - x < 60_000), t])
    gate.busy = true
    setStatus({ kind: 'working' })
    try {
      const { blob, filename } = await api.report(accountKey, { from: range.from, to: range.to, preset: range.preset })
      count()
      downloadBlob(filename, blob)
      settle({ kind: 'done' })
    } catch (e) {
      const code = e instanceof ApiRequestError ? e.status : 0
      if (code === 429) count()
      settle({ kind: 'note', text: code === 429 ? reportCopy.wait : code === 401 ? reportCopy.signIn : code === 400 ? reportCopy.badRange : reportCopy.failed })
    } finally {
      gate.busy = false
    }
  }
  const working = status.kind === 'working'
  return (
    <div className="tr-card rep-card" id={id} role="dialog" aria-label={reportCopy.title} data-testid="report-dialog">
      <div className="tr-ph">
        <span>{reportCopy.title}</span>
        <button type="button" className="tr-x" aria-label={reportCopy.close} onClick={onClose}>
          ×
        </button>
      </div>
      <p className="rep-lbl" id={`${id}-p`}>
        {reportCopy.period}
      </p>
      <div className="rep-opts" role="radiogroup" aria-labelledby={`${id}-p`}>
        {REPORT_PERIODS.map((p, i) => (
          <button key={p} ref={i === 0 ? first : undefined} type="button" role="radio" aria-checked={period === p} className={period === p ? 'on' : undefined} disabled={p === 'start' && !since} onClick={() => setPeriod(p)} data-testid={`report-${p}`}>
            {reportCopy.periods[p]}
          </button>
        ))}
      </div>
      {period === 'custom' ? (
        <div className="rep-custom">
          <label>
            <span>{reportCopy.from}</span>
            <input type="date" value={custom.from} max={today} onChange={(e) => setCustom((c) => ({ ...c, from: e.target.value }))} data-testid="report-from" />
          </label>
          <label>
            <span>{reportCopy.to}</span>
            <input type="date" value={custom.to} max={today} onChange={(e) => setCustom((c) => ({ ...c, to: e.target.value }))} data-testid="report-to" />
          </label>
        </div>
      ) : null}
      {range?.opened ? (
        <p className="rep-note" data-testid="report-opened">
          {reportCopy.opened(range.opened)}
        </p>
      ) : null}
      <div className="rep-foot">
        <p className="rep-what" data-testid="report-range">
          {range ? reportCopy.foot(range.from, range.to) : reportCopy.badRange}
        </p>
        <button type="button" className="rep-go" onClick={download} disabled={!range || working} aria-busy={working} data-testid="report-download">
          {working ? reportCopy.working : reportCopy.download}
        </button>
      </div>
      <p className={`rep-status${status.kind === 'note' ? ' warn' : ''}`} role="status" aria-live="polite" data-testid="report-status">
        {status.kind === 'done' ? reportCopy.done : status.kind === 'note' ? status.text : ''}
      </p>
    </div>
  )
}
