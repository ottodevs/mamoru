// otto/mamoru#613 (spec 018 RC-22, RC-23): a recovery of every Safe of an account, started on all of them or on none.
//
// The operator of the home (Base) keeps the attempt. It builds the list of Safes from its own records and from what the operator of
// Monad says of its own, takes the file's text only when it is that list's, and checks every request on its chain. Then each operator
// stores its signed requests (`staged`) and the home's writes down one decision, send or drop, that never changes. The others are told
// until each says that it has it, and ask for it when no message comes. The home's own request leaves last.
//
// A request that did not reach its chain is sent again from what was kept, with the same checks and longer pauses each time. What the
// file signed is never in a log or in an answer.
//
// Once the wait of all of them is over, each operator finalizes its own: the home first, when the chains of all the others say that their
// request is there and its time over, and then the rest, when the home's says that it is recovered (RC-30). The account is bound once every
// Safe shows the new passkey, and split when some stay behind (RC-31).
import { getAddress, isAddressEqual, toHex, type Hex } from 'viem'
import type { AccountContext, Address } from '@mamoru/domain'
import { registryFor, type Registry } from '@mamoru/registry'
import { metricsSignature } from '@mamoru/operator-auth'
import { RECOVERY_MODULE, recoveryModulePin } from '@mamoru/account/guardian'
import { SAFE_NETWORKS, type SafeChainId } from '@mamoru/account/guardian/every-safe'
import { addressOrNull, parsePasskeyKey, recoveryPasskeyOwner, RECOVERY_PROOF_MAX_AGE_MS } from '@mamoru/account/guardian/recovery'
import { aloneRecoveryOf, askedAloneOf, MOST_OWNERS, sameOwnerSet, verifyAloneRecovery, type AloneRecovery, type AskedAlone, type OwnerSet } from '@mamoru/account/guardian/recovery-alone'
import { signedBy, verifyEveryRecovery, type EveryRecoveryText, type RecoveryLeftOut, type RecoveryTarget, type RecoveryTargets } from '@mamoru/account/guardian/recovery-every'
import type { PasskeyOwner } from '@mamoru/account/passkey-owner'
import { BackupOwnerRefusal } from './backup-owner.ts'
import { closedForGood, hasLeft, insteadOf, isHomeState, replaced, type GuardianRecoveryRelay, type HomeState, type RecoveryRecord, type SafeForRecovery } from './guardian-recovery.ts'
import { contractsAt, homeOwners, isWhole, safeStands, type AskedSafe, type HomeOwners, type NetReader, type SafeStands } from './recovery-ready.ts'
import { attemptStands, doneBy, endedStands, goneBy, isConfirming, OVER, recoveryStands, type PeerStands, type RecoveryStands } from './recovery-progress.ts'
import { keepFor, withSigned } from './recovery-signed.ts'
import { logErr, shortAddress } from './metrics.ts'
import type { AccountState, RecoverySlot } from './state.ts'

/** What the home's operator says of an attempt when it is asked: what the others are told, or `staging`: nothing yet. `unknown`: it has no such attempt, so nothing of it is sent. */
export type AttemptDecision = AttemptWord | 'staging' | 'unknown'

/** What the others are told: the decision, and later that the attempt is over (RC-27), or that the account is bound or split (RC-32). */
export type AttemptWord = 'send' | 'drop' | 'end' | 'free'
const WORDS: readonly AttemptWord[] = ['send', 'drop', 'end', 'free']

/**
 * `module`, `recoveryNonce`: what the file signed for it. `at`: how it ended there, by a final block that this operator read of that network, with two
 * others: it is so for good, whatever the owners change after it. `recovered` is that its nonce is spent and that Safe has the owners that were asked for:
 * of one alone for its nonce nobody asks whether its finalize gave them, or an owner who cancelled it and put them there by hand. `byHand`: the account ended with the owners that somebody gave it there, and its
 * request had not landed: it goes no further from here, and is followed for as long as it can.
 */
export type AttemptTarget = { chainId: SafeChainId; safe: string; waitSeconds: number; module: string; recoveryNonce: string; at?: 'recovered' | 'gone'; byHand?: true }
/** A target that another operator sends for. */
export type AttemptPeer = AttemptTarget & {
  /** It answered that it has the last word there is for it. */
  told?: true
  /**
   * What it said last of its request, for the person who looks. One that it says is over ends the attempt; once the home is recovered it counts as left
   * behind, so the account is split and not kept waiting (`isOver`). Nothing is sent or finalized because of it.
   */
  stands?: PeerStands
  /**
   * RC-27: when an owner's stop was handed to its operator and no answer said what became of it. Whether an owner approved it is not known here, so it
   * ends nothing: it holds the attempt (`held`), until that operator or its chain says. The last one of them.
   */
  stopping?: string
  /** The first of those that came one after the other, from which the hold has its end (HELD_MOST_MS). It stays once the hold is let go. */
  stoppingSince?: string
  /** When a hold was let go because it had lasted as long as one can: from then on nothing holds it for as long. */
  letGo?: string
}

export type RecoveryAttempt = {
  /** The nonce of the Worker's challenge (`RecoveryRecord.challenge`). */
  id: string
  guardian: string
  owner: string
  startedAt: string
  leftOut: { chainId: number; safe: string }[]
  /** The targets this operator sends for, the home first. */
  own: AttemptTarget[]
  peers: AttemptPeer[]
  /** On disk before anyone is told, and never changed. None after a restart: it stopped half way, so it is dropped. */
  decision?: 'send' | 'drop'
  /** RC-27: why Mamoru sends nothing more for it. */
  ended?: string
  /** The attempts before it, while the text of one could still be sent again: an id has one decision, so it is never used twice. */
  before?: { id: string; startedAt: string }[]
  /**
   * RC-37: the Safes that the file recovers alone since. More than one of a Safe of another operator, the last one last, while each of them can still
   * be the one that lands there, or the one that operator has: its answer can be lost.
   */
  alone?: AloneSafe[]
}

/** `id`: of the challenge that request came with. `to`: the owners it was signed for. `stands`: what the operator that holds it said last; null, that it has nothing of it. */
export type AloneSafe = AttemptTarget & { id: string; guardian: string; startedAt: string; to: OwnerSet; stands?: PeerStands | null }

/** Requests that the file signed for one nonce of a Safe: one more is only signed for after the owners of the home changed. */
export const SIGNED_MOST = 10

/** How long a stored request waits for the decision before its operator asks for it. */
export const STAGED_ASK_MS = 60_000
/** The pause before a kept request is tried again: twice as long each time, up to an hour. */
export const KEPT_RETRY_MS = 60_000
export const KEPT_RETRY_MOST_MS = 60 * 60_000
/** A request that no decision came for in this long is reported, once. */
export const STAGED_LATE_MS = 30 * 60_000
/** A kept request that did not leave after this many tries, about half an hour, is reported, once. */
export const KEPT_TRIES_TOLD = 5
/** Each is paid for: a request whose transaction was mined and reverted this often is not sent again by itself. */
export const KEPT_REVERTS_MOST = 3
/** The last attempts whose ids are kept: longer than the file's text is good for. */
export const ID_KEPT_MS = 2 * RECOVERY_PROOF_MAX_AGE_MS

/** The chains are read again this long after they said that the time of a request is not over, or sooner when it is. */
export const READY_AGAIN_MS = 60 * 60_000
/** That the home changed since the file signed for one Safe alone is told again after this long. */
export const LOST_AGAIN_MS = 24 * 60 * 60_000
/** The most that is waited before the home of one is asked again, when it was not read. */
export const HOME_AGAIN_MOST_MS = 15 * 60_000

/** The same, after they said that a request is not there yet, or that the home is not recovered. */
export const NOT_THERE_AGAIN_MS = 5 * 60_000
/** How long a stop that was handed to another operator can still be on its way to the chain there: two sends, of 3 minutes each, and others before them. */
export const STOP_LATE_MS = 15 * 60_000
/**
 * The longest that stops with no answer hold an attempt, counted from the first of them: whoever has a session and no passkey can ask for one again
 * and again while that operator is down. Nothing is lost by going on: the home is finalized only once the chain there was read, in a final block. For
 * as long after it was let go no other holds it, so that what may leave leaves.
 */
export const HELD_MOST_MS = 2 * 60 * 60_000
/** Ops is told once more when it is held for this long. */
export const HELD_TOLD_MS = 60 * 60_000

/** An owner's stop, and on which module it ran: a Safe with two of them has a request on each, and a cancel is of one. `module` absent: it is not known, and it is of any. */
export type StoppedOn = { chainId: number; safe: string; module?: string }
const ofModule = (r: { module?: string }, on: StoppedOn): boolean => !on.module || same(r.module ?? RECOVERY_MODULE, on.module)

/** One target's request as the file signed it. */
type SignedRequest = Pick<RecoveryTarget, 'chainId' | 'safe' | 'module' | 'recoveryNonce'> & { signature: Hex }
type Ask = Omit<EveryRecoveryText, 'targets' | 'leftOut' | 'account'> & { owner: PasskeyOwner; proof: { message: unknown; signature: unknown } }

/** What the home's operator hands the operator of a target: the file's text with everything it is made of, and that Safe's request. */
export type StageBody = {
  account: Address
  guardian: Address
  newPasskey: { x: string; y: string }
  proof: { message: unknown; signature: unknown }
  nonce: string
  issuedAt: string
  domain: string
  targets: Pick<RecoveryTarget, 'chainId' | 'safe' | 'waitSeconds'>[]
  leftOut: Pick<RecoveryLeftOut, 'chainId' | 'safe'>[]
  request: SignedRequest
}

/** What the home's operator hands the operator of a Safe that is recovered alone. `keys`: of the passkeys among its owners to be. */
export type AloneStage = Pick<StageBody, 'account' | 'guardian' | 'proof' | 'nonce' | 'issuedAt' | 'domain'> & AloneRecovery & { signature: Hex; keys: { x: string; y: string }[] }

/** The operator of another chain, for one Safe there. */
export type RecoveryPeer = {
  recoverySafe(ctx: AccountContext, guardian: Address, account: Address): Promise<SafeForRecovery>
  recoveryStage(ctx: AccountContext, body: StageBody): Promise<void>
  /** RC-37. It sends it by itself once it has it on disk. */
  recoveryAlone(ctx: AccountContext, body: AloneStage): Promise<void>
  /** Resolves once it has it on disk: the decision, or that the attempt ended. `unknown`: it holds nothing of that attempt. */
  recoveryDecide(ctx: AccountContext, attempt: string, decision: AttemptWord): Promise<'has-it' | 'unknown'>
  recoveryStands(ctx: AccountContext, attempt: string): Promise<PeerStands | null>
}

/** GET, signed like the exposure reads: what the operator of the homes decided of an attempt, by its id. */
export const RECOVERY_DECISION_PATH = '/internal/recovery-decision/'

/** Asks it there. Rejects on anything that is not one of its answers: nothing is sent or dropped because of that. */
export function decisionAsker(url: string, secret: string, now: () => number = Date.now, fetchFn: (url: string, init: RequestInit) => Promise<Response> = fetch): (attempt: string) => Promise<AttemptDecision> {
  return async (attempt) => {
    const path = `${RECOVERY_DECISION_PATH}${attempt}`
    const sig = await metricsSignature(secret, 'GET', path, Math.floor(now() / 60_000))
    const res = await fetchFn(url + path, { method: 'GET', headers: { 'x-mamoru-sig': sig, accept: 'application/json' }, signal: AbortSignal.timeout(10_000) })
    const said = res.status === 200 ? ((await res.json().catch(() => null)) as { decision?: unknown } | null)?.decision : undefined
    if (!WORDS.includes(said as AttemptWord) && said !== 'staging' && said !== 'unknown') throw new Error(`the operator of the home answered ${res.status}`)
    return said as AttemptDecision
  }
}

export type AttemptDeps = {
  chainId: SafeChainId
  registry: Registry
  now?: () => number
  /** Throws when it is not on disk. */
  save: (acc: AccountState) => void
  relay: (chainId: number) => GuardianRecoveryRelay | null
  peer: RecoveryPeer | null
  /** Who is asked what a final block of that network shows. Null: nobody here reads it. */
  reader: (chainId: number) => NetReader | null
  /** The account's Safes that a recovery is about, by this operator's records: those it sends for, and those of `peer`, with how it is asked for them. */
  safes: (acc: AccountState) => { own: { chainId: SafeChainId; safe: Address }[]; elsewhere: { chainId: SafeChainId; safe: Address; ctx: AccountContext | null }[] }
  /** The account's hold: one thing at a time writes its records. Null when something has it. */
  hold: (accountKey: string) => (() => void) | null
  /** RC-50: whether anything may be sent for this account now. */
  sends: (acc: AccountState) => boolean
  /** Whether an attempt of another account has that id, or had it: what is sent and finalized elsewhere is asked for by the id alone. */
  usedElsewhere: (acc: AccountState, id: string) => boolean
  /** The account's address on Base, as this operator knows it, on one that is not the home's. Null: it does not. */
  home: (acc: AccountState) => Address | null
  /** The request of an attempt that is over leaves its slot. */
  end: (at: RecoverySlot) => void
  /** RC-14: the file of this request was seen on its Safe, and is on the list of those it has had. */
  noteFile: (acc: AccountState, rec: RecoveryRecord) => void
  wait: (chainId: number, module: string | undefined) => number
  /** What may be told of a provider: no key of its URL. */
  scrub?: (text: string) => string
  /** On an operator that is not the home's: what that one decided. Rejects when it does not answer. */
  askHome: ((attempt: string) => Promise<AttemptDecision>) | null
}

