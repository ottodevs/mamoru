import { afterEach, describe, expect, test } from 'bun:test'
import { ApiRequestError, httpClient, type ApiClient } from '../../src/web/api/client.ts'
import { errorText } from '../../src/web/lib/owner-flow.ts'

// otto/mamoru#680: a signed action is sent once, and only what this very approval became is an answer to it. The rest goes on to who sent it
// (lib/lost-answer.ts), which asks.
const ID = '019b5a7e0000' + '5a7e'.repeat(8)
const SIG = { prepareId: ID, credentialId: 'c', authenticatorData: 'a', clientDataJSON: 'c', signature: 's' }
const K = 'acct_5a7e'
const OP = { opId: 'own-1-transfer', kind: 'transfer', state: 'submitted', updatedAt: '2027-01-01T10:00:00.000Z', prepareId: ID }
/** What each move answers: its own status, with the move in it, and the approval that it answers. */
const MOVES: Record<string, { prepareId: string }> = { 'bridge-out': { enabled: true, route: { state: 'sending' }, prepareId: ID } as never, 'eth-convert': { enabled: true, route: null, convert: { state: 'sending' }, prepareId: ID } as never, 'ethereum-sibling': { state: 'sending', offered: false, prepareId: ID } as never }
/** Each route, and what it is in the history where it has a row there. */
const SENDS: [string, (api: ApiClient) => Promise<unknown>, string?][] = [
  ['activate', (a) => a.activate(K, SIG), 'activate'],
  ['transfer', (a) => a.transfer(K, SIG), 'transfer'],
  ['stop', (a) => a.stop(K, SIG), 'exit'],
  ['renew', (a) => a.renew(K, SIG), 'renew'],
  ['strategy-move', (a) => a.strategyMove(K, SIG as never), 'renew'],
  ['return-home', (a) => a.returnHome(K, SIG), 'exit'],
  ['monad-sell', (a) => a.monadSell(K, SIG), 'reduce'],
  ['bridge-out', (a) => a.bridgeOut(K, SIG)],
  ['eth-convert', (a) => a.ethConvert(K, SIG)],
  ['ethereum-sibling', (a) => a.ethereumSibling(K, SIG)],
]
const real = globalThis.fetch
let asked: string[] = []
const answer = (reply: (path: string) => Response | Promise<Response>) => {
  asked = []
  globalThis.fetch = (async (path: string) => (asked.push(path), reply(path))) as unknown as typeof fetch
}
const errorOf = async (p: Promise<unknown>): Promise<ApiRequestError> => p.then(() => expect.unreachable(), (e: unknown) => e as never)

afterEach(() => void (globalThis.fetch = real))

