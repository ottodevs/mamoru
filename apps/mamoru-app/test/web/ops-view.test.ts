import { describe, expect, test } from 'bun:test'
import { blockedInView, CONTROLS, VIEW_CONTROLS, type ElementLike } from '../../src/web/lib/ops-view.ts'

// otto/mamoru#485: in an /ops view every control that could act is disabled; only what changes the screen stays.

const ORIGIN = 'https://app.mamoru.lol'

/** A control with a tag, a class and attributes, matched the way the guard's selectors read it. */
function el(tagName: string, attrs: Record<string, string> = {}, parent: ElementLike | null = null): ElementLike {
  const classes = (attrs.class ?? '').split(/\s+/).filter(Boolean)
  const self: ElementLike = {
    tagName: tagName.toUpperCase(),
    getAttribute: (n) => attrs[n] ?? null,
    matches: (selector) =>
      selector.split(',').some((raw) => {
        const s = raw.trim()
        if (s === tagName) return true
        if (s.startsWith('.')) return classes.includes(s.slice(1))
        const attr = /^(\w+)?\[([\w-]+)(?:="([^"]*)")?\]$/.exec(s)
        if (attr) return (!attr[1] || attr[1] === tagName) && attrs[attr[2]!] !== undefined && (attr[3] === undefined || attrs[attr[2]!] === attr[3])
        return false
      }),
    closest: (selector) => (self.matches(selector) ? self : parent ? parent.closest(selector) : null),
  }
  return self
}

describe('read-only view guard', () => {
  test('blocks every action control: buttons, fields, in-app links to a flow, log out', () => {
    for (const c of [
      el('button', { class: 'cta' }),
      el('button', { class: 'act' }),
      el('button', { class: 'tr-btn' }),
      el('button', { class: 'log-out' }),
      el('button', { class: 'something-new' }),
      el('input'),
      el('textarea'),
      el('select'),
      el('div', { role: 'button' }),
      el('button', { class: 'wc-open', 'aria-expanded': 'false' }),
      el('button', { class: 'tr-rep', 'aria-haspopup': 'dialog' }),
      el('button', { class: 'tok-now', 'aria-haspopup': 'listbox' }),
      el('button', { 'aria-haspopup': 'dialog' }),
      el('button', { 'aria-controls': 'x' }),
      el('a', { href: '/add' }),
      el('a', { href: '/feedback' }),
    ]) {
      expect(blockedInView(c, ORIGIN)).toBe(true)
    }
    // What sits inside a blocked button is blocked with it.
    expect(blockedInView(el('span', {}, el('button', { class: 'cta' })), ORIGIN)).toBe(true)
  })

  test('leaves what only changes the screen: tabs, dropdowns, chips, details, close, other sites, plain text', () => {
    for (const c of [
      el('a', { href: '/' }),
      el('a', { href: '/positions' }),
      el('a', { href: `${ORIGIN}/history` }),
      el('a', { href: '/stats' }),
      el('a', { href: 'https://basescan.org/address/0x1' }),
      el('button', { 'aria-expanded': 'false' }),
      el('button', { class: 'row-open', 'aria-haspopup': 'dialog' }),
      el('button', { class: 'chipbtn' }),
      // otto/mamoru#520: a toggle of what is shown (hide amounts, a period, an APR window).
      el('button', { 'aria-pressed': 'false' }),
      el('button', { 'aria-label': 'Close' }),
      el('button', { 'data-ops-view-end': '' }),
      el('summary'),
      el('p'),
    ]) {
      expect(blockedInView(c, ORIGIN)).toBe(false)
    }
  })

  test('selectors stay valid lists', () => {
    expect(CONTROLS.split(',').length).toBeGreaterThan(4)
    expect(VIEW_CONTROLS).toContain('[data-ops-view-end]')
  })
})
