// The release train (otto/mamoru#515): what to do next with beta and production, decided from values the train script
// reads (refs, the release log, the GO log, the pull requests in each batch, the queue state, the clock). Pure, so every
// rule is tested without git, GitHub or wrangler.
//
// One release at a time, in order: beta runs a sha of main, it soaks, it goes to production by policy, then the next beta
// is cut from main. Otto's GO is no longer asked for each version, only where a rule cannot decide (see needsGo):
//
//   soak     T1 batch 2 h (the default since 22-oct-2026), T3 batch 6 h: without a person trying the change on beta
//            the soak is longer. A GO may set another soak; under 2 h it is a hotfix and says why.
//   health   decided by the script, not here: beta smoke test passing now, and Worker errors on beta during the soak no
//            worse than before it (lib/worker-errors.ts).
//   GO       contracts, Worker config (bindings, vars, routes), or a pull request labelled `needs-go` (its author knows
//            of a step a person does in production: a secret on prod, a manual check): a person says when. D1 is shared
//            by beta and production, so a migration is already live when its beta is cut.
//   cut      when production runs what beta runs and main has app changes. Deploy notes that ask for anything are steps
//            to do before beta (an operator redeploy, a migration): the coordinator cuts that beta. A hotfix on main cuts
//            at once, even over a release still soaking.
//
// A sha that failed in production (smoke test or watch, then rolled back) is never promoted again by the train.
import { deployNotesNone } from './automerge.ts'
import { soakVerdict } from './gate.ts'
import { closedReason, priorityOf, type Closed } from './queue.ts'
import type { ReleaseRecord } from './release-log.ts'
import { tierOfAll, type Tier } from './risk-tier.ts'

export const SOAK_HOURS: Record<Tier, number> = { 1: 2, 3: 6 }

export type BatchPr = { number: number; labels: string[]; body: string }
export type GoRecord = { sha: string; at: string; note: string; soakHours?: number }

export type TrainInput = {
  now: Date
  main: string
  beta: string
  records: readonly ReleaseRecord[]
  closed?: Closed
  /** What production would get: files and pull requests between the production sha and beta. */
  ship: { files: string[]; prs: BatchPr[] }
  /** What the next beta would get: files and pull requests between beta and main. */
  next: { files: string[]; prs: BatchPr[] }
  gos: readonly GoRecord[]
  /** CI finished green on main's sha (GitHub refuses the push to beta otherwise). */
  mainCiGreen: boolean
}

export type Action =
  | { kind: 'wait'; reason: string }
  | { kind: 'coordinator'; reason: string }
  | { kind: 'promote'; sha: string; minSoakHours: number; hotfix?: string; reason: string }
  | { kind: 'cut'; sha: string; reason: string }

const short = (s: string) => s.slice(0, 7)

/** The sha production runs: newest first, the first prod record with a passing smoke test whose sha was not rolled back
 * by a later record. A rollback record cancels every earlier deploy of its sha, so production falls back to the release
 * before it, which is what the rollback put back. */
export function prodSha(records: readonly ReleaseRecord[]): string | undefined {
  const prod = records.filter((r) => r.env === 'prod').sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
  const rolledBack = new Set<string>()
  for (const r of prod) {
    if (r.rolledBack) rolledBack.add(r.sha)
    else if (r.smokeOk && !rolledBack.has(r.sha)) return r.sha
  }
  return undefined
}

/** Files a release reaches users through: the app, the packages it bundles, D1, dependencies. */
export const APP_PATHS = /^(apps\/mamoru-app\/|packages\/|migrations\/|package\.json$|bun\.lock$)/
const TEST_ONLY = /(\.test\.tsx?$|\/test\/|\/__fixtures__\/|\/fixtures\/)/

export function appChanges(files: readonly string[]): string[] {
  return files.filter((f) => APP_PATHS.test(f) && !TEST_ONLY.test(f))
}

