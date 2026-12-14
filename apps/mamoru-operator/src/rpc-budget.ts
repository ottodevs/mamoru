// otto/mamoru#418: each keyed provider's use in its quota cycle against a monthly budget, with one alert at 70% and one
// at 90% carrying a forecast of the day the budget runs out at the current rate. Before this the only warning was the
// provider's own email after the quota was gone.
//
// Model (otto/mamoru#601): usage is counted and persisted per ENDPOINT, under a stable id (a hash of the normalised URL,
// never the URL), in the quota cycle of its provider domain. A cap is then either
//  - a domain cap (`alchemy.com=N`): used = the sum of every endpoint of that domain in the cycle (a plan's quota is
//    shared by its keys), or
//  - a label cap (`alchemy.com#2=N`): used = that endpoint's own count; the label resolves to its endpoint at boot
//    (`#n` follows the order of the URLs), `alchemy.com#2=0` turns that account's cap off.
// Both may apply to one endpoint. Reordering URLs, or adding or removing a cap, never moves or loses a count, because
// no count is stored under a label or a cap. A count a previous version kept under the bare domain is carried for the
// rest of its cycle as usage of the domain cap and as the starting usage of every label cap of that domain.
import { cuFor, logErr, QUICKNODE_CREDITS_PER_CALL } from './metrics.ts'
import { cycleStart, domainOfLabel, nextReset, resetDaysFromEnv } from './quota.ts'

type Env = Record<string, string | undefined>

/**
 * Monthly budgets by provider domain when MAMORU_RPC_MONTHLY_BUDGET leaves them out: Alchemy's free tier (30M CU) and
 * QuickNode Build (80M API credits, otto/mamoru#305).
 */
export const DEFAULT_MONTHLY_BUDGETS: Readonly<Record<string, number>> = { 'alchemy.com': 30_000_000, 'quiknode.pro': 80_000_000 }

/** Fractions of the budget at which ops is paged, once each per cycle. */
export const BUDGET_ALERTS = [0.7, 0.9] as const

/**
 * MAMORU_RPC_MONTHLY_BUDGET="alchemy.com=30000000,quiknode.pro=80000000": the units each provider may use in one quota
 * cycle (Alchemy CU, QuickNode credits, requests for any other). Merged over the defaults; 0 turns a budget off.
 */
export function budgetsFromEnv(env: Env = process.env): Record<string, number> {
  const given: Record<string, number> = {}
  for (const pair of (env.MAMORU_RPC_MONTHLY_BUDGET ?? '').split(',')) {
    const [host, units] = pair.split('=').map((x) => x.trim())
    const n = Number(units)
    if (host && units && Number.isFinite(n) && n >= 0) given[host.toLowerCase()] = n
  }
  // The default cap of a domain is not applied beside caps the env sets per account of that domain: they replace it.
  const out: Record<string, number> = {}
  for (const [d, n] of Object.entries(DEFAULT_MONTHLY_BUDGETS)) if (!Object.keys(given).some((k) => k.startsWith(`${d}#`))) out[d] = n
  Object.assign(out, given)
  // 0 turns a domain's cap off; on a label key it is kept, so that one account has no cap of its own.
  for (const [k, v] of Object.entries(out)) if (v === 0 && !k.includes('#')) delete out[k]
  return out
}

export type BudgetUnit = 'cu' | 'credits' | 'requests'

export function unitOf(domainOrLabel: string): BudgetUnit {
  const domain = domainOfLabel(domainOrLabel)
  return /alchemy/i.test(domain) ? 'cu' : /quiknode\.pro/i.test(domain) ? 'credits' : 'requests'
}

/** What one request to `domain` costs in its budget unit: Alchemy's per-method CU, QuickNode's flat credits, else 1. */
export function unitsFor(domain: string, method: string): number {
  const u = unitOf(domain)
  return u === 'cu' ? cuFor(method) : u === 'credits' ? QUICKNODE_CREDITS_PER_CALL : 1
}