describe('a signed action', () => {
  const others: unknown[] = [null, {}, [], 'ok', { ok: true }, { error: 'x' }, { ...OP, prepareId: 'f'.repeat(44) }, { ...OP, prepareId: undefined }, { ...OP, state: 'sent' }, { enabled: true, route: null, prepareId: ID }, { enabled: true, route: { state: 'sending' } }, { state: 'none', offered: true, prepareId: ID }, { state: 'sending', offered: false }]
  for (const body of others)
    test(`a 200 that says ${JSON.stringify(body)} says nothing of it, and it is never sent again by itself`, async () => {
      for (const [action, send] of SENDS) {
        answer(() => Response.json(body))
        const e = await errorOf(send(httpClient))
        expect([action, e.code, asked.length]).toEqual([action, 'SEND_UNKNOWN', 1])
        expect(e.message).not.toMatch(/nothing was sent|try again/i)
      }
    })

  test('its own operation, or its own move, is the answer', async () => {
    for (const [action, send, kind] of SENDS) {
      const body = MOVES[action] ?? { ...OP, kind }
      answer(() => Response.json(body))
      expect([action, await send(httpClient)]).toEqual([action, body] as never)
      // What another one answers is not, be it with this approval's own id.
      for (const other of kind ? [MOVES['bridge-out'], ...['activate', 'transfer', 'exit', 'renew', 'reduce', 'enter'].filter((k) => k !== kind).map((k) => ({ ...OP, kind: k }))] : [OP]) {
        answer(() => Response.json(other))
        expect([action, (other as { kind?: string }).kind, (await errorOf(send(httpClient))).code]).toEqual([action, (other as { kind?: string }).kind, 'SEND_UNKNOWN'])
      }
    }
  })

  test('an operator from before the approvals had a time in their id names none: its answer is taken', async () => {
    const before = { ...SIG, prepareId: '5a7e'.repeat(8) }
    const { prepareId: _, ...unnamed } = OP
    answer(() => Response.json(unnamed))
    expect(await httpClient.transfer(K, before)).toEqual(unnamed as never)
    const { prepareId: __, ...move } = MOVES['ethereum-sibling']!
    answer(() => Response.json(move))
    expect(await httpClient.ethereumSibling(K, before)).toEqual(move as never)
    answer(() => Response.json(OP))
    expect((await errorOf(httpClient.transfer(K, before))).code).toBe('SEND_UNKNOWN')
  })

  test('an error goes on as it came, sent once: who sent it knows what to do with it', async () => {
    for (const [status, body] of [[409, { error: 'no', code: 'INSUFFICIENT_FUNDS' }], [503, { error: 'no', code: 'OPERATOR_UNAVAILABLE' }], [500, { error: 'no' }]] as const)
      for (const [action, send] of SENDS) {
        answer(() => Response.json(body, { status }))
        expect([action, await errorOf(send(httpClient)), asked.length]).toMatchObject([action, { status, message: 'no', code: 'code' in body ? body.code : undefined }, 1])
      }
    for (const [reply, name] of [[() => Promise.reject(new TypeError('Failed to fetch')), 'TypeError'], [() => new Response('<html>'), 'SyntaxError'], [() => new Response('{"opId":"own-'), 'SyntaxError']] as const) {
      answer(reply)
      expect([(await errorOf(httpClient.transfer(K, SIG))).name, asked.length]).toEqual([name, 1])
    }
  })

  test('a connection that hangs is cut; a read that hangs says so in words', async () => {
    const real = AbortSignal.timeout
    const limits: number[] = []
    AbortSignal.timeout = (ms) => (limits.push(ms), AbortSignal.abort(new DOMException('signal timed out', 'TimeoutError')))
    try {
      globalThis.fetch = ((_: string, init: RequestInit) => new Promise((_ok, cut) => (init.signal!.aborted ? cut(init.signal!.reason) : undefined))) as unknown as typeof fetch
      for (const [action, send] of SENDS) expect([action, (await errorOf(send(httpClient))).name]).toEqual([action, 'TimeoutError'])
      expect(errorText(await errorOf(httpClient.ops(K)))).toBe('Mamoru did not answer. Try again.')
    } finally {
      AbortSignal.timeout = real
    }
    expect(Math.min(...limits)).toBeGreaterThan(90_000)
  })
})

test('the choice of a strategy that nobody answers is cut after three minutes, and each read of it after twenty seconds (otto/mamoru#682)', async () => {
  const was = AbortSignal.timeout
  const limits: number[] = []
  AbortSignal.timeout = (ms) => (limits.push(ms), AbortSignal.abort(new DOMException('signal timed out', 'TimeoutError')))
  globalThis.fetch = ((_: string, init: RequestInit) => Promise.reject(init.signal!.reason)) as unknown as typeof fetch
  try {
    expect((await errorOf(httpClient.strategyChoose(K, {} as never))).name).toBe('TimeoutError')
    expect((await errorOf(httpClient.strategy(K))).name).toBe('TimeoutError')
  } finally {
    AbortSignal.timeout = was
  }
  expect(limits).toEqual([180_000, 20_000])
})

test('refused because an earlier approval has not ended: it says so in the words of the app, whatever the operator wrote', async () => {
  const no = (code: string) => answer(() => Response.json({ error: 'still being settled from the chain', code }, { status: 409 }))
  no('OWNER_OP_SETTLING')
  const e = await errorOf(httpClient.stop(K, SIG))
  expect([errorText(e), e.code, e.status]).toEqual(['An earlier approval is still going through. Try again in a minute.', 'OWNER_OP_SETTLING', 409])
  // Any other refusal keeps its own words.
  no('OTHER')
  expect(errorText(await errorOf(httpClient.stop(K, SIG)))).toBe('still being settled from the chain')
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
