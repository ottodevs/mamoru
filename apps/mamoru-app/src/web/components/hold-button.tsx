// otto/mamoru#617: a button held for a moment and let go. It approves when the finger leaves it, not when it fills: that is
// the gesture a browser accepts for a passkey prompt on touch. A keyboard, a screen reader and reduced motion just press it.
import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from 'react'
import { reducedMotion } from './motion.tsx'

export const HOLD_MS = 700

/** A press made by a screen reader or a script: no size, or a mouse with no weight. */
const virtual = (e: PointerEvent) => (e.width === 0 && e.height === 0) || (e.width === 1 && e.height === 1 && e.pressure === 0 && e.pointerType === 'mouse')

export function HoldButton({ label, more, letGo, short, busy, disabled = false, of, onApprove, testid }: { /** What it approves. A press over another one is let go: the owner reads it, and holds again. */ of?: string; label: string; /** What a screen reader adds to the label. */ more: string; /** Said once it is full. */ letGo: string; /** Said after a tap that was too short. */ short: string; busy: string | null; disabled?: boolean; onApprove: () => void; testid?: string }) {
  const [state, setState] = useState<'idle' | 'holding' | 'full' | 'short'>('idle')
  /** The press being held. Gone as soon as it leaves the button: coming back does not take it up again. */
  const press = useRef<{ id: number; since: number } | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  /** The last press came from a screen reader or a script, which cannot hold. */
  const pressed = useRef(false)
  useEffect(() => () => clearTimeout(timer.current), [])
  /** What was on screen when a key or a finger went down: null when neither did (a screen reader just clicks). */
  const began = useRef<{ of: string | undefined } | null>(null)
  /** The one shown last, and since when it is there in the place of another: too short to have been read. */
  const shown = useRef(of)
  const swapped = useRef(-HOLD_MS)
  // Before the browser can hear the finger leave.
  useLayoutEffect(() => {
    if (of !== undefined) {
      if (shown.current !== undefined && shown.current !== of) swapped.current = performance.now()
      shown.current = of
    }
    return () => {
      press.current = null
      clearTimeout(timer.current)
      setState('idle')
    }
  }, [of])
  /** A press that began over another one, or came as this one took its place, approves nothing. */
  const read = () => {
    const from = began.current
    began.current = null
    return (!from || from.of === of) && performance.now() - swapped.current >= HOLD_MS
  }
  const off = disabled || busy !== null
  const held = state === 'holding' || state === 'full'
  // The page scrolls under a press, or the button goes off: that hand is not approving. `scroll` does not bubble, so it is
  // caught on its way down.
  useEffect(() => {
    if (!held) return
    const cancel = () => {
      press.current = null
      clearTimeout(timer.current)
      setState('idle')
    }
    if (off) return cancel()
    document.addEventListener('scroll', cancel, { capture: true, passive: true })
    window.addEventListener('blur', cancel)
    return () => {
      document.removeEventListener('scroll', cancel, { capture: true })
      window.removeEventListener('blur', cancel)
    }
  }, [held, off])

  const to = (next: typeof state, then?: { state: typeof state; ms: number }) => {
    clearTimeout(timer.current)
    setState(next)
    if (then) timer.current = setTimeout(() => setState(then.state), then.ms)
  }
  const drop = (e: PointerEvent) => {
    if (press.current?.id !== e.pointerId) return
    press.current = null
    to('idle')
  }
  const outside = (e: PointerEvent) => {
    const b = e.currentTarget.getBoundingClientRect()
    return e.clientX < b.left || e.clientX > b.right || e.clientY < b.top || e.clientY > b.bottom
  }
  return (
    <button
      type="button"
      className="sign-btn sg-hold"
      data-hold={state}
      // Not `disabled`, while it waits or works: a keyboard would lose its place, and both end by giving the button back.
      aria-disabled={off || undefined}
      data-testid={testid}
      onKeyDown={(e) => {
        // A key kept down clicks again and again: only its first press is one.
        if (e.key !== 'Enter' && e.key !== ' ') return
        if (e.repeat) e.preventDefault()
        else began.current = { of }
      }}
      onPointerDown={(e) => {
        pressed.current = virtual(e)
        began.current = { of }
        if (off || e.button !== 0 || reducedMotion() || pressed.current) return
        press.current = { id: e.pointerId, since: performance.now() }
        to('holding', { state: 'full', ms: HOLD_MS })
      }}
      // A finger keeps its button while it slides away, so leaving is seen here and not only in `pointerleave`.
      onPointerMove={(e) => (outside(e) ? drop(e) : undefined)}
      onPointerUp={(e) => {
        const mine = press.current
        if (mine?.id !== e.pointerId) return
        if (outside(e)) return drop(e)
        press.current = null
        if (performance.now() - mine.since < HOLD_MS) return to('short', { state: 'idle', ms: 1400 })
        to('idle')
        onApprove()
      }}
      onPointerLeave={drop}
      onPointerCancel={drop}
      onContextMenu={(e) => e.preventDefault()}
      // A click from a finger or a mouse was already answered when it was let go.
      onClick={(e) => (read() && !off && (e.detail === 0 || reducedMotion() || pressed.current) ? onApprove() : undefined)}
    >
      <i aria-hidden="true" />
      <span>
        {busy === null ? (
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" aria-hidden="true">
            <circle cx="4.5" cy="8" r="2.8" />
            <path d="M7.3 8H15M12.4 8v2.6" />
          </svg>
        ) : null}
        {busy ?? (state === 'full' ? letGo : state === 'short' ? short : label)}
        {busy === null ? <span className="sr-only"> {more}</span> : null}
      </span>
    </button>
  )
}
