// Merge the open pull requests that need no coordinator (lib/automerge.ts, otto/mamoru#506).
// Usage: bun scripts/release/automerge.ts            dry run: prints each open pull request and why it waits
//        bun scripts/release/automerge.ts --apply    claims the lease as timer-automerge-<run> only when it is free, merges
//                                                     the eligible ones with merge-pr.sh one by one, then releases it
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { blockers, diffPaths, type Pr } from './lib/automerge.ts'

const repo = 'ottodevs/mamoru'
const owner = 'ottodevs'
// One identity per run: two runs that both see the lease free cannot both claim it (a claim by the same holder is a
// renewal), so the second fails instead of later releasing the lease of the first one mid-merge.
const as = `timer-automerge-${process.pid}-${Date.now().toString(36)}`
const root = join(import.meta.dir, '../..')
const apply = process.argv.includes('--apply')
const recheckAt = process.argv.indexOf('--recheck')

function gh(args: string[]): string {
  const r = Bun.spawnSync(['gh', ...args], { stdout: 'pipe', stderr: 'pipe' })
  if (r.exitCode !== 0) throw new Error(`gh ${args.slice(0, 3).join(' ')} failed (exit ${r.exitCode}): ${r.stderr.toString().trim()}`)
  return r.stdout.toString()
}

type Raw = {
  number: number
  state: string
  title: string
  isDraft: boolean
  baseRefName: string
  headRefOid: string
  body: string
  labels: { name: string }[]
}
const fields = 'number,state,title,isDraft,baseRefName,headRefOid,body,labels'
const raw = JSON.parse(gh(['pr', 'list', '-R', repo, '--state', 'open', '--base', 'main', '--limit', '100', '--json', fields])) as Raw[]

// Comments with their author come from the REST API: `gh pr list` does not give the login of each one reliably.
function comments(n: number) {
  const list = JSON.parse(gh(['api', '--paginate', '--slurp', `repos/${repo}/issues/${n}/comments?per_page=100`])) as { user: { login: string }; body: string }[][]
  return list.flat().map((c) => ({ author: c.user.login, body: c.body }))
}
// Every changed path from the REST API, a rename as both its old and its new name (the files field gives only the new).
// The endpoint stops at 3,000 files: a list that long is treated as incomplete and blocks. The final word is the
// rebased diff itself (--recheck below).
const FILES_API_CAP = 3000
function files(r: Raw): string[] {
  const pages = JSON.parse(gh(['api', '--paginate', '--slurp', `repos/${repo}/pulls/${r.number}/files?per_page=100`])) as { filename: string; previous_filename?: string }[][]
  const list = pages.flat()
  if (list.length >= FILES_API_CAP) return [`(${list.length} files: the API list may be cut, merge by hand)`]
  return list.flatMap((f) => (f.previous_filename ? [f.previous_filename, f.filename] : [f.filename]))
}

const full = (r: Raw): Pr => ({ ...r, labels: r.labels.map((l) => l.name), files: files(r), comments: comments(r.number) })
// --recheck <pr> <reviewed sha> <sha about to land> <diff file>: merge-pr.sh calls it right before pushing main. The
// files are the ones in the rebased diff that is about to land (no API cap), the branch must still point at what
// merge-pr.sh rebased and pushed, the pull request must be open, and the APTO must be on the reviewed sha.
if (recheckAt >= 0) {
  const [n, reviewed, landing, diffFile] = process.argv.slice(recheckAt + 1, recheckAt + 5)
  const sha = /^[0-9a-f]{40}$/
  if (!n || !/^\d+$/.test(n) || !reviewed || !sha.test(reviewed) || !landing || !sha.test(landing) || !diffFile)
    throw new Error('usage: automerge.ts --recheck <pr> <reviewed-sha> <landing-sha> <diff-file>')
  const pr = JSON.parse(gh(['pr', 'view', n, '-R', repo, '--json', fields])) as Raw
  const now: Pr = { ...pr, labels: pr.labels.map((l) => l.name), files: diffPaths(readFileSync(diffFile, 'utf8')), comments: comments(pr.number) }
  const why = blockers({ ...now, headRefOid: reviewed }, owner)
  if (now.headRefOid !== landing) why.push(`branch head is ${now.headRefOid.slice(0, 7)}, not ${landing.slice(0, 7)} that would land`)
  for (const w of why) console.error(`#${n}: ${w}`)
  process.exit(why.length === 0 ? 0 : 1)
}
const prs: Pr[] = raw.sort((a, b) => a.number - b.number).map(full)
// Read one pull request again right before its merge: a hold label, a push or a NO-GO since the listing counts.
const fresh = (n: number): Pr => full(JSON.parse(gh(['pr', 'view', String(n), '-R', repo, '--json', fields])) as Raw)
const eligible = prs.filter((p) => blockers(p, owner).length === 0)

for (const p of prs) {
  const why = blockers(p, owner)
  console.log(`#${p.number} ${why.length === 0 ? 'ELIGIBLE' : 'waits'}  ${p.title.slice(0, 90)}`)
  for (const w of why) console.log(`    ${w}`)
}
console.log(`\n${eligible.length} of ${prs.length} open pull requests can merge without a coordinator${apply ? '' : ' (dry run)'}`)
if (!apply || eligible.length === 0) process.exit(0)

const run = (cmd: string[], env: Record<string, string> = {}) =>
  Bun.spawnSync(cmd, { cwd: root, stdout: 'inherit', stderr: 'inherit', env: { ...process.env, ...env } }).exitCode
const status = Bun.spawnSync(['bun', 'scripts/release/coord.ts', 'status'], { cwd: root, stdout: 'pipe' }).stdout.toString().trim()
// `free`, or `free (last holder ..., lapsed ...)` for a lease that expired: both can be claimed.
if (!/^free\b/.test(status)) {
  console.log(`lease not free (${status}); nothing merged. A coordinator holding it can run this with --apply as itself.`)
  process.exit(0)
}
const note = `automerge: ${eligible.map((p) => `#${p.number}`).join(' ')}`
if (run(['bun', 'scripts/release/coord.ts', 'claim', '--as', as, '--note', note]) !== 0) process.exit(1)
let failed = 0
try {
  for (const p of eligible) {
    console.log(`\n== merging #${p.number}`)
    const now = fresh(p.number)
    const why = blockers(now, owner)
    if (why.length > 0) {
      console.log(`#${p.number} no longer eligible: ${why.join('; ')}`)
      continue
    }
    // merge-pr.sh refuses when the branch moved after this check (MAMORU_EXPECT_HEAD).
    if (// --keep-branch: should the author push after the last check, main gets the reviewed commit and the newer one stays
    // on its branch, open, instead of going with a deleted branch.
    run(['scripts/merge-pr.sh', String(p.number), '--keep-branch'], { MAMORU_COORD_AS: as, MAMORU_EXPECT_HEAD: now.headRefOid, MAMORU_PREPUSH_CHECK: '1' }) !== 0) {
      failed++
      continue
    }
    gh(['pr', 'comment', String(p.number), '-R', repo, '--body', 'Merged by `scripts/release/automerge.ts`: APTO on its head, deploy notes "None", no file that needs a coordinator (otto/mamoru#506).'])
  }
} finally {
  run(['bun', 'scripts/release/coord.ts', 'release', '--as', as])
}
process.exit(failed === 0 ? 0 : 1)
