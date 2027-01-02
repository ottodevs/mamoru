import { expect, test, type Page } from '@playwright/test'

// otto/mamoru#682: what the owner approves shows as done as it is signed. Runs against the fixture dev server (never a real account,
// nothing is sent): `VITE_FIXTURES=1 VITE_FIXTURE_GATE=live vite --port <p>`, then
// `MAMORU_FIXTURE_LIVE=1 MAMORU_BASE_URL=http://localhost:<p> bun run e2e at-once`.
test.skip(process.env.MAMORU_FIXTURE_LIVE !== '1', 'needs the fixture dev server (see the comment at the top)')

const TO = `0x${'5a7e'.repeat(10)}`
const V7 = '/?dashboard=v7&history=v2'
const BEFORE = '1,039.16'
const AFTER = '1,029.16'

/** A passkey that says yes, and every balance that this page shows, in order. */
async function open(page: Page, query: string) {
  await page.addInitScript(() => {
    const buf = (...b: number[]) => new Uint8Array(b).buffer
    Object.defineProperty(navigator, 'credentials', {
      configurable: true,
      value: { get: () => Promise.resolve({ id: 'Zml4dHVyZQ', rawId: buf(1), response: { authenticatorData: buf(1), clientDataJSON: buf(2), signature: buf(3) } }) },
    })
    const w = window as unknown as { totals: string[] }
    w.totals = []
    const look = () => {
      const t = document.querySelector('[data-testid="total"]')?.textContent?.match(/[\d,]+\.\d\d/)?.[0]
      if (t && w.totals.at(-1) !== t) w.totals.push(t)
      requestAnimationFrame(look)
    }
    requestAnimationFrame(look)
  })
  await page.goto(query)
}
const totals = (page: Page) => page.evaluate(() => (window as unknown as { totals: string[] }).totals)
const total = (page: Page) => page.getByTestId('total')
const button = (page: Page) => page.getByRole('button', { name: 'Withdraw', exact: true }).locator('visible=true').first()
const sheet = (page: Page) => page.locator('dialog[open]')
const tab = (page: Page, name: string) => page.getByRole('link', { name: new RegExp(`^${name}`) }).locator('visible=true').first()
/** What needs the person, and what is on its way: a box, and the line under the title. */
const notes = (page: Page) => page.getByTestId(/^(lost|retry)-note$/)
const way = (page: Page) => page.getByTestId('tab-doing')
async function review(page: Page, usdc = '10') {
  await button(page).click()
  await page.getByPlaceholder('0.00').fill(usdc)
  await page.getByPlaceholder('0x… or name.eth').fill(TO)
  await expect(async () => {
    if (!(await page.getByTestId('review').isVisible())) await page.locator('form button[type=submit]').click({ timeout: 1_000 })
    await expect(page.getByTestId('review')).toBeVisible({ timeout: 2_000 })
  }).toPass()
}
async function withdraw(page: Page, usdc?: string) {
  await review(page, usdc)
  await page.getByTestId('review').getByRole('button', { name: 'Withdraw with passkey' }).click()
}
const done = (page: Page) => sheet(page).getByRole('button', { name: 'Done' }).click()
const WAY = '10.00 USDC on its way.'

test('a withdrawal is on its way as it is signed, and its answer changes nothing', async ({ page }) => {
  await open(page, `${V7}&slowsend=4000`)
  await expect(total(page)).toContainText(BEFORE)
  await withdraw(page)
  await expect(sheet(page)).toContainText(WAY, { timeout: 1_000 })
  await done(page)
  await expect(total(page)).toContainText(AFTER, { timeout: 1_000 })
  // Why there is no other one yet, in one line.
  await expect(way(page)).toHaveText(WAY)
  await expect(page.getByTestId('frame-notes')).toHaveCount(0)
  await expect(button(page)).toBeDisabled()
  await tab(page, 'History').click()
  const row = page.locator('.hist-row').first()
  await expect(row).toContainText('Withdrawal of 10.00 USDC')
  await expect(row).toContainText('On its way')
  const rows = await page.locator('.hist-row').count()
  await row.evaluate((el) => ((el as HTMLElement & { same?: true }).same = true))
  // The answer, and then the reading that has it: the line and the row say the same, and until then not that it is done.
  await expect(row).toContainText('Withdrew 10.00 USDC', { timeout: 18_000 })
  await expect(row).not.toContainText('On its way')
  expect([await page.locator('.hist-row').count(), await row.evaluate((el) => (el as HTMLElement & { same?: true }).same)]).toEqual([rows, true])
  await tab(page, 'Portfolio').click()
  await expect(way(page)).toHaveText('')
  await expect(button(page)).toBeEnabled()
  await expect(total(page)).toContainText(AFTER)
  await page.waitForTimeout(3_000)
  expect(await totals(page)).toEqual([BEFORE, AFTER])
})

