import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { BridgeOutView, OtherChainsView, FundingView, OpView, RecoveryRequestView, SessionView } from '@mamoru/domain'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { ApiContext } from '../../src/web/api/client.ts'
import { queryKeys } from '../../src/web/api/queries.ts'
import { historyDot, readHistorySeen, tabCopy, tabOf, writeHistorySeen } from '../../src/web/components/tabs.tsx'
import { fixtureClient, fixtureConfig, fixtureSession } from '../../src/web/fixtures/client.ts'
import { FIXTURE_ACCOUNT_KEY, FIXTURE_ADDRESS } from '../../src/web/fixtures/empty-account.ts'
import { dashboardV23, v23Ops } from '../../src/web/fixtures/money.ts'
import { poolsResponse } from '../../src/web/fixtures/pools.ts'
import { fixtureStats } from '../../src/web/fixtures/stats.ts'
import { setAmountsHidden } from '../../src/web/lib/mask.ts'
import { buildRouter } from '../../src/web/router.tsx'
import { guardianStatus } from './guardian-status.ts'
import { render } from './render.ts'

// otto/mamoru#510 (prototype v24/v24b, 3 Dec): four tabs, one URL each, the same frame on every tab.

const unsaved: SessionView = { ...fixtureSession, address: FIXTURE_ADDRESS, recoverySaved: false, accountSecurity: true }
const saved: SessionView = { ...fixtureSession, recoverySaved: true, accountSecurity: true, passkeyBackup: true }
const dueApproval = { validUntil: Math.floor(Date.now() / 1000) + 3 * 86_400, renewDue: true, expired: false, policyId: 'conservador-live-v7' }
const moving = (): FundingView => dashboardV23()
const still = (): FundingView => {
  const f = dashboardV23()
  // The 30 USDC that crossed landed on Monad: they are in its position now, and the total is the same.
  const landed = BigInt(f.money!.inFlight[0]!.amountUsdc)
  const chains = f.money!.chains.map((c) => (c.chainId === 143 ? { ...c, totalUsdc: (BigInt(c.totalUsdc) + landed).toString(), positions: c.positions.map((p, i) => (i === 0 ? { ...p, valueUsdc: (BigInt(p.valueUsdc ?? p.amountUsdc) + landed).toString() } : p)) } : c))
  return { ...f, money: { ...f.money!, inFlight: [], chains } }
}

function client(session: SessionView | null, funding: FundingView = still(), ops: OpView[] = v23Ops()) {
  const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
  qc.setQueryData(queryKeys.config, fixtureConfig)
  qc.setQueryData(queryKeys.session, session)
  qc.setQueryData(queryKeys.pools, poolsResponse)
  qc.setQueryData(queryKeys.funding(FIXTURE_ACCOUNT_KEY), funding)
  qc.setQueryData(queryKeys.ops(FIXTURE_ACCOUNT_KEY), { ops })
  qc.setQueryData(queryKeys.ethereumSibling(FIXTURE_ACCOUNT_KEY), { state: 'none', offered: false })
  qc.setQueryData(queryKeys.otherChains(FIXTURE_ACCOUNT_KEY), { address: FIXTURE_ADDRESS, accountChainId: 8453, chains: [] })
  qc.setQueryData(queryKeys.stats, fixtureStats)
  if (session?.address) qc.setQueryData(queryKeys.guardianStatus(FIXTURE_ACCOUNT_KEY), guardianStatus(0))
  return qc
}

function paint(qc: QueryClient, router: ReturnType<typeof buildRouter>) {
  return render(
    <ApiContext.Provider value={fixtureClient}>
      <QueryClientProvider client={qc}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </ApiContext.Provider>,
  )
}

async function page(path: string, session: SessionView | null = saved, funding?: FundingView, ops?: OpView[]) {
  const router = buildRouter(createMemoryHistory({ initialEntries: [path] }))
  await router.load()
  return paint(client(session, funding, ops), router)
}

const between = (html: string, from: string, to: string) => html.slice(html.indexOf(from), html.indexOf(to, html.indexOf(from)))

