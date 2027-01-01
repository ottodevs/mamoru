import { SESSION_MARK } from '@mamoru/domain'
import type { Context } from 'hono'
import { deleteCookie, getSignedCookie, setCookie, setSignedCookie } from 'hono/cookie'
import type { Db } from '../env.ts'
import { b64url, hmac } from './challenge.ts'
import type { ProductAuthPort, ProductSession } from './port.ts'
import { viewAllowsRequest } from './ops-view.ts'
import type { AppEnv } from '../context.ts'
import { missingSchema } from '../ops-flags.ts'

// Sprint candidate for ProductAuthPort: an anonymous device session, HMAC-SHA256 signed cookie.
// The cookie is `<user id>:<issued, unix seconds>`, and `:<epoch>` after it once a signer was removed from the user's
// account (otto/mamoru#613, spec 018 RC-09): a cookie under the user's session epoch is no session any more.
// Open line 1 (Better Auth) stays open. A lost cookie is recovered by signing in with the owner passkey (auth/routes.ts).

export const SESSION_COOKIE = 'mamoru_session'
export const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60
/** otto/mamoru#504: a valid session older than this is issued again on the response (sliding session). */
export const SESSION_REFRESH_AFTER_SECONDS = 24 * 60 * 60
const COOKIE_PREFIX = 'host' as const
const USER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

/** otto/mamoru#682: what SESSION_MARK holds for this user. Under a key of its own, so it never passes for a signature of the session. */
export const markOf = async (secret: string, userId: string): Promise<string> => b64url((await hmac(await hmac(secret, 'mamoru session mark v1'), userId)).slice(0, 16))

/** Takes the session off this browser, and its mark with it. */
export function clearSession(c: Context): void {
  for (const name of [SESSION_COOKIE, SESSION_MARK]) deleteCookie(c, name, { prefix: COOKIE_PREFIX, path: '/', secure: true })
}

export class DeviceSessionAuth implements ProductAuthPort {
  /** Whose cookie is reissued when the response is committed, and at which epoch; set by current() and keep(). */
  private refreshFor: { userId: string; epoch: number } | null = null
  /** One request asks for its session more than once; the owners are read once. */
  private needed: Promise<number | null> | null = null

  constructor(
    private readonly db: Db,
    private readonly secret: string,
    private readonly now: () => Date = () => new Date(),
    /**
     * otto/mamoru#613: the epoch a session needs to be renewed, given the one it needs now, once the owners of the user's
     * home were read again (accounts/session-owners.ts). Null: they were not read, and nothing is renewed on a guess.
     */
    private readonly renewal: (userId: string, epoch: number) => Promise<number | null> = async (_, epoch) => epoch,
  ) {}

  async current(c: Context): Promise<ProductSession | null> {
    // otto/mamoru#485: a read-only /ops view, while open, is the only session of the request: never the browser's own
    // cookie, never renewed. It was validated once by readOnlyGuard; this reads that result and never parses again.
    // Defence in depth: a request outside what a view may send gets no session at all.
    const view = (c as Context<AppEnv>).var.opsView
    if (view) {
      if (!viewAllowsRequest(c, view)) return null
      const owner = await this.db.prepare('SELECT user_id FROM users WHERE user_id = ?').bind(view.userId).first<{ user_id: string }>()
      return owner ? { userId: owner.user_id, readOnly: true } : null
    }
    const raw = await getSignedCookie(c, this.secret, SESSION_COOKIE, COOKIE_PREFIX)
    if (!raw) return null
    const parts = raw.split(':')
    const [userId, issued, epoch = '0'] = parts
    if (parts.length > 3 || !userId || !USER_ID.test(userId) || !issued || !/^\d+$/.test(issued) || !/^\d{1,15}$/.test(epoch)) return null
    const age = Math.floor(this.now().getTime() / 1000) - Number(issued)
    if (age < 0 || age > SESSION_TTL_SECONDS) return null
    const row = await this.userOf(userId)
    if (!row) return null
    // otto/mamoru#613: a signer was removed since this session was opened. Refused before anything renews it.
    if (Number(epoch) < row.epoch) return null
    // otto/mamoru#504: a user who lost their passkey keeps viewing their account as long as they come back within the
    // TTL. Same user, same attributes; only `issued` moves. The cookie still gives no power over funds.
    // otto/mamoru#613: once a day the owners are read again first, so a signer removed outside Mamoru does not stay signed in.
    if (age > SESSION_REFRESH_AFTER_SECONDS) {
      const needed = await (this.needed ??= this.renewal(row.user_id, row.epoch))
      if (needed !== null && Number(epoch) < needed) return null
      if (needed !== null) this.refreshFor = { userId: row.user_id, epoch: needed }
    }
    return row.email ? { userId: row.user_id, email: row.email } : { userId: row.user_id }
  }

  /** The user and their session epoch: the highest of their accounts, 0 without one and until migration 0055 is applied. */
  private async userOf(userId: string): Promise<{ user_id: string; email: string | null; epoch: number } | null> {
    try {
      return await this.db
        .prepare('SELECT user_id, email, COALESCE((SELECT MAX(session_epoch) FROM accounts WHERE accounts.user_id = users.user_id), 0) AS epoch FROM users WHERE user_id = ?')
        .bind(userId)
        .first<{ user_id: string; email: string | null; epoch: number }>()
    } catch (e) {
      if (!missingSchema(e)) throw e
      const row = await this.db.prepare('SELECT user_id, email FROM users WHERE user_id = ?').bind(userId).first<{ user_id: string; email: string | null }>()
      return row && { ...row, epoch: 0 }
    }
  }

  async ensure(c: Context): Promise<ProductSession> {
    const existing = await this.current(c)
    if (existing) return existing
    const now = this.now()
    const userId = crypto.randomUUID()
    await this.db.prepare('INSERT INTO users (user_id, email, created_at) VALUES (?, NULL, ?)').bind(userId, now.toISOString()).run()
    await this.setCookie(c, userId, 0)
    return { userId }
  }

  async bind(c: Context, userId: string, epoch: number): Promise<ProductSession> {
    await this.setCookie(c, userId, epoch)
    return { userId }
  }

  keep(userId: string, epoch: number): void {
    this.refreshFor = { userId, epoch }
  }

  /**
   * Runs once the route has answered: reissues the session current() found older than a day, or keep() named. Done on the final
   * response (also a Response a route built by hand) and skipped when the route already set or cleared the cookie.
   */
  async commit(c: Context): Promise<void> {
    const session = this.refreshFor
    this.refreshFor = null
    if (!session) return
    if (c.res.headers.getSetCookie().some((v) => v.startsWith(`__Host-${SESSION_COOKIE}=`))) return
    await this.setCookie(c, session.userId, session.epoch)
  }

  private async setCookie(c: Context, userId: string, epoch: number): Promise<void> {
    const same = { prefix: COOKIE_PREFIX, path: '/', secure: true, sameSite: 'Lax', maxAge: SESSION_TTL_SECONDS } as const
    await setSignedCookie(c, SESSION_COOKIE, `${userId}:${Math.floor(this.now().getTime() / 1000)}${epoch > 0 ? `:${epoch}` : ''}`, this.secret, { ...same, httpOnly: true })
    setCookie(c, SESSION_MARK, await markOf(this.secret, userId), same)
  }
}
