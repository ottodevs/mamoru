// otto/mamoru#523: the pure rules of a shadow run (operator-shadow.ts), kept apart from the shell work so they can be tested.
import { envFileValue } from './operator.ts'

/** The live units a shadow may follow, and the port its shadow listens on (never a live one: shadow.ts LIVE_PORTS). */
// 8797 and 8798 were taken by long-running services on the release machine (mamoru-d1-ro, mamoru-lol hook); the runner
// also checks the port is free before it starts anything.
export const SHADOW_PORTS: Readonly<Record<string, number>> = { 'mamoru-operator': 18797, 'mamoru-operator-monad': 18798 }
export const DEFAULT_MINUTES = 45
/**
 * The default run per unit. Monad reviews every 5 min: 45 min gives each engine about 8 pairs once the shadow's first
 * reviews have spread out, so with the 5 live Monad engines of 3 Dec 2026 about 40 pairs, and under 30 with three engines
 * or a few reviews left out after live ops. 90 min (about 17 per engine) keeps 30 within reach. Base (20 s reviews) has
 * far more than enough in 45.
 */
export const DEFAULT_MINUTES_BY_UNIT: Readonly<Record<string, number>> = { 'mamoru-operator': DEFAULT_MINUTES, 'mamoru-operator-monad': 90 }
/** Past the run itself, how long the transient unit may live before systemd stops it (boot, and a runner that died). */
export const RUNTIME_SLACK_SEC = 300

export interface ShadowArgs {
  sha: string
  unit: string
  minutes: number
  dryRun: boolean
}

/** `<40-char sha> [--unit mamoru-operator|mamoru-operator-monad] [--minutes N] [--dry-run]`, or why not. Default N: DEFAULT_MINUTES_BY_UNIT. */
export function parseShadowArgs(argv: readonly string[]): ShadowArgs | string {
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
  if (unit !== undefined && !(unit in SHADOW_PORTS)) return `--unit ${unit}: a shadow follows mamoru-operator or mamoru-operator-monad only`
  const m = value('--minutes')
  if (m === null || (m !== undefined && !/^[1-9][0-9]*$/.test(m))) return '--minutes needs a whole number of minutes'
  const minutes = m === undefined ? DEFAULT_MINUTES_BY_UNIT[unit ?? 'mamoru-operator']! : Number(m)
  if (minutes < 5 || minutes > 240) return '--minutes is 5 to 240'
  const known = new Set(['--unit', '--minutes', '--dry-run', sha, ...(unit ? [unit] : []), ...(m ? [m] : [])])
  const stray = argv.find((a) => !known.has(a))
  if (stray !== undefined) return `unknown argument ${stray}`
  return { sha, unit: unit ?? 'mamoru-operator', minutes, dryRun: argv.includes('--dry-run') }
}

export interface ShadowNames {
  /** The transient systemd unit the shadow runs as. */
  unitName: string
  port: number
  /** Its own detached worktree of the sha. */
  worktree: string
  /** Its own state dir, seeded from a copy of the live one. */
  stateDir: string
  /** Where the verdict is kept. */
  verdictFile: string
  runtimeMaxSec: number
}

export function shadowNames(a: Pick<ShadowArgs, 'sha' | 'unit' | 'minutes'>, home: string): ShadowNames {
  return {
    unitName: `mamoru-operator-shadow-${a.unit}-${a.sha.slice(0, 7)}`,
    port: SHADOW_PORTS[a.unit]!,
    worktree: `${home}/.local/share/mamoru-operator-shadow/${a.sha}`,
    stateDir: `${home}/.local/state/mamoru-operator-shadow/${a.unit}-${a.sha.slice(0, 12)}`,
    verdictFile: `${home}/.local/state/mamoru-operator/shadow/${a.unit}-${a.sha}.json`,
    runtimeMaxSec: a.minutes * 60 + RUNTIME_SLACK_SEC,
  }
}

/** The live unit's state dir as its main.ts resolves it: the unit's Environment=, then its env file, then the default. */
export function liveStateDirOf(unitEnv: Record<string, string>, envFileText: string, home: string): string {
  const d = unitEnv.MAMORU_OPERATOR_STATE_DIR ?? envFileValue(envFileText, 'MAMORU_OPERATOR_STATE_DIR') ?? `${home}/.local/state/mamoru-operator`
  return d.replace(/^~(?=\/)/, home)
}

