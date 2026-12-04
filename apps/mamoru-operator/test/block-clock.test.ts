// otto/mamoru#499: the proxy's block clock. Display loops share the head and the safe/finalized blocks over a longer
// window, every other loop (the engine before an operation, the review, senders) keeps the one-second head share; blocks
// at or below the safe block (display loops only) and the code of accounts deployed under the finalized block are
// answered without a provider; finalized headers are
// kept for good; and every answer that asked no provider is counted as saved, by loop and method.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BlockClock } from '../src/block-clock.ts'
import { RpcMetrics } from '../src/metrics.ts'
import { FINAL_KEEP_MS, ReadCache } from '../src/read-cache.ts'
import { startRpcProxy, type RpcProxyOptions } from '../src/rpc-proxy.ts'

const hex = (n: bigint) => `0x${n.toString(16)}`
const SAFE_CODE = '0x6080604052'

type Chain = { head: bigint; safe: bigint; finalized: bigint; code: Record<string, string>; chainId?: string }

/** A single trusted provider over `chain`, recording every request it is sent. */
function provider(chain: Chain) {
  const asked: { method: string; params: unknown[] }[] = []
  const block = (n: bigint) => ({ number: hex(n), hash: `0x${n.toString(16).padStart(64, '0')}`, parentHash: `0x${(n - 1n).toString(16).padStart(64, '0')}`, timestamp: hex(n * 2n), transactions: [] })
  const fetch = async (_url: string, init: RequestInit) => {
    const m = JSON.parse(String(init.body)) as { id: number; method: string; params: unknown[] }
    asked.push({ method: m.method, params: m.params })
    let result: unknown = null
    if (m.method === 'eth_blockNumber') result = hex(chain.head)
    else if (m.method === 'eth_chainId') result = chain.chainId ?? '0x2105'
    else if (m.method === 'eth_getBlockByNumber') {
      const t = m.params[0]
      const n = t === 'safe' ? chain.safe : t === 'finalized' ? chain.finalized : t === 'latest' ? chain.head : BigInt(t as string)
      result = n <= chain.head ? block(n) : null
    } else if (m.method === 'eth_getCode') result = chain.code[String(m.params[0]).toLowerCase()] ?? '0x'
    else if (m.method === 'eth_call') result = '0x01'
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }), { headers: { 'content-type': 'application/json' } })
  }
  return { asked, fetch, count: (method: string, first?: unknown) => asked.filter((a) => a.method === method && (first === undefined || a.params[0] === first)).length }
}

const stops: (() => void)[] = []
const dirs: string[] = []
afterEach(() => {
  for (const s of stops.splice(0)) s()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function proxyOver(chain: Chain, opts: RpcProxyOptions = {}) {
  const p = provider(chain)
  const dir = mkdtempSync(join(tmpdir(), 'block-clock-'))
  dirs.push(dir)
  const metrics = new RpcMetrics(dir)
  const proxy = startRpcProxy('https://up.example/', { readCache: true, chainId: 8453, fallbacks: [], trusted: [], logRanges: {}, headLag: 0n, hypersync: null, metrics, fetch: p.fetch, ...opts })
  stops.push(proxy.stop)
  const send = async (component: string, method: string, params: unknown[]) =>
    (await (await globalThis.fetch(`${proxy.url}c/${component}`, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 7, method, params }) })).json()) as { id: number; result?: any; error?: any }
  return { proxy, provider: p, metrics, send }
}

const chain = (): Chain => ({ head: 1000n, safe: 900n, finalized: 700n, code: { '0x00000000000000000000000000000000000000aa': SAFE_CODE } })

describe('the head: display loops share it longer, decision loops keep the one-second share', () => {
  test('deposits, snapshot and usage share one tip read within the clock; the engine and the review ask again after HEAD_TTL', async () => {
    const c = chain()
    const { provider: p, send } = proxyOver(c, { headTtlMs: 50, blockClockMs: 5_000 })
    expect((await send('deposits', 'eth_blockNumber', [])).result).toBe(hex(1000n))
    await Bun.sleep(80)
    c.head = 1002n
    // A display loop past the fresh window still gets the clock's head.
    expect((await send('snapshot', 'eth_blockNumber', [])).result).toBe(hex(1000n))
    expect((await send('usage', 'eth_blockNumber', [])).result).toBe(hex(1000n))
    expect(p.count('eth_blockNumber')).toBe(1)
    // The engine and the review never get a head older than the fresh window.
    expect((await send('engine', 'eth_blockNumber', [])).result).toBe(hex(1002n))
    await Bun.sleep(80)
    c.head = 1003n
    expect((await send('review', 'eth_blockNumber', [])).result).toBe(hex(1003n))
    expect(p.count('eth_blockNumber')).toBe(3)
  })

  test('the latest block: a display loop reuses the one read for the same head; the engine reads it every time', async () => {
    const c = chain()
    const { provider: p, send } = proxyOver(c, { headTtlMs: 60_000 })
    for (const comp of ['deposits', 'snapshot', 'deposits']) expect((await send(comp, 'eth_getBlockByNumber', ['latest', false])).result.number).toBe(hex(1000n))
    expect(p.count('eth_getBlockByNumber', hex(1000n))).toBe(1)
    await send('engine', 'eth_getBlockByNumber', ['latest', false])
    await send('engine', 'eth_getBlockByNumber', ['latest', false])
    expect(p.count('eth_getBlockByNumber', hex(1000n))).toBe(3)
  })
})

