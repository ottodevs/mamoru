// otto/mamoru#418: each keyed provider's use in its quota cycle against a monthly budget, with one alert at 70% and one
// at 90% carrying a forecast of the day the budget runs out at the current rate. Before this the only warning was the
// provider's own email after the quota was gone. A budget named by domain (`alchemy.com=N`) is the cap of the whole
// domain, counted once across every key under it (a plan's quota is shared by its keys). Only an explicit label key
// (`alchemy.com#2=N`, otto/mamoru#601) gives that account its own cap and its own count; `alchemy.com#2=0` turns that
// account's budget off. `#n` follows the order of the URLs in the env.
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
  const out: Record<string, number> = { ...DEFAULT_MONTHLY_BUDGETS }
  for (const pair of (env.MAMORU_RPC_MONTHLY_BUDGET ?? '').split(',')) {
    const [host, units] = pair.split('=').map((x) => x.trim())
    const n = Number(units)
    if (host && units && Number.isFinite(n) && n >= 0) out[host.toLowerCase()] = n
  }
  // 0 turns a domain's budget off; on a label key it is kept, so that one account is off while its domain's cap stays.
  for (const [k, v] of Object.entries(out)) if (v === 0 && !k.includes('#')) delete out[k]
  return out
}

export type BudgetUnit = 'cu' | 'credits' | 'requests'

/**
 * The counter a request to provider `label` is counted in: its own when the budgets name that label, else its domain's
 * (one count shared by every key of the domain).
 */
export function counterKeyOf(budgets: Readonly<Record<string, number>>, label: string): string {
  const l = label.toLowerCase()
  return l in budgets ? l : domainOfLabel(l)
}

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
type Period = { start: number; since: number; units: number; alerted: number }

export type BudgetSnapshot = {
  provider: string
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
export type BudgetLeft = { left: number; budget: number; resetAt: number; /** The counter it is drawn from: candidates with the same key share this budget. */ key?: string }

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
  const known = rates.filter((r): r is number => r !== null)
  if (!known.length) return cands.map((c) => (c.weight > 0 ? c.weight : 0))
  // Every budget spent: a provider without one takes the reads alone, at its configured weight.
  const live = known.filter((r) => r > 0)
  const mean = live.length ? live.reduce((a, b) => a + b, 0) / live.length : 1
  return cands.map((c, i) => (c.weight > 0 ? c.weight * (rates[i] ?? mean) : 0))
}

const MAX_DOMAINS = 32
const MIN_RATE_WINDOW_MS = 60 * 60_000

export class BudgetBook {
  private periods = new Map<string, Period>()
  /** The bare-domain counts read at start (see `load`): the starting point of a label's count in that cycle. */
  private legacy = new Map<string, Period>()

  constructor(
    private readonly budgets: Record<string, number> = budgetsFromEnv(),
    private readonly resetDays: Record<string, number> = resetDaysFromEnv(),
  ) {}

  load(raw: unknown): void {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return
    for (const [d, p] of Object.entries(raw as Record<string, Partial<Period>>)) {
      if (this.periods.size >= MAX_DOMAINS) break
      if (!p || ![p.start, p.since, p.units, p.alerted].every((x) => typeof x === 'number' && Number.isFinite(x))) continue
      this.periods.set(d, { start: p.start!, since: p.since!, units: p.units!, alerted: p.alerted! })
    }
    // Counts kept under a bare domain were made by every key of that domain together. They are not moved to one
    // account: they are kept as `legacy`, and each label of the domain that starts counting in the same cycle starts
    // from them (an overestimate, so no account looks fresher than it is), with the highest alert mark. A legacy count
    // of an earlier cycle is dropped. The bare row itself stays the counter of labels with no budget of their own.
    for (const [d, p] of this.periods) if (!d.includes('#')) this.legacy.set(d, { ...p })
  }

  toJSON(): Record<string, Period> {
    return Object.fromEntries(this.periods)
  }

