// otto/mamoru#534: the fleet tick. The proxy's anchor (two trusted providers of different operators, same hash), the
// shadow (an engine's own observation diffed field by field against the fleet's at the same block, nothing of the engine
// touched), the fallback when the providers disagree, and `on` (the engines it triggers take their observation from it).
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { createPublicClient, custom, type PublicClient } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import type { Address } from '@mamoru/domain'
import type { Observation } from '@mamoru/decide'
import { POLICIES, grantKey, instantiateGrant } from '@mamoru/policy'
import { permissionIdOf, toSmartSession } from '@mamoru/account/sessions'
import { depositsCursor, historyCursor, observe, stableJson, type ObserveInput } from '@mamoru/rpc'
import { Engine, type EngineSession } from '@mamoru/scenarios/driver/engine.ts'
import { FakeChain } from '../../../packages/rpc/test/fake-chain.ts'
import { FLEET_ANCHOR_METHOD, startRpcProxy } from '../src/rpc-proxy.ts'
import { QuotaBook } from '../src/quota.ts'
import { FleetTick, fleetTickModeFromEnv, type FleetAnchorRead, type FleetTickConfig } from '../src/fleet-tick.ts'

const acct = (i: number) => `0x${(0xb000 + i).toString(16).padStart(40, '0')}` as Address
const DEPOSITOR = '0x00000000000000000000000000000000000000cc' as Address

function chain(): FakeChain {
  const c = new FakeChain()
  for (let i = 0; i < 4; i++) {
    c.code.set(acct(i).toLowerCase(), '0x6001')
    c.native.set(acct(i).toLowerCase(), BigInt(i + 1) * 10n ** 15n)
    c.setBalance('USDC', acct(i), BigInt(i + 1) * 1_000_000n)
  }
  c.addPosition(acct(0), 11n, 'pool:USDC/cbBTC/500', [100n, 2n])
  c.addPosition(acct(0), 12n, 'pool:WETH/USDC/3000', [0n, 300n])
  c.addPosition(acct(2), 21n, 'pool:USDC/USDT/100', [5n, 6n])
  c.addPositionEvent('Collect', 11n, 850n, 1, [30n, 1n])
  c.addDeposit('USDC', DEPOSITOR, acct(0), 5_000_000n, 890n, 2)
  return c
}

const input = (i: number, over: Partial<ObserveInput> = {}): ObserveInput => ({
  chainId: 8453,
  account: acct(i),
  nonceKey: 0n,
  depositsAfter: 800n,
  sessions: [],
  allowedTokenIds: i === 0 ? [11n, 12n] : i === 2 ? [21n] : [],
  historyFromBlock: 800n,
  historyCursor: historyCursor(),
  depositsCursor: depositsCursor(),
  catchUpBlocks: 50n,
  intents: { paused: false, exitRequested: false },
  slot: null,
  twapWindowSeconds: 1800,
  opGasUnits: 5_100_000n,
  maxPriorityFeePerGas: 1_000_000n,
  savingsAsset: 'USDC',
  ethPricePool: 'pool:WETH/USDC/3000',
  vaults: ['vault:gtUSDCp', 'vault:waBasUSDC'],
  ...over,
})

/** The chain's own block, as both providers report it; `disagree` makes them differ. The fake's head is final: no lag. */
const fakeAnchor = (c: FakeChain, o: { disagree?: boolean; fail?: boolean } = {}): FleetAnchorRead => async (number) => {
  if (o.fail) throw new Error('a trusted provider does not have the block yet')
  const n = number ?? c.head
  const b = await c.client.getBlock({ blockNumber: n })
  return { agree: !o.disagree, number: n, block: o.disagree ? null : { number: b.number, hash: b.hash, timestamp: b.timestamp, baseFeePerGas: b.baseFeePerGas } }
}

/** Timers kept, never fired on their own: a test fires them. */
function timers() {
  const pending: { fn: () => void; ms: number }[] = []
  return { pending, setTimer: (fn: () => void, ms: number) => (pending.push({ fn, ms }), pending.length - 1), clearTimer: () => {} }
}

