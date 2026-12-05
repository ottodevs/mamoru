import { cleanText, consentRequestHash, parseScopes, type AgentCall, type AgentEnv, type AgentScope, type OpenConsentInput, type OpenedConsent, type SpentConsent } from '@mamoru/agent-contract'
import type { Db } from '../env.ts'
import { sha256 } from '../auth/webauthn.ts'

// Spec 015 (otto/mamoru#557): consents, grants and the call log of the account MCP (migrations/d1/XXXX_agent_consents.sql).
// The app owns these rows; the MCP reaches them only through the AgentReads RPC entrypoint (agent/rpc.ts).

/** R5: a consent request lives at most this long (the table's CHECK says the same). */
export const CONSENT_TTL_SECONDS = 10 * 60
/** R8: a grant expires this long after consent, used or not. */
export const GRANT_TTL_SECONDS = 90 * 24 * 60 * 60
/** R16: the call log is kept this long. */
export const CALL_LOG_DAYS = 90
/** R9: the home Safe's owners are read on-chain again when the last read is older than this. */
export const OWNER_CHECK_SECONDS = 10 * 60
/** R9: after a failed on-chain read, the next attempt waits this long (the grant answers nothing meanwhile). */
export const OWNER_RETRY_SECONDS = 60

/** The owners of a Safe as read on-chain, or null when no provider answered. */
export type OwnerReader = (chainId: number, safe: string) => Promise<readonly string[] | null>
const ownersKey = (owners: readonly string[]) => JSON.stringify([...owners].map((o) => o.toLowerCase()).sort())

const CONSENT_ID = /^[A-Za-z0-9_-]{43}$/
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
const unix = (d: Date) => Math.floor(d.getTime() / 1000)
const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

export const consentIdHash = async (id: string) => hex(await sha256(`mamoru:agent-consent-id:v1\n${id}`))
export const isConsentId = (id: unknown): id is string => typeof id === 'string' && CONSENT_ID.test(id)

/** Where the consent screen lives for each environment (R2: the passkey's RP ID is the app's host). */
export const APP_ORIGIN: Record<AgentEnv, string> = { prod: 'https://app.mamoru.lol', beta: 'https://beta.mamoru.lol' }
/** Where the owner goes back after approving: the MCP of the same environment (R10). */
export const MCP_ORIGIN: Record<AgentEnv, string> = { prod: 'https://mcp.mamoru.lol', beta: 'https://mcp-beta.mamoru.lol' }

