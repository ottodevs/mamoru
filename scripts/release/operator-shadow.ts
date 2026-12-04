#!/usr/bin/env bun
// `bun run operator:shadow <40-char sha> [--unit mamoru-operator|mamoru-operator-monad] [--minutes N] [--dry-run]` (N: 45 on
// Base, 90 on Monad by default) —
// otto/mamoru#523 phase 1. Runs a build of origin/main as a shadow beside the live operator of that unit: its own
// detached worktree, its own state dir seeded from a copy of the live one and re-read from the live state file whenever that changes (boot v3), its own port on loopback, and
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
import { envFileValue, signedOk, unitEnvironment, unitTarget } from './lib/operator.ts'
import { AFTER_LIVE_OP_MS_BY_UNIT, compareShadow, followGap, parseDecisionLog, shadowErrorsIn, type DecisionRecord, type FollowReport } from './lib/shadow-compare.ts'
import { liveStateDirOf, parseShadowArgs, shadowEnv, shadowNames, shadowStateDirOk, shadowSupported, staleShadowDirs, stateCopyable } from './lib/shadow-run.ts'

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
// Review of #482, P1 1: a build from before shadow mode (or before this version of it) would ignore MAMORU_OPERATOR_SHADOW.
const hasShadowTs = Bun.spawnSync(['git', '-C', root, 'cat-file', '-e', `${args.sha}:apps/mamoru-operator/src/shadow.ts`]).exitCode === 0
const bootAt = Bun.spawnSync(['git', '-C', root, 'show', `${args.sha}:apps/mamoru-operator/src/boot.ts`], { stdout: 'pipe', stderr: 'ignore' })
if (!shadowSupported(hasShadowTs, bootAt.exitCode === 0 ? bootAt.stdout.toString() : null)) refuse(`${args.sha.slice(0, 7)} has no shadow mode this runner can trust (shadow.ts and boot.ts SHADOW_BOOT_MARKER v2)`)
const shadowRoot = `${HOME}/.local/state/mamoru-operator-shadow`
// A port someone else listens on would fail the boot 180 s later, or worse answer /metrics for us: refuse at once.
try {
  Bun.listen({ hostname: '127.0.0.1', port: names.port, socket: { data() {} } }).stop(true)
} catch {
  refuse(`port ${names.port} on 127.0.0.1 is in use (ss -ltnp | grep :${names.port}): free it or change SHADOW_PORTS`)
}
if (!shadowStateDirOk(names.stateDir, shadowRoot)) refuse(`${names.stateDir} is not a shadow state dir under ${shadowRoot}`)
const rmBin = Bun.which('rm') ?? refuse('no rm on PATH for the unit to delete its state dir')
if (!/^\/[A-Za-z0-9/._-]+$/.test(rmBin)) refuse(`rm at ${rmBin}: not a plain absolute path`)

// The shadow units running now. One shadow per unit at a time: two would share the port and the counts.
const activeShadows = new Set(
  (await $`systemctl --user list-units --type=service --state=active,activating,deactivating --no-legend --plain ${'mamoru-operator-shadow-*'}`.quiet().nothrow().text())
    .split('\n')
    .map((l) => l.trim().split(/\s+/)[0]?.replace(/\.service$/, '') ?? '')
    .filter(Boolean),
)
// Shadow state (key copies) left by a run that died, even one killed before its unit existed: deleted before any
// refusal below, so a retry that refuses still removes them (#482 review r2). Only dirs whose unit no longer runs.
if (existsSync(shadowRoot)) {
  for (const d of staleShadowDirs(readdirSync(shadowRoot), activeShadows)) {
    const p = join(shadowRoot, d)
    if (!shadowStateDirOk(p, shadowRoot)) continue
    rmSync(p, { recursive: true, force: true })
    console.log(`removed ${p} (left by a run whose shadow no longer runs)`)
  }
}
const running = [...activeShadows].find((u) => u.startsWith(`mamoru-operator-shadow-${args.unit}-`) && !u.startsWith(`mamoru-operator-shadow-${args.unit}-monad`))
if (running) refuse(`a shadow of ${args.unit} already runs: ${running}`)
if (existsSync(names.worktree)) refuse(`${names.worktree} exists (a run that did not clean up?): git worktree unlock ${names.worktree} && git worktree remove ${names.worktree}`)