const MANUAL_FILES: [RegExp, string][] = [
  [/^contracts\//, 'contract'],
  [/^apps\/mamoru-app\/wrangler\.[a-z]+$/, 'Worker config (bindings, vars, routes)'],
]
export const NEEDS_GO_LABEL = 'needs-go'
const notesOf = (body: string) => /^##\s+Deploy notes\s*$([\s\S]*?)(?=^##\s|(?![\s\S]))/m.exec(body)?.[1]?.replace(/<!--[\s\S]*?-->/g, '').trim()

/**
 * The deploy notes ask for nothing: exactly "None", or "None" followed by the things that are not needed, in the words
 * the template uses ("None: no migration, no secret, no operator restart. App only. Soak on beta: yes."). Anything that
 * still names an operator, a migration, a secret, a variable, a restart, a redeploy or wrangler after those is a step.
 */
export function notesAskNothing(body: string): boolean {
  if (deployNotesNone(body)) return true
  const notes = notesOf(body)
  if (!notes || !/^none\b\s*[:.,;-]/i.test(notes)) return false
  const rest = notes
    .replace(/^none\b/i, '')
    .replace(/\bno (new )?(d1 )?(migrations?|secrets?( or variables?)?|variables?|env|operator (restart|redeploy)|restart|redeploy)\b/gi, '')
    .replace(/\bapp only\b/gi, '')
  return !/operator|migrat|secret|variable|\benv\b|restart|redeploy|wrangler|order/i.test(rest)
}

/** Why a batch needs Otto's GO before production; empty when the policy decides. */
export function needsGo(batch: TrainInput['ship']): string[] {
  const out: string[] = []
  for (const [re, what] of MANUAL_FILES) {
    const hit = batch.files.find((f) => re.test(f))
    if (hit) out.push(`${what}: ${hit}`)
  }
  for (const pr of batch.prs) if (pr.labels.some((l) => l.toLowerCase() === NEEDS_GO_LABEL)) out.push(`#${pr.number} is labelled ${NEEDS_GO_LABEL}`)
  if (batch.files.length > 0 && batch.prs.length === 0) out.push('no pull request found for the commits in this release')
  return out
}

export function decide(input: TrainInput): Action {
  const { beta, main, records } = input
  const prod = prodSha(records)
  if (!prod) return { kind: 'coordinator', reason: 'the release log of this machine has no good production release: run the next one by hand (docs/process/releasing.md).' }

  const failedInProd = (sha: string) => records.some((r) => r.env === 'prod' && r.sha === sha && (!r.smokeOk || r.rolledBack))
  // A hotfix on main with app changes goes ahead of a release still soaking; without app changes there is nothing to cut.
  const hotfixNext = input.next.prs.some((p) => priorityOf(p.labels) === 'hotfix') && appChanges(input.next.files).length > 0

  // 1. Something on beta that production does not run yet: promote it when it is ready, unless a hotfix is waiting on main.
  if (beta !== prod && !(hotfixNext && main !== beta)) {
    const shut = closedReason(input.closed)
    if (shut) return { kind: 'wait', reason: shut }
    if (failedInProd(beta)) return { kind: 'coordinator', reason: `${short(beta)} failed in production and was rolled back: fix forward with a new pull request.` }
    const go = [...input.gos].reverse().find((g) => g.sha === beta)
    const manual = needsGo(input.ship)
    if (manual.length > 0 && !go) return { kind: 'coordinator', reason: `GO needed for ${short(beta)} (\`bun run train go ${beta} --note "…"\`): ${manual.join('; ')}` }
    const tier = tierOfAll(input.ship.files)
    const minSoakHours = go?.soakHours ?? SOAK_HOURS[tier]
    const soak = soakVerdict(records, beta, input.now, { minHours: minSoakHours })
    // No hours means no soak at all (no record of beta running it, or its smoke test failed): a person looks.
    if (!soak.ok) return { kind: soak.hours === undefined ? 'coordinator' : 'wait', reason: soak.reason }
    const why = go ? `GO ${go.at.slice(0, 16)}: ${go.note}` : `policy: T${tier}, ${minSoakHours} h soak`
    return { kind: 'promote', sha: beta, minSoakHours, reason: why, ...(minSoakHours < SOAK_HOURS[1] ? { hotfix: `GO: ${go?.note ?? ''}` } : {}) }
  }

  // 2. Production runs beta (or a hotfix on main goes ahead): cut the next beta from main.
  if (main === beta) return { kind: 'wait', reason: 'nothing on main after beta.' }
  const app = appChanges(input.next.files)
  if (app.length === 0) return { kind: 'wait', reason: `main is ahead of beta with no app change (${input.next.files.length} files): nothing to release.` }
  const shut = closedReason(input.closed)
  if (shut) return { kind: 'wait', reason: shut }
  if (input.next.prs.length === 0) return { kind: 'coordinator', reason: `no pull request found for the commits between beta and ${short(main)}: cut this beta by hand.` }
  const notes = input.next.prs.filter((p) => !notesAskNothing(p.body)).map((p) => `#${p.number}`)
  if (notes.length > 0) return { kind: 'coordinator', reason: `deploy notes to do before beta, in their order: ${notes.join(' ')}. Then cut beta at ${short(main)} by hand.` }
  if (!input.mainCiGreen) return { kind: 'wait', reason: `CI has not finished green on ${short(main)}.` }
  return { kind: 'cut', sha: main, reason: hotfixNext && beta !== prod ? `hotfix on main goes ahead of ${short(beta)}` : `${app.length} app files after ${short(beta)}` }
}
