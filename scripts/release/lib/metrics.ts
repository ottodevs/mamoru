// Delivery metrics per stage (otto/mamoru#522). Without numbers per stage we cannot tell where a change waits: in
// review, for the merge, for beta, for production, or for an operator redeploy. Pure functions; the script that feeds
// them is scripts/release/metrics.ts.
import { tierOfAll } from './risk-tier.ts'

export const STAGES = ['review_wait', 'review_loop', 'merge_wait', 'to_beta', 'to_prod', 'to_operator', 'lead'] as const
export type Stage = (typeof STAGES)[number]

/** What each stage measures, for the report. */
export const STAGE_LABEL: Record<Stage, string> = {
  review_wait: 'PR opened → first verdict',
  review_loop: 'first verdict → last APTO',
  merge_wait: 'last APTO → merge',
  to_beta: 'merge → on beta',
  to_prod: 'merge → on production',
  to_operator: 'merge → operator running it',
  lead: 'PR opened → in production',
}

export type MergedPr = {
  number: number
  title: string
  body: string
  createdAt: string
  mergedAt: string
  mergeSha: string
  files: string[]
  comments: { author: string; body: string; at: string }[]
}

export type Release = { env: 'beta' | 'prod'; sha: string; at: string; smokeOk: boolean; rolledBack?: boolean }
export type OperatorDeploy = { at: string; to?: string; result?: string; rollback?: boolean }

export type Verdict = { at: string; apto: boolean }

/** Review verdicts the owner posted, oldest first. Three formats are in use (review:pr, the peer gate, a single merge
 * gate); all start with "Independent review" and name APTO or NO-GO / NO APTO. */
export function verdictsOf(comments: MergedPr['comments'], owner: string): Verdict[] {
  const out: Verdict[] = []
  for (const c of comments) {
    if (c.author !== owner) continue
    const head = c.body.split('\n')[0] ?? ''
    if (!/independent review/i.test(head)) continue
    const no = /\bNO[- ]?(GO|APTO)\b/i.test(head)
    const yes = !no && /\bAPTO\b/.test(head)
    if (no || yes) out.push({ at: c.at, apto: yes })
  }
  return out.sort((a, b) => a.at.localeCompare(b.at))
}

