import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { BudgetBook, type BudgetLeft, type BudgetSnapshot } from './rpc-budget.ts'

// ---- Alchemy compute-unit estimate -----------------------------------------------------------

/** Per-method CU cost, Alchemy's published table restricted to the methods this operator calls. An estimate, not a bill. */
export const CU_TABLE: Record<string, number> = {
  eth_call: 26,
  eth_getLogs: 75,
  eth_blockNumber: 10,
  eth_getBalance: 19,
  eth_getBlockByNumber: 16,
  eth_getTransactionReceipt: 15,
  eth_getCode: 19,
  eth_chainId: 0,
  eth_estimateGas: 87,
  eth_sendRawTransaction: 250,
  eth_gasPrice: 19,
}
export const DEFAULT_CU = 26

export function cuFor(method: string): number {
  return CU_TABLE[method] ?? DEFAULT_CU
}

/** QuickNode bills every method the operator calls on Base at 20 API credits (quicknode.com/api-credits/base, 2 Nov 2026). */
export const QUICKNODE_CREDITS_PER_CALL = 20
const isQuickNode = (provider: string) => /quiknode\.pro/i.test(provider)

/** Methods this operator actually calls. An unexpected method name (a bug, or any future caller
 * that is not careful) folds into "other" instead of creating a new permanent bucket, so the
 * number of method buckets per provider is always bounded. */
const KNOWN_METHODS = new Set(Object.keys(CU_TABLE))
const OTHER_METHOD = 'other'
function methodKey(method: string): string {
  return KNOWN_METHODS.has(method) ? method : OTHER_METHOD
}

// ---- RPC traffic counters ---------------------------------------------------------------------

export type ErrorClass = 'rateCapacity' | 'invalidParams' | 'timeout' | 'other'

// ---- redaction -----------------------------------------------------------------------------

/**
 * Coerces anything to a string without ever throwing. A plain `String(x)`/template coercion
 * assumes `x` has a usable `toString`/`valueOf`/`Symbol.toPrimitive` — false for a null-prototype
 * object (no inherited `toString` at all), an object whose `toString`/`Symbol.toPrimitive` throws
 * on purpose, or a revoked `Proxy` (every operation on one throws, including `instanceof` and
 * property reads). This is the one place in the file that turns an arbitrary, possibly hostile or
 * malformed, `unknown` value into a string: every classifier and logger below that has to handle
 * "whatever a caught exception, a decoded revert reason, or a replayed state file happens to be"
 * goes through this first. `JSON.stringify` (not `String`) is used for objects because it only
 * needs their own enumerable data properties, never a `toString`/`valueOf` call — so it already
 * sidesteps the null-prototype/missing-toString case; the single `try/catch` around the whole body
 * catches everything else (a throwing `toJSON`, a circular structure, a revoked proxy at any step).
 */
function safeStringify(v: unknown): string {
  try {
    if (v == null) return ''
    if (typeof v === 'string') return v
    if (v instanceof Error) return typeof v.message === 'string' ? v.message : safeStringify(v.message)
    return typeof v === 'object' ? (JSON.stringify(v) ?? '') : String(v)
  } catch {
    return ''
  }
}

