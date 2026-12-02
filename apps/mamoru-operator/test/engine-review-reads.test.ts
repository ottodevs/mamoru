// otto/mamoru#461: what one engine review asks the providers for, through the operator's proxy (read cache on, one
// upstream and one witness of another operator), and that the fewer requests leave the review's view and decision as
// they were: the same review run against the chain directly gives the same observation and the same decision.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import type { Address } from '@mamoru/domain'
import { POLICIES, grantKey, instantiateGrant } from '@mamoru/policy'
import { permissionIdOf, toSmartSession } from '@mamoru/account/sessions'
import { Engine, type EngineSession } from '@mamoru/scenarios/driver/engine.ts'
import { FakeChain } from '../../../packages/rpc/test/fake-chain.ts'
import { startRpcProxy } from '../src/rpc-proxy.ts'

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

const engine = (rpcUrl: string) => {
  const e = new Engine(
    { mode: 'live', chainId: 8453, signingChainIds: [8453], rpcUrl, bundlerUrl: 'http://127.0.0.1:9/', policy, account: ACCOUNT, sessionKey, nonceLane: 0, depositsAfter: 800n, historyFromBlock: 800n, sessions: sessions(), catchUpBlocks: 40_000n },
    { waitBlock: async () => {} },
  )
  for (const id of [11n, 12n, 13n]) e.allowedTokenIds.push(id)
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
  test('three positions: 2 log reads and 6 block reads in all (8 before the block clock, #499), and the same observation and decision as read directly', async () => {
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
    // otto/mamoru#499: 7 block reads before the block clock. The safe block read by number after the history read is the
    // one this review read by tag moments before, and the cursor's block (the previous review's safe block, read 1-3 s ago
    // here) is under the safe block and within SAFE_HEADER_TTL_MS: both are answered by the clock. Live, reviews of one
    // engine are 15 min apart, so only the first of the two is saved, one block read per review. The head, its final
    // check and each log range's own check always reach the provider.
    expect(up.byMethod()).toEqual({ eth_blockNumber: 1, eth_getBlockByNumber: 5, eth_call: 2, eth_getLogs: 2 })
    expect(up.requests.filter((r) => r.method === 'eth_getBlockByNumber').map((r) => r.params[0])).toEqual(['safe', '0x640', '0x640', '0x640', '0x640'])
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
})
