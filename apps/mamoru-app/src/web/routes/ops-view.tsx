import { useEffect, useRef, useState } from 'react'
import { ApiRequestError, useApi } from '../api/client.ts'
import { TopNav } from '../components/nav.tsx'
import { linkFromHash } from '../lib/support-signin.ts'
import { opsViewCopy } from '../lib/ops-view.ts'

/** /ops-view#<token> (otto/mamoru#485): spends the /ops link, then opens the account's Home read-only. */
export function OpsViewPage() {
  const api = useApi()
  // Read once, then taken off the address bar and the history entry.
  const [link] = useState(() => (typeof location === 'undefined' ? null : linkFromHash(location.hash)))
  const [problem, setProblem] = useState<string | null>(link ? null : opsViewCopy.invalid)
  // The link works once: sent once, also when an effect runs twice.
  const sent = useRef(false)

  useEffect(() => {
    if (location.hash) history.replaceState(history.state, '', location.pathname)
    if (!link || sent.current) return
    sent.current = true
    api
      .opsView(link)
      // A full load: every read starts again under the view, nothing cached from another session survives.
      .then(() => location.replace('/'))
      .catch((e: unknown) => setProblem(e instanceof ApiRequestError && e.status === 404 ? opsViewCopy.invalid : opsViewCopy.failed))
  }, [link, api])

  return (
    <main className="page">
      <title>Mamoru · Read-only view</title>
      <TopNav />
      {problem ? (
        <p className="err" role="alert" data-testid="ops-view-problem">
          {problem}
        </p>
      ) : (
        <p data-testid="ops-view-opening">{opsViewCopy.opening}</p>
      )}
    </main>
  )
}
