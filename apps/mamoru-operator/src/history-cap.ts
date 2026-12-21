// otto/mamoru#608: history reads never drain a provider with a quota, the upstream included.
//
// A history read is an eth_getLogs range that takes a provider more than HISTORY_RANGE_REQUESTS requests: the line
// #367/#388 drew for the keyed fallback (the 10-block Alchemy plan), now drawn for every provider. A live tail or an
// action-path read (a few recent blocks) takes one request and is never one. Each provider with a quota may spend at
// most `requests` of its requests on history per component (the loop that asked, /c/<component>) per window (a clock
// hour). Past that the provider is not asked for history by that component until the window turns; a read no provider
// is left for is refused with HISTORY_CAPPED in its error, never answered with an empty list: missing history is not
// "no events". The caller holds and asks again later (flow-cover keeps its job, the engine fails its observation).
import type { Component } from './metrics.ts'

/** A range is history for a provider when it takes that provider more requests than this (TRUSTED_LOG_MAX_REQUESTS, #367). */
export const HISTORY_RANGE_REQUESTS = 4n
/** Requests a provider with a quota may spend on history per component per window, by default (MAMORU_HISTORY_CAP). */
export const HISTORY_CAP_REQUESTS = 40
/** The window the cap counts in: a clock hour. */
export const HISTORY_CAP_WINDOW_MS = 3_600_000
/** The words every capped refusal carries, so a caller can tell a deferred read from a provider failure. */
export const HISTORY_CAPPED = 'history read capped'
/**
 * The JSON-RPC code of that refusal: -32002, resource unavailable (EIP-1474). Not 429 or -32603, which viem asks again
 * at once: the window is still spent a second later. The operator's engine still gives such a review its one quick
 * follow-up (operator.ts transientRpcError), as for any provider that is unavailable for now.
 */
export const HISTORY_CAPPED_CODE = -32002

export type HistoryCapConfig = { requests: number; windowMs?: number }

/** Whether a range that takes a provider `requests` requests is history for it. */
export function isHistory(requests: bigint): boolean {
  return requests > HISTORY_RANGE_REQUESTS
}

/**
 * MAMORU_HISTORY_CAP: requests per component, per provider with a quota, per hour (0: such a provider is never asked
 * for history). Unset or not a whole number: HISTORY_CAP_REQUESTS. Read when the boot starts the proxy.
 */
export function historyCapFromEnv(env: Record<string, string | undefined> = process.env): HistoryCapConfig {
  const v = env.MAMORU_HISTORY_CAP?.trim()
  const n = Number(v)
  return { requests: v && Number.isInteger(n) && n >= 0 ? n : HISTORY_CAP_REQUESTS }
}

/** Whether an error (a JSON-RPC error object, or a client error wrapping one at any depth) is a capped history refusal. */
export function historyCapped(e: unknown): boolean {
  let x: any = e
  for (let i = 0; i < 8 && x != null; i++, x = x.cause) {
    if (typeof x === 'string') return x.includes(HISTORY_CAPPED)
    if (typeof x !== 'object') return false
    if ([x.message, x.details, x.shortMessage].some((m) => typeof m === 'string' && m.includes(HISTORY_CAPPED))) return true
  }
  return false
}

/** The history requests each (component, provider) spent in the current window. In memory: a restart starts a window over. */
export class HistoryCap {
  readonly requests: number
  readonly windowMs: number
  private readonly used = new Map<string, { window: number; n: bigint; told: boolean }>()

  constructor(cfg: HistoryCapConfig) {
    this.requests = cfg.requests
    this.windowMs = cfg.windowMs !== undefined && cfg.windowMs > 0 ? cfg.windowMs : HISTORY_CAP_WINDOW_MS
  }

  private entry(component: Component, provider: string, now: number) {
    const window = Math.floor(now / this.windowMs)
    const key = `${component}|${provider}`
    let e = this.used.get(key)
    if (!e || e.window !== window) this.used.set(key, (e = { window, n: 0n, told: false }))
    return e
  }

  /** Whether `n` more history requests of `component` fit on `provider` in this window. */
  fits(component: Component, provider: string, n: bigint, now: number = Date.now()): boolean {
    return this.entry(component, provider, now).n + n <= BigInt(this.requests)
  }

  /** Spends `n` history requests of `component` on `provider` when they fit; false (nothing spent) when they do not. */
  take(component: Component, provider: string, n: bigint, now: number = Date.now()): boolean {
    const e = this.entry(component, provider, now)
    if (e.n + n > BigInt(this.requests)) return false
    e.n += n
    return true
  }

  /** True the first time in a window a read of `component` is capped on `provider`: what is said once in the journal. */
  firstCapped(component: Component, provider: string, now: number = Date.now()): boolean {
    const e = this.entry(component, provider, now)
    if (e.told) return false
    e.told = true
    return true
  }

  /** Requests of `component` spent on `provider` in this window. */
  spent(component: Component, provider: string, now: number = Date.now()): number {
    return Number(this.entry(component, provider, now).n)
  }

  /** When the window of `now` ends (ms since the epoch). */
  until(now: number = Date.now()): number {
    return (Math.floor(now / this.windowMs) + 1) * this.windowMs
  }
}
