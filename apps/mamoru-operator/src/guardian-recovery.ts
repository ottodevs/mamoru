// otto/mamoru#497: the relay of a recovery started with the recovery file (a guardian of the account's
// SocialRecoveryModule, otto/mamoru#512) for a new passkey owner, and its finalize after the wait.
//
// Whoever asks has lost the passkey, so there is no session. The Worker issued a nonce (single use, bound to the
// account), checked the file's signed request text over it and asks for a prepare; this side checks that text again,
// reads the Safe and the module, and holds the one EIP-712 request the file must sign (this chain, this Safe, the new
// passkey's proxy as the one new owner, the module's nonce). On request it checks the file's signature off chain, reads
// again, simulates and sends exactly `requestToPasskeyCall`: the module's `multiConfirmRecovery` (the module's wait starts)
// and the proxy's creation. Nothing the caller sends is ever relayed as such.
//
// After the wait the operator's tick sends `finalizeToPasskeyCall` for each recovery it relayed (`advance`). The chain
// decides every step: a cancelled request (any owner may cancel during the wait) ends the record; a request for other
// owners is never finalized here.
import { randomBytes } from 'node:crypto'
import { erc20Abi, getAddress, isAddressEqual, keccak256, parseEventLogs, toHex, TransactionNotFoundError, TransactionReceiptNotFoundError, type Hex, type PublicClient, type TransactionReceipt } from 'viem'
import { chainOf, type Address } from '@mamoru/domain'
import { safeAbi, type Registry } from '@mamoru/registry'
import { teamSafeAt, type TeamSafes } from '@mamoru/account/team-safe'
import { readGuardian, RECOVERY_MODULE, recoveryHash, recoveryRequestCall, recoveryModules, recoveryWaits, socialRecoveryModuleAbi, type GuardianClient, type GuardianRead } from '@mamoru/account/guardian'
import {
  addressOrNull,
  finalizedToPasskey,
  finalizeWithSignersCall,
  hasOwners,
  isRequestFor,
  parsePasskeyKey,
  planRecovery,
  recoveryPasskeyOwner,
  recoveryRequestMessage,
  recoveryRequestSigner,
  requestToOwnersCall,
  requestToPasskeyCall,
  verifyRecoveryRequestProof,
  type NewOwners,
  type RecoveredState,
} from '@mamoru/account/guardian/recovery'
import type { OwnerSet } from '@mamoru/account/guardian/recovery-alone'
import type { Closing } from './guardian.ts'
import type { LeftOutWhy, RecoveryLeftOut, RecoveryTarget } from '@mamoru/account/guardian/recovery-every'
import type { SafeChainId } from '@mamoru/account/guardian/every-safe'
import { SIGNER_FACTORY, SIGNER_FACTORY_CODEHASH, type PasskeyOwner } from '@mamoru/account/passkey-owner'
import { BackupOwnerRefusal } from './backup-owner.ts'
import { logErr, shortAddress } from './metrics.ts'
import { endOfNonce, RECOVERY_EVENTS, RecoveryEvents, type ModuleEvent, type RecoveryEnd } from './recovery-watch.ts'
import type { SignedRecovery } from './recovery-signed.ts'
import { askWitnesses, opinions, WITNESSES_NEEDED, type RecoveryWitnesses, type Said } from './recovery-witnesses.ts'

export { RECOVERS_EVERY_SAFE } from '@mamoru/account/guardian/recovery-every'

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
  /** The recovery module the Safe has on (the EIP-712 `verifyingContract`), and the wait it fixes, in seconds. */
  module: Address
  waitSeconds: number
  expiresAt: string
}

/** How long a request whose send outcome is unknown may stay unseen on chain before it is reported for a person to look at. */
export const RECOVERY_UNSETTLED_MS = 30 * 60_000

/** How long what a block showed of a recovery may wait for that block to be final (minutes on Base) before it is reported. */
export const RECOVERY_FINAL_LATE_MS = 60 * 60_000

/**
 * A pass over the recoveries that takes this long is reported, and again every hour: the next ones are skipped until it ends.
 * Longer than the relayer waits for the receipt of one finalize (three minutes).
 */
export const RECOVERY_PASS_LATE_MS = 6 * 60_000
export const RECOVERY_PASS_LATE_EVERY_MS = 60 * 60_000

/** How many recoveries one pass follows at once. What they send still goes one after another, by the relayer. */
export const RECOVERIES_AT_ONCE = 8

/**
 * How long a home ready may wait for what was sent to Ethereum for the account before the relayer spends a nonce of its own
 * that the network lost there.
 */
export const RECOVERY_NONCE_LOST_MS = 6 * 60 * 60_000

/** Ethereum's blocks: the package of the chains has none of it. */
export const ETHEREUM_BLOCK_SECONDS = 12

/**
 * Most gas a recovery's request, or its end, may take on Ethereum, with the 30 % the relayer adds to the estimate. On a fork the request is 309k
 * with the new passkey's signer made in it.
 */
export const RECOVERY_GAS = 600_000n

/** How much of the chain the mark of where a request had not ended yet may be behind, so that it is not written on every pass. */
export const RECOVERY_OPEN_EVERY_S = 300

/** How often a home ready that is not bound is reported again, with what it waits for; and an end that nothing settles. */
export const RECOVERY_NOT_BOUND_EVERY_MS = 24 * 60 * 60_000

/**
 * Spec 018 RC-31: what one block showed of a recovery, kept with that block's number and hash until the block is final:
 * `done` (the owners are exactly [new passkey]), `changed` (it is an owner among others), `cancelled` or `taken` (the request
 * landed and no owner is one the account had). `cancelled` is the block of the module's own event that says so: a finished one looks the
 * same by its owners once the new passkey put one from before back. A recovery finishes or ends on this alone. Finality comes about 20 minutes,
 * thousands of blocks, after the block: this operator's own nodes are asked for its header again and not for its state, which
 * they need not have by then. `failed` ends nothing: a finalize of ours is in that block and did not finish this recovery (it
 * reverted, or its receipt says anything else), and once that is final the Safe is read again.
 */
export type SeenAt = {
  kind: 'done' | 'changed' | 'cancelled' | 'taken' | 'failed'
  block: number
  hash: string
  at: string
  owners: string[]
  /** Of `done` and `failed`, the finalize whose receipt said it, and of `cancelled` the transaction whose event did. Absent: a read of the Safe. */
  tx?: string
  /** Providers that name another block of that number were reported, once for this block. */
  disputed?: true
}

/**
 * The finalizes this operator signed for a recovery, each written before it leaves. All have one nonce of the relayer, so at
 * most one of them is ever mined, and its receipt says what it did. They are asked for before anything else is read.
 */
export type Finalize = {
  txs: string[]
  /** The relayer that signed them: the nonce is of this address, and another key's says nothing of them. Absent in one written before this was kept: this operator's relayer. */
  from?: string
  /** The relayer's nonce, not the module's. */
  nonce: number
  /** When the first was signed. */
  at: string
  /** Since when, and in how many passes in a row, neither this operator's nodes nor two independent witnesses know any of them. */
  missed?: { since: string; times: number }
  /** A block in which that nonce was spent already while none of them had a receipt: once final, another transaction took it. */
  spent?: { block: number; hash: string }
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
  /** RC-37: of a Safe that is recovered alone, the owners of the home, which it gets instead: `owner` is the first of them. */
  to?: OwnerSet
  /** With `to`: the passkeys among them whose signer is made with the request. */
  keys?: { x: string; y: string }[]
  /** The module's nonce the file signed: once it moved and nothing waits, this request landed and was cancelled. */
  recoveryNonce: string
  /**
   * otto/mamoru#615: the recovery module the file signed for. The record is followed there, whatever the Safe has on by then:
   * that signature is good on no other. Absent: a record of a version that knew one module (`RECOVERY_MODULE`).
   */
  module?: string
  /** The nonce of the Worker's challenge this request came with: the Worker binds that one (RC-33). */
  challenge?: string
  /** The owners when the request was made: a change to anything but [owner] is someone else's doing. */
  ownersBefore: string[]
  requestedAt: string
  /**
   * `done`: a block shows the new passkey as the one owner and is not final yet (a reorg can take it back). `home_ready`,
   * `bound`: that block is final (RC-31), on the home, on every Safe of the account. `split`: on the home, and Mamoru finishes nothing
   * more on the others, of which some stay as they were. `taken`: the request landed and the owners are none this account had (RC-38),
   * and the block that shows it is final too.
   */
  state: 'staged' | 'sending' | 'waiting' | 'done' | 'recovered' | HomeState | 'taken'
  /** Unix seconds, from the module; '0' while sending. */
  executeAfter: string
  txHash?: string
  /** Dropped once the one that was mined finished nothing, or the relayer's nonce went to something else: both final. */
  finalize?: Finalize
  /** The last block, give or take RECOVERY_OPEN_EVERY_S, in which this request had not ended: the event that ends it is after it. */
  openIn?: number
  /**
   * Since when a request that waited on chain is not there and its nonce is unspent (a reorg took it): after
   * RECOVERY_UNSETTLED_MS it is reported and is `sending` again, so the file can ask for the same recovery once more.
   */
  lostAt?: string
  /** When it became `done`: one that is not final after RECOVERY_FINAL_LATE_MS is reported. */
  doneAt?: string
  /** What a block showed, until that block is final or a reorg drops it. While it is here nothing else is read. */
  seen?: SeenAt
  /**
   * The highest block that is final and showed how this attempt stood: a node that answers for an older one is behind, and
   * nothing is taken from it. Once `home_ready` or `bound` it is the block that showed it, and the Worker keeps the new owner
   * at that height.
   */
  finalBlock?: number
  /** RC-33: the last state the Worker answered it applied; told again on every pass until it is this record's. */
  told?: HomeState
  /**
   * That two independent providers said of an end of this attempt that a final block does not show it: from then on none is taken from this operator's node
   * alone, and that others share the Safe is none. `block`: the highest such block. `ends`: the transactions of the module's events among them (`alsoDenied`),
   * which the search goes on past.
   */
  denied?: {
    block: number
    ends: string[]
  }
  /** That others hold the Safe was final, by two independent providers. Whatever is seen after it, they say as well at a later final block, or it is still so. */
  taken?: true
  /** When an end that nothing settled was last told, with what to look at. Told again every day, until the chain says more. */
  toldAt?: string
  /** After a denial, since when how it stands is not known and nobody was told what to look at: that is told after RECOVERY_FINAL_LATE_MS. */
  unknownAt?: string
  /** A request in doubt already reported to ops (kept across restarts, so the alert is sent once). */
  reported?: 'stale' | 'reverted' | 'void' | 'unsaid' | 'not-final'
  /** When it became `home_ready`: one that is not bound after RECOVERY_FINAL_LATE_MS is reported, and again every day. */
  homeReadyAt?: string
  notBoundAt?: string
  /** otto/mamoru#652: when ops was told that the passkey it linked is no owner of the home any more. Told once. */
  unlinkedAt?: string
  /**
   * otto/mamoru#613 (spec 018 RC-23): the file's signature of this request, while it may still have to be sent: `staged` with it before any
   * network is asked, and sent again with no file. Dropped once a final block shows the signed nonce spent. Never logged, and in no answer.
   */
  kept?: string
  /** RC-23: how often it was sent or refused since, and when it may be tried again: longer each time. */
  tries?: number
  tryAt?: string
  /** RC-23: how many of its transactions were mined and reverted, and the last of them. */
  reverts?: { n: number; last: string }
  /** That the home's operator does not say what it decided of it was reported. */
  unheard?: true
  /** RC-27: why it is not sent any more: something that does not change by itself. */
  stopped?: RecoveryStop
  /** RC-27: when the attempt it is part of ended, or was dropped: Mamoru does not send it again nor finalize it. */
  over?: string
  /**
   * With `over`, who closed it: an `owner`; or the `home`, of one Safe alone, which has other owners since and can have those again. Absent: its
   * attempt ended, by what became of another of its requests.
   */
  overBy?: 'owner' | 'home'
  /** The account it is of, by its address on Base, on the operator of another network: what that one shows is read before this is finalized (RC-30). */
  home?: string
  /** RC-32: the home's operator said that the account is bound or split: nothing but this request holds the lock here. */
  free?: true
  /** It was seen on chain once. A reorg can take it out and the chain can come back to it: that it is not there is never that nobody sent it. `gone`: it was not there any more for long enough to be sent again. */
  onChain?: true | 'gone'
  /** RC-28: the transactions in which an owner's cancel left right behind this request. What the file signed is public with them. */
  closes?: string[]
  /** RC-24: when an owner's cancel or close of it ran through us. Its chain says it in a final block only some minutes later. */
  confirming?: string
  /**
   * RC-37: the other requests signed for the same nonce. One of them all can land, and it can be one of these: then this is followed as that
   * one, and as the last one signed again when a reorg takes it back (`takesPlace`).
   */
  instead?: SignedOnce[]
  /** With `instead`: which of them all it is, in the order they were signed. Absent: the first. */
  nth?: number
  /** Of one that took the place of a later one: the block that showed that it landed. That it is not there any more is taken from no block under it. */
  landedIn?: number
  /** RC-37: that it waits and is not finalized: the owners of the home changed since the file signed, or it was closed. Said to the person. */
  held?: 'home-changed' | 'closed'
  /**
   * RC-38: no owner is one the account had, and either the request never landed or the block that shows it is not final yet:
   * said to the person and, once, to ops.
   */
  others?: true
}

