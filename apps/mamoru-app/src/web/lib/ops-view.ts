// otto/mamoru#485: an /ops operator's read-only view of an account. The owner's screens paint as they are; every
// control that could act is disabled and refused (the API refuses every write too, auth/ops-view.ts). What stays usable
// only changes what is on screen: tabs, dropdowns, period chips, opening and closing a detail.

export const opsViewCopy = {
  banner: 'Read-only view from /ops. Nothing can be signed, sent or changed here.',
  end: 'End view',
  opening: 'Opening the read-only view',
  invalid: 'This view link has expired or was already used. Open the account again from /ops.',
  failed: 'The view did not open. Open the account again from /ops.',
}

/** The part of a DOM element the guard reads, so it can be tested without a DOM. */
export type ElementLike = { tagName: string; closest(selector: string): ElementLike | null; matches(selector: string): boolean; getAttribute(name: string): string | null }

/** Everything a person can press or type into. */
export const CONTROLS = 'button, input, select, textarea, [role="button"], a[href]'

/** Controls that only change what is on screen. Anything else is disabled in a view: an action is never let through by omission. */
export const VIEW_CONTROLS = [
  '[data-ops-view-end]',
  '[aria-expanded]',
  // otto/mamoru#520: a toggle of what is shown (hide amounts, a period, an APR window).
  '[aria-pressed]',
  'summary',
  '.chipbtn',
  '.row-open',
  '.hist-more',
  '.xfer-close',
  '.tr-x',
  '[aria-label="Close"]',
].join(', ')

/** Controls that start an owner's flow, blocked even when they also open a panel (wallet connect, asset picker, report). */
export const ACTION_CONTROLS = ['.cta', '.act', '.tr-btn', '.wc-open', '.tok-now', '.tr-rep', '.log-out', '.ob-btn', '.sign-btn'].join(', ')

/** The app's tabs: a link to one of them only changes the screen. */
const TAB_PATHS = new Set(['/', '/positions', '/history', '/stats'])

/** True when the control under `el` must not work in a view. `origin` is the app's own (location.origin). */
export function blockedInView(el: ElementLike, origin: string): boolean {
  const control = el.closest(CONTROLS)
  if (!control) return false
  if (control.matches(ACTION_CONTROLS)) return true
  if (control.matches(VIEW_CONTROLS)) return false
  if (control.tagName.toUpperCase() === 'A') {
    let url: URL
    try {
      url = new URL(control.getAttribute('href') ?? '', origin)
    } catch {
      return true
    }
    // Another site (an explorer, the landing) reads; within the app, only the tabs.
    if (url.origin !== origin) return false
    return !TAB_PATHS.has(url.pathname)
  }
  return true
}

/**
 * Disables every blocked control under `root` now and as the screen changes, and refuses any press or submit that gets
 * through anyway. Returns the function that undoes it. otto/mamoru#520: `within` keeps it to one part of the page (the
 * visitor's example account), and controls inside `allow` stay usable there (the visitor's own ways out).
 */
export function guardView(root: Document, opts: { within?: HTMLElement; allow?: string } = {}): () => void {
  const origin = root.location?.origin ?? ''
  const scope: ParentNode = opts.within ?? root
  const blocked = (el: HTMLElement) => (!opts.within || opts.within.contains(el)) && !(opts.allow && el.closest(opts.allow)) && blockedInView(el, origin)
  const disable = () => {
    for (const el of Array.from(scope.querySelectorAll<HTMLElement>(CONTROLS))) {
      if (!blocked(el)) continue
      if ('disabled' in el && !(el as HTMLButtonElement).disabled) (el as HTMLButtonElement).disabled = true
      if (el.getAttribute('aria-disabled') !== 'true') el.setAttribute('aria-disabled', 'true')
      if (el.tagName === 'A' && el.getAttribute('tabindex') !== '-1') el.setAttribute('tabindex', '-1')
    }
  }
  const refuse = (e: Event) => {
    const t = e.target as HTMLElement | null
    if (t && typeof t.closest === 'function' && blocked(t)) {
      e.preventDefault()
      e.stopPropagation()
    }
  }
  const observer = new MutationObserver(disable)
  observer.observe(opts.within ?? root.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['disabled', 'href'] })
  disable()
  const events = ['click', 'submit', 'keydown', 'beforeinput', 'pointerdown'] as const
  for (const e of events) root.addEventListener(e, refuse, true)
  const marked = opts.within ?? root.documentElement
  marked.dataset.readOnly = 'true'
  return () => {
    observer.disconnect()
    for (const e of events) root.removeEventListener(e, refuse, true)
    delete marked.dataset.readOnly
  }
}
