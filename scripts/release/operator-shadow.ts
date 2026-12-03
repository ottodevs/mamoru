#!/usr/bin/env bun
// `bun run operator:shadow <40-char sha> [--unit mamoru-operator|mamoru-operator-monad] [--minutes N] [--dry-run]` (N: 45 on
// Base, 90 on Monad by default) —
// otto/mamoru#523 phase 1. Runs a build of origin/main as a shadow beside the live operator of that unit: its own
// detached worktree, its own state dir seeded from a copy of the live one, its own port on loopback, and
// MAMORU_OPERATOR_SHADOW=1, under which it decides and never sends (apps/mamoru-operator/src/shadow.ts). After the run
// it compares the two decision logs over the same window (lib/shadow-compare.ts), keeps the verdict under
// ~/.local/state/mamoru-operator/shadow/ and writes one line on otto/mamoru#83.
//
// No coordinator lease: nothing live is moved. The live unit is never started, stopped or restarted; its state dir and
// env file are only read. The shadow runs as its own transient unit (`mamoru-operator-shadow-<unit>-<sha7>`) with
// RuntimeMaxSec, so systemd stops it even if this script dies. Phase 2 (a redeploy decided by the verdict) is not here.
import { $ } from 'bun'
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { metricsSignature } from '../../packages/operator-auth/src/index.ts'
import { fetchRefs, isAncestor } from './lib/git.ts'
import { signedOk, unitEnvironment, unitTarget } from './lib/operator.ts'
import { compareShadow, parseDecisionLog, shadowErrorsIn, type DecisionRecord } from './lib/shadow-compare.ts'
import { liveStateDirOf, parseShadowArgs, shadowEnv, shadowNames, stateCopyable } from './lib/shadow-run.ts'

const HOME = process.env.HOME!
const root = new URL('../../', import.meta.url).pathname
function refuse(why: string): never {
  console.error(`refusing: ${why}`)
  process.exit(1)
}

const args = (() => {
  const a = parseShadowArgs(process.argv.slice(2))
  return typeof a === 'string' ? refuse(a) : a
})()
const names = shadowNames(args, HOME)

// The live unit's env file and state dir, found as operator:deploy finds them (otto/mamoru#241): from the unit itself.
const show = (p: string) => {
  const r = Bun.spawnSync(['systemctl', '--user', 'show', args.unit, '-p', p, '--value'], { stdout: 'pipe', stderr: 'pipe' })
  if (r.exitCode !== 0) refuse(`systemctl show ${args.unit} -p ${p} failed: ${r.stderr.toString().trim()}`)
  return r.stdout.toString().trim()
}
const readText = (path: string) => {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}
const unitEnvRaw = show('Environment')
const target = (() => {
  const t = unitTarget(args.unit, { workingDirectory: show('WorkingDirectory'), environment: unitEnvRaw, envFileText: readText, realpath: (p) => realpathSync(p.replace(/^~(?=\/)/, HOME)) }, {}, `${HOME}/.config/mamoru-operator/env`)
  return typeof t === 'string' ? refuse(t) : t
})()
const unitEnv = unitEnvironment(unitEnvRaw)
const envText = readText(target.envFile) ?? refuse(`env file ${target.envFile} not readable`)
const liveStateDir = liveStateDirOf(unitEnv, envText, HOME)
if (!existsSync(join(liveStateDir, 'accounts.json'))) refuse(`${liveStateDir} has no accounts.json: is it ${args.unit}'s state dir?`)

// What may run: a commit of origin/main, signed by an allowed key (the rule operator:deploy applies).
await fetchRefs(root, 'main')
if (!(await isAncestor(root, args.sha, 'origin/main'))) refuse(`${args.sha.slice(0, 7)} is not a commit of origin/main`)
const sig = (await $`git -C ${root} log -1 --format=%G?%x09%GF ${args.sha}`.quiet().nothrow().text()).trim().split('\t')
if (!signedOk(sig[0] ?? '', sig[1] ?? '')) refuse(`${args.sha.slice(0, 7)} is not signed by an allowed key (git log --format=%G?%GF)`)

