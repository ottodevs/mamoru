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
  // A finger dragged upward by `dy` px in small steps: the content under it scrolls down. (CDP's synthesized scroll
  // gesture does not scroll anything in headless Chromium; raw touch events do.)
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] })
  for (let i = 1; i <= 10; i++) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y - (dy * i) / 10 }] })
    await page.waitForTimeout(16)
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  await cdp.detach()
  await page.waitForTimeout(400)
}

async function checkDrawer(page: Page, open: () => Promise<void>, name: string): Promise<void> {
  await page.evaluate(() => window.scrollTo(0, 300))
  await page.waitForTimeout(200)
  await open()
  const drawer = page.locator('dialog.drawer[open]')
  await expect(drawer).toBeVisible()
  await page.waitForTimeout(400) // the slide-up animation
  if (SHOTS) {
    await mkdir(SHOTS, { recursive: true })
    await page.screenshot({ path: join(SHOTS, `${test.info().project.name}-${name}-open.png`) })
  }

  // Where the page was when the drawer opened (the row is clicked without scrolling it into view).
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
  await checkDrawer(page, () => rows.nth(4).dispatchEvent('click'), 'history-drawer')
})

test('Working capital drawer holds the page still', async ({ page }) => {
  await page.goto(`/positions${FIXTURE}`)
  const items = page.getByTestId('position-open')
  await expect(items.first()).toBeVisible()
  await checkDrawer(page, () => items.nth(1).dispatchEvent('click'), 'working-capital-drawer')
})

// Review of PR 532, and otto/mamoru#634: browser Back with a History drawer open closes the drawer and lets go of the page;
// Back again goes to the tab before, and it scrolls.
test('Back with a History drawer open closes it and frees the page', async ({ page }) => {
  await page.goto(`/positions${FIXTURE}`)
  await expect(page.getByTestId('position-open').first()).toBeVisible()
  await page.locator('.tab-bar a[data-tab="history"]').click()
  await expect(page).toHaveURL(/\/history/)
  await page.locator('.row-open').nth(2).click()
  await expect(page.locator('dialog.drawer[open]')).toBeVisible()
  await page.goBack()
  await expect(page.locator('dialog[open]')).toHaveCount(0)
  await expect(page).toHaveURL(/\/history/)
  await page.goBack()
  await expect(page).toHaveURL(/\/positions/)
  expect(await page.evaluate(() => [document.body.style.position, document.documentElement.style.overflow])).toEqual(['', ''])
  const y0 = await page.evaluate(() => window.scrollY)
  await touchScroll(page, 195, 500, 300)
  expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(y0)
})

// Review of PR 532. Scrolled Positions, a Working capital drawer open, Back: the page is where it was. Back and Forward: it comes
// back at that offset, not at the top (the router recorded the real offset, not the 0 of a pinned body).
test('Back and Forward with a Working capital drawer open keep Positions where it was', async ({ page }) => {
  await page.goto(`/history${FIXTURE}`)
  await expect(page.locator('.row-open').first()).toBeVisible()
  await page.locator('.tab-bar a[data-tab="positions"]').click()
  await expect(page).toHaveURL(/\/positions/)
  const item = page.getByTestId('position-open').nth(1)
  await expect(item).toBeVisible()
  await item.scrollIntoViewIfNeeded()
  await page.evaluate(() => window.scrollBy(0, 120))
  await page.waitForTimeout(300)
  const y = await page.evaluate(() => window.scrollY)
  expect(y).toBeGreaterThan(0)
  await item.dispatchEvent('click')
  await expect(page.locator('dialog.drawer[open]')).toBeVisible()
  await page.goBack()
  await expect(page.locator('dialog[open]')).toHaveCount(0)
  await expect(page).toHaveURL(/\/positions/)
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(y)
  await page.goBack()
  await expect(page).toHaveURL(/\/history/)
  await page.goForward()
  await expect(page).toHaveURL(/\/positions/)
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(y)
})
