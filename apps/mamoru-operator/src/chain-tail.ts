// otto/mamoru#500: the chain tail. One loop per process and chain reads, near the head, the logs every loop of the
// operator asks the proxy for (deposits, reconcile, snapshot, the engine and its review), from Envio's HyperRPC instead
// of the keyed providers. Two sources (otto/mamoru#500): HyperRPC (JSON-RPC, below) and HyperSync's `/query`
// (chain-tail-hypersync.ts), chosen per chain by MAMORU_CHAIN_TAIL_SOURCE; HyperSync by default, since the plans sold
// now give a token one product and the current one is refused on HyperRPC.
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
import { chainOf, isChainId, secondsToBlocks } from '@mamoru/domain'
import { ChainJournal, JournalError, journalModeFromEnv, partsOf, type JournalBlock, type JournalSelection } from './chain-journal.ts'
import { DEFAULT_HYPERSYNC_RPM, HYPERSYNC_URLS, LOG_FIELDS, MinuteLimiter, hypersyncDead, markHyperSyncDead, rpmFromEnv, sameLogs, toRpcLog, tokenRefused, waitOf, type RpcLog, type Selection } from './hypersync.ts'

type Env = Record<string, string | undefined>

export type TailMode = 'off' | 'shadow' | 'on'

/** HyperRPC per chain (Base, Monad). The token goes in the Authorization header, never in the URL. */
export const HYPERRPC_URLS: Readonly<Record<number, string>> = {
  8453: 'https://8453.rpc.hypersync.xyz',
  143: 'https://143.rpc.hypersync.xyz',
}
export const HYPERRPC_LABEL = 'hyperrpc'

/**
 * Tick period by chain, a cadence in time (Base makes a block every 0.2 s since 5 Nov 2026, Monad every 0.3 s): each
 * tick reads every block since the last one; a request a few blocks ahead catches the tail up.
 */
export const TAIL_PERIOD_MS: Readonly<Record<number, number>> = { 8453: 12_000, 143: 6_000 }
/**
 * otto/mamoru#461: chain time kept behind the cursor, four hours on each chain, turned into blocks of the chain
 * (tailWindowBlocks). Written as 7,200 Base blocks (four hours at 2 s), which at 200 ms kept 24 minutes: requests for
 * older blocks went back to the providers, and a restart of more than 24 min could not resume.
 */
export const TAIL_WINDOW_SECONDS = 4 * 3_600
/** The window in blocks of `chainId` (Base 72,000, Monad 48,000); a chain without a descriptor keeps 7,200. */
export function tailWindowBlocks(chainId: number): bigint {
  return isChainId(chainId) ? secondsToBlocks(chainId, TAIL_WINDOW_SECONDS) : 7_200n
}
/** How often a kept block at or below the safe block is checked against a keyed provider. */
export const WITNESS_MS = 60_000
/** In `on` mode, nothing is answered when the last successful witness is older than this. */
export const WITNESS_STALE_MS = 3 * WITNESS_MS
/** A selection not asked for this long is no longer read. */
export const SELECTION_TTL_MS = 2 * 60 * 60_000
/** Selections read at most (the oldest asked goes first). */
export const MAX_SELECTIONS = 256
/** otto/mamoru#547: selections read at most with a journal (each part of a request is one: an account's tokenIds, its Safe). */
export const JOURNAL_MAX_SELECTIONS = 4_096
/**
 * otto/mamoru#547: blocks below the cursor whose headers the journal keeps for a resume's rollback probes, whatever the
 * window's start (after a resume or a rollback under it, the start is above them).
 */
export const JOURNAL_ANCHOR_BLOCKS = 64n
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
/** Backfill reads in a row that a page cuts short of the cursor's header before the backfill is given up. */
export const SHORT_BACKFILLS = 3
/** A tick that started less than this ago is not started again to catch up for a request. */
const CATCH_UP_GAP_MS = 1_000
const PERSIST_MS = 30_000
const REQUEST_MS = 10_000

export type Header = { number: bigint; hash: string; parentHash: string }

/** `budget`: the tail's own share of the token's minute is spent; nothing was sent (the next tick tries again). */
export type TailErrorKind = 'access' | 'rate' | 'timeout' | 'http' | 'answer' | 'limit' | 'unserved' | 'budget'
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

/** What one read gave. `to`: the last block it read in full when the source stopped before the range's end (its
 * archive ends there, or it pages); every log is at or below it and the headers asked up to it are there, its own too. */
export type TailRead = { logs: RpcLog[]; headers: Map<bigint, Header>; to?: bigint }

/** Where the tail reads from: HyperRPC (below) or HyperSync's /query (chain-tail-hypersync.ts). */
export interface TailTransport {
  readonly label: string
  /** The newest block the source has. */
  head(): Promise<Header>
  /** Block `n`, or null when the source does not have it. */
  header(n: bigint): Promise<Header | null>
  /** The logs of every filter over [from, to] (both inclusive) and the headers of `headers`, in one round trip where it can. */
  read(filters: readonly Selection[], from: bigint, to: bigint, headers: readonly bigint[]): Promise<TailRead>
  /** The newest block's number only, where the source gives it for free (HyperSync /height): an advance then asks no head header. */
  height?(): Promise<bigint>
  /**
   * Requests left in the tail's share of the minute, when it has one: now, or `inMs` from now if nothing more is sent. A
   * catch-up or a backfill is only started with one to spare.
   */
  room?(inMs?: number): number
  /** Every header of [from, to] in one view (one request), where the source can: a rollback then asks once. */
  headers?(from: bigint, to: bigint): Promise<Map<bigint, Header>>
  /** Most blocks one read can answer a header outside its range for: a backfill reaches no further back than this from the cursor. */
  readonly span?: bigint
  /**
   * otto/mamoru#547: the logs of every filter over [from, to] with no header (any span, finalized blocks only), as far
   * as one answer goes: `to` is the last block it read in full. Where the source can (HyperSync).
   */
  archive?(filters: readonly Selection[], from: bigint, to: bigint): Promise<{ logs: RpcLog[]; to: bigint }>
  /**
   * otto/mamoru#606: whether the archive's source refused its token (HyperSync dead for it in this process): the fill
   * sends nothing more, not even the keyed finalized read, until a restart.
   */
  archiveDead?(): boolean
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
    // otto/mamoru#606: the token HyperSync refused is the HyperRPC token too: nothing is sent. A bare HyperRPC 403 below
    // does not mark it dead (HyperRPC may simply not be enabled for it); the fallback to HyperSync stays.
    if (hypersyncDead(o.token)) {
      o.onError?.(batch[0]!.method, 'access')
      throw new TailError('access', 'HyperRPC: the token was refused earlier')
    }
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

// ---- HyperSync -----------------------------------------------------------------------------------------------

export const HYPERSYNC_TAIL_LABEL = 'hypersync'
/**
 * Tick period on HyperSync by chain. Envio counts every successful /query (one a tick here) against the token's
 * minute, shared by every process and reader that holds it; /height is free and not counted.
 */
export const TAIL_PERIOD_HYPERSYNC_MS: Readonly<Record<number, number>> = { 8453: 20_000, 143: 20_000 }
/**
 * The tail's own HyperSync requests a minute in one process, apart from the proxy's and the flow-cover backfill's
 * (MAMORU_HYPERSYNC_RPM): three for the ticks at 20 s, one to spare for a catch-up or a rollback probe.
 */
export const TAIL_HYPERSYNC_RPM = 4
/**
 * Requests a minute the token allows (measured 3 Dec 2026: `x-ratelimit-limit: 15000;w=60`, `x-ratelimit-cost: 1000`
 * a request) for both operators together; the tail warns at boot when its share and the process's other one leave the
 * other operator less than its default.
 */
export const TOKEN_RPM = 15
/** Most blocks one /query answers every header of (include_all_blocks): about 1.3 MB of JSON. */
export const ALL_BLOCKS_MAX = 8_000n
const TAIL_MAX_NUM_LOGS = 20_000
const TAIL_BLOCK_FIELDS = ['number', 'hash', 'parent_hash', 'timestamp'] as const

export type HyperSyncTailOptions = {
  url: string
  token: string
  /** The tail's own share of the token's minute. */
  limiter: MinuteLimiter
  /** Paused too when HyperSync refuses for rate: the token's minute is spent for every reader of it. */
  alsoPause?: MinuteLimiter | null
  fetch?: (url: string, init: RequestInit) => Promise<Response>
  timeoutMs?: number
  now?: () => number
  /** Every /query sent (the free /height is not counted), as the JSON-RPC method it stands for. */
  onRequest?: (method: string, calls: number) => void
  /** Every failed round trip. */
  onError?: (method: string, kind: TailErrorKind) => void
}

type HsBlock = Header & { timestamp: bigint | null }
type HsAnswer = { blocks: Map<bigint, HsBlock>; logs: RpcLog[]; next: bigint; archive: bigint | null; guard: { n: bigint; hash: string; first: bigint; firstParent: string } | null }

const numOf = (v: unknown): bigint | null => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? BigInt(v) : typeof v === 'string' && QTY.test(v) ? BigInt(v) : null)
const hashOf = (v: unknown): string | null => (typeof v === 'string' && HASH.test(v.toLowerCase()) ? v.toLowerCase() : null)

/** A /query answer read strictly: blocks and logs of every chunk, next block, archive height and rollback guard. */
function hsAnswerOf(j: any): HsAnswer {
  const chunks = Array.isArray(j?.data) ? j.data : j?.data && typeof j.data === 'object' ? [j.data] : null
  if (!chunks || !chunks.every((c: unknown) => !!c && typeof c === 'object' && !Array.isArray(c))) throw new TailError('answer', 'HyperSync answered no data')
  const blocks = new Map<bigint, HsBlock>()
  const logs: RpcLog[] = []
  for (const c of chunks) {
    if (c.blocks !== undefined && c.blocks !== null) {
      if (!Array.isArray(c.blocks)) throw new TailError('answer', 'HyperSync answered blocks that are not a list')
      for (const b of c.blocks) {
        const n = numOf(b?.number)
        const hash = hashOf(b?.hash)
        const parentHash = hashOf(b?.parent_hash)
        if (n === null || !hash || !parentHash) throw new TailError('answer', 'HyperSync answered a block without its number and hashes')
        const prev = blocks.get(n)
        if (prev && prev.hash !== hash) throw new TailError('answer', `HyperSync answered two hashes for block ${n}`)
        blocks.set(n, { number: n, hash, parentHash, timestamp: numOf(b?.timestamp) })
      }
    }
    if (c.logs === undefined || c.logs === null) continue
    if (!Array.isArray(c.logs)) throw new TailError('answer', 'HyperSync answered logs that are not a list')
    for (const l of c.logs) {
      try {
        logs.push(toRpcLog(l))
      } catch {
        throw new TailError('answer', 'HyperSync answered a log the tail cannot read')
      }
    }
  }
  const next = numOf(j?.next_block)
  if (next === null) throw new TailError('answer', 'HyperSync answered no next block')
  const archive = numOf(j?.archive_height)
  const g = j?.rollback_guard
  let guard: HsAnswer['guard'] = null
  if (g && typeof g === 'object') {
    const [n, hash, first, firstParent] = [numOf(g.block_number), hashOf(g.hash), numOf(g.first_block_number), hashOf(g.first_parent_hash)]
    if (n === null || !hash || first === null || !firstParent) throw new TailError('answer', 'HyperSync answered a rollback guard the tail cannot read')
    guard = { n, hash, first, firstParent }
  }
  return { blocks, logs, next, archive, guard }
}

