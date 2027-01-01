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
  const tab = (name: string) => page.getByRole('link', { name: new RegExp(`^${name}`) }).locator('visible=true').first()
  await tab('History').click()
  await expect(page.getByTestId('tab-history').locator('.hist-row').first()).toBeVisible({ timeout: 500 })
  await tab('Positions').click()
  await expect(page.getByTestId('tab-skeleton')).toHaveCount(0)
})

test('over a quarter of an hour old, it says so until this visit knows', async ({ page }) => {
  await visit(page, '/?dashboard=v7&kept', 3 * 3_600_000)
  await page.goto(`/?dashboard=v7&kept${SLOW}`)
  await expect(head(page)).toContainText('Last reading 3 h ago', { timeout: 5_000 })
  await expect(total(page)).toContainText('1,039.16')
  await expect(head(page)).toContainText('Your money with Mamoru', { timeout: 12_000 })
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
  const sent = { id: 'p_5a7e', accountKey: 'acct_fixture_01', kind: 'transfer', amountUsdc: '10000000', preparedAt: at, at, lostAt: at, after: 0 }
  await page.evaluate((l) => localStorage.setItem('mamoru:lost-sends', JSON.stringify([l])), sent)
  await page.goto(`/?dashboard=v7&kept${SLOW}`)
  await expect(page.getByTestId('lost-note')).toContainText('Mamoru is checking your withdrawal.', { timeout: 5_000 })
  await expect(page.getByTestId('withdraw-button').locator('visible=true').first()).toBeDisabled()
  await expect(total(page)).toContainText('1,039.16')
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
