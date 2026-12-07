import { expect, test } from '@playwright/test'

// otto/mamoru#519 (review round 2, Ot): the top row before its figures shows skeletons, never n/a; the first load after
// a reload fills the pill even when the first read fails; switching the benchmark token reads nothing again. Runs
// against the fixture dev server: `VITE_FIXTURES=1 VITE_FIXTURE_GATE=live vite --port <p>`, then
// `MAMORU_FIXTURE_SERVER=1 MAMORU_BASE_URL=http://localhost:<p> bun run e2e vs-idle-load`.
test.skip(process.env.MAMORU_FIXTURE_SERVER !== '1', 'needs the fixture dev server (see the comment at the top)')

const reads = (page: import('@playwright/test').Page) => page.evaluate(() => performance.getEntriesByName('fixture:vs-idle').length)

test('while vs-idle loads: three skeletons and no n/a; then the figures', async ({ page }) => {
  await page.goto('/?bench&vsidledelay=3000')
  await expect(page.getByTestId('fig-skeleton')).toHaveCount(3)
  await expect(page.getByTestId('vs-idle')).not.toContainText('n/a')
  await expect(page.getByTestId('vs-idle-toggle')).toBeVisible({ timeout: 10_000 })
  await expect(page.getByTestId('fig-skeleton')).toHaveCount(0)
})

test('first load with a failed first read: the pill fills without a reload, three times in a row', async ({ browser }) => {
  for (let i = 0; i < 3; i++) {
    const ctx = await browser.newContext()
    const page = await ctx.newPage()
    await page.goto('/?bench&vsidlefail=1')
    await expect(page.getByTestId('vs-idle-net')).toHaveText(/^\+\d/, { timeout: 10_000 })
    await ctx.close()
  }
})

test('switching the token: no request, no read, no skeleton; each token its own figure', async ({ page }) => {
  await page.goto('/?bench')
  await expect(page.getByTestId('vs-idle-toggle')).toBeVisible()
  const before = await reads(page)
  const requests: string[] = []
  page.on('request', (r) => requests.push(r.url()))
  const seen = new Set<string>()
  for (const b of ['ETH', 'BTC', 'mix', 'USDC']) {
    await page.getByTestId('vs-bench').click()
    await page.getByTestId(`vs-bench-${b}`).click()
    await expect(page.getByTestId('fig-skeleton')).toHaveCount(0)
    await expect(page.getByTestId('vs-bench')).toHaveAttribute('data-value', b)
    await page.waitForTimeout(1300)
    seen.add(await page.getByTestId('vs-idle-net').innerText())
  }
  expect(requests).toEqual([])
  expect(await reads(page)).toBe(before)
  expect(seen.size).toBe(4)
})
