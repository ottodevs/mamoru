// otto/mamoru#493: how secure and recoverable an account is, from what Mamoru can read and nothing else.
//
// Inputs: the guardian status of the account's Safe on Base (GET /api/accounts/:key/guardian, read from chain by the
// operator: owners, threshold, the 7-day recovery module and its guardians, a recovery that waits) and whether the
// owner ticked that their passkey is backed up (the session's `passkeyBackup`). A Safe that is not on chain yet, a read that
// failed or no answer at all is `known: false`: the level is never guessed.
//
// Methods, by the account rule (one method can be lost and the account still signs or recovers; guardianMethods):
// - signing methods are the Safe's owners: the passkey, and any backup owner (the owner's own wallet, a second passkey);
// - the recovery method is a guardian of the 7-day recovery module: the recovery file (otto/mamoru#512) or a Safe the
//   owner trusts (a multisig of people they choose, checked by ERC-1271);
// - the passkey backup is the owner's own word that their passkey is synced or copied (iCloud Keychain, Google Password
//   Manager, a password manager). Mamoru cannot see it, so it never meets the rule on its own; it is what the top level
//   adds. It replaced the recovery kit, which holds public data only.
//
// Levels:
// - 0 at risk:   the rule is broken (one signing method and no recovery method), or a recovery of the Safe is waiting;
// - 1 basic:     the rule holds (a second signing method, or the recovery file);
// - 2 protected: a second signing method and the recovery file;
// - 3 fortified: level 2 and the passkey backup ticked.
import type { GuardianStatusJson } from '../guardian/index.ts'

/**
 * The status as the Worker answers it: the operator's chain read, plus `unusableOwners`, owners Mamoru has no way to sign
 * with (a second passkey whose public key it never kept). They are on the Safe but never count as a signing method.
 */
export type SecurityStatus = GuardianStatusJson & { unusableOwners?: string[] }

export type SecurityLevel = 0 | 1 | 2 | 3

/** Why the account is at its level: the first thing missing, or 'complete'. */
export type SecurityReason = 'recovery-waiting' | 'single-method' | 'no-second-signer' | 'no-recovery-file' | 'no-passkey-backup' | 'complete'

/** One line of the checklist. */
export type SecurityItem = { id: 'passkey' | 'second-signer' | 'recovery-file' | 'passkey-backup'; done: boolean }

export type AccountSecurity =
  | { known: false; why: 'not-deployed' | 'not-read' }
  | {
      known: true
      level: SecurityLevel
      reason: SecurityReason
      /** The Safe's owners Mamoru can sign with (unusable ones left out). */
      signing: number
      /** Owners on the Safe that Mamoru cannot approve with yet (a second passkey): shown, never counted. */
      unusable: number
      /** Those owners' addresses, lowercase. */
      unusableOwners: string[]
      threshold: number
      /** One owner can be lost and the rest still reach the threshold. */
      secondSigner: boolean
      /** A guardian (the recovery file or a trusted Safe) can recover alone (module on, guardians not owners, at their threshold). */
      recoveryFile: boolean
      /** The owner ticked that their passkey is backed up. */
      passkeyBackup: boolean
      /** The account rule holds. */
      invariant: boolean
      /** A recovery of this Safe waits: the unix second after which it can be finalized. */
      recoveryWaiting: { executeAfter: string } | null
      items: SecurityItem[]
    }

const int = (s: string): bigint | null => (/^[0-9]{1,78}$/.test(s) ? BigInt(s) : null)

/**
 * The account's security from its guardian status and the passkey-backup tick. `passkeyBackup` absent counts as not ticked: the top level
 * is only ever given for what was seen. Anything the status does not state well (an integer it cannot read, a threshold
 * above the owners) reads as the weaker case, never the stronger one.
 */
export function accountSecurity(status: SecurityStatus, passkeyBackup: boolean | undefined): AccountSecurity {
  if (status.state !== 'deployed') return { known: false, why: status.state }
  const owners = status.owners.map((o) => o.toLowerCase())
  const threshold = int(status.threshold)
  const unusable = new Set((status.unusableOwners ?? []).map((o) => o.toLowerCase()))
  // Signing methods: owners Mamoru can sign with. An unusable owner still holds a seat but signs nothing.
  const signing = owners.filter((o) => !unusable.has(o)).length
  const unusableOnSafe = owners.length - signing
  const secondSigner = threshold !== null && threshold >= 1n && BigInt(signing) - threshold >= 1n
  const guardianThreshold = int(status.guardianThreshold)
  const independent = status.guardians.filter((g) => !owners.includes(g.toLowerCase())).length
  // The guardians' independence is only taken from the operator's live check (owners outside the account, read now).
  const recoveryFile = status.moduleEnabled && status.guardiansIndependent === true && guardianThreshold !== null && guardianThreshold >= 1n && BigInt(independent) >= guardianThreshold
  const canSign = threshold !== null && threshold >= 1n && BigInt(signing) >= threshold
  // The operator's own count by the same rule must agree: either one saying no is no.
  const invariant = canSign && (secondSigner || recoveryFile) && status.methods.ok
  const backup = passkeyBackup === true
  const recoveryWaiting = status.request ? { executeAfter: status.request.executeAfter } : null
  const [level, reason]: [SecurityLevel, SecurityReason] = recoveryWaiting
    ? [0, 'recovery-waiting']
    : !invariant
      ? [0, 'single-method']
      : !(secondSigner && recoveryFile)
        ? [1, secondSigner ? 'no-recovery-file' : 'no-second-signer']
        : !backup
          ? [2, 'no-passkey-backup']
          : [3, 'complete']
  return {
    known: true,
    level,
    reason,
    signing,
    unusable: unusableOnSafe,
    unusableOwners: owners.filter((o) => unusable.has(o)),
    threshold: threshold === null ? 0 : Number(threshold),
    secondSigner,
    recoveryFile,
    passkeyBackup: backup,
    invariant,
    recoveryWaiting,
    items: [
      { id: 'passkey', done: canSign },
      { id: 'second-signer', done: secondSigner },
      { id: 'recovery-file', done: recoveryFile },
      { id: 'passkey-backup', done: backup },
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