const settle = async (t: FleetTick) => {
  for (let i = 0; i < 200 && (t as unknown as { running: boolean }).running; i++) await Bun.sleep(2)
}

const tickOf = (c: FakeChain, cfg: Partial<FleetTickConfig> = {}) => {
  const logs: string[] = []
  const t = new FleetTick({ mode: 'shadow', chainId: 8453, client: c.client, periodMs: 900_000, anchor: fakeAnchor(c), requestCount: () => c.count(), log: (l) => logs.push(l), ...timers(), ...cfg })
  return { t, logs }
}

describe('MAMORU_FLEET_TICK', () => {
  test('off unless shadow or on', () => {
    expect(fleetTickModeFromEnv({})).toBe('off')
    expect(fleetTickModeFromEnv({ MAMORU_FLEET_TICK: 'shadow' })).toBe('shadow')
    expect(fleetTickModeFromEnv({ MAMORU_FLEET_TICK: ' ON ' })).toBe('on')
    expect(fleetTickModeFromEnv({ MAMORU_FLEET_TICK: 'yes' })).toBe('off')
  })
})

describe('the proxy anchor (otto/mamoru#534)', () => {
  const A = 'https://a-node.quiknode.pro/key-a/'
  const B = 'https://base-mainnet.g.alchemy.com/v2/key-b'
  const A2 = 'https://a-node.quiknode.pro/key-a2/'
  function world(hashOf: Record<string, (n: number) => string | null>) {
    const asked: { who: string; method: string; params: unknown[] }[] = []
    const fetch = async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { id: number; method: string; params: unknown[] }
      asked.push({ who: url === A ? 'A' : url === B ? 'B' : url === A2 ? 'A2' : '?', method: body.method, params: body.params })
      if (body.method === 'eth_blockNumber') return Response.json({ jsonrpc: '2.0', id: body.id, result: '0x64' })
      const n = Number(body.params[0])
      const h = hashOf[url]?.(n) ?? null
      return Response.json({ jsonrpc: '2.0', id: body.id, result: h ? { number: `0x${n.toString(16)}`, hash: h, timestamp: '0x10', baseFeePerGas: '0x5' } : null })
    }
    return { fetch, asked }
  }
  const call = async (url: string, params: unknown[]) => (await (await fetch(`${url}c/fleet`, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: FLEET_ANCHOR_METHOD, params }) })).json()) as any
  const same = (n: number) => `0x${n.toString(16).padStart(64, '0')}`

  test('both trusted providers of different operators have the block with one hash: agreed, at the head less the lag', async () => {
    const w = world({ [A]: same, [B]: same })
    const proxy = startRpcProxy(A, { fetch: w.fetch, trusted: [A2, B], fallbacks: [], logRanges: {}, headLag: 0n, quota: new QuotaBook() })
    try {
      const r = await call(proxy.url, [{ lag: 2 }])
      expect(r.result.agree).toBe(true)
      expect(r.result.number).toBe('0x62')
      expect(r.result.block.hash).toBe(same(98))
      // The second operator, never another key of the first.
      expect(w.asked.filter((x) => x.method === 'eth_getBlockByNumber').map((x) => x.who).sort()).toEqual(['A', 'B'])
      // A given block: no head read.
      w.asked.length = 0
      expect((await call(proxy.url, [{ number: '0x50' }])).result.block.hash).toBe(same(80))
      expect(w.asked.map((x) => x.method)).toEqual(['eth_getBlockByNumber', 'eth_getBlockByNumber'])
    } finally {
      proxy.stop()
    }
  })

  test('different hashes: not agreed and no block; one without the block: an error', async () => {
    const w = world({ [A]: same, [B]: (n) => `0x${'f'.repeat(56)}${n.toString(16).padStart(8, '0')}` })
    const proxy = startRpcProxy(A, { fetch: w.fetch, trusted: [B], fallbacks: [], logRanges: {}, headLag: 0n, quota: new QuotaBook() })
    try {
      const r = await call(proxy.url, [{ number: '0x50' }])
      expect(r.result).toEqual({ agree: false, number: '0x50', block: null })
    } finally {
      proxy.stop()
    }
    const behind = world({ [A]: same, [B]: (n) => (n <= 90 ? same(n) : null) })
    const p2 = startRpcProxy(A, { fetch: behind.fetch, trusted: [B], fallbacks: [], logRanges: {}, headLag: 0n, quota: new QuotaBook() })
    try {
      expect((await call(p2.url, [{ number: '0x60' }])).error.message).toMatch(/does not have block 96/)
    } finally {
      p2.stop()
    }
  })

  test('a single trusted operator cannot anchor', async () => {
    const w = world({ [A]: same, [A2]: same })
    const proxy = startRpcProxy(A, { fetch: w.fetch, trusted: [A2], fallbacks: [], logRanges: {}, headLag: 0n, quota: new QuotaBook() })
    try {
      expect((await call(proxy.url, [{ number: '0x50' }])).error.message).toMatch(/independent/)
    } finally {
      proxy.stop()
    }
  })
})

