import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import type { SessionView } from '@mamoru/domain'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { ApiContext } from '../../src/web/api/client.ts'
import { queryKeys } from '../../src/web/api/queries.ts'
import { confirmKitchen, kitchenOpen } from '../../src/web/routes/kitchen.tsx'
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

const BETA_BEFORE = process.env.VITE_BETA
beforeAll(() => void (process.env.VITE_BETA = '1')) // the beta build; the production build has no such route (test below)
afterAll(() => (BETA_BEFORE === undefined ? delete process.env.VITE_BETA : (process.env.VITE_BETA = BETA_BEFORE)))

describe('/kitchen behind the kitchen_sink flag', () => {
  test('production build (no VITE_BETA): no /kitchen route at all, even for a session that carries the flag', async () => {
    delete process.env.VITE_BETA
    try {
      const { text } = await at({ ...fixtureSession, kitchenSink: true })
      expect(text).toContain('Page not found')
      expect(text).not.toContain('Component catalogue')
    } finally {
      process.env.VITE_BETA = '1'
    }
  })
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
  test('an in-flight session request from before is not reused: the read is a new request', async () => {
    const qc = qcWith(cachedOn)
    qc.invalidateQueries({ queryKey: queryKeys.session })
    let calls = 0
    const old = qc.fetchQuery({ queryKey: queryKeys.session, queryFn: () => new Promise<SessionView>((r) => setTimeout(() => r(cachedOn), 30)), staleTime: 0 })
    const ok = await confirmKitchen(qc, { session: async () => (calls++, fixtureSession) })
    await old.catch(() => undefined)
    expect(calls).toBe(1)
    expect(ok).toBe(false)
  })
  test('open only while the confirmation and the observed session both carry the flag', () => {
    expect(kitchenOpen(true, cachedOn)).toBe(true)
    expect(kitchenOpen(true, fixtureSession)).toBe(false) // a later session result without the flag unmounts it
    expect(kitchenOpen(true, undefined)).toBe(false)
    expect(kitchenOpen(false, cachedOn)).toBe(false)
  })
})
