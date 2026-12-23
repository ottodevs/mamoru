// otto/mamoru#497: the relay of a recovery started with the recovery file (the guardian of the account's 7-day
// SocialRecoveryModule, otto/mamoru#512) for a new passkey owner, and its finalize after the wait.
//
// Whoever asks has lost the passkey, so there is no session. The Worker issued a nonce (single use, bound to the
// account), checked the file's signed request text over it and asks for a prepare; this side checks that text again,
// reads the Safe and the module, and holds the one EIP-712 request the file must sign (this chain, this Safe, the new
// passkey's proxy as the one new owner, the module's nonce). On request it checks the file's signature off chain, reads
// again, simulates and sends exactly `requestToPasskeyCall`: the module's `multiConfirmRecovery` (the 7-day wait starts)
// and the proxy's creation. Nothing the caller sends is ever relayed as such.
//
// After the wait the operator's tick sends `finalizeToPasskeyCall` for each recovery it relayed (`advance`). The chain
// decides every step: a cancelled request (any owner may cancel during the wait) ends the record; a request for other
// owners is never finalized here.
import { randomBytes } from 'node:crypto'
import { getAddress, isAddressEqual, keccak256, toHex, TransactionNotFoundError, TransactionReceiptNotFoundError, type Hex, type PublicClient, type TransactionReceipt } from 'viem'
import type { Address } from '@mamoru/domain'
import type { Registry } from '@mamoru/registry'
import { readGuardian, recoveryHash, type GuardianClient, type GuardianRead } from '@mamoru/account/guardian'
import {
  addressOrNull,
  finalizeToPasskeyCall,
  isRequestFor,
  parsePasskeyKey,
  planRecovery,
  recoveryPasskeyOwner,
  recoveryRequestSigner,
  requestToPasskeyCall,
  verifyRecoveryRequestProof,
  type RecoveredState,
} from '@mamoru/account/guardian/recovery'
import { SIGNER_FACTORY, SIGNER_FACTORY_CODEHASH, type PasskeyOwner } from '@mamoru/account/passkey-owner'
import { BackupOwnerRefusal } from './backup-owner.ts'

/** How long a prepared request can be signed by the file. */
export const RECOVERY_PREPARE_TTL_MS = 10 * 60_000
/** Prepared requests held at once, across accounts. */
export const RECOVERY_MAX_PREPARED = 100

function refuse(status: number, code: string, message: string): never {
  throw new BackupOwnerRefusal(status, code, message)
}

/** What the Worker forwards for a prepare: the file's address and signed text, the new passkey, the nonce, time and site. */
export type RecoveryPrepareBody = { guardian?: unknown; newPasskey?: unknown; proof?: unknown; nonce?: unknown; issuedAt?: unknown; domain?: unknown }

/** The EIP-712 request the file signs, with everything the Worker and the browser need to rebuild it. */
export type RecoveryToSign = {
  prepareId: string
  chainId: number
  safe: Address
  guardian: Address
  newOwner: Address
  newPasskey: { x: Hex; y: Hex }
  /** The module's nonce for this Safe: the EIP-712 message is bound to it. */
  recoveryNonce: string
  /** hashTypedData of the request: what the file's key signs. */
  recoveryHash: Hex
  expiresAt: string
}

/** How long a request whose send outcome is unknown may stay unseen on chain before it is reported for a person to look at. */
export const RECOVERY_UNSETTLED_MS = 30 * 60_000

/** How long a finished recovery may wait for a finalized block that shows it (minutes on Base) before it is reported. */
export const RECOVERY_FINAL_LATE_MS = 60 * 60_000

/**
 * What a relayed recovery leaves on the account (operator state). Written BEFORE the request is broadcast (`sending`),
 * so a send whose outcome is unknown still holds the owner-set lock and is settled from the chain by the tick. Every
 * state but `bound` holds that lock (spec 018 RC-32). A version from before `home_ready` and `bound` holds it for them too.
 */
