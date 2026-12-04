// otto/mamoru#502: the event-driven review. For an account in the `review_event_driven` scope, each review period the
// engine first asks this gate whether its full review is needed. The gate answers from what it already knows plus one
// light read: the current tick of the pools the last full review saw, from a slot0 Multicall3 shared by every engine
// of the chain (SharedSlot0, one read per period for the union of their pools).
//
// The full review (Engine.review: its own trusted observation at one block, then decide, then at most one operation)
// runs when any of these holds; otherwise the period passes with the light read only, and nothing is decided or sent:
// - an operation is open or a follow-up is due (the review drives it to its end), or another chain asked for something;
// - there is no full review yet, or the last one started REVIEW_FULL_MAX_MS ago or more (fees owed, TWAPs, time rules);
// - the chain tail told of a log naming the Safe since that review started, or the operator woke the account (new
//   engine settings);
// - the chain tail does not watch the Safe from that review's block on (funding-tail.ts covers: running, witnessed,
//   keeping up, gap-free, nothing newer of the Safe, no recent reorg): without it nothing says the Safe did not move;
// - a position was out of its range at that review (its wait and cooldown rules run on time), or the light read failed,
//   or a pool's tick moved more than REVIEW_BAND_TICKS (at most REVIEW_BAND_SPACINGS tick spacings) from the full
//   review's, or crossed the edge of one of the account's positions there.
// The light read never stands in for the observation: no decision is made on it, and every operation is decided on
// the full review's own observation, read in that review.

/** The longest the engine goes without a full review. */
export const REVIEW_FULL_MAX_MS = 3_600_000
/** How far (ticks, about 0.5 % of price) a pool's tick may move from the last full review's before a full review. */
export const REVIEW_BAND_TICKS = 50
/** And at most this many tick spacings: a stable pair (spacing 1) gets 10 ticks, about 0.1 %. */
export const REVIEW_BAND_SPACINGS = 10
/** A pool no engine asked for in this many read periods is no longer read. */
export const SLOT0_KEEP_PERIODS = 10

/** What the last full review saw, for the gate: when it started (ms), its block, the Safe and its pools' ticks. */
export type FullView = {
  at: number
  block: bigint
  safe: string
  deployed: boolean
  /** Each pool the observation read (address lowercase) and its tick then. */
  pools: { address: string; tick: number; tickSpacing: number }[]
  /** The account's positions with liquidity: their pool (address lowercase) and range. */
  ranges: { address: string; tickLower: number; tickUpper: number }[]
}

export type GateReason = 'open' | 'first' | 'max-age' | 'tail-event' | 'out-of-range' | 'unwatched' | 'light-failed' | 'out-of-band'
export type GateAnswer = { full: true; reason: GateReason } | { full: false }

/** The ticks of `addresses` now (null: not read). One Multicall3 of slot0 in the operator. */
export type Slot0Read = (addresses: readonly string[]) => Promise<Map<string, number | null>>

/**
 * The slot0 read shared by every engine of the chain: one read answers every engine asking within `ttlMs`, for the
 * union of the pools any of them asked for. A read in flight is joined when it covers what is asked.
 */
export class SharedSlot0 {
  /** Pool to when (ms) an engine last asked for it. */
  private readonly known = new Map<string, number>()
  private last: { at: number; ticks: Map<string, number | null> } | null = null
  private inflight: { addresses: Set<string>; p: Promise<Map<string, number | null>> } | null = null
  private readonly st = { reads: 0, served: 0 }

  constructor(
    private readonly read: Slot0Read,
    private readonly ttlMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  async ticks(addresses: readonly string[]): Promise<Map<string, number | null>> {
    const want = addresses.map((a) => a.toLowerCase())
    const now = this.now()
    for (const a of want) this.known.set(a, now)
    for (const [a, at] of this.known) if (now - at > SLOT0_KEEP_PERIODS * this.ttlMs) this.known.delete(a)
    this.st.served++
    const last = this.last
    if (last && this.now() - last.at < this.ttlMs && want.every((a) => last.ticks.has(a))) return last.ticks
    const f = this.inflight
    if (f && want.every((a) => f.addresses.has(a))) return f.p
    const all = new Set(this.known.keys())
    const startedAt = this.now()
    const p = this.read([...all]).then((ticks) => {
      // A pool that was not read is not kept: the next engine asking reads it again.
      const read = new Map([...ticks].filter(([, t]) => t !== null))
      if (!this.last || startedAt >= this.last.at) this.last = { at: startedAt, ticks: read }
      return ticks
    })
    this.inflight = { addresses: all, p }
    this.st.reads++
    try {
      return await p
    } finally {
      if (this.inflight?.p === p) this.inflight = null
    }
  }

  stats(): { reads: number; served: number; pools: number } {
    return { ...this.st, pools: this.known.size }
  }
}

export type ReviewGateOptions = {
  slot0: SharedSlot0
  /** Whether the chain tail watches `safe` from `block` on, for a review that started at `at` (FundingTailWatch.covers). */
  watched: (safe: string, block: bigint, deployed: boolean, at: number) => boolean
  /** A period that ended light (the operator keeps the tail's watch of the Safe asked, so it is not let go as idle). */
  onLight?: (accountKey: string, view: FullView) => void
  now?: () => number
  maxMs?: number
  bandTicks?: number
}

export class ReviewGate {
  private readonly views = new Map<string, FullView>()
  /** Account to when (ms) the tail last told of its Safe, or the operator woke it. */
  private readonly movedAt = new Map<string, number>()
  private readonly now: () => number
  private readonly st = { full: 0, light: 0, byReason: {} as Partial<Record<GateReason, number>> }

