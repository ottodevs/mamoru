import { describe, expect, test } from 'bun:test'
import type { BridgeOutRoute, BridgeOutView, EthConvert, FundingView, OtherChainsView } from '@mamoru/domain'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { ApiContext } from '../../src/web/api/client.ts'
import { queryKeys } from '../../src/web/api/queries.ts'
import { BridgeStatus, elsewhereCopy, elsewhereNow, ElsewhereSheet, exact, fundsElsewhere, goneFrom, movable, convertible, OtherChainNotice, otherChainCopy, startsFromEthereum, WrongNetwork } from '../../src/web/components/other-chain-notice.tsx'
import { ethereumCopy } from '../../src/web/components/one-approval.tsx'
import { fixtureClient, fixtureConfig, fixtureFunding, fixtureSession } from '../../src/web/fixtures/client.ts'
import { FIXTURE_ACCOUNT_KEY, FIXTURE_ADDRESS } from '../../src/web/fixtures/empty-account.ts'
import { poolsResponse } from '../../src/web/fixtures/pools.ts'
import { addCopy } from '../../src/web/routes/add-money.tsx'
import { buildRouter } from '../../src/web/router.tsx'
import { render } from './render.ts'

const at = '2026-10-07T10:00:00.000Z'
const view = (chains: OtherChainsView['chains']): OtherChainsView => ({ address: FIXTURE_ADDRESS, accountChainId: 8453, chains })
const eth = (usdc: string, wei = '0'): OtherChainsView => view([{ chainId: 1, name: 'Ethereum', status: 'observed', block: 21_000_000, usdc, eth: wei, observedAt: at }])
const onEthereum = eth('150000000')
const NOTICE = /<section[^>]*data-testid="other-chain".*?<\/section>/s

function client(funding: FundingView, other: OtherChainsView | undefined) {
  const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
  qc.setQueryData(queryKeys.config, { ...fixtureConfig, fundsGate: 'live', dryRun: false, capUsdc: '25000000' })
  qc.setQueryData(queryKeys.session, fixtureSession)
  qc.setQueryData(queryKeys.pools, poolsResponse)
  qc.setQueryData(queryKeys.funding(FIXTURE_ACCOUNT_KEY), funding, { updatedAt: Date.parse(at) })
  qc.setQueryData(queryKeys.ops(FIXTURE_ACCOUNT_KEY), { ops: [] })
  if (other) qc.setQueryData(queryKeys.otherChains(FIXTURE_ACCOUNT_KEY), other)
  return qc
}

/** The real route, mounted with the Base funding answer and the other-chains answer side by side. */
async function page(path: string, funding: FundingView, other: OtherChainsView | undefined) {
  const router = buildRouter(createMemoryHistory({ initialEntries: [path] }))
  await router.load()
  return render(
    <ApiContext.Provider value={fixtureClient}>
      <QueryClientProvider client={client(funding, other)}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </ApiContext.Provider>,
  )
}

