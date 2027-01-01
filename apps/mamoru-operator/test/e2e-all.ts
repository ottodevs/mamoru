// Runs every e2e-*.ts one after the other, each under a timeout, and prints a PASS/FAIL table. Exit 1 when any fails.
// Needs foundry on PATH. Forks read E2E_RPC_URL (Base), E2E_L1_RPC_URL (Ethereum) and E2E_MONAD_RPC_URL, which have no default (unset, a script stops and names it), never the
// live operator's providers: every script runs without its variables (otto/mamoru#450, e2e-env.ts). E2E_TIMEOUT_S: per
// script (default 900; e2e-sets.ts raises it for a known slow one). E2E_JOBS: scripts run at once (default 1; the smoke
// set defaults to 2). Each script picks free ports and its own forks, so they do not share state.
// Usage: bun run e2e:all [name ...]   (names without the e2e- prefix, e.g. fork v4)
//        bun run e2e:smoke [--policy]  (the set a pull request needs, otto/mamoru#477; --policy adds the policy move)
import { spawn } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { clearProductionEnv } from './e2e-env.ts'
import { QUARANTINE, type SetName, scriptsOf, TIMEOUT_S } from './e2e-sets.ts'

const root = join(import.meta.dir, '../../..')
const timeoutS = Number(process.env.E2E_TIMEOUT_S ?? 900)
const logDir = process.env.E2E_LOG_DIR ?? join(process.env.TMPDIR ?? '/tmp', `mamoru-e2e-all-${Date.now()}`)
mkdirSync(logDir, { recursive: true })
// otto/mamoru#450: a shell that sourced the live operator's env passes none of it on.
const scriptEnv = { ...process.env }
clearProductionEnv(scriptEnv)
for (const v of ['E2E_RPC_URL', 'E2E_L1_RPC_URL']) if (!process.env[v]) console.log(`${v} is not set: the scripts that fork that chain stop and name it`)

const NOT_SCRIPTS = new Set(['e2e-client.ts', 'e2e-all.ts', 'e2e-env.ts', 'e2e-sets.ts'])
const args = process.argv.slice(2)
const set: SetName | undefined = args.includes('--smoke') ? (args.includes('--policy') ? 'smoke+policy' : 'smoke') : undefined
if (!set && args.includes('--policy')) throw new Error('--policy goes with --smoke')
const named = args.filter((a) => !a.startsWith('--'))
if (set && named.length > 0) throw new Error('--smoke runs its own set; name no scripts with it')
const wanted = set ? scriptsOf(set) : named
const available = readdirSync(import.meta.dir).filter((f) => /^e2e-.+\.ts$/.test(f) && !f.endsWith('.test.ts') && !NOT_SCRIPTS.has(f))
const missing = wanted.filter((n) => !available.includes(`e2e-${n}.ts`))
if (missing.length > 0) throw new Error(`no such e2e script: ${missing.join(', ')}`)
const scripts = available.filter((f) => wanted.length === 0 || wanted.includes(f.slice(4, -3))).sort()
const jobsRaw = process.env.E2E_JOBS ?? (set ? '2' : '1')
if (!/^[1-9]\d*$/.test(jobsRaw.trim())) throw new Error(`E2E_JOBS must be a positive integer, got ${JSON.stringify(jobsRaw)}`)
const jobs = Number(jobsRaw.trim())
if (scripts.length === 0) throw new Error('no e2e script selected')

// e2e-v4 and e2e-v5 deploy MamoruActionPolicy from its forge artifact (gitignored, so a fresh worktree has none and they
// failed in 1 s, 4 Nov). Built here first: incremental, a fraction of a second when nothing changed, ~4 min from cold.
const NEEDS_POLICY_BUILD = new Set(['e2e-v4.ts', 'e2e-v5.ts'])
if (scripts.some((f) => NEEDS_POLICY_BUILD.has(f))) {
  const dir = join(root, 'contracts/action-policy')
  const run = (cmd: string[]) => {
    const r = Bun.spawnSync(cmd, { cwd: dir, stdout: 'inherit', stderr: 'inherit', env: process.env })
    if (r.exitCode !== 0) {
      console.error(`${cmd.join(' ')} failed in contracts/action-policy (exit ${r.exitCode}): foundry on PATH?`)
      process.exit(1)
    }
  }
  if (!existsSync(join(dir, 'lib/forge-std'))) run(['./install.sh'])
  run(['forge', 'build', '--silent'])
}

