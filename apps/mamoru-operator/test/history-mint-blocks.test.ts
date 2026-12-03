// otto/mamoru#461 (step 1): the engine reads the mint block of a position new to its history cursor once (one eth_getLogs
// of the position manager's Transfer from 0x0), keeps it through the operator (onMintBlocks), and reads that position's
// history from its mint, never from the account's activation. An NFT sent to the Safe counts from its mint too: the
// principal its earlier owner decreased and did not collect is still owed with it.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { numberToHex, toEventSelector, type Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import type { Address } from '@mamoru/domain'
import { POLICIES, grantKey, instantiateGrant } from '@mamoru/policy'
import { permissionIdOf, toSmartSession } from '@mamoru/account/sessions'
import { address, baseRegistry } from '@mamoru/registry'
import { Engine, type EngineSession } from '@mamoru/scenarios/driver/engine.ts'
import { FakeChain } from '../../../packages/rpc/test/fake-chain.ts'
import { historyLaneUrl, startRpcProxy } from '../src/rpc-proxy.ts'
import { MinuteLimiter } from '../src/hypersync.ts'

const UPSTREAM = 'https://example.base-mainnet.quiknode.pro/test-key/'
const WITNESS = 'https://base-rpc.publicnode.com'
const ACCOUNT = '0x00000000000000000000000000000000000000aa' as Address
const STRANGER = '0x00000000000000000000000000000000000000bb' as Address
const NPM = address('NonfungiblePositionManager', baseRegistry)
const TRANSFER = toEventSelector('Transfer(address,address,uint256)')
const ORIGIN = 100n
const policy = POLICIES['conservador-live-v2']!
const sessionKey = privateKeyToAccount(generatePrivateKey())
const word = (x: bigint | Address) => numberToHex(BigInt(x), { size: 32 })

function sessions(): EngineSession[] {
  const caps = new Proxy({}, { get: () => 10n ** 12n }) as Record<string, bigint>
  return policy.session.grants
    .filter((g) => !g.perPosition)
    .map((g, i) => {
      const grant = instantiateGrant(policy, grantKey(g), { account: ACCOUNT, sessionKey: sessionKey.address, chainId: 8453, salt: `0x${(i + 1).toString(16).padStart(64, '0')}`, validAfter: 0, validUntil: 2_000_000_000, caps, admittedTokenIds: [] })
      return { name: grantKey(g), grant, permissionId: permissionIdOf(toSmartSession(grant)) }
    })
}

/**
 * Position 11: minted by the engine at 840 (its block recorded). Position 13: minted by a stranger at 820, who decreased
 * it at 850 and never collected, then sent to the Safe at 1500. Position 14: minted to the Safe at 1950, above finalized.
 */
function view(): FakeChain {
  const c = new FakeChain()
  c.code.set(ACCOUNT.toLowerCase(), '0x6001')
  c.addPosition(ACCOUNT, 11n, 'pool:USDC/cbBTC/500')
  c.addPosition(ACCOUNT, 13n, 'pool:USDC/USDT/100', [40n, 1n])
  c.addPosition(ACCOUNT, 14n, 'pool:WETH/USDC/3000')
  const mint = (id: bigint, to: Address, block: bigint) => c.logs.push({ address: NPM, topics: [TRANSFER, word(0n), word(to), word(id)] as Hex[], data: '0x', blockNumber: block, logIndex: 5 })
  mint(13n, STRANGER, 820n)
  mint(11n, ACCOUNT, 840n)
  mint(14n, ACCOUNT, 1950n)
  c.logs.push({ address: NPM, topics: [TRANSFER, word(STRANGER), word(ACCOUNT), word(13n)] as Hex[], data: '0x', blockNumber: 1500n, logIndex: 1 })
  c.addPositionEvent('DecreaseLiquidity', 13n, 850n, 0, [40n, 1n])
  c.addPositionEvent('DecreaseLiquidity', 11n, 900n, 0, [7n, 7n])
  Object.assign(c, { head: 2000n, safe: 1900n, finalized: 1800n })
  return c
}

