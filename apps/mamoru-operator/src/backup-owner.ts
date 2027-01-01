// otto/mamoru#507: the relay of the owner-signed `addOwnerWithThreshold(backup, 1)` on one chain (#493, #494).
//
// The Worker checked the backup's proof of possession (a single-use nonce it issued) before it asks for a prepare, and
// signs the request like every account route. This side never takes a transaction from the caller: it reads the Safe,
// builds the one transaction a backup needs (`addOwnerWithThreshold(backup, 1)`, from the Safe to itself, no value, no
// refund), holds it for a few minutes under a prepare id, and on submit sends exactly that transaction with the passkey's
// signature over its hash. Nothing else can be relayed through these routes.
//
// The threshold stays 1 and nothing here touches a guard or a module: the passkey still signs everything alone, and a
// withdrawal is never blocked by this change.
import { randomBytes } from 'node:crypto'
import { getAddress, isAddress, isAddressEqual, toHex, zeroAddress, type Hex, type PublicClient, type TransactionReceipt } from 'viem'
import { secondsToBlocks, type Address, type OwnerSignature } from '@mamoru/domain'
import { address, safeAbi, type Registry } from '@mamoru/registry'
import { approvalSignature, verifyApproval, type ApprovingSigner } from '@mamoru/account/passkey-owner'
import { createSignerTx, execCall, resolveApprover, signerSeen, UNREAD, type Approver } from './approver.ts'
import { execTransactionData, type SafeTx } from '@mamoru/account/safe'
import { BackupOwnerError, changeLanded, followerBackup, isAddOwnerOnly, isOwnerChangeOnly, planBackupOwner, planRemoveOwner, readSafe, safeTxHashOf, sameOwners, SENTINEL, verifyBackupProof, type BackupProof, type OwnerChange, type OwnerClient, type FollowerBackup, type SafeTarget, type VerifiedBackup } from '@mamoru/account/backup-owner'
import { guardianMethods, readGuardian, type GuardianClient } from '@mamoru/account/guardian'
import { guardiansThatCount } from '@mamoru/account/security'

/** How long a prepared backup add can be signed. */
export const BACKUP_PREPARE_TTL_MS = 5 * 60_000
/** Prepared adds held at once, across accounts. */
export const BACKUP_MAX_PREPARED = 200
/** Safe 1.4.1 ExecutionSuccess(bytes32 txHash, uint256 payment). */
export const EXECUTION_SUCCESS_TOPIC = '0x442e715f626346e8c54381002da614f62bee8d27386535b2521ec8540898556e'

/** A refusal with its HTTP status and stable code; the operator turns it into its HttpError. */
export class BackupOwnerRefusal extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** The transaction it is about, when one was sent. */
    readonly txHash?: Hex,
    /** That one was mined and undone: it changed nothing. */
    readonly undone?: true,
  ) {
    super(message)
    this.name = 'BackupOwnerRefusal'
  }
}

function refuse(status: number, code: string, message: string): never {
  throw new BackupOwnerRefusal(status, code, message)
}

/** How old a backup's proof may be when a prepare checks it again (the Worker's challenge lives as long). */
export const BACKUP_PROOF_MAX_AGE_MS = 10 * 60_000

/**
 * What a prepare body carries (from the Worker). `proof`, `nonce`, `issuedAt`: the backup's signed challenge, which the
 * Worker already checked and spent; checked again here (not its single use, which only the Worker can know), so a
 * request that did not come with a proof for this account adds nothing. `intendedOwners`: the account's owner set once
 * the backup is added, in order; required for every Safe but the home.
 */
export type BackupPrepareBody = { backup?: unknown; intendedOwners?: unknown; proof?: unknown; nonce?: unknown; issuedAt?: unknown; chainId?: unknown; /** otto/mamoru#594: the owner to remove instead of a backup to add. */ remove?: unknown }

export type BackupOwnerToSign = {
  prepareId: string
  safe: Address
  chainId: number
  safeTxHash: Hex
  /** The whole Safe transaction, so the Worker and the browser can rebuild the hash and check it adds only the backup. */
  tx: { to: Address; value: '0'; data: Hex; operation: 0; nonce: string }
  /** The owner this change adds or (`op: 'remove'`) removes. */
  backup: Address
  owners: Address[]
  expectedOwners: Address[]
  expiresAt: string
  /** otto/mamoru#594: a removal (`removeOwner(prev, backup, 1)`); absent for an add. */
  op?: 'remove'
  prev?: Address
}

/** A submit as the Worker forwards it: the passkey's assertion and the backup the Worker named (#539). */
export type BackupSubmitBody = OwnerSignature & { namedBackup?: unknown; chainId?: unknown; /** otto/mamoru#594: the owner the Worker recorded as being removed. */ namedRemove?: unknown }

export type BackupOwnerDone = { state: 'done'; chainId: number; safe: Address; backup: Address; owners: Address[]; txHash?: Hex; op?: 'remove' }