export type RecoveryRecord = {
  chainId: number
  safe: string
  guardian: string
  owner: string
  x: string
  y: string
  /** The module's nonce the file signed: once it moved and nothing waits, this request landed and was cancelled. */
  recoveryNonce: string
  /** The owners when the request was made: a change to anything but [owner] is someone else's doing. */
  ownersBefore: string[]
  requestedAt: string
  /**
   * `done`: the latest block shows the new passkey as the one owner, no finalized one does yet (a reorg can take it back).
   * `home_ready`, `bound`: a finalized block does (RC-31), on the home, on every Safe of the account. `taken`: the owners are
   * none this account had (RC-38).
   */
  state: 'sending' | 'waiting' | 'done' | RecoveredState | 'taken'
  /** Unix seconds, from the module; '0' while sending. */
  executeAfter: string
  txHash?: string
  /** The finalize this operator sent, once it did. */
  finalizeTx?: string
  /** When it became `done`: one that no finalized block shows for RECOVERY_FINAL_LATE_MS is reported. */
  doneAt?: string
  /** The finalized block that showed it, once `home_ready` or `bound`: the Worker keeps the new owner at that height. */
  finalBlock?: number
  /** RC-33: the last state the Worker answered it applied; told again on every pass until it is this record's. */
  told?: RecoveredState
  /** A request in doubt already reported to ops (kept across restarts, so the alert is sent once). */
  reported?: 'stale' | 'reverted' | 'void' | 'not-final'
}

/** What one pass of the tick found (and did) for a relayed recovery. */
export type RecoveryStep =
  | { kind: 'unread' }
  /** Still sending: not on chain yet, not old enough to drop. */
  | { kind: 'unsettled' }
  /** Sending, its own transaction mined and reverted, the signed nonce still unspent: kept (anyone can resend it), reported. */
  | { kind: 'reverted' }
  /** Sending, nothing waits, the file no longer a guardian (or the module off): cannot land now, could again; kept, reported. */
  | { kind: 'void' }
  /** Sending, not seen on chain for RECOVERY_UNSETTLED_MS, and no proof it cannot land: kept, reported. */
  | { kind: 'stale' }
  | { kind: 'wait'; executeAfter: bigint }
  /** The wait is over and this pass may not send. */
  | { kind: 'due' }
  /** The owners are exactly [new passkey] in the latest block; `txHash` when this pass finalized. */
  | { kind: 'done'; txHash?: Hex }
  /** A finalized block, this one, shows the owners as exactly [new passkey], whoever finalized. */
  | { kind: 'final'; block: number }
  /** The request landed, nothing waits, and an owner the account had is still one: cancelled, whatever changed after it. */
  | { kind: 'cancelled' }
  /** The request landed, nothing waits, and the new passkey is an owner among others. */
  | { kind: 'changed'; owners: Address[] }
  /** Nothing waits and no owner is one the account had, nor the new passkey: held by others. */
  | { kind: 'taken'; owners: Address[] }
  | { kind: 'foreign'; newOwners: Address[]; executeAfter: bigint }

export type RecoveryRequested = { state: 'requested'; chainId: number; safe: Address; newOwner: Address; executeAfter: string; txHash?: Hex; record: RecoveryRecord }

type Prepared = { prepareId: string; accountKey: string; safe: Address; guardian: Address; owner: PasskeyOwner; recoveryNonce: bigint; hash: Hex; expires: number }

export type RecoveryRelayDeps = {
  chainId: number
  registry: Registry
  client: PublicClient
  relayer: () => Address
  /** `onSigned`: the signed transaction's hash, before it is broadcast (a throw there sends nothing). */
  send: (tx: { to: Address; data: Hex }, onSigned?: (hash: Hex) => void) => Promise<{ hash: Hex; receipt: TransactionReceipt }>
  now?: () => number
}

/** A relayed transaction as one node read sees it (see GuardianRecoveryRelay.txStatus). */
export type TxStatus = 'pending' | 'landed' | 'reverted' | 'absent'

export type RecoveryAccount = { accountKey: string; safe: Address }

const safeOf = (r: GuardianRead) => (r.kind === 'safe' ? r : null)
const words = (o: PasskeyOwner) => ({ x: toHex(o.webauthn.x, { size: 32 }), y: toHex(o.webauthn.y, { size: 32 }) })

/** One chain's relay. The Operator decides first whether the account may be recovered here (`recoveryGate`). */
export class GuardianRecoveryRelay {
  private readonly prepared = new Map<string, Prepared>()
  private readonly now: () => number

  constructor(private readonly deps: RecoveryRelayDeps) {
    this.now = deps.now ?? Date.now
  }

