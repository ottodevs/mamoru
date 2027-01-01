import { expect, test, type Page } from '@playwright/test'

// otto/mamoru#634: the wallet picker over a dialog takes Escape, the finger, the keyboard and Back for itself (lib/sheet.ts).
// Fixture dev server: `MAMORU_FIXTURE_SERVER=1 MAMORU_BASE_URL=http://localhost:<p> bun run e2e over-dialog.pw`.
test.skip(process.env.MAMORU_FIXTURE_SERVER !== '1', 'needs the fixture dev server (see the comment at the top)')

/** The app's own module, as the page has it. */
const LIB = '/src/web/lib/'
const dialog = (page: Page) => page.locator('dialog.xfer[open]')
const pickerUp = (page: Page) => page.evaluate(() => document.querySelector('w3m-modal')?.classList.contains('open') ?? false)

/** The real picker, over Withdraw. Nothing leaves the machine: the relay is a stand-in that takes every message, the rest is refused. */
async function withPicker(page: Page, up = true) {
  const outside = (u: URL) => !['localhost', '127.0.0.1'].includes(u.hostname)
  await page.route(outside, (r) => r.abort())
  await page.routeWebSocket(outside, (ws) =>
    ws.onMessage((m) => {
      const { id, method } = JSON.parse(String(m)) as { id: number; method?: string }
      if (method) ws.send(JSON.stringify({ id, jsonrpc: '2.0', result: method.endsWith('ubscribe') ? 'a'.repeat(64) : true }))
    }),
  )
  // From another tab of the app, so that Back has somewhere to go in it.
  await page.goto('/history?strategies=vault&security=l3')
  await page.locator('a[href="/"]:visible', { hasText: /portfolio/i }).first().click()
  await page.getByRole('button', { name: /^withdraw/i }).first().click()
  await expect(dialog(page)).toBeVisible()
  await page.evaluate(async (lib) => {
    const { connectWalletConnect } = (await import(`${lib}wallet-connect.ts`)) as { connectWalletConnect: (id: string) => Promise<unknown> }
    Object.assign(window, { __ended: '' })
    connectWalletConnect('0'.repeat(32)).catch((e: Error) => Object.assign(window, { __ended: e.message }))
  }, LIB)
  if (up) await expect.poll(() => pickerUp(page), { timeout: 30_000 }).toBe(true)
}
const ended = (page: Page) => page.evaluate(() => (window as { __ended?: string }).__ended)

test('Escape closes the wallet picker and not the dialog under it; Escape again closes the dialog', async ({ page }) => {
  await withPicker(page)
  await page.keyboard.press('Escape')
  await expect.poll(() => pickerUp(page)).toBe(false)
  await expect.poll(() => ended(page)).toMatch(/connection request reset/i)
  await expect(dialog(page)).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog(page)).toHaveCount(0)
})

test('on a phone a finger on the picker and its keyboard leave the dialog in its place, and Back closes the picker first', async ({ page }, info) => {
  test.skip(info.project.name !== 'mobile', 'only where there is a finger')
  await withPicker(page)
  const place = () => page.evaluate(() => { const d = document.querySelector('dialog.xfer[open]'); const s = d && getComputedStyle(d); return s ? [s.transform, s.translate, d.hasAttribute('data-keyboard')] : null })
  const during = await page.evaluate(async () => {
    const m = document.querySelector('w3m-modal')!
    const at = (y: number) => new Touch({ identifier: 1, target: m, clientX: 195, clientY: y })
    const send = (type: string, y: number) => m.dispatchEvent(new TouchEvent(type, { bubbles: true, composed: true, cancelable: true, touches: type === 'touchend' ? [] : [at(y)], changedTouches: [at(y)] }))
    send('touchstart', 300)
    for (let i = 1; i <= 8; i++) {
      await new Promise((done) => setTimeout(done, 30))
      send('touchmove', 300 + i * 45)
    }
    const { transform } = getComputedStyle(document.querySelector('dialog.xfer[open]')!)
    send('touchend', 660)
    return transform
  })
  expect(during).toBe('none')
  await page.evaluate(() => {
    const view = window.visualViewport!
    Object.defineProperty(view, 'height', { configurable: true, get: () => window.innerHeight - 320 })
    view.dispatchEvent(new Event('resize'))
  })
  expect(await place()).toEqual(['none', 'none', false])
  await page.evaluate(() => history.back())
  await expect.poll(() => pickerUp(page)).toBe(false)
  await expect.poll(() => ended(page)).toMatch(/connection request reset/i)
  await expect(dialog(page)).toBeVisible()
  await page.evaluate(() => history.back())
  await expect(dialog(page)).toHaveCount(0)
})

test('the browser asks the dialog to close (Back on Android): the picker goes first', async ({ page }) => {
  await withPicker(page)
  const ask = () => page.evaluate(() => void document.querySelector('dialog.xfer[open]')!.dispatchEvent(new Event('cancel', { cancelable: true })))
  await ask()
  await expect.poll(() => pickerUp(page)).toBe(false)
  await expect.poll(() => ended(page)).toMatch(/connection request reset/i)
  await expect(dialog(page)).toBeVisible()
  await ask()
  await expect(dialog(page)).toHaveCount(0)
})

test('a dialog that closes with the picker over it takes it along, and is itself again when it opens', async ({ page }) => {
  await withPicker(page)
  await page.evaluate(() => document.querySelector<HTMLElement>('dialog.xfer[open] .xfer-close')!.click())
  await expect(dialog(page)).toHaveCount(0)
  await expect.poll(() => pickerUp(page)).toBe(false)
  await expect.poll(() => ended(page)).toMatch(/connection request reset/i)
  await page.getByRole('button', { name: /^withdraw/i }).first().click()
  await expect(dialog(page)).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog(page)).toHaveCount(0)
})

test('a dialog closed before the picker is up: the picker does not come, and nothing waits for it', async ({ page }) => {
  await withPicker(page, false)
  await page.evaluate(() => document.querySelector<HTMLElement>('dialog.xfer[open] .xfer-close')!.click())
  await expect(dialog(page)).toHaveCount(0)
  await expect.poll(() => ended(page), { timeout: 30_000 }).toMatch(/connection request reset/i)
  expect(await pickerUp(page)).toBe(false)
})