/** Who it leaves the Safe with. */
export const newOwnersOf = (r: Pick<RecoveryRecord, 'owner' | 'to'>): NewOwners => r.to ?? (getAddress(r.owner) as Address)
const passkeysOf = (r: Pick<RecoveryRecord, 'x' | 'y' | 'to' | 'keys'>, registry: Registry): PasskeyOwner[] => (r.to ? (r.keys ?? []) : [r]).map(({ x, y }) => recoveryPasskeyOwner(BigInt(x), BigInt(y), registry))

/** RC-31: the home shows the new passkey alone, and that is final. */
export type HomeState = RecoveredState | 'split'
export const isHomeState = (state: RecoveryRecord['state']): state is HomeState => state === 'home_ready' || state === 'bound' || state === 'split'

/** Mamoru finalizes it no more, wherever it waits. One that is over by its home goes on once that is as it was signed for. */
export const closedForGood = (r: Pick<RecoveryRecord, 'over' | 'overBy'>): boolean => !!r.over && r.overBy !== 'home'

/** What is one request's own, and not of how the recovery of that Safe goes on: who signed it, for whom, how it left and what its transactions did, and who closed it. */
const ONCE = ['guardian', 'owner', 'x', 'y', 'to', 'keys', 'ownersBefore', 'requestedAt', 'kept', 'txHash', 'reverts', 'reported', 'closes', 'onChain', 'over', 'overBy', 'nth'] as const
export type SignedOnce = Pick<RecoveryRecord, (typeof ONCE)[number]> & { to: OwnerSet }

/** As of one Safe alone, whatever it was signed as: it may only leave that Safe with owners that the home has. */
function onceOf(r: RecoveryRecord): SignedOnce {
  const own = Object.fromEntries(ONCE.flatMap((k) => (r[k] === undefined ? [] : [[k, r[k]]]))) as Pick<RecoveryRecord, (typeof ONCE)[number]>
  // The rest that can be reported is of how it stood then. That its transactions revert is of itself, and it is not sent for that.
  if (own.reported !== 'reverted') delete own.reported
  return structuredClone({ ...own, to: r.to ?? { owners: [getAddress(r.owner) as Address], threshold: 1 }, keys: r.to ? (r.keys ?? []) : [{ x: r.x, y: r.y }] })
}

/** What `rec` takes the place of: a request for the same nonce that may still be sent by whoever has it, and what that one had taken the place of. */
export const insteadOf = (had: RecoveryRecord | undefined, rec: Pick<RecoveryRecord, 'recoveryNonce' | 'module'>): SignedOnce[] =>
  had?.kept && had.recoveryNonce === rec.recoveryNonce && isAddressEqual(getAddress(had.module ?? RECOVERY_MODULE), getAddress(rec.module ?? RECOVERY_MODULE)) ? [onceOf(had), ...(had.instead ?? [])] : []

/** The owners that the Safe had when each one of its nonce was signed: they can have changed by hand in between, and back. */
const ownersBefore = (rec: Pick<RecoveryRecord, 'ownersBefore' | 'instead'>): string[] => [rec, ...(rec.instead ?? [])].flatMap((r) => r.ownersBefore)

/** Another one was signed for its nonce after it. Only the last one signed is ever sent, whatever a reorg did to the ones before. */
export const replaced = (rec: Pick<RecoveryRecord, 'instead' | 'nth'>): boolean => !!rec.instead?.some((x) => (x.nth ?? 0) > (rec.nth ?? 0))

/** One of the others, and how it is there: until when it waits, or null when it does no more; none of it for one that is not there. */
export type Instead = { of: SignedOnce; landed: { until: bigint | null; block: number } | null }

/**
 * The record is of that one from here on, and what it was goes with the others: a reorg can bring it back. What was said of how that one waited
 * is not of this one, nor when it was sent last and what was missing then.
 */
export function takesPlace(rec: RecoveryRecord, { of, landed }: Instead): void {
  const others = [onceOf(rec), ...(rec.instead ?? []).filter((x) => x !== of)]
  for (const k of [...ONCE, 'confirming', 'held', 'tries', 'tryAt', 'lostAt', 'doneAt', 'landedIn'] as const) delete (rec as Partial<RecoveryRecord>)[k]
  const until = landed?.until?.toString()
  Object.assign(rec, structuredClone(of), { instead: others, state: until ? 'waiting' : 'sending', executeAfter: until ?? '0', ...(landed ? { onChain: true, landedIn: landed.block } : {}) })
  if (landed) delete rec.reported
}

/**
 * The one of them that the record is to be of, by what a Safe shows. Its nonce spent: the one that waits there, or that left the Safe with its owners.
 * Its nonce unspent: nothing landed, or a reorg took it, and only the last one that was signed is ever sent. Not by a block under the one that showed it
 * there: that node is behind, and what is sent for it would be paid for and do nothing.
 */
function insteadIn(rec: RecoveryRecord, r: Extract<GuardianRead, { kind: 'safe' }>, block: number): Instead | null {
  if (!rec.instead) return null
  if (r.recoveryNonce === BigInt(rec.recoveryNonce)) {
    return replaced(rec) && block >= (rec.landedIn ?? 0) ? { of: rec.instead.reduce((a, b) => ((b.nth ?? 0) > (a.nth ?? 0) ? b : a)), landed: null } : null
  }
  if (r.recoveryNonce !== BigInt(rec.recoveryNonce) + 1n) return null
  const shows = (to: NewOwners) => (r.request ? isRequestFor(r.request, to) : hasOwners(r, to))
  const of = shows(newOwnersOf(rec)) ? undefined : rec.instead.find((x) => shows(x.to))
  return of ? { of, landed: { until: r.request?.executeAfter ?? null, block } } : null
}

type Left = Pick<RecoveryRecord, 'txHash' | 'onChain' | 'closes'>
/** What the file signed for that nonce is known to somebody else: this operator sent it, by itself or with its cancel, or it was seen on chain. */
export const hasLeft = (r: Left & { instead?: Left[] }): boolean => !!r.txHash || !!r.onChain || !!r.closes?.length || !!r.instead?.some(hasLeft)

const ownCarriers = (r: Left): Hex[] => [r.txHash, ...(r.closes ?? [])].filter((h) => !!h) as Hex[]
/** The transactions of this operator that carried what the file signed for that nonce: the last one of the request by itself, and each close (RC-28). */
export const carriers = (r: Left & { instead?: Left[] }): Hex[] => [r, ...(r.instead ?? [])].flatMap(ownCarriers)

/** RC-27: the signed nonce was spent by something else, or the file is no longer a guardian there. */
export type RecoveryStop = 'spent' | 'not-guardian'

/** How a request that is kept is over, by `keptOver`. */
export type KeptEnd = 'landed' | 'unsent' | RecoveryStop

/** otto/mamoru#613 (spec 018 RC-22): what one Safe of the account is to a recovery by one file, as its chain says now. */
export type SafeForRecovery =
  | ({ kind: 'target' } & RecoveryTarget)
  | ({ kind: 'left-out' } & RecoveryLeftOut)
  /** It holds the file, and no recovery can start there now: neither a target nor one to leave out. `guardians`: of the home alone, which has another one that Mamoru did not add. */
  | { kind: 'refused'; chainId: SafeChainId; safe: Address; why: 'waits' | 'guardians' }
  | { kind: 'unread'; chainId: SafeChainId; safe: Address }

/** What became of a request that is kept, when it was about to be sent. */
export type KeptStep =
  | { kind: 'sent' }
  /** On chain already, or its transaction still pending: the record is followed. */
  | { kind: 'there' }
  /** Its transaction was mined and did nothing: the nonce it was signed with is unspent. */
  | { kind: 'reverted'; hash: string }
  /** Not now: it is tried again. */
  | { kind: 'later'; why: string }

/** What one pass of the tick found (and did) for a relayed recovery. */
export type RecoveryStep =
  /**
   * Not known: the chain did not answer, or not enough providers agree on what it says. `disputed`: what each said, when one of
   * them has another block. `others`: the owners the Safe shows, none of them one the account had, while that settles nothing.
   */
  /** `final`: the block that shows how it ended is final, and what is not known is another thing. */
  | { kind: 'unread'; why: string; disputed?: string; others?: Address[]; final?: true }
  /**
   * The signed nonce is unspent, so the request may still land. `unsettled`: not on chain yet, not old enough to report.
   * `reverted`: its own transaction was mined and reverted (anyone can resend it). `void`: the file is no longer a guardian, or
   * the module is off: cannot land now, could again. `stale`: not seen on chain for RECOVERY_UNSETTLED_MS. All kept, all but
   * the first reported. `others`: and the owners are these, none of them one the account had. `block`, here and below: where it had
   * not ended.
   */
  | { kind: 'unsettled' | 'reverted' | 'void' | 'stale'; others?: Address[]; block: number }
  | { kind: 'wait'; executeAfter: bigint; block: number }
  /** The wait is over and this pass may not send. */
  | { kind: 'due'; block: number }
  /** RC-37: another request for its nonce is the one that landed, or none is there any more and the last one signed is not this one. */
  | ({ kind: 'instead' } & Instead)
  /** It landed, nothing waits, an owner the account had is still one, and no event of the module says that it was cancelled. */
  | { kind: 'unsaid'; owners: Address[]; why: string }
  /**
   * The latest block, not known to be final, shows how it finished or ended. `done`: the owners are exactly [new passkey];
   * `txHash` when this operator finalized it. `cancelled`: the request landed, nothing waits, an owner the account had is still
   * one, and the module's event in that block says that it was, whatever changed after it. `changed`: the same, and the new passkey is an owner among others. `taken`: the same, and
   * no owner is one the account had, nor the new passkey: held by others. `failed`: `txHash`, ours, was mined there and
   * finished nothing, `why`.
   */
  | { kind: 'seen'; seen: SeenAt; txHash?: Hex; why?: string }
  /** The block that was kept is not final yet. */
  | { kind: 'held' }
  /** A reorg dropped the block that was kept: what it showed is no longer known. */
  | { kind: 'dropped'; seen: SeenAt; disputed?: string }
  /** The block that was kept is final, and two independent providers say that it does not show that. */
  | { kind: 'denied'; seen: SeenAt; why: string }
  /** The block that was kept is final, and so is what it showed. */
  | { kind: 'final'; seen: SeenAt; disputed?: string }
  | { kind: 'foreign'; newOwners: Address[]; executeAfter: bigint }

