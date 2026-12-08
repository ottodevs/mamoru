import { describe, expect, setSystemTime, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AppConfig } from '@mamoru/domain'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { ApiContext } from '../../src/web/api/client.ts'
import { queryKeys } from '../../src/web/api/queries.ts'
import { TabHead, tabsFor, type Tab } from '../../src/web/components/tabs.tsx'
import { greeting, VisitorView } from '../../src/web/components/visitor.tsx'
import VisitorExample from '../../src/web/components/visitor-example.tsx'
import { fixtureClient, fixtureConfig } from '../../src/web/fixtures/client.ts'
import { fixtureStats } from '../../src/web/fixtures/stats.ts'
import { buildRouter } from '../../src/web/router.tsx'
import { cardOf, pageOf, visitorAutoCard, type AuthCard } from '../../src/web/routes/index.tsx'
import { count, render } from './render.ts'

// otto/mamoru#520: a visitor without an account, behind the /ops flag visitor_example (AppConfig.visitorExample).

const on: AppConfig = { ...fixtureConfig, visitorExample: true }

/** `config`: the answer; 'pending': not read yet; { stale }: a read that failed after an earlier answer (kept beside the error). */
type ConfigRead = AppConfig | 'pending' | { stale: AppConfig }

function client(read: ConfigRead) {
  const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
  if (read !== 'pending' && !('stale' in read)) qc.setQueryData(queryKeys.config, read)
  if (read !== 'pending' && 'stale' in read) {
    qc.setQueryData(queryKeys.config, read.stale)
    qc.setQueryDefaults(queryKeys.config, { retryOnMount: false, enabled: false })
    qc.getQueryCache().find({ queryKey: queryKeys.config })!.setState({ status: 'error', error: new Error('down'), errorUpdatedAt: Date.now(), fetchStatus: 'idle' })
  }
  qc.setQueryData(queryKeys.session, null)
  qc.setQueryData(queryKeys.stats, fixtureStats)
  return qc
}

