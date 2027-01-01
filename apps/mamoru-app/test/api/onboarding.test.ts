import { describe, expect, test } from 'bun:test'
import { getAddress } from 'viem'
import type { AppConfig, OwnerResponse, SessionView, SignInChallenge } from '@mamoru/domain'
import { PRODUCTION_BANNER } from '@mamoru/domain'
import { baseRegistry, address } from '@mamoru/registry'
import { accountSetup, counterfactualAddress, type RecoveryKit } from '@mamoru/account/recovery'
import { counterfactualAccount, passkeySigner, saltNonceOf } from '../../src/api/onboarding/account.ts'
import { isP256Point } from '../../src/api/onboarding/passkey.ts'
import { harness, possessionProof, register, registrationProof, PASSKEY_A, PASSKEY_B, sessionCookie, type RegistrationShape } from './helpers.ts'
import { ONBOARDING_PER_IP } from '../../src/api/auth/rate-limit.ts'
import { coseKeyMap } from '../../src/api/auth/registration.ts'
import { signinEnvHint } from '../../src/api/ops-flags.ts'
import type { Db } from '../../src/api/env.ts'

async function onboard(h: ReturnType<typeof harness>, passkey = PASSKEY_A) {
  const res = await register(h, passkey)
  expect(res.status).toBe(201)
  return { cookie: sessionCookie(res), owner: (await res.json()) as OwnerResponse }
}

describe('config', () => {
  test('production on Base, dry run, funds gate closed, fixed banner', async () => {
    const res = await harness().request('/api/config')
    expect(res.status).toBe(200)
    expect((await res.json()) as AppConfig).toEqual({
      mode: 'production', chainId: 8453, banner: { kind: 'simulation', text: PRODUCTION_BANNER }, fundsGate: 'closed', dryRun: true,
      chainReads: { 1: { addresses: 2, domains: 2 }, 143: { addresses: 0, domains: 0 }, 8453: { addresses: 0, domains: 0 } },
    })
  })

  test('otto/mamoru#613: how many RPC addresses two answers can come from, as they are used, and nothing else of them', async () => {
    const h = harness()
    const env = {
      ...h.env,
      // Not https, twice the same, a fourth one: none of them is asked.
      BASE_RPC_URLS: 'https://base.one.test/key-1, http://two.test/rpc https://base.one.test/key-1,https://eu.one.test/key-2,https://three.test/x,https://four.test/x',
      MONAD_RPC_URLS: 'https://one.test/key-3',
      ETHEREUM_RPC_URLS: 'https://one.test/key-4',
      ETH_RPC_URL: 'https://one.test/key-4',
    }
    const body = await (await h.app.request('https://app.mamoru.lol/api/config', {}, env)).text()
    expect((JSON.parse(body) as AppConfig).chainReads).toEqual({ 1: { addresses: 1, domains: 1 }, 143: { addresses: 1, domains: 1 }, 8453: { addresses: 3, domains: 2 } })
    expect(body).not.toMatch(/\.test|key-/)
  })

  test('refuses to serve without CORE_DRY_RUN=true', async () => {
    const h = harness()
    const res = await h.app.request('https://app.mamoru.lol/api/config', {}, { ...h.env, CORE_DRY_RUN: 'false' })
    expect(res.status).toBe(500)
    expect(((await res.json()) as { code: string }).code).toBe('CONFIG_DRY_RUN_REQUIRED')
  })

  test('refuses another chain or a short session secret', async () => {
    const h = harness()
    for (const env of [{ ...h.env, CHAIN_ID: '84532' }, { ...h.env, MODE: 'lab' }, { ...h.env, SESSION_SECRET: 'short' }]) {
      const res = await h.app.request('https://app.mamoru.lol/api/config', {}, env)
      expect(((await res.json()) as { code: string }).code).toBe('CONFIG_MODE_INVALID')
    }
  })
})

describe('config: signin_env_hint (otto/mamoru#531)', () => {
  let t = 0
  const flag = (h: ReturnType<typeof harness>, enabled: 0 | 1, accounts: string | null) =>
    h.db.raw.query(`INSERT INTO ops_flag_changes (flag, enabled, author, reason, created_at, accounts) VALUES ('signin_env_hint', ?, 'ot', 'test', ?, ?)`).run(enabled, `2026-12-04T00:00:${String(t++ % 60).padStart(2, '0')}Z`, accounts)
  const hint = async (h: ReturnType<typeof harness>, host: string) => ((await (await h.app.request(`https://${host}/api/config`, {}, h.env)).json()) as AppConfig).envHint

  test('off by default: no envHint on either host', async () => {
    const h = harness()
    expect(await hint(h, 'app.mamoru.lol')).toBeUndefined()
    expect(await hint(h, 'beta.mamoru.lol')).toBeUndefined()
  })

  test('scoped by environment: prod only, beta only, both, then off', async () => {
    const h = harness()
    flag(h, 1, 'prod')
    expect(await hint(h, 'app.mamoru.lol')).toBe('prod')
    expect(await hint(h, 'beta.mamoru.lol')).toBeUndefined()
    flag(h, 1, 'beta')
    expect(await hint(h, 'app.mamoru.lol')).toBeUndefined()
    expect(await hint(h, 'beta.mamoru.lol')).toBe('beta')
    flag(h, 1, '*')
    expect(await hint(h, 'app.mamoru.lol')).toBe('prod')
    expect(await hint(h, 'beta.mamoru.lol')).toBe('beta')
    flag(h, 0, null)
    expect(await hint(h, 'app.mamoru.lol')).toBeUndefined()
  })

  test('any other host stays off, whatever the row says', async () => {
    const h = harness()
    flag(h, 1, '*')
    expect(await hint(h, 'mamoru-app.example.workers.dev')).toBeUndefined()
  })

  test('a broken flags read answers off and the config still serves', async () => {
    const h = harness()
    h.db.raw.exec('DROP TABLE ops_flag_changes')
    const res = await h.app.request('https://app.mamoru.lol/api/config', {}, h.env)
    expect(res.status).toBe(200)
    expect(((await res.json()) as AppConfig).envHint).toBeUndefined()
  })

  test('a D1 that throws or hangs answers off', async () => {
    const throwing = { prepare: () => { throw new Error('D1_ERROR: network lost') } } as unknown as Db
    expect(await signinEnvHint(throwing, 'prod')).toBe(false)
    let asked = 0
    const hanging = { prepare: () => ({ all: () => { asked++; return new Promise(() => {}) } }) } as unknown as Db
    const t0 = Date.now()
    expect(await signinEnvHint(hanging, 'prod', 50)).toBe(false)
    // The read was made and the timer ended it, not an error from a stub that did not match the call.
    expect(asked).toBe(1)
    expect(Date.now() - t0).toBeGreaterThanOrEqual(45)
  })
})

