import type { AccountContext, Address, ReturnHomeStatus } from '@mamoru/domain'
import { getAddress, isAddress, isAddressEqual, type Hex } from 'viem'
import type { AccountSafeJson } from '@mamoru/account/guardian/every-safe'
import { operatorSignature } from './server.ts'
import type { ReleaseView } from './release.ts'
import type { PeerAnnounceAnswer } from './readiness.ts'
import type { GuardianPhase } from './guardian.ts'
import type { SafeForRecovery } from './guardian-recovery.ts'
import type { AloneStage, AttemptWord, StageBody } from './recovery-attempt.ts'
import type { PeerStands } from './recovery-progress.ts'

type Stands = PeerStands
/** What a request can be, by the operator that has it. A state that the type has and this has not does not compile. */
const STANDS: Record<Stands['state'], true> = { staged: true, sending: true, unsettled: true, waiting: true, done: true, cancelled: true, 'left-behind': true, taken: true, open: true }
type Of<K extends SafeForRecovery['kind']> = Extract<SafeForRecovery, { kind: K }>
const LEFT_OUT: Record<Of<'left-out'>['reason'], true> = { 'no-file': true, 'no-passkey-signer': true, 'not-deployed': true, 'other-guardians': true, 'another-home': true, unread: true }
const REFUSED: Record<Of<'refused'>['why'], true> = { waits: true, guardians: true }
const isOne = (of: Record<string, true>, x: unknown) => typeof x === 'string' && Object.hasOwn(of, x)
const isSafe = (x: unknown): x is Address => typeof x === 'string' && isAddress(x, { strict: false })
const isWhole = (x: unknown): x is string => typeof x === 'string' && /^[0-9]{1,30}$/.test(x)
const isWait = (x: unknown) => Number.isSafeInteger(x) && (x as number) > 0

function saysWhatItIs(x: unknown): x is SafeForRecovery {
  const s = (x ?? {}) as Record<string, unknown>
  if (typeof s.chainId !== 'number' || !isSafe(s.safe)) return false
  if (s.kind === 'target') return isSafe(s.module) && isWait(s.waitSeconds) && isWhole(s.recoveryNonce)
  if (s.kind === 'left-out') return isOne(LEFT_OUT, s.reason) && typeof s.hasMoney === 'boolean' && (s.moneyUnread === undefined || (s.moneyUnread === true && s.hasMoney))
  return s.kind === 'unread' || (s.kind === 'refused' && isOne(REFUSED, s.why))
}

/** What the remote operator answers a provision with: the Safe runs (`active`), or it is not provisioned yet and why. */
export type RemoteProvision = { state: 'active'; address: Address; guardian?: 'held' | 'missing' | 'unknown'; /** otto/mamoru#613: the home's guardians that `guardian` is about, as that operator read them there. */ guardians?: Address[] } | { state: 'pending'; code: string }

/**
 * otto/mamoru#251: the Base operator's client of the operator that runs the account's own Safe on another chain (Monad),
 * over that operator's account routes, signed exactly as the Worker signs them (same OPERATOR_SECRET, `x-mamoru-ts`, the
 * account context in `x-mamoru-account`): the remote operator verifies a request from here the way it verifies one from
 * the Worker, and rebuilds every address from the keys in the context.
 * - `key`: the session key the remote operator signs that Safe's userOps with (generated there once, never sent here).
 * - `provision`: deploy that Safe if it has no code, check it on chain, and run it. Idempotent.
 * - `release` / `releaseStatus` (#278): send savings of that Safe home, one request one burn.
 * - `announce` (#348): prove that Safe ready to its home's chain (A1: announceReady from its own session there).
 */
/** otto/mamoru#508: a peer's refusal, with its status and code, passed on to the Worker as is. */
export class RemotePeerError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'RemotePeerError'
  }
}

/**
 * What a request to the operator of the other network is for: the session key of a Safe to be registered (`key`), the passkey's signature of
 * its guardians (`sign`), the Safe itself (`create`), how one that cannot be made by it stands (`ask`), or the funds of an old one (`move`).
 */
