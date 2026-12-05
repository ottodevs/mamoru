import type { OAuthHelpers } from '@cloudflare/workers-oauth-provider'
import type { AgentEnv, AgentReadsRpc } from '@mamoru/agent-contract'

/** The Workers Rate Limiting binding (`ratelimits` in wrangler.jsonc): one fixed window per key, per location. */
export interface RateLimitBinding {
  limit(options: { key: string }): Promise<{ success: boolean }>
}

/**
 * The `APP` service binding to mamoru-app's `AgentReads` entrypoint. Typed by the contract, not by the app's class,
 * so this Worker never imports app code. RPC only: the entrypoint has no HTTP route.
 */
export type AppBinding = AgentReadsRpc

export interface Env {
  OAUTH_KV: KVNamespace
  APP: AppBinding
  /** 'prod' | 'beta'. Fixed per Worker; never derived from the request (spec 015 R10). */
  MAMORU_ENV: string
  /** Where the consent screen and the withdraw dialog live: https://app.mamoru.lol or https://beta.mamoru.lol. */
  APP_ORIGIN: string
  /** This Worker's own origin; the token audience is `${MCP_ORIGIN}/mcp` (RFC 8707). */
  MCP_ORIGIN: string
  /** "true" opens /authorize and /mcp. Anything else: off (spec 015 S13). */
  AGENT_MCP_ENABLED: string
  /** 60 tool calls per minute per grant (R15). */
  GRANT_MINUTE_LIMIT?: RateLimitBinding
  /** 120 tool calls per minute per account, across grants (R15). */
  ACCOUNT_MINUTE_LIMIT?: RateLimitBinding
  /** Dynamic client registrations per IP per minute (T8). */
  REGISTER_LIMIT?: RateLimitBinding
  /** /authorize requests per IP per minute (each opens a consent request on the app). */
  AUTHORIZE_LIMIT?: RateLimitBinding
  /** Injected by OAuthProvider into the default handler. */
  OAUTH_PROVIDER?: OAuthHelpers
}

export function agentEnvOf(env: Env): AgentEnv {
  if (env.MAMORU_ENV === 'prod' || env.MAMORU_ENV === 'beta') return env.MAMORU_ENV
  throw new Error(`MAMORU_ENV must be 'prod' or 'beta', got ${JSON.stringify(env.MAMORU_ENV)}`)
}

/**
 * The flag gate (spec 015 S13). TODO(otto/mamoru#561): also read the `agent_mcp` ops flag (global and per account)
 * through the app; until then the var alone decides, and it ships "false".
 */
export function mcpEnabled(env: Env): boolean {
  return env.AGENT_MCP_ENABLED === 'true'
}
