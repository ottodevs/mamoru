// otto/mamoru#419: the proxy's read cache. Unit rules, then requests per review measured on a fake chain behind the
// proxy, with and without it: accounts reviewed at staggered heads, as the live engines are.
import { describe, expect, test } from 'bun:test'
import { createPublicClient, http } from 'viem'
import type { Address } from '@mamoru/domain'
import { historyCursor, observe, type ObserveInput } from '@mamoru/rpc'
import { FakeChain } from '../../../packages/rpc/test/fake-chain.ts'
import { FINAL_MARGIN, ReadCache, latestRead, pinnedBlock } from '../src/read-cache.ts'
import { startRpcProxy } from '../src/rpc-proxy.ts'

const hex = (n: bigint) => `0x${n.toString(16)}`
/** otto/mamoru#526: keep and quiet times run on this clock, never the wall's, so a loaded machine cannot expire them early. */
const fakeClock = () => {
  let t = 1_000_000
  return { now: () => t, advance: (ms: number) => void (t += ms) }
}

describe('latest reads (otto/mamoru#419)', () => {
  const ok = (result: string) => async () => ({ jsonrpc: '2.0', id: 1, result })

  test('only state reads at latest or with no block qualify; pending, nonces, estimates and overrides never', () => {
    expect(latestRead({ method: 'eth_call', params: [{ to: '0x1' }, 'latest'] })).toBe(true)
    expect(latestRead({ method: 'eth_call', params: [{ to: '0x1' }] })).toBe(true)
    expect(latestRead({ method: 'eth_getStorageAt', params: ['0x1', '0x0', 'latest'] })).toBe(true)
    expect(latestRead({ method: 'eth_call', params: [{ to: '0x1' }, 'pending'] })).toBe(false)
    expect(latestRead({ method: 'eth_call', params: [{ to: '0x1' }, 'latest', { '0x1': { code: '0x00' } }] })).toBe(false)
    expect(latestRead({ method: 'eth_call', params: [{ to: '0x1' }, '0x10'] })).toBe(false)
    for (const method of ['eth_getTransactionCount', 'eth_estimateGas', 'eth_gasPrice', 'eth_blockNumber', 'eth_getBlockByNumber'])
      expect(latestRead({ method, params: ['0x1', 'latest'] })).toBe(false)
  })

  test('a latest answer is served again for the keep time only', async () => {
    const clock = fakeClock()
    const c = new ReadCache(async () => null, 10, 60_000, 60_000, 20, clock.now)
    let asked = 0
    const msg = { method: 'eth_getBalance', params: ['0x1', 'latest'] }
    await c.run(msg, async () => (asked++, { jsonrpc: '2.0', id: 1, result: '0x5' }))
    expect(c.hit(msg)).toEqual({ jsonrpc: '2.0', id: 1, result: '0x5' })
    clock.advance(19)
    expect(c.hit(msg)).toBeDefined()
    clock.advance(1)
    expect(c.hit(msg)).toBeUndefined()
    await c.run(msg, async () => (asked++, { jsonrpc: '2.0', id: 1, result: '0x5' }))
    expect(asked).toBe(2)
    expect(c.snapshot()).toMatchObject({ latestHits: 2, latestRepeats: 1 })
  })

  test('a state change drops every latest answer, and one sent before it is never kept', async () => {
    const c = new ReadCache(async () => null)
    const a = { method: 'eth_call', params: [{ to: '0x1', data: '0xaa' }, 'latest'] }
    await c.run(a, ok('0x01'))
    c.changed()
    expect(c.hit(a)).toBeUndefined()
    await c.run(a, async () => (c.changed(), { jsonrpc: '2.0', id: 1, result: '0x02' }))
    expect(c.hit(a)).toBeUndefined()
  })

  test('after a send, latest reads are neither shared nor kept for the quiet time', async () => {
    const c = new ReadCache(async () => null)
    const nonce = { method: 'eth_call', params: [{ to: '0x1', data: '0xaffed0e0' }, 'latest'] }
    await c.run(nonce, ok('0x07'))
    c.changed(60_000)
    let asked = 0
    const ask = async () => (asked++, { jsonrpc: '2.0', id: 1, result: '0x08' })
    await Promise.all([c.run(nonce, ask), c.run(nonce, ask)])
    expect(c.hit(nonce)).toBeUndefined()
    expect(asked).toBe(2)
    const clock = fakeClock()
    const short = new ReadCache(async () => null, undefined, undefined, undefined, undefined, clock.now)
    short.changed(5)
    await short.run(nonce, ok('0x09'))
    expect(short.hit(nonce)).toBeUndefined()
    clock.advance(5)
    await short.run(nonce, ok('0x09'))
    expect(short.hit(nonce)).toBeDefined()
  })

  test('errors and empty-looking latest answers are never kept', async () => {
    const c = new ReadCache(async () => null)
    const code = { method: 'eth_getCode', params: ['0x1', 'latest'] }
    await c.run(code, ok('0x'))
    expect(c.hit(code)).toBeUndefined()
    const err = { method: 'eth_call', params: [{ to: '0x1' }, 'latest'] }
    await c.run(err, async () => ({ jsonrpc: '2.0', id: 1, error: { code: 3, message: 'execution reverted' } }))
    expect(c.hit(err)).toBeUndefined()
  })
})

