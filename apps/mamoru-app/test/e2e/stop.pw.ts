import { expect, test, type Page } from '@playwright/test'

// otto/mamoru#693: from the button under the positions to the signature, and Start where a stopped account had it.
// Fixture dev server: `MAMORU_FIXTURE_SERVER=1 MAMORU_BASE_URL=http://localhost:<p> bun run e2e stop.pw`.
test.skip(process.env.MAMORU_FIXTURE_SERVER !== '1', 'needs the fixture dev server (see the comment at the top)')

const dialog = (page: Page) => page.locator('dialog.xfer[open]')
const button = (page: Page, name: string) => page.locator('#main, main').first().getByRole('button', { name, exact: true })
/** What the passkey was asked to sign, in order. */
const asked = (page: Page) => page.evaluate(() => (window as { __asked?: string[] }).__asked ?? [])

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('mamoru.owner.credentialId.acct_fixture_01', 'Zml4dHVyZQ')
    const asked: string[] = []
    Object.assign(window, { __asked: asked })
    navigator.credentials.get = async (o) => {
      asked.push([...new Uint8Array(o!.publicKey!.challenge as ArrayBuffer)].map((b) => b.toString(16).padStart(2, '0')).join(''))
      return { id: 'Zml4dHVyZQ', response: { authenticatorData: new ArrayBuffer(37), clientDataJSON: new ArrayBuffer(8), signature: new ArrayBuffer(70) } } as unknown as Credential
    }
  })
})

test('Stop: one button under the positions, its dialog, one signature; gone while the Stop is on its way, then Start', async ({ page }, info) => {
  await page.goto('/positions?dashboard=v7&history=v2')
  const stop = button(page, 'Stop allocation')
  await expect(stop).toHaveCount(1)
  const box = (await stop.boundingBox())!
  const last = (await page.getByTestId('position').last().boundingBox())!
  expect(box.y).toBeGreaterThan(last.y + last.height)
  if (info.project.name === 'mobile') expect(box.height).toBeGreaterThanOrEqual(40)
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0)

  await stop.click()
  await expect(dialog(page)).toContainText('Mamoru closes every position and swaps back to USDC.')
  await dialog(page).getByRole('button', { name: 'Stop allocation' }).click()
  await expect(dialog(page).getByTestId('sign-scope')).toContainText("This signature ends Mamoru's permission to act")
  expect(await asked(page)).toEqual([])
  await dialog(page).getByRole('button', { name: /passkey/i }).click()
  await expect(dialog(page)).toContainText('Stopping.')
  expect(await asked(page)).toEqual(['1'.padStart(64, 'a')])
  await dialog(page).getByRole('button', { name: 'Done' }).click()
  await expect(stop).toHaveCount(0)
  await expect(button(page, 'Start allocation')).toHaveCount(1, { timeout: 30_000 })
  await expect(stop).toHaveCount(0)
})

test('a stopped account: Start under the positions opens its dialog, and the band keeps its own button', async ({ page }) => {
  await page.goto('/positions?stopped&band')
  await expect(page.getByTestId('stopped')).toBeVisible()
  const start = button(page, 'Start allocation')
  await expect(start).toHaveCount(1)
  await expect(button(page, 'Stop allocation')).toHaveCount(0)
  await start.click()
  await expect(dialog(page)).toContainText('Start allocation')
  expect(await asked(page)).toEqual([])
})
