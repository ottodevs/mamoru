import { useQueryClient, type QueryClient } from '@tanstack/react-query'
import { lazy, Suspense, useEffect, useState } from 'react'
import { useApi, type ApiClient } from '../api/client.ts'
import { queryKeys } from '../api/queries.ts'
import { NotFound } from './root.tsx'

// otto/mamoru#544: /kitchen, the component catalogue. Behind the /ops flag kitchen_sink (default off, scopable to accounts):
// the session carries `kitchenSink` only for covered accounts. The flag is read fresh on every entry to the route: a session
// cached before the flag was turned off grants nothing. Until the fresh read confirms it, and if it fails, the route answers
// as an unknown page and the catalogue's code is never fetched (the import below runs only after the confirmation).
const KitchenPage = lazy(() => import('../lab/kitchen.tsx').then((m) => ({ default: m.KitchenPage })))

/** One uncached session read (it also refreshes the cache); true only when it says the flag covers this account. */
export async function confirmKitchen(qc: QueryClient, api: Pick<ApiClient, 'session'>): Promise<boolean> {
  try {
    const s = await qc.fetchQuery({ queryKey: queryKeys.session, queryFn: () => api.session(), staleTime: 0 })
    return s?.kitchenSink === true
  } catch {
    return false
  }
}

export function KitchenRoute() {
  const qc = useQueryClient()
  const api = useApi()
  const [ok, setOk] = useState(false)
  useEffect(() => {
    let live = true
    setOk(false)
    void confirmKitchen(qc, api).then((v) => live && setOk(v))
    return () => {
      live = false
    }
  }, [qc, api])
  if (!ok) return <NotFound />
  return (
    <Suspense fallback={null}>
      <KitchenPage />
    </Suspense>
  )
}