const URL_RE = /\bhttps?:\/\/[^\s"'<>]+/gi
const KEYVAL_RE = /\b(key|token|secret|apikey|api_key|auth|authorization)\s*[:=]\s*[^\s&"']+/gi
/** A run of 24+ opaque characters (no spaces/punctuation that would break up ordinary prose) — the shape of an API key, a hash, or a long hex blob, not of an English sentence. */
const LONG_OPAQUE_RE = /\b[A-Za-z0-9_-]{24,}\b/g
const REDACT_MAX_LEN = 160

/**
 * Strips anything secret-shaped out of an upstream error message (or our own log line) before it
 * is kept for /metrics or printed: a URL collapses to its scheme+host (an Alchemy URL's path is
 * where the API key lives), a `key=`/`token=`/`secret=`-shaped fragment is redacted, and any other
 * long opaque run (a key or hash not wrapped in a URL) is redacted too. Capped to a fixed length.
 * Takes `unknown`, not just `string`, and never throws regardless of what is handed in (see `safeStringify`).
 */
export function redactSecrets(message: unknown): string {
  let out = safeStringify(message)
  out = out.replace(URL_RE, (url) => {
    try {
      const u = new URL(url)
      return `${u.protocol}//${u.hostname}`
    } catch {
      return '[url]'
    }
  })
  out = out.replace(KEYVAL_RE, (_m, k: string) => `${k}=[redacted]`)
  out = out.replace(LONG_OPAQUE_RE, '[redacted]')
  return out.length > REDACT_MAX_LEN ? `${out.slice(0, REDACT_MAX_LEN)}…` : out
}

/** The `${redacted first line}` fragment `logErr` builds, exposed so this file's own failure paths
 * (persistence, load, metrics recording) can use the low-level redactor directly instead of calling
 * `logErr` — those paths run precisely when something already went wrong, so they must not depend
 * on any more machinery than `safeStringify`/`redactSecrets` themselves. */
export function redactedLine(v: unknown): string {
  return redactSecrets(safeStringify(v).split('\n')[0]?.trim() ?? '')
}

/** Classifies an upstream failure for the metrics counters. Order matters: invalid-params and
 * timeout are checked before the broader rate/capacity pattern, which also matches the word
 * "timeout" in some provider messages. Never throws: `err` (or `err.code`/`err.message`) can be
 * anything — a revoked Proxy, a null-prototype object — so even reading the properties is wrapped,
 * not just coercing them (see `safeStringify`). */
export function classifyRpcError(status: number | undefined, err: { code?: number; message?: unknown } | null | undefined): ErrorClass {
  let code: unknown
  let rawMessage: unknown
  try {
    code = err?.code
    rawMessage = err?.message
  } catch {
    code = undefined
    rawMessage = undefined
  }
  const msg = safeStringify(rawMessage)
  if (code === -32602 || /invalid param/i.test(msg)) return 'invalidParams'
  if (/time ?out|aborted/i.test(msg)) return 'timeout'
  if (status === 429 || code === 429 || code === -32005 || /rate|capacity|limit exceeded|compute units|too many|throughput|temporar/i.test(msg)) return 'rateCapacity'
  return 'other'
}

/**
 * The one way an engine/review/armed/reconcile/owner/bundler/relayer log line prints an error or a
 * revert/review detail: `${tag} ${redacted first line}` via console.error. `e` may be an Error, a
 * plain string, or anything else — whatever shape a catch block or a decoded revert reason happens
 * to be, including a hostile or malformed one (see `safeStringify`). Never logs more than one line,
 * never logs it unredacted, and never itself throws — a logging call must not be able to crash the
 * code path it was logging a failure for.
 */
export function logErr(tag: string, e: unknown): void {
  const line = redactedLine(e)
  console.error(line ? `${tag} ${line}` : tag)
}

/** Runs `fn`; any throw is logged and swallowed. Metrics must never break the request/review they are measuring. */
export function safeMetrics(fn: () => void): void {
  try {
    fn()
  } catch (e) {
    console.error(`[metrics] recording failed, ignored: ${redactedLine(e)}`)
  }
}

type ErrorCounts = { rateCapacity: number; invalidParams: number; timeout: number; other: number }
export type RpcCounters = { requests: number; errors: ErrorCounts; fallbacks: number; getLogsChunks: number; cuEstimate: number }
/** JSON-safe shape, used only for the persisted file and the public payload: provider host label -> method -> counters. */
export type RpcSnapshot = Record<string, Record<string, RpcCounters>>
type HourEntry = { hourStart: number; data: RpcSnapshot }

const HOUR_MS = 3_600_000
const RING_HOURS = 48
/** Distinct provider labels retained; beyond this every further new label folds into "other" too.
 * The provider list is operator-controlled (the upstream URL + MAMORU_RPC_FALLBACKS), so this is
 * defense in depth rather than a response to an untrusted input, matching the method allowlist. */
const MAX_PROVIDERS = 16
const OTHER_PROVIDER = 'other'
/** Keyed providers billed per call (Alchemy CU, QuickNode credits) keep their own label past the cap, so the budget
 * brake and the ops alert, which read the bill by label, never lose them in "other" (otto/mamoru#305). */
const isBilled = (provider: string) => /alchemy|quiknode\.pro/i.test(provider)

/** How a logical eth_getLogs range ended on the provider that read it: accepted with a witness, or why it was rejected. */
export type LogRangeOutcome = 'accepted' | 'no_witness' | 'hash_mismatch' | 'provider_error'
export type LogRangeCounters = Record<LogRangeOutcome, number>

function emptyCounters(): RpcCounters {
  return { requests: 0, errors: { rateCapacity: 0, invalidParams: 0, timeout: 0, other: 0 }, fallbacks: 0, getLogsChunks: 0, cuEstimate: 0 }
}

function isFiniteNonNegative(n: unknown): n is number {
  return typeof n === 'number' && Number.isFinite(n) && n >= 0
}

const ERROR_KEYS = ['rateCapacity', 'invalidParams', 'timeout', 'other'] as const

/** True only for a well-formed counters object; anything else is dropped on load rather than trusted (a hand-edited or corrupted state file must not crash the operator). */
function isValidCounters(v: unknown): v is RpcCounters {
  if (!v || typeof v !== 'object') return false
  const c = v as Partial<RpcCounters>
  if (!isFiniteNonNegative(c.requests) || !isFiniteNonNegative(c.fallbacks) || !isFiniteNonNegative(c.getLogsChunks) || !isFiniteNonNegative(c.cuEstimate)) return false
  const e = c.errors as Partial<ErrorCounts> | null | undefined
  if (!e || typeof e !== 'object') return false
  return ERROR_KEYS.every((k) => isFiniteNonNegative(e[k]))
}

/**
 * Map<provider, Map<method, counters>>: the only representation ever mutated at runtime. A plain
 * object keyed by caller-influenced strings (`{}[method]`) inherits `Object.prototype` members
 * (`toString`, `constructor`, `__proto__`, ...): a method or provider label equal to one of those
 * names reads back a function/object instead of `undefined`, so `??=` never initializes real
 * counters and the first counter mutation throws. `Map` has no such inherited-key hazard — every
 * key, including "toString" or "__proto__", behaves like any other string. Bounded by the method
 * allowlist and MAX_PROVIDERS regardless.
 */
class Buckets {
  private providers = new Map<string, Map<string, RpcCounters>>()

  private providerKey(provider: string): string {
    if (this.providers.has(provider) || this.providers.size < MAX_PROVIDERS || isBilled(provider)) return provider
    return OTHER_PROVIDER
  }

  get(provider: string, method: string): RpcCounters {
    const pKey = this.providerKey(provider)
    const mKey = methodKey(method)
    let byMethod = this.providers.get(pKey)
    if (!byMethod) this.providers.set(pKey, (byMethod = new Map()))
    let c = byMethod.get(mKey)
    if (!c) byMethod.set(mKey, (c = emptyCounters()))
    return c
  }

  /** Merges in validated counters loaded from disk (used once, at construction). Malformed entries are dropped silently. */
  load(json: RpcSnapshot): void {
    for (const [provider, byMethod] of Object.entries(json)) {
      if (!byMethod || typeof byMethod !== 'object') continue
      for (const [method, counters] of Object.entries(byMethod)) {
        if (!isValidCounters(counters)) continue
        const dest = this.get(provider, method)
        dest.requests += counters.requests
        dest.fallbacks += counters.fallbacks
        dest.getLogsChunks += counters.getLogsChunks
        dest.cuEstimate += counters.cuEstimate
        for (const k of ERROR_KEYS) dest.errors[k] += counters.errors[k]
      }
    }
  }

  /** Requests over every method of the providers `match` accepts. */
  requestsOf(match: (provider: string) => boolean): number {
    let total = 0
    for (const [provider, byMethod] of this.providers) if (match(provider)) for (const c of byMethod.values()) total += c.requests
    return total
  }

  /** CU estimate over every provider and method of this bucket. */
  cuTotal(): number {
    let total = 0
    for (const byMethod of this.providers.values()) for (const c of byMethod.values()) total += c.cuEstimate
    return total
  }

  toJSON(): RpcSnapshot {
    const out: RpcSnapshot = Object.create(null) as RpcSnapshot
    for (const [provider, byMethod] of this.providers) {
      const outMethod: Record<string, RpcCounters> = Object.create(null) as Record<string, RpcCounters>
      for (const [method, counters] of byMethod) outMethod[method] = { ...counters, errors: { ...counters.errors } }
      out[provider] = outMethod
    }
    return out
  }
}

/**
 * RPC traffic counters for the loopback proxy: cumulative since the state file was created (not
 * just since this process booted — the ring and the cumulative totals both survive a restart),
 * plus a rolling per-hour ring for the last 48h. Persisted to `stateDir/rpc-usage.json`, written
 * at most once a minute and always atomically (tmp file + rename, like state.ts).
 */
/** Requests and CU of each method, over every key of the bucket (providers, or components). */
function totalsByMethod(b: Buckets): Map<string, { requests: number; cuEstimate: number }> {
  const out = new Map<string, { requests: number; cuEstimate: number }>()
  for (const byMethod of Object.values(b.toJSON())) {
    for (const [method, c] of Object.entries(byMethod)) {
      const t = out.get(method) ?? { requests: 0, cuEstimate: 0 }
      t.requests += c.requests
      t.cuEstimate += c.cuEstimate
      out.set(method, t)
    }
  }
  return out
}

/**
 * Makes the components of a bucket add up to its providers: whatever `total` counted and no component did goes
 * to `unlabelled`, method by method. Run once, on load; a file that already adds up is left as it is.
 */
function fileUnlabelled(total: Buckets, byComponent: Buckets): void {
  const counted = totalsByMethod(byComponent)
  for (const [method, t] of totalsByMethod(total)) {
    const requests = Math.max(0, t.requests - (counted.get(method)?.requests ?? 0))
    const cuEstimate = Math.max(0, t.cuEstimate - (counted.get(method)?.cuEstimate ?? 0))
    // Sums of a damaged file can overflow: a figure that is not a finite number is not filed, and would not load back.
    if (!Number.isFinite(requests) || !Number.isFinite(cuEstimate)) continue
    if (requests === 0 && cuEstimate === 0) continue
    const c = byComponent.get('unlabelled', method)
    c.requests += requests
    c.cuEstimate += cuEstimate
  }
}

/** What is counted per component: requests and CU. Errors, fallbacks and log chunks are counted per provider only. */
export type ComponentCounters = { requests: number; cuEstimate: number }
export type ComponentSnapshot = Record<string, Record<string, ComponentCounters>>

function componentView(b: Buckets): ComponentSnapshot {
  const out: ComponentSnapshot = Object.create(null) as ComponentSnapshot
  for (const [component, byMethod] of Object.entries(b.toJSON())) {
    const m: Record<string, ComponentCounters> = Object.create(null) as Record<string, ComponentCounters>
    for (const [method, c] of Object.entries(byMethod)) m[method] = { requests: c.requests, cuEstimate: c.cuEstimate }
    out[component] = m
  }
  return out
}

/**
 * Who made a request: the loops of the operator, as the loopback proxy is told by the path it was called on. A closed set.
 * `operator` is the operator's client outside any named loop (rpc-scope.ts); `watcher` is the armed watcher's balance batch.
 */
export const COMPONENTS = ['engine', 'watcher', 'operator', 'relayer', 'snapshot', 'armed', 'returns', 'oneauth', 'releases', 'usage', 'deposits', 'bridge', 'http', 'review', 'reconcile', 'relayers', 'remotes', 'held', 'tail', 'fleet', 'recovery', 'principal'] as const
export type Component = (typeof COMPONENTS)[number] | 'unlabelled'

export function componentOf(pathname: string): Component {
  const m = /^\/c\/([a-z]+)\/?$/.exec(pathname)
  return m && (COMPONENTS as readonly string[]).includes(m[1]!) ? (m[1] as Component) : 'unlabelled'
}

/** Hourly buckets persisted as `{ hourStart, data }` entries; malformed ones are dropped. */
function loadRing(entries: unknown[], into: Map<number, Buckets>): void {
  for (const e of entries) {
    const hourStart = (e as { hourStart?: unknown } | null)?.hourStart
    const data = (e as { data?: unknown } | null)?.data
    if (typeof hourStart !== 'number' || !Number.isFinite(hourStart) || !data || typeof data !== 'object' || Array.isArray(data)) continue
    const b = new Buckets()
    b.load(data as RpcSnapshot)
    into.set(hourStart, b)
  }
}

export class RpcMetrics {
  private cumulative = new Buckets()
  private ring = new Map<number, Buckets>()
  /** The same traffic by component and method (the provider key of these buckets is the component). */
  private byComponent = new Buckets()
  private byComponentRing = new Map<number, Buckets>()
  /**
   * otto/mamoru#499: requests the proxy answered without asking any provider (block clock, read cache, a read shared in
   * flight), by component and method: what the caches save, beside what reached a provider (`byComponent`).
   */
  private saved = new Buckets()
  private savedRing = new Map<number, Buckets>()
  private lastPersistAt = 0
  private readonly file: string
  /** Log ranges per provider since this process started (in memory only, like the engine health). */
  private logRanges = new Map<string, LogRangeCounters>()
  /** otto/mamoru#608: history ranges a provider with a quota was not asked for (its history cap spent), by component then provider, since boot. */
  private historyCapped = new Map<string, Map<string, number>>()

  /** otto/mamoru#418: each provider's use in its quota cycle against its monthly budget, persisted with the counters. */
  private readonly budget: BudgetBook

  constructor(private readonly stateDir: string, budget?: BudgetBook) {
    this.file = join(stateDir, 'rpc-usage.json')
    this.budget = budget ?? new BudgetBook()
    this.load()
  }

  private load(): void {
    if (!existsSync(this.file)) return
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8')) as { cumulative?: unknown; ring?: unknown }
      if (raw.cumulative && typeof raw.cumulative === 'object' && !Array.isArray(raw.cumulative)) this.cumulative.load(raw.cumulative as RpcSnapshot)
      this.budget.load((raw as { budget?: unknown }).budget)
      const comp = (raw as { components?: { cumulative?: unknown; ring?: unknown } }).components
      if (comp?.cumulative && typeof comp.cumulative === 'object' && !Array.isArray(comp.cumulative)) this.byComponent.load(comp.cumulative as RpcSnapshot)
      if (Array.isArray(comp?.ring)) loadRing(comp.ring, this.byComponentRing)
      const saved = (raw as { saved?: { cumulative?: unknown; ring?: unknown } }).saved
      if (saved?.cumulative && typeof saved.cumulative === 'object' && !Array.isArray(saved.cumulative)) this.saved.load(saved.cumulative as RpcSnapshot)
      if (Array.isArray(saved?.ring)) loadRing(saved.ring, this.savedRing)
      if (Array.isArray(raw.ring)) {
        for (const e of raw.ring) {
          if (!e || typeof e !== 'object') continue
          const hourStart = (e as { hourStart?: unknown }).hourStart
          const data = (e as { data?: unknown }).data
          if (typeof hourStart !== 'number' || !Number.isFinite(hourStart) || !data || typeof data !== 'object' || Array.isArray(data)) continue
          const b = new Buckets()
          b.load(data as RpcSnapshot)
          this.ring.set(hourStart, b)
        }
      }
      // Traffic counted before the components existed, or by a version that did not count them, has no component.
      fileUnlabelled(this.cumulative, this.byComponent)
      for (const [hourStart, total] of this.ring) {
        let hour = this.byComponentRing.get(hourStart)
        if (!hour) this.byComponentRing.set(hourStart, (hour = new Buckets()))
        fileUnlabelled(total, hour)
      }
      this.pruneRing(Date.now())
    } catch (e) {
      console.error(`[metrics] failed to load ${this.file}, starting empty: ${redactedLine(e)}`)
    }
  }

  private pruneRing(now: number): void {
    const cutoff = now - RING_HOURS * HOUR_MS
    for (const h of this.ring.keys()) if (h < cutoff) this.ring.delete(h)
    for (const h of this.byComponentRing.keys()) if (h < cutoff) this.byComponentRing.delete(h)
    for (const h of this.savedRing.keys()) if (h < cutoff) this.savedRing.delete(h)
  }

  private hourBuckets(now: number): Buckets {
    const hourStart = Math.floor(now / HOUR_MS) * HOUR_MS
    let b = this.ring.get(hourStart)
    if (!b) {
      b = new Buckets()
      this.ring.set(hourStart, b)
      this.pruneRing(now)
    }
    return b
  }

  /** One attempt sent to `provider` for `method` (whatever the outcome). `isChunk` marks a sub-request of a split eth_getLogs range. */
  recordRequest(provider: string, method: string, isChunk: boolean, now: number = Date.now(), component: Component | undefined, endpoint: string): void {
    component = component ?? 'unlabelled'
    // CU estimate only makes sense against Alchemy's billed usage; other providers are free-tier/public and are not billed per-request.
    const cu = /alchemy/i.test(provider) ? cuFor(method) : 0
    for (const b of [this.cumulative, this.hourBuckets(now)]) {
      const c = b.get(provider, method)
      c.requests++
      if (isChunk) c.getLogsChunks++
      c.cuEstimate += cu
    }
    const hourStart = Math.floor(now / HOUR_MS) * HOUR_MS
    let hour = this.byComponentRing.get(hourStart)
    if (!hour) this.byComponentRing.set(hourStart, (hour = new Buckets()))
    for (const b of [this.byComponent, hour]) {
      const c = b.get(component, method)
      c.requests++
      c.cuEstimate += cu
    }
    // An alert line crossed is saved before it is written: a restart must not page again for it.
    if (!this.budget.record(provider, endpoint, method, now, () => this.persist(now))) this.maybePersist(now)
  }

  /** otto/mamoru#499: one request of `component` answered without any provider request (cuEstimate: the Alchemy CU it would have cost). */
  recordSaved(component: Component, method: string, now: number = Date.now()): void {
    const hourStart = Math.floor(now / HOUR_MS) * HOUR_MS
    let hour = this.savedRing.get(hourStart)
    if (!hour) {
      this.savedRing.set(hourStart, (hour = new Buckets()))
      this.pruneRing(now)
    }
    for (const b of [this.saved, hour]) {
      const c = b.get(component, method)
      c.requests++
      c.cuEstimate += cuFor(method)
    }
    this.maybePersist(now)
  }

  recordError(provider: string, method: string, cls: ErrorClass, now: number = Date.now()): void {
    for (const b of [this.cumulative, this.hourBuckets(now)]) b.get(provider, method).errors[cls]++
    this.maybePersist(now)
  }

  /** `provider` is the one just abandoned (its attempts failed), not the one picked up next. */
  recordFallback(provider: string, method: string, now: number = Date.now()): void {
    for (const b of [this.cumulative, this.hourBuckets(now)]) b.get(provider, method).fallbacks++
    this.maybePersist(now)
  }

  /** One logical eth_getLogs range read from `provider`: accepted, or rejected and why. */
  recordLogRange(provider: string, outcome: LogRangeOutcome): void {
    const key = this.logRanges.has(provider) || this.logRanges.size < MAX_PROVIDERS ? provider : OTHER_PROVIDER
    let c = this.logRanges.get(key)
    if (!c) this.logRanges.set(key, (c = { accepted: 0, no_witness: 0, hash_mismatch: 0, provider_error: 0 }))
    c[outcome]++
  }

  /** otto/mamoru#608: one history range `component` did not ask of `provider` because its history cap there was spent. */
  recordHistoryCapped(component: Component, provider: string): void {
    let byProvider = this.historyCapped.get(component)
    if (!byProvider) this.historyCapped.set(component, (byProvider = new Map()))
    const key = byProvider.has(provider) || byProvider.size < MAX_PROVIDERS ? provider : OTHER_PROVIDER
    byProvider.set(key, (byProvider.get(key) ?? 0) + 1)
  }

  private maybePersist(now: number): void {
    if (now - this.lastPersistAt >= 60_000) this.persist(now)
  }

  /** Atomic write (tmp + rename), bypassing the once-a-minute throttle. Call on shutdown so the last minute is not lost. */
  persist(now: number = Date.now()): void {
    this.lastPersistAt = now
    this.pruneRing(now)
    const ring: HourEntry[] = [...this.ring.entries()].sort(([a], [b]) => a - b).map(([hourStart, b]) => ({ hourStart, data: b.toJSON() }))
    try {
      mkdirSync(this.stateDir, { recursive: true, mode: 0o700 })
      const tmp = `${this.file}.tmp`
      const components = {
        cumulative: this.byComponent.toJSON(),
        ring: [...this.byComponentRing.entries()].sort(([a], [b]) => a - b).map(([hourStart, b]) => ({ hourStart, data: b.toJSON() })),
      }
      const saved = {
        cumulative: this.saved.toJSON(),
        ring: [...this.savedRing.entries()].sort(([a], [b]) => a - b).map(([hourStart, b]) => ({ hourStart, data: b.toJSON() })),
      }
      writeFileSync(tmp, JSON.stringify({ cumulative: this.cumulative.toJSON(), ring, components, saved, budget: this.budget.toJSON() }, null, 1), { mode: 0o600 })
      renameSync(tmp, this.file)
    } catch (e) {
      console.error(`[metrics] failed to persist ${this.file}: ${redactedLine(e)}`)
    }
  }

  /** CU estimate billed in the clock hour of `now`, over every provider (labels and folding into "other" do not matter). */
  cuThisHour(now: number = Date.now()): number {
    return this.ring.get(Math.floor(now / HOUR_MS) * HOUR_MS)?.cuTotal() ?? 0
  }

  /** QuickNode API credits spent in the clock hour of `now` (requests to quiknode.pro providers, at a flat rate). */
  creditsThisHour(now: number = Date.now()): number {
    return (this.ring.get(Math.floor(now / HOUR_MS) * HOUR_MS)?.requestsOf(isQuickNode) ?? 0) * QUICKNODE_CREDITS_PER_CALL
  }

  /** otto/mamoru#418: each provider's use in its current quota cycle against its monthly budget, with a forecast. */
  budgetSnapshot(now: number = Date.now()): BudgetSnapshot {
    return this.budget.snapshot(now)
  }

  /** otto/mamoru#601: an endpoint of a running proxy, by its stable id and its label: budgets are counted per endpoint. */
  registerEndpoint(id: string, label: string): void {
    this.budget.register(id, label)
  }

  /** otto/mamoru#420: what is left of provider `label`'s budget in its cycle, for the proxy's read spread; null without a budget. */
  budgetLeft(label: string, now: number = Date.now(), endpoint: string): BudgetLeft | null {
    return this.budget.left(label, endpoint, now)
  }

  cuEstimateTotal(): number {
    let total = 0
    const snap = this.cumulative.toJSON()
    for (const byMethod of Object.values(snap)) for (const c of Object.values(byMethod)) total += c.cuEstimate
    return total
  }

  /** `last48h` oldest first, ISO hour-start timestamps; only hours with recorded activity are present (sparse, not zero-filled). */
  snapshot(now: number = Date.now()): { cumulative: RpcSnapshot; cuEstimateTotal: number; last48h: { hourStart: string; data: RpcSnapshot }[]; logRanges: Record<string, LogRangeCounters>; historyCapped: Record<string, Record<string, number>>; byComponent: { cumulative: ComponentSnapshot; last48h: { hourStart: string; data: ComponentSnapshot }[] }; saved: { cumulative: ComponentSnapshot; last48h: { hourStart: string; data: ComponentSnapshot }[] } } {
    this.pruneRing(now)
    return {
      cumulative: this.cumulative.toJSON(),
      cuEstimateTotal: this.cuEstimateTotal(),
      last48h: [...this.ring.entries()].sort(([a], [b]) => a - b).map(([hourStart, b]) => ({ hourStart: new Date(hourStart).toISOString(), data: b.toJSON() })),
      logRanges: Object.fromEntries([...this.logRanges].map(([provider, c]) => [provider, { ...c }])),
      historyCapped: Object.fromEntries([...this.historyCapped].map(([component, byProvider]) => [component, Object.fromEntries(byProvider)])),
      byComponent: {
        cumulative: componentView(this.byComponent),
        last48h: [...this.byComponentRing.entries()].sort(([a], [b]) => a - b).map(([hourStart, b]) => ({ hourStart: new Date(hourStart).toISOString(), data: componentView(b) })),
      },
      saved: {
        cumulative: componentView(this.saved),
        last48h: [...this.savedRing.entries()].sort(([a], [b]) => a - b).map(([hourStart, b]) => ({ hourStart: new Date(hourStart).toISOString(), data: componentView(b) })),
      },
    }
  }
}

// ---- Engine health per account -----------------------------------------------------------------

/**
 * A closed, secret-free bucket for what kind of thing went wrong in an engine review. Free text
 * (a provider's message, a revert reason) never reaches /metrics at all — heuristic redaction
 * cannot *guarantee* a secret-free payload, a closed enum can. The redacted free text still goes to
 * the journal only, via `logErr`.
 */
export type EngineErrorClass = 'rpc_rate_limit' | 'rpc_invalid_params' | 'rpc_timeout' | 'rpc_other' | 'bundler_rejected' | 'simulation_reverted' | 'observation_inconsistent' | 'internal'

const RPC_CLASS_TO_ENGINE: Record<ErrorClass, EngineErrorClass> = {
  rateCapacity: 'rpc_rate_limit',
  invalidParams: 'rpc_invalid_params',
  timeout: 'rpc_timeout',
  other: 'rpc_other',
}

/**
 * Buckets an engine review failure into `EngineErrorClass`. `code` is a `ReasonCode` from an
 * observation failure, or the synthetic `'REVIEW_ERROR'` for a thrown exception. `detail` is only
 * ever used to tell an RPC-shaped failure apart from the rest (the same heuristic as
 * `classifyRpcError`) — its text itself is never stored or returned, only which of four RPC buckets
 * it looks like, or none.
 *
 * Total: `code` is typed `string | null` for every real call site, but this function is on the
 * boundary of whatever the engine/journal hands it (a replayed state file, a future caller), so it
 * is written to never throw regardless of what actually arrives at runtime — a non-string, non-null
 * `code` (a number, an object, an array, a boolean, `undefined`) is treated the same as `null` and
 * maps to `internal`, never an uncaught `TypeError` from `.startsWith` on a non-string.
 */
export function classifyEngineError(code: string | null, detail?: unknown): EngineErrorClass {
  const safeCode = typeof code === 'string' && code.length > 0 ? code : null
  if (safeCode === 'OBS_RPC_UNAVAILABLE') return 'rpc_other'
  if (safeCode === 'REVIEW_ERROR' && detail != null) {
    const rpcClass = classifyRpcError(undefined, { message: detail })
    if (rpcClass !== 'other') return RPC_CLASS_TO_ENGINE[rpcClass]
  }
  if (!safeCode) return 'internal'
  if (safeCode.startsWith('BUNDLER_')) return 'bundler_rejected'
  if (safeCode.startsWith('EHG_SIM') || safeCode === 'EHG_COLLECT_DIVERGENCE' || safeCode === 'EXEC_INNER_REVERT' || safeCode === 'CHAIN_REVERTED_EXECUTION') return 'simulation_reverted'
  if (safeCode.startsWith('OBS_') || safeCode.startsWith('RECON_') || safeCode.startsWith('CHAIN_')) return 'observation_inconsistent'
  return 'internal'
}

export type EngineHealthSnapshot = {
  account: string
  lastReviewAt: string | null
  lastDecisionCode: string | null
  consecutiveErrors: number
  lastErrorClass: EngineErrorClass | null
  lastErrorAt: string | null
  reviewsLastHour: number
  errorsLastHour: number
  /** otto/mamoru#277: seconds the account's reviews have held DECIDE_SLOT_BUSY in a row (0: the slot is free). */
  slotBusyForS: number
  /**
   * otto/mamoru#525: the reason code of the last decided review when it held (`Decision.reason`: a range hold, an entry
   * pause, a gate's NO GO, a bucket wait, or DECIDE_IN_RANGE when nothing blocks), null when it proposed an op or before
   * any decided review. A failed review leaves it as it was. `waitSince`: when that code started, ISO.
   */
  waitCode: string | null
  waitSince: string | null
  /** otto/mamoru#569 (spec 016 OBK-V2): engine ops discarded (never sent) in the current hour. */
  discardsLastHour: number
  /** otto/mamoru#569 (spec 016 OBK-V2): the candidate keys with an open failure episode, as the engine's registry holds them. */
  backoff: BackoffView[]
}

/**
 * otto/mamoru#569 (spec 016 OBK-V2): one key of the engine's backoff registry. `cls` safety is never held (an exit, a
 * release); `nextAt` is when it is offered again; `detail` is redacted to one line.
 */
export type BackoffView = { key: string; cls: 'safety' | 'routine'; count: number; code: string; since: string; nextAt: string; paged: boolean; detail: string }

/** otto/mamoru#277: a slot held this long (an op neither sent nor settled) pages ops once; #357 held one 13 h unseen. */
export const SLOT_BUSY_ALERT_MS = 30 * 60_000

/** otto/mamoru#277: a relayer's native balance as /metrics shows it; `lowBelowWei` is two provisionings (operator), two mints (bridge to Monad) or two moves (bridge-out on Ethereum, #440). */
export type RelayerBalance = {
  role: 'operator' | 'bridge_monad' | 'bridge_out'
  chainId: number
  address: string
  wei: string
  at: string
  lowBelowWei: string
  low: boolean
  /** otto/mamoru#532: low, but no work needs this relayer now, so its page is held until some does. */
  held?: true
  /** otto/mamoru#535 (bridge_out only): whether any work needs this relayer now, whatever the balance and gas price. */
  needed?: boolean
  /** otto/mamoru#535 (bridge_out only): when an owner action or a refused send last asked for it; null since boot. */
  demandAt?: string | null
}

/** otto/mamoru#277: a relayer is read at most this often, whatever the tick that asks. */
export const RELAYER_READ_MS = 10 * 60_000

/** otto/mamoru#277: one relayer key's last balance read, and whether its low-balance page is out. */
export class RelayerWatch {
  private entry: RelayerBalance | null = null
  private paged = false

  /**
   * Records a read. Pages ops once when the balance goes below `lowBelow` (`unit`: what the threshold counts), logs one
   * plain line when it is back, and pages again only after that recovery. `needed` false (otto/mamoru#532): no work
   * would spend this relayer's balance now, so a low one is recorded (`held`) and paged only once some work needs it.
   */
  observe(role: RelayerBalance['role'], chainId: number, address: string, wei: bigint, lowBelow: bigint, unit: 'provisionings' | 'mints' | 'moves', at: string, needed = true): void {
    const low = wei < lowBelow
    this.entry = { role, chainId, address, wei: wei.toString(), at, lowBelowWei: lowBelow.toString(), low, ...(low && !needed ? { held: true as const } : {}) }
    if (low && needed && !this.paged) {
      this.paged = true
      // The address is public and is what ops funds: in the tag, which is not redacted.
      logErr(`[alert] relayer ${role} ${address} on chain ${chainId} has ${wei} wei, below ${lowBelow} (two ${unit}): fund it`, undefined)
    } else if (!low && this.paged) {
      this.paged = false
      logErr(`[relayer] ${role} ${address} on chain ${chainId} is back to ${wei} wei, above ${lowBelow}`, undefined)
    }
  }

  last(): RelayerBalance | null {
    return this.entry
  }
}

type AccountHealth = { lastAt: number; lastCode: string | null; consecutiveErrors: number; lastErrorClass: EngineErrorClass | null; lastErrorAt: number | null; hourStart: number; reviews: number; errors: number }

/** Per-account engine review stats, in-memory only (reset on operator restart; the journal in state.ts is the durable record). Keyed by a `Map` (see `Buckets` above for why, applies equally to an attacker- or bug-influenced accountKey). */
export class EngineHealthTracker {
  private byAccount = new Map<string, AccountHealth>()
  /** otto/mamoru#277: since when each account's reviews hold DECIDE_SLOT_BUSY, and whether that run was paged. */
  private busy = new Map<string, { since: number; paged: boolean }>()
  /** otto/mamoru#525: each account's current hold reason and since when it holds it. */
  private waits = new Map<string, { code: string; since: number }>()
  /** otto/mamoru#569: each account's backoff registry after its last review, and its discards in the current hour. */
  private backoffs = new Map<string, BackoffView[]>()
  private discards = new Map<string, { hourStart: number; n: number }>()

  /** otto/mamoru#569 (OBK-V2): the engine's registry after a decided review. */
  backoff(accountKey: string, list: readonly BackoffView[]): void {
    this.backoffs.set(accountKey, [...list])
  }

  /** otto/mamoru#569 (OBK-V2): an engine op ended discarded. */
  discarded(accountKey: string, now: number = Date.now()): void {
    const hourStart = Math.floor(now / HOUR_MS) * HOUR_MS
    const cur = this.discards.get(accountKey)
    this.discards.set(accountKey, cur && cur.hourStart === hourStart ? { hourStart, n: cur.n + 1 } : { hourStart, n: 1 })
  }

  /** otto/mamoru#525: a decided review's hold reason (`Decision.reason` on a hold), or null when it proposed an op. */
  wait(accountKey: string, code: string | null, now: number = Date.now()): void {
    if (!code) this.waits.delete(accountKey)
    else if (this.waits.get(accountKey)?.code !== code) this.waits.set(accountKey, { code, since: now })
  }

  /**
   * otto/mamoru#277: a review that reached a decision says whether it held the slot busy. True exactly once per run of
   * busy reviews, when it reaches SLOT_BUSY_ALERT_MS: the caller pages then. A failed review changes nothing.
   */
  slot(accountKey: string, slotBusy: boolean, now: number = Date.now()): boolean {
    if (!slotBusy) {
      this.busy.delete(accountKey)
      return false
    }
    const b = this.busy.get(accountKey) ?? { since: now, paged: false }
    this.busy.set(accountKey, b)
    if (b.paged || now - b.since < SLOT_BUSY_ALERT_MS) return false
    b.paged = true
    return true
  }

  /** One `engine.review()` pass finished: `ok` false for an observation failure or a thrown error. `errorClass` is a closed enum, never free text (see `classifyEngineError`). */
  record(accountKey: string, ok: boolean, code: string | null, errorClass: EngineErrorClass | undefined, now: number = Date.now()): void {
    const hourStart = Math.floor(now / HOUR_MS) * HOUR_MS
    const prev = this.byAccount.get(accountKey)
    const h: AccountHealth =
      prev && prev.hourStart === hourStart
        ? prev
        : { lastAt: 0, lastCode: null, consecutiveErrors: prev?.consecutiveErrors ?? 0, lastErrorClass: prev?.lastErrorClass ?? null, lastErrorAt: prev?.lastErrorAt ?? null, hourStart, reviews: 0, errors: 0 }
    h.lastAt = now
    h.lastCode = code
    h.reviews++
    if (ok) h.consecutiveErrors = 0
    else {
      h.consecutiveErrors++
      h.errors++
      if (errorClass) {
        h.lastErrorClass = errorClass
        h.lastErrorAt = now
      }
    }
    this.byAccount.set(accountKey, h)
  }

  snapshot(accountKey: string, now: number = Date.now()): EngineHealthSnapshot {
    const h = this.byAccount.get(accountKey)
    const fresh = !!h && now - h.hourStart < HOUR_MS
    const w = this.waits.get(accountKey)
    return {
      account: accountKey.slice(0, 8),
      lastReviewAt: h ? new Date(h.lastAt).toISOString() : null,
      lastDecisionCode: h?.lastCode ?? null,
      consecutiveErrors: h?.consecutiveErrors ?? 0,
      lastErrorClass: h?.lastErrorClass ?? null,
      lastErrorAt: h?.lastErrorAt ? new Date(h.lastErrorAt).toISOString() : null,
      reviewsLastHour: fresh ? h!.reviews : 0,
      errorsLastHour: fresh ? h!.errors : 0,
      slotBusyForS: Math.max(0, Math.floor((now - (this.busy.get(accountKey)?.since ?? now)) / 1000)),
      waitCode: w?.code ?? null,
      waitSince: w ? new Date(w.since).toISOString() : null,
      discardsLastHour: (() => {
        const d = this.discards.get(accountKey)
        return d && now - d.hourStart < HOUR_MS ? d.n : 0
      })(),
      backoff: this.backoffs.get(accountKey) ?? [],
    }
  }
}

// ---- Gas reserve per account (otto/mamoru#8) --------------------------------------------------

export type GasReserveSnapshot = { account: string; nativeWei: string | null; thresholdWei: string | null; low: boolean; lowSince: string | null }

type GasReserveAccount = { nativeWei: bigint; thresholdWei: bigint; low: boolean; lowSince: number | null }

/**
 * Per-account gas-reserve alert state, in-memory only (reset on an operator restart; harmless, like
 * `EngineHealthTracker` above — the next engine review re-reads the Safe's own balance from its own observation
 * and recomputes it, no durable record needed). Keyed by a `Map` for the same reason as `Buckets`: an
 * accountKey equal to an `Object.prototype` member must behave like any other key.
 *
 * Unlike `EngineHealthTracker`, an entry here must be evicted when its account's engine loop stops
 * (otto/mamoru#8 review, finding #2/#3): `lowCount()` sums every entry ever recorded, with no notion of which
 * accounts are still running, so a stopped account that was low when it stopped would count forever and the
 * eventual re-armed/restarted account would read back its stale pre-stop balance before its first new review.
 * `Operator.stopLoop` calls `evict()`; `Operator.gasReserveLowCount()` additionally derives its count from the
 * same running-accounts-only list `gasReserveSnapshot()` returns, rather than this class's own `lowCount()`
 * (kept here for direct unit testing only), so the two can never disagree regardless of what this Map holds.
 */
export class GasReserveTracker {
  private byAccount = new Map<string, GasReserveAccount>()

  /**
   * One engine review's own balance read (`Observation.native`, no extra RPC call) against this account's
   * current alert threshold. `transitioned` is true only the one cycle the account crosses the threshold in
   * either direction, so the caller can log once instead of every cycle — including the very first
   * observation: a healthy account's first-ever reading must not read as a "back above" recovery, so with no
   * `prev` a transition is reported only when this first reading is itself low.
   */
  record(accountKey: string, nativeWei: bigint, thresholdWei: bigint, now: number = Date.now()): { low: boolean; transitioned: boolean } {
    const prev = this.byAccount.get(accountKey)
    const low = nativeWei < thresholdWei
    const transitioned = prev === undefined ? low : prev.low !== low
    this.byAccount.set(accountKey, { nativeWei, thresholdWei, low, lowSince: low ? (prev?.low ? prev.lowSince : now) : null })
    return { low, transitioned }
  }

  /** The engine loop for this account stopped (or is about to be restarted, which stops it first): nothing of
   * its pre-stop balance may be read back once it (maybe) starts again. See the class doc. */
  evict(accountKey: string): void {
    this.byAccount.delete(accountKey)
  }

  snapshot(accountKey: string): GasReserveSnapshot {
    const h = this.byAccount.get(accountKey)
    return {
      account: accountKey.slice(0, 8),
      nativeWei: h ? h.nativeWei.toString() : null,
      thresholdWei: h ? h.thresholdWei.toString() : null,
      low: h?.low ?? false,
      lowSince: h?.lowSince ? new Date(h.lowSince).toISOString() : null,
    }
  }

  /** Every account this tracker still holds that is currently below its own threshold — including one no
   * longer running, if nothing evicted it. Exposed for its own unit tests; `Operator.gasReserveLowCount()`
   * does not call this (see the class doc), to stay consistent with `gasReserveSnapshot()` by construction. */
  lowCount(): number {
    let n = 0
    for (const h of this.byAccount.values()) if (h.low) n++
    return n
  }
}
