// otto/mamoru#519: the benchmark math, pure (no D1, no DOM): the API (api/accounts/benchmarks.ts) computes the series
// here and the dev fixtures draw theirs with it. The definition is on the ticket and in api/accounts/benchmarks.ts.
// Every flow changes the hold by exactly its value at its day's prices (a deposit adds, a withdrawal takes away).
export type BenchmarkAsset = 'ETH' | 'BTC' | 'mix'
/**
 * otto/mamoru#519: "vs. mix" is parked (Ot, 7 Dec: only while its data is valid). On 7 Dec no account's recorded provenance
 * covered its history, so it was offered to nobody. The code (mix-basket.ts, accounts/mix.ts, the picker's label) stays;
 * set MIX_LISTED to true to offer it again, once real accounts have a complete cover and recorded mints.
 */
export const MIX_LISTED = false
export const BENCHMARKS: readonly BenchmarkAsset[] = MIX_LISTED ? ['ETH', 'BTC', 'mix'] : ['ETH', 'BTC']
export const PRICE_LOOKBACK_DAYS = 3

/** One flow in USD (positive), its direction, and for a deposit the token it brought (USDC when absent). */
export type BenchFlow = { t_s: number; kind: 'in' | 'out'; usd: number; token?: { asset: string; amount: number } }
export type BenchPoint = { day: string; netUsd: number; holdUsd: number }
export type BenchmarkView = { asset: BenchmarkAsset; series: BenchPoint[] }
export type Prices = ReadonlyMap<string, ReadonlyMap<string, number>>

const DAY_S = 86_400
const cents = (usd: number) => Math.round(usd * 100)
const dayOf = (s: number) => new Date(s * 1000).toISOString().slice(0, 10)
const endOf = (day: string) => Date.parse(`${day}T00:00:00.000Z`) / 1000 + DAY_S - 1

/** The asset's price of `day`, or the last earlier one up to PRICE_LOOKBACK_DAYS back; USDC is 1. */
export function priceOn(prices: Prices, asset: string, day: string): number | null {
  if (asset === 'USDC') return 1
  const m = prices.get(asset)
  if (!m) return null
  for (let i = 0; i <= PRICE_LOOKBACK_DAYS; i++) {
    const p = m.get(dayOf(Date.parse(`${day}T00:00:00.000Z`) / 1000 - i * DAY_S))
    if (p !== undefined && p > 0) return p
  }
  return null
}

/**
 * The benchmark's net by day, on the days of `values` (Total value by day, as the top row shows it), or null when a
 * price it needs is missing. `asset` 'USDC' is the identity (net = value − net deposited) the tests hold it to.
 */
export function benchmarkSeries(asset: BenchmarkAsset | 'USDC', flows: readonly BenchFlow[], values: readonly { day: string; usd: number }[], prices: Prices): BenchPoint[] | null {
  const money = [...flows].sort((a, b) => a.t_s - b.t_s)
  const held = new Map<string, number>() // token -> amount (USDC in dollars)
  const add = (t: string, n: number) => held.set(t, (held.get(t) ?? 0) + n)
  const worth = (day: string): number | null => {
    let v = 0
    for (const [t, n] of held) {
      if (n === 0) continue
      const p = priceOn(prices, t, day)
      if (p === null) return null
      v += n * p
    }
    return v
  }
  const apply = (f: BenchFlow): boolean => {
    const day = dayOf(f.t_s)
    if (asset !== 'mix') {
      const p = priceOn(prices, asset, day)
      if (p === null) return false
      add(asset, (f.kind === 'in' ? f.usd : -f.usd) / p)
      return true
    }
    if (f.kind === 'in') {
      const tok = f.token ?? { asset: 'USDC', amount: f.usd }
      if (tok.asset !== 'USDC' && priceOn(prices, tok.asset, day) === null) return false
      add(tok.asset, tok.amount)
      return true
    }
    // A withdrawal of X sells the same fraction of every token held (the positive amounts), worth X in all at its day's
    // prices; what they cannot cover is owed as negative USDC. The hold falls by exactly X, whatever was owed before (a
    // USDC deficit is a debt, not something to sell): review of #530.
    let gross = 0
    for (const [t, n] of held) {
      if (n <= 0) continue
      const p = priceOn(prices, t, day)
      if (p === null) return false
      gross += n * p
    }
    const frac = gross > 0 ? Math.min(1, f.usd / gross) : 0
    for (const [t, n] of held) if (n > 0) held.set(t, n * (1 - frac))
    add('USDC', -(f.usd - frac * gross))
    return true
  }
  const out: BenchPoint[] = []
  let i = 0
  for (const p of values) {
    const end = endOf(p.day)
    while (i < money.length && money[i]!.t_s <= end) if (!apply(money[i++]!)) return null
    if (i === 0) continue // before the first flow there is no baseline
    const hold = worth(p.day)
    if (hold === null) return null
    out.push({ day: p.day, holdUsd: cents(hold) / 100, netUsd: (cents(p.usd) - cents(hold)) / 100 })
  }
  return out
}

/** A recorded flow as the benchmarks read it: a deposit carries its token (USDC unless the flow names another). */
export function benchFlows(flows: readonly { kind: 'in' | 'out' | 'gap'; t_s: number; usd: number; token?: { asset: string; amount: number } }[]): BenchFlow[] {
  return flows.flatMap((f) => (f.kind === 'gap' ? [] : [{ t_s: f.t_s, kind: f.kind, usd: f.usd / 1e6, ...(f.kind === 'in' ? { token: f.token ?? { asset: 'USDC', amount: f.usd / 1e6 } } : {}) }]))
}

/** The mix is worth listing only when it holds a token other than USDC; otherwise it is vs. idle USDC. */
export const mixDiffers = (flows: readonly BenchFlow[]) => flows.some((f) => f.kind === 'in' && f.token && f.token.asset !== 'USDC')

