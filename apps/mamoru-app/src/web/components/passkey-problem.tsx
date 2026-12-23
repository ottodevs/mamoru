// otto/mamoru#587: a passkey prompt that was closed or failed says so in a dialog people notice (the app's Modal, the
// Kitchen dialog pattern), with what happened and the next step, instead of a small red line under the button.
import { clearPasskeyProblem, usePasskeyNotice, type PasskeyProblem, type PasskeyStep } from '../lib/passkey-problem.ts'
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
  createHint: 'Try again, or use a browser and device that support passkeys.',
  stepFailedHint: 'Try again, or use the device and browser that hold your passkey.',
  retry: 'Try again',
  close: 'Close',
}

export function PasskeyProblemDialog({ problem, onClose, onRetry, step = 'security' }: { problem: PasskeyProblem | null; onClose: () => void; onRetry?: () => void; step?: PasskeyStep }) {
  const cancelled = problem?.kind === 'cancelled'
  const own = step === 'security' ? null : passkeyProblemCopy.steps[step]
  // The browser's own words never reach the screen: only this app's (a PasskeyError says what to do).
  const lead = cancelled ? (own?.cancelled ?? passkeyProblemCopy.cancelled) : (own?.failed ?? (problem?.kind === 'failed' && problem.message ? problem.message : passkeyProblemCopy.failedHint))
  const hint = cancelled ? (step === 'create' || !own ? passkeyProblemCopy.cancelledHint : passkeyProblemCopy.stepHint) : problem?.kind === 'failed' && problem.plain && own ? problem.message : step === 'create' ? passkeyProblemCopy.createHint : own ? passkeyProblemCopy.stepFailedHint : passkeyProblemCopy.failedHint
  return (
    <Modal open={!!problem} onClose={onClose} title={cancelled ? passkeyProblemCopy.cancelledTitle : passkeyProblemCopy.failedTitle}>
      <div className="grid gap-3" data-testid="passkey-problem" data-kind={problem?.kind} data-step={step}>
        <p className="m-0">{lead}</p>
        <p className="m-0 text-[0.85rem] text-muted">{hint}</p>
        <div className="flex flex-wrap gap-2 pt-1">
          {onRetry ? (
            <button
              type="button"
              className="act"
              onClick={() => {
                onClose()
                onRetry()
              }}
              data-testid="passkey-problem-retry"
            >
              {passkeyProblemCopy.retry}
            </button>
          ) : null}
          <button type="button" className="chipbtn" onClick={onClose} data-testid="passkey-problem-close">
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
  // Nothing painted while no report is open (the signed-out pages stay as they were).
  if (!n) return null
  // One dialog per report: a Try again that fails again opens a new one, so the old one's late close event cannot close it.
  return <PasskeyProblemDialog key={n.id} problem={n.problem} step={n.step} onClose={() => clearPasskeyProblem(n)} {...(n.retry ? { onRetry: n.retry } : {})} />
}
