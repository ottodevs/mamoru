#!/usr/bin/env bun
// The release train (lib/train.ts, otto/mamoru#515): beta follows main all week; Thursday's freeze picks the candidate;
// the train ships it to production in Friday's window by the rules, with no GO per version (Otto, 3 Dec 2026).
// Usage: bun run train                         what the train would do now, and why (dry run)
//        bun run train --apply                 claims the lease as timer-train-<run> only when it is free, then reads the
//                                              state, cuts beta or promotes to production, watches it, releases the lease
//        bun run train go <sha> --note "…" [--soak-hours=H]
//                                              records Otto's GO for a step a rule cannot decide (contracts, Worker
//                                              config, needs-go); it never moves the release out of Friday's window
//        bun run train freeze <sha> --note "…"   Thursday: the sha beta runs becomes Friday's candidate; beta holds it
//        bun run train freeze --cancel --note "…" drops the candidate (nothing ships this week; beta follows main again)
//        bun run train object <pr> --note "…"    a piece of beta failed or regressed: it stops the candidate until it
//                                              is reverted and the objection withdrawn (`--withdraw --note "…"`)
//        bun run train hotfix <pr> --note "…" [--soak-hours=H] [--apply]
//                                              ships one merged pull request alone from what production runs (hotfix.ts)
// ops/systemd/mamoru-release-tick.* runs --apply every 10 minutes on the release machine.
import { $ } from 'bun'
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fetchRefs, revParse } from './lib/git.ts'
import { nextTag } from './lib/gate.ts'
import { closedFromApi, TREE_CLOSED_VAR } from './lib/queue.ts'
import { appendReleaseLog, readReleaseLog } from './lib/release-log.ts'
import { smokeTest } from './lib/smoke.ts'
import { candidate, decide, mayStartDeploy, openObjections, parseArgs, prodSha, windowText, PROD_WINDOW, type Batch, type FreezeRecord, type GoRecord, type Objection, type TrainInput } from './lib/train.ts'
import { errorsHealthy, tokenFromWranglerOutput, workerCounts } from './lib/worker-errors.ts'
import { currentVersionId, rollback } from './lib/wrangler.ts'
import { REFUSED_BEFORE_DEPLOY } from './lib/gate.ts'

const repo = 'ottodevs/mamoru'
const root = join(import.meta.dir, '../..')
const appDir = join(root, 'apps/mamoru-app')
const state = process.env.MAMORU_TRAIN_STATE ?? `${homedir()}/.local/state/mamoru-app`
const goLog = join(state, 'go.jsonl')
const freezeLog = join(state, 'freeze.jsonl')
const objectionLog = join(state, 'objections.jsonl')
// Written before a production deploy, removed only when its watch ended (passed, or failed and was handled). Left behind
// by a run that stopped in between (killed, rebooted, a throw), it stops the train until a person looks.
const watchMarker = join(state, 'train-watch.json')
const argv = process.argv.slice(2)
const apply = argv.includes('--apply')
const SHA = /^[0-9a-f]{40}$/
const short = (s: string) => s.slice(0, 7)
const stamp = () => new Date().toISOString().slice(0, 16).replace('T', ' ')

/** Every external command has a timeout: a hung gh or tk must not hold the lease or delay a rollback. */
function cmd(args: string[], timeoutMs = 60_000) {
  const r = Bun.spawnSync(args, { stdout: 'pipe', stderr: 'pipe', timeout: timeoutMs })
  return { ok: r.exitCode === 0, stdout: r.stdout.toString(), stderr: r.stderr.toString() || (r.exitCode === null ? `timed out after ${timeoutMs} ms` : '') }
}
function gh(args: string[]): string {
  const r = cmd(['gh', ...args])
  if (!r.ok) throw new Error(`gh ${args.slice(0, 3).join(' ')} failed: ${r.stderr.trim()}`)
  return r.stdout
}
/** A note on #83 once per key (the last one sent), recorded as sent only when it was. */
function askOnce(key: string, text: string) {
  const file = join(state, 'train-last-ask')
  if ((existsSync(file) ? readFileSync(file, 'utf8') : '') === key || !note83(text)) return
  mkdirSync(state, { recursive: true })
  writeFileSync(file, key)
}
/** Best effort: true when the comment was written on #83. */
const note83 = (text: string) => cmd(['tk', 'comment', 'forgejo:otto/mamoru#83', `${stamp()} UTC [train] ${text}`], 30_000).ok
const readJsonl = <T>(path: string): T[] => (existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as T) : [])
const readClosed = () => {
  const call = (path: string) => cmd(['gh', 'api', path])
  return closedFromApi(call(`repos/${repo}/actions/variables?per_page=1`), call(`repos/${repo}/actions/variables/${TREE_CLOSED_VAR}`))
}

