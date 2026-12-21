// otto/mamoru#599: the pool event window is read at most once per interval, never from the keyed endpoint, and a failed read keeps the last window with its true age.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import type { PoolView } from '@mamoru/domain'
import { baseRegistry, address, type Registry } from '@mamoru/registry'
import { custom, HttpRequestError } from 'viem'
import { sqliteD1 } from '../scripts/sqlite-d1.ts'
import { historyRefreshFrom } from '../src/index.ts'
import { logSources, makeClient } from '../src/sync/client.ts'
import { POOL_HISTORY_REFRESH_S, syncOnce } from '../src/sync/run.ts'
import { FakeChain } from './fake-chain.ts'

const POOL = address('pool:USDC/cbBTC/500', baseRegistry)
const WETH_POOL = address('pool:WETH/USDC/3000', baseRegistry)
const CBBTC_SQRT = 2n ** 91n
const WETH_SQRT = 2n ** 87n
const T0 = new Date('2026-09-26T18:00:00.000Z')
const W = 100

let chain: FakeChain
let registry: Registry
let db: ReturnType<typeof sqliteD1>
let now: Date
const logs: Record<string, unknown>[] = []

const at = (s: number) => new Date(T0.getTime() + s * 1000)
const getLogs = () => chain.calls.filter((m) => m === 'eth_getLogs').length
const failing = () => makeClient(custom({ request: async () => { throw new HttpRequestError({ url: 'https://secret.example/key123', status: 503 }) } }, { retryCount: 0 }))

function run(extra: Partial<Parameters<typeof syncOnce>[0]> = {}) {
  return syncOnce({ client: chain.client(), db, chainId: 8453, now: () => now, registry, windowBlocks: W, log: (l) => logs.push(l), ...extra })
}

function view(): PoolView {
  const row = db.sqlite.query('SELECT payload_json FROM proj_pool_state WHERE pool_address = ?').get(POOL) as { payload_json: string }
  return JSON.parse(row.payload_json) as PoolView
}

beforeEach(() => {
  chain = new FakeChain()
  registry = chain.registry()
  db = sqliteD1()
  now = T0
  logs.length = 0
  chain.pools.set(POOL.toLowerCase(), { sqrtPriceX96: CBBTC_SQRT, tick: -69315, liquidity: 5_000_000n, tickCumulatives: [-69_300n * 1_000_000n, -69_300n * 1_000_000n - 69_310n * 1800n] })
  chain.pools.set(WETH_POOL.toLowerCase(), { sqrtPriceX96: WETH_SQRT, tick: -124766, liquidity: 1n })
  chain.setBalance(address('USDC', baseRegistry), POOL, 1_000_000_000n)
  chain.setBalance(address('cbBTC', baseRegistry), POOL, 50_000n)
  const H = chain.safe
  chain.addSwap(POOL, H - 90, 1, { amount0: 2_000_000n, amount1: -1_900n, sqrtPriceX96: CBBTC_SQRT, liquidity: 5_000_000n, tick: -69320 })
  chain.addSwap(POOL, H - 50, 3, { amount0: -1_000_000n, amount1: 1_000n, sqrtPriceX96: CBBTC_SQRT, liquidity: 5_000_000n, tick: -69310 })
})

