import { expect, test, type Page } from '@playwright/test'

// otto/mamoru#617 (spec 019 T5b): the strategies on an account, from the notice on Portfolio to Positions and History, with
// a scripted passkey. Runs against the fixture dev server with the live gate (nothing is signed or sent):
// `VITE_FIXTURES=1 VITE_FIXTURE_GATE=live vite --port <p>`, then
// `MAMORU_FIXTURE_LIVE=1 MAMORU_BASE_URL=http://localhost:<p> bun run e2e strategy-flow`.
test.skip(process.env.MAMORU_FIXTURE_LIVE !== '1', 'needs the fixture dev server with the live gate (see the comment at the top)')

type Prompts = { asked: { ids: number; gesture: boolean }[]; answer: 'yes' | 'closed' }
declare global {
  var passkey: Prompts
}
const scripted = (page: Page) =>
  page.addInitScript(() => {
    globalThis.passkey = { asked: [], answer: 'yes' }
    navigator.credentials.get = async (o?: CredentialRequestOptions) => {
      globalThis.passkey.asked.push({ ids: o?.publicKey?.allowCredentials?.length ?? 0, gesture: navigator.userActivation.isActive })
      await new Promise((r) => setTimeout(r, 200))
      if (globalThis.passkey.answer === 'closed') throw new DOMException('closed', 'NotAllowedError')
      const bytes = () => new Uint8Array([1, 2, 3]).buffer
      return { id: 'Zml4dHVyZQ', response: { authenticatorData: bytes(), clientDataJSON: bytes(), signature: bytes() } } as unknown as Credential
    }
  })
const prompts = (page: Page) => page.evaluate(() => globalThis.passkey.asked)
const open = async (page: Page, query: string) => {
  await scripted(page)
  await page.goto(`/?strategies=${query}`)
  await expect(page.getByTestId('tab-head')).toBeVisible()
}
const tab = (page: Page, name: 'Positions' | 'History' | 'Portfolio') => page.locator('nav').getByText(name).locator('visible=true').first().click()
const stage = (page: Page) => page.locator('.sg-stage')
const notice = (page: Page) => page.getByTestId('strategies-notice')
const row = (page: Page) => page.getByTestId('strategy-row')
const approve = (page: Page) => page.getByTestId('strategies-approve')
const pick = async (page: Page, s: 'vault' | 'mix') => {
  await page.locator(`[data-card="${s}"] label`).click()
  await page.getByTestId('strategies-continue').click()
  await expect(stage(page)).toHaveAttribute('data-scene', 'review')
}
const hold = async (page: Page) => {
  await expect(approve(page)).toBeEnabled()
  await approve(page).scrollIntoViewIfNeeded()
  await page.waitForTimeout(800)
  const b = (await approve(page).boundingBox())!
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2)
  await page.mouse.down()
  await page.waitForTimeout(950)
  await page.mouse.up()
}

test('100% vault, from the notice to History', async ({ page }) => {
  await open(page, 'offered')
  await notice(page).getByRole('button').click()
  await expect(page.getByRole('heading', { name: 'Introducing Mamoru Strategies' })).toBeFocused()
  await page.getByTestId('strategies-start').click()
  await pick(page, 'vault')
  await expect(stage(page)).toContainText('59% vault, 41% pools')
  await expect(stage(page)).toContainText('≈ 0.57 USDC')
  await expect(page.getByTestId('strategies-terms')).toHaveCount(0)
  await hold(page)
  await expect(page.getByRole('heading', { name: 'Done.' })).toBeFocused()
  // One prompt, for the account's passkey, still inside the gesture.
  expect(await prompts(page)).toEqual([{ ids: 1, gesture: true }])
  await page.getByTestId('strategies-finish').click()
  await expect(stage(page)).toHaveCount(0)
  // The notice that opened it is gone for good: the focus goes to the page's title.
  await expect(notice(page)).toHaveCount(0)
  await expect(page.getByRole('heading', { name: 'Portfolio' })).toBeFocused()
  await tab(page, 'Positions')
  await expect(row(page)).toContainText('100% vault')
  await expect(row(page)).toContainText('Mamoru is making the change')
  await tab(page, 'History')
  await expect(page.locator('.hist-row').first()).toContainText(/Chose 100% vault|(Changing|Changed) strategy to 100% vault/)
})

test('Keep my pools: the notice goes, nothing is signed, and Change is still there', async ({ page }) => {
  await open(page, 'offered')
  await notice(page).getByRole('button').click()
  await page.getByTestId('strategies-start').click()
  await page.getByTestId('strategies-keep').click()
  await expect(stage(page)).toHaveCount(0)
  await expect(notice(page)).toHaveCount(0)
  expect(await prompts(page)).toEqual([])
  await tab(page, 'Positions')
  await expect(row(page)).toContainText('Your pools')
  await page.getByTestId('strategy-change').click()
  await expect(stage(page)).toHaveAttribute('data-scene', 'choose')
})

test('leaving before the approval keeps the notice (S-07)', async ({ page }) => {
  await open(page, 'offered')
  await notice(page).getByRole('button').click()
  await page.getByTestId('strategies-start').click()
  await pick(page, 'vault')
  await page.keyboard.press('Escape')
  await expect(stage(page)).toHaveCount(0)
  await expect(page.getByTestId('strategies-open')).toBeFocused()
  await expect(notice(page)).toBeVisible()
})

