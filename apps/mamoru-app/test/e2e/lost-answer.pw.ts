import { expect, test, type Page } from '@playwright/test'

// otto/mamoru#680: an approval whose answer is lost. Runs against the fixture dev server (never a real account, nothing is
// sent): `VITE_FIXTURES=1 VITE_FIXTURE_GATE=live vite --port <p>`, then
// `MAMORU_FIXTURE_LIVE=1 MAMORU_BASE_URL=http://localhost:<p> bun run e2e lost-answer`.
test.skip(process.env.MAMORU_FIXTURE_LIVE !== '1', 'needs the fixture dev server (see the comment at the top)')

const TO = `0x${'5a7e'.repeat(10)}`

async function passkey(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as { __prompts: number }
    w.__prompts = 0
    const buf = (...b: number[]) => new Uint8Array(b).buffer
    Object.defineProperty(navigator, 'credentials', {
      configurable: true,
      value: { get: () => (w.__prompts++, Promise.resolve({ id: 'Zml4dHVyZQ', rawId: buf(1), response: { authenticatorData: buf(1), clientDataJSON: buf(2), signature: buf(3) } })) },
    })
  })
}
async function withdraw(page: Page, query: string) {
  await passkey(page)
  await page.clock.install()
  await page.goto(query)
  await button(page).click()
  await page.getByPlaceholder('0.00').fill('10')
  await page.getByPlaceholder('0x… or name.eth').fill(TO)
  // The address is read a moment after it is typed.
  await expect(async () => {
    if (!(await page.getByTestId('review').isVisible())) await page.locator('form button[type=submit]').click({ timeout: 1_000 })
    await expect(page.getByTestId('review')).toBeVisible({ timeout: 2_000 })
  }).toPass()
  await page.getByTestId('review').getByRole('button', { name: 'Withdraw with passkey' }).click()
}
async function lose(page: Page, query: string) {
  await withdraw(page, query)
  await expect(page.getByTestId('checking')).toContainText('Mamoru is checking your withdrawal.')
  await expect(page.getByTestId('checking')).toContainText('10.00 USDC')
}
const close = (page: Page) => page.getByTestId('checking').getByRole('button', { name: 'Close' }).click()
const button = (page: Page) => page.getByRole('button', { name: 'Withdraw', exact: true }).locator('visible=true').first()
const prompts = (page: Page) => page.evaluate(() => (window as unknown as { __prompts: number }).__prompts)
const note = (page: Page) => page.getByTestId('lost-note')

