// Spec 013 §4 with amendment A1: GET /api/stats, public (no session; it never sets c.var.accountKey, so no activity is
// recorded). One payload (snapshots, distributions, series), built from D1 only and passed through the k >= 3 guard
// before it is cached or sent.
// The cron builds the view after each yield-ledger pull and stores it in D1 (stats_views, one row per build shape), so a request reads one row
// instead of building it from every table: the edge cache is per data center and was cold for most visitors.
// Cached at the edge 300 s; rate-limited per hashed client address (STATS_READ_LIMIT); a D1 failure serves the cached
// copy with its own dataAsOf, else 503 STATS_UNAVAILABLE.
import { Hono } from 'hono'
import type { StatsView } from '@mamoru/domain'
import type { AppEnv } from '../context.ts'
import type { Db } from '../env.ts'
import { apiError } from '../errors.ts'
import { sha256 } from '../auth/webauthn.ts'
import { guardStats, lastPublished, ROUNDING, servedView, withheldReport } from './privacy.ts'
import { statsInput } from './queries.ts'

export type StatsCache = { match(key: string): Promise<Response | undefined>; put(key: string, res: Response): Promise<void> }

export const STATS_TTL_S = 300
/**
 * A stored view older than this is built again: the cron writes one every 10 minutes. otto/mamoru#595: built in the
 * background (waitUntil) while the request is answered with the stored view, as long as that is under STALE_SERVE_MS old.
 */
export const STORED_TTL_S = 15 * 60
/** Spec 013 A1: a figure read longer ago than an hour is hidden, so an older stored view is never served as is. */
export const STALE_SERVE_MS = 3_600_000

/** otto/mamoru#595: the build running in the background, one per isolate at a time. Exported for tests to wait on. */
let rebuilding: Promise<void> | null = null
export const statsRebuild = (): Promise<void> | null => rebuilding
const CACHE_CONTROL = 'public, max-age=60, s-maxage=300'

function workersCache(): StatsCache | null {
  return (globalThis as { caches?: { default?: StatsCache } }).caches?.default ?? null
}

export async function buildStatsView(db: Db, now: Date): Promise<StatsView> {
  const input = await statsInput(db, now)
  // otto/mamoru#518: which guard withheld which figure, one line per build (counts only, no owner or amount).
  const withheld = withheldReport(input)
  if (Object.keys(withheld).length) console.log(`stats: withheld ${JSON.stringify(withheld)}`)
  return guardStats(input)
}

/**
 * otto/mamoru#518: beta and production share D1, so both Workers' crons write this one row, newest first. While they run
 * different builds, one may know a figure the other does not (production before 646e90e had no apr30d): served as is,
 * the figure came and went with whichever cron wrote last. The row now carries the shape of the build that wrote it (the
 * snapshot figures it computes), and a Worker serves only a view of its own shape; another one is built again on the
 * request. Never served: the shape is not part of the public view.
 */
// otto/mamoru#595: `distributions:v3` marks the Other slice's parts with amounts (otto/mamoru#455); the shape is also the
// key of this build's row in stats_views, so a build never reads or overwrites another build's view.
export const STATS_VIEW_SHAPE = `${Object.keys(ROUNDING).sort().join(',')};distributions:v3`
/** A short tag of the shape for the edge cache key: beta and production are one zone, so they share caches.default. */
const shapeTag = (shape: string): string => {
  let h = 5381
  for (let i = 0; i < shape.length; i++) h = ((h * 33) ^ shape.charCodeAt(i)) >>> 0
  return h.toString(36)
}
// otto/mamoru#518 (v26e): `last=1`, a copy that carries the last published values; one cached by a build before it does not.
export const STATS_CACHE_KEY = `https://stats.internal/v1?shape=${shapeTag(STATS_VIEW_SHAPE)}&last=1`

/**
 * otto/mamoru#518 (prototype v26e): the row also keeps the last value published for each snapshot figure (`last`), carried
 * from the row it replaces (its published figures and its own `last`, whichever build wrote it), so a figure withheld
 * now is shown at its last value with its time. No new table: it rides in the one row's JSON, and a build that does
 * not know it ignores it. Never served as stored: `servedView` keeps only the figures withheld now.
 */
