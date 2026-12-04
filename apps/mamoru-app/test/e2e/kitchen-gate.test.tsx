import { describe, expect, test } from 'bun:test'
import type { SessionView } from '@mamoru/domain'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { ApiContext } from '../../src/web/api/client.ts'
import { queryKeys } from '../../src/web/api/queries.ts'
import { confirmKitchen } from '../../src/web/routes/kitchen.tsx'
import { fixtureClient, fixtureSession } from '../../src/web/fixtures/client.ts'
import { buildRouter } from '../../src/web/router.tsx'
import { render } from './render.ts'

// otto/mamoru#544: /kitchen opens only for a session the /ops flag kitchen_sink covers; otherwise it is an unknown page.
async function at(session: SessionView) {
  const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
  qc.setQueryData(queryKeys.session, session)
  const router = buildRouter(createMemoryHistory({ initialEntries: ['/kitchen'] }))
  await router.load()
  return render(
    <ApiContext.Provider value={fixtureClient}>
      <QueryClientProvider client={qc}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </ApiContext.Provider>,
  )
}

describe('/kitchen behind the kitchen_sink flag', () => {
  test('flag off: an unknown page, no catalogue', async () => {
    const { text } = await at(fixtureSession)
    expect(text).toContain('Page not found')
    expect(text).not.toContain('Component catalogue')
  })
  test('a cached kitchenSink: true grants nothing before the fresh read confirms it', async () => {
    const { text } = await at({ ...fixtureSession, kitchenSink: true })
    expect(text).toContain('Page not found')
    expect(text).not.toContain('Component catalogue')
  })
  const qcWith = (cached: SessionView) => {
    const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
    qc.setQueryData(queryKeys.session, cached)
    return qc
  }
  const cachedOn = { ...fixtureSession, kitchenSink: true }
  test('flag turned off since the cache: the fresh read says no, and the cache is refreshed', async () => {
    const qc = qcWith(cachedOn)
    expect(await confirmKitchen(qc, { session: async () => fixtureSession })).toBe(false)
    expect((qc.getQueryData(queryKeys.session) as SessionView).kitchenSink).toBeUndefined()
  })
  test('the fresh read fails: closed, whatever the cache says', async () => {
    const qc = qcWith(cachedOn)
    expect(await confirmKitchen(qc, { session: async () => Promise.reject(new Error('offline')) })).toBe(false)
  })
  test('the fresh read confirms the flag: open', async () => {
    expect(await confirmKitchen(qcWith(fixtureSession), { session: async () => cachedOn })).toBe(true)
  })
})
