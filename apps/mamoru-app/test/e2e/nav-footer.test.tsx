import { describe, expect, test } from 'bun:test'
import type { SessionView } from '@mamoru/domain'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { ApiContext } from '../../src/web/api/client.ts'
import { queryKeys } from '../../src/web/api/queries.ts'
import { securityBandCopy } from '../../src/web/components/site-footer.tsx'
import { fixtureClient, fixtureConfig, fixtureFunding, fixtureSession } from '../../src/web/fixtures/client.ts'
import { FIXTURE_ACCOUNT_KEY, FIXTURE_ADDRESS } from '../../src/web/fixtures/empty-account.ts'
import { fixtureStats } from '../../src/web/fixtures/stats.ts'
import { poolsResponse } from '../../src/web/fixtures/pools.ts'
import { buildRouter } from '../../src/web/router.tsx'
import { render } from './render.ts'

// otto/mamoru#473: nav and footer of Portfolio and /stats (v23, stats v4); the four tabs themselves are tabs.test.tsx (#510).

async function page(path: string, session: SessionView | null) {
  const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
  qc.setQueryData(queryKeys.config, fixtureConfig)
  qc.setQueryData(queryKeys.session, session)
  qc.setQueryData(queryKeys.pools, poolsResponse)
  qc.setQueryData(queryKeys.funding(FIXTURE_ACCOUNT_KEY), fixtureFunding)
  qc.setQueryData(queryKeys.ops(FIXTURE_ACCOUNT_KEY), { ops: [] })
  qc.setQueryData(queryKeys.ethereumSibling(FIXTURE_ACCOUNT_KEY), { state: 'none', offered: false })
  qc.setQueryData(queryKeys.otherChains(FIXTURE_ACCOUNT_KEY), { address: FIXTURE_ADDRESS, accountChainId: 8453, chains: [] })
  qc.setQueryData(queryKeys.stats, fixtureStats)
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

const unsaved: SessionView = { ...fixtureSession, recoverySaved: false, accountSecurity: true }
const saved: SessionView = { ...fixtureSession, recoverySaved: true, accountSecurity: true, passkeyBackup: true }

describe('nav (#473)', () => {
  for (const path of ['/', '/stats'])
    test(`${path}: the mark goes to mamoru.lol; Portfolio, Stats, then Log out at the end`, async () => {
      const { html } = await page(path, saved)
      expect(html).toContain('<a href="https://mamoru.lol" class="brand"')
      expect(html).toContain('data-testid="log-out"')
      const nav = html.slice(html.indexOf('class="top-nav"'), html.indexOf('data-testid="log-out"'))
      expect(nav.indexOf('Portfolio')).toBeLessThan(nav.indexOf('Stats'))
      expect(nav.indexOf('Stats')).toBeGreaterThan(0)
      // otto/mamoru#510: on a phone the tabs are a bar at the bottom again (CSS shows one bar or the other).
      expect(html).toContain('class="tab-bar"')
    })

  test('/stats without a session: no Log out, the sign-in link instead', async () => {
    const { html } = await page('/stats', null)
    expect(html).not.toContain('data-testid="log-out"')
    expect(html).toContain('class="sx-signin"')
  })
})

describe('footer (#473)', () => {
  for (const path of ['/', '/stats'])
    test(`${path}: How Mamoru works · Help · Feedback as links to their pages, then the seal with "Mamoru"`, async () => {
      const { html, text } = await page(path, saved)
      const foot = html.slice(html.indexOf('<footer class="foot">'))
      expect(foot).toContain('<a class="foot-link" href="/how-it-works">How Mamoru works</a>')
      expect(foot).toContain('<a class="foot-link" href="/help">Help</a>')
      expect(foot).toContain('<a class="foot-link" href="/feedback">Feedback</a>')
      expect(foot).toContain('<span class="seal-word">Mamoru</span>')
      expect(text).not.toContain('MAMORU')
      expect(text).not.toContain('Help & feedback')
      for (const gone of ['Terms', 'Privacy', 'Risks', securityBandCopy.open]) expect(foot).not.toContain(gone)
    })

  test('/how-it-works is a page of its own', async () => {
    const { html } = await page('/how-it-works', saved)
    expect(html).toContain('<h1 class="info-title">How Mamoru works</h1>')
    expect(html).toContain('class="how-steps"')
  })
})

describe('the security band (replaced the recovery kit band of #473)', () => {
  test('Portfolio, passkey backup not ticked: the band is the first thing on the page, above the nav, with no "Later"', async () => {
    const { html, text } = await page('/', unsaved)
    expect(html).toContain('data-testid="security-band"')
    expect(text).toContain(`${securityBandCopy.lead} ${securityBandCopy.open}`)
    expect(html.indexOf('data-testid="security-band"')).toBeLessThan(html.indexOf('class="top-nav"'))
    expect(text).not.toContain('Later')
  })

  test('Portfolio, passkey backup ticked: no band', async () => {
    const { html } = await page('/', saved)
    expect(html).not.toContain('data-testid="security-band"')
  })

  // otto/mamoru#510 (Rowan, 3 Dec): Stats keeps the frame of every tab, the band included; the public page has none.
  // otto/mamoru#520 (Ot, 8 Dec): Stats is the same page for everyone, without the band.
  test('/stats never shows the band, signed in or not', async () => {
    expect((await page('/stats', unsaved)).html).not.toContain('data-testid="security-band"')
    expect((await page('/stats', null)).html).not.toContain('data-testid="security-band"')
  })
})
