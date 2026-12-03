// otto/mamoru#499: the block clock of the proxy. One `safe` and one `finalized` block per chain, read once per window
// and served to every loop; blocks at or below the safe block, by number, served again for a short while; and the code
// of a deployed account, served for good once it was read at or below the safe block.
//
// Freshness is by caller. The loops that only display or account (CLOCK_TOLERANT) take a longer window: the head, the
// `latest` block and the safe and finalized tags up to CLOCK_MS / TAG_CLOCK_MS old. Every other loop, among them the
// engine's observation before an operation, the review and every sender, gets them as before: at most the proxy's head
// share (HEAD_TTL_MS, one second) old, so no decision is made on an older view of the chain than today.
//
// Why an older safe or finalized block is never wrong: both only move forward, and every reader uses them as a lower
// bound (a cursor stops at it, a deposit or a receipt at or below it counts as settled). An older one makes a reader wait
// a little longer, never treat as settled what is not.
//
// A block at or below the safe block (as a trusted provider last reported it, decided when the request is sent) is
// served again for SAFE_HEADER_TTL_MS, to the display loops only: a safe block can still be replaced by an L1 reorg, so
// every hash check a decision loop makes (the engine's cursor and slice brackets, its final check) reaches a provider
// above the finalized block. Under the finalized block the read cache keeps a header for good (read-cache.ts), for
// every loop.
//
// Code: a contract's code does not change once deployed (no SELFDESTRUCT outside its creation transaction since
// Cancun). Code read at a block at or below the finalized block is that account's code at every later block for good;
// it is served for `latest` and for any block at or above that one, to every loop. Code seen only at a safe block is
// never kept (its deployment could still be reorged out). An empty answer is never kept (a Safe not yet deployed is
// asked again every time), nor an EIP-7702 delegation (0xef0100...), which its owner can change.

import type { Component } from './metrics.ts'

/** Loops that only display or account: they may read the head and the safe/finalized tags from the longer window. */
export const CLOCK_TOLERANT: ReadonlySet<Component> = new Set<Component>(['snapshot', 'usage', 'deposits'])

/** How long one head read serves the tolerant loops (a time: 20 Base blocks at 200 ms, 13 Monad blocks at 300 ms). */
export const CLOCK_MS = 4_000
/** How long one read of the safe or finalized tag serves the tolerant loops. */
export const TAG_CLOCK_MS = 60_000
/** How long a block at or below the safe block is served again, to the display loops. */
export const SAFE_HEADER_TTL_MS = 30_000
/** Accounts whose code is kept at most. */
export const CODE_MAX = 4_096
/** Blocks at or below the safe block kept at most. */
const SAFE_HEADERS_MAX = 256

type Envelope = { jsonrpc?: string; id?: unknown; result?: unknown; error?: unknown }
type Req = { method: string; params?: unknown[] }

export type ClockStats = { tagShared: number; tagAsked: number; safeBlockHits: number; codeHits: number; headClockShared: number; safe: string | null }

const hexNum = (v: unknown): bigint | null => (typeof v === 'string' && /^0x[0-9a-fA-F]+$/.test(v) ? BigInt(v) : null)
const good = (r: Envelope | null | undefined): boolean => !!r && !r.error && r.result !== null && r.result !== undefined

/** A block-by-tag read the clock serves: `eth_getBlockByNumber` of `safe` or `finalized`. */
export function clockTag(msg: Req): 'safe' | 'finalized' | null {
  if (msg.method !== 'eth_getBlockByNumber') return null
  const t = msg.params?.[0]
  return t === 'safe' || t === 'finalized' ? t : null
}

export class BlockClock {
  private readonly tags = new Map<string, { p: Promise<Envelope>; at: number }>()
  private readonly blocks = new Map<string, { r: Envelope; at: number }>()
  private readonly code = new Map<string, { since: bigint; r: Envelope }>()
  private safe: bigint | null = null
  private stats = { tagShared: 0, tagAsked: 0, safeBlockHits: 0, codeHits: 0, headClockShared: 0 }

  constructor(
    /** The window of a fresh loop (the proxy's head share). */
    private readonly freshMs: number,
    private readonly tagClockMs = TAG_CLOCK_MS,
    private readonly safeHeaderTtlMs = SAFE_HEADER_TTL_MS,
    private readonly onFinalized: (block: unknown) => void = () => {},
  ) {}

  /** The highest safe block a trusted provider reported, or null. */
  safeBlock(): bigint | null {
    return this.safe
  }

  /** A head read shared with a tolerant loop past the fresh window (counted only). */
  noteHeadShared(): void {
    this.stats.headClockShared++
  }

