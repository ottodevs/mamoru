import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'

// otto/mamoru#593: on a phone there is no injected wallet; "Add a wallet" opens the WalletConnect picker (wallet list, QR
// code) in place of "No browser wallet found". Runs against the fixture dev server with a WalletConnect project id:
// `VITE_FIXTURES=1 VITE_FIXTURE_GATE=live VITE_WALLETCONNECT_PROJECT_ID=<32 hex> vite --port <p>`, then
// `MAMORU_FIXTURE_SERVER=1 MAMORU_BASE_URL=http://localhost:<p> bun run e2e wallet-signer --project mobile`.
const SHOTS = process.env.MAMORU_SHOTS_DIR

test.skip(process.env.MAMORU_FIXTURE_SERVER !== '1', 'needs the fixture dev server (see the comment at the top)')

test('no injected wallet: Add a wallet opens the WalletConnect picker', async ({ page }) => {
  // The account passkey is known on this device (every add is approved by it), and no wallet is injected.
  await page.addInitScript(() => {
    localStorage.setItem('mamoru.owner.credentialId.acct_fixture_01', 'Y3JlZA')
    delete (window as { ethereum?: unknown }).ethereum
  })
  await page.goto('/?security=l0')
  await page.getByTestId('security-review').first().click()
  const panel = page.locator('dialog[open]')
  await expect(panel.getByTestId('security-add-wallet')).toBeEnabled()
  await expect(panel).not.toContainText('No browser wallet found')

  await panel.getByTestId('security-add-wallet').click()
  // The picker sits inside the open dialog (top layer), so it takes taps.
  const picker = panel.locator('w3m-modal')
  await expect(picker).toHaveCount(1)
  await expect(page.locator('w3m-modal [data-testid="w3m-modal-card"]')).toBeVisible({ timeout: 30_000 })
  await expect(panel).not.toContainText('No browser wallet found')
  if (SHOTS) {
    await mkdir(SHOTS, { recursive: true })
    await page.screenshot({ path: join(SHOTS, `${test.info().project.name}-walletconnect-picker.png`) })
  }
})