export type RemoteStep = 'key' | 'sign' | 'create' | 'ask' | 'move'

export class RemotePeer {
  constructor(
    readonly chainId: number,
    private readonly url: string,
    private readonly secret: string,
    private readonly fetchFn: (url: string, init: RequestInit) => Promise<Response> = fetch,
    private readonly now: () => number = Date.now,
    private readonly timeoutMs = 30_000,
  ) {}

  /**
   * otto/mamoru#512, #613: asked before every request to this chain that a Safe of the account can come from, whoever makes it. Throws
   * when the account of `accountKey` (its Base key) must get none; otherwise what its home holds, to be told with the request, or null
   * when nothing has to be. Set by boot to the Operator's remoteMayStart. Without it nothing is asked there.
   */
  guard: ((accountKey: string, ctx: AccountContext, step: RemoteStep) => Promise<readonly Address[] | null>) | null = null

  /** The Safes that asking for makes nothing of, by the last answer about each: it runs already, or it waits for its owner's signature. */
  private readonly settled = new Set<string>()

  /** The signatures of a Safe's owner sent there: how often one left or was answered, and how many have no answer yet. */
  private readonly signing = new Map<string, { turns: number; out: number }>()

  private async mayStart(ctx: AccountContext, step: RemoteStep): Promise<{ home?: readonly Address[] }> {
    // otto/mamoru#508: the context too, so the guard can tell a V4 remote that carries the guardian from any other Safe.
    if (!this.guard) throw new RemotePeerError(503, 'REMOTE_UNGUARDED', 'nothing says whether this account may have a Safe on another network: nothing was asked there')
    const home = await this.guard(ctx.accountKey.split('@')[0]!, ctx, step)
    return home ? { home } : {}
  }

  private async post(ctx: AccountContext, route: string, payload: unknown = {}): Promise<{ status: number; body: unknown }> {
    const path = `/api/accounts/${encodeURIComponent(ctx.accountKey)}/${route}`
    const json = JSON.stringify(payload)
    const header = Buffer.from(JSON.stringify(ctx), 'utf8').toString('base64url')
    const ts = String(Math.floor(this.now() / 1000))
    const res = await this.fetchFn(this.url + path, {
      method: 'POST',
      headers: { 'x-mamoru-account': header, 'x-mamoru-ts': ts, 'x-mamoru-sig': operatorSignature(this.secret, 'POST', path, header, json, ts), 'content-type': 'application/json' },
      body: json,
      signal: AbortSignal.timeout(this.timeoutMs),
    })
    // `null` is an answer of its own (recoveryStands); one that did not come whole is none. What hands an answer on as it came gives null for both.
    return { status: res.status, body: await res.json().catch(() => undefined) }
  }

  /** The remote session key for the Base account of `base`. Throws when the peer does not give one. */
  async key(base: AccountContext): Promise<Address> {
    await this.mayStart(base, 'key')
    const { status, body } = await this.post(base, 'remote-key')
    const k = (body as { sessionKey?: unknown } | null)?.sessionKey
    if (status !== 200 || typeof k !== 'string') throw new Error(`remote operator of chain ${this.chainId} gave no session key (${status} ${(body as { code?: string } | null)?.code ?? ''})`)
    return getAddress(k)
  }

