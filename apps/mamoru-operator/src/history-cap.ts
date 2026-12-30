// otto/mamoru#608: history reads of the loops that can wait never drain a provider with a quota, the upstream included.
//
// A history read is an eth_getLogs range that takes a provider more than HISTORY_RANGE_REQUESTS requests: the line
// #367/#388 drew for the keyed fallback (the 10-block Alchemy plan), now drawn for every provider with a quota.
//
// Scope (review rounds 1 and 2 of #629, the smallest correct version):
// - The search for what became of a lost engine op (`stranded`, stranded.ts), on Base's and on Monad's main proxy, and on
//   every provider there, with a quota or not. On 29 Dec it read 25 million blocks of Base 10,000 at a time: 34,000
//   requests in two hours, and Infura's day was spent. It can wait: a refused page leaves the search where it was. It
//   narrows a page that is refused, so each of its ranges is counted, history or not. And an account waits for it, so it
//   has to end: on a node of short ranges its hour is what reads two hours of the chain, when that is more (at 100 blocks
//   a request, 360 on Base and 240 on Monad), and the setting only raises it. A search that began in the last hours is a
//   purpose of its own (`stranded_near`), whose hour reads six: an owner who withdraws now is not behind what an old one
//   spends. An old one that is at the end reads what the chain made since (`stranded_tip`), behind neither.
// - The principal scan, on Base's main proxy only, on a provider with a quota: fixed 500k-block windows (principal-scan.ts SCAN_WINDOW_BLOCKS), 50
//   requests each on Infura's 10,000, never narrowed on a refusal. Engine reviews, owner operations, reconciliation,
//   bridges and every other decision or action path are never capped (an engine's closing read after a catch-up is
//   history by this line). Neither are the display loops: the flow-cover backfill narrows its page on a refusal, and a
//   page narrowed under this line is no history and would be read uncapped, so a cap on it could be stepped around; it
//   stays bounded by its own per-tick page limit (BACKFILL_PAGES_PER_TICK). The deposit look reads fixed 2,000-block
//   pages, one request on Infura: never history there.
//
// Each provider with a quota may spend at most `requests` of its requests on history per purpose per window (a clock
// hour). The range is charged before the provider is asked. A provider whose window cannot take it ends the proxy's
// walk over the providers: the ones after it are not asked, since the uncapped order would only have asked them had it
// failed, so no answer comes from a provider that order would not have accepted there. When nothing was asked the read
// is refused with HISTORY_CAPPED (JSON-RPC -32002); when providers before it were asked and failed, their own error is
// returned. Either way it is an error, never an empty list: missing history is not "no events". The principal scan
// keeps its window and asks again at its next run. At the default cap a 500k-block window is wider than the whole window
// (`too_wide`): the scan never reads one from Infura, and without HyperSync it waits (it is off by default,
// MAMORU_PRINCIPAL_SCAN).
import { BASE_CHAIN, blocksIn, MONAD_CHAIN } from '@mamoru/domain'
import type { Component } from './metrics.ts'

/** A range is history for a provider when it takes that provider more requests than this (TRUSTED_LOG_MAX_REQUESTS, #367). */
export const HISTORY_RANGE_REQUESTS = 4n
/** Requests a provider with a quota may spend on history per purpose per window, by default (MAMORU_HISTORY_CAP). */
export const HISTORY_CAP_REQUESTS = 40
/** The window the cap counts in: a clock hour. */
export const HISTORY_CAP_WINDOW_MS = 3_600_000
/** The words every capped refusal carries. */
export const HISTORY_CAPPED = 'history read capped'
/** And the words of one whose range takes more requests than the whole window: no later window takes it either. */
export const HISTORY_TOO_WIDE = 'more than the whole window'
/**
 * The JSON-RPC code of a capped refusal: -32002, resource unavailable (EIP-1474). Not 429 or -32603, which viem asks
 * again at once: the window is still spent a second later.
 */
export const HISTORY_CAPPED_CODE = -32002

/**
 * The purposes (/c/<component>) whose history reads are capped, and on which providers: those with a quota, or every one.
 * Then the number is how many hours of the chain an hour of its reads covers at least. Anything else is never capped.
 */
export type HistoryPurposes = Readonly<Record<string, 'quota' | number>>
export const HISTORY_PURPOSES: Readonly<Record<number, HistoryPurposes>> = {
  [BASE_CHAIN.chainId]: { principal: 'quota', stranded: 2, stranded_near: 6, stranded_tip: 2 },
  [MONAD_CHAIN.chainId]: { stranded: 2, stranded_near: 6, stranded_tip: 2 },
}

/** `hourBlocks`: the blocks the chain makes in an hour. */
export type HistoryCapConfig = { requests: number; purposes: HistoryPurposes; hourBlocks?: number; windowMs?: number }
export type HistoryTake = 'ok' | 'spent' | 'too_wide'

