import { expect, test, type Page } from '@playwright/test'
import { FIXTURE_ACCOUNT_KEY } from '../../src/web/fixtures/empty-account.ts'

// otto/mamoru#617 (spec 019 T5b): the strategies on an account, from the notice on Portfolio to Positions and History, with
// a scripted passkey. Runs against the fixture dev server with the live gate (nothing is signed or sent):
// `VITE_FIXTURES=1 VITE_FIXTURE_GATE=live vite --port <p>`, then
// `MAMORU_FIXTURE_LIVE=1 MAMORU_BASE_URL=http://localhost:<p> bun run e2e strategy-flow`.
test.skip(process.env.MAMORU_FIXTURE_LIVE !== '1', 'needs the fixture dev server with the live gate (see the comment at the top)')

/** `over`: the WebAuthn challenge, in hex. `calls`: how much the app had asked the Worker for by then. */
type Prompts = { asked: { ids: number; gesture: boolean; over: string; calls: number }[]; answer: 'yes' | 'closed' | 'open' }
declare global {
  var passkey: Prompts
  var strategyCalls: string[] | undefined
}
/** The fixture's challenge, and the hash of its nth transaction. */
const CHALLENGE = Buffer.from('fixture-challenge-32-bytes-long-009').toString('hex')
const hashOf = (calls: number) => calls.toString(16).padStart(64, 'c')
const scripted = (page: Page) =>
  page.addInitScript(() => {
    globalThis.passkey = { asked: [], answer: 'yes' }
    navigator.credentials.get = async (o?: CredentialRequestOptions) => {
      globalThis.passkey.asked.push({ ids: o?.publicKey?.allowCredentials?.length ?? 0, gesture: navigator.userActivation.isActive, over: [...new Uint8Array(o!.publicKey!.challenge as ArrayBuffer)].map((b) => b.toString(16).padStart(2, '0')).join(''), calls: globalThis.strategyCalls?.length ?? 0 })
      await new Promise((r) => setTimeout(r, 200))
      while (globalThis.passkey.answer === 'open') await new Promise((r) => setTimeout(r, 50))
      if (globalThis.passkey.answer === 'closed') throw new DOMException('closed', 'NotAllowedError')
      const bytes = () => new Uint8Array([1, 2, 3]).buffer
      return { id: 'Zml4dHVyZQ', response: { authenticatorData: bytes(), clientDataJSON: bytes(), signature: bytes() } } as unknown as Credential
    }
  })
const prompts = (page: Page) => page.evaluate(() => globalThis.passkey.asked)
const calls = (page: Page) => page.evaluate(() => globalThis.strategyCalls ?? [])
const open = async (page: Page, query: string) => {
  await scripted(page)
  await page.goto(`/?strategies=${query}`)
  await expect(page.getByTestId('tab-head')).toBeVisible()
}
const tab = (page: Page, name: 'Positions' | 'History' | 'Portfolio') => page.locator('nav').getByText(name).locator('visible=true').first().click()
const stage = (page: Page) => page.locator('.sg-stage')
const notice = (page: Page) => page.getByTestId('strategies-notice')
const row = (page: Page) => page.getByTestId('strategy-row')
/** What Home says of an approval that came to nothing: the one notice. One that is on its way, or that nobody can say of, is the line under the title. */
const refused = (page: Page) => page.getByTestId('strategy-refused')
const line = (page: Page) => page.getByTestId('tab-doing')
const LOOKS = 'Mamoru is checking your new strategy.'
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
  // One prompt over what the Worker asked to be signed, inside the gesture and with nothing requested before it; then the
  // choice, and what the Worker has.
  const [asked, ...more] = await prompts(page)
  expect(more).toEqual([])
  expect(asked).toMatchObject({ ids: 1, gesture: true, over: CHALLENGE })
  // It closed as it was signed: the answer comes after it.
  await expect.poll(async () => (await calls(page)).slice(asked!.calls)).toEqual(['choose:vault', 'strategy'])
  const all = await calls(page)
  expect(all[asked!.calls - 1]).toBe('challenge:vault')
  await page.getByTestId('strategies-finish').click()
  await expect(stage(page)).toHaveCount(0)
  expect(await calls(page)).toEqual(all)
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
  const [asked, ...more] = await prompts(page)
  expect(more).toEqual([])
  await expect.poll(async () => (await calls(page)).slice(asked!.calls - 1)).toEqual(['move-prepare', 'move', 'strategy'])
  const all = await calls(page)
  // The hash of the transaction that was read, and no other.
  expect(asked).toMatchObject({ ids: 1, gesture: true, over: hashOf(asked!.calls) })
  await page.getByTestId('strategies-finish').click()
  await expect(page.getByTestId('strategy-change')).toBeFocused()
  await expect(row(page)).toContainText('70 / 30')
  // Also once the account runs its policy.
  await expect(row(page)).toContainText('Mamoru is making the change', { timeout: 20_000 })
  expect(await calls(page)).toEqual(all)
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

test('expired: the strategy is read again before another approval, and nothing is called done', async ({ page }) => {
  await open(page, 'expired')
  await tab(page, 'Positions')
  await page.getByTestId('strategy-change').click()
  await pick(page, 'vault')
  await hold(page)
  await expect(stage(page).getByRole('alert')).toHaveText('This approval expired. Nothing changed. Approve it again.')
  await expect(stage(page)).toHaveAttribute('data-scene', 'review')
  await expect(approve(page)).toBeEnabled()
  const all = await calls(page)
  expect(all.slice((await prompts(page))[0]!.calls)).toEqual(['choose:vault', 'strategy', 'challenge:vault'])
  // A new approval is a new passkey prompt.
  await hold(page)
  await expect(page.getByRole('heading', { name: 'Done.' })).toBeFocused()
  expect(await prompts(page)).toHaveLength(2)
})

test('no answer: nothing can be approved until its minute went by and the strategy, read after it, does not have the choice', async ({ page }) => {
  await page.clock.install()
  await open(page, 'silent')
  await tab(page, 'Positions')
  await page.getByTestId('strategy-change').click()
  await pick(page, 'vault')
  await hold(page)
  await expect(stage(page).getByRole('alert')).toHaveText('Mamoru did not answer. Your choice may have gone through.')
  await expect(stage(page).getByRole('alert')).toBeFocused()
  await expect(approve(page)).toHaveCount(0)
  // Also from a stage opened again.
  await page.keyboard.press('Escape')
  await expect(stage(page)).toHaveCount(0)
  await page.getByTestId('strategy-change').click()
  await pick(page, 'vault')
  await expect(approve(page)).toHaveCount(0)
  // Read again at once it says nothing: it may still be on its way.
  const recheck = page.getByTestId('strategies-recheck')
  await expect(recheck).toHaveText('Check again')
  await recheck.click()
  await expect(recheck).toHaveText('Check again')
  await expect(stage(page).getByRole('alert')).toHaveText('Mamoru did not answer. Your choice may have gone through.')
  await expect(approve(page)).toHaveCount(0)
  // By itself, a minute later.
  await page.clock.fastForward('01:05')
  await expect(stage(page).getByRole('alert')).toHaveText('Mamoru did not get your choice, so your strategy did not change.')
  await expect(approve(page)).toHaveCount(0)
  const before = (await calls(page)).length
  await recheck.click()
  await expect(approve(page)).toBeEnabled()
  expect((await calls(page)).slice(before)).toEqual(['challenge:vault'])
  await hold(page)
  await expect(page.getByRole('heading', { name: 'Done.' })).toBeFocused()
  expect(await prompts(page)).toHaveLength(2)
})

test('taken, and the strategy could not be read: read again it is done, with one approval', async ({ page }) => {
  await open(page, 'unread')
  await tab(page, 'Positions')
  await page.getByTestId('strategy-change').click()
  await pick(page, 'vault')
  await hold(page)
  await expect(stage(page).getByRole('alert')).toHaveText('Your approval went through, but your choice does not show yet.')
  await expect(approve(page)).toHaveCount(0)
  await page.getByTestId('strategies-recheck').click()
  await expect(page.getByRole('heading', { name: 'Done.' })).toBeFocused()
  expect(await prompts(page)).toHaveLength(1)
})

for (const s of ['vault', 'mix'] as const)
  test(`${s}, taken with its answer lost: done, with one approval`, async ({ page }) => {
    await open(page, 'unsure')
    await tab(page, 'Positions')
    await page.getByTestId('strategy-change').click()
    await pick(page, s)
    await hold(page)
    // The choice, or the transaction in the history, is looked for without being asked.
    await expect(page.getByRole('heading', { name: 'Done.' })).toBeFocused()
    expect(await prompts(page)).toHaveLength(1)
  })