/** Not an answer yet: the block it is asked about, or that of the receipt it has, is not final for it. */
class NotFinal extends Error {}

/** What a retry of an earlier request must name again: that request, and the module that counts its nonce. */
export type RecoveryRetry = { recoveryNonce: string; guardian: string; owner: string; module: string }

export type RecoveryRequested = { state: 'requested'; chainId: number; safe: Address; newOwner: Address; executeAfter: string; txHash?: Hex; record: RecoveryRecord }

/** Whether a finalize may leave: asked only once the wait of this request is over, when it takes reads of its own (RC-30). */
export type MaySend = boolean | (() => Promise<boolean>)

/** The latest block a node gave. */
type Head = { number: bigint; hash: Hex; timestamp: bigint }

type Prepared = { prepareId: string; accountKey: string; safe: Address; guardian: Address; owner: PasskeyOwner; recoveryNonce: bigint; module: Address; challenge: string; hash: Hex; expires: number; retry?: RecoveryRetry }

export type RecoveryRelayDeps = {
  chainId: number
  registry: Registry
  client: PublicClient
  relayer: () => Address
  /**
   * `onSigned`: the signed transaction's hash and the relayer's nonce in it, before it is broadcast (a throw there sends
   * nothing). `only`: sent with that nonce and no other, beside the transactions that had it.
   */
  send: (tx: { to: Address; data: Hex }, onSigned?: (hash: Hex, nonce: number) => void, only?: { nonce: number; beside: readonly Hex[] }) => Promise<{ hash: Hex; receipt: TransactionReceipt }>
  now?: () => number
  /** Who confirms a kept block, each on its own (recovery-witnesses.ts). With too few, nothing here is ever final. */
  witnesses: () => RecoveryWitnesses
  /** Takes the secret parts out of a witness's error: its client has the provider's own URL. */
  scrub?: (text: string) => string
  /** How long one witness may take. */
  witnessMs?: number
  /** This chain's blocks in that many seconds; the ones of its reference when absent. */
  blocks?: (seconds: number) => number
  /** otto/mamoru#615: the team's Safes of this environment, now or before: one may be a guardian beside the file, which recovers alone. */
  teamSafes?: TeamSafes
}

/**
 * A finalize that neither this operator's nodes nor two independent witnesses know, in this many passes in a row and for this
 * long since the first of them, is nowhere: another may be sent, with the same nonce of the relayer. As long again for each one
 * more, so that a provider that hides them cannot make this sign one every few minutes.
 */
export const FINALIZE_MISSES = 5
export const FINALIZE_GONE_MS = 5 * 60_000

