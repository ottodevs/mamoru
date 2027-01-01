import { describe, expect, test } from 'bun:test'
import { encodeAbiParameters, encodeEventTopics, parseAbi, type Address, type Hex, type Log } from 'viem'
import { address, baseRegistry, entryPointV07Abi, monadRegistry } from '@mamoru/registry'
import { livePool } from '../src/chain.ts'
import type { StoredOp } from '../src/state.ts'
import type { Snapshot } from '../src/snapshot.ts'
import { yieldFee } from '../src/yield-fee.ts'
import { dayReceipts, factsFromLogs, factsOfReceipt, FACTS_PER_TICK, FACTS_VERSION, incomeEvents, keepPrices, needsFacts, priceFees, PROPOSAL_STALE_MS, swapQuoteOf, vaultWire, withReceipts, type OpFacts } from '../src/yield-receipts.ts'

const SAFE = '0x1111111111111111111111111111111111111111' as Address
const OTHER = '0x2222222222222222222222222222222222222222' as Address
const NPM = address('NonfungiblePositionManager', baseRegistry)
const EP = address('EntryPointV07', baseRegistry)
const LIVE_POOL = livePool(baseRegistry)
const POOL = address(LIVE_POOL, baseRegistry)

const poolAbi = parseAbi(['event Collect(address indexed owner, address recipient, int24 indexed tickLower, int24 indexed tickUpper, uint128 amount0, uint128 amount1)'])
const npmAbi = parseAbi([
  'event Collect(uint256 indexed tokenId, address recipient, uint256 amount0, uint256 amount1)',
  'event DecreaseLiquidity(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)',
])

let idx = 0
const log = (addr: Address, topics: Hex[], data: Hex): Log => ({ address: addr, topics: topics as [Hex, ...Hex[]], data, logIndex: idx++, blockNumber: 1n, blockHash: '0x01', transactionHash: '0x02', transactionIndex: 0, removed: false }) as Log

const userOp = (sender: Address, gas: bigint, hash: Hex = `0x${'ab'.repeat(32)}`, paymaster: Address = '0x0000000000000000000000000000000000000000') =>
  log(EP, encodeEventTopics({ abi: entryPointV07Abi, eventName: 'UserOperationEvent', args: { userOpHash: hash, sender, paymaster } }) as Hex[], encodeAbiParameters([{ type: 'uint256' }, { type: 'bool' }, { type: 'uint256' }, { type: 'uint256' }], [0n, true, gas, 100_000n]))
const poolCollect = (a0: bigint, a1: bigint) =>
  log(POOL, encodeEventTopics({ abi: poolAbi, eventName: 'Collect', args: { owner: NPM, tickLower: -10, tickUpper: 10 } }) as Hex[], encodeAbiParameters([{ type: 'address' }, { type: 'uint128' }, { type: 'uint128' }], [NPM, a0, a1]))
const npmCollect = (tokenId: bigint, recipient: Address, a0: bigint, a1: bigint) =>
  log(NPM, encodeEventTopics({ abi: npmAbi, eventName: 'Collect', args: { tokenId } }) as Hex[], encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }, { type: 'uint256' }], [recipient, a0, a1]))
const decrease = (tokenId: bigint, a0: bigint, a1: bigint) =>
  log(NPM, encodeEventTopics({ abi: npmAbi, eventName: 'DecreaseLiquidity', args: { tokenId } }) as Hex[], encodeAbiParameters([{ type: 'uint128' }, { type: 'uint256' }, { type: 'uint256' }], [1n, a0, a1]))

const T = 1_792_655_000n // 2026-10-22T07:43:20Z, inside the snapshot's RECEIPT_DAYS window
const op = (opId: string, facts?: OpFacts, txHash: Hex | null = '0xaa'): StoredOp => ({ opId, kind: 'reduce', state: 'confirmed', updatedAt: '2026-10-22T00:00:00Z', ...(txHash ? { txHash } : {}), ...(facts ? { facts } : {}) }) as StoredOp

describe('factsFromLogs: who paid the gas (otto/mamoru#380)', () => {
  test('a userOp paid by a paymaster is not a cost of the Safe; one with none is', () => {
    const PM = '0x00000000000000000000000000000000000000cc' as Address
    expect(factsFromLogs([userOp(SAFE, 7_000n)], SAFE, T).gasWei).toBe('7000')
    expect(factsFromLogs([userOp(SAFE, 7_000n, undefined, PM)], SAFE, T).gasWei).toBe('0')
    const h = `0x${'cd'.repeat(32)}` as Hex
    expect(factsFromLogs([userOp(SAFE, 7_000n, h, PM)], SAFE, T, h).gasWei).toBe('0')
  })
})

describe('factsFromLogs (otto/mamoru#129)', () => {
  test('gas is this Safe\'s actualGasCost only; a harvest-only collect is all fees', () => {
    const f = factsFromLogs([userOp(SAFE, 7_000n), userOp(OTHER, 9_000n), poolCollect(5n, 6n), npmCollect(42n, SAFE, 5n, 6n)], SAFE, T)
    expect(f.gasWei).toBe('7000')
    expect(f.at).toBe(new Date(Number(T) * 1000).toISOString())
    expect(f.fees).toEqual([{ tokenId: '42', pool: LIVE_POOL, fee0: '5', fee1: '6', logIndex: expect.any(Number) }])
    expect(f.v).toBe(FACTS_VERSION)
  })

  test('a collect after a decrease in the same tx counts only what it paid above the freed principal', () => {
    const f = factsFromLogs([userOp(SAFE, 1n), decrease(7n, 100n, 200n), poolCollect(103n, 199n), npmCollect(7n, SAFE, 103n, 199n)], SAFE, T)
    expect(f.fees).toEqual([{ tokenId: '7', pool: LIVE_POOL, fee0: '3', fee1: '0', logIndex: expect.any(Number) }])
  })

  test('with a userOpHash, only that userOp\'s gas and the logs it emitted count (a bundle of two ops of the same Safe)', () => {
    const h1 = `0x${'01'.repeat(32)}` as Hex
    const h2 = `0x${'02'.repeat(32)}` as Hex
    const logs = [poolCollect(5n, 0n), npmCollect(1n, SAFE, 5n, 0n), userOp(SAFE, 100n, h1), poolCollect(7n, 0n), npmCollect(2n, SAFE, 7n, 0n), userOp(SAFE, 200n, h2)]
    expect(factsFromLogs(logs, SAFE, T, h1)).toMatchObject({ gasWei: '100', fees: [{ tokenId: '1', fee0: '5' }] })
    expect(factsFromLogs(logs, SAFE, T, h2)).toMatchObject({ gasWei: '200', fees: [{ tokenId: '2', fee0: '7' }] })
    expect(factsFromLogs(logs, SAFE, T, `0x${'03'.repeat(32)}`)).toMatchObject({ gasWei: '0', fees: [] })
    expect(factsFromLogs(logs, SAFE, T).gasWei).toBe('300')
  })

  test('a full unwind with no fees and a collect to another recipient record no fee', () => {
    const f = factsFromLogs([userOp(SAFE, 1n), decrease(7n, 100n, 200n), poolCollect(100n, 200n), npmCollect(7n, SAFE, 100n, 200n), poolCollect(1n, 1n), npmCollect(8n, OTHER, 1n, 1n)], SAFE, T)
    expect(f.fees).toEqual([])
  })
})

