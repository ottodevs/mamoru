import { expect, test, type Page } from '@playwright/test'

// otto/mamoru#634: what arrives late does not move what is already there (lib/last-look.ts, lib/notices.ts, top-row.tsx).
// Fixture dev server: `MAMORU_FIXTURE_SERVER=1 MAMORU_BASE_URL=http://localhost:<p> bun run e2e still.pw`.
test.skip(process.env.MAMORU_FIXTURE_SERVER !== '1', 'needs the fixture dev server (see the comment at the top)')

type Seen = { tops: number[]; buttons: number[]; band: boolean[]; room: boolean[]; early: boolean }
/** Loads the tab, and every place its title had, every number of buttons beside it, and whether a notice showed, frame by frame. */
const visit = async (page: Page, path: string): Promise<Seen> => {
  await page.goto(path)
  await expect(page.locator('.tab-head .tr-acts button:enabled')).toHaveCount(2, { timeout: 15_000 })
  await expect(page.locator('.tab-skel')).toHaveCount(0)
  await page.waitForTimeout(700)
  return page.evaluate(() => (window as unknown as { seen: Seen }).seen)
}
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    const seen: Seen = { tops: [], buttons: [], band: [], room: [], early: false }
    const add = <T,>(list: T[], v: T) => void (list.at(-1) === v || list.push(v))
    const look = () => {
      // offsetTop: where it is laid out, without the page's own entrance.
      const head = document.querySelector<HTMLElement>('.tab-head')
      if (head) {
        add(seen.tops, head.offsetTop)
        add(seen.buttons, head.querySelectorAll('.tr-acts button').length)
        add(seen.band, !!document.querySelector('.sign-band'))
        add(seen.room, !!document.querySelector<HTMLElement>('.band-room')?.offsetHeight)
        // Withdraw on while the balance is not read.
        const withdraw = head.querySelectorAll<HTMLButtonElement>('.tr-acts button')[1]
        if (withdraw && !withdraw.disabled && document.querySelector('.tab-skel')) seen.early = true
      }
      requestAnimationFrame(look)
    }
    look()
    Object.assign(window, { seen })
  })
})

for (const [path, what] of [
  ['/?strategies=offered', 'the strategies notice'],
  ['/positions?security=l0', 'the security notice'],
  ['/history?signtwo=1', 'a signature that waits'],
] as const) {
  test(`${what}: on the next visit its room and Withdraw are there from the first frame`, async ({ page }) => {
    const first = await visit(page, path)
    expect(first.band).toEqual([false, true])
    const next = await visit(page, path)
    expect(next.room).toEqual([true, false])
    expect(next.band).toEqual([false, true])
    expect(next.tops).toHaveLength(1)
    expect(next.buttons).toEqual([2])
    expect(next.early).toBe(false)
  })
}

test('a notice that is only for Portfolio does not show another one first on the other tabs', async ({ page }) => {
  for (const path of ['/positions?strategies=offered', '/history?strategies=offered']) {
    const seen = await visit(page, path)
    expect(seen.band, path).toEqual([false])
    expect(seen.tops, path).toHaveLength(1)
  }
})

test('at another width the room of the last visit is not used', async ({ page }) => {
  await visit(page, '/?security=l0')
  // Away from the app: open, it would measure itself again at the new width.
  await page.goto('about:blank')
  await page.setViewportSize({ width: 700, height: 800 })
  expect((await visit(page, '/?security=l0')).room).toEqual([false])
  // What it leaves is of this width: the next visit has the room again.
  expect((await visit(page, '/?security=l0')).tops).toHaveLength(1)
})

test('a notice that has gone leaves no room, and one that changes size leaves its last one', async ({ page }) => {
  const room = () => page.evaluate(() => Object.entries(localStorage).filter(([k]) => k.endsWith(':portfolio')).map(([, v]) => (JSON.parse(v) as { room: number }).room))
  await visit(page, '/?security=l0')
  const [tall] = await room()
  expect(tall).toBeGreaterThan(80)
  await page.evaluate(() => void (document.querySelector<HTMLElement>('.sign-band')!.style.paddingBottom = '60px'))
  await expect.poll(async () => (await room())[0]).toBeGreaterThan(tall! + 40)
  await visit(page, '/?strategies=vault&security=l3')
  expect(await room()).toEqual([0])
  expect((await visit(page, '/?strategies=vault&security=l3')).room).toEqual([false])
})

test('the figures against idle USDC take the room they will have before they are read', async ({ page }) => {
  await page.goto('/?strategies=vault&security=l3&vsidledelay=3000')
  const places = () => page.evaluate(() => ['.tr-dep', '.tr-blk', '.tr-pill', '.tr-cap', '.tr-aprs', '.tr-right'].map((s) => {
    const r = document.querySelector<HTMLElement>(s)!
    return [s, r.offsetTop, r.offsetHeight]
  }))
  await expect(page.locator('.tr-pill.wait')).toBeVisible({ timeout: 25_000 })
  const before = await places()
  await expect(page.getByTestId('vs-idle-toggle')).toBeVisible()
  expect(await places()).toEqual(before)
})
