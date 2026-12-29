import { describe, expect, test } from 'bun:test'
import type { SessionView } from '@mamoru/domain'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { ApiContext } from '../../src/web/api/client.ts'
import { queryKeys } from '../../src/web/api/queries.ts'
import { securityCopy } from '../../src/web/components/account-security.tsx'
import { fixtureClient, fixtureConfig, fixtureFunding, fixtureSession } from '../../src/web/fixtures/client.ts'
import { FIXTURE_ACCOUNT_KEY, FIXTURE_ADDRESS } from '../../src/web/fixtures/empty-account.ts'
import { dashboardV23 } from '../../src/web/fixtures/money.ts'
import { fixtureStats } from '../../src/web/fixtures/stats.ts'
import { poolsResponse } from '../../src/web/fixtures/pools.ts'
import { buildRouter } from '../../src/web/router.tsx'
import { guardianStatus } from './guardian-status.ts'
import { render } from './render.ts'

// otto/mamoru#473: nav and footer of Portfolio and /stats (v23, stats v4); the four tabs themselves are tabs.test.tsx (#510).

async function page(path: string, session: SessionView | null, level?: 0 | 1 | 2) {
  const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
  qc.setQueryData(queryKeys.config, fixtureConfig)
  qc.setQueryData(queryKeys.session, session)
  qc.setQueryData(queryKeys.pools, poolsResponse)
  // With a security level, an account at work: no signature waits, so nothing comes before the security notice.
  qc.setQueryData(queryKeys.funding(FIXTURE_ACCOUNT_KEY), level === undefined ? fixtureFunding : dashboardV23())
  qc.setQueryData(queryKeys.ops(FIXTURE_ACCOUNT_KEY), { ops: [] })
  qc.setQueryData(queryKeys.ethereumSibling(FIXTURE_ACCOUNT_KEY), { state: 'none', offered: false })
  qc.setQueryData(queryKeys.otherChains(FIXTURE_ACCOUNT_KEY), { address: FIXTURE_ADDRESS, accountChainId: 8453, chains: [] })
  qc.setQueryData(queryKeys.stats, fixtureStats)
  if (level !== undefined) qc.setQueryData(queryKeys.guardianStatus(FIXTURE_ACCOUNT_KEY), guardianStatus(level))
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

const unsaved: SessionView = { ...fixtureSession, address: FIXTURE_ADDRESS, recoverySaved: false, accountSecurity: true }
const saved: SessionView = { ...unsaved, recoverySaved: true, passkeyBackup: true }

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
      for (const gone of ['Terms', 'Privacy', 'Risks', securityCopy.noteKicker]) expect(foot).not.toContain(gone)
    })

  test('/how-it-works is a page of its own', async () => {
    const { html } = await page('/how-it-works', saved)
    expect(html).toContain('<h1 class="info-title">How Mamoru works</h1>')
    expect(html).toContain('class="how-steps"')
  })
})

describe('the security notice (#616: in the band under the nav, like every notice of that place)', () => {
  const note = 'data-testid="security-note"'
  test('Portfolio, with something missing: one band, under the nav, with no "Later"', async () => {
    const { html, text } = await page('/', unsaved, 0)
    expect(html.match(/class="sign-band"/g)?.length).toBe(1)
    expect(html.indexOf(note)).toBeGreaterThan(html.indexOf('class="top-nav"'))
    expect(text).toContain(`${securityCopy.noteKicker} ${securityCopy.noteUrgent} ${securityCopy.review}`)
    expect(text).not.toContain('Later')
  })
  test('with only the passkey backup left, the same band asks for it; ticked, no notice', async () => {
    expect((await page('/', unsaved, 2)).text).toContain(`${securityCopy.noteKicker} ${securityCopy.noteBackup} ${securityCopy.review}`)
    expect((await page('/', saved, 2)).html).not.toContain(note)
  })
  test('the account not read, or without the panel: no notice', async () => {
    expect((await page('/', unsaved)).html).not.toContain(note)
    expect((await page('/', { ...unsaved, accountSecurity: false }, 0)).html).not.toContain(note)
  })

  // otto/mamoru#520 (Ot, 8 Dec): Stats is the same page for everyone: the notice is mounted, hidden.
  test('/stats never shows it, signed in or not', async () => {
    expect((await page('/stats', unsaved, 0)).html).toMatch(/<div class="frame-wrap" inert="" hidden="">[\s\S]*data-testid="security-note"/)
    expect((await page('/stats', null)).html).not.toContain(note)
  })
})