describe('one URL per tab', () => {
  test('the paths name the tabs; /portfolio is Portfolio too; anything else is no tab', () => {
    expect(tabOf('/')).toBe('portfolio')
    expect(tabOf('/portfolio')).toBe('portfolio')
    expect(tabOf('/positions')).toBe('positions')
    expect(tabOf('/history/')).toBe('history')
    expect(tabOf('/stats')).toBe('stats')
    expect(tabOf('/help')).toBeNull()
  })

  for (const [path, tab] of [
    ['/', 'portfolio'],
    ['/positions', 'positions'],
    ['/history', 'history'],
    ['/stats', 'stats'],
  ] as const)
    test(`deep link ${path}: its tab is current, with its header`, async () => {
      const { html, text } = await page(path)
      expect(html).toContain(`data-testid="tab-head" data-tab="${tab}"`)
      expect(text).toContain(`${tabCopy[tab].title} ${tabCopy[tab].sub}`)
      const nav = between(html, 'class="main-tabs"', '</nav>')
      expect(nav).toContain(`aria-current="page" data-tab="${tab}"`)
      expect(nav.match(/aria-current="page"/g)?.length).toBe(1)
    })

  test('/portfolio redirects to /', async () => {
    const router = buildRouter(createMemoryHistory({ initialEntries: ['/portfolio'] }))
    const route = router.routesByPath['/portfolio'] as unknown as { options: { beforeLoad: () => void } }
    let thrown: unknown
    try {
      route.options.beforeLoad()
    } catch (e) {
      thrown = e
    }
    expect(thrown).toBeInstanceOf(Response)
    expect((thrown as { options?: { to?: string } }).options?.to).toBe('/')
  })

  test('back goes to the tab before; forward again; each step paints its tab', async () => {
    const router = buildRouter(createMemoryHistory({ initialEntries: ['/'] }))
    await router.load()
    // The links push the tab's path (the browser's history in the app; a memory history here).
    router.history.push('/positions')
    await router.load()
    router.history.push('/history')
    await router.load()
    expect(router.state.location.pathname).toBe('/history')
    router.history.back()
    await router.load()
    expect(router.state.location.pathname).toBe('/positions')
    expect(paint(client(saved), router).html).toContain('data-testid="tab-head" data-tab="positions"')
    router.history.back()
    await router.load()
    expect(router.state.location.pathname).toBe('/')
    expect(paint(client(saved), router).html).toContain('data-testid="tab-head" data-tab="portfolio"')
    router.history.forward()
    await router.load()
    expect(router.state.location.pathname).toBe('/positions')
  })
})

describe('the tabs bar', () => {
  test('signed in: PORTFOLIO · POSITIONS · HISTORY · STATS, at the top and in the phone bar', async () => {
    const { html } = await page('/')
    for (const bar of [between(html, 'class="main-tabs"', '</nav>'), between(html, 'class="tab-bar"', '</nav>')]) {
      const order = ['portfolio', 'positions', 'history', 'stats'].map((t) => bar.indexOf(`data-tab="${t}"`))
      expect(order.every((x) => x > 0)).toBe(true)
      expect([...order].sort((a, b) => a - b)).toEqual(order)
      expect(bar).toContain('href="/positions"')
      expect(bar).toContain('href="/history"')
    }
    // The phone bar: an icon and the label for each tab.
    expect(between(html, 'class="tab-bar"', '</nav>').match(/<svg/g)?.length).toBe(4)
  })

  // otto/mamoru#542: the phone bar stays at the bottom of the screen while the page scrolls under it.
  test('phone bar: fixed to the viewport, above the home indicator, the page padded for it', () => {
    const web = join(import.meta.dir, '../../src/web')
    // In <body>, outside the page: the page's entrance animation leaves a transform that would carry a fixed child along.
    expect(readFileSync(join(web, 'components/tabs.tsx'), 'utf8')).toContain('createPortal(bar, document.body)')
    // env(safe-area-inset-bottom) is 0 unless the page covers the whole screen.
    expect(readFileSync(join(import.meta.dir, '../../index.html'), 'utf8')).toMatch(/name="viewport"[^>]*viewport-fit=cover/)
    const css = readFileSync(join(web, 'tabs.css'), 'utf8')
    expect(css).toMatch(/\.tab-bar \{[^}]*position: fixed;[^}]*bottom: 0;[^}]*env\(safe-area-inset-bottom\)/)
    expect(css).toMatch(/\.page:has\(> \.top-nav\) \{ padding-bottom: calc\(5\.5rem \+ env\(safe-area-inset-bottom\)\); \}/)
  })

  test('signed out: Portfolio and the public Stats only', async () => {
    const { html } = await page('/stats', null)
    const nav = between(html, 'class="main-tabs"', '</nav>')
    expect(nav).toContain('data-tab="portfolio"')
    expect(nav).toContain('data-tab="stats"')
    expect(nav).not.toContain('data-tab="positions"')
    expect(nav).not.toContain('data-tab="history"')
  })
})

describe('the same frame on every tab', () => {
  for (const path of ['/', '/positions', '/history'])
    test(`${path}: LOG OUT, NEEDS YOUR SIGNATURE and no other notice, header with ADD CAPITAL · WITHDRAW, footer, in that order`, async () => {
      const { html } = await page(path, unsaved, { ...still(), approval: dueApproval })
      const at = (s: string) => html.indexOf(s)
      expect(at('data-testid="log-out"')).toBeGreaterThan(-1)
      // otto/mamoru#616: one notice at a time; the account's security waits behind the signature.
      expect(html.match(/class="sign-band"/g)?.length).toBe(1)
      expect(at('data-testid="renew"')).toBeGreaterThan(at('data-testid="log-out"'))
      expect(at('data-testid="tab-head"')).toBeGreaterThan(at('data-testid="renew"'))
      const head = between(html, 'data-testid="tab-head"', '</header>')
      expect(head).toContain('Add capital')
      expect(head).toContain('data-testid="withdraw-button"')
      // REPORT is a Portfolio action and ships with its milestone: not shown yet, on any tab.
      expect(html).not.toContain('data-testid="report-button"')
      expect(at('<footer class="foot">')).toBeGreaterThan(at('data-testid="tab-head"'))
    })

  // otto/mamoru#520 (Ot, 8 Dec): Stats is one page, the same for everyone: no band, no signature, no actions.
  test('/stats signed in: LOG OUT and the footer, but no signature on screen and no actions in the header', async () => {
    const { html } = await page('/stats', unsaved, { ...still(), approval: dueApproval })
    expect(html).toContain('data-testid="log-out"')
    // The signature stays mounted, hidden, so a prepared step survives the visit.
    expect(html).toMatch(/<div class="frame-wrap" inert="" hidden="">[\s\S]*data-testid="renew"/)
    const head = between(html, 'data-testid="tab-head"', '</header>')
    expect(head).not.toContain('Add capital')
    expect(head).not.toContain('data-testid="withdraw-button"')
  })

  test('the actions are only in the header: not a second time in the Portfolio top row', async () => {
    const { html } = await page('/')
    expect(html.match(/data-testid="withdraw-button"/g)?.length).toBe(1)
  })
})

