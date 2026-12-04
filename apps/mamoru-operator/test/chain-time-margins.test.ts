// otto/mamoru#529: the head lag and the finalized margin are node spread, which is time. Since Denim (5 Nov 2026) Base
// makes a block every 200 ms, so both are sized per chain from its block time, not as fixed block counts.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { FINAL_MARGIN, ReadCache, finalMarginBlocks } from '../src/read-cache.ts'
import { HEAD_LAG_FALLBACK, headLagBlocks, startRpcProxy } from '../src/rpc-proxy.ts'

const hex = (n: bigint) => `0x${n.toString(16)}`

describe('per-chain margins in blocks (otto/mamoru#529)', () => {
  test('Base: 6 s of head lag is 30 blocks and 128 s of finalized margin is 640 blocks at 200 ms', () => {
    expect(headLagBlocks(8453)).toBe(30n)
    expect(finalMarginBlocks(8453)).toBe(640n)
  })

  test('Monad keeps 64 blocks of finalized margin; a chain without a time (Ethereum, a lab fork, none) keeps the old counts', () => {
    expect(finalMarginBlocks(143)).toBe(64n)
    expect(finalMarginBlocks(1)).toBe(FINAL_MARGIN)
    expect(finalMarginBlocks(31337)).toBe(FINAL_MARGIN)
    expect(finalMarginBlocks()).toBe(FINAL_MARGIN)
    expect(headLagBlocks(1)).toBe(HEAD_LAG_FALLBACK)
    expect(headLagBlocks()).toBe(HEAD_LAG_FALLBACK)
  })

  test('a cache built with the Base margin keeps a read 640 blocks under finalized, not 639', async () => {
    const c = new ReadCache(async () => null, undefined, undefined, undefined, undefined, undefined, finalMarginBlocks(8453))
    c.noteFinal({ number: hex(10_000n) })
    const ask = async () => ({ jsonrpc: '2.0', id: 1, result: '0xaa' })
    const below = { method: 'eth_call', params: [{ to: '0x1' }, hex(9_360n)] }
    const close = { method: 'eth_call', params: [{ to: '0x1' }, hex(9_361n)] }
    await c.run(below, ask)
    await c.run(close, ask)
    expect(c.hit(below)).toEqual({ jsonrpc: '2.0', id: 1, result: '0xaa' })
    expect(c.hit(close)).toBeUndefined()
  })
})

describe('the Base proxy serves latest 6 s behind the tip (otto/mamoru#529)', () => {
  let saved: string | undefined
  beforeEach(() => {
    saved = process.env.MAMORU_HEAD_LAG
    delete process.env.MAMORU_HEAD_LAG
  })
  afterEach(() => {
    if (saved === undefined) delete process.env.MAMORU_HEAD_LAG
    else process.env.MAMORU_HEAD_LAG = saved
  })

  const blockNumber = async ({ upstream = 'https://base-primary.example/rpc', ...opts }: { chainId?: number; headLag?: bigint; upstream?: string }) => {
    const fetchFn = async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body))
      if (body.method === 'eth_blockNumber') return Response.json({ jsonrpc: '2.0', id: body.id, result: hex(1_000_000n) })
      return Response.json({ jsonrpc: '2.0', id: body.id, result: '0x2105' })
    }
    const proxy = startRpcProxy(upstream, { fetch: fetchFn, proven: [upstream], fallbacks: [], trusted: [], ...opts })
    try {
      const r = await proxy.handle(new Request(proxy.url, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }) }))
      return BigInt(((await r.json()) as { result: string }).result)
    } finally {
      proxy.stop()
    }
  }

  test('default on Base: 30 blocks behind; an explicit lag and MAMORU_HEAD_LAG still win', async () => {
    expect(await blockNumber({ chainId: 8453 })).toBe(1_000_000n - 30n)
    expect(await blockNumber({ chainId: 8453, headLag: 0n })).toBe(1_000_000n)
    process.env.MAMORU_HEAD_LAG = '5'
    expect(await blockNumber({ chainId: 8453 })).toBe(1_000_000n - 5n)
    // Empty is unset, never 0.
    process.env.MAMORU_HEAD_LAG = ' '
    expect(await blockNumber({ chainId: 8453 })).toBe(1_000_000n - 30n)
  })

  test('a loopback upstream (a lab fork that keeps the Base chain id) keeps the old 3 blocks', async () => {
    expect(await blockNumber({ chainId: 8453, upstream: 'http://127.0.0.1:9/' })).toBe(1_000_000n - HEAD_LAG_FALLBACK)
  })
})