  constructor(private readonly o: ReviewGateOptions) {
    this.now = o.now ?? Date.now
  }

  /** The chain tail told of a log naming the account's Safe (or a reorg), or the operator woke it. */
  moved(accountKey: string): void {
    this.movedAt.set(accountKey, this.now())
  }

  /** A full review that reached a decision, from its own observation. */
  noteFull(accountKey: string, view: FullView): void {
    this.views.set(accountKey, view)
    // Only what was told before the review started is seen by it; anything later asks for another.
    const m = this.movedAt.get(accountKey)
    if (m !== undefined && m < view.at) this.movedAt.delete(accountKey)
  }

  forget(accountKey: string): void {
    this.views.delete(accountKey)
    this.movedAt.delete(accountKey)
  }

  /** Whether this period's review must be full (see the head of this file). `open`: the operator's own reasons. */
  async check(accountKey: string, open: boolean): Promise<GateAnswer> {
    const a = await this.decide(accountKey, open)
    if (a.full) {
      this.st.full++
      this.st.byReason[a.reason] = (this.st.byReason[a.reason] ?? 0) + 1
    } else {
      this.st.light++
      const v = this.views.get(accountKey)
      if (v) this.o.onLight?.(accountKey, v)
    }
    return a
  }

  stats(): { full: number; light: number; byReason: Partial<Record<GateReason, number>>; slot0: ReturnType<SharedSlot0['stats']> } {
    return { full: this.st.full, light: this.st.light, byReason: { ...this.st.byReason }, slot0: this.o.slot0.stats() }
  }

  private async decide(accountKey: string, open: boolean): Promise<GateAnswer> {
    if (open) return { full: true, reason: 'open' }
    const v = this.views.get(accountKey)
    if (!v) return { full: true, reason: 'first' }
    if (this.now() - v.at >= (this.o.maxMs ?? REVIEW_FULL_MAX_MS)) return { full: true, reason: 'max-age' }
    if (this.movedSince(accountKey, v)) return { full: true, reason: 'tail-event' }
    const then = new Map(v.pools.map((p) => [p.address, p.tick]))
    const inRange = (r: FullView['ranges'][number], x: number) => x >= r.tickLower && x < r.tickUpper
    if (v.ranges.some((r) => !inRange(r, then.get(r.address) ?? Number.NaN))) return { full: true, reason: 'out-of-range' }
    if (!this.o.watched(v.safe, v.block, v.deployed, v.at)) return { full: true, reason: 'unwatched' }
    const addresses = [...new Set([...v.pools.map((p) => p.address), ...v.ranges.map((r) => r.address)])]
    let ticks: Map<string, number | null>
    try {
      ticks = await this.o.slot0.ticks(addresses)
    } catch {
      return { full: true, reason: 'light-failed' }
    }
    const band = this.o.bandTicks ?? REVIEW_BAND_TICKS
    for (const p of v.pools) {
      const t = ticks.get(p.address)
      if (t === null || t === undefined) return { full: true, reason: 'light-failed' }
      const width = Math.min(band, REVIEW_BAND_SPACINGS * Math.max(1, p.tickSpacing))
      if (!Number.isFinite(width) || !Number.isFinite(p.tick) || !Number.isFinite(t)) return { full: true, reason: 'light-failed' }
      if (Math.abs(t - p.tick) > width) return { full: true, reason: 'out-of-band' }
    }
    for (const r of v.ranges) {
      const t = ticks.get(r.address)
      if (t === null || t === undefined) return { full: true, reason: 'light-failed' }
      if (!inRange(r, t)) return { full: true, reason: 'out-of-band' }
    }
    // A log told, or the tail lost the Safe, while the light read was out.
    if (this.movedSince(accountKey, v)) return { full: true, reason: 'tail-event' }
    if (!this.o.watched(v.safe, v.block, v.deployed, v.at)) return { full: true, reason: 'unwatched' }
    return { full: false }
  }

  private movedSince(accountKey: string, v: FullView): boolean {
    const m = this.movedAt.get(accountKey)
    return m !== undefined && m >= v.at
  }
}
