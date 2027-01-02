import { describe, expect, test } from 'bun:test'
import type { FundingView, OpView, SessionView } from '@mamoru/domain'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { ApiContext, ApiRequestError } from '../../src/web/api/client.ts'
import { queryKeys } from '../../src/web/api/queries.ts'
import { fixtureClient, fixtureConfig, fixtureFunding, fixtureSession } from '../../src/web/fixtures/client.ts'
import { FIXTURE_ACCOUNT_KEY, FIXTURE_ADDRESS } from '../../src/web/fixtures/empty-account.ts'
import { poolsResponse } from '../../src/web/fixtures/pools.ts'
import { stopOffered, stopOnItsWay } from '../../src/web/lib/stop.ts'
import { HomeView } from '../../src/web/routes/home.tsx'
import { render } from './render.ts'

// otto/mamoru#693: Stop has a button, under the positions, and a stopped account has Start in its place.

const BLOCK = 36_000_000
const session: SessionView = { ...fixtureSession, recoverySaved: true, address: FIXTURE_ADDRESS, stoppedInBand: true }
const running: FundingView = {
  ...fixtureFunding,
  block: BLOCK,
  usdc: '10000000',
  cbbtc: '0',
  active: true,
  positions: [{ tokenId: '1', pool: `0x${'a'.repeat(40)}`, liquidity: '1', inRange: true, amountUsdc: '5000000', amountCbbtc: '10000' }],
}
const stopped: FundingView = { ...running, active: false, positions: [] }
const empty: FundingView = { ...running, usdc: '0', positions: [] }
const started: OpView = { opId: 'own-1-activate', kind: 'activate', state: 'confirmed', block: BLOCK - 900, updatedAt: '2026-12-01T09:00:00.000Z' }
const exit = (o: Partial<OpView>): OpView => ({ opId: 'own-2-exit', kind: 'exit', state: 'submitted', updatedAt: '2026-12-20T09:00:00.000Z', ...o })
/** All of it taken out: the account is empty and Mamoru may still act on it. */
const emptied: OpView[] = [
  { opId: 'dep-1-0', kind: 'deposit', state: 'confirmed', amountUsdc: '20000000', block: BLOCK - 950, updatedAt: '2026-12-01T08:00:00.000Z' },
  started,
  { opId: 'own-3-transfer', kind: 'transfer', state: 'confirmed', amountUsdc: '20000000', block: BLOCK - 100, updatedAt: '2026-12-02T09:00:00.000Z' },
]

type Given = { session?: SessionView; ops?: OpView[] | null; tab?: 'portfolio' | 'positions' | 'history' | 'stats'; down?: boolean; example?: boolean }
async function page(funding: FundingView, given: Given = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
  qc.setQueryData(queryKeys.config, fixtureConfig)
  qc.setQueryData(queryKeys.session, given.session ?? session)
  qc.setQueryData(queryKeys.pools, poolsResponse)
  qc.setQueryData(queryKeys.funding(FIXTURE_ACCOUNT_KEY), funding, { updatedAt: Date.now() - 5 * 60_000 })
  if (given.down) {
    qc.setQueryDefaults(queryKeys.funding(FIXTURE_ACCOUNT_KEY), { retryOnMount: false })
    const error = new ApiRequestError(503, { error: 'The operator is not reachable.', code: 'OPERATOR_UNAVAILABLE' })
    qc.getQueryCache().build(qc, { queryKey: queryKeys.funding(FIXTURE_ACCOUNT_KEY) }).setState({ status: 'error', error, errorUpdatedAt: Date.now(), fetchStatus: 'idle' })
  }
  if (given.ops !== null) qc.setQueryData(queryKeys.ops(FIXTURE_ACCOUNT_KEY), { ops: given.ops ?? [started] })
  qc.setQueryData(queryKeys.ethereumSibling(FIXTURE_ACCOUNT_KEY), { state: 'none', offered: false })
  qc.setQueryData(queryKeys.otherChains(FIXTURE_ACCOUNT_KEY), { address: FIXTURE_ADDRESS, accountChainId: 8453, chains: [] })
  qc.setQueryData(queryKeys.bridgeOut(FIXTURE_ACCOUNT_KEY), { route: null, enabled: true })
  const tab = given.tab ?? 'positions'
  const router = createRouter({
    routeTree: createRootRoute({ component: () => <HomeView accountKey={FIXTURE_ACCOUNT_KEY} tab={tab} initialExample={given.example === true} /> }),
    history: createMemoryHistory({ initialEntries: [tab === 'portfolio' ? '/' : `/${tab}`] }),
  })
  await router.load()
  const { html } = render(
    <ApiContext.Provider value={fixtureClient}>
      <QueryClientProvider client={qc}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </ApiContext.Provider>,
  )
  const count = (words: string) => html.split(`>${words}</button>`).length - 1
  return { html, stop: count('Stop allocation'), start: count('Start allocation') }
}