const refuse = (status: number, code: string, message: string): never => {
  throw new BackupOwnerRefusal(status, code, message)
}
const firstLine = (e: unknown) => (e instanceof Error ? e.message.split('\n')[0]! : String(e))
/** One that nothing sends any more: the file can ask for that Safe again. */
const LET_GO: typeof OVER = [...OVER, 'open', 'done']
const HOME_CHAIN = 8453
/** The one answer while something has the account: who asks has not proved that they hold the file yet, and is not told what goes on there. */
const BUSY = 'this account is being updated or a recovery already waits, try again later'
const netOf = (chainId: number) => SAFE_NETWORKS[chainId as SafeChainId] ?? `chain ${chainId}`
/** Why nothing can start on a Safe that holds the file, in the code and the words of a refusal. */
const cannotStart = (why: 'waits' | 'guardians', net: string): [code: string, message: string] =>
  why === 'waits' ? ['RECOVERY_PENDING', `a recovery is already waiting on ${net}`] : ['RECOVERY_OTHER_GUARDIANS', `this file alone does not recover your account on ${net}: nothing was sent`]
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()
const isOver = (on: { chainId: number }[]) => `its request on ${on.map((t) => netOf(t.chainId)).join(', ')} is over`

/** What came with a request, read; the text it signed is checked against a list by whoever has one. */
function parseAsk(raw: unknown, registry: Registry): Ask {
  const b = (raw ?? {}) as Partial<Record<keyof StageBody, unknown>>
  const guardian = addressOrNull(b.guardian)
  const key = parsePasskeyKey(b.newPasskey)
  if (!guardian || !key || typeof b.nonce !== 'string' || typeof b.issuedAt !== 'string' || typeof b.domain !== 'string' || typeof b.proof !== 'object' || b.proof === null) return refuse(400, 'BAD_REQUEST', 'the request is not complete')
  let owner: PasskeyOwner
  try {
    owner = recoveryPasskeyOwner(key.x, key.y, registry)
  } catch {
    return refuse(400, 'RECOVERY_BAD_PASSKEY', 'the new passkey cannot sign for a Safe')
  }
  return { guardian, owner, newOwner: owner.address, nonce: b.nonce, issuedAt: b.issuedAt, domain: b.domain, proof: b.proof as Ask['proof'] }
}

function parseRequest(raw: unknown): SignedRequest {
  const r = (raw ?? {}) as Record<string, unknown>
  const [safe, module] = [addressOrNull(r.safe), addressOrNull(r.module)]
  if (!safe || !module || typeof r.chainId !== 'number' || !(r.chainId in SAFE_NETWORKS) || typeof r.recoveryNonce !== 'string' || !/^[0-9]{1,30}$/.test(r.recoveryNonce) || typeof r.signature !== 'string' || !/^0x[0-9a-fA-F]{130}$/.test(r.signature)) return refuse(400, 'BAD_REQUEST', 'a request is not complete')
  return { chainId: r.chainId as SafeChainId, safe, module, recoveryNonce: r.recoveryNonce, signature: r.signature as Hex }
}

/** What comes with a request for one Safe alone, before its text is checked. */
function parseAlone(b: Partial<Record<keyof AloneStage | 'passkeys', unknown>>): { guardian: Address; proof: Ask['proof']; nonce: string; issuedAt: string; domain: string; signature: Hex } {
  const guardian = addressOrNull(b.guardian)
  if (!guardian || typeof b.nonce !== 'string' || typeof b.issuedAt !== 'string' || typeof b.domain !== 'string' || typeof b.signature !== 'string' || typeof b.proof !== 'object' || b.proof === null) return refuse(400, 'BAD_REQUEST', 'the request is not complete')
  return { guardian, proof: b.proof as Ask['proof'], nonce: b.nonce, issuedAt: b.issuedAt, domain: b.domain, signature: b.signature as Hex }
}

/** One of its own refusals: it holds nothing. Anything else can be an answer that was lost. */
const refusedByPeer = (e: unknown): boolean => {
  const r = e as { status?: unknown; code?: unknown } | null
  return typeof r?.status === 'number' && (r.status < 500 || r.status === 503) && typeof r.code === 'string' && !r.code.startsWith('HTTP_')
}

const parseList = <T>(raw: unknown, one: (x: unknown) => T, most = 8): T[] => (Array.isArray(raw) && raw.length <= most ? raw.map(one) : refuse(400, 'BAD_REQUEST', 'the request is not complete'))
const parseNamed = (raw: unknown): { chainId: SafeChainId; safe: Address; waitSeconds: number } => {
  const r = (raw ?? {}) as Record<string, unknown>
  const safe = addressOrNull(r.safe)
  return safe && typeof r.chainId === 'number' ? { chainId: r.chainId as SafeChainId, safe, waitSeconds: Number(r.waitSeconds ?? 0) } : refuse(400, 'BAD_REQUEST', 'the request is not complete')
}

export class RecoveryAttempts {
  private readonly now: () => number
  constructor(private readonly deps: AttemptDeps) {
    this.now = deps.now ?? Date.now
  }

  private slot(acc: AccountState, chainId: number): RecoverySlot {
    return chainId === this.deps.chainId ? acc : ((acc.recoveryElsewhere ??= {})[chainId] ??= {})
  }

  private slots(acc: AccountState): { chainId: number; at: RecoverySlot }[] {
    return [{ chainId: this.deps.chainId, at: acc }, ...Object.entries(acc.recoveryElsewhere ?? {}).map(([c, at]) => ({ chainId: Number(c), at }))]
  }

  // ---- the home's operator ------------------------------------------------------------------------------------------

  /**
   * RC-22: the Safes a recovery by `guardian` covers now, and those it leaves out, each asked of its chain. Refused while one was not
   * read, while something waits on one that holds the file, and while the home has another guardian: that network is named.
   */
  async targets(acc: AccountState, guardian: Address): Promise<RecoveryTargets> {
    const [first, ...others] = this.safes(acc)
    const may = (s: SafeForRecovery): SafeForRecovery => {
      if (s.kind === 'unread') return refuse(503, 'RECOVERY_READ_UNAVAILABLE', `your account on ${netOf(s.chainId)} could not be read just now: nothing was sent, try again in a minute`)
      if (s.kind === 'refused') return refuse(409, ...cannotStart(s.why, netOf(s.chainId)))
      return s
    }
    // A file that is not the home's is refused before any other network is asked, or what the account holds.
    const home = may(await this.standing(acc, first!, guardian, true))
    if (home.kind === 'left-out') return refuse(409, 'RECOVERY_NOT_GUARDIAN', 'this recovery file cannot recover this account')
    const rest = await Promise.all(others.map((s) => this.standing(acc, s, guardian)))
    // One that was not read is said before one that refuses it.
    for (const s of rest) if (s.kind === 'unread') may(s)
    const all = [home, ...rest.map(may)]
    return {
      targets: all.flatMap((s) => (s.kind === 'target' ? [{ chainId: s.chainId, safe: s.safe, module: s.module, waitSeconds: s.waitSeconds, recoveryNonce: s.recoveryNonce }] : [])),
      leftOut: all.flatMap((s) => (s.kind === 'left-out' ? [{ chainId: s.chainId, safe: s.safe, reason: s.reason, hasMoney: s.hasMoney, ...(s.moneyRead && { moneyRead: true as const }) }] : [])),
    }
  }

  /** Every Safe of the account that a recovery is about, the home first. `ctx`: of one that another operator sends for, null when it cannot be asked. */
  private safes(acc: AccountState): { chainId: SafeChainId; safe: Address; ctx?: AccountContext | null }[] {
    const { own, elsewhere } = this.deps.safes(acc)
    return [...own, ...elsewhere]
  }

  /** What one of them is to a recovery by that file, by its own chain. */
  private async standing(acc: AccountState, s: { chainId: SafeChainId; safe: Address; ctx?: AccountContext | null }, guardian: Address, isHome = false): Promise<SafeForRecovery> {
    const unread: SafeForRecovery = { kind: 'unread', chainId: s.chainId, safe: s.safe }
    if (s.ctx === undefined) return (await this.deps.relay(s.chainId)?.standing(s.safe, guardian, isHome)) ?? unread
    if (!s.ctx || !this.deps.peer) return unread
    try {
      const said = await this.deps.peer.recoverySafe(s.ctx, guardian, getAddress(acc.ctx.address) as Address)
      // About this Safe, with the wait that its module has, or it says nothing of it.
      const its = said.kind !== 'target' || recoveryModulePin(said.module, registryFor(s.chainId))?.waitSeconds === said.waitSeconds
      return its && said.chainId === s.chainId && isAddressEqual(said.safe, s.safe) ? said : unread
    } catch (e) {
      console.error(`[guardian-recovery] ${acc.accountKey.slice(0, 8)} ${netOf(s.chainId)} was not read:`, firstLine(e))
      return unread
    }
  }

  /**
   * The attempt that runs for this file and this passkey: asking again for it is the same one. By its own text, whenever that comes again, or by
   * a new one of the same Safes, as recent as a start's: not by any text that the file ever signed.
   */
  private async running(acc: AccountState, ask: Ask): Promise<RecoveryAttempt | null> {
    const a = acc.recoveryAttempt
    // With no decision it may still be dropped, and nobody is told that it runs.
    if (a?.decision !== 'send' || a.ended || !same(a.guardian, ask.guardian) || !same(a.owner, ask.newOwner)) return null
    if (!this.slots(acc).some(({ at }) => at.guardianRecovery?.challenge === a.id)) return null
    const text = { ...ask, account: getAddress(acc.ctx.address), targets: [...a.own, ...a.peers], leftOut: a.leftOut } as EveryRecoveryText
    return verifyEveryRecovery(ask.proof, text, ask.nonce === a.id ? Date.parse(ask.issuedAt) : this.now()).then(() => a, () => null)
  }

  /**
   * RC-21 to RC-23: starts the recovery on every Safe the text names, or on none. `free`: takes the account's lock, null when something
   * has it. Answers once the decision is on disk; what is sent follows on its own (`run`).
   */
  async start(acc: AccountState, body: unknown, free: () => Promise<(() => void) | null>): Promise<{ attempt: string; progress: RecoveryStands }> {
    const ask = parseAsk(body, this.deps.registry)
    const requests = parseList((body as { requests?: unknown }).requests, parseRequest)
    const again = await this.running(acc, ask)
    if (again) return { attempt: again.id, progress: this.progress(acc, again) }
    const release = await free()
    if (!release) return refuse(409, 'RECOVERY_BUSY', BUSY)
    try {
      const before = acc.recoveryAttempt
      const ids = before ? [{ id: before.id, startedAt: before.startedAt }, ...(before.before ?? [])].filter((b) => b.id === ask.nonce || this.now() - Date.parse(b.startedAt) < ID_KEPT_MS) : []
      // It is nobody's to replace while something of it may still leave. What stopped half way is dropped by the next pass.
      if (before && !before.decision) return refuse(409, 'RECOVERY_BUSY', BUSY)
      if (before && this.goesOn(acc, before)) {
        const over = this.over(acc, before)
        if (!over.length) return refuse(409, 'RECOVERY_BUSY', BUSY)
        this.endAttempt(acc, before, isOver(over))
      }
      // What it left with another operator is taken back there first, or that one would refuse this.
      if (before?.peers.some((p) => !p.told) && !(await this.settle(acc, before))) return refuse(409, 'RECOVERY_BUSY', BUSY)
      const account = getAddress(acc.ctx.address) as Address
      const list = await this.targets(acc, ask.guardian)
      const text: EveryRecoveryText = { domain: ask.domain, account, guardian: ask.guardian, newOwner: ask.newOwner, nonce: ask.nonce, issuedAt: ask.issuedAt, ...list }
      // The text is this list's, whatever the Worker or the browser was told.
      await verifyEveryRecovery(ask.proof, text, this.now()).catch((e) => refuse(400, 'RECOVERY_PROOF_REFUSED', e instanceof Error ? e.message : 'the request does not check out'))
      const signed = new Map(list.targets.map((t) => [t, requests.find((r) => r.chainId === t.chainId && isAddressEqual(r.safe, t.safe))]))
      const own: { target: RecoveryTarget; rec: RecoveryRecord }[] = []
      const peers: { target: RecoveryTarget; request: SignedRequest; ctx: AccountContext }[] = []
      const named = ({ target: { chainId, safe, waitSeconds, module, recoveryNonce } }: { target: RecoveryTarget }): AttemptTarget => ({ chainId, safe, waitSeconds, module, recoveryNonce })
      const elsewhere = this.deps.safes(acc).elsewhere
      for (const [target, request] of signed) {
        if (!request) return refuse(400, 'BAD_REQUEST', `the request for ${netOf(target.chainId)} is missing: nothing was sent`)
        // What its Safe has now, before any other operator is handed something.
        if (!isAddressEqual(request.module, target.module) || request.recoveryNonce !== target.recoveryNonce) return this.refusedAt(target.chainId, new BackupOwnerRefusal(409, 'RECOVERY_STALE', 'the account changed since this was signed, start again'))
        const ctx = elsewhere.find((s) => s.chainId === target.chainId && isAddressEqual(s.safe, target.safe))?.ctx
        if (ctx) peers.push({ target, request, ctx })
        else own.push({ target, rec: await this.deps.relay(target.chainId)!.stage(target.safe, { guardian: ask.guardian, to: ask.newOwner, signers: [ask.owner], signature: request.signature, challenge: ask.nonce, target: request }).catch((e) => this.refusedAt(target.chainId, e)) })
      }
      const attempt: RecoveryAttempt = {
        id: ask.nonce,
        guardian: ask.guardian,
        owner: ask.newOwner,
        startedAt: new Date(this.now()).toISOString(),
        leftOut: list.leftOut.map(({ chainId, safe }) => ({ chainId, safe })),
        own: own.map(named),
        peers: peers.map(named),
        ...(ids.length ? { before: ids } : {}),
      }
      // An id is one attempt's, of one account, or the answer to who asks for it would be about another. Nothing is awaited from here to the write.
      if (ids.some((b) => b.id === ask.nonce) || this.deps.usedElsewhere(acc, ask.nonce)) return refuse(409, 'RECOVERY_STALE', 'this request was used already: start again')
      // On disk before another operator holds anything: whatever happens to this process, there is somebody to ask.
      for (const { rec } of own) this.stillUnsent(this.slot(acc, rec.chainId))
      this.stored(acc, () => {
        acc.recoveryAttempt = attempt
        for (const { rec } of own) this.put(acc, this.slot(acc, rec.chainId), rec)
      })
      let refused: unknown = null
      for (const { target, request, ctx } of peers) {
        const { owner: _owner, newOwner: _newOwner, ...said } = ask
        const { x, y } = own[0]!.rec
        const stage: StageBody = { ...said, account, newPasskey: { x, y }, targets: list.targets.map(({ chainId, safe, waitSeconds }) => ({ chainId, safe, waitSeconds })), leftOut: attempt.leftOut as StageBody['leftOut'], request }
        try {
          await this.deps.peer!.recoveryStage(ctx, stage)
        } catch (e) {
          refused = e ?? new Error('refused')
          logErr(`[guardian-recovery] ${acc.accountKey.slice(0, 8)} ${netOf(target.chainId)} did not take its request, nothing is sent:`, firstLine(e))
          this.decide(acc, attempt, 'drop')
          // Told here when it can be, and again on every pass until it says that it has it.
          await this.settle(acc, attempt)
          return this.refusedAt(target.chainId, refused)
        }
      }
      this.decide(acc, attempt, 'send')
      logErr('[alert]', `recovery started by the recovery file on ${acc.accountKey.slice(0, 8)} ${shortAddress(account)}, on ${list.targets.map((t) => netOf(t.chainId)).join(', ')}${list.leftOut.length ? `, without ${list.leftOut.map((t) => netOf(t.chainId)).join(', ')}` : ''}: new owner ${shortAddress(ask.newOwner)}; the live passkey can cancel until each wait ends`)
      return { attempt: attempt.id, progress: this.progress(acc, attempt) }
    } finally {
      release()
    }
  }

