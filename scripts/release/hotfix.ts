#!/usr/bin/env bun
// `bun run train hotfix <pr> --note "<what hurts users, who asked>" [--soak-hours=H] [--apply]` (otto/mamoru#533): ships
// one pull request, already merged into main, alone, from what production runs. Never the tip of beta, never what else
// was merged since (Otto, 3 Dec 2026: outside Friday only hotfixes, each on its own branch from production).
//
// Without --apply it prints the next step and why. With --apply (coordinator lease, MAMORU_COORD_AS) it does the steps
// that are due, in order, and stops at the soak: run it again when the soak has passed.
//   build    cherry-picks the pull request's commits onto the production sha of the release log and pushes the result
//            as hotfix/<pr>-<prod7>; refused when they do not apply cleanly (a person builds that one)
//   beta     deploy:beta <sha> --hotfix-pr=<pr>: the hotfix build on the beta Worker, smoke test, release log
//   soak     HOTFIX_SOAK_HOURS (0.5 h) by default; --soak-hours may ask more, never less
//   prod     deploy:prod <sha> --hotfix-pr=<pr> --hotfix=<note> --auto-rollback: smoke test, rollback on failure, log
//   restore  deploy:beta: beta runs origin/beta again (its soak starts again from there)
// Every step is noted on #83. The decisions are in lib/hotfix.ts.
import { $ } from 'bun'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { REFUSED_BEFORE_DEPLOY } from './lib/gate.ts'
import { fetchRefs, revParse } from './lib/git.ts'
import { HOTFIX_SOAK_HOURS, hotfixBranch, hotfixStep, hotfixTarget, prCommitsOnMain, readHotfixFacts, readPr, remoteBranchHead, type HotfixStep } from './lib/hotfix.ts'
import { OP_LOCK, refuseLeftoverWork, requireLease, underFlock } from './lib/lease.ts'
import { readReleaseLog } from './lib/release-log.ts'
import { parseArgs, prodSha } from './lib/train.ts'
import { currentVersionId } from './lib/wrangler.ts'

const root = join(import.meta.dir, '../..')
const appDir = join(root, 'apps/mamoru-app')
const short = (s: string) => s.slice(0, 7)
const usage = 'usage: bun run train hotfix <pr number> --note "<what hurts users, who asked to ship it>" [--soak-hours=H] [--apply]'

const raw = process.argv.slice(2)
const soakArg = raw.map((a) => /^--soak-hours=(.*)$/.exec(a)?.[1]).filter((v) => v !== undefined)
const a = parseArgs(
  raw.filter((x) => !x.startsWith('--soak-hours=')),
  { values: ['note'], flags: ['apply'] },
)
const pr = Number(a.positional[0])
const note = a.values.note?.trim() ?? ''
if (a.positional.length !== 1 || !/^[1-9]\d*$/.test(a.positional[0]!) || note.length < 10 || /\n/.test(note) || soakArg.length > 1) throw new Error(usage)
const soakHours = soakArg.length ? Number(soakArg[0]) : HOTFIX_SOAK_HOURS
if (!Number.isFinite(soakHours) || soakHours < HOTFIX_SOAK_HOURS) throw new Error(`--soak-hours is at least ${HOTFIX_SOAK_HOURS}: ${usage}`)
const apply = a.flags.has('apply')

if (apply) {
  // One coordinator operation at a time; the children (deploy:beta, deploy:prod) run under this same lock.
  underFlock(OP_LOCK, { wait: false, busy: 'another coordinator operation (a release or an operator redeploy) is running' })
  refuseLeftoverWork()
  requireLease(process.env.MAMORU_COORD_AS)
}

const stamp = () => new Date().toISOString().slice(0, 16).replace('T', ' ')
const note83 = (text: string) => {
  if (!apply) return
  Bun.spawnSync(['tk', 'comment', 'forgejo:otto/mamoru#83', `${stamp()} UTC [hotfix #${pr}] ${text}`], { stdout: 'ignore', stderr: 'ignore', timeout: 30_000 })
}
const run = (args: string[]) => Bun.spawnSync(['bun', ...args], { cwd: root, stdio: ['inherit', 'inherit', 'inherit'] }).exitCode

async function next(): Promise<HotfixStep> {
  await fetchRefs(root, 'main', 'beta')
  const records = await readReleaseLog()
  const prod = prodSha(records)
  return hotfixStep({
    pr,
    now: new Date(),
    records,
    beta: await revParse(root, 'origin/beta'),
    branchHead: prod ? await remoteBranchHead(root, hotfixBranch(pr, prod)) : null,
    liveProd: await currentVersionId(appDir, ''),
    soakHours,
  })
}

