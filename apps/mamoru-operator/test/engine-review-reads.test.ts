// otto/mamoru#461: what one engine review asks the providers for, through the operator's proxy (read cache on, one
// upstream and one witness of another operator), and that the fewer requests leave the review's view and decision as
// they were: the same review run against the chain directly gives the same observation and the same decision.
import { afterEach, beforeEach, describe, expect, test, setDefaultTimeout } from 'bun:test'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import type { Address } from '@mamoru/domain'
import { POLICIES, grantKey, instantiateGrant } from '@mamoru/policy'
import { permissionIdOf, toSmartSession } from '@mamoru/account/sessions'
import { Engine, type EngineSession } from '@mamoru/scenarios/driver/engine.ts'
import { FakeChain } from '../../../packages/rpc/test/fake-chain.ts'
import { startRpcProxy } from '../src/rpc-proxy.ts'

// A limit is here to catch a test that hangs: these take seconds of their own, and several times that on a loaded machine.
setDefaultTimeout(30_000)

const UPSTREAM = 'https://example.base-mainnet.quiknode.pro/test-key/'
const WITNESS = 'https://base-rpc.publicnode.com'
const ACCOUNT = '0x00000000000000000000000000000000000000aa' as Address
const DEPOSITOR = '0x00000000000000000000000000000000000000cc' as Address
const policy = POLICIES['conservador-live-v2']!
const sessionKey = privateKeyToAccount(generatePrivateKey())

function sessions(): EngineSession[] {
  const caps = new Proxy({}, { get: () => 10n ** 12n }) as Record<string, bigint>
  return policy.session.grants
    .filter((g) => !g.perPosition)
    .map((g, i) => {
      const grant = instantiateGrant(policy, grantKey(g), { account: ACCOUNT, sessionKey: sessionKey.address, chainId: 8453, salt: `0x${(i + 1).toString(16).padStart(64, '0')}`, validAfter: 0, validUntil: 2_000_000_000, caps, admittedTokenIds: [] })
      return { name: grantKey(g), grant, permissionId: permissionIdOf(toSmartSession(grant)) }
    })
}

/** An account with three positions, history on both sides of each review's safe block, and deposits. */
function view(): FakeChain {
  const c = new FakeChain()
  c.code.set(ACCOUNT.toLowerCase(), '0x6001')
  c.addPosition(ACCOUNT, 11n, 'pool:USDC/cbBTC/500')
  c.addPosition(ACCOUNT, 12n, 'pool:WETH/USDC/3000')
  c.addPosition(ACCOUNT, 13n, 'pool:USDC/USDT/100')
  c.addPositionEvent('DecreaseLiquidity', 11n, 850n, 0, [40n, 1n])
  c.addPositionEvent('Collect', 12n, 1250n, 1, [3n, 4n])
  c.addPositionEvent('DecreaseLiquidity', 13n, 1550n, 0, [7n, 7n])
  c.addDeposit('USDC', DEPOSITOR, ACCOUNT, 5_000_000n, 1260n, 2)
  c.addDeposit('USDC', DEPOSITOR, ACCOUNT, 1_000_000n, 1590n, 0)
  return c
}

const engine = (rpcUrl: string, opts: { ids?: bigint[]; lean?: boolean; mintedAt?: Record<string, string>; catchUpBlocks?: bigint } = {}) => {
  const e = new Engine(
    {
      mode: 'live',
      chainId: 8453,
      signingChainIds: [8453],
      rpcUrl,
      bundlerUrl: 'http://127.0.0.1:9/',
      policy,
      account: ACCOUNT,
      sessionKey,
      nonceLane: 0,
      depositsAfter: 800n,
      historyFromBlock: 800n,
      sessions: sessions(),
      catchUpBlocks: opts.catchUpBlocks ?? 40_000n,
      ...(opts.lean ? { historyLean: () => true, mintedAt: opts.mintedAt ?? {} } : {}),
    },
    { waitBlock: async () => {} },
  )
  for (const id of opts.ids ?? [11n, 12n, 13n]) e.allowedTokenIds.push(id)
  return e
}

/** Moves every chain to the same head, safe and finalized blocks. */
const move = (chains: FakeChain[], head: bigint) => {
  for (const c of chains) Object.assign(c, { head, safe: head - 100n, finalized: head - 200n })
}

const plain = (x: unknown) => JSON.parse(JSON.stringify(x, (_, v) => (typeof v === 'bigint' ? v.toString() : v)))

const stops: (() => void)[] = []
const savedLag = process.env.MAMORU_HEAD_LAG
beforeEach(() => {
  // The fakes are single nodes: no head lag to absorb.
  process.env.MAMORU_HEAD_LAG = '0'
})
afterEach(() => {
  for (const stop of stops.splice(0)) stop()
  if (savedLag === undefined) delete process.env.MAMORU_HEAD_LAG
  else process.env.MAMORU_HEAD_LAG = savedLag
})

