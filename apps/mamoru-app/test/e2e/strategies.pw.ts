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
const card = (page: Page, s: 'vault' | 'mix') => page.locator(`[data-card="${s}"] label`)
const button = (page: Page) => page.getByTestId('strategies-approve')
/** Presses the approval with a mouse for `ms`, and lets go (`away`: off the button). */
const hold = async (page: Page, ms = 900, away = false) => {
  await button(page).scrollIntoViewIfNeeded()
  await page.waitForTimeout(700) // the words have landed
  const b = (await button(page).boundingBox())!
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2)
  await page.mouse.down()
  await page.waitForTimeout(ms)
  if (away) await page.mouse.move(b.x + b.width / 2, b.y - 40)
  await page.mouse.up()
}

test('from the notice to the close, and back to where it was opened', async ({ page }) => {
  await open(page)
  await expect(page.getByRole('heading', { name: 'Introducing Mamoru Strategies' })).toBeFocused()
  await page.getByTestId('strategies-start').click()
  await expect(page.getByRole('heading', { name: 'Choose your strategy' })).toBeFocused()
  await expect(page.getByTestId('strategies-continue')).toBeDisabled()
  await card(page, 'mix').click()
  await page.getByTestId('strategies-continue').click()
  await expect(page.getByRole('heading', { name: 'Ready when you are' })).toBeFocused()
  await hold(page)
  await expect(button(page)).toHaveText('Waiting for passkey')
  await expect(page.getByRole('heading', { name: 'Done.' })).toBeFocused()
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
  const bench = page.getByTestId('strategies-bench')
  await expect(bench).toHaveAttribute('data-approvals', '0')
  // On the button it is one press: a keyboard does not hold.
  await button(page).focus()
  await page.keyboard.press('Enter')
  await expect(button(page)).toHaveText('Waiting for passkey')
  await expect(bench).toHaveAttribute('data-approvals', '1')
  await page.keyboard.press('Escape')
  await expect(stage(page)).toHaveCount(0)
})

test('a refused approval stays on the review and can be tried again; a cost that failed is asked for again', async ({ page }) => {
  await open(page, '?scene=review&pick=vault&refuse')
  // By keyboard here: the button keeps its place while it asks, and after a refusal.
  await button(page).focus()
  await page.keyboard.press('Enter')
  await expect(button(page)).toHaveText('Waiting for passkey')
  await expect(button(page)).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('strategies-bench')).toHaveAttribute('data-approvals', '1')
  await expect(page.getByRole('alert')).toHaveText('That did not go through. Nothing has moved. Try again.')
  await expect(button(page)).toBeEnabled()
  await expect(button(page)).toBeFocused()
  await open(page, '?scene=review&pick=vault&cost=unavailable')
  await expect(page.getByTestId('strategies-approve')).toBeDisabled()
  await page.getByRole('button', { name: 'Try again' }).click()
  await expect(page.locator('.sg-rows dd [role=status]')).toBeFocused()
  await expect(page.getByTestId('strategies-approve')).toBeEnabled()
})

test('the approval is held and let go: a tap, or letting go elsewhere, approves nothing', async ({ page }) => {
  await open(page, '?scene=review&pick=mix')
  const bench = page.getByTestId('strategies-bench')
  await hold(page, 120)
  await expect(button(page)).toContainText('Keep holding')
  await hold(page, 900, true)
  await expect(button(page)).toContainText('Hold to approve')
  // Off the button and back on it, still pressed: it was let go.
  const b = (await button(page).boundingBox())!
  const [x, y] = [b.x + b.width / 2, b.y + b.height / 2]
  await page.mouse.move(x, y)
  await page.mouse.down()
  await expect(button(page)).toContainText('Let go to approve')
  await page.mouse.move(x, b.y - 8)
  await page.mouse.move(x, y)
  await page.mouse.up()
  await expect(button(page)).toContainText('Hold to approve')
  await expect(bench).toHaveAttribute('data-approvals', '0')
  await hold(page)
  await expect(bench).toHaveAttribute('data-approvals', '1')
  await expect(bench).toHaveAttribute('data-gesture', 'true')
})

test('a stage that scrolls under a hold approves nothing', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 440 })
  await open(page, '?scene=review&pick=mix')
  await button(page).scrollIntoViewIfNeeded()
  await page.waitForTimeout(900)
  const b = (await button(page).boundingBox())!
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2)
  await page.mouse.down()
  await expect(button(page)).toContainText('Let go to approve')
  const moved = await page.evaluate(() => {
    const d = document.querySelector('dialog.sg')!
    const from = d.scrollTop
    d.scrollBy(0, from > 8 ? -6 : 6)
    return Math.abs(d.scrollTop - from)
  })
  expect(moved).toBeGreaterThan(0)
  await expect(button(page)).toContainText('Hold to approve')
  await page.mouse.up()
  await expect(page.getByTestId('strategies-bench')).toHaveAttribute('data-approvals', '0')
})

