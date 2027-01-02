import { expect, test, type Page } from '@playwright/test'

// otto/mamoru#682: the second visit opens painted from what the browser kept, and asks for nothing on it. Runs against the
// fixture dev server (never a real account): `VITE_FIXTURES=1 VITE_FIXTURE_GATE=live vite --port <p>`, then
// `MAMORU_FIXTURE_LIVE=1 MAMORU_BASE_URL=http://localhost:<p> bun run e2e kept`.
test.skip(process.env.MAMORU_FIXTURE_LIVE !== '1', 'needs the fixture dev server (see the comment at the top)')

const KEPT = 'mamoru:kept'
const SLOW = '&slowreads=7000&vsidledelay=7000'
const kept = (page: Page) => page.evaluate((k) => localStorage.getItem(k), KEPT)
const total = (page: Page) => page.getByTestId('total')
const head = (page: Page) => page.getByTestId('tab-head')

/** One visit to its end, so there is something kept; `ago`: how long ago it was. */
async function visit(page: Page, query: string, ago = 0) {
  await page.goto(query)
  await expect.poll(() => kept(page).then((k) => k?.includes('"vsIdle"') && k.includes('"ops"'))).toBe(true)
  if (!ago) return
  // Away from the app first: a page that is open goes on keeping what it reads.
  const aged = await page.evaluate(([k, ms]) => {
    const v = JSON.parse(localStorage.getItem(k as string)!)
    for (const r of ['session', 'funding', 'ops', 'vsIdle']) v[r].at -= ms as number
    return JSON.stringify(v)
  }, [KEPT, ago])
  await page.goto('/how-it-works?kept')
  await page.evaluate(([k, v]) => localStorage.setItem(k!, v!), [KEPT, aged])
}

test('the balance, the positions and the history are there before any read is', async ({ page }) => {
  await visit(page, '/?dashboard=v7&history=v2&kept')
  await page.goto(`/?dashboard=v7&history=v2&kept${SLOW}`)
  await expect(total(page)).toContainText('1,039.16', { timeout: 5_000 })
  await expect(page.getByTestId('tab-skeleton')).toHaveCount(0)
  await expect(head(page)).toContainText('Your money with Mamoru')
  await expect(page.getByTestId('withdraw-button').locator('visible=true').first()).toBeEnabled()
  await tab(page, 'History').click()
  await expect(page.getByTestId('tab-history').locator('.hist-row').first()).toBeVisible({ timeout: 500 })
  await tab(page, 'Positions').click()
  await expect(page.getByTestId('tab-skeleton')).toHaveCount(0)
})

test('over a quarter of an hour old, it says so until this visit knows', async ({ page }) => {
  await visit(page, '/?dashboard=v7&kept', 3 * 3_600_000)
  await page.goto(`/?dashboard=v7&kept${SLOW}`)
  await expect(head(page)).toContainText('Last reading 3 h ago', { timeout: 5_000 })
  await expect(total(page)).toContainText('1,039.16')
  await expect(head(page)).toContainText('Your money with Mamoru', { timeout: 12_000 })
})

// The reads come apart: each part is as old as its own, and waits for its own.
const AGO = 3 * 3_600_000
const OLD = 'Last reading 3 h ago'
const tab = (page: Page, name: string) => page.getByRole('link', { name: new RegExp(`^${name}`) }).locator('visible=true').first()
/** Yesterday's withdrawal that did not go through, among the lines that were kept. */
const failedYesterday = (page: Page) =>
  page.evaluate((k) => {
    const v = JSON.parse(localStorage.getItem(k)!)
    v.ops.data.ops.push({ opId: 'own-90-transfer', kind: 'transfer', state: 'failed', code: 'OWNER_TX_REVERTS', amountUsdc: '12000000', to: '0x5a7e…5a7e', updatedAt: new Date(Date.now() - 20 * 3_600_000).toISOString() })
    localStorage.setItem(k, JSON.stringify(v))
  }, KEPT)

