import { describe, expect, test } from 'bun:test'
import type { FundingView, RecoveryRequestView, SessionView } from '@mamoru/domain'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import type { ReactElement } from 'react'
import { ApiContext } from '../../src/web/api/client.ts'
import { queryKeys } from '../../src/web/api/queries.ts'
import { RecoveryNotice, recoveryNoticeCopy } from '../../src/web/components/recovery-notice.tsx'
import { fixtureClient, fixtureConfig, fixtureSession } from '../../src/web/fixtures/client.ts'
import { FIXTURE_ACCOUNT_KEY, FIXTURE_ADDRESS } from '../../src/web/fixtures/empty-account.ts'
import { dashboardV23, v23Ops } from '../../src/web/fixtures/money.ts'
import { poolsResponse } from '../../src/web/fixtures/pools.ts'
import { fixtureStats } from '../../src/web/fixtures/stats.ts'
import { buildRouter } from '../../src/web/router.tsx'
import { render } from './render.ts'

// otto/mamoru#512, behind the /ops flag recovery_alert_banner: Home's note for a recovery request pending on the owner's Safe,
// with the passkey's cancel when it is on the Base Safe.

const base: RecoveryRequestView = { chainId: 8453, chain: 'Base', safe: FIXTURE_ADDRESS.toLowerCase(), startedAt: '2026-12-05T10:00:00.000Z', executeAfter: '2026-12-12T10:00:00.000Z', ours: false }
const monad: RecoveryRequestView = { ...base, chainId: 143, chain: 'Monad', safe: '0x4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e' }

function providers(el: ReactElement, qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })) {
  return render(
    <ApiContext.Provider value={fixtureClient}>
      <QueryClientProvider client={qc}>{el}</QueryClientProvider>
    </ApiContext.Provider>,
  )
}

describe('the recovery note', () => {
  test('says when it started and when it completes, and offers the cancel on the Base Safe', () => {
    const { html, text } = providers(<RecoveryNotice request={base} accountKey={FIXTURE_ACCOUNT_KEY} cancelOn={FIXTURE_ADDRESS} />)
    expect(text).toContain(recoveryNoticeCopy.started(base.startedAt, base.executeAfter))
    expect(recoveryNoticeCopy.started(base.startedAt, base.executeAfter)).toMatch(/^A recovery was started for this account on .+; it completes on .+\. If it was not you, cancel it\.$/)
    expect(html).toContain('data-testid="recovery-cancel"')
    expect(text).toContain(recoveryNoticeCopy.cancel)
  })
  test('no cancel for a request on another network (the app has none there), nor in an /ops view', () => {
    expect(providers(<RecoveryNotice request={monad} accountKey={FIXTURE_ACCOUNT_KEY} cancelOn={FIXTURE_ADDRESS} />).html).not.toContain('data-testid="recovery-cancel"')
    expect(providers(<RecoveryNotice request={base} accountKey={FIXTURE_ACCOUNT_KEY} cancelOn={null} />).html).not.toContain('data-testid="recovery-cancel"')
  })
  test('no cancel for a request on another Safe than the session\'s', () => {
    const other = { ...base, safe: '0x1111111111111111111111111111111111111111' }
    expect(providers(<RecoveryNotice request={other} accountKey={FIXTURE_ACCOUNT_KEY} cancelOn={FIXTURE_ADDRESS} />).html).not.toContain('data-testid="recovery-cancel"')
  })
})

describe('on Home, behind recovery_alert_banner', () => {
  const still = (): FundingView => {
    const f = dashboardV23()
    return { ...f, money: { ...f.money!, inFlight: [] } }
  }
  async function home(session: SessionView) {
    const router = buildRouter(createMemoryHistory({ initialEntries: ['/'] }))
    await router.load()
    const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
    qc.setQueryData(queryKeys.config, fixtureConfig)
    qc.setQueryData(queryKeys.session, session)
    qc.setQueryData(queryKeys.pools, poolsResponse)
    qc.setQueryData(queryKeys.funding(FIXTURE_ACCOUNT_KEY), still())
    qc.setQueryData(queryKeys.ops(FIXTURE_ACCOUNT_KEY), { ops: v23Ops() })
    qc.setQueryData(queryKeys.ethereumSibling(FIXTURE_ACCOUNT_KEY), { state: 'none', offered: false })
    qc.setQueryData(queryKeys.otherChains(FIXTURE_ACCOUNT_KEY), { address: FIXTURE_ADDRESS, accountChainId: 8453, chains: [] })
    qc.setQueryData(queryKeys.stats, fixtureStats)
    // The same requests either way: only the flag decides whether they show.
    qc.setQueryData(queryKeys.recoveryRequests(FIXTURE_ACCOUNT_KEY), { requests: [base, monad] })
    qc.setQueryData(queryKeys.recoveryRequests(''), { requests: [base, monad] })
    return providers(<RouterProvider router={router} />, qc)
  }
  const session: SessionView = { ...fixtureSession, recoverySaved: true, address: FIXTURE_ADDRESS }

  test('on: one note per request, first in the frame; the Base one has its cancel', async () => {
    const { html } = await home({ ...session, recoveryAlertBanner: true })
    expect(html.match(/data-testid="recovery-frame-note"/g)?.length).toBe(2)
    const frame = html.slice(html.indexOf('data-testid="frame-notes"') + 1)
    expect(/data-testid="([^"]+)"/.exec(frame)?.[1]).toBe('recovery-frame-note')
    expect(html.match(/data-testid="recovery-cancel"/g)?.length).toBe(1)
  })
  test('off: no note, whatever was read', async () => {
    const { html } = await home(session)
    expect(html).not.toContain('recovery-frame-note')
  })
  test('an /ops view: the note shows, with no cancel', async () => {
    const { html } = await home({ ...session, recoveryAlertBanner: true, readOnly: true })
    expect(html.match(/data-testid="recovery-frame-note"/g)?.length).toBe(2)
    expect(html).not.toContain('data-testid="recovery-cancel"')
  })
})
