// otto/mamoru#587: what a closed or failed passkey prompt is, and the one place that tells the app about it.
import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react'
import { PasskeyError } from './passkey.ts'
import { readLock } from './lock.ts'
import { cameFromPrompt, canAskWider, isPasskeyCancel } from './passkey-sign.ts'

/** What the dialog shows: a closed prompt, or a passkey that failed. `plain`: the message is the app's own wording. */
export type PasskeyProblem = ({ kind: 'cancelled' } | { kind: 'failed'; message: string; plain?: true; /** Trying again cannot help (this browser has no passkeys). */ final?: true }) & { /** Another passkey of the account can approve too, and the next prompt offers it. */ others?: true }

/** Which ceremony stopped: it words what did not happen. `security` is the Security panel's own dialog. */
export type PasskeyStep = 'create' | 'signin' | 'sign' | 'security'

/** A closed or failed passkey prompt (the browser's NotAllowedError/AbortError, or this app's PasskeyError), or null for any other error. */
export function passkeyProblemOf(e: unknown): PasskeyProblem | null {
  const others = canAskWider(e) ? { others: true as const } : {}
  if (isPasskeyCancel(e)) return { kind: 'cancelled', ...others }
  if (e instanceof PasskeyError) return { kind: 'failed', message: e.message, plain: true, ...others, ...(/does not support passkeys/.test(e.message) ? { final: true as const } : {}) }
  if (e instanceof DOMException && ['InvalidStateError', 'SecurityError', 'NotSupportedError', 'UnknownError', 'ConstraintError'].includes(e.name)) return { kind: 'failed', message: e.message, ...(e.name === 'NotSupportedError' ? { final: true as const } : others) }
  return null
}

/**
 * The problem of an error that came out of the passkey prompt (inPrompt), or null: any other error, a request that was
 * aborted after the signature included, is not "you closed the prompt".
 */
export const promptProblemOf = (e: unknown): PasskeyProblem | null => (cameFromPrompt(e) ? passkeyProblemOf(e) : null)

export type PasskeyNotice = { problem: PasskeyProblem; step: PasskeyStep; retry?: () => void;
  /** The app's own sentence for what did not happen, where the step's default would be false (a part already went through). */
  lead?: string; hint?: string
  /** Instead of Try again, another way on (create on a device that already has a passkey: sign in). */
  alt?: { label: string; run: () => void }; /** Set by `reportPasskeyProblem`: tells one report from the next. */ id?: number }

let current: PasskeyNotice | null = null
let seq = 0
const listeners = new Set<() => void>()
const emit = () => listeners.forEach((l) => l())

/** Opens the passkey dialog (one at a time). `retry` restarts the step that stopped, from the tap on the dialog. */
export function reportPasskeyProblem(n: PasskeyNotice): PasskeyNotice {
  const posted = { ...n, id: ++seq }
  current = posted
  emit()
  return posted
}

/**
 * For a screen that reports: its notices go when it unmounts or `forget()` is called (its plan moved on), and a Try again
 * runs only while the screen is live and `guard` (same account, same prepared operation) still holds.
 */
export function usePasskeyReporter() {
  const live = useRef(true)
  const mine = useRef<PasskeyNotice[]>([])
  const forget = useCallback(() => {
    for (const n of mine.current) clearPasskeyProblem(n)
    mine.current = []
  }, [])
  useEffect(() => {
    live.current = true
    return () => {
      live.current = false
      forget()
    }
  }, [forget])
  const report = useCallback((n: PasskeyNotice, guard: () => boolean = () => true) => {
    // Locked is a state: a prompt that ends after the lock reports nothing.
    if (!live.current || readLock() !== null) return
    const posted: PasskeyNotice = reportPasskeyProblem({
      ...n,
      ...(n.retry ? { retry: () => (live.current && readLock() === null && guard() ? n.retry!() : clearPasskeyProblem(posted)) } : {}),
    })
    mine.current.push(posted)
  }, [])
  return { report, forget }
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

export type ScreenState = { where: string; account: string | null; lock: boolean }

/**
 * Whether a change of page, account or lock ends the screen a dialog was opened from. The account going from one key to
 * another, or to none, does; none to a key (the session that arrives after the second way in) does not.
 */
export const endsScreen = (before: ScreenState, now: ScreenState): boolean => before.where !== now.where || (before.account !== null && before.account !== now.account) || before.lock !== now.lock
