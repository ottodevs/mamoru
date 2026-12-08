import { describe, expect, test } from 'bun:test'
import type { FundingView, MoneyMap, OpView, SessionView } from '@mamoru/domain'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { ApiContext } from '../../src/web/api/client.ts'
import { queryKeys } from '../../src/web/api/queries.ts'
import { fixtureClient, fixtureConfig, fixtureFunding, fixtureSession } from '../../src/web/fixtures/client.ts'
import { FIXTURE_ACCOUNT_KEY, FIXTURE_ADDRESS } from '../../src/web/fixtures/empty-account.ts'
import { poolsResponse } from '../../src/web/fixtures/pools.ts'
import { emptyAccount, nothingToWithdraw, type EmptyInputs } from '../../src/web/lib/empty-account.ts'
import { split } from '../../src/web/lib/money.ts'
import { headActions, HomeView, WithdrawDialog } from '../../src/web/routes/home.tsx'
import { buildRouter } from '../../src/web/router.tsx'
import { fixtureStats } from '../../src/web/fixtures/stats.ts'
import { ExampleAccount, ExampleNotice } from '../../src/web/components/example-account.tsx'
import { render } from './render.ts'

// otto/mamoru#521: a signed-in account with nothing in it opens on the deposit, behind the /ops flag deposit_first_empty.

const zero: FundingView = { ...fixtureFunding, usdc: '0', cbbtc: '0', positions: [] }
const tx = (n: number) => `0x${String(n).repeat(64)}` as `0x${string}`
const deposit: OpView = { opId: `dep-${tx(1)}-0`, kind: 'deposit', state: 'confirmed', amountUsdc: '20000000', txHash: tx(1), updatedAt: '2026-11-20T09:00:00.000Z' }
const withdrawal: OpView = { opId: 'own-2-transfer', kind: 'transfer', state: 'confirmed', amountUsdc: '20000000', txHash: tx(3), updatedAt: '2026-12-01T17:30:00.000Z' }
const armed: OpView = { opId: 'own-1-activate', kind: 'activate', state: 'confirmed', txHash: tx(2), updatedAt: '2026-11-20T09:04:00.000Z' }
const base = (over: Partial<EmptyInputs> = {}): EmptyInputs => ({ f: zero, live: true, price: null, otherChainsUsdc: 0n, ops: [], elsewhere: false, ...over })
const map = (over: Partial<MoneyMap> = {}): MoneyMap => ({
  totalUsdc: '0',
  complete: true,
  chains: [{ chainId: 8453, safe: FIXTURE_ADDRESS, explorerUrl: 'https://basescan.org', read: { block: 1, at: '2026-12-03T00:00:00.000Z', stale: false }, idle: [], positions: [], gas: { symbol: 'ETH', amount: '0' }, totalUsdc: '0' }],
  inFlight: [],
  ...over,
})

