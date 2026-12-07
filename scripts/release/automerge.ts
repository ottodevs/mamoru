// The merge queue (lib/queue.ts, otto/mamoru#514) and the merges that need no coordinator (lib/automerge.ts, #506).
// Usage: bun run queue                          the queue in merge order, and why each pull request waits
//        bun run queue --apply                  claims the lease as timer-automerge-<run> only when it is free, merges the
//                                               T1 pull requests from the front of the queue with merge-pr.sh, releases it
//        bun run queue close --reason "…"       nothing merges on its own
//        bun run queue open                     opens it again
// Reorder with labels on GitHub: hotfix > p0 > p1 > p2 (none) > p3. Labels order; they never let anything through.
import { join } from 'node:path'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { blockers, diffPaths, latestVerdict, type Pr } from './lib/automerge.ts'
import { capLeft, closedFromApi, DAILY_CAP, order, priorityOf, takeable, TREE_CLOSED_VAR } from './lib/queue.ts'
import { tierOfAll } from './lib/risk-tier.ts'
import { prBlockers, ticketRefs } from './lib/ot-gate.ts'
import { readTicket } from './lib/ot-gate-forgejo.ts'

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

/** Best effort: true when the comment was written on #83. */
const note83 = (text: string) =>
  Bun.spawnSync(['tk', 'comment', 'forgejo:otto/mamoru#83', `${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC [queue] ${text}`], { stdout: 'pipe', stderr: 'pipe', timeout: 30_000 }).exitCode === 0
/** A note once per key (the last one sent), so a tick every ten minutes does not repeat it (#524). */
function noteOnce(key: string, text: string) {
  const dir = process.env.MAMORU_TRAIN_STATE ?? join(homedir(), '.local/state/mamoru-app')
  const file = join(dir, 'queue-last-note')
  if ((existsSync(file) ? readFileSync(file, 'utf8') : '') === key || !note83(text)) return
  mkdirSync(dir, { recursive: true })
  writeFileSync(file, key)
}

const sub = process.argv[2]
if (sub === 'close' || sub === 'open') {
  const i = process.argv.indexOf('--reason')
  const reason = i >= 0 ? (process.argv[i + 1] ?? '').trim() : ''
  if (sub === 'close' && reason.length < 10) throw new Error('usage: queue close --reason "<why, in words>"')
  if (sub === 'close') gh(['variable', 'set', TREE_CLOSED_VAR, '-R', repo, '--body', reason])
  else gh(['variable', 'delete', TREE_CLOSED_VAR, '-R', repo])
  const note = sub === 'close' ? `queue closed: ${reason}` : 'queue open'
  note83(note)
  console.log(note)
  process.exit(0)
}
// lib/queue.ts closedFromApi: only a 404 on the variable, after the variables endpoint answered, reads as open.
function readClosed() {
  const call = (path: string) => {
    const r = Bun.spawnSync(['gh', 'api', path], { stdout: 'pipe', stderr: 'pipe' })
    return { ok: r.exitCode === 0, stdout: r.stdout.toString(), stderr: r.stderr.toString() }
  }
  return closedFromApi(call(`repos/${repo}/actions/variables?per_page=1`), call(`repos/${repo}/actions/variables/${TREE_CLOSED_VAR}`))
}
const closed = readClosed()

const raw = JSON.parse(gh(['pr', 'list', '-R', repo, '--state', 'open', '--base', 'main', '--limit', '100', '--json', fields])) as Raw[]