describe('wrong-network notice (#117)', () => {
  test('says the amount, that it is on Ethereum and not on Base, that it is not in the balance, and when it was checked', () => {
    const { text, html } = render(<OtherChainNotice view={onEthereum} />)
    expect(text).toContain('150.00 USDC at your address on Ethereum, not on Base')
    expect(text).toContain('not part of your Mamoru balance')
    expect(text).toContain('Mamoru has not moved it')
    expect(text).toContain('when last checked it was at your address on Ethereum')
    expect(text).not.toContain('still')
    expect(text).toContain('Do not send more on Ethereum')
    expect(text).toContain('Ethereum block 21000000 · Checked')
    expect(html).toContain('data-chain-id="1"')
  })

  test('nothing is shown when nothing is there, when it was not observed, or before the answer', () => {
    const unknown = view([{ chainId: 1, name: 'Ethereum', status: 'not_observed', observedAt: at }])
    for (const v of [eth('0'), unknown, view([]), undefined]) {
      expect(fundsElsewhere(v)).toEqual([])
      expect(render(<OtherChainNotice view={v} />).html).toBe('')
    }
  })

  test('after a check that failed the earlier amount is no longer shown', () => {
    const qc = client({ ...fixtureFunding, usdc: '0' }, onEthereum)
    const mounted = () =>
      render(
        <ApiContext.Provider value={fixtureClient}>
          <QueryClientProvider client={qc}>
            <WrongNetwork accountKey={FIXTURE_ACCOUNT_KEY} />
          </QueryClientProvider>
        </ApiContext.Provider>,
      )
    expect(mounted().text).toContain('150.00 USDC')
    // What React Query holds after a refetch fails: the error, with the previous data still there.
    const query = qc.getQueryCache().find({ queryKey: queryKeys.otherChains(FIXTURE_ACCOUNT_KEY) })!
    query.setState({ status: 'error', error: new Error('503'), fetchStatus: 'idle' })
    expect(query.state.data).toEqual(onEthereum)
    expect(mounted().html).toBe('')
  })

  test("a row on the account's own chain is never shown as money elsewhere", () => {
    const own = view([{ chainId: 8453, name: 'Base', status: 'observed', block: 1, usdc: '5000000', eth: '0', observedAt: at }])
    expect(fundsElsewhere(own)).toEqual([])
  })

  test('an amount above zero is never painted as zero', () => {
    const title = (v: OtherChainsView) => otherChainCopy.title(fundsElsewhere(v)[0]!)
    expect(title(eth('1'))).toBe('0.000001 USDC at your address on Ethereum, not on Base')
    expect(title(eth('0', '7'))).toBe('0.000000000000000007 ETH at your address on Ethereum, not on Base')
    expect(title(eth('150000001'))).toBe('150.000001 USDC at your address on Ethereum, not on Base')
    expect(title(eth('1234560000'))).toBe('1,234.56 USDC at your address on Ethereum, not on Base')
    expect(title(eth('0', '20000000000000000'))).toBe('0.02 ETH at your address on Ethereum, not on Base')
    expect(title(eth('10000', '1000000000000000000'))).toBe('0.01 USDC and 1 ETH at your address on Ethereum, not on Base')
    expect(exact('1234567890123456789012', 18)).toBe('1,234.567890123456789012')
  })

  test('Add capital, mounted: the notice appears and the page still waits for USDC on Base', async () => {
    const base: FundingView = { ...fixtureFunding, usdc: '0' }
    const withL1 = await page('/add', base, onEthereum)
    const without = await page('/add', base, eth('0'))
    expect(withL1.text).toContain('150.00 USDC at your address on Ethereum, not on Base')
    expect(withL1.text).toContain(addCopy.waiting)
    expect(withL1.text).not.toContain('USDC arrived')
    expect(withL1.text).toContain(addCopy.baseOnly)
    // Apart from the notice itself the page is the one an owner with nothing on Ethereum sees.
    expect(without.html).not.toContain('data-testid="other-chain"')
    expect(withL1.html.replace(NOTICE, '')).toBe(without.html)
  })

  test('Home, mounted: balance, cap, Start and every Base figure are the same with or without money on Ethereum, which is said beside the total', async () => {
    for (const base of [{ ...fixtureFunding, usdc: '0' }, { ...fixtureFunding, usdc: '20000000' }] as FundingView[]) {
      const withL1 = await page('/', base, onEthereum)
      const without = await page('/', base, eth('0'))
      expect(withL1.text).toContain('150.00 USDC on Ethereum is not in this total.')
      expect(withL1.html.replace(/<p class="past-reading" data-testid="total-scope".*?<\/p>/, '').replace(/<div class="wc-notes frame-notes".*?<\/span><\/span><\/div><\/div>/, '')).toBe(without.html)
      expect(withL1.html).not.toContain('data-testid="over-cap"')
    }
  })
})