describe('the proxy shares one head and drops latest answers on a send (otto/mamoru#419)', () => {
  test('heads within HEAD_TTL share one tip read; after a send every latest call reaches the provider', async () => {
    const asked: string[] = []
    const fetch = async (_url: string, init: RequestInit) => {
      const m = JSON.parse(String(init.body)) as { id: number; method: string }
      asked.push(m.method)
      const result = m.method === 'eth_blockNumber' ? '0x100' : m.method === 'eth_chainId' ? '0x2105' : m.method === 'eth_sendRawTransaction' ? `0x${'ab'.repeat(32)}` : '0x01'
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }), { headers: { 'content-type': 'application/json' } })
    }
    const proxy = startRpcProxy('https://up.example/', { readCache: true, fallbacks: [], trusted: [], logRanges: {}, headLag: 0n, headTtlMs: 60_000, fetch })
    const send = async (method: string, params: unknown[]) =>
      (await (await globalThis.fetch(proxy.url, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json()) as { result: string }
    try {
      for (let i = 0; i < 3; i++) expect((await send('eth_blockNumber', [])).result).toBe('0x100')
      const call = [{ to: '0x0000000000000000000000000000000000000001', data: '0xaa' }, 'latest']
      await send('eth_call', call)
      await send('eth_call', call)
      await send('eth_sendRawTransaction', ['0x02'])
      await send('eth_call', call)
      await send('eth_call', call)
      expect(asked.filter((m) => m === 'eth_blockNumber').length).toBe(1)
      // One before the send; after it, each reaches the provider (quiet until settled).
      expect(asked.filter((m) => m === 'eth_call').length).toBe(3)
      expect(proxy.cacheStats()?.headShared).toBe(2)
    } finally {
      proxy.stop()
    }
  })
})