  /** A target that was refused, with its network, whatever the code was: the others were asked nothing, or are told to drop theirs. */
  private refusedAt(chainId: number, e: unknown): never {
    const r = e as { status?: unknown; code?: unknown }
    // One of the operators' own refusals: a 4xx, or a read that failed, in their words.
    if (refusedByPeer(e)) return refuse(r.status === 503 ? 503 : 409, r.status === 503 ? 'RECOVERY_READ_UNAVAILABLE' : r.code === 'RECOVERY_STALE' ? 'RECOVERY_STALE' : 'RECOVERY_TARGET_REFUSED', `${netOf(chainId)}: ${firstLine(e)}. Nothing was sent on any network`)
    console.error(`[guardian-recovery] ${netOf(chainId)}:`, firstLine(e))
    return refuse(503, 'RECOVERY_READ_UNAVAILABLE', `${netOf(chainId)} did not answer: nothing was sent on any network, try again in a minute`)
  }

  /** What `change` does is on disk, or it did not happen. After a write that fails the account's records are other objects than before. */
  stored(acc: AccountState, change: () => void): void {
    const had = structuredClone({ recoveryAttempt: acc.recoveryAttempt, guardianRecovery: acc.guardianRecovery, guardianRecoveryDone: acc.guardianRecoveryDone, guardianRecoveryEnded: acc.guardianRecoveryEnded, recoveryElsewhere: acc.recoveryElsewhere, filesHad: acc.filesHad })
    // Never changed in place, and put back as it was: the watch knows what it said of each one by the object.
    const { recoverySigned } = acc
    change()
    try {
      this.deps.save(acc)
    } catch (e) {
      for (const [k, v] of Object.entries({ ...had, recoverySigned })) {
        if (v === undefined) delete acc[k as keyof typeof had]
        else Object.assign(acc, { [k]: v })
      }
      throw e
    }
  }

  /**
   * The lock was taken over records that nobody had sent (`everyStartHold`), and it keeps out neither an owner's close nor whoever holds what the
   * file signed. Asked again right before a new record takes the place of one, with nothing awaited in between: one that left stays on record.
   */
  private stillUnsent(at: RecoverySlot): void {
    const had = at.guardianRecovery
    if (had?.kept && !had.stopped && hasLeft(had) && had.state !== 'bound' && had.state !== 'split') refuse(409, 'RECOVERY_BUSY', 'the last try was sent or closed just now: try again in a few minutes')
  }

  private put(acc: AccountState, at: RecoverySlot, rec: RecoveryRecord): void {
    // RC-14: from here on the file has signed for this nonce, whatever becomes of the attempt: once it leaves that Safe it does not go back.
    this.deps.noteFile(acc, rec)
    // RC-28 (otto/mamoru#648): the one whose place it takes, asked for on another module or for another passkey, is still good there.
    withSigned(acc, at.guardianRecovery, rec)
    if (at.guardianRecovery?.state === 'bound' || at.guardianRecovery?.state === 'split') at.guardianRecoveryDone = at.guardianRecovery
    at.guardianRecovery = rec
  }

  /** RC-37: the same, of one Safe alone, in the place of a request that is over and may still land. Only this one is sent from now on. */
  private putInstead(acc: AccountState, at: RecoverySlot, rec: RecoveryRecord): void {
    const instead = insteadOf(at.guardianRecovery, rec)
    if (instead.length) Object.assign(rec, { instead, nth: instead.length })
    this.put(acc, at, rec)
  }

  /** RC-23: the one decision. With `send` the requests this operator holds may leave, the home's after the others confirmed; with `drop` none does. */
  private decide(acc: AccountState, a: RecoveryAttempt, decision: 'send' | 'drop'): void {
    const mine = this.slots(acc).filter(({ at }) => at.guardianRecovery?.challenge === a.id && at.guardianRecovery.state === 'staged')
    this.stored(acc, () => {
      // By its place on the account: what `stored` put back is another object.
      acc.recoveryAttempt!.decision = decision
      for (const { chainId, at } of mine) {
        if (decision === 'drop') this.close(at.guardianRecovery!)
        else if (chainId !== this.deps.chainId) at.guardianRecovery!.state = 'sending'
      }
    })
  }

  /**
   * Nothing more of it leaves from here. The one way that an attempt lets go of a request: what becomes of it, and of the lock, is for its chain to
   * say (`dropKept`, and `advance` once it is there), because the file's holder has what it signed and can send it too.
   */
  private close(rec: RecoveryRecord, by?: RecoveryRecord['overBy']): void {
    this.askNow(rec)
    const over = { over: new Date(this.now()).toISOString(), ...(by ? { overBy: by } : {}) }
    // An owner's no is to every request for that nonce, whichever of them lands. One that is over keeps when, and by whom: only that no goes over the home's.
    for (const r of [rec, ...(by === 'owner' ? (rec.instead ?? []) : [])]) if (!r.over || (by === 'owner' && r.overBy === 'home')) Object.assign(r, over)
    if (rec.state === 'staged') rec.state = 'sending'
  }

  /**
   * RC-37: a block shows that an owner cancelled it, by Mamoru or not. That is a no to every request for that nonce, from here on and not once that
   * block is final: a reorg can take the cancel and the request, and the last one signed would be sent after it. Goes in the write of what the block
   * showed.
   */
  cancelled(rec: RecoveryRecord): void {
    if (rec.to) this.close(rec, 'owner')
  }

  /** The last word there is of an attempt: none while it is held. A dropped one too can have its home recovered: whoever has the file can send what it signed. */
  private word(acc: AccountState, a: RecoveryAttempt): AttemptWord | undefined {
    const home = a.decision && this.recordOf(acc, this.deps.chainId, a.id)?.state
    if (home === 'bound' || home === 'split') return 'free'
    if (a === acc.recoveryAttempt && this.held(acc)) return undefined
    return a.decision === 'send' && a.ended ? 'end' : a.decision
  }

  /** Tells the other operators the last word there is; true once every one of them has it. Of an attempt that is not the account's any more nothing is said. */
  private async settle(acc: AccountState, a: RecoveryAttempt): Promise<boolean> {
    const elsewhere = this.deps.safes(acc).elsewhere
    const word = this.word(acc, a)
    if (!word) return false
    for (const p of a.peers) {
      if (acc.recoveryAttempt !== a) return false
      if (p.told) continue
      const ctx = elsewhere.find((s) => s.chainId === p.chainId && same(s.safe, p.safe))?.ctx
      const tag = `${acc.accountKey.slice(0, 8)} ${netOf(p.chainId)}`
      try {
        if (!ctx || !this.deps.peer) throw new Error('its operator cannot be asked')
        const said = await this.deps.peer.recoveryDecide(ctx, a.id, word)
        // It ended while that was said: by its chain or an owner's cancel, and neither waits for a hold. This one has the last word no more, and is told it next.
        if (acc.recoveryAttempt !== a || this.word(acc, a) !== word) return false
        if (said === 'unknown' && word === 'send') {
          // It had it, or nothing would have been decided. Without that Safe the others would be recovered alone.
          this.endAttempt(acc, a, `the operator of ${netOf(p.chainId)} has nothing of it any more`)
          return false
        }
        // On disk with the next thing that is: told twice, it says the same.
        p.told = true
      } catch (e) {
        logErr(`[guardian-recovery] ${tag} was not told (${word}), told again in a minute:`, firstLine(e))
      }
    }
    return a.peers.every((p) => p.told)
  }

  /** RC-27: nothing more is sent for the attempt, here or by the others, who are told. On disk before any of them is. */
  private endAttempt(acc: AccountState, a: RecoveryAttempt, why: string): void {
    this.stored(acc, () => this.ends(acc, a, why))
    this.saidEnded(acc, why)
  }

  private ends(acc: AccountState, a: RecoveryAttempt, why: string, by?: 'owner'): void {
    a.ended = why
    this.notBefore.delete(a.id)
    for (const p of a.peers) delete p.told
    for (const { at } of this.slots(acc)) if (at.guardianRecovery?.challenge === a.id) this.close(at.guardianRecovery, by)
  }

  private saidEnded(acc: AccountState, why: string): void {
    logErr('[alert]', `recovery on ${acc.accountKey.slice(0, 8)} ${shortAddress(acc.ctx.address)} ended: ${why}. Mamoru sends and finalizes nothing more for it; what waits on chain can still be cancelled, and finalized by anyone`)
  }

  /** The attempt that this record is of. */
  private attemptOf(acc: AccountState, rec: RecoveryRecord): RecoveryAttempt | undefined {
    return acc.recoveryAttempt?.id === rec.challenge ? acc.recoveryAttempt : undefined
  }

  /**
   * RC-27: one of its requests is over, by what the caller is about to store: its record goes, or says so. The end of the attempt goes in the same
   * write. Between two of them a new start would find the attempt alive with nothing that holds the account, and take its place: then nobody
   * tells the other operators that it ended. It changes the account and saves nothing: it goes inside `stored`, and what it gives back is to be
   * called once that is on disk.
   * Once the home is recovered nothing of the others ends it, nor ops: that Safe is left behind. `released`: ops took the record out.
   */
  overWith(acc: AccountState, rec: RecoveryRecord, released = false): () => void {
    const a = this.attemptOf(acc, rec)
    // Nothing of it is asked for again.
    if (!a) this.askNow(rec)
    if (!a || a.ended || this.homeIsDone(acc, a) || (!released && !this.goesOn(acc, a))) return () => {}
    const why = released ? `ops released its request on ${netOf(rec.chainId)}` : isOver([rec])
    this.ends(acc, a, why)
    return () => this.saidEnded(acc, why)
  }

  /**
   * What an owner's stop of `safe` ends (RC-27): the attempt; on the operator of another network, where there is none, its request alone, and so of one
   * Safe that is recovered alone (RC-37), while one of those signed for its nonce is not closed for good: that one can be the next to be sent. That
   * holds also while the record says done: what an owner could cancel is there again, and a reorg took what finalized it. Null:
   * nothing that goes on, or once the home is recovered: the others go on then, and that Safe is left behind.
   */
  private endedBy(acc: AccountState, on: StoppedOn): { attempt: RecoveryAttempt } | { request: RecoveryRecord } | null {
    const rec = this.slots(acc).find(({ chainId }) => chainId === on.chainId)?.at.guardianRecovery
    const its = rec?.challenge && same(rec.safe, on.safe) && ofModule(rec, on) && !isHomeState(rec.state) && (!!rec.to || rec.state !== 'done') && rec.state !== 'recovered' ? { request: rec } : null
    if (rec?.to) return [rec, ...(rec.instead ?? [])].every(closedForGood) ? null : its
    const a = acc.recoveryAttempt
    if (a) return a.ended || a.decision === 'drop' || this.homeIsDone(acc, a) || ![...a.own, ...a.peers].some((t) => t.chainId === on.chainId && same(t.safe, on.safe) && ofModule(t, on)) ? null : { attempt: a }
    return rec?.home && !rec.over ? its : null
  }

  /**
   * RC-27: an owner stopped the recovery of `safe` through us, or signed what closes it (RC-28). The attempt ends in that same step: until its block is
   * final and a pass sees it, a quarter of an hour on Ethereum, the home could be finalized and a request that is kept could leave for another
   * network. What waits keeps its record and the lock until its own chain says so. It takes no hold: an owner's act waits for nothing. Like `overWith`
   * it saves nothing: what it gives back is to be called once that is on disk.
   */
  private stoppedWith(acc: AccountState, on: StoppedOn, why: string): (() => void) | null {
    const ends = this.endedBy(acc, on)
    if (!ends) return null
    if ('request' in ends) {
      this.close(ends.request, 'owner')
      return () => {}
    }
    const a = ends.attempt
    this.ends(acc, a, why, 'owner')
    return () => {
      this.saidEnded(acc, why)
      // Not in the next pass, which may be a minute away. Whoever was not told is told again then.
      void this.settle(acc, a).catch((e: unknown) => logErr(`[guardian-recovery] ${acc.accountKey.slice(0, 8)} the other operators were not told that it ended, told again in a minute:`, firstLine(e)))
    }
  }

