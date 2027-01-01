import { Link, Outlet } from '@tanstack/react-router'
import { Component, Suspense, useEffect, useRef, useState, type ReactNode } from 'react'
import type { SessionView } from '@mamoru/domain'
import { useApi } from '../api/client.ts'
import { cancelAccountReads, dropAccountReads, queryKeys, useSession } from '../api/queries.ts'
import { useQueryClient, type QueryClient } from '@tanstack/react-query'
import { lazyPreload } from '../lib/lazy.tsx'
import { forgetKept, onKeptGone, onKeptOver, openWithout, sessionAgain } from '../lib/kept.ts'
import { lockGate, onForeignLockChange, useLock, type ForeignLockChange } from '../lib/lock.ts'
import { guardView, opsViewCopy } from '../lib/ops-view.ts'
import { PasskeyProblemHost } from '../components/passkey-problem.tsx'
import { Toast } from '../components/toast.tsx'
import { Brand } from '../components/ui.tsx'

// otto/mamoru#595: the locked screen (passkey sign-in) is its own chunk; most visits never show it.
const LockScreen = lazyPreload(() => import('../components/settings-menu.tsx').then((m) => m.LockScreen))

export function RootLayout() {
  const qc = useQueryClient()
  return (
    <div className="flex min-h-dvh flex-col pt-[env(safe-area-inset-top)]">
      {import.meta.env.VITE_FIXTURES === '1' ? (
        <p className="m-0 bg-ink px-4 py-1 text-center font-mono text-[0.68rem] tracking-[0.05em] text-rice">Fixture data. Not from Mamoru's API.</p>
      ) : null}
      {import.meta.env.VITE_BETA === '1' ? (
        <p className="beta-mark" data-testid="beta-mark">
          <span aria-hidden="true">Beta</span>
          <span className="sr-only">Beta. Real funds, and its own sign-in, apart from app.mamoru.lol.</span>
        </p>
      ) : null}
      <OpsViewBanner />
      <Toast />
      <WithoutKept qc={qc}>
        <LockGate />
      </WithoutKept>
      {/* Last: a sibling before the page would shift its ids (useId follows the tree path). */}
      <PasskeyProblemHost />
    </div>
  )
}

/**
 * otto/mamoru#682: a page that breaks on what the browser kept opens again without it, in the same visit. What breaks with nothing kept
 * on it goes on to the router, as ever.
 */
class WithoutKept extends Component<{ qc: QueryClient; children: ReactNode }, { broke: { error: unknown; again: boolean } | null }> {
  override state: { broke: { error: unknown; again: boolean } | null } = { broke: null }
  static getDerivedStateFromError = (error: unknown) => ({ broke: { error, again: false } })
  override componentDidCatch(error: unknown) {
    this.setState({ broke: openWithout(this.props.qc) ? null : { error, again: true } })
  }
  override render() {
    if (this.state.broke?.again) throw this.state.broke.error
    return this.state.broke ? null : this.props.children
  }
}

/**
 * otto/mamoru#545: while this device holds a lock and is signed in at all, the locked screen replaces every route, so
 * nothing of any account mounts or reads. Fail-closed (lib/lock.ts lockGate): session not read yet paints nothing; a failed
 * read, another account or the locked one paint the locked screen. Honoured whatever the settings_menu flag says. A lock
 * changed in another tab drops this tab's cached reads first (foreignLockChange).
 */
function LockGate() {
  const session = useSession(true, sessionAgain)
  const lock = useLock()
  const qc = useQueryClient()
  // A lock dropped in another tab: nothing paints from the storage event until this tab's reads are reset and the session
  // read again (the flag is set in the same event the lock store hears, so they render together).
  const [resync, setResync] = useState(false)
  useEffect(
    () =>
      onForeignLockChange((c) => {
        if (c === 'unlocked') setResync(true)
        void afterForeignLockChange(qc, c).finally(() => setResync(false))
      }),
    [qc],
  )
  // otto/mamoru#682: signed out in another tab, or another account there: this one drops its reads and reads its session again. So does a
  // page whose kept session or balance is over and was not read since. Nothing is held back for it: that read may take minutes to end on
  // a connection that does not answer, and the page is meanwhile the one of any opening with no session read.
  useEffect(() => {
    const again = () => void afterForeignLockChange(qc, 'unlocked')
    const stops = [onKeptGone(() => qc.getQueryData<SessionView | null>(queryKeys.session)?.accountKey, again), onKeptOver(qc, again)]
    return () => stops.forEach((stop) => stop())
  }, [qc])
  // A session read in error keeps the gate closed even with an earlier answer cached.
  const gate = lockGate(lock, session.isPending ? undefined : session.isError ? 'error' : (session.data ?? null))
  if (resync || gate === 'pending') return null
  if (gate === 'locked' && lock)
    return (
      <Suspense fallback={null}>
        <LockScreen lock={lock} />
      </Suspense>
    )
  return <Outlet />
}

/**
 * A lock set in another tab: drop this tab's account reads (the session stays). A lock dropped in another tab (an unlock,
 * or a log out there): drop every read, the session too, and read it again, so this tab shows what the server says
 * (signed out = the sign-in card) and never a cached account.
 */
export async function afterForeignLockChange(qc: QueryClient, change: ForeignLockChange): Promise<void> {
  if (change === 'locked') {
    forgetKept()
    // Every read in flight is cancelled first, then the account's reads go: a rejection or a slow step later leaves nothing behind.
    await cancelAccountReads(qc, [queryKeys.session[0], queryKeys.config[0]])
    dropAccountReads(qc, [queryKeys.session[0], queryKeys.config[0]])
    return
  }
  // The reads that are dropped are cancelled; the session and config reads, which are kept, finish (the first config read must not be left cancelled).
  await cancelAccountReads(qc, [queryKeys.session[0], queryKeys.config[0]])
  dropAccountReads(qc, [queryKeys.session[0], queryKeys.config[0]])
  // Reset, not remove: the mounted session reader goes back to "not read yet" (nothing paints) and reads again.
  await qc.resetQueries({ queryKey: queryKeys.session })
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