/**
 * The tail's transport over HyperSync: one POST /query a read (every filter as one log selection, every header of the
 * range with include_all_blocks), the free GET /height for the head's number. A single answer is one view of the chain:
 * each block it gives must name the one before as parent, each log the hash its block has there, and its rollback guard
 * the hashes of the first block's parent and the last block. Every /query takes one request of the tail's own share of
 * the minute first; with none left nothing is sent (`budget`). A 429 pauses that share and `alsoPause` for the time
 * it says (x-ratelimit-reset), or the minute.
 */
export function hyperSyncTailTransport(o: HyperSyncTailOptions): TailTransport {
  const send = o.fetch ?? fetch
  const now = o.now ?? Date.now
  async function http(path: string, method: string, body: unknown | null): Promise<any> {
    // otto/mamoru#606: a token HyperSync refused (here or in the proxy's or the backfill's reads) is not asked again.
    if (hypersyncDead(o.token)) {
      o.onError?.(method, 'access')
      throw new TailError('access', 'HyperSync refused the token earlier')
    }
    if (body !== null) {
      if (!o.limiter.take(now())) throw new TailError('budget', "the tail's HyperSync budget of this minute is spent", undefined, o.limiter.waitMs(now()))
      o.onRequest?.(method, 1)
    }
    const fail = (e: TailError): never => {
      o.onError?.(method, e.kind)
      throw e
    }
    let res: Response
    try {
      res = await send(`${o.url}${path}`, {
        method: body === null ? 'GET' : 'POST',
        headers: { ...(body === null ? {} : { 'content-type': 'application/json' }), authorization: `Bearer ${o.token}` },
        ...(body === null ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(o.timeoutMs ?? REQUEST_MS),
      })
    } catch (e) {
      const name = (e as Error)?.name
      return fail(name === 'TimeoutError' || name === 'AbortError' ? new TailError('timeout', 'HyperSync did not answer in time') : new TailError('http', 'HyperSync could not be reached'))
    }
    if (await tokenRefused(res)) {
      markHyperSyncDead(o.token, res.status, now())
      return fail(new TailError('access', `HyperSync refused the token (HTTP ${res.status})`, res.status))
    }
    if (res.status === 429) {
      const wait = waitOf(res)
      const until = now() + (wait ?? RATE_PAUSE_MS)
      o.limiter.pause(until)
      o.alsoPause?.pause(until)
      return fail(new TailError('rate', 'HyperSync refused for rate', 429, wait ?? undefined))
    }
    if (!res.ok) return fail(new TailError('http', `HyperSync answered HTTP ${res.status}`, res.status))
    try {
      return await res.json()
    } catch {
      return fail(new TailError('answer', 'HyperSync answered no JSON'))
    }
  }
  const query = async (method: string, body: Record<string, unknown>): Promise<HsAnswer> => {
    const j = await http('/query', method, { ...body, include_all_blocks: true, max_num_logs: TAIL_MAX_NUM_LOGS })
    try {
      return hsAnswerOf(j)
    } catch (e) {
      if (e instanceof TailError) o.onError?.(method, e.kind)
      throw e
    }
  }
  /** The last block an answer read in full: before `next`, within the archive and the range asked. */
  const lastOf = (a: HsAnswer, upTo: bigint): bigint => {
    let end = a.next - 1n
    if (a.archive !== null && a.archive < end) end = a.archive
    return end < upTo ? end : upTo
  }
  /**
   * One view, complete: every block of [from, end] is in the answer (include_all_blocks) and names the one before as its
   * parent; every log of the answer is of one of those blocks and carries its hash; the rollback guard, when given,
   * names hashes those blocks have. Anything missing is no answer, never skipped.
   */
  const consistent = (a: HsAnswer, from: bigint, end: bigint): void => {
    for (let n = from; n <= end; n++) {
      const b = a.blocks.get(n)
      if (!b) throw new TailError('answer', `HyperSync answered without block ${n} of the range it read`)
      if (n > from && b.parentHash !== a.blocks.get(n - 1n)!.hash) throw new TailError('answer', `HyperSync answered block ${n} without block ${n - 1n} as its parent`)
    }
    for (const l of a.logs) {
      const n = BigInt(l.blockNumber)
      if (n < from || n > end) continue
      if (a.blocks.get(n)!.hash !== l.blockHash) throw new TailError('answer', `HyperSync answered a log of block ${n} with another hash than the block's`)
    }
    if (a.guard) {
      const inside = (n: bigint) => n >= from && n <= end
      if ((inside(a.guard.n) && a.blocks.get(a.guard.n)!.hash !== a.guard.hash) || (inside(a.guard.first) && a.blocks.get(a.guard.first)!.parentHash !== a.guard.firstParent)) throw new TailError('answer', 'HyperSync answered a rollback guard other than its blocks')
    }
  }
  const header = (b: HsBlock): Header => ({ number: b.number, hash: b.hash, parentHash: b.parentHash })
  const blockFields = { block: TAIL_BLOCK_FIELDS }

  async function height(): Promise<bigint> {
    const j = await http('/height', 'eth_blockNumber', null)
    const h = numOf(j?.height)
    if (h === null) {
      o.onError?.('eth_blockNumber', 'answer')
      throw new TailError('answer', 'HyperSync answered no height')
    }
    return h
  }

  async function headerAt(n: bigint): Promise<Header | null> {
    const got = await headersOf(n, n)
    return got.get(n) ?? null
  }

  /** Every header of [from, to] in one answer; those past where the source's archive ends are left out. */
  async function headersOf(from: bigint, to: bigint): Promise<Map<bigint, Header>> {
    const a = await query('eth_getBlockByNumber', { from_block: Number(from), to_block: Number(to + 1n), field_selection: blockFields })
    const end = lastOf(a, to)
    consistent(a, from, end)
    // A short answer before the archive's end is a page: the source has those blocks, so it is no answer. Without an
    // archive height the blocks past the answer are taken as not there yet (left out, as above the archive).
    if (end < to && a.archive !== null && a.archive > end) throw new TailError('answer', `HyperSync answered headers ${from} to ${end} of ${to}`)
    const out = new Map<bigint, Header>()
    for (let n = from; n <= end; n++) out.set(n, header(a.blocks.get(n)!))
    return out
  }

  return {
    label: HYPERSYNC_TAIL_LABEL,
    room: (inMs = 0) => o.limiter.room(now() + inMs),
    height,
    async head() {
      const h = await height()
      // A few blocks under the height: the query servers may be a block or two behind /height.
      const from = h > 4n ? h - 4n : 0n
      const a = await query('eth_getBlockByNumber', { from_block: Number(from), field_selection: blockFields })
      const end = lastOf(a, h + 64n)
      if (end < from) throw new TailError('answer', 'HyperSync answered no header near its height')
      consistent(a, from, end)
      return header(a.blocks.get(end)!)
    },
    header: headerAt,
    headers: headersOf,
    span: ALL_BLOCKS_MAX - 1_000n,
    archiveDead: () => hypersyncDead(o.token),
    async archive(filters, from, to) {
      if (!filters.length || to < from) return { logs: [], to: from - 1n }
      // No include_all_blocks: the blocks of the logs only, any span; the answer pages at its own limits (next_block).
      const j = await http('/query', 'eth_getLogs', {
        from_block: Number(from),
        to_block: Number(to + 1n),
        logs: filters.map((f) => ({ address: f.address, topics: f.topics })),
        field_selection: { ...blockFields, log: LOG_FIELDS },
        max_num_logs: TAIL_MAX_NUM_LOGS,
      })
      let a: HsAnswer
      try {
        a = hsAnswerOf(j)
      } catch (e) {
        if (e instanceof TailError) o.onError?.('eth_getLogs', e.kind)
        throw e
      }
      const end = lastOf(a, to)
      if (end < from) return { logs: [], to: from - 1n }
      const logs: RpcLog[] = []
      const seen = new Set<string>()
      for (const l of a.logs) {
        const n = BigInt(l.blockNumber)
        if (n < from || n > end) continue
        const b = a.blocks.get(n)
        if (b && b.hash !== l.blockHash) throw new TailError('answer', `HyperSync answered a log of block ${n} with another hash than the block's`)
        const id = `${n}:${l.logIndex}`
        if (seen.has(id)) continue
        seen.add(id)
        const t = b?.timestamp
        logs.push(t !== null && t !== undefined && t > 0n ? { ...l, blockTimestamp: hex(t) } : l)
      }
      return { logs: logs.sort(byChainOrder), to: end }
    },
    async read(filters, from, to, headers) {
      if (!filters.length && !headers.length) return { logs: [], headers: new Map() }
      if (to - from + 1n > ALL_BLOCKS_MAX) throw new TailError('limit', `HyperSync: more than ${ALL_BLOCKS_MAX} blocks for one read`)
      // A header outside [from, to] (the cursor's, for a backfill) comes in the same answer while the span stays small.
      const out = headers.filter((n) => n < from || n > to)
      const lo = out.reduce((m, n) => (n < m ? n : m), from)
      const hi = out.reduce((m, n) => (n > m ? n : m), to)
      const wide = hi - lo + 1n <= ALL_BLOCKS_MAX
      const [qFrom, qTo] = wide ? [lo, hi] : [from, to]
      const a = await query('eth_getLogs', {
        from_block: Number(qFrom),
        to_block: Number(qTo + 1n),
        logs: filters.map((f) => ({ address: f.address, topics: f.topics })),
        field_selection: { ...blockFields, log: LOG_FIELDS },
      })
      const end = lastOf(a, qTo)
      consistent(a, qFrom, end)
      const readTo = end < to ? end : to
      if (readTo < from) return { logs: [], headers: new Map(), to: from - 1n }
      const got = new Map<bigint, Header>()
      for (const n of [...headers.filter((x) => x >= from && x <= readTo), readTo]) {
        const b = a.blocks.get(n)
        if (!b) throw new TailError('answer', `HyperSync answered no header for block ${n}`)
        got.set(n, header(b))
      }
      // A header outside the range only from this same answer: one past it (a span too wide, a short page) is left
      // out, and the caller does not take the read as tied to it (a backfill gives up).
      for (const n of out) if (n >= qFrom && n <= end) got.set(n, header(a.blocks.get(n)!))
      const logs: RpcLog[] = []
      const seen = new Set<string>()
      for (const l of a.logs) {
        const n = BigInt(l.blockNumber)
        if (n < from || n > readTo) continue
        // A log two selections match is one log.
        const id = `${n}:${l.logIndex}`
        if (seen.has(id)) continue
        seen.add(id)
        // Deposits date themselves by the block time, as with a provider that gives it with the log (deposits.ts).
        const t = a.blocks.get(n)?.timestamp
        logs.push(t !== null && t !== undefined && t > 0n ? { ...l, blockTimestamp: hex(t) } : l)
      }
      return { logs: logs.sort(byChainOrder), headers: got, ...(readTo < to ? { to: readTo } : {}) }
    },
  }
}

/**
 * MAMORU_CHAIN_TAIL_SOURCE=auto with a HyperRPC token: HyperRPC while it answers; on its refusal of the token (401/403)
 * HyperSync from then on, said once. Both are views of the same chain: the cursor's hash and every parent link still hold.
 */
export function fallbackTransport(first: TailTransport, then: TailTransport, name = 'chain'): TailTransport {
  let cur = first
  async function run<T>(f: (t: TailTransport) => Promise<T>): Promise<T> {
    if (cur === first) {
      try {
        return await f(first)
      } catch (e) {
        if (!(e instanceof TailError) || e.kind !== 'access') throw e
        cur = then
        console.error(`[tail] ${name}: ${first.label} refused the token (${e.status ?? '?'}); reading from ${then.label} from now on`)
      }
    }
    return f(then)
  }
  return {
    get label() {
      return cur.label
    },
    head: () => run((t) => t.head()),
    header: (n) => run((t) => t.header(n)),
    read: (filters, from, to, headers) => run((t) => t.read(filters, from, to, headers)),
    get height() {
      const t = cur
      return t.height ? () => t.height!() : undefined
    },
    get room() {
      const t = cur
      return t.room ? (inMs?: number) => t.room!(inMs) : undefined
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
  journal: JournalTailStats | null
}

export type JournalTailStats = {
  mode: 'shadow' | 'on'
  ok: boolean
  blocks: number
  logs: number
  selections: number
  commits: number
  failures: number
  /**
   * `dead` (otto/mamoru#606): the archive's source refused its token, the fill stopped until a restart; `queued`: the
   * selections still waiting for a fill (kept in the journal, never read from a keyed provider instead); `errors`: reads
   * that failed (the live tail is not touched by them).
   */
  archive: { reads: number; logs: number; filled: number; inconsistent: number; errors: number; dead: boolean; queued: number }
  served: { requests: number; logs: number }
  compare: { match: number; mismatch: number; uncovered: number }
}

export type TailOptions = {
  chainId: number
  mode: Exclude<TailMode, 'off'>
  transport: TailTransport
  /** The keyed providers, through the proxy: a block's hash, and the safe block. */
  keyed: { hash(n: bigint): Promise<string | null>; safe(): Promise<bigint | null>; finalized?(): Promise<bigint | null> }
  /** otto/mamoru#547: the chain journal, and whether its answers below the window are served (`on`) or compared (`shadow`). */
  journal?: { db: ChainJournal; mode: 'shadow' | 'on' } | null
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
type Learned = {
  sel: Selection
  since: bigint | null
  askFrom: bigint
  lastAsked: number
  readFrom: bigint | null
  fillFrom: bigint | null
  filledTo: bigint | null
  /**
   * otto/mamoru#547 (journal): the first block of what the tail read itself (parent-linked, witnessed): the only coverage
   * `on` mode serves. `since` may be lower once the archive fill reached further back (compared in shadow, not served).
   */
  live?: bigint | null
  /** otto/mamoru#547 (journal): a fill of [archFrom, since − 1] from the source's archive, read up to archTo. */
  archFrom?: bigint | null
  archTo?: bigint | null
}
const unread = { since: null, live: null, readFrom: null, fillFrom: null, filledTo: null }
/** A kept block: its hash, the logs kept of it, and whether its hash came from a header read with the parent chain (`anchor`), not only from a log. */
type Kept = { hash: string; logs: RpcLog[]; anchor: boolean }

/**
 * otto/mamoru#501: what the tail tells a listener (onLogs). `logs`: the logs of blocks it has just read (an advance or a
 * backfill) that some selection it reads asks for. `reorg`: blocks it had read were dropped (a rollback, or a start over
 * at the head); what it told about them may no longer hold.
 */
export type TailEvent = { logs: readonly RpcLog[]; reorg?: false } | { logs?: undefined; reorg: true }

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
  private head: bigint | null = null
  private inflight: Promise<void> | null = null
  private lastTickAt = 0
  /** The one tick set for a rollback cut short by the budget. */
  private retry: ReturnType<typeof setTimeout> | null = null
  private progressAt: number
  private pausedUntil = 0
  private lastWitnessAt = 0
  private lastPersistAt = 0
  private staleAlerted = false
  private accessLogged = false
  private timer: ReturnType<typeof setInterval> | null = null
  private mismatchLogged = 0
  /** Backfill reads in a row cut short before the cursor's header (given up at SHORT_BACKFILLS). */
  private shortBackfills = 0
  /** A rollback started and not finished (a failure inside it leaves the tail out of service until a tick reads again). */
  private rolling = false
  private readonly listeners = new Set<(e: TailEvent) => void>()
  /** otto/mamoru#547: what the next flush writes to the journal (a step's blocks, logs, rollback and retired selections). */
  private pending: { blocks: Map<bigint, JournalBlock>; logs: RpcLog[]; archived: RpcLog[]; dropAbove: bigint | null; retired: Map<string, JournalSelection> } = { blocks: new Map(), logs: [], archived: [], dropAbove: null, retired: new Map() }
  /** False after a commit failed: nothing is answered from the journal (it may lack what the tail read since). */
  private journalOk = true
  /** The newest block the keyed providers called finalized, as last read (the archive fill reads nothing above it). */
  private finalized: bigint | null = null
  private readonly jst = { archive: { reads: 0, logs: 0, filled: 0, inconsistent: 0, errors: 0, dead: false }, served: { requests: 0, logs: 0 }, compare: { match: 0, mismatch: 0, uncovered: 0 } }
  private readonly st = {
    ticks: 0,
    reads: 0,
    errors: { access: 0, rate: 0, timeout: 0, http: 0, answer: 0, limit: 0, unserved: 0, budget: 0 } as Record<TailErrorKind, number>,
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
    // Review #628: a journal that cannot be read at boot is off for the process (said); the boot goes on without it.
    if (o.journal) this.finalized = this.jread(() => o.journal!.db.settled(), null)
  }

  /** otto/mamoru#547: the journal, when there is one. */
  private get journal(): ChainJournal | null {
    return this.o.journal?.db ?? null
  }

  /** otto/mamoru#547: the journal's mode, or null without one. */
  get journalMode(): 'shadow' | 'on' | null {
    return this.o.journal?.mode ?? null
  }

  private get windowBlocks(): bigint {
    return this.o.windowBlocks ?? tailWindowBlocks(this.o.chainId)
  }

  private get periodMs(): number {
    return this.o.periodMs ?? TAIL_PERIOD_MS[this.o.chainId] ?? 8_000
  }

  /** Starts the loop (one tick every periodMs). */
  run(): void {
    if (this.timer) return
    this.loop()
    void this.tick()
  }

  /** The loop's next tick is a whole period from now. */
  private loop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = setInterval(() => void this.tick(), this.periodMs)
    ;(this.timer as { unref?: () => void }).unref?.()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    if (this.retry) clearTimeout(this.retry)
    this.timer = this.retry = null
    this.persist(true)
  }

  /** A selection a request asked for, from block `from`: read from the next tick on (with what the window holds of it). */
  learn(sel: Selection, from: bigint, opts: { evict?: boolean } = {}): boolean {
    if (!sel.address.length) return false
    // otto/mamoru#547: with a journal, each part on its own (a new tokenId is read from its first block, the others stay covered).
    if (this.journal) {
      let all = true
      for (const p of partsOf(sel)) if (!this.learnOne(p, from, opts)) all = false
      return all
    }
    return this.learnOne(sel, from, opts)
  }

  private learnOne(sel: Selection, from: bigint, opts: { evict?: boolean }): boolean {
    const k = keyOf(sel)
    const now = this.now()
    const e = this.learned.get(k)
    if (e) {
      e.lastAsked = now
      // With a journal, an earlier block asked is filled from the archive (once covered down to there).
      if (this.journal && from < e.askFrom) e.askFrom = from
      return true
    }
    if (this.learned.size >= (this.o.maxSelections ?? (this.journal ? JOURNAL_MAX_SELECTIONS : MAX_SELECTIONS))) {
      // otto/mamoru#501: a learner that must not push out what the proxy's requests asked for (funding's watch).
      if (opts.evict === false) return false
      let oldest: string | null = null
      let at = Number.POSITIVE_INFINITY
      for (const [key, l] of this.learned) if (l.lastAsked < at) [oldest, at] = [key, l.lastAsked]
      if (oldest !== null) this.retire(oldest)
    }
    this.learned.set(k, this.restored(k, sel, from, now))
    return true
  }

  /**
   * otto/mamoru#547: a selection learned again that the journal holds: what it covered stays covered once the gap since
   * is filled from the archive (from where it ended to the block the tail first reads it at).
   */
  private restored(k: string, sel: Selection, from: bigint, now: number): Learned {
    // One retired in this step and not written yet is newer than the journal's row.
    let row: JournalSelection | null = null
    if (this.journal && this.journalOk) {
      row = this.pending.retired.get(k) ?? null
      // Learned again: its own row below is written, not the retired one.
      this.pending.retired.delete(k)
      // Review #628: a read that fails on the request path learns it afresh, and the journal answers nothing more.
      if (!row) {
        try {
          row = this.journal.selection(k)
        } catch (e) {
          this.journalReadFailed(e)
        }
      }
    }
    if (!row) return { sel, askFrom: from, lastAsked: now, ...unread }
    const askFrom = row.askFrom < from ? row.askFrom : from
    // Covered [since, through]: the archive goes on after through. A fill under way: from where it got.
    if (row.since !== null && row.through !== null && row.through >= row.since) return { sel, askFrom, lastAsked: now, ...unread, archFrom: row.since, archTo: row.through }
    if (row.archFrom !== null && row.archTo !== null) return { sel, askFrom, lastAsked: now, ...unread, archFrom: row.archFrom, archTo: row.archTo }
    return { sel, askFrom, lastAsked: now, ...unread }
  }

  /** A selection no longer read; with a journal, what it covered is written (it stays covered up to the cursor). */
  private retire(k: string): void {
    const l = this.learned.get(k)
    this.learned.delete(k)
    // Nothing is staged for a journal that failed a commit (it is written no more until a restart).
    if (l && this.journal && this.journalOk) this.pending.retired.set(k, { ...this.rowOf(k, l), active: false })
  }

  /** Review #628: a journal read threw (I/O, a damaged file): nothing is answered from it until a restart, said once. */
  private journalReadFailed(e: unknown): void {
    if (!this.journalOk) return
    this.journalOk = false
    this.pending = { blocks: new Map(), logs: [], archived: [], dropAbove: null, retired: new Map() }
    console.error(`[alert] chain journal ${this.name}: a read failed (${(e as Error)?.message?.slice(0, 120) ?? 'error'}); nothing is answered from it until a restart`)
  }

  private rowOf(k: string, l: Learned): JournalSelection {
    const through = l.since !== null && this.cursor ? this.cursor.n : null
    return { key: k, sel: l.sel, since: through === null ? null : l.since, live: through === null ? null : (l.live ?? null), through, askFrom: l.askFrom, archFrom: l.archFrom ?? null, archTo: l.archTo ?? null, lastAsked: l.lastAsked, active: true }
  }

  /** One tick; a tick already running is joined, not doubled. One a request waits for (`catchUp`) fills nothing from the archive. */
  tick(catchUp = false): Promise<void> {
    if (this.inflight) return this.inflight
    this.inflight = this.step(catchUp).finally(() => {
      this.inflight = null
    })
    return this.inflight
  }

  private async step(catchUp: boolean): Promise<void> {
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
        this.flush()
        await this.advance()
        this.flush()
        if (!catchUp) {
          await this.archive()
          this.flush()
        }
      }
      await this.maybeWitness()
      // A witness that found another hash stopped the tail during this tick.
      const state = this.state as TailState
      if (state !== 'stopped' && this.rolling) this.state = 'error'
      else if (state !== 'stopped') {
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
    } else if (kind === 'budget') {
      // Nothing was sent: what the tail holds still stands, and it waits for a request of its share to free up. Only a
      // rollback cut short leaves it out of service (blocks above the fork may still be kept).
      const wait = (e as TailError).waitMs ?? 5_000
      this.pausedUntil = now + wait
      if (this.rolling) {
        this.state = 'error'
        // Out of service until it ends: tried again as soon as a request frees up, not at the loop's next tick.
        if (this.timer) {
          if (this.retry) clearTimeout(this.retry)
          this.retry = setTimeout(() => void this.tick(), wait)
          ;(this.retry as { unref?: () => void }).unref?.()
        }
      }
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
    for (const [k, l] of this.learned) if (now - l.lastAsked > ttl) this.retire(k)
  }

  /** The first tick: the saved cursor when it still stands and is recent, else the head. */
  private async begin(): Promise<void> {
    if (this.journal) return this.beginFromJournal()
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

  /**
   * otto/mamoru#547: the first tick with a journal. Its cursor, at any age, when the source still has that hash there:
   * every selection it read goes on from it (the advance reads the gap in steps). Otherwise what is above the settled
   * block goes, the tail starts at the head, and each selection is covered again once the archive fills the gap.
   */
  private async beginFromJournal(): Promise<void> {
    const j = this.journal!
    // Review #628: a read that throws here turns the journal off (said) and the tail starts at the head without it,
    // never a boot that fails on every tick.
    const saved = this.journalOk ? this.jread(() => j.cursor(), null) : null
    const now = this.now()
    if (saved) {
      const head = await this.o.transport.head()
      // A source behind the cursor (another replica, a deploy) proves nothing: asked again next tick, nothing dropped.
      if (head.number < saved.n) return this.notYet(`the source's head ${head.number} is behind the journal's cursor ${saved.n}`)
      const h = head.number === saved.n ? head : await this.o.transport.header(saved.n)
      if (!h) return this.notYet(`the source has no header for the journal's cursor ${saved.n}`)
      // The cursor still stands, the stop longer than the window: the tail starts at the head as without a journal (the gap
      // not read block by block, every request meanwhile ahead of it); what the journal holds is of this chain (every
      // ancestor of the cursor is), each selection filled again from the archive past what it covered.
      if (h.hash === saved.hash && head.number - saved.n > this.windowBlocks) {
        console.log(`[tail] ${this.name}: the journal's cursor ${saved.n} is ${head.number - saved.n} blocks behind the head; starting at the head`)
        return this.startAtHead(head, this.activeRows())
      }
      if (h.hash === saved.hash) {
        const rows = this.jread(() => j.selections().filter((r) => r.active), null)
        const anchors = rows && this.jread(() => j.blocksFrom(saved.n > JOURNAL_ANCHOR_BLOCKS ? saved.n - JOURNAL_ANCHOR_BLOCKS : 0n), null)
        if (!rows || !anchors) return this.startAtHead(head, [])
        this.cursor = { n: saved.n, hash: h.hash }
        this.start = saved.n + 1n
        // The anchors near the cursor, for a rollback's probes (their logs stay in the journal).
        for (const b of anchors) if (b.anchor && b.n <= saved.n) this.blocks.set(b.n, { hash: b.hash, logs: [], anchor: true })
        this.blocks.set(saved.n, { hash: h.hash, logs: [], anchor: true })
        for (const r of rows) {
          const covered = r.since !== null && r.through === saved.n
          this.learned.set(r.key, {
            sel: r.sel,
            askFrom: r.askFrom,
            lastAsked: Math.min(r.lastAsked, now),
            since: covered ? r.since : null,
            live: covered ? r.live : null,
            readFrom: covered ? saved.n + 1n : null,
            fillFrom: null,
            filledTo: null,
            archFrom: covered ? r.archFrom : r.since !== null && r.through !== null ? r.since : r.archFrom,
            archTo: covered ? r.archTo : r.since !== null && r.through !== null ? r.through : r.archTo,
          })
        }
        this.st.resumed++
        console.log(`[tail] ${this.name}: resumed from the journal at block ${saved.n} with ${rows.length} selections`)
        this.progressed()
        return this.advance()
      }
      // The source gives another hash at the cursor: the block is gone, nothing in the journal is tied to the chain.
      this.wipeJournal(`its cursor ${saved.n} has another hash on the source`)
    }
    return this.startAtHead(await this.o.transport.head(), this.activeRows())
  }

  /** The journal's active selections, or none when it is off or cannot be read (then off, said). */
  private activeRows(): JournalSelection[] {
    const j = this.journal
    return j && this.journalOk ? this.jread(() => j.selections().filter((r) => r.active), []) : []
  }

  /** Review #628: a journal read, or `fallback` when it throws (the journal then answers nothing until a restart, said). */
  private jread<T>(f: () => T, fallback: T): T {
    try {
      return f()
    } catch (e) {
      this.journalReadFailed(e)
      return fallback
    }
  }

  private behindTries = 0
  /** A start that cannot tie the journal's cursor to the source yet: no progress this tick (alerted once after 15). */
  private notYet(why: string): never {
    if (++this.behindTries === 15) console.error(`[alert] chain tail ${this.name}: cannot resume from the journal for ${this.behindTries} ticks: ${why}`)
    throw new TailError('answer', why)
  }

  /** The tail at the head; each journal row kept, its coverage to be filled again from the archive past it. */
  private startAtHead(head: Header, rows: readonly JournalSelection[]): void {
    const now = this.now()
    this.cursor = { n: head.number, hash: head.hash }
    this.start = head.number + 1n
    this.head = head.number
    this.blocks.set(head.number, { hash: head.hash, logs: [], anchor: true })
    for (const r of rows) {
      const fill = r.since !== null && r.through !== null ? { archFrom: r.since, archTo: r.through } : { archFrom: r.archFrom, archTo: r.archTo }
      this.learned.set(r.key, { sel: r.sel, askFrom: r.askFrom, lastAsked: Math.min(r.lastAsked, now), ...unread, ...fill })
    }
    this.progressed()
    this.flush()
  }

  /**
   * otto/mamoru#547: the journal starts again empty (its selections keep the block they were first asked from). Only on
   * what the tail cannot tie to the chain: a reorg deeper than its probes, or a cursor that no longer stands at start.
   * Rare; the archive fills everything again from HyperSync.
   */
  private wipeJournal(why: string): void {
    const j = this.journal
    this.pending = { blocks: new Map(), logs: [], archived: [], dropAbove: null, retired: new Map() }
    this.finalized = null
    for (const l of this.learned.values()) Object.assign(l, unread, { archFrom: null, archTo: null })
    if (!j || !this.journalOk) return
    if (!j.wipe()) {
      this.journalOk = false
      console.error(`[alert] chain journal ${this.name}: could not be emptied (${why}); nothing is answered from it until a restart`)
      return
    }
    console.error(`[alert] chain journal ${this.name}: emptied (${why}); filled again from the archive`)
  }

  /**
   * otto/mamoru#547: one step's writes to the journal, the cursor and every selection's coverage with them, in one
   * transaction. A failed commit stops every answer from the journal until the process restarts (it resumes from the
   * last commit that went in).
   */
  private flush(): void {
    const j = this.journal
    if (!j) return
    // Review #628: off (a failed commit or read), nothing staged is kept: it would only grow until a restart.
    if (!this.journalOk) {
      this.pending = { blocks: new Map(), logs: [], archived: [], dropAbove: null, retired: new Map() }
      return
    }
    if (!this.cursor) return
    const p = this.pending
    // Review #628: never the headers a resume probes (the JOURNAL_ANCHOR_BLOCKS under the cursor): after a resume or a
    // rollback under it, the window's start is above the cursor's anchors.
    const floor = this.cursor.n > JOURNAL_ANCHOR_BLOCKS ? this.cursor.n - JOURNAL_ANCHOR_BLOCKS : 0n
    const pruneBelow = this.start !== null && this.start < floor ? this.start : floor
    const selections = [...p.retired.values()]
    for (const [k, l] of this.learned) selections.push(this.rowOf(k, l))
    const ok = j.commit({
      cursor: this.cursor,
      dropAbove: p.dropAbove,
      blocks: [...p.blocks.values()],
      logs: p.logs,
      archived: p.archived,
      selections,
      settled: this.finalized,
      pruneBelow,
    })
    this.pending = { blocks: new Map(), logs: [], archived: [], dropAbove: null, retired: new Map() }
    if (!ok) {
      this.journalOk = false
      console.error(`[alert] chain journal ${this.name}: a commit failed; nothing is answered from it until a restart`)
    }
  }

  /**
   * otto/mamoru#547: the archive fill. A selection covered from `since` but asked from an earlier block is filled from
   * the source's archive (logs only, no header, finalized blocks only), forward from where it got, one read a tick when
   * the minute has a request to spare after the advance; once it reaches since − 1 it is covered from where the fill
   * began. Never from a keyed provider. A log whose block the tail or the journal holds with another hash spoils the read.
   */
  private async archive(): Promise<void> {
    const j = this.journal
    const t = this.o.transport
    // Shadow only: in `on` nothing the archive fills is served (it waits for the conservation checks), so its reads and
    // the keyed finalized height would buy nothing there.
    if (!j || !this.journalOk || this.journalMode !== 'shadow' || !t.archive || this.rolling || !this.cursor) return
    // otto/mamoru#606: HyperSync refused its token (in this read, the tail's, the proxy's or the flow-cover backfill's):
    // the fill stops until a restart, every fill under way kept in the journal where it got. Nothing is read in its place
    // (no keyed log read, not even the keyed finalized height).
    if (this.archiveStopped()) return
    try {
      await this.archiveStep(j, t)
    } catch (e) {
      // A failed fill read is the fill's alone: the live tail goes on (its state, its pause and its answers untouched).
      if (e instanceof TailError && e.kind === 'access') {
        this.archiveStopped(true)
        return
      }
      // Nothing was sent (the tail's share of the minute is spent): tried again next tick.
      if (e instanceof TailError && e.kind === 'budget') return
      this.jst.archive.errors++
      if (this.archiveErrors++ < 5 || this.archiveErrors % 100 === 0) console.warn(`[tail] ${this.name}: an archive fill read failed (${e instanceof TailError ? e.kind : 'error'}); tried again next tick`)
    }
  }

  private archiveErrors = 0
  /** otto/mamoru#606: whether the archive fill stopped for this process (its source refused the token); said once. */
  private archiveStopped(refused = false): boolean {
    if (this.jst.archive.dead) return true
    if (!refused && !this.o.transport.archiveDead?.()) return false
    this.jst.archive.dead = true
    console.error(`[tail] ${this.name}: the journal's archive fill stops: HyperSync refused its token; fills under way stay in the journal until a restart with a valid token, nothing is read in their place`)
    return true
  }

  /** One read of the archive fill (`archive`); throws what the read throws. */
  private async archiveStep(j: ChainJournal, t: TailTransport): Promise<void> {
    for (const l of this.learned.values()) {
      if (l.since === null || l.archFrom !== null && l.archFrom !== undefined) continue
      if (l.askFrom < l.since) {
        l.archFrom = l.askFrom
        l.archTo = l.askFrom - 1n
      }
    }
    let pending = [...this.learned.values()].filter((l) => l.since !== null && l.archFrom !== null && l.archFrom !== undefined && l.archTo !== null && l.archTo !== undefined)
    // A fill that already meets the covered range (a gap of none) is done without a read.
    for (const l of pending) {
      if (l.archTo! < l.since! - 1n) continue
      l.since = l.archFrom! < l.since! ? l.archFrom! : l.since
      l.archFrom = l.archTo = null
      this.jst.archive.filled++
    }
    pending = pending.filter((l) => l.archFrom !== null)
    if (!pending.length) return
    const room = t.room?.()
    if (room !== undefined && room < 2) return
    const fin = this.o.keyed.finalized ? await this.o.keyed.finalized().catch(() => null) : null
    if (fin !== null) this.settle(fin)
    const final = this.finalized
    if (final === null) return
    const from = pending.reduce((m, l) => (l.archTo! + 1n < m ? l.archTo! + 1n : m), pending[0]!.archTo! + 1n)
    let to = pending.reduce((m, l) => (l.since! - 1n > m ? l.since! - 1n : m), from - 1n)
    if (to > final) to = final
    if (to < from) return
    const r = await t.archive!(filtersOf(pending.map((l) => l.sel)), from, to)
    // Review #628: a read that answered (one refused or not sent is no read; a failure counts in `errors`).
    this.jst.archive.reads++
    // The journal went off during the read (a failed read on the request path): nothing of it is staged.
    if (!this.journalOk) return
    if (r.to < from) return
    for (const lg of r.logs) {
      const n = BigInt(lg.blockNumber)
      const mine = this.blocks.get(n)?.hash ?? j.hashOf(n)
      if (mine !== null && mine !== undefined && mine !== lg.blockHash) {
        this.jst.archive.inconsistent++
        console.warn(`[tail] ${this.name}: the archive gave block ${n} another hash than the tail holds; fill read again later`)
        return
      }
    }
    // Each log only for a selection whose own fill range holds it (a merged filter reads more), kept apart from what the
    // tail read itself: in the journal only (never the window's memory), marked as the archive's, never served in `on`.
    const read = r.logs.filter((lg) => {
      const n = BigInt(lg.blockNumber)
      return n >= from && n <= r.to && pending.some((l) => n > l.archTo! && n < l.since! && matches(l.sel, lg))
    })
    this.pending.archived.push(...read)
    this.jst.archive.logs += read.length
    // The logs and the fill's progress go in before any selection is called covered by them (no await in between).
    this.flush()
    if (!this.journalOk) return
    for (const l of pending) {
      const end = r.to < l.since! - 1n ? r.to : l.since! - 1n
      if (end > l.archTo!) l.archTo = end
      if (l.archTo! >= l.since! - 1n) {
        l.since = l.archFrom!
        l.archFrom = l.archTo = null
        this.jst.archive.filled++
      }
    }
    this.flush()
  }

  /**
   * otto/mamoru#547: the newest finalized block the keyed providers gave, never above the tail's cursor. Only a bound
   * for archive reads (nothing above it is read from the archive); what the archive fills is never served in `on` mode
   * (see `live`), so no trust rests on it.
   */
  private settle(fin: bigint): void {
    const c = this.cursor?.n ?? null
    const s = c !== null && fin > c ? c : fin
    if (this.finalized === null || s > this.finalized) this.finalized = s
  }

  private active(): Learned[] {
    return [...this.learned.values()]
  }

  /** The selections waiting for a backfill. */
  private filling(): Learned[] {
    return this.active().filter((l) => l.since === null && l.fillFrom !== null && l.readFrom !== null)
  }

  /**
   * Selections asked for blocks the window holds before the tick that first read them: those blocks, read in steps
   * (blocks the tail keeps must agree). A selection is covered from `fillFrom` only once every block up to the one
   * before `readFrom` was read; a read cut short (the source's log limit) keeps what it read and goes on from there.
   */
  private async backfill(): Promise<void> {
    const c = this.cursor!
    const pending = this.filling()
    if (!pending.length) return
    // With a share of the minute, the advance goes first: a backfill only with a request to spare for it.
    const room = this.o.transport.room?.()
    if (room !== undefined && room < 2) return
    const from = pending.reduce((m, l) => (l.filledTo! + 1n < m ? l.filledTo! + 1n : m), c.n + 1n)
    let to = pending.reduce((m, l) => (l.readFrom! - 1n > m ? l.readFrom! - 1n : m), from - 1n)
    if (to > c.n) to = c.n
    if (to - from + 1n > MAX_READ_BLOCKS) to = from + MAX_READ_BLOCKS - 1n
    if (to < from) return
    // The cursor's header in the same read: the view the backfill read must still hold the block the tail is on, so every
    // block it read is an ancestor of the chain the tail holds. Otherwise the next advance finds the reorg first.
    const r = await this.readSplit(filtersOf(pending.map((l) => l.sel)), from, to, [], null, [c.n])
    // The source has nothing of the range yet (its archive ends before it): nothing is covered, the next tick asks again.
    if (r.to < from) return
    // The cursor's header not in the same answer: no view ties these logs to the chain the tail holds, and nothing of
    // the read counts. A read cut short (a page) is asked again; a whole one without it (the span too wide for one
    // answer) gives the backfill up: those selections are covered from the block the tail first read them at.
    if (!r.headers.has(c.n) && r.to < to && ++this.shortBackfills < SHORT_BACKFILLS) {
      this.st.inconsistent++
      return
    }
    this.shortBackfills = 0
    if (!r.headers.has(c.n)) {
      for (const l of pending) {
        l.since = l.live = l.readFrom
        l.fillFrom = l.filledTo = null
      }
      this.st.inconsistent++
      return
    }
    if (r.headers.get(c.n)!.hash !== c.hash) {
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
    const read = r.logs.filter((l) => BigInt(l.blockNumber) >= from && BigInt(l.blockNumber) <= r.to)
    this.keep(read, new Map(), pending.map((l) => l.sel))
    this.emitLogs(read, pending.map((l) => l.sel))
    for (const l of pending) {
      // `from` is the lowest next block of them all: each one's own next block up to r.to was read.
      if (r.to > l.filledTo!) l.filledTo = r.to
      if (l.filledTo! >= l.readFrom! - 1n) {
        l.since = l.live = l.fillFrom
        this.st.backfills++
      }
    }
    this.flush()
  }

  /** The first tick that reads a selection: covered from there, or backfilled first when it was asked for earlier blocks the window holds. */
  private firstRead(l: Learned, at: bigint): void {
    l.readFrom = at
    const start = this.start!
    const fill = l.askFrom < start ? start : l.askFrom
    const reach = this.o.transport.span !== undefined && this.o.transport.span < this.windowBlocks ? this.o.transport.span : this.windowBlocks
    if (fill < at && at - fill <= reach) {
      l.fillFrom = fill
      l.filledTo = fill - 1n
    } else l.since = l.live = at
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
        // A source that stopped short says where: only what it read counts, never past `end` (nor a `to` it cannot have).
        if (r.to !== undefined && (r.to > end || r.to < from - 1n)) throw new TailError('answer', `a read of ${from} to ${end} said it ended at ${r.to}`)
        return { logs: r.logs, headers: r.headers, to: r.to ?? end }
      } catch (e) {
        if (!(e instanceof TailError) || e.kind !== 'limit' || end <= from) throw e
        end = from + (end - from) / 2n
      }
    }
  }

  private async advance(): Promise<void> {
    // A rollback cut short goes on first: nothing is read past a cursor that may be gone.
    if (this.rolling) return this.rollback()
    const c = this.cursor!
    const t = this.o.transport
    // A source with a free height (HyperSync) gives the head's number only: no header is known before the read, which
    // then always asks for the block after the cursor and the one it ends at.
    const head = t.height ? null : await t.head()
    const headN = head ? head.number : await t.height!()
    this.head = headN
    if (headN < c.n) return
    if (headN === c.n) {
      // Without the head's header, nothing is learnt (no progress either): a head replaced at the same height shows on the
      // next block, whose parent is not the cursor.
      if (!head) return
      if (head.hash !== c.hash) await this.rollback()
      else this.progressed()
      return
    }
    const want = headN - c.n > MAX_READ_BLOCKS ? c.n + MAX_READ_BLOCKS : headN
    const all = this.active()
    const filters = filtersOf(all.map((l) => l.sel))
    // The block after the cursor names its parent; the block a read ends at gives the next cursor. The head, when known, is.
    const r = await this.readSplit(filters, c.n + 1n, want, head && want === c.n + 1n && want === head.number ? [] : [c.n + 1n], head ? head.number : null)
    const to = r.to
    // The source has not got the block after the cursor yet: no progress, nothing changed.
    if (to < c.n + 1n) return
    const headers = r.headers
    if (head && to === head.number) headers.set(to, head)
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
    this.emitLogs(r.logs, all.map((l) => l.sel))
    for (const l of all) if (l.readFrom === null) this.firstRead(l, c.n + 1n)
    this.cursor = { n: to, hash: last.hash }
    this.evict()
    this.progressed()
    // Written before any await: a block the eviction just took from memory is in the journal when a request asks.
    this.flush()
  }

  /** Keeps the logs some selection asks for, and the headers read, by block. */
  private keep(logs: readonly RpcLog[], headers: Map<bigint, Header>, sels: readonly Selection[]): void {
    // Nothing is staged for a journal that failed a commit (it is written no more until a restart).
    const j = !!this.journal && this.journalOk
    for (const [n, h] of headers) {
      const k = this.blocks.get(n)
      if (!k) this.blocks.set(n, { hash: h.hash, logs: [], anchor: true })
      else if (k.hash === h.hash) k.anchor = true
      // Review #628: only a header memory agrees with (another hash there is not written as an anchor).
      if (j && (!k || k.hash === h.hash)) this.pending.blocks.set(n, { n, hash: h.hash, anchor: true })
    }
    for (const l of logs) {
      if (!sels.some((s) => matches(s, l))) continue
      const n = BigInt(l.blockNumber)
      let k = this.blocks.get(n)
      if (!k) this.blocks.set(n, (k = { hash: l.blockHash, logs: [], anchor: false }))
      if (k.logs.some((x) => x.logIndex === l.logIndex)) continue
      k.logs.push(l)
      this.logsKept++
      if (j) this.pending.logs.push(l)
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
    if (!this.rolling) this.st.reorgs++
    // Until it ends, the tail answers nothing (a failure inside it, a spent budget too, keeps it so across ticks).
    this.rolling = true
    const c = this.cursor!
    // Only blocks whose hash a header gave with the parent chain: a hash learnt from a log alone (a backfill) is no ancestor.
    const kept = [...this.blocks.entries()].filter(([n, k]) => n < c.n && k.anchor).map(([n]) => n).sort((a, b) => (a > b ? -1 : a < b ? 1 : 0))
    const probes = kept.slice(0, ROLLBACK_PROBES)
    // A source that gives a range of headers in one view is asked once for all the probes.
    const t = this.o.transport
    const lo = probes.length ? probes[probes.length - 1]! : null
    let range: Map<bigint, Header> | null = null
    if (lo !== null && t.headers && (t.span === undefined || probes[0]! - lo < t.span)) {
      // An answer that cannot be used (a page) is no reason to stay out: the probes are then asked one by one.
      range = await t.headers(lo, probes[0]!).catch((e) => {
        if (e instanceof TailError && (e.kind === 'answer' || e.kind === 'limit')) return null
        throw e
      })
    }
    for (const [i, m] of probes.entries()) {
      const h = range ? (range.get(m) ?? null) : await t.header(m)
      if (h && h.hash === this.blocks.get(m)!.hash) {
        this.rolling = false
        for (const n of [...this.blocks.keys()]) {
          if (n <= m) continue
          this.logsKept -= this.blocks.get(n)!.logs.length
          this.blocks.delete(n)
          this.witnessed.delete(n)
        }
        this.cursor = { n: m, hash: h.hash }
        this.dropPending(m)
        this.flush()
        this.emit({ reorg: true })
        const depth = Number(c.n - m)
        if (depth > this.st.reorgDepthMax) this.st.reorgDepthMax = depth
        console.log(`[tail] ${this.name}: reorg, back from block ${c.n} to ${m} after ${i + 1} header reads`)
        return
      }
    }
    console.log(`[tail] ${this.name}: reorg deeper than the ${Math.min(kept.length, ROLLBACK_PROBES)} newest kept blocks below ${c.n}: starting over at the head`)
    this.rolling = false
    this.restart()
  }

  /** otto/mamoru#547: a rollback to `m`: the journal drops what is above it, and nothing read above it is written. */
  private dropPending(m: bigint): void {
    // Nothing above the fork is settled any more (a fork there contradicts it; the journal keeps nothing past it).
    if (this.finalized !== null && this.finalized > m) this.finalized = m
    if (!this.journal || !this.journalOk) return
    this.pending.dropAbove = this.pending.dropAbove === null || m < this.pending.dropAbove ? m : this.pending.dropAbove
    for (const n of [...this.pending.blocks.keys()]) if (n > m) this.pending.blocks.delete(n)
    this.pending.logs = this.pending.logs.filter((l) => BigInt(l.blockNumber) <= m)
    this.pending.archived = this.pending.archived.filter((l) => BigInt(l.blockNumber) <= m)
    // What a fill read past `m` is no longer known (the commit clamps the retired rows the same way).
    for (const l of this.learned.values()) {
      if (l.archFrom !== null && l.archFrom !== undefined && l.archFrom > m) l.archFrom = l.archTo = null
      else if (l.archTo !== null && l.archTo !== undefined && l.archTo > m) l.archTo = m
    }
  }

  /** Drops everything kept: the next tick starts at the head, every selection read from there. */
  private restart(): void {
    if (this.journal) return this.restartJournal()
    this.st.restarts++
    this.blocks.clear()
    this.witnessed.clear()
    this.logsKept = 0
    this.cursor = null
    this.start = null
    this.witnessedOnce = false
    for (const l of this.learned.values()) Object.assign(l, unread)
    this.emit({ reorg: true })
  }

  /** otto/mamoru#547: a reorg deeper than the probes with a journal: it is emptied, and the tail starts over at the head. */
  private restartJournal(): void {
    this.st.restarts++
    this.wipeJournal('a reorg deeper than the rollback probes')
    this.blocks.clear()
    this.witnessed.clear()
    this.logsKept = 0
    this.cursor = null
    this.start = null
    this.witnessedOnce = false
    this.emit({ reorg: true })
  }

  private async maybeWitness(): Promise<void> {
    const now = this.now()
    // Until a first block was witnessed (nothing is answered in `on` mode before), every tick tries; then once a minute.
    if (this.witnessedOnce && now - this.lastWitnessAt < (this.o.witnessMs ?? WITNESS_MS)) return
    this.lastWitnessAt = now
    const safe = await this.o.keyed.safe().catch(() => null)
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

  /**
   * otto/mamoru#501: calls `fn` with every TailEvent from now on; returns the call that stops it. A listener that throws
   * is logged and changes nothing of the tail.
   */
  onLogs(fn: (e: TailEvent) => void): () => void {
    this.listeners.add(fn)
    return () => void this.listeners.delete(fn)
  }

  private emit(e: TailEvent): void {
    for (const fn of this.listeners) {
      try {
        fn(e)
      } catch (err) {
        console.error(`[tail] ${this.name}: a listener failed:`, err)
      }
    }
  }

  private emitLogs(logs: readonly RpcLog[], sels: readonly Selection[]): void {
    if (!this.listeners.size) return
    const asked = logs.filter((l) => sels.some((s) => matches(s, l)))
    if (asked.length) this.emit({ logs: asked })
  }

  /**
   * otto/mamoru#501: whether every log `sel` selects in the blocks after `from` up to the cursor has reached the onLogs
   * listeners, and the ones after it will as the tail reads them: the tail is running and moving (as for an answer), no
   * rollback is under way, it has reached `from`, a keyed provider witnessed it within WITNESS_STALE_MS (in any mode),
   * and a selection that covers `sel` has been read without a gap from a block at or before `from` (its `since`).
   */
  watching(sel: Selection, from: bigint): boolean {
    const now = this.now()
    const period = this.o.periodMs ?? TAIL_PERIOD_MS[this.o.chainId] ?? 8_000
    if (this.state !== 'running' || this.rolling || !this.cursor || this.start === null || now - this.progressAt > Math.max(3 * period, 60_000)) return false
    if (from < this.start || from > this.cursor.n) return false
    if (!this.witnessedOnce || now - this.witnessOkAt > WITNESS_STALE_MS) return false
    return this.coveredFrom(sel, from)
  }

  /**
   * Whether `sel` is covered from `from` to the cursor: one selection read without a gap from a block at or before it
   * covers it; with a journal, each of its parts by one (otto/mamoru#547).
   */
  private coveredFrom(sel: Selection, from: bigint, archived = false): boolean {
    // With a journal, what is served is what the tail read itself (`live`); the archive's reach only in a comparison.
    const first = (l: Learned) => (l.since === null ? null : this.journal && !archived ? (l.live ?? null) : l.since)
    const ok = (l: Learned | undefined) => {
      const f = l ? first(l) : null
      return f !== null && f <= from
    }
    // The part itself first (a map lookup), then any selection that covers it.
    const by = (s: Selection) => ok(this.learned.get(keyOf(s))) || this.active().some((l) => ok(l) && covers(l.sel, s))
    if (by(sel)) return true
    return !!this.journal && partsOf(sel).every(by)
  }

  /** otto/mamoru#501: the last block the tail has read (its cursor), or null before its first read. */
  reached(): bigint | null {
    return this.cursor?.n ?? null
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
    for (const [n, k] of this.blocks) if (n >= from && n <= to && n >= this.start!) for (const l of k.logs) if (matches(sel, l)) out.push(l)
    // otto/mamoru#547: below the window, from the journal (only in `on` journal mode does `uncovered` let it through).
    if (from < this.start!) {
      let below: RpcLog[]
      try {
        below = this.journal!.logsIn(sel.address, from, to < this.start! ? to : this.start! - 1n, true).filter((l) => matches(sel, l))
      } catch (e) {
        // Review #628: a read that fails answers nothing (never an error, never an empty answer): the providers do, as
        // without a journal, and the journal answers nothing more until a restart.
        this.journalReadFailed(e)
        if (count) this.st.uncovered.before++
        return 'before'
      }
      out.push(...below)
      if (count) {
        this.jst.served.requests++
        this.jst.served.logs += below.length
      }
    }
    return out.sort(byChainOrder)
  }

  /**
   * otto/mamoru#547, shadow: the journal's answer to a request below the window that the providers answered, compared
   * with theirs (the tail itself answered nothing: before its window), up to the cursor: such a request nearly always
   * ends at the head, past it, and a whole-range answer was then never there to compare (otto/mamoru#614). `uncovered`:
   * the journal does not hold the selection from that block yet.
   */
  compareJournal(sel: Selection, from: bigint, to: bigint, providers: readonly unknown[], component: string): void {
    if (!this.journal || this.journalMode !== 'shadow' || !this.journalOk || this.start === null || from >= this.start || !this.cursor) return
    const end = to < this.cursor.n ? to : this.cursor.n
    let mine: RpcLog[] | null
    try {
      mine = this.answerBelow(sel, from, end)
    } catch (e) {
      this.journalReadFailed(e)
      return
    }
    if (mine === null) {
      // A tail that is not running or moving says nothing of what the journal holds.
      if (this.state === 'running' && !this.rolling && !this.coveredFrom(sel, from, true)) this.jst.compare.uncovered++
      return
    }
    // A log with no block number (none is expected in a range) stays in, as a difference.
    const theirs = providers.filter((l) => !((l as RpcLog).blockNumber && BigInt((l as RpcLog).blockNumber) > end))
    if (sameLogs(mine, theirs)) {
      this.jst.compare.match++
      return
    }
    this.jst.compare.mismatch++
    if (this.mismatchLogged++ < 20 || this.mismatchLogged % 100 === 0) console.warn(`[tail] ${this.name} journal shadow: ${component} blocks ${from} to ${end}: the journal has ${mine.length} logs, the providers ${theirs.length}`)
  }

  /** The journal's answer for a request reaching below the window, as `on` mode would serve it, or null when not covered. */
  private answerBelow(sel: Selection, from: bigint, to: bigint): RpcLog[] | null {
    const now = this.now()
    const period = this.o.periodMs ?? TAIL_PERIOD_MS[this.o.chainId] ?? 8_000
    if (this.state !== 'running' || this.rolling || !this.cursor || this.start === null || now - this.progressAt > Math.max(3 * period, 60_000)) return null
    if (to > this.cursor.n || !this.coveredFrom(sel, from, true)) return null
    // What the tail read itself (memory, journal) and what the archive filled (journal only, at any height), once each.
    const out = new Map<string, RpcLog>()
    for (const l of this.journal!.logsIn(sel.address, from, to)) if (matches(sel, l)) out.set(`${l.blockNumber}:${l.logIndex}`, l)
    for (const [n, k] of this.blocks) if (n >= this.start && n >= from && n <= to) for (const l of k.logs) if (matches(sel, l)) out.set(`${l.blockNumber}:${l.logIndex}`, l)
    return [...out.values()].sort(byChainOrder)
  }

  private uncovered(sel: Selection, from: bigint, to: bigint): Uncovered | null {
    // Only while the source answers and the tail moves: a tail that stopped advancing (403, 429, errors) answers nothing.
    const now = this.now()
    const period = this.o.periodMs ?? TAIL_PERIOD_MS[this.o.chainId] ?? 8_000
    if (this.state !== 'running' || !this.cursor || this.start === null || now - this.progressAt > Math.max(3 * period, 60_000)) return 'not_running'
    if (to > this.cursor.n) return 'ahead'
    return this.unheld(sel, from)
  }

  /** Why the tail would not answer `sel` from `from` even with its cursor past the request's end, or null. */
  private unheld(sel: Selection, from: bigint): Uncovered | null {
    const now = this.now()
    if (from < this.start! && !(this.journalMode === 'on' && this.journalOk && !this.rolling)) return 'before'
    if (!this.coveredFrom(sel, from)) return 'filter'
    // In `on` mode, a keyed provider witnessed a kept block recently (the last WITNESS_STALE_MS).
    if (this.mode === 'on' && (!this.witnessedOnce || now - this.witnessOkAt > WITNESS_STALE_MS)) return 'unwitnessed'
    return null
  }

  /**
   * otto/mamoru#614: how far past the cursor a request may end and still wait for a tick: the blocks the chain makes in
   * two periods, as the cursor is up to one period old and the tick itself takes time. Never under 64. A fixed 64 blocks
   * was 128 s on Base at 2 s a block and 12.8 s at 0.2 s, less than one period: every later request went to the providers.
   */
  private get aheadBlocks(): bigint {
    const n = isChainId(this.o.chainId) ? secondsToBlocks(this.o.chainId, Math.ceil((2 * this.periodMs) / 1000)) : 64n
    return n > 64n ? n : 64n
  }

  /**
   * Whether a request the tail is `ahead` for is worth a tick to catch up: it ends a little past the cursor. With a share
   * of the minute (HyperSync), only when the cursor is all it lacks (a selection or a block below the window that the
   * tail does not hold goes to the providers anyway) and the loop's ticks keep their requests. A catch-up takes the place
   * of the loop's next tick (`catchUp`). Asking for two free requests now never held while the loop ran at three ticks a
   * minute of four (otto/mamoru#614: no catch-up in 24 h).
   */
  near(to: bigint, sel: Selection, from: bigint): boolean {
    if (!this.cursor || to <= this.cursor.n || to - this.cursor.n > this.aheadBlocks || this.state === 'stopped' || this.now() < this.pausedUntil) return false
    if (!this.o.transport.room) return true
    // A backfill waiting is read in the same tick, before the advance: a request more.
    return this.unheld(sel, from) === null && this.spare(this.filling().length ? 2 : 1)
  }

  /** Whether `n` requests sent now leave every tick the loop makes in the next minute, a period apart, its own. */
  private spare(n: number): boolean {
    const t = this.o.transport
    if (!t.room) return true
    for (let k = 0; k * this.periodMs < 60_000; k++) if (t.room(k * this.periodMs) < n + k) return false
    return true
  }

  /**
   * A tick now (or the one running) when the last started more than a second ago; waits at most `waitMs`. One started
   * here stands for the loop's next, which comes a whole period after it.
   */
  async catchUp(waitMs: number): Promise<void> {
    if (!this.inflight) {
      const now = this.now()
      if (now - this.lastTickAt < CATCH_UP_GAP_MS || now < this.pausedUntil || this.state === 'stopped') return
      if (this.timer) this.loop()
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([this.tick(true), new Promise<void>((r) => (timer = setTimeout(r, waitMs)))])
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
    // With a journal the JSON cursor is still written: turning the journal off resumes as before.
    if (this.journal) this.flush()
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
      journal: this.journalStats(),
    }
  }

  private journalStats(): JournalTailStats | null {
    const j = this.o.journal
    if (!j) return null
    let db = { blocks: 0, logs: 0, selections: 0, commits: 0, failures: 0 }
    try {
      db = j.db.stats()
    } catch {}
    const jst = structuredClone(this.jst)
    // What still waits for a fill: a fill under way, or a selection asked from before what it covers (otto/mamoru#606:
    // with HyperSync dead these stay queued, in the journal, and nothing is read for them from a keyed provider).
    let queued = 0
    if (j.mode === 'shadow') for (const l of this.learned.values()) if (l.since !== null && ((l.archFrom !== null && l.archFrom !== undefined) || l.askFrom < l.since)) queued++
    const dead = jst.archive.dead || (j.mode === 'shadow' && !!this.o.transport.archive && !!this.o.transport.archiveDead?.())
    return { mode: j.mode, ok: this.journalOk, ...db, ...jst, archive: { ...jst.archive, dead, queued } }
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
 * its own), and only where `cacheable` (at or below the finalized block). `missing`: a receipt the keyed provider does not have yet (then the providers answer the request).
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
      // Only where `cacheable` (at or below the finalized block): above it, a reorg can still orphan the log.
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

export type TailSource = 'auto' | 'hypersync' | 'hyperrpc'

/**
 * MAMORU_CHAIN_TAIL_SOURCE_<chainId>, else MAMORU_CHAIN_TAIL_SOURCE: hypersync, hyperrpc or auto (the default). Anything
 * else is auto, said once.
 */
export function tailSourceFromEnv(chainId: number, env: Env = process.env): TailSource {
  const v = (env[`MAMORU_CHAIN_TAIL_SOURCE_${chainId}`] ?? env.MAMORU_CHAIN_TAIL_SOURCE ?? '').trim().toLowerCase()
  if (v === 'hypersync' || v === 'hyperrpc' || v === 'auto') return v
  if (v !== '') console.error(`[tail] MAMORU_CHAIN_TAIL_SOURCE=${v.replace(/[^a-z0-9]/g, '').slice(0, 12)} is not hypersync, hyperrpc or auto: auto`)
  return 'auto'
}

export type ChainTailConfig = {
  mode: Exclude<TailMode, 'off'>
  transport: TailTransport
  periodMs: number
  windowBlocks: bigint
  /** In `on` mode, the share of answers also read from the providers and compared. */
  spot: number
  store: TailStore | null
  /** otto/mamoru#547: the chain journal (MAMORU_CHAIN_JOURNAL), opened, or null. */
  journal?: { db: ChainJournal; mode: 'shadow' | 'on' } | null
}

const whole = (v: string | undefined, lo: number, hi: number): number | null => {
  const n = Number(v)
  return v !== undefined && v.trim() !== '' && Number.isInteger(n) && n >= lo && n <= hi ? n : null
}

/** Below this much chain time kept, the boot warns: most reads older than the head go back to the providers. */
export const TAIL_WINDOW_WARN_SECONDS = 3_600

/** The window's bounds in blocks, whichever variable sets it. */
const TAIL_WINDOW_MIN_BLOCKS = 64
const TAIL_WINDOW_MAX_BLOCKS = 1_000_000

/**
 * otto/mamoru#461: the tail window in blocks. MAMORU_CHAIN_TAIL_WINDOW_BLOCKS (64 to 1,000,000) wins, as before;
 * otherwise MAMORU_CHAIN_TAIL_WINDOW_SECONDS (60 s to 7 days) in blocks of the chain, clamped to the same bounds;
 * otherwise TAIL_WINDOW_SECONDS. The window it takes is logged in blocks and in chain time, with what was ignored or
 * clamped, and a warning under TAIL_WINDOW_WARN_SECONDS. Always at the chain's reference block time, never
 * MAMORU_BLOCK_TIME_MS: that override is for lab forks, and the tail never runs against a loopback upstream
 * (rpc-proxy.ts chainTail), so on mainnet the reference is the block time.
 */
export function tailWindowFromEnv(chainId: number, env: Env, log: (line: string) => void = console.log, warn: (line: string) => void = console.error): bigint {
  const known = isChainId(chainId)
  const set = (v: string | undefined) => v !== undefined && v.trim() !== ''
  const byBlocks = whole(env.MAMORU_CHAIN_TAIL_WINDOW_BLOCKS, TAIL_WINDOW_MIN_BLOCKS, TAIL_WINDOW_MAX_BLOCKS)
  const bySeconds = known ? whole(env.MAMORU_CHAIN_TAIL_WINDOW_SECONDS, 60, 7 * 86_400) : null
  const notes: string[] = []
  let blocks: bigint
  let from: string
  if (byBlocks !== null) {
    blocks = BigInt(byBlocks)
    from = 'MAMORU_CHAIN_TAIL_WINDOW_BLOCKS'
    if (set(env.MAMORU_CHAIN_TAIL_WINDOW_SECONDS)) notes.push(`MAMORU_CHAIN_TAIL_WINDOW_SECONDS=${env.MAMORU_CHAIN_TAIL_WINDOW_SECONDS} ignored`)
  } else if (bySeconds !== null) {
    const raw = secondsToBlocks(chainId, bySeconds)
    const lo = BigInt(TAIL_WINDOW_MIN_BLOCKS)
    const hi = BigInt(TAIL_WINDOW_MAX_BLOCKS)
    blocks = raw < lo ? lo : raw > hi ? hi : raw
    from = 'MAMORU_CHAIN_TAIL_WINDOW_SECONDS'
    if (blocks !== raw) notes.push(`${bySeconds} s is ${raw} blocks, clamped to ${TAIL_WINDOW_MIN_BLOCKS}..${TAIL_WINDOW_MAX_BLOCKS}`)
  } else {
    blocks = tailWindowBlocks(chainId)
    from = 'default'
    if (!known && set(env.MAMORU_CHAIN_TAIL_WINDOW_SECONDS)) notes.push(`MAMORU_CHAIN_TAIL_WINDOW_SECONDS=${env.MAMORU_CHAIN_TAIL_WINDOW_SECONDS} ignored: no block time for this chain`)
  }
  const seconds = known ? Number((blocks * BigInt(chainOf(chainId).blockTimeMs)) / 1000n) : null
  const time = seconds === null ? 'block time unknown' : `${(seconds / 3_600).toFixed(2)} h of chain time`
  log(`[tail] chain ${chainId}: window ${blocks} blocks (${time}) from ${from}${notes.length ? `; ${notes.join('; ')}` : ''}`)
  if (seconds !== null && seconds < TAIL_WINDOW_WARN_SECONDS) warn(`[tail] chain ${chainId}: window of ${blocks} blocks keeps ${seconds} s of chain time, under ${TAIL_WINDOW_WARN_SECONDS} s: older reads go back to the providers`)
  return blocks
}

/** What the boot hears of the tail's requests, by source label (hyperrpc, hypersync). */
export type TailHooks = {
  onRequest?: (label: string, method: string, calls: number) => void
  onError?: (label: string, method: string, kind: TailErrorKind) => void
  fetch?: (url: string, init: RequestInit) => Promise<Response>
  /** The process's other HyperSync share (the proxy's and the flow-cover's), paused with the tail's on a 429. */
  alsoPause?: MinuteLimiter | null
  /** otto/mamoru#547: where the chain journal is kept (MAMORU_CHAIN_JOURNAL shadow or on). */
  journalPath?: string | null
}

/**
 * The tail for this chain, or null: MAMORU_CHAIN_TAIL off, or no source with a token for the chain. The source
 * (tailSourceFromEnv): `hypersync` reads HyperSync with ENVIO_API_TOKEN; `hyperrpc` reads HyperRPC with
 * ENVIO_HYPERRPC_TOKEN, else ENVIO_API_TOKEN; `auto` reads HyperRPC first when ENVIO_HYPERRPC_TOKEN is set (HyperSync
 * after its refusal of the token), HyperSync otherwise (a token of the plans sold now serves one product).
 * MAMORU_CHAIN_TAIL_MS sets the tick (1 to 60 s; HyperSync 20 s, HyperRPC 12 s on Base and 6 s on Monad by default),
 * MAMORU_CHAIN_TAIL_HYPERSYNC_RPM the tail's own HyperSync requests a minute (default 4, apart from
 * MAMORU_HYPERSYNC_RPM), MAMORU_CHAIN_TAIL_WINDOW_BLOCKS / _SECONDS the window (tailWindowFromEnv; default four hours of
 * the chain), MAMORU_CHAIN_TAIL_SPOT the compared share in `on` mode (0 to 1, default 0.05). Read when the operator boots.
 */
export function chainTailFromEnv(chainId: number, statePath: string | null, hooks: TailHooks = {}, env: Env = process.env): ChainTailConfig | null {
  const mode = tailModeFromEnv(env)
  if (mode === 'off') return null
  const source = tailSourceFromEnv(chainId, env)
  const apiToken = env.ENVIO_API_TOKEN?.trim()
  const rpcToken = env.ENVIO_HYPERRPC_TOKEN?.trim() || (source === 'hyperrpc' ? apiToken : undefined)
  const hsUrl = HYPERSYNC_URLS[chainId]
  const rpcUrl = HYPERRPC_URLS[chainId]
  const label = (l: string) => ({
    onRequest: (method: string, calls: number) => hooks.onRequest?.(l, method, calls),
    onError: (method: string, kind: TailErrorKind) => hooks.onError?.(l, method, kind),
    ...(hooks.fetch ? { fetch: hooks.fetch } : {}),
  })
  let rpm = TAIL_HYPERSYNC_RPM
  let builtHyperSync = false
  const hyperSync = (): TailTransport | null => {
    if (!hsUrl || !apiToken) return null
    builtHyperSync = true
    rpm = whole(env.MAMORU_CHAIN_TAIL_HYPERSYNC_RPM, 1, 60) ?? TAIL_HYPERSYNC_RPM
    // The proxy's and the flow-cover's share is paused with it on a 429: the token's minute is spent for both.
    return hyperSyncTailTransport({ url: hsUrl, token: apiToken, limiter: new MinuteLimiter(rpm), alsoPause: hooks.alsoPause ?? null, ...label(HYPERSYNC_TAIL_LABEL) })
  }
  const hyperRpc = (): TailTransport | null => (rpcUrl && rpcToken ? hyperRpcTransport({ url: rpcUrl, token: rpcToken, ...label(HYPERRPC_LABEL) }) : null)
  let transport: TailTransport | null
  if (source === 'hypersync') transport = hyperSync()
  else if (source === 'hyperrpc') transport = hyperRpc()
  else {
    const r = env.ENVIO_HYPERRPC_TOKEN?.trim() ? hyperRpc() : null
    const h = hyperSync()
    transport = r && h ? fallbackTransport(r, h, chainId === 143 ? 'monad' : 'chain') : (r ?? h)
  }
  if (!transport) {
    if (hsUrl || rpcUrl) console.error(`[tail] MAMORU_CHAIN_TAIL=${mode} (source ${source}) without a token for it (ENVIO_API_TOKEN, ENVIO_HYPERRPC_TOKEN): off`)
    return null
  }
  // HyperSync now or after a refusal of HyperRPC (auto): the tick is sized for HyperSync's minute either way.
  const mayHyperSync = builtHyperSync
  const periodMs = whole(env.MAMORU_CHAIN_TAIL_MS, 1_000, 60_000) ?? (mayHyperSync ? TAIL_PERIOD_HYPERSYNC_MS[chainId] : TAIL_PERIOD_MS[chainId]) ?? 20_000
  if (mayHyperSync) {
    const ticks = Math.ceil(60_000 / periodMs)
    if (ticks >= rpm) {
      console.error(`[tail] a tick every ${periodMs / 1000} s takes ${ticks} of the tail's ${rpm} HyperSync requests a minute, nothing left to catch up or roll back: off; raise MAMORU_CHAIN_TAIL_MS or MAMORU_CHAIN_TAIL_HYPERSYNC_RPM`)
      return null
    }
    // Both operators hold the token: this one keeps within what the other leaves at its default share, with a fifth
    // spare. Past it the tail does not start (it would take the proxy's and the backfill's minute).
    const other = rpmFromEnv(env)
    if (rpm + other > Math.floor(TOKEN_RPM * 0.8) - DEFAULT_HYPERSYNC_RPM) {
      console.error(`[tail] this process would send ${rpm + other} HyperSync requests a minute (tail ${rpm}, proxy and backfill ${other}); the token allows ${TOKEN_RPM} for both operators: off; lower MAMORU_HYPERSYNC_RPM here`)
      return null
    }
  }
  const spot = Number(env.MAMORU_CHAIN_TAIL_SPOT)
  const windowBlocks = tailWindowFromEnv(chainId, env)
  // otto/mamoru#547: the journal; one that cannot be opened (another chain's, held by another process) leaves the tail
  // on its JSON cursor as before, said.
  const jMode = journalModeFromEnv(env)
  let journal: ChainTailConfig['journal'] = null
  if (jMode !== 'off' && hooks.journalPath) {
    try {
      journal = { db: ChainJournal.open(hooks.journalPath, chainId), mode: jMode }
      console.log(`[journal] chain ${chainId}: ${jMode} at ${hooks.journalPath}`)
    } catch (e) {
      console.error(`[alert] chain journal ${chainId}: ${e instanceof JournalError ? e.message : 'could not be opened'}; off for this process (the tail keeps its cursor file)`)
    }
  }
  return {
    journal,
    mode,
    transport,
    periodMs,
    windowBlocks,
    spot: env.MAMORU_CHAIN_TAIL_SPOT !== undefined && env.MAMORU_CHAIN_TAIL_SPOT.trim() !== '' && Number.isFinite(spot) && spot >= 0 && spot <= 1 ? spot : 0.05,
    store: statePath ? fileTailStore(statePath) : null,
  }
}
