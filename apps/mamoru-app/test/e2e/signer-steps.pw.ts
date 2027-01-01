import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'

// otto/mamoru#675: adding a second passkey and removing a signer, step by step, with the browser's own passkey prompts (a virtual
// authenticator) over an account that changes as the Worker and the chains do it (src/web/fixtures/signer-world.ts).
// `VITE_FIXTURES=1 VITE_FIXTURE_GATE=live vite --port <p>`, then
// `MAMORU_FIXTURE_SERVER=1 MAMORU_BASE_URL=http://localhost:<p> bun run e2e signer-steps --project mobile`.
const SHOTS = process.env.MAMORU_SHOTS_DIR

test.skip(process.env.MAMORU_FIXTURE_SERVER !== '1', 'needs the fixture dev server (see the comment at the top)')
// The ink is drawn by the processor here, so a page that is opened four times takes its time.
test.setTimeout(180_000)

/**
 * The account of the fixtures with its first passkey on this device. `verified(false)`: the next prompt is closed by the person.
 * The networks one after the other, each after the one before has the change; `row`: approved in a row (otto/mamoru#676).
 */
async function open(page: Page, query: string, row = false) {
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('WebAuthn.enable')
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } })
  await page.goto(`/?strategies=vault&security=l0&${query}${row ? '' : '&apart'}`)
  await page.evaluate(async () => {
    const c = (await navigator.credentials.create({ publicKey: { challenge: new Uint8Array(32), rp: { id: location.hostname, name: 'x' }, user: { id: new Uint8Array(16), name: 'first', displayName: 'first' }, pubKeyCredParams: [{ type: 'public-key', alg: -7 }], authenticatorSelection: { residentKey: 'required', userVerification: 'required' } } })) as PublicKeyCredential
    localStorage.setItem('mamoru.owner.credentialId.acct_fixture_01', c.id)
  })
  await page.reload()
  return { verified: (yes: boolean) => cdp.send('WebAuthn.setUserVerified', { authenticatorId, isUserVerified: yes }) }
}
const steps = (page: Page) => page.getByTestId('approval-steps')
const line = (page: Page, id: string) => page.getByTestId(`approval-step-${id}`)
const press = (page: Page) => page.getByTestId('approval-press')
const calls = (page: Page) => page.evaluate(() => (globalThis as { signerCalls?: string[] }).signerCalls ?? [])
const openPanel = (page: Page) => page.getByTestId('security-review').first().click()
const closePanel = async (page: Page) => {
  await page.keyboard.press('Escape')
  await expect(page.locator('dialog[open]')).toHaveCount(0)
}
async function shot(page: Page, name: string) {
  if (!SHOTS) return
  await page.waitForTimeout(500)
  await mkdir(SHOTS, { recursive: true })
  await page.screenshot({ path: join(SHOTS, `${name}.png`) })
}
/** The button of the line of now is on screen with no scroll. */
async function inView(page: Page) {
  await expect(press(page)).toBeInViewport({ ratio: 1 })
}
async function toMonad(page: Page) {
  await openPanel(page)
  await page.getByTestId('security-add-passkey').click()
  await press(page).click()
  await expect(line(page, 'confirm')).toHaveAttribute('data-state', 'now')
  await press(page).click()
  await expect(line(page, '8453')).toHaveAttribute('data-state', 'now')
  await press(page).click()
}

