import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'

// otto/mamoru#587: a closed or failed passkey prompt (create account, sign in, sign an operation) opens one dialog with the
// next step, instead of a red line. Runs against the fixture dev server (never a real account, nothing is sent):
// `VITE_FIXTURES=1 VITE_FIXTURE_GATE=live vite --port <p>`, then
// `MAMORU_FIXTURE_SERVER=1 MAMORU_BASE_URL=http://localhost:<p> bun run e2e passkey-problem`.
// MAMORU_SHOTS_DIR: where the screenshots go (create and sign, at 390 and desktop width).
const SHOTS = process.env.MAMORU_SHOTS_DIR

test.skip(process.env.MAMORU_FIXTURE_SERVER !== '1', 'needs the fixture dev server (see the comment at the top)')

/**
 * The browser's passkey prompt, scripted. Each prompt takes the next entry of `window.__queue`, then `window.__passkey`:
 * 'closed' (NotAllowedError), 'failed' (InvalidStateError), 'fake' (a synthetic assertion, for signing against the
 * fixtures) or unset/'real' (the virtual authenticator). Counts every prompt in `window.__prompts`.
 */
async function scriptPrompts(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as { __passkey?: string; __queue: string[]; __prompts: string[]; __release?: () => void }
    w.__prompts = []
    w.__queue = []
    const buf = (...b: number[]) => new Uint8Array(b).buffer
    const real = navigator.credentials
    const next = (what: string): Promise<unknown> | null => {
      w.__prompts.push(what)
      const m = w.__queue.length ? w.__queue.shift() : w.__passkey
      if (m === 'closed') return Promise.reject(new DOMException('The operation either timed out or was not allowed.', 'NotAllowedError'))
      if (m === 'failed') return Promise.reject(new DOMException('The user attempted to register an authenticator that contains one of the credentials already registered.', 'InvalidStateError'))
      if (m === 'hold') return new Promise((_, reject) => { w.__release = () => reject(new DOMException('The operation either timed out or was not allowed.', 'NotAllowedError')) })
      if (m === 'unknown') return Promise.reject(new DOMException('An unknown error occurred while talking to the credential manager.', 'UnknownError'))
      if (m === 'fake') return Promise.resolve({ id: 'fixture', rawId: buf(1, 2, 3), response: { authenticatorData: buf(1), clientDataJSON: buf(2), signature: buf(3) } })
      return null
    }
    Object.defineProperty(navigator, 'credentials', {
      configurable: true,
      value: {
        get: (o: CredentialRequestOptions) => next('get') ?? real.get(o),
        create: (o: CredentialCreationOptions) => next('create') ?? real.create(o),
      },
    })
  })
}

const queue = (page: Page, ...q: string[]) => page.evaluate((v) => ((window as unknown as { __queue: string[] }).__queue = v), q)

async function shot(page: Page, name: string) {
  if (!SHOTS) return
  await page.waitForTimeout(400)
  await mkdir(SHOTS, { recursive: true })
  await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: false })
}

const mode = (page: Page, m: 'closed' | 'failed' | 'unknown' | undefined) => page.evaluate((v) => ((window as unknown as { __passkey?: string }).__passkey = v), m)
const prompts = (page: Page) => page.evaluate(() => (window as unknown as { __prompts: string[] }).__prompts.length)

