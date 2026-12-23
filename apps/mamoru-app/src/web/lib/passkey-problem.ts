// otto/mamoru#587: what a closed or failed passkey prompt is, and the one place that tells the app about it.
import { useSyncExternalStore } from 'react'
import { PasskeyError } from './passkey.ts'
import { isPasskeyCancel } from './passkey-sign.ts'

/** What the dialog shows: a closed prompt, or a passkey that failed. `plain`: the message is the app's own wording. */
export type PasskeyProblem = { kind: 'cancelled' } | { kind: 'failed'; message: string; plain?: true }

/** Which ceremony stopped: it words what did not happen. `security` is the Security panel's own dialog. */
export type PasskeyStep = 'create' | 'signin' | 'sign' | 'security'

/** A closed or failed passkey prompt (the browser's NotAllowedError/AbortError, or this app's PasskeyError), or null for any other error. */
export function passkeyProblemOf(e: unknown): PasskeyProblem | null {
  if (isPasskeyCancel(e)) return { kind: 'cancelled' }
  if (e instanceof PasskeyError) return { kind: 'failed', message: e.message, plain: true }
  if (e instanceof DOMException && ['InvalidStateError', 'SecurityError', 'NotSupportedError', 'UnknownError', 'ConstraintError'].includes(e.name)) return { kind: 'failed', message: e.message }
  return null
}

export type PasskeyNotice = { problem: PasskeyProblem; step: PasskeyStep; retry?: () => void; /** Set by `reportPasskeyProblem`: tells one report from the next. */ id?: number }

let current: PasskeyNotice | null = null
let seq = 0
const listeners = new Set<() => void>()
const emit = () => listeners.forEach((l) => l())

/** Opens the passkey dialog (one at a time). `retry` restarts the step that stopped, from the tap on the dialog. */
export function reportPasskeyProblem(n: PasskeyNotice): void {
  current = { ...n, id: ++seq }
  emit()
}

/** Closes the dialog. With `only`, just that notice: a dialog's late close event never wipes the one a retry opened since. */
export function clearPasskeyProblem(only?: PasskeyNotice | null): void {
  if (!current || (only !== undefined && only !== current)) return
  current = null
  emit()
}

/** The notice open now, or null. */
export const currentPasskeyProblem = (): PasskeyNotice | null => current

export function usePasskeyNotice(): PasskeyNotice | null {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l)
      return () => listeners.delete(l)
    },
    () => current,
    () => null,
  )
}