test('a second passkey: every step from the start, one button at a time, and the end says where it is', async ({ page }) => {
  await open(page, 'signer=143&net=5000&read=5000')
  await openPanel(page)
  await expect(page.getByTestId('security-add-passkey')).toBeEnabled()
  // With one signer and nothing under way, its networks are not read until the tap.
  expect(await calls(page)).toEqual([])
  await shot(page, '01-before-the-tap')
  await page.getByTestId('security-add-passkey').click()
  await expect(steps(page).getByRole('listitem')).toHaveCount(5)
  await expect(line(page, 'create')).toHaveAttribute('aria-current', 'step')
  await inView(page)
  await shot(page, '02-step-1-create')
  await press(page).click()
  await expect(line(page, 'confirm')).toHaveAttribute('data-state', 'now')
  await expect(line(page, 'confirm')).toContainText('Use your new passkey.')
  await inView(page)
  await shot(page, '03-step-2-confirm')
  await press(page).click()
  await expect(line(page, '8453')).toHaveAttribute('data-state', 'now')
  await expect(line(page, '8453')).toContainText('Use the passkey you sign in with.')
  await inView(page)
  await shot(page, '04-step-3-approve-base')
  await press(page).click()
  // Answered: what happens now and where, with nothing to tap.
  await expect(line(page, 'networks')).toContainText('Base is confirming it. Nothing to approve now.')
  await expect(press(page)).toHaveCount(0)
  await shot(page, '05-waiting-for-base')
  await expect(line(page, '143')).toHaveAttribute('data-state', 'waiting')
  await expect(line(page, '143')).toContainText('Getting this approval ready.')
  await shot(page, '06-monad-getting-ready')
  await expect(line(page, '143')).toHaveAttribute('data-state', 'now')
  await inView(page)
  await shot(page, '07-step-4-approve-monad')
  await press(page).click()
  await expect(line(page, 'networks')).toContainText('Monad is confirming it. Nothing to approve now.')
  await shot(page, '08-waiting-for-monad')
  await expect(page.getByTestId('approval-said')).toHaveText('Passkey added on Base and Monad.')
  await expect(steps(page).locator('[data-state=done]')).toHaveCount(5)
  await expect(page.getByTestId('security-add-passkey')).toHaveCount(0)
  await shot(page, '09-the-end')
  // It stays: the panel does not move on by itself.
  await page.waitForTimeout(1500)
  await expect(page.getByTestId('approval-said')).toBeVisible()
  expect((await calls(page)).filter((c) => c !== 'networks')).toEqual(['challenge', 'prepare', 'approve 8453', 'record', 'follow 143', 'approve 143'])
  await closePanel(page)
  await openPanel(page)
  await page.getByTestId('ink-step-second-signer').getByRole('button').click()
  await expect(page.getByTestId('security-add-passkey')).toBeEnabled()
})

test('closed and opened again while Base confirms: the same line, and Monad is asked once', async ({ page }) => {
  await open(page, 'signer=143&net=7000&read=5000')
  await toMonad(page)
  await expect(line(page, 'networks')).toHaveAttribute('data-state', 'waiting')
  await closePanel(page)
  await openPanel(page)
  await expect(line(page, 'networks')).toHaveAttribute('data-state', 'waiting')
  await expect(page.getByTestId('security-add-passkey')).toHaveCount(0)
  await shot(page, '10-opened-again-while-base-confirms')
  await expect(line(page, '143')).toHaveAttribute('data-state', 'waiting')
  // Again, while Monad is asked.
  await closePanel(page)
  await openPanel(page)
  await expect(line(page, '143')).toHaveAttribute('data-state', 'now')
  await press(page).click()
  await expect(page.getByTestId('approval-said')).toHaveText('Passkey added on Base and Monad.')
  expect((await calls(page)).filter((c) => /follow|approve/.test(c))).toEqual(['approve 8453', 'follow 143', 'approve 143'])
})

test('the page reloaded half way: the list comes back at Monad, read from the account', async ({ page }) => {
  await open(page, 'signer=143&net=600')
  await toMonad(page)
  await expect(line(page, '143')).toHaveAttribute('data-state', 'now')
  // Nothing this browser kept of the run.
  await page.evaluate(() => {
    for (const k of Object.keys(localStorage)) if (k.startsWith('mamoru.signerRun.')) localStorage.removeItem(k)
  })
  await page.reload()
  await openPanel(page)
  await expect(line(page, '143')).toHaveAttribute('data-state', 'now')
  await expect(steps(page).locator('[data-state=done]')).toHaveCount(3)
  await shot(page, '11-reloaded-half-way')
  await press(page).click()
  await expect(page.getByTestId('approval-said')).toHaveText('Passkey added on Base and Monad.')
})

