import { expect, test, type Page } from '@playwright/test'
import { planGuardian, type GuardianRead } from '@mamoru/account/guardian'
import { baseRegistry } from '@mamoru/registry'
import { getAddress } from 'viem'
import { FIXTURE_ADDRESS } from '../../src/web/fixtures/empty-account.ts'

// otto/mamoru#615: Mamoru's Safe as a guardian, asked for in one tap in the Security panel. The Worker's answers are made here
// with the real transaction, so the browser's own check of what the passkey approves runs.
test.skip(process.env.MAMORU_FIXTURE_SERVER !== '1', 'needs the fixture dev server (see responsive.pw.ts)')
test.use({ actionTimeout: 15_000 })

const SAFE = getAddress(FIXTURE_ADDRESS.toLowerCase())
const TEAM = getAddress('0x15d34aaf54267db7d7c367839aaf71a00a2c6a65')
const FILE = getAddress('0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc')
const SIGNER = getAddress('0x94a4f6affbd8975951142c3999aeab7ecee555c2')
const MODULE = baseRegistry.recoveryModules.find((m) => m.setUp)!
const zero = '0x0000000000000000000000000000000000000000' as const

/** What the operator answers to `{ team: true }` on an account that has its file; `adds` is what the transaction really adds. */
function prepared(adds = TEAM) {
  const read: GuardianRead = { kind: 'safe', owners: [SIGNER], threshold: 1n, nonce: 7n, guard: zero, modules: [MODULE.address], moduleEnabled: true, module: MODULE.address, recoveryModulesOn: [MODULE.address], guardians: [FILE], guardianThreshold: 1n, moreModules: false, recoveryNonce: 0n, request: null, requests: [] }
  const [step] = planGuardian([{ chainId: 8453, safe: SAFE, role: 'home' }], [read], adds, baseRegistry, { beside: [FILE] })
  if (step?.kind !== 'setup') throw new Error(`no setup: ${JSON.stringify(step, (_k, v: unknown) => (typeof v === 'bigint' ? String(v) : v))}`)
  const { tx, change } = step
  return { prepareId: 'p', action: 'setup', safe: SAFE, chainId: 8453, safeTxHash: step.safeTxHash, tx: { to: tx.to, value: '0', data: tx.data, operation: tx.operation, nonce: String(tx.nonce) }, guardian: TEAM, guardians: [TEAM], enables: change.enable, module: change.module, waitSeconds: MODULE.waitSeconds, expiresAt: new Date(Date.now() + 300_000).toISOString() }
}

async function open(page: Page, adds?: typeof TEAM) {
  const sent: unknown[] = []
  await page.addInitScript(() => {
    localStorage.setItem('mamoru.owner.credentialId.acct_fixture_01', 'Zml4dHVyZQ')
    navigator.credentials.get = async () => ({ id: 'Zml4dHVyZQ', response: { authenticatorData: new ArrayBuffer(37), clientDataJSON: new ArrayBuffer(8), signature: new ArrayBuffer(70) } }) as unknown as Credential
  })
  await page.route('**/api/accounts/*/guardian/prepare', async (r) => {
    expect(r.request().postDataJSON()).toEqual({ team: true })
    await r.fulfill({ json: prepared(adds) })
  })
  await page.route('**/api/accounts/*/guardian', async (r) => {
    // The browser reads the offer again before it asks for the transaction.
    if (r.request().method() === 'GET') return void (await r.fulfill({ json: { state: 'deployed', chainId: 8453, safe: SAFE.toLowerCase(), team: { offered: true, address: TEAM.toLowerCase(), on: false } } }))
    sent.push(r.request().postDataJSON())
    // On chain from here on: the next read of the account has the team.
    await page.evaluate(() => history.replaceState(null, '', location.href.replace('&team', '&team=on')))
    await r.fulfill({ json: { state: 'done', status: {} } })
  })
  await page.goto('/?strategies=vault&security=l2&offer&team')
  await page.getByTestId('security-review').click()
  await page.getByTestId('ink-step-recovery-file').getByRole('button').click()
  return sent
}

test('one tap, what it does, one approval, and it says it is on', async ({ page }) => {
  const sent = await open(page)
  const step = page.getByTestId('security-item-recovery-file')
  await expect(page.getByTestId('security-own-recovery')).toContainText('Added')
  await step.getByRole('button', { name: 'Add Mamoru Team' }).click()
  await expect(step).toContainText('Approve letting Mamoru Team (0x15d3')
  await expect(step).toContainText(`Every recovery waits ${MODULE.waitSeconds / 86_400} days, and any passkey or signer can cancel it.`)
  expect(sent).toHaveLength(0)
  await page.getByTestId('security-team-approve').click()
  await expect(step).toContainText('Mamoru Team added.')
  await expect(page.getByTestId('security-team')).toContainText('Added')
  await expect(page.getByTestId('security-add-team')).toHaveCount(0)
  expect(sent).toHaveLength(1)
})