  /** `block`: everything from that one block, so the module's nonce and the owners are never of two different moments. */
  read(safe: Address, block?: bigint): Promise<GuardianRead> {
    const c = this.deps.client as unknown as GuardianClient
    const at = { blockNumber: block }
    return readGuardian(block === undefined ? c : { getCode: (a) => c.getCode({ ...a, ...at }), readContract: (a) => c.readContract({ ...a, ...at }) }, safe, this.deps.registry)
  }

  /** RC-31: a finalized block shows the new passkey's proxy as the one owner, threshold 1. That block; null when it does not, or could not be read: the next pass asks again. */
  private async finalShows(rec: RecoveryRecord): Promise<number | null> {
    try {
      const { number, timestamp } = await this.deps.client.getBlock({ blockTag: 'finalized' })
      const r = number === null ? null : safeOf(await this.read(getAddress(rec.safe) as Address, number))
      return r && planRecovery(r, getAddress(rec.owner) as Address, timestamp).kind === 'done' ? Number(number) : null
    } catch {
      return null
    }
  }

  /** The passkey factory holds its pinned code on this chain: the new owner can be created here. */
  private async factoryReady(): Promise<boolean> {
    try {
      const code = await this.deps.client.getCode({ address: SIGNER_FACTORY })
      return !!code && code !== '0x' && keccak256(code) === SIGNER_FACTORY_CODEHASH
    } catch {
      return false
    }
  }

  /** `retry`: a request of this account still `sending` with no signed transaction: allowed again, for the same new passkey, while its signed nonce is unspent. */
  async prepare(account: RecoveryAccount, body: RecoveryPrepareBody, retry?: { recoveryNonce: string; guardian: string; owner: string }): Promise<RecoveryToSign> {
    const guardian = addressOrNull(body?.guardian)
    if (!guardian) refuse(400, 'BAD_REQUEST', 'the recovery file is not an address')
    const key = parsePasskeyKey(body?.newPasskey)
    if (!key) refuse(400, 'BAD_REQUEST', 'the new passkey is missing')
    let owner: PasskeyOwner
    try {
      owner = recoveryPasskeyOwner(key!.x, key!.y, this.deps.registry)
    } catch {
      refuse(400, 'RECOVERY_BAD_PASSKEY', 'the new passkey cannot sign for a Safe')
    }
    if (typeof body.nonce !== 'string' || typeof body.issuedAt !== 'string' || typeof body.domain !== 'string' || typeof body.proof !== 'object' || body.proof === null) refuse(400, 'RECOVERY_PROOF_MISSING', 'the recovery file has not signed the request')
    try {
      await verifyRecoveryRequestProof(body.proof as { message: unknown; signature: unknown }, { domain: body.domain as string, account: account.safe, guardian: guardian!, newOwner: owner!.address, chainIds: [this.deps.chainId], nonce: body.nonce as string, issuedAt: body.issuedAt as string }, this.now())
    } catch (e) {
      refuse(400, 'RECOVERY_PROOF_REFUSED', e instanceof Error ? e.message : 'the request does not check out')
    }
    const r = await this.checked(account, guardian!, owner!)
    // A retry keeps its first target: the same file for the same new passkey (if the first send left after all, the two requests are one).
    if (retry && (r.recoveryNonce !== BigInt(retry.recoveryNonce) || !isAddressEqual(getAddress(retry.guardian), guardian!) || !isAddressEqual(getAddress(retry.owner), owner!.address))) refuse(409, 'RECOVERY_PENDING', 'a recovery is already waiting on this account; a retry must name the same new passkey')
    if (!(await this.factoryReady())) refuse(409, 'RECOVERY_NOT_OFFERED_CHAIN', 'a new passkey cannot be made the owner on this network yet')
    const hash = recoveryHash({ chainId: this.deps.chainId, safe: account.safe, newOwners: [owner!.address], nonce: r.recoveryNonce, registry: this.deps.registry })
    this.sweep()
    if (this.prepared.size >= RECOVERY_MAX_PREPARED) refuse(503, 'RECOVERY_BUSY', 'too many recoveries are waiting to be signed, try again in a minute')
    for (const [id, p] of this.prepared) if (p.accountKey === account.accountKey) this.prepared.delete(id)
    const prepareId = toHex(randomBytes(16)).slice(2)
    const expires = this.now() + RECOVERY_PREPARE_TTL_MS
    this.prepared.set(prepareId, { prepareId, accountKey: account.accountKey, safe: account.safe, guardian: guardian!, owner: owner!, recoveryNonce: r.recoveryNonce, hash, expires })
    return {
      prepareId,
      chainId: this.deps.chainId,
      safe: account.safe,
      guardian: guardian!,
      newOwner: owner!.address,
      newPasskey: words(owner!),
      recoveryNonce: r.recoveryNonce.toString(),
      recoveryHash: hash,
      expiresAt: new Date(expires).toISOString(),
    }
  }

