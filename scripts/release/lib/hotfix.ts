// A hotfix (otto/mamoru#533): a bug that hurts users, shipped outside Friday's train from what production runs, never as
// all of beta (Otto, 3 Dec 2026, noema decision `2026-12-03-ciclo-de-release-semanal`).
//
// The fix is an ordinary pull request merged into main first (reviewed, CI), so the forward port is done before the
// hotfix starts. `bun run train hotfix <pr>` then:
//   build   cherry-picks that pull request's commits onto the sha production runs (by the release log) and pushes the
//           result as `hotfix/<pr>-<prod7>`;
//   beta    deploys that sha to the beta Worker (`deploy:beta <sha> --hotfix-pr=<pr>`), smoke test, release log;
//   soak    HOTFIX_SOAK_HOURS on beta without interruption (more if asked, never less);
//   prod    `deploy:prod <sha> --hotfix-pr=<pr> --hotfix="<why>"`: its smoke test rolls back on failure, release log;
//   restore puts beta back on origin/beta (`deploy:beta`), so beta runs what its branch says again.
// The decisions are pure (tested without git, GitHub or wrangler); the reads that feed them are at the end.
import { $ } from 'bun'
import type { Verdict } from './gate.ts'
import { soakVerdict } from './gate.ts'
import { isAncestor } from './git.ts'
import type { ReleaseRecord } from './release-log.ts'
import { prodSha } from './train.ts'

/** The soak a hotfix asks by default on beta: long enough to try the fix with a real passkey and read the Worker's errors. */
export const HOTFIX_SOAK_HOURS = 0.5

const SHA = /^[0-9a-f]{40}$/
const short = (s: string) => s.slice(0, 7)

/** The branch a hotfix is built on: named after the pull request and the production sha it starts from. */
export const hotfixBranch = (pr: number, prod: string) => `hotfix/${pr}-${short(prod)}`

/** The newest good production record of `sha` (passing smoke test, not rolled back). */
export function goodProdRecord(records: readonly ReleaseRecord[], sha: string): ReleaseRecord | undefined {
  return records.filter((r) => r.env === 'prod' && r.sha === sha && r.smokeOk && !r.rolledBack).sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0]
}

/** The soak promised for a hotfix build: the largest asked by any of its beta deploys. A later deploy never lowers it. */
export function promisedSoak(records: readonly ReleaseRecord[], sha: string, pr: number): number {
  return Math.max(0, ...records.filter((r) => r.env === 'beta' && r.sha === sha && r.hotfixPr === pr).map((r) => r.soakHours ?? 0))
}

const newestBeta = (records: readonly ReleaseRecord[]) => records.filter((r) => r.env === 'beta').sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0]

export type HotfixFacts = {
  /** The sha to deploy. */
  requested: string
  pr: number
  /** The pull request is merged into main: reviewed, and already forward-ported. */
  prMerged: boolean
  /** The sha production runs by the release log. */
  prod: string | undefined
  /** The tip of origin/hotfix/<pr>-<prod7>, or null when the branch does not exist. */
  branchHead: string | null
  /** prod is a strict ancestor of `requested`. */
  descendsFromProd: boolean
  /** `requested` is a commit of origin/main (then it is main or beta, never a hotfix). */
  onMain: boolean
  /** The change from prod to `requested` is the pull request's change as it landed on main (same patch id of the
   * changed lines). */
  samePatch: boolean
}

/**
 * Production or beta may get a hotfix sha only when it is the tip of its hotfix branch, starts from what production runs,
 * is not a commit of main, and carries exactly the reviewed pull request: nothing merged after it rides along.
 */
export function hotfixTarget(f: HotfixFacts): Verdict {
  if (!SHA.test(f.requested)) return { ok: false, reason: `'${f.requested}' is not a full commit sha.` }
  if (!f.prMerged) return { ok: false, reason: `#${f.pr} is not merged into main. A hotfix is a reviewed pull request merged into main first; the hotfix ships that change alone.` }
  if (!f.prod) return { ok: false, reason: 'the release log of this machine has no good production release: there is nothing to branch the hotfix from.' }
  const branch = hotfixBranch(f.pr, f.prod)
  if (f.branchHead === null) return { ok: false, reason: `origin/${branch} does not exist: build it with \`bun run train hotfix ${f.pr} --note "…" --apply\`.` }
  if (f.branchHead !== f.requested) return { ok: false, reason: `${short(f.requested)} is not the tip of origin/${branch} (${short(f.branchHead)}).` }
  if (!f.descendsFromProd) return { ok: false, reason: `${short(f.requested)} does not start from ${short(f.prod)}, what production runs.` }
  if (f.onMain) return { ok: false, reason: `${short(f.requested)} is a commit of main: that ships main, not a hotfix. Main reaches production through the train.` }
  if (!f.samePatch) return { ok: false, reason: `the change from ${short(f.prod)} to ${short(f.requested)} is not the change of #${f.pr}: only the reviewed pull request rides a hotfix.` }
  return { ok: true }
}

