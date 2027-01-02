import { describe, expect, test } from 'bun:test'
import type { AppConfig, ApyView, FundingView, OpView, SessionView, SignInChallenge, SignInRequest } from '@mamoru/domain'
import type { GuardianStatusJson } from '@mamoru/account/guardian'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { ApiContext, ApiRequestError, type ApiClient } from '../../src/web/api/client.ts'
import { queryKeys } from '../../src/web/api/queries.ts'
import { fixtureClient, fixtureConfig, fixtureFunding, fixtureSession } from '../../src/web/fixtures/client.ts'
import { FIXTURE_ACCOUNT_KEY, FIXTURE_ADDRESS } from '../../src/web/fixtures/empty-account.ts'
import { poolsResponse } from '../../src/web/fixtures/pools.ts'
import { base64url, PasskeyError } from '../../src/web/lib/passkey.ts'
import { challengeUsable, signInCopy, signInProblem, signInWithPasskey, WALKAWAY_URL } from '../../src/web/lib/signin.ts'
import { SignInCard } from '../../src/web/routes/signin.tsx'
import { base64urlDecode, hexToBytes } from '../../src/web/lib/passkey-sign.ts'
import { capNote, cbbtcPrice, ceilCents, holdings, humanMessage, overCapOf, split, usd, usdExactInput, usdPlain } from '../../src/web/lib/money.ts'
import { activationLive, historyOps, needsRetry, opLine } from '../../src/web/lib/ops.ts'
import { isAddress, parseUsdc } from '../../src/web/lib/owner-flow.ts'
import { encodeQr } from '../../src/web/lib/qr.ts'
import { localTime } from '../../src/web/lib/time.ts'
import { ApprovalBody, Emph, signedFacts } from '../../src/web/components/approval-dialog.tsx'
import { approvalDay, approvalHeading, approvalRowKey, approvalTitle, askedBefore, preparedFitsRow, engineLine, engineStatus, shownStatus, History, renewAskFor } from '../../src/web/routes/home.tsx'
import { buildRouter } from '../../src/web/router.tsx'
import { guardianStatus } from './guardian-status.ts'
import { render } from './render.ts'

const funded: FundingView = {
  ...fixtureFunding,
  usdc: '10000000',
  cbbtc: '0',
  active: true,
  positions: [{ tokenId: '1', pool: `0x${'a'.repeat(40)}`, liquidity: '1', inRange: true, amountUsdc: '5000000', amountCbbtc: '10000' }],
}

async function renderRoute(
  path: string,
  session: SessionView | null,
  funding?: FundingView,
  more: { ops?: OpView[]; config?: AppConfig; apy?: ApyView; fundingDown?: boolean | 'retrying'; lastBalance?: { totalUsd: string; readAt: string }; security?: GuardianStatusJson } = {},
) {
  const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
  qc.setQueryData(queryKeys.config, more.config ?? fixtureConfig)
  qc.setQueryData(queryKeys.session, session)
  qc.setQueryData(queryKeys.pools, poolsResponse)
  if (funding) qc.setQueryData(queryKeys.funding(FIXTURE_ACCOUNT_KEY), funding, { updatedAt: Date.now() - 5 * 60_000 })
  // otto/mamoru#208: the last poll failed. TanStack keeps any earlier `data` next to the error.
  if (more.fundingDown) {
    const err = new ApiRequestError(503, { error: 'The operator is not reachable.', code: 'OPERATOR_UNAVAILABLE' })
    // A static render cannot run the retry a mount would start; the error state is what the poll leaves between tries.
    qc.setQueryDefaults(queryKeys.funding(FIXTURE_ACCOUNT_KEY), { retryOnMount: false })
    const q = qc.getQueryCache().build(qc, { queryKey: queryKeys.funding(FIXTURE_ACCOUNT_KEY) })
    // 'retrying': what TanStack leaves while a retry with no data yet is in flight — back to pending, error cleared,
    // only errorUpdatedAt says the last outcome failed.
    q.setState(
      more.fundingDown === 'retrying'
        ? { status: 'pending', error: null, errorUpdatedAt: Date.now(), fetchStatus: 'fetching' }
        : { status: 'error', error: err, errorUpdatedAt: Date.now(), fetchStatus: 'idle' },
    )
  }
  if (more.lastBalance) qc.setQueryData(queryKeys.yieldLedger(FIXTURE_ACCOUNT_KEY), { asOf: null, accruedUsd: null, collectedUsd: null, earnedSoFarUsd: null, gasPaidWei: null, valueVsHoldUsd: null, feeAccruedUsd: null, lastBalance: more.lastBalance })
  qc.setQueryData(queryKeys.ops(FIXTURE_ACCOUNT_KEY), { ops: more.ops ?? [] })
  // otto/mamoru#311: Start waits for the Ethereum offer; these routes are about Base, so the operator offers none.
  qc.setQueryData(queryKeys.ethereumSibling(FIXTURE_ACCOUNT_KEY), { state: 'none', offered: false })
  qc.setQueryData(queryKeys.otherChains(FIXTURE_ACCOUNT_KEY), { address: FIXTURE_ADDRESS, accountChainId: 8453, chains: [] })
  if (more.apy) qc.setQueryData(queryKeys.apy, more.apy)
  if (more.security) qc.setQueryData(queryKeys.guardianStatus(FIXTURE_ACCOUNT_KEY), more.security)
  const router = buildRouter(createMemoryHistory({ initialEntries: [path] }))
  await router.load()
  return render(
    <ApiContext.Provider value={fixtureClient}>
      <QueryClientProvider client={qc}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </ApiContext.Provider>,
  )
}

/** otto/mamoru#510: Home's content is split over tabs; this is Portfolio, Positions and History rendered one after the other. */
async function renderHome(...args: Parameters<typeof renderRoute> extends [string, ...infer R] ? R : never) {
  const tabs = await Promise.all(['/', '/positions', '/history'].map((path) => renderRoute(path, ...args)))
  return { html: tabs.map((t) => t.html).join('\n'), text: tabs.map((t) => t.text).join(' ') }
}

describe('routes', () => {
  test('no account: the one create screen, no marketing page', async () => {
    const { text } = await renderRoute('/', null)
    // otto/mamoru#294: the welcome is gone; the one screen creates the account.
    expect(text).toContain('Create your account')
    expect(text).toContain('Create with passkey')
    expect(text).toContain('I already have an account')
    expect(text).not.toContain('Savings, automated.')
    expect(text).not.toMatch(/Signature \d of \d/)
    // otto/mamoru#192: the mix chart is gone (its «Off for now» was false), and there are no steps to skip.
    expect(text).not.toContain('Off for now')
    expect(text).not.toContain('Skip')
    expect(text).not.toContain('SAVINGS. EXPLAINED.')
  })
  test('account: Home with total, working capital, idle and history', async () => {
    const { text } = await renderHome(fixtureSession, funded)
    expect(text).toContain('Total value')
    expect(text).toContain('Working capital')
    // otto/mamoru#469 (v23): no position count in the head.
    expect(text).not.toContain('1 position')
    // otto/mamoru#486 (v32): idle money is a note under Working capital, no section.
    expect(text).toContain('Idle 10.00 USDC waits for the next move.')
    expect(text).not.toContain('Idle capital')
    // otto/mamoru#486 (v32): no STOP ALLOCATION under Working capital; WITHDRAW in the top row stays.
    expect(text).not.toContain('Stop allocation')
    // Rates not loaded: n/a with the reason, never a figure.
    expect(text).toContain('APR · 30d')
    expect(text).toContain('APR · 30d n/a')
    expect(text).not.toContain('UTC')
  })
  // otto/mamoru#198: the two rates under the balance, figure over "APY · what", sources behind (i); earned so
  // far with the balance. The per-pool rates sit next to each position in the Working capital table.
  test('rates: monthly and current under the balance, sources behind (i), per-pool rates beside each position', async () => {
    const apy: ApyView = {
      pool: 'conservador-live-v2',
      currentPct: 6.4,
      currentWindow: '24h',
      currentSource: 'Plan pools, fee APR · GeckoTerminal/DefiLlama',
      monthlyPct: 5.9,
      monthlySource: 'Plan pools, 30-day mean · DefiLlama',
      byPool: [{ pool: 'pool:USDC/cbBTC/500', weight: 10000, currentPct: 6.4, monthlyPct: 5.9 }],
      asOf: '2026-10-10T00:00:00.000Z',
    }
    const one: FundingView = { ...funded, positions: [{ tokenId: '1', pool: 'pool:USDC/cbBTC/500', liquidity: '1', inRange: true, amountUsdc: '5000000', amountCbbtc: '0', valueUsdc: '5000000' }] }
    const { text, html } = await renderHome(fixtureSession, one, { apy })
    // otto/mamoru#380: the headline is vs idle USDC and one rate, APR · 30-day avg; Current rate and Monthly rate are gone.
    expect(text).toContain('vs. idle USDC')
    expect(text).toContain('APR · 30-DAY AVG')
    expect(text).toContain('APR · LAST 24H')
    expect(text).not.toContain('Total earned')
    // otto/mamoru#380: the existing logo goes to the website; no second mark.
    expect(html).toMatch(/<a href="https:\/\/mamoru\.lol" class="brand"/)
    expect(html).not.toContain('site-mark')
    expect(text).not.toContain('Saves automatically')
    expect(text).toContain('Balanced USDC / cbBTC pool')
    expect(html).not.toContain('aria-label="Sources and method"')
    // otto/mamoru#510: Working capital is the Positions tab, always open.
    expect(html).toMatch(/<section class="panel is-open panel-static panel-v2 wc-panel"[^>]*data-testid="working"/)
  })
  test('funds present but not running: one Start button', async () => {
    const { text } = await renderRoute('/', fixtureSession, { ...fixtureFunding, active: false })
    expect(text).toContain('Mamoru is not running on this money yet.')
    expect(text).toContain('Needs your signature')
  })
  // otto/mamoru#135 review: a funded account's Withdraw is never disabled off the poll's balance. otto/mamoru#521 (Ot,
  // 4 Dec): an account whose live read shows nothing at all has no Withdraw (hidden, not off), nor one with no read yet.
  test('withdraw button: enabled on a funded account; none on a zero one or before the first read', async () => {
    const buttonTag = (html: string) => html.match(/<button[^>]*data-testid="withdraw-button"[^>]*>/)?.[0] ?? ''
    const funded = await renderRoute('/', fixtureSession, fixtureFunding)
    expect(buttonTag(funded.html)).not.toBe('')
    expect(buttonTag(funded.html)).not.toContain('disabled')
    const zero: FundingView = { ...fixtureFunding, usdc: '0', cbbtc: '0', positions: [] }
    const loaded = await renderRoute('/', fixtureSession, zero)
    expect(loaded.html).not.toContain('data-testid="withdraw-button"')
    expect(loaded.text).toContain('Add capital')
    const notLoaded = await renderRoute('/', fixtureSession)
    expect(notLoaded.html).not.toContain('data-testid="withdraw-button"')
  })
  // otto/mamoru#135 review: a stopped account's restart is offered on the operator's state, not on the poll's
  // idle balance, which can be behind the deposit that makes a restart possible (otto/mamoru#692: over the limit it waits for the next reading).
  test('stopped after running: the restart is offered even at a (possibly stale) zero idle balance', async () => {
    const started: OpView = { opId: 'own-1-activate', kind: 'activate', state: 'confirmed', updatedAt: '2026-10-01T10:00:00Z' }
    const stopped: FundingView = { ...fixtureFunding, active: false, usdc: '0', cbbtc: '0', positions: [], overCap: null }
    const { html } = await renderRoute('/positions', fixtureSession, stopped, { ops: [started] })
    expect(html.match(/data-testid="restart"/g)?.length).toBe(1)
    expect(html).not.toContain('>Start allocation</button>')
  })
  test('old paths redirect home; unknown paths are not found', async () => {
    expect((await renderRoute('/deposit', null)).text).toContain('Page not found')
  })
})

