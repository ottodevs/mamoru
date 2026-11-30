// merge-pr.sh: refuses a pull request that changes operator auth, policy ids, finality or a public route unless its
// body carries an all-green e2e smoke table, with the policy move when it touches policy ids (lib/e2e-rule.ts, #477). MAMORU_E2E_WAIVED="<pr>: <why>" merges that pull request
// anyway; the reason is posted on it first, and a failed post refuses.
// Usage: bun scripts/release/e2e-rule.ts <pr-number> <diff-file>
import { readFileSync } from 'node:fs'
import { covers, e2eReasons, e2eTable, requiredSet, waiverFor } from './lib/e2e-rule.ts'

const [pr, diffFile] = process.argv.slice(2)
if (!pr || !diffFile) throw new Error('usage: e2e-rule.ts <pr-number> <diff-file>')
const diff = readFileSync(diffFile, 'utf8')
const reasons = e2eReasons(diff)
if (reasons.length === 0) process.exit(0)
const need = requiredSet(diff)
const run = need === 'smoke+policy' ? 'bun run e2e:smoke --policy' : 'bun run e2e:smoke'
const view = Bun.spawnSync(['gh', 'pr', 'view', pr, '-R', 'ottodevs/mamoru', '--json', 'body', '-q', '.body'])
if (view.exitCode !== 0) {
  console.error(`refusing: cannot read the body of PR #${pr} (gh exit ${view.exitCode})`)
  process.exit(1)
}
const table = e2eTable(view.stdout.toString())
if (covers(table, need)) {
  console.log(`e2e rule: PR #${pr} carries the e2e table (${table!.set} ${table!.passed}/${table!.total} passed; needs ${need})`)
  process.exit(0)
}
const waived = waiverFor(pr, process.env.MAMORU_E2E_WAIVED)
if (waived) {
  const shown = table ? `the e2e table shows ${table.set} ${table.passed}/${table.total} passed (needs ${need})` : `no e2e table (needs ${need})`
  const body = `Merging with ${shown} (e2e rule, otto/mamoru#366), waived: ${waived}`
  const post = Bun.spawnSync(['gh', 'pr', 'comment', pr, '-R', 'ottodevs/mamoru', '--body', body])
  if (post.exitCode !== 0) {
    console.error(`refusing: the waiver could not be posted on PR #${pr} (gh exit ${post.exitCode}); nothing merges without its record`)
    process.exit(1)
  }
  console.log(`e2e rule: waived for PR #${pr}: ${waived}`)
  process.exit(0)
}
console.error(table
  ? `refusing: PR #${pr} changes what the e2e cover and needs ${need} all green; its table shows ${table.set} ${table.passed}/${table.total} passed:`
  : `refusing: PR #${pr} changes what the e2e cover and its body has no e2e table (needs ${need}):`)
for (const r of reasons) console.error(`  ${r}`)
console.error(`run \`cd apps/mamoru-operator && ${run}\` on the branch and paste the table (down to "${need} N/M passed") in the PR;`)
console.error(`a script that already fails on main: MAMORU_E2E_WAIVED="${pr}: <which, and why>" (posted on the PR)`)
process.exit(1)