test('it was taken: Withdraw waits, one line says so, and the history ends it', async ({ page }) => {
  await lose(page, '/?dashboard=v7&lost=landed')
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

test('closed while it is being sent: Withdraw waits for it, and nothing can be sent twice', async ({ page }) => {
  await withdraw(page, '/?dashboard=v7&lost=landed&slowly')
  await expect.poll(() => prompts(page)).toBe(1)
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('review')).toHaveCount(0)
  await expect(button(page)).toBeDisabled()
  await expect(note(page)).toHaveCount(0)
  await page.clock.fastForward(30_000)
  await expect(button(page)).toBeDisabled()
  // It is in the history long before its answer is known to be lost: from then on it is looked for.
  await page.clock.fastForward(40_000)
  await page.clock.fastForward(5_000)
  await expect(button(page)).toBeEnabled()
  await expect(note(page)).toHaveCount(0)
  expect(await prompts(page)).toBe(1)
})

test('locked and opened again: it is still looked for, and how much it was is gone', async ({ page }) => {
  await lose(page, '/?dashboard=v7&settings&lost=never')
  await close(page)
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('button', { name: 'Lock', exact: true }).click()
  await expect(note(page)).toHaveCount(0)
  await page.getByRole('button', { name: /unlock/i }).click()
  await expect(note(page)).toHaveText(/^Mamoru is checking your withdrawal\.\s*\d\d:\d\d$/)
  await expect(button(page)).toBeDisabled()
  await page.clock.fastForward(370_000)
  await page.clock.fastForward(5_000)
  await expect(note(page)).toContainText('Your withdrawal was not sent. Your money is still in your account.')
  await expect(button(page)).toBeEnabled()
})

test('one notice at a time: what can wait is not above the line, and comes back after it', async ({ page }) => {
  const band = page.getByTestId('security-note')
  await withdraw(page, '/?strategies=vault&security=l0&lost=never')
  await expect(page.getByTestId('checking')).toBeVisible()
  await expect(band).toHaveCount(1)
  await close(page)
  await expect(note(page)).toContainText('Mamoru is checking your withdrawal.')
  await expect(band).toHaveCount(0)
  await page.clock.fastForward(370_000)
  await page.clock.fastForward(5_000)
  await expect(note(page)).toContainText('Your withdrawal was not sent.')
  await expect(band).toHaveCount(0)
  await note(page).getByRole('button', { name: 'Close' }).click()
  await expect(band).toBeVisible()
})

test('it never arrived: said once it is known, and only then can it be approved again', async ({ page }) => {
  await lose(page, '/?dashboard=v7&lost=never')
  await page.getByTestId('checking').getByRole('button', { name: 'Close' }).click()
  // The page's clock also runs by itself: a slow machine must not reach the six minutes here.
  for (let i = 0; i < 4; i++) {
    await page.clock.fastForward(60_000)
    await expect(note(page)).toContainText('Mamoru is checking your withdrawal.')
    await expect(button(page)).toBeDisabled()
  }
  await page.clock.fastForward(130_000)
  await page.clock.fastForward(5_000)
  await expect(note(page)).toContainText('Your withdrawal was not sent. Your 10.00 USDC are still in your account.')
  await expect(button(page)).toBeEnabled()
  await note(page).getByRole('button', { name: 'Approve again' }).click()
  await expect(note(page)).toHaveCount(0)
  await expect(page.getByPlaceholder('0.00')).toBeVisible()
  expect(await prompts(page)).toBe(1)
})

test('the dialog left open says what came of it', async ({ page }) => {
  await lose(page, '/?dashboard=v7&lost=never')
  await page.clock.fastForward(370_000)
  await page.clock.fastForward(5_000)
  await expect(page.getByRole('dialog')).toContainText('Your withdrawal was not sent.')
  await expect(page.getByPlaceholder('0.00')).toHaveValue('10')
  await expect(note(page)).toHaveCount(0)
})

test('loaded again: the line and the button are as they were, and it ends by itself', async ({ page }) => {
  await lose(page, '/?dashboard=v7&lost=landed')
  await page.reload()
  await expect(note(page)).toHaveText(/Mamoru is checking your withdrawal\.\s*10\.00 USDC · \d\d:\d\d/)
  await expect(button(page)).toBeDisabled()
  await page.clock.fastForward(12_000)
  await expect(note(page)).toHaveCount(0)
  await expect(button(page)).toBeEnabled()
})

test('another tab has the same line and waits, and it ends in both', async ({ page, context }) => {
  await lose(page, '/?dashboard=v7&lost=landed')
  await close(page)
  const second = await context.newPage()
  await second.goto('/?dashboard=v7&lost=landed')
  await expect(note(second)).toContainText('Mamoru is checking your withdrawal.')
  await expect(button(second)).toBeDisabled()
  await page.clock.fastForward(12_000)
  await expect(note(page)).toHaveCount(0)
  await expect(note(second)).toHaveCount(0)
  await expect(button(second)).toBeEnabled()
})

test('it was taken and did not go through: one line says so, and it can be approved again', async ({ page }) => {
  await lose(page, '/?dashboard=v7&lost=failed')
  await close(page)
  await page.clock.fastForward(12_000)
  await expect(note(page)).toHaveCount(0)
  await expect(page.getByTestId('retry-note')).toHaveCount(1)
  await expect(page.getByTestId('retry-note')).toContainText('Withdrawal needs another approval')
  await expect(button(page)).toBeEnabled()
})

test('the same with the dialog open, or answered at once: never "Sent"', async ({ page }) => {
  await lose(page, '/?dashboard=v7&lost=failed')
  await page.clock.fastForward(12_000)
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText('Withdrawal needs another approval')
  await expect(dialog).not.toContainText(/sent/i)
  await expect(page.getByPlaceholder('0.00')).toHaveValue('10')
  // Said once: by the dialog, and by Home once it is closed.
  await expect(page.getByTestId('retry-note')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('retry-note')).toHaveCount(1)
  await withdraw(page, '/?dashboard=v7&sent=failed')
  await expect(dialog).toContainText('Withdrawal needs another approval')
  await expect(dialog).not.toContainText(/sent/i)
})

test('a renewal that did not go through is said where it is approved again, and nowhere else', async ({ page }) => {
  await passkey(page)
  await page.goto('/?security=l2&renewdue&sent=failed')
  // It opens by itself when it is due.
  const dialog = page.getByTestId('renew-dialog')
  await dialog.locator('button.cta').click()
  await expect(dialog.locator('button.cta')).toHaveText('Approve with passkey')
  await dialog.locator('button.cta').click()
  await expect(dialog).toContainText('Renewal needs another approval')
  await expect(page.getByTestId('retry-note')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('retry-note')).toContainText('Renewal needs another approval')
})

test('the line that says it was not sent can be closed, and stays closed', async ({ page }) => {
  await lose(page, '/?dashboard=v7&lost=never')
  await close(page)
  await page.clock.fastForward(370_000)
  await page.clock.fastForward(5_000)
  await expect(note(page)).toContainText('Your withdrawal was not sent.')
  await note(page).getByRole('button', { name: 'Close' }).click()
  await expect(note(page)).toHaveCount(0)
  await page.reload()
  await expect(button(page)).toBeEnabled()
  await expect(note(page)).toHaveCount(0)
})

test('leaving Monad: a step that is looked for waits in its screen, and Home does not offer it meanwhile', async ({ page }) => {
  await passkey(page)
  await page.clock.install()
  await page.goto('/?leavemonad&lost=never')
  await page.getByTestId('leave-monad').getByRole('button').click()
  const step = page.getByTestId('leave-approve-return-home')
  await expect(step).toBeEnabled()
  await step.click()
  await expect(step).toHaveText('Checking')
  await expect(step).toBeDisabled()
  await expect(note(page)).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(note(page)).toContainText('Mamoru is checking your move from Monad.')
  await expect(page.getByTestId('leave-monad')).toHaveCount(0)
  await page.reload()
  await expect(note(page)).toContainText('Mamoru is checking your move from Monad.')
  await expect(page.getByTestId('leave-monad')).toHaveCount(0)
})

test('the move from Ethereum: its button waits, also after the page is loaded again', async ({ page }) => {
  await passkey(page)
  await page.clock.install()
  await page.goto('/?wrongchain&lost=never')
  const move = page.getByTestId('bridge-out')
  await move.getByRole('button').click()
  await move.getByRole('button', { name: 'Approve' }).click()
  await expect(move.getByRole('button')).toHaveText('Checking')
  await page.reload()
  await expect(move.getByRole('button')).toHaveText('Checking')
  await expect(move.getByRole('button')).toBeDisabled()
  await page.clock.fastForward(370_000)
  await page.clock.fastForward(5_000)
  await expect(move).toContainText('It was not sent. Nothing moved.')
  await expect(move.getByRole('button')).toBeEnabled()
})
