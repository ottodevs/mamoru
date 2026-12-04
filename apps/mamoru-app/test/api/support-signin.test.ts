import { describe, expect, test } from 'bun:test'
import type { OwnerResponse, PasskeyOwner, SessionView, SignInChallenge, SupportSignInChallenge, SupportSignInRequest } from '@mamoru/domain'
import { LINK_MAX_ATTEMPTS, linkHash } from '../../src/api/auth/support-link.ts'
import { SIGNIN_LIMITS } from '../../src/api/auth/rate-limit.ts'
import { harness, holdKey, register, sessionCookie, ORIGIN } from './helpers.ts'

// otto/mamoru#488: one-time support link that asks the browser for the account's stored credential id only.

const RP_ID = 'app.mamoru.lol'
const BETA = 'https://beta.mamoru.lol'
const enc = new TextEncoder()
const b64url = (b: Uint8Array) => Buffer.from(b).toString('base64url')
const hex = (b: Uint8Array) => `0x${Buffer.from(b).toString('hex')}` as const
const sha256 = async (d: Uint8Array | string) => new Uint8Array(await crypto.subtle.digest('SHA-256', typeof d === 'string' ? enc.encode(d) : (d as Uint8Array<ArrayBuffer>)))

function der(r: bigint, s: bigint): Uint8Array {
  const int = (v: bigint) => {
    let b = Buffer.from(v.toString(16).padStart(64, '0'), 'hex')
    while (b.length > 1 && b[0] === 0 && !(b[1]! & 0x80)) b = b.subarray(1)
    if (b[0]! & 0x80) b = Buffer.concat([Buffer.from([0]), b])
    return Buffer.concat([Buffer.from([0x02, b.length]), b])
  }
  const body = Buffer.concat([int(r), int(s)])
  return Buffer.concat([Buffer.from([0x30, body.length]), body])
}

type Authenticator = { owner: PasskeyOwner; key: CryptoKey }

/** A software authenticator. A security key's non-resident credential id is long: 64 bytes here. */
async function authenticator(idBytes = 64): Promise<Authenticator> {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey)
  const coord = (v: string) => hex(Buffer.from(v, 'base64url'))
  const owner = { credentialId: b64url(crypto.getRandomValues(new Uint8Array(idBytes))), x: coord(jwk.x!), y: coord(jwk.y!) }
  holdKey(owner, pair.privateKey)
  return { owner, key: pair.privateKey }
}

type Shape = { rpId?: string; origin?: string; challenge?: string; signCount?: number; credentialId?: string; flags?: number }

async function assertion(a: Authenticator, link: string, c: SignInChallenge, shape: Shape = {}): Promise<SupportSignInRequest> {
  const authenticatorData = new Uint8Array(37)
  authenticatorData.set(await sha256(shape.rpId ?? RP_ID))
  authenticatorData[32] = shape.flags ?? 0x05
  new DataView(authenticatorData.buffer).setUint32(33, shape.signCount ?? 0)
  const clientDataJSON = enc.encode(JSON.stringify({ type: 'webauthn.get', challenge: shape.challenge ?? c.challenge, origin: shape.origin ?? ORIGIN, crossOrigin: false }))
  const signed = Buffer.concat([authenticatorData, await sha256(clientDataJSON)])
  const raw = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, a.key, signed))
  return {
    link,
    token: c.token,
    credentialId: shape.credentialId ?? a.owner.credentialId,
    authenticatorData: b64url(authenticatorData),
    clientDataJSON: b64url(clientDataJSON),
    signature: b64url(der(BigInt(hex(raw.subarray(0, 32))), BigInt(hex(raw.subarray(32))))),
  }
}

type H = ReturnType<typeof harness>
const NOW = new Date('2026-12-02T10:00:00Z')
const unix = (d: Date) => Math.floor(d.getTime() / 1000)
const FAILED = { error: 'Sign-in failed.', code: 'AUTH_SIGNIN_FAILED' }
const INVALID = { error: 'This sign-in link has expired or was already used.', code: 'AUTH_LINK_INVALID' }

async function onboard(h: H, a: Authenticator): Promise<OwnerResponse> {
  const res = await register(h, a.owner)
  expect(res.status).toBe(201)
  return (await res.json()) as OwnerResponse
}

/** What /ops does: a random token, its hash in D1. */
async function issue(h: H, accountKey: string, opts: { created?: number; ttl?: number } = {}): Promise<string> {
  const token = b64url(crypto.getRandomValues(new Uint8Array(32)))
  const created = opts.created ?? unix(NOW)
  h.db.raw.query('INSERT INTO support_signin_links (token_hash, account_key, created_at, expires_at) VALUES (?, ?, ?, ?)').run(await linkHash(token), accountKey, created, created + (opts.ttl ?? 30 * 60))
  return token
}

const headers = (ip: string, origin = ORIGIN) => ({ 'content-type': 'application/json', origin, 'cf-connecting-ip': ip })
const call = (h: H, path: string, body: unknown, ip = '203.0.113.9', origin = ORIGIN) =>
  h.app.request(`${origin}${path}`, { method: 'POST', body: JSON.stringify(body), headers: headers(ip, origin) }, h.env)
