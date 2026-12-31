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
  await page.goto('/?strategies=vault&security=l0')
  await page.getByTestId('security-review').first().click()
  const panel = page.locator('dialog[open]')
  await expect(panel.getByTestId('security-add-wallet')).toBeEnabled()
  await expect(panel).not.toContainText('No browser wallet found')

  await panel.getByTestId('security-add-wallet').click()
  await panel.getByTestId('approval-press').click()
  // The picker sits inside the open dialog (top layer), so it takes taps.
  const picker = panel.locator('w3m-modal')
  await expect(picker).toHaveCount(1)
  await expect(page.locator('w3m-modal [data-testid="w3m-modal-card"]')).toBeVisible({ timeout: 30_000 })
  await expect(panel).not.toContainText('No browser wallet found')
  if (SHOTS) {
    await mkdir(SHOTS, { recursive: true })
    await page.screenshot({ path: join(SHOTS, `${test.info().project.name}-walletconnect-picker.png`) })
  }

  // Esc closes the picker only: the Security panel stays open, and says no wallet was connected.
  await page.keyboard.press('Escape')
  await expect(page.locator('w3m-modal [data-testid="w3m-modal-card"]')).toBeHidden()
  await expect(page.locator('dialog[open]')).toHaveCount(1)
  await expect(panel).toContainText('No wallet connected.')
})

test('the panel closed while the picker loads, or under it: no picker stays on the page, and the panel opens on its buttons', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('mamoru.owner.credentialId.acct_fixture_01', 'Y3JlZA')
    delete (window as { ethereum?: unknown }).ethereum
  })
  let load = () => {}
  const loading = new Promise<void>((done) => (load = done))
  await page.route('**/src/web/lib/wallet-connect.ts*', async (r) => (await loading, r.continue()))
  await page.goto('/?strategies=vault&security=l0')
  const panel = page.locator('dialog[open]')
  const card = page.locator('w3m-modal [data-testid="w3m-modal-card"]')
  const connect = async () => {
    await page.getByTestId('security-review').first().click()
    await expect(panel).not.toContainText('No wallet connected.')
    await panel.getByTestId('security-add-wallet').click()
    await panel.getByTestId('approval-press').click()
  }
  await connect()
  await page.keyboard.press('Escape')
  await expect(panel).toHaveCount(0)
  const code = page.waitForResponse((r) => r.url().includes('/src/web/lib/wallet-connect.ts'))
  load()
  await code
  await page.waitForTimeout(3000)
  await expect(page.locator('w3m-modal.open')).toHaveCount(0)

  await connect()
  await expect(card).toBeVisible({ timeout: 30_000 })
  await panel.getByRole('button', { name: 'Close' }).first().dispatchEvent('click')
  await expect(panel).toHaveCount(0)
  await expect(card).toBeHidden()
  await page.getByTestId('security-review').first().click()
  await expect(panel.getByTestId('security-add-wallet')).toBeEnabled()
  await expect(panel).not.toContainText('No wallet connected.')
})

test('onboarding, second way in: no injected wallet, Choose your wallet opens the WalletConnect picker', async ({ page }) => {
  await page.addInitScript(() => {
    delete (window as { ethereum?: unknown }).ethereum
  })
  await page.goto('/?security=l0')
  // The step itself, mounted on its own (the onboarding route reaches it only after a real passkey is made).
  await page.waitForLoadState('networkidle')
  await page.evaluate(async () => {
    // The exact URLs the app loaded its dependencies from (with the dev server's ?v=), so React is the same instance.
    const dep = (name: string) => performance.getEntriesByType('resource').map((r) => r.name).find((n) => n.includes(`/node_modules/.vite/deps/${name}.js`)) as string
    const [react, reactDom, rq, { ApiContext }, { fixtureClient }, { SecondWayIn }] = await Promise.all([
      import(dep('react')),
      import(dep('react-dom_client')),
      import(dep('@tanstack_react-query')),
      import('/src/web/api/client.ts' as string),
      import('/src/web/fixtures/client.ts' as string),
      import('/src/web/routes/second-way-in.tsx' as string),
    ])
    const h = react.createElement ?? react.default.createElement
    const createRoot = reactDom.createRoot ?? reactDom.default.createRoot
    document.body.innerHTML = '<div id="swi"></div>'
    const qc = new rq.QueryClient()
    createRoot(document.getElementById('swi')).render(h(ApiContext.Provider, { value: fixtureClient }, h(rq.QueryClientProvider, { client: qc }, h(SecondWayIn, { credentialId: 'Y3JlZA', onCreated: () => {} }))))
  })
  await page.getByText('A wallet you already have').click()
  await page.getByTestId('second-way-terms').locator('input').check()
  await page.getByTestId('second-way-continue').click()
  await expect(page.getByTestId('wallet-none')).toHaveCount(0)
  await page.getByTestId('wallet-use').click()
  await expect(page.locator('body > w3m-modal [data-testid="w3m-modal-card"]')).toBeVisible({ timeout: 30_000 })
  if (SHOTS) await page.screenshot({ path: join(SHOTS, `${test.info().project.name}-second-way-in-picker.png`) })
})
