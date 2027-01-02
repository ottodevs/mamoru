import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { usd } from '../lib/money.ts'
import { AMOUNT, maskDigits, useAmountsHidden } from '../lib/mask.ts'

export function reducedMotion(): boolean {
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches
}

/** Two figures of one shape differ only in digits: those can turn in place. */
export const sameShape = (a: string, b: string): boolean => a.replace(/\d/g, '0') === b.replace(/\d/g, '0')
/** The turn is 480 ms and the colour of the digits that changed 1100 ms (styles.css, `.rl`). */
const TURN_MS = 1200

/** One digit of a figure that turns: ten of them in a column, moved to the one it is. It starts at the one it was. */
function Digit({ from, to }: { from: string; to: string }) {
  const ref = useRef<HTMLSpanElement>(null)
  const [at, setAt] = useState(from)
  useLayoutEffect(() => {
    // The place it was is drawn before it leaves, or there is nothing to move from.
    void ref.current?.offsetHeight
    setAt(to)
  }, [to])
  return <span ref={ref} className="rl-s" style={{ transform: `translateY(${-Number(at) * 10}%)` }} />
}

/**
 * A figure that says what changed (otto/mamoru#634): only the digits that are new turn, green when it grew. One with another
 * number of digits is written again. It is plain text always, for a screen reader and to copy; the digits that turn are drawn
 * over it for as long as they do, so nothing beside it moves. Reduced motion: the new text, and no more. `arrives`, read as it
 * mounts: it comes in the place of a loading shape, with a short fade. `of`: what it is a figure of; with another one it did not
 * grow, whatever it says.
 */
function Roll({ text, value, of = '', arrives = false, className = '' }: { text: string; value: number; of?: string; arrives?: boolean; className?: string }) {
  const [at, setAt] = useState({ was: text, text, value, of, up: false, n: 0, again: 0 })
  if (at.text !== text) setAt({ was: at.text, text, value, of, up: of === at.of && value > at.value, n: at.n + 1, again: at.again + (sameShape(at.text, text) ? 0 : 1) })
  else if (at.of !== of) setAt({ ...at, value, of })
  const [came] = useState(arrives)
  const [over, setOver] = useState(0)
  useEffect(() => {
    if (at.n === over) return
    const t = setTimeout(() => setOver(at.n), TURN_MS)
    return () => clearTimeout(t)
  }, [at.n, over])
  const turns = at.n !== over && sameShape(at.was, at.text) && !reducedMotion()
  return (
    <span key={at.again} className={`fig rl${at.again ? ' is-again' : came ? ' is-in' : ''}${className ? ` ${className}` : ''}`} data-turns={turns || undefined}>
      <span className="rl-t">{text}</span>
      {turns ? (
        <span className={`rl-o${at.up ? ' is-up' : ''}`} aria-hidden="true">
          {Array.from(at.text, (c, i) =>
            /\d/.test(c) ? (
              <span key={i} className={`rl-c rl-d${at.was[i] === c ? '' : ' is-new'}`}>
                <Digit from={at.was[i]!} to={c} />
              </span>
            ) : (
              <span key={i} className="rl-c" data-c={c} />
            ),
          )}
        </span>
      ) : null}
    </span>
  )
}

/** True for what is drawn first where a loading shape was: that fades in, and what was already read is just there. */
export function useArrival(waiting: boolean): boolean {
  const was = useRef(waiting)
  useEffect(() => {
    was.current = waiting
  })
  return was.current && !waiting
}

/** A USDC amount in base units, whose digits turn when it changes. Masked (otto/mamoru#486) while the owner has hidden the amounts. */
export function RollUsd({ raw, prefix = '', of, arrives, className }: { raw: bigint | string; prefix?: string; of?: string; arrives?: boolean; className?: string }) {
  const value = Number(raw)
  const text = prefix + usd(BigInt(Math.round(value)))
  return useAmountsHidden() ? <Fig text={text} /> : <Roll text={text} value={prefix === '−' ? -value : value} of={of} arrives={arrives} className={className} />
}

