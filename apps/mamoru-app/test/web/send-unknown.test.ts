import { afterEach, describe, expect, test } from 'bun:test'
import { ApiRequestError, httpClient, type ApiClient } from '../../src/web/api/client.ts'
import { errorText } from '../../src/web/lib/owner-flow.ts'

// otto/mamoru#680: what the browser can say of a signed action whose answer did not come, or came from somebody else.
const SIG = { prepareId: 'p_5a7e', credentialId: 'c', authenticatorData: 'a', clientDataJSON: 'c', signature: 's' }
const K = 'acct_5a7e'
const OP = { opId: 'own-1-transfer', kind: 'transfer', state: 'submitted', updatedAt: '2027-01-01T10:00:00.000Z', prepareId: 'p_5a7e' }
/** What each move answers: its own status, with the move in it. */
const MOVES: Record<string, unknown> = { 'bridge-out': { enabled: true, route: { state: 'sending' } }, 'eth-convert': { enabled: true, route: null, convert: { state: 'sending' } }, 'ethereum-sibling': { state: 'sending', offered: false } }
const SENDS: [string, (api: ApiClient) => Promise<unknown>][] = [
  ['activate', (a) => a.activate(K, SIG)],
  ['transfer', (a) => a.transfer(K, SIG)],
  ['stop', (a) => a.stop(K, SIG)],
  ['renew', (a) => a.renew(K, SIG)],
  ['strategy-move', (a) => a.strategyMove(K, SIG as never)],
  ['return-home', (a) => a.returnHome(K, SIG)],
  ['monad-sell', (a) => a.monadSell(K, SIG)],
  ['bridge-out', (a) => a.bridgeOut(K, SIG)],
  ['eth-convert', (a) => a.ethConvert(K, SIG)],
  ['ethereum-sibling', (a) => a.ethereumSibling(K, SIG)],
]
const real = { fetch: globalThis.fetch, onLine: Object.getOwnPropertyDescriptor(globalThis.navigator, 'onLine') }
let asked: string[] = []
const answer = (reply: (path: string) => Response | Promise<Response>) => {
  asked = []
  globalThis.fetch = (async (path: string) => (asked.push(path), reply(path))) as unknown as typeof fetch
}
const online = (v: boolean) => Object.defineProperty(globalThis.navigator, 'onLine', { value: v, configurable: true })
const errorOf = async (p: Promise<unknown>): Promise<ApiRequestError> => p.then(() => expect.unreachable(), (e: unknown) => e as never)

afterEach(() => {
  globalThis.fetch = real.fetch
  if (real.onLine) Object.defineProperty(globalThis.navigator, 'onLine', real.onLine)
  else delete (globalThis.navigator as { onLine?: boolean }).onLine
})

