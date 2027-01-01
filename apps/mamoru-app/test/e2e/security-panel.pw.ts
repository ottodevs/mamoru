import { expect, test, type Page } from '@playwright/test'

// otto/mamoru#616: the Security panel in a browser: the steps, the tick that ends them and the seal. Runs against the fixture
// dev server, like responsive.pw.ts, with a graphics context or without one (ink-ladder.pw.ts compares the two pictures).
test.skip(process.env.MAMORU_FIXTURE_SERVER !== '1', 'needs the fixture dev server (see responsive.pw.ts)')

const panel = (page: Page) => page.getByTestId('security-panel')
const level = (page: Page) => page.getByTestId('security-level')
const done = (page: Page) => page.locator('[data-testid^="ink-step-"][data-done="true"]')
async function open(page: Page, query: string): Promise<void> {
  await page.goto(`/?strategies=vault&${query}`)
  await page.getByTestId('security-review').click()
  await expect(panel(page)).toBeVisible()
}

for (const [name, contextOff] of [['with WebGL', false], ['without WebGL', true]] as const)
  test(`the last step ends in Fortified and the seal, and can be taken back (${name})`, async ({ page }) => {
    if (contextOff)
      await page.addInitScript(() => {
        const get = HTMLCanvasElement.prototype.getContext
        HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, kind: string, ...rest: unknown[]) {
          return kind.startsWith('webgl') ? null : (get as (...a: unknown[]) => unknown).call(this, kind, ...rest)
        } as typeof get
      })
    await open(page, 'security=l2&offer')
    await expect(level(page)).toHaveText('Protected')
    await expect(done(page)).toHaveCount(3)
    await expect(page.getByTestId('ink-seal')).toBeHidden()
    await page.locator('.ink-tick').click()
    await expect(done(page)).toHaveCount(4)
    await expect(level(page)).toHaveText('Fortified', { timeout: 15_000 })
    await expect(page.getByTestId('ink-seal')).toBeVisible({ timeout: 15_000 })
    // The mark is printed, not an empty square.
    await expect.poll(() => page.getByTestId('ink-seal').locator('canvas').evaluate((c: HTMLCanvasElement) => c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data.some((v, i) => i % 4 === 3 && v > 120)), { timeout: 40_000 }).toBe(true)
    await page.locator('.ink-tick').click()
    await expect(level(page)).toHaveText('Protected')
    await expect(page.getByTestId('ink-seal')).toBeHidden()
  })

test('one step at a time, in any order; Escape closes it', async ({ page }) => {
  await open(page, 'security=l1&offer')
  await expect(page.getByTestId('security-item-recovery-file')).toBeVisible()
  await page.getByTestId('ink-step-passkey-backup').getByRole('button').click()
  await expect(page.getByTestId('security-item-recovery-file')).toHaveCount(0)
  await expect(panel(page)).toContainText('Your level rises once you add a recovery method.')
  await page.locator('.ink-tick').click()
  // The segment fills; the name waits for the recovery, which comes next.
  await expect(done(page)).toHaveCount(3)
  await expect(level(page)).toHaveText('Basic')
  await expect(page.getByTestId('security-item-recovery-file')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(panel(page)).toHaveCount(0)
})

test('a recovery someone started holds the band alone: no signature is asked for beside it, nor over it', async ({ page }) => {
  // The same account with no recovery is asked for its signature, in the band and in the dialog that opens by itself.
  await page.goto('/?security=l2&renewdue')
  await expect(page.locator('.sign-band')).toHaveCount(1)
  await expect(page.locator('dialog[open]')).toHaveCount(1)
  await page.goto('/?security=waiting&recovery=base&renewdue')
  await expect(page.getByTestId('recovery-note')).toBeVisible()
  await expect(page.getByText('Total value')).toBeVisible()
  await page.waitForLoadState('networkidle')
  // The recovery is a band of the same format (otto/mamoru#497), and the only one.
  await expect(page.locator('.sign-band')).toHaveCount(1)
  await expect(page.locator('.sign-band').getByRole('button', { name: 'cancel' })).toHaveCount(1)
  await expect(page.locator('dialog[open]')).toHaveCount(0)
})

// otto/mamoru#632: the signing code is asked for while the app is idle, before the panel is opened, so no button of it is
// drawn off waiting for its own code.
test('the signing code arrives before the panel is opened', async ({ page }) => {
  const asked: string[] = []
  page.on('request', (r) => {
    if (/\/lib\/(account-security|guardian|signers)\.ts|\/(account-security|guardian|signers)-[\w-]+\.js/.test(r.url())) asked.push(r.url())
  })
  await page.goto('/?strategies=vault&security=l1&offer')
  await expect(page.getByTestId('security-review')).toBeVisible()
  await expect.poll(() => asked.length, { timeout: 15_000 }).toBeGreaterThanOrEqual(2)
  await page.getByTestId('security-review').click()
  await expect(panel(page)).toBeVisible()
})
