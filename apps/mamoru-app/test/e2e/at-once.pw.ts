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
const notes = (page: Page) => page.getByTestId(/^(sending|lost|retry|withdraw)-note$/)
async function review(page: Page) {
  await button(page).click()
  await page.getByPlaceholder('0.00').fill('10')
  await page.getByPlaceholder('0x… or name.eth').fill(TO)
  await expect(async () => {
    if (!(await page.getByTestId('review').isVisible())) await page.locator('form button[type=submit]').click({ timeout: 1_000 })
    await expect(page.getByTestId('review')).toBeVisible({ timeout: 2_000 })
  }).toPass()
}
async function withdraw(page: Page) {
  await review(page)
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
  await expect(notes(page)).toHaveCount(1)
  await expect(notes(page)).toHaveText('On its way10.00 USDC')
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
  await expect(notes(page)).toHaveCount(0)
  expect([await page.locator('.hist-row').count(), await row.evaluate((el) => (el as HTMLElement & { same?: true }).same)]).toEqual([rows, true])
  await tab(page, 'Portfolio').click()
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
  const tall = () => sheet(page).getByTestId('withdraw-maxes').evaluate((e) => e.getBoundingClientRect().height)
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
    await expect(notes(p)).toHaveText('On its way10.00 USDC')
  }
  // Answered, and read or not. The one that can read the history does so without being asked.
  await expect(button(page)).toBeEnabled({ timeout: 5_000 })
  await expect(notes(other)).toHaveCount(0, { timeout: 15_000 })
  await tab(other, 'History').click()
  await expect(other.locator('.hist-row').first()).toContainText('Withdrew 10.00 USDC')
  await expect(other.locator('.hist-row').filter({ hasText: '10.00 USDC' })).toHaveCount(1)
  for (const p of [other, deaf]) expect(await totals(p)).toEqual([BEFORE, AFTER])
  await expect(notes(deaf)).toHaveText('On its way10.00 USDC')
})

test('with no history read yet, its answer changes nothing either', async ({ page }) => {
  await open(page, `${V7}&slowsend=1000&late=ops:12000`)
  await expect(total(page)).toContainText(BEFORE)
  await withdraw(page)
  await done(page)
  await expect(button(page)).toBeDisabled()
  await expect(button(page)).toBeEnabled({ timeout: 5_000 })
  await expect(notes(page)).toHaveText('On its way10.00 USDC')
  await tab(page, 'History').click()
  await expect(page.locator('.hist-row').first()).toContainText('Withdrew 10.00 USDC', { timeout: 25_000 })
  expect(await totals(page)).toEqual([BEFORE, AFTER])
})

test('a history that could not be read after the answer is read again until it has it', async ({ page }) => {
  await open(page, `${V7}&down=ops:6`)
  await expect(total(page)).toContainText(BEFORE)
  await withdraw(page)
  await done(page)
  await expect(notes(page)).toHaveText('On its way10.00 USDC')
  await expect(notes(page)).toHaveCount(0, { timeout: 25_000 })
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
  await expect(page.getByTestId('retry-note')).toHaveText(/^Your withdrawal did not go through\. Your 10\.00 USDC are still in your account\./, { timeout: 25_000 })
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
  await expect(notes(page)).toHaveText('On its way20.00 USDC')
  await page.clock.fastForward(50_000)
  await expect(page.getByTestId('retry-note')).toHaveText(/^Your withdrawal did not go through\. Your 10\.00 USDC are still in your account\./)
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
    await expect(notes(p)).toHaveCount(1)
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
  await expect(page.getByTestId('retry-note')).toContainText('Your withdrawal did not go through. Your 10.00 USDC are still in your account.')
  await expect(notes(page)).toHaveCount(1)
  await expect(total(page)).toContainText(BEFORE)
})