/** `start`: the cycle's start. `since`: when this cycle's count began (later than `start` when the counter is new). */
type Usage = { label: string; start: number; since: number; units: number }
/** A count a previous version kept under the bare provider domain (every key of it together), carried to its cycle's end. */
type Legacy = { start: number; since: number; units: number; alerted: number }
type Mark = { start: number; alerted: number }

export type BudgetSnapshot = {
  /** An endpoint's label (`alchemy.com#2`), or a provider domain (`alchemy.com`) for its summed use. */
  provider: string
  /** The first 8 hex of the endpoint's id (never its URL), for `scope: endpoint`: two proxies' `alchemy.com#1` are two rows. */
  endpoint?: string
  /** `endpoint` rows only: the endpoint is no longer configured but still has use in this cycle. */
  removed?: boolean
  /** `endpoint`: one URL's own use, with its cap when the label has one. `domain`: the sum of every endpoint of the domain, against the domain cap. */
  scope: 'endpoint' | 'domain'
  unit: BudgetUnit
  used: number
  budget: number | null
  usedPct: number | null
  cycleStart: string
  resetAt: string
  /** The count began after the cycle did: `used` misses what came before `countedSince`. */
  countedSince: string
  /** When the budget runs out at the cycle's average rate so far; null when not before the reset, or no budget. */
  forecastExhaustedAt: string | null
}[]

/** otto/mamoru#420: a provider's budget standing, in its own unit. */
export type BudgetLeft = {
  left: number
  budget: number
  resetAt: number
  /** The counter it is drawn from: candidates with the same key share this budget. */
  key?: string
  /** What is left of the domain cap, when one applies: the endpoints of a domain together never draw more than this. */
  domain?: { left: number; resetAt: number }
}

/**
 * The endpoint id of a request no budget counts. Nothing uses it today: HyperSync and the chain tail's sources are
 * counted, under their own stable label as id (`hypersync`, ...), as they always were, so a MAMORU_RPC_MONTHLY_BUDGET
 * entry for them works.
 */
export const NO_BUDGET_ENDPOINT = 'none'

/** otto/mamoru#420: under this much time to its reset, a budget's rate is taken over this much (no division by ~0). */
const MIN_RESET_WINDOW_MS = 60 * 60_000

/**
 * otto/mamoru#420: the share of reads each candidate provider starts, from what is left of its budget. A provider's rate
 * is the requests of `method` its budget still pays for, spread over the time to its reset, divided among the candidates
 * sharing one budget (the same counter), times its configured weight. Reads drawn this way spend every budget down
 * to its reset together, instead of the first provider in the list running dry. A provider without a budget takes the
 * mean rate of those with one (the configured weight alone when none has one); a spent budget weighs 0. Pure.
 */
export function budgetWeights(cands: readonly { domain: string; weight: number; standing: BudgetLeft | null }[], method: string, now: number): number[] {
  const shareKey = (c: { domain: string; standing: BudgetLeft | null }) => c.standing?.key ?? c.domain
  const sharing = new Map<string, number>()
  for (const c of cands) if (c.weight > 0) sharing.set(shareKey(c), (sharing.get(shareKey(c)) ?? 0) + 1)
  const rates = cands.map((c) => {
    if (!(c.weight > 0) || !c.standing) return null
    const requests = c.standing.left / Math.max(unitsFor(c.domain, method), 1)
    return requests / Math.max(c.standing.resetAt - now, MIN_RESET_WINDOW_MS) / (sharing.get(shareKey(c)) ?? 1)
  })
  // A tighter endpoint cap does not lift the domain's: the endpoints of one domain together draw at most what its cap has left.
  const byDomain = new Map<string, number[]>()
  cands.forEach((c, i) => {
    if (rates[i] !== null && c.standing?.domain) byDomain.set(domainOfLabel(c.domain), [...(byDomain.get(domainOfLabel(c.domain)) ?? []), i])
  })
  for (const [d, idx] of byDomain) {
    const dom = cands[idx[0]!]!.standing!.domain!
    const limit = dom.left / Math.max(unitsFor(d, method), 1) / Math.max(dom.resetAt - now, MIN_RESET_WINDOW_MS)
    // Endpoints drawing from the domain counter itself already divide it between them: count that counter once.
    const own = idx.filter((i) => cands[i]!.standing!.key !== d)
    const shared = idx.filter((i) => cands[i]!.standing!.key === d)
    const sum = own.reduce((a, i) => a + rates[i]!, 0) + (shared.length ? rates[shared[0]!]! * shared.length : 0)
    if (sum > limit && sum > 0) for (const i of idx) rates[i] = rates[i]! * (limit / sum)
  }
  const known = rates.filter((r): r is number => r !== null)
  if (!known.length) return cands.map((c) => (c.weight > 0 ? c.weight : 0))
  // Every budget spent: a provider without one takes the reads alone, at its configured weight.
  const live = known.filter((r) => r > 0)
  const mean = live.length ? live.reduce((a, b) => a + b, 0) / live.length : 1
  return cands.map((c, i) => (c.weight > 0 ? c.weight * (rates[i] ?? mean) : 0))
}

