// otto/mamoru#587: a passkey prompt that was closed or failed says so in a dialog people notice (the app's Modal, the
// Kitchen dialog pattern), with what happened and the next step, instead of a small red line under the button.
import { isPasskeyCancel } from '../lib/passkey-sign.ts'
import { Modal } from './ui.tsx'

export const passkeyProblemCopy = {
  cancelledTitle: 'Passkey closed',
  cancelled: 'The passkey prompt was closed, so nothing was signed and nothing changed.',
  cancelledHint: 'If your password manager asked first, you can pick another place to save or use the passkey.',
  failedTitle: 'Passkey did not work',
  failedHint: 'Nothing was signed. Try again, or use the device and browser that hold your passkey.',
  retry: 'Try again',
  close: 'Close',
}

/** What the dialog shows: a closed prompt, or a passkey that failed with the browser's own words. */
export type PasskeyProblem = { kind: 'cancelled' } | { kind: 'failed'; message: string }

/** A closed or failed passkey prompt (the browser's NotAllowedError/AbortError), or null for any other error. */
export function passkeyProblemOf(e: unknown): PasskeyProblem | null {
  if (isPasskeyCancel(e)) return { kind: 'cancelled' }
  if (e instanceof DOMException && ['InvalidStateError', 'SecurityError', 'NotSupportedError', 'UnknownError', 'ConstraintError'].includes(e.name)) return { kind: 'failed', message: e.message }
  return null
}

export function PasskeyProblemDialog({ problem, onClose, onRetry }: { problem: PasskeyProblem | null; onClose: () => void; onRetry?: () => void }) {
  const cancelled = problem?.kind === 'cancelled'
  return (
    <Modal open={!!problem} onClose={onClose} title={cancelled ? passkeyProblemCopy.cancelledTitle : passkeyProblemCopy.failedTitle}>
      <div className="grid gap-3" data-testid="passkey-problem" data-kind={problem?.kind}>
        <p className="m-0">{cancelled ? passkeyProblemCopy.cancelled : problem?.kind === 'failed' && problem.message ? problem.message : passkeyProblemCopy.failedHint}</p>
        <p className="m-0 text-[0.85rem] text-muted">{cancelled ? passkeyProblemCopy.cancelledHint : passkeyProblemCopy.failedHint}</p>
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
