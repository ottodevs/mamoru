import type { AppConfig } from '@mamoru/domain'
import { useQueryClient } from '@tanstack/react-query'
import { lazy, Suspense, useRef, useState } from 'react'
import { useApi } from '../api/client.ts'
import { queryKeys, useConfig, useSignInChallenge } from '../api/queries.ts'
import { BETA_URL, challengeUsable, knownCredentials, signInCopy, signInProblem, signInWithPasskey, WALKAWAY_URL, type SignInProblem } from '../lib/signin.ts'
import { CARD_LINK, CardFrame } from './onboarding.tsx'
import { useKitCopy, type KitCopyView } from '../lib/kit-copy.ts'
import { promptProblemOf, usePasskeyReporter } from '../lib/passkey-problem.ts'
import { recoveryCopy, savedAttempt, type RecoveryClient } from '../lib/recovery-flow.ts'

// otto/mamoru#497: its own chunk, with the ink: most people never open it.
const RecoverAccount = lazy(() => import('../components/recover-account.tsx').then((m) => ({ default: m.RecoverAccount })))

/** The returning-owner card, as it paints for a given state. */
export function SignInCard({ busy, waiting, problem, remembered, onSignIn, onRemembered, onCreate, betaHint = false, onClose, kitCopy = {}, onRecover, recovering = false }: {
  busy: boolean
  /** The passkey prompt is what it waits for; default `busy`. */
  waiting?: boolean
  problem: SignInProblem | null
  /** This browser knows a credential id: offered after a prompt that found nothing. */
  remembered: boolean
  onSignIn: () => void
  onRemembered: () => void
  onCreate: () => void
  /** otto/mamoru#531: production with signin_env_hint on: one line pointing beta owners to beta.mamoru.lol. */
  betaHint?: boolean
  /** otto/mamoru#520: a visitor's card can go back to the page. */
  onClose?: () => void
  /** otto/mamoru#490: the recovery kit texts (recovery_kit_copy); default the old ones. */
  kitCopy?: KitCopyView
  /** otto/mamoru#497: opens the recovery of an account, where it is offered: in place of the kit's line, which needs the passkey too. */
  onRecover?: (() => void) | undefined
  /** This device started one: the link goes back to it. */
  recovering?: boolean
}) {
  return (
    <CardFrame label="Sign in to Mamoru" testId="signin" onClose={busy ? undefined : onClose}>
      <div className="enter">
        <p className="ob-step">{signInCopy.step}</p>
        <h1 className="ob-title">{signInCopy.title}</h1>
        <p className="ob-body">{signInCopy.body}</p>
        {problem && problem.kind !== 'cancelled' ? (
          <p className="err mt-3" role="alert" data-testid={`signin-${problem.kind}`}>
            {problem.message}
          </p>
        ) : null}
        {problem?.kind === 'refused' ? (
          <p className="mt-2 mb-0 text-[0.88rem] leading-[1.45]" data-testid="signin-funds">
            {kitCopy.signInRefusedFunds ?? signInCopy.refusedFunds}{' '}
            <a className={CARD_LINK} href={WALKAWAY_URL} target="_blank" rel="noreferrer">
              {kitCopy.signInRefusedLink ?? signInCopy.refusedLink}
            </a>
          </p>
        ) : null}
        {problem?.kind === 'cancelled' && remembered ? (
          <p className="mt-2 mb-0">
            <button type="button" className={CARD_LINK} onClick={onRemembered} disabled={busy}>
              {signInCopy.remembered}
            </button>
          </p>
        ) : null}
        <div className="mt-[1.6rem] flex flex-wrap items-center justify-between gap-3">
          <button type="button" className={CARD_LINK} onClick={onCreate} disabled={busy}>
            {signInCopy.create}
          </button>
          <button type="button" className="ob-btn solid ml-auto" onClick={onSignIn} disabled={busy}>
            {(waiting ?? busy) ? signInCopy.waiting : signInCopy.act}
          </button>
        </div>
        <p className="mt-6 mb-0 border-t border-[color-mix(in_srgb,var(--color-ink)_22%,transparent)] pt-4 text-[0.95rem] leading-[1.45]" data-testid="signin-help">
          {onRecover ? (
            <>
              {recovering ? null : `${recoveryCopy.ask} `}
              <button type="button" className={CARD_LINK} onClick={onRecover} disabled={busy} data-testid="signin-recover-open">
                {recovering ? recoveryCopy.resume : recoveryCopy.link}
              </button>
            </>
          ) : (
            <>
              {kitCopy.signInHelpTitle ?? signInCopy.helpTitle}{' '}
              <a className={CARD_LINK} href={WALKAWAY_URL} target="_blank" rel="noreferrer">
                {kitCopy.signInKitLink ?? signInCopy.kitLink}
              </a>
            </>
          )}
        </p>
        {betaHint ? (
          <p className="mt-2 mb-0 text-[0.95rem] leading-[1.45]" data-testid="signin-beta">
            {signInCopy.betaAsk}{' '}
            <a className={CARD_LINK} href={BETA_URL}>
              {signInCopy.betaLink}
            </a>
          </p>
        ) : null}
      </div>
    </CardFrame>
  )
}