describe('read cache rules', () => {
  test('only a hex block number pins a read', () => {
    expect(pinnedBlock({ method: 'eth_call', params: [{}, '0x10'] })).toBe(16n)
    expect(pinnedBlock({ method: 'eth_call', params: [{}, 'latest'] })).toBeNull()
    expect(pinnedBlock({ method: 'eth_call', params: [{}, { blockHash: '0xab' }] })).toBeNull()
    expect(pinnedBlock({ method: 'eth_getStorageAt', params: ['0x1', '0x0', '0x20'] })).toBe(32n)
    expect(pinnedBlock({ method: 'eth_getLogs', params: [{ fromBlock: '0x1', toBlock: '0x2' }] })).toBeNull()
  })

  test('a pinned read is kept only FINAL_MARGIN blocks under the finalized block; closer, every read reaches the provider', async () => {
    const c = new ReadCache(async () => null)
    c.noteFinal({ number: hex(1000n) })
    let asked = 0
    const ask = async () => (asked++, { jsonrpc: '2.0', id: 1, result: '0xaa' })
    const below = { method: 'eth_call', params: [{ to: '0x1' }, hex(936n)] }
    const above = { method: 'eth_call', params: [{ to: '0x1' }, hex(937n)] }
    await c.run(below, ask)
    expect(c.hit(below)).toEqual({ jsonrpc: '2.0', id: 1, result: '0xaa' })
    await c.run(above, ask)
    await c.run(above, ask)
    expect(c.hit(above)).toBeUndefined()
    expect(asked).toBe(3)
  })

  // otto/mamoru#613 (spec 018 RC-31): a recovery is final when the header of the block that showed it is still the chain's.
  test('a header by number above the finalized block reaches a provider every time, and one read before it was final is never served after', async () => {
    const c = new ReadCache(async () => null)
    c.noteFinal({ number: hex(1000n) })
    const header = { method: 'eth_getBlockByNumber', params: [hex(1050n), false] }
    let fork = 'a'
    let asked = 0
    const ask = async () => (asked++, { jsonrpc: '2.0', id: 1, result: { number: hex(1050n), hash: fork } })
    const hash = async () => ((c.hit(header) ?? (await c.run(header, ask))) as { result: { hash: string } }).result.hash
    // A reorg between two reads is seen by the second one: above the finalized block, and within the margin under it.
    for (const final of [1000n, 1050n, 1050n + FINAL_MARGIN - 1n]) {
      c.noteFinal({ number: hex(final) })
      const before = fork
      expect(await hash()).toBe(before)
      fork = `${before}'`
      expect(await hash()).toBe(fork)
    }
    expect(asked).toBe(6)
    // Under the margin it is asked once more, and that one is kept.
    c.noteFinal({ number: hex(1050n + FINAL_MARGIN) })
    fork = 'final'
    expect([await hash(), await hash(), asked]).toEqual(['final', 'final', 7])
  })

  // The state that a recovery is judged on is asked for by the hash of its block (spec 018 RC-31).
  test('a read at a block hash is no read of the latest block and is never kept: every one reaches the provider, with its hash', async () => {
    const c = new ReadCache(async () => null)
    c.noteFinal({ number: hex(1000n) })
    const at = { blockHash: `0x${'ab'.repeat(32)}`, requireCanonical: true }
    for (const msg of [{ method: 'eth_call', params: [{ to: '0x1', data: '0xa0e67e2b' }, at] }, { method: 'eth_getCode', params: ['0x1', at] }]) {
      const asked: unknown[] = []
      const ask = async () => (asked.push(msg.params[1]), { jsonrpc: '2.0', id: 1, result: `0x0${asked.length}` })
      const said = [await c.run(msg, ask), await c.run(msg, ask)].map((r) => (r as { result: string }).result)
      expect([msg.method, said, asked, c.hit(msg)]).toEqual([msg.method, ['0x01', '0x02'], [at, at], undefined])
    }
  })

  test('a node behind the finalized head answers "0x", empty code or zero: served once, never kept', async () => {
    const c = new ReadCache(async () => null)
    c.noteFinal({ number: hex(1000n) })
    for (const result of ['0x', '0x0', '0x0000000000000000000000000000000000000000000000000000000000000000']) {
      const msg = { method: 'eth_getBalance', params: ['0x1', hex(500n)] }
      expect((await c.run(msg, async () => ({ jsonrpc: '2.0', id: 1, result }))).result).toBe(result)
      expect(c.hit(msg)).toBeUndefined()
    }
    const code = { method: 'eth_getCode', params: ['0x1', hex(500n)] }
    await c.run(code, async () => ({ jsonrpc: '2.0', id: 1, result: '0x' }))
    expect(c.hit(code)).toBeUndefined()
    await c.run(code, async () => ({ jsonrpc: '2.0', id: 1, result: '0x6001' }))
    expect(c.hit(code)).toBeDefined()
  })

  test('errors, null blocks, receipts and logs are never kept', async () => {
    const c = new ReadCache(async () => null)
    c.noteFinal({ number: hex(1000n) })
    const err = { method: 'eth_call', params: [{}, hex(50n)] }
    await c.run(err, async () => ({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'x' } }))
    expect(c.hit(err)).toBeUndefined()
    const missing = { method: 'eth_getBlockByNumber', params: [hex(50n), false] }
    await c.run(missing, async () => ({ jsonrpc: '2.0', id: 1, result: null }))
    expect(c.hit(missing)).toBeUndefined()
    const old = { method: 'eth_getTransactionReceipt', params: ['0x02'] }
    await c.run(old, async () => ({ jsonrpc: '2.0', id: 1, result: { blockNumber: hex(90n) } }))
    expect(c.hit(old)).toBeUndefined()
    const logs = { method: 'eth_getLogs', params: [{ fromBlock: hex(1n), toBlock: hex(2n) }] }
    let n = 0
    await c.run(logs, async () => (n++, { jsonrpc: '2.0', id: 1, result: [] }))
    await c.run(logs, async () => (n++, { jsonrpc: '2.0', id: 1, result: [] }))
    expect(n).toBe(2)
  })

  test('identical final and latest reads in flight share one answer; a head read is never shared', async () => {
    const c = new ReadCache(async () => null)
    c.noteFinal({ number: hex(1000n) })
    let asked = 0
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const ask = async () => (asked++, await gate, { jsonrpc: '2.0', id: 1, result: '0x1' })
    const final = { method: 'eth_getBalance', params: ['0x1', hex(90n)] }
    const head = { method: 'eth_blockNumber', params: [] }
    const latest = { method: 'eth_getBalance', params: ['0x1', 'latest'] }
    const all = Promise.all([c.run(final, ask), c.run(final, ask), c.run(head, ask), c.run(head, ask), c.run(latest, ask), c.run(latest, ask)])
    release()
    expect((await all).map((r) => r.result)).toEqual(['0x1', '0x1', '0x1', '0x1', '0x1', '0x1'])
    expect(asked).toBe(4)
  })

  test('a block finalized only after the request went out does not make its answer keepable', async () => {
    const c = new ReadCache(async () => null)
    c.noteFinal({ number: hex(99n) })
    const msg = { method: 'eth_call', params: [{ to: '0x1' }, hex(100n)] }
    await c.run(msg, async () => (c.noteFinal({ number: hex(1000n) }), { jsonrpc: '2.0', id: 1, result: '0xfork' }))
    expect(c.hit(msg)).toBeUndefined()
  })

  test('a kept answer is served for the keep time only', async () => {
    const clock = fakeClock()
    const c = new ReadCache(async () => null, 10, 60_000, 5, undefined, clock.now)
    c.noteFinal({ number: hex(1000n) })
    const msg = { method: 'eth_call', params: [{ to: '0x1' }, hex(50n)] }
    await c.run(msg, async () => ({ jsonrpc: '2.0', id: 1, result: '0x1' }))
    clock.advance(4)
    expect(c.hit(msg)).toBeDefined()
    clock.advance(1)
    expect(c.hit(msg)).toBeUndefined()
  })

  test('the finalized block is asked at most once per period, and only when a read may fall under it', async () => {
    let asks = 0
    const c = new ReadCache(async () => (asks++, { number: hex(100n) }), 10, 60_000)
    const ok = async () => ({ jsonrpc: '2.0', id: 1, result: '0x' })
    await c.run({ method: 'eth_call', params: [{}, hex(50n)] }, ok)
    await c.run({ method: 'eth_call', params: [{}, hex(51n)] }, ok)
    await Bun.sleep(1)
    expect(asks).toBe(1)
    // Known now: a read far above it (the head, while finality trails it) asks nothing.
    c.noteHead(110n)
    await c.run({ method: 'eth_call', params: [{}, hex(500n)] }, ok)
    expect(asks).toBe(1)
  })
})

