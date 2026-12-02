import type { SessionView, SupportSignInChallenge } from '@mamoru/domain'
import { ApiRequestError, type ApiClient } from '../api/client.ts'
import { base64url, PasskeyError } from './passkey.ts'
import { base64urlDecode, isPasskeyCancel, rememberCredential } from './passkey-sign.ts'
import { signInCopy } from './signin.ts'

// otto/mamoru#488: the page a support link opens. The link names one account; the browser is asked for that account's
// stored credential id only, which is how a security key that keeps no resident passkey can sign in.

export const supportCopy = {
  step: 'Sign in with support',
  title: 'Sign in with your security key',
  body: 'Mamoru support made this link for your account. Connect the security key you created your account with, then press Sign in. This only signs you in. No money moves.',
  pin: 'If the key asks for a PIN, enter the one you set for it. Too many wrong PINs lock the key, and unlocking it erases your passkey. If you are not sure of the PIN, stop and write to us.',
  act: 'Sign in with security key',
  waiting: 'Waiting for security key',
  loading: 'Checking the link',
  invalid: 'This sign-in link has expired or was already used. Ask Mamoru support for a new one.',
  cancelled: 'No key signed, so you are not signed in. You can try again with this link.',
  refused: 'That key did not sign for the account this link is for. Ask Mamoru support for a new link.',
}

export type SupportProblem = { kind: 'invalid' | 'cancelled' | 'refused' | 'limited' | 'unsupported' | 'failed'; message: string }

export function supportProblem(e: unknown): SupportProblem {
  if (isPasskeyCancel(e)) return { kind: 'cancelled', message: supportCopy.cancelled }
  if (e instanceof PasskeyError) return { kind: 'unsupported', message: e.message }
  if (e instanceof ApiRequestError && e.status === 404) return { kind: 'invalid', message: supportCopy.invalid }
  if (e instanceof ApiRequestError && e.status === 429) return { kind: 'limited', message: signInCopy.limited }
  if (e instanceof ApiRequestError && e.status === 401) return { kind: 'refused', message: supportCopy.refused }
  return { kind: 'failed', message: signInCopy.failed }
}

const LINK = /^[A-Za-z0-9_-]{43}$/

/** The link token in a URL fragment (`#<token>`), or null. */
export function linkFromHash(hash: string): string | null {
  const t = hash.replace(/^#/, '')
  return LINK.test(t) ? t : null
}

/** Asks the browser for the link's credential only, then sends the assertion; the answer sets the session cookie. */
export async function signInWithSupportLink(api: ApiClient, link: string, challenge: SupportSignInChallenge): Promise<SessionView> {
  if (typeof PublicKeyCredential === 'undefined' || !navigator.credentials) throw new PasskeyError(signInCopy.unsupported)
  const assertion = (await navigator.credentials.get({
    publicKey: {
      challenge: base64urlDecode(challenge.challenge) as BufferSource,
      allowCredentials: [
        {
          type: 'public-key' as const,
          id: base64urlDecode(challenge.credentialId) as BufferSource,
          ...(challenge.transports?.length ? { transports: challenge.transports as AuthenticatorTransport[] } : {}),
        },
      ],
      userVerification: 'required',
      rpId: location.hostname,
      timeout: 120_000,
    },
  })) as PublicKeyCredential | null
  if (!assertion) throw new PasskeyError('No key answered. Try again.')
  const r = assertion.response as AuthenticatorAssertionResponse
  const credentialId = base64url(assertion.rawId)
  const session = await api.supportSignIn({
    link,
    token: challenge.token,
    credentialId,
    authenticatorData: base64url(r.authenticatorData),
    clientDataJSON: base64url(r.clientDataJSON),
    signature: base64url(r.signature),
  })
  // Owner signatures later ask for this credential by id too (passkey-sign.ts), which this key needs.
  if (session.accountKey) rememberCredential(session.accountKey, credentialId)
  return session
}