// otto/mamoru#4: 26.92 USDC arrived on a 25 USDC cap. The operator refuses Start and reports it; the SPA says so.
describe('deposit cap', () => {
  const over = { code: 'DEPOSIT_OVER_CAP' as const, usdc: '26920000', capUsdc: '25000000', excessUsdc: '1920000' }
  const overFunding: FundingView = { ...fixtureFunding, usdc: '26920000', active: false, overCap: over }
  const refused: OpView = { opId: 'own-1-activate', kind: 'activate', state: 'failed', code: 'DEPOSIT_OVER_CAP', amountUsdc: '26920000', capUsdc: '25000000', updatedAt: '2026-10-01T10:00:00Z' }
  const live: AppConfig = { ...fixtureConfig, fundsGate: 'live', dryRun: false, capUsdc: '25000000' }

  test('the cap is said before funding: next to the deposit address (the one create screen no longer carries it, #294)', async () => {
    expect((await renderRoute('/', null, undefined, { config: live })).text).not.toContain('per account for now')
    expect((await renderRoute('/add', fixtureSession, { ...fixtureFunding, usdc: '0' })).text).toContain('Send USDC on Base. Up to 25 USDC per account for now.')
  })
  // otto/mamoru#692: over the limit the operator refuses Start, so it is not offered beside the notice. What otto/mamoru#135 was about, a reading that
  // is a minute behind the withdrawal that clears it: nothing is said of the limit meanwhile, and the account is read often until Start is back.
  test('Home over the limit: one notice, with the withdrawal that it takes, and no Start that would be refused', async () => {
    const { text, html } = await renderHome(fixtureSession, overFunding, { ops: [refused] })
    expect(text).toContain('This account is over the 25 USDC limit, so Mamoru has not started. Withdraw 1.92 USDC Close')
    // On each of the three tabs.
    expect(html.match(/class="(?:wc-note|sign-band)"/g)?.length).toBe(3)
    expect(html).not.toContain('data-testid="start"')
    expect(text).toContain('Start refused: 26.92 USDC is over the 25 USDC cap')
    expect(text).not.toContain('Approve again')
    expect(text.split('How Mamoru works Help Feedback')[0]).not.toContain('!')
  })
  test('over the limit behind another notice: the line under the title says what it takes', async () => {
    const failed: OpView = { opId: 'own-2-exit', kind: 'exit', state: 'failed', updatedAt: new Date().toISOString() }
    const { text, html } = await renderRoute('/', fixtureSession, overFunding, { ops: [refused, failed] })
    expect(html).not.toContain('data-testid="over-cap"')
    expect(text).toContain('Mamoru did not stop.')
    expect(text).toContain('Withdraw 1.92 USDC to start Mamoru.')
  })
  // otto/mamoru#469 (spec section 5): the limit is an engine note inside Working capital, never a card above the panels.
  test('otto/mamoru#510: the over-cap notice is in the frame, above the header, on every tab', async () => {
    for (const path of ['/', '/positions', '/history', '/stats']) {
      const { html } = await renderRoute(path, fixtureSession, overFunding, { ops: [refused] })
      expect(html).toContain('data-testid="over-cap"')
      expect(html.indexOf('data-testid="over-cap"')).toBeLessThan(html.indexOf('data-testid="tab-head"'))
    }
  })
  test('an operator that does not report overCap yet: the SPA derives it from the balance and the cap', async () => {
    const { overCap: _, ...old } = overFunding
    expect(overCapOf(old)).toEqual(over)
    expect((await renderHome(fixtureSession, old)).text).toContain('Withdraw 1.92 USDC')
    expect(overCapOf({ ...old, active: true })).toBeNull()
  })
  test('at the cap or under it nothing changes: one Start button', async () => {
    const { html } = await renderRoute('/', fixtureSession, { ...fixtureFunding, usdc: '25000000', active: false, overCap: null })
    expect(html).toContain('data-testid="start"')
    expect(html).not.toContain('data-testid="over-cap"')
  })
  test('stopped and over the limit: the withdrawal is what is offered, and the restart once the account is read under it', async () => {
    const started: OpView = { opId: 'own-1-activate', kind: 'activate', state: 'confirmed', updatedAt: '2026-10-01T10:00:00Z' }
    const stoppedOver: FundingView = { ...fixtureFunding, active: false, usdc: '26920000', cbbtc: '0', positions: [] }
    const { html, text } = await renderHome(fixtureSession, stoppedOver, { ops: [started] })
    expect(html).toContain('data-testid="over-cap"')
    expect(text).toContain('Mamoru is stopped.')
    expect(html).not.toContain('data-testid="restart"')
    expect(html).not.toContain('>Start allocation</button>')
    expect((await renderHome(fixtureSession, { ...stoppedOver, usdc: '25000000' }, { ops: [started] })).html).toContain('data-testid="restart"')
  })
  test('the withdrawal that clears it went out after the last reading: nothing says that it has not started, and Start waits for the next one', async () => {
    const sent = (block: number): OpView => ({ opId: 'own-2-transfer', kind: 'transfer', state: 'confirmed', amountUsdc: '1920000', block, updatedAt: new Date().toISOString() })
    const now = await renderRoute('/', fixtureSession, overFunding, { ops: [refused, sent(fixtureFunding.block + 1)] })
    for (const id of ['over-cap', 'start', 'restart']) expect(now.html).not.toContain(`data-testid="${id}"`)
    expect(now.text).not.toMatch(/has not started|to start Mamoru/)
    // One that the reading has and that did not take enough.
    expect((await renderRoute('/', fixtureSession, overFunding, { ops: [refused, sent(fixtureFunding.block)] })).html).toContain('data-testid="over-cap"')
  })
  test('while the withdraw is in flight the notice steps aside', async () => {
    const sending: OpView = { opId: 'own-2-transfer', kind: 'transfer', state: 'submitted', updatedAt: new Date().toISOString() }
    expect((await renderRoute('/', fixtureSession, overFunding, { ops: [refused, sending] })).html).not.toContain('data-testid="over-cap"')
    // otto/mamoru#682: one that nobody signed is not on its way.
    expect((await renderRoute('/', fixtureSession, overFunding, { ops: [refused, { ...sending, state: 'proposed' }] })).html).toContain('data-testid="over-cap"')
  })
  test('over the cap wins over an armed activation: the notice and the withdraw show while the start is still armed', async () => {
    const armedOp: OpView = { opId: 'own-1-activate', kind: 'activate', state: 'proposed', code: 'ARMED', updatedAt: '2026-10-01T10:00:00Z' }
    const { text, html } = await renderHome(fixtureSession, overFunding, { ops: [armedOp] })
    expect(html).toContain('data-testid="over-cap"')
    expect(text).toContain('Withdraw 1.92 USDC')
    expect(html).not.toContain('data-testid="start"')
    // After the withdraw the operator fails the armed start as superseded: no notice, no stale line, a fresh Start.
    const superseded: OpView = { ...armedOp, state: 'failed', code: 'ARMED_SUPERSEDED' }
    const sent: OpView = { opId: 'own-2-transfer', kind: 'transfer', state: 'confirmed', amountUsdc: '1920000', updatedAt: '2026-10-01T10:05:00Z' }
    const after = await renderHome(fixtureSession, { ...overFunding, usdc: '25000000', deployed: true, overCap: null }, { ops: [superseded, sent] })
    expect(after.html).toContain('data-testid="start"')
    expect(after.html).not.toContain('data-testid="over-cap"')
    expect(after.text).toContain('Mamoru is not running on this money yet.')
    expect(after.text).not.toContain('Start needs another approval')
  })
  const small: FundingView = { ...fixtureFunding, usdc: '500000', active: false, deployed: false, overCap: null, deployMinUsdc: '1000000' }
  test('under the 1 USDC the relayer deploys for: the line under the title says what it takes, with no notice and no Start that would be refused', async () => {
    const { text, html } = await renderHome(fixtureSession, small)
    expect(text).toContain('Add 0.50 USDC to start Mamoru.')
    expect(html).not.toMatch(/class="(?:wc-note|sign-band|card)"/)
    expect(html).not.toContain('data-testid="start"')
    for (const more of [{ usdc: '1000000' }, { deployed: true }]) {
      const ready = await renderHome(fixtureSession, { ...small, ...more })
      expect(ready.html).toContain('data-testid="start"')
      expect(ready.text).not.toContain('to start Mamoru')
    }
  })
  test('a Start that was approved before the money waits for the rest of it, and is not said to be starting', async () => {
    const armedOp: OpView = { opId: 'own-1-activate', kind: 'activate', state: 'proposed', code: 'ARMED', updatedAt: new Date().toISOString() }
    const { text } = await renderHome(fixtureSession, small, { ops: [armedOp] })
    expect(text).toContain('Add 0.50 USDC to start Mamoru.')
    expect(text).not.toContain('Mamoru is starting')
    expect((await renderHome(fixtureSession, { ...small, usdc: '1000000' }, { ops: [armedOp] })).text).toContain('Mamoru is starting.')
  })
  test('USDC that arrived after the last reading: nobody is asked for more before the account is read with it', async () => {
    const arrived = (block: number): OpView => ({ opId: 'dep-1', kind: 'deposit', state: 'confirmed', amountUsdc: '500000', block, updatedAt: new Date().toISOString() })
    expect((await renderRoute('/', fixtureSession, small, { ops: [arrived(fixtureFunding.block + 1)] })).text).not.toContain('to start Mamoru')
    expect((await renderRoute('/', fixtureSession, small, { ops: [arrived(fixtureFunding.block)] })).text).toContain('Add 0.50 USDC to start Mamoru.')
  })
  test('Add capital over the cap: the arrival line says why nothing started and stays', async () => {
    const { text } = await renderRoute('/add', fixtureSession, overFunding)
    expect(text).toContain('26.92 USDC arrived. That is 1.92 USDC over the 25 USDC cap, so Mamoru has not started. Your money is in your account and nothing was moved.')
    expect(text).toContain('See what you can do')
    expect(text).not.toContain('Waiting for your USDC')
  })
  test('the refusal reads as one line and offers no pointless retry; older operators stored CAP_EXCEEDED', () => {
    expect(opLine(refused)).toBe('Start refused: 26.92 USDC is over the 25 USDC cap')
    expect(needsRetry(refused)).toBe(false)
    const legacy: OpView = { opId: 'own-1-activate', kind: 'activate', state: 'failed', code: 'CAP_EXCEEDED', updatedAt: '2026-10-01T10:00:00Z' }
    expect(opLine(legacy)).toBe('Start refused: the deposit was over the cap')
    expect(needsRetry(legacy)).toBe(false)
    expect(needsRetry({ ...refused, code: 'OWNER_TX_REVERTS' })).toBe(true)
    expect(historyOps([refused]).map((o) => o.opId)).toEqual(['own-1-activate'])
  })
  test('the excess is rounded up to the cent, never understated', () => {
    expect(ceilCents(1_920_000n)).toBe(1_920_000n)
    expect(ceilCents(1_920_001n)).toBe(1_930_000n)
    expect(ceilCents(1n)).toBe(10_000n)
    expect(usdPlain('25000000')).toBe('25')
    expect(usdPlain('1920000')).toBe('1.92')
    expect(capNote('25000000')).toBe('Up to 25 USDC per account for now.')
  })
})

