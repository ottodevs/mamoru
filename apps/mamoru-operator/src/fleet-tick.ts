// otto/mamoru#534 (chain-data spec, step 3a): the fleet tick. Once per review period, one anchor per chain (a recent block
// two trusted keyed providers of different operators report with the same hash), and every due engine observed at it in
// one fleet observation (@mamoru/rpc observeFleet: headers once, pools once, the engines' Multicall3 rounds merged, the
// hash checked again once).
//
// MAMORU_FLEET_TICK (Base only; any other chain is never touched):
// - off (default): nothing runs.
// - shadow: the engines observe and decide exactly as before. Each period the tick arms; the next engine observation made
//   by an engine not compared in this rotation becomes the anchor (both providers must agree on its hash), every engine's
//   last inputs are observed at it, and the sampled engine's own observation is diffed field by field against the fleet's.
//   It reads on copies of the engines' cursors and never applies anything to an engine. Nothing seen in two minutes: the
//   tick anchors at the head, to measure its cost only.
// - on: each period the tick anchors, triggers every due engine's review, and the engines that reach their observation
//   within FLEET_GATHER_MS get it from one fleet observation at the anchor instead of reading their own (decide and
//   execute run as before; execution keeps its own fresh reads). Anything else (no agreed anchor, a failed tick, a review
//   that comes late or follows up) observes on its own, as before.
//
// Its reads go through the proxy as the `fleet` component (rpc-usage.json, /metrics rpc.byComponent).
import { formatBlock, type PublicClient, type RpcBlock } from 'viem'
import { ReasonError, secondsToBlocks } from '@mamoru/domain'
import type { Observation } from '@mamoru/decide'
import { FLEET_OBSERVE_TIMEOUT_MS, cloneDepositsCursor, cloneHistoryCursor, createDeployedChecker, observationDiff, observeFleet, stableJson, type ObservationAnchor, type ObserveInput } from '@mamoru/rpc'
import { FLEET_ANCHOR_METHOD } from './rpc-proxy.ts'

export type FleetTickMode = 'off' | 'shadow' | 'on'

/** MAMORU_FLEET_TICK=off|shadow|on; unset or anything else: off. */
export function fleetTickModeFromEnv(env: Record<string, string | undefined> = process.env): FleetTickMode {
  const v = (env.MAMORU_FLEET_TICK ?? '').trim().toLowerCase()
  return v === 'shadow' || v === 'on' ? v : 'off'
}

/** Shadow: how long an armed tick waits for an engine observation to anchor at before it anchors at the head. */
export const FLEET_ARM_WAIT_MS = 120_000
/** On: how long the tick waits for the engines it triggered to reach their observation. */
export const FLEET_GATHER_MS = 15_000
/** How far under the head the anchor is taken (in the chain's blocks, secondsToBlocks), so the second provider has it too. */
export const FLEET_ANCHOR_SECONDS_BEHIND = 4
/** The first mismatch of each field is logged once an hour at most. */
const MISMATCH_LOG_MS = 3_600_000

export type FleetAnchorAnswer = { agree: boolean; number: bigint; block: ObservationAnchor['block'] | null }
/** The anchor at `number` (shadow: an engine's block) or at the head less `lag` blocks. Throws when no anchor can be read. */
export type FleetAnchorRead = (number?: bigint, lag?: number) => Promise<FleetAnchorAnswer>

/** The proxy's FLEET_ANCHOR_METHOD through `client`. */
export function proxyAnchor(client: PublicClient): FleetAnchorRead {
  return async (number, lag) => {
    const r = (await client.request({ method: FLEET_ANCHOR_METHOD as never, params: [number === undefined ? { lag: lag ?? 0 } : { number: `0x${number.toString(16)}` }] as never })) as { agree: boolean; number: string; block: RpcBlock | null }
    const block = r.block ? formatBlock(r.block) : null
    return { agree: r.agree === true, number: BigInt(r.number), block: block && block.number !== null && block.hash !== null ? { number: block.number, hash: block.hash, timestamp: block.timestamp, baseFeePerGas: block.baseFeePerGas } : null }
  }
}

export type FleetTickStats = {
  mode: FleetTickMode
  /** Periods the tick ran (armed, in shadow). */
  ticks: number
  /** Anchors both providers agreed on. */
  anchors: number
  /** Anchors they did not agree on (or, in shadow, that were not the sampled engine's block): no fleet observation. */
  anchorDisagree: number
  /** Anchors that could not be read (a provider failing or behind). */
  anchorFailed: number
  /** Fleet observations that failed as a whole (the block changed hash during them, a provider error). */
  failedTicks: number
  /** Accounts observed at an anchor, and those whose reads failed. */
  observations: number
  failed: number
  /** Shadow: engine observations diffed against the fleet's at the same block hash, and the fields that differed. */
  compared: number
  mismatches: Record<string, number>
  /** On: engines served from the fleet tick, and those that observed on their own. */
  served: number
  /** RPC requests the fleet's client made (before the proxy's caches). */
  requests: number
  /** Merged aggregate3 requests and the merged rounds (waves) they went out in. */
  aggregates: number
  waves: number
  lastAnchor: { number: string; at: string; accounts: number } | null
}

