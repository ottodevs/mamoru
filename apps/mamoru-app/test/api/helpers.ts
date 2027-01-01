import { createHash, createPrivateKey, sign, type KeyObject } from 'node:crypto'
import type { PasskeyOwner, PossessionProof, RegistrationProof, SignInChallenge } from '@mamoru/domain'
import { PASSKEY_SCALARS, passkeyPublicKey } from '../../../../packages/scenarios/webauthn/index.ts'
import { createApp, type AppOptions } from '../../src/api/app.ts'
import type { Env } from '../../src/api/env.ts'
import { memoryD1 } from './d1.ts'

export const ORIGIN = 'https://app.mamoru.lol'
export const SECRET = 'test-secret-with-at-least-thirty-two-characters'

// Public keys of the fixed test scalars a1 and a2 from packages/scenarios/webauthn (test material only).
export const PASSKEY_A: PasskeyOwner = {
  credentialId: 'dGVzdC1jcmVkZW50aWFsLWEx',
  x: '0x984225585d2285c138033d6140e3cef8b91859704e53c313f8b636ba4f967649',
  y: '0x9734144f46fd19a767a545287c4396b97b69dd38faaea8981adc1a4fed9b401e',
}
export const PASSKEY_B: PasskeyOwner = {
  credentialId: 'dGVzdC1jcmVkZW50aWFsLWEy',
  x: '0xb0c9b23dbe2da93634265119a5f60ff0e0ff38695b6214b4bc934a4fe8a43124',
  y: '0xbbdfe38eb01ecd82ffa5b6dc3d139f4c5f2bc579e8cb8ff24a317bf5f5fca859',
}

export function harness(now = () => new Date('2026-09-26T18:00:00Z'), opts: { env?: Partial<Env>; waitUntil?: (p: Promise<unknown>) => void; operatorFetch?: AppOptions['operatorFetch']; apyFetch?: AppOptions['apyFetch']; apyCache?: AppOptions['apyCache']; chainFetch?: AppOptions['chainFetch']; chainGate?: AppOptions['chainGate']; mattermostFetch?: AppOptions['mattermostFetch']; remoteRegistry?: AppOptions['remoteRegistry']; statsCache?: AppOptions['statsCache'] } = {}) {
  const db = memoryD1()
  const env: Env = { DB: db, MODE: 'production', CHAIN_ID: '8453', CORE_DRY_RUN: 'true', SESSION_SECRET: SECRET, ...opts.env }
  const app = createApp({
    now,
    ...(opts.operatorFetch ? { operatorFetch: opts.operatorFetch } : {}),
    ...(opts.apyFetch ? { apyFetch: opts.apyFetch } : {}),
    ...(opts.apyCache ? { apyCache: opts.apyCache } : {}),
    ...(opts.chainFetch ? { chainFetch: opts.chainFetch } : {}),
    ...(opts.chainGate ? { chainGate: opts.chainGate } : {}),
    ...(opts.mattermostFetch ? { mattermostFetch: opts.mattermostFetch } : {}),
    ...(opts.remoteRegistry ? { remoteRegistry: opts.remoteRegistry } : {}),
    ...(opts.statsCache ? { statsCache: opts.statsCache } : {}),
  })
  const request = (path: string, init: RequestInit & { cookie?: string } = {}) => {
    const headers = new Headers(init.headers)
    if (init.cookie) headers.set('cookie', init.cookie)
    // As the Worker runs it, for a test that waits for what is done after the answer.
    return app.request(`${ORIGIN}${path}`, { ...init, headers }, env, ...(opts.waitUntil ? [{ waitUntil: opts.waitUntil, passThroughOnException() {}, props: {} } as Parameters<typeof app.request>[3]] : []))
  }
  const post = (path: string, body: unknown, opts: { cookie?: string; origin?: string | null } = {}) => {
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (opts.origin !== null) headers.origin = opts.origin ?? ORIGIN
    return request(path, { method: 'POST', body: JSON.stringify(body), headers, cookie: opts.cookie })
  }
  return { db, env, app, request, post }
}

/** The session cookie pair (name=value) from a response. */
export function sessionCookie(res: Response): string {
  const set = res.headers.get('set-cookie')
  if (!set) throw new Error('no session cookie')
  return set.split(';')[0]!
}

export type RegistrationShape = { rpId?: string; origin?: string; type?: string; flags?: number; challenge?: string; credentialId?: string; x?: string; y?: string; alg?: number; crossOrigin?: boolean }

/**
 * What navigator.credentials.create() returns for `challenge`, as the SPA posts it: clientDataJSON and the
 * authenticatorData with the attested credential (aaguid, credential id, COSE EC2 key). `shape` bends one part of it.
 */
export function registrationProof(passkey: PasskeyOwner, challenge: SignInChallenge, shape: RegistrationShape = {}): RegistrationProof {
  const id = Buffer.from(shape.credentialId ?? passkey.credentialId, 'base64url')
  const coord = (h: string) => Buffer.from(h.slice(2), 'hex')
  // a5: map(5) { 1: 2 (EC2), 3: alg, -1: 1 (P-256), -2: x, -3: y }
  const alg = shape.alg ?? -7
  const cose = Buffer.concat([Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x20 | (-1 - alg), 0x20, 0x01, 0x21, 0x58, 0x20]), coord(shape.x ?? passkey.x), Buffer.from([0x22, 0x58, 0x20]), coord(shape.y ?? passkey.y)])
  const authenticatorData = Buffer.concat([
    createHash('sha256').update(shape.rpId ?? 'app.mamoru.lol').digest(),
    Buffer.from([shape.flags ?? 0x45, 0, 0, 0, 0]),
    Buffer.alloc(16),
    Buffer.from([id.length >> 8, id.length & 0xff]),
    id,
    cose,
  ])
  const clientDataJSON = JSON.stringify({ type: shape.type ?? 'webauthn.create', challenge: shape.challenge ?? challenge.challenge, origin: shape.origin ?? ORIGIN, crossOrigin: shape.crossOrigin ?? false })
  return { token: challenge.token, clientDataJSON: Buffer.from(clientDataJSON).toString('base64url'), authenticatorData: authenticatorData.toString('base64url') }
}

