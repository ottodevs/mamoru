/** How far it goes before it is this gesture, and not a tap or a scroll. */
export const SLOP_PX = 6
/** What needs the finger for itself: an approval is held, the seal is dragged, a field has its own. */
export const HELD = '[data-hold], .ink-seal, input, textarea, select'

export type Drag = {
  axis: 'x' | 'y'
  /** Whether a finger that lands here may start one. */
  from: (target: Element, at: Touch) => boolean
  /** Whether it goes a way that is this gesture's (`d` px along the axis, at the first move). */
  way?: (d: number, target: Element) => boolean
  take: () => void
  /** `d` px from where it was taken, so what moves does not jump to the finger. */
  move: (d: number) => void
  /** Lifted there, and how fast it was going (px per ms). */
  drop: (d: number, v: number) => void
  /** Not lifted: another finger came down, or the system took it. */
  lose: () => void
}

type Finger = { x: number; y: number; on: boolean; d: number; last: { at: number; t: number }; v: number }

/**
 * otto/mamoru#634: one finger that drags along one axis, from anywhere in `el`; along the other, the page goes on scrolling. Touch
 * events and not pointer events: only they can keep the browser from taking it for a scroll. Returns what stops it.
 */
export function onDrag(el: HTMLElement, drag: Drag): () => void {
  let finger: Finger | null = null
  const along = (t: Touch) => (drag.axis === 'x' ? t.clientX : t.clientY)
  const lose = () => {
    const on = finger?.on
    finger = null
    if (on) drag.lose()
  }
  const start = (e: TouchEvent) => {
    lose()
    const [t] = e.touches
    if (e.touches.length !== 1 || !t || !(e.target instanceof Element) || !drag.from(e.target, t)) return
    finger = { x: t.clientX, y: t.clientY, on: false, d: 0, last: { at: along(t), t: e.timeStamp }, v: 0 }
  }
  const move = (e: TouchEvent) => {
    const [t] = e.touches
    if (!finger || !t) return
    const [dx, dy] = [t.clientX - finger.x, t.clientY - finger.y]
    const [d, across] = drag.axis === 'x' ? [dx, dy] : [dy, dx]
    if (!finger.on) {
      if (dx === 0 && dy === 0) return
      if (Math.abs(d) <= Math.abs(across) || !e.cancelable || drag.way?.(d, e.target as Element) === false) return void (finger = null)
      e.preventDefault()
      if (Math.abs(d) < SLOP_PX) return
      finger.on = true
      finger.x = t.clientX
      finger.y = t.clientY
      finger.last = { at: along(t), t: e.timeStamp }
      return drag.take()
    }
    e.preventDefault()
    const gap = e.timeStamp - finger.last.t
    if (gap > 0) finger.v = 0.6 * ((along(t) - finger.last.at) / gap) + 0.4 * finger.v
    finger.last = { at: along(t), t: e.timeStamp }
    finger.d = d
    drag.move(d)
  }
  const end = (e: TouchEvent) => {
    const f = finger
    finger = null
    if (!f?.on) return
    // The finger moved something: what is under it now is not pressed.
    e.preventDefault()
    // One that stopped before it was lifted has no speed left.
    drag.drop(f.d, e.timeStamp - f.last.t > 80 ? 0 : f.v)
  }
  el.addEventListener('touchstart', start, { passive: true })
  el.addEventListener('touchmove', move, { passive: false })
  el.addEventListener('touchend', end)
  el.addEventListener('touchcancel', lose)
  return () => {
    lose()
    el.removeEventListener('touchstart', start)
    el.removeEventListener('touchmove', move)
    el.removeEventListener('touchend', end)
    el.removeEventListener('touchcancel', lose)
  }
}
