import { isAgentRead, AGENT_READ_QUERY, type AgentCall, type AgentEnv, type AgentPrincipal, type AgentRead, type AgentReadResult, type AgentReadsRpc, type AgentRevokeReason, type OpenConsentInput, type OpenedConsent, type SpentConsent } from '@mamoru/agent-contract'
import type { Env } from '../env.ts'
import { APP_ORIGIN, ConsentInputError, liveGrant, openConsent, recordCalls, revokeGrantIn, spendConsent, spendRefresh, type OwnerReader } from './store.ts'
import { readSafeOwners } from '../accounts/owner-set.ts'
import { fundingRpcUrls } from '../accounts/chain-funding.ts'
import type { ChainFetch } from '../accounts/other-chains.ts'
import type { Address } from '@mamoru/domain'
import { AGENT_VIEW } from './view.ts'

// Spec 015 (otto/mamoru#556, #557): what the AgentReads RPC entrypoint does (src/agent-reads.ts is the thin
// WorkerEntrypoint around it, so this runs under bun test). Only the mamoru-mcp Worker reaches it, through a service
// binding that names the entrypoint; it has no HTTP route.
//
// Every call is checked against this Worker's own environment (AGENT_ENV, a var: 'prod' on mamoru-app, 'beta' on
// mamoru-app-beta). Unset, every call is refused: fail closed.
//
// read() trusts nothing in the principal but the grant id: user, account and scopes come from the grant row in D1, which
// must still be live (not revoked or expired, same owners) and match what the MCP sent. A mismatch is refused (S6).

/** The app's own fetch. `ctx` is the entrypoint's ExecutionContext, so routes that call waitUntil work on agent reads too. */
export type AppFetch = (request: Request, env: Env & { [AGENT_VIEW]?: AgentPrincipal }, ctx: AppCtx) => Promise<Response> | Response
export type AppCtx = { waitUntil(p: Promise<unknown>): void; passThroughOnException(): void }

export class AgentReadsCore implements AgentReadsRpc {
  constructor(
    private readonly env: Env,
    private readonly appFetch: AppFetch,
    private readonly ctx: AppCtx,
    private readonly now: () => Date = () => new Date(),
    chainFetch: ChainFetch = (input, init) => fetch(input, init),
    ownerReader?: OwnerReader,
  ) {
    // R9: the home Safe's owners, read through the same providers as the funding read (tests pass their own reader).
    this.readOwners =
      ownerReader ??
      (async (chainId, safe) => {
        const urls = fundingRpcUrls(this.env, chainId)
        return urls.length ? readSafeOwners(chainFetch, urls, safe as Address) : null
      })
  }

  private readonly readOwners: OwnerReader

  private ownEnv(): AgentEnv | null {
    const e = this.env.AGENT_ENV
    return e === 'prod' || e === 'beta' ? e : null
  }

  private sameEnv(env: unknown): env is AgentEnv {
    const own = this.ownEnv()
    return own !== null && env === own
  }

  async openConsent(input: OpenConsentInput): Promise<OpenedConsent> {
    if (!this.sameEnv(input?.env)) throw new Error('agent consent: wrong environment')
    try {
      return await openConsent(this.env.DB, input, this.now())
    } catch (e) {
      if (e instanceof ConsentInputError) throw new Error(`agent consent: invalid ${e.message}`)
      throw e
    }
  }

  async spendConsent(id: string, requestHash: string, verifier: string): Promise<SpentConsent | null> {
    const env = this.ownEnv()
    if (!env) return null
    return spendConsent(this.env.DB, id, requestHash, verifier, this.now(), env, this.readOwners)
  }

  async grantAlive(grantId: string, env: AgentEnv): Promise<boolean> {
    if (!this.sameEnv(env)) return false
    return (await liveGrant(this.env.DB, grantId, env, this.now(), this.readOwners)) !== null
  }

  async read(principal: AgentPrincipal, read: AgentRead, query: Record<string, string> = {}): Promise<AgentReadResult> {
    const env = principal?.env
    if (!this.sameEnv(env) || typeof read !== 'string' || !isAgentRead(read)) return { status: 403, body: { error: 'Refused.', code: 'AGENT_READ_ONLY' } }
    const grant = await liveGrant(this.env.DB, principal.grantId, env, this.now(), this.readOwners)
    if (!grant) return { status: 401, body: { error: 'Access revoked.', code: 'AGENT_CONSENT_INVALID' } }
    if (grant.user_id !== principal.userId || grant.account_key !== principal.accountKey) {
      console.warn(`agent read refused: principal does not match grant ${grant.grant_id}`)
      return { status: 403, body: { error: 'Refused.', code: 'AGENT_READ_ONLY' } }
    }
    // The grant's own scopes, never the caller's.
    const view: AgentPrincipal = { grantId: grant.grant_id, userId: grant.user_id, accountKey: grant.account_key, env, scopes: grant.scopes.split(' ') as AgentPrincipal['scopes'] }
    const url = new URL(`${APP_ORIGIN[env]}/api/accounts/${encodeURIComponent(grant.account_key)}/${read}`)
    for (const name of AGENT_READ_QUERY[read] ?? []) {
      const v = query?.[name]
      if (typeof v === 'string' && v.length <= 32) url.searchParams.set(name, v)
    }
    const res = await this.appFetch(new Request(url.toString(), { method: 'GET' }), { ...this.env, [AGENT_VIEW]: view }, this.ctx)
    let body: unknown = null
    try {
      body = await res.json()
    } catch {
      body = null
    }
    return { status: res.status, body }
  }

  async spendRefresh(grantId: string, refreshTokenHash: string): Promise<'fresh' | 'reused'> {
    const env = this.ownEnv()
    if (!env) return 'reused'
    const r = await spendRefresh(this.env.DB, grantId, refreshTokenHash, this.now(), env)
    if (r === 'reused') await recordCalls(this.env.DB, [{ grantId, tool: 'refresh', outcome: 'revoked', latencyMs: 0, at: this.now().toISOString() }], undefined, env)
    return r
  }

  async revokeGrant(grantId: string, reason: AgentRevokeReason): Promise<void> {
    const env = this.ownEnv()
    if (!env || typeof grantId !== 'string' || !/^[0-9a-f-]{36}$/.test(grantId)) return
    if (reason !== 'refresh reuse' && reason !== 'client request') return
    await revokeGrantIn(this.env.DB, grantId, env, reason, this.now())
    await recordCalls(this.env.DB, [{ grantId, tool: 'revoke', outcome: 'revoked', latencyMs: 0, at: this.now().toISOString() }], undefined, env)
  }

  async record(calls: AgentCall[]): Promise<void> {
    const env = this.ownEnv()
    if (!env || !Array.isArray(calls)) return
    await recordCalls(this.env.DB, calls, undefined, env)
  }
}