/**
 * Files of the live state a shadow is seeded with, by path relative to the state dir: everything but backups, logs (the
 * live decision log among them: a shadow's log must hold its own lines only), files being written (`*.tmp`), the
 * shadow verdicts kept under the Base state dir, and the relayer key.
 */
export function stateCopyable(rel: string): boolean {
  const name = rel.split('/').at(-1) ?? ''
  if (rel === 'shadow' || rel.startsWith('shadow/')) return false
  // Review of #482, P1 1: never the live relayer key; the shadow makes its own, unfunded (boot refuses a dir that has one).
  if (rel === 'relayer.key') return false
  return !name.includes('.bak') && !name.endsWith('.log') && !name.endsWith('.tmp')
}

/**
 * The shadow's environment, on top of what systemd gives every unit: the live unit's own Environment= entries (never a
 * secret: those stay in the env file, which the shadow reads and never writes), then what makes it a shadow. The
 * overrides come last, so nothing of the live unit's can undo them. Review of #482 (P1 1): the process gets MAMORU_LIVE=0
 * and an empty MAMORU_CHAIN_WRITES (empty, not unset: main.ts would fill an unset one from the env file), so even a build
 * that ignored MAMORU_OPERATOR_SHADOW would only read; the live operator's switches travel as MAMORU_SHADOW_LIVE and
 * MAMORU_SHADOW_CHAIN_WRITES, which only a shadow build reads. `liveSwitches`: the live unit's values (its Environment=,
 * else its env file); `relayer`: the live relayer's address, whose balance the shadow's engines read.
 */
export function shadowEnv(
  unitEnv: Record<string, string>,
  o: { envFile: string; liveStateDir: string; stateDir: string; port: number; home: string; path: string; liveSwitches: { live?: string; chainWrites?: string }; relayer: string },
): Record<string, string> {
  return {
    ...unitEnv,
    HOME: o.home,
    PATH: o.path,
    MAMORU_OPERATOR_ENV: o.envFile,
    MAMORU_OPERATOR_SHADOW: '1',
    MAMORU_OPERATOR_STATE_DIR: o.stateDir,
    MAMORU_OPERATOR_LIVE_STATE_DIR: o.liveStateDir,
    PORT: String(o.port),
    MAMORU_LIVE: '0',
    MAMORU_CHAIN_WRITES: '',
    MAMORU_SHADOW_LIVE: o.liveSwitches.live ?? '',
    MAMORU_SHADOW_CHAIN_WRITES: o.liveSwitches.chainWrites ?? '',
    MAMORU_SHADOW_RELAYER_ADDRESS: o.relayer,
  }
}

/** The line boot.ts must carry at a sha for it to run as a shadow (apps/mamoru-operator/src/boot.ts SHADOW_BOOT_MARKER). */
export const SHADOW_BOOT_MARKER_LINE = "export const SHADOW_BOOT_MARKER = 'otto/mamoru#523 shadow boot v3'"

/**
 * Review of #482, P1 1: a build from before shadow mode ignores MAMORU_OPERATOR_SHADOW. A sha runs as a shadow only when
 * it has shadow.ts and its boot.ts carries the marker of the build that makes its own key, refuses its write switches
 * and (v3) follows the live state file while it runs.
 */
export function shadowSupported(hasShadowTs: boolean, bootTs: string | null): boolean {
  return hasShadowTs && bootTs !== null && bootTs.includes(SHADOW_BOOT_MARKER_LINE)
}

/**
 * Review of #482, P1 3: a shadow state dir is `<root>/<unit>-<sha12>` and nothing else, written in plain characters, so
 * the unit's ExecStopPost can delete it by its literal path. Anything else is refused.
 */
export function shadowStateDirOk(dir: string, root: string): boolean {
  if (!/^\/[A-Za-z0-9/._-]+$/.test(root) || root.includes('..') || !dir.startsWith(`${root}/`)) return false
  return /^mamoru-operator(-monad)?-[0-9a-f]{12}$/.test(dir.slice(root.length + 1))
}

/**
 * The shadow state dirs a run may delete before it starts: every `<unit>-<sha12>` under the root whose transient unit is
 * not running (a run that died). `active`: the names of the shadow units running now.
 */
export function staleShadowDirs(entries: readonly string[], active: ReadonlySet<string>): string[] {
  return entries.filter((e) => {
    const m = /^(mamoru-operator(?:-monad)?)-([0-9a-f]{12})$/.exec(e)
    return !!m && !active.has(`mamoru-operator-shadow-${m[1]}-${m[2]!.slice(0, 7)}`)
  })
}