  /**
   * RC-27: an owner's stop of `safe` was handed to its operator, and no answer says what became of it. That operator is the one that checks the approval,
   * so whoever has a session and no passkey could end a recovery with this: it ends nothing, and until it is known (`heldBy`) nothing of the attempt
   * leaves or is finalized, the home included, for HELD_MOST_MS at most. When the disk fails it is held all the same, until this process ends.
   */
  hold(acc: AccountState, on: { chainId: number; safe: string }): void {
    const a = acc.recoveryAttempt
    const p = a?.peers.find((t) => t.chainId === on.chainId && same(t.safe, on.safe))
    if (!a || !p || a.ended || a.decision === 'drop' || this.homeIsDone(acc, a)) return
    const now = this.now()
    const since = p.stoppingSince ?? p.stopping
    const over = since ? now - Date.parse(since) - HELD_MOST_MS : null
    // Their time is over, and it is held until the chain there is read.
    if (over !== null && over >= 0 && p.stopping) return
    const quietTo = p.letGo ? Date.parse(p.letGo) + HELD_MOST_MS : over !== null && over >= 0 ? now - over + HELD_MOST_MS : 0
    if (now < quietTo) {
      // Nobody waits for it, and it can be an owner's: somebody is to look. Once for each of these times, or whoever has a session writes the log.
      const id = `${a.id} ${p.chainId} quiet ${quietTo}`
      if (!this.toldLong.has(id)) logErr('[alert]', `recovery on ${acc.accountKey.slice(0, 8)} ${shortAddress(acc.ctx.address)}: a stop on ${netOf(on.chainId)} got no answer and does not hold it: others did in the last ${HELD_MOST_MS / 3_600_000} hours, and it goes on. It can be an owner's`)
      this.toldLong.add(id)
      return
    }
    delete p.letGo
    const first = !p.stopping
    p.stopping = new Date(now).toISOString()
    p.stoppingSince = over !== null && over < 0 ? since : p.stopping
    if (first) logErr('[alert]', `recovery on ${acc.accountKey.slice(0, 8)} ${shortAddress(acc.ctx.address)}: an owner stops it on ${netOf(on.chainId)}, or somebody with their session says so, and its operator did not answer. Nothing more is sent or finalized for it until that operator or its chain says what came of it`)
    try {
      this.deps.save(acc)
    } catch (e) {
      logErr(`[alert] recovery on ${acc.accountKey.slice(0, 8)}: that it is held could not be stored, and is forgotten if this process ends:`, firstLine(e))
    }
  }

  /**
   * Nothing leaves and nothing is finalized: what became of an owner's stop is not known, or it is and the disk did not take it (`unstored`). Once the
   * home is recovered it ends nothing any more, and holds nothing.
   */
  held(acc: AccountState): boolean {
    const a = acc.recoveryAttempt
    return !!this.notStored(acc) || (!!a && !a.ended && a.decision !== 'drop' && a.peers.some((p) => p.stopping) && !this.homeIsDone(acc, a))
  }

  /** What ops was told once: the holds that are long, by the attempt, the network and the first stop; and the times with none in which one was stopped. */
  private readonly toldLong = new Set<string>()

  /**
   * What became of it, by the chain there, in a final block from after it was asked for. That the request is gone ends the attempt; so does the
   * operator's own word, before this (`over`). When it still stands in one from after the time that the last stop can take, nothing came of it: the
   * attempt goes on. So it does in one from after HELD_MOST_MS, whenever the last came.
   */
  private async heldBy(acc: AccountState, a: RecoveryAttempt): Promise<void> {
    for (const p of a.peers) {
      const from = p.stopping
      if (!from) continue
      const since = Date.parse(p.stoppingSince ?? from)
      const [last, most] = [Date.parse(from) + STOP_LATE_MS, since + HELD_MOST_MS]
      // Never one from before the last stop: it says nothing of it.
      const until = Math.max(Date.parse(from), Math.min(last, most))
      const late = this.now() >= until
      const id = `${a.id} ${p.chainId} ${since}`
      if (this.now() >= since + HELD_TOLD_MS && !this.toldLong.has(id)) {
        this.toldLong.add(id)
        logErr('[alert]', `recovery on ${acc.accountKey.slice(0, 8)} ${shortAddress(acc.ctx.address)}: held, more than an hour after the first stop on ${netOf(p.chainId)} that its operator did not answer. It goes on once a final block there, from after ${new Date(until).toISOString()}, still shows the request; another stop moves that time to ${new Date(most).toISOString()} at most: look at that operator`)
      }
      const s = await this.standsOn(acc, p, a.owner, Math.ceil((late ? until : Date.parse(from)) / 1000))
      if (acc.recoveryAttempt !== a || a.ended || p.stopping !== from) return
      if (s?.at === 'gone') return this.endAttempt(acc, a, isOver([p]))
      if (!s || !late) continue
      this.stored(acc, () => {
        delete p.stopping
        // Also of one stop alone, when no final block of that chain came for as long.
        if (this.now() >= most) p.letGo = new Date(this.now()).toISOString()
      })
      logErr('[alert]', `recovery on ${acc.accountKey.slice(0, 8)} ${shortAddress(acc.ctx.address)}: nothing came of the stop on ${netOf(p.chainId)} in ${last <= most ? `${STOP_LATE_MS / 60_000} min` : `the ${HELD_MOST_MS / 3_600_000} hours that it is held at most`}, by a final block there: it goes on`)
    }
  }

  /**
   * The owners' stops that the disk did not take, by account. The attempt is held for them, so that nothing of it leaves once the disk is back, and each
   * pass stores the end again; the others are told of it only then. A process that ends before that has the chain to say it.
   */
  private readonly unstored = new Map<string, { id: string; on: StoppedOn; why: string }>()

  private notStored(acc: AccountState) {
    const kept = this.unstored.get(acc.accountKey)
    const ends = kept && this.endedBy(acc, kept.on)
    return ends && ('request' in ends ? ends.request.challenge : ends.attempt.id) === kept!.id ? kept : undefined
  }

  /** The same, stored here. Of an account where it ends nothing, nothing is written. */
  stopped(acc: AccountState, on: StoppedOn, why: string): void {
    const ends = this.endedBy(acc, on)
    if (!ends) return
    const id = 'request' in ends ? ends.request.challenge! : ends.attempt.id
    let said: (() => void) | null = null
    try {
      this.stored(acc, () => void (said = this.stoppedWith(acc, on, why)))
    } catch (e) {
      this.unstored.set(acc.accountKey, { id, on, why })
      throw e
    }
    this.unstored.delete(acc.accountKey)
    ;(said as (() => void) | null)?.()
  }

  /**
   * RC-24: an owner's cancel or close of the request on `safe` ran, also when it ends nothing any more: the person is told that it is being confirmed, and
   * not to cancel what was just cancelled. On disk with the next thing that is: after a restart it waits, as its chain says.
   */
  confirms(acc: AccountState, on: StoppedOn): void {
    const rec = this.slots(acc).find(({ chainId }) => chainId === on.chainId)?.at.guardianRecovery
    if (rec && same(rec.safe, on.safe) && ofModule(rec, on) && (rec.home || rec.to || this.attemptOf(acc, rec))) rec.confirming = new Date(this.now()).toISOString()
  }

  /** The stop that was not stored, once more. */
  private storeAgain(acc: AccountState): void {
    const kept = this.notStored(acc)
    if (!kept) return void this.unstored.delete(acc.accountKey)
    try {
      this.stopped(acc, kept.on, kept.why)
    } catch (e) {
      logErr(`[guardian-recovery] ${acc.accountKey.slice(0, 8)}: that an owner stopped it is still not stored, tried again in a minute:`, firstLine(e))
    }
  }

  /**
   * RC-28: an owner's close of a request that is kept, signed and about to leave. In one write: its hash, since what the file signed is public from then
   * on, and the end of the attempt, whether it lands or not. When it does not, the request can still land and it can be closed again. Not on disk,
   * not sent.
   */
  closedBy(acc: AccountState, rec: RecoveryRecord, hash: Hex): void {
    let said: (() => void) | null = null
    this.stored(acc, () => {
      rec.closes = [...(rec.closes ?? []), hash]
      said = this.stoppedWith(acc, rec, `an owner closed it on ${netOf(rec.chainId)}`)
    })
    ;(said as (() => void) | null)?.()
  }

  /** Its Safes beside the home. */
  private rest(a: RecoveryAttempt): AttemptTarget[] {
    return [...a.own.slice(1), ...a.peers]
  }

  /** When the chains are asked again, by the attempt, until it is over: what they said last does not change before, or nothing came of it. */
  private readonly notBefore = new Map<string, number>()

  /** The chains are asked again by the next pass: the record is over, or something else that was not read keeps what they said from being used. */
  askNow(rec: RecoveryRecord): void {
    if (!rec.challenge) return
    this.notBefore.delete(rec.challenge)
    this.lookedAt.delete(rec.challenge)
  }

  /** How one of them stands by its own chain. Null, and said, when it was not read. */
  private async standsOn(acc: AccountState, t: AskedSafe, to: string | OwnerSet, since?: number): Promise<SafeStands | null> {
    try {
      const net = this.deps.reader(t.chainId)
      if (!net) throw new Error('that network is not read here')
      return await safeStands(net, t, typeof to === 'string' ? (getAddress(to) as Address) : to, this.deps.scrub, since)
    } catch (e) {
      logErr(`[guardian-recovery] ${acc.accountKey.slice(0, 8)} ${netOf(t.chainId)}: how its recovery stands is not known, asked again in a minute:`, (this.deps.scrub ?? String)(firstLine(e)))
      return null
    }
  }

  /**
   * The same, kept once it is over there. With the one that recovered it, each other of its nonce is over in that same step, read or not: none of them
   * can land any more, and nothing would ask for them again. With its nonce unspent nothing is: the owners came by hand and can go by hand, and each
   * of them can still land. When several were signed for that nonce the owners do not say which one landed: they can have come by hand, and an owner
   * have cancelled another one. Its operator follows them by the module's events, so nothing is known before it has said how that ended, by a final block;
   * and none of them recovered it when that is not that it is done. With one alone, or when it holds nothing of them, there is only the chain to go by.
   */
  private async endOn(acc: AccountState, a: RecoveryAttempt, t: AttemptTarget, to: string | OwnerSet): Promise<SafeStands | null> {
    const said = t.at ? null : await this.standsOn(acc, t, to)
    // Another one can have been read meanwhile.
    if (t.at) return { at: t.at }
    if (said?.at === 'gone') t.at = 'gone'
    if (!isWhole(said) || said.unspent) return said
    const all = this.ofNonce(a, t).map((x) => x.t)
    const words = all.length > 1 ? all.flatMap((x) => ('id' in x && x.stands !== null ? [x.stands] : [])) : []
    const word = words.length ? words.at(-1) : null
    if (word === undefined || (word && (word.state === 'done' ? !word.final : word.kept || !OVER.includes(word.state)))) return null
    t.at = word && word.state !== 'done' ? 'gone' : 'recovered'
    for (const x of all) x.at ??= 'gone'
    return { at: t.at }
  }

  /**
   * Asked again when what they said can have changed: a final block is some minutes behind, so a time that is over is asked for again too. When none of
   * them is waited for, they can stay as they are for long, with a finalize that is refused or the flag off, and are not read each minute for that.
   */
  private askLater(id: string, said: (SafeStands | null)[]): void {
    const soon = this.now() + NOT_THERE_AGAIN_MS
    const next = said.map((s) => (s?.at === 'waits' ? Math.max(soon, Math.min(Number(s.executeAfter) * 1000, this.now() + READY_AGAIN_MS)) : s?.at === 'not-landed' ? soon : 0))
    const at = Math.max(0, ...next) || (said.length && said.every(Boolean) ? soon : 0)
    if (at) this.notBefore.set(id, at)
    else this.notBefore.delete(id)
  }

  /**
   * RC-30: whether the home may be finalized now, its own wait over. Every other Safe of the attempt is read on its own chain first: each is
   * recovered already, or its request is there with its time over. One that is gone ends the attempt (RC-27), also when no word of it came.
   */
  async homeMay(acc: AccountState, rec: RecoveryRecord): Promise<boolean> {
    const a = this.attemptOf(acc, rec)
    // Of a version that knew one Safe.
    if (!a) return true
    if (a.decision !== 'send' || a.ended || this.held(acc)) return false
    if (this.now() < (this.notBefore.get(a.id) ?? 0)) return false
    const others = this.rest(a)
    const said = await Promise.all(others.map((t) => this.standsOn(acc, t, a.owner)))
    if (this.attemptOf(acc, rec) !== a || a.ended || this.held(acc)) return false
    const gone = others.filter((_, i) => said[i]?.at === 'gone')
    if (gone.length) this.endAttempt(acc, a, `its request on ${gone.map((t) => netOf(t.chainId)).join(', ')} is over, by a final block there`)
    else this.askLater(a.id, said)
    return said.every((s) => isWhole(s) || s?.at === 'due')
  }

  /**
   * RC-30, on the operator of another network: whether its Safe may be finalized now, its own wait over. The home is recovered first, by a
   * final block of its chain. Its operator is asked whether the attempt ended or was dropped, in case that word was lost: nothing more is finalized
   * for it then (RC-27), nor before it was decided. No answer decides nothing, and neither does `unknown`: that operator has another attempt since, or ops took this one out there.
   * This request is on its chain with its time over, where anyone can finalize it, so what decides is the chain of the home.
   */
  async hereMay(acc: AccountState, rec: RecoveryRecord): Promise<boolean> {
    if (!rec.home || !rec.challenge || this.now() < (this.notBefore.get(rec.challenge) ?? 0)) return false
    // An owner's cancel, the last word and what the chain shows can come while others are asked.
    const goes = () => acc.guardianRecovery === rec && !rec.over && !rec.free && !this.held(acc)
    const word = await this.deps.askHome?.(rec.challenge).catch(() => null)
    if (!goes() || word === 'staging') return false
    if (word === 'end' || word === 'drop' || word === 'free') {
      this.decided(acc, rec.challenge, word === 'free' ? word : 'end')
      return false
    }
    // Only its owner matters there: whatever its module says is for its own operator. One that waits there, `pending`, can still change it. That operator
    // tells the owners, who can cancel it, and until then this Safe would be left to the passkey that was lost. No request has that nonce, so none is taken as the one asked for.
    const home = await this.standsOn(acc, { chainId: HOME_CHAIN, safe: rec.home, module: RECOVERY_MODULE, recoveryNonce: '-1' }, rec.owner)
    if (!goes()) return false
    // Recovered too: the finalize that follows can be refused.
    if (home) this.notBefore.set(rec.challenge, this.now() + NOT_THERE_AGAIN_MS)
    return home?.at === 'recovered'
  }