/** A percentage with one decimal, whose digits turn like those of RollUsd. */
export function RollPct({ value, arrives }: { value: number; arrives?: boolean }) {
  return <Roll text={`${value.toFixed(1)}%`} value={value} arrives={arrives} />
}

/** What a screen reader hears for a masked amount. */
export const figCopy = { hidden: 'amount hidden' }

/**
 * otto/mamoru#517 (7, prototype v26e): one money figure, in tabular figures. Masked (otto/mamoru#486), it keeps the
 * exact width of the number it hides: every digit becomes a 0 of the same width, left transparent in place, and the
 * mock's symbols (`*"$%)?!`, separators kept) are laid over it, spread across that width, so switching never moves the
 * page. The real digits never reach the page while masked; a screen reader hears that the amount is hidden.
 */
export function Fig({ text }: { text: string }) {
  const hidden = useAmountsHidden()
  if (!hidden) return <span className="fig">{text}</span>
  return (
    <span className="fig fig-m" data-testid="fig-masked">
      <span className="fig-z" aria-hidden="true">
        {text.replace(/\d/g, '0')}
      </span>
      <span className="fig-s" aria-hidden="true">
        {Array.from(maskDigits(text), (c, i) => (
          <span key={i}>{c}</span>
        ))}
      </span>
      <span className="sr-only">{figCopy.hidden}</span>
    </span>
  )
}

/**
 * otto/mamoru#517 (prototype v26e): a sentence whose amounts (lib/mask.ts `AMOUNT`) are figures, so masked they keep their
 * width too. `amount`: the money figure the sentence was built with, masked as a figure whatever its format (a whole
 * number has no decimal part for `AMOUNT` to find).
 */
export function MaskText({ text, amount }: { text: string; amount?: string }) {
  if (amount) {
    const at = text.indexOf(amount)
    if (at >= 0)
      return (
        <>
          {text.slice(0, at)}
          <Fig text={amount} />
          <MaskText text={text.slice(at + amount.length)} />
        </>
      )
  }
  const parts: ReactNode[] = []
  let last = 0
  for (const m of text.matchAll(AMOUNT)) {
    if (m.index > last) parts.push(text.slice(last, m.index))
    parts.push(<Fig key={m.index} text={m[0]} />)
    last = m.index + m[0].length
  }
  if (!parts.length) return <>{text}</>
  if (last < text.length) parts.push(text.slice(last))
  return <>{parts}</>
}

/** One chevron for every fold on Home: a thin stroke in a ring, turning half a turn when it opens. */
export function Chevron({ open, dir = 'down' }: { open?: boolean; dir?: 'down' | 'right' }) {
  return (
    <span className={`chev${open ? ' is-open' : ''}${dir === 'right' ? ' chev-right' : ''}`} aria-hidden="true">
      <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
        <path d="M3.5 5.25 7 8.75l3.5-3.5" />
      </svg>
    </span>
  )
}

/**
 * A panel whose whole head is the control (#226): tap anywhere on it to open or close. The body slides open on a
 * grid track (0fr to 1fr) so its real height animates, and is inert while closed. `status` sits under the head and
 * stays visible either way (the engine's line is news, not detail).
 */
