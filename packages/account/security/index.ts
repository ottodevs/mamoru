// otto/mamoru#493: how secure and recoverable an account is, from what Mamoru can read and nothing else.
//
// Inputs: the guardian status of the account's Safe on Base (GET /api/accounts/:key/guardian, read from chain by the
// operator: owners, threshold, the recovery module and its guardians, a recovery that waits) and whether the
// owner ticked that their passkey is backed up (the session's `passkeyBackup`). A Safe that is not on chain yet, a read that
// failed or no answer at all is `known: false`: the level is never guessed.
//
// Methods, by the account rule (one method can be lost and the account still signs or recovers; guardianMethods):
// - signing methods are the Safe's owners: the passkey, and any backup owner (the owner's own wallet, a second passkey);
// - the recovery method is a guardian of the recovery module: the recovery file (otto/mamoru#512) or a Safe the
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
export type SecurityStatus = GuardianStatusJson & { unusableOwners?: string[]; passkeysOn?: PasskeysOnSafe[] }

/**
 * otto/mamoru#613 (spec 018 RC-07): one Safe of the account and the passkeys that can approve there now: the owner each one
 * is (lowercase) and its credential id. A Safe that could not be read is left out, never listed as empty.
 */
export type PasskeysOnSafe = { chainId: number; passkeys: { owner: string; credentialId: string }[] }

export type SecurityLevel = 0 | 1 | 2 | 3

/** Why the account is at its level: the first thing missing, or 'complete'. */
export type SecurityReason = 'held-by-others' | 'recovery-waiting' | 'unknown-module' | 'unknown-guardian' | 'single-method' | 'no-second-signer' | 'no-recovery-file' | 'no-passkey-backup' | 'complete'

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
      /** Those owners' addresses, lowercase. */
      signingOwners: string[]
      /** Owners on the Safe that Mamoru cannot approve with yet (a second passkey): shown, never counted. */
      unusable: number
      /** Those owners' addresses, lowercase. */
      unusableOwners: string[]
      /** Of those, the passkeys that approve on some of the account's Safes and not on these others (chain ids). Absent: none. */
      partial?: { owner: string; missing: number[] }[]
      threshold: number
      /** One owner can be lost and the rest still reach the threshold. */
      secondSigner: boolean
      /** A guardian (the recovery file or a trusted Safe) can recover alone (module on, guardians not owners, at their threshold). */
      recoveryFile: boolean
      /** The owner ticked that their passkey is backed up. */
      passkeyBackup: boolean
      /** The account rule holds. */
      invariant: boolean
      /** A recovery of this Safe waits: the unix second after which it can be finalized, and the recovery module that holds it. */
      recoveryWaiting: { executeAfter: string; module?: string } | null
      items: SecurityItem[]
    }

/**
 * otto/mamoru#613 (spec 018 RC-08): the chains of the account's Safes where the passkey `owner` cannot approve yet, when it
 * can on another one. Empty: it can on every Safe that was read, or on none (Mamoru does not approve with it at all).
 */
export function passkeyMissingOn(status: SecurityStatus, owner: string): number[] {
  const on = (s: PasskeysOnSafe) => s.passkeys.some((p) => p.owner.toLowerCase() === owner.toLowerCase())
  const safes = status.passkeysOn ?? []
  return safes.some(on) ? safes.filter((s) => !on(s)).map((s) => s.chainId) : []
}

/**
 * otto/mamoru#615: a Safe's guardians that count as a way back into the account. A Safe of the team that one key can act for, or that is
 * not as it should be now, does not (`uncounted`): it can recover the account, and it can always be taken off, so nothing is allowed
 * because it is there. With none left nobody recovers, and the threshold is 0. Everything that asks whether an account has a second way
 * in counts with it.
 */
export function guardiansThatCount<T extends { guardians: readonly string[]; guardianThreshold: bigint | string }>(r: T, uncounted: (guardian: string) => boolean): T {
  const guardians = r.guardians.filter((g) => !uncounted(g))
  if (guardians.length === r.guardians.length) return r
  return { ...r, guardians, ...(guardians.length ? {} : { guardianThreshold: typeof r.guardianThreshold === 'bigint' ? 0n : '0' }) }
}

/** Those, as a status names them (`uncountedGuardians`), and the one that it says needs one key, in case an answer has only that. */
const uncountedOf = (status: SecurityStatus) => {
  const deployed = status.state === 'deployed' ? status : null
  const said = new Set([...(deployed?.uncountedGuardians ?? []), ...(deployed?.team?.on && deployed.team.keys === 1 && deployed.team.address ? [deployed.team.address] : [])].map((g) => g.toLowerCase()))
  return (guardian: string) => said.has(guardian.toLowerCase())
}

