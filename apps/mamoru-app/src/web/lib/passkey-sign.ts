import type { Hex0x, OwnerSignature, OwnerTxToSign, SignInRequest } from '@mamoru/domain'
import { base64url, PasskeyError } from './passkey.ts'

const STORE_PREFIX = 'mamoru.owner.credentialId.'

/** Remembers which passkey owns the account, so the browser offers that one when signing. */
export function rememberCredential(accountKey: string, credentialId: string): void {
  try {
    localStorage.setItem(STORE_PREFIX + accountKey, credentialId)
  } catch {
    // Storage blocked: signing still works, the browser lets the owner pick the passkey.
  }
}

export function storedCredential(accountKey: string): string | undefined {
  try {
    return localStorage.getItem(STORE_PREFIX + accountKey) ?? undefined
  } catch {
    return undefined
  }
}

/** The lists that leave out a passkey that could approve too. */
const narrowed = new WeakSet<readonly string[]>()
/** Asked for alone, and its prompt was closed or failed: another one may be wanted, or work, so the next prompt asks for all. */
const endedAlone = new Set<string>()

/**
 * otto/mamoru#613 (spec 018 RC-07): the credentials a passkey prompt asks for, out of the ones the prepare says can approve
 * on its Safe; from a Worker that names none, the one this device signed in with.
 *
 * otto/mamoru#634: only one of them, when it is the one used here: the last to approve on this page, or `stored`. A browser
 * that is given several offers whichever it likes, in no order, also one that this device does not have. The first one named
 * goes before any other of the two: the transaction was prepared for it, and holds its gas (noteApproval).
 */
export function askedFor(prepared: Pick<OwnerTxToSign, 'credentialIds'>, stored: string | undefined): string[] {
  const all = [...new Set(prepared.credentialIds)]
  if (!all.length) return stored ? [stored] : []
  const used = [...approvedWith.values()].reverse()
  const here = (id: string) => used.includes(id) || id === stored
  const mine = here(all[0]!) ? all[0]! : (used.find((id) => all.includes(id)) ?? all.find(here))
  if (all.length === 1 || !mine || endedAlone.has(mine)) return all
  const one = [mine]
  narrowed.add(one)
  return one
}

/** A Safe on another network has its home's key and `@<chain>`; the device keeps what it knows under the home's. */
const homeKeyOf = (segment: string): string => decodeURIComponent(segment).split('@')[0]!

/** The passkey that answered this account's last approval, since the page was opened. */
const approvedWith = new Map<string, string>()

/**
 * otto/mamoru#613: an approval on its way to the Worker, and the passkey that gave it. A prompt can ask for several, and the
 * owner may answer with another one than the device signed in with. A transaction the Safe pays for holds the gas of the
 * passkey it was prepared for, so the next prepare has to be for the one that answers (the operator refuses
 * SIGNER_NOT_IN_FEE otherwise, however often it is tried).
 */
export function noteApproval(path: string, body: string | undefined): void {
  const key = /^\/api\/accounts\/([^/]+)\/[^/]+$/.exec(path)?.[1]
  if (!key || !body?.includes('"credentialId"')) return
  const { prepareId, credentialId } = JSON.parse(body) as { prepareId?: unknown; credentialId?: unknown }
  if (typeof prepareId === 'string' && typeof credentialId === 'string') approvedWith.set(homeKeyOf(key), credentialId)
}

/**
 * What a prepare tells the Worker about this device: the passkey most likely to approve. The one that gave the last approval
 * for an operation on the account's money; the one it signed in with for the rest, where the Worker takes it for the signer
 * that may not remove itself. A hint only: the Worker and the operator decide from the account and the chain, and one that
 * cannot approve on that Safe is passed over for one that can. Empty for any other request.
 */
export function passkeyHint(path: string): Record<string, string> {
  const [, key, inner] = /^\/api\/accounts\/([^/]+)\/(.+\/)?(?:prepare|follow)$/.exec(path) ?? []
  if (!key) return {}
  const home = homeKeyOf(key)
  const operation = !!inner && !inner.slice(0, -1).includes('/')
  const hint = (operation ? approvedWith.get(home) : undefined) ?? storedCredential(home)
  return hint ? { 'x-mamoru-passkey': hint } : {}
}

/** Credential ids this browser used for an account here: a returning owner whose session is gone. */
export function knownCredentials(): string[] {
  try {
    const out: string[] = []
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i)
      const v = k?.startsWith(STORE_PREFIX) ? localStorage.getItem(k) : null
      if (v && !out.includes(v)) out.push(v)
    }
    return out
  } catch {
    return []
  }
}