  /** Asks the peer to provision the remote Safe of `remote` (its context: chain, address and spec). */
  async provision(remote: AccountContext): Promise<RemoteProvision> {
    const at = remote.address.toLowerCase()
    const before = this.signing.get(at)?.turns
    const said = await this.mayStart(remote, this.settled.has(at) ? 'ask' : 'create')
    const { status, body } = await this.post(remote, 'provision', said)
    const b = body as { state?: unknown; address?: unknown; code?: unknown; guardian?: unknown; guardians?: unknown } | null
    const all = Array.isArray(b?.guardians) && b.guardians.every((g): g is string => typeof g === 'string' && isAddress(g, { strict: false })) ? { guardians: b.guardians.map((g) => getAddress(g)) } : {}
    const runs = status === 200 && b?.state === 'active'
    // That it waits for a signature can be from before one that was on its way since this request left.
    const signing = this.signing.get(at)
    const waits = b?.code === 'REMOTE_GUARDIAN_UNSIGNED' && !signing?.out && signing?.turns === before
    if (runs || waits) this.settled.add(at)
    else this.settled.delete(at)
    if (runs && typeof b.address === 'string') return { state: 'active', address: getAddress(b.address), ...(b.guardian === 'held' || b.guardian === 'missing' || b.guardian === 'unknown' ? { guardian: b.guardian, ...all } : {}) }
    return { state: 'pending', code: typeof b?.code === 'string' ? b.code : `HTTP_${status}` }
  }

  /**
   * otto/mamoru#508: the recovery guardian of the account's V4 remote there: `prepare` (what the passkey signs now) or
   * `submit` (`{ signature }`: kept for the deploy, or sent). Throws with the peer's code on anything but 200.
   */
  async remoteGuardian(remote: AccountContext, phase: 'prepare' | 'submit', payload: unknown = {}): Promise<unknown> {
    const said = await this.mayStart(remote, 'sign')
    const send = () => this.post(remote, phase === 'prepare' ? 'remote-guardian/prepare' : 'remote-guardian', { ...(payload as object), ...said })
    const { status, body } = await (phase === 'submit' ? this.signs(remote.address.toLowerCase(), send) : send())
    if (status !== 200) {
      const b = body as { code?: unknown; error?: unknown } | null
      throw new RemotePeerError(status, typeof b?.code === 'string' ? b.code : `HTTP_${status}`, typeof b?.error === 'string' ? b.error : 'the operator on the other network refused')
    }
    return body ?? null
  }

  /** From the signature on that Safe can be made, also when the answer is lost, and what was answered meanwhile is from before it. */
  private async signs<T>(at: string, send: () => Promise<T>): Promise<T> {
    const s = this.signing.get(at) ?? { turns: 0, out: 0 }
    this.signing.set(at, s)
    this.settled.delete(at)
    s.turns++
    s.out++
    try {
      return await send()
    } finally {
      s.turns++
      s.out--
    }
  }

  /**
   * otto/mamoru#613 (spec 018 RC-11, RC-14): the guardians of the account's Safe there, set up or taken off, and a recovery of it cancelled or
   * closed (RC-26, RC-28). Its operator is told what the home holds and reads it itself. It makes no Safe. A home with a guardian is not
   * refused it: this is how that
   * Safe gets the same one. Throws with the peer's code and words on anything but 200.
   */
  async guardian(remote: AccountContext, phase: GuardianPhase, payload: unknown): Promise<unknown> {
    const { status, body } = await this.post(remote, phase === 'submit' ? 'guardian' : `guardian/${phase}`, payload)
    if (status === 200) return body ?? null
    const b = body as { code?: unknown; error?: unknown } | null
    throw new RemotePeerError(status, typeof b?.code === 'string' ? b.code : `HTTP_${status}`, typeof b?.error === 'string' ? b.error : '')
  }

  /**
   * otto/mamoru#613 (spec 018 RC-10): what the account's Safe there holds, against the recovery file and the team's Safe its home has, and whether
   * that operator recovers an account on every Safe. A read: a home with a guardian is not refused it.
   */
  async guardianSafe(remote: AccountContext, about: { role: 'remote' | 'v4-remote'; file: Address | null; team: Address | null }): Promise<{ safe: AccountSafeJson; recovers: boolean }> {
    const { status, body } = await this.post(remote, 'guardian-safe', about)
    const b = body as { safe?: AccountSafeJson; recovers?: unknown; code?: unknown } | null
    const s = b?.safe
    if (status !== 200 || !s || typeof s.safe !== 'string' || !isAddress(s.safe) || !Array.isArray(s.guardians)) throw new RemotePeerError(status, typeof b?.code === 'string' ? b.code : `HTTP_${status}`, 'the operator on the other network did not say what the Safe holds')
    return { safe: s, recovers: b.recovers === true }
  }

