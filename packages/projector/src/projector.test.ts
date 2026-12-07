import { describe, expect, test } from 'bun:test'
import { encodeAbiParameters, encodeEventTopics, toHex, type Log } from 'viem'
import { baseRegistry, monadRegistry, address } from '@mamoru/registry'
import { applyPrincipal, collectPairs, harvestRow, ledgerTotal, poolCollectAbi, poolSwapAbi, positionEventsAbi, savingsRowView, splitCollect, splitPaidCollect } from './index.ts'

const POOL = address('pool:USDC/cbBTC/500', baseRegistry)
const NPM = address('NonfungiblePositionManager', baseRegistry)
const ACCOUNT = '0x00000000000000000000000000000000000000aa'

function log(addr: `0x${string}`, topics: `0x${string}`[], data: `0x${string}`, logIndex: number): Log {
  return { address: addr, topics: topics as never, data, logIndex, blockNumber: 10n, blockHash: `0x${'aa'.repeat(32)}`, transactionHash: `0x${'bb'.repeat(32)}`, transactionIndex: 0, removed: false }
}

const npmCollectLog = (tokenId: bigint, a0: bigint, a1: bigint, i: number, npm: `0x${string}` = NPM) =>
  log(npm, encodeEventTopics({ abi: positionEventsAbi, eventName: 'Collect', args: { tokenId } }) as `0x${string}`[], encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }, { type: 'uint256' }], [ACCOUNT, a0, a1]), i)

/** UniswapV3Pool's Collect: what it paid, owner = the position manager. */
const poolCollectLog = (a0: bigint, a1: bigint, i: number, pool: `0x${string}` = POOL, owner: `0x${string}` = NPM, recipient: `0x${string}` = ACCOUNT) =>
  log(pool, encodeEventTopics({ abi: poolCollectAbi, eventName: 'Collect', args: { owner, tickLower: -62_830, tickUpper: -60_820 } }) as `0x${string}`[], encodeAbiParameters([{ type: 'address' }, { type: 'uint128' }, { type: 'uint128' }], [recipient, a0, a1]), i)

/** A collect as a receipt has it: the pool's Collect (paid) at `i`, the manager's (asked) at `i + 1`. Paid defaults to asked. */
const collectLog = (tokenId: bigint, a0: bigint, a1: bigint, i: number, paid: readonly [bigint, bigint] = [a0, a1]) => [poolCollectLog(paid[0], paid[1], i), npmCollectLog(tokenId, a0, a1, i + 1)]

const OTHER = '0x00000000000000000000000000000000000000bb'

const swapLog = (a0: bigint, a1: bigint, i: number, recipient: `0x${string}` = ACCOUNT) =>
  log(
    POOL,
    encodeEventTopics({ abi: poolSwapAbi, eventName: 'Swap', args: { sender: address('SwapRouter02', baseRegistry), recipient } }) as `0x${string}`[],
    encodeAbiParameters([{ type: 'int256' }, { type: 'int256' }, { type: 'uint160' }, { type: 'uint128' }, { type: 'int24' }], [a0, a1, 1n << 96n, 1n, 69_000]),
    i,
  )

describe('splitCollect', () => {
  test('pays principal first, the rest is fees', () => {
    expect(splitCollect([100n, 0n], [150n, 7n])).toEqual({ principal: [100n, 0n], fees: [50n, 7n], pendingAfter: [0n, 0n] })
  })

  test('a partial collect leaves principal pending and credits no fees', () => {
    expect(splitCollect([100n, 40n], [60n, 10n])).toEqual({ principal: [60n, 10n], fees: [0n, 0n], pendingAfter: [40n, 30n] })
  })
})

describe('applyPrincipal', () => {
  test('decreases add, collects pay back, never below zero', () => {
    const owed = applyPrincipal(new Map(), [
      { kind: 'decrease', tokenId: 1n, amount0: 100n, amount1: 5n, logIndex: 0 },
      { kind: 'collect', tokenId: 1n, amount0: 60n, amount1: 9n, logIndex: 1 },
    ])
    expect(owed.get(1n)).toEqual([40n, 0n])
  })
})

