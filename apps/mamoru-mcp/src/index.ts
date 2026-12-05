import { OAuthProvider, getOAuthApi, type OAuthProviderOptions, type OAuthResourceAuth } from '@cloudflare/workers-oauth-provider'
import { createMcpHandler, originValidationResponse } from '@modelcontextprotocol/server'
import { AGENT_SCOPES, parseScopes, type AgentCall, type AgentPrincipal } from '@mamoru/agent-contract'
import { authorize, authorizeDone, page, sha256Hex, timingSafeEqual } from './authorize.ts'
import { agentEnvOf, mcpEnabled, type Env } from './env.ts'
import { takeRegistration } from './limits.ts'
import { buildServer, type CallSession } from './tools.ts'

// mamoru-mcp (spec 015, otto/mamoru#558): the account MCP. OAuth 2.1 (workers-oauth-provider) in front of a stateless
// MCP endpoint at /mcp (MCP TypeScript SDK v2 createMcpHandler: a fresh server per request, no Durable Object). It
// reads one account through the app's AgentReads RPC entrypoint and never signs, queues or moves anything.

export const TOKEN_PATH = '/oauth/token'
export const REGISTER_PATH = '/oauth/register'
export const ACCESS_TOKEN_TTL = 30 * 60 // R8
export const GRANT_TTL = 90 * 24 * 3600 // R8: a grant ends 90 days after consent, used or not (refreshTokenTTL is absolute)
export const CLIENT_REGISTRATION_TTL = 30 * 24 * 3600 // T8: renewed past half-life by a client still refreshing

type Ctx = ExecutionContext & { props?: unknown; auth?: OAuthResourceAuth }

/** Audit rows of one request (R16, R17), sent to the app in one RPC after the calls that made them. */
function recorder(env: Env, ctx: ExecutionContext): (row: AgentCall) => void {
  const rows: AgentCall[] = []
  let scheduled = false
  return (row) => {
    rows.push(row)
    if (scheduled) return
    scheduled = true
    // Rows pushed in the same turn join this batch; a later one schedules another.
    ctx.waitUntil(
      Promise.resolve()
        .then(() => {
          scheduled = false
          const batch = rows.splice(0)
          return batch.length ? env.APP.record(batch) : undefined
        })
        .catch((err) => console.error('audit record failed', err instanceof Error ? err.message : err)),
    )
  }
}

/** The principal stored in the grant's encrypted props at consent; anything malformed is no principal. */
export function principalOf(props: unknown): AgentPrincipal | null {
  if (props === null || typeof props !== 'object') return null
  const p = props as Record<string, unknown>
  if (typeof p.grantId !== 'string' || !p.grantId || typeof p.userId !== 'string' || !p.userId || typeof p.accountKey !== 'string' || !p.accountKey) return null
  if (p.env !== 'prod' && p.env !== 'beta') return null
  const scopes = Array.isArray(p.scopes) && p.scopes.every((s) => typeof s === 'string') ? parseScopes(p.scopes as string[]) : null
  if (!scopes) return null
  return { grantId: p.grantId, userId: p.userId, accountKey: p.accountKey, env: p.env, scopes }
}

function resourceOf(env: Env): string {
  return `${new URL(env.MCP_ORIGIN).origin}/mcp`
}