test('the first 70 / 30 with no answer: it is looked for, and nothing is approved meanwhile, also once the page is loaded again (#680)', async ({ page }) => {
  const looking = 'Mamoru is checking your new strategy.'
  await open(page, 'silent')
  await tab(page, 'Positions')
  await page.getByTestId('strategy-change').click()
  await pick(page, 'mix')
  await hold(page)
  await expect(stage(page).getByRole('alert')).toHaveText(looking)
  await expect(approve(page)).toHaveCount(0)
  await expect(line(page)).toHaveText('')
  await page.keyboard.press('Escape')
  await tab(page, 'Portfolio')
  await expect(line(page)).toHaveText(looking)
  await expect(notice(page)).toHaveCount(0)
  // The page is lost; the address of a tab does not name the case.
  await page.goto('/?strategies=silent')
  await expect(line(page)).toHaveText(looking)
  await tab(page, 'Positions')
  await page.getByTestId('strategy-change').click()
  await pick(page, 'mix')
  await expect(stage(page).getByRole('alert')).toHaveText(looking)
  await expect(approve(page)).toHaveCount(0)
  expect((await calls(page)).filter((c) => c.startsWith('move'))).toEqual([])
})

for (const [query, says] of [['strategies=silent', 'Mamoru is checking your new strategy.'], ['strategies=silent&lost=never', null]] as const)
  test(`an earlier 70 / 30 that could not be checked: it is asked about before another one (${says ? 'it is being worked on' : 'it never was sent'})`, async ({ page }) => {
    await scripted(page)
    await page.addInitScript((account) => {
      const id = `${(Date.now() - 600_000).toString(16).padStart(12, '0')}${'5a7e'.repeat(8)}`
      localStorage.setItem(`mamoru:lost:${id}`, JSON.stringify({ id, accountKey: account, kind: 'strategy', at: Date.now() - 600_000, state: 'unchecked', overAt: Date.now() }))
    }, FIXTURE_ACCOUNT_KEY)
    await page.goto(`/?${query}`)
    await tab(page, 'Positions')
    await page.getByTestId('strategy-change').click()
    await pick(page, 'mix')
    await expect(stage(page).getByRole('alert')).toHaveText('Mamoru could not check your new strategy. Look at History before you approve it again.')
    await expect(approve(page)).toHaveCount(0)
    await page.waitForTimeout(6_000)
    await page.getByTestId('strategies-recheck').click()
    if (says) {
      await expect(stage(page).getByRole('alert')).toHaveText(says)
      await expect(approve(page)).toHaveCount(0)
    } else await expect(approve(page)).toBeEnabled()
    expect(await prompts(page)).toHaveLength(0)
  })

test('a first 70 / 30 that lost its answer and that nobody can say of: once its notice is closed nothing is left of it, and a strategy is asked for again', async ({ page }) => {
  test.setTimeout(60_000)
  await page.clock.install()
  await open(page, 'silent&lost=unchecked')
  await notice(page).getByRole('button').click()
  await page.getByTestId('strategies-start').click()
  await pick(page, 'mix')
  await hold(page)
  await expect(stage(page).getByRole('alert')).toContainText(LOOKS)
  await page.keyboard.press('Escape')
  await expect(line(page)).toHaveText(LOOKS)
  await expect(notice(page)).toHaveCount(0)
  await page.clock.fastForward(60_000)
  await page.clock.fastForward(125_000)
  const lost = page.getByTestId('lost-note')
  await expect(lost).toContainText('Mamoru could not check your new strategy. Look at History before you approve it again.')
  await expect(line(page)).toHaveText('')
  await lost.getByRole('button', { name: 'Close' }).click()
  await expect(lost).toHaveCount(0)
  await expect(line(page)).toHaveText('')
  await expect(notice(page)).toBeVisible()
})
test('one that was not sent, of another tab: it is approved again from its notice', async ({ page }) => {
  await open(page, 'vault')
  await expect(row(page).or(page.getByTestId('security-note')).first()).toBeVisible()
  const id = await lostElsewhere(page, 20_000)
  await page.evaluate((id) => {
    const key = `mamoru:lost:${id}`
    localStorage.setItem(key, JSON.stringify({ ...JSON.parse(localStorage.getItem(key)!), state: 'never', overAt: Date.now() }))
    dispatchEvent(new StorageEvent('storage', { key }))
  }, id)
  const lost = page.getByTestId('lost-note')
  await expect(lost).toContainText('Your new strategy was not sent.')
  await lost.getByRole('button', { name: 'Approve again' }).click()
  await expect(stage(page)).toHaveAttribute('data-scene', 'review')
  await expect(stage(page)).toHaveAttribute('data-pick', 'mix')
  await expect(approve(page)).toBeEnabled()
  await expect(lost).toHaveCount(0)
})

// otto/mamoru#682: what is shown at once is what the owner chose, with its true state (spec 019 ST-03, 1 January 2027).
/** Every different text of the strategy's row from now on. */
const watchRow = (page: Page) =>
  page.evaluate(() => {
    const seen = ((window as unknown as { rowSaid: string[] }).rowSaid = [] as string[])
    const look = () => {
      const t = document.querySelector('[data-testid="strategy-row"]')?.textContent ?? 'none'
      if (seen.at(-1) !== t) seen.push(t)
      requestAnimationFrame(look)
    }
    look()
  })
const rowSaid = (page: Page) => page.evaluate(() => (window as unknown as { rowSaid: string[] }).rowSaid)
const signedHere = async (page: Page, s: 'vault' | 'mix') => {
  await tab(page, 'Positions')
  await page.getByTestId('strategy-change').click()
  await pick(page, s)
  await hold(page)
  await expect(page.getByRole('heading', { name: 'Done.' })).toBeFocused()
}
const signed = async (page: Page, query: string, s: 'vault' | 'mix') => {
  await open(page, query)
  await signedHere(page, s)
}
const approved = async (page: Page, query: string, s: 'vault' | 'mix') => {
  await signed(page, query, s)
  // Nobody answered yet.
  expect((await calls(page)).at(-1)).toBe(s === 'vault' ? 'choose:vault' : 'move')
}

test('100% vault while it is being sent: its name and the change, nothing else to approve, and the answer changes nothing', async ({ page }) => {
  await approved(page, 'slow&late=approval:15000', 'vault')
  await page.getByTestId('strategies-finish').click()
  await expect(stage(page)).toHaveCount(0)
  await tab(page, 'Portfolio')
  await expect(line(page)).toHaveText('New strategy: 100% vault.')
  await tab(page, 'Positions')
  await expect(line(page)).toHaveText('')
  await watchRow(page)
  await expect(row(page)).toContainText('100% vault')
  await expect(row(page)).toContainText('Mamoru is making the change')
  await expect(page.getByRole('button', { name: 'Withdraw', exact: true })).toBeDisabled()
  // The same one is not a change, and the other one waits.
  await page.getByTestId('strategy-change').click()
  await page.locator('[data-card="vault"] label').click()
  await expect(page.getByTestId('strategies-continue')).toBeDisabled()
  await expect(page.getByTestId('strategies-continue')).toHaveText('Mamoru is making the change')
  await pick(page, 'mix')
  await expect(approve(page)).toBeDisabled()
  expect((await calls(page)).at(-1)).toBe('choose:vault')
  await page.keyboard.press('Escape')
  // Answered, and read again.
  await expect.poll(async () => (await calls(page)).at(-1), { timeout: 20_000 }).toBe('strategy')
  await expect(page.getByRole('button', { name: 'Withdraw', exact: true })).toBeEnabled()
  await page.waitForTimeout(1_500)
  expect(await rowSaid(page)).toHaveLength(1)
  expect(await prompts(page)).toHaveLength(1)
  // It went as it was shown: there is nothing to tell. Looked at once, as a notice goes by itself.
  expect(await page.getByTestId('toast').textContent()).toBe('')
})

test('the first 70 / 30 while it is being sent: the change is being made, and the notice and Withdraw go with it', async ({ page }) => {
  await open(page, 'slow')
  await notice(page).getByRole('button').click()
  await page.getByTestId('strategies-start').click()
  await pick(page, 'mix')
  await hold(page)
  await page.getByTestId('strategies-finish').click()
  await expect(stage(page)).toHaveCount(0)
  expect((await calls(page)).at(-1)).toBe('move')
  await expect(notice(page)).toHaveCount(0)
  await expect(line(page)).toHaveText('New strategy: 70 / 30.')
  await expect(page.getByRole('button', { name: 'Withdraw', exact: true })).toBeDisabled()
  await tab(page, 'Positions')
  await expect(line(page)).toHaveText('')
  await watchRow(page)
  await expect(row(page)).toContainText('70 / 30')
  await expect(row(page)).toContainText('Mamoru is making the change')
  await expect.poll(async () => (await calls(page)).at(-1), { timeout: 10_000 }).toBe('strategy')
  await page.waitForTimeout(1_500)
  // Once it is confirmed the engine goes on, and no earlier strategy, or none, was there in between.
  expect((await rowSaid(page)).filter((t) => !t.includes('70 / 30'))).toEqual([])
})

