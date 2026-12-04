import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { parseState, type OperatorState } from './state.ts'

/**
 * otto/mamoru#523 phase 1: a shadow operator. A new build runs beside the live one on a copy of its state, decides
 * what the live one decides on the same chain, and never sends, signs for the chain, writes shared state or pages
 * anyone. Two operators on the same accounts must never both send (ops/standby/fence-watch.sh): the shadow holds the
 * live relayer key and session keys (they are in the copied state), so every way out is closed on its own, three
 * times over for transactions (each Relayer, the L1 bundler client, every RPC proxy), and the loops that would act
 * are not run at all. What it writes is its own state dir and its decision log.
 */
export const SHADOW_REFUSAL = 'SHADOW: this operator never sends'

/** The two live operators' ports (mamoru-operator on Base, mamoru-operator-monad): a shadow never takes either. */
export const LIVE_PORTS: readonly number[] = [8787, 8788]

/**
 * MAMORU_OPERATOR_SHADOW, read once at boot. `1` is a shadow; unset, empty or `0` is not. Any other value refuses the
 * boot: a typo meant as "shadow" must never start a live operator.
 */
export function shadowFromEnv(v: string | undefined): boolean {
  if (v === undefined || v === '' || v === '0') return false
  if (v === '1') return true
  throw new Error(`MAMORU_OPERATOR_SHADOW=${v} is neither 1 nor 0: refusing to boot`)
}

/**
 * The JSON-RPC methods a shadow refuses before any byte leaves: everything that sends (raw transactions, node-signed
 * ones, userOps, bundles, private and conditional sends) or asks a node to sign. A method that is not a string is
 * refused too: a shadow does not guess what an odd request is.
 */
const SEND_METHOD = /^(eth_send|eth_submit|eth_sign|personal_|wallet_|mev_|flashbots_|bundler_)/
export function shadowRefuses(method: unknown): boolean {
  return typeof method !== 'string' || SEND_METHOD.test(method)
}

/** Where every shadow state dir lives (operator-shadow.ts): a shadow's state dir must be inside it. */
export function shadowStateRoot(home = homedir()): string {
  return join(home, '.local/state/mamoru-operator-shadow')
}

/**
 * The write switches a shadow is started with (review of #482, P1 1). The runner gives the process MAMORU_LIVE=0 and an
 * empty MAMORU_CHAIN_WRITES, so a build that does not know MAMORU_OPERATOR_SHADOW is read only. A shadow decides as the
 * live operator would from MAMORU_SHADOW_LIVE and MAMORU_SHADOW_CHAIN_WRITES (names no older build reads), while every
 * send is refused; boot refuses a shadow whose own switches are on.
 */
export function shadowSwitches(env: Record<string, string | undefined>): { MAMORU_LIVE: string | undefined; MAMORU_CHAIN_WRITES: string | undefined } {
  return { MAMORU_LIVE: env.MAMORU_SHADOW_LIVE, MAMORU_CHAIN_WRITES: env.MAMORU_SHADOW_CHAIN_WRITES }
}

/** The state dirs of the live operators (their defaults, and MAMORU_OPERATOR_LIVE_STATE_DIR when the runner names it). */
export function liveStateDirs(env: Record<string, string | undefined>, home = homedir()): string[] {
  return [join(home, '.local/state/mamoru-operator'), join(home, '.local/state/mamoru-operator-monad'), ...(env.MAMORU_OPERATOR_LIVE_STATE_DIR ? [env.MAMORU_OPERATOR_LIVE_STATE_DIR] : [])]
}

function real(p: string): string {
  try {
    return realpathSync(p)
  } catch {
    return resolve(p)
  }
}

/** The first symlink under `dir` (depth-first, bounded), or null. */
function firstSymlink(dir: string, depth = 4): string | null {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isSymbolicLink()) return p
    if (e.isDirectory() && depth > 0) {
      const s = firstSymlink(p, depth - 1)
      if (s) return s
    }
  }
  return null
}