describe('the safe and finalized blocks', () => {
  test('display loops share one read for the tag window; decision loops only within the fresh window', async () => {
    const c = chain()
    const { provider: p, send } = proxyOver(c, { headTtlMs: 50, tagClockMs: 5_000 })
    expect((await send('snapshot', 'eth_getBlockByNumber', ['safe', false])).result.number).toBe(hex(900n))
    await Bun.sleep(80)
    c.safe = 950n
    // Older, never wrong: the safe block only moves forward and every reader takes it as a lower bound.
    expect((await send('deposits', 'eth_getBlockByNumber', ['safe', false])).result.number).toBe(hex(900n))
    expect(p.count('eth_getBlockByNumber', 'safe')).toBe(1)
    expect((await send('engine', 'eth_getBlockByNumber', ['safe', false])).result.number).toBe(hex(950n))
    expect(p.count('eth_getBlockByNumber', 'safe')).toBe(2)
    // Concurrent decision reads share the one in flight.
    await Bun.sleep(80)
    await Promise.all([send('engine', 'eth_getBlockByNumber', ['safe', false]), send('review', 'eth_getBlockByNumber', ['safe', false])])
    expect(p.count('eth_getBlockByNumber', 'safe')).toBe(3)
  })

  test('a block at or below the safe block is answered from the clock for its TTL to display loops only; above it, always the provider', async () => {
    const c = chain()
    const { provider: p, send } = proxyOver(c, { headTtlMs: 50, safeHeaderTtlMs: 150 })
    await send('engine', 'eth_getBlockByNumber', ['safe', false])
    // The safe block by number, moments later, for a display loop: the answer to the tag.
    expect((await send('snapshot', 'eth_getBlockByNumber', [hex(900n), false])).result.hash).toBe(`0x${(900n).toString(16).padStart(64, '0')}`)
    expect(p.count('eth_getBlockByNumber', hex(900n))).toBe(0)
    // A decision loop's hash check of a safe block always reaches a provider: an L1 reorg can still replace it.
    await send('engine', 'eth_getBlockByNumber', [hex(900n), false])
    await send('review', 'eth_getBlockByNumber', [hex(900n), false])
    expect(p.count('eth_getBlockByNumber', hex(900n))).toBe(2)
    // Another block under it: asked once, then kept for the TTL for display loops.
    await send('deposits', 'eth_getBlockByNumber', [hex(850n), false])
    await send('snapshot', 'eth_getBlockByNumber', [hex(850n), false])
    expect(p.count('eth_getBlockByNumber', hex(850n))).toBe(1)
    // Above the safe block: always the provider, whoever asks.
    await send('snapshot', 'eth_getBlockByNumber', [hex(990n), false])
    await send('snapshot', 'eth_getBlockByNumber', [hex(990n), false])
    expect(p.count('eth_getBlockByNumber', hex(990n))).toBe(2)
    await Bun.sleep(200)
    await send('snapshot', 'eth_getBlockByNumber', [hex(850n), false])
    expect(p.count('eth_getBlockByNumber', hex(850n))).toBe(2)
  })

  test('a finalized block read through the clock tells the read cache, which keeps headers under it for good', async () => {
    const c = chain()
    const { proxy, provider: p, send } = proxyOver(c)
    await send('snapshot', 'eth_getBlockByNumber', ['finalized', false])
    expect(proxy.cacheStats()?.finalized).toBe('700')
    // otto/mamoru#529: on Base a kept read is 640 blocks (128 s) under finalized: 60 is, 600 is not.
    await send('snapshot', 'eth_getBlockByNumber', [hex(60n), false])
    await send('engine', 'eth_getBlockByNumber', [hex(60n), false])
    expect(p.count('eth_getBlockByNumber', hex(60n))).toBe(1)
    await send('snapshot', 'eth_getBlockByNumber', [hex(600n), false])
    await send('engine', 'eth_getBlockByNumber', [hex(600n), false])
    expect(p.count('eth_getBlockByNumber', hex(600n))).toBe(2)
  })
})