describe('what each tab holds', () => {
  test('Portfolio: the top row and chart, one engine line with Positions →; no Working capital, no History', async () => {
    const { html, text } = await page('/')
    expect(html).toContain('aria-labelledby="total-title"')
    expect(html).toContain('data-testid="engine-line"')
    expect(between(html, 'data-testid="engine-line"', '</div>')).toMatch(/Your money is working\. 2\.40 USDC is not placed yet\. Next check at \d\d:\d\d\./)
    expect(html).toContain('class="pf-pulse-go" href="/positions"')
    expect(text).toContain('Positions →')
    expect(html).not.toContain('data-testid="working"')
    // History stays mounted (its filter and pages survive a switch), hidden.
    expect(html).toContain('<div class="tab-history" hidden="" data-testid="tab-history">')
  })

  test('Positions: Working capital and its rows, idle under the table; no top row, no History', async () => {
    const { html, text } = await page('/positions', saved, moving())
    expect(html).toContain('data-testid="working"')
    expect(text).toContain('Working capital')
    expect(html).toContain('data-testid="idle-note"')
    expect(html.indexOf('data-testid="idle-note"')).toBeGreaterThan(html.lastIndexOf('class="wc-list'))
    expect(html).not.toContain('aria-labelledby="total-title"')
    expect(html).toContain('<div class="tab-history" hidden="" data-testid="tab-history">')
  })

  test('History: the table, its filters and download; nothing else', async () => {
    const { html } = await page('/history')
    expect(html).toContain('<div class="tab-history" data-testid="tab-history">')
    expect(html).toContain('data-testid="history-download"')
    expect(html).not.toContain('data-testid="working"')
    expect(html).not.toContain('aria-labelledby="total-title"')
  })

  test('Stats signed in: every account added up inside the frame; under Total value no deposited or earned (#474, 14)', async () => {
    const { html, text } = await page('/stats')
    expect(html).toContain('data-testid="stats-deposits"')
    expect(html).toContain('data-testid="log-out"')
    const hero = between(html, 'class="sx-hero"', '</section>')
    for (const s of ['deposited', 'earned', 'since']) expect(hero).not.toContain(s)
    expect(text).toContain('Every Mamoru account, added up.')
  })

  test('Stats signed out: the public page, the sign-in link, no actions, no bands', async () => {
    const { html } = await page('/stats', null)
    expect(html).toContain('data-testid="stats-deposits"')
    expect(html).toContain('class="sx-signin"')
    expect(html).toContain('data-testid="tab-head" data-tab="stats"')
    expect(html).not.toContain('data-testid="withdraw-button"')
    expect(html).not.toContain('class="sign-band"')
  })

  test('Positions and History signed out: the returning-owner sign-in, never the create card', async () => {
    for (const path of ['/positions', '/history']) {
      const { html, text } = await page(path, null)
      expect(html).toContain('data-testid="signin"')
      expect(text).not.toContain('Create your account')
    }
  })
})

