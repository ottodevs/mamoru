// Worker -> operator link watch (otto/mamoru#207). Incident otto/mamoru#205: the operator's quick tunnel died in
// the lady outage and the Worker could not reach it for ~55 h; every watch ran on lady, the host that failed, so
// nothing said so. This one runs in the Worker cron (Cloudflare, not lady): each tick it probes the /health of
// every configured operator (OPERATOR_URL for Base, OPERATOR_URL_143 for Monad) and keeps one row per chain in
// operator_link_watch (migrations/d1/0019_operator_link_watch.sql).
//
// Prod and beta share D1 and both run the cron. Every transition is a conditional UPDATE ... RETURNING, so only
// the run that wins the row posts: one "down" alert after DOWN_AFTER_MS of failed probes, a reminder every
// REMIND_EVERY_MS while it lasts, and one "recovered" message when a probe answers again (only if a "down" was
// delivered; a blip shorter than DOWN_AFTER_MS says nothing). Channels: Mattermost #mamoru-ops and, if set,
// Telegram — Mattermost itself runs on lady, so Telegram is the path that survives a lady outage. Never throws.
//
// Chat text (otto/mamoru#525): a compact Markdown card (heading with icon, one summary line, at most 3 facts, what
// is needed from whom). The id of the "down" post is kept in operator_link_watch.alert_post_id together with the
// outage it belongs to (alert_post_outage = that outage's down_since); only that outage's reminder and "recovered"
// EDIT it (PUT /api/v4/posts/{id}/patch). An edit notifies nobody, so a reminder also adds one short reply in the
// card's thread that mentions the people who must act: an outage that still needs action is never silent. No id
// (columns not migrated yet, another outage's id, post gone, edit refused): a new post, as before. An edit that
// timed out (it may have landed) never adds a second card. Telegram has no edit here and keeps its plain messages.

import { BASE_CHAIN, MONAD_CHAIN, SUPPORTED_CHAINS } from '@mamoru/domain'
import type { Db, DbValue, Env } from './env.ts'
import type { OperatorFetch } from './yield-ledger.ts'

export const DOWN_AFTER_MS = 15 * 60_000
export const REMIND_EVERY_MS = 6 * 60 * 60_000
const PROBE_TIMEOUT_MS = 8_000
const POST_TIMEOUT_MS = 8_000

const chainName = (chainId: number) => SUPPORTED_CHAINS.find((c) => c.chainId === chainId)?.name ?? `chain ${chainId}`

/** The operators this Worker is configured to reach, by chain. */
export function watchedOperators(env: Env): { chainId: number; url: string }[] {
  const out: { chainId: number; url: string }[] = []
  if (env.OPERATOR_URL) out.push({ chainId: BASE_CHAIN.chainId, url: env.OPERATOR_URL })
  if (env.OPERATOR_URL_143) out.push({ chainId: MONAD_CHAIN.chainId, url: env.OPERATOR_URL_143 })
  return out
}

/**
 * GET /health (unsigned, the operator's own liveness answer). Up only on a 200 whose JSON says ok and names the
 * expected chain: a tunnel that answers for some other origin is as good as down. The reason never carries the
 * URL, which is a secret.
 */
export async function probeOperator(url: string, chainId: number, fetcher: OperatorFetch): Promise<{ up: true } | { up: false; reason: string }> {
  try {
    const res = await fetcher(url.replace(/\/+$/, '') + '/health', { method: 'GET', headers: { accept: 'application/json' }, signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) })
    if (res.status !== 200) return { up: false, reason: `http ${res.status}` }
    const body = (await res.json().catch(() => null)) as { ok?: unknown; chainId?: unknown } | null
    if (body?.ok !== true) return { up: false, reason: 'health not ok' }
    if (body.chainId !== chainId) return { up: false, reason: `wrong chain ${String(body.chainId)}` }
    return { up: true }
  } catch (e) {
    return { up: false, reason: e instanceof Error && e.name === 'TimeoutError' ? 'timeout' : 'unreachable' }
  }
}

/** Who a reminder pings in the chat: the ops alert rule (one mention when a human must act). */
export const REMINDER_MENTION = '@otto @rowan'

/**
 * What one alert says on each channel. `editPostId` is the chat post to rewrite instead of adding a new one.
 * `nudge`, on a reminder, is a short reply in that post's thread that mentions whoever must act (an edit alone
 * notifies nobody); when there is no post to edit, the new card carries the mention itself.
 */
export type Alert = { chat: string; telegram: string; editPostId?: string | null; nudge?: string }
export type Delivery = { delivered: boolean; postId?: string | null }
type Notify = (alert: Alert) => Promise<Delivery>