const MAX_BACK = /back once your last withdrawal is through/i
test('a second withdrawal counts with the first, before any reading has it', async ({ page }) => {
  await open(page, V7)
  const max = sheet(page).getByRole('button', { name: 'Max', exact: true })
  const available = async () => {
    await button(page).click()
    await expect(max).toBeEnabled({ timeout: 15_000 })
    const text = await sheet(page).getByText(/^\$[\d.,]+ available$/).textContent()
    await page.keyboard.press('Escape')
    return Number(text!.match(/[\d.]+/)![0])
  }
  const before = await available()
  await withdraw(page)
  await done(page)
  // The next opening has its form. The most that there is waits for a reading that says it, and an amount that is written does not.
  await button(page).click()
  await expect(page.getByPlaceholder('0.00')).toBeVisible()
  await expect(sheet(page)).toContainText('Max is back once your last withdrawal is through.')
  await expect(max).toBeDisabled()
  await page.keyboard.press('Escape')
  await withdraw(page)
  await expect(sheet(page)).toContainText(WAY)
  await done(page)
  await expect(total(page)).toContainText('1,019.16', { timeout: 1_000 })
  // What is there then is what was read: both are out of it, once.
  expect(before - (await available())).toBeCloseTo(20, 0)
  expect(await totals(page)).toEqual([BEFORE, AFTER, '1,019.16'])
})

test('with two Max, both wait, and nothing of the sheet moves when they are back', async ({ page }) => {
  await open(page, `${V7}&withdrawtiers`)
  await expect(total(page)).toContainText(BEFORE)
  await withdraw(page)
  await done(page)
  await button(page).click()
  const maxes = sheet(page).getByTestId(/^max-/)
  await expect(maxes).toHaveCount(2)
  for (const m of await maxes.all()) {
    await expect(m).toBeDisabled()
    await expect(m).toContainText(MAX_BACK)
  }
  const tall = () => sheet(page).getByTestId('withdraw-maxes').evaluate((e) => Math.round(e.getBoundingClientRect().height))
  const at = await tall()
  for (const m of await maxes.all()) await expect(m).toBeEnabled({ timeout: 25_000 })
  await expect(sheet(page)).not.toContainText(MAX_BACK)
  expect(await tall()).toBe(at)
})

test('its answer comes after Done: the next opening of the sheet has its form', async ({ page }) => {
  await open(page, `${V7}&slowsend=2500`)
  await withdraw(page)
  await expect(sheet(page)).toContainText(WAY, { timeout: 1_000 })
  await done(page)
  await expect(button(page)).toBeDisabled()
  await expect(button(page)).toBeEnabled({ timeout: 8_000 })
  await button(page).click()
  await expect(page.getByPlaceholder('0.00')).toBeVisible()
  await expect(sheet(page)).not.toContainText('on its way')
  await expect(sheet(page).getByRole('button', { name: 'Done' })).toHaveCount(0)
})

test('another tab keeps it once it was answered, whatever it reads of the history, and ends it as the first one does', async ({ page, context }) => {
  const [other, deaf] = [await context.newPage(), await context.newPage()]
  await open(other, V7)
  await open(deaf, `${V7}&down=ops`)
  await open(page, `${V7}&slowsend=1500`)
  for (const p of [page, other, deaf]) await expect(total(p)).toContainText(BEFORE)
  await withdraw(page)
  await done(page)
  for (const p of [other, deaf]) {
    await expect(total(p)).toContainText(AFTER)
    await expect(way(p)).toHaveText(WAY)
  }
  // Answered, and read or not. The one that can read the history does so without being asked.
  await expect(button(page)).toBeEnabled({ timeout: 5_000 })
  await expect(way(other)).toHaveText('', { timeout: 15_000 })
  await tab(other, 'History').click()
  await expect(other.locator('.hist-row').first()).toContainText('Withdrew 10.00 USDC')
  await expect(other.locator('.hist-row').filter({ hasText: '10.00 USDC' })).toHaveCount(1)
  for (const p of [other, deaf]) expect(await totals(p)).toEqual([BEFORE, AFTER])
  await expect(way(deaf)).toHaveText(WAY)
})

