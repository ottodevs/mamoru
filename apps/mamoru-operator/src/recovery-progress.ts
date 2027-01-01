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

/**
 * What another operator says of its request. `over`: nothing more of it is sent or finalized there, whatever its chain shows still. `kept`: left behind,
 * and what the file signed for it can still land: it is not its last word.
 */
export type PeerStands = RecoveryStands['targets'][number] & { over?: true; kept?: true }

/** RC-24: for how long an owner's stop that no final block shows yet is said to be on its way. After that it is told again as what still waits. */
export const CONFIRMING_MS = 30 * 60_000

/** Of an attempt that ended, and this operator never sent it nor saw it on chain. */
export const neverLeft = (r: RecoveryRecord): boolean => !!r.over && r.state === 'sending' && !hasLeft(r)

/** An owner's stop of it ran, and that is not final yet. */
export const isConfirming = (rec: Pick<RecoveryRecord, 'confirming'>, now: number): boolean => rec.confirming !== undefined && now - Date.parse(rec.confirming) < CONFIRMING_MS

export function recoveryStands(rec: RecoveryRecord, waitSeconds: number, now = Date.now()): RecoveryStands {
  const said = saidOf(rec, waitSeconds)
  const [t] = said.targets
  if (!t || !isConfirming(rec, now) || (t.state !== 'waiting' && t.state !== 'open')) return said
  // One that an owner just stopped is on hold for nothing else.
  const { held: _held, ...stopped } = t
  return { ...said, targets: [{ ...stopped, confirming: true }] }
}

function saidOf(rec: RecoveryRecord, waitSeconds: number): RecoveryStands {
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
    case 'waiting': {
      const said = stands(rec, 'waiting', 'waiting', waitSeconds)
      return rec.held ? { ...said, targets: said.targets.map((t) => ({ ...t, held: rec.held })) } : said
    }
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

/** One that a final block of its own chain showed recovered, whatever its operator said last. */
export const doneBy = (t: Pick<AloneSafe, 'chainId' | 'safe' | 'waitSeconds' | 'stands'>): PeerStands => ({ chainId: t.chainId, safe: t.safe, state: 'done', executeAfter: t.stands?.executeAfter ?? null, waitSeconds: t.waitSeconds })

/**
 * RC-24: an attempt on every Safe, with what its other operators said last of theirs. Before its decision, and until every operator was
 * told of it, it is being set up; dropped, nothing was sent anywhere; ended (RC-27), Mamoru sends nothing more for it. `alone`: the Safes
 * that are recovered alone since (RC-37), which are shown by that and not by the attempt that left them.
 */
export function attemptStands(a: RecoveryAttempt, own: RecoveryStands[], alone: readonly Pick<AloneSafe, 'chainId' | 'safe' | 'waitSeconds' | 'stands'>[] = []): RecoveryStands {
  // Of one that is over, what has no record never left: that Safe is as it was.
  const state = a.ended || a.decision === 'drop' ? 'left-behind' : 'staged'
  const line = (t: Pick<AttemptTarget, 'chainId' | 'safe' | 'waitSeconds'>, { over: _, kept: __, ...said }: Partial<PeerStands> = {}): RecoveryStands => ({ state: 'staging', startedAt: a.startedAt, readyAt: null, targets: [said.state ? (said as PeerStands) : { chainId: t.chainId, safe: t.safe, state, executeAfter: null, waitSeconds: t.waitSeconds }] })
  const [home, ...rest] = a.own.map((t) => own.find((s) => s.targets[0]!.chainId === t.chainId) ?? line(t))
  const apart = (t: { chainId: number; safe: string }) => alone.some((s) => s.chainId === t.chainId && s.safe.toLowerCase() === t.safe.toLowerCase())
  const others = [...rest, ...a.peers.map((p) => line(p, p.at === 'recovered' ? doneBy(p) : p.stands))].filter((s) => !apart(s.targets[0]!))
  const all = withOthers(home!, [...others, ...alone.map((s) => line(s, s.stands ?? { chainId: s.chainId, safe: s.safe, state: s.stands === null ? 'left-behind' : 'staged', executeAfter: null, waitSeconds: s.waitSeconds }))])
  // Whoever finalized the home, also after the attempt ended or was dropped: what the account is follows from its chain (RC-27).
  const recovered = all.state === 'home_ready' || all.state === 'bound' || all.state === 'split'
  return { ...all, state: recovered ? all.state : a.decision === 'drop' ? 'dropped' : a.ended ? 'ended' : all.state, leftOut: a.leftOut.filter((s) => !apart(s)) }
}
