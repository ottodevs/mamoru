import { afterEach, describe, expect, test } from 'bun:test'
import type { FundingView, OpView, SessionView } from '@mamoru/domain'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { ApiContext } from '../../src/web/api/client.ts'
import { queryKeys } from '../../src/web/api/queries.ts'
import { SafeRef } from '../../src/web/components/safe-ref.tsx'
import type { Tab } from '../../src/web/components/tabs.tsx'
import { fixtureClient, fixtureConfig, fixtureFunding, fixtureSession, MONAD_FIXTURE_KEY, vsIdleFixture } from '../../src/web/fixtures/client.ts'
import { FIXTURE_ACCOUNT_KEY, FIXTURE_ADDRESS } from '../../src/web/fixtures/empty-account.ts'
import { dashboardV23, dashboardV23TwoVaults, rowanFunding, withStuckTransfer } from '../../src/web/fixtures/money.ts'
import { rowanAfterMove } from '../../src/web/fixtures/rowan-after.ts'
import { strategyFunding } from '../../src/web/fixtures/strategies.ts'
import { split } from '../../src/web/lib/money.ts'
import { lastLines } from '../../src/web/lib/history.ts'
import { forgetKept, keepAccount, openKept } from '../../src/web/lib/kept.ts'
import { shortHex } from '../../src/web/lib/format.ts'
import { HomeView, homeCopy, WithdrawDialog } from '../../src/web/routes/home.tsx'
import { jar } from '../web/mark.ts'
import { render } from './render.ts'

// otto/mamoru#682: the page on what the browser kept, which has no whole address in it: everything it paints has to do without.

const real = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
afterEach(() => {
  forgetKept()
  if (real) Object.defineProperty(globalThis, 'localStorage', real)
  else Reflect.deleteProperty(globalThis, 'localStorage')
  openKept(new QueryClient())
})

const PAID = `0x${'5a7e'.repeat(10)}` as const
const session: SessionView = { ...fixtureSession, mark: 'mark-5a7e', address: FIXTURE_ADDRESS, strategies: true, accountSecurity: true, sleeves: [{ accountKey: FIXTURE_ACCOUNT_KEY, chainId: 8453, address: FIXTURE_ADDRESS }, { accountKey: MONAD_FIXTURE_KEY, chainId: 143, address: PAID }] as SessionView['sleeves'] }
const lines: OpView[] = [{ opId: 'own-2-transfer', kind: 'transfer', state: 'confirmed', amountUsdc: '12000000', to: PAID, txHash: `0x${'2'.repeat(64)}`, updatedAt: '2026-12-31T10:00:00.000Z' }] as OpView[]

/** The next visit's cache: an account that was read, kept and opened again. */
function opened(f: FundingView): QueryClient {
  const m = new Map<string, string>()
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, writable: true, value: { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) } })
  const cookies = jar()
  const was = new QueryClient()
  const at = { updatedAt: Date.now() - 60_000 }
  was.setQueryData(queryKeys.session, session, at)
  was.setQueryData(queryKeys.funding(FIXTURE_ACCOUNT_KEY), f, at)
  was.setQueryData(queryKeys.ops(FIXTURE_ACCOUNT_KEY), { ops: lines }, at)
  was.setQueryData([...queryKeys.vsIdle(FIXTURE_ACCOUNT_KEY), 'usdc'], { answer: vsIdleFixture() }, at)
  keepAccount(was, FIXTURE_ACCOUNT_KEY, lastLines)
  const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
  qc.setQueryData(queryKeys.config, fixtureConfig)
  expect(openKept(qc)).toBe(true)
  // The router takes what has a document for a browser.
  cookies.back()
  return qc
}

async function paint(qc: QueryClient, tab: Tab) {
  const router = createRouter({ routeTree: createRootRoute({ component: () => <HomeView accountKey={FIXTURE_ACCOUNT_KEY} tab={tab} /> }), history: createMemoryHistory({ initialEntries: [tab === 'portfolio' ? '/' : `/${tab}`] }) })
  await router.load()
  return render(
    <ApiContext.Provider value={fixtureClient}>
      <QueryClientProvider client={qc}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </ApiContext.Provider>,
  )
}

describe('every kind of account paints from its copy, without an address in it', () => {
  const accounts: Record<string, FundingView> = {
    'idle money': fixtureFunding,
    'several positions and a vault': dashboardV23(),
    'two vaults': dashboardV23TwoVaults(),
    'two networks, and money between them': rowanFunding('flight'),
    'money that waits between them': withStuckTransfer(),
    'two networks': rowanAfterMove(),
    'with the chosen mix': strategyFunding('mix'),
  }
  for (const [name, f] of Object.entries(accounts))
    test(name, async () => {
      const qc = opened(f)
      const back = qc.getQueryData<FundingView>(queryKeys.funding(FIXTURE_ACCOUNT_KEY))!
      expect([back.address, qc.getQueryData<SessionView>(queryKeys.session)!.sleeves!.map((s) => s.address)] as unknown[]).toEqual([undefined, [undefined, undefined]])
      for (const tab of ['portfolio', 'positions', 'history'] as const) {
        const { html, text } = await paint(qc, tab)
        expect([tab, html.includes('data-testid="tab-skeleton"'), text.includes('undefined')]).toEqual([tab, false, false])
        // No link to an account, and nothing to copy, before this visit has read whose it is.
        expect([tab, /href="[^"]*\/address\//.test(html), /aria-label="Copy your [^"]*Safe address"/.test(html)]).toEqual([tab, false, false])
      }
      expect((await paint(qc, 'history')).text).toContain(shortHex(PAID))
    })
})

test('an account in its short form is neither linked nor copied', () => {
  const whole = render(<SafeRef chainId={8453} safe={FIXTURE_ADDRESS} />).html
  const short = render(<SafeRef chainId={8453} safe={shortHex(FIXTURE_ADDRESS)} />)
  expect([whole.includes('<button'), whole.includes('<a ')]).toEqual([true, true])
  expect([short.html.includes('<button'), short.html.includes('<a ')]).toEqual([false, false])
  expect(short.text).toContain(shortHex(FIXTURE_ADDRESS))
})

describe('Withdraw while its balance is not of now', () => {
  const sheet = (kept: { ago?: string; off?: string } | null) =>
    render(
      <ApiContext.Provider value={fixtureClient}>
        <QueryClientProvider client={new QueryClient()}>
          <WithdrawDialog accountKey={FIXTURE_ACCOUNT_KEY} s={split(fixtureFunding, null)} open onClose={() => {}} kept={kept} />
        </QueryClientProvider>
      </ApiContext.Provider>,
    ).html.match(/<button type="submit"[^>]*>[^<]*/)![0]
  test('its button says what it waits for, and comes back with the balance', () => {
    expect(sheet({})).toMatch(/disabled=""[^>]*>Reading your balance$/)
    expect(sheet(null)).toMatch(/^(?!.*disabled).*>Withdraw$/)
  })
  test('with no balance to withdraw from it stays off, and says it is not reading', () => {
    expect(sheet({ off: homeCopy.noReading })).toMatch(/disabled=""[^>]*>Withdraw$/)
  })
})
