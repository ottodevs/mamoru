import { describe, expect, test } from 'bun:test'
import type { AccountContext, AppConfig, OwnerResponse } from '@mamoru/domain'
import { operatorSignature } from '../../src/api/accounts/operator.ts'
import { harness, register, ORIGIN, PASSKEY_A, PASSKEY_B, sessionCookie } from './helpers.ts'

const OPERATOR_URL = 'https://operator.test'
const OPERATOR_SECRET = 'operator-secret-for-tests-only-0123456789'
const LIVE = { LIVE_FUNDS: '1', OPERATOR_URL, OPERATOR_SECRET }

type Seen = { url: string; method: string; headers: Headers; body: string }

function fakeOperator(reply: (s: Seen) => Response = () => Response.json({ ok: true }, { status: 200 })) {
  const seen: Seen[] = []
  const fetch = async (input: string, init: RequestInit) => {
    const s: Seen = { url: input, method: init.method ?? 'GET', headers: new Headers(init.headers), body: typeof init.body === 'string' ? init.body : '' }
    seen.push(s)
    return reply(s)
  }
  return { seen, fetch }
}

async function onboard(h: ReturnType<typeof harness>, passkey = PASSKEY_A) {
  const res = await register(h, passkey)
  return { cookie: sessionCookie(res), owner: (await res.json()) as OwnerResponse }
}

// Reference signature computed the same way the forward() route does, via the real (exported) function — not a
// second hand-rolled HMAC, so this test cannot drift from what operatorSignature actually signs.
const hmac = (method: string, path: string, header: string, body: string, ts: string) => operatorSignature(OPERATOR_SECRET, method, path, header, body, ts)

describe('live config', () => {
  test('LIVE_FUNDS=1 with an operator opens the gate with the 100 USDC cap', async () => {
    const h = harness(undefined, { env: LIVE })
    const c = (await (await h.request('/api/config')).json()) as AppConfig
    expect(c).toMatchObject({ fundsGate: 'live', dryRun: false, capUsdc: '100000000' })
  })
  test('without an operator URL the config stays closed', async () => {
    const h = harness(undefined, { env: { LIVE_FUNDS: '1' } })
    const c = (await (await h.request('/api/config')).json()) as AppConfig
    expect(c).toMatchObject({ fundsGate: 'closed', dryRun: true })
    expect(c.capUsdc).toBeUndefined()
  })
})