type Hooked = { minted: Map<string, bigint>[] }
const engine = (rpcUrl: string, o: { ids: bigint[]; lean?: boolean; mintedAt?: Record<string, string>; historyRpcUrl?: string } & Partial<Hooked>) => {
  const hooked: Hooked = { minted: [] }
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
      depositsAfter: ORIGIN,
      historyFromBlock: ORIGIN,
      sessions: sessions(),
      catchUpBlocks: 40_000n,
      ...(o.lean ? { historyLean: () => true, mintedAt: o.mintedAt ?? {}, mintLookup: true, historyFinalizedStep: 0n, ...(o.historyRpcUrl ? { historyRpcUrl: o.historyRpcUrl } : {}) } : {}),
    },
    { waitBlock: async () => {}, onMintBlocks: (m) => hooked.minted.push(new Map(m)) },
  )
  e.allowedTokenIds.push(...o.ids)
  return { e, hooked }
}

const plain = (x: unknown) => JSON.parse(JSON.stringify(x, (_, v) => (typeof v === 'bigint' ? v.toString() : v)))
const isMintRead = (r: { method: string; params: any }) => r.method === 'eth_getLogs' && r.params[0]?.topics?.[0] === TRANSFER && r.params[0]?.address?.toLowerCase() === NPM.toLowerCase()
const historyReads = (c: FakeChain) => c.requests.filter((r) => r.method === 'eth_getLogs' && !isMintRead(r) && r.params[0]?.address?.toLowerCase() === NPM.toLowerCase())

const stops: (() => void)[] = []
const savedLag = process.env.MAMORU_HEAD_LAG
beforeEach(() => {
  process.env.MAMORU_HEAD_LAG = '0'
})
afterEach(() => {
  for (const stop of stops.splice(0)) stop()
  if (savedLag === undefined) delete process.env.MAMORU_HEAD_LAG
  else process.env.MAMORU_HEAD_LAG = savedLag
})

