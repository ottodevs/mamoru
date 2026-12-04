import { describe, expect, test } from 'bun:test'
import type { OpView, SessionView } from '@mamoru/domain'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { ApiContext } from '../../src/web/api/client.ts'
import { queryKeys } from '../../src/web/api/queries.ts'
import { fixtureClient, fixtureConfig, fixtureFunding, fixtureSession } from '../../src/web/fixtures/client.ts'
import { FIXTURE_ACCOUNT_KEY, FIXTURE_ADDRESS } from '../../src/web/fixtures/empty-account.ts'
import { poolsResponse } from '../../src/web/fixtures/pools.ts'
import { buildRouter } from '../../src/web/router.tsx'
import { render } from './render.ts'

// otto/mamoru#202 (withdraw_tiers): a withdrawal the owner signed shows in the notice area while it settles, only with the
// flag; without it Home is what it was.

const TX = `0x${'1'.repeat(64)}` as `0x${string}`
const inFlight: OpView = {
  opId: 'own-3-transfer',
  kind: 'transfer',
  state: 'submitted',
  updatedAt: new Date().toISOString(),
  amountUsdc: '120000000',
  to: `0x${'c'.repeat(40)}`,
  tier: 'all',
  vaultOut: [{ vault: 'vault:gtUSDCp', amountUsdc: '40000000' }],
  unwind: [{ pool: 'pool:WETH/USDC/3000', tokenId: '7', bps: 3500 }],
  swapBack: [{ token: 'WETH', pool: 'pool:WETH/USDC/3000' }],
  txHash: TX,
}

async function home(session: SessionView, ops: OpView[]) {
  const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
  qc.setQueryData(queryKeys.config, fixtureConfig)
  qc.setQueryData(queryKeys.session, session)
  qc.setQueryData(queryKeys.pools, poolsResponse)
  qc.setQueryData(queryKeys.funding(FIXTURE_ACCOUNT_KEY), fixtureFunding, { updatedAt: Date.now() - 5_000 })
  qc.setQueryData(queryKeys.ops(FIXTURE_ACCOUNT_KEY), { ops })
  qc.setQueryData(queryKeys.ethereumSibling(FIXTURE_ACCOUNT_KEY), { state: 'none', offered: false })
  qc.setQueryData(queryKeys.otherChains(FIXTURE_ACCOUNT_KEY), { address: FIXTURE_ADDRESS, accountChainId: 8453, chains: [] })
  qc.setQueryData(queryKeys.bridgeOut(FIXTURE_ACCOUNT_KEY), { route: null, enabled: true })
  const router = buildRouter(createMemoryHistory({ initialEntries: ['/'] }))
  await router.load()
  return render(
    <ApiContext.Provider value={fixtureClient}>
      <QueryClientProvider client={qc}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </ApiContext.Provider>,
  )
}

describe('withdraw progress in the notice area (otto/mamoru#202)', () => {
  test('flag on: the note, its line and its steps, with the transaction', async () => {
    const { html, text } = await home({ ...fixtureSession, withdrawTiers: true }, [inFlight])
    expect(html).toContain('data-testid="withdraw-note"')
    expect(text).toContain('Withdrawing 120.00 USDC to 0xcccc…cccc · 4 steps, one transaction · waiting for the network')
    expect(text).toContain('Unwind 35% of your USDC / WETH position')
    expect(html).toContain(`/tx/${TX}`)
  })

  test('flag off: no note, Home as it was', async () => {
    const { html } = await home(fixtureSession, [inFlight])
    expect(html).not.toContain('data-testid="withdraw-note"')
    expect(html).not.toContain('withdraw-progress')
  })
})