export function Fold({
  head,
  status,
  children,
  defaultOpen = false,
  className = '',
  testId,
  labelledBy,
  toggle,
}: {
  head: ReactNode
  status?: ReactNode
  children: ReactNode
  defaultOpen?: boolean
  className?: string
  testId?: string
  labelledBy?: string
  /** otto/mamoru#469 (v23): the toggle in words ("SHOW +" / "HIDE −") instead of the chevron. */
  toggle?: { show: string; hide: string }
}) {
  const [open, setOpen] = useState(defaultOpen)
  // The default follows the data (History opens once its few events arrive) until the owner taps the head.
  const touched = useRef(false)
  useEffect(() => {
    if (!touched.current) setOpen(defaultOpen)
  }, [defaultOpen])
  const id = useId()
  const flip = () => {
    touched.current = true
    setOpen((o) => !o)
  }
  return (
    <section className={`panel${open ? ' is-open' : ''} ${className}`.trim()} data-testid={testId} data-open={open ? 'true' : 'false'} aria-labelledby={labelledBy}>
      <button type="button" className="panel-head" aria-expanded={open} aria-controls={id} onClick={flip}>
        <span className="panel-head-main">{head}</span>
        {toggle ? <span className="panel-toggle" aria-hidden="true">{open ? toggle.hide : toggle.show}</span> : <Chevron open={open} />}
      </button>
      {status}
      <div id={id} className="panel-body" inert={!open}>
        <div className="panel-inner">{children}</div>
      </div>
    </section>
  )
}

