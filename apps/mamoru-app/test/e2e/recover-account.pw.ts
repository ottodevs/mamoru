import { expect, test, type Page } from '@playwright/test'
import { FIXTURE_PASSKEY } from '../../src/web/fixtures/recovery.ts'

// otto/mamoru#497: "Recover your account" in a browser, against the fixture dev server: no server, no chain and no passkey
// (fixtures/recovery.ts). What each state of an attempt says is in recovery-flow.test.ts.
test.skip(process.env.MAMORU_FIXTURE_SERVER !== '1', 'needs the fixture dev server (see responsive.pw.ts)')
test.use({ reducedMotion: 'reduce' })

const ACCOUNT = '0x7a3c5f0e8d21b94e6f0a1c2b3d4e5f60718293ab'
const sheet = (page: Page) => page.getByTestId('recover-account')
const heading = (page: Page) => page.getByTestId('recover-heading')
const json = (name: string, v: unknown) => ({ name, mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(v)) })
const FILE = json('mamoru-recovery-file.json', { version: 3, address: '11'.repeat(20), crypto: {} })

async function open(page: Page, which = 'flow', more = ''): Promise<void> {
  await page.goto(`/?fresh&signin=true&recover=${which}${more}`)
  await page.getByRole('button', { name: 'Recover your account' }).click()
  await expect(sheet(page)).toBeVisible()
}
async function toPasskey(page: Page, password = 'a long password'): Promise<void> {
  await page.getByTestId('recover-address').fill(ACCOUNT)
  await page.getByTestId('recover-continue').click()
  await page.getByTestId('recover-file').setInputFiles(FILE)
  await page.getByTestId('recover-password').fill(password)
  await page.getByTestId('recover-use-file').click()
  await expect(heading(page)).toHaveText('A new passkey')
}

test('account, file, passkey and the wait; a page opened again finds it', async ({ page }) => {
  await open(page)
  await expect(heading(page)).toHaveText('Which account?')
  await toPasskey(page)
  await page.getByTestId('recover-create').click()
  await page.getByTestId('recover-start').click()
  await expect(sheet(page)).toHaveAttribute('data-state', 'waiting', { timeout: 15_000 })
  await expect(page.locator('[data-testid^="recover-net-"]')).toHaveCount(3)
  // The file and its password are gone from the page.
  await expect(page.locator('input')).toHaveCount(0)
  await page.goto('/?fresh&signin=true&recover=waiting')
  await page.getByRole('button', { name: 'See your recovery' }).click()
  await expect(sheet(page)).toHaveAttribute('data-state', 'waiting')
})

test('the account step: the kit fills it, the recovery file is told apart, half an address is refused', async ({ page }) => {
  await open(page)
  await page.getByTestId('recover-address').fill('0x1234')
  await page.getByTestId('recover-continue').click()
  await expect(page.getByTestId('recover-error')).toContainText('0x and 40 characters')
  await page.getByTestId('recover-kit').setInputFiles(FILE)
  await expect(page.getByTestId('recover-error')).toContainText('That is your recovery file')
  await page.getByTestId('recover-kit').setInputFiles(json('kit.json', { chainId: 8453, setup: {}, address: ACCOUNT }))
  await expect(page.getByTestId('recover-error')).toHaveCount(0)
  await page.getByTestId('recover-continue').click()
  await expect(heading(page)).toHaveText('Your recovery file')
})

test('a wrong password is told before a passkey is made', async ({ page }) => {
  await open(page)
  await page.getByTestId('recover-address').fill(ACCOUNT)
  await page.getByTestId('recover-continue').click()
  await page.getByTestId('recover-file').setInputFiles(json('kit.json', { chainId: 8453, setup: {}, address: ACCOUNT }))
  await expect(page.getByTestId('recover-error')).toContainText('This is not a recovery file')
  await page.getByTestId('recover-file').setInputFiles(FILE)
  await page.getByTestId('recover-password').fill('wrong')
  await page.getByTestId('recover-use-file').click()
  await expect(page.getByTestId('recover-error')).toContainText('The password does not open this file')
  await expect(heading(page)).toHaveText('Your recovery file')
  await page.getByTestId('recover-password').fill('the right one')
  await page.getByTestId('recover-use-file').click()
  await expect(heading(page)).toHaveText('A new passkey')
})