export async function storeStatsView(db: Db, view: StatsView, builtMs: number): Promise<void> {
  // Compare-and-set on the row it read (review r1): two builds that read the same row cannot both write, so a value one
  // of them published is never dropped by the other's `last`. The loser reads the row again and merges; a row newer
  // than this build wins as before.
  for (let attempt = 0; attempt < 3; attempt++) {
    let before: Partial<StatsView> | null = null
    let beforeMs = -1
    try {
      const row = await db.prepare('SELECT view_json, built_ms FROM stats_views WHERE shape = ?').bind(STATS_VIEW_SHAPE).first<{ view_json: string; built_ms: number }>()
      if (row) {
        beforeMs = row.built_ms
        if (beforeMs >= builtMs) return
        try {
          before = JSON.parse(row.view_json) as Partial<StatsView>
        } catch {
          before = null
        }
      }
    } catch {
      beforeMs = Number.NaN
    }
    if (Number.isNaN(beforeMs)) {
      // The row could not be read (review r2): not written blind, which would drop the values it keeps. The stored view
      // stays; the next cron writes again.
      console.log('stats: stored view not read, not replaced')
      return
    }
    // Review r6: only a row of this build's shape is carried. Another build may publish what this one withholds on purpose
    // (an APR from incomplete days): neither its figures nor its `last` become this build's "last confirmed" value.
    const same = (before as { shape?: string } | null)?.shape === STATS_VIEW_SHAPE
    const last = lastPublished(same ? before?.last : undefined, same ? before?.snapshots : undefined, view.last, view.snapshots)
    const json = JSON.stringify({ ...view, last, shape: STATS_VIEW_SHAPE })
    await db
      .prepare('INSERT INTO stats_views (shape, view_json, built_ms) VALUES (?, ?, ?) ON CONFLICT (shape) DO UPDATE SET view_json = excluded.view_json, built_ms = excluded.built_ms WHERE excluded.built_ms > stats_views.built_ms AND stats_views.built_ms = ?')
      .bind(STATS_VIEW_SHAPE, json, builtMs, beforeMs)
      .run()
    const now = await db.prepare('SELECT built_ms FROM stats_views WHERE shape = ?').bind(STATS_VIEW_SHAPE).first<{ built_ms: number }>()
    if (!now || now.built_ms >= builtMs) return
  }
  console.log('stats: view not stored, the row kept changing')
}

async function storedStatsView(db: Db): Promise<{ view: StatsView; builtMs: number } | null> {
  try {
    const row = await db.prepare('SELECT view_json, built_ms FROM stats_views WHERE shape = ?').bind(STATS_VIEW_SHAPE).first<{ view_json: string; built_ms: number }>()
    if (!row) return null
    const { shape, ...view } = JSON.parse(row.view_json) as StatsView & { shape?: string }
    if (shape !== STATS_VIEW_SHAPE) {
      console.log('stats: stored view is from another build, built again')
      return null
    }
    return { view, builtMs: row.built_ms }
  } catch {
    return null
  }
}

/** Cron: build the view and store it, so requests never wait for it. A failure leaves the last stored view. */
export async function refreshStatsView(db: Db, now: Date): Promise<void> {
  try {
    await storeStatsView(db, await buildStatsView(db, now), now.getTime())
  } catch (e) {
    console.error('stats: view not refreshed', e instanceof Error ? e.message : String(e))
  }
}

