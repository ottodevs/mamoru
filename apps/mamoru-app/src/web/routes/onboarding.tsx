import type { AppConfig, OwnerResponse } from '@mamoru/domain'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { ApiRequestError, useApi } from '../api/client.ts'
import { downloadJson, kitFilename } from '../lib/download.ts'
import { useKitCopy } from '../lib/kit-copy.ts'
import { queryKeys, useConfig, usePossessionChallenge, useRegistrationChallenge } from '../api/queries.ts'
import { errorText, useOwnerAction } from '../lib/owner-flow.ts'
import { createOwnerPasskey, labelPasskey, proveOwnerPasskey } from '../lib/passkey.ts'
import { inPrompt, rememberCredential } from '../lib/passkey-sign.ts'
import { promptProblemOf, usePasskeyReporter } from '../lib/passkey-problem.ts'
import { passkeyProblemCopy } from '../components/passkey-problem.tsx'
import { useScrollLock } from '../lib/scroll-lock.ts'
import { SignupsClosed, signupsClosedCopy } from '../components/signups-closed.tsx'
import { PasskeyMark } from '../components/ui.tsx'
import { isPending } from '../lib/second-method.ts'
import { SecondWayIn } from './second-way-in.tsx'
import { activateLine, signatureCopy } from '../lib/signature.ts'
import { challengeUsable, signInCopy } from '../lib/signin.ts'

/** otto/mamoru#520: the way back from a visitor's card to the page. */
export const cardCloseCopy = 'Not now'

// A text link on the card: the card is darker than the page, so stone on wash would not read.
export const CARD_LINK = 'text-[0.88rem] text-[color-mix(in_srgb,var(--color-ink)_68%,transparent)] underline decoration-[color-mix(in_srgb,var(--color-ink)_35%,transparent)] underline-offset-4 hover:text-ink'

/** The dimmed backdrop and the card every first-screen step sits in. `onClose` (otto/mamoru#520, a visitor's card): a way back to the page. */
export function CardFrame({ label, testId, children, onClose }: { label: string; testId: string; children: ReactNode; onClose?: () => void }) {
  useScrollLock(true)
  return (
    <div className="fixed inset-0 z-(--z-dialog) grid place-items-center overflow-y-auto overscroll-contain bg-[color-mix(in_srgb,var(--color-ink)_42%,transparent)] p-4" role="dialog" aria-modal="true" aria-label={label}>
      <div className="w-[min(48rem,100%)] min-[761px]:w-[min(60vw,48rem)]">
        <section className="ob-card rise" aria-live="polite" data-testid={testId}>
          {onClose ? (
            <p className="mt-0 mb-3 text-right">
              <button type="button" className={CARD_LINK} onClick={onClose} data-testid="card-close">
                {cardCloseCopy}
              </button>
            </p>
          ) : null}
          {children}
        </section>
      </div>
    </div>
  )
}

/** otto/mamoru#667: the server gave no registration challenge because sign-ups are closed. */
export const signupsRefused = (e: unknown) => e instanceof ApiRequestError && e.code === 'ONB_SIGNUPS_CLOSED'

export type CreatePhase = 'idle' | 'creating' | 'authorizing' | 'retry'

/**
 * otto/mamoru#294 (Rowan, v4): the only account-creation screen. One button runs both ceremonies, the passkey and then
 * the authorization, with the progress said in place. The signed lines stay behind "What you sign" (#41).
 */