test('its answer comes after the account has it: Withdraw is still off, and the line still says why', async ({ page }) => {
  test.setTimeout(60_000)
  await approved(page, 'slow&late=approval:20000', 'mix')
  await page.getByTestId('strategies-finish').click()
  // The account says it with one of its own reads.
  await expect(row(page)).toContainText('Mamoru is making the change', { timeout: 17_000 })
  await tab(page, 'Portfolio')
  await expect(page.getByRole('button', { name: 'Withdraw', exact: true })).toBeDisabled()
  await expect(line(page)).toHaveText('New strategy: 70 / 30.')
  // And both are over with the answer.
  await expect(page.getByRole('button', { name: 'Withdraw', exact: true })).toBeEnabled({ timeout: 25_000 })
  await expect(line(page)).toHaveText('')
})

for (const [s, query] of [['vault', 'slowno'], ['mix', 'slowno&lost=never']] as const)
  test(`${s}, refused with the stage closed: the earlier one is back, and one line says why`, async ({ page }) => {
    await approved(page, query, s)
    await page.getByTestId('strategies-finish').click()
    await expect(row(page)).toContainText(s === 'vault' ? '100% vault' : '70 / 30')
    const why = page.getByText('USDC is on its way between your networks. Choose once it lands.')
    await expect(why).toBeVisible({ timeout: 10_000 })
    await expect(why).toHaveCount(1)
    await expect(row(page)).toContainText('Your pools')
    await expect(row(page)).not.toContainText('Mamoru is making the change')
    await tab(page, 'Portfolio')
    await expect(page.getByRole('button', { name: 'Withdraw', exact: true })).toBeEnabled()
    await expect(line(page)).toHaveText('')
  })

for (const [s, query] of [['vault', 'slowno'], ['mix', 'slowno&lost=never']] as const)
  test(`${s}, refused with the stage open: the review is back and says why, and it can be approved again`, async ({ page }) => {
    await approved(page, query, s)
    await expect(stage(page)).toHaveAttribute('data-scene', 'review', { timeout: 10_000 })
    await expect(stage(page).getByRole('alert')).toContainText('USDC is on its way between your networks. Choose once it lands.')
    await expect(stage(page).getByRole('alert')).toBeFocused()
    await hold(page)
    await expect(page.getByRole('heading', { name: 'Done.' })).toBeFocused()
    expect(await prompts(page)).toHaveLength(2)
  })

// Taken, and then not gone through: the history says it, seconds or minutes after the close did.
for (const [query, says] of [
  ['fails', 'That did not go through. Nothing has moved. Try again.'],
  ['beaten', 'Mamoru stopped first, so your strategy did not change.'],
] as const)
  test(`the first 70 / 30, taken and then not gone through (${query}), with the stage left open: the review is back and says why`, async ({ page }) => {
    await signed(page, query, 'mix')
    await expect.poll(async () => (await calls(page)).at(-1)).toBe('strategy')
    await expect(stage(page)).toContainText('Your strategy is 70 / 30.')
    await expect(stage(page)).toHaveAttribute('data-scene', 'review', { timeout: 15_000 })
    await expect(stage(page).getByRole('alert')).toHaveText(says)
    await expect(stage(page).getByRole('alert')).toBeFocused()
    // The stage says it: the page under it does not.
    await expect(page.getByTestId('retry-note')).toHaveCount(0)
    await expect(refused(page)).toHaveCount(0)
    if (query === 'beaten') return
    await page.getByTestId('strategies-recheck').click()
    await hold(page)
    await expect(page.getByRole('heading', { name: 'Done.' })).toBeFocused()
    expect(await prompts(page)).toHaveLength(2)
  })

test('taken and then not gone through, with the stage closed: one line says so, and it is approved again from there', async ({ page }) => {
  await signed(page, 'fails', 'mix')
  await page.getByTestId('strategies-finish').click()
  const line = page.getByTestId('retry-note')
  await expect(line).toContainText('Your new strategy did not go through.', { timeout: 15_000 })
  await expect(line).toHaveCount(1)
  await expect(refused(page)).toHaveCount(0)
  await expect(page.locator('.sign-band')).toHaveCount(0)
  await tab(page, 'History')
  await expect(page.getByTestId('history')).toContainText('70 / 30 did not go through')
  await tab(page, 'Portfolio')
  await line.getByRole('button', { name: 'Approve again' }).click()
  await expect(stage(page)).toHaveAttribute('data-scene', 'review')
  await expect(stage(page)).toHaveAttribute('data-pick', 'mix')
  await hold(page)
  await expect(page.getByRole('heading', { name: 'Done.' })).toBeFocused()
  expect(await prompts(page)).toHaveLength(2)
})

/** Why the first approval is refused with `slowno`. */
const WHY = 'USDC is on its way between your networks. Choose once it lands.'
/** The `70 / 30` of an hour ago, in the history of the account. */
const gone = async (page: Page) => {
  const line = page.getByTestId('retry-note')
  await expect(line).toContainText('Your new strategy did not go through.')
  await expect(page.locator('.sign-band')).toHaveCount(0)
  return line
}
const itsRow = (page: Page) => page.locator('.hist-row', { hasText: '70 / 30 did not go through' })

test('a 70 / 30 that did not go through, and then 100% vault: it is not offered again over that choice', async ({ page }) => {
  await open(page, 'failed&late=approval:8000')
  const line = await gone(page)
  await tab(page, 'History')
  await expect(itsRow(page).getByRole('button', { name: 'Approve again' })).toBeEnabled()
  await signedHere(page, 'vault')
  await page.getByTestId('strategies-finish').click()
  // Not while that one is being sent either.
  await expect(line).toHaveCount(0, { timeout: 1_000 })
  await tab(page, 'History')
  await expect(itsRow(page).getByRole('button', { name: 'Approve again' })).toBeDisabled()
  await tab(page, 'Positions')
  await expect(row(page)).toContainText('100% vault')
  await expect(page.getByRole('button', { name: 'Withdraw', exact: true })).toBeEnabled({ timeout: 20_000 })
  await expect(line).toHaveCount(0)
  await tab(page, 'History')
  await expect(itsRow(page)).toHaveCount(1)
  await expect(itsRow(page).getByRole('button', { name: 'Approve again' })).toHaveCount(0)
  await tab(page, 'Portfolio')
  await expect(page.getByTestId('security-note')).toBeVisible()
})

test('a 70 / 30 that did not go through is closed for good, and its row in History stays', async ({ page }) => {
  await open(page, 'failed')
  const line = await gone(page)
  await expect(line.getByRole('button')).toHaveText(['Approve again', 'Close'])
  await line.getByRole('button', { name: 'Close' }).click()
  for (const again of [false, true]) {
    if (again) await page.goto('/?strategies=failed')
    await expect(page.getByTestId('security-note')).toBeVisible()
    await expect(line).toHaveCount(0)
    await tab(page, 'History')
    await expect(itsRow(page).getByRole('button', { name: 'Approve again' })).toBeVisible()
  }
})

test('a page that opens with one that did not go through says one thing from the first, whatever is read first', async ({ page }) => {
  test.setTimeout(60_000)
  await page.addInitScript(() => {
    const seen = ((window as unknown as { seen: Set<string> }).seen = new Set<string>())
    new MutationObserver(() => {
      for (const id of ['retry-note', 'security-note']) if (document.querySelector(`[data-testid="${id}"]`)) seen.add(id)
    }).observe(document, { childList: true, subtree: true })
  })
  // Also where a second signer is missing: that one does not wait for the strategy by itself.
  for (const [query, only] of [['failed', 'retry-note'], ['failed&security=l1&offer', 'retry-note'], ['later', 'security-note']] as const) {
    await open(page, query)
    await expect(page.getByTestId(only)).toBeVisible()
    await expect(page.getByRole('button', { name: 'Withdraw', exact: true })).toBeEnabled()
    await page.waitForTimeout(1_500)
    expect([query, await page.evaluate(() => [...(window as unknown as { seen: Set<string> }).seen])]).toEqual([query, [only]])
  }
})

test('a 70 / 30 that did not go through, and then a refusal of 100% vault: one line, and the first one is back once that is read', async ({ page }) => {
  await open(page, 'failedno&late=approval:5000')
  await gone(page)
  await signedHere(page, 'vault')
  await page.getByTestId('strategies-finish').click()
  await expect(refused(page)).toContainText(WHY)
  await expect(page.getByTestId('retry-note')).toHaveCount(0)
  await refused(page).getByRole('button', { name: 'Close' }).click()
  await expect(page.getByTestId('retry-note')).toHaveCount(1)
})