test('the page reloaded before Base has it: the passkey is not created twice, and a sent approval is waited for', async ({ page }) => {
  await open(page, 'signer=143&net=3000')
  await openPanel(page)
  await page.getByTestId('security-add-passkey').click()
  await press(page).click()
  await expect(line(page, 'confirm')).toHaveAttribute('data-state', 'now')
  await page.reload()
  await openPanel(page)
  await expect(line(page, 'confirm')).toHaveAttribute('data-state', 'now')
  await press(page).click()
  await expect(line(page, '8453')).toHaveAttribute('data-state', 'now')
  await page.reload()
  await openPanel(page)
  await expect(line(page, '8453')).toHaveAttribute('data-state', 'now')
  await press(page).click()
  await expect(line(page, 'networks')).toHaveAttribute('data-state', 'waiting')
  // On the account by the time the page is back.
  await page.waitForTimeout(1700)
  // On a slow host this page may have recorded it already: each page keeps its own list.
  const before = await calls(page)
  await page.reload()
  await openPanel(page)
  await expect(line(page, '143')).toHaveAttribute('data-state', 'now')
  expect([...before, ...(await calls(page))].filter((c) => c === 'record')).toHaveLength(1)
  expect(await calls(page)).not.toContain('prepare')
})

test('refused on Monad: the reason and the way on are on that line, and nothing starts again', async ({ page }) => {
  await open(page, 'signer=143&net=600&refuse=143')
  await toMonad(page)
  await expect(line(page, '143')).toHaveAttribute('data-state', 'now')
  await press(page).click()
  await expect(line(page, '143').getByRole('alert')).toHaveText('Monad did not take it. Nothing was sent.')
  await expect(page.getByRole('dialog')).toHaveCount(1)
  await inView(page)
  await shot(page, '12-failure-on-monad')
  await press(page).click()
  await expect(press(page)).toHaveText('Approve with passkey')
  await press(page).click()
  await expect(page.getByTestId('approval-said')).toHaveText('Passkey added on Base and Monad.')
})

test('no answer from Monad: it is waited for, not asked again', async ({ page }) => {
  await open(page, 'signer=143&net=800&quiet=143')
  await toMonad(page)
  await expect(line(page, '143')).toHaveAttribute('data-state', 'now')
  await press(page).click()
  // Nobody said that it arrived, so nothing is promised.
  await expect(line(page, 'networks')).toContainText('Mamoru is checking whether it reached Monad.')
  await expect(page.getByTestId('approval-said')).toHaveText('Passkey added on Base and Monad.', { timeout: 15_000 })
  expect((await calls(page)).filter((c) => c === 'approve 143')).toHaveLength(1)
})

test('a prompt that was closed: said on its line, with the same button and no second notice', async ({ page }) => {
  const passkeys = await open(page, 'signer=143&net=600')
  await openPanel(page)
  await page.getByTestId('security-add-passkey').click()
  await press(page).click()
  await expect(line(page, 'confirm')).toHaveAttribute('data-state', 'now')
  await passkeys.verified(false)
  await press(page).click()
  await expect(line(page, 'confirm').getByRole('alert')).toContainText('nothing was signed')
  await expect(page.getByRole('dialog')).toHaveCount(1)
  await shot(page, '13-prompt-closed')
  await passkeys.verified(true)
  await press(page).click()
  await expect(line(page, '8453')).toHaveAttribute('data-state', 'now')
})

test('two other networks, and none: one line for each Safe the account has', async ({ page }) => {
  await open(page, 'signer=143,1&net=400')
  await toMonad(page)
  await expect(steps(page).getByRole('listitem')).toHaveCount(6)
  await expect(line(page, '143')).toHaveAttribute('data-state', 'now')
  await inView(page)
  await press(page).click()
  await expect(line(page, '1')).toHaveAttribute('data-state', 'now')
  await inView(page)
  await shot(page, '14-three-networks')
  // An iPhone with the browser's bars on screen: the longest list, opened at its last line.
  await closePanel(page)
  await page.setViewportSize({ width: 390, height: 664 })
  await openPanel(page)
  await inView(page)
  await shot(page, '14b-three-networks-low-window')
  await press(page).click()
  await expect(page.getByTestId('approval-said')).toHaveText('Passkey added on Base, Monad and Ethereum.')
  await page.evaluate(() => sessionStorage.clear())
  await page.goto('/?strategies=vault&security=l0&signer=&net=400&apart')
  await toMonad(page)
  await expect(page.getByTestId('approval-said')).toHaveText('Passkey added on Base.')
})

