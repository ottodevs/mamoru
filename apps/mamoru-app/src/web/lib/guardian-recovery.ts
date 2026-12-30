// otto/mamoru#497: the browser side of a recovery with the recovery file. The new passkey is created on this device first
// (its credential id and P-256 key); this file opens the recovery file with its password and, with the key held only inside
// that one call, signs the request text (proof that the file is here, no session needed) and the module's EIP-712 request for
// the new passkey's owner, after checking that what Mamoru prepared is exactly that request. The key is wiped when the call
// returns (recovery-file.ts), before the request leaves. No UI here: the screens follow the agreed mockup, behind /ops guardian_recovery.
import { secp256k1 } from '@noble/curves/secp256k1'
import { getAddress, hashMessage, hexToBytes, isAddress, isAddressEqual, type Hex } from 'viem'
import { RECOVERY_REQUEST_REFUSALS, type Address } from '@mamoru/domain'
import { preparedModule, preparedWaitMismatch, recoveryHash, recoveryModulePin } from '@mamoru/account/guardian'
import { registryFor } from '@mamoru/registry'
import { recoveryPasskeyOwner, recoveryRequestMessage } from '@mamoru/account/guardian/recovery'
import { parseKeystore, RecoveryFileError, withDecryptedKey, type Progress } from './recovery-file.ts'
import { base64urlDecode, isPasskeyCancel } from './passkey-sign.ts'
import { base64url } from './passkey.ts'

export type NewPasskey = { credentialId: string; x: Hex; y: Hex }

/** `rpId`: the server's, the one the new passkey is created and asked with and that its assertion is checked against. */
export type RecoveryChallenge = { account: Address; chainIds: number[]; domain: string; /** The wait the text names, in seconds. */ waitSeconds: number; rpId: string; nonce: string; issuedAt: string }

/** What the operator holds for the file to sign (POST /api/recovery/prepare). */
export type RecoveryToSign = { prepareId: string; chainId: number; safe: Address; guardian: Address; newOwner: Address; recoveryNonce: string; recoveryHash: Hex; /** otto/mamoru#615: the recovery module it is signed for, and the wait it fixes, in seconds. */ module?: Address; waitSeconds?: number; expiresAt: string }

export type RecoveryStarted = { state: 'requested'; chainId: number; safe: Address; newOwner: Address; executeAfter: string; txHash?: Hex }

type Post = (path: string, body: unknown, limitMs?: number) => Promise<unknown>
/** How long a step may take. The key is in memory while the prepare runs. */
const STEP_MS = 45_000
/** The one that sends: more than the Worker gives the operator (OPERATOR_TIMEOUT_MS), so its own answer comes first. */
const REQUEST_MS = 120_000

/** The new passkey's assertion, every field base64url as navigator.credentials.get returns it, with the id it answered with. */
export type NewPasskeyAssertion = { credentialId: string; authenticatorData: string; clientDataJSON: string; signature: string }

/**
 * The new passkey signs the Worker's nonce (its 32 bytes are the WebAuthn challenge, user verified): the proof that the
 * key just created is held by an authenticator before it is ever made an owner, and the id that authenticator answers to.
 */
export async function assertNewPasskey(credentialId: string, nonce: string, rpId: string): Promise<NewPasskeyAssertion> {
  const creds = (globalThis as { navigator?: { credentials?: CredentialsContainer } }).navigator?.credentials
  if (typeof PublicKeyCredential === 'undefined' || !creds) throw new RecoveryRequestError('PASSKEY_UNSUPPORTED', 'This browser does not support passkeys.')
  let got: PublicKeyCredential | null
  try {
    got = (await creds.get({
      publicKey: { challenge: base64urlDecode(nonce) as BufferSource, allowCredentials: [{ type: 'public-key', id: base64urlDecode(credentialId) as BufferSource }], userVerification: 'required', rpId, timeout: 60_000 },
    })) as PublicKeyCredential | null
  } catch (e) {
    if (isPasskeyCancel(e)) throw new RecoveryRequestError('PASSKEY_CANCELLED', 'The new passkey was not used. Try again.')
    throw new RecoveryRequestError('PASSKEY_FAILED', 'The new passkey could not sign. Try again.')
  }
  if (!got) throw new RecoveryRequestError('PASSKEY_FAILED', 'No passkey signature was returned. Try again.')
  const r = got.response as AuthenticatorAssertionResponse
  return { credentialId: base64url(got.rawId), authenticatorData: base64url(r.authenticatorData), clientDataJSON: base64url(r.clientDataJSON), signature: base64url(r.signature) }
}

