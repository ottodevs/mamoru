import { describe, expect, test } from 'bun:test'
import type { OwnerResponse, SessionView } from '@mamoru/domain'
import { LINK_MAX_TTL_SECONDS, OPS_VIEW_COOKIE, VIEW_TTL_SECONDS, viewLinkHash } from '../../src/api/auth/ops-view.ts'
import { Hono } from 'hono'
import { DeviceSessionAuth } from '../../src/api/auth/device-session.ts'
import type { AppEnv } from '../../src/api/context.ts'
import { harness, register, sessionCookie, PASSKEY_A, PASSKEY_B, SECRET } from './helpers.ts'

// otto/mamoru#485: /ops opens an account's Home and Portfolio read-only. One link per view, spent once; the view reads
// what the owner reads and writes nothing.

type H = ReturnType<typeof harness>
const T0 = new Date('2026-12-04T10:00:00Z')
const unix = (d: Date) => Math.floor(d.getTime() / 1000)
const b64url = (b: Uint8Array) => Buffer.from(b).toString('base64url')
const INVALID = { error: 'This view link has expired or was already used. Open the account again from /ops.', code: 'OPS_VIEW_LINK_INVALID' }
const VECTOR = '555a74bf2e366e60c354cd1f364b67db2f3b6f44c7833df6b64cae622d3baa4f'
const READ_ONLY = { error: 'This is a read-only view from /ops. Nothing can be changed from it.', code: 'OPS_VIEW_READ_ONLY' }

async function onboard(h: H, passkey = PASSKEY_A) {
  const res = await register(h, passkey)
  expect(res.status).toBe(201)
  return { cookie: sessionCookie(res), owner: (await res.json()) as OwnerResponse }
}