// otto/mamoru#6: a returning owner whose session is gone signs in with the passkey that owns the account.
describe('sign in', () => {
  const noop = () => {}
  const card = (p: Partial<Parameters<typeof SignInCard>[0]>) => render(<SignInCard busy={false} problem={null} remembered={false} onSignIn={noop} onRemembered={noop} onCreate={noop} {...p} />)

  test('the first screen offers the way back in', async () => {
    const { text } = await renderRoute('/', null)
    expect(text).toContain('I already have an account')
  })
  test('?signin=true opens on the sign-in card: what it does, the passkey button, and help for a device without the passkey', async () => {
    const { text, html } = await renderRoute('/?signin=true', null)
    expect(html).toContain('data-testid="signin"')
    expect(text).not.toContain('Savings, automated.')
    expect(text).toContain('Open your account')
    expect(text).toContain('This only signs you in. No money moves.')
    expect(text).toContain('Sign in with passkey')
    expect(text).toContain('Create a new account')
    // otto/mamoru#192: one line and the link, no explanatory paragraph.
    expect(text).toContain('No passkey on this device? How the recovery kit works')
    expect(text).not.toContain('Passkeys sync through')
    expect(html).toContain(`href="${WALKAWAY_URL}"`)
  })
  test('a session with an account goes straight to Home, whatever the link says', async () => {
    const { text } = await renderRoute('/?signin=true', fixtureSession, funded)
    expect(text).toContain('Total value')
    expect(text).not.toContain('Open your account')
  })
  test('the card says what went wrong in plain words', () => {
    expect(card({ busy: true }).text).toContain('Waiting for passkey')
    const cancelled = card({ problem: signInProblem(new DOMException('x', 'NotAllowedError')) })
    // otto/mamoru#587: a closed prompt is told in the passkey dialog (passkey-problem.pw.ts), not as a red line on the card.
    expect(cancelled.text).not.toContain('No passkey was used')
    expect(cancelled.html).not.toContain('class="err')
    expect(cancelled.text).not.toContain(signInCopy.remembered)
    expect(card({ problem: signInProblem(new DOMException('x', 'NotAllowedError')), remembered: true }).text).toContain('Try the passkey this browser used before')
    const refused = card({ problem: signInProblem(new ApiRequestError(401, { error: 'Sign-in failed.', code: 'AUTH_SIGNIN_FAILED' })), remembered: true })
    expect(refused.html).toContain('data-testid="signin-refused"')
    expect(refused.text).toContain('That passkey does not open a Mamoru account on this site.')
    // A refusal says the money is safe and how to reach it without Mamoru.
    expect(refused.text).toContain('Your funds are not affected. They are in your account on Base, and your passkey with your recovery kit can withdraw them without Mamoru. How to withdraw with the recovery kit')
    expect(refused.html).toContain('data-testid="signin-funds"')
    expect(cancelled.html).not.toContain('data-testid="signin-funds"')
    expect(refused.text).not.toContain(signInCopy.remembered)
    expect(refused.text).not.toContain('Sign-in failed.')
  })
  test('errors map to a kind: cancelled, refused, rate limited, unsupported, anything else', () => {
    expect(signInProblem(new DOMException('x', 'NotAllowedError')).kind).toBe('cancelled')
    // otto/mamoru#587: an AbortError that did not come out of the prompt (a request) is not a closed prompt.
    expect(signInProblem(new DOMException('x', 'AbortError')).kind).toBe('failed')
    expect(signInProblem(new ApiRequestError(401, null)).kind).toBe('refused')
    expect(signInProblem(new ApiRequestError(429, { error: 'slow' }))).toEqual({ kind: 'limited', message: 'Too many attempts. Wait a few minutes and try again.' })
    expect(signInProblem(new PasskeyError('no passkeys here'))).toEqual({ kind: 'unsupported', message: 'no passkeys here' })
    expect(signInProblem(new ApiRequestError(500, null)).kind).toBe('failed')
    expect(signInProblem(new TypeError('fetch failed')).message).toBe('Mamoru did not answer. Try again.')
    for (const line of Object.values(signInCopy)) expect(line).not.toContain('!')
  })
  test('a challenge close to its expiry is not used', () => {
    const at = Date.parse('2026-10-01T10:00:00Z')
    const c = (ms: number): SignInChallenge => ({ challenge: 'c', token: 't', rpId: 'app.mamoru.lol', expiresAt: new Date(at + ms).toISOString() })
    expect(challengeUsable(c(300_000), at)).toBe(true)
    expect(challengeUsable(c(20_000), at)).toBe(false)
    expect(challengeUsable(undefined, at)).toBe(false)
  })
  test('the ceremony asks for any passkey of this site over the server challenge and posts the assertion as base64url', async () => {
    const g = globalThis as Record<string, unknown>
    const before = { pkc: g.PublicKeyCredential, location: g.location, credentials: Object.getOwnPropertyDescriptor(navigator, 'credentials') }
    const asked: CredentialRequestOptions[] = []
    const sent: SignInRequest[] = []
    const bytes = (...b: number[]) => new Uint8Array(b).buffer
    g.PublicKeyCredential = class {}
    g.location = { hostname: 'app.mamoru.lol' }
    Object.defineProperty(navigator, 'credentials', {
      configurable: true,
      value: {
        get: async (o: CredentialRequestOptions) => {
          asked.push(o)
          return { rawId: bytes(251, 255, 0), response: { authenticatorData: bytes(1, 2), clientDataJSON: bytes(3), signature: bytes(4, 5) } }
        },
      },
    })
    try {
      const api = { signIn: async (b: SignInRequest) => (sent.push(b), fixtureSession) } as unknown as ApiClient
      const challenge: SignInChallenge = { challenge: base64url(new Uint8Array(32).fill(7)), token: 'tok', rpId: 'app.mamoru.lol', expiresAt: '2026-10-01T10:05:00Z' }
      expect(await signInWithPasskey(api, challenge)).toEqual(fixtureSession)
      const pk = asked[0]!.publicKey!
      expect(Array.from(pk.challenge as Uint8Array)).toEqual(Array(32).fill(7))
      expect(pk.allowCredentials).toEqual([])
      expect(pk.userVerification).toBe('required')
      expect(pk.rpId).toBe('app.mamoru.lol')
      expect(sent[0]).toEqual({ token: 'tok', credentialId: '-_8A', authenticatorData: 'AQI', clientDataJSON: 'Aw', signature: 'BAU' })
      // Limited to the credentials this browser used before, when asked.
      await signInWithPasskey(api, challenge, ['-_8A'])
      expect(asked[1]!.publicKey!.allowCredentials).toHaveLength(1)
      expect(Array.from(asked[1]!.publicKey!.allowCredentials![0]!.id as Uint8Array)).toEqual([251, 255, 0])
    } finally {
      g.PublicKeyCredential = before.pkc
      g.location = before.location
      if (before.credentials) Object.defineProperty(navigator, 'credentials', before.credentials)
      else delete (navigator as unknown as Record<string, unknown>).credentials
    }
  })
})

