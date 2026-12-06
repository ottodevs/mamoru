import { Hono, type Context, type MiddlewareHandler } from 'hono'
import { deleteCookie, getSignedCookie, setSignedCookie } from 'hono/cookie'
import type { SessionView } from '@mamoru/domain'
import type { AppEnv } from '../context.ts'
import type { Db } from '../env.ts'
import { apiError } from '../errors.ts'
import { SIGNIN_LIMITS, allow, ipKey } from './rate-limit.ts'
import { readBody } from './owner-assertion.ts'
import { accountOfUser } from '../accounts/store.ts'
import { envOfHostname } from '../accounts/env-of-host.ts'
import { sha256 } from './webauthn.ts'

// otto/mamoru#485: /ops opens an account's Home and Portfolio read-only, as its owner sees them. /ops (behind its own
// Google sign-in) writes one row in ops_views for the operator and the account (migrations/d1/0042_ops_views.sql) and
// sends the operator to /ops-view#<token>. This module spends that link once and opens a read-only view session.
//
// What a view session can and cannot do:
// - It reads only what Home and Portfolio read, and only for the one account it was opened on: an allowlist of reads
//   (VIEW_READS, ACCOUNT_READS), the account signed into the cookie. Any other request is refused while its cookie is
//   in place (readOnlyGuard): every write except ending the view, any other read, any other account. Signing needs the owner's own passkey, which the operator does not
//   have, and every route that would take a signature is a POST.
// - It is not the owner's session: its own cookie, its own value shape and its own key, so its value can never pass as
//   a session cookie. It lasts VIEW_TTL_SECONDS and is never renewed. It is not counted as the owner's activity.
// - The link: 32 random bytes in the URL fragment (never sent to a server or a Referer), only its hash in D1, at most
//   ten minutes (CHECK in the table, checked again here), works once. The row is the record of the view.

export const OPS_VIEW_COOKIE = 'mamoru_ops_view'
/** How long a view stays open after its link was spent. Not renewed: a new view needs a new link from /ops. */
export const VIEW_TTL_SECONDS = 30 * 60
/** The table's CHECK says the same; checked again so a row written around it is still refused. */
export const LINK_MAX_TTL_SECONDS = 10 * 60
const LINK_TOKEN = /^[A-Za-z0-9_-]{43}$/
const LINK_LABEL = 'mamoru:ops-view:v1'
const USER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
/** The value starts with a tag a session cookie's value never has (it starts with a user id). */
const VALUE_TAG = 'view'

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
const unix = (d: Date) => Math.floor(d.getTime() / 1000)

/** What /ops stores for a view token: lowercase hex SHA-256 of `mamoru:ops-view:v1\n<token>`. */
export async function viewLinkHash(token: string): Promise<string> {
  return hex(await sha256(`${LINK_LABEL}\n${token}`))
}

/** The view cookie is signed with its own key, derived from the session secret, so no session cookie verifies as one. */
const viewKey = (secret: string) => `${secret}\n${LINK_LABEL}`

export type OpsView = { userId: string; accountKey: string; env: 'prod' | 'beta'; issued: number }
const ACCOUNT_KEY = /^[A-Za-z0-9_-]{1,128}$/

/** The view the request carries: a valid signature, the right shape, issued within VIEW_TTL_SECONDS. No D1 read. */
export async function opsViewOf(c: Context, secret: string, now: Date): Promise<OpsView | null> {
  const raw = await getSignedCookie(c, viewKey(secret), OPS_VIEW_COOKIE, 'host')
  if (!raw) return null
  const [tag, userId, accountKey, env, issued, extra] = raw.split(':')
  if (tag !== VALUE_TAG || extra !== undefined || !userId || !USER_ID.test(userId) || !accountKey || !ACCOUNT_KEY.test(accountKey) || !issued || !/^\d+$/.test(issued)) return null
  // A view opens on one app only (prod and beta share D1 and could share the secret): the one it was issued on.
  if ((env !== 'prod' && env !== 'beta') || envOfHostname(new URL(c.req.url).hostname) !== env) return null
  const age = unix(now) - Number(issued)
  if (age < 0 || age > VIEW_TTL_SECONDS) return null
  return { userId, accountKey, env, issued: Number(issued) }
}

const READS = new Set(['GET', 'HEAD'])
/** The only writes a view may send: opening a view (which replaces it) and ending it. */
const VIEW_ROUTES = new Set(['/api/auth/ops-view', '/api/auth/ops-view/end'])
/** Reads of no account that Home and Portfolio make. */
export const VIEW_READS = new Set(['/api/config', '/api/session', '/api/pools', '/api/apy', '/api/stats', '/api/ens'])
/**
 * Reads of the account that Home and Portfolio make, as /api/accounts/<key>/<read>. Left out on purpose: the recovery
 * kit, the report, the withdraw assets and the guardian and backup routes (an owner's flows, not the screens).
 */
export const ACCOUNT_READS = new Set(['dashboard', 'funding', 'other-chains', 'yield', 'value-series', 'vs-idle', 'ops', 'bridge-out', 'ethereum-sibling', 'recovery-requests'])
const ACCOUNT_PATH = /^\/api\/accounts\/([^/]+)\/([a-z-]+)$/

/** Whether the view may send this request: the guard asks first, the session again before it answers as the owner. */
export function viewAllowsRequest(c: Context, view: Pick<OpsView, 'accountKey'>): boolean {
  return viewAllows(c.req.method, c.req.path, new URL(c.req.url).searchParams, view)
}

