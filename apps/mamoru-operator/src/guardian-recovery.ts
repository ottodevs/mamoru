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
  finalizedToPasskey,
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
import { witnessProblem, WITNESSES_NEEDED, type RecoveryWitnesses } from './recovery-witnesses.ts'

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

/** How long what a block showed of a recovery may wait for that block to be final (minutes on Base) before it is reported. */
export const RECOVERY_FINAL_LATE_MS = 60 * 60_000

/** How often a home ready that is not bound is reported again, with what it waits for. */
export const RECOVERY_NOT_BOUND_EVERY_MS = 24 * 60 * 60_000

/**
 * Spec 018 RC-31: what one block showed of a recovery, kept with that block's number and hash until the block is final:
 * `done` (the owners are exactly [new passkey]), `changed` (it is an owner among others), `cancelled` or `taken` (the request
 * landed and no owner is one the account had). A recovery finishes or ends on this alone. Finality comes about 20 minutes,
 * thousands of blocks, after the block, and a node need not have the state of a block that old: only its header is asked for
 * again, never its state.
 */
export type SeenAt = {
  kind: 'done' | 'changed' | 'cancelled' | 'taken'
  block: number
  hash: string
  at: string
  owners: string[]
  /** Providers that name another block of that number were reported, once for this block. */
  disputed?: true
}

/**
 * What a relayed recovery leaves on the account (operator state). Written BEFORE the request is broadcast (`sending`),
 * so a send whose outcome is unknown still holds the owner-set lock and is settled from the chain by the tick. Every
 * state holds that lock (spec 018 RC-32) until it is `bound` and the Worker was told so. A version from before `home_ready`
 * and `bound` holds it for them too.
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
  /** The nonce of the Worker's challenge this request came with: the Worker binds that one (RC-33). */
  challenge?: string
  /** The owners when the request was made: a change to anything but [owner] is someone else's doing. */
  ownersBefore: string[]
  requestedAt: string
  /**
   * `done`: a block shows the new passkey as the one owner and is not final yet (a reorg can take it back). `home_ready`,
   * `bound`: that block is final (RC-31), on the home, on every Safe of the account. `taken`: the request landed and the
   * owners are none this account had (RC-38), and the block that shows it is final too.
   */
  state: 'sending' | 'waiting' | 'done' | RecoveredState | 'taken'
  /** Unix seconds, from the module; '0' while sending. */
  executeAfter: string
  txHash?: string
  /**
   * The finalize this operator signed, written before it leaves, and when. Its receipt is asked for before anything else is
   * read, so what it did is known from the block it was mined in and no second one is sent. Dropped once it reverted or is
   * nowhere.
   */
  finalizeTx?: string
  finalizeAt?: string
  /**
   * Since when a request that waited on chain is not there and its nonce is unspent (a reorg took it): after
   * RECOVERY_UNSETTLED_MS it is reported and is `sending` again, so the file can ask for the same recovery once more.
   */
  lostAt?: string
  /** When it became `done`: one that is not final after RECOVERY_FINAL_LATE_MS is reported. */
  doneAt?: string
  /** What a block showed, until that block is final or a reorg drops it. While it is here nothing else is read. */
  seen?: SeenAt
  /** The block that showed it, final by now, once `home_ready` or `bound`: the Worker keeps the new owner at that height. */
  finalBlock?: number
  /** RC-33: the last state the Worker answered it applied; told again on every pass until it is this record's. */
  told?: RecoveredState
  /** A request in doubt already reported to ops (kept across restarts, so the alert is sent once). */
  reported?: 'stale' | 'reverted' | 'void' | 'not-final'
  /** When it became `home_ready`: one that is not bound after RECOVERY_FINAL_LATE_MS is reported, and again every day. */
  homeReadyAt?: string
  notBoundAt?: string
  /**
   * RC-38: no owner is one the account had, and either the request never landed or the block that shows it is not final yet:
   * said to the person and, once, to ops.
   */
  others?: true
}