describe('harvestRow', () => {
  const base = { opId: 'op-3', tokenId: 7n, chainId: 31337, block: 10n, blockHash: `0x${'aa'.repeat(32)}` as const, txHash: `0x${'bb'.repeat(32)}` as const, at: '2026-09-26T00:00:00.000Z', account: ACCOUNT, pool: POOL, savingsIsToken0: true } as const

  test('fees from Collect, conversion from Swap, credit only the savings asset', () => {
    const logs = [...collectLog(7n, 5_000n, 90n, 3), swapLog(-8_000n, 90n, 6)]
    const row = harvestRow({ ...base, logs, pendingBefore: [0n, 0n], converted: true })
    expect(row.principal).toEqual([0n, 0n])
    expect(row.fees).toEqual([5_000n, 90n])
    expect(row.conversion).toEqual({ amountIn: 90n, amountOut: 8_000n })
    expect(row.credited).toBe(13_000n)
    expect(row.code).toBe('PROJ_CONFIRMED')
    expect(row.provenance.map((p) => p.source)).toEqual(['journal', 'fork_rpc'])
    expect(ledgerTotal([row, row])).toBe(26_000n)
  })

  test('principal owed from an external decrease is not credited', () => {
    const row = harvestRow({ ...base, logs: collectLog(7n, 5_000n, 0n, 1), pendingBefore: [4_000n, 0n], converted: false })
    expect(row.principal).toEqual([4_000n, 0n])
    expect(row.credited).toBe(1_000n)
    expect(row.conversion).toBeNull()
  })

  test('volatile principal left by an external decrease is kept as capital: only the fee part converts', () => {
    // 300 cbBTC owed, 390 collected: 90 are fees and convert, 300 stay in the account.
    const row = harvestRow({ ...base, logs: [...collectLog(7n, 0n, 390n, 1), swapLog(-8_000n, 90n, 4)], pendingBefore: [0n, 300n], converted: true })
    expect(row.principal).toEqual([0n, 300n])
    expect(row.fees).toEqual([0n, 90n])
    expect(row.credited).toBe(8_000n)
  })

  test('a conversion larger than the volatile fees is refused: it would spend principal', () => {
    expect(() => harvestRow({ ...base, logs: [...collectLog(7n, 0n, 390n, 1), swapLog(-9_000n, 100n, 4)], pendingBefore: [0n, 300n], converted: true })).toThrow(/above the volatile fees/)
  })

  test("another account's swap on the same pool is never this harvest's conversion", () => {
    const foreign = [...collectLog(7n, 5_000n, 90n, 3), swapLog(-8_000n, 90n, 5, OTHER)]
    expect(() => harvestRow({ ...base, logs: foreign, pendingBefore: [0n, 0n], converted: true })).toThrow(/not volatile to savings for the account/)
  })

  test('a swap in the wrong direction is refused', () => {
    const wrong = [...collectLog(7n, 5_000n, 90n, 3), swapLog(8_000n, -90n, 5)]
    expect(() => harvestRow({ ...base, logs: wrong, pendingBefore: [0n, 0n], converted: true })).toThrow(/not volatile to savings/)
  })

  test('a missing or duplicated Collect is refused', () => {
    expect(() => harvestRow({ ...base, logs: [], pendingBefore: [0n, 0n], converted: false })).toThrow(/0 Collect/)
    expect(() => harvestRow({ ...base, logs: [...collectLog(7n, 1n, 0n, 1), ...collectLog(7n, 1n, 0n, 3)], pendingBefore: [0n, 0n], converted: false })).toThrow(/2 Collect/)
  })

  test('the dashboard view carries the credit and both sources', () => {
    const v = savingsRowView(harvestRow({ ...base, logs: collectLog(7n, 5_000n, 0n, 1), pendingBefore: [0n, 0n], converted: false }))
    expect(v.amount.value).toBe('5000')
    expect(v.provenance.source).toBe('journal')
    expect(v.amount.provenance.source).toBe('fork_rpc')
    expect(toHex(v.block)).toBe('0xa')
  })
})

describe('harvestRow on another chain (otto/mamoru#358)', () => {
  test("Monad's Collect comes from Monad's position manager: read with its registry, missed with Base's", () => {
    const monadNpm = address('NonfungiblePositionManager', monadRegistry)
    expect(monadNpm.toLowerCase()).not.toBe(NPM.toLowerCase())
    const monadPool = address('pool:WMON/USDC/3000', monadRegistry)
    const logs = [poolCollectLog(12n, 34n, 0, monadPool, monadNpm), npmCollectLog(49417n, 12n, 34n, 1, monadNpm)]
    const h: Parameters<typeof harvestRow>[0] = { opId: 'op-2', tokenId: 49417n, chainId: 143, block: 10n, blockHash: `0x${'aa'.repeat(32)}` as const, txHash: `0x${'bb'.repeat(32)}` as const, at: '2026-11-04T21:00:38.000Z', account: ACCOUNT as `0x${string}`, pool: monadPool, savingsIsToken0: false, logs, pendingBefore: [0n, 0n] as const, converted: false }
    expect(() => harvestRow(h)).toThrow('0 Collect events for tokenId 49417 in op-2')
    expect(harvestRow({ ...h, registry: monadRegistry }).fees).toEqual([12n, 34n])
  })
})

