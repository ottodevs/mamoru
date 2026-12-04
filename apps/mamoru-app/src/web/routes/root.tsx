import { Link, Outlet } from '@tanstack/react-router'
import { useEffect, useRef, useState } from 'react'
import { useApi } from '../api/client.ts'
import { useSession } from '../api/queries.ts'
import { guardView, opsViewCopy } from '../lib/ops-view.ts'
import { Toast } from '../components/toast.tsx'
import { Brand } from '../components/ui.tsx'

export function RootLayout() {
  return (
    <div className="flex min-h-dvh flex-col pt-[env(safe-area-inset-top)]">
      {import.meta.env.VITE_FIXTURES === '1' ? (
        <p className="m-0 bg-ink px-4 py-1 text-center font-mono text-[0.68rem] tracking-[0.05em] text-rice">Fixture data. Not from Mamoru's API.</p>
      ) : null}
      {import.meta.env.VITE_BETA === '1' ? (
        <p className="m-0 bg-alert px-4 py-1 text-center font-mono text-[0.68rem] tracking-[0.05em] text-rice">
          BETA · real funds · separate sign-in from app.mamoru.lol
        </p>
      ) : null}
      <OpsViewBanner />
      <Toast />
      <Outlet />
    </div>
  )
}

/**
 * otto/mamoru#485: an /ops operator's read-only view of an account. Says so at the top of every screen, disables every
 * control that could act while it is open, and ends the view on request. Nothing at all for the owner's own session.
 */
function OpsViewBanner() {
  const session = useSession()
  const api = useApi()
  const [ending, setEnding] = useState(false)
  const readOnly = session.data?.readOnly === true
  useEffect(() => (readOnly && typeof document !== 'undefined' ? guardView(document) : undefined), [readOnly])
  // A view that ends by itself (expired, ended in another tab) reloads: nothing of the owner's stays on screen, cached or live.
  const was = useRef(false)
  useEffect(() => {
    if (readOnly) was.current = true
    else if (was.current && session.isFetched) location.replace('/')
  }, [readOnly, session.isFetched])
  if (!readOnly) return null
  const end = () => {
    setEnding(true)
    void api
      .endOpsView()
      .catch(() => undefined)
      .finally(() => location.replace('/'))
  }
  return (
    <p className="m-0 flex flex-wrap items-center justify-center gap-x-3 bg-ink px-4 py-1 text-center font-mono text-[0.68rem] tracking-[0.05em] text-rice" role="status" data-testid="ops-view-banner">
      <span>{opsViewCopy.banner}</span>
      <button type="button" className="underline" data-ops-view-end="" onClick={end} disabled={ending}>
        {opsViewCopy.end}
      </button>
    </p>
  )
}

export function NotFound() {
  return (
    <main className="page">
      <title>Mamoru · Not found</title>
      <header className="mb-7">
        <Brand />
      </header>
      <h1 className="m-0 text-[2rem] font-normal">Page not found</h1>
      <p className="mt-4">
        <Link to="/" className="act inline-block no-underline">
          Go home
        </Link>
      </p>
    </main>
  )
}
