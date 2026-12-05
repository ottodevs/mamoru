import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import '../info-tip.css'

/**
 * otto/mamoru#548: the one (i) of the app. A small circled-i button that shows a short read-only note.
 *
 * - Mouse: opens on hover, closes on leave. Tap or click: toggles and stays open. Keyboard: opens on focus,
 *   Enter/Space toggles, Escape or leaving the button closes; arrows and Page keys scroll a capped note. A tap or
 *   click outside closes it.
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
  // How it opened: hover leaving closes only what hover opened; a click on what hover opened keeps it (pins it).
  const openedBy = useRef<'hover' | 'focus' | 'click' | null>(null)
  const [pos, setPos] = useState<{ left: number; top: number; arrow: number; above: boolean; maxHeight?: number } | null>(null)
  const [host, setHost] = useState<Element | null>(null)
  const id = useId()
  const btnRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const leaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const cancelLeave = () => {
    if (leaveTimer.current) clearTimeout(leaveTimer.current)
    leaveTimer.current = null
  }
  const close = useCallback(() => {
    cancelLeave()
    openedBy.current = null
    setOpen(false)
  }, [])
  const show = (by: 'hover' | 'focus' | 'click') => {
    cancelLeave()
    if (!openedBy.current || openedBy.current === 'hover' || by === 'click') openedBy.current = by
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
      // Natural height, even while a previous placement capped the note's box: its content plus the frame.
      const body = panel.firstElementChild as HTMLElement
      const frame = panel.offsetHeight - body.clientHeight
      const ph = body.scrollHeight + frame
      const cx = r.left + r.width / 2
      const left = Math.max(edge, Math.min(cx - pw / 2, vw - edge - pw))
      const roomBelow = vh - edge - (r.bottom + gap)
      const roomAbove = r.top - gap - edge
      // Below when it fits, above when only that fits; fitting neither (a short or zoomed screen), the larger side,
      // capped to it and scrollable, so no line is ever cut off.
      const above = ph > roomBelow && (ph <= roomAbove || roomAbove > roomBelow)
      const room = above ? roomAbove : roomBelow
      // A few lines at least, but never taller than the screen; then kept inside it.
      const h = ph > room ? Math.min(Math.max(room, frame + 48), vh - 2 * edge) : ph
      const top = Math.max(edge, Math.min(above ? r.top - gap - h : r.bottom + gap, vh - edge - h))
      setPos({ left, top, arrow: Math.max(10, Math.min(cx - left, pw - 10)), above, maxHeight: ph > room ? h - frame : undefined })
    }
    // Scrolling the note itself moves nothing.
    const onScroll = (e: Event) => {
      if (!panelRef.current?.contains(e.target as Node)) place()
    }
    place()
    window.addEventListener('resize', place)
    window.addEventListener('scroll', onScroll, true)
    // The note's text can change while it is open (a live figure): measure again when its content resizes.
    const body = panelRef.current?.firstElementChild
    const ro = typeof ResizeObserver === 'undefined' || !body ? null : new ResizeObserver(() => place())
    if (ro && body) ro.observe(body)
    return () => {
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', onScroll, true)
      ro?.disconnect()
    }
  }, [open, host, close])

  useEffect(() => {
    if (!open) return
    // Focus elsewhere (a note opened by hover): Escape closes it too, but stays the page's; whatever else listens
    // for it (an open card, a dialog) still gets it. With focus on the button, the button's own handler takes it.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || document.activeElement === btnRef.current) return
      close()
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
    if (e.pointerType === 'mouse') show('hover')
  }
  const hoverOut = (e: ReactPointerEvent) => {
    if (e.pointerType !== 'mouse' || openedBy.current !== 'hover') return
    cancelLeave()
    leaveTimer.current = setTimeout(close, 120)
  }

  return (
    <span className={`infotip${tone ? ` is-${tone}` : ''}`}>
      <button
        type="button"
        ref={btnRef}
        className="infotip-btn"
        aria-label={label}
        aria-expanded={open}
        aria-describedby={open ? `${id}-panel` : id}
        data-testid={testid}
        onPointerEnter={hoverIn}
        onPointerLeave={hoverOut}
        onFocus={(e) => {
          if (e.currentTarget.matches(':focus-visible')) show('focus')
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && open) {
            // Only the note closes, never a dialog or card around it; focus stays on the button.
            e.preventDefault()
            e.stopPropagation()
            close()
            return
          }
          // A note capped on a short or zoomed screen scrolls from the button: arrows and Page keys, focus stays put.
          const body = panelRef.current?.firstElementChild as HTMLElement | undefined
          if (!open || !body || body.scrollHeight <= body.clientHeight) return
          const step = { ArrowDown: 40, ArrowUp: -40, PageDown: body.clientHeight - 20, PageUp: 20 - body.clientHeight }[e.key]
          if (step === undefined) return
          e.preventDefault()
          body.scrollBy({ top: step })
        }}
        onBlur={close}
        onClick={() => {
          // Open by hover: the click keeps it. Open any other way (a tap, Enter after focus): it closes.
          if (open && openedBy.current !== 'hover') return close()
          show('click')
          // Safari and Firefox on macOS do not focus a button on click; without focus, Tab (blur) and Escape
          // would not reach it. A mouse-given focus shows no ring, so it does not reopen anything on its own.
          btnRef.current?.focus({ preventScroll: true, focusVisible: false } as FocusOptions)
        }}
      >
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <circle className="infotip-ring" cx="8" cy="8" r="6.6" />
          <path d="M8 7.2v4.1" />
          <circle cx="8" cy="4.7" r="0.85" className="infotip-dot" />
        </svg>
      </button>
      {/* While open the note lives in the floating panel only (no duplicate ids or test ids); it describes the button. */}
      <span id={id} hidden>
        {open ? null : children}
      </span>
      {open && host
        ? createPortal(
            <div
              ref={panelRef}
              id={`${id}-panel`}
              className={`infotip-panel${tone ? ` is-${tone}` : ''}${pos?.above ? ' is-above' : ''}`}
              aria-hidden="true"
              style={pos ? { left: pos.left, top: pos.top, ['--arrow' as string]: `${pos.arrow}px` } : { left: 0, top: 0, visibility: 'hidden' }}
              onPointerEnter={(e) => e.pointerType === 'mouse' && cancelLeave()}
              // A press inside the note (to scroll a capped one) keeps focus on the button, so its blur stays meaningful.
              // The note is read-only text; mouse selection inside it is given up for that.
              onMouseDown={(e) => e.preventDefault()}
              onPointerLeave={hoverOut}
            >
              <div className="infotip-body" style={pos?.maxHeight === undefined ? undefined : { maxHeight: pos.maxHeight }}>
                {children}
              </div>
            </div>,
            host,
          )
        : null}
    </span>
  )
}
