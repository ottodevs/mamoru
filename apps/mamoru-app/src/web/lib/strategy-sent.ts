// otto/mamoru#682 (spec 019 ST-03): the approval of a strategy that left. The page shows the strategy it is for from its
// signature, and the stage, closed and opened again, signs nothing over it. Apart from lib/strategy-approve.ts, which loads
// with the stage.
import type { FundingView, OpView, StrategyChoiceView, StrategyView } from '@mamoru/domain'
import { useEffect } from 'react'
import type { StrategyRead } from '../api/queries.ts'
import type { LostSend } from './lost-answer.ts'
import { ownSeq, preparedAt } from './ops.ts'
import { strategiesCopy as copy, type StrategyId } from './strategies.ts'
import { canChoose, idOf, needsMove, strategyNow } from './strategy-choice.ts'

/**
 * What tells an approval's own choice from the others of the account. `op`: its transaction, by the id of its approval, which says when it was prepared.
 * `before`: of a choice that has none, the newest one that the account had when it was approved (0: none).
 */
export type Which = { strategy: StrategyId } & ({ op: string; before?: undefined } | { op?: undefined; before: number })
/**
 * On its way, done, refused, or with an answer nobody could read (`since`: when that was known; `why`: it was a refusal, and the strategy could not be
 * read after it; `ran`: of a transaction, when this page knew that it ran). `at`: when it left, by this device's clock, which tells one approval from another.
 * `newestWhenSigned`: of a transaction, the newest choice
 * that the page had when it was signed (0: none), which says what an answer that refused it is over by, and never which choice is its own.
 * A refusal with `line` is one that the history says on Home by itself, with the way to approve it again.
 */