export function CreateAccount({ phase, error, summary, onStart, onSignIn, kit = null, kitNote = '' }: { phase: CreatePhase; error: string | null; summary: string[] | null; onStart: () => void; onSignIn: () => void; kit?: { saved: boolean; pending: boolean; onSave: () => void } | null; /** otto/mamoru#490 (recovery_kit_copy): what the kit is and is not, under its link. */ kitNote?: string }) {
  const copy = signatureCopy.create
  const busy = phase === 'creating' || phase === 'authorizing'
  const label = phase === 'creating' ? copy.creating : phase === 'authorizing' ? copy.authorizing : phase === 'retry' ? copy.retry : copy.action
  return (
    <div className="enter">
      <p className="ob-step uppercase">{copy.eyebrow}</p>
      <PasskeyMark />
      <h1 className="ob-title">{copy.title}</h1>
      <p className="ob-body">{copy.body}</p>
      <ul className="mt-4 mb-0 grid list-none gap-[0.55rem] p-0">
        {copy.points.map((t) => (
          <li key={t} className="grid grid-cols-[1.6rem_1fr] leading-snug">
            <span className="text-emerald" aria-hidden="true">
              ✓
            </span>
            <span>{t}</span>
          </li>
        ))}
      </ul>
      <p className="mt-4 mb-0 text-[0.95rem] leading-snug text-[color-mix(in_srgb,var(--color-ink)_60%,transparent)]">{copy.note}</p>
      <details className="mt-3" data-testid="sign-details">
        <summary className={`${CARD_LINK} cursor-pointer`}>{copy.details}</summary>
        <div className="mt-2 grid gap-2 text-[0.88rem] leading-[1.45] [overflow-wrap:anywhere]">
          <p className="m-0">{copy.signs}</p>
          <p className="m-0">
            {summary ? activateLine(summary) : `${signatureCopy.activate.body} ${signatureCopy.activate.setup}`} <strong>{signatureCopy.activate.never}</strong>
          </p>
          {summary ? (
            <ul className="m-0 grid list-disc gap-1 pl-5">
              {summary.map((l) => (
                <li key={l}>{l}</li>
              ))}
            </ul>
          ) : null}
        </div>
      </details>
      <div role="status" aria-live="polite">
        {phase === 'retry' || phase === 'authorizing' ? <p className="mt-3 mb-0 text-[0.95rem] text-emerald">✓ {copy.created}</p> : null}
        {error ? <p className="err mt-3">{error}</p> : null}
      </div>
      {kit ? (
        <button type="button" className={`${CARD_LINK} mt-3 block`} onClick={kit.onSave} disabled={kit.pending}>
          {kit.saved ? 'Recovery kit saved' : 'Save recovery kit'}
        </button>
      ) : null}
      {kit && kitNote ? (
        <p className="mt-2 mb-0 text-[0.88rem] leading-[1.45] text-[color-mix(in_srgb,var(--color-ink)_60%,transparent)]" data-testid="kit-note">
          {kitNote}
        </p>
      ) : null}
      <div className="mt-[1.6rem] flex items-center justify-between gap-4">
        {phase === 'idle' ? (
          <button type="button" className={`${CARD_LINK} min-w-0 flex-1 text-left`} onClick={onSignIn}>
            {signInCopy.link}
          </button>
        ) : null}
        <button type="button" className="ob-btn solid ml-auto shrink-0" onClick={onStart} disabled={busy} data-phase={phase}>
          {label}
        </button>
      </div>
    </div>
  )
}