describe('factsFromLogs records what the pool paid (otto/mamoru#569)', () => {
  // 5a7e0026's harvest at Base block 67,315,592 (spec 015 fork evidence): the manager asked 941,659 / 1,990, the pool paid 941,657 / 1,990.
  test("a fee is the pool's Collect, not the manager's", () => {
    const f = factsFromLogs([userOp(SAFE, 1n), poolCollect(941_657n, 1_990n), npmCollect(6_767_647n, SAFE, 941_659n, 1_990n)], SAFE, T)
    expect(f.fees).toEqual([{ tokenId: '6767647', pool: LIVE_POOL, fee0: '941657', fee1: '1990', logIndex: expect.any(Number) }])
  })

  test('after a decrease, principal follows the manager and the shortfall comes out of the fee', () => {
    const f = factsFromLogs([userOp(SAFE, 1n), decrease(7n, 100n, 200n), poolCollect(101n, 200n), npmCollect(7n, SAFE, 103n, 200n)], SAFE, T)
    expect(f.fees).toEqual([{ tokenId: '7', pool: LIVE_POOL, fee0: '1', fee1: '0', logIndex: expect.any(Number) }])
  })

  test('review of #574: a collect to another recipient still repays the principal the manager freed', () => {
    // Decrease frees 100; a capped collect of it goes elsewhere; a later collect of 50 fees reaches the Safe.
    const f = factsFromLogs([userOp(SAFE, 1n), decrease(7n, 100n, 0n), poolCollect(100n, 0n), npmCollect(7n, OTHER, 100n, 0n), poolCollect(50n, 0n), npmCollect(7n, SAFE, 50n, 0n)], SAFE, T)
    expect(f.fees).toEqual([{ tokenId: '7', pool: LIVE_POOL, fee0: '50', fee1: '0', logIndex: expect.any(Number) }])
  })

  test('a pool Collect already consumed by an earlier manager Collect never pays a later one', () => {
    const f = factsFromLogs([userOp(SAFE, 1n), poolCollect(5n, 0n), npmCollect(1n, SAFE, 5n, 0n), npmCollect(2n, SAFE, 9n, 0n)], SAFE, T)
    expect(f.fees.map((x) => x.tokenId)).toEqual(['1'])
  })
})

describe('dayReceipts gas in USDC (otto/mamoru#380)', () => {
  const at = '2026-11-15T10:00:00.000Z'
  const one = (id: string, tx: string, gasWei: string, gasUsdc?: string): StoredOp => ({ opId: id, kind: 'enter', state: 'confirmed', updatedAt: at, txHash: tx as `0x${string}`, userOpHash: `0x${id}` as `0x${string}`, facts: { txHash: tx, at, gasWei, ...(gasUsdc === undefined ? {} : { gasUsdc }), fees: [], v: FACTS_VERSION } }) as StoredOp
  test('the day sums the priced gas of each op; one unpriced op leaves the day unpriced, never 0', () => {
    expect(dayReceipts([one('eng-a', '0xa1', '100', '300'), one('eng-b', '0xb1', '50', '150')])[0]).toMatchObject({ gasWei: '150', gasUsdc: '450' })
    // a priced copy of the same transaction wins over an unpriced one that came first
    expect(dayReceipts([one('eng-a', '0xa1', '100'), { ...one('eng-a', '0xa1', '100', '300'), opId: 'eng-a' }])[0]).toMatchObject({ gasUsdc: '300' })
    // the same userOp read per userOp (priced) and as a whole transaction (unpriced), equal wei: the priced one stays
    expect(dayReceipts([one('eng-a', '0xa1', '100', '300'), one('own-a', '0xa1', '100')])[0]).toMatchObject({ gasWei: '100', gasUsdc: '300' })
    expect(dayReceipts([one('own-a', '0xa1', '100'), one('eng-a', '0xa1', '100', '300')])[0]).toMatchObject({ gasWei: '100', gasUsdc: '300' })
    const mixed = dayReceipts([one('eng-a', '0xa1', '100', '300'), one('eng-b', '0xb1', '50')])[0]!
    expect(mixed.gasWei).toBe('150')
    expect(mixed.gasUsdc).toBeUndefined()
  })
})

