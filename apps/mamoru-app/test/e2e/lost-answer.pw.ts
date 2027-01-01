import { expect, test, type Page } from '@playwright/test'

// otto/mamoru#680: a withdrawal whose answer is lost. Runs against the fixture dev server (never a real account, nothing is
// sent): `VITE_FIXTURES=1 VITE_FIXTURE_GATE=live vite --port <p>`, then
// `MAMORU_FIXTURE_LIVE=1 MAMORU_BASE_URL=http://localhost:<p> bun run e2e lost-answer`.
test.skip(process.env.MAMORU_FIXTURE_LIVE !== '1', 'needs the fixture dev server (see the comment at the top)')

const TO = `0x${'5a7e'.repeat(10)}`

async function withdraw(page: Page, query: string) {
  await page.addInitScript(() => {
    const w = window as unknown as { __prompts: number }
    w.__prompts = 0
    const buf = (...b: number[]) => new Uint8Array(b).buffer
    Object.defineProperty(navigator, 'credentials', {
      configurable: true,
      value: { get: () => (w.__prompts++, Promise.resolve({ id: 'Zml4dHVyZQ', rawId: buf(1), response: { authenticatorData: buf(1), clientDataJSON: buf(2), signature: buf(3) } })) },
    })
  })
  await page.clock.install()
  await page.goto(query)
  await button(page).click()
  await page.getByPlaceholder('0.00').fill('10')
  await page.getByPlaceholder('0x… or name.eth').fill(TO)
  // The address is read a moment after it is typed.
  await expect(async () => {
    await page.locator('form button[type=submit]').click({ timeout: 1_000 })
    await expect(page.getByTestId('review')).toBeVisible({ timeout: 2_000 })
  }).toPass()
  await page.getByTestId('review').getByRole('button', { name: 'Withdraw with passkey' }).click()
  await expect(page.getByTestId('checking')).toContainText('Mamoru is checking your withdrawal.')
  await expect(page.getByTestId('checking')).toContainText('10.00 USDC')
}
const button = (page: Page) => page.getByRole('button', { name: 'Withdraw', exact: true }).locator('visible=true').first()
const prompts = (page: Page) => page.evaluate(() => (window as unknown as { __prompts: number }).__prompts)
const note = (page: Page) => page.getByTestId('lost-note')

test('it was taken: Withdraw waits, one line says so, and the history ends it', async ({ page }) => {
  await withdraw(page, '/?dashboard=v7&lost=landed')
  // Said in the dialog, and only there while it is open.
  await expect(note(page)).toHaveCount(0)
  await page.getByTestId('checking').getByRole('button', { name: 'Close' }).click()
  await expect(note(page)).toHaveText(/Mamoru is checking your withdrawal\.\s*10\.00 USDC · \d\d:\d\d/)
  await expect(button(page)).toBeDisabled()
  await expect(page.locator('body')).not.toContainText(/nothing was sent|try again/i)
  await page.clock.fastForward(12_000)
  await expect(note(page)).toHaveCount(0)
  expect(await prompts(page)).toBe(1)
})

test('it never arrived: said once it is known, and only then can it be approved again', async ({ page }) => {
  await withdraw(page, '/?dashboard=v7&lost=never')
  await page.getByTestId('checking').getByRole('button', { name: 'Close' }).click()
  for (let i = 0; i < 5; i++) {
    await page.clock.fastForward(60_000)
    await expect(note(page)).toContainText('Mamoru is checking your withdrawal.')
    await expect(button(page)).toBeDisabled()
  }
  await page.clock.fastForward(70_000)
  await page.clock.fastForward(5_000)
  await expect(note(page)).toContainText('Your withdrawal was not sent. Your 10.00 USDC are still in your account.')
  await expect(button(page)).toBeEnabled()
  await note(page).getByRole('button', { name: 'Approve again' }).click()
  await expect(note(page)).toHaveCount(0)
  await expect(page.getByPlaceholder('0.00')).toBeVisible()
  expect(await prompts(page)).toBe(1)
})

test('the dialog left open says what came of it', async ({ page }) => {
  await withdraw(page, '/?dashboard=v7&lost=never')
  await page.clock.fastForward(370_000)
  await page.clock.fastForward(5_000)
  await expect(page.getByRole('dialog')).toContainText('Your withdrawal was not sent.')
  await expect(page.getByPlaceholder('0.00')).toHaveValue('10')
  await expect(note(page)).toHaveCount(0)
})