const MAX_ENDPOINTS = 64
/** The id prefix of the count that takes the use of endpoints past MAX_ENDPOINTS, one per domain: still summed in its domain's cap. */
const OVERFLOW = 'overflow:'
const MIN_RATE_WINDOW_MS = 60 * 60_000

export class BudgetBook {
  /** Endpoint id -> its count in its provider's current cycle: the only count there is. */
  private usage = new Map<string, Usage>()
  private marks = new Map<string, Mark>()
  private legacy = new Map<string, Legacy>()
  /** Endpoint id -> its label in the running proxy (registered at boot; `#n` follows the URL order). */
  private labels = new Map<string, string>()
  private overflowLogged = false

  constructor(
    private readonly budgets: Record<string, number> = budgetsFromEnv(),
    private readonly resetDays: Record<string, number> = resetDaysFromEnv(),
  ) {}

  /** An endpoint of a running proxy, by its id and its label. Re-registering with another label (a reorder) moves no count. */
  register(id: string, label: string): void {
    this.labels.set(id, label.toLowerCase())
  }

  private labelOf(id: string): string {
    return this.labels.get(id) ?? this.usage.get(id)?.label ?? id
  }
  private labelCap(label: string): number | undefined {
    const n = label.includes('#') ? this.budgets[label] : undefined
    return n && n > 0 ? n : undefined
  }
  private domainCap(domain: string): number | undefined {
    const n = this.budgets[domain]
    return n && n > 0 ? n : undefined
  }
  private legacyOf(domain: string, now: number): Legacy | null {
    const l = this.legacy.get(domain)
    if (!l) return null
    if (l.start === cycleStart(domain, now, this.resetDays)) return l
    this.legacy.delete(domain)
    return null
  }
  private current(id: string, now: number): Usage | null {
    const u = this.usage.get(id)
    return u && u.start === cycleStart(domainOfLabel(this.labelOf(id)), now, this.resetDays) ? u : null
  }
  private idsOf(domain: string): string[] {
    return [...new Set([...this.labels.keys(), ...this.usage.keys()])].filter((id) => domainOfLabel(this.labelOf(id)) === domain)
  }
  /** What the domain cap counts: every endpoint of the domain in this cycle, and the legacy count. */
  private domainUse(domain: string, now: number): { used: number; since: number } {
    const l = this.legacyOf(domain, now)
    let used = l?.units ?? 0
    let since = l?.since ?? Infinity
    for (const id of this.idsOf(domain)) {
      const u = this.current(id, now)
      if (!u) continue
      used += u.units
      since = Math.min(since, u.since)
    }
    return { used, since: Number.isFinite(since) ? since : now }
  }
  /** What the label cap counts: that endpoint's own count, from the legacy count of its domain as a starting use. */
  private endpointUse(id: string, now: number): { used: number; since: number } {
    const domain = domainOfLabel(this.labelOf(id))
    const l = this.legacyOf(domain, now)
    const u = this.current(id, now)
    // Past MAX_ENDPOINTS the spend of an endpoint lands in its domain's overflow counter, and the endpoint may get a count
    // of its own later in the same cycle (slots freed by another domain's reset): its label cap is charged the domain's
    // whole current overflow either way. That over-counts (other endpoints' overflow spend is charged too), never under-counts.
    const over = this.current(`${OVERFLOW}${domain}`, now)
    return { used: (u?.units ?? 0) + (over?.units ?? 0) + (l?.units ?? 0), since: Math.min(u?.since ?? over?.since ?? now, over?.since ?? Infinity, l?.since ?? Infinity) }
  }

