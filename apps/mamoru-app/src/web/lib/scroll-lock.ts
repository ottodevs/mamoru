import { useEffect, useRef, useState } from 'react'

/**
 * otto/mamoru#546: while a drawer or a dialog is open the page behind it does not move. A modal <dialog> makes the page
 * inert but does not stop it scrolling: on iOS Safari a touch scroll inside the drawer that reaches its end, or one on the
 * backdrop, scrolls the document. `overflow: hidden` on <html> alone is ignored by iOS for touch, so the body is pinned
 * with `position: fixed` at minus the current scroll and put back where it was on release.
 *
 * Counted: a dialog opened over a drawer takes a second hold, and the page is released when the last one lets go.
 *
 * Navigation ends every hold at once (`releaseScrollLocks`, called by the router before it records the page's scroll):
 * the router reads the real offset, not 0 under a pinned body, and the tab that is left (kept mounted, hidden) closes
 * its drawers instead of holding the next page still under an overlay nobody can see. A hold taken before that is
 * dead: its release no longer scrolls the page it was not opened on.
 */
type Win = Pick<Window, 'scrollX' | 'scrollY' | 'scrollTo' | 'innerWidth'> & { document: Pick<Document, 'documentElement' | 'body'> }

const STYLE_KEYS = ['position', 'top', 'left', 'right', 'width', 'overflow', 'paddingRight'] as const
type Saved = { win: Win; x: number; y: number; body: Record<(typeof STYLE_KEYS)[number], string>; html: string }

let holds = 0
let saved: Saved | null = null
let generation = 0
const resetListeners = new Set<() => void>()

function restore(s: Saved): void {
  const { body, documentElement: html } = s.win.document
  for (const k of STYLE_KEYS) body.style[k] = s.body[k]
  html.style.overflow = s.html
  s.win.scrollTo(s.x, s.y)
}

export function lockScroll(win: Win = window): () => void {
  if (holds++ === 0) {
    const { body, documentElement: html } = win.document
    const x = win.scrollX
    const y = win.scrollY
    // A desktop scrollbar that goes away with `overflow: hidden` would widen the page under the dialog: keep its room.
    const gutter = Math.max(0, win.innerWidth - html.clientWidth)
    saved = { win, x, y, html: html.style.overflow, body: Object.fromEntries(STYLE_KEYS.map((k) => [k, body.style[k]])) as Saved['body'] }
    html.style.overflow = 'hidden'
    body.style.position = 'fixed'
    body.style.top = `${-y}px`
    body.style.left = `${-x}px`
    body.style.right = '0'
    body.style.width = '100%'
    body.style.overflow = 'hidden'
    if (gutter > 0) body.style.paddingRight = `${gutter}px`
  }
  const mine = generation
  let released = false
  return () => {
    if (released || mine !== generation) return
    released = true
    if (--holds > 0 || !saved) return
    const s = saved
    saved = null
    restore(s)
  }
}

/** Ends every hold now: the page is back where it was, and each holder is told so (its overlay closes). */
export function releaseScrollLocks(): void {
  if (holds === 0) return
  const s = saved
  holds = 0
  saved = null
  generation++
  if (s) restore(s)
  for (const l of [...resetListeners]) l()
}

/** Calls `cb` each time navigation ends the holds. Returns the unsubscribe. */
export function onScrollLocksReleased(cb: () => void): () => void {
  resetListeners.add(cb)
  return () => void resetListeners.delete(cb)
}

/**
 * Holds the page still while `active` (an open drawer or dialog). `onReleased` runs when navigation ended the hold:
 * the overlay closes there. One that stays open (`onReleased` absent) holds again after the next render.
 */
export function useScrollLock(active: boolean, onReleased?: () => void): void {
  const [epoch, setEpoch] = useState(0)
  const cb = useRef(onReleased)
  cb.current = onReleased
  useEffect(() => {
    if (!active || typeof window === 'undefined') return
    const release = lockScroll(window)
    const reset = () => {
      if (cb.current) cb.current()
      else setEpoch((n) => n + 1)
    }
    const off = onScrollLocksReleased(reset)
    return () => {
      off()
      release()
    }
  }, [active, epoch])
}

/** Test only: the number of holds in effect. */
export const scrollLockHolds = (): number => holds
