import { expect, test, type Page } from '@playwright/test'

// otto/mamoru#680: an approval whose answer is lost. Runs against the fixture dev server (never a real account, nothing is
// sent): `VITE_FIXTURES=1 VITE_FIXTURE_GATE=live vite --port <p>`, then
// `MAMORU_FIXTURE_LIVE=1 MAMORU_BASE_URL=http://localhost:<p> bun run e2e lost-answer`.
test.skip(process.env.MAMORU_FIXTURE_LIVE !== '1', 'needs the fixture dev server (see the comment at the top)')

const TO = `0x${'5a7e'.repeat(10)}`

async function passkey(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as { __prompts: number }
    w.__prompts = 0
    const buf = (...b: number[]) => new Uint8Array(b).buffer
    Object.defineProperty(navigator, 'credentials', {
      configurable: true,
      value: { get: () => (w.__prompts++, Promise.resolve({ id: 'Zml4dHVyZQ', rawId: buf(1), response: { authenticatorData: buf(1), clientDataJSON: buf(2), signature: buf(3) } })) },
    })
  })
}
async function withdraw(page: Page, query: string) {
  await passkey(page)
  await fill(page, query)
}
async function fill(page: Page, query: string) {
  await page.clock.install()
  await page.goto(query)
  await button(page).click()
  await page.getByPlaceholder('0.00').fill('10')
  await page.getByPlaceholder('0x… or name.eth').fill(TO)
  // The address is read a moment after it is typed.
  await expect(async () => {
    if (!(await page.getByTestId('review').isVisible())) await page.locator('form button[type=submit]').click({ timeout: 1_000 })
    await expect(page.getByTestId('review')).toBeVisible({ timeout: 2_000 })
  }).toPass()
  await page.getByTestId('review').getByRole('button', { name: 'Withdraw with passkey' }).click()
}
async function lose(page: Page, query: string) {
  await withdraw(page, query)
  await expect(page.getByTestId('checking')).toContainText('Mamoru is checking your withdrawal.')
  await expect(page.getByTestId('checking')).toContainText('10.00 USDC')
}
const close = (page: Page) => page.getByTestId('checking').getByRole('button', { name: 'Close' }).click()
const button = (page: Page) => page.getByRole('button', { name: 'Withdraw', exact: true }).locator('visible=true').first()
const prompts = (page: Page) => page.evaluate(() => (window as unknown as { __prompts: number }).__prompts)
/** What came of looking for it is the one notice; that it is looked for is the line under the title (otto/mamoru#682). */
const note = (page: Page) => page.getByTestId('lost-note')
const line = (page: Page) => page.getByTestId('tab-doing')
const LOOKS = 'Mamoru is checking your withdrawal.'

test('it was taken: Withdraw waits, one line says so, and the history ends it', async ({ page }) => {
  await lose(page, '/?dashboard=v7&lost=landed')
  // Said in the dialog, and only there while it is open.
  await expect(line(page)).toHaveText('')
  await page.getByTestId('checking').getByRole('button', { name: 'Close' }).click()
  await expect(line(page)).toHaveText(LOOKS)
  await expect(button(page)).toBeDisabled()
  await expect(page.locator('body')).not.toContainText(/nothing was sent|try again/i)
  await page.clock.fastForward(12_000)
  await expect(line(page)).toHaveText('')
  await expect(note(page)).toHaveCount(0)
  expect(await prompts(page)).toBe(1)
})

test('closed while it is being sent: Withdraw waits for it, and nothing can be sent twice', async ({ page }) => {
  await withdraw(page, '/?dashboard=v7&lost=landed&slowly')
  await expect.poll(() => prompts(page)).toBe(1)
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('review')).toHaveCount(0)
  await expect(button(page)).toBeDisabled()
  await expect(note(page)).toHaveCount(0)
  await page.clock.fastForward(30_000)
  await expect(button(page)).toBeDisabled()
  // It was taken long before its answer is known to be lost: from then on it is asked about.
  await page.clock.fastForward(40_000)
  await page.clock.fastForward(5_000)
  await expect(button(page)).toBeEnabled()
  await expect(note(page)).toHaveCount(0)
  expect(await prompts(page)).toBe(1)
})

