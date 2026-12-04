// otto/mamoru#528: findOwnerTx reads the finalized part of its search once, keeps what it proved empty, and pages only
// the blocks above the finalized one. A finalized part it cannot read leaves the op as it is, never paged instead.
import { describe, expect, test } from 'bun:test'
import { keccak256, stringToHex, type Hex, type PublicClient } from 'viem'
import type { AccountContext } from '@mamoru/domain'
import { Operator } from '../src/operator.ts'
import type { Relayer } from '../src/relayer.ts'
import type { AccountState, StateStore, StoredOp } from '../src/state.ts'

const SAFE = `0x${'5'.repeat(40)}` as const
const RELAYER = `0x${'7'.repeat(40)}` as const
const TX = `0x56aa1762${'0'.repeat(56)}` as const
const EXECUTION_SUCCESS = keccak256(stringToHex('ExecutionSuccess(bytes32,uint256)'))
const SAFE_TX = `0x${'a1'.repeat(32)}` as const
const HEAD = 65_700_000n
const HEAD_TS = BigInt(Date.parse('2026-12-03T12:00:00.000Z') / 1000)
/** Base since 5 Nov 2026: 200 ms blocks. 68 days back is 29,376,000 blocks. */
const BLOCK_MS = 200
const DAYS_68 = 68n * 86_400n

type Chain = { finalized: bigint | 'down'; logsDown: boolean; landed: bigint | null; ranges: [bigint, bigint][] }

function setup(state?: string) {
  const chain: Chain = { finalized: HEAD - 4_500n, logsDown: false, landed: null, ranges: [] }
  const ops = state
    ? (JSON.parse(state) as StoredOp[])
    : ([
        { opId: 'own-1-activate', kind: 'activate', state: 'confirmed', txHash: `0x${'9'.repeat(64)}`, updatedAt: '2026-09-26T20:00:00.000Z' },
        // A stop whose receipt poll failed, its tx hash lost, sent 68 days before the head.
        { opId: 'own-2-exit', kind: 'exit', state: 'failed', code: 'OWNER_TX_ERROR', safeTxHash: SAFE_TX, sentAt: Number(HEAD_TS - DAYS_68) * 1000, updatedAt: new Date(Number(HEAD_TS - DAYS_68) * 1000).toISOString() },
      ] as unknown as StoredOp[])
  const acc = {
    accountKey: 'k',
    ctx: { accountKey: 'k', address: SAFE } as unknown as AccountContext,
    trusted: true,
    active: true,
    grants: [{ name: 'enter-swap', permissionId: '0xaa' }],
    revoked: [],
    managedTokenIds: [],
    depositsAfter: '0',
    historyFromBlock: '0',
    epoch: 1,
    seq: 2,
    ops,
  } as unknown as AccountState
  const client = {
    getTransactionReceipt: async () => {
      throw new Error('not found')
    },
    getBlock: async (a: { blockTag?: string } = {}) => {
      if (a.blockTag === 'finalized') {
        if (chain.finalized === 'down') throw new Error('HTTP request failed. Status: 503')
        return { number: chain.finalized, timestamp: HEAD_TS - 900n }
      }
      return { number: HEAD, timestamp: HEAD_TS }
    },
    getLogs: async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => {
      chain.ranges.push([fromBlock, toBlock])
      if (chain.logsDown) throw Object.assign(new Error('history queued'), { code: -32002 })
      return chain.landed !== null && fromBlock <= chain.landed && chain.landed <= toBlock ? [{ address: SAFE, topics: [EXECUTION_SUCCESS, SAFE_TX], transactionHash: TX, blockNumber: chain.landed }] : []
    },
  } as unknown as PublicClient
  let saves = 0
  const store = { state: { accounts: { k: acc } }, save: () => void saves++ } as unknown as StateStore
  const op = new Operator({ blockTimeMs: BLOCK_MS } as never, client, { address: RELAYER } as unknown as Relayer, store)
  const find = (anyTx = true) => (op as unknown as { findOwnerTx(a: AccountState, o: StoredOp, opts: { anyTx?: boolean }): Promise<{ hash: Hex; block: number } | null> }).findOwnerTx(acc, acc.ops[1] as StoredOp, { anyTx })
  return { acc, op, chain, find, stop: () => acc.ops[1] as StoredOp, saves: () => saves }
}