for (const how of ['late=ops:30000', 'down=ops'])
  test(`the balance is in and the history is not (${how}): its tab says how old it is, and no line of it can be done again`, async ({ page }) => {
    await visit(page, '/?dashboard=v7&history=v2&kept', AGO)
    await failedYesterday(page)
    await page.goto(`/?dashboard=v7&history=v2&kept&${how}`)
    // Portfolio is of now.
    await expect(head(page)).toContainText('Your money with Mamoru', { timeout: 8_000 })
    await expect(page.getByTestId('retry-note')).toHaveCount(0)
    await tab(page, 'History').click()
    await expect(head(page)).toContainText(OLD)
    await expect(page.getByTestId('tab-history')).toContainText('Withdrawal needs another approval')
    // Past a failed read and its second try.
    await page.waitForTimeout(3_000)
    await expect(head(page)).toContainText(OLD)
    await expect(page.locator('.hist-retry')).toHaveCount(0)
    await expect(page.getByTestId('retry-note')).toHaveCount(0)
  })

test('the history is in and the account is not: what did not go through waits for it', async ({ page }) => {
  await visit(page, '/?dashboard=v7&history=v2&kept', AGO)
  await page.goto('/?dashboard=v7&history=v2&kept&late=funding:6000')
  await tab(page, 'History').click()
  await expect(head(page)).not.toContainText(OLD, { timeout: 4_000 })
  await expect(page.locator('.hist-retry')).toHaveCount(0)
  await tab(page, 'Portfolio').click()
  await expect(head(page)).toContainText(OLD)
  await expect(head(page)).toContainText('Your money with Mamoru', { timeout: 8_000 })
})

test('the earnings come last: the tabs that show them say how old they are until then', async ({ page }) => {
  await visit(page, '/?dashboard=v7&kept', AGO)
  await page.goto('/?dashboard=v7&kept&vsidledelay=6000')
  await expect(head(page)).toContainText(OLD, { timeout: 5_000 })
  // The account was read by now: Add capital has its address.
  await page.getByRole('button', { name: 'Add capital' }).locator('visible=true').first().click()
  await expect(page.locator('dialog[open]').getByRole('button', { name: 'Copy address' })).toBeVisible({ timeout: 3_000 })
  await page.keyboard.press('Escape')
  await expect(head(page)).toContainText(OLD)
  await tab(page, 'History').click()
  await expect(head(page)).not.toContainText(OLD)
  await tab(page, 'Portfolio').click()
  await expect(head(page)).toContainText('Your money with Mamoru', { timeout: 10_000 })
})

test('Withdraw opens at once, and fills in and prepares nothing before the account is read', async ({ page }) => {
  await visit(page, '/?dashboard=v7&kept', AGO)
  await page.goto('/?dashboard=v7&kept&late=funding:5000')
  await page.getByTestId('withdraw-button').locator('visible=true').first().click()
  const sheet = page.locator('dialog[open]')
  await expect(sheet).toContainText(OLD)
  await expect(sheet.getByRole('button', { name: /^max/i }).first()).toBeDisabled()
  await expect(sheet.locator('button[type=submit]')).toBeDisabled()
  await expect(sheet.locator('button[type=submit]')).toHaveText('Reading your balance')
  // Nobody it paid before is suggested.
  await expect(sheet.getByPlaceholder('0x… or name.eth')).toHaveValue('')
  await sheet.getByPlaceholder('0.00').fill('10')
  await sheet.getByPlaceholder('0.00').press('Enter')
  await expect(page.getByTestId('review')).toHaveCount(0)
  await expect(sheet.locator('button[type=submit]')).toHaveText('Withdraw', { timeout: 8_000 })
  await expect(sheet).not.toContainText(OLD)
  await expect(sheet.getByRole('button', { name: /^max/i }).first()).toBeEnabled()
  await expect(sheet.getByPlaceholder('0.00')).toHaveValue('10')
})

