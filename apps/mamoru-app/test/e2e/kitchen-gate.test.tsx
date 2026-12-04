import { describe, expect, test } from 'bun:test'
import type { SessionView } from '@mamoru/domain'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { ApiContext } from '../../src/web/api/client.ts'
import { queryKeys } from '../../src/web/api/queries.ts'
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
  test('flag on: not the unknown page (the catalogue loads lazily)', async () => {
    const { text } = await at({ ...fixtureSession, kitchenSink: true })
    expect(text).not.toContain('Page not found')
  })
})
