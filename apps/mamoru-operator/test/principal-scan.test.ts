import { describe, expect, test } from 'bun:test'
import { encodeAbiParameters, encodeEventTopics, pad, parseAbi, toHex, zeroAddress, type Address, type Hex, type Log } from 'viem'
import { address, baseRegistry } from '@mamoru/registry'
import { livePool } from '../src/chain.ts'
import type { StoredOp } from '../src/state.ts'
import type { Snapshot } from '../src/snapshot.ts'
import { PrincipalScanLoop, principalWire, SCAN_READS_PER_RUN, scanFrom, scanStart, scanStep, TOKEN_IDS_PER_READ, type PrincipalScan, type RawLog, type ScanDeps } from '../src/principal-scan.ts'
import { withReceipts } from '../src/yield-receipts.ts'

// otto/mamoru#519: the principal of positions whose op predates the recording, from the chain's own history. A fixture
// chain: position 7 minted at block 100 (before any op the operator stored), re-ranged at 200 (7 out, 8 minted from it),
// 8 exited at 300; another Safe's position 9 in the same blocks.

const SAFE = '0x1111111111111111111111111111111111111111' as Address
const OTHER = '0x2222222222222222222222222222222222222222' as Address
const NPM = address('NonfungiblePositionManager', baseRegistry)
const POOL_NAME = livePool(baseRegistry)
const POOL = address(POOL_NAME, baseRegistry)
const npmAbi = parseAbi([
  'event IncreaseLiquidity(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)',
  'event DecreaseLiquidity(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)',
  'event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)',
])
const poolAbi = parseAbi(['event Mint(address sender, address indexed owner, int24 indexed tickLower, int24 indexed tickUpper, uint128 amount, uint256 amount0, uint256 amount1)'])
const amounts = (a0: bigint, a1: bigint) => encodeAbiParameters([{ type: 'uint128' }, { type: 'uint256' }, { type: 'uint256' }], [1n, a0, a1])

type Ev = { block: number; tx: Hex; idx: number; address: Address; topics: Hex[]; data: Hex }
const chain: Ev[] = []
const tx = (n: number) => pad(toHex(n), { size: 32 })
function mint(block: number, t: Hex, id: bigint, to: Address, a0: bigint, a1: bigint) {
  chain.push({ block, tx: t, idx: chain.length, address: POOL, topics: encodeEventTopics({ abi: poolAbi, eventName: 'Mint', args: { owner: NPM, tickLower: -10, tickUpper: 10 } }) as Hex[], data: encodeAbiParameters([{ type: 'address' }, { type: 'uint128' }, { type: 'uint256' }, { type: 'uint256' }], [NPM, 1n, a0, a1]) })
  chain.push({ block, tx: t, idx: chain.length, address: NPM, topics: encodeEventTopics({ abi: npmAbi, eventName: 'Transfer', args: { from: zeroAddress, to, tokenId: id } }) as Hex[], data: '0x' })
  chain.push({ block, tx: t, idx: chain.length, address: NPM, topics: encodeEventTopics({ abi: npmAbi, eventName: 'IncreaseLiquidity', args: { tokenId: id } }) as Hex[], data: amounts(a0, a1) })
}
const decrease = (block: number, t: Hex, id: bigint, a0: bigint, a1: bigint) => chain.push({ block, tx: t, idx: chain.length, address: NPM, topics: encodeEventTopics({ abi: npmAbi, eventName: 'DecreaseLiquidity', args: { tokenId: id } }) as Hex[], data: amounts(a0, a1) })
mint(100, tx(1), 7n, SAFE, 1000n, 2000n)
mint(100, tx(2), 9n, OTHER, 5n, 5n)
decrease(200, tx(3), 7n, 1100n, 1900n)
mint(200, tx(3), 8n, SAFE, 1050n, 1950n)
decrease(300, tx(4), 8n, 1060n, 1940n)
// What makes a mint the Safe's own (security reviews of #538): the Safe executed the transaction (its ExecutionSuccess)
// and paid the minted pool exactly the IncreaseLiquidity amounts in the pool's two tokens.
const poolEntry = baseRegistry.entries.find((e) => e.name === POOL_NAME) as { token0: string; token1: string }
const TOKEN0 = address(poolEntry.token0 as never, baseRegistry)
const TOKEN1 = address(poolEntry.token1 as never, baseRegistry)
const erc20 = parseAbi(['event Transfer(address indexed from, address indexed to, uint256 value)'])
const safeAbi = parseAbi(['event ExecutionSuccess(bytes32 txHash, uint256 payment)'])
const erc20Transfer = (block: number, t: Hex, token: Address, from: Address, to: Address, value: bigint): Ev => ({ block, tx: t, idx: chain.length, address: token, topics: encodeEventTopics({ abi: erc20, eventName: 'Transfer', args: { from, to } }) as Hex[], data: encodeAbiParameters([{ type: 'uint256' }], [value]) })
const executed = (block: number, t: Hex): Ev => ({ block, tx: t, idx: chain.length, address: SAFE, topics: encodeEventTopics({ abi: safeAbi, eventName: 'ExecutionSuccess' }) as Hex[], data: encodeAbiParameters([{ type: 'bytes32' }, { type: 'uint256' }], [pad('0x01', { size: 32 }), 0n]) })
function ownPay(block: number, t: Hex, a0: bigint, a1: bigint) {
  chain.push(erc20Transfer(block, t, TOKEN0, SAFE, POOL, a0))
  chain.push(erc20Transfer(block, t, TOKEN1, SAFE, POOL, a1))
  chain.push(executed(block, t))
}
ownPay(100, tx(1), 1000n, 2000n)
ownPay(200, tx(3), 1050n, 1950n)
/** Position NFTs anyone minted to the Safe (it paid nothing), each with its liquidity: `n` of them at block 150. */
function airdrops(n: number): Ev[] {
  const out: Ev[] = []
  for (let i = 0; i < n; i++) {
    const t = pad(toHex(10_000 + i), { size: 32 })
    const id = BigInt(50_000 + i)
    out.push({ block: 150, tx: t, idx: 1000 + 2 * i, address: NPM, topics: encodeEventTopics({ abi: npmAbi, eventName: 'Transfer', args: { from: zeroAddress, to: SAFE, tokenId: id } }) as Hex[], data: '0x' })
    out.push({ block: 150, tx: t, idx: 1001 + 2 * i, address: NPM, topics: encodeEventTopics({ abi: npmAbi, eventName: 'IncreaseLiquidity', args: { tokenId: id } }) as Hex[], data: amounts(1n, 1n) })
  }
  return out
}