// A hotfix has its own script (otto/mamoru#533): the train only hands it the arguments.
if (argv[0] === 'hotfix') {
  const r = Bun.spawnSync(['bun', join(import.meta.dir, 'hotfix.ts'), ...argv.slice(1)], { cwd: root, stdio: ['inherit', 'inherit', 'inherit'] })
  process.exit(r.exitCode ?? 1)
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

const append = (file: string, rec: object) => {
  mkdirSync(state, { recursive: true })
  appendFileSync(file, `${JSON.stringify(rec)}\n`)
}
const oneLine = (note: string | undefined) => (note ?? '').trim().length >= 10 && !/\n/.test(note!)
/** What lets a release through (a freeze, its cancellation, a withdrawal) is written only by the live lease holder
 * (MAMORU_COORD_AS or --as): the train's ticks hold the same lease, so such a write never lands between a tick's reads
 * and its action. An objection only stops things, so anyone may write one; the train reads them again before deploying. */
function assertLease(as?: string) {
  const r = Bun.spawnSync(['bun', 'scripts/release/coord.ts', 'assert', ...(as ? ['--as', as] : [])], { cwd: root, stdout: 'pipe', stderr: 'pipe' })
  if (r.exitCode !== 0) throw new Error(`hold the coordinator lease first (bun run coord claim --as <you>): ${r.stderr.toString().trim()}`)
}

if (argv[0] === 'freeze') {
  const usage = 'usage: train freeze <full sha of what beta runs> --note "<who froze it, what was reverted>" | train freeze --cancel --note "<why>"'
  const a = parseArgs(argv.slice(1), { values: ['note', 'as'], flags: ['cancel'] })
  const note = a.values.note?.trim() ?? ''
  if (!oneLine(note)) throw new Error(usage)
  if (a.flags.has('cancel')) {
    if (a.positional.length > 0) throw new Error(usage)
    assertLease(a.values.as)
    append(freezeLog, { sha: '', at: new Date().toISOString(), note, cancel: true } satisfies FreezeRecord)
    note83(`freeze cancelled: ${note}. No candidate this week; beta follows main again.`)
    console.log('freeze cancelled')
    process.exit(0)
  }
  const sha = a.positional[0] ?? ''
  if (a.positional.length !== 1 || !SHA.test(sha)) throw new Error(usage)
  assertLease(a.values.as)
  // The candidate is what beta runs, nothing else: deploy:prod only ships the tip of beta.
  await fetchRefs(root, 'main', 'beta')
  const beta = await revParse(root, 'origin/beta')
  if (sha !== beta) throw new Error(`beta runs ${short(beta)}, not ${short(sha)}: revert on main and cut beta first, then freeze what beta runs`)
  append(freezeLog, { sha, at: new Date().toISOString(), note } satisfies FreezeRecord)
  note83(`frozen: candidate ${short(sha)} (${note}). Beta holds it; it ships in ${windowText(PROD_WINDOW)} if nothing is objected. Merges after this wait for next week unless frozen again.`)
  console.log(`frozen ${short(sha)}`)
  process.exit(0)
}

if (argv[0] === 'object') {
  const a = parseArgs(argv.slice(1), { values: ['note', 'as'], flags: ['withdraw'] })
  const pr = Number(a.positional[0])
  const note = a.values.note?.trim() ?? ''
  if (a.positional.length !== 1 || !/^[1-9]\d*$/.test(a.positional[0]!) || !oneLine(note))
    throw new Error('usage: train object <pr number> --note "<what fails, where, who saw it>" [--withdraw]')
  const withdrawn = a.flags.has('withdraw')
  if (withdrawn) assertLease(a.values.as)
  append(objectionLog, { pr, at: new Date().toISOString(), note, ...(withdrawn ? { withdrawn: true } : {}) } satisfies Objection)
  note83(withdrawn ? `objection to #${pr} withdrawn: ${note}` : `objection to #${pr}: ${note}. It stops the candidate until it is reverted and withdrawn.`)
  console.log(withdrawn ? `withdrawn #${pr}` : `objected #${pr}`)
  process.exit(0)
}

/** The open objections, each marked with whether its pull request is in what `beta` runs (its merge commit is an
 * ancestor). A pull request GitHub cannot answer for stops the train: unknown is not "not in beta". */
async function readObjections(beta: string): Promise<Objection[]> {
  const open = openObjections(readJsonl<Objection>(objectionLog))
  const out: Objection[] = []
  for (const o of open.values()) {
    const v = JSON.parse(gh(['pr', 'view', String(o.pr), '-R', repo, '--json', 'state,mergeCommit'])) as { state: string; mergeCommit: { oid: string } | null }
    let inBeta = false
    if (v.state === 'MERGED' && v.mergeCommit) {
      // 0 = an ancestor, 1 = not one; anything else (an object missing from this clone, a bad sha) is an error, never
      // "not in beta": the train stops on it.
      const code = (await $`git merge-base --is-ancestor ${v.mergeCommit.oid} ${beta}`.cwd(root).quiet().nothrow()).exitCode
      if (code !== 0 && code !== 1) throw new Error(`cannot tell whether objected #${o.pr} (${short(v.mergeCommit.oid)}) is in beta: git merge-base exit ${code}`)
      inBeta = code === 0
    }
    out.push({ ...o, inBeta })
  }
  return out
}

// ---- with --apply, the lease first: everything below is read while holding it, so nothing changes under the decision.
// With the lease held by someone else, tick() still runs up to decide(): fetches and reads only, no write, no command.
const as = `timer-train-${process.pid}-${Date.now().toString(36)}`
const coord = (args: string[]) => Bun.spawnSync(['bun', 'scripts/release/coord.ts', ...args], { cwd: root, stdout: 'pipe', stderr: 'inherit' })
// A lease held by someone else: the train still decides (read-only) and, when it has something to do, says so once on
// #83 instead of waiting in silence behind an idle session (#524).
let heldBy = ''
if (apply) {
  const status = coord(['status']).stdout.toString().trim()
  if (!/^free\b/.test(status)) {
    console.log(`lease not free (${status}); the train only reports.`)
    heldBy = status
  }
  // claim refuses a live lease held by someone else, so two runs that both saw it free cannot both hold it. Quiet: the
  // train announces what it does, not each tick's lease (#524).
  else if (coord(['claim', '--as', as, '--note', 'release train tick', '--quiet']).exitCode !== 0) process.exit(1)
}
const run = (args: string[]) => Bun.spawnSync(args, { cwd: root, stdout: 'inherit', stderr: 'inherit', env: { ...process.env, MAMORU_COORD_AS: as } }).exitCode

let code = 0
try {
  code = await tick()
} catch (err) {
  console.error(`train: ${err instanceof Error ? err.message : err}`)
  code = 1
} finally {
  if (apply && !heldBy) coord(['release', '--as', as, '--quiet'])
}
process.exit(code)

async function tick(): Promise<number> {
  await fetchRefs(root, 'main', 'beta')
  const main = await revParse(root, 'origin/main')
  const beta = await revParse(root, 'origin/beta')
  const records = await readReleaseLog()
  const prod = prodSha(records)
  // Production runs a hotfix: is its pull request in what beta runs? Unknown is an error, never "yes" or "no".
  const prodRec = records.filter((r) => r.env === 'prod' && r.sha === prod && r.smokeOk && !r.rolledBack).sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0]
  let prodHotfixInBeta: boolean | undefined
  if (prodRec?.hotfixPr !== undefined) {
    const v = JSON.parse(gh(['pr', 'view', String(prodRec.hotfixPr), '-R', repo, '--json', 'mergeCommit'])) as { mergeCommit: { oid: string } | null }
    if (!v.mergeCommit) throw new Error(`hotfix #${prodRec.hotfixPr} has no merge commit on GitHub`)
    const code = (await $`git merge-base --is-ancestor ${v.mergeCommit.oid} ${beta}`.cwd(root).quiet().nothrow()).exitCode
    if (code !== 0 && code !== 1) throw new Error(`cannot tell whether hotfix #${prodRec.hotfixPr} is in beta: git merge-base exit ${code}`)
    prodHotfixInBeta = code === 0
  }

  /** Files, merged pull requests, and the commits that belong to no pull request merged into main. */
  async function batch(from: string, to: string): Promise<Batch> {
    if (from === to) return { files: [], prs: [], unmapped: [] }
    const files = (await $`git diff --name-only ${from} ${to}`.cwd(root).quiet().text()).split('\n').filter(Boolean)
    const commits = (await $`git rev-list ${`${from}..${to}`}`.cwd(root).quiet().text()).split('\n').filter(Boolean)
    const numbers = new Set<number>()
    const unmapped: string[] = []
    for (const c of commits) {
      const prs = (JSON.parse(gh(['api', `repos/${repo}/commits/${c}/pulls`])) as { number: number; merged_at: string | null; base: { ref: string } }[]).filter(
        (p) => p.merged_at && p.base.ref === 'main',
      )
      if (prs.length === 0) unmapped.push(c)
      for (const p of prs) numbers.add(p.number)
    }
    const prs = [...numbers].map((n) => {
      const v = JSON.parse(gh(['pr', 'view', String(n), '-R', repo, '--json', 'number,labels,body'])) as { number: number; labels: { name: string }[]; body: string }
      return { number: v.number, labels: v.labels.map((l) => l.name), body: v.body }
    })
    return { files, prs, unmapped }
  }
  const ciGreen = (sha: string) =>
    (JSON.parse(gh(['api', `repos/${repo}/commits/${sha}/check-runs?per_page=100`])) as { check_runs: { name: string; status: string; conclusion: string | null }[] }).check_runs.some(
      (c) => c.name === 'check' && c.status === 'completed' && c.conclusion === 'success',
    )

  const input: TrainInput = {
    now: new Date(),
    main,
    beta,
    records,
    closed: readClosed(),
    ship: prod ? await batch(prod, beta) : { files: [], prs: [], unmapped: [] },
    next: await batch(beta, main),
    gos: readJsonl<GoRecord>(goLog),
    freezes: readJsonl<FreezeRecord>(freezeLog),
    objections: await readObjections(beta),
    mainCiGreen: main === beta ? true : ciGreen(main),
    ...(prodHotfixInBeta !== undefined ? { prodHotfixInBeta } : {}),
    live: { prod: await currentVersionId(appDir, ''), beta: await currentVersionId(appDir, 'beta') },
    ...(existsSync(watchMarker) ? { pendingWatch: JSON.parse(readFileSync(watchMarker, 'utf8')) as { sha: string; at: string } } : {}),
  }
  const action = decide(input)
  console.log(`main ${short(main)} · beta ${short(beta)} · prod ${prod ? short(prod) : '?'}`)
  console.log(`${action.kind}${'sha' in action ? ` ${short(action.sha)}` : ''}: ${action.reason}`)
  if (heldBy && action.kind !== 'wait') {
    askOnce(`held ${heldBy.split(' since')[0]} ${action.kind} ${'sha' in action ? action.sha : beta}`, `would ${action.kind}${'sha' in action ? ` ${short(action.sha)}` : ''} (${action.reason}) but the lease is ${heldBy}`)
    return 0
  }
  if (!apply || action.kind === 'wait') return 0

  if (action.kind === 'coordinator') {
    askOnce(`${beta} ${main} ${action.reason}`, `needs a coordinator: ${action.reason}`)
    return 0
  }

  if (action.kind === 'cut') {
    // A freeze written since the reads holds beta: nothing is cut over it.
    if (candidate(readJsonl<FreezeRecord>(freezeLog), await readReleaseLog())) {
      console.log('a freeze was recorded meanwhile; not cutting')
      return 0
    }
    // GitHub refuses the push unless it fast-forwards beta and CI passed on the sha; deploy:beta refuses if beta moved.
    if (run(['git', 'push', 'origin', `${action.sha}:refs/heads/beta`]) !== 0) throw new Error(`push of ${short(action.sha)} to beta refused`)
    if (run(['bun', 'scripts/release/deploy-beta.ts', action.sha]) !== 0) throw new Error(`deploy:beta of ${short(action.sha)} failed (its output has the rollback command)`)
    note83(`beta cut at ${short(action.sha)} (${action.reason}); soak starts now`)
    return 0
  }

  return await promote(action, input)
}

