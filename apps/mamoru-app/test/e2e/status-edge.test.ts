import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'

// otto/mamoru#631: the strip behind the clock must be the page's own ground. Every place that names that colour agrees.
const app = new URL('../../', import.meta.url)
const read = (p: string) => readFileSync(new URL(p, app), 'utf8')
const GROUND = '#f2eee5'

test('theme-color, manifest colours and the page ground are one colour', () => {
  const html = read('index.html')
  const theme = /<meta name="theme-color" content="(#[0-9a-fA-F]{6})"/.exec(html)?.[1]
  const manifest = JSON.parse(read('public/manifest.webmanifest')) as { theme_color: string; background_color: string }
  const css = read('src/web/styles.css')
  const ground = /--color-ground:\s*(#[0-9a-fA-F]{6})/.exec(css)?.[1]
  expect(ground?.toLowerCase()).toBe(GROUND)
  expect(theme?.toLowerCase()).toBe(GROUND)
  expect(manifest.theme_color.toLowerCase()).toBe(GROUND)
  expect(manifest.background_color.toLowerCase()).toBe(GROUND)
  expect(/html,\s*body\s*\{[^}]*background-color:\s*var\(--color-ground\)/.test(css)).toBe(true)
})

test('the standalone status bar keeps its dark text; the strip colour comes from the ground colours above', () => {
  const html = read('index.html')
  expect(html).toContain('viewport-fit=cover')
  // black-translucent would write the clock and icons in white over the light page.
  expect(html).toContain('name="apple-mobile-web-app-status-bar-style" content="default"')
})

test('on a phone the BETA stamp is a closed tag in the header row, beside the mark; from 760px the ribbon stays', () => {
  const css = read('src/web/styles.css')
  const tag = /@media \(max-width: 759px\) \{[^}]*\.beta-mark > \[aria-hidden\] \{ display: none; \}\s*\.beta-tag \{[^}]*\}/.exec(css)?.[0] ?? ''
  expect(tag).toContain('border: 1px solid var(--color-ink)')
  expect(tag).toContain('pointer-events: none')
  expect(tag).not.toContain('position: fixed')
  expect(css).toMatch(/\.brand-wrap \{[^}]*gap: 10px/)
  expect(css).toContain('.beta-tag { display: none; }')
  expect(css).toContain('@media (min-width: 1200px) {\n  .beta-mark { --d: 36px; }')
  // The tag sits beside the logo's link, not inside it.
  const ui = read('src/web/components/ui.tsx')
  expect(ui).toMatch(/<span className="brand-wrap">\s*\{link\}/)
})

test('full-screen stages paint the same ground', () => {
  const css = read('src/web/strategies.css')
  const sg = /\.sg\s*\{[^}]*\}/.exec(css)?.[0] ?? ''
  expect(sg).toContain('background-color: var(--color-ground)')
})
