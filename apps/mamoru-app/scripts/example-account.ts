// otto/mamoru#520 (Ot, 3 and 7 Dec): the visitor's example account, frozen from one Lab replay. Run it again only to
// change the scenario; the app serves what it wrote, as is, and never calls the Lab.
//
//   bun apps/mamoru-app/scripts/example-account.ts [datasets dir]
//
// The scenario: window sep2026 (Base, 2026-09-01..10-01, 5-minute samples), the policy a new account gets today
// (conservador-live-v8: Stable 50 % in the Morpho vault, WETH/USDC 25 %, USDC/cbBTC 25 %), a deposit of 10,530 USDC,
// replayed with the production engine (packages/backtest). It refuses to write when the result hash is not the one
// recorded below, so the example is always that replay. The backtest has no vault liquidity data (its Stable half
// waits, DECIDE_WAIT_VAULT_LIQUIDITY), so that half is put in gtUSDCp at the first sample and grown by the vault's real
// daily share price (Morpho API, specs/004-loss-control/results/raw/stables-4626-data.json), as a real account's is.
// Positions of one pool (an old NFT beside a new one) are one row, as an account shows them. Kept: value and hold by
// hour, every executed operation, the positions at the last sample, the capital worked per pool. Nothing of any account.
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { decodeDataset, priceAt, pricer, runBacktest, type DatasetJson } from '../../../packages/backtest/src/index.ts'
import { conservadorLiveV8 } from '../../../packages/policy/src/index.ts'
import { baseRegistry, entry, type RegistryName } from '../../../packages/registry/src/index.ts'
import { amountsForLiquidityAtPrice } from '../../../packages/uniswap-v3/src/policy-bounds.ts'

const WINDOW = 'sep2026'
const DEPOSIT_USDC = 10_530n
const RESULT_HASH = '0x434cc2c2b70cc6d251f7a0202520be6ad1a845d160e5502b6b07bf3641369104'
const VAULT = 'vault:gtUSDCp'
const OUT = join(import.meta.dir, '../src/web/example/sep2026-10530.json')

const dir = process.argv[2] ?? `${process.env.HOME}/.local/share/mamoru-lab/datasets`
const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as { windows: { id: string; file: string }[] }
const w = manifest.windows.find((x) => x.id === WINDOW)
if (!w) throw new Error(`window ${WINDOW} is not in ${dir}/manifest.json`)
const ds = decodeDataset(JSON.parse(readFileSync(join(dir, w.file), 'utf8')) as DatasetJson)
const policy = conservadorLiveV8
const stableBps = BigInt(policy.buckets.find((b) => b.id === 'stables')!.preference)
const shares = JSON.parse(readFileSync(join(import.meta.dir, '../../../specs/004-loss-control/results/raw/stables-4626-data.json'), 'utf8')) as { vaults: { id?: string; morpho?: { sharePrice: [number, number][] } }[] }
const sharePrice = shares.vaults.find((v) => v.id === 'gtUSDCp')!.morpho!.sharePrice.map(([time, price]) => ({ time, price }))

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
// One row per pool, as an account shows it: the amounts added up, the range of the largest position.
const open = end.positions.filter((p) => p.liquidity > 0n).map((p) => ({ pool: p.pool, tickLower: p.tickLower, tickUpper: p.tickUpper, liquidity: p.liquidity.toString(), ...valued(end.i, p) }))
const worth = (p: (typeof open)[number]) => p.amounts.reduce((n, a) => n + BigInt(a.valueUsdc), 0n)
const positions = [...new Set(open.map((p) => p.pool))].map((pool) => {
  const rows = open.filter((p) => p.pool === pool).sort((a, b) => Number(worth(b) - worth(a)))
  const amounts = rows[0]!.amounts.map((a, k) => {
    const sum = (f: 'amount' | 'valueUsdc') => rows.reduce((n, p) => n + BigInt(p.amounts[k]![f]), 0n).toString()
    return { ...a, amount: sum('amount'), valueUsdc: sum('valueUsdc') }
  })
  return { ...rows[0]!, liquidity: rows.reduce((n, p) => n + BigInt(p.liquidity), 0n).toString(), amounts }
})

// The Stable half, in gtUSDCp from the first sample, grown by its share price.
const t0 = r.series.time[0]!
const stableRaw = (DEPOSIT_USDC * 1_000_000n * stableBps) / 10_000n
const vaultAt = (t: number) => {
  const a = priceAt(sharePrice, t0)
  const b = priceAt(sharePrice, t)
  if (a === null || b === null) throw new Error(`no gtUSDCp share price at ${t0} or ${t}`)
  return BigInt(Math.round(Number(stableRaw) * (b / a)))
}
const growth = (t: number) => vaultAt(t) - stableRaw
for (let k = 1; k < r.series.time.length; k++) {
  const dt = r.series.time[k]! - r.series.time[k - 1]!
  const v = Number(vaultAt(r.series.time[k - 1]!)) * dt
  worked.month.set(VAULT, (worked.month.get(VAULT) ?? 0) + v)
  if (r.series.time[k - 1]! >= r.series.time[r.series.time.length - 1]! - 86_400) worked.day.set(VAULT, (worked.day.get(VAULT) ?? 0) + v)
}
const usdSeconds = (m: Map<string, number>) => [...m].map(([pool, v]) => ({ pool, usdSeconds: Math.round(v) }))

// By hour: the series has one point every 5 minutes; the last point of each hour is kept.
const hourly: { t: number; value: number; hodl: number }[] = []
for (let k = 0; k < r.series.time.length; k++) {
  const t = r.series.time[k]!
  const h = Math.floor(t / 3600)
  const point = { t, value: cents(r.series.value[k]! + growth(t)), hodl: cents(r.series.hodl[k]!) }
  if (hourly.length && Math.floor(hourly[hourly.length - 1]!.t / 3600) === h) hourly[hourly.length - 1] = point
  else hourly.push(point)
}

const tEnd = r.series.time[r.series.time.length - 1]!
const vault = { pool: VAULT, depositUsdc: stableRaw.toString(), valueUsdc: vaultAt(tEnd).toString(), yield: [] as { t: number; usdc: string }[] }
// The vault's growth by hour: its income, as the app counts vault yield.
for (const h of hourly) vault.yield.push({ t: h.t, usdc: growth(h.t).toString() })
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
// The deposit into the vault, at the first sample.
ops.unshift({ t: t0, block: r.window.fromBlock, kind: 'vault_deposit' as never, pool: VAULT as never, code: 'DECIDE_ENTER', gas: '0', fees: '0', spend: [{ token: 'USDC' as never, amount: stableRaw.toString() }] })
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
  metrics: { end: (m.end + growth(tEnd)).toString(), fees: m.fees.toString(), gas: m.gas.toString(), timeInRangeBps: m.timeInRangeBps, maxDrawdownBps: m.maxDrawdownBps },
  hourly,
  positions,
  vault,
  worked: { month: usdSeconds(worked.month), day: usdSeconds(worked.day) },
  ops,
}
writeFileSync(OUT, `${JSON.stringify(out)}\n`)
console.log(`wrote ${OUT}: ${hourly.length} hours, ${positions.length} pools + the vault (${cents(vaultAt(tEnd))}), ${ops.length} operations, end ${cents(m.end)} USDC`)
