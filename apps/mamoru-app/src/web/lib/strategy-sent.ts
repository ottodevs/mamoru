// otto/mamoru#682 (spec 019 ST-03): the approval of a strategy that left. The page shows the strategy it is for from its
// signature, and the stage, closed and opened again, signs nothing over it. Apart from lib/strategy-approve.ts, which loads
// with the stage.
import type { FundingView, OpView, StrategyChoiceView, StrategyView } from '@mamoru/domain'
import { useEffect } from 'react'
import type { StrategyRead } from '../api/queries.ts'
import type { LostSend } from './lost-answer.ts'
import { ownSeq, preparedAt } from './ops.ts'
import { strategiesCopy as copy, type StrategyId } from './strategies.ts'
import { idOf, strategyNow } from './strategy-choice.ts'

/**
 * On its way, done, refused, or with an answer nobody could read (`since`: when that was known; `before`: the newest choice until then;
 * `why`: it was a refusal, and the strategy could not be read after it).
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
  /** `was` ended so. Nothing is written over another one, nor after a sign-out or a lock: what was asked about `was` may be answered after them. */
  end: (accountKey: string, was: Pending, next: Pending | null): void => {
    if (next !== was && pending.get(accountKey) === was) pendingApproval.set(accountKey, next)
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

/** It may still arrive, so nothing else is approved. */
export const undecided = (p: Pending | null): boolean => p?.state === 'sending' || p?.state === 'unsure'

// ---- how it ended ----------------------------------------------------------------------------------------------------

/** Whether `v` has this choice, made after `before`, as the newest one. */
export const taken = (v: StrategyView | null | undefined, strategy: StrategyId, before: number): boolean => !!v?.choice && v.choice.id > before && idOf(v.choice) === strategy

/** A choice that the strategy does not have this long after its answer was lost did not arrive. */
const LEFT_MS = 60_000

/** What the operator says of a transaction whose place in the Safe went to another one. */
const TURN_LOST: readonly unknown[] = ['SAFE_NONCE_MOVED', 'SUPERSEDED', 'RENEWAL_SUPERSEDED']
/** A Stop of the owner got there first. There is nothing to approve again: the account has no strategy until Mamoru runs. */
export const stoppedFirst = (op: OpView, ops: readonly OpView[]): boolean =>
  TURN_LOST.includes(op.code) && ops.some((o) => o.kind === 'exit' && ownSeq(o.opId) !== null && o.state !== 'failed' && Date.parse(o.updatedAt) >= (preparedAt(op.prepareId) ?? Infinity))

/**
 * Another strategy was chosen after this one was prepared: there is nothing to approve again. By the time of that choice: it has no transaction, and the
 * operator names the choice of a transaction only once it is confirmed. Its own is in the list too, where the Worker kept it.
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

/** What the page has of the account now. */
type Read = { view: StrategyRead | undefined; f: FundingView; ops: readonly OpView[] }
/**
 * How an approval ended, by what was read since: for the stage, for Home and for who checks. The same one while there is nothing new; null when
 * there is nothing to say of it, as another strategy was chosen after it (a choice that is still on its way would win over that one, and a
 * transaction would not: src/api/accounts/strategy.ts, `store`).
 *
 * Nothing calls off a transaction but the history, when it did not go through: one that was taken is waited for until the strategy has it. A
 * choice that nobody answered for did not arrive when the strategy, asked for after its minute, does not have it: one asked for before says nothing.
 */
export function settle(p: Pending, { view, f, ops }: Read, now: number = Date.now()): Pending | null {
  if (p.state === 'sending') return p
  const its = { strategy: p.strategy, at: p.at, ...(p.op ? { op: p.op } : {}) }
  const op = p.op ? ops.find((o) => o.prepareId === p.op) : undefined
  if (p.state !== 'refused' && op?.state === 'failed') return { state: 'refused', ...its, ...notThrough(op, ops), ...(p.state === 'unsure' ? { before: p.before } : {}) }
  if (p.state === 'done' || !view || p.before === undefined) return p
  const { before } = p
  const late = p.state === 'refused' || view.askedAt >= p.since + LEFT_MS
  if (taken(view, p.strategy, before)) {
    // The Worker keeps the choice of a transaction also when that one did not go through, or nobody could say whether it left: the account says it too.
    const at = strategyNow(view, f, ops, now)
    if (!p.op || (p.state === 'unsure' && (at.strategy ?? at.next) === p.strategy)) return { state: 'done', ...its }
  } else if (view.choice && view.choice.id > before && (p.op || late || view.choices.some((c) => c.id > before && idOf(c) === p.strategy))) return null
  if (p.state === 'refused') return p
  if (p.why !== undefined && !op && view.askedAt > p.since) return { state: 'refused', ...its, message: p.why, before }
  return !p.op && late ? { state: 'refused', ...its, message: copy.unchanged, before } : p
}
/** `read` null: someone else says how it ended, or nothing was read. */
export function useSettle(accountKey: string, read: Read | null): void {
  useEffect(() => {
    const p = pendingApproval.get(accountKey)
    if (p && read) pendingApproval.end(accountKey, p, settle(p, read))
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