test('the account cannot be read: an open sheet says so, and waits no more', async ({ page }) => {
  await visit(page, '/?dashboard=v7&kept')
  for (const name of ['Add capital', 'Withdraw']) {
    await page.goto('/?dashboard=v7&kept&late=funding:1500&down=funding')
    await page.getByRole('button', { name, exact: true }).locator('visible=true').first().click()
    const sheet = page.locator('dialog[open]')
    await expect(sheet).toContainText('Could not load your balance.', { timeout: 10_000 })
    await expect(sheet.getByTestId('tab-skeleton')).toHaveCount(0)
    await expect(sheet).not.toContainText('Reading your balance')
  }
})

test('the report and the two Max have their place from the first paint, and wait for this visit: nothing moves', async ({ page }) => {
  const q = '/?dashboard=v7&report&withdrawtiers&kept'
  await visit(page, q)
  await page.goto(`${q}${SLOW}`)
  const report = page.getByTestId('report-button')
  await expect(report).toBeDisabled({ timeout: 5_000 })
  // From the title: a tap may scroll the page.
  const below = async () => (await total(page).boundingBox())!.y - (await head(page).boundingBox())!.y
  await page.waitForTimeout(800) // the page's entrance
  const at = await below()
  await page.getByTestId('withdraw-button').locator('visible=true').first().click()
  const sheet = page.locator('dialog[open]')
  for (const m of ['max-savings', 'max-all']) await expect(sheet.getByTestId(m)).toBeDisabled()
  for (const m of ['max-savings', 'max-all']) await expect(sheet.getByTestId(m)).toBeEnabled({ timeout: 10_000 })
  await page.keyboard.press('Escape')
  await expect(report).toBeEnabled()
  expect(await below()).toBeCloseTo(at, 0)
  // The balance is in and the session is not: they stay where they are, and the form is as ready as with one Max.
  await page.goto(`${q}&late=session:6000`)
  await expect(report).toBeDisabled({ timeout: 5_000 })
  await page.getByTestId('withdraw-button').locator('visible=true').first().click()
  await expect(sheet.getByRole('button', { name: 'Withdraw', exact: true })).toBeEnabled()
  for (const m of ['max-savings', 'max-all']) await expect(sheet.getByTestId(m)).toBeDisabled({ timeout: 100 })
  for (const m of ['max-savings', 'max-all']) await expect(sheet.getByTestId(m)).toBeEnabled({ timeout: 10_000 })
  await page.keyboard.press('Escape')
  // A session that cannot be read offers neither.
  await page.goto(`${q}&down=session`)
  await expect(total(page)).toContainText('1,039.16', { timeout: 5_000 })
  await expect(report).toHaveCount(0, { timeout: 8_000 })
  await expect(total(page)).toContainText('1,039.16')
})

test('two ways to take it out in the last visit, and one in this one: one Max, and no way is asked for', async ({ page }) => {
  await visit(page, '/?dashboard=v7&withdrawtiers&kept')
  await page.goto('/?dashboard=v7&kept&late=session:3000')
  await expect(total(page)).toContainText('1,039.16', { timeout: 5_000 })
  await page.getByTestId('withdraw-button').locator('visible=true').first().click()
  const sheet = page.locator('dialog[open]')
  await expect(sheet.getByTestId('max-savings')).toBeDisabled()
  await expect(sheet.getByTestId('max-savings')).toHaveCount(0, { timeout: 10_000 })
  await expect(sheet.getByRole('button', { name: /^Max/ })).toHaveCount(1)
  await page.getByPlaceholder('0.00').fill('10')
  await page.getByPlaceholder('0x… or name.eth').fill(`0x${'5a7e'.repeat(10)}`)
  await expect(async () => {
    if (!(await page.getByTestId('review').isVisible())) await page.locator('form button[type=submit]').click({ timeout: 1_000 })
    await expect(page.getByTestId('review')).toBeVisible({ timeout: 2_000 })
  }).toPass()
  const asked = await page.evaluate(() => (window as { transferAsked?: Record<string, unknown> }).transferAsked)
  expect([asked?.amountUsdc, 'tier' in asked!]).toEqual(['10000000', false])
})