/** A recovery step the server refused, with its code. `status`: of its answer; none when there was none. */
export class RecoveryRequestError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status?: number,
  ) {
    super(message)
    this.name = 'RecoveryRequestError'
  }
}

/** No answer, or one of a gateway in between: only for a step that sends nothing (`request` tells it apart). */
const unavailable = (status?: number) => new RecoveryRequestError('RECOVERY_UNAVAILABLE', 'Mamoru did not answer. Nothing was sent.', status)

export const post: Post = async (path, body, limitMs = STEP_MS) => {
  let res: Response
  try {
    res = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), credentials: 'same-origin', signal: AbortSignal.timeout(limitMs) })
  } catch {
    throw unavailable()
  }
  const data = (await res.json().catch(() => null)) as { error?: string; code?: string } | null
  if (!res.ok) throw data?.code || res.status < 500 ? new RecoveryRequestError(data?.code ?? `HTTP_${res.status}`, data?.error ?? 'The recovery could not be started.', res.status) : unavailable(res.status)
  if (data === null) throw unavailable()
  return data
}

/**
 * The one step that sends. Anything but a refusal by one of our own codes is "maybe", a 4xx of whatever is in between too: the
 * request may have left, and saying that nothing was sent would have it asked for again.
 */
async function request(send: Post, body: unknown, asked: Pick<RecoveryStarted, 'chainId' | 'safe' | 'newOwner'>): Promise<RecoveryStarted> {
  const unknown = () => new RecoveryRequestError('RECOVERY_UNKNOWN', 'The answer was lost. The recovery may have started.')
  let r: Partial<RecoveryStarted> | null
  try {
    r = (await send('/api/recovery/request', body, REQUEST_MS)) as Partial<RecoveryStarted> | null
  } catch (e) {
    if (e instanceof RecoveryRequestError && e.status !== undefined && e.status >= 400 && e.status < 500 && RECOVERY_REQUEST_REFUSALS.includes(e.code)) throw e
    throw unknown()
  }
  const same = (a: unknown, b: Address) => typeof a === 'string' && isAddress(a, { strict: false }) && isAddressEqual(a, b)
  if (r?.state !== 'requested' || typeof r.executeAfter !== 'string' || !/^[1-9][0-9]{0,11}$/.test(r.executeAfter)) throw unknown()
  // Of another Safe, network or passkey: it says nothing of this one.
  if (r.chainId !== asked.chainId || !same(r.safe, asked.safe) || !same(r.newOwner, asked.newOwner)) throw unknown()
  return r as RecoveryStarted
}

/** 65 bytes r ‖ s ‖ v (27/28) over a 32-byte digest, with the key `recovery-file.ts` hands over. */
function signDigest(key: Uint8Array, digest: Hex): Hex {
  const sig = secp256k1.sign(hexToBytes(digest), key)
  return `0x${sig.r.toString(16).padStart(64, '0')}${sig.s.toString(16).padStart(64, '0')}${(27 + sig.recovery).toString(16)}` as Hex
}

/**
 * The prepared request is exactly the one asked for: this account, one of the challenge's chains, this file, this
 * passkey's owner, on a module whose wait is the one the signed text said, and a hash this browser computes itself. Throws when
 * it is not; the request is not signed then.
 */
