import { useNavigate } from '@tanstack/react-router'
import { useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { useApi } from '../api/client.ts'
import { queryKeys } from '../api/queries.ts'
import { showToast } from '../components/toast.tsx'
import { clearLock } from './lock.ts'

export const logOutCopy = {
  logOut: 'Log out',
  logOutFailed: 'Could not log out. Try again.',
}

/**
 * Ends the session on this device: the server clears the HttpOnly cookie, then every cached read of the account is
 * dropped and the page opens on the sign-in card. On failure nothing changes and a notice says so. Shared by LOG OUT
 * (otto/mamoru#473), the Settings card and the locked screen (otto/mamoru#545); a lock ends with the session.
 */
export function useLogOut() {
  const api = useApi()
  const qc = useQueryClient()
  const navigate = useNavigate()
  return useMutation({
    mutationFn: () => api.signOut(),
    onSuccess: () => afterSignOut(qc, () => navigate({ to: '/', search: { signin: true }, replace: true })),
    onError: () => showToast({ text: logOutCopy.logOutFailed }),
  })
}

/**
 * What follows a sign-out on this device. No session first: Home unmounts and stops polling before its cached reads are
 * removed; a session read in flight is cancelled so it cannot put the old session back. The lock ends with the session.
 */
export async function afterSignOut(qc: QueryClient, toSignIn: () => Promise<unknown>, unlock: () => unknown = () => clearLock()): Promise<void> {
  await qc.cancelQueries({ queryKey: queryKeys.session })
  qc.setQueryData(queryKeys.session, null)
  await unlock()
  await toSignIn()
  qc.removeQueries({ predicate: (q) => q.queryKey[0] !== queryKeys.session[0] })
}
