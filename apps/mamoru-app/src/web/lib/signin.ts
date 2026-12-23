import type { SessionView, SignInChallenge } from '@mamoru/domain'
import { ApiRequestError, type ApiClient } from '../api/client.ts'
import { base64url, labelPasskey, PasskeyError } from './passkey.ts'
import { base64urlDecode, inPrompt, isPasskeyCancel, knownCredentials, rememberCredential } from './passkey-sign.ts'

export const signInCopy = {
  link: 'I already have an account',
  step: 'Sign in',
  title: 'Open your account',
  body: 'Use the passkey you created it with. This only signs you in. No money moves.',
  act: 'Sign in with passkey',
  waiting: 'Waiting for passkey',
  remembered: 'Try the passkey this browser used before',
  create: 'Create a new account',
  cancelled: 'No passkey was used, so you are not signed in.',
  refused: 'That passkey does not open a Mamoru account on this site. Choose the passkey you created your account with.',
  refusedFunds: 'Your funds are not affected. They are in your account on Base, and your passkey with your recovery kit can withdraw them without Mamoru.',
  refusedLink: 'How to withdraw with the recovery kit',
  limited: 'Too many attempts. Wait a few minutes and try again.',
  unsupported: 'This browser does not support passkeys. Open Mamoru in the browser that holds your passkey.',
  failed: 'Mamoru did not answer. Try again.',
  helpTitle: 'No passkey on this device?',
  kitLink: 'How the recovery kit works',
  // otto/mamoru#531, behind the /ops flag signin_env_hint: production sign-in points beta owners to their own host.
  betaAsk: 'Beta account?',
  betaLink: 'Sign in at beta.mamoru.lol',
}

export const BETA_URL = 'https://beta.mamoru.lol'

export const WALKAWAY_URL = 'https://github.com/ottodevs/mamoru/blob/main/docs/walkaway.md'

export type SignInProblem = { kind: 'cancelled' | 'refused' | 'limited' | 'unsupported' | 'failed'; message: string }

/** What went wrong, in the app's words. A closed prompt and "no passkey here" are the same error to the browser. */
export function signInProblem(e: unknown): SignInProblem {
  if (isPasskeyCancel(e)) return { kind: 'cancelled', message: signInCopy.cancelled }
  if (e instanceof PasskeyError) return { kind: 'unsupported', message: e.message }
  if (e instanceof ApiRequestError && e.status === 429) return { kind: 'limited', message: signInCopy.limited }
  if (e instanceof ApiRequestError && e.status === 401) return { kind: 'refused', message: signInCopy.refused }
  return { kind: 'failed', message: signInCopy.failed }
}

export function challengeUsable(c: SignInChallenge | undefined, now = Date.now()): c is SignInChallenge {
  // Half a minute of margin: the prompt and the round trip take time.
  return c !== undefined && Date.parse(c.expiresAt) - now > 30_000
}

/**
 * Returning owner: the passkey signs a one-time server challenge and the API binds this device to its account.
 * With no `only`, the browser offers every passkey it has for this site (discoverable credentials).
 */
/** otto/mamoru#545: the assertion came from a credential the caller refused; nothing was sent to the API. */
export class CredentialRefused extends Error {}

export async function signInWithPasskey(api: ApiClient, challenge: SignInChallenge, only: string[] = [], beta: () => boolean = () => false, accept: (credentialId: string) => boolean = () => true): Promise<SessionView> {
  // otto/mamoru#587: only this part can open the passkey dialog; the API call below has its own errors.
  const assertion = await inPrompt(async () => {
    if (typeof PublicKeyCredential === 'undefined' || !navigator.credentials) throw new PasskeyError(signInCopy.unsupported)
    const a = (await navigator.credentials.get({
      publicKey: {
        challenge: base64urlDecode(challenge.challenge) as BufferSource,
        allowCredentials: only.map((id) => ({ type: 'public-key' as const, id: base64urlDecode(id) as BufferSource })),
        userVerification: 'required',
        rpId: location.hostname,
        timeout: 120_000,
      },
    })) as PublicKeyCredential | null
    if (!a) throw new PasskeyError('No passkey answered. Try again.')
    return a
  })
  const r = assertion.response as AuthenticatorAssertionResponse
  const credentialId = base64url(assertion.rawId)
  // otto/mamoru#545 (unlock): checked before the API sees it, so a refused credential never installs a session.
  if (!accept(credentialId)) throw new CredentialRefused('credential refused')
  const session = await api.signIn({
    token: challenge.token,
    credentialId,
    authenticatorData: base64url(r.authenticatorData),
    clientDataJSON: base64url(r.clientDataJSON),
    signature: base64url(r.signature),
  })
  if (session.accountKey) rememberCredential(session.accountKey, credentialId)
  // Accounts made before the label existed are renamed the next time they sign in; the user handle comes with the assertion.
  // otto/mamoru#531: `beta` (signin_env_hint on beta) adds the environment to the name; read once signed in, not at the tap.
  if (r.userHandle) labelPasskey(base64url(r.userHandle), session.address, beta())
  return session
}

export { knownCredentials }