describe('priceFees and dayReceipts', () => {
  const pools = { [LIVE_POOL]: { sqrtPriceX96: 2n ** 96n, tick: 0, feeGrowthGlobal0X128: 0n, feeGrowthGlobal1X128: 0n } } as unknown as Snapshot['pools']

  test('prices gas once from the WETH/USDC pool (#219)', () => {
    const weth = { 'pool:WETH/USDC/3000': { sqrtPriceX96: 2n ** 96n, tick: 0, feeGrowthGlobal0X128: 0n, feeGrowthGlobal1X128: 0n } } as unknown as Snapshot['pools']
    const facts: OpFacts = { at: '2026-10-26T21:01:00.000Z', gasWei: '1000', fees: [] }
    expect(priceFees(facts, {} as Snapshot['pools'])).toBe(false)
    expect(priceFees(facts, weth)).toBe(true)
    expect(facts.gasUsdc).toBe('1000')
    expect(priceFees(facts, weth)).toBe(false)
  })

  test('prices once and never again; an unpriceable pool leaves the day without collectedUsdc', () => {
    const facts: OpFacts = { at: '2026-10-21T10:00:00.000Z', gasWei: '5', fees: [{ tokenId: '1', pool: LIVE_POOL, fee0: '10', fee1: '0' }] }
    expect(priceFees(facts, pools)).toBe(true)
    const priced = facts.fees[0]!.usdc
    expect(priced).toBeDefined()
    expect(priceFees(facts, {} as Snapshot['pools'])).toBe(false)
    expect(facts.fees[0]!.usdc).toBe(priced)

    const unpriced: OpFacts = { at: '2026-10-22T01:00:00.000Z', gasWei: '2', fees: [{ tokenId: '2', pool: 'pool:none', fee0: '1', fee1: '1' }] }
    const days = dayReceipts([op('eng-a', facts, '0xa1'), op('eng-b', { at: '2026-10-21T23:59:59.000Z', gasWei: '3', fees: [] }, '0xa2'), op('eng-c', unpriced, '0xa3'), op('eng-d')])
    expect(days.map((d) => d.day)).toEqual(['2026-10-21', '2026-10-22'])
    expect(days[0]).toEqual({ day: '2026-10-21', gasWei: '8', collectedUsdc: priced!, positions: [{ tokenId: '1', collected0: '10', collected1: '0', collectedUsdc: priced! }] })
    expect(days[1]!.collectedUsdc).toBeUndefined()
    expect(days[1]!.positions[0]!.collectedUsdc).toBeUndefined()
  })

  test('otto/mamoru#423: ops that read the same transaction count its fees and its gas once', () => {
    const facts = (gasWei: string): OpFacts => ({ txHash: '0xAA', at: '2026-11-15T21:07:00.000Z', gasWei, v: FACTS_VERSION, fees: [{ tokenId: '7', pool: LIVE_POOL, fee0: '2727077', fee1: '190', usdc: '5670000', logIndex: 121 }] })
    const retries = Array.from({ length: 130 }, (_, i) => op(`eng-${i}`, facts('40')))
    // An op stored without its userOp hash reads the whole transaction's gas: the most read counts, once.
    retries.push(op('own-x', { ...facts('55'), txHash: '0xaa' }))
    const [day] = dayReceipts(retries)
    expect(day).toEqual({ day: '2026-11-15', gasWei: '55', collectedUsdc: '5670000', positions: [{ tokenId: '7', collected0: '2727077', collected1: '190', collectedUsdc: '5670000' }] })
    // Another transaction the same day still adds up.
    const other = op('eng-y', { ...facts('10'), txHash: '0xbb' })
    expect(dayReceipts([...retries, other])[0]!.collectedUsdc).toBe('11340000')
    expect(dayReceipts([...retries, other])[0]!.gasWei).toBe('65')
  })

  test('otto/mamoru#423 review: copies across layouts, prices and userOps', () => {
    const at = '2026-11-15T21:07:00.000Z'
    const piece = (logIndex?: number, usdc?: string) => ({ tokenId: '7', pool: LIVE_POOL, fee0: '10', fee1: '0', ...(logIndex !== undefined ? { logIndex } : {}), ...(usdc !== undefined ? { usdc } : {}) })
    // Two collects of one position in an older-layout read stay two.
    expect(dayReceipts([op('eng-a', { at, gasWei: '0', fees: [piece(undefined, '1'), piece(undefined, '1')] }, '0xc1')])[0]!.collectedUsdc).toBe('2')
    // Copies of both layouts (the receipt is being read again): the current collect once, unpriced until it is.
    const legacy = op('eng-l', { txHash: '0xc2', at, gasWei: '0', fees: [piece(undefined, '1')] }, '0xc2')
    const current = op('eng-c', { txHash: '0xc2', at, gasWei: '0', v: FACTS_VERSION, fees: [piece(121, '1')] }, '0xc2')
    expect(dayReceipts([legacy, current])[0]).toEqual({ day: '2026-11-15', gasWei: '0', gasUsdc: '0', positions: [{ tokenId: '7', collected0: '10', collected1: '0' }] })
    expect(dayReceipts([current])[0]!.collectedUsdc).toBe('1')
    // An unpriced copy does not hide a priced one.
    const unpriced = op('eng-u', { txHash: '0xc3', at, gasWei: '0', v: FACTS_VERSION, fees: [piece(5)] }, '0xc3')
    const priced = op('eng-p', { txHash: '0xc3', at, gasWei: '0', v: FACTS_VERSION, fees: [piece(5, '4')] }, '0xc3')
    expect(dayReceipts([unpriced, priced])[0]!.collectedUsdc).toBe('4')
    // Facts without a txHash fall back to the op's.
    expect(dayReceipts([op('eng-x', { at, gasWei: '0', fees: [piece(undefined, '3')] }, '0xc4'), op('eng-y', { at, gasWei: '0', fees: [piece(undefined, '3')] }, '0xc4')])[0]!.collectedUsdc).toBe('3')
    // Two userOps in one transaction each pay their gas; a whole-transaction read is not added on top.
    const u = (id: string, hash: Hex, gasWei: string) => ({ ...op(id, { txHash: '0xc5', at, gasWei, v: FACTS_VERSION, fees: [] }, '0xc5'), userOpHash: hash }) as StoredOp
    expect(dayReceipts([u('eng-1', '0x01', '40'), u('eng-2', '0x02', '55'), u('eng-3', '0x01', '40')])[0]!.gasWei).toBe('95')
    expect(dayReceipts([u('eng-1', '0x01', '40'), u('eng-2', '0x02', '55'), op('own-w', { txHash: '0xc5', at, gasWei: '95', fees: [] }, '0xc5')])[0]!.gasWei).toBe('95')
    // Older-layout reads of two userOps of one transaction keep their own collects; next to a current read, the day waits for the re-read.
    const l = (id: string, hash: Hex, v?: number) => ({ ...op(id, { txHash: '0xc6', at, gasWei: '0', ...(v ? { v, fees: [piece(4, '1')] } : { fees: [piece(undefined, '1')] }) }, '0xc6'), userOpHash: hash }) as StoredOp
    expect(dayReceipts([l('eng-1', '0x01'), l('eng-2', '0x02')])[0]!.collectedUsdc).toBe('2')
    expect(dayReceipts([l('eng-1', '0x01'), l('eng-2', '0x02'), l('eng-3', '0x03', FACTS_VERSION)])[0]!.collectedUsdc).toBeUndefined()
    // A price an older layout put whole on a position's first collect is never mixed with another copy's split: copies
    // that disagree leave the day pending.
    const migrated = op('own-m', { txHash: '0xc8', at, gasWei: '0', v: FACTS_VERSION, fees: [{ ...piece(1, '8') }, { ...piece(2, '0'), fee0: '6' }] }, '0xc8')
    const split1 = { ...op('eng-s1', { txHash: '0xc8', at, gasWei: '0', v: FACTS_VERSION, fees: [piece(1, '5')] }, '0xc8'), userOpHash: '0x01' } as StoredOp
    const split2 = { ...op('eng-s2', { txHash: '0xc8', at, gasWei: '0', v: FACTS_VERSION, fees: [{ ...piece(2, '3'), fee0: '6' }] }, '0xc8'), userOpHash: '0x02' } as StoredOp
    expect(dayReceipts([split1, split2, migrated])[0]!.collectedUsdc).toBeUndefined()
    expect(dayReceipts([migrated, split1, split2])[0]!.collectedUsdc).toBeUndefined()
    expect(yieldFee([split1, split2, migrated].map((o) => ({ ...o, facts: { ...o.facts!, feeable: true } }) as StoredOp)).collectedUsdc).toBe(0n)
    // Retries priced at different snapshots: the first copy's price.
    const r1 = op('eng-r1', { txHash: '0xcd', at, gasWei: '0', v: FACTS_VERSION, fees: [piece(5, '567')] }, '0xcd')
    const r2 = op('eng-r2', { txHash: '0xcd', at, gasWei: '0', v: FACTS_VERSION, fees: [piece(5, '570')] }, '0xcd')
    expect(dayReceipts([r1, r2])[0]!.collectedUsdc).toBe('567')
    // Copies that agree are merged by collect, partial overlaps included.
    const o12 = op('own-o', { txHash: '0xcb', at, gasWei: '0', v: FACTS_VERSION, fees: [piece(1, '1'), piece(2, '2')] }, '0xcb')
    const o23 = { ...op('eng-o', { txHash: '0xcb', at, gasWei: '0', v: FACTS_VERSION, fees: [piece(2, '2'), piece(3, '3')] }, '0xcb'), userOpHash: '0x09' } as StoredOp
    expect(dayReceipts([o12, o23])[0]!.collectedUsdc).toBe('6')
    // A current read with no collect next to a priced older one: the day waits for the re-read instead of writing 0.
    const empty = op('eng-e', { txHash: '0xcc', at, gasWei: '0', v: FACTS_VERSION, fees: [] }, '0xcc')
    const old1 = op('eng-f', { txHash: '0xcc', at, gasWei: '0', fees: [piece(undefined, '4')] }, '0xcc')
    expect(dayReceipts([empty, old1])[0]!.collectedUsdc).toBeUndefined()
    // A per-userOp read priced more than the migrated whole one still takes the whole one's allocation for that position.
    const m4 = op('own-m4', { txHash: '0xc9', at, gasWei: '0', v: FACTS_VERSION, fees: [piece(1, '8'), { ...piece(2, '0'), fee0: '6' }, { ...piece(3), fee0: '7' }, { ...piece(4), fee0: '8' }] }, '0xc9')
    const s3 = { ...op('eng-s3', { txHash: '0xc9', at, gasWei: '0', v: FACTS_VERSION, fees: [{ ...piece(2, '3'), fee0: '6' }, { ...piece(3, '1'), fee0: '7' }, { ...piece(4, '1'), fee0: '8' }] }, '0xc9'), userOpHash: '0x02' } as StoredOp
    expect(dayReceipts([s3, m4])[0]!.collectedUsdc).toBeUndefined()
    expect(dayReceipts([s3, m4])[0]!.positions).toEqual([{ tokenId: '7', collected0: '31', collected1: '0' }])
    // Independent positions each take their own priced copy.
    const pa = op('own-pa', { txHash: '0xca', at, gasWei: '0', v: FACTS_VERSION, fees: [piece(1, '1'), { ...piece(2, '1'), tokenId: '8' }, { ...piece(3), tokenId: '9' }] }, '0xca')
    const pb = op('own-pb', { txHash: '0xca', at, gasWei: '0', v: FACTS_VERSION, fees: [piece(1), { ...piece(2), tokenId: '8' }, { ...piece(3, '5'), tokenId: '9' }] }, '0xca')
    expect(dayReceipts([pa, pb])[0]!.collectedUsdc).toBe('7')
    // incomeEvents keeps the priced copy of a collect.
    const ev = (id: string, usdc?: string) => op(id, { txHash: '0xc7', at, gasWei: '0', v: FACTS_VERSION, fees: [piece(9, usdc)] }, '0xc7')
    expect(incomeEvents([ev('eng-1'), ev('eng-2', '6')])[0]!.usdc).toBe('6')
  })
})

describe('needsFacts', () => {
  test('any engine op with a transaction, whatever its stored state (finality is checked on the receipt)', () => {
    expect(needsFacts(op('eng-1'))).toBe(true)
    expect(needsFacts({ ...op('eng-1'), state: 'submitted' } as StoredOp)).toBe(true)
    expect(needsFacts({ ...op('eng-1'), state: 'failed', code: 'EXEC_INNER_REVERT' } as StoredOp)).toBe(true)
    expect(needsFacts(op('own-1'))).toBe(true)
    expect(needsFacts(op('eng-1', undefined, null))).toBe(false)
  })

  test('facts of another transaction are read again', () => {
    expect(needsFacts(op('eng-1', { txHash: '0xAA', at: '2026-10-22T00:00:00.000Z', gasWei: '1', fees: [], v: FACTS_VERSION }, '0xaa'))).toBe(false)
    expect(needsFacts(op('eng-1', { txHash: '0xbb', at: '2026-10-22T00:00:00.000Z', gasWei: '1', fees: [] }, '0xaa'))).toBe(true)
  })
})

