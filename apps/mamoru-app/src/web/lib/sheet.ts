import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react'

const useIsoLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect

type Seen = { shape: string; nodes: Node[]; scrolled: [Element, number][]; transform: string; opacity: string; pull: string }

/** What a dialog shows and where it is, before it goes. */
function look(d: HTMLDialogElement): Seen {
  const s = getComputedStyle(d)
  const scrolled = [d, ...d.querySelectorAll('*')].filter((e) => e.scrollTop > 0).map((e): [Element, number] => [e, e.scrollTop])
  return { shape: d.className, nodes: [...d.childNodes], scrolled, transform: s.transform, opacity: s.opacity, pull: d.style.getPropertyValue('--pull') || '0' }
}

/**
 * otto/mamoru#634: opens and closes a dialog with `open`. It closes at once, and what was in it is unmounted at once (an approval ends there); its picture leaves after
 * it (sheet.css). The picture is what React took off the page, in an empty copy of the dialog that nobody can touch, read or focus. It
 * is a popover, so it is over the page with its backdrop, as the dialog was. Without popovers there is none: it is gone, as ever.
 */
export function useDialog(ref: RefObject<HTMLDialogElement | null>, open: boolean): void {
  const was = useRef(open)
  const seen = useRef<Seen | null>(null)
  const picture = useRef<HTMLElement | null>(null)
  // Here and not in an effect: by then its content is off the page.
  if (was.current !== open) {
    was.current = open
    seen.current = !open && ref.current?.open ? look(ref.current) : null
  }
  useIsoLayoutEffect(() => {
    const d = ref.current
    if (!d) return
    if (open) {
      const p = picture.current
      if (p) {
        // Opened again before it was gone: it comes back from where the picture is.
        const { transform, opacity } = getComputedStyle(p)
        d.style.setProperty('--start', transform)
        d.style.setProperty('--start-o', opacity)
        p.remove()
        picture.current = null
      }
      // Here, so that a `close` that the browser still has to announce finds it open.
      if (!d.open) d.showModal?.()
      return
    }
    d.style.removeProperty('--start')
    d.style.removeProperty('--start-o')
    if (d.open) d.close()
    const s = seen.current
    seen.current = null
    if (!s || !d.showPopover || !d.parentNode) return
    const p = d.cloneNode(false) as HTMLElement
    for (const a of ['id', 'aria-label', 'aria-labelledby', 'style']) p.removeAttribute(a)
    // A dialog may change its kind as it closes.
    p.className = s.shape
    p.setAttribute('aria-hidden', 'true')
    p.inert = true
    p.popover = 'manual'
    p.style.setProperty('--from', s.transform)
    p.style.setProperty('--from-o', s.opacity)
    p.style.setProperty('--left', s.pull)
    p.append(...s.nodes.filter((n) => !n.parentNode))
    // One that was open inside it is not part of its picture.
    for (const inner of p.querySelectorAll('dialog')) inner.remove()
    // Nothing looks for a thing in it: the next dialog may show the same.
    for (const e of p.querySelectorAll('[data-testid]')) e.removeAttribute('data-testid')
    d.after(p)
    p.showPopover()
    for (const [e, top] of s.scrolled) (e === d ? p : e).scrollTop = top
    picture.current = p
    // Its own and its backdrop's: what turns inside it may never end.
    const own = p.getAnimations({ subtree: true }).filter((m) => m.effect instanceof KeyframeEffect && m.effect.target === p)
    void Promise.allSettled(own.map((m) => m.finished)).then(() => {
      p.remove()
      if (picture.current === p) picture.current = null
    })
  }, [open])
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
      clearTimeout(asked)
      d.style.transition = ''
      d.style.transform = ''
      d.style.removeProperty('--pull')
    }
    const start = (e: TouchEvent) => {
      if (pull?.on) return letGo()
      // A dialog over this one is its own.
      if (!(e.target instanceof Element) || e.target.closest('dialog') !== d) return
      const [t] = e.touches
      if (e.touches.length !== 1 || !t || e.target.closest(HELD) || !matchMedia(FROM_BELOW).matches) return void (pull = null)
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
      letGo()
      d.removeEventListener('touchstart', start)
      d.removeEventListener('touchmove', move)
      d.removeEventListener('touchend', end)
      d.removeEventListener('touchcancel', cancel)
    }
  }, [enabled])
}