export type FleetTickConfig = {
  mode: Exclude<FleetTickMode, 'off'>
  chainId: number
  /** The fleet's own client (the proxy's `fleet` path). */
  client: PublicClient
  periodMs: number
  /** Default: the proxy's anchor method through `client`. */
  anchor?: FleetAnchorRead
  /** How many requests `client` has made so far (a counting transport); absent: not counted. */
  requestCount?: () => number
  now?: () => number
  log?: (line: string) => void
  /** The whole fleet observation is given up after this long; default FLEET_OBSERVE_TIMEOUT_MS. */
  observeTimeoutMs?: number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (t: unknown) => void
}

type Noted = { input: ObserveInput; obs: Observation; at: number }
type Joined = { input: ObserveInput; resolve: (o: Observation | null) => void; reject: (e: unknown) => void }
type Gathering = { expected: Set<string>; joined: Map<string, Joined>; done: () => void }

/**
 * The engine's observation input as the shadow tick reads it again: its cursors copied (the fleet reads and moves the
 * copies only), its sessions as the engine's observation reported them, and its first-batch reads added but never applied.
 */
export function shadowInput(input: ObserveInput, obs: Observation): ObserveInput {
  const { poolCache: _ownCache, firstBatch, historyCursor, depositsCursor, ...rest } = input
  return {
    ...rest,
    sessions: obs.sessions,
    ...(firstBatch ? { firstBatch: (batch, n) => void firstBatch(batch, n) } : {}),
    ...(historyCursor ? { historyCursor: cloneHistoryCursor(historyCursor) } : {}),
    ...(depositsCursor ? { depositsCursor: cloneDepositsCursor(depositsCursor) } : {}),
  }
}

export class FleetTick {
  readonly mode: Exclude<FleetTickMode, 'off'>
  private readonly cfg: FleetTickConfig
  private readonly anchorRead: FleetAnchorRead
  private readonly now: () => number
  private readonly log: (line: string) => void
  private readonly deployed = createDeployedChecker()
  private readonly noted = new Map<string, Noted>()
  /** Shadow: accounts compared in this rotation (cleared once every noted account was). */
  private readonly rotation = new Set<string>()
  private readonly mismatchLogged = new Map<string, number>()
  private armedAt: number | null = null
  private running = false
  private gathering: Gathering | null = null
  private timer: unknown = null
  private armTimer: unknown = null
  private stopped = false
  private hooks: { due: () => string[]; kick: (key: string) => void } | null = null
  readonly stats: FleetTickStats

  constructor(cfg: FleetTickConfig) {
    this.cfg = { setTimer: (fn, ms) => setTimeout(fn, ms), clearTimer: (t) => clearTimeout(t as ReturnType<typeof setTimeout>), ...cfg }
    this.mode = cfg.mode
    this.anchorRead = cfg.anchor ?? proxyAnchor(cfg.client)
    this.now = cfg.now ?? Date.now
    this.log = cfg.log ?? ((l) => console.log(l))
    this.stats = { mode: cfg.mode, ticks: 0, anchors: 0, anchorDisagree: 0, anchorFailed: 0, failedTicks: 0, observations: 0, failed: 0, compared: 0, mismatches: {}, served: 0, requests: 0, aggregates: 0, waves: 0, lastAnchor: null }
  }

  /** On: which engines are due this period, and how to start one's review now. */
  attach(hooks: { due: () => string[]; kick: (key: string) => void }): void {
    this.hooks = hooks
  }

  /** Ticks at every multiple of the period (wall clock), from the next one. */
  start(): void {
    this.stopped = false
    const set = this.cfg.setTimer!
    const schedule = () => {
      if (this.stopped) return
      const p = this.cfg.periodMs
      const wait = p - (this.now() % p)
      this.timer = set(() => {
        void this.tick().finally(schedule)
      }, wait)
    }
    schedule()
  }

  stop(): void {
    this.stopped = true
    const clear = this.cfg.clearTimer!
    if (this.timer) clear(this.timer)
    if (this.armTimer) clear(this.armTimer)
    this.timer = this.armTimer = null
    this.gathering?.done()
  }

  /** The engine of `key` stopped: its inputs are dropped. */
  forget(key: string): void {
    this.noted.delete(key)
    this.rotation.delete(key)
  }

  metrics(): FleetTickStats {
    return { ...this.stats, mismatches: { ...this.stats.mismatches } }
  }

