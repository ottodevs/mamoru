#!/usr/bin/env bun
// The release train (lib/train.ts, otto/mamoru#515): one release at a time, beta then production, by policy.
// Usage: bun run train                         what the train would do now, and why (dry run)
//        bun run train --apply                 does it: claims the lease as timer-train-<run> only when it is free, cuts
//                                              beta or promotes to production, watches production, releases the lease
//        bun run train go <sha> --note "…" [--soak-hours=H]
//                                              records Otto's GO for one sha (only when he gave it; say where in the note)
// A timer runs --apply every 10 minutes on the release machine (ops/systemd/mamoru-release-train.*).
import { $ } from 'bun'
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fetchRefs, revParse } from './lib/git.ts'
import { nextTag } from './lib/gate.ts'
import { closedFromApi, TREE_CLOSED_VAR } from './lib/queue.ts'
import { appendReleaseLog, readReleaseLog } from './lib/release-log.ts'
import { smokeTest } from './lib/smoke.ts'
import { decide, prodSha, type BatchPr, type GoRecord } from './lib/train.ts'
import { errorsHealthy, tokenFromWranglerOutput, workerCounts } from './lib/worker-errors.ts'
import { rollback } from './lib/wrangler.ts'

const repo = 'ottodevs/mamoru'
const root = join(import.meta.dir, '../..')
const appDir = join(root, 'apps/mamoru-app')
const state = process.env.MAMORU_TRAIN_STATE ?? `${homedir()}/.local/state/mamoru-app`
const goLog = join(state, 'go.jsonl')
const argv = process.argv.slice(2)
const apply = argv.includes('--apply')
const SHA = /^[0-9a-f]{40}$/
const short = (s: string) => s.slice(0, 7)
const stamp = () => new Date().toISOString().slice(0, 16).replace('T', ' ')

function gh(args: string[]): string {
  const r = Bun.spawnSync(['gh', ...args], { stdout: 'pipe', stderr: 'pipe' })
  if (r.exitCode !== 0) throw new Error(`gh ${args.slice(0, 3).join(' ')} failed (exit ${r.exitCode}): ${r.stderr.toString().trim()}`)
  return r.stdout.toString()
}
const note83 = (text: string) => Bun.spawnSync(['tk', 'comment', 'forgejo:otto/mamoru#83', `${stamp()} UTC [train] ${text}`])
const readJsonl = <T>(path: string): T[] => {
  try {
    return readFileSync(path, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as T)
  } catch {
    return []
  }
}

if (argv[0] === 'go') {
  const sha = argv[1] ?? ''
  const i = argv.indexOf('--note')
  const note = i >= 0 ? (argv[i + 1] ?? '').trim() : ''
  const soak = argv.map((a) => /^--soak-hours=(\d+(?:\.\d+)?)$/.exec(a)?.[1]).find(Boolean)
  if (!SHA.test(sha) || note.length < 10) throw new Error('usage: train go <full 40-character sha> --note "<what Otto said, and where>" [--soak-hours=H]')
  const go: GoRecord = { sha, at: new Date().toISOString(), note, ...(soak ? { soakHours: Number(soak) } : {}) }
  mkdirSync(state, { recursive: true })
  appendFileSync(goLog, `${JSON.stringify(go)}\n`)
  note83(`GO recorded for ${short(sha)}${soak ? ` (soak ${soak} h)` : ''}: ${note}`)
  console.log(`GO recorded for ${short(sha)}`)
  process.exit(0)
}

// ---- read the state
await fetchRefs(root, 'main', 'beta')
const main = await revParse(root, 'origin/main')
const beta = await revParse(root, 'origin/beta')
const records = await readReleaseLog()
const prod = prodSha(records)

// lib/queue.ts closedFromApi: only a 404 on the variable, after the variables endpoint answered, reads as open.
function readClosed() {
  const call = (path: string) => {
    const r = Bun.spawnSync(['gh', 'api', path], { stdout: 'pipe', stderr: 'pipe' })
    return { ok: r.exitCode === 0, stdout: r.stdout.toString(), stderr: r.stderr.toString() }
  }
  return closedFromApi(call(`repos/${repo}/actions/variables?per_page=1`), call(`repos/${repo}/actions/variables/${TREE_CLOSED_VAR}`))
}