test('an answer that adds somebody else is refused before the passkey is asked', async ({ page }) => {
  const sent = await open(page, getAddress(`0x${'ab'.repeat(20)}`))
  const step = page.getByTestId('security-item-recovery-file')
  await page.getByTestId('security-add-team').click()
  await expect(step).toContainText('Nothing was signed.')
  await expect(page.getByTestId('security-team-approve')).toHaveCount(0)
  expect(sent).toHaveLength(0)
})

const openFromSettings = async (page: Page, query: string) => {
  await page.goto(`/?settings&${query}`)
  await page.getByTestId('settings-button').click()
  await page.getByTestId('settings-security').click()
}

test('a guardian Mamoru did not add is named in the recovery step, and nothing is offered beside it', async ({ page }) => {
  await openFromSettings(page, 'security=l1&offer&team&found')
  await page.getByTestId('ink-step-recovery-file').getByRole('button').click()
  await expect(page.getByTestId('security-found-guardian')).toContainText('Unknown guardian')
  for (const id of ['security-set-up-file', 'security-add-team', 'security-use-safe']) await expect(page.getByTestId(id)).toHaveCount(0)
})

test('an account that could not be read whole, with a recovery seen on it: that recovery can be cancelled', async ({ page }) => {
  await openFromSettings(page, 'security=unread&waits')
  await expect(page.getByTestId('security-item-recovery-waiting')).toContainText('Look here again after you cancel')
  await expect(page.getByTestId('security-cancel')).toBeVisible()
})

/** The one recovery on the account from now on, ending in so many days. */
const waits = (page: Page, days: number) =>
  page.evaluate((d) => {
    const at = Date.now() + d * 86_400_000
    const requests = [{ chainId: 8453, chain: 'Base', safe: '0x0', module: '0x088f6cfd8bb1ddb1bb069ccb3fc1a98927d233f2', startedAt: new Date(at - 7 * 86_400_000).toISOString(), executeAfter: new Date(at).toISOString(), ours: false }]
    ;(globalThis as { fixtureRecovery?: unknown }).fixtureRecovery = { requests }
  }, days)

test('another recovery took the place of the one on screen: nothing to approve, and the cancel starts again with the new one', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('mamoru.owner.credentialId.acct_fixture_01', 'Zml4dHVyZQ'))
  await openFromSettings(page, 'recovery=base&security=l2')
  const step = page.getByTestId('security-item-recovery-waiting')
  const before = await step.locator('.ink-sub').innerText()
  await waits(page, 9)
  await page.getByTestId('security-cancel').click()
  // Read again: the new one's date, its own first step, and no word of the other's.
  await expect(step.locator('.ink-sub')).not.toHaveText(before)
  await expect(page.getByTestId('security-cancel-approve')).toHaveCount(0)
  await expect(page.getByTestId('security-cancel')).toBeEnabled()
  await page.getByTestId('security-cancel').click()
  await expect(page.getByTestId('security-cancel-approve')).toBeVisible()
})

test('a passkey prompt that was closed is not tried again on another recovery', async ({ page }) => {
  await page.clock.install()
  await page.addInitScript(() => {
    localStorage.setItem('mamoru.owner.credentialId.acct_fixture_01', 'Zml4dHVyZQ')
    const g = globalThis as { asked?: number }
    g.asked = 0
    navigator.credentials.get = async () => {
      g.asked = (g.asked ?? 0) + 1
      throw new DOMException('closed', 'NotAllowedError')
    }
  })
  await openFromSettings(page, 'recovery=base&security=l2')
  const step = page.getByTestId('security-item-recovery-waiting')
  const before = await step.locator('.ink-sub').innerText()
  await page.getByTestId('security-cancel').click()
  await page.getByTestId('security-cancel-approve').click()
  const retry = page.getByTestId('passkey-problem-retry')
  await expect(retry).toBeVisible()
  await waits(page, 9)
  // The account is read again (the page was away for a minute): the prompt that failed was for the other one.
  await page.clock.fastForward(61_000)
  await page.evaluate(() => {
    window.dispatchEvent(new Event('offline'))
    window.dispatchEvent(new Event('online'))
  })
  await expect(step.locator('.ink-sub')).not.toHaveText(before)
  await expect(retry).toHaveCount(0)
  await expect(page.getByTestId('security-cancel-approve')).toHaveCount(0)
  await expect(page.getByTestId('security-cancel')).toBeEnabled()
  expect(await page.evaluate(() => (globalThis as { asked?: number }).asked)).toBe(1)
})

test('closing the passkey prompt leaves the panel on its step', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('mamoru.owner.credentialId.acct_fixture_01', 'Zml4dHVyZQ')
    navigator.credentials.get = async () => {
      throw new DOMException('closed', 'NotAllowedError')
    }
  })
  await openFromSettings(page, 'recovery=base&security=l2')
  await page.getByTestId('security-cancel').click()
  await page.getByTestId('security-cancel-approve').click()
  await page.getByTestId('passkey-problem-close').click()
  await expect(page.getByTestId('passkey-problem')).toHaveCount(0)
  await expect(page.getByTestId('security-cancel-approve')).toBeEnabled()
})