test('locked and opened again: it is still looked for, and how much it was is gone', async ({ page }) => {
  await lose(page, '/?dashboard=v7&settings&lost=never')
  await close(page)
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('button', { name: 'Lock', exact: true }).click()
  await expect(note(page)).toHaveCount(0)
  await page.getByRole('button', { name: /unlock/i }).click()
  await expect(line(page)).toHaveText(LOOKS)
  await expect(button(page)).toBeDisabled()
  await page.clock.fastForward(12_000)
  await expect(note(page)).toContainText('Your withdrawal was not sent.')
  await expect(button(page)).toBeEnabled()
})

test('one notice at a time: what is looked for holds none back, and the one that says that it was not sent does', async ({ page }) => {
  const band = page.getByTestId('security-note')
  await withdraw(page, '/?strategies=vault&security=l0&lost=never')
  await expect(page.getByTestId('checking')).toBeVisible()
  await expect(band).toHaveCount(1)
  await close(page)
  await expect(line(page)).toHaveText(LOOKS)
  await expect(band).toHaveCount(1)
  await page.clock.fastForward(12_000)
  await expect(note(page)).toContainText('Your withdrawal of 10.00 USDC was not sent.')
  await expect(line(page)).toHaveText('')
  await expect(band).toHaveCount(0)
  await note(page).getByRole('button', { name: 'Close' }).click()
  await expect(band).toBeVisible()
})

test('it never arrived: said once it is known, and only then can it be approved again', async ({ page }) => {
  await lose(page, '/?dashboard=v7&lost=never')
  await page.getByTestId('checking').getByRole('button', { name: 'Close' }).click()
  await expect(line(page)).toHaveText(LOOKS)
  await expect(button(page)).toBeDisabled()
  await page.clock.fastForward(12_000)
  await expect(note(page)).toContainText('Your withdrawal of 10.00 USDC was not sent.')
  await expect(button(page)).toBeEnabled()
  await note(page).getByRole('button', { name: 'Approve again' }).click()
  await expect(note(page)).toHaveCount(0)
  await expect(page.getByPlaceholder('0.00')).toBeVisible()
  expect(await prompts(page)).toBe(1)
})

test('nobody can say: it says what to do, offers nothing, and holds nothing up', async ({ page }) => {
  await lose(page, '/?dashboard=v7&lost=unchecked')
  await close(page)
  await page.clock.fastForward(60_000)
  await expect(line(page)).toHaveText(LOOKS)
  await expect(button(page)).toBeDisabled()
  // For as long as nobody answers.
  await page.clock.fastForward(61_000)
  await expect(line(page)).toHaveText('Still checking your withdrawal.')
  await expect(note(page)).toHaveCount(0)
  await page.clock.fastForward(64_000)
  await expect(note(page)).toContainText('Mamoru could not check your withdrawal. Look at History before you approve it again.')
  await expect(page.locator('body')).not.toContainText(/not sent/i)
  await expect(note(page).getByRole('button')).toHaveText(['Close'])
  await expect(button(page)).toBeEnabled()
})

