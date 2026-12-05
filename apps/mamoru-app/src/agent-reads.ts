import { WorkerEntrypoint } from 'cloudflare:workers'
import type { AgentCall, AgentEnv, AgentRevokeReason, AgentPrincipal, AgentRead, AgentReadResult, OpenConsentInput, OpenedConsent, SpentConsent } from '@mamoru/agent-contract'
import type { Env } from './api/env.ts'
import { AgentReadsCore, type AppCtx, type AppFetch } from './api/agent/rpc.ts'

// Spec 015 (otto/mamoru#556): the RPC entrypoint the mamoru-mcp Worker binds to (service binding with
// `entrypoint: "AgentReads"`). Named entrypoints have no HTTP route: nothing on the internet can call these methods.
// All logic is in api/agent/rpc.ts; this only hands it the app's own fetch.

import worker from './worker.ts'

const appFetch: AppFetch = (request, env, ctx) => worker.fetch(request, env as Env, ctx as never)
/** Not a method: RPC exposes every prototype method of an entrypoint, so the core is built by a module function. */
const coreOf = (env: Env, ctx: AppCtx) => new AgentReadsCore(env, appFetch, ctx)

export class AgentReads extends WorkerEntrypoint<Env> {
  openConsent(input: OpenConsentInput): Promise<OpenedConsent> {
    return coreOf(this.env, this.ctx).openConsent(input)
  }
  spendConsent(id: string, requestHash: string, verifier: string): Promise<SpentConsent | null> {
    return coreOf(this.env, this.ctx).spendConsent(id, requestHash, verifier)
  }
  grantAlive(grantId: string, env: AgentEnv): Promise<boolean> {
    return coreOf(this.env, this.ctx).grantAlive(grantId, env)
  }
  read(principal: AgentPrincipal, read: AgentRead, query?: Record<string, string>): Promise<AgentReadResult> {
    return coreOf(this.env, this.ctx).read(principal, read, query)
  }
  spendRefresh(grantId: string, refreshTokenHash: string): Promise<'fresh' | 'reused'> {
    return coreOf(this.env, this.ctx).spendRefresh(grantId, refreshTokenHash)
  }
  revokeGrant(grantId: string, reason: AgentRevokeReason): Promise<void> {
    return coreOf(this.env, this.ctx).revokeGrant(grantId, reason)
  }
  record(calls: AgentCall[]): Promise<void> {
    return coreOf(this.env, this.ctx).record(calls)
  }
}