describe('helpers', () => {
  test('parseUsdc and isAddress', () => {
    expect(parseUsdc('12.5')).toBe('12500000')
    expect(parseUsdc('0')).toBeNull()
    expect(parseUsdc('1.0000001')).toBeNull()
    expect(isAddress(`0x${'a'.repeat(40)}`)).toBe(true)
    expect(isAddress('0x123')).toBe(false)
  })
  test('safeTxHash hex becomes the 32 challenge bytes; base64url round-trips', () => {
    const bytes = hexToBytes(`0x${'0f'.repeat(32)}`)
    expect(bytes.length).toBe(32)
    expect(Array.from(base64urlDecode(base64url(bytes)))).toEqual(Array.from(bytes))
  })
  test('split values cbBTC at the pool price and keeps a 1% margin on Max', () => {
    const s = split(funded, cbbtcPrice(poolsResponse))
    expect(s.idle).toBe(10_000_000n)
    expect(s.working).toBe(5_000_000n + (10_000n * 65_432_100_000n) / 100_000_000n)
    expect(s.maxWithdraw % 10_000n).toBe(0n)
    expect(s.maxWithdraw < s.total).toBe(true)
    expect(usd(1_930_000n)).toBe('1.93')
  })
  test('Max is all of it when every dollar is idle USDC: nothing to unwind, no margin, no dust left behind', () => {
    const s = split({ ...funded, usdc: '26983456', positions: [] }, cbbtcPrice(poolsResponse))
    expect(s.maxWithdraw).toBe(26_983_456n)
    expect(usdExactInput(s.maxWithdraw)).toBe('26.983456')
    expect(parseUsdc(usdExactInput(s.maxWithdraw))).toBe('26983456')
    expect(usdExactInput(26_900_000n)).toBe('26.90')
    expect(usdExactInput(10_000n)).toBe('0.01')
    // the approval screen shows what is sent, not a cents-truncated figure (usd() would say 26.98)
    expect(usdExactInput(BigInt(parseUsdc('26.983456') ?? '0'))).toBe('26.983456')
    expect(usdExactInput(BigInt(parseUsdc('5') ?? '0'))).toBe('5.00')
  })
  test('operator errors become plain USDC copy', () => {
    expect(humanMessage('the Safe cannot free 2000000 USDC base units', 1_930_000n)).toBe('You can withdraw up to 1.93 USDC right now.')
    expect(humanMessage('needs 2000000 USDC base units')).toBe('needs 2.00 USDC')
  })
  test('ops read as one plain line', () => {
    const op = (o: Partial<OpView>): OpView => ({ opId: 'x', kind: 'enter', state: 'confirmed', updatedAt: '2026-09-26T20:00:00Z', ...o })
    // No pool on the op (a row from before otto/mamoru#131, or an owner op that is not pool-specific): a neutral line, not a guessed pool.
    expect(opLine(op({}))).toBe('Opened a position')
    expect(opLine(op({ pool: 'pool:USDC/cbBTC/500' }))).toBe('Opened USDC/cbBTC position')
    expect(opLine(op({ kind: 'activate', state: 'proposed', code: 'ARMED' }))).toBe('Start approved')
    expect(activationLive([op({ kind: 'activate', state: 'failed' })])).toBe(false)
    expect(opLine(op({ opId: 'own-4-exit', kind: 'exit', state: 'failed', code: 'OWNER_TX_ERROR' }))).toBe('Stop needs another approval')
    expect(opLine(op({ opId: 'own-4-exit', kind: 'exit' }))).toBe('Allocation stopped')
    expect(opLine(op({ opId: 'eng-1-1-op-1-enter_swap' }))).toBe('Swapped')
    expect(opLine(op({ opId: 'eng-1-1-op-1-enter_swap', tokenIn: 'USDC', tokenOut: 'cbBTC', amountIn: '10000000' }))).toBe('Swapped 10 USDC to cbBTC')
    // otto/mamoru#486: no TX column; the row opens its detail, which links the transaction.
    const { html } = render(<History ops={[op({ txHash: `0x${'b'.repeat(64)}`, updatedAt: new Date().toISOString() })]} />)
    expect(html).toContain('class="op-row hist-row')
    expect(html).not.toContain('data-testid="op-tx"')
    const out = { opId: 'own-3-transfer', kind: 'transfer', amountUsdc: '1500000', to: `0x${'c'.repeat(40)}` } as const
    expect(opLine(op(out))).toBe('Withdrew 1.50 USDC to 0xcccc…cccc')
    expect(opLine(op({ ...out, state: 'submitted' }))).toBe('Withdrawal of 1.50 USDC')
  })
  test('history hides internal attempts and superseded failures', () => {
    const at = (i: number) => `2026-09-26T21:0${i}:00.000Z`
    const op = (opId: string, kind: OpView['kind'], state: OpView['state'], i: number, code?: string): OpView => ({ opId, kind, state, updatedAt: at(i), ...(code ? { code } : {}) })
    const shown = historyOps([
      op('own-1-activate', 'activate', 'failed', 0, 'OWNER_TX_REVERTS'),
      op('own-2-activate', 'activate', 'confirmed', 1),
      op('eng-1-1-op-1-enter_swap', 'enter', 'failed', 2, 'RECON_UNINCLUDABLE'),
      op('eng-1-1-op-2-enter_mint', 'enter', 'confirmed', 3),
      op('eng-1-1-op-3-enter_swap', 'enter', 'proposed', 4),
      op('own-3-transfer', 'transfer', 'failed', 5, 'OWNER_TX_REVERTS'),
      op('own-4-exit', 'exit', 'failed', 6, 'OWNER_TX_ERROR'),
    ]).map((o) => o.opId)
    expect(shown).toEqual(['own-4-exit', 'own-3-transfer', 'eng-1-1-op-2-enter_mint', 'own-2-activate'])
  })
  test('local time, never UTC', () => {
    const now = new Date('2026-09-26T20:30:00')
    expect(localTime(new Date('2026-09-26T19:05:00').toISOString(), now)).toMatch(/^Today /)
    expect(localTime(new Date('2026-09-25T19:05:00').toISOString(), now)).toMatch(/^Yesterday /)
    expect(localTime('2026-09-01T10:00:00Z', now)).not.toContain('UTC')
  })
  test('QR: version 3 for a Base address, finder patterns in place', () => {
    const m = encodeQr(`0x${'a'.repeat(40)}`)
    expect(m.length).toBe(29)
    expect(m[0]!.slice(0, 7).every(Boolean)).toBe(true)
    expect(m[1]![1]).toBe(false)
  })
})

