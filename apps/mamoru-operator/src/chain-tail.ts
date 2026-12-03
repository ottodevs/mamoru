// otto/mamoru#500: the chain tail. One loop per process and chain reads, near the head, the logs every loop of the
// operator asks the proxy for (deposits, reconcile, snapshot, the engine and its review), from Envio's HyperRPC instead
// of the keyed providers.
//
// What it reads is learned from the requests themselves: every eth_getLogs the proxy is sent names a selection
// (addresses and topics); the tail keeps the ones asked within SELECTION_TTL_MS and reads them all on each tick, merged
// into one filter per shape (which topic positions it constrains). One tick: the source's latest block, then in one round
// trip the header of the block after the cursor and the logs of every filter over [cursor + 1, head].
//
// Reorgs: the cursor is (number, hash). The block after it must name it as parent; when it does not, the tail steps back
// over the blocks it kept, asking the source each one's hash, to the last one that still stands, drops what is above and
// reads it again. Every log of a read must carry the hash its block has in that same read.
//
// Trust: Envio says what changed and when; a keyed provider says how it is. Once a minute a block the tail kept at or
// below the safe block is asked of the keyed providers (the proxy's own path): another hash stops the tail for good and
// every read goes back to the providers. In `on` mode the proxy also checks every log it serves against its transaction's
// receipt on a keyed provider (rare: our own accounts' events), and compares a share of answers with the providers.
//
// Modes (MAMORU_CHAIN_TAIL): off (default, nothing runs), shadow (the tail runs and its answers are compared with the
// providers' for every covered request; callers still get the providers'), on (covered requests are answered here).
// A failure of the source (403 without access to HyperRPC, 429, timeouts) only stops the tail from advancing: a request
// it does not cover goes to the providers as before.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { sameLogs, type RpcLog, type Selection } from './hypersync.ts'

type Env = Record<string, string | undefined>

export type TailMode = 'off' | 'shadow' | 'on'

/** HyperRPC per chain (Base, Monad). The token goes in the Authorization header, never in the URL. */
export const HYPERRPC_URLS: Readonly<Record<number, string>> = {
  8453: 'https://8453.rpc.hypersync.xyz',
  143: 'https://143.rpc.hypersync.xyz',
}
export const HYPERRPC_LABEL = 'hyperrpc'

/** Tick period by chain (Base makes a block every 2 s, Monad every 0.4 s); a request a few blocks ahead catches the tail up. */
export const TAIL_PERIOD_MS: Readonly<Record<number, number>> = { 8453: 12_000, 143: 6_000 }
/** Blocks kept behind the cursor by chain: about four hours on each. */
export const TAIL_WINDOW_BLOCKS: Readonly<Record<number, bigint>> = { 8453: 7_200n, 143: 36_000n }
/** How often a kept block at or below the safe block is checked against a keyed provider. */
export const WITNESS_MS = 60_000
/** In `on` mode, nothing is answered when the last successful witness is older than this. */
export const WITNESS_STALE_MS = 3 * WITNESS_MS
/** A selection not asked for this long is no longer read. */
export const SELECTION_TTL_MS = 2 * 60 * 60_000
/** Selections read at most (the oldest asked goes first). */
export const MAX_SELECTIONS = 256
/** Logs kept at most; past it the oldest blocks go and the window starts later. */
export const MAX_LOGS = 100_000
/** A saved cursor older than this is not resumed (the tail starts at the head). */
export const RESUME_MS = 30 * 60_000
/** Blocks one read spans at most (a restart's gap is read in steps). */
export const MAX_READ_BLOCKS = 5_000n
/** Kept blocks asked again, newest first, before a reorg is called too deep and the tail starts over. */
export const ROLLBACK_PROBES = 8
/** Without progress this long, ops is paged once (the reads it would serve are back on the providers). */
export const STALE_ALERT_MS = 5 * 60_000
/** After a refusal of the token (401/403), the source is asked again this much later. */
export const ACCESS_RETRY_MS = 10 * 60_000
/** After a 429 without a time to wait. */
export const RATE_PAUSE_MS = 60_000
/** A tick that started less than this ago is not started again to catch up for a request. */
const CATCH_UP_GAP_MS = 1_000
const PERSIST_MS = 30_000
const REQUEST_MS = 10_000

export type Header = { number: bigint; hash: string; parentHash: string }

export type TailErrorKind = 'access' | 'rate' | 'timeout' | 'http' | 'answer' | 'limit' | 'unserved'
export class TailError extends Error {
  constructor(
    readonly kind: TailErrorKind,
    message: string,
    readonly status?: number,
    readonly waitMs?: number,
  ) {
    super(message)
  }
}

/**
 * Where the tail reads from. HyperRPC now; HyperSync's `get` (hypersync.ts) can implement the same three calls later
 * (one /query with every selection, its rollback_guard giving the parent hash).
 */
export interface TailTransport {
  readonly label: string
  /** The newest block the source has. */
  head(): Promise<Header>
  /** Block `n`, or null when the source does not have it. */
  header(n: bigint): Promise<Header | null>
  /** The logs of every filter over [from, to] (both inclusive) and the headers of `headers`, in one round trip where it can. */
  read(filters: readonly Selection[], from: bigint, to: bigint, headers: readonly bigint[]): Promise<{ logs: RpcLog[]; headers: Map<bigint, Header> }>
}

const HASH = /^0x[0-9a-f]{64}$/
const QTY = /^0x[0-9a-fA-F]+$/
const HEXDATA = /^0x[0-9a-fA-F]*$/
const hex = (n: bigint) => `0x${n.toString(16)}`

/** A block of a JSON-RPC answer as a header, or null when it is not one. */
export function headerOf(b: any): Header | null {
  if (!b || typeof b !== 'object' || typeof b.number !== 'string' || !QTY.test(b.number)) return null
  const hash = typeof b.hash === 'string' ? b.hash.toLowerCase() : ''
  const parentHash = typeof b.parentHash === 'string' ? b.parentHash.toLowerCase() : ''
  if (!HASH.test(hash) || !HASH.test(parentHash)) return null
  return { number: BigInt(b.number), hash, parentHash }
}

