import type { Context } from 'hono'
import { getSignedCookie, setSignedCookie } from 'hono/cookie'
import type { Db } from '../env.ts'
import type { ProductAuthPort, ProductSession } from './port.ts'
import { viewAllowsRequest } from './ops-view.ts'
import type { AppEnv } from '../context.ts'
import { agentAllowsRequest } from '../agent/view.ts'

// Sprint candidate for ProductAuthPort: an anonymous device session, HMAC-SHA256 signed cookie.
// Open line 1 (Better Auth) stays open. A lost cookie is recovered by signing in with the owner passkey (auth/routes.ts).

export const SESSION_COOKIE = 'mamoru_session'
export const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60
/** otto/mamoru#504: a valid session older than this is issued again on the response (sliding session). */
export const SESSION_REFRESH_AFTER_SECONDS = 24 * 60 * 60
const COOKIE_PREFIX = 'host' as const
const USER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

export class DeviceSessionAuth implements ProductAuthPort {
  /** The user whose cookie is reissued when the response is committed; set by current(). */
  private refreshFor: string | null = null

  constructor(
    private readonly db: Db,
    private readonly secret: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async current(c: Context): Promise<ProductSession | null> {
    // otto/mamoru#485: a read-only /ops view, while open, is the only session of the request: never the browser's own
    // cookie, never renewed. It was validated once by readOnlyGuard; this reads that result and never parses again.
    // Defence in depth: a request outside what a view may send gets no session at all.
    // Spec 015 (otto/mamoru#556): an account MCP read is the only session of the request, read-only, never renewed,
    // and only inside its allowlist (checked again here, defence in depth). Never a cookie.
    const agent = (c as Context<AppEnv>).var.agentView
    if (agent) {
      if (!agentAllowsRequest(c, agent)) return null
      const owner = await this.db.prepare('SELECT user_id FROM users WHERE user_id = ?').bind(agent.userId).first<{ user_id: string }>()
      return owner ? { userId: owner.user_id, readOnly: true } : null
    }
    const view = (c as Context<AppEnv>).var.opsView
    if (view) {
      if (!viewAllowsRequest(c, view)) return null
      const owner = await this.db.prepare('SELECT user_id FROM users WHERE user_id = ?').bind(view.userId).first<{ user_id: string }>()
      return owner ? { userId: owner.user_id, readOnly: true } : null
    }
    const raw = await getSignedCookie(c, this.secret, SESSION_COOKIE, COOKIE_PREFIX)
    if (!raw) return null
    const [userId, issued] = raw.split(':')
    if (!userId || !USER_ID.test(userId) || !issued || !/^\d+$/.test(issued)) return null
    const age = Math.floor(this.now().getTime() / 1000) - Number(issued)
    if (age < 0 || age > SESSION_TTL_SECONDS) return null
    const row = await this.db.prepare('SELECT user_id, email FROM users WHERE user_id = ?').bind(userId).first<{ user_id: string; email: string | null }>()
    if (!row) return null
    // otto/mamoru#504: a user who lost their passkey keeps viewing their account as long as they come back within the
    // TTL. Same user, same attributes; only `issued` moves. The cookie still gives no power over funds.
    if (age > SESSION_REFRESH_AFTER_SECONDS) this.refreshFor = row.user_id
    return row.email ? { userId: row.user_id, email: row.email } : { userId: row.user_id }
  }

  async ensure(c: Context): Promise<ProductSession> {
    const existing = await this.current(c)
    if (existing) return existing
    const now = this.now()
    const userId = crypto.randomUUID()
    await this.db.prepare('INSERT INTO users (user_id, email, created_at) VALUES (?, NULL, ?)').bind(userId, now.toISOString()).run()
    await this.setCookie(c, userId)
    return { userId }
  }

  async bind(c: Context, userId: string): Promise<ProductSession> {
    await this.setCookie(c, userId)
    return { userId }
  }

  /**
   * Runs once the route has answered: reissues the session current() found older than a day. Done on the final
   * response (also a Response a route built by hand) and skipped when the route already set or cleared the cookie.
   */
  async commit(c: Context): Promise<void> {
    const userId = this.refreshFor
    this.refreshFor = null
    if (!userId) return
    if (c.res.headers.getSetCookie().some((v) => v.startsWith(`__Host-${SESSION_COOKIE}=`))) return
    await this.setCookie(c, userId)
  }

  private async setCookie(c: Context, userId: string): Promise<void> {
    await setSignedCookie(c, SESSION_COOKIE, `${userId}:${Math.floor(this.now().getTime() / 1000)}`, this.secret, {
      prefix: COOKIE_PREFIX,
      path: '/',
      httpOnly: true,
      secure: true,
      sameSite: 'Lax',
      maxAge: SESSION_TTL_SECONDS,
    })
  }
}