describe('finalized headers are kept for good (read cache)', () => {
  test('a header by number outlives FINAL_KEEP_MS; a call, or a block with its transactions, does not', async () => {
    const c = new ReadCache(async () => null, 10, 60_000, 20)
    c.noteFinal({ number: hex(1000n) })
    const header = { method: 'eth_getBlockByNumber', params: [hex(500n), false] }
    const full = { method: 'eth_getBlockByNumber', params: [hex(500n), true] }
    const call = { method: 'eth_call', params: [{ to: '0x1' }, hex(500n)] }
    for (const m of [header, full, call]) await c.run(m, async () => ({ jsonrpc: '2.0', id: 1, result: m === call ? '0x01' : { number: hex(500n), hash: '0xab' } }))
    await Bun.sleep(30)
    expect(c.hit(header)).toBeDefined()
    expect(c.hit(full)).toBeUndefined()
    expect(c.hit(call)).toBeUndefined()
    expect(FINAL_KEEP_MS).toBeGreaterThan(20)
  })
})

describe('code of deployed accounts', () => {
  const SAFE = '0x00000000000000000000000000000000000000aa'
  const NEW = '0x00000000000000000000000000000000000000bb'
  test('code read at or below the finalized block is served for latest and any later block; at a safe block, below it, and empty code, ask', async () => {
    const c = chain()
    const { provider: p, send } = proxyOver(c)
    await send('http', 'eth_getBlockByNumber', ['safe', false])
    await send('http', 'eth_getBlockByNumber', ['finalized', false])
    // Read at the safe block, above finalized: answered, not kept (an L1 reorg could still drop the deployment).
    await send('http', 'eth_getCode', [SAFE, hex(900n)])
    await send('http', 'eth_getCode', [SAFE, hex(900n)])
    expect(p.count('eth_getCode')).toBe(2)
    // At the finalized block: kept from 700 on.
    expect((await send('review', 'eth_getCode', [SAFE, hex(700n)])).result).toBe(SAFE_CODE)
    for (const at of ['latest', hex(700n), hex(990n)]) expect((await send('engine', 'eth_getCode', [SAFE, at])).result).toBe(SAFE_CODE)
    expect(p.count('eth_getCode')).toBe(3)
    // Before the block it was seen at: asked.
    await send('engine', 'eth_getCode', [SAFE, hex(600n)])
    expect(p.count('eth_getCode')).toBe(4)
    // Not deployed: asked every time.
    await send('http', 'eth_getCode', [NEW, hex(700n)])
    await send('http', 'eth_getCode', [NEW, 'latest'])
    expect(p.count('eth_getCode', NEW)).toBe(2)
  })

  test('an EIP-7702 delegation is never kept: its owner can change it', () => {
    const clock = new BlockClock(1_000)
    const msg = { method: 'eth_getCode', params: [NEW, hex(10n)] }
    clock.noteCode(msg, 10n, { result: `0xef0100${'11'.repeat(20)}` })
    expect(clock.codeHit({ method: 'eth_getCode', params: [NEW, 'latest'] })).toBeUndefined()
    clock.noteCode(msg, 10n, { result: '0x' })
    expect(clock.codeHit({ method: 'eth_getCode', params: [NEW, 'latest'] })).toBeUndefined()
    clock.noteCode(msg, 10n, { result: SAFE_CODE })
    expect(clock.codeHit({ method: 'eth_getCode', params: [NEW, 'latest'] })?.result).toBe(SAFE_CODE)
  })
})

describe('chain id', () => {
  test('without a configured chain id, the first answer of a trusted provider is kept', async () => {
    const { provider: p, send } = proxyOver(chain(), { chainId: undefined })
    for (let i = 0; i < 3; i++) expect((await send('engine', 'eth_chainId', [])).result).toBe('0x2105')
    expect(p.count('eth_chainId')).toBe(1)
  })
})

describe('what the clock saves is counted by loop and method (rpc.saved)', () => {
  test('answers that asked no provider are counted; answers that did are not; the counters survive a restart', async () => {
    const c = chain()
    const { metrics, send } = proxyOver(c, { headTtlMs: 60_000 })
    await send('deposits', 'eth_blockNumber', [])
    await send('deposits', 'eth_blockNumber', [])
    await send('engine', 'eth_chainId', [])
    await send('snapshot', 'eth_getBlockByNumber', ['safe', false])
    await send('snapshot', 'eth_getBlockByNumber', ['safe', false])
    const s = metrics.snapshot().saved
    expect(s.cumulative.deposits?.eth_blockNumber?.requests).toBe(1)
    expect(s.cumulative.engine?.eth_chainId?.requests).toBe(1)
    expect(s.cumulative.snapshot?.eth_getBlockByNumber?.requests).toBe(1)
    expect(s.last48h.length).toBe(1)
    // What reached a provider is in byComponent, never in saved.
    expect(metrics.snapshot().byComponent.cumulative.deposits?.eth_blockNumber?.requests).toBe(1)
    metrics.persist()
    const dir = dirs[dirs.length - 1]!
    const again = new RpcMetrics(dir).snapshot().saved
    expect(again.cumulative.deposits?.eth_blockNumber?.requests).toBe(1)
    expect(again.last48h.length).toBe(1)
  })
})
