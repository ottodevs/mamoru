import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'

// otto/mamoru#519 (Ot, 7 Dec): "vs. idle USDC" on one line, only the token word opens the list of benchmarks. Switching
// never moves anything (the line keeps one width for every token), nothing overflows, and the keyboard works: arrows,
// Home/End, Escape, focus back on the token. Runs against the fixture dev server:
// `VITE_FIXTURES=1 VITE_FIXTURE_GATE=live vite --port <p>`, then
// `MAMORU_FIXTURE_SERVER=1 MAMORU_BASE_URL=http://localhost:<p> bun run e2e vs-bench-picker`.
const SHOTS = process.env.MAMORU_SHOTS_DIR

test.skip(process.env.MAMORU_FIXTURE_SERVER !== '1', 'needs the fixture dev server (see the comment at the top)')

test('the token picker: one width for every token, keyboard and focus', async ({ page }) => {
  await page.goto('/?bench')
  const line = page.getByTestId('vs-bench-line')
  const token = page.getByTestId('vs-bench')
  await expect(token).toBeVisible()
  await line.scrollIntoViewIfNeeded()
  const box = () => line.evaluate((el) => ({ w: el.getBoundingClientRect().width, over: el.scrollWidth > el.clientWidth, page: document.documentElement.scrollWidth > innerWidth }))
  const pillY = () => page.locator('.tr-pw').first().evaluate((el) => el.getBoundingClientRect().top + window.scrollY)

  const widths: number[] = []
  const ys: number[] = []
  for (const t of ['USDC', 'ETH', 'BTC']) {
    if ((await token.getAttribute('data-value')) !== t) {
      await token.click()
      await page.getByTestId(`vs-bench-${t}`).click()
      await expect(token).toBeFocused()
    }
    await expect(token).toHaveAttribute('data-value', t)
    await expect(token).toHaveAttribute('aria-expanded', 'false')
    const b = await box()
    expect(b.over).toBe(false)
    expect(b.page).toBe(false)
    widths.push(b.w)
    ys.push(await pillY())
    if (SHOTS) {
      await mkdir(SHOTS, { recursive: true })
      await token.click()
      await page.screenshot({ path: join(SHOTS, `${test.info().project.name}-${t}-open.png`) })
      await page.keyboard.press('Escape')
    }
  }
  expect(new Set(widths).size).toBe(1)
  expect(ys, JSON.stringify({ widths, ys })).toEqual([ys[0]!, ys[0]!, ys[0]!])

  // Keyboard: ArrowDown opens on the chosen one; arrows wrap; Escape closes and gives the focus back.
  await token.focus()
  await page.keyboard.press('ArrowDown')
  await expect(token).toHaveAttribute('aria-expanded', 'true')
  await expect(page.getByTestId('vs-bench-BTC')).toBeFocused()
  await page.keyboard.press('Home')
  await expect(page.getByTestId('vs-bench-USDC')).toBeFocused()
  await page.keyboard.press('ArrowUp')
  await expect(page.locator('[data-testid="vs-bench-menu"] [role="menuitemradio"]').last()).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('vs-bench-menu')).toHaveCount(0)
  await expect(token).toBeFocused()
  await expect(token).toHaveAttribute('data-value', 'BTC')

  // A click outside closes it without picking.
  await token.click()
  await page.mouse.click(5, 5)
  await expect(page.getByTestId('vs-bench-menu')).toHaveCount(0)
  await expect(token).toHaveAttribute('data-value', 'BTC')
})
