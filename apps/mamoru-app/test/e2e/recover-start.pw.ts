import { type ChildProcess, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type CDPSession, type Page } from '@playwright/test'

// otto/mamoru#613: the start of a recovery, whole, in a browser: the built app at https://beta.mamoru.lol, a real passkey of a
// virtual authenticator, a real recovery file, and this repo's Worker behind it (recover-start-server.ts: only the chain and the
// operator are stand-ins). No request leaves this machine.
//   cd apps/mamoru-app && bunx vite build && bunx playwright test -c test/e2e/playwright.config.ts recover-start
const here = import.meta.dirname
test.skip(!existsSync(join(here, '../../dist/index.html')), 'needs the built app (vite build)')
test.use({ reducedMotion: 'reduce', serviceWorkers: 'block' })
test.describe.configure({ mode: 'default' })

type State = { named: string; unnamed: string; password: string; file: object; other: object; record: { owner: string; x: string; y: string; challenge: string } | null; requests: number; bodies: string[] }
let server: ChildProcess
let base = ''
test.beforeAll(async () => {
  server = spawn('bun', [join(here, 'recover-start-server.ts')], { stdio: ['ignore', 'pipe', 'inherit'] })
  base = await new Promise<string>((resolve, reject) => {
    let out = ''
    server.stdout!.on('data', (d: Buffer) => {
      out += String(d)
      const port = /port (\d+)/.exec(out)?.[1]
      if (port) resolve(`http://127.0.0.1:${port}`)
    })
    server.on('exit', (code) => reject(new Error(`the server ended (${code}): ${out}`)))
  })
})
test.afterAll(() => void server?.kill())