test('a wallet: its own first steps, and its address before anything is approved for it', async ({ page }) => {
  await page.addInitScript(() => {
    const provider = { request: ({ method }: { method: string }) => Promise.resolve(method === 'personal_sign' ? `0x${'11'.repeat(65)}` : ['0x1111111111111111111111111111111111111111']) }
    const announce = () => window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: { info: { uuid: 'fixture', name: 'Fixture', icon: '', rdns: 'test.fixture' }, provider } }))
    window.addEventListener('eip6963:requestProvider', announce)
  })
  await open(page, 'signer=143&net=600')
  await openPanel(page)
  await page.getByTestId('security-add-wallet').click()
  await expect(steps(page).getByRole('listitem')).toHaveCount(5)
  await shot(page, '18-wallet-step-1')
  await press(page).click()
  await expect(line(page, '8453')).toHaveAttribute('data-state', 'now')
  await expect(line(page, 'create')).toContainText('Connect your wallet 0x1111…1111')
  await inView(page)
  await shot(page, '19-wallet-approve-base')
  await press(page).click()
  await expect(line(page, '143')).toHaveAttribute('data-state', 'now')
  await press(page).click()
  await expect(page.getByTestId('approval-said')).toHaveText('Wallet added on Base and Monad.')
})

test('an account that has a wallet beside its passkey: the level is not promised again, and the last wait goes on closed', async ({ page }) => {
  await open(page, 'signer=143&wallet&settings&net=1500')
  const panel = page.locator('dialog[open]')
  const openStep = async () => {
    await page.getByTestId('settings-button').click()
    await page.getByTestId('settings-security').click()
    await panel.getByTestId('ink-step-second-signer').getByRole('button').click()
  }
  await openStep()
  const level = await panel.getByTestId('security-level').innerText()
  const same = async () => {
    await expect(panel).not.toContainText('Takes you to')
    await expect(panel.getByTestId('security-level')).toHaveText(level)
  }
  await page.getByTestId('security-add-passkey').click()
  await same()
  await shot(page, '20-with-a-wallet-already')
  for (const id of ['confirm', '8453', '143']) {
    await press(page).click()
    await expect(line(page, id)).toHaveAttribute('data-state', 'now')
    await same()
  }
  await press(page).click()
  await expect(line(page, 'networks')).toContainText('Monad is confirming it.')
  await panel.getByRole('button', { name: 'Close' }).click()
  await page.waitForTimeout(2500)
  if (!(await page.getByTestId('settings-security').isVisible())) await page.getByTestId('settings-button').click()
  await page.getByTestId('settings-security').click()
  await expect(page.getByTestId('approval-said')).toHaveText('Passkey added on Base and Monad.')
  await same()
  await shot(page, '21-with-a-wallet-already-the-end')
  expect((await calls(page)).filter((c) => /follow|approve/.test(c))).toEqual(['approve 8453', 'follow 143', 'approve 143'])
})