const int = (s: string): bigint | null => (/^[0-9]{1,78}$/.test(s) ? BigInt(s) : null)

/**
 * The account's security from its guardian status and the passkey-backup tick. `passkeyBackup` absent counts as not ticked: the top level
 * is only ever given for what was seen. Anything the status does not state well (an integer it cannot read, a threshold
 * above the owners) reads as the weaker case, never the stronger one.
 */
export function accountSecurity(status: SecurityStatus, passkeyBackup: boolean | undefined): AccountSecurity {
  if (status.state !== 'deployed') return { known: false, why: status.state }
  // One of its recovery modules was not read, and no recovery was seen: one may wait there.
  if (status.modulesNotRead?.length && !status.request) return { known: false, why: 'not-read' }
  const owners = status.owners.map((o) => o.toLowerCase())
  const threshold = int(status.threshold)
  const unusable = new Set((status.unusableOwners ?? []).map((o) => o.toLowerCase()))
  // Signing methods: owners Mamoru can sign with. An unusable owner still holds a seat but signs nothing.
  const signingOwners = owners.filter((o) => !unusable.has(o))
  const signing = signingOwners.length
  const unusableOnSafe = owners.length - signing
  const partial = owners.filter((o) => unusable.has(o)).flatMap((owner) => {
    const missing = passkeyMissingOn(status, owner)
    return missing.length ? [{ owner, missing }] : []
  })
  const secondSigner = threshold !== null && threshold >= 1n && BigInt(signing) - threshold >= 1n
  const counted = guardiansThatCount(status, uncountedOf(status))
  const guardianThreshold = int(counted.guardianThreshold)
  // otto/mamoru#615: one nobody has shown Mamoru whose it is can start a recovery as any other, so with one on the account the step
  // is not done, whatever else is there: it has to go first.
  const known = !unknownGuardians(status).length
  const independent = counted.guardians.filter((g) => !owners.includes(g.toLowerCase())).length
  // The guardians' independence is only taken from the operator's live check (owners outside the account, read now).
  const recoveryFile = known && status.moduleEnabled && status.guardiansIndependent === true && guardianThreshold !== null && guardianThreshold >= 1n && BigInt(independent) >= guardianThreshold
  const canSign = threshold !== null && threshold >= 1n && BigInt(signing) >= threshold
  // The operator's own count by the same rule must agree: either one saying no is no.
  const invariant = canSign && (secondSigner || recoveryFile) && status.methods.ok
  const backup = passkeyBackup === true
  const recoveryWaiting = waitingIn(status.request)
  // Spec 018 RC-38: what the owners count as says nothing when they are not this account's.
  const [level, reason]: [SecurityLevel, SecurityReason] = status.heldByOthers
    ? [0, 'held-by-others']
    : recoveryWaiting
      ? [0, 'recovery-waiting']
      : // otto/mamoru#615: a module Mamoru does not know can act for the Safe, and may hold a recovery nobody sees.
        status.moduleProblem
        ? [0, 'unknown-module']
      : // Said as what it is, and not as a method that is missing: nothing can be added beside it.
        !known
        ? [secondSigner && invariant ? 1 : 0, 'unknown-guardian']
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
    signingOwners,
    unusable: unusableOnSafe,
    unusableOwners: owners.filter((o) => unusable.has(o)),
    ...(partial.length ? { partial } : {}),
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

/** The steps in the order the stroke draws them. */
export const SECURITY_STEPS = ['passkey', 'second-signer', 'recovery-file', 'passkey-backup'] as const satisfies readonly SecurityItem['id'][]

/**
 * otto/mamoru#616: the level the account would have with step `id` done too. Each step fills its own segment whatever the
 * order; the level's name keeps the rule above, so a step out of order may leave it where it is.
 */
export function levelWith(s: Extract<AccountSecurity, { known: true }>, id: SecurityItem['id']): SecurityLevel {
  if (s.reason === 'held-by-others' || s.reason === 'recovery-waiting' || s.reason === 'unknown-module') return 0
  const done = (i: SecurityItem['id']) => i === id || s.items.some((x) => x.id === i && x.done)
  if (!done('passkey')) return 0
  const [signer, recovery] = [done('second-signer'), done('recovery-file')]
  const level = !signer && !recovery ? 0 : !(signer && recovery) ? 1 : !done('passkey-backup') ? 2 : 3
  // The operator's own count may hold the account lower (methods.ok): never promise less than it has now.
  return Math.max(level, s.level) as SecurityLevel
}

/** Which notice the app shows: urgent at level 0, a softer one at level 1, none above or while unknown. */
export function securityNotice(s: AccountSecurity | null | undefined): 'urgent' | 'soft' | null {
  if (!s || !s.known) return null
  if (s.level === 0) return 'urgent'
  if (s.level === 1) return 'soft'
  return null
}

/** otto/mamoru#615: the guardians on the account that nobody has shown Mamoru whose they are, in lower case. The one rule of it. */
export function unknownGuardians(status: SecurityStatus): string[] {
  if (status.state !== 'deployed' || !status.moduleEnabled) return []
  const found = new Set((status.foundGuardians ?? []).map((g) => g.toLowerCase()))
  const team = status.team?.on ? status.team.address?.toLowerCase() : undefined
  return status.guardians.map((g) => g.toLowerCase()).filter((g) => found.has(g) && g !== team)
}

// ---- otto/mamoru#594: the signers of the account, and whether one can be removed --------------------------------------

/** The recovery of a status as the owner is shown it: when it ends, and where it waits. */
const waitingIn = (q: { executeAfter: string; module?: string } | null | undefined) => (q ? { executeAfter: q.executeAfter, ...(q.module ? { module: q.module } : {}) } : null)

/**
 * otto/mamoru#615: a status that could not be read whole, with a recovery that was seen all the same: only that is known of the
 * account, so no step is said to be done or missing, and the level is the one of a recovery that waits. Null: none was seen.
 */
export function waitingUnread(status: SecurityStatus | undefined): Extract<AccountSecurity, { known: true }> | null {
  const recoveryWaiting = status?.state === 'not-read' ? waitingIn(status.request) : null
  if (!recoveryWaiting) return null
  return { known: true, level: 0, reason: 'recovery-waiting', signing: 0, signingOwners: [], unusable: 0, unusableOwners: [], threshold: 0, secondSigner: false, recoveryFile: false, passkeyBackup: false, invariant: false, recoveryWaiting, items: [] }
}

/** One signer as the security panel lists it. `primary`: the passkey that signs in (SafeWebAuthnSharedSigner). */
export type Signer =
  | { kind: 'passkey'; address: string; primary: true; usable: boolean }
  | { kind: 'passkey' | 'wallet' | 'signer'; address: string; primary: false; usable: boolean }
  /**
   * A guardian of the recovery module: the recovery file, or a Safe the owner trusts. `team`: Mamoru's own Safe; `found`: on the
   * Safe, and nobody has shown Mamoru whose it is (otto/mamoru#615).
   */
  | { kind: 'recovery-file'; address: string; team?: true; found?: true }

/**
 * The account's signers on its Base Safe: every owner (the passkey signer first, then the others as Safe lists them) and
 * the recovery file (each guardian of the module). `kinds`: what Mamoru knows of an owner it added (a wallet, a second
 * passkey); an owner it does not know is a plain 'signer'.
 */
export function signersOf(status: SecurityStatus, passkeySigner: string, kinds: Record<string, 'wallet' | 'passkey'> = {}): Signer[] {
  if (status.state !== 'deployed') return []
  const unusable = new Set((status.unusableOwners ?? []).map((o) => o.toLowerCase()))
  const me = passkeySigner.toLowerCase()
  const lowerKinds = Object.fromEntries(Object.entries(kinds).map(([k, v]) => [k.toLowerCase(), v]))
  const owners = status.owners.map((o) => o.toLowerCase())
  const out: Signer[] = []
  if (owners.includes(me)) out.push({ kind: 'passkey', address: me, primary: true, usable: !unusable.has(me) })
  for (const o of owners) {
    if (o === me) continue
    out.push({ kind: lowerKinds[o] ?? 'signer', address: o, primary: false, usable: !unusable.has(o) })
  }
  const found = unknownGuardians(status)
  if (status.moduleEnabled)
    for (const g of status.guardians.map((x) => x.toLowerCase())) out.push({ kind: 'recovery-file', address: g, ...(status.team?.on && status.team.address?.toLowerCase() === g ? { team: true as const } : found.includes(g) ? { found: true as const } : {}) })
  return out
}

/** SafeWebAuthnSharedSigner, the same address on every chain: the owner that is the passkey an account was created with. */
export const FIRST_PASSKEY_SIGNER = '0x94a4f6affbd8975951142c3999aeab7ecee555c2'

type Deployed = Extract<SecurityStatus, { state: 'deployed' }>
type Known = Extract<AccountSecurity, { known: true }>

/** `status` with `owner` (lower case) gone. methods.ok is the operator's count: said again from the same rule on what is left. */
const withoutOwner = (status: Deployed, owner: string): Deployed => {
  const owners = status.owners.filter((o) => o.toLowerCase() !== owner)
  return { ...status, owners, methods: { ...status.methods, signing: owners.length, ok: true } }
}

/**
 * What an account left as `after` is, and whether it still opens: a way to sign, and a second one or a way back that is the owner's. A
 * guardian nobody knows is none, and it does not take away the ones there are either. Null: it could not be read.
 */
function leftAs(after: Deployed): { security: Known; opens: boolean } | null {
  const unknown = unknownGuardians(after)
  const security = accountSecurity({ ...after, guardians: after.guardians.filter((g) => !unknown.includes(g.toLowerCase())) }, false)
  return security.known ? { security, opens: security.items.find((i) => i.id === 'passkey')?.done === true && (security.secondSigner || security.recoveryFile) } : null
}

/**
 * otto/mamoru#671: whether a Safe of the account read as `status` still opens without `owner`. For one that follows the home, where that
 * signer is gone already: what stops a removal at home, the first passkey or a recovery that waits, does not stop it there. Null: not read.
 */
export function opensWithout(status: SecurityStatus, owner: string): boolean | null {
  return status.state === 'deployed' ? (leftAs(withoutOwner(status, owner.toLowerCase()))?.opens ?? null) : null
}

export type RemovalVerdict =
  | { ok: true; after: Extract<AccountSecurity, { known: true }> }
  | { ok: false; code: 'SIGNER_REMOVE_SELF' | 'SIGNER_FIRST_PASSKEY' | 'SIGNER_ABSENT' | 'SIGNER_LAST_METHOD' | 'SIGNER_OTHER_NETWORKS' | 'RECOVERY_PENDING' | 'SIGNER_NOT_READ'; message: string }

/**
 * Whether `target` can go, and the account's security after it. The account rule must still hold after the removal
 * (two signing methods, or one and the recovery file), the primary passkey never removes itself, and nothing goes while
 * a recovery waits. The passkey the account was created with stays, whichever passkey asks: a Safe of the account that is
 * not on chain yet is created with it as an owner (its address says so), so it would be back there (otto/mamoru#613, until
 * the other networks follow the home from their first block: spec 018 T4, T5). `otherSafes`: the account has (or may have) a Safe on another network; those follow the owners but
 * not the recovery file, so an owner removal there must leave two signers Mamoru can sign with.
 */
export function removalVerdict(status: SecurityStatus, passkeySigner: string, target: { kind: 'owner' | 'recovery-file'; address: string }, otherSafes: boolean): RemovalVerdict {
  if (status.state !== 'deployed') return { ok: false, code: 'SIGNER_NOT_READ', message: 'Mamoru could not read your account just now. Try again.' }
  const t = target.address.toLowerCase()
  if (status.request) return { ok: false, code: 'RECOVERY_PENDING', message: 'A recovery of your account is waiting. Cancel it before you change your signers.' }
  let after: Deployed
  if (target.kind === 'owner') {
    if (t === passkeySigner.toLowerCase()) return { ok: false, code: 'SIGNER_REMOVE_SELF', message: 'The passkey you sign in with cannot remove itself.' }
    if (!status.owners.some((o) => o.toLowerCase() === t)) return { ok: false, code: 'SIGNER_ABSENT', message: 'That signer is not on your account.' }
    if (t === FIRST_PASSKEY_SIGNER) return { ok: false, code: 'SIGNER_FIRST_PASSKEY', message: 'Your first passkey cannot be removed yet. On a network your account has not used so far, your account would still open with it. Your other signers keep working.' }
    after = withoutOwner(status, t)
  } else {
    if (!status.guardians.some((g) => g.toLowerCase() === t)) return { ok: false, code: 'SIGNER_ABSENT', message: 'That recovery file is not on your account.' }
    const guardians = status.guardians.filter((g) => g.toLowerCase() !== t)
    after = { ...status, guardians, guardianThreshold: guardians.length ? '1' : '0', methods: { ...status.methods, recovery: guardians.length ? 1 : 0, ok: true } }
  }
  const left = leftAs(after)
  // It gave the owner no way in, so its going leaves the account no worse, whatever else there is: one nobody knows, or a Safe of the
  // team that does not count.
  const uncounted = target.kind === 'recovery-file' && (unknownGuardians(status).includes(t) || uncountedOf(status)(t))
  if (!left) return { ok: false, code: 'SIGNER_NOT_READ', message: 'Mamoru could not read your account just now. Try again.' }
  if (!uncounted && !left.opens) return { ok: false, code: 'SIGNER_LAST_METHOD', message: 'Your account would be left with one way in. Add another signer first, then remove this one.' }
  if (target.kind === 'owner' && otherSafes && !left.security.secondSigner) return { ok: false, code: 'SIGNER_OTHER_NETWORKS', message: 'Your account on other networks would keep one signer and no recovery file. Add another signer first, then remove this one.' }
  return { ok: true, after: left.security }
}