test('with no history read yet, its answer changes nothing either', async ({ page }) => {
  await open(page, `${V7}&slowsend=1000&late=ops:12000`)
  await expect(total(page)).toContainText(BEFORE)
  await withdraw(page)
  await done(page)
  await expect(button(page)).toBeDisabled()
  await expect(button(page)).toBeEnabled({ timeout: 5_000 })
  await expect(way(page)).toHaveText(WAY)
  await tab(page, 'History').click()
  await expect(page.locator('.hist-row').first()).toContainText('Withdrew 10.00 USDC', { timeout: 25_000 })
  expect(await totals(page)).toEqual([BEFORE, AFTER])
})

test('a history that could not be read after the answer is read again until it has it', async ({ page }) => {
  await open(page, `${V7}&down=ops:6`)
  await expect(total(page)).toContainText(BEFORE)
  await withdraw(page)
  await done(page)
  await expect(way(page)).toHaveText(WAY)
  await expect(way(page)).toHaveText('', { timeout: 25_000 })
  await tab(page, 'History').click()
  await expect(page.locator('.hist-row').filter({ hasText: 'Withdrew 10.00 USDC' })).toHaveCount(1)
  expect(await totals(page)).toEqual([BEFORE, AFTER])
})

test('the first one fails and the second goes through: the first one says that its money is back', async ({ page }) => {
  await open(page, `${V7}&sent=first-fails`)
  await expect(total(page)).toContainText(BEFORE)
  await withdraw(page)
  await done(page)
  await withdraw(page)
  await done(page)
  await expect(total(page)).toContainText('1,019.16')
  await expect(page.getByTestId('retry-note')).toHaveText(/^Your withdrawal of 10\.00 USDC did not go through\. The money stayed in your account\./, { timeout: 25_000 })
  await expect(notes(page)).toHaveCount(1)
  await expect(total(page)).toContainText(AFTER)
  await tab(page, 'History').click()
  await expect(page.locator('.hist-row').filter({ hasText: 'Withdrew 10.00 USDC' })).toHaveCount(1)
  await expect(page.locator('.hist-row').filter({ hasText: 'Withdrawal needs another approval' })).toHaveCount(1)
})

test('the first one fails and this page hears of it after the next one was approved: it still says that the money is back', async ({ page }) => {
  await page.clock.install()
  await open(page, `${V7}&sent=first-fails&late=ops:60000`)
  await expect(total(page)).toContainText(BEFORE)
  await withdraw(page)
  await done(page)
  // It failed 14 s after that, and no history is in yet.
  await page.clock.fastForward(15_000)
  await withdraw(page)
  await done(page)
  await expect(way(page)).toHaveText('20.00 USDC on its way.')
  await page.clock.fastForward(50_000)
  await expect(page.getByTestId('retry-note')).toHaveText(/^Your withdrawal of 10\.00 USDC did not go through\. The money stayed in your account\./)
})

test('a page loaded again and another tab show the same', async ({ page, context }) => {
  const demo = `${V7}&kept&lost=unchecked&slowly`
  await open(page, demo)
  await tab(page, 'Positions').click()
  await expect(page.locator('main')).toContainText('Idle 0.11 USDC')
  await tab(page, 'Portfolio').click()
  await withdraw(page)
  await done(page)
  // The account was read again after it left, with the money still in it.
  const before = () => page.evaluate(() => JSON.parse(localStorage.getItem('mamoru:kept')!).funding.before?.total)
  await expect.poll(before, { timeout: 8_000 }).toBe('85080000')
  const other = await context.newPage()
  await open(other, demo)
  for (const p of [other, page]) {
    // The tabs took the demo out of the address.
    if (p === page) await page.goto(demo)
    await expect(total(p)).toContainText(AFTER)
    // The page that sent it is gone in the second one, and whoever looks after that is the one that asks about it.
    await expect(way(p)).toHaveText(/^(10\.00 USDC on its way|Mamoru is checking your withdrawal)\.$/)
    await expect(button(p)).toBeDisabled()
    await tab(p, 'History').click()
    await expect(p.locator('.hist-row').first()).toContainText('Withdrawal of 10.00 USDC')
    expect(await totals(p)).toEqual([AFTER])
    await tab(p, 'Positions').click()
    await expect(p.locator('main')).toContainText('Working capital')
    await expect(p.locator('main')).not.toContainText('Idle 0.11 USDC')
  }
  await other.close()
})

test('refused with the sheet open: the sheet goes back and says why, and the money is there again', async ({ page }) => {
  await open(page, `${V7}&sent=refused&slowsend=1500`)
  await withdraw(page)
  await expect(sheet(page)).toContainText(WAY)
  await expect(sheet(page)).toContainText('You can withdraw less than that right now.')
  await expect(sheet(page)).not.toContainText('on its way')
  await expect(page.getByPlaceholder('0.00')).toHaveValue('10')
  await expect(notes(page)).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(total(page)).toContainText(BEFORE)
  await expect(notes(page)).toHaveCount(0)
  await expect(button(page)).toBeEnabled()
})

