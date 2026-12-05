import type { AgentPrincipal } from '@mamoru/agent-contract'
import type { Env, RateLimitBinding } from './env.ts'

// Spec 015 R15: per grant 60 tool calls a minute and 2,000 a day; per account, across its grants, 120 a minute.
//
// - Per minute: the Workers Rate Limiting binding (GRANT_MINUTE_LIMIT, ACCOUNT_MINUTE_LIMIT in wrangler.jsonc). It
//   counts per Cloudflare location and is eventually consistent, so a client spread over several locations can get a
//   little more than the limit; it never blocks a client that stays under it. Without the binding (tests, local dev)
//   the same window is counted in this isolate's memory.
// - Per day: a KV counter per grant and UTC day. KV is not atomic: concurrent calls can each read the same count, so
//   the cap can be overshot by the calls in flight at that moment (at most 60 a minute pass the minute limit first).
//   A write refused by KV's one-write-per-second-per-key limit is skipped, which under-counts by that call.

export const GRANT_PER_MINUTE = 60
export const ACCOUNT_PER_MINUTE = 120
export const GRANT_PER_DAY = 2000

export type LimitVerdict = { ok: true } | { ok: false; retryAfter: number; limit: 'grant-minute' | 'account-minute' | 'grant-day' }

/** A fixed one-minute window in memory, with the binding's interface. One per isolate; also the tests' stand-in. */
export class MemoryRateLimit implements RateLimitBinding {
  private readonly windows = new Map<string, { start: number; count: number }>()
  constructor(
    private readonly max: number,
    private readonly periodMs = 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  async limit({ key }: { key: string }): Promise<{ success: boolean }> {
    const t = this.now()
    const start = t - (t % this.periodMs)
    const w = this.windows.get(key)
    if (!w || w.start !== start) {
      if (this.windows.size > 10_000) this.windows.clear()
      this.windows.set(key, { start, count: 1 })
      return { success: true }
    }
    w.count += 1
    return { success: w.count <= this.max }
  }
}

const fallbackGrant = new MemoryRateLimit(GRANT_PER_MINUTE)
const fallbackAccount = new MemoryRateLimit(ACCOUNT_PER_MINUTE)

function secondsToNextMinute(now: number): number {
  return Math.max(1, 60 - Math.floor((now / 1000) % 60))
}

function utcDay(now: number): string {
  return new Date(now).toISOString().slice(0, 10)
}

function secondsToUtcMidnight(now: number): number {
  const d = new Date(now)
  const next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)
  return Math.max(1, Math.ceil((next - now) / 1000))
}

/** Counts one tool call against every limit; the first one over says when to retry. */
export async function takeCall(env: Env, principal: AgentPrincipal, now = Date.now()): Promise<LimitVerdict> {
  const dayKey = `mcp:day:${principal.grantId}:${utcDay(now)}`
  const used = Number((await env.OAUTH_KV.get(dayKey)) ?? '0') || 0
  if (used >= GRANT_PER_DAY) return { ok: false, retryAfter: secondsToUtcMidnight(now), limit: 'grant-day' }

  const grant = await (env.GRANT_MINUTE_LIMIT ?? fallbackGrant).limit({ key: `grant:${principal.grantId}` })
  if (!grant.success) return { ok: false, retryAfter: secondsToNextMinute(now), limit: 'grant-minute' }
  const account = await (env.ACCOUNT_MINUTE_LIMIT ?? fallbackAccount).limit({ key: `account:${principal.accountKey}` })
  if (!account.success) return { ok: false, retryAfter: secondsToNextMinute(now), limit: 'account-minute' }

  try {
    await env.OAUTH_KV.put(dayKey, String(used + 1), { expirationTtl: 2 * 24 * 3600 })
  } catch {
    // KV write rate limit on this key: under-count this call rather than fail it (see the note at the top).
  }
  return { ok: true }
}

/** Dynamic client registration per IP (spec 015 T8): 10 a minute per address. */
export const REGISTER_PER_MINUTE = 10
const fallbackRegister = new MemoryRateLimit(REGISTER_PER_MINUTE)

export async function takeRegistration(env: Env, ip: string): Promise<boolean> {
  const r = await (env.REGISTER_LIMIT ?? fallbackRegister).limit({ key: `register:${ip}` })
  return r.success
}

/** Authorization requests per IP (each opens a consent request on the app): 30 a minute per address. */
export const AUTHORIZE_PER_MINUTE = 30
const fallbackAuthorize = new MemoryRateLimit(AUTHORIZE_PER_MINUTE)

export async function takeAuthorize(env: Env, ip: string): Promise<boolean> {
  const r = await (env.AUTHORIZE_LIMIT ?? fallbackAuthorize).limit({ key: `authorize:${ip}` })
  return r.success
}