/**
 * otto/mamoru#526: how many accounts and counted rounds each measure reviews. Every review is CPU work (viem encoding, the
 * fake chain's ABI decoding, two loopback hops), about 10 ms each with nothing waiting on a timer; #419 measured 13
 * accounts over 3 rounds, 104 reviews a case, which took over 5 s on a loaded machine. Two counted rounds still show what
 * is asked once per account and what every round, at under a third of the work.
 */
const ACCOUNTS = 5
const ROUNDS = 2

/**
 * ACCOUNTS accounts with code and a USDC balance, reviewed one after another at heads `spacing` blocks apart, `rounds` times.
 * The fake head jumps between reviews made a few milliseconds apart, so the shared head read is off (headTtlMs 0) unless
 * a test sets it: with it, every review in a round would see the round's first head.
 */
async function measure(opts: { cache: boolean; finalLag: bigint; safeLag: bigint; spacing: bigint; rounds: number; headTtlMs?: number }): Promise<Record<string, number>> {
  const chain = new FakeChain()
  const accounts = Array.from({ length: ACCOUNTS }, (_, i) => `0x${(0xa0 + i).toString(16).padStart(40, '0')}` as Address)
  for (const a of accounts) {
    chain.code.set(a.toLowerCase(), '0x6001')
    chain.setBalance('USDC', a, 25_000_000n)
  }
  // otto/mamoru#526: both hops stay in the process (the proxy's own handler, the fake chain's requests), as JSON-RPC
  // over HTTP semantics but with no loopback socket: on a loaded machine every socket round trip waits for the scheduler.
  // A loopback url, as before: the proxy treats it as one fork node. Nothing listens there; `fetch` answers for it.
  const upstream = 'http://127.0.0.1:9/'
  const answer = async (m: { id: unknown; method: string; params: unknown[] }) => {
    try {
      return { jsonrpc: '2.0', id: m.id, result: await chain.client.request({ method: m.method, params: m.params } as never) }
    } catch (e) {
      const err = ((e as { cause?: unknown }).cause ?? e) as { code?: number; message: string; data?: unknown }
      return { jsonrpc: '2.0', id: m.id, error: { code: err.code ?? -32603, message: err.message, data: err.data } }
    }
  }
  const toChain = async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    return Response.json(Array.isArray(body) ? await Promise.all(body.map(answer)) : await answer(body))
  }
  const proxy = startRpcProxy(upstream, { readCache: opts.cache, headTtlMs: opts.headTtlMs ?? 0, chainId: 8453, fallbacks: [], trusted: [], logRanges: {}, headLag: 0n, fetch: toChain })
  const client = createPublicClient({ transport: http(`${proxy.url}c/engine`, { batch: true, fetchFn: (input, init) => proxy.handle(new Request(input as string, init)) }) }) as never
  const cursors = accounts.map(() => historyCursor())
  const input = (a: Address, i: number): ObserveInput => ({
    chainId: 8453,
    account: a,
    nonceKey: 0n,
    depositsAfter: 800n,
    sessions: [],
    allowedTokenIds: [],
    historyFromBlock: 800n,
    historyCursor: cursors[i]!,
    intents: { paused: false, exitRequested: false },
    slot: null,
    twapWindowSeconds: 1800,
    opGasUnits: 5_100_000n,
    maxPriorityFeePerGas: 1_000_000n,
    savingsAsset: 'USDC',
    ethPricePool: 'pool:WETH/USDC/3000',
  })
  const set = (h: bigint) => {
    chain.head = h
    chain.safe = h - opts.safeLag
    chain.finalized = h - opts.finalLag
  }
  try {
    let h = 2_000n
    // A first round settles the cursors and deployments; only the rounds after it are counted.
    for (const [i, a] of accounts.entries()) (set((h += opts.spacing)), await observe(client, input(a, i)))
    chain.requests.length = 0
    for (let r = 0; r < opts.rounds; r++) for (const [i, a] of accounts.entries()) (set((h += opts.spacing)), await observe(client, input(a, i)))
    await Bun.sleep(5)
    return { total: chain.count(), ...chain.byMethod() }
  } finally {
    proxy.stop()
  }
}

