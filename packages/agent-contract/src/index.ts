/**
 * Spec 015 (otto/mamoru#555): the contract between the mamoru-mcp Worker and the mamoru-app `AgentReads` RPC
 * entrypoint. Types and pure helpers only: no I/O, so both Workers and their tests import it unchanged.
 *
 * The app owns D1 (consents, grants, the call log); the MCP owns OAuth state (its KV). The MCP reaches the app only
 * through a service binding to the `AgentReads` entrypoint, which has no HTTP route.
 */

export type AgentEnv = 'prod' | 'beta'

/** Scopes v1 (spec 015 R6). Unknown scopes are refused, not ignored. */
export const AGENT_SCOPES = ['account:read', 'activity:read'] as const
export type AgentScope = (typeof AGENT_SCOPES)[number]

export function parseScopes(raw: readonly string[]): AgentScope[] | null {
  const out = new Set<AgentScope>()
  for (const s of raw) {
    if (!(AGENT_SCOPES as readonly string[]).includes(s)) return null
    out.add(s as AgentScope)
  }
  return out.size ? [...out].sort() : null
}

/**
 * Account reads an agent may make, as /api/accounts/<key>/<read> (spec 015 R11). A subset of the ops view's
 * ACCOUNT_READS: a read added to the app is not exposed here until it is added on purpose. Each names its scope.
 */
export const AGENT_READS = {
  dashboard: 'account:read',
  // Engine state, positions and per-chain balances (account_summary, positions, withdraw_link): the dashboard carries
  // them only as not-observed stubs. Forwarded to the operator like the SPA's own poll; the MCP's limits bound it.
  funding: 'account:read',
  yield: 'account:read',
  'value-series': 'account:read',
  'vs-idle': 'account:read',
  ops: 'activity:read',
} as const satisfies Record<string, AgentScope>
export type AgentRead = keyof typeof AGENT_READS

export function isAgentRead(r: string): r is AgentRead {
  return Object.prototype.hasOwnProperty.call(AGENT_READS, r)
}

/** Query parameters an agent read may carry (anything else is dropped before the app sees it). */
export const AGENT_READ_QUERY: Partial<Record<AgentRead, readonly string[]>> = {}

/** What the MCP knows about the client asking for consent (spec 015 R4). */
export type ConsentClient = {
  clientId: string
  /** From CIMD `client_name`, or the DCR registration; capped and sanitized by the app before display. */
  name: string
  /** Host of a CIMD client_id URL; null for a DCR client (shown as unverified). */
  clientIdHost: string | null
  redirectUri: string
}

export type OpenConsentInput = {
  client: ConsentClient
  scopes: AgentScope[]
  env: AgentEnv
}

/** The consent request the app recorded: `id` goes in the URL fragment of the consent screen, `requestHash` stays with the MCP. */
export type OpenedConsent = { id: string; requestHash: string; consentUrl: string; expiresAt: string }

/** An approved and spent consent: what the MCP needs to mint its grant. */
export type SpentConsent = {
  grantId: string
  userId: string
  accountKey: string
  env: AgentEnv
  scopes: AgentScope[]
}

/** The principal of an agent read: always from the grant, never from a tool argument (spec 015 R7). */
export type AgentPrincipal = { grantId: string; userId: string; accountKey: string; env: AgentEnv; scopes: AgentScope[] }

export type AgentReadResult = { status: number; body: unknown }

/** Why the MCP ends a grant. */
export type AgentRevokeReason = 'refresh reuse' | 'client request'

export type CallOutcome = 'ok' | 'refused' | 'limited' | 'error' | 'revoked'
/** One audit row (spec 015 R16): no arguments beyond the withdraw amount, never a result. */
export type AgentCall = { grantId: string; tool: string; outcome: CallOutcome; latencyMs: number; amount?: string; at: string }

/** The RPC surface of the app's `AgentReads` entrypoint. */
export interface AgentReadsRpc {
  openConsent(input: OpenConsentInput): Promise<OpenedConsent>
  /**
   * Returns the consent once, after the owner approved it with their passkey, and only for the matching hash and the
   * one-time verifier the app gave the approving browser in its redirect (`/authorize/done?c=<id>&v=<verifier>`). The
   * verifier ties the grant to the browser that approved: a consent link sent to someone else cannot be spent by the
   * browser that started it (consent phishing).
   */
  spendConsent(id: string, requestHash: string, verifier: string): Promise<SpentConsent | null>
  /** False once revoked, expired (90 days), the owner set changed, or the env differs. */
  grantAlive(grantId: string, env: AgentEnv): Promise<boolean>
  /**
   * Spends a refresh token once, atomically in D1, before the MCP exchanges it (R8). 'reused': it was spent before, and
   * the grant is now revoked; the MCP must refuse the exchange and drop its own grant state.
   */
  spendRefresh(grantId: string, refreshTokenHash: string): Promise<'fresh' | 'reused'>
  /** Ends a grant in D1 (the MCP saw a refresh token reused, R8). Idempotent; unknown ids are ignored. */
  revokeGrant(grantId: string, reason: AgentRevokeReason): Promise<void>
  read(principal: AgentPrincipal, read: AgentRead, query?: Record<string, string>): Promise<AgentReadResult>
  record(calls: AgentCall[]): Promise<void>
}

/** SHA-256 hex of the consent request (spec 015 R3): what the passkey challenge is bound to. */
export async function consentRequestHash(id: string, client: ConsentClient, scopes: readonly AgentScope[], env: AgentEnv): Promise<string> {
  const text = ['mamoru:agent-consent:v1', id, client.clientId, client.redirectUri, [...scopes].sort().join(' '), env].join('\n')
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * Spec 015 R14: a string from a third party (token symbol, pool or client name) as a typed field. Strips C0/C1
 * controls, bidi overrides and isolates, zero-width characters; collapses whitespace; caps the length.
 */
export function cleanText(s: unknown, max = 64): string {
  if (typeof s !== 'string') return ''
  const stripped = s
    .normalize('NFKC')
    .replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁠-⁩﻿]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return [...stripped].slice(0, max).join('')
}

/** Spec 015 R13: a withdraw amount in USDC, > 0, at most 2 decimals. Returns the canonical string or null. */
export function parseWithdrawAmount(raw: unknown): string | null {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null
  const s = String(raw).trim()
  if (!/^\d{1,9}(\.\d{1,2})?$/.test(s)) return null
  const n = Number(s)
  if (!(n > 0)) return null
  return s.replace(/^0+(?=\d)/, '')
}