/**
 * otto/mamoru#613: on beta, while the flag names accounts one by one, nobody is shown the link: the team opens this address,
 * https://beta.mamoru.lol/#recover, and finds it on the card. It gives nothing by itself: the server answers as for any address.
 */
const openedForRecovery = () => typeof location !== 'undefined' && location.hostname === 'beta.mamoru.lol' && location.hash === '#recover'

/** Signs a returning owner in with the passkey, then hands the session to the app. */
export function SignIn({ onDone, onCreate, onClose }: { onDone: () => void; onCreate: () => void; onClose?: () => void }) {
  const api = useApi()
  const qc = useQueryClient()
  const ready = useSignInChallenge(true)
  const envHint = useConfig().data?.envHint
  const kitCopy = useKitCopy()
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<SignInProblem | null>(null)
  const [known] = useState(() => knownCredentials())
  // otto/mamoru#587: the passkey dialog goes with this card (back, a sign-in from another tab, the card closed).
  const { report } = usePasskeyReporter()

  const runRef = useRef<(only: string[]) => Promise<void>>(async () => undefined)
  const run = async (only: string[]) => {
    setProblem(null)
    setBusy(true)
    try {
      // The challenge is fetched ahead, so the prompt opens inside the tap. A stale one is replaced first.
      const challenge = challengeUsable(ready.data) ? ready.data : await api.signInChallenge()
      const session = await signInWithPasskey(api, challenge, only, () => qc.getQueryData<AppConfig>(queryKeys.config)?.envHint === 'beta')
      qc.setQueryData(queryKeys.session, session)
      // otto/mamoru#473: the sign-in answer is minimal; the full session view says whether the kit is saved.
      void qc.invalidateQueries({ queryKey: queryKeys.session })
      onDone()
    } catch (e) {
      // otto/mamoru#587: a closed or failed passkey prompt opens the dialog; Try again asks the same passkey(s) again.
      // Only an error out of the prompt does; a failed API call keeps its line on the card (never both at once).
      const stopped = promptProblemOf(e)
      if (stopped) {
        report({ problem: stopped, step: 'signin', retry: () => void runRef.current(only) })
        // The remembered-passkey link under a closed prompt stays; no line, the dialog says it.
        setProblem(stopped.kind === 'cancelled' ? { kind: 'cancelled', message: '' } : null)
      } else setProblem(signInProblem(e))
      // A challenge is one attempt: get the next one ready.
      void ready.refetch()
    } finally {
      setBusy(false)
    }
  }

  // The retry runs the latest `run`: the challenge fetched after the stop, not the one this tap was made with.
  runRef.current = run

  // otto/mamoru#497: over the card, which stays under it. An attempt of this device is offered whatever the flag says now.
  const [team] = useState(openedForRecovery)
  const offered = useConfig().data?.recovery === true || team
  const [recover, setRecover] = useState<RecoveryClient | null>(null)
  const [recovering, setRecovering] = useState(() => savedAttempt() !== null)
  const [opening, setOpening] = useState(false)
  const openRecovery = () => {
    if (opening) return
    // Another tab may have finished it: with nothing to look at and nothing offered, the link goes.
    if (!offered && !savedAttempt()) return setRecovering(false)
    setOpening(true)
    setProblem(null)
    // Both chunks before the sheet: it never opens empty.
    void Promise.all([api.recovery(), import('../components/recover-account.tsx')])
      .then(([client]) => setRecover(client), () => setProblem({ kind: 'failed', message: recoveryCopy.noOpen }))
      .finally(() => setOpening(false))
  }
  const closeRecovery = () => {
    setRecover(null)
    setRecovering(savedAttempt() !== null)
  }

  return (
    <>
      <SignInCard busy={busy || opening} waiting={busy} problem={problem} remembered={known.length > 0} onSignIn={() => void run([])} onRemembered={() => void run(known)} onCreate={onCreate} betaHint={envHint === 'prod'} kitCopy={kitCopy} onClose={onClose} onRecover={offered || recovering ? openRecovery : undefined} recovering={recovering} />
      {recover ? (
        <Suspense fallback={null}>
          <RecoverAccount client={recover} offered={offered} onSaved={() => setRecovering(true)} onClose={closeRecovery} onSignIn={() => (closeRecovery(), void run([]))} />
        </Suspense>
      ) : null}
    </>
  )
}
