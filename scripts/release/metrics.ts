// Delivery metrics per stage (lib/metrics.ts, otto/mamoru#522).
// Usage: bun run metrics [--days=14] [--json]
// Reads the pull requests merged in the window (GitHub), their review verdicts, the release log (beta, production) and
// the operator deploy log, all on this host. Prints p50/p90/max per stage and the slowest pull requests of each; --json
// prints every row for the weekly report.
import { join } from 'node:path'
import { readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { readReleaseLog } from './lib/release-log.ts'
import { gaps, rowOf, STAGE_LABEL, summarize, workspaceClosure, type Deps, type MergedPr, type OperatorDeploy } from './lib/metrics.ts'

const repo = 'ottodevs/mamoru'
const owner = 'ottodevs'
const root = join(import.meta.dir, '../..')
const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split('=')[1]
const days = Number(arg('days') ?? 14)
if (!Number.isFinite(days) || days <= 0) throw new Error(`--days wants a positive number, got ${arg('days')}`)
const json = process.argv.includes('--json')
const now = new Date().toISOString()
const since = new Date(Date.now() - days * 86_400_000).toISOString()

function run(cmd: string[]): { code: number; out: string; err: string } {
  const r = Bun.spawnSync(cmd, { cwd: root, stdout: 'pipe', stderr: 'pipe' })
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString().trim() }
}

type Raw = {
  number: number
  title: string
  body: string
  createdAt: string
  mergedAt: string
  mergeCommit: { oid: string } | null
  files: { path: string }[]
  comments: { author: { login: string } | null; body: string; createdAt: string }[]
}

// The query is large (files and comments of every pull request); GitHub's GraphQL answers 502 now and then.
let list = run(['true'])
for (let attempt = 1; ; attempt++) {
  list = run(['gh', 'pr', 'list', '-R', repo, '--state', 'merged', '-L', '500', '--search', `merged:>=${since.slice(0, 10)}`, '--json', 'number,title,body,createdAt,mergedAt,mergeCommit,files,comments'])
  if (list.code === 0) break
  if (attempt === 3 || !/HTTP 5\d\d/.test(list.err)) throw new Error(`gh pr list failed (exit ${list.code}): ${list.err}`)
  await Bun.sleep(5000 * attempt)
}
const prs: MergedPr[] = (JSON.parse(list.out) as Raw[])
  .filter((p) => p.mergedAt >= since && p.mergeCommit)
  .map((p) => ({
    number: p.number,
    title: p.title,
    body: p.body,
    createdAt: p.createdAt,
    mergedAt: p.mergedAt,
    mergeSha: p.mergeCommit!.oid,
    files: p.files.map((f) => f.path),
    comments: p.comments.map((c) => ({ author: c.author?.login ?? '', body: c.body, at: c.createdAt })),
  }))
  .sort((a, b) => a.mergedAt.localeCompare(b.mergedAt))

if (run(['git', 'fetch', '-q', 'origin', 'main']).code !== 0) throw new Error('git fetch origin main failed')
const memo = new Map<string, boolean>()
function contains(ancestor: string, descendant: string): boolean {
  if (ancestor === descendant) return true
  const k = `${ancestor}..${descendant}`
  let v = memo.get(k)
  if (v === undefined) {
    const r = run(['git', 'merge-base', '--is-ancestor', ancestor, descendant])
    // 0 ancestor, 1 not; anything else (a sha this clone lacks) counts as not, and shows up as "not live yet".
    v = r.code === 0
    memo.set(k, v)
  }
  return v
}

function operatorDeploys(): OperatorDeploy[] {
  const path = process.env.MAMORU_OPERATOR_DEPLOY_LOG ?? `${homedir()}/.local/state/mamoru-operator/deploys.jsonl`
  let raw = ''
  try {
    raw = readFileSync(path, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
  const out: OperatorDeploy[] = []
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    try {
      const d = JSON.parse(line) as OperatorDeploy
      if (typeof d.at === 'string') out.push(d)
    } catch {
      // not a record
    }
  }
  return out.sort((a, b) => a.at.localeCompare(b.at))
}

// Which packages each deployable builds from, read from the package.json files of this checkout.
const pkgJson = (dir: string) => JSON.parse(readFileSync(join(root, dir, 'package.json'), 'utf8')) as { name?: string; dependencies?: Record<string, string> }
const pkgDirs = new Map<string, string>()
for (const d of readdirSync(join(root, 'packages'), { withFileTypes: true })) {
  if (!d.isDirectory()) continue
  try {
    const name = pkgJson(`packages/${d.name}`).name
    if (name) pkgDirs.set(name, `packages/${d.name}/`)
  } catch {
    // not a package
  }
}
const wsDeps = (dir: string) => Object.entries(pkgJson(dir).dependencies ?? {}).filter(([, v]) => v.startsWith('workspace:')).map(([k]) => k)
const deps: Deps = {
  operator: workspaceClosure('apps/mamoru-operator', wsDeps, (n) => pkgDirs.get(n)),
  app: workspaceClosure('apps/mamoru-app', wsDeps, (n) => pkgDirs.get(n)),
}

const releases = (await readReleaseLog()).sort((a, b) => a.at.localeCompare(b.at))
const ops = operatorDeploys()
const rows = prs.map((p) => rowOf(p, owner, releases, ops, contains, deps))
const summary = summarize(rows)
const missing = gaps(rows, now)

if (json) {
  console.log(JSON.stringify({ generatedAt: now, since, days, rows, summary, gaps: missing }, null, 2))
} else {
  const h = (x: number) => (x < 1 ? `${Math.round(x * 60)} min` : `${x.toFixed(1)} h`)
  console.log(`Delivery metrics, ${rows.length} pull requests merged since ${since.slice(0, 10)} (${days} days)\n`)
  console.log(`${'stage'.padEnd(34)} ${'n'.padStart(4)} ${'p50'.padStart(8)} ${'p90'.padStart(8)} ${'max'.padStart(8)}  slowest`)
  for (const s of summary) {
    const slow = s.slowest.map((x) => `#${x.pr} ${h(x.hours)}`).join(', ')
    console.log(`${STAGE_LABEL[s.stage].padEnd(34)} ${String(s.n).padStart(4)} ${(s.n ? h(s.p50) : '-').padStart(8)} ${(s.n ? h(s.p90) : '-').padStart(8)} ${(s.n ? h(s.max) : '-').padStart(8)}  ${slow}`)
  }
  const t1 = rows.filter((r) => r.tier === 1).length
  const rounds = rows.filter((r) => r.rounds > 0).map((r) => r.rounds)
  console.log(`\nT1 ${t1}/${rows.length}; review rounds per PR: mean ${rounds.length ? (rounds.reduce((a, b) => a + b, 0) / rounds.length).toFixed(1) : '-'}, max ${rounds.length ? Math.max(...rounds) : '-'}`)
  const noVerdict = missing.filter((m) => m.missing.startsWith('no review verdict'))
  if (noVerdict.length) console.log(`\n${noVerdict.length}/${rows.length} PRs have no verdict comment, so their review stages are not measured (post it with \`bun run verdict\`).`)
  const waiting = missing.filter((m) => m.missing.startsWith('waits for'))
  if (waiting.length) {
    console.log(`\nMerged, not live yet (${waiting.length}):`)
    for (const m of waiting) console.log(`  #${m.pr} ${m.missing}`)
  }
}