/** A log of an eth_getLogs answer, normalised (lower case hex, quantities without leading zeros); throws when it is not one. */
export function logOf(l: any): RpcLog {
  const q = (v: unknown) => {
    if (typeof v !== 'string' || !QTY.test(v)) throw new TailError('answer', 'a log without a number where one belongs')
    return hex(BigInt(v))
  }
  const h = (v: unknown, re = HEXDATA) => {
    if (typeof v !== 'string' || !re.test(v.toLowerCase())) throw new TailError('answer', 'a log without a hex field where one belongs')
    return v.toLowerCase()
  }
  if (!l || typeof l !== 'object') throw new TailError('answer', 'a log that is not an object')
  if (l.removed === true) throw new TailError('answer', 'a removed log')
  if (!Array.isArray(l.topics) || l.topics.length > 4) throw new TailError('answer', 'a log without topics')
  return {
    address: h(l.address),
    topics: l.topics.map((t: unknown) => h(t, HASH)),
    data: h(l.data ?? '0x'),
    blockNumber: q(l.blockNumber),
    blockHash: h(l.blockHash, HASH),
    transactionHash: h(l.transactionHash, HASH),
    transactionIndex: q(l.transactionIndex),
    logIndex: q(l.logIndex),
    removed: false,
    // Deposits date themselves by it when present (deposits.ts), as with a provider that gives it.
    ...(typeof l.blockTimestamp === 'string' && QTY.test(l.blockTimestamp) ? { blockTimestamp: hex(BigInt(l.blockTimestamp)) } : {}),
  }
}

/** Whether `log` is one `sel` selects (eth_getLogs semantics: any of the addresses, at each position any of the topics). */
export function matches(sel: Selection, log: RpcLog): boolean {
  if (sel.address.length && !sel.address.includes(log.address.toLowerCase())) return false
  for (let i = 0; i < sel.topics.length; i++) {
    const want = sel.topics[i]!
    if (!want.length) continue
    const t = log.topics[i]
    if (t === undefined || !want.includes(t.toLowerCase())) return false
  }
  return true
}

/** Whether every log `s` selects is one `big` selects. */
export function covers(big: Selection, s: Selection): boolean {
  if (big.address.length && (!s.address.length || !s.address.every((a) => big.address.includes(a)))) return false
  for (let i = 0; i < big.topics.length; i++) {
    const want = big.topics[i]!
    if (!want.length) continue
    const got = s.topics[i]
    if (!got || !got.length || !got.every((t) => want.includes(t))) return false
  }
  return true
}

const keyOf = (s: Selection) => JSON.stringify([[...s.address].sort(), s.topics.map((t) => [...t].sort())])

/**
 * The filters one tick reads for these selections: those another one covers are left out, the rest merged by shape
 * (which topic positions they constrain), each position the union of theirs. A merged filter may select more than any
 * selection did; what the tail keeps and answers is filtered again by each selection exactly.
 */
export function filtersOf(selections: readonly Selection[]): Selection[] {
  const uniq = [...new Map(selections.map((s) => [keyOf(s), s])).values()]
  const kept = uniq.filter((s, i) => !uniq.some((o, j) => j !== i && covers(o, s) && !(covers(s, o) && j > i)))
  const byShape = new Map<string, Selection>()
  for (const s of kept) {
    const shape = `${s.address.length > 0}:${[0, 1, 2, 3].map((i) => ((s.topics[i]?.length ?? 0) > 0 ? 1 : 0)).join('')}`
    const m = byShape.get(shape)
    if (!m) {
      byShape.set(shape, { address: [...s.address], topics: s.topics.map((t) => [...t]) })
      continue
    }
    for (const a of s.address) if (!m.address.includes(a)) m.address.push(a)
    s.topics.forEach((t, i) => {
      for (const x of t) if (!m.topics[i]!.includes(x)) m.topics[i]!.push(x)
    })
  }
  return [...byShape.values()]
}

const byChainOrder = (a: RpcLog, b: RpcLog) => {
  const [x, y] = [BigInt(a.blockNumber), BigInt(b.blockNumber)]
  return x === y ? Number(BigInt(a.logIndex) - BigInt(b.logIndex)) : x < y ? -1 : 1
}

// ---- HyperRPC ------------------------------------------------------------------------------------------------

export type HyperRpcOptions = {
  url: string
  token: string
  fetch?: (url: string, init: RequestInit) => Promise<Response>
  timeoutMs?: number
  /** Every call sent (a batch counts each of its calls), by method. */
  onRequest?: (method: string, calls: number) => void
  /** Every failed round trip, by its first method. */
  onError?: (method: string, kind: TailErrorKind) => void
}

