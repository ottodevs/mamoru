import { expect, test, type Page } from '@playwright/test'

// otto/mamoru#634: only the digits that change turn, over the text, which holds its place (components/motion.tsx, `Roll`).
// Fixture dev server: `MAMORU_FIXTURE_SERVER=1 MAMORU_BASE_URL=http://localhost:<p> bun run e2e figures.pw`.
test.skip(process.env.MAMORU_FIXTURE_SERVER !== '1', 'needs the fixture dev server (see the comment at the top)')

const fig = (page: Page) => page.locator('#motion .rl').first()
const more = (page: Page) => page.locator('#motion').getByRole('button', { name: '+500' })
test.beforeEach(async ({ page }) => {
  await page.goto('/dev/kitchen')
  await expect(fig(page)).toHaveText('1,234.50', { timeout: 25_000 })
})

test('the digit that changes turns from the one it was, and nothing else moves', async ({ page }) => {
  const box = await fig(page).boundingBox()
  // In one go: a turn is over before a busy machine asks twice.
  const seen = await page.evaluate(async () => {
    const root = document.querySelector('#motion')!
    const rl = root.querySelector<HTMLElement>('.rl')!
    ;[...root.querySelectorAll('button')].find((b) => b.textContent === '+500')!.click()
    await new Promise((r) => setTimeout(r))
    const places = () => [...rl.querySelectorAll<HTMLElement>('.rl-s')].map((s) => Math.round((-new DOMMatrixReadOnly(getComputedStyle(s).transform).m42 / s.offsetHeight) * 100) / 10 + 0)
    const turns = rl.getAnimations({ subtree: true }).filter((a) => a instanceof CSSTransition)
    const at = (ms: number) => (turns.forEach((a) => (a.pause(), (a.currentTime = ms))), places())
    const out = { turns: turns.length, start: at(0), half: at(120), green: rl.querySelectorAll('.is-up > .is-new').length, said: rl.textContent }
    turns.forEach((a) => a.finish())
    return { ...out, end: places() }
  })
  expect(seen).toMatchObject({ turns: 1, start: [1, 2, 3, 4, 5, 0], end: [1, 7, 3, 4, 5, 0], green: 1, said: '1,734.50' })
  expect(seen.half[1]).toBeGreaterThan(2)
  expect(seen.half[1]).toBeLessThan(7)
  expect(await fig(page).boundingBox()).toEqual(box)
  // Then it is plain text again.
  await expect(page.locator('#motion .rl-o')).toHaveCount(0)
  await expect(fig(page)).toHaveText('1,734.50')
})

test('a figure with another number of digits is written again', async ({ page }) => {
  for (let i = 0; i < 18; i++) await more(page).click()
  await expect(fig(page)).toHaveText('10,234.50')
  await expect(fig(page)).toHaveClass(/is-again/)
})

test('with reduced motion the text changes and nothing turns', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await more(page).click()
  await expect(fig(page)).toHaveText('1,734.50')
  expect(await page.evaluate(() => [document.querySelectorAll('.rl-o').length, document.querySelectorAll('.rl[data-turns]').length])).toEqual([0, 0])
})