/** What one pass of the tick found (and did) for a relayed recovery. */
export type RecoveryStep =
  /** Not known: the chain did not answer, or not enough providers agree on what it says. `disputed`: what each said, when one of them has another block. */
  | { kind: 'unread'; why: string; disputed?: string }
  /**
   * The signed nonce is unspent, so the request may still land. `unsettled`: not on chain yet, not old enough to report.
   * `reverted`: its own transaction was mined and reverted (anyone can resend it). `void`: the file is no longer a guardian, or
   * the module is off: cannot land now, could again. `stale`: not seen on chain for RECOVERY_UNSETTLED_MS. All kept, all but
   * the first reported. `others`: and the owners are these, none of them one the account had.
   */
  | { kind: 'unsettled' | 'reverted' | 'void' | 'stale'; others?: Address[] }
  | { kind: 'wait'; executeAfter: bigint }
  /** The wait is over and this pass may not send. */
  | { kind: 'due' }
  /**
   * The latest block, not known to be final, shows how it finished or ended. `done`: the owners are exactly [new passkey];
   * `txHash` when this operator finalized it. `cancelled`: the request landed, nothing waits, and an owner the account had is still
   * one, whatever changed after it. `changed`: the same, and the new passkey is an owner among others. `taken`: the same, and
   * no owner is one the account had, nor the new passkey: held by others.
   */
  | { kind: 'seen'; seen: SeenAt; txHash?: Hex }
  /** The block that was kept is not final yet. */
  | { kind: 'held' }
  /** A reorg dropped the block that was kept: what it showed is no longer known. */
  | { kind: 'dropped'; seen: SeenAt; disputed?: string }
  /** The block that was kept is final, and so is what it showed. */
  | { kind: 'final'; seen: SeenAt; disputed?: string }
  | { kind: 'foreign'; newOwners: Address[]; executeAfter: bigint }

export type RecoveryRequested = { state: 'requested'; chainId: number; safe: Address; newOwner: Address; executeAfter: string; txHash?: Hex; record: RecoveryRecord }

type Prepared = { prepareId: string; accountKey: string; safe: Address; guardian: Address; owner: PasskeyOwner; recoveryNonce: bigint; challenge: string; hash: Hex; expires: number }

export type RecoveryRelayDeps = {
  chainId: number
  registry: Registry
  client: PublicClient
  relayer: () => Address
  /** `onSigned`: the signed transaction's hash, before it is broadcast (a throw there sends nothing). */
  send: (tx: { to: Address; data: Hex }, onSigned?: (hash: Hex) => void) => Promise<{ hash: Hex; receipt: TransactionReceipt }>
  now?: () => number
  /** Who confirms a kept block, each on its own (recovery-witnesses.ts). With too few, nothing here is ever final. */
  witnesses: () => RecoveryWitnesses
  /** Takes the secret parts out of a witness's error: its client has the provider's own URL. */
  scrub?: (text: string) => string
  /** How long one witness may take. */
  witnessMs?: number
}

/** A witness that hangs holds the pass of every other account: each has this long. */
const WITNESS_MS = 5_000
/** A finalize that no node knows, and that was signed this long ago, is nowhere: another may be sent. */
const FINALIZE_GONE_MS = 5 * 60_000

const within = <T>(ms: number, run: Promise<T>): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, no) => {
    timer = setTimeout(() => no(new Error(`no answer in ${ms} ms`)), ms)
  })
  return Promise.race([run, late]).finally(() => clearTimeout(timer))
}

/** A relayed transaction as one node read sees it (see GuardianRecoveryRelay.txStatus). */
export type TxStatus = 'pending' | 'landed' | 'reverted' | 'absent'

export type RecoveryAccount = { accountKey: string; safe: Address }

const safeOf = (r: GuardianRead) => (r.kind === 'safe' ? r : null)
const firstLine = (e: unknown) => (e instanceof Error ? e.message.split('\n')[0]! : String(e))
const words = (o: PasskeyOwner) => ({ x: toHex(o.webauthn.x, { size: 32 }), y: toHex(o.webauthn.y, { size: 32 }) })

/** One chain's relay. The Operator decides first whether the account may be recovered here (`recoveryGate`). */
export class GuardianRecoveryRelay {
  private readonly prepared = new Map<string, Prepared>()
  private readonly now: () => number

  constructor(private readonly deps: RecoveryRelayDeps) {
    this.now = deps.now ?? Date.now
  }

