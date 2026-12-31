// The long run of the oracle, by hand: bun test does not take this file. One process, with a memory cap:
//   nice -n 19 systemd-run --user --scope -q -p MemoryMax=4G -p MemorySwapMax=0 bun apps/mamoru-operator/test/stop-oracle.run.ts <first seed> <how many> <how many to shorten> <rules to leave out, by commas, or -> <close: the histories at the edge of the slack>
import { closeOf, historyOf as anyOf, NONE, play, shortest, told, type Rule } from './stop-oracle.ts'

const [first = 1, many = 1000, show = 3] = process.argv.slice(2, 5).map(Number)
const ignore = (process.argv[5]?.split(',') ?? []) as Rule[]
const historyOf = process.argv[6] === 'close' ? closeOf : anyOf
const seen = { ...NONE }
const found = new Map<Rule | 'oracle', number[]>()
const t0 = Date.now()
for (let seed = first; seed < first + many; seed++) {
  const h = historyOf(seed)
  try {
    const f = await play(h, seen, ignore)
    if (f) found.set(f.rule, [...(found.get(f.rule) ?? []), seed])
  } catch (e) {
    found.set('oracle', [...(found.get('oracle') ?? []), seed])
    if (found.get('oracle')!.length <= show) console.log(`seed ${seed}: ${e instanceof Error ? e.stack : e}`)
  }
}
console.log(`${many} histories from ${first}, ${seen.counted} reads that counted, ${seen.zeros} with a true share of 0, ${seen.locked} of them out for good, ${seen.kept} where it kept a share after movements that hid each other, ${seen.bought} where it bought, ${seen.gained} where it bought for a gain within the slack; ${((Date.now() - t0) / 1000).toFixed(0)} s`)
console.log(`under the truth by at most ${(seen.under * 100).toFixed(3)}% of the high, over it by at most ${(seen.over * 100).toFixed(3)}%`)
for (const [rule, seeds] of found) {
  console.log(`\n${rule}: ${seeds.length} (${seeds.slice(0, 12).join(', ')})`)
  if (rule === 'oracle') continue
  for (const seed of seeds.slice(0, show)) {
    const h = historyOf(seed)
    const short = await shortest(h, (await play(h, undefined, ignore))!, ignore)
    console.log(`seed ${seed}: ${short.failure.said}\n${told(short.history)}`)
  }
}
process.exit(found.size ? 1 : 0)