// otto/mamoru#112: one approval lasts a year; in its last weeks a running account is offered the renewal.
describe('renewing the approval', () => {
  const now = Math.floor(Date.now() / 1000)
  const running = (approval: FundingView['approval']): FundingView => ({ ...funded, active: true, approval })

  test('nothing is asked while the approval has months left', async () => {
    const { text, html } = await renderRoute('/', fixtureSession, running({ validUntil: now + 200 * 86_400, renewDue: false, expired: false }))
    expect(html).not.toContain('data-testid="renew"')
    expect(text).not.toContain('Renew approval')
  })

  test('otto/mamoru#470: a guardian pause or an ended approval alone (nothing else flagged) still takes the band', async () => {
    for (const flag of [{ paused: true }, { expired: true }]) {
      const { html, text } = await renderRoute('/', fixtureSession, running({ validUntil: now + 300 * 86_400, renewDue: false, expired: false, ...flag }))
      expect(html).toContain('data-testid="renew"')
      expect(text).toContain('Needs your signature')
    }
  })

  test('in the renewal window the account says the day it ends and offers one tap', async () => {
    const validUntil = now + 12 * 86_400
    const { text, html } = await renderRoute('/', fixtureSession, running({ validUntil, renewDue: true, expired: false }))
    expect(html).toContain('data-testid="renew"')
    // otto/mamoru#470: the band sits above everything: before the actions and Total value.
    expect(html.indexOf('data-testid="renew"')).toBeLessThan(html.indexOf('>Add capital<'))
    expect(text).toContain(`Mamoru's approval ends on ${approvalDay(validUntil)}. Renew it so your money keeps working.`)
    expect(text).toContain('One tap with your passkey. Nothing moves.')
    expect(text).toContain('Sign')
  })

  test('once it has ended the account says what that means for the money', async () => {
    const { text } = await renderRoute('/', fixtureSession, running({ validUntil: now - 3600, renewDue: true, expired: true }))
    expect(text).toContain("Mamoru's approval has ended. Your money is where it was, but Mamoru cannot manage it until you renew.")
  })

  test('a renewal on its way hides the row; history reads it in plain words', async () => {
    const sent: OpView = { opId: 'own-4-renew', kind: 'renew', state: 'submitted', updatedAt: new Date().toISOString() }
    const shown = async (op: OpView) => (await renderRoute('/', fixtureSession, running({ validUntil: now + 12 * 86_400, renewDue: true, expired: false }), { ops: [op] })).html.includes('data-testid="renew"')
    expect(await shown(sent)).toBe(false)
    // otto/mamoru#682: one that nobody signed holds nothing back, nor one that was taken and never moved.
    expect(await shown({ ...sent, state: 'proposed' })).toBe(true)
    expect([await shown({ ...sent, state: 'proposed', prepareId: 'p_5a7e' }), await shown({ ...sent, state: 'proposed', prepareId: 'p_5a7e', updatedAt: new Date(Date.now() - 31 * 60_000).toISOString() })]).toEqual([false, true])
    expect(opLine(sent)).toBe('Renewing approval')
    expect(opLine({ ...sent, state: 'confirmed' })).toBe('Approval renewed')
    expect(opLine({ ...sent, state: 'failed', code: 'OWNER_TX_FAILED' })).toBe('Renewal needs another approval')
  })

  // otto/mamoru#148: owners cannot be messaged, so Home asks in a dialog on arrival, once per visit and approval.
  test('the arrival dialog is asked for only while a running approval is due and no renewal is on its way', () => {
    const due = running({ validUntil: now + 12 * 86_400, renewDue: true, expired: false })
    const key = renewAskFor(due, false)
    expect(key).toBe(`mamoru:renew-asked:${due.address}:${now + 12 * 86_400}`)
    expect(renewAskFor(running({ validUntil: now - 3600, renewDue: true, expired: true }), false)).not.toBeNull()
    expect(renewAskFor(running({ validUntil: now + 200 * 86_400, renewDue: false, expired: false }), false)).toBeNull()
    expect(renewAskFor(running({ validUntil: now + 200 * 86_400, renewDue: false, expired: false, missing: 4 }), false)).toBeNull()
    // #149: a spent grant is asked once too; one at 80% only shows the row.
    const spent = renewAskFor(running({ validUntil: now + 200 * 86_400, renewDue: false, expired: false, usage: { action: 'collect', pool: null, usedBps: 10_000, spent: true } }), false)
    expect(spent).toEndWith(':spent')
    expect(renewAskFor(running({ validUntil: now + 200 * 86_400, renewDue: false, expired: false, usage: { action: 'collect', pool: null, usedBps: 8_000, spent: false } }), false)).toBeNull()
    expect(renewAskFor(due, true)).toBeNull()
    expect(renewAskFor({ ...due, active: false }, false)).toBeNull()
    expect(renewAskFor(undefined, false)).toBeNull()
    // Next year's approval is a new one: its last weeks ask again.
    expect(renewAskFor(running({ validUntil: now + 377 * 86_400, renewDue: true, expired: false }), false)).not.toBe(key)
  })

  test('each approval is asked once per visit, even with storage blocked', () => {
    const store = new Map<string, string>()
    const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) }
    expect(askedBefore('t:a', () => storage)).toBe(false)
    expect(askedBefore('t:a', () => storage)).toBe(true)
    expect(store.get('t:a')).toBe('1')
    const blocked = { getItem: () => { throw new Error('blocked') }, setItem: () => { throw new Error('blocked') } }
    expect(askedBefore('t:b', () => blocked)).toBe(false)
    expect(askedBefore('t:b', () => blocked)).toBe(true)
    // The browser denies storage itself: reading sessionStorage throws a SecurityError.
    const denied = () => { throw new DOMException('denied', 'SecurityError') }
    expect(askedBefore('t:d', denied)).toBe(false)
    expect(askedBefore('t:d', denied)).toBe(true)
    // A key a previous page load of this tab already asked: storage remembers it.
    store.set('t:c', '1')
    expect(askedBefore('t:c', () => storage)).toBe(true)
  })

  test('the dialog is closed until Home has opened in the browser', async () => {
    const { html } = await renderRoute('/', fixtureSession, running({ validUntil: now + 12 * 86_400, renewDue: true, expired: false }))
    expect(html).toContain('data-testid="renew"')
    expect(html).not.toContain('data-testid="renew-dialog"')
  })

  test('an account that is not running is never asked to renew', async () => {
    const { html } = await renderRoute('/', fixtureSession, { ...funded, active: false, approval: null })
    expect(html).not.toContain('data-testid="renew"')
  })

  // otto/mamoru#5: grants left out at activation to fit Base's gas cap are added with one more tap.
  test('an account missing grants is asked for one more approval, months before any renewal', async () => {
    const { text, html } = await renderRoute('/', fixtureSession, running({ validUntil: now + 200 * 86_400, renewDue: false, expired: false, missing: 4 }))
    expect(html).toContain('data-testid="renew"')
    expect(text).toContain('Mamoru is missing part of its approval: in some pools it cannot re-range or collect fees until you add it.')
    expect(text).toContain('One tap with your passkey. Nothing moves.')
    expect(text).not.toContain('Renew approval')
    // When the renewal is due as well, the renewal is what is asked first.
    const both = await renderRoute('/', fixtureSession, running({ validUntil: now + 12 * 86_400, renewDue: true, expired: false, missing: 4 }))
    expect(both.text).toContain('Sign')
  })

  test('the row comes back for the next approval once one lands: a renewal changes the end date, an extension what is missing', () => {
    const due = { validUntil: now + 12 * 86_400, renewDue: true, expired: false, missing: 4 }
    const renewed = { validUntil: now + 365 * 86_400, renewDue: false, expired: false, missing: 4 }
    const extended = { ...renewed, missing: 2 }
    expect(new Set([approvalRowKey(due), approvalRowKey(renewed), approvalRowKey(extended)]).size).toBe(3)
  })

  test('#149: a grant near the end of its usage shows the renewal row before it stops, and says when it has stopped', async () => {
    const year = { validUntil: now + 300 * 86_400, renewDue: false, expired: false }
    const soon = await renderRoute('/', fixtureSession, running({ ...year, usage: { action: 'collect', pool: 'pool:USDC/cbBTC/500', usedBps: 8_000, spent: false } }))
    expect(soon.text).toContain('Mamoru has used most of what this approval allows for collecting fees in USDC / cbBTC. Renew it now so that does not stop.')
    expect(soon.text).toContain('Sign')
    expect(soon.text).toContain('One tap with your passkey. Nothing moves.')
    const spent = await renderRoute('/', fixtureSession, running({ ...year, missing: 4, usage: { action: 'rerange', pool: 'pool:WETH/USDC/3000', usedBps: 10_000, spent: true } }))
    expect(spent.text).toContain('Mamoru has used all that this approval allows for re-ranging in USDC / WETH, so it has stopped doing that. Renew it to start again.')
    expect(spent.text).toContain('Sign')
    // Spent outranks a renewal that is merely due; an approval that ended outranks both.
    expect(approvalTitle({ ...year, renewDue: true, usage: { action: 'enter', pool: null, usedBps: 10_000, spent: true } })).toBe('Mamoru has used all that this approval allows for adding money in its pools, so it has stopped doing that. Renew it to start again.')
    expect(approvalTitle({ ...year, expired: true, usage: { action: 'enter', pool: null, usedBps: 10_000, spent: true } })).toContain('approval has ended')
    expect(new Set([approvalRowKey(year), approvalRowKey({ ...year, usage: { action: 'collect', pool: null, usedBps: 8_000, spent: false } }), approvalRowKey({ ...year, usage: { action: 'collect', pool: null, usedBps: 10_000, spent: true } })]).size).toBe(3)
  })

  test('spec 007 T7: the move to the on-chain action policy is offered on the same row, under a due renewal', async () => {
    const now = Math.floor(Date.now() / 1000)
    const year = { validUntil: now + 300 * 86_400, renewDue: false, expired: false }
    const up = await renderRoute('/', fixtureSession, running({ ...year, upgrade: true }))
    expect(up.text).toContain('it would trade only near the market price, and only the positions it opened')
    expect(up.text).toContain('Sign')
    expect(approvalTitle({ ...year, renewDue: true, upgrade: true })).toContain('approval ends on')
    // otto/mamoru#212: a raised cap is offered as a renewal, with both figures.
    const raised = { ...year, capRaise: { capUsdc: '5000000000', signedUsdc: '1000000000' } }
    expect(approvalTitle(raised)).toMatch(/^Your limit is now 5,?000(\.00)? USDC\. Mamoru keeps to the 1,?000(\.00)? USDC you approved until you renew its approval\.$/)
    expect(approvalHeading(raised).lead).toBe(approvalTitle(raised))
    expect(approvalRowKey(raised)).not.toBe(approvalRowKey(year))
    expect(approvalRowKey({ ...year, upgrade: true })).not.toBe(approvalRowKey(year))
    // otto/mamoru#151: the move to MamoruActionPolicyV2 (v5) says what it adds.
    expect(approvalTitle({ ...year, upgrade: true, upgradePolicy: 'conservador-live-v5' })).toContain('adds to a position it already holds instead of opening another')
    expect(approvalTitle({ ...year, upgrade: true, upgradePolicy: 'conservador-live-v5' })).toContain('a guardian key can pause it but never move funds')
    expect(approvalTitle({ ...year, upgrade: true, upgradePolicy: 'conservador-live-v4' })).toContain('it would trade only near the market price')
  })

  test('otto/mamoru#151 (GPT-6 review P1): the row is keyed on the policy it moves to; a prepared move for another is not signed', () => {
    const now = Math.floor(Date.now() / 1000)
    const year = { validUntil: now + 300 * 86_400, renewDue: false, expired: false }
    const toV4 = { ...year, upgrade: true, upgradePolicy: 'conservador-live-v4' }
    const toV5 = { ...year, upgrade: true, upgradePolicy: 'conservador-live-v5' }
    expect(approvalRowKey(toV4)).not.toBe(approvalRowKey(toV5))
    expect(preparedFitsRow(toV5, { policyId: 'conservador-live-v4' })).toBe(false)
    expect(preparedFitsRow(toV5, { policyId: 'conservador-live-v5' })).toBe(true)
    expect(preparedFitsRow(toV4, { policyId: 'conservador-live-v4' })).toBe(true)
    expect(preparedFitsRow(year, { policyId: 'conservador-live-v2' })).toBe(true)
    expect(preparedFitsRow(toV5, {})).toBe(true)
  })

  test('otto/mamoru#151 (GPT-6 round 2): v5 flag off with the dialog open: the prepared v5 move no longer fits, nothing to approve', () => {
    const now = Math.floor(Date.now() / 1000)
    const year = { validUntil: now + 300 * 86_400, renewDue: false, expired: false }
    const offered = { ...year, upgrade: true, upgradePolicy: 'conservador-live-v5', policyId: 'conservador-live-v4' }
    const v5Move = { policyId: 'conservador-live-v5', move: true }
    expect(preparedFitsRow(offered, v5Move)).toBe(true)
    // The flag goes off: the row offers a plain renewal of the account's own v4.
    const after = { ...year, renewDue: true, policyId: 'conservador-live-v4' }
    expect(preparedFitsRow(after, v5Move)).toBe(false)
    expect(preparedFitsRow(after, { policyId: 'conservador-live-v4', move: true })).toBe(false) // a move where none is offered
    expect(preparedFitsRow(after, { policyId: 'conservador-live-v4', move: false })).toBe(true)
    expect(preparedFitsRow(after, { policyId: 'conservador-live-v5', move: false })).toBe(false)
    expect(preparedFitsRow(offered, { policyId: 'conservador-live-v4', move: false })).toBe(false) // a renewal where a move is offered
    expect(approvalRowKey(after)).not.toBe(approvalRowKey(offered))
  })

  test('#176 on #151: the approval dialog heads a guardian pause and a policy move in their own words', () => {
    const now = Math.floor(Date.now() / 1000)
    const year = { validUntil: now + 300 * 86_400, renewDue: false, expired: false }
    expect(approvalHeading({ ...year, renewDue: true, paused: true }).title).toContain('A guardian key has paused Mamoru')
    expect(approvalHeading({ ...year, renewDue: true, paused: true }).lead).toContain('Renewing its approval ends that pause')
    expect(approvalHeading({ ...year, upgrade: true, upgradePolicy: 'conservador-live-v5' }).lead).toContain('a guardian key can pause it but never move funds')
    expect(approvalHeading({ ...year, upgrade: true, upgradePolicy: 'conservador-live-v4' }).lead).toContain('it would trade only near the market price')
    expect(approvalHeading({ ...year, upgrade: true }).title).not.toContain('every pool')
  })

  test('otto/mamoru#151: a guardian pause is named on the row, with the renewal ending it', () => {
    const now = Math.floor(Date.now() / 1000)
    const year = { validUntil: now + 300 * 86_400, renewDue: true, expired: false }
    expect(approvalTitle({ ...year, paused: true })).toContain('A guardian key has paused Mamoru')
    expect(approvalTitle({ ...year, paused: true })).toContain('Renewing its approval ends that pause')
    expect(approvalRowKey({ ...year, paused: true })).not.toBe(approvalRowKey(year))
  })

    /** Markup to the text it reads as, without the spaces a text dump puts between elements. */
    const plain = (html: string) => html.replace(/<[^>]+>/g, '').replace(/&#x27;|&#39;/g, "'").replace(/&amp;/g, '&')

    test('#176, #225: once prepared, the dialog shows every signed line read or word for word, and the exact text one tap away', () => {
    const summary = [
      "Renew Mamoru's approval on your Safe 0x5a7E00000000000000000000000000000000001e",
      'Engine key 0x1111111111111111111111111111111111111111 may keep doing the same kinds of actions for 365 more days, within new limits counted from zero, sized for deposits up to 1,000.00 USDC (the cap you signed):',
      'In WETH/USDC 0.30%: swaps, new positions and withdrawals only within 1.00% of the 30- and 5-minute average price; swaps and new positions worth at most 70.00 USDC a day and 350.00 USDC in total on this approval',
      'In USDC/cbBTC 0.05%: USDC swapped in at most 25.00 per swap and 50.00 in total',
      'The approval it replaces is revoked in the same transaction',
      'Nothing is moved: your positions stay as they are',
    ]
    const { text, html } = render(<ApprovalBody lead="It ends soon." summary={summary} busy={null} error={null} onPrepare={() => {}} onApprove={() => {}} onLater={() => {}} locale="en" />)
    // #41: the exact text, every line in its order, under a disclosure next to Approve.
    expect(html).toContain('data-testid="review"')
    const signed = [...html.slice(html.indexOf('data-testid="review"')).matchAll(/<li>(.*?)<\/li>/g)].map((m) => plain(m[1]!))
    expect(signed).toEqual(summary)
    // #225: the read view. A pool line it knows becomes a card with each of its figures.
    expect(text).toContain('Limits per pool')
    expect(html).toContain('±1.00%')
    expect(text).toContain('70.00')
    expect(text).toContain('350.00')
    expect(text).toContain('What changes')
    expect(text).toContain('Your current approval is revoked in the same transaction.')
    expect(text).toContain('Nothing moves now: your positions stay as they are.')
    // A line no reader knows stays in the view itself, word for word: nothing signed is only folded away.
    const also = html.slice(html.indexOf('data-testid="also-signed"'))
    expect(also).toContain('USDC swapped in at most <strong class="signed-num">25.00</strong> per swap')
    expect(signedFacts(summary)).toEqual({ days: 365, capUsdc: '1,000.00', pools: ['WETH/USDC 0.30%', 'USDC/cbBTC 0.05%'] })
    expect(text).toContain('Approve with passkey')
    // A line the reader does not know could be a split approval's step: no "one signature" claim then (GPT-6 review).
    expect(text).not.toContain('One passkey signature')
    const known = render(<ApprovalBody lead="x" summary={[summary[0]!, summary[2]!, summary[5]!]} busy={null} error={null} onPrepare={() => {}} onApprove={() => {}} onLater={() => {}} locale="en" />)
    expect(known.text).toContain('One passkey signature')
    // The head is in the view: what is renewed, on which Safe.
    expect(text).toContain("Renews Mamoru's approval on your Safe:")
    expect(text).toContain('0x5a7E00000000000000000000000000000000001e')
    // Figures are emphasized, never rewritten: the text reads as signed, and "v3" stays plain.
    const line = 'It also keeps acting on any Uniswap v3 position: at most 256 transactions, 1,000.00 USDC'
    const emph = render(<Emph text={line} />)
    expect(emph.text).toBe(line)
    expect(emph.html).toContain('<strong class="signed-num">256</strong>')
    expect(emph.html).toContain('<strong class="signed-num">1,000.00</strong>')
    expect(emph.html).not.toContain('<strong class="signed-num">3</strong>')
    // Before it is prepared: the brief and one action to review it, no signed lines yet.
    const before = render(<ApprovalBody lead="It ends soon." summary={null} busy={null} error={null} onPrepare={() => {}} onApprove={() => {}} onLater={() => {}} locale="en" />)
    expect(before.html).not.toContain('data-testid="review"')
    expect(before.text).toContain('Review')
    expect(before.text).toContain('Nothing moves now')
  })

    test("#225 review round 2: a split approval's Finish head is not read, so it is in the view word for word", () => {
    const finish = "Finish Mamoru's approval on your Safe 0x5a7E00000000000000000000000000000000001e: WETH/USDC 0.30%"
    const { html, text } = render(<ApprovalBody lead="x" summary={[finish, 'Nothing is moved now: your positions stay as they are']} busy={null} error={null} onPrepare={() => {}} onApprove={() => {}} onLater={() => {}} locale="en" />)
    const also = html.slice(html.indexOf('data-testid="also-signed"'), html.indexOf('data-testid="review"'))
    expect(plain(also)).toContain(finish)
    expect(text).not.toContain('One passkey signature')
  })

    test('#225: the dialog title and lead follow the reader language, case by case as in English', () => {
    const now = Math.floor(Date.now() / 1000)
    const year = { validUntil: now + 300 * 86_400, renewDue: false, expired: false }
    const cases = [
      { ...year, paused: true },
      { ...year, expired: true },
      { ...year, usage: { action: 'collect' as const, pool: null, usedBps: 10_000, spent: true } },
      { ...year, renewDue: true },
      { ...year, upgrade: true, upgradePolicy: 'conservador-live-v5' },
      year,
    ]
    for (const a of cases) {
      const en = approvalHeading(a)
      expect(approvalHeading(a, 'en')).toEqual(en)
      for (const locale of ['es', 'ja'] as const) {
        const h = approvalHeading(a, locale)
        expect(h.title).not.toBe(en.title)
        expect(h.lead).not.toBe(en.lead)
      }
    }
    // Each case maps to its own copy, in the English order (peer review round 1).
    const es = (x: Parameters<typeof approvalHeading>[0]) => approvalHeading(x, 'es')
    expect(es({ ...year, paused: true, expired: true }).title).toBe('Una clave guardiana ha pausado Mamoru')
    expect(es({ ...year, expired: true, renewDue: true }).title).toBe('La aprobación de Mamoru ha terminado')
    expect(es({ ...year, usage: { action: 'rerange', pool: null, usedBps: 10_000, spent: true }, renewDue: true }).title).toBe('Mamoru ha dejado de recentrar en sus pools')
    expect(es({ ...year, renewDue: true, usage: { action: 'enter', pool: null, usedBps: 8_000, spent: false } }).lead).toMatch(/^Termina el /)
    expect(es({ ...year, usage: { action: 'enter', pool: null, usedBps: 8_000, spent: false }, upgrade: true }).title).toBe('Renueva antes de que se agote un límite')
    expect(es({ ...year, capRaise: { capUsdc: '1000000000', signedUsdc: '350000000' }, upgrade: true }).lead).toMatch(/^Tu límite ahora es 1,000(\.00)? USDC/)
    expect(es({ ...year, upgrade: true }).lead).toMatch(/^Ahora puedes poner límites más estrictos a Mamoru/)
    expect(approvalHeading({ ...year, capRaise: { capUsdc: '1000000000', signedUsdc: '350000000' } }, 'ja').lead).toContain('の上限内にとどまります')
    expect(approvalHeading({ ...year, paused: true }, 'es').lead).toContain('solo si sabes por qué se pausó')
    expect(approvalHeading({ ...year, upgrade: true, upgradePolicy: 'conservador-live-v5' }, 'ja').lead).toContain('ガーディアン鍵')
  })

    test('#225: the dialog speaks Spanish and Japanese; the signed text stays as signed', () => {
    const summary = ['In WETH/USDC 0.30%: swaps, new positions and withdrawals only within 1.00% of the 30- and 5-minute average price; swaps and new positions worth at most 70.00 USDC a day and 350.00 USDC in total on this approval']
    const es = render(<ApprovalBody lead="x" summary={summary} busy={null} error={null} onPrepare={() => {}} onApprove={() => {}} onLater={() => {}} locale="es" />)
    expect(es.text).toContain('Límites por pool')
    expect(es.text).toContain('Aprobar con passkey')
    expect(plain(es.html)).toContain(summary[0]!)
    const ja = render(<ApprovalBody lead="x" summary={summary} busy={null} error={null} onPrepare={() => {}} onApprove={() => {}} onLater={() => {}} locale="ja" />)
    expect(ja.text).toContain('プールごとの上限')
    expect(plain(ja.html)).toContain(summary[0]!)
  })

    test('#225 review: the head after the pause warning is still the head, and the v5 move names the new version', () => {
    const safe = '0x967f0e9f4d7aF2F65fCfbdE7b3CcDEe4F320D2dF'
    const summary = ['A guardian key has paused Mamoru on this Safe. This renewal ends that pause: approve it only if you know why it was paused', `Renew Mamoru's approval on your Safe ${safe} and move it to the new version of its on-chain limits`]
    const { html } = render(<ApprovalBody lead="x" summary={summary} busy={null} error={null} onPrepare={() => {}} onApprove={() => {}} onLater={() => {}} locale="en" />)
    expect(plain(html)).toContain(`Renews Mamoru's approval on your Safe and moves it to the new version of its limits: ${safe}`)
    expect(html).not.toContain('data-testid="also-signed"')
  })

    test('#225 review: the network fee keeps the gas-price limit per gas, apart from the per-transaction one, in every language', () => {
    const summary = ["Each engine transaction pays at most 0.00052 ETH of network fee (at most 0.1 gwei per gas), from your Safe's ETH; these grants allow 104,064 transactions in all"]
    const fee = (locale: 'en' | 'es' | 'ja') => plain(render(<ApprovalBody lead="x" summary={summary} busy={null} error={null} onPrepare={() => {}} onApprove={() => {}} onLater={() => {}} locale={locale} />).html)
    expect(fee('en')).toContain('at most 0.00052 ETH per engine transaction (at most 0.1 gwei per gas)')
    expect(fee('es')).toContain('como mucho 0.00052 ETH por transacción del motor (como mucho 0.1 gwei por unidad de gas)')
    expect(fee('ja')).toContain('ガス 1 単位あたり最大 0.1 gwei')
  })

    test('history reads an extension in its own words', () => {
    const op: OpView = { opId: 'own-5-renew', kind: 'renew', state: 'confirmed', updatedAt: '2026-10-15T10:00:00Z', extend: true }
    expect(opLine(op)).toBe('Approval extended')
    expect(opLine({ ...op, state: 'submitted' })).toBe('Extending approval')
  })
})

