// otto/mamoru#461: lean position-history reads (HistoryLean) give the same events as the reads before them, and read
// fewer blocks: a tokenId new to the cursor from its mint block, and a cursor with no tokenId to read kept near the safe
// block instead of left where it was.
import { describe, expect, test } from 'bun:test'
import { encodeAbiParameters, encodeEventTopics, numberToHex, zeroAddress, type Hex, type PublicClient } from 'viem'
import { positionEventsAbi } from '@mamoru/projector'
import { baseRegistry, address } from '@mamoru/registry'
import { historyCursor, historyFloor, readPositionHistory, readPositionHistoryFrom, type HistoryCursor, type HistoryLean } from '../src/index.ts'

const NPM = address('NonfungiblePositionManager', baseRegistry)

type Raw = { eventName: 'DecreaseLiquidity' | 'Collect'; tokenId: bigint; block: bigint; logIndex: number }

// Fake client: serves logs by tokenId and block range, and records every range and block asked.
function fakeClient(logs: Raw[]) {
  const ranges: [bigint, bigint][] = []
  const blocks: bigint[] = []
  const client = {
    async getBlock({ blockNumber }: any) {
      blocks.push(blockNumber)
      return { number: blockNumber, hash: `0xa${blockNumber.toString(16)}` }
    },
    async request({ params: [filter] }: any) {
      const [fromBlock, toBlock] = [BigInt(filter.fromBlock), BigInt(filter.toBlock)]
      ranges.push([fromBlock, toBlock])
      const ids = new Set((filter.topics[1] as Hex[]).map((t) => String(BigInt(t))))
      return logs
        .filter((l) => ids.has(String(l.tokenId)) && l.block >= fromBlock && l.block <= toBlock)
        .map((l) => ({
          address: NPM,
          topics: encodeEventTopics({ abi: positionEventsAbi, eventName: l.eventName, args: { tokenId: l.tokenId } }),
          data: encodeAbiParameters([{ type: l.eventName === 'Collect' ? 'address' : 'uint128' }, { type: 'uint256' }, { type: 'uint256' }], [l.eventName === 'Collect' ? zeroAddress : 0n, 1n, 2n]),
          logIndex: numberToHex(l.logIndex),
          blockNumber: numberToHex(l.block),
          blockHash: `0x${'00'.repeat(32)}`,
          transactionHash: `0x${'01'.repeat(32)}`,
          transactionIndex: '0x0',
          removed: false,
        }))
    },
  } as unknown as PublicClient
  return { client, ranges, blocks }
}

const key = (e: { tokenId: bigint; blockNumber: bigint; logIndex: number; kind: string }) => `${e.kind}:${e.tokenId}@${e.blockNumber}.${e.logIndex}`
const span = (rs: [bigint, bigint][]) => rs.reduce((n, [a, b]) => n + (b - a + 1n), 0n)
const hashOf = (n: bigint) => `0xa${n.toString(16)}` as Hex

/** Read and commit, as a consistent observe() does. */
async function read(client: PublicClient, cursor: HistoryCursor, ids: bigint[], from: bigint, head: bigint, safe: bigint, step?: bigint, lean?: HistoryLean) {
  const { events, next } = await readPositionHistoryFrom(client, cursor, ids, from, head, safe, hashOf(safe), baseRegistry, step, lean)
  Object.assign(cursor, next)
  return events.map(key)
}

/** A deterministic pseudo-random sequence (no Math.random: the same run every time). */
function rng(seed: number) {
  let x = seed >>> 0 || 1
  return () => {
    x ^= x << 13
    x ^= x >>> 17
    x ^= x << 5
    return (x >>> 0) / 0x1_0000_0000
  }
}

describe('historyFloor', () => {
  test('the earliest mint block of the ids, never before the origin; the origin for an id without one', () => {
    const minted = new Map([
      ['1', 5_000n],
      ['2', 7_000n],
      ['3', 50n],
    ])
    expect(historyFloor([1n, 2n], 100n, minted)).toBe(5_000n)
    expect(historyFloor([2n], 100n, minted)).toBe(7_000n)
    expect(historyFloor([3n], 100n, minted)).toBe(100n)
    expect(historyFloor([1n, 9n], 100n, minted)).toBe(100n)
    expect(historyFloor([1n], 100n, undefined)).toBe(100n)
    expect(historyFloor([], 100n, minted)).toBe(100n)
  })
})