  /**
   * One request to the provider labelled `label`. When it crosses an alert line, the mark is set and `save` runs before
   * the [alert] line is written: a restart after the page reloads the mark and never pages again for that line.
   */
  record(label: string, method: string, now: number = Date.now(), save: () => void = () => {}): boolean {
    const key = counterKeyOf(this.budgets, label)
    const domain = domainOfLabel(key)
    const p = this.period(key, now)
    if (!p) return false
    p.units += unitsFor(domain, method)
    const budget = this.budgets[key]
    if (!budget) return false
    const crossed = BUDGET_ALERTS.filter((f) => p.units >= f * budget && p.alerted < f).at(-1)
    if (crossed === undefined) return false
    p.alerted = crossed
    save()
    const forecast = this.forecast(domain, p, budget, now)
    const reset = nextReset(domain, now, this.resetDays)
    // One journal line, under the redactor's length cap: the forecast and the reset must not be cut off.
    const day = (t: number) => new Date(t).toISOString().slice(0, 10)
    logErr(
      '[alert]',
      `RPC provider ${key} at ${Math.floor((p.units / budget) * 100)}% of its monthly budget (${p.units}/${budget} ${unitOf(domain)} since ${day(p.since)}): ` +
        (forecast === null ? `lasts to its reset ${day(reset)}` : `spent ~${new Date(forecast).toISOString().slice(0, 16)}Z at this rate, resets ${day(reset)}`),
    )
    return true
  }

  snapshot(now: number = Date.now()): BudgetSnapshot {
    const out: BudgetSnapshot = []
    const names = new Set([...this.periods.keys(), ...Object.keys(this.budgets)])
    // The bare domain row is not listed beside accounts budgeted by label: it is then their legacy count, not a provider.
    const split = (n: string) => !n.includes('#') && Object.keys(this.budgets).some((k) => k.startsWith(`${n}#`))
    const listed = [...names].filter((n) => !split(n)).filter((n) => this.budgets[n] !== 0 || this.periods.has(n))
    for (const key of listed.sort()) {
      const domain = domainOfLabel(key)
      const start = cycleStart(domain, now, this.resetDays)
      const p = this.peek(key, now) ?? { start, since: now, units: 0, alerted: 0 }
      const budget = this.budgets[key] || null
      const forecast = budget ? this.forecast(domain, p, budget, now) : null
      out.push({
        provider: key,
        unit: unitOf(domain),
        used: p.units,
        budget,
        usedPct: budget ? Math.round((p.units / budget) * 1000) / 10 : null,
        cycleStart: new Date(start).toISOString(),
        resetAt: new Date(nextReset(domain, now, this.resetDays)).toISOString(),
        countedSince: new Date(Math.max(p.since, start)).toISOString(),
        forecastExhaustedAt: forecast === null ? null : new Date(forecast).toISOString(),
      })
    }
    return out
  }

  /**
   * otto/mamoru#420: what is left of the budget of provider `label` in its current cycle and when the cycle resets; null without a
   * budget. Counted by this process only: a key another process also uses has less left than this says.
   */
  left(label: string, now: number = Date.now()): BudgetLeft | null {
    const key = counterKeyOf(this.budgets, label)
    const domain = domainOfLabel(key)
    const budget = this.budgets[key]
    if (!budget) return null
    const used = this.peek(key, now)?.units ?? 0
    return { left: Math.max(0, budget - used), budget, resetAt: nextReset(domain, now, this.resetDays), key }
  }

  /** The period of counter `key` in the cycle `now` is in, without creating it; a label with none yet starts from its domain's legacy count. */
  private peek(key: string, now: number): Period | null {
    const domain = domainOfLabel(key)
    const start = cycleStart(domain, now, this.resetDays)
    const kept = this.periods.get(key)
    if (kept && kept.start === start) return kept
    const old = key.includes('#') ? this.legacy.get(domain) : undefined
    if (old && old.start === start) return { start, since: old.since, units: old.units, alerted: old.alerted }
    if (old && old.start !== start) this.legacy.delete(domain)
    return null
  }

  /** This cycle's period of counter `key` (a domain or a label; its reset day is its domain's), started afresh at a reset. Null past MAX_DOMAINS new counters (the rest are not counted). */
  private period(key: string, now: number): Period | null {
    const start = cycleStart(domainOfLabel(key), now, this.resetDays)
    const have = this.peek(key, now)
    if (have && this.periods.get(key) === have) return have
    if (!this.periods.has(key) && this.periods.size >= MAX_DOMAINS) return null
    const p = have ?? { start, since: now, units: 0, alerted: 0 }
    this.periods.set(key, p)
    return p
  }

  /** When `budget` is reached at the average rate since the count began; null if not before the reset. */
  private forecast(domain: string, p: Period, budget: number, now: number): number | null {
    if (p.units >= budget) return now
    const from = Math.max(p.since, p.start)
    const rate = p.units / Math.max(now - from, MIN_RATE_WINDOW_MS)
    if (!(rate > 0)) return null
    const at = now + (budget - p.units) / rate
    return at < nextReset(domain, now, this.resetDays) ? Math.round(at) : null
  }
}