describe('fleet tick, shadow (otto/mamoru#534)', () => {
  test('an engine observation is diffed against the fleet\'s at its block: no mismatch, and the engine\'s cursors untouched', async () => {
    const c = chain()
    const { t } = tickOf(c)
    const inputs = [0, 1, 2, 3].map((i) => input(i))
    const obs: Observation[] = []
    for (const inp of inputs) obs.push(await observe(c.client, inp))
    // Not armed: kept, nothing observed.
    for (const i of [1, 2, 3]) t.noteEngineObservation(`k${i}`, obs[i]!, inputs[i]!)
    expect(t.stats.anchors).toBe(0)
    await t.tick()
    const cursorBefore = stableJson(inputs[0]!.historyCursor) + stableJson(inputs[0]!.depositsCursor)
    t.noteEngineObservation('k0', obs[0]!, inputs[0]!)
    await settle(t)
    expect(t.metrics()).toMatchObject({ mode: 'shadow', anchors: 1, anchorDisagree: 0, observations: 4, failed: 0, compared: 1, mismatches: {} })
    expect(t.stats.requests).toBeGreaterThan(0)
    expect(stableJson(inputs[0]!.historyCursor) + stableJson(inputs[0]!.depositsCursor)).toBe(cursorBefore)
    // Disarmed after one: the next observation is only kept.
    t.noteEngineObservation('k1', obs[1]!, inputs[1]!)
    await settle(t)
    expect(t.stats.anchors).toBe(1)
  })

  test('a field that differs is counted every time and logged once an hour', async () => {
    const c = chain()
    let now = 1_000_000
    const { t, logs } = tickOf(c, { now: () => now })
    const inp = input(0)
    const real = await observe(c.client, inp)
    const off = { ...real, native: real.native + 1n }
    for (let k = 0; k < 2; k++) {
      await t.tick()
      t.noteEngineObservation('k0', off, inp)
      await settle(t)
      now += 60_000
    }
    expect(t.stats.compared).toBe(2)
    expect(t.stats.mismatches).toEqual({ native: 2 })
    expect(logs.filter((l) => l.includes('mismatch native'))).toHaveLength(1)
  })

  test('the sampled engines rotate: one compared in this rotation does not anchor again until every engine was', async () => {
    const c = chain()
    const { t } = tickOf(c)
    const inputs = [0, 1].map((i) => input(i))
    const obs = await Promise.all(inputs.map((x) => observe(c.client, x)))
    t.noteEngineObservation('k1', obs[1]!, inputs[1]!)
    await t.tick()
    t.noteEngineObservation('k0', obs[0]!, inputs[0]!)
    await settle(t)
    await t.tick()
    t.noteEngineObservation('k0', obs[0]!, inputs[0]!)
    await settle(t)
    expect(t.stats.compared).toBe(1)
    t.noteEngineObservation('k1', obs[1]!, inputs[1]!)
    await settle(t)
    expect(t.stats.compared).toBe(2)
  })

  test('providers that disagree (or fail) on the anchor: no fleet observation; the engines are not touched', async () => {
    const c = chain()
    const { t, logs } = tickOf(c, { anchor: fakeAnchor(chain(), { disagree: true }) })
    const inp = input(0)
    const obs = await observe(c.client, inp)
    await t.tick()
    t.noteEngineObservation('k0', obs, inp)
    await settle(t)
    expect(t.metrics()).toMatchObject({ anchors: 0, anchorDisagree: 1, observations: 0, compared: 0 })
    expect(logs.some((l) => l.includes('different hashes'))).toBe(true)
    const f = tickOf(c, { anchor: fakeAnchor(c, { fail: true }) }).t
    await f.tick()
    f.noteEngineObservation('k0', obs, inp)
    await settle(f)
    expect(f.metrics()).toMatchObject({ anchors: 0, anchorFailed: 1, observations: 0 })
  })

  test('an engine on another block hash than both providers: counted as a disagreement, nothing compared', async () => {
    const c = chain()
    const { t } = tickOf(c)
    const inp = input(0)
    const obs = await observe(c.client, inp)
    await t.tick()
    t.noteEngineObservation('k0', { ...obs, block: { ...obs.block, hash: `0x${'e'.repeat(64)}` } }, inp)
    await settle(t)
    expect(t.metrics()).toMatchObject({ anchors: 1, anchorDisagree: 1, compared: 0, observations: 0 })
  })

  test('armed with no engine observation: nothing is read until one comes, however late in the period (otto/mamoru#614)', async () => {
    const c = chain()
    const clock = timers()
    const { t } = tickOf(c, clock)
    const inp = input(0)
    const obs = await observe(c.client, inp)
    await t.tick()
    expect(clock.pending).toHaveLength(0)
    await settle(t)
    expect(t.metrics()).toMatchObject({ ticks: 1, anchors: 0, observations: 0, compared: 0 })
    t.noteEngineObservation('k0', obs, inp)
    await settle(t)
    expect(t.metrics()).toMatchObject({ anchors: 1, observations: 1, compared: 1 })
  })

  test('an engine the rotation waits for that stops observing does not end the comparisons (otto/mamoru#614)', async () => {
    const c = chain()
    const { t } = tickOf(c)
    const inputs = [0, 1].map((i) => input(i))
    const obs = await Promise.all(inputs.map((x) => observe(c.client, x)))
    // k1 observed once, before the first tick, and never again.
    t.noteEngineObservation('k1', obs[1]!, inputs[1]!)
    const period = async () => {
      await t.tick()
      t.noteEngineObservation('k0', obs[0]!, inputs[0]!)
      await settle(t)
      return t.stats.compared
    }
    expect(await period()).toBe(1)
    // Compared already in this rotation: this period waits for k1.
    expect(await period()).toBe(1)
    // k1 did not come: a new rotation, and k0 is compared again.
    expect(await period()).toBe(2)
  })
})

