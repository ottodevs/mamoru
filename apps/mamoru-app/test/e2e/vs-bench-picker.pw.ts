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
    // Its picture is still leaving (lib/pop.ts).
    await expect(page.locator('.tr-bmenu')).toHaveCount(0)
    const b = await box()
    expect(b.over).toBe(false)
    expect(b.page).toBe(false)
    widths.push(b.w)
    ys.push(await pillY())
    // Open: the list stays inside the viewport and the line does not move.
    await token.click()
    const menu = await page.getByTestId('vs-bench-menu').evaluate((el) => {
      const r = el.getBoundingClientRect()
      // The chosen row's token text starts where the token word does; rows are the token alone.
      const chosen = el.querySelector('[aria-checked="true"]')!
      const range = document.createRange()
      range.selectNodeContents(chosen)
      const textX = [...range.getClientRects()].filter((x) => x.width > 0).at(-1)!.x
      const tokX = document.querySelector('.tr-bench .tok')!.getBoundingClientRect().x
      const labels = [...el.querySelectorAll('[role="menuitemradio"]')].map((b) => (b as HTMLElement).innerText.replace('✓', '').trim())
      return r.left >= 0 && r.right <= innerWidth && document.documentElement.scrollWidth <= innerWidth && Math.abs(textX - tokX) < 0.5 && labels.every((l) => /^(USDC|ETH|BTC|MIX)$/.test(l))
    })
    expect(menu).toBe(true)
    expect((await box()).w).toBe(b.w)
    if (SHOTS) {
      await mkdir(SHOTS, { recursive: true })
      await page.screenshot({ path: join(SHOTS, `${test.info().project.name}-${t}-open.png`) })
    }
    await page.keyboard.press('Escape')
    await expect(token).toBeFocused()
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

  // End, then Enter picks; Tab from inside the list closes it and moves on from the token, not from the page top.
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('End')
  await page.keyboard.press('Enter')
  const last = await token.getAttribute('data-value')
  expect(last).not.toBe('BTC')
  await token.focus()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Tab')
  await expect(page.getByTestId('vs-bench-menu')).toHaveCount(0)
  const after = await page.evaluate(() => {
    const a = document.activeElement
    const t = document.querySelector('[data-testid="vs-bench"]')!
    return !!a && a !== document.body && !!(t.compareDocumentPosition(a) & Node.DOCUMENT_POSITION_FOLLOWING)
  })
  expect(after).toBe(true)
  await token.click()
  await page.getByTestId('vs-bench-BTC').click()

  // A click outside closes it without picking.
  await token.click()
  await page.mouse.click(5, 5)
  await expect(page.getByTestId('vs-bench-menu')).toHaveCount(0)
  await expect(token).toHaveAttribute('data-value', 'BTC')
})