/**
 * otto/mamoru#498 (P1-3): an add whose transaction was signed for the relayer and may have been broadcast, while the chain
 * has not said yet whether it ran. Persisted on the account (written before the transaction leaves, Relayer.send
 * onSigned), so a restart keeps it. While it is there the account's owner-set lock stays taken (Operator.ownerSetLock):
 * no sibling setup or remote registration can read the owners the add is about to change. Cleared only by a read of the
 * chain at one block that shows the add ran (the backup is an owner), or that it never can: the Safe's nonce moved past
 * it. A relayer transaction that was mined without the add (reverted, replaced) does not clear it: the signed add is
 * valid from any sender until the Safe's nonce moves, and its calldata may be public, so the operator sends `exec` again
 * (tickBackupInFlight, at most BACKUP_MAX_RESENDS times) and keeps the lock meanwhile.
 */
export type BackupInFlight = { safe: Address; backup: Address; safeTxHash: Hex; safeNonce: string; hash: Hex; relayerNonce: number; at: string; exec: Hex; resends?: number; /** otto/mamoru#594: a removal of `backup`: landed once it is no owner. */ op?: 'remove' }

/** Sends of an add in flight after the first, before it is only alerted (the lock stays; runbook: docs/backup-owner-in-flight.md). */
export const BACKUP_MAX_RESENDS = 3

/**
 * otto/mamoru#539: how far under the head (in chain time: 30 blocks of 200 ms on Base) an add in flight is read before it is called
 * landed or dropped. Base's head is unsafe (a reorg can undo it); a few blocks under it, the decision that frees the
 * owner-set lock (and lets the Worker record the owner set) holds.
 */
export const BACKUP_CONFIRM_SECONDS = 6
/** How long a submit waits for its add to be BACKUP_CONFIRM_SECONDS deep before it answers pending; and how often it looks. */
export const BACKUP_CONFIRM_WAIT_MS = 20_000
export const BACKUP_CONFIRM_POLL_MS = 2_000

/**
 * What the chain says of an add in flight. `resend`: the relayer's transaction was mined without the add and the Safe's
 * nonce has not moved: the add can still run, by anyone, and is sent again.
 */
export type InFlightOutcome = { kind: 'landed'; owners: Address[] } | { kind: 'dropped'; why: string } | { kind: 'pending'; why: string; resend?: true; confirming?: true }

/** Where the relay keeps the add in flight of each account (the operator's state file). `set` throws when it cannot persist. */
export type InFlightStore = {
  get(accountKey: string): BackupInFlight | undefined
  set(accountKey: string, rec: BackupInFlight): void
  clear(accountKey: string): void
}

type Prepared = { prepareId: string; accountKey: string; safe: Address; backup: Address; tx: SafeTx; safeTxHash: Hex; owners: Address[]; expectedOwners: Address[]; expires: number; change: OwnerChange; /** Of a removal: the Safe as it would be after it, for the account rule. */ left?: Parameters<typeof guardianMethods>[0] }

const changeOf = (rec: { backup: Address; op?: 'remove' }) => ({ op: rec.op === 'remove' ? ('remove' as const) : ('add' as const), owner: rec.backup })

export type BackupRelayDeps = {
  chainId: number
  registry: Registry
  client: PublicClient
  /** The relayer's address (simulation `from`). */
  relayer: () => Address
  /**
   * Sends one transaction from the relayer and waits for its receipt. `onSigned` runs with the signed transaction's hash
   * and relayer nonce before it is broadcast; if it throws, nothing is broadcast (Relayer.send).
   */
  send: (tx: { to: Address; data: Hex }, onSigned: (hash: Hex, nonce: number) => void) => Promise<{ hash: Hex; receipt: TransactionReceipt }>
  /** otto/mamoru#498: the persisted add in flight per account. */
  inFlight: InFlightStore
  /** otto/mamoru#615: the guardian is a Safe of the team that does not count now: no way back to count on when a signer goes. */
  uncounted: (guardian: string) => boolean
  now?: () => number
  /** otto/mamoru#539: blocks under the head an add in flight is read at (default: BACKUP_CONFIRM_SECONDS of this chain). */
  confirmations?: bigint
  sleep?: (ms: number) => Promise<void>
}

/** The account a request is about, as the operator rebuilt it from the signed context. */
export type BackupAccount = {
  accountKey: string
  safe: Address
  role: SafeTarget['role']
  webauthn: { x: bigint; y: bigint }
  /** otto/mamoru#613: the key that approves, when the account may approve with any of its passkeys. Absent: `webauthn`, the creation passkey. */
  approver?: { x: bigint; y: bigint }
  /**
   * otto/mamoru#615: whether a guardian of the account is one nobody has shown Mamoru whose it is (`foundGuardians` of a status).
   * It is never the way back that stays, and it can always be taken off. Absent: not said, and none is.
   */
  found?: (guardian: string) => boolean
  /** otto/mamoru#671: the home could not be read, so no guardian of another Safe counts now, and that is said as "not now". */
  homeUnread?: true
  /**
   * otto/mamoru#508: runs right before the send, after the simulation: a following Safe's operator reads the home's owners
   * on Base again and throws (a BackupOwnerRefusal) when they are not the set this add ends with. Nothing is sent then.
   */
  beforeSend?: (expectedOwners: Address[]) => Promise<void>
}