test('with a finger: held, let go, and the browser still counts it as a gesture for the passkey', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'a finger')
  await open(page, '?scene=review&pick=vault')
  await page.waitForTimeout(900)
  const bench = page.getByTestId('strategies-bench')
  const b = (await button(page).boundingBox())!
  const cdp = await page.context().newCDPSession(page)
  const at = (x: number, y: number) => [{ x: Math.round(x), y: Math.round(y) }]
  const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', touchPoints: { x: number; y: number }[] = []) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints })
  await touch('touchStart', at(b.x + 80, b.y + 26))
  await page.waitForTimeout(150)
  await touch('touchEnd')
  await expect(button(page)).toContainText('Keep holding')
  // Sliding off is a change of mind, or the start of a scroll.
  await touch('touchStart', at(b.x + 80, b.y + 26))
  await page.waitForTimeout(900)
  await touch('touchMove', at(b.x + 80, b.y - 60))
  await touch('touchMove', at(b.x + 80, b.y + 26))
  await touch('touchEnd')
  await expect(bench).toHaveAttribute('data-approvals', '0')
  await touch('touchStart', at(b.x + 80, b.y + 26))
  await expect(button(page)).toContainText('Let go to approve')
  await touch('touchEnd')
  await expect(bench).toHaveAttribute('data-approvals', '1')
  await expect(bench).toHaveAttribute('data-gesture', 'true')
})

test('a hold at the very edge of the button counts', async ({ page, isMobile }) => {
  test.skip(isMobile, 'a mouse')
  await open(page, '?scene=review&pick=vault')
  await page.waitForTimeout(700)
  const b = (await button(page).boundingBox())!
  await page.mouse.move(b.x + 2, b.y + b.height / 2)
  await page.mouse.down()
  await page.waitForTimeout(400)
  await page.mouse.move(b.x + 2, b.y + b.height / 2 + 1)
  await page.waitForTimeout(500)
  await page.mouse.up()
  await expect(page.getByTestId('strategies-bench')).toHaveAttribute('data-approvals', '1')
})

test('on a phone the second strategy moves down with its stones when the first one opens', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'one column')
  await open(page, '?scene=choose')
  await page.waitForTimeout(1800)
  const during = await card(page, 'vault').evaluate(async (label: HTMLElement) => {
    label.click()
    const at = (q: string) => Number.parseFloat(getComputedStyle(document.querySelector(q)!).translate.split(' ')[1] ?? '0')
    const seen: number[][] = []
    const end = performance.now() + 700
    while (performance.now() < end) {
      await new Promise((r) => requestAnimationFrame(r))
      seen.push([at('[data-card="mix"]'), at('[data-stone="mix-large"]'), at('[data-stone="mix-small"]')])
    }
    return seen
  })
  for (const [words, large, small] of during) expect([large, small]).toEqual([words, words])
  expect(during.some(([y]) => y! > 5 && y! < 100)).toBe(true)
  expect(during.at(-1)![0]).toBeGreaterThan(80)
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
  // Two taps before the first has rendered are one approval, and closing calls it off at once.
  await button(page).evaluate((b: HTMLElement) => (b.click(), b.click()))
  const bench = page.getByTestId('strategies-bench')
  await expect(bench).toHaveAttribute('data-approvals', '1')
  await page.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(bench).toHaveAttribute('data-aborted', '1')
  await expect(stage(page)).toHaveCount(0)
  // Its late answer opens nothing, and the stage opens again as new.
  await page.waitForTimeout(1500)
  await expect(stage(page)).toHaveCount(0)
  await page.getByTestId('strategies-open').click()
  await expect(stage(page)).toHaveAttribute('data-scene', 'intro')
  await page.waitForTimeout(400)
  await expect(stage(page)).toBeVisible()
})

test('the words on their way out stay where they were', async ({ page }) => {
  await open(page)
  const top = () => page.locator('[data-words="intro"] h2').evaluate((h) => Math.round(h.getBoundingClientRect().top))
  await page.waitForTimeout(1200)
  const before = await top()
  const after = await page.getByTestId('strategies-start').evaluate(async (b: HTMLElement) => {
    b.click()
    await new Promise((r) => requestAnimationFrame(r))
    return Math.round(document.querySelector('[data-words="intro"][data-out] h2')!.getBoundingClientRect().top)
  })
  expect(after).toBe(before)
})