// One shadow per unit at a time: two would share the port and the counts.
const running = (await $`systemctl --user list-units --type=service --state=active,activating,deactivating --no-legend --plain ${`mamoru-operator-shadow-${args.unit}-*`}`.quiet().nothrow().text()).trim()
if (running) refuse(`a shadow of ${args.unit} already runs: ${running.split(/\s+/)[0]}`)
if (existsSync(names.worktree)) refuse(`${names.worktree} exists (a run that did not clean up?): git worktree unlock ${names.worktree} && git worktree remove ${names.worktree}`)

const env = shadowEnv(unitEnv, { envFile: target.envFile, liveStateDir, stateDir: names.stateDir, port: names.port, home: HOME, path: process.env.PATH ?? '' })
console.log(`shadow of ${args.unit} at ${args.sha.slice(0, 7)} for ${args.minutes} min`)
console.log(`  unit ${names.unitName} (RuntimeMaxSec ${names.runtimeMaxSec}), port ${names.port} on 127.0.0.1`)
console.log(`  worktree ${names.worktree}`)
console.log(`  state ${names.stateDir}, copied from ${liveStateDir} (read only)`)
console.log(`  env file ${target.envFile} (read by the shadow, never written); verdict ${names.verdictFile}`)
if (args.dryRun) {
  console.log('dry run: nothing started')
  process.exit(0)
}

/**
 * The live state copied file by file, counted only when nothing in it changed while it was copied (the same file list
 * with inode, mtime and size before and after: ops/standby/push-bundle.sh, otto/mamoru#480). Only reads the live dir.
 */
function copyLiveState(): void {
  const listing = (): string[] => {
    const out: string[] = []
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name)
        const rel = relative(liveStateDir, p)
        if (!stateCopyable(rel)) continue
        if (e.isDirectory()) walk(p)
        else if (e.isFile()) {
          const s = statSync(p)
          out.push(`${rel} ${s.ino} ${s.mtimeMs} ${s.size}`)
        }
      }
    }
    walk(liveStateDir)
    return out.sort()
  }
  for (let attempt = 1; attempt <= 5; attempt++) {
    rmSync(names.stateDir, { recursive: true, force: true })
    mkdirSync(names.stateDir, { recursive: true, mode: 0o700 })
    const before = listing()
    for (const line of before) {
      const rel = line.split(' ')[0]!
      const dest = join(names.stateDir, rel)
      mkdirSync(dirname(dest), { recursive: true, mode: 0o700 })
      copyFileSync(join(liveStateDir, rel), dest)
      chmodSync(dest, 0o600)
    }
    if (JSON.stringify(listing()) === JSON.stringify(before)) {
      for (const f of ['accounts.json', 'relayer.key']) if (!existsSync(join(names.stateDir, f))) throw new Error(`${f} missing from the copy`)
      if (attempt > 1) console.log(`state copied on try ${attempt}`)
      return
    }
  }
  throw new Error('the live state kept changing over 5 copies')
}

function readLog(dir: string): { records: DecisionRecord[]; bad: number; found: boolean } {
  let found = false
  const out: DecisionRecord[] = []
  let bad = 0
  for (const f of ['decisions.1.log', 'decisions.log']) {
    const text = readText(join(dir, f))
    if (text === null) continue
    found = true
    const p = parseDecisionLog(text)
    out.push(...p.records)
    bad += p.bad
  }
  return { records: out, bad, found }
}