test('refused with the sheet closed: one line on Home, and the money is there again', async ({ page }) => {
  await open(page, `${V7}&sent=refused&slowsend=2500`)
  await withdraw(page)
  await done(page)
  await expect(total(page)).toContainText(AFTER)
  await expect(page.getByTestId('lost-note')).toContainText('Your withdrawal of 10.00 USDC was not sent. You can withdraw less than that right now.')
  await expect(notes(page)).toHaveCount(1)
  await expect(total(page)).toContainText(BEFORE)
  await expect(button(page)).toBeEnabled()
})

test('it did not go through, with the sheet closed: one line says where the money is', async ({ page }) => {
  await open(page, `${V7}&sent=failed&slowsend=2500`)
  await withdraw(page)
  await done(page)
  await expect(page.getByTestId('retry-note')).toContainText('Your withdrawal of 10.00 USDC did not go through. The money stayed in your account.')
  await expect(notes(page)).toHaveCount(1)
  await expect(total(page)).toContainText(BEFORE)
})

test('its answer is lost: the sheet says that it is being checked, and so does its row', async ({ page }) => {
  await open(page, `${V7}&lost=landed`)
  await withdraw(page)
  await expect(page.getByTestId('checking')).toContainText('Mamoru is checking your withdrawal.')
  await expect(sheet(page)).not.toContainText(/withdrew|on its way/i)
  await page.getByTestId('checking').getByRole('button', { name: 'Close' }).click()
  await expect(way(page)).toHaveText('Mamoru is checking your withdrawal.')
  await tab(page, 'History').click()
  const row = page.locator('.hist-row').first()
  await expect(row).toContainText('Checking')
  // Found: it is the same row.
  await expect(row).toContainText('On its way', { timeout: 15_000 })
  await expect(notes(page)).toHaveCount(0)
  expect(await totals(page)).toEqual([BEFORE, AFTER])
})

async function renew(page: Page, query: string) {
  await open(page, `/?renewdue&slowsend=2000${query}`)
  const sign = page.getByTestId('renew-dialog').locator('button.cta')
  await sign.click()
  await expect(sign).toHaveText('Approve with passkey')
  await sign.click()
  await expect(page.getByTestId('renew-dialog')).toHaveCount(0, { timeout: 1_000 })
  await expect(page.getByTestId('renew')).toHaveCount(0)
}
// The account is read after the history, or well after it.
for (const late of ['', '&late=funding:2500']) test(`a renewal: its band goes as it is signed, and stays away${late && ', the account late'}`, async ({ page }) => {
  await renew(page, late)
  // Past its answer, its end, 10 s after it was signed, and the reading after it.
  for (let i = 0; i < 45; i++) {
    await expect(page.getByTestId('renew')).toHaveCount(0, { timeout: 1 })
    await page.waitForTimeout(300)
  }
  await expect(notes(page)).toHaveCount(0)
  await tab(page, 'History').click()
  await expect(page.locator('.hist-row').first()).toContainText('Approval renewed')
})
test('another tab: what the account still asks for once the renewal ended is there again', async ({ page, context }) => {
  // The demo of each tab is its own: in this one the account goes on asking, as it does where another approval is due (otto/mamoru#685).
  const other = await context.newPage()
  await open(other, '/?renewdue')
  await expect(other.getByTestId('renew-dialog')).toBeVisible()
  await other.keyboard.press('Escape')
  await expect(other.getByTestId('renew')).toBeVisible()
  await renew(page, '')
  await expect(other.getByTestId('renew')).toHaveCount(0)
  // Its history has it, then that it ended, and then the account is read again.
  await expect(other.getByTestId('renew')).toBeVisible({ timeout: 30_000 })
  await other.close()
})
test('a renewal that is refused: one notice says so and offers it again, and its band is back once that is closed', async ({ page }) => {
  await renew(page, '&sent=refused')
  await expect(notes(page)).toContainText('Your renewal was not sent. The approval changed since this renewal was prepared: prepare it again.', { timeout: 6_000 })
  await expect(notes(page)).toHaveCount(1)
  for (const id of ['renew', 'renew-dialog']) await expect(page.getByTestId(id)).toHaveCount(0)
  await notes(page).getByRole('button', { name: 'Close' }).click()
  await expect(notes(page)).toHaveCount(0)
  await expect(page.getByTestId('renew')).toBeVisible()
})
test('and it is approved again from there', async ({ page }) => {
  await renew(page, '&sent=refused')
  await notes(page).getByRole('button', { name: 'Approve again' }).click({ timeout: 6_000 })
  await expect(page.getByTestId('renew-dialog')).toBeVisible()
  await page.keyboard.press('Escape')
  // What it was about is said by the band from then on.
  await expect(notes(page)).toHaveCount(0)
  await expect(page.getByTestId('renew')).toBeVisible()
})