const asRaw = (e: Ev): RawLog => ({ address: e.address, topics: e.topics, data: e.data, blockNumber: toHex(e.block), transactionHash: e.tx, logIndex: toHex(e.idx) })
const asLog = (e: Ev): Log => ({ address: e.address, topics: e.topics as [Hex, ...Hex[]], data: e.data, logIndex: e.idx, blockNumber: BigInt(e.block), blockHash: '0x01', transactionHash: e.tx, transactionIndex: 0, removed: false }) as Log
const matches = (want: Hex | Hex[] | null | undefined, got: Hex | undefined) => want === null || want === undefined || (Array.isArray(want) ? want.some((w) => w.toLowerCase() === got?.toLowerCase()) : want.toLowerCase() === got?.toLowerCase())

function deps(head = 1_000, opts: { failLogs?: number; extra?: Ev[] } = {}) {
  const all = [...chain, ...(opts.extra ?? [])]
  const calls = { logs: 0, receipts: 0, blocks: 0, finalized: 0, idsPerRead: [] as number[] }
  let fail = opts.failLogs ?? 0
  const d: ScanDeps = {
    logs: async (f, from, to) => {
      calls.logs++
      if (Array.isArray(f.topics[1])) calls.idsPerRead.push(f.topics[1].length)
      if (fail-- > 0) throw new Error('rate')
      const addrs = (Array.isArray(f.address) ? f.address : [f.address]).map((a) => a.toLowerCase())
      return all.filter((e) => addrs.includes(e.address.toLowerCase()) && e.block >= Number(from) && e.block <= Number(to) && f.topics.every((w, i) => matches(w, e.topics[i]))).map(asRaw)
    },
    receipt: async (h) => (calls.receipts++, { logs: all.filter((e) => e.tx === h).map(asLog), blockNumber: BigInt(all.find((e) => e.tx === h)!.block) }),
    blockTime: async (b) => (calls.blocks++, 1_790_000_000n + b),
    finalized: async () => (calls.finalized++, BigInt(head)),
  }
  return { d, calls }
}
const fresh = (from = 50, proven = true): PrincipalScan => scanFrom(undefined, { block: BigInt(from), proven })
const summary = (s: PrincipalScan) => s.moves.map((m) => `${m.block}:${m.tokenId}:${m.dir}${m.mint ? ':mint' : ''}:${m.amount0}/${m.amount1}`)
const ALL = ['100:7:in:mint:1000/2000', '200:7:out:1100/1900', '200:8:in:mint:1050/1950', '300:8:out:1060/1940']