// otto/mamoru#122 and #121: every token counts and shows, and the account says what Mamoru is doing between steps.
describe('funds by token and what Mamoru is doing', () => {
  // Ot's beta account after the first step: 5 USDC in, 1.25 swapped to USDT and waiting for its mint.
  const midEntry: FundingView = {
    ...funded,
    active: true,
    usdc: '3748000',
    cbbtc: '0',
    positions: [],
    idle: [
      { token: 'USDC', amount: '3748000', decimals: 6, valueUsdc: '3748000' },
      { token: 'USDT', amount: '1253694', decimals: 6, valueUsdc: '1253694' },
    ],
    engine: { placing: true, nextReviewAt: new Date(Date.now() + 5_000).toISOString() },
  }

  test('the total counts the USDT too: 5 in, 5 shown', () => {
    expect(usd(split(midEntry, null).total)).toBe('5.00')
    // An operator that does not list tokens yet: the old sum, as before.
    expect(usd(split({ ...midEntry, idle: undefined }, null).total)).toBe('3.74')
  })

  test('Home says the money is being placed; the idle note counts every token in USDC (otto/mamoru#486: no per-token list)', async () => {
    const { text, html } = await renderHome(fixtureSession, midEntry)
    expect(text).toContain('Total value Hide 5.00 USDC')
    // otto/mamoru#486: one idle note, every token counted in its USDC value; the status line says it is being placed.
    expect(text).toContain('Putting 3.74 USDC to work.')
    expect(text).toContain('Idle 5.00 USDC waits for the next move.')
    expect(html).not.toContain('data-testid="idle-token"')
    expect(text).toContain('Putting 3.74 USDC to work. A few seconds.')
  })

  test('holdings add what is outside and what is in positions, per token, largest first', () => {
    const f: FundingView = {
      ...midEntry,
      positions: [
        {
          tokenId: '1', pool: 'pool:USDC/USDT/100', liquidity: '1', inRange: true, amountUsdc: '1000000', amountCbbtc: '0', valueUsdc: '2500000',
          amounts: [
            { token: 'USDC', amount: '1000000', decimals: 6, valueUsdc: '1000000' },
            { token: 'USDT', amount: '1500000', decimals: 6, valueUsdc: '1500000' },
          ],
        },
      ],
    }
    const rows = holdings(f)!
    expect(rows.map((h) => [h.token, String(h.amount), String(h.valueUsdc), String(h.idle), String(h.working)])).toEqual([
      ['USDC', '4748000', '4748000', '3748000', '1000000'],
      ['USDT', '2753694', '2753694', '1253694', '1500000'],
    ])
    // Without values per token (an older operator) there is no split to show, rather than a wrong one.
    expect(holdings({ ...f, idle: undefined })).toBeNull()
  })

  // otto/mamoru#549: the cruise line needs something placed.
  const placedPos: FundingView['positions'][number] = { tokenId: '9', pool: 'pool:USDC/cbBTC/500', liquidity: '1', inRange: true, amountUsdc: '50000000', amountCbbtc: '0' }
  // otto/mamoru#549 r2 (Ot, 8 Dec): collected fees under the savings floor wait on purpose, named with the floor they need.
  test('collected fees waiting for the savings floor are named, never idle money; working needs 95% placed', () => {
    const at = new Date('2026-10-11T21:30:00Z').toISOString()
    const sw = { pendingUsdc: '2400000', floorUsdc: '5000000' }
    // 2.40 of 52.40 waits (under 5%): still working, and the fees are named.
    const small = engineStatus({ ...midEntry, positions: [placedPos], usdc: '2400000', idle: [], engine: { placing: false, nextReviewAt: at, savingsWait: sw } })!
    expect(small.tier).toBe('working')
    expect(small.line).toStartWith('Your money is working. 2.40 USDC waits to reach the 5.00 minimum. Next check at ')
    // otto/mamoru#655: what waits under the savings minimum is not counted against the 95%: the same fees on a 10 USDC
    // position are still working, the minimum being what they wait for.
    const tiny = { ...placedPos, amountUsdc: '10000000' }
    const big = engineStatus({ ...midEntry, positions: [tiny], usdc: '2400000', idle: [], engine: { placing: false, nextReviewAt: at, savingsWait: sw } })!
    expect(big.tier).toBe('working')
    expect(big.line).toStartWith('Your money is working. 2.40 USDC waits to reach the 5.00 minimum.')
    // Idle money beyond the fees, with no code from the engine and above the minimum: no reason to give, so none is made up;
    // the 5.00 no reason covers is named as not placed yet (the larger amount), and 5.00 of 57.40 apart (8.7%) is not working.
    const both = engineLine({ ...midEntry, positions: [placedPos], usdc: '7400000', idle: [], engine: { placing: false, nextReviewAt: at, savingsWait: sw } })!
    expect(both).toStartWith('5.00 USDC is not placed yet. Next check at ')
    // Round 2 review: the last review's fees never count more than the USDC held now (a withdrawal spent them).
    expect(engineStatus({ ...midEntry, positions: [placedPos], usdc: '0', idle: [], engine: { placing: false, nextReviewAt: at, savingsWait: sw } })!.line).toStartWith('Your money is working. Next check at ')
    // A follow-up step puts to work only what is not fees.
    expect(engineLine({ ...midEntry, positions: [placedPos], usdc: '2400000', idle: [], engine: { placing: true, nextReviewAt: at, savingsWait: sw } })).toBe('Placing your money. The next step starts in a few seconds.')
    // A range move rejoins only what is not fees.
    const home = { chainId: 8453, idle: [{ token: 'USDC', amount: '7400000', decimals: 6, valueUsdc: '7400000' }] }
    const withMap = { ...midEntry, positions: [placedPos], usdc: '7400000', idle: [], money: { totalUsdc: '57400000', complete: true, chains: [home], inFlight: [] }, engine: { placing: false, nextReviewAt: at, savingsWait: sw } } as unknown as FundingView
    expect(engineLine(withMap, 'pool:USDC/cbBTC/500')!).toStartWith('5.00 USDC waits to rejoin USDC/cbBTC. Next check at ')
    // 95% with no fees: 0.60 idle next to 10 placed (94.3%) is not working, and with no minimum from the operator (an older one) the page does not know what it waits for.
    const old = engineStatus({ ...midEntry, positions: [tiny], usdc: '600000', idle: [], engine: { placing: false, nextReviewAt: at } })!
    expect(old.tier).toBe('waiting')
    expect(old.line).toMatch(/^0\.60 USDC is not placed yet\. Next check at \d\d:\d\d\.$/)
    // The same with the operator's vault minimum (1.00): the 0.60 is under it, cannot be placed, and is not counted, so it is working.
    const sent = engineStatus({ ...midEntry, positions: [tiny], usdc: '600000', idle: [], engine: { placing: false, nextReviewAt: at, vaultMinUsdc: '1000000' } })!
    expect(sent.tier).toBe('working')
    expect(sent.line).toStartWith('Your money is working. 0.60 USDC waits to reach the 1.00 minimum. Next check at ')
    // Money in flight counts in the whole: 50 placed, 0.60 fees, 20 on its way is 70% placed.
    const hop = { id: 'b1', kind: 'bridge', from: 1, to: 8453, recipient: '0x0', amountUsdc: '20000000', stage: 'sending' }
    const flying = { ...midEntry, positions: [placedPos], usdc: '600000', idle: [], money: { totalUsdc: '70600000', complete: true, chains: [{ chainId: 8453, idle: [{ token: 'USDC', amount: '600000', decimals: 6, valueUsdc: '600000' }] }], inFlight: [hop] }, engine: { placing: false, nextReviewAt: at, savingsWait: { pendingUsdc: '600000', floorUsdc: '1000000' } } } as unknown as FundingView
    const fl = engineStatus(flying)!
    expect(fl.tier).toBe('waiting')
    expect(fl.line).toContain('20.00 USDC waits to move to your other network.')
    // otto/mamoru#692: it has its own row or line, so it is not named twice; nor is the next one in its place, which is under Positions.
    const named = engineStatus(flying, null, true)!
    expect(named.tier).toBe('waiting')
    expect(named.line).toMatch(/^Next check at \d\d:\d\d\.$/)
    const crossing = { ...flying, progress: { step: 'bridging', pool: 'pool:WMON/USDC/3000', since: at, bridge: { chainId: 143, amountUsdc: '20000000', state: 'sending' } } } as unknown as FundingView
    expect(shownStatus(null, crossing)!.line).toStartWith('Moving 20.00 USDC to Monad')
    expect(shownStatus(null, crossing, null, true)).toEqual(named)
    // A gap the map lists no transfer for is not called one.
    const gap = engineStatus({ ...flying, money: { ...flying.money!, inFlight: [] } } as FundingView)!
    expect(gap.tier).toBe('waiting')
    expect(gap.line).not.toContain('other network')
    // Over the cap: the owner's sentence alone, first.
    expect(engineLine({ ...midEntry, positions: [placedPos], usdc: '7400000', idle: [], exposure: { overUsdc: '5000000', capUsdc: '50000000' }, engine: { placing: false, nextReviewAt: at, savingsWait: sw } } as unknown as FundingView)!).toStartWith('5.00 USDC above your 50 USDC limit stays idle.')
    expect(engineLine({ ...midEntry, positions: [placedPos], usdc: '500000', idle: [], engine: { placing: false, nextReviewAt: at } })!).toStartWith('Your money is working.')
  })
  test('between operations a running account says when Mamoru looks again; a stopped one says nothing', () => {
    const at = new Date('2026-10-11T21:30:00Z').toISOString()
    // otto/mamoru#655: all placed is the state alone, then the next check, in one shape for every account.
    const line = engineLine({ ...midEntry, positions: [placedPos], usdc: '50000', idle: [], engine: { placing: false, nextReviewAt: at } })!
    expect(line).toMatch(/^Your money is working\. Next check at \d\d:\d\d\.$/)
    expect(engineLine({ ...midEntry, positions: [placedPos], usdc: '500000', idle: [], engine: { placing: false, nextReviewAt: at } })!).toStartWith('Your money is working.')
    // Idle money with no code from the engine and no way to know why: the fact alone, never "waiting to be placed".
    expect(engineLine({ ...midEntry, engine: { placing: false, nextReviewAt: at } })).toMatch(/^5\.00 USDC is not placed yet\. Next check at \d\d:\d\d\.$/)
    expect(engineLine({ ...midEntry, engine: { placing: false, nextReviewAt: at } }, 'pool:USDC/cbBTC/500')!.startsWith('5.00 USDC waits to rejoin USDC/cbBTC. Next check at ')).toBe(true)
    expect(engineLine({ ...midEntry, engine: { placing: true, nextReviewAt: at } })).toBe('Putting 3.74 USDC to work. A few seconds.')
    expect(engineLine({ ...midEntry, usdc: '10000', engine: { placing: true, nextReviewAt: at } })).toBe('Placing your money. The next step starts in a few seconds.')
    // otto/mamoru#549: the dot's tier: acting pulses, waiting and working stand still.
    expect(shownStatus(null, { ...midEntry, engine: { placing: true, nextReviewAt: at } })!.tier).toBe('acting')
    expect(shownStatus(null, { ...midEntry, engine: { placing: false, nextReviewAt: at } })!.tier).toBe('waiting')
    expect(shownStatus(null, { ...midEntry, positions: [placedPos], usdc: '0', idle: [], engine: { placing: false, nextReviewAt: at } })!.tier).toBe('working')
    // Nothing placed and nothing idle: no line (the panel says nothing is in a position), never the cruise line.
    expect(engineLine({ ...midEntry, usdc: '0', idle: [], engine: { placing: false, nextReviewAt: at } })).toBeNull()
    // The move is the home chain's: idle money elsewhere is never named as rejoining it, and only Base's idle is.
    const map = (base: string, monad: string) => ({ chains: [{ chainId: 8453, idle: [{ token: 'USDC', amount: base, decimals: 6, valueUsdc: base }] }, { chainId: 143, idle: [{ token: 'USDC', amount: monad, decimals: 6, valueUsdc: monad }] }] }) as unknown as FundingView['money']
    const withMap = (base: string, monad: string) => ({ ...midEntry, money: map(base, monad), idle: [{ token: 'USDC', amount: String(BigInt(base) + BigInt(monad)), decimals: 6, valueUsdc: String(BigInt(base) + BigInt(monad)) }], engine: { placing: false, nextReviewAt: at } })
    expect(engineLine(withMap('0', '50000000'), 'pool:USDC/cbBTC/500')).toMatch(/^50\.00 USDC is not placed yet\. Next check at \d\d:\d\d\.$/)
    expect(engineLine(withMap('100000000', '500000'), 'pool:USDC/cbBTC/500')).toStartWith('100.00 USDC waits to rejoin USDC/cbBTC.')
    // An older view (no idle list) with cbBTC outside a position: never all working.
    expect(engineLine({ ...midEntry, positions: [placedPos], usdc: '0', cbbtc: '1000', idle: undefined, engine: { placing: false, nextReviewAt: at } })).toBeNull()
    // An exit-only position out of range: no promise of a re-entry.
    expect(engineLine({ ...midEntry, positions: [{ ...placedPos, inRange: false }], usdc: '0', idle: [], engine: { placing: false, nextReviewAt: at, rangeHolds: [{ tokenId: '9', code: 'DECIDE_RANGE_EXIT_ONLY' }] } })).toStartWith('USDC/cbBTC is out of range. Mamoru is leaving this pool, so it does not re-centre it.')
    // A few wei of WETH valued at 0 are rounding: still the cruise line.
    expect(engineLine({ ...midEntry, positions: [placedPos], usdc: '0', idle: [{ token: 'WETH', amount: '754', decimals: 18, valueUsdc: '0' }], engine: { placing: false, nextReviewAt: at } })).toStartWith('Your money is working.')
    expect(engineLine({ ...midEntry, active: false })).toBeNull()
    expect(engineLine({ ...midEntry, engine: null })).toBeNull()
  })

  test('otto/mamoru#212: past the cap new money stays idle and says so; another network unread says so', () => {
    const at = new Date('2026-10-27T10:00:00Z').toISOString()
    const engine = { placing: false, nextReviewAt: at }
    const over = engineLine({ ...midEntry, usdc: '500000000', exposure: { totalUsdc: '1500000000', capUsdc: '1000000000', overUsdc: '500000000' }, engine })!
    expect(over).toMatch(/^500\.00 USDC above your 1,?000(\.00)? USDC limit stays idle\.$/)
    // Over only by what the positions gained: the idle USDC is what stays idle, nothing is sold.
    expect(engineLine({ ...midEntry, usdc: '20000000', exposure: { totalUsdc: '1500000000', capUsdc: '1000000000', overUsdc: '500000000' }, engine })).toMatch(/^20\.00 USDC above your/)
    expect(engineLine({ ...midEntry, positions: [placedPos], usdc: '0', idle: [], exposure: { totalUsdc: '900000000', capUsdc: '1000000000', overUsdc: '0' }, engine })!.startsWith('Your money is working.')).toBe(true)
    expect(engineLine({ ...midEntry, exposure: { totalUsdc: '900000000', capUsdc: '1000000000', overUsdc: '0', peerUnavailable: true }, engine })).toBe("No new moves for now: can't read your balance on the other network. Retrying shortly.")
  })

  test('money held back on purpose says why and when it was checked (otto/mamoru#128)', () => {
    const at = new Date('2026-10-16T10:00:00Z').toISOString()
    // As much idle as the wait: a reason never names more than the USDC held now, and the rest is not placed yet (otto/mamoru#655).
    const money = (raw: string): FundingView => ({ ...midEntry, usdc: raw, idle: [{ token: 'USDC', amount: raw, decimals: 6, valueUsdc: raw }] })
    const depth = engineLine({ ...money('40000000'), engine: { placing: false, nextReviewAt: at, reviewedAt: at, waiting: [{ bucket: 'stables', pool: 'pool:USDC/USDT/100', code: 'DECIDE_WAIT_DEPTH', amountUsdc: '40000000' }] } })!
    expect(depth.startsWith("40.00 USDC waits because USDC/USDT can't take more right now. Next check at ")).toBe(true)
    const fall = engineLine({ ...money('12500000'), engine: { placing: false, nextReviewAt: at, reviewedAt: at, waiting: [{ bucket: 'btc-usdc', pool: 'pool:USDC/cbBTC/500', code: 'DECIDE_ENTRY_PAUSED_FALL', amountUsdc: '12500000' }] } })!
    expect(fall.startsWith('12.50 USDC waits because cbBTC is falling fast. Next check at ')).toBe(true)
    const many = engineLine({ ...money('50000000'), engine: { placing: false, nextReviewAt: at, reviewedAt: at, waiting: [{ bucket: 'stables', pool: 'pool:USDC/USDT/100', code: 'DECIDE_WAIT_DEPTH', amountUsdc: '40000000' }, { bucket: 'btc-usdc', pool: 'pool:USDC/cbBTC/500', code: 'DECIDE_ENTRY_PAUSED_FALL', amountUsdc: '10000000' }] } })!
    expect(many.startsWith("50.00 USDC waits in 2 pools because some can't take more right now, and some are falling fast. Next check at ")).toBe(true)
    // otto/mamoru#549, #655: every code the engine sends has its reason; an unknown one names none (no text is made up).
    const one = (code: string, pool: string | null = null) => engineLine({ ...money('20000000'), engine: { placing: false, nextReviewAt: at, waiting: [{ bucket: 'b', pool, code, amountUsdc: '20000000' }] } })!
    expect(one('DECIDE_WAIT_GAS')).toStartWith('20.00 USDC waits until moving it is worth the gas. Next check at ')
    expect(one('DECIDE_ENTRY_PAUSED_SCHEDULED')).toStartWith('20.00 USDC waits because new moves are paused for now.')
    expect(one('DECIDE_WAIT_BRIDGE')).toStartWith('20.00 USDC waits to move to your other network.')
    expect(one('DECIDE_WAIT_BUDGET')).toStartWith("20.00 USDC waits because your plan's share for the vault is full right now.")
    expect(one('DECIDE_WAIT_VAULT_LIQUIDITY')).toStartWith("20.00 USDC waits because the vault can't take it right now.")
    expect(one('DECIDE_WAIT_RENEWAL')).toStartWith('20.00 USDC waits for your approval.')
    expect(one('DECIDE_SOMETHING_NEW')).toMatch(/^20\.00 USDC is not placed yet\. Next check at \d\d:\d\d\.$/)
    // A wait without a pool names none; depth here and on a remote pool group as one reason.
    expect(one('DECIDE_WAIT_DEPTH', null)).toStartWith("20.00 USDC waits because the pool can't take more right now.")
    const two = engineLine({ ...money('30000000'), engine: { placing: false, nextReviewAt: at, waiting: [{ bucket: 'a', pool: 'pool:USDC/USDT/100', code: 'DECIDE_WAIT_DEPTH', amountUsdc: '20000000' }, { bucket: 'b', pool: null, code: 'REMOTE_DEPTH_BELOW_BUDGET', amountUsdc: '10000000' }] } })!
    expect(two).toStartWith("30.00 USDC waits in 2 pools because they can't take more right now.")
    // Idle well beyond what a reason covers: the reason covers what it names; the larger rest is named as not placed yet.
    expect(engineLine({ ...midEntry, usdc: '60000000', idle: [{ token: 'USDC', amount: '60000000', decimals: 6, valueUsdc: '60000000' }], engine: { placing: false, nextReviewAt: at, waiting: [{ bucket: 'b', pool: null, code: 'DECIDE_WAIT_GAS', amountUsdc: '1000000' }] } })).toStartWith('59.00 USDC is not placed yet.')
    // Placing wins: the engine is already moving that money.
    expect(engineLine({ ...midEntry, engine: { placing: true, nextReviewAt: at, waiting: [{ bucket: 'stables', pool: null, code: 'DECIDE_WAIT_DEPTH', amountUsdc: '1' }] } })).toBe('Putting 3.74 USDC to work. A few seconds.')
  })

  test('what a swap or a mint rounds off (under a cent per token) counts in the total and is not listed', async () => {
    // Ot's beta account once placed: three positions and a few millionths left in four tokens.
    const placed: FundingView = {
      ...midEntry,
      usdc: '313',
      idle: [
        { token: 'USDC', amount: '313', decimals: 6, valueUsdc: '313' },
        { token: 'cbBTC', amount: '4', decimals: 8, valueUsdc: '3300' },
        { token: 'USDT', amount: '1646', decimals: 6, valueUsdc: '1646' },
        { token: 'WETH', amount: '754', decimals: 18, valueUsdc: '0' },
      ],
      engine: { placing: false, nextReviewAt: null },
      positions: [
        {
          tokenId: '1', pool: 'pool:USDC/USDT/100', liquidity: '1', inRange: true, amountUsdc: '1242700', amountCbbtc: '0', valueUsdc: '2497200',
          amounts: [
            { token: 'USDC', amount: '1242700', decimals: 6, valueUsdc: '1242700' },
            { token: 'USDT', amount: '1254500', decimals: 6, valueUsdc: '1254500' },
          ],
        },
      ],
    }
    const s = split(placed, null)
    expect(s.idleTokens).toEqual([])
    expect(s.idle).toBe(5259n)
    expect(s.total).toBe(2_502_459n)
    expect(holdings(placed)!.map((h) => h.token)).toEqual(['USDT', 'USDC'])
    const { text, html } = await renderRoute('/', fixtureSession, placed)
    expect(html).not.toContain('data-testid="idle-token"')
    // Under dust: no idle note at all.
    expect(html).not.toContain('data-testid="idle-note"')
    expect(text).not.toContain('Idle 0.00')
  })

  test('an account with nothing in progress keeps the plain label', async () => {
    const { text } = await renderHome(fixtureSession, { ...midEntry, engine: { placing: false, nextReviewAt: null } })
    expect(text).toContain('Idle 5.00 USDC waits for the next move.')
    expect(text).not.toContain('Putting')
  })
})

