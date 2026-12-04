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
// The events a real mint emits, in their order: the payment pulled in the pool's mint callback (ERC-20 Transfers to the
// pool), the pool's Mint, the position manager's ERC-721 Transfer from 0x0 and its IncreaseLiquidity. An own transaction
// ends with the Safe's ExecutionSuccess (security reviews of #538: the Safe executed it).
const poolEntry = baseRegistry.entries.find((e) => e.name === POOL_NAME) as { token0: string; token1: string }
const TOKEN0 = address(poolEntry.token0 as never, baseRegistry)
const TOKEN1 = address(poolEntry.token1 as never, baseRegistry)
const erc20 = parseAbi(['event Transfer(address indexed from, address indexed to, uint256 value)'])
const safeAbi = parseAbi(['event ExecutionSuccess(bytes32 txHash, uint256 payment)'])
const erc20Transfer = (block: number, t: Hex, token: Address, from: Address, to: Address, value: bigint): Ev => ({ block, tx: t, idx: chain.length, address: token, topics: encodeEventTopics({ abi: erc20, eventName: 'Transfer', args: { from, to } }) as Hex[], data: encodeAbiParameters([{ type: 'uint256' }], [value]) })
const executedBy = (who: Address) => (block: number, t: Hex): Ev => ({ block, tx: t, idx: chain.length, address: who, topics: encodeEventTopics({ abi: safeAbi, eventName: 'ExecutionSuccess' }) as Hex[], data: encodeAbiParameters([{ type: 'bytes32' }, { type: 'uint256' }], [pad('0x01', { size: 32 }), 0n]) })
const executed = executedBy(SAFE)
function mint(block: number, t: Hex, id: bigint, to: Address, a0: bigint, a1: bigint, payer: Address = to) {
  chain.push(erc20Transfer(block, t, TOKEN0, payer, POOL, a0))
  chain.push(erc20Transfer(block, t, TOKEN1, payer, POOL, a1))
  chain.push({ block, tx: t, idx: chain.length, address: POOL, topics: encodeEventTopics({ abi: poolAbi, eventName: 'Mint', args: { owner: NPM, tickLower: -10, tickUpper: 10 } }) as Hex[], data: encodeAbiParameters([{ type: 'address' }, { type: 'uint128' }, { type: 'uint256' }, { type: 'uint256' }], [NPM, 1n, a0, a1]) })
  chain.push({ block, tx: t, idx: chain.length, address: NPM, topics: encodeEventTopics({ abi: npmAbi, eventName: 'Transfer', args: { from: zeroAddress, to, tokenId: id } }) as Hex[], data: '0x' })
  chain.push({ block, tx: t, idx: chain.length, address: NPM, topics: encodeEventTopics({ abi: npmAbi, eventName: 'IncreaseLiquidity', args: { tokenId: id } }) as Hex[], data: amounts(a0, a1) })
}
const decrease = (block: number, t: Hex, id: bigint, a0: bigint, a1: bigint) => chain.push({ block, tx: t, idx: chain.length, address: NPM, topics: encodeEventTopics({ abi: npmAbi, eventName: 'DecreaseLiquidity', args: { tokenId: id } }) as Hex[], data: amounts(a0, a1) })
mint(100, tx(1), 7n, SAFE, 1000n, 2000n)
chain.push(executed(100, tx(1)))
mint(100, tx(2), 9n, OTHER, 5n, 5n)
chain.push(executedBy(OTHER)(100, tx(2)))
decrease(200, tx(3), 7n, 1100n, 1900n)
mint(200, tx(3), 8n, SAFE, 1050n, 1950n)
chain.push(executed(200, tx(3)))
decrease(300, tx(4), 8n, 1060n, 1940n)
chain.push(executed(300, tx(4)))
/** The ids of the Safe's four moves, as the chain fixture logs them. */
const MOVE_IDS = chain.filter((e) => e.address === NPM && (e.topics[0] === encodeEventTopics({ abi: npmAbi, eventName: 'IncreaseLiquidity' })[0] || e.topics[0] === encodeEventTopics({ abi: npmAbi, eventName: 'DecreaseLiquidity' })[0]) && e.tx !== tx(2)).map((e) => `${e.tx}:${e.idx}`)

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