/** Once, in view as it is approved, and the same on Portfolio and Positions. */
async function said(page: Page, text: string) {
  const line = page.getByText(text).locator('visible=true')
  await expect(line).toHaveCount(1, { timeout: 1_000 })
  await expect(line).toBeInViewport({ timeout: 1_000 })
  await expect(way(page)).toHaveText(text)
  for (const name of ['Positions', 'Portfolio']) {
    await tab(page, name).click()
    await expect(line).toHaveCount(1)
    await expect(way(page)).toHaveText(text)
  }
}

/** From now on, how far from its place the title, or any button of the page, has been. */
const watch = (page: Page) =>
  page.evaluate(() => {
    const at = () => new Map([...document.querySelectorAll('h1, main button, main a')].filter((e) => !e.closest('dialog')).map((e) => [e, e.getBoundingClientRect()] as const).filter(([, r]) => r.width > 0))
    const first = at()
    const w = window as unknown as { moved: number }
    w.moved = 0
    const look = () => {
      for (const [e, r] of at()) w.moved = Math.max(w.moved, Math.abs(r.top - (first.get(e) ?? r).top))
      requestAnimationFrame(look)
    }
    look()
  })
const moved = (page: Page) => page.evaluate(() => (window as unknown as { moved: number }).moved)
test('nothing moves when a withdrawal is on its way, nor when it is there', async ({ page }) => {
  await open(page, `/?strategies=vault&slowsend=3000`)
  await expect(page.getByTestId('security-note')).toBeVisible()
  await expect(button(page)).toBeEnabled()
  await expect(page.getByTestId('vs-idle-toggle')).toBeVisible()
  await watch(page)
  await withdraw(page)
  await done(page)
  await expect(way(page)).toHaveText(WAY)
  await expect(way(page)).toHaveText('', { timeout: 20_000 })
  await page.waitForTimeout(1_000)
  expect(await moved(page)).toBeLessThan(1)
  await expect(page.getByTestId('security-note')).toBeVisible()
})
test('with the amounts hidden, the line does not say how much', async ({ page }) => {
  await open(page, `/?strategies=vault&slowsend=6000`)
  await withdraw(page)
  await done(page)
  await expect(way(page)).toHaveText(WAY)
  await page.getByTestId('mask-toggle').locator('visible=true').first().click()
  await expect(way(page)).toHaveText(/^\D+\.\D+ USDC on its way\.$/)
})
test('it did not go through: that is the one notice, and the page moves once for it', async ({ page }) => {
  await open(page, `/?strategies=vault&sent=failed&slowsend=2500`)
  const backup = page.getByTestId('security-note')
  await expect(backup).toBeVisible()
  await withdraw(page)
  await done(page)
  await expect(way(page)).toHaveText(WAY)
  await expect(backup).toBeVisible()
  await expect(page.getByTestId('frame-notes')).toHaveCount(0)
  await page.evaluate(() => {
    const tops = ((window as unknown as { tops: number[] }).tops = [] as number[])
    const look = () => {
      const top = document.querySelector<HTMLElement>('.tab-head')!.offsetTop
      if (tops.at(-1) !== top) tops.push(top)
      requestAnimationFrame(look)
    }
    look()
  })
  await expect(notes(page)).toContainText('Your withdrawal of 10.00 USDC did not go through.', { timeout: 15_000 })
  await expect(backup).toHaveCount(0)
  await expect(way(page)).toHaveText('')
  await page.waitForTimeout(1_000)
  expect(await page.evaluate(() => (window as unknown as { tops: number[] }).tops.length)).toBe(2)
  // Opened again: it is there, and the one that waits behind it was never shown first.
  for (const name of ['Positions', 'History', 'Portfolio']) {
    await tab(page, name).click()
    await expect(notes(page)).toHaveCount(1)
    await expect(backup).toHaveCount(0)
  }
})
/** A Stop that was not sent, as the browser kept it: Home offers Stop again. */
const stopNotSent = (page: Page) =>
  page.addInitScript(() => {
    if (sessionStorage.getItem('once')) return
    sessionStorage.setItem('once', '1')
    localStorage.setItem('mamoru:lost:p_5a7e', JSON.stringify({ id: 'p_5a7e', accountKey: 'acct_fixture_01', kind: 'exit', at: Date.now() - 60_000, state: 'never', overAt: Date.now() - 50_000 }))
  })
