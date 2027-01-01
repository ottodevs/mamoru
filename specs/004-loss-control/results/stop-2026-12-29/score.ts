// otto/mamoru#553: the tables of ../stop-reentry-2026-12-29.md and the choice its protocol fixed, from the rows of study.ts.
//   bun specs/004-loss-control/results/stop-2026-12-29/score.ts runs-85x2.json runs-90x3.json runs-forced.json
import { readFileSync } from 'node:fs'
import type { Row } from './study.ts'

const rows = JSON.parse(readFileSync(process.argv[2]!, 'utf8')) as Row[]
const variants = [...new Set(rows.filter((r) => r.mode === 'vault').map((r) => r.variant))]
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length
const f = (x: number) => (x === 0 ? '0.00' : x.toFixed(2))
const isHourly = (cell: string) => cell.startsWith('hourly')
const of = (split: Row['split'], flows: boolean, variant: string, mode: Row['mode'] = 'vault') => rows.filter((r) => r.split === split && r.flows === flows && r.variant === variant && r.mode === mode)
/** The windows and the hourly cells weigh the same. */
const balanced = (rs: Row[], k: 'returnPct' | 'maxDrawdownPct' | 'exposurePct') => mean([mean(rs.filter((r) => !isHourly(r.cell)).map((r) => r[k])), mean(rs.filter((r) => isHourly(r.cell)).map((r) => r[k]))])

for (const split of ['train', 'test'] as const) {
  for (const flows of [false, true]) {
    console.log(`\n### ${split.toUpperCase()}, ${flows ? 'with money in and out' : 'plain'}\n`)
    console.log('| Variant | Return: windows | Return: hourly | Return: both | Mean drawdown | Worst drawdown | Mean part in volatile pools | Volatile ops |')
    console.log('|---|---|---|---|---|---|---|---|')
    for (const v of variants) {
      const rs = of(split, flows, v)
      console.log(`| ${v} | ${f(mean(rs.filter((r) => !isHourly(r.cell)).map((r) => r.returnPct)))} | ${f(mean(rs.filter((r) => isHourly(r.cell)).map((r) => r.returnPct)))} | ${f(balanced(rs, 'returnPct'))} | ${f(balanced(rs, 'maxDrawdownPct'))} | ${f(Math.max(...rs.map((r) => r.maxDrawdownPct)))} | ${f(balanced(rs, 'exposurePct'))} | ${rs.reduce((s, r) => s + r.volatileOps, 0)} |`)
    }
  }
}
for (const [mode, flows] of [['vault', false], ['vault', true], ['lab', false]] as const) {
  const vs = variants.filter((v) => rows.some((r) => r.mode === mode && r.variant === v))
  console.log(`\n### Every cell, ${mode}, ${flows ? 'with money in and out' : 'plain'}: return % / maximum drawdown %\n`)
  console.log(`| Cell | Split | ${vs.join(' | ')} |\n|---|---|${vs.map(() => '---').join('|')}|`)
  for (const cell of new Set(rows.map((r) => r.cell))) {
    const at = (v: string) => rows.find((r) => r.cell === cell && r.mode === mode && r.flows === flows && r.variant === v)!
    console.log(`| ${cell} | ${at(vs[0]!).split} | ${vs.map((v) => `${f(at(v).returnPct)} / ${f(at(v).maxDrawdownPct)}`).join(' | ')} |`)
  }
}