describe('mint blocks for every position (otto/mamoru#461 step 1)', () => {
  test('an NFT sent to the Safe: its mint is read once, kept, and its history starts there with the same principal', async () => {
    const [lean, ref] = [view(), view()]
    const [a, b] = [lean.serve(), ref.serve()]
    stops.push(a.stop, b.stop)
    const leaned = engine(a.url, { ids: [11n, 13n], lean: true, mintedAt: { '11': '840' } })
    const reference = engine(b.url, { ids: [11n, 13n] })
    const [x, y] = [await leaned.e.review(), await reference.e.review()]
    if (x.kind !== 'decided' || y.kind !== 'decided') throw new Error(`${x.kind} / ${y.kind}`)
    expect(plain({ ...x.observation, sessions: undefined })).toEqual(plain({ ...y.observation, sessions: undefined }))
    // The stranger's decrease at 850 is principal owed with the NFT.
    const p13 = x.observation.positions.find((p) => p.tokenId === 13n)!
    expect([p13.principalOwed0, p13.principalOwed1]).toEqual([40n, 1n])
    // One mint read for the one id without a block, from 0 to the finalized block; the mint, not the transfer in.
    expect(lean.requests.filter(isMintRead).map((r) => [BigInt(r.params[0].fromBlock), BigInt(r.params[0].toBlock), r.params[0].topics[3]])).toEqual([[0n, 1800n, [word(13n)]]])
    expect(leaned.hooked.minted).toEqual([new Map([['13', 820n]])])
    // No history read starts below the earliest mint; the reference reads from the activation.
    expect(historyReads(lean).every((r) => BigInt(r.params[0].fromBlock) >= 820n)).toBe(true)
    expect(historyReads(ref).some((r) => BigInt(r.params[0].fromBlock) === ORIGIN + 1n || BigInt(r.params[0].fromBlock) === ORIGIN)).toBe(true)

    // A restart with what the operator kept: not read again.
    const again = view()
    const c = again.serve()
    stops.push(c.stop)
    const restarted = engine(c.url, { ids: [11n, 13n], lean: true, mintedAt: { '11': '840', '13': '820' } })
    expect((await restarted.e.review()).kind).toBe('decided')
    expect(again.requests.filter(isMintRead)).toEqual([])
  })

  test('a failed mint read: the review fails, nothing is read from the activation, and it is read again only after the wait', async () => {
    const chain = view()
    let refuse = true
    chain.onRequest = (r) => {
      if (refuse && isMintRead(r)) throw Object.assign(new Error('history range queued'), { code: -32002 })
    }
    const s = chain.serve()
    stops.push(s.stop)
    const { e, hooked } = engine(s.url, { ids: [13n], lean: true })
    const first = await e.review()
    expect(first.kind).toBe('observation-failed')
    if (first.kind !== 'observation-failed') throw new Error('unreachable')
    expect(first.code).toBe('OBS_RPC_UNAVAILABLE')
    expect(first.detail).toContain('mint block of position 13')
    expect(historyReads(chain)).toEqual([])
    expect(chain.requests.filter(isMintRead).length).toBe(1)
    // At once again: not asked (MINT_READ_RETRY_MS), still failing.
    expect((await e.review()).kind).toBe('observation-failed')
    expect(chain.requests.filter(isMintRead).length).toBe(1)
    // After the wait, the read answers.
    refuse = false
    ;(e as unknown as { mintReadAt: number }).mintReadAt = 0
    expect((await e.review()).kind).toBe('decided')
    expect(hooked.minted).toEqual([new Map([['13', 820n]])])
    expect(historyReads(chain).every((r) => BigInt(r.params[0].fromBlock) >= 820n)).toBe(true)
  })

  test('a position minted above the finalized block: no history at or below it, nothing kept as its mint', async () => {
    const [lean, ref] = [view(), view()]
    // The fake answers ownerOf at any block: 14 is left out of its positions, so it has no owner at the finalized block.
    for (const c of [lean, ref]) c.positions.splice(c.positions.findIndex((p) => p.tokenId === 14n), 1)
    const [a, b] = [lean.serve(), ref.serve()]
    stops.push(a.stop, b.stop)
    const leaned = engine(a.url, { ids: [14n], lean: true })
    const reference = engine(b.url, { ids: [14n] })
    const [x, y] = [await leaned.e.review(), await reference.e.review()]
    if (x.kind !== 'decided' || y.kind !== 'decided') throw new Error(`${x.kind} / ${y.kind}`)
    expect(plain({ ...x.observation, sessions: undefined })).toEqual(plain({ ...y.observation, sessions: undefined }))
    expect(leaned.hooked.minted).toEqual([])
    expect(historyReads(lean).every((r) => BigInt(r.params[0].fromBlock) >= 1801n)).toBe(true)
  })

  test('a position not found while its token existed at the finalized block: the review waits, nothing floored', async () => {
    const chain = view()
    // Its mint left out of the answer: ownerOf answers, so it is not taken as minted after the finalized block.
    chain.logs.splice(chain.logs.findIndex((l) => l.topics[3] === word(13n) && l.topics[1] === word(0n)), 1)
    const s = chain.serve()
    stops.push(s.stop)
    const { e, hooked } = engine(s.url, { ids: [13n], lean: true })
    const r = await e.review()
    if (r.kind !== 'observation-failed') throw new Error(r.kind)
    expect(r.detail).toContain('existed there')
    expect(hooked.minted).toEqual([])
    expect(historyReads(chain)).toEqual([])
  })

  test('through the proxy with HyperSync down: the mint read is queued, no keyed page is asked, the review waits', async () => {
    const [up, wit] = [view(), view()]
    const served: Record<string, { url: string; stop: () => void }> = { [UPSTREAM]: up.serve(), [WITNESS]: wit.serve() }
    const hsAsked: unknown[] = []
    const fetchOf = (url: string, init: RequestInit) => {
      if (url.startsWith('https://8453.hypersync.xyz')) {
        hsAsked.push(init.body)
        return Promise.resolve(new Response('', { status: 429 }))
      }
      return fetch(served[url]!.url, init)
    }
    const proxy = startRpcProxy(UPSTREAM, {
      fallbacks: [WITNESS],
      logRanges: {},
      readCache: true,
      chainId: 8453,
      hypersync: { url: 'https://8453.hypersync.xyz', token: 'test-token-not-real', limiter: new MinuteLimiter(100), fetch: fetchOf },
      historyKeyedMaxBlocks: 500,
      finalizedWaitMs: 200,
      fetch: fetchOf,
    })
    stops.push(proxy.stop, ...Object.values(served).map((x) => x.stop))
    const url = `${proxy.url}c/engine`
    const { e } = engine(url, { ids: [13n], lean: true, historyRpcUrl: historyLaneUrl(url) })
    const r = await e.review()
    expect(r.kind).toBe('observation-failed')
    if (r.kind !== 'observation-failed') throw new Error('unreachable')
    expect(r.detail).toContain('queued')
    expect(hsAsked.length).toBe(1)
    expect([...up.requests, ...wit.requests].filter((q) => q.method === 'eth_getLogs')).toEqual([])
  })
})
