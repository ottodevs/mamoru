// The app's sections (spec 013, otto/mamoru#510): Portfolio at "/", Positions, History and Stats, one URL each. Desktop:
// one bar at the top, the mark (to the landing), the tabs, and LOG OUT at the right end when signed in. Phone: the top bar
// keeps the mark and LOG OUT; the tabs are a fixed bar at the bottom (components/tabs.tsx).
import { useNavigate } from '@tanstack/react-router'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { useApi } from '../api/client.ts'
import { queryKeys, useConfig, useSession } from '../api/queries.ts'
import { shortAddress } from '../lib/passkey.ts'
import { showToast } from './toast.tsx'
import { BottomBar, MainTabs, tabsFor, type TabDots } from './tabs.tsx'
import { Brand } from './ui.tsx'
import '../stats.css'

/** otto/mamoru#473: the mark goes to the landing. */
export const LANDING_URL = 'https://mamoru.lol'

export const navCopy = {
  logOut: 'Log out',
  logOutFailed: 'Could not log out. Try again.',
  // otto/mamoru#531, behind the /ops flag signin_env_hint.
  env: { prod: 'Production', beta: 'Beta' },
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

/** The top bar of every tab and the footer pages. `live` sits before LOG OUT (the sync pill); `dots` mark POSITIONS and HISTORY. */
export function TopNav({ live, dots }: { live?: ReactNode; dots?: TabDots }) {
  const session = useSession()
  const tabs = tabsFor(!!session.data?.accountKey)
  // otto/mamoru#531: with signin_env_hint on for this host, the signed-in account and its environment, before LOG OUT.
  const envHint = useConfig().data?.envHint
  const address = session.data?.accountKey ? session.data.address : undefined
  return (
    <>
      <header className="top-nav">
        <Brand site={LANDING_URL} />
        <MainTabs tabs={tabs} dots={dots} />
        <div className="top-nav-end">
          {live}
          {envHint && address ? (
            <span className="nav-account" data-testid="nav-account" data-env={envHint}>
              <span>{shortAddress(address)}</span>
              <span className="nav-sep"> · </span>
              <span className="nav-env">{navCopy.env[envHint]}</span>
            </span>
          ) : null}
          {session.data?.accountKey ? <LogOut /> : null}
        </div>
      </header>
      <BottomBar tabs={tabs} dots={dots} />
    </>
  )
}
