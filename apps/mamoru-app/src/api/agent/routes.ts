import { Hono, type Context } from 'hono'
import type { AppEnv } from '../context.ts'
import { apiError } from '../errors.ts'
import { accountByCredential } from '../accounts/store.ts'
import { envOfHostname } from '../accounts/env-of-host.ts'
import { issueChallenge, openChallenge, spendChallenge } from '../auth/challenge.ts'
import { SIGNIN_LIMITS, allow, ipKey } from '../auth/rate-limit.ts'
import { assertionOf, readBody, verifyOwner } from '../auth/owner-assertion.ts'
import { site } from '../auth/routes.ts'
import { advanceRecoveredSignCount, ownCredentialState, recoveredAccount, type RecoveredRow } from '../recovery/binding.ts'
import { MCP_ORIGIN, approveConsent, consentScreenView, isConsentId, openConsentRow, type ConsentRow } from './store.ts'

// Spec 015 (otto/mamoru#557): what the consent screen on the app's own host needs. The MCP opened the request over RPC
// (agent/rpc.ts); the owner reads it here and approves it with their passkey; the MCP then spends it over RPC.
//
// - The id travels in the screen's URL fragment and in these bodies, never in a path or query of the app.
// - A request opens only on the host of its environment (R10): a beta request is refused on app.mamoru.lol.
// - The challenge is for 'mcp-grant' and bound to the request's hash (R3), so a sign-in challenge cannot approve a
//   request, and one request's challenge cannot approve another.
// - The owner check is the sign-in's (owner-assertion.ts), with the same credential lookup, recovered passkeys included.
// - Approving gives no session and moves nothing: it only marks the request approved for the MCP to spend once.

export const agentConsentRoutes = new Hono<AppEnv>()

const invalid = (c: Context, why: string) => {
  console.log(`agent consent refused: ${why}`)
  return apiError(c, 404, 'This connection request has expired or was already used. Start again from your AI app.', 'AGENT_CONSENT_INVALID')
}
const refusedOwner = (c: Context, why: string) => {
  console.log(`agent consent refused: ${why}`)
  return apiError(c, 401, 'Your passkey did not confirm this connection.', 'AGENT_CONSENT_REFUSED')
}

/** The open request of the body's id, on the host of its environment; or the response refusing it. */
async function requestOf(c: Context<AppEnv>): Promise<{ row: ConsentRow; id: string; body: Record<string, unknown> } | Response> {
  const now = c.var.now()
  const ip = c.req.header('cf-connecting-ip') ?? 'unknown'
  if (!(await allow(c.env.DB, await ipKey(c.var.settings.sessionSecret, `agent-consent\n${ip}`), SIGNIN_LIMITS.perIp, now))) return apiError(c, 429, 'Too many attempts. Wait a few minutes and try again.', 'AGENT_RATE_LIMITED')
  const body = await readBody(c)
  const id = body?.id
  if (!body || !isConsentId(id)) return invalid(c, 'id shape')
  const row = await openConsentRow(c.env.DB, id, now)
  if (!row) return invalid(c, 'not open')
  if (envOfHostname(new URL(c.req.url).hostname) !== row.env) return apiError(c, 409, 'Open this connection request in the Mamoru app it was made for.', 'AGENT_WRONG_HOST')
  return { row, id, body }
}

/** The challenge host: the RP ID and the request's hash, so the challenge is good for this one request only. */
const boundHost = (rpId: string, row: ConsentRow) => `${rpId}\n${row.request_hash}`

agentConsentRoutes.post('/view', async (c) => {
  const r = await requestOf(c)
  if (r instanceof Response) return r
  return c.json(consentScreenView(r.row))
})

agentConsentRoutes.post('/challenge', async (c) => {
  const r = await requestOf(c)
  if (r instanceof Response) return r
  if (r.row.approved_at !== null) return invalid(c, 'already approved')
  const { rpId } = site(c)
  const issued = await issueChallenge(c.var.settings.sessionSecret, boundHost(rpId, r.row), c.var.now(), 'mcp-grant')
  return c.json({ ...issued, rpId })
})

agentConsentRoutes.post('/approve', async (c) => {
  const now = c.var.now()
  const db = c.env.DB
  const r = await requestOf(c)
  if (r instanceof Response) return r
  const { row, id, body } = r
  if (row.approved_at !== null) return invalid(c, 'already approved')
  const a = assertionOf(body)
  if (!a) return refusedOwner(c, 'body')
  const { origin, rpId } = site(c)
  const opened = await openChallenge(c.var.settings.sessionSecret, boundHost(rpId, row), body.token, now, 'mcp-grant')
  if (!opened) return refusedOwner(c, 'challenge token')
  if (!(await spendChallenge(db, opened.challenge, opened.exp, now))) return refusedOwner(c, 'challenge replayed')
  // The sign-in's lookup (auth/routes.ts), so exactly the passkeys that sign in can approve.
  const own = await accountByCredential(db, c.var.settings.chainId, a.credentialId)
  const { replaced, ambiguous } = own ? await ownCredentialState(db, own.account_key, a.credentialId) : { replaced: false, ambiguous: false }
  const owner = own ? (replaced || ambiguous ? null : own) : await recoveredAccount(c, c.var.settings.chainId, a.credentialId)
  const recovered = owner && 'recoveryNonce' in owner ? (owner as RecoveredRow).recoveryNonce : null
  const { account, why } = await verifyOwner(db, a, { challenge: opened.challenge, origin, rpId }, owner, recovered ? (n) => advanceRecoveredSignCount(db, recovered, n) : undefined)
  if (why || !account) return refusedOwner(c, why ?? 'credential')
  const verifier = await approveConsent(db, row.id_hash, account.user_id, account.account_key, now)
  if (!verifier) return invalid(c, 'approve race')
  console.log(`agent consent approved for account ${account.account_key} (client ${row.client_id_host ?? 'unverified'})`)
  // The verifier goes only to this browser, the one that approved (consent phishing: see AgentReadsRpc.spendConsent).
  return c.json({ redirect: `${MCP_ORIGIN[row.env]}/authorize/done?c=${encodeURIComponent(id)}&v=${verifier}` })
})
