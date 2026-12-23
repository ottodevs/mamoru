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
 * The browser's passkey prompt, scripted: `window.__passkey` is 'closed' (NotAllowedError), 'failed' (InvalidStateError) or
 * unset (the prompt works: a fixed synthetic credential). Counts every prompt in `window.__prompts`.
 */
async function scriptPrompts(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as { __passkey?: 'closed' | 'failed'; __prompts: string[] }
    w.__prompts = []
    const refuse = (what: string) => {
      w.__prompts.push(what)
      if (w.__passkey === 'closed') return Promise.reject(new DOMException('The operation either timed out or was not allowed.', 'NotAllowedError'))
      if (w.__passkey === 'failed') return Promise.reject(new DOMException('The user attempted to register an authenticator that contains one of the credentials already registered.', 'InvalidStateError'))
      return null
    }
    const real = navigator.credentials
    Object.defineProperty(navigator, 'credentials', {
      configurable: true,
      value: {
        get: (o: CredentialRequestOptions) => refuse('get') ?? real.get(o),
        create: (o: CredentialCreationOptions) => refuse('create') ?? real.create(o),
      },
    })
  })
}

async function shot(page: Page, name: string) {
  if (!SHOTS) return
  await page.waitForTimeout(400)
  await mkdir(SHOTS, { recursive: true })
  await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: false })
}

const mode = (page: Page, m: 'closed' | 'failed' | undefined) => page.evaluate((v) => ((window as unknown as { __passkey?: string }).__passkey = v), m)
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
    await mode(page, 'failed')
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
