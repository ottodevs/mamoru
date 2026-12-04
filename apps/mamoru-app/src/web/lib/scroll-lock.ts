import { useEffect } from 'react'

/**
 * otto/mamoru#546: while a drawer or a dialog is open the page behind it does not move. A modal <dialog> makes the page
 * inert but does not stop it scrolling: on iOS Safari a touch scroll inside the drawer that reaches its end, or one on the
 * backdrop, scrolls the document. `overflow: hidden` on <html> alone is ignored by iOS for touch, so the body is pinned
 * with `position: fixed` at minus the current scroll and put back where it was on release.
 *
 * Counted: a dialog opened over a drawer takes a second hold, and the page is released when the last one lets go.
 */
type Win = Pick<Window, 'scrollX' | 'scrollY' | 'scrollTo' | 'innerWidth'> & { document: Pick<Document, 'documentElement' | 'body'> }

const STYLE_KEYS = ['position', 'top', 'left', 'right', 'width', 'overflow', 'paddingRight'] as const
type Saved = { x: number; y: number; body: Record<(typeof STYLE_KEYS)[number], string>; html: string }

let holds = 0
let saved: Saved | null = null

export function lockScroll(win: Win = window): () => void {
  if (holds++ === 0) {
    const { body, documentElement: html } = win.document
    const x = win.scrollX
    const y = win.scrollY
    // A desktop scrollbar that goes away with `overflow: hidden` would widen the page under the dialog: keep its room.
    const gutter = Math.max(0, win.innerWidth - html.clientWidth)
    saved = { x, y, html: html.style.overflow, body: Object.fromEntries(STYLE_KEYS.map((k) => [k, body.style[k]])) as Saved['body'] }
    html.style.overflow = 'hidden'
    body.style.position = 'fixed'
    body.style.top = `${-y}px`
    body.style.left = `${-x}px`
    body.style.right = '0'
    body.style.width = '100%'
    body.style.overflow = 'hidden'
    if (gutter > 0) body.style.paddingRight = `${gutter}px`
  }
  let released = false
  return () => {
    if (released) return
    released = true
    if (--holds > 0 || !saved) return
    const { body, documentElement: html } = win.document
    for (const k of STYLE_KEYS) body.style[k] = saved.body[k]
    html.style.overflow = saved.html
    win.scrollTo(saved.x, saved.y)
    saved = null
  }
}

/** Holds the page still while `active` (an open drawer or dialog). */
export function useScrollLock(active: boolean): void {
  useEffect(() => (active && typeof window !== 'undefined' ? lockScroll(window) : undefined), [active])
}

/** Test only: the number of holds in effect. */
export const scrollLockHolds = (): number => holds