  /**
   * RC-31, the home recovered and that final: bound when every Safe of the attempt shows the same and none was left out; split when some
   * did not and nothing waits for Mamoru to send or finalize it, as for one that ended or was dropped; home ready until then. One that has the
   * owners by hand does not hold the account, though its request can still land: that one would not be sent to it, so there may be no end to wait for.
   * Null for a recovery that is not of an attempt.
   */
  async account(acc: AccountState, rec: RecoveryRecord): Promise<{ state: HomeState; why: string } | null> {
    const a = this.attemptOf(acc, rec)
    if (!a) return null
    if (rec.state === 'home_ready' && this.now() < (this.notBefore.get(a.id) ?? 0)) return { state: 'home_ready', why: 'the other networks are not finished' }
    const others = this.rest(a)
    const said = await Promise.all(others.map((t) => this.endOn(acc, a, t, a.owner)))
    const behind = a.leftOut.map((s) => netOf(s.chainId))
    const open: string[] = []
    others.forEach((t, i) => {
      const at = said[i]?.at
      if (isWhole(said[i])) return
      if (at === 'gone' || (at && (a.ended || a.decision !== 'send' || this.isOver(acc, a, t)))) behind.push(netOf(t.chainId))
      else open.push(at ? netOf(t.chainId) : `${netOf(t.chainId)} could not be read`)
    })
    this.askLater(a.id, said)
    if (open.length) return { state: 'home_ready', why: `not finished on ${open.join(', ')}` }
    others.forEach((t, i) => {
      const s = said[i]
      if (isWhole(s) && s.unspent) t.byHand = true
      else delete t.byHand
    })
    return behind.length ? { state: 'split', why: `left behind on ${behind.join(', ')}` } : { state: 'bound', why: '' }
  }

  /**
   * RC-37: whether what the file signed for one Safe alone may still be sent, or finalized once its own wait is over. The home is read again: a
   * signer that it lost since would come back there, and fewer of them would sign than sign on the home if that asks for more now. It goes no
   * further then, and ops is told. One that is not there is over, whether it was sent before or not: whoever has it can still send it, so its record
   * stays for an owner to close (RC-28), and the file can ask again. One that waits there is told each day, and to the person, also when it was over
   * before it landed: it goes on once the home is again as it was signed for, and never when an owner closed it or its attempt ended. One that the home
   * gained is only missing. `sending`: asked to send it.
   */
  async aloneMay(acc: AccountState, rec: RecoveryRecord, sending = false): Promise<boolean> {
    const id = rec.challenge!
    const tag = `${acc.accountKey.slice(0, 8)} ${shortAddress(rec.safe)} on ${netOf(rec.chainId)}`
    if (!sending && closedForGood(rec)) {
      // An owner's cancel of it can be on its way: that is what is said meanwhile.
      if (isConfirming(rec, this.now())) return false
      this.eachDay(`${id} closed`, `recovery of ${tag} alone waits and is not finalized: ${rec.overBy ? 'an owner closed it' : 'its attempt ended'}. An owner has to cancel it; anyone can finalize it`)
      return this.heldFor(acc, rec, 'closed')
    }
    if (this.now() < (this.notBefore.get(id) ?? 0)) return false
    let home: HomeOwners
    try {
      const net = this.deps.reader(HOME_CHAIN)
      if (!net) throw new Error('Base is not read here')
      home = await homeOwners(net, rec.home ?? acc.ctx.address, this.deps.scrub)
    } catch (e) {
      const wait = this.longer(id)
      this.notBefore.set(id, this.now() + wait)
      logErr(`[guardian-recovery] ${tag}: the owners of its home are not known, asked again in ${wait / 60_000} min:`, (this.deps.scrub ?? String)(firstLine(e)))
      return false
    }
    this.unread.delete(id)
    // An owner's close, ops and what the chain shows can come while the home is read.
    if (this.slot(acc, rec.chainId).guardianRecovery !== rec || (sending ? rec.over : closedForGood(rec))) return false
    if (sameOwnerSet(rec.to!, home)) return this.heldFor(acc, rec)
    const lost = rec.to!.owners.filter((o) => !home.owners.some((x) => isAddressEqual(o, x)))
    const [to, needs] = [rec.to!.threshold, home.threshold]
    const why = lost.length ? `${lost.map(shortAddress).join(',')} is no owner of its home any more` : to < needs ? `${needs} owners sign on its home now, and the file signed for ${to}` : null
    if (why && sending) {
      this.stored(acc, () => this.close(rec, 'home'))
      logErr(`[alert] recovery of ${tag} alone is not sent${hasLeft(rec) ? ' again, and what was sent can still land until an owner closes it' : ''}; the file can ask again for the owners of now:`, why)
      return false
    }
    if (why) this.notBefore.set(id, this.now() + READY_AGAIN_MS)
    this.eachDay(
      `${id} ${why ?? ''}`,
      why
        ? `recovery of ${tag} alone is not finalized: ${why}. An owner has to cancel it, and the file can ask again for the owners of now; anyone can finalize it`
        : `recovery of ${tag} alone: its home has other owners since the file signed (${needs} of ${home.owners.map(shortAddress).join(',')}); it is finalized with those it signed for, all of them owners there still`,
    )
    return this.heldFor(acc, rec, why ? 'home-changed' : undefined)
  }

  /**
   * Of one that waits: whether it will be finalized is known, and said, days before its time is over. Its home is read for that when it lands and once a
   * day, and once an hour while that is what holds it. That an owner closed it takes no read.
   */
  async aloneWaits(acc: AccountState, rec: RecoveryRecord): Promise<void> {
    const id = rec.challenge!
    if (!closedForGood(rec) && this.now() < (this.lookedAt.get(id) ?? 0) + (rec.held ? READY_AGAIN_MS : LOST_AGAIN_MS)) return
    await this.aloneMay(acc, rec)
    if (!this.unread.has(id)) this.lookedAt.set(id, this.now())
  }
  private readonly lookedAt = new Map<string, number>()

  /** The same thing is told to ops once a day. */
  private eachDay(id: string, what: string): void {
    if (this.now() - (this.toldLost.get(id) ?? 0) < LOST_AGAIN_MS) return
    this.toldLost.set(id, this.now())
    logErr('[alert]', what)
  }
  private readonly toldLost = new Map<string, number>()

  /** How often in a row something was not read, and for how long it is not asked again: longer each time. */
  private readonly unread = new Map<string, number>()
  private longer(id: string): number {
    const times = (this.unread.get(id) ?? 0) + 1
    this.unread.set(id, times)
    return Math.min(KEPT_RETRY_MS * 2 ** (times - 1), HOME_AGAIN_MOST_MS)
  }

  /** That it waits and is not finalized is on the record, for the person who looks. Gives back whether it goes on. */
  private heldFor(acc: AccountState, rec: RecoveryRecord, held?: RecoveryRecord['held']): boolean {
    if (rec.held !== held) {
      if (held) rec.held = held
      else delete rec.held
      this.deps.save(acc)
    }
    return !held
  }

  /**
   * RC-31, of an account that is split: every Safe was recovered, with the home or alone since, each by a final block of its own chain: those of
   * another operator are read from here, and its word decides nothing. What the owners of the home became after that is an ordinary change of them. One
   * that was made since and is in neither is still behind.
   */
  async whole(acc: AccountState): Promise<boolean> {
    const a = acc.recoveryAttempt
    if (!a?.alone?.length) return false
    const { targets } = this.progress(acc, a)
    const done = (s: { chainId: number; safe: string }) => targets.some((t) => t.state === 'done' && t.chainId === s.chainId && same(t.safe, s.safe))
    const final = this.slots(acc).every(({ chainId, at }) => chainId === HOME_CHAIN || !at.guardianRecovery || at.guardianRecovery.state === 'bound')
    if (!final || !this.safes(acc).every((s) => s.ctx !== undefined || done(s))) return false
    for (const s of this.safes(acc)) if (s.ctx !== undefined && !(await this.recoveredThere(acc, a, s))) return false
    return acc.recoveryAttempt === a
  }

  /** What was signed for one Safe of another operator, by the attempt and for it alone since. */
  private askedThere(a: RecoveryAttempt, s: { chainId: number; safe: string }): { t: AttemptPeer | AloneSafe; to: string | OwnerSet }[] {
    const its = (t: AttemptTarget) => t.chainId === s.chainId && same(t.safe, s.safe)
    return [...a.peers.filter(its).map((t) => ({ t, to: a.owner })), ...(a.alone ?? []).filter(its).map((t) => ({ t, to: t.to }))]
  }

  /** Of those, the ones that spend the same nonce as `s`: one of them can land. */
  private ofNonce(a: RecoveryAttempt, s: AttemptTarget) {
    return this.askedThere(a, s).filter(({ t }) => t.recoveryNonce === s.recoveryNonce && same(t.module, s.module))
  }

  /** Whether one of them left it with the owners it was signed for, and no other one waits there or is on its way. Asked until it is so, or none of them can be. */
  private async recoveredThere(acc: AccountState, a: RecoveryAttempt, s: { chainId: number; safe: string }): Promise<boolean> {
    const asked = this.askedThere(a, s)
    const had = asked.some(({ t }) => t.at === 'recovered')
    const open = asked.filter(({ t }) => !t.at)
    const id = `${a.id} ${s.chainId}`
    if (!open.length) return had
    if (this.now() < (this.notBefore.get(id) ?? 0)) return false
    const said = await Promise.all(open.map(({ t, to }) => this.endOn(acc, a, t, to)))
    if (open.some(({ t }) => t.at)) this.deps.save(acc)
    // When the first of them can have changed. One that its operator says is over is asked too, only less often: that word decides nothing.
    const [soon, late] = [this.now() + NOT_THERE_AGAIN_MS, this.now() + READY_AGAIN_MS]
    const wait = said.includes(null) ? this.longer(id) : 0
    if (!wait) this.unread.delete(id)
    const next = said.map((r, i) => (r === null ? this.now() + wait : r.at === 'waits' ? Math.max(soon, Math.min(Number(r.executeAfter) * 1000, late)) : r.at === 'not-landed' && !this.goesThere(acc, a, open[i]!.t) ? late : soon))
    this.notBefore.set(id, Math.min(...next))
    return (had || said.some(isWhole)) && said.every((r, i) => !!open[i]!.t.at || ((isWhole(r) || r?.at === 'not-landed') && !this.goesThere(acc, a, open[i]!.t)))
  }

  /** By what is known of it, that one may still be sent by its operator, or waits there. One of the attempt is sent no more once its operator has the last word of it (RC-32). */
  private goesThere(acc: AccountState, a: RecoveryAttempt, t: AttemptPeer | AloneSafe): boolean {
    if ('told' in t && t.told && this.word(acc, a) === 'free') return false
    return !t.at && t.stands !== null && !(t.stands && LET_GO.includes(t.stands.state))
  }

  /** What was signed for that Safe can never land any more, or its operator says that it holds nothing of it. */
  private isOver(acc: AccountState, a: RecoveryAttempt, t: AttemptTarget): boolean {
    const peer = a.peers.find((p) => p.chainId === t.chainId && same(p.safe, t.safe))
    if (peer) return !!peer.stands && (!!peer.stands.over || OVER.includes(peer.stands.state))
    const rec = this.recordOf(acc, t.chainId, a.id)
    return !rec || !!rec.stopped || rec.state === 'taken'
  }

  /** Whether the attempt says anything of a Safe on that network: one of its targets, or left out of it. */
  names(acc: AccountState, rec: RecoveryRecord, chainId: number): boolean {
    const a = this.attemptOf(acc, rec)
    return !!a && [...a.own, ...a.peers, ...a.leftOut].some((t) => t.chainId === chainId)
  }

  /** RC-32: the account is bound or split: the other operators are told, and let go of theirs. So does this one, of a request whose Safe got its owners by hand. */
  free(acc: AccountState, rec: RecoveryRecord): void {
    this.askNow(rec)
    const a = this.attemptOf(acc, rec)
    for (const p of a?.peers ?? []) delete p.told
    for (const t of a?.own ?? []) {
      const its = t.byHand ? this.recordOf(acc, t.chainId, a!.id) : undefined
      if (its) this.close(its)
    }
  }

  /** The last word there is of an attempt, for the operator that holds a request of it. */
  decisionOf(acc: AccountState | undefined): AttemptDecision {
    const a = acc?.recoveryAttempt
    return a ? (this.word(acc, a) ?? 'staging') : 'unknown'
  }

  progress(acc: AccountState, a: RecoveryAttempt): RecoveryStands {
    const last = (a.alone ?? []).filter((s, i, all) => !all.slice(i + 1).some((x) => x.chainId === s.chainId && same(x.safe, s.safe)))
    return attemptStands(a, this.slots(acc).flatMap(({ chainId, at }) => this.standsIn(chainId, at, a.id) ?? []), last.map((s) => ({ ...s, stands: this.aloneStands(acc, a, s) })))
  }