describe('a signed action', () => {
  const unknown: [string, () => Response | Promise<Response>][] = [
    ['the connection was cut', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['a page in place of the answer', () => new Response('<html>error 524</html>', { status: 524 })],
    ['an answer that stops half way', () => new Response('{"opId":"own-', { status: 200 })],
    ['an error of the Worker with no word of its own', () => Response.json({ error: 'Something failed on our side. Try again.' }, { status: 500 })],
    ['an error the operator did not expect', () => Response.json({ error: 'x', code: 'OPERATOR_ERROR' }, { status: 500 })],
    ['the same, as it was going down', () => Response.json({ error: 'x', code: 'OPERATOR_ERROR' }, { status: 503 })],
    ['a failure while it was being sent', () => Response.json({ error: 'The move did not go through.', code: 'BRIDGE_FAILED' }, { status: 502 })],
    ['a page of a proxy that says 503', () => new Response('<html>', { status: 503 })],
    ['a 200 with a page in it', () => new Response('<html>')],
    ...[null, {}, { ok: true }, { error: 'x' }, { ...OP, prepareId: 'p_other' }, { ...OP, state: 'sent' }, { enabled: true, route: null }, { state: 'none', offered: true }].map((body): [string, () => Response] => [`a 200 that says ${JSON.stringify(body)}`, () => Response.json(body)]),
  ]
  for (const [what, reply] of unknown) {
    test(`${what}: unknown, and never sent again by itself`, async () => {
      for (const [action, send] of SENDS) {
        answer(reply)
        const e = await errorOf(send(httpClient))
        expect([action, e.code, asked.length]).toEqual([action, 'SEND_UNKNOWN', 1])
        expect(e.message).not.toMatch(/nothing was sent|try again/i)
      }
    })
  }

  test('its own operation, or its own move, is the answer', async () => {
    for (const [action, send] of SENDS) {
      const body = MOVES[action] ?? OP
      answer(() => Response.json(body))
      expect([action, await send(httpClient)]).toEqual([action, body] as never)
      // What another one answers is not.
      answer(() => Response.json(MOVES[action] ? OP : MOVES['bridge-out']))
      expect([action, (await errorOf(send(httpClient))).code]).toEqual([action, 'SEND_UNKNOWN'])
    }
    // An operator from before they had names.
    const { prepareId: _, ...unnamed } = OP
    answer(() => Response.json(unnamed))
    expect(await httpClient.transfer(K, SIG)).toEqual(unnamed as never)
  })

  test('a refusal keeps its own words', async () => {
    for (const [status, body] of [[409, { error: 'no', code: 'INSUFFICIENT_FUNDS' }], [503, { error: 'no', code: 'OPERATOR_UNAVAILABLE' }], [404, { error: 'Account not found.' }]] as const) {
      answer(() => Response.json(body, { status }))
      const e = await errorOf(httpClient.transfer(K, SIG))
      expect([e.status, e.message]).toEqual([status, 'no' === body.error ? 'no' : 'Account not found.'])
    }
  })

  test('a connection that hangs is cut, and then it is unknown too; a read that hangs says so in words', async () => {
    const real = AbortSignal.timeout
    const limits: number[] = []
    AbortSignal.timeout = (ms) => (limits.push(ms), AbortSignal.abort(new DOMException('signal timed out', 'TimeoutError')))
    try {
      globalThis.fetch = ((_: string, init: RequestInit) => new Promise((_ok, cut) => (init.signal!.aborted ? cut(init.signal!.reason) : undefined))) as unknown as typeof fetch
      for (const [action, send] of SENDS) expect([action, (await errorOf(send(httpClient))).code]).toEqual([action, 'SEND_UNKNOWN'])
      expect(errorText(await errorOf(httpClient.ops(K)))).toBe('Mamoru did not answer. Try again.')
    } finally {
      AbortSignal.timeout = real
    }
    expect(Math.min(...limits)).toBeGreaterThan(90_000)
  })

  test('with no connection nothing leaves, and it says so', async () => {
    online(false)
    answer(() => Promise.reject(new TypeError('Failed to fetch')))
    const e = await errorOf(httpClient.transfer(K, SIG))
    expect([e.code, e.message, asked]).toEqual(['OFFLINE', 'You are offline. Try again when you are back.', ['/api/config']])
    // A browser that is wrong about it still sends.
    answer((path) => Response.json(path === '/api/config' ? {} : OP))
    expect(await httpClient.transfer(K, SIG)).toMatchObject({ opId: 'own-1-transfer' })
    // Nor is an answer that is an error, or no JSON, a cut connection.
    for (const config of [() => Response.json({ error: 'x' }, { status: 500 }), () => new Response('<html>')]) {
      answer((path) => (path === '/api/config' ? config() : Response.json(OP)))
      expect(await httpClient.transfer(K, SIG)).toMatchObject({ opId: 'own-1-transfer' })
    }
  })
})

test('a prepare or a read that fails is not a lost send', async () => {
  answer(() => Promise.reject(new TypeError('Failed to fetch')))
  for (const p of [() => httpClient.stopPrepare(K), () => httpClient.ops(K)]) expect((await errorOf(p())).code).not.toBe('SEND_UNKNOWN')
})

test('what came of an approval is asked by its id, and the question does not hang', async () => {
  const was = AbortSignal.timeout
  let limit = 0
  let sent: unknown
  AbortSignal.timeout = (ms) => ((limit = ms), was(ms))
  globalThis.fetch = (async (path: string, init: RequestInit) => ((sent = [path, init.method, init.body]), Response.json({ state: 'in-hand' }))) as unknown as typeof fetch
  try {
    expect(await httpClient.approval(K, 'p_5a7e')).toEqual({ state: 'in-hand' })
  } finally {
    AbortSignal.timeout = was
  }
  expect([sent, limit]).toEqual([[`/api/accounts/${K}/approval`, 'POST', '{"prepareId":"p_5a7e"}'], 20_000])
  answer(() => Promise.reject(new TypeError('Failed to fetch')))
  expect((await errorOf(httpClient.approval(K, 'p_5a7e'))).code).not.toBe('SEND_UNKNOWN')
})