describe('withReceipts', () => {
  const snapshot = (): Snapshot => ({ chainId: 8453, block: 10n, readAt: '2026-10-22T08:00:00.000Z', pools: {}, safes: [], calls: 1 })
  const SAFE_BLOCK = async () => 100n
  const one = (ops: StoredOp[], save = () => {}) => ({ accounts: () => [{ accountKey: 'acct-1-full-key', safe: SAFE, ops }], save })

  test('reads each receipt once, keeps facts on the row, saves, and retries a missing one later', async () => {
    const ops = [op('eng-1', undefined, '0x01'), op('eng-2', undefined, '0x02'), op('own-1', undefined, null), op('eng-3', undefined, null)]
    let saves = 0
    const reads: Hex[] = []
    const readReceipt = async (h: Hex) => {
      reads.push(h)
      return h === '0x02' ? null : { transactionHash: h, logs: [userOp(SAFE, 4n)], blockNumber: 9n }
    }
    const tried = new Map<string, number>()
    const out = await withReceipts(snapshot(), one(ops, () => void saves++), readReceipt, async () => T, SAFE_BLOCK, tried)
    expect(reads).toEqual(['0x01', '0x02'])
    expect(saves).toBe(1)
    // otto/mamoru#518: the receipt's block is kept on the facts, so vault flows can be ordered by block.
    expect(ops[0]!.facts).toMatchObject({ txHash: '0x01', gasWei: '4', block: '9' })
    expect(ops[1]!.facts).toBeUndefined()
    // eng-2 still waits for its receipt: the vault wire says the explained shares are unknown, not zero.
    expect(out.receipts).toEqual([{ safe: SAFE, days: [{ day: '2026-10-22', gasWei: '4', collectedUsdc: '0', positions: [] }], vault: { flows: [], explained: null } }])

    await withReceipts(snapshot(), one(ops), readReceipt, async () => T, SAFE_BLOCK, tried)
    expect(reads).toEqual(['0x01', '0x02', '0x02'])
  })

  test('a receipt above the safe block is not frozen: read again once it is safe; a submitted op of a stopped engine counts', async () => {
    const pending = { ...op('eng-1', undefined, '0x01'), state: 'submitted' } as StoredOp
    let safe = 5n
    const read = async (h: Hex) => ({ transactionHash: h, logs: [userOp(SAFE, 6n)], blockNumber: 9n })
    const tried = new Map<string, number>()
    await withReceipts(snapshot(), one([pending]), read, async () => T, async () => safe, tried)
    expect(pending.facts).toBeUndefined()
    // It is there, only early: no miss of it is counted.
    expect(pending.factsMisses).toBeUndefined()
    safe = 9n
    const out = await withReceipts(snapshot(), one([pending]), read, async () => T, async () => safe, tried)
    expect(pending.facts?.gasWei).toBe('6')
    expect(out.receipts[0]!.days[0]!.gasWei).toBe('6')
  })

  test('the safe block not readable: nothing is read or frozen this tick', async () => {
    const o = op('eng-1', undefined, '0x01')
    let reads = 0
    await withReceipts(snapshot(), one([o]), async (h) => (reads++, { transactionHash: h, logs: [], blockNumber: 1n }), async () => T, async () => {
      throw new Error('rpc down')
    })
    expect(reads).toBe(0)
    expect(o.facts).toBeUndefined()
  })

  test('the whole history is published, however old the day', async () => {
    const old: OpFacts = { txHash: '0xaa', at: '2025-01-01T00:00:00.000Z', gasWei: '1', fees: [] }
    const out = await withReceipts(snapshot(), one([op('eng-1', old)]), async () => null, async () => T, SAFE_BLOCK)
    expect(out.receipts[0]!.days.map((d) => d.day)).toEqual(['2025-01-01'])
  })

  test('an account the snapshot did not read (stopped) still gets its ops read and published', async () => {
    const ops = [op('eng-1', undefined, '0x01')]
    const out = await withReceipts(snapshot(), one(ops), async (h) => ({ transactionHash: h, logs: [userOp(SAFE, 3n)], blockNumber: 1n }), async () => T, SAFE_BLOCK)
    expect(out.safes).toEqual([])
    expect(out.receipts[0]!.days[0]!.gasWei).toBe('3')
  })

  test('receipts that keep failing go to the back: newer ops get read within the next ticks', async () => {
    const stuck = Array.from({ length: FACTS_PER_TICK }, (_, i) => op(`eng-old-${i}`, undefined, `0x${(i + 1).toString(16).padStart(2, '0')}` as Hex))
    const fresh = op('eng-new', undefined, '0xff')
    const ops = [...stuck, fresh]
    const tried = new Map<string, number>()
    const read = async (h: Hex) => {
      if (h !== '0xff') throw new Error('rpc down')
      return { transactionHash: h as Hex, logs: [userOp(SAFE, 1n)], blockNumber: 1n }
    }
    let n = 0
    const counting = async (h: Hex) => (n++, read(h))
    await withReceipts(snapshot(), one(ops), counting, async () => T, SAFE_BLOCK, tried)
    expect(n).toBe(FACTS_PER_TICK)
    expect(fresh.facts).toBeUndefined()
    await withReceipts(snapshot(), one(ops), counting, async () => T, SAFE_BLOCK, tried)
    expect(fresh.facts).toBeDefined()
  })

  test('otto/mamoru#626: a receipt that is not of this op is a miss, never an op that brought nothing', async () => {
    const uo = `0x${'0a'.repeat(32)}` as Hex
    const other = `0x${'0b'.repeat(32)}` as Hex
    const read = async (receipt: { transactionHash?: Hex; logs: Log[] }, row = { ...op('eng-1', undefined, '0x01'), userOpHash: uo } as StoredOp) => {
      let saves = 0
      await withReceipts(snapshot(), one([row], () => void saves++), async (h) => ({ transactionHash: h, blockNumber: 9n, ...receipt }), async () => T, SAFE_BLOCK)
      return { facts: row.facts, misses: row.factsMisses?.count, saves }
    }
    const missed = { facts: undefined, misses: 1, saves: 1 }
    expect(await read({ logs: [] })).toEqual(missed)
    expect(await read({ logs: [userOp(SAFE, 3n, other)] })).toEqual(missed)
    expect(await read({ logs: [userOp(OTHER, 3n, uo)] })).toEqual(missed)
    expect(await read({ transactionHash: '0x02', logs: [userOp(SAFE, 3n, uo)] })).toEqual(missed)
    expect(await read({ logs: [userOp(SAFE, 3n, uo)] })).toMatchObject({ facts: { txHash: '0x01', gasWei: '3', block: '9' }, misses: undefined })
    // An owner's transaction has no userOp of its own.
    expect((await read({ logs: [] }, op('own-1', undefined, '0x01'))).facts).toBeDefined()
  })

  test('otto/mamoru#626: a row that moves on to another transaction, or another userOp, while its block is read gets no facts of the first', async () => {
    const [uo, next] = [`0x${'0a'.repeat(32)}` as Hex, `0x${'0b'.repeat(32)}` as Hex]
    for (const move of [{ txHash: '0x02' }, { userOpHash: next }] as Partial<StoredOp>[]) {
      const row = { ...op('eng-1', undefined, '0x01'), userOpHash: uo } as StoredOp
      const receipt = async (h: Hex) => ({ transactionHash: h, blockNumber: 9n, logs: [userOp(SAFE, h === '0x01' ? 3n : 4n, h === '0x01' ? uo : row.userOpHash)] })
      await withReceipts(snapshot(), one([row]), receipt, async () => (Object.assign(row, move), T), SAFE_BLOCK)
      expect(row.facts).toBeUndefined()
      expect(row.factsMisses).toBeUndefined()
    }
    // The transaction of the facts is the one of the receipt they were read from.
    const row = { ...op('eng-1', undefined, '0x01'), userOpHash: uo } as StoredOp
    expect(factsOfReceipt(row, { transactionHash: '0x07', blockNumber: 9n, logs: [userOp(SAFE, 3n, uo)] }, SAFE, T, baseRegistry)).toMatchObject({ txHash: '0x07', block: '9' })
  })

  test('otto/mamoru#626: a confirmed row with no block gets the one of its receipt; no other row does', async () => {
    const rows = [{ block: undefined }, { block: 7 }, { block: undefined, state: 'submitted' }].map((x, i) => ({ ...op(`eng-${i}`, undefined, `0x0${i + 1}`), ...x }) as StoredOp)
    await withReceipts(snapshot(), one(rows), async (h) => ({ transactionHash: h, logs: [userOp(SAFE, 1n)], blockNumber: 9n }), async () => T, SAFE_BLOCK)
    expect(rows.map((o) => o.block)).toEqual([9, 7, undefined])
  })
})