describe('what is said of the money on another network (otto/mamoru#692)', () => {
  const seen = Date.parse(at)
  const MIN = 60_000
  const now = seen + 5 * MIN
  type Input = Parameters<typeof elsewhereNow>[0]
  const say = (o: Partial<Input> = {}) => elsewhereNow({ view: onEthereum, move: { route: null, enabled: true }, canMove: true, sibling: { state: 'none', offered: false }, startPending: false, lost: [], ...o }, now)
  const route = (state: BridgeOutRoute['state'], ago = MIN, p: Partial<BridgeOutRoute> = {}): BridgeOutView => ({ enabled: true, route: { state, amountUsdc: '150000000', outputUsdc: '149980000', at: new Date(now - ago).toISOString(), ...p } })
  const converted = (state: EthConvert['state'], ago = MIN): BridgeOutView => ({ enabled: true, route: null, convert: { state, ethWei: '55378350000000000', minUsdc: '1', at: new Date(now - ago).toISOString() } })
  const arbitrum = { chainId: 42161, name: 'Arbitrum', status: 'observed' as const, block: 1, usdc: '4000000', eth: '0', observedAt: at }
  const text = (e: ReturnType<typeof say>) => ({ asks: e.asks.map((a) => [a.text, a.act]), going: e.going, total: e.there.length ? elsewhereCopy.total(e.there) : null })
  const AT = '150.00 USDC at your address on Ethereum, not on Base.'
  const TOTAL = '150.00 USDC on Ethereum is not in this total.'

  test('where it is, what Mamoru can do with it, and that it is not in the total', () => {
    expect(text(say())).toEqual({ asks: [[AT, 'bridge']], going: null, total: TOTAL })
    expect(text(say({ view: eth('0', '55378350000000000') }))).toEqual({ asks: [['0.055378 ETH at your address on Ethereum, not on Base.', 'convert']], going: null, total: '0.055378 ETH on Ethereum is not in this total.' })
    expect(text(say({ sibling: { state: 'none', offered: true } })).asks).toEqual([[AT, 'sibling']])
    expect(text(say({ view: eth('0') }))).toEqual({ asks: [], going: null, total: null })
    expect(text(say({ view: undefined }))).toEqual({ asks: [], going: null, total: null })
  })
  test('in a line: cents, and ETH to its sixth decimal, never more than there is; and what is less than that in full', () => {
    const of = (usdc: string, wei = '0') => elsewhereCopy.row(fundsElsewhere(eth(usdc, wei))[0]!)
    expect([of('150009999'), of('0', '123456789012345678'), of('1234560000', '2999999999999999999')]).toEqual(['150.00 USDC, not in your total', '0.123456 ETH, not in your total', '1,234.56 USDC and 2.999999 ETH, not in your total'])
    expect([of('9999'), of('0', '999999999999')]).toEqual(['0.009999 USDC, not in your total', '0.000000999999999999 ETH, not in your total'])
  })
  test('what it cannot move: nobody sends more there', () => {
    expect(text(say({ view: view([arbitrum]) }))).toEqual({ asks: [['4.00 USDC at your address on Arbitrum, not on Base. Do not send more there.', null]], going: null, total: '4.00 USDC on Arbitrum is not in this total.' })
    for (const o of [{ view: eth('999999') }, { canMove: false }]) expect(text(say(o)).asks).toEqual([[expect.stringMatching(/ Do not send more there\.$/), null]] as never)
  })
  test('on several networks: each one in its turn, and all of them beside the total', () => {
    const both = view([...onEthereum.chains, arbitrum])
    expect(text(say({ view: both }))).toEqual({ asks: [[AT, 'bridge'], ['4.00 USDC at your address on Arbitrum, not on Base. Do not send more there.', null]], going: null, total: '150.00 USDC on Ethereum and 4.00 USDC on Arbitrum are not in this total.' })
    expect(elsewhereCopy.total(fundsElsewhere(eth('10000', '1000000000000000000')))).toBe('0.01 USDC and 1 ETH on Ethereum are not in this total.')
    // What goes from one holds back nothing of the other.
    expect(text(say({ view: both, move: route('deposited') }))).toMatchObject({ asks: [[expect.any(String), null]], going: '150.00 USDC on its way from Ethereum.', total: '4.00 USDC on Arbitrum is not in this total.' })
  })
  test('on its way: one line, nothing is asked, and it is not missing from the total, which has it', () => {
    for (const state of ['sending', 'deposited'] as const) expect(text(say({ move: route(state) }))).toEqual({ asks: [], going: '150.00 USDC on its way from Ethereum.', total: null })
    for (const [ago, going] of [[MIN, 'Checking your move from Ethereum.'], [2 * MIN, 'Still checking your move from Ethereum.']] as const) {
      expect(say({ move: route('unconfirmed', ago) })).toMatchObject({ asks: [], going, there: [], checking: true })
      expect(say({ lost: [{ kind: 'bridge', at: now - ago }] })).toMatchObject({ asks: [], going, checking: true })
    }
    expect(text(say({ view: eth('0'), move: route('expired') }))).toEqual({ asks: [], going: '150.00 USDC going back to Ethereum.', total: null })
    // The ETH that stays there is not on its way, and is not asked about until the move is over.
    expect(text(say({ view: eth('150000000', '55378350000000000'), move: route('deposited') }))).toEqual({ asks: [], going: '150.00 USDC on its way from Ethereum.', total: '0.055378 ETH on Ethereum is not in this total.' })
  })
  test('a conversion: its line, and what it was is not there once it is done', () => {
    const one = eth('0', '55378350000000000')
    expect(say({ view: one, move: converted('sending') })).toMatchObject({ asks: [], going: 'Converting your ETH to USDC.' })
    expect(say({ view: one, move: converted('unconfirmed') }).going).toBe('Checking your ETH conversion.')
    expect(say({ view: one, move: converted('done') })).toMatchObject({ there: [], asks: [], going: null })
    // Seen there after that one was done: it is another.
    expect(text(say({ view: one, move: converted('done', 6 * MIN) })).asks).toEqual([['0.055378 ETH at your address on Ethereum, not on Base.', 'convert']])
  })
  test('once Mamoru is set up there, what it brings is on its way; less than it brings is said as it is', () => {
    for (const state of ['sending', 'done'] as const) {
      expect(text(say({ sibling: { state, offered: false } }))).toEqual({ asks: [], going: '150.00 USDC on its way from Ethereum.', total: TOTAL })
      expect(text(say({ view: eth('999999'), sibling: { state, offered: false } })).going).toBeNull()
      expect(text(say({ view: eth('999999'), sibling: { state, offered: false } })).asks).toHaveLength(1)
    }
    expect(say({ sibling: { state: 'unconfirmed', offered: false } }).going).toBe('Checking your approval on Ethereum.')
  })
  test('while Start is to be approved, and covers it, nothing is asked by itself; what it does not cover is', () => {
    expect(text(say({ startPending: true, sibling: { state: 'none', offered: true } }))).toEqual({ asks: [], going: null, total: TOTAL })
    expect(text(say({ startPending: true, sibling: { state: 'none', offered: true }, view: view([...onEthereum.chains, arbitrum]) })).asks).toEqual([['4.00 USDC at your address on Arbitrum, not on Base. Do not send more there.', null]])
    expect(text(say({ startPending: true })).asks).toEqual([[AT, 'bridge']])
  })
  test('a move that arrived after the money was seen there took it: it is not said to be there, and what came later is', () => {
    expect(say({ move: route('filled', 4 * MIN) })).toMatchObject({ there: [], asks: [], going: null })
    expect(text(say({ move: route('filled', 6 * MIN) })).asks).toEqual([[AT, 'bridge']])
  })
  test('one that was closed is asked again once it left: seen there no more, or on its way; what could not be read says nothing', () => {
    const gone = (o: Partial<Input>) => goneFrom(o.view ?? onEthereum, say(o))
    expect([gone({}), gone({ view: eth('0') }), gone({ move: route('deposited') })]).toEqual([[], [1], [1]])
    // Mamoru brings it by itself: it is still there, and on its way.
    expect(gone({ sibling: { state: 'done', offered: false } })).toEqual([1])
    expect(gone({ view: view([{ chainId: 1, name: 'Ethereum', status: 'not_observed', observedAt: at }, arbitrum]) })).toEqual([])
  })
  test('in its sheet nothing is taken away by a reading that fails while it is open, as an approval may be under way', () => {
    const qc = client(fixtureFunding, onEthereum)
    qc.setQueryData(queryKeys.bridgeOut(FIXTURE_ACCOUNT_KEY), { route: null, enabled: true })
    const sheet = (act = true) =>
      render(
        <ApiContext.Provider value={fixtureClient}>
          <QueryClientProvider client={qc}>
            <ElsewhereSheet accountKey={FIXTURE_ACCOUNT_KEY} chainId={1} startPending={false} act={act} begin={{ current: null }} />
          </QueryClientProvider>
        </ApiContext.Provider>,
      ).text
    expect(sheet()).toContain('Move to Base')
    for (const key of [queryKeys.bridgeOut, queryKeys.otherChains]) {
      qc.setQueryDefaults(key(FIXTURE_ACCOUNT_KEY), { retryOnMount: false })
      qc.getQueryCache().find({ queryKey: key(FIXTURE_ACCOUNT_KEY) })!.setState({ status: 'error', error: new Error('x') })
    }
    expect(sheet()).toContain('Move to Base')
    // Who only looks is told where it is.
    expect(sheet(false)).toContain('150.00 USDC at your address on Ethereum')
    expect(sheet(false)).not.toContain('Move to Base')
  })
  test('one that came to nothing says so in its place, for a week', () => {
    const day = 24 * 60 * MIN
    expect(text(say({ move: route('failed') })).asks).toEqual([[otherChainCopy.state.failed, 'bridge']])
    expect(text(say({ move: route('refunded') })).asks).toEqual([[otherChainCopy.state.refunded, 'bridge']])
    expect(text(say({ move: route('failed', 7 * day) })).asks).toEqual([[AT, 'bridge']])
    expect(text(say({ view: eth('0', '55378350000000000'), move: converted('failed') })).asks).toEqual([[otherChainCopy.convertState.failed, 'convert']])
    expect(text(say({ sibling: { state: 'failed', offered: true } })).asks).toEqual([[ethereumCopy.state.failed, 'sibling']])
    // Nothing is there: nothing is said of it here, as the sentence says that it is.
    expect(text(say({ view: eth('0'), move: route('failed') })).asks).toEqual([])
  })
})

