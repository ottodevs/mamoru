// otto/mamoru#682 (spec 019 ST-03): the approval of a strategy that left. The page shows the strategy it is for from its
// signature, and the stage, closed and opened again, signs nothing over it. Apart from lib/strategy-approve.ts, which loads
// with the stage.
import type { FundingView, OpView, StrategyChoiceView, StrategyView } from '@mamoru/domain'
import { useEffect } from 'react'
import type { LostSend } from './lost-answer.ts'
import { ownSeq, preparedAt, TERMINAL } from './ops.ts'
import { strategiesCopy as copy, type StrategyId } from './strategies.ts'
import { idOf, strategyNow } from './strategy-choice.ts'

/**
 * On its way, done, refused, or with an answer nobody could read (`since`: when that was known; `before`: the newest choice until then;
 * `why`: it was a refusal, and the account could not be read after it).
 * `at`: when it left, by this device's clock, which tells one approval from another. `op`: its transaction, by the id of its approval.
 * A refusal with `line` is one that the history says on Home by itself, with the way to approve it again.
 */
export type Pending = { strategy: StrategyId; at: number; op?: string } & (
  | { state: 'sending' }
  | { state: 'done' }
  | { state: 'refused'; message: string; line?: string; before?: number }
  | { state: 'unsure'; message: string; before: number; since: number; why?: string }
)
const pending = new Map<string, Pending>()
const listeners = new Set<() => void>()
const tell = (): void => {
  for (const l of listeners) l()
}
/** By account, for as long as the page lives. */
export const pendingApproval = {
  get: (accountKey: string): Pending | null => pending.get(accountKey) ?? null,
  set: (accountKey: string, p: Pending | null): void => {
    if (p) pending.set(accountKey, p)
    else pending.delete(accountKey)
    tell()
  },
  /** Signed out or locked. */
  forget: (): void => {
    pending.clear()
    tell()
  },
  subscribe: (l: () => void): (() => void) => {
    listeners.add(l)
    return () => void listeners.delete(l)
  },
}

// ---- how it ended ----------------------------------------------------------------------------------------------------

/** Whether `v` has this choice, made after `before`, as the newest one. */
export const taken = (v: StrategyView | null | undefined, strategy: StrategyId, before: number): boolean => !!v?.choice && v.choice.id > before && idOf(v.choice) === strategy

/** An approval that nobody saw in this long did not arrive. Whatever comes after a transaction takes its place in the Safe. */
const LEFT_MS = 60_000
/**
 * What became of an unsure one, once the strategy, the account and its history were read again. `runs`: what the account
 * runs, or is on its way to. The choice of a transaction is kept also when nobody could say whether it left, so it takes
 * the account or its history to call that one done, and a minute without either to call it off.
 */
export function outcomeOf(p: Extract<Pending, { state: 'unsure' }>, v: StrategyView, runs: StrategyId | null, now: number = Date.now()): 'done' | 'unsure' | 'none' {
  if (taken(v, p.strategy, p.before) && (!p.op || runs === p.strategy)) return 'done'
  return p.op && now - p.since < LEFT_MS ? 'unsure' : 'none'
}

/** What the operator says of a transaction whose place in the Safe went to another one. */
const TURN_LOST: readonly unknown[] = ['SAFE_NONCE_MOVED', 'SUPERSEDED', 'RENEWAL_SUPERSEDED']
/** A Stop of the owner got there first. There is nothing to approve again: the account has no strategy until Mamoru runs. */
export const stoppedFirst = (op: OpView, ops: readonly OpView[]): boolean =>
  TURN_LOST.includes(op.code) && ops.some((o) => o.kind === 'exit' && ownSeq(o.opId) !== null && o.state !== 'failed' && Date.parse(o.updatedAt) >= (preparedAt(op.prepareId) ?? Infinity))
/**
 * Another strategy was chosen after this one was prepared: there is nothing to approve again. By the time of that choice, as it has no transaction, and
 * the operator names the choice of a transaction only once it is confirmed. Its own is in the list too, where the Worker kept it.
 */
