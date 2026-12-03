// otto/mamoru#530: engine ops left `submitted` with no block (a bundler rejection whose carried copy was dropped, an op
// from before ops were carried) were never settled, and every boot set a restart floor for them and lost a review.
import { describe, expect, test } from 'bun:test'
import { keccak256, stringToHex, type Hex, type PublicClient } from 'viem'
import type { AccountContext } from '@mamoru/domain'
import { address, baseRegistry } from '@mamoru/registry'
import { ENGINE_OP_PENDING_MS, FLOOR_RETRY_MAX, FOLLOW_UP_MS, Operator, RESTART_FLOOR_MARGIN_SECONDS, floorFollowUpMs, floorRetry, restartFloorDue } from '../src/operator.ts'
import type { Relayer } from '../src/relayer.ts'
import type { AccountState, StateStore, StoredOp } from '../src/state.ts'

const SAFE = `0x${'5'.repeat(40)}` as const
const OTHER = `0x${'6'.repeat(40)}` as const
const EP = address('EntryPointV07', baseRegistry)
const UOE = keccak256(stringToHex('UserOperationEvent(bytes32,address,address,uint256,bool,uint256,uint256)'))
const BEFORE = keccak256(stringToHex('BeforeExecution()'))
const HASH = `0x${'42'.repeat(32)}` as Hex
const TX = `0x${'ab'.repeat(32)}` as Hex
const FIN = 65_600_000n
const FIN_TS = BigInt(Date.parse('2026-12-03T18:00:00.000Z') / 1000)
const NOW = Number(FIN_TS) * 1000 + 60_000
const KEY = 7n
const NONCE = (KEY << 64n) | 12n
const old = (min: number) => new Date(NOW - min * 60_000).toISOString()

type Chain = { finalized: 'down' | bigint; event: { block: bigint; success: boolean; sender?: Hex } | null; nonce: bigint; reads: string[]; ranges: [bigint, bigint][] }

function setup(ops: Partial<StoredOp>[], carried?: object[]) {
  const chain: Chain = { finalized: FIN, event: null, nonce: NONCE, reads: [], ranges: [] }
  const acc = {
    accountKey: 'k',
    ctx: { accountKey: 'k', address: SAFE } as unknown as AccountContext,
    active: true,
    historyFromBlock: '52000000',
    epoch: 19,
    ops: ops as StoredOp[],
    ...(carried ? { carried } : {}),
  } as unknown as AccountState
  const client = {
    getBlock: async (a: { blockTag?: string } = {}) => {
      chain.reads.push(`getBlock:${a.blockTag}`)
      if (a.blockTag === 'finalized') {
        if (chain.finalized === 'down') throw new Error('HTTP request failed. Status: 503')
        return { number: chain.finalized, timestamp: FIN_TS }
      }
      throw new Error(`unexpected getBlock ${a.blockTag}`)
    },
    getLogs: async ({ fromBlock, toBlock, args }: { fromBlock: bigint; toBlock: bigint; args: { userOpHash: Hex } }) => {
      chain.reads.push('getLogs')
      chain.ranges.push([fromBlock, toBlock])
      const e = chain.event
      if (!e || e.block < fromBlock || e.block > toBlock) return []
      return [{ args: { userOpHash: args.userOpHash, sender: e.sender ?? SAFE, nonce: NONCE, success: e.success, actualGasCost: 1n }, blockNumber: e.block, blockHash: `0x${'cd'.repeat(32)}`, transactionHash: TX, logIndex: 1 }]
    },
    getTransactionReceipt: async () => {
      chain.reads.push('receipt')
      return { logs: [{ address: EP, topics: [BEFORE], logIndex: 0 }, { address: EP, topics: [UOE, HASH], logIndex: 1 }] }
    },
    readContract: async ({ functionName, args, blockNumber }: { functionName: string; args: readonly unknown[]; blockNumber: bigint }) => {
      chain.reads.push(`${functionName}@${blockNumber}`)
      if (functionName !== 'getNonce' || args[1] !== KEY) throw new Error(`unexpected read ${functionName}`)
      return chain.nonce
    },
  } as unknown as PublicClient
  let saves = 0
  const store = { state: { accounts: { k: acc } }, save: () => void saves++ } as unknown as StateStore
  const op = new Operator({ chainId: 8453, registry: baseRegistry } as never, client, { address: OTHER } as unknown as Relayer, store)
  const row = (id: string) => acc.ops.find((o) => o.opId === id)!
  return { acc, op, chain, row, saves: () => saves, settle: () => op.settleStranded(acc, NOW) }
}

