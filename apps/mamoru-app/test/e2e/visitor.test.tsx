import { describe, expect, test } from 'bun:test'
import type { AppConfig } from '@mamoru/domain'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { ApiContext } from '../../src/web/api/client.ts'
import { queryKeys } from '../../src/web/api/queries.ts'
import { tabsFor, type Tab } from '../../src/web/components/tabs.tsx'
import { greeting, VisitorView } from '../../src/web/components/visitor.tsx'
import { fixtureClient, fixtureConfig } from '../../src/web/fixtures/client.ts'
import { fixtureStats } from '../../src/web/fixtures/stats.ts'
import { buildRouter } from '../../src/web/router.tsx'
import { shellCard, type AuthCard } from '../../src/web/routes/index.tsx'
import { render } from './render.ts'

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
  test('Stats is the public Stats, with OPEN ACCOUNT in the header', async () => {
    const { html } = await app('/stats', on)
    expect(html).toContain('data-testid="visitor-open"')
    expect(html).toContain('class="sx"')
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
  test('asked: the notice on every tab, with the way to open an account and the way out', async () => {
    for (const t of ['portfolio', 'positions', 'history', 'stats'] as const) {
      const { html, text } = await view(t, true)
      expect(html).toContain('data-testid="example-notice"')
      expect(text).toContain('This is an example account: 10,000 USDC at Mamoru\'s real rates, not your money.')
      expect(text).toContain('Open account')
      expect(text).toContain('Exit example')
      // The notice comes before anything on the tab.
      expect(html.indexOf('example-notice')).toBeLessThan(html.indexOf('data-testid="tab-head"'))
    }
  })
  test('Portfolio: value, APR and where the money sits, from Stats', async () => {
    const { html, text } = await view('portfolio', true)
    expect(html).toContain('data-testid="example-account"')
    expect(text).toContain('10,000.00 USDC')
    expect(text).toContain(`${fixtureStats.snapshots.apr30d!.value.toFixed(1)}%`)
    expect(text).toContain('Good morning!')
  })
  test('Positions: the shares applied to the example; History: no history', async () => {
    expect((await view('positions', true)).html).toContain('data-testid="example-places"')
    expect((await view('history', true)).text).toContain('An example account has no history.')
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
  test('Stats offers the example too, and shows the notice once asked', async () => {
    expect((await view('stats', false)).html).toContain('data-testid="visitor-example"')
    const asked = await view('stats', true)
    expect(asked.html).toContain('data-testid="example-notice"')
    expect(asked.html).not.toContain('data-testid="visitor-example"')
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

describe('review of PR 534, round 2: the session and the config race', () => {
  type Step = Parameters<typeof shellCard>[0]
  const at = (over: Partial<Step>): Step => ({ cards: true, visitor: false, configSettled: false, tab: 'portfolio', choice: null, opened: 'create', closed: false, creating: false, shown: null, ...over })
  /** Runs the steps as renders do: each one sees the card the previous one showed. */
  const run = (steps: Partial<Step>[]) => {
    let shown: AuthCard = null
    return steps.map((s) => {
      const r = shellCard(at({ ...s, shown }))
      shown = r.card
      return r
    })
  }
  test('a deep link while the config is read: the sign-in card on that tab, kept when the flag turns out on or off', () => {
    for (const visitor of [true, false]) {
      const [before, after] = run([{ tab: 'positions', opened: 'signin' }, { tab: 'positions', opened: 'signin', configSettled: true, visitor }])
      expect(before).toEqual({ layout: 'cards', card: 'signin' })
      expect(after!.card).toBe('signin')
      expect(after!.layout).toBe(visitor ? 'visitor' : 'cards')
    }
  })
  test('a new visitor: no create card while the config is read; flag on, none; flag off or the wait over, the create card', () => {
    expect(run([{}, { configSettled: true, visitor: true }]).map((r) => r.card)).toEqual([null, null])
    expect(run([{}, { configSettled: true }]).map((r) => r.card)).toEqual([null, 'create'])
  })
  test('a create card already open when the config says on stays open (same card, same place)', () => {
    const [, open, on] = run([{}, { configSettled: true }, { configSettled: true, visitor: true }])
    expect(open).toEqual({ layout: 'cards', card: 'create' })
    expect(on).toEqual({ layout: 'visitor', card: 'create' })
  })
  test('the card is the same child in both layouts: the page first, the card second', async () => {
    const legacy = await app('/positions', 'pending')
    const visitor = await app('/positions', on)
    for (const { html } of [legacy, visitor]) expect(html.indexOf('data-testid="signin"')).toBeGreaterThan(html.lastIndexOf('</main>'))
  })
})

describe('review of PR 534, round 3: an open card changes only by the visitor', () => {
  type Step = Parameters<typeof shellCard>[0]
  const at = (over: Partial<Step>): Step => ({ cards: true, visitor: false, configSettled: false, tab: 'portfolio', choice: null, opened: 'signin', closed: false, creating: false, shown: null, ...over })
  const run = (steps: Partial<Step>[]) => {
    let shown: AuthCard = null
    return steps.map((s) => {
      const r = shellCard(at({ ...s, shown }))
      shown = r.card
      return r.card
    })
  }
  test('?signin=true, Create chosen after the wait, then the config says on, then fails: the create card throughout', () => {
    expect(run([{}, { configSettled: true }, { configSettled: true, choice: 'create' }, { configSettled: true, choice: 'create', visitor: true }, { configSettled: true, choice: 'create' }])).toEqual(['signin', 'signin', 'create', 'create', 'create'])
  })
  test('a create card on screen with no choice recorded stays when the layout goes back to the cards', () => {
    expect(run([{ visitor: true, configSettled: true, choice: 'create' }, { visitor: true, configSettled: true }, { configSettled: true }])).toEqual(['create', 'create', 'create'])
  })
})