test('two that did not go through: one at a time, first the one that History does not have, and then what waited behind them', async ({ page }) => {
  await stopNotSent(page)
  await open(page, `/?strategies=vault&sent=failed`)
  const backup = page.getByTestId('security-note')
  const close = () => notes(page).getByRole('button', { name: 'Close' }).click()
  await expect(notes(page)).toContainText('Mamoru did not get your approval to stop.')
  await withdraw(page)
  await expect(sheet(page)).toContainText('Your withdrawal of 10.00 USDC did not go through.')
  await page.keyboard.press('Escape')
  for (const says of ['Mamoru did not get your approval to stop.', 'Your withdrawal of 10.00 USDC did not go through.']) {
    await expect(notes(page)).toContainText(says)
    await expect(notes(page)).toHaveCount(1)
    await expect(backup).toHaveCount(0)
    await close()
  }
  await expect(notes(page)).toHaveCount(0)
  await expect(backup).toBeVisible()
})
test('one that failed under an open dialog, and then waited behind another one, is still said after the next one', async ({ page }) => {
  await stopNotSent(page)
  await open(page, `${V7}&sent=fails`)
  await withdraw(page)
  await done(page)
  await notes(page).getByRole('button', { name: 'Approve again' }).click()
  // It fails with the sheet of Stop over the page.
  await expect(total(page)).toContainText(BEFORE, { timeout: 15_000 })
  await expect(notes(page)).toContainText('Your withdrawal of 10.00 USDC did not go through.')
  await sheet(page).locator('button.cta').click()
  await sheet(page).getByRole('button', { name: /passkey/i }).click()
  await expect(sheet(page)).toContainText('Mamoru did not stop.', { timeout: 15_000 })
  await page.keyboard.press('Escape')
  await expect(notes(page)).toContainText('Mamoru did not stop.')
  await withdraw(page, '12')
  await done(page)
  for (const says of ['Your withdrawal of 12.00 USDC did not go through.', 'Mamoru did not stop.', 'Your withdrawal of 10.00 USDC did not go through.']) {
    await expect(notes(page)).toContainText(says, { timeout: 15_000 })
    await expect(notes(page)).toHaveCount(1)
    await notes(page).getByRole('button', { name: 'Close' }).click()
  }
  await expect(notes(page)).toHaveCount(0)
})
/** What ended `over` ms ago without being sent, as another tab writes it down; `seen`: how long ago it was first on the screen. */
const ended = (page: Page, id: string, kind: 'exit' | 'renew', over: number, seen?: number) =>
  page.evaluate(
    ([id, kind, over, seen]) => {
      const now = Date.now()
      localStorage.setItem(`mamoru:lost:${id}`, JSON.stringify({ id, accountKey: 'acct_fixture_01', kind, at: now - over - 60_000, state: 'never', overAt: now - over, ...(seen === null ? {} : { seenAt: now - seen }) }))
      dispatchEvent(new StorageEvent('storage', { key: `mamoru:lost:${id}` }))
    },
    [id, kind, over, seen ?? null] as const,
  )