describe('Stop, under the positions', () => {
  test('where Mamoru runs: one quiet button after the positions, on that tab and no other', async () => {
    const { html, stop, start } = await page(running)
    expect([stop, start]).toEqual([1, 0])
    expect(html).toContain('<button type="button" class="act quiet">Stop allocation</button>')
    expect(html.indexOf('Stop allocation</button>')).toBeGreaterThan(html.lastIndexOf('data-testid="position"'))
    for (const tab of ['portfolio', 'history', 'stats'] as const) expect((await page(running, { tab })).stop).toBe(0)
  })
  test('its permission has ended and it still holds a position: Stop is how that is closed', async () => {
    expect((await page({ ...running, active: false })).stop).toBe(1)
  })
  test('an emptied account that Mamoru may still act on has it under the way to the deposit; one that never ran does not', async () => {
    const first: SessionView = { ...session, depositFirst: true }
    const { html, stop } = await page(empty, { session: first, ops: emptied })
    expect(html).toContain('data-testid="positions-empty"')
    expect(stop).toBe(1)
    expect(await page({ ...empty, active: false }, { session: first, ops: [] })).toMatchObject({ stop: 0, start: 0 })
  })
  test('neither with a past reading, nor with one from the chain, nor in the example', async () => {
    expect(await page(running, { down: true })).toMatchObject({ stop: 0, start: 0 })
    const chain = { source: 'chain', chainRead: { positions: 'listed', listedAt: null } } as unknown as Partial<FundingView>
    expect(await page({ ...running, ...chain, active: false })).toMatchObject({ stop: 0, start: 0 })
    const example = await page(empty, { session: { ...session, depositFirst: true }, ops: emptied, example: true })
    expect(example.html).toContain('data-testid="example-frame"')
    expect(example).toMatchObject({ stop: 0, start: 0 })
  })
  test('not for somebody who only looks at the account: no Stop, and no Start once it is stopped', async () => {
    const looks: SessionView = { ...session, readOnly: true }
    expect(await page(running, { session: looks })).toMatchObject({ stop: 0, start: 0 })
    expect(await page(stopped, { session: looks })).toMatchObject({ stop: 0, start: 0 })
  })
  test('not while a Stop is on its way, nor before it is known whether one is', async () => {
    expect((await page(running, { ops: [started, exit({})] })).stop).toBe(0)
    expect((await page(running, { ops: null })).stop).toBe(0)
  })
})

describe('Start, where Stop was', () => {
  test('a stopped account: Start under the positions, beside the signature band', async () => {
    const { html, stop, start } = await page(stopped)
    expect(html).toContain('data-testid="stopped"')
    expect([stop, start]).toEqual([0, 1])
    expect(html).toContain('<button type="button" class="act">Start allocation</button>')
  })
  test('never twice: where the restart is a note of the frame, that is the one button', async () => {
    const { html, start } = await page(stopped, { session: { ...session, stoppedInBand: false } })
    expect(html).toContain('data-testid="stopped-note"')
    expect(start).toBe(1)
  })
  test('an account that never ran has its Start in the band, and nothing under the positions', async () => {
    expect(await page(stopped, { ops: [] })).toMatchObject({ stop: 0, start: 0 })
  })
})

describe('a Stop on its way', () => {
  const offered = (ops: OpView[] | null, f: Partial<FundingView> = {}) => stopOffered({ f: { ...running, ...f }, readOnly: false, ops })
  test('sent, or signed and waiting to be sent; not one prepared and never signed, nor one that failed', () => {
    expect(stopOnItsWay([exit({})], BLOCK)).toBe(true)
    expect(stopOnItsWay([exit({ state: 'proposed', txHash: `0x${'5a7e'.repeat(16)}` })], BLOCK)).toBe(true)
    expect(stopOnItsWay([exit({ state: 'proposed' })], BLOCK)).toBe(false)
    expect(stopOnItsWay([exit({ state: 'failed', code: 'SAFE_NONCE_MOVED', block: BLOCK + 3 })], BLOCK)).toBe(false)
  })
  test('done, and the read on the page is from before it: still no button, until a read that has it', () => {
    const done = exit({ state: 'confirmed', block: BLOCK + 3 })
    expect(offered([started, done])).toBe(false)
    // That read says the account is stopped. Once Mamoru runs again, so does the button.
    expect(offered([started, done], { block: BLOCK + 3, active: false, positions: [] })).toBe(false)
    expect(offered([started, done], { block: BLOCK + 3 })).toBe(true)
    expect(offered([started, exit({ state: 'confirmed' })])).toBe(true)
  })
  test('another operation of the account on its way does not take it', () => {
    expect(offered([started, { ...started, opId: 'own-4-transfer', kind: 'transfer', state: 'submitted' }])).toBe(true)
  })
})
