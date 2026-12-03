// otto/mamoru#534: the fleet tick's observation. Every due account of one chain is observed at one anchored block: the
// pool state is read once, the Multicall3 rounds of every account are merged into shared aggregate3 requests (chunked by
// calls, calldata and an estimate of their gas), and the block hash is checked again once, after every account's reads.
// Each account's reads, and what they make of them, are `readAccountAt`'s: the same code `observe` runs for one account.
import { toFunctionSelector, type Hex, type PublicClient } from 'viem'
import { ReasonError, type Address } from '@mamoru/domain'
import type { Observation, PoolObs } from '@mamoru/decide'
import { BATCH_MAX_BYTES, BATCH_MAX_CALLS, Batch, aggregateReads, chunkCalls, type ChunkLimits, type Read, type Settled } from './multicall.ts'
import {
  createDeployedChecker,
  observeMulticall3,
  poolStateCache,
  poolStateKey,
  poolStateReads,
  readAccountAt,
  type AccountRead,
  type DepositsCursor,
  type HistoryCursor,
  type ObservationAnchor,
  type ObserveInput,
} from './index.ts'

/**
 * Gas each read is counted at when a merged batch is chunked. Measured on Base (public RPC, eth_estimateGas, 3 Dec 2026,
 * 21k intrinsic included): ERC-4626 reads of gtUSDCp up to 362k (maxWithdraw, maxRedeem; convertToAssets 320k), of
 * waBasUSDC under 80k; a registry pool's `observe([w, 0])` up to 100k; balanceOf, slot0 and the like about 25k. Each
 * weight is well above what was measured, and FLEET_CHUNK_GAS is well under the 50M eth_call gas cap op-geth nodes run
 * with by default: a merged chunk never starves its last calls of gas (an inner call out of gas fails like a revert,
 * and `allowFailure` would hide it).
 */
export const FLEET_READ_GAS = 60_000n
export const FLEET_VAULT_READ_GAS = 600_000n
export const FLEET_POOL_OBSERVE_GAS = 200_000n
export const FLEET_CHUNK_GAS = 20_000_000n

const VAULT_HEAVY = new Set(['maxWithdraw(address)', 'maxDeposit(address)', 'maxRedeem(address)', 'convertToAssets(uint256)', 'totalAssets()'].map((s) => toFunctionSelector(s)))
const POOL_OBSERVE = toFunctionSelector('observe(uint32[])')

/** The gas a read is counted at, by its selector. */
export function fleetReadGas(data: Hex): bigint {
  const sel = data.slice(0, 10).toLowerCase()
  if (VAULT_HEAVY.has(sel as Hex)) return FLEET_VAULT_READ_GAS
  if (sel === POOL_OBSERVE) return FLEET_POOL_OBSERVE_GAS
  return FLEET_READ_GAS
}

/** What one merged aggregate3 carries: the provider limits of an account's own batch, and a gas budget. */
export const FLEET_CHUNK_LIMITS: ChunkLimits = { maxCalls: BATCH_MAX_CALLS, maxBytes: BATCH_MAX_BYTES, maxGas: FLEET_CHUNK_GAS, gasOf: fleetReadGas }

type Waiting = { who: number; reads: readonly Read<unknown>[]; resolve: (s: Settled<unknown>[]) => void; reject: (e: unknown) => void }

/**
 * The batches of several participants (the pools, each account), run together. A batch waits until every participant
 * still reading is waiting on one too (or has finished): then all of them go out as one set of aggregate3 requests, in
 * participant order, and each gets its own results back. A participant that never batches again leaves, so the others
 * never wait on it. The order of the merged calls depends only on who is in the wave, never on timing.
 */
export class MergedRounds {
  private live: number
  private wave: Waiting[] = []
  private readonly left = new Set<number>()
  private aborted: unknown = null
  /** aggregate3 requests sent, and merged batches (waves). */
  requests = 0
  waves = 0

  constructor(
    private readonly client: PublicClient,
    private readonly multicall3: Address,
    private readonly blockNumber: bigint,
    participants: number,
    private readonly limits: ChunkLimits = FLEET_CHUNK_LIMITS,
  ) {
    this.live = participants
  }

  submit(who: number, reads: readonly Read<unknown>[]): Promise<Settled<unknown>[]> {
    if (this.aborted !== null) return Promise.reject(this.aborted)
    if (this.left.has(who)) return Promise.reject(new Error(`participant ${who} already left`))
    if (this.wave.some((w) => w.who === who)) return Promise.reject(new Error(`participant ${who} is already waiting`))
    if (reads.length === 0) return Promise.resolve([])
    return new Promise((resolve, reject) => {
      this.wave.push({ who, reads, resolve, reject })
      this.check()
    })
  }

