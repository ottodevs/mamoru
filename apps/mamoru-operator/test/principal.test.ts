import { describe, expect, test } from 'bun:test'
import { encodeAbiParameters, encodeEventTopics, parseAbi, zeroAddress, type Address, type Hex, type Log } from 'viem'
import { address, baseRegistry, entryPointV07Abi } from '@mamoru/registry'
import { livePool } from '../src/chain.ts'
import type { StoredOp } from '../src/state.ts'
import type { Snapshot } from '../src/snapshot.ts'
import { needsPrincipal, principalFromLogs, PRINCIPAL_VERSION, principalWire } from '../src/principal.ts'
import { FACTS_VERSION, withReceipts, type OpFacts } from '../src/yield-receipts.ts'

// otto/mamoru#519: the principal moves of an op, read from the receipt the operator already reads. Fixtures are the
// events a real mint, re-range and exit emit: the pool's Mint/Burn (owner = position manager) right before the manager's
// IncreaseLiquidity/DecreaseLiquidity, and the manager's ERC-721 Transfer from 0x0 on a mint.

const SAFE = '0x1111111111111111111111111111111111111111' as Address
const OTHER = '0x2222222222222222222222222222222222222222' as Address
const NPM = address('NonfungiblePositionManager', baseRegistry)
const EP = address('EntryPointV07', baseRegistry)
const POOL_NAME = livePool(baseRegistry)
const POOL = address(POOL_NAME, baseRegistry)

const npmAbi = parseAbi([
  'event IncreaseLiquidity(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)',
  'event DecreaseLiquidity(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)',
  'event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)',
])
const poolAbi = parseAbi([
  'event Mint(address sender, address indexed owner, int24 indexed tickLower, int24 indexed tickUpper, uint128 amount, uint256 amount0, uint256 amount1)',
  'event Burn(address indexed owner, int24 indexed tickLower, int24 indexed tickUpper, uint128 amount, uint256 amount0, uint256 amount1)',
])

let idx = 0
const log = (addr: Address, topics: Hex[], data: Hex): Log => ({ address: addr, topics: topics as [Hex, ...Hex[]], data, logIndex: idx++, blockNumber: 1n, blockHash: '0x01', transactionHash: '0x02', transactionIndex: 0, removed: false }) as Log
const u = (n: bigint) => encodeAbiParameters([{ type: 'uint128' }, { type: 'uint256' }, { type: 'uint256' }], [1n, n, n])
const poolMint = (a0: bigint, a1: bigint, owner: Address = NPM) => log(POOL, encodeEventTopics({ abi: poolAbi, eventName: 'Mint', args: { owner, tickLower: -10, tickUpper: 10 } }) as Hex[], encodeAbiParameters([{ type: 'address' }, { type: 'uint128' }, { type: 'uint256' }, { type: 'uint256' }], [NPM, 1n, a0, a1]))
const poolBurn = (a0: bigint, a1: bigint) => log(POOL, encodeEventTopics({ abi: poolAbi, eventName: 'Burn', args: { owner: NPM, tickLower: -10, tickUpper: 10 } }) as Hex[], encodeAbiParameters([{ type: 'uint128' }, { type: 'uint256' }, { type: 'uint256' }], [1n, a0, a1]))
const increase = (tokenId: bigint, a0: bigint, a1: bigint) => log(NPM, encodeEventTopics({ abi: npmAbi, eventName: 'IncreaseLiquidity', args: { tokenId } }) as Hex[], encodeAbiParameters([{ type: 'uint128' }, { type: 'uint256' }, { type: 'uint256' }], [1n, a0, a1]))
const decrease = (tokenId: bigint, a0: bigint, a1: bigint) => log(NPM, encodeEventTopics({ abi: npmAbi, eventName: 'DecreaseLiquidity', args: { tokenId } }) as Hex[], encodeAbiParameters([{ type: 'uint128' }, { type: 'uint256' }, { type: 'uint256' }], [1n, a0, a1]))
const minted = (tokenId: bigint, to: Address = SAFE) => log(NPM, encodeEventTopics({ abi: npmAbi, eventName: 'Transfer', args: { from: zeroAddress, to, tokenId } }) as Hex[], '0x')
const userOp = (sender: Address, hash: Hex) =>
  log(EP, encodeEventTopics({ abi: entryPointV07Abi, eventName: 'UserOperationEvent', args: { userOpHash: hash, sender, paymaster: zeroAddress } }) as Hex[], encodeAbiParameters([{ type: 'uint256' }, { type: 'bool' }, { type: 'uint256' }, { type: 'uint256' }], [0n, true, 1n, 1n]))
void u

/** A mint of `tokenId` with these amounts, as the receipt has it. */
const mintTx = (tokenId: bigint, a0: bigint, a1: bigint) => [poolMint(a0, a1), minted(tokenId), increase(tokenId, a0, a1)]
/** A re-range: A's principal out, then the new position minted from it. */
const rerangeTx = (from: bigint, out0: bigint, out1: bigint, to: bigint, in0: bigint, in1: bigint) => [poolBurn(out0, out1), decrease(from, out0, out1), ...mintTx(to, in0, in1)]

