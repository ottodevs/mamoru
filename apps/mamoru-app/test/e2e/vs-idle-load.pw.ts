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

// otto/mamoru#633: a read that fails after one that worked (back on the page with the network still waking) leaves the last
// good answer on screen: the pill stays, never n/a. `vsidlefailafter=1`: the first read answers, every later one fails.
test('the 5-minute poll fails after an answer: the pill keeps its figure', async ({ page }) => {
  await page.clock.install()
  await page.goto('/?bench&vsidlefailafter=1')
  await expect(page.getByTestId('vs-idle-toggle')).toBeVisible({ timeout: 10_000 })
  // The figure counts up when it arrives: read it once it has settled.
  await page.waitForTimeout(1_800)
  const figure = await page.getByTestId('vs-idle-net').innerText()
  const counted = () => page.evaluate(() => (window as unknown as { __vsIdleReads?: number }).__vsIdleReads ?? 0)
  const before = await counted()
  await page.clock.fastForward(5 * 60_000 + 1_000)
  // The poll asks again and fails (its two retries take a few seconds): the figure never turns to n/a.
  await expect.poll(counted, { timeout: 15_000 }).toBeGreaterThan(before)
  await page.clock.runFor(8_000)
  await expect(page.getByTestId('vs-idle-toggle')).toBeVisible()
  await expect(page.getByTestId('vs-idle')).not.toContainText('n/a')
  expect(await page.getByTestId('vs-idle-net').innerText()).toBe(figure)
})

// otto/mamoru#633: the old figure says its age while the latest read failed, goes when a read answers again, and is n/a past 30 minutes.
test('failures in a row: the figure stays with its age; the first read that answers takes the note away', async ({ page }) => {
  await page.clock.install()
  await page.goto('/?bench&vsidlefailafter=1&vsidlefailfor=4')
  await expect(page.getByTestId('vs-idle-toggle')).toBeVisible({ timeout: 10_000 })
  await page.waitForTimeout(1_800)
  const figure = await page.getByTestId('vs-idle-net').innerText()
  await expect(page.getByTestId('vs-idle-old')).toHaveCount(0)
  await page.clock.fastForward(5 * 60_000 + 1_000)
  await page.clock.runFor(8_000)
  await expect(page.getByTestId('vs-idle-old')).toContainText('vs USDC: last read 5 min ago')
  await expect(page.getByTestId('vs-idle-toggle')).toBeVisible()
  expect(await page.getByTestId('vs-idle-net').innerText()).toBe(figure)
  // The retries fail again (four failures in all), the next read answers.
  await page.clock.runFor(60_000)
  await expect(page.getByTestId('vs-idle-old')).toHaveCount(0)
  await expect(page.getByTestId('vs-idle-toggle')).toBeVisible()
})

test('offline: no poll fails, and the figure still says its age, then goes, by the clock alone', async ({ page, context }) => {
  await page.clock.install()
  await page.goto('/?bench')
  await expect(page.getByTestId('vs-idle-toggle')).toBeVisible({ timeout: 10_000 })
  await context.setOffline(true)
  await page.clock.runFor(9 * 60_000)
  await expect(page.getByTestId('vs-idle-old')).toHaveCount(0)
  await page.clock.runFor(3 * 60_000)
  await expect(page.getByTestId('vs-idle-old')).toContainText(/last read 1[12] min ago/)
  await expect(page.getByTestId('vs-idle-toggle')).toBeVisible()
  await page.clock.runFor(20 * 60_000)
  await expect(page.getByTestId('vs-idle-net')).toHaveText('n/a')
  await expect(page.getByTestId('vs-idle-old')).toHaveCount(0)
  await context.setOffline(false)
  await page.clock.runFor(2_000)
  await expect(page.getByTestId('vs-idle-toggle')).toBeVisible()
})

test('back on the page after 40 minutes: skeletons while the new read comes, never n/a, then the figure', async ({ page }) => {
  await page.clock.install()
  await page.goto('/?bench&vsidledelay=3000')
  await page.clock.runFor(4_000)
  await expect(page.getByTestId('vs-idle-toggle')).toBeVisible({ timeout: 10_000 })
  // The page slept: one poll fires on waking, and its read takes 3 s.
  await page.clock.fastForward(40 * 60_000)
  await expect(page.getByTestId('fig-skeleton').first()).toBeVisible()
  await expect(page.getByTestId('vs-idle')).not.toContainText('n/a')
  await expect(page.getByTestId('vs-idle-old')).toHaveCount(0)
  await page.clock.runFor(4_000)
  await expect(page.getByTestId('vs-idle-toggle')).toBeVisible()
  await expect(page.getByTestId('fig-skeleton')).toHaveCount(0)
})

test('failing for good: past 30 minutes the pill is n/a, and no note', async ({ page }) => {
  await page.clock.install()
  await page.goto('/?bench&vsidlefailafter=1')
  await expect(page.getByTestId('vs-idle-toggle')).toBeVisible({ timeout: 10_000 })
  await page.clock.fastForward(5 * 60_000 + 1_000)
  await page.clock.runFor(8_000)
  await expect(page.getByTestId('vs-idle-old')).toBeVisible()
  // 31 minutes on, the next poll fails again: the answer is past its limit.
  await page.clock.fastForward(31 * 60_000)
  await page.clock.runFor(8_000)
  await expect(page.getByTestId('vs-idle-net')).toHaveText('n/a')
  await expect(page.getByTestId('vs-idle-old')).toHaveCount(0)
})