  /** otto/mamoru#613 (spec 018 RC-22, RC-23): the account's Safe there in a recovery of every Safe. A home with a guardian is not refused it. */
  private async recovery(remote: AccountContext, path: string, payload: unknown): Promise<unknown> {
    const { status, body } = await this.post(remote, path, payload)
    if (status === 200) return body
    const b = body as { code?: unknown; error?: unknown } | null
    throw new RemotePeerError(status, typeof b?.code === 'string' ? b.code : `HTTP_${status}`, typeof b?.error === 'string' ? b.error : 'the operator on the other network refused')
  }

  /** `account`: the home, which that operator compares with the one it knows. */
  async recoverySafe(remote: AccountContext, guardian: Address, account: Address): Promise<SafeForRecovery> {
    const s = await this.recovery(remote, 'recovery-safe', { guardian, account })
    if (!saysWhatItIs(s)) throw new RemotePeerError(502, 'HTTP_502', 'the operator on the other network did not say what its Safe is')
    return s
  }

  async recoveryStage(remote: AccountContext, stage: StageBody): Promise<void> {
    const b = (await this.recovery(remote, 'recovery-stage', stage)) as { attempt?: unknown } | null
    if (b?.attempt !== stage.nonce) throw new RemotePeerError(502, 'HTTP_502', 'the operator on the other network did not say that it has the request')
  }

  /** RC-37: the request that recovers that Safe alone. */
  async recoveryAlone(remote: AccountContext, stage: AloneStage): Promise<void> {
    const b = (await this.recovery(remote, 'recovery-alone', stage)) as { attempt?: unknown } | null
    if (b?.attempt !== stage.nonce) throw new RemotePeerError(502, 'HTTP_502', 'the operator on the other network did not say that it has the request')
  }

  async recoveryDecide(remote: AccountContext, attempt: string, decision: AttemptWord): Promise<'has-it' | 'unknown'> {
    const b = (await this.recovery(remote, 'recovery-decide', { attempt, decision })) as { attempt?: unknown; has?: unknown } | null
    if (b?.attempt !== attempt || (b.has !== 'has-it' && b.has !== 'unknown')) throw new RemotePeerError(502, 'HTTP_502', 'the operator on the other network did not say that it has the decision')
    return b.has
  }

  /** Null: it has nothing of that attempt. Kept and shown to the person, so nothing else than a line of this Safe is taken. */
  async recoveryStands(remote: AccountContext, attempt: string): Promise<Stands | null> {
    const said = await this.recovery(remote, 'recovery-stands', { attempt })
    if (said === null) return null
    const { chainId, safe, state, executeAfter, waitSeconds, over, kept, final, confirming, held } = (said ?? {}) as Record<string, unknown>
    if (chainId !== this.chainId || !isSafe(safe) || !isAddressEqual(safe, getAddress(remote.address)) || !isOne(STANDS, state) || !(executeAfter === null || isWhole(executeAfter)) || !isWait(waitSeconds)) throw new RemotePeerError(502, 'HTTP_502', 'the operator on the other network did not say how its request is')
    return { chainId, safe, state: state as Stands['state'], executeAfter, waitSeconds: waitSeconds as number, ...(confirming === true ? { confirming } : {}), ...(over === true ? { over } : {}), ...(kept === true ? { kept } : {}), ...(final === true ? { final } : {}), ...(held === 'home-changed' || held === 'closed' ? { held } : {}) }
  }

