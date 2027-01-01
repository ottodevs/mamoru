import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'

// otto/mamoru#594: Settings > Security > Signers, in a browser at 390 and 1280 px. A removal the account rule refuses
// says why and offers to add a signer first; an allowed one warns what changes, and its Continue stays off until the
// owner types REMOVE. Runs against the fixture dev server (nothing is sent: the fixture refuses every send):
// `VITE_FIXTURES=1 VITE_FIXTURE_GATE=live vite --port <p>`, then
// `MAMORU_FIXTURE_SERVER=1 MAMORU_BASE_URL=http://localhost:<p> bun run e2e signers --project desktop`.
const SHOTS = process.env.MAMORU_SHOTS_DIR

test.skip(process.env.MAMORU_FIXTURE_SERVER !== '1', 'needs the fixture dev server (see the comment at the top)')

async function openSigners(page: Page, security: string, width: number) {
  await page.setViewportSize({ width, height: width < 500 ? 844 : 900 })
  // The account's passkey is known on this device (the dialog's approve needs it).
  await page.addInitScript(() => localStorage.setItem('mamoru.owner.credentialId.acct_fixture_01', 'fixture-credential'))
  await page.goto(`/?settings&security=${security}`)
  await page.getByTestId('settings-button').click()
  await expect(page.getByTestId('signers')).toBeVisible()
}

async function shot(page: Page, name: string) {
  if (!SHOTS) return
  // The dialog's open transition settles first.
  await page.waitForTimeout(400)
  await mkdir(SHOTS, { recursive: true })
  await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: false })
}

async function noOverflow(page: Page) {
  const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
  expect(over).toBeLessThanOrEqual(0)
}

for (const width of [390, 1280]) {
  test(`signers at ${width}: the list, a refused removal, a removal that needs REMOVE typed`, async ({ page }) => {
    // l1: the passkey and a wallet, no recovery file: removing the wallet would leave one way in.
    await openSigners(page, 'l1', width)
    await expect(page.getByTestId('signer-passkey')).toHaveCount(1)
    await expect(page.locator('[data-primary] [data-testid="signer-remove"]')).toHaveCount(0)
    await noOverflow(page)
    await shot(page, `${width}-list`)
    await page.getByTestId('signer-wallet').getByTestId('signer-remove').click()
    const dialog = page.getByTestId('signer-dialog')
    await expect(dialog).toHaveAttribute('data-step', 'refused')
    await expect(dialog).toContainText('Add another signer first')
    await expect(page.getByTestId('signer-add-first')).toBeVisible()
    await noOverflow(page)
    await shot(page, `${width}-refused`)

    // l2: a wallet and the recovery file: the wallet can go, after the warning and REMOVE typed.
    await openSigners(page, 'l2', width)
    await expect(page.getByTestId('signer-recovery-file')).toHaveCount(1)
    await page.getByTestId('signer-wallet').getByTestId('signer-remove').click()
    await expect(dialog).toHaveAttribute('data-step', 'confirm')
    await expect(dialog).toContainText('will no longer be able to approve anything')
    await expect(dialog).toContainText('keeps one way to sign and a recovery method')
    const go = page.getByTestId('signer-confirm')
    await expect(go).toBeDisabled()
    await page.getByTestId('signer-confirm-input').fill('remov')
    await expect(go).toBeDisabled()
    await shot(page, `${width}-confirm`)
    await page.getByTestId('signer-confirm-input').fill('REMOVE')
    await expect(go).toBeEnabled()
    await noOverflow(page)
    await shot(page, `${width}-confirm-typed`)
    // The fixture sends nothing: the prepare is refused and its line says so.
    await go.click()
    await expect(dialog).toHaveAttribute('data-step', 'steps')
    await expect(dialog.getByTestId('approval-step-8453').getByRole('alert')).toBeVisible()
    await shot(page, `${width}-error`)
    // Keep it: nothing changed, the list is as it was.
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('signer-dialog')).toHaveCount(0)
  })
}

for (const width of [390, 1280]) {
  test(`otto/mamoru#636 at ${width}: with a second signer on, the panel offers another one`, async ({ page }) => {
    await openSigners(page, 'l1', width)
    await page.getByTestId('settings-security').click()
    await page.getByTestId('ink-step-second-signer').getByRole('button').click()
    const step = page.locator('dialog[open]')
    await expect(step.getByTestId('security-another-signer')).toContainText('your level stays the same')
    await expect(step.getByTestId('security-add-passkey')).toBeEnabled()
    await noOverflow(page)
    await shot(page, `another-signer-${width}`)
  })
}