describe('lean history reads (otto/mamoru#461)', () => {
  const FROM = 1_000n
  const STEP = 4_000n
  // Three positions, each with history only from its mint block on (the position manager's rule).
  const MINT = new Map([
    ['1', 1_200n],
    ['2', 30_000n],
    ['3', 52_000n],
  ])
  const LOGS: Raw[] = [
    { eventName: 'DecreaseLiquidity', tokenId: 1n, block: 1_500n, logIndex: 0 },
    { eventName: 'Collect', tokenId: 1n, block: 1_500n, logIndex: 1 },
    { eventName: 'Collect', tokenId: 1n, block: 20_000n, logIndex: 2 },
    { eventName: 'Collect', tokenId: 2n, block: 30_000n, logIndex: 4 },
    { eventName: 'DecreaseLiquidity', tokenId: 2n, block: 41_000n, logIndex: 0 },
    { eventName: 'Collect', tokenId: 3n, block: 52_100n, logIndex: 1 },
    { eventName: 'DecreaseLiquidity', tokenId: 1n, block: 55_000n, logIndex: 3 },
    { eventName: 'Collect', tokenId: 3n, block: 59_000n, logIndex: 0 },
  ]
  const lean: HistoryLean = { mintedAt: MINT, idleBlocks: 2_000n }

  test('a tokenId new to the cursor is read from its mint block: same events, fewer blocks', async () => {
    for (const step of [undefined, STEP]) {
      const [a, b] = [fakeClient(LOGS), fakeClient(LOGS)]
      const [ca, cb] = [historyCursor(), historyCursor()]
      // Position 1 alone up to 45,000, then 2 and 3 come in.
      for (const [ids, head] of [
        [[1n], 45_000n],
        [[1n, 2n, 3n], 60_000n],
        [[1n, 2n, 3n], 61_000n],
      ] as [bigint[], bigint][]) {
        const plain = await read(a.client, ca, ids, FROM, head, head - 100n, step)
        // A slice read may run out of time on a slow provider in real life; here every call reads what it needs.
        const leaned = await read(b.client, cb, ids, FROM, head, head - 100n, step, lean)
        expect(leaned).toEqual(plain)
        expect(leaned).toEqual((await readPositionHistory(a.client, ids, FROM, head)).map(key))
      }
      expect(span(b.ranges)).toBeLessThan(span(a.ranges))
      // The backfill of 2 and 3 starts at 30,000 (2's mint block) and the first read at 1,200 (1's), never at the origin.
      expect(b.ranges.some(([from]) => from === 30_000n)).toBe(true)
      expect(b.ranges.some(([from]) => from === 1_200n)).toBe(true)
      expect(b.ranges.some(([from]) => from < 1_200n)).toBe(false)
    }
  })

  // Review of #461: a cursor floored at a mint block has no hash there; a tokenId asked for later whose history starts
  // below it is read from its own start, not taken as having none.
  test('a tokenId asked for after a floored cursor, with history below its block, is read in full', async () => {
    for (const step of [undefined, STEP]) {
      const [a, b] = [fakeClient(LOGS), fakeClient(LOGS)]
      const [ca, cb] = [historyCursor(), historyCursor()]
      // Only 2 (minted at 30,000) at first, with the safe block still below its mint: the cursor stays floored, unhashed.
      const minted: HistoryLean = { mintedAt: new Map([['2', 30_000n]]), idleBlocks: 2_000n }
      for (const [ids, head, safe] of [
        [[2n], 30_050n, 29_900n],
        [[1n, 2n], 30_100n, 29_950n],
        [[1n, 2n], 60_000n, 59_900n],
      ] as [bigint[], bigint, bigint][]) {
        const plain = await read(a.client, ca, ids, FROM, head, safe, step)
        const leaned = await read(b.client, cb, ids, FROM, head, safe, step, minted)
        expect(leaned).toEqual(plain)
        expect(leaned).toEqual((await readPositionHistory(a.client, ids, FROM, head)).map(key))
      }
    }
  })

  test('a recorded block past the read is no floor', () => {
    expect(historyFloor([2n], FROM, MINT, 29_999n)).toBe(FROM)
    expect(historyFloor([2n], FROM, MINT, 30_000n)).toBe(30_000n)
  })

  test('a cursor with nothing to read follows the safe block without a read', async () => {
    const { client, ranges, blocks } = fakeClient(LOGS)
    const cursor = historyCursor()
    expect(await read(client, cursor, [], FROM, 50_000n, 49_900n, STEP, lean)).toEqual([])
    expect(ranges.length + blocks.length).toBe(0)
    expect([cursor.through, cursor.hash]).toEqual([49_900n, hashOf(49_900n)])
    // Without `lean` it stays where it was, as before.
    const old = historyCursor()
    await read(client, old, [], FROM, 50_000n, 49_900n, STEP)
    expect(old.through).toBe(-1n)
  })

  test('a cursor holding tokenIds no longer asked for reads one slice when idle, and never fails the read', async () => {
    const { client, ranges } = fakeClient(LOGS)
    const cursor = historyCursor()
    await read(client, cursor, [1n, 2n], FROM, 42_000n, 41_900n, STEP, lean)
    expect(cursor.through).toBe(41_900n)
    ranges.length = 0
    // Under idleBlocks behind: nothing read.
    expect(await read(client, cursor, [], FROM, 43_000n, 43_000n, STEP, lean)).toEqual([])
    expect(ranges.length).toBe(0)
    // idleBlocks behind: one slice of at most `step`, and the events below it kept.
    expect(await read(client, cursor, [], FROM, 60_000n, 59_000n, STEP, lean)).toEqual([])
    expect(ranges).toEqual([[41_901n, 45_900n]])
    expect(cursor.through).toBe(45_900n)
    // A provider that fails: the cursor stays where it was, and the read answers as without lean.
    ;(client as any).request = async () => {
      throw new Error('over its rate')
    }
    expect(await read(client, cursor, [], FROM, 60_000n, 59_000n, STEP, lean)).toEqual([])
    expect(cursor.through).toBe(45_900n)
  })

  test('random reviews: lean and plain give the same events at every step', async () => {
    const r = rng(461)
    for (let run = 0; run < 25; run++) {
      const [a, b] = [fakeClient(LOGS), fakeClient(LOGS)]
      const [ca, cb] = [historyCursor(), historyCursor()]
      let head = 2_000n
      for (let i = 0; i < 12; i++) {
        head += BigInt(Math.floor(r() * 9_000))
        const safe = head - BigInt(Math.floor(r() * 300))
        // Only positions minted by `head` can be asked for, as on chain.
        const ids = [1n, 2n, 3n].filter((id) => MINT.get(String(id))! <= head && r() < 0.6)
        const step = r() < 0.5 ? STEP : undefined
        const plain = await read(a.client, ca, ids, FROM, head, safe, step)
        const leaned = await read(b.client, cb, ids, FROM, head, safe, step, lean)
        expect(leaned).toEqual(plain)
      }
    }
  })
})