  /** How the recovery of that Safe alone is: by its record here, or by what its operator said last, of the last one that it has something of. */
  private aloneStands(acc: AccountState, a: RecoveryAttempt, s: AloneSafe): AloneSafe['stands'] {
    if (this.elsewhere(acc, s) === undefined) return this.standsIn(s.chainId, this.slot(acc, s.chainId), s.id)?.targets[0] ?? null
    const all = this.askedThere(a, s)
    const has = all.flatMap(({ t }) => ('id' in t ? [t] : [])).findLast((t) => t.stands !== null) ?? s
    const its = has.stands === null ? all : this.ofNonce(a, has)
    // What its operator says goes first until each one of that nonce has its end: that an earlier one recovered it says nothing of one that waits there.
    if (has.stands !== null && its.some(({ t }) => !t.at)) return has.stands
    if (its.some(({ t }) => t.at === 'recovered')) return doneBy(has)
    // Its operator holds nothing of any of them, and it is not known that none can land.
    if (has.stands === null && its.some(({ t }) => !t.at)) return null
    // None recovered it, by final blocks. A "done" was of one that is not there any more, or of owners that came by hand.
    return goneBy(has)
  }

  /** The account of that Safe on the operator that sends for it. Undefined when this one does. */
  private elsewhere(acc: AccountState, s: { chainId: number; safe: string }): AccountContext | null | undefined {
    return this.deps.safes(acc).elsewhere.find((x) => x.chainId === s.chainId && same(x.safe, s.safe))?.ctx
  }

  // ---- one Safe that stayed behind (RC-37) ------------------------------------------------------------------------------

  /**
   * What a request that recovers that Safe alone is signed for, as the chains say now: the owners that the home has in a final block, which
   * will be its own. Refused before the home is recovered, for a Safe that has them already, and while a recovery of it runs.
   */
  async alone(acc: AccountState, body: unknown): Promise<AloneRecovery> {
    const b = (body ?? {}) as { guardian?: unknown; target?: unknown; passkeys?: unknown }
    const guardian = addressOrNull(b.guardian) ?? refuse(400, 'BAD_REQUEST', 'the recovery file is not an address')
    const { target, owners, threshold } = await this.behind(acc, guardian, this.askedOf(acc, b.target), b.passkeys)
    return { target, owners, threshold }
  }

  private askedOf(acc: AccountState, raw: unknown): AskedAlone {
    return askedAloneOf(raw, getAddress(acc.ctx.address) as Address) ?? refuse(400, 'BAD_REQUEST', 'which one was left behind, by its network and address')
  }

  /** The Safe, what it is signed for, and the passkeys among its owners to be. `ctx`: of the operator that sends for it, when it is another one. */
  private async behind(acc: AccountState, guardian: Address, asked: AskedAlone, passkeys: unknown): Promise<AloneRecovery & { keys: { x: string; y: string }[]; ctx?: AccountContext }> {
    const a = acc.recoveryAttempt
    const home = a && this.recordOf(acc, this.deps.chainId, a.id)
    if (!home || !isHomeState(home.state)) return refuse(409, 'RECOVERY_HOME_FIRST', 'your account on Base is not recovered yet')
    const at = this.safes(acc).find((s) => s.chainId === asked.chainId && isAddressEqual(s.safe, asked.safe))
    const net = netOf(asked.chainId)
    if (!at) return refuse(409, 'RECOVERY_NOT_BEHIND', `your account has nothing on ${net} that was left behind`)
    // Of another operator: by what was handed to it, until it says that it is over or the chain does. With the home recovered for good, the attempt left all it did not recover.
    const runs = at.ctx === undefined ? this.runs(this.slot(acc, asked.chainId).guardianRecovery) : this.askedThere(a, at).some(({ t }) => ('id' in t || home.state === 'home_ready') && this.goesThere(acc, a, t))
    if (runs) return this.runsAlready(net, at.ctx === undefined ? [this.slot(acc, asked.chainId).guardianRecovery] : this.askedThere(a, at).map(({ t }) => t.stands))
    const known = parseList(passkeys ?? [], (raw) => this.keyOf(raw), MOST_OWNERS).filter((k) => k !== null)
    const s = await this.standing(acc, at, guardian)
    if (s.kind === 'unread' || (s.kind === 'left-out' && s.reason === 'unread')) return refuse(503, 'RECOVERY_READ_UNAVAILABLE', `your account on ${net} could not be read just now: nothing was sent, try again in a minute`)
    if (s.kind === 'left-out' && s.reason === 'other-guardians') return refuse(409, ...cannotStart('guardians', net))
    if (s.kind === 'left-out' && s.reason === 'another-home') return refuse(409, 'RECOVERY_OTHER_HOME', `your account on ${net} belongs with another account on Base: nothing was sent`)
    if (s.kind === 'left-out') return refuse(409, s.reason === 'no-file' ? 'RECOVERY_NOT_GUARDIAN' : 'RECOVERY_TARGET_REFUSED', s.reason === 'no-file' ? `this recovery file is not on your account on ${net}: only its owners can change it` : `your account on ${net} cannot be recovered now`)
    if (s.kind === 'refused') return refuse(409, ...cannotStart(s.why, net))
    const { kind: _kind, ...target } = s
    // Of another operator, those it said something of: it counts what it keeps too, and what never came there cannot use the limit up.
    const signed = at.ctx === undefined ? insteadOf(this.slot(acc, asked.chainId).guardianRecovery, target) : this.ofNonce(a, target).filter(({ t }) => 'stands' in t && t.stands)
    this.fewSigned(signed.length, net)
    let set: HomeOwners
    let keys: { x: string; y: string }[]
    try {
      const [base, there] = [this.deps.reader(HOME_CHAIN), this.deps.reader(asked.chainId)]
      if (!base || !there) throw new Error('that network is not read here')
      set = await homeOwners(base, acc.ctx.address, this.deps.scrub)
      if (set.owners.length > MOST_OWNERS) return refuse(409, 'RECOVERY_TARGET_REFUSED', `your account on Base has ${set.owners.length} owners, and a recovery of one account alone names ${MOST_OWNERS} at most: nothing was sent`)
      const now = await safeStands(there, target, set, this.deps.scrub)
      if (isWhole(now)) return refuse(409, 'RECOVERY_NOT_BEHIND', `your account on ${net} has the owners of your account on Base already`)
      if ('early' in now || 'pending' in now) return this.early(net)
      // The address of a passkey's owner is made of its key, so it is the same one there, and it is made with the request. Of any other
      // contract, on Base or there, nothing says that who signs with it is the same on both.
      const mine = set.owners.flatMap((o) => known.find((k) => isAddressEqual(k.address, o)) ?? [])
      if (await this.strangers(there, set.owners, mine, set.contracts)) return refuse(409, 'RECOVERY_TARGET_REFUSED', `one owner of your account on Base is a contract that is not known to be the same on ${net}: nothing was sent`)
      keys = mine.map(({ x, y }) => ({ x, y }))
    } catch (e) {
      if (e instanceof BackupOwnerRefusal) throw e
      logErr(`[guardian-recovery] ${acc.accountKey.slice(0, 8)} ${net}: what a recovery of it alone would do was not read:`, firstLine(e))
      return refuse(503, 'RECOVERY_READ_UNAVAILABLE', 'your account could not be read just now: nothing was sent, try again in a minute')
    }
    return { target, owners: set.owners, threshold: set.threshold, keys, ...(at.ctx ? { ctx: at.ctx } : {}) }
  }

  /**
   * What the person has to know of is one that waits there and is not finalized, whatever else was signed: it waits until an owner cancels it, or somebody
   * ends it. Its operator says how that Safe stands under the last one signed, which can be over while an earlier one waits: so also of one with its end.
   */
  private runsAlready(net: string, known: readonly (Pick<PeerStands, 'state' | 'held'> | RecoveryRecord | null | undefined)[]): never {
    if (known.some((r) => r?.state === 'waiting' && r.held)) return refuse(409, 'RECOVERY_PENDING', `a recovery is already waiting on ${net}`)
    return refuse(409, 'RECOVERY_NOT_BEHIND', `a recovery of your account on ${net} runs already`)
  }

  /**
   * The final block still has the one before it to come, or waiting: that it landed, or that an owner cancelled it, can be taken back. A request signed
   * on top could not land then, and what is known of that one, the owner's no too, would be gone.
   */
  private early(net: string): never {
    return refuse(503, 'RECOVERY_READ_UNAVAILABLE', `a recovery on ${net} ended a moment ago, and that is not final yet: nothing was sent, try again in a few minutes`)
  }

  /** Each of them can land until an owner closes that Safe, so none is forgotten: no more than these are signed for one nonce. */
  private fewSigned(signed: number, net: string): void {
    if (signed >= SIGNED_MOST) refuse(409, 'RECOVERY_TARGET_REFUSED', `your account on ${net} has ${signed} recoveries that this file signed, and none has landed yet: the file can sign again once one does, or once an owner of that account closes them`)
  }

  /** Whether one of those owners is a contract, by what was read of the home or on the network of the Safe, and not the signer of one of `keys`. */
  private async strangers(there: NetReader, owners: readonly Address[], keys: readonly { address: Address }[], contracts: readonly Address[] = []): Promise<boolean> {
    const others = owners.filter((o) => !keys.some((k) => isAddressEqual(k.address, o)))
    return others.some((o) => contracts.includes(o)) || (others.length > 0 && (await contractsAt(there, others, this.deps.scrub)).length > 0)
  }

  /** A passkey as the Worker names it, with the owner that it is. Null when it is none. */
  private keyOf(raw: unknown): { address: Address; x: string; y: string } | null {
    try {
      const k = parsePasskeyKey(raw)
      return k && { address: recoveryPasskeyOwner(k.x, k.y, this.deps.registry).address, x: toHex(k.x, { size: 32 }), y: toHex(k.y, { size: 32 }) }
    } catch {
      return null
    }
  }

  /**
   * It goes on, or its request can still land by itself: another one there would be a second. So it is of any that was signed for its nonce: one
   * that landed was over, and the one signed after it is not.
   */
  private runs(rec: RecoveryRecord | undefined): boolean {
    return !!rec && !rec.stopped && rec.state !== 'recovered' && !isHomeState(rec.state) && [rec, ...(rec.instead ?? [])].some((r) => !r.over)
  }

  /**
   * Starts it: what the file signed is what the chains say now, whatever the Worker or the browser was told. The answer is the whole
   * recovery, under the attempt that left this Safe behind. `free`: the account's hold; what waits on its other Safes does not stop this one.
   */
  async startAlone(acc: AccountState, body: unknown, free: () => (() => void) | null): Promise<{ attempt: string; progress: RecoveryStands }> {
    const b = (body ?? {}) as Partial<Record<keyof AloneStage | 'passkeys', unknown>>
    const { guardian, proof, nonce, issuedAt, domain, signature } = parseAlone(b)
    const asked = this.askedOf(acc, b.target)
    const said = (a: RecoveryAttempt) => ({ attempt: a.id, progress: this.progress(acc, a) })
    const account = getAddress(acc.ctx.address) as Address
    const says = (t: { guardian: Address } & AloneRecovery, at: number) => verifyAloneRecovery(proof, { domain, account, nonce, issuedAt, ...t }, at).catch((e) => refuse(400, 'RECOVERY_PROOF_REFUSED', e instanceof Error ? e.message : 'the request does not check out'))
    // Its own text again, whenever it comes: its answer was lost.
    const had = acc.recoveryAttempt?.alone?.find((s) => s.id === nonce)
    if (had) {
      await says({ guardian: had.guardian as Address, target: had as AloneRecovery['target'], ...had.to }, Date.parse(issuedAt))
      return said(acc.recoveryAttempt!)
    }
    // Before a chain is read for it.
    if (!(await signedBy(proof, guardian))) return refuse(400, 'RECOVERY_PROOF_REFUSED', 'The request was not signed by this recovery file.')
    if ([acc.recoveryAttempt, ...(acc.recoveryAttempt?.before ?? [])].some((x) => x?.id === nonce)) return refuse(409, 'RECOVERY_STALE', 'this request was used already: start again')
    const release = free()
    if (!release) return refuse(409, 'RECOVERY_BUSY', 'this account is being updated, try again later')
    try {
      const { keys, ctx, ...alone } = await this.behind(acc, guardian, asked, b.passkeys)
      await says({ guardian, ...alone }, this.now())
      const { target, owners, threshold } = alone
      const { chainId, safe, recoveryNonce } = target
      const rec = ctx ? null : await this.stageAlone(alone, { guardian, signature, challenge: nonce, keys })
      const before = acc.recoveryAttempt!.alone
      // One of another operator before it, for the same nonce, can be the one that lands, or all that it has if its answer is lost. Of ours the record has it.
      const stays = (s: AloneSafe) => s.chainId !== chainId || !same(s.safe, safe) || (!!ctx && s.recoveryNonce === recoveryNonce)
      // On disk before another operator holds it: how it stands is asked there from now on, whatever its answer was.
      this.stored(acc, () => {
        acc.recoveryAttempt!.alone = [...(before ?? []).filter(stays), { ...target, id: nonce, guardian, startedAt: new Date(this.now()).toISOString(), to: { owners, threshold } }]
        if (rec) this.putInstead(acc, this.slot(acc, chainId), rec)
      })
      this.notBefore.delete(`${acc.recoveryAttempt!.id} ${chainId}`)
      if (ctx) {
        try {
          await this.deps.peer!.recoveryAlone(ctx, { account, guardian, proof, nonce, issuedAt, domain, ...alone, signature, keys })
        } catch (e) {
          // Only a refusal of its own says that it holds nothing.
          if (!refusedByPeer(e)) return refuse(502, 'RECOVERY_UNSETTLED', `${netOf(chainId)} did not say whether it took the request: look again in a few minutes`)
          this.stored(acc, () => {
            if (before) acc.recoveryAttempt!.alone = before
            else delete acc.recoveryAttempt!.alone
          })
          return this.refusedAt(chainId, e)
        }
      }
      logErr('[alert]', `recovery of one Safe alone started by the recovery file on ${acc.accountKey.slice(0, 8)} ${shortAddress(safe)}, on ${netOf(chainId)}: its owners will be ${alone.owners.map(shortAddress).join(', ')}, those of its home; an owner that it has now can cancel until the wait ends`)
      return said(acc.recoveryAttempt!)
    } finally {
      release()
    }
  }

