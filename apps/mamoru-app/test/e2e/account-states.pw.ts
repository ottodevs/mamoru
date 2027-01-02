import { expect, test, type Page } from '@playwright/test'

// otto/mamoru#692: how the account is, in one line under the title; only what the person can act on is a notice, and one at a time. Runs against
// the fixture dev server (never a real account, nothing is sent): `VITE_FIXTURES=1 VITE_FIXTURE_GATE=live vite --port <p>`, then
// `MAMORU_FIXTURE_LIVE=1 MAMORU_BASE_URL=http://localhost:<p> bun run e2e account-states`.
test.skip(process.env.MAMORU_FIXTURE_LIVE !== '1', 'needs the fixture dev server (see the comment at the top)')

const TO = `0x${'5a7e'.repeat(10)}`
/** Everything that the line said and the most boxes that were there at once, from the first frame on. */
type Seen = { lines: string[]; boxes: number; start: boolean }

async function open(page: Page, query: string) {
  await page.addInitScript(() => {
    const buf = (...b: number[]) => new Uint8Array(b).buffer
    Object.defineProperty(navigator, 'credentials', {
      configurable: true,
      value: { get: () => Promise.resolve({ id: 'Zml4dHVyZQ', rawId: buf(1), response: { authenticatorData: buf(1), clientDataJSON: buf(2), signature: buf(3) } }) },
    })
    const seen = ((window as unknown as { seen: Seen }).seen = { lines: [], boxes: 0, start: false } as Seen)
    const look = () => {
      const line = document.querySelector('.tab-title p')?.textContent ?? ''
      if (line && seen.lines.at(-1) !== line) seen.lines.push(line)
      const head = document.querySelector('[data-testid="tab-head"]')
      const boxes = [...document.querySelectorAll('.sign-band, .wc-note, .card')].filter((el) => head && el.compareDocumentPosition(head) & Node.DOCUMENT_POSITION_FOLLOWING && el.getBoundingClientRect().height > 0)
      seen.boxes = Math.max(seen.boxes, boxes.length)
      seen.start ||= !!document.querySelector('[data-testid="start"], [data-testid="restart"]')
      requestAnimationFrame(look)
    }
    requestAnimationFrame(look)
  })
  await page.goto(query)
}
const seen = (page: Page) => page.evaluate(() => (window as unknown as { seen: Seen }).seen)
/** From here on. */
const afresh = (page: Page) => page.evaluate(() => void Object.assign((window as unknown as { seen: Seen }).seen, { lines: [], boxes: 0, start: false }))
const line = (page: Page) => page.locator('.tab-title p')
const sheet = (page: Page) => page.locator('dialog[open]')
const tab = (page: Page, name: string) => page.getByRole('link', { name: new RegExp(`^${name}`) }).locator('visible=true').first()
const close = (page: Page, testid: string) => page.getByTestId(testid).getByRole('button', { name: 'Close' }).click()
/** What this browser keeps of the notices that were closed. */
const closed = (page: Page) => page.evaluate(() => localStorage.getItem('mamoru:closed:acct_fixture_01') ?? '')
const TITLE = 'Your money with Mamoru'

