// otto/mamoru#553 (spec 023): who may have the automatic stop, which one runs, and what a change of it does.
import { canonical } from './canonical.ts'
import type { PolicyVersion, Stop } from './types.ts'

export const STOP_BOUNDS = {
  // A floor under half of the high cuts nothing before the pools lost everything; one over 95 % leaves no room to be in them.
  stopFloorBps: { min: 5_000, max: 9_500 },
  stopMultiplier: { min: 1, max: 5 },
  stopDecayDays: { min: 1, max: 365 },
  // Unix seconds from 2026-01-01 to 2100-01-01: a value in ms is refused.
  stopRearmAt: { min: 1_767_225_600, max: 4_102_444_800 },
} as const

/**
 * SP-05: what the pools may hold over multiplier x (value - floor) before they are sold down to it: 1 / 0.95, so 2 is never
 * more than 2.11 at a read. It is also how far the share has to move to change, so a price at an edge does not flip it.
 */
export const STOP_SLACK_BPS = 500

/**
 * otto/mamoru#553 (spec 023 SP-01): whether a strategy may have the automatic stop. `refused`: never, whatever a setting
 * says. `admitted`: it has none of its own and the engine setting `stop` may give it one. A `Stop`: it has that one, unless
 * the setting says another or none.
 */
export type StopDeclaration = 'refused' | 'admitted' | Stop

/**
 * SP-01: the one place that says it, by strategy: the owner's `100% vault`, and the id of every policy an account can run.
 * One that is not here is refused, so a new strategy has a stop only once somebody wrote down that it may.
 */
export const STRATEGY_STOP: Readonly<Record<string, StopDeclaration>> = {
  // Nothing in the pools to take out.
  vault: 'refused',
  // The pools policies on one chain with a Stable bucket. v8 is the one accounts run today.
  'conservador-live-v2': 'admitted',
  'conservador-live-v4': 'admitted',
  'conservador-live-v5': 'admitted',
  'conservador-live-v8': 'admitted',
  // `70 / 30`: no setting sells the held bitcoin (spec 020 HB-06).
  'conservador-live-v9': 'refused',
  // Their Monad bucket would keep its weight under a stop, so the floor would not be one.
  'conservador-live-v6': 'refused',
  'conservador-live-v7': 'refused',
  'one-auth-v4': 'refused',
  // No target weights to lower, or no Stable bucket to go to.
  'conservador-v1': 'refused',
  'conservador-live-v1': 'refused',
  'live-wmon-usdc-monad-v6': 'refused',
  'one-auth-v4-remote': 'refused',
}

/** The fork twins of live policies: the only other ids that are one of the table. */
const FORK_TWINS: Readonly<Record<string, string>> = Object.fromEntries(['v4', 'v5', 'v6', 'v7', 'v8', 'v9'].map((v) => [`conservador-lab-${v}`, `conservador-live-${v}`]))

/**
 * Why there is no stop: nobody set one, the ops flag `automatic_stop` does not name the account, the strategy refuses it, the
 * owner's `vault`, a strategy nobody knows or listed, or numbers that are not right.
 */
export type StopOff = 'not-set' | 'not-named' | 'refused' | 'vault' | 'strategy-unknown' | 'strategy-unlisted' | 'damaged'
export type StopRule = { stop: Stop; off: null } | { stop: null; off: StopOff }

/** What is wrong with a stop's numbers, empty when nothing is. */
export function stopErrors(v: unknown): string[] {
  const errors: string[] = []
  const inRange = (field: string, n: unknown, b: { min: number; max: number }) => {
    if (typeof n !== 'number' || !Number.isInteger(n) || n < b.min || n > b.max) errors.push(`${field} must be a whole number from ${b.min} to ${b.max}`)
  }
  const x = v as Record<string, unknown>
  if (!v || typeof v !== 'object' || Array.isArray(v) || Object.keys(x).some((k) => !['floorBps', 'multiplier', 'reentry', 'rearmAt'].includes(k))) return ['stop must be null or { floorBps, multiplier, reentry, rearmAt? }']
  inRange('stop.floorBps', x.floorBps, STOP_BOUNDS.stopFloorBps)
  inRange('stop.multiplier', x.multiplier, STOP_BOUNDS.stopMultiplier)
  if (x.rearmAt !== undefined) inRange('stop.rearmAt', x.rearmAt, STOP_BOUNDS.stopRearmAt)
  const r = x.reentry as Record<string, unknown> | string | null | undefined
  if (r === 'hand' || r === 'ema') return errors
  if (!r || typeof r !== 'object' || Array.isArray(r) || Object.keys(r).some((k) => k !== 'decayDays')) errors.push("stop.reentry must be 'hand', 'ema' or { decayDays }")
  else inRange('stop.reentry.decayDays', r.decayDays, STOP_BOUNDS.stopDecayDays)
  return errors
}

/** SP-01: what the table says of the strategy `p` runs; undefined for one it does not have. The fork twin of a live policy is that policy. */
export function stopDeclarationOf(p: Pick<PolicyVersion, 'policyId' | 'strategy'>, table: Readonly<Record<string, StopDeclaration>> = STRATEGY_STOP): StopDeclaration | undefined {
  const id = p.strategy === 'vault' ? 'vault' : Object.hasOwn(FORK_TWINS, p.policyId) ? FORK_TWINS[p.policyId]! : p.policyId
  return Object.hasOwn(table, id) ? table[id] : undefined
}