  /**
   * The Safe as it must be for a recovery by this file to this passkey: deployed, the module on with this file as its one
   * guardian (threshold 1), no request waiting, and the passkey not already the owner.
   */
  private async checked(account: RecoveryAccount, guardian: Address, owner: PasskeyOwner): Promise<Extract<GuardianRead, { kind: 'safe' }>> {
    const read = await this.read(account.safe)
    if (read.kind === 'unread') refuse(503, 'RECOVERY_READ_UNAVAILABLE', 'the account could not be read just now: nothing was prepared, try again in a minute')
    if (read.kind === 'none') refuse(409, 'RECOVERY_SAFE_NOT_DEPLOYED', 'this account has no Safe on this network')
    const r = read as Extract<GuardianRead, { kind: 'safe' }>
    if (!r.moduleEnabled || r.guardianThreshold !== 1n || r.guardians.length !== 1 || !isAddressEqual(r.guardians[0]!, guardian)) refuse(409, 'RECOVERY_NOT_GUARDIAN', 'this recovery file cannot recover this account')
    if (r.request) refuse(409, 'RECOVERY_PENDING', 'a recovery is already waiting on this account')
    if (r.owners.some((o) => isAddressEqual(o, owner.address))) refuse(409, 'RECOVERY_ALREADY_OWNER', 'this passkey already signs for this account')
    return r
  }

  /**
   * Sends the held request with the file's EIP-712 signature. Single use; refused unless the chain is as prepared.
   * `persist` stores the record (state `sending`) before anything is broadcast; when it throws nothing is sent. When the
   * outcome cannot be read back, the record stays (the lock with it) and the tick settles it from the chain.
   */
  async request(account: RecoveryAccount, body: { prepareId?: unknown; signature?: unknown }, persist: (rec: RecoveryRecord) => void): Promise<RecoveryRequested> {
    const p = typeof body?.prepareId === 'string' ? this.prepared.get(body.prepareId) : undefined
    if (!p || p.accountKey !== account.accountKey || !isAddressEqual(p.safe, account.safe)) refuse(404, 'PREPARE_NOT_FOUND', 'that request is not known, start again')
    const held = p!
    this.prepared.delete(held.prepareId)
    if (held.expires < this.now()) refuse(410, 'PREPARE_EXPIRED', 'that request expired, start again')
    const signature = typeof body.signature === 'string' ? (body.signature as Hex) : ('0x' as Hex)
    const signer = await recoveryRequestSigner({ chainId: this.deps.chainId, safe: account.safe, newOwner: held.owner.address, nonce: held.recoveryNonce, registry: this.deps.registry }, signature)
    if (!signer || !isAddressEqual(signer, held.guardian)) refuse(400, 'BAD_SIGNATURE', 'the recovery file did not sign this request')
    const r = await this.checked(account, held.guardian, held.owner)
    if (r.recoveryNonce !== held.recoveryNonce) refuse(409, 'RECOVERY_STALE', 'the account changed since this was prepared, start again')
    const call = requestToPasskeyCall({ chainId: this.deps.chainId, safe: account.safe, owner: held.owner, guardian: held.guardian, signature, guardians: r.guardians, nonce: held.recoveryNonce, registry: this.deps.registry })
    await this.simulate(call, 'RECOVERY_SIMULATION_FAILED')
    const record: RecoveryRecord = {
      chainId: this.deps.chainId,
      safe: account.safe,
      guardian: held.guardian,
      owner: held.owner.address,
      ...words(held.owner),
      recoveryNonce: held.recoveryNonce.toString(),
      ownersBefore: r.owners.map((o) => getAddress(o)),
      requestedAt: new Date(this.now()).toISOString(),
      state: 'sending',
      executeAfter: '0',
    }
    persist(record)
    let sent: { hash: Hex; receipt: TransactionReceipt } | null = null
    try {
      // The hash is on disk before the transaction leaves: a send in doubt is never taken for one that never left.
      sent = await this.deps.send(call, (hash) => {
        record.txHash = hash
        persist({ ...record })
      })
    } catch (e) {
      // A send that errored may still have landed: the chain decides, now or at the tick.
      console.error(`[guardian-recovery] ${account.accountKey.slice(0, 8)} request send:`, e instanceof Error ? e.message.split('\n')[0] : String(e))
    }
    if (sent && record.txHash !== sent.hash) {
      record.txHash = sent.hash
      try {
        persist({ ...record })
      } catch (e) {
        console.error(`[guardian-recovery] ${account.accountKey.slice(0, 8)} tx hash not recorded:`, e instanceof Error ? e.message.split('\n')[0] : String(e))
      }
    }
    // Anything that fails from here on is "unknown", never "nothing was sent".
    const after = safeOf(await this.read(account.safe).catch(() => ({ kind: 'unread', error: 'read failed' }) as GuardianRead))
    if (!after || !isRequestFor(after.request, held.owner.address)) refuse(503, 'RECOVERY_UNSETTLED', 'whether the recovery started could not be confirmed yet: do not start another one, check again in a few minutes')
    const waiting: RecoveryRecord = { ...record, state: 'waiting', executeAfter: after!.request!.executeAfter.toString() }
    try {
      persist(waiting)
    } catch (e) {
      // The request is on chain; the `sending` record already on disk holds the lock and the tick settles it.
      console.error(`[guardian-recovery] ${account.accountKey.slice(0, 8)} record not updated after the send:`, e instanceof Error ? e.message.split('\n')[0] : String(e))
      refuse(503, 'RECOVERY_UNSETTLED', 'the recovery started but could not be recorded yet: do not start another one, check again in a few minutes')
    }
    return { state: 'requested', chainId: this.deps.chainId, safe: account.safe, newOwner: held.owner.address, executeAfter: waiting.executeAfter, ...(sent ? { txHash: sent.hash } : {}), record: waiting }
  }

