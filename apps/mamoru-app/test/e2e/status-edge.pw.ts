import { expect, test } from '@playwright/test'

// otto/mamoru#631: with simulated safe-area insets (Chromium's Emulation.setSafeAreaInsetsOverride) the page's own ground
// reaches the top edge and the BETA mark sits whole below the status bar, right of the clock, covering no control.
// Runs against the fixture dev server: `VITE_FIXTURES=1 VITE_FIXTURE_GATE=live VITE_BETA=1 vite --port <p>`, then
// `MAMORU_FIXTURE_SERVER=1 MAMORU_BASE_URL=http://localhost:<p> bun run e2e status-edge --project=mobile`.
test.skip(process.env.MAMORU_FIXTURE_SERVER !== '1', 'needs the fixture dev server (see the comment at the top)')

for (const [w, h, top] of [[320, 640, 0], [320, 640, 47], [390, 844, 0], [390, 844, 47], [412, 915, 0], [412, 915, 32]] as const) {
  test(`${w}x${h} with a ${top}px inset: ground and a whole mark`, async ({ browser }) => {
    const ctx = await browser.newContext({ viewport: { width: w, height: h }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 })
    const page = await ctx.newPage()
    const cdp = await ctx.newCDPSession(page)
    await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top, bottom: 34, left: 0, right: 0 } })
    await page.goto('/')
    // The header's own tag (a loading screen has a Brand of its own, with its own tag, for a moment).
    const tag = page.locator('.top-nav').getByTestId('beta-tag')
    await expect(page.locator('.top-nav .brand')).toBeVisible()
    await expect(tag).toBeVisible()
    // The header settles (fonts, the sign-in read) before it is measured.
    await page.waitForLoadState('networkidle')
    const theme = await page.locator('meta[name=theme-color]').getAttribute('content')
    const ground = await page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor)
    const [r, g, b] = theme!.slice(1).match(/../g)!.map((x) => parseInt(x, 16))
    expect(ground).toBe(`rgb(${r}, ${g}, ${b})`)
    // The ribbon is not drawn on a phone (its words for a screen reader stay); the tag is whole, below the bar's inset.
    await expect(page.getByTestId('beta-mark').locator('[aria-hidden]')).toBeHidden()
    const box = (await tag.boundingBox())!
    expect(box.y).toBeGreaterThanOrEqual(top)
    expect(box.x).toBeGreaterThanOrEqual(0)
    expect(box.x + box.width).toBeLessThanOrEqual(w)
    expect(await tag.evaluate((el) => getComputedStyle(el).pointerEvents)).toBe('none')
    // Beside the mark (about 10 px right of it), outside its link, centred on its height, over nothing that can be tapped.
    const brand = (await page.locator('.top-nav .brand').boundingBox())!
    expect(Math.abs(box.x - (brand.x + brand.width) - 10)).toBeLessThanOrEqual(1.5)
    expect(Math.abs(box.y + box.height / 2 - (brand.y + brand.height / 2))).toBeLessThanOrEqual(3)
    const under = await page.evaluate((m) => [...document.querySelectorAll('button, a')].filter((e) => {
      const r = e.getBoundingClientRect()
      return r.width > 0 && !(r.right < m.x || r.left > m.x + m.width || r.bottom < m.y || r.top > m.y + m.height)
    }).length, box)
    expect(under).toBe(0)
    await page.screenshot({ path: test.info().outputPath(`top-${w}.png`), clip: { x: 0, y: 0, width: w, height: 200 } })
    await ctx.close()
  })
}

test('from 760 px up the ribbon stays and the tag is not drawn', async ({ browser }) => {
  for (const w of [760, 1440]) {
    const ctx = await browser.newContext({ viewport: { width: w, height: 900 } })
    const page = await ctx.newPage()
    await page.goto('/')
    await expect(page.getByTestId('beta-mark').locator('[aria-hidden]')).toBeVisible()
    await expect(page.getByTestId('beta-tag')).toBeHidden()
    await ctx.close()
  }
})
