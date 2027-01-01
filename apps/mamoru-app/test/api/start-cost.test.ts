// otto/mamoru#667: whether a sign-up pays for itself is decided here, by the /ops flag start_cost and the account's
// environment, and told to the operator in the context it signs. The body is the caller's and decides nothing.
import { describe, expect, test } from 'bun:test'
import type { AppConfig, OwnerResponse } from '@mamoru/domain'
import { operatorSignature } from '../../src/api/accounts/operator.ts'
import { harness, PASSKEY_A, register, sessionCookie } from './helpers.ts'

const SECRET = 'operator-secret-for-tests-only-0123456789'
const LIVE = { LIVE_FUNDS: '1', OPERATOR_URL: 'https://operator.test', OPERATOR_SECRET: SECRET }
type H = ReturnType<typeof harness>

/** A flip of start_cost as /ops writes it. */
function flag(h: H, enabled: boolean, scope: string | null = null) {
  h.db.raw.query("INSERT INTO ops_flag_changes (flag, enabled, author, reason, created_at, accounts) VALUES ('start_cost', ?, 'test', 'test', '2027-01-01T00:00:00Z', ?)").run(enabled ? 1 : 0, scope)
}

async function world(env: 'prod' | 'beta' = 'prod') {
  const seen: { path: string; body: string; headers: Headers }[] = []
  const h = harness(undefined, {
    env: LIVE,
    operatorFetch: async (url: string, init: RequestInit) => {
      seen.push({ path: new URL(url).pathname, body: String(init.body ?? ''), headers: new Headers(init.headers) })
      return Response.json({ ok: true })
    },
  })
  const res = await register(h, PASSKEY_A)
  const owner = (await res.json()) as OwnerResponse
  h.db.raw.query('UPDATE accounts SET env = ? WHERE account_key = ?').run(env, owner.accountKey)
  const send = async (action: string, body: object) => {
    expect((await h.post(`/api/accounts/${owner.accountKey}/${action}`, body, { cookie: sessionCookie(res) })).status).toBe(200)
    return seen.at(-1)!
  }
  return { h, send }
}

const said = (s: { headers: Headers }) => JSON.parse(Buffer.from(s.headers.get('x-mamoru-account')!, 'base64url').toString('utf8')).startCost

describe('activate/prepare', () => {
  test('on: the operator is told, in the context the Worker signs; the body goes as it came', async () => {
    const { h, send } = await world()
    flag(h, true, '*')
    const s = await send('activate/prepare', {})
    expect(said(s)).toBe(true)
    expect(s.body).toBe('{}')
    expect(s.headers.get('x-mamoru-sig')).toBe(await operatorSignature(SECRET, 'POST', s.path, s.headers.get('x-mamoru-account')!, s.body, s.headers.get('x-mamoru-ts')!))
  })

  test('scoped to beta: a beta account pays, a production one does not', async () => {
    const beta = await world('beta')
    flag(beta.h, true, 'beta')
    expect(said(await beta.send('activate/prepare', {}))).toBe(true)
    const prod = await world('prod')
    flag(prod.h, true, 'beta')
    expect(said(await prod.send('activate/prepare', {}))).toBeUndefined()
  })

  test('off, or flags that cannot be read: not charged, whatever the caller says', async () => {
    const { h, send } = await world()
    expect(said(await send('activate/prepare', { startCost: true }))).toBeUndefined()
    flag(h, true, '*')
    expect(said(await send('activate/prepare', { startCost: false }))).toBe(true)
    h.db.raw.query('ALTER TABLE ops_flag_changes RENAME TO gone').run()
    expect(said(await send('activate/prepare', {}))).toBeUndefined()
  })

  test('no other route carries it', async () => {
    const { h, send } = await world()
    flag(h, true, '*')
    for (const p of ['activate', 'transfer/prepare', 'renew/prepare']) expect(said(await send(p, { a: 1 }))).toBeUndefined()
  })
})

test('/api/config carries the most a sign-up costs only where the flag covers the host', async () => {
  const h = harness(undefined, { env: LIVE })
  const max = async (host: string) => ((await (await h.app.request(`https://${host}/api/config`, {}, h.env)).json()) as AppConfig).startCostMaxUsdc
  expect(await max('app.mamoru.lol')).toBeUndefined()
  flag(h, true, 'beta')
  expect(await max('beta.mamoru.lol')).toBe('3000000')
  expect(await max('app.mamoru.lol')).toBeUndefined()
  flag(h, true, '*')
  expect(await max('app.mamoru.lol')).toBe('3000000')
  expect(await max('example.test')).toBeUndefined()
})
