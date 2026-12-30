// otto/mamoru#613 (spec 018 RC-24): how a recovery this operator relayed stands, for the device that asked for it. From the
// record alone, with no read of the chain: a page that is open asks once a minute, with no session.
import type { RecoveryProgressView } from '@mamoru/domain'
import type { RecoveryRecord } from './guardian-recovery.ts'

/** How the account's last recovery ended without a new owner alone: the record itself is dropped then, and its lock with it. */
export type EndedRecovery = Pick<RecoveryRecord, 'chainId' | 'safe' | 'owner' | 'module' | 'requestedAt' | 'executeAfter'> & {
  /** `changed`: no request waits and the owners are others, the new passkey among them. */
  how: 'cancelled' | 'changed'
}

type Target = RecoveryProgressView['targets'][number]
/** Without the network's name, which is the Worker's to write. */
export type RecoveryStands = Omit<RecoveryProgressView, 'targets' | 'leftOut'> & { targets: Omit<Target, 'network'>[] }

function stands(r: Pick<RecoveryRecord, 'chainId' | 'safe' | 'requestedAt' | 'executeAfter'>, state: RecoveryProgressView['state'], target: Target['state'], waitSeconds: number): RecoveryStands {
  const executeAfter = r.executeAfter === '0' ? null : r.executeAfter
  return { state, startedAt: r.requestedAt, readyAt: executeAfter, targets: [{ chainId: r.chainId, safe: r.safe, state: target, executeAfter, waitSeconds }] }
}

export function recoveryStands(rec: RecoveryRecord, waitSeconds: number): RecoveryStands {
  switch (rec.state) {
    case 'sending':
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