console.log('\n### The choice, on TRAIN\n')
const train = (v: string, k: 'returnPct' | 'maxDrawdownPct') => mean([false, true].map((flows) => balanced(of('train', flows, v), k)))
const cut = (v: string) => train('none', 'maxDrawdownPct') - train(v, 'maxDrawdownPct')
const rules = variants.filter((v) => v !== 'none' && !v.startsWith('static'))
const kept = rules.filter((v) => cut(v) >= cut('hand') / 2)
for (const v of rules) console.log(`- ${v}: return ${f(train(v, 'returnPct'))}, drawdown cut ${f(cut(v))} (${Math.round((100 * cut(v)) / cut('hand'))} % of hand)${kept.includes(v) ? '' : ', out'}`)
const best = Math.max(...kept.map((v) => train(v, 'returnPct')))
const ops = (v: string) => [false, true].reduce((s, flows) => s + of('train', flows, v).reduce((n, r) => n + r.volatileOps, 0), 0)
const near = kept.filter((v) => best - train(v, 'returnPct') < 0.1).sort((a, b) => ops(a) - ops(b))
console.log(`\nChosen: ${near[0]} (within 0.10 points of the best: ${near.map((v) => `${v} ${ops(v)} ops`).join(', ')})`)

// The second run: hourly cells only, floor 90 % x3.
const second = (JSON.parse(readFileSync(process.argv[3]!, 'utf8')) as Row[]).filter((r) => r.mode === 'vault')
for (const flows of [false, true]) {
  console.log(`\n### 90 % x3, hourly, ${flows ? 'with money in and out' : 'plain'}: return % / maximum drawdown % / time out of volatile pools %\n`)
  console.log(`| Cell | Split | ${variants.join(' | ')} |\n|---|---|${variants.map(() => '---').join('|')}|`)
  for (const cell of new Set(second.map((r) => r.cell))) {
    const at = (v: string) => second.find((r) => r.cell === cell && r.flows === flows && r.variant === v)!
    console.log(`| ${cell} | ${at('none').split} | ${variants.map((v) => `${f(at(v).returnPct)} / ${f(at(v).maxDrawdownPct)} / ${at(v).outOfPoolsPct.toFixed(1)}`).join(' | ')} |`)
  }
}
const second2 = (split: Row['split'], v: string, k: 'returnPct' | 'maxDrawdownPct' | 'outOfPoolsPct' | 'exposurePct' | 'volatileOps') => mean(second.filter((r) => r.split === split && r.variant === v).map((r) => r[k]))
console.log('\n### 90 % x3, means over the hourly cells, plain and with flows\n')
console.log('| Variant | TRAIN return | TRAIN drawdown | TRAIN out % | TEST return | TEST drawdown | TEST out % | TEST part in volatile pools | TEST volatile ops |\n|---|---|---|---|---|---|---|---|---|')
for (const v of variants) console.log(`| ${v} | ${f(second2('train', v, 'returnPct'))} | ${f(second2('train', v, 'maxDrawdownPct'))} | ${f(second2('train', v, 'outOfPoolsPct'))} | ${f(second2('test', v, 'returnPct'))} | ${f(second2('test', v, 'maxDrawdownPct'))} | ${f(second2('test', v, 'outOfPoolsPct'))} | ${f(second2('test', v, 'exposurePct'))} | ${Math.round(second2('test', v, 'volatileOps'))} |`)
const cut2 = (v: string) => second2('train', 'none', 'maxDrawdownPct') - second2('train', v, 'maxDrawdownPct')
const both = rules.filter((v) => kept.includes(v) && cut2(v) >= cut2('hand') / 2).map((v) => ({ v, score: (train(v, 'returnPct') + second2('train', v, 'returnPct')) / 2 })).sort((a, b) => b.score - a.score)
console.log(`\n### The choice over the two runs, on TRAIN\n\n${both.map((x) => `- ${x.v}: ${f(x.score)}`).join('\n')}\n\nOut: ${rules.filter((v) => !both.some((x) => x.v === v)).join(', ') || 'none'}`)