test('a signer removed: the same steps, which go on with the dialog closed', async ({ page }) => {
  await open(page, 'signer=143&wallet&settings')
  await page.goto('/?settings&security=l2&signer=143&wallet&net=5000&apart')
  await page.getByTestId('settings-button').click()
  await page.getByTestId('signer-wallet').getByTestId('signer-remove').click()
  await page.getByTestId('signer-confirm-input').fill('REMOVE')
  await page.getByTestId('signer-confirm').click()
  await expect(line(page, '8453')).toHaveAttribute('data-state', 'now')
  await shot(page, '15-removal-base')
  await press(page).click()
  await expect(line(page, 'networks')).toContainText('Base is confirming it.')
  await page.getByRole('dialog', { name: /^Remove 0x/ }).getByRole('button', { name: 'Close' }).click()
  await expect(page.getByTestId('signer-half-way')).toContainText('Base and Monad confirm it')
  await expect(page.getByTestId('signer-half-way')).toContainText('Approve on Monad')
  await shot(page, '16-removal-half-way')
  // The page reloaded: the network that still has it says so.
  await page.reload()
  await page.getByTestId('settings-button').click()
  await page.getByTestId('signer-go-on').click()
  await expect(line(page, '143')).toHaveAttribute('data-state', 'now')
  await press(page).click()
  await expect(page.getByTestId('approval-said')).toHaveText('Signer removed on Base and Monad.')
  await shot(page, '17-removal-end')
  await page.getByTestId('signer-done').click()
  await expect(page.getByTestId('signer-half-way')).toHaveCount(0)
  await expect(page.getByTestId('signer-wallet')).toHaveCount(0)
})

test('a removal half way goes on in the Security panel too, and an add half way holds the removals', async ({ page }) => {
  await open(page, 'signer=143&wallet&settings')
  await page.goto('/?settings&security=l2&signer=143&wallet&net=1500&apart')
  const settings = async () => {
    if (!(await page.getByTestId('settings-security').isVisible())) await page.getByTestId('settings-button').click()
  }
  await settings()
  await page.getByTestId('signer-wallet').getByTestId('signer-remove').click()
  await page.getByTestId('signer-confirm-input').fill('REMOVE')
  await page.getByTestId('signer-confirm').click()
  await press(page).click()
  await expect(line(page, '143')).toHaveAttribute('data-state', 'now')
  await page.reload()
  await settings()
  await page.getByTestId('settings-security').click()
  const panel = page.locator('dialog[open]')
  await expect(panel.locator('[data-step-title]')).toHaveText('Remove 0x7099…79c8')
  await expect(line(page, '143')).toHaveAttribute('data-state', 'now')
  await expect(panel).not.toContainText('Takes you to')
  await shot(page, '22-removal-in-the-panel')
  await press(page).click()
  await expect(page.getByTestId('approval-said')).toHaveText('Signer removed on Base and Monad.')
  await panel.getByRole('button', { name: 'Close' }).click()
  // Now an add, left at Monad.
  await settings()
  await page.getByTestId('settings-security').click()
  await panel.getByTestId('ink-step-second-signer').getByRole('button').click()
  await page.getByTestId('security-add-passkey').click()
  for (const id of ['confirm', '8453', '143']) {
    await press(page).click()
    await expect(line(page, id)).toHaveAttribute('data-state', 'now')
  }
  await panel.getByRole('button', { name: 'Close' }).click()
  await settings()
  await expect(page.getByTestId('signer-half-way')).toContainText('Adding a signer')
  await expect(page.getByTestId('signer-half-way')).toContainText('Approve on Monad. Finish it before you remove a signer.')
  for (const b of await page.getByTestId('signer-remove').all()) await expect(b).toBeDisabled()
  await shot(page, '23-an-add-holds-the-removals')
  await page.getByTestId('signer-go-on').click()
  await expect(panel.locator('[data-step-title]')).toHaveText('Add a passkey')
  await press(page).click()
  await expect(page.getByTestId('approval-said')).toHaveText('Passkey added on Base and Monad.')
})

