import { expect, test, type Page } from '@playwright/test'
import { planGuardian, type GuardianRead } from '@mamoru/account/guardian'
import { baseRegistry } from '@mamoru/registry'
import { getAddress, type Address } from 'viem'
import { FIXTURE_ADDRESS } from '../../src/web/fixtures/empty-account.ts'

// otto/mamoru#615, owner's rule of 29 Dec 2026: the recovery file is approved before it is downloaded, and it is only added once
// the owner opened the downloaded one. The Worker's answers are made here with the real transaction for the file just made.
test.skip(process.env.MAMORU_FIXTURE_SERVER !== '1', 'needs the fixture dev server (see responsive.pw.ts)')
test.use({ actionTimeout: 15_000 })
test.setTimeout(120_000)

const SAFE = getAddress(FIXTURE_ADDRESS.toLowerCase())
const SIGNER = getAddress('0x94a4f6affbd8975951142c3999aeab7ecee555c2')
const MODULE = baseRegistry.recoveryModules.find((m) => m.setUp)!
const zero = '0x0000000000000000000000000000000000000000' as const
const PASSWORD = 'blue-river-candle-42-agent'

function prepared(file: Address, prepareId: string, livesMs: number) {
  const read: GuardianRead = { kind: 'safe', owners: [SIGNER], threshold: 1n, nonce: 7n, guard: zero, modules: [], moduleEnabled: false, module: MODULE.address, recoveryModulesOn: [], guardians: [], guardianThreshold: 0n, moreModules: false, recoveryNonce: 0n, request: null, requests: [] }
  const [step] = planGuardian([{ chainId: 8453, safe: SAFE, role: 'home' }], [read], file, baseRegistry)
  if (step?.kind !== 'setup') throw new Error(`no setup: ${JSON.stringify(step, (_k, v: unknown) => (typeof v === 'bigint' ? String(v) : v))}`)
  const { tx, change } = step
  return { prepareId, action: 'setup', safe: SAFE, chainId: 8453, safeTxHash: step.safeTxHash, tx: { to: tx.to, value: '0', data: tx.data, operation: tx.operation, nonce: String(tx.nonce) }, guardian: file, guardians: change.add, enables: change.enable, module: change.module, waitSeconds: MODULE.waitSeconds, expiresAt: new Date(Date.now() + livesMs).toISOString() }
}

/** `log`: what reached the Worker and the passkey, in order. `refuse`: the code the first send is answered with. `lost`: the send lands and its answer does not arrive. */
async function open(page: Page, { refuse, times = 1, lost = false, firstLives = 30 * 60_000, lives = 30 * 60_000 }: { refuse?: string; times?: number; lost?: boolean; firstLives?: number; lives?: number } = {}) {
  const log: string[] = []
  await page.exposeFunction('noteAsked', () => void log.push('passkey'))
  await page.addInitScript(() => {
    localStorage.setItem('mamoru.owner.credentialId.acct_fixture_01', 'Zml4dHVyZQ')
    // The phone's share sheet is not there in a headless browser: the plain download.
    Object.defineProperty(navigator, 'share', { value: undefined })
    Object.defineProperty(navigator, 'canShare', { value: undefined })
    navigator.credentials.get = async () => {
      await (window as unknown as { noteAsked: () => Promise<void> }).noteAsked()
      return { id: 'Zml4dHVyZQ', response: { authenticatorData: new ArrayBuffer(37), clientDataJSON: new ArrayBuffer(8), signature: new ArrayBuffer(70) } } as unknown as Credential
    }
  })
  await page.route('**/api/accounts/*/guardian/challenge', (r) => r.fulfill({ json: { nonce: 'nonce-0123456789', issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 300_000).toISOString(), guardian: r.request().postDataJSON().address, message: '' } }))
  let n = 0
  let made: Address | undefined
  await page.route('**/api/accounts/*/guardian/prepare', async (r) => {
    const { proof } = r.request().postDataJSON() as { proof: { address: Address } }
    log.push('prepare')
    made = getAddress(proof.address)
    await r.fulfill({ json: prepared(getAddress(proof.address), `p${++n}`, n === 1 ? firstLives : lives) })
  })
  await page.route('**/api/accounts/*/guardian', async (r) => {
    if (r.request().method() === 'GET') {
      if (!lost || !log.some((l) => l.startsWith('send'))) return void (await r.fallback())
      return void (await r.fulfill({ json: { state: 'deployed', chainId: 8453, safe: SAFE.toLowerCase(), moduleEnabled: true, module: MODULE.address, guardians: [made] } }))
    }
    log.push(`send ${(r.request().postDataJSON() as { prepareId: string }).prepareId}`)
    if (refuse && log.filter((l) => l.startsWith('send')).length <= times) return void (await r.fulfill({ status: 410, json: { error: 'that approval expired, tap again', code: refuse } }))
    if (lost) return void (await r.abort())
    await r.fulfill({ json: { state: 'done', status: {} } })
  })
  await page.goto('/?settings&security=l1&offer')
  await page.getByTestId('settings-button').click()
  await page.getByTestId('settings-security').click()
  await page.getByTestId('ink-step-recovery-file').getByRole('button').click()
  await page.getByTestId('security-set-up-file').click()
  await page.getByTestId('file-password').fill(PASSWORD)
  await page.getByTestId('file-password-again').fill(PASSWORD)
  await page.getByTestId('file-create').click()
  return log
}

