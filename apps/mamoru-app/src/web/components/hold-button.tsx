// otto/mamoru#617: a button held for a moment and let go. It approves when the finger leaves it, not when it fills: that is
// the gesture a browser accepts for a passkey prompt on touch. A keyboard, a screen reader and reduced motion just press it.
// otto/mamoru#634: it answers from its first frame. While what it approves is still being read it can be pressed already, and
// its time starts to count once that is on screen.
import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from 'react'
import { reducedMotion } from './motion.tsx'
import '../key.css'

export const HOLD_MS = 700
/** A finger that goes this far is going somewhere: it holds nothing. */
const STILL_PX = 48

/** A press made by a screen reader or a script: no size, or a mouse with no weight. */
const virtual = (e: PointerEvent) => (e.width === 0 && e.height === 0) || (e.width === 1 && e.height === 1 && e.pressure === 0 && e.pointerType === 'mouse')

type HoldButtonProps = {
  label: string
  /** What a screen reader adds to the label. */
  more: string
  /** Said once it is full. */
  letGo: string
  /** Said after a tap that was too short. */
  short: string
  /** Said while it works. */
  busy: string | null
  /** Said while what it approves is being read. */
  waiting: string | null
  /** There is nothing to approve, and nothing on its way. */
  disabled?: boolean
  /** What it approves, as it is on screen. A press over another one is let go: the owner reads it, and holds again. */
  of?: string
  /** Its scene is the one on stage. On its way out it lets go of any press, and coming back starts a new one. */
  here?: boolean
  /** What it approves came with something to read before it: a press that was waiting for it is let go too. */
  caution?: boolean
  onApprove: () => void
  testid?: string
}