test('reduced motion: every scene, and nothing moves', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await open(page)
  await page.getByTestId('strategies-start').click()
  await card(page, 'mix').click()
  expect(await page.evaluate(() => document.getAnimations().length)).toBe(0)
  await page.getByTestId('strategies-continue').click()
  await expect(page.locator('.sg-words')).toHaveCount(1)
  // Nothing to hold: one press approves.
  await button(page).click()
  await expect(button(page)).toHaveText('Waiting for passkey')
  await expect(page.getByRole('heading', { name: 'Done.' })).toBeFocused()
  expect(await page.evaluate(() => document.getAnimations().length)).toBe(0)
  await page.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(stage(page)).toHaveCount(0)
})

for (const [width, height] of [[320, 568], [390, 664], [701, 900], [1280, 648]] as const) {
  test(`${width}x${height}: a vault with a long name fits its sheet, and the actions stay under it`, async ({ page }) => {
    await page.setViewportSize({ width, height })
    for (const pick of ['vault', 'mix']) {
      for (const query of ['', '&unread']) {
        await open(page, `?scene=choose&pick=${pick}&vault=${encodeURIComponent('Somewhere Finance · Steakhouse High Yield Instant USDC Reserve')}${query}`)
        const box = (q: string) => page.locator(q).evaluate((el) => el.getBoundingClientRect().toJSON() as DOMRect)
        // Once it has opened.
        await expect(async () => {
          const [sheet, inner, foot, soon] = [await box('.sg-card[data-on] .sg-sheet'), await box(`[data-sheet="${pick}"]`), await box('.sg-foot'), await box('.sg-soon')]
          expect(inner.bottom, `${pick}${query}`).toBeLessThanOrEqual(sheet.bottom)
          expect(sheet.bottom - inner.bottom).toBeLessThan(16)
          expect(sheet.bottom).toBeLessThanOrEqual(foot.top)
          expect(soon.bottom).toBeLessThanOrEqual(width < 1000 ? foot.top : Infinity)
        }).toPass({ timeout: 10_000 })
      }
    }
  })
}

for (const [width, height] of [[320, 568], [360, 640], [380, 620], [390, 553], [390, 664], [390, 844], [701, 900], [768, 1024], [1024, 768], [1280, 648], [1440, 900]] as const) {
  test(`${width}x${height}: nothing is cut and the way on is in reach`, async ({ page }) => {
    await page.setViewportSize({ width, height })
    for (const [name, query, action] of [
      ['intro', '?scene=intro', 'strategies-start'],
      ['choose', '?scene=choose', 'strategies-continue'],
      ['choose-vault', '?scene=choose&pick=vault', 'strategies-continue'],
      ['choose-mix', '?scene=choose&pick=mix', 'strategies-continue'],
      ['review-vault', '?scene=review&pick=vault', 'strategies-approve'],
      ['review-mix', '?scene=review&pick=mix', 'strategies-approve'],
      ['done', '?scene=done&pick=mix', 'strategies-finish'],
    ] as const) {
      await open(page, query)
      await page.waitForTimeout(900) // the sheet has opened
      const found = await page.evaluate(() => {
        const d = document.querySelector('dialog.sg')!
        const box = (q: string) => d.querySelector(q)?.getBoundingClientRect()
        // Words outside their box, or wider than it. The sheet's height is written in the stylesheet: its words must fit.
        const cut = [...d.querySelectorAll('.sg-card label, .sg-review, .sg-title, .sg-card[data-on] .sg-sheet')].filter((el) => el.scrollWidth > el.clientWidth + 1 || (el.matches('label, .sg-sheet') && el.scrollHeight > el.clientHeight + 1))
        // One thing over the next: the sheets and the strategies to come over the actions, the words of one strategy over the other's.
        const foot = box('.sg-foot')?.top ?? Infinity
        const over = ['.sg-card[data-on] .sg-sheet', '.sg-soon'].filter((q) => (box(q)?.bottom ?? 0) > foot + 1)
        const [vault, mix] = [box('[data-card="vault"]'), box('[data-card="mix"] label')]
        if (vault && mix && vault.right > mix.left + 1 && vault.bottom > mix.top + 1) over.push('vault over mix')
        return { wide: d.scrollWidth - d.clientWidth, cut: cut.map((el) => el.className || el.tagName), over }
      })
      expect(found, name).toEqual({ wide: 0, cut: [], over: [] })
      await expect(page.getByTestId(action), name).toBeInViewport({ ratio: 1 })
      if (SHOTS) {
        await page.waitForTimeout(2600)
        await mkdir(SHOTS, { recursive: true })
        await page.screenshot({ path: join(SHOTS, `${width}x${height}-${name}.png`) })
      }
    }
  })
}
