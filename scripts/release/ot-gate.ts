// Is this work cleared by Ot? (mamorusan-bridge#12, lib/ot-gate.ts)
// Usage: bun run ot-gate <pr>            the pull request's own label and every Forgejo ticket its title or body names
//        bun run ot-gate --ticket <n>    one ticket, before starting work on it
// Exit 0 when nothing waits for Ot, 1 with the reasons otherwise. merge-pr.sh and the merge queue run it.
import { prBlockers, refName, ticketRefs, type Ref } from './lib/ot-gate.ts'
import { readTicket } from './lib/ot-gate-forgejo.ts'

const args = process.argv.slice(2)
let labels: string[] = []
let refs: Ref[]
if (args[0] === '--ticket') {
  if (!/^\d+$/.test(args[1] ?? '')) throw new Error('usage: ot-gate --ticket <n>')
  refs = [{ repo: 'otto/mamoru', number: Number(args[1]) }]
} else {
  if (!/^\d+$/.test(args[0] ?? '')) throw new Error('usage: ot-gate <pr> | --ticket <n>')
  const r = Bun.spawnSync(['gh', 'pr', 'view', args[0]!, '-R', 'ottodevs/mamoru', '--json', 'title,body,labels'], { stdout: 'pipe', stderr: 'pipe', timeout: 30_000 })
  if (r.exitCode !== 0) throw new Error(`gh pr view ${args[0]} failed: ${r.stderr.toString().trim()}`)
  const pr = JSON.parse(r.stdout.toString()) as { title: string; body: string; labels: { name: string }[] }
  labels = pr.labels.map((l) => l.name)
  refs = ticketRefs(`${pr.title}\n${pr.body ?? ''}`)
}
const why = prBlockers(labels, await Promise.all(refs.map((t) => readTicket(t))))
for (const w of why) console.error(w)
if (why.length === 0) console.log(`cleared: ${refs.map(refName).join(' ')}`)
process.exit(why.length === 0 ? 0 : 1)