  /** Endpoints with a count of their own (the overflow counters are not among them). */
  private tracked(): number {
    return [...this.usage.keys()].filter((k) => !k.startsWith(OVERFLOW)).length
  }

  /** Drops the records of past cycles: an endpoint with no use in its current cycle has nothing to count. */
  private prune(now: number): void {
    for (const [id, u] of this.usage) if (u.start !== cycleStart(domainOfLabel(u.label), now, this.resetDays) && !id.startsWith(OVERFLOW)) this.usage.delete(id)
  }

  load(raw: unknown, now: number = Date.now()): void {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return
    const num = (...xs: unknown[]) => xs.every((x) => typeof x === 'number' && Number.isFinite(x))
    const r = raw as Record<string, any>
    if (r.v === 2) {
      // The overflow counters are read whatever the count of endpoints: they hold use the domain cap must see.
      const entries = Object.entries((r.endpoints ?? {}) as Record<string, Partial<Usage>>)
      for (const [id, u] of [...entries.filter(([id]) => id.startsWith(OVERFLOW)), ...entries.filter(([id]) => !id.startsWith(OVERFLOW))]) {
        if (!id.startsWith(OVERFLOW) && this.tracked() >= MAX_ENDPOINTS) break
        if (u && typeof u.label === 'string' && num(u.start, u.since, u.units)) this.usage.set(id, { label: u.label, start: u.start!, since: u.since!, units: u.units! })
      }
      for (const [k, m] of Object.entries((r.marks ?? {}) as Record<string, Partial<Mark>>)) if (m && num(m.start, m.alerted)) this.marks.set(k, { start: m.start!, alerted: m.alerted! })
      for (const [d, l] of Object.entries((r.legacy ?? {}) as Record<string, Partial<Legacy>>)) if (l && num(l.start, l.since, l.units, l.alerted)) this.legacy.set(d, l as Legacy)
      this.prune(now)
      return
    }
    // The version before: one count per bare provider domain, made by every key of it.
    for (const [d, p] of Object.entries(r as Record<string, Partial<Legacy>>)) {
      if (!d.includes('#') && p && num(p.start, p.since, p.units, p.alerted)) this.legacy.set(d, { start: p.start!, since: p.since!, units: p.units!, alerted: p.alerted! })
    }
  }

  toJSON(now: number = Date.now()): Record<string, unknown> {
    const endpoints: Record<string, Usage> = {}
    for (const [id, u] of this.usage) endpoints[id] = u
    const legacy: Record<string, Legacy> = {}
    for (const d of [...this.legacy.keys()]) {
      const l = this.legacyOf(d, now)
      if (l) legacy[d] = l
    }
    return { v: 2, endpoints, marks: Object.fromEntries(this.marks), legacy }
  }