describe('Monad (otto/mamoru#358): the chain registry decides the position manager, the pool name and the gas price', () => {
  const MNPM = address('NonfungiblePositionManager', monadRegistry)
  const MPOOL_NAME = 'pool:WMON/USDC/3000'
  const MPOOL = address(MPOOL_NAME, monadRegistry)
  const mPoolCollect = (a0: bigint, a1: bigint) =>
    log(MPOOL, encodeEventTopics({ abi: poolAbi, eventName: 'Collect', args: { owner: MNPM, tickLower: -10, tickUpper: 10 } }) as Hex[], encodeAbiParameters([{ type: 'address' }, { type: 'uint128' }, { type: 'uint128' }], [MNPM, a0, a1]))
  const mNpmCollect = (tokenId: bigint, a0: bigint, a1: bigint) =>
    log(MNPM, encodeEventTopics({ abi: npmAbi, eventName: 'Collect', args: { tokenId } }) as Hex[], encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }, { type: 'uint256' }], [SAFE, a0, a1]))

  test("a Monad harvest's Collect counts with the Monad registry, and is missed with Base's", () => {
    const logs = [userOp(SAFE, 7_000n), mPoolCollect(5n, 6n), mNpmCollect(49417n, 5n, 6n)]
    expect(factsFromLogs(logs, SAFE, T).fees).toEqual([])
    expect(factsFromLogs(logs, SAFE, T, undefined, monadRegistry)).toMatchObject({ gasWei: '7000', fees: [{ tokenId: '49417', pool: MPOOL_NAME, fee0: '5', fee1: '6' }] })
  })

  test('gas in MON is priced by WMON/USDC, the fees by their own Monad pool', () => {
    const pools = { [MPOOL_NAME]: { sqrtPriceX96: 2n ** 96n, tick: 0, feeGrowthGlobal0X128: 0n, feeGrowthGlobal1X128: 0n } } as unknown as Snapshot['pools']
    const facts: OpFacts = { at: '2026-11-04T21:00:38.000Z', gasWei: '1000', fees: [{ tokenId: '49417', pool: MPOOL_NAME, fee0: '5', fee1: '6' }] }
    expect(priceFees(facts, pools, monadRegistry)).toBe(true)
    expect(facts.gasUsdc).toBeDefined()
    expect(facts.fees[0]!.usdc).toBeDefined()
    // With Base's registry nothing on Monad is priced (no WETH/USDC in the Monad snapshot, no such pool on Base).
    const base: OpFacts = { at: '2026-11-04T21:00:38.000Z', gasWei: '1000', fees: [{ tokenId: '49417', pool: MPOOL_NAME, fee0: '5', fee1: '6' }] }
    expect(priceFees(base, pools)).toBe(false)
  })
})

describe('feeable (otto/mamoru#371): facts taken while the account is in the yield fee scope', () => {
  test('marked only when the source says the account is in scope at the time of the read', async () => {
    const mk = (scoped: boolean) => ({ opId: 'eng-1', kind: 'reduce', state: 'confirmed', updatedAt: '2026-11-05T10:00:00Z', txHash: '0xaa', ...(scoped ? { feeScoped: true } : {}) }) as unknown as StoredOp
    const run = async (inScope: boolean | undefined, scoped = true) => {
      const o = mk(scoped)
      const source = { accounts: () => [{ accountKey: 'k', safe: SAFE, ops: [o] }], save: () => {}, ...(inScope === undefined ? {} : { feeScope: () => inScope }) }
      await withReceipts({ pools: {} } as unknown as Snapshot, source, async (h) => ({ transactionHash: h, logs: [userOp(SAFE, 1n)], blockNumber: 1n }), async () => T, async () => 10n)
      return o.facts
    }
    expect((await run(true))?.feeable).toBe(true)
    expect((await run(false))?.feeable).toBeUndefined()
    expect((await run(undefined))?.feeable).toBeUndefined()
    // Out of scope when the op was recorded, in scope by the time its facts are read: never charged.
    expect((await run(true, false))?.feeable).toBeUndefined()
  })
})