test('the session cannot be read: what the account could do in the last visit is not offered', async ({ page }) => {
  await visit(page, '/positions?dashboard=v7&strategies=kept&kept')
  await expect(page.getByTestId('strategy-row').getByRole('button')).toBeVisible()
  await page.goto('/positions?dashboard=v7&strategies=kept&kept&down=session')
  await expect(head(page)).toContainText('Positions', { timeout: 5_000 })
  await page.waitForTimeout(4_000)
  await expect(page.getByTestId('tab-skeleton')).toHaveCount(0)
  await expect(page.getByTestId('strategy-row')).toHaveCount(0)
})

// The demo's read is tried twice each time, as the app's are.
const band = (page: Page) => page.getByTestId('recovery-note')

test('the session cannot be read for a while: it is read again, and a recovery to stop shows its band', async ({ page }) => {
  await visit(page, '/?dashboard=v7&recovery=base&kept')
  await expect(band(page)).toBeVisible()
  await page.goto('/?dashboard=v7&recovery=base&kept&down=session:4')
  await expect(total(page)).toContainText('1,039.16', { timeout: 5_000 })
  await expect(band(page)).toHaveCount(0)
  // Two reads that failed, 5 s apart, and the third one 15 s later.
  await expect(band(page)).toBeVisible({ timeout: 28_000 })
  expect(await page.evaluate((k) => JSON.parse(localStorage.getItem(k)!).session.at, KEPT)).toBeGreaterThan(Date.now() - 5_000)
})

test('the connection comes back: the session is read at once', async ({ page, context }) => {
  await visit(page, '/?dashboard=v7&recovery=base&kept')
  await page.goto('/?dashboard=v7&recovery=base&kept&down=session:4')
  await expect(total(page)).toContainText('1,039.16', { timeout: 5_000 })
  // Past the second read that failed: the next one would be 15 s later.
  await page.waitForTimeout(8_500)
  await expect(band(page)).toHaveCount(0)
  await context.setOffline(true)
  await page.waitForTimeout(300)
  await context.setOffline(false)
  await expect(band(page)).toBeVisible({ timeout: 4_000 })
})

for (const how of ['offline', 'no answer'] as const)
  test(`seven days after its session was read (${how}): the page of any opening without one, and the account once it is read`, async ({ page, context }) => {
    await visit(page, '/?dashboard=v7&kept')
    await page.evaluate((k) => {
      const v = JSON.parse(localStorage.getItem(k)!)
      localStorage.setItem(k, JSON.stringify({ ...v, session: { ...v.session, at: Date.now() - 7 * 86_400_000 + 20_000 } }))
    }, KEPT)
    await page.clock.install()
    await page.goto(`/?dashboard=v7&kept&${how === 'offline' ? 'down=session:2' : 'late=session:600000'}`)
    await expect(total(page)).toContainText('1,039.16', { timeout: 5_000 })
    // Past the first read that failed.
    await page.waitForTimeout(2_500)
    if (how === 'offline') await context.setOffline(true)
    await page.clock.fastForward(65_000)
    await expect(total(page)).toHaveCount(0)
    await expect(page.locator('.top-nav')).toBeVisible({ timeout: 3_000 })
    expect(await kept(page)).toBeNull()
    if (how === 'offline') await context.setOffline(false)
    else await page.clock.fastForward(600_000)
    await expect(total(page)).toContainText('1,039.16', { timeout: 5_000 })
  })

test('a withdrawal opened on the copy stays off when the first reading is one that Withdraw does not open on', async ({ page }) => {
  await visit(page, '/?dashboard=v7&kept')
  await page.goto('/?operatorchain&kept&late=funding:3000')
  await page.getByTestId('withdraw-button').locator('visible=true').first().click()
  const sheet = page.locator('dialog[open]')
  await expect(sheet.locator('button[type=submit]')).toHaveText('Reading your balance')
  await expect(sheet).toContainText('Withdrawals are paused until Mamoru answers. Retrying.', { timeout: 8_000 })
  await expect(sheet.locator('button[type=submit]')).toBeDisabled()
  await expect(sheet.locator('button[type=submit]')).toHaveText('Withdraw')
  await expect(sheet.getByRole('button', { name: /^max/i }).first()).toBeDisabled()
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('withdraw-button').locator('visible=true').first()).toBeDisabled()
})

