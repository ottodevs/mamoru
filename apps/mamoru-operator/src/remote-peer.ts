import type { AccountContext, Address, ReturnHomeStatus } from '@mamoru/domain'
import { getAddress, isAddress, type Hex } from 'viem'
import type { AccountSafeJson } from '@mamoru/account/guardian/every-safe'
import { operatorSignature } from './server.ts'
import type { ReleaseView } from './release.ts'
import type { PeerAnnounceAnswer } from './readiness.ts'

/** What the remote operator answers a provision with: the Safe runs (`active`), or it is not provisioned yet and why. */
export type RemoteProvision = { state: 'active'; address: Address; guardian?: 'held' | 'missing' | 'unknown' } | { state: 'pending'; code: string }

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
   * otto/mamoru#512: why the account of `accountKey` (its Base key) must get no Safe on this chain, or null. Set by boot to
   * the Operator's guardianBlocksRemote: a home with a recovery guardian would leave that Safe without one.
   */
  guard: ((accountKey: string, ctx: AccountContext) => string | null) | null = null

  private refuseGuarded(ctx: AccountContext): void {
    // otto/mamoru#508: the context too, so the guard can tell a V4 remote that carries the guardian from any other Safe.
    const why = this.guard?.(ctx.accountKey.split('@')[0]!, ctx)
    if (why) throw new Error(`remote Safe on chain ${this.chainId} refused: ${why}`)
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
    return { status: res.status, body: await res.json().catch(() => null) }
  }

  /** The remote session key for the Base account of `base`. Throws when the peer does not give one. */
  async key(base: AccountContext): Promise<Address> {
    this.refuseGuarded(base)
    const { status, body } = await this.post(base, 'remote-key')
    const k = (body as { sessionKey?: unknown } | null)?.sessionKey
    if (status !== 200 || typeof k !== 'string') throw new Error(`remote operator of chain ${this.chainId} gave no session key (${status} ${(body as { code?: string } | null)?.code ?? ''})`)
    return getAddress(k)
  }

  /** Asks the peer to provision the remote Safe of `remote` (its context: chain, address and spec). */
  async provision(remote: AccountContext): Promise<RemoteProvision> {
    this.refuseGuarded(remote)
    const { status, body } = await this.post(remote, 'provision')
    const b = body as { state?: unknown; address?: unknown; code?: unknown; guardian?: unknown } | null
    if (status === 200 && b?.state === 'active' && typeof b.address === 'string') return { state: 'active', address: getAddress(b.address), ...(b.guardian === 'held' || b.guardian === 'missing' || b.guardian === 'unknown' ? { guardian: b.guardian } : {}) }
    return { state: 'pending', code: typeof b?.code === 'string' ? b.code : `HTTP_${status}` }
  }

  /**
   * otto/mamoru#508: the recovery guardian of the account's V4 remote there: `prepare` (what the passkey signs now) or
   * `submit` (`{ signature }`: kept for the deploy, or sent). Throws with the peer's code on anything but 200.
   */
  async remoteGuardian(remote: AccountContext, phase: 'prepare' | 'submit', payload: unknown = {}): Promise<unknown> {
    this.refuseGuarded(remote)
    const { status, body } = await this.post(remote, phase === 'prepare' ? 'remote-guardian/prepare' : 'remote-guardian', payload)
    if (status !== 200) {
      const b = body as { code?: unknown; error?: unknown } | null
      throw new RemotePeerError(status, typeof b?.code === 'string' ? b.code : `HTTP_${status}`, typeof b?.error === 'string' ? b.error : 'the operator on the other network refused')
    }
    return body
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
    if (phase !== 'status') this.refuseGuarded(remote)
    const route = phase === 'prepare' ? 'migrate-v4/prepare' : phase === 'submit' ? 'migrate-v4' : 'migrate-v4/status'
    const { status, body: res } = await this.post(remote, route, body)
    if (status !== 200) {
      const b = res as { code?: unknown; error?: unknown } | null
      throw Object.assign(new Error(`remote operator of chain ${this.chainId}: ${status}`), { status, code: typeof b?.code === 'string' ? b.code : `HTTP_${status}`, error: typeof b?.error === 'string' ? b.error : '' })
    }
    return res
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
    return body as ReleaseView
  }
}