// The live relayer's address (its public /health), never its key: the shadow reads its balance and signs with a key of its own.
const liveRelayer = await (async () => {
  try {
    const r = await fetch(target.metricsUrl.replace(/\/metrics$/, '/health'), { signal: AbortSignal.timeout(5_000) })
    const a = ((await r.json()) as { relayer?: unknown }).relayer
    return typeof a === 'string' && /^0x[0-9a-fA-F]{40}$/.test(a) ? a : null
  } catch {
    return null
  }
})()
if (!liveRelayer) refuse(`${args.unit} did not say its relayer address on /health`)
const liveSwitches = { live: unitEnv.MAMORU_LIVE ?? envFileValue(envText, 'MAMORU_LIVE'), chainWrites: unitEnv.MAMORU_CHAIN_WRITES ?? envFileValue(envText, 'MAMORU_CHAIN_WRITES') }
const env = shadowEnv(unitEnv, { envFile: target.envFile, liveStateDir, stateDir: names.stateDir, port: names.port, home: HOME, path: process.env.PATH ?? '', liveSwitches, relayer: liveRelayer })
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
      if (!existsSync(join(names.stateDir, 'accounts.json'))) throw new Error('accounts.json missing from the copy')
      if (existsSync(join(names.stateDir, 'relayer.key'))) throw new Error('relayer.key in the copy')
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