async function promote(action: Extract<ReturnType<typeof decide>, { kind: 'promote' }>, input: TrainInput): Promise<number> {
  // Health right before: beta answers now, and its Worker errors since its soak began are no worse than the day before.
  const smoke = await smokeTest('https://beta.mamoru.lol', { expectBetaBadge: true })
  // An analytics read that fails is not a pass either; it waits like a bad reading, with one note per sha.
  const errs = await errorsSince('mamoru-app-beta', new Date(Date.now() - action.soakedHours * 3_600_000), new Date()).catch((err: unknown) => ({
    ok: false as const,
    detail: `unreadable: ${err instanceof Error ? err.message : err}`,
  }))
  if (!smoke.ok || !errs.ok) {
    const why = [!smoke.ok ? `beta smoke test fails (${smoke.checks.filter((c) => !c.ok).map((c) => c.name).join(', ')})` : '', !errs.ok ? `beta errors: ${errs.detail}` : ''].filter(Boolean).join('; ')
    // Once per sha and kind of failure, like the coordinator ask: a note every tick would bury the ones that matter.
    const kind = `${!smoke.ok ? 'smoke' : ''}${!errs.ok ? (/no requests/.test(errs.detail) ? 'no-traffic' : /^unreadable/.test(errs.detail) ? 'unreadable' : 'errors') : ''}`
    askOnce(`not-promoting ${action.sha} ${kind}`, `not promoting ${short(action.sha)}: ${why}`)
    console.error(`not promoting: ${why}`)
    return 1
  }
  // The queue may have closed while the state was read and beta checked.
  const closed = readClosed()
  if (closed) {
    console.log(`queue closed meanwhile: ${closed.reason}`)
    return 0
  }

  // Last look before deploying, at what may have changed since the reads: the freeze (cancelled or replaced), the
  // objections, and the clock (the window, with room for the deploy to finish inside it).
  const still = candidate(readJsonl<FreezeRecord>(freezeLog), await readReleaseLog())
  const objectedNow = (await readObjections(action.sha)).filter((o) => o.inBeta || input.ship.prs.some((p) => p.number === o.pr))
  const stop =
    still?.sha !== action.sha ? 'the freeze changed since the decision'
    : objectedNow.length > 0 ? `objected meanwhile: ${objectedNow.map((o) => `#${o.pr}`).join(' ')}`
    : !mayStartDeploy(new Date(), input.window ?? PROD_WINDOW) ? `too close to the end of the window (${windowText(input.window ?? PROD_WINDOW)})`
    : ''
  if (stop) {
    askOnce(`stopped ${action.sha} ${stop}`, `not promoting ${short(action.sha)}: ${stop}`)
    return 0
  }
  mkdirSync(state, { recursive: true })
  writeFileSync(watchMarker, JSON.stringify({ sha: action.sha, at: new Date().toISOString() }))
  const args = [action.sha, `--min-soak-hours=${action.minSoakHours}`, '--auto-rollback', `--decided-by=${action.reason}`]
  const deployed0 = run(['bun', 'scripts/release/deploy-prod.ts', ...args])
  if (deployed0 !== 0) {
    // Exit 3 is deploy-prod's own word that it refused before `wrangler deploy` started (a refusal, a flaky check, a
    // read): production untouched, no queue close, one note, the next tick tries again (#524). It is not inferred from
    // version ids or the log. Any other exit, a rolled-back deploy included, closes the queue and a person looks first.
    if (deployed0 === REFUSED_BEFORE_DEPLOY) {
      rmSync(watchMarker, { force: true })
      askOnce(`refused ${action.sha}`, `deploy:prod of ${short(action.sha)} stopped before deploying; production untouched, the next tick tries again. Its output is in the tick's journal.`)
      return 0
    }
    await closeQueue(`production deploy of ${short(action.sha)} failed its smoke test or did not finish`)
    throw new Error('deploy:prod failed; the watch marker stays until a person checks production')
  }
  const deployed = (await readReleaseLog()).filter((r) => r.env === 'prod' && r.sha === action.sha).at(-1)
  if (!deployed || deployed.rolledBack || !deployed.smokeOk) {
    await closeQueue(`production deploy of ${short(action.sha)} has no good record in the release log`)
    throw new Error('no good release record after deploy:prod; the watch marker stays')
  }
  note83(`production now runs ${short(action.sha)} (${action.reason}); version ${deployed.versionId}; watching 10 min`)

  // Watch: three smoke tests over ten minutes, then production's errors since the deploy against the day before.
  let failed = ''
  for (let i = 0; i < 3 && !failed; i++) {
    await Bun.sleep(200_000)
    const s = await smokeTest('https://app.mamoru.lol').catch(() => ({ ok: false, checks: [] }))
    if (!s.ok) failed = `prod smoke test failed ${(i + 1) * 200} s after deploy`
  }
  if (!failed) {
    // An analytics read that fails is a failed watch, not a pass. No requests at all is read again once two minutes
    // later (analytics lag behind on a quiet hour) before it counts as a failure.
    const read = () => errorsSince('mamoru-app', new Date(deployed.at), new Date()).catch((err: unknown) => ({ ok: false, detail: `unreadable: ${err instanceof Error ? err.message : err}` }))
    let e = await read()
    if (!e.ok && /no requests/.test(e.detail)) {
      await Bun.sleep(120_000)
      e = await read()
    }
    // An answer that cannot be read says nothing about production: read again for up to five minutes before it counts,
    // so a Cloudflare analytics outage does not roll back a good release (#524).
    for (let i = 0; i < 5 && !e.ok && /^unreadable/.test(e.detail); i++) {
      await Bun.sleep(60_000)
      e = await read()
    }
    if (!e.ok) failed = `prod errors after deploy: ${e.detail}`
  }

  if (failed) {
    // 1. The log says first that this release is not good, so no later run builds on it. A failed write does not stop
    // the rollback: the watch marker still blocks the train, and the note says the log is behind.
    let logged = ''
    try {
      await appendReleaseLog({ ...deployed, smokeOk: false, rolledBack: true, at: new Date().toISOString() })
    } catch (err) {
      logged = ` The release log could not be written (${err instanceof Error ? err.message : err}): add the failure record by hand.`
    }
    // 2. Roll back, and check what Cloudflare runs afterwards.
    let restored = false
    try {
      await rollback(appDir, '', deployed.previousVersionId, `train watch: ${failed}`.slice(0, 100))
      restored = (await currentVersionId(appDir, '')) === deployed.previousVersionId
    } catch (err) {
      console.error(`rollback failed: ${err instanceof Error ? err.message : err}`)
    }
    // 3. Close the queue. 4. Say what happened.
    await closeQueue(`${restored ? 'rolled back' : 'ROLLBACK FAILED for'} ${short(action.sha)}: ${failed}`)
    note83(
      restored
        ? `rolled back production to ${deployed.previousVersionId} (${failed}).${logged}`
        : `ROLLBACK FAILED: production may still run ${deployed.versionId} (${short(action.sha)}). Roll back by hand: (cd apps/mamoru-app && bunx wrangler rollback --env '' ${deployed.previousVersionId}). ${failed}.${logged}`,
    )
    if (restored && !logged) rmSync(watchMarker, { force: true })
    throw new Error(failed)
  }
  rmSync(watchMarker, { force: true })

  // Tag and publish the release after the watch (deploy:prod only prints the commands); a failure here leaves production
  // as it is and says so.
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
  return 0
}