test('the file of another account goes back to the file, and the passkey waits for the right one', async ({ page }) => {
  await open(page, 'flow', '&nopasskey')
  await toPasskey(page, 'other')
  // The prompt closed once: nothing was made.
  await page.getByTestId('recover-create').click()
  await expect(page.getByTestId('recover-error')).toContainText('No passkey was made')
  await page.getByTestId('recover-create').click()
  await page.getByTestId('recover-start').click()
  await expect(page.getByTestId('recover-error')).toContainText('Mamoru cannot recover this account with a file now')
  await page.getByTestId('recover-password').fill('the right one')
  await page.getByTestId('recover-use-file').click()
  await page.getByTestId('recover-start').click()
  await expect(sheet(page)).toHaveAttribute('data-state', 'waiting', { timeout: 15_000 })
})

test('a network left behind is recovered alone: a wrong password stays, and Back leaves nothing in the page', async ({ page }) => {
  await page.goto('/?fresh&signin=true&recover=split')
  await page.evaluate((account) => localStorage.setItem('mamoru.recovery', JSON.stringify({ account, attempt: 'fixture' })), ACCOUNT)
  await page.reload()
  await page.getByRole('button', { name: 'See your recovery' }).click()
  await page.getByTestId('recover-one').click()
  await page.getByTestId('recover-file').setInputFiles(FILE)
  await page.getByTestId('recover-password').fill('wrong')
  await page.getByTestId('recover-use-file').click()
  await expect(page.getByTestId('recover-error')).toContainText('The password does not open this file')
  await page.getByTestId('recover-back').click()
  await expect(page.locator('input')).toHaveCount(0)
  await page.getByTestId('recover-one').click()
  await expect(page.getByTestId('recover-password')).toHaveValue('')
  await page.getByTestId('recover-file').setInputFiles(FILE)
  await page.getByTestId('recover-password').fill('the right one')
  await page.getByTestId('recover-use-file').click()
  // RC-37: whose it will be, before the file signs. No is no: nothing is sent, and what was typed is still there.
  await expect(page.getByTestId('recover-owners')).toContainText('Monad will have this signer')
  await expect(page.getByTestId('recover-owners').getByRole('listitem')).toHaveCount(1)
  // Nothing on this device made that passkey, so it is an address.
  await expect(page.getByTestId('recover-owners').getByRole('listitem')).toHaveText(/^0x\w{40}$/)
  await expect(page.getByTestId('recover-owners')).toContainText('only this one signs there')
  // Whose: the whole address of what the file signs for.
  await expect(page.getByTestId('recover-owners-safe')).toHaveText(/^Your account on Monad 0x[0-9a-fA-F]{40}$/)
  await expect(page.getByTestId('recover-owners-go')).toHaveText('Recover Monad')
  await expect(page.getByTestId('recover-back')).toHaveCount(0)
  await page.getByTestId('recover-owners-stop').click()
  await expect(page.getByTestId('recover-error')).toContainText('Nothing was sent.')
  await page.getByTestId('recover-use-file').click()
  await page.getByTestId('recover-owners-go').click()
  // The whole recovery, not the one network: the way in stays.
  await expect(page.getByTestId('recover-one')).toHaveCount(0)
  await expect(page.locator('[data-testid^="recover-net-"]')).toHaveCount(3)
  await expect(page.getByTestId('recover-signin')).toBeVisible()
  await expect(sheet(page)).toContainText('The other networks are finishing.')
})

test('of the signers that one network will have, the passkey that this device made is told by its name', async ({ page }) => {
  await page.goto('/?fresh&signin=true&recover=split&two')
  await page.evaluate(([account, passkey]) => localStorage.setItem('mamoru.recovery', JSON.stringify({ account, attempt: 'fixture', passkey })), [ACCOUNT, FIXTURE_PASSKEY] as const)
  await page.reload()
  await page.getByRole('button', { name: 'See your recovery' }).click()
  await page.getByTestId('recover-one').click()
  await page.getByTestId('recover-file').setInputFiles(FILE)
  await page.getByTestId('recover-password').fill('the right one')
  await page.getByTestId('recover-use-file').click()
  await expect(page.getByTestId('recover-owners')).toContainText('2 of them sign together.')
  await expect(page.getByTestId('recover-owners').getByRole('listitem')).toHaveText([/^Your new passkey 0x\w{40}$/, /^0x\w{40}$/])
})

