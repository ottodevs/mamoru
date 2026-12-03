// otto/mamoru#461 (step 1): the history cursor reads what is at or below the finalized block in wide reads (`finalStep`)
// instead of `catchUpBlocks` slices, with the same events and the same hash gate (#339), and the mint block of a position
// is read once from the position manager's Transfer from 0x0 (readMintBlocks).
import { describe, expect, test } from 'bun:test'
import { encodeAbiParameters, encodeEventTopics, numberToHex, toEventSelector, zeroAddress, type Hex, type PublicClient } from 'viem'
import { positionEventsAbi } from '@mamoru/projector'
import { ReasonError } from '@mamoru/domain'
import { baseRegistry, address } from '@mamoru/registry'
import { laneEscapeBlocks, restoreHistoryCursor, storeHistoryCursor, MINT_READ_MAX_IDS, NPM_NONEXISTENT_TOKEN, nonexistentTokenAt, provenNonexistent, readMintBlocks, readPositionHistoryFrom, type HistoryCursor } from '../src/index.ts'

const NPM = address('NonfungiblePositionManager', baseRegistry)
const TRANSFER = toEventSelector('Transfer(address,address,uint256)')
const word = (n: bigint) => numberToHex(n, { size: 32 })

type Raw = { eventName: 'DecreaseLiquidity' | 'Collect'; tokenId: bigint; block: bigint; logIndex: number }

/**
 * A chain of `head` blocks behind a fake client, `finalized` its finalized block. Counts every request as the engine
 * makes it (the operator's proxy turns each eth_getLogs below finalized into HyperSync pages, each above it into keyed
 * provider pages). `fork` changes the hash a block answers with from the n-th read of it on (a reorg mid-read).
 */