describe('emptyAccount: which zero it is', () => {
  test('nothing ever deposited: never (an approval armed before the deposit does not count as money)', () => {
    expect(emptyAccount(base())).toBe('never')
    expect(emptyAccount(base({ ops: [armed] }))).toBe('never')
  })
  test('a deposit then a full withdrawal: withdrawn', () => {
    expect(emptyAccount(base({ ops: [deposit, armed, withdrawal] }))).toBe('withdrawn')
    // An account older than deposit rows: an engine move that confirmed is enough.
    expect(emptyAccount(base({ ops: [armed, { opId: 'eng-1', kind: 'enter', state: 'confirmed', updatedAt: '2026-11-21T00:00:00.000Z' }] }))).toBe('withdrawn')
  })
  test('money anywhere is not empty: USDC, cbBTC, a position, dust under a cent is', () => {
    expect(emptyAccount(base({ f: { ...zero, usdc: '500000' } }))).toBeNull()
    expect(emptyAccount(base({ f: { ...zero, cbbtc: '1' } }))).toBeNull()
    expect(emptyAccount(base({ f: { ...zero, positions: [{ tokenId: '1', pool: `0x${'a'.repeat(40)}`, liquidity: '1', inRange: true, amountUsdc: '1', amountCbbtc: '0' }] } }))).toBeNull()
    expect(emptyAccount(base({ f: { ...zero, usdc: '9999' } }))).toBe('never')
  })
  test('funds in flight never show the empty screen', () => {
    const flight = { id: 'c1', kind: 'cctp' as const, from: 143, to: 8453, recipient: FIXTURE_ADDRESS, amountUsdc: '15000000', stage: 'burned' as const, feeUsdc: '0', finality: 'standard' as const }
    expect(emptyAccount(base({ f: { ...zero, money: map({ totalUsdc: '15000000', inFlight: [flight] }) } }))).toBeNull()
    expect(emptyAccount(base({ f: { ...zero, progress: { step: 'withdrawing', since: '2026-12-03T00:00:00.000Z' } } }))).toBeNull()
    expect(emptyAccount(base({ ops: [deposit, { ...withdrawal, state: 'submitted' }] }))).toBeNull()
    expect(emptyAccount(base({ elsewhere: true }))).toBeNull()
  })
  test('not known is not empty: no live read, chain-only read, history or Monad not read, a map that missed a chain', () => {
    expect(emptyAccount(base({ f: undefined }))).toBeNull()
    expect(emptyAccount(base({ live: false }))).toBeNull()
    expect(emptyAccount(base({ f: { ...zero, source: 'chain' } }))).toBeNull()
    expect(emptyAccount(base({ ops: null }))).toBeNull()
    expect(emptyAccount(base({ otherChainsUsdc: null }))).toBeNull()
    expect(emptyAccount(base({ otherChainsUsdc: 2_000_000n }))).toBeNull()
    expect(emptyAccount(base({ f: { ...zero, money: map({ complete: false }) } }))).toBeNull()
    // The caller decides what Monad is; not known is not known, with a money map or without.
    expect(emptyAccount(base({ f: { ...zero, money: map() }, otherChainsUsdc: null }))).toBeNull()
  })
  test('a chain kept at its last value after a failed read (stale) or never read: not known, not empty', () => {
    const stale = map()
    stale.chains[0] = { ...stale.chains[0]!, read: { block: 1, at: '2026-12-03T00:00:00.000Z', stale: true } }
    expect(emptyAccount(base({ f: { ...zero, money: stale } }))).toBeNull()
    const never = map()
    never.chains[0] = { ...never.chains[0]!, read: { block: 0, at: null, stale: false } }
    expect(emptyAccount(base({ f: { ...zero, money: never } }))).toBeNull()
  })
  test('a vault or the peer chain that could not be valued: not known, not empty', () => {
    const exposure = { totalUsdc: '0', capUsdc: '25000000', overUsdc: '0' }
    expect(emptyAccount(base({ f: { ...zero, exposure: { ...exposure, vaultUnavailable: true } } }))).toBeNull()
    expect(emptyAccount(base({ f: { ...zero, exposure: { ...exposure, peerUnavailable: true } } }))).toBeNull()
    expect(emptyAccount(base({ f: { ...zero, exposure } }))).toBe('never')
  })
  test('an unsigned prepare is not in flight; an armed one is', () => {
    expect(emptyAccount(base({ ops: [{ opId: 'own-3-activate', kind: 'activate', state: 'proposed', updatedAt: '2026-12-03T00:00:00.000Z' }] }))).toBe('never')
    expect(emptyAccount(base({ ops: [{ opId: 'own-3-activate', kind: 'activate', state: 'proposed', code: 'ARMED', updatedAt: '2026-12-03T00:00:00.000Z' }] }))).toBeNull()
  })
})