export function checkPrepared(t: RecoveryToSign, c: RecoveryChallenge, guardian: Address, newOwner: Address): void {
  const registry = c.chainIds.includes(t.chainId) ? registryFor(t.chainId) : null
  const module = registry && preparedModule(t.module, registry)
  const ok =
    !!module &&
    c.waitSeconds === recoveryModulePin(module, registry)!.waitSeconds &&
    !preparedWaitMismatch(t, registry) &&
    isAddressEqual(t.safe, c.account) &&
    isAddressEqual(t.guardian, guardian) &&
    isAddressEqual(t.newOwner, newOwner) &&
    /^[0-9]{1,30}$/.test(t.recoveryNonce) &&
    recoveryHash({ chainId: t.chainId, safe: c.account, newOwners: [newOwner], nonce: BigInt(t.recoveryNonce), module }).toLowerCase() === t.recoveryHash.toLowerCase()
  if (!ok) throw new RecoveryRequestError('BUILD_MISMATCH', 'Mamoru prepared something other than this recovery. The request was not signed.')
}

export const askChallenge = async (account: Address, send: Post = post): Promise<RecoveryChallenge> => (await send('/api/recovery/challenge', { account })) as RecoveryChallenge

/**
 * Starts the recovery of `account` with the recovery file, for the new passkey. Opens the file here once; the wait
 * starts when this returns. `host` is the site the browser is on: a challenge for another site is refused. `challenge`: one
 * asked for before, so the prompt comes straight from the tap. `preparing`: it is used from here on. `sending`: its nonce, by
 * which how it stands is asked for afterwards, given right before the request leaves; the key is gone by then.
 */
export async function startRecoveryWithFile(opts: { challenge?: RecoveryChallenge; preparing?: () => void; sending?: (attempt: string) => void; account: Address; file: unknown; password: string; newPasskey: NewPasskey; host?: string; post?: Post; assert?: (credentialId: string, nonce: string, rpId: string) => Promise<NewPasskeyAssertion> } & Progress): Promise<RecoveryStarted & { attempt: string; waitSeconds: number }> {
  const send = opts.post ?? post
  const assert = opts.assert ?? assertNewPasskey
  const ks = parseKeystore(opts.file)
  if (!ks.address) throw new RecoveryFileError('not-a-keystore', 'This file does not name its address.')
  const guardian = getAddress(`0x${ks.address.replace(/^0x/i, '')}`) as Address
  const newOwner = recoveryPasskeyOwner(BigInt(opts.newPasskey.x), BigInt(opts.newPasskey.y)).address
  const c = opts.challenge ?? (await askChallenge(opts.account, send))
  const host = opts.host ?? (globalThis as { location?: { host?: string } }).location?.host
  if (!host || c.domain !== host || !isAddressEqual(c.account, opts.account)) throw new RecoveryRequestError('BUILD_MISMATCH', 'The recovery request names another site or account. Nothing was signed.')
  const message = recoveryRequestMessage({ domain: c.domain, account: c.account, guardian, newOwner, chainIds: c.chainIds, waitSeconds: c.waitSeconds, nonce: c.nonce, issuedAt: c.issuedAt })
  // The new passkey signs the nonce first (one prompt), so the file is opened only for a passkey that works.
  const assertion = await assert(opts.newPasskey.credentialId, c.nonce, c.rpId)
  const signed = await withDecryptedKey(
    opts.file,
    opts.password,
    async (key) => {
      const proof = { message, signature: signDigest(key, hashMessage(message)) }
      opts.preparing?.()
      const t = (await send('/api/recovery/prepare', { account: c.account, nonce: c.nonce, guardian, newPasskey: { ...opts.newPasskey, assertion }, proof })) as RecoveryToSign
      checkPrepared(t, c, guardian, newOwner)
      return { chainId: t.chainId, prepareId: t.prepareId, signature: signDigest(key, t.recoveryHash) }
    },
    opts,
  )
  opts.sending?.(c.nonce)
  const { chainId, ...body } = signed
  return { ...(await request(send, { account: c.account, nonce: c.nonce, ...body }, { chainId, safe: c.account, newOwner })), attempt: c.nonce, waitSeconds: c.waitSeconds }
}