export function HoldButton({ label, more, letGo, short, busy, waiting, disabled = false, of = '', here = true, caution = false, onApprove, testid }: HoldButtonProps) {
  /** `early`: pressed before there was anything to approve. */
  const [state, setState] = useState<'idle' | 'early' | 'holding' | 'full' | 'short'>('idle')
  /** The press being held, and since when it counts. Gone as soon as it leaves the button: coming back does not take it up again. */
  const press = useRef<{ id: number; since: number | null; x: number; y: number; down: number; heard: number; late: number } | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  /** The last press came from a screen reader or a script, which cannot hold. */
  const pressed = useRef(false)
  /** What is on screen to approve now. Null: nothing. */
  const live = disabled || !here || waiting !== null ? null : of
  /** What was on screen when a key or a finger went down. Null when neither did (a screen reader just clicks). */
  const began = useRef<{ of: string | null } | null>(null)
  const was = useRef(live)
  /** The one shown last, and since when it is there in the place of another: too short to have been read. */
  const shown = useRef(live)
  const swapped = useRef(-HOLD_MS)

  const to = (next: typeof state, then?: { state: typeof state; ms: number }) => {
    clearTimeout(timer.current)
    setState(next)
    if (then) timer.current = setTimeout(() => setState(then.state), then.ms)
  }
  const count = () => {
    if (press.current) press.current.since = performance.now()
    to('holding', { state: 'full', ms: HOLD_MS })
  }
  const frame = useRef(0)
  /** Counts from the frame after the one that shows what is approved: nobody has read it before. */
  const countOnceShown = () => {
    const mine = press.current
    frame.current = requestAnimationFrame(() => {
      frame.current = requestAnimationFrame(() => (mine && press.current === mine ? count() : undefined))
    })
  }
  /**
   * How long it was held since it counts. A page that was busy hears a finger late, so the time between both events, as
   * the browser stamped them, has a say too: the shorter one is the one that was held. `late`: how long a press that had
   * to wait for its data was down before it was heard.
   */
  const heldFor = (p: { since: number; down: number; heard: number; late: number }, up: number) => Math.min(performance.now() - p.since, up - p.down - p.late - (p.since - p.heard))
  const cancel = () => {
    cancelAnimationFrame(frame.current)
    press.current = null
    to('idle')
  }
  useEffect(
    () => () => {
      clearTimeout(timer.current)
      cancelAnimationFrame(frame.current)
    },
    [],
  )
  // Before the browser can hear the finger leave.
  useLayoutEffect(() => {
    const before = was.current
    was.current = live
    if (!here) return cancel()
    if (before === live) return
    if (live !== null) {
      if (shown.current !== null && shown.current !== live) swapped.current = performance.now()
      shown.current = live
    }
    if (before === null && live !== null && !caution && press.current?.since === null) countOnceShown()
    else cancel()
  }, [live, here])
  /** A press that began over another one, or came as this one took its place, approves nothing. */
  const read = () => {
    const from = began.current
    began.current = null
    return live !== null && (!from || from.of === live) && performance.now() - swapped.current >= HOLD_MS
  }
  const off = disabled || busy !== null
  const held = state === 'early' || state === 'holding' || state === 'full'
  // The page scrolls under a press, or the button goes off: that hand is not approving. `scroll` does not bubble, so it is
  // caught on its way down.
  useEffect(() => {
    if (!held) return
    if (off) return cancel()
    document.addEventListener('scroll', cancel, { capture: true, passive: true })
    window.addEventListener('blur', cancel)
    return () => {
      document.removeEventListener('scroll', cancel, { capture: true })
      window.removeEventListener('blur', cancel)
    }
  }, [held, off])

  const drop = (e: PointerEvent) => (press.current?.id === e.pointerId ? cancel() : undefined)
  const gone = (e: PointerEvent) => {
    const from = press.current
    if (from && Math.hypot(e.clientX - from.x, e.clientY - from.y) > STILL_PX) return true
    const b = e.currentTarget.getBoundingClientRect()
    return e.clientX < b.left || e.clientX > b.right || e.clientY < b.top || e.clientY > b.bottom
  }
  return (
    <button
      type="button"
      className="k k-hold"
      data-hold={state}
      data-busy={busy !== null || undefined}
      data-run={busy !== null || waiting !== null || undefined}
      data-off={(disabled && busy === null) || undefined}
      // Not `disabled`, while it waits or works: a keyboard would lose its place, and both end by giving the button back.
      aria-disabled={off || live === null || undefined}
      data-testid={testid}
      onKeyDown={(e) => {
        // A key kept down clicks again and again: only its first press is one.
        if (e.key !== 'Enter' && e.key !== ' ') return
        if (e.repeat) e.preventDefault()
        else began.current = { of: live }
      }}
      onPointerDown={(e) => {
        pressed.current = virtual(e)
        began.current = { of: live }
        if (off || e.button !== 0 || reducedMotion() || pressed.current) return
        press.current = { id: e.pointerId, since: null, x: e.clientX, y: e.clientY, down: e.timeStamp, heard: performance.now(), late: live === null ? Math.max(0, new Event('now').timeStamp - e.timeStamp) : 0 }
        if (live !== null) count()
        else to('early')
      }}
      // A finger keeps its button while it slides away, so leaving is seen here and not only in `pointerleave`.
      onPointerMove={(e) => (gone(e) ? drop(e) : undefined)}
      onPointerUp={(e) => {
        const mine = press.current
        if (mine?.id !== e.pointerId) return
        const { since } = mine
        if (gone(e) || since === null) return cancel()
        press.current = null
        if (heldFor({ ...mine, since }, e.timeStamp) < HOLD_MS) return to('short', { state: 'idle', ms: 1400 })
        to('idle')
        onApprove()
      }}
      onPointerLeave={drop}
      onPointerCancel={drop}
      onContextMenu={(e) => e.preventDefault()}
      // A click from a finger or a mouse was already answered when it was let go.
      onClick={(e) => (read() && !off && (e.detail === 0 || reducedMotion() || pressed.current) ? onApprove() : undefined)}
    >
      <span className="k-f">
        <i className="k-fill" aria-hidden="true" />
        {busy === null && waiting === null ? (
          <svg width="18" height="18" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" aria-hidden="true">
            <circle cx="4.5" cy="8" r="2.8" />
            <path d="M7.3 8H15M12.4 8v2.6" />
          </svg>
        ) : null}
        <span>
          {busy ?? waiting ?? (state === 'full' ? letGo : state === 'short' ? short : label)}
          {busy === null ? <span className="sr-only"> {more}</span> : null}
        </span>
        <i className="k-run" aria-hidden="true" />
      </span>
    </button>
  )
}