export function statsRoutes(cache: () => StatsCache | null = workersCache) {
  const stats = new Hono<AppEnv>()
  stats.get('/', async (c) => {
    const limiter = c.env.STATS_READ_LIMIT
    if (limiter) {
      const h = await sha256(`mamoru:stats-read:v1\n${c.var.settings.sessionSecret}\n${c.req.header('cf-connecting-ip') ?? 'unknown'}`)
      const ip = Array.from(h.slice(0, 12), (b) => b.toString(16).padStart(2, '0')).join('')
      let ok = true
      try {
        ok = (await limiter.limit({ key: ip })).success
      } catch {
        console.error('stats: rate limiter did not answer')
      }
      if (!ok) {
        c.header('retry-after', '60')
        return apiError(c, 429, 'Too many reads of the stats. Wait a minute and try again.', 'READ_RATE_LIMITED')
      }
    }
    const store = cache()
    const cached = await store?.match(STATS_CACHE_KEY).catch(() => undefined)
    const nowMs = c.var.now().getTime()
    const age = cached ? (nowMs - Number(cached.headers.get('x-stats-built') ?? 0)) / 1000 : Infinity
    if (cached && age < STATS_TTL_S) {
      c.header('cache-control', CACHE_CONTROL)
      return c.json(servedView((await cached.json()) as StatsView, c.var.now()))
    }
    // Kept at the edge for a day (the route decides freshness from x-stats-built), so a D1 outage can still serve it.
    const put = (view: StatsView, builtMs: number) =>
      store?.put(STATS_CACHE_KEY, new Response(JSON.stringify(view), { headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=86400', 'x-stats-built': String(builtMs) } })).catch(() => {})
    const stored = await storedStatsView(c.env.DB)
    if (stored && (nowMs - stored.builtMs) / 1000 < STORED_TTL_S) {
      await put(stored.view, stored.builtMs)
      c.header('cache-control', CACHE_CONTROL)
      return c.json(servedView(stored.view, c.var.now()))
    }
    // Build, store, and keep the newest at the edge: the cron may have stored a newer view while this one was built, and
    // the row read back carries the last published values (otto/mamoru#518).
    const buildAndStore = async (): Promise<{ view: StatsView; builtMs: number }> => {
      const view = await buildStatsView(c.env.DB, c.var.now())
      await storeStatsView(c.env.DB, view, nowMs).catch(() => {})
      const after = await storedStatsView(c.env.DB)
      const newest = after && after.builtMs >= nowMs ? after : { view, builtMs: nowMs }
      await put(newest.view, newest.builtMs)
      return newest
    }
    // otto/mamoru#595: a stored view past STORED_TTL_S but under an hour is served at once, and built again after the
    // answer (one build per isolate at a time). The visitor never waits for a build while a view A1 allows exists.
    if (stored && nowMs - stored.builtMs <= STALE_SERVE_MS) {
      if (!rebuilding) {
        rebuilding = buildAndStore()
          .then(() => undefined)
          .catch((e) => console.error('stats: not built', e instanceof Error ? e.message : String(e)))
          .finally(() => {
            rebuilding = null
          })
        try {
          c.executionCtx.waitUntil(rebuilding)
        } catch {
          // No ExecutionContext in this runtime (tests): the build still runs detached.
        }
      }
      // Not kept by any cache (review r1): a copy kept for minutes could outlive the hour A1 allows.
      c.header('cache-control', 'no-store')
      return c.json(servedView(stored.view, c.var.now()))
    }
    let newest: { view: StatsView; builtMs: number }
    try {
      newest = await buildAndStore()
    } catch (e) {
      console.error('stats: not built', e instanceof Error ? e.message : String(e))
      // A copy older than an hour holds figures A1 says to hide (stale): it is not served. The newer copy wins.
      const fresh = (builtMs: number) => nowMs - builtMs <= STALE_SERVE_MS
      const cachedMs = cached ? nowMs - age * 1000 : -Infinity
      if (stored && stored.builtMs >= cachedMs && fresh(stored.builtMs)) {
        c.header('cache-control', 'no-store')
        return c.json(servedView(stored.view, c.var.now()))
      }
      if (cached && fresh(cachedMs)) {
        c.header('cache-control', 'no-store')
        return c.json(servedView((await cached.json()) as StatsView, c.var.now()))
      }
      return apiError(c, 503, 'Stats are not available right now. Try again in a minute.', 'STATS_UNAVAILABLE')
    }
    c.header('cache-control', CACHE_CONTROL)
    return c.json(servedView(newest.view, c.var.now()))
  })
  return stats
}
