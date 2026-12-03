import { lstatSync, readdirSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve, sep } from 'node:path'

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
export function shadowBootRefusal(o: { stateDir: string; port: number; hostname: string; liveStateDirs: readonly string[] }): string | null {
  if (LIVE_PORTS.includes(o.port)) return `PORT ${o.port} is a live operator's port`
  if (o.hostname !== '127.0.0.1') return `a shadow listens on 127.0.0.1 only, not ${o.hostname}`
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
  const link = firstSymlink(mine)
  if (link) return `state dir ${o.stateDir} holds a symlink (${link}): a shadow's state is copies only`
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