// otto/mamoru#682: while nobody can say what came of one, nothing else can be signed, from wherever it is asked for.
const UNSURE = 'Mamoru did not answer. Your choice may have gone through.'
type World = { strategyWorld: { elsewhere: (s: 'vault' | 'mix') => void; turnsUp: (id: string, state?: 'submitted' | 'failed') => void; halts: () => void; deaf: boolean } }
/** `100% vault` approved, and its answer lost: the review says so. */
const adrift = async (page: Page, query: string) => {
  await open(page, query)
  await tab(page, 'Positions')
  await page.getByTestId('strategy-change').click()
  await pick(page, 'vault')
  await hold(page)
  await expect(stage(page).getByRole('alert')).toHaveText(UNSURE)
}

test('a 70 / 30 that did not go through is not approved again while nobody can say of a later choice, and then not at all', async ({ page }) => {
  await adrift(page, 'failedadrift&late=approval:20000')
  await page.keyboard.press('Escape')
  await expect(stage(page)).toHaveCount(0)
  await tab(page, 'History')
  const again = itsRow(page).getByRole('button', { name: 'Approve again' })
  await expect(again).toBeDisabled()
  await expect(line(page)).toHaveText(LOOKS)
  await expect(refused(page)).toHaveCount(0)
  // It gets there.
  await expect(again).toHaveCount(0, { timeout: 45_000 })
  await expect(line(page)).toHaveText('')
  await expect(refused(page)).toHaveCount(0)
  await tab(page, 'Positions')
  await expect(row(page)).toContainText('100% vault')
  expect(await prompts(page)).toHaveLength(1)
})

test('no answer, and read again at once: the choice may still be on its way, so nothing else is approved until it is there', async ({ page }) => {
  await adrift(page, 'adrift&late=approval:15000')
  const before = (await calls(page)).length
  await page.getByTestId('strategies-recheck').click()
  await expect.poll(async () => (await calls(page)).slice(before)).toEqual(['strategy'])
  await page.waitForTimeout(1_000)
  await expect(stage(page).getByRole('alert')).toHaveText(UNSURE)
  await expect(approve(page)).toHaveCount(0)
  await expect(page.getByRole('heading', { name: 'Done.' })).toBeFocused({ timeout: 45_000 })
  expect(await prompts(page)).toHaveLength(1)
})

test('no answer, and the strategy cannot be read from then on: it is not said that the choice did not arrive', async ({ page }) => {
  await page.clock.install()
  await adrift(page, 'adrift&late=approval:40000')
  await page.keyboard.press('Escape')
  await page.clock.fastForward(16_000)
  await expect.poll(async () => (await calls(page)).filter((c) => c === 'strategy').length).toBeGreaterThan(2)
  await page.evaluate(() => void ((window as unknown as World).strategyWorld.deaf = true))
  for (let s = 0; s < 4; s++) await page.clock.runFor(15_000)
  await tab(page, 'Portfolio')
  await expect(line(page)).toHaveText(LOOKS)
  // Nothing to choose meanwhile, also once the page has all that it waits for.
  await page.waitForTimeout(1_500)
  for (const other of [notice(page), refused(page)]) await expect(other).toHaveCount(0)
  await page.evaluate(() => void ((window as unknown as World).strategyWorld.deaf = false))
  await page.clock.runFor(16_000)
  await expect(line(page)).toHaveText('')
  await expect(refused(page)).toHaveCount(0)
  await tab(page, 'Positions')
  await expect(row(page)).toContainText('100% vault')
})

test('locked while the strategy is read for one that was found: what is known of it then is not said to who opens it again', async ({ page }) => {
  await page.clock.install()
  await open(page, 'unsure&settings')
  await tab(page, 'Positions')
  await page.getByTestId('strategy-change').click()
  await pick(page, 'mix')
  await page.evaluate(() => void ((window as unknown as World).strategyWorld.deaf = true))
  await hold(page)
  const reads = async () => (await calls(page)).filter((c) => c === 'strategy').length
  const before = await reads()
  await expect.poll(reads, { timeout: 15_000 }).toBeGreaterThan(before)
  // No time goes by: that read waits for its next try.
  await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now() + 400)))
  await page.getByTestId('strategies-finish').click()
  await page.clock.runFor(450)
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.clock.runFor(100)
  await page.getByRole('button', { name: 'Lock', exact: true }).click()
  await page.clock.resume()
  await page.getByRole('button', { name: /unlock/i }).click()
  await expect(page.getByRole('button', { name: 'Withdraw', exact: true })).toBeVisible()
  await page.waitForTimeout(4_000)
  await expect(refused(page)).toHaveCount(0)
})

test('an earlier 70 / 30 turns up in the history while 100% vault is being sent: what came of the vault is still said', async ({ page }) => {
  const id = `${(Date.now() - 600_000).toString(16).padStart(12, '0')}${'5a7e'.repeat(8)}`
  await page.addInitScript(
    ([id, accountKey]) => localStorage.setItem(`mamoru:lost:${id}`, JSON.stringify({ id, accountKey, kind: 'strategy', at: Date.now() - 600_000, state: 'unchecked', overAt: Date.now() })),
    [id, FIXTURE_ACCOUNT_KEY] as const,
  )
  await open(page, 'slowno&late=approval:12000')
  await signedHere(page, 'vault')
  await page.evaluate((id) => {
    ;(window as unknown as World).strategyWorld.turnsUp(id)
    for (const e of ['offline', 'online']) dispatchEvent(new Event(e))
  }, id)
  await expect.poll(() => page.evaluate((id) => localStorage.getItem(`mamoru:lost:${id}`), id), { timeout: 10_000 }).toBeNull()
  await expect(stage(page)).toContainText('Your strategy is 100% vault.')
  await expect(stage(page)).toHaveAttribute('data-scene', 'review', { timeout: 20_000 })
  await expect(stage(page).getByRole('alert')).toContainText(WHY)
})

test('answered as one that did not go through, and the history does not have it: Home says it, once', async ({ page }) => {
  await signed(page, 'fallen&late=approval:4000', 'mix')
  await page.getByTestId('strategies-finish').click()
  await expect(refused(page)).toContainText('Your new strategy did not go through.', { timeout: 15_000 })
  await expect(page.getByTestId('retry-note')).toHaveCount(0)
  await expect(page.locator('.sign-band')).toHaveCount(0)
  await refused(page).getByRole('button', { name: 'Close' }).click()
  await expect(refused(page)).toHaveCount(0)
  // What waited behind it.
  await tab(page, 'Portfolio')
  await expect(notice(page)).toBeVisible()
})

test('a strategy that did not go through is not said beside a recovery', async ({ page }) => {
  await open(page, 'failed&security=waiting')
  await expect(page.getByTestId('security-note')).toBeVisible()
  await page.waitForTimeout(4_000)
  await expect(page.getByTestId('retry-note')).toHaveCount(0)
  await tab(page, 'History')
  await expect(itsRow(page).getByRole('button', { name: 'Approve again' })).toBeEnabled()
})

test('a refusal that waits behind a recovery is still there after another one was opened from History', async ({ page }) => {
  await open(page, 'failedno&security=waiting&late=approval:5000')
  await signedHere(page, 'vault')
  await page.getByTestId('strategies-finish').click()
  await expect(page.getByRole('button', { name: 'Withdraw', exact: true })).toBeEnabled({ timeout: 20_000 })
  await expect(refused(page)).toHaveCount(0)
  await tab(page, 'History')
  await itsRow(page).getByRole('button', { name: 'Approve again' }).click()
  await expect(stage(page)).toHaveAttribute('data-pick', 'mix')
  await expect(approve(page)).toBeEnabled()
  await page.keyboard.press('Escape')
  await expect(stage(page)).toHaveCount(0)
  await tab(page, 'Positions')
  await page.getByTestId('strategy-change').click()
  await pick(page, 'vault')
  await expect(stage(page).getByRole('alert')).toHaveText(WHY)
})

test('the strategy under review is chosen on another device: it is the one in force, and there is nothing to approve', async ({ page }) => {
  await page.clock.install()
  await open(page, 'offered')
  await tab(page, 'Positions')
  await page.getByTestId('strategy-change').click()
  await pick(page, 'vault')
  await expect(approve(page)).toBeEnabled()
  await page.evaluate(() => (window as unknown as World).strategyWorld.elsewhere('vault'))
  // The strategy is read each minute.
  await page.clock.fastForward('01:01')
  await expect(stage(page)).toHaveAttribute('data-scene', 'choose', { timeout: 10_000 })
  await expect(page.getByTestId('strategies-continue')).toHaveText('Your strategy now')
  await expect(page.getByTestId('strategies-continue')).toBeDisabled()
  expect(await prompts(page)).toHaveLength(0)
})

