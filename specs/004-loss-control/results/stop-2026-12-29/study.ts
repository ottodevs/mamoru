// otto/mamoru#553: how an account the automatic stop took out of the pools gets back in. Protocol and results:
// ../stop-reentry-2026-12-29.md. Runs the production rule (`stopStep`, `decide`) in the Lab, with money coming in and going
// out during the run, and measures a time-weighted index, so neither a deposit nor a withdrawal is a gain or a fall.
//
//   bun specs/004-loss-control/results/stop-2026-12-29/study.ts --out <file.json> [--jobs 5] [--only <variant,...>]
//     [--cells <part of an id,...>] [--rule 8500x2]
// The `forced` cells run only when asked for (`--cells forced`): made-up prices, for falls deeper than the recorded ones.
import { readFileSync, writeFileSync } from 'node:fs'
import { policyOf, type Variant } from '../../../../packages/backtest/src/sweep.ts'
import { decodeDataset, type DatasetJson } from '../../../../packages/backtest/src/dataset.ts'
import { syntheticDataset } from '../../../../packages/backtest/src/fixtures.ts'
import { amountsOf } from '../../../../packages/decide/src/index.ts'
import { baseRegistry, entry } from '../../../../packages/registry/src/index.ts'
import { runBacktest } from '../../../../packages/backtest/src/run.ts'
import type { StopTrack } from '../../../../packages/backtest/src/stop.ts'
import type { Dataset, SimConfig } from '../../../../packages/backtest/src/types.ts'
import type { PolicyVersion } from '../../../../packages/policy/src/index.ts'
import { valueIn } from '../../../../packages/backtest/src/world.ts'
import { datasetsDir, LAB_WINDOWS, windowBlocks } from '../../../../packages/backtest/src/windows.ts'

const DAY = 86_400
const STABLES = 'pool:USDC/USDT/100'
const HOURLY = 'base-2024-10-2026-02-1h.json'
const DEPOSIT = 10_000n * 1_000_000n
/** A price at half, in ticks. */
const HALF = -6_932
/** What the Stable half earns in the `vault` mode, a year. The vault of v8 paid 4.2 to 6.4 % in the windows with its price recorded. */
const VAULT_RATE = 0.04

const buckets = (stables: number) => ({ buckets: [{ id: 'stables', preference: stables, pools: [STABLES] }, { id: 'btc-usdc', preference: (10_000 - stables) / 2, pools: ['pool:USDC/cbBTC/500'] }, { id: 'risk', preference: (10_000 - stables) / 2, pools: ['pool:WETH/USDC/3000'] }] })
const live = { depth: { impactBps: 30, shareBps: 500, stablesImpactBps: 5 }, capUsdc: 10_000, rerange: { mode: 'lazy', edgeBufferTicks: 100, edgeBufferBps: 2500, minDwellSeconds: 1800, maxWaitSeconds: 21_600, horizonSeconds: 86_400, lvrWeightBps: 10_000, costTest: 'off', maxPerWeek: 2 } }
const variant = (name: string, stables = 5000, stop?: object) => ({ name, policy: 'conservador-live-v2', overrides: buckets(stables), engine: { ...live, ...(stop ? { stop } : {}) } }) as unknown as Variant
const arg = (name: string) => { const i = process.argv.indexOf(`--${name}`); return i < 0 ? undefined : process.argv[i + 1] }
const [floorBps, multiplier] = (arg('rule') ?? '8500x2').split('x').map(Number)
const RULE = { floorBps, multiplier }
export const VARIANTS: Variant[] = [
  variant('none'),
  variant('static-70-15-15', 7000),
  variant('hand', 5000, { ...RULE, reentry: 'hand' }),
  variant('ema', 5000, { ...RULE, reentry: 'ema' }),
  ...[7, 14, 30, 60, 90].map((decayDays) => variant(`decay-${decayDays}`, 5000, { ...RULE, reentry: { decayDays } })),
]

/** The stables pool as a vault: always at 1, deep, and its fees worth VAULT_RATE a year on the policy's 40-tick range. */
function asVault(ds: Dataset): Dataset {
  const k = ds.pools.indexOf(STABLES)
  const perLiquidity = 2 * (1 - 1.0001 ** -10)
  const t0 = ds.samples[0]!.time
  return {
    ...ds,
    samples: ds.samples.map((s) => ({
      ...s,
      pools: s.pools.map((p, i) => (i !== k ? p : { ...ds.samples.find((x) => x.pools[k])!.pools[k]!, tick: 0, sqrtPriceX96: 1n << 96n, liquidity: 10n ** 24n, feeGrowthGlobal1X128: 0n, feeGrowthGlobal0X128: BigInt(Math.round(((s.time - t0) / (365 * DAY)) * VAULT_RATE * perLiquidity * 2 ** 80)) << 48n, ...('tickCumulative' in (p ?? {}) ? { tickCumulative: 0n } : {}) })),
    })) as Dataset['samples'],
  }
}

