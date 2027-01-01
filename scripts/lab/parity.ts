// otto/mamoru#623: does the Lab behave as the live operator did? Three levels over the operator's replay log, which is only
// read (lib/levels.ts says what each one asks), and whether the log was read whole. Exit 1 when any of the four fails.
//   bun run lab:parity --chain <dataset.json> [--ticks <ticks.jsonl>] [--dir <operator state dir>] [--out <result.json>] [--blocks <file>]
// `--chain`: public reads that start 25 hours before the first review and go past the last one, one every 10 minutes:
//   bun packages/backtest/cli/backfill.ts --days 8 --step 3000 --out <dataset.json>
// Level c wants more: the fees of a position grow in steps, where this takes a straight line between two reads, and an
// operation lands some seconds after its review. `--blocks <file>` writes the blocks of both, for a second backfill:
//   … backfill.ts --days 8 --step 3000 --blocks <file> --out <other dataset.json>
// Both files are new ones, private, and outside any checkout (lib/out.ts).
// Under a memory cap: systemd-run --user --scope -q -p MemoryMax=12G -p MemorySwapMax=0 bun run lab:parity …
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { decodeDataset } from '../../packages/backtest/src/index.ts'
import { END_WITHIN_BPS, sameInput, samePath, sameState, walkedBlocks, type Coverage, type LevelA, type LevelB, type LevelC, type Walk } from './lib/levels.ts'
import { KNOWN } from './lib/known.ts'
import { checkNew, writeNew } from './lib/out.ts'
import { liveDataset, readLandings, readLogs, readRecord, recordedVaults, withTicks, type Recorded } from './lib/record.ts'

/** Fields of the Lab's input whose value the dataset takes from the record at the reviewed blocks (`liveDataset`,
 * `recordedVaults`, `worldOf`): that they agree in level b says nothing of how the Lab would read them. */
export const FROM_RECORD = ['price, tick and active liquidity of the pools', 'mean tick', 'base fee', 'share price and limits of the vaults', 'cap', "the account's balances, positions, vault shares and books"]

export type Parity = {
  /** `ok`: every line of the log was read and had its policy, and no review came twice. */
  record: Omit<Recorded, 'reviews'> & { ok: boolean; reviews: number; from: string; to: string; outside: number; misread: number; estimated: number; landings: boolean }
  dataset: string
  /** Samples whose fees come from the counters of the ticks. */
  ticks: number
  fromRecord: readonly string[]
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
    record: { ok: rec.unread.length + rec.noPolicy + rec.twice === 0, ...counts, reviews: reviews.length, from: first.at, to: last.at, outside, misread, estimated, landings: landings !== null },
    dataset: ds.id,
    ticks: read,
    fromRecord: FROM_RECORD,
    a: sameInput(reviews),
    b: sameState(reviews, ds, index, vaults),
    c: samePath(reviews, ds, index, vaults, KNOWN, landings),
  }
}

export const passed = (p: Parity): boolean => p.record.ok && p.a.ok && p.b.ok && p.c.ok

