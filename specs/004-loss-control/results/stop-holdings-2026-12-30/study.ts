// otto/mamoru#649 (spec 023 SP-06): the windows of ../stop-2026-12-29 again, with the stop read by the operator's own book, which
// works out from the account's holdings what moved. The published rule was told. Results: ../stop-holdings-2026-12-30.md.
//
//   bun specs/004-loss-control/results/stop-holdings-2026-12-30/study.ts --out <file.json> [--jobs 4] [--only <variant,...>]
import { readFileSync, writeFileSync } from 'node:fs'
import { operatorStop } from '../../../../apps/mamoru-operator/test/lab-stop.ts'
import { decodeDataset, type DatasetJson } from '../../../../packages/backtest/src/dataset.ts'
import { runBacktest } from '../../../../packages/backtest/src/run.ts'
import { policyOf } from '../../../../packages/backtest/src/sweep.ts'
import type { Dataset } from '../../../../packages/backtest/src/types.ts'
import { datasetsDir } from '../../../../packages/backtest/src/windows.ts'
import { asVault, CELLS, made, VARIANTS, type Row as Published } from '../stop-2026-12-29/study.ts'

const DEPOSIT = 10_000n * 1_000_000n
const arg = (name: string) => { const i = process.argv.indexOf(`--${name}`); return i < 0 ? undefined : process.argv[i + 1] }
const round = (x: number, n = 1000) => Math.round(x * n) / n

/** `told`: the published run. Bps of the account; `gainOfSlackPct`: the most a read gained beside the prices, of what still is a gain. */
type Row = { cell: string; variant: string; flows: boolean; reads: number; endUsdc: number; toldEndUsdc: number; nearestPct: number; toldNearestPct: number; minSharePct: number; toldMinSharePct: number; ops: number; toldOps: number; outBps: number; lostBps: number; gainBps: number; gainOfSlackPct: number; over: number; feesPct: number }

function runCell(i: number, only: string[]): Row[] {
  const c = CELLS[i]!
  const published = ['runs-85x2.json', 'runs-forced.json'].flatMap((f) => JSON.parse(readFileSync(`${import.meta.dir}/../stop-2026-12-29/${f}`, 'utf8')) as Published[])
  const at = (iso?: string) => (iso ? Date.parse(iso) / 1000 : undefined)
  const full = c.ticks ? made(c.ticks, c.days!) : decodeDataset(JSON.parse(readFileSync(`${datasetsDir()}/${c.file}`, 'utf8')) as DatasetJson)
  const own: Dataset = { ...full, samples: full.samples.filter((s) => (c.from === undefined || s.block >= c.from) && (c.to === undefined || s.block <= c.to) && (!c.fromTime || s.time >= at(c.fromTime)!) && (!c.toTime || s.time < at(c.toTime)!)) }
  const ds = asVault(own)
  const n = ds.samples.length
  const moves = { topUps: [Math.floor(n / 4), Math.floor((3 * n) / 4)].map((k) => ({ at: k, amount: DEPOSIT / 4n })), withdrawals: [{ at: Math.floor(n / 2), shareBps: 3000 }] }
  const moved = new Set([...moves.topUps, ...moves.withdrawals].map((m) => ds.samples[m.at]!.time))
  return only.flatMap((variant) => [false, true].map((flows): Row => {
    const policy = policyOf(VARIANTS.find((v) => v.name === variant)!)
    const book = operatorStop(policy, flows ? moved : new Set())
    const r = runBacktest(ds, policy, { deposit: DEPOSIT, reviewEvery: 1, sessions: 'enforce', sessionRenewal: 'renewed', capUsdc: DEPOSIT, ...(flows ? moves : {}), stopRead: book.read })
    const told = published.find((p) => p.cell === c.id && p.variant === variant && p.mode === 'vault' && p.flows === flows)!
    return { cell: c.id, variant, flows, reads: r.stop!.reads, endUsdc: round(Number(r.metrics.end) / 1e6), toldEndUsdc: told.endUsdc, nearestPct: r.stop!.nearestBps / 100, toldNearestPct: told.stop!.nearestPct, minSharePct: r.stop!.minShareBps / 100, toldMinSharePct: told.stop!.minSharePct, ops: r.ops.filter((o) => o.ok).length, toldOps: told.ops, outBps: round(book.seen.out), lostBps: round(book.seen.lost), gainBps: round(book.seen.gain), gainOfSlackPct: round(book.seen.ofSlack * 100, 10), over: book.seen.over, feesPct: round((100 * Number(r.metrics.fees)) / Number(DEPOSIT)) }
  }))
}

const only = (arg('only') ?? 'hand,ema,decay-90').split(',')
const cell = arg('cell')
if (cell !== undefined) {
  await Bun.write(Bun.stdout, JSON.stringify(runCell(Number(cell), only)))
  process.exit(0)
}
const cells = CELLS.map((_, i) => i)
const rows: Row[][] = []
const work = async () => {
  for (let i = cells.shift(); i !== undefined; i = cells.shift()) {
    const started = Date.now()
    const p = Bun.spawn(['bun', import.meta.path, '--cell', String(i), '--only', only.join(',')], { stdout: 'pipe', stderr: 'inherit' })
    const text = await new Response(p.stdout).text()
    if ((await p.exited) !== 0) throw new Error(`cell ${CELLS[i]!.id} failed`)
    rows[i] = JSON.parse(text) as Row[]
    writeFileSync(arg('out')!, `[\n${rows.flat().map((r) => JSON.stringify(r)).join(',\n')}\n]\n`)
    console.error(`${CELLS[i]!.id}: ${rows[i]!.length} runs, ${Math.round((Date.now() - started) / 1000)} s`)
  }
}
await Promise.all(Array.from({ length: Number(arg('jobs') ?? 4) }, work))