  /** One period: in shadow it arms (the next engine observation anchors it); on, it observes every due engine. */
  async tick(): Promise<void> {
    this.stats.ticks++
    if (this.mode === 'on') return this.onTick()
    this.armedAt = this.now()
    const set = this.cfg.setTimer!
    if (this.armTimer) this.cfg.clearTimer!(this.armTimer)
    this.armTimer = set(() => {
      this.armTimer = null
      if (this.armedAt !== null && !this.running) void this.shadowRun(null)
    }, FLEET_ARM_WAIT_MS)
  }

  /**
   * Shadow: an engine's own observation (what `observe` returned) and the input it was made from. Kept as the engine's
   * inputs for the next fleet observations; while armed, the first one from an engine not compared in this rotation
   * anchors the fleet observation that is diffed against it.
   */
  noteEngineObservation(key: string, obs: Observation, input: ObserveInput): void {
    if (this.mode !== 'shadow' || obs.chainId !== this.cfg.chainId) return
    try {
      this.noted.set(key, { input: shadowInput(input, obs), obs, at: this.now() })
    } catch (e) {
      this.log(`[fleet] ${key} inputs not kept: ${(e as Error).message?.split('\n')[0]}`)
      return
    }
    if (this.armedAt === null || this.running || this.rotation.has(key)) return
    void this.shadowRun({ key, obs })
  }

  /** Shadow: one fleet observation at `sample`'s block (diffed against it), or at the head (measured only). */
  async shadowRun(sample: { key: string; obs: Observation } | null): Promise<void> {
    if (this.running) return
    this.running = true
    this.armedAt = null
    if (this.armTimer) {
      ;this.cfg.clearTimer!(this.armTimer)
      this.armTimer = null
    }
    const before = this.cfg.requestCount?.() ?? 0
    try {
      const a = await this.agreedAnchor(sample?.obs.block.number)
      if (!a) return
      if (sample && a.hash !== sample.obs.block.hash) {
        this.stats.anchorDisagree++
        this.log(`[fleet] block ${a.number}: the providers agree on another hash than engine ${sample.key} observed`)
        return
      }
      const safe = sample ? sample.obs.safeBlock : await this.safe()
      const accounts = [...this.noted].map(([key, n]) => ({ key, input: n.input }))
      const fleet = await this.observe({ chainId: this.cfg.chainId, block: a, safe }, accounts)
      if (!fleet || !sample) return
      this.rotation.add(sample.key)
      if ([...this.noted.keys()].every((k) => this.rotation.has(k))) this.rotation.clear()
      const r = fleet.get(sample.key)
      if (!r) return
      if (!r.ok) {
        this.log(`[fleet] ${sample.key} not observed at block ${a.number}: ${reasonOf(r.error)}`)
        return
      }
      this.stats.compared++
      for (const field of observationDiff(r.observation, sample.obs)) {
        this.stats.mismatches[field] = (this.stats.mismatches[field] ?? 0) + 1
        const last = this.mismatchLogged.get(field)
        if (last !== undefined && this.now() - last < MISMATCH_LOG_MS) continue
        this.mismatchLogged.set(field, this.now())
        const show = (o: Observation) => stableJson((o as Record<string, unknown>)[field]).slice(0, 400)
        this.log(`[fleet] mismatch ${field} ${sample.key} block ${a.number}: fleet ${show(r.observation)} engine ${show(sample.obs)}`)
      }
    } catch (e) {
      this.log(`[fleet] shadow tick error: ${reasonOf(e)}`)
    } finally {
      this.stats.requests += (this.cfg.requestCount?.() ?? 0) - before
      this.running = false
    }
  }

  /**
   * On: the observation of `key`'s review from this period's fleet observation; null when the engine is to observe on its
   * own (no tick gathering, not one of its engines, already served). A failed read of this account throws its error, as
   * its own observe would have.
   */
  observeFor(key: string, input: ObserveInput): Promise<Observation | null> {
    const g = this.gathering
    if (this.mode !== 'on' || !g || !g.expected.has(key) || g.joined.has(key) || input.chainId !== this.cfg.chainId) return Promise.resolve(null)
    return new Promise((resolve, reject) => {
      g.joined.set(key, { input, resolve, reject })
      if (g.joined.size >= g.expected.size) g.done()
    })
  }