const seenAt = (page: Page, id: string) => page.evaluate((id) => (JSON.parse(localStorage.getItem(`mamoru:lost:${id}`) ?? '{}') as { seenAt?: number }).seenAt ?? null, id)
const STOP = 'Mamoru did not get your approval to stop.'
const RENEWAL = 'Your renewal was not sent.'
test('one that waited behind another one for its whole day is said after it, in every tab, and its own day begins then', async ({ page, context }) => {
  const day = 24 * 60 * 60_000
  await open(page, V7)
  await expect(total(page)).toContainText(BEFORE)
  // Both ended over a day ago, a minute apart. The first one has been on the screen since, and its day is over in some seconds.
  await ended(page, 'p_5a7e', 'exit', day + 3_600_000, day - 12_000)
  await ended(page, 'q_5a7e', 'renew', day + 3_540_000)
  await expect(notes(page)).toContainText(STOP)
  await expect(notes(page)).toHaveCount(1)
  await page.reload()
  await expect(notes(page)).toContainText(STOP)
  expect(await seenAt(page, 'q_5a7e')).toBeNull()
  await page.waitForTimeout(12_000)
  await page.reload()
  await expect(notes(page)).toContainText(RENEWAL)
  await expect(notes(page)).toHaveCount(1)
  const first = await seenAt(page, 'q_5a7e')
  expect(Date.now() - first!).toBeLessThan(15_000)
  const other = await context.newPage()
  await open(other, V7)
  await expect(notes(other)).toContainText(RENEWAL)
  await page.reload()
  await expect(notes(page)).toContainText(RENEWAL)
  expect([await seenAt(other, 'q_5a7e'), await seenAt(page, 'q_5a7e')]).toEqual([first, first])
  await other.close()
})
test('two that nobody read, in the last of their seven days: the second one is still said after the first', async ({ page }) => {
  const week = 7 * 24 * 60 * 60_000
  await open(page, V7)
  await expect(total(page)).toContainText(BEFORE)
  await ended(page, 'p_5a7e', 'exit', week - 8_000)
  await ended(page, 'q_5a7e', 'renew', week - 9_000)
  await expect(notes(page)).toContainText(STOP)
  // Their seven days are over by now, and the page that opens then has both.
  await page.waitForTimeout(10_000)
  await page.reload()
  await expect(notes(page)).toContainText(STOP)
  await expect(notes(page)).toHaveCount(1)
  await notes(page).getByRole('button', { name: 'Close' }).click()
  await expect(notes(page)).toContainText(RENEWAL)
})
test('one under an open sheet, or that ended while Stats was open, was not on the screen yet', async ({ page }) => {
  await open(page, V7)
  await expect(total(page)).toContainText(BEFORE)
  await button(page).click()
  await expect(sheet(page)).toBeVisible()
  await ended(page, 'p_5a7e', 'exit', 60_000)
  await expect(notes(page)).toContainText(STOP)
  await page.waitForTimeout(1_000)
  expect(await seenAt(page, 'p_5a7e')).toBeNull()
  await page.keyboard.press('Escape')
  await expect.poll(() => seenAt(page, 'p_5a7e'), { timeout: 2_000 }).not.toBeNull()
  await notes(page).getByRole('button', { name: 'Close' }).click()
  await tab(page, 'Stats').click()
  await expect(way(page)).toHaveCount(0)
  await ended(page, 'q_5a7e', 'renew', 60_000)
  await page.waitForTimeout(1_000)
  expect(await seenAt(page, 'q_5a7e')).toBeNull()
  await tab(page, 'Portfolio').click()
  await expect(notes(page)).toContainText(RENEWAL)
  await expect.poll(() => seenAt(page, 'q_5a7e'), { timeout: 2_000 }).not.toBeNull()
})
test('one that failed while Stats was open, which has no notices, is still said after another one', async ({ page, context }) => {
  await open(page, `${V7}&sent=fails`)
  await withdraw(page)
  await done(page)
  await tab(page, 'Stats').click()
  await expect(way(page)).toHaveCount(0)
  await page.waitForTimeout(5_000)
  // Two are approved in another tab once this one had failed, so it would be over if it had been said. (The demo of that tab counts from one, as this one did.)
  const other = await context.newPage()
  await open(other, V7)
  for (const usdc of ['12', '13']) {
    await withdraw(other, usdc)
    await done(other)
  }
  await tab(page, 'Portfolio').click()
  await expect(way(page)).toHaveText(/USDC on its way\.$/)
  await expect(notes(page)).toContainText('Your withdrawal of 10.00 USDC did not go through.')
  await other.close()
})
test('a withdrawal is approved again only when the Withdraw button is on', async ({ page }) => {
  await open(page, `${V7}&sent=failed&lost=unchecked`)
  await withdraw(page)
  await expect(sheet(page)).toContainText('did not go through')
  await page.keyboard.press('Escape')
  const again = notes(page).getByRole('button', { name: 'Approve again' })
  await expect(again).toBeEnabled()
  // Another tab had sent one before it, and nobody has said yet what came of that one.
  await page.evaluate(() => {
    const at = Date.now() - 60_000
    const id = at.toString(16).padStart(12, '0') + '5a7e'.repeat(8)
    localStorage.setItem(`mamoru:lost:${id}`, JSON.stringify({ id, accountKey: 'acct_fixture_01', kind: 'transfer', amountUsdc: '20000000', at, state: 'lost' }))
    dispatchEvent(new StorageEvent('storage', { key: `mamoru:lost:${id}` }))
  })
  await expect(button(page)).toBeDisabled()
  await expect(again).toBeDisabled()
  await tab(page, 'History').click()
  const all = page.getByRole('button', { name: 'Approve again' }).locator('visible=true')
  await expect(all).toHaveCount(2)
  for (const one of await all.all()) await expect(one).toBeDisabled()
})
// Each is taken, and fails with its sheet open.
for (const [what, query, doing, failed] of [
  ['Stop', `${V7}&sent=fails`, 'Mamoru is stopping.', 'Mamoru did not stop'],
  ['Start', '/?stopped&sent=fails', 'Mamoru is starting.', 'Start needs another approval'],
] as const)
  test(`${what} that fails with its sheet open: the sheet says so, and then one line on Home`, async ({ page }) => {
    await open(page, query)
    if (what === 'Stop') {
      // Home offers Stop again after one that was not sent.
      await page.evaluate(() => localStorage.setItem('mamoru:lost:p_5a7e', JSON.stringify({ id: 'p_5a7e', accountKey: 'acct_fixture_01', kind: 'exit', at: Date.now() - 60_000, state: 'never', overAt: Date.now() - 50_000 })))
      await page.goto(query)
      await page.getByTestId('lost-note').getByRole('button', { name: 'Approve again' }).click()
    } else await page.getByTestId('restart').click()
    await sheet(page).locator('button.cta').click()
    await sheet(page).getByRole('button', { name: /passkey/i }).click()
    const line = sheet(page).getByRole('status')
    await expect(line).toHaveText(doing, { timeout: 1_000 })
    await expect(line).toHaveText(`${failed}.`, { timeout: 12_000 })
    await expect(page.locator('body')).not.toContainText(doing)
    await done(page)
    await expect(notes(page)).toHaveCount(1)
    await expect(notes(page)).toContainText(failed)
    await expect(page.locator('main')).not.toContainText(doing)
  })