  /**
   * otto/mamoru#348 (A1): ask the peer to prove the V4 remote Safe of `remote` ready to its home's chain (announceReady from
   * that Safe's own session there). Idempotent on the peer: the announce that ran is answered again (`announced`, its
   * transaction), unless `again` names it as unusable. An HTTP error or an unknown answer is `pending` with its code.
   */
  async announce(remote: AccountContext, again?: Hex): Promise<PeerAnnounceAnswer> {
    const { status, body } = await this.post(remote, 'remote-announce', again ? { again } : {})
    const b = body as { state?: unknown; txHash?: unknown; code?: unknown } | null
    if (status === 200 && b?.state === 'announced' && typeof b.txHash === 'string' && /^0x[0-9a-fA-F]{64}$/.test(b.txHash)) return { state: 'announced', txHash: b.txHash as Hex }
    if (status === 200 && b?.state === 'ready') return { state: 'ready' }
    return { state: 'pending', code: typeof b?.code === 'string' ? b.code : `HTTP_${status}` }
  }

  /**
   * otto/mamoru#293: step 1 of the move to V4, on the design-C Safe this peer runs: `prepare` (body: the home account,
   * its C and the new Safe the funds move to, which the peer derives again itself), `submit` (the owner's signature), or
   * `status` ({ done }). An HTTP error is thrown as one with its code, so the app shows it and never retries blindly.
   */
  async migrateV4(remote: AccountContext, phase: 'prepare' | 'submit' | 'status', body: unknown): Promise<unknown> {
    if (phase !== 'status') await this.mayStart(remote, 'move')
    const route = phase === 'prepare' ? 'migrate-v4/prepare' : phase === 'submit' ? 'migrate-v4' : 'migrate-v4/status'
    const { status, body: res } = await this.post(remote, route, body)
    if (status !== 200) {
      const b = res as { code?: unknown; error?: unknown } | null
      throw Object.assign(new Error(`remote operator of chain ${this.chainId}: ${status}`), { status, code: typeof b?.code === 'string' ? b.code : `HTTP_${status}`, error: typeof b?.error === 'string' ? b.error : '' })
    }
    return res ?? null
  }

  /**
   * otto/mamoru#428 (spec 014): where the design-C Safe of `remote` stands on its way out of Monad, read by the peer from
   * the chain; `home` is the Base Safe its USDC goes to (for the lines). Null when the peer cannot say now.
   */
  async returnHomeStatus(remote: AccountContext, home: Address): Promise<ReturnHomeStatus | null> {
    try {
      const { status, body } = await this.post(remote, 'return-home/status', { home })
      const b = body as Partial<ReturnHomeStatus> | null
      if (status !== 200 || !b || typeof b.next !== 'string' || !Array.isArray(b.home)) return null
      return b as ReturnHomeStatus
    } catch {
      return null
    }
  }

  /**
   * otto/mamoru#278: ask the peer to send `amount` (raw savings units) of the remote Safe of `remote` home, under the
   * request id `id` (the same id again is the same request), or read where that request is. HTTP errors are thrown with
   * their code (RELEASE_OPEN, NOT_A_REMOTE, ...).
   */
  async release(remote: AccountContext, id: string, amount: bigint): Promise<ReleaseView> {
    return this.releaseCall(remote, 'release', { id, amount: amount.toString() })
  }

  async releaseStatus(remote: AccountContext, id?: string): Promise<ReleaseView> {
    return this.releaseCall(remote, 'release/status', id ? { id } : {})
  }

  async releaseCancel(remote: AccountContext, id: string): Promise<ReleaseView> {
    return this.releaseCall(remote, 'release/cancel', { id })
  }

  private async releaseCall(remote: AccountContext, route: string, payload: unknown): Promise<ReleaseView> {
    const { status, body } = await this.post(remote, route, payload)
    if (status !== 200) {
      const b = body as { code?: unknown } | null
      throw Object.assign(new Error(`remote operator of chain ${this.chainId}: ${route} ${status}`), { status, code: typeof b?.code === 'string' ? b.code : `HTTP_${status}` })
    }
    return (body ?? null) as ReleaseView
  }
}