type Harness = ReturnType<typeof harness>

/** Private keys of the test passkeys by credential id, so the helpers can answer navigator.credentials.get for them. */
const SIGNERS = new Map<string, KeyObject | CryptoKey>()

/** Lets `register` sign the proof-of-possession assertion for this passkey (otto/mamoru#462). */
export function holdKey(passkey: PasskeyOwner, key: KeyObject | CryptoKey): void {
  SIGNERS.set(passkey.credentialId, key)
}

/** The P-256 private key of a test passkey scalar, for `holdKey`. */
export function scalarKey(scalar: `0x${string}`): KeyObject {
  const { x, y } = passkeyPublicKey(scalar)
  const b64 = (v: bigint) => Buffer.from(v.toString(16).padStart(64, '0'), 'hex').toString('base64url')
  return createPrivateKey({ key: { kty: 'EC', crv: 'P-256', d: Buffer.from(scalar.slice(2), 'hex').toString('base64url'), x: b64(x), y: b64(y) }, format: 'jwk' })
}
holdKey(PASSKEY_A, scalarKey(PASSKEY_SCALARS.a1))
holdKey(PASSKEY_B, scalarKey(PASSKEY_SCALARS.a2))

export type PossessionShape = { rpId?: string; origin?: string; type?: string; flags?: number; challenge?: string; key?: KeyObject | CryptoKey }

/** What navigator.credentials.get() returns when the new passkey signs `challenge`: UP and UV set, counter 0. DER signature. */
export async function possessionProof(passkey: PasskeyOwner, challenge: SignInChallenge, shape: PossessionShape = {}): Promise<PossessionProof> {
  const key = shape.key ?? SIGNERS.get(passkey.credentialId)
  if (!key) throw new Error(`no test key for ${passkey.credentialId}`)
  const authenticatorData = Buffer.concat([createHash('sha256').update(shape.rpId ?? 'app.mamoru.lol').digest(), Buffer.from([shape.flags ?? 0x05, 0, 0, 0, 0])])
  const clientDataJSON = Buffer.from(JSON.stringify({ type: shape.type ?? 'webauthn.get', challenge: shape.challenge ?? challenge.challenge, origin: shape.origin ?? ORIGIN, crossOrigin: false }))
  const signed = Buffer.concat([authenticatorData, createHash('sha256').update(clientDataJSON).digest()])
  let signature: Buffer
  if (key instanceof CryptoKey) {
    const raw = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, signed))
    signature = rawToDer(raw)
  } else signature = sign('sha256', signed, key)
  return { token: challenge.token, authenticatorData: authenticatorData.toString('base64url'), clientDataJSON: clientDataJSON.toString('base64url'), signature: signature.toString('base64url') }
}

function rawToDer(raw: Uint8Array): Buffer {
  const int = (b: Buffer) => {
    while (b.length > 1 && b[0] === 0 && !(b[1]! & 0x80)) b = b.subarray(1)
    if (b[0]! & 0x80) b = Buffer.concat([Buffer.from([0]), b])
    return Buffer.concat([Buffer.from([0x02, b.length]), b])
  }
  const body = Buffer.concat([int(Buffer.from(raw.subarray(0, 32))), int(Buffer.from(raw.subarray(32)))])
  return Buffer.concat([Buffer.from([0x30, body.length]), body])
}

/**
 * Onboarding as the SPA does it: a registration challenge and a possession challenge, the passkey with the proof of
 * the first, and the new passkey's assertion over the second. `possession: null` sends none (an old client, or a
 * passkey that was dropped right after create()).
 */
export async function register(
  h: Harness,
  passkey: PasskeyOwner,
  opts: { cookie?: string; shape?: RegistrationShape; ip?: string; possession?: PossessionShape | null; body?: (b: Record<string, unknown>) => Record<string, unknown> } = {},
): Promise<Response> {
  const challenge = (await (await h.post('/api/onboarding/challenge', {})).json()) as SignInChallenge
  const possess = (await (await h.post('/api/onboarding/possession-challenge', {})).json()) as SignInChallenge
  const headers: Record<string, string> = { 'content-type': 'application/json', origin: ORIGIN, ...(opts.ip ? { 'cf-connecting-ip': opts.ip } : {}) }
  let body: Record<string, unknown> = { passkey, proof: registrationProof(passkey, challenge, opts.shape) }
  if (opts.possession !== null) body.possession = SIGNERS.has(passkey.credentialId) || opts.possession?.key ? await possessionProof(passkey, possess, opts.possession ?? {}) : undefined
  if (opts.body) body = opts.body(body)
  return h.request('/api/onboarding/owner', { method: 'POST', body: JSON.stringify(body), headers, cookie: opts.cookie })
}
