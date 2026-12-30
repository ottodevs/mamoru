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
import { getAddress, isAddressEqual, recoverMessageAddress, toHex, type Hex } from 'viem'
import type { AccountContext, Address } from '@mamoru/domain'
import type { Registry } from '@mamoru/registry'
import { metricsSignature } from '@mamoru/operator-auth'
import { RECOVERY_MODULE } from '@mamoru/account/guardian'
import { SAFE_NETWORKS, type SafeChainId } from '@mamoru/account/guardian/every-safe'
import { addressOrNull, parsePasskeyKey, recoveryPasskeyOwner } from '@mamoru/account/guardian/recovery'
import { aloneRecoveryOf, askedAloneOf, sameOwnerSet, verifyAloneRecovery, type AloneRecovery, type AskedAlone } from '@mamoru/account/guardian/recovery-alone'
import { verifyEveryRecovery, type EveryRecoveryText, type RecoveryLeftOut, type RecoveryTarget, type RecoveryTargets } from '@mamoru/account/guardian/recovery-every'
import type { PasskeyOwner } from '@mamoru/account/passkey-owner'
import { BackupOwnerRefusal } from './backup-owner.ts'
import { hasLeft, isHomeState, type GuardianRecoveryRelay, type HomeState, type RecoveryRecord, type SafeForRecovery } from './guardian-recovery.ts'
import { contractsAt, homeOwners, safeStands, type AskedSafe, type HomeOwners, type NetReader, type SafeStands } from './recovery-ready.ts'
import { attemptStands, endedStands, recoveryStands, type RecoveryStands } from './recovery-progress.ts'
import { logErr, shortAddress } from './metrics.ts'
import type { AccountState, RecoverySlot } from './state.ts'

/** What the home's operator says of an attempt when it is asked: what the others are told, or `staging`: nothing yet. `unknown`: it has no such attempt, so nothing of it is sent. */
export type AttemptDecision = AttemptWord | 'staging' | 'unknown'

/** What the others are told: the decision, and later that the attempt is over (RC-27), or that the account is bound or split (RC-32). */
export type AttemptWord = 'send' | 'drop' | 'end' | 'free'
const WORDS: readonly AttemptWord[] = ['send', 'drop', 'end', 'free']

/** `module`, `recoveryNonce`: what the file signed for it. */
export type AttemptTarget = { chainId: SafeChainId; safe: string; waitSeconds: number; module: string; recoveryNonce: string }
/** A target that another operator sends for. */
export type AttemptPeer = AttemptTarget & {
  /** It answered that it has the last word there is for it. */
  told?: true
  /** What it said last of its request, for the person who looks. Nothing is sent because of it. */
  stands?: RecoveryStands['targets'][number]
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
  /** RC-37: the Safes that the file recovers alone since, each by the last request of its own. */
  alone?: AloneSafe[]
}

/** `id`: of the challenge that request came with. `stands`: what the operator that holds it said last. */
export type AloneSafe = { chainId: SafeChainId; safe: string; waitSeconds: number; id: string; stands?: RecoveryStands['targets'][number] }

/** How long a stored request waits for the decision before its operator asks for it. */
export const STAGED_ASK_MS = 60_000
/** The pause before a kept request is tried again: twice as long each time, up to an hour. */
export const KEPT_RETRY_MS = 60_000
export const KEPT_RETRY_MOST_MS = 60 * 60_000
/** A request that no decision came for in this long is reported, once. */
export const STAGED_LATE_MS = 30 * 60_000
/** A kept request that did not leave after this many tries, about half an hour, is reported, once. */
export const KEPT_TRIES_TOLD = 5

/** The chains are read again this long after they said that the time of a request is not over, or sooner when it is. */
export const READY_AGAIN_MS = 60 * 60_000
/** That the home changed since the file signed for one Safe alone is told again after this long. */
export const LOST_AGAIN_MS = 24 * 60 * 60_000

/** The same, after they said that a request is not there yet, or that the home is not recovered. */
export const NOT_THERE_AGAIN_MS = 5 * 60_000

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
  recoverySafe(ctx: AccountContext, guardian: Address): Promise<SafeForRecovery>
  recoveryStage(ctx: AccountContext, body: StageBody): Promise<void>
  /** RC-37. It sends it by itself once it has it on disk. */
  recoveryAlone(ctx: AccountContext, body: AloneStage): Promise<void>
  /** Resolves once it has it on disk: the decision, or that the attempt ended. `unknown`: it holds nothing of that attempt. */
  recoveryDecide(ctx: AccountContext, attempt: string, decision: AttemptWord): Promise<'has-it' | 'unknown'>
  recoveryStands(ctx: AccountContext, attempt: string): Promise<RecoveryStands['targets'][number] | null>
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
/** A Safe that this attempt does not recover any more, by what its operator says of it. */
const OVER: readonly RecoveryStands['targets'][number]['state'][] = ['left-behind', 'cancelled', 'taken']
const HOME_CHAIN = 8453
const netOf = (chainId: number) => SAFE_NETWORKS[chainId as SafeChainId] ?? `chain ${chainId}`
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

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
  if (!safe || !module || typeof r.chainId !== 'number' || !(r.chainId in SAFE_NETWORKS) || typeof r.recoveryNonce !== 'string' || !/^[0-9]{1,30}$/.test(r.recoveryNonce) || typeof r.signature !== 'string') return refuse(400, 'BAD_REQUEST', 'a request is not complete')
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

