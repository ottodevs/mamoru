// otto/mamoru#587: a passkey prompt that was closed or failed says so in a dialog people notice (the app's Modal, the
// Kitchen dialog pattern), with what happened and the next step, instead of a small red line under the button.
import { useEffect, useRef } from 'react'
import { useRouterState } from '@tanstack/react-router'
import { useSession } from '../api/queries.ts'
import { useLock } from '../lib/lock.ts'
import { clearPasskeyProblem, endsScreen, usePasskeyNotice, type PasskeyProblem, type PasskeyStep } from '../lib/passkey-problem.ts'
import { Modal } from './ui.tsx'

export { passkeyProblemOf, type PasskeyProblem } from '../lib/passkey-problem.ts'

export const passkeyProblemCopy = {
  cancelledTitle: 'Passkey closed',
  cancelled: 'The passkey prompt was closed, so nothing was signed and nothing changed.',
  cancelledHint: 'If your password manager asked first, you can pick another place to save or use the passkey.',
  failedTitle: 'Passkey did not work',
  failedHint: 'Nothing was signed. Try again, or use the device and browser that hold your passkey.',
  /** What did not happen, per ceremony: no account made, not signed in, nothing signed. Never says anything was sent. */
  steps: {
    create: { cancelled: 'You closed the passkey prompt, so no account was created.', failed: 'Your account was not created.' },
    signin: { cancelled: 'You closed the passkey prompt, so you are not signed in.', failed: 'You are not signed in.' },
    sign: { cancelled: 'You closed the passkey prompt, so nothing was signed and nothing changed.', failed: 'Nothing was signed and nothing changed.' },
  } as Record<Exclude<PasskeyStep, 'security'>, { cancelled: string; failed: string }>,
  /** The hint under it: only the first save-to-password-manager case is about where the passkey goes. */
  stepHint: 'Try again when you are ready.',
  /** It asked for the passkey of this device alone. */
  othersHint: 'Another passkey of your account can approve too. Try again to choose it.',
  createHint: 'Try again, or use a browser and device that support passkeys.',
  stepFailedHint: 'Try again, or use the device and browser that hold your passkey.',
  /** The account exists and its first approval stopped. */
  authorizeStopped: 'Your account is created, but Mamoru is not approved to work yet.',
  createHaveHint: 'This device may already hold a Mamoru passkey. Try signing in with it.',
  createHaveAlt: 'Sign in',
  retry: 'Try again',
  close: 'Close',
}