/**
 * Why a shadow may not boot with these settings, or null. Its state dir must be a real directory of its own: not a
 * live one, not inside one, not holding one, and with no symlink in it (a shadow's state is copies only, so a write can
 * never land in a live file). Its port is neither live port and its server listens on loopback only.
 */
export function shadowBootRefusal(o: {
  stateDir: string
  port: number
  hostname: string
  liveStateDirs: readonly string[]
  /** MAMORU_OPERATOR_STATE_DIR as given: a shadow never falls back to a default dir. */
  explicitStateDir: string | undefined
  /** shadowStateRoot(): the only place a shadow's state may be. */
  shadowRoot: string
  env: Record<string, string | undefined>
}): string | null {
  if (LIVE_PORTS.includes(o.port)) return `PORT ${o.port} is a live operator's port`
  if (o.hostname !== '127.0.0.1') return `a shadow listens on 127.0.0.1 only, not ${o.hostname}`
  if (o.env.MAMORU_LIVE !== '0') return `MAMORU_LIVE=${o.env.MAMORU_LIVE ?? '(unset)'}: a shadow runs with MAMORU_LIVE=0 (MAMORU_SHADOW_LIVE says what the live one runs with)`
  if ((o.env.MAMORU_CHAIN_WRITES ?? '').trim() !== '') return `MAMORU_CHAIN_WRITES=${o.env.MAMORU_CHAIN_WRITES}: a shadow runs with it empty (MAMORU_SHADOW_CHAIN_WRITES says what the live one runs with)`
  if (!o.explicitStateDir || resolve(o.explicitStateDir) !== resolve(o.stateDir)) return 'MAMORU_OPERATOR_STATE_DIR is not set: a shadow never uses a default state dir'
  let st
  try {
    st = lstatSync(o.stateDir)
  } catch {
    return `state dir ${o.stateDir} does not exist (a shadow runs on a copy of the live state)`
  }
  if (st.isSymbolicLink()) return `state dir ${o.stateDir} is a symlink`
  if (!st.isDirectory()) return `state dir ${o.stateDir} is not a directory`
  const mine = real(o.stateDir)
  for (const live of o.liveStateDirs.map(real)) {
    if (mine === live || mine.startsWith(live + sep) || live.startsWith(mine + sep)) return `state dir ${o.stateDir} is or overlaps the live state dir ${live}`
  }
  const root = real(o.shadowRoot)
  if (!mine.startsWith(root + sep)) return `state dir ${o.stateDir} is not under ${o.shadowRoot}`
  const link = firstSymlink(mine)
  if (link) return `state dir ${o.stateDir} holds a symlink (${link}): a shadow's state is copies only`
  // Review of #482, P1 1: a shadow signs with a key of its own, made at boot and never funded, never the live relayer's.
  if (existsSync(join(mine, 'relayer.key'))) return `state dir ${o.stateDir} holds relayer.key: a shadow makes its own unfunded relayer key`
  return null
}

/**
 * `[alert]` lines are forwarded to Mattermost from the live units' journals. A shadow's say `[shadow-alert]`, so
 * nothing it logs can page anyone even if its unit were ever read the same way.
 */
export function muteAlerts(c: Pick<Console, 'log' | 'error' | 'warn'> = console): void {
  for (const k of ['log', 'error', 'warn'] as const) {
    const orig = c[k].bind(c)
    c[k] = (...args: unknown[]) => orig(...args.map((a) => (typeof a === 'string' ? a.replaceAll('[alert]', '[shadow-alert]') : a)))
  }
}

/** How often a shadow takes the live operator's state file again. */
export const SHADOW_FOLLOW_MS = 5_000

