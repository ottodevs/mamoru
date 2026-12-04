import type { SessionView } from '@mamoru/domain'
import { useQueryClient, type QueryClient } from '@tanstack/react-query'
import { lazy, Suspense, useEffect, useState } from 'react'
import { useApi, type ApiClient } from '../api/client.ts'
import { queryKeys, useSession } from '../api/queries.ts'
import { NotFound } from './root.tsx'

// otto/mamoru#544: /kitchen, the component catalogue. Behind the /ops flag kitchen_sink (default off, scopable to accounts):
// the session carries `kitchenSink` only for covered accounts. The flag is read fresh on every entry to the route: a session
// cached before the flag was turned off grants nothing. Until the fresh read confirms it, and if it fails, the route answers
// as an unknown page and the catalogue's code is never fetched (the import below runs only after the confirmation).
const KitchenPage = lazy(() => import('../lab/kitchen.tsx').then((m) => ({ default: m.KitchenPage })))

/**
 * One session read started now, never an in-flight one reused (a response that left before the flag went off could
 * confirm it): the request is the API's own, and its answer replaces the cached session whatever it says.
 */
export async function confirmKitchen(qc: QueryClient, api: Pick<ApiClient, 'session'>): Promise<boolean> {
  try {
    const s = await api.session()
    qc.setQueryData(queryKeys.session, s)
    return s?.kitchenSink === true
  } catch {
    return false
  }
}

/** Open only while the entry's fresh read confirmed the flag AND the shared session, observed all along, still carries it. */
export const kitchenOpen = (confirmed: boolean, session: Pick<SessionView, 'kitchenSink'> | null | undefined): boolean => confirmed && session?.kitchenSink === true

export function KitchenRoute() {
  const qc = useQueryClient()
  const api = useApi()
  const session = useSession()
  const [confirmed, setConfirmed] = useState(false)
  useEffect(() => {
    let live = true
    setConfirmed(false)
    void confirmKitchen(qc, api).then((v) => live && setConfirmed(v))
    return () => {
      live = false
    }
  }, [qc, api])
  // Any session result without the flag (a refetch, a later read) unmounts the catalogue at once.
  if (!kitchenOpen(confirmed, session.data)) return <NotFound />
  return (
    <Suspense fallback={null}>
      <KitchenPage />
    </Suspense>
  )
}