for (const width of [390, 1280]) {
  test(`create account at ${width}: closed and failed open the dialog; Try again asks for the passkey again; Close leaves the card`, async ({ page, context }) => {
    await page.setViewportSize({ width, height: width < 500 ? 844 : 900 })
    const cdp = await context.newCDPSession(page)
    await cdp.send('WebAuthn.enable', { enableUI: false })
    await cdp.send('WebAuthn.addVirtualAuthenticator', {
      options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
    })
    await scriptPrompts(page)
    await page.goto('/?fresh')
    const card = page.getByTestId('onboarding')
    await expect(card).toBeVisible()
    // The old key mark is gone: the passkey mark is drawn in the 16-unit icon box.
    await expect(card.locator('svg[viewBox="0 0 16 16"]').first()).toBeVisible()

    // Closed: said plainly, not as an error.
    await mode(page, 'closed')
    await card.getByRole('button', { name: 'Create with passkey' }).click()
    const dialog = page.getByTestId('passkey-problem')
    await expect(dialog).toBeVisible()
    await expect(dialog).toHaveAttribute('data-kind', 'cancelled')
    await expect(dialog).toContainText('no account was created')
    await expect(page.locator('.err')).toHaveCount(0)
    await shot(page, `create-closed-${width}`)
    expect(await prompts(page)).toBe(1)

    // Close: the card is as it was and usable.
    await page.getByTestId('passkey-problem-close').click()
    await expect(dialog).toBeHidden()
    await expect(card.getByRole('button', { name: 'Create with passkey' })).toBeEnabled()

    // Failed: its own title and words; Try again restarts the same step (a new prompt).
    await mode(page, 'unknown')
    await card.getByRole('button', { name: 'Create with passkey' }).click()
    await expect(dialog).toHaveAttribute('data-kind', 'failed')
    await expect(dialog).toContainText('Your account was not created')
    await expect(dialog).not.toContainText('authenticator')
    await shot(page, `create-failed-${width}`)
    await page.getByTestId('passkey-problem-retry').click()
    await expect(dialog).toHaveAttribute('data-kind', 'failed')
    expect(await prompts(page)).toBe(3)

    // The prompt works again: Try again goes through the same step to the next one.
    await mode(page, undefined)
    await page.getByTestId('passkey-problem-retry').click()
    await expect(dialog).toBeHidden()
    await expect.poll(() => prompts(page)).toBeGreaterThan(3)
  })
}

test('sign in: closed and failed open the dialog; Try again asks again; Close leaves the card usable', async ({ page }) => {
  await scriptPrompts(page)
  await page.goto('/?fresh')
  await page.getByRole('button', { name: 'I already have an account' }).click()
  const card = page.getByTestId('signin')
  await expect(card).toBeVisible()
  const dialog = page.getByTestId('passkey-problem')

  await mode(page, 'closed')
  await card.getByRole('button', { name: 'Sign in with passkey' }).click()
  await expect(dialog).toHaveAttribute('data-kind', 'cancelled')
  await expect(dialog).toContainText('you are not signed in')
  await expect(page.locator('.err')).toHaveCount(0)
  await shot(page, 'signin-closed-390')
  await page.getByTestId('passkey-problem-close').click()
  await expect(dialog).toBeHidden()
  await expect(card.getByRole('button', { name: 'Sign in with passkey' })).toBeEnabled()

  await mode(page, 'failed')
  await card.getByRole('button', { name: 'Sign in with passkey' }).click()
  await expect(dialog).toHaveAttribute('data-kind', 'failed')
  await expect(dialog).toContainText('You are not signed in')
  const before = await prompts(page)
  await page.getByTestId('passkey-problem-retry').click()
  await expect(dialog).toHaveAttribute('data-kind', 'failed')
  expect(await prompts(page)).toBe(before + 1)
})

