// otto/mamoru#616: one notice above the page at a time (the band under the nav). This is the order, in one place.
import type { AccountSecurity } from '@mamoru/account/security'
import type { OpView } from '@mamoru/domain'
import { inHistory, lineUntil, lostCopy, type LostSend } from './lost-answer.ts'
import { withdrawalLine } from './ops.ts'
import { strategiesCopy, type StrategyId } from './strategies.ts'

/**
 * What holds the band. `failed`: an approval did not go through, was not sent or could not be checked; `signature`: the engine waits for the owner;
 * `backup`: only the passkey backup is left to tick.
 */
export type HomeNotice = 'recovery' | 'failed' | 'signature' | 'security' | 'strategies' | 'backup'

/** Who holds the account is the question: others do already, or a recovery waits. Nothing is signed before that is read. */
export const ownersFirst = (sec: AccountSecurity | undefined): boolean => !!sec?.known && (sec.reason === 'held-by-others' || sec.reason === 'unknown-module' || !!sec.recoveryWaiting)

/**
 * A recovery someone started comes first: it has a date and the owner can still cancel it. So does an account that ended with
 * owners Mamoru does not know: nobody is asked to sign on it before they read that. Then what the owner approved and came to nothing
 * (otto/mamoru#682): they think it is done, and it can be closed. Then a signature, without which the engine
 * does nothing. Then the account's security, and only once that is settled the choice of a strategy.
 *
 * Security is settled at level 2 (a second signer and a recovery method), or with a second signer where the recovery cannot
 * be set up yet: a notice nobody can act on would keep the strategy out for good. A guardian nobody knows can always be removed. Never while the owners were not read.
 *
 * otto/mamoru#634: `null` is "not read yet". What comes after it in this order waits, or it would show for a moment and leave. Two do not: a signature,
 * as the engine waits for it and a history may take long, and a guardian nobody knows.
 */
export function homeNotice(o: { sec: AccountSecurity | undefined; recovery: boolean; failed: boolean | null; signature: boolean | null; strategies: boolean | null; /** The account can add a recovery method now. */ recoveryOffered: boolean }): HomeNotice | null {
  if (o.recovery) return 'recovery'
  const { sec } = o
  if (ownersFirst(sec)) return 'security'
  if (o.failed) return 'failed'
  if (o.signature) return 'signature'
  if (!sec?.known) return null
  if (sec.reason === 'unknown-guardian') return 'security'
  if (o.failed === null || o.signature === null) return null
  if (sec.level === 0 || (sec.level === 1 && (!sec.secondSigner || o.recoveryOffered))) return 'security'
  if (o.strategies === null) return null
  if (o.strategies) return 'strategies'
  return sec.passkeyBackup ? null : 'backup'
}

/**
 * What came to nothing, or could not be checked, in the order in which it is said, one at a time. First what nothing else says: the ones whose answer was
 * lost, which History does not have and which go by themselves a day after they are first on the screen, the one that is on the screen
 * and then the one that goes first; then a strategy that was refused, for as long as the page is open. History has the rest: the last one first.
 */
export const failuresInOrder = <L extends Pick<LostSend, 'state' | 'at' | 'overAt' | 'seenAt'>, R, O extends { op: Pick<OpView, 'updatedAt'> }>(f: { lost: readonly L[]; refused: R | null; rows: readonly O[] }): ({ lost: L } | { refused: R } | O)[] => [
  ...[...f.lost].sort((a, b) => Number(b.seenAt !== undefined) - Number(a.seenAt !== undefined) || lineUntil(a) - lineUntil(b)).map((lost) => ({ lost })),
  ...(f.refused ? [{ refused: f.refused }] : []),
  ...[...f.rows].sort((a, b) => Date.parse(b.op.updatedAt) - Date.parse(a.op.updatedAt)),
]

const KEPT = 20
const closedKey = (accountKey: string): string => `mamoru:closed:${accountKey}`
/** What did not go through and whose notice was closed, by its operation: in this browser, so it is not back at the next visit. */
export const closedNotices = {
  get: (accountKey: string): readonly string[] => {
    try {
      return (localStorage.getItem(closedKey(accountKey)) ?? '').split(' ').filter(Boolean)
    } catch {
      return []
    }
  },
  add: (accountKey: string, opId: string): void => {
    try {
      localStorage.setItem(closedKey(accountKey), [...closedNotices.get(accountKey).filter((id) => id !== opId), opId].slice(-KEPT).join(' '))
    } catch {
      // Blocked: closed for as long as the page lives.
    }
  },
}

/** One that is checked for longer than this says what there is to do meanwhile. */
export const LASTS_MS = 2 * 60_000
/**
 * otto/mamoru#682: what is only on its way is no notice, as nobody has anything to do about it. It takes the place of the line under the title, so
 * nothing moves when it comes or goes, and holds no notice. One thing at a time: the money, then what Mamoru was asked for, then a strategy, then
 * anything else that is being checked. `history`: that tab has a row for all of them but a strategy, which says it there.
 */
export function onItsWay(o: { history: boolean; out: OpView | null; asked: string | null; strategy: StrategyId | null; checks: readonly Pick<LostSend, 'kind' | 'at'>[] }, now: number = Date.now()): string | null {
  const rows = <T,>(v: T): T | null => (o.history ? null : v)
  const check = (...kinds: LostSend['kind'][]): string | null => {
    const l = o.checks.find((c) => (!kinds.length || kinds.includes(c.kind)) && !(o.history && inHistory(c.kind)))
    return l ? (now - l.at < LASTS_MS ? lostCopy.checking : lostCopy.still)(l.kind) : null
  }
  return rows(o.out && withdrawalLine(o.out)) ?? check('transfer') ?? rows(o.asked) ?? check('exit', 'activate') ?? (o.strategy && strategiesCopy.sent(strategiesCopy.of[o.strategy].name)) ?? check('strategy') ?? check()
}