/** The receipt of a transaction, or null when the node has none. A read that failed throws. */
const receiptOf = async (client: PublicClient, hash: Hex): Promise<TransactionReceipt | null> => {
  try {
    return await client.getTransactionReceipt({ hash })
  } catch (e) {
    if (e instanceof TransactionReceiptNotFoundError) return null
    throw e
  }
}
/** One of ours, as it was asked for: a receipt of another transaction says nothing. */
const ownReceipt = async (client: PublicClient, hash: Hex): Promise<TransactionReceipt | null> => {
  const r = await receiptOf(client, hash)
  if (r && r.transactionHash.toLowerCase() !== hash.toLowerCase()) throw new Error(`the receipt given for ${hash} is of ${r.transactionHash}`)
  return r
}
/** All of a receipt that decides anything here, the same whoever gives it. */
const receiptKey = (r: TransactionReceipt): string => JSON.stringify([r.transactionHash, r.blockHash, r.blockNumber.toString(), r.status, r.logs.map((l) => [l.address, l.topics, l.data])]).toLowerCase()
/** Why the block a receipt names is not the node's own at that number, or null. The number is not in the hash of the block a receipt gives, and what is kept is asked again by it. */
const headerProblem = async (client: PublicClient, r: TransactionReceipt): Promise<string | null> => {
  const { hash } = await client.getBlock({ blockNumber: r.blockNumber })
  return hash?.toLowerCase() === r.blockHash.toLowerCase() ? null : `its receipt says block ${r.blockNumber}, ${r.blockHash}, and that block is ${hash}`
}
/** Whether the node knows a transaction that has no receipt there. A read that failed throws. */
const knows = async (client: PublicClient, hash: Hex): Promise<boolean> => {
  try {
    await client.getTransaction({ hash })
    return true
  } catch (e) {
    if (e instanceof TransactionNotFoundError) return false
    throw e
  }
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
  private readonly wait: (module: Address) => Promise<number>
  /** The modules' own events, for this relay and for the watch. */
  readonly events: RecoveryEvents

  /** This chain's blocks in that many seconds. */
  blocks(seconds: number): number {
    return this.deps.blocks?.(seconds) ?? Math.ceil((seconds * 1000) / chainOf(this.deps.chainId).blockTimeMs)
  }

  constructor(private readonly deps: RecoveryRelayDeps) {
    this.now = deps.now ?? Date.now
    this.events = new RecoveryEvents(deps.client, (seconds) => this.blocks(seconds), () => this.now())
    this.wait = recoveryWaits(deps.client as unknown as GuardianClient, deps.registry)
  }

  /**
   * `hash`: everything from that one block, so the module's nonce and the owners are never of two different moments. By its hash
   * and not its number: two nodes on two sides of a reorg have two blocks of one number, and what one of them has would then
   * be kept under the hash of the other. A node without that block, or for which it is no longer the chain's, refuses.
   * `module`: what the Safe holds on that one, whichever it has on.
   */
  read(safe: Address, hash?: Hex, module?: Address, client = this.deps.client): Promise<GuardianRead> {
    const c = client as unknown as GuardianClient
    const at = { blockHash: hash, requireCanonical: true }
    return readGuardian(hash === undefined ? c : { getCode: (a) => c.getCode({ ...a, ...at }), readContract: (a) => c.readContract({ ...a, ...at }) }, safe, this.deps.registry, module)
  }

  private seenAt(kind: SeenAt['kind'], block: { number: bigint; hash: Hex }, owners: Address[]): SeenAt {
    return { kind, block: Number(block.number), hash: block.hash, at: new Date(this.now()).toISOString(), owners }
  }

  private ask<T>(witnesses: RecoveryWitnesses, question: (client: PublicClient) => Promise<T>): Promise<Said<T>[]> {
    return askWitnesses(witnesses, question, { ms: this.deps.witnessMs, scrub: this.deps.scrub, early: (e) => e instanceof NotFinal })
  }

  /**
   * RC-31: what became of the block that was kept. `held`: it is the chain's and not final yet, by this operator's own reads.
   * Anything else is for the witnesses to say, because the proxy's two answers can come from two providers, one of them on a
   * side the chain left: a block is the one of that number for good once two independent ones have it at or under their
   * finalized one, and they are more than all that have any other. That is `final` for the block that was kept and `dropped`
   * for another one: until then what was seen stays, because the chain can come back to it. A lone provider on a lost side is
   * so outvoted, and reported. Throws when they do not settle it. The finalized number is asked for before the header: a
   * header read first could be of a block that a reorg replaced before that height was final.
   */
  private async keptBlock(kept: { block: number; hash: string }): Promise<{ kind: 'final' | 'held' | 'dropped'; disputed?: string }> {
    const at = BigInt(kept.block)
    const headers = async (client: PublicClient) => {
      const { number: final } = await client.getBlock({ blockTag: 'finalized' })
      const { hash } = await client.getBlock({ blockNumber: at })
      if (!hash) throw new Error('a header with no hash')
      return { hash: hash as string, final: final !== null && final >= at }
    }
    const says = (h: { hash: string; final: boolean }) => `${h.hash === kept.hash ? '' : 'another block, '}${h.final ? 'final' : 'not final yet'}`
    const own = await headers(this.deps.client)
    if (own.hash === kept.hash && !own.final) return { kind: 'held' }
    const witnesses = this.deps.witnesses()
    if (witnesses === 'none') {
      // A lab or a fork: the one node is the chain.
      if (!own.final) throw new Error(says(own))
      return { kind: own.hash === kept.hash ? 'final' : 'dropped' }
    }
    const said = await this.ask(witnesses, headers)
    // Two keys of one operator are one opinion, and none when they differ.
    const opinions = new Map<string, Map<string, boolean>>()
    for (const { operator, answer: h } of said) if (h) opinions.set(operator, (opinions.get(operator) ?? new Map<string, boolean>()).set(h.hash, h.final || !!opinions.get(operator)?.get(h.hash)))
    const votes = new Map<string, { all: number; final: number }>()
    for (const o of opinions.values()) {
      if (o.size !== 1) continue
      for (const [hash, final] of o) {
        const v = votes.get(hash) ?? { all: 0, final: 0 }
        votes.set(hash, { all: v.all + 1, final: v.final + (final ? 1 : 0) })
      }
    }
    const total = [...votes.values()].reduce((a, v) => a + v.all, 0)
    const settled = [...votes].find(([, v]) => v.final >= WITNESSES_NEEDED && v.final > total - v.all)?.[0]
    // Whoever has another block first: a log line is cut.
    const tally = [{ operator: 'the proxy', says: says(own) }, ...said.map((s) => ({ operator: s.operator, says: s.answer ? says(s.answer) : s.why }))].sort((a, b) => Number(b.says.startsWith('another block')) - Number(a.says.startsWith('another block')))
    const all = tally.map((s) => `${s.operator}: ${s.says}`).join(', ')
    const hashes = new Set([own.hash, ...said.flatMap((s) => (s.answer ? [s.answer.hash] : []))])
    // Said by all of them it is a reorg, and nobody is outvoted.
    if (settled !== undefined) return { kind: settled === kept.hash ? 'final' : 'dropped', ...(hashes.size > 1 ? { disputed: all } : {}) }
    throw Object.assign(new Error(`it is not confirmed by ${WITNESSES_NEEDED} independent providers (${all})`), hashes.size > 1 || !hashes.has(kept.hash) ? { disputed: all } : {})
  }

  /** The passkey factory holds its pinned code on this chain: the new owner can be created here. Throws when nobody says. */
  private async factoryHere(): Promise<boolean> {
    const code = await this.deps.client.getCode({ address: SIGNER_FACTORY })
    return !!code && code !== '0x' && keccak256(code) === SIGNER_FACTORY_CODEHASH
  }

  private factoryReady(): Promise<boolean> {
    return this.factoryHere().catch(() => false)
  }

  /**
   * RC-22: what this Safe is to a recovery by `guardian`. A target holds the file, alone or beside the team's Safe, waits for nothing
   * and can have a new passkey as its owner; it carries what its request is signed for. One that does not hold the file, or where no new
   * passkey can sign, is left out. So is one that the file alone does not recover, for another guardian that Mamoru did not add, for two that have to
   * ask, or for two modules: refused, it would hold back the home's recovery for good. `home`: nothing starts without it, so nobody asks if it has money when it would be left out.
   */
  async standing(safe: Address, guardian: Address, home = false): Promise<SafeForRecovery> {
    const at = { chainId: this.deps.chainId as SafeChainId, safe }
    try {
      const [r, factory] = await Promise.all([this.read(safe), this.factoryHere()])
      if (r.kind === 'unread') throw new Error(r.error)
      const out = async (reason: LeftOutWhy): Promise<SafeForRecovery> => ({ kind: 'left-out', ...at, reason, ...(home ? { hasMoney: true } : await this.money(safe)) })
      if (r.kind === 'none') return await out('not-deployed')
      if (!factory) return await out('no-passkey-signer')
      // Two of them on is nothing Mamoru did, and the file can be a guardian on either.
      const others = async (): Promise<SafeForRecovery> => (home ? { kind: 'refused', ...at, why: 'guardians' } : await out('other-guardians'))
      if (r.recoveryModulesOn.length > 1) {
        const each = await Promise.all(r.recoveryModulesOn.map((m) => this.read(safe, undefined, m)))
        if (each.some((x) => x.kind === 'safe' && x.guardians.some((g) => isAddressEqual(g, guardian)))) return await others()
        const unread = each.find((x) => x.kind !== 'safe')
        if (!unread) return await out('no-file')
        // It is left out whichever of the two it is, so a read that fails does not hold back the home. Of the home itself nothing is guessed.
        if (home) throw new Error(unread.kind === 'unread' ? unread.error : 'the Safe reads as not deployed')
        return await out('unread')
      }
      if (!r.moduleEnabled || !r.guardians.some((g) => isAddressEqual(g, guardian))) return await out('no-file')
      // Before what waits there: the other guardian can ask for one after another, and the home would wait for each of them.
      if (!home && !this.recovers(r, guardian)) return await others()
      if (r.requests.length) return { kind: 'refused', ...at, why: 'waits' }
      if (!this.recovers(r, guardian)) return await others()
      return { kind: 'target', ...at, module: r.module, waitSeconds: await this.wait(r.module), recoveryNonce: r.recoveryNonce.toString() }
    } catch (e) {
      logErr(`[guardian-recovery] ${shortAddress(safe)} on chain ${this.deps.chainId} was not read:`, firstLine(e))
      return { kind: 'unread', ...at }
    }
  }

  /** Whether the Safe holds the network's own coin, a token, a vault's share or a position that Mamoru knows. One that is not read may, when no other says so. */
  private async money(safe: Address): Promise<Pick<RecoveryLeftOut, 'hasMoney' | 'moneyUnread'>> {
    const { client, registry } = this.deps
    const holds = registry.entries.filter((e) => e.kind === 'token' || e.kind === 'vault' || e.name === 'NonfungiblePositionManager')
    const all = await Promise.allSettled([client.getBalance({ address: safe }), ...holds.map((e) => client.readContract({ address: e.address, abi: erc20Abi, functionName: 'balanceOf', args: [safe] }))])
    if (all.some((r) => r.status === 'fulfilled' && r.value > 0n)) return { hasMoney: true }
    return all.some((r) => r.status === 'rejected') ? { hasMoney: true, moneyUnread: true } : { hasMoney: false }
  }

  /**
   * RC-23: one target checked before any network is asked: the file signed this request for this owner, on the module and with the nonce
   * the Safe has now, and the chain takes it. What is given back is to be stored; nothing is sent.
   */
  async stage(safe: Address, ask: { guardian: Address; to: NewOwners; signers: PasskeyOwner[]; signature: Hex; challenge: string; target: Pick<RecoveryTarget, 'module' | 'recoveryNonce'> }): Promise<RecoveryRecord> {
    const module = getAddress(ask.target.module) as Address
    const nonce = BigInt(ask.target.recoveryNonce)
    const signer = await recoveryRequestSigner({ chainId: this.deps.chainId, safe, newOwner: ask.to, nonce, module }, ask.signature)
    if (!signer || !isAddressEqual(signer, ask.guardian)) refuse(400, 'BAD_SIGNATURE', 'the recovery file did not sign this request')
    const r = await this.checked({ accountKey: '', safe }, ask.guardian, ask.to)
    if (r.recoveryNonce !== nonce || !isAddressEqual(r.module, module)) refuse(409, 'RECOVERY_STALE', 'the account changed since this was signed, start again')
    const record: RecoveryRecord = {
      chainId: this.deps.chainId,
      safe,
      guardian: ask.guardian,
      ...(typeof ask.to === 'string' ? { owner: ask.to, ...words(ask.signers[0]!) } : { owner: ask.to.owners[0]!, x: '0x0', y: '0x0', to: ask.to, keys: ask.signers.map(words) }),
      recoveryNonce: nonce.toString(),
      module,
      challenge: ask.challenge,
      ownersBefore: r.owners.map((o) => getAddress(o)),
      requestedAt: new Date(this.now()).toISOString(),
      state: 'staged',
      executeAfter: '0',
      kept: ask.signature,
    }
    await this.simulate(this.keptCall(record, r.guardians), 'RECOVERY_SIMULATION_FAILED')
    return record
  }

  private keptCall(rec: RecoveryRecord, guardians: readonly Address[]): { to: Address; data: Hex } {
    return requestToOwnersCall({ chainId: rec.chainId, safe: getAddress(rec.safe), to: newOwnersOf(rec), signers: passkeysOf(rec, this.deps.registry), guardian: getAddress(rec.guardian), signature: rec.kept as Hex, guardians, nonce: BigInt(rec.recoveryNonce), module: getAddress(rec.module!), registry: this.deps.registry })
  }

  /**
   * RC-23: sends a request that is kept, for the first time or again, after the same checks. `keep` looks if it may still leave, and
   * stores what changes in the record, before the transaction does (a throw there sends nothing). Whether it landed is not decided
   * here: `advance` follows it.
   */
  async sendKept(rec: RecoveryRecord, keep: () => void): Promise<KeptStep> {
    const later = (why: string): KeptStep => ({ kind: 'later', why })
    // RC-28: by itself the request would be there with nothing to cancel it, against what an owner signed. Whether that close landed is for the chain.
    const closed = 'an owner closed it: it is not sent by itself any more'
    if (rec.closes?.length) return later(closed)
    const safe = getAddress(rec.safe) as Address
    const module = getAddress(rec.module!) as Address
    try {
      const status = rec.txHash ? await this.txStatus(rec.txHash as Hex) : 'absent'
      // One that landed is there, whatever the module shows: a node behind would have it sent, and paid for, a second time.
      if (status === 'pending' || status === 'landed') return { kind: 'there' }
      for (const hash of carriers({ instead: rec.instead })) if ((await this.txStatus(hash)) === 'landed') return { kind: 'there' }
      const r = await this.read(safe, undefined, module)
      if (r.kind !== 'safe') return later(r.kind === 'none' ? 'the Safe reads as not deployed' : r.error)
      if (r.recoveryNonce !== BigInt(rec.recoveryNonce)) {
        // A node behind the one that was asked when it was signed; or its own transaction, which landed.
        if (r.recoveryNonce < BigInt(rec.recoveryNonce)) return later('the module nonce reads as older than the one it was signed with')
        if (isRequestFor(r.request, newOwnersOf(rec))) rec.onChain = true
        return hasLeft(rec) ? { kind: 'there' } : later('something else used the nonce it was signed with')
      }
      // Its answer was lost, and this is the first that is known of it. Counted with the nonce unspent: after an earlier one of ours landed, it reverts and nothing is wrong.
      if (status === 'reverted' && rec.reverts?.last !== rec.txHash) return { kind: 'reverted', hash: rec.txHash! }
      // All that `stage` asked, as it is now: on any module, and not on this one alone.
      const now = await this.checked({ accountKey: '', safe }, getAddress(rec.guardian) as Address, newOwnersOf(rec))
      if (now.recoveryNonce !== BigInt(rec.recoveryNonce) || !isAddressEqual(now.module, module)) return later('the account changed since this was signed')
      if (!(await this.factoryHere())) return later('a new passkey cannot be made the owner on this network yet')
      const call = this.keptCall(rec, now.guardians)
      await this.simulate(call, 'RECOVERY_SIMULATION_FAILED')
      const { hash, receipt } = await this.deps.send(call, (hash) => {
        // No lock keeps an owner's close out.
        if (rec.closes?.length) throw new Error(closed)
        if (replaced(rec)) throw new Error('another one was signed after it: only that one is sent')
        const { state, txHash } = rec
        Object.assign(rec, { state: 'sending', txHash: hash })
        try {
          keep()
        } catch (e) {
          rec.state = state
          if (txHash) rec.txHash = txHash
          else delete rec.txHash
          throw e
        }
      })
      if (receipt.status !== 'reverted') return { kind: 'sent' }
      // The same here: not read, or by a node that is behind, it is counted by the next try, which finds it by its hash.
      const after = await this.read(safe, undefined, module)
      if (after.kind !== 'safe') return later('its transaction was mined and reverted, and the module could not be read')
      if (after.recoveryNonce < BigInt(rec.recoveryNonce)) return later('its transaction was mined and reverted, and the module nonce reads as older than the one it was signed with')
      return after.recoveryNonce > BigInt(rec.recoveryNonce) ? { kind: 'there' } : { kind: 'reverted', hash }
    } catch (e) {
      return later(firstLine(e))
    }
  }

  /** One approval by this file is enough for the module to take a request, and whoever else is a guardian is a Safe of the team. */
  private recovers(r: Extract<GuardianRead, { kind: 'safe' }>, guardian: Address): boolean {
    return r.moduleEnabled && r.guardianThreshold === 1n && this.holds(r.guardians, guardian)
  }

  /**
   * What became of a request that is kept, in blocks that are final and later than it: `landed`, its nonce was used by it; `spent`, by something else;
   * `not-guardian`, the file no longer recovers that Safe (RC-28); `unsent`, its attempt ended before that block (RC-27), nobody had sent
   * it by then and nobody does from here. Each of them lets go of the Safe or of what was kept, so two independent providers say it, and
   * more than say otherwise: one node can be behind, or wrong. Null: it can still land, or it is there in a block that is not final yet.
   */
  async keptOver(rec: RecoveryRecord): Promise<KeptEnd | null> {
    const own = await this.keptIn(rec, this.deps.client)
    if (own === 'unsent') {
      const now = await this.read(getAddress(rec.safe) as Address, undefined, getAddress(rec.module!) as Address)
      if (now.kind !== 'safe') throw new Error(now.kind === 'none' ? 'the Safe reads as not deployed' : now.error)
      if (now.recoveryNonce !== BigInt(rec.recoveryNonce)) return null
    }
    const witnesses = this.deps.witnesses()
    if (own === null || witnesses === 'none') return own
    const said = await this.ask(witnesses, (client) => this.keptIn(rec, client))
    const { yes, no } = opinions(said.filter((s) => !s.why), (s) => s.answer === own)
    if (yes.length >= WITNESSES_NEEDED && yes.length > no.length) return own
    throw new Error(`that it is ${own} is not confirmed by ${WITNESSES_NEEDED} independent providers (${said.map((s) => `${s.operator}: ${s.why || (s.answer ?? 'it can still land')}`).join(', ')})`)
  }

  /** The same, by one provider, in the block that it has as final. */
  private async keptIn(rec: RecoveryRecord, client: PublicClient): Promise<KeptEnd | null> {
    const { number, hash, timestamp } = await client.getBlock({ blockTag: 'finalized' })
    if (!hash) throw new Error('the finalized block has no hash')
    const from = Number(timestamp) * 1000
    // The file was signed for what the last block showed. One from before that has the Safe as it was: a file set up since is no guardian there.
    if (from <= Date.parse(rec.requestedAt)) return null
    const [safe, module, file] = [rec.safe, rec.module!, rec.guardian].map((a) => getAddress(a) as Address) as [Address, Address, Address]
    const held = async (at?: Hex) => {
      const r = await this.read(safe, at, module, client)
      if (r.kind !== 'safe') throw new Error(r.kind === 'none' ? 'the Safe reads as not deployed' : r.error)
      return r
    }
    const r = await held(hash)
    const to = newOwnersOf(rec)
    const asked = isRequestFor(r.request, to)
    // That node is behind what was read when it was signed: it says nothing of it.
    if (r.recoveryNonce < BigInt(rec.recoveryNonce)) return null
    if (r.recoveryNonce === BigInt(rec.recoveryNonce)) {
      const never = !!rec.over && !hasLeft(rec) && from > Date.parse(rec.over)
      if (never && !asked) return 'unsent'
      if (this.recovers(r, file)) return null
      // And it is none now: put back since, what it signed is good again.
      const now = await held()
      return now.recoveryNonce === BigInt(rec.recoveryNonce) && !this.recovers(now, file) ? 'not-guardian' : null
    }
    // Its own that waits is `asked`, so any request in the second part is another one: that one used the nonce, whatever the owners are. Of several, that the
    // module says that it was finalized (`advance`), in a block that is final.
    const has = hasOwners(r, to) && !(r.request && r.recoveryNonce === BigInt(rec.recoveryNonce) + 1n)
    if (has && rec.instead?.length && rec.state !== 'recovered' && !isHomeState(rec.state)) return null
    if (asked || has) return 'landed'
    // One that it took the place of, or an end that was seen and is not final yet: what follows it (`advance`) goes on with that, and it is asked for then.
    if (rec.seen || insteadIn(rec, r, Number(number))) return null
    // Of the ones that carried it one landed, or none did and something else used the nonce: not while a node still has one with no receipt.
    let waits = false
    for (const hash of ownCarriers(rec)) {
      const receipt = await receiptOf(client, hash)
      if (receipt?.status === 'success') return 'landed'
      if (!receipt && (await knows(client, hash))) waits = true
    }
    return waits ? null : 'spent'
  }

  /** RC-28: what closes a request that is kept: the file's request by itself, with no signer made for the new passkey, which gets nothing. */
  closing(rec: RecoveryRecord): Omit<Closing, 'nothing'> {
    const [module, guardian, recoveryNonce] = [getAddress(rec.module!) as Address, getAddress(rec.guardian) as Address, BigInt(rec.recoveryNonce)]
    return {
      challenge: rec.challenge!,
      module,
      guardian,
      recoveryNonce,
      request: (guardians) => ({ ...recoveryRequestCall({ chainId: rec.chainId, safe: getAddress(rec.safe), newOwners: rec.to?.owners ?? [getAddress(rec.owner)], newThreshold: BigInt(rec.to?.threshold ?? 1), nonce: recoveryNonce, guardian, signature: rec.kept as Hex, guardians, module, registry: this.deps.registry }), mayFail: true }),
    }
  }

  /** `retry`: a request of this account still `sending` with no signed transaction: allowed again, for the same new passkey, while its signed nonce is unspent. */
  async prepare(account: RecoveryAccount, body: RecoveryPrepareBody, retry?: RecoveryRetry): Promise<RecoveryToSign> {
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
    // The text says how long the wait is: one of the waits there are on this chain, and below the one of this account.
    let waitSeconds = 0
    try {
      const said = (seconds: number) => ({ domain: body.domain as string, account: account.safe, guardian: guardian!, newOwner: owner!.address, chainIds: [this.deps.chainId], waitSeconds: seconds, nonce: body.nonce as string, issuedAt: body.issuedAt as string })
      const waits = recoveryModules(this.deps.registry).map((m) => m.waitSeconds)
      waitSeconds = waits.find((s) => recoveryRequestMessage(said(s)) === (body.proof as { message?: unknown }).message) ?? waits[0]!
      await verifyRecoveryRequestProof(body.proof as { message: unknown; signature: unknown }, said(waitSeconds), this.now())
    } catch (e) {
      refuse(400, 'RECOVERY_PROOF_REFUSED', e instanceof Error ? e.message : 'the request does not check out')
    }
    const r = await this.checked(account, guardian!, owner!.address)
    const wait = await this.wait(r.module).catch((e): never => {
      console.error('[guardian-recovery] prepare refused:', firstLine(e))
      return refuse(503, 'RECOVERY_READ_UNAVAILABLE', 'the account could not be read just now: nothing was prepared, try again in a minute')
    })
    if (wait !== waitSeconds) refuse(409, 'RECOVERY_STALE', 'the wait of a recovery on this account is another one: start again')
    if (retry) await this.mayRetry(account, retry, guardian!, owner!, r)
    if (!(await this.factoryReady())) refuse(409, 'RECOVERY_NOT_OFFERED_CHAIN', 'a new passkey cannot be made the owner on this network yet')
    const hash = recoveryHash({ chainId: this.deps.chainId, safe: account.safe, newOwners: [owner!.address], nonce: r.recoveryNonce, module: r.module })
    this.sweep()
    if (this.prepared.size >= RECOVERY_MAX_PREPARED) refuse(503, 'RECOVERY_BUSY', 'too many recoveries are waiting to be signed, try again in a minute')
    for (const [id, p] of this.prepared) if (p.accountKey === account.accountKey) this.prepared.delete(id)
    const prepareId = toHex(randomBytes(16)).slice(2)
    const expires = this.now() + RECOVERY_PREPARE_TTL_MS
    this.prepared.set(prepareId, { prepareId, accountKey: account.accountKey, safe: account.safe, guardian: guardian!, owner: owner!, recoveryNonce: r.recoveryNonce, module: r.module, challenge: body.nonce as string, hash, expires, ...(retry ? { retry } : {}) })
    return {
      prepareId,
      chainId: this.deps.chainId,
      safe: account.safe,
      guardian: guardian!,
      newOwner: owner!.address,
      newPasskey: words(owner!),
      recoveryNonce: r.recoveryNonce.toString(),
      recoveryHash: hash,
      module: r.module,
      waitSeconds: wait,
      expiresAt: new Date(expires).toISOString(),
    }
  }

  /**
   * A retry keeps its first target, the same file for the same new passkey, and takes the place of a request that never landed:
   * what was signed for one nonce of one module lands once, so on the same module the two requests are one. When the account has
   * another module on now, the first one is still good on the module it was signed for. That one is off (`checked`: one module on, and
   * nothing waits), where nothing can be finalized; its nonce must be unspent, or the first request landed and it is the one to follow.
   */
  private async mayRetry(account: RecoveryAccount, retry: RecoveryRetry, guardian: Address, owner: PasskeyOwner, r: Extract<GuardianRead, { kind: 'safe' }>): Promise<void> {
    if (!isAddressEqual(getAddress(retry.guardian), guardian) || !isAddressEqual(getAddress(retry.owner), owner.address)) refuse(409, 'RECOVERY_PENDING', 'a recovery was already asked for on this account: asking again takes the same recovery file and the same new passkey')
    const module = getAddress(retry.module) as Address
    const first = isAddressEqual(module, r.module) ? r : await this.read(account.safe, undefined, module)
    if (first.kind !== 'safe') refuse(503, 'RECOVERY_READ_UNAVAILABLE', 'the account could not be read just now: nothing was prepared, try again in a minute')
    if ((first as typeof r).recoveryNonce !== BigInt(retry.recoveryNonce)) refuse(409, 'RECOVERY_PENDING', 'the recovery asked for before may have started: check again in a few minutes')
  }

  /**
   * The Safe as it must be for a recovery by this file to this passkey: deployed, the module on with this file as a guardian,
   * alone or beside the team's Safe (threshold 1), no request waiting, and the passkey not already the owner.
   */
  private async checked(account: RecoveryAccount, guardian: Address, to: NewOwners): Promise<Extract<GuardianRead, { kind: 'safe' }>> {
    const read = await this.read(account.safe)
    if (read.kind === 'unread') refuse(503, 'RECOVERY_READ_UNAVAILABLE', 'the account could not be read just now: nothing was prepared, try again in a minute')
    if (read.kind === 'none') refuse(409, 'RECOVERY_SAFE_NOT_DEPLOYED', 'this account has no Safe on this network')
    const r = read as Extract<GuardianRead, { kind: 'safe' }>
    if (r.recoveryModulesOn.length > 1 || !this.recovers(r, guardian)) refuse(409, 'RECOVERY_NOT_GUARDIAN', 'this recovery file cannot recover this account')
    if (r.requests.length) refuse(409, 'RECOVERY_PENDING', 'a recovery is already waiting on this account')
    if (typeof to === 'string' ? r.owners.some((o) => isAddressEqual(o, to)) : hasOwners(r, to)) refuse(409, 'RECOVERY_ALREADY_OWNER', 'this passkey already signs for this account')
    return r
  }

  /** The file is one of the guardians, and whoever else is there is a Safe of the team. */
  private holds(guardians: readonly Address[], file: Address): boolean {
    return guardians.some((g) => isAddressEqual(g, file)) && guardians.every((g) => isAddressEqual(g, file) || !!teamSafeAt(this.deps.teamSafes, g))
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
    const signer = await recoveryRequestSigner({ chainId: this.deps.chainId, safe: account.safe, newOwner: held.owner.address, nonce: held.recoveryNonce, module: held.module }, signature)
    if (!signer || !isAddressEqual(signer, held.guardian)) refuse(400, 'BAD_SIGNATURE', 'the recovery file did not sign this request')
    const r = await this.checked(account, held.guardian, held.owner.address)
    if (r.recoveryNonce !== held.recoveryNonce || !isAddressEqual(r.module, held.module)) refuse(409, 'RECOVERY_STALE', 'the account changed since this was prepared, start again')
    if (held.retry) await this.mayRetry(account, held.retry, held.guardian, held.owner, r)
    const call = requestToPasskeyCall({ chainId: this.deps.chainId, safe: account.safe, owner: held.owner, guardian: held.guardian, signature, guardians: r.guardians, nonce: held.recoveryNonce, module: held.module, registry: this.deps.registry })
    await this.simulate(call, 'RECOVERY_SIMULATION_FAILED')
    const record: RecoveryRecord = {
      chainId: this.deps.chainId,
      safe: account.safe,
      guardian: held.guardian,
      owner: held.owner.address,
      ...words(held.owner),
      recoveryNonce: held.recoveryNonce.toString(),
      module: held.module,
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
    const after = safeOf(await this.read(account.safe, undefined, held.module).catch(() => ({ kind: 'unread', error: 'read failed' }) as GuardianRead))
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
   * our own, by its receipt, before the head. A block that is finally another one sends the record back to the start: a
   * finalize it took with it, and that is mined nowhere else, is sent again. While one has no outcome the Safe is read in the
   * very block where its nonce was seen unspent, so what is there is not its doing, and that only sends it again, or shows the
   * recovery done: that it was cancelled, or that others hold the Safe, ends nothing until the nonce is spent and final. Once two
   * providers denied an end, none is taken from this operator's node alone (`take`), and that the new passkey is an owner among others says nothing of
   * how it ended: the module's event does (`endedAt`).
   *
   * `keep`: what the record has to say of our finalizes from now on, on disk when it returns; null once none of them can be
   * mined any more. Called with a new one before it leaves, which `leaves` says (a throw there sends nothing).
   */
  async advance(rec: RecoveryRecord, send: MaySend = true, keep: (finalize: Finalize | null, leaves?: true) => void = () => {}): Promise<RecoveryStep> {
    const safe = getAddress(rec.safe) as Address
    const module = getAddress(rec.module ?? RECOVERY_MODULE) as Address
    // What is asked about is what is answered for, whatever the record says once the chain has answered. A cancel kept by a version that
    // asked for no event is read again, and its event with it.
    const seen = rec.seen?.kind === 'cancelled' && !rec.seen.tx ? undefined : rec.seen
    if (seen) {
      try {
        const { kind, disputed } = await this.keptBlock(seen)
        const why = kind === 'final' ? await this.denied(rec, seen) : null
        if (why !== null) return { kind: 'denied', seen, why }
        const gone = kind === 'final' && seen.kind === 'done' ? await this.notOwner(rec, seen.block) : null
        if (gone !== null) return { kind: 'unread', why: `it was done in block ${seen.block}, and ${gone}`, final: true, ...(disputed ? { disputed } : {}) }
        return kind === 'held' ? { kind } : { kind, seen, ...(disputed ? { disputed } : {}) }
      } catch (e) {
        const disputed = (e as { disputed?: string }).disputed
        return { kind: 'unread', why: `block ${seen.block}, kept until it is final: ${firstLine(e)}`, ...(disputed ? { disputed } : {}) }
      }
    }
    /** Nobody knows them: another one goes with their nonce, so that one of them all is mined at most. */
    let again: Finalize | undefined
    let head: Head | undefined
    if (rec.finalize) {
      const f = rec.finalize
      let ours: Awaited<ReturnType<GuardianRecoveryRelay['ourFinalize']>>
      try {
        ours = await this.ourFinalize(rec, f, keep)
      } catch (e) {
        ours = { kind: 'unread', why: `our finalize ${f.txs.at(-1)}: ${firstLine(e)}` }
      }
      if (ours === 'over') keep(null)
      else if (!('nowhere' in ours)) {
        // Anyone can finalize: that ours still waits, or that this operator's nodes say so, hides no recovery that is over. What
        // ours does with its nonce is the relayer's, and says nothing of this one any more.
        const late = ours.kind === 'unread' && this.now() - Date.parse(f.at) >= FINALIZE_GONE_MS
        return (late && (await this.doneSomewhere(rec))) || ours
      }
      else [again, head] = [f, ours.nowhere]
    }
    try {
      head ??= await this.head()
    } catch (e) {
      return { kind: 'unread', why: `latest block: ${firstLine(e)}` }
    }
    const block = head
    // Nothing older than what is final already: that node is behind, and the owners it shows are the ones of before.
    if (block.number < BigInt(rec.finalBlock ?? 0)) return { kind: 'unread', why: `the latest block given is ${block.number}, and what block ${rec.finalBlock} showed is final` }
    const got = await this.read(safe, block.hash, module)
    if (got.kind !== 'safe') return { kind: 'unread', why: `the Safe at block ${block.number}: ${got.kind === 'none' ? 'no code' : got.error}` }
    const r = got
    const other = insteadIn(rec, r, Number(block.number))
    // One that waits there is one that landed. That the Safe has the owners of one is not: they can have come by hand, and another one have landed.
    const several = !!rec.instead?.length
    if (other && (r.request || !other.landed)) return { kind: 'instead', ...other }
    const plan = planRecovery(r, newOwnersOf(rec), block.timestamp)
    // RC-38: the nonce is judged before the owners. A request that lands moves the module's nonce past the one the file signed,
    // and nothing moves it back: a block with it moved is one after this request, and only there do the owners say how it
    // ended. The new passkey may have been the one owner before, and a node far behind still shows that.
    const how = this.endedAs(rec, { owners: r.owners, threshold: r.threshold, nonce: r.recoveryNonce, request: r.request })
    if (how === 'waits' && !isRequestFor(r.request, newOwnersOf(rec))) return { kind: 'foreign', newOwners: r.request!.newOwners, executeAfter: r.request!.executeAfter }
    const landed = how !== 'before'
    // Of one alone: with its nonce spent and nothing of it waiting it can land no more, so that its Safe has them is what counts, also when an owner put them there and cancelled it.
    if (how === 'done' && !several) return this.take(rec, { kind: 'seen', seen: this.seenAt('done', block, r.owners) })
    // It is over when its nonce is older than the last one used, whatever waits there now: that is another request, with an end of its own.
    if (plan.kind === 'none' || plan.kind === 'done' || (landed && how !== 'waits')) {
      const has = (o: string) => r.owners.some((x) => isAddressEqual(x, getAddress(o)))
      const known = [...(rec.to?.owners ?? [rec.owner]), ...ownersBefore(rec)].some(has)
      if (landed && again) return { kind: 'unread', why: `nothing is settled before the nonce ${again.nonce} of our finalize ${again.txs.at(-1)} is spent: in block ${block.number} no request waits and the owners are ${r.owners.join(',')}`, ...(known ? {} : { others: r.owners }) }
      if (other || how === 'done' || how === 'cancelled' || (how === 'changed' && (rec.denied || rec.to))) return this.endedAt(rec, block, r.owners, !!other || (rec.to?.owners ?? [rec.owner]).some(has))
      if (how !== 'before' && how !== 'waits') return this.take(rec, { kind: 'seen', seen: this.seenAt(how, block, r.owners) })
      const at = Number(block.number)
      const others = known ? {} : { others: r.owners }
      // With the nonce unmoved this read is behind the request (a lagging node, a reorg) or the request never landed: a
      // `waiting` record is never released on it, and neither is one whose owners changed meanwhile (RC-28), to others too.
      if (rec.state !== 'sending') return { kind: 'unsettled', ...others, block: at }
      // The file is no longer a guardian here (an owner revoked it) or the module is off: its signature cannot start a
      // request now. It still can once that file is a guardian again (its nonce is unspent), so the record and the lock
      // stay (`void`, reported); released only once the module nonce moves.
      if (!r.moduleEnabled || !r.guardians.some((g) => isAddressEqual(g, rec.guardian as Address))) return { kind: 'void', ...others, block: at }
      // Never released while the signed nonce is unspent, even when our own transaction reverted: the file's signature is
      // public in that calldata, so anyone can still send the same request, and a recovery could then wait with no record
      // and no lock. Reported (`reverted`, or `stale` past RECOVERY_UNSETTLED_MS) for a person to look at; released only
      // once the nonce moves (landed, then cancelled). A read that fails throws: the tick retries.
      if (rec.reported === 'reverted') return { kind: 'reverted', ...others, block: at }
      if (rec.txHash && (await receiptOf(this.deps.client, rec.txHash as Hex))?.status === 'reverted') return { kind: 'reverted', ...others, block: at }
      return { kind: this.now() - Date.parse(rec.requestedAt) > RECOVERY_UNSETTLED_MS ? 'stale' : 'unsettled', ...others, block: at }
    }
    if (plan.kind === 'foreign') return plan
    if (plan.kind === 'wait') return { kind: 'wait', executeAfter: plan.executeAfter, block: Number(block.number) }
    // RC-37: one that is first seen there once its wait is over is said to wait, and until when, before it is finalized or held.
    if (rec.to && rec.state === 'sending') return { kind: 'wait', executeAfter: r.request!.executeAfter, block: Number(block.number) }
    if (!(typeof send === 'function' ? await send() : send)) return { kind: 'due', block: Number(block.number) }
    // Another key's nonce would leave two that can both be mined. Anyone can finalize, so a person can end this one.
    if (again && !isAddressEqual(this.signerOf(again), this.deps.relayer())) return { kind: 'unread', why: `our finalize ${again.txs.at(-1)} was signed by the relayer ${this.signerOf(again)} and has no outcome yet: this one, ${this.deps.relayer()}, sends none beside it` }
    const signers = passkeysOf(rec, this.deps.registry)
    if (!rec.to && !isAddressEqual(signers[0]!.address, getAddress(rec.owner))) throw new Error('guardian-recovery: the record names another owner than its passkey')
    const call = finalizeWithSignersCall(safe, module, signers, this.deps.registry)
    await this.simulate(call, 'RECOVERY_FINALIZE_SIMULATION_FAILED')
    const sent = await this.deps.send(
      call,
      (hash, nonce) => {
        if (again && again.nonce !== nonce) throw new Error(`guardian-recovery: a second finalize was signed with nonce ${nonce} and not ${again.nonce}: not sent`)
        // Signed again with the fees of before it is the same transaction.
        keep({ txs: [...new Set([...(again?.txs ?? []), hash])], from: again ? this.signerOf(again) : this.deps.relayer(), nonce, at: again?.at ?? new Date(this.now()).toISOString() }, true)
      },
      again && { nonce: again.nonce, beside: again.txs as Hex[] },
    )
    return this.take(rec, await this.mined(rec, sent.hash, sent.receipt))
  }

  /** `minedAt` of a receipt of this operator's own node, once that node has the block the receipt names at its number. */
  private async mined(rec: RecoveryRecord, hash: Hex, receipt: TransactionReceipt): Promise<RecoveryStep> {
    const why = await headerProblem(this.deps.client, receipt).catch(firstLine)
    return why === null ? this.minedAt(rec, hash, receipt) : { kind: 'unread', why: `our finalize ${hash} is mined and its block is not read yet: ${why}` }
  }

  /**
   * What our finalize did, from its own receipt: the module says there that it left the Safe with the new passkey alone, by the
   * request of this record, and in which block. That needs no state of the block, which a node keeps for seconds, and is not
   * undone by what the new passkey does next. One that reverted, or that says anything else (someone else's finalize ran
   * before it, or it finalized another request), is mined all the same: it is followed until its block is final, as the rest.
   */
  private minedAt(rec: RecoveryRecord, hash: Hex, receipt: TransactionReceipt): Extract<RecoveryStep, { kind: 'seen' }> {
    // The relayer's client follows a transaction that replaced it, and a node can be wrong.
    if (receipt.transactionHash.toLowerCase() !== hash.toLowerCase()) throw new Error(`guardian-recovery: the receipt given for ${hash} is of ${receipt.transactionHash}`)
    const to = newOwnersOf(rec)
    const block = { number: receipt.blockNumber, hash: receipt.blockHash }
    const seen = (kind: 'done' | 'failed', owners: Address[]): SeenAt => ({ ...this.seenAt(kind, block, owners), tx: hash })
    if (receipt.status !== 'success') return { kind: 'seen', seen: seen('failed', []), txHash: hash, why: 'it reverted' }
    const done = finalizedToPasskey(receipt.logs, getAddress(rec.safe) as Address, to, BigInt(rec.recoveryNonce), getAddress(rec.module ?? RECOVERY_MODULE) as Address)
    return done ? { kind: 'seen', seen: seen('done', typeof to === 'string' ? [to] : to.owners), txHash: hash } : { kind: 'seen', seen: seen('failed', []), txHash: hash, why: 'its receipt does not say that this recovery left the new passkey as the owner' }
  }

  /** Whose the nonce of these finalizes is. */
  private signerOf(f: Finalize): Address {
    return f.from ? (getAddress(f.from) as Address) : this.deps.relayer()
  }

  /** How this recovery ended, by what a Safe held in one block. `before`: it had not landed there; `waits`: a request is there, its own or the one that used its nonce, also with its owners there already. */
  private endedAs(rec: RecoveryRecord, r: { owners: readonly string[]; threshold: bigint; nonce: bigint; request: Extract<GuardianRead, { kind: 'safe' }>['request'] }): 'before' | 'waits' | 'done' | 'changed' | 'cancelled' | 'taken' {
    const has = (o: string) => r.owners.some((x) => isAddressEqual(getAddress(x), getAddress(o)))
    if (r.nonce <= BigInt(rec.recoveryNonce)) return 'before'
    if (r.request && r.nonce === BigInt(rec.recoveryNonce) + 1n) return 'waits'
    // Of a Safe that gets several, how many of them sign is part of it: they can be the owners that it had.
    if (hasOwners({ owners: r.owners as Address[], threshold: rec.to ? r.threshold : 1n }, newOwnersOf(rec))) return 'done'
    // One that was an owner before too says nothing of the end.
    const before = ownersBefore(rec)
    const came = (rec.to?.owners ?? [rec.owner]).filter((o) => !rec.to || !before.some((b) => isAddressEqual(getAddress(b), o as Address)))
    return came.some(has) ? 'changed' : before.some(has) ? 'cancelled' : 'taken'
  }

  /**
   * How it ended by the module's own event, in the block of that event. The owners alone do not say it: they are those of now, not of the end. A cancel; and
   * where the new passkey is an owner, a finalize as well, whoever sent it, that left it alone there by this very request: whoever it added since, the recovery
   * was done. Of several for one nonce, the one that a finalize was of is the one that landed. No event is no end: a request leaves the module with one, so some node left it out, or the Safe spent the nonce itself (`invalidateNonce`).
   */
  private async endedAt(rec: RecoveryRecord, block: Head, owners: Address[], among: boolean): Promise<RecoveryStep> {
    const of = { safe: getAddress(rec.safe) as Address, module: getAddress(rec.module ?? RECOVERY_MODULE) as Address, nonce: BigInt(rec.recoveryNonce) }
    const to = newOwnersOf(rec)
    const seen = ({ how, in: at }: RecoveryEnd): SeenAt => ({ ...this.seenAt(how === 'finalized' ? 'done' : 'cancelled', { number: BigInt(at.block), hash: at.hash as Hex }, how === 'finalized' ? (typeof to === 'string' ? [to] : to.owners) : owners), tx: at.tx })
    const leaves = (l: ModuleEvent, to: NewOwners) => l.eventName === 'RecoveryFinalized' && finalizedToPasskey([l], of.safe, to, of.nonce, of.module)
    const others = rec.instead ?? []
    const counts = (l: ModuleEvent) => l.eventName === 'RecoveryCanceled' || (among && [to, ...others.map((x) => x.to)].some((x) => leaves(l, x)))
    /** The one that it was a finalize of, when that is another one. */
    let landed: SignedOnce | undefined
    const end = (events: readonly ModuleEvent[]): RecoveryEnd | null => {
      const found = endOfNonce(events.filter(counts), of)
      const its = events.filter((l) => found?.how === 'finalized' && l.transactionHash === found.in.tx)
      landed = its.some((l) => leaves(l, to)) ? undefined : others.find((x) => its.some((l) => leaves(l, x.to)))
      return found
    }
    // A record of a version that kept no such block had not ended when it was asked for.
    const from = async () => (rec.openIn !== undefined ? this.events.margin(rec.openIn) : this.events.before(Date.parse(rec.requestedAt), { block: Number(block.number), time: Number(block.timestamp) }))
    const said = await this.endByEvents(this.events, { ...of, of: `${of.nonce} ${rec.openIn}`, from, to: Number(block.number), denied: rec.denied?.ends }, end)
    if ('why' in said) {
      if (said.no) return { kind: 'denied', seen: seen(said.no), why: said.why }
      if (said.early) return { kind: 'unread', why: said.why }
      const other = endOfNonce(said.events, of)
      return { kind: 'unsaid', owners, why: other ? `its event in block ${other.in.block} says that it was ${other.how}${among ? ' for other owners' : ''}` : said.why }
    }
    if (said.found.how === 'finalized') {
      if (landed) return { kind: 'instead', of: landed, landed: { until: null, block: Number(block.number) } }
      const gone = await this.notOwner(rec, said.found.in.block)
      return gone === null ? { kind: 'seen', seen: seen(said.found) } : { kind: 'unread', why: `it was finalized in block ${said.found.in.block}, and ${gone}` }
    }
    // Others held it at a later block than any cancel of this one, and that is final: who holds it now is for two providers to say.
    if ((rec.taken || rec.state === 'taken') && this.deps.witnesses() !== 'none') {
      // That the new passkey is an owner too says nothing against the event of a cancel, once the events decide.
      const back = await this.saidLater(rec, rec.denied ? ['cancelled', 'changed'] : ['cancelled'], owners)
      if ('why' in back) return { kind: 'unread', why: `others held it at block ${rec.finalBlock}, and that an owner from before is back is not known: ${back.why}` }
    }
    return { kind: 'seen', seen: seen(said.found) }
  }

  /**
   * How a request ended by its events, as `find`, past those that two independent providers did not have (`denied`). From the first of these on none
   * is taken before two of them have it in a block that is final for them: the one just found, or one of those, in turns. `no`: they do not have the one
   * just found. `early`: it is not final for them yet, and has been so for less than RECOVERY_FINAL_LATE_MS: after that it is not known, as the rest.
   */
  async endByEvents(search: RecoveryEvents, where: Parameters<RecoveryEvents['find']>[0], pick: Parameters<RecoveryEvents['find']>[1]): Promise<{ found: RecoveryEnd } | { why: string; events: readonly ModuleEvent[]; no?: RecoveryEnd; early?: true; whole?: true }> {
    const said = await search.find(where, pick)
    if (!where.denied) return said
    const key = `${where.safe} ${where.module} ${where.of}`
    const since = search.early.get(key)?.since ?? this.now()
    search.early.delete(key)
    const no = 'found' in said ? said.found : undefined
    const tx = 'found' in said ? said.found.in.tx : said.again
    const rest = 'found' in said ? { why: `two independent providers do not have the event of its end in block ${said.found.in.block}`, events: [] } : said
    try {
      const found = tx && pick((await this.toldEvents(tx as Hex, BigInt(no?.in.block ?? 0))) ?? [])
      return found ? { found } : { ...rest, ...(no ? { no } : {}) }
    } catch (e) {
      if (e instanceof NotFinal) {
        search.early.set(key, { since, asked: search.pass })
        return { ...rest, why: `the event of its end in ${no ? `block ${no.in.block}` : tx} is not final yet for two independent providers: ${firstLine(e)}`, ...(this.now() - since < RECOVERY_FINAL_LATE_MS ? { early: true } : {}) }
      }
      return { ...rest, why: `${no ? `whether two independent providers have the event of its end in block ${no.in.block} is not known` : rest.why}: ${firstLine(e)}` }
    }
  }

  /** The modules' events in a transaction, by the receipt that two independent providers give of it; null: they have none. Throws while that is not known. */
  async toldEvents(tx: Hex, final?: bigint): Promise<ModuleEvent[] | null> {
    const { receipt, why, early } = await this.toldBy([tx], final)
    if (why !== null) throw new (early ? NotFinal : Error)(why)
    return receipt ? (parseEventLogs({ abi: RECOVERY_EVENTS, logs: receipt.logs }) as unknown as ModuleEvent[]) : null
  }

  /**
   * RC-31: how a recovery ended, or that a finalize of ours failed, is not for one provider to say, this operator's own
   * included: each end releases the record and its lock. Two independent ones that have the kept block as final gave the same
   * receipt, and it says that; or, where no receipt said it, the owners, the module's nonce and the request, as each of
   * them reads them in that very block: then null. A string when two of them, and more than those that agree, say that it is not so:
   * what this operator's own node showed there is false, whoever gave it, and it is not to be asked about for ever. Throws when they
   * do not settle it, and with nobody to ask. `none` is a fork, whose one node is the chain.
   */
  private async denied(rec: RecoveryRecord, seen: SeenAt): Promise<string | null> {
    if (this.deps.witnesses() === 'none') return null
    // Kept by a version that did not say which: one of those on the record, or none of ours.
    const txs = (seen.tx ? [seen.tx] : seen.kind === 'failed' ? (rec.finalize?.txs ?? []) : []) as Hex[]
    if (!txs.length) {
      const { yes, no, disputed, all } = await this.endSaid(rec, [seen.kind], { number: BigInt(seen.block), hash: seen.hash as Hex })
      if (yes.length >= WITNESSES_NEEDED && yes.length > no.length) return null
      if (no.length >= WITNESSES_NEEDED && no.length > yes.length) return all
      throw Object.assign(new Error(`that it is ${seen.kind} there is not confirmed by ${WITNESSES_NEEDED} independent providers (${all})`), disputed ? { disputed: all } : {})
    }
    const { receipt, why } = await this.toldBy(txs, BigInt(seen.block))
    if (why !== null) throw new Error(why)
    if (!receipt) return `${WITNESSES_NEEDED} independent providers have no receipt of ${txs.at(-1)}`
    if (seen.kind === 'cancelled') {
      const of = { module: getAddress(rec.module ?? RECOVERY_MODULE) as Address, safe: getAddress(rec.safe) as Address, nonce: BigInt(rec.recoveryNonce) }
      const end = endOfNonce(parseEventLogs({ abi: RECOVERY_EVENTS, logs: receipt.logs }) as unknown as ModuleEvent[], of)
      return end?.how === 'cancelled' && end.in.hash.toLowerCase() === seen.hash.toLowerCase() ? null : `the receipt of ${seen.tx} says ${end ? `${end.how} in block ${end.in.block}` : 'nothing of it'} at ${WITNESSES_NEEDED} independent providers`
    }
    const { seen: said } = this.minedAt(rec, receipt.transactionHash, receipt)
    return said.kind === seen.kind && said.hash.toLowerCase() === seen.hash.toLowerCase() ? null : `the receipt of our finalize ${receipt.transactionHash} is another one at ${WITNESSES_NEEDED} independent providers: ${said.kind} in block ${said.block}`
  }

  /**
   * What this operator's node shows, as it can be taken: as it is while no end of this attempt was denied, and from then on only what two independent providers
   * say as well. The receipt, in a block that is final for them; or that the Safe is so at a later final block, for the head is another block each time.
   */
  private async take(rec: RecoveryRecord, step: RecoveryStep): Promise<RecoveryStep> {
    if (step.kind !== 'seen' || !rec.denied) return step
    const { kind, block, tx, owners } = step.seen
    const later = tx ? null : await this.saidLater(rec, [kind], owners as Address[])
    if (later && 'seen' in later) return { ...step, seen: later.seen }
    const why = later ? later.why : await this.denied(rec, step.seen).catch(firstLine)
    return why === null ? step : { kind: 'unread', why: `that it is ${kind} in block ${block} is not taken from this node alone, for an end of it was denied before: ${why}` }
  }

  /**
   * Why it is not known that the new passkey is an owner still, by two independent providers in a block that is final for them and not before `block`, or later
   * than what is final already if that is after it. One that says no may have seen it taken off, which a block before that one does not show: a yes from there is
   * no answer. Null: it is, or no end of this attempt was denied. The end is taken by what one block showed, or its event, and it is linked to the account for
   * what it opens now: so it is asked in each pass that takes the next step, and not once. Not asked of a Safe that is recovered alone: its end links nothing,
   * for its owners are the ones that the home has.
   */
  async notOwner(rec: RecoveryRecord, block: number): Promise<string | null> {
    if (!rec.denied || rec.to) return null
    if (this.deps.witnesses() === 'none') return 'whether the new passkey is an owner still is not known: nobody else is asked'
    const after = Math.max(rec.denied.block, (rec.finalBlock ?? 0) > block ? rec.finalBlock! : block - 1)
    const { yes, no, all } = await this.endSaid(rec, ['done', 'changed'], undefined, after, true)
    if (yes.length >= WITNESSES_NEEDED && yes.length > no.length) return null
    // Who says what, and from which block, first: an alert is cut, and it is who is ahead that has to be looked at.
    return `whether the new passkey is an owner still is not known (${all}), at a final block after ${after}`
  }

  /**
   * That it ended as one of `kinds` by two independent providers, and more than say otherwise, each in a block that is final for it and later than what is known:
   * in the older of theirs, which the others have too.
   */
  private async saidLater(rec: RecoveryRecord, kinds: SeenAt['kind'][], owners: Address[]): Promise<{ seen: SeenAt } | { why: string }> {
    const after = Math.max(rec.finalBlock ?? 0, rec.denied?.block ?? 0)
    const { yes, no, all } = await this.endSaid(rec, kinds, undefined, after)
    if (yes.length < WITNESSES_NEEDED || yes.length <= no.length) return { why: `that it is ${kinds.join(' or ')} at a final block after ${after} is not confirmed by ${WITNESSES_NEEDED} independent providers (${all})` }
    return { seen: this.seenAt(kinds[0]!, yes.map((y) => y.block).reduce((a, b) => (b.number < a.number ? b : a)), owners) }
  }

  /** Who says that this recovery ended as one of `kinds`, each by its own reads: in `at`, or in the block each has as final, later than `after`. `disputed`: one answer is another end. `undone`: it can be undone, so one that says it at a block before the latest that says otherwise says nothing. */
  private async endSaid(rec: RecoveryRecord, kinds: SeenAt['kind'][], at?: { number: bigint; hash: Hex }, after = 0, undone = false): Promise<{ yes: { block: { number: bigint; hash: Hex } }[]; no: unknown[]; disputed: boolean; all: string }> {
    const safe = getAddress(rec.safe) as Address
    const module = getAddress(rec.module ?? RECOVERY_MODULE) as Address
    const said = await this.ask(this.deps.witnesses(), async (client) => {
      const { number, hash } = await client.getBlock({ blockTag: 'finalized' })
      if (number === null || !hash || (at ? number < at.number : number <= BigInt(after))) throw new Error(`its finalized block is ${number}`)
      const block = at ?? { number, hash }
      const there = { blockHash: block.hash, requireCanonical: true } as const
      const owners = await client.readContract({ address: safe, abi: safeAbi, functionName: 'getOwners', ...there })
      const of = { address: module, abi: socialRecoveryModuleAbi, args: [safe], ...there } as const
      const nonce = await client.readContract({ ...of, functionName: 'nonce' })
      const request = await client.readContract({ ...of, functionName: 'getRecoveryRequest' })
      const threshold = rec.to ? await client.readContract({ address: safe, abi: safeAbi, functionName: 'getThreshold', ...there }) : 1n
      return { block, how: this.endedAs(rec, { owners, threshold, nonce, request: request.executeAfter > 0n ? { approvals: request.guardiansApprovalCount, ...request, newOwners: [...request.newOwners] } : null }) }
    })
    const answers = said.flatMap((s) => (s.answer ? [{ operator: s.operator, ...s.answer }] : []))
    const is = (a: { how: string }) => (kinds as string[]).includes(a.how)
    const otherwise = answers.filter((a) => !is(a))
    const { yes, no } = opinions(undone ? answers.filter((a) => !is(a) || otherwise.every((o) => o.block.number <= a.block.number)) : answers, is)
    return { yes, no, disputed: otherwise.length > 0, all: said.map((s) => `${s.operator}: ${s.answer ? `${s.answer.how}@${s.answer.block.number}` : s.why}`).join(', ') }
  }

  /**
   * RC-28: whether the nonce a file signed for is spent for good, by two independent providers and more than say otherwise, each in the
   * block it has as final. With nobody else to ask (a fork) it is not known. Throws with too few to ask.
   */
  async spent(s: SignedRecovery): Promise<boolean> {
    const witnesses = this.deps.witnesses()
    if (witnesses === 'none') return false
    const past = async (client: PublicClient) => {
      const { hash } = await client.getBlock({ blockTag: 'finalized' })
      if (!hash) throw new Error('its finalized block has no hash')
      return (await client.readContract({ address: getAddress(s.module), abi: socialRecoveryModuleAbi, functionName: 'nonce', args: [getAddress(s.safe)], blockHash: hash, requireCanonical: true })) > BigInt(s.recoveryNonce)
    }
    const { yes, no } = opinions((await this.ask(witnesses, past)).filter((s) => s.answer !== null), (s) => !!s.answer)
    return yes.length >= WITNESSES_NEEDED && yes.length > no.length
  }

  /** This recovery done, whoever finished it, by two independent providers, each in a block that is final for it. Null: they do not say so. */
  private async doneSomewhere(rec: RecoveryRecord): Promise<RecoveryStep | null> {
    if (this.deps.witnesses() === 'none') return null
    const said = await this.saidLater(rec, ['done'], rec.to?.owners ?? [getAddress(rec.owner) as Address]).catch(() => null)
    return said && 'seen' in said ? { kind: 'seen', seen: said.seen } : null
  }

  /** The latest block, whole: a state is asked of it by its hash. */
  private async head(): Promise<Head> {
    const { number, hash, timestamp } = await this.deps.client.getBlock()
    if (number === null || hash === null) throw new Error('the latest block has no number or hash')
    return { number, hash, timestamp }
  }

  /**
   * The finalizes on the record: what the one that was mined did, or why that is not known yet. `over`: none of them counts any
   * more, because their nonce is spent and that is final, by two independent providers, and what took it is another transaction,
   * or one of them from before what is final already. `nowhere`: nobody knows them, for long enough, and in that block their nonce is unspent; one can
   * still turn up, so the next has their nonce. A node that is behind knows neither the receipt nor the transaction of one just
   * mined, so one node's word is never enough, and two witnesses with one receipt are as good as this operator's own nodes. A receipt that
   * they denied is this operator's node alone with it: then the others say what became of them, and of their nonce.
   */
  private async ourFinalize(rec: RecoveryRecord, f: Finalize, keep: (f: Finalize) => void): Promise<RecoveryStep | 'over' | { nowhere: Head }> {
    const txs = f.txs as Hex[]
    const wait = (why: string): RecoveryStep => ({ kind: 'unread', why: `our finalize ${txs.at(-1)} is not settled yet: ${why}` })
    const { missed, spent, ...rest } = f
    // What one did before the block that is final already is under it. It is not dropped for that: whoever says so can be wrong.
    const tells = (r: TransactionReceipt) => r.blockNumber >= BigInt(rec.finalBlock ?? 0)
    /** Whether this operator's node is alone with the receipt that it has of one of them (`take`). */
    let alone = false
    for (const hash of txs) {
      const receipt = await ownReceipt(this.deps.client, hash)
      if (!receipt || !tells(receipt)) continue
      const mined = await this.mined(rec, hash, receipt)
      const step = await this.take(rec, mined)
      if (mined.kind !== 'seen' || step.kind === 'seen') return step
      alone = true
    }
    const base = alone && missed ? { ...rest, missed } : rest
    let unspent = false
    if (spent) {
      const { kind } = await this.keptBlock(spent)
      if (kind === 'dropped') keep(base)
      if (kind !== 'final') return wait(`the relayer's nonce ${f.nonce} was spent in block ${spent.block}, ${kind === 'held' ? 'not final yet' : 'which a reorg took'}`)
      const { receipt, why, spent: said } = await this.toldBy(txs, BigInt(spent.block), { f, hash: spent.hash as Hex })
      if (receipt && tells(receipt)) return this.minedAt(rec, receipt.transactionHash, receipt)
      if (why) return wait(why)
      // Theirs is one from before what is final already, and that spent it too.
      if (said === 'yes' || receipt) return 'over'
      // Whoever said that it was spent is alone: asked again from the start, and nothing is forgotten.
      if (said === 'no') keep(base)
      unspent = said === 'no' && alone
      if (!unspent) return wait(`that the relayer's nonce ${f.nonce} is spent in block ${spent.block} is ${said === 'no' ? 'denied' : 'not confirmed'} by ${WITNESSES_NEEDED} independent providers`)
    }
    const head = await this.head()
    if (!unspent && (await this.deps.client.getTransactionCount({ address: this.signerOf(f), blockHash: head.hash, requireCanonical: true })) > f.nonce) {
      keep({ ...base, spent: { block: Number(head.number), hash: head.hash } })
      return wait(`the relayer's nonce ${f.nonce} is spent in block ${head.number}`)
    }
    let waits = false
    if (!alone) for (const hash of txs) waits ||= await knows(this.deps.client, hash)
    // A node that lost track of the chain says that for ever, so after a while the witnesses are asked as well.
    const asked = waits && this.now() - Date.parse(f.at) < FINALIZE_GONE_MS ? { why: null } : await this.toldBy(txs)
    if ('receipt' in asked && asked.receipt && tells(asked.receipt)) return this.minedAt(rec, asked.receipt.transactionHash, asked.receipt)
    if (waits || asked.why) {
      if (missed) keep(rest)
      return wait(waits ? 'it is waiting' : asked.why!)
    }
    const now = { since: missed?.since ?? new Date(this.now()).toISOString(), times: (missed?.times ?? 0) + 1 }
    keep({ ...rest, missed: now })
    if (now.times >= FINALIZE_MISSES * txs.length && this.now() - Date.parse(now.since) >= FINALIZE_GONE_MS * txs.length) return { nowhere: head }
    return wait(`nobody knows it, ${now.times} time(s) since ${now.since}`)
  }

  /**
   * What the witnesses say of these transactions. `receipt`: two independent ones gave the same, and nobody gave another. No
   * `why` and no receipt: two know none of them, and no other knows one. `why`: anything else. `final`: asked for receipts
   * alone, of those that have that block as final: two with none, and more of them than of those with one, are that answer too.
   * `of`: and whether the nonce of these finalizes is spent in it, by those alone that say all of it: it is final and has that hash,
   * none of them has a receipt, and what is counted there. One receipt of ours is then enough to wait: the nonce may be ours.
   * Without it, a receipt with `final` counts once its own block is final too, which can be a later one. `early`: that, or `final`, is not so yet for two of them.
   */
  async toldBy(txs: readonly Hex[], final?: bigint, of?: { f: Finalize; hash: Hex }): Promise<{ receipt?: TransactionReceipt; why: string | null; early?: boolean; spent?: 'yes' | 'no' | 'unknown' }> {
    const witnesses = this.deps.witnesses()
    const said = await this.ask(witnesses, async (client) => {
      const until = final === undefined ? null : (await client.getBlock({ blockTag: 'finalized' })).number
      if (final !== undefined && (until === null || until < final)) throw new NotFinal(`its finalized block is ${until}`)
      let known = false
      for (const hash of txs) {
        const receipt = await ownReceipt(client, hash)
        if (receipt) {
          const why = await headerProblem(client, receipt)
          if (why) throw new Error(why)
          if (until !== null && !of && until < receipt.blockNumber) throw new NotFinal(`its receipt is of block ${receipt.blockNumber}, and its finalized block is ${until}`)
          return { receipt, known: true, count: null }
        }
        known ||= final === undefined && (await knows(client, hash))
      }
      if (!of) return { receipt: null, known, count: null }
      const { hash } = await client.getBlock({ blockNumber: final! })
      if (hash?.toLowerCase() !== of.hash.toLowerCase()) throw new Error(`its block ${final} is ${hash}`)
      return { receipt: null, known, count: await client.getTransactionCount({ address: this.signerOf(of.f), blockHash: of.hash, requireCanonical: true }) }
    })
    // A lab or a fork: the one node said so already.
    if (witnesses === 'none') return { why: null, spent: 'yes' }
    const operators = (of: typeof said) => [...new Set(of.map((s) => s.operator))]
    const receipts = said.flatMap((s) => (s.answer?.receipt ? [{ ...s, receipt: s.answer.receipt }] : []))
    const without = said.filter((s) => s.answer && !receipts.some((r) => r.operator === s.operator))
    const early = said.some((s) => s.early) && operators([...said.filter((s) => s.early), ...receipts]).length >= WITNESSES_NEEDED
    if (receipts.length) {
      const one = new Set(receipts.map((s) => receiptKey(s.receipt))).size === 1
      if (one && operators(receipts).length >= WITNESSES_NEEDED) return { receipt: receipts[0]!.receipt, why: null }
      if (final === undefined || of || operators(without).length < WITNESSES_NEEDED || operators(without).length <= operators(receipts).length) return { why: `${one ? 'its receipt is known to' : 'different receipts of it are given by'} ${operators(receipts).join(', ')}`, early }
    }
    const known = operators(without.filter((s) => s.answer!.known))
    if (known.length) return { why: `known to ${known.join(', ')}` }
    if (operators(without).length < WITNESSES_NEEDED) return { why: `not confirmed by ${WITNESSES_NEEDED} independent providers (${said.map((s) => `${s.operator}: ${s.answer ? 'not there' : s.why}`).join(', ')})`, early }
    if (!of) return { why: null }
    const { yes, no } = opinions(without, (s) => s.answer!.count! > of.f.nonce)
    return { why: null, spent: yes.length >= WITNESSES_NEEDED && yes.length > no.length ? 'yes' : no.length >= WITNESSES_NEEDED && no.length > yes.length ? 'no' : 'unknown' }
  }

  /**
   * One read of the transaction's status: a receipt is `landed` (success) or `reverted`; no receipt but the node knows the
   * transaction is `pending`; neither is `absent`. A failed read throws (unknown): callers fail closed on it.
   */
  async txStatus(hash: Hex): Promise<TxStatus> {
    const receipt = await receiptOf(this.deps.client, hash)
    if (receipt) return receipt.status === 'success' ? 'landed' : 'reverted'
    return (await knows(this.deps.client, hash)) ? 'pending' : 'absent'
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