describe('spec 012 HRV-R5: income events and vault flows (HT6)', () => {
  const VAULT = address('vault:gtUSDCp', baseRegistry)
  const vaultAbi = parseAbi([
    'event Deposit(address indexed sender, address indexed owner, uint256 assets, uint256 shares)',
    'event Withdraw(address indexed sender, address indexed receiver, address indexed owner, uint256 assets, uint256 shares)',
  ])
  const deposit = (owner: Address, assets: bigint, shares: bigint) =>
    log(VAULT, encodeEventTopics({ abi: vaultAbi, eventName: 'Deposit', args: { sender: owner, owner } }) as Hex[], encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }], [assets, shares]))
  const withdraw = (owner: Address, assets: bigint, shares: bigint) =>
    log(VAULT, encodeEventTopics({ abi: vaultAbi, eventName: 'Withdraw', args: { sender: owner, receiver: owner, owner } }) as Hex[], encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }], [assets, shares]))

  test('the Safe\'s own ERC-4626 Deposit and Withdraw are kept with their log index; another owner\'s are not', () => {
    const f = factsFromLogs([userOp(SAFE, 1n), deposit(SAFE, 1_000_000n, 900_000n), deposit(OTHER, 5n, 5n), withdraw(SAFE, 500_000n, 440_000n)], SAFE, T)
    expect(f.vaultFlows).toEqual([
      { vault: 'vault:gtUSDCp', kind: 'deposit', assets: '1000000', shares: '900000', logIndex: expect.any(Number) },
      { vault: 'vault:gtUSDCp', kind: 'withdraw', assets: '500000', shares: '440000', logIndex: expect.any(Number) },
    ])
  })

  test('a V4 redeem (owner V4, receiver the Safe) is the Safe\'s withdrawal; a third party\'s redeem to the Safe is not', () => {
    const V4 = address('MamoruActionPolicyV4', baseRegistry)
    const viaV4 = log(VAULT, encodeEventTopics({ abi: vaultAbi, eventName: 'Withdraw', args: { sender: V4, receiver: SAFE, owner: V4 } }) as Hex[], encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }], [101n, 100n]))
    const other = log(VAULT, encodeEventTopics({ abi: vaultAbi, eventName: 'Withdraw', args: { sender: OTHER, receiver: SAFE, owner: OTHER } }) as Hex[], encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }], [5n, 5n]))
    const f = factsFromLogs([userOp(SAFE, 1n), viaV4, other], SAFE, T)
    expect(f.vaultFlows).toEqual([{ vault: 'vault:gtUSDCp', kind: 'withdraw', assets: '101', shares: '100', logIndex: expect.any(Number) }])
  })

  test('facts of an older layout are read again; the frozen prices and fee scope survive the re-read', () => {
    const old: OpFacts = { txHash: '0xaa', at: '2026-10-22T00:00:00.000Z', gasWei: '7', gasUsdc: '3', fees: [{ tokenId: '42', pool: LIVE_POOL, fee0: '5', fee1: '6', usdc: '11' }], feeable: true }
    expect(needsFacts(op('eng-1', old, '0xaa'))).toBe(true)
    const next = keepPrices({ txHash: '0xaa', at: old.at, gasWei: '7', fees: [{ tokenId: '42', pool: LIVE_POOL, fee0: '5', fee1: '6', logIndex: 3 }], v: FACTS_VERSION }, old)
    expect(next.gasUsdc).toBe('3')
    expect(next.fees[0]).toEqual({ tokenId: '42', pool: LIVE_POOL, fee0: '5', fee1: '6', logIndex: 3, usdc: '11' })
  })

  test('each collect is its own fee and event; the freed principal is taken in log order', () => {
    // A decrease freed 5 of token0; the first collect pays 5 (all principal), the second pays 6 (all fees).
    const f = factsFromLogs([userOp(SAFE, 1n), decrease(42n, 5n, 0n), poolCollect(5n, 0n), npmCollect(42n, SAFE, 5n, 0n), poolCollect(6n, 0n), npmCollect(42n, SAFE, 6n, 0n)], SAFE, T)
    expect(f.fees).toHaveLength(1)
    expect(f.fees[0]).toMatchObject({ tokenId: '42', fee0: '6', fee1: '0', logIndex: idx - 1 })
    const g = factsFromLogs([userOp(SAFE, 1n), poolCollect(5n, 0n), npmCollect(43n, SAFE, 5n, 0n), poolCollect(6n, 0n), npmCollect(43n, SAFE, 6n, 0n)], SAFE, T)
    expect(g.fees.map((x) => [x.fee0, x.logIndex])).toEqual([['5', idx - 3], ['6', idx - 1]])
    expect(dayReceipts([op('eng-1', { ...g, txHash: '0xaa' })])[0]!.positions).toEqual([{ tokenId: '43', collected0: '11', collected1: '0' }])
  })

  test('a collect before a decrease is all fee; principal counts only from the decrease that frees it', () => {
    const f = factsFromLogs([userOp(SAFE, 1n), poolCollect(5n, 0n), npmCollect(44n, SAFE, 5n, 0n), decrease(44n, 5n, 0n), poolCollect(5n, 0n), npmCollect(44n, SAFE, 5n, 0n)], SAFE, T)
    expect(f.fees).toEqual([{ tokenId: '44', pool: LIVE_POOL, fee0: '5', fee1: '0', logIndex: idx - 4 }])
  })

  test('a legacy fee split by the re-read keeps its frozen value whole on the first piece, 0 on the rest', () => {
    const old: OpFacts = { txHash: '0xaa', at: '2026-10-22T00:00:00.000Z', gasWei: '1', fees: [{ tokenId: '43', pool: LIVE_POOL, fee0: '11', fee1: '0', usdc: '11' }] }
    const next = keepPrices({ txHash: '0xaa', at: old.at, gasWei: '1', fees: [{ tokenId: '43', pool: LIVE_POOL, fee0: '5', fee1: '0', logIndex: 2 }, { tokenId: '43', pool: LIVE_POOL, fee0: '6', fee1: '0', logIndex: 4 }], v: FACTS_VERSION }, old)
    expect(next.fees.map((x) => x.usdc)).toEqual(['11', '0'])
  })

  test('an account with no receipt day yet but receipts pending still reports its vault state as unknown', async () => {
    const out = await withReceipts({ chainId: 8453, block: 10n, readAt: '2026-10-22T08:00:00.000Z', pools: {}, safes: [], calls: 1 }, { accounts: () => [{ accountKey: 'acct-2', safe: SAFE, ops: [op('eng-1', undefined, '0x01')] }], save: () => {} }, async () => null, async () => T, async () => 100n)
    expect(out.receipts).toEqual([{ safe: SAFE, days: [], vault: { flows: [], explained: null } }])
  })

  test('one income event per collect, id txHash:logIndex, source from the op step; old-layout facts give none', () => {
    const harvest = { ...op('eng-1', { txHash: '0xAA', at: '2026-10-22T00:00:00.000Z', gasWei: '1', fees: [{ tokenId: '1', pool: LIVE_POOL, fee0: '1', fee1: '0', logIndex: 4, usdc: '10' }, { tokenId: '2', pool: LIVE_POOL, fee0: '1', fee1: '0', logIndex: 9 }], v: FACTS_VERSION }), step: 'harvest' } as StoredOp
    const rerange = { ...op('eng-2', { txHash: '0xbb', at: '2026-10-22T01:00:00.000Z', gasWei: '1', fees: [{ tokenId: '3', pool: LIVE_POOL, fee0: '1', fee1: '0', logIndex: 2, usdc: '5' }], v: FACTS_VERSION }, '0xbb'), step: 'rerange' } as StoredOp
    const legacy = op('eng-3', { txHash: '0xcc', at: '2026-10-22T02:00:00.000Z', gasWei: '1', fees: [{ tokenId: '4', pool: LIVE_POOL, fee0: '1', fee1: '0', usdc: '7' }] }, '0xcc')
    const t0 = Date.parse('2026-10-22T00:00:00.000Z') / 1000
    expect(incomeEvents([rerange, harvest, legacy])).toEqual([
      { id: '0xaa:4', t: t0, source: 'harvest', usdc: '10' },
      { id: '0xaa:9', t: t0, source: 'harvest' },
      { id: '0xbb:2', t: t0 + 3600, source: 're-range', usdc: '5' },
    ])
  })

  test('explained shares are deposits minus withdraws per vault, and null while an op still waits for its receipt', () => {
    const d = op('eng-1', { txHash: '0xaa', at: '2026-10-22T00:00:00.000Z', gasWei: '1', fees: [], v: FACTS_VERSION, vaultFlows: [{ vault: 'vault:gtUSDCp', kind: 'deposit', assets: '100', shares: '90', logIndex: 1 }] })
    const w = op('own-2', { txHash: '0xbb', at: '2026-10-23T00:00:00.000Z', gasWei: '1', fees: [], v: FACTS_VERSION, vaultFlows: [{ vault: 'vault:gtUSDCp', kind: 'withdraw', assets: '60', shares: '50', logIndex: 1 }] }, '0xbb')
    expect(vaultWire([w, d])).toMatchObject({ explained: { 'vault:gtUSDCp': '40' }, flows: [{ kind: 'deposit', id: '0xaa:1' }, { kind: 'withdraw', id: '0xbb:1' }] })
    // otto/mamoru#518: each flow carries its receipt's block.
    const db = op('eng-6', { txHash: '0xdd', at: '2026-10-22T00:00:00.000Z', gasWei: '1', fees: [], v: FACTS_VERSION, block: '41234567', vaultFlows: [{ vault: 'vault:gtUSDCp', kind: 'deposit', assets: '1', shares: '1', logIndex: 3 }] })
    expect(vaultWire([db])?.flows[0]?.block).toBe(41234567)
    expect(vaultWire([d, w, op('eng-3')])?.explained).toBeNull()
    expect(vaultWire([op('eng-4', { txHash: '0xaa', at: '2026-10-22T00:00:00.000Z', gasWei: '1', fees: [], v: FACTS_VERSION })])).toBeUndefined()
    expect(vaultWire([op('eng-5')])).toEqual({ flows: [], explained: null })
  })

  test('an engine proposal never sent stops holding the vault state once a later op of the account has landed', () => {
    const d = op('eng-1', { txHash: '0xaa', at: '2026-10-22T00:00:00.000Z', gasWei: '1', fees: [], v: FACTS_VERSION, vaultFlows: [{ vault: 'vault:gtUSDCp', kind: 'deposit', assets: '100', shares: '90', logIndex: 1 }] })
    const proposal = (opId: string, updatedAt: string, state = 'proposed') => ({ opId, kind: 'enter', state, updatedAt }) as StoredOp
    const landed = { ...d, updatedAt: '2026-11-07T00:38:36Z' } as StoredOp
    const recent = new Date(Date.now() - 60_000).toISOString()
    expect(vaultWire([landed, proposal('eng-2', '2026-11-02T18:53:33Z')])?.explained).toEqual({ 'vault:gtUSDCp': '90' })
    // The newest proposal (moved within PROPOSAL_STALE_MS), a submitted op and an owner proposal (it may still be signed) are still on their way.
    expect(vaultWire([landed, proposal('eng-3', recent)])?.explained).toBeNull()
    expect(vaultWire([{ ...landed, updatedAt: new Date().toISOString() } as StoredOp, proposal('eng-4', recent, 'submitted')])?.explained).toBeNull()
    expect(vaultWire([landed, proposal('own-5', recent)])?.explained).toBeNull()
    // An owner op signed a day ago that never got its transaction: partial, not unknown (#405).
    expect(vaultWire([landed, proposal('own-5', '2026-11-02T18:53:33Z')])).toMatchObject({ explained: { 'vault:gtUSDCp': '90' }, incomplete: true })
    // Mixed precision: a proposal half a second after the landed op is still on its way, whatever the string order.
    const sec = new Date(Math.floor((Date.now() - 60_000) / 1000) * 1000).toISOString().replace('.000Z', 'Z')
    const half = new Date(Date.parse(sec) + 500).toISOString()
    expect(vaultWire([{ ...landed, updatedAt: sec } as StoredOp, proposal('eng-6', half)])?.explained).toBeNull()
    expect(vaultWire([landed, proposal('eng-7', 'not a time')])?.explained).toBeNull()
  })

  test('otto/mamoru#567: an engine proposal superseded by a later engine proposal, or older than PROPOSAL_STALE_MS, is not on its way', () => {
    const d = op('eng-1', { txHash: '0xaa', at: '2026-12-05T18:05:00.000Z', gasWei: '1', fees: [], v: FACTS_VERSION, vaultFlows: [{ vault: 'vault:gtUSDCp', kind: 'deposit', assets: '100', shares: '90', logIndex: 1 }] })
    // The last landed op: a harvest confirmed on 5 Dec 18:05; no op has landed since.
    const landed = { ...d, updatedAt: '2026-12-05T18:05:30Z' } as StoredOp
    const harvest = (opId: string, updatedAt: string) => ({ opId, kind: 'reduce', state: 'proposed', code: 'EHG_OK', step: 'harvest', updatedAt }) as StoredOp
    const ago = (ms: number) => new Date(Date.now() - ms).toISOString()
    // 5a7e0026: a harvest proposed every 15 min, each discarded by its simulation, the rows left `proposed`.
    const older = harvest('eng-1-1-op-152-harvest', ago(16 * 60_000))
    const newest = harvest('eng-1-1-op-153-harvest', ago(60_000))
    // Before: the newest proposal is young, so the vault state is still unknown, but the older one no longer counts.
    expect(vaultWire([landed, older, newest])?.explained).toBeNull()
    // The older one, younger than PROPOSAL_STALE_MS but superseded by a later engine proposal, is not on its way.
    const young = harvest('eng-1-1-op-152-harvest', ago(3 * 60_000))
    expect(vaultWire([landed, young])?.explained).toBeNull()
    expect(vaultWire([landed, young, { ...newest, state: 'failed' } as StoredOp])?.explained).toEqual({ 'vault:gtUSDCp': '90' })
    // Once the newest is past PROPOSAL_STALE_MS without being sent, nothing holds the vault state: priced, not partial.
    const stale = harvest('eng-1-1-op-153-harvest', ago(PROPOSAL_STALE_MS + 1_000))
    expect(vaultWire([landed, older, stale])).toEqual({ flows: expect.any(Array), explained: { 'vault:gtUSDCp': '90' } })
    // Many such rows (134 in production), none landed since 18:05: still priced.
    const rows = Array.from({ length: 134 }, (_, i) => harvest(`eng-1-1-op-${i + 20}-harvest`, ago((134 - i) * 15 * 60_000)))
    expect(vaultWire([landed, ...rows])?.explained).toEqual({ 'vault:gtUSDCp': '90' })
    // An owner proposal is not timed out this way: the owner may still sign it.
    expect(vaultWire([landed, { ...stale, opId: 'own-7' } as StoredOp])?.explained).toBeNull()
  })

  test('otto/mamoru#405: a submit never given its transaction, a day old with a later op landed, makes the vault partial instead of unknown', () => {
    const d = op('eng-9', { txHash: '0xaa', at: '2026-11-12T00:00:00.000Z', gasWei: '1', fees: [], v: FACTS_VERSION, vaultFlows: [{ vault: 'vault:gtUSDCp', kind: 'deposit', assets: '1422986', shares: '90', logIndex: 13 }] })
    const landed = { ...d, updatedAt: '2026-11-12T20:20:00Z' } as StoredOp
    // An owner transaction landing later does not move the engine's nonce.
    const ownLanded = { ...landed, opId: 'own-9' } as StoredOp
    expect(vaultWire([{ opId: 'eng-x', kind: 'enter', state: 'submitted', updatedAt: '2026-09-26T23:49:44.979Z' } as StoredOp, ownLanded])?.explained).toBeNull()
    const lost = { opId: 'eng-1-1-op-6-enter_mint', kind: 'enter', state: 'submitted', updatedAt: '2026-09-26T23:49:44.979Z' } as StoredOp
    expect(vaultWire([lost, landed])).toEqual({ flows: expect.any(Array), explained: { 'vault:gtUSDCp': '90' }, incomplete: true })
    // No later op landed: still on its way.
    expect(vaultWire([{ ...lost, updatedAt: '2026-11-13T00:00:00Z' } as StoredOp, landed])?.explained).toBeNull()
  })
})

