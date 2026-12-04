import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'

// otto/mamoru#546: a touch scroll inside an open drawer, or on its backdrop, never moves the page behind it, and the
// page is back where it was when the drawer closes. Runs against the fixture dev server, which has history rows and
// Working capital items: `VITE_FIXTURES=1 VITE_FIXTURE_GATE=live vite --port <p>`, then
// `MAMORU_FIXTURE_SERVER=1 MAMORU_BASE_URL=http://localhost:<p> bun run e2e drawer-scroll --project mobile`.
const SHOTS = process.env.MAMORU_SHOTS_DIR
const FIXTURE = '?braismoney=v23&history=v2'

test.skip(process.env.MAMORU_FIXTURE_SERVER !== '1', 'needs the fixture dev server (see the comment at the top)')

async function touchScroll(page: Page, x: number, y: number, dy: number): Promise<void> {
  const cdp = await page.context().newCDPSession(page)
  // A finger drag upward by `dy` px: the content under it scrolls down.
  await cdp.send('Input.synthesizeScrollGesture', { x, y, yDistance: -dy, gestureSourceType: 'touch', speed: 1200, repeatCount: 1 })
  await cdp.detach()
  await page.waitForTimeout(400)
}

async function checkDrawer(page: Page, open: () => Promise<void>, name: string): Promise<void> {
  await page.evaluate(() => window.scrollTo(0, 240))
  await page.waitForTimeout(200)
  await open()
  const drawer = page.locator('dialog.drawer[open]')
  await expect(drawer).toBeVisible()
  await page.waitForTimeout(400) // the slide-up animation
  if (SHOTS) {
    await mkdir(SHOTS, { recursive: true })
    await page.screenshot({ path: join(SHOTS, `${test.info().project.name}-${name}-open.png`) })
  }

  // Where the page was when the drawer opened (the click may have scrolled the row into view first).
  const pinned = await page.evaluate(() => document.body.style.top)
  const before = -parseInt(pinned, 10)
  expect(before).toBeGreaterThan(0)
  const scrollY = await page.evaluate(() => window.scrollY)
  // What the eye sees: the page's own offset on screen, which any scroll of the document would move.
  const pageTop = () => page.evaluate(() => Math.round(document.getElementById('root')!.getBoundingClientRect().top))
  const seen = await pageTop()
  const box = (await drawer.boundingBox())!
  // Inside the drawer, twice (the second one starts at the drawer's end), then on the backdrop above it.
  await touchScroll(page, box.x + box.width / 2, box.y + box.height / 2, 400)
  await touchScroll(page, box.x + box.width / 2, box.y + box.height / 2, 400)
  expect(await page.evaluate(() => window.scrollY)).toBe(scrollY)
  expect(await pageTop()).toBe(seen)
  expect(await page.evaluate(() => document.body.style.top)).toBe(pinned)
  // The drawer scrolls its own content when it is taller than its box.
  const own = await drawer.evaluate((d) => ({ tall: d.scrollHeight > d.clientHeight + 1, top: d.scrollTop }))
  if (own.tall) expect(own.top).toBeGreaterThan(0)
  if (box.y > 40) await touchScroll(page, box.x + box.width / 2, box.y / 2, 300)
  expect(await page.evaluate(() => window.scrollY)).toBe(scrollY)
  expect(await pageTop()).toBe(seen)
  expect(await page.evaluate(() => document.body.style.top)).toBe(pinned)

  await page.keyboard.press('Escape')
  await expect(drawer).toHaveCount(0)
  expect(await page.evaluate(() => window.scrollY)).toBe(before)
}

test('History drawer holds the page still', async ({ page }) => {
  await page.goto(`/history${FIXTURE}`)
  const rows = page.locator('.row-open')
  await expect(rows.first()).toBeVisible()
  await checkDrawer(page, () => rows.nth(2).click(), 'history-drawer')
})

test('Working capital drawer holds the page still', async ({ page }) => {
  await page.goto(`/positions${FIXTURE}`)
  const items = page.getByTestId('position-open')
  await expect(items.first()).toBeVisible()
  await checkDrawer(page, () => items.nth(1).click(), 'working-capital-drawer')
})