  /** The fleet observation was given up: every batch waiting, and any later one, fails with `e`. */
  abort(e: unknown): void {
    if (this.aborted !== null) return
    this.aborted = e
    const wave = this.wave
    this.wave = []
    for (const w of wave) w.reject(e)
  }

  leave(who: number): void {
    if (this.left.has(who)) return
    this.left.add(who)
    this.live--
    this.check()
  }

  private check(): void {
    if (this.wave.length === 0 || this.wave.length < this.live) return
    const wave = this.wave.sort((a, b) => a.who - b.who)
    this.wave = []
    const all = wave.flatMap((w) => w.reads)
    this.waves++
    this.requests += chunkCalls(all, this.limits).length
    aggregateReads(this.client, this.multicall3, this.blockNumber, all, this.limits).then(
      (settled) => {
        let at = 0
        for (const w of wave) {
          w.resolve(settled.slice(at, at + w.reads.length))
          at += w.reads.length
        }
      },
      (e) => {
        for (const w of wave) w.reject(e)
      },
    )
  }
}

export type FleetAccount = { key: string; input: ObserveInput }
export type FleetOutcome = { ok: true; observation: Observation } | { ok: false; error: unknown }
export type FleetObservation = { anchor: ObservationAnchor; results: Map<string, FleetOutcome>; waves: number; aggregates: number }

export type FleetOptions = {
  /** The code check: the fleet's own (createDeployedChecker), never shared with the engines' observe. */
  deployed?: ReturnType<typeof createDeployedChecker>
  limits?: ChunkLimits
  /** The whole observation is given up after this long (OBS_RPC_UNAVAILABLE): nothing of it is applied. Default FLEET_OBSERVE_TIMEOUT_MS. */
  timeoutMs?: number
}

/** otto/mamoru#534 (gate r1): no fleet observation outlives this; its engines then observe on their own. */
export const FLEET_OBSERVE_TIMEOUT_MS = 45_000

/**
 * Every account of `accounts` at `anchor` (its block and safe block, already read and agreed). The accounts' reads are
 * `readAccountAt`'s, with their Multicall3 rounds merged (MergedRounds) and the pool state read once per window. After
 * every account's reads the anchor's block hash is read once: a changed hash fails the whole tick (OBS_BLOCK_INCONSISTENT)
 * and nothing of any account is applied. Otherwise each account that read whole is finished (its first-batch reads
 * applied, its history cursor moved) and gets its Observation; one whose reads failed gets its error, as its own
 * `observe` would have thrown it.
 */