test('a page that is not the account\'s leaves the next opening as it is', async ({ page }) => {
  await visit(page, '/?dashboard=v7&kept')
  await page.goto('/how-it-works?kept')
  await expect(page.getByRole('heading').first()).toBeVisible()
  expect(await page.evaluate(() => localStorage.getItem('mamoru:kept-opening'))).toBeNull()
  await page.goto(`/?dashboard=v7&kept${SLOW}`)
  await expect(total(page)).toContainText('1,039.16', { timeout: 5_000 })
  expect(await page.evaluate(() => localStorage.getItem('mamoru:kept-opening'))).toBeNull()
})

test('no signature is asked for on it', async ({ page }) => {
  await visit(page, '/?renewdue&kept')
  // The dialog opens by itself once in a tab: as in a new one.
  await page.evaluate(() => sessionStorage.clear())
  await page.goto(`/?renewdue&kept${SLOW}`)
  await expect(total(page)).toContainText(/\d\.\d\d/, { timeout: 5_000 })
  await expect(page.locator('dialog[open]')).toHaveCount(0)
  await expect(page.getByTestId('renew')).toHaveCount(0)
  // This visit's own reading does ask.
  await expect(page.getByTestId('renew')).toBeVisible({ timeout: 12_000 })
  await expect(page.locator('dialog[open]')).toHaveCount(1)
})

/** An approval of the last visit, some minutes ago, that was on its way then. */
const renewalOnItsWay = (page: Page, ago = 5) =>
  page.evaluate(([k, min]) => {
    const v = JSON.parse(localStorage.getItem(k as string)!)
    v.ops.data.ops.push({ opId: 'own-91-renew', kind: 'renew', state: 'submitted', updatedAt: new Date(Date.now() - (min as number) * 60_000).toISOString() })
    localStorage.setItem(k as string, JSON.stringify(v))
  }, [KEPT, ago])

for (const [how, why] of [['late=ops:4000', 'the history is in'], ['down=ops', 'the history cannot be read']] as const)
  test(`a renewal that was on its way in the last visit does not hide the next one (${why})`, async ({ page }) => {
    await visit(page, '/?renewdue&kept')
    await renewalOnItsWay(page)
    await page.evaluate(() => sessionStorage.clear())
    // First the balance, with another approval due, and then the history, where that renewal is over.
    await page.goto(`/?renewdue&kept&late=funding:800,${how.startsWith('late') ? 'ops:4000' : 'ops:0&down=ops'}`)
    await expect(head(page)).toContainText('Your money with Mamoru', { timeout: 5_000 })
    await expect(page.getByTestId('renew')).toBeVisible({ timeout: 10_000 })
    await expect(page.locator('dialog[open]')).toHaveCount(1)
  })

test('nor for longer than a few seconds where the history never comes', async ({ page }) => {
  await visit(page, '/?renewdue&kept')
  await renewalOnItsWay(page)
  await page.evaluate(() => sessionStorage.clear())
  await page.goto('/?renewdue&kept&late=funding:800,ops:600000')
  await expect(head(page)).toContainText('Your money with Mamoru', { timeout: 5_000 })
  // Held back at first: it may be the one that was given.
  await page.waitForTimeout(2_000)
  await expect(page.getByTestId('renew')).toHaveCount(0)
  await expect(page.getByTestId('renew')).toBeVisible({ timeout: 6_000 })
  await expect(page.locator('dialog[open]')).toHaveCount(1)
})