/** Posts to every configured channel; delivered when at least one took it. Tokens never reach the log. */
export function notifier(env: Env, fetcher: OperatorFetch): Notify {
  return async ({ chat, telegram, editPostId, nudge }) => {
    let delivered = false
    let postId: string | null = null
    if (env.MATTERMOST_URL && env.MATTERMOST_BOT_TOKEN && env.MATTERMOST_OPS_CHANNEL_ID) {
      const base = `${env.MATTERMOST_URL.replace(/\/+$/, '')}/api/v4/posts`
      const headers = { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${env.MATTERMOST_BOT_TOKEN}` }
      const post = async (message: string, rootId?: string): Promise<string | null | false> => {
        try {
          const res = await fetcher(base, { method: 'POST', headers, body: JSON.stringify({ channel_id: env.MATTERMOST_OPS_CHANNEL_ID, message, ...(rootId ? { root_id: rootId } : {}) }), signal: AbortSignal.timeout(POST_TIMEOUT_MS) })
          if (!res.ok) {
            console.error('operator-link-watch: mattermost http', res.status)
            return false
          }
          const data = (await res.json().catch(() => null)) as { id?: unknown } | null
          return typeof data?.id === 'string' && data.id !== '' ? data.id : null
        } catch {
          console.error('operator-link-watch: mattermost post failed')
          return false
        }
      }
      // 'ok' edited, 'refused' the server said no (post gone, edit window), 'unknown' timed out or the network
      // failed: the edit may have landed, so no second card is added for it.
      let edit: 'ok' | 'refused' | 'unknown' | null = null
      if (editPostId) {
        try {
          const res = await fetcher(`${base}/${encodeURIComponent(editPostId)}/patch`, { method: 'PUT', headers, body: JSON.stringify({ message: chat }), signal: AbortSignal.timeout(POST_TIMEOUT_MS) })
          edit = res.ok ? 'ok' : 'refused'
          if (!res.ok) console.error('operator-link-watch: mattermost edit http', res.status)
        } catch {
          edit = 'unknown'
          console.error('operator-link-watch: mattermost edit failed')
        }
      }
      if (edit === 'ok' || edit === 'unknown') {
        postId = editPostId ?? null
        if (!nudge) {
          if (edit === 'ok') delivered = true
        } else if ((await post(nudge, editPostId ?? undefined)) !== false) {
          // The reminder's ping, a reply in the card's thread, is what notifies: it alone makes a reminder delivered.
          delivered = true
        } else {
          // The ping failed: when in doubt, post. A new card carries the mention (a duplicate beats a silent outage).
          const id = await post(`${REMINDER_MENTION}\n${chat}`)
          if (id !== false) {
            delivered = true
            postId = id
          }
        }
      } else {
        // No post to edit, or the edit was refused: a new card, with the mention in it when this is a reminder.
        const id = await post(nudge ? `${REMINDER_MENTION}\n${chat}` : chat)
        if (id !== false) {
          delivered = true
          postId = id
        }
      }
    }
    if (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_ALERT_CHAT_ID) {
      try {
        const res = await fetcher(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ chat_id: env.TELEGRAM_ALERT_CHAT_ID, text: telegram, disable_web_page_preview: true }),
          signal: AbortSignal.timeout(POST_TIMEOUT_MS),
        })
        if (res.ok) delivered = true
        else console.error('operator-link-watch: telegram http', res.status)
      } catch {
        console.error('operator-link-watch: telegram post failed')
      }
    }
    return { delivered, postId }
  }
}

function minutes(ms: number): string {
  const m = Math.round(ms / 60_000)
  return m < 120 ? `${m} min` : `${(m / 60).toFixed(1)} h`
}

type WatchRow = { down_since: string | null; last_alert_at: string | null; alerted: number; alert_inflight: string | null; recovery_pending: string | null; alert_post_id?: string | null; alert_post_outage?: string | null }

const NO_COLUMN = /no such column/i

/** The chat card of an alert: heading, one line, facts, what is needed. Shared by the recovery watch (otto/mamoru#512). */
export const card = (icon: string, title: string, summary: string, facts: string[], ask: string) =>
  [`#### ${icon} ${title} · app`, summary, ...facts.map((f) => `- ${f}`), `**Qué necesito de ti:** ${ask}`].join('\n')

// A "recovered" waits this long at most for an in-flight "down" before it treats that send's run as dead. A send makes
// up to four calls in a row, each bounded by POST_TIMEOUT_MS (edit, thread reply or new card, Telegram, and the D1
// writes around them), so the bound is four of them plus a wide margin for D1 and the Worker's own scheduling.
export const INFLIGHT_MAX_MS = 4 * POST_TIMEOUT_MS + 90_000

/**
 * One chain, one tick. Exported for tests. Every send is claimed first with a conditional UPDATE on the value just
 * read (so one of two concurrent runs wins) and handed back when no channel delivered it, so the next tick retries:
 * a "down" puts last_alert_at back to what it was, a "recovered" puts recovery_pending back. `alerted` only ever
 * goes to 1 on a delivery, so a failed reminder never hides that the first alert went out.
 */
export async function watchOne(db: Db, chainId: number, probe: { up: true } | { up: false; reason: string }, notify: Notify, now: Date): Promise<void> {
  const name = chainName(chainId)
  const at = now.toISOString()
  await db.prepare(`INSERT INTO operator_link_watch (chain_id, checked_at) VALUES (?, ?) ON CONFLICT(chain_id) DO UPDATE SET checked_at = excluded.checked_at`).bind(chainId, at).run()
  // alert_post_id (otto/mamoru#525) may not be migrated yet: then it is simply never known and every alert is a new post.
  let postIdColumn = true
  const read = async () => {
    if (postIdColumn) {
      try {
        return await db.prepare(`SELECT down_since, last_alert_at, alerted, alert_inflight, recovery_pending, alert_post_id, alert_post_outage FROM operator_link_watch WHERE chain_id = ?`).bind(chainId).first<WatchRow>()
      } catch (e) {
        if (!NO_COLUMN.test(e instanceof Error ? e.message : String(e))) throw e
        postIdColumn = false
      }
    }
    return db.prepare(`SELECT down_since, last_alert_at, alerted, alert_inflight, recovery_pending FROM operator_link_watch WHERE chain_id = ?`).bind(chainId).first<WatchRow>()
  }
  /** Never throws: a lost post id only costs a new post instead of an edit. */
  const setPostId = async (sql: string, ...binds: DbValue[]) => {
    if (!postIdColumn) return
    try {
      await db.prepare(sql).bind(...binds).run()
    } catch (e) {
      if (NO_COLUMN.test(e instanceof Error ? e.message : String(e))) postIdColumn = false
      else console.error('operator-link-watch: could not keep the alert post id')
    }
  }

  if (probe.up) {
    let row = await read()
    if (row?.down_since) {
      // The outage ends here. One run clears it; it carries a pending "recovered" if a "down" was delivered or is
      // in flight on a concurrent run (alert_inflight set, alerted not yet): a spare "recovered" beats a lost
      // one. An older pending "recovered" is kept, never replaced, so its message counts from the first outage.
      await db
        .prepare(
          `UPDATE operator_link_watch SET down_since = NULL, last_error = NULL, last_alert_at = NULL, alerted = 0,
             recovery_pending = CASE WHEN alerted = 1 OR alert_inflight IS NOT NULL THEN COALESCE(recovery_pending, down_since) ELSE recovery_pending END
           WHERE chain_id = ? AND down_since = ?`,
        )
        .bind(chainId, row.down_since)
        .run()
      row = await read()
    }
    const pending = row?.recovery_pending
    if (!pending) return
    // Never ahead of an in-flight "down": the "recovered" must be the last word. It waits for the next tick.
    const claimed = await db
      .prepare(`UPDATE operator_link_watch SET recovery_pending = NULL WHERE chain_id = ? AND recovery_pending = ? AND (alert_inflight IS NULL OR alert_inflight <= ?) RETURNING chain_id`)
      .bind(chainId, pending, new Date(now.getTime() - INFLIGHT_MAX_MS).toISOString())
      .first()
    if (!claimed) return
    // Only a card of an outage this "recovered" closes: `pending` is the start of the earliest outage it covers, so a
    // card of that outage or a later one (before this recovery) is its own; an older outage's card is never rewritten.
    const cardOutage = row?.alert_post_id ? row.alert_post_outage ?? null : null
    const editPostId = cardOutage && cardOutage >= pending ? row!.alert_post_id! : null
    const ago = minutes(now.getTime() - Date.parse(pending))
    const sent = await notify({
      chat: card('✅', `Operador de ${name} recuperado`, `El Worker vuelve a alcanzar al operador; la caída empezó hace ${ago}.`, [], 'nada, se vigila solo'),
      telegram: `:white_check_mark: Mamoru: the Worker reaches the ${name} operator again (the outage began ${ago} ago).`,
      editPostId,
    })
    if (!sent.delivered) await db.prepare(`UPDATE operator_link_watch SET recovery_pending = ? WHERE chain_id = ? AND recovery_pending IS NULL`).bind(pending, chainId).run()
    // Cleared only if it still names the card just closed: a new outage's card stored meanwhile is kept.
    else if (editPostId) await setPostId(`UPDATE operator_link_watch SET alert_post_id = NULL, alert_post_outage = NULL WHERE chain_id = ? AND alert_post_id = ? AND alert_post_outage = ?`, chainId, editPostId, cardOutage)
    return
  }

  await db
    .prepare(`UPDATE operator_link_watch SET down_since = COALESCE(down_since, ?), last_error = ? WHERE chain_id = ?`)
    .bind(at, probe.reason, chainId)
    .run()
  const row = await read()
  if (!row?.down_since) return
  if (now.getTime() - Date.parse(row.down_since) < DOWN_AFTER_MS) return
  // Until a "down" of this outage is delivered, a claim older than INFLIGHT_MAX_MS is a dead run's: retry it, do
  // not wait REMIND_EVERY_MS for a warning nobody got.
  const wait = row.alerted === 1 ? REMIND_EVERY_MS : INFLIGHT_MAX_MS
  if (row.last_alert_at && now.getTime() - Date.parse(row.last_alert_at) < wait) return
  // Claim against the value just read (IS matches NULL too).
  const claimed = await db
    .prepare(`UPDATE operator_link_watch SET last_alert_at = ?, alert_inflight = ? WHERE chain_id = ? AND down_since = ? AND last_alert_at IS ? RETURNING chain_id`)
    .bind(at, at, chainId, row.down_since, row.last_alert_at)
    .first()
  if (!claimed) return
  const for_ = minutes(now.getTime() - Date.parse(row.down_since))
  const sent = await notify({
    chat: card(
      '🔴',
      `Operador de ${name} inalcanzable`,
      `El Worker no alcanza al operador desde hace ${for_}; los usuarios ven «No se pudo cargar tu saldo».`,
      [`Último sondeo: ${probe.reason}`, 'Este mismo aviso se actualiza mientras dure'],
      'Ot, revisar el túnel del operador en lady (otto/mamoru#205)',
    ),
    telegram:
      `:rotating_light: Mamoru: the Worker cannot reach the ${name} operator for ${for_} ` +
      `(last probe: ${probe.reason}). Users see "Could not load your balance". Check the operator tunnel on lady (otto/mamoru#205).`,
    // The reminder rewrites the first alert of THIS outage and pings in its thread; the first alert has no post to rewrite.
    editPostId: row.alerted === 1 && row.alert_post_outage === row.down_since ? row.alert_post_id ?? null : null,
    nudge: row.alerted === 1 ? `${REMINDER_MENTION} 🔴 El operador de ${name} sigue inalcanzable (${for_}). Revisar el túnel en lady.` : undefined,
  })
  const delivered = sent.delivered
  // The id is keyed to this outage. It replaces any older one: an older outage's pending "recovered" then finds
  // another outage on the id and posts anew instead of rewriting this outage's card.
  if (delivered && sent.postId && (sent.postId !== row.alert_post_id || row.alert_post_outage !== row.down_since)) {
    await setPostId(`UPDATE operator_link_watch SET alert_post_id = ?, alert_post_outage = ? WHERE chain_id = ? AND down_since = ?`, sent.postId, row.down_since, chainId, row.down_since)
  }
  await db.prepare(`UPDATE operator_link_watch SET alert_inflight = NULL WHERE chain_id = ? AND alert_inflight = ?`).bind(chainId, at).run()
  if (delivered) {
    await db.prepare(`UPDATE operator_link_watch SET alerted = 1 WHERE chain_id = ? AND down_since = ?`).bind(chainId, row.down_since).run()
  } else {
    // Nothing delivered: give the claim back so the next tick tries again; `alerted` keeps any earlier delivery.
    // If a concurrent recovery already turned this outage into a pending "recovered" on the strength of this send,
    // and no earlier "down" of it was delivered, take that back too: no "recovered" for a "down" nobody got.
    if (row.alerted !== 1) {
      await db.prepare(`UPDATE operator_link_watch SET recovery_pending = NULL WHERE chain_id = ? AND recovery_pending = ? AND down_since IS NULL`).bind(chainId, row.down_since).run()
    }
    await db.prepare(`UPDATE operator_link_watch SET last_alert_at = ? WHERE chain_id = ? AND last_alert_at = ?`).bind(row.last_alert_at, chainId, at).run()
  }
}

/** Cron entry: every configured operator, one after another. Never throws. */
export async function runOperatorLinkWatch(env: Env, fetcher: OperatorFetch, now: Date): Promise<void> {
  const notify = notifier(env, fetcher)
  for (const { chainId, url } of watchedOperators(env)) {
    try {
      await watchOne(env.DB, chainId, await probeOperator(url, chainId, fetcher), notify, now)
    } catch (e) {
      console.error('operator-link-watch: tick failed', chainId, e instanceof Error ? e.message : String(e))
    }
  }
}
