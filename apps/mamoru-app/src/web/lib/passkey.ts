import type { Hex0x, OwnerRequest, PasskeyOwner, PossessionProof, SignInChallenge } from '@mamoru/domain'

const ES256 = -7

function toHex(bytes: Uint8Array): Hex0x {
  return `0x${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`
}

export function base64url(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  let s = ''
  for (const b of view) s += String.fromCharCode(b)
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** P-256 x and y from an SPKI public key. WebCrypto checks the curve; raw export is 0x04 || x || y. */
export async function p256FromSpki(spki: ArrayBuffer | Uint8Array): Promise<{ x: Hex0x; y: Hex0x }> {
  const data = spki instanceof Uint8Array ? spki : new Uint8Array(spki)
  const key = await crypto.subtle.importKey('spki', data as BufferSource, { name: 'ECDSA', namedCurve: 'P-256' }, true, ['verify'])
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', key))
  if (raw.length !== 65 || raw[0] !== 0x04) throw new Error('Unexpected P-256 public key encoding')
  return { x: toHex(raw.slice(1, 33)), y: toHex(raw.slice(33, 65)) }
}

export class PasskeyError extends Error {
  constructor(
    message: string,
    /** The same browser and authenticator would give the same again: another one is needed. */
    readonly unsupported = false,
  ) {
    super(message)
  }
}

/**
 * authData out of a WebAuthn attestationObject (CBOR map with "fmt", "attStmt" and "authData"), for browsers whose
 * AuthenticatorAttestationResponse has no getAuthenticatorData(). A decoder for just that: it walks the top-level map,
 * skips what it does not need, and returns the byte string under "authData". Indefinite lengths are not used there.
 */
export function authDataFromAttestationObject(input: ArrayBuffer | Uint8Array): Uint8Array {
  const b = input instanceof Uint8Array ? input : new Uint8Array(input)
  let i = 0
  const fail = (): never => {
    throw new PasskeyError('Your browser returned a passkey registration Mamoru could not read. Try another browser.', true)
  }
  const head = (): { major: number; n: number } => {
    const first = b[i++]
    if (first === undefined) return fail()
    const info = first & 0x1f
    let n = info
    if (info >= 24) {
      const width = info === 24 ? 1 : info === 25 ? 2 : info === 26 ? 4 : 0
      if (!width || i + width > b.length) return fail()
      n = 0
      for (let k = 0; k < width; k++) n = n * 256 + b[i++]!
    }
    return { major: first >> 5, n }
  }
  const take = (n: number): Uint8Array => {
    if (i + n > b.length) return fail()
    return b.subarray(i, (i += n))
  }
  const skip = (depth = 0): void => {
    if (depth > 8) return fail()
    const h = head()
    if (h.major === 2 || h.major === 3) void take(h.n)
    else if (h.major === 4) for (let k = 0; k < h.n; k++) skip(depth + 1)
    else if (h.major === 5) for (let k = 0; k < 2 * h.n; k++) skip(depth + 1)
    else if (h.major === 6) skip(depth + 1)
    // majors 0, 1 and 7 (integers, simple values) carry nothing after the head here
  }
  const top = head()
  if (top.major !== 5) return fail()
  for (let k = 0; k < top.n; k++) {
    const key = head()
    if (key.major !== 3) return fail()
    const name = new TextDecoder().decode(take(key.n))
    if (name !== 'authData') {
      skip()
      continue
    }
    const value = head()
    if (value.major !== 2) return fail()
    return take(value.n)
  }
  return fail()
}

function fromBase64url(s: string): Uint8Array {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4))
  return Uint8Array.from(bin, (c) => c.charCodeAt(0))
}

/**
 * Creates the account owner passkey (FR-ONB-003): ES256 only, resident key preferred, user verification required.
 * Registration only. Nothing is signed here. The challenge comes from the API, and what the browser returns for it
 * (clientDataJSON and authenticatorData) goes back as the proof that this credential id and key were made here, now.
 */
