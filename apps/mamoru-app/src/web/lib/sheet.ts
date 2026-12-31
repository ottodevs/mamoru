import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'

const useIsoLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect

/**
 * otto/mamoru#634: a dialog closes at once for the app (focus, scroll, the page under it takes taps), and its picture leaves after it
 * (sheet.css). What it showed stays as it was until then and takes nothing (`inert`). It leaves as a popover: that alone keeps it over
 * the page, with its backdrop, once it is closed. Safari has no exit from `display: none`.
 */
export function useLeaving(ref: RefObject<HTMLDialogElement | null>, open: boolean, content: ReactNode): ReactNode {
  const shown = useRef<ReactNode>(null)
  const [gone, setGone] = useState(!open)
  if (open) shown.current = content
  if (open && gone) setGone(false)
  useIsoLayoutEffect(() => {
    const d = ref.current
    if (!d) return
    d.inert = !open
    if (open) {
      if (!d.popover) return
      // Opened again before it was gone: it turns back from where it is.
      stay(d)
      d.showModal()
      return
    }
    const leaves = !gone && !!d.showPopover && d.isConnected
    // Before it closes: closing gives the focus back, and the browser would see it gone there and then.
    if (leaves) d.popover = 'manual'
    if (d.open) d.close()
    let here = true
    const end = () => {
      if (!here) return
      stay(d)
      shown.current = null
      setGone(true)
    }
    if (!leaves) return end()
    d.style.setProperty('--left', d.style.getPropertyValue('--pull') || '0')
    d.showPopover()
    // Pulled: from under the finger.
    d.style.transform = ''
    d.style.removeProperty('--pull')
    const moves = d.getAnimations()
    if (moves.length === 0) end()
    else void Promise.allSettled(moves.map((m) => m.finished)).then(end)
    return () => void (here = false)
  }, [open])
  return open ? content : gone ? null : shown.current
}

function stay(d: HTMLDialogElement): void {
  if (!d.popover) return
  if (d.matches(':popover-open')) d.hidePopover()
  d.removeAttribute('popover')
}

/** From here a finger pulls the sheet and does not scroll what is in it. */
const SLOP_PX = 6
/** Let go past this part of its height, or this fast (px per ms), it closes. */
const FAR = 0.3
const FAST = 0.45
/** A phone: the sheet comes from below. The same width as in sheet.css. */
const FROM_BELOW = '(max-width: 760px)'
/** What needs the finger for itself: an approval is held, the seal is dragged, a field has its own. */
const HELD = '[data-hold], .ink-seal, input, textarea, select'

type Pull = { x: number; y: number; on: boolean; dy: number; last: { y: number; t: number }; v: number }

/** Something between the finger and the sheet is scrolled down: the finger goes on scrolling it. */
function scrolled(from: Element, sheet: Element): boolean {
  for (let el: Element | null = from; el; el = el === sheet ? null : el.parentElement) if (el.scrollTop > 0) return true
  return false
}

/**
 * A sheet that comes from below goes with the finger that pulls it down, from anywhere in it. Let go early, it returns; far or fast,
 * it closes from where it is. Touch events and not pointer events: only they can keep the browser from taking it for a scroll.
 */
export function useSheetPull(ref: RefObject<HTMLDialogElement | null>, enabled: boolean, onClose: () => void): void {
  const close = useRef(onClose)
  close.current = onClose
  useEffect(() => {
    const d = ref.current
    if (!d || !enabled) return
    let pull: Pull | null = null
    let asked: ReturnType<typeof setTimeout> | undefined
    const place = (dy: number) => {
      d.style.transform = dy ? `translateY(${dy}px)` : ''
      d.style.setProperty('--pull', String(Math.min(1, dy / d.offsetHeight)))
    }
    /** The styles of the sheet take it from where the finger left it: home, or out. */
    const letGo = () => {
      pull = null
      d.style.transition = ''
      d.style.transform = ''
      d.style.removeProperty('--pull')
    }
    const start = (e: TouchEvent) => {
      if (pull?.on) return letGo()
      const [t] = e.touches
      if (e.touches.length !== 1 || !t || !(e.target instanceof Element) || e.target.closest(HELD) || !matchMedia(FROM_BELOW).matches) return void (pull = null)
      pull = { x: t.clientX, y: t.clientY, on: false, dy: 0, last: { y: t.clientY, t: e.timeStamp }, v: 0 }
    }
    const move = (e: TouchEvent) => {
      const [t] = e.touches
      if (!pull || !t) return
      const [dx, dy] = [t.clientX - pull.x, t.clientY - pull.y]
      if (!pull.on) {
        if (dx === 0 && dy === 0) return
        // Up, sideways, or inside something that can still scroll back: not this gesture.
        if (dy <= Math.abs(dx) || !e.cancelable || scrolled(e.target as Element, d)) return void (pull = null)
        e.preventDefault()
        if (dy < SLOP_PX) return
        pull.on = true
        // From where it was taken, so the sheet does not jump to the finger.
        pull.y = t.clientY
        pull.last = { y: t.clientY, t: e.timeStamp }
        d.style.transition = 'none'
        return
      }
      e.preventDefault()
      const gap = e.timeStamp - pull.last.t
      if (gap > 0) pull.v = 0.6 * ((t.clientY - pull.last.y) / gap) + 0.4 * pull.v
      pull.last = { y: t.clientY, t: e.timeStamp }
      pull.dy = Math.max(0, dy)
      place(pull.dy)
    }
    const end = (e: TouchEvent) => {
      const p = pull
      if (!p) return
      if (!p.on) return void (pull = null)
      // The finger moved the sheet: what is under it now is not pressed.
      e.preventDefault()
      // One that stopped before it was lifted has no speed left.
      const v = e.timeStamp - p.last.t > 80 ? 0 : p.v
      if (!(p.dy > d.offsetHeight * FAR || (v > FAST && p.dy > SLOP_PX))) return letGo()
      d.style.transition = ''
      close.current()
      // One that does not close now (it is sending) comes home.
      asked = setTimeout(letGo, 60)
    }
    const cancel = () => (pull?.on ? letGo() : void (pull = null))
    d.addEventListener('touchstart', start, { passive: true })
    d.addEventListener('touchmove', move, { passive: false })
    d.addEventListener('touchend', end)
    d.addEventListener('touchcancel', cancel)
    return () => {
      clearTimeout(asked)
      letGo()
      d.removeEventListener('touchstart', start)
      d.removeEventListener('touchmove', move)
      d.removeEventListener('touchend', end)
      d.removeEventListener('touchcancel', cancel)
    }
  }, [enabled])
}