/** A row the engine stored before its op landed, and one of the same account that landed. */
const landed = (opId: string, block: number): Partial<StoredOp> => ({ opId, kind: 'enter', state: 'confirmed', code: 'EXEC_OK', block, updatedAt: old(600) })
const REJECTED = 'eng-18-162-op-1-enter_mint'

describe('otto/mamoru#530: the restart floor only for an op sent recently', () => {
  test('a submitted engine op within ENGINE_OP_PENDING_MS sets it; an old one, a landed one or an owner op does not', () => {
    const at = Date.parse('2026-12-03T13:29:30.000Z')
    const op = (updatedAt: string, extra: Partial<StoredOp> = {}) => ({ opId: 'eng-18-162-op-1-enter_mint', state: 'submitted' as const, updatedAt, ...extra })
    expect(ENGINE_OP_PENDING_MS).toBe(600_000)
    expect(restartFloorDue([op('2026-12-03T13:26:10.229Z')], at)).toBe(true)
    // The three records of the ticket: 2026-09-26, 2026-11-23 and 12:26Z on the day of a 18:02 boot.
    expect(restartFloorDue([op('2026-09-26T23:49:44.979Z'), op('2026-11-23T15:08:28.417Z'), op('2026-12-03T12:26:10.229Z')], Date.parse('2026-12-03T17:02:15.000Z'))).toBe(false)
    expect(restartFloorDue([op('2026-12-03T13:26:10.229Z', { block: 5 })], at)).toBe(false)
    expect(restartFloorDue([{ ...op('2026-12-03T13:26:10.229Z'), opId: 'own-3-transfer' }], at)).toBe(false)
    // An unreadable time is taken as recent: one floor, never a landing missed.
    expect(restartFloorDue([op('not a date')], at)).toBe(true)
  })
})

describe('otto/mamoru#530: a review made stale by the restart floor is followed in seconds', () => {
  test('the next review once the floor is past plus the provider lag, never under FOLLOW_UP_MS nor over a review period', () => {
    const t = 1_000_000
    expect(floorFollowUpMs(t + RESTART_FLOOR_MARGIN_SECONDS * 1000, t, 900_000)).toBe(65_000)
    expect(floorFollowUpMs(t - 1_000, t, 900_000)).toBe(FOLLOW_UP_MS)
    expect(floorFollowUpMs(t + 3_600_000, t, 900_000)).toBe(900_000)
  })

  test('only on a stale observation while the floor is undecided, FLOOR_RETRY_MAX times', () => {
    const t = 1_000_000
    const runner: { floorAt?: number; floorRetries?: number; floorRetryMs?: number } = {}
    // No floor set by this loop: a stale review keeps the usual pace.
    expect(floorRetry('EHG_OBSERVATION_STALE', runner, t, 900_000)).toBe(false)
    Object.assign(runner, { floorAt: t + 60_000, floorRetries: 0 })
    expect(floorRetry('OBS_RPC_UNAVAILABLE', runner, t, 900_000)).toBe(false)
    expect(floorRetry('EHG_OBSERVATION_STALE', runner, t, 900_000)).toBe(true)
    expect(runner.floorRetryMs).toBe(65_000)
    for (let i = 1; i < FLOOR_RETRY_MAX; i++) expect(floorRetry('EHG_OBSERVATION_STALE', runner, t + 65_000, 900_000)).toBe(true)
    expect(runner.floorRetryMs).toBe(FOLLOW_UP_MS)
    expect(floorRetry('EHG_OBSERVATION_STALE', runner, t + 70_000, 900_000)).toBe(false)
  })
})

