// The app's two sections (spec 013): Portfolio at "/", Stats at "/stats". otto/mamoru#473 (v23 / stats v4): one bar at the
// top on every width: the mark (to the landing), PORTFOLIO and STATS, and LOG OUT at the right end when signed in.
import { Link, useNavigate, useRouterState } from '@tanstack/react-router'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { useApi } from '../api/client.ts'
import { queryKeys, useSession } from '../api/queries.ts'
import { showToast } from './toast.tsx'
import { Brand } from './ui.tsx'
import '../stats.css'

/** otto/mamoru#473: the mark goes to the landing. */
export const LANDING_URL = 'https://mamoru.lol'

export const navCopy = {
  logOut: 'Log out',
  logOutFailed: 'Could not log out. Try again.',
}

const ITEMS = [
  { to: '/' as const, label: 'Portfolio' },
  { to: '/stats' as const, label: 'Stats' },
]

function useSection(): '/' | '/stats' | null {
  const path = useRouterState({ select: (s) => s.location.pathname })
  return path.startsWith('/stats') ? '/stats' : path === '/' ? '/' : null
}

/** PORTFOLIO and STATS as text tabs. */
export function MainTabs() {
  const here = useSection()
  return (
    <nav className="main-tabs" aria-label="Main">
      {ITEMS.map((it) => (
        <Link key={it.to} to={it.to} aria-current={here === it.to ? 'page' : undefined}>
          {it.label}
        </Link>
      ))}
    </nav>
  )
}

/**
 * Ends the session on this device: the server clears the HttpOnly cookie, then every cached read of the account is
 * dropped and the page opens on the sign-in card. On failure nothing changes and a notice says so.
 */
export function LogOut() {
  const api = useApi()
  const qc = useQueryClient()
  const navigate = useNavigate()
  const out = useMutation({
    mutationFn: () => api.signOut(),
    onSuccess: async () => {
      // No session first: Home unmounts and stops polling before its cached reads are removed. A session read in
      // flight is cancelled so it cannot put the old session back.
      await qc.cancelQueries({ queryKey: queryKeys.session })
      qc.setQueryData(queryKeys.session, null)
      await navigate({ to: '/', search: { signin: true }, replace: true })
      qc.removeQueries({ predicate: (q) => q.queryKey[0] !== queryKeys.session[0] })
    },
    onError: () => showToast({ text: navCopy.logOutFailed }),
  })
  return (
    <button type="button" className="log-out" onClick={() => out.mutate()} disabled={out.isPending} aria-busy={out.isPending || undefined} data-testid="log-out">
      <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
        <path d="M6 2.5H3v11h3M10.5 5 13.5 8l-3 3M13.5 8H6" />
      </svg>
      {navCopy.logOut}
    </button>
  )
}

/** The top bar of Portfolio, Stats and the footer pages. `live` sits before LOG OUT (Portfolio's sync pill). */
export function TopNav({ live }: { live?: ReactNode }) {
  const session = useSession()
  return (
    <header className="top-nav">
      <Brand site={LANDING_URL} />
      <MainTabs />
      <div className="top-nav-end">
        {live}
        {session.data?.accountKey ? <LogOut /> : null}
      </div>
    </header>
  )
}
