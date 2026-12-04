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
import type { Flow } from './value-series.ts'
import type { VsIdleView } from './vs-idle.ts'
import { BENCHMARKS, PRICE_LOOKBACK_DAYS, benchFlows, benchmarkSeries, type BenchmarkView } from '../../web/lib/benchmark.ts'
import { loadMix, type MixUnavailable } from './mix.ts'

const DAY_S = 86_400
const dayOf = (s: number) => new Date(s * 1000).toISOString().slice(0, 10)

export { BENCHMARKS, PRICE_LOOKBACK_DAYS, benchFlows, benchmarkSeries, mixDiffers, priceOn, type BenchFlow, type BenchPoint, type BenchmarkAsset, type BenchmarkView, type Prices } from '../../web/lib/benchmark.ts'

/**
 * otto/mamoru#519: "vs. mix" is Revert-style (Ot, 4 Dec): each position's recorded entry amounts held, for fresh capital
 * only (accounts/mix.ts, web/lib/mix-basket.ts). It is listed only when the recorded provenance covers the whole history.
 */

/**
 * The benchmarks the owner can be shown, on the days of the vs. idle USDC series (same baseline rule: none while net
 * deposited is not complete), from the very flows that series was built from (`flows`, loadVsIdle's snapshot): a flow
 * recorded between two reads must never be in one and not the other.
 */
export async function loadBenchmarks(db: Db, v: Pick<VsIdleView, 'netDeposited' | 'series' | 'values'>, recorded: readonly Flow[], mix?: { userId: string; note: { mixUnavailable?: MixUnavailable } }): Promise<BenchmarkView[]> {
  if (v.netDeposited.status !== 'complete' || !v.series.length) return []
  const tv = new Map(v.values.map((p) => [p.day, p.usd]))
  const values = v.series.flatMap((p) => (tv.has(p.day) ? [{ day: p.day, usd: tv.get(p.day)! }] : []))
  if (values.length !== v.series.length) return []
  const flows = benchFlows(recorded)
  const first = flows.length ? dayOf(Math.min(...flows.map((f) => f.t_s)) - PRICE_LOOKBACK_DAYS * DAY_S) : BACKFILL_FROM
  const prices = await readPrices(db, first < BACKFILL_FROM ? first : BACKFILL_FROM)
  const out: BenchmarkView[] = []
  for (const asset of BENCHMARKS) {
    if (asset === 'mix') {
      if (!mix) continue
      const r = await loadMix(db, mix.userId, recorded, values, prices)
      if ('series' in r) out.push({ asset, series: r.series })
      else mix.note.mixUnavailable = r.unavailable
      continue
    }
    const series = benchmarkSeries(asset, flows, values, prices)
    if (series && series.length === values.length) out.push({ asset, series })
  }
  return out
}
