import { useNavigate } from '@tanstack/react-router'
import { useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { ApiRequestError, useApi } from '../api/client.ts'
import { cancelAccountReads, dropAccountReads, queryKeys } from '../api/queries.ts'
import { showToast } from '../components/toast.tsx'
import { forgetKept, forgetMark } from './kept.ts'
import { clearLock } from './lock.ts'
import { lostSends } from './lost-answer.ts'
import { pendingApproval } from './strategy-sent.ts'
import { forgetRuns } from './signer-run.ts'

export const logOutCopy = {
  logOut: 'Log out',
  logOutFailed: 'Could not log out. Try again.',
}

/**
 * Ends the session on this device: the server clears the HttpOnly cookie, then every cached read of the account is
 * dropped and the page opens on the sign-in card. On failure nothing changes and a notice says so. Shared by LOG OUT
 * (otto/mamoru#473), the Settings card and the locked screen (otto/mamoru#545); a lock ends with the session.
 */
export function useLogOut({ fromLockedScreen = false }: { fromLockedScreen?: boolean } = {}) {
  const api = useApi()
  const qc = useQueryClient()
  const navigate = useNavigate()
  const toSignIn = () => navigate({ to: '/', search: { signin: true }, replace: true })
  return useMutation({
    mutationFn: () => api.signOut(),
    onSuccess: () => afterSignOut(qc, toSignIn),
    onError: async (e) => {
      // otto/mamoru#545: from the locked screen with no session to end, the sign-out failing changes nothing on the
      // server; the lock and the cache still go, so the device is signed out and not stuck on the locked screen.
      if (fromLockedScreen && noSessionToEnd(e, qc.getQueryData(queryKeys.session))) return afterSignOut(qc, toSignIn)
      showToast({ text: logOutCopy.logOutFailed })
    },
  })
}

/**
 * The sign-out failed but there is no session to end: the API said so (401), or the last session read answered "none".
 * Any other failure (network, 5xx) with a session keeps the lock: the cookie may still open the account.
 */
export function noSessionToEnd(e: unknown, session: unknown): boolean {
  return (e instanceof ApiRequestError && e.status === 401) || session === null
}

/**
 * What follows a sign-out on this device. No session first: Home unmounts and stops polling before its cached reads are
 * removed; a session read in flight is cancelled so it cannot put the old session back. The lock ends with the session.
 */
export async function afterSignOut(qc: QueryClient, toSignIn: () => Promise<unknown>, unlock: () => unknown = () => clearLock()): Promise<void> {
  // A signer change under way stops here too, with what this browser kept of it.
  forgetRuns()
  lostSends.forget()
  pendingApproval.forget()
  await qc.cancelQueries({ queryKey: queryKeys.session })
  qc.setQueryData(queryKeys.session, null)
  // After the session: nothing is kept again without one, by this tab or another.
  forgetMark()
  forgetKept()
  // Every read in flight is cancelled and the account's reads dropped before the unlock and the navigation: a rejection or a slow step
  // there leaves nothing of the account behind (and none ends later and writes back).
  await cancelAccountReads(qc, [queryKeys.session[0]])
  dropAccountReads(qc, [queryKeys.session[0]])
  await unlock()
  await toSignIn()
  // What the navigation itself started.
  dropAccountReads(qc, [queryKeys.session[0]])
}
