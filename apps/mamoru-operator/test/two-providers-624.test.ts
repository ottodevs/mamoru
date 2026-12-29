// otto/mamoru#624: what is written for good is read from two trusted providers of different operators, each on its own.
import { describe, expect, test } from 'bun:test'
import { QuotaBook } from '../src/quota.ts'
import { startRpcProxy, TWO_PROVIDERS_METHOD } from '../src/rpc-proxy.ts'

const A = 'https://base-mainnet.a-provider.io/v3/KEYA'
const A2 = 'https://other.a-provider.io/v3/KEYB'
const B = 'https://lb.b-provider.live/ogrpc?key=KEYC'
const PUBLIC = 'https://public.c-provider.org'

async function ask(read: { method: string; params: unknown[] }, o: { upstream?: string; trusted: string[]; says?: Record<string, unknown> }) {
  const asked: { url: string; method: string; params: unknown[] }[] = []
  const fetch = async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { id: number; method: string; params: unknown[] }
    asked.push({ url, method: body.method, params: body.params })
    const says = o.says?.[url] ?? { result: { by: url } }
    return Response.json({ jsonrpc: '2.0', id: body.id, ...(says as object) })
  }
  const proxy = startRpcProxy(o.upstream ?? A, { fetch: fetch as never, trusted: o.trusted, fallbacks: [PUBLIC], logRanges: {}, headLag: 0n, quota: new QuotaBook() })
  try {
    const r = await globalThis.fetch(`${proxy.url}c/x`, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: TWO_PROVIDERS_METHOD, params: [read] }) })
    return { answer: (await r.json()) as { result?: unknown[]; error?: { message: string } }, asked }
  } finally {
    proxy.stop()
  }
}

describe('one read of two trusted providers', () => {
  const RECEIPT = { method: 'eth_getTransactionReceipt', params: ['0x01'] }
  test('both are asked the same, of two operators, never a second key of one nor a public one; both answers come back as they are', async () => {
    for (const read of [RECEIPT, { method: 'eth_getBlockByNumber', params: ['0x50', false] }, { method: 'eth_call', params: [{ to: '0x1', data: '0x2' }, '0x50'] }]) {
      const { answer, asked } = await ask(read, { trusted: [A2, B] })
      expect(answer.result).toEqual([{ by: A }, { by: B }])
      expect(asked).toEqual([{ url: A, ...read }, { url: B, ...read }])
    }
    // Neither is changed by the other: a block one of them does not have is told as such.
    expect((await ask(RECEIPT, { trusted: [B], says: { [B]: { result: null } } })).answer.result).toEqual([{ by: A }, null])
  })
  test('one operator only, or one of the two failing: an error, never one answer', async () => {
    const alone = await ask(RECEIPT, { trusted: [A2] })
    expect(alone.answer.result).toBeUndefined()
    expect(alone.answer.error?.message).toContain('no independent trusted provider')
    expect(alone.asked).toEqual([])
    const failing = await ask(RECEIPT, { trusted: [B], says: { [B]: { error: { code: -32000, message: 'missing trie node' } } } })
    expect(failing.answer).toMatchObject({ error: { message: 'missing trie node' } })
    expect(failing.answer.result).toBeUndefined()
  })
  test('one that does not answer gives its place to a third operator; what one answers is never changed for another', async () => {
    const C = 'https://c-provider.com/v2/KEYD'
    const down = { error: { code: 429, message: 'daily request count exceeded' } }
    const by = (r: { answer: { result?: unknown[] }; asked: { url: string }[] }) => [r.answer.result, r.asked.map((x) => x.url)]
    const trusted = [A2, B, C]
    expect(by(await ask(RECEIPT, { trusted, says: { [A]: down } }))).toEqual([[{ by: C }, { by: B }], [A, B, C]])
    expect(by(await ask(RECEIPT, { trusted, says: { [B]: down } }))).toEqual([[{ by: A }, { by: C }], [A, B, C]])
    for (const result of [null, { by: 'another chain' }]) expect(by(await ask(RECEIPT, { trusted, says: { [B]: { result } } }))).toEqual([[{ by: A }, result], [A, B]])
    // Two of the three down: one answer is left, and that is an error.
    const alone = await ask(RECEIPT, { trusted, says: { [A]: down, [C]: down } })
    expect(alone.answer.result).toBeUndefined()
    expect(alone.answer.error?.message).toContain('daily request count')
  })
  test('only the three reads an outcome rests on', async () => {
    for (const method of ['eth_sendRawTransaction', 'eth_getLogs', 'eth_getBalance', TWO_PROVIDERS_METHOD]) {
      const { answer, asked } = await ask({ method, params: [] }, { trusted: [B] })
      expect(answer.error?.message).toContain('not a read')
      expect(asked).toEqual([])
    }
  })
  test('a fork is one node: its own answer', async () => {
    const { answer, asked } = await ask(RECEIPT, { upstream: 'http://127.0.0.1:9', trusted: [B] })
    expect(answer.result).toEqual([{ by: 'http://127.0.0.1:9' }])
    expect(asked).toHaveLength(1)
  })
})