export type Pending = Which & { at: number; newestWhenSigned?: number } & (
  | { state: 'sending' }
  | { state: 'done' }
  | { state: 'refused'; message: string; line?: string }
  | { state: 'unsure'; message: string; since: number; why?: string; ran?: number }
)
const pending = new Map<string, Pending>()
/** Each sign-out and each lock. */
let era = 0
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
  /** For what is only known of a transaction once its record may be gone. It is said then, but not over another one, nor after a sign-out or a lock. */
  later: (accountKey: string): ((p: Extract<Pending, { op: string }>) => void) => {
    const then = era
    return (p) => {
      const now = pending.get(accountKey)
      if (era === then && (!now || now.op === p.op)) pendingApproval.set(accountKey, p)
    }
  },
  /** Signed out or locked. */
  forget: (): void => {
    era++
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

/**
 * Whether a choice was approved after this transaction was prepared. By time, never by its place in the list: the Worker adds the choice of a transaction
 * once the operator answered, or never, and the operator names it only once it is confirmed. An id of before does not say when: then after it last moved.
 */
const approvedAfter = (op: Partial<OpView>, c: StrategyChoiceView): boolean => Date.parse(c.approvedAt) > (preparedAt(op.prepareId) ?? Date.parse(op.updatedAt ?? ''))
/** Whether the newest choice that `v` has is the one of this approval: an older one of the same strategy is not. */
export const taken = (v: StrategyView | null | undefined, p: Which): boolean => !!v?.choice && idOf(v.choice) === p.strategy && (p.op === undefined ? v.choice.id > p.before : approvedAfter({ prepareId: p.op }, v.choice))

/** A choice that the strategy does not have this long after its answer was lost, or after its transaction ran, did not arrive: the Worker tries for some twenty seconds. */
const LEFT_MS = 60_000

/** What the operator says of a transaction whose place in the Safe went to another one. */
const TURN_LOST: readonly unknown[] = ['SAFE_NONCE_MOVED', 'SUPERSEDED', 'RENEWAL_SUPERSEDED']
/** A Stop of the owner got there first. There is nothing to approve again: the account has no strategy until Mamoru runs. */
export const stoppedFirst = (op: OpView, ops: readonly OpView[]): boolean =>
  TURN_LOST.includes(op.code) && ops.some((o) => o.kind === 'exit' && ownSeq(o.opId) !== null && o.state !== 'failed' && Date.parse(o.updatedAt) >= (preparedAt(op.prepareId) ?? Infinity))

/** A Stop of the owner that came after this one went through. */
const stoppedAfter = (op: OpView, ops: readonly OpView[]): boolean => ops.some((o) => o.kind === 'exit' && o.state === 'confirmed' && (ownSeq(o.opId) ?? -1) > (ownSeq(op.opId) ?? Infinity))

/** Another strategy was chosen after this transaction was prepared: there is nothing to approve again. Its own choice is in the list too, where the Worker kept it. */
export const chosenSince = (op: Partial<OpView>, choices: readonly StrategyChoiceView[]): boolean => choices.some((c) => idOf(c) !== 'mix' && approvedAfter(op, c))

/** Why the transaction of a strategy did not go through, and the line of the history that says it once the stage is closed. */
export const notThrough = (op: OpView, ops: readonly OpView[]): { message: string; line?: string } => (stoppedFirst(op, ops) ? { message: copy.review.stopped } : { message: copy.review.failed, line: op.opId })

/** What the page has of the account now. */
type Read = { view: StrategyRead | undefined; f: FundingView; ops: readonly OpView[] }
/** One that is not being sent any more. */
type Left = Exclude<Pending, { state: 'sending' }>
/**
 * How an approval ended, by what was read since: for the stage, for Home and for who checks. The same one while there is nothing new; null when
 * there is nothing to say of it. Read again with nothing new, what it gives stays as it is. Every case is in test/web/strategy-settle.test.ts.
 */
export function settle(p: Pending, read: Read, now: number = Date.now()): Pending | null {
  return p.state === 'sending' ? p : p.op === undefined ? choiceEnd(p, read.view) : moveEnd(p, read, now)
}

/**
 * A choice is all that was signed, so only the strategy says how it ended. One that nobody answered for did not arrive when the strategy, asked for after
 * its minute, does not have it: one asked for before says nothing, as the choice may still be on its way, and would win over another one made meanwhile
 * (src/api/accounts/strategy.ts, `store`). One that was refused needs no minute.
 */
function choiceEnd(p: Extract<Left, { before: number }>, view: Read['view']): Pending | null {
  if (p.state === 'done' || !view) return p
  const its = { strategy: p.strategy, at: p.at, before: p.before }
  if (taken(view, p)) return { state: 'done', ...its }
  const late = p.state === 'refused' || (p.why === undefined ? view.askedAt >= p.since + LEFT_MS : view.askedAt > p.since)
  const after = view.choices.filter((c) => c.id > p.before)
  if (after.length && (late || after.some((c) => idOf(c) === p.strategy))) return null
  return p.state === 'refused' || !late ? p : { state: 'refused', ...its, message: p.why ?? copy.unchanged }
}

/**
 * Of a transaction the history says whether it ran, and nothing else calls it off: one that was sent is waited for until the strategy has it. Another
 * strategy chosen after it leaves nothing to say: the Worker keeps no choice of a transaction after that one. One that ran without its choice, which a
 * strategy that was asked for a minute after that does not have, left the account as it was: 70 / 30 is approved again, and by then that is a choice alone
 * (spec 019 ST-02), or nothing is chosen for as long as the account does not run. That is the operator's to say: a reading of the chain does not know it.
 * Stored later still, it is done all the same.
 */
function moveEnd(p: Extract<Left, { op: string }>, { view, f, ops }: Read, now: number): Pending | null {
  const op = ops.find((o) => o.prepareId === p.op)
  const failed = op?.state === 'failed'
  if (p.state === 'done' && !failed) return p
  // The history counts more than what was answered.
  const why = p.state === 'unsure' && !op ? p.why : undefined
  // One that was refused is over by a choice that the page did not have when it was signed: one made while it was read is why it was refused, and nobody has said so yet.
  const had = !op && (p.state === 'refused' || why !== undefined) ? p.newestWhenSigned : undefined
  if (view && (had === undefined ? chosenSince({ prepareId: p.op }, view.choices) : view.choices.some((c) => idOf(c) !== 'mix' && c.id > had))) return null
  const its = { strategy: p.strategy, at: p.at, op: p.op, ...(p.newestWhenSigned === undefined ? {} : { newestWhenSigned: p.newestWhenSigned }) }
  const at = strategyNow(view, f, ops, now)
  const there = (at.strategy ?? at.next) === p.strategy
  const ran = op?.state === 'confirmed'
  // This one did not run, and 70 / 30 is in force or on its way all the same: by another one.
  if (there && (failed || (p.state === 'refused' && !ran) || why !== undefined)) return null
  if (failed) {
    const no = notThrough(op, ops)
    return p.state === 'refused' && p.message === no.message && p.line === no.line ? p : { state: 'refused', ...its, ...no }
  }
  if (p.state === 'done' || (p.state === 'refused' && !ran)) return p
  if (p.state === 'unsure' && why !== undefined) return view && view.askedAt > p.since ? { state: 'refused', ...its, message: why } : p
  // One that ran is over. One that is still on its way ran before that Stop, or lost its turn to it: the history says which.
  if (op && stoppedAfter(op, ops)) return ran ? null : p
  // Its choice alone does not say that it left: the Worker keeps it also when nobody could say so. One that ran is done as well when an older 70 / 30 is what is in force.
  if ((ran && at.strategy === p.strategy) || (taken(view, p) && (op !== undefined || there))) return { state: 'done', ...its }
  if (!ran || p.state === 'refused') return p
  if (p.ran === undefined) return { ...p, ran: now }
  // Not before its operator says what the account does, and on its policy if it runs: until then it would be a transaction again. One that does not run has nothing to approve, and nothing to wait for.
  return view && view.askedAt >= p.ran + LEFT_MS && f.source !== 'chain' && !(canChoose(f) && needsMove(p.strategy, f)) ? { state: 'refused', ...its, message: copy.unchanged } : p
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