describe('notices about funds, a signature or a pending action are in the frame, on every tab (gate of PR 475)', () => {
  const TABS = ['/', '/positions', '/history', '/stats']
  const inFrame = (html: string, testid: string) => {
    const at = html.indexOf(`data-testid="${testid}"`)
    return at > -1 && at < html.indexOf('data-testid="tab-head"')
  }
  // otto/mamoru#692: nobody has anything to do about it, so it is the line under the title, and a row that opens on Positions.
  test('money between networks: the line on the tabs that have no row for it, and the row on Positions, once', async () => {
    for (const path of ['/', '/positions', '/history']) {
      const { html, text } = await page(path, saved, moving())
      expect(inFrame(html, 'frame-notes')).toBe(false)
      expect([path, text.includes('30.00 USDC moving from Base to Monad.'), html.match(/class="wc-note-k">Moving</g)?.length ?? 0]).toEqual([path, path !== '/positions', path === '/positions' ? 1 : 0])
    }
  })
  test('a late one: the line says so, and Positions why', async () => {
    const { withStuckTransfer } = await import('../../src/web/fixtures/money.ts')
    for (const path of ['/', '/positions', '/history']) {
      const { html, text } = await page(path, saved, withStuckTransfer('mint_budget'))
      expect(inFrame(html, 'frame-notes')).toBe(false)
      expect([path, text.includes('Your move to Monad is taking longer.'), html.includes('data-testid="stuck-note"')]).toEqual([path, path !== '/positions', path === '/positions'])
    }
  })
  test('a token not priced yet: in words beside the total, not behind an (i)', async () => {
    // An older view (no idle list) with cbBTC idle and no pool price to value it.
    const withCb: FundingView = { ...still(), money: undefined, idle: undefined, usdc: '2000000', cbbtc: '5000' }
    const router = buildRouter(createMemoryHistory({ initialEntries: ['/'] }))
    await router.load()
    const qc = client(saved, withCb)
    qc.removeQueries({ queryKey: queryKeys.pools })
    const { html, text } = paint(qc, router)
    expect(text).toContain('cbBTC has no price yet, so it is not in this total.')
    expect(html).not.toContain('class="wc-note"')
  })
  test('otto/mamoru#516: a stopped account is in the signature band on every tab, one restart; otto/mamoru#692: closed, it is the line, and Start is in Positions', async () => {
    const f = still()
    const stopped: FundingView = { ...f, active: false, positions: [], money: undefined }
    const started = { opId: 'own-1-activate', kind: 'activate', state: 'confirmed', updatedAt: '2026-11-01T00:00:00.000Z' } as OpView
    const ops: OpView[] = [{ opId: 'own-2-exit', kind: 'exit', state: 'confirmed', updatedAt: '2026-11-02T00:00:00.000Z' } as OpView, started]
    const starts = (html: string) => html.match(/>Start allocation<\/button>/g)?.length ?? 0
    for (const path of TABS) {
      const { html, text } = await page(path, saved, stopped, ops)
      expect(inFrame(html, 'stopped')).toBe(true)
      expect(text).toContain('Needs your signature Mamoru is stopped. Your money stays in your account. One tap with your passkey. Sign Close')
      expect([html.match(/data-testid="restart"/g)?.length, text.match(/Mamoru is stopped/g)?.length, starts(html)]).toEqual([1, 1, 0])
    }
    // A running account: no band for it.
    expect((await page('/', saved, still())).html).not.toContain('data-testid="stopped"')
    const was = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
    try {
      // Closed for that Stop, and for no other one.
      Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: (k: string) => (k.startsWith('mamoru:closed:') ? 'own-2-exit' : null), setItem: () => {}, removeItem: () => {} } })
      for (const path of ['/', '/positions', '/history']) {
        const { html, text } = await page(path, saved, stopped, ops)
        expect([path, html.includes('data-testid="restart"'), text.match(/Mamoru is stopped\./g)?.length, starts(html)]).toEqual([path, false, 1, path === '/positions' ? 1 : 0])
      }
      expect(starts((await page('/positions', { ...saved, readOnly: true }, stopped, ops)).html)).toBe(0)
      const again = [{ ...ops[0]!, opId: 'own-4-exit' }, { ...started, opId: 'own-3-activate' }, ...ops]
      expect((await page('/', saved, stopped, again)).html).toContain('data-testid="restart"')
    } finally {
      if (was) Object.defineProperty(globalThis, 'localStorage', was)
      else delete (globalThis as { localStorage?: unknown }).localStorage
    }
  })
  test('whoever only looks at the account reads what did not go through, and is offered nothing to approve again, in the notice or in History', async () => {
    const at = new Date(Date.now() - 3_600_000).toISOString()
    for (const kind of ['transfer', 'exit', 'activate', 'renew'] as const) {
      const failed = { opId: `own-20-${kind}`, kind, state: 'failed', ...(kind === 'transfer' ? { amountUsdc: '5000000' } : {}), updatedAt: at } as OpView
      for (const path of TABS) {
        const { html, text } = await page(path, { ...saved, readOnly: true }, still(), [failed, ...v23Ops()])
        expect([kind, path, inFrame(html, 'retry-note'), text.includes('Approve again')]).toEqual([kind, path, true, false])
      }
    }
  })
  test('an operation to approve again: on every tab while it is the last of its kind the owner sent, for a week', async () => {
    const failed = { opId: 'own-20-transfer', kind: 'transfer', state: 'failed', amountUsdc: '5000000', updatedAt: new Date(Date.now() - 3_600_000).toISOString() } as OpView
    for (const path of TABS) expect(inFrame((await page(path, saved, still(), [failed, ...v23Ops()])).html, 'retry-note')).toBe(true)
    const later = { opId: 'own-21-transfer', kind: 'transfer', state: 'confirmed', amountUsdc: '5000000', updatedAt: new Date(Date.now() - 60_000).toISOString() } as OpView
    expect((await page('/', saved, still(), [later, failed])).html).not.toContain('data-testid="retry-note"')
    // Sent before a withdraw that went through, failed after it (a timeout): already redone, never offered again.
    const lateFailure = { ...failed, updatedAt: new Date().toISOString() }
    const redone = { ...later, updatedAt: new Date(Date.now() - 120_000).toISOString() }
    expect((await page('/', saved, still(), [lateFailure, redone])).html).not.toContain('data-testid="retry-note"')
    // otto/mamoru#682: one that was approved before the other one failed is another withdrawal. This one's money is back, and it says so.
    const id = (ago: number) => (Date.now() - ago).toString(16).padStart(12, '0') + '5a7e'.repeat(8)
    const both = [{ ...later, prepareId: id(130_000) }, { ...failed, prepareId: id(200_000), updatedAt: new Date(Date.now() - 100_000).toISOString() }]
    const said = await page('/', saved, still(), both)
    expect(inFrame(said.html, 'retry-note')).toBe(true)
    expect(said.text).toContain('Your withdrawal of 5.00 USDC did not go through. The money stayed in your account.')
    expect((await page('/', saved, still(), [{ ...both[0]!, prepareId: id(90_000) }, both[1]!])).html).not.toContain('data-testid="retry-note"')
    // Older than a week: a row of History only.
    const old = { ...failed, updatedAt: new Date(Date.now() - 8 * 86_400_000).toISOString() }
    expect((await page('/', saved, still(), [old])).html).not.toContain('data-testid="retry-note"')
  })
})