/** One transaction: a zero-value transferFrom(Safe, …, 0) anyone can make, and a mint to the Safe paid by someone else. */
function spoof(): Ev[] {
  const t = pad(toHex(20_000), { size: 32 })
  const id = 60_000n
  const out: Ev[] = [
    { ...erc20Transfer(160, t, TOKEN0, SAFE, OTHER, 0n), idx: 3000 },
    { block: 160, tx: t, idx: 3001, address: POOL, topics: encodeEventTopics({ abi: poolAbi, eventName: 'Mint', args: { owner: NPM, tickLower: -10, tickUpper: 10 } }) as Hex[], data: encodeAbiParameters([{ type: 'address' }, { type: 'uint128' }, { type: 'uint256' }, { type: 'uint256' }], [NPM, 1n, 5n, 5n]) },
    { ...erc20Transfer(160, t, TOKEN0, OTHER, POOL, 5n), idx: 3002 },
    { ...erc20Transfer(160, t, TOKEN1, OTHER, POOL, 5n), idx: 3003 },
    { block: 160, tx: t, idx: 3004, address: NPM, topics: encodeEventTopics({ abi: npmAbi, eventName: 'Transfer', args: { from: zeroAddress, to: SAFE, tokenId: id } }) as Hex[], data: '0x' },
    { block: 160, tx: t, idx: 3005, address: NPM, topics: encodeEventTopics({ abi: npmAbi, eventName: 'IncreaseLiquidity', args: { tokenId: id } }) as Hex[], data: amounts(5n, 5n) },
  ]
  return out
}