const tell = async (change: object): Promise<State> => (await fetch(`${base}/__test`, { method: 'POST', body: JSON.stringify(change) })).json() as Promise<State>
const state = async (): Promise<State> => (await fetch(`${base}/__test`)).json() as Promise<State>
const sheet = (page: Page) => page.getByTestId('recover-account')
const heading = (page: Page) => page.getByTestId('recover-heading')
const problem = (page: Page) => page.getByTestId('recover-error')
const json = (v: unknown) => ({ name: 'mamoru-recovery-file.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(v)) })

let cdp: CDPSession
let authenticatorId: string
let first: State
test.beforeEach(async ({ page, context }) => {
  first = await tell({ reset: true })
  await context.route('**/*', async (route) => {
    const req = route.request()
    const url = new URL(req.url())
    const body = req.postDataBuffer()
    // The three nodes of Base that the browser asks itself.
    const node = ['mainnet.base.org', 'base-rpc.publicnode.com', 'gateway.tenderly.co'].indexOf(url.host) + 1
    if (node) {
      const said = await fetch(`${base}/__node/${node}`, { method: 'POST', body: new Uint8Array(body!) })
      return route.fulfill({ status: said.status, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: await said.text() })
    }
    if (!['beta.mamoru.lol', 'app.mamoru.lol'].includes(url.host)) return route.abort()
    const res = await fetch(`${base}${url.pathname}${url.search}`, { method: req.method(), headers: await req.allHeaders().then((h) => ({ ...Object.fromEntries(Object.entries(h).filter(([k]) => !k.startsWith(':') && k !== 'host')), 'x-test-host': url.host })), ...(body ? { body: new Uint8Array(body) } : {}) })
    return route.fulfill({ status: res.status, headers: Object.fromEntries(res.headers), body: Buffer.from(await res.arrayBuffer()) })
  })
  cdp = await context.newCDPSession(page)
  await cdp.send('WebAuthn.enable', { enableUI: false })
  ;({ authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  }))
})

// While the flag names accounts one by one nobody is shown the link: the team types this address.
async function open(page: Page): Promise<void> {
  await page.goto('about:blank')
  await page.goto('https://beta.mamoru.lol/#recover')
  await page.getByRole('button', { name: 'I already have an account' }).click()
  await page.getByRole('button', { name: 'Recover your account' }).click()
  await expect(sheet(page)).toBeVisible()
}
/** The page opened again, by whoever has no session and at the plain address: the recovery this device started. */
async function back(page: Page, address = 'https://beta.mamoru.lol/'): Promise<void> {
  await page.goto('about:blank')
  await page.goto(address)
  await page.getByRole('button', { name: 'I already have an account' }).click()
  await page.getByRole('button', { name: 'See your recovery' }).click()
}
async function giveFile(page: Page, file: object, password: string): Promise<void> {
  await page.getByTestId('recover-file').setInputFiles(json(file))
  await page.getByTestId('recover-password').fill(password)
  await page.getByTestId('recover-use-file').click()
}
async function toStart(page: Page, account: string, file: object): Promise<void> {
  await open(page)
  await page.getByTestId('recover-address').fill(account)
  await page.getByTestId('recover-continue').click()
  await giveFile(page, file, first.password)
  await expect(heading(page)).toHaveText('A new passkey')
  await page.getByTestId('recover-create').click()
}

test('the file and a new passkey start the recovery; the page finds it again, and says how it goes', async ({ page }) => {
  await toStart(page, first.named, first.file)
  await page.getByTestId('recover-start').click()
  await expect(sheet(page)).toHaveAttribute('data-state', 'waiting')

  const now = await state()
  // One passkey, the one this authenticator holds, is the owner that was asked for; the file signed for it (the server checks).
  const { credentials } = await cdp.send('WebAuthn.getCredentials', { authenticatorId })
  expect(credentials).toHaveLength(1)
  expect(credentials[0]!.rpId).toBe('beta.mamoru.lol')
  expect(now.requests).toBe(1)
  expect(now.bodies.some((b) => b.includes(credentials[0]!.credentialId.replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')))).toBe(true)
  // Neither the file nor its password left the page, nor stays in it.
  const sent = now.bodies.join('\n')
  expect(sent).not.toContain(first.password)
  expect(sent).not.toContain((first.file as { crypto: { ciphertext: string } }).crypto.ciphertext)
  await expect(page.locator('input')).toHaveCount(0)

  await back(page)
  await expect(sheet(page)).toHaveAttribute('data-state', 'waiting')
  await expect(page.getByTestId('recover-net-8453')).toContainText('Until')

  // Recovered on chain, and the Worker was not told yet: the passkey is not said to open anything.
  await tell({ stands: { state: 'bound' } })
  await back(page)
  await expect(sheet(page)).toHaveAttribute('data-state', 'waiting')
  await expect(page.getByTestId('recover-signin')).toHaveCount(0)
  await tell({ bound: true })
  await back(page)
  await expect(sheet(page)).toHaveAttribute('data-state', 'bound')
  await expect(page.getByTestId('recover-signin')).toBeVisible()
})

test('a signer cancelled it: the page says so, and offers another one', async ({ page }) => {
  await toStart(page, first.named, first.file)
  await page.getByTestId('recover-start').click()
  await expect(sheet(page)).toHaveAttribute('data-state', 'waiting')
  await tell({ cancelled: true })
  await back(page)
  await expect(sheet(page)).toHaveAttribute('data-state', 'ended')
  // Another one is offered only where a recovery is.
  await expect(page.getByTestId('recover-forget')).toBeVisible()
  await back(page, 'https://beta.mamoru.lol/#recover')
  await expect(page.getByTestId('recover-again')).toBeVisible()
})

test('it was cancelled and another one started since: the page that saw the end keeps it, a reload too, and asks for nothing again', async ({ page }) => {
  await page.clock.install()
  await toStart(page, first.named, first.file)
  await page.getByTestId('recover-start').click()
  await expect(sheet(page)).toHaveAttribute('data-state', 'waiting')
  await tell({ cancelled: true })
  await page.clock.runFor(61_000)
  await expect(sheet(page)).toHaveAttribute('data-state', 'ended')
  // The block of that cancel did not stay: it waits, and then no record of it is not an end.
  await tell({ cancelled: false })
  await page.clock.runFor(61_000)
  await expect(sheet(page)).toHaveAttribute('data-state', 'waiting')
  await tell({ replaced: true })
  await page.clock.runFor(61_000)
  await expect(heading(page)).toHaveText('Not found')
  await tell({ cancelled: true, replaced: false })
  await page.clock.runFor(61_000)
  await expect(sheet(page)).toHaveAttribute('data-state', 'ended')
  const stopped = async () => {
    await expect(sheet(page)).toHaveAttribute('data-state', 'ended')
    await expect(heading(page)).toHaveText('Stopped')
    await expect(sheet(page)).not.toContainText(/may still arrive|keep your new passkey|no record/)
    await expect(page.getByTestId('recover-ask-again')).toHaveCount(0)
  }
  // Mamoru has the later one, and no record of this one.
  await tell({ replaced: true })
  const asked = async () => (await state()).bodies.filter((b) => b.includes('"attempt"')).length
  const n = await asked()
  await page.clock.runFor(61_000)
  await expect.poll(asked).toBeGreaterThan(n)
  await stopped()
  await expect(page.getByTestId('recover-net-8453')).toBeVisible()
  // Opened again: the end is what this device kept, with nothing of each network.
  await back(page)
  await stopped()
  await expect(page.locator('[data-testid^="recover-net-"]')).toHaveCount(0)
  await expect(page.getByTestId('recover-forget')).toBeVisible()
  await back(page, 'https://beta.mamoru.lol/#recover')
  await stopped()
  await page.getByTestId('recover-again').click()
  await expect(page.getByTestId('recover-address')).toBeVisible()
  expect(await page.evaluate(() => localStorage.getItem('mamoru.recovery'))).toBeNull()
})

test('a wrong password is told at the file, before any passkey and with nothing sent', async ({ page }) => {
  await open(page)
  await page.getByTestId('recover-address').fill(first.named)
  await page.getByTestId('recover-continue').click()
  await giveFile(page, first.file, 'not the password of it')
  await expect(problem(page)).toContainText('The password does not open this file')
  expect((await cdp.send('WebAuthn.getCredentials', { authenticatorId })).credentials).toHaveLength(0)
  expect((await state()).bodies.filter((b) => b.includes(first.named))).toEqual([])
})

test('an account the flag does not name, and a file that is not its guardian: the same words, back at the file', async ({ page }) => {
  const said: (string | null)[] = []
  for (const [account, file] of [[first.unnamed, first.file], [first.named, first.other]] as const) {
    await toStart(page, account, file)
    await page.getByTestId('recover-start').click()
    await expect(heading(page)).toHaveText('Your recovery file')
    said.push(await problem(page).textContent())
    await page.evaluate(() => sessionStorage.clear())
  }
  expect(said[0]).toContain('Mamoru cannot recover this account with a file now. Nothing was sent.')
  expect(said[1]).toBe(said[0])
  expect((await state()).requests).toBe(0)
})

test('an account with a Safe elsewhere, or with a recovery that waits: said, and nothing sent', async ({ page }) => {
  await tell({ refuse: 'RECOVERY_NOT_OFFERED_MULTICHAIN' })
  await toStart(page, first.named, first.file)
  await page.getByTestId('recover-start').click()
  await expect(problem(page)).toContainText('on another network too')
  await tell({ refuse: 'RECOVERY_PENDING' })
  await page.getByTestId('recover-start').click()
  await expect(problem(page)).toHaveText('A recovery of this account already waits, with another passkey. If it is not yours, whoever still has a signer of the account signs in and cancels it, in Home or in Security, before the wait ends.')
  expect((await state()).requests).toBe(0)
})

test('Base itself says that another request comes next, or no two of its nodes say the same: nothing is signed, and the passkey is kept; one that is down stops nobody', async ({ page }) => {
  await toStart(page, first.named, first.file)
  for (const [nodes, text] of [[[1, 1, 0], 'Mamoru and a network do not say the same of your account, so nothing was sent.'], [[0, 1, null], 'The account could not be read, so nothing was sent.']] as const) {
    await tell({ nodes })
    await page.getByTestId('recover-start').click()
    await expect(problem(page)).toContainText(text, { timeout: 30_000 })
    expect((await state()).requests).toBe(0)
  }
  await tell({ nodes: [null, 0, 0] })
  await page.getByTestId('recover-start').click()
  await expect(sheet(page)).toHaveAttribute('data-state', 'waiting', { timeout: 15_000 })
})

test('the answer to the request is lost: starting again finds the same recovery, and asks for no second one', async ({ page }) => {
  await tell({ lose: true })
  await toStart(page, first.named, first.file)
  await page.getByTestId('recover-start').click()
  await expect(problem(page)).toContainText('The answer was lost')
  const { record } = await state()
  await page.getByTestId('recover-start').click()
  await expect(sheet(page)).toHaveAttribute('data-state', 'waiting')
  expect((await state()).requests).toBe(1)
  expect(await page.evaluate(() => localStorage.getItem('mamoru.recovery'))).toContain(record!.challenge)
})

test('the plain address shows no link to anybody while the flag names accounts one by one', async ({ page }) => {
  await page.goto('https://beta.mamoru.lol/')
  await page.getByRole('button', { name: 'I already have an account' }).click()
  await expect(page.getByRole('button', { name: 'Sign in with passkey' }).first()).toBeVisible()
  await expect(page.getByRole('button', { name: 'Recover your account' })).toHaveCount(0)
})

test('on app the address the team types is ignored', async ({ page }) => {
  await page.goto('https://app.mamoru.lol/#recover')
  await page.getByRole('button', { name: 'I already have an account' }).click()
  await expect(page.getByRole('button', { name: 'Sign in with passkey' }).first()).toBeVisible()
  await expect(page.getByRole('button', { name: 'Recover your account' })).toHaveCount(0)
  await expect(sheet(page)).toHaveCount(0)
})

test('the request may still land, or Mamoru has none: the same passkey asks for it again, from another tab too, and no other is offered', async ({ page }) => {
  const passkeys = async () => (await cdp.send('WebAuthn.getCredentials', { authenticatorId })).credentials.length
  for (const how of ['sent', 'not known'] as const) {
    first = await tell({ reset: true })
    await cdp.send('WebAuthn.clearCredentials', { authenticatorId })
    await tell({ lose: how === 'sent' ? true : 'all' })
    await toStart(page, first.named, first.file)
    await page.getByTestId('recover-start').click()
    await expect(problem(page)).toContainText('The answer was lost')
    // The operator signed it, it is on no node, and it can still be sent by whoever has it.
    await tell({ lose: false, ...(how === 'sent' ? { stands: { state: 'sending', executeAfter: '0', reported: 'stale' } } : {}) })
    const itsProgress = () => expect(heading(page)).toHaveText(how === 'sent' ? 'Not confirmed' : 'Not found')
    // Back from here is to how it stands, not to the choice of an account.
    await page.getByTestId('recover-back').click()
    await page.getByTestId('recover-back').click()
    await itsProgress()
    await page.evaluate(() => sessionStorage.clear())
    await back(page, 'https://beta.mamoru.lol/#recover')
    if (how === 'sent') await expect(sheet(page)).toHaveAttribute('data-state', 'unsettled')
    await itsProgress()
    await expect(page.getByTestId('recover-heading').locator('..')).toContainText('keep your new passkey')
    await expect(page.getByTestId('recover-again')).toHaveCount(0)
    await page.getByTestId('recover-ask-again').click()
    await page.getByTestId('recover-back').click()
    await itsProgress()
    await page.getByTestId('recover-ask-again').click()
    const stillOut = async (why: string) => {
      await expect(problem(page)).toHaveText(`${why} Your first request can still arrive, so keep your new passkey.`)
    }
    await giveFile(page, first.file, 'not the password of it')
    await stillOut('The password does not open this file, or the file was changed.')
    await giveFile(page, first.file, first.password)
    await expect(page.getByTestId('recover-create')).toHaveCount(0)
    await tell({ refuse: 'RECOVERY_NOT_OFFERED_MULTICHAIN' })
    await page.getByTestId('recover-start').click()
    await stillOut('This account is on another network too, and Mamoru cannot recover all of it yet.')
    // One waits already: its own only when Mamoru says so.
    await tell({ refuse: 'RECOVERY_PENDING' })
    await page.getByTestId('recover-start').click()
    if (how === 'sent') await expect(problem(page)).toHaveText('Your first request is still on its way. Wait a few minutes and ask again. Keep your new passkey.')
    else await stillOut('A recovery of this account already waits, and it may be with another passkey. If it is not yours, whoever still has a signer of the account signs in and cancels it, in Home or in Security, before the wait ends.')
    await tell({ refuse: null })
    await page.getByTestId('recover-start').click()
    await expect(sheet(page)).toHaveAttribute('data-state', 'waiting')
    expect([how, await passkeys(), (await state()).requests]).toEqual([how, 1, how === 'sent' ? 2 : 1])
    await page.evaluate(() => localStorage.clear())
  }
})

test('it was cancelled while it was asked for again: a page opened later, when Mamoru has no record of it, still says so', async ({ page }) => {
  await tell({ lose: true })
  await toStart(page, first.named, first.file)
  await page.getByTestId('recover-start').click()
  await expect(problem(page)).toContainText('The answer was lost')
  await tell({ lose: false, stands: { state: 'sending', executeAfter: '0', reported: 'stale' }, refuse: 'RECOVERY_PENDING', then: { cancelled: true } })
  await page.getByTestId('recover-start').click()
  await expect(problem(page)).toHaveText('A recovery of this account already waits, with another passkey. If it is not yours, whoever still has a signer of the account signs in and cancels it, in Home or in Security, before the wait ends.')
  await tell({ refuse: null, replaced: true })
  await back(page, 'https://beta.mamoru.lol/#recover')
  await expect(heading(page)).toHaveText('Stopped')
  await expect(page.getByTestId('recover-ask-again')).toHaveCount(0)
})

test('what may still arrive can always be forgotten here, and it is said what that means', async ({ page }) => {
  await tell({ lose: true })
  await toStart(page, first.named, first.file)
  await page.getByTestId('recover-start').click()
  await expect(problem(page)).toContainText('The answer was lost')
  await tell({ stands: { state: 'sending', executeAfter: '0', reported: 'stale' } })
  // Nothing is offered at the plain address, and at the other one this device does not have the passkey's public part.
  const nothing = async () => {
    await expect(sheet(page)).toHaveAttribute('data-state', 'unsettled')
    await expect(page.getByTestId('recover-ask-again')).toHaveCount(0)
    await expect(page.getByTestId('recover-forget-why')).toHaveText('Forgetting it does not stop it. If it arrives later, only that passkey opens your account.')
  }
  await back(page)
  await nothing()
  await page.evaluate(() => {
    sessionStorage.clear()
    const { passkey: _, ...rest } = JSON.parse(localStorage.getItem('mamoru.recovery')!)
    localStorage.setItem('mamoru.recovery', JSON.stringify(rest))
  })
  await back(page, 'https://beta.mamoru.lol/#recover')
  await nothing()
  // The same when Mamoru has no record of it.
  await tell({ replaced: true })
  await back(page, 'https://beta.mamoru.lol/#recover')
  await expect(heading(page)).toHaveText('Not found')
  await expect(page.getByTestId('recover-forget-why')).toHaveText('Forgetting it does not stop it. If it arrives later, only that passkey opens your account.')
  await expect(page.getByTestId('recover-again')).toHaveCount(0)
  await expect(page.getByTestId('recover-ask-again')).toHaveCount(0)
  await page.getByTestId('recover-forget').click()
  await expect(sheet(page)).toHaveCount(0)
  expect(await page.evaluate(() => localStorage.getItem('mamoru.recovery'))).toBeNull()
  await expect(page.getByRole('button', { name: 'Recover your account' })).toBeVisible()
})