test('the signers changed in another tab: what is asked for is named as what it is, never under the add', async ({ page }) => {
  await open(page, 'signer=143&wallet&settings&net=4000')
  await page.getByTestId('settings-button').click()
  await page.getByTestId('settings-security').click()
  const panel = page.locator('dialog[open]')
  await panel.getByTestId('ink-step-second-signer').getByRole('button').click()
  await page.getByTestId('security-add-passkey').click()
  for (const id of ['confirm', '8453']) {
    await press(page).click()
    await expect(line(page, id)).toHaveAttribute('data-state', 'now')
  }
  await press(page).click()
  // Once Base has it, the other tab ends the add on Monad and takes the wallet off Base.
  await page.waitForFunction(() => {
    const w = JSON.parse(sessionStorage.getItem('mamoru.fixture.signer')!) as { safes: Record<string, { owners: string[] }> }
    const [home, monad] = [w.safes['8453']!, w.safes['143']!]
    if (home.owners.length < 3) return false
    monad.owners = [...home.owners]
    home.owners = home.owners.filter((o) => !o.startsWith('0x7099'))
    sessionStorage.setItem('mamoru.fixture.signer', JSON.stringify(w))
    return true
  })
  await expect(panel.locator('[data-step-title]')).toHaveText('Remove 0x7099…79c8', { timeout: 30_000 })
  await expect(line(page, '143').getByRole('alert')).toHaveText('Your signers changed somewhere else. Nothing was signed.')
  await inView(page)
  await shot(page, '24-changed-somewhere-else')
  expect(await calls(page)).not.toContain('approve 143')
  await press(page).click()
  await expect(page.getByTestId('approval-said')).toHaveText('Signer removed on Base and Monad.')
})