describe('fleet tick, on (otto/mamoru#534)', () => {
  test('the engines it triggers get the observation their own observe would make at the anchor; others observe on their own', async () => {
    const c = chain()
    const { t } = tickOf(c, { mode: 'on' })
    const own = [0, 1, 2].map((i) => input(i))
    const fed = [0, 1, 2].map((i) => input(i))
    const got = new Map<string, Promise<Observation | null>>()
    t.attach({ due: () => ['k0', 'k1', 'k2'], kick: (key) => got.set(key, t.observeFor(key, fed[Number(key.slice(1))]!)) })
    // Not gathering: null, observe on its own.
    expect(await t.observeFor('k0', fed[0]!)).toBeNull()
    await t.tick()
    for (const i of [0, 1, 2]) {
      const o = await got.get(`k${i}`)!
      expect(o).not.toBeNull()
      expect(stableJson(o)).toBe(stableJson(await observe(c.client, own[i]!)))
    }
    expect(t.metrics()).toMatchObject({ mode: 'on', anchors: 1, served: 3, observations: 3 })
  })

  test('no agreed anchor: no engine is triggered, each observes on its own', async () => {
    const c = chain()
    const { t } = tickOf(c, { mode: 'on', anchor: fakeAnchor(c, { disagree: true }) })
    const kicked: string[] = []
    t.attach({ due: () => ['k0'], kick: (k) => kicked.push(k) })
    await t.tick()
    expect(kicked).toEqual([])
    expect(await t.observeFor('k0', input(0))).toBeNull()
    expect(t.metrics()).toMatchObject({ anchorDisagree: 1, served: 0 })
  })

  test('an engine that reaches its observation after the gathering closed observes on its own', async () => {
    const c = chain()
    const clock = timers()
    const { t } = tickOf(c, { mode: 'on', ...clock })
    let first: Promise<Observation | null> | null = null
    t.attach({ due: () => ['k0', 'k1'], kick: (key) => key === 'k0' && (first = t.observeFor('k0', input(0))) })
    const run = t.tick()
    // k1 never comes: the gathering closes on its timer.
    for (let i = 0; i < 100 && !clock.pending.some((p) => p.ms === 15_000); i++) await Bun.sleep(2)
    clock.pending.find((p) => p.ms === 15_000)!.fn()
    await run
    expect(await first!).not.toBeNull()
    expect(await t.observeFor('k1', input(1))).toBeNull()
  })
})