async function shadowMetrics(): Promise<{ shadow?: boolean } | null> {
  try {
    const secret = envText.match(/^OPERATOR_SECRET=(.*)$/m)?.[1]?.replace(/^["']|["']$/g, '')
    if (!secret) return null
    const s = await metricsSignature(secret, 'GET', '/metrics', Math.floor(Date.now() / 60_000))
    const r = await fetch(`http://127.0.0.1:${names.port}/metrics`, { headers: { 'x-mamoru-sig': s }, signal: AbortSignal.timeout(5_000) })
    if (!r.ok) return null
    return ((await r.json()) as { operator?: { shadow?: boolean } }).operator ?? null
  } catch {
    return null
  }
}

const active = async () => (await $`systemctl --user show -p ActiveState --value ${names.unitName}`.quiet().nothrow().text()).trim() === 'active'
const stopUnit = async () => void (await $`systemctl --user stop ${names.unitName}`.quiet().nothrow())

let started = false
let invocation = ''
let outcome: string
try {
  await $`git -C ${root} worktree add --detach --lock --reason ${`operator:shadow ${args.unit} ${args.sha.slice(0, 7)}`} ${names.worktree} ${args.sha}`.quiet()
  await $`bun install --frozen-lockfile`.cwd(names.worktree).quiet()
  if (existsSync(names.stateDir) && lstatSync(names.stateDir).isSymbolicLink()) throw new Error(`${names.stateDir} is a symlink`)
  copyLiveState()
  const setenv = Object.entries(env).map(([k, v]) => `--setenv=${k}=${v}`)
  await $`systemd-run --user --quiet --collect --unit=${names.unitName} -p ${`RuntimeMaxSec=${names.runtimeMaxSec}`} --working-directory=${names.worktree} ${setenv} ${process.execPath} apps/mamoru-operator/src/main.ts`.quiet()
  started = true
  invocation = (await $`systemctl --user show -p InvocationID --value ${names.unitName}`.quiet().nothrow().text()).trim()
  // Booted means the signed /metrics answers and says it is a shadow; anything else stops it at once.
  const bootDeadline = Date.now() + 180_000
  let booted = false
  while (Date.now() < bootDeadline && (await active())) {
    const m = await shadowMetrics()
    if (m && m.shadow !== true) throw new Error(`/metrics on ${names.port} does not say shadow: stopped`)
    if (m) {
      booted = true
      break
    }
    await Bun.sleep(3_000)
  }
  if (!booted) throw new Error(`the shadow did not answer /metrics on ${names.port} within 180 s (journalctl --user _SYSTEMD_INVOCATION_ID=${invocation})`)
  const from = Date.now()
  console.log(`shadow up; comparing for ${args.minutes} min from ${new Date(from).toISOString()}`)
  const until = from + args.minutes * 60_000
  let died = false
  while (Date.now() < until) {
    await Bun.sleep(Math.min(30_000, Math.max(1_000, until - Date.now())))
    if (!(await active())) {
      died = true
      break
    }
  }
  const to = Date.now()
  await stopUnit()
  const journal = invocation ? await $`journalctl --user _SYSTEMD_INVOCATION_ID=${invocation} --no-pager -o cat`.quiet().nothrow().text() : ''
  const live = readLog(liveStateDir)
  const shadow = readLog(names.stateDir)
  const cmp = compareShadow(live.records, shadow.records, { from, to, shadowErrors: shadowErrorsIn(journal) })
  const notes = [...(died ? ['the shadow stopped before the end of the window'] : []), ...(live.found ? [] : [`${args.unit} writes no decision log (it runs a build from before #523)`]), ...(live.bad + shadow.bad ? [`${live.bad} live and ${shadow.bad} shadow lines not understood`] : [])]
  mkdirSync(dirname(names.verdictFile), { recursive: true })
  writeFileSync(names.verdictFile, `${JSON.stringify({ at: new Date().toISOString(), unit: args.unit, sha: args.sha, minutes: args.minutes, notes, ...cmp }, null, 1)}\n`)
  outcome = `${cmp.verdict} (${cmp.why}); pairs ${cmp.pairs}, same ${cmp.sameDecisionPct ?? '-'}%, same input different decision ${cmp.sameInputDifferentDecision}, excluded after a live op ${cmp.excludedAfterLiveOp.live}/${cmp.excludedAfterLiveOp.shadow}, proposals only live ${cmp.proposalOnlyLive.length} / shadow ${cmp.proposalOnlyShadow.length}, shadow errors ${cmp.shadowErrors}${notes.length ? `; ${notes.join('; ')}` : ''}`
  console.log(`verdict: ${outcome}`)
  console.log(`kept in ${names.verdictFile}`)
} catch (e) {
  outcome = `failed: ${String(e instanceof Error ? e.message : e).split('\n')[0]!.slice(0, 300)}`
  console.error(outcome)
} finally {
  if (started) await stopUnit()
  // Its own worktree only, by path (never `git worktree prune`), and its own state copy, which holds key copies.
  await $`git -C ${root} worktree unlock ${names.worktree}`.quiet().nothrow()
  await $`git -C ${root} worktree remove --force ${names.worktree}`.quiet().nothrow()
  rmSync(names.stateDir, { recursive: true, force: true })
}
const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ')
await $`tk comment forgejo:otto/mamoru#83 ${`${stamp} UTC [operator:shadow] ${args.unit} ${args.sha.slice(0, 7)} ${args.minutes} min: ${outcome}`}`.quiet().nothrow()
process.exit(outcome.startsWith('failed') ? 1 : 0)