const parseList = <T>(raw: unknown, one: (x: unknown) => T): T[] => (Array.isArray(raw) && raw.length <= 8 ? raw.map(one) : refuse(400, 'BAD_REQUEST', 'the request is not complete'))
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
   * read, and while one that holds the file cannot be recovered: that network is named.
   */
  async targets(acc: AccountState, guardian: Address): Promise<RecoveryTargets> {
    const [home, ...rest] = await Promise.all(this.safes(acc).map((s) => this.standing(acc, s, guardian)))
    const all = [home!, ...rest]
    for (const s of all) {
      if (s.kind === 'unread') return refuse(503, 'RECOVERY_READ_UNAVAILABLE', `your account on ${netOf(s.chainId)} could not be read just now: nothing was sent, try again in a minute`)
    }
    if (home!.kind === 'left-out') return refuse(409, 'RECOVERY_NOT_GUARDIAN', 'this recovery file cannot recover this account')
    for (const s of all) {
      if (s.kind === 'refused') return refuse(409, s.why === 'waits' ? 'RECOVERY_PENDING' : 'RECOVERY_TARGET_REFUSED', s.why === 'waits' ? `a recovery is already waiting on ${netOf(s.chainId)}` : `your account on ${netOf(s.chainId)} has another recovery method beside this file: nothing was sent`)
    }
    return {
      targets: all.flatMap((s) => (s.kind === 'target' ? [{ chainId: s.chainId, safe: s.safe, module: s.module, waitSeconds: s.waitSeconds, recoveryNonce: s.recoveryNonce }] : [])),
      leftOut: all.flatMap((s) => (s.kind === 'left-out' ? [{ chainId: s.chainId, safe: s.safe, reason: s.reason, hasMoney: s.hasMoney }] : [])),
    }
  }

  /** Every Safe of the account that a recovery is about, the home first. `ctx`: of one that another operator sends for, null when it cannot be asked. */
  private safes(acc: AccountState): { chainId: SafeChainId; safe: Address; ctx?: AccountContext | null }[] {
    const { own, elsewhere } = this.deps.safes(acc)
    return [...own, ...elsewhere]
  }

  /** What one of them is to a recovery by that file, by its own chain. */
  private async standing(acc: AccountState, s: { chainId: SafeChainId; safe: Address; ctx?: AccountContext | null }, guardian: Address): Promise<SafeForRecovery> {
    const unread: SafeForRecovery = { kind: 'unread', chainId: s.chainId, safe: s.safe }
    if (s.ctx === undefined) return (await this.deps.relay(s.chainId)?.standing(s.safe, guardian)) ?? unread
    if (!s.ctx || !this.deps.peer) return unread
    try {
      const said = await this.deps.peer.recoverySafe(s.ctx, guardian)
      // About this Safe, or it says nothing of it.
      return said.chainId === s.chainId && isAddressEqual(said.safe, s.safe) ? said : unread
    } catch (e) {
      console.error(`[guardian-recovery] ${acc.accountKey.slice(0, 8)} ${netOf(s.chainId)} was not read:`, firstLine(e))
      return unread
    }
  }

  /** The attempt that runs for this file and this passkey: asking again for it is the same one. */
  private async running(acc: AccountState, ask: Ask): Promise<RecoveryAttempt | null> {
    const a = acc.recoveryAttempt
    if (!a || a.ended || a.decision === 'drop' || !same(a.guardian, ask.guardian) || !same(a.owner, ask.newOwner)) return null
    if (!this.slots(acc).some(({ at }) => at.guardianRecovery?.challenge === a.id)) return null
    const { message, signature } = ask.proof
    const signer = typeof message === 'string' && typeof signature === 'string' ? await recoverMessageAddress({ message, signature: signature as Hex }).catch(() => null) : null
    return signer && isAddressEqual(signer, ask.guardian) ? a : null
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
    if (!release) return refuse(409, 'RECOVERY_BUSY', 'this account is being updated or a recovery already waits, try again later')
    try {
      // What an attempt before this one left with another operator is dropped there first, or that one would refuse this.
      const before = acc.recoveryAttempt
      if (before?.peers.some((p) => !p.told) && !(await this.settle(acc, before))) return refuse(409, 'RECOVERY_BUSY', 'the last try is still being taken back on another network: try again in a minute')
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
      }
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

  /** What `change` does is on disk, or it did not happen. */
  private stored(acc: AccountState, change: () => void): void {
    const had = structuredClone({ recoveryAttempt: acc.recoveryAttempt, guardianRecovery: acc.guardianRecovery, guardianRecoveryDone: acc.guardianRecoveryDone, recoveryElsewhere: acc.recoveryElsewhere, filesHad: acc.filesHad })
    change()
    try {
      this.deps.save(acc)
    } catch (e) {
      for (const [k, v] of Object.entries(had)) {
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
    if (at.guardianRecovery?.state === 'bound' || at.guardianRecovery?.state === 'split') at.guardianRecoveryDone = at.guardianRecovery
    at.guardianRecovery = rec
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
  private close(rec: RecoveryRecord): void {
    rec.over = new Date(this.now()).toISOString()
    if (rec.state === 'staged') rec.state = 'sending'
  }

  /** The last word there is of an attempt. */
  private word(acc: AccountState, a: RecoveryAttempt): AttemptWord | undefined {
    if (a.decision !== 'send') return a.decision
    const home = this.recordOf(acc, this.deps.chainId, a.id)?.state
    return home === 'bound' || home === 'split' ? 'free' : a.ended ? 'end' : 'send'
  }

  /** Tells the other operators the last word there is; true once every one of them has it. */
  private async settle(acc: AccountState, a: RecoveryAttempt): Promise<boolean> {
    const elsewhere = this.deps.safes(acc).elsewhere
    const word = this.word(acc, a)
    if (!word) return false
    for (const p of a.peers) {
      if (p.told) continue
      const ctx = elsewhere.find((s) => s.chainId === p.chainId && same(s.safe, p.safe))?.ctx
      const tag = `${acc.accountKey.slice(0, 8)} ${netOf(p.chainId)}`
      try {
        if (!ctx || !this.deps.peer) throw new Error('its operator cannot be asked')
        const said = await this.deps.peer.recoveryDecide(ctx, a.id, word)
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

  /** RC-27: nothing more is sent for the attempt, here or by the others, who are told. */
  private endAttempt(acc: AccountState, a: RecoveryAttempt, why: string): void {
    a.ended = why
    for (const p of a.peers) delete p.told
    for (const { at } of this.slots(acc)) if (at.guardianRecovery?.challenge === a.id) this.close(at.guardianRecovery)
    this.deps.save(acc)
    logErr('[alert]', `recovery on ${acc.accountKey.slice(0, 8)} ${shortAddress(acc.ctx.address)} ended: ${why}. Mamoru sends and finalizes nothing more for it; what waits on chain can still be cancelled, and finalized by anyone`)
  }

  /** The attempt that this record of the home is of. */
  private attemptOf(acc: AccountState, rec: RecoveryRecord): RecoveryAttempt | undefined {
    return acc.recoveryAttempt?.id === rec.challenge ? acc.recoveryAttempt : undefined
  }

  /** Its Safes beside the home. */
  private rest(a: RecoveryAttempt): AttemptTarget[] {
    return [...a.own.slice(1), ...a.peers]
  }

  /** When the chains are asked again, by the attempt: what they said last does not change before. */
  private readonly notBefore = new Map<string, number>()

  /** How one of them stands by its own chain. Null, and said, when it was not read. */
  private async standsOn(acc: AccountState, t: AskedSafe, owner: string): Promise<SafeStands | null> {
    try {
      const net = this.deps.reader(t.chainId)
      if (!net) throw new Error('that network is not read here')
      return await safeStands(net, t, getAddress(owner) as Address, this.deps.scrub)
    } catch (e) {
      logErr(`[guardian-recovery] ${acc.accountKey.slice(0, 8)} ${netOf(t.chainId)}: how its recovery stands is not known, asked again in a minute:`, firstLine(e))
      return null
    }
  }

  /** Asked again when what they said can have changed: a final block is some minutes behind, so a time that is over is asked for again too. */
  private askLater(id: string, said: (SafeStands | null)[]): void {
    const soon = this.now() + NOT_THERE_AGAIN_MS
    const next = said.map((s) => (s?.at === 'waits' ? Math.max(soon, Math.min(Number(s.executeAfter) * 1000, this.now() + READY_AGAIN_MS)) : s?.at === 'not-landed' ? soon : 0))
    this.notBefore.set(id, Math.max(0, ...next))
  }

  /**
   * RC-30: whether the home may be finalized now, its own wait over. Every other Safe of the attempt is read on its own chain first: each is
   * recovered already, or its request is there with its time over. One that is gone ends the attempt (RC-27), also when no word of it came.
   */
  async homeMay(acc: AccountState, rec: RecoveryRecord): Promise<boolean> {
    const a = this.attemptOf(acc, rec)
    // Of a version that knew one Safe.
    if (!a) return true
    if (a.decision !== 'send' || a.ended) return false
    if (this.now() < (this.notBefore.get(a.id) ?? 0)) return false
    const others = this.rest(a)
    const said = await Promise.all(others.map((t) => this.standsOn(acc, t, a.owner)))
    if (this.attemptOf(acc, rec) !== a || a.ended) return false
    const gone = others.filter((_, i) => said[i]?.at === 'gone')
    if (gone.length) this.endAttempt(acc, a, `its request on ${gone.map((t) => netOf(t.chainId)).join(', ')} is over, by a final block there`)
    else this.askLater(a.id, said)
    return said.every((s) => s?.at === 'recovered' || s?.at === 'due')
  }

  /**
   * RC-30, on the operator of another network: whether its Safe may be finalized now, its own wait over. The home is recovered first, by a
   * final block of its chain. Its operator is asked whether the attempt ended, in case that word was lost; no answer decides nothing.
   */
  async hereMay(acc: AccountState, rec: RecoveryRecord): Promise<boolean> {
    if (!rec.home || !rec.challenge || this.now() < (this.notBefore.get(rec.challenge) ?? 0)) return false
    const word = await this.deps.askHome?.(rec.challenge).catch(() => null)
    if (word === 'end' || word === 'free') {
      if (acc.guardianRecovery === rec) this.decided(acc, rec.challenge, word)
      return false
    }
    // Only its owner matters there: whatever its module says is for its own operator.
    const home = await this.standsOn(acc, { chainId: HOME_CHAIN, safe: rec.home, module: RECOVERY_MODULE, recoveryNonce: '0' }, rec.owner)
    if (home && home.at !== 'recovered') this.notBefore.set(rec.challenge, this.now() + NOT_THERE_AGAIN_MS)
    return home?.at === 'recovered'
  }

  /**
   * RC-31, the home recovered and that final: bound when every Safe of the attempt shows the same and none was left out; split when some
   * did not and nothing waits for Mamoru to send or finalize it; home ready until then. Null for a recovery that is not of an attempt.
   */
  async account(acc: AccountState, rec: RecoveryRecord): Promise<{ state: HomeState; why: string } | null> {
    const a = this.attemptOf(acc, rec)
    if (!a) return null
    if (rec.state === 'home_ready' && this.now() < (this.notBefore.get(a.id) ?? 0)) return { state: 'home_ready', why: 'the other networks are not finished' }
    const others = this.rest(a)
    const said = await Promise.all(others.map((t) => this.standsOn(acc, t, a.owner)))
    const behind = a.leftOut.map((s) => netOf(s.chainId))
    const open: string[] = []
    others.forEach((t, i) => {
      const at = said[i]?.at
      if (at === 'recovered') return
      if (at === 'gone' || (at && (a.ended || this.isOver(acc, a, t)))) behind.push(netOf(t.chainId))
      else open.push(at ? netOf(t.chainId) : `${netOf(t.chainId)} could not be read`)
    })
    this.askLater(a.id, said)
    if (open.length) return { state: 'home_ready', why: `not finished on ${open.join(', ')}` }
    return behind.length ? { state: 'split', why: `left behind on ${behind.join(', ')}` } : { state: 'bound', why: '' }
  }

  /**
   * RC-37: whether what the file signed for one Safe alone may still be sent, or finalized once its own wait is over. The home is read again: a
   * signer that it lost since would come back there, and fewer of them would sign than sign on the home if that asks for more now. It goes no
   * further then, and ops is told: once if it never left, and each day if it waits there. One that the home gained is only missing.
   */
  async aloneMay(acc: AccountState, rec: RecoveryRecord): Promise<boolean> {
    const id = rec.challenge!
    if (this.now() < (this.notBefore.get(id) ?? 0)) return false
    const tag = `${acc.accountKey.slice(0, 8)} ${shortAddress(rec.safe)} on ${netOf(rec.chainId)}`
    let home: HomeOwners
    try {
      const net = this.deps.reader(HOME_CHAIN)
      if (!net) throw new Error('Base is not read here')
      home = await homeOwners(net, rec.home ?? acc.ctx.address, this.deps.scrub)
    } catch (e) {
      logErr(`[guardian-recovery] ${tag}: the owners of its home are not known, asked again in a minute:`, firstLine(e))
      return false
    }
    if (sameOwnerSet(rec.to!, home)) return true
    const lost = rec.to!.owners.filter((o) => !home.owners.some((x) => isAddressEqual(o, x)))
    const [to, needs] = [rec.to!.threshold, home.threshold]
    const why = lost.length ? `${lost.map(shortAddress).join(',')} is no owner of its home any more` : to < needs ? `${needs} owners sign on its home now, and the file signed for ${to}` : null
    if (why && !hasLeft(rec)) {
      // As one of an attempt that ended before it left: it is dropped once nothing of it can be on chain, and the file can ask again.
      rec.over = new Date(this.now()).toISOString()
      logErr('[alert]', `recovery of ${tag} alone is not sent: ${why}. The file can ask again for the owners of now`)
      this.deps.save(acc)
      return false
    }
    if (why) this.notBefore.set(id, this.now() + READY_AGAIN_MS)
    const told = `${id} ${why ?? ''}`
    if (this.now() - (this.toldLost.get(told) ?? 0) >= LOST_AGAIN_MS) {
      this.toldLost.set(told, this.now())
      if (why) logErr('[alert]', `recovery of ${tag} alone is not finalized: ${why}. An owner has to cancel it, and the file can ask again for the owners of now; anyone can finalize it`)
      else logErr('[alert]', `recovery of ${tag} alone: its home has other owners since the file signed (${needs} of ${home.owners.map(shortAddress).join(',')}); it is finalized with those it signed for, all of them owners there still`)
    }
    return !why
  }
  private readonly toldLost = new Map<string, number>()

  /**
   * RC-31, of an account that is split: every Safe was recovered, with the home or alone since: those of this operator by a final block, the other's
   * by its word. What the owners of the home became after that is an ordinary change of them. One that was made since and is in neither is still behind.
   */
  whole(acc: AccountState): boolean {
    const a = acc.recoveryAttempt
    if (!a?.alone?.length) return false
    const { targets } = this.progress(acc, a)
    const done = (s: { chainId: number; safe: string }) => targets.some((t) => t.state === 'done' && t.chainId === s.chainId && same(t.safe, s.safe))
    const final = this.slots(acc).every(({ chainId, at }) => chainId === HOME_CHAIN || !at.guardianRecovery || at.guardianRecovery.state === 'bound')
    return final && this.safes(acc).every(done)
  }

  /** What was signed for that Safe can never land any more, or its operator says that it holds nothing of it. */
  private isOver(acc: AccountState, a: RecoveryAttempt, t: AttemptTarget): boolean {
    const peer = a.peers.find((p) => p.chainId === t.chainId && same(p.safe, t.safe))
    if (peer) return !!peer.stands && OVER.includes(peer.stands.state)
    const rec = this.recordOf(acc, t.chainId, a.id)
    return !rec || !!rec.stopped || rec.state === 'taken'
  }

  /** RC-32: the account is bound or split: the other operators are told, and let go of theirs. */
  free(acc: AccountState, rec: RecoveryRecord): void {
    for (const p of this.attemptOf(acc, rec)?.peers ?? []) delete p.told
  }

  /** Ops released a record of the attempt: before the home is recovered, the rest of it does not go on without that Safe. */
  released(acc: AccountState, rec: RecoveryRecord): void {
    const a = acc.recoveryAttempt
    if (a && !a.ended && a.id === rec.challenge && !this.homeIsDone(acc, a)) this.endAttempt(acc, a, `ops released its request on ${netOf(rec.chainId)}`)
  }

  /** The last word there is of an attempt, for the operator that holds a request of it. */
  decisionOf(acc: AccountState | undefined): AttemptDecision {
    const a = acc?.recoveryAttempt
    return a ? (this.word(acc, a) ?? 'staging') : 'unknown'
  }

  progress(acc: AccountState, a: RecoveryAttempt): RecoveryStands {
    return attemptStands(a, this.slots(acc).flatMap(({ chainId, at }) => this.standsIn(chainId, at, a.id) ?? []), (a.alone ?? []).map((s) => ({ ...s, stands: this.aloneStands(acc, s) })))
  }

  /** How the last request for that Safe alone is: by its record here, or by what its operator said last. */
  private aloneStands(acc: AccountState, s: AloneSafe): AloneSafe['stands'] {
    return this.elsewhere(acc, s) ? s.stands : (this.standsIn(s.chainId, this.slot(acc, s.chainId), s.id)?.targets[0] ?? s.stands)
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
    if (!at || this.runs(at.ctx === undefined ? this.slot(acc, asked.chainId).guardianRecovery : undefined)) return refuse(409, 'RECOVERY_NOT_BEHIND', at ? `a recovery of your account on ${net} runs already` : `your account has nothing on ${net} that was left behind`)
    const s = await this.standing(acc, at, guardian)
    if (s.kind === 'unread') return refuse(503, 'RECOVERY_READ_UNAVAILABLE', `your account on ${net} could not be read just now: nothing was sent, try again in a minute`)
    if (s.kind === 'left-out') return refuse(409, s.reason === 'no-file' ? 'RECOVERY_NOT_GUARDIAN' : 'RECOVERY_TARGET_REFUSED', s.reason === 'no-file' ? `this recovery file is not on your account on ${net}: only its owners can change it` : `your account on ${net} cannot be recovered now`)
    if (s.kind === 'refused') return refuse(409, s.why === 'waits' ? 'RECOVERY_PENDING' : 'RECOVERY_TARGET_REFUSED', s.why === 'waits' ? `a recovery is already waiting on ${net}` : `your account on ${net} has another recovery method beside this file: nothing was sent`)
    const { kind: _kind, ...target } = s
    let set: HomeOwners
    let keys: { x: string; y: string }[]
    try {
      const [base, there] = [this.deps.reader(HOME_CHAIN), this.deps.reader(asked.chainId)]
      if (!base || !there) throw new Error('that network is not read here')
      set = await homeOwners(base, acc.ctx.address, this.deps.scrub)
      if ((await safeStands(there, target, set, this.deps.scrub)).at === 'recovered') return refuse(409, 'RECOVERY_NOT_BEHIND', `your account on ${net} has the owners of your account on Base already`)
      // The address of a passkey's owner is made of its key, so it is the same one there, and it is made with the request. Of any other
      // contract, on Base or there, nothing says that who signs with it is the same on both.
      const known = (Array.isArray(passkeys) ? passkeys.slice(0, 16) : []).flatMap((raw) => this.keyOf(raw) ?? [])
      const mine = set.owners.map((o) => known.find((k) => isAddressEqual(k.address, o)))
      const others = set.owners.filter((_, i) => !mine[i])
      if (others.some((o) => set.contracts.includes(o)) || (others.length && (await contractsAt(there, others, this.deps.scrub)).length)) return refuse(409, 'RECOVERY_TARGET_REFUSED', `one owner of your account on Base is a contract that is not known to be the same on ${net}: nothing was sent`)
      keys = mine.flatMap((k) => (k ? [{ x: k.x, y: k.y }] : []))
    } catch (e) {
      if (e instanceof BackupOwnerRefusal) throw e
      logErr(`[guardian-recovery] ${acc.accountKey.slice(0, 8)} ${net}: what a recovery of it alone would do was not read:`, firstLine(e))
      return refuse(503, 'RECOVERY_READ_UNAVAILABLE', 'your account could not be read just now: nothing was sent, try again in a minute')
    }
    return { target, owners: set.owners, threshold: set.threshold, keys, ...(at.ctx ? { ctx: at.ctx } : {}) }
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

  /** It goes on, or its request can still land by itself: another one there would be a second. */
  private runs(rec: RecoveryRecord | undefined): boolean {
    return !!rec && !rec.over && !rec.stopped && rec.state !== 'recovered' && !isHomeState(rec.state)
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
    // The same message again: its answer was lost.
    const had = acc.recoveryAttempt
    if (had?.alone?.some((s) => s.id === nonce)) return said(had)
    const release = free()
    if (!release) return refuse(409, 'RECOVERY_BUSY', 'this account is being updated, try again later')
    try {
      const { keys, ctx, ...alone } = await this.behind(acc, guardian, asked, b.passkeys)
      const account = getAddress(acc.ctx.address) as Address
      await verifyAloneRecovery(proof, { domain, account, guardian, nonce, issuedAt, ...alone }, this.now()).catch((e) => refuse(400, 'RECOVERY_PROOF_REFUSED', e instanceof Error ? e.message : 'the request does not check out'))
      const { chainId, safe, waitSeconds } = alone.target
      const rec = ctx ? null : await this.stageAlone(alone, { guardian, signature, challenge: nonce, keys })
      const before = acc.recoveryAttempt!.alone
      // On disk before another operator holds it: how it stands is asked there from now on, whatever its answer was.
      this.stored(acc, () => {
        acc.recoveryAttempt!.alone = [...(before ?? []).filter((s) => s.chainId !== chainId || !same(s.safe, safe)), { chainId, safe, waitSeconds, id: nonce }]
        if (rec) this.put(acc, this.slot(acc, chainId), rec)
      })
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

  /** Asked by the home's operator: what the account's Safe here is to a recovery by that file. */
  async safeHere(acc: AccountState, body: { guardian?: unknown } | null): Promise<SafeForRecovery> {
    const guardian = addressOrNull(body?.guardian)
    if (!guardian) return refuse(400, 'BAD_REQUEST', 'the recovery file is not an address')
    return this.deps.relay(this.deps.chainId)!.standing(getAddress(acc.ctx.address) as Address, guardian)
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
    if (!mine || request.chainId !== this.deps.chainId || !isAddressEqual(request.safe, safe)) return refuse(409, 'RECOVERY_PROOF_REFUSED', 'the request does not name the Safe of this account here')
    await verifyEveryRecovery(ask.proof, { ...ask, account, targets, leftOut }, this.now()).catch((e) => refuse(400, 'RECOVERY_PROOF_REFUSED', e instanceof Error ? e.message : 'the request does not check out'))
    // The same message again: its answer was lost.
    if (acc.guardianRecovery?.challenge === ask.nonce && acc.guardianRecovery.state === 'staged') return { attempt: ask.nonce }
    const release = await free()
    if (!release) return refuse(409, 'RECOVERY_BUSY', 'this account is being updated or a recovery already waits, try again later')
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
    const keys = parseList(b.keys, (raw) => this.keyOf(raw) ?? refuse(400, 'RECOVERY_BAD_PASSKEY', 'a passkey of the account cannot sign for a Safe'))
    if (!alone) return refuse(409, 'RECOVERY_PROOF_REFUSED', 'the request does not name the Safe of this account here')
    await verifyAloneRecovery(proof, { domain, account, guardian, nonce, issuedAt, ...alone }, this.now()).catch((e) => refuse(400, 'RECOVERY_PROOF_REFUSED', e instanceof Error ? e.message : 'the request does not check out'))
    if (acc.guardianRecovery?.challenge === nonce) return { attempt: nonce }
    const release = free()
    if (!release) return refuse(409, 'RECOVERY_BUSY', 'this account is being updated, try again later')
    try {
      if (this.runs(acc.guardianRecovery)) return refuse(409, 'RECOVERY_NOT_BEHIND', 'a recovery of it runs already')
      const now = await this.deps.relay(this.deps.chainId)!.standing(safe, guardian)
      if (now.kind === 'unread') return refuse(503, 'RECOVERY_READ_UNAVAILABLE', 'the account could not be read just now')
      if (now.kind !== 'target') return refuse(409, 'RECOVERY_STALE', 'the account changed since this was signed, start again')
      const rec = await this.stageAlone(alone, { guardian, signature, challenge: nonce, keys })
      rec.home = account
      this.stored(acc, () => this.put(acc, acc, rec))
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
        if (now.state === 'recovered') Object.assign(now, { state: 'bound', told: 'bound' })
        // Left behind: nothing more of it is sent nor finalized from here.
        else if (!now.over) this.close(now)
      }
    })
    return 'has-it'
  }

  standsHere(acc: AccountState, body: { attempt?: unknown } | null): RecoveryStands['targets'][number] | null {
    return typeof body?.attempt === 'string' ? (this.standsIn(this.deps.chainId, acc, body.attempt)?.targets[0] ?? null) : null
  }

  /** How the request of an attempt stands on one network, also once it ended there. */
  private standsIn(chainId: number, at: RecoverySlot, attempt: string): RecoveryStands | null {
    const rec = [at.guardianRecovery, at.guardianRecoveryDone].find((r) => r?.challenge === attempt)
    if (rec) return recoveryStands(rec, this.deps.wait(chainId, rec.module))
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

  /** What was decided to be sent, and may have to be: until it ended, or the account is bound or split. */
  private goesOn(acc: AccountState, a: RecoveryAttempt): boolean {
    return this.word(acc, a) === 'send'
  }

  /** The Safes whose operator can still say something new of them, also once the attempt ended: what waits there can be cancelled. */
  private asks(acc: AccountState, a: RecoveryAttempt): AttemptPeer[] {
    if (a.decision !== 'send' || this.word(acc, a) === 'free') return []
    return a.peers.filter((p) => p.told && !(p.stands && (OVER.includes(p.stands.state) || (a.ended && p.stands.state === 'done'))))
  }

  /** The same, of those that are recovered alone. */
  private asksAlone(acc: AccountState, a: RecoveryAttempt): AloneSafe[] {
    return (a.alone ?? []).filter((s) => this.elsewhere(acc, s) && !(s.stands && (s.stands.state === 'done' || OVER.includes(s.stands.state))))
  }

  /** One pass for one account, under its hold: the decision told or asked for, then what may leave. A failure of one step leaves the rest for the next pass. */
  async run(acc: AccountState): Promise<void> {
    if (!this.wants(acc)) return
    const release = this.deps.hold(acc.accountKey)
    if (!release) return
    try {
      const a = acc.recoveryAttempt
      if (a) {
        // `start` holds the account while it decides: with none here, the process that ran it is gone, and nothing was sent.
        if (!a.decision) {
          this.decide(acc, a, 'drop')
          logErr('[alert]', `recovery on ${acc.accountKey.slice(0, 8)} ${shortAddress(acc.ctx.address)}: it stopped before every network had its request, so it was dropped and nothing was sent; the file can ask again`)
        }
        const now = acc.recoveryAttempt!
        const all = await this.settle(acc, now)
        await this.askPeers(acc, now)
        if (this.goesOn(acc, now)) await this.follow(acc, now, all)
        for (const s of now.alone ?? []) if (this.elsewhere(acc, s) === undefined) await this.push(acc, this.recordOf(acc, s.chainId, s.id))
      } else await this.askHome(acc)
      await this.dropKept(acc)
    } finally {
      release()
    }
  }

  /** This operator's request of an attempt on one of its networks, also once another recovery there came after it. */
  private recordOf(acc: AccountState, chainId: number, attempt: string): RecoveryRecord | undefined {
    const at = this.slot(acc, chainId)
    return [at.guardianRecovery, at.guardianRecoveryDone].find((r) => r?.challenge === attempt)
  }

  /** How the requests that other operators hold are, by their word: for the person who looks, and to end an attempt sooner. */
  private async askPeers(acc: AccountState, a: RecoveryAttempt): Promise<void> {
    for (const [p, id] of [...this.asks(acc, a).map((p) => [p, a.id] as const), ...this.asksAlone(acc, a).map((s) => [s, s.id] as const)]) {
      const ctx = this.elsewhere(acc, p)
      if (!ctx) continue
      const said = await this.deps.peer!.recoveryStands(ctx, id).catch((e: unknown) => (logErr(`[guardian-recovery] ${acc.accountKey.slice(0, 8)} ${netOf(p.chainId)} did not say how its request is:`, firstLine(e)), undefined))
      // Nothing of it any more: ops released it there.
      if (said !== undefined) p.stands = said ?? { chainId: p.chainId, safe: p.safe, state: 'left-behind', executeAfter: null, waitSeconds: p.waitSeconds }
    }
  }

  /** The home's operator, once it decided to send: the Safe on Ethereum, then the home when every other operator has the decision (RC-23). */
  private async follow(acc: AccountState, a: RecoveryAttempt, told: boolean): Promise<void> {
    // One that can never be recovered by this attempt ends it for all of them (RC-27). Once the home is recovered it is left behind, and the others go on.
    const over = this.homeIsDone(acc, a) ? [] : [...a.own, ...a.peers].filter((t) => this.isOver(acc, a, t))
    if (over.length) return this.endAttempt(acc, a, `its request on ${over.map((t) => netOf(t.chainId)).join(', ')} is over`)
    const [home, ...others] = a.own
    for (const t of others) await this.push(acc, this.recordOf(acc, t.chainId, a.id))
    if (told) await this.push(acc, this.recordOf(acc, home!.chainId, a.id))
  }

  /** An operator that is not the home's: with no message for a minute it asks, and does what the answer says. No answer changes nothing. */
  private async askHome(acc: AccountState): Promise<void> {
    const rec = acc.guardianRecovery
    if (!rec?.challenge) return
    if (rec.state === 'staged') {
      const age = this.now() - Date.parse(rec.requestedAt)
      if (age < STAGED_ASK_MS) return
      const tag = `${acc.accountKey.slice(0, 8)} ${shortAddress(rec.safe)} chain ${rec.chainId}`
      let said: AttemptDecision
      try {
        if (!this.deps.askHome) throw new Error('no operator of the home to ask (MAMORU_PEER_OPERATORS)')
        said = await this.deps.askHome(rec.challenge)
      } catch (e) {
        if (age >= STAGED_LATE_MS && rec.reported !== 'stale') {
          rec.reported = 'stale'
          this.deps.save(acc)
          logErr('[alert]', `recovery request for ${tag}: stored for ${STAGED_LATE_MS / 60_000} min and not sent, the home's operator does not say what it decided (${firstLine(e)}); the account stays locked, asked again every minute`)
        } else console.log(`[guardian-recovery] ${tag} the home's operator does not say what it decided: ${firstLine(e)}`)
        return
      }
      if (said === 'staging') return
      this.decided(acc, rec.challenge, said === 'unknown' ? 'drop' : said)
      console.log(`[guardian-recovery] ${tag} the home's operator was asked: ${said}`)
    }
    await this.push(acc, acc.guardianRecovery)
  }

  /** Sends a request that may leave and did not, or whose transaction is nowhere. Nothing while the flag is off (RC-50). */
  private async push(acc: AccountState, rec: RecoveryRecord | undefined): Promise<void> {
    if (!rec?.kept || rec.over || (rec.state !== 'staged' && rec.state !== 'sending') || !this.deps.sends(acc)) return
    if (rec.tryAt && Date.parse(rec.tryAt) > this.now()) return
    const relay = this.deps.relay(rec.chainId)
    if (!relay || (rec.to && !(await this.aloneMay(acc, rec)))) return
    const tag = `${acc.accountKey.slice(0, 8)} ${shortAddress(rec.safe)} on ${netOf(rec.chainId)}`
    const tries = (rec.tries ?? 0) + 1
    rec.tries = tries
    rec.tryAt = new Date(this.now() + Math.min(KEPT_RETRY_MS * 2 ** (tries - 1), KEPT_RETRY_MOST_MS)).toISOString()
    // Asked again when it is signed: what ended meanwhile does not leave.
    const step = await relay.sendKept(rec, () => {
      if (this.slot(acc, rec.chainId).guardianRecovery !== rec || rec.over) throw new Error('it ended while the chain was read')
      this.deps.save(acc)
    })
    // Followed from here on, whoever sent it.
    if (step.kind === 'there') rec.state = 'sending'
    if (step.kind === 'later') logErr(tries === KEPT_TRIES_TOLD ? '[alert]' : '[guardian-recovery]', `recovery request for ${tag}: it did not leave in ${tries} tries, tried again after ${rec.tryAt}: ${step.why}`)
    else console.log(`[guardian-recovery] ${tag}: its request ${step.kind === 'sent' ? 'was sent' : 'is on its way'}`)
    this.deps.save(acc)
  }

  /**
   * What was kept goes once it is final that it cannot land any more: a reorg can no longer ask for it again. One that never landed is over
   * with it, and its Safe free (RC-28); so is one of an attempt that ended and that nobody sent (RC-27). The one way out of here for a
   * record with nothing on chain, also while the flag is off (RC-50).
   */
  private async dropKept(acc: AccountState): Promise<void> {
    for (const { chainId, at } of this.slots(acc)) {
      const rec = at.guardianRecovery
      if (!rec?.kept) continue
      const tag = `${acc.accountKey.slice(0, 8)} ${shortAddress(rec.safe)} on ${netOf(chainId)}`
      const over = await this.deps.relay(chainId)?.keptOver(rec).catch((e: unknown) => void console.log(`[guardian-recovery] ${tag}: whether its request can still land is not known: ${firstLine(e)}`))
      if (!over || at.guardianRecovery !== rec) continue
      // An owner's close holds no lock, and can have gone out while the providers were asked: what the file signed is public from then on.
      if (over === 'unsent' && hasLeft(rec)) continue
      if (over === 'unsent') {
        this.deps.end(at)
        console.log(`[guardian-recovery] ${tag}: its attempt ended and nobody sent its request: the Safe is free of it`)
      } else {
        delete rec.kept
        if (over === 'landed') {
          rec.onChain = true
          if (rec.state === 'staged') rec.state = 'sending'
        } else if (rec.state === 'staged' || rec.state === 'sending') {
          rec.stopped = over
          logErr('[alert]', `recovery request for ${tag}: never landed and is not tried again: ${over === 'spent' ? 'something else used the nonce it was signed with' : `the file ${shortAddress(rec.guardian)} is no longer a guardian there`}`)
        }
      }
      this.deps.save(acc)
    }
  }
}
