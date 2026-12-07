// otto/mamoru#569, spec 016: the per-candidate backoff registry. Pure: no I/O, no clock of its own (the caller passes the
// observation's block timestamp), so its schedule and its episodes are tested as a state machine (op-backoff.test.ts).
import { keccak256, toHex } from 'viem'
import { classOf, type BackoffClass, type Origin } from '@mamoru/decide'

/** OBK-S1: the first wait of a routine key, doubled per counted failure (#401's 10 min). */
export const ROUTINE_BASE_S = 600n
/** OBK-S1: the most a routine key waits: the periodic half-open probe (spec 016 (b)). */
export const ROUTINE_MAX_S = 6n * 3_600n
/** OBK-S2: counted failures in a row of a safety key retried at the next review, with no wait. */
export const SAFETY_FREE_TRIES = 2
export const SAFETY_BASE_S = 300n
/**
 * OBK-S2: the most a safety key waits before it is offered again. A try only runs inside a review, so the time between
 * two tries is at most this plus one review period: 15 + 15 = 30 min at the live period (spec 016 I1).
 */
export const SAFETY_MAX_S = 900n
/** OBK-E2: counted verdict failures that page, per class. */
export const PAGE_AFTER: Record<BackoffClass, number> = { routine: 3, safety: 2 }
/** OBK-E2: an episode this old pages whatever its codes (a wait that never ends). */
export const PAGE_AGE_S: Record<BackoffClass, bigint> = { routine: 86_400n, safety: 7_200n }
/** OBK-E1: a key due and not tried for this long closes its episode ("quiet"). */
export const QUIET_S = 86_400n

/** OBK-O2: what an op's terminal code says about the op. */
export type OutcomeClass = 'transport' | 'wait' | 'divergence' | 'verdict'

// ACCT_*: the account itself (its gas reserve) holds every candidate alike: not a verdict on any one of them.
const TRANSPORT: ReadonlySet<string> = new Set(['ACCT_GAS_RESERVE_LOW', 'OBS_RPC_UNAVAILABLE', 'OBS_BLOCK_INCONSISTENT', 'EHG_OBSERVATION_STALE', 'EHG_OBSERVATION_REORGED', 'RECON_NONCE_CONSUMED_BY_OTHER', 'BRIDGE_JOURNAL_UNAVAILABLE'])
// OP_NONCE_MOVED: another op holds the nonce (a re-quote pin, #564): it ends by itself, so it waits rather than retry every review.
const WAIT: ReadonlySet<string> = new Set(['OP_NONCE_MOVED', 'GAS_PRICE_OVER_CAP', 'INVENTORY_FULL', 'EHG_PRICE_DIVERGENCE', 'EHG_SWAP_IMPACT_OVER_LIMIT', 'EHG_TWAP_UNAVAILABLE', 'EHG_SIM_UNAVAILABLE', 'OP_DECISION_STALE', 'POLICY_PAUSED'])

/** OBK-O2. Any code not named, an unknown one included, is a verdict on the op: it fails loud. */
export function outcomeClassOf(code: string): OutcomeClass {
  if (TRANSPORT.has(code)) return 'transport'
  if (code === 'EHG_COLLECT_DIVERGENCE') return 'divergence'
  if (WAIT.has(code) || code.startsWith('SESSION_')) return 'wait'
  return 'verdict'
}

/** OBK-S1/S2: the wait after the `n`th counted failure (n >= 1) of an episode. */
export function waitAfter(cls: BackoffClass, n: number, divergence = false): bigint {
  if (cls === 'routine') {
    if (divergence) return ROUTINE_MAX_S
    const w = ROUTINE_BASE_S * 2n ** BigInt(Math.min(Math.max(n, 1) - 1, 16))
    return w > ROUTINE_MAX_S ? ROUTINE_MAX_S : w
  }
  if (n <= SAFETY_FREE_TRIES) return 0n
  const w = SAFETY_BASE_S * 2n ** BigInt(Math.min(n - SAFETY_FREE_TRIES - 1, 16))
  return w > SAFETY_MAX_S ? SAFETY_MAX_S : w
}