describe('what is on its way is no notice, and what did not go through is the one (otto/mamoru#682)', () => {
  const own = (n: number, kind: OpView['kind'], p: Partial<OpView> = {}) => ({ opId: `own-${n}-${kind}`, kind, state: 'submitted', updatedAt: new Date().toISOString(), ...p }) as OpView
  const money = (n: number, p: Partial<OpView> = {}) => own(n, 'transfer', { amountUsdc: '50000000', ...p })
  /** The line under the title, and how many boxes are over the page. */
  const look = async (path: string, ops: OpView[], funding = still()) => {
    const { html } = await page(path, unsaved, funding, [...ops, ...v23Ops()])
    const over = html.slice(0, html.indexOf('data-testid="tab-head"'))
    return { line: between(html, '<h1>', '</div>').replace(/^.*<\/h1>/, '').replace(/<[^>]+>/g, ''), bands: over.match(/class="sign-band"/g)?.length ?? 0, notes: over.match(/class="wc-note"/g)?.length ?? 0, hushed: /class="[^"]* hush"/.test(html) }
  }
  test('a withdrawal, a Stop, a Start: in the place of the line under the title, and the notice that was there stays', async () => {
    const stopped = { ...still(), active: false }
    for (const [ops, line, funding] of [
      [[money(20)], '50.00 USDC on its way.'],
      [[money(21), money(20)], '100.00 USDC on its way.'],
      [[own(20, 'exit')], 'Mamoru is stopping.'],
      [[own(20, 'activate')], 'Mamoru is starting.', stopped],
      // The money first.
      [[own(21, 'exit'), money(20)], '50.00 USDC on its way.'],
    ] as const)
      for (const path of ['/', '/positions']) expect(await look(path, [...ops], funding)).toMatchObject({ line, bands: 1, notes: 0 })
  })
  test('History has it in a row of its own, and Stats is the same page for everyone: their line is the one of always', async () => {
    for (const tab of ['history', 'stats'] as const) expect((await look(`/${tab}`, [money(20)])).line).toBe(tabCopy[tab].sub)
  })
  test('the status line says nothing while the same is said under the title, and keeps its room; of anything else it goes on', async () => {
    for (const path of ['/', '/positions']) {
      expect((await look(path, [own(20, 'exit')])).hushed).toBe(true)
      expect((await look(path, [money(20)])).hushed).toBe(false)
      expect((await page(path, unsaved, still(), [own(21, 'exit'), money(20), ...v23Ops()])).text).toContain('Mamoru is stopping.')
    }
  })
  test('it did not go through: that is the notice, with the security behind it', async () => {
    const failed = { state: 'failed' } as const
    for (const ops of [[money(20, failed)], [own(20, 'exit', failed)]]) for (const path of ['/', '/positions', '/history']) expect(await look(path, ops)).toMatchObject({ bands: 0, notes: 1 })
    // Approved again: on its way, and the notice that waited is back.
    expect(await look('/', [own(21, 'exit'), own(20, 'exit', failed)])).toMatchObject({ line: 'Mamoru is stopping.', bands: 1, notes: 0 })
  })
  test('with the figures hidden, how much is on its way is hidden too', async () => {
    setAmountsHidden(true)
    try {
      expect((await look('/', [money(20)])).line).toMatch(/^[^\d]+ USDC on its way\.$/)
    } finally {
      setAmountsHidden(false)
    }
  })
  test('until the history is read nobody knows whether one did: the notice that would wait for it waits', async () => {
    const qc = client(unsaved)
    qc.removeQueries({ queryKey: queryKeys.ops(FIXTURE_ACCOUNT_KEY) })
    const router = buildRouter(createMemoryHistory({ initialEntries: ['/'] }))
    await router.load()
    expect(paint(qc, router).html).not.toContain('class="sign-band"')
  })
})

