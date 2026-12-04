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
import { decodeFunctionResult, getAddress, isAddress, isAddressEqual, toHex, zeroAddress, type Hex, type PublicClient, type TransactionReceipt } from 'viem'
import type { Address, OwnerSignature } from '@mamoru/domain'
import { address, safeAbi, type Registry } from '@mamoru/registry'
import { browserOwnerSignature, verifyOwnerSignature } from '@mamoru/account/live'
import { execTransactionData, type SafeTx } from '@mamoru/account/safe'
import { BackupOwnerError, isAddOwnerOnly, planBackupOwner, readSafe, safeTxHashOf, sameOwners, SENTINEL, verifyBackupProof, type BackupProof, type OwnerClient, type SafeTarget, type VerifiedBackup } from '@mamoru/account/backup-owner'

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
export type BackupPrepareBody = { backup?: unknown; intendedOwners?: unknown; proof?: unknown; nonce?: unknown; issuedAt?: unknown }

export type BackupOwnerToSign = {
  prepareId: string
  safe: Address
  chainId: number
  safeTxHash: Hex
  /** The whole Safe transaction, so the Worker and the browser can rebuild the hash and check it adds only the backup. */
  tx: { to: Address; value: '0'; data: Hex; operation: 0; nonce: string }
  backup: Address
  owners: Address[]
  expectedOwners: Address[]
  expiresAt: string
}

export type BackupOwnerDone = { state: 'done'; chainId: number; safe: Address; backup: Address; owners: Address[]; txHash?: Hex }

type Prepared = { prepareId: string; accountKey: string; safe: Address; backup: Address; tx: SafeTx; safeTxHash: Hex; owners: Address[]; expectedOwners: Address[]; expires: number }

export type BackupRelayDeps = {
  chainId: number
  registry: Registry
  client: PublicClient
  /** The relayer's address (simulation `from`). */
  relayer: () => Address
  /** Sends one transaction from the relayer and waits for its receipt. */
  send: (tx: { to: Address; data: Hex }) => Promise<{ hash: Hex; receipt: TransactionReceipt }>
  now?: () => number
}