/** The one before it could not be checked, and a moment later somebody can say what came of it. */
async function another(page: Page, then: string) {
  await lose(page, `/?dashboard=v7&lost=unchecked${then}`)
  await close(page)
  await page.clock.fastForward(60_000)
  await page.clock.fastForward(125_000)
  await expect(note(page)).toContainText('Mamoru could not check your withdrawal.')
  await page.clock.fastForward(18_000)
  await button(page).click()
  await page.getByPlaceholder('0.00').fill('10')
  await page.getByPlaceholder('0x… or name.eth').fill(TO)
}
const submit = (page: Page) => page.locator('form button[type=submit]')
for (const [then, says] of [['sent', 'Your earlier withdrawal of 10.00 USDC was sent.'], ['failed', 'Withdrawal needs another approval'], ['in-hand', 'Mamoru is checking your withdrawal.']] as const)
  test(`nobody could say, and now they can (${then}): another one is told it, and is not prepared`, async ({ page }) => {
    await another(page, `&then=${then}`)
    const told = page.getByRole('dialog').getByText(says)
    await expect(async () => {
      if (!(await told.isVisible())) await submit(page).click({ timeout: 1_000 })
      await expect(told).toBeVisible({ timeout: 2_000 })
    }).toPass()
    await expect(page.getByTestId('review')).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect(button(page)).toBeEnabled({ enabled: then !== 'in-hand' })
    await expect(note(page)).toHaveCount(0)
    await expect(line(page)).toHaveText(then === 'in-hand' ? 'Still checking your withdrawal.' : '')
    await expect(page.locator('body')).not.toContainText(/could not check/)
    expect(await prompts(page)).toBe(1)
  })

for (const then of ['', '&then=never'])
  test(`${then ? 'it never was sent' : 'still nobody can say'}: another one is prepared, and approved`, async ({ page }) => {
    await another(page, then)
    await expect(async () => {
      if (!(await page.getByTestId('review').isVisible())) await submit(page).click({ timeout: 1_000 })
      await expect(page.getByTestId('review')).toBeVisible({ timeout: 2_000 })
    }).toPass()
    await page.getByTestId('review').getByRole('button', { name: 'Withdraw with passkey' }).click()
    await expect.poll(() => prompts(page)).toBe(2)
  })

test('approved in two tabs: the second closes its prompt, sends nothing, and says where it is', async ({ page, context }) => {
  // The first one stays at its passkey.
  await passkey(page)
  await page.addInitScript(() => Object.defineProperty(navigator, 'credentials', { configurable: true, value: { get: () => new Promise(() => undefined) } }))
  await fill(page, '/?dashboard=v7')
  const second = await context.newPage()
  await passkey(second)
  await fill(second, '/?dashboard=v7')
  const dialog = second.getByRole('dialog')
  await expect(dialog).toContainText('Finish it in the other tab.')
  await expect(dialog).not.toContainText('on its way')
  // That tab is closed: nothing had left it, and this one goes on at the next tap.
  await page.close()
  await dialog.getByRole('button', { name: 'Withdraw with passkey' }).click()
  await expect(dialog).toContainText('10.00 USDC on its way.')
  expect(await prompts(second)).toBe(2)
})

test('the dialog is closed over the passkey: nothing is sent, and it can be approved again at once', async ({ page }) => {
  await passkey(page)
  // One that answers all the same, after it was closed.
  await page.addInitScript(() => {
    const w = window as unknown as { __closed: boolean }
    const now = navigator.credentials.get.bind(navigator.credentials)
    Object.defineProperty(navigator, 'credentials', { configurable: true, value: { get: (o: CredentialRequestOptions) => new Promise((yes) => o.signal!.addEventListener('abort', () => ((w.__closed = true), yes(now(o))))) } })
  })
  await fill(page, '/?dashboard=v7')
  await expect.poll(() => page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('mamoru:lost:')).length)).toBe(1)
  await page.keyboard.press('Escape')
  await expect.poll(() => page.evaluate(() => (window as unknown as { __closed?: boolean }).__closed)).toBe(true)
  await page.clock.fastForward(8_000)
  await expect(button(page)).toBeEnabled()
  await expect(note(page)).toHaveCount(0)
  await expect(page.locator('body')).not.toContainText(/10\.00 USDC/)
  expect(await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('mamoru:lost:')).length)).toBe(0)
})

test('refused: its own words are what is said, in the dialog and nowhere else', async ({ page }) => {
  await withdraw(page, '/?dashboard=v7&sent=refused')
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText('You can withdraw less than that right now.')
  await expect(dialog).not.toContainText(/checking|not sent/i)
  // It is corrected where it was written.
  await expect(page.getByPlaceholder('0.00')).toHaveValue('10')
  await expect(note(page)).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(button(page)).toBeEnabled()
  await expect(note(page)).toHaveCount(0)
})

