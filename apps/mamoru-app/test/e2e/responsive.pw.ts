import { expect, test, type Page } from '@playwright/test'

// otto/mamoru#591: the app fits every width. At each width below, on the main screens, nothing makes the page wider than
// the window, no text runs past the window's edge or is cut by a box that hides its overflow, and the text of every
// framed button sits in its middle. Runs against the fixture dev server:
// `VITE_FIXTURES=1 VITE_FIXTURE_GATE=live vite --port <p>`, then
// `MAMORU_FIXTURE_SERVER=1 MAMORU_BASE_URL=http://localhost:<p> bun run e2e responsive --project desktop`.
test.skip(process.env.MAMORU_FIXTURE_SERVER !== '1', 'needs the fixture dev server (see the comment at the top)')

// Ot's widths, plus each side of the app's breakpoints (640 the floating cards, 759/760 phone to desktop).
const WIDTHS = [320, 360, 390, 430, 600, 640, 759, 760, 768, 900, 1024, 1180, 1280, 1440, 1920]
const OWNER = 'braismoney=v23&settings&history=v2'

type Screen = { name: string; url: string; open?: (page: Page) => Promise<void> }
const SCREENS: Screen[] = [
  { name: 'home with the security notice', url: `/?${OWNER}&security=l0` },
  { name: 'settings', url: `/?${OWNER}&security=l0`, open: (p) => opens(p, 'settings-button', 'settings-card') },
  { name: 'security panel', url: `/?${OWNER}&security=l0`, open: (p) => opens(p, 'security-review', 'security-panel') },
  { name: 'security panel, recovery waiting', url: `/?${OWNER}&security=waiting`, open: (p) => opens(p, 'security-review', 'security-panel') },
  { name: 'positions', url: `/positions?${OWNER}` },
  { name: 'history', url: `/history?${OWNER}` },
  { name: 'stats', url: `/stats?${OWNER}` },
  { name: 'onboarding', url: '/?fresh' },
  { name: 'example account', url: '/?visitor&fresh', open: (p) => opens(p, 'visitor-example', 'example-intro') },
]

/** Clicks `button` and waits until `shows` is on screen and every one-off animation (a dialog's rise) has ended, so the
 * check measures the opened surface at rest, never the page under it or a frame of its entrance. */
async function opens(page: Page, button: string, shows: string): Promise<void> {
  await page.getByTestId(button).first().click()
  const surface = page.getByTestId(shows).first()
  await expect(surface).toBeVisible()
  // The surface's own entrance, or that of the dialog that holds it (the rise, the phone sheet).
  await surface.evaluate((el) => Promise.all((el.closest('dialog') ?? el).getAnimations({ subtree: true }).filter((a) => a.effect?.getTiming().iterations !== Infinity).map((a) => a.finished)))
}

/** What does not fit, as readable lines; empty when the screen fits. Runs in the page. */
function misfits(): string[] {
  const W = window.innerWidth
  const out: string[] = []
  const name = (el: Element) => `${el.tagName.toLowerCase()}.${[...el.classList].slice(0, 2).join('.')} "${(el.textContent ?? '').trim().slice(0, 30)}"`
  const shown = (el: Element) => {
    const r = el.getBoundingClientRect()
    const cs = getComputedStyle(el)
    return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden'
  }
  const scrollsSideways = (el: Element) => {
    for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) {
      const o = getComputedStyle(a).overflowX
      if (o === 'auto' || o === 'scroll') return true
    }
    return false
  }
  // html and body clip sideways (styles.css), so a page wider than the window shows as content past its edge.
  if (document.documentElement.scrollWidth > W) out.push(`page is ${document.documentElement.scrollWidth}px wide`)
  for (const el of document.querySelectorAll('body *')) {
    if (el.closest('[aria-hidden="true"], svg, .sr-only, [inert]') || !shown(el)) continue
    const ownText = [...el.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && (n.textContent ?? '').trim())
    if (!ownText) continue
    const r = el.getBoundingClientRect()
    const cs = getComputedStyle(el)
    if ((r.right > W + 1 || r.left < -1) && !scrollsSideways(el)) out.push(`${name(el)} runs past the window (${Math.round(r.left)}..${Math.round(r.right)})`)
    if ((cs.overflowX === 'hidden' || cs.overflowX === 'clip' || cs.textOverflow === 'ellipsis') && el.scrollWidth > el.clientWidth + 1) out.push(`${name(el)} is cut (${el.scrollWidth} > ${el.clientWidth})`)
  }
  for (const b of document.querySelectorAll('button, a.act, a.chipbtn')) {
    if (b.closest('[inert]') || !shown(b)) continue
    const cs = getComputedStyle(b)
    const framed = (cs.borderStyle !== 'none' && parseFloat(cs.borderWidth) > 0) || !['rgba(0, 0, 0, 0)', 'transparent'].includes(cs.backgroundColor)
    if (!framed) continue
    // A button padded unevenly on purpose (the vs. idle pill and its chevron) is not meant to centre its text.
    if (cs.paddingLeft !== cs.paddingRight) continue
    const range = document.createRange()
    range.selectNodeContents(b)
    const rects = [...range.getClientRects()].filter((x) => x.width > 0)
    if (!rects.length) continue
    const left = Math.min(...rects.map((x) => x.left))
    const right = Math.max(...rects.map((x) => x.right))
    const top = Math.min(...rects.map((x) => x.top))
    const bottom = Math.max(...rects.map((x) => x.bottom))
    const r = b.getBoundingClientRect()
    if (right > r.right + 1 || left < r.left - 1) out.push(`${name(b)}: text wider than the button`)
    else if (r.width - (right - left) > 10 && Math.abs((left + right) / 2 - (r.left + r.right) / 2) > 3) out.push(`${name(b)}: text not centred across`)
    if (Math.abs((top + bottom) / 2 - (r.top + r.bottom) / 2) > 4) out.push(`${name(b)}: text not centred down`)
  }
  return out
}

for (const screen of SCREENS) {
  test(`${screen.name} fits every width`, async ({ browser }) => {
    test.setTimeout(WIDTHS.length * 20_000)
    const found: string[] = []
    for (const width of WIDTHS) {
      const phone = width < 760
      // At rest from the start: a surface is measured as it stays, and the panel's ink needs no graphics card.
      const context = await browser.newContext({ viewport: { width, height: phone ? 844 : 900 }, isMobile: phone, hasTouch: phone, reducedMotion: 'reduce' })
      const page = await context.newPage()
      await page.goto(screen.url)
      // The signed-in tabs poll, so the network never goes quiet: wait for the top bar (or the first card), then the
      // fixture client's short answer delay.
      await page.locator('.top-nav, .ob-card').first().waitFor()
      await page.waitForTimeout(1200)
      if (screen.open) await screen.open(page)
      for (const line of await page.evaluate(misfits)) found.push(`${width}px: ${line}`)
      await context.close()
    }
    expect(found).toEqual([])
  })
}