async function token(): Promise<string> {
  if (process.env.CLOUDFLARE_API_TOKEN) return process.env.CLOUDFLARE_API_TOKEN
  const t = tokenFromWranglerOutput(await $`bunx wrangler auth token`.cwd(appDir).quiet().text())
  if (!t) throw new Error('could not read a Cloudflare token from `wrangler auth token`')
  return t
}
async function errorsSince(script: string, since: Date, until: Date) {
  const accountId = /"account_id"\s*:\s*"([0-9a-f]{32})"/.exec(readFileSync(join(appDir, 'wrangler.jsonc'), 'utf8'))?.[1]
  if (!accountId) throw new Error('no account_id in apps/mamoru-app/wrangler.jsonc')
  const t = await token()
  const window = await workerCounts({ accountId, script, since, until, token: t })
  const baseline = await workerCounts({ accountId, script, since: new Date(since.getTime() - 24 * 3_600_000), until: since, token: t })
  return errorsHealthy(window, baseline)
}

/** Closes the queue and checks it is closed; says so loudly when it is not. */
async function closeQueue(reason: string): Promise<boolean> {
  const set = cmd(['gh', 'variable', 'set', TREE_CLOSED_VAR, '-R', repo, '--body', reason])
  let closed = false
  try {
    closed = set.ok && !!readClosed()
  } catch {}
  // The note says how to reopen: nothing reopens the queue on its own (#524).
  const reopen = ` Nothing merges or ships until a person checks production and runs \`bun run queue open\`; if the train also says the watch marker stays, remove ${watchMarker} after checking.`
  note83(closed ? `queue closed: ${reason}.${reopen}` : `FAILED TO CLOSE THE QUEUE (${set.stderr.trim() || 'not closed on re-read'}). Close it by hand: bun run queue close --reason "${reason}"`)
  return closed
}