// otto/mamoru#208 (review of PR #133): an outage while Home is open keeps the last good read in the cache; it must
// still read as past, with the notice and both actions off, and go back to live when a poll succeeds.
describe('live balance down', () => {
  const lastBalance = { totalUsd: '6001234', readAt: new Date(Date.now() - 3 * 60 * 60_000).toISOString() }
  test('loaded, then the poll fails: the cached read is shown as past, notice up, Add and Withdraw off', async () => {
    const { text, html } = await renderRoute('/', fixtureSession, funded, { fundingDown: true, lastBalance })
    expect(text).toContain('Last reading 5 min ago')
    expect(text).toContain('Mamoru is not answering. Retrying.')
    expect(html).not.toContain('class="wc-note"')
    expect(html).toMatch(/data-testid="withdraw-button"[^>]*disabled/)
    expect(html).toContain('tr-tv past')
    // Review round 2: nothing below reads the cached funding as current — no cards with actions, no rates from it.
    expect(text).not.toContain('Working capital')
    expect(text).toContain('vs. idle USDC n/a')
  })
  test('never loaded in this tab: the D1 snapshot is the past reading', async () => {
    const { text } = await renderRoute('/', fixtureSession, undefined, { fundingDown: true, lastBalance })
    expect(text).toContain('6.00')
    expect(text).toContain('Last reading 3 h ago')
    expect(text).toContain('vs. idle USDC n/a')
  })
  test('never loaded, a retry in flight: still the past reading and the notice, never 0.00 with Add on', async () => {
    const { text, html } = await renderRoute('/', fixtureSession, undefined, { fundingDown: 'retrying', lastBalance })
    expect(text).toContain('Last reading 3 h ago')
    expect(text).toContain('Mamoru is not answering. Retrying.')
    expect(text).not.toContain('0.00 USDC')
    expect(html).toMatch(/<button type="button" class="tr-btn dark" disabled/)
  })
  test('loaded, then down: the security notice stays available (it does not need the balance)', async () => {
    const { html } = await renderRoute('/', { ...fixtureSession, address: FIXTURE_ADDRESS, accountSecurity: true }, funded, { fundingDown: true, lastBalance, security: guardianStatus(0) })
    expect(html).toContain('data-testid="security-note"')
    expect(html).not.toMatch(/disabled=""[^>]*data-testid="security-review"/)
  })
  test('never loaded and no snapshot: the error says the money stays on-chain', async () => {
    const { text, html } = await renderHome(fixtureSession, undefined, { fundingDown: true })
    expect(text).toContain('Mamoru is not answering. Retrying.')
    expect(text).toContain('Could not load your balance. Your money stays in your account.')
    // No balance, and no 0.00 either.
    expect(text).not.toContain('0.00')
    // Review round 4: Add is off too, past reading or not; its dialog needs the live read.
    expect(html).toMatch(/<button type="button" class="tr-btn dark" disabled/)
  })
  test('the poll succeeds again: live, no past marking, no notice', async () => {
    const { text, html } = await renderHome(fixtureSession, funded, { lastBalance })
    expect(text).not.toContain('Last reading')
    expect(text).not.toContain('not answering')
    expect(html).not.toContain('tr-tv past')
    expect(text).toContain('Working capital')
    expect(text).not.toContain('no live read')
  })
})
