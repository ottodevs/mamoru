// otto/mamoru#634: every tap on a button can be felt. On Android the page asks for a short vibration. On an iPhone only a real
// touch on a native switch is felt, so an invisible one lies over each button (vendor/haptick): the touch lands on it, and its
// click goes up to the button. A hold has none there: nothing but a touch on a switch is felt, and that finger is the approval's.
import { hapticEngine, vibrate } from '../vendor/haptick/engine.ts'
import { attachTap } from '../vendor/haptick/tap.ts'
import './haptics.css'

/** What answers to a tap. */
const TAPS = 'button, [role="radio"], .tab-bar a, .main-tabs a'
/**
 * Not over the hold to approve: a switch would take the finger there, and the approval reads that finger. Not in a view that is
 * only read (ops-view.ts): it turns every input off, and one that is off over a button takes its taps.
 * Not over the seal of a sheet: it is dragged.
 */
const NOT_A_TAP = '.ink-seal, [data-hold], [data-hold] *, [data-read-only], [data-read-only] *'
const OFF = ':disabled, [aria-disabled="true"], [aria-busy="true"]'

/**
 * Whether a switch may lie over it. Its click is not the button's own: a link would not be followed, a form would not be sent and a
 * popover would not open, so those keep the finger. So does what holds another button, which the switch would cover.
 */
const takesSwitch = (el: HTMLElement): boolean =>
  !el.matches(NOT_A_TAP) && !el.closest('a[href], label, [popovertarget], [commandfor]') && !(el instanceof HTMLButtonElement && el.form && el.type !== 'button') && !el.querySelector(TAPS)

/** The element a switch goes in: a notice or a row that is all button takes it in the part that covers it. */
const hostOf = (button: HTMLElement): HTMLElement => button.querySelector<HTMLElement>(':scope > :is(.k-hit, .row-hit)') ?? button

const stop = (e: Event) => e.stopPropagation()

/** Puts a switch over `host`, and returns what takes it off. */
function lay(host: HTMLElement, still: boolean): () => void {
  const box = document.createElement('span')
  box.dataset.tick = ''
  box.setAttribute('aria-hidden', 'true')
  // The switch is over what is in the button, and under whatever lies over the button.
  const { isolation, position } = host.style
  host.style.isolation = 'isolate'
  if (still) host.style.position = 'relative'
  host.append(box)
  const off = attachTap(box)
  // No form counts it among its fields, and nobody hears that it changed: only its click goes up.
  box.firstElementChild?.setAttribute('form', '')
  box.addEventListener('input', stop)
  box.addEventListener('change', stop)
  return () => {
    off()
    box.remove()
    host.style.isolation = isolation
    if (still) host.style.position = position
  }
}

/**
 * Starts it for the whole page, and returns what stops it. Buttons come and go with every screen, so the page is watched. Where
 * nothing can be felt (a desktop) it does nothing at all.
 */
export function startHaptics(root: HTMLElement = document.body): () => void {
  const engine = hapticEngine()
  if (engine === 'none') return () => undefined
  if (engine === 'vibrate') {
    const click = (e: MouseEvent) => {
      const b = e.target instanceof Element ? e.target.closest<HTMLElement>(TAPS) : null
      // `detail` 0: a keyboard or a screen reader, not a finger.
      if (e.detail !== 0 && b && !b.matches(NOT_A_TAP) && !b.matches(OFF)) vibrate('light')
    }
    root.addEventListener('click', click, true)
    // The hold is full: let go. And the approval went through. Read from the page, so what it says never waits for this.
    const moments = new MutationObserver((all) => {
      for (const { target } of all) {
        if (!(target instanceof HTMLElement) || target.closest('[data-read-only]')) continue
        if (target.dataset.hold === 'full') vibrate('medium')
        else if (target.dataset.scene === 'done') vibrate('success')
      }
    })
    moments.observe(root, { subtree: true, attributes: true, attributeFilter: ['data-hold', 'data-scene'] })
    return () => {
      root.removeEventListener('click', click, true)
      moments.disconnect()
    }
  }

  const on = new Map<HTMLElement, () => void>()
  const sweep = () => {
    const due = new Set<HTMLElement>()
    for (const el of root.querySelectorAll<HTMLElement>(TAPS)) if (takesSwitch(el)) due.add(hostOf(el))
    // React writes over what is in a button when its words change: then the switch is gone and another one goes in.
    for (const [host, off] of on)
      if (!due.has(host) || !host.querySelector(':scope > [data-tick]')) {
        off()
        on.delete(host)
      }
    // All the reading first, then all the writing: the page is laid out once.
    const fresh = [...due].filter((host) => !on.has(host)).map((host) => [host, getComputedStyle(host).position === 'static'] as const)
    for (const [host, still] of fresh) on.set(host, lay(host, still))
  }
  // Once for each frame, whatever changed in it.
  let frame = 0
  const watch = new MutationObserver(() => {
    frame ||= requestAnimationFrame(() => {
      frame = 0
      sweep()
    })
  })
  sweep()
  // From the top of the page: a view becomes read-only there. The attributes are those `takesSwitch` reads.
  watch.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['class', 'id', 'data-hold', 'data-read-only', 'type', 'form', 'role', 'href', 'popovertarget', 'commandfor'],
  })
  return () => {
    watch.disconnect()
    cancelAnimationFrame(frame)
    on.forEach((off) => off())
    on.clear()
  }
}
