// otto/mamoru#613 (spec 018 RC-24): how a recovery this operator relayed stands, for the device that asked for it. From the
// record alone, with no read of the chain: a page that is open asks once a minute, with no session.
import type { RecoveryProgressView } from '@mamoru/domain'
import { hasLeft, type RecoveryRecord } from './guardian-recovery.ts'
import type { AloneSafe, AttemptTarget, RecoveryAttempt } from './recovery-attempt.ts'

/** How the account's last recovery ended without a new owner alone: the record itself is dropped then, and its lock with it. */
export type EndedRecovery = Pick<RecoveryRecord, 'chainId' | 'safe' | 'owner' | 'module' | 'challenge' | 'requestedAt' | 'executeAfter'> & {
  /** `changed`: no request waits and the owners are others, the new passkey among them. */
  how: 'cancelled' | 'changed'
}

type Target = RecoveryProgressView['targets'][number]
/** Without the network's name, which is the Worker's to write. */
export type RecoveryStands = Omit<RecoveryProgressView, 'targets' | 'leftOut'> & { targets: Omit<Target, 'network'>[]; leftOut?: { chainId: number; safe: string }[] }

function stands(r: Pick<RecoveryRecord, 'chainId' | 'safe' | 'requestedAt' | 'executeAfter'>, state: RecoveryProgressView['state'], target: Target['state'], waitSeconds: number): RecoveryStands {
  const executeAfter = r.executeAfter === '0' ? null : r.executeAfter
  return { state, startedAt: r.requestedAt, readyAt: executeAfter, targets: [{ chainId: r.chainId, safe: r.safe, state: target, executeAfter, waitSeconds }] }
}

/** Of an attempt that ended, and this operator never sent it nor saw it on chain. */
export const neverLeft = (r: RecoveryRecord): boolean => !!r.over && r.state === 'sending' && !hasLeft(r)

export function recoveryStands(rec: RecoveryRecord, waitSeconds: number): RecoveryStands {
  // RC-27: it is not sent any more, and either what was signed can never land or nothing of it was sent.
  if (rec.stopped || neverLeft(rec)) return stands(rec, 'unsettled', 'left-behind', waitSeconds)
  switch (rec.state) {
    case 'staged':
      return stands(rec, 'staging', 'staged', waitSeconds)
    case 'sending':
      // RC-28: signed, sent once, not there, and nothing sends it again from here: anyone still can, until an owner closes it.
      if (rec.over && rec.kept) return stands(rec, 'unsettled', 'open', waitSeconds)
      // Reported: nothing is sent again by itself, and nothing has ended. What was signed can still land, with its passkey, and the
      // file can ask for the same recovery once more (retryableRecovery).
      return rec.reported ? stands(rec, 'unsettled', 'unsettled', waitSeconds) : stands(rec, 'staging', 'sending', waitSeconds)
    case 'waiting':
      return stands(rec, 'waiting', 'waiting', waitSeconds)
    // A block shows it, and that block can still be dropped; or it is final, on a Safe that is not the home, which does not say how the account is.
    case 'done':
    case 'recovered':
      return stands(rec, 'waiting', 'done', waitSeconds)
    case 'home_ready':
    case 'bound':
    case 'split':
      return stands(rec, rec.state, 'done', waitSeconds)
    case 'taken':
      return stands(rec, 'taken', 'taken', waitSeconds)
  }
}

export const endedStands = (e: EndedRecovery, waitSeconds: number): RecoveryStands => (e.how === 'cancelled' ? stands(e, 'ended', 'cancelled', waitSeconds) : stands(e, 'taken', 'taken', waitSeconds))

/** RC-24: the account's recovery is the home's, with a line for each of its other Safes; one date for all, the latest, known once every request is on chain. */
export function withOthers(home: RecoveryStands, others: RecoveryStands[]): RecoveryStands {
  if (!others.length) return home
  const targets = [home, ...others].flatMap((s) => s.targets)
  const open = targets.some((t) => t.state === 'staged' || t.state === 'sending' || t.state === 'unsettled')
  const dates = targets.map((t) => t.executeAfter).filter((d) => d !== null)
  return { ...home, readyAt: open || !dates.length ? null : dates.reduce((a, b) => (BigInt(a) > BigInt(b) ? a : b)), targets }
}

/**
 * RC-24: an attempt on every Safe, with what its other operators said last of theirs. Before its decision, and until every operator was
 * told of it, it is being set up; dropped, nothing was sent anywhere; ended (RC-27), Mamoru sends nothing more for it. `alone`: the Safes
 * that are recovered alone since (RC-37), which are shown by that and not by the attempt that left them.
 */
export function attemptStands(a: RecoveryAttempt, own: RecoveryStands[], alone: readonly AloneSafe[] = []): RecoveryStands {
  // Of one that is over, what has no record never left: that Safe is as it was.
  const state = a.ended || a.decision === 'drop' ? 'left-behind' : 'staged'
  const line = (t: Pick<AttemptTarget, 'chainId' | 'safe' | 'waitSeconds'>, said?: RecoveryStands['targets'][number]): RecoveryStands => ({ state: 'staging', startedAt: a.startedAt, readyAt: null, targets: [said ?? { chainId: t.chainId, safe: t.safe, state, executeAfter: null, waitSeconds: t.waitSeconds }] })
  const [home, ...rest] = a.own.map((t) => own.find((s) => s.targets[0]!.chainId === t.chainId) ?? line(t))
  const apart = (t: { chainId: number; safe: string }) => alone.some((s) => s.chainId === t.chainId && s.safe.toLowerCase() === t.safe.toLowerCase())
  const others = [...rest, ...a.peers.map((p) => line(p, p.stands))].filter((s) => !apart(s.targets[0]!))
  const all = withOthers(home!, [...others, ...alone.map((s) => line(s, s.stands ?? { chainId: s.chainId, safe: s.safe, state: 'staged', executeAfter: null, waitSeconds: s.waitSeconds }))])
  // Whoever finalized the home, also after the attempt ended: what the account is follows from its chain (RC-27).
  const ends = a.ended && !(all.state === 'home_ready' || all.state === 'bound' || all.state === 'split')
  return { ...all, state: a.decision === 'drop' ? 'dropped' : ends ? 'ended' : all.state, leftOut: a.leftOut.filter((s) => !apart(s)) }
}
