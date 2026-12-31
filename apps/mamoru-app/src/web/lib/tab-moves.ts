import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react'
import type { Tab } from '../components/tabs.tsx'
import { vibrate } from '../vendor/haptick/engine.ts'
import { HELD, onDrag, SLOP_PX } from './drag.ts'

const useIsoLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect

/** Where the tabs are at the bottom. The same width as in tabs.css. */
const PHONE = '(max-width: 759px)'
/** The phone's own swipe back starts at the edge of the screen. */
const EDGE_PX = 24
/** Let go past this part of the width, or this fast (px per ms), it changes the tab. The mark is half way there then. */
const FAR = 0.3
const FAST = 0.45
/** What goes with a finger to the side already, or lies over the page. */
const NOT_HERE = `dialog, [role="dialog"], [role="menu"], .top-nav, .tr-chart, .cx-plot, ${HELD}`
/** How far from its place a tab comes in: after a tap, and after a swipe. */
const NEAR_PX = 14
const SWIPED_PX = 36

const still = () => matchMedia('(prefers-reduced-motion: reduce)').matches

/** What changes with the tab: its title, and all that is under the header but the footer. */
const partsOf = (page: Element) => [...page.querySelectorAll<HTMLElement>(':scope > .tab-head > .tab-title, :scope > .tab-head ~ :not(.foot, dialog, [popover])')]

/** Runs `fn` once what has just changed is on the screen, and returns what calls it off. */
export function afterPaint(fn: () => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined
  const frame = requestAnimationFrame(() => (timer = setTimeout(fn)))
  return () => {
    cancelAnimationFrame(frame)
    clearTimeout(timer)
  }
}

/** Puts the mark of a bar under its tab, or `part` of the way to another one. */
export function placeMark(nav: HTMLElement, to?: Tab, part = 0): void {
  const mark = nav.querySelector<HTMLElement>(':scope > .tab-mark')
  const a = nav.querySelector<HTMLElement>(':scope > [aria-current="page"]')
  const b = (to && nav.querySelector<HTMLElement>(`:scope > [data-tab="${to}"]`)) || a
  if (!mark || !a?.offsetWidth || !b) return
  // Not offsetLeft: a tab is not a whole number of px wide.
  const [n, from, till] = [nav, a, b].map((e) => e.getBoundingClientRect()) as [DOMRect, DOMRect, DOMRect]
  const x = from.x + (till.x - from.x) * part - n.x - nav.clientLeft
  mark.style.transform = `translateX(${x}px) scaleX(${(from.width + (till.width - from.width) * part) / 100})`
}

/**
 * otto/mamoru#634: a tab comes in from the side it is on. On a phone a finger that goes to the side takes the page with it, and the
 * mark towards the next tab; let go early, both return. `header` is in the page, `bar` is the bar at the bottom, `go` opens a tab.
 */
export function useTabMoves(header: RefObject<HTMLElement | null> | undefined, bar: RefObject<HTMLElement | null>, tabs: Tab[], here: Tab | null, off: boolean, go: (tab: Tab) => void): void {
  const open = useRef(go)
  open.current = go
  const was = useRef(here)
  const swiped = useRef(false)
  const all = tabs.join()

  useIsoLayoutEffect(() => {
    const page = header?.current?.closest('main')
    if (!page || !here || off) return
    const nextOf = (d: number) => tabs[tabs.indexOf(here) - Math.sign(d)]
    const mark = () => bar.current?.querySelector<HTMLElement>(':scope > .tab-mark')
    let parts: HTMLElement[] = []
    let later: ReturnType<typeof setTimeout> | undefined
    const style = (transition: string, transform = '', opacity = '') => {
      for (const el of parts) Object.assign(el.style, { transition, transform, opacity })
    }
    const home = () => {
      clearTimeout(later)
      style(still() ? '' : 'transform 260ms var(--e-out), opacity 260ms var(--e-out)')
      later = setTimeout(style, 280, '')
      mark()?.style.removeProperty('transition')
      if (bar.current) placeMark(bar.current)
    }
    const stop = onDrag(page, {
      axis: 'x',
      from: (target, at) => matchMedia(PHONE).matches && at.clientX > EDGE_PX && at.clientX < innerWidth - EDGE_PX && (visualViewport?.scale ?? 1) <= 1 && !target.closest(NOT_HERE),
      take: () => {
        clearTimeout(later)
        parts = still() ? [] : partsOf(page)
        style('none')
        mark()?.style.setProperty('transition', 'none')
      },
      move: (d) => {
        const next = nextOf(d)
        const part = next ? Math.min(1, Math.abs(d) / (page.clientWidth * FAR * 2)) : 0
        // Past the last tab there is nothing: it hardly gives.
        style('none', `translateX(${d * (next ? 0.4 : 0.12)}px)`, String(1 - 0.6 * part))
        if (bar.current) placeMark(bar.current, next, part)
      },
      drop: (d, v) => {
        const next = nextOf(d)
        // A finger that was going back when it was lifted did not want the other tab.
        const goes = v * d < 0 && Math.abs(v) > FAST ? false : Math.abs(d) > page.clientWidth * FAR || (Math.abs(v) > FAST && Math.abs(d) > SLOP_PX)
        if (!next || !goes) return home()
        swiped.current = true
        // It goes on by itself at once, whatever the other tab takes to be there.
        style(still() ? '' : 'transform 160ms var(--e-out), opacity 160ms var(--e-out)', `translateX(${d * 0.4 + Math.sign(d) * 24}px)`, '0')
        mark()?.style.removeProperty('transition')
        vibrate('light')
        open.current(next)
        // The page did not change after all.
        later = setTimeout(home, 1000)
      },
      lose: home,
    })
    return () => {
      stop()
      clearTimeout(later)
      style('')
    }
  }, [all, here, off])

  useIsoLayoutEffect(() => {
    const [from, far] = [was.current, swiped.current ? SWIPED_PX : NEAR_PX]
    was.current = here
    swiped.current = false
    const page = header?.current?.closest('main')
    if (!page || !from || !here || from === here || still()) return
    const x = Math.sign(tabs.indexOf(here) - tabs.indexOf(from)) * far
    for (const el of partsOf(page)) el.animate([{ opacity: 0, translate: `${x}px 0` }, { opacity: 1, translate: '0 0' }], { duration: 220, easing: 'cubic-bezier(0.23, 1, 0.32, 1)' })
  }, [here])
}
