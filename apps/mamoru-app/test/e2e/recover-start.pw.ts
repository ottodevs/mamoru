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
    if (url.host !== 'beta.mamoru.lol') return route.abort()
    const body = req.postDataBuffer()
    const res = await fetch(`${base}${url.pathname}${url.search}`, { method: req.method(), headers: await req.allHeaders().then((h) => Object.fromEntries(Object.entries(h).filter(([k]) => !k.startsWith(':') && k !== 'host'))), ...(body ? { body: new Uint8Array(body) } : {}) })
    return route.fulfill({ status: res.status, headers: Object.fromEntries(res.headers), body: Buffer.from(await res.arrayBuffer()) })
  })
  cdp = await context.newCDPSession(page)
  await cdp.send('WebAuthn.enable', { enableUI: false })
  ;({ authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  }))
})

async function open(page: Page): Promise<void> {
  await page.goto('https://beta.mamoru.lol/')
  await page.getByRole('button', { name: 'I already have an account' }).click()
  await page.getByRole('button', { name: 'Recover your account' }).click()
  await expect(sheet(page)).toBeVisible()
}
/** The page opened again, by whoever has no session: the recovery this device started. */
async function back(page: Page): Promise<void> {
  await page.reload()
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
  await expect(page.getByTestId('recover-again')).toBeVisible()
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
  expect(said[0]).toContain('This file does not recover this account')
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
  await expect(problem(page)).toContainText('already waits, with another passkey')
  expect((await state()).requests).toBe(0)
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
