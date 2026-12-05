import { AuthorizationError, authorizationErrorRedirect, type AuthRequest, type OAuthHelpers } from '@cloudflare/workers-oauth-provider'
import { cleanText, consentRequestHash, parseScopes, type AgentCall, type AgentPrincipal, type AgentScope, type ConsentClient } from '@mamoru/agent-contract'
import { agentEnvOf, mcpEnabled, type Env } from './env.ts'
import { takeAuthorize } from './limits.ts'

// Spec 015 R1–R5: /authorize validates the OAuth request, opens a consent request on the app (passkey on the app's own
// RP ID) and sends the browser there. The app sends it back to /authorize/done?c=<id>; the approval is fetched from
// the app over RPC (spendConsent), never trusted from the redirect.

export const CONSENT_TTL_SECONDS = 600
const CONSENT_ID = /^[A-Za-z0-9_-]{8,128}$/
const VERIFIER = /^[A-Za-z0-9_-]{43}$/
const consentKey = (id: string) => `mcp:consent:${id}`

/** What /authorize keeps for /authorize/done, under the consent id, for 10 minutes (R5). */
type StoredConsent = { request: AuthRequest; client: ConsentClient; scopes: AgentScope[]; nonceHash: string }

// Browser binding: /authorize sets a cookie holding a random nonce (only its hash is in KV); /authorize/done must be
// opened in that same browser. The consent id travels in URLs and the request hash is derivable from public data, so
// without this anyone holding the id could finish an approval in their own browser. One cookie per consent id, so two
// connections started at once in one browser do not clobber each other.
const cookieName = (id: string) => `__Host-mcp-consent-${id}`

function randomNonce(): string {
  const b = crypto.getRandomValues(new Uint8Array(32))
  return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export async function sha256Hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, '0')).join('')
}

/** Constant-time comparison of two strings (length is not secret: both are fixed-length hex digests here). */
export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

function readCookie(request: Request, name: string): string | null {
  for (const part of (request.headers.get('cookie') ?? '').split(';')) {
    const i = part.indexOf('=')
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim()
  }
  return null
}

function redirectWithCookie(location: string, cookie: string): Response {
  return new Response(null, { status: 302, headers: { location, 'set-cookie': cookie, 'cache-control': 'no-store' } })
}

export function page(status: number, title: string, text: string): Response {
  // Plain text only: nothing from the request or the client is echoed into markup.
  return new Response(`${title}\n\n${text}\n`, {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
  })
}

export const notAvailable = () => page(503, 'Not available yet', 'Connecting an AI agent to Mamoru is not available yet.')

/**
 * The scopes asked for (R6). `offline_access` is dropped: refresh tokens are always issued and it grants nothing else.
 * No scope at all means account:read, the baseline the protected resource metadata advertises. Anything else unknown: null.
 */
export function requestedScopes(raw: readonly string[]): AgentScope[] | null {
  const asked = raw.filter((s) => s !== 'offline_access')
  return asked.length === 0 ? ['account:read'] : parseScopes(asked)
}

function isCimd(clientId: string): boolean {
  return clientId.startsWith('https://')
}

export async function authorize(request: Request, env: Env, oauth: OAuthHelpers): Promise<Response> {
  if (!mcpEnabled(env)) return notAvailable()
  if (request.method !== 'GET') return page(405, 'Method not allowed', 'Use GET.')
  const agentEnv = agentEnvOf(env)
  if (!(await takeAuthorize(env, request.headers.get('cf-connecting-ip') ?? 'unknown'))) {
    const r = page(429, 'Too many requests', 'Wait a minute and start again from your AI agent.')
    r.headers.set('retry-after', '60')
    return r
  }

  let req: AuthRequest
  try {
    req = await oauth.parseAuthRequest(request)
  } catch (err) {
    if (err instanceof AuthorizationError && err.redirectTo) return Response.redirect(err.redirectTo, 302)
    return page(400, 'This request cannot be used', 'Start again from your AI agent.')
  }

  // R1: PKCE S256 always, also for a confidential client (the library lets those omit PKCE).
  if (!req.codeChallenge || req.codeChallengeMethod !== 'S256') {
    return Response.redirect(authorizationErrorRedirect(req, 'invalid_request', 'PKCE with S256 is required'), 302)
  }
  if (req.responseType !== 'code') return Response.redirect(authorizationErrorRedirect(req, 'unsupported_response_type'), 302)

  const scopes = requestedScopes(req.scope)
  if (!scopes) return Response.redirect(authorizationErrorRedirect(req, 'invalid_scope', 'Unknown scope'), 302)

  const info = await oauth.lookupClient(req.clientId)
  if (!info) return page(400, 'This request cannot be used', 'Unknown client. Start again from your AI agent.')
  const clientIdHost = isCimd(req.clientId) ? new URL(req.clientId).host : null
  const client: ConsentClient = {
    clientId: req.clientId,
    name: cleanText(info.clientName ?? '') || clientIdHost || 'Unnamed client',
    clientIdHost,
    redirectUri: req.redirectUri,
  }

  const opened = await env.APP.openConsent({ client, scopes, env: agentEnv })
  if (!CONSENT_ID.test(opened.id)) throw new Error('openConsent returned a malformed id')
  const consentUrl = new URL(opened.consentUrl)
  // Only ever send the browser to the app's own consent screen.
  if (consentUrl.origin !== new URL(env.APP_ORIGIN).origin) throw new Error('openConsent returned a URL off the app origin')

  const nonce = randomNonce()
  const stored: StoredConsent = { request: req, client, scopes, nonceHash: await sha256Hex(nonce) }
  await env.OAUTH_KV.put(consentKey(opened.id), JSON.stringify(stored), { expirationTtl: CONSENT_TTL_SECONDS })
  return redirectWithCookie(
    consentUrl.toString(),
    `${cookieName(opened.id)}=${nonce}; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=${CONSENT_TTL_SECONDS}`,
  )
}