  /**
   * One pass for a relayed recovery: read the Safe, plan from the chain's time, and finalize when the wait is over and `send`
   * says so (RC-50: with the flag off the chain is read and nothing is sent). Never finalizes a request for other owners. A
   * record still `sending` is settled from the chain first. One that finished is read like the rest until a finalized block
   * shows it: a reorg can take the finalize back, and it is then sent again.
   */
  async advance(rec: RecoveryRecord, send = true): Promise<RecoveryStep> {
    const safe = getAddress(rec.safe) as Address
    // Before the latest block: the new passkey may have changed the owners since.
    const finished = rec.state === 'done'
    const before = finished ? await this.finalShows(rec) : null
    if (before !== null) return { kind: 'final', block: before }
    let now: bigint
    let block: bigint | null
    try {
      const b = await this.deps.client.getBlock()
      now = b.timestamp
      block = b.number
    } catch {
      return { kind: 'unread' }
    }
    if (block === null) return { kind: 'unread' }
    const r = safeOf(await this.read(safe, block))
    if (!r) return { kind: 'unread' }
    const plan = planRecovery(r, getAddress(rec.owner) as Address, now)
    if (plan.kind === 'done') {
      const block = finished ? null : await this.finalShows(rec)
      return block === null ? { kind: 'done' } : { kind: 'final', block }
    }
    if (plan.kind === 'none') {
      // RC-38: the nonce is judged before the owners. A request that lands moves the module's nonce past the one the file
      // signed, and a cancel never moves it back: only then did it end, and only then do the owners say how.
      const landed = r.recoveryNonce > BigInt(rec.recoveryNonce)
      const has = (o: string) => r.owners.some((x) => isAddressEqual(x, getAddress(o)))
      if (landed && has(rec.owner)) return { kind: 'changed', owners: r.owners }
      if (!rec.ownersBefore.some(has) && !has(rec.owner)) return { kind: 'taken', owners: r.owners }
      if (landed) return { kind: 'cancelled' }
      // With the nonce unmoved this read is behind the request (a lagging node, a reorg) or the request never landed: a
      // `waiting` record is never released on it, and neither is one whose owners changed meanwhile (RC-28).
      if (rec.state !== 'sending') return { kind: 'unsettled' }
      // The file is no longer a guardian here (an owner revoked it) or the module is off: its signature cannot start a
      // request now. It still can once that file is a guardian again (its nonce is unspent), so the record and the lock
      // stay (`void`, reported); released only once the module nonce moves.
      if (!r.moduleEnabled || !r.guardians.some((g) => isAddressEqual(g, rec.guardian as Address))) return { kind: 'void' }
      // Never released while the signed nonce is unspent, even when our own transaction reverted: the file's signature is
      // public in that calldata, so anyone can still send the same request, and a recovery could then wait with no record
      // and no lock. Reported (`reverted`, or `stale` past RECOVERY_UNSETTLED_MS) for a person to look at; released only
      // once the nonce moves (landed, then cancelled). A read that fails throws: the tick retries.
      if (rec.reported === 'reverted') return { kind: 'reverted' }
      if (rec.txHash) {
        let receipt: TransactionReceipt | null = null
        try {
          receipt = await this.deps.client.getTransactionReceipt({ hash: rec.txHash as Hex })
        } catch (e) {
          if (!(e instanceof TransactionReceiptNotFoundError)) throw e
        }
        if (receipt?.status === 'reverted') return { kind: 'reverted' }
      }
      return this.now() - Date.parse(rec.requestedAt) > RECOVERY_UNSETTLED_MS ? { kind: 'stale' } : { kind: 'unsettled' }
    }
    if (plan.kind === 'foreign') return plan
    if (plan.kind === 'wait') return { kind: 'wait', executeAfter: plan.executeAfter }
    if (!send) return { kind: 'due' }
    const owner = recoveryPasskeyOwner(BigInt(rec.x), BigInt(rec.y), this.deps.registry)
    if (!isAddressEqual(owner.address, getAddress(rec.owner))) throw new Error('guardian-recovery: the record names another owner than its passkey')
    const call = finalizeToPasskeyCall(safe, owner, this.deps.registry)
    await this.simulate(call, 'RECOVERY_FINALIZE_SIMULATION_FAILED')
    const sent = await this.deps.send(call)
    const after = safeOf(await this.read(safe))
    if (!after || planRecovery(after, owner.address, now).kind !== 'done') throw new Error(`guardian-recovery: finalize ${sent.hash} sent but the owners are not the new passkey`)
    return { kind: 'done', txHash: sent.hash }
  }