test('refused once its dialog was closed: Home says that it was not sent, and why', async ({ page }) => {
  await withdraw(page, '/?dashboard=v7&sent=refused&slowsend=20000')
  await expect.poll(() => prompts(page)).toBe(1)
  await page.keyboard.press('Escape')
  await expect(button(page)).toBeDisabled()
  await page.clock.fastForward(20_000)
  await expect(note(page)).toContainText('Your withdrawal of 10.00 USDC was not sent. You can withdraw less than that right now.')
  await expect(button(page)).toBeEnabled()
})

test('the dialog left open says what came of it', async ({ page }) => {
  await lose(page, '/?dashboard=v7&lost=never')
  await page.clock.fastForward(12_000)
  await expect(page.getByRole('dialog')).toContainText('Your withdrawal of 10.00 USDC was not sent.')
  await expect(page.getByPlaceholder('0.00')).toHaveValue('10')
  await expect(note(page)).toHaveCount(0)
})

test('loaded again: the line and the button are as they were, and it ends by itself', async ({ page }) => {
  await lose(page, '/?dashboard=v7&lost=landed')
  await page.reload()
  await expect(line(page)).toHaveText(LOOKS)
  await expect(button(page)).toBeDisabled()
  await page.clock.fastForward(12_000)
  await expect(line(page)).toHaveText('')
  await expect(note(page)).toHaveCount(0)
  await expect(button(page)).toBeEnabled()
})

test('another tab has the same line and waits, and it ends in both', async ({ page, context }) => {
  await lose(page, '/?dashboard=v7&lost=landed')
  await close(page)
  const second = await context.newPage()
  await second.goto('/?dashboard=v7&lost=landed')
  await expect(line(second)).toHaveText(LOOKS)
  await expect(button(second)).toBeDisabled()
  await page.clock.fastForward(12_000)
  for (const p of [page, second]) {
    await expect(line(p)).toHaveText('')
    await expect(note(p)).toHaveCount(0)
  }
  await expect(button(second)).toBeEnabled()
})

test('it was taken and did not go through: one line says so, and it can be approved again', async ({ page }) => {
  await lose(page, '/?dashboard=v7&lost=failed')
  await close(page)
  await page.clock.fastForward(12_000)
  await expect(note(page)).toHaveCount(0)
  await expect(page.getByTestId('retry-note')).toHaveCount(1)
  await expect(page.getByTestId('retry-note')).toContainText('Your withdrawal of 10.00 USDC did not go through. The money stayed in your account.')
  await expect(button(page)).toBeEnabled()
})

test('the same with the dialog open, or answered at once: it is not said to be done', async ({ page }) => {
  await lose(page, '/?dashboard=v7&lost=failed')
  await page.clock.fastForward(12_000)
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText('Your withdrawal of 10.00 USDC did not go through.')
  await expect(dialog).not.toContainText(/withdrew|on its way|sent/i)
  await expect(page.getByPlaceholder('0.00')).toHaveValue('10')
  // Said once: by the dialog, and by Home once it is closed.
  await expect(page.getByTestId('retry-note')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('retry-note')).toHaveCount(1)
  await withdraw(page, '/?dashboard=v7&sent=failed')
  await expect(dialog).toContainText('Your withdrawal of 10.00 USDC did not go through.')
  await expect(dialog).not.toContainText(/withdrew|on its way|sent/i)
})

test('a renewal that did not go through: its screen is closed by then, and Home says it once', async ({ page }) => {
  await passkey(page)
  await page.goto('/?security=l2&renewdue&sent=failed')
  // It opens by itself when it is due.
  const dialog = page.getByTestId('renew-dialog')
  await dialog.locator('button.cta').click()
  await expect(dialog.locator('button.cta')).toHaveText('Approve with passkey')
  await dialog.locator('button.cta').click()
  await expect(dialog).toHaveCount(0)
  await expect(page.getByTestId('retry-note')).toHaveCount(1)
  await expect(page.getByTestId('retry-note')).toContainText('Renewal needs another approval')
})