async function start(page: Page, query: string) {
  await open(page, `/?${query}`)
  const sign = page.getByTestId('start').getByRole('button', { name: 'Sign' })
  await sign.click()
  await expect(page.getByTestId('sign-scope')).toBeVisible()
  await sign.click()
  await expect(page.getByTestId('start')).toHaveCount(0, { timeout: 1_000 })
}
test('Start: Mamoru is starting from the signature on, until it runs', async ({ page }) => {
  await start(page, 'slowsend=5000')
  await said(page, 'Mamoru is starting.')
  await watch(page)
  for (let i = 0; i < 30; i++) {
    await expect(page.getByTestId('start')).toHaveCount(0, { timeout: 1 })
    await page.waitForTimeout(300)
  }
  await expect(page.getByText('Mamoru is starting.')).toHaveCount(0)
  expect(await moved(page)).toBeLessThan(1)
})
test('Start that is refused: one notice says why and offers it again, and its band is back once that is closed', async ({ page }) => {
  await start(page, 'slowsend=2000&sent=refused')
  await expect(notes(page)).toHaveCount(1, { timeout: 6_000 })
  await expect(notes(page).getByRole('button')).toHaveText(['Approve again', 'Close'])
  await expect(page.getByTestId('start')).toHaveCount(0)
  await expect(page.getByText('Mamoru is starting.')).toHaveCount(0)
  await notes(page).getByRole('button', { name: 'Close' }).click()
  await expect(notes(page)).toHaveCount(0)
  await expect(page.getByTestId('start')).toBeVisible()
})

test('Stop: it is stopping, and never said to have stopped before the account says so', async ({ page }) => {
  // Home offers Stop again after one that was not sent.
  await page.addInitScript(() => {
    if (sessionStorage.getItem('once')) return
    sessionStorage.setItem('once', '1')
    localStorage.setItem('mamoru:lost:p_5a7e', JSON.stringify({ id: 'p_5a7e', accountKey: 'acct_fixture_01', kind: 'exit', at: Date.now() - 60_000, state: 'never', overAt: Date.now() - 50_000 }))
  })
  await open(page, `${V7}&slowsend=5000`)
  await page.getByTestId('lost-note').getByRole('button', { name: 'Approve again' }).click()
  await sheet(page).locator('button.cta').click()
  await sheet(page).getByRole('button', { name: /passkey/i }).click()
  await expect(sheet(page).getByRole('status')).toHaveText('Mamoru is stopping.', { timeout: 1_000 })
  await watch(page)
  await done(page)
  await expect(way(page)).toHaveText('Mamoru is stopping.')
  expect(await moved(page)).toBeLessThan(1)
  // What the page says at its end of a running account is not read meanwhile, and keeps its room.
  const status = page.getByTestId('engine-line')
  await expect(status).toHaveCSS('visibility', 'hidden')
  expect((await status.boundingBox())!.height).toBeGreaterThan(10)
  await said(page, 'Mamoru is stopping.')
  await expect(page.locator('main')).not.toContainText(/Mamoru (has )?stopped|is stopped/i)
  // The money stays in the total meanwhile.
  await expect(total(page)).toContainText(BEFORE)
  await expect(page.locator('main')).not.toContainText('Mamoru is stopping.', { timeout: 15_000 })
})