export async function authorizeDone(request: Request, env: Env, oauth: OAuthHelpers, record: (row: AgentCall) => void): Promise<Response> {
  if (!mcpEnabled(env)) return notAvailable()
  if (request.method !== 'GET') return page(405, 'Method not allowed', 'Use GET.')
  const agentEnv = agentEnvOf(env)
  const expired = () => page(400, 'This link has expired', 'Start again from your AI agent.')

  const params = new URL(request.url).searchParams
  const id = params.get('c') ?? ''
  if (!CONSENT_ID.test(id)) return expired()
  // The app's one-time verifier, given only to the browser that approved (consent phishing: the browser that started
  // the flow is not enough). Never logged.
  const verifier = params.get('v') ?? ''
  const raw = await env.OAUTH_KV.get(consentKey(id))
  if (!raw) return expired()
  const stored = JSON.parse(raw) as StoredConsent
  // Both bindings before anything is spent: the cookie (the browser that started it) and the verifier (the browser
  // that approved). A wrong or missing one leaves the request in place, so a stranger holding the id cannot burn the
  // owner's attempt.
  const nonce = readCookie(request, cookieName(id))
  if (!VERIFIER.test(verifier) || !nonce || !stored.nonceHash || !timingSafeEqual(await sha256Hex(nonce), stored.nonceHash)) {
    return page(403, 'Wrong browser', 'Approve and finish in the browser where you started connecting your AI agent.')
  }
  // Spent once on this side too: the entry goes before the app is asked, so a second visit finds nothing.
  await env.OAUTH_KV.delete(consentKey(id))
  const clear = `${cookieName(id)}=; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`
  const refused = (text: string) => {
    const r = page(403, 'Not approved', text)
    r.headers.set('set-cookie', clear)
    return r
  }

  const hash = await consentRequestHash(id, stored.client, stored.scopes, agentEnv)
  const spent = await env.APP.spendConsent(id, hash, verifier)
  if (!spent) return refused('This connection was not approved. Start again from your AI agent.')

  // From here the app holds a live grant: anything that stops the OAuth side ends it too, so no orphan grant is left.
  const orphan = async (text: string) => {
    try {
      await env.APP.revokeGrant(spent.grantId, 'client request')
    } catch (err) {
      console.error('revokeGrant after a failed consent failed', err instanceof Error ? err.message : err)
    }
    return refused(text)
  }
  // The app answers for this env and these scopes; anything else is refused rather than trusted (R10, R6).
  const scopes = parseScopes(spent.scopes)
  if (spent.env !== agentEnv || !scopes || !scopes.every((s) => stored.scopes.includes(s)) || !spent.grantId || !spent.userId || !spent.accountKey) {
    return orphan('This connection cannot be used here. Start again from your AI agent.')
  }

  const props: AgentPrincipal = { grantId: spent.grantId, userId: spent.userId, accountKey: spent.accountKey, env: spent.env, scopes }
  let redirectTo: string
  try {
    ;({ redirectTo } = await oauth.completeAuthorization({
      request: stored.request,
      // The library forbids ':' in a user id; the app's are UUIDs, encoded anyway.
      userId: encodeURIComponent(spent.userId),
      metadata: { appGrantId: spent.grantId },
      scope: scopes,
      props,
      // One OAuth grant per app grant: the app owns grants (D1) and revokes them; a second connection of the same
      // client to another account must not end the first.
      revokeExistingGrants: false,
    }))
  } catch (err) {
    console.error('completeAuthorization failed', err instanceof Error ? err.message : err)
    return orphan('This connection could not be finished. Start again from your AI agent.')
  }
  record({ grantId: spent.grantId, tool: 'oauth.consent', outcome: 'ok', latencyMs: 0, at: new Date().toISOString() })
  return redirectWithCookie(redirectTo, clear)
}