export function hexToBytes(hex: Hex0x | string): Uint8Array {
  const clean = hex.startsWith('0x') ? hex.slice(2) : hex
  if (clean.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(clean)) throw new Error(`not hex: ${hex}`)
  const out = new Uint8Array(clean.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16)
  return out
}

export function base64urlDecode(s: string): Uint8Array {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4)
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

const fromPrompt = new WeakSet<object>()

/**
 * otto/mamoru#587: runs the WebAuthn side of a ceremony and marks what it throws as coming from the prompt. Only such an
 * error may open the passkey dialog: a request that fails after the signature (an aborted fetch) is not a closed prompt.
 */
export async function inPrompt<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (e) {
    if (e && typeof e === 'object') fromPrompt.add(e)
    throw e
  }
}

/**
 * A closed prompt, for the words "Passkey closed": a NotAllowedError, or an AbortError that came out of the prompt. An
 * AbortError from a request (after the signature went out) is not one.
 */
export const isPromptCancel = (e: unknown): boolean => isPasskeyCancel(e) && ((e as DOMException).name === 'NotAllowedError' || cameFromPrompt(e))

export const cameFromPrompt = (e: unknown): boolean => !!e && typeof e === 'object' && fromPrompt.has(e)

/** A prompt that asked for one passkey and got nothing, while another could have approved: the next one asks for all. */
const couldWiden = new WeakSet<object>()
function ended(asked: readonly string[], e: unknown): unknown {
  if (narrowed.has(asked) && e && typeof e === 'object') {
    endedAlone.add(asked[0]!)
    couldWiden.add(e)
  }
  return e
}
export const canAskWider = (e: unknown): boolean => !!e && typeof e === 'object' && couldWiden.has(e)

/** The owner closed the passkey prompt or it timed out. Not an error worth alarming about. */
export function isPasskeyCancel(e: unknown): boolean {
  return e instanceof DOMException && (e.name === 'NotAllowedError' || e.name === 'AbortError')
}

/**
 * Signs a prepared Safe transaction with a passkey of the account, one of `credentialIds` (askedFor); with none, any the
 * browser has for this site. The WebAuthn challenge is the raw bytes of safeTxHash. Every field returns as base64url.
 * When the prepare named who can approve, the answer names the credential that did (RC-02). `signal` closes the prompt.
 */
export async function signOwnerTx(tx: OwnerTxToSign, credentialIds: readonly string[], signal?: AbortSignal): Promise<OwnerSignature> {
  const { credentialId, ...a } = await assertPasskey(hexToBytes(tx.safeTxHash) as BufferSource, credentialIds, { timeout: 60_000, signal })
  return { prepareId: tx.prepareId, ...(tx.credentialIds?.length ? { credentialId } : {}), ...a }
}

/**
 * One passkey assertion over `challenge` by one of `credentialIds`, everything as base64url. `signal` closes the prompt.
 * otto/mamoru#617: a choice of strategy is approved with it; nothing is signed for the chain.
 */
export function assertPasskey(challenge: BufferSource, credentialIds: readonly string[], opts: { timeout: number; signal?: AbortSignal }): Promise<Omit<SignInRequest, 'token'>> {
  return inPrompt(async () => {
    if (typeof PublicKeyCredential === 'undefined' || !navigator.credentials) {
      throw new PasskeyError('This browser does not support passkeys. Open Mamoru in the browser that holds your owner passkey.')
    }
    const got = navigator.credentials.get({
      publicKey: {
        challenge,
        allowCredentials: credentialIds.map((id) => ({ type: 'public-key' as const, id: base64urlDecode(id) as BufferSource })),
        userVerification: 'required',
        rpId: location.hostname,
        timeout: opts.timeout,
      },
      ...(opts.signal ? { signal: opts.signal } : {}),
    })
    // By the owner, the browser or the passkey: not by the screen that asked.
    const over = (e: unknown) => (opts.signal?.aborted ? e : ended(credentialIds, e))
    const assertion = await got.then(
      (c) => {
        if (!c) throw over(new PasskeyError('No passkey signature was returned. Try again.'))
        return c as PublicKeyCredential
      },
      (e: unknown) => {
        throw over(e)
      },
    )
    endedAlone.delete(assertion.id)
    const r = assertion.response as AuthenticatorAssertionResponse
    return { credentialId: assertion.id, authenticatorData: base64url(r.authenticatorData), clientDataJSON: base64url(r.clientDataJSON), signature: base64url(r.signature) }
  })
}