const HTTPS_URL = (s: string) => {
  try {
    const u = new URL(s)
    return u.protocol === 'https:' || (u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1')) ? u : null
  } catch {
    return null
  }
}

export class ConsentInputError extends Error {}

/** Records a consent request the MCP opened. Writes only the hash of the id; the id goes back to the MCP and into the screen's URL fragment. */
export async function openConsent(db: Db, input: OpenConsentInput, now: Date): Promise<OpenedConsent> {
  const scopes = parseScopes(input.scopes)
  if (!scopes) throw new ConsentInputError('scopes')
  if (input.env !== 'prod' && input.env !== 'beta') throw new ConsentInputError('env')
  const redirect = HTTPS_URL(input.client.redirectUri)
  if (!redirect || input.client.redirectUri.length > 2048) throw new ConsentInputError('redirect_uri')
  if (typeof input.client.clientId !== 'string' || !input.client.clientId || input.client.clientId.length > 2048) throw new ConsentInputError('client_id')
  const idHost = input.client.clientIdHost === null ? null : cleanText(input.client.clientIdHost, 253).toLowerCase()
  const client = { clientId: input.client.clientId, name: cleanText(input.client.name, 80) || 'Unnamed app', clientIdHost: idHost || null, redirectUri: input.client.redirectUri }
  const id = b64url(crypto.getRandomValues(new Uint8Array(32)))
  const requestHash = await consentRequestHash(id, client, scopes, input.env)
  const created = unix(now)
  const expires = created + CONSENT_TTL_SECONDS
  await db
    .prepare('INSERT INTO agent_consents (id_hash, request_hash, client_id, client_name, client_id_host, redirect_uri, scopes, env, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(await consentIdHash(id), requestHash, client.clientId, client.name, client.clientIdHost, client.redirectUri, scopes.join(' '), input.env, created, expires)
    .run()
  return { id, requestHash, consentUrl: `${APP_ORIGIN[input.env]}/connect#${id}`, expiresAt: new Date(expires * 1000).toISOString() }
}

export type ConsentRow = {
  id_hash: string
  request_hash: string
  client_id: string
  client_name: string
  client_id_host: string | null
  redirect_uri: string
  scopes: string
  env: AgentEnv
  created_at: number
  expires_at: number
  approved_user_id: string | null
  approved_account_key: string | null
  approved_at: number | null
  verifier_hash: string | null
  spent_at: number | null
  grant_id: string | null
}

/** A consent request still open (not expired, not spent), or null. */
export async function openConsentRow(db: Db, id: string, now: Date): Promise<ConsentRow | null> {
  if (!isConsentId(id)) return null
  const row = await db.prepare('SELECT * FROM agent_consents WHERE id_hash = ?').bind(await consentIdHash(id)).first<ConsentRow>()
  if (!row || row.spent_at !== null) return null
  const t = unix(now)
  if (t > row.expires_at || row.expires_at - row.created_at > CONSENT_TTL_SECONDS) return null
  return row
}

/** What the consent screen shows (R4). The redirect host is named; a client_id host that differs from it is flagged. */
export function consentScreenView(row: ConsentRow) {
  const redirectHost = new URL(row.redirect_uri).hostname
  return {
    client: { name: row.client_name, verifiedHost: row.client_id_host, redirectHost, hostMismatch: row.client_id_host !== null && row.client_id_host !== redirectHost },
    scopes: row.scopes.split(' ') as AgentScope[],
    env: row.env,
    expiresAt: new Date(row.expires_at * 1000).toISOString(),
  }
}

/**
 * The owner set an account has now, as a hash: the Base sleeve's owners and passkey, the proven backup's set, and every
 * recovery recorded. A grant remembers it; any change revokes the grant (T9).
 */
export async function ownersHash(db: Db, accountKey: string): Promise<string | null> {
  const acc = await db.prepare('SELECT owners_json, passkey_credential_id FROM accounts WHERE account_key = ?').bind(accountKey).first<{ owners_json: string; passkey_credential_id: string }>()
  if (!acc) return null
  const set = await db.prepare('SELECT backup, owners_json FROM account_owner_sets WHERE account_key = ?').bind(accountKey).first<{ backup: string; owners_json: string | null }>()
  const rec = await db.prepare('SELECT COUNT(*) AS n, MAX(requested_at) AS last FROM guardian_recoveries WHERE account_key = ?').bind(accountKey).first<{ n: number; last: string | null }>()
  const text = ['mamoru:agent-owners:v1', acc.owners_json, acc.passkey_credential_id, set?.backup ?? '', set?.owners_json ?? '', String(rec?.n ?? 0), rec?.last ?? ''].join('\n')
  return hex(await sha256(text))
}

/**
 * The home Safe's owner set D1 expects (R9): the recorded set after a proven backup, else the set the account was created
 * with. Null when D1 does not know it (a backup proven but its set not yet recorded): consent then refuses.
 */
export async function expectedOwners(db: Db, accountKey: string): Promise<string | null> {
  const acc = await db.prepare('SELECT owners_json FROM accounts WHERE account_key = ?').bind(accountKey).first<{ owners_json: string }>()
  if (!acc) return null
  const set = await db.prepare('SELECT owners_json FROM account_owner_sets WHERE account_key = ?').bind(accountKey).first<{ owners_json: string | null }>()
  const json = set ? set.owners_json : acc.owners_json
  if (!json) return null
  try {
    const owners = JSON.parse(json) as unknown
    return Array.isArray(owners) && owners.length && owners.every((o) => typeof o === 'string') ? ownersKey(owners as string[]) : null
  } catch {
    return null
  }
}

export const verifierHash = async (v: string) => hex(await sha256(`mamoru:agent-consent-verifier:v1\n${v}`))
const VERIFIER = /^[A-Za-z0-9_-]{43}$/

/**
 * The owner approved the request with their passkey (agent/routes.ts checked the assertion). One approval per request.
 * Returns the one-time verifier for the approving browser's redirect only (its hash is stored), or null.
 */
export async function approveConsent(db: Db, idHash: string, userId: string, accountKey: string, now: Date): Promise<string | null> {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)))
  // RETURNING, not a change count: D1 and the test stand-in agree on it.
  const r = await db
    .prepare('UPDATE agent_consents SET approved_user_id = ?, approved_account_key = ?, approved_at = ?, verifier_hash = ? WHERE id_hash = ? AND approved_at IS NULL AND spent_at IS NULL AND expires_at >= ? RETURNING id_hash')
    .bind(userId, accountKey, unix(now), await verifierHash(verifier), idHash, unix(now))
    .first<{ id_hash: string }>()
  return r ? verifier : null
}

