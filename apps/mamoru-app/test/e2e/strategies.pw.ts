import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'

// otto/mamoru#617 (spec 019): the strategies stage in a browser, from the notice to the close. Runs against the fixture dev
// server (nothing is signed or sent): `VITE_FIXTURES=1 vite --port <p>`, then
// `MAMORU_FIXTURE_SERVER=1 MAMORU_BASE_URL=http://localhost:<p> bun run e2e strategies`.
const SHOTS = process.env.MAMORU_SHOTS_DIR

test.skip(process.env.MAMORU_FIXTURE_SERVER !== '1', 'needs the fixture dev server (see the comment at the top)')

const stage = (page: Page) => page.locator('.sg-stage')
const open = async (page: Page, query = '') => {
  await page.goto(`/dev/strategies${query}`)
  if (!query) await page.getByTestId('strategies-open').click()
  await expect(stage(page)).toBeVisible()
}
const card = (page: Page, s: 'vault' | 'mix') => page.locator(`[data-card="${s}"]`)

test('from the notice to the close, and back to where it was opened', async ({ page }) => {
  await open(page)
  await expect(page.getByRole('heading', { name: 'Introducing Mamoru Strategies' })).toBeFocused()
  await page.getByTestId('strategies-start').click()
  await expect(page.getByRole('heading', { name: 'Which one feels like you?' })).toBeFocused()
  await expect(page.getByTestId('strategies-continue')).toBeDisabled()
  await card(page, 'mix').click()
  await page.getByTestId('strategies-continue').click()
  await expect(page.getByRole('heading', { name: 'Ready when you are' })).toBeFocused()
  await page.getByTestId('strategies-approve').click()
  await expect(page.getByTestId('strategies-approve')).toHaveText('Waiting for passkey')
  await expect(page.getByRole('heading', { name: 'Mamoru takes it from here' })).toBeFocused()
  await page.getByTestId('strategies-finish').click()
  await expect(stage(page)).toHaveCount(0)
  await expect(page.getByTestId('strategies-open')).toBeFocused()
  expect(await page.evaluate(() => document.body.style.position)).toBe('')
})

test('by keyboard: arrows pick, Enter goes on, Escape leaves', async ({ page, isMobile }) => {
  test.skip(isMobile, 'a keyboard')
  await open(page, '?scene=choose')
  await page.getByRole('radio', { name: /100% vault/ }).focus()
  await page.keyboard.press('Space')
  await expect(stage(page)).toHaveAttribute('data-pick', 'vault')
  await page.keyboard.press('ArrowDown')
  await expect(stage(page)).toHaveAttribute('data-pick', 'mix')
  await page.keyboard.press('Enter')
  await expect(stage(page)).toHaveAttribute('data-scene', 'review')
  // Enter on the title approves nothing.
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('strategies-approve')).toHaveText('Approve with passkey')
  await page.keyboard.press('Escape')
  await expect(stage(page)).toHaveCount(0)
})

test('a refused approval stays on the review and can be tried again; a cost that failed is asked for again', async ({ page }) => {
  await open(page, '?scene=review&pick=vault&refuse')
  await page.getByTestId('strategies-approve').click()
  await expect(page.getByRole('alert')).toHaveText('That did not go through. Nothing has moved. Try again.')
  await expect(page.getByTestId('strategies-approve')).toBeEnabled()
  await open(page, '?scene=review&pick=vault&cost=unavailable')
  await expect(page.getByTestId('strategies-approve')).toBeDisabled()
  await page.getByRole('button', { name: 'Try again' }).click()
  await expect(page.getByTestId('strategies-approve')).toBeEnabled()
})

test('fast hands: back and forth leaves one scene on stage; closing while it asks for the passkey ends it', async ({ page }) => {
  await open(page, '?scene=choose')
  for (const s of ['vault', 'mix', 'vault', 'mix'] as const) await card(page, s).click()
  for (let i = 0; i < 3; i++) {
    await page.getByTestId('strategies-continue').click()
    await page.locator('[data-words="review"]:not([data-out])').getByRole('button', { name: 'Back' }).click()
  }
  await expect(page.locator('.sg-words')).toHaveCount(1)
  await expect(stage(page)).toHaveAttribute('data-scene', 'choose')
  await page.getByTestId('strategies-continue').click()
  await page.getByTestId('strategies-approve').click()
  await page.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(stage(page)).toHaveCount(0)
  await page.waitForTimeout(1500)
  await expect(stage(page)).toHaveCount(0)
})

test('reduced motion: every scene, and nothing moves', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await open(page)
  await page.getByTestId('strategies-start').click()
  await card(page, 'mix').click()
  expect(await page.evaluate(() => document.getAnimations().length)).toBe(0)
  await page.getByTestId('strategies-continue').click()
  await expect(page.locator('.sg-words')).toHaveCount(1)
  await page.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(stage(page)).toHaveCount(0)
})

for (const [width, height] of [[320, 568], [360, 640], [390, 664], [390, 844], [768, 1024], [1024, 768], [1280, 648], [1440, 900]] as const) {
  test(`${width}x${height}: nothing is cut and the way on is in reach`, async ({ page }) => {
    await page.setViewportSize({ width, height })
    for (const [name, query, action] of [
      ['intro', '?scene=intro', 'strategies-start'],
      ['choose', '?scene=choose&pick=mix', 'strategies-continue'],
      ['review', '?scene=review&pick=mix', 'strategies-approve'],
      ['done', '?scene=done&pick=mix', 'strategies-finish'],
    ] as const) {
      await open(page, query)
      const over = await page.evaluate(() => {
        const d = document.querySelector('dialog.sg')!
        // Words outside their card, or wider than their box.
        const cut = [...d.querySelectorAll('.sg-card, .sg-review, .sg-title')].filter((el) => el.scrollWidth > el.clientWidth + 1 || (el.matches('.sg-card') && el.scrollHeight > el.clientHeight + 1))
        return { wide: d.scrollWidth - d.clientWidth, cut: cut.map((el) => el.className) }
      })
      expect(over, name).toEqual({ wide: 0, cut: [] })
      // At 320 px (a page zoomed to 400 %) the choice scrolls; everywhere else its action is on screen.
      if (width > 320) await expect(page.getByTestId(action)).toBeInViewport({ ratio: 1 })
      if (SHOTS) {
        await page.waitForTimeout(2600)
        await mkdir(SHOTS, { recursive: true })
        await page.screenshot({ path: join(SHOTS, `${width}x${height}-${name}.png`) })
      }
    }
  })
}