/** Parses the backup address of a prepare: a plain address, not a reserved one, not the passkey signer, not the Safe itself. */
export function parseBackup(raw: unknown, safe: Address, registry: Registry): Address {
  if (typeof raw !== 'string' || !isAddress(raw, { strict: false })) refuse(400, 'BAD_REQUEST', 'the backup is not an address')
  const b = getAddress(raw as string)
  if (isAddressEqual(b, zeroAddress) || isAddressEqual(b, SENTINEL) || isAddressEqual(b, safe) || isAddressEqual(b, address('SafeWebAuthnSharedSigner', registry))) {
    refuse(400, 'BACKUP_NOT_ALLOWED', 'this address cannot be an owner of the account')
  }
  return b
}

function parseOwners(raw: unknown): Address[] | null {
  if (raw === undefined || raw === null) return null
  if (!Array.isArray(raw) || raw.length < 2 || raw.length > 10 || !raw.every((o) => typeof o === 'string' && isAddress(o, { strict: false }))) refuse(400, 'BAD_REQUEST', 'the owner set is not a list of addresses')
  return (raw as string[]).map((o) => getAddress(o))
}

/**
 * One chain's relay. The caller (Operator) decides first whether the account may have a backup at all (`gate`), so this
 * class only knows Safes, never policies.
 */
export class BackupOwnerRelay {
  private readonly prepared = new Map<string, Prepared>()
  /** The last settled outcome per account (by its add's hash), for a submit whose record the tick settled first. */
  private readonly settled = new Map<string, { safeTxHash: Hex; out: InFlightOutcome }>()
  /** Accounts whose add is being sent right now (a submit, or a settle's resend). */
  private readonly sending = new Set<string>()
  private readonly now: () => number
  private readonly confirmations: bigint
  private readonly sleep: (ms: number) => Promise<void>