/**
 * Spends an approved consent once, for the MCP that holds its id and request hash, and creates its grant (R5, T3).
 * Anything else (unknown, expired, not approved, spent, other hash) gives null and spends nothing.
 */
export async function spendConsent(db: Db, id: string, requestHash: string, verifier: string, now: Date, env: AgentEnv, readOwners: OwnerReader): Promise<SpentConsent | null> {
  const row = await openConsentRow(db, id, now)
  // The environment is checked before anything is spent: a beta MCP never consumes a prod consent (shared D1).
  if (!row || row.env !== env || row.approved_at === null || !row.approved_user_id || !row.approved_account_key) return null
  if (typeof requestHash !== 'string' || !/^[0-9a-f]{64}$/.test(requestHash) || requestHash !== row.request_hash) return null
  if (typeof verifier !== 'string' || !VERIFIER.test(verifier) || !row.verifier_hash || (await verifierHash(verifier)) !== row.verifier_hash) return null
  const scopes = parseScopes(row.scopes.split(' '))
  if (!scopes) return null
  const owners = await ownersHash(db, row.approved_account_key)
  if (!owners) return null
  const home = await db.prepare('SELECT chain_id, address FROM accounts WHERE account_key = ?').bind(row.approved_account_key).first<{ chain_id: number; address: string }>()
  if (!home) return null
  // R9: the on-chain baseline is read now and must equal the set D1 expects. No answer, an unknown expected set or a
  // difference (a recovery done on-chain that D1 has not seen yet): no grant. The consent stays approved and unspent, so
  // the MCP can retry within its ten minutes. A baseline is never adopted later from a first read.
  const expected = await expectedOwners(db, row.approved_account_key)
  const onchain = await readOwners(home.chain_id, home.address).catch(() => null)
  if (!expected || !onchain || ownersKey(onchain) !== expected) {
    console.log(`agent consent not spent: owners ${!expected ? 'unknown in D1' : !onchain ? 'unread' : 'differ on-chain'} for ${row.approved_account_key}`)
    return null
  }
  const grantId = crypto.randomUUID()
  const t = unix(now)
  // One transaction: the claim, and the grant only if this call's claim took (the INSERT selects the row it just marked).
  await db.batch([
    db.prepare('UPDATE agent_consents SET spent_at = ?, grant_id = ? WHERE id_hash = ? AND spent_at IS NULL').bind(t, grantId, row.id_hash),
    db
      .prepare(
        'INSERT INTO agent_grants (grant_id, user_id, account_key, client_id, client_name, scopes, env, owners_hash, owners_onchain, owners_checked_at, owners_read_ok_at, created_at, expires_at) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM agent_consents WHERE id_hash = ? AND grant_id = ?',
      )
      .bind(grantId, row.approved_user_id, row.approved_account_key, row.client_id, row.client_name, scopes.join(' '), row.env, owners, expected, t, t, t, t + GRANT_TTL_SECONDS, row.id_hash, grantId),
  ])
  const made = await db.prepare('SELECT grant_id FROM agent_grants WHERE grant_id = ?').bind(grantId).first<{ grant_id: string }>()
  if (!made) return null
  await recordCalls(db, [{ grantId, tool: 'consent', outcome: 'ok', latencyMs: 0, at: now.toISOString() }], 'consent')
  return { grantId, userId: row.approved_user_id, accountKey: row.approved_account_key, env: row.env, scopes }
}