  private async onTick(): Promise<void> {
    if (this.running || !this.hooks) return
    this.running = true
    const before = this.cfg.requestCount?.() ?? 0
    let g: Gathering | null = null
    try {
      const a = await this.agreedAnchor(undefined, Number(secondsToBlocks(this.cfg.chainId, FLEET_ANCHOR_SECONDS_BEHIND)))
      if (!a) return
      const safe = await this.safe()
      const due = this.hooks.due()
      if (due.length === 0) return
      let done!: () => void
      const gathered = new Promise<void>((r) => (done = r))
      g = { expected: new Set(due), joined: new Map(), done }
      this.gathering = g
      for (const key of due) {
        try {
          this.hooks.kick(key)
        } catch (e) {
          this.log(`[fleet] ${key} review not started: ${reasonOf(e)}`)
        }
      }
      const timer = this.cfg.setTimer!(() => g!.done(), FLEET_GATHER_MS)
      await gathered
      ;this.cfg.clearTimer!(timer)
      this.gathering = null
      const joined = [...g.joined]
      if (joined.length === 0) return
      // Gate r1: the fleet reads and moves copies of the engines' cursors; an engine's own are set from them only when it is
      // served. A tick given up (or still reading after its timeout) can never touch what the engine then reads on its own.
      const copies = new Map(joined.map(([key, j]) => [key, { ...j.input, ...(j.input.historyCursor ? { historyCursor: cloneHistoryCursor(j.input.historyCursor) } : {}), ...(j.input.depositsCursor ? { depositsCursor: cloneDepositsCursor(j.input.depositsCursor) } : {}) }]))
      const fleet = await this.observe({ chainId: this.cfg.chainId, block: a, safe }, [...copies].map(([key, input]) => ({ key, input })))
      for (const [key, j] of joined) {
        const r = fleet?.get(key)
        if (!r) j.resolve(null)
        else if (r.ok) {
          this.stats.served++
          const c = copies.get(key)!
          if (j.input.historyCursor && c.historyCursor) Object.assign(j.input.historyCursor, c.historyCursor)
          if (j.input.depositsCursor && c.depositsCursor) Object.assign(j.input.depositsCursor, c.depositsCursor)
          j.resolve(r.observation)
        }
        // The account's own reason (a log range not served, a stale view): its review reports it, as after its own observe.
        else if (r.error instanceof ReasonError) j.reject(r.error)
        // Anything else (a merged request the provider refused, a transport error) is the tick's, not the account's: the
        // engine observes on its own, as before.
        else j.resolve(null)
      }
      g.joined.clear()
    } catch (e) {
      this.log(`[fleet] tick error: ${reasonOf(e)}`)
    } finally {
      if (g) {
        // Whoever is still waiting observes on its own.
        for (const j of g.joined.values()) j.resolve(null)
        if (this.gathering === g) this.gathering = null
      }
      this.stats.requests += (this.cfg.requestCount?.() ?? 0) - before
      this.running = false
    }
  }

  /** The anchor both providers agree on (at `number`, or the head less the lag), counted; null when there is none. */
  private async agreedAnchor(number?: bigint, lag?: number): Promise<ObservationAnchor['block'] | null> {
    let a: FleetAnchorAnswer
    try {
      a = await this.anchorRead(number, lag)
    } catch (e) {
      this.stats.anchorFailed++
      this.log(`[fleet] no anchor${number !== undefined ? ` at block ${number}` : ''}: ${reasonOf(e)}`)
      return null
    }
    if (!a.agree || !a.block) {
      this.stats.anchorDisagree++
      this.log(`[fleet] block ${a.number}: the trusted providers report different hashes, no fleet observation this period`)
      return null
    }
    this.stats.anchors++
    return a.block
  }

  private async safe(): Promise<ObservationAnchor['safe']> {
    const b = await this.cfg.client.getBlock({ blockTag: 'safe' })
    return { number: b.number, hash: b.hash }
  }

  /** observeFleet, counted; null when it failed as a whole. */
  private async observe(anchor: ObservationAnchor, accounts: { key: string; input: ObserveInput }[]) {
    if (accounts.length === 0) return null
    try {
      const fleet = await observeFleet(this.cfg.client, anchor, accounts, { deployed: this.deployed, timeoutMs: this.cfg.observeTimeoutMs ?? FLEET_OBSERVE_TIMEOUT_MS })
      let ok = 0
      for (const r of fleet.results.values()) if (r.ok) ok++
      this.stats.observations += ok
      this.stats.failed += fleet.results.size - ok
      this.stats.aggregates += fleet.aggregates
      this.stats.waves += fleet.waves
      this.stats.lastAnchor = { number: anchor.block.number.toString(), at: new Date(this.now()).toISOString(), accounts: accounts.length }
      return fleet.results
    } catch (e) {
      this.stats.failedTicks++
      this.log(`[fleet] observation at block ${anchor.block.number} failed: ${reasonOf(e)}`)
      return null
    }
  }
}

function reasonOf(e: unknown): string {
  if (e instanceof ReasonError) return `${e.code}${e.detail ? ` ${e.detail}` : ''}`
  return String((e as Error)?.message ?? e).split('\n')[0]!.slice(0, 200)
}