export function PasskeyProblemDialog({ problem, onClose, onRetry, step = 'security', lead: leadOver, hint: hintOver, alt }: { problem: PasskeyProblem | null; onClose: () => void; onRetry?: () => void; step?: PasskeyStep; lead?: string; hint?: string; alt?: { label: string; run: () => void } }) {
  const cancelled = problem?.kind === 'cancelled'
  const own = step === 'security' ? null : passkeyProblemCopy.steps[step]
  // The browser's own words never reach the screen: only this app's (a PasskeyError says what to do).
  const lead = leadOver ?? (cancelled ? (own?.cancelled ?? passkeyProblemCopy.cancelled) : (own?.failed ?? (problem?.kind === 'failed' && problem.message ? problem.message : passkeyProblemCopy.failedHint)))
  const hint = hintOver ?? (problem?.kind === 'cancelled' && problem.others ? passkeyProblemCopy.othersHint : cancelled ? (step === 'create' || !own ? passkeyProblemCopy.cancelledHint : passkeyProblemCopy.stepHint) : problem?.kind === 'failed' && problem.plain && own ? problem.message : step === 'create' ? passkeyProblemCopy.createHint : own ? passkeyProblemCopy.stepFailedHint : passkeyProblemCopy.failedHint)
  // The control that had the focus when this opened: the retry starts a prompt from it, and it may be busy (off) by then.
  // One tap runs the retry once, however fast the second one comes (the dialog goes on the next render).
  const tapped = useRef(false)
  // A new problem in a dialog that stays mounted gets a new <dialog>: the close event of the one a Try again just closed
  // arrives late and would otherwise close the new one (the host does the same with its key).
  const last = useRef(problem)
  const gen = useRef(0)
  if (problem !== last.current) {
    last.current = problem
    if (problem) gen.current++
  }
  // A caller that stays mounted (the Security panel) shows the next problem in this same dialog: one more tap is allowed.
  useEffect(() => {
    tapped.current = false
  }, [problem])
  const canRetry = !!onRetry && !(problem?.kind === 'failed' && problem.final)
  const opener = useRef<Element | null>(typeof document === 'undefined' ? null : document.activeElement)
  const keepFocus = () =>
    setTimeout(() => {
      const o = opener.current as HTMLElement | null
      if (!o?.isConnected) return
      if (!(o as HTMLButtonElement).disabled && o.getAttribute('aria-disabled') !== 'true') return o.focus({ preventScroll: true })
      // Busy: the nearest region takes it, so the next Tab starts from where the person was.
      const region = o.closest<HTMLElement>('section,dialog,main')
      if (region) {
        if (!region.hasAttribute('tabindex')) region.tabIndex = -1
        region.focus({ preventScroll: true })
      }
    }, 60)
  return (
    <Modal key={gen.current} open={!!problem} onClose={onClose} title={cancelled ? passkeyProblemCopy.cancelledTitle : passkeyProblemCopy.failedTitle}>
      <div className="grid gap-3" data-testid="passkey-problem" data-kind={problem?.kind} data-step={step}>
        <p className="m-0">{lead}</p>
        <p className="m-0 text-[0.85rem] text-muted">{hint}</p>
        <div className="flex flex-wrap gap-2 pt-1">
          {canRetry ? (
            <button
              type="button"
              className="act"
              onClick={() => {
                if (tapped.current) return
                tapped.current = true
                onClose()
                onRetry!()
                keepFocus()
              }}
              data-testid="passkey-problem-retry"
            >
              {passkeyProblemCopy.retry}
            </button>
          ) : null}
          {alt ? (
            <button
              type="button"
              className={canRetry ? 'chipbtn' : 'act'}
              onClick={() => {
                onClose()
                alt.run()
              }}
              data-testid="passkey-problem-alt"
            >
              {alt.label}
            </button>
          ) : null}
          <button
            type="button"
            className="chipbtn"
            onClick={() => {
              onClose()
              keepFocus()
            }}
            data-testid="passkey-problem-close"
          >
            {passkeyProblemCopy.close}
          </button>
        </div>
      </div>
    </Modal>
  )
}

/** Mounted once at the root: the dialog for the create, sign-in and sign ceremonies, which report through lib/passkey-problem.ts. */
export function PasskeyProblemHost() {
  const n = usePasskeyNotice()
  // The dialog belongs to the screen that reported it: another page, a lock, a sign-out or another account closes it.
  const where = useRouterState({ select: (r) => r.location.href })
  const account = useSession().data?.accountKey ?? null
  const lock = useLock() !== null
  const seen = useRef({ where, account, lock })
  useEffect(() => {
    const before = seen.current
    seen.current = { where, account, lock }
    // The account going from one key to another, or to none, ends the screen; none to a key (a session that arrives after
    // the second way in) does not. A lock is a state, not only a change: see the render below.
    if (endsScreen(before, { where, account, lock })) clearPasskeyProblem()
  }, [where, account, lock])
  useEffect(() => {
    if (lock && n) clearPasskeyProblem(n)
  }, [lock, n])
  // Nothing painted while no report is open (the signed-out pages stay as they were).
  if (!n || lock) return null
  // One dialog per report: a Try again that fails again opens a new one, so the old one's late close event cannot close it.
  return <PasskeyProblemDialog key={n.id} problem={n.problem} step={n.step} {...(n.lead ? { lead: n.lead } : {})} {...(n.hint ? { hint: n.hint } : {})} {...(n.alt ? { alt: n.alt } : {})} onClose={() => clearPasskeyProblem(n)} {...(n.retry ? { onRetry: n.retry } : {})} />
}