  constructor(private readonly deps: BackupRelayDeps) {
    this.now = deps.now ?? Date.now
    this.confirmations = deps.confirmations ?? secondsToBlocks(deps.chainId, BACKUP_CONFIRM_SECONDS)
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)))
  }

  /** Spec 018 RC-33: the account's prepares go with the signers that asked for them. */
  forget(accountKey: string): void {
    for (const [id, p] of this.prepared) if (p.accountKey === accountKey) this.prepared.delete(id)
  }

  private get ownerClient(): OwnerClient {
    return this.deps.client as unknown as OwnerClient
  }

  /** Spec 018 RC-03, RC-05: the signer of this change, an owner of the Safe as just read; `create`: its proxy has no code here yet. */
  private async signerOf(account: BackupAccount, owners: readonly Address[]): Promise<Approver> {
    const c = await resolveApprover(this.deps.client, account.webauthn, account.approver, owners, this.deps.registry)
    if (c.refusal) refuse(c.refusal.status, c.refusal.code, c.refusal.message)
    return c as Approver
  }

  async prepare(account: BackupAccount, body: BackupPrepareBody): Promise<BackupOwnerToSign> {
    if (body?.remove !== undefined) return this.prepareRemove(account, body)
    const backup = parseBackup(body?.backup, account.safe, this.deps.registry)
    const intended = parseOwners(body?.intendedOwners)
    // Home first: every other Safe of the account is matched to the set the home ended with, in order (#494).
    if (account.role !== 'home' && !intended) refuse(409, 'BACKUP_HOME_FIRST', 'add the backup on Base first')
    await this.notInFlight(account.accountKey)
    const read = await readSafe(this.ownerClient, account.safe)
    if (read.kind === 'unread') refuse(503, 'BACKUP_READ_UNAVAILABLE', 'your Safe could not be read just now: nothing was prepared, try again in a minute')
    if (read.kind === 'none') refuse(409, 'BACKUP_SAFE_NOT_DEPLOYED', 'this Safe is not created yet: nothing to sign here')
    const { signer } = await this.signerOf(account, read.kind === 'safe' ? read.owners : [])
    // otto/mamoru#508: a Safe that follows the home adds the home's newest owner, already proven when the home took it:
    // only that owner, and only so this Safe ends with the home's set in the home's order (checked below).
    const verified = account.role === 'home' ? await this.checkProof(account.safe, backup, body) : this.follower(backup, intended!)
    const target: SafeTarget = { chainId: this.deps.chainId, safe: account.safe, role: account.role }
    // otto/mamoru#508: a follower that already holds the backup is in sync only with the home's set in the home's order.
    if (intended && read.owners.some((o) => isAddressEqual(o, backup)) && !sameOwners(read.owners, intended)) {
      refuse(409, 'BACKUP_ORDER_MISMATCH', 'this Safe does not hold the same owners, in the same order, as your Safe on Base: nothing was prepared')
    }
    const [step] = planBackupOwner([target], [read], verified, this.deps.registry, signer.address).steps
    if (!step || step.kind === 'present') refuse(409, 'BACKUP_PRESENT', 'this backup is already an owner here')
    if (step!.kind === 'blocked') refuse(409, 'BACKUP_BLOCKED', `nothing can be added here (${step!.reason})`)
    if (step!.kind !== 'add') refuse(409, 'BACKUP_BLOCKED', 'nothing can be added here')
    const add = step as Extract<typeof step, { kind: 'add' }>
    if (intended && !sameOwners(add.expectedOwners, intended)) {
      refuse(409, 'BACKUP_ORDER_MISMATCH', 'this Safe would not end with the same owners, in the same order, as your Safe on Base: nothing was prepared')
    }
    if (!isAddOwnerOnly(add.tx, account.safe, backup)) throw new Error('backup-owner: the planned transaction is not the add alone')
    return this.hold(account, { op: 'add', owner: backup }, add.tx, add.safeTxHash, read.owners, add.expectedOwners)
  }

  /**
   * otto/mamoru#594: the removal of one owner, the other owner change this relay sends: `removeOwner(prev, owner, 1)` from
   * the Safe to itself, built here from a fresh read. Never the owner that signs it, and never one that leaves this Safe
   * without two methods (two owners, or one and the recovery file's guardian on this chain): read here, fail closed. A
   * Safe that follows the home must end with the home's set (`intendedOwners`), as for an add.
   */
  private async prepareRemove(account: BackupAccount, body: BackupPrepareBody): Promise<BackupOwnerToSign> {
    if (typeof body.remove !== 'string' || !isAddress(body.remove, { strict: false })) refuse(400, 'BAD_REQUEST', 'the signer to remove is not an address')
    const owner = getAddress(body.remove as string)
    // otto/mamoru#613: with another passkey approving, the one the account was created with is removed like any other owner
    // (a stolen first passkey). With none named it is the one that signs.
    if (!account.approver && isAddressEqual(owner, address('SafeWebAuthnSharedSigner', this.deps.registry))) refuse(409, 'SIGNER_REMOVE_SELF', 'the passkey that signs cannot remove itself')
    const intended = Array.isArray(body.intendedOwners) && body.intendedOwners.length >= 1 && body.intendedOwners.length <= 10 && body.intendedOwners.every((o) => typeof o === 'string' && isAddress(o, { strict: false })) ? (body.intendedOwners as string[]).map((o) => getAddress(o)) : null
    if (body.intendedOwners !== undefined && !intended) refuse(400, 'BAD_REQUEST', 'the owner set is not a list of addresses')
    if (account.role !== 'home' && !intended) refuse(409, 'BACKUP_HOME_FIRST', 'remove the signer on Base first')
    await this.notInFlight(account.accountKey)
    const g = await readGuardian(this.deps.client as unknown as GuardianClient, account.safe, this.deps.registry)
    if (g.kind === 'unread') refuse(503, 'BACKUP_READ_UNAVAILABLE', 'your Safe could not be read just now: nothing was prepared, try again in a minute')
    if (g.kind === 'none') refuse(409, 'BACKUP_SAFE_NOT_DEPLOYED', 'this Safe is not created yet: nothing to sign here')
    const read = g as Extract<typeof g, { kind: 'safe' }>
    const { signer } = await this.signerOf(account, read.owners)
    // A recovery that waits ends with its own owners: nothing is removed under it (the passkey cancels it first).
    if (read.requests.length) refuse(409, 'RECOVERY_PENDING', 'a recovery is waiting on this account: cancel it first')
    const target: SafeTarget = { chainId: this.deps.chainId, safe: account.safe, role: account.role }
    const step = planRemoveOwner(target, read, owner, this.deps.registry, signer.address)
    if (step.kind === 'absent') refuse(409, 'SIGNER_ABSENT', 'this signer is not on this Safe')
    if (step.kind === 'blocked') refuse(409, step.reason === 'PASSKEY_SIGNER' ? 'SIGNER_REMOVE_SELF' : 'BACKUP_BLOCKED', step.reason === 'PASSKEY_SIGNER' ? 'the passkey that signs cannot remove itself' : `nothing can be removed here (${step.reason})`)
    const rm = step as Extract<typeof step, { kind: 'remove' }>
    if (intended && !sameOwners(rm.expectedOwners, intended)) refuse(409, 'BACKUP_ORDER_MISMATCH', 'this Safe would not end with the same owners, in the same order, as your Safe on Base: nothing was prepared')
    // The account rule on this Safe after the removal: one method can be lost and the rest still sign or recover.
    const left = { ...read, owners: rm.expectedOwners }
    this.stillRecovers(account, left)
    if (!isOwnerChangeOnly(rm.tx, account.safe, { op: 'remove', owner, prev: rm.prev })) throw new Error('backup-owner: the planned transaction is not the removal alone')
    return this.hold(account, { op: 'remove', owner, prev: rm.prev }, rm.tx, rm.safeTxHash, read.owners, rm.expectedOwners, left)
  }

  /** Asked at the prepare, at the send and once it is signed, with no read: the guardians on a Safe change only with its nonce, but the team's Safe can stop counting without it. */
  private stillRecovers(account: Pick<BackupAccount, 'found' | 'homeUnread'>, left: Parameters<typeof guardianMethods>[0]): void {
    if (guardianMethods(guardiansThatCount(left, (g) => this.deps.uncounted(g) || !!account.found?.(g))).ok) return
    if (account.homeUnread) refuse(503, 'BACKUP_READ_UNAVAILABLE', 'your account on Base could not be read just now: nothing was sent, try again in a minute')
    refuse(409, 'SIGNER_LAST_METHOD', 'removing this signer would leave this Safe with one way to sign and no way to recover: add another signer first')
  }

  private hold(account: BackupAccount, change: OwnerChange, tx: SafeTx, safeTxHash: Hex, owners: Address[], expectedOwners: Address[], left?: Prepared['left']): BackupOwnerToSign {
    this.sweep()
    if (this.prepared.size >= BACKUP_MAX_PREPARED) refuse(503, 'BACKUP_BUSY', 'too many approvals are waiting, try again in a minute')
    // One open prepare per account: a new one replaces the old (same nonce, the old signature would be stale anyway).
    for (const [id, p] of this.prepared) if (p.accountKey === account.accountKey) this.prepared.delete(id)
    const prepareId = toHex(randomBytes(16)).slice(2)
    const expires = this.now() + BACKUP_PREPARE_TTL_MS
    this.prepared.set(prepareId, { prepareId, accountKey: account.accountKey, safe: account.safe, backup: change.owner, tx, safeTxHash, owners, expectedOwners, expires, change, ...(left ? { left } : {}) })
    return {
      prepareId,
      safe: account.safe,
      chainId: this.deps.chainId,
      safeTxHash,
      tx: { to: tx.to, value: '0', data: tx.data, operation: 0, nonce: tx.nonce.toString() },
      backup: change.owner,
      owners,
      expectedOwners,
      expiresAt: new Date(expires).toISOString(),
      ...(change.op === 'remove' ? { op: 'remove' as const, prev: change.prev } : {}),
    }
  }

  async submit(account: BackupAccount, body: BackupSubmitBody): Promise<BackupOwnerDone> {
    const p = body && typeof body.prepareId === 'string' ? this.prepared.get(body.prepareId) : undefined
    if (!p || p.accountKey !== account.accountKey || !isAddressEqual(p.safe, account.safe)) refuse(404, 'PREPARE_NOT_FOUND', 'that approval is not known, tap again')
    const held = p!
    // Single use: whatever happens next, this prepare is gone.
    this.prepared.delete(held.prepareId)
    // otto/mamoru#539: only the add of the backup the Worker named (account_owner_sets) is sent. A prepare the Worker
    // refused to name (another backup was named first) stays held here, but its add could never be recorded.
    // otto/mamoru#594: a removal is sent only for the owner the Worker recorded as being removed (namedRemove).
    const named = held.change.op === 'remove' ? body.namedRemove : body.namedBackup
    if (typeof named !== 'string' || !isAddress(named, { strict: false }) || !isAddressEqual(getAddress(named), held.backup)) {
      refuse(409, 'BACKUP_NOT_NAMED', 'this signer change is not the one your account is making now: nothing was sent, start again')
    }
    await this.notInFlight(account.accountKey)
    if (held.expires < this.now()) refuse(410, 'PREPARE_EXPIRED', 'that approval expired, tap again')
    if (!isOwnerChangeOnly(held.tx, account.safe, held.change) || safeTxHashOf(account.safe, this.deps.chainId, held.tx) !== held.safeTxHash) throw new Error('backup-owner: the held transaction changed')
    // Which owner the approving passkey is depends on the Safe's owners now (spec 018 RC-03): read before its signature is checked.
    const early = account.approver ? await readSafe(this.ownerClient, account.safe) : null
    if (early && early.kind !== 'safe') refuse(503, 'BACKUP_READ_UNAVAILABLE', 'your Safe could not be read just now: nothing was sent, try again in a minute')
    const { signer, create } = await this.signerOf(account, early?.kind === 'safe' ? early.owners : [])
    // The passkey that signs cannot remove itself, whichever one prepared the removal.
    if (held.change.op === 'remove' && isAddressEqual(held.change.owner, signer.address)) refuse(409, 'SIGNER_REMOVE_SELF', 'the passkey that signs cannot remove itself')
    let signature: Hex
    try {
      signature = approvalSignature(body, held.safeTxHash, signer, this.deps.registry)
    } catch {
      refuse(400, 'BAD_SIGNATURE', 'the passkey signature could not be read')
    }
    // No quorum fallback here: the passkey's own check must say yes, or nothing is sent.
    if (!(await verifyApproval(signature!, held.safeTxHash, signer, this.deps.registry))) refuse(400, 'BAD_SIGNATURE', 'the passkey signature does not match this account and transaction')
    // The Safe must be as it was prepared: same nonce, same owners.
    const now = early ?? (await readSafe(this.ownerClient, account.safe))
    if (now.kind !== 'safe') refuse(503, 'BACKUP_READ_UNAVAILABLE', 'your Safe could not be read just now: nothing was sent, try again in a minute')
    const cur = now as Extract<typeof now, { kind: 'safe' }>
    const op = held.change.op === 'remove' ? { op: 'remove' as const } : {}
    if (changeLanded(cur.owners, held.change)) return { state: 'done', chainId: this.deps.chainId, safe: account.safe, backup: held.backup, owners: cur.owners, ...op }
    if (cur.nonce !== held.tx.nonce || !sameOwners(cur.owners, held.owners)) refuse(409, 'BACKUP_STALE', 'your Safe changed since this was prepared, tap again')
    if (held.left) this.stillRecovers(account, held.left)
    const exec = execTransactionData(held.tx, signature!)
    await this.simulate(account.safe, exec, create)
    if (account.beforeSend) await account.beforeSend(held.expectedOwners)
    if (create) {
      await this.createSigner(create)
      // Time went by: the Safe as it is now, then the gate again, so nothing but the send itself comes after it.
      await this.simulate(account.safe, exec)
      if (account.beforeSend) await account.beforeSend(held.expectedOwners)
    }
    let sent: { hash: Hex; receipt: TransactionReceipt } | null = null
    let signed = false
    let refused: { why: unknown } | null = null
    this.sending.add(account.accountKey)
    try {
      sent = await this.deps.send({ to: account.safe, data: exec }, (hash, nonce) => {
        // Nothing is waited for between this and the broadcast. When it throws nothing is recorded and nothing leaves.
        try {
          if (held.left) this.stillRecovers(account, held.left)
        } catch (why) {
          refused = { why }
          throw why
        }
        // Persisted before the transaction leaves: from here on it may land, and the owner-set lock stays taken until the
        // chain says whether it did (#498 P1-3).
        this.deps.inFlight.set(account.accountKey, { safe: account.safe, backup: held.backup, safeTxHash: held.safeTxHash, safeNonce: held.tx.nonce.toString(), hash, relayerNonce: nonce, at: new Date(this.now()).toISOString(), exec, ...op })
        signed = true
      })
    } catch (e) {
      // A send that errored after it was signed may still land: the chain decides.
      console.error(`[backup-owner] ${account.accountKey.slice(0, 8)} send:`, e instanceof Error ? e.message.split('\n')[0] : String(e))
    } finally {
      this.sending.delete(account.accountKey)
    }
    if (refused) throw (refused as { why: unknown }).why
    // Never signed: nothing left the relayer, nothing can land.
    if (!signed) refuse(502, 'BACKUP_SEND_FAILED', 'this signer change did not go through; nothing changed, try again')
    // Null: the minute tick settled it meanwhile; its outcome is kept for this hash. Mined but not yet BACKUP_CONFIRM_SECONDS
    // deep: waited for, a few seconds, before the answer is pending (#539).
    const settle = async () => (await this.resolveInFlight(account.accountKey, sent?.receipt.blockNumber)) ?? this.lastSettled(account.accountKey, held.safeTxHash) ?? { kind: 'pending' as const, why: 'no record' }
    let out: InFlightOutcome = await settle()
    for (let waited = 0; out.kind === 'pending' && out.confirming && waited < BACKUP_CONFIRM_WAIT_MS; waited += BACKUP_CONFIRM_POLL_MS) {
      await this.sleep(BACKUP_CONFIRM_POLL_MS)
      out = await settle()
    }
    if (out.kind === 'dropped') refuse(502, 'BACKUP_SEND_FAILED', 'this signer change did not go through; nothing changed, try again')
    if (out.kind === 'pending') {
      console.error(`[backup-owner] ${account.accountKey.slice(0, 8)} add ${held.safeTxHash} sent, not confirmed yet (${out.why}): owner changes held until it is`)
      refuse(503, 'BACKUP_PENDING', 'this signer change was sent and is not confirmed yet. Nothing else changes on your account until it is; check again in a few minutes')
    }
    const owners = (out as Extract<InFlightOutcome, { kind: 'landed' }>).owners
    if (sent && !executed(sent.receipt, account.safe, held.safeTxHash)) console.error(`[backup-owner] ${account.accountKey.slice(0, 8)} change on chain but no ExecutionSuccess for ${held.safeTxHash} in ${sent.hash}`)
    if (!sameOwners(owners, held.expectedOwners)) console.error(`[alert] backup-owner ${account.accountKey.slice(0, 8)}: owners on chain ${owners.join(',')} are not the expected ${held.expectedOwners.join(',')}`)
    return { state: 'done', chainId: this.deps.chainId, safe: account.safe, backup: held.backup, owners, ...(sent ? { txHash: sent.hash } : {}), ...op }
  }

  /**
   * otto/mamoru#498: settles the account's add in flight against the chain, if it has one. Null: none. `landed` and
   * `dropped` clear the record (and so free the owner-set lock); `pending` keeps it. `minBlock`: a block the read must not
   * be older than (the receipt's, when there is one).
   */
  async resolveInFlight(accountKey: string, minBlock?: bigint): Promise<InFlightOutcome | null> {
    const rec = this.deps.inFlight.get(accountKey)
    if (!rec) return null
    const out = await this.readInFlight(rec, minBlock)
    if (out.kind !== 'pending') {
      this.settled.set(accountKey, { safeTxHash: rec.safeTxHash, out })
      this.deps.inFlight.clear(accountKey)
      if (out.kind === 'dropped') console.error(`[backup-owner] ${accountKey.slice(0, 8)} add ${rec.safeTxHash} (tx ${rec.hash}) did not run: ${out.why}`)
    }
    return out
  }

  /**
   * The tick's step: settles the account's add in flight and, when its relayer transaction was mined without it (the
   * Safe's nonce unmoved), sends the same signed `exec` again after a simulation, at most BACKUP_MAX_RESENDS times. `exhausted`:
   * no more sends; the record and the lock stay for a person to look at.
   */
  async settleInFlight(accountKey: string): Promise<InFlightOutcome | { kind: 'exhausted'; why: string } | null> {
    // otto/mamoru#539: the record this settle reads the chain about. If another settle sent it again while this one read,
    // this read is about the earlier send: it sends nothing.
    const before = this.deps.inFlight.get(accountKey)
    const out = await this.resolveInFlight(accountKey)
    if (out?.kind !== 'pending' || !out.resend) return out
    const rec = this.deps.inFlight.get(accountKey)
    if (!rec) return out
    if (!before || rec.hash !== before.hash || rec.relayerNonce !== before.relayerNonce || (rec.resends ?? 0) !== (before.resends ?? 0)) return { kind: 'pending', why: 'sent again meanwhile' }
    // A submit still waiting on its own send, or another settle sending: nothing is sent twice at once. Taken before any
    // await, so two settles cannot both pass the check.
    if (this.sending.has(accountKey)) return out
    if (!rec.exec) return { kind: 'exhausted', why: `no signed calldata kept, ${out.why}` }
    if ((rec.resends ?? 0) >= BACKUP_MAX_RESENDS) return { kind: 'exhausted', why: `sent ${1 + (rec.resends ?? 0)} times, ${out.why}` }
    this.sending.add(accountKey)
    try {
      try {
        await this.simulate(rec.safe, rec.exec)
      } catch (e) {
        return { kind: 'pending', why: `not sent again, ${e instanceof Error ? e.message : String(e)}` }
      }
      await this.deps.send({ to: rec.safe, data: rec.exec }, (hash, nonce) => this.deps.inFlight.set(accountKey, { ...rec, hash, relayerNonce: nonce, resends: (rec.resends ?? 0) + 1 }))
    } catch (e) {
      console.error(`[backup-owner] ${accountKey.slice(0, 8)} resend:`, e instanceof Error ? e.message.split('\n')[0] : String(e))
    } finally {
      this.sending.delete(accountKey)
    }
    return (await this.resolveInFlight(accountKey)) ?? this.lastSettled(accountKey, rec.safeTxHash)
  }

  /** What the last settle of this account found for this add, if it was this add. */
  private lastSettled(accountKey: string, safeTxHash: Hex): InFlightOutcome | null {
    const s = this.settled.get(accountKey)
    return s && s.safeTxHash === safeTxHash ? s.out : null
  }

  /** Refuses while an earlier add of this account is still in flight (after one more look at the chain). */
  private async notInFlight(accountKey: string): Promise<void> {
    const out = await this.resolveInFlight(accountKey)
    if (out?.kind === 'pending') refuse(409, 'BACKUP_PENDING', 'your last signer change is not confirmed yet: try again in a few minutes')
  }

  /**
   * Everything read at one block, so the answers agree with each other (a load-balanced provider can answer from nodes at
   * different heights): the Safe's owners and nonce, and the relayer's mined transaction count. A node that does not have
   * that block fails the read, which is `pending`. The block is BACKUP_CONFIRM_SECONDS under the head (#539), so a reorg of
   * the unsafe head does not undo a landed or dropped; a `minBlock` above it is `pending` (`confirming`) until it is that deep.
   */
  private async readInFlight(rec: BackupInFlight, minBlock?: bigint): Promise<InFlightOutcome> {
    try {
      const head = await this.deps.client.getBlockNumber({ cacheTime: 0 })
      const blockNumber = head > this.confirmations ? head - this.confirmations : 0n
      if (minBlock !== undefined && minBlock > blockNumber) return { kind: 'pending', why: `block ${minBlock} is not ${this.confirmations} blocks deep yet (head ${head})`, confirming: true }
      const [owners, nonce, relayerNonce] = await Promise.all([
        this.deps.client.readContract({ address: rec.safe, abi: safeAbi, functionName: 'getOwners', blockNumber }) as Promise<readonly Address[]>,
        this.deps.client.readContract({ address: rec.safe, abi: safeAbi, functionName: 'nonce', blockNumber }) as Promise<bigint>,
        this.deps.client.getTransactionCount({ address: this.deps.relayer(), blockNumber }),
      ])
      if (changeLanded(owners, changeOf(rec))) return { kind: 'landed', owners: owners.map((o) => getAddress(o)) }
      if (nonce > BigInt(rec.safeNonce)) return { kind: 'dropped', why: `the Safe's nonce is ${nonce}, past the change's ${rec.safeNonce}, without it` }
      if (relayerNonce > rec.relayerNonce) return { kind: 'pending', why: `the relayer's nonce ${rec.relayerNonce} was used without the add`, resend: true }
      return { kind: 'pending', why: `not mined at block ${blockNumber}` }
    } catch (e) {
      return { kind: 'pending', why: `unread: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}` }
    }
  }

  /** otto/mamoru#508: the backup of a following Safe: the first owner of the home's set, nothing else. */
  private follower(backup: Address, intended: Address[]): FollowerBackup {
    if (!isAddressEqual(intended[0]!, backup)) refuse(409, 'BACKUP_ORDER_MISMATCH', 'this Safe would not end with the same owners, in the same order, as your Safe on Base: nothing was prepared')
    try {
      return followerBackup(intended)
    } catch {
      refuse(400, 'BACKUP_NOT_ALLOWED', 'this address cannot be an owner of the account')
    }
  }

  /** The backup's proof again: the exact challenge for this Safe, recent, signed by the backup's key. */
  private async checkProof(safe: Address, backup: Address, body: BackupPrepareBody): Promise<VerifiedBackup> {
    const p = body?.proof as BackupProof | undefined
    if (!p || typeof p !== 'object' || typeof body.nonce !== 'string' || typeof body.issuedAt !== 'string' || typeof p.message !== 'string' || typeof p.signature !== 'string' || typeof p.address !== 'string') {
      refuse(400, 'BACKUP_PROOF_MISSING', 'the backup has no proof')
    }
    if (!isAddress(p.address, { strict: false }) || !isAddressEqual(getAddress(p.address), backup) || (p.kind !== 'wallet' && p.kind !== 'recovery-file' && p.kind !== 'passkey')) refuse(400, 'BACKUP_PROOF_MISMATCH', 'the proof is not for this backup')
    try {
      return await verifyBackupProof(p, { account: safe, nonce: body.nonce as string, issuedAt: body.issuedAt as string, now: this.now(), maxAgeMs: BACKUP_PROOF_MAX_AGE_MS })
    } catch (e) {
      if (e instanceof BackupOwnerError) refuse(400, `BACKUP_PROOF_${e.code}`, e.message)
      refuse(400, 'BACKUP_PROOF_MISMATCH', 'the proof does not check out')
    }
  }

  /** execTransaction must return true when the relayer calls it now; a revert or false refuses before anything is paid. */
  private async simulate(safe: Address, data: Hex, create: ApprovingSigner | null = null): Promise<void> {
    let ok = false
    try {
      const ask = execCall(safe, data, create, this.deps.registry)
      ok = ask.ok((await this.deps.client.call({ account: this.deps.relayer(), to: ask.to, data: ask.data })).data)
    } catch {
      ok = false
    }
    if (!ok) refuse(400, 'BACKUP_SIMULATION_FAILED', 'your Safe would not accept this signature now: nothing was sent')
  }

  /** otto/mamoru#613: the approving passkey's proxy, before the change it signs. It changes nothing on the Safe. */
  private async createSigner(signer: ApprovingSigner): Promise<void> {
    const sent = await this.deps.send(createSignerTx(signer, this.deps.registry), () => {}).catch((e) => {
      // BridgeOut's refusals before the send (gas price, budget, the relayer's balance: an HttpError) say why by themselves.
      if (typeof e?.status === 'number' && typeof e?.code === 'string') throw e
      console.error('[backup-owner] createSigner:', e instanceof Error ? e.message.split('\n')[0] : String(e))
      return null
    })
    if (sent?.receipt.status !== 'success') refuse(502, 'SIGNER_CREATE_FAILED', 'this signer change did not go through; nothing changed, try again')
    if (!(await signerSeen(this.deps.client, signer, this.deps.registry, this.sleep))) refuse(UNREAD.status, UNREAD.code, UNREAD.message)
  }

  private sweep(): void {
    const t = this.now()
    for (const [id, p] of this.prepared) if (p.expires < t) this.prepared.delete(id)
  }

  /** otto/mamoru#508: the owner set a held prepare ends with, for the caller to check against the home again before the send. */
  expectedOf(accountKey: string, prepareId: unknown): Address[] | null {
    const p = typeof prepareId === 'string' ? this.prepared.get(prepareId) : undefined
    return p && p.accountKey === accountKey ? p.expectedOwners : null
  }

  /** Test hook: how many prepares are held. */
  held(): number {
    return this.prepared.size
  }
}

/** The Safe ran this exact hash (ExecutionSuccess with it). */
export function executed(receipt: Pick<TransactionReceipt, 'status' | 'logs'>, safe: Address, safeTxHash: Hex): boolean {
  if (receipt.status !== 'success') return false
  return receipt.logs.some((l) => isAddressEqual(l.address, safe) && l.topics[0] === EXECUTION_SUCCESS_TOPIC && (l.topics[1] ?? `0x${l.data.slice(2, 66)}`).toLowerCase() === safeTxHash.toLowerCase())
}