describe('#305 peer-gate fixes: history stays as it was, ids are unique, a lost receipt does not freeze the vault state', () => {
  const v2 = (txHash: string, fees: OpFacts['fees'], vaultFlows?: OpFacts['vaultFlows']): OpFacts => ({ txHash, at: '2026-10-22T00:00:00.000Z', gasWei: '1', fees, v: FACTS_VERSION, block: '7', ...(vaultFlows ? { vaultFlows } : {}) })

  test('P1-1: a position the old read had no fee for gets none; pieces are capped to the legacy totals', () => {
    const old: OpFacts = { txHash: '0xaa', at: '2026-10-22T00:00:00.000Z', gasWei: '1', fees: [{ tokenId: '7', pool: LIVE_POOL, fee0: '3', fee1: '0', usdc: '3' }] }
    const next = keepPrices(v2('0xaa', [{ tokenId: '44', pool: LIVE_POOL, fee0: '5', fee1: '0', logIndex: 1 }, { tokenId: '7', pool: LIVE_POOL, fee0: '9', fee1: '0', logIndex: 4 }]), old)
    expect(next.fees).toEqual([{ tokenId: '7', pool: LIVE_POOL, fee0: '3', fee1: '0', logIndex: 4, usdc: '3' }])
  })

  test('P1-1: a legacy fee never priced is never priced at today\'s snapshot', () => {
    const old: OpFacts = { txHash: '0xaa', at: '2026-10-22T00:00:00.000Z', gasWei: '1', fees: [{ tokenId: '7', pool: LIVE_POOL, fee0: '3', fee1: '0' }] }
    const next = keepPrices(v2('0xaa', [{ tokenId: '7', pool: LIVE_POOL, fee0: '3', fee1: '0', logIndex: 4 }]), old)
    expect(next.fees[0]!.noLatePrice).toBe(true)
    priceFees(next, { [LIVE_POOL]: { sqrtPriceX96: 2n ** 96n } } as never, baseRegistry)
    expect(next.fees[0]!.usdc).toBeUndefined()
  })

  test('P1-2: two stored ops reading the same transaction give one event and one flow per id', () => {
    const flows = [{ vault: 'vault:gtUSDCp', kind: 'deposit' as const, assets: '100', shares: '90', logIndex: 3 }]
    const fees = [{ tokenId: '1', pool: LIVE_POOL, fee0: '1', fee1: '0', logIndex: 2, usdc: '1' }]
    const a = op('eng-1', v2('0xaa', fees, flows))
    const b = op('own-2', v2('0xaa', fees, flows))
    expect(incomeEvents([a, b])).toHaveLength(1)
    expect(vaultWire([a, b])).toMatchObject({ explained: { 'vault:gtUSDCp': '90' } })
    expect(vaultWire([a, b])!.flows).toHaveLength(1)
  })

  test('P1-3: a receipt given up on (20 misses over a day) leaves the vault state known but incomplete, not unknown forever', () => {
    const flows = [{ vault: 'vault:gtUSDCp', kind: 'deposit' as const, assets: '100', shares: '90', logIndex: 3 }]
    const lost = { ...op('eng-9', undefined, '0xdead'), factsMisses: { txHash: '0xdead', count: 20, first: Date.now() - 25 * 3_600_000 } } as StoredOp
    expect(vaultWire([op('eng-1', v2('0xaa', [], flows)), lost])).toMatchObject({ explained: { 'vault:gtUSDCp': '90' }, incomplete: true })
    const young = { ...lost, factsMisses: { txHash: '0xdead', count: 20, first: Date.now() - 3_600_000 } } as StoredOp
    expect(vaultWire([op('eng-1', v2('0xaa', [], flows)), young])?.explained).toBeNull()
  })

  test('misses recorded against a replaced hash do not count for the new one; an owner op on its way holds the state unknown', () => {
    const flows = [{ vault: 'vault:gtUSDCp', kind: 'deposit' as const, assets: '100', shares: '90', logIndex: 3 }]
    const replaced = { ...op('eng-9', undefined, '0xbeef'), factsMisses: { txHash: '0xdead', count: 20, first: Date.now() - 25 * 3_600_000 } } as StoredOp
    expect(vaultWire([op('eng-1', v2('0xaa', [], flows)), replaced])?.explained).toBeNull()
    const owner = { opId: 'own-5', kind: 'transfer', state: 'submitted', updatedAt: 'x' } as StoredOp
    expect(vaultWire([op('eng-1', v2('0xaa', [], flows)), owner])?.explained).toBeNull()
  })

  test('an engine op on its way (no hash yet) holds the vault state unknown', () => {
    const flows = [{ vault: 'vault:gtUSDCp', kind: 'deposit' as const, assets: '100', shares: '90', logIndex: 3 }]
    const sending = { opId: 'eng-5', kind: 'enter', state: 'submitted', updatedAt: 'x' } as StoredOp
    expect(vaultWire([op('eng-1', v2('0xaa', [], flows)), sending])?.explained).toBeNull()
  })
})

