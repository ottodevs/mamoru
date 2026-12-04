// otto/mamoru#519: "vs. mix", Revert-style, pure (no D1, no DOM). The counterfactual holds, for the owner's fresh capital,
// the exact token amounts its positions entered with, as if never put to work after that; idle USDC stays USDC. The rule
// is on the ticket; in short, events in chain order, owner-level across chains:
//
//   deposit X        B.USDC += X
//   out (a0, a1)     R += (a0, a1)                         principal a position gave back (exit, reduce, re-range, unwind)
//   fee v            R.USDC += v                           collected fees are earned, never fresh
//   in (a0, a1) = V  r = min(value(R), V) leaves R pro rata; the fresh part f = V − r swaps f of B.USDC for (a0, a1)·f/V
//   withdrawal X     R gives up min(value(R), X) pro rata; B sells X pro rata of its positive amounts, the rest a USDC debt
//
// Values at the day's closes. A re-range (A out, then A' in from it) is all recycled, so the basket does not change: no
// double count. Swaps, vault moves and bridges between the owner's Safes change neither B nor R.

export type MixEvent =
  | { t: number; kind: 'deposit' | 'withdrawal'; usd: number }
  | { t: number; kind: 'fee'; usd: number }
  /** `ord` orders moves of the same second (block, then log index); `tokens` are price assets ('ETH', 'BTC', 'MON', 'USDC'). */
  | { t: number; ord?: number; kind: 'in' | 'out'; tokens: [string, number][] }
export type Prices = ReadonlyMap<string, ReadonlyMap<string, number>>
export type MixPoint = { day: string; holdUsd: number; netUsd: number }

const DAY_S = 86_400
export const MIX_PRICE_LOOKBACK_DAYS = 3
/** A fresh part this small (a dollar cent) is rounding between a position's exit and the next entry, not new capital. */
const FRESH_MIN_USD = 0.01
const dayOf = (s: number) => new Date(s * 1000).toISOString().slice(0, 10)
const endOf = (day: string) => Date.parse(`${day}T00:00:00.000Z`) / 1000 + DAY_S - 1
const cents = (usd: number) => Math.round(usd * 100)

function priceOn(prices: Prices, asset: string, day: string): number | null {
  if (asset === 'USDC') return 1
  const m = prices.get(asset)
  if (!m) return null
  for (let i = 0; i <= MIX_PRICE_LOOKBACK_DAYS; i++) {
    const p = m.get(dayOf(Date.parse(`${day}T00:00:00.000Z`) / 1000 - i * DAY_S))
    if (p !== undefined && p > 0) return p
  }
  return null
}

/**
 * Order of events of the same second (review of #538: a total order): deposits, then principal out, fees collected,
 * principal in, withdrawals; within one kind, chain order (`ord`). A re-range's exit and its fees always reach R before
 * its entry draws on it.
 */
const RANK: Record<MixEvent['kind'], number> = { deposit: 0, out: 1, fee: 2, in: 3, withdrawal: 4 }
const ordOf = (e: MixEvent) => ('ord' in e ? (e.ord ?? 0) : 0)

/**
 * The basket's value and vs. mix by day, on the days of `values` (Total value by day as the top row shows it), or null
 * when a price it needs is missing. Days before the first event have no point (no baseline).
 */
export function mixSeries(events: readonly MixEvent[], values: readonly { day: string; usd: number }[], prices: Prices): MixPoint[] | null {
  const ev = [...events].sort((a, b) => a.t - b.t || RANK[a.kind] - RANK[b.kind] || ordOf(a) - ordOf(b))
  const B = new Map<string, number>()
  const R = new Map<string, number>()
  const add = (m: Map<string, number>, k: string, n: number) => m.set(k, (m.get(k) ?? 0) + n)
  const worth = (m: Map<string, number>, day: string, positiveOnly = false): number | null => {
    let v = 0
    for (const [k, n] of m) {
      if (n === 0 || (positiveOnly && n < 0)) continue
      const p = priceOn(prices, k, day)
      if (p === null) return null
      v += n * p
    }
    return v
  }
  const scale = (m: Map<string, number>, keep: number) => {
    for (const [k, n] of m) if (n > 0) m.set(k, n * keep)
  }
  const apply = (e: MixEvent): boolean => {
    const day = dayOf(e.t)
    if (e.kind === 'deposit') return add(B, 'USDC', e.usd), true
    if (e.kind === 'fee') return add(R, 'USDC', e.usd), true
    if (e.kind === 'out') {
      for (const [k, n] of e.tokens) add(R, k, n)
      return true
    }
    if (e.kind === 'in') {
      let V = 0
      for (const [k, n] of e.tokens) {
        const p = priceOn(prices, k, day)
        if (p === null) return false
        V += n * p
      }
      const rv = worth(R, day, true)
      if (rv === null) return false
      const r = Math.min(rv, V)
      if (rv > 0) scale(R, 1 - r / rv)
      const f = V - r
      if (f > FRESH_MIN_USD && V > 0) {
        add(B, 'USDC', -f)
        for (const [k, n] of e.tokens) add(B, k, (n * f) / V)
      }
      return true
    }
    // Withdrawal: the Safe pays from recycled money first; the counterfactual sells X of the basket.
    if (e.kind !== 'withdrawal') return false
    const rv = worth(R, day, true)
    const gross = worth(B, day, true)
    if (rv === null || gross === null) return false
    if (rv > 0) scale(R, 1 - Math.min(rv, e.usd) / rv)
    const frac = gross > 0 ? Math.min(1, e.usd / gross) : 0
    scale(B, 1 - frac)
    add(B, 'USDC', -(e.usd - frac * gross))
    return true
  }
  const out: MixPoint[] = []
  let i = 0
  for (const p of values) {
    const end = endOf(p.day)
    while (i < ev.length && ev[i]!.t <= end) if (!apply(ev[i++]!)) return null
    if (i === 0) continue
    const hold = worth(B, p.day)
    if (hold === null) return null
    out.push({ day: p.day, holdUsd: cents(hold) / 100, netUsd: (cents(p.usd) - cents(hold)) / 100 })
  }
  return out
}

/** Registry token symbols to the price store's assets; a token not here has no price, so the mix is not offered. */
export const MIX_PRICE_ASSET: Record<string, string> = { USDC: 'USDC', USDT: 'USDC', WETH: 'ETH', ETH: 'ETH', cbBTC: 'BTC', WBTC: 'BTC', WMON: 'MON', MON: 'MON' }