test('over the limit: one notice, with its withdrawal filled in, and Start is back once the account is read under it', async ({ page }) => {
  await open(page, '/?overcap&security=l0&slowsend=1500')
  const over = page.getByTestId('over-cap')
  await expect(over).toContainText('This account is over the 25 USDC limit, so Mamoru has not started.')
  // Said once: by the notice, and not by the line too.
  await expect(line(page)).toHaveText(TITLE)
  await expect(page.getByTestId('security-note')).toHaveCount(0)
  await over.getByRole('button', { name: 'Withdraw 1.92 USDC' }).click()
  await expect(page.getByPlaceholder('0.00')).toHaveValue('1.92')
  await page.getByPlaceholder('0x… or name.eth').fill(TO)
  await expect(async () => {
    if (!(await page.getByTestId('review').isVisible())) await page.locator('form button[type=submit]').click({ timeout: 1_000 })
    await expect(page.getByTestId('review')).toBeVisible({ timeout: 2_000 })
  }).toPass()
  await page.getByTestId('review').getByRole('button', { name: 'Withdraw with passkey' }).click()
  await expect(sheet(page)).toContainText('1.92 USDC on its way.', { timeout: 1_000 })
  await sheet(page).getByRole('button', { name: 'Done' }).click()
  await afresh(page)
  await expect(over).toHaveCount(0)
  await expect(line(page)).toHaveText('1.92 USDC on its way.')
  await expect(page.getByTestId('start')).toBeVisible({ timeout: 20_000 })
  await expect(line(page)).toHaveText(TITLE)
  // Nothing said of the limit, nor that it has not started, while that money was on its way.
  expect(await seen(page)).toMatchObject({ lines: ['1.92 USDC on its way.', TITLE], boxes: 1 })
})

test('over the limit, closed: what comes after it has its place, the line says what it takes, and a reload keeps it so', async ({ page }) => {
  await open(page, '/?overcap&security=l0')
  await close(page, 'over-cap')
  const all = async () => {
    await expect(page.getByTestId('security-note')).toBeVisible()
    for (const name of ['Positions', 'History', 'Portfolio']) {
      await tab(page, name).click()
      await expect(line(page)).toHaveText('Withdraw 1.92 USDC to start Mamoru.')
      await expect(page.getByTestId('over-cap')).toHaveCount(0)
    }
  }
  await all()
  await page.goto('/?overcap&security=l0')
  await all()
  expect(await seen(page)).toMatchObject({ boxes: 1, start: false })
  // Nothing of the amounts is kept with it.
  expect(await closed(page)).toBe('over')
  // Read under it: the next time that it is over, it is said again.
  await page.goto('/?security=l0')
  await expect.poll(() => closed(page)).toBe('')
  await page.goto('/?overcap&security=l0')
  await expect(page.getByTestId('over-cap')).toBeVisible()
})

test('under the minimum: the line says how much more it takes, and a deposit that arrives brings Start', async ({ page }) => {
  await open(page, '/?belowmin&security=l0&deposit=6000')
  await expect(line(page)).toHaveText('Add 13.07 USDC to start Mamoru.')
  // How it is, with nothing going on: no dot beside it.
  await expect(page.locator('.tab-title .progress-dot')).toHaveCount(0)
  await expect(page.getByTestId('security-note')).toBeVisible()
  expect((await seen(page)).start).toBe(false)
  await page.getByRole('button', { name: 'Add capital' }).locator('visible=true').first().click()
  await expect(sheet(page)).toContainText('Mamoru starts from 20 USDC.')
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('start')).toBeVisible({ timeout: 90_000 })
  await expect(line(page)).toHaveText(TITLE)
  expect((await seen(page)).boxes).toBe(1)
})