/** The hotfix branch: production's sha plus the pull request's commits from main, cherry-picked in a throwaway worktree. */
async function build(prod: string): Promise<void> {
  const state = readPr(pr)
  const commits = await prCommitsOnMain(root, pr, state)
  if (!commits) throw new Error(`cannot find the commits of #${pr} on main (merged: ${state.merged}). Build ${hotfixBranch(pr, prod)} by hand from ${short(prod)}.`)
  const dir = await mkdtemp(join(tmpdir(), 'mamoru-hotfix-'))
  try {
    await $`git worktree add --detach ${dir} ${prod}`.cwd(root).quiet()
    const picked = await $`git cherry-pick -x ${commits}`.cwd(dir).quiet().nothrow()
    if (picked.exitCode !== 0) {
      await $`git cherry-pick --abort`.cwd(dir).quiet().nothrow()
      throw new Error(`the commits of #${pr} do not apply cleanly on ${short(prod)}: build ${hotfixBranch(pr, prod)} by hand and have it reviewed.`)
    }
    const head = (await $`git rev-parse HEAD`.cwd(dir).quiet().text()).trim()
    const main = await revParse(root, 'origin/main')
    // The build is checked like any deploy will check it, before it is pushed.
    const facts = await readHotfixFacts(root, { requested: head, pr, prod, main })
    const target = hotfixTarget({ ...facts, branchHead: head })
    if (!target.ok) throw new Error(`the build is not a hotfix: ${target.reason}`)
    await $`git push origin ${`${head}:refs/heads/${hotfixBranch(pr, prod)}`}`.cwd(root).quiet()
    console.log(`built ${hotfixBranch(pr, prod)} at ${short(head)}`)
    note83(`built ${hotfixBranch(pr, prod)} at ${short(head)} from production ${short(prod)}: ${note}`)
  } finally {
    // Only this worktree, by its path.
    await $`git worktree remove --force ${dir}`.cwd(root).quiet().nothrow()
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

let step = await next()
for (let i = 0; i < 6; i++) {
  console.log(`${step.kind}${'sha' in step ? ` ${short(step.sha)}` : ''}: ${step.reason}`)
  if (step.kind === 'refuse') process.exit(1)
  if (!apply || step.kind === 'wait' || step.kind === 'done') process.exit(0)
  if (step.kind === 'build') await build(step.prod)
  else if (step.kind === 'beta') {
    if (run(['scripts/release/deploy-beta.ts', step.sha, `--hotfix-pr=${pr}`, `--min-soak-hours=${step.minHours}`]) !== 0) {
      note83(`deploy:beta of ${short(step.sha)} failed; beta may need \`bun run deploy:beta\` (its output has the rollback command)`)
      process.exit(1)
    }
    note83(`${short(step.sha)} on beta; soak ${soakHours} h, then \`bun run train hotfix ${pr} --note "…" --apply\` ships it`)
  } else if (step.kind === 'prod') {
    const code = run(['scripts/release/deploy-prod.ts', step.sha, `--min-soak-hours=${step.minHours}`, `--hotfix=${note}`, `--hotfix-pr=${pr}`, '--auto-rollback', `--decided-by=hotfix #${pr}: ${note}`])
    if (code === REFUSED_BEFORE_DEPLOY) {
      note83(`deploy:prod refused ${short(step.sha)} before deploying; production untouched. Beta still runs the hotfix build.`)
      process.exit(1)
    }
    if (code !== 0) {
      note83(`deploy:prod of ${short(step.sha)} failed (exit ${code}); check production. Beta still runs the hotfix build.`)
      process.exit(1)
    }
    note83(`production runs hotfix ${short(step.sha)} (${note}); tag it with the commands deploy:prod printed`)
  } else if (step.kind === 'restore-beta') {
    if (run(['scripts/release/deploy-beta.ts']) !== 0) {
      note83('putting beta back on origin/beta failed: run `bun run deploy:beta`')
      process.exit(1)
    }
    note83('beta runs origin/beta again; its soak starts again from now')
    // After a failed build the run ends here: deploying it again is a decision for the next run.
    if (step.stop) process.exit(1)
  }
  step = await next()
}
console.error('hotfix: too many steps in one run; stopping')
process.exit(1)