describe('fleet tick, gate r1 (otto/mamoru#534)', () => {
  test('a fleet observation that never completes is given up: engines observe on their own, their cursors untouched, the next tick runs', async () => {
    const c = chain()
    const hung = createPublicClient({ transport: custom({ request: (r: { method: string }) => (r.method === 'eth_getLogs' ? new Promise(() => {}) : c.client.request(r as never)) }, { retryCount: 0 }) }) as PublicClient
    const { t } = tickOf(c, { mode: 'on', client: hung, observeTimeoutMs: 150 })
    const inp = input(0)
    const before = stableJson(inp.historyCursor) + stableJson(inp.depositsCursor)
    let got: Promise<Observation | null> | null = null
    t.attach({ due: () => ['k0'], kick: () => (got = t.observeFor('k0', inp)) })
    await t.tick()
    expect(await got!).toBeNull()
    expect((t as unknown as { running: boolean }).running).toBe(false)
    expect(stableJson(inp.historyCursor) + stableJson(inp.depositsCursor)).toBe(before)
    expect(t.metrics()).toMatchObject({ anchors: 1, failedTicks: 1, served: 0 })
    await t.tick()
    expect(t.metrics()).toMatchObject({ anchors: 2, failedTicks: 2 })
  })
})

describe('the engine with a fleet tick (otto/mamoru#534)', () => {
  const policy = POLICIES['conservador-live-v2']!
  const sessionKey = privateKeyToAccount(generatePrivateKey())
  const ACCOUNT = acct(0)
  const sessions = (): EngineSession[] => {
    const caps = new Proxy({}, { get: () => 10n ** 12n }) as Record<string, bigint>
    return policy.session.grants
      .filter((g) => !g.perPosition)
      .map((g, i) => {
        const grant = instantiateGrant(policy, grantKey(g), { account: ACCOUNT, sessionKey: sessionKey.address, chainId: 8453, salt: `0x${(i + 1).toString(16).padStart(64, '0')}`, validAfter: 0, validUntil: 2_000_000_000, caps, admittedTokenIds: [] })
        return { name: grantKey(g), grant, permissionId: permissionIdOf(toSmartSession(grant)) }
      })
  }
  const stops: (() => void)[] = []
  const savedLag = process.env.MAMORU_HEAD_LAG
  beforeEach(() => {
    process.env.MAMORU_HEAD_LAG = '0'
  })
  afterEach(() => {
    for (const s of stops.splice(0)) s()
    if (savedLag === undefined) delete process.env.MAMORU_HEAD_LAG
    else process.env.MAMORU_HEAD_LAG = savedLag
  })
  const engineOn = (rpcUrl: string, hooks: Pick<ConstructorParameters<typeof Engine>[0], 'onObserved' | 'fleetObserve' | 'books' | 'decideOnly'>) => {
    const e = new Engine(
      { mode: 'live', chainId: 8453, signingChainIds: [8453], rpcUrl, bundlerUrl: 'http://127.0.0.1:9/', policy, account: ACCOUNT, sessionKey, nonceLane: 0, depositsAfter: 800n, historyFromBlock: 800n, sessions: sessions(), catchUpBlocks: 50n, ...hooks },
      { waitBlock: async () => {} },
    )
    for (const id of [11n, 12n]) e.allowedTokenIds.push(id)
    return e
  }

  test('shadow: the engine\'s own observation (session reads included) matches the fleet\'s at its block', async () => {
    const c = chain()
    const served = c.serve()
    stops.push(served.stop)
    const { t } = tickOf(c)
    const e = engineOn(served.url, { onObserved: (o, i) => t.noteEngineObservation('k0', o, i) })
    await t.tick()
    const obs = await e.observe()
    await settle(t)
    expect(t.metrics()).toMatchObject({ anchors: 1, compared: 1, mismatches: {} })
    expect(obs.sessions.length).toBeGreaterThan(0)
  })

  test('on: the fleet\'s observation is the engine\'s; null: it observes on its own', async () => {
    const c = chain()
    const served = c.serve()
    stops.push(served.stop)
    let fed: ObserveInput | null = null
    const fromFleet = await observe(c.client, input(0, { historyCursor: undefined, depositsCursor: undefined }))
    const marked = { ...fromFleet, native: 42n }
    let noted = 0
    const e = engineOn(served.url, { fleetObserve: async (i) => ((fed = i), marked), onObserved: () => noted++ })
    expect((await e.observe()).native).toBe(42n)
    expect(fed!.account).toBe(ACCOUNT)
    expect(noted).toBe(0)
    const own = engineOn(served.url, { fleetObserve: async () => null, onObserved: () => noted++ })
    expect((await own.observe()).native).toBe(10n ** 15n)
    expect(noted).toBe(1)
  })

  test('otto/mamoru#626: a harvest not read goes to the engine beside what is known, and is asked before the books made of it', async () => {
    const c = chain()
    const served = c.serve()
    stops.push(served.stop)
    const seen = await observe(c.client, input(0, { historyCursor: undefined, depositsCursor: undefined }))
    const said = async (hooks: Partial<ConstructorParameters<typeof Engine>[0]>) => {
      const r = await engineOn(served.url, { decideOnly: true, fleetObserve: async () => ({ ...seen, balances: { ...seen.balances, WETH: 9n } }), ...hooks }).review()
      if (r.kind !== 'decided') throw new Error(r.kind)
      const o = r.observation
      return { ...('harvested' in o ? { harvested: o.harvested } : {}), ...('harvestUnread' in o ? { harvestUnread: o.harvestUnread } : {}), ...('savings' in o ? { savings: o.savings } : {}), ...('savingsUnknown' in o ? { savingsUnknown: o.savingsUnknown } : {}) }
    }
    const books = () => ({ harvested: { WETH: { amount: 20n, since: 5 } } })
    const known = { harvested: { WETH: { amount: 9n, since: 5 } } }
    expect(await said({ books })).toEqual(known)
    expect(await said({ books, harvestUnread: async () => false })).toEqual(known)
    expect(await said({ books, harvestUnread: async () => true })).toEqual({ ...known, harvestUnread: true })
    expect(await said({ books: () => ({ harvested: null, savings: undefined }), harvestUnread: async () => false })).toEqual({})
    const savings = { pending: 1n, shares: {} }
    expect(await said({ books: () => ({ ...books(), savings }) })).toEqual({ ...known, savings })
    expect(await said({ books: () => ({ harvested: null, savings: null }), harvestUnread: async () => true })).toEqual({ harvestUnread: true, savingsUnknown: true })
    const order: string[] = []
    await said({
      harvestUnread: async (block) => { await Bun.sleep(5); order.push(`read ${block === seen.block.number}`); return false },
      books: (balances, vaults, block) => (order.push(`books ${block === seen.block.number} ${balances.WETH} ${vaults === seen.vaults}`), books()),
    })
    expect(order).toEqual(['read true', 'books true 9 true'])
  })
})
