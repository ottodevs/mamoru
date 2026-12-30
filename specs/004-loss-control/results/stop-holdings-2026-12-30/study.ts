// otto/mamoru#649 (spec 023 SP-06): the runs of ../stop-2026-12-29 again, with the stop read by the operator's own book, which works out
// from the account's holdings what moved. The published rule was told. Results: ../stop-holdings-2026-12-30.md.
//
//   bun specs/004-loss-control/results/stop-holdings-2026-12-30/study.ts --out <file.json> [--jobs 4] [--only <variant,...>]
//   bun specs/004-loss-control/results/stop-holdings-2026-12-30/study.ts --tables <file.json>
//   bun specs/004-loss-control/results/stop-holdings-2026-12-30/study.ts --starts <file.json> --cells <id,...> [--moved 12]
//     Both rules from starts a sample apart: how much of a difference between two runs is only where they start.
import { readFileSync, writeFileSync } from 'node:fs'
import { operatorStop, type LabStop } from '../../../../apps/mamoru-operator/test/lab-stop.ts'
import { decodeDataset, type DatasetJson } from '../../../../packages/backtest/src/dataset.ts'
import { datasetsDir } from '../../../../packages/backtest/src/windows.ts'
import { CELLS, runCell, type Row as Published } from '../stop-2026-12-29/study.ts'

const arg = (name: string) => { const i = process.argv.indexOf(`--${name}`); return i < 0 ? undefined : process.argv[i + 1] }
const only = (arg('only') ?? 'hand,ema,decay-90').split(',')
type Row = Published & { seen: LabStop; feesPct: number }

const tables = arg('tables')
if (tables !== undefined) {
  const told = new Map(['runs-85x2.json', 'runs-forced.json'].flatMap((f) => (JSON.parse(readFileSync(`${import.meta.dir}/../stop-2026-12-29/${f}`, 'utf8')) as Published[]).filter((r) => r.mode === 'vault').map((r) => [`${r.cell}|${r.variant}|${r.flows}`, r] as const)))
  const rows = (JSON.parse(readFileSync(tables, 'utf8')) as Row[]).map((r) => ({ ...r, told: told.get(`${r.cell}|${r.variant}|${r.flows}`)! }))
  const out = (...xs: (string | number)[]) => console.log(`| ${xs.map((x) => (typeof x === 'number' ? x.toFixed(2) : x)).join(' | ')} |`)
  const range = (xs: number[]) => `${Math.min(...xs).toFixed(3)} to ${Math.max(...xs).toFixed(3)}`
  type R = (typeof rows)[number]
  const by = { ret: (r: R) => r.returnPct - r.told.returnPct, fall: (r: R) => r.maxDrawdownPct - r.told.maxDrawdownPct }
  out('Runs', 'Number', 'The same end to the cent', 'Return, points', 'Deepest fall, points', 'The same lowest share', 'Out as cost, bps of the account', 'Largest gain of a read, % of the slack')
  for (const [name, is] of [['recorded', (r: R) => r.split !== 'forced'], ['made', (r: R) => r.split === 'forced']] as const) for (const v of only) {
    const x = rows.filter((r) => is(r) && r.variant === v)
    if (x.length) out(`${name}, ${v}`, String(x.length), String(x.filter((r) => Math.abs(r.endUsdc - r.told.endUsdc) < 0.01).length), range(x.map(by.ret)), range(x.map(by.fall)), String(x.filter((r) => r.stop!.minSharePct === r.told.stop!.minSharePct).length), range(x.map((r) => r.seen.out)), range(x.map((r) => 100 * r.seen.ofSlack)))
  }
  console.log(`\n${rows.length} runs, ${rows.reduce((s, r) => s + r.stop!.reads, 0)} reads, ${rows.reduce((s, r) => s + r.stop!.unread, 0)} not read, ${rows.reduce((s, r) => s + r.seen.over, 0)} with money that nobody moved.`)
  for (const [name, f] of Object.entries(by)) {
    const x = [...rows].sort((a, b) => f(a) - f(b))
    console.log(`\n${name}, the ends:`)
    for (const r of [...x.slice(0, 4), ...x.slice(-4)]) out(f(r).toFixed(3), r.cell, r.variant, r.flows ? 'with money in and out' : '', r.returnPct, r.told.returnPct, r.maxDrawdownPct, r.told.maxDrawdownPct, r.stop!.minSharePct, r.told.stop!.minSharePct)
  }
  console.log('\nThe most fees a day, `hand`, no money in or out: % of the deposit a day, and in all; the largest gain of a read in bps, and of the slack in %; cost in bps; operations')
  for (const r of rows.filter((x) => x.variant === 'hand' && !x.flows).sort((a, b) => b.feesPct / b.days - a.feesPct / a.days).slice(0, 8)) out(r.cell, (r.feesPct / r.days).toFixed(3), r.feesPct, r.seen.gain, 100 * r.seen.ofSlack, r.seen.out, String(r.ops))
  process.exit(0)
}
/** A cell that starts `moved` samples later. */
const later = (c: (typeof CELLS)[number], moved: number) => {
  const all = decodeDataset(JSON.parse(readFileSync(`${datasetsDir()}/${c.file}`, 'utf8')) as DatasetJson).samples
  const first = all.findIndex((s) => (c.from === undefined || s.block >= c.from) && (!c.fromTime || s.time >= Date.parse(c.fromTime) / 1000))
  return { ...c, fromTime: new Date(all[first + moved]!.time * 1000).toISOString() }
}
const cell = arg('cell')
if (cell !== undefined && arg('start') !== undefined) {
  const c = later(CELLS[Number(cell)]!, Number(arg('start')))
  await Bun.write(Bun.stdout, JSON.stringify([undefined, operatorStop].flatMap((reader) => runCell(c, only, reader).filter((r) => r.mode === 'vault').map((r) => ({ start: Number(arg('start')), told: !reader, ...r })))))
  process.exit(0)
}
if (cell !== undefined) {
  await Bun.write(Bun.stdout, JSON.stringify(runCell(CELLS[Number(cell)]!, only, operatorStop)))
  process.exit(0)
}
const starts = arg('starts')
const ids = arg('cells')?.split(',')
type Job = { name: string; args: string[] }
const jobs: Job[] = CELLS.flatMap((c, i) => {
  if (ids && !ids.includes(c.id)) return []
  const args = ['--cell', String(i), '--only', only.join(',')]
  return starts === undefined ? [{ name: c.id, args }] : Array.from({ length: Number(arg('moved') ?? 12) }, (_, k) => ({ name: `${c.id}, ${k} later`, args: [...args, '--start', String(k)] }))
})
const rows: Row[][] = []
const todo = jobs.map((_, i) => i)
const work = async () => {
  for (let i = todo.shift(); i !== undefined; i = todo.shift()) {
    const started = Date.now()
    const p = Bun.spawn(['bun', import.meta.path, ...jobs[i]!.args], { stdout: 'pipe', stderr: 'inherit' })
    const text = await new Response(p.stdout).text()
    if ((await p.exited) !== 0) throw new Error(`${jobs[i]!.name} failed`)
    rows[i] = JSON.parse(text) as Row[]
    writeFileSync((starts ?? arg('out'))!, `[\n${rows.flat().map((r) => JSON.stringify(r)).join(',\n')}\n]\n`)
    console.error(`${jobs[i]!.name}: ${rows[i]!.length} runs, ${Math.round((Date.now() - started) / 1000)} s`)
  }
}
await Promise.all(Array.from({ length: Number(arg('jobs') ?? 4) }, work))