/** The first screen: the passkey that creates the account, then the approval that lets Mamoru work, from one button. */
export function Onboarding({ onSignIn, onClose }: { onSignIn: () => void; /** otto/mamoru#520: a visitor can go back to the page until the passkey prompt starts. */ onClose?: () => void }) {
  const api = useApi()
  const kitCopy = useKitCopy()
  const qc = useQueryClient()
  const navigate = useNavigate()
  const [go, setGo] = useState(false)
  // otto/mamoru#531: keeps the config read alive here; the passkey name reads it from the cache after the prompts.
  const config = useConfig()
  // otto/mamoru#495: with second_method_required on for this environment, the passkey waits for a second way in before
  // the account (and its deposit address) exists. A tab reloaded during that step finds the waiting passkey again.
  // Read whatever the flag says now: a passkey that waits keeps its step even if the flag was turned off since.
  const [restarted, setRestarted] = useState(false)
  const waiting = useQuery({ queryKey: ['onboarding', 'second-method'], queryFn: () => api.secondMethodPending(), enabled: !restarted, staleTime: Infinity, retry: false })
  const [withSecond, setWithSecond] = useState<OwnerResponse | null>(null)
  // otto/mamoru#587: its passkey dialog goes with this card.
  const { report } = usePasskeyReporter()
  const owner = useMutation({
    mutationFn: async () => {
      // Fetched ahead while the screen is up; a stale one is replaced first. One challenge is one attempt.
      const [challenge, possess] = await Promise.all([
        challengeUsable(ready.data) ? ready.data : api.registrationChallenge(),
        challengeUsable(readyProof.data) ? readyProof.data : api.possessionChallenge(),
      ])
      try {
        // otto/mamoru#587: the two prompts are marked, so only they open the passkey dialog (not createOwner below).
        const { userId, ...made } = await inPrompt(() => createOwnerPasskey(challenge))
        // otto/mamoru#462: the new passkey signs once before the account (and its deposit address) exists.
        const possession = await inPrompt(() => proveOwnerPasskey(possess, made.passkey.credentialId, signatureCopy.create.notSaved))
        const second = qc.getQueryData<AppConfig>(queryKeys.config)?.secondMethodRequired === true
        const created = await api.createOwner({ ...made, possession, ...(second ? { secondMethod: true as const } : {}) })
        if (isPending(created)) return { pending: created, userId }
        rememberCredential(created.accountKey, made.passkey.credentialId)
        // otto/mamoru#531: the config as it is now, after the prompts, not as it was at the tap.
        labelPasskey(userId, created.address, qc.getQueryData<AppConfig>(queryKeys.config)?.envHint === 'beta')
        return created
      } catch (e) {
        void ready.refetch()
        void readyProof.refetch()
        throw e
      }
    },
    onSuccess: (o) => {
      // The waiting passkey is this one from now on: the cached lookup never points back to an older one.
      void qc.cancelQueries({ queryKey: ['onboarding', 'second-method'] })
      qc.setQueryData(['onboarding', 'second-method'], 'pending' in o ? o.pending : null)
      return qc.invalidateQueries({ queryKey: queryKeys.session })
    },
    onError: (e) => {
      setGo(false)
      // otto/mamoru#587: a closed or failed passkey prompt opens the dialog; Try again restarts this same step from its tap.
      const problem = promptProblemOf(e)
      if (!problem) return
      // This device already holds a Mamoru passkey: trying again never works, signing in does.
      if (e instanceof DOMException && e.name === 'InvalidStateError') report({ problem, step: 'create', hint: passkeyProblemCopy.createHaveHint, alt: { label: passkeyProblemCopy.createHaveAlt, run: () => onSignIn() } })
      else report({ problem, step: 'create', retry: () => restartCreate.current() })
    },
  })
  const restartCreate = useRef<() => void>(() => undefined)
  restartCreate.current = () => {
    setGo(true)
    owner.reset()
    owner.mutate()
  }
  const ready = useRegistrationChallenge(!owner.data)
  const readyProof = usePossessionChallenge(!owner.data)
  // The passkey waiting for its second way in: just made here, or found again after a reload.
  const pendingCred = owner.data && 'pending' in owner.data ? owner.data.pending.credentialId : restarted ? null : (waiting.data?.credentialId ?? null)
  const created: OwnerResponse | undefined = withSecond ?? (owner.data && !('pending' in owner.data) ? owner.data : undefined)
  const secondDone = (o: OwnerResponse) => {
    if (pendingCred) rememberCredential(o.accountKey, pendingCred)
    const userId = owner.data && 'pending' in owner.data ? owner.data.userId : null
    if (userId) labelPasskey(userId, o.address, qc.getQueryData<AppConfig>(queryKeys.config)?.envHint === 'beta')
    setWithSecond(o)
    setGo(true)
    void qc.invalidateQueries({ queryKey: queryKeys.session })
  }
  // The account exists by now: the dialog for this step says so, not "nothing changed".
  const act = useOwnerAction(created?.accountKey, 'activate', { lead: passkeyProblemCopy.authorizeStopped })
  const { prepare, approve, prepared, busy, error, stopped, result } = act
  // Once the account exists, the authorization follows on its own: prepare it, then the passkey signs it. A failed or
  // closed step stops here with its error; the retry button resumes from this step and never makes another passkey.
  const inflight = useRef(false)
  const step = () => {
    inflight.current = true
    const next = prepared ? approve() : prepare()
    void Promise.resolve(next).finally(() => {
      inflight.current = false
    })
  }
  useEffect(() => {
    if (!created || !go || busy !== null || result || inflight.current) return
    if (stopped) {
      setGo(false)
      return
    }
    step()
  }, [created, go, busy, result, stopped, prepared])

  // The approval went through, from the effect or from the dialog's Try again: on to the deposit, once.
  useEffect(() => {
    if (result) void navigate({ to: '/add' })
  }, [result, navigate])

  const phase: CreatePhase = !created ? (owner.isPending ? 'creating' : 'idle') : go || busy !== null ? 'authorizing' : 'retry'
  const start = () => {
    if (result) return
    if (!created) {
      setGo(true)
      owner.mutate()
      return
    }
    setGo(true)
    // The retry tap is the user gesture: an unexpired preparation is signed right here, not from an effect after
    // another request. Only a missing or expired one is prepared again first.
    if (prepared && Date.parse(prepared.tx.expiresAt) > Date.now()) step()
    else act.reset()
  }
  const kit = useMutation({
    mutationFn: async (o: NonNullable<typeof created>) => {
      downloadJson(kitFilename(o.address), await api.recoveryKit(o.accountKey))
      await api.ackRecovery(o.accountKey).catch(() => undefined)
    },
  })
  const shownError = created ? error : owner.error && !promptProblemOf(owner.error) ? errorText(owner.error) : null

  if (!created && pendingCred) {
    return (
      <CardFrame label="Add a second way in" testId="onboarding">
        <SecondWayIn
          key={pendingCred}
          credentialId={pendingCred}
          onCreated={secondDone}
          onRestart={async () => {
            // The waiting passkey is gone from this device: this session ends (its pending passkey expires on its own,
            // nothing was created for it) and a new one starts with a new passkey. A failed sign-out stops here with its
            // error (the old session would refuse the new passkey).
            await api.signOut()
            await qc.cancelQueries({ queryKey: ['onboarding', 'second-method'] })
            qc.setQueryData(['onboarding', 'second-method'], null)
            setRestarted(true)
            setGo(false)
            owner.reset()
            void qc.invalidateQueries({ queryKey: queryKeys.session })
          }}
        />
      </CardFrame>
    )
  }

  // otto/mamoru#667: said before the passkey prompt. Whoever is past it (a passkey in hand, an account) goes on as before,
  // so not until it is known whether a passkey waits here for its second way in.
  if (!created && !owner.isPending && !waiting.isLoading && (config.data?.signupsClosed || signupsRefused(ready.error) || signupsRefused(owner.error))) {
    return (
      <CardFrame label={signupsClosedCopy.title} testId="onboarding" onClose={onClose}>
        <SignupsClosed signIn={{ label: signInCopy.link, className: CARD_LINK, run: onSignIn }} />
      </CardFrame>
    )
  }

  return (
    <CardFrame label="Create your Mamoru account" testId="onboarding" onClose={created || owner.isPending ? undefined : onClose}>
      <CreateAccount phase={phase} error={shownError} summary={prepared?.tx.summary ?? null} onStart={start} kitNote={kitCopy.note ?? ''} onSignIn={onSignIn} kit={created ? { saved: kit.isSuccess, pending: kit.isPending, onSave: () => kit.mutate(created) } : null} />
    </CardFrame>
  )
}