describe('config: recovery (otto/mamoru#613)', () => {
  test('the link of the sign-in card: only while the flag is on for everyone (on beta, for every account of beta), never without the second passkey', async () => {
    const h = harness()
    let t = 0
    const flag = (name: string, enabled: 0 | 1, accounts: string | null) => h.db.raw.query("INSERT INTO ops_flag_changes (flag, enabled, author, reason, created_at, accounts) VALUES (?, ?, 'ot', 'test', ?, ?)").run(name, enabled, `2026-12-04T02:00:${String(t++).padStart(2, '0')}Z`, accounts)
    const link = async () => {
      const at = async (host: string) => ((await (await h.app.request(`https://${host}/api/config`, {}, h.env)).json()) as AppConfig).recovery
      return [await at('app.mamoru.lol'), await at('beta.mamoru.lol'), await at('mamoru-app.example.workers.dev')]
    }
    expect(await link()).toEqual([undefined, undefined, undefined])
    flag('guardian_recovery', 1, '0x5a7e00000000000000000000000000000000beef')
    expect(await link()).toEqual([undefined, undefined, undefined])
    flag('guardian_recovery', 1, '*')
    expect(await link()).toEqual([undefined, undefined, undefined])
    flag('guardian_recovery', 1, '0x5a7e00000000000000000000000000000000beef')
    flag('second_passkey_live', 1, null)
    // It names one account: nobody is shown a link that opens nothing for them.
    expect(await link()).toEqual([undefined, undefined, undefined])
    flag('guardian_recovery', 1, 'beta')
    expect(await link()).toEqual([undefined, true, undefined])
    flag('guardian_recovery', 1, '*')
    expect(await link()).toEqual([true, true, undefined])
    flag('guardian_recovery', 0, null)
    expect(await link()).toEqual([undefined, undefined, undefined])
  })
})

describe('config: visitor_example (otto/mamoru#520)', () => {
  let t = 0
  const flag = (h: ReturnType<typeof harness>, name: string, enabled: 0 | 1, accounts: string | null) =>
    h.db.raw.query(`INSERT INTO ops_flag_changes (flag, enabled, author, reason, created_at, accounts) VALUES (?, ?, 'ot', 'test', ?, ?)`).run(name, enabled, `2026-12-04T01:00:${String(t++ % 60).padStart(2, '0')}Z`, accounts)
  const config = async (h: ReturnType<typeof harness>, host: string) => (await (await h.app.request(`https://${host}/api/config`, {}, h.env)).json()) as AppConfig

  test('off by default; scoped by environment; never on another host', async () => {
    const h = harness()
    expect((await config(h, 'app.mamoru.lol')).visitorExample).toBeUndefined()
    flag(h, 'visitor_example', 1, 'beta')
    expect((await config(h, 'beta.mamoru.lol')).visitorExample).toBe(true)
    expect((await config(h, 'app.mamoru.lol')).visitorExample).toBeUndefined()
    flag(h, 'visitor_example', 1, '*')
    expect((await config(h, 'app.mamoru.lol')).visitorExample).toBe(true)
    expect((await config(h, 'mamoru-app.example.workers.dev')).visitorExample).toBeUndefined()
    flag(h, 'visitor_example', 0, null)
    expect((await config(h, 'beta.mamoru.lol')).visitorExample).toBeUndefined()
  })

  test('read with signin_env_hint, each by its own scope', async () => {
    const h = harness()
    flag(h, 'signin_env_hint', 1, 'prod')
    flag(h, 'visitor_example', 1, 'beta')
    const prod = await config(h, 'app.mamoru.lol')
    expect(prod.envHint).toBe('prod')
    expect(prod.visitorExample).toBeUndefined()
    const beta = await config(h, 'beta.mamoru.lol')
    expect(beta.envHint).toBeUndefined()
    expect(beta.visitorExample).toBe(true)
  })
})

