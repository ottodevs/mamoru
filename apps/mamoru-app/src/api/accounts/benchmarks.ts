// otto/mamoru#519: the Portfolio's benchmarks beside "vs. idle USDC": what the owner's own deposits and withdrawals would
// be worth held as ETH, as BTC, or as the exact tokens deposited ("vs. mix", as Revert's "vs HODL"). The math is on the
// ticket and in `benchmarkSeries`; prices come only from Mamoru's price store (prices/store.ts), never fetched here.
//
//   units_A(d) = Σ_{flows up to the end of d} ±usd_f / P_A(day of f)      (a withdrawal sells at its day's price)
//   hold_A(d)  = units_A(d) · P_A(d)
//   net_A(d)   = Total value(d) − hold_A(d)                                 (Total value as the top row shows it: net of the Mamoru fee owed)
//
// With P ≡ 1 it is vs. idle USDC exactly. Units may go below zero when more was taken out than the hold is worth (the
// gains taken out), as net deposited does. Mix: each deposit keeps its own token and amount; a withdrawal takes the same
// fraction of every token at its day's prices, any excess as negative USDC. A day without a price takes the last earlier
// one up to PRICE_LOOKBACK_DAYS back; further, or a token with no price at all: no benchmark (never a wrong figure).
import type { Db } from '../env.ts'
import { BACKFILL_FROM, readPrices } from '../prices/store.ts'
import { sleevesOfUser } from './store.ts'
import { flowsOf } from './value-series.ts'
import type { VsIdleView } from './vs-idle.ts'
import { BENCHMARKS, PRICE_LOOKBACK_DAYS, benchmarkSeries, mixDiffers, type BenchFlow, type BenchmarkView } from '../../web/lib/benchmark.ts'

const DAY_S = 86_400
const dayOf = (s: number) => new Date(s * 1000).toISOString().slice(0, 10)

export { BENCHMARKS, PRICE_LOOKBACK_DAYS, benchmarkSeries, mixDiffers, priceOn, type BenchFlow, type BenchPoint, type BenchmarkAsset, type BenchmarkView, type Prices } from '../../web/lib/benchmark.ts'

/**
 * The benchmarks the owner can be shown, on the days of the vs. idle USDC series (same baseline rule: none while net
 * deposited is not complete). Account flows are USDC today (account_flows), so each deposit's token is USDC.
 */
export async function loadBenchmarks(db: Db, userId: string, v: Pick<VsIdleView, 'netDeposited' | 'series' | 'values'>): Promise<BenchmarkView[]> {
  if (v.netDeposited.status !== 'complete' || !v.series.length) return []
  const tv = new Map(v.values.map((p) => [p.day, p.usd]))
  const values = v.series.flatMap((p) => (tv.has(p.day) ? [{ day: p.day, usd: tv.get(p.day)! }] : []))
  if (values.length !== v.series.length) return []
  const flows: BenchFlow[] = (await flowsOf(db, await sleevesOfUser(db, userId))).flatMap((f) => (f.kind === 'gap' ? [] : [{ t_s: f.t_s, kind: f.kind, usd: f.usd / 1e6 }]))
  const first = flows.length ? dayOf(Math.min(...flows.map((f) => f.t_s)) - PRICE_LOOKBACK_DAYS * DAY_S) : BACKFILL_FROM
  const prices = await readPrices(db, first < BACKFILL_FROM ? first : BACKFILL_FROM)
  const out: BenchmarkView[] = []
  for (const asset of BENCHMARKS) {
    if (asset === 'mix' && !mixDiffers(flows)) continue
    const series = benchmarkSeries(asset, flows, values, prices)
    if (series && series.length === values.length) out.push({ asset, series })
  }
  return out
}
