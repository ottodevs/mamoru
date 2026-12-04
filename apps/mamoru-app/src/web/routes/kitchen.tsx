import { lazy, Suspense } from 'react'
import { useSession } from '../api/queries.ts'
import { NotFound } from './root.tsx'

// otto/mamoru#544: /kitchen, the component catalogue. Behind the /ops flag kitchen_sink (default off, scopable to accounts):
// the session carries `kitchenSink` only for covered accounts. Off, or signed out, it answers as an unknown page and the
// catalogue's code is never fetched (the import below runs only once the flag is seen). The page itself draws fixture data.
const KitchenPage = lazy(() => import('../lab/kitchen.tsx').then((m) => ({ default: m.KitchenPage })))

export function KitchenRoute() {
  const session = useSession()
  if (session.isPending) return null
  if (session.data?.kitchenSink !== true) return <NotFound />
  return (
    <Suspense fallback={null}>
      <KitchenPage />
    </Suspense>
  )
}