  /**
   * One request to the endpoint `id` (default: its label), labelled `label`. When it crosses an alert line of its label
   * cap or of its domain cap, the mark is set and `save` runs before the [alert] line is written: a restart after the
   * page reloads the mark and never pages again for that line.
   */
  record(label: string, id: string, method: string, now: number = Date.now(), save: () => void = () => {}): boolean {
    if (id === NO_BUDGET_ENDPOINT) return false
    const lbl = label.toLowerCase()
    const domain = domainOfLabel(lbl)
    const start = cycleStart(domain, now, this.resetDays)
    const ownId = id
    let u = this.usage.get(id)
    if (!u || u.start !== start) {
      if (!u && this.tracked() >= MAX_ENDPOINTS) this.prune(now)
      if (!u && this.tracked() >= MAX_ENDPOINTS) {
        // Never stop counting: the use of an endpoint past the limit is counted under its domain, where the domain cap sees it.
        if (!this.overflowLogged) {
          this.overflowLogged = true
          logErr('[budget]', `more than ${MAX_ENDPOINTS} RPC endpoints in use: the rest are counted under their provider domain`)
        }
        id = `${OVERFLOW}${domain}`
        u = this.usage.get(id)
        this.labels.set(id, domain)
      }
      if (!u || u.start !== start) this.usage.set(id, (u = { label: id.startsWith(OVERFLOW) ? domain : lbl, start, since: now, units: 0 }))
    }
    // The endpoint's own label, overflowed or not: its label cap reads its domain's overflow through it.
    this.labels.set(ownId, lbl)
    u.label = id.startsWith(OVERFLOW) ? domain : lbl
    u.units += unitsFor(domain, method)
    let paged = false
    const checks: { key: string; name: string; cap: number; use: { used: number; since: number } }[] = []
    // The label cap is checked on every request, on the use `left` charges it: the endpoint's own count plus its domain's
    // overflow (an endpoint past the limit spends into that counter).
    const lc = this.labelCap(lbl)
    if (lc) checks.push({ key: `ep:${ownId}`, name: lbl, cap: lc, use: this.endpointUse(ownId, now) })
    // Spend that lands in the domain's overflow lowers every label cap of the domain: each capped endpoint of it is checked,
    // on the use `left` charges it, with the same once-per-threshold marks.
    if (id.startsWith(OVERFLOW)) {
      for (const [other, otherLabel] of this.labels) {
        const cap = other === ownId || other.startsWith(OVERFLOW) || domainOfLabel(otherLabel) !== domain ? undefined : this.labelCap(otherLabel)
        if (cap) checks.push({ key: `ep:${other}`, name: otherLabel, cap, use: this.endpointUse(other, now) })
      }
    }
    const dc = this.domainCap(domain)
    if (dc) checks.push({ key: `domain:${domain}`, name: domain, cap: dc, use: this.domainUse(domain, now) })
    for (const c of checks) {
      let m = this.marks.get(c.key)
      // The domain cap carries the mark the old bare-domain count had; a label cap works its own out from its own use and cap.
      if (!m || m.start !== start) this.marks.set(c.key, (m = { start, alerted: c.key.startsWith('domain:') ? (this.legacyOf(domain, now)?.alerted ?? 0) : 0 }))
      const crossed = BUDGET_ALERTS.filter((f) => c.use.used >= f * c.cap && m!.alerted < f).at(-1)
      if (crossed === undefined) continue
      m.alerted = crossed
      paged = true
      save()
      const forecast = this.forecast(domain, c.use, c.cap, start, now)
      const reset = nextReset(domain, now, this.resetDays)
      // One journal line, under the redactor's length cap: the forecast and the reset must not be cut off.
      const day = (t: number) => new Date(t).toISOString().slice(0, 10)
      logErr(
        '[alert]',
        `RPC provider ${c.name} at ${Math.floor((c.use.used / c.cap) * 100)}% of its monthly budget (${c.use.used}/${c.cap} ${unitOf(domain)} since ${day(c.use.since)}): ` +
          (forecast === null ? `lasts to its reset ${day(reset)}` : `spent ~${new Date(forecast).toISOString().slice(0, 16)}Z at this rate, resets ${day(reset)}`),
      )
    }
    return paged
  }