describe('an account that starts with what is on Ethereum (otto/mamoru#692)', () => {
  test('from 20 USDC there, which the one approval brings; not with less, with ETH alone, on another network or unread', () => {
    const arbitrum = view([{ chainId: 42161, name: 'Arbitrum', status: 'observed', block: 1, usdc: '50000000', eth: '0', observedAt: at }])
    const unread = view([{ chainId: 1, name: 'Ethereum', status: 'not_observed', observedAt: at }])
    expect([eth('20000000'), eth('19999999'), eth('0', '1000000000000000000'), arbitrum, unread, undefined].map(startsFromEthereum)).toEqual([true, false, false, false, false, false])
  })
  const small: FundingView = { ...fixtureFunding, usdc: '6930000', active: false, deployed: false, overCap: null, deployMinUsdc: '20000000' }
  const home = async (chains: OtherChainsView, offered: boolean) => {
    const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
    qc.setQueryData(queryKeys.config, fixtureConfig)
    qc.setQueryData(queryKeys.session, fixtureSession)
    qc.setQueryData(queryKeys.pools, poolsResponse)
    qc.setQueryData(queryKeys.funding(FIXTURE_ACCOUNT_KEY), small)
    qc.setQueryData(queryKeys.ops(FIXTURE_ACCOUNT_KEY), { ops: [] })
    qc.setQueryData(queryKeys.otherChains(FIXTURE_ACCOUNT_KEY), chains)
    qc.setQueryData(queryKeys.ethereumSibling(FIXTURE_ACCOUNT_KEY), { state: 'none', offered })
    const router = buildRouter(createMemoryHistory({ initialEntries: ['/'] }))
    await router.load()
    return render(
      <ApiContext.Provider value={fixtureClient}>
        <QueryClientProvider client={qc}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      </ApiContext.Provider>,
    )
  }
  test('Start is there although Base has less than it takes, and nobody is asked to add more', async () => {
    const { html, text } = await home(onEthereum, true)
    expect(html).toContain('data-testid="start"')
    expect(text).not.toContain('USDC to start Mamoru')
    for (const [chains, offered] of [[onEthereum, false], [eth('5000000'), true]] as const) {
      const other = await home(chains, offered)
      expect(other.html).not.toContain('data-testid="start"')
      expect(other.text).toContain('Add 13.07 USDC to start Mamoru.')
    }
  })
})