const challengeFor = (h: H, link: unknown, ip?: string, origin?: string) => call(h, '/api/auth/support/challenge', { link }, ip, origin)
const signIn = (h: H, body: unknown, ip?: string, origin?: string) => call(h, '/api/auth/support/signin', body, ip, origin)

async function ready(h: H, link: string, origin?: string): Promise<SupportSignInChallenge> {
  const res = await challengeFor(h, link, undefined, origin)
  expect(res.status).toBe(200)
  return (await res.json()) as SupportSignInChallenge
}
async function expectRefused(res: Response) {
  expect(res.status).toBe(401)
  expect(res.headers.get('set-cookie')).toBeNull()
  expect((await res.json()) as unknown).toEqual(FAILED)
}
async function expectInvalid(res: Response) {
  expect(res.status).toBe(404)
  expect((await res.json()) as unknown).toEqual(INVALID)
}
const linkRow = async (h: H, link: string) => h.db.raw.query('SELECT used_at, attempts FROM support_signin_links WHERE token_hash = ?').get(await linkHash(link)) as { used_at: number | null; attempts: number }

describe('support sign-in link', () => {
  test('asks for the stored credential only, verifies it like a sign-in, opens the same session, and is spent', async () => {
    const h = harness(() => NOW)
    const a = await authenticator()
    const owner = await onboard(h, a)
    const link = await issue(h, owner.accountKey)

    const c = await ready(h, link)
    expect(c.credentialId).toBe(a.owner.credentialId)
    expect(c.rpId).toBe(RP_ID)
    expect(c.transports).toBeUndefined()
    // Nothing about the account but the credential id.
    expect(Object.keys(c).sort()).toEqual(['challenge', 'credentialId', 'expiresAt', 'rpId', 'token'])

    // A security key counts its signatures.
    const res = await signIn(h, await assertion(a, link, c, { signCount: 7 }))
    expect(res.status).toBe(200)
    const view = (await res.json()) as SessionView
    expect(view.accountKey).toBe(owner.accountKey)
    const session = await h.request('/api/session', { cookie: sessionCookie(res) })
    expect(((await session.json()) as SessionView).accountKey).toBe(owner.accountKey)
    expect(await linkRow(h, link)).toEqual({ used_at: unix(NOW), attempts: 0 })
    expect(h.db.raw.query('SELECT passkey_sign_count AS n, passkey_verified_at AS v FROM accounts WHERE account_key = ?').get(owner.accountKey)).toEqual({ n: 7, v: NOW.toISOString() })

    // Single use: the link is gone for a new challenge, and the same assertion is not accepted twice.
    await expectInvalid(await challengeFor(h, link))
    await expectRefused(await signIn(h, await assertion(a, link, c, { signCount: 8 })))
  })

  test('a link that is unknown, malformed, expired, issued for too long or for the future does not open', async () => {
    const h = harness(() => NOW)
    const a = await authenticator()
    const owner = await onboard(h, a)
    await expectInvalid(await challengeFor(h, b64url(crypto.getRandomValues(new Uint8Array(32)))))
    await expectInvalid(await challengeFor(h, 'short'))
    await expectInvalid(await challengeFor(h, 42))
    await expectInvalid(await challengeFor(h, await issue(h, owner.accountKey, { created: unix(NOW) - 31 * 60 })))
    await expectInvalid(await challengeFor(h, await issue(h, owner.accountKey, { created: unix(NOW) + 60 })))
    // The table refuses a link that lasts more than an hour.
    expect(() => h.db.raw.query('INSERT INTO support_signin_links (token_hash, account_key, created_at, expires_at) VALUES (?, ?, ?, ?)').run('a'.repeat(64), owner.accountKey, unix(NOW), unix(NOW) + 3601)).toThrow()
    expect(() => h.db.raw.query('INSERT INTO support_signin_links (token_hash, account_key, created_at, expires_at) VALUES (?, ?, ?, ?)').run('raw-token', owner.accountKey, unix(NOW), unix(NOW) + 60)).toThrow()
  })

  test('a link that expires between the challenge and the signature does not sign in', async () => {
    let now = NOW
    const h = harness(() => now)
    const a = await authenticator()
    const owner = await onboard(h, a)
    const link = await issue(h, owner.accountKey, { ttl: 60 })
    const c = await ready(h, link)
    now = new Date(NOW.getTime() + 61_000)
    await expectRefused(await signIn(h, await assertion(a, link, c)))
  })

  test('only the link account passkey signs in: another passkey, even one that owns an account, is refused and counted', async () => {
    const h = harness(() => NOW)
    const a = await authenticator()
    const other = await authenticator()
    const owner = await onboard(h, a)
    await onboard(h, other)
    const link = await issue(h, owner.accountKey)
    for (let i = 0; i < LINK_MAX_ATTEMPTS; i++) {
      const c = await ready(h, link)
      await expectRefused(await signIn(h, await assertion(other, link, c)))
    }
    expect((await linkRow(h, link)).attempts).toBe(LINK_MAX_ATTEMPTS)
    // Out of attempts: the link is dead, also for its own passkey.
    await expectInvalid(await challengeFor(h, link))
  })

  test('the claimed credential must be the stored one, and a wrong key under the right id is refused', async () => {
    const h = harness(() => NOW)
    const a = await authenticator()
    const owner = await onboard(h, a)
    const link = await issue(h, owner.accountKey)
    const impostor = { owner: a.owner, key: (await authenticator()).key }
    await expectRefused(await signIn(h, await assertion(impostor, link, await ready(h, link))))
    await expectRefused(await signIn(h, await assertion(a, link, await ready(h, link), { credentialId: b64url(crypto.getRandomValues(new Uint8Array(64))) })))
    expect((await linkRow(h, link)).attempts).toBe(2)
    // User verification stays required, as in the normal sign-in.
    await expectRefused(await signIn(h, await assertion(a, link, await ready(h, link), { flags: 0x01 })))
    expect((await signIn(h, await assertion(a, link, await ready(h, link)))).status).toBe(200)
  })

  test('challenges are bound to their link and purpose: a sign-in challenge or another link’s challenge is refused', async () => {
    const h = harness(() => NOW)
    const a = await authenticator()
    const owner = await onboard(h, a)
    const link = await issue(h, owner.accountKey)
    const second = await issue(h, owner.accountKey)
    const normal = (await (await h.post('/api/auth/challenge', {})).json()) as SignInChallenge
    await expectRefused(await signIn(h, await assertion(a, link, normal)))
    await expectRefused(await signIn(h, await assertion(a, link, await ready(h, second))))
    // A support challenge does not pass at the normal sign-in either.
    const c = await ready(h, link)
    const { link: _l, ...plain } = await assertion(a, link, c)
    expect((await h.request('/api/auth/signin', { method: 'POST', body: JSON.stringify(plain), headers: headers('203.0.113.9') })).status).toBe(401)
  })

  test('a link works only on the host its account was created on (RP ID)', async () => {
    const h = harness(() => NOW)
    const a = await authenticator()
    const owner = await onboard(h, a)
    h.db.raw.query("UPDATE accounts SET env = 'beta' WHERE account_key = ?").run(owner.accountKey)
    const link = await issue(h, owner.accountKey)
    await expectInvalid(await challengeFor(h, link))
    const c = await ready(h, link, BETA)
    expect(c.rpId).toBe('beta.mamoru.lol')
    // An assertion made for app.mamoru.lol does not pass on beta.
    await expectRefused(await signIn(h, await assertion(a, link, c, { rpId: RP_ID, origin: BETA }), undefined, BETA))
    const ok = await signIn(h, await assertion(a, link, await ready(h, link, BETA), { rpId: 'beta.mamoru.lol', origin: BETA }), undefined, BETA)
    expect(ok.status).toBe(200)
  })

  test('both routes count in the sign-in bucket of the IP', async () => {
    const h = harness(() => NOW)
    const a = await authenticator()
    const owner = await onboard(h, a)
    const link = await issue(h, owner.accountKey)
    for (let i = 0; i < SIGNIN_LIMITS.perIp; i++) expect((await challengeFor(h, link, '198.51.100.4')).status).toBe(200)
    expect((await challengeFor(h, link, '198.51.100.4')).status).toBe(429)
    expect((await signIn(h, {}, '198.51.100.4')).status).toBe(429)
    expect((await challengeFor(h, link, '198.51.100.5')).status).toBe(200)
  })

  test('before the migration every link reads as expired', async () => {
    const h = harness(() => NOW)
    h.db.raw.exec('DROP TABLE support_signin_links')
    await expectInvalid(await challengeFor(h, b64url(crypto.getRandomValues(new Uint8Array(32)))))
  })

  test('refuses another site (origin check) before anything else', async () => {
    const h = harness(() => NOW)
    const res = await h.app.request(`${ORIGIN}/api/auth/support/challenge`, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json', origin: 'https://evil.example' } }, h.env)
    expect(res.status).toBe(403)
  })

  // otto/mamoru#497: an unused link issued before a recovery bound a new passkey does not sign the replaced passkey in.
  test('a passkey a recovery replaced does not sign in through a support link either', async () => {
    const h = harness(() => NOW)
    const a = await authenticator()
    const owner = await onboard(h, a)
    const link = await issue(h, owner.accountKey)
    const c = await ready(h, link)
    // The account was recovered to another passkey (its binding recorded).
    h.db.raw.query(`INSERT INTO guardian_recovery_challenges (nonce, account_key, issued_at, expires_at, used_at, new_owner, credential_id, passkey_x, passkey_y, bound_at) VALUES (?, ?, 'x', 0, 1, ?, 'cmVjb3ZlcmVkLWNyZWRlbnRpYWwtaWQ', '0x01', '0x02', ?)`).run('v'.repeat(43), owner.accountKey, '0x00000000000000000000000000000000000000aa', NOW.toISOString())
    await expectRefused(await signIn(h, await assertion(a, link, c)))
  })
})
