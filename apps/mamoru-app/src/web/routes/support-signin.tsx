import { useNavigate } from '@tanstack/react-router'
import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import type { SupportSignInChallenge } from '@mamoru/domain'
import { useApi } from '../api/client.ts'
import { queryKeys } from '../api/queries.ts'
import { TopNav } from '../components/nav.tsx'
import { challengeUsable } from '../lib/signin.ts'
import { linkFromHash, signInWithSupportLink, supportCopy, supportProblem, type SupportProblem } from '../lib/support-signin.ts'
import { CardFrame } from './onboarding.tsx'

/** The support link card, as it paints for a given state. */
export function SupportSignInCard({ ready, busy, problem, onSignIn }: { ready: boolean; busy: boolean; problem: SupportProblem | null; onSignIn: () => void }) {
  const dead = problem?.kind === 'invalid'
  return (
    <CardFrame label="Sign in to Mamoru" testId="support-signin">
      <div className="enter">
        <p className="ob-step">{supportCopy.step}</p>
        <h1 className="ob-title">{supportCopy.title}</h1>
        {dead ? null : <p className="ob-body">{supportCopy.body}</p>}
        {dead ? null : (
          <p className="mt-3 mb-0 text-[0.88rem] leading-[1.45]" data-testid="support-signin-pin">
            {supportCopy.pin}
          </p>
        )}
        {problem ? (
          <p className="err mt-3" role="alert" data-testid={`support-signin-${problem.kind}`}>
            {problem.message}
          </p>
        ) : null}
        {dead ? null : (
          <div className="mt-[1.6rem] flex flex-wrap items-center justify-end gap-3">
            <button type="button" className="ob-btn solid ml-auto" onClick={onSignIn} disabled={busy || !ready}>
              {busy ? supportCopy.waiting : ready ? supportCopy.act : supportCopy.loading}
            </button>
          </div>
        )}
      </div>
    </CardFrame>
  )
}

/** /support-signin#<token>: signs the link's account in with its stored credential, then opens Home. */
export function SupportSignInPage() {
  const api = useApi()
  const qc = useQueryClient()
  const navigate = useNavigate()
  // Read once, then taken off the address bar and the history entry: the token stays out of screenshots and back/forward.
  const [link] = useState(() => (typeof location === 'undefined' ? null : linkFromHash(location.hash)))
  const [challenge, setChallenge] = useState<SupportSignInChallenge | null>(null)
  const [busy, setBusy] = useState(false)
  // A missing or malformed token reads like an expired link.
  const [problem, setProblem] = useState<SupportProblem | null>(link ? null : { kind: 'invalid', message: supportCopy.invalid })

  useEffect(() => {
    if (location.hash) history.replaceState(history.state, '', location.pathname)
  }, [])

  const fetchChallenge = async (token: string) => {
    try {
      const c = await api.supportChallenge(token)
      setChallenge(c)
      return c
    } catch (e) {
      setProblem(supportProblem(e))
      return null
    }
  }
  useEffect(() => {
    if (link) void fetchChallenge(link)
  }, [link])

  const run = async () => {
    if (!link) return
    setProblem(null)
    setBusy(true)
    try {
      // The challenge is fetched ahead, so the prompt opens inside the tap. A stale one is replaced first.
      const c = challenge && challengeUsable(challenge) ? challenge : await api.supportChallenge(link)
      const session = await signInWithSupportLink(api, link, c)
      qc.setQueryData(queryKeys.session, session)
      void qc.invalidateQueries({ queryKey: queryKeys.session })
      void navigate({ to: '/', search: {}, replace: true })
    } catch (e) {
      const p = supportProblem(e)
      setProblem(p)
      // A challenge is one attempt: get the next one ready. A link that stopped working answers 404 and says so.
      setChallenge(null)
      if (p.kind !== 'invalid') void fetchChallenge(link)
    } finally {
      setBusy(false)
    }
  }

  return (
    <main className="page">
      <title>Mamoru · Sign in</title>
      <TopNav />
      <SupportSignInCard ready={challenge !== null} busy={busy} problem={problem} onSignIn={() => void run()} />
    </main>
  )
}