// That one was there before the approval, so it does not take its place: what the person approved was refused, and they hear it.
for (const [deaf, prompt] of [[false, false], [true, false], [false, true], [true, true]] as const)
  test(`100% vault is chosen on another device while ${prompt ? 'the prompt of the first 70 / 30 is open' : 'the first 70 / 30 is read'}, which is then refused, and the stage closed before its answer is checked${deaf ? ', which cannot be' : ''}: Home says why`, async ({ page }) => {
    test.setTimeout(60_000)
    const world = (w: { deaf: boolean } | 'vault') =>
      page.evaluate((w) => {
        const { strategyWorld } = window as unknown as World
        if (w === 'vault') strategyWorld.elsewhere(w)
        else strategyWorld.deaf = w.deaf
      }, w)
    await page.clock.install()
    await open(page, 'slowno&late=approval:3000&lost=never')
    await tab(page, 'Positions')
    await page.getByTestId('strategy-change').click()
    await pick(page, 'mix')
    await expect(approve(page)).toBeEnabled()
    const reads = async () => (await calls(page)).filter((c) => c === 'strategy').length
    const before = await reads()
    if (prompt) {
      // A prompt is good for a minute.
      await page.clock.fastForward('00:40')
      await page.evaluate(() => void (globalThis.passkey.answer = 'open'))
      await hold(page)
      await expect.poll(async () => (await prompts(page)).length).toBe(1)
    }
    await world('vault')
    // The strategy is read each minute.
    await page.clock.fastForward(prompt ? '00:25' : '01:01')
    await expect.poll(reads).toBeGreaterThan(before)
    await expect(row(page)).toContainText('100% vault')
    if (prompt) await page.evaluate(() => void (globalThis.passkey.answer = 'yes'))
    else await hold(page)
    await expect(page.getByRole('heading', { name: 'Done.' })).toBeFocused()
    await world({ deaf: true })
    // Refused, and the strategy is being read: no time goes by until the stage is closed.
    await expect.poll(async () => (await calls(page)).slice(-2), { intervals: [50] }).toEqual(['move', 'strategy'])
    await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now() + 300)))
    await page.getByTestId('strategies-finish').click()
    await world({ deaf })
    await page.clock.resume()
    await expect(stage(page)).toHaveCount(0)
    if (deaf) await expect(line(page)).toHaveText(LOOKS, { timeout: 10_000 })
    await world({ deaf: false })
    await expect(refused(page)).toContainText(WHY, { timeout: 25_000 })
    await expect(page.getByText(WHY)).toHaveCount(1)
    await expect(row(page)).toContainText('100% vault')
    expect(await prompts(page)).toHaveLength(1)
  })

test('the stage goes by itself while it is being sent, and then it is refused: Home says why, and the stage is not back', async ({ page }) => {
  await open(page, 'slowno&late=approval:8000')
  await signedHere(page, 'vault')
  const strategies = (on: boolean) =>
    page.evaluate((on) => {
      ;(globalThis as { fixtureRecovery?: unknown }).fixtureRecovery = { session: { strategies: on } }
      for (const e of ['offline', 'online']) dispatchEvent(new Event(e))
    }, on)
  await strategies(false)
  await expect(stage(page)).toHaveCount(0)
  await strategies(true)
  await expect(refused(page)).toContainText(WHY, { timeout: 20_000 })
  await expect(stage(page)).toHaveCount(0)
})

test('its turn went to a Stop, with the stage closed: one notice says so, before the one to start again, and it goes when it is closed', async ({ page }) => {
  await signed(page, 'beaten', 'mix')
  await page.getByTestId('strategies-finish').click()
  await expect(refused(page)).toContainText('Mamoru stopped first, so your strategy did not change.', { timeout: 20_000 })
  // Past the time that Mamoru does not run, when it can be started.
  for (let i = 0; i < 10; i++) {
    for (const other of [page.locator('.sign-band'), page.getByTestId('retry-note')]) await expect(other).toHaveCount(0)
    await page.waitForTimeout(500)
  }
  await refused(page).getByRole('button', { name: 'Close' }).click()
  await expect(refused(page)).toHaveCount(0)
  await expect(page.getByTestId('retry-note')).toHaveCount(0)
})

// Whoever approved it may be looking at something else: it stays until it is read.
test('100% vault, refused with the stage closed: it stays on every tab as the one notice, and the stage opened again says it', async ({ page }) => {
  await approved(page, 'slowno', 'vault')
  await page.getByTestId('strategies-finish').click()
  await expect(refused(page)).toContainText(WHY, { timeout: 10_000 })
  await page.waitForTimeout(10_000)
  for (const t of ['Portfolio', 'History', 'Positions'] as const) {
    await tab(page, t)
    await expect(refused(page)).toHaveCount(1)
    await expect(refused(page)).toContainText(WHY)
    await expect(page.locator('.sign-band')).toHaveCount(0)
  }
  await page.getByTestId('strategy-change').click()
  // It is of no matter to the other one.
  await pick(page, 'mix')
  await expect(approve(page)).toBeEnabled()
  await expect(stage(page).getByRole('alert')).toHaveCount(0)
  await page.getByTestId('strategies-back').click()
  await pick(page, 'vault')
  await expect(stage(page).getByRole('alert')).toHaveText(WHY)
  await expect(refused(page)).toHaveCount(0)
  // Read there, it is not said again.
  await page.keyboard.press('Escape')
  await expect(stage(page)).toHaveCount(0)
  await expect(refused(page)).toHaveCount(0)
  await tab(page, 'Portfolio')
  await expect(notice(page)).toBeVisible()
})

test('a refusal on Home is closed, or approved again from there', async ({ page }) => {
  for (const button of ['Close', 'Approve again']) {
    await approved(page, 'slowno&late=approval:5000', 'vault')
    await page.getByTestId('strategies-finish').click()
    await tab(page, 'Portfolio')
    await refused(page).getByRole('button', { name: button }).click()
    await expect(refused(page)).toHaveCount(0)
    if (button === 'Close') {
      await expect(notice(page)).toBeVisible()
      continue
    }
    await expect(stage(page)).toHaveAttribute('data-pick', 'vault')
    await hold(page)
    await expect(page.getByRole('heading', { name: 'Done.' })).toBeFocused()
    expect(await prompts(page)).toHaveLength(2)
  }
})

test('100% vault that is never answered: the earlier one is back, Withdraw is on, and it is being checked until it is known', async ({ page }) => {
  await page.clock.install()
  await approved(page, 'never', 'vault')
  await page.getByTestId('strategies-finish').click()
  await expect(page.getByRole('button', { name: 'Withdraw', exact: true })).toBeDisabled()
  await expect(line(page)).toHaveText(LOOKS, { timeout: 10_000 })
  await expect(row(page)).toContainText('Your pools')
  await expect(page.getByRole('button', { name: 'Withdraw', exact: true })).toBeEnabled()
  // Nobody knows yet: there is nothing to close or to approve.
  await expect(refused(page)).toHaveCount(0)
  await page.clock.fastForward('01:05')
  await expect(refused(page)).toContainText('Mamoru did not get your choice, so your strategy did not change.')
  await expect(line(page)).toHaveText('')
  await expect(refused(page).getByRole('button')).toHaveText(['Approve again', 'Close'])
})

test('taken, and not readable until later, with the stage closed: what was said of it goes when the choice is there', async ({ page }) => {
  await signed(page, 'unread', 'vault')
  await page.getByTestId('strategies-finish').click()
  await expect(line(page)).toHaveText(LOOKS, { timeout: 10_000 })
  await expect(row(page)).toContainText('100% vault', { timeout: 25_000 })
  await expect(line(page)).toHaveText('')
  await expect(refused(page)).toHaveCount(0)
})

test('the account stops with a 70 / 30 on its way: on Positions, with no strategy to show, one line says why Withdraw is off', async ({ page }) => {
  await approved(page, 'stops&late=approval:45000', 'mix')
  await page.getByTestId('strategies-finish').click()
  // The page reads the account each 15 s.
  await expect(row(page)).toHaveCount(0, { timeout: 35_000 })
  await expect(page.getByRole('button', { name: 'Withdraw', exact: true })).toBeDisabled()
  await expect(line(page)).toHaveText('New strategy: 70 / 30.')
})

test('a withdrawal that was not sent is not approved again while a strategy is being sent', async ({ page }) => {
  await page.addInitScript((accountKey) => {
    localStorage.setItem('mamoru:lost:p_5a7e', JSON.stringify({ id: 'p_5a7e', accountKey, kind: 'transfer', amountUsdc: '50000000', at: Date.now() - 60_000, state: 'never', overAt: Date.now() - 50_000 }))
  }, FIXTURE_ACCOUNT_KEY)
  await approved(page, 'slow&late=approval:8000', 'vault')
  await page.getByTestId('strategies-finish').click()
  const again = page.getByTestId('lost-note').getByRole('button', { name: 'Approve again' })
  await expect(again).toBeDisabled()
  await expect(again).toBeEnabled({ timeout: 15_000 })
})