/** "4 s", "1 min": how long ago the last reading landed. */
function since(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s} s`
  return `${Math.floor(s / 60)} min`
}

/**
 * The page is live (#226): a ring by the brand that fills until the next reading, its core breathing; a tap reads
 * now. #255: no words while all is well, only the ring (how long ago is in its label and title); "Offline" while the
 * read is down, and `note` (a refused refresh: "Up to date") for a moment after a tap.
 */
/** `chain` (otto/mamoru#238): the reading is the Worker's read of the chain, the engine is out of reach: not called Live. */
export function LiveSync({ updatedAt, intervalMs, fetching, down, chain = false, note = null, onRefresh }: { updatedAt: number; intervalMs: number; fetching: boolean; down: boolean; chain?: boolean; note?: string | null; onRefresh: () => void }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 5000)
    return () => clearInterval(t)
  }, [])
  const age = updatedAt ? now - updatedAt : 0
  const label = down ? 'Offline, retrying' : fetching || !updatedAt ? 'Updating' : `${chain ? 'Read from your account' : 'Live'}, updated ${since(age)} ago`
  const shown = down ? 'Offline' : note
  return (
    <button type="button" className={`live${down ? ' is-down' : ''}${fetching ? ' is-fetching' : ''}`} onClick={onRefresh} aria-label={`${label}. Refresh now`} title={label} data-testid="live-sync">
      {shown ? (
        <span key={shown} className="live-label" role="status">
          {shown}
        </span>
      ) : null}
      <svg className="live-ring" width="18" height="18" viewBox="0 0 16 16" aria-hidden="true">
        <circle cx="8" cy="8" r="6" className="live-track" />
        {/* Restarted on every reading: the ring fills over the poll interval, so the wait for the next one shows. */}
        <circle key={updatedAt} cx="8" cy="8" r="6" className="live-fill" pathLength={1} style={{ animationDuration: `${intervalMs}ms` }} />
        <circle cx="8" cy="8" r="2.2" className="live-core" />
      </svg>
    </button>
  )
}

function standalone(): boolean {
  if (typeof window === 'undefined') return false
  return matchMedia('(display-mode: standalone)').matches || (navigator as Navigator & { standalone?: boolean }).standalone === true
}

// #255: the finger travels past SLACK before anything shows, then the indicator follows at RESIST of its pace and
// triggers at PULL_AT: about 190 px of finger, near the platform's own pull.
const SLACK = 24
const RESIST = 0.45
const PULL_AT = 76

/**
 * Pull down from the top to read everything again (#226). Only where the browser has no pull-to-refresh of its own:
 * the app added to the home screen (standalone). The mark turns with the pull and spins while the reads run.
 * `onRefresh` resolves false when the throttle refused it (#255): the mark then says "Up to date" for a moment.
 */
export function PullToRefresh({ onRefresh }: { onRefresh: () => Promise<boolean> }) {
  const [pull, setPull] = useState(0)
  const [busy, setBusy] = useState(false)
  const [settled, setSettled] = useState(false)
  const start = useRef<{ x: number; y: number } | null>(null)
  const pulled = useRef(0)
  const busyRef = useRef(false)
  const refresh = useRef(onRefresh)
  refresh.current = onRefresh
  useEffect(() => {
    if (!standalone()) return
    let hide: ReturnType<typeof setTimeout> | undefined
    const reset = () => {
      start.current = null
      pulled.current = 0
      setPull(0)
    }
    const down = (e: TouchEvent) => {
      // Not while a dialog is open: its own scroll must never reload the page behind it. One finger only.
      const t = e.touches[0]!
      start.current = e.touches.length === 1 && window.scrollY <= 0 && !busyRef.current && !document.querySelector('dialog[open]') ? { x: t.clientX, y: t.clientY } : null
    }
    const move = (e: TouchEvent) => {
      if (start.current === null) return
      const t = e.touches[0]!
      const dy = t.clientY - start.current.y
      const dx = t.clientX - start.current.x
      // The page scrolled first, a second finger, or a sideways swipe: not a pull.
      if (window.scrollY > 0 || e.touches.length > 1 || (Math.abs(dx) > Math.abs(dy) && Math.abs(dx) > 10)) return reset()
      pulled.current = dy > SLACK ? Math.min(PULL_AT * 1.6, (dy - SLACK) * RESIST) : 0
      setPull(pulled.current)
    }
    const up = () => {
      if (start.current === null) return
      const fire = pulled.current >= PULL_AT
      reset()
      if (!fire) return
      busyRef.current = true
      setBusy(true)
      void refresh
        .current()
        .catch(() => true)
        .then((read) => {
          if (!read) {
            setSettled(true)
            clearTimeout(hide)
            hide = setTimeout(() => setSettled(false), 1200)
          }
        })
        .finally(() => {
          busyRef.current = false
          setBusy(false)
        })
    }
    window.addEventListener('touchstart', down, { passive: true })
    window.addEventListener('touchmove', move, { passive: true })
    window.addEventListener('touchend', up)
    window.addEventListener('touchcancel', reset)
    return () => {
      clearTimeout(hide)
      window.removeEventListener('touchstart', down)
      window.removeEventListener('touchmove', move)
      window.removeEventListener('touchend', up)
      window.removeEventListener('touchcancel', reset)
    }
  }, [])
  const shown = busy || settled ? PULL_AT : pull
  if (!shown) return null
  const ready = pull >= PULL_AT
  return (
    <div className={`ptr${busy ? ' is-busy' : ''}${ready || settled ? ' is-ready' : ''}`} style={{ transform: `translate(-50%, ${shown - 44}px)`, opacity: busy || settled ? 1 : Math.min(1, pull / (PULL_AT * 0.6)) }} role="status" aria-label={busy ? 'Refreshing' : settled ? 'Up to date' : 'Pull to refresh'}>
      <img src="/mark-two-stones.png" width={22} height={22} alt="" style={busy || settled ? undefined : { transform: `rotate(${(pull / PULL_AT) * 300}deg)` }} />
      {settled ? <span className="ptr-note">Up to date</span> : null}
    </div>
  )
}

/**
 * A thin line of how a figure moved (#234), drawn in once when it appears, its last point breathing like the live
 * pill's core. Decorative: the figure beside it is what is read. Nothing under two points.
 */
export function Spark({ values, width = 72, height = 20 }: { values: number[]; width?: number; height?: number }) {
  if (values.length < 2) return null
  const min = Math.min(...values)
  const max = Math.max(...values)
  const pad = 2.5
  const x = (i: number) => pad + (i * (width - 2 * pad)) / (values.length - 1)
  const y = (v: number) => (max === min ? height / 2 : height - pad - ((v - min) * (height - 2 * pad)) / (max - min))
  const d = values.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)} ${y(v).toFixed(1)}`).join(' ')
  const last = values.length - 1
  return (
    <svg className="spark" width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
      <path d={d} pathLength={1} className="spark-line" />
      <circle cx={x(last)} cy={y(values[last]!)} r={2} className="spark-end" />
    </svg>
  )
}