function chain(o: { logs?: Raw[]; mints?: { tokenId: bigint; block: bigint; to?: bigint }[]; finalized: bigint }) {
  const ranges: [bigint, bigint][] = []
  const calls = { getLogs: 0, getBlock: 0, finalized: 0 }
  const reads = new Map<bigint, number>()
  const forks = new Map<bigint, number>()
  const hashOf = (n: bigint, forked = false) => `0x${forked ? 'f' : 'a'}${n.toString(16).padStart(63, '0')}` as Hex
  const client = {
    async getBlock({ blockNumber, blockTag }: any) {
      calls.getBlock++
      if (blockTag === 'finalized') {
        calls.finalized++
        return { number: o.finalized, hash: hashOf(o.finalized) }
      }
      const k = (reads.get(blockNumber) ?? 0) + 1
      reads.set(blockNumber, k)
      const at = forks.get(blockNumber)
      return { number: blockNumber, hash: hashOf(blockNumber, at !== undefined && k >= at) }
    },
    async request({ params: [filter] }: any) {
      calls.getLogs++
      const [fromBlock, toBlock] = [BigInt(filter.fromBlock), BigInt(filter.toBlock)]
      ranges.push([fromBlock, toBlock])
      if (filter.topics[0] === TRANSFER) {
        const ids = new Set((filter.topics[3] as Hex[]).map((t) => String(BigInt(t))))
        return (o.mints ?? [])
          .filter((m) => ids.has(String(m.tokenId)) && m.block >= fromBlock && m.block <= toBlock)
          .map((m) => ({ address: NPM, topics: [TRANSFER, word(0n), word(m.to ?? 0xaan), word(m.tokenId)], data: '0x', blockNumber: numberToHex(m.block), logIndex: '0x0', removed: false }))
      }
      const ids = new Set((filter.topics[1] as Hex[]).map((t) => String(BigInt(t))))
      return (o.logs ?? [])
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
  return { client, ranges, calls, hashOf, fork: (n: bigint, fromRead: number) => forks.set(n, fromRead) }
}

const key = (e: { tokenId: bigint; blockNumber: bigint; logIndex: number; kind: string }) => `${e.kind}:${e.tokenId}@${e.blockNumber}.${e.logIndex}`

// A Base account activated 12M blocks ago (live 3 Dec: 8 to 14 million), whose cursor follows position 1 up to near the
// safe block, and a position 2 new to the cursor: its history is backfilled from the activation.
const ORIGIN = 1_000_000n
const THROUGH = 12_995_000n
const SAFE = 13_005_000n
const HEAD = 13_010_000n
const FINALIZED = 13_000_000n
const STEP = 40_000n
const LOGS: Raw[] = [
  { eventName: 'DecreaseLiquidity', tokenId: 2n, block: 1_500_000n, logIndex: 0 },
  { eventName: 'Collect', tokenId: 2n, block: 6_000_123n, logIndex: 3 },
  { eventName: 'DecreaseLiquidity', tokenId: 1n, block: 12_999_999n, logIndex: 1 },
  { eventName: 'Collect', tokenId: 2n, block: 13_001_000n, logIndex: 0 },
  { eventName: 'Collect', tokenId: 1n, block: 13_007_000n, logIndex: 2 },
]
const held = (c: ReturnType<typeof chain>): HistoryCursor => ({ fromBlock: ORIGIN, through: THROUGH, hash: c.hashOf(THROUGH), ids: new Set(['1']), events: [], backfill: null })

async function backfill(finalStep?: bigint) {
  const c = chain({ logs: LOGS, finalized: FINALIZED })
  const cursor = held(c)
  const { events, next } = await readPositionHistoryFrom(c.client, cursor, [1n, 2n], ORIGIN, HEAD, SAFE, c.hashOf(SAFE), baseRegistry, STEP, undefined, finalStep)
  return { c, events: events.map(key), next }
}

describe('history at or below the finalized block in wide reads (otto/mamoru#461 step 1)', () => {
  test('a 12M-block backfill: the same events in 2 log reads instead of 301, and 5 block reads instead of 901', async () => {
    const before = await backfill()
    const one = await backfill(0n)
    const bounded = await backfill(5_000_000n)
    expect(one.events).toEqual(before.events)
    expect(bounded.events).toEqual(before.events)
    expect(one.next.ids).toEqual(new Set(['1', '2']))
    expect(one.next.through).toBe(SAFE)
    // Before: 300 slices of 40,000 blocks (each four 10,000-block requests at the proxy's keyed providers: 1,200), each
    // with its block checks, then the cursor's move to the safe block.
    expect(before.c.calls).toEqual({ getLogs: 301, getBlock: 901, finalized: 0 })
    // After: one read of the whole backfill (HyperSync behind the proxy), then the cursor's move and the tail in one.
    expect(one.c.calls).toEqual({ getLogs: 2, getBlock: 5, finalized: 1 })
    expect(one.c.ranges).toEqual([
      [ORIGIN, THROUGH],
      [THROUGH + 1n, HEAD],
    ])
    // Bounded at 5M blocks a read: three reads of the backfill.
    expect(bounded.c.calls).toEqual({ getLogs: 4, getBlock: 11, finalized: 1 })
    expect(bounded.c.ranges.slice(0, 3)).toEqual([
      [ORIGIN, ORIGIN + 4_999_999n],
      [ORIGIN + 5_000_000n, ORIGIN + 9_999_999n],
      [ORIGIN + 10_000_000n, THROUGH],
    ])
  })

  test('a cursor far behind: the finalized part in one read, slices above it as before', async () => {
    const c = chain({ logs: LOGS, finalized: FINALIZED })
    const cursor: HistoryCursor = { fromBlock: ORIGIN, through: 5_000_000n, hash: c.hashOf(5_000_000n), ids: new Set(['1', '2']), events: [], backfill: null }
    // Safe far past finalized (a stalled L1): the blocks above finalized keep their 40,000-block slices.
    const safe = FINALIZED + 100_000n
    const { events, next } = await readPositionHistoryFrom(c.client, cursor, [1n, 2n], ORIGIN, safe + 5_000n, safe, c.hashOf(safe), baseRegistry, STEP, undefined, 0n)
    expect(c.ranges.slice(0, 4)).toEqual([
      [5_000_001n, FINALIZED],
      [FINALIZED + 1n, FINALIZED + STEP],
      [FINALIZED + STEP + 1n, FINALIZED + 2n * STEP],
      [FINALIZED + 2n * STEP + 1n, safe + 5_000n],
    ])
    expect(next.through).toBe(safe)
    expect(events.map(key)).toEqual(LOGS.filter((l) => l.block > 5_000_000n).map((l) => `${l.eventName === 'Collect' ? 'collect' : 'decrease'}:${l.tokenId}@${l.block}.${l.logIndex}`))
  })

  // otto/mamoru#486 r3: the history lane (finalClient) is only ever asked for ranges at or below the finalized block.
  test('the finalized client gets only ranges at or below finalized; everything above goes through the plain client', async () => {
    const [c, lane] = [chain({ logs: LOGS, finalized: FINALIZED }), chain({ logs: LOGS, finalized: FINALIZED })]
    const cursor: HistoryCursor = { fromBlock: ORIGIN, through: 5_000_000n, hash: c.hashOf(5_000_000n), ids: new Set(['1', '2']), events: [], backfill: null }
    const safe = FINALIZED + 100_000n
    const { events } = await readPositionHistoryFrom(c.client, cursor, [1n, 2n], ORIGIN, safe + 5_000n, safe, c.hashOf(safe), baseRegistry, STEP, undefined, 0n, lane.client)
    expect(lane.ranges).toEqual([[5_000_001n, FINALIZED]])
    expect(c.ranges.every(([a]) => a > FINALIZED)).toBe(true)
    expect(events.length).toBe(4)
    // A backfill bounded at 5M blocks a read: every lane read ends at or below finalized.
    const [d, lane2] = [chain({ logs: LOGS, finalized: FINALIZED }), chain({ logs: LOGS, finalized: FINALIZED })]
    await readPositionHistoryFrom(d.client, held(d), [1n, 2n], ORIGIN, HEAD, SAFE, d.hashOf(SAFE), baseRegistry, STEP, undefined, 5_000_000n, lane2.client)
    expect(lane2.ranges.length).toBe(3)
    expect(lane2.ranges.every(([, b]) => b <= FINALIZED)).toBe(true)
    expect(d.ranges.every(([, b]) => b > FINALIZED)).toBe(true)
  })

  test('a range within one slice never reads the finalized block', async () => {
    const c = chain({ logs: LOGS, finalized: FINALIZED })
    const cursor: HistoryCursor = { fromBlock: ORIGIN, through: SAFE - 1_000n, hash: c.hashOf(SAFE - 1_000n), ids: new Set(['1', '2']), events: [], backfill: null }
    await readPositionHistoryFrom(c.client, cursor, [1n, 2n], ORIGIN, HEAD, SAFE, c.hashOf(SAFE), baseRegistry, STEP, undefined, 0n)
    expect(c.calls.finalized).toBe(0)
    expect(c.calls.getLogs).toBe(1)
  })

  test('the wide read keeps the gate of #339: a hash that changes across it keeps nothing of the call', async () => {
    const c = chain({ logs: LOGS, finalized: FINALIZED })
    const cursor = held(c)
    const kept = { ...cursor, ids: new Set(cursor.ids) }
    // The backfill's last block (the cursor's) answers another hash on its second read: after the logs were read.
    c.fork(THROUGH, 2)
    const e = await readPositionHistoryFrom(c.client, cursor, [1n, 2n], ORIGIN, HEAD, SAFE, c.hashOf(SAFE), baseRegistry, STEP, undefined, 0n).catch((x) => x)
    expect(e).toBeInstanceOf(ReasonError)
    expect((e as ReasonError).code).toBe('OBS_BLOCK_INCONSISTENT')
    // Nothing of the read is committed to the cursor.
    expect(cursor.through).toBe(kept.through)
    expect(cursor.ids).toEqual(kept.ids)
    expect(cursor.backfill ?? null).toBeNull()
  })

  test('a join that moved (the block before a wide read changed hash) fails the read and keeps nothing', async () => {
    const c = chain({ logs: LOGS, finalized: FINALIZED })
    const cursor: HistoryCursor = { fromBlock: ORIGIN, through: 5_000_000n, hash: c.hashOf(5_000_000n), ids: new Set(['1', '2']), events: [], backfill: null }
    // The cursor's block is read first (its hash holds: 1st read), then again as the join after the wide read (2nd read).
    c.fork(5_000_000n, 2)
    const e = await readPositionHistoryFrom(c.client, cursor, [1n, 2n], ORIGIN, HEAD, SAFE, c.hashOf(SAFE), baseRegistry, STEP, undefined, 0n).catch((x) => x)
    expect((e as ReasonError).code).toBe('OBS_BLOCK_INCONSISTENT')
    expect(cursor.through).toBe(5_000_000n)
  })

  test('a failed wide read keeps the reads before it (as a failed slice does), and the next call goes on from there', async () => {
    const c = chain({ logs: LOGS, finalized: FINALIZED })
    const cursor = held(c)
    const request = c.client.request.bind(c.client)
    let n = 0
    ;(c.client as any).request = async (args: any) => {
      // The second backfill read is refused (HyperSync budget spent: the proxy queued it).
      if (++n === 2) throw new Error('history_queued')
      return request(args)
    }
    await expect(readPositionHistoryFrom(c.client, cursor, [1n, 2n], ORIGIN, HEAD, SAFE, c.hashOf(SAFE), baseRegistry, STEP, undefined, 5_000_000n)).rejects.toThrow('history_queued')
    expect(cursor.backfill?.through).toBe(ORIGIN + 4_999_999n)
    ;(c.client as any).request = request
    const before = c.ranges.length
    const { events } = await readPositionHistoryFrom(c.client, cursor, [1n, 2n], ORIGIN, HEAD, SAFE, c.hashOf(SAFE), baseRegistry, STEP, undefined, 5_000_000n)
    expect(c.ranges[before]).toEqual([ORIGIN + 5_000_000n, ORIGIN + 9_999_999n])
    expect(events.map(key)).toEqual((await backfill()).events)
  })

  // otto/mamoru#486 r6: each finished slice of a backfill is kept in the stored cursor, so a restart loses at most one.
  test('a backfill stopped mid-way is stored with its read slices and a restart goes on from them', async () => {
    const c = chain({ logs: LOGS, finalized: FINALIZED })
    const cursor = held(c)
    const request = c.client.request.bind(c.client)
    let n = 0
    ;(c.client as any).request = async (args: any) => {
      if (++n === 2) throw new Error('history_queued')
      return request(args)
    }
    await expect(readPositionHistoryFrom(c.client, cursor, [1n, 2n], ORIGIN, HEAD, SAFE, c.hashOf(SAFE), baseRegistry, STEP, undefined, 5_000_000n)).rejects.toThrow('history_queued')
    // The operator's save, through JSON, and a restart.
    const stored = JSON.parse(JSON.stringify(storeHistoryCursor(cursor)))
    expect(stored.backfill.through).toBe(String(ORIGIN + 4_999_999n))
    const back = restoreHistoryCursor(stored)!
    expect(back.backfill?.through).toBe(ORIGIN + 4_999_999n)
    ;(c.client as any).request = request
    const before = c.ranges.length
    const { events } = await readPositionHistoryFrom(c.client, back, [1n, 2n], ORIGIN, HEAD, SAFE, c.hashOf(SAFE), baseRegistry, STEP, undefined, 5_000_000n)
    expect(c.ranges[before]).toEqual([ORIGIN + 5_000_000n, ORIGIN + 9_999_999n])
    expect(events.map(key)).toEqual((await backfill()).events)
    // A damaged backfill is dropped alone: the cursor stays.
    const bad = restoreHistoryCursor({ ...stored, backfill: { ...stored.backfill, hash: 'nope' } })!
    expect(bad.backfill).toBeNull()
    expect(bad.through).toBe(THROUGH)
  })

  test("laneEscapeBlocks reads the proxy's keyed escape width", () => {
    expect(laneEscapeBlocks('eth_getLogs: history range 1 to 2 queued until the throttled keyed providers have read it (keyed pages of 30000 blocks a request) (read to 0)')).toBe(30_000n)
    expect(laneEscapeBlocks('queued until HyperSync has read it')).toBeNull()
  })

  test('no finalized block: catchUpBlocks slices, as before', async () => {
    const c = chain({ logs: LOGS, finalized: FINALIZED })
    ;(c.client as any).getBlock = ((orig) => async (a: any) => (a.blockTag === 'finalized' ? Promise.reject(new Error('unsupported')) : orig(a)))(c.client.getBlock.bind(c.client))
    const cursor: HistoryCursor = { fromBlock: ORIGIN, through: SAFE - 200_000n, hash: c.hashOf(SAFE - 200_000n), ids: new Set(['1', '2']), events: [], backfill: null }
    await readPositionHistoryFrom(c.client, cursor, [1n, 2n], ORIGIN, HEAD, SAFE, c.hashOf(SAFE), baseRegistry, STEP, undefined, 0n)
    expect(c.ranges[0]).toEqual([SAFE - 200_000n + 1n, SAFE - 200_000n + STEP])
  })
})

describe('readMintBlocks (otto/mamoru#461 step 1)', () => {
  test("one read from block 0 to the finalized block: an engine mint and an NFT sent to the Safe are both found at their mint", async () => {
    // 7 was minted to someone else and sent to the Safe later: its mint is the Transfer from 0x0, whoever received it.
    const c = chain({ finalized: FINALIZED, mints: [{ tokenId: 5n, block: 9_000_000n }, { tokenId: 7n, block: 2_000_000n, to: 0xbeefn }, { tokenId: 9n, block: FINALIZED + 10n }] })
    const { minted, through, throughHash } = await readMintBlocks(c.client, [5n, 7n, 9n])
    expect(minted).toEqual(
      new Map([
        ['5', 9_000_000n],
        ['7', 2_000_000n],
      ]),
    )
    // 9 is minted after the finalized block: not found, and nothing is said about it here.
    expect(through).toBe(FINALIZED)
    expect(throughHash).toBe(c.hashOf(FINALIZED))
    expect(c.ranges).toEqual([[0n, FINALIZED]])
    expect(c.calls).toEqual({ getLogs: 1, getBlock: 1, finalized: 1 })
  })

  test(`more than ${MINT_READ_MAX_IDS} ids: one read per ${MINT_READ_MAX_IDS}`, async () => {
    const ids = Array.from({ length: MINT_READ_MAX_IDS + 1 }, (_, i) => BigInt(i + 1))
    const c = chain({ finalized: FINALIZED, mints: ids.map((tokenId) => ({ tokenId, block: 100n + tokenId })) })
    const { minted } = await readMintBlocks(c.client, ids)
    expect(minted.size).toBe(ids.length)
    expect(c.calls.getLogs).toBe(2)
  })

  test('a failed read throws (the caller reads again later)', async () => {
    const c = chain({ finalized: FINALIZED })
    ;(c.client as any).request = async () => {
      throw new Error('history_queued')
    }
    await expect(readMintBlocks(c.client, [1n])).rejects.toThrow('history_queued')
  })
})

describe('proof that a token did not exist (otto/mamoru#486)', () => {
  const HASH = `0x${'ab'.repeat(32)}` as Hex
  const reasonData = (reason: string) => `0x08c379a0${encodeAbiParameters([{ type: 'string' }], [reason]).slice(2)}` as Hex
  /** A provider whose eth_call answers with `answer` (a throw is the node's error), recording the block asked at. */
  const provider = (answer: () => unknown) => {
    const asked: unknown[] = []
    const client = {
      async request({ params }: any) {
        asked.push(params[1])
        return answer()
      },
    } as unknown as PublicClient
    return { client, asked }
  }
  const rpcError = (message: string, data?: Hex) => Object.assign(new Error(message), { details: message, cause: { name: 'RpcRequestError', details: message, data } })
  const proves = provider(() => {
    throw rpcError(`execution reverted: ${NPM_NONEXISTENT_TOKEN}`, reasonData(NPM_NONEXISTENT_TOKEN))
  })
  const provesByText = provider(() => {
    throw rpcError(`execution reverted: ${NPM_NONEXISTENT_TOKEN}`)
  })
  // A faulty backend: an empty `0x` revert, or any other answer, is no proof.
  const empty = provider(() => {
    throw rpcError('execution reverted', '0x')
  })
  const other = provider(() => {
    throw rpcError('execution reverted: Invalid token ID', reasonData('Invalid token ID'))
  })
  const down = provider(() => {
    throw new Error('fetch failed')
  })
  const owns = provider(() => `0x${'00'.repeat(12)}${'aa'.repeat(20)}`)

  test('only the position manager\'s nonexistent-token revert, at the block hash asked, is proof', async () => {
    expect(await nonexistentTokenAt(proves.client, 9n, HASH)).toBe(true)
    expect(proves.asked[0]).toEqual({ blockHash: HASH, requireCanonical: true })
    expect(await nonexistentTokenAt(provesByText.client, 9n, HASH)).toBe(true)
    for (const p of [empty, other, down, owns]) expect(await nonexistentTokenAt(p.client, 9n, HASH)).toBe(false)
  })

  test('a faulty 0x backend beside a provider that proves it: not proven', async () => {
    expect(await provenNonexistent([proves.client, empty.client], [9n], HASH)).toEqual([])
    expect(await provenNonexistent([proves.client, down.client], [9n], HASH)).toEqual([])
  })

  test('both independent providers prove it: proven; one alone never is', async () => {
    expect(await provenNonexistent([proves.client, provesByText.client], [9n, 10n], HASH)).toEqual(['9', '10'])
    expect(await provenNonexistent([proves.client], [9n], HASH)).toEqual([])
  })
})
