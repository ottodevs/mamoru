// otto/mamoru#616: one notice above the page at a time (the band under the nav). This is the order, in one place.
import type { AccountSecurity } from '@mamoru/account/security'
import type { OpView } from '@mamoru/domain'
import { inHistory, lineUntil, lostCopy, type LostSend } from './lost-answer.ts'
import { withdrawalLine } from './ops.ts'
import { strategiesCopy, type StrategyId } from './strategies.ts'

/**
 * What holds the band. `failed`: an approval did not go through, was not sent or could not be checked; `over`: the account holds more than Mamoru
 * starts with; `signature`: the engine waits for the owner; `elsewhere`: money on another network; `backup`: only the passkey backup is left to tick.
 */
export type HomeNotice = 'recovery' | 'failed' | 'over' | 'signature' | 'elsewhere' | 'security' | 'strategies' | 'backup'

/** Who holds the account is the question: others do already, or a recovery waits. Nothing is signed before that is read. */
export const ownersFirst = (sec: AccountSecurity | undefined): boolean => !!sec?.known && (sec.reason === 'held-by-others' || sec.reason === 'unknown-module' || !!sec.recoveryWaiting)

/**
 * A recovery someone started comes first: it has a date and the owner can still cancel it. So does an account that ended with
 * owners Mamoru does not know: nobody is asked to sign on it before they read that. Then what the owner approved and came to nothing
 * (otto/mamoru#682): they think it is done, and it can be closed. Then the limit, as nothing starts over it (otto/mamoru#692). Then a signature,
 * without which the engine does nothing. Then the money that is on another network, which earns nothing there. Then the account's security, and only
 * once that is settled the choice of a strategy.
 *
 * Security is settled at level 2 (a second signer and a recovery method), or with a second signer where the recovery cannot
 * be set up yet: a notice nobody can act on would keep the strategy out for good. A guardian nobody knows can always be removed. Never while the owners were not read.
 *
 * otto/mamoru#634: `null` is "not read yet". What comes after it in this order waits, or it would show for a moment and leave. Three do not: the limit
 * and a signature, as the engine waits for them and a history may take long, and a guardian nobody knows.
 */
export function homeNotice(o: { sec: AccountSecurity | undefined; recovery: boolean; failed: boolean | null; over: boolean | null; signature: boolean | null; elsewhere: boolean | null; strategies: boolean | null; /** The account can add a recovery method now. */ recoveryOffered: boolean }): HomeNotice | null {
  if (o.recovery) return 'recovery'
  const { sec } = o
  if (ownersFirst(sec)) return 'security'
  if (o.failed) return 'failed'
  if (o.over) return 'over'
  if (o.signature) return 'signature'
  if (sec?.known && sec.reason === 'unknown-guardian') return 'security'
  if (o.failed === null || o.over === null || o.signature === null || o.elsewhere === null) return null
  // Also where the security cannot be read: who waits for that read is the page (`elsewhere` is null until it is in).
  if (o.elsewhere) return 'elsewhere'
  if (!sec?.known) return null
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
const keep = (accountKey: string, ids: readonly string[]): void => {
  try {
    localStorage.setItem(closedKey(accountKey), ids.slice(-KEPT).join(' '))
  } catch {
    // Blocked: closed for as long as the page lives.
  }
}
/** The notice of an account over the limit, as it is closed. */
export const OVER = 'over'
/** The one of money on another network. */
export const elsewhereId = (chainId: number): string => `elsewhere:${chainId}`
/**
 * The notices that were closed, in this browser, so they are not back at the next visit: what did not go through by its operation, a stopped account
 * by its Stop, and one over the limit, or with money on another network, for as long as that is so. No amount is kept.
 */
export const closedNotices = {
  get: (accountKey: string): readonly string[] => {
    try {
      return (localStorage.getItem(closedKey(accountKey)) ?? '').split(' ').filter(Boolean)
    } catch {
      return []
    }
  },
  add: (accountKey: string, id: string): void => keep(accountKey, [...closedNotices.get(accountKey).filter((x) => x !== id), id]),
  /** It is not so any more: if it is again, it is said again. */
  forget: (accountKey: string, id: string): void => keep(accountKey, closedNotices.get(accountKey).filter((x) => x !== id)),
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

/** `going`: something is on its way, or looked for. `state`: how the account is, with nothing going on. `age`: how old the figures are. */
export type HomeLine = { text: string; kind: 'going' | 'state' | 'age' }
export const lineCopy = {
  down: 'Mamoru is not answering. Retrying.',
  over: (amount: string) => `Withdraw ${amount} USDC to start Mamoru.`,
  below: (amount: string) => `Add ${amount} USDC to start Mamoru.`,
  stopped: 'Mamoru is stopped.',
}
/**
 * otto/mamoru#692: the line under the title, one thing at a time. Nothing else says that Mamoru does not answer, nor how old the figures are. Then what
 * is on its way: what the owner approved, and the money that Mamoru moves. Last how the account is: what it lacks to start, or that it is stopped.
 */
export function homeLine(o: { down: boolean; old: string | undefined; way: string | null; /** From Ethereum. */ ethereum: string | null; /** Between the owner's accounts on two networks. */ between: string | null; /** What it takes to start. */ needs: string | null; stopped: boolean }): HomeLine | null {
  if (o.down) return { text: lineCopy.down, kind: 'going' }
  if (o.old !== undefined) return { text: o.old, kind: 'age' }
  const going = o.way ?? o.ethereum ?? o.between
  if (going !== null) return { text: going, kind: 'going' }
  const state = o.needs ?? (o.stopped ? lineCopy.stopped : null)
  return state === null ? null : { text: state, kind: 'state' }
}