/**
 * otto/mamoru#526: these cases wait on no clock; their counts are the same however slow the machine is. Their duration is
 * CPU (under a second each on an idle machine) and grows with the machine's load (about 5 s at a load average of 35 on
 * 8 cores), so each states its own deadline instead of bun's 5 s default.
 */
const MEASURE_TIMEOUT_MS = 60_000

describe('requests per review behind the proxy (otto/mamoru#419)', () => {
  test('Base-like: finality ~20 min behind, engines 10 blocks apart', async () => {
    const off = await measure({ cache: false, finalLag: 600n, safeLag: 100n, spacing: 10n, rounds: ROUNDS })
    const on = await measure({ cache: true, finalLag: 600n, safeLag: 100n, spacing: 10n, rounds: ROUNDS })
    console.log(`[measure] base off ${JSON.stringify(off)}`)
    console.log(`[measure] base on  ${JSON.stringify(on)}`)
    expect(on.total!).toBeLessThan(off.total!)
    expect(on.eth_chainId ?? 0).toBe(0)
  }, MEASURE_TIMEOUT_MS)

  test('engines reviewing at one head share one tip read', async () => {
    const off = await measure({ cache: true, finalLag: 600n, safeLag: 100n, spacing: 0n, rounds: ROUNDS })
    const on = await measure({ cache: true, finalLag: 600n, safeLag: 100n, spacing: 0n, rounds: ROUNDS, headTtlMs: 60_000 })
    console.log(`[measure] one head, no shared tip ${JSON.stringify(off)}`)
    console.log(`[measure] one head, shared tip    ${JSON.stringify(on)}`)
    expect(off.eth_blockNumber).toBe(ACCOUNTS * ROUNDS)
    expect(on.eth_blockNumber ?? 0).toBe(0)
    expect(on.total!).toBeLessThan(off.total!)
  }, MEASURE_TIMEOUT_MS)

  test('Monad-like: finality two blocks behind the head, engines 50 blocks apart', async () => {
    const off = await measure({ cache: false, finalLag: 2n, safeLag: 1n, spacing: 50n, rounds: ROUNDS })
    const on = await measure({ cache: true, finalLag: 2n, safeLag: 1n, spacing: 50n, rounds: ROUNDS })
    console.log(`[measure] monad off ${JSON.stringify(off)}`)
    console.log(`[measure] monad on  ${JSON.stringify(on)}`)
    expect(on.total!).toBeLessThan(off.total!)
  }, MEASURE_TIMEOUT_MS)
})