export type GrantRow = {
  grant_id: string
  user_id: string
  account_key: string
  client_id: string
  client_name: string
  scopes: string
  env: AgentEnv
  owners_hash: string
  owners_onchain: string | null
  owners_checked_at: number | null
  owners_read_ok_at: number | null
  created_at: number
  expires_at: number
  revoked_at: number | null
  revoked_reason: string | null
}

/** revokeGrant limited to grants of one environment (the MCP's RPC: a beta MCP never revokes a prod grant). */
export async function revokeGrantIn(db: Db, grantId: string, env: AgentEnv, reason: string, now: Date): Promise<void> {
  await db.prepare('UPDATE agent_grants SET revoked_at = ?, revoked_reason = ? WHERE grant_id = ? AND env = ? AND revoked_at IS NULL').bind(unix(now), reason.slice(0, 64), grantId, env).run()
}

export async function revokeGrant(db: Db, grantId: string, reason: string, now: Date): Promise<void> {
  await db.prepare('UPDATE agent_grants SET revoked_at = ?, revoked_reason = ? WHERE grant_id = ? AND revoked_at IS NULL').bind(unix(now), reason.slice(0, 64), grantId).run()
}

/**
 * The grant when it is still good for `env`: not revoked, not expired, the user still owns the account, and the owner
 * set unchanged. A change of owners revokes it here, so the next check fails fast too.
 */
export async function liveGrant(db: Db, grantId: string, env: AgentEnv, now: Date, readOwners: OwnerReader): Promise<GrantRow | null> {
  if (typeof grantId !== 'string' || !/^[0-9a-f-]{36}$/.test(grantId)) return null
  const g = await db.prepare('SELECT * FROM agent_grants WHERE grant_id = ?').bind(grantId).first<GrantRow>()
  if (!g || g.revoked_at !== null || g.env !== env) return null
  if (unix(now) > g.expires_at) {
    await revokeGrant(db, g.grant_id, 'expired', now)
    return null
  }
  const owner = await db.prepare('SELECT user_id FROM accounts WHERE account_key = ?').bind(g.account_key).first<{ user_id: string }>()
  if (!owner || owner.user_id !== g.user_id) {
    await revokeGrant(db, g.grant_id, 'owner', now)
    return null
  }
  if ((await ownersHash(db, g.account_key)) !== g.owners_hash) {
    await revokeGrant(db, g.grant_id, 'owners changed', now)
    return null
  }
  return onchainOwnersStillSame(db, g, now, readOwners)
}

/**
 * R9, T9: the D1 records can lag the chain (a recovery completed before its new owner signs in). Before answering, when
 * the last successful on-chain read is OWNER_CHECK_SECONDS old or more, the home Safe's owners are read again and
 * compared with the baseline verified at consent: a change revokes; a failed read answers nothing (not revoked) and is
 * retried after OWNER_RETRY_SECONDS. So an on-chain owner change stops reads within OWNER_CHECK_SECONDS, outage or not.
 */
async function onchainOwnersStillSame(db: Db, g: GrantRow, now: Date, readOwners: OwnerReader): Promise<GrantRow | null> {
  const t = unix(now)
  // A grant without a verified baseline is never completed by a later read (that read could follow an owner change).
  if (g.owners_onchain === null || g.owners_read_ok_at === null) return null
  if (t - g.owners_read_ok_at < OWNER_CHECK_SECONDS) return g
  const failedRecently = g.owners_checked_at !== null && g.owners_checked_at > g.owners_read_ok_at && t - g.owners_checked_at < OWNER_RETRY_SECONDS
  if (failedRecently) return null
  const home = await db.prepare('SELECT chain_id, address FROM accounts WHERE account_key = ?').bind(g.account_key).first<{ chain_id: number; address: string }>()
  const owners = home ? await readOwners(home.chain_id, home.address).catch(() => null) : null
  if (!owners) {
    await db.prepare('UPDATE agent_grants SET owners_checked_at = ? WHERE grant_id = ?').bind(t, g.grant_id).run()
    return null
  }
  const key = ownersKey(owners)
  if (g.owners_onchain !== key) {
    await revokeGrant(db, g.grant_id, 'owners changed onchain', now)
    return null
  }
  await db.prepare('UPDATE agent_grants SET owners_checked_at = ?, owners_read_ok_at = ? WHERE grant_id = ?').bind(t, t, g.grant_id).run()
  return { ...g, owners_checked_at: t, owners_read_ok_at: t }
}