/** Whether a view of `view.accountKey` may send this request. */
export function viewAllows(method: string, path: string, query: URLSearchParams, view: Pick<OpsView, 'accountKey'>): boolean {
  if (VIEW_ROUTES.has(path)) return method === 'POST'
  if (!READS.has(method)) return false
  const asked = query.get('accountKey')
  if (asked !== null && asked.toLowerCase() !== view.accountKey.toLowerCase()) return false
  if (VIEW_READS.has(path)) return true
  const m = ACCOUNT_PATH.exec(path)
  if (!m) return false
  let key: string
  try {
    key = decodeURIComponent(m[1]!)
  } catch {
    return false
  }
  return key.toLowerCase() === view.accountKey.toLowerCase() && ACCOUNT_READS.has(m[2]!)
}

/**
 * Refuses every request that is not a read while a view cookie is in place, and marks the reads it lets through as a
 * view (not the owner's activity). Runs before any route.
 */
export const readOnlyGuard: MiddlewareHandler<AppEnv> = async (c, next) => {
  const view = await opsViewOf(c, c.var.settings.sessionSecret, c.var.now())
  if (!view) return next()
  // Parsed once, here: the session (device-session.ts) reads this, so both always agree on whether a view is open.
  c.set('opsView', view)
  if (viewAllowsRequest(c, view)) return next()
  return apiError(c, 403, 'This is a read-only view from /ops. Nothing can be changed from it.', 'OPS_VIEW_READ_ONLY')
}

type ViewRow = { token_hash: string; account_key: string; viewer: string; env: string; created_at: number; expires_at: number; opened_at: number | null }

const linkInvalid = (c: Context, why: string) => {
  console.log(`ops view refused: ${why}`)
  return apiError(c, 404, 'This view link has expired or was already used. Open the account again from /ops.', 'OPS_VIEW_LINK_INVALID')
}

async function viewRow(db: Db, hash: string): Promise<ViewRow | null> {
  try {
    return await db.prepare('SELECT * FROM ops_views WHERE token_hash = ?').bind(hash).first<ViewRow>()
  } catch (e) {
    // Before the migration: no view exists, so every link reads as expired.
    if (/no such table/i.test(e instanceof Error ? e.message : String(e))) return null
    throw e
  }
}

export const opsViewRoutes = new Hono<AppEnv>()

/** Spends the link once and opens a read-only view of the link's account. */
opsViewRoutes.post('/', async (c) => {
  const now = c.var.now()
  const db = c.env.DB
  const ip = c.req.header('cf-connecting-ip') ?? 'unknown'
  if (!(await allow(db, await ipKey(c.var.settings.sessionSecret, ip), SIGNIN_LIMITS.perIp, now))) return apiError(c, 429, 'Too many attempts. Wait a few minutes and try again.', 'AUTH_RATE_LIMITED')
  const body = await readBody(c)
  const token = body?.link
  if (typeof token !== 'string' || !LINK_TOKEN.test(token)) return linkInvalid(c, 'link shape')
  const hash = await viewLinkHash(token)
  const row = await viewRow(db, hash)
  if (!row) return linkInvalid(c, 'link unknown')
  if (row.opened_at !== null) return linkInvalid(c, 'link used')
  if (row.expires_at <= unix(now) || row.expires_at - row.created_at > LINK_MAX_TTL_SECONDS || row.created_at > unix(now)) return linkInvalid(c, 'link expired')
  // prod and beta share D1: a link opens only on the app it was made for, for an account of that app.
  const here = envOfHostname(new URL(c.req.url).hostname)
  if (!here || row.env !== here) return linkInvalid(c, 'link env')
  const linked = await db.prepare('SELECT user_id, env FROM accounts WHERE account_key = ?').bind(row.account_key).first<{ user_id: string; env: string | null }>()
  if (!linked || !USER_ID.test(linked.user_id) || (linked.env ?? 'prod') !== here) return linkInvalid(c, 'link account')
  // The view opens on the account the owner's Home opens on (their Base account); a link made from one of the owner's
  // other sleeves opens the same screens. Only that account is readable from the view.
  const home = await accountOfUser(db, linked.user_id)
  if (!home || !ACCOUNT_KEY.test(home.account_key) || (home.env ?? 'prod') !== here) return linkInvalid(c, 'link account')
  const account = { user_id: linked.user_id, account_key: home.account_key }
  // Spent in one statement: a second request with the same link finds it opened.
  const spent = await db
    .prepare('UPDATE ops_views SET opened_at = ? WHERE token_hash = ? AND opened_at IS NULL RETURNING token_hash')
    .bind(unix(now), hash)
    .first<{ token_hash: string }>()
  if (!spent) return linkInvalid(c, 'link used')
  await setSignedCookie(c, OPS_VIEW_COOKIE, `${VALUE_TAG}:${account.user_id}:${account.account_key}:${here}:${unix(now)}`, viewKey(c.var.settings.sessionSecret), {
    prefix: 'host',
    path: '/',
    httpOnly: true,
    secure: true,
    sameSite: 'Strict',
    maxAge: VIEW_TTL_SECONDS,
  })
  // The operator's address is not logged: the row holds who asked.
  console.log(`ops view: opened for account ${row.account_key.slice(0, 8)}`)
  const view: Pick<SessionView, 'readOnly'> = { readOnly: true }
  return c.json(view)
})

/** Ends the view on this browser. Always answers ok: there may be nothing to end. */
opsViewRoutes.post('/end', (c) => {
  deleteCookie(c, OPS_VIEW_COOKIE, { prefix: 'host', path: '/', secure: true })
  return c.json({ ok: true as const })
})