function invalidToken(env: Env, description: string): Response {
  const origin = new URL(env.MCP_ORIGIN).origin
  return new Response(JSON.stringify({ error: 'invalid_token', error_description: description }), {
    status: 401,
    headers: {
      'content-type': 'application/json',
      'www-authenticate': `Bearer realm="OAuth", error="invalid_token", error_description="${description}", resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
    },
  })
}

/** Token and refresh-token parts: `<userId>:<grantId>:<secret>` (library format). */
function tokenParts(token: string): { userId: string; grantId: string } | null {
  const parts = token.split(':')
  return parts.length === 3 && parts[0] && parts[1] ? { userId: parts[0], grantId: parts[1] } : null
}

const mcp = createMcpHandler(
  (rc) => {
    const session = rc.authInfo?.extra?.session as CallSession | undefined
    // The API handler always passes a session; a request without one never reaches a tool.
    if (!session) throw new Error('no session')
    return buildServer(session)
  },
  {
    // Tools emit nothing before their result, so 'auto' answers with one JSON body; audit rows are flushed as calls
    // finish either way (recorder), so a streamed legacy response loses none.
    responseMode: 'auto',
    legacy: 'stateless',
    maxRequestBodySize: 64 * 1024,
    onerror: (err) => console.error('mcp', err.message),
  },
)

const apiHandler = {
  async fetch(request: Request, env: Env, ctx: Ctx): Promise<Response> {
    if (!mcpEnabled(env)) return new Response('Not found', { status: 404 })
    const principal = principalOf(ctx.props)
    const auth = ctx.auth
    if (!principal || !auth) return invalidToken(env, 'The access token is not valid here.')
    // R10, S12: a grant consented on the other environment is refused here, even if its token reached this Worker.
    if (principal.env !== agentEnvOf(env)) return invalidToken(env, 'The access token is for another environment.')
    if (new URL(request.url).hostname !== new URL(env.MCP_ORIGIN).hostname) return new Response('Not found', { status: 404 })
    // Browser-origin requests only from this host itself; MCP clients on servers send no Origin.
    const rejected = originValidationResponse(request, [new URL(env.MCP_ORIGIN).hostname])
    if (rejected) return rejected

    const lib = tokenParts(auth.token)
    const session: CallSession = {
      env,
      principal,
      tokenScopes: auth.scope,
      record: recorder(env, ctx),
      forget: async () => {
        if (lib) await getOAuthApi(optionsFor(env), env).revokeGrant(lib.grantId, lib.userId)
      },
      waitUntil: (p) => ctx.waitUntil(p),
    }
    return mcp.fetch(request, {
      authInfo: { token: auth.token, clientId: auth.clientId ?? '', scopes: auth.scope, expiresAt: auth.expiresAt, extra: { session } },
    })
  },
}

const defaultHandler = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const oauth = env.OAUTH_PROVIDER
    if (!oauth) throw new Error('OAUTH_PROVIDER missing')
    const path = new URL(request.url).pathname
    if (path === '/authorize') return authorize(request, env, oauth)
    if (path === '/authorize/done') return authorizeDone(request, env, oauth, recorder(env, ctx))
    if (path === '/') return page(200, 'Mamoru MCP', 'Connect your AI agent to your Mamoru account at /mcp.')
    return new Response('Not found', { status: 404 })
  },
}

export function optionsFor(env: Env): OAuthProviderOptions<Env> {
  const origin = new URL(env.MCP_ORIGIN).origin
  return {
    apiRoute: '/mcp',
    apiHandler: apiHandler as unknown as OAuthProviderOptions<Env>['apiHandler'],
    defaultHandler,
    authorizeEndpoint: '/authorize',
    tokenEndpoint: TOKEN_PATH,
    clientRegistrationEndpoint: REGISTER_PATH,
    accessTokenTTL: ACCESS_TOKEN_TTL,
    refreshTokenTTL: GRANT_TTL,
    clientRegistrationTTL: CLIENT_REGISTRATION_TTL,
    scopesSupported: [...AGENT_SCOPES, 'offline_access'],
    resourceMetadata: { resource: resourceOf(env), authorization_servers: [origin], bearer_methods_supported: ['header'], resource_name: 'Mamoru' },
    requiredScopes: ['account:read'],
    // CIMD (spec 015 Standards); needs the global_fetch_strictly_public compatibility flag (wrangler.jsonc).
    clientIdMetadataDocumentEnabled: true,
    allowTokenExchangeGrant: false,
  }
}

const providers = new Map<string, OAuthProvider<Env>>()
function providerFor(env: Env): OAuthProvider<Env> {
  const key = `${env.MCP_ORIGIN}`
  let p = providers.get(key)
  if (!p) {
    p = new OAuthProvider<Env>(optionsFor(env))
    providers.set(key, p)
  }
  return p
}

const tokenError = (status: number, error: string, description: string) =>
  new Response(JSON.stringify({ error, error_description: description }), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })

/** The library's grant record (storage-schema.md of the pinned 1.4.0): only the fields read here. */
type StoredGrant = { clientId?: string; refreshTokenId?: string; previousRefreshTokenId?: string; expiresAt?: number; metadata?: { appGrantId?: unknown } }

/**
 * R8: every refresh token works once. The library keeps the previous refresh token valid until its successor is used
 * (a retry after a lost response); here each refresh token is spent once, atomically, in the app's D1
 * (`spendRefresh`) before the library may issue anything. Only a token the library itself would accept is spent: it
 * must match the grant's current or previous refresh-token hash (constant-time), so a forged or garbage token for a
 * known grant id is refused with no RPC and cannot make the app revoke someone else's grant. 'reused' means the app has
 * revoked its grant: this Worker drops its own too. When the app cannot be asked, the exchange is refused (fail closed).
 */
async function token(request: Request, env: Env, ctx: ExecutionContext, provider: OAuthProvider<Env>): Promise<Response> {
  // Fail closed (RFC 6749 §3.2): a POST here is read only as exact application/x-www-form-urlencoded with no
  // repeated parameter, so nothing the provider could parse differently slips past the refresh check below.
  if (request.method !== 'POST') return provider.fetch(request, env, ctx)
  const mediaType = (request.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase()
  if (mediaType !== 'application/x-www-form-urlencoded') return tokenError(400, 'invalid_request', 'Content-Type must be application/x-www-form-urlencoded.')
  const form = new URLSearchParams(await request.clone().text())
  const names = [...form.keys()]
  if (new Set(names).size !== names.length) return tokenError(400, 'invalid_request', 'A parameter is repeated.')
  if (form.get('grant_type') !== 'refresh_token') return provider.fetch(request, env, ctx)
  const presented = form.get('refresh_token') ?? ''
  const formClientId = form.get('client_id')

  const invalid = () => tokenError(400, 'invalid_grant', 'Invalid refresh token.')
  const parts = tokenParts(presented)
  if (!parts) return invalid()
  const grant = await env.OAUTH_KV.get<StoredGrant>(`grant:${parts.userId}:${parts.grantId}`, 'json')
  if (!grant) return invalid()
  const hash = await sha256Hex(presented)
  const current = typeof grant.refreshTokenId === 'string' && timingSafeEqual(hash, grant.refreshTokenId)
  const previous = typeof grant.previousRefreshTokenId === 'string' && timingSafeEqual(hash, grant.previousRefreshTokenId)
  if (!current && !previous) return invalid()
  // A public client names itself in the form; another client's token is the library's to refuse, not ours to spend.
  if (formClientId !== null && formClientId !== grant.clientId) return invalid()
  if (grant.expiresAt !== undefined && grant.expiresAt <= Math.floor(Date.now() / 1000)) return invalid()
  const appGrantId = typeof grant.metadata?.appGrantId === 'string' ? grant.metadata.appGrantId : ''
  if (!appGrantId) return tokenError(400, 'invalid_grant', 'This grant cannot be refreshed.')

  let verdict: 'fresh' | 'reused'
  try {
    verdict = await env.APP.spendRefresh(appGrantId, hash)
  } catch (err) {
    console.error('spendRefresh failed', err instanceof Error ? err.message : err)
    return tokenError(503, 'temporarily_unavailable', 'Try again in a minute.')
  }
  if (verdict !== 'fresh') {
    // The app revoked its grant (D1) when it answered 'reused'; this Worker's grant goes before answering.
    await getOAuthApi(optionsFor(env), env).revokeGrant(parts.grantId, parts.userId)
    recorder(env, ctx)({ grantId: appGrantId, tool: 'oauth.refresh_reuse', outcome: 'revoked', latencyMs: 0, at: new Date().toISOString() })
    return tokenError(400, 'invalid_grant', 'Refresh token already used; the grant is revoked.')
  }
  return provider.fetch(request, env, ctx)
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url)
    // S13: with the flag off, /mcp is 404 for every token (and without one), before the provider sees it; so are
    // registration and the token endpoint (no new clients, no refreshes while it is off).
    if (!mcpEnabled(env) && (url.pathname === '/mcp' || url.pathname.startsWith('/mcp/') || url.pathname === REGISTER_PATH || url.pathname === TOKEN_PATH)) {
      return new Response('Not found', { status: 404 })
    }
    const provider = providerFor(env)
    if (url.pathname === REGISTER_PATH && request.method === 'POST') {
      const ip = request.headers.get('cf-connecting-ip') ?? 'unknown'
      if (!(await takeRegistration(env, ip))) {
        return new Response(JSON.stringify({ error: 'temporarily_unavailable', error_description: 'Too many registrations; retry in a minute.' }), {
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after': '60' },
        })
      }
    }
    // Every method: the provider matches the token endpoint by path alone.
    if (url.pathname === TOKEN_PATH) return token(request, env, ctx, provider)
    return provider.fetch(request, env, ctx)
  },
} satisfies ExportedHandler<Env>