/** What the positions outside the Stable pool are worth in USDC at the sample's price, as `Bucket.preference` counts them. */
function volatileOf(ds: Dataset, i: number, ps: readonly { pool: string; liquidity: bigint; tickLower: number; tickUpper: number }[]): number {
  let usdc = 0n
  for (const p of ps) {
    const s = ds.samples[i]!.pools[ds.pools.indexOf(p.pool as never)]
    if (p.pool === STABLES || !s) continue
    const e = entry(p.pool as never, baseRegistry)
    const { amount0, amount1 } = amountsOf(s.sqrtPriceX96, p.tickLower, p.tickUpper, p.liquidity)
    usdc += valueIn(e, s, e.token0!, amount0, 'USDC') + valueIn(e, s, e.token1!, amount1, 'USDC')
  }
  return Number(usdc)
}

type Cell = { id: string; file: string; split: 'train' | 'test' | 'whole' | 'forced'; ticks?: (day: number) => number; days?: number; fallAt?: number; from?: number; to?: number; fromTime?: string; toTime?: string }
/** 10 % down, in ticks: the account stays under its high, so that one gets old. */
const SLIP = -1_054
/**
 * Five days flat, down `fall` ticks in `days`, then to `end` in 40 days, and there. `age`: 10 % down in two days after the high,
 * flat from there, and the fall starts so many days after the high.
 */
const forced = (id: string, fall: number, days: number, end: number, age = 0): Cell => {
  const at = 5 + age
  const base = age ? SLIP : 0
  return {
    id: `forced: ${id}${age ? `, ${age} days after the high` : ''}`, file: '', split: 'forced', days: age ? at + days + 45 : 90, fallAt: at,
    ticks: (day) => (day <= at ? base * Math.min(1, Math.max(0, day - 5) / 2) : base + (day <= at + days ? (fall * (day - at)) / days : fall + ((end - fall) * Math.min(40, day - at - days)) / 40)),
  }
}
export const CELLS: Cell[] = [
  ...LAB_WINDOWS.filter((w) => w.id !== 'aug2024').map((w) => ({ id: w.id, file: w.file, split: w.split, from: windowBlocks(w).fromBlock, to: windowBlocks(w).toBlock })),
  ...['13', '20', '27'].map((d) => ({ id: `nov2026 from ${d} Nov`, file: 'base-2026-11-fall-10m.json', split: 'test' as const, fromTime: `2026-11-${d}T00:00:00Z` })),
  ...['2024-10-01', '2024-12-01'].map((d) => ({ id: `hourly ${d} to 2025-03-31`, file: HOURLY, split: 'train' as const, fromTime: `${d}T00:00:00Z`, toTime: '2025-04-01T00:00:00Z' })),
  ...['2025-04-01', '2025-08-01', '2025-12-01'].map((d) => ({ id: `hourly ${d} to the end`, file: HOURLY, split: 'test' as const, fromTime: `${d}T00:00:00Z` })),
  { id: 'hourly, the 16 months', file: HOURLY, split: 'whole' },
  // In 20 days the stop follows the fall, and even three quarters leave it a share over zero. In 12 hours the spot price is too
  // far from its mean for anything to trade: half leaves a share, three quarters none.
  forced('half in 20 days, back up in 40 days', HALF, 20, 0),
  forced('half in 20 days, then flat', HALF, 20, HALF),
  forced('half in 20 days, then another third in 40 days', HALF, 20, HALF - 4_055),
  forced('half in 12 hours, back up in 40 days', HALF, 0.5, 0),
  forced('half in 12 hours, then flat', HALF, 0.5, HALF),
  forced('three quarters in 20 days, back up in 40 days', 2 * HALF, 20, 0),
  forced('three quarters in 20 days, then flat', 2 * HALF, 20, 2 * HALF),
  forced('three quarters in 12 hours, back up in 40 days', 2 * HALF, 0.5, 0),
  forced('three quarters in 12 hours, then flat', 2 * HALF, 0.5, 2 * HALF),
  ...[45, 80].flatMap((age) => [
    forced('half in 20 days, back up in 40 days', HALF, 20, 0, age),
    forced('half in 20 days, then flat', HALF, 20, HALF, age),
    forced('half in 12 hours, then flat', HALF, 0.5, HALF, age),
    forced('three quarters in 20 days, back up in 40 days', 2 * HALF, 20, 0, age),
    forced('three quarters in 20 days, then flat', 2 * HALF, 20, 2 * HALF, age),
    forced('three quarters in 12 hours, then flat', 2 * HALF, 0.5, 2 * HALF, age),
  ]),
]