/** One key with an open failure episode. Times are block timestamps (seconds). */
export type BackoffEntry = {
  key: string
  origin: Origin
  cls: BackoffClass
  /** The pool (or vault) the fingerprint watches, and the position the key acts on, if any (OBK-R3). */
  pool: string
  tokenId: string | null
  grant: string
  /** Counted failures in the episode (OBK-O1), and of those the verdicts and divergences (OBK-E2). */
  count: number
  verdicts: number
  code: string
  detail: string
  /** When the episode opened, the last try ended, and when the key is due again. */
  since: bigint
  lastTry: bigint
  nextAt: bigint
  fingerprint: string
  paged: boolean
  /**
   * The page has been handed to the alert path (`takeEvents`). Stored as `paged` only once true, so a process stopped
   * between deciding a page and sending it pages again after the restart instead of never.
   */
  pageSent?: boolean
  /**
   * Spec 016 r4 (fairness): after each counted failure the key yields once: in the next review where another candidate
   * that is not failing can act, that one goes first. A failing key never takes two reviews in a row from a healthy one.
   */
  owesYield?: boolean
}

export type BackoffEvent = { type: 'page' | 'recovered' | 'cleared'; entry: BackoffEntry; why?: 'subject-gone' | 'quiet' }

/**
 * A terminal op of a key: what `note` is told. `success` is a confirmed op (OBK-O1). `triedAt`: when the op was tried
 * (its decision's block time); the next wait runs from it, not from when its end was seen (a late settlement).
 */
export type Outcome = { opId: string; key: string; origin: Origin; pool: string; tokenId: string | null; grant: string; triedAt?: bigint } & ({ success: true } | { success: false; code: string; detail: string })

/**
 * OBK-R1: what a key waits on to change, as a hash: the whole policy (canonical JSON, so a retune under the same id
 * counts), the account's positions on the key's pool, the sessions of its grant, and a release's ask. Fees, prices,
 * balances and blocks are left out: they move every review.
 */
export function fingerprintOf(input: { policy: unknown; positions: readonly { tokenId: bigint; pool?: string | null; tickLower: number; tickUpper: number; liquidity: bigint }[]; sessions: readonly { grant: string; permissionId: string; active: boolean; validUntil: number | bigint }[]; release?: { chainId: number; amount: bigint } | null }, e: Pick<BackoffEntry, 'pool' | 'grant' | 'origin'>): string {
  const ps = input.positions.filter((p) => p.pool === e.pool).map((p) => `${p.tokenId}:${p.tickLower}:${p.tickUpper}:${p.liquidity}`).sort()
  const ss = input.sessions.filter((s) => s.grant === e.grant).map((s) => `${s.permissionId}:${s.active}:${s.validUntil}`).sort()
  const rel = e.origin === 'release' && input.release ? `${input.release.chainId}:${input.release.amount}` : ''
  return keccak256(toHex(`${stableJson(input.policy)}|${ps.join(',')}|${ss.join(',')}|${rel}`))
}

