// otto/mamoru#530: engine ops left `submitted` with no block (a bundler rejection whose carried copy was dropped, an op
// from before ops were carried) were never settled, and every boot set a restart floor for them and lost a review.
import { describe, expect, spyOn, test } from 'bun:test'
import { encodeAbiParameters, encodeEventTopics, numberToHex, type Hex, type PublicClient } from 'viem'
import { sessionNonceKey } from '@mamoru/account/sessions'
import type { AccountContext } from '@mamoru/domain'
import { address, baseRegistry, entryPointV07Abi } from '@mamoru/registry'
import { ENGINE_OP_PENDING_MS, FLOOR_RETRY_MAX, FOLLOW_UP_MS, Operator, RESTART_FLOOR_MARGIN_SECONDS, floorFollowUpMs, floorRetry, restartFloorDue } from '../src/operator.ts'
import { STRANDED_AGAIN_MS, STRANDED_SLACK_SECONDS } from '../src/stranded.ts'
import type { Relayer } from '../src/relayer.ts'
import type { AccountState, StateStore, StoredOp } from '../src/state.ts'

const SAFE = `0x${'5'.repeat(40)}` as const
const OTHER = `0x${'6'.repeat(40)}` as const
const EP = address('EntryPointV07', baseRegistry)
const HASH = `0x${'42'.repeat(32)}` as Hex
const TX = `0x${'ab'.repeat(32)}` as Hex
const BLOCK = `0x${'cd'.repeat(32)}` as Hex
const FIN = 65_600_000n
const FIN_TS = BigInt(Date.parse('2026-12-03T18:00:00.000Z') / 1000)
const NOW = Number(FIN_TS) * 1000 + 60_000
const KEY = sessionNonceKey(0)
const NONCE = (KEY << 64n) | 12n
const old = (min: number) => new Date(NOW - min * 60_000).toISOString()