  /** One row per endpoint (its own use, and its cap when its label has one) and one per domain with a cap (the sum of its endpoints). */
  snapshot(now: number = Date.now()): BudgetSnapshot {
    const out: BudgetSnapshot = []
    const row = (provider: string, scope: 'endpoint' | 'domain', domain: string, use: { used: number; since: number }, cap: number | null, extra: { endpoint?: string; removed?: boolean } = {}) => {
      const start = cycleStart(domain, now, this.resetDays)
      const forecast = cap ? this.forecast(domain, use, cap, start, now) : null
      out.push({
        provider,
        ...extra,
        scope,
        unit: unitOf(domain),
        used: use.used,
        budget: cap,
        usedPct: cap ? Math.round((use.used / cap) * 1000) / 10 : null,
        cycleStart: new Date(start).toISOString(),
        resetAt: new Date(nextReset(domain, now, this.resetDays)).toISOString(),
        countedSince: new Date(Math.max(use.since, start)).toISOString(),
        forecastExhaustedAt: forecast === null ? null : new Date(forecast).toISOString(),
      })
    }
    const domainCaps = Object.keys(this.budgets).filter((k) => !k.includes('#') && this.domainCap(k))
    for (const id of new Set([...this.labels.keys(), ...this.usage.keys()])) {
      const label = this.labelOf(id)
      const domain = domainOfLabel(label)
      // An endpoint no longer configured, with no use in this cycle, is gone; a lone endpoint under its domain's cap is that domain's row.
      const removed = !this.labels.has(id)
      if (removed && !this.current(id, now)) continue
      // A lone endpoint under its domain's cap is that domain's row (the id marks overflow counts, which are always shown).
      if (label === domain && this.domainCap(domain) && !id.startsWith(OVERFLOW)) continue
      row(label, 'endpoint', domain, this.labelCap(label) ? this.endpointUse(id, now) : { used: this.current(id, now)?.units ?? 0, since: this.current(id, now)?.since ?? now }, this.labelCap(label) ?? null, { endpoint: id.startsWith(OVERFLOW) ? 'overflow' : id.slice(0, 8), ...(removed && !id.startsWith(OVERFLOW) ? { removed: true } : {}) })
    }
    for (const d of domainCaps) row(d, 'domain', d, this.domainUse(d, now), this.domainCap(d)!)
    return out.sort((a, b) => (a.provider < b.provider ? -1 : a.provider > b.provider ? 1 : a.scope !== b.scope ? (a.scope === 'domain' ? -1 : 1) : (a.endpoint ?? '') < (b.endpoint ?? '') ? -1 : (a.endpoint ?? '') > (b.endpoint ?? '') ? 1 : 0))
  }

  /**
   * otto/mamoru#420: what is left of the budget the endpoint `id` draws from in its cycle and when it resets; the tighter
   * of its label cap and its domain cap; null without either. `key` names the counter, so candidates of one domain cap
   * share its rate. Counted by this process only: a key another process also uses has less left than this says.
   */
  left(label: string, id: string, now: number = Date.now()): BudgetLeft | null {
    const lbl = label.toLowerCase()
    if (id === NO_BUDGET_ENDPOINT) return null
    if (!this.labels.has(id)) this.labels.set(id, lbl)
    const domain = domainOfLabel(lbl)
    const resetAt = nextReset(domain, now, this.resetDays)
    const options: BudgetLeft[] = []
    const lc = this.labelCap(lbl)
    if (lc) options.push({ left: Math.max(0, lc - this.endpointUse(id, now).used), budget: lc, resetAt, key: `ep:${id}` })
    const dc = this.domainCap(domain)
    if (dc) options.push({ left: Math.max(0, dc - this.domainUse(domain, now).used), budget: dc, resetAt, key: domain })
    const best = options.sort((a, b) => a.left - b.left)[0] ?? null
    return best && dc ? { ...best, domain: { left: Math.max(0, dc - this.domainUse(domain, now).used), resetAt } } : best
  }

  /** When `budget` is reached at the average rate since the count began; null if not before the reset. */
  private forecast(domain: string, use: { used: number; since: number }, budget: number, start: number, now: number): number | null {
    if (use.used >= budget) return now
    const rate = use.used / Math.max(now - Math.max(use.since, start), MIN_RATE_WINDOW_MS)
    if (!(rate > 0)) return null
    const at = now + (budget - use.used) / rate
    return at < nextReset(domain, now, this.resetDays) ? Math.round(at) : null
  }
}