async function saveAndPick(page: Page) {
  await expect(page.getByTestId('file-not-yet')).toBeVisible()
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByTestId('file-download').click()])
  const path = await download.path()
  await page.getByTestId('file-saved').click()
  await page.getByTestId('file-pick').setInputFiles({ name: download.suggestedFilename(), mimeType: 'application/json', buffer: await (await import('node:fs/promises')).readFile(path) })
}

test('the passkey approves first, and the file is added only after the downloaded one was opened', async ({ page }) => {
  const log = await open(page)
  // Nothing to download before the approval.
  await expect(page.getByTestId('second-way-approve-button')).toBeVisible()
  await expect(page.getByTestId('file-download')).toHaveCount(0)
  await expect(page.getByTestId('second-way-approve')).toContainText(`${MODULE.waitSeconds / 86_400} days`)
  await page.getByTestId('second-way-approve-button').click()
  await saveAndPick(page)
  await page.getByTestId('file-check-password').fill('not-the-password-1234')
  await page.getByTestId('file-check').click()
  await expect(page.getByTestId('second-way-error')).toContainText('The password does not open this file')
  expect(log).toEqual(['prepare', 'passkey'])
  await page.getByTestId('file-check-password').fill(PASSWORD)
  await page.getByTestId('file-check').click()
  await expect(page.getByTestId('security-item-recovery-file')).toContainText('Recovery file added.')
  expect(log).toEqual(['prepare', 'passkey', 'send p1'])
})

test('an approval that ran out is asked again for the same file, without a new one', async ({ page }) => {
  const log = await open(page, { refuse: 'PREPARE_EXPIRED' })
  await page.getByTestId('second-way-approve-button').click()
  await saveAndPick(page)
  await page.getByTestId('file-check-password').fill(PASSWORD)
  await page.getByTestId('file-check').click()
  await expect(page.getByTestId('second-way-error')).toContainText('needs a new approval')
  await page.getByTestId('second-way-approve-button').click()
  await expect(page.getByTestId('security-item-recovery-file')).toContainText('Recovery file added.')
  expect(log).toEqual(['prepare', 'passkey', 'send p1', 'prepare', 'passkey', 'send p2'])
})

test('a send that landed and whose answer was lost is told as added', async ({ page }) => {
  const log = await open(page, { lost: true })
  await page.getByTestId('second-way-approve-button').click()
  await saveAndPick(page)
  await page.getByTestId('file-check-password').fill(PASSWORD)
  await page.getByTestId('file-check').click()
  await expect(page.getByTestId('security-item-recovery-file')).toContainText('Recovery file added.')
  expect(log).toEqual(['prepare', 'passkey', 'send p1'])
})

test('an approval that ran out before the tap is prepared again for the same file, and says to tap once more', async ({ page }) => {
  const log = await open(page, { firstLives: 1_000 })
  await page.getByTestId('second-way-approve-button').click()
  await expect(page.getByTestId('second-way-error')).toContainText('Approve once more')
  expect(log).toEqual(['prepare', 'prepare'])
  await page.getByTestId('second-way-approve-button').click()
  await expect(page.getByTestId('file-not-yet')).toBeVisible()
  expect(log).toEqual(['prepare', 'prepare', 'passkey'])
})

test('an approval that ran out while the file was saved is not sent: the file takes a new one', async ({ page }) => {
  await page.clock.install()
  const log = await open(page, { firstLives: 60_000 })
  await page.getByTestId('second-way-approve-button').click()
  await saveAndPick(page)
  await page.clock.fastForward(120_000)
  await page.getByTestId('file-check-password').fill(PASSWORD)
  await page.getByTestId('file-check').click()
  await page.getByTestId('second-way-approve-button').click()
  await expect(page.getByTestId('security-item-recovery-file')).toContainText('Recovery file added.')
  expect(log).toEqual(['prepare', 'passkey', 'prepare', 'passkey', 'send p2'])
})

test('two approvals refused: the screen says to type the password again, and the third one adds it', async ({ page }) => {
  const log = await open(page, { refuse: 'PREPARE_NOT_FOUND', times: 2 })
  await page.getByTestId('second-way-approve-button').click()
  await saveAndPick(page)
  await page.getByTestId('file-check-password').fill(PASSWORD)
  await page.getByTestId('file-check').click()
  await page.getByTestId('second-way-approve-button').click()
  await expect(page.getByTestId('second-way-error')).toContainText('Type the password again')
  await expect(page.getByTestId('second-way-approve-button')).toHaveCount(0)
  await page.getByTestId('file-check-password').fill(PASSWORD)
  await page.getByTestId('file-check').click()
  await page.getByTestId('second-way-approve-button').click()
  await expect(page.getByTestId('security-item-recovery-file')).toContainText('Recovery file added.')
  expect(log).toEqual(['prepare', 'passkey', 'send p1', 'prepare', 'passkey', 'send p2', 'prepare', 'passkey', 'send p3'])
})

test('with this device\'s clock ahead, an approval is prepared again once and the next tap goes through', async ({ page }) => {
  const log = await open(page, { firstLives: 1_000, lives: 1_000 })
  await page.getByTestId('second-way-approve-button').click()
  await expect(page.getByTestId('second-way-error')).toContainText('Approve once more')
  await page.getByTestId('second-way-approve-button').click()
  await expect.poll(() => log).toEqual(['prepare', 'prepare', 'passkey'])
})
