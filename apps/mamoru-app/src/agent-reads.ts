import { WorkerEntrypoint } from 'cloudflare:workers'
import type { AgentCall, AgentEnv, AgentRevokeReason, AgentPrincipal, AgentRead, AgentReadResult, OpenConsentInput, OpenedConsent, SpentConsent } from '@mamoru/agent-contract'
import type { Env } from './api/env.ts'
import { AgentReadsCore, type AppFetch } from './api/agent/rpc.ts'

// Spec 015 (otto/mamoru#556): the RPC entrypoint the mamoru-mcp Worker binds to (service binding with
// `entrypoint: "AgentReads"`). Named entrypoints have no HTTP route: nothing on the internet can call these methods.
// All logic is in api/agent/rpc.ts; this only hands it the app's own fetch.

import worker from './worker.ts'

const appFetch: AppFetch = (request, env) => worker.fetch(request, env as Env)

export class AgentReads extends WorkerEntrypoint<Env> {
  private core(): AgentReadsCore {
    return new AgentReadsCore(this.env, appFetch)
  }
  openConsent(input: OpenConsentInput): Promise<OpenedConsent> {
    return this.core().openConsent(input)
  }
  spendConsent(id: string, requestHash: string): Promise<SpentConsent | null> {
    return this.core().spendConsent(id, requestHash)
  }
  grantAlive(grantId: string, env: AgentEnv): Promise<boolean> {
    return this.core().grantAlive(grantId, env)
  }
  read(principal: AgentPrincipal, read: AgentRead, query?: Record<string, string>): Promise<AgentReadResult> {
    return this.core().read(principal, read, query)
  }
  spendRefresh(grantId: string, refreshTokenHash: string): Promise<'fresh' | 'reused'> {
    return this.core().spendRefresh(grantId, refreshTokenHash)
  }
  revokeGrant(grantId: string, reason: AgentRevokeReason): Promise<void> {
    return this.core().revokeGrant(grantId, reason)
  }
  record(calls: AgentCall[]): Promise<void> {
    return this.core().record(calls)
  }
}