/** What /ops does: a random token, its hash in D1 with the operator who asked. */
async function issue(h: H, accountKey: string, opts: { created?: number; ttl?: number; viewer?: string; env?: string } = {}): Promise<string> {
  const token = b64url(crypto.getRandomValues(new Uint8Array(32)))
  const created = opts.created ?? unix(T0)
  h.db.raw
    .query('INSERT INTO ops_views (token_hash, account_key, viewer, env, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(await viewLinkHash(token), accountKey, opts.viewer ?? 'ops@example.test', opts.env ?? 'prod', created, created + (opts.ttl ?? 5 * 60))
  return token
}

const open = (h: H, link: unknown, cookie?: string) => h.post('/api/auth/ops-view', { link }, { cookie })

/** The view cookie pair from an open response. */
function viewCookie(res: Response): string {
  const set = res.headers.getSetCookie().find((v) => v.startsWith(`__Host-${OPS_VIEW_COOKIE}=`))
  if (!set) throw new Error('no view cookie')
  return set.split(';')[0]!
}

async function opened(h: H, accountKey: string): Promise<string> {
  const res = await open(h, await issue(h, accountKey))
  expect(res.status).toBe(200)
  expect((await res.json()) as unknown).toEqual({ readOnly: true })
  return viewCookie(res)
}

const viewRow = async (h: H, token: string) => h.db.raw.query('SELECT * FROM ops_views WHERE token_hash = ?').get(await viewLinkHash(token)) as Record<string, unknown>

describe('ops view link', () => {
  test('the hash of a token is the one /ops stores (same vector in ottodevs/mamoru-landing)', async () => {
    expect(await viewLinkHash('A'.repeat(43))).toBe(VECTOR)
  })

  test('opens a read-only view of the link account: the same session view as its owner, marked readOnly', async () => {
    const h = harness(() => T0)
    const { cookie, owner } = await onboard(h)
    const ownerView = (await (await h.request('/api/session', { cookie })).json()) as SessionView

    const res = await open(h, await issue(h, owner.accountKey))
    expect(res.status).toBe(200)
    const set = res.headers.getSetCookie().find((v) => v.startsWith(`__Host-${OPS_VIEW_COOKIE}=`))!
    expect(set).toContain('HttpOnly')
    expect(set).toContain('Secure')
    expect(set).toContain(`Max-Age=${VIEW_TTL_SECONDS}`)
    // The owner's session cookie is not touched.
    expect(res.headers.getSetCookie().some((v) => v.startsWith('__Host-mamoru_session='))).toBe(false)

    const view = (await (await h.request('/api/session', { cookie: viewCookie(res) })).json()) as SessionView
    // The mark is of the browser that is signed in (otto/mamoru#682), and nobody is here.
    const { mark: _, ...same } = ownerView
    expect(view).toEqual({ ...same, readOnly: true })
    // The account's own reads answer for the view exactly as for the owner.
    const mine = await h.request(`/api/accounts/${owner.accountKey}/dashboard`, { cookie })
    const seen = await h.request(`/api/accounts/${owner.accountKey}/dashboard`, { cookie: viewCookie(res) })
    expect(seen.status).toBe(200)
    expect(await seen.json()).toEqual(await mine.json())
  })

  test('records who asked, which account and when it was opened; the link works once', async () => {
    let now = T0
    const h = harness(() => now)
    const { owner } = await onboard(h)
    const link = await issue(h, owner.accountKey, { viewer: 'rowan@example.test' })
    now = new Date(T0.getTime() + 60_000)
    expect((await open(h, link)).status).toBe(200)
    expect(await viewRow(h, link)).toMatchObject({ account_key: owner.accountKey, viewer: 'rowan@example.test', created_at: unix(T0), opened_at: unix(now) })

    const again = await open(h, link)
    expect(again.status).toBe(404)
    expect((await again.json()) as unknown).toEqual(INVALID)
    expect(again.headers.getSetCookie()).toEqual([])
  })

  test('refuses an unknown, malformed, expired, future or over-long link', async () => {
    const h = harness(() => T0)
    const { owner } = await onboard(h)
    const cases: unknown[] = [
      b64url(crypto.getRandomValues(new Uint8Array(32))),
      'short',
      42,
      await issue(h, owner.accountKey, { created: unix(T0) - 6 * 60, ttl: 5 * 60 }),
      await issue(h, owner.accountKey, { created: unix(T0) + 60 }),
    ]
    for (const link of cases) {
      const res = await open(h, link)
      expect(res.status).toBe(404)
      expect((await res.json()) as unknown).toEqual(INVALID)
    }
    // The table refuses a link that lasts longer than ten minutes.
    await expect(issue(h, owner.accountKey, { ttl: LINK_MAX_TTL_SECONDS + 1 })).rejects.toThrow()
  })

  test('the view writes nothing: every request that is not a read is refused, even with the owner session beside it', async () => {
    const h = harness(() => T0)
    const { cookie, owner } = await onboard(h)
    const view = await opened(h, owner.accountKey)
    const both = `${cookie}; ${view}`
    const writes = [
      '/api/auth/signout',
      '/api/onboarding/recovery-ack',
      '/api/feedback',
      `/api/accounts/${owner.accountKey}/activate/prepare`,
      `/api/accounts/${owner.accountKey}/transfer`,
      `/api/accounts/${owner.accountKey}/stop`,
      `/api/accounts/${owner.accountKey}/withdraw/prepare`,
      `/api/accounts/${owner.accountKey}/no-such-route`,
    ]
    for (const path of writes) {
      for (const c of [view, both]) {
        const res = await h.post(path, { accountKey: owner.accountKey, kind: 'support', body: 'x', route: '/' }, { cookie: c })
        expect(res.status).toBe(403)
        expect((await res.json()) as unknown).toEqual(READ_ONLY)
      }
    }
    for (const method of ['PUT', 'PATCH', 'DELETE']) {
      const res = await h.request(`/api/accounts/${owner.accountKey}/dashboard`, { method, cookie: view, headers: { origin: 'https://app.mamoru.lol' } })
      expect(res.status).toBe(403)
    }
    expect(h.db.raw.query('SELECT COUNT(*) AS n FROM feedback').get()).toEqual({ n: 0 })
    // The owner session alone still writes.
    expect((await h.post('/api/onboarding/recovery-ack', { accountKey: owner.accountKey }, { cookie })).status).toBe(200)
  })

  test('reads only the account it was opened on: another account is refused', async () => {
    const h = harness(() => T0)
    const a = await onboard(h)
    const b = await onboard(h, PASSKEY_B)
    const view = await opened(h, a.owner.accountKey)
    expect((await h.request(`/api/accounts/${a.owner.accountKey}/dashboard`, { cookie: view })).status).toBe(200)
    for (const path of [`/api/accounts/${b.owner.accountKey}/dashboard`, `/api/accounts/${b.owner.accountKey}/funding`, `/api/onboarding/kit?accountKey=${b.owner.accountKey}`, `/api/config?accountKey=${b.owner.accountKey}`]) {
      const res = await h.request(path, { cookie: view })
      expect(res.status).toBe(403)
      expect((await res.json()) as unknown).toEqual(READ_ONLY)
    }
    // Not even with the other account's own session beside it.
    const res = await h.request(`/api/accounts/${b.owner.accountKey}/dashboard`, { cookie: `${b.cookie}; ${view}` })
    expect(res.status).toBe(403)
  })

  test('reads only what Home and Portfolio read: anything outside the allowlist is refused', async () => {
    const h = harness(() => T0)
    const { owner } = await onboard(h)
    const view = await opened(h, owner.accountKey)
    for (const path of [
      `/api/onboarding/kit?accountKey=${owner.accountKey}`,
      `/api/accounts/${owner.accountKey}/report?from=2026-12-01&to=2026-12-02&preset=custom`,
      `/api/accounts/${owner.accountKey}/withdraw-assets`,
      `/api/accounts/${owner.accountKey}/guardian`,
      `/api/accounts/${owner.accountKey}`,
      '/api/onboarding/second-method',
      '/api/nothing-here',
    ]) {
      const res = await h.request(path, { cookie: view })
      expect(res.status).toBe(403)
      expect((await res.json()) as unknown).toEqual(READ_ONLY)
    }
    for (const path of ['/api/config', '/api/session', `/api/accounts/${owner.accountKey}/dashboard`]) expect((await h.request(path, { cookie: view })).status).toBe(200)
  })

  test('opens only on the app the link was made for, for an account of that app (prod and beta share D1)', async () => {
    const h = harness(() => T0)
    const { owner } = await onboard(h)
    const betaLink = await open(h, await issue(h, owner.accountKey, { env: 'beta' }))
    expect(betaLink.status).toBe(404)
    expect(betaLink.headers.getSetCookie()).toEqual([])
    // A link made for prod, for an account born on beta: refused too.
    h.db.raw.query("UPDATE accounts SET env = 'beta' WHERE account_key = ?").run(owner.accountKey)
    expect((await open(h, await issue(h, owner.accountKey))).status).toBe(404)
    // A prod link for an account of prod whose owner's Home (Base) account was born on beta: refused.
    h.db.raw.query("UPDATE accounts SET env = 'prod' WHERE account_key = ?").run(owner.accountKey)
    const sleeve = 'sleeve-' + owner.accountKey.slice(0, 8)
    h.db.raw.exec('PRAGMA foreign_keys = OFF')
    // The owner's Monad sleeve, born on prod: a copy of the Base row on another chain.
    h.db.raw.query('CREATE TEMP TABLE sleeve AS SELECT * FROM accounts WHERE account_key = ?').run(owner.accountKey)
    h.db.raw.query("UPDATE sleeve SET account_key = ?, chain_id = 143, env = 'prod'").run(sleeve)
    h.db.raw.exec('INSERT INTO accounts SELECT * FROM sleeve')
    h.db.raw.query("UPDATE accounts SET env = 'beta' WHERE account_key = ?").run(owner.accountKey)
    expect((await open(h, await issue(h, sleeve))).status).toBe(404)
    // The table refuses any other environment.
    await expect(issue(h, owner.accountKey, { env: 'dev' })).rejects.toThrow()
  })

  test('the view is validated once: a clock that moves between the guard and the session never lets a write run as the owner', async () => {
    let calls = 0
    // Expired at the guard (the request's first look at the clock), valid at any later look.
    let skew = false
    const h = harness(() => (skew && calls++ === 0 ? new Date(T0.getTime() + (VIEW_TTL_SECONDS + 1) * 1000) : T0))
    const { owner } = await onboard(h)
    const view = await opened(h, owner.accountKey)
    skew = true
    calls = 0
    const res = await h.post('/api/onboarding/recovery-ack', { accountKey: owner.accountKey }, { cookie: view })
    expect(res.status).toBe(401)
    expect(h.db.raw.query('SELECT recovery_ack_at FROM accounts WHERE account_key = ?').get(owner.accountKey)).toEqual({ recovery_ack_at: null })
  })

  test('a view whose owner is gone is no session at all, never the browser session beside it', async () => {
    const h = harness(() => T0)
    const a = await onboard(h)
    const b = await onboard(h, PASSKEY_B)
    const view = await opened(h, a.owner.accountKey)
    h.db.raw.exec('PRAGMA foreign_keys = OFF')
    h.db.raw.query('DELETE FROM users WHERE user_id = (SELECT user_id FROM accounts WHERE account_key = ?)').run(a.owner.accountKey)
    expect((await h.request('/api/session', { cookie: `${b.cookie}; ${view}` })).status).toBe(401)
    expect((await h.request(`/api/accounts/${b.owner.accountKey}/dashboard`, { cookie: `${b.cookie}; ${view}` })).status).toBe(403)
  })

  test('defence in depth: the session itself gives a view nothing outside what a view may send', async () => {
    const h = harness(() => T0)
    const { owner } = await onboard(h)
    const userId = (h.db.raw.query('SELECT user_id FROM accounts WHERE account_key = ?').get(owner.accountKey) as { user_id: string }).user_id
    const auth = new DeviceSessionAuth(h.db, SECRET, () => T0)
    const app = new Hono<AppEnv>()
    app.use('*', async (c, next) => {
      c.set('opsView', { userId, accountKey: owner.accountKey, env: 'prod', issued: Math.floor(T0.getTime() / 1000) })
      await next()
    })
    app.all('*', async (c) => c.json(await auth.current(c)))
    const ask = async (path: string, method = 'GET') => (await app.request(`https://app.mamoru.lol${path}`, { method })).json()
    expect(await ask('/api/session')).toEqual({ userId, readOnly: true })
    expect(await ask(`/api/accounts/${owner.accountKey}/dashboard`)).toEqual({ userId, readOnly: true })
    expect(await ask('/api/onboarding/recovery-ack', 'POST')).toBeNull()
    expect(await ask(`/api/onboarding/kit?accountKey=${owner.accountKey}`)).toBeNull()
    expect(await ask(`/api/accounts/${crypto.randomUUID()}/dashboard`)).toBeNull()
  })

  test('the view is not the owner activity, is never renewed, and ends after its time or on request', async () => {
    let now = T0
    const h = harness(() => now)
    const { owner } = await onboard(h)
    h.db.raw.query('DELETE FROM account_activity').run()
    const view = await opened(h, owner.accountKey)

    const read = await h.request('/api/session', { cookie: view })
    expect(read.status).toBe(200)
    expect(read.headers.getSetCookie()).toEqual([])
    expect(h.db.raw.query('SELECT COUNT(*) AS n FROM account_activity').get()).toEqual({ n: 0 })

    // Ending it clears the cookie; ending is the one write a view may send.
    const end = await h.post('/api/auth/ops-view/end', {}, { cookie: view })
    expect(end.status).toBe(200)
    expect(end.headers.getSetCookie().some((v) => v.startsWith(`__Host-${OPS_VIEW_COOKIE}=;`))).toBe(true)

    now = new Date(T0.getTime() + (VIEW_TTL_SECONDS + 1) * 1000)
    expect((await h.request('/api/session', { cookie: view })).status).toBe(401)
    // An expired view no longer blocks writes either: it is gone.
    expect((await h.post('/api/auth/signout', {}, { cookie: view })).status).toBe(200)
  })

  test('GET /api/session answers the owner view with readOnly true, and a view cookie works only on the app it was opened on', async () => {
    const h = harness(() => T0)
    const { owner } = await onboard(h)
    const view = await opened(h, owner.accountKey)
    const res = await h.request('/api/session', { cookie: view })
    expect(res.status).toBe(200)
    expect(((await res.json()) as SessionView).readOnly).toBe(true)
    const beta = await h.app.request('https://beta.mamoru.lol/api/session', { headers: { cookie: view } }, h.env)
    expect(beta.status).toBe(401)
  })

  test('a view cookie value never passes as a session, nor a session value as a view', async () => {
    const h = harness(() => T0)
    const { cookie, owner } = await onboard(h, PASSKEY_B)
    const view = await opened(h, owner.accountKey)
    const viewValue = view.slice(view.indexOf('=') + 1)
    const sessionValue = cookie.slice(cookie.indexOf('=') + 1)
    expect((await h.request('/api/session', { cookie: `__Host-mamoru_session=${viewValue}` })).status).toBe(401)
    const asView = await h.request('/api/session', { cookie: `__Host-${OPS_VIEW_COOKIE}=${sessionValue}` })
    expect(asView.status).toBe(401)
  })

  test('before the migration every link reads as expired', async () => {
    const h = harness(() => T0)
    h.db.raw.query('DROP TABLE ops_views').run()
    const res = await open(h, b64url(crypto.getRandomValues(new Uint8Array(32))))
    expect(res.status).toBe(404)
    expect((await res.json()) as unknown).toEqual(INVALID)
  })
})
