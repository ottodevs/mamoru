import { HAPTIC_SWITCH_SELECTOR } from '../vendor/haptick/switch.ts'

/** How far it goes before it is this gesture, and not a tap or a scroll. */
export const SLOP_PX = 6
/**
 * What needs the finger for itself: an approval is held, the seal is dragged, a field has its own. The invisible switch over a button
 * (haptics.ts) is no field: on an iPhone the finger lands on one almost anywhere.
 */
export const HELD = `[data-hold], .ink-seal, input:not(${HAPTIC_SWITCH_SELECTOR}), textarea, select`

export type Drag = {
  axis: 'x' | 'y'
  /** Whether a finger that lands here may start one. */
  from: (target: Element, at: Touch) => boolean
  /** Whether it goes a way that is this gesture's (`d` px along the axis). */
  way?: (d: number, target: Element) => boolean
  /** `d`: the way it was going. */
  take: (d: number) => void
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
  // Its touches go on arriving where it landed. If that is off the page by then, `el` hears nothing more of them.
  const lifted = ({ currentTarget: at }: Event) => {
    at?.removeEventListener('touchend', lifted)
    at?.removeEventListener('touchcancel', lifted)
    if (!el.contains(at as Node)) lose()
  }
  const start = (e: TouchEvent) => {
    lose()
    const [t] = e.touches
    if (e.touches.length !== 1 || !t || !(e.target instanceof Element) || !drag.from(e.target, t)) return
    finger = { x: t.clientX, y: t.clientY, on: false, d: 0, last: { at: along(t), t: e.timeStamp }, v: 0 }
    e.target.addEventListener('touchend', lifted)
    e.target.addEventListener('touchcancel', lifted)
  }
  const move = (e: TouchEvent) => {
    const [t] = e.touches
    if (!finger || !t) return
    const [dx, dy] = [t.clientX - finger.x, t.clientY - finger.y]
    const [d, across] = drag.axis === 'x' ? [dx, dy] : [dy, dx]
    if (!finger.on) {
      const far = Math.hypot(dx, dy) >= SLOP_PX
      const mine = Math.abs(d) > Math.abs(across) && drag.way?.(d, e.target as Element) !== false
      if (far && (!mine || !e.cancelable)) return void (finger = null)
      // Down, the browser would start a scroll of its own with the first px. To the side it has nothing to do, so it is left alone until
      // it is clear: a first px to the side of a finger that goes down must not hold the page.
      if (mine && (far || drag.axis === 'y')) e.preventDefault()
      if (!far) return
      finger.on = true
      finger.x = t.clientX
      finger.y = t.clientY
      finger.last = { at: along(t), t: e.timeStamp }
      return drag.take(d)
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