export function report(p: Parity): string {
  const word = (ok: boolean) => (ok ? 'PASS' : 'FAIL')
  const { record: r, a, b, c } = p
  const sum = (f: (s: LevelC['spans'][number]) => number) => c.spans.reduce((n, s) => n + f(s), 0)
  const signed = (n: number) => `${n >= 0 ? '+' : ''}${n}`
  const offs = (off: Record<string, string>) => Object.entries(off).map(([k, v]) => `${k} ${v}`).join(', ')
  const at = (time: number) => new Date(time * 1000).toISOString().slice(5, 16)
  const walked = (w: Walk) =>
    [
      `operations ${w.ops.live} live, ${w.ops.lab} Lab, ${w.ops.same} the same${w.ops.sameReview > w.ops.same ? ` and ${w.ops.sameReview - w.ops.same} at the same review but not the same` : ''}`,
      ...(w.notLanded.live ? [`${w.notLanded.same} of ${w.notLanded.live} not landed proposed the same`] : []),
      `end ${signed(w.diffBps)} bps (gained ${signed(w.gainBps.live)} live, ${signed(w.gainBps.lab)} Lab)`,
      ...(w.parts ? [`parts at review ${w.parts.review}, live ${w.parts.live}, Lab ${w.parts.lab}${w.parts.by.length ? `, by ${w.parts.by.join(', ')}` : ''}`] : []),
    ].join('; ')
  const covered = (level: string, x: Coverage) => {
    const left: Record<string, number> = {}
    for (const n of x.accounts) for (const [why, k] of Object.entries(n.left)) left[why] = (left[why] ?? 0) + k
    const of = x.accounts.reduce((n, y) => [n[0]! + y.read, n[1]! + y.compared], [0, 0])
    return `        level ${level}: ${of[0]} reviews read, ${of[1]} compared${Object.entries(left).map(([why, n]) => `, ${n} left out: ${why}`).join('')}`
  }
  const tickets = [...new Set(c.spans.filter((s) => !s.ok && s.ticket).map((s) => s.ticket!))]
  const lines = [
    `${r.reviews} reviews of ${r.accounts} accounts, ${r.from} to ${r.to}; ${r.misread} public reads left out, as they contradict the record`,
    `fees: ${p.ticks} samples have the counters of the ticks; of the reviewed blocks nobody read ${r.estimated}, and there they are estimated`,
    `taken from the record at the reviewed blocks, so not checked by level b: ${p.fromRecord.join('; ')}`,
    '',
    `${word(r.ok)}  the record, whole: ${r.unread.length} lines cannot be read${r.unread.length ? ` (written ${r.unread.join(', ')})` : ''}, ${r.noPolicy} without their policy, ${r.twice} twice; ${r.otherChain} of another chain`,
    ...([['a', a.coverage], ['b', b.coverage], ['c', c.coverage]] as const).map(([l, x]) => covered(l, x)),
    `${word(a.ok)}  a  same input, same decision: ${a.replay.same} of ${a.replay.replayed} in kind, reason and pool, ${a.whole} in the whole proposal (tokens, amounts, ticks, by its hash; the record has no more of it); the Lab's own policy: ${Object.entries(a.base).map(([id, ok]) => `${id} ${ok ? 'same' : 'DIFFERS'}`).join(', ') || 'none recorded'}`,
    `${word(b.ok)}  b  same state, same input: ${Object.keys(b.unlisted).length} fields differ unlisted; in ${b.reviews} reviews the Lab's input decides otherwise in ${b.all.decisions} (${b.all.amounts} more in the amount only), with only the fields that cost nothing in ${b.free.decisions} (${b.free.amounts}), and apart from the ones that cost in ${b.rest.decisions} (${b.rest.amounts})`,
    ...Object.entries(b.unlisted).map(([path, n]) => `        UNLISTED ${path}: ${n}`),
    ...b.fields.map((f) => `        ${f.ok ? '' : 'FAIL '}${f.paths.join(', ')}: differs in ${f.reviews}, decisions ${f.decisions}, amounts ${f.amounts}${f.atMost ? ` (at most ${f.atMost.decisions} and ${f.atMost.amounts})` : ''}. ${f.why}${f.cost ? `; cost: ${f.cost}` : ''}${f.ticket ? ` [${f.ticket}]` : ''}`),
    `${word(c.ok)}  c  same start, same path, end within ${END_WITHIN_BPS} bps: ${c.spans.filter((s) => s.ok).length} of ${c.spans.length} spans; operations ${sum((s) => s.ops.live)} live, ${sum((s) => s.ops.lab)} Lab, ${sum((s) => s.ops.sameReview)} at the same review, ${sum((s) => s.ops.same)} the same`,
    ...c.spans.map((s) =>
      [
        `        ${word(s.ok)} #${s.account} ${s.policyId} ${s.from.slice(5, 16)} to ${s.to.slice(5, 16)}, ${s.reviews} reviews: ${walked(s)}; ${s.deposits} deposits; ends: ${s.end}${s.ticket ? ` [${s.ticket}]` : ''}`,
        ...[...s.ops.other, ...s.notLanded.other].map((o) => `             not the same ${o.kind}|${o.pool} ${at(o.time)}: ${offs(o.off)}`),
        ...(s.delayed ? [`             harvests unread as long as they were: ${walked(s.delayed)}`] : []),
        ...(s.landed ? [`             and ${s.landed.known} operations landed where they did: ${walked(s.landed)}`] : []),
      ].join('\n'),
    ),
    ...(tickets.length ? [`        a span with a ticket stays failed until that is fixed and the record has reviews from after it: ${tickets.join(', ')}`] : []),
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
  const [out, blocks] = [arg('out'), arg('blocks')]
  for (const f of [out, blocks]) if (f) checkNew(f, dir)
  if (blocks) {
    const { rec, landings, index } = load(dir, chain)
    writeNew(blocks, `${walkedBlocks(rec.reviews, index, landings).join('\n')}\n`, dir)
    process.exit(0)
  }
  const p = parity(dir, chain, arg('ticks'))
  if (out) writeNew(out, `${JSON.stringify(p, null, 1)}\n`, dir)
  console.log(report(p))
  process.exit(passed(p) ? 0 : 1)
}