/** Whether a range that takes a provider `requests` requests is history for it. */
export function isHistory(requests: bigint): boolean {
  return requests > HISTORY_RANGE_REQUESTS
}

/**
 * MAMORU_HISTORY_CAP: requests per purpose, per provider with a quota, per hour (0: such a provider is never asked for
 * history by the principal scan; the search for a lost op keeps what `most` says). Unset or empty: HISTORY_CAP_REQUESTS. Anything but a whole number refuses the boot.
 */
export function historyCapFromEnv(env: Record<string, string | undefined> = process.env): number {
  const v = env.MAMORU_HISTORY_CAP?.trim()
  if (v === undefined || v === '') return HISTORY_CAP_REQUESTS
  const n = Number(v)
  if (!/^\d+$/.test(v) || !Number.isSafeInteger(n)) throw new Error(`MAMORU_HISTORY_CAP must be a whole number of requests (got ${JSON.stringify(v.slice(0, 20))})`)
  return n
}

/** The cap of the main proxy on `chainId`: Base and Monad (MAMORU_HISTORY_CAP read and checked there); null on any other chain. */
export function historyCapFor(chainId: number, env: Record<string, string | undefined> = process.env): HistoryCapConfig | null {
  const purposes = HISTORY_PURPOSES[chainId]
  return purposes ? { requests: historyCapFromEnv(env), purposes, hourBlocks: Number(blocksIn(chainId, 3_600n)) } : null
}

/** The chain of an error: a JSON-RPC error object, or a client error wrapping one at any depth. */
function chainOf(e: unknown): any[] {
  const out: any[] = []
  let x: any = e
  for (let i = 0; i < 8 && x != null && typeof x === 'object'; i++, x = x.cause) out.push(x)
  return out
}
const says = (links: any[], words: string) => links.some((x) => [x.message, x.details, x.shortMessage].some((m) => typeof m === 'string' && m.includes(words)))

/** Whether an error is a capped history refusal: code -32002 and HISTORY_CAPPED, at any depth. */
export function historyCapped(e: unknown): boolean {
  const links = chainOf(e)
  return links.some((x) => x.code === HISTORY_CAPPED_CODE) && says(links, HISTORY_CAPPED)
}

/** Whether it is one wider than any window, not one a later window takes (spent for now). */
export function historyTooWide(e: unknown): boolean {
  return historyCapped(e) && says(chainOf(e), HISTORY_TOO_WIDE)
}

/** The history requests each (purpose, provider) spent in the current window. In memory: a restart starts a window over. */
export class HistoryCap {
  readonly requests: number
  readonly windowMs: number
  readonly purposes: HistoryPurposes
  private readonly hourBlocks: number
  private readonly used = new Map<string, { window: number; n: bigint; told: boolean }>()

  constructor(cfg: HistoryCapConfig) {
    if (!Number.isSafeInteger(cfg.requests) || cfg.requests < 0) throw new Error('the history cap must be a whole number of requests')
    this.requests = cfg.requests
    this.purposes = cfg.purposes
    this.hourBlocks = cfg.hourBlocks ?? 0
    this.windowMs = cfg.windowMs !== undefined && cfg.windowMs > 0 ? cfg.windowMs : HISTORY_CAP_WINDOW_MS
  }

  /** Whether a range of `requests` requests of `component` is capped on a provider: `quota` says whether that one has a quota. */
  binds(component: Component, requests: bigint, quota: () => boolean): boolean {
    const on = Object.hasOwn(this.purposes, component) ? this.purposes[component] : undefined
    return typeof on === 'number' || (on === 'quota' && isHistory(requests) && quota())
  }

  private entry(component: Component, provider: string, now: number) {
    const window = Math.floor(now / this.windowMs)
    const key = `${component}|${provider}`
    let e = this.used.get(key)
    // Only a later window starts over: a clock stepped back keeps what was spent.
    if (!e || window > e.window) this.used.set(key, (e = { window, n: 0n, told: false }))
    return e
  }

  /** The requests of `component` a window holds, on a provider that serves `range` blocks in one. */
  most(component: Component, range: number): number {
    const hours = this.purposes[component]
    return typeof hours === 'number' ? Math.max(this.requests, HISTORY_CAP_REQUESTS, Math.ceil((hours * this.hourBlocks) / range)) : this.requests
  }

  /** Spends `n` requests of `component` on `provider` when they fit; otherwise spends nothing and says why. */
  take(component: Component, provider: string, n: bigint, range: number, now: number = Date.now()): HistoryTake {
    const most = BigInt(this.most(component, range))
    if (n > most) return 'too_wide'
    const e = this.entry(component, provider, now)
    if (e.n + n > most) return 'spent'
    e.n += n
    return 'ok'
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