describe('session', () => {
  test('401 before onboarding', async () => {
    const res = await harness().request('/api/session')
    expect(res.status).toBe(401)
    expect(((await res.json()) as { code: string }).code).toBe('AUTH_REQUIRED')
  })

  test('the first onboarding call sets a signed HttpOnly, Secure, SameSite=Lax cookie', async () => {
    const h = harness()
    const res = await register(h, PASSKEY_A)
    const set = res.headers.get('set-cookie') ?? ''
    expect(set).toStartWith('__Host-mamoru_session=')
    expect(set).toContain('HttpOnly')
    expect(set).toContain('Secure')
    expect(set).toContain('SameSite=Lax')
    const owner = (await res.json()) as OwnerResponse
    const session = (await (await h.request('/api/session', { cookie: sessionCookie(res) })).json()) as SessionView
    expect(session.accountKey).toBe(owner.accountKey)
  })

  test('a tampered cookie is no session', async () => {
    const h = harness()
    const { cookie } = await onboard(h)
    const [name, value] = cookie.split('=') as [string, string]
    const [payload, signature] = decodeURIComponent(value).split('.') as [string, string]
    const [userId] = payload.split(':')
    // Same user, later issue time, old signature: the HMAC no longer matches.
    const forged = `${name}=${encodeURIComponent(`${userId}:1790000001.${signature}`)}`
    expect((await h.request('/api/session', { cookie })).status).toBe(200)
    expect((await h.request('/api/session', { cookie: forged })).status).toBe(401)
  })

  test('an expired cookie is no session', async () => {
    let now = new Date('2026-09-26T18:00:00Z')
    const h = harness(() => now)
    const { cookie } = await onboard(h)
    now = new Date('2026-10-27T18:00:00Z')
    expect((await h.request('/api/session', { cookie })).status).toBe(401)
  })
  // otto/mamoru#504: sliding session. A user who lost their passkey keeps viewing the account while they come back.
  const issuedOf = (cookie: string) => Number(decodeURIComponent(cookie.split('=')[1]!).split('.')[0]!.split(':')[1])
  const userOf = (cookie: string) => decodeURIComponent(cookie.split('=')[1]!).split(':')[0]

  test('a 29-day-old cookie is issued again with today as its issue time, same user and attributes', async () => {
    let now = new Date('2026-09-26T18:00:00Z')
    const h = harness(() => now)
    const { cookie, owner } = await onboard(h)
    now = new Date('2026-10-25T18:00:00Z')
    const res = await h.request('/api/session', { cookie })
    expect(res.status).toBe(200)
    const [set = '', ...rest] = res.headers.getSetCookie()
    // Beside it, its mark (otto/mamoru#682).
    expect(rest.map((c) => c.split('=')[0])).toEqual(['__Host-mamoru_mark'])
    expect(set).toStartWith('__Host-mamoru_session=')
    for (const attr of ['Max-Age=2592000', 'Path=/', 'HttpOnly', 'Secure', 'SameSite=Lax']) expect(set).toContain(attr)
    expect(set).not.toContain('Domain=')
    const renewed = sessionCookie(res)
    expect(issuedOf(renewed)).toBe(Math.floor(now.getTime() / 1000))
    expect(userOf(renewed)).toBe(userOf(cookie))
    // The renewed cookie carries the session past the first one's 30 days; the old one is refused there.
    now = new Date('2026-11-20T18:00:00Z')
    expect((await h.request('/api/session', { cookie })).status).toBe(401)
    const later = await h.request('/api/session', { cookie: renewed })
    expect(later.status).toBe(200)
    expect(((await later.json()) as SessionView).accountKey).toBe(owner.accountKey)
  })

  test('a cookie older than 30 days is still refused and not renewed', async () => {
    let now = new Date('2026-09-26T18:00:00Z')
    const h = harness(() => now)
    const { cookie } = await onboard(h)
    now = new Date('2026-10-26T18:00:01Z')
    const res = await h.request('/api/session', { cookie })
    expect(res.status).toBe(401)
    expect(res.headers.get('set-cookie')).toBeNull()
  })

  test('a cookie under 24 h old is not issued again', async () => {
    let now = new Date('2026-09-26T18:00:00Z')
    const h = harness(() => now)
    const { cookie } = await onboard(h)
    now = new Date('2026-09-27T17:59:59Z')
    const res = await h.request('/api/session', { cookie })
    expect(res.status).toBe(200)
    expect(res.headers.get('set-cookie')).toBeNull()
  })

  test('signout of an old session answers with the cleared cookie only', async () => {
    let now = new Date('2026-09-26T18:00:00Z')
    const h = harness(() => now)
    const { cookie } = await onboard(h)
    now = new Date('2026-10-20T18:00:00Z')
    expect((await h.request('/api/session', { cookie })).headers.get('set-cookie')).not.toBeNull()
    const res = await h.post('/api/auth/signout', {}, { cookie })
    const set = res.headers.getSetCookie()
    expect(set).toHaveLength(2)
    expect(set[0]).toMatch(/^__Host-mamoru_session=;/)
    expect(set[1]).toMatch(/^__Host-mamoru_mark=;/)
  })

  // otto/mamoru#682: what the browser kept of an account is painted only while it holds this mark, so it lives and goes with the session.
  const marksOf = (res: Response) => res.headers.getSetCookie().filter((c) => c.startsWith('__Host-mamoru_mark='))
  const markIn = (res: Response) => marksOf(res)[0]!.split(';')[0]!.split('=')[1]!

  test('the session has a mark that the page can read: set, renewed and cleared with it, and the same that the session says', async () => {
    let now = new Date('2026-09-26T18:00:00Z')
    const h = harness(() => now)
    const { cookie } = await onboard(h)
    const said = async (c: string) => ((await (await h.request('/api/session', { cookie: c })).json()) as SessionView).mark
    const mark = (await said(cookie))!
    expect(mark).toMatch(/^[\w-]{22}$/)
    now = new Date('2026-09-28T18:00:00Z')
    const renewed = await h.request('/api/session', { cookie })
    expect([marksOf(renewed).length, markIn(renewed), await said(sessionCookie(renewed))]).toEqual([1, mark, mark])
    const attributes = (c: string) => c.split('; ').slice(1).sort()
    const session = renewed.headers.getSetCookie().find((c) => c.startsWith('__Host-mamoru_session='))!
    expect(attributes(marksOf(renewed)[0]!)).toEqual(attributes(session).filter((a) => a !== 'HttpOnly'))
    const out = await h.post('/api/auth/signout', {}, { cookie })
    expect(marksOf(out)).toHaveLength(1)
    expect(marksOf(out)[0]).toMatch(/^__Host-mamoru_mark=;.*Max-Age=0/)
  })

  test('the mark is of the user and says nothing of them; alone it is no session', async () => {
    const h = harness()
    const a = await onboard(h, PASSKEY_A)
    const b = await onboard(h, PASSKEY_B)
    const view = async (cookie: string) => (await (await h.request('/api/session', { cookie })).json()) as SessionView
    const [x, y] = [await view(a.cookie), await view(b.cookie)]
    expect(x.mark).not.toBe(y.mark)
    const plain = new Bun.CryptoHasher('sha256').update(x.userId).digest('base64url')
    for (const known of [x.userId, x.accountKey!, plain.slice(0, 21)]) expect(x.mark).not.toContain(known)
    // Nor is it a piece of the cookie's signature.
    expect(decodeURIComponent(a.cookie)).not.toContain(x.mark!)
    expect((await h.request('/api/session', { cookie: `__Host-mamoru_mark=${x.mark}` })).status).toBe(401)
  })

  test('a route that answers with a Response it built itself still carries the renewed cookie', async () => {
    let now = new Date('2026-09-26T18:00:00Z')
    const operatorFetch = async () => new Response(JSON.stringify({ ops: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
    const h = harness(() => now, { env: { LIVE_FUNDS: '1', OPERATOR_URL: 'https://operator.test', OPERATOR_SECRET: 'operator-secret-for-tests-only-0123456789' }, operatorFetch })
    const { cookie, owner } = await onboard(h)
    now = new Date('2026-10-20T18:00:00Z')
    const res = await h.request(`/api/accounts/${owner.accountKey}/ops`, { cookie })
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(issuedOf(sessionCookie(res))).toBe(Math.floor(now.getTime() / 1000))
  })
})

describe('owner', () => {
  test('the passkey owns a counterfactual Safe on Base through the shared signer, bound in setup; nothing deployed', async () => {
    const h = harness()
    const { owner } = await onboard(h)
    expect(owner.chainId).toBe(8453)
    expect(owner.deployed).toBe(false)
    expect(owner.owners).toEqual([address('SafeWebAuthnSharedSigner', baseRegistry)])
    const expected = counterfactualAddress(accountSetup(owner.owners, saltNonceOf(owner.accountKey), passkeySigner(PASSKEY_A.x, PASSKEY_A.y)))
    expect(owner.address).toBe(expected)
    expect(getAddress(owner.address)).toBe(owner.address)

    const row = h.db.raw.query('SELECT * FROM accounts WHERE account_key = ?').get(owner.accountKey) as Record<string, unknown>
    expect(row).toMatchObject({ chain_id: 8453, address: expected, passkey_x: PASSKEY_A.x, passkey_y: PASSKEY_A.y, preset: 'conservador', recovery_ack_at: null, env: 'prod', is_test: 0 })
    expect(row.salt_nonce).toBe(saltNonceOf(owner.accountKey).toString())
  })

  // otto/mamoru#130: the hostname that served onboarding is the only signal that tells app.mamoru.lol and
  // beta.mamoru.lol apart (both run MODE=production). A real signup is never marked test.
  test('an account made on beta.mamoru.lol is stored with env = beta; app.mamoru.lol stores prod', async () => {
    const h = harness()
    const BETA = 'https://beta.mamoru.lol'
    const challengeRes = await h.app.request(`${BETA}/api/onboarding/challenge`, { method: 'POST', headers: { 'content-type': 'application/json', origin: BETA }, body: '{}' }, h.env)
    const challenge = (await challengeRes.json()) as SignInChallenge
    expect(challenge.rpId).toBe('beta.mamoru.lol')
    const proof = registrationProof(PASSKEY_A, challenge, { rpId: 'beta.mamoru.lol', origin: BETA })
    const possChallengeRes = await h.app.request(`${BETA}/api/onboarding/possession-challenge`, { method: 'POST', headers: { 'content-type': 'application/json', origin: BETA }, body: '{}' }, h.env)
    const possession = await possessionProof(PASSKEY_A, (await possChallengeRes.json()) as SignInChallenge, { rpId: 'beta.mamoru.lol', origin: BETA })
    const ownerRes = await h.app.request(
      `${BETA}/api/onboarding/owner`,
      { method: 'POST', headers: { 'content-type': 'application/json', origin: BETA }, body: JSON.stringify({ passkey: PASSKEY_A, proof, possession }) },
      h.env,
    )
    expect(ownerRes.status).toBe(201)
    const owner = (await ownerRes.json()) as OwnerResponse
    const row = h.db.raw.query('SELECT env, is_test FROM accounts WHERE account_key = ?').get(owner.accountKey) as Record<string, unknown>
    expect(row).toEqual({ env: 'beta', is_test: 0 })

    const { owner: prodOwner } = await onboard(h, PASSKEY_B)
    const prodRow = h.db.raw.query('SELECT env FROM accounts WHERE account_key = ?').get(prodOwner.accountKey) as { env: string }
    expect(prodRow.env).toBe('prod')
  })

  // otto/mamoru#130: fail-closed. A host that is neither app.mamoru.lol nor beta.mamoru.lol (a Workers.dev
  // preview reachable directly, here) is refused before any row is written — never silently stored as prod.
  test('onboarding from an unrecognized host is refused and writes nothing', async () => {
    const h = harness()
    const PREVIEW = 'https://mamoru-app-beta.example.workers.dev'
    const challengeRes = await h.app.request(`${PREVIEW}/api/onboarding/challenge`, { method: 'POST', headers: { 'content-type': 'application/json', origin: PREVIEW }, body: '{}' }, h.env)
    const challenge = (await challengeRes.json()) as SignInChallenge
    const proof = registrationProof(PASSKEY_A, challenge, { rpId: challenge.rpId, origin: PREVIEW })
    const res = await h.app.request(
      `${PREVIEW}/api/onboarding/owner`,
      { method: 'POST', headers: { 'content-type': 'application/json', origin: PREVIEW }, body: JSON.stringify({ passkey: PASSKEY_A, proof }) },
      h.env,
    )
    expect(res.status).toBe(400)
    expect(((await res.json()) as { code: string }).code).toBe('ONB_PASSKEY_REFUSED')
    expect(res.headers.get('set-cookie')).toBeNull()
    expect(h.db.raw.query('SELECT count(*) AS n FROM accounts').get()).toEqual({ n: 0 })
    expect(h.db.raw.query('SELECT count(*) AS n FROM users').get()).toEqual({ n: 0 })
  })

  test('the saltNonce is deterministic per account key and distinct across keys', () => {
    const k = crypto.randomUUID()
    expect(saltNonceOf(k)).toBe(saltNonceOf(k))
    expect(saltNonceOf(k)).not.toBe(saltNonceOf(crypto.randomUUID()))
  })

  test('the address commits to the passkey: same key, other passkey, other address', () => {
    const k = crypto.randomUUID()
    expect(counterfactualAccount(k, PASSKEY_A).address).not.toBe(counterfactualAccount(k, PASSKEY_B).address)
  })

  test('repeating the call with the same passkey returns the same account', async () => {
    const h = harness()
    const { cookie, owner } = await onboard(h)
    const again = await h.post('/api/onboarding/owner', { passkey: PASSKEY_A }, { cookie })
    expect(again.status).toBe(200)
    expect(((await again.json()) as OwnerResponse).accountKey).toBe(owner.accountKey)
    const other = await h.post('/api/onboarding/owner', { passkey: PASSKEY_B }, { cookie })
    expect(other.status).toBe(409)
  })

  test('two sessions get two accounts at two addresses', async () => {
    const h = harness()
    const a = await onboard(h, PASSKEY_A)
    const b = await onboard(h, PASSKEY_B)
    expect(a.owner.address).not.toBe(b.owner.address)
    expect(a.cookie).not.toBe(b.cookie)
  })

  test('rejects a point off P-256, malformed coordinates and a missing credential id', async () => {
    const h = harness()
    const bad = [
      { ...PASSKEY_A, y: PASSKEY_B.y },
      { ...PASSKEY_A, x: '0x1234' },
      { x: PASSKEY_A.x, y: PASSKEY_A.y },
      { ...PASSKEY_A, credentialId: 'not base64url!' },
    ]
    for (const passkey of bad) expect((await h.post('/api/onboarding/owner', { passkey })).status).toBe(400)
    expect(h.db.raw.query('SELECT count(*) AS n FROM users').get()).toEqual({ n: 0 })
    expect(isP256Point(BigInt(PASSKEY_A.x), BigInt(PASSKEY_A.y))).toBe(true)
  })

  test('refuses an unproven backup owner (ONB_BACKUP_UNPROVEN)', async () => {
    const res = await harness().post('/api/onboarding/owner', { passkey: PASSKEY_A, backupOwner: '0x000000000000000000000000000000000000dEaD' })
    expect(res.status).toBe(400)
    expect(((await res.json()) as { code: string }).code).toBe('ONB_BACKUP_UNPROVEN')
  })
})

// The account row is created only for registration data produced for a challenge from this server, on this site,
// whose credential id and public key are the ones being stored. One credential id, one account.
describe('registration proof', () => {
  const challengeOf = async (h: ReturnType<typeof harness>, path = '/api/onboarding/challenge') => (await (await h.post(path, {})).json()) as SignInChallenge
  /** A valid possession assertion by `passkey`, so each refusal below is for the reason the test names. */
  const poss = async (h: ReturnType<typeof harness>, passkey = PASSKEY_A) => possessionProof(passkey, await challengeOf(h, '/api/onboarding/possession-challenge'))
  const REFUSED = { error: 'This passkey could not be registered. If you already have an account, sign in with it.', code: 'ONB_PASSKEY_REFUSED' }
  const nothingWritten = (h: ReturnType<typeof harness>) => {
    expect(h.db.raw.query('SELECT count(*) AS n FROM users').get()).toEqual({ n: 0 })
    expect(h.db.raw.query('SELECT count(*) AS n FROM accounts').get()).toEqual({ n: 0 })
  }
  async function expectRefused(res: Response) {
    expect(res.status).toBe(400)
    expect(res.headers.get('set-cookie')).toBeNull()
    expect((await res.json()) as unknown).toEqual(REFUSED)
  }

  test('the challenge is for registration only, on this host, and stores nothing', async () => {
    const h = harness()
    const c = await challengeOf(h)
    expect(Buffer.from(c.challenge, 'base64url')).toHaveLength(32)
    expect(c.rpId).toBe('app.mamoru.lol')
    expect(h.db.raw.query('SELECT count(*) AS n FROM auth_challenge_used').get()).toEqual({ n: 0 })
    // A sign-in challenge does not register, and a registration challenge does not sign in.
    const signin = await challengeOf(h, '/api/auth/challenge')
    await expectRefused(await h.post('/api/onboarding/owner', { passkey: PASSKEY_A, proof: registrationProof(PASSKEY_A, signin), possession: await poss(h) }))
    const res = await h.post('/api/auth/signin', { token: c.token, credentialId: PASSKEY_A.credentialId, authenticatorData: 'AA', clientDataJSON: 'AA', signature: 'AA' })
    expect(res.status).toBe(401)
    nothingWritten(h)
  })

  test('onboarding without a proof, or with an incomplete one, creates nothing', async () => {
    const h = harness()
    const proof = registrationProof(PASSKEY_A, await challengeOf(h))
    for (const body of [{ passkey: PASSKEY_A }, { passkey: PASSKEY_A, proof: null }, { passkey: PASSKEY_A, proof: 'x' }, { passkey: PASSKEY_A, proof: { ...proof, token: undefined } }, { passkey: PASSKEY_A, proof: { ...proof, authenticatorData: '***' } }, { passkey: PASSKEY_A, proof: { token: proof.token } }]) {
      await expectRefused(await h.post('/api/onboarding/owner', body))
    }
    nothingWritten(h)
  })

  test('each part of the proof is checked', async () => {
    const h = harness()
    const shapes: RegistrationShape[] = [
      { type: 'webauthn.get' },
      { challenge: 'A'.repeat(43) },
      { origin: 'https://mamoru-app.example' },
      { origin: 'https://beta.mamoru.lol' },
      { rpId: 'beta.mamoru.lol' },
      { crossOrigin: true },
      { flags: 0x05 }, // no attested credential data
      { flags: 0x44 }, // user not present
      { flags: 0x41 }, // user not verified
      { flags: 0x55 }, // backed up but not backup eligible
      { credentialId: PASSKEY_B.credentialId }, // another credential id inside the authenticator data
      { x: PASSKEY_B.x, y: PASSKEY_B.y }, // another key inside the authenticator data
      { y: PASSKEY_B.y },
      { alg: -8 }, // not ES256
    ]
    for (const [i, shape] of shapes.entries()) await expectRefused(await register(h, PASSKEY_A, { shape, ip: `198.51.100.${i}` }))
    nothingWritten(h)
    // The same passkey with honest data registers.
    expect((await register(h, PASSKEY_A)).status).toBe(201)
  })

  test('a proof is single use and tied to the passkey it was made for', async () => {
    const h = harness()
    const c = await challengeOf(h)
    const proof = registrationProof(PASSKEY_A, c)
    // Sent with another passkey: refused, and the challenge is spent.
    await expectRefused(await h.post('/api/onboarding/owner', { passkey: PASSKEY_B, proof, possession: await poss(h, PASSKEY_B) }))
    await expectRefused(await h.post('/api/onboarding/owner', { passkey: PASSKEY_A, proof, possession: await poss(h) }))
    nothingWritten(h)
    const [ch, exp, tag] = c.token.split('.') as [string, string, string]
    await expectRefused(await h.post('/api/onboarding/owner', { passkey: PASSKEY_A, proof: { ...registrationProof(PASSKEY_A, await challengeOf(h)), token: `${ch}.${Number(exp) + 1}.${tag}` }, possession: await poss(h) }))
  })

  test('an expired challenge is refused', async () => {
    let now = new Date('2026-10-01T10:00:00Z')
    const h = harness(() => now)
    const proof = registrationProof(PASSKEY_A, await challengeOf(h))
    now = new Date(now.getTime() + 5 * 60_000)
    await expectRefused(await h.post('/api/onboarding/owner', { passkey: PASSKEY_A, proof, possession: await poss(h) }))
  })

  // otto/mamoru#462: create() alone does not show the authenticator kept the key. The new passkey must sign a
  // 'possess' challenge with user verification, verified against the key being registered, or nothing is written.
  test('registration without a proof of possession creates nothing (a passkey dropped right after create)', async () => {
    const h = harness()
    await expectRefused(await register(h, PASSKEY_A, { possession: null }))
    for (const possession of [null, 'x', {}, { token: 'a.b.c' }]) await expectRefused(await register(h, PASSKEY_A, { body: (b) => ({ ...b, possession }) }))
    nothingWritten(h)
  })

  test('each part of the proof of possession is checked', async () => {
    const h = harness()
    const other = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign'])).privateKey
    const shapes = [
      { key: other }, // signed by a key that is not the one in create()
      { type: 'webauthn.create' },
      { challenge: 'A'.repeat(43) },
      { origin: 'https://beta.mamoru.lol' },
      { rpId: 'beta.mamoru.lol' },
      { flags: 0x01 }, // user not verified
      { flags: 0x04 }, // user not present
    ]
    for (const [i, possession] of shapes.entries()) await expectRefused(await register(h, PASSKEY_A, { possession, ip: `198.51.100.${i}` }))
    nothingWritten(h)
  })

  test('the possession challenge has its own purpose and is single use', async () => {
    const h = harness()
    // A registration or sign-in challenge does not stand in for a possession challenge.
    for (const path of ['/api/onboarding/challenge', '/api/auth/challenge']) {
      const possession = await possessionProof(PASSKEY_A, await challengeOf(h, path))
      await expectRefused(await h.post('/api/onboarding/owner', { passkey: PASSKEY_A, proof: registrationProof(PASSKEY_A, await challengeOf(h)), possession }))
    }
    // Nor does a possession challenge register (create() over it).
    await expectRefused(await h.post('/api/onboarding/owner', { passkey: PASSKEY_A, proof: registrationProof(PASSKEY_A, await challengeOf(h, '/api/onboarding/possession-challenge')), possession: await poss(h) }))
    nothingWritten(h)
    // A possession assertion is spent with its attempt, even a refused one: sent again with a good registration, refused.
    const possession = await poss(h)
    await expectRefused(await h.post('/api/onboarding/owner', { passkey: PASSKEY_A, proof: registrationProof(PASSKEY_A, await challengeOf(h), { flags: 0x41 }), possession }))
    await expectRefused(await h.post('/api/onboarding/owner', { passkey: PASSKEY_A, proof: registrationProof(PASSKEY_A, await challengeOf(h)), possession }))
    nothingWritten(h)
  })

  test('a Worker that reaches D1 before the passkey_verified_at migration still registers, with env and is_test', async () => {
    const h = harness()
    h.db.raw.exec('ALTER TABLE accounts DROP COLUMN passkey_verified_at')
    const { owner } = await onboard(h, PASSKEY_A)
    expect(h.db.raw.query('SELECT env, is_test FROM accounts WHERE account_key = ?').get(owner.accountKey)).toEqual({ env: 'prod', is_test: 0 })
  })

  test('a registration with a proof of possession records when the passkey signed', async () => {
    const h = harness()
    const { owner } = await onboard(h, PASSKEY_A)
    expect(h.db.raw.query('SELECT passkey_verified_at FROM accounts WHERE account_key = ?').get(owner.accountKey)).toEqual({ passkey_verified_at: '2026-09-26T18:00:00.000Z' })
  })

  test('a credential id that already owns an account is refused with the same answer as any bad proof', async () => {
    const h = harness()
    const first = await onboard(h, PASSKEY_A)
    // Another session, same credential id: with the same key or with another one.
    await expectRefused(await register(h, PASSKEY_A))
    await expectRefused(await register(h, { ...PASSKEY_B, credentialId: PASSKEY_A.credentialId }))
    expect(h.db.raw.query('SELECT account_key FROM accounts').all()).toEqual([{ account_key: first.owner.accountKey }])
    // No user row is left behind by a refused registration.
    expect(h.db.raw.query('SELECT count(*) AS n FROM users').get()).toEqual({ n: 1 })
    // The database itself refuses a second row, whatever the code above it does.
    expect(() => h.db.raw.exec(`INSERT INTO accounts SELECT '${crypto.randomUUID()}', user_id, chain_id, '0x00000000000000000000000000000000000000bb', owners_json, passkey_credential_id, passkey_x, passkey_y, salt_nonce, preset, policy_version, recovery_ack_at, created_at, 0, env, is_test, remote_json, passkey_verified_at, passkey_backup_eligible, passkey_backed_up, passkey_transports, guardian, session_epoch, session_owners, session_owners_block FROM accounts`)).toThrow(/UNIQUE/)
  })

  test('the session that owns the account is answered again without a new proof', async () => {
    const h = harness()
    const { cookie, owner } = await onboard(h)
    const again = await h.post('/api/onboarding/owner', { passkey: PASSKEY_A }, { cookie })
    expect(again.status).toBe(200)
    expect(((await again.json()) as OwnerResponse).accountKey).toBe(owner.accountKey)
  })

  test('anonymous onboarding is limited per client IP, in bounded buckets', async () => {
    const h = harness(() => new Date('2026-10-01T10:00:00Z'))
    for (let i = 0; i < ONBOARDING_PER_IP; i++) await expectRefused(await register(h, PASSKEY_A, { ip: '203.0.113.9', shape: { flags: 0x05 } }))
    const limited = await register(h, PASSKEY_A, { ip: '203.0.113.9' })
    expect(limited.status).toBe(429)
    expect(((await limited.json()) as { code: string }).code).toBe('AUTH_RATE_LIMITED')
    nothingWritten(h)
    // Another address is not held back, and sign-in attempts are counted apart.
    expect((await register(h, PASSKEY_A, { ip: '203.0.113.10' })).status).toBe(201)
    const keys = (h.db.raw.query('SELECT key FROM auth_rate').all() as { key: string }[]).map((r) => r.key)
    expect(keys.every((k) => /^onb:\d{1,4}$/.test(k))).toBe(true)
  })

  test('the COSE key reader takes an EC2 key in any field order and nothing else', () => {
    const x = new Uint8Array(32).fill(1)
    const y = new Uint8Array(32).fill(2)
    const key = coseKeyMap(Uint8Array.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20, ...x, 0x22, 0x58, 0x20, ...y]))!
    expect([key.get(1), key.get(3), key.get(-1)]).toEqual([2, -7, 1])
    expect(key.get(-2)).toEqual(x)
    expect(key.get(-3)).toEqual(y)
    const reordered = coseKeyMap(Uint8Array.from([0xa5, 0x22, 0x58, 0x20, ...y, 0x20, 0x01, 0x03, 0x26, 0x01, 0x02, 0x21, 0x58, 0x20, ...x]))!
    expect(reordered.get(-3)).toEqual(y)
    expect(coseKeyMap(new Uint8Array())).toBeNull()
    expect(coseKeyMap(Uint8Array.from([0x80]))).toBeNull() // an array
    expect(coseKeyMap(Uint8Array.from([0xa1, 0x01]))).toBeNull() // truncated
    expect(coseKeyMap(Uint8Array.from([0xa1, 0x61, 0x61, 0x01]))).toBeNull() // text key
    expect(coseKeyMap(Uint8Array.from([0xa1, 0x21, 0x58, 0x20, 1, 2]))).toBeNull() // byte string past the end
  })
})

describe('origin', () => {
  test('a POST from another origin or with no origin is refused and creates nothing', async () => {
    const h = harness()
    for (const origin of ['https://evil.example', 'http://app.mamoru.lol', null]) {
      const res = await h.post('/api/onboarding/owner', { passkey: PASSKEY_A }, { origin })
      expect(res.status).toBe(403)
      expect(((await res.json()) as { code: string }).code).toBe('AUTH_ORIGIN_REJECTED')
      expect(res.headers.get('set-cookie')).toBeNull()
    }
    expect(h.db.raw.query('SELECT count(*) AS n FROM accounts').get()).toEqual({ n: 0 })
  })
})

describe('recovery kit', () => {
  test('the kit rebuilds the stored address and carries no secret; ack is recorded once', async () => {
    const h = harness()
    const { cookie, owner } = await onboard(h)
    const res = await h.request(`/api/onboarding/kit?accountKey=${owner.accountKey}`, { cookie })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-disposition')).toContain('attachment')
    const kit = (await res.json()) as RecoveryKit
    expect(kit.address).toBe(owner.address)
    expect(kit.chainId).toBe(8453)
    expect(kit.owners).toEqual(owner.owners)
    expect(kit.webauthn).toMatchObject({ x: BigInt(PASSKEY_A.x).toString(), y: BigInt(PASSKEY_A.y).toString() })
    expect(kit.setup.to).toBe(address('MultiSend_141', baseRegistry))
    expect(JSON.stringify(kit)).not.toContain(PASSKEY_A.credentialId)

    expect((await h.post('/api/onboarding/recovery-ack', { accountKey: owner.accountKey }, { cookie })).status).toBe(200)
    const first = h.db.raw.query('SELECT recovery_ack_at AS at FROM accounts').get() as { at: string }
    expect(first.at).toBe('2026-09-26T18:00:00.000Z')
  })

  test('another session gets 404 for the kit and the ack', async () => {
    const h = harness()
    const a = await onboard(h, PASSKEY_A)
    const b = await onboard(h, PASSKEY_B)
    expect((await h.request(`/api/onboarding/kit?accountKey=${a.owner.accountKey}`, { cookie: b.cookie })).status).toBe(404)
    expect((await h.post('/api/onboarding/recovery-ack', { accountKey: a.owner.accountKey }, { cookie: b.cookie })).status).toBe(404)
    expect((await h.request(`/api/onboarding/kit?accountKey=${a.owner.accountKey}`)).status).toBe(401)
  })
})

// otto/mamoru#473: Log out clears this device's session cookie; the session view says whether the kit was saved.
describe('signout and recoverySaved', () => {
  test('signout answers with an expired __Host- session cookie; another origin is refused', async () => {
    const h = harness()
    const { cookie } = await onboard(h, PASSKEY_A)
    const out = await h.post('/api/auth/signout', {}, { cookie })
    expect(out.status).toBe(200)
    expect(await out.json()).toEqual({ ok: true })
    const set = out.headers.getSetCookie()[0] ?? ''
    expect(set).toMatch(/^__Host-mamoru_session=;/)
    expect(set).toContain('Max-Age=0')
    expect(set).toContain('Path=/')
    expect(set).toContain('Secure')
    expect((await h.post('/api/auth/signout', {}, { cookie, origin: 'https://evil.example' })).status).toBe(403)
    // Without a session it answers the same.
    expect((await h.post('/api/auth/signout', {})).status).toBe(200)
  })

  test('the session view reports recoverySaved false until the kit is acknowledged', async () => {
    const h = harness()
    const { cookie, owner } = await onboard(h, PASSKEY_A)
    const before = (await (await h.request('/api/session', { cookie })).json()) as SessionView
    expect(before.recoverySaved).toBe(false)
    expect((await h.post('/api/onboarding/recovery-ack', { accountKey: owner.accountKey }, { cookie })).status).toBe(200)
    const after = (await (await h.request('/api/session', { cookie })).json()) as SessionView
    expect(after.recoverySaved).toBe(true)
  })
})

describe('config: recovery_kit_copy (otto/mamoru#490)', () => {
  let t = 0
  const flag = (h: ReturnType<typeof harness>, enabled: 0 | 1, accounts: string | null) =>
    h.db.raw.query(`INSERT INTO ops_flag_changes (flag, enabled, author, reason, created_at, accounts) VALUES ('recovery_kit_copy', ?, 'ot', 'test', ?, ?)`).run(enabled, `2026-12-06T00:00:${String(t++ % 60).padStart(2, '0')}Z`, accounts)
  const on = async (h: ReturnType<typeof harness>, host: string) => ((await (await h.app.request(`https://${host}/api/config`, {}, h.env)).json()) as AppConfig).recoveryKitCopy

  test('off by default; scoped by environment', async () => {
    const h = harness()
    expect(await on(h, 'app.mamoru.lol')).toBeUndefined()
    flag(h, 1, 'beta')
    expect(await on(h, 'app.mamoru.lol')).toBeUndefined()
    expect(await on(h, 'beta.mamoru.lol')).toBe(true)
  })

  test('the session: an environment scope does not reach any account; its key, or no scope, does', async () => {
    const h = harness()
    const res = await register(h, PASSKEY_A)
    const cookie = sessionCookie(res)
    const key = ((await res.json()) as OwnerResponse).accountKey
    const seen = async () => ((await (await h.request('/api/session', { cookie })).json()) as { recoveryKitCopy?: boolean }).recoveryKitCopy
    expect(await seen()).toBeUndefined()
    flag(h, 1, 'beta')
    expect(await seen()).toBeUndefined()
    flag(h, 1, 'acct_someone_else')
    expect(await seen()).toBeUndefined()
    flag(h, 1, key)
    expect(await seen()).toBe(true)
    flag(h, 1, null)
    expect(await seen()).toBe(true)
  })
})