test('one that Mamoru does not finish, since the account has other signers now, says so and what to do', async ({ page }) => {
  await page.goto('/?fresh&signin=true&recover=held')
  await page.evaluate((account) => localStorage.setItem('mamoru.recovery', JSON.stringify({ account, attempt: 'fixture' })), ACCOUNT)
  await page.reload()
  await page.getByRole('button', { name: 'See your recovery' }).click()
  const monad = page.getByTestId('recover-net-143')
  await expect(monad).toContainText('On hold')
  await expect(monad).toContainText('A signer that Monad has now can cancel it.')
  await expect(monad).toContainText('If no signer is left there, contact support.')
  await expect(sheet(page)).toContainText('The rest still needs you.')
  await expect(sheet(page).getByRole('link', { name: 'Contact support' })).toBeVisible()
  // No date: nothing comes by itself.
  await expect(monad).not.toContainText('Ready')
  await expect(page.getByTestId('recover-net-1')).not.toContainText('On hold')
})

test('a recovery that ended in other hands can be forgotten on this device', async ({ page }) => {
  await page.goto('/?fresh&signin=true&recover=taken')
  await page.evaluate((account) => localStorage.setItem('mamoru.recovery', JSON.stringify({ account, attempt: 'fixture' })), ACCOUNT)
  await page.reload()
  await page.getByRole('button', { name: 'See your recovery' }).click()
  await page.getByTestId('recover-forget').click()
  await expect(sheet(page)).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Recover your account' })).toBeVisible()
})