for (const width of [390, 1280]) {
  test(`sign at ${width}: closed and failed open the dialog; Try again asks again; Close leaves the plan to sign`, async ({ page }) => {
    await page.setViewportSize({ width, height: width < 500 ? 844 : 900 })
    await scriptPrompts(page)
    // The account's passkey is known on this device (signing asks for it).
    await page.addInitScript(() => localStorage.setItem('mamoru.owner.credentialId.acct_fixture_01', 'Zml4dHVyZQ'))
    await page.goto('/')
    const sign = page.getByTestId('start')
    await expect(sign).toBeVisible()
    // First tap prepares and shows what the signature does; the next one asks the passkey.
    await sign.getByRole('button', { name: 'Sign' }).click()
    await expect(page.getByTestId('sign-scope')).toBeVisible()
    const dialog = page.getByTestId('passkey-problem')

    await mode(page, 'closed')
    await sign.getByRole('button', { name: 'Sign' }).click()
    await expect(dialog).toHaveAttribute('data-kind', 'cancelled')
    await expect(dialog).toContainText('nothing was signed')
    await expect(page.locator('.err')).toHaveCount(0)
    await shot(page, `sign-closed-${width}`)
    await page.getByTestId('passkey-problem-close').click()
    await expect(dialog).toBeHidden()
    // Nothing half done: the plan is still there and can be signed.
    await expect(page.getByTestId('sign-scope')).toBeVisible()
    await expect(sign.getByRole('button', { name: 'Sign' })).toBeEnabled()

    await mode(page, 'failed')
    await sign.getByRole('button', { name: 'Sign' }).click()
    await expect(dialog).toHaveAttribute('data-kind', 'failed')
    await expect(dialog).toContainText('Nothing was signed')
    await expect(dialog).not.toContainText('authenticator')
    await shot(page, `sign-failed-${width}`)
    const before = await prompts(page)
    await page.getByTestId('passkey-problem-retry').click()
    await expect(dialog).toHaveAttribute('data-kind', 'failed')
    expect(await prompts(page)).toBe(before + 1)
  })
}

// Review round 1 of #636.

test('create: the approval that follows the account, closed and tried again, goes on to the deposit (and signs once)', async ({ page, context }) => {
  const cdp = await context.newCDPSession(page)
  await cdp.send('WebAuthn.enable', { enableUI: false })
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  })
  await scriptPrompts(page)
  await page.goto('/?fresh')
  const card = page.getByTestId('onboarding')
  // The passkey is made and proved (real), then the approval's prompt is closed.
  await queue(page, 'real', 'real', 'closed')
  await card.getByRole('button', { name: 'Create with passkey' }).click()
  const dialog = page.getByTestId('passkey-problem')
  await expect(dialog).toHaveAttribute('data-kind', 'cancelled')
  // The account exists: the dialog does not say "nothing changed".
  await expect(dialog).toContainText('Your account is created')
  await expect(dialog).not.toContainText('nothing changed')
  expect(await prompts(page)).toBe(3)
  await queue(page, 'fake')
  await page.getByTestId('passkey-problem-retry').click()
  await expect(page).toHaveURL(/\/add/)
  expect(await prompts(page)).toBe(4)
})

test('create: a device that already holds the passkey is offered Sign in, not Try again', async ({ page }) => {
  await scriptPrompts(page)
  await page.goto('/?fresh')
  await queue(page, 'failed')
  await page.getByTestId('onboarding').getByRole('button', { name: 'Create with passkey' }).click()
  const dialog = page.getByTestId('passkey-problem')
  await expect(dialog).toHaveAttribute('data-kind', 'failed')
  await expect(page.getByTestId('passkey-problem-retry')).toHaveCount(0)
  await page.getByTestId('passkey-problem-alt').click()
  await expect(page.getByTestId('signin')).toBeVisible()
})

test('sign, two parts: the Ethereum prompt closed after Base went through does not say nothing changed', async ({ page }) => {
  await scriptPrompts(page)
  await page.addInitScript(() => localStorage.setItem('mamoru.owner.credentialId.acct_fixture_01', 'Zml4dHVyZQ'))
  await page.goto('/?sibling')
  const sign = page.getByTestId('start')
  await expect(sign).toBeVisible()
  await sign.getByRole('button', { name: 'Sign' }).click()
  const part = page.getByTestId('approve-part')
  await expect(part).toBeVisible()
  await queue(page, 'fake')
  await part.click()
  await expect(page.getByText('Approved').first()).toBeVisible()
  await queue(page, 'closed')
  await page.getByTestId('approve-part').click()
  const dialog = page.getByTestId('passkey-problem')
  await expect(dialog).toContainText('Base is approved')
  await expect(dialog).not.toContainText('nothing changed')
})