describe('operator proxy', () => {
  test('unauthenticated -> 401 and nothing forwarded', async () => {
    const op = fakeOperator()
    const h = harness(undefined, { env: LIVE, operatorFetch: op.fetch })
    const { owner } = await onboard(h)
    expect((await h.request(`/api/accounts/${owner.accountKey}/funding`)).status).toBe(401)
    expect((await h.post(`/api/accounts/${owner.accountKey}/activate/prepare`, {})).status).toBe(401)
    expect(op.seen).toHaveLength(0)
  })

  test("another user's account -> 404, nothing forwarded", async () => {
    const op = fakeOperator()
    const h = harness(undefined, { env: LIVE, operatorFetch: op.fetch })
    const a = await onboard(h, PASSKEY_A)
    const b = await onboard(h, PASSKEY_B)
    expect((await h.request(`/api/accounts/${a.owner.accountKey}/funding`, { cookie: b.cookie })).status).toBe(404)
    expect((await h.post(`/api/accounts/${a.owner.accountKey}/stop`, {}, { cookie: b.cookie })).status).toBe(404)
    expect(op.seen).toHaveLength(0)
  })

  test('POST without the app origin -> 403', async () => {
    const op = fakeOperator()
    const h = harness(undefined, { env: LIVE, operatorFetch: op.fetch })
    const { cookie, owner } = await onboard(h)
    const res = await h.post(`/api/accounts/${owner.accountKey}/transfer/prepare`, {}, { cookie, origin: 'https://evil.test' })
    expect(res.status).toBe(403)
    expect(op.seen).toHaveLength(0)
  })

  test('GET forwards path+search with the account context and a correct HMAC; status and JSON pass through', async () => {
    const op = fakeOperator(() => Response.json({ ops: [] }, { status: 202 }))
    const h = harness(undefined, { env: LIVE, operatorFetch: op.fetch })
    const { cookie, owner } = await onboard(h)
    const path = `/api/accounts/${owner.accountKey}/ops?after=op-1`
    const res = await h.request(path, { cookie })
    expect(res.status).toBe(202)
    expect(await res.json()).toEqual({ ops: [] })

    const [s] = op.seen
    expect(s!.url).toBe(OPERATOR_URL + path)
    expect(s!.method).toBe('GET')
    const header = s!.headers.get('x-mamoru-account')!
    expect(header).toMatch(/^[A-Za-z0-9_-]+$/)
    const ctx = JSON.parse(Buffer.from(header, 'base64url').toString('utf8')) as AccountContext
    expect(ctx).toMatchObject({ accountKey: owner.accountKey, chainId: 8453, address: owner.address, owners: owner.owners, passkey: PASSKEY_A })
    expect(ctx.saltNonce).toMatch(/^\d+$/)
    const ts = s!.headers.get('x-mamoru-ts')!
    expect(ts).toMatch(/^\d+$/)
    expect(Math.abs(Date.now() / 1000 - Number(ts))).toBeLessThan(5)
    expect(s!.headers.get('x-mamoru-sig')).toBe(await hmac('GET', path, header, '', ts))
  })

  test('POST forwards the raw body and signs it', async () => {
    const op = fakeOperator((s) => Response.json({ echoed: JSON.parse(s.body) }))
    const h = harness(undefined, { env: LIVE, operatorFetch: op.fetch })
    const { cookie, owner } = await onboard(h)
    const path = `/api/accounts/${owner.accountKey}/transfer/prepare`
    const raw = '{"to":"0x0000000000000000000000000000000000000001","amountUsdc":"1000000"}'
    const res = await h.request(path, { method: 'POST', body: raw, cookie, headers: { 'content-type': 'application/json', origin: ORIGIN } })
    expect(res.status).toBe(200)
    expect(((await res.json()) as { echoed: unknown }).echoed).toEqual(JSON.parse(raw))
    const s = op.seen[0]!
    expect(s.body).toBe(raw)
    expect(s.headers.get('x-mamoru-sig')).toBe(await hmac('POST', path, s.headers.get('x-mamoru-account')!, raw, s.headers.get('x-mamoru-ts')!))
  })

  test('every live route is forwarded', async () => {
    const op = fakeOperator()
    const h = harness(undefined, { env: LIVE, operatorFetch: op.fetch })
    const { cookie, owner } = await onboard(h)
    const k = owner.accountKey
    for (const p of ['activate/prepare', 'activate', 'transfer/prepare', 'transfer', 'stop/prepare', 'stop', 'bridge-out/prepare', 'bridge-out']) {
      // otto/mamoru#430: a Stop prepare without the builder's input is forwarded, then refused (stop-build.test.ts).
      expect((await h.post(`/api/accounts/${k}/${p}`, {}, { cookie })).status).toBe(p === 'stop/prepare' ? 502 : 200)
    }
    expect((await h.request(`/api/accounts/${k}/funding`, { cookie })).status).toBe(200)
    expect((await h.request(`/api/accounts/${k}/withdraw-assets`, { cookie })).status).toBe(200)
    expect((await h.request(`/api/accounts/${k}/bridge-out`, { cookie })).status).toBe(200)
    expect(op.seen.map((s) => new URL(s.url).pathname.split('/').slice(4).join('/'))).toEqual([
      'activate/prepare', 'activate', 'transfer/prepare', 'transfer', 'stop/prepare', 'stop', 'bridge-out/prepare', 'bridge-out', 'funding', 'withdraw-assets', 'bridge-out',
    ])
  })

  test('body over 8KB -> 413, nothing forwarded', async () => {
    const op = fakeOperator()
    const h = harness(undefined, { env: LIVE, operatorFetch: op.fetch })
    const { cookie, owner } = await onboard(h)
    const res = await h.post(`/api/accounts/${owner.accountKey}/activate`, { pad: 'x'.repeat(9000) }, { cookie })
    expect(res.status).toBe(413)
    expect(op.seen).toHaveLength(0)
  })

  test('operator down -> 503 OPERATOR_UNAVAILABLE', async () => {
    const h = harness(undefined, { env: LIVE, operatorFetch: async () => { throw new TypeError('connect ECONNREFUSED') } })
    const { cookie, owner } = await onboard(h)
    const res = await h.request(`/api/accounts/${owner.accountKey}/funding`, { cookie })
    expect(res.status).toBe(503)
    expect(await res.json()).toMatchObject({ code: 'OPERATOR_UNAVAILABLE' })
  })

  // otto/mamoru#680: a signed action whose answer was lost may be on its way, and the Worker never says that nothing was sent.
  const SENDS = ['activate', 'transfer', 'stop', 'renew', 'bridge-out', 'eth-convert', 'migrate-v4', 'ethereum-sibling', 'return-home', 'monad-sell']
  const LOST: [string, () => Response][] = [
    ['no answer at all', () => { throw new TypeError('connect ECONNRESET') }],
    ['a timeout', () => { throw new DOMException('The operation timed out.', 'TimeoutError') }],
    // The pages of before read "nothing left" in what has no code of the operator's.
    ['a page of a gateway', () => new Response('<html>', { status: 502 })],
    ['a refusal of a proxy', () => new Response('Request Timeout', { status: 408 })],
    ['a failure with no code', () => Response.json({ error: 'nothing was sent, try again' }, { status: 503 })],
    ['a code that is none', () => Response.json({ error: 'x', code: 524 }, { status: 524 })],
  ]
  for (const [what, reply] of LOST) {
    test(`a signed action with ${what}: unknown, never "nothing was sent"`, async () => {
      const op = fakeOperator(reply)
      const h = harness(undefined, { env: LIVE, operatorFetch: op.fetch })
      const { cookie, owner } = await onboard(h)
      for (const action of SENDS) {
        const res = await h.post(`/api/accounts/${owner.accountKey}/${action}`, {}, { cookie })
        const body = (await res.json()) as { error: string; code: string }
        expect([action, res.status, body.code]).toEqual([action, 504, 'SEND_UNKNOWN'])
        expect(body.error).not.toMatch(/nothing was sent|try again/i)
      }
      // Each one left once: the Worker never sends an approval again by itself.
      expect(op.seen).toHaveLength(SENDS.length)
    })
  }

  test('an answer of the operator goes on as it came, a failure too: what it means is not for the Worker to say', async () => {
    for (const [status, body] of [[409, { error: 'no', code: 'INSUFFICIENT_FUNDS' }], [503, { error: 'no', code: 'REMOTE_UNAVAILABLE' }], [502, { error: 'no', code: 'BRIDGE_FAILED' }], [500, { error: 'no', code: 'OPERATOR_ERROR' }]] as const) {
      const op = fakeOperator(() => Response.json(body, { status }))
      const h = harness(undefined, { env: LIVE, operatorFetch: op.fetch })
      const { cookie, owner } = await onboard(h)
      for (const path of ['transfer', 'bridge-out', 'bridge-out/prepare']) {
        const res = await h.post(`/api/accounts/${owner.accountKey}/${path}`, {}, { cookie })
        expect([path, res.status, await res.json()]).toEqual([path, status, body])
      }
    }
    // What only prepares or reads sends nothing: a gateway's answer is its answer.
    const op = fakeOperator(() => Response.json({ error: 'a gateway' }, { status: 524 }))
    const h = harness(undefined, { env: LIVE, operatorFetch: op.fetch })
    const { cookie, owner } = await onboard(h)
    expect((await h.post(`/api/accounts/${owner.accountKey}/bridge-out/prepare`, {}, { cookie })).status).toBe(524)
    expect((await h.request(`/api/accounts/${owner.accountKey}/ops`, { cookie })).status).toBe(524)
  })

  test('only a signed action is ever "being checked": a question, or a path that is no submit, without an answer is not', async () => {
    const h = harness(undefined, { env: LIVE, operatorFetch: async () => { throw new TypeError('connect ECONNRESET') } })
    const { cookie, owner } = await onboard(h)
    for (const [path, body] of [['approval', { prepareId: 'x' }], ['transfer/prepare', {}], ['stop/prepare', {}]] as const) expect([path, ((await (await h.post(`/api/accounts/${owner.accountKey}/${path}`, body, { cookie })).json()) as { code: string }).code]).toEqual([path, 'OPERATOR_UNAVAILABLE'])
  })

  test('a prepare without an answer, and a send that never left: Mamoru is not answering', async () => {
    const said = { error: 'Mamoru is not answering. Try again in a minute.', code: 'OPERATOR_UNAVAILABLE' }
    const h = harness(undefined, { env: LIVE, operatorFetch: async () => { throw new TypeError('connect ECONNREFUSED') } })
    const { cookie, owner } = await onboard(h)
    const res = await h.post(`/api/accounts/${owner.accountKey}/transfer/prepare`, {}, { cookie })
    expect([res.status, await res.json()]).toEqual([503, said])

    const op = fakeOperator()
    const off = harness(undefined, { env: { ...LIVE, OPERATOR_SECRET: undefined }, operatorFetch: op.fetch })
    const b = await onboard(off)
    const none = await off.post(`/api/accounts/${b.owner.accountKey}/transfer`, {}, { cookie: b.cookie })
    expect([none.status, await none.json()]).toEqual([503, said])
    expect(op.seen).toHaveLength(0)
  })

  test('live funds off -> 503, nothing forwarded', async () => {
    const op = fakeOperator()
    const h = harness(undefined, { operatorFetch: op.fetch })
    const { cookie, owner } = await onboard(h)
    expect((await h.request(`/api/accounts/${owner.accountKey}/funding`, { cookie })).status).toBe(503)
    expect(op.seen).toHaveLength(0)
  })
})