describe('otto/mamoru#530: stranded engine rows are resolved from the chain at boot', () => {
  test('bundler-rejected, not carried, a later op landed, no event up to finalized: failed RECON_NONCE_CONSUMED_BY_OTHER', async () => {
    const w = setup([landed('eng-18-161-op-4-enter_swap', 65_550_000), { opId: REJECTED, kind: 'enter', state: 'submitted', code: 'BUNDLER_REJECTED', userOpHash: HASH, updatedAt: old(330) }, landed('eng-18-163-op-1-enter_mint', 65_557_505)])
    expect(await w.settle()).toBe(1)
    expect(w.row(REJECTED)).toMatchObject({ state: 'failed', code: 'RECON_NONCE_CONSUMED_BY_OTHER' })
    expect(w.row(REJECTED).block).toBeUndefined()
    // One log read, from the last op that landed before it up to finalized.
    expect(w.chain.ranges).toEqual([[65_550_000n, FIN]])
    expect(w.saves()).toBe(1)
  })

  test('an old accepted op whose UserOperationEvent is on chain settles with its block and tx; a reverted one fails with it', async () => {
    for (const success of [true, false]) {
      const w = setup([{ opId: 'eng-18-132-op-2-rerange', kind: 'reduce', state: 'submitted', code: 'BUNDLER_ACCEPTED', userOpHash: HASH, updatedAt: old(14_000) }, landed('eng-19-141-op-2-rerange', 65_472_472)])
      w.chain.event = { block: 64_000_000n, success }
      expect(await w.settle()).toBe(1)
      expect(w.row('eng-18-132-op-2-rerange')).toMatchObject({ state: success ? 'confirmed' : 'failed', code: success ? 'EXEC_OK' : 'EXEC_INNER_REVERT', block: 64_000_000, txHash: TX, lateIncluded: true })
      // No landed op before it: searched from the account's activation.
      expect(w.chain.ranges).toEqual([[52_000_000n, FIN]])
    }
  })

  test('an event of another sender for its hash is refused, nothing written', async () => {
    const w = setup([{ opId: REJECTED, kind: 'enter', state: 'submitted', userOpHash: HASH, updatedAt: old(330) }, landed('eng-18-163-op-1-enter_mint', 65_557_505)])
    w.chain.event = { block: 65_556_000n, success: true, sender: OTHER }
    expect(await w.settle().catch((e: Error) => e.message)).toContain('UserOperationEvent of')
    expect(w.row(REJECTED).state).toBe('submitted')
  })

  test('no userOpHash kept (an op from before they were): out of flight once a later op landed, failed RECON_SEND_UNKNOWN', async () => {
    const w = setup([landed('eng-1-1-op-5-enter_mint', 51_838_582), { opId: 'eng-1-1-op-6-enter_mint', kind: 'enter', state: 'submitted', code: 'BUNDLER_ACCEPTED', updatedAt: '2026-09-26T23:49:44.979Z' }, landed('eng-1-24-op-1-rerange', 52_529_562)])
    expect(await w.settle()).toBe(1)
    expect(w.row('eng-1-1-op-6-enter_mint')).toMatchObject({ state: 'failed', code: 'RECON_SEND_UNKNOWN' })
    expect(w.chain.ranges).toEqual([])
  })

  test('still relayable (no later op landed, or only above finalized): left as it is, and it no longer sets a floor', async () => {
    for (const later of [[], [landed('eng-18-163-op-1-enter_mint', Number(FIN) + 10)]]) {
      const w = setup([{ opId: REJECTED, kind: 'enter', state: 'submitted', code: 'BUNDLER_REJECTED', userOpHash: HASH, updatedAt: old(330) }, ...later])
      expect(await w.settle()).toBe(0)
      expect(w.row(REJECTED)).toMatchObject({ state: 'submitted', code: 'BUNDLER_REJECTED' })
      expect(w.chain.reads).toEqual(['getBlock:finalized'])
      expect(restartFloorDue(w.acc.ops, NOW)).toBe(false)
    }
  })

  test('carried, past its on-chain expiry, nonce unspent at finalized, no event: failed RECON_UNINCLUDABLE and still carried', async () => {
    const carried = { opId: 'op-1', storedId: REJECTED, state: 'pending_reconciliation', userOpHash: HASH, nonce: NONCE, prepareBlock: 65_551_900n, expiresAt: FIN_TS - 1n }
    const w = setup([{ opId: REJECTED, kind: 'enter', state: 'submitted', code: 'BUNDLER_REJECTED', userOpHash: HASH, updatedAt: old(330) }], [carried])
    expect(await w.settle()).toBe(1)
    expect(w.row(REJECTED)).toMatchObject({ state: 'failed', code: 'RECON_UNINCLUDABLE' })
    expect(w.acc.carried).toEqual([carried as never])
    expect(w.chain.ranges).toEqual([[65_551_900n, FIN]])
    expect(w.chain.reads).toContain(`getNonce@${FIN}`)
  })

  test('carried and not expired, or its nonce spent (the engine drops it), or its event found: left to the engine', async () => {
    const base = { opId: 'op-1', storedId: REJECTED, state: 'pending_reconciliation', userOpHash: HASH, nonce: NONCE, prepareBlock: 65_551_900n }
    const row = { opId: REJECTED, kind: 'enter' as const, state: 'submitted' as const, userOpHash: HASH, updatedAt: old(330) }
    const live = setup([{ ...row }], [{ ...base, expiresAt: FIN_TS + 600n }])
    expect(await live.settle()).toBe(0)
    expect(live.chain.reads).toEqual(['getBlock:finalized'])
    const spent = setup([{ ...row }], [{ ...base, expiresAt: FIN_TS - 1n }])
    spent.chain.nonce = NONCE + 1n
    expect(await spent.settle()).toBe(0)
    const found = setup([{ ...row }], [{ ...base, expiresAt: FIN_TS - 1n }])
    found.chain.event = { block: 65_552_000n, success: true }
    expect(await found.settle()).toBe(0)
    for (const w of [live, spent, found]) expect(w.row(REJECTED).state).toBe('submitted')
  })

  test('a recent row is the running engine\'s: no read at all; a failed finalized read writes nothing', async () => {
    const recent = setup([{ opId: REJECTED, kind: 'enter', state: 'submitted', userOpHash: HASH, updatedAt: old(5) }, landed('eng-18-163-op-1-enter_mint', 65_557_505)])
    expect(await recent.settle()).toBe(0)
    expect(recent.chain.reads).toEqual([])
    const down = setup([{ opId: REJECTED, kind: 'enter', state: 'submitted', userOpHash: HASH, updatedAt: old(330) }, landed('eng-18-163-op-1-enter_mint', 65_557_505)])
    down.chain.finalized = 'down'
    expect(await down.settle().catch((e: Error) => e.message)).toContain('503')
    expect(down.row(REJECTED).state).toBe('submitted')
    expect(down.saves()).toBe(0)
  })

  test('a landing found raises the running engine\'s observation floor to its block', async () => {
    const w = setup([{ opId: 'eng-18-132-op-2-rerange', kind: 'reduce', state: 'submitted', userOpHash: HASH, updatedAt: old(14_000) }, landed('eng-19-141-op-2-rerange', 65_472_472)])
    w.chain.event = { block: 65_480_000n, success: true }
    const engine = { minObservationBlock: 65_472_472n }
    ;(w.op as unknown as { runners: Map<string, unknown> }).runners.set('k', { engine, epoch: 19, run: 150 })
    await w.settle()
    expect(engine.minObservationBlock).toBe(65_480_000n)
  })
})