for (const [ops, wait] of [['3500', 'the history is in'], ['600000', 'some seconds, where it never comes']] as const)
  test(`what did not go through in the last visit comes before a signature, so that one waits until ${wait}`, async ({ page }) => {
    await visit(page, '/?renewdue&kept')
    await failedYesterday(page)
    await page.evaluate(() => sessionStorage.clear())
    await page.goto(`/?renewdue&kept&late=funding:800,ops:${ops}`)
    await expect(head(page)).toContainText('Your money with Mamoru', { timeout: 5_000 })
    await page.waitForTimeout(1_000)
    await expect(page.getByTestId('renew')).toHaveCount(0)
    await expect(page.getByTestId('renew')).toBeVisible({ timeout: 7_000 })
  })

test('and one that was approved again in that visit holds nothing back', async ({ page }) => {
  await visit(page, '/?renewdue&kept')
  await failedYesterday(page)
  await page.evaluate((k) => {
    const v = JSON.parse(localStorage.getItem(k)!)
    v.ops.data.ops.push({ opId: 'own-91-transfer', kind: 'transfer', state: 'confirmed', amountUsdc: '12000000', to: '0x5a7e…5a7e', updatedAt: new Date(Date.now() - 19 * 3_600_000).toISOString() })
    localStorage.setItem(k, JSON.stringify(v))
    sessionStorage.clear()
  }, KEPT)
  await page.goto('/?renewdue&kept&late=funding:800,ops:600000')
  await expect(head(page)).toContainText('Your money with Mamoru', { timeout: 5_000 })
  await expect(page.getByTestId('renew')).toBeVisible({ timeout: 1_500 })
})

test('and one of long before holds nothing back', async ({ page }) => {
  await visit(page, '/?renewdue&kept')
  await renewalOnItsWay(page, 20 * 60)
  await page.evaluate(() => sessionStorage.clear())
  await page.goto('/?renewdue&kept&late=funding:800,ops:600000')
  await expect(head(page)).toContainText('Your money with Mamoru', { timeout: 5_000 })
  await expect(page.getByTestId('renew')).toBeVisible({ timeout: 1_500 })
})

test('a copy that the page breaks on: it opens without it, in the same visit', async ({ page }) => {
  await visit(page, '/?dashboard=v7&kept')
  await page.evaluate((k) => {
    const v = JSON.parse(localStorage.getItem(k)!)
    v.session.data.sleeves = {}
    localStorage.setItem(k, JSON.stringify(v))
  }, KEPT)
  await page.goto('/?dashboard=v7&kept&slowreads=1500')
  await expect(page.locator('.top-nav')).toBeVisible()
  await expect(total(page)).toContainText('1,039.16', { timeout: 5_000 })
  await expect(page.locator('body')).not.toContainText('Something went wrong')
  // And keeps another, whole.
  await expect.poll(() => kept(page).then((k) => (k ? Array.isArray(JSON.parse(k).session.data.sleeves ?? []) : false))).toBe(true)
})

for (const [who, mark] of [['its cookies were deleted', null], ['somebody else signed in', 'another']] as const)
  test(`the browser is not signed in to that account any more (${who}): nothing of it is painted`, async ({ page, context }) => {
    await visit(page, '/?dashboard=v7&kept')
    const was = (await kept(page))!
    await page.goto('/how-it-works?kept')
    await context.clearCookies()
    if (mark) await page.evaluate((m) => void (document.cookie = `__Host-mamoru_mark=${m}; Path=/; Secure; SameSite=Lax`), mark)
    // Written at the last moment by a tab that had not heard.
    await page.evaluate(([k, v]) => localStorage.setItem(k!, v!), [KEPT, was])
    await page.goto('/?dashboard=v7&kept&slowreads=3000')
    await expect(page.locator('.top-nav')).toBeVisible()
    await page.waitForTimeout(1_000)
    await expect(total(page)).toHaveCount(0)
    expect(await kept(page)).toBeNull()
  })