type Chain = { finalized: 'down' | bigint; event: { block: bigint; success: boolean; sender?: Hex; hash?: Hex } | null; nonce: bigint; reads: string[]; ranges: [bigint, bigint][] }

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
  /** The next nonce of the lane: one more once its event is there, whoever's it is. */
  const nonceAt = (block: bigint) => chain.nonce + (chain.event && chain.event.block <= block ? 1n : 0n)
  const receiptOf = (e: NonNullable<Chain['event']>) => ({
    blockNumber: e.block, blockHash: BLOCK, transactionHash: TX,
    logs: [{
      address: EP, blockNumber: e.block, blockHash: BLOCK, transactionHash: TX, logIndex: 1,
      topics: encodeEventTopics({ abi: entryPointV07Abi, eventName: 'UserOperationEvent', args: { userOpHash: e.hash ?? HASH, sender: e.sender ?? SAFE, paymaster: `0x${'0'.repeat(40)}` } }),
      data: encodeAbiParameters([{ type: 'uint256' }, { type: 'bool' }, { type: 'uint256' }, { type: 'uint256' }], [NONCE, e.success, 1n, 1n]),
    }],
  })
  const client = {
    // Two providers, both of this chain.
    request: async ({ params: [{ method, params }] }: { params: [{ method: string; params: Hex[] }] }) => {
      const r = receiptOf(chain.event ?? { block: 0n, success: true })
      const n = (x: bigint | number) => numberToHex(x)
      if ((params[0] as string) === 'finalized') chain.reads.push('two:finalized')
      if ((params[0] as string) === 'finalized' && chain.finalized === 'down') throw new Error('HTTP request failed. Status: 503')
      const at = method !== 'eth_getBlockByNumber' ? 0n : (params[0] as string) === 'finalized' ? BigInt(chain.finalized) : BigInt(params[0]!)
      const says = method === 'eth_getBlockByNumber' ? { number: n(at), hash: BLOCK, timestamp: n(at === chain.finalized ? FIN_TS : FIN_TS - (FIN - at) / 5n) }
        : method === 'eth_call' ? encodeAbiParameters([{ type: 'uint256' }], [nonceAt(BigInt(params[1]!))])
        : { ...r, blockNumber: n(r.blockNumber), logs: r.logs.map((l) => ({ ...l, blockNumber: n(l.blockNumber), logIndex: n(l.logIndex) })) }
      return [says, says]
    },
    getBlock: async (a: { blockTag?: string; blockNumber?: bigint } = {}) => {
      if (a.blockNumber !== undefined) return { number: a.blockNumber, hash: BLOCK, timestamp: FIN_TS - (FIN - a.blockNumber) / 5n }
      chain.reads.push(`getBlock:${a.blockTag}`)
      if (a.blockTag === 'latest') return { number: FIN + 4_600n, hash: BLOCK, timestamp: FIN_TS + 920n }
      if (a.blockTag === 'finalized') {
        if (chain.finalized === 'down') throw new Error('HTTP request failed. Status: 503')
        return { number: chain.finalized, hash: BLOCK, timestamp: FIN_TS }
      }
      throw new Error(`unexpected getBlock ${a.blockTag}`)
    },
    getLogs: async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => {
      chain.reads.push('getLogs')
      chain.ranges.push([fromBlock, toBlock])
      const e = chain.event
      if (!e || e.block < fromBlock || e.block > toBlock) return []
      return [{ address: EP, args: { userOpHash: e.hash ?? HASH, sender: e.sender ?? SAFE, nonce: NONCE, success: e.success, actualGasCost: 1n }, blockNumber: e.block, blockHash: BLOCK, transactionHash: TX, logIndex: 1 }]
    },
    getTransactionReceipt: async () => {
      chain.reads.push('receipt')
      return receiptOf(chain.event!)
    },
    readContract: async ({ functionName, args, blockNumber }: { functionName: string; args: readonly unknown[]; blockNumber: bigint }) => {
      chain.reads.push(`${functionName}@${blockNumber}`)
      if (functionName !== 'getNonce' || args[1] !== KEY) throw new Error(`unexpected read ${functionName}`)
      return nonceAt(blockNumber)
    },
  } as unknown as PublicClient
  let saves = 0
  const store = { state: { accounts: { k: acc } }, save: () => void saves++ } as unknown as StateStore
  const op = new Operator({ chainId: 8453, registry: baseRegistry } as never, client, { address: OTHER } as unknown as Relayer, store)
  const row = (id: string) => acc.ops.find((o) => o.opId === id)!
  /** The operator started again on the same file. */
  const boot = (at = NOW) => new Operator({ chainId: 8453, registry: baseRegistry } as never, client, { address: OTHER } as unknown as Relayer, store).settleStranded(acc, at)
  /** The two passes an outcome takes (otto/mamoru#624). */
  const settle = async () => (await op.settleStranded(acc, NOW)) + (await again())
  const again = (o = op) => (chain.finalized !== 'down' && chain.finalized++, o.settleStranded(acc, NOW + STRANDED_AGAIN_MS + 5_000))
  return { acc, boot, op, chain, row, saves: () => saves, settle }
}

/** A row the engine stored before its op landed, and one of the same account that landed. */
const txOf = (n: number) => `0x${n.toString(16).padStart(64, '0')}` as Hex
/** A stored engine row that landed in `block`, in tx `txOf(block)`. */
const landed = (opId: string, block: number): Partial<StoredOp> => ({ opId, kind: 'enter', state: 'confirmed', code: 'EXEC_OK', block, txHash: txOf(block), updatedAt: old(600) })

const REJECTED = 'eng-18-162-op-1-enter_mint'
/** A block minutes after a row of `old(330)` was stored. */
const LANDED = 65_502_000n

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