describe('principal scan (otto/mamoru#519)', () => {
  test('security review #538: a zero-value transferFrom from the Safe and a mint to it paid by someone else is not the Safe\'s', async () => {
    const { d, calls } = deps(1_000, { extra: spoof() })
    let s = fresh()
    for (let i = 0; i < 10 && !s.caught; i++) s = await scanStep(s, SAFE, baseRegistry, d, { left: SCAN_READS_PER_RUN })
    expect(Object.keys(s.tokens).sort()).toEqual(['7', '8'])
    expect(summary(s)).toEqual(ALL)
    expect(calls.receipts).toBe(2) // the zero-value transfer is no payment: its mint is not even read
    expect(principalWire(s, [])!.complete).toBe(true)
  })

  test('security review #538: a non-zero payment from the Safe in the same transaction, but not to the minted pool, or a mint the Safe did not send: not its own', async () => {
    const t = pad(toHex(21_000), { size: 32 })
    const sneaky: Ev[] = spoof().map((e) => ({ ...e, tx: t }))
    sneaky.push({ ...erc20Transfer(160, t, TOKEN0, SAFE, OTHER, 7n), idx: 3010 }) // the Safe paid someone, not the pool; no ExecutionSuccess
    const { d, calls } = deps(1_000, { extra: sneaky })
    let s = fresh()
    for (let i = 0; i < 10 && !s.caught; i++) s = await scanStep(s, SAFE, baseRegistry, d, { left: SCAN_READS_PER_RUN })
    expect(Object.keys(s.tokens).sort()).toEqual(['7', '8'])
    expect(s.rejected).toEqual(['60000'])
    expect(calls.receipts).toBe(3)
  })

  test('reconstructs every move of the Safe\'s positions from finalized history; another Safe\'s are left out', async () => {
    const { d } = deps()
    const s = await scanStep(fresh(), SAFE, baseRegistry, d, { left: 20 })
    expect(s.caught).toBe(true)
    expect(s.through).toBe('1000')
    expect(summary(s)).toEqual(ALL)
    expect(s.moves.every((m) => m.pool === POOL_NAME && m.t === 1_790_000_000 + Number(m.block))).toBe(true)
  })

  test('only finalized history: a move past the finalized head is not read until it is final', async () => {
    const { d } = deps(250)
    const s = await scanStep(fresh(), SAFE, baseRegistry, d, { left: 20 })
    expect(summary(s)).toEqual(ALL.slice(0, 3))
    expect(s.through).toBe('250')
  })

  test('review #538 P0: never livelocks: with a budget of 1 read a run, every read is kept and the window finishes', async () => {
    const { d, calls } = deps()
    let s = fresh()
    let runs = 0
    for (; runs < 40 && !s.caught; runs++) s = await scanStep(s, SAFE, baseRegistry, d, { left: 1 })
    expect(s.caught).toBe(true)
    expect(summary(s)).toEqual(ALL)
    expect(s.window).toBeUndefined()
    // Each read made once: head, mints, payments, one id chunk, two mint receipts, three block times.
    expect(calls.finalized + calls.logs + calls.receipts + calls.blocks).toBe(runs)
  })

  test('out of budget: the cursor stays and everything read so far is kept on the window', async () => {
    const { d } = deps()
    const s = await scanStep(fresh(), SAFE, baseRegistry, d, { left: 4 })
    expect(s.through).toBeNull()
    // Head, mints, payments, then the first mint's receipt: 7 is verified and kept; 8's receipt waits for the next run.
    expect(s.window).toMatchObject({ to: '1000', chunk: 0 })
    expect(s.window!.mints!.length).toBe(2)
    expect(Object.keys(s.tokens)).toEqual(['7'])
  })

  test('hold() is checked before every read: it stops the run, keeping what was read', async () => {
    const { d, calls } = deps()
    let reads = 0
    const s = await scanStep(fresh(), SAFE, baseRegistry, d, { left: 50, hold: () => reads++ >= 2 })
    expect(calls.finalized + calls.logs).toBe(2)
    expect(s.window!.mints).toBeDefined()
    expect(s.window!.paid).toBeUndefined()
  })

  test('security review #538: 500 airdropped position NFTs: bounded reads per run, never in the tokens, never hold complete back', async () => {
    const { d, calls } = deps(1_000, { extra: airdrops(500) })
    let s = fresh()
    const perRun: number[] = []
    for (let i = 0; i < 20 && !s.caught; i++) {
      const before = calls.finalized + calls.logs + calls.receipts + calls.blocks
      s = await scanStep(s, SAFE, baseRegistry, d, { left: SCAN_READS_PER_RUN })
      perRun.push(calls.finalized + calls.logs + calls.receipts + calls.blocks - before)
    }
    expect(Math.max(...perRun)).toBeLessThanOrEqual(SCAN_READS_PER_RUN)
    expect(Object.keys(s.tokens).sort()).toEqual(['7', '8'])
    expect(calls.receipts).toBe(2)
    expect(summary(s)).toEqual(ALL)
    expect(principalWire(s, [])!.complete).toBe(true)
  })

  test('review #538 P1: nothing finalized yet past the start: not caught, nothing marked', async () => {
    const { d } = deps(40)
    const s0 = fresh(50)
    const s = await scanStep(s0, SAFE, baseRegistry, d, { left: 20 })
    expect(s).toBe(s0)
    expect(s.caught).toBe(false)
  })

  test('review #538 P1: an earlier start found later restarts the scan from it; complete needs the proven start', async () => {
    const { d } = deps()
    const late = await scanStep(fresh(150, false), SAFE, baseRegistry, d, { left: 20 })
    expect(summary(late)).toEqual(ALL.slice(2)) // 7 was minted before the start: unknown, its re-range exit too
    expect(principalWire(late, [])!.complete).toBe(false) // start not proven
    const again = scanFrom(late, { block: 50n, proven: true })
    expect(again.through).toBeNull()
    const s = await scanStep(again, SAFE, baseRegistry, d, { left: 20 })
    expect(summary(s).sort()).toEqual([...ALL].sort())
    expect(principalWire(s, [])!.complete).toBe(true)
  })

  test('review #538 P1: token ids are read at most TOKEN_IDS_PER_READ per eth_getLogs', async () => {
    const { d, calls } = deps()
    const many = fresh()
    for (let i = 1000; i < 1000 + 2 * TOKEN_IDS_PER_READ + 5; i++) many.tokens[String(i)] = { pool: POOL_NAME, mintTx: '0x00' }
    let m = many
    for (let i = 0; i < 5 && !m.caught; i++) m = await scanStep(m, SAFE, baseRegistry, d, { left: 30 })
    expect(Math.max(...calls.idsPerRead)).toBeLessThanOrEqual(TOKEN_IDS_PER_READ)
    expect(calls.idsPerRead.length).toBe(3)
  })

  test('a read that fails throws and changes nothing; a second pass adds nothing (idempotent)', async () => {
    const { d } = deps(1_000, { failLogs: 1 })
    const s0 = fresh()
    await expect(scanStep(s0, SAFE, baseRegistry, d, { left: 20 })).rejects.toThrow('rate')
    const s = await scanStep(s0, SAFE, baseRegistry, d, { left: 20 })
    const again = await scanStep({ ...s, through: null }, SAFE, baseRegistry, d, { left: 20 })
    expect(again.moves.length).toBe(4)
  })

  test('the start: the oldest known block; proven only when it is the flow cover\'s verified start', () => {
    expect(scanStart({ deposits: [{ block: '120' }], ops: [{ facts: { block: '90' } }], flowCover: { fromBlock: '150', verified: true } })).toEqual({ block: 90n, proven: false })
    expect(scanStart({ deposits: [{ block: '120' }], ops: [], flowCover: { fromBlock: '80', verified: true } })).toEqual({ block: 80n, proven: true })
    expect(scanStart({ ops: [] })).toBeNull()
  })

  test('the wire: complete only once caught up past every op the operator holds', async () => {
    const { d } = deps()
    const s = await scanStep(fresh(), SAFE, baseRegistry, d, { left: 20 })
    expect(principalWire(s, [{ txHash: '0x1', facts: { block: '300' } }])!.complete).toBe(true)
    expect(principalWire(s, [{ txHash: '0x1', facts: { block: '1200' } }])!.complete).toBe(false) // landed past the scanned head
    expect(principalWire(s, [{ txHash: '0x1' }])!.complete).toBe(false) // block not known yet
    expect(principalWire(null, [{ txHash: '0x1' }])).toEqual({ moves: [], complete: false })
    expect(principalWire(null, [])).toBeUndefined()
  })
})