export type FollowStats = {
  reloads: number
  /** Failed takes: the file could not be read, or (counted in parseFailures too) this build could not parse it. */
  failures: number
  /** Takes where the file was read and this build could not parse it: the build cannot load the live state. */
  parseFailures: number
  /** The longest time between two good takes over the run (ms): how long the shadow decided on stale state at worst. */
  longestGapMs: number
  /** Failed reads since the last good one: above 0 at the end of a run, the shadow was deciding on stale state. */
  failingNow: number
  /** The last time the live state was taken (ISO). */
  lastAt: string | null
  lastError: string | null
}

/**
 * otto/mamoru#523, after the first Base run (3 Dec 2026, verdict insufficient): a shadow seeded once from a copy never
 * saw what the live operator did next. The live one harvested at 20:41; the shadow, still on the positions it was
 * copied with, kept proposing on them, and its own proposals (refused, never sent) left records the live state never
 * had. So the shadow follows the live state: every tick it takes the live `accounts.json` as its whole state again.
 * Every tick, not only when the file changed: whatever the shadow wrote into its state in between (a review writes its
 * account back after its awaits, possibly over a state taken mid-review) lasts one tick at most, and each account is
 * reviewed far less often than that (20 s on Base, 5 min on Monad), so every review starts on the live state.
 *
 * What it proves, then: the new build decides as the live one on the live state. What the new build itself would
 * write into its state (op records, holds) is replaced at once and is not compared.
 *
 * It only ever reads the live file (one read; the live operator writes it by rename, so a read is never half a file).
 * A read or parse that fails keeps the state it has, counted; the runner refuses an `agree` from a shadow that was
 * failing at the end or did not say how it followed.
 */
export class LiveStateFollower {
  readonly stats: FollowStats = { reloads: 0, failures: 0, parseFailures: 0, longestGapMs: 0, failingNow: 0, lastAt: null, lastError: null }
  /** The gap before the first good take counts from here: failures from the start are a gap like any other. */
  private readonly since: number

  constructor(
    private readonly store: { state: OperatorState },
    readonly liveFile: string,
    private readonly read: (p: string) => string = (p) => readFileSync(p, 'utf8'),
    private readonly now: () => Date = () => new Date(),
  ) {
    this.since = now().getTime()
  }

  /** One take of the live file. True when the state now is the live one. */
  tick(): boolean {
    let text: string
    try {
      text = this.read(this.liveFile)
    } catch (e) {
      return this.failed(e)
    }
    try {
      const next = parseState(text)
      if (!next || typeof next !== 'object' || Array.isArray(next) || typeof next.accounts !== 'object' || next.accounts === null) throw new Error('no accounts in the live state')
      this.store.state = next
    } catch (e) {
      this.stats.parseFailures++
      return this.failed(e)
    }
    const now = this.now()
    this.stats.longestGapMs = Math.max(this.stats.longestGapMs, now.getTime() - (this.stats.lastAt ? Date.parse(this.stats.lastAt) : this.since))
    this.stats.reloads++
    this.stats.failingNow = 0
    this.stats.lastAt = now.toISOString()
    return true
  }

  private failed(e: unknown): false {
    this.stats.failures++
    this.stats.failingNow++
    this.stats.lastError = String(e instanceof Error ? e.message : e).slice(0, 200)
    return false
  }
}

/**
 * The live state file a shadow follows: `accounts.json` in MAMORU_OPERATOR_LIVE_STATE_DIR, which the runner always
 * names. Unset, or the shadow's own state dir: refused, a shadow that does not follow the live state proves nothing.
 */
export function liveStateFileOf(env: Record<string, string | undefined>, stateDir: string): string | string[] {
  const dir = env.MAMORU_OPERATOR_LIVE_STATE_DIR
  if (!dir) return ['MAMORU_OPERATOR_LIVE_STATE_DIR is not set: a shadow follows the live state it was copied from']
  if (real(dir) === real(stateDir)) return [`MAMORU_OPERATOR_LIVE_STATE_DIR is the shadow's own state dir ${stateDir}`]
  return join(dir, 'accounts.json')
}
