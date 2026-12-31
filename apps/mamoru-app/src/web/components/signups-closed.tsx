import { useMutation } from '@tanstack/react-query'
import { type FormEvent, useId, useState } from 'react'
import { ApiRequestError, useApi } from '../api/client.ts'

/** otto/mamoru#667: what a new visitor reads while no account can be opened. */
export const signupsClosedCopy = {
  title: 'Sign-ups are closed for now',
  body: 'Mamoru pays the network cost of opening each account, and there is no room for a new one right now. Accounts that already exist work as always.',
  label: 'Your email',
  placeholder: 'you@example.com',
  action: 'Tell me when they open',
  sending: 'Saving…',
  promise: 'We write once, when sign-ups open, and then delete your email. It is never linked to an account.',
  done: 'Saved. We write once, when sign-ups open.',
  invalid: 'Write a full email address.',
  limited: 'Too many tries from this network. Try again later.',
  failed: 'Your email was not saved. Try again.',
} as const

/** A shape check only, the same length limit as the list: the list decides. */
export const emailLooksRight = (v: string) => v.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)

export function signupsClosedError(e: unknown): string {
  if (e instanceof ApiRequestError && e.status === 429) return signupsClosedCopy.limited
  if (e instanceof ApiRequestError && e.status === 400) return signupsClosedCopy.invalid
  return signupsClosedCopy.failed
}

/** The card's content while sign-ups are closed: why, one field, and the way in for who already has an account. */
export function SignupsClosed({ signIn }: { signIn: { label: string; className: string; run: () => void } }) {
  const api = useApi()
  const [email, setEmail] = useState('')
  const [refused, setRefused] = useState(false)
  const send = useMutation({ mutationFn: (v: string) => api.signupNotify(v) })
  const field = useId()
  const problem = refused ? signupsClosedCopy.invalid : send.error ? signupsClosedError(send.error) : null
  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (send.isPending) return
    const v = email.trim()
    const ok = emailLooksRight(v)
    setRefused(!ok)
    if (ok) send.mutate(v)
  }
  return (
    <div className="enter" data-testid="signups-closed">
      <h1 className="ob-title">{signupsClosedCopy.title}</h1>
      <p className="ob-body">{signupsClosedCopy.body}</p>
      {send.isSuccess ? null : (
        <form className="mt-5 grid gap-2" onSubmit={submit} noValidate>
          <label htmlFor={field} className="text-[0.95rem]">
            {signupsClosedCopy.label}
          </label>
          <div className="flex flex-wrap gap-3">
            <input
              id={field}
              className="field min-w-0 flex-[1_1_14rem] border-[color-mix(in_srgb,var(--color-ink)_45%,transparent)]"
              type="email"
              inputMode="email"
              autoComplete="email"
              maxLength={254}
              value={email}
              placeholder={signupsClosedCopy.placeholder}
              aria-invalid={problem ? true : undefined}
              aria-describedby={`${field}-note`}
              onChange={(e) => {
                setEmail(e.target.value)
                setRefused(false)
                if (send.error) send.reset()
              }}
            />
            <button type="submit" className="ob-btn solid shrink-0" disabled={send.isPending}>
              {send.isPending ? signupsClosedCopy.sending : signupsClosedCopy.action}
            </button>
          </div>
          <p id={`${field}-note`} className="m-0 text-[0.88rem] leading-[1.45] text-[color-mix(in_srgb,var(--color-ink)_68%,transparent)]">
            {signupsClosedCopy.promise}
          </p>
        </form>
      )}
      <div role="status" aria-live="polite">
        {send.isSuccess ? <p className="mt-5 mb-0 text-emerald">✓ {signupsClosedCopy.done}</p> : null}
        {problem ? <p className="err mt-3">{problem}</p> : null}
      </div>
      <button type="button" className={`${signIn.className} mt-6 block`} onClick={signIn.run}>
        {signIn.label}
      </button>
    </div>
  )
}