/** The search's first block: 68 days of 200 ms blocks before the head, less SEARCH_SLACK_SECONDS (300 s, 1,500 blocks). */
const FROM = HEAD - (DAYS_68 * 1000n) / BigInt(BLOCK_MS) - 1_500n

describe('otto/mamoru#528: owner tx search over finalized history', () => {
  test('a 29M-block search is one request up to finalized and pages above it (14,689 pages before)', async () => {
    const { chain, find, stop } = setup()
    expect(HEAD - FROM + 1n).toBe(29_377_501n)
    // Before: ceil(29,377,501 / 2,000) = 14,689 sequential pages on every pass.
    expect((HEAD - FROM + 1n + 1_999n) / 2_000n).toBe(14_689n)
    expect(await find()).toBeNull()
    expect(chain.ranges[0]).toEqual([FROM, HEAD - 4_500n])
    // 1 + ceil(4,500 / 2,000) = 4 requests.
    expect(chain.ranges).toHaveLength(4)
    expect(chain.ranges.slice(1).every(([f, t]) => t - f < 2_000n)).toBe(true)
    expect(stop().ownerLogScan).toEqual({ safeTxHash: SAFE_TX, from: FROM.toString(), to: (HEAD - 4_500n).toString() })
  })

  test('the checkpoint survives a restart: the next pass never reads again what was proved empty', async () => {
    const first = setup()
    await first.find()
    const kept = JSON.stringify(first.acc.ops)
    // A new process, the finalized block 1,000 further on.
    const again = setup(kept)
    again.chain.finalized = HEAD - 3_500n
    expect(await again.find()).toBeNull()
    expect(again.chain.ranges[0]).toEqual([HEAD - 4_500n + 1n, HEAD - 3_500n])
    expect(again.chain.ranges).toHaveLength(3)
    expect(again.stop().ownerLogScan!.to).toBe((HEAD - 3_500n).toString())
    expect(again.stop().ownerLogScan!.from).toBe(FROM.toString())
  })

  test('estimate drift past the checkpoint: the gap is read in the same single read, an execution in it is found', async () => {
    // An earlier search proved [FROM - 3,000, FROM - 2,001] empty; this one starts at FROM: 2,000 blocks never read between.
    const w = setup()
    w.stop().ownerLogScan = { safeTxHash: SAFE_TX, from: (FROM - 3_000n).toString(), to: (FROM - 2_001n).toString() }
    w.chain.landed = FROM - 1_000n
    expect(await w.find()).toMatchObject({ hash: TX, block: Number(FROM - 1_000n) })
    expect(w.chain.ranges).toEqual([[FROM - 2_000n, HEAD - 4_500n]])
    // Nothing there: the checkpoint extends contiguously, every block of it read.
    const e = setup()
    e.stop().ownerLogScan = { safeTxHash: SAFE_TX, from: (FROM - 3_000n).toString(), to: (FROM - 2_001n).toString() }
    await e.find()
    expect(e.chain.ranges[0]).toEqual([FROM - 2_000n, HEAD - 4_500n])
    expect(e.stop().ownerLogScan).toEqual({ safeTxHash: SAFE_TX, from: (FROM - 3_000n).toString(), to: (HEAD - 4_500n).toString() })
    // After a restart, the same: the read starts right past the checkpoint.
    const r = setup(JSON.stringify(e.acc.ops))
    r.chain.finalized = HEAD - 4_000n
    await r.find()
    expect(r.chain.ranges[0]).toEqual([HEAD - 4_500n + 1n, HEAD - 4_000n])
    expect(r.stop().ownerLogScan!.from).toBe((FROM - 3_000n).toString())
  })

  test('the checkpoint is always fully read: across drifting passes its ranges are contiguous from its start', async () => {
    const w = setup()
    const reads: [bigint, bigint][] = []
    for (const fin of [HEAD - 9_000n, HEAD - 7_000n, HEAD - 4_500n]) {
      w.chain.finalized = fin
      w.chain.ranges.length = 0
      await w.find()
      reads.push(w.chain.ranges[0]!)
    }
    let next = BigInt(w.stop().ownerLogScan!.from)
    for (const [f, t] of reads) {
      expect(f).toBe(next)
      next = t + 1n
    }
    expect(BigInt(w.stop().ownerLogScan!.to)).toBe(next - 1n)
  })

  test('a checkpoint of another Safe tx hash, or of a search that started later, is not used', async () => {
    for (const cp of [{ safeTxHash: `0x${'b2'.repeat(32)}`, from: FROM.toString(), to: (HEAD - 10_000n).toString() }, { safeTxHash: SAFE_TX, from: (FROM + 1n).toString(), to: (HEAD - 10_000n).toString() }]) {
      const w = setup()
      w.stop().ownerLogScan = cp as never
      await w.find()
      expect(w.chain.ranges[0]).toEqual([FROM, HEAD - 4_500n])
    }
  })

  test('a hit at or below finalized is found by the single read', async () => {
    const { chain, find, stop } = setup()
    chain.landed = FROM + 1_000_000n
    expect(await find()).toEqual({ hash: TX, block: Number(FROM + 1_000_000n), ok: true } as never)
    expect(chain.ranges).toEqual([[FROM, HEAD - 4_500n]])
    expect(stop().ownerLogScan).toBeUndefined()
  })

  test('a hit above finalized is found by the pages; the checkpoint never passes the finalized block', async () => {
    const { chain, find, stop } = setup()
    chain.landed = HEAD - 100n
    expect(await find()).toMatchObject({ hash: TX, block: Number(HEAD - 100n) })
    expect(chain.ranges).toHaveLength(4)
    expect(stop().ownerLogScan!.to).toBe((HEAD - 4_500n).toString())
  })

  test('reconcileOwner: a stop found in the finalized read is confirmed, as before', async () => {
    const w = setup()
    // A stop handed over 3,000 s before the head (its bounded search: from 16,500 blocks back).
    Object.assign(w.stop(), { sentAt: Number(HEAD_TS - 3_000n) * 1000 })
    w.chain.landed = HEAD - 10_000n
    await w.op.reconcileOwner(w.acc)
    expect(w.stop()).toMatchObject({ state: 'confirmed', txHash: TX, block: Number(HEAD - 10_000n) })
    expect(w.chain.ranges).toEqual([[HEAD - 15_000n - 1_500n, HEAD - 4_500n]])
  })

  for (const how of ['logs', 'finalized'] as const) {
    test(`a failing finalized ${how === 'logs' ? 'log read' : 'block read'} leaves the op untouched with at most 1 request, logged once`, async () => {
      const w = setup()
      Object.assign(w.stop(), { sentAt: Number(HEAD_TS - 3_000n) * 1000 })
      if (how === 'logs') w.chain.logsDown = true
      else w.chain.finalized = 'down'
      const errs: string[] = []
      const was = console.error
      console.error = (...a: unknown[]) => void errs.push(a.map(String).join(' '))
      try {
        const before = JSON.stringify(w.stop())
        await w.op.reconcileOwner(w.acc)
        expect(w.chain.ranges.length).toBeLessThanOrEqual(1)
        expect(JSON.stringify(w.stop())).toBe(before)
        await w.op.reconcileOwner(w.acc)
        expect(w.chain.ranges.length).toBeLessThanOrEqual(2)
        expect(JSON.stringify(w.stop())).toBe(before)
        // The anyTx search (provenOwnerTx) is told it failed, never "not found".
        await expect(w.find()).rejects.toThrow()
      } finally {
        console.error = was
      }
      expect(errs.filter((e) => e.includes('finalized log read'))).toHaveLength(1)
    })
  }

  test('without a Safe tx hash and without a tx hash nothing is read (the window could never match)', async () => {
    const w = setup()
    delete (w.stop() as { safeTxHash?: Hex }).safeTxHash
    await w.op.reconcileOwner(w.acc)
    expect(w.chain.ranges).toHaveLength(0)
    // otto/mamoru#457: and, 68 days old with nothing kept to match, it is settled untraceable.
    expect(w.stop()).toMatchObject({ state: 'failed', code: 'OWNER_TX_UNTRACEABLE' })
  })
})