  /**
   * The `safe` or `finalized` block: one read shared by every request within the window of the caller (`tolerant`: the
   * longer one). `ask` reads it from the trusted providers and returns the JSON-RPC answer; an error is never served past
   * the requests already waiting for it.
   */
  tag(msg: Req, tolerant: boolean, ask: () => Promise<Envelope>): Promise<Envelope> {
    const tag = clockTag(msg)!
    const k = `${tag}:${msg.params?.[1] === true}`
    const now = Date.now()
    const window = tolerant ? Math.max(this.tagClockMs, this.freshMs) : this.freshMs
    const e = this.tags.get(k)
    if (e && now - e.at < window && now >= e.at) {
      this.stats.tagShared++
      return e.p
    }
    this.stats.tagAsked++
    const mine = { at: now, p: ask() }
    this.tags.set(k, mine)
    mine.p.then(
      (r) => {
        if (!good(r)) {
          if (this.tags.get(k) === mine) this.tags.delete(k)
          return
        }
        if (tag === 'safe') this.noteSafe(r, msg.params?.[1] === true, mine.at)
        else this.onFinalized(r.result)
      },
      () => {
        if (this.tags.get(k) === mine) this.tags.delete(k)
      },
    )
    return mine.p
  }

  private noteSafe(r: Envelope, full: boolean, at: number): void {
    const n = hexNum((r.result as { number?: unknown } | null)?.number)
    if (n === null) return
    if (this.safe === null || n > this.safe) this.safe = n
    // The safe block itself, by number: the reader that asked for `safe` reads it again by number moments later.
    this.keepBlock(n, full, (r as { result: unknown }).result, at)
  }

  private keepBlock(n: bigint, full: boolean, block: unknown, at: number): void {
    const k = `${n}:${full}`
    this.blocks.delete(k)
    this.blocks.set(k, { r: { jsonrpc: '2.0', result: block }, at })
    while (this.blocks.size > SAFE_HEADERS_MAX) this.blocks.delete(this.blocks.keys().next().value as string)
  }

  /** Whether `msg` reads a block by a number at or below the known safe block (decided now, when it is sent). */
  underSafe(msg: Req): bigint | null {
    if (msg.method !== 'eth_getBlockByNumber' || this.safe === null) return null
    const n = hexNum(msg.params?.[0])
    return n !== null && n <= this.safe ? n : null
  }

  /** A block at or below the safe block answered in the last SAFE_HEADER_TTL_MS, or undefined. */
  blockHit(msg: Req): Envelope | undefined {
    const n = this.underSafe(msg)
    if (n === null) return undefined
    const k = `${n}:${msg.params?.[1] === true}`
    const e = this.blocks.get(k)
    if (!e) return undefined
    const age = Date.now() - e.at
    if (age >= this.safeHeaderTtlMs || age < 0) {
      this.blocks.delete(k)
      return undefined
    }
    this.stats.safeBlockHits++
    return e.r
  }

  /** Keeps a block read by a number that was at or below the safe block when the request was sent (`n`, from underSafe). */
  noteBlock(msg: Req, n: bigint, r: Envelope, sentAt: number): void {
    if (!good(r)) return
    const got = hexNum((r.result as { number?: unknown }).number)
    if (got !== n) return
    this.keepBlock(n, msg.params?.[1] === true, r.result, sentAt)
  }

  /** The kept code of an account for this eth_getCode, or undefined. */
  codeHit(msg: Req): Envelope | undefined {
    if (msg.method !== 'eth_getCode') return undefined
    const addr = msg.params?.[0]
    if (typeof addr !== 'string') return undefined
    const c = this.code.get(addr.toLowerCase())
    if (!c) return undefined
    const b = msg.params?.[1]
    const n = hexNum(b)
    const served = b === undefined || b === 'latest' || b === 'pending' || b === 'safe' ? true : n !== null ? n >= c.since : false
    if (!served) return undefined
    this.stats.codeHits++
    return c.r
  }

  /** Where an eth_getCode was pinned at or below `finalized` when sent: its block, else null (then nothing is kept). */
  codeUnderFinal(msg: Req, finalized: bigint | null): bigint | null {
    if (msg.method !== 'eth_getCode' || finalized === null) return null
    const n = hexNum(msg.params?.[1])
    return n !== null && n <= finalized ? n : null
  }

  /** Keeps an account's code read at `n` (at or below the finalized block when sent): non-empty, not a 7702 delegation. */
  noteCode(msg: Req, n: bigint, r: Envelope): void {
    if (!good(r) || typeof r.result !== 'string') return
    const code = r.result.toLowerCase()
    if (!/^0x[0-9a-f]*$/.test(code) || /^0x0*$/.test(code) || code.startsWith('0xef0100')) return
    const addr = String(msg.params?.[0]).toLowerCase()
    const cur = this.code.get(addr)
    if (cur && cur.since <= n) return
    this.code.delete(addr)
    this.code.set(addr, { since: n, r: { jsonrpc: '2.0', result: r.result } })
    while (this.code.size > CODE_MAX) this.code.delete(this.code.keys().next().value as string)
  }

  snapshot(): ClockStats {
    return { ...this.stats, safe: this.safe === null ? null : this.safe.toString() }
  }
}