/** The account a request is about, as the operator rebuilt it from the signed context. */
export type BackupAccount = { accountKey: string; safe: Address; role: SafeTarget['role']; webauthn: { x: bigint; y: bigint } }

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
  private readonly now: () => number

  constructor(private readonly deps: BackupRelayDeps) {
    this.now = deps.now ?? Date.now
  }

  private get ownerClient(): OwnerClient {
    return this.deps.client as unknown as OwnerClient
  }

  async prepare(account: BackupAccount, body: BackupPrepareBody): Promise<BackupOwnerToSign> {
    const backup = parseBackup(body?.backup, account.safe, this.deps.registry)
    const intended = parseOwners(body?.intendedOwners)
    // Home first: every other Safe of the account is matched to the set the home ended with, in order (#494).
    if (account.role !== 'home' && !intended) refuse(409, 'BACKUP_HOME_FIRST', 'add the backup on Base first')
    const read = await readSafe(this.ownerClient, account.safe)
    if (read.kind === 'unread') refuse(503, 'BACKUP_READ_UNAVAILABLE', 'your Safe could not be read just now: nothing was prepared, try again in a minute')
    if (read.kind === 'none') refuse(409, 'BACKUP_SAFE_NOT_DEPLOYED', 'this Safe is not created yet: nothing to sign here')
    const verified = await this.checkProof(account.safe, backup, body)
    const target: SafeTarget = { chainId: this.deps.chainId, safe: account.safe, role: account.role }
    const [step] = planBackupOwner([target], [read], verified, this.deps.registry).steps
    if (!step || step.kind === 'present') refuse(409, 'BACKUP_PRESENT', 'this backup is already an owner here')
    if (step!.kind === 'blocked') refuse(409, 'BACKUP_BLOCKED', `nothing can be added here (${step!.reason})`)
    if (step!.kind !== 'add') refuse(409, 'BACKUP_BLOCKED', 'nothing can be added here')
    const add = step as Extract<typeof step, { kind: 'add' }>
    if (intended && !sameOwners(add.expectedOwners, intended)) {
      refuse(409, 'BACKUP_ORDER_MISMATCH', 'this Safe would not end with the same owners, in the same order, as your Safe on Base: nothing was prepared')
    }
    if (!isAddOwnerOnly(add.tx, account.safe, backup)) throw new Error('backup-owner: the planned transaction is not the add alone')
    this.sweep()
    if (this.prepared.size >= BACKUP_MAX_PREPARED) refuse(503, 'BACKUP_BUSY', 'too many approvals are waiting, try again in a minute')
    // One open prepare per account: a new one replaces the old (same nonce, the old signature would be stale anyway).
    for (const [id, p] of this.prepared) if (p.accountKey === account.accountKey) this.prepared.delete(id)
    const prepareId = toHex(randomBytes(16)).slice(2)
    const expires = this.now() + BACKUP_PREPARE_TTL_MS
    this.prepared.set(prepareId, { prepareId, accountKey: account.accountKey, safe: account.safe, backup, tx: add.tx, safeTxHash: add.safeTxHash, owners: read.owners, expectedOwners: add.expectedOwners, expires })
    return {
      prepareId,
      safe: account.safe,
      chainId: this.deps.chainId,
      safeTxHash: add.safeTxHash,
      tx: { to: add.tx.to, value: '0', data: add.tx.data, operation: 0, nonce: add.tx.nonce.toString() },
      backup,
      owners: read.owners,
      expectedOwners: add.expectedOwners,
      expiresAt: new Date(expires).toISOString(),
    }
  }

  async submit(account: BackupAccount, body: OwnerSignature): Promise<BackupOwnerDone> {
    const p = body && typeof body.prepareId === 'string' ? this.prepared.get(body.prepareId) : undefined
    if (!p || p.accountKey !== account.accountKey || !isAddressEqual(p.safe, account.safe)) refuse(404, 'PREPARE_NOT_FOUND', 'that approval is not known, tap again')
    const held = p!
    // Single use: whatever happens next, this prepare is gone.
    this.prepared.delete(held.prepareId)
    if (held.expires < this.now()) refuse(410, 'PREPARE_EXPIRED', 'that approval expired, tap again')
    if (!isAddOwnerOnly(held.tx, account.safe, held.backup) || safeTxHashOf(account.safe, this.deps.chainId, held.tx) !== held.safeTxHash) throw new Error('backup-owner: the held transaction changed')
    let signature: Hex
    try {
      signature = browserOwnerSignature(body, held.safeTxHash, this.deps.registry)
    } catch {
      refuse(400, 'BAD_SIGNATURE', 'the passkey signature could not be read')
    }
    // No quorum fallback here: the passkey's own check must say yes, or nothing is sent.
    if (!(await verifyOwnerSignature(signature!, held.safeTxHash, account.webauthn, this.deps.registry))) refuse(400, 'BAD_SIGNATURE', 'the passkey signature does not match this account and transaction')
    // The Safe must be as it was prepared: same nonce, same owners.
    const now = await readSafe(this.ownerClient, account.safe)
    if (now.kind !== 'safe') refuse(503, 'BACKUP_READ_UNAVAILABLE', 'your Safe could not be read just now: nothing was sent, try again in a minute')
    const cur = now as Extract<typeof now, { kind: 'safe' }>
    if (cur.owners.some((o) => isAddressEqual(o, held.backup))) return { state: 'done', chainId: this.deps.chainId, safe: account.safe, backup: held.backup, owners: cur.owners }
    if (cur.nonce !== held.tx.nonce || !sameOwners(cur.owners, held.owners)) refuse(409, 'BACKUP_STALE', 'your Safe changed since this was prepared, tap again')
    const exec = execTransactionData(held.tx, signature!)
    await this.simulate(account.safe, exec)
    let sent: { hash: Hex; receipt: TransactionReceipt } | null = null
    try {
      sent = await this.deps.send({ to: account.safe, data: exec })
    } catch (e) {
      // A send that errored may still have landed: the chain decides.
      console.error(`[backup-owner] ${account.accountKey.slice(0, 8)} send:`, e instanceof Error ? e.message.split('\n')[0] : String(e))
    }
    const after = await readSafe(this.ownerClient, account.safe)
    const landed = after.kind === 'safe' && after.owners.some((o) => isAddressEqual(o, held.backup))
    if (!landed) refuse(502, 'BACKUP_SEND_FAILED', 'adding your backup did not go through; nothing changed, try again')
    const owners = (after as Extract<typeof after, { kind: 'safe' }>).owners
    if (sent && !executed(sent.receipt, account.safe, held.safeTxHash)) console.error(`[backup-owner] ${account.accountKey.slice(0, 8)} owner present but no ExecutionSuccess for ${held.safeTxHash} in ${sent.hash}`)
    if (!sameOwners(owners, held.expectedOwners)) console.error(`[alert] backup-owner ${account.accountKey.slice(0, 8)}: owners on chain ${owners.join(',')} are not the expected ${held.expectedOwners.join(',')}`)
    return { state: 'done', chainId: this.deps.chainId, safe: account.safe, backup: held.backup, owners, ...(sent ? { txHash: sent.hash } : {}) }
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
  private async simulate(safe: Address, data: Hex): Promise<void> {
    let ok = false
    try {
      const r = await this.deps.client.call({ account: this.deps.relayer(), to: safe, data })
      ok = !!r.data && (decodeFunctionResult({ abi: safeAbi, functionName: 'execTransaction', data: r.data }) as boolean) === true
    } catch {
      ok = false
    }
    if (!ok) refuse(400, 'BACKUP_SIMULATION_FAILED', 'your Safe would not accept this signature now: nothing was sent')
  }

  private sweep(): void {
    const t = this.now()
    for (const [id, p] of this.prepared) if (p.expires < t) this.prepared.delete(id)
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