describe('the move from Ethereum that the account counts (otto/mamoru#692)', () => {
  const flight = { id: 'ethereum-route', kind: 'bridge' as const, from: 1, to: 8453, recipient: FIXTURE_ADDRESS, amountUsdc: '150000000', stage: 'burned' as const, feeUsdc: '0', finality: 'standard' as const }
  const counted = (): FundingView => ({ ...still(), money: { ...still().money!, inFlight: [flight] } }) as FundingView
  const route = (state: 'deposited' | 'filled', ago: number): BridgeOutView => ({ enabled: true, route: { state, amountUsdc: '150000000', outputUsdc: '149980000', at: new Date(Date.now() - ago).toISOString() } })
  const home = async (path: string, move: BridgeOutView) => {
    const router = buildRouter(createMemoryHistory({ initialEntries: [path] }))
    await router.load()
    const qc = client(saved, counted())
    qc.setQueryData(queryKeys.bridgeOut(FIXTURE_ACCOUNT_KEY), move)
    return paint(qc, router)
  }
  const said = (html: string) => between(html, '<h1>', '</div>').replace(/^.*<\/h1>/, '').replace(/<[^>]+>/g, '')
  test('is said once, from its own read, in the line or in the row that opens it', async () => {
    expect(said((await home('/', route('deposited', 60_000))).html)).toBe('150.00 USDC on its way from Ethereum.')
    const { html } = await home('/positions', route('deposited', 60_000))
    expect([html.match(/data-testid="elsewhere-row"/g)?.length, html.includes('data-testid="transfer"')]).toEqual([1, false])
    expect(said(html)).toBe(tabCopy.positions.sub)
    // It arrived, and the account was read before that.
    expect(said((await home('/', route('filled', 1_000))).html)).not.toContain('Ethereum')
  })
  test('and from the account where its own read does not know it yet: sent from another device, after an older one', async () => {
    for (const move of [{ enabled: true, route: null }, route('filled', 86_400_000)]) {
      expect(said((await home('/', move)).html)).toBe('150.00 USDC moving from Ethereum to Base.')
      expect((await home('/positions', move)).html).toContain('data-testid="transfer"')
    }
  })
})

