import { expect, type Page, test } from '@playwright/test'
import { FIXTURE_ADDRESS } from '../../src/web/fixtures/empty-account.ts'

// otto/mamoru#497 (review of PR 661): the yellow band of a recovery that waits, in a browser on fixtures. A cancel belongs to
// one request: another one that takes its place on the same Safe is a new alarm, whatever happens to the first.

test.use({ actionTimeout: 15_000 })
const DAY = 86_400_000
const request = (days: number) => ({ chainId: 8453, chain: 'Base', safe: FIXTURE_ADDRESS.toLowerCase(), module: '0x088f6cfd8bb1ddb1bb069ccb3fc1a98927d233f2', startedAt: new Date(Date.now() - DAY).toISOString(), executeAfter: new Date(Date.now() + days * DAY).toISOString(), ours: false })
type Listed = ReturnType<typeof request>
type Held = { requests?: Listed[]; answer?: Promise<void>; open?: () => void }

const band = (page: Page) => page.getByTestId('recovery-note')
const signature = (page: Page) => page.getByRole('region', { name: 'Needs your signature' })
/** What the watch lists from now on, and the page's own read of it five minutes later. */
async function lists(page: Page, requests: Listed[]) {
  await page.evaluate((r) => {
    const g = globalThis as { fixtureRecovery?: { requests?: unknown } }
    g.fixtureRecovery = { ...g.fixtureRecovery, requests: r }
  }, requests)
  await page.clock.fastForward(5 * 60_000 + 1_000)
}
async function home(page: Page, ...first: Listed[]) {
  await page.clock.install()
  await page.addInitScript(
    ([r, holds]) => {
      localStorage.setItem('mamoru.owner.credentialId.acct_fixture_01', 'Zml4dHVyZQ')
      // The passkey answers at once: what it signs is checked by the Worker, not here.
      navigator.credentials.get = async () => ({ id: 'Zml4dHVyZQ', response: { authenticatorData: new ArrayBuffer(37), clientDataJSON: new ArrayBuffer(8), signature: new ArrayBuffer(70) } }) as unknown as Credential
      const held: { requests: unknown; answer?: Promise<void>; open?: () => void } = { requests: r }
      if (holds) held.answer = new Promise<void>((done) => (held.open = done))
      ;(globalThis as { fixtureRecovery?: unknown }).fixtureRecovery = held
    },
    [first, true] as const,
  )
  await page.goto('/?recovery=base&security=l0')
  await expect(band(page)).toBeVisible()
  // One notice at a time: a signature and the account's security wait too, and neither shows.
  await expect(signature(page)).toHaveCount(0)
  await expect(page.getByTestId('security-note')).toHaveCount(0)
}
const answer = (page: Page) => page.evaluate(() => (globalThis as { fixtureRecovery?: Held }).fixtureRecovery!.open!())
async function approve(page: Page) {
  await page.getByTestId('recovery-cancel').click()
  await page.getByTestId('recovery-cancel-approve').click()
  await expect(band(page)).toContainText('passkey')
}

test('cancelled: it says so until Security is opened, and then the band goes', async ({ page }) => {
  await home(page, request(6))
  await approve(page)
  await answer(page)
  await expect(band(page)).toContainText('Cancelled on Base.')
  await expect(page.getByTestId('recovery-cancel')).toHaveCount(0)
  await page.getByTestId('recovery-security').click()
  await expect(page.getByTestId('security-panel')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('security-panel')).toHaveCount(0)
  // The watch still lists it, and it is no alarm: the next notice has the place.
  await expect(signature(page)).toBeVisible()
  await expect(band(page)).toHaveCount(0)
})

test('another request takes its place while the cancel is sent: a new alarm, and the first cancel is never said', async ({ page }) => {
  await home(page, request(6))
  await approve(page)
  await lists(page, [request(9)])
  // Its own first step: nothing of the other's is on it.
  await expect(page.getByTestId('recovery-cancel')).toBeEnabled()
  await answer(page)
  await page.clock.runFor(2_000)
  await expect(page.getByTestId('recovery-cancel')).toBeEnabled()
  await expect(band(page)).not.toContainText('ancelled')
  await lists(page, [])
  await expect(band(page)).toHaveCount(0)
})

test('otto/mamoru#652: a cancel that does not go through on Base gives the button to the one of the other network, and says so', async ({ page }) => {
  const monad = { ...request(8), accountKey: 'acct_fixture_01', chainId: 143, chain: 'Monad', safe: '0x4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e' }
  await home(page, request(6), monad)
  await expect(page.getByTestId('recovery-cancel')).toContainText('cancel on Base')
  await page.evaluate(() => {
    ;(globalThis as { fixtureRecovery?: { answer?: unknown } }).fixtureRecovery!.answer = { then: (_: unknown, no: (e: Error) => void) => no(new Error('That network does not answer.')) }
  })
  await page.getByTestId('recovery-cancel').click()
  await page.getByTestId('recovery-cancel-approve').click()
  await expect(page.getByTestId('recovery-cancel')).toContainText('cancel on Monad')
  await expect(page.getByTestId('recovery-cancel')).toBeEnabled()
  // One notice, with what went wrong by its network, and nothing that says it was cancelled.
  await expect(band(page)).toHaveCount(1)
  await expect(band(page)).toContainText('Base: not cancelled.')
  await expect(band(page)).not.toContainText('Cancelled on')
})

test('otto/mamoru#652: a cancel that did not go through is of its account: with another one in its place nothing of it is left', async ({ page }) => {
  // The session is read again when the network is back, and it can be of another account by then.
  const session = (accountKey: string) =>
    page.evaluate((k) => {
      const g = globalThis as { fixtureRecovery?: { session?: unknown } }
      g.fixtureRecovery = { ...g.fixtureRecovery, session: { accountKey: k } }
      for (const e of ['offline', 'online']) dispatchEvent(new Event(e))
    }, accountKey)
  const button = page.getByTestId('recovery-cancel')
  await home(page, request(6))
  // What waits for each of the two is here already: the one on screen goes straight to the other. This device has no passkey of the second one yet.
  await session('acct_fixture_02')
  await expect(button).toBeDisabled()
  await session('acct_fixture_01')
  await expect(button).toBeEnabled()
  await page.evaluate(() => {
    ;(globalThis as { fixtureRecovery?: { answer?: unknown } }).fixtureRecovery!.answer = { then: (_: unknown, no: (e: Error) => void) => no(new Error('That network does not answer.')) }
    localStorage.setItem('mamoru.owner.credentialId.acct_fixture_02', 'Zml4dHVyZQ')
  })
  await button.click()
  await page.getByTestId('recovery-cancel-approve').click()
  await expect(band(page)).toContainText('That network does not answer.')
  await session('acct_fixture_02')
  await expect(band(page)).not.toContainText('That network does not answer.')
  await expect(button).toBeEnabled()
})

test('otto/mamoru#615: the cancel is of the module its request waits on, not of the one Mamoru sets people up on', async ({ page }) => {
  await home(page, { ...request(12), module: '0x9bacd92f4687db306d7ded5d4513a51ea05df25b' })
  await approve(page)
  await answer(page)
  await expect(band(page)).toContainText('Cancelled on Base.')
})