export type HotfixStep =
  | { kind: 'refuse'; reason: string }
  | { kind: 'build'; prod: string; reason: string }
  | { kind: 'beta'; sha: string; reason: string }
  | { kind: 'wait'; sha: string; reason: string }
  | { kind: 'prod'; sha: string; minHours: number; reason: string }
  | { kind: 'restore-beta'; reason: string }
  | { kind: 'done'; reason: string }

export type HotfixInput = {
  pr: number
  now: Date
  records: readonly ReleaseRecord[]
  /** origin/beta: what beta runs once the hotfix is out. */
  beta: string
  /** The tip of the hotfix branch for the current production sha, or null. */
  branchHead: string | null
  /** The production version Cloudflare runs now. */
  liveProd: string | null
  soakHours: number
}

/** The next step of the hotfix of `pr`, from the release log and the refs. One step per decision: each is logged. */
export function hotfixStep(input: HotfixInput): HotfixStep {
  const { pr, records } = input
  if (!(input.soakHours >= HOTFIX_SOAK_HOURS)) return { kind: 'refuse', reason: `a hotfix soaks at least ${HOTFIX_SOAK_HOURS} h on beta; asked ${input.soakHours} h.` }
  const prod = prodSha(records)
  if (!prod) return { kind: 'refuse', reason: 'the release log of this machine has no good production release: there is nothing to branch the hotfix from.' }
  const prodRec = goodProdRecord(records, prod)!
  if (input.liveProd !== prodRec.versionId)
    return { kind: 'refuse', reason: `production runs version ${input.liveProd ?? 'none'}, the release log says ${prodRec.versionId} (${short(prod)}): a release or rollback happened outside this log. A coordinator settles that first.` }
  const lastBeta = newestBeta(records)

  // Shipped: production runs this pull request's hotfix. What is left is to put beta back on its branch.
  if (prodRec.hotfixPr === pr) {
    if (!lastBeta || lastBeta.hotfixPr !== undefined || lastBeta.sha !== input.beta || !lastBeta.smokeOk)
      return { kind: 'restore-beta', reason: `production runs hotfix #${pr} (${short(prod)}); beta goes back to origin/beta at ${short(input.beta)}.` }
    return { kind: 'done', reason: `production runs hotfix #${pr} (${short(prod)}) and beta runs origin/beta again.` }
  }
  const shipped = records.find((r) => r.env === 'prod' && r.hotfixPr === pr && r.smokeOk && !r.rolledBack)
  if (shipped) return { kind: 'refuse', reason: `#${pr} shipped as hotfix ${short(shipped.sha)} at ${shipped.at.slice(0, 16)} and production has moved on since: it is in what production runs or was taken out by a release.` }
  // Another hotfix soaking on beta: one at a time.
  if (lastBeta?.hotfixPr !== undefined && lastBeta.hotfixPr !== pr && !goodProdRecord(records, lastBeta.sha))
    return { kind: 'refuse', reason: `beta runs hotfix #${lastBeta.hotfixPr} (${short(lastBeta.sha)}): one hotfix at a time.` }

  if (input.branchHead === null) return { kind: 'build', prod, reason: `${hotfixBranch(pr, prod)} from ${short(prod)}, what production runs, with the commits of #${pr}.` }
  const sha = input.branchHead
  const onBeta = !!lastBeta && lastBeta.sha === sha && lastBeta.hotfixPr === pr
  // A build that failed in production is never tried again; beta goes back to its branch first.
  if (records.some((r) => r.env === 'prod' && r.sha === sha && (!r.smokeOk || r.rolledBack))) {
    const why = `${short(sha)} failed in production and was rolled back`
    return onBeta ? { kind: 'restore-beta', reason: `${why}: beta goes back to origin/beta at ${short(input.beta)}; then fix forward with a new pull request.` } : { kind: 'refuse', reason: `${why}: fix forward with a new pull request.` }
  }
  // A failed smoke test on beta puts beta back; the next run deploys the build to beta again (a retry, its soak from zero).
  if (onBeta && !lastBeta!.smokeOk) return { kind: 'restore-beta', reason: `the beta deploy of hotfix ${short(sha)} failed its smoke test: beta goes back to origin/beta at ${short(input.beta)}. Run again to retry, or fix forward.` }
  if (!onBeta) return { kind: 'beta', sha, reason: `${short(sha)} to beta for a soak of ${input.soakHours} h.` }
  // The soak asked when the build went to beta binds every later run: a run may ask more, never less.
  const minHours = Math.max(input.soakHours, promisedSoak(records, sha, pr))
  const soak = soakVerdict(records, sha, input.now, { minHours })
  if (!soak.ok) return soak.hours === undefined ? { kind: 'refuse', reason: soak.reason } : { kind: 'wait', sha, reason: soak.reason }
  return { kind: 'prod', sha, minHours, reason: `${short(sha)} soaked ${(Math.floor(soak.hours! * 100) / 100).toFixed(2)} h on beta.` }
}