/**
 * R8: a refresh token the MCP is about to exchange, spent once. Atomic in D1 (the primary key), so two concurrent uses
 * of one token cannot both pass. A second use revokes the whole grant and answers 'reused'.
 */
export async function spendRefresh(db: Db, grantId: string, tokenHash: string, now: Date, env: AgentEnv): Promise<'fresh' | 'reused'> {
  if (!/^[0-9a-f]{64}$/.test(tokenHash) || !/^[0-9a-f-]{36}$/.test(grantId)) return 'reused'
  // Only a live grant of this environment can be refreshed; anything else answers 'reused' (refuse) and writes nothing.
  const g = await db.prepare('SELECT env, revoked_at, expires_at FROM agent_grants WHERE grant_id = ?').bind(grantId).first<{ env: string; revoked_at: number | null; expires_at: number }>()
  if (!g || g.env !== env || g.revoked_at !== null || unix(now) > g.expires_at) return 'reused'
  if (Math.random() < 0.01) await db.prepare('DELETE FROM agent_refresh_spent WHERE spent_at < ?').bind(unix(now) - GRANT_TTL_SECONDS - 86400).run()
  const fresh = await db
    .prepare('INSERT INTO agent_refresh_spent (token_hash, grant_id, spent_at) VALUES (?, ?, ?) ON CONFLICT(token_hash) DO NOTHING RETURNING token_hash')
    .bind(tokenHash, grantId, unix(now))
    .first<{ token_hash: string }>()
  if (fresh) return 'fresh'
  await revokeGrant(db, grantId, 'refresh reuse', now)
  return 'reused'
}

const OUTCOMES = new Set(['ok', 'refused', 'limited', 'error', 'consent', 'revoked'])
const TOOL = /^[a-z_]{1,40}$/

/** R16, R17: writes call rows (at most 50 per call), dropping malformed ones; trims rows older than CALL_LOG_DAYS now and then. */
export async function recordCalls(db: Db, calls: readonly AgentCall[], forceOutcome?: 'consent', env?: AgentEnv): Promise<number> {
  let rows = calls.slice(0, 50).filter((c) => /^[0-9a-f-]{36}$/.test(c.grantId) && TOOL.test(c.tool) && OUTCOMES.has(forceOutcome ?? c.outcome) && Number.isFinite(Date.parse(c.at)))
  if (env && rows.length) {
    // The MCP's rows: only for grants of its own environment (shared D1).
    const ids = [...new Set(rows.map((c) => c.grantId))]
    const ok = new Set<string>()
    for (const id of ids) if (await db.prepare('SELECT 1 AS x FROM agent_grants WHERE grant_id = ? AND env = ?').bind(id, env).first()) ok.add(id)
    rows = rows.filter((c) => ok.has(c.grantId))
  }
  if (!rows.length) return 0
  await db.batch(
    rows.map((c) =>
      db
        .prepare('INSERT INTO agent_calls (grant_id, tool, outcome, latency_ms, amount, at) VALUES (?, ?, ?, ?, ?, ?)')
        .bind(c.grantId, c.tool, forceOutcome ?? c.outcome, Math.max(0, Math.min(600_000, Math.round(c.latencyMs || 0))), typeof c.amount === 'string' && /^\d{1,9}(\.\d{1,2})?$/.test(c.amount) ? c.amount : null, unix(new Date(c.at))),
    ),
  )
  if (Math.random() < 0.01) await db.prepare('DELETE FROM agent_calls WHERE at < ?').bind(unix(new Date()) - CALL_LOG_DAYS * 86400).run()
  return rows.length
}