/** The tail's transport over HyperRPC: JSON-RPC, the token as a Bearer header, header and log reads batched. */
export function hyperRpcTransport(o: HyperRpcOptions): TailTransport {
  const send = o.fetch ?? fetch
  let id = 0
  async function call(batch: { method: string; params: unknown[] }[]): Promise<any[]> {
    const body = batch.map((c) => ({ jsonrpc: '2.0', id: ++id, method: c.method, params: c.params }))
    const counts = new Map<string, number>()
    for (const c of batch) counts.set(c.method, (counts.get(c.method) ?? 0) + 1)
    for (const [m, n] of counts) o.onRequest?.(m, n)
    const fail = (e: TailError): never => {
      o.onError?.(batch[0]!.method, e.kind)
      throw e
    }
    let res: Response
    try {
      res = await send(o.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${o.token}` },
        body: JSON.stringify(body.length === 1 ? body[0] : body),
        signal: AbortSignal.timeout(o.timeoutMs ?? REQUEST_MS),
      })
    } catch (e) {
      const name = (e as Error)?.name
      return fail(name === 'TimeoutError' || name === 'AbortError' ? new TailError('timeout', 'HyperRPC did not answer in time') : new TailError('http', 'HyperRPC could not be reached'))
    }
    if (res.status === 401 || res.status === 403) return fail(new TailError('access', `HyperRPC refused the token (HTTP ${res.status})`, res.status))
    if (res.status === 429) {
      const wait = Number(res.headers?.get?.('retry-after'))
      return fail(new TailError('rate', 'HyperRPC refused for rate', 429, Number.isFinite(wait) && wait > 0 && wait <= 3_600 ? wait * 1_000 : undefined))
    }
    if (!res.ok) return fail(new TailError('http', `HyperRPC answered HTTP ${res.status}`, res.status))
    let j: any
    try {
      j = await res.json()
    } catch {
      return fail(new TailError('answer', 'HyperRPC answered no JSON'))
    }
    const list = Array.isArray(j) ? j : [j]
    const byId = new Map<number, any>(list.filter((x) => x && typeof x === 'object').map((x) => [x.id, x]))
    return body.map((b) => {
      const r = byId.get(b.id)
      if (!r) return fail(new TailError('answer', 'HyperRPC left a call of the batch unanswered'))
      if (r.error) {
        const msg = String(r.error?.message ?? '')
        const code = r.error?.code
        if (/more than \d+ logs|response size/i.test(msg)) return fail(new TailError('limit', 'HyperRPC: too many logs for one read'))
        if (code === -32601) return fail(new TailError('unserved', `HyperRPC does not serve ${b.method}`))
        return fail(new TailError('answer', `HyperRPC refused ${b.method} (${typeof code === 'number' ? code : '?'})`))
      }
      return r.result
    })
  }
  const header = (b: unknown, what: string): Header => {
    const h = headerOf(b)
    if (!h) throw new TailError('answer', `HyperRPC answered no header for ${what}`)
    return h
  }
  return {
    label: HYPERRPC_LABEL,
    async head() {
      const [b] = await call([{ method: 'eth_getBlockByNumber', params: ['latest', false] }])
      return header(b, 'the latest block')
    },
    async header(n) {
      try {
        const [b] = await call([{ method: 'eth_getBlockByNumber', params: [hex(n), false] }])
        return b === null ? null : header(b, `block ${n}`)
      } catch (e) {
        // A block above its head is refused (-32602), not answered null: the source does not have it.
        if (e instanceof TailError && e.kind === 'answer' && /\(-32602\)/.test(e.message)) return null
        throw e
      }
    },
    async read(filters, from, to, headers) {
      const calls = [
        ...headers.map((n) => ({ method: 'eth_getBlockByNumber', params: [hex(n), false] })),
        ...filters.map((f) => ({ method: 'eth_getLogs', params: [{ fromBlock: hex(from), toBlock: hex(to), ...(f.address.length ? { address: f.address } : {}), topics: f.topics.map((t) => (t.length ? t : null)) }] })),
      ]
      if (!calls.length) return { logs: [], headers: new Map() }
      const out = await call(calls)
      const got = new Map<bigint, Header>()
      headers.forEach((n, i) => {
        const h = header(out[i], `block ${n}`)
        if (h.number !== n) throw new TailError('answer', `HyperRPC answered block ${h.number} for ${n}`)
        got.set(n, h)
      })
      const logs: RpcLog[] = []
      for (const r of out.slice(headers.length)) {
        if (!Array.isArray(r)) throw new TailError('answer', 'HyperRPC answered logs that are not a list')
        for (const l of r) logs.push(logOf(l))
      }
      return { logs, headers: got }
    },
  }
}

// ---- the saved cursor ----------------------------------------------------------------------------------------

export type SavedTail = { v: 1; chainId: number; number: string; hash: string; savedAt: number; selections: { address: string[]; topics: string[][]; lastAsked: number }[] }

export interface TailStore {
  load(): SavedTail | null
  save(s: SavedTail): void
}

const isHexList = (xs: unknown): xs is string[] => Array.isArray(xs) && xs.every((x) => typeof x === 'string' && HEXDATA.test(x))

/** A saved tail as read back, or null when it is not one (a damaged file is never half used). */
export function savedTailOf(j: any): SavedTail | null {
  if (!j || typeof j !== 'object' || j.v !== 1 || !Number.isSafeInteger(j.chainId) || typeof j.number !== 'string' || !/^\d+$/.test(j.number)) return null
  if (typeof j.hash !== 'string' || !HASH.test(j.hash) || typeof j.savedAt !== 'number' || !Number.isFinite(j.savedAt) || !Array.isArray(j.selections)) return null
  const selections: SavedTail['selections'] = []
  for (const s of j.selections) {
    if (!s || !isHexList(s.address) || !Array.isArray(s.topics) || s.topics.length > 4 || !s.topics.every(isHexList) || typeof s.lastAsked !== 'number') return null
    selections.push({ address: s.address.map((a: string) => a.toLowerCase()), topics: s.topics.map((t: string[]) => t.map((x) => x.toLowerCase())), lastAsked: s.lastAsked })
  }
  return { v: 1, chainId: j.chainId, number: j.number, hash: j.hash, savedAt: j.savedAt, selections }
}

/** The tail's cursor and selections in a file of the state dir, written atomically (tmp file + rename). */
export function fileTailStore(path: string): TailStore {
  return {
    load() {
      try {
        return existsSync(path) ? savedTailOf(JSON.parse(readFileSync(path, 'utf8'))) : null
      } catch {
        return null
      }
    },
    save(s) {
      try {
        mkdirSync(dirname(path), { recursive: true })
        const tmp = `${path}.tmp`
        writeFileSync(tmp, JSON.stringify(s), { mode: 0o600 })
        renameSync(tmp, path)
      } catch (e) {
        console.error(`[tail] could not save the cursor: ${(e as Error)?.name ?? 'error'}`)
      }
    },
  }
}

// ---- the tail ------------------------------------------------------------------------------------------------

export type TailState = 'starting' | 'running' | 'rate' | 'no_access' | 'error' | 'stopped'
export type Uncovered = 'not_running' | 'ahead' | 'before' | 'filter' | 'unwitnessed'

export type TailStats = {
  chainId: number
  mode: TailMode
  source: string
  state: TailState
  stoppedReason: string | null
  cursor: string | null
  head: string | null
  lagBlocks: number | null
  sinceProgressMs: number | null
  windowStart: string | null
  selections: number
  filters: number
  blocksKept: number
  logsKept: number
  ticks: number
  reads: number
  errors: Record<TailErrorKind, number>
  reorgs: number
  reorgDepthMax: number
  restarts: number
  resumed: number
  inconsistent: number
  backfills: number
  witness: { ok: number; mismatch: number; skipped: number; lastAt: number | null }
  served: { requests: number; logs: number }
  uncovered: Record<Uncovered, number>
  shadow: { match: number; mismatch: number }
  spot: { match: number; mismatch: number }
  receipts: { ok: number; mismatch: number; missing: number }
}

export type TailOptions = {
  chainId: number
  mode: Exclude<TailMode, 'off'>
  transport: TailTransport
  /** The keyed providers, through the proxy: a block's hash, and the safe block. */
  keyed: { hash(n: bigint): Promise<string | null>; safe(): Promise<bigint | null> }
  periodMs?: number
  windowBlocks?: bigint
  store?: TailStore | null
  now?: () => number
  witnessMs?: number
  selectionTtlMs?: number
  maxSelections?: number
  maxLogs?: number
  resumeMs?: number
  /** Name in log lines (`chain`, `monad`). */
  name?: string
}

/**
 * A selection the tail reads. `readFrom`: the first block a tick read it from (null until one did). When it was asked
 * for blocks before that which the window holds, those are backfilled from `fillFrom`, `filledTo` being the last block
 * read so far. `since`: the first block it is covered from, set only once everything from there to the cursor was read.
 */
type Learned = { sel: Selection; since: bigint | null; askFrom: bigint; lastAsked: number; readFrom: bigint | null; fillFrom: bigint | null; filledTo: bigint | null }
const unread = { since: null, readFrom: null, fillFrom: null, filledTo: null }
/** A kept block: its hash, the logs kept of it, and whether its hash came from a header read with the parent chain (`anchor`), not only from a log. */
type Kept = { hash: string; logs: RpcLog[]; anchor: boolean }

export class ChainTail {
  readonly mode: Exclude<TailMode, 'off'>
  private readonly now: () => number
  private readonly name: string
  private state: TailState = 'starting'
  private stoppedReason: string | null = null
  private cursor: { n: bigint; hash: string } | null = null
  private start: bigint | null = null
  private readonly blocks = new Map<bigint, Kept>()
  private logsKept = 0
  private readonly learned = new Map<string, Learned>()
  private readonly witnessed = new Set<bigint>()
  private witnessedOnce = false
  private witnessOkAt = 0
  private safeSeen: bigint | null = null
  private head: bigint | null = null
  private inflight: Promise<void> | null = null
  private lastTickAt = 0
  private progressAt: number
  private pausedUntil = 0
  private lastWitnessAt = 0
  private lastPersistAt = 0
  private staleAlerted = false
  private accessLogged = false
  private timer: ReturnType<typeof setInterval> | null = null
  private mismatchLogged = 0
  private readonly st = {
    ticks: 0,
    reads: 0,
    errors: { access: 0, rate: 0, timeout: 0, http: 0, answer: 0, limit: 0, unserved: 0 } as Record<TailErrorKind, number>,
    reorgs: 0,
    reorgDepthMax: 0,
    restarts: 0,
    resumed: 0,
    inconsistent: 0,
    backfills: 0,
    witness: { ok: 0, mismatch: 0, skipped: 0, lastAt: null as number | null },
    served: { requests: 0, logs: 0 },
    uncovered: { not_running: 0, ahead: 0, before: 0, filter: 0, unwitnessed: 0 } as Record<Uncovered, number>,
    shadow: { match: 0, mismatch: 0 },
    spot: { match: 0, mismatch: 0 },
    receipts: { ok: 0, mismatch: 0, missing: 0 },
  }

  constructor(private readonly o: TailOptions) {
    this.mode = o.mode
    this.now = o.now ?? Date.now
    this.name = /^[a-z0-9_-]{1,24}$/i.test(o.name ?? '') ? o.name! : 'chain'
    this.progressAt = this.now()
  }

  private get windowBlocks(): bigint {
    return this.o.windowBlocks ?? TAIL_WINDOW_BLOCKS[this.o.chainId] ?? 7_200n
  }

  /** Starts the loop (one tick every periodMs). */
  run(): void {
    if (this.timer) return
    const period = this.o.periodMs ?? TAIL_PERIOD_MS[this.o.chainId] ?? 8_000
    this.timer = setInterval(() => void this.tick(), period)
    ;(this.timer as { unref?: () => void }).unref?.()
    void this.tick()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    this.persist(true)
  }

  /** A selection a request asked for, from block `from`: read from the next tick on (with what the window holds of it). */
  learn(sel: Selection, from: bigint): void {
    if (!sel.address.length) return
    const k = keyOf(sel)
    const now = this.now()
    const e = this.learned.get(k)
    if (e) {
      e.lastAsked = now
      return
    }
    if (this.learned.size >= (this.o.maxSelections ?? MAX_SELECTIONS)) {
      let oldest: string | null = null
      let at = Number.POSITIVE_INFINITY
      for (const [key, l] of this.learned) if (l.lastAsked < at) [oldest, at] = [key, l.lastAsked]
      if (oldest !== null) this.learned.delete(oldest)
    }
    this.learned.set(k, { sel, askFrom: from, lastAsked: now, ...unread })
  }

  /** One tick; a tick already running is joined, not doubled. */
  tick(): Promise<void> {
    if (this.inflight) return this.inflight
    this.inflight = this.step().finally(() => {
      this.inflight = null
    })
    return this.inflight
  }

  private async step(): Promise<void> {
    if (this.state === 'stopped') return
    const now = this.now()
    if (now < this.pausedUntil) return this.checkStale(now)
    this.lastTickAt = now
    this.st.ticks++
    try {
      this.expire(now)
      if (!this.cursor) await this.begin()
      else {
        await this.backfill()
        await this.advance()
      }
      await this.maybeWitness()
      // A witness that found another hash stopped the tail during this tick.
      const state = this.state as TailState
      if (state !== 'stopped') {
        if (state === 'no_access') console.log(`[tail] ${this.name}: ${this.o.transport.label} answers again`)
        this.state = 'running'
        this.accessLogged = false
      }
      this.persist(false)
    } catch (e) {
      this.failed(e)
    }
    this.checkStale(this.now())
  }

  private failed(e: unknown): void {
    const kind: TailErrorKind = e instanceof TailError ? e.kind : 'http'
    this.st.errors[kind]++
    const now = this.now()
    if (kind === 'access') {
      this.state = 'no_access'
      this.pausedUntil = now + ACCESS_RETRY_MS
      if (!this.accessLogged) console.error(`[tail] ${this.name}: ${this.o.transport.label} refused the token (${(e as TailError).status ?? '?'}): enable ${this.o.transport.label} for it; log reads stay on the RPC providers`)
      this.accessLogged = true
    } else if (kind === 'rate') {
      this.state = 'rate'
      this.pausedUntil = now + ((e as TailError).waitMs ?? RATE_PAUSE_MS)
      console.log(`[tail] ${this.name}: ${this.o.transport.label} refused for rate; paused`)
    } else {
      this.state = 'error'
      if (process.env.MAMORU_RPC_LOG) console.log(`[tail] ${this.name}: ${e instanceof TailError ? e.message : 'read failed'}`)
    }
  }

  private checkStale(now: number): void {
    const stale = now - this.progressAt
    if (!this.staleAlerted && stale >= STALE_ALERT_MS) {
      this.staleAlerted = true
      console.error(`[alert] chain tail ${this.name}: no progress for ${Math.round(stale / 60_000)} min (${this.state}${this.stoppedReason ? `: ${this.stoppedReason}` : ''}); log reads are back on the RPC providers`)
    }
  }

  private progressed(): void {
    if (this.staleAlerted) console.error(`[tail] ${this.name}: progressing again after ${Math.round((this.now() - this.progressAt) / 1000)} s`)
    this.staleAlerted = false
    this.progressAt = this.now()
  }

  private expire(now: number): void {
    const ttl = this.o.selectionTtlMs ?? SELECTION_TTL_MS
    for (const [k, l] of this.learned) if (now - l.lastAsked > ttl) this.learned.delete(k)
  }

  /** The first tick: the saved cursor when it still stands and is recent, else the head. */
  private async begin(): Promise<void> {
    const saved = this.o.store?.load() ?? null
    const now = this.now()
    if (saved && saved.chainId === this.o.chainId && now - saved.savedAt <= (this.o.resumeMs ?? RESUME_MS) && now >= saved.savedAt) {
      const n = BigInt(saved.number)
      const head = await this.o.transport.head()
      const h = head.number >= n && head.number - n <= this.windowBlocks ? (head.number === n ? head : await this.o.transport.header(n)) : null
      if (h && h.hash === saved.hash) {
        this.cursor = { n, hash: h.hash }
        this.start = n + 1n
        this.blocks.set(n, { hash: h.hash, logs: [], anchor: true })
        for (const s of saved.selections) {
          const sel = { address: s.address, topics: s.topics }
          this.learned.set(keyOf(sel), { sel, askFrom: n + 1n, lastAsked: Math.min(s.lastAsked, now), since: n + 1n, readFrom: n + 1n, fillFrom: null, filledTo: null })
        }
        this.st.resumed++
        console.log(`[tail] ${this.name}: resumed at block ${n} with ${saved.selections.length} selections`)
        this.progressed()
        return this.advance()
      }
    }
    const head = await this.o.transport.head()
    this.cursor = { n: head.number, hash: head.hash }
    this.start = head.number + 1n
    this.head = head.number
    this.blocks.set(head.number, { hash: head.hash, logs: [], anchor: true })
    for (const l of this.learned.values()) Object.assign(l, unread)
    if (saved && this.st.restarts === 0) for (const s of saved.selections) this.learn({ address: s.address, topics: s.topics }, head.number + 1n)
    this.progressed()
  }

  private active(): Learned[] {
    return [...this.learned.values()]
  }

  /**
   * Selections asked for blocks the window holds before the tick that first read them: those blocks, read in steps
   * (blocks the tail keeps must agree). A selection is covered from `fillFrom` only once every block up to the one
   * before `readFrom` was read; a read cut short (the source's log limit) keeps what it read and goes on from there.
   */
  private async backfill(): Promise<void> {
    const c = this.cursor!
    const pending = this.active().filter((l) => l.since === null && l.fillFrom !== null && l.readFrom !== null)
    if (!pending.length) return
    const from = pending.reduce((m, l) => (l.filledTo! + 1n < m ? l.filledTo! + 1n : m), c.n + 1n)
    let to = pending.reduce((m, l) => (l.readFrom! - 1n > m ? l.readFrom! - 1n : m), from - 1n)
    if (to > c.n) to = c.n
    if (to - from + 1n > MAX_READ_BLOCKS) to = from + MAX_READ_BLOCKS - 1n
    if (to < from) return
    // The cursor's header in the same read: the view the backfill read must still hold the block the tail is on, so every
    // block it read is an ancestor of the chain the tail holds. Otherwise the next advance finds the reorg first.
    const r = await this.readSplit(filtersOf(pending.map((l) => l.sel)), from, to, [], null, [c.n])
    if (r.headers.get(c.n)?.hash !== c.hash) {
      this.st.inconsistent++
      return
    }
    for (const l of r.logs) {
      const k = this.blocks.get(BigInt(l.blockNumber))
      if (k && k.hash !== l.blockHash) {
        this.st.inconsistent++
        return
      }
    }
    // Only what was read: [from, r.to].
    this.keep(r.logs.filter((l) => BigInt(l.blockNumber) >= from && BigInt(l.blockNumber) <= r.to), new Map(), pending.map((l) => l.sel))
    for (const l of pending) {
      // `from` is the lowest next block of them all: each one's own next block up to r.to was read.
      if (r.to > l.filledTo!) l.filledTo = r.to
      if (l.filledTo! >= l.readFrom! - 1n) {
        l.since = l.fillFrom
        this.st.backfills++
      }
    }
  }

  /** The first tick that reads a selection: covered from there, or backfilled first when it was asked for earlier blocks the window holds. */
  private firstRead(l: Learned, at: bigint): void {
    l.readFrom = at
    const start = this.start!
    const fill = l.askFrom < start ? start : l.askFrom
    if (fill < at && at - fill <= this.windowBlocks) {
      l.fillFrom = fill
      l.filledTo = fill - 1n
    } else l.since = at
  }

  /** Reads `filters` over [from, to] in one batch; past the source's log limit, over the first half (then the rest next tick). */
  private async readSplit(filters: readonly Selection[], from: bigint, to: bigint, headers: readonly bigint[], known: bigint | null = null, fixed: readonly bigint[] = []): Promise<{ logs: RpcLog[]; headers: Map<bigint, Header>; to: bigint }> {
    let end = to
    for (;;) {
      try {
        this.st.reads++
        // With headers asked (an advance), the block a read ends at too, unless its header is `known` (the head).
        const need = [...new Set([...headers.filter((n) => n <= end), ...(headers.length && end !== known ? [end] : []), ...fixed])]
        const r = await this.o.transport.read(filters, from, end, need)
        return { ...r, to: end }
      } catch (e) {
        if (!(e instanceof TailError) || e.kind !== 'limit' || end <= from) throw e
        end = from + (end - from) / 2n
      }
    }
  }

  private async advance(): Promise<void> {
    const c = this.cursor!
    const head = await this.o.transport.head()
    this.head = head.number
    if (head.number < c.n) return
    if (head.number === c.n) {
      if (head.hash !== c.hash) await this.rollback()
      else this.progressed()
      return
    }
    const want = head.number - c.n > MAX_READ_BLOCKS ? c.n + MAX_READ_BLOCKS : head.number
    const all = this.active()
    const filters = filtersOf(all.map((l) => l.sel))
    // The block after the cursor names its parent; the block a read ends at gives the next cursor. The head is known.
    const r = await this.readSplit(filters, c.n + 1n, want, want === c.n + 1n && want === head.number ? [] : [c.n + 1n], head.number)
    const to = r.to
    const headers = r.headers
    if (to === head.number) headers.set(to, head)
    const first = headers.get(c.n + 1n)
    const last = headers.get(to)
    if (!first || !last) throw new TailError('answer', 'a read without the headers it asked for')
    if (first.parentHash !== c.hash) return this.rollback()
    // One read, one view of the chain: every log carries the hash its block has in it.
    const seen = new Map<bigint, string>([...headers].map(([n, h]) => [n, h.hash]))
    for (const l of r.logs) {
      const b = BigInt(l.blockNumber)
      if (b < c.n + 1n || b > to) throw new TailError('answer', 'a log outside the range read')
      const h = seen.get(b)
      if (h !== undefined && h !== l.blockHash) {
        this.st.inconsistent++
        return
      }
      seen.set(b, l.blockHash)
    }
    this.keep(r.logs, headers, all.map((l) => l.sel))
    for (const l of all) if (l.readFrom === null) this.firstRead(l, c.n + 1n)
    this.cursor = { n: to, hash: last.hash }
    this.evict()
    this.progressed()
  }

  /** Keeps the logs some selection asks for, and the headers read, by block. */
  private keep(logs: readonly RpcLog[], headers: Map<bigint, Header>, sels: readonly Selection[]): void {
    for (const [n, h] of headers) {
      const k = this.blocks.get(n)
      if (!k) this.blocks.set(n, { hash: h.hash, logs: [], anchor: true })
      else if (k.hash === h.hash) k.anchor = true
    }
    for (const l of logs) {
      if (!sels.some((s) => matches(s, l))) continue
      const n = BigInt(l.blockNumber)
      let k = this.blocks.get(n)
      if (!k) this.blocks.set(n, (k = { hash: l.blockHash, logs: [], anchor: false }))
      if (k.logs.some((x) => x.logIndex === l.logIndex)) continue
      k.logs.push(l)
      this.logsKept++
    }
  }

  private evict(): void {
    const c = this.cursor!
    const min = c.n - this.windowBlocks + 1n
    const nums = [...this.blocks.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    let cut = -1n
    for (const n of nums) {
      const over = this.logsKept > (this.o.maxLogs ?? MAX_LOGS)
      if (n >= min && !over) break
      if (n === c.n) break
      this.logsKept -= this.blocks.get(n)!.logs.length
      this.blocks.delete(n)
      this.witnessed.delete(n)
      cut = n
    }
    if (cut >= 0n && this.start! <= cut) this.start = cut + 1n
  }

  /** The block the cursor was on is gone: back to the newest kept block that still stands, or start over. */
  private async rollback(): Promise<void> {
    this.st.reorgs++
    const c = this.cursor!
    // Only blocks whose hash a header gave with the parent chain: a hash learnt from a log alone (a backfill) is no ancestor.
    const kept = [...this.blocks.entries()].filter(([n, k]) => n < c.n && k.anchor).map(([n]) => n).sort((a, b) => (a > b ? -1 : a < b ? 1 : 0))
    for (const [i, m] of kept.slice(0, ROLLBACK_PROBES).entries()) {
      const h = await this.o.transport.header(m)
      if (h && h.hash === this.blocks.get(m)!.hash) {
        for (const n of [...this.blocks.keys()]) {
          if (n <= m) continue
          this.logsKept -= this.blocks.get(n)!.logs.length
          this.blocks.delete(n)
          this.witnessed.delete(n)
        }
        this.cursor = { n: m, hash: h.hash }
        const depth = Number(c.n - m)
        if (depth > this.st.reorgDepthMax) this.st.reorgDepthMax = depth
        console.log(`[tail] ${this.name}: reorg, back from block ${c.n} to ${m} after ${i + 1} header reads`)
        return
      }
    }
    console.log(`[tail] ${this.name}: reorg deeper than the ${Math.min(kept.length, ROLLBACK_PROBES)} newest kept blocks below ${c.n}: starting over at the head`)
    this.restart()
  }

  /** Drops everything kept: the next tick starts at the head, every selection read from there. */
  private restart(): void {
    this.st.restarts++
    this.blocks.clear()
    this.witnessed.clear()
    this.logsKept = 0
    this.cursor = null
    this.start = null
    this.witnessedOnce = false
    for (const l of this.learned.values()) Object.assign(l, unread)
  }

  private async maybeWitness(): Promise<void> {
    const now = this.now()
    // Until a first block was witnessed (nothing is answered in `on` mode before), every tick tries; then once a minute.
    if (this.witnessedOnce && now - this.lastWitnessAt < (this.o.witnessMs ?? WITNESS_MS)) return
    this.lastWitnessAt = now
    const safe = await this.o.keyed.safe().catch(() => null)
    if (safe !== null && (this.safeSeen === null || safe > this.safeSeen)) this.safeSeen = safe
    const under = safe === null ? [] : [...this.blocks.keys()].filter((n) => n <= safe && !this.witnessed.has(n)).sort((a, b) => (a > b ? -1 : a < b ? 1 : 0))
    // The newest kept block under safe, and up to two that hold logs.
    const pick = [...new Set([...under.slice(0, 1), ...under.filter((n) => this.blocks.get(n)!.logs.length > 0).slice(0, 2)])]
    if (!pick.length) {
      this.st.witness.skipped++
      return
    }
    for (const n of pick) {
      const kh = await this.o.keyed.hash(n).catch(() => null)
      if (kh === null) {
        this.st.witness.skipped++
        continue
      }
      const mine = this.blocks.get(n)?.hash
      if (mine === undefined) continue
      if (kh.toLowerCase() !== mine) {
        this.st.witness.mismatch++
        this.halt(`block ${n} has another hash on the keyed providers`)
        return
      }
      this.witnessed.add(n)
      this.witnessedOnce = true
      this.witnessOkAt = now
      this.st.witness.ok++
      this.st.witness.lastAt = now
    }
  }

  /** Stops the tail for good (until the process restarts): every read goes to the providers. */
  halt(reason: string): void {
    if (this.state === 'stopped') return
    this.state = 'stopped'
    this.stoppedReason = reason
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    console.error(`[alert] chain tail ${this.name} stopped: ${reason}; log reads are back on the RPC providers`)
  }

  /** The highest safe block a keyed provider reported to the witness, or null. */
  keyedSafe(): bigint | null {
    return this.safeSeen
  }

  /** Whether the tail is stopped for good. */
  stopped(): boolean {
    return this.state === 'stopped'
  }

  /**
   * The logs `sel` selects over [from, to], as the tail holds them, or why it cannot answer: the range or the selection
   * is not covered (from the block the tail first read it at, to the cursor), or in `on` mode no kept block was
   * witnessed by a keyed provider yet.
   */
  answer(sel: Selection, from: bigint, to: bigint, count = true): RpcLog[] | Uncovered {
    const why = this.uncovered(sel, from, to)
    if (why) {
      if (count) this.st.uncovered[why]++
      return why
    }
    const out: RpcLog[] = []
    for (const [n, k] of this.blocks) if (n >= from && n <= to) for (const l of k.logs) if (matches(sel, l)) out.push(l)
    return out.sort(byChainOrder)
  }

  private uncovered(sel: Selection, from: bigint, to: bigint): Uncovered | null {
    // Only while the source answers and the tail moves: a tail that stopped advancing (403, 429, errors) answers nothing.
    const now = this.now()
    const period = this.o.periodMs ?? TAIL_PERIOD_MS[this.o.chainId] ?? 8_000
    if (this.state !== 'running' || !this.cursor || this.start === null || now - this.progressAt > Math.max(3 * period, 60_000)) return 'not_running'
    if (to > this.cursor.n) return 'ahead'
    if (from < this.start) return 'before'
    if (!this.active().some((l) => l.since !== null && l.since <= from && covers(l.sel, sel))) return 'filter'
    // In `on` mode, a keyed provider witnessed a kept block recently (the last WITNESS_STALE_MS).
    if (this.mode === 'on' && (!this.witnessedOnce || now - this.witnessOkAt > WITNESS_STALE_MS)) return 'unwitnessed'
    return null
  }

  /** Whether a request ending at `to` is a little ahead of the cursor (worth a tick to catch up). */
  near(to: bigint): boolean {
    return !!this.cursor && to > this.cursor.n && to - this.cursor.n <= 64n && this.state !== 'stopped' && this.now() >= this.pausedUntil
  }

  /** A tick now (or the one running) when the last started more than a second ago; waits at most `waitMs`. */
  async catchUp(waitMs: number): Promise<void> {
    if (!this.inflight && this.now() - this.lastTickAt < CATCH_UP_GAP_MS) return
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([this.tick(), new Promise<void>((r) => (timer = setTimeout(r, waitMs)))])
    if (timer) clearTimeout(timer)
  }

  /** Shadow mode: the providers' answer to a request, compared with the tail's when it covers it. */
  compare(sel: Selection, from: bigint, to: bigint, providers: readonly unknown[], component: string): void {
    const mine = this.answer(sel, from, to)
    if (typeof mine === 'string') return
    if (sameLogs(mine, providers)) {
      this.st.shadow.match++
      return
    }
    this.st.shadow.mismatch++
    if (this.mismatchLogged++ < 20 || this.mismatchLogged % 100 === 0) console.warn(`[tail] ${this.name} shadow: ${component} blocks ${from} to ${to}: the tail has ${mine.length} logs, the providers ${providers.length}`)
  }

  noteServed(logs: number): void {
    this.st.served.requests++
    this.st.served.logs += logs
  }

  noteSpot(same: boolean): void {
    if (same) this.st.spot.match++
    else this.st.spot.mismatch++
  }

  noteReceipts(r: 'ok' | 'mismatch' | 'missing'): void {
    this.st.receipts[r]++
  }

  private persist(force: boolean): void {
    const store = this.o.store
    if (!store || !this.cursor) return
    const now = this.now()
    if (!force && now - this.lastPersistAt < PERSIST_MS) return
    this.lastPersistAt = now
    store.save({
      v: 1,
      chainId: this.o.chainId,
      number: this.cursor.n.toString(),
      hash: this.cursor.hash,
      savedAt: now,
      selections: this.active().map((l) => ({ address: l.sel.address, topics: l.sel.topics, lastAsked: l.lastAsked })),
    })
  }

  stats(): TailStats {
    const now = this.now()
    return {
      chainId: this.o.chainId,
      mode: this.mode,
      source: this.o.transport.label,
      state: this.state,
      stoppedReason: this.stoppedReason,
      cursor: this.cursor ? this.cursor.n.toString() : null,
      head: this.head === null ? null : this.head.toString(),
      lagBlocks: this.cursor && this.head !== null ? Number(this.head - this.cursor.n) : null,
      sinceProgressMs: now - this.progressAt,
      windowStart: this.start === null ? null : this.start.toString(),
      selections: this.learned.size,
      filters: filtersOf(this.active().map((l) => l.sel)).length,
      blocksKept: this.blocks.size,
      logsKept: this.logsKept,
      ...structuredClone(this.st),
    }
  }
}

/** A log's identity for the receipt check: its transaction, block, positions and every field it carries, its time aside. */
const receiptKey = (l: RpcLog) => [l.transactionHash, l.blockHash, l.blockNumber, l.transactionIndex, l.logIndex, l.address, l.topics.join(','), l.data].join('|')

export type ReceiptCheck = { result: 'ok' | 'mismatch' | 'missing'; logs: RpcLog[] }

/**
 * Whether every log a tail answer holds is in its transaction's receipt on a keyed provider: same block (number and
 * hash), same transaction index, same position, address, topics and data. A block time the log carries must be the one
 * the receipt gives; a receipt that gives none leaves it unchecked, and the log is answered without it (the caller
 * dates it as it would a provider's log without one). One receipt per transaction with a log not checked yet; `checked`
 * holds each log already found (every field and its checked time, so another log of the same transaction is checked on
 * its own), and only where `cacheable` (at or below the safe block). `missing`: a receipt the keyed provider does not have yet (then the providers answer the request).
 */
export async function receiptsAgree(logs: readonly RpcLog[], receiptOf: (tx: string) => Promise<any>, checked: Set<string>, cacheable: (l: RpcLog) => boolean = () => true): Promise<ReceiptCheck> {
  const out: RpcLog[] = []
  const strip = (l: RpcLog): RpcLog => {
    const { blockTimestamp: _, ...rest } = l
    return rest
  }
  const todo = new Map<string, RpcLog[]>()
  for (const l of logs) {
    const k = receiptKey(l)
    if (cacheable(l) && l.blockTimestamp !== undefined && checked.has(`${k}|${l.blockTimestamp}`)) out.push(l)
    else if (cacheable(l) && checked.has(`${k}|`)) out.push(strip(l))
    else todo.set(l.transactionHash, [...(todo.get(l.transactionHash) ?? []), l])
  }
  for (const [tx, ls] of todo) {
    const r = await receiptOf(tx)
    if (!r || typeof r !== 'object') return { result: 'missing', logs: [] }
    if (!Array.isArray(r.logs)) return { result: 'mismatch', logs: [] }
    // Each receipt log by its identity, with the block time the receipt gives (null: none).
    const theirs = new Map<string, string | null>()
    for (const x of r.logs) {
      try {
        const y = logOf({
          ...x,
          transactionHash: x.transactionHash ?? r.transactionHash ?? tx,
          blockHash: x.blockHash ?? r.blockHash,
          blockNumber: x.blockNumber ?? r.blockNumber,
          transactionIndex: x.transactionIndex ?? r.transactionIndex,
          blockTimestamp: x.blockTimestamp ?? r.blockTimestamp,
          removed: false,
        })
        theirs.set(receiptKey(y), y.blockTimestamp ?? null)
      } catch {}
    }
    for (const l of ls) {
      const k = receiptKey(l)
      if (!theirs.has(k)) return { result: 'mismatch', logs: [] }
      const t = theirs.get(k)!
      if (l.blockTimestamp !== undefined && t !== null && t !== l.blockTimestamp) return { result: 'mismatch', logs: [] }
      const kept = l.blockTimestamp !== undefined && t !== null ? l : strip(l)
      out.push(kept)
      // Only a log at or below the safe block is kept as checked: above it, a reorg can still orphan it.
      if (!cacheable(l)) continue
      checked.add(`${k}|${kept.blockTimestamp ?? ''}`)
      if (checked.size > 4_096) checked.delete(checked.values().next().value as string)
    }
  }
  return { result: 'ok', logs: out.sort(byChainOrder) }
}

// ---- configuration -------------------------------------------------------------------------------------------

/** MAMORU_CHAIN_TAIL: off (default), shadow or on. Anything else is off, said once. */
export function tailModeFromEnv(env: Env = process.env): TailMode {
  const v = (env.MAMORU_CHAIN_TAIL ?? '').trim().toLowerCase()
  if (v === 'shadow' || v === 'on') return v
  if (v !== '' && v !== 'off') console.error(`[tail] MAMORU_CHAIN_TAIL=${v.replace(/[^a-z0-9]/g, '').slice(0, 12)} is not off, shadow or on: off`)
  return 'off'
}

export type ChainTailConfig = {
  mode: Exclude<TailMode, 'off'>
  transport: TailTransport
  periodMs: number
  windowBlocks: bigint
  /** In `on` mode, the share of answers also read from the providers and compared. */
  spot: number
  store: TailStore | null
}

const whole = (v: string | undefined, lo: number, hi: number): number | null => {
  const n = Number(v)
  return v !== undefined && v.trim() !== '' && Number.isInteger(n) && n >= lo && n <= hi ? n : null
}

/**
 * The tail for this chain, or null: MAMORU_CHAIN_TAIL off, no HyperRPC for the chain, or no token (ENVIO_HYPERRPC_TOKEN,
 * else ENVIO_API_TOKEN). MAMORU_CHAIN_TAIL_MS sets the tick (1 to 60 s), MAMORU_CHAIN_TAIL_WINDOW_BLOCKS the window,
 * MAMORU_CHAIN_TAIL_SPOT the compared share in `on` mode (0 to 1, default 0.05). Read when the operator boots.
 */
export function chainTailFromEnv(chainId: number, statePath: string | null, hooks: Pick<HyperRpcOptions, 'onRequest' | 'onError' | 'fetch'> = {}, env: Env = process.env): ChainTailConfig | null {
  const mode = tailModeFromEnv(env)
  if (mode === 'off') return null
  const url = HYPERRPC_URLS[chainId]
  if (!url) return null
  const token = env.ENVIO_HYPERRPC_TOKEN?.trim() || env.ENVIO_API_TOKEN?.trim()
  if (!token) {
    console.error(`[tail] MAMORU_CHAIN_TAIL=${mode} without ENVIO_HYPERRPC_TOKEN or ENVIO_API_TOKEN: off`)
    return null
  }
  const spot = Number(env.MAMORU_CHAIN_TAIL_SPOT)
  const window = whole(env.MAMORU_CHAIN_TAIL_WINDOW_BLOCKS, 64, 1_000_000)
  return {
    mode,
    transport: hyperRpcTransport({ url, token, ...hooks }),
    periodMs: whole(env.MAMORU_CHAIN_TAIL_MS, 1_000, 60_000) ?? TAIL_PERIOD_MS[chainId] ?? 8_000,
    windowBlocks: window !== null ? BigInt(window) : (TAIL_WINDOW_BLOCKS[chainId] ?? 7_200n),
    spot: env.MAMORU_CHAIN_TAIL_SPOT !== undefined && env.MAMORU_CHAIN_TAIL_SPOT.trim() !== '' && Number.isFinite(spot) && spot >= 0 && spot <= 1 ? spot : 0.05,
    store: statePath ? fileTailStore(statePath) : null,
  }
}