  /**
   * `hash`: everything from that one block, so the module's nonce and the owners are never of two different moments. By its hash
   * and not its number: two nodes on two sides of a reorg have two blocks of one number, and what one of them has would then
   * be kept under the hash of the other. A node without that block, or for which it is no longer the chain's, refuses.
   */
  read(safe: Address, hash?: Hex): Promise<GuardianRead> {
    const c = this.deps.client as unknown as GuardianClient
    const at = { blockHash: hash, requireCanonical: true }
    return readGuardian(hash === undefined ? c : { getCode: (a) => c.getCode({ ...a, ...at }), readContract: (a) => c.readContract({ ...a, ...at }) }, safe, this.deps.registry)
  }

  private seenAt(kind: SeenAt['kind'], block: { number: bigint; hash: Hex }, owners: Address[]): SeenAt {
    return { kind, block: Number(block.number), hash: block.hash, at: new Date(this.now()).toISOString(), owners }
  }

  /**
   * RC-31: what became of the block that was kept. `held`: it is the chain's and not final yet, by this operator's own reads.
   * Anything else is for the witnesses to say, because the proxy's two answers can come from two providers, one of them on a
   * side the chain left: `final` when two independent ones have that block at or under their finalized one, `dropped` when two
   * have one and the same other block there, and each time more than say otherwise. A lone provider on a lost side is so
   * outvoted, and reported. Throws when they do not settle it. The finalized number is asked for before the header: a header
   * read first could be of a block that a reorg replaced before that height was final.
   */
  private async keptBlock(seen: SeenAt): Promise<{ kind: 'final' | 'held' | 'dropped'; disputed?: string }> {
    const at = BigInt(seen.block)
    const headers = async (client: PublicClient) => {
      const { number: final } = await client.getBlock({ blockTag: 'finalized' })
      const { hash } = await client.getBlock({ blockNumber: at })
      if (!hash) throw new Error('a header with no hash')
      return { hash: hash as string, final: final !== null && final >= at }
    }
    const own = await headers(this.deps.client)
    if (own.hash === seen.hash && !own.final) return { kind: 'held' }
    const witnesses = this.deps.witnesses()
    // A lab or a fork: the one node is the chain.
    if (witnesses === 'none') return { kind: own.hash === seen.hash ? 'final' : 'dropped' }
    const problem = witnessProblem(witnesses)
    if (problem) throw new Error(problem)
    const said = await Promise.all(
      witnesses.map(async ({ operator, client }) => {
        try {
          const h = await within(this.deps.witnessMs ?? WITNESS_MS, headers(client))
          return { operator, hash: h.hash, says: h.hash !== seen.hash ? 'another block' : h.final ? 'final' : 'not final yet' }
        } catch (e) {
          return { operator, hash: null, says: `no answer: ${(this.deps.scrub ?? ((t) => t))(firstLine(e)).slice(0, 120)}` }
        }
      }),
    )
    // Two keys of one operator are one opinion, and none when they differ.
    const opinions = new Map<string, Set<string>>()
    for (const { operator, hash } of said) if (hash) opinions.set(operator, (opinions.get(operator) ?? new Set()).add(hash))
    const votes = new Map<string, number>()
    for (const o of opinions.values()) if (o.size === 1) for (const hash of o) votes.set(hash, (votes.get(hash) ?? 0) + 1)
    const final = [...opinions].filter(([operator, o]) => o.size === 1 && said.some((s) => s.operator === operator && s.says === 'final')).length
    const ours = votes.get(seen.hash) ?? 0
    const others = [...votes].filter(([hash]) => hash !== seen.hash).map(([, n]) => n)
    const against = others.reduce((a, n) => a + n, 0)
    const most = Math.max(0, ...others)
    // Whoever has another block first: a log line is cut.
    const tally = [{ operator: 'the proxy', says: own.hash === seen.hash ? 'final' : 'another block' }, ...said].sort((a, b) => Number(b.says === 'another block') - Number(a.says === 'another block'))
    const all = tally.map((s) => `${s.operator}: ${s.says}`).join(', ')
    if (final >= WITNESSES_NEEDED && final > against) return { kind: 'final', ...(own.hash !== seen.hash || said.some((s) => s.says === 'another block') ? { disputed: all } : {}) }
    // Said by all of them it is a reorg, and nobody is outvoted.
    if (most >= WITNESSES_NEEDED && most > ours) return { kind: 'dropped', ...(own.hash === seen.hash || ours || most < against ? { disputed: all } : {}) }
    throw Object.assign(new Error(`it is not confirmed by ${WITNESSES_NEEDED} independent providers (${all})`), own.hash !== seen.hash || against ? { disputed: all } : {})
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
    this.prepared.set(prepareId, { prepareId, accountKey: account.accountKey, safe: account.safe, guardian: guardian!, owner: owner!, recoveryNonce: r.recoveryNonce, challenge: body.nonce as string, hash, expires })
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
      challenge: held.challenge,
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
   * record still `sending` is settled from the chain first. Once a block shows how it finished or ended, that block is
   * followed until it is final, and nothing else is read: the new passkey may change the owners meanwhile. So is a finalize of
   * our own, by its receipt, before the head. A reorg that drops the block sends the record back to the start: a finalize it
   * took with it, and that is mined nowhere else, is sent again.
   *
   * `signed`: the finalize's hash before it leaves (a throw there sends nothing), or null once the one on the record is over.
   */
  async advance(rec: RecoveryRecord, send = true, signed: (finalizeTx: Hex | null) => void = () => {}): Promise<RecoveryStep> {
    const safe = getAddress(rec.safe) as Address
    // What is asked about is what is answered for, whatever the record says once the chain has answered.
    const seen = rec.seen
    if (seen) {
      try {
        const { kind, disputed } = await this.keptBlock(seen)
        return kind === 'held' ? { kind } : { kind, seen, ...(disputed ? { disputed } : {}) }
      } catch (e) {
        const disputed = (e as { disputed?: string }).disputed
        return { kind: 'unread', why: `block ${seen.block}, kept until it is final: ${firstLine(e)}`, ...(disputed ? { disputed } : {}) }
      }
    }
    if (rec.finalizeTx) {
      const hash = rec.finalizeTx as Hex
      try {
        const ours = await this.ourFinalize(rec, hash)
        if (ours === 'pending') return { kind: 'unread', why: `our finalize ${hash} is not mined yet` }
        if (ours !== 'over') return { kind: 'seen', seen: ours, txHash: hash }
      } catch (e) {
        return { kind: 'unread', why: `our finalize ${hash}: ${firstLine(e)}` }
      }
      signed(null)
    }
    let now: bigint
    let block: { number: bigint; hash: Hex }
    try {
      const b = await this.deps.client.getBlock()
      if (b.number === null || b.hash === null) return { kind: 'unread', why: 'the latest block has no number or hash' }
      now = b.timestamp
      block = { number: b.number, hash: b.hash }
    } catch (e) {
      return { kind: 'unread', why: `latest block: ${firstLine(e)}` }
    }
    const got = await this.read(safe, block.hash)
    if (got.kind !== 'safe') return { kind: 'unread', why: `the Safe at block ${block.number}: ${got.kind === 'none' ? 'no code' : got.error}` }
    const r = got
    const plan = planRecovery(r, getAddress(rec.owner) as Address, now)
    // RC-38: the nonce is judged before the owners. A request that lands moves the module's nonce past the one the file signed,
    // and nothing moves it back: a block with it moved is one after this request, and only there do the owners say how it
    // ended. The new passkey may have been the one owner before, and a node far behind still shows that.
    const landed = r.recoveryNonce > BigInt(rec.recoveryNonce)
    if (plan.kind === 'done' && landed) return { kind: 'seen', seen: this.seenAt('done', block, r.owners) }
    if (plan.kind === 'none' || plan.kind === 'done') {
      const has = (o: string) => r.owners.some((x) => isAddressEqual(x, getAddress(o)))
      const known = has(rec.owner) || rec.ownersBefore.some(has)
      if (landed) return { kind: 'seen', seen: this.seenAt(has(rec.owner) ? 'changed' : known ? 'cancelled' : 'taken', block, r.owners) }
      const others = known ? {} : { others: r.owners }
      // With the nonce unmoved this read is behind the request (a lagging node, a reorg) or the request never landed: a
      // `waiting` record is never released on it, and neither is one whose owners changed meanwhile (RC-28), to others too.
      if (rec.state !== 'sending') return { kind: 'unsettled', ...others }
      // The file is no longer a guardian here (an owner revoked it) or the module is off: its signature cannot start a
      // request now. It still can once that file is a guardian again (its nonce is unspent), so the record and the lock
      // stay (`void`, reported); released only once the module nonce moves.
      if (!r.moduleEnabled || !r.guardians.some((g) => isAddressEqual(g, rec.guardian as Address))) return { kind: 'void', ...others }
      // Never released while the signed nonce is unspent, even when our own transaction reverted: the file's signature is
      // public in that calldata, so anyone can still send the same request, and a recovery could then wait with no record
      // and no lock. Reported (`reverted`, or `stale` past RECOVERY_UNSETTLED_MS) for a person to look at; released only
      // once the nonce moves (landed, then cancelled). A read that fails throws: the tick retries.
      if (rec.reported === 'reverted') return { kind: 'reverted', ...others }
      if (rec.txHash) {
        let receipt: TransactionReceipt | null = null
        try {
          receipt = await this.deps.client.getTransactionReceipt({ hash: rec.txHash as Hex })
        } catch (e) {
          if (!(e instanceof TransactionReceiptNotFoundError)) throw e
        }
        if (receipt?.status === 'reverted') return { kind: 'reverted', ...others }
      }
      return { kind: this.now() - Date.parse(rec.requestedAt) > RECOVERY_UNSETTLED_MS ? 'stale' : 'unsettled', ...others }
    }
    if (plan.kind === 'foreign') return plan
    if (plan.kind === 'wait') return { kind: 'wait', executeAfter: plan.executeAfter }
    if (!send) return { kind: 'due' }
    const owner = recoveryPasskeyOwner(BigInt(rec.x), BigInt(rec.y), this.deps.registry)
    if (!isAddressEqual(owner.address, getAddress(rec.owner))) throw new Error('guardian-recovery: the record names another owner than its passkey')
    const call = finalizeToPasskeyCall(safe, owner, this.deps.registry)
    await this.simulate(call, 'RECOVERY_FINALIZE_SIMULATION_FAILED')
    const sent = await this.deps.send(call, signed)
    return { kind: 'seen', seen: this.finalizedAt(rec, sent.receipt), txHash: sent.hash }
  }

  /**
   * What our finalize did, from its own receipt: the module says there that it left the Safe with the new passkey alone, and in
   * which block. That needs no state of the block, which a node keeps for seconds, and is not undone by what the new passkey
   * does next. Throws for one that reverted, or that says anything else.
   */
  private finalizedAt(rec: RecoveryRecord, receipt: TransactionReceipt): SeenAt {
    if (receipt.status !== 'success') throw new Error(`guardian-recovery: finalize ${receipt.transactionHash} reverted`)
    const owner = getAddress(rec.owner) as Address
    if (!finalizedToPasskey(receipt.logs, getAddress(rec.safe) as Address, owner, this.deps.registry)) throw new Error(`guardian-recovery: finalize ${receipt.transactionHash} was mined and does not say that the new passkey is the owner`)
    return this.seenAt('done', { number: receipt.blockNumber, hash: receipt.blockHash }, [owner])
  }

  /** The finalize on the record: what it did, `pending` while it may still be mined, `over` when it reverted or is nowhere. */
  private async ourFinalize(rec: RecoveryRecord, hash: Hex): Promise<SeenAt | 'pending' | 'over'> {
    try {
      const receipt = await this.deps.client.getTransactionReceipt({ hash })
      return receipt.status === 'success' ? this.finalizedAt(rec, receipt) : 'over'
    } catch (e) {
      if (!(e instanceof TransactionReceiptNotFoundError)) throw e
    }
    // A node behind knows neither the receipt nor the transaction of one just mined.
    if ((await this.txPending(hash)) || this.now() - Date.parse(rec.finalizeAt ?? '') < FINALIZE_GONE_MS) return 'pending'
    return 'over'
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

