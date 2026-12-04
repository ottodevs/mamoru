import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import '../info-tip.css'

/**
 * otto/mamoru#548: the one (i) of the app. A small circled-i button that shows a short read-only note.
 *
 * - Mouse: opens on hover, closes on leave. Tap or click: toggles and stays open. Keyboard: opens on focus,
 *   Enter/Space toggles, Escape or leaving the button closes. A tap or click outside closes it.
 * - The visible panel is drawn on `document.body` (or the open `<dialog>` it sits in) with fixed coordinates,
 *   so no card, overflow or stacking context can clip it. It sits under the icon, flips above when there is
 *   no room below, and stays 12 px inside both screen edges; it follows the icon on scroll and resize.
 * - Its type is its own (mono 13 px on ink), never the label it sits in.
 * - The note is also in the page as the button's hidden description, so a screen reader reads it on focus
 *   and server rendering keeps the text; the floating copy is aria-hidden.
 *
 * `tone="warn"`: the amber mark for a figure shown with its last published value.
 */
export function InfoTip({ label, tone, children, testid }: { label: string; tone?: 'warn'; children: ReactNode; testid?: string }) {
  const [open, setOpen] = useState(false)
  // Opened by a click or tap: hover leaving does not close it.
  const pinned = useRef(false)
  const [pos, setPos] = useState<{ left: number; top: number; arrow: number; above: boolean } | null>(null)
  const [host, setHost] = useState<Element | null>(null)
  const id = useId()
  const btnRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const leaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Escape hands focus back to the button; that focus must not open the note again.
  const quietFocus = useRef(false)

  const cancelLeave = () => {
    if (leaveTimer.current) clearTimeout(leaveTimer.current)
    leaveTimer.current = null
  }
  const close = useCallback(() => {
    cancelLeave()
    pinned.current = false
    setOpen(false)
  }, [])
  const show = () => {
    cancelLeave()
    // Inside a modal <dialog> (top layer) the panel must live in it, or the dialog covers it.
    setHost(btnRef.current?.closest('dialog[open]') ?? document.body)
    setOpen(true)
  }

  useLayoutEffect(() => {
    if (!open) {
      setPos(null)
      return
    }
    const place = () => {
      const btn = btnRef.current
      const panel = panelRef.current
      if (!btn || !panel) return
      const r = btn.getBoundingClientRect()
      // The icon scrolled out of sight: nothing to point at.
      if (r.bottom < 0 || r.top > window.innerHeight) return close()
      const vw = document.documentElement.clientWidth
      // The phone's bottom tab bar sits over the page: the panel stays above it, never under it.
      const bar = document.querySelector('.tab-bar')?.getBoundingClientRect()
      const vh = bar && bar.height > 0 && bar.top < window.innerHeight ? bar.top : window.innerHeight
      const edge = 12
      const gap = 8
      const pw = panel.offsetWidth
      const ph = panel.offsetHeight
      const cx = r.left + r.width / 2
      const left = Math.max(edge, Math.min(cx - pw / 2, vw - edge - pw))
      const below = r.bottom + gap
      const above = below + ph > vh - edge && r.top - gap - ph >= edge
      setPos({ left, top: above ? r.top - gap - ph : below, arrow: Math.max(10, Math.min(cx - left, pw - 10)), above })
    }
    place()
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    return () => {
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
    }
  }, [open, host, close])

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      close()
      quietFocus.current = true
      btnRef.current?.focus()
      quietFocus.current = false
    }
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node
      if (!btnRef.current?.contains(t) && !panelRef.current?.contains(t)) close()
    }
    document.addEventListener('keydown', onKey)
    document.addEventListener('pointerdown', onDown)
    return () => {
      document.removeEventListener('keydown', onKey)
      document.removeEventListener('pointerdown', onDown)
    }
  }, [open, close])

  useEffect(() => cancelLeave, [])

  const hoverIn = (e: ReactPointerEvent) => {
    if (e.pointerType === 'mouse') show()
  }
  const hoverOut = (e: ReactPointerEvent) => {
    if (e.pointerType !== 'mouse' || pinned.current) return
    cancelLeave()
    leaveTimer.current = setTimeout(() => setOpen(false), 120)
  }

  return (
    <span className={`infotip${tone ? ` is-${tone}` : ''}`}>
      <button
        type="button"
        ref={btnRef}
        className="infotip-btn"
        aria-label={label}
        aria-expanded={open}
        aria-describedby={id}
        data-testid={testid}
        onPointerEnter={hoverIn}
        onPointerLeave={hoverOut}
        onFocus={(e) => {
          if (!quietFocus.current && e.currentTarget.matches(':focus-visible')) show()
        }}
        onBlur={close}
        onClick={() => {
          if (open && pinned.current) return close()
          pinned.current = true
          show()
        }}
      >
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <circle className="infotip-ring" cx="8" cy="8" r="6.6" />
          <path d="M8 7.2v4.1" />
          <circle cx="8" cy="4.7" r="0.85" className="infotip-dot" />
        </svg>
      </button>
      <span id={id} hidden>
        {children}
      </span>
      {open && host
        ? createPortal(
            <div
              ref={panelRef}
              className={`infotip-panel${tone ? ` is-${tone}` : ''}${pos?.above ? ' is-above' : ''}`}
              aria-hidden="true"
              style={pos ? { left: pos.left, top: pos.top, ['--arrow' as string]: `${pos.arrow}px` } : { left: 0, top: 0, visibility: 'hidden' }}
              onPointerEnter={(e) => e.pointerType === 'mouse' && cancelLeave()}
              onPointerLeave={hoverOut}
            >
              {children}
            </div>,
            host,
          )
        : null}
    </span>
  )
}