test('signed out in another tab, on a connection that does not answer: the account goes, and the page is not blank', async ({ page, context }) => {
  await visit(page, '/?dashboard=v7&kept')
  await page.goto('/?dashboard=v7&kept&late=session:600000')
  await expect(total(page)).toContainText('1,039.16', { timeout: 5_000 })
  const other = await context.newPage()
  await other.goto('/?dashboard=v7&kept')
  await other.getByRole('button', { name: /log out/i }).first().click()
  await expect(other.getByRole('button', { name: /passkey/i }).first()).toBeVisible()
  await expect(total(page)).toHaveCount(0)
  await expect(page.locator('.top-nav')).toBeVisible()
})

test('the address to send money to is never the kept one', async ({ page }) => {
  await visit(page, '/?dashboard=v7&kept')
  expect(await kept(page)).not.toContain('"address"')
  await page.goto(`/?dashboard=v7&kept${SLOW}`)
  await expect(total(page)).toContainText('1,039.16', { timeout: 5_000 })
  await page.getByRole('button', { name: 'Add capital' }).locator('visible=true').first().click()
  const sheet = page.locator('dialog[open]')
  await expect(sheet.getByTestId('tab-skeleton')).toBeVisible()
  await expect(sheet.getByRole('button', { name: 'Copy address' })).toHaveCount(0)
  await expect(sheet.getByRole('button', { name: 'Copy address' })).toBeVisible({ timeout: 12_000 })
})

test('an approval that is still looked for holds Withdraw from the first paint', async ({ page }) => {
  await visit(page, '/?dashboard=v7&kept')
  const at = await page.evaluate(() => Date.now() - 30_000)
  const sent = { id: 'p_5a7e', accountKey: 'acct_fixture_01', kind: 'transfer', amountUsdc: '10000000', at, state: 'lost' }
  await page.evaluate((l) => localStorage.setItem(`mamoru:lost:${l.id}`, JSON.stringify(l)), sent)
  await page.goto(`/?dashboard=v7&kept${SLOW}`)
  await expect(page.getByTestId('tab-doing')).toHaveText('Mamoru is checking your withdrawal.', { timeout: 5_000 })
  await expect(page.getByTestId('withdraw-button').locator('visible=true').first()).toBeDisabled()
  await expect(total(page)).toContainText('1,039.16')
})

test('how old the figures are comes before what is being checked, as nothing else says it', async ({ page }) => {
  await visit(page, '/?dashboard=v7&kept', AGO)
  await page.evaluate(() => localStorage.setItem('mamoru:lost:p_5a7e', JSON.stringify({ id: 'p_5a7e', accountKey: 'acct_fixture_01', kind: 'transfer', amountUsdc: '10000000', at: Date.now() - 30_000, state: 'lost' })))
  await page.goto(`/?dashboard=v7&kept&lost=unchecked${SLOW}`)
  await expect(head(page)).toContainText(OLD, { timeout: 5_000 })
  await expect(page.getByTestId('tab-doing')).toHaveText('')
  await expect(page.getByTestId('tab-doing')).toHaveText(/^(Mamoru is checking|Checking) your withdrawal\./, { timeout: 12_000 })
  await expect(head(page)).not.toContainText(OLD)
})

test('a session that ended takes it away', async ({ page }) => {
  await visit(page, '/?dashboard=v7&kept')
  await page.goto('/?kept&fresh&slowreads=500')
  await expect(page.getByRole('button', { name: /passkey/i }).first()).toBeVisible()
  await expect(total(page)).toHaveCount(0)
  expect(await kept(page)).toBeNull()
})

test('a locked device paints nothing of it', async ({ page }) => {
  await visit(page, '/?dashboard=v7&kept')
  await page.evaluate(() => localStorage.setItem('mamoru:lock', JSON.stringify({ accountKey: 'acct_fixture_01', at: Date.now(), id: 'l1' })))
  await page.goto(`/?dashboard=v7&kept${SLOW}`)
  await page.waitForTimeout(1_000)
  await expect(total(page)).toHaveCount(0)
  expect(await kept(page)).toBeNull()
})