/** Files and merged pull requests between two shas of main. */
async function batch(from: string, to: string): Promise<{ files: string[]; prs: BatchPr[] }> {
  if (from === to) return { files: [], prs: [] }
  const files = (await $`git diff --name-only ${from} ${to}`.cwd(root).quiet().text()).split('\n').filter(Boolean)
  const commits = (await $`git rev-list ${`${from}..${to}`}`.cwd(root).quiet().text()).split('\n').filter(Boolean)
  const numbers = new Set<number>()
  for (const c of commits)
    for (const p of JSON.parse(gh(['api', `repos/${repo}/commits/${c}/pulls`])) as { number: number; merged_at: string | null }[]) if (p.merged_at) numbers.add(p.number)
  const prs = [...numbers].map((n) => {
    const v = JSON.parse(gh(['pr', 'view', String(n), '-R', repo, '--json', 'number,labels,body'])) as { number: number; labels: { name: string }[]; body: string }
    return { number: v.number, labels: v.labels.map((l) => l.name), body: v.body }
  })
  return { files, prs }
}

const ciGreen = (sha: string) =>
  (JSON.parse(gh(['api', `repos/${repo}/commits/${sha}/check-runs?per_page=100`])) as { check_runs: { name: string; status: string; conclusion: string | null }[] }).check_runs.some(
    (c) => c.name === 'check' && c.status === 'completed' && c.conclusion === 'success',
  )

const input = {
  now: new Date(),
  main,
  beta,
  records,
  closed: readClosed(),
  ship: prod ? await batch(prod, beta) : { files: [], prs: [] },
  next: await batch(beta, main),
  gos: readJsonl<GoRecord>(goLog),
  mainCiGreen: main === beta ? true : ciGreen(main),
}
const action = decide(input)
console.log(`main ${short(main)} · beta ${short(beta)} · prod ${prod ? short(prod) : '?'}`)
console.log(`${action.kind}${'sha' in action ? ` ${short(action.sha)}` : ''}: ${action.reason}`)
if (!apply || action.kind === 'wait') process.exit(0)

// A coordinator step is written on #83 once per sha and reason, not every tick.
if (action.kind === 'coordinator') {
  const key = join(state, 'train-last-ask')
  const ask = `${beta} ${main} ${action.reason}`
  let last = ''
  try {
    last = readFileSync(key, 'utf8')
  } catch {}
  if (last !== ask) {
    note83(`needs a coordinator: ${action.reason}`)
    mkdirSync(state, { recursive: true })
    writeFileSync(key, ask)
  }
  process.exit(0)
}

// ---- act, under the lease
const as = `timer-train-${process.pid}-${Date.now().toString(36)}`
const run = (cmd: string[], env: Record<string, string> = {}) =>
  Bun.spawnSync(cmd, { cwd: root, stdout: 'inherit', stderr: 'inherit', env: { ...process.env, MAMORU_COORD_AS: as, ...env } }).exitCode
const status = Bun.spawnSync(['bun', 'scripts/release/coord.ts', 'status'], { cwd: root, stdout: 'pipe' }).stdout.toString().trim()
if (!/^free\b/.test(status)) {
  console.log(`lease not free (${status}); the train waits.`)
  process.exit(0)
}
if (run(['bun', 'scripts/release/coord.ts', 'claim', '--as', as, '--note', `train: ${action.kind} ${short(action.sha)}`]) !== 0) process.exit(1)

const accountId = /"account_id"\s*:\s*"([0-9a-f]{32})"/.exec(readFileSync(join(appDir, 'wrangler.jsonc'), 'utf8'))?.[1]
async function token(): Promise<string> {
  if (process.env.CLOUDFLARE_API_TOKEN) return process.env.CLOUDFLARE_API_TOKEN
  const t = tokenFromWranglerOutput(await $`bunx wrangler auth token`.cwd(appDir).quiet().text())
  if (!t) throw new Error('could not read a Cloudflare token from `wrangler auth token`')
  return t
}
async function errorsSince(script: string, since: Date, until: Date) {
  if (!accountId) throw new Error('no account_id in apps/mamoru-app/wrangler.jsonc')
  const t = await token()
  const window = await workerCounts({ accountId, script, since, until, token: t })
  const baseline = await workerCounts({ accountId, script, since: new Date(since.getTime() - 24 * 3_600_000), until: since, token: t })
  return errorsHealthy(window, baseline)
}
function closeQueue(reason: string) {
  Bun.spawnSync(['gh', 'variable', 'set', TREE_CLOSED_VAR, '-R', repo, '--body', reason])
  note83(`queue closed: ${reason}`)
}

