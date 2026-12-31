import { useRouter, type RegisteredRouter } from '@tanstack/react-router'
import { useEffect, useRef, type PointerEvent } from 'react'
import { whatIsOver } from './sheet.ts'

/**
 * otto/mamoru#634: while something covers the page, the browser's way back (its button, or a swipe from the edge of the
 * screen in the installed app) takes one step back in it, and the page under it stays. Of several, the one that came
 * last answers; of a dialog and a step in it that came together, the step (a parent renders first).
 */
type Cover = { order: number }
const covers = new Set<Cover>()
let orders = 0
export function useBrowserBack(onBack: () => void, covering = true): void {
  const router = useRouter({ warn: false }) as RegisteredRouter | undefined
  const back = useRef(onBack)
  back.current = onBack
  const order = useRef(0)
  if (!covering) order.current = 0
  else order.current ||= ++orders
  useEffect(() => {
    if (!covering || !router) return
    const me = { order: order.current }
    covers.add(me)
    const off = router.history.block({
      enableBeforeUnload: false,
      blockerFn: ({ action }) => {
        if (action !== 'BACK') return false
        const top = whatIsOver()
        if (!top && [...covers].some((c) => c.order > me.order)) return false
        ;(top ?? back.current)()
        return true
      },
    })
    return () => {
      covers.delete(me)
      off()
    }
  }, [router, covering])
}

/** From here a finger is going sideways and not down the page. */
const LOCK_PX = 10
/** Let go past this part of the width, or this fast (px per ms), it goes back. */
const FAR = 0.35
const FAST = 0.4
type Swipe = { el: HTMLElement; id: number; x: number; y: number; on: boolean; dx: number; last: { x: number; t: number }; v: number }

/** What was under the finger and does not take a swipe: an approval is held there. */
const HELD = '[data-hold]'

/**
 * A swipe to the right on a step goes back to the one before. The step goes with the finger; let go early, it returns.
 * The element needs `touch-action: pan-y`, so the browser keeps the scroll and leaves the rest.
 */
export function useSwipeBack(enabled: boolean, onBack: () => void) {
  const swipe = useRef<Swipe | null>(null)
  const settling = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(settling.current), [])
  const settle = (el: HTMLElement) => {
    swipe.current = null
    el.style.transition = matchMedia('(prefers-reduced-motion: reduce)').matches ? 'none' : 'transform 260ms var(--e-out)'
    el.style.transform = ''
    // Only for the way home: the step has a transition of its own for when it leaves.
    clearTimeout(settling.current)
    settling.current = setTimeout(() => (swipe.current?.on ? undefined : (el.style.transition = '')), 300)
  }
  // Turned off under a finger: the step goes home by itself.
  useEffect(() => {
    if (!enabled && swipe.current?.on) settle(swipe.current.el)
    if (!enabled) swipe.current = null
  }, [enabled])
  if (!enabled) return {}
  return {
    onPointerDown: (e: PointerEvent<HTMLElement>) => {
      if (e.pointerType !== 'touch' || !e.isPrimary || (e.target as Element).closest(HELD)) return
      swipe.current = { el: e.currentTarget, id: e.pointerId, x: e.clientX, y: e.clientY, on: false, dx: 0, last: { x: e.clientX, t: e.timeStamp }, v: 0 }
    },
    onPointerMove: (e: PointerEvent<HTMLElement>) => {
      const s = swipe.current
      if (s?.id !== e.pointerId) return
      const [dx, dy] = [e.clientX - s.x, e.clientY - s.y]
      if (!s.on) {
        if (Math.hypot(dx, dy) < LOCK_PX) return
        // Down the page, or to the left: not this gesture.
        if (dx < Math.abs(dy) * 1.2) return void (swipe.current = null)
        s.on = true
        // From where it was taken for a swipe, so the step does not jump to the finger.
        s.x = e.clientX
        e.currentTarget.style.transition = 'none'
        return
      }
      const gap = e.timeStamp - s.last.t
      if (gap > 0) s.v = 0.6 * ((e.clientX - s.last.x) / gap) + 0.4 * s.v
      s.last = { x: e.clientX, t: e.timeStamp }
      s.dx = Math.max(0, dx)
      e.currentTarget.style.transform = `translateX(${s.dx}px)`
    },
    onPointerUp: (e: PointerEvent<HTMLElement>) => {
      const s = swipe.current
      if (s?.id !== e.pointerId) return
      if (!s.on) return void (swipe.current = null)
      const el = e.currentTarget
      // A finger that stopped before it was lifted has no speed left.
      const v = e.timeStamp - s.last.t > 80 ? 0 : s.v
      if (!(s.dx > el.clientWidth * FAR || (v > FAST && s.dx > LOCK_PX))) return settle(el)
      swipe.current = null
      // It leaves from where the finger left it.
      el.style.transition = ''
      onBack()
    },
    onPointerCancel: (e: PointerEvent<HTMLElement>) => {
      if (swipe.current?.id !== e.pointerId) return
      if (swipe.current.on) settle(e.currentTarget)
      swipe.current = null
    },
  }
}