// A run stopped from outside (timeout wrapper, SIGTERM, Ctrl-C) must not leave the running scripts and their anvil forks
// behind: forward the signal to every running script's process group, SIGKILL them after a grace period, then exit.
const running = new Set<number>()
let stopped: number | undefined
const killRunning = (sig: NodeJS.Signals) => {
  for (const pgid of running) {
    try {
      process.kill(-pgid, sig)
    } catch {
      // already gone
    }
  }
}
for (const [sig, code] of [['SIGTERM', 143], ['SIGINT', 130]] as const) {
  process.on(sig, () => {
    console.error(`${sig}: stopping the running e2e scripts and their process groups`)
    stopped = code
    killRunning(sig)
    setTimeout(() => {
      killRunning('SIGKILL')
      process.exit(code)
    }, 5_000)
  })
}

type Row = { name: string; result: 'PASS' | 'FAIL' | 'TIMEOUT'; secs: number; log: string }
async function runOne(f: string): Promise<Row> {
  const name = f.slice(4, -3)
  const log = join(logDir, `${f.slice(0, -3)}.log`)
  const t0 = Date.now()
  // One descriptor for both streams, new each run; each script leads its own process group (`detached`: setsid on Linux
  // and macOS, no external binary), so a timeout stops its anvil and proxies too, not only the bun process.
  const fd = openSync(log, 'w')
  const proc = spawn('bun', [join('apps/mamoru-operator/test', f)], { cwd: root, stdio: ['ignore', fd, fd], env: { ...scriptEnv, FORK_CACHE_LABEL: process.env.FORK_CACHE_LABEL ?? name }, detached: true })
  if (proc.pid) running.add(proc.pid)
  const exited = new Promise<number | null>((resolve) => proc.on('exit', (c) => resolve(c)))
  const group = (sig: NodeJS.Signals) => {
    try {
      if (proc.pid) process.kill(-proc.pid, sig)
    } catch {
      // already gone
    }
  }
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    group('SIGTERM')
    setTimeout(() => group('SIGKILL'), 10_000).unref?.()
  }, (TIMEOUT_S[name] ?? timeoutS) * 1000)
  const code = await exited
  clearTimeout(timer)
  // Whatever the script left behind (an anvil it did not stop) goes with it.
  group('SIGKILL')
  if (proc.pid) running.delete(proc.pid)
  closeSync(fd)
  const row: Row = { name, result: timedOut ? 'TIMEOUT' : code === 0 ? 'PASS' : 'FAIL', secs: Math.round((Date.now() - t0) / 1000), log }
  console.log(`${row.result.padEnd(7)} ${f} (${row.secs}s)`)
  return row
}

const rows: Row[] = []
const queue = [...scripts]
await Promise.all(
  Array.from({ length: Math.min(jobs, queue.length) }, async () => {
    for (let f = queue.shift(); f && !stopped; f = queue.shift()) rows.push(await runOne(f))
  }),
)
rows.sort((a, b) => a.name.localeCompare(b.name))

if (stopped) process.exit(stopped)

const w = Math.max(6, ...rows.map((r) => r.name.length))
console.log(`\n${'script'.padEnd(w)}  result   secs  log`)
for (const r of rows) {
  const q = QUARANTINE[r.name] ? `  (quarantined: ${QUARANTINE[r.name]})` : ''
  console.log(`${r.name.padEnd(w)}  ${r.result.padEnd(7)}  ${String(r.secs).padStart(4)}  ${r.log}${q}`)
}
// Every selected script must have a row: a run that skipped some is not a pass, whatever the others did.
const bad = rows.filter((r) => r.result !== 'PASS')
if (rows.length !== scripts.length) {
  console.error(`only ${rows.length} of ${scripts.length} selected scripts ran`)
  process.exit(1)
}
// The last line is what a pull request pastes and the e2e rule reads (scripts/release/lib/e2e-rule.ts).
console.log(`\n${set ? `${set} ` : ''}${rows.length - bad.length}/${rows.length} passed`)
process.exit(bad.length === 0 ? 0 : 1)