/**
 * SP-02, SP-03: the stop `p` runs, or why it runs none: the only function that decides it, for every caller. The table says
 * whether there may be one, and nothing turns on what it refuses. Where there may be, the setting says which: its numbers, or
 * none for `null`; without a setting, the strategy's own. Numbers that are not right are no stop, wherever they come from. And
 * the one there would be runs only on an account that is `named` (the ops flag `automatic_stop`): no setting is enough alone.
 */
export function stopRuleOf(p: Pick<PolicyVersion, 'policyId' | 'strategy'>, setting: unknown, named: boolean, table: Readonly<Record<string, StopDeclaration>> = STRATEGY_STOP): StopRule {
  const none = (off: StopOff): StopRule => ({ stop: null, off })
  if (p.strategy === 'vault') return none('vault')
  if (p.strategy !== undefined) return none('strategy-unknown')
  const declared = stopDeclarationOf(p, table)
  if (declared === undefined) return none('strategy-unlisted')
  if (declared === 'refused') return none('refused')
  const rule = setting === undefined ? (declared === 'admitted' ? null : declared) : setting
  if (rule === null) return none('not-set')
  if (stopErrors(rule).length) return none('damaged')
  return named ? { stop: rule as Stop, off: null } : none('not-named')
}

const reentryWords = ({ reentry: r, floorBps }: Stop): string =>
  r === 'hand' ? 'only when somebody starts its high again' : r === 'ema' ? 'when every pool is back over its 7-day average' : `as its high comes down to the current value over ${r.decayDays} days. The floor comes down with it, so the older the high the less it sees of a fall: ${r.decayDays / 2} days after a high only half of one, and a fall that lasts or comes late can take more than ${(10_000 - floorBps) / 100}%`

/** SP-05: what a stop does and does not do, as numbers: `most` of the account in the pools at the high, and the fall of the pools between two reads that breaks the floor. */
export function stopReach(stop: Stop): { mostPct: number; underPct: number; gapPct: number } {
  const over = 10_000 / (10_000 - STOP_SLACK_BPS)
  return { mostPct: Math.min(100, ((10_000 - stop.floorBps) * stop.multiplier) / 100), underPct: (10_000 - stop.floorBps) / 100, gapPct: Math.floor(100 / (stop.multiplier * over)) }
}

function ruleWords(stop: Stop): string {
  const { mostPct, underPct, gapPct } = stopReach(stop)
  return `at each read, minutes apart, or up to an hour while prices are quiet, what the pools outside the Stable bucket hold over ${stop.multiplier} times what the account has above ${stop.floorBps / 100}% of its high is sold (${mostPct}% of the account at its high, or their own weight if that is less; nothing from about ${underPct}% under it). It acts at a read, not before: a fall of the pools between two reads is lost whole, and one of over ${gapPct}% can go through the floor. The account gets back in ${reentryWords(stop)}`
}

/**
 * Every change of the stop moves money, so every one is named: by the rule each strategy ends up with, since `null` and no
 * setting are the same for one that has none of its own and not for one that has.
 */
export function stopChanges(from: unknown, to: unknown, table: Readonly<Record<string, StopDeclaration>> = STRATEGY_STOP): string[] {
  const groups = new Map<string, { ids: string[]; was: Stop | null; is: Stop | null }>()
  for (const id of Object.keys(table)) {
    if (id === 'vault') continue
    const was = stopRuleOf({ policyId: id }, from, true, table).stop
    const is = stopRuleOf({ policyId: id }, to, true, table).stop
    if (canonical(was) === canonical(is)) continue
    const key = `${canonical(was)} ${canonical(is)}`
    const g = groups.get(key)
    if (g) g.ids.push(id)
    else groups.set(key, { ids: [id], was, is })
  }
  return [...groups.values()].flatMap(({ ids, was, is }) => {
    const who = `for the accounts the ops flag automatic_stop names, on ${ids.join(', ')} (never 100% vault nor 70 / 30)`
    if (!is) return [`${who} the automatic stop turns off: an account it holds in Stable buys back into the pools at the current price, and the high of every account is forgotten`]
    if (!was) return [`${who} the automatic stop turns on: ${ruleWords(is)}. The high starts at today's value, whatever was lost before, and what the pools hold over the limit is sold now`]
    const out: string[] = []
    if (is.floorBps !== was.floorBps || is.multiplier !== was.multiplier || canonical(is.reentry) !== canonical(was.reentry)) out.push(`${who} the automatic stop changes: ${ruleWords(is)}. Accounts sell or buy at the current price to get there`)
    const at = (s: number) => new Date(s * 1000).toISOString()
    if (is.rearmAt !== undefined && is.rearmAt !== was.rearmAt) out.push(`${who} every high made before ${at(is.rearmAt)} starts again from the value at that time: an account the stop holds in Stable buys back into the pools, and one whose high was lost trades again`)
    if (is.rearmAt === undefined && was.rearmAt !== undefined) out.push(`${who} the highs no longer start again at ${at(was.rearmAt)}: an account that has not done so by now stays where the stop holds it`)
    return out
  })
}