describe('whatever the account has to say of itself, there is never a second box (otto/mamoru#692)', () => {
  const own = (n: number, kind: OpView['kind'], p: Partial<OpView> = {}) => ({ opId: `own-${n}-${kind}`, kind, state: 'confirmed', updatedAt: '2026-11-01T00:00:00.000Z', ...p }) as OpView
  const idle = (usdc: string, p: Partial<FundingView> = {}): FundingView => ({ ...still(), active: false, positions: [], money: undefined, approval: undefined, usdc, cbbtc: '0', idle: [{ token: 'USDC', amount: usdc, decimals: 6, valueUsdc: usdc }], overCap: null, ...p }) as FundingView
  const over = { usdc: '120500000', capUsdc: '100000000', overCap: { code: 'DEPOSIT_OVER_CAP' as const, usdc: '120500000', capUsdc: '100000000', excessUsdc: '20500000' } }
  /** How the account is, with its history and what the line under the title says of it, where nothing is on its way. */
  const STATES: Record<string, { f: () => FundingView | Promise<FundingView>; ops?: OpView[]; line: string | null; box?: boolean; move?: BridgeOutView }> = {
    'nothing to say': { f: still, line: null },
    'money on its way from Ethereum': { f: still, line: '150.00 USDC on its way from Ethereum.', move: { enabled: true, route: { state: 'deposited', amountUsdc: '150000000', outputUsdc: '149980000', at: new Date().toISOString() } } },
    'money on its way from Ethereum and between two networks': { f: moving, line: '150.00 USDC on its way from Ethereum.', move: { enabled: true, route: { state: 'deposited', amountUsdc: '150000000', outputUsdc: '149980000', at: new Date().toISOString() } } },
    'read from chain, with Mamoru not answering': { f: () => ({ ...still(), source: 'chain', active: false, approval: undefined, engine: undefined, chainRead: { positions: 'listed', listedAt: new Date(Date.now() - 2_400_000).toISOString() } }) as FundingView, line: 'Mamoru is not answering. Retrying.' },
    'over the limit': { f: () => idle(over.usdc, over), ops: [], line: null, box: true },
    'under the minimum': { f: () => idle('6930000', { deployed: false, deployMinUsdc: '20000000' }), ops: [], line: 'Add 13.07 USDC to start Mamoru.' },
    stopped: { f: () => idle('19900000', { deployed: true }), ops: [own(2, 'exit'), own(1, 'activate')], line: null, box: true },
    'money between two networks': { f: moving, line: '30.00 USDC moving from Base to Monad.' },
    'money between two networks that is late': { f: async () => (await import('../../src/web/fixtures/money.ts')).withStuckTransfer('mint_budget'), line: 'Your move to Monad is taking longer.' },
    'a token with no price': { f: () => ({ ...still(), money: undefined, idle: [{ token: 'cbETH', amount: '5000000000000000', decimals: 18, valueUsdc: '0', unpriced: true }] }) as unknown as FundingView, line: null },
  }
  const inTwoDays = Date.now() + 2 * 86_400_000
  /** What may ask for the one box, besides what the account says: each one by itself. */
  const NOTICES: Record<string, { session?: SessionView; ops?: OpView[]; f?: (f: FundingView) => FundingView; status?: unknown; recovery?: RecoveryRequestView; other?: OtherChainsView['chains'] }> = {
    'no other notice': {},
    'a recovery that waits': { session: { ...saved, recoveryAlertBanner: true }, recovery: { chainId: 8453, chain: 'Base', safe: FIXTURE_ADDRESS, module: '0x5a7e000000000000000000000000000000000004', startedAt: new Date(inTwoDays - 3 * 86_400_000).toISOString(), executeAfter: new Date(inTwoDays).toISOString(), ours: false } },
    'signers that Mamoru does not know': { session: unsaved, status: { ...guardianStatus(1), heldByOthers: true } },
    'what did not go through': { ops: [{ ...own(20, 'transfer', { state: 'failed', amountUsdc: '5000000' }), updatedAt: new Date(Date.now() - 3_600_000).toISOString() }] },
    'a renewal': { f: (f) => (f.active ? { ...f, approval: dueApproval as FundingView['approval'] } : f) },
    'the security': { session: unsaved },
    'money on another network and the security': { session: unsaved, other: [{ chainId: 42161, name: 'Arbitrum', status: 'observed', block: 1, usdc: '4000000', eth: '0', observedAt: '2026-11-01T00:00:00.000Z' }] },
    'the security and a renewal': { session: unsaved, f: (f) => (f.active ? { ...f, approval: dueApproval as FundingView['approval'] } : f) },
  }
  test('until the other networks are read nobody knows whether there is money there: the notice that would wait for it waits', async () => {
    const qc = client(unsaved)
    const shown = async () => {
      const router = buildRouter(createMemoryHistory({ initialEntries: ['/'] }))
      await router.load()
      return paint(qc, router).html.includes('class="sign-band"')
    }
    expect(await shown()).toBe(true)
    qc.removeQueries({ queryKey: queryKeys.otherChains(FIXTURE_ACCOUNT_KEY) })
    expect(await shown()).toBe(false)
  })
  test('who only looks is told of the money on another network, and is offered nothing but Close', async () => {
    const buttons = async (readOnly: boolean) => {
      const qc = client({ ...unsaved, ...(readOnly ? { readOnly } : {}) })
      qc.setQueryData(queryKeys.bridgeOut(FIXTURE_ACCOUNT_KEY), { route: null, enabled: true })
      qc.setQueryData(queryKeys.otherChains(FIXTURE_ACCOUNT_KEY), { address: FIXTURE_ADDRESS, accountChainId: 8453, chains: [{ chainId: 1, name: 'Ethereum', status: 'observed', block: 1, usdc: '150000000', eth: '0', observedAt: '2026-11-01T00:00:00.000Z' }] })
      const router = buildRouter(createMemoryHistory({ initialEntries: ['/'] }))
      await router.load()
      const { html } = paint(qc, router)
      return [...between(html, 'data-testid="elsewhere"', 'data-testid="tab-head"').matchAll(/<button[^>]*>([^<]+)<\/button>/g)].map((m) => m[1])
    }
    expect([await buttons(false), await buttons(true)]).toEqual([['Move to Base', 'Close'], ['Close']])
  })
  for (const [state, s] of Object.entries(STATES))
    test(state, async () => {
      for (const [name, n] of Object.entries(NOTICES))
        for (const path of ['/', '/positions', '/history']) {
          const qc = client(n.session ?? saved, (n.f ?? ((f) => f))(await s.f()), [...(n.ops ?? []), ...(s.ops ?? v23Ops())])
          if (n.status) qc.setQueryData(queryKeys.guardianStatus(FIXTURE_ACCOUNT_KEY), n.status)
          qc.setQueryData(queryKeys.bridgeOut(FIXTURE_ACCOUNT_KEY), s.move ?? { route: null, enabled: true })
          if (n.other) qc.setQueryData(queryKeys.otherChains(FIXTURE_ACCOUNT_KEY), { address: FIXTURE_ADDRESS, accountChainId: 8453, chains: n.other })
          if (n.recovery) qc.setQueryData(queryKeys.recoveryRequests(FIXTURE_ACCOUNT_KEY), { requests: [n.recovery] })
          const router = buildRouter(createMemoryHistory({ initialEntries: [path] }))
          await router.load()
          const { html } = paint(qc, router)
          const top = html.slice(0, html.indexOf('data-testid="tab-head"'))
          const boxes = top.match(/class="(?:sign-band|wc-note|card[^"]*)"/g)?.length ?? 0
          expect([state, name, path, boxes]).toEqual([state, name, path, name === 'no other notice' && !s.box ? 0 : name === 'a renewal' && !s.box && (state.startsWith('read from') || state === 'under the minimum') ? 0 : 1])
          const line = between(html, '<h1>', '</div>').replace(/^.*<\/h1>/, '').replace(/<[^>]+>/g, '')
          if (s.line && !(path === '/positions' && state.startsWith('money '))) expect([state, name, path, line]).toEqual([state, name, path, s.line])
        }
    })
})