// otto/mamoru#569, spec 015 HEA-I1: c9d4179b's harvest at Base block 67,315,592 (fork evidence): the position manager
// asked 941,659 USDC units and 1,990 cbBTC units, the pool paid 941,657 and 1,990.
describe('what the pool paid (otto/mamoru#569)', () => {
  const base = { opId: 'op-149', tokenId: 6_767_647n, chainId: 8453, block: 67_315_593n, blockHash: `0x${'aa'.repeat(32)}` as const, txHash: `0x${'bb'.repeat(32)}` as const, at: '2026-12-07T14:25:01.000Z', account: ACCOUNT, pool: POOL, savingsIsToken0: true } as const

  test('the Savings Log credits what the pool paid, not what the manager asked', () => {
    const row = harvestRow({ ...base, logs: collectLog(6_767_647n, 941_659n, 1_990n, 4, [941_657n, 1_990n]), pendingBefore: [0n, 0n], converted: false })
    expect(row.fees).toEqual([941_657n, 1_990n])
    expect(row.credited).toBe(941_657n)
  })

  test('principal follows the manager; the shortfall comes out of fees, never below zero', () => {
    expect(splitPaidCollect([4_000n, 0n], [5_000n, 7n], [4_998n, 7n])).toEqual({ principal: [4_000n, 0n], fees: [998n, 7n], pendingAfter: [0n, 0n] })
    expect(splitPaidCollect([5_000n, 0n], [5_000n, 0n], [4_998n, 0n])).toEqual({ principal: [5_000n, 0n], fees: [0n, 0n], pendingAfter: [0n, 0n] })
    expect(splitPaidCollect([0n, 0n], [941_659n, 1_990n], [941_659n, 1_990n]).fees).toEqual([941_659n, 1_990n])
  })

  test('applyPrincipal keeps the manager amounts: it mirrors the manager tokensOwed, which repays principal first', () => {
    const owed = applyPrincipal(new Map(), [
      { kind: 'decrease', tokenId: 1n, amount0: 100n, amount1: 0n, logIndex: 0 },
      { kind: 'collect', tokenId: 1n, amount0: 102n, amount1: 0n, logIndex: 1 },
    ])
    expect(owed.get(1n)).toEqual([0n, 0n])
  })

  test('collectPairs pairs each manager Collect with the pool Collect just before it', () => {
    const logs = [poolCollectLog(5n, 0n, 0), npmCollectLog(99n, 5n, 0n, 1), poolCollectLog(941_657n, 1_990n, 2), npmCollectLog(6_767_647n, 941_659n, 1_990n, 3)]
    const pairs = collectPairs(logs, baseRegistry, 6_767_647n, POOL)
    expect(pairs).toHaveLength(1)
    expect(pairs[0]!.manager.amounts).toEqual([941_659n, 1_990n])
    expect(pairs[0]!.pool!.amounts).toEqual([941_657n, 1_990n])
    // The other NFT's Collect consumed the first pool Collect: ours has none when its own is missing.
    expect(collectPairs(logs.filter((l) => l.logIndex !== 2), baseRegistry, 6_767_647n, POOL)[0]!.pool).toBeNull()
    // A pool Collect of another owner is not the manager's.
    expect(collectPairs([poolCollectLog(1n, 0n, 0, POOL, OTHER), npmCollectLog(6_767_647n, 1n, 0n, 1)], baseRegistry, 6_767_647n, POOL)[0]!.pool).toBeNull()
  })

  test('review of #574: a collect that paid another address is never this account\'s income', () => {
    const elsewhere = [poolCollectLog(941_657n, 1_990n, 0, POOL, NPM, OTHER), npmCollectLog(6_767_647n, 941_659n, 1_990n, 1)]
    expect(() => harvestRow({ ...base, logs: elsewhere, pendingBefore: [0n, 0n], converted: false })).toThrow(/not the account/)
  })

  test('a harvest without the pool Collect is refused', () => {
    expect(() => harvestRow({ ...base, logs: [npmCollectLog(6_767_647n, 941_659n, 1_990n, 1)], pendingBefore: [0n, 0n], converted: false })).toThrow(/no pool Collect paid/)
  })
})
