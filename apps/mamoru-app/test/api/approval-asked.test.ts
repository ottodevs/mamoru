import { describe, expect, test } from 'bun:test'
import type { AccountContext, OwnerResponse } from '@mamoru/domain'
import { MAX_BODY_BYTES, operatorSignature } from '../../src/api/accounts/operator.ts'
import { resetOperatorHealth } from '../../src/api/sleeves.ts'
import { harness, PASSKEY_A, PASSKEY_B, register, sessionCookie } from './helpers.ts'

// otto/mamoru#680: the app asks what came of an approval whose answer was lost. "never" gives the button back, so the Worker passes it on
// only when the operator of that account's chain said it, in its exact form.

const SECRET = 'operator-secret-for-tests-only-0123456789'
const LIVE = { LIVE_FUNDS: '1', OPERATOR_URL: 'https://operator.test', OPERATOR_SECRET: SECRET, OPERATOR_URL_143: 'https://operator-monad.test' }
const ID = `01a2d1167d41${'5a'.repeat(16)}`
const OP = { opId: 'own-3-transfer', kind: 'transfer', state: 'submitted', updatedAt: '2027-01-01T10:00:00.000Z', prepareId: ID }

type Seen = { url: string; method: string; headers: Headers; body: string }
function world(reply: (s: Seen) => Response | Promise<Response>, env: Record<string, unknown> = LIVE) {
  resetOperatorHealth()
  const seen: Seen[] = []
  const h = harness(undefined, {
    env,
    operatorFetch: async (url: string, init: RequestInit) => {
      if (url.endsWith('/health')) return Response.json({ ok: true, chainId: url.includes('monad') ? 143 : 8453 })
      const s = { url, method: init.method ?? 'GET', headers: new Headers(init.headers), body: String(init.body ?? '') }
      seen.push(s)
      return reply(s)
    },
  })
  const owner = async (passkey = PASSKEY_A) => {
    const res = await register(h, passkey)
    const cookie = sessionCookie(res)
    const { accountKey } = (await res.json()) as OwnerResponse
    const ask = async (body: unknown = { prepareId: ID }, o: { key?: string; cookie?: string; origin?: string } = {}) => {
      const r = await h.post(`/api/accounts/${o.key ?? accountKey}/approval`, body, { cookie, ...o })
      return { status: r.status, body: (await r.json()) as Record<string, unknown> }
    }
    return { accountKey, cookie, ask }
  }
  return { h, seen, owner }
}
const NOT_CHECKED = { status: 502, body: { error: 'Mamoru could not check that approval.', code: 'APPROVAL_NOT_CHECKED' } }
const NOT_ANSWERING = { status: 503, body: { error: 'Mamoru is not answering. Try again in a minute.', code: 'OPERATOR_UNAVAILABLE' } }