export async function createOwnerPasskey(challenge: SignInChallenge): Promise<Pick<OwnerRequest, 'passkey' | 'proof' | 'transports'> & { userId: string }> {
  if (typeof PublicKeyCredential === 'undefined' || !navigator.credentials) {
    throw new PasskeyError('This browser does not support passkeys. Open Mamoru in a browser with passkey support and try again.', true)
  }
  const userId = crypto.getRandomValues(new Uint8Array(16))
  const credential = (await navigator.credentials.create({
    publicKey: {
      rp: { name: 'Mamoru' },
      // The account address derives from this key, so it cannot be known yet: the name is renamed to the short address
      // once the account exists (labelPasskey, otto/mamoru#489).
      user: { id: userId, name: PASSKEY_LABEL, displayName: PASSKEY_LABEL },
      challenge: fromBase64url(challenge.challenge) as BufferSource,
      pubKeyCredParams: [{ type: 'public-key', alg: ES256 }],
      authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
      attestation: 'none',
      timeout: 120_000,
    },
  })) as PublicKeyCredential | null
  if (!credential) throw new PasskeyError('No passkey was created. Try again.')
  const response = credential.response as AuthenticatorAttestationResponse
  if (response.getPublicKeyAlgorithm() !== ES256) {
    throw new PasskeyError('Your authenticator did not create a P-256 passkey. Use another authenticator and try again.', true)
  }
  const spki = response.getPublicKey()
  if (!spki) throw new PasskeyError('Your browser did not return the passkey public key. Try another browser.', true)
  // Older Safari and Firefox have no getAuthenticatorData(): the same bytes are inside attestationObject.
  const authenticatorData = typeof response.getAuthenticatorData === 'function' ? response.getAuthenticatorData() : authDataFromAttestationObject(response.attestationObject)
  const { x, y } = await p256FromSpki(spki)
  return {
    passkey: { credentialId: base64url(credential.rawId), x, y } satisfies PasskeyOwner,
    proof: { token: challenge.token, clientDataJSON: base64url(response.clientDataJSON), authenticatorData: base64url(authenticatorData) },
    transports: typeof response.getTransports === 'function' ? response.getTransports() : [],
    userId: base64url(userId),
  }
}

const PASSKEY_LABEL = 'Mamoru account'

/** "0x1234…abcd": an account's short address. */
export function shortAddress(address: string): string {
  return `${address.slice(0, 6)}…${address.slice(-4)}`
}

/**
 * "Mamoru 0x1234…abcd": the account's short address, so passkeys of several accounts can be told apart. No email, no
 * personal data. otto/mamoru#531: `beta` (the signin_env_hint flag on beta) names it "Mamoru beta 0x1234…abcd".
 */
export function passkeyLabel(address: string, beta = false): string {
  return /^0x[0-9a-fA-F]{40}$/.test(address) ? `Mamoru ${beta ? 'beta ' : ''}${shortAddress(address)}` : PASSKEY_LABEL
}

/**
 * otto/mamoru#489: renames the passkey in the user's password manager to the short account address
 * (WebAuthn signalCurrentUserDetails, where the browser has it). `userId` is the user handle: base64url. Best effort.
 */
export function labelPasskey(userId: string | null | undefined, address: string | undefined, beta = false): void {
  if (!userId || !address) return
  const signal = (PublicKeyCredential as unknown as { signalCurrentUserDetails?: (o: { rpId: string; userId: string; name: string; displayName: string }) => Promise<void> }).signalCurrentUserDetails
  if (typeof signal !== 'function') return
  const label = passkeyLabel(address, beta)
  void signal.call(PublicKeyCredential, { rpId: location.hostname, userId, name: label, displayName: label }).catch(() => undefined)
}

/** The proof assertion failed: the new passkey did not sign, so it is treated as never saved. */
export class PasskeyNotSavedError extends PasskeyError {}

/**
 * otto/mamoru#462: proof of possession. Right after create(), the new passkey (and only it) signs a server challenge
 * with user verification. An authenticator that answered create() but did not keep the key (a password manager whose
 * "save" prompt was dismissed) fails here, before any account or deposit address exists. On failure or cancel the
 * credential is discarded: the browser is told this site does not know it, where it supports that, and the caller
 * starts over with create().
 */
export async function proveOwnerPasskey(challenge: SignInChallenge, credentialId: string, notSaved: string): Promise<PossessionProof> {
  try {
    const assertion = (await navigator.credentials.get({
      publicKey: {
        challenge: fromBase64url(challenge.challenge) as BufferSource,
        allowCredentials: [{ type: 'public-key', id: fromBase64url(credentialId) as BufferSource }],
        userVerification: 'required',
        rpId: location.hostname,
        timeout: 120_000,
      },
    })) as PublicKeyCredential | null
    if (!assertion || base64url(assertion.rawId) !== credentialId) throw new Error('no assertion from the new passkey')
    const r = assertion.response as AuthenticatorAssertionResponse
    return { token: challenge.token, authenticatorData: base64url(r.authenticatorData), clientDataJSON: base64url(r.clientDataJSON), signature: base64url(r.signature) }
  } catch {
    discardCredential(credentialId)
    throw new PasskeyNotSavedError(notSaved)
  }
}

/** WebAuthn signalUnknownCredential, where the browser has it: a manager that did keep the passkey can drop it. Best effort. */
function discardCredential(credentialId: string): void {
  const signal = (PublicKeyCredential as unknown as { signalUnknownCredential?: (o: { rpId: string; credentialId: string }) => Promise<void> }).signalUnknownCredential
  if (typeof signal !== 'function') return
  void signal.call(PublicKeyCredential, { rpId: location.hostname, credentialId }).catch(() => undefined)
}