describe('realized slippage (otto/mamoru#441)', () => {
  const erc20 = parseAbi(['event Transfer(address indexed from, address indexed to, uint256 value)'])
  const transfer = (token: string, from: Address, to: Address, value: bigint): Log =>
    log(address(token, baseRegistry), encodeEventTopics({ abi: erc20, eventName: 'Transfer', args: { from, to } }) as Hex[], encodeAbiParameters([{ type: 'uint256' }], [value]))
  const reverted = (sender: Address, gas: bigint, hash: Hex) =>
    log(EP, encodeEventTopics({ abi: entryPointV07Abi, eventName: 'UserOperationEvent', args: { userOpHash: hash, sender, paymaster: '0x0000000000000000000000000000000000000000' } }) as Hex[], encodeAbiParameters([{ type: 'uint256' }, { type: 'bool' }, { type: 'uint256' }, { type: 'uint256' }], [0n, false, gas, 100_000n]))
  const h = `0x${'0a'.repeat(32)}` as Hex
  const sell = { tokenIn: 'cbBTC', tokenOut: 'USDC', quotedOut: '1000000' }
  const buy = { tokenIn: 'USDC', tokenOut: 'cbBTC', quotedOut: '2000', quotedIn: '2000000' }

  test('USDC out: the quoted output less what reached the Safe, in raw USDC', () => {
    const f = factsFromLogs([transfer('cbBTC', SAFE, OTHER, 1_000n), transfer('USDC', OTHER, SAFE, 990_000n), userOp(SAFE, 5n, h)], SAFE, T, h, baseRegistry, sell)
    expect(f.swap).toEqual({ token: 'USDC', quoted: '1000000', executed: '990000', usdc: '10000' })
  })

  test('USDC in: the tokenOut shortfall priced at the quote\'s own rate; a better fill is a negative cost', () => {
    // 2000 sats quoted for 2 USDC: 1000 raw USDC per sat; 1990 received -> 10 sats short -> 0.01 USDC
    expect(factsFromLogs([transfer('USDC', SAFE, OTHER, 2_000_000n), transfer('cbBTC', OTHER, SAFE, 1_990n), userOp(SAFE, 5n, h)], SAFE, T, h, baseRegistry, buy).swap).toMatchObject({ executed: '1990', usdc: '10000' })
    expect(factsFromLogs([transfer('cbBTC', OTHER, SAFE, 2_003n), userOp(SAFE, 5n, h)], SAFE, T, h, baseRegistry, buy).swap).toMatchObject({ executed: '2003', usdc: '-3000' })
  })

  test('only what the Safe received counts, only in its own userOp; a reverted swap, no quote, no USDC side or no input size record nothing', () => {
    const other = `0x${'0b'.repeat(32)}` as Hex
    // A charge out of the Safe in USDC (a token paymaster) is not the swap's; another userOp's transfer is not either.
    const logs = [transfer('USDC', OTHER, SAFE, 777n), userOp(SAFE, 1n, other), transfer('USDC', OTHER, SAFE, 1_000_000n), transfer('USDC', SAFE, OTHER, 50_000n), userOp(SAFE, 5n, h)]
    expect(factsFromLogs(logs, SAFE, T, h, baseRegistry, sell).swap).toMatchObject({ executed: '1000000', usdc: '0' })
    const failed = factsFromLogs([reverted(SAFE, 5n, h)], SAFE, T, h, baseRegistry, sell)
    expect(failed.swap).toBeUndefined()
    expect(failed.gasWei).toBe('5') // a reverted userOp still paid
    expect(factsFromLogs([transfer('USDC', OTHER, SAFE, 1n), userOp(SAFE, 5n, h)], SAFE, T, h).swap).toBeUndefined()
    expect(factsFromLogs([userOp(SAFE, 5n, h)], SAFE, T, h, baseRegistry, { tokenIn: 'WETH', tokenOut: 'cbBTC', quotedOut: '10' }).swap).toBeUndefined()
    expect(factsFromLogs([userOp(SAFE, 5n, h)], SAFE, T, h, baseRegistry, { ...buy, quotedIn: undefined }).swap).toBeUndefined()
    // A whole-transaction read (no userOp hash) cannot tell the swap's logs apart: nothing.
    expect(factsFromLogs([transfer('USDC', OTHER, SAFE, 1n), userOp(SAFE, 5n, h)], SAFE, T, undefined, baseRegistry, sell).swap).toBeUndefined()
  })

  test('the quote comes from a stored engine swap row only', () => {
    const row = { opId: 'eng-1-1-a-enter_swap', kind: 'enter', step: 'enter_swap', state: 'confirmed', updatedAt: 'x', tokenIn: 'USDC', tokenOut: 'cbBTC', amountIn: '4000000', amountOut: '2000', quotedIn: '2000000' } as StoredOp
    expect(swapQuoteOf(row)).toEqual(buy)
    expect(swapQuoteOf({ ...row, amountOut: undefined })).toBeUndefined() // stored before the quote was kept (#219)
    expect(swapQuoteOf({ ...row, step: 'vault_redeem' })).toBeUndefined() // its amountOut is a preview, not a swap quote
    expect(swapQuoteOf({ ...row, opId: 'own-1' })).toBeUndefined()
  })

  test('dayReceipts: the day sums each swap once; days with none carry no figure; gas is unchanged', () => {
    const at = '2026-11-15T10:00:00.000Z'
    const swapOp = (id: string, uo: string, usdc?: string, day = at): StoredOp =>
      ({ opId: id, kind: 'enter', state: 'confirmed', updatedAt: day, txHash: `0x${uo}`, userOpHash: `0x${uo}`, facts: { txHash: `0x${uo}`, at: day, gasWei: '0', fees: [], v: FACTS_VERSION, ...(usdc === undefined ? {} : { swap: { token: 'USDC', quoted: '1', executed: '1', usdc } }) } }) as StoredOp
    const days = dayReceipts([swapOp('eng-a', 'a1', '10000'), swapOp('eng-a-retry', 'a1', '10000'), swapOp('eng-b', 'b1', '-2500'), swapOp('eng-c', 'c1'), swapOp('eng-d', 'd1', undefined, '2026-11-16T10:00:00.000Z')])
    expect(days).toEqual([
      { day: '2026-11-15', gasWei: '0', gasUsdc: '0', slippageUsdc: '7500', collectedUsdc: '0', positions: [] },
      { day: '2026-11-16', gasWei: '0', gasUsdc: '0', collectedUsdc: '0', positions: [] },
    ])
  })

  test('withReceipts reads an engine swap\'s slippage from its receipt and serves it on the day; facts read before it are not read again', async () => {
    const swapRow = { opId: 'eng-1-1-a-enter_swap', kind: 'enter', step: 'enter_swap', state: 'confirmed', updatedAt: 'x', txHash: '0x01', userOpHash: h, tokenIn: 'cbBTC', tokenOut: 'USDC', amountIn: '1000', amountOut: '1000000' } as StoredOp
    const older = { ...op('eng-0', { txHash: '0x02', at: '2026-10-22T07:00:00.000Z', gasWei: '0', fees: [], v: FACTS_VERSION }, '0x02'), step: 'enter_swap', userOpHash: `0x${'0c'.repeat(32)}`, tokenIn: 'cbBTC', tokenOut: 'USDC', amountOut: '5' } as StoredOp
    expect(needsFacts(older)).toBe(false)
    const out = await withReceipts(
      { chainId: 8453, block: 10n, readAt: '2026-10-22T08:00:00.000Z', pools: {}, safes: [], calls: 1 },
      { accounts: () => [{ accountKey: 'acct-1-full-key', safe: SAFE, ops: [older, swapRow] }], save: () => {} },
      async (hash) => ({ transactionHash: hash, logs: [transfer('USDC', OTHER, SAFE, 996_000n), userOp(SAFE, 0n, h)], blockNumber: 9n }),
      async () => T,
      async () => 100n,
    )
    expect(swapRow.facts?.swap).toEqual({ token: 'USDC', quoted: '1000000', executed: '996000', usdc: '4000' })
    expect(older.facts?.swap).toBeUndefined()
    expect(out.receipts[0]!.days).toEqual([{ day: '2026-10-22', gasWei: '0', gasUsdc: '0', slippageUsdc: '4000', collectedUsdc: '0', positions: [] }])
  })
})
