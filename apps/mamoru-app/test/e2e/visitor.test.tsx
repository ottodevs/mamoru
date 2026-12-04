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
import { render } from './render.ts'

// otto/mamoru#520: a visitor without an account, behind the /ops flag visitor_example (AppConfig.visitorExample).

const on: AppConfig = { ...fixtureConfig, visitorExample: true }

function client(config: AppConfig) {
  const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
  qc.setQueryData(queryKeys.config, config)
  qc.setQueryData(queryKeys.session, null)
  qc.setQueryData(queryKeys.stats, fixtureStats)
  return qc
}

/** The app as a visitor without a session sees it on `path`. */
async function app(path: string, config: AppConfig) {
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
async function view(tab: Tab, example: boolean, hour = 9) {
  const qc = client(on)
  const router = createRouter({ routeTree: createRootRoute({ component: () => <VisitorView tab={tab} example={example} onExample={() => {}} onExit={() => {}} onOpen={() => {}} onSignIn={() => {}} hour={hour} /> }), history: createMemoryHistory({ initialEntries: ['/'] }) })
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
