#!/usr/bin/env bun
// `bun run operator:replay <40-char sha> [--unit mamoru-operator|mamoru-operator-monad] [--hours N] [--dry-run]` (N: 24) —
// otto/mamoru#523. Gives a candidate build's `decide` the very inputs the live operator of that unit decided on over the
// last N hours (its replay log, apps/mamoru-operator/src/replay-log.ts) and compares the decisions (lib/replay.ts).
// `decide` is pure: on the same input, any other decision is a change of the build. Minutes, not a 45-90 min shadow,
// and none of a shadow's timing noise. The shadow (operator:shadow) still shows whether the build boots and observes.
//
// Nothing live is touched: the live unit's state dir is only read; the candidate runs in its own detached worktree,
// only its `decide`, in a separate process (replay-worker.ts). The verdict is kept under
// ~/.local/state/mamoru-operator/replay/ and one line goes on otto/mamoru#83.
import { $ } from 'bun'
import { mkdirSync, realpathSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fetchRefs, isAncestor } from './lib/git.ts'
import { signedOk, unitEnvironment, unitTarget } from './lib/operator.ts'
import { liveStateDirOf, SHADOW_PORTS } from './lib/shadow-run.ts'

const HOME = process.env.HOME!
const root = new URL('../../', import.meta.url).pathname
function refuse(why: string): never {
  console.error(`refusing: ${why}`)
  process.exit(1)
}

/** `<sha> [--unit U] [--hours N] [--dry-run]`, or why not. */
export function parseReplayArgs(argv: readonly string[]): { sha: string; unit: string; hours: number; dryRun: boolean } | string {
  const value = (flag: string): string | undefined | null => {
    const i = argv.indexOf(flag)
    if (i < 0) return undefined
    const v = argv[i + 1]
    return v && !v.startsWith('-') ? v : null
  }
  const shas = argv.filter((a) => /^[0-9a-f]{7,40}$/i.test(a))
  if (shas.length !== 1) return 'name exactly one commit'
  const sha = shas[0]!
  if (!/^[0-9a-f]{40}$/.test(sha)) return 'the sha is written in full, all 40 characters, lowercase'
  const unit = value('--unit')
  if (unit === null) return '--unit needs a unit name (mamoru-operator or mamoru-operator-monad)'
  if (unit !== undefined && !(unit in SHADOW_PORTS)) return `--unit ${unit}: mamoru-operator or mamoru-operator-monad only`
  const h = value('--hours')
  if (h === null || (h !== undefined && !/^[1-9][0-9]*$/.test(h))) return '--hours needs a whole number of hours'
  const hours = h === undefined ? 24 : Number(h)
  if (hours > 168) return '--hours is 1 to 168'
  const known = new Set(['--unit', '--hours', '--dry-run', sha, ...(unit ? [unit] : []), ...(h ? [h] : [])])
  const stray = argv.find((a) => !known.has(a))
  if (stray !== undefined) return `unknown argument ${stray}`
  return { sha, unit: unit ?? 'mamoru-operator', hours, dryRun: argv.includes('--dry-run') }
}

if (import.meta.main) {
  const args = (() => {
    const a = parseReplayArgs(process.argv.slice(2))
    return typeof a === 'string' ? refuse(a) : a
  })()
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
  const envText = readText(target.envFile) ?? refuse(`env file ${target.envFile} not readable`)
  const liveStateDir = liveStateDirOf(unitEnvironment(unitEnvRaw), envText, HOME)
  if (!existsSync(join(liveStateDir, 'replay.log'))) refuse(`${liveStateDir} has no replay.log: ${args.unit} runs a build from before the replay log (otto/mamoru#523)`)

  await fetchRefs(root, 'main')
  if (!(await isAncestor(root, args.sha, 'origin/main'))) refuse(`${args.sha.slice(0, 7)} is not a commit of origin/main`)
  const sig = (await $`git -C ${root} log -1 --format=%G?%x09%GF ${args.sha}`.quiet().nothrow().text()).trim().split('\t')
  if (!signedOk(sig[0] ?? '', sig[1] ?? '')) refuse(`${args.sha.slice(0, 7)} is not signed by an allowed key (git log --format=%G?%GF)`)

  const worktree = `${HOME}/.local/share/mamoru-operator-replay/${args.sha}`
  const verdictFile = `${HOME}/.local/state/mamoru-operator/replay/${args.unit}-${args.sha}.json`
  if (existsSync(worktree)) refuse(`${worktree} exists (a run that did not clean up?): git worktree unlock ${worktree} && git worktree remove ${worktree}`)
  const to = Date.now()
  const from = to - args.hours * 3_600_000
  console.log(`replay of ${args.unit}'s last ${args.hours} h on ${args.sha.slice(0, 7)}`)
  console.log(`  live state ${liveStateDir} (read only); worktree ${worktree}; verdict ${verdictFile}`)
  if (args.dryRun) {
    console.log('dry run: nothing started')
    process.exit(0)
  }

  const cleanUp = () => {
    Bun.spawnSync(['git', '-C', root, 'worktree', 'unlock', worktree])
    Bun.spawnSync(['git', '-C', root, 'worktree', 'remove', '--force', worktree])
  }
  for (const s of ['SIGINT', 'SIGTERM'] as const)
    process.on(s, () => {
      cleanUp()
      process.exit(130)
    })
  let outcome: string
  try {
    await $`git -C ${root} worktree add --detach --lock --reason ${`operator:replay ${args.unit} ${args.sha.slice(0, 7)}`} ${worktree} ${args.sha}`.quiet()
    await $`bun install --frozen-lockfile`.cwd(worktree).quiet()
    const r = Bun.spawnSync([process.execPath, join(root, 'scripts/release/replay-worker.ts'), worktree, liveStateDir, String(from), String(to)], { cwd: worktree, stdout: 'pipe', stderr: 'pipe' })
    if (r.exitCode !== 0) throw new Error(`replay worker exit ${r.exitCode}: ${r.stderr.toString().trim().split('\n').slice(-3).join(' | ')}`)
    const cmp = JSON.parse(r.stdout.toString()) as { found: boolean; bad: number; verdict: string; why: string; replayed: number; same: number; threw: number; noPolicy: number }
    const notes = [...(cmp.bad ? [`${cmp.bad} replay line(s) not understood`] : []), ...(cmp.noPolicy ? [`${cmp.noPolicy} input(s) without their policy`] : [])]
    mkdirSync(dirname(verdictFile), { recursive: true })
    writeFileSync(verdictFile, `${JSON.stringify({ at: new Date().toISOString(), unit: args.unit, sha: args.sha, hours: args.hours, notes, ...cmp }, null, 1)}\n`)
    outcome = `${cmp.verdict} (${cmp.why}); replayed ${cmp.replayed}, same ${cmp.same}, decide threw ${cmp.threw}${notes.length ? `; ${notes.join('; ')}` : ''}`
    console.log(`verdict: ${outcome}`)
    console.log(`kept in ${verdictFile}`)
  } catch (e) {
    outcome = `failed: ${String(e instanceof Error ? e.message : e).split('\n')[0]!.slice(0, 300)}`
    console.error(outcome)
  } finally {
    cleanUp()
  }
  const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ')
  await $`tk comment forgejo:otto/mamoru#83 ${`${stamp} UTC [operator:replay] ${args.unit} ${args.sha.slice(0, 7)} ${args.hours} h: ${outcome}`}`.quiet().nothrow()
  process.exit(outcome.startsWith('failed') ? 1 : 0)
}