// otto/mamoru#633: the answer says the cover is behind the last read (`wait`): the last whole answer stays, whole, and the page asks again in 20 s.
test('the cover behind the last read: the whole answer stays, the page asks again in 20 s, and the next whole one replaces it', async ({ page }) => {
  await page.clock.install()
  await page.goto('/?bench&vsidlewait=1,2')
  await expect(page.getByTestId('vs-idle-toggle')).toBeVisible({ timeout: 10_000 })
  await page.waitForTimeout(1_800)
  const figure = await page.getByTestId('vs-idle-net').innerText()
  const counted = () => page.evaluate(() => (window as unknown as { __vsIdleReads?: number }).__vsIdleReads ?? 0)
  const before = await counted()
  // The 5-minute poll answers "cover behind": the figure is the whole one from before, no n/a, no skeleton, no age note yet.
  await page.clock.fastForward(5 * 60_000 + 1_000)
  await page.clock.runFor(2_000)
  await expect.poll(counted).toBeGreaterThan(before)
  await expect(page.getByTestId('vs-idle-toggle')).toBeVisible()
  expect(await page.getByTestId('vs-idle-net').innerText()).toBe(figure)
  await expect(page.getByTestId('vs-idle-old')).toHaveCount(0)
  // 20 s later it asks again (not 5 minutes later), still behind; and 20 s after that, whole again.
  const mid = await counted()
  await page.clock.runFor(21_000)
  await expect.poll(counted).toBeGreaterThan(mid)
  await expect(page.getByTestId('vs-idle-toggle')).toBeVisible()
  const last = await counted()
  await page.clock.runFor(21_000)
  await expect.poll(counted).toBeGreaterThan(last)
  await expect(page.getByTestId('vs-idle-toggle')).toBeVisible()
  await expect(page.getByTestId('vs-idle')).not.toContainText('n/a')
})

test('the cover behind on the first read: skeletons for what depends on the net, the APR stays; then the figure', async ({ page }) => {
  await page.clock.install()
  await page.goto('/?bench&vsidlewait=0,1')
  // The pill and the deposited line are on their way; the APR of the same answer is there.
  await expect(page.getByTestId('fig-skeleton')).toHaveCount(2)
  await expect(page.getByTestId('vs-idle')).not.toContainText('n/a')
  await expect(page.getByTestId('vs-idle-apr')).toContainText('%')
  await page.clock.runFor(21_000)
  await expect(page.getByTestId('vs-idle-toggle')).toBeVisible({ timeout: 10_000 })
  await expect(page.getByTestId('fig-skeleton')).toHaveCount(0)
})

test('the cover behind for good: the skeleton ends at the run\'s limit by the clock, and the answer shows as it is', async ({ page }) => {
  await page.clock.install()
  await page.goto('/?bench&vsidlewait=0,100')
  await expect(page.getByTestId('fig-skeleton')).toHaveCount(2)
  await page.clock.fastForward(3 * 60_000 + 5_000)
  await page.clock.runFor(1_000)
  await expect(page.getByTestId('fig-skeleton')).toHaveCount(0)
  await expect(page.getByTestId('vs-idle-net')).toHaveText('n/a')
})

test('back after an hour in the gap: the whole answer has expired, so the net shows skeletons for a new run, never n/a at once', async ({ page }) => {
  await page.clock.install()
  await page.goto('/?bench&vsidlewait=1,1000')
  await expect(page.getByTestId('vs-idle-toggle')).toBeVisible({ timeout: 10_000 })
  await page.clock.fastForward(61 * 60_000)
  await page.clock.runFor(2_000)
  await expect(page.getByTestId('fig-skeleton')).toHaveCount(2)
  await expect(page.getByTestId('vs-idle-net')).not.toHaveText('n/a')
})

test('offline after a wait: the skeleton still ends at the limit, by the clock alone', async ({ page, context }) => {
  await page.clock.install()
  await page.goto('/?bench&vsidlewait=0,1000')
  await expect(page.getByTestId('fig-skeleton')).toHaveCount(2)
  await context.setOffline(true)
  await page.clock.fastForward(3 * 60_000 + 5_000)
  await page.clock.runFor(1_000)
  await expect(page.getByTestId('fig-skeleton')).toHaveCount(0)
})

test('a movement inside the span: the whole answer stays, the page does not ask every 20 s (the next pull clears it), no skeleton', async ({ page }) => {
  await page.clock.install()
  await page.goto('/?bench&vsidlewait=1,3,movement')
  await expect(page.getByTestId('vs-idle-toggle')).toBeVisible({ timeout: 10_000 })
  await page.waitForTimeout(1_800)
  const figure = await page.getByTestId('vs-idle-net').innerText()
  const counted = () => page.evaluate(() => (window as unknown as { __vsIdleReads?: number }).__vsIdleReads ?? 0)
  await page.clock.fastForward(5 * 60_000 + 1_000)
  await page.clock.runFor(2_000)
  await expect.poll(counted).toBeGreaterThan(1)
  // The answer that came carries the reason "movement" (not the cover's).
  expect(await page.evaluate(() => (window as unknown as { __vsIdleWait?: string }).__vsIdleWait)).toBe('movement')
  const after = await counted()
  await page.clock.runFor(60_000)
  expect(await counted()).toBe(after) // no 20 s poll
  await expect(page.getByTestId('fig-skeleton')).toHaveCount(0)
  expect(await page.getByTestId('vs-idle-net').innerText()).toBe(figure)
})
