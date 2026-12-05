import type { AppSettings, Env } from './env.ts'
import type { ProductAuthPort } from './auth/port.ts'
import type { OpsView } from './auth/ops-view.ts'
import type { AgentView } from './agent/view.ts'

export type AppEnv = {
  Bindings: Env
  // accountKey: set by a route once it resolves the session to an account; read by the activity-tracking middleware.
  Variables: {
    settings: AppSettings
    auth: ProductAuthPort
    now: () => Date
    accountKey?: string
    /**
     * otto/mamoru#485: the read-only /ops view this request carries, validated once by readOnlyGuard. The session reads
     * it from here and never parses the cookie again. Its reads are not the owner's activity.
     */
    opsView?: OpsView
    /** Spec 015 (otto/mamoru#556): the account MCP's read-only principal, set by agentGuard from the RPC entrypoint only. */
    agentView?: AgentView
    /** otto/mamoru#67: the fetch the operator routes use, also used to ask a chain's operator for /health. */
    operatorFetch: (input: string, init: RequestInit) => Promise<Response>
    /** otto/mamoru#497: the chain read sign-in uses to see a recovery done (same fetch as the funding and other-chain reads). */
    chainFetch: (input: string, init: RequestInit) => Promise<Response>
  }
}