// Comments with their author come from the REST API: `gh pr list` does not give the login of each one reliably.
function comments(n: number) {
  const list = JSON.parse(gh(['api', '--paginate', '--slurp', `repos/${repo}/issues/${n}/comments?per_page=100`])) as { user: { login: string }; body: string; created_at: string }[][]
  return list.flat().map((c) => ({ author: c.user.login, body: c.body, at: c.created_at }))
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

// Ot's OK (lib/ot-gate.ts): read from Forgejo for the tickets the body names; an unreadable ticket blocks.
const otGate = async (r: Raw) => prBlockers(r.labels.map((l) => l.name), await Promise.all(ticketRefs(`${r.title}\n${r.body ?? ''}`).map((t) => readTicket(t))))
const full = async (r: Raw): Promise<Pr> => ({ ...r, labels: r.labels.map((l) => l.name), files: files(r), comments: comments(r.number), otGate: await otGate(r) })
// --recheck <pr> <reviewed sha> <sha about to land> <diff file>: merge-pr.sh calls it right before pushing main. The
// files are the ones in the rebased diff that is about to land (no API cap), the branch must still point at what
// merge-pr.sh rebased and pushed, the pull request must be open, and the APTO must be on the reviewed sha.
if (recheckAt >= 0) {
  const [n, reviewed, landing, diffFile] = process.argv.slice(recheckAt + 1, recheckAt + 5)
  const sha = /^[0-9a-f]{40}$/
  if (!n || !/^\d+$/.test(n) || !reviewed || !sha.test(reviewed) || !landing || !sha.test(landing) || !diffFile)
    throw new Error('usage: automerge.ts --recheck <pr> <reviewed-sha> <landing-sha> <diff-file>')
  const pr = JSON.parse(gh(['pr', 'view', n, '-R', repo, '--json', fields])) as Raw
  const now: Pr = { ...pr, labels: pr.labels.map((l) => l.name), files: diffPaths(readFileSync(diffFile, 'utf8')), comments: comments(pr.number), otGate: await otGate(pr) }
  const why = blockers({ ...now, headRefOid: reviewed }, owner, readClosed())
  if (now.headRefOid !== landing) why.push(`branch head is ${now.headRefOid.slice(0, 7)}, not ${landing.slice(0, 7)} that would land`)
  for (const w of why) console.error(`#${n}: ${w}`)
  process.exit(why.length === 0 ? 0 : 1)
}
const prs: Pr[] = await Promise.all(raw.map(full))
// Read one pull request again right before its merge: a hold label, a push or a NO-GO since the listing counts.
const fresh = (n: number): Promise<Pr> => full(JSON.parse(gh(['pr', 'view', String(n), '-R', repo, '--json', fields])) as Raw)
// In the queue: an APTO on the current head. The rest is listed after it, still waiting for a review.
const apto = (p: Pr) => {
  const v = latestVerdict(p.comments, owner)
  return v && v.verdict === 'APTO' && v.sha === p.headRefOid ? v : undefined
}
const queue = order(prs.filter((p) => apto(p)).map((p) => ({ ...p, aptoAt: apto(p)!.at })))
const unreviewed = prs.filter((p) => !apto(p)).sort((a, b) => a.number - b.number)
const eligible = takeable(queue, (p) => blockers(p, owner, closed).length === 0)

if (closed) console.log(`QUEUE CLOSED: ${closed.reason}\n`)
const nextForCoordinator = queue.find((p) => blockers(p, owner, closed).length > 0)
queue.forEach((p, i) => {
  const why = blockers(p, owner, closed)
  console.log(`${String(i + 1).padStart(2)}. #${p.number} ${priorityOf(p.labels)} T${tierOfAll(p.files)} ${why.length === 0 ? 'AUTO' : 'coordinator'}  ${p.title.slice(0, 80)}`)
  for (const w of why) console.log(`      ${w}`)
})
if (nextForCoordinator) console.log(`\nnext for a coordinator: #${nextForCoordinator.number}`)
console.log(`\nwaiting for an APTO on their head: ${unreviewed.map((p) => `#${p.number}`).join(' ') || 'none'}`)
console.log(`${eligible.length} of ${queue.length} queued pull requests can merge without a coordinator${apply ? '' : ' (dry run)'}`)
if (!apply || eligible.length === 0) process.exit(0)

// The daily cap counts the automatic merges on GitHub (label `automerged`, put on before each merge), so every machine
// and session shares it.
const AUTOMERGED = 'automerged'
const since = new Date(Date.now() - 24 * 3_600_000).toISOString().slice(0, 19)
const done = (JSON.parse(gh(['pr', 'list', '-R', repo, '--state', 'merged', '--label', AUTOMERGED, '--search', `merged:>=${since}Z`, '--limit', '100', '--json', 'mergedAt'])) as { mergedAt: string }[]).map((p) => p.mergedAt)
const left = capLeft(done, new Date())
if (left === 0) {
  console.log(`daily cap reached (${DAILY_CAP} automatic merges in 24 h); nothing merged.`)
  process.exit(0)
}
const run = (cmd: string[], env: Record<string, string> = {}) =>
  Bun.spawnSync(cmd, { cwd: root, stdout: 'inherit', stderr: 'inherit', env: { ...process.env, ...env } }).exitCode
const status = Bun.spawnSync(['bun', 'scripts/release/coord.ts', 'status'], { cwd: root, stdout: 'pipe' }).stdout.toString().trim()
// `free`, or `free (last holder ..., lapsed ...)` for a lease that expired: both can be claimed.
if (!/^free\b/.test(status)) {
  console.log(`lease not free (${status}); nothing merged. A coordinator holding it can run this with --apply as itself.`)
  // Once per holder and batch, so a lease held by an idle session is visible instead of a silent stall (#524).
  noteOnce(`held ${status.split(' since')[0]} ${eligible.map((p) => p.number).join(',')}`, `${eligible.length} pull request(s) could merge on their own (${eligible.map((p) => `#${p.number}`).join(' ')}) but the lease is ${status}`)
  process.exit(0)
}
// merge-pr.sh runs main as it is and refuses any checkout that is not a clean `main` at origin/main. The tick's own
// clone is pinned (detached) on purpose, so the merge runs in a second clone kept on main (MAMORU_MERGE_CHECKOUT,
// ops/systemd/README.md); without it, the checkout this runs from (a session on main).
const mergeRoot = process.env.MAMORU_MERGE_CHECKOUT ?? root
const batch = eligible.slice(0, left)
const note = `automerge: ${batch.map((p) => `#${p.number}`).join(' ')}`
if (run(['bun', 'scripts/release/coord.ts', 'claim', '--as', as, '--note', note, '--quiet']) !== 0) process.exit(1)
let failed = 0
const merged: number[] = []
try {
  for (const p of batch) {
    console.log(`\n== merging #${p.number}`)
    const now = await fresh(p.number)
    const why = blockers(now, owner, readClosed())
    if (why.length > 0) {
      console.log(`#${p.number} no longer eligible: ${why.join('; ')}`)
      continue
    }
    // Counted before the merge, so a merge whose label step would fail is never left uncounted: on a failed merge the
    // label comes off again, and if that fails too it over-counts, which is the safe side.
    gh(['label', 'create', AUTOMERGED, '-R', repo, '--force', '--color', 'BFD4F2', '--description', 'Merged by the merge queue without a coordinator'])
    gh(['pr', 'edit', String(p.number), '-R', repo, '--add-label', AUTOMERGED])
    // merge-pr.sh refuses when the branch moved after this check (MAMORU_EXPECT_HEAD).
    if (// --keep-branch: should the author push after the last check, main gets the reviewed commit and the newer one stays
    // on its branch, open, instead of going with a deleted branch.
    Bun.spawnSync([join(mergeRoot, 'scripts/merge-pr.sh'), String(p.number), '--keep-branch'], { cwd: mergeRoot, stdout: 'inherit', stderr: 'inherit', env: { ...process.env, MAMORU_COORD_AS: as, MAMORU_EXPECT_HEAD: now.headRefOid, MAMORU_PREPUSH_CHECK: '1' } }).exitCode !== 0) {
      failed++
      // Off again only if the pull request is still open: a merge that happened while the script saw a failure stays
      // counted, and a failed read leaves the label on (over-counts).
      const st = Bun.spawnSync(['gh', 'pr', 'view', String(p.number), '-R', repo, '--json', 'state', '-q', '.state'], { stdout: 'pipe' })
      if (st.exitCode === 0 && st.stdout.toString().trim() === 'OPEN') Bun.spawnSync(['gh', 'pr', 'edit', String(p.number), '-R', repo, '--remove-label', AUTOMERGED])
      continue
    }
    merged.push(p.number)
    gh(['pr', 'comment', String(p.number), '-R', repo, '--body', `Merged by the merge queue (\`bun run queue\`): APTO on its head, deploy notes "None", every file T${tierOfAll(now.files)} or lower (otto/mamoru#514).`])
  }
} finally {
  run(['bun', 'scripts/release/coord.ts', 'release', '--as', as, '--quiet'])
  // The lease claims are quiet; what the queue did is said once here.
  if (merged.length || failed) note83(`merged ${merged.map((n) => `#${n}`).join(' ') || 'nothing'}${failed ? `; ${failed} refused by merge-pr.sh (see the tick's journal)` : ''}`)
}
process.exit(failed === 0 ? 0 : 1)