// ---- reads (git and GitHub) -------------------------------------------------------------------------------------------

const REPO = 'ottodevs/mamoru'

/** The patch id of a unified diff: the same change gives the same id whatever its line numbers. Empty diff: ''. */
export async function patchId(diff: string): Promise<string> {
  if (!diff.trim()) return ''
  // --verbatim: whitespace is part of the change (strings, templates, YAML).
  const p = Bun.spawn(['git', 'patch-id', '--verbatim'], { stdin: new Blob([diff]), stdout: 'pipe', stderr: 'ignore' })
  const out = await new Response(p.stdout).text()
  if ((await p.exited) !== 0) throw new Error('git patch-id failed')
  return out.trim().split(/\s+/)[0] ?? ''
}

function gh(args: string[]): string {
  const r = Bun.spawnSync(['gh', ...args], { stdout: 'pipe', stderr: 'pipe', timeout: 60_000 })
  if (r.exitCode !== 0) throw new Error(`gh ${args.slice(0, 3).join(' ')} failed: ${r.stderr.toString().trim()}`)
  return r.stdout.toString()
}

export type PrState = { merged: boolean; mergeCommit: string | null; commits: number }

export function readPr(pr: number): PrState {
  const v = JSON.parse(gh(['pr', 'view', String(pr), '-R', REPO, '--json', 'state,baseRefName,mergeCommit'])) as { state: string; baseRefName: string; mergeCommit: { oid: string } | null }
  // The count from the REST pull request itself: a commit list may be paged or capped, a count is not.
  const commits = Number(gh(['api', `repos/${REPO}/pulls/${pr}`, '--jq', '.commits']).trim())
  if (!Number.isInteger(commits) || commits < 1) throw new Error(`could not read the commit count of #${pr}`)
  return { merged: v.state === 'MERGED' && v.baseRefName === 'main' && !!v.mergeCommit, mergeCommit: v.mergeCommit?.oid ?? null, commits }
}

/** The pull request's commits as they landed on main (rebase merge: the last `commits` commits up to its merge commit),
 * oldest first, each checked to belong to the pull request. Null when they cannot be told apart. */
export async function prCommitsOnMain(root: string, pr: number, state: PrState): Promise<string[] | null> {
  if (!state.merged || !state.mergeCommit || state.commits < 1) return null
  const list = (await $`git rev-list --reverse --first-parent ${`${state.mergeCommit}~${state.commits}..${state.mergeCommit}`}`.cwd(root).quiet().nothrow().text()).split('\n').filter(Boolean)
  if (list.length !== state.commits) return null
  for (const c of list) {
    const prs = JSON.parse(gh(['api', `repos/${REPO}/commits/${c}/pulls`])) as { number: number }[]
    if (!prs.some((p) => p.number === pr)) return null
  }
  return list
}

/** The tip of origin/<branch> after fetching it, or null when the branch does not exist on origin. */
export async function remoteBranchHead(root: string, branch: string): Promise<string | null> {
  const ls = (await $`git ls-remote --heads origin ${`refs/heads/${branch}`}`.cwd(root).quiet().text()).trim()
  if (!ls) return null
  await $`git fetch origin ${`+refs/heads/${branch}:refs/remotes/origin/${branch}`}`.cwd(root).quiet()
  return (await $`git rev-parse ${`refs/remotes/origin/${branch}`}`.cwd(root).quiet().text()).trim()
}

/** Everything hotfixTarget needs, read from git and GitHub. `main` is origin/main, fetched by the caller. */
export async function readHotfixFacts(root: string, input: { requested: string; pr: number; prod: string | undefined; main: string }): Promise<HotfixFacts> {
  const { requested, pr, prod } = input
  const state = readPr(pr)
  const branchHead = prod ? await remoteBranchHead(root, hotfixBranch(pr, prod)) : null
  const known = SHA.test(requested) && (await $`git cat-file -e ${`${requested}^{commit}`}`.cwd(root).quiet().nothrow()).exitCode === 0
  const descendsFromProd = !!prod && known && requested !== prod && (await isAncestor(root, prod, requested))
  const onMain = known && (requested === input.main || (await isAncestor(root, requested, input.main)))
  // The changed lines only (-U0): context differs between production and main, the change must not.
  let samePatch = false
  const commits = prod && known ? await prCommitsOnMain(root, pr, state) : null
  if (prod && commits) {
    // --binary: a binary file's content is part of the change, not just "Binary files differ".
    const ours = await patchId(await $`git diff --binary -U0 ${prod} ${requested}`.cwd(root).quiet().text())
    const reviewed = await patchId(await $`git diff --binary -U0 ${`${commits[0]}^`} ${commits.at(-1)!}`.cwd(root).quiet().text())
    samePatch = ours !== '' && ours === reviewed
  }
  return { requested, pr, prMerged: state.merged, prod, branchHead, descendsFromProd, onMain, samePatch }
}