test('the strategy in force is no change to choose while another one is being sent', async ({ page }) => {
  await approved(page, 'slow&late=approval:8000', 'vault')
  await page.getByTestId('strategies-finish').click()
  await expect(page.getByRole('button', { name: 'Withdraw', exact: true })).toBeEnabled({ timeout: 20_000 })
  await page.getByTestId('strategy-change').click()
  await pick(page, 'mix')
  await hold(page)
  await page.getByTestId('strategies-finish').click()
  await page.getByTestId('strategy-change').click()
  await page.locator('[data-card="vault"] label').click()
  await expect(page.getByTestId('strategies-continue')).toHaveText('Your strategy now')
  await expect(page.getByTestId('strategies-continue')).toBeDisabled()
})

for (const s of ['vault', 'mix'] as const)
  test(`${s}, taken by an account that stops at that moment: it stays done, and nothing is asked again`, async ({ page }) => {
    await signed(page, 'stops', s)
    await expect.poll(async () => (await calls(page)).at(-1)).toBe('strategy')
    await page.waitForTimeout(4_000)
    await expect(stage(page)).toHaveAttribute('data-scene', 'done')
    await expect(stage(page).getByRole('alert')).toHaveCount(0)
    expect(await prompts(page)).toHaveLength(1)
  })

test('the first 70 / 30, its answer lost with the stage closed: the earlier one is back, and it is being checked', async ({ page }) => {
  await open(page, 'silent')
  await tab(page, 'Positions')
  await page.getByTestId('strategy-change').click()
  await pick(page, 'mix')
  await hold(page)
  // Closed before the passkey has answered is a no: it is closed once the signature is on its way.
  await expect.poll(async () => (await calls(page)).at(-1)).toBe('move')
  await page.keyboard.press('Escape')
  await expect(line(page)).toHaveText(LOOKS)
  await expect(row(page)).toContainText('Your pools')
})

/** The review of a `70 / 30` that a page before this one sent, which the history gets twelve seconds after this one opens. */
const foundAs = async (page: Page, how: 'landed' | 'failed') => {
  await scripted(page)
  await page.addInitScript((accountKey) => {
    localStorage.setItem('mamoru:lost:p_5a7e', JSON.stringify({ id: 'p_5a7e', accountKey, kind: 'strategy', at: Date.now() - 60_000, state: 'lost' }))
    const scenes = ((window as unknown as { scenes: string[] }).scenes = [] as string[])
    const look = () => {
      const s = document.querySelector('.sg-stage')?.getAttribute('data-scene')
      if (s && scenes.at(-1) !== s) scenes.push(s)
      requestAnimationFrame(look)
    }
    look()
  }, FIXTURE_ACCOUNT_KEY)
  await page.goto(`/?strategies=offered&lost=${how}&later=12000`)
  await tab(page, 'Positions')
  await page.getByTestId('strategy-change').click()
  await pick(page, 'mix')
}
const scenes = (page: Page) => page.evaluate(() => (window as unknown as { scenes: string[] }).scenes)
test('sent by a page that is gone, and found with the stage open: it is done, and the review is back when the choice does not show', async ({ page }) => {
  // Its choice never comes.
  await foundAs(page, 'landed')
  await expect(stage(page).getByRole('alert')).toHaveText('Your approval went through, but your choice does not show yet.', { timeout: 30_000 })
  await expect(stage(page)).toHaveAttribute('data-scene', 'review')
  expect((await scenes(page)).slice(-3)).toEqual(['review', 'done', 'review'])
  expect(await prompts(page)).toHaveLength(0)
})
test('sent by a page that is gone, and found as one that did not go through: the review says so, and never that it is done', async ({ page }) => {
  await foundAs(page, 'failed')
  await expect(stage(page).getByRole('alert')).toHaveText('That did not go through. Nothing has moved. Try again.', { timeout: 30_000 })
  expect(await scenes(page)).not.toContain('done')
  expect(await prompts(page)).toHaveLength(0)
})

/** A `70 / 30` that another tab sent `ago` ms before, and its answer was lost. */
const lostElsewhere = async (page: Page, ago: number, state: 'lost' | 'unchecked' = 'lost') => {
  const id = (Date.now() - ago).toString(16).padStart(12, '0') + '5a7e'.repeat(8)
  await page.evaluate(
    ([id, accountKey, state, ago]) => {
      localStorage.setItem(`mamoru:lost:${id}`, JSON.stringify({ id, accountKey, kind: 'strategy', at: Date.now() - ago, state, ...(state === 'unchecked' ? { overAt: Date.now() } : {}) }))
      dispatchEvent(new StorageEvent('storage', { key: `mamoru:lost:${id}` }))
    },
    [id, FIXTURE_ACCOUNT_KEY, state, ago] as const,
  )
  return id
}
/** It turns up in the history, and this page has asked about it, or has read the history again. */
const found = async (page: Page, id: string, state?: 'submitted' | 'failed') => {
  await page.evaluate(([id, state]) => (window as unknown as World).strategyWorld.turnsUp(id, state), [id, state] as const)
  await expect(async () => {
    // A history that was read a moment ago is not read again yet.
    await page.evaluate(() => void ['offline', 'online'].forEach((e) => dispatchEvent(new Event(e))))
    await expect.poll(() => page.evaluate((id) => localStorage.getItem(`mamoru:lost:${id}`), id), { timeout: 2_000, intervals: [50] }).toBeNull()
  }).toPass({ timeout: 30_000 })
}
/** All that `sel` says from now on, also for one turn. */
const heard = (page: Page, sel: string) =>
  page.evaluate((sel) => {
    const said = ((window as unknown as { heard: string[] }).heard = [] as string[])
    const on = (n: Node | null) => (n instanceof Element ? n : n?.parentElement)?.closest(sel)
    new MutationObserver((all) => {
      for (const m of all) {
        if (!on(m.target) && ![...m.addedNodes].some((n) => n instanceof Element && (n.matches(sel) || n.querySelector(sel)))) continue
        said.push(m.oldValue ?? '', m.target.textContent ?? '', ...[...m.addedNodes, ...m.removedNodes].map((n) => n.textContent ?? ''))
      }
    }).observe(document.body, { subtree: true, childList: true, characterData: true, characterDataOldValue: true })
  }, sel)
const saidOf = (page: Page) => page.evaluate(() => (window as unknown as { heard: string[] }).heard.join(' | '))

for (const state of ['submitted', 'failed', undefined] as const)
  test(`an earlier 70 / 30 turns up in the history (${state ?? 'confirmed'}) once 100% vault was approved after it: it does not take its place`, async ({ page }) => {
    test.setTimeout(60_000)
    await open(page, 'offered')
    const id = await lostElsewhere(page, 600_000, 'unchecked')
    await signedHere(page, 'vault')
    await expect.poll(async () => (await calls(page)).slice(-2)).toEqual(['choose:vault', 'strategy'])
    await expect(row(page)).toContainText('100% vault')
    await heard(page, '[data-testid="strategy-row"]')
    await found(page, id, state)
    await page.waitForTimeout(3_000)
    expect(await saidOf(page)).not.toContain('70 / 30')
    await expect(row(page)).toContainText('100% vault')
    await expect(page.getByRole('heading', { name: 'Done.' })).toBeVisible()
  })

test('a 70 / 30 of another tab did not go through while the one of this tab is on its way: what comes of this one is still said', async ({ page }) => {
  await signed(page, 'fails', 'mix')
  await expect.poll(async () => (await calls(page)).slice(-2)).toEqual(['move', 'strategy'])
  const id = await lostElsewhere(page, 1_500)
  await found(page, id, 'failed')
  await expect(stage(page).getByRole('alert')).toHaveText('That did not go through. Nothing has moved. Try again.', { timeout: 15_000 })
  await expect(stage(page)).toHaveAttribute('data-scene', 'review')
})

for (const state of ['submitted', 'failed', undefined] as const)
  test(`sent by a page that is gone, and found (${state ?? 'confirmed'}) when the page knows that 100% vault was chosen after it: nothing is said of it`, async ({ page }) => {
    test.setTimeout(60_000)
    await open(page, 'vault')
    // The vault was chosen a quarter of an hour ago.
    const id = await lostElsewhere(page, 1_200_000)
    await tab(page, 'Positions')
    await page.getByTestId('strategy-change').click()
    await pick(page, 'mix')
    await expect(stage(page).getByRole('alert')).toContainText('Mamoru is checking your new strategy.')
    await heard(page, '.sg-stage')
    await found(page, id, state)
    await expect(approve(page)).toBeEnabled({ timeout: 10_000 })
    const said = await saidOf(page)
    expect([said.includes('That did not go through'), said.includes('Done.')]).toEqual([false, false])
    expect(await prompts(page)).toHaveLength(0)
  })