/** Mamoru's relayer (it also sends the bundles), and an owner of the Safe who can call it directly. */
const RELAYER = '0x3333333333333333333333333333333333333333' as Address
const OWNER = '0x4444444444444444444444444444444444444444' as Address
/** Who sent each fixture transaction, and to what: the Safe's own ones went through the relayer to the Safe. */
const SENT: Record<string, { from: Address; to: Address }> = { [tx(1)]: { from: RELAYER, to: SAFE }, [tx(2)]: { from: OTHER, to: OTHER }, [tx(3)]: { from: RELAYER, to: SAFE }, [tx(4)]: { from: RELAYER, to: SAFE } }

function deps(head = 1_000, opts: { failLogs?: number; extra?: Ev[]; sent?: Record<string, { from: Address; to: Address }> } = {}) {
  const all = [...chain, ...(opts.extra ?? [])]
  const sent = { ...SENT, ...(opts.sent ?? {}) }
  const calls = { logs: 0, receipts: 0, blocks: 0, finalized: 0, txs: 0, owners: 0, idsPerRead: [] as number[] }
  let fail = opts.failLogs ?? 0
  const d: ScanDeps = {
    senders: [RELAYER],
    tx: async (h) => (calls.txs++, { ...(sent[h] ?? { from: OTHER, to: OTHER }), blockNumber: BigInt(all.find((e) => e.tx === h)?.block ?? 0) }),
    owners: async () => (calls.owners++, [OWNER]),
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

  test('security review #538: a relayed execution without an anchor (sent by someone else, not to the Safe by an owner): ignored, no receipt read', async () => {
    // One transaction: the Safe executes something (its ExecutionSuccess), then another account's execution mints to it.
    const t = pad(toHex(21_000), { size: 32 })
    const ev: Ev[] = []
    const at = (e: Ev, i: number): Ev => ({ ...e, idx: 4000 + i })
    ev.push(at(erc20Transfer(170, t, TOKEN0, SAFE, OTHER, 7n), 0))
    ev.push(at(executed(170, t), 1))
    ev.push(at(erc20Transfer(170, t, TOKEN0, OTHER, POOL, 5n), 2))
    ev.push(at(erc20Transfer(170, t, TOKEN1, OTHER, POOL, 5n), 3))
    ev.push(at({ block: 170, tx: t, idx: 0, address: POOL, topics: encodeEventTopics({ abi: poolAbi, eventName: 'Mint', args: { owner: NPM, tickLower: -10, tickUpper: 10 } }) as Hex[], data: encodeAbiParameters([{ type: 'address' }, { type: 'uint128' }, { type: 'uint256' }, { type: 'uint256' }], [NPM, 1n, 5n, 5n]) }, 4))
    ev.push(at({ block: 170, tx: t, idx: 0, address: NPM, topics: encodeEventTopics({ abi: npmAbi, eventName: 'Transfer', args: { from: zeroAddress, to: SAFE, tokenId: 61_000n } }) as Hex[], data: '0x' }, 5))
    ev.push(at({ block: 170, tx: t, idx: 0, address: NPM, topics: encodeEventTopics({ abi: npmAbi, eventName: 'IncreaseLiquidity', args: { tokenId: 61_000n } }) as Hex[], data: amounts(5n, 5n) }, 6))
    ev.push(at(executedBy(OTHER)(170, t), 7))
    const { d, calls } = deps(1_000, { extra: ev })
    let s = fresh()
    for (let i = 0; i < 10 && !s.caught; i++) s = await scanStep(s, SAFE, baseRegistry, d, { left: SCAN_READS_PER_RUN })
    expect(Object.keys(s.tokens).sort()).toEqual(['7', '8'])
    expect(calls.receipts).toBe(2) // only the anchored ones
    expect(calls.txs).toBe(3)
    expect(principalWire(s, [])!.complete).toBe(true)
  })

  test('review #538 r2 P1: a mint the Safe sent that does not check out (paid by someone else) keeps the account incomplete', async () => {
    const t = pad(toHex(22_000), { size: 32 })
    const ev: Ev[] = []
    const at = (e: Ev, i: number): Ev => ({ ...e, idx: 5000 + i })
    ev.push(at(erc20Transfer(180, t, TOKEN0, OTHER, POOL, 5n), 0))
    ev.push(at(erc20Transfer(180, t, TOKEN1, OTHER, POOL, 5n), 1))
    ev.push(at({ block: 180, tx: t, idx: 0, address: POOL, topics: encodeEventTopics({ abi: poolAbi, eventName: 'Mint', args: { owner: NPM, tickLower: -10, tickUpper: 10 } }) as Hex[], data: encodeAbiParameters([{ type: 'address' }, { type: 'uint128' }, { type: 'uint256' }, { type: 'uint256' }], [NPM, 1n, 5n, 5n]) }, 2))
    ev.push(at({ block: 180, tx: t, idx: 0, address: NPM, topics: encodeEventTopics({ abi: npmAbi, eventName: 'Transfer', args: { from: zeroAddress, to: SAFE, tokenId: 62_000n } }) as Hex[], data: '0x' }, 3))
    ev.push(at({ block: 180, tx: t, idx: 0, address: NPM, topics: encodeEventTopics({ abi: npmAbi, eventName: 'IncreaseLiquidity', args: { tokenId: 62_000n } }) as Hex[], data: amounts(5n, 5n) }, 4))
    ev.push(at(executed(180, t), 5))
    const { d } = deps(1_000, { extra: ev, sent: { [t]: { from: RELAYER, to: SAFE } } })
    let s = fresh()
    for (let i = 0; i < 10 && !s.caught; i++) s = await scanStep(s, SAFE, baseRegistry, d, { left: SCAN_READS_PER_RUN })
    expect(s.tokens['62000']).toEqual({ pool: '', mintTx: t })
    expect(principalWire(s, [])!.complete).toBe(false)
  })

  test('security review #538: one receipt per mint transaction, however many ids it minted', async () => {
    const t = pad(toHex(23_000), { size: 32 })
    const ev: Ev[] = []
    let i = 0
    const at = (e: Ev): Ev => ({ ...e, idx: 6000 + i++ })
    for (const id of [63_000n, 63_001n, 63_002n]) {
      ev.push(at(erc20Transfer(190, t, TOKEN0, SAFE, POOL, 3n)))
      ev.push(at(erc20Transfer(190, t, TOKEN1, SAFE, POOL, 4n)))
      ev.push(at({ block: 190, tx: t, idx: 0, address: POOL, topics: encodeEventTopics({ abi: poolAbi, eventName: 'Mint', args: { owner: NPM, tickLower: -10, tickUpper: 10 } }) as Hex[], data: encodeAbiParameters([{ type: 'address' }, { type: 'uint128' }, { type: 'uint256' }, { type: 'uint256' }], [NPM, 1n, 3n, 4n]) }))
      ev.push(at({ block: 190, tx: t, idx: 0, address: NPM, topics: encodeEventTopics({ abi: npmAbi, eventName: 'Transfer', args: { from: zeroAddress, to: SAFE, tokenId: id } }) as Hex[], data: '0x' }))
      ev.push(at({ block: 190, tx: t, idx: 0, address: NPM, topics: encodeEventTopics({ abi: npmAbi, eventName: 'IncreaseLiquidity', args: { tokenId: id } }) as Hex[], data: amounts(3n, 4n) }))
    }
    ev.push(at(executed(190, t)))
    const { d, calls } = deps(1_000, { extra: ev, sent: { [t]: { from: RELAYER, to: SAFE } } })
    let s = fresh()
    for (let k = 0; k < 10 && !s.caught; k++) s = await scanStep(s, SAFE, baseRegistry, d, { left: SCAN_READS_PER_RUN })
    expect(Object.keys(s.tokens).sort()).toEqual(['63000', '63001', '63002', '7', '8'])
    expect(Object.values(s.tokens).every((x) => x.pool === POOL_NAME)).toBe(true)
    expect(calls.receipts).toBe(3)
  })

  test('security review #538: a genuine operator-sent mint counts; one the Safe\'s owner sent to it directly counts; a stranger calling the Safe does not', async () => {
    const mk = (n: number, id: bigint) => {
      const t = pad(toHex(n), { size: 32 })
      const ev: Ev[] = []
      let i = 0
      const at = (e: Ev): Ev => ({ ...e, idx: n + i++ })
      ev.push(at(erc20Transfer(195, t, TOKEN0, SAFE, POOL, 3n)))
      ev.push(at(erc20Transfer(195, t, TOKEN1, SAFE, POOL, 4n)))
      ev.push(at({ block: 195, tx: t, idx: 0, address: POOL, topics: encodeEventTopics({ abi: poolAbi, eventName: 'Mint', args: { owner: NPM, tickLower: -10, tickUpper: 10 } }) as Hex[], data: encodeAbiParameters([{ type: 'address' }, { type: 'uint128' }, { type: 'uint256' }, { type: 'uint256' }], [NPM, 1n, 3n, 4n]) }))
      ev.push(at({ block: 195, tx: t, idx: 0, address: NPM, topics: encodeEventTopics({ abi: npmAbi, eventName: 'Transfer', args: { from: zeroAddress, to: SAFE, tokenId: id } }) as Hex[], data: '0x' }))
      ev.push(at({ block: 195, tx: t, idx: 0, address: NPM, topics: encodeEventTopics({ abi: npmAbi, eventName: 'IncreaseLiquidity', args: { tokenId: id } }) as Hex[], data: amounts(3n, 4n) }))
      ev.push(at(executed(195, t)))
      return { t, ev }
    }
    const byOwner = mk(70_000, 64_000n)
    const byStranger = mk(71_000, 64_001n)
    const { d } = deps(1_000, { extra: [...byOwner.ev, ...byStranger.ev], sent: { [byOwner.t]: { from: OWNER, to: SAFE }, [byStranger.t]: { from: OTHER, to: SAFE } } })
    let s = fresh()
    for (let k = 0; k < 10 && !s.caught; k++) s = await scanStep(s, SAFE, baseRegistry, d, { left: SCAN_READS_PER_RUN })
    expect(Object.keys(s.tokens).sort()).toEqual(['64000', '7', '8'])
    expect(principalWire(s, [])!.complete).toBe(true)
  })

  test('review #538 r2: a scan of an older version is dropped and done again', () => {
    const old = { ...fresh(), v: 1, tokens: { '99': { pool: POOL_NAME, mintTx: '0x' } }, moves: [{ tokenId: '99', pool: POOL_NAME, dir: 'in' as const, amount0: '1', amount1: '1', logIndex: 1, txHash: '0x', block: '1', t: 1 }], through: '900', caught: true }
    const again = scanFrom(old, { block: 50n, proven: true })
    expect(again).toMatchObject({ through: null, caught: false, tokens: {}, moves: [] })
    expect(principalWire(old, [])!.complete).toBe(false)
  })

  test('review #538 r2 P1: a caught-up scan that opens a window and runs out of budget is no longer caught up', async () => {
    const { d } = deps(1_000)
    const done = await scanStep(fresh(), SAFE, baseRegistry, d, { left: 50 })
    expect(done.caught).toBe(true)
    const { d: later } = deps(2_000)
    const open = await scanStep(done, SAFE, baseRegistry, later, { left: 2 })
    expect(open.window).toBeDefined()
    expect(open.caught).toBe(false)
    expect(principalWire(open, [])!.complete).toBe(false)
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
    // Each read made once: head, mints, the Safe's UserOperations and executions, two transactions and their receipts, one id chunk, three block times.
    expect(calls.finalized + calls.logs + calls.receipts + calls.blocks + calls.txs + calls.owners).toBe(runs)
  })

  test('out of budget: the cursor stays and everything read so far is kept on the window', async () => {
    const { d } = deps()
    const s = await scanStep(fresh(), SAFE, baseRegistry, d, { left: 4 })
    expect(s.through).toBeNull()
    // Head, mints, the Safe's UserOperations, its own executions: the receipts wait for the next run.
    expect(s.window).toMatchObject({ to: '1000', chunk: 0, checked: [] })
    expect(s.window!.mints!.length).toBe(2)
    expect(s.window!.executed!.length).toBe(3)
    expect(Object.keys(s.tokens)).toEqual([])
  })

  test('hold() is checked before every read: it stops the run, keeping what was read', async () => {
    const { d, calls } = deps()
    let reads = 0
    const s = await scanStep(fresh(), SAFE, baseRegistry, d, { left: 50, hold: () => reads++ >= 2 })
    expect(calls.finalized + calls.logs).toBe(2)
    expect(s.window!.mints).toBeDefined()
    expect(s.window!.executed).toBeUndefined()
  })

  test('security review #538: 500 airdropped position NFTs: bounded reads per run, never in the tokens, never hold complete back', async () => {
    const { d, calls } = deps(1_000, { extra: airdrops(500) })
    let s = fresh()
    const perRun: number[] = []
    for (let i = 0; i < 20 && !s.caught; i++) {
      const before = calls.finalized + calls.logs + calls.receipts + calls.blocks + calls.txs + calls.owners
      s = await scanStep(s, SAFE, baseRegistry, d, { left: SCAN_READS_PER_RUN })
      perRun.push(calls.finalized + calls.logs + calls.receipts + calls.blocks + calls.txs + calls.owners - before)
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
    expect(out.receipts[0]!.principal!.moves.map((m) => m.id)).toEqual(MOVE_IDS)
  })
})