/** Both volatile tokens at `ticks(day)` from their start, with a wave of 2 % every three days, hourly. No swap fees: only what the rule does. */
const made = (ticks: (day: number) => number, days: number): Dataset =>
  syntheticDataset({ samples: Math.round(24 * days), step: 3_600, tick: (k, i) => { const d = Math.round(ticks(i / 24) + 200 * Math.sin((2 * Math.PI * i) / 72)); return k === 1 ? -d : k === 2 ? d : 0 } })

export type Row = { cell: string; split: Cell['split']; mode: 'vault' | 'lab'; flows: boolean; variant: string; days: number; returnPct: number; maxDrawdownPct: number; ops: number; volatileOps: number; gasUsdc: number; outOfPoolsPct: number; exposurePct: number; refused: number; endUsdc: number; labReturnPct: number; stop?: StopRow }
/** What the stop itself read (`RunResult.stop`): percent of the high or of the account, times as ISO dates. */
/** `highAgeDays`: how old the high was when a made fall started. */
export type StopRow = { highAgeDays?: number; reads: number; unread: number; moves: number; restarts: number; minSharePct: number; nearestPct: number; fallPct: number; overLimitPct: number; sellingPct: number; longestSale: number; atZeroPct: number; zeros: { at: string; emptied: string | null; back: string | null }[] }
const stopRow = (t: StopTrack, fall?: number): StopRow => {
  const at = (time: number | null) => (time === null ? null : new Date(time * 1000).toISOString().slice(0, 16))
  const high = fall === undefined ? undefined : t.highs.filter((x) => x <= fall).at(-1)
  return { ...(high === undefined ? {} : { highAgeDays: Math.round((10 * (fall! - high)) / DAY) / 10 }), reads: t.reads, unread: t.unread, moves: t.changes.length, restarts: t.restarts, minSharePct: t.minShareBps / 100, nearestPct: t.nearestBps / 100, fallPct: t.fallBps / 100, overLimitPct: t.overLimitBps / 100, sellingPct: Math.round((10_000 * t.selling) / Math.max(1, t.reads)) / 100, longestSale: t.longestSale, atZeroPct: Math.round((10_000 * t.atZero) / Math.max(1, t.reads)) / 100, zeros: t.zeros.map((z) => ({ at: at(z.time)!, emptied: at(z.emptied), back: at(z.back) })) }
}