// The Worker stores the choice of a transaction after the operator has answered, so the history has it first.
for (const deaf of [false, true])
  test(`sent by a page that is gone, over 100% vault, and found before its choice is stored${deaf ? ' or can be read' : ''}: nothing is approved again until it is`, async ({ page }) => {
    test.setTimeout(60_000)
    const id = (Date.now() - 60_000).toString(16).padStart(12, '0') + '5a7e'.repeat(8)
    await scripted(page)
    await page.addInitScript(([id, accountKey]) => localStorage.setItem(`mamoru:lost:${id}`, JSON.stringify({ id, accountKey, kind: 'strategy', at: Date.now() - 50_000, state: 'lost' })), [id, FIXTURE_ACCOUNT_KEY] as const)
    await page.goto('/?strategies=vault')
    await tab(page, 'Positions')
    await page.getByTestId('strategy-change').click()
    await pick(page, 'mix')
    const said = stage(page).getByRole('alert')
    await expect(said).toContainText('Mamoru is checking your new strategy.')
    await page.evaluate(([id, deaf]) => {
      const { strategyWorld: w } = window as unknown as World
      w.deaf = deaf
      w.turnsUp(id, 'submitted')
    }, [id, deaf] as const)
    await expect(said).toHaveText('Your approval went through, but your choice does not show yet.', { timeout: 30_000 })
    await page.evaluate(() => ((window as unknown as World).strategyWorld.deaf = false))
    // Read again, with the vault of before in it.
    const reads = async () => (await calls(page)).filter((c) => c === 'strategy').length
    const before = await reads()
    const recheck = page.getByTestId('strategies-recheck')
    await recheck.click()
    await expect.poll(reads).toBeGreaterThan(before)
    await expect(recheck).toHaveText('Check again')
    await expect(said).toHaveText('Your approval went through, but your choice does not show yet.')
    await expect(approve(page)).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect(line(page)).toHaveText(LOOKS)
    await expect(refused(page)).toHaveCount(0)
    await expect(row(page)).toContainText('100% vault')
    // It is stored.
    await page.evaluate(() => (window as unknown as World).strategyWorld.elsewhere('mix'))
    await expect(row(page)).toContainText('70 / 30', { timeout: 20_000 })
    await expect(refused(page)).toHaveCount(0)
    expect([(await calls(page)).filter((c) => c.startsWith('move')), await prompts(page)]).toEqual([[], []])
  })

/** A 70 / 30 that ran, and whose choice the Worker has not stored; its stage is open, with the time in the hand of the test. */
const ranAlone = async (page: Page) => {
  await page.clock.install()
  await open(page, 'vault')
  const id = await lostElsewhere(page, 50_000)
  await tab(page, 'Positions')
  await page.getByTestId('strategy-change').click()
  await pick(page, 'mix')
  await expect(stage(page).getByRole('alert')).toContainText('Mamoru is checking your new strategy.')
  await found(page, id)
  await expect(stage(page).getByRole('alert')).toHaveText('Your approval went through, but your choice does not show yet.', { timeout: 20_000 })
}
/** The strategy is read each 15 s, so one that was asked for after the minute is there by then. */
const aMinute = async (page: Page) => {
  for (let i = 0; i < 6; i++) {
    await page.clock.fastForward(15_000)
    await page.waitForTimeout(400)
  }
}
const GOT_NONE = 'Mamoru did not get your choice, so your strategy did not change.'
test('a 70 / 30 that ran and whose choice never comes: after its minute one notice says so, and it is approved again with no other transaction', async ({ page }) => {
  test.setTimeout(60_000)
  await ranAlone(page)
  await page.keyboard.press('Escape')
  await expect(line(page)).toHaveText(LOOKS)
  // Not before its minute.
  await page.clock.fastForward(30_000)
  await expect(refused(page)).toHaveCount(0)
  await aMinute(page)
  await expect(refused(page)).toContainText(GOT_NONE)
  await expect(line(page)).toHaveText('')
  await expect(row(page)).toContainText('100% vault')
  await refused(page).getByRole('button', { name: 'Approve again' }).click()
  await expect(stage(page)).toHaveAttribute('data-scene', 'review')
  await expect(stage(page)).toHaveAttribute('data-pick', 'mix')
  await hold(page)
  await expect(page.getByRole('heading', { name: 'Done.' })).toBeFocused()
  await expect.poll(async () => (await calls(page)).filter((c) => /^(move|choose)/.test(c))).toEqual(['choose:policy'])
  await page.getByTestId('strategies-finish').click()
  await expect(row(page)).toContainText('70 / 30')
  await expect(refused(page)).toHaveCount(0)
  expect(await prompts(page)).toHaveLength(1)
})
test('on an account that does not run by then: the same notice, with nothing to approve', async ({ page }) => {
  test.setTimeout(60_000)
  await ranAlone(page)
  await page.keyboard.press('Escape')
  await page.evaluate(() => (window as unknown as World).strategyWorld.halts())
  await aMinute(page)
  await aMinute(page)
  await expect(refused(page)).toContainText(GOT_NONE)
  await expect(line(page)).toHaveText('')
  await expect(refused(page).getByRole('button')).toHaveText(['Close'])
  await refused(page).getByRole('button', { name: 'Close' }).click()
  await expect(refused(page)).toHaveCount(0)
})
test('the same with the stage open: the review says so, and a choice that is stored after that ends it as done', async ({ page }) => {
  test.setTimeout(60_000)
  await ranAlone(page)
  await aMinute(page)
  await expect(stage(page).getByRole('alert')).toHaveText(GOT_NONE)
  await page.evaluate(() => (window as unknown as World).strategyWorld.elsewhere('mix'))
  await aMinute(page)
  await expect(page.getByRole('heading', { name: 'Done.' })).toBeVisible()
  expect([(await calls(page)).filter((c) => /^(move|choose)/.test(c)), await prompts(page)]).toEqual([[], []])
})
test('and where another strategy was chosen meanwhile, that one stays and nothing is said', async ({ page }) => {
  test.setTimeout(60_000)
  await ranAlone(page)
  await page.keyboard.press('Escape')
  await page.evaluate(() => (window as unknown as World).strategyWorld.elsewhere('vault'))
  await aMinute(page)
  await expect(line(page)).toHaveText('')
  await expect(refused(page)).toHaveCount(0)
  await expect(row(page)).toContainText('100% vault')
})

// Stop is there while a strategy is being sent. That one got there first, so the Stop has to be approved again: Mamoru runs, and the page says so.
for (const [how, query, says] of [
  ['failed', 'slow&late=approval:8000&sent=fails', 'Mamoru did not stop.'],
  ['was refused', 'slow&late=approval:8000&sent=refused&lost=never', 'Mamoru did not get your approval to stop. An earlier approval is still going through. Try again in a minute.'],
] as const)
  test(`a Stop over a strategy that is being sent, and it ${how}: Mamoru did not stop, and Stop can be approved again`, async ({ page }) => {
    // Home offers Stop again after one that was not sent.
    await page.addInitScript((accountKey) => {
      if (sessionStorage.getItem('once')) return
      sessionStorage.setItem('once', '1')
      localStorage.setItem('mamoru:lost:p_5a7e', JSON.stringify({ id: 'p_5a7e', accountKey, kind: 'exit', at: Date.now() - 60_000, state: 'never', overAt: Date.now() - 50_000 }))
    }, FIXTURE_ACCOUNT_KEY)
    await approved(page, query, 'mix')
    await page.getByTestId('strategies-finish').click()
    await expect(row(page)).toContainText('Mamoru is making the change')
    const again = page.getByRole('button', { name: 'Approve again' })
    const sheet = page.locator('dialog[open]')
    const stop = async () => {
      await again.click()
      await sheet.locator('button.cta').click()
      await sheet.getByRole('button', { name: /passkey/i }).click()
    }
    await stop()
    await expect(sheet.getByRole('status')).toHaveText('Mamoru is stopping.', { timeout: 1_500 })
    await sheet.getByRole('button', { name: 'Done' }).click()
    // Only on its way, it is no notice. It did not stop: that is the one, and the backup of the passkey waits behind it.
    const backup = page.getByTestId('security-note')
    await expect(line(page)).toHaveText('Mamoru is stopping.')
    await expect(backup).toHaveCount(1)
    await expect(page.getByTestId('frame-notes')).toHaveCount(0)
    await expect(page.getByTestId(/^(lost|retry)-note$/)).toHaveCount(1, { timeout: 20_000 })
    await expect(backup).toHaveCount(0)
    await expect(page.getByTestId(/^(lost|retry)-note$/)).toContainText(says)
    // From here on the page never says that it is stopping, also once the strategy is there.
    const said = await page.evaluateHandle(() => {
      const seen = { stopping: false }
      const look = () => {
        seen.stopping ||= /Mamoru is stopping|Mamoru (has )?stopped|is stopped/.test(document.body.innerText)
        requestAnimationFrame(look)
      }
      look()
      return seen
    })
    await expect(row(page)).toContainText('Mamoru is making the change', { timeout: 15_000 })
    await page.waitForTimeout(3_000)
    expect(await said.evaluate((s) => s.stopping)).toBe(false)
    await expect(again).toBeEnabled()
    await again.click()
    await expect(sheet.locator('button.cta')).toBeEnabled()
  })