describe('one engine review through the proxy (otto/mamoru#461)', () => {
  test('three positions: 2 log reads and 8 block reads in all, and the same observation and decision as read directly', async () => {
    const [up, wit, direct] = [view(), view(), view()]
    const served: Record<string, { url: string; stop: () => void }> = { [UPSTREAM]: up.serve(), [WITNESS]: wit.serve() }
    const proxy = startRpcProxy(UPSTREAM, { fallbacks: [WITNESS], logRanges: {}, readCache: true, chainId: 8453, hypersync: null, fetch: (url, init) => fetch(served[url]!.url, init) })
    const own = direct.serve()
    stops.push(proxy.stop, own.stop, ...Object.values(served).map((x) => x.stop))
    const proxied = engine(`${proxy.url}c/engine`)
    const reference = engine(own.url)
    for (const head of [1000n, 1300n, 1600n]) {
      move([up, wit, direct], head)
      for (const c of [up, wit]) c.requests.length = 0
      // Past the proxy's one-second head share: each review reads its own head.
      await Bun.sleep(1_100)
      const [a, b] = [await proxied.review(), await reference.review()]
      expect(a.kind).toBe('decided')
      if (a.kind !== 'decided' || b.kind !== 'decided') throw new Error('unreachable')
      expect(a.observation.block.number).toBe(head)
      expect(plain({ ...a.observation, sessions: undefined })).toEqual(plain({ ...b.observation, sessions: undefined }))
      expect(plain(a.record.decision)).toEqual(plain(b.record.decision))
    }
    // The last review, with a cursor and deposits already read up to the previous safe block. Before #461 it was 8 block
    // reads and 3 log reads on the upstream and 3 block reads on the witness: the history read up to the safe block
    // and the one above it were two ranges, each with its own provider check and witness, and the deposits range
    // ending at the same block as the second asked its witness again.
    // otto/mamoru#499: the block clock answers none of the engine's block reads above the finalized block: its cursor,
    // slice and final hash checks reach the provider as before.
    expect(up.byMethod()).toEqual({ eth_blockNumber: 1, eth_getBlockByNumber: 7, eth_call: 2, eth_getLogs: 2 })
    expect(wit.byMethod()).toEqual({ eth_getBlockByNumber: 1 })
    // The position history: one range from the cursor to the head; the deposits: the same range.
    expect(up.requests.filter((r) => r.method === 'eth_getLogs').map((r) => [BigInt(r.params[0].fromBlock), BigInt(r.params[0].toBlock)])).toEqual([
      [1201n, 1600n],
      [1201n, 1600n],
    ])
    // The cursor moved to this review's safe block and holds only what is at or below it.
    const cursor = (proxied as unknown as { historyCursor: { through: bigint; events: { blockNumber: bigint }[] } }).historyCursor
    expect(cursor.through).toBe(1500n)
    expect(cursor.events.map((e) => e.blockNumber)).toEqual([850n, 1250n])
  })

  // otto/mamoru#461: the lean history reads (an /ops flag) change what is read, never what the engine sees or decides.
  test('lean history reads: the same observation and decision at every review, with fewer log blocks read', async () => {
    const [up, wit, direct] = [view(), view(), view()]
    const served: Record<string, { url: string; stop: () => void }> = { [UPSTREAM]: up.serve(), [WITNESS]: wit.serve() }
    const proxy = startRpcProxy(UPSTREAM, { fallbacks: [WITNESS], logRanges: {}, readCache: true, chainId: 8453, hypersync: null, fetch: (url, init) => fetch(served[url]!.url, init) })
    const own = direct.serve()
    stops.push(proxy.stop, own.stop, ...Object.values(served).map((x) => x.stop))
    // Positions 11 and 12 were minted by this engine (their blocks recorded), 13 was not: it is read from the origin.
    const leaned = engine(`${proxy.url}c/engine`, { ids: [], lean: true, mintedAt: { '11': '840', '12': '1240' }, catchUpBlocks: 100n })
    const reference = engine(own.url, { ids: [], catchUpBlocks: 100n })
    let logBlocks = 0n
    // No position to read, then 11, then 11 and 12, then none (closed), then all three.
    for (const [head, ids] of [
      [1000n, []],
      [1300n, [11n]],
      [1600n, [11n, 12n]],
      [2200n, []],
      [2600n, [11n, 12n, 13n]],
      [2700n, [11n, 12n, 13n]],
    ] as [bigint, bigint[]][]) {
      move([up, wit, direct], head)
      for (const e of [leaned, reference]) e.allowedTokenIds.splice(0, e.allowedTokenIds.length, ...ids)
      up.requests.length = 0
      await Bun.sleep(1_100)
      const [a, b] = [await leaned.review(), await reference.review()]
      if (a.kind !== 'decided' || b.kind !== 'decided') throw new Error(`review ${head}: ${a.kind} / ${b.kind}`)
      expect(plain({ ...a.observation, sessions: undefined })).toEqual(plain({ ...b.observation, sessions: undefined }))
      expect(plain(a.record.decision)).toEqual(plain(b.record.decision))
      logBlocks += up.requests.filter((r) => r.method === 'eth_getLogs').reduce((n, r) => n + BigInt(r.params[0].toBlock) - BigInt(r.params[0].fromBlock) + 1n, 0n)
    }
    // Every review read the history the reference read in full; the reference read its own straight from the chain.
    expect(logBlocks).toBeGreaterThan(0n)
    const history = (direct.requests ?? []).filter((r) => r.method === 'eth_getLogs')
    const directBlocks = history.reduce((n, r) => n + BigInt(r.params[0].toBlock) - BigInt(r.params[0].fromBlock) + 1n, 0n)
    expect(logBlocks).toBeLessThan(directBlocks)
  }, 30_000)
})