test('otto/mamoru#636: while another network cannot be asked, the panel offers to ask again and no other signer', async ({ page }) => {
  await openSigners(page, 'l1&followfails', 1280)
  await page.getByTestId('settings-security').click()
  await page.getByTestId('ink-step-second-signer').getByRole('button').click()
  const step = page.locator('dialog[open]')
  await expect(step).toContainText('could not check your other networks')
  await expect(step.getByTestId('security-follow-retry')).toBeEnabled()
  await expect(step.getByTestId('security-add-passkey')).toHaveCount(0)
})

test('otto/mamoru#675: a network with other signers than Base says so with the way to support, and nothing to ask again', async ({ page }) => {
  await openSigners(page, 'l1&followdiffers', 390)
  await page.getByTestId('settings-security').click()
  await page.getByTestId('ink-step-second-signer').getByRole('button').click()
  const step = page.locator('dialog[open]')
  await expect(step.getByTestId('security-follow-diverged')).toHaveText('Your signers on Ethereum are not the ones on Base. No other signer can be added until this is solved.')
  await expect(step.getByRole('link', { name: 'Contact support' })).toBeVisible()
  await expect(step.getByTestId('security-follow-retry')).toHaveCount(0)
  await expect(step.getByTestId('security-add-passkey')).toHaveCount(0)
  await noOverflow(page)
  await shot(page, 'other-signers-there-390')
})

test('otto/mamoru#636: once asked again and nothing is left, the panel offers another signer and does not say one was added', async ({ page }) => {
  await openSigners(page, 'l1&offer&followfails&followfailsonce', 1280)
  await page.getByTestId('settings-security').click()
  const step = page.locator('dialog[open]')
  // An action on another step in between (the fixture refuses it) loses nothing of it.
  await step.getByTestId('ink-step-recovery-file').getByRole('button').click()
  await step.getByTestId('security-use-safe').click()
  await step.locator('#sec-safe').fill('0x' + '12'.repeat(20))
  await step.getByTestId('security-safe-check').click()
  await expect(step.getByRole('alert')).toBeVisible()
  await step.getByTestId('ink-step-second-signer').getByRole('button').click()
  await expect(step.getByTestId('security-follow-retry')).toBeEnabled()
  await page.evaluate(() => void ((globalThis as { followAnswers?: boolean }).followAnswers = true))
  await step.getByTestId('security-follow-retry').click()
  await expect(step.getByTestId('security-add-passkey')).toBeEnabled()
  await expect(step).not.toContainText('added on')
})

test('otto/mamoru#636: an add refused because another network is behind keeps the way to it, and then offers the add again', async ({ page }) => {
  await page.addInitScript(() => {
    const provider = { request: ({ method }: { method: string }) => Promise.resolve(method === 'personal_sign' ? `0x${'11'.repeat(65)}` : ['0x1111111111111111111111111111111111111111']) }
    const announce = () => window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: { info: { uuid: 'fixture', name: 'Fixture', icon: '', rdns: 'test.fixture' }, provider } }))
    window.addEventListener('eip6963:requestProvider', announce)
  })
  await openSigners(page, 'l1&offer&behind', 1280)
  await page.getByTestId('settings-security').click()
  const step = page.locator('dialog[open]')
  await step.getByTestId('ink-step-second-signer').getByRole('button').click()
  await step.getByTestId('security-add-wallet').click()
  await step.getByTestId('approval-press').click()
  // That network first: its line, why, and that it could not be asked just now.
  await expect(step.getByTestId('approval-step-1')).toHaveAttribute('aria-current', 'step')
  await expect(step.getByTestId('approval-step-create')).toHaveCount(0)
  await expect(step.getByTestId('security-add-wallet')).toHaveCount(0)
  // An action on another step in between loses nothing of it.
  await step.getByTestId('ink-step-recovery-file').getByRole('button').click()
  await step.getByTestId('security-use-safe').click()
  await step.locator('#sec-safe').fill('0x' + '12'.repeat(20))
  await step.getByTestId('security-safe-check').click()
  await expect(step.getByRole('alert')).toBeVisible()
  await step.getByTestId('ink-step-second-signer').getByRole('button').click()
  await expect(step.getByTestId('approval-step-1')).toHaveAttribute('aria-current', 'step')
  // Asked again with nothing left: the add goes on where it was, and nothing says one was added.
  await step.getByTestId('approval-press').click()
  await expect(step.getByTestId('approval-step-create')).toHaveAttribute('aria-current', 'step')
  await expect(step.getByTestId('approval-press')).toHaveText('Connect wallet')
  await expect(step).not.toContainText('added on')
})