test('its answer is lost: the sheet says that it is being checked, and so does its row', async ({ page }) => {
  await open(page, `${V7}&lost=landed`)
  await withdraw(page)
  await expect(page.getByTestId('checking')).toContainText('Mamoru is checking your withdrawal.')
  await expect(sheet(page)).not.toContainText(/withdrew|on its way/i)
  await page.getByTestId('checking').getByRole('button', { name: 'Close' }).click()
  await expect(notes(page)).toHaveCount(1)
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
test('a renewal that is refused: its band is back, and one line says why', async ({ page }) => {
  await renew(page, '&sent=refused')
  await expect(page.getByTestId('renew')).toBeVisible({ timeout: 6_000 })
  await expect(page.getByTestId('renew-dialog')).toHaveCount(0)
  await expect(notes(page)).toHaveCount(1)
  await expect(notes(page)).toContainText('Your renewal was not sent.')
})

/** Once, and in view as it is approved: on a phone the status line is on top, on every tab; on a wide page it is where it always is. */
async function said(page: Page, text: string) {
  const line = page.getByText(text).locator('visible=true')
  await expect(line).toHaveCount(1, { timeout: 1_000 })
  await expect(line).toBeInViewport({ timeout: 1_000 })
  const top = page.getByTestId('engine-line-top')
  if (page.viewportSize()!.width >= 760) return expect(top).toBeHidden()
  await expect(top).toHaveText(text)
  for (const name of ['Positions', 'Portfolio']) {
    await tab(page, name).click()
    await expect(line).toHaveCount(1)
    await expect(top).toBeInViewport()
  }
}

/**
 * What the line on top does as `act` closes the sheet, with its time in the hand of the test: a busy machine draws few frames, so none is counted.
 * `steps`: how far the buttons of the page are from where they were as it begins, half way and at its end, and `after`, once it is over. `ms`: how
 * long it takes. `sheet`: how long the sheet takes that is leaving in that moment; null where none is.
 */
async function lineComes(page: Page, act: () => Promise<void>): Promise<{ steps: [number, number, number]; ms: number; sheet: number | null; after: number }> {
  await page.evaluate(() => {
    const at = () => new Map([...document.querySelectorAll('main button, main a, nav a')].filter((e) => !e.closest('dialog')).map((e) => [e, e.getBoundingClientRect()] as const).filter(([, r]) => r.width > 0))
    let first = at()
    document.addEventListener('click', () => void (first = at()), { capture: true, once: true })
    const moved = () => Math.max(...[...at()].map(([e, r]) => Math.abs((first.get(e) ?? r).top - r.top)))
    const took = (a: Animation | undefined) => Number(a?.effect?.getComputedTiming().duration ?? 0)
    new MutationObserver((_, o) => {
      const line = document.querySelector('.soft')
      if (!line) return
      o.disconnect()
      const leaves = document.querySelector('dialog[popover]')
      const a = line.getAnimations()[0]
      const ms = took(a)
      a?.pause()
      const steps = [0, 0.5, 1].map((part) => {
        if (a) a.currentTime = part * ms
        return moved()
      })
      if (a) a.currentTime = 0
      a?.play()
      const sheet = leaves && took(leaves.getAnimations().find((x) => (x as CSSAnimation).animationName === 'sheet-leave'))
      Object.assign(window, { came: Promise.resolve(a?.finished).then(() => ({ steps, ms, sheet, after: moved() })) })
    }).observe(document.body, { childList: true, subtree: true })
  })
  await act()
  await page.waitForFunction(() => 'came' in window)
  return page.evaluate(() => (window as unknown as { came: ReturnType<typeof lineComes> }).came)
}
test('the line on top comes with the sheet that leaves: no button moves after it', async ({ page }) => {
  await open(page, `${V7}&slowsend=6000`)
  await withdraw(page)
  await expect(sheet(page)).toContainText(WAY)
  const m = await lineComes(page, () => done(page))
  await expect(notes(page)).toHaveCount(1)
  const [begins, half, ends] = m.steps
  expect(ends).toBeGreaterThan(10)
  expect(begins).toBeLessThan(1)
  expect([half > 1, half < ends]).toEqual([true, true])
  // As long as the sheet takes to leave, which is 260 ms on a phone and 160 on a wide page, and nothing moves once it is over.
  expect([m.ms, m.sheet]).toEqual(page.viewportSize()!.width >= 760 ? [160, 160] : [260, 260])
  expect(Math.abs(m.after - ends)).toBeLessThan(1)
})
test('with reduced motion the line is there at once', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await open(page, `${V7}&slowsend=6000`)
  await withdraw(page)
  await expect(sheet(page)).toContainText(WAY)
  const m = await lineComes(page, () => done(page))
  expect(m.after).toBeGreaterThan(10)
  expect(m.ms).toBeLessThanOrEqual(1)
})
// Each is taken, and fails with its sheet open.
for (const [what, query, doing, failed] of [
  ['Stop', `${V7}&sent=fails`, 'Mamoru is stopping.', 'Stop needs another approval'],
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
  const title = () => page.locator('h1').first().evaluate((e) => e.getBoundingClientRect().top)
  const top = await title()
  for (let i = 0; i < 30; i++) {
    await expect(page.getByTestId('start')).toHaveCount(0, { timeout: 1 })
    await page.waitForTimeout(300)
  }
  await expect(page.getByText('Mamoru is starting.')).toHaveCount(0)
  // A wide page has no line on top, and no place for it either.
  if (page.viewportSize()!.width >= 760) expect(await title()).toBe(top)
})
test('Start that is refused: its band is back, and one line says why', async ({ page }) => {
  await start(page, 'slowsend=2000&sent=refused')
  await expect(page.getByTestId('start')).toBeVisible({ timeout: 6_000 })
  await expect(notes(page)).toHaveCount(1)
  await expect(page.getByText('Mamoru is starting.')).toHaveCount(0)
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
  await done(page)
  await said(page, 'Mamoru is stopping.')
  await expect(page.locator('main')).not.toContainText(/Mamoru (has )?stopped|is stopped/i)
  // The money stays in the total meanwhile.
  await expect(total(page)).toContainText(BEFORE)
  await expect(page.locator('main')).not.toContainText('Mamoru is stopping.', { timeout: 15_000 })
})
