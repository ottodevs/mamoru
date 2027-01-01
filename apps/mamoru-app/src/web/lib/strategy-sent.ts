// otto/mamoru#682 (spec 019 ST-03): the approval of a strategy that left. The page shows the strategy it is for from its
// signature, and the stage, closed and opened again, signs nothing over it. Apart from lib/strategy-approve.ts, which loads
// with the stage.
import type { LostSend } from './lost-answer.ts'
import type { StrategyId } from './strategies.ts'

/** On its way, with an answer nobody could read (`move`: it was a transaction), refused, or done and still on screen. */
export type Pending =
  | { state: 'sending'; strategy: StrategyId; /** When it left, by this device's clock. */ at: number }
  | { state: 'refused'; message: string }
  | { state: 'done'; strategy: StrategyId }
  | { state: 'unsure'; strategy: StrategyId; before: number; move: boolean; message: string; at: number }
const pending = new Map<string, Pending>()
const listeners = new Set<() => void>()
/** By account, for as long as the page lives. */
export const pendingApproval = {
  get: (accountKey: string): Pending | null => pending.get(accountKey) ?? null,
  set: (accountKey: string, p: Pending | null): void => {
    if (p) pending.set(accountKey, p)
    else pending.delete(accountKey)
    for (const l of listeners) l()
  },
  subscribe: (l: () => void): (() => void) => {
    listeners.add(l)
    return () => void listeners.delete(l)
  },
}

/** The strategy that is being sent. `away`: by another tab, known from what the browser keeps of its transaction. `until`: that one was answered. */
export type Sent = { strategy: StrategyId; at: number; away?: true; until?: number }
/**
 * What is noted of it, each time something changes. Refused or lost, it is not shown any more. Answered in another tab, it stays until
 * this one has read the strategy and the history after that (`readAt`), so the earlier one does not come back in between.
 */
export function sentNow(was: Sent | null, now: { here: Pending | null; sends: readonly LostSend[]; readAt: number }): Sent | null {
  if (now.here?.state === 'sending') return was && !was.away && was.at === now.here.at ? was : { strategy: now.here.strategy, at: now.here.at }
  // Only the first 70 / 30 is a transaction, and only a transaction is kept.
  const kept = now.sends.find((l) => l.kind === 'strategy' && l.state !== 'asked')
  if (kept) return kept.state !== 'sent' ? null : was?.away && was.at === kept.at && was.until === undefined ? was : { strategy: 'mix', at: kept.at, away: true }
  if (!was?.away) return null
  return was.until === undefined ? { ...was, until: now.readAt } : now.readAt > was.until ? null : was
}