describe('the scan\'s own loop (review #538 P0)', () => {
  const account = (scan?: PrincipalScan) => ({ accountKey: 'k', safe: SAFE, start: { block: 50n, proven: true }, scan })

  test('held while the snapshot\'s RPC budget is over: no read at all', async () => {
    const { d, calls } = deps()
    let saved = 0
    const loop = new PrincipalScanLoop({ accounts: () => [account()], set: () => {}, save: () => void saved++ }, d, baseRegistry, () => true)
    expect(await loop.runOnce()).toBe(false)
    expect(calls).toMatchObject({ logs: 0, receipts: 0, blocks: 0, finalized: 0 })
    expect(saved).toBe(0)
  })

  test('steps a Safe not at the head with its own budget, keeps the state through the source, and saves', async () => {
    const { d } = deps()
    const kept = new Map<string, PrincipalScan>()
    const loop = new PrincipalScanLoop({ accounts: () => [account(kept.get('k'))], set: (k, s) => void kept.set(k, s), save: () => {} }, d, baseRegistry, () => false, { readsPerRun: 20 })
    expect(await loop.runOnce()).toBe(true)
    expect(kept.get('k')!.caught).toBe(true)
    expect(await loop.runOnce()).toBe(false) // at the head: not stepped again before SCAN_REFRESH_MS
  })

  test('the snapshot does no scan read: withReceipts only puts the kept scan on the wire', async () => {
    const { d } = deps()
    const s = await scanStep(fresh(), SAFE, baseRegistry, d, { left: 20 })
    let reads = 0
    const source = { accounts: () => [{ accountKey: 'acct-1-full-key', safe: SAFE, ops: [] as StoredOp[] }], save: () => {}, principalScan: () => s }
    const snapshot = (): Snapshot => ({ chainId: 8453, block: 10n, readAt: '2026-10-22T08:00:00.000Z', pools: {}, safes: [], calls: 1 })
    const out = await withReceipts(snapshot(), source, async () => (reads++, null), async () => (reads++, 0n), async () => (reads++, 1_000n))
    expect(reads).toBe(0)
    expect(out.receipts[0]!.principal).toMatchObject({ complete: true })
    expect(out.receipts[0]!.principal!.moves.map((m) => m.id)).toEqual([`${tx(1)}:2`, `${tx(3)}:6`, `${tx(3)}:9`, `${tx(4)}:10`])
  })
})