/** The app as a visitor without a session sees it on `path`. */
async function app(path: string, config: ConfigRead) {
  const qc = client(config)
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

/** One visitor tab, example asked for or not. */
async function view(tab: Tab, example: boolean, hour = 9, inert = false) {
  const qc = client(on)
  const router = createRouter({ routeTree: createRootRoute({ component: () => <VisitorView inert={inert} tab={tab} example={example} onExample={() => {}} onExit={() => {}} onOpen={() => {}} onSignIn={() => {}} hour={hour} /> }), history: createMemoryHistory({ initialEntries: ['/'] }) })
  await router.load()
  return render(
    <ApiContext.Provider value={fixtureClient}>
      <QueryClientProvider client={qc}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </ApiContext.Provider>,
  )
}

describe('flag off: the signed-out app as it was', () => {
  test('Portfolio and Stats only, the create card, no SIGN IN, no example', async () => {
    const { html } = await app('/', fixtureConfig)
    expect(html).toContain('data-testid="onboarding"')
    expect(html).not.toContain('data-tab="positions"')
    expect(html).not.toContain('nav-signin')
    expect(html).not.toContain('visitor-')
    expect(html).not.toContain('example-notice')
  })
  test('tabsFor without the flag: two tabs', () => {
    expect(tabsFor(false)).toEqual(['portfolio', 'stats'])
    expect(tabsFor(true)).toEqual(['portfolio', 'positions', 'history', 'stats'])
  })
})

describe('flag on: the visitor\'s four tabs', () => {
  test('four tabs, SIGN IN, OPEN ACCOUNT; no card and no example by default', async () => {
    const { html, text } = await app('/', on)
    for (const t of ['portfolio', 'positions', 'history', 'stats']) expect(html).toContain(`data-tab="${t}"`)
    expect(html).toContain('data-testid="nav-signin"')
    expect(html).toContain('data-testid="visitor-open"')
    expect(html).toContain('data-testid="visitor-example"')
    expect(html).not.toContain('data-testid="onboarding"')
    expect(html).not.toContain('data-testid="example-notice"')
    expect(html).not.toContain('data-testid="example-account"')
    expect(text).toContain('Ready to put your money to work?')
  })
  test('a deep link stays on its tab and opens the sign-in card over it, closable', async () => {
    const { html } = await app('/positions', on)
    expect(html).toContain('data-testid="visitor-positions"')
    expect(html).toContain('data-testid="signin"')
    expect(html).toContain('data-testid="card-close"')
  })
  test('Stats is the public Stats, the same for everyone: no action, banner, notice or example', async () => {
    for (const example of [false, true]) {
      const { html } = await view('stats', example)
      expect(html).toContain('class="sx"')
      for (const id of ['visitor-open', 'visitor-example', 'example-banner', 'sign-banner']) expect(html).not.toContain(`data-testid="${id}"`)
    }
  })
  test('the greeting reads the browser\'s local clock (mocked clocks)', async () => {
    for (const [h, g] of [[8, 'Good morning!'], [12, 'Good afternoon!'], [18, 'Good afternoon!'], [19, 'Good evening!'], [23, 'Good evening!']] as const) {
      setSystemTime(new Date(2026, 11, 8, h, 30))
      const qc = client(on)
      const router = createRouter({ routeTree: createRootRoute({ component: () => <VisitorView tab="portfolio" example={false} onExample={() => {}} onExit={() => {}} onOpen={() => {}} onSignIn={() => {}} /> }), history: createMemoryHistory({ initialEntries: ['/'] }) })
      await router.load()
      const { text } = render(
        <ApiContext.Provider value={fixtureClient}>
          <QueryClientProvider client={qc}>
            <RouterProvider router={router} />
          </QueryClientProvider>
        </ApiContext.Provider>,
      )
      expect(text).toContain(g)
    }
    setSystemTime()
  })
  test('the greeting follows the local hour', () => {
    expect(greeting(9)).toBe('Good morning!')
    expect(greeting(12)).toBe('Good afternoon!')
    expect(greeting(18)).toBe('Good afternoon!')
    expect(greeting(19)).toBe('Good evening!')
  })
})

describe('the example, only when asked for, always under its notice', () => {
  test('not asked: each tab offers it and shows no figure', async () => {
    for (const t of ['portfolio', 'positions', 'history'] as const) {
      const { html } = await view(t, false)
      expect(html).toContain('data-testid="visitor-example"')
      expect(html).not.toContain('data-testid="example-notice"')
      expect(html).not.toContain('10,000.00')
    }
  })
  test('asked: the example\'s own screens load on demand, with no greeting and no OPEN ACCOUNT of the visitor\'s', async () => {
    const portfolio = await view('portfolio', true, 9)
    expect(portfolio.html).toContain('data-testid="tab-skeleton"')
    expect(portfolio.text).not.toContain('Good morning!')
    expect(portfolio.html).not.toContain('data-testid="visitor-open"')
  })
})

// otto/mamoru#520 (Ot, 7 Dec): the example is the account's real screens on the Lab replay, read-only.
const NOW = Date.UTC(2026, 11, 7, 12, 0)
async function example(tab: Tab, inert = false) {
  const qc = client(on)
  const router = createRouter({ routeTree: createRootRoute({ component: () => <VisitorExample tab={tab} onOpen={() => {}} onExit={() => {}} onSignIn={() => {}} now={NOW} inert={inert} /> }), history: createMemoryHistory({ initialEntries: ['/'] }) })
  await router.load()
  return render(
    <ApiContext.Provider value={fixtureClient}>
      <QueryClientProvider client={qc}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </ApiContext.Provider>,
  )
}

describe('the example account: the real screens, read-only', () => {
  test('every account tab: the sign banner with the example and its one action, OPEN ACCOUNT; no greeting, no owner action', async () => {
    for (const t of ['portfolio', 'positions', 'history'] as const) {
      const { html, text } = await example(t)
      expect(count(html, 'data-testid="example-banner"')).toBe(1)
      expect(html).toMatch(/<section class="sign-band" data-testid="example-banner"/)
      expect(text).toContain('Example account')
      expect(text).toContain('This is an example account with 10,530 USDC, read-only.')
      expect(text).toContain('Illustrative figures that show how the app looks. Not your money, not a forecast, and no returns are guaranteed.')
      // otto/mamoru#520 r3: no calendar date anywhere in the example; its days read as the example's day of life
      // ("17.6% APR" is the rate, so an upper-case APR is not read as April).
      expect(text.match(/\b\d{1,2}\s(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec|JAN|FEB|MAR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)\b|\b20\d\d\b/)?.[0] ?? null).toBe(null)
      expect(text).toContain('Exit example')
      expect(count(html, 'data-testid="visitor-open"')).toBe(1)
      expect(html).not.toContain('ex-tag')
      expect(text).not.toMatch(/Good (morning|afternoon|evening)|Ready to put your money/)
      expect(html).toContain('data-testid="nav-signin"')
      expect(html).not.toContain('data-testid="log-out"')
      expect(text).not.toMatch(/\b(Add capital|Withdraw|Deposit)\b/i)
      // The banner comes before the tab's header, where a signature would be.
      expect(html.indexOf('example-banner')).toBeLessThan(html.indexOf('data-testid="tab-head"'))
    }
  })
  test('it opens with a card that says its figures are illustrative and guarantee no returns', async () => {
    const { text } = await example('portfolio')
    expect(text).toContain('An example, not a promise')
    expect(text).toContain('Mamoru does not guarantee returns.')
    expect(text).toContain('Show the example')
  })
  test('Portfolio: since the opening and the chart in the example\'s days, never a date', async () => {
    const { html } = await example('portfolio')
    expect(html).toMatch(/data-testid="vs-idle-since"[^>]*>since (opening|Day \d+)/)
  })
  test('Portfolio: the replay\'s value, never a round 10,000', async () => {
    const { text } = await example('portfolio')
    expect(text).toContain('10,754.58')
    expect(text).toContain('10,530.00')
    expect(text).not.toContain('10,000')
  })
  test('Positions: the three of the live policy, one per bucket (Morpho vault, WETH/USDC, USDC/cbBTC), and nothing else', async () => {
    const { html, text } = await example('positions')
    expect(count(html, 'data-testid="position"')).toBe(3)
    expect(text).toContain('USDC / cbBTC pool')
    expect(text).toContain('WETH / USDC pool')
    expect(text).toContain('Morpho')
    expect(text).not.toContain('USDT')
  })
  test('a card open over the example: the example is inert', async () => {
    expect((await example('portfolio', true)).html).toMatch(/data-testid="example-account" inert=""/)
    expect((await example('portfolio')).html).not.toMatch(/data-testid="example-account" inert/)
  })
  test('History: the replay\'s operations, newest first', async () => {
    const { text } = await example('history')
    expect(text).toContain('Collected fees from USDC/cbBTC')
  })
})

describe('review of PR 534', () => {
  test('config not read yet: the flag-off app; the sign-in card at once (on the tab the link named), the create card waits', async () => {
    const root = await app('/', 'pending')
    expect(root.html).not.toContain('data-testid="onboarding"')
    expect(root.html).not.toContain('nav-signin')
    const deep = await app('/positions', 'pending')
    expect(deep.html).toContain('data-testid="signin"')
  })
  test('a failed config read is the flag off, even with an earlier "on" kept beside the error', async () => {
    const { html } = await app('/', { stale: on })
    expect(html).toContain('data-testid="onboarding"')
    expect(html).not.toContain('data-tab="positions"')
    expect(html).not.toContain('nav-signin')
    expect(html).not.toContain('visitor-')
  })
  test('a card open: the page and the bottom bar behind it are inert; no card: nothing inert', async () => {
    const { html } = await app('/positions', on)
    expect(html).toContain('data-testid="signin"')
    expect(html).toMatch(/<main[^>]*inert=""/)
    expect(html).toMatch(/data-testid="tab-bar" inert=""/)
    const open = await app('/', on)
    expect(open.html).not.toContain('inert=""')
  })
})

/**
 * The shell's card as AppShell runs it, render by render: decided once by itself (then frozen), then only the visitor's own
 * actions (`act`) change it. Config and route (`visitor`, `configSettled`, `tab`) only choose the page.
 */
type World = { visitor: boolean; configSettled: boolean; tab: Tab; returning: boolean; creating: boolean; cards: boolean; act?: AuthCard }
function shell(steps: Partial<World>[]) {
  let opened: 'signin' | 'create' | null = null
  let auto: AuthCard | undefined
  let choice: AuthCard | undefined
  let prev: { layout: ReturnType<typeof pageOf>; card: AuthCard } | null = null
  let seen = false
  let w: World = { visitor: false, configSettled: false, tab: 'portfolio', returning: false, creating: false, cards: true }
  return steps.map((step) => {
    const { act, ...rest } = step
    w = { ...w, ...rest }
    if (act !== undefined) choice = act
    if (!w.cards) {
      opened = null
      auto = undefined
    }
    const returning = w.returning || w.tab === 'positions' || w.tab === 'history'
    if (w.cards && opened === null) opened = returning ? 'signin' : 'create'
    if (w.cards && auto === undefined) auto = visitorAutoCard({ returning, tab: w.tab })
    const layout = pageOf({ cards: w.cards, visitor: w.visitor, tab: w.tab })
    const carried = prev && (prev.layout === 'visitor') !== (layout === 'visitor') ? prev.card : null
    const card = cardOf({ cards: w.cards, creating: w.creating, choice, carried, layout, tab: w.tab, configSettled: w.configSettled, opened, visitorAuto: auto ?? null, visitorSeen: seen || layout === 'visitor' })
    if (layout === 'visitor') seen = true
    // As AppShell: a carried card becomes the visitor's; leaving the shell ends the choice (an effect, after this render).
    if (carried !== null && choice === undefined && w.cards) choice = carried
    prev = { layout, card }
    if (!w.cards) choice = undefined
    return { page: layout, card }
  })
}
const cardsOf = (steps: Partial<World>[]) => shell(steps).map((r) => r.card)

describe('review of PR 534, rounds 2-4: one card, changed only by the visitor', () => {
  test('a deep link while the config is read: the sign-in card on that tab, kept when the flag turns out on or off', () => {
    for (const visitor of [true, false]) {
      const [before, after] = shell([{ tab: 'positions' }, { configSettled: true, visitor }])
      expect(before).toEqual({ page: 'cards', card: 'signin' })
      expect(after).toEqual({ page: visitor ? 'visitor' : 'cards', card: 'signin' })
    }
  })
  test('a new visitor: no create card while the config is read; flag on, none; flag off or the wait over, the create card', () => {
    expect(cardsOf([{}, { configSettled: true, visitor: true }])).toEqual([null, null])
    expect(cardsOf([{}, { configSettled: true }])).toEqual([null, 'create'])
  })
  test('a create card open when the config says on stays (round 2)', () => {
    expect(cardsOf([{}, { configSettled: true }, { visitor: true }])).toEqual([null, 'create', 'create'])
  })
  test('?signin=true, Create chosen after the wait, then the config on, then failing: the create card throughout (round 3)', () => {
    expect(cardsOf([{ returning: true }, { configSettled: true }, { act: 'create' }, { visitor: true }, { visitor: false }])).toEqual(['signin', 'signin', 'create', 'create', 'create'])
  })
  test('on Stats, Create opened and the account being approved: the config failing keeps the card over Stats (round 4)', () => {
    const r = shell([{ tab: 'stats', visitor: true, configSettled: true }, { act: 'create' }, { creating: true }, { visitor: false }])
    expect(r.map((x) => x.card)).toEqual([null, 'create', 'create', 'create'])
    expect(r[3]!.page).toBe('stats')
  })
  test('Not now, the flag off, Create chosen, the flag back on: never reopened by itself, never closed by itself (round 4)', () => {
    expect(cardsOf([{ visitor: true, configSettled: true, returning: true }, { act: null }, { visitor: false }, { act: 'create' }, { visitor: true }])).toEqual(['signin', null, null, 'create', 'create'])
  })
  test('the card is the same child on every route and in both layouts: the page first, the card second', async () => {
    const legacy = await app('/positions', 'pending')
    const visitor = await app('/positions', on)
    for (const { html } of [legacy, visitor]) expect(html.indexOf('data-testid="signin"')).toBeGreaterThan(html.lastIndexOf('</main>'))
  })
})

describe('review of PR 534, round 5', () => {
  test('Stats is public: no card opens there by itself, for a returning owner either, flag on or off', () => {
    for (const visitor of [true, false]) expect(cardsOf([{ tab: 'stats', returning: true, visitor, configSettled: true }])).toEqual([null])
  })
  test('flag on, the decision on Stats is frozen: going to another tab never opens a card by itself', () => {
    expect(cardsOf([{ tab: 'stats', visitor: true, configSettled: true }, { tab: 'positions' }, { tab: 'history' }, { tab: 'portfolio', returning: true }])).toEqual([null, null, null, null])
  })
  test('flag off, as before #520: Stats then Portfolio opens the card decided when the cards started', () => {
    expect(cardsOf([{ tab: 'stats', configSettled: true }, { tab: 'portfolio' }])).toEqual([null, 'create'])
    expect(cardsOf([{ tab: 'stats', configSettled: true, returning: true }, { tab: 'portfolio' }])).toEqual([null, 'signin'])
  })
  test('flag on, a card opened on Stats is the visitor\'s, and stays until they close it', () => {
    expect(cardsOf([{ tab: 'stats', visitor: true, configSettled: true }, { act: 'signin' }, { tab: 'portfolio' }, { act: null }])).toEqual([null, 'signin', 'signin', null])
  })
  test('no card outside the signed-out shell, and the choice ends with it: a session error, then signed out again', () => {
    expect(cardsOf([{ visitor: true, configSettled: true }, { act: 'create' }, { cards: false }, { cards: true, returning: true }])).toEqual([null, 'create', null, 'signin'])
  })
  test('flag on, every card can be closed, also once the page under it is no longer the visitor\'s', async () => {
    expect((await app('/positions', on)).html).toContain('data-testid="card-close"')
  })
  test('flag off: no "Not now", no Sign in / Open account box', async () => {
    for (const path of ['/', '/positions', '/history', '/stats']) {
      const { html } = await app(path, fixtureConfig)
      expect(html).not.toContain('card-close')
      expect(html).not.toContain('cards-closed')
    }
  })
})

describe('flag off: the signed-out app as main renders it', () => {
  // __golden__/signed-out-*.html were rendered from main (e264b989, this branch's base) with the same query data, flag off.
  // The card is the same markup; only its place differs: main draws it as the last child of <main>, this branch as the
  // shell's second child right after it (the one slot that keeps it mounted across a layout switch). Both are the same
  // fixed overlay, so nothing on screen moves; the comparison puts it back where main had it.
  const golden = (f: string) => readFileSync(join(import.meta.dir, '__golden__', f), 'utf8').trimEnd()
  const asMain = (html: string) => {
    const at = html.lastIndexOf('</main><div class="fixed inset-0')
    if (at === -1) return html
    // The card runs to the router's scroll-restoration script that follows the shell, or to the end.
    const rest = html.slice(at + '</main>'.length)
    const end = rest.indexOf('<script>')
    const card = end === -1 ? rest : rest.slice(0, end)
    return `${html.slice(0, at)}${card}</main>${end === -1 ? '' : rest.slice(end)}`
  }
  for (const [path, name] of [['/', 'root'], ['/stats', 'stats'], ['/positions', 'positions'], ['/history', 'history']] as const) {
    test(`${path}: identical to main`, async () => {
      expect(asMain((await app(path, fixtureConfig)).html)).toBe(golden(`signed-out-${name}.html`))
    })
  }
})

describe('final review of PR 534: flag off, Back to Stats', () => {
  test('/stats, then Portfolio (its card), then Back to /stats: no card on Stats', () => {
    expect(shell([{ tab: 'stats', configSettled: true }, { tab: 'portfolio' }, { tab: 'stats' }])).toEqual([
      { page: 'stats', card: null },
      { page: 'cards', card: 'create' },
      { page: 'stats', card: null },
    ])
  })
  test('/stats, Portfolio, "I already have an account", then Back to /stats: no card on Stats; Portfolio again: the sign-in card', () => {
    expect(cardsOf([{ tab: 'stats', configSettled: true }, { tab: 'portfolio' }, { act: 'signin' }, { tab: 'stats' }, { tab: 'portfolio' }])).toEqual([null, 'create', 'signin', null, 'signin'])
  })
  test('a returning owner, the same way: no card on Stats', () => {
    expect(cardsOf([{ tab: 'stats', configSettled: true, returning: true }, { tab: 'portfolio' }, { tab: 'stats' }])).toEqual([null, 'signin', null])
  })
  test('flag on at some point: a card the visitor opened on Stats stays there when the flag goes off (round 4)', () => {
    expect(cardsOf([{ tab: 'stats', visitor: true, configSettled: true }, { act: 'create' }, { visitor: false }])).toEqual([null, 'create', 'create'])
  })
})