  /** Checked against its chain, to be kept: one Safe has no decision to wait for, so it may leave at once. */
  private async stageAlone({ target, owners, threshold }: AloneRecovery, o: { guardian: Address; signature: Hex; challenge: string; keys: { x: string; y: string }[] }): Promise<RecoveryRecord> {
    const signers = o.keys.map((k) => recoveryPasskeyOwner(BigInt(k.x), BigInt(k.y), this.deps.registry))
    const rec = await this.deps.relay(target.chainId)!.stage(target.safe, { guardian: o.guardian, to: { owners, threshold }, signers, signature: o.signature, challenge: o.challenge, target }).catch((e) => this.refusedAt(target.chainId, e))
    rec.state = 'sending'
    return rec
  }

  // ---- the operator of another chain ----------------------------------------------------------------------------------

  /**
   * Asked by the home's operator: what the account's Safe here is to a recovery by that file. With the home that it is asked for, as `stageHere` compares it:
   * a target that is refused there would be signed for and refused at each try. Nobody read what it holds.
   */
  async safeHere(acc: AccountState, body: { guardian?: unknown; account?: unknown } | null): Promise<SafeForRecovery> {
    const [guardian, account] = [addressOrNull(body?.guardian), addressOrNull(body?.account)]
    if (!guardian || !account) return refuse(400, 'BAD_REQUEST', 'the recovery file or the home is not an address')
    const at = { chainId: this.deps.chainId, safe: getAddress(acc.ctx.address) as Address }
    const home = this.deps.home(acc)
    if (!home) return { kind: 'unread', ...at }
    if (!isAddressEqual(home, account)) return { kind: 'left-out', ...at, reason: 'another-home', hasMoney: true }
    return this.deps.relay(at.chainId)!.standing(at.safe, guardian)
  }

  /** RC-22, RC-23: this operator's own part, checked against the text the file signed and against this chain, and stored. Nothing is sent. */
  async stageHere(acc: AccountState, body: unknown, free: () => Promise<(() => void) | null>): Promise<{ attempt: string }> {
    const b = (body ?? {}) as Partial<Record<keyof StageBody, unknown>>
    const ask = parseAsk(b, this.deps.registry)
    const request = parseRequest(b.request)
    const account = addressOrNull(b.account) ?? refuse(400, 'BAD_REQUEST', 'the request is not complete')
    const [targets, leftOut] = [parseList(b.targets, parseNamed), parseList(b.leftOut, parseNamed)]
    const safe = getAddress(acc.ctx.address) as Address
    const mine = targets.find((t) => t.chainId === this.deps.chainId && isAddressEqual(t.safe, safe))
    const home = this.deps.home(acc)
    if (!home || !isAddressEqual(home, account)) return refuse(409, 'RECOVERY_PROOF_REFUSED', 'the request does not name the home of this account')
    if (!mine || request.chainId !== this.deps.chainId || !isAddressEqual(request.safe, safe)) return refuse(409, 'RECOVERY_PROOF_REFUSED', 'the request does not name the Safe of this account here')
    await verifyEveryRecovery(ask.proof, { ...ask, account, targets, leftOut }, this.now()).catch((e) => refuse(400, 'RECOVERY_PROOF_REFUSED', e instanceof Error ? e.message : 'the request does not check out'))
    // The same message again: its answer was lost.
    const had = acc.guardianRecovery
    if (had?.challenge === ask.nonce && had.state === 'staged' && same(had.owner, ask.newOwner) && same(had.guardian, ask.guardian)) return { attempt: ask.nonce }
    const release = await free()
    if (!release) return refuse(409, 'RECOVERY_BUSY', BUSY)
    try {
      const relay = this.deps.relay(this.deps.chainId)!
      const now = await relay.standing(safe, ask.guardian)
      if (now.kind === 'unread') return refuse(503, 'RECOVERY_READ_UNAVAILABLE', 'the account could not be read just now')
      if (now.kind !== 'target' || now.waitSeconds !== mine.waitSeconds) return refuse(409, 'RECOVERY_STALE', 'the account changed since this was signed, start again')
      const rec = await relay.stage(safe, { guardian: ask.guardian, to: ask.newOwner, signers: [ask.owner], signature: request.signature, challenge: ask.nonce, target: request })
      rec.home = account
      this.stillUnsent(acc)
      this.stored(acc, () => this.put(acc, acc, rec))
      return { attempt: ask.nonce }
    } finally {
      release()
    }
  }

  /** RC-37, on the operator of that Safe: the text that the file signed names it, its owners to be and nothing else, and its chain takes the request. */
  async aloneHere(acc: AccountState, body: unknown, free: () => (() => void) | null): Promise<{ attempt: string }> {
    const b = (body ?? {}) as Partial<Record<keyof AloneStage, unknown>>
    const { guardian, proof, nonce, issuedAt, domain, signature } = parseAlone(b)
    const account = addressOrNull(b.account) ?? refuse(400, 'BAD_REQUEST', 'the request is not complete')
    const safe = getAddress(acc.ctx.address) as Address
    const alone = aloneRecoveryOf(b, { chainId: this.deps.chainId, safe })
    const keys = parseList(b.keys, (raw) => this.keyOf(raw) ?? refuse(400, 'RECOVERY_BAD_PASSKEY', 'a passkey of the account cannot sign for a Safe'), MOST_OWNERS)
    const home = this.deps.home(acc)
    if (!alone || !home || !isAddressEqual(home, account)) return refuse(409, 'RECOVERY_PROOF_REFUSED', 'the request does not name the Safe of this account here')
    if (keys.some((k) => !alone.owners.some((o) => isAddressEqual(k.address, o)))) return refuse(409, 'RECOVERY_PROOF_REFUSED', 'a passkey that came with the request is none of its owners')
    await verifyAloneRecovery(proof, { domain, account, guardian, nonce, issuedAt, ...alone }, this.now()).catch((e) => refuse(400, 'RECOVERY_PROOF_REFUSED', e instanceof Error ? e.message : 'the request does not check out'))
    if (acc.guardianRecovery?.challenge === nonce) return { attempt: nonce }
    const release = free()
    if (!release) return refuse(409, 'RECOVERY_BUSY', 'this account is being updated, try again later')
    try {
      if (this.runs(acc.guardianRecovery)) return this.runsAlready(netOf(this.deps.chainId), [acc.guardianRecovery])
      const now = await this.deps.relay(this.deps.chainId)!.standing(safe, guardian)
      if (now.kind === 'unread') return refuse(503, 'RECOVERY_READ_UNAVAILABLE', 'the account could not be read just now')
      if (now.kind !== 'target') return refuse(409, 'RECOVERY_STALE', 'the account changed since this was signed, start again')
      this.fewSigned(insteadOf(acc.guardianRecovery, now).length, netOf(this.deps.chainId))
      // The home's operator asked the same of both chains, and what it says of them decides nothing here.
      const strange = async (chainId: number) => {
        const net = this.deps.reader(chainId)
        if (!net) throw new Error(`${netOf(chainId)} is not read here`)
        return this.strangers(net, alone.owners, keys)
      }
      const here = () => {
        const net = this.deps.reader(this.deps.chainId)
        return net ? safeStands(net, alone.target, alone, this.deps.scrub) : Promise.reject(new Error('this network is not read here'))
      }
      const [last, ...others] = await Promise.all([here(), strange(this.deps.chainId), strange(HOME_CHAIN)]).catch((e) => {
        logErr(`[guardian-recovery] ${acc.accountKey.slice(0, 8)} ${netOf(this.deps.chainId)}: whether the owners it would have are contracts, or what its final block says, was not read:`, (this.deps.scrub ?? String)(firstLine(e)))
        return refuse(503, 'RECOVERY_READ_UNAVAILABLE', 'the account could not be read just now')
      })
      if (others.some(Boolean)) return refuse(409, 'RECOVERY_TARGET_REFUSED', 'one of its owners is a contract, here or on Base, that is not known to be the same on both')
      if ('early' in last || 'pending' in last) return this.early(netOf(this.deps.chainId))
      const rec = await this.stageAlone(alone, { guardian, signature, challenge: nonce, keys })
      rec.home = account
      this.stored(acc, () => this.putInstead(acc, acc, rec))
      return { attempt: nonce }
    } finally {
      release()
    }
  }

  /**
   * The home's operator says what it decided; answered once that is on disk here. Under the account's hold, which a send has from its
   * checks to its receipt: neither happens in the middle of the other. Refused while something has it, and told again in a minute.
   */
  async decideHere(acc: AccountState, body: { attempt?: unknown; decision?: unknown } | null): Promise<{ attempt: string; has: 'has-it' | 'unknown' }> {
    const decision = WORDS.find((w) => w === body?.decision)
    if (!decision || typeof body?.attempt !== 'string') return refuse(400, 'BAD_REQUEST', `which attempt, and ${WORDS.join(', ')}`)
    const release = this.deps.hold(acc.accountKey)
    if (!release) return refuse(409, 'RECOVERY_BUSY', 'a request of this account is being sent right now, tell it again in a minute')
    try {
      return { attempt: body.attempt, has: this.decided(acc, body.attempt, decision) }
    } finally {
      release()
    }
  }

  private decided(acc: AccountState, attempt: string, decision: AttemptWord): 'has-it' | 'unknown' {
    const rec = [acc.guardianRecovery, acc.guardianRecoveryDone].find((r) => r?.challenge === attempt)
    if (!rec) return 'unknown'
    if (rec !== acc.guardianRecovery || (decision === 'free' ? rec.free : rec.over || (decision !== 'end' && rec.state !== 'staged'))) return 'has-it'
    this.stored(acc, () => {
      const now = acc.guardianRecovery!
      if (decision === 'send') now.state = 'sending'
      else if (decision !== 'free') this.close(now)
      else {
        now.free = true
        this.notBefore.delete(attempt)
        if (now.state === 'recovered') Object.assign(now, { state: 'bound', told: 'bound' })
        // Left behind: nothing more of it is sent nor finalized from here.
        else if (!now.over) this.close(now)
      }
    })
    return 'has-it'
  }

  standsHere(acc: AccountState, body: { attempt?: unknown } | null): PeerStands | null {
    if (typeof body?.attempt !== 'string') return null
    const said = this.standsIn(this.deps.chainId, acc, body.attempt)?.targets[0]
    if (!said) return null
    const rec = this.recordOf(acc, this.deps.chainId, body.attempt)
    // One Safe alone that its home put over goes on once it waits and the home is again as it was signed for.
    const over = rec && (rec.to ? closedForGood(rec) : !!rec.over)
    return { ...said, ...(over ? { over: true } : {}), ...(said.state === 'left-behind' && rec?.kept ? { kept: true } : {}), ...(rec && (rec.state === 'recovered' || isHomeState(rec.state)) ? { final: true } : {}) }
  }

  /** How the request of an attempt stands on one network, also once it ended there. */
  private standsIn(chainId: number, at: RecoverySlot, attempt: string): RecoveryStands | null {
    const rec = [at.guardianRecovery, at.guardianRecoveryDone].find((r) => r?.challenge === attempt)
    if (rec) return recoveryStands(rec, this.deps.wait(chainId, rec.module), this.now())
    const ended = at.guardianRecoveryEnded
    return ended?.challenge === attempt ? endedStands(ended, this.deps.wait(chainId, ended.module)) : null
  }

  // ---- each pass ------------------------------------------------------------------------------------------------------

  /** Whether there is anything to do for this account besides following what is on chain. */
  wants(acc: AccountState): boolean {
    const a = acc.recoveryAttempt
    return (!!a && (!a.decision || a.peers.some((p) => !p.told) || this.goesOn(acc, a) || this.asks(acc, a).length > 0 || this.asksAlone(acc, a).length > 0)) || this.slots(acc).some(({ at }) => !!at.guardianRecovery?.kept)
  }

  /** Its finalize was seen, final or not yet: from there on nothing of the others ends the attempt (RC-27). */
  private homeIsDone(acc: AccountState, a: RecoveryAttempt): boolean {
    const home = this.recordOf(acc, this.deps.chainId, a.id)
    return !!home && (home.state === 'done' || isHomeState(home.state))
  }

  /** What was decided to be sent, and may have to be, held or not: until it ended, or the account is bound or split. */
  private goesOn(acc: AccountState, a: RecoveryAttempt): boolean {
    return a.decision === 'send' && (this.word(acc, a) ?? 'send') === 'send'
  }

  /**
   * The Safes whose operator can still say something new of them, also once the attempt ended or was dropped: whoever has the file can send what it
   * signed until that can land no more, and what waits there can be cancelled. Once the account is bound or split, only of one that has its owners by hand.
   * One that is done is its last word only by a final block: until then a reorganisation can take that away, and it waits again.
   */
  private asks(acc: AccountState, a: RecoveryAttempt): AttemptPeer[] {
    if (!a.decision) return []
    const free = this.word(acc, a) === 'free'
    const ends = free || !!a.ended || a.decision === 'drop'
    const isLast = (s: PeerStands) => OVER.includes(s.state) || (ends && s.state === 'done' && !!s.final)
    return a.peers.filter((p) => p.told && (!free || p.byHand) && (!p.stands || !!p.stands.kept || !isLast(p.stands)))
  }

  /**
   * The same, of those that are recovered alone. One that is done there can still be undone, until final blocks of its chain say what became of each one
   * of its nonce: there is nothing more to hear of any of them then.
   */
  private asksAlone(acc: AccountState, a: RecoveryAttempt): AloneSafe[] {
    const known = (s: AloneSafe) => this.ofNonce(a, s).every(({ t }) => t.at)
    // One that it says it has nothing of can still be on its way there, while its text is good.
    return (a.alone ?? []).filter((s) => this.elsewhere(acc, s) && !known(s) && (s.stands === null ? this.now() - Date.parse(s.startedAt) < ID_KEPT_MS : !s.stands || !!s.stands.kept || !OVER.includes(s.stands.state)))
  }

