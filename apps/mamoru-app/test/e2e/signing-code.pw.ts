import { expect, test, type Page, type Route } from '@playwright/test'

// otto/mamoru#632: the signing code is a chunk of its own. These hold its modules back (or fail them) in a browser and check
// what the owner sees: no button drawn off to wake up by itself, a tap kept while the code comes and sent for nobody who has
// left, a failed load said with a retry. Fixture dev server, like signers.pw.ts:
// `MAMORU_FIXTURE_SERVER=1 MAMORU_BASE_URL=http://localhost:<p> bun run e2e signing-code`.
test.skip(process.env.MAMORU_FIXTURE_SERVER !== '1', 'needs the fixture dev server (see the comment at the top)')

const MODULE = (names: string) => new RegExp(`/lib/(${names})\\.ts`)
const calls = (page: Page, name: string) => page.evaluate((n) => (window as unknown as { __fixtureCalls?: Record<string, number> }).__fixtureCalls?.[n] ?? 0, name)
async function hold(page: Page, names: string, ms: number) {
  await page.route(MODULE(names), async (route: Route) => {
    await new Promise((r) => setTimeout(r, ms))
    await route.continue().catch(() => undefined)
  })
}
const credential = (page: Page) => page.addInitScript(() => localStorage.setItem('mamoru.owner.credentialId.acct_fixture_01', 'fixture-credential'))

test('the Security panel opened before its code: a loading line, then every button on (none drawn off to wake up)', async ({ page }) => {
  await credential(page)
  await hold(page, 'account-security|guardian', 8000)
  await page.goto('/?strategies=vault&security=l1&offer')
  await page.getByTestId('security-review').click()
  // The body is not mounted yet: a loading line, and no button of it to be drawn off.
  await expect(page.locator('dialog[open]')).toContainText('Loading')
  await expect(page.getByTestId('security-panel')).toHaveCount(0)
  await expect(page.getByTestId('security-set-up-file')).toBeEnabled({ timeout: 20_000 })
  await expect(page.locator('[data-testid="security-panel"] button.ink-act[disabled]')).toHaveCount(0)
})

test('a code that fails to load says so and offers a reload that works', async ({ page }) => {
  await credential(page)
  let fail = true
  await page.route(MODULE('account-security'), (route) => (fail ? route.abort() : route.continue()))
  await page.goto('/?strategies=vault&security=l1&offer')
  await page.getByTestId('security-review').click()
  await expect(page.getByTestId('security-code-failed')).toContainText('Could not load this step')
  fail = false
  await page.getByTestId('security-code-failed').getByRole('button', { name: 'Reload' }).click()
  await page.getByTestId('security-review').click()
  await expect(page.getByTestId('security-code-failed')).toHaveCount(0)
  await expect(page.getByTestId('security-set-up-file')).toBeEnabled({ timeout: 15_000 })
})

test('a code that takes too long offers the reload, and the panel still opens when it lands', async ({ page }) => {
  await credential(page)
  let land = () => {}
  const held = new Promise<void>((r) => (land = r))
  await page.route(MODULE('account-security'), async (route) => {
    await held
    await route.continue().catch(() => undefined)
  })
  await page.clock.install()
  await page.goto('/?strategies=vault&security=l1&offer')
  await page.getByTestId('security-review').click()
  await expect(page.locator('dialog[open]')).toContainText('Loading')
  await page.clock.runFor(16_000)
  await expect(page.getByTestId('security-code-failed')).toBeVisible()
  land()
  await expect(page.getByTestId('security-panel')).toBeVisible({ timeout: 15_000 })
})

test('the guardian code alone fails: the panel opens, and only the step that needs it says so', async ({ page }) => {
  await credential(page)
  await page.route(MODULE('guardian'), (route) => route.abort())
  await page.goto('/?strategies=vault&security=l1&offer')
  await page.getByTestId('security-review').click()
  await expect(page.getByTestId('security-panel')).toBeVisible()
  await expect(page.getByTestId('security-set-up-file')).toBeEnabled()
  await page.getByTestId('security-use-safe').click()
  await page.getByTestId('security-safe-input').fill('0x1111111111111111111111111111111111111111')
  await page.getByTestId('security-safe-check').click()
  await expect(page.getByTestId('security-panel')).toContainText('Could not load this step')
  await expect(page.getByTestId('security-code-failed')).toHaveCount(0)
})

test('signers: Continue tapped before the code, the dialog closed while it comes: no prepare is sent', async ({ page }) => {
  await credential(page)
  await hold(page, 'signers', 2500)
  await page.goto('/?settings&security=l2')
  await page.getByTestId('settings-button').click()
  await page.getByTestId('signer-wallet').getByTestId('signer-remove').click()
  await page.getByTestId('signer-confirm-input').fill('REMOVE')
  await page.getByTestId('signer-confirm').click()
  // Kept: busy, not a dead button.
  await expect(page.getByTestId('signer-dialog')).toHaveAttribute('data-step', 'busy')
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('signer-dialog')).toHaveCount(0)
  await page.waitForTimeout(4_000)
  expect(await calls(page, 'guardianRemovePrepare')).toBe(0)
  expect(await calls(page, 'signerRemovePrepare')).toBe(0)
})

test('signers: the same tap, the dialog kept open: the prepare is sent once the code is here', async ({ page }) => {
  await credential(page)
  await hold(page, 'signers', 1500)
  await page.goto('/?settings&security=l2')
  await page.getByTestId('settings-button').click()
  await page.getByTestId('signer-wallet').getByTestId('signer-remove').click()
  await page.getByTestId('signer-confirm-input').fill('REMOVE')
  await page.getByTestId('signer-confirm').click()
  await expect(page.getByTestId('signer-dialog')).toHaveAttribute('data-step', 'error', { timeout: 15_000 })
  expect(await calls(page, 'signerRemovePrepare')).toBe(1)
})

test('recovery band: the cancel tapped before the code is kept, busy; once the owner has left, no prepare is sent', async ({ page }) => {
  await credential(page)
  await hold(page, 'account-security', 2500)
  await page.goto('/?security=waiting&recovery=base&renewdue')
  const cancel = page.locator('.sign-band').getByRole('button', { name: 'cancel' })
  await expect(cancel).toBeEnabled()
  await cancel.click()
  await expect(page.getByTestId('recovery-note')).toContainText('Preparing')
  await page.getByTestId('log-out').click()
  await page.waitForTimeout(4_000)
  expect(await calls(page, 'guardianCancelPrepare')).toBe(0)
})

test('signed out: the signing code is never asked for', async ({ page }) => {
  const asked: string[] = []
  page.on('request', (r) => MODULE('account-security|guardian|signers').test(r.url()) && asked.push(r.url()))
  await page.goto('/?visitor&fresh')
  await page.waitForLoadState('networkidle')
  await page.waitForTimeout(4_000)
  expect(asked).toEqual([])
})

for (const width of [320, 360, 375, 390, 412])
 test(`${width} px: the header keeps SETTINGS on the screen beside the BETA tag`, async ({ browser }) => {
  for (const q of ['settings', 'settings&envhint=beta']) {
    const ctx = await browser.newContext({ viewport: { width, height: 640 }, isMobile: true, hasTouch: true })
    const page = await ctx.newPage()
    await page.goto(`/?${q}`)
    const settings = (await page.getByTestId('settings-button').boundingBox())!
    expect(settings.x).toBeGreaterThanOrEqual(0)
    expect(settings.x + settings.width, q).toBeLessThanOrEqual(width)
    await ctx.close()
  }
})