test.describe('#676: approved in a row, with one wait after the last one', () => {
  const said = async (page: Page) => (await calls(page)).filter((c) => /follow|approve/.test(c))
  /** Every approval given, on Base and on `others`. */
  async function giveAll(page: Page, ...others: string[]) {
    await toMonad(page)
    for (const id of others) {
      await expect(line(page, id)).toHaveAttribute('data-state', 'now')
      await press(page).click()
    }
    await expect(line(page, 'networks')).toHaveAttribute('data-state', 'waiting')
  }

  test('a second passkey: Monad is approved right after Base, and then nothing more is asked', async ({ page }) => {
    await open(page, 'signer=143&net=4000&read=2500', true)
    await openPanel(page)
    await page.getByTestId('security-add-passkey').click()
    await press(page).click()
    await press(page).click()
    await expect(line(page, '8453')).toHaveAttribute('data-state', 'now')
    await shot(page, 'row-1-approve-base')
    await press(page).click()
    // At once: Base was signed, and nothing was sent.
    await expect(line(page, '143')).toHaveAttribute('data-state', 'now', { timeout: 1000 })
    await expect(line(page, '8453')).toHaveAttribute('data-state', 'given')
    await inView(page)
    expect(await said(page)).toEqual([])
    await shot(page, 'row-2-approve-monad')
    await press(page).click()
    await expect(line(page, 'networks')).toContainText('Base and Monad confirm itBase first, then Monad. Nothing else to approve.')
    // Given, and it stays so while its network confirms.
    await expect(line(page, '8453')).toHaveAttribute('data-state', 'given')
    await expect(line(page, '143')).toHaveAttribute('data-state', 'given')
    await expect(press(page)).toHaveCount(0)
    await shot(page, 'row-3-one-wait')
    await expect(line(page, 'networks')).toContainText('Mamoru is sending it to Monad. Nothing to approve now.')
    await shot(page, 'row-4-monad-goes-on')
    await expect(page.getByTestId('approval-said')).toHaveText('Passkey added on Base and Monad.', { timeout: 20_000 })
    await expect(steps(page).locator('[data-state=done]')).toHaveCount(5)
    await shot(page, 'row-5-the-end')
    expect(await said(page)).toEqual(['approve 8453 + 143'])
  })

  test('three networks: three taps, one after the other', async ({ page }) => {
    await open(page, 'signer=143,1&net=600', true)
    await toMonad(page)
    await expect(line(page, '143')).toHaveAttribute('data-state', 'now')
    await press(page).click()
    await expect(line(page, '1')).toHaveAttribute('data-state', 'now')
    await inView(page)
    await shot(page, 'row-6-three-networks')
    await press(page).click()
    await expect(line(page, 'networks')).toContainText('Base first, then Monad and Ethereum.')
    await expect(page.getByTestId('approval-said')).toHaveText('Passkey added on Base, Monad and Ethereum.', { timeout: 20_000 })
    expect(await said(page)).toEqual(['approve 8453 + 143 + 1'])
  })

  test('the second prompt closed: said on its line, nothing was sent, and the same button goes on', async ({ page }) => {
    const passkeys = await open(page, 'signer=143&net=600', true)
    await toMonad(page)
    await expect(line(page, '143')).toHaveAttribute('data-state', 'now')
    await passkeys.verified(false)
    await press(page).click()
    await expect(line(page, '143').getByRole('alert')).toContainText('Nothing was sent yet.')
    await expect(page.getByRole('dialog')).toHaveCount(1)
    await shot(page, 'row-7-second-prompt-closed')
    expect(await said(page)).toEqual([])
    await passkeys.verified(true)
    // Closed and opened: still there.
    await closePanel(page)
    await openPanel(page)
    await press(page).click()
    await expect(page.getByTestId('approval-said')).toHaveText('Passkey added on Base and Monad.')
  })

  test('the phone closed while Base confirms, and the Worker cut: the page comes back and ends it with no prompt', async ({ page }) => {
    await open(page, 'signer=143&net=2500&cut', true)
    await giveAll(page, '143')
    await page.waitForTimeout(1600)
    await page.reload()
    await openPanel(page)
    await expect(line(page, '143')).toHaveAttribute('data-state', 'given')
    await expect(line(page, 'networks')).toHaveAttribute('data-state', 'waiting')
    await expect(press(page)).toHaveCount(0)
    await shot(page, 'row-8-back-after-the-phone-closed')
    await expect(page.getByTestId('approval-said')).toHaveText('Passkey added on Base and Monad.', { timeout: 60_000 })
    expect(await said(page)).toEqual(['follow 143', 'approve 143'])
    // Nothing given is left in this browser.
    expect(await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('mamoru.signerRun.')))).toEqual([])
  })

  test('that Safe changed in between: a new approval, with its reason', async ({ page }) => {
    await open(page, 'signer=143&net=1000&moved=143', true)
    await giveAll(page, '143')
    await page.waitForTimeout(700)
    await page.reload()
    await openPanel(page)
    await expect(line(page, '143').getByRole('alert')).toHaveText('Monad changed since you approved it. This is a new approval.')
    await expect(line(page, 'networks')).toHaveAttribute('data-state', 'next')
    await shot(page, 'row-9-a-new-approval')
    await press(page).click()
    await expect(page.getByTestId('approval-said')).toHaveText('Passkey added on Base and Monad.')
  })

  test('refused on Base: nothing goes to Monad, and it starts from its proof', async ({ page }) => {
    await open(page, 'signer=143&net=600&refuse=8453', true)
    await toMonad(page)
    await press(page).click()
    await expect(line(page, '8453').getByRole('alert')).toHaveText('Base did not take it. Nothing was sent.')
    await expect(line(page, '143')).toHaveAttribute('data-state', 'next')
    await press(page).click()
    for (const id of ['confirm', '8453', '143']) {
      await expect(line(page, id)).toHaveAttribute('data-state', 'now')
      await press(page).click()
    }
    await expect(page.getByTestId('approval-said')).toHaveText('Passkey added on Base and Monad.')
    expect(await said(page)).toEqual(['approve 8453 + 143', 'approve 8453 + 143'])
  })

  test('a signer removed on both with two taps in a row', async ({ page }) => {
    await open(page, 'signer=143&wallet&settings', true)
    await page.goto('/?settings&security=l2&signer=143&wallet&net=1500')
    await page.getByTestId('settings-button').click()
    await page.getByTestId('signer-wallet').getByTestId('signer-remove').click()
    await page.getByTestId('signer-confirm-input').fill('REMOVE')
    await page.getByTestId('signer-confirm').click()
    await expect(line(page, '8453')).toHaveAttribute('data-state', 'now')
    await press(page).click()
    await expect(line(page, '143')).toHaveAttribute('data-state', 'now')
    await shot(page, 'row-10-removal')
    await press(page).click()
    await expect(line(page, 'networks')).toContainText('Nothing else to approve.')
    await expect(steps(page).locator('[data-state=given]')).toHaveCount(2)
    await shot(page, 'row-11-removal-one-wait')
    await expect(page.getByTestId('approval-said')).toHaveText('Signer removed on Base and Monad.', { timeout: 20_000 })
    expect(await said(page)).toEqual(['approve 8453 + 143'])
  })
})