describe('otto/mamoru#530: a stranded row is settled only by its own event', () => {
  const rejected = (extra: Partial<StoredOp> = {}): Partial<StoredOp> => ({ opId: REJECTED, kind: 'enter', state: 'submitted', code: 'BUNDLER_REJECTED', userOpHash: HASH, updatedAt: old(330), prepareBlock: '65501000', ...extra })
  /** When a row of `old(min)` can first have been signed. */
  const signedFrom = (min: number) => BigInt(Math.floor((NOW - min * 60_000) / 1000) - STRANDED_SLACK_SECONDS)
  const timeOf = (n: bigint) => FIN_TS - (FIN - n) / 5n

  test('its own event, searched in pages from before it was signed: EXEC_OK, or EXEC_INNER_REVERT', async () => {
    for (const success of [true, false]) {
      const w = setup([rejected({ code: 'OP_SIGNED', prepareBlock: undefined })])
      w.chain.event = { block: LANDED, success }
      expect(await w.settle()).toBe(1)
      expect(w.row(REJECTED)).toMatchObject({ state: success ? 'confirmed' : 'failed', code: success ? 'EXEC_OK' : 'EXEC_INNER_REVERT', block: Number(LANDED), txHash: TX, lateIncluded: true })
      const { ranges } = w.chain
      const [from] = ranges[0]!
      expect(timeOf(from) <= signedFrom(330) && timeOf(from + 10_000n) > signedFrom(330)).toBe(true)
      // The page it is in is the last one: the second pass reads its receipt.
      expect(ranges.at(-1)![1]).toBeGreaterThanOrEqual(LANDED)
      for (const [i, [lo, hi]] of ranges.entries()) expect(hi - lo < 10_000n && (i === 0 || lo === ranges[i - 1]![1] + 1n)).toBe(true)
    }
  })

  test('a reorg reorders nonces: neighbours that look complete prove nothing; it settles from its own event, or stays unknown', async () => {
    // before 10 at block 100; X prepared with 12 over an unfinalized 11 that was reorged out; the later op runs 11 at
    // 110, X runs 12 at 111. Searched past its neighbour: X is found, never failed.
    const at = Number(LANDED)
    const rows = () => [landed('eng-18-161-op-8-enter_swap', at - 11), rejected(), landed('eng-18-163-op-1-enter_mint', at - 1)]
    const ran = setup(rows())
    ran.chain.event = { block: LANDED, success: true }
    expect(await ran.settle()).toBe(1)
    expect(ran.row(REJECTED)).toMatchObject({ state: 'confirmed', code: 'EXEC_OK', block: at })
    // Not landed yet (still relayable): unknown, kept, no floor.
    const waiting = setup(rows())
    expect(await waiting.settle()).toBe(0)
    expect(waiting.row(REJECTED)).toMatchObject({ state: 'submitted', code: 'BUNDLER_REJECTED', outcome: 'unknown' })
    expect(restartFloorDue(waiting.acc.ops, NOW)).toBe(false)
  })

  test('not found: unknown, never terminal; marked once, only new blocks read at each boot, settled when its event shows', async () => {
    const w = setup([landed('eng-18-161-op-8-enter_swap', 65_550_000), rejected(), landed('eng-18-163-op-1-enter_mint', 65_557_505)])
    expect(await w.settle()).toBe(0)
    const row = w.row(REJECTED)
    expect(row).toMatchObject({ state: 'submitted', code: 'BUNDLER_REJECTED', outcome: 'unknown', updatedAt: old(330) })
    const saves = w.saves()
    const searched = w.chain.ranges.length
    await w.boot()
    expect(w.chain.ranges).toHaveLength(searched)
    expect(w.saves()).toBe(saves)
    w.chain.finalized = FIN + 1_000n
    w.chain.event = { block: FIN + 500n, success: true }
    expect(await w.boot()).toBe(0)
    expect(w.chain.ranges.slice(searched)).toEqual([[FIN + 2n, FIN + 1_000n]])
    w.chain.finalized++
    expect(await w.boot(NOW + STRANDED_AGAIN_MS + 5_000)).toBe(1)
    expect(row).toMatchObject({ state: 'confirmed', code: 'EXEC_OK', block: Number(FIN) + 500 })
    expect(row.outcome).toBeUndefined()
  })

  test('no userOpHash kept: unknown, never terminal, no log read', async () => {
    const legacy: Partial<StoredOp> = { opId: 'eng-1-1-op-6-enter_mint', kind: 'enter', state: 'submitted', code: 'BUNDLER_ACCEPTED', updatedAt: '2026-09-26T23:49:44.979Z' }
    const w = setup([landed('eng-1-1-op-5-enter_mint', 51_838_582), legacy, landed('eng-1-24-op-1-rerange', 52_529_562)])
    expect(await w.settle()).toBe(0)
    expect(w.row('eng-1-1-op-6-enter_mint')).toMatchObject({ state: 'submitted', code: 'BUNDLER_ACCEPTED', outcome: 'unknown', updatedAt: '2026-09-26T23:49:44.979Z' })
    expect(restartFloorDue(w.acc.ops, NOW)).toBe(false)
    expect(w.chain.ranges).toEqual([])
  })

  test('a search reaching before activation starts at activation; another sender\'s event for its hash is refused', async () => {
    const w = setup([rejected({ code: 'OP_SIGNED', prepareBlock: undefined, updatedAt: '2026-09-26T23:49:44.979Z' })])
    expect(await w.settle()).toBe(0)
    expect(w.chain.ranges[0]![0]).toBe(52_000_000n)
    const foreign = setup([rejected()])
    foreign.chain.event = { block: LANDED, success: true, sender: OTHER }
    const said = spyOn(console, 'error').mockImplementation(() => {})
    expect(await foreign.settle()).toBe(0)
    expect(said.mock.calls.flat().map(String).join(' ')).toContain('UserOperationEvent of')
    said.mockRestore()
    expect(foreign.row(REJECTED).state).toBe('submitted')
  })

  const carriedOp = (more: object = {}) => ({ opId: 'op-1', storedId: REJECTED, state: 'pending_reconciliation', userOpHash: HASH, nonce: NONCE, prepareBlock: 65_551_900n, expiresAt: FIN_TS - 1n, ...more })

  test('carried, past its on-chain expiry, nonce unspent at finalized, no event: failed RECON_UNINCLUDABLE and still carried', async () => {
    const carried = carriedOp()
    const w = setup([rejected()], [carried])
    expect(await w.settle()).toBe(1)
    expect(w.row(REJECTED)).toMatchObject({ state: 'failed', code: 'RECON_UNINCLUDABLE' })
    expect(w.acc.carried).toEqual([carried as never])
    // From its own block, in the same pages as any other, twice.
    const pages = [0n, 1n, 2n, 3n, 4n].map((i) => [65_551_900n + i * 10_000n, i === 4n ? FIN : 65_561_899n + i * 10_000n])
    expect(w.chain.ranges).toEqual([...pages, ...pages, [FIN + 1n, FIN + 1n]] as never)
    for (const at of [65_551_899n, FIN, FIN + 1n]) expect(w.chain.reads).toContain(`getNonce@${at}`)
  })

  test('carried and not expired, with no expiry, or its nonce spent and nothing found: kept', async () => {
    for (const more of [{ expiresAt: FIN_TS + 600n }, { expiresAt: null }, { expiresAt: undefined }]) {
      const w = setup([rejected()], [carriedOp(more)])
      expect(await w.settle()).toBe(0)
      expect(w.row(REJECTED).state).toBe('submitted')
    }
    const spent = setup([rejected()], [carriedOp()])
    spent.chain.nonce = NONCE + 1n
    expect(await spent.settle()).toBe(0)
    expect(spent.row(REJECTED).state).toBe('submitted')
  })

  test('carried and landed, with the engine stopped: counted, with what it used, whatever its expiry (otto/mamoru#624)', async () => {
    const used = { permissionId: `0x${'1'.repeat(64)}`, calls: [{ target: OTHER, value: 0n, callData: '0x' }] }
    for (const expiresAt of [FIN_TS - 1n, FIN_TS + 600n, null]) {
      const w = setup([rejected()], [carriedOp({ expiresAt, ...used })])
      w.chain.event = { block: 65_572_000n, success: true }
      expect(await w.settle()).toBe(1)
      expect(w.row(REJECTED)).toMatchObject({ state: 'confirmed', code: 'EXEC_OK', block: 65_572_000, nonce: '12', lateIncluded: true, ...used })
    }
  })

  test('carried, and another op took its nonce: over', async () => {
    const w = setup([rejected()], [carriedOp()])
    w.chain.event = { block: 65_572_000n, success: true, hash: `0x${'43'.repeat(32)}` }
    expect(await w.settle()).toBe(1)
    expect(w.row(REJECTED)).toMatchObject({ state: 'failed', code: 'RECON_NONCE_CONSUMED_BY_OTHER' })
  })

  test('a recent row is the running engine\'s: no read at all; a failed finalized read writes nothing', async () => {
    const recent = setup([rejected({ updatedAt: old(5) })])
    expect(await recent.op.settleStranded(recent.acc, NOW)).toBe(0)
    expect(recent.chain.reads).toEqual([])
    const down = setup([rejected()])
    down.chain.finalized = 'down'
    expect(await down.settle().catch((e: Error) => e.message)).toContain('503')
    expect(down.row(REJECTED).state).toBe('submitted')
    expect(down.saves()).toBe(0)
  })

  test('a landing found raises the running engine\'s observation floor to its block', async () => {
    const w = setup([rejected()])
    w.chain.event = { block: LANDED, success: true }
    const engine = { minObservationBlock: LANDED - 1n }
    ;(w.op as unknown as { runners: Map<string, unknown> }).runners.set('k', { engine, epoch: 19, run: 150 })
    await w.settle()
    expect(engine.minObservationBlock).toBe(LANDED)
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