export async function observeFleet(client: PublicClient, anchor: ObservationAnchor, accounts: readonly FleetAccount[], opts: FleetOptions = {}): Promise<FleetObservation> {
  const n = anchor.block.number
  const deployed = opts.deployed ?? createDeployedChecker()
  // Merged: the accounts of the anchor's chain that batch through the first one's Multicall3 (gate r1: only those are
  // participants of the merged rounds and share the pool reads; any other account reads alone, never waited on).
  const multicall3 = accounts.length ? observeMulticall3(accounts[0]!.input) : null
  const merges = (input: ObserveInput) => multicall3 !== null && input.chainId === anchor.chainId && observeMulticall3(input) === multicall3
  const merged = accounts.map((a) => merges(a.input))
  const participants = merged.filter(Boolean).length
  const rounds = multicall3 && participants > 0 ? new MergedRounds(client, multicall3, n, participants + 1, opts.limits) : null
  const at = (b: bigint) => {
    if (b !== n) throw new Error(`fleet batch at block ${b}, anchor is ${n}`)
    return b
  }
  const mergedBatch = (who: number) => (b: bigint) => new Batch(client, multicall3, at(b), (reads) => rounds!.submit(who, reads))

  let timer: ReturnType<typeof setTimeout> | undefined
  let gaveUp = false
  const timeoutMs = opts.timeoutMs ?? FLEET_OBSERVE_TIMEOUT_MS
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      gaveUp = true
      const e = new ReasonError('OBS_RPC_UNAVAILABLE', `fleet observation at block ${n} gave up after ${timeoutMs} ms`)
      rounds?.abort(e)
      reject(e)
    }, timeoutMs)
  })
  timeout.catch(() => {})

  const run = async (): Promise<FleetObservation> => {
    // The pools, once per distinct window (and TVL reads), in the first merged round.
    const pools = poolStateCache(64)
    const builders = new Map<string, () => Promise<PoolObs[]>>()
    if (rounds) {
      const poolBatch = mergedBatch(0)(n)
      for (const [i, { input }] of accounts.entries()) {
        if (!merged[i]) continue
        const key = poolStateKey(anchor.chainId, anchor.block, input)
        if (!builders.has(key)) builders.set(key, poolStateReads(poolBatch, client, n, input))
      }
      const poolsRan = poolBatch.run()
      void poolsRan.then(
        () => rounds.leave(0),
        () => rounds.leave(0),
      )
      for (const [key, build] of builders) {
        const p = poolsRan.then(build)
        p.catch(() => {})
        pools.set(key, p)
      }
    }

    const reads = await Promise.allSettled(
      accounts.map(async ({ input }, i): Promise<AccountRead> => {
        const who = i + 1
        try {
          if (input.chainId !== anchor.chainId) throw new ReasonError('OBS_CHAIN_MISMATCH', `fleet anchor is chain ${anchor.chainId}, engine is ${input.chainId}`)
          if (!merged[i]) {
            const own = observeMulticall3(input)
            return await readAccountAt(client, { ...input, poolCache: undefined }, anchor, { batch: (b) => new Batch(client, own, at(b)), deployed })
          }
          return await readAccountAt(client, { ...input, poolCache: pools }, anchor, { batch: mergedBatch(who), deployed })
        } finally {
          if (merged[i]) rounds?.leave(who)
        }
      }),
    )
    const discardAll = () => {
      for (const r of reads) if (r.status === 'fulfilled') r.value.discard()
    }
    if (gaveUp) {
      discardAll()
      throw new ReasonError('OBS_RPC_UNAVAILABLE', `fleet observation at block ${n} gave up`)
    }
    const again = await client.getBlock({ blockNumber: n })
    if (again.hash !== anchor.block.hash) {
      discardAll()
      throw new ReasonError('OBS_BLOCK_INCONSISTENT', `block ${n} changed hash during the fleet observation`)
    }
    const results = new Map<string, FleetOutcome>()
    for (const [i, r] of reads.entries()) {
      // Given up meanwhile: nothing more is applied (what was is the caller's to drop: it gets no results).
      if (gaveUp) throw new ReasonError('OBS_RPC_UNAVAILABLE', `fleet observation at block ${n} gave up`)
      const key = accounts[i]!.key
      if (r.status === 'rejected') {
        results.set(key, { ok: false, error: r.reason })
        continue
      }
      try {
        results.set(key, { ok: true, observation: await r.value.finish() })
      } catch (error) {
        results.set(key, { ok: false, error })
      }
    }
    return { anchor, results, waves: rounds?.waves ?? 0, aggregates: rounds?.requests ?? 0 }
  }
  try {
    return await Promise.race([run(), timeout])
  } finally {
    clearTimeout(timer)
  }
}

/** A copy of a history cursor that shares nothing with it: the fleet tick in shadow reads on it, never on the engine's. */
export function cloneHistoryCursor(c: HistoryCursor): HistoryCursor {
  return {
    fromBlock: c.fromBlock,
    through: c.through,
    hash: c.hash,
    ids: new Set(c.ids),
    events: c.events.map((e) => ({ ...e })),
    backfill: c.backfill ? { ids: new Set(c.backfill.ids), through: c.backfill.through, hash: c.backfill.hash, events: c.backfill.events.map((e) => ({ ...e })) } : (c.backfill ?? null),
  }
}

export function cloneDepositsCursor(c: DepositsCursor): DepositsCursor {
  return { after: c.after, through: c.through, hash: c.hash, deposits: c.deposits.map((d) => ({ ...d })) }
}

/** JSON of an observation's value with every key sorted and bigints marked, so two equal values print the same. */
export function stableJson(v: unknown): string {
  const norm = (x: unknown): unknown => {
    if (typeof x === 'bigint') return `${x}n`
    if (x instanceof Set) return [...x].map(norm)
    if (x instanceof Map) return [...x.entries()].map(([k, y]) => [norm(k), norm(y)])
    if (Array.isArray(x)) return x.map(norm)
    if (x && typeof x === 'object') return Object.fromEntries(Object.keys(x as object).sort().map((k) => [k, norm((x as Record<string, unknown>)[k])]))
    return x
  }
  return JSON.stringify(norm(v)) ?? 'undefined'
}

/** The top-level fields of two observations whose values differ (a field only one of them has counts). */
export function observationDiff(a: Observation, b: Observation): string[] {
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()
  return keys.filter((k) => stableJson((a as Record<string, unknown>)[k]) !== stableJson((b as Record<string, unknown>)[k]))
}