async function shadowMetrics(): Promise<{ shadow?: boolean; shadowFollow?: FollowReport } | null> {
  try {
    const secret = envText.match(/^OPERATOR_SECRET=(.*)$/m)?.[1]?.replace(/^["']|["']$/g, '')
    if (!secret) return null
    const s = await metricsSignature(secret, 'GET', '/metrics', Math.floor(Date.now() / 60_000))
    const r = await fetch(`http://127.0.0.1:${names.port}/metrics`, { headers: { 'x-mamoru-sig': s }, signal: AbortSignal.timeout(5_000) })
    if (!r.ok) return null
    return ((await r.json()) as { operator?: { shadow?: boolean; shadowFollow?: FollowReport } }).operator ?? null
  } catch {
    return null
  }
}

const active = async () => (await $`systemctl --user show -p ActiveState --value ${names.unitName}`.quiet().nothrow().text()).trim() === 'active'
const stopUnit = async () => void (await $`systemctl --user stop ${names.unitName}`.quiet().nothrow())

let started = false
let invocation = ''
let outcome: string
/**
 * Review of #482, P1 3: the state copy holds the accounts' session keys. It goes with the run however the run ends: here,
 * on SIGINT/SIGTERM, by the unit's ExecStopPost (its literal path), and by the sweep at the start of the next run.
 */
function cleanUp(): void {
  if (started) Bun.spawnSync(['systemctl', '--user', 'stop', names.unitName])
  Bun.spawnSync(['git', '-C', root, 'worktree', 'unlock', names.worktree])
  Bun.spawnSync(['git', '-C', root, 'worktree', 'remove', '--force', names.worktree])
  rmSync(names.stateDir, { recursive: true, force: true })
}
for (const sig of ['SIGINT', 'SIGTERM'] as const)
  process.on(sig, () => {
    console.error(`${sig}: stopping the shadow and removing its worktree and state`)
    cleanUp()
    process.exit(130)
  })
try {
  await $`git -C ${root} worktree add --detach --lock --reason ${`operator:shadow ${args.unit} ${args.sha.slice(0, 7)}`} ${names.worktree} ${args.sha}`.quiet()
  await $`bun install --frozen-lockfile`.cwd(names.worktree).quiet()
  if (existsSync(names.stateDir) && lstatSync(names.stateDir).isSymbolicLink()) throw new Error(`${names.stateDir} is a symlink`)
  copyLiveState()
  const setenv = Object.entries(env).map(([k, v]) => `--setenv=${k}=${v}`)
  // ExecStopPost deletes the state copy by its literal path (checked above: under the shadow root, plain characters).
  await $`systemd-run --user --quiet --collect --unit=${names.unitName} -p ${`RuntimeMaxSec=${names.runtimeMaxSec}`} -p ${`ExecStopPost=${rmBin} -rf -- ${names.stateDir}`} --working-directory=${names.worktree} ${setenv} ${process.execPath} apps/mamoru-operator/src/main.ts`.quiet()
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
  // Boot v3: how the shadow took the live state. Not said, failing at the end, or stale: no `agree` (followGap).
  const follow = died ? null : ((await shadowMetrics())?.shadowFollow ?? null)
  // The shadow's decision log is read before the unit stops: its ExecStopPost deletes the whole state dir.
  const shadow = readLog(names.stateDir)
  // Kept beside the verdict (decision lines only: accounts, blocks, kinds, hashes; no key), so a comparison can be run
  // again on it after the state dir is gone.
  mkdirSync(dirname(names.verdictFile), { recursive: true })
  writeFileSync(names.verdictFile.replace(/\.json$/, '.decisions.log'), shadow.records.map((r) => JSON.stringify(r)).join('\n') + '\n', { mode: 0o600 })
  await stopUnit()
  const journal = invocation ? await $`journalctl --user _SYSTEMD_INVOCATION_ID=${invocation} --no-pager -o cat`.quiet().nothrow().text() : ''
  const live = readLog(liveStateDir)
  const cmp = compareShadow(live.records, shadow.records, { from, to, shadowErrors: shadowErrorsIn(journal), afterLiveOpMs: AFTER_LIVE_OP_MS_BY_UNIT[args.unit], followGap: followGap(follow, to) })
  const notes = [...(died ? ['the shadow stopped before the end of the window'] : []), ...(follow?.failures ? [`${follow.failures} failed read(s) of the live state over the run (last: ${follow.lastError})`] : []), 'compares decisions on the live state; the build\'s own state writes are replaced every 5 s and not compared', ...(live.found ? [] : [`${args.unit} writes no decision log (it runs a build from before #523)`]), ...(live.bad + shadow.bad ? [`${live.bad} live and ${shadow.bad} shadow lines not understood`] : [])]
  mkdirSync(dirname(names.verdictFile), { recursive: true })
  writeFileSync(names.verdictFile, `${JSON.stringify({ at: new Date().toISOString(), unit: args.unit, sha: args.sha, minutes: args.minutes, notes, follow, ...cmp }, null, 1)}\n`)
  outcome = `${cmp.verdict} (${cmp.why}); pairs ${cmp.pairs}, same ${cmp.sameDecisionPct ?? '-'}%, same input different decision ${cmp.sameInputDifferentDecision}, excluded after a live op ${cmp.excludedAfterLiveOp.live}/${cmp.excludedAfterLiveOp.shadow}, proposals only live ${cmp.proposalOnlyLive.length} / shadow ${cmp.proposalOnlyShadow.length}, shadow errors ${cmp.shadowErrors}${notes.length ? `; ${notes.join('; ')}` : ''}`
  console.log(`verdict: ${outcome}`)
  console.log(`kept in ${names.verdictFile}`)
} catch (e) {
  outcome = `failed: ${String(e instanceof Error ? e.message : e).split('\n')[0]!.slice(0, 300)}`
  console.error(outcome)
} finally {
  // Its own worktree only, by path (never `git worktree prune`), and its own state copy.
  cleanUp()
}
const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ')
await $`tk comment forgejo:otto/mamoru#83 ${`${stamp} UTC [operator:shadow] ${args.unit} ${args.sha.slice(0, 7)} ${args.minutes} min: ${outcome}`}`.quiet().nothrow()
process.exit(outcome.startsWith('failed') ? 1 : 0)