test('the first 70 / 30 shows what the transaction does, and ends a pause only after saying so', async ({ page }) => {
  await open(page, 'paused')
  await tab(page, 'Positions')
  await page.getByTestId('strategy-change').click()
  await pick(page, 'mix')
  await expect(page.getByTestId('strategies-warning')).toContainText('A guardian key has paused Mamoru')
  const terms = page.getByTestId('strategies-terms')
  await terms.getByText('What you approve').click()
  await expect(terms).toContainText('It opens no position in any pool.')
  await expect(terms).not.toContainText('A guardian key')
  await hold(page)
  await expect(page.getByRole('heading', { name: 'Done.' })).toBeFocused()
  expect(await prompts(page)).toEqual([{ ids: 1, gesture: true }])
  await page.getByTestId('strategies-finish').click()
  await expect(page.getByTestId('strategy-change')).toBeFocused()
  await expect(row(page)).toContainText('70 / 30')
  await expect(row(page)).toContainText(/Waiting for your approval to confirm|Mamoru is making the change/)
})

test('a closed passkey prompt changes nothing, and the review is ready for another try', async ({ page }) => {
  await open(page, 'offered')
  await tab(page, 'Positions')
  await page.getByTestId('strategy-change').click()
  await pick(page, 'vault')
  await page.evaluate(() => (globalThis.passkey.answer = 'closed'))
  await hold(page)
  const dialog = page.getByTestId('passkey-problem')
  await expect(dialog).toHaveAttribute('data-kind', 'cancelled')
  await page.getByTestId('passkey-problem-close').click()
  await expect(dialog).toBeHidden()
  await expect(stage(page)).toHaveAttribute('data-scene', 'review')
  await page.evaluate(() => (globalThis.passkey.answer = 'yes'))
  await hold(page)
  await expect(page.getByRole('heading', { name: 'Done.' })).toBeFocused()
})

test('refused before the approval: it says why, and tries again', async ({ page }) => {
  await open(page, 'refused')
  await tab(page, 'Positions')
  await page.getByTestId('strategy-change').click()
  await pick(page, 'vault')
  await expect(stage(page).getByRole('alert')).toHaveText('USDC is on its way between your networks. Choose once it lands.')
  await expect(approve(page)).toHaveCount(0)
  await page.getByTestId('strategies-recheck').click()
  await expect(approve(page)).toBeEnabled()
  expect(await prompts(page)).toEqual([])
})

for (const [name, says] of [
  ['expired', 'This approval expired. Nothing changed. Approve it again.'],
  ['silent', 'Mamoru did not answer, so your choice may have gone through. Look in Positions before you approve again.'],
] as const)
  test(`${name}: the strategy is read again, and nothing is called done`, async ({ page }) => {
    await open(page, name)
    await tab(page, 'Positions')
    await page.getByTestId('strategy-change').click()
    await pick(page, 'vault')
    await hold(page)
    await expect(stage(page).getByRole('alert')).toHaveText(says)
    await expect(stage(page)).toHaveAttribute('data-scene', 'review')
    // A new approval is a new passkey prompt.
    await hold(page)
    await expect(page.getByRole('heading', { name: 'Done.' })).toBeFocused()
    expect(await prompts(page)).toHaveLength(2)
  })

test('taken with its answer lost: done, with one approval', async ({ page }) => {
  await open(page, 'unsure')
  await tab(page, 'Positions')
  await page.getByTestId('strategy-change').click()
  await pick(page, 'vault')
  await hold(page)
  await expect(page.getByRole('heading', { name: 'Done.' })).toBeFocused()
  expect(await prompts(page)).toHaveLength(1)
})

test('without a cost the approval waits', async ({ page }) => {
  await open(page, 'nocost')
  await tab(page, 'Positions')
  await page.getByTestId('strategy-change').click()
  await pick(page, 'vault')
  await expect(stage(page)).toContainText('Not available')
  await expect(approve(page)).toBeDisabled()
  await stage(page).getByRole('button', { name: 'Try again' }).click()
  await expect(stage(page)).toContainText('Not available')
})

test('on 70 / 30: no notice, its name on Positions, and it is not a change to choose it again', async ({ page }) => {
  await open(page, 'mix')
  await expect(page.getByTestId('tab-head')).toContainText('Portfolio')
  await expect(notice(page)).toHaveCount(0)
  await tab(page, 'Positions')
  await expect(row(page)).toContainText('70 / 30')
  await page.getByTestId('strategy-change').click()
  await page.locator('[data-card="mix"] label').click()
  await expect(page.getByTestId('strategies-continue')).toBeDisabled()
  await expect(page.getByTestId('strategies-continue')).toHaveText('Your strategy now')
  await expect(page.getByTestId('strategies-keep')).toHaveCount(0)
  await pick(page, 'vault')
  await expect(stage(page)).toContainText('70% vault, 30% bitcoin')
  // On its policy already: an assertion, with no transaction to read.
  await expect(page.getByTestId('strategies-terms')).toHaveCount(0)
})

test('S-13: with one way back in there is no notice, and the security one shows', async ({ page }) => {
  await open(page, 'offered&security=l0')
  await expect(page.getByTestId('security-note')).toBeVisible()
  await expect(notice(page)).toHaveCount(0)
})

test('S-11: with the flag off there is nothing of it', async ({ page }) => {
  await scripted(page)
  await page.goto('/?braismoney=v23')
  await tab(page, 'Positions')
  await expect(page.getByTestId('working')).toBeVisible()
  await expect(row(page)).toHaveCount(0)
})