/** Canonical JSON: object keys sorted, bigints as strings, Maps and Sets as sorted entries. */
export function stableJson(v: unknown): string {
  return JSON.stringify(v, (_k, x: unknown) => {
    if (typeof x === 'bigint') return x.toString()
    if (x instanceof Map) return [...x.entries()].map(([k, y]) => [String(k), y]).sort((a, b) => (a[0]! < b[0]! ? -1 : a[0]! > b[0]! ? 1 : 0))
    if (x instanceof Set) return [...x].map((y) => stableJson(y)).sort()
    if (x && typeof x === 'object' && !Array.isArray(x)) return Object.fromEntries(Object.entries(x as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
    return x
  })
}

/**
 * Spec 016: one account's keys with an open failure episode. The engine tells it each op's end (`note`), asks it at
 * the start of each review which keys wait (`blocked`, after `rearm`), and hands its events to the operator.
 * A key with no open episode has no entry: it is never blocked.
 */
export class BackoffRegistry {
  private readonly map = new Map<string, BackoffEntry>()
  private readonly noted = new Set<string>()
  /** Ops counted as a failure, with their key's episode: a late inclusion of one closes that episode only. */
  private readonly failedOps = new Map<string, bigint>()
  /** The first time this registry was asked anything: a quiet day is never counted from before this process. */
  private firstNow: bigint | null = null
  private events: BackoffEvent[] = []

  /** OBK-R2: seeded entries (from before a restart) keep their count, episode and paged flag, and are due now. */
  constructor(seed: readonly BackoffEntry[] = [], now?: bigint) {
    for (const e of seed) {
      const entry: BackoffEntry = { ...e, ...(now !== undefined ? { nextAt: now } : {}), pageSent: e.paged }
      this.map.set(e.key, entry)
      // A page decided but not sent before the restart (stored unpaged): sent now if its threshold was met.
      if (!entry.paged && (entry.verdicts >= PAGE_AFTER[entry.cls] || entry.code === 'EHG_COLLECT_DIVERGENCE')) {
        entry.paged = true
        this.events.push({ type: 'page', entry: { ...entry } })
      }
    }
  }

  entries(): BackoffEntry[] {
    return [...this.map.values()].map((e) => ({ ...e }))
  }

  /** What is stored for a restart (OBK-P1): `paged` only for a page already handed to the alert path. */
  persistable(): BackoffEntry[] {
    return [...this.map.values()].map(({ pageSent, ...e }) => ({ ...e, paged: e.paged && pageSent === true }))
  }

  get(key: string): BackoffEntry | undefined {
    const e = this.map.get(key)
    return e ? { ...e } : undefined
  }

  /** OBK-S3: the keys waiting out their backoff at `now`. */
  blocked(now: bigint): Set<string> {
    this.firstNow ??= now
    return new Set([...this.map.values()].filter((e) => e.nextAt > now).map((e) => e.key))
  }

  /** Spec 016 r4: keys due now that still owe a yield (asked first without them, see `chooseWithBackoff`). */
  yielding(now: bigint): Set<string> {
    return new Set([...this.map.values()].filter((e) => e.nextAt <= now && e.owesYield === true).map((e) => e.key))
  }

  /** Spec 016 r4: a review went to a candidate that is not failing: every key that stood aside for it has paid. */
  paid(keys: Iterable<string>): void {
    for (const k of keys) {
      const e = this.map.get(k)
      if (e) e.owesYield = false
    }
  }

  takeEvents(): BackoffEvent[] {
    const out = this.events
    this.events = []
    for (const ev of out) {
      const e = ev.type === 'page' ? this.map.get(ev.entry.key) : undefined
      if (e && e.since === ev.entry.since) e.pageSent = true
    }
    return out
  }

  /**
   * OBK-R1/R3, at the start of each review: a key whose position is gone is dropped (its episode closes); a key whose
   * fingerprint changed is due now, its count kept. Returns whether anything changed.
   */
  rearm(now: bigint, fingerprint: (e: BackoffEntry) => string, heldTokenIds: ReadonlySet<string>): boolean {
    this.firstNow ??= now
    let changed = false
    for (const [key, e] of this.map) {
      if (e.tokenId !== null && !heldTokenIds.has(e.tokenId)) {
        this.close(key, 'cleared', 'subject-gone')
        changed = true
        continue
      }
      const fp = fingerprint(e)
      if (fp === e.fingerprint) continue
      e.fingerprint = fp
      if (e.nextAt > now) e.nextAt = now
      // A change of its state is a reason to try it now, ahead of anything.
      e.owesYield = false
      changed = true
    }
    return changed
  }

  /**
   * OBK-E1/E2, after each review: a key due and untried for QUIET_S closes; an episode past its age pages once.
   * Returns whether anything changed.
   */
  sweep(now: bigint): boolean {
    this.firstNow ??= now
    let changed = false
    for (const [key, e] of this.map) {
      // Due since the end of its wait or its last try, and never before this process started (a seed is due at once).
      let dueSince = e.nextAt > e.lastTry ? e.nextAt : e.lastTry
      if (dueSince < this.firstNow) dueSince = this.firstNow
      if (now - dueSince >= QUIET_S) {
        this.close(key, 'cleared', 'quiet')
        changed = true
        continue
      }
      // Review round 3: no page by age here. An episode that is only old (one failure, never tried again) is dormant, not
      // failing; it pages by age only when it fails again (note), and closes as quiet otherwise.
    }
    return changed
  }

  /**
   * OBK-O1: one op of a key ended. Each opId counts once. A success closes the episode; a transport fault changes
   * nothing; any other code is a counted failure that sets the next try (OBK-S1/S2) and may page (OBK-E2).
   * Returns whether anything changed.
   */
  /** Whether this op was already told (the caller skips building its outcome). */
  seen(opId: string): boolean {
    return this.noted.has(opId)
  }

  /**
   * An op counted as a failure that was included after all (a late inclusion, #140): its episode closes as a success.
   * Once per op.
   */
  lateSuccess(opId: string, key: string): boolean {
    const since = this.failedOps.get(opId)
    if (since === undefined) return false
    this.failedOps.delete(opId)
    // Only the episode that op failed in: a newer one of the same key is not resolved by an old op.
    if (this.map.get(key)?.since !== since) return false
    this.close(key, 'recovered')
    return true
  }

  note(o: Outcome, now: bigint, fingerprint: string): boolean {
    this.firstNow ??= now
    if (this.noted.has(o.opId)) return false
    this.noted.add(o.opId)
    if (o.success) {
      if (!this.map.has(o.key)) return false
      this.close(o.key, 'recovered')
      return true
    }
    const k = outcomeClassOf(o.code)
    if (k === 'transport') {
      // Neither success nor failure, but a try: the key is not quiet (OBK-E1).
      const cur = this.map.get(o.key)
      if (cur && now > cur.lastTry) cur.lastTry = now
      return false
    }
    const cls = classOf(o.origin)
    const prev = this.map.get(o.key)
    // The try's own time (never later than now): a failure seen at a later review still waits from when it was tried.
    const tried = o.triedAt !== undefined && o.triedAt < now ? o.triedAt : now
    const e: BackoffEntry = prev ?? { key: o.key, origin: o.origin, cls, pool: o.pool, tokenId: o.tokenId, grant: o.grant, count: 0, verdicts: 0, code: o.code, detail: o.detail, since: tried, lastTry: tried, nextAt: tried, fingerprint, paged: false }
    this.failedOps.set(o.opId, e.since)
    e.count += 1
    if (k !== 'wait') e.verdicts += 1
    e.code = o.code
    e.detail = o.detail
    if (tried > e.lastTry) e.lastTry = tried
    e.grant = o.grant
    e.fingerprint = fingerprint
    e.nextAt = tried + waitAfter(cls, e.count, k === 'divergence')
    e.owesYield = true
    this.map.set(o.key, e)
    if (!e.paged && (k === 'divergence' || e.verdicts >= PAGE_AFTER[cls] || now - e.since >= PAGE_AGE_S[cls])) {
      e.paged = true
      this.events.push({ type: 'page', entry: { ...e } })
    }
    return true
  }

  private close(key: string, type: 'recovered' | 'cleared', why?: 'subject-gone' | 'quiet'): void {
    const e = this.map.get(key)
    if (!e) return
    this.map.delete(key)
    if (e.paged) this.events.push({ type, entry: { ...e }, ...(why ? { why } : {}) })
  }
}

/**
 * Spec 016 r4, the choice with the backoff, as the engine makes it: first without the keys that wait (`blocked`) and
 * those that owe a yield; when that offers something, it goes and the yielding keys have paid. Only when nothing else can
 * act are the yielding keys offered (in the choice order). A yield is paid only to a candidate that is not failing, so
 * with k failing keys a healthy one runs at least every k + 1 reviews and each failing one is tried within k + 1 too.
 */
export function chooseWithBackoff<D extends { proposal: unknown | null; candidateKey?: string }>(registry: BackoffRegistry, now: bigint, decideWith: (blocked: ReadonlySet<string>) => D): D {
  const hard = registry.blocked(now)
  const soft = registry.yielding(now)
  if (soft.size === 0) return decideWith(hard)
  const first = decideWith(new Set([...hard, ...soft]))
  if (first.proposal) {
    // Paid only to a candidate that is not failing itself: two failing keys never take turns past a healthy one.
    if (!first.candidateKey || !registry.get(first.candidateKey)) registry.paid(soft)
    return first
  }
  return decideWith(hard)
}