async function renderTab(path: string, session: SessionView, funding: FundingView, ops: OpView[] = [], reads: { other?: boolean | 'found' | 'not_observed'; bridge?: boolean; ops?: 'pending' | 'error'; monad?: { f?: FundingView; failed?: boolean; ops?: OpView[] | 'none' }; route?: string } = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
  qc.setQueryData(queryKeys.config, fixtureConfig)
  qc.setQueryData(queryKeys.session, session)
  qc.setQueryData(queryKeys.pools, poolsResponse)
  qc.setQueryData(queryKeys.funding(FIXTURE_ACCOUNT_KEY), funding, { updatedAt: Date.now() - 5_000 })
  if (reads.monad) {
    if (reads.monad.ops !== 'none') qc.setQueryData(queryKeys.ops(MONAD_KEY), { ops: reads.monad.ops ?? [] })
    if (reads.monad.f) qc.setQueryData(queryKeys.funding(MONAD_KEY), reads.monad.f, { updatedAt: Date.now() - 5_000 })
    if (reads.monad.f && reads.monad.failed) {
      qc.setQueryDefaults(queryKeys.funding(MONAD_KEY), { retryOnMount: false, enabled: false })
      const q = qc.getQueryCache().find({ queryKey: queryKeys.funding(MONAD_KEY) })!
      q.setState({ status: 'error', error: new Error('down'), errorUpdatedAt: Date.now(), fetchStatus: 'idle' })
    }
  }
  if (reads.ops === undefined) qc.setQueryData(queryKeys.ops(FIXTURE_ACCOUNT_KEY), { ops })
  else {
    qc.setQueryDefaults(queryKeys.ops(FIXTURE_ACCOUNT_KEY), { retryOnMount: false, enabled: false })
    const q = qc.getQueryCache().build(qc, { queryKey: queryKeys.ops(FIXTURE_ACCOUNT_KEY) })
    q.setState(reads.ops === 'error' ? { status: 'error', error: new Error('down'), errorUpdatedAt: Date.now(), fetchStatus: 'idle' } : { status: 'pending', fetchStatus: 'fetching' })
  }
  qc.setQueryData(queryKeys.ethereumSibling(FIXTURE_ACCOUNT_KEY), { state: 'none', offered: false })
  const found = [{ chainId: 1, name: 'Ethereum', status: 'observed' as const, block: 21_000_000, usdc: '150000000', eth: '0', observedAt: '2026-12-03T00:00:00.000Z' }]
  if (reads.other !== false) qc.setQueryData(queryKeys.otherChains(FIXTURE_ACCOUNT_KEY), { address: FIXTURE_ADDRESS, accountChainId: 8453, chains: reads.other === 'found' ? found : reads.other === 'not_observed' ? [{ chainId: 1, name: 'Ethereum', status: 'not_observed' as const, observedAt: '2026-12-03T00:00:00.000Z' }] : [] })
  if (reads.bridge !== false) qc.setQueryData(queryKeys.bridgeOut(FIXTURE_ACCOUNT_KEY), { route: reads.route ? { state: reads.route, amountUsdc: '1000000', outputUsdc: '1000000', at: '2026-12-03T00:00:00.000Z' } : null, enabled: true })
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

const on: SessionView = { ...fixtureSession, depositFirst: true }
const MONAD_KEY = 'acct_fixture_monad'
const onMonad: SessionView = { ...on, sleeves: [{ accountKey: FIXTURE_ACCOUNT_KEY, chainId: 8453, chain: 'Base', address: FIXTURE_ADDRESS }, { accountKey: MONAD_KEY, chainId: 143, chain: 'Monad', address: FIXTURE_ADDRESS }] }

describe('the deposit-first screens', () => {
  test('flag off: an empty account shows the dashboard as before', async () => {
    const { html } = await renderTab('/', fixtureSession, zero)
    expect(html).not.toContain('data-testid="deposit-first"')
    expect(html).toContain('Total value')
  })
  test('never funded: Portfolio is the deposit card (Base, USDC, address, cap, minimum) and what comes after; the signature band stays', async () => {
    const { html, text } = await renderTab('/', on, zero)
    expect(html).toContain('data-testid="deposit-first"')
    expect(html).toContain('data-kind="never"')
    expect(text).toContain('Add capital to start')
    expect(text).toContain('Only USDC on Base.')
    expect(text.replace(/ /g, '')).toContain(FIXTURE_ADDRESS)
    expect(text).toContain('Up to 25 USDC per account for now.')
    expect(text).toContain('Mamoru starts from 1 USDC.')
    expect(text).toContain('Mamoru starts after one approval with your passkey.')
    expect(text).not.toContain('Total value')
    expect(text).not.toContain('n/a')
    // otto/mamoru#470/#510: the pending Start stays on top.
    expect(text).toContain('Needs your signature')
    expect(text).toContain('Approve once. Mamoru starts when your money lands.')
  })
  test('never funded: Positions and History point to the deposit', async () => {
    const positions = await renderTab('/positions', on, zero)
    expect(positions.html).toContain('data-testid="positions-empty"')
    expect(positions.text).toContain('No positions yet.')
    const history = await renderTab('/history', on, zero)
    expect(history.html).toContain('data-testid="history-empty"')
  })
  test('fully withdrawn: the card says so, links History, and History keeps its rows', async () => {
    const funding = { ...zero, active: true }
    const { html, text } = await renderTab('/', on, funding, [deposit, armed, withdrawal])
    expect(html).toContain('data-kind="withdrawn"')
    expect(text).toContain('Your account is empty')
    expect(text).toContain('Your past activity stays in History.')
    expect(text).toContain('Mamoru puts it to work.')
    const history = await renderTab('/history', on, funding, [deposit, armed, withdrawal])
    expect(history.html).not.toContain('data-testid="history-empty"')
    expect(history.html).toMatch(/data-testid="tab-history"(?! hidden)/)
  })
  test('zero on Base with money on its way: the dashboard, not the empty screen', async () => {
    const flight = { id: 'c1', kind: 'cctp' as const, from: 143, to: 8453, recipient: FIXTURE_ADDRESS, amountUsdc: '15000000', stage: 'burned' as const, feeUsdc: '0', finality: 'standard' as const }
    const { html } = await renderTab('/', on, { ...zero, money: map({ totalUsdc: '15000000', inFlight: [flight] }) })
    expect(html).not.toContain('data-testid="deposit-first"')
    expect(html).toContain('Total value')
  })
  test('the other-network reads not answered yet: the dashboard, never a guess that nothing is there', async () => {
    for (const reads of [{ other: false }, { bridge: false }]) {
      const { html } = await renderTab('/', on, zero, [], reads)
      expect(html).not.toContain('data-testid="deposit-first"')
    }
  })
  test('USDC seen at the address on Ethereum: the dashboard and its notice, not the empty screen', async () => {
    const { html } = await renderTab('/', on, zero, [], { other: 'found' })
    expect(html).not.toContain('data-testid="deposit-first"')
    expect(html).toContain('Total value')
  })
  test('zero with a renewal due: the signature band stays above the deposit card', async () => {
    const funding: FundingView = { ...zero, active: true, approval: { validUntil: Math.floor(Date.now() / 1000) + 5 * 86_400, renewDue: true, expired: false } }
    const { html, text } = await renderTab('/', on, funding, [deposit, armed, withdrawal])
    expect(text).toContain('Needs your signature')
    expect(html.indexOf('Needs your signature')).toBeLessThan(html.indexOf('data-testid="deposit-first"'))
  })
})

describe('the example account (only on request)', () => {
  test('not shown by default: the deposit card only offers it', async () => {
    const { html } = await renderTab('/', on, zero)
    expect(html).toContain('data-testid="view-example"')
    expect(html).not.toContain('data-testid="example-account"')
    expect(html).not.toContain('data-testid="example-notice"')
  })
  test('made-up amount, real rates and shares from Stats, the amount scaled by each share', () => {
    const { text } = render(<ExampleAccount stats={fixtureStats} view="portfolio" />)
    expect(text).toContain('10,000.00 USDC')
    expect(text).toContain(`${fixtureStats.snapshots.apr30d!.value.toFixed(1)}%`)
    const first = fixtureStats.distributions.byPlace![0]!
    expect(text).toContain(`${first.key} ${first.pct.toFixed(1)}% ${((10_000 * first.pct) / 100).toLocaleString('en-US', { minimumFractionDigits: 2 })} USDC`)
    expect(text).toContain('The amount is made up.')
  })
  test('Stats not loaded: n/a, never a figure', () => {
    const { text } = render(<ExampleAccount stats={undefined} view="portfolio" />)
    expect(text).toContain('APR · 30-DAY AVG')
    expect(text).not.toMatch(/\d+\.\d%/)
    expect(text).toContain('n/a')
  })
  test('the notice: what it is, the deposit and the way out', () => {
    const { html, text } = render(<ExampleNotice onAdd={() => {}} onExit={() => {}} />)
    expect(text).toContain('This is an example account')
    expect(html).toContain('data-testid="example-add"')
    expect(html).toContain('data-testid="example-exit"')
  })
})

describe('review of PR 479', () => {
  // The hidden History tab has its own loading look; these are about the tab shown.
  const shown = (html: string) => html.slice(0, html.indexOf('data-testid="tab-history"'))
  const monadOnly = (): FundingView => {
    const m = map({ totalUsdc: '40000000' })
    m.chains.push({ chainId: 143, safe: FIXTURE_ADDRESS, explorerUrl: 'https://monadscan.com', read: { block: 1, at: '2026-12-03T00:00:00.000Z', stale: false }, idle: [{ token: 'USDC', amount: '40000000', decimals: 6, valueUsdc: '40000000' }], positions: [], gas: { symbol: 'MON', amount: '0' }, totalUsdc: '40000000' })
    return { ...zero, money: m }
  }
  test('an Ethereum read that was not observed: the dashboard, not the empty screen', async () => {
    const { html } = await renderTab('/', on, zero, [], { other: 'not_observed' })
    expect(html).not.toContain('data-testid="deposit-first"')
    expect(html).toContain('Total value')
  })
  test('history failed: the dashboard with its balance, never the loading look; money only on Monad', async () => {
    for (const session of [on, fixtureSession]) {
      const { html } = await renderTab('/', session, monadOnly(), [], { ops: 'error' })
      expect(shown(html)).not.toContain('data-testid="tab-skeleton"')
      expect(html).not.toContain('data-testid="deposit-first"')
      expect(html).toContain('Total value')
    }
    const zeroFailed = await renderTab('/', on, zero, [], { ops: 'error' })
    expect(shown(zeroFailed.html)).not.toContain('data-testid="tab-skeleton"')
    expect(zeroFailed.html).toContain('Total value')
  })
  test('history still loading: the loading look only for an account with nothing anywhere', async () => {
    expect(shown((await renderTab('/', on, zero, [], { ops: 'pending' })).html)).toContain('data-testid="tab-skeleton"')
    const monad = await renderTab('/', on, monadOnly(), [], { ops: 'pending' })
    expect(shown(monad.html)).not.toContain('data-testid="tab-skeleton"')
    expect(monad.html).toContain('Total value')
  })
  test('flag off: nothing hidden in the frame, no card, no example, no loading look while history loads', async () => {
    for (const ops of [undefined, 'pending', 'error'] as const) {
      const { html } = await renderTab('/', fixtureSession, zero, [], { ops })
      // otto/mamoru#520: one wrapper on every tab (so Stats never remounts the frame); off, it hides nothing.
      expect(html).toContain('<div class="frame-wrap">')
      expect(html).not.toContain('data-testid="deposit-first"')
      expect(shown(html)).not.toContain('data-testid="tab-skeleton"')
      expect(html).toContain('Total value')
    }
  })
})

describe('review of PR 479, round 2: the Monad sleeve without a money map', () => {
  const shown = (html: string) => html.slice(0, html.indexOf('data-testid="tab-history"'))
  test('its last read answered zero: the deposit card', async () => {
    const { html } = await renderTab('/', onMonad, zero, [], { monad: { f: zero } })
    expect(shown(html)).toContain('data-testid="deposit-first"')
  })
  test('a zero kept beside a failed poll, a chain-only read or a vault not valued: the dashboard', async () => {
    const exposure = { totalUsdc: '0', capUsdc: '25000000', overUsdc: '0', vaultUnavailable: true }
    for (const monad of [{ f: zero, failed: true }, { f: { ...zero, source: 'chain' as const } }, { f: { ...zero, exposure } }]) {
      const { html } = await renderTab('/', onMonad, zero, [], { monad })
      expect(shown(html)).not.toContain('data-testid="deposit-first"')
    }
  })
  test('not read yet: the dashboard', async () => {
    const { html } = await renderTab('/', onMonad, zero)
    expect(shown(html)).not.toContain('data-testid="deposit-first"')
  })
  test('money or a position there: the dashboard', async () => {
    const pos = { tokenId: '9', pool: `0x${'b'.repeat(40)}`, liquidity: '1', inRange: true, amountUsdc: '0', amountCbbtc: '0' }
    for (const f of [{ ...zero, usdc: '5000000' }, { ...zero, positions: [pos] }]) {
      const { html } = await renderTab('/', onMonad, zero, [], { monad: { f } })
      expect(shown(html)).not.toContain('data-testid="deposit-first"')
    }
  })
})

describe('review of PR 479, round 3', () => {
  const shown = (html: string) => html.slice(0, html.indexOf('data-testid="tab-history"'))
  test('Monad on its way, with cbBTC or with another token: the dashboard', async () => {
    const moving = { ...zero, progress: { step: 'withdrawing' as const, since: '2026-12-03T00:00:00.000Z' } }
    const btc = { ...zero, cbbtc: '1000' }
    const other = { ...zero, idle: [{ token: 'WMON', amount: '5000000000000000000', decimals: 18, valueUsdc: '2000000' }] }
    for (const f of [moving, btc, other]) {
      const { html } = await renderTab('/', onMonad, zero, [], { monad: { f } })
      expect(shown(html)).not.toContain('data-testid="deposit-first"')
    }
  })
  test('history loading: no loading look for an account with money on Monad, one not read there yet, or a live read down', async () => {
    const funded = await renderTab('/', onMonad, zero, [], { ops: 'pending', monad: { f: { ...zero, usdc: '5000000' } } })
    expect(shown(funded.html)).not.toContain('data-testid="tab-skeleton"')
    expect(shown(funded.html)).toContain('Total value')
    const unread = await renderTab('/', onMonad, zero, [], { ops: 'pending' })
    expect(shown(unread.html)).not.toContain('data-testid="tab-skeleton"')
    const elsewhere = await renderTab('/', on, zero, [], { ops: 'pending', other: 'found' })
    expect(shown(elsewhere.html)).not.toContain('data-testid="tab-skeleton"')
  })
})

describe('peer gate of PR 479', () => {
  const shown = (html: string) => html.slice(0, html.indexOf('data-testid="tab-history"'))
  const monadChain = (over: Partial<MoneyMap['chains'][number]> = {}): MoneyMap['chains'][number] => ({ chainId: 143, safe: FIXTURE_ADDRESS, explorerUrl: 'https://monadscan.com', read: { block: 1, at: '2026-12-03T00:00:00.000Z', stale: false }, idle: [], positions: [], gas: { symbol: 'MON', amount: '0' }, totalUsdc: '0', ...over })
  test('a money map with a fresh Monad chain at zero: the card; without a Monad chain, or a stale one: the dashboard', async () => {
    const withMonad = map()
    withMonad.chains.push(monadChain())
    expect(shown((await renderTab('/', onMonad, { ...zero, money: withMonad }, [], { monad: {} })).html)).toContain('data-testid="deposit-first"')
    expect(shown((await renderTab('/', onMonad, { ...zero, money: map() }, [], { monad: {} })).html)).not.toContain('data-testid="deposit-first"')
    const stale = map()
    stale.chains.push(monadChain({ read: { block: 1, at: '2026-12-03T00:00:00.000Z', stale: true } }))
    expect(shown((await renderTab('/', onMonad, { ...zero, money: stale }, [], { monad: {} })).html)).not.toContain('data-testid="deposit-first"')
  })
  test('an operation of the Monad sleeve on its way, or its history not read: the dashboard', async () => {
    const leaving: OpView = { opId: 'own-1-exit', kind: 'exit', state: 'submitted', txHash: tx(7), updatedAt: '2026-12-03T00:00:00.000Z' }
    expect(shown((await renderTab('/', onMonad, zero, [], { monad: { f: zero, ops: [leaving] } })).html)).not.toContain('data-testid="deposit-first"')
    expect(shown((await renderTab('/', onMonad, zero, [], { monad: { f: zero, ops: 'none' } })).html)).not.toContain('data-testid="deposit-first"')
  })
  test('a move from Ethereum in any state but filled, failed or refunded: the dashboard', async () => {
    for (const route of ['sending', 'submitted', 'some_future_state']) expect(shown((await renderTab('/', on, zero, [], { route })).html)).not.toContain('data-testid="deposit-first"')
    for (const route of ['filled', 'failed', 'refunded']) expect(shown((await renderTab('/', on, zero, [], { route })).html)).toContain('data-testid="deposit-first"')
  })
  test('never funded with rows (an armed approval, a failed transfer): History shows them, no pointer', async () => {
    const failed: OpView = { opId: 'own-2-transfer', kind: 'transfer', state: 'failed', updatedAt: '2026-12-02T00:00:00.000Z' }
    const { html } = await renderTab('/history', on, zero, [armed, failed])
    expect(html).not.toContain('data-testid="history-empty"')
    expect(html).toMatch(/data-testid="tab-history"(?! hidden)/)
  })
})

// otto/mamoru#521, amended (Ot, 4 Dec): an account with nothing in it never shows WITHDRAW, flag or not; the example
// account has one action, the deposit; Withdraw itself, opened on an empty account, says there is nothing to withdraw.
describe('no Withdraw on an empty account', () => {
  const head = (html: string) => html.slice(html.indexOf('data-testid="tab-head"'), html.indexOf('</header>', html.indexOf('data-testid="tab-head"')))
  test('nothingToWithdraw: zero is nothing; money, money moving, or a read not known keeps Withdraw', () => {
    const w = (over: Partial<EmptyInputs> = {}) => nothingToWithdraw(base(over))
    expect(w()).toBe(true)
    // History and other networks play no part: a deposit row on its way with nothing landed leaves nothing to withdraw.
    expect(w({ ops: null, elsewhere: true })).toBe(true)
    expect(w({ f: { ...zero, usdc: '500000' } })).toBe(false)
    expect(w({ f: { ...zero, cbbtc: '1' } })).toBe(false)
    expect(w({ f: { ...zero, progress: { step: 'withdrawing', since: '2026-12-03T00:00:00.000Z' } } })).toBe(false)
    expect(w({ f: undefined })).toBe(false)
    expect(w({ live: false })).toBe(false)
    expect(w({ f: { ...zero, source: 'chain' } })).toBe(false)
    expect(w({ otherChainsUsdc: null })).toBe(false)
    expect(w({ otherChainsUsdc: 2_000_000n })).toBe(false)
  })
  test('headActions: the example none, the deposit card none, nothing to withdraw ADD CAPITAL alone, else both', () => {
    for (const tab of ['portfolio', 'positions', 'history', 'stats'] as const) {
      expect(headActions({ tab, example: true, empty: 'never', noWithdraw: true })).toBe('none')
      expect(headActions({ tab, example: false, empty: null, noWithdraw: false })).toBe('both')
      expect(headActions({ tab, example: false, empty: null, noWithdraw: true })).toBe('add')
    }
    expect(headActions({ tab: 'portfolio', example: false, empty: 'withdrawn', noWithdraw: true })).toBe('none')
    expect(headActions({ tab: 'history', example: false, empty: 'withdrawn', noWithdraw: false })).toBe('add')
  })
  for (const [name, session] of [['flag off', fixtureSession], ['flag on', on]] as const)
    test(`${name}: an empty account has no Withdraw on any tab; ADD CAPITAL stays where the header has actions`, async () => {
      for (const path of ['/', '/positions', '/history']) {
        const { html } = await renderTab(path, session, zero)
        expect(html).not.toContain('data-testid="withdraw-button"')
        if (session === fixtureSession || path !== '/') expect(head(html)).toContain('Add capital')
      }
    })
  test('fully withdrawn, flag off: no Withdraw either', async () => {
    const { html } = await renderTab('/', fixtureSession, { ...zero, active: true }, [deposit, armed, withdrawal])
    expect(html).not.toContain('data-testid="withdraw-button"')
  })
  test('a funded account keeps ADD CAPITAL · WITHDRAW, flag on or off, on every tab', async () => {
    for (const session of [fixtureSession, on])
      for (const path of ['/', '/positions', '/history']) {
        const { html } = await renderTab(path, session, fixtureFunding)
        expect(head(html)).toContain('Add capital')
        expect(head(html)).toMatch(/data-testid="withdraw-button"(?![^>]*disabled)/)
      }
  })
  test('money on its way to an empty Base (a transfer between networks): Withdraw stays, as before', async () => {
    const flight = { id: 'c1', kind: 'cctp' as const, from: 143, to: 8453, recipient: FIXTURE_ADDRESS, amountUsdc: '15000000', stage: 'burned' as const, feeUsdc: '0', finality: 'standard' as const }
    const { html } = await renderTab('/', fixtureSession, { ...zero, money: map({ totalUsdc: '15000000', inFlight: [flight] }) })
    expect(html).toContain('data-testid="withdraw-button"')
  })

  async function renderExample(path: '/' | '/positions' | '/history', session: SessionView = { ...on, recoverySaved: false }) {
    const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
    qc.setQueryData(queryKeys.config, fixtureConfig)
    qc.setQueryData(queryKeys.session, session)
    qc.setQueryData(queryKeys.pools, poolsResponse)
    qc.setQueryData(queryKeys.funding(FIXTURE_ACCOUNT_KEY), zero, { updatedAt: Date.now() - 5_000 })
    qc.setQueryData(queryKeys.ops(FIXTURE_ACCOUNT_KEY), { ops: [] })
    qc.setQueryData(queryKeys.ethereumSibling(FIXTURE_ACCOUNT_KEY), { state: 'none', offered: false })
    qc.setQueryData(queryKeys.otherChains(FIXTURE_ACCOUNT_KEY), { address: FIXTURE_ADDRESS, accountChainId: 8453, chains: [] })
    qc.setQueryData(queryKeys.bridgeOut(FIXTURE_ACCOUNT_KEY), { route: null, enabled: true })
    const tab = path === '/' ? 'portfolio' : path === '/positions' ? 'positions' : 'history'
    const router = createRouter({ routeTree: createRootRoute({ component: () => <HomeView accountKey={FIXTURE_ACCOUNT_KEY} tab={tab} initialExample /> }), history: createMemoryHistory({ initialEntries: [path] }) })
    await router.load()
    return render(
      <ApiContext.Provider value={fixtureClient}>
        <QueryClientProvider client={qc}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      </ApiContext.Provider>,
    )
  }
  for (const path of ['/', '/positions', '/history'] as const)
    test(`example account ${path}: the deposit is the one action, highlighted; no Withdraw, Report, Download, Sign, Start or restart`, async () => {
      const { html } = await renderExample(path)
      expect(html).toContain('data-testid="example-notice"')
      // The deposit, as the primary button.
      expect(html).toMatch(/class="tr-btn dark"[^>]*data-testid="example-add"/)
      // The header carries no actions in the example.
      expect(head(html)).not.toContain('<button')
      expect(html).not.toContain('data-testid="security-band"')
      // The frame's notices (the pending Start's signature among them) stay mounted, hidden and inert; History's table
      // (and its Download) stays mounted hidden, as on every tab.
      expect(html).toMatch(/class="frame-wrap"[^>]*inert=""[^>]*hidden=""/)
      expect(html).toContain('<div class="tab-history" hidden="" data-testid="tab-history">')
      const visible = html
        .replace(/<div class="frame-wrap"[\s\S]*?(?=<header class="tab-head")/, '')
        .replace(/<header class="top-nav"[\s\S]*?<\/header>/, '')
        .replace(/<nav class="tab-bar"[\s\S]*?<\/nav>/, '')
        .replace(/<div class="tab-history" hidden=""[\s\S]*$/, '')
      for (const id of ['withdraw-button', 'report-button', 'history-download', 'sign-button', 'restart', 'view-example', 'deposit-first']) expect(visible).not.toContain(`data-testid="${id}"`)
      // What is left to press: the deposit and the way out of the example (History's pointer back to the deposit).
      const actionIds = (visible.match(/<(?:button|a)\b[^>]*>/g) ?? []).map((t) => t.match(/data-testid="([^"]+)"/)?.[1] ?? t)
      expect(actionIds).toContain('example-add')
      for (const id of actionIds) expect(['example-add', 'example-exit', 'history-empty-add']).toContain(id)
    })

  test('Withdraw opened on an empty account: "nothing to withdraw yet" and the deposit, no form', () => {
    const qc = new QueryClient()
    const { html, text } = render(
      <ApiContext.Provider value={fixtureClient}>
        <QueryClientProvider client={qc}>
          <WithdrawDialog accountKey={FIXTURE_ACCOUNT_KEY} s={split(zero, null)} open onClose={() => {}} nothing onAdd={() => {}} />
        </QueryClientProvider>
      </ApiContext.Provider>,
    )
    expect(html).toContain('data-testid="withdraw-nothing"')
    expect(text).toContain('Nothing to withdraw yet.')
    expect(html).toMatch(/class="tr-btn dark"[^>]*data-testid="withdraw-nothing-add"/)
    expect(html).not.toContain('<form')
    expect(html).not.toContain('<input')
  })
  test('Withdraw on a funded account: the form, as before', () => {
    const qc = new QueryClient()
    const { html } = render(
      <ApiContext.Provider value={fixtureClient}>
        <QueryClientProvider client={qc}>
          <WithdrawDialog accountKey={FIXTURE_ACCOUNT_KEY} s={split(fixtureFunding, null)} open onClose={() => {}} />
        </QueryClientProvider>
      </ApiContext.Provider>,
    )
    expect(html).not.toContain('data-testid="withdraw-nothing"')
    expect(html).toContain('<form')
  })
})
