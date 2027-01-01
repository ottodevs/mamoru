// otto/mamoru#599: the pool event window is read at most once per interval, never from the keyed endpoint, and a failed read keeps the last window with its true age.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import type { PoolView } from '@mamoru/domain'
import { baseRegistry, address, type Registry } from '@mamoru/registry'
import { custom, HttpRequestError } from 'viem'
import { sqliteD1 } from '../scripts/sqlite-d1.ts'
import { recheckDue } from '../src/sync/accounts.ts'
import { historyRefreshFrom, recheckFrom } from '../src/index.ts'
import { logSources, makeClient } from '../src/sync/client.ts'
import { clearIdentityCache, POOL_HISTORY_REFRESH_S, syncOnce } from '../src/sync/run.ts'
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
  clearIdentityCache()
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
    expect(v.stats.swaps).toMatchObject({ value: 2, provenance: { observedAt: T0.toISOString(), status: 'fresh', staleAfterS: 2 * 960 + 120 } })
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

  test('a D1 error or an unreadable stored view costs the history reuse, never the sync', async () => {
    await run()
    db.sqlite.run("UPDATE proj_pool_state SET payload_json = 'not json'")
    now = at(120)
    const s = await run()
    expect(s.rpc).toBe('ok')
    expect(s.history![0]!.state).toBe('refreshed')
    const broken = { prepare: (sql: string) => (sql.includes('payload_json, source') ? { bind: () => ({ all: async () => { throw new Error('d1') } }) } : db.prepare(sql)), batch: db.batch.bind(db) } as never
    now = at(240)
    const t = await syncOnce({ client: chain.client(), db: broken, chainId: 8453, now: () => now, registry, windowBlocks: W, log: () => {} })
    expect(t.rpc).toBe('ok')
  })

  test('with nothing to keep, a failed read is retried on the next run, not after an interval', async () => {
    await run({ logSources: [{ name: 'a', client: failing(), maxRange: 1000 }] })
    expect(view().stats.swaps.value).toBeNull()
    chain.calls.length = 0
    now = at(120)
    const s = await run()
    expect(getLogs()).toBeGreaterThan(0)
    expect(s.history![0]!.state).toBe('refreshed')
    expect(view().stats.swaps.value).toBe(2)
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

function seedAccount(key: string, addr: string) {
  db.sqlite.run("INSERT OR IGNORE INTO users (user_id, created_at) VALUES ('u1', '2026-09-26T00:00:00Z')")
  db.sqlite.run(
    "INSERT INTO accounts (account_key, user_id, chain_id, address, owners_json, passkey_credential_id, passkey_x, passkey_y, salt_nonce, policy_version, created_at) VALUES (?, 'u1', 8453, ?, '[]', ?, 'x', 'y', '0', 'conservador-v1', '2026-09-26T00:00:00Z')",
    [key, addr, `c-${key}`],
  )
}
const codeReads = () => chain.calls.filter((m) => m === 'eth_getCode').length
const deployed = (key: string) => (db.sqlite.query('SELECT deployed FROM proj_account_state WHERE account_key = ?').get(key) as { deployed: number } | null)?.deployed
const U1 = '0x5a7e000000000000000000000000000000000001'

describe('getCode cadence (#599)', () => {
  test('pool and token identity is read once, then never again', async () => {
    chain.calls.length = 0
    await run()
    expect(codeReads()).toBeGreaterThanOrEqual(5)
    for (const step of [1, 2, 3]) {
      chain.calls.length = 0
      now = at(120 * step)
      await run()
      expect(codeReads()).toBe(0)
    }
    // A fresh isolate asks again.
    clearIdentityCache()
    chain.calls.length = 0
    await run()
    expect(codeReads()).toBeGreaterThanOrEqual(5)
  })

  test('a new account is checked on its first run; an undeployed one once per interval, not every run', async () => {
    await run() // identity cached
    seedAccount('5a7e0001', U1)
    chain.calls.length = 0
    await run()
    expect(codeReads()).toBe(1)
    expect(deployed('5a7e0001')).toBe(0)
    // Two minute runs inside the interval: no code read unless the account is due in that window.
    let reads = 0
    for (let t = 120; t < POOL_HISTORY_REFRESH_S; t += 120) {
      chain.calls.length = 0
      now = at(t)
      await run()
      reads += codeReads()
    }
    expect(reads).toBeLessThanOrEqual(1)
    // It deploys, nothing else changes: found at the latest one interval later.
    chain.code.set(U1.toLowerCase(), '0x6080')
    for (let t = POOL_HISTORY_REFRESH_S; t <= 2 * POOL_HISTORY_REFRESH_S && deployed('5a7e0001') === 0; t += 120) {
      now = at(t)
      await run()
    }
    expect(deployed('5a7e0001')).toBe(1)
    // Deployed stays deployed: vouched, never read again.
    chain.calls.length = 0
    now = at(3 * POOL_HISTORY_REFRESH_S)
    await run()
    expect(codeReads()).toBe(0)
  })

  test('a balance change re-checks an undeployed account at once', async () => {
    seedAccount('5a7e0002', U1)
    await run()
    expect(deployed('5a7e0002')).toBe(0)
    chain.code.set(U1.toLowerCase(), '0x6080')
    chain.setBalance(address('USDC', baseRegistry), U1, 5_000_000n)
    chain.calls.length = 0
    now = at(120)
    const reads = async () => { await run(); return codeReads() }
    // Not due by the clock in this window for every key, but the balance moved, so it is read now.
    expect(await reads()).toBeGreaterThanOrEqual(1)
    expect(deployed('5a7e0002')).toBe(1)
  })

  test('a failed code read keeps the account out of the projection and never marks it deployed', async () => {
    seedAccount('5a7e0003', U1)
    await run()
    expect(deployed('5a7e0003')).toBe(0)
    const before = db.sqlite.query('SELECT block FROM proj_account_state WHERE account_key = ?').get('5a7e0003') as { block: number }
    chain.code.set(U1.toLowerCase(), '0x6080')
    chain.setBalance(address('USDC', baseRegistry), U1, 1n) // forces a re-check
    chain.safe += 5
    chain.latest += 5
    const orig = chain.request.bind(chain)
    chain.request = (async (r: { method: string; params?: unknown[] }) => {
      if (r.method === 'eth_getCode' && String((r.params as string[])[0]).toLowerCase() === U1.toLowerCase()) throw new Error('boom')
      return orig(r as never)
    }) as typeof chain.request
    now = at(120)
    await run()
    expect(deployed('5a7e0003')).toBe(0)
    expect((db.sqlite.query('SELECT block FROM proj_account_state WHERE account_key = ?').get('5a7e0003') as { block: number }).block).toBe(before.block)
  })

  test('the re-check interval is a variable', () => {
    expect(recheckFrom({})).toBe(POOL_HISTORY_REFRESH_S)
    expect(recheckFrom({ ACCOUNT_DEPLOY_RECHECK_S: '300' })).toBe(300)
  })
})

describe('account deployment re-check (#599, round 1)', () => {
  const T = (s: number) => T0.getTime() + s * 1000
  test('recheckDue: once per bucket, again when a run was missed, and never twice in one bucket', () => {
    const key = '5a7e0001'
    // Walk the cron for two hours: exactly one due run per 900 s bucket, whatever the key's offset.
    let last = T(0)
    const dueAt: number[] = []
    for (let t = 120; t <= 7200; t += 120) {
      if (recheckDue(key, last, T(t), 900)) dueAt.push(t)
      last = T(t) // every run writes its projection
    }
    expect(dueAt.length).toBeGreaterThanOrEqual(7)
    expect(dueAt.length).toBeLessThanOrEqual(8)
    // A run lost across the boundary: the next one still crosses it.
    expect(recheckDue(key, T(0), T(3 * 900), 900)).toBe(true)
    // The last check older than an interval is due even inside one bucket.
    expect(recheckDue(key, T(0), T(0) + 900_000, 900)).toBe(true)
    expect(recheckDue(key, T(0), T(60), 900)).toBe(false)
    expect(recheckDue(key, Number.NaN, T(60), 900)).toBe(true)
  })

  test('a failed check writes nothing and the account is due again on the next run', async () => {
    seedAccount('5a7e0010', U1)
    await run({ accountDeployRecheckSeconds: 900 })
    const row = () => db.sqlite.query('SELECT block, observed_at, deployed FROM proj_account_state WHERE account_key = ?').get('5a7e0010')
    const first = row()
    chain.code.set(U1.toLowerCase(), '0x6080')
    const orig = chain.request.bind(chain)
    let failing = true
    chain.request = (async (r: { method: string; params?: unknown[] }) => {
      if (failing && r.method === 'eth_getCode' && String((r.params as string[])[0]).toLowerCase() === U1.toLowerCase()) throw new Error('boom')
      return orig(r as never)
    }) as typeof chain.request
    // Cross at least one bucket boundary: the check is due, fails, and the old row stays untouched.
    now = at(900)
    chain.safe += 2
    await run({ accountDeployRecheckSeconds: 900 })
    expect(row()).toEqual(first)
    failing = false
    chain.calls.length = 0
    now = at(1020)
    await run({ accountDeployRecheckSeconds: 900 })
    expect(codeReads()).toBe(1)
    expect(deployed('5a7e0010')).toBe(1)
  })

  test('an undeployed account with a steady non-zero balance is not re-read inside a bucket (balances compared like with like)', async () => {
    const USDC = address('USDC', baseRegistry)
    seedAccount('5a7e0011', U1)
    chain.setBalance(USDC, U1, 7_654_321n)
    chain.setBalance(address('cbBTC', baseRegistry), U1, 12n)
    chain.setBalance(address('WETH', baseRegistry), U1, 3n)
    chain.setBalance('ETH', U1, 524_288n)
    const slow = { accountDeployRecheckSeconds: 1_000_000 }
    await run(slow)
    chain.calls.length = 0
    for (const t of [120, 240, 360]) {
      now = at(t)
      await run(slow)
    }
    expect(codeReads()).toBe(0)
    // Any one balance moving is a reason to look again.
    for (const [token, amount] of [[USDC, 7_654_322n], ['ETH', 1n]] as const) {
      chain.setBalance(token as never, U1, amount)
      chain.calls.length = 0
      now = at(500)
      await run(slow)
      expect(codeReads()).toBe(1)
    }
  })
})