export const chosenSince = (op: OpView, choices: readonly StrategyChoiceView[]): boolean =>
  choices.some((c) => idOf(c) !== 'mix' && Date.parse(c.approvedAt) > (preparedAt(op.prepareId) ?? Date.parse(op.updatedAt)))

const closedKey = (accountKey: string): string => `mamoru:strategy-closed:${accountKey}`
/** The one that did not go through whose notice was closed, by its operation: in this browser, so it is not back at the next visit. Only the last one is said. */
export const closedMove = {
  get: (accountKey: string): string | null => {
    try {
      return localStorage.getItem(closedKey(accountKey))
    } catch {
      return null
    }
  },
  set: (accountKey: string, opId: string): void => {
    try {
      localStorage.setItem(closedKey(accountKey), opId)
    } catch {
      // Blocked: closed for as long as the page lives.
    }
  },
}

/** Why the transaction of a strategy did not go through, and the line of the history that says it once the stage is closed. */
export const notThrough = (op: OpView, ops: readonly OpView[]): { message: string; line?: string } => (stoppedFirst(op, ops) ? { message: copy.review.stopped } : { message: copy.review.failed, line: op.opId })

/** What the page has of the account now. `viewAt`: when the strategy was read. */
type Read = { view: StrategyView | undefined; viewAt: number; f: FundingView; ops: readonly OpView[] }
/**
 * What is known of an approval by what was read since: that its transaction did not go through, or what became of one that nobody answered
 * for. The same one while there is nothing new.
 */
export function settle(p: Pending, { view, viewAt, f, ops }: Read, now: number = Date.now()): Pending {
  const its = { strategy: p.strategy, at: p.at, ...(p.op ? { op: p.op } : {}) }
  // It got there after it was given up.
  if (p.state === 'refused') return p.before !== undefined && taken(view, p.strategy, p.before) ? { state: 'done', ...its } : p
  if (p.state === 'sending') return p
  const op = p.op ? ops.find((o) => o.prepareId === p.op) : undefined
  if (op?.state === 'failed') return { state: 'refused', ...its, ...notThrough(op, ops) }
  if (p.state === 'done' || !view || viewAt <= p.since) return p
  const at = strategyNow(view, f, ops, now)
  const outcome = outcomeOf(p, view, at.strategy ?? at.next ?? null, now)
  if (outcome === 'done') return { state: 'done', ...its }
  return outcome === 'unsure' || now - p.since < LEFT_MS || (op && !TERMINAL.has(op.state)) ? p : { state: 'refused', ...its, message: p.why ?? copy.unchanged, ...(p.op ? {} : { before: p.before }) }
}
/** `read` null: someone else says how it ended, or nothing was read. */
export function useSettle(accountKey: string, read: Read | null): void {
  useEffect(() => {
    const p = pendingApproval.get(accountKey)
    const next = p && read && settle(p, read)
    if (next && next !== p) pendingApproval.set(accountKey, next)
  })
}

// ---- while it is being sent ------------------------------------------------------------------------------------------

/** The strategy that is being sent. `away`: by another tab, known from what the browser keeps of its transaction. `over`: that one was answered. */
export type Sent = { strategy: StrategyId; at: number; away?: true; over?: true }
/**
 * What is noted of it, each time something changes. Refused or lost, it is not shown any more. Answered in another tab, it stays until
 * this one has read the strategy and the history after that (routes/home.tsx), so the earlier one does not come back in between.
 */
export function sentNow(was: Sent | null, now: { here: Pending | null; sends: readonly LostSend[] }): Sent | null {
  if (now.here?.state === 'sending') return was && !was.away && was.at === now.here.at ? was : { strategy: now.here.strategy, at: now.here.at }
  // Only the first 70 / 30 is a transaction, and only a transaction is kept.
  const kept = now.sends.find((l) => l.kind === 'strategy' && l.state !== 'asked')
  if (kept) return kept.state !== 'sent' ? null : was?.away && was.at === kept.at && !was.over ? was : { strategy: 'mix', at: kept.at, away: true }
  if (!was?.away) return null
  return was.over ? was : { ...was, over: true }
}
