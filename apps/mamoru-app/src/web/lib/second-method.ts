// otto/mamoru#495: the browser side of a new account's second way in (owner's rule, 7 Dec 2026): no account and no
// deposit address until the passkey has a second method. The recovery file (guardian with a 7-day wait, #512) is offered
// first; the owner's own wallet (a second owner) otherwise. Each one signs the server's text naming the Safe it will have,
// then the registered passkey signs the same choice (#498 audit P1-1), and the account is created with the terms and
// risks of the landing accepted in the same step.
import { getAddress, isAddressEqual, type EIP1193Provider } from 'viem'
import { TERMS_VERSION, type Address, type OwnerPending, type OwnerResponse, type SecondMethodChallenge, type SecondMethodKind } from '@mamoru/domain'
import type { ApiClient } from '../api/client.ts'
import { parseKeystore, type Progress } from './recovery-file.ts'
import { recoveryFileProof, walletProof } from './backup-owner.ts'
import { base64url } from './passkey.ts'
import { base64urlDecode } from './passkey-sign.ts'

type Api = Pick<ApiClient, 'secondMethodChallenge' | 'secondMethod'>
type Proof = { kind: SecondMethodKind; address: Address; message: string; signature: `0x${string}` }

export class SecondMethodError extends Error {
  constructor(
    readonly code: 'PASSKEY_CANCELLED' | 'PASSKEY_MISSING' | 'WRONG_TEXT' | 'NO_ADDRESS',
    message: string,
  ) {
    super(message)
    this.name = 'SecondMethodError'
  }
}

export const secondMethodErrors = {
  passkeyCancelled: 'Your passkey did not approve. Try again.',
  passkeyMissing: 'This device does not have the passkey you just made. Start again.',
  wrongText: 'Mamoru asked to sign something unexpected. Nothing was created. Try again.',
  noAddress: 'This file does not name its address. Pick the recovery file Mamoru made.',
}

/**
 * The registered passkey signs `challenge` (the server's binding of this second method). Only that credential is asked,
 * user verification required. A cancel never discards the passkey (unlike the possession proof right after create()).
 */
export async function bindWithPasskey(challenge: string, credentialId: string): Promise<{ authenticatorData: string; clientDataJSON: string; signature: string }> {
  let got: PublicKeyCredential | null
  try {
    got = (await navigator.credentials.get({
      publicKey: { challenge: base64urlDecode(challenge) as BufferSource, allowCredentials: [{ type: 'public-key', id: base64urlDecode(credentialId) as BufferSource }], userVerification: 'required', rpId: location.hostname, timeout: 120_000 },
    })) as PublicKeyCredential | null
  } catch (e) {
    if (e instanceof DOMException && (e.name === 'NotAllowedError' || e.name === 'AbortError')) throw new SecondMethodError('PASSKEY_CANCELLED', secondMethodErrors.passkeyCancelled)
    throw e
  }
  if (!got || base64url(got.rawId) !== credentialId) throw new SecondMethodError('PASSKEY_MISSING', secondMethodErrors.passkeyMissing)
  const r = got.response as AuthenticatorAssertionResponse
  return { authenticatorData: base64url(r.authenticatorData), clientDataJSON: base64url(r.clientDataJSON), signature: base64url(r.signature) }
}

/** A second method proven and waiting for the passkey's tap: the challenge it answered and its signature. */
export type ReadySecondMethod = { ch: SecondMethodChallenge; proof: Proof }

/**
 * The challenge for this second method and its signature (`sign`). The text the method signs must be the server's,
 * word for word; anything else stops here, before the passkey is ever asked.
 */
export async function prepareSecondMethod(api: Api, kind: SecondMethodKind, address: Address, sign: (c: SecondMethodChallenge) => Promise<Proof>): Promise<ReadySecondMethod> {
  const ch = await api.secondMethodChallenge({ address, kind })
  const proof = await sign(ch)
  if (proof.kind !== kind || proof.message !== ch.message || !isAddressEqual(proof.address, address)) throw new SecondMethodError('WRONG_TEXT', secondMethodErrors.wrongText)
  return { ch, proof }
}

/**
 * The registered passkey binds the prepared method and the account is created. Called from the owner's tap: the passkey
 * prompt runs from that gesture (WebKit), not after the file's decryption or the wallet's signature.
 */
export async function completeSecondMethod(api: Api, credentialId: string, ready: ReadySecondMethod, bind: typeof bindWithPasskey = bindWithPasskey): Promise<OwnerResponse> {
  const passkey = await bind(ready.ch.passkeyChallenge, credentialId)
  const p = ready.proof
  return api.secondMethod({ token: ready.ch.token, proof: { kind: p.kind, address: p.address, message: p.message, signature: p.signature }, passkey, acceptedTerms: TERMS_VERSION })
}

/** True once the prepared challenge (and its token) has expired: prepare again. */
export const readyExpired = (r: ReadySecondMethod, now = Date.now()) => Date.parse(r.ch.expiresAt) - 15_000 <= now

/** The address a recovery file names (keystore v3 `address`), checksummed. */
export function fileAddress(file: unknown): Address {
  const ks = parseKeystore(file)
  if (!ks.address) throw new SecondMethodError('NO_ADDRESS', secondMethodErrors.noAddress)
  return getAddress(`0x${ks.address.replace(/^0x/i, '')}`)
}

/**
 * The recovery file as the guardian: proven from the file the owner picked again after saving it (#498 audit P2: never
 * from a copy in memory), opened with the password typed again.
 */
export function prepareWithFile(api: Api, file: unknown, password: string, opts: Progress = {}): Promise<ReadySecondMethod> {
  const address = fileAddress(file)
  return prepareSecondMethod(api, 'recovery-file', address, async (c) => (await recoveryFileProof(file, password, c, opts)) as Proof)
}

/** The owner's own wallet as the second owner: it shares its address and signs the server's text (personal_sign). */
export async function prepareWithWallet(api: Api, provider: EIP1193Provider): Promise<ReadySecondMethod> {
  const [first] = await provider.request({ method: 'eth_requestAccounts' })
  if (!first) throw new Error('The wallet shared no address.')
  const address = getAddress(first)
  return prepareSecondMethod(api, 'wallet', address, async (c) => (await walletProof(provider, c)) as Proof)
}

/** True for the 202 answer of POST /owner (the passkey waits for its second way in). */
export const isPending = (o: object): o is OwnerPending => 'pending' in o && (o as { pending?: unknown }).pending === true