describe('otto/mamoru#530: a carried op the engine drops (nonce spent, no event) settles its row', () => {
  type Sync = { syncEngineOps(a: AccountState, r: unknown, moved?: unknown): void }
  test('dropped: failed RECON_NONCE_CONSUMED_BY_OTHER; still carried, or a journal op: untouched', () => {
    const w = setup([{ opId: REJECTED, kind: 'enter', state: 'submitted', code: 'BUNDLER_REJECTED', userOpHash: HASH, updatedAt: old(30) }])
    const moved = { opId: 'op-1', storedId: REJECTED, state: 'pending_reconciliation', nonce: NONCE }
    const runner = (carried: unknown[], journal: unknown[] = []) => ({ engine: { journal: { ops: journal }, carried: () => carried }, epoch: 18, run: 163, seen: new Map(), alias: new Map() })
    const sync = (r: unknown, m: unknown = moved) => (w.op as unknown as Sync).syncEngineOps(w.acc, r, m)
    sync(runner([moved]))
    expect(w.row(REJECTED).state).toBe('submitted')
    // An op of this engine's own journal (its row is synced from the journal), here one the sync skips.
    const own = { ...moved, state: 'discarded' }
    sync(runner([], [own]), own)
    expect(w.row(REJECTED).state).toBe('submitted')
    sync(runner([]))
    expect(w.row(REJECTED)).toMatchObject({ state: 'failed', code: 'RECON_NONCE_CONSUMED_BY_OTHER' })
  })
})