test('the line that says it was not sent can be closed, and stays closed', async ({ page }) => {
  await lose(page, '/?dashboard=v7&lost=never')
  await close(page)
  await page.clock.fastForward(12_000)
  await expect(note(page)).toContainText('Your withdrawal of 10.00 USDC was not sent.')
  await note(page).getByRole('button', { name: 'Close' }).click()
  await expect(note(page)).toHaveCount(0)
  await page.reload()
  await expect(button(page)).toBeEnabled()
  await expect(note(page)).toHaveCount(0)
})

test('leaving Monad: a step that is looked for waits in its screen, and Home does not offer it meanwhile', async ({ page }) => {
  await passkey(page)
  await page.clock.install()
  await page.goto('/?leavemonad&lost=never')
  await page.getByTestId('leave-monad').getByRole('button').click()
  const step = page.getByTestId('leave-approve-return-home')
  await expect(step).toBeEnabled()
  await step.click()
  await expect(step).toHaveText('Checking')
  await expect(step).toBeDisabled()
  await expect(note(page)).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(line(page)).toHaveText('Mamoru is checking your move from Monad.')
  await expect(page.getByTestId('leave-monad')).toHaveCount(0)
  await page.reload()
  await expect(line(page)).toHaveText('Mamoru is checking your move from Monad.')
  await expect(page.getByTestId('leave-monad')).toHaveCount(0)
  // It is asked about in the account on Monad, which is where it was sent.
  await page.goto('/?leavemonad&lost=landed')
  await expect(line(page)).toHaveText('Mamoru is checking your move from Monad.')
  await page.clock.fastForward(12_000)
  await expect(line(page)).toHaveText('')
  await expect(note(page)).toHaveCount(0)
})

test('the move from Ethereum: its button waits, also after the page is loaded again, and Home says it meanwhile', async ({ page }) => {
  await passkey(page)
  await page.clock.install()
  const AT = (more: string) => `/positions?wrongchain&braismoney=v23&security=l2&${more}`
  await page.goto(AT('lost=never'))
  const move = page.getByTestId('bridge-out')
  const asks = page.getByTestId('elsewhere')
  // One tap prepares it, as when its steps were on the page.
  await asks.getByRole('button', { name: 'Move to Base' }).click()
  await move.getByRole('button', { name: 'Approve' }).click()
  await expect(move.getByRole('button')).toHaveText('Checking')
  await page.reload()
  const row = page.getByTestId('elsewhere-row')
  await expect(row).toContainText('Checking your move from Ethereum')
  await expect(asks).toHaveCount(0)
  await row.getByRole('button').click()
  await expect(move.getByRole('button')).toHaveText('Checking')
  await expect(move.getByRole('button')).toBeDisabled()
  // The page before this one may have had its answer at the last moment.
  await page.clock.fastForward(12_000)
  await expect(move).toContainText('Your move from Ethereum was not sent.')
  await expect(move.getByRole('button')).toBeEnabled()
  // Said in its sheet while that is open, and by the notice once it is closed, which opens it at the same step.
  await expect(note(page)).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(note(page)).toContainText('Your move from Ethereum was not sent.')
  await expect(asks).toHaveCount(0)
  await note(page).getByRole('button', { name: 'Approve again' }).click()
  await expect(move.getByRole('button', { name: 'Approve' })).toBeEnabled()
  await expect(move).not.toContainText('not sent')
  await expect(note(page)).toHaveCount(0)
  // Refused: why, once.
  await page.goto(AT('sent=refused'))
  await asks.getByRole('button', { name: 'Move to Base' }).click()
  await move.getByRole('button', { name: 'Approve' }).click()
  await expect(move).toContainText('You can withdraw less than that right now.')
  await expect(move).not.toContainText('not sent')
})