describe('move to Base (#133)', () => {
  /** The /ops flag as the operator reports it for this account. */
  const flag = (qc: QueryClient, enabled: boolean, route: unknown = null) => {
    qc.setQueryData(queryKeys.bridgeOut(FIXTURE_ACCOUNT_KEY), { route, enabled })
    return qc
  }
  const mount = (qc: QueryClient) =>
    render(
      <ApiContext.Provider value={fixtureClient}>
        <QueryClientProvider client={qc}>
          <WrongNetwork accountKey={FIXTURE_ACCOUNT_KEY} />
        </QueryClientProvider>
      </ApiContext.Provider>,
    )

  test('flag off on /ops (or no answer): the notice is as before, no button', () => {
    for (const qc of [flag(client({ ...fixtureFunding, usdc: '0' }, onEthereum), false), client({ ...fixtureFunding, usdc: '0' }, onEthereum)]) {
      const { text, html } = mount(qc)
      expect(html).not.toContain('data-testid="bridge-out"')
      expect(text).toContain('cannot move it from Ethereum yet')
    }
  })

  test('USDC on Ethereum from 1 USDC up, flag on: the notice says it can be moved and offers the button', () => {
    const { text, html } = mount(flag(client({ ...fixtureFunding, usdc: '0' }, onEthereum), true))
    expect(text).toContain('You can move the USDC to this same account on Base with one passkey approval')
    expect(text).toContain('shows what the move costs, Ethereum gas included')
    expect(text).not.toContain('cannot move it')
    expect(text).toContain('Do not send more on Ethereum')
    expect(html).toContain('data-testid="bridge-out"')
    expect(text).toContain(otherChainCopy.move)
  })

  test('below 1 USDC, or under 0.002 ETH: no button, and the notice says it cannot be moved yet', () => {
    for (const v of [eth('999999'), eth('0', '1999999999999999')]) {
      expect(movable(fundsElsewhere(v)[0]!)).toBe(false)
      const { text, html } = mount(flag(client({ ...fixtureFunding, usdc: '0' }, v), true))
      expect(html).not.toContain('data-testid="bridge-out"')
      expect(html).not.toContain('data-testid="eth-convert"')
      expect(text).toContain('cannot move it from Ethereum yet')
    }
  })

  test('#211: only ETH, from 0.002: Convert to USDC, and the notice says two approvals take it to Base', () => {
    const v = eth('0', '55378350000000000')
    expect(convertible(fundsElsewhere(v)[0]!)).toBe(true)
    const { text, html } = mount(flag(client({ ...fixtureFunding, usdc: '0' }, v), true))
    expect(html).toContain('data-testid="eth-convert"')
    expect(html).not.toContain('data-testid="bridge-out"')
    expect(text).toContain(otherChainCopy.convert)
    expect(text).toContain('Two passkey approvals take it there')
    // Flag off on /ops: no button.
    const off = mount(flag(client({ ...fixtureFunding, usdc: '0' }, v), false))
    expect(off.html).not.toContain('data-testid="eth-convert"')
  })

  test('USDC and ETH: the USDC can move, the ETH is said to stay', () => {
    expect(otherChainCopy.body(fundsElsewhere(eth('150000000', '1'))[0]!, true)).toContain('The ETH stays on Ethereum.')
  })

  test('a move on its way hides the button and shows its state; once the USDC left, the state stays in view', () => {
    const qc = client({ ...fixtureFunding, usdc: '0' }, onEthereum)
    flag(qc, true, { state: 'deposited', amountUsdc: '150000000', outputUsdc: '149980000', at: new Date().toISOString(), depositId: '1' })
    const during = mount(qc)
    expect(during.text).toContain(otherChainCopy.state.deposited)
    expect(during.text).not.toContain(otherChainCopy.move)
    qc.setQueryData(queryKeys.otherChains(FIXTURE_ACCOUNT_KEY), eth('0'))
    flag(qc, true, { state: 'filled', amountUsdc: '150000000', outputUsdc: '149980000', at: new Date().toISOString(), depositId: '1' })
    const after = mount(qc)
    expect(after.html).toContain('data-testid="bridge-route"')
    expect(after.text).toContain('Moving 150.00 USDC from Ethereum to Base')
    expect(after.text).toContain(otherChainCopy.state.filled)
  })

  test('every state has its own words', () => {
    for (const state of ['sending', 'deposited', 'filled', 'failed', 'unconfirmed', 'expired', 'refunded'] as const) {
      const { html } = render(<BridgeStatus route={{ state, amountUsdc: '1', outputUsdc: '1', at }} />)
      expect(html).toContain(`data-state="${state}"`)
    }
    expect(otherChainCopy.state.failed).toContain('still at your address on Ethereum')
  })

  test('CCTP (#180): waiting for Circle, then arriving on Base, then the same filled words', () => {
    const cctp = (over: object) => render(<BridgeStatus route={{ state: 'deposited', amountUsdc: '1', outputUsdc: '1', at, bridge: 'cctp', ...over }} />).html
    expect(cctp({})).toContain('15 to 20 minutes')
    expect(cctp({ mintTx: `0x${'ab'.repeat(32)}` })).toContain('Circle confirmed it')
    expect(cctp({ state: 'filled' })).toContain(otherChainCopy.state.filled)
  })
})