  /** An owner stops one there, or tries: what its operator has to say can be new, so the next pass asks for it, however seldom it was asked until now. */
  askAgain(acc: AccountState, chainId: number): void {
    const a = acc.recoveryAttempt
    for (const { id } of a ? [a, ...(a.alone ?? [])] : []) for (const m of [this.notBefore, this.unread]) m.delete(`${id} asked ${chainId}`)
  }

  /** One that nobody sends any more can land still, and may never: its operator is asked for it less and less often, and every `HOME_AGAIN_MOST_MS` in the end. */
  private askedAgain(id: string, chainId: number): boolean {
    return this.now() >= (this.notBefore.get(`${id} asked ${chainId}`) ?? 0)
  }

  /**
   * One pass for one account, under its hold: what is over by its chain, the decision told or asked for, then what may leave. In that order, so that
   * nobody is told to send in the pass that finds the end. A failure of one step leaves the rest for the next pass.
   */
  async run(acc: AccountState): Promise<void> {
    this.storeAgain(acc)
    if (!this.wants(acc)) return
    const release = this.deps.hold(acc.accountKey)
    if (!release) return
    try {
      const a = acc.recoveryAttempt
      // `start` holds the account while it decides: with none here, the process that ran it is gone, and nothing was sent.
      if (a && !a.decision) {
        this.decide(acc, a, 'drop')
        logErr('[alert]', `recovery on ${acc.accountKey.slice(0, 8)} ${shortAddress(acc.ctx.address)}: it stopped before every network had its request, so it was dropped and nothing was sent; the file can ask again`)
      }
      await this.dropKept(acc)
      const at = acc.recoveryAttempt
      if (!at) return await this.askHome(acc)
      const ended = at.ended
      const all = await this.settle(acc, at)
      await this.askPeers(acc, at)
      // By its place on the account each time. An owner's cancel and what the chain shows are written with no hold: one that is not on disk leaves a
      // copy of what is, and the object from before says that it ended, which nobody is told.
      const now = acc.recoveryAttempt
      // That the others were told was said of the one before the awaits, and of no other.
      if (now && this.goesOn(acc, now)) await this.follow(acc, now, now === at && all)
      for (const { chainId, safe, id } of acc.recoveryAttempt?.alone ?? []) if (this.elsewhere(acc, { chainId, safe }) === undefined) await this.push(acc, this.recordOf(acc, chainId, id))
      if (acc.recoveryAttempt) await this.endsThere(acc, acc.recoveryAttempt)
      // What this pass found over is told in it.
      const last = acc.recoveryAttempt
      if (last?.ended && !ended) await this.settle(acc, last)
    } finally {
      release()
    }
  }

  /** This operator's request of an attempt on one of its networks, also once another recovery there came after it. */
  private recordOf(acc: AccountState, chainId: number, attempt: string): RecoveryRecord | undefined {
    const at = this.slot(acc, chainId)
    return [at.guardianRecovery, at.guardianRecoveryDone].find((r) => r?.challenge === attempt)
  }

  /** RC-27: the networks where it can never be recovered by this attempt any more: one of them ends it for all. None once the home is recovered: it is left behind then, and the others go on. */
  private over(acc: AccountState, a: RecoveryAttempt): AttemptTarget[] {
    return this.homeIsDone(acc, a) ? [] : [...a.own, ...a.peers].filter((t) => this.isOver(acc, a, t))
  }

  /** How the requests that other operators hold are, by their word: for the person who looks, and to end an attempt sooner. */
  private async askPeers(acc: AccountState, a: RecoveryAttempt): Promise<void> {
    // When each is asked again is for here alone: one whose time has not come is still followed.
    const all = [...this.asks(acc, a).map((p) => [p, a.id] as const), ...this.asksAlone(acc, a).map((s) => [s, s.id] as const)].filter(([p, id]) => this.askedAgain(id, p.chainId))
    const known = () => JSON.stringify(all.map(([p]) => p.stands))
    const had = known()
    for (const [p, id] of all) {
      const ctx = this.elsewhere(acc, p)
      if (!ctx) continue
      const said = await this.deps.peer!.recoveryStands(ctx, id).catch((e: unknown) => (logErr(`[guardian-recovery] ${acc.accountKey.slice(0, 8)} ${netOf(p.chainId)} did not say how its request is:`, firstLine(e)), undefined))
      if (acc.recoveryAttempt !== a) return
      // Null is nothing of it any more: ops released it there. With no answer it is as it was, and one that is asked seldom is still asked seldom.
      if (said !== undefined) p.stands = said ?? ('id' in p ? null : { chainId: p.chainId, safe: p.safe, state: 'left-behind', executeAfter: null, waitSeconds: p.waitSeconds })
      const last = `${id} asked ${p.chainId}`
      if (p.stands?.kept || p.stands?.state === 'open') this.notBefore.set(last, this.now() + this.longer(last) - KEPT_RETRY_MS)
      else (this.notBefore.delete(last), this.unread.delete(last))
    }
    if (known() !== had) this.deps.save(acc)
  }

  /**
   * One that its operator says is done: its chain is read until final blocks say what became of each one of its nonce, whatever became of the other
   * Safes, and then it is not asked of any more. The one that landed can be another of them. When it is read again is one time for this and for
   * `recoveredThere`, that asks if any of all of them recovered it.
   */
  private async endsThere(acc: AccountState, a: RecoveryAttempt): Promise<void> {
    for (const s of this.asksAlone(acc, a)) {
      const id = `${a.id} ${s.chainId}`
      if (s.stands?.state !== 'done' || this.now() < (this.notBefore.get(id) ?? 0)) continue
      const open = this.ofNonce(a, s).filter(({ t }) => !t.at)
      const said = await Promise.all(open.map(({ t, to }) => this.endOn(acc, a, t, to)))
      if (acc.recoveryAttempt !== a) return
      const wait = said.includes(null) ? this.longer(id) : NOT_THERE_AGAIN_MS
      if (!said.includes(null)) this.unread.delete(id)
      this.notBefore.set(id, this.now() + (open.every(({ t }) => t.at) ? 0 : wait))
      if (open.some(({ t }) => t.at)) this.deps.save(acc)
    }
  }

  /** The home's operator, once it decided to send: the Safe on Ethereum, then the home when every other operator has the decision (RC-23). */
  private async follow(acc: AccountState, a: RecoveryAttempt, told: boolean): Promise<void> {
    const over = this.over(acc, a)
    if (over.length) return this.endAttempt(acc, a, isOver(over))
    // What leaves, leaves from the next pass on, when the others were told.
    if (this.held(acc)) return this.heldBy(acc, a)
    const [home, ...others] = a.own
    for (const t of others) await this.push(acc, this.recordOf(acc, t.chainId, a.id))
    if (told) await this.push(acc, this.recordOf(acc, home!.chainId, a.id))
  }

  /**
   * An operator that is not the home's: with no message for a minute it asks, and does what the answer says. It asks again before each time it
   * sends, because the message that the attempt ended may never have come (RC-27): only `send` lets it leave, and no answer changes nothing.
   */
  private async askHome(acc: AccountState): Promise<void> {
    const rec = acc.guardianRecovery
    if (!rec?.challenge || !rec.kept) return
    // RC-37: no attempt has it, and nothing is decided of it: the chain of the home says if it goes on.
    if (rec.to) return this.push(acc, rec)
    const age = this.now() - Date.parse(rec.requestedAt)
    if (rec.state === 'staged' ? age < STAGED_ASK_MS : !this.due(acc, rec)) return
    const tag = `${acc.accountKey.slice(0, 8)} ${shortAddress(rec.safe)} chain ${rec.chainId}`
    let said: AttemptDecision
    try {
      if (!this.deps.askHome) throw new Error('no operator of the home to ask (MAMORU_PEER_OPERATORS)')
      said = await this.deps.askHome(rec.challenge)
    } catch (e) {
      if (age >= STAGED_LATE_MS && !rec.unheard) {
        rec.unheard = true
        this.deps.save(acc)
        logErr('[alert]', `recovery request for ${tag}: kept for ${STAGED_LATE_MS / 60_000} min and not sent, the home's operator does not say what it decided (${firstLine(e)}); the account stays locked, asked again every minute`)
      } else console.log(`[guardian-recovery] ${tag} the home's operator does not say what it decided: ${firstLine(e)}`)
      return
    }
    if (said === 'staging') return
    if (rec.state === 'staged' || said !== 'send') console.log(`[guardian-recovery] ${tag} the home's operator was asked: ${said}`)
    // Of one that was told to go, anything but that is its end: the home has another attempt since, or none.
    this.decided(acc, rec.challenge, said === 'send' || said === 'free' ? said : 'end')
    await this.push(acc, acc.guardianRecovery)
  }

  /** It may be tried now. */
  private due(acc: AccountState, rec: RecoveryRecord): boolean {
    return !!rec.kept && !rec.over && !replaced(rec) && (rec.state === 'staged' || rec.state === 'sending') && (rec.reverts?.n ?? 0) < KEPT_REVERTS_MOST && !(rec.tryAt && Date.parse(rec.tryAt) > this.now()) && this.deps.sends(acc)
  }

  /** Sends a request that may leave and did not, or whose transaction is nowhere. Nothing while the flag is off (RC-50). */
  private async push(acc: AccountState, rec: RecoveryRecord | undefined): Promise<void> {
    if (!rec || !this.due(acc, rec)) return
    const relay = this.deps.relay(rec.chainId)
    if (!relay || (rec.to && !(await this.aloneMay(acc, rec, true)))) return
    const tag = `${acc.accountKey.slice(0, 8)} ${shortAddress(rec.safe)} on ${netOf(rec.chainId)}`
    const tries = (rec.tries ?? 0) + 1
    rec.tries = tries
    rec.tryAt = new Date(this.now() + Math.min(KEPT_RETRY_MS * 2 ** (tries - 1), KEPT_RETRY_MOST_MS)).toISOString()
    // Asked again when it is signed: what ended meanwhile does not leave.
    const step = await relay.sendKept(rec, () => {
      if (this.slot(acc, rec.chainId).guardianRecovery !== rec || rec.over || this.held(acc)) throw new Error('it ended, or is held, since the chain was read')
      this.deps.save(acc)
    })
    // What became of a record that is a copy by now, or gone, is found again by the next try.
    if (this.slot(acc, rec.chainId).guardianRecovery !== rec) return
    // Followed from here on, whoever sent it.
    if (step.kind === 'there') rec.state = 'sending'
    if (step.kind === 'reverted') {
      const n = (rec.reverts?.n ?? 0) + 1
      rec.reverts = { n, last: step.hash }
      const stays = n >= KEPT_REVERTS_MOST
      // The nonce is unspent, so what the file signed is still good: the record and the lock stay, and a person looks at it.
      if (stays) rec.reported = 'reverted'
      logErr(n === 1 || stays ? '[alert]' : '[guardian-recovery]', `recovery request for ${tag}: its transaction ${shortAddress(step.hash)} was mined and reverted${stays ? `, ${n} times now: it is not sent again by itself, and the account stays locked until ops looks (release it, or find why)` : `, tried again after ${rec.tryAt}`}`)
    } else if (step.kind === 'later') logErr(tries === KEPT_TRIES_TOLD ? '[alert]' : '[guardian-recovery]', `recovery request for ${tag}: it did not leave in ${tries} tries, tried again after ${rec.tryAt}: ${step.why}`)
    else console.log(`[guardian-recovery] ${tag}: its request ${step.kind === 'sent' ? 'was sent' : 'is on its way'}`)
    this.deps.save(acc)
  }

  /**
   * What was kept goes once it is final that it cannot land any more: a reorg can no longer ask for it again. One that never landed is over
   * with it, and its Safe free (RC-28); so is one of an attempt that ended and that nobody sent (RC-27). The one way out of here for a
   * record with nothing on chain, also while the flag is off (RC-50).
   */
  private async dropKept(acc: AccountState): Promise<void> {
    for (const { chainId } of this.slots(acc)) {
      const rec = this.slot(acc, chainId).guardianRecovery
      if (!rec?.kept) continue
      const tag = `${acc.accountKey.slice(0, 8)} ${shortAddress(rec.safe)} on ${netOf(chainId)}`
      const over = await this.deps.relay(chainId)?.keptOver(rec).catch((e: unknown) => void console.log(`[guardian-recovery] ${tag}: whether its request can still land is not known: ${firstLine(e)}`))
      // Its place is read again too: a write that failed meanwhile left a copy of both.
      const at = this.slot(acc, chainId)
      if (!over || at.guardianRecovery !== rec) continue
      // An owner's close holds no lock, and can have gone out while the providers were asked: what the file signed is public from then on.
      if (over === 'unsent' && hasLeft(rec)) continue
      const never = over !== 'unsent' && over !== 'landed' && (rec.state === 'staged' || rec.state === 'sending')
      let said = () => {}
      this.stored(acc, () => {
        // RC-28 (otto/mamoru#648): the Safe is free and the nonce unspent, so what was signed is good while the file recovers that Safe, or once it does again.
        if (over === 'unsent' || (never && over === 'not-guardian')) keepFor(acc, rec)
        if (over === 'unsent') return this.deps.end(at)
        delete rec.kept
        delete rec.instead
        if (over === 'landed') {
          rec.onChain = true
          if (rec.state === 'staged') rec.state = 'sending'
        } else if (never) {
          rec.stopped = over
          said = this.overWith(acc, rec)
        }
      })
      if (over === 'unsent') console.log(`[guardian-recovery] ${tag}: its attempt ended and nobody sent its request: the Safe is free of it`)
      else if (never) logErr('[alert]', `recovery request for ${tag}: never landed and is not tried again: ${over === 'spent' ? 'something else used the nonce it was signed with' : `the file ${shortAddress(rec.guardian)} is no longer a guardian there`}`)
      said()
    }
  }
}