test('sent from a wallet: from then on nobody is asked to add it, and Start waits until the account is read with it', async ({ page }) => {
  const from = `0x${'5a7e'.repeat(9)}0001`
  const hash = `0x${'5a7e'.repeat(16)}`
  // Base, as the app reads it: the transfer is there from the third time that it is asked for.
  let [asked, block] = [0, 36_000_001]
  let to = ''
  const receipt = () => ({
    status: '0x1', transactionHash: hash, transactionIndex: '0x0', blockHash: hash, blockNumber: `0x${(36_000_003).toString(16)}`, from, to: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', contractAddress: null, cumulativeGasUsed: '0x1', gasUsed: '0x1', effectiveGasPrice: '0x1', logsBloom: `0x${'0'.repeat(512)}`, type: '0x2',
    logs: [{ address: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', topics: ['0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef', `0x${from.slice(2).padStart(64, '0')}`, `0x${to.slice(2).toLowerCase().padStart(64, '0')}`], data: `0x${(25_000_000).toString(16).padStart(64, '0')}`, blockNumber: '0x1', transactionHash: hash, transactionIndex: '0x0', blockHash: hash, logIndex: '0x0', removed: false }],
  })
  const known = { hash, nonce: '0x0', blockHash: null, blockNumber: null, transactionIndex: null, from, to: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', value: '0x0', gas: '0x1', gasPrice: '0x1', maxFeePerGas: '0x1', maxPriorityFeePerGas: '0x1', input: '0x', type: '0x2', chainId: '0x2105', v: '0x0', r: '0x1', s: '0x1', accessList: [] }
  const empty = () => ({ number: `0x${block.toString(16)}`, hash, parentHash: hash, timestamp: '0x1', gasLimit: '0x1', gasUsed: '0x1', baseFeePerGas: '0x1', size: '0x1', difficulty: '0x0', transactions: [] })
  const says: Record<string, () => unknown> = { eth_getTransactionReceipt: () => (++asked > 2 ? receipt() : null), eth_getTransactionByHash: () => known, eth_blockNumber: () => `0x${(++block).toString(16)}`, eth_getBlockByNumber: empty }
  await page.route(/mainnet\.base\.org/, async (route) => {
    const one = (q: { id: number; method: string }) => ({ jsonrpc: '2.0', id: q.id, result: says[q.method]?.() ?? null })
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' } })
    const body = route.request().postDataJSON() as { id: number; method: string } | { id: number; method: string }[]
    await route.fulfill({ json: Array.isArray(body) ? body.map(one) : one(body), headers: { 'access-control-allow-origin': '*' } })
  })
  await page.addInitScript(([from, hash]) => {
    const w = window as unknown as { ethereum: unknown; sentTo: string }
    w.ethereum = {
      request: async ({ method, params }: { method: string; params?: { data?: string }[] }) => {
        if (method === 'eth_requestAccounts' || method === 'eth_accounts') return [from]
        if (method === 'eth_chainId') return '0x2105'
        if (method === 'eth_call') return `0x${(100_000_000).toString(16).padStart(64, '0')}`
        if (method === 'eth_sendTransaction') {
          w.sentTo = `0x${params![0]!.data!.slice(34, 74)}`
          return hash
        }
        return method === 'wallet_switchEthereumChain' ? null : '0x1'
      },
    }
  }, [from, hash] as const)
  await open(page, '/?belowmin&security=l0&deposit=18000')
  await expect(line(page)).toHaveText('Add 13.07 USDC to start Mamoru.')
  await page.getByRole('button', { name: 'Add capital' }).locator('visible=true').first().click()
  await sheet(page).getByRole('button', { name: 'Connect wallet' }).click()
  await sheet(page).getByLabel('Amount in USDC').fill('25')
  await sheet(page).getByRole('button', { name: 'Send', exact: true }).click()
  await expect(sheet(page)).toContainText('Sent. On its way to your account.')
  to = await page.evaluate(() => (window as unknown as { sentTo: string }).sentTo)
  // The sheet closes by itself once it is there; the account is not read with it yet.
  await expect(sheet(page)).toHaveCount(0, { timeout: 15_000 })
  await expect(line(page)).toHaveText(TITLE)
  await afresh(page)
  expect((await seen(page)).start).toBe(false)
  await expect(page.getByTestId('start')).toBeVisible({ timeout: 30_000 })
  expect((await seen(page)).lines).toEqual([TITLE])
})

test('stopped: the restart can be left, the line says how it is, and Start is in Positions from then on', async ({ page }) => {
  await open(page, '/?stopped&security=l0&slowsend=3000')
  await expect(page.getByTestId('stopped')).toContainText('Mamoru is stopped. Your money stays in your account.')
  // Said once: by the band, and not by the line too.
  await expect(line(page)).toHaveText(TITLE)
  await expect(page.getByTestId('security-note')).toHaveCount(0)
  await close(page, 'stopped')
  await expect(page.getByTestId('security-note')).toBeVisible()
  await expect(line(page)).toHaveText('Mamoru is stopped.')
  await expect(page.locator('.tab-title .progress-dot')).toHaveCount(0)
  await page.reload()
  await expect(page.getByTestId('security-note')).toBeVisible()
  await expect(page.getByTestId('stopped')).toHaveCount(0)
  await tab(page, 'Positions').click()
  await expect(line(page)).toHaveText('Mamoru is stopped.')
  await page.getByRole('button', { name: 'Start allocation' }).click()
  await sheet(page).locator('button.cta').click()
  await sheet(page).getByRole('button', { name: /passkey/i }).click()
  await expect(sheet(page).getByRole('status')).toHaveText('Mamoru is starting.', { timeout: 1_000 })
  await sheet(page).getByRole('button', { name: 'Done' }).click()
  await expect(line(page)).toHaveText('Mamoru is starting.')
  await expect(page.getByRole('button', { name: 'Start allocation' })).toHaveCount(0)
  await expect(line(page)).toHaveText('Where your money is working right now.', { timeout: 20_000 })
  expect((await seen(page)).boxes).toBe(1)
})

test('Mamoru does not answer: one line on each tab, and what the total is made of beside it', async ({ page }) => {
  await open(page, '/?operatorchain&security=l0')
  for (const name of ['Portfolio', 'Positions', 'History']) {
    await tab(page, name).click()
    await expect(line(page)).toHaveText('Mamoru is not answering. Retrying.')
  }
  await tab(page, 'Portfolio').click()
  await expect(page.locator('main')).toContainText(/Your money stays in your account\. Positions are from \d+ (min|h) ago, without fees not yet settled\./)
  await expect(page.getByTestId('withdraw-button').locator('visible=true').first()).toBeDisabled()
  expect((await seen(page)).boxes).toBe(1)
})

test('money between two networks: the line says it, and on Positions its row does, which opens', async ({ page }) => {
  await open(page, '/?braismoney=flight&security=l0')
  await expect(line(page)).toHaveText('2.07 USDC moving from Base to Monad.')
  await expect(page.locator('main')).not.toContainText('waits to move to your other network')
  await tab(page, 'Positions').click()
  await expect(line(page)).toHaveText('Where your money is working right now.')
  const row = page.getByTestId('transfer')
  await expect(row).toHaveCount(1)
  await row.locator('summary').click()
  await expect(row).toContainText('Circle confirms the transfer')
  await page.goto('/?braismoney=stuck&security=l0')
  await expect(line(page)).toHaveText('Your move to Monad is taking longer.')
  await tab(page, 'Positions').click()
  await expect(page.getByTestId('stuck-note')).toContainText('Mamoru keeps retrying, and our team already knows.')
  await expect(page.getByTestId('working')).toContainText('Finish it yourself')
  expect((await seen(page)).boxes).toBe(1)
})

const V23 = 'braismoney=v23&security=l0'
const total = (page: Page) => page.getByTestId('total-scope')
const asks = (page: Page) => page.getByTestId('elsewhere')
const row = (page: Page) => page.getByTestId('elsewhere-row')

test('money on Ethereum: one notice, its button and the passkey take it, and then it is a line until it is in the total', async ({ page }) => {
  await open(page, `/?wrongchain&${V23}`)
  await expect(asks(page)).toContainText('150.00 USDC at your address on Ethereum, not on Base.')
  await expect(page.getByTestId('security-note')).toHaveCount(0)
  await expect(total(page)).toHaveText('150.00 USDC on Ethereum is not in this total.')
  // The two taps that it took with its steps on the page.
  await asks(page).getByRole('button', { name: 'Move to Base' }).click()
  await expect(sheet(page)).toContainText('You receive 149.98 USDC on Base')
  await afresh(page)
  await sheet(page).getByRole('button', { name: 'Approve with passkey' }).click()
  await expect(sheet(page)).toContainText('On its way to Base.')
  await page.keyboard.press('Escape')
  await expect(line(page)).toHaveText('150.00 USDC on its way from Ethereum.')
  await expect(asks(page)).toHaveCount(0)
  await expect(total(page)).toHaveCount(0)
  await expect(page.getByTestId('security-note')).toBeVisible()
  await expect(line(page)).toHaveText('30.00 USDC moving from Base to Monad.', { timeout: 20_000 })
  await expect(asks(page)).toHaveCount(0)
  expect(await seen(page)).toMatchObject({ lines: ['30.00 USDC moving from Base to Monad.', '150.00 USDC on its way from Ethereum.', '30.00 USDC moving from Base to Monad.'], boxes: 1 })
})

test('closed, it is said beside the total and in Positions, which opens it; once it left and is there again, it is asked again', async ({ page }) => {
  const at = (path: string, more = '') => page.goto(`/${path}?wrongchain&${V23}${more}`)
  await open(page, `/?wrongchain&${V23}`)
  await close(page, 'elsewhere')
  for (const path of ['', 'positions', 'history']) {
    await at(path)
    await expect(page.getByTestId('security-note')).toBeVisible()
    await expect(asks(page)).toHaveCount(0)
  }
  await at('')
  await expect(total(page)).toHaveText('150.00 USDC on Ethereum is not in this total.')
  expect(await closed(page)).toBe('elsewhere:1')
  await at('positions')
  await expect(row(page)).toContainText('150.00 USDC, not in your total')
  await row(page).getByRole('button').click()
  // Opened to be read: nothing is prepared until it is asked for.
  await expect(sheet(page)).toContainText('when last checked it was at your address on Ethereum')
  await expect(sheet(page).getByRole('button', { name: 'Move to Base' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(sheet(page)).toHaveCount(0)
  await at('', '&route=deposited')
  await expect(line(page)).toHaveText('150.00 USDC on its way from Ethereum.')
  await expect.poll(() => closed(page)).toBe('')
  await at('')
  await expect(asks(page)).toBeVisible()
  expect((await seen(page)).boxes).toBe(1)
})

test('where Mamoru can move nothing from, it says so and offers nothing; before Start, Start is what is asked', async ({ page }) => {
  await open(page, `/?wrongchain=arbitrum&${V23}`)
  await expect(asks(page)).toContainText('4.00 USDC at your address on Arbitrum, not on Base. Do not send more there.')
  await expect(asks(page).getByRole('button')).toHaveText(['Close'])
  await expect(total(page)).toHaveText('4.00 USDC on Arbitrum is not in this total.')
  await page.goto('/?wrongchain&sibling&security=l0')
  await expect(page.getByTestId('start')).toBeVisible()
  await expect(asks(page)).toHaveCount(0)
  await expect(total(page)).toHaveText('150.00 USDC on Ethereum is not in this total.')
  expect((await seen(page)).boxes).toBe(1)
})

test('another network that takes long to answer: what comes after its notice does not wait for it, and its own takes the place once it does', async ({ page }) => {
  await open(page, `/?wrongchain&${V23}&awayafter=12000`)
  await expect(page.getByTestId('security-note')).toBeVisible({ timeout: 8_000 })
  await expect(asks(page)).toHaveCount(0)
  await expect(total(page)).toHaveCount(0)
  await expect(asks(page)).toBeVisible({ timeout: 15_000 })
  await expect(page.getByTestId('security-note')).toHaveCount(0)
  expect((await seen(page)).boxes).toBe(1)
})

test('with Mamoru set up on Ethereum by one approval, what is there is on its way, and its sheet says what is done', async ({ page }) => {
  await open(page, `/?wrongchaineth&sibling&${V23}`)
  await asks(page).getByRole('button', { name: 'Approve' }).click()
  await sheet(page).getByRole('button', { name: 'Approve on Ethereum' }).click()
  await expect(sheet(page)).toContainText('Setting up Mamoru on Ethereum…')
  await page.keyboard.press('Escape')
  await expect(line(page)).toHaveText('0.055378 ETH on its way from Ethereum.')
  await expect(asks(page)).toHaveCount(0)
  await expect(total(page)).toHaveText('0.055378 ETH on Ethereum is not in this total.')
  await expect(page.getByTestId('security-note')).toBeVisible()
  expect((await seen(page)).boxes).toBe(1)
})