test('not offered: only the recovery this device started, and with none there is nothing to open', async ({ page }) => {
  await page.goto('/?fresh&signin=true')
  await expect(page.getByTestId('signin')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Recover your account' })).toHaveCount(0)
  await page.evaluate((account) => localStorage.setItem('mamoru.recovery', JSON.stringify({ account, attempt: 'fixture' })), ACCOUNT)
  await page.reload()
  await page.getByRole('button', { name: 'See your recovery' }).click()
  await expect(sheet(page)).toHaveAttribute('data-screen', 'wait')
  await page.keyboard.press('Escape')
  await expect(sheet(page)).toHaveCount(0)
  // Another tab finished it: the tap opens nothing, and the link goes.
  await page.evaluate(() => localStorage.clear())
  await page.getByRole('button', { name: 'See your recovery' }).click()
  await expect(page.getByRole('button', { name: 'See your recovery' })).toHaveCount(0)
  await expect(sheet(page)).toHaveCount(0)
})

test('a network that stays behind is asked about; no sends nothing', async ({ page }) => {
  await open(page)
  await toPasskey(page, 'behind')
  await page.getByTestId('recover-create').click()
  await page.getByTestId('recover-start').click()
  await expect(page.getByTestId('recover-leave')).toContainText('Ethereum and Monad stay behind')
  // Both were set up, so money is spoken of whatever Mamoru read there.
  await expect(page.getByTestId('recover-leave')).toContainText('You may have money on Ethereum and Monad. This recovery does not reach it.')
  await expect(page.getByTestId('recover-leave').locator('h3')).toBeFocused()
  await page.getByTestId('recover-leave-stop').click()
  await expect(page.getByTestId('recover-error')).toHaveText('Nothing was sent.')
  await page.getByTestId('recover-start').click()
  await page.getByTestId('recover-leave-go').click()
  await expect(sheet(page)).toHaveAttribute('data-state', 'waiting', { timeout: 15_000 })
})

test('one that could not be checked is said to be so, and the person can go on without it', async ({ page }) => {
  await open(page)
  await toPasskey(page, 'unchecked')
  await page.getByTestId('recover-create').click()
  await page.getByTestId('recover-start').click()
  const asks = page.getByTestId('recover-leave')
  await expect(asks).toContainText('Monad stays behind')
  await expect(asks).toContainText('It could not be checked just now. If you go on, it stays behind.')
  await expect(asks).toContainText('You may have money on Monad. This recovery does not reach it.')
  await expect(asks).not.toContainText('not set up there')
  await page.getByTestId('recover-leave-go').click()
  await expect(sheet(page)).toHaveAttribute('data-state', 'waiting', { timeout: 15_000 })
})

test('a network says otherwise than Mamoru: nothing was sent, and support is a link', async ({ page }) => {
  await open(page)
  await toPasskey(page, 'differ')
  await page.getByTestId('recover-create').click()
  await expect(page.getByRole('link', { name: 'Contact support' })).toHaveCount(0)
  await page.getByTestId('recover-start').click()
  await expect(page.getByTestId('recover-error')).toContainText('Mamoru and a network do not say the same of your account, so nothing was sent.')
  await expect(sheet(page).getByRole('link', { name: 'Contact support' })).toHaveAttribute('href', '/help')
})

test('a passkey that signs already is kept: sign in with it, or make another one', async ({ page }) => {
  await open(page)
  await toPasskey(page, 'signer')
  await page.getByTestId('recover-create').click()
  await page.getByTestId('recover-start').click()
  await expect(page.getByTestId('recover-error')).toContainText('already signs for your account')
  await expect(sheet(page)).toContainText('Your new passkey is kept.')
  await page.getByTestId('recover-create-other').click()
  // Made, so the way on is to start with that one.
  await page.getByTestId('recover-start').click()
  await expect(page.getByTestId('recover-error')).toContainText('already signs for your account')
  await page.getByTestId('recover-signin').click()
  await expect(sheet(page)).toHaveCount(0)
})

test('a passkey that signs already, with a request that can still arrive: sign in with it, or try again; no other is made', async ({ page }) => {
  await open(page)
  await toPasskey(page, 'signer-out')
  await page.getByTestId('recover-create').click()
  await page.getByTestId('recover-start').click()
  await expect(page.getByTestId('recover-error')).toContainText('If you cannot, try again in a few minutes.')
  await expect(page.getByTestId('recover-create-other')).toHaveCount(0)
  await expect(page.getByTestId('recover-signin')).toBeVisible()
  await page.getByTestId('recover-start-again').click()
  await expect(page.getByTestId('recover-start-again')).toHaveCount(0)
  await expect(page.getByTestId('recover-start-again')).toBeVisible()
})

test('a passkey that cannot be used is let go, and the way on is a new one', async ({ page }) => {
  await open(page)
  await toPasskey(page, 'refused')
  await page.getByTestId('recover-create').click()
  await page.getByTestId('recover-start').click()
  await expect(page.getByTestId('recover-error')).toContainText('Create a new one.')
  await expect(page.getByTestId('recover-create')).toBeVisible()
  await expect(page.getByTestId('recover-signin')).toHaveCount(0)
})

test('another account starts clean, and the first one finds its passkey again', async ({ page }) => {
  await open(page)
  await toPasskey(page)
  await page.getByTestId('recover-create').click()
  await expect(page.getByTestId('recover-start')).toBeVisible()
  await page.getByTestId('recover-back').click()
  await page.getByTestId('recover-back').click()
  await page.getByTestId('recover-address').fill(`0x${'22'.repeat(20)}`)
  await page.getByTestId('recover-continue').click()
  await expect(page.getByTestId('recover-password')).toHaveValue('')
  await page.getByTestId('recover-use-file').click()
  await expect(page.getByTestId('recover-error')).toContainText('Choose your recovery file')
  await page.getByTestId('recover-back').click()
  await toPasskey(page)
  await expect(page.getByTestId('recover-start')).toBeVisible()
})

test('closed while it starts, or while it asks: the sheet closes, and what was started is found', async ({ page }) => {
  await open(page)
  await toPasskey(page)
  await page.getByTestId('recover-create').click()
  await page.getByTestId('recover-start').click()
  await page.keyboard.press('Escape')
  await expect(sheet(page)).toHaveCount(0)
  await expect.poll(() => page.evaluate(() => localStorage.getItem('mamoru.recovery'))).toContain('fixture')
  // The card behind the closed sheet knows.
  await expect(page.getByRole('button', { name: 'See your recovery' })).toBeVisible()
  await page.evaluate(() => localStorage.clear())
  await open(page)
  await toPasskey(page, 'behind')
  // The passkey made before is found: no second one.
  await page.getByTestId('recover-start').click()
  await expect(page.getByTestId('recover-leave')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(sheet(page)).toHaveCount(0)
  await page.waitForTimeout(500)
  expect(await page.evaluate(() => localStorage.getItem('mamoru.recovery'))).toBeNull()
})

for (const width of [320, 390])
  test(`every state fits ${width} px`, async ({ page }) => {
    // Twelve of them, two page loads each.
    test.setTimeout(300_000)
    await page.setViewportSize({ width, height: 700 })
    for (const state of ['staging', 'unsettled', 'waiting', 'day9', 'home_ready', 'split', 'bound', 'ended', 'taken', 'dropped', 'gone', 'unread']) {
      await page.goto('/?fresh&signin=true&recover=flow')
      await page.evaluate((account) => localStorage.setItem('mamoru.recovery', JSON.stringify({ account, attempt: 'fixture' })), ACCOUNT)
      await page.goto(`/?fresh&signin=true&recover=${state}`)
      await page.getByRole('button', { name: 'See your recovery' }).click()
      await expect(heading(page), state).not.toHaveText('Wait')
      expect(await sheet(page).evaluate((el) => [el, ...el.querySelectorAll('.ink-body, .rc-nets, .ink-foot')].filter((e) => e.scrollWidth > e.clientWidth + 1).map((e) => e.className)), state).toEqual([])
    }
  })