/** The Forgejo ticket a pull request names: "Ticket: …/issues/N" in the body, else the last "(#N)" in the title. */
export function ticketOf(pr: Pick<MergedPr, 'title' | 'body'>): number | undefined {
  const b = /^Ticket:\s*\S*\/issues\/(\d+)/m.exec(pr.body)
  if (b) return Number(b[1])
  const t = [...pr.title.matchAll(/#(\d+)/g)].pop()
  return t ? Number(t[1]) : undefined
}

/** The package directories (`packages/x/`) each deployable builds from, its workspace dependencies followed
 * transitively. Read from the package.json files by the script; a test passes them in. */
export type Deps = { operator: string[]; app: string[] }

/** Every workspace package directory `start` depends on, transitively. `deps(dir)` lists a package.json's workspace
 * dependency names; `dirOf(name)` maps a name to its directory. */
export function workspaceClosure(start: string, deps: (dir: string) => string[], dirOf: (name: string) => string | undefined): string[] {
  const seen = new Set<string>()
  const walk = (dir: string) => {
    for (const name of deps(dir)) {
      const d = dirOf(name)
      if (d && !seen.has(d)) {
        seen.add(d)
        walk(d)
      }
    }
  }
  walk(start)
  return [...seen].sort()
}

const inAny = (f: string, dirs: string[]) => dirs.some((d) => f.startsWith(d))

/** Whether the operator runs code this pull request changed: its source (not its tests) or a package it builds from. */
export function touchesOperator(files: string[], deps: Deps): boolean {
  return files.some((f) => (f.startsWith('apps/mamoru-operator/') && !f.startsWith('apps/mamoru-operator/test/')) || inAny(f, deps.operator))
}

/** Whether the web app (beta/production Worker) ships this pull request's changes. */
export function touchesApp(files: string[], deps: Deps): boolean {
  return files.some((f) => f.startsWith('apps/mamoru-app/') || f.startsWith('migrations/') || inAny(f, deps.app))
}

export type Row = {
  pr: number
  ticket?: number
  title: string
  tier: 1 | 3
  rounds: number
  /** Where the change has to run before it is live. */
  needs: { app: boolean; operator: boolean }
  at: Partial<Record<'opened' | 'firstVerdict' | 'apto' | 'merged' | 'beta' | 'prod' | 'operator', string>>
  hours: Partial<Record<Stage, number>>
}

const hoursBetween = (a?: string, b?: string): number | undefined =>
  a && b ? Math.max(0, (Date.parse(b) - Date.parse(a)) / 3_600_000) : undefined

/** The first record at or after `after` whose sha contains `sha`. */
function firstContaining<T extends { at: string }>(records: T[], shaOf: (r: T) => string | undefined, after: string, sha: string, contains: (ancestor: string, descendant: string) => boolean): T | undefined {
  for (const r of records) {
    if (r.at < after) continue
    const s = shaOf(r)
    if (s && contains(sha, s)) return r
  }
  return undefined
}

/** The stages of one merged pull request. `contains(a, b)` is true when commit a is an ancestor of (or equal to) b.
 * Records must be oldest first. A production release later rolled back does not count; neither does a failed beta. */
export function rowOf(pr: MergedPr, owner: string, releases: Release[], operatorDeploys: OperatorDeploy[], contains: (a: string, b: string) => boolean, deps: Deps): Row {
  const app = touchesApp(pr.files, deps)
  const operator = touchesOperator(pr.files, deps)
  const verdicts = verdictsOf(pr.comments, owner)
  const aptos = verdicts.filter((v) => v.apto)
  const at: Row['at'] = { opened: pr.createdAt, merged: pr.mergedAt }
  if (verdicts[0]) at.firstVerdict = verdicts[0].at
  if (aptos.length) at.apto = aptos[aptos.length - 1]!.at
  if (app) {
    const beta = firstContaining(releases.filter((r) => r.env === 'beta' && r.smokeOk), (r) => r.sha, pr.mergedAt, pr.mergeSha, contains)
    const prod = firstContaining(releases.filter((r) => r.env === 'prod' && r.smokeOk && !r.rolledBack), (r) => r.sha, pr.mergedAt, pr.mergeSha, contains)
    if (beta) at.beta = beta.at
    if (prod) at.prod = prod.at
  }
  if (operator) {
    const op = firstContaining(operatorDeploys.filter((d) => d.result === 'ok' && !d.rollback), (d) => d.to, pr.mergedAt, pr.mergeSha, contains)
    if (op) at.operator = op.at
  }
  const hours: Row['hours'] = {}
  const set = (s: Stage, v?: number) => {
    if (v !== undefined) hours[s] = v
  }
  set('review_wait', hoursBetween(at.opened, at.firstVerdict))
  set('review_loop', hoursBetween(at.firstVerdict, at.apto))
  set('merge_wait', hoursBetween(at.apto, at.merged))
  set('to_beta', hoursBetween(at.merged, at.beta))
  set('to_prod', hoursBetween(at.merged, at.prod))
  set('to_operator', hoursBetween(at.merged, at.operator))
  // Lead time ends where the change is live: production for app changes, the operator for operator ones, the later
  // of the two when both.
  const ends = [at.prod, at.operator].filter((x): x is string => !!x).sort()
  const needs = (app ? 1 : 0) + (operator ? 1 : 0)
  if (needs === 0) set('lead', hoursBetween(at.opened, at.merged))
  else if (ends.length === needs) set('lead', hoursBetween(at.opened, ends[ends.length - 1]))
  const ticket = ticketOf(pr)
  return { pr: pr.number, ...(ticket !== undefined ? { ticket } : {}), title: pr.title, tier: tierOfAll(pr.files), rounds: verdicts.length, needs: { app, operator }, at, hours }
}

/** Nearest-rank percentile of a non-empty list. */
export function percentile(values: number[], p: number): number {
  const s = [...values].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))]!
}

export type StageSummary = { stage: Stage; n: number; p50: number; p90: number; max: number; slowest: { pr: number; hours: number }[] }

export function summarize(rows: Row[]): StageSummary[] {
  return STAGES.map((stage) => {
    const pts = rows.filter((r) => r.hours[stage] !== undefined).map((r) => ({ pr: r.pr, hours: r.hours[stage]! }))
    const v = pts.map((p) => p.hours)
    return {
      stage,
      n: v.length,
      p50: v.length ? percentile(v, 50) : 0,
      p90: v.length ? percentile(v, 90) : 0,
      max: v.length ? Math.max(...v) : 0,
      slowest: pts.sort((a, b) => b.hours - a.hours).slice(0, 3),
    }
  })
}

/** Rows a stage could not be measured for although it applies: no verdict recorded, or merged but not yet live. */
export function gaps(rows: Row[], now: string): { pr: number; missing: string }[] {
  const out: { pr: number; missing: string }[] = []
  for (const r of rows) {
    if (r.rounds === 0) out.push({ pr: r.pr, missing: 'no review verdict on the PR' })
    if (r.hours.lead === undefined && r.at.merged) {
      const waiting = [r.needs.app && !r.at.prod ? 'production' : '', r.needs.operator && !r.at.operator ? 'operator redeploy' : ''].filter(Boolean).join(' and ')
      out.push({ pr: r.pr, missing: `waits for ${waiting} (${(hoursBetween(r.at.merged, now) ?? 0).toFixed(1)} h since merge)` })
    }
  }
  return out
}
