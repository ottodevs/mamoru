// otto/mamoru#461 (step 1): the engine reads the mint block of a position new to its history cursor once (one eth_getLogs
// of the position manager's Transfer from 0x0), keeps it through the operator (onMintBlocks), and reads that position's
// history from its mint, never from the account's activation. An NFT sent to the Safe counts from its mint too: the
// principal its earlier owner decreased and did not collect is still owed with it.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { createPublicClient, http, numberToHex, toEventSelector, type Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import type { Address } from '@mamoru/domain'
import { POLICIES, grantKey, instantiateGrant } from '@mamoru/policy'
import { permissionIdOf, toSmartSession } from '@mamoru/account/sessions'
import { address, baseRegistry } from '@mamoru/registry'
import { provenNonexistent, type HistoryCursor } from '@mamoru/rpc'
import { Engine, HistoryPendingError, type EngineSession, type MintScan, type PreHistory, type PreScan } from '@mamoru/scenarios/driver/engine.ts'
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

type Hooked = { minted: Map<string, bigint>[]; pre: [string, PreHistory][]; mintScans: (MintScan | null)[]; preScans: (PreScan | null)[] }
const engine = (
  rpcUrl: string,
  o: { ids: bigint[]; lean?: boolean; mintedAt?: Record<string, string>; historyRpcUrl?: string; proveNonexistent?: (ids: readonly bigint[], hash: Hex) => Promise<string[]>; origin?: bigint; historyCursor?: HistoryCursor; preHistory?: ReadonlyMap<string, PreHistory>; mintScanBlocks?: bigint; laneBlocks?: bigint; mintScan?: MintScan; preScan?: PreScan } & Partial<Hooked>,
) => {
  const hooked: Hooked = { minted: [], pre: [], mintScans: [], preScans: [] }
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
      depositsAfter: o.origin ?? ORIGIN,
      historyFromBlock: o.origin ?? ORIGIN,
      ...(o.historyCursor ? { historyCursor: o.historyCursor } : {}),
      ...(o.preHistory ? { preHistory: o.preHistory } : {}),
      ...(o.mintScanBlocks ? { mintScanBlocks: o.mintScanBlocks } : {}),
      ...(o.mintScan ? { mintScan: o.mintScan } : {}),
      ...(o.preScan ? { preScan: o.preScan } : {}),
      sessions: sessions(),
      catchUpBlocks: 40_000n,
      ...(o.lean ? { historyLean: () => true, mintedAt: o.mintedAt ?? {}, mintLookup: true, historyFinalizedStep: o.laneBlocks ?? 0n, ...(o.historyRpcUrl ? { historyRpcUrl: o.historyRpcUrl } : {}), ...(o.proveNonexistent ? { proveNonexistent: o.proveNonexistent } : {}) } : {}),
    },
    { waitBlock: async () => {}, onMintBlocks: (m) => hooked.minted.push(new Map(m)), onPreHistory: (id, h) => hooked.pre.push([id, h]), onMintScan: (x) => hooked.mintScans.push(x && { ...x, ids: [...x.ids] }), onPreScan: (x) => hooked.preScans.push(x && { ...x, events: [...x.events] }) },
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

  test('a failed mint read: the review still decides (no harvest of that position), nothing is read from the activation, read again after the wait', async () => {
    const [chain, ref] = [view(), view()]
    let refuse = true
    chain.onRequest = (r) => {
      if (refuse && isMintRead(r)) throw Object.assign(new Error('history range queued'), { code: -32002 })
    }
    const [s, t] = [chain.serve(), ref.serve()]
    stops.push(s.stop, t.stop)
    const { e, hooked } = engine(s.url, { ids: [13n], lean: true })
    const reference = engine(t.url, { ids: [13n] })
    const [first, y] = [await e.review(), await reference.e.review()]
    if (first.kind !== 'decided' || y.kind !== 'decided') throw new Error(`${first.kind} / ${y.kind}`)
    // Marked, on the conservative bound (all collectable is principal), and the same decision as with its history read.
    expect(first.observation.historyPending).toEqual([13n])
    const p13 = first.observation.positions.find((p) => p.tokenId === 13n)!
    expect([p13.principalOwed0, p13.principalOwed1]).toEqual([p13.collectable0, p13.collectable1])
    expect(plain(first.record.decision)).toEqual(plain(y.record.decision))
    expect(e.mintReadIssue).toContain('queued')
    expect(historyReads(chain)).toEqual([])
    expect(chain.requests.filter(isMintRead).length).toBe(1)
    // At once again: not asked (MINT_READ_RETRY_MS).
    expect((await e.review()).kind).toBe('decided')
    expect(chain.requests.filter(isMintRead).length).toBe(1)
    // After the wait, the read answers and the history is read from the mint.
    refuse = false
    ;(e as unknown as { mintReadAt: number }).mintReadAt = 0
    const done = await e.review()
    if (done.kind !== 'decided') throw new Error(done.kind)
    expect(done.observation.historyPending).toBeUndefined()
    expect(hooked.minted).toEqual([new Map([['13', 820n]])])
    expect(historyReads(chain).length).toBeGreaterThan(0)
    expect(historyReads(chain).every((r) => BigInt(r.params[0].fromBlock) >= 820n)).toBe(true)
  })

  /** Two independent providers that answer ownerOf (FakeChain: the position manager's nonexistent-token revert for an unknown id). */
  const trusted = (c: () => FakeChain) => {
    const servers = [c().serve(), c().serve()]
    stops.push(...servers.map((x) => x.stop))
    return servers.map((x) => createPublicClient({ transport: http(x.url, { retryCount: 0 }) }))
  }

  test('a position minted above the finalized block, proven nonexistent there by both providers: floored, never kept as a mint', async () => {
    const [lean, ref] = [view(), view()]
    // The fake answers ownerOf at any block: 14 is left out of its positions, so it has no owner at the finalized block.
    const without14 = () => {
      const c = view()
      c.positions.splice(c.positions.findIndex((p) => p.tokenId === 14n), 1)
      return c
    }
    for (const c of [lean, ref]) c.positions.splice(c.positions.findIndex((p) => p.tokenId === 14n), 1)
    const [a, b] = [lean.serve(), ref.serve()]
    stops.push(a.stop, b.stop)
    const clients = trusted(without14)
    const leaned = engine(a.url, { ids: [14n], lean: true, proveNonexistent: (ids, hash) => provenNonexistent(clients, ids, hash) })
    const reference = engine(b.url, { ids: [14n] })
    const [x, y] = [await leaned.e.review(), await reference.e.review()]
    if (x.kind !== 'decided' || y.kind !== 'decided') throw new Error(`${x.kind} / ${y.kind}`)
    expect(plain({ ...x.observation, sessions: undefined })).toEqual(plain({ ...y.observation, sessions: undefined }))
    expect(leaned.hooked.minted).toEqual([])
    expect(historyReads(lean).every((r) => BigInt(r.params[0].fromBlock) >= 1801n)).toBe(true)
  })

  test('a faulty 0x backend beside a provider that proves it: not floored, the position stays pending', async () => {
    const chain = view()
    // Its mint left out of the answer, and one provider answering an empty revert: no proof it did not exist.
    chain.logs.splice(chain.logs.findIndex((l) => l.topics[3] === word(13n) && l.topics[1] === word(0n)), 1)
    const s = chain.serve()
    stops.push(s.stop)
    const [proves] = trusted(() => {
      const c = view()
      c.positions.splice(c.positions.findIndex((p) => p.tokenId === 13n), 1)
      return c
    })
    const faulty = view()
    faulty.failRead(NPM, 'ownerOf(uint256)')
    const f = faulty.serve()
    stops.push(f.stop)
    const clients = [proves!, createPublicClient({ transport: http(f.url, { retryCount: 0 }) })]
    const { e, hooked } = engine(s.url, { ids: [13n], lean: true, proveNonexistent: (ids, hash) => provenNonexistent(clients, ids, hash) })
    const r = await e.review()
    if (r.kind !== 'decided') throw new Error(r.kind)
    expect(r.observation.historyPending).toEqual([13n])
    expect(e.mintReadIssue).toContain('no proof')
    expect(hooked.minted).toEqual([])
    expect(historyReads(chain)).toEqual([])
  })

  test('through the proxy with HyperSync down: the mint read is queued, no keyed history page is asked, the review still decides', async () => {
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
    if (r.kind !== 'decided') throw new Error(r.kind)
    expect(r.observation.historyPending).toEqual([13n])
    expect(e.mintReadIssue).toContain('queued')
    expect(hsAsked.length).toBeGreaterThanOrEqual(1)
    // No position-manager log read reached a provider (the deposits read is the engine's own, not history).
    expect([...up.requests, ...wit.requests].filter((q) => q.method === 'eth_getLogs' && q.params[0]?.address?.toLowerCase() === NPM.toLowerCase())).toEqual([])
  })

  // otto/mamoru#486 final pass: being in a restored cursor is no coverage from the mint.
  test('an imported NFT decreased before the activation, in a cursor from before mint blocks: pending, then read from its mint, principal right', async () => {
    const chain = view()
    let refuse = true
    chain.onRequest = (r) => {
      if (refuse && isMintRead(r)) throw Object.assign(new Error('history range queued'), { code: -32002 })
    }
    const s = chain.serve()
    stops.push(s.stop)
    // Activated at 1,000: the stranger's decrease at 850 (minted at 820) is before it. The cursor holds 13 from 1,000.
    const restored = (): HistoryCursor => ({ fromBlock: 1_000n, through: 1_700n, hash: chain.hashOf(1_700n), ids: new Set(['13']), events: [], backfill: null })
    const { e, hooked } = engine(s.url, { ids: [13n], lean: true, origin: 1_000n, historyCursor: restored() })
    const first = await e.review()
    if (first.kind !== 'decided') throw new Error(first.kind)
    // No mint block yet: pending, on the conservative bound (nothing of it harvestable).
    expect(first.observation.historyPending).toEqual([13n])
    // otto/mamoru#486: why, for the operator's log line.
    expect(e.historyPendingWhy([13n])).toBe('mint unknown')
    const p1 = first.observation.positions.find((p) => p.tokenId === 13n)!
    expect([p1.principalOwed0, p1.principalOwed1]).toEqual([p1.collectable0, p1.collectable1])
    // The mint read answers: its history from the mint to the activation is read once on the lane, and kept.
    refuse = false
    ;(e as unknown as { mintReadAt: number }).mintReadAt = 0
    const second = await e.review()
    if (second.kind !== 'decided') throw new Error(second.kind)
    expect(second.observation.historyPending).toBeUndefined()
    const p2 = second.observation.positions.find((p) => p.tokenId === 13n)!
    expect([p2.principalOwed0, p2.principalOwed1]).toEqual([40n, 1n])
    expect(hooked.pre.map(([id, h]) => [id, h.from, h.through, h.events.map((x) => x.blockNumber)])).toEqual([['13', 820n, 999n, [850n]]])
    expect(historyReads(chain).some((r) => BigInt(r.params[0].fromBlock) === 820n && BigInt(r.params[0].toBlock) === 999n)).toBe(true)
    // Without it (the cursor alone, from the activation), the decrease would be missed: principal 0, all of it "fees".
    const plainChain = view()
    const t = plainChain.serve()
    stops.push(t.stop)
    const plain = engine(t.url, { ids: [13n], origin: 1_000n, historyCursor: restored() })
    const r = await plain.e.review()
    if (r.kind !== 'decided') throw new Error(r.kind)
    const p0 = r.observation.positions.find((p) => p.tokenId === 13n)!
    expect([p0.principalOwed0, p0.principalOwed1]).toEqual([0n, 0n])

    // A restart with what was kept: no mint read, no read before the activation.
    const again = view()
    const u = again.serve()
    stops.push(u.stop)
    const restarted = engine(u.url, { ids: [13n], lean: true, origin: 1_000n, mintedAt: { '13': '820' }, historyCursor: restored(), preHistory: new Map(hooked.pre) })
    const third = await restarted.e.review()
    if (third.kind !== 'decided') throw new Error(third.kind)
    expect(third.observation.historyPending).toBeUndefined()
    const p3 = third.observation.positions.find((p) => p.tokenId === 13n)!
    expect([p3.principalOwed0, p3.principalOwed1]).toEqual([40n, 1n])
    expect(again.requests.filter(isMintRead)).toEqual([])
    expect(historyReads(again).every((x) => BigInt(x.params[0].fromBlock) >= 1_000n)).toBe(true)
  })
})

