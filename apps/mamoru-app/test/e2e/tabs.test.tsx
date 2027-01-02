import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { FundingView, OpView, SessionView } from '@mamoru/domain'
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
  test('money between networks: the MOVING note on every tab, Positions included, once', async () => {
    for (const path of TABS) {
      const { html } = await page(path, saved, moving())
      expect(inFrame(html, 'frame-notes')).toBe(true)
      expect(between(html, 'data-testid="frame-notes"', 'data-testid="tab-head"')).toContain('Moving')
      expect(html.match(/class="wc-note-k">Moving</g)?.length).toBe(1)
    }
  })
  test('a stuck crossing: its note on every tab', async () => {
    const { withStuckTransfer } = await import('../../src/web/fixtures/money.ts')
    for (const path of TABS) expect(inFrame((await page(path, saved, withStuckTransfer('mint_budget'))).html, 'frame-notes')).toBe(true)
  })
  test('a token not priced yet: named in words on every tab, not behind an (i)', async () => {
    // An older view (no idle list) with cbBTC idle and no pool price to value it.
    const withCb: FundingView = { ...still(), money: undefined, idle: undefined, usdc: '2000000', cbbtc: '5000' }
    for (const path of TABS) {
      const router = buildRouter(createMemoryHistory({ initialEntries: [path] }))
      await router.load()
      const qc = client(saved, withCb)
      qc.removeQueries({ queryKey: queryKeys.pools })
      const { html, text } = paint(qc, router)
      expect(inFrame(html, 'unpriced-note')).toBe(true)
      expect(text).toContain('cbBTC not priced yet, not counted in the total.')
    }
  })
  test('a stopped account: the restart on every tab', async () => {
    const f = still()
    const stopped: FundingView = { ...f, active: false, positions: [], money: undefined }
    const ops: OpView[] = [{ opId: 'own-1-activate', kind: 'activate', state: 'confirmed', updatedAt: '2026-11-01T00:00:00.000Z' } as OpView]
    for (const path of TABS) {
      const { html } = await page(path, saved, stopped, ops)
      expect(inFrame(html, 'stopped-note')).toBe(true)
      expect(html.match(/data-testid="restart"/g)?.length).toBe(1)
    }
  })
  test('otto/mamoru#516, flag stopped_in_signature_band: a stopped account is in the signature band on every tab, same text, one restart, no frame note', async () => {
    const f = still()
    const stopped: FundingView = { ...f, active: false, positions: [], money: undefined }
    const ops: OpView[] = [{ opId: 'own-1-activate', kind: 'activate', state: 'confirmed', updatedAt: '2026-11-01T00:00:00.000Z' } as OpView]
    for (const path of TABS) {
      const { html, text } = await page(path, { ...saved, stoppedInBand: true }, stopped, ops)
      expect(html).toContain('data-testid="stopped"')
      expect(html).not.toContain('data-testid="stopped-note"')
      expect(text).toContain('Needs your signature Mamoru is stopped. Your money stays in your account. One tap with your passkey. Sign')
      expect(html.match(/data-testid="restart"/g)?.length).toBe(1)
      // The band sits above the tab's header, like every signature.
      expect(html.indexOf('data-testid="stopped"')).toBeLessThan(html.indexOf('data-testid="tab-head"'))
    }
    // A running account: no band for it, flag or not.
    expect((await page('/', { ...saved, stoppedInBand: true }, still())).html).not.toContain('data-testid="stopped"')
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
  test('no reading at all: every tab says so, in the frame', async () => {
    for (const path of ['/', '/positions', '/history', '/stats']) expect((await down(path)).text).toContain('Your money stays')
  })
  test('a past reading and no live one: Positions paints (no crash), Portfolio shows the past total', async () => {
    const last = { totalUsd: '21540000', readAt: new Date(Date.now() - 3_600_000).toISOString() }
    const positions = (await down('/positions', last)).html
    expect(positions).toContain('data-tab="positions"')
    expect(positions).toContain('data-testid="past-notice"')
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