test('sign: the dialog goes when the session ends under it, it does not outlive its screen', async ({ page }) => {
  await scriptPrompts(page)
  await page.addInitScript(() => localStorage.setItem('mamoru.owner.credentialId.acct_fixture_01', 'Zml4dHVyZQ'))
  await page.goto('/')
  const sign = page.getByTestId('start')
  await expect(sign).toBeVisible()
  await sign.getByRole('button', { name: 'Sign' }).click()
  await expect(page.getByTestId('sign-scope')).toBeVisible()
  await queue(page, 'closed')
  await sign.getByRole('button', { name: 'Sign' }).click()
  await expect(page.getByTestId('passkey-problem')).toBeVisible()
  const before = await prompts(page)
  // The session ends under the open dialog (a sign-out in another tab, an idle lock, a session that expired do the same):
  // done in code, since the open modal keeps the page inert. Back and route changes the modal already closes on.
  await page.evaluate(() => document.querySelector<HTMLElement>('[data-testid="log-out"]')!.click())
  await expect(page.getByTestId('signin').or(page.getByTestId('onboarding'))).toBeVisible()
  await expect(page.getByTestId('passkey-problem')).toHaveCount(0)
  expect(await prompts(page)).toBe(before)
})

// Round 2 of #636.

test('sign: a prompt that ends after the app locked opens no dialog over the lock screen', async ({ page, context }) => {
  await scriptPrompts(page)
  await page.addInitScript(() => localStorage.setItem('mamoru.owner.credentialId.acct_fixture_01', 'Zml4dHVyZQ'))
  await page.goto('/')
  const sign = page.getByTestId('start')
  await sign.getByRole('button', { name: 'Sign' }).click()
  await expect(page.getByTestId('sign-scope')).toBeVisible()
  // The passkey prompt stays open ...
  await queue(page, 'hold')
  await sign.getByRole('button', { name: 'Sign' }).click()
  await expect.poll(() => prompts(page)).toBe(1)
  // ... the app locks (another tab, or the idle lock) ...
  const other = await context.newPage()
  await other.goto('/')
  await other.evaluate(() => localStorage.setItem('mamoru:lock', JSON.stringify({ accountKey: 'acct_fixture_01', at: Date.now(), id: 'lock-587' })))
  await expect(page.getByTestId('lock-screen').or(page.getByRole('heading', { name: /locked/i }))).toBeVisible()
  // ... and then the prompt is closed: no dialog above the lock screen.
  await page.evaluate(() => (window as unknown as { __release: () => void }).__release())
  await page.waitForTimeout(800)
  await expect(page.getByTestId('passkey-problem')).toHaveCount(0)
})

test('the Security panel: a second Try again in the same dialog still runs', async ({ page }) => {
  await scriptPrompts(page)
  await page.addInitScript(() => localStorage.setItem('mamoru.owner.credentialId.acct_fixture_01', 'Zml4dHVyZQ'))
  // An account that already runs: a signature that waits would hold the one band before the security notice (otto/mamoru#616).
  await page.goto('/?strategies=vault&security=l0')
  await page.getByTestId('security-review').first().click()
  await mode(page, 'closed')
  await page.locator('dialog[open]').getByTestId('security-add-passkey').click()
  const dialog = page.getByTestId('passkey-problem')
  await expect(dialog).toBeVisible()
  const before = await prompts(page)
  await page.getByTestId('passkey-problem-retry').click()
  await expect.poll(() => prompts(page)).toBe(before + 1)
  await expect(dialog).toBeVisible()
  await page.getByTestId('passkey-problem-retry').click()
  await expect.poll(() => prompts(page)).toBe(before + 2)
})