describe('principalFromLogs (otto/mamoru#519)', () => {
  test('a mint: one `in`, flagged mint, with the pool and the exact amounts', () => {
    expect(principalFromLogs(mintTx(7n, 500_000_000n, 250_000_000_000_000_000n), SAFE, baseRegistry)).toEqual([
      { tokenId: '7', pool: POOL_NAME, dir: 'in', amount0: '500000000', amount1: '250000000000000000', logIndex: expect.any(Number), mint: true },
    ])
  })

  test('a re-range: `out` of the old position, then `in` of the new one, in log order', () => {
    const moves = principalFromLogs(rerangeTx(7n, 600n, 200n, 8n, 400n, 300n), SAFE, baseRegistry)
    expect(moves.map((m) => [m.tokenId, m.dir, m.amount0, m.amount1, m.mint ?? false])).toEqual([
      ['7', 'out', '600', '200', false],
      ['8', 'in', '400', '300', true],
    ])
  })

  test('a top-up is an `in` without mint; a position minted to someone else is not flagged; an unknown pool is left out', () => {
    expect(principalFromLogs([poolMint(1n, 2n), increase(7n, 1n, 2n)], SAFE, baseRegistry)[0]).not.toHaveProperty('mint')
    expect(principalFromLogs([poolMint(1n, 2n), minted(9n, OTHER), increase(9n, 1n, 2n)], SAFE, baseRegistry)[0]).not.toHaveProperty('mint')
    expect(principalFromLogs([increase(7n, 1n, 2n)], SAFE, baseRegistry)).toEqual([])
  })
})

describe('recording in withReceipts (otto/mamoru#519)', () => {
  const T = 1_792_655_000n
  const snapshot = (): Snapshot => ({ chainId: 8453, block: 10n, readAt: '2026-10-22T08:00:00.000Z', pools: {}, safes: [], calls: 1 })
  const op = (opId: string, txHash: Hex, facts?: OpFacts): StoredOp => ({ opId, kind: 'reduce', state: 'confirmed', updatedAt: '2026-10-22T00:00:00Z', txHash, ...(facts ? { facts } : {}) }) as StoredOp
  const source = (ops: StoredOp[]) => ({ accounts: () => [{ accountKey: 'acct-1-full-key', safe: SAFE, ops }], save: () => {} })

  test('new ops: the principal comes with the facts, from the same receipt; the wire carries it, complete', async () => {
    const ops = [op('own-1', '0x01'), op('own-2', '0x02')]
    const logs: Record<string, Log[]> = { '0x01': mintTx(7n, 1000n, 2000n), '0x02': rerangeTx(7n, 1100n, 1900n, 8n, 1050n, 1950n) }
    let reads = 0
    const out = await withReceipts(snapshot(), source(ops), async (h) => (reads++, { logs: logs[h]!, blockNumber: h === '0x01' ? 5n : 6n }), async () => T, async () => 100n)
    expect(reads).toBe(2)
    expect(ops.every((o) => !needsPrincipal(o))).toBe(true)
    const wire = out.receipts[0]!.principal!
    expect(wire.complete).toBe(true)
    expect(wire.moves.map((m) => `${m.tokenId}:${m.dir}${m.mint ? ':mint' : ''}`)).toEqual(['7:in:mint', '7:out', '8:in:mint'])
    expect(wire.moves[0]!.id).toBe(`0x01:${wire.moves[0]!.logIndex}`)
  })

  test('ops read before it: read once more for the principal alone, facts untouched; a failure never touches the op', async () => {
    const facts: OpFacts = { txHash: '0x01', at: '2026-10-22T00:00:00.000Z', gasWei: '5', fees: [], v: FACTS_VERSION, block: '5' }
    const ops = [op('eng-1', '0x01', { ...facts }), op('eng-2', '0x02', { ...facts, txHash: '0x02' })]
    const out = await withReceipts(snapshot(), source(ops), async (h) => {
      if (h === '0x02') throw new Error('rpc down')
      return { logs: mintTx(7n, 1n, 2n), blockNumber: 5n }
    }, async () => T, async () => 100n)
    expect(ops[0]!.facts).toEqual(facts)
    expect(ops[0]!.principal).toMatchObject({ txHash: '0x01', v: PRINCIPAL_VERSION, moves: [{ tokenId: '7', dir: 'in', mint: true }] })
    expect(ops[1]!.principal).toBeUndefined()
    expect(ops[1]!.facts).toEqual({ ...facts, txHash: '0x02' })
    // eng-2 still waits for its principal: the wire says so (not complete).
    expect(out.receipts[0]!.principal!.complete).toBe(false)
  })

  test('an engine op counts only its own userOp\'s moves', async () => {
    const h = `0x${'ab'.repeat(32)}` as Hex
    const other = `0x${'cd'.repeat(32)}` as Hex
    const o = { ...op('eng-1', '0x01'), userOpHash: h } as StoredOp
    // Another Safe's userOp first in the bundle (its mint), then ours.
    const logs = [...mintTx(5n, 9n, 9n), userOp(OTHER, other), ...mintTx(7n, 1n, 2n), userOp(SAFE, h)]
    await withReceipts(snapshot(), source([o]), async () => ({ logs, blockNumber: 5n }), async () => T, async () => 100n)
    expect(o.principal!.moves.map((m) => m.tokenId)).toEqual(['7'])
  })
})

describe('principalWire', () => {
  test('nothing moved: no wire; moves of two copies of one transaction count once', () => {
    expect(principalWire([], () => false)).toBeUndefined()
    const p = { txHash: '0x01', at: '2026-10-22T00:00:00.000Z', block: '5', v: PRINCIPAL_VERSION, moves: [{ tokenId: '7', pool: POOL_NAME, dir: 'in' as const, amount0: '1', amount1: '2', logIndex: 3, mint: true as const }] }
    const a = { opId: 'eng-1', kind: 'enter', state: 'confirmed', updatedAt: 'x', txHash: '0x01', principal: p } as unknown as StoredOp
    const b = { ...a, opId: 'eng-1b' } as StoredOp
    expect(principalWire([a, b], () => false)!.moves.length).toBe(1)
  })
})
