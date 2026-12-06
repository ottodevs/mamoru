// otto/mamoru#493: how secure and recoverable an account is, from what Mamoru can read and nothing else.
//
// Inputs: the guardian status of the account's Safe on Base (GET /api/accounts/:key/guardian, read from chain by the
// operator: owners, threshold, the 7-day recovery module and its guardians, a recovery that waits) and whether the
// recovery kit of the account was saved (the session's `recoverySaved`). A Safe that is not on chain yet, a read that
// failed or no answer at all is `known: false`: the level is never guessed.
//
// Methods, by the account rule (one method can be lost and the account still signs or recovers; guardianMethods):
// - signing methods are the Safe's owners: the passkey, and any backup owner (the owner's own wallet, a second passkey);
// - the recovery method is the recovery file as guardian of the 7-day recovery module (otto/mamoru#512);
// - the recovery kit is public data that lets the owner reach the Safe without Mamoru. It is no key, so it never meets
//   the rule on its own; it is what the top level adds.
//
// Levels:
// - 0 at risk:   the rule is broken (one signing method and no recovery method), or a recovery of the Safe is waiting;
// - 1 basic:     the rule holds (a second signing method, or the recovery file);
// - 2 protected: a second signing method and the recovery file;
// - 3 fortified: level 2 and the recovery kit saved.
import type { GuardianStatusJson } from '../guardian/index.ts'

/**
 * The status as the Worker answers it: the operator's chain read, plus `unusableOwners`, owners Mamoru has no way to sign
 * with (a second passkey whose public key it never kept). They are on the Safe but never count as a signing method.
 */
export type SecurityStatus = GuardianStatusJson & { unusableOwners?: string[] }

export type SecurityLevel = 0 | 1 | 2 | 3

/** Why the account is at its level: the first thing missing, or 'complete'. */
export type SecurityReason = 'recovery-waiting' | 'single-method' | 'no-second-signer' | 'no-recovery-file' | 'no-kit' | 'complete'

/** One line of the checklist. */
export type SecurityItem = { id: 'passkey' | 'second-signer' | 'recovery-file' | 'kit'; done: boolean }

export type AccountSecurity =
  | { known: false; why: 'not-deployed' | 'not-read' }
  | {
      known: true
      level: SecurityLevel
      reason: SecurityReason
      /** The Safe's owners Mamoru can sign with (unusable ones left out). */
      signing: number
      threshold: number
      /** One owner can be lost and the rest still reach the threshold. */
      secondSigner: boolean
      /** The recovery file is a guardian that can recover alone (module on, guardians not owners, at their threshold). */
      recoveryFile: boolean
      kitSaved: boolean
      /** The account rule holds. */
      invariant: boolean
      /** A recovery of this Safe waits: the unix second after which it can be finalized. */
      recoveryWaiting: { executeAfter: string } | null
      items: SecurityItem[]
    }

const int = (s: string): bigint | null => (/^[0-9]{1,78}$/.test(s) ? BigInt(s) : null)

/**
 * The account's security from its guardian status and the kit flag. `kitSaved` absent counts as not saved: the top level
 * is only ever given for what was seen. Anything the status does not state well (an integer it cannot read, a threshold
 * above the owners) reads as the weaker case, never the stronger one.
 */
export function accountSecurity(status: SecurityStatus, kitSaved: boolean | undefined): AccountSecurity {
  if (status.state !== 'deployed') return { known: false, why: status.state }
  const owners = status.owners.map((o) => o.toLowerCase())
  const threshold = int(status.threshold)
  const unusable = new Set((status.unusableOwners ?? []).map((o) => o.toLowerCase()))
  // Signing methods: owners Mamoru can sign with. An unusable owner still holds a seat but signs nothing.
  const signing = owners.filter((o) => !unusable.has(o)).length
  const secondSigner = threshold !== null && threshold >= 1n && BigInt(signing) - threshold >= 1n
  const guardianThreshold = int(status.guardianThreshold)
  const independent = status.guardians.filter((g) => !owners.includes(g.toLowerCase())).length
  const recoveryFile = status.moduleEnabled && guardianThreshold !== null && guardianThreshold >= 1n && BigInt(independent) >= guardianThreshold
  const canSign = threshold !== null && threshold >= 1n && BigInt(signing) >= threshold
  // The operator's own count by the same rule must agree: either one saying no is no.
  const invariant = canSign && (secondSigner || recoveryFile) && status.methods.ok
  const kit = kitSaved === true
  const recoveryWaiting = status.request ? { executeAfter: status.request.executeAfter } : null
  const [level, reason]: [SecurityLevel, SecurityReason] = recoveryWaiting
    ? [0, 'recovery-waiting']
    : !invariant
      ? [0, 'single-method']
      : !(secondSigner && recoveryFile)
        ? [1, secondSigner ? 'no-recovery-file' : 'no-second-signer']
        : !kit
          ? [2, 'no-kit']
          : [3, 'complete']
  return {
    known: true,
    level,
    reason,
    signing,
    threshold: threshold === null ? 0 : Number(threshold),
    secondSigner,
    recoveryFile,
    kitSaved: kit,
    invariant,
    recoveryWaiting,
    items: [
      { id: 'passkey', done: canSign },
      { id: 'second-signer', done: secondSigner },
      { id: 'recovery-file', done: recoveryFile },
      { id: 'kit', done: kit },
    ],
  }
}

/** Which notice the app shows: urgent at level 0, a softer one at level 1, none above or while unknown. */
export function securityNotice(s: AccountSecurity | null | undefined): 'urgent' | 'soft' | null {
  if (!s || !s.known) return null
  if (s.level === 0) return 'urgent'
  if (s.level === 1) return 'soft'
  return null
}