let code = 0
try {
  if (action.kind === 'cut') {
    // GitHub refuses the push unless it fast-forwards beta and CI passed on the sha; deploy:beta refuses if beta moved.
    if (run(['git', 'push', 'origin', `${action.sha}:refs/heads/beta`]) !== 0) throw new Error(`push of ${short(action.sha)} to beta refused`)
    if (run(['bun', 'scripts/release/deploy-beta.ts', action.sha]) !== 0) throw new Error(`deploy:beta of ${short(action.sha)} failed (its output has the rollback command)`)
    note83(`beta cut at ${short(action.sha)} (${action.reason}); soak starts now`)
  } else {
    // Health right before: beta answers now, and its Worker errors during the soak are no worse than the day before.
    const smoke = await smokeTest('https://beta.mamoru.lol', { expectBetaBadge: true })
    const errs = await errorsSince('mamoru-app-beta', new Date(Date.now() - action.minSoakHours * 3_600_000), new Date())
    if (!smoke.ok || !errs.ok) {
      const why = `${!smoke.ok ? `beta smoke test fails (${smoke.checks.filter((c) => !c.ok).map((c) => c.name).join(', ')})` : ''}${!smoke.ok && !errs.ok ? '; ' : ''}${!errs.ok ? `beta errors: ${errs.detail}` : ''}`
      note83(`not promoting ${short(action.sha)}: ${why}`)
      throw new Error(why)
    }
    const args = [action.sha, `--min-soak-hours=${action.minSoakHours}`, '--auto-rollback', `--decided-by=${action.reason}`, ...(action.hotfix ? [`--hotfix=${action.hotfix}`] : [])]
    if (run(['bun', 'scripts/release/deploy-prod.ts', ...args]) !== 0) {
      closeQueue(`production deploy of ${short(action.sha)} failed its smoke test or did not finish; see #83`)
      throw new Error('deploy:prod failed')
    }
    const deployed = (await readReleaseLog()).filter((r) => r.env === 'prod' && r.sha === action.sha).at(-1)!
    note83(`production now runs ${short(action.sha)} (${action.reason}); version ${deployed.versionId}; watching 10 min`)
    // Watch: three smoke tests over ten minutes, then production's errors since the deploy against the day before.
    let failed = ''
    for (let i = 0; i < 3 && !failed; i++) {
      await Bun.sleep(200_000)
      const s = await smokeTest('https://app.mamoru.lol').catch(() => ({ ok: false, checks: [] }))
      if (!s.ok) failed = `production smoke test failed ${i * 200 + 200} s after the deploy`
    }
    if (!failed) {
      // An analytics read that fails is a failed watch, not a pass.
      const e = await errorsSince('mamoru-app', new Date(deployed.at), new Date()).catch((err: unknown) => ({ ok: false, detail: `could not read: ${err instanceof Error ? err.message : err}` }))
      if (!e.ok) failed = `production errors after the deploy: ${e.detail}`
    }
    if (failed) {
      // The queue closes first, so the train stops even if the rollback or the log write fails after it.
      closeQueue(`rolling back ${short(action.sha)} from production: ${failed}`)
      try {
        await rollback(appDir, '', deployed.previousVersionId, `train watch: ${failed}`.slice(0, 200))
        await appendReleaseLog({ ...deployed, versionId: deployed.previousVersionId, previousVersionId: deployed.versionId, smokeOk: false, rolledBack: true, at: new Date().toISOString() })
        note83(`rolled back production to ${deployed.previousVersionId}`)
      } catch (err) {
        note83(`ROLLBACK FAILED for ${short(action.sha)}: ${err instanceof Error ? err.message : err}. Roll back by hand: (cd apps/mamoru-app && bunx wrangler rollback --env '' ${deployed.previousVersionId})`)
      }
      throw new Error(failed)
    }
    // Tag and publish the release; a failure here leaves production as it is and says so.
    try {
      await $`git fetch origin --tags`.cwd(root).quiet()
      const tag = nextTag((await $`git tag --list ${'app-*'}`.cwd(root).text()).split('\n').filter(Boolean), new Date())
      const prs = input.ship.prs.map((p) => `#${p.number}`).join(' ')
      await $`git tag -a ${tag} ${action.sha} -m ${`Release train: ${prs || short(action.sha)} (${action.reason})`}`.cwd(root).quiet()
      await $`git push origin ${tag}`.cwd(root).quiet()
      gh(['release', 'create', tag, '-R', repo, '--verify-tag', '--generate-notes'])
      note83(`released ${tag} = ${short(action.sha)}: ${prs}`)
    } catch (err) {
      note83(`production runs ${short(action.sha)}, but tagging failed: ${err instanceof Error ? err.message : err}. Tag it by hand.`)
    }
  }
} catch (err) {
  console.error(`train: ${err instanceof Error ? err.message : err}`)
  code = 1
} finally {
  run(['bun', 'scripts/release/coord.ts', 'release', '--as', as])
}
process.exit(code)