test('another tab shows the 70 / 30 that is being sent, and approves nothing over it', async ({ page, context }) => {
  const other = await context.newPage()
  await open(other, 'offered')
  await tab(other, 'Positions')
  await expect(row(other)).toContainText('Your pools')
  await approved(page, 'slow', 'mix')
  await expect(row(other)).toContainText('70 / 30')
  await other.getByTestId('strategy-change').click()
  await other.locator('[data-card="mix"] label').click()
  await expect(other.getByTestId('strategies-continue')).toBeDisabled()
  await other.keyboard.press('Escape')
  // Answered: this tab reads its own strategy and history at once, and shows what they say, not before.
  const before = (await calls(other)).length
  await expect.poll(async () => (await calls(page)).at(-1), { timeout: 10_000 }).toBe('strategy')
  await expect(row(other)).toContainText('Your pools', { timeout: 5_000 })
  expect((await calls(other)).slice(before)).toContain('strategy')
})

test('a transaction renewed under a hold lets go of it: only the one on screen is signed', async ({ page }) => {
  await page.clock.install()
  await open(page, 'offered')
  await tab(page, 'Positions')
  await page.getByTestId('strategy-change').click()
  await pick(page, 'mix')
  await expect(approve(page)).toBeEnabled()
  await page.waitForTimeout(800)
  const b = (await approve(page).boundingBox())!
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2)
  await page.mouse.down()
  await expect(approve(page)).toHaveAttribute('data-hold', 'full')
  await page.clock.fastForward('03:01')
  await expect(approve(page)).toHaveAttribute('data-hold', 'idle')
  await page.mouse.up()
  await page.waitForTimeout(400)
  expect(await prompts(page)).toEqual([])
  expect((await calls(page)).filter((c) => c === 'move-prepare')).toHaveLength(2)
  await hold(page)
  await expect(page.getByRole('heading', { name: 'Done.' })).toBeFocused()
  const [asked] = await prompts(page)
  expect(asked!.over).toBe(hashOf(asked!.calls))
})

test('a transaction renewed under a key, or a press without a hold, approves nothing', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.clock.install()
  await open(page, 'offered')
  await tab(page, 'Positions')
  await page.getByTestId('strategy-change').click()
  await pick(page, 'mix')
  await expect(approve(page)).toBeEnabled()
  const renewed = async (n: number) => {
    await page.clock.fastForward('03:01')
    await expect.poll(async () => (await calls(page)).filter((c) => c === 'move-prepare').length).toBe(n)
    // Read already: it is not that it just came.
    await page.waitForTimeout(1200)
  }
  await approve(page).focus()
  await page.keyboard.down('Space')
  await renewed(2)
  await page.keyboard.up('Space')
  await approve(page).hover()
  await page.mouse.down()
  await renewed(3)
  await page.mouse.up()
  await approve(page).focus()
  await page.clock.fastForward('03:01')
  await expect.poll(async () => (await calls(page)).filter((c) => c === 'move-prepare').length, { intervals: [20] }).toBe(4)
  // Down and up as soon as it is there (the fixture answers in 150 ms): not read yet.
  await page.waitForTimeout(250)
  await page.keyboard.press('Space')
  await page.waitForTimeout(1200)
  expect(await prompts(page)).toEqual([])
  await page.keyboard.press('Space')
  await expect(page.getByRole('heading', { name: 'Done.' })).toBeFocused()
  expect(await prompts(page)).toHaveLength(1)
})

test('Enter kept down since before there was anything to approve approves nothing', async ({ page }) => {
  await page.clock.install()
  await open(page, 'offered')
  await tab(page, 'Positions')
  await page.getByTestId('strategy-change').click()
  // Nothing is answered while the clock stands.
  await page.clock.pauseAt(new Date(Date.now() + 10_000))
  await page.locator('[data-card="mix"] label').click()
  await page.getByTestId('strategies-continue').click()
  await expect(approve(page)).toBeDisabled()
  await approve(page).focus()
  await page.keyboard.down('Enter')
  await page.clock.resume()
  await expect(approve(page)).toBeEnabled()
  await page.waitForTimeout(1000)
  for (let i = 0; i < 3; i++) await page.keyboard.down('Enter')
  await page.keyboard.up('Enter')
  await page.waitForTimeout(300)
  expect(await prompts(page)).toEqual([])
  await page.keyboard.press('Enter')
  await expect(page.getByRole('heading', { name: 'Done.' })).toBeFocused()
  expect(await prompts(page)).toHaveLength(1)
})

test('what is signed is asked for once a strategy is picked, once for each, and renewed only for the review', async ({ page }) => {
  await page.clock.install()
  await open(page, 'offered')
  await tab(page, 'Positions')
  await page.getByTestId('strategy-change').click()
  const card = (s: 'vault' | 'mix') => page.locator(`[data-card="${s}"] label`)
  const asked = async () => (await calls(page)).filter((c) => /^(challenge|move-prepare)/.test(c))
  await expect(card('mix')).toBeVisible()
  await page.waitForTimeout(400)
  expect(await asked()).toEqual([])
  // On the way to another one it is not asked about.
  await page.evaluate(() => (['vault', 'mix'] as const).forEach((s) => document.querySelector<HTMLElement>(`[data-card="${s}"] label`)!.click()))
  await expect.poll(asked).toEqual(['move-prepare'])
  await card('vault').click()
  await expect.poll(asked).toEqual(['move-prepare', 'challenge:vault'])
  await card('mix').click()
  await page.waitForTimeout(500)
  await page.getByTestId('strategies-continue').click()
  // There from the first frame of the review.
  expect(await approve(page).getAttribute('aria-disabled')).toBeNull()
  expect(await asked()).toHaveLength(2)
  await page.getByTestId('strategies-back').click()
  await expect(stage(page)).toHaveAttribute('data-scene', 'choose')
  // The stage is on the choice again once the pick has settled (PICKED_MS), and only then may the time jump.
  await page.clock.runFor(500)
  await page.clock.fastForward('03:30')
  await page.waitForTimeout(300)
  expect(await asked()).toHaveLength(2)
  // Closed and opened again on the choice, the old one is picked: still nothing, until its review.
  await card('mix').click()
  await page.waitForTimeout(400)
  expect(await asked()).toHaveLength(2)
  // Too old to be signed: another one, and only that one.
  await page.getByTestId('strategies-continue').click()
  await expect(approve(page)).toBeEnabled()
  await expect.poll(asked).toEqual(['move-prepare', 'challenge:vault', 'move-prepare'])
  await hold(page)
  await expect(page.getByRole('heading', { name: 'Done.' })).toBeFocused()
  const [prompt] = await prompts(page)
  expect(prompt!.over).toBe(hashOf(prompt!.calls))
})

test('the way back of the browser is one step back in the stage, and the page under it stays', async ({ page }) => {
  await open(page, 'offered')
  await tab(page, 'Positions')
  await expect(page).toHaveURL(/\/positions/)
  await page.getByTestId('strategy-change').click()
  await pick(page, 'vault')
  await page.goBack()
  await expect(stage(page)).toHaveAttribute('data-scene', 'choose')
  await page.goBack()
  await expect(stage(page)).toHaveCount(0)
  await expect(page).toHaveURL(/\/positions/)
  // With nothing over the page it is the page's again.
  await page.goBack()
  await expect(page).not.toHaveURL(/\/positions/)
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

test('S-13: one notice at a time (#616): the strategy shows once the security is settled', async ({ page }) => {
  const bands = page.locator('.sign-band')
  for (const missing of ['l0', 'l1&offer']) {
    await open(page, `offered&security=${missing}`)
    await expect(page.getByTestId('security-note')).toBeVisible()
    await expect(notice(page)).toHaveCount(0)
    await expect(bands).toHaveCount(1)
  }
  // A second signer where no recovery can be added yet: nothing is left to do about it.
  for (const settled of ['l1', 'l2&offer']) {
    await open(page, `offered&security=${settled}`)
    await expect(notice(page)).toBeVisible()
    await expect(page.getByTestId('security-note')).toHaveCount(0)
    await expect(bands).toHaveCount(1)
  }
})

test('S-11: with the flag off there is nothing of it', async ({ page }) => {
  await scripted(page)
  await page.goto('/?braismoney=v23')
  await tab(page, 'Positions')
  await expect(page.getByTestId('working')).toBeVisible()
  await expect(row(page)).toHaveCount(0)
  expect(await calls(page)).toEqual([])
})