  /**
   * One read of the transaction's status: a receipt is `landed` (success) or `reverted`; no receipt but the node knows the
   * transaction is `pending`; neither is `absent`. A failed read throws (unknown): callers fail closed on it.
   */
  async txStatus(hash: Hex): Promise<TxStatus> {
    try {
      return (await this.deps.client.getTransactionReceipt({ hash })).status === 'success' ? 'landed' : 'reverted'
    } catch (e) {
      if (!(e instanceof TransactionReceiptNotFoundError)) throw e
    }
    try {
      await this.deps.client.getTransaction({ hash })
      return 'pending'
    } catch (e) {
      if (e instanceof TransactionNotFoundError) return 'absent'
      throw e
    }
  }

  /** The transaction is known to the node and not mined: it may still land. A failed read throws. */
  async txPending(hash: Hex): Promise<boolean> {
    return (await this.txStatus(hash)) === 'pending'
  }

  /** The call must succeed when the relayer makes it now; a revert refuses before anything is paid. */
  private async simulate(call: { to: Address; data: Hex }, code: string): Promise<void> {
    try {
      await this.deps.client.call({ account: this.deps.relayer(), to: call.to, data: call.data })
    } catch (e) {
      refuse(409, code, `the network would refuse this now: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`)
    }
  }

  private sweep(): void {
    const t = this.now()
    for (const [id, p] of this.prepared) if (p.expires < t) this.prepared.delete(id)
  }

  /** RC-33: the account's prepares go with the signers that asked for them. */
  forget(accountKey: string): void {
    for (const [id, p] of this.prepared) if (p.accountKey === accountKey) this.prepared.delete(id)
  }

  /** Test hook: how many prepares are held. */
  held(): number {
    return this.prepared.size
  }
}

