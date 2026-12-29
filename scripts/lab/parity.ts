// otto/mamoru#623: does the Lab behave as the live operator did? Three levels over the operator's replay log, which is only
// read (lib/levels.ts says what each one asks). Exit 1 when a level fails.
//   bun run lab:parity --chain <dataset.json> [--dir <operator state dir>] [--out <result.json>] [--blocks <file>]
// `--chain`: public reads that start 25 hours before the first review and go past the last one, one every 10 minutes:
//   bun packages/backtest/cli/backfill.ts --days 8 --step 3000 --out <dataset.json>
// Level c wants more: the fees of a position grow in steps, where this takes a straight line between two reads, and an
// operation lands some seconds after its review. `--blocks <file>` writes the blocks of both, for a second backfill:
//   … backfill.ts --days 8 --step 3000 --blocks <file> --out <other dataset.json>
// Under a memory cap: systemd-run --user --scope -q -p MemoryMax=12G -p MemorySwapMax=0 bun run lab:parity …
import { readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { decodeDataset } from '../../packages/backtest/src/index.ts'
import { sameInput, samePath, sameState, type LevelA, type LevelB, type LevelC, type Walk, walkedBlocks } from './lib/levels.ts'
import { KNOWN } from './lib/known.ts'
import { liveDataset, readLandings, readLogs, readRecord, recordedVaults, withTicks } from './lib/record.ts'

export type Parity = {
  record: { reviews: number; accounts: number; from: string; to: string; unread: number; noPolicy: number; otherChain: number; outside: number; misread: number; estimated: number }
  dataset: string
  /** Samples whose fees come from the counters of the ticks. */
  ticks: number
  a: LevelA
  b: LevelB
  c: LevelC
}

function load(dir: string, chainFile: string, ticksFile?: string) {
  const logs = readLogs(dir)
  const rec = readRecord(logs.texts, logs.policies)
  if (!rec.reviews.length) throw new Error('the log has no review of this chain')
  const reads = decodeDataset(JSON.parse(readFileSync(chainFile, 'utf8')))
  const { ds, read } = ticksFile ? withTicks(reads, readFileSync(ticksFile, 'utf8')) : { ds: reads, read: 0 }
  return { rec, landings: readLandings(dir, rec.reviews), ...liveDataset(rec.reviews, ds), read }
}

export function parity(dir: string, chainFile: string, ticksFile?: string): Parity {
  const { rec, landings, ds, index, outside, misread, estimated, read } = load(dir, chainFile, ticksFile)
  const first = rec.reviews[0]!
  const last = rec.reviews.at(-1)!
  const vaults = recordedVaults(rec.reviews, first.time, last.time)
  const { reviews, ...counts } = rec
  return {
    record: { ...counts, reviews: reviews.length, from: first.at, to: last.at, outside, misread, estimated },
    dataset: ds.id,
    ticks: read,
    a: sameInput(reviews),
    b: sameState(reviews, ds, index, vaults),
    c: samePath(reviews, ds, index, vaults, KNOWN, landings),
  }
}

export function report(p: Parity): string {
  const word = (ok: boolean) => (ok ? 'PASS' : 'FAIL')
  const { a, b, c } = p
  const sum = (f: (s: LevelC['spans'][number]) => number) => c.spans.reduce((n, s) => n + f(s), 0)
  const walked = (w: Walk) =>
    `${w.ops.live} live, ${w.ops.lab} Lab, ${w.ops.sameReview} same; end ${w.diffBps >= 0 ? '+' : ''}${w.diffBps} bps${w.parts ? `; parts at review ${w.parts.review}, live ${w.parts.live}, Lab ${w.parts.lab}, by ${w.parts.by.join(', ')}` : ''}`
  const lines = [
    `${p.record.reviews} reviews of ${p.record.accounts} accounts, ${p.record.from} to ${p.record.to}; not checked: ${p.record.unread} unreadable, ${p.record.noPolicy} without policy, ${p.record.otherChain} of another chain, ${p.record.outside} outside the dataset (levels b and c); ${p.record.misread} public reads left out, as they contradict the record`,
    `fees: ${p.ticks} samples have the counters of the ticks, so what a range earned is exact; ${p.record.estimated} reviewed blocks nobody read, so their counters are estimated`,
    '',
    `${word(a.ok)}  a  same input, same decision: ${a.replay.same} of ${a.replay.replayed}; the Lab's own policy: ${Object.entries(a.base).map(([id, ok]) => `${id} ${ok ? 'same' : 'DIFFERS'}`).join(', ') || 'none recorded'}`,
    `${word(b.ok)}  b  same state, same input: ${Object.keys(b.unlisted).length} fields differ unlisted; the Lab's input decides otherwise in ${b.all.decisions} of ${b.reviews} reviews (${b.all.amounts} more in the amount only)`,
    ...Object.entries(b.unlisted).map(([path, n]) => `        UNLISTED ${path}: ${n}`),
    ...b.fields.map((f) => `        ${f.path}: differs in ${f.reviews}, decisions ${f.decisions}, amounts ${f.amounts}. ${f.why}${f.cost ? `; cost: ${f.cost}` : ''}${f.fault ? ` [operator fault ${f.fault}]` : ''}`),
    `${word(c.ok)}  c  same start, same path: ${c.spans.filter((s) => s.ok).length} of ${c.spans.length} spans (${c.faults} not, by a known fault); operations ${sum((s) => s.ops.live)} live, ${sum((s) => s.ops.lab)} Lab, ${sum((s) => s.ops.sameReview)} at the same review`,
    ...c.spans.map((s) => [`        ${word(s.ok)} #${s.account} ${s.policyId} ${s.from.slice(5, 16)} to ${s.to.slice(5, 16)}, ${s.reviews} reviews: ${walked(s)}; ${s.deposits} deposits, ${s.notLanded} not landed; ends: ${s.end}${s.fault ? ` [operator fault ${s.fault}]` : ''}`, ...(s.delayed ? [`             harvests unread as long as they were: ${walked(s.delayed)}`] : []), ...(s.landed ? [`             and ${s.landed.known} operations landed where they did: ${walked(s.landed)}`] : [])].join('\n')),
    ...c.notRun.map((n) => `        not run #${n.account}, ${n.reviews} reviews: ${n.why}`),
  ]
  return lines.join('\n')
}

if (import.meta.main) {
  const arg = (name: string) => {
    const i = process.argv.indexOf(`--${name}`)
    return i < 0 ? undefined : process.argv[i + 1]
  }
  const chain = arg('chain')
  if (!chain) {
    console.error('usage: lab:parity --chain <dataset.json> [--ticks <ticks.jsonl>] [--dir <operator state dir>] [--out <result.json>] [--blocks <file>]')
    process.exit(2)
  }
  const dir = arg('dir') ?? join(homedir(), '.local/state/mamoru-operator')
  const blocks = arg('blocks')
  if (blocks) {
    const { rec, landings, index } = load(dir, chain)
    writeFileSync(blocks, `${walkedBlocks(rec.reviews, index, landings).join('\n')}\n`)
    process.exit(0)
  }
  const p = parity(dir, chain, arg('ticks'))
  const out = arg('out')
  if (out) writeFileSync(out, `${JSON.stringify(p, null, 1)}\n`)
  console.log(report(p))
  process.exit(p.a.ok && p.b.ok && p.c.ok ? 0 : 1)
}
