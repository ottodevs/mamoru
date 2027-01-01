import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { RouterProvider } from '@tanstack/react-router'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { ApiContext, earlyStatsView, httpClient, type ApiClient } from './api/client.ts'
import { queryKeys } from './api/queries.ts'
import { tabOf } from './components/tabs.tsx'
import { openKept } from './lib/kept.ts'
import { applyPreferences } from './lib/preferences.ts'
import { buildRouter } from './router.tsx'
import './styles.css'
import './press.css'
import './sheet.css'

// Statically false in `vite build` (the config refuses VITE_FIXTURES there), so the fixture chunk is never emitted.
const fixtures = import.meta.env.VITE_FIXTURES === '1'
const api: ApiClient = fixtures ? (await import('./fixtures/client.ts')).fixtureClient : httpClient

// otto/mamoru#545: this device's language and theme on <html> before the first paint.
applyPreferences()

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: false } } })
const router = buildRouter()
// otto/mamoru#595: on /stats the figures index.html asked for may be here already: the first paint shows them.
const early = fixtures ? undefined : earlyStatsView()
if (early) queryClient.setQueryData(queryKeys.stats, early)

// otto/mamoru#682: a returning owner's page is painted from what this browser kept, while its own reads are on their way. Only the
// account's own tabs: no other page is made for it.
if (tabOf(location.pathname)) openKept(queryClient)

const root = document.getElementById('root')
if (!root) throw new Error('#root is missing from index.html')

// otto/mamoru#634: beta only until it has been tried on an iPhone, where it changes what a finger touches on every button.
if (import.meta.env.VITE_BETA === '1' || fixtures) {
  import('./lib/haptics.ts')
    .then((m) => m.startHaptics())
    // Not fetched, or it could not start: the page works the same, and nothing is felt.
    .catch(() => undefined)
}

createRoot(root).render(
  <StrictMode>
    <ApiContext.Provider value={api}>
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </ApiContext.Provider>
  </StrictMode>,
)