describe('the history lane in kept slices (otto/mamoru#486 r6)', () => {
  test('the mint scan reads one kept slice per review; a restart goes on from the slice kept', async () => {
    const chain = view()
    const s = chain.serve()
    stops.push(s.stop)
    const { e, hooked } = engine(s.url, { ids: [13n], lean: true, mintScanBlocks: 500n })
    await e.review()
    expect(hooked.mintScans).toEqual([{ ids: ['13'], through: 499n }])
    expect(hooked.minted).toEqual([])
    // Restarted with the scan kept: from 500, not from 0, and the mint at 820 is found there.
    const again = view()
    const t = again.serve()
    stops.push(t.stop)
    const r = engine(t.url, { ids: [13n], lean: true, mintScanBlocks: 500n, mintScan: hooked.mintScans[0]! })
    const x = await r.e.review()
    if (x.kind !== 'decided') throw new Error(x.kind)
    expect(again.requests.filter(isMintRead).map((q) => [BigInt(q.params[0].fromBlock), BigInt(q.params[0].toBlock)])).toEqual([[500n, 999n]])
    expect(r.hooked.minted).toEqual([new Map([['13', 820n]])])
    expect(r.hooked.mintScans).toEqual([null])
    expect(x.observation.historyPending).toBeUndefined()
  })

  test('the history before the activation reads one kept slice per review, gated by hash; a restart goes on from it', async () => {
    const chain = view()
    const s = chain.serve()
    stops.push(s.stop)
    const restored = (): HistoryCursor => ({ fromBlock: 1_000n, through: 1_700n, hash: chain.hashOf(1_700n), ids: new Set(['13']), events: [], backfill: null })
    const { e, hooked } = engine(s.url, { ids: [13n], lean: true, origin: 1_000n, historyCursor: restored(), mintedAt: { '13': '820' }, laneBlocks: 100n })
    const first = await e.review()
    if (first.kind !== 'decided') throw new Error(first.kind)
    // One slice [820, 919]: kept with its decrease at 850, the position still pending.
    expect(first.observation.historyPending).toEqual([13n])
    expect(hooked.preScans.map((x) => x && [x.from, x.through, x.events.map((ev) => ev.blockNumber)])).toEqual([[820n, 919n, [850n]]])
    expect(e.historyPendingWhy([13n])).toBe('pre-activation history')
    // Restarted with the slice kept: [920, 999] only, then the whole is kept and the principal is right.
    const again = view()
    const t = again.serve()
    stops.push(t.stop)
    const r = engine(t.url, { ids: [13n], lean: true, origin: 1_000n, historyCursor: restored(), mintedAt: { '13': '820' }, laneBlocks: 100n, preScan: hooked.preScans[0]! })
    const x = await r.e.review()
    if (x.kind !== 'decided') throw new Error(x.kind)
    expect(historyReads(again).filter((q) => BigInt(q.params[0].toBlock) < 1_000n).map((q) => [BigInt(q.params[0].fromBlock), BigInt(q.params[0].toBlock)])).toEqual([[920n, 999n]])
    expect(r.hooked.pre.map(([id, h]) => [id, h.from, h.through, h.events.map((ev) => ev.blockNumber)])).toEqual([['13', 820n, 999n, [850n]]])
    const p = x.observation.positions.find((q) => q.tokenId === 13n)!
    expect([p.principalOwed0, p.principalOwed1]).toEqual([40n, 1n])
    // A kept slice whose last block has another hash now is read again from the mint.
    const forked = view()
    forked.forked.add(919n)
    const u = forked.serve()
    stops.push(u.stop)
    const f = engine(u.url, { ids: [13n], lean: true, origin: 1_000n, historyCursor: { ...restored(), hash: forked.hashOf(1_700n) }, mintedAt: { '13': '820' }, laneBlocks: 100n, preScan: hooked.preScans[0]! })
    await f.e.review()
    expect(historyReads(forked).filter((q) => BigInt(q.params[0].toBlock) < 1_000n).map((q) => BigInt(q.params[0].fromBlock))).toEqual([820n])
  })

  // otto/mamoru#486 r6, P1-4: an op whose effects need a principal still being read never stops a review.
  test('a carried harvest whose principal waits for the history: the review goes on, the history is read, then it settles', async () => {
    const chain = view()
    const s = chain.serve()
    stops.push(s.stop)
    const restored = (): HistoryCursor => ({ fromBlock: 1_000n, through: 1_700n, hash: chain.hashOf(1_700n), ids: new Set(['13']), events: [], backfill: null })
    const { e } = engine(s.url, { ids: [13n], lean: true, origin: 1_000n, historyCursor: restored() })
    const internals = e as unknown as { watchReleased: () => Promise<void>; principalOwed: (id: bigint, at: { block: bigint; logIndex: number }, full?: boolean) => Promise<Map<bigint, [bigint, bigint]>> }
    // The carried harvest's watcher: it applies its accounting only with the principal owed before its Collect at 1,500.
    const settled: [bigint, bigint][] = []
    const thrown: unknown[] = []
    internals.watchReleased = async () => {
      try {
        settled.push((await internals.principalOwed(13n, { block: 1_500n, logIndex: 0 }, true)).get(13n) ?? [0n, 0n])
      } catch (x) {
        thrown.push(x)
        throw x
      }
    }
    const first = await e.review()
    // Not settled (its history is not read yet), and the review went on to observe and decide.
    expect(thrown[0]).toBeInstanceOf(HistoryPendingError)
    expect(first.kind).toBe('decided')
    expect(settled).toEqual([])
    const second = await e.review()
    expect(second.kind).toBe('decided')
    // Settled with the stranger's decrease before the activation counted.
    expect(settled).toEqual([[40n, 1n]])
  })
})

describe('the stored history before the activation (otto/mamoru#486 final pass)', () => {
  test('preHistorySeedOf reads back what onPreHistory stores; a damaged entry is dropped (read again)', async () => {
    const { preHistorySeedOf } = await import('../src/operator.ts')
    const ok = { from: '820', through: '999', events: [{ kind: 'decrease', tokenId: '13', amount0: '40', amount1: '1', logIndex: 0, blockNumber: '850', txHash: `0x${'01'.repeat(32)}` }] }
    const seed = preHistorySeedOf({ '13': ok, '14': { ...ok, events: [{ ...ok.events[0]!, tokenId: '14', blockNumber: '1200' }] } })!
    expect([...seed.keys()]).toEqual(['13'])
    expect(seed.get('13')).toEqual({ from: 820n, through: 999n, events: [{ kind: 'decrease', tokenId: 13n, amount0: 40n, amount1: 1n, logIndex: 0, blockNumber: 850n, txHash: `0x${'01'.repeat(32)}` }] })
    expect(preHistorySeedOf(undefined)).toBeUndefined()
  })
})
