import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react'
import { HELD, onDrag } from './drag.ts'

export const useIsoLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect

type Seen = { shape: string; nodes: Node[]; scrolled: [Element, number][]; transform: string; up: string; opacity: string; pull: string; room: string }

/** What a dialog shows and where it is, before it goes. */
function look(d: HTMLDialogElement): Seen {
  const s = getComputedStyle(d)
  const scrolled = [d, ...d.querySelectorAll('*')].filter((e) => e.scrollTop > 0).map((e): [Element, number] => [e, e.scrollTop])
  return { shape: d.className, nodes: [...d.childNodes], scrolled, transform: s.transform, up: s.translate, opacity: s.opacity, pull: d.style.getPropertyValue('--pull') || '0', room: d.style.getPropertyValue('--room') }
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
  // What is over it goes with it, whatever closed it.
  useEffect(() => {
    const d = ref.current
    if (open) return () => whatIsOver(d)?.()
  }, [open])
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
    p.style.setProperty('--from-up', s.up)
    if (s.room) p.style.setProperty('--room', s.room)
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

/**
 * What is on the screen over a dialog, inside it, and is not a dialog itself (a wallet picker), with how to close it. Until the
 * returned function is called the dialog under it stays where it is: a finger pulls nothing, the keyboard is the picker's, and Escape
 * and Back close the picker. There is one at a time, and nothing comes over it.
 */
let over: { d: HTMLDialogElement; close: () => void } | null = null
export function putOver(d: HTMLDialogElement, close: () => void): () => void {
  const me = { d, close }
  over = me
  return () => {
    if (over === me) over = null
  }
}
/** How to close what is over `d`, or over any dialog. */
export const whatIsOver = (d?: HTMLDialogElement | null) => (over && (d === undefined || over.d === d) ? over.close : undefined)

/** Let go past this part of its height, or this fast (px per ms) after a way that nobody makes by accident, it closes. */
const FAR = 0.3
const FAST = 0.45
const FLICK_PX = 40
/** A phone: the sheet comes from below. The same width as in sheet.css. */
const FROM_BELOW = '(max-width: 760px)'

/** Something between the finger and the sheet is scrolled down: the finger goes on scrolling it. */
function scrolled(from: Element, sheet: Element): boolean {
  for (let el: Element | null = from; el; el = el === sheet ? null : el.parentElement) if (el.scrollTop > 0) return true
  return false
}

/**
 * A sheet that comes from below goes with the finger that pulls it down, from anywhere in it. Let go early, it returns; far or fast,
 * it closes from where it is.
 */
export function useSheetPull(ref: RefObject<HTMLDialogElement | null>, enabled: boolean, onClose: () => void): void {
  const close = useRef(onClose)
  close.current = onClose
  useEffect(() => {
    const d = ref.current
    if (!d || !enabled) return
    let asked: ReturnType<typeof setTimeout> | undefined
    /** The styles of the sheet take it from where the finger left it: home, or out. */
    const letGo = () => {
      clearTimeout(asked)
      d.style.transition = ''
      d.style.transform = ''
      d.style.removeProperty('--pull')
    }
    const off = onDrag(d, {
      axis: 'y',
      // A dialog over this one is its own.
      from: (target) => !whatIsOver(d) && target.closest('dialog') === d && !target.closest(HELD) && matchMedia(FROM_BELOW).matches,
      // Up, or inside something that can still scroll back: not this gesture.
      way: (dy, target) => dy > 0 && !scrolled(target, d),
      take: () => void (d.style.transition = 'none'),
      move: (dy) => {
        const down = Math.max(0, dy)
        d.style.transform = down ? `translateY(${down}px)` : ''
        d.style.setProperty('--pull', String(Math.min(1, down / d.offsetHeight)))
      },
      drop: (dy, v) => {
        if (!(dy > d.offsetHeight * FAR || (v > FAST && dy > FLICK_PX))) return letGo()
        // Down is also how a phone puts its keyboard away: that first, and what was written stays.
        if (d.hasAttribute('data-keyboard')) {
          if (document.activeElement instanceof HTMLElement && d.contains(document.activeElement)) document.activeElement.blur()
          return letGo()
        }
        d.style.transition = ''
        close.current()
        // One that does not close now (it is sending) comes home.
        asked = setTimeout(letGo, 60)
      },
      lose: letGo,
    })
    return () => {
      off()
      letGo()
    }
  }, [enabled])
}

/** Less than this (px) is a browser's bar that comes or goes, not a keyboard. */
const KEYBOARD = 120

/**
 * A phone draws its keyboard over the page and only says what is left to see (`visualViewport`): its height, and how far down the page it
 * is, since the phone may move it to show the field. The sheet, which is at the bottom of the page, goes up to the bottom of that, and is
 * no taller than that.
 */
export function useOverKeyboard(ref: RefObject<HTMLDialogElement | null>, enabled: boolean): void {
  useEffect(() => {
    const d = ref.current
    const view = typeof window === 'undefined' ? null : window.visualViewport
    if (!d || !enabled || !view) return
    const rest = () => {
      d.removeAttribute('data-keyboard')
      d.style.translate = ''
      d.style.removeProperty('--room')
    }
    const place = (e?: Event) => {
      const keyboard = window.innerHeight - view.height
      // Zoomed in, what is out of sight is not under a keyboard.
      if (whatIsOver(d) || !matchMedia(FROM_BELOW).matches || view.scale > 1.01 || keyboard < KEYBOARD) return rest()
      const up = Math.max(0, Math.round(keyboard - view.offsetTop))
      d.setAttribute('data-keyboard', '')
      d.style.translate = up ? `0 ${-up}px` : ''
      d.style.setProperty('--room', `${Math.round(view.height)}px`)
      // Shorter now, it may have left out of its sight what is being written. Only the sheet scrolls: `scrollIntoView` would move the page too.
      // Not when the page moves: that is the finger's.
      const field = document.activeElement
      if (e?.type === 'scroll' || !field || field === d || !d.contains(field)) return
      const [f, s] = [field.getBoundingClientRect(), d.getBoundingClientRect()]
      if (f.bottom > s.bottom - 12) d.scrollTop += f.bottom - s.bottom + 12
      else if (f.top < s.top + 12) d.scrollTop -= s.top + 12 - f.top
    }
    place()
    view.addEventListener('resize', place)
    view.addEventListener('scroll', place)
    return () => {
      view.removeEventListener('resize', place)
      view.removeEventListener('scroll', place)
      rest()
    }
  }, [enabled])
}