describe('the live read down', () => {
  async function down(path: string, lastBalance?: { totalUsd: string; readAt: string }) {
    const { ApiRequestError } = await import('../../src/web/api/client.ts')
    const qc = client(saved)
    qc.removeQueries({ queryKey: queryKeys.funding(FIXTURE_ACCOUNT_KEY) })
    qc.setQueryDefaults(queryKeys.funding(FIXTURE_ACCOUNT_KEY), { retryOnMount: false })
    const q = qc.getQueryCache().build(qc, { queryKey: queryKeys.funding(FIXTURE_ACCOUNT_KEY) })
    q.setState({ status: 'error', error: new ApiRequestError(503, { error: 'down', code: 'OPERATOR_UNAVAILABLE' }), errorUpdatedAt: Date.now(), fetchStatus: 'idle' })
    if (lastBalance) qc.setQueryData(queryKeys.yieldLedger(FIXTURE_ACCOUNT_KEY), { asOf: null, accruedUsd: null, collectedUsd: null, earnedSoFarUsd: null, gasPaidWei: null, valueVsHoldUsd: null, feeAccruedUsd: null, lastBalance })
    const router = buildRouter(createMemoryHistory({ initialEntries: [path] }))
    await router.load()
    return paint(qc, router)
  }
  test('no reading at all: every tab says so under its title, and where the money would be that it is safe', async () => {
    for (const path of ['/', '/positions', '/history']) {
      const { html, text } = await down(path)
      expect([path, text.includes('Mamoru is not answering. Retrying.'), text.includes('Your money stays in your account.'), html.includes('class="wc-note"')]).toEqual([path, true, path !== '/history', false])
    }
  })
  test('a past reading and no live one: Positions paints (no crash), Portfolio shows the past total', async () => {
    const last = { totalUsd: '21540000', readAt: new Date(Date.now() - 3_600_000).toISOString() }
    const positions = (await down('/positions', last)).html
    expect(positions).toContain('data-tab="positions"')
    expect(positions).toContain('Mamoru is not answering. Retrying.')
    expect(positions).toContain('Your money stays in your account. Positions could not be read.')
    expect((await down('/', last)).html).toContain('data-testid="past-reading"')
  })
})

describe('dots', () => {
  const g = globalThis as { localStorage?: Storage }
  const had = g.localStorage
  afterEach(() => {
    if (had) g.localStorage = had
    else delete g.localStorage
  })
  const fakeStorage = (init: Record<string, string> = {}) => {
    const m = new Map(Object.entries(init))
    return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), m }
  }

  test('POSITIONS: a dot while money is moving, none when it is still', async () => {
    expect((await page('/', saved, moving())).html).toContain('data-testid="dot-positions"')
    expect((await page('/', saved, still())).html).not.toContain('data-testid="dot-positions"')
  })

  test('HISTORY: a dot for rows newer than the last visit; none on History itself, none before a first visit', async () => {
    const seen = new Date(Date.now() - 24 * 3_600_000).toISOString()
    g.localStorage = fakeStorage({ [`mamoru:history-seen:${FIXTURE_ACCOUNT_KEY}`]: seen }) as unknown as Storage
    expect((await page('/')).html).toContain('data-testid="dot-history"')
    expect((await page('/positions')).html).toContain('data-testid="dot-history"')
    expect((await page('/history')).html).not.toContain('data-testid="dot-history"')
    // Seen after the newest row: no dot.
    g.localStorage = fakeStorage({ [`mamoru:history-seen:${FIXTURE_ACCOUNT_KEY}`]: new Date(Date.now() + 60_000).toISOString() }) as unknown as Storage
    expect((await page('/')).html).not.toContain('data-testid="dot-history"')
    // Never visited: the first read is the baseline.
    g.localStorage = fakeStorage() as unknown as Storage
    expect((await page('/')).html).not.toContain('data-testid="dot-history"')
  })

  test('the last visit is kept per account and per viewer; blocked storage never throws', () => {
    const s = fakeStorage()
    writeHistorySeen('a1', '2026-12-03T10:00:00.000Z', () => s)
    expect(readHistorySeen('a1', () => s)).toBe('2026-12-03T10:00:00.000Z')
    expect(readHistorySeen('a2', () => s)).toBeNull()
    const blocked = () => {
      throw new Error('SecurityError')
    }
    expect(readHistorySeen('a1', blocked)).toBeNull()
    expect(() => writeHistorySeen('a1', 'x', blocked)).not.toThrow()
    expect(historyDot('2026-12-03T10:00:00.000Z', '2026-12-02T10:00:00.000Z')).toBe(true)
    expect(historyDot('2026-12-02T10:00:00.000Z', '2026-12-03T10:00:00.000Z')).toBe(false)
    expect(historyDot('2026-12-03T10:00:00.000Z', null)).toBe(false)
    expect(historyDot(null, '2026-12-03T10:00:00.000Z')).toBe(false)
  })
})