// Made prices, not history: both tokens lose half, in 20 days or in 12 hours, and then come back, stay, or go on down.
const forced = JSON.parse(readFileSync(process.argv[4]!, 'utf8')) as Row[]
for (const flows of [false, true]) {
  console.log(`\n### Forced falls, 85 % x2, ${flows ? 'with money in and out' : 'plain'}: return % / maximum drawdown % / lowest share %\n`)
  console.log(`| Cell | ${variants.join(' | ')} |\n|---|${variants.map(() => '---').join('|')}|`)
  for (const cell of new Set(forced.map((r) => r.cell))) {
    const at = (v: string) => forced.find((r) => r.cell === cell && r.flows === flows && r.variant === v)!
    console.log(`| ${cell.replace('forced: ', '')} | ${variants.map((v) => `${f(at(v).returnPct)} / ${f(at(v).maxDrawdownPct)}${at(v).stop ? ` / ${f(at(v).stop!.minSharePct)}` : ''}`).join(' | ')} |`)
  }
}

// Under `decay` the high comes down with time, so what a fall costs depends on how old it is when the fall starts.
console.log('\n### How old the high was when the made fall started, days, plain\n')
console.log(`| Cell | ${rules.join(' | ')} |\n|---|${rules.map(() => '---').join('|')}|`)
for (const cell of new Set(forced.map((r) => r.cell))) console.log(`| ${cell.replace('forced: ', '')} | ${rules.map((v) => forced.find((r) => r.cell === cell && !r.flows && r.variant === v)!.stop!.highAgeDays!.toFixed(1)).join(' | ')} |`)

// What the stop itself read (`Row.stop`), so that "reached its floor" is measured. A run with no stop has none.
for (const [name, all] of [['85 % x2', rows], ['90 % x3, hourly', second], ['85 % x2, forced falls', forced]] as const) {
  const stops = all.filter((r) => r.stop && r.mode === 'vault')
  console.log(`\n### What the stop read, ${name}: every run, plain and with flows\n`)
  console.log('| Rule | Runs | Reads (not read) | Moves of the share, mean | Lowest share % | Nearest to the floor, % of the high | Deepest fall from the high % | Most over the limit at a read, % of the account | Reads with a sale on % | Longest sale, reads | Runs at zero | First time at zero | Longest part at zero % | High started again, mean |')
  console.log('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|')
  for (const v of rules) {
    const rs = stops.filter((r) => r.variant === v)
    if (!rs.length) continue
    const x = rs.map((r) => r.stop!)
    const zeros = rs.flatMap((r) => r.stop!.zeros.map((z) => ({ ...z, cell: r.cell, flows: r.flows })))
    const first = [...zeros].sort((a, b) => a.at.localeCompare(b.at))[0]
    console.log(`| ${v} | ${rs.length} | ${x.reduce((n, r) => n + r.reads, 0)} (${x.reduce((n, r) => n + r.unread, 0)}) | ${mean(x.map((r) => r.moves)).toFixed(0)} | ${f(Math.min(...x.map((r) => r.minSharePct)))} | ${f(Math.min(...x.map((r) => r.nearestPct)))} | ${f(Math.max(...x.map((r) => r.fallPct)))} | ${f(Math.max(...x.map((r) => r.overLimitPct)))} | ${f(mean(x.map((r) => r.sellingPct)))} | ${Math.max(...x.map((r) => r.longestSale))} | ${x.filter((r) => r.zeros.length).length} | ${first ? `${first.at}, ${first.cell}${first.flows ? ', flows' : ''}` : 'never'} | ${f(Math.max(...x.map((r) => r.atZeroPct)))} | ${mean(x.map((r) => r.restarts)).toFixed(1)} |`)
  }
  const at = stops.flatMap((r) => r.stop!.zeros.map((z) => ({ r, z })))
  console.log(`\nTimes the share went to zero, ${name}: ${at.length || 'none'}\n`)
  if (at.length) console.log(`| Rule | Cell | Flows | At zero | Nothing in the pools | Out of zero |\n|---|---|---|---|---|---|\n${at.map(({ r, z }) => `| ${r.variant} | ${r.cell} | ${r.flows ? 'yes' : 'no'} | ${z.at} | ${z.emptied ?? 'not in the run'} | ${z.back ?? 'not in the run'} |`).join('\n')}`)
}
