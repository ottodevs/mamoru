import { describe, expect, test } from 'bun:test'
import { encodeAbiParameters, encodeEventTopics, pad, parseAbi, toHex, zeroAddress, type Address, type Hex, type Log } from 'viem'
import { address, baseRegistry } from '@mamoru/registry'
import { livePool } from '../src/chain.ts'
import type { StoredOp } from '../src/state.ts'
import type { Snapshot } from '../src/snapshot.ts'
import { principalWire } from '../src/principal.ts'
import { SCAN_WINDOW_BLOCKS, scanPriced, scanStart, scanStep, type PrincipalScan, type RawLog, type ScanDeps } from '../src/principal-scan.ts'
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

const asRaw = (e: Ev): RawLog => ({ address: e.address, topics: e.topics, data: e.data, blockNumber: toHex(e.block), transactionHash: e.tx, logIndex: toHex(e.idx) })
const asLog = (e: Ev): Log => ({ address: e.address, topics: e.topics as [Hex, ...Hex[]], data: e.data, logIndex: e.idx, blockNumber: BigInt(e.block), blockHash: '0x01', transactionHash: e.tx, transactionIndex: 0, removed: false }) as Log
const matches = (want: Hex | Hex[] | null | undefined, got: Hex | undefined) => want === null || want === undefined || (Array.isArray(want) ? want.some((w) => w.toLowerCase() === got?.toLowerCase()) : want.toLowerCase() === got?.toLowerCase())

function deps(head = 1_000, opts: { failLogs?: number } = {}) {
  const calls = { logs: 0, receipts: 0, blocks: 0 }
  let fail = opts.failLogs ?? 0
  const d: ScanDeps = {
    logs: async (f, from, to) => {
      calls.logs++
      if (fail-- > 0) throw new Error('rate')
      return chain.filter((e) => e.address.toLowerCase() === f.address.toLowerCase() && e.block >= Number(from) && e.block <= Number(to) && f.topics.every((w, i) => matches(w, e.topics[i]))).map(asRaw)
    },
    receipt: async (h) => (calls.receipts++, { logs: chain.filter((e) => e.tx === h).map(asLog), blockNumber: BigInt(chain.find((e) => e.tx === h)!.block) }),
    blockTime: async (b) => (calls.blocks++, 1_790_000_000n + b),
    finalized: async () => BigInt(head),
  }
  return { d, calls }
}
const fresh = (from = 50): PrincipalScan => ({ from: String(from), through: null, caught: false, tokens: {}, moves: [] })

describe('principal scan (otto/mamoru#519)', () => {
  test('reconstructs every move of the Safe\'s positions from history, mints flagged, another Safe\'s left out', async () => {
    const { d } = deps()
    const s = await scanStep(fresh(), SAFE, baseRegistry, d, { left: 10 })
    expect(s.caught).toBe(true)
    expect(s.through).toBe('1000')
    expect(scanPriced(s)).toBe(true)
    expect(s.moves.map((m) => `${m.block}:${m.tokenId}:${m.dir}${m.mint ? ':mint' : ''}:${m.amount0}/${m.amount1}`)).toEqual(['100:7:in:mint:1000/2000', '200:7:out:1100/1900', '200:8:in:mint:1050/1950', '300:8:out:1060/1940'])
    expect(s.moves.every((m) => m.pool === POOL_NAME && m.t === 1_790_000_000 + Number(m.block))).toBe(true)
  })

  test('resumable: a step that runs out of budget changes nothing; the next one goes on from the same cursor', async () => {
    const { d } = deps()
    const s0 = fresh()
    expect(await scanStep(s0, SAFE, baseRegistry, d, { left: 1 })).toBe(s0) // two mints' receipts needed
    const s1 = await scanStep(s0, SAFE, baseRegistry, d, { left: 10 })
    expect(s1.moves.length).toBe(4)
  })

  test('a read that fails throws and leaves the state; windows walk to the head; a second pass adds nothing (idempotent)', async () => {
    const { d } = deps(Number(SCAN_WINDOW_BLOCKS) + 500, { failLogs: 1 })
    const s0 = fresh()
    await expect(scanStep(s0, SAFE, baseRegistry, d, { left: 10 })).rejects.toThrow('rate')
    const w1 = await scanStep(s0, SAFE, baseRegistry, d, { left: 10 })
    expect(w1.caught).toBe(false)
    expect(w1.through).toBe(String(50 + Number(SCAN_WINDOW_BLOCKS) - 1))
    const w2 = await scanStep(w1, SAFE, baseRegistry, d, { left: 10 })
    expect(w2.caught).toBe(true)
    const again = await scanStep({ ...w2, through: null }, SAFE, baseRegistry, d, { left: 10 })
    expect(again.moves.length).toBe(4)
  })

  test('the start is the Safe\'s oldest known block (deposit, op or flow cover); unknown: no scan', () => {
    expect(scanStart({ deposits: [{ block: '120' }], ops: [{ facts: { block: '90' } }], flowCover: { fromBlock: '150' } })).toBe(90n)
    expect(scanStart({ ops: [] })).toBeNull()
  })

  test('merged with the receipt recording by id: one move each; complete only once the scan caught up', async () => {
    const { d } = deps()
    const s = await scanStep(fresh(), SAFE, baseRegistry, d, { left: 10 })
    // The re-range's op was stored and recorded from its receipt: the same moves, the same ids.
    const recorded = { opId: 'eng-3', kind: 'rerange', state: 'confirmed', updatedAt: 'x', txHash: tx(3), principal: { txHash: tx(3), at: '2026-10-22T00:00:00.000Z', block: '200', v: 1, moves: s.moves.filter((m) => m.block === '200').map(({ txHash: _t, block: _b, t: _x, ...m }) => m) } } as unknown as StoredOp
    const wire = principalWire([recorded], () => false, s)!
    expect(wire.moves.length).toBe(4)
    expect(wire.complete).toBe(true)
    expect(principalWire([recorded], () => false, { ...s, caught: false })!.complete).toBe(false)
    expect(principalWire([recorded], () => false, null)!.complete).toBe(false) // a chain with a scan, this Safe not started
  })

  test('in withReceipts: one Safe a tick, its state kept by the source, the wire complete once caught up', async () => {
    const { d } = deps()
    const states = new Map<string, PrincipalScan>()
    const source = {
      accounts: () => [{ accountKey: 'acct-1-full-key', safe: SAFE, ops: [] as StoredOp[] }],
      save: () => {},
      principalScan: { get: (k: string) => states.get(k), set: (k: string, s: PrincipalScan) => void states.set(k, s), start: () => 50n },
    }
    const snapshot = (): Snapshot => ({ chainId: 8453, block: 10n, readAt: '2026-10-22T08:00:00.000Z', pools: {}, safes: [], calls: 1 })
    const out = await withReceipts(snapshot(), source, d.receipt, d.blockTime, async () => 1_000n, new Map(), baseRegistry, { logs: d.logs, finalized: d.finalized })
    expect(states.get('acct-1-full-key')!.caught).toBe(true)
    expect(out.receipts[0]!.principal).toMatchObject({ complete: true })
    expect(out.receipts[0]!.principal!.moves.map((m) => m.id)).toEqual([`${tx(1)}:2`, `${tx(3)}:6`, `${tx(3)}:9`, `${tx(4)}:10`])
  })
})