describe('what came of an approval, through the Worker', () => {
  test('the three answers pass, signed for this account', async () => {
    const MOVE = { kind: 'eth-convert', state: 'failed' }
    for (const answer of [{ state: 'never' }, { state: 'in-hand' }, { state: 'sent', prepareId: ID, op: OP }, { state: 'sent', prepareId: ID, op: { ...OP, state: 'failed' } }, { state: 'sent', prepareId: ID, move: MOVE }]) {
      const w = world(() => Response.json(answer))
      const a = await w.owner()
      expect(await a.ask()).toEqual({ status: 200, body: answer })
      const [s] = w.seen
      const path = `/api/accounts/${a.accountKey}/approval`
      expect([s!.url, s!.method, s!.body]).toEqual([LIVE.OPERATOR_URL + path, 'POST', JSON.stringify({ prepareId: ID })])
      const header = s!.headers.get('x-mamoru-account')!
      expect((JSON.parse(Buffer.from(header, 'base64url').toString()) as AccountContext).accountKey).toBe(a.accountKey)
      expect(s!.headers.get('x-mamoru-sig')).toBe(await operatorSignature(SECRET, 'POST', path, header, s!.body, s!.headers.get('x-mamoru-ts')!))
    }
  })

  const ELSE: [string, () => Response][] = [
    ['an operator from before the question', () => Response.json({ error: 'not found' }, { status: 404 })],
    ['its word that it does not know', () => Response.json({ error: 'what came of that approval is not known here', code: 'APPROVAL_NOT_KEPT' }, { status: 409 })],
    ['a refusal', () => Response.json({ error: 'unauthorized', code: 'OPERATOR_AUTH' }, { status: 401 })],
    ['"never" in a refusal', () => Response.json({ state: 'never' }, { status: 404 })],
    ['"never" with another status of success', () => Response.json({ state: 'never' }, { status: 202 })],
    ['"never" with something else', () => Response.json({ state: 'never', code: 'X' })],
    ['a 200 with something else', () => Response.json({ ok: true })],
    ['a 200 with nothing', () => new Response('')],
    ['a page', () => new Response('<html>never</html>', { headers: { 'content-type': 'text/html' } })],
    ['the word alone', () => Response.json('never')],
    ['the operation of another approval', () => Response.json({ state: 'sent', prepareId: ID, op: { ...OP, prepareId: ID.replace('5a', '5b') } })],
    ['what is not an operation', () => Response.json({ state: 'sent', prepareId: ID, op: { ok: true } })],
  ]
  for (const [what, reply] of ELSE)
    test(`${what}: it could not be checked`, async () => {
      expect(await (await world(reply).owner()).ask()).toEqual(NOT_CHECKED)
    })

  const AWAY: [string, () => Response][] = [
    ['no answer', () => { throw new TypeError('connect ECONNRESET') }],
    ['a timeout', () => { throw new DOMException('The operation timed out.', 'TimeoutError') }],
    ['a gateway that gave up', () => new Response('<html>', { status: 524 })],
    ['"never" from something that failed', () => Response.json({ state: 'never' }, { status: 502 })],
    ['a busy operator', () => Response.json({ error: 'busy', code: 'OPERATOR_BUSY' }, { status: 503 })],
    ['too many questions', () => Response.json({ error: 'too many', code: 'APPROVAL_RATE_LIMIT' }, { status: 429 })],
  ]
  for (const [what, reply] of AWAY)
    test(`${what}: to be asked again`, async () => {
      expect(await (await world(reply).owner()).ask()).toEqual(NOT_ANSWERING)
    })

  test('no operator set: nothing is asked and nothing is said of it', async () => {
    const w = world(() => Response.json({ state: 'never' }), { ...LIVE, OPERATOR_SECRET: undefined })
    expect(await (await w.owner()).ask()).toEqual(NOT_ANSWERING)
    expect(w.seen).toHaveLength(0)
  })

  test('the guards of a submit: a session, of that account, from the app, and a small body', async () => {
    const w = world(() => Response.json({ state: 'never' }))
    const [a, b] = [await w.owner(), await w.owner(PASSKEY_B)]
    expect((await w.h.post(`/api/accounts/${a.accountKey}/approval`, { prepareId: ID })).status).toBe(401)
    expect((await b.ask(undefined, { key: a.accountKey })).status).toBe(404)
    expect((await a.ask(undefined, { key: crypto.randomUUID() })).status).toBe(404)
    expect((await a.ask(undefined, { origin: 'https://evil.test' })).status).toBe(403)
    expect((await a.ask({ prepareId: 'a'.repeat(MAX_BODY_BYTES) })).status).toBe(413)
    expect(w.seen).toHaveLength(0)
  })

  test('an id that is none goes the same way and gets the same answer', async () => {
    const w = world(() => Response.json({ state: 'never' }))
    const a = await w.owner()
    for (const body of [{}, { prepareId: '' }, { prepareId: null }, { prepareId: 7 }, { prepareId: [ID] }, { prepareId: 'x' }, null, []]) expect(await a.ask(body)).toEqual({ status: 200, body: { state: 'never' } })
    expect(w.seen).toHaveLength(8)
  })

  test("the account on Monad is asked about at Monad's operator, and at no other", async () => {
    const w = world((s) => Response.json({ state: s.url.startsWith(LIVE.OPERATOR_URL_143) ? 'in-hand' : 'never' }))
    w.h.db.raw.query(`INSERT INTO ops_flag_changes (flag, enabled, author, reason, created_at) VALUES ('monad_sleeves', 1, 'ot', 'test', '2026-10-23T00:00:00Z')`).run()
    const a = await w.owner()
    const key = crypto.randomUUID()
    w.h.db.raw
      .query(`INSERT INTO accounts (account_key, user_id, chain_id, address, owners_json, passkey_credential_id, passkey_x, passkey_y, salt_nonce, preset, policy_version, created_at, env, is_test, remote_json)
        SELECT ?, user_id, 143, ?, owners_json, passkey_credential_id, passkey_x, passkey_y, salt_nonce, preset, policy_version, created_at, env, is_test, '{"chainId":143}' FROM accounts WHERE account_key = ?`)
      .run(key, `0x${'5a7e'.repeat(10)}`, a.accountKey)
    // A sale there: prepared, sent and asked about at the same one.
    for (const path of ['monad-sell/prepare', 'monad-sell']) await w.h.post(`/api/accounts/${key}/${path}`, { prepareId: ID }, { cookie: a.cookie })
    expect((await a.ask(undefined, { key })).body).toEqual({ state: 'in-hand' })
    expect(w.seen.map((s) => new URL(s.url).href)).toEqual(['monad-sell/prepare', 'monad-sell', 'approval'].map((path) => `https://operator-monad.test/api/accounts/${key}/${path}`))
  })
})