/** `reader` (otto/mamoru#649): who reads the stop in place of the rule that is told what moved, given when the run moves money (unix s). `vault` mode only. */
export type Reader<T> = (policy: PolicyVersion, moves: ReadonlySet<number>) => { read: NonNullable<SimConfig['stopRead']>; seen: T }
export function runCell<T>(c: Cell, only?: string[], reader?: Reader<T>): (Row & { seen?: T; feesPct?: number })[] {
  const full = c.ticks ? made(c.ticks, c.days!) : decodeDataset(JSON.parse(readFileSync(`${datasetsDir()}/${c.file}`, 'utf8')) as DatasetJson)
  const at = (iso?: string) => (iso ? Date.parse(iso) / 1000 : undefined)
  const own: Dataset = { ...full, samples: full.samples.filter((s) => (c.from === undefined || s.block >= c.from) && (c.to === undefined || s.block <= c.to) && (!c.fromTime || s.time >= at(c.fromTime)!) && (!c.toTime || s.time < at(c.toTime)!)) }
  const n = own.samples.length
  // A quarter more comes in at a quarter of the run, 30 % of everything leaves half way, and another quarter comes at three quarters.
  const moves = { topUps: [Math.floor(n / 4), Math.floor((3 * n) / 4)].map((i) => ({ at: i, amount: DEPOSIT / 4n })), withdrawals: [{ at: Math.floor(n / 2), shareBps: 3000 }] }
  const movedAt = [...moves.topUps, ...moves.withdrawals].map((m) => own.samples[m.at]!.time)
  const rows: (Row & { seen?: T; feesPct?: number })[] = []
  for (const mode of c.ticks || reader ? (['vault'] as const) : (['vault', 'lab'] as const)) {
    const ds = mode === 'vault' ? asVault(own) : own
    for (const v of VARIANTS) {
      if (only && !only.includes(v.name)) continue
      // The Lab's own Stable pool only to tie the runs to the published ones (`fall-window-2026-12-04.md`).
      if (mode === 'lab' && !['none', 'static-70-15-15', 'hand'].includes(v.name)) continue
      for (const flows of mode === 'vault' ? [false, true] : [false]) {
        let out = 0
        const exposed: number[] = []
        const policy = policyOf(v)
        const book = reader?.(policy, new Set(flows ? movedAt : []))
        const r = runBacktest(ds, policy, { ...(book ? { stopRead: book.read } : {}), deposit: DEPOSIT, reviewEvery: 1, sessions: 'enforce', sessionRenewal: 'renewed', capUsdc: DEPOSIT, ...(flows ? moves : {}), onSample: (i, _t, ps) => { exposed.push(volatileOf(ds, i, ps)); if (!ps.some((p) => p.pool !== STABLES && p.liquidity > 0n)) out++ } })
        const gasAt = new Map<number, number>()
        for (const o of r.ops) if (o.ok) gasAt.set(o.time, (gasAt.get(o.time) ?? 0) + Number(o.gasCost))
        const flowAt = new Map<number, { add: number; keep: number }>()
        if (flows) {
          const timeOf = (i: number) => own.samples[i]!.time
          for (const t of moves.topUps) flowAt.set(timeOf(t.at), { add: Number(t.amount), keep: 1 })
          for (const t of moves.withdrawals) flowAt.set(timeOf(t.at), { add: 0, keep: 1 - t.shareBps / 10_000 })
        }
        // The account's value before this sample's gas and flows, over what it was after the last one's.
        let index = 1
        let high = 1
        let dd = 0
        let gas = 0
        let last = Number(DEPOSIT)
        r.series.time.forEach((time, i) => {
          const spent = gasAt.get(time) ?? 0
          gas += spent
          const now = Number(r.series.value[i]!) + gas
          const f = flowAt.get(time) ?? { add: 0, keep: 1 }
          // A withdrawal takes its share of the tokens, and gas is not paid with them: `now` is all of them.
          index *= 1 + (now / f.keep - f.add - spent - last) / last
          last = now
          high = Math.max(high, index)
          dd = Math.max(dd, 1 - index / high)
        })
        const round = (x: number) => Math.round(x * 1000) / 1000
        rows.push({ cell: c.id, split: c.split, mode, flows, variant: v.name, days: round(r.metrics.days), returnPct: round((index - 1) * 100), maxDrawdownPct: round(dd * 100), ops: r.ops.filter((o) => o.ok).length, volatileOps: r.ops.filter((o) => o.ok && o.pool !== STABLES).length, gasUsdc: round(gas / 1e6), outOfPoolsPct: round((100 * out) / exposed.length), exposurePct: round((100 * r.series.value.reduce((s, v, i) => s + (exposed[i] ?? 0) / Number(v), 0)) / r.series.value.length), refused: r.metrics.refused, endUsdc: round(Number(r.metrics.end) / 1e6), labReturnPct: round(r.metrics.returnBps / 100), ...(r.stop ? { stop: stopRow(r.stop, c.fallAt === undefined ? undefined : own.samples[0]!.time + c.fallAt * DAY) } : {}), ...(book ? { seen: book.seen, feesPct: round((100 * Number(r.metrics.fees)) / Number(DEPOSIT)) } : {}) })
      }
    }
  }
  return rows
}

if (import.meta.main) {
  const only = arg('only')?.split(',')
  const cell = arg('cell')
  if (cell !== undefined) {
    await Bun.write(Bun.stdout, JSON.stringify(runCell(CELLS[Number(cell)]!, only)))
    process.exit(0)
  }
  const cells = CELLS.map((_, i) => i).filter((i) => (arg('cells') ? arg('cells')!.split(',').some((x) => CELLS[i]!.id.includes(x)) : CELLS[i]!.split !== 'forced'))
  const rows: Row[][] = []
  // After each cell: the longest takes over an hour, and what is done is not lost with it.
  const save = () => writeFileSync(arg('out')!, `[\n${rows.flat().map((r) => JSON.stringify(r)).join(',\n')}\n]\n`)
  const work = async () => {
    for (let i = cells.shift(); i !== undefined; i = cells.shift()) {
      const started = Date.now()
      const p = Bun.spawn(['bun', import.meta.path, '--cell', String(i), ...(only ? ['--only', only.join(',')] : []), ...(arg('rule') ? ['--rule', arg('rule')!] : [])], { stdout: 'pipe', stderr: 'inherit' })
      const text = await new Response(p.stdout).text()
      if ((await p.exited) !== 0) throw new Error(`cell ${CELLS[i]!.id} failed`)
      rows[i] = JSON.parse(text) as Row[]
      save()
      console.error(`${CELLS[i]!.id}: ${rows[i]!.length} runs, ${Math.round((Date.now() - started) / 1000)} s`)
    }
  }
  await Promise.all(Array.from({ length: Number(arg('jobs') ?? 4) }, work))
}
