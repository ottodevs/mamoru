import { expect, test, type Page } from '@playwright/test'

// otto/mamoru#634: only the digits that change turn, over the text, which holds its place (components/motion.tsx, `Roll`).
// Fixture dev server: `MAMORU_FIXTURE_SERVER=1 MAMORU_BASE_URL=http://localhost:<p> bun run e2e figures.pw`.
test.skip(process.env.MAMORU_FIXTURE_SERVER !== '1', 'needs the fixture dev server (see the comment at the top)')

const fig = (page: Page) => page.locator('#motion .rl').first()
const more = (page: Page) => page.locator('#motion').getByRole('button', { name: '+500' })
const kitchen = async (page: Page) => {
  await page.goto('/dev/kitchen')
  await expect(fig(page)).toHaveText('1,234.50', { timeout: 25_000 })
}

test('the digit that changes turns from the one it was, and nothing else moves', async ({ page }) => {
  await kitchen(page)
  const box = await fig(page).boundingBox()
  // In one go: a turn is over before a busy machine asks twice.
  const seen = await page.evaluate(async () => {
    // React draws a press in a microtask: no frame and no timer comes between, however busy the machine.
    const drawn = () => new Promise<void>((r) => queueMicrotask(r))
    const root = document.querySelector('#motion')!
    const rl = root.querySelector<HTMLElement>('.rl')!
    ;[...root.querySelectorAll('button')].find((b) => b.textContent === '+500')!.click()
    await drawn()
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
  await kitchen(page)
  for (let i = 0; i < 18; i++) await more(page).click()
  await expect(fig(page)).toHaveText('10,234.50')
  await expect(fig(page)).toHaveClass(/is-again/)
})

test('with reduced motion the text changes and nothing turns', async ({ page }) => {
  await kitchen(page)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await more(page).click()
  await expect(fig(page)).toHaveText('1,734.50')
  expect(await page.evaluate(() => [document.querySelectorAll('.rl-o').length, document.querySelectorAll('.rl[data-turns]').length])).toEqual([0, 0])
})

test('changed again while it turns, it goes on to the last one', async ({ page }) => {
  await kitchen(page)
  const seen = await page.evaluate(async () => {
    const drawn = () => new Promise<void>((r) => queueMicrotask(r))
    const root = document.querySelector('#motion')!
    const button = [...root.querySelectorAll('button')].find((b) => b.textContent === '+500')!
    const second = () => root.querySelectorAll<HTMLElement>('.rl-s')[1]!
    const place = () => -new DOMMatrixReadOnly(getComputedStyle(second()).transform).m42 / (second().offsetHeight / 10)
    button.click()
    await drawn()
    for (const a of second().getAnimations()) (a.pause(), (a.currentTime = 120))
    const half = place()
    button.click()
    await drawn()
    for (const a of second().getAnimations()) (a.pause(), (a.currentTime = 0))
    const from = place()
    for (const a of second().getAnimations()) a.finish()
    return { half, from, end: Math.round(place()), said: root.querySelector('.rl')!.textContent }
  })
  expect(seen).toMatchObject({ end: 2, said: '2,234.50' })
  expect(seen.half).toBeGreaterThan(2)
  expect(seen.from).toBeCloseTo(seen.half, 1)
  await expect(page.locator('#motion .rl-o')).toHaveCount(0)
})

test('a figure fades in only where its loading shape was, and another period is no gain', async ({ page }) => {
  await page.goto('/?strategies=vault&security=l3&bench&vsidledelay=1500')
  const pill = page.getByTestId('vs-idle-toggle').locator('.rl')
  await expect(pill).toHaveClass(/is-in/, { timeout: 25_000 })
  const seen = await page.evaluate(async () => {
    const out = { changes: 0, green: 0 }
    const all = new MutationObserver(() => (out.green += document.querySelectorAll('.tr-pw .is-up').length))
    all.observe(document.querySelector('.tr-pw')!, { childList: true, subtree: true, attributes: true })
    const said = () => document.querySelector('.tr-pw .rl')!.textContent
    for (const b of [...document.querySelectorAll<HTMLElement>('.tr-tabs button'), ...document.querySelectorAll<HTMLElement>('.tr-tabs button')].reverse()) {
      const was = said()
      b.click()
      await new Promise((r) => setTimeout(r, 30))
      if (said() !== was) out.changes++
    }
    return out
  })
  expect(seen.changes).toBeGreaterThan(0)
  expect(seen.green).toBe(0)
  // Back on the tab, it was already read.
  const tab = (to: string) => page.locator(`a[href^="${to}"]:visible`).first().click()
  await tab('/positions')
  await expect(pill).toHaveCount(0)
  await page.goBack()
  await expect(pill).toBeVisible()
  await expect(pill).not.toHaveClass(/is-in/)
  await expect(page.locator('.tr-tv .rl')).not.toHaveClass(/is-in/)
})
