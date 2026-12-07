// otto/mamoru#520 (Ot, 3 and 7 Dec): the visitor's example account, frozen from one Lab replay. Run it again only to
// change the scenario; the app serves what it wrote, as is, and never calls the Lab.
//
//   bun apps/mamoru-app/scripts/example-account.ts [datasets dir]
//
// The scenario agreed on the ticket: window sep2026 (Base, 2026-09-01..10-01, 5-minute samples), policy
// conservador-live-v2, a deposit of 10,530 USDC, replayed with the production engine (packages/backtest). It refuses to
// write when the result hash is not the one posted on the ticket, so the example is always that replay. Kept: the
// value and hold series by hour, every executed operation, the open positions at the last sample with their token
// amounts and range, and the fees each pool paid by day. Nothing else, and nothing of any real account.
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { decodeDataset, pricer, runBacktest, type DatasetJson } from '../../../packages/backtest/src/index.ts'
import { conservadorLiveV2 } from '../../../packages/policy/src/index.ts'
import { baseRegistry, entry, type RegistryName } from '../../../packages/registry/src/index.ts'
import { amountsForLiquidityAtPrice } from '../../../packages/uniswap-v3/src/policy-bounds.ts'

const WINDOW = 'sep2026'
const DEPOSIT_USDC = 10_530n
const RESULT_HASH = '0xc04f99f0e22ecf46e5ca009ef299fe9bd27f977f2b47611aaf52d5350ad4f963'
const OUT = join(import.meta.dir, '../src/web/example/sep2026-10530.json')

const dir = process.argv[2] ?? `${process.env.HOME}/.local/share/mamoru-lab/datasets`
const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as { windows: { id: string; file: string }[] }
const w = manifest.windows.find((x) => x.id === WINDOW)
if (!w) throw new Error(`window ${WINDOW} is not in ${dir}/manifest.json`)
const ds = decodeDataset(JSON.parse(readFileSync(join(dir, w.file), 'utf8')) as DatasetJson)
const policy = conservadorLiveV2

const price = pricer(ds, policy)
const decimals = (t: RegistryName) => entry(t, baseRegistry).decimals ?? 18
type Open = { pool: RegistryName; tickLower: number; tickUpper: number; liquidity: bigint }
/** A position's token amounts and their value in USDC at sample `i`. */
function valued(i: number, p: Open) {
  const e = entry(p.pool, baseRegistry)
  const s = ds.samples[i]!
  const ps = s.pools[ds.pools.indexOf(p.pool)]!
  const { amount0, amount1 } = amountsForLiquidityAtPrice(ps.sqrtPriceX96, p.tickLower, p.tickUpper, p.liquidity)
  return { tick: ps.tick, amounts: ([[e.token0!, amount0], [e.token1!, amount1]] as const).map(([token, amount]) => ({ token, amount: amount.toString(), decimals: decimals(token), valueUsdc: price(s, token, amount).toString() })) }
}
// The capital that worked in each pool, USDC base units x seconds, as the app's WorkedView: over the whole window and
// over its last 24 h (each sample's positions held until the next sample).
const worked = { month: new Map<string, number>(), day: new Map<string, number>() }
let last: { i: number; time: number; positions: readonly Open[] } | null = null
const credit = (to: number) => {
  if (!last) return
  const dt = to - last.time
  for (const p of last.positions) {
    if (p.liquidity === 0n) continue
    const v = valued(last.i, p).amounts.reduce((n, a) => n + Number(a.valueUsdc), 0) * dt
    worked.month.set(p.pool, (worked.month.get(p.pool) ?? 0) + v)
    if (last.time >= ds.samples[ds.samples.length - 1]!.time - 86_400) worked.day.set(p.pool, (worked.day.get(p.pool) ?? 0) + v)
  }
}
const r = runBacktest(ds, policy, {
  deposit: DEPOSIT_USDC * 1_000_000n,
  onSample: (i, time, positions) => {
    credit(time)
    last = { i, time, positions }
  },
})
if (r.resultHash !== RESULT_HASH) throw new Error(`result ${r.resultHash} is not the replay agreed on otto/mamoru#520 (${RESULT_HASH})`)
if (!last) throw new Error('the replay recorded no sample')
const end = last as NonNullable<typeof last>

const cents = (raw: bigint) => Math.round(Number(raw) / 1e4) / 100
const positions = end.positions.filter((p) => p.liquidity > 0n).map((p) => ({ pool: p.pool, tickLower: p.tickLower, tickUpper: p.tickUpper, liquidity: p.liquidity.toString(), ...valued(end.i, p) }))
const usdSeconds = (m: Map<string, number>) => [...m].map(([pool, v]) => ({ pool, usdSeconds: Math.round(v) }))

// By hour: the series has one point every 5 minutes; the last point of each hour is kept.
const hourly: { t: number; value: number; hodl: number }[] = []
for (let k = 0; k < r.series.time.length; k++) {
  const t = r.series.time[k]!
  const h = Math.floor(t / 3600)
  const point = { t, value: cents(r.series.value[k]!), hodl: cents(r.series.hodl[k]!) }
  if (hourly.length && Math.floor(hourly[hourly.length - 1]!.t / 3600) === h) hourly[hourly.length - 1] = point
  else hourly.push(point)
}

const ops = r.ops
  .filter((o) => o.ok)
  .map((o) => ({
    t: o.time,
    block: o.block,
    kind: o.kind,
    pool: o.pool,
    code: o.code,
    gas: o.gasCost.toString(),
    fees: o.feesValue.toString(),
    ...(o.spend?.length ? { spend: o.spend.map((s) => ({ token: s.token, amount: s.amount.toString() })) } : {}),
  }))

const m = r.metrics
const out = {
  source: {
    what: 'Lab replay with the production engine (packages/backtest), otto/mamoru#520',
    window: WINDOW,
    datasetId: r.datasetId,
    policyId: r.policyId,
    simVersion: r.simVersion,
    resultHash: r.resultHash,
    from: r.window.fromTime,
    to: r.window.toTime,
  },
  depositUsdc: DEPOSIT_USDC.toString(),
  metrics: { end: m.end.toString(), fees: m.fees.toString(), gas: m.gas.toString(), timeInRangeBps: m.timeInRangeBps, maxDrawdownBps: m.maxDrawdownBps },
  hourly,
  positions,
  worked: { month: usdSeconds(worked.month), day: usdSeconds(worked.day) },
  ops,
}
writeFileSync(OUT, `${JSON.stringify(out)}\n`)
console.log(`wrote ${OUT}: ${hourly.length} hours, ${positions.length} positions, ${ops.length} operations, end ${cents(m.end)} USDC`)