describe('history cadence', () => {
  test('inside the interval the window is not read again and the stored one is kept with its own age', async () => {
    await run()
    const first = view()
    expect(first.historyAsOf).toBe(T0.toISOString())
    chain.calls.length = 0
    now = at(120)
    chain.safe += 3
    chain.latest += 3
    const s = await run()
    expect(getLogs()).toBe(0)
    expect(s.history).toEqual([{ pool: 'pool:USDC/cbBTC/500', state: 'reused', asOf: T0.toISOString() }])
    const v = view()
    // The state moved on, the history did not, and says when it was read.
    expect(v.block).toBe(chain.safe)
    expect(v.price.provenance.observedAt).toBe(at(120).toISOString())
    expect(v.historyAsOf).toBe(T0.toISOString())
    expect(v.stats).toEqual(first.stats)
    expect(v.recentSwaps).toEqual(first.recentSwaps)
    expect(v.window).toEqual(first.window)
    expect(v.stats.swaps).toMatchObject({ value: 2, provenance: { observedAt: T0.toISOString(), status: 'fresh', staleAfterS: 2 * POOL_HISTORY_REFRESH_S } })
  })

  test('after the interval the window is read again', async () => {
    await run()
    chain.safe += 10
    chain.latest += 10
    chain.addSwap(POOL, chain.safe - 2, 0, { amount0: 5n, amount1: -1n, sqrtPriceX96: CBBTC_SQRT, liquidity: 1n, tick: -69311 })
    chain.calls.length = 0
    now = at(POOL_HISTORY_REFRESH_S)
    const s = await run()
    expect(getLogs()).toBeGreaterThan(0)
    expect(s.history![0]).toMatchObject({ state: 'refreshed', asOf: now.toISOString() })
    expect(view().historyAsOf).toBe(now.toISOString())
    expect(view().recentSwaps[0]!.block).toBe(chain.safe - 2)
  })

  test('the interval is a variable: zero reads every run, a longer one waits', async () => {
    expect(historyRefreshFrom({})).toBe(POOL_HISTORY_REFRESH_S)
    expect(historyRefreshFrom({ POOL_HISTORY_REFRESH_S: '60' })).toBe(60)
    expect(historyRefreshFrom({ POOL_HISTORY_REFRESH_S: 'x' })).toBe(POOL_HISTORY_REFRESH_S)
    await run({ historyRefreshSeconds: 60 })
    chain.calls.length = 0
    now = at(61)
    await run({ historyRefreshSeconds: 60 })
    expect(getLogs()).toBeGreaterThan(0)
  })

  test('a failed read keeps the old window and its true age, never an empty one, and waits an interval before trying again', async () => {
    await run()
    const before = view()
    const sources = [{ name: 'a', client: failing(), maxRange: 1000 }]
    now = at(POOL_HISTORY_REFRESH_S + 10)
    const s = await run({ logSources: sources })
    expect(s.history![0]).toMatchObject({ state: 'kept_after_failure', asOf: T0.toISOString() })
    const kept = view()
    expect(kept.stats).toEqual(before.stats)
    expect(kept.stats.swaps.value).toBe(2)
    expect(kept.historyAsOf).toBe(T0.toISOString())
    expect(kept.historyTriedAt).toBe(now.toISOString())
    expect(logs.find((l) => l.msg === 'sync.history_failed')).toMatchObject({ error: 'LogSourcesFailed' })
    expect(JSON.stringify(logs)).not.toContain('secret.example')
    // The next run, two minutes later, does not hit the sources again.
    chain.calls.length = 0
    now = at(POOL_HISTORY_REFRESH_S + 130)
    await run({ logSources: sources })
    expect(getLogs()).toBe(0)
    expect(view().historyAsOf).toBe(T0.toISOString())
  })

  test('with no earlier window and a failed read the history is not observed (not an empty window)', async () => {
    await run({ logSources: [{ name: 'a', client: failing(), maxRange: 1000 }] })
    const v = view()
    expect(v.stats.swaps).toMatchObject({ value: null, provenance: { status: 'not_observed' } })
    expect(v.historyAsOf).toBeUndefined()
  })
})

describe('the keyed endpoint is not a log source', () => {
  const realFetch = globalThis.fetch
  afterEach(() => { globalThis.fetch = realFetch })

  test('logSources never lists the keyed URL, with or without a dedicated logs URL', () => {
    for (const env of [{ BASE_RPC_URL: 'https://keyed.example/k1' }, { BASE_RPC_URL: 'https://keyed.example/k1', BASE_LOGS_RPC_URL: 'https://logs.example/x' }]) {
      const sources = logSources(env)
      expect(sources.map((s) => s.name)).not.toContain('keyed')
      for (const s of sources) expect((s.client.transport as { url?: string }).url ?? '').not.toContain('keyed.example')
    }
  })

  test('when every public source fails, no request reaches the keyed host', async () => {
    const urls: string[] = []
    globalThis.fetch = (async (input: Request | string | URL) => {
      urls.push(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
      return new Response('down', { status: 503 })
    }) as typeof fetch
    await run({ logSources: logSources({ BASE_RPC_URL: 'https://keyed.example/k1' }) })
    expect(urls.length).toBeGreaterThan(0)
    expect(urls.filter((u) => u.includes('keyed.example'))).toEqual([])
    expect(view().stats.swaps.value).toBeNull()
  })
})
