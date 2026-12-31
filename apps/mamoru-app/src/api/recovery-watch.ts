// otto/mamoru#512: recovery requests on the accounts' Safes, from the operators' watch to D1, the ops channel and the
// owner's Home.
//
// Each operator reads the recovery modules for every Safe it holds (apps/mamoru-operator/src/recovery-watch.ts) and
// serves what it found at GET /recoveries, signed like /metrics. This cron pull stores it in recovery_requests_by_module (one row
// per request: chain, Safe, module, executeAfter), which the Home banner and /ops read, and posts one ops alert per request: a card
// when it starts, the same card edited in place when it is cancelled or finalized (never a second card for the same
// state). The card follows the ops alert template of the link watch (operator-link-watch.ts: heading with icon, one line,
// at most 3 facts, what is needed from whom) and goes through its notifier (Mattermost edit by post id; Telegram, which
// has no edit here, gets one plain message per state).
//
// The Safes on Ethereum have no operator of their own: the one of Base reads them and says what it found in `others`
// (otto/mamoru#652). When it says nothing of them, nobody watches them, and ops is told as of any blind watch.
//
// The operator's answer is signed but its body is still untrusted input: every field is read one at a time and checked;
// an entry that does not parse is dropped. An end (cancelled | finalized) whose block is final is for good; before that, a
// later read of the chain that shows the request waiting opens its row again, with its notice and its card. Prod and beta share
// D1 and both run the cron: every send is claimed first with a conditional UPDATE (only the run that wins posts) and handed back
// when no channel took it, so the next tick retries. The cards of the requests are of production alone (RECOVERY_ALERTS). Never throws.
import { metricsSignature } from '@mamoru/operator-auth'
import { SUPPORTED_CHAINS, type Address, type RecoveryRequestView } from '@mamoru/domain'
import { RECOVERY_MODULE } from '@mamoru/account/guardian'
import { baseKeyOf } from '@mamoru/account/remote'
import { isFollower } from './accounts/follower.ts'
import type { AccountRow } from './accounts/store.ts'
import type { Db, Env } from './env.ts'
import { missingSchema } from './ops-flags.ts'
import { REMOTE_CHAINS } from './remote.ts'
import { BASE } from './sleeves.ts'
import type { OperatorFetch } from './yield-ledger.ts'
import { card, INFLIGHT_MAX_MS, notifier, REMINDER_MENTION, watchedOperators, type Alert, type Delivery } from './operator-link-watch.ts'

const ETHEREUM = 1
const PULL_TIMEOUT_MS = 15_000
/** Requests the operator may list per chain; more is not an answer this code trusts. */
const MAX_REQUESTS = 500
/** Alerts sent per cron run at most (the rest wait for the next run, in order). */
const ALERTS_PER_RUN = 20

const ADDRESS = /^0x[0-9a-fA-F]{40}$/
const UINT = /^[0-9]{1,20}$/
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/
const ACCOUNT_KEY = /^[0-9A-Za-z@._-]{1,80}$/

/** `dropped`: a reorganization took the block it was seen in, and it does not wait there. Nobody cancelled it, and what asked for it may still arrive. */
export type RecoveryStatus = 'pending' | 'cancelled' | 'finalized' | 'dropped'
const STATUSES: readonly unknown[] = ['pending', 'cancelled', 'finalized', 'dropped'] satisfies RecoveryStatus[]

/** One request as the operator reports it, checked. */
export type ReportedRecovery = {
  accountKey: string
  chainId: number
  safe: string
  /** otto/mamoru#615: the recovery module it waits on. An operator from before said none and knew the 7-day one. */
  module: string
  newOwners: string[]
  executeAfter: number
  startedAt: number
  status: RecoveryStatus
  firstSeenAt: string
  endedAt: string | null
  /** The block where it ended is final. An operator from before never says it. */
  final: boolean
  ours: boolean
  /** The operator's last successful read of the Safe (null before one this boot). */
  checkedAt: string | null
  /** otto/mamoru#652: what a Safe that follows an account's home was made of, as the operator says it: only `homeOf` tells whose it is. */
  remote?: unknown
  /** With which owners it was made, by the record that its operator has of it since then. */
  remoteOwners?: unknown
}

/** Ethereum has Safes of accounts and no operator: it is not one of the supported ones. */
const chainName = (chainId: number) => (chainId === ETHEREUM ? 'Ethereum' : SUPPORTED_CHAINS.find((c) => c.chainId === chainId)?.name ?? `chain ${chainId}`)

const isoOrUndefined = (v: unknown): string | undefined => (typeof v === 'string' && ISO.test(v) && !Number.isNaN(Date.parse(v)) ? v : undefined)

/** One entry of GET /recoveries, or null when any field is not what it must be. */
function reported(x: unknown, chainId: number): ReportedRecovery | null {
  if (typeof x !== 'object' || x === null) return null
  const o = x as Record<string, unknown>
  if (o.chainId !== chainId) return null
  if (typeof o.accountKey !== 'string' || !ACCOUNT_KEY.test(o.accountKey)) return null
  if (typeof o.safe !== 'string' || !ADDRESS.test(o.safe)) return null
  const module = o.module === undefined ? RECOVERY_MODULE : o.module
  if (typeof module !== 'string' || !ADDRESS.test(module)) return null
  if (!Array.isArray(o.newOwners) || o.newOwners.length < 1 || o.newOwners.length > 20 || !o.newOwners.every((a) => typeof a === 'string' && ADDRESS.test(a))) return null
  if (typeof o.executeAfter !== 'string' || !UINT.test(o.executeAfter) || typeof o.startedAt !== 'string' || !UINT.test(o.startedAt)) return null
  const executeAfter = Number(o.executeAfter)
  const startedAt = Number(o.startedAt)
  if (!Number.isSafeInteger(executeAfter) || executeAfter <= 0 || !Number.isSafeInteger(startedAt) || startedAt > executeAfter) return null
  if (!STATUSES.includes(o.status)) return null
  const status = o.status as RecoveryStatus
  if (typeof o.firstSeenAt !== 'string' || !ISO.test(o.firstSeenAt) || Number.isNaN(Date.parse(o.firstSeenAt))) return null
  const endedAt = o.endedAt === undefined || o.endedAt === null ? null : typeof o.endedAt === 'string' && ISO.test(o.endedAt) && !Number.isNaN(Date.parse(o.endedAt)) ? o.endedAt : undefined
  if (endedAt === undefined) return null
  if (o.status !== 'pending' && endedAt === null) return null
  if (typeof o.ours !== 'boolean') return null
  const checkedAt = o.checkedAt === undefined || o.checkedAt === null ? null : isoOrUndefined(o.checkedAt)
  if (checkedAt === undefined) return null
  return { accountKey: o.accountKey, chainId, safe: o.safe.toLowerCase(), module: module.toLowerCase(), newOwners: (o.newOwners as string[]).map((a) => a.toLowerCase()), executeAfter, startedAt, status, firstSeenAt: o.firstSeenAt, final: o.status !== 'pending' && o.final === true, endedAt, ours: o.ours, checkedAt, ...(o.remote === undefined ? {} : { remote: o.remote, remoteOwners: o.remoteOwners }) }
}

/** GET /recoveries's body, checked. `requests` keeps the entries that parse; `dropped` counts the others (a health fault). */
export type RecoveriesAnswer = { requests: ReportedRecovery[]; dropped: number; passAt: string | null }

/** Null when it is not an answer for this chain. */
export function parseRecoveriesAnswer(raw: unknown, chainId: number): RecoveriesAnswer | null {
  if (typeof raw !== 'object' || raw === null) return null
  const o = raw as Record<string, unknown>
  if (o.chainId !== chainId || !Array.isArray(o.requests) || o.requests.length > MAX_REQUESTS) return null
  const passAt = o.passAt === null || o.passAt === undefined ? null : (isoOrUndefined(o.passAt) ?? null)
  const requests: ReportedRecovery[] = []
  let dropped = 0
  for (const x of o.requests) {
    const r = reported(x, chainId)
    if (r) requests.push(r)
    else {
      dropped++
      console.error('recovery-watch: an entry of GET /recoveries did not parse, dropped', chainId)
    }
  }
  return { requests, dropped, passAt }
}

/** The entries of GET /recoveries that parse, or null when it is not an answer for this chain. */
export function parseRecoveries(raw: unknown, chainId: number): ReportedRecovery[] | null {
  return parseRecoveriesAnswer(raw, chainId)?.requests ?? null
}

/** What an operator says of another network that it watches, as `parseRecoveriesAnswer` takes it; undefined when it says nothing of it. */
const saidOf = (raw: unknown, chainId: number): unknown => {
  const { others } = (raw ?? {}) as { others?: unknown }
  return Array.isArray(others) ? others.find((o) => (o as { chainId?: unknown } | null)?.chainId === chainId) : undefined
}

/** The operator's GET /recoveries, signed like /metrics. Null when it is unreachable or answers anything but 200. */
export async function fetchRecoveries(operatorUrl: string, secret: string, fetcher: OperatorFetch, now: Date): Promise<unknown> {
  const path = '/recoveries'
  const sig = await metricsSignature(secret, 'GET', path, Math.floor(now.getTime() / 60_000))
  try {
    const res = await fetcher(operatorUrl.replace(/\/+$/, '') + path, { method: 'GET', headers: { 'x-mamoru-sig': sig, accept: 'application/json' }, signal: AbortSignal.timeout(PULL_TIMEOUT_MS) })
    if (res.status !== 200) {
      console.error('recovery-watch: GET /recoveries http', res.status)
      return null
    }
    return await res.json()
  } catch (e) {
    console.error('recovery-watch: GET /recoveries unreachable', e instanceof Error && e.name === 'TimeoutError' ? 'timeout' : 'error')
    return null
  }
}

/**
 * What is reported takes the place of what is kept: the row waits, or its end is not for good and this one was read waiting after it, or
 * says how it ended. That a finalized one was cancelled is taken only once it is for good: until then it is the one to look at.
 */
const NEWER = `(recovery_requests_by_module.status = 'pending' OR (recovery_requests_by_module.ended_final = 0 AND CASE
  WHEN excluded.status = 'pending' THEN excluded.checked_at > recovery_requests_by_module.ended_at
  WHEN excluded.status = 'cancelled' AND recovery_requests_by_module.status = 'finalized' THEN excluded.ended_final = 1
  ELSE 1 END))`

/**
 * otto/mamoru#652: whose each Safe without a row was found to be, by its network and address. Null: the column is not there yet. Everything else of
 * the watch goes on as before it then: a request that is not stored or not shown is worse than one on Monad that its owner does not see yet.
 */
async function homesKnown(db: Db): Promise<Map<string, string> | null> {
  try {
    const { results } = await db.prepare('SELECT DISTINCT chain_id, safe, home_key FROM recovery_requests_by_module WHERE home_key IS NOT NULL').all<{ chain_id: number; safe: string; home_key: string }>()
    return new Map(results.map((r) => [`${r.chain_id} ${r.safe}`, r.home_key]))
  } catch (e) {
    if (!missingSchema(e)) throw e
    return noHomeKey(null)
  }
}
/** Said, and `known` is the answer. */
function noHomeKey<T>(known: T): T {
  console.error('recovery-watch: recovery_requests_by_module.home_key is not there: whose is a Safe on Monad that follows a home is not kept')
  return known
}

/** Whether that Safe was found to be the one that follows this home. Its keys can have changed more than once since, and its owner is shown what waits there. */
export async function watchedAsOf(db: Db, home: Pick<AccountRow, 'account_key'>, chainId: number, safe: string): Promise<boolean> {
  try {
    return !!(await db.prepare('SELECT 1 AS found FROM recovery_requests_by_module WHERE chain_id = ? AND safe = ? AND home_key = ? LIMIT 1').bind(chainId, safe.toLowerCase(), home.account_key).first())
  } catch (e) {
    if (!missingSchema(e)) throw e
    return noHomeKey(false)
  }
}

/**
 * The home of a Safe that has no row of its own, whose key names it (`v4RemoteAccountKey`): the row that key names, and only when its own
 * keys give that very address with what its operator says it was made of (`isFollower`). That operator is the one that reports it, and says it from
 * its own record of that Safe, so nobody else has to answer for it to be found. Null: it was not worked out, and nobody's Home shows it.
 * `known`: what was worked out before, which is not asked again.
 */
async function homeOf(db: Db, r: ReportedRecovery, known: ReadonlyMap<string, string>, now: Date): Promise<string | null> {
  if (r.remote === undefined || !REMOTE_CHAINS.includes(r.chainId)) return null
  const key = baseKeyOf(r.accountKey, r.chainId)
  if (key && known.get(`${r.chainId} ${r.safe}`) === key) return key
  const home = key ? await db.prepare('SELECT * FROM accounts WHERE account_key = ? AND chain_id = ?').bind(key, BASE).first<AccountRow>() : null
  if (!home) return null
  if (await isFollower(db, home, { chainId: r.chainId, address: r.safe as Address, spec: r.remote, owners: r.remoteOwners })) return home.account_key
  // While it waits its owner is not told, and only somebody who looks can say why: the first time, and once an hour.
  if (r.status !== 'pending') return null
  const last = await db.prepare('SELECT MAX(updated_at) AS at FROM recovery_requests_by_module WHERE chain_id = ? AND safe = ?').bind(r.chainId, r.safe).first<{ at: string | null }>()
  const hour = (at: string) => at.slice(0, 13)
  if (!last?.at || hour(last.at) !== hour(now.toISOString())) console.error(`[alert] recovery-watch: a recovery waits on ${r.safe} (chain ${r.chainId}), which says that it follows ${home.account_key} and is of no owners that account has or had: not shown to its owner`)
  return null
}

/**
 * Upserts what one operator reported. A row's account never changes once written, and its start only while it is pending (the
 * operator dates it once it knows the module's wait); `ours` moves only from 0 to 1. Its end stays once its block is final;
 * until then what a later read of the chain shows takes its place, and one that waits again is shown again to its owner.
 */
export async function storeRecoveries(db: Db, list: readonly ReportedRecovery[], now: Date): Promise<void> {
  if (!list.length) return
  const at = now.toISOString()
  const homes = await homesKnown(db)
  for (const r of list) {
    await db
      .prepare(
        `INSERT INTO recovery_requests_by_module (chain_id, safe, module, execute_after, account_key, started_at, new_owners, ours, status, first_seen_at, ended_at, ended_final, updated_at, checked_at${homes ? ', home_key' : ''})
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${homes ? ', ?' : ''})
         ON CONFLICT(chain_id, safe, module, execute_after) DO UPDATE SET
           started_at = CASE WHEN recovery_requests_by_module.status = 'pending' THEN excluded.started_at ELSE recovery_requests_by_module.started_at END,
           status = CASE WHEN ${NEWER} THEN excluded.status ELSE recovery_requests_by_module.status END,
           ended_at = CASE WHEN ${NEWER} THEN excluded.ended_at ELSE recovery_requests_by_module.ended_at END,
           ended_final = MAX(recovery_requests_by_module.ended_final, excluded.ended_final),
           cancel_claimed_at = CASE WHEN recovery_requests_by_module.status <> 'pending' AND excluded.status = 'pending' AND ${NEWER} THEN NULL ELSE recovery_requests_by_module.cancel_claimed_at END,
           ours = MAX(recovery_requests_by_module.ours, excluded.ours),
           checked_at = CASE WHEN excluded.status = 'pending' AND (recovery_requests_by_module.checked_at IS NULL OR excluded.checked_at > recovery_requests_by_module.checked_at) THEN excluded.checked_at ELSE recovery_requests_by_module.checked_at END,
           ${homes ? 'home_key = COALESCE(recovery_requests_by_module.home_key, excluded.home_key),' : ''}
           updated_at = excluded.updated_at`,
      )
      .bind(r.chainId, r.safe, r.module, r.executeAfter, r.accountKey, r.startedAt, JSON.stringify(r.newOwners), r.ours ? 1 : 0, r.status, r.firstSeenAt, r.endedAt, r.final ? 1 : 0, at, r.status === 'pending' ? r.checkedAt : null, ...(homes ? [await homeOf(db, r, homes, now)] : []))
      .run()
  }
}

export type RecoveryRow = {
  chain_id: number
  safe: string
  module: string
  execute_after: number
  account_key: string
  started_at: number
  new_owners: string
  ours: number
  status: RecoveryStatus
  alert_state: RecoveryStatus | null
  alert_post_id: string | null
  alert_inflight: string | null
}

/** A unix second as the ops channel reads it. */
const utc = (s: number) => `${new Date(s * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC`
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`

/** The ops alert for a request in its current state: one card per request, the same card rewritten when it ends. */
export function recoveryAlert(row: Pick<RecoveryRow, 'chain_id' | 'safe' | 'account_key' | 'started_at' | 'execute_after' | 'new_owners' | 'ours' | 'status'>): Pick<Alert, 'chat' | 'telegram'> {
  const chain = chainName(row.chain_id)
  const key = row.account_key.slice(0, 8)
  let owners: string[] = []
  try {
    owners = (JSON.parse(row.new_owners) as string[]).map(short)
  } catch {
    owners = []
  }
  const ours = row.ours === 1
  const origin = ours ? 'La pidió el archivo de recuperación desde la app' : 'Mamoru no la relayó: el archivo de recuperación la firmó fuera de la app'
  const facts = [`Safe: \`${row.safe}\``, `Nuevos dueños: ${owners.join(', ') || '?'}`, origin]
  if (row.status === 'pending') {
    return {
      chat: [
        REMINDER_MENTION,
        card(
          ours ? '🛡️' : '🚨',
          ours ? 'Recuperación iniciada en una cuenta' : 'Recuperación NO pedida a Mamoru en una cuenta',
          `Se inició una recuperación de la cuenta \`${key}\` en ${chain} el ${utc(row.started_at)}; se completa el ${utc(row.execute_after)} si nadie la cancela.`,
          facts,
          `Ot o Rowan, confirmar con el titular que fue él; si no, que la cancele desde su Home antes del ${utc(row.execute_after)}. Este aviso se edita cuando termine`,
        ),
      ].join('\n'),
      telegram: `Mamoru: a recovery of account ${key} on ${chain} started ${utc(row.started_at)} and completes ${utc(row.execute_after)} unless cancelled (${ours ? 'relayed by Mamoru' : 'NOT relayed by Mamoru'}). Confirm with the owner.`,
    }
  }
  if (row.status === 'cancelled') {
    return {
      chat: card('✅', 'Recuperación cancelada', `La recuperación de la cuenta \`${key}\` en ${chain}, iniciada el ${utc(row.started_at)}, se canceló; los dueños no cambiaron.`, facts, 'nada'),
      telegram: `Mamoru: the recovery of account ${key} on ${chain} (started ${utc(row.started_at)}) was cancelled.`,
    }
  }
  if (row.status === 'dropped') {
    return {
      chat: card('↩️', 'Recuperación que no quedó en la cadena', `La recuperación de la cuenta \`${key}\` en ${chain}, iniciada el ${utc(row.started_at)}, ya no está en la cadena: una reorganización quitó su bloque. Nadie la canceló y puede volver a entrar.`, facts, 'nada, si vuelve a entrar este aviso cambia'),
      telegram: `Mamoru: the recovery of account ${key} on ${chain} (started ${utc(row.started_at)}) is no longer on chain: a reorganization took its block. Nobody cancelled it, and it can land again.`,
    }
  }
  return {
    chat: card(
      ours ? '✅' : '🔴',
      'Recuperación completada',
      `La recuperación de la cuenta \`${key}\` en ${chain}, iniciada el ${utc(row.started_at)}, se completó: los nuevos dueños controlan esa cuenta.`,
      facts,
      ours ? 'nada, el operador la siguió' : 'Ot, revisar ya: Mamoru no relayó esta recuperación',
    ),
    telegram: `Mamoru: the recovery of account ${key} on ${chain} (started ${utc(row.started_at)}) was finalized; the new owners control it${ours ? '' : ' (NOT relayed by Mamoru)'}.`,
  }
}

type Notify = (alert: Alert) => Promise<Delivery>

/**
 * One alert for one row whose card does not show its status yet. Claimed first against what was read (a concurrent run
 * loses), sent as an edit of the row's card when there is one, and recorded only once a channel took it; otherwise the
 * claim is handed back for the next run. Exported for tests.
 */
export async function alertOne(db: Db, row: RecoveryRow, notify: Notify, now: Date): Promise<boolean> {
  const at = now.toISOString()
  const stale = new Date(now.getTime() - INFLIGHT_MAX_MS).toISOString()
  const pk = [row.chain_id, row.safe, row.module, row.execute_after] as const
  const claimed = await db
    .prepare(
      `UPDATE recovery_requests_by_module SET alert_inflight = ?
       WHERE chain_id = ? AND safe = ? AND module = ? AND execute_after = ? AND status = ? AND alert_state IS ? AND alert_post_id IS ? AND (alert_inflight IS NULL OR alert_inflight <= ?)
       RETURNING chain_id`,
    )
    .bind(at, ...pk, row.status, row.alert_state, row.alert_post_id, stale)
    .first()
  if (!claimed) return false
  // The card of this request, when one was delivered with an id: rewritten, never a second one.
  const sent = await notify({ ...recoveryAlert(row), editPostId: row.alert_post_id })
  if (sent.delivered) {
    await db
      .prepare(`UPDATE recovery_requests_by_module SET alert_state = ?, alert_post_id = COALESCE(?, alert_post_id), alert_inflight = NULL WHERE chain_id = ? AND safe = ? AND module = ? AND execute_after = ? AND alert_inflight = ?`)
      .bind(row.status, sent.postId ?? null, ...pk, at)
      .run()
  } else {
    await db.prepare(`UPDATE recovery_requests_by_module SET alert_inflight = NULL WHERE chain_id = ? AND safe = ? AND module = ? AND execute_after = ? AND alert_inflight = ?`).bind(...pk, at).run()
  }
  return sent.delivered
}

/**
 * Every row whose card does not show its status yet, oldest first, a few per run. A Worker from before files the requests in
 * recovery_requests and sends its cards from there: what it sent for a request is that request's card, never sent again.
 */
export async function alertPending(db: Db, notify: Notify, now: Date): Promise<void> {
  // Those rows name no module and stand for the 7-day one, as in the migration. The same request has the same new owners too.
  const same = `FROM recovery_requests o WHERE o.chain_id = recovery_requests_by_module.chain_id AND o.safe = recovery_requests_by_module.safe AND o.execute_after = recovery_requests_by_module.execute_after AND o.new_owners = recovery_requests_by_module.new_owners`
  await db
    .prepare(`UPDATE recovery_requests_by_module SET (alert_state, alert_post_id) = (SELECT o.alert_state, o.alert_post_id ${same}) WHERE module = ? AND alert_state IS NULL AND alert_inflight IS NULL AND EXISTS (SELECT 1 ${same})`)
    .bind(RECOVERY_MODULE.toLowerCase())
    .run()
  const { results } = await db
    .prepare(
      `SELECT chain_id, safe, module, execute_after, account_key, started_at, new_owners, ours, status, alert_state, alert_post_id, alert_inflight
       FROM recovery_requests_by_module WHERE alert_state IS NULL OR alert_state <> status
       ORDER BY (status = 'pending' AND alert_state IS NULL) DESC, first_seen_at LIMIT ?`,
    )
    .bind(ALERTS_PER_RUN)
    .all<RecoveryRow>()
  for (const row of results) {
    try {
      await alertOne(db, row, notify, now)
    } catch (e) {
      console.error('recovery-watch: alert failed', row.chain_id, e instanceof Error ? e.message : String(e))
    }
  }
}

/** How long the watch of a chain may go without a healthy answer before ops is told it is blind. */
export const BLIND_AFTER_MS = 30 * 60_000

type Health = { ok: true } | { ok: false; reason: string }

/** Whether one answer of an operator's watch is a healthy one: it came, parsed whole, and its last complete pass is recent. */
export function answerHealth(answer: RecoveriesAnswer | null, now: Date): Health {
  if (!answer) return { ok: false, reason: 'no answer from GET /recoveries' }
  if (answer.dropped > 0) return { ok: false, reason: `${answer.dropped} entries did not parse` }
  if (!answer.passAt) return { ok: false, reason: 'no complete pass yet' }
  if (now.getTime() - Date.parse(answer.passAt) > BLIND_AFTER_MS) return { ok: false, reason: `last complete pass at ${answer.passAt}` }
  return { ok: true }
}

type HealthRow = { bad_since: string | null; last_reason: string | null; last_ok_at: string | null; alert_state: 'blind' | null; alert_post_id: string | null; alert_inflight: string | null }

/** The ops card of a blind watch, and the same card once it sees again. */
export function blindAlert(chainId: number, kind: 'blind' | 'clear', since: string, reason: string | null, now: Date): Pick<Alert, 'chat' | 'telegram'> {
  const chain = chainName(chainId)
  if (kind === 'blind') {
    const mins = Math.round((now.getTime() - Date.parse(since)) / 60_000)
    return {
      chat: [
        REMINDER_MENTION,
        card('🔴', `Vigilancia de recuperaciones ciega en ${chain}`, `El Worker no recibe una lectura completa de las peticiones de recuperación de ${chain} desde hace ${mins} min; una recuperación iniciada ahora no avisaría.`, [`Motivo: ${reason ?? '?'}`, 'Este mismo aviso se edita cuando vuelva a ver'], 'Ot, revisar el operador y su RPC'),
      ].join('\n'),
      telegram: `Mamoru: the recovery request watch on ${chain} has had no complete read for ${mins} min (${reason ?? '?'}). Check the operator and its RPC.`,
    }
  }
  return {
    chat: card('✅', `Vigilancia de recuperaciones de ${chain} recuperada`, 'El Worker vuelve a recibir lecturas completas de las peticiones de recuperación.', [], 'nada, se vigila sola'),
    telegram: `Mamoru: the recovery request watch on ${chain} reads again.`,
  }
}

/**
 * One chain's health after one run: kept in recovery_watch_health; one card when it has been unhealthy BLIND_AFTER_MS, the
 * same card edited when a healthy run follows. Claimed like the request cards (prod and beta share D1). Exported for tests.
 */
export async function watchHealth(db: Db, chainId: number, health: Health, notify: Notify, now: Date): Promise<void> {
  const at = now.toISOString()
  await db.prepare(`INSERT INTO recovery_watch_health (chain_id, checked_at, bad_since) VALUES (?, ?, ?) ON CONFLICT(chain_id) DO UPDATE SET checked_at = excluded.checked_at`).bind(chainId, at, at).run()
  if (health.ok) await db.prepare(`UPDATE recovery_watch_health SET last_ok_at = ?, bad_since = NULL, last_reason = NULL WHERE chain_id = ?`).bind(at, chainId).run()
  else await db.prepare(`UPDATE recovery_watch_health SET bad_since = COALESCE(bad_since, ?), last_reason = ? WHERE chain_id = ?`).bind(at, health.reason, chainId).run()
  const row = await db.prepare(`SELECT bad_since, last_reason, last_ok_at, alert_state, alert_post_id, alert_inflight FROM recovery_watch_health WHERE chain_id = ?`).bind(chainId).first<HealthRow>()
  if (!row) return
  const blind = !!row.bad_since && now.getTime() - Date.parse(row.bad_since) >= BLIND_AFTER_MS
  const want: 'blind' | 'clear' | null = blind && row.alert_state !== 'blind' ? 'blind' : !row.bad_since && row.alert_state === 'blind' ? 'clear' : null
  if (!want) return
  const stale = new Date(now.getTime() - INFLIGHT_MAX_MS).toISOString()
  const claimed = await db
    .prepare(`UPDATE recovery_watch_health SET alert_inflight = ? WHERE chain_id = ? AND alert_state IS ? AND alert_post_id IS ? AND (alert_inflight IS NULL OR alert_inflight <= ?) RETURNING chain_id`)
    .bind(at, chainId, row.alert_state, row.alert_post_id, stale)
    .first()
  if (!claimed) return
  // A blind card is new; the clear edits it.
  const sent = await notify({ ...blindAlert(chainId, want, row.bad_since ?? at, row.last_reason, now), editPostId: want === 'clear' ? row.alert_post_id : null })
  if (sent.delivered && want === 'blind') await db.prepare(`UPDATE recovery_watch_health SET alert_state = 'blind', alert_post_id = ?, alert_inflight = NULL WHERE chain_id = ? AND alert_inflight = ?`).bind(sent.postId ?? null, chainId, at).run()
  else if (sent.delivered) await db.prepare(`UPDATE recovery_watch_health SET alert_state = NULL, alert_post_id = NULL, alert_inflight = NULL WHERE chain_id = ? AND alert_inflight = ?`).bind(chainId, at).run()
  else await db.prepare(`UPDATE recovery_watch_health SET alert_inflight = NULL WHERE chain_id = ? AND alert_inflight = ?`).bind(chainId, at).run()
}

/** Cron entry: pull every configured operator, store, judge each watch's health, then alert. Never throws. */
export async function runRecoveryWatch(env: Env, fetcher: OperatorFetch, now: Date): Promise<void> {
  if (!env.OPERATOR_SECRET) return
  const notify = notifier(env, fetcher)
  for (const { chainId: own, url } of watchedOperators(env)) {
    let raw: unknown = null
    try {
      raw = await fetchRecoveries(url, env.OPERATOR_SECRET, fetcher, now)
    } catch (e) {
      // One that cannot be asked keeps neither the others from it nor ops from being told.
      console.error('recovery-watch: GET /recoveries not asked', own, e instanceof Error ? e.message : String(e))
    }
    for (const chainId of own === BASE ? [own, ETHEREUM] : [own]) {
      let health: Health = { ok: false, reason: 'pull failed' }
      try {
        const said = chainId === own ? raw : saidOf(raw, chainId)
        const answer = parseRecoveriesAnswer(said, chainId)
        if (answer) await storeRecoveries(env.DB, answer.requests, now)
        health = raw !== null && said === undefined ? { ok: false, reason: `the operator of ${chainName(own)} does not watch it` } : answerHealth(answer, now)
      } catch (e) {
        console.error('recovery-watch: pull failed', chainId, e instanceof Error ? e.message : String(e))
      }
      try {
        await watchHealth(env.DB, chainId, health, notify, now)
      } catch (e) {
        console.error('recovery-watch: health failed', chainId, e instanceof Error ? e.message : String(e))
      }
    }
  }
  // One Worker tells: while the two run different versions, each would send a card of its own.
  if (env.RECOVERY_ALERTS === 'off') return
  try {
    await alertPending(env.DB, notify, now)
  } catch (e) {
    console.error('recovery-watch: alerts failed', e instanceof Error ? e.message : String(e))
  }
}

/** What the owner's Home reads: the pending requests on the Safes of this user's accounts, on every network. */
export async function pendingRecoveriesOfUser(db: Db, userId: string): Promise<RecoveryRequestView[]> {
  // Joined on the account's own chain and Safe address too: a row an operator filed under the wrong key never shows. The one on
  // Ethereum is at the address of the home, and has no row; the one on Monad that follows the home has what `homeOf` found.
  // A row the owner's cancel answered done for is hidden until a read of the chain after that cancel shows it still
  // pending (checked_at later than the claim): then it shows again.
  type Pending = { account_key: string; chain_id: number; safe: string; module: string; execute_after: number; started_at: number; ours: number }
  const at = `lower(a.address) = r.safe AND a.chain_id = CASE r.chain_id WHEN ${ETHEREUM} THEN ${BASE} ELSE r.chain_id END`
  const waiting = (whose: string) =>
    db
      .prepare(
        `SELECT a.account_key, r.chain_id, r.safe, r.module, r.execute_after, r.started_at, r.ours FROM recovery_requests_by_module r
         JOIN accounts a ON ${whose}
         WHERE a.user_id = ? AND r.status = 'pending' AND (r.cancel_claimed_at IS NULL OR (r.checked_at IS NOT NULL AND r.checked_at > r.cancel_claimed_at))
         ORDER BY r.execute_after, r.module`,
      )
      .bind(userId)
      .all<Pending>()
  // Without the column, the ones on a Safe with a row or at the home's address are shown all the same.
  const { results } = await waiting(`a.account_key = COALESCE(r.home_key, r.account_key) AND CASE WHEN r.home_key IS NULL THEN ${at} ELSE a.chain_id = ${BASE} END`).catch((e) => {
    if (!missingSchema(e)) throw e
    return waiting(`a.account_key = r.account_key AND ${at}`)
  })
  return results.map((r) => ({
    // The home's, whichever of its Safes it is on.
    accountKey: r.chain_id === ETHEREUM || r.chain_id === BASE ? r.account_key : (baseKeyOf(r.account_key, r.chain_id) ?? r.account_key),
    chainId: r.chain_id,
    chain: chainName(r.chain_id),
    safe: r.safe,
    module: r.module,
    startedAt: new Date(r.started_at * 1000).toISOString(),
    executeAfter: new Date(r.execute_after * 1000).toISOString(),
    ours: r.ours === 1,
  }))
}

/**
 * After the owner's cancel answered done: the pending row of the recovery it stopped, which the operator names (`cancelled`: its
 * module and its end), is HIDDEN from Home (cancel_claimed_at), never ended, and no other row is touched: one that is only
 * missing from a list is not cancelled. Only the operator's watch ends a row (the chain, nonce-guarded); if its next read still
 * shows the request pending, the row shows again.
 *
 * It is taken from an answer that is one: a cancel that is done, with this Safe read right after on every module. One that says two
 * things at once, the recovery it stopped still waiting or a list without the one it names first, hides nothing, and is logged.
 */
export async function claimCancelled(db: Db, answer: unknown, at: { chainId: number; safe: string }, now: Date): Promise<boolean> {
  type Ends = { module: string; executeAfter: string }
  const ends = (q: unknown): q is Ends => {
    const { module, executeAfter } = (q ?? {}) as Partial<Record<keyof Ends, unknown>>
    return typeof module === 'string' && ADDRESS.test(module) && typeof executeAfter === 'string' && UINT.test(executeAfter)
  }
  const same = (a: Ends, b: Ends) => a.module.toLowerCase() === b.module.toLowerCase() && BigInt(a.executeAfter) === BigInt(b.executeAfter)
  const { state, action, cancelled, status } = (answer ?? {}) as { state?: unknown; action?: unknown; cancelled?: unknown; status?: unknown }
  const s = (status ?? {}) as { state?: unknown; chainId?: unknown; safe?: unknown; request?: unknown; requests?: unknown; modulesNotRead?: unknown }
  if (state !== 'done' || action !== 'cancel' || !ends(cancelled)) return false
  if (s.state !== 'deployed' || s.modulesNotRead !== undefined || s.chainId !== at.chainId || typeof s.safe !== 'string' || s.safe.toLowerCase() !== at.safe.toLowerCase()) return false
  const one: unknown[] = s.request === null ? [] : [s.request]
  const list: unknown = s.requests ?? one
  if (!Array.isArray(list) || !list.every(ends) || !one.every(ends)) return false
  if (list.some((q) => same(q, cancelled)) || (one.length ? !list.some((q) => same(q, one[0] as Ends)) : list.length)) {
    console.error('recovery-watch: the answer to a cancel says two things of what waits: nothing is hidden', at.chainId)
    return false
  }
  const r = (await db
    .prepare(`UPDATE recovery_requests_by_module SET cancel_claimed_at = ? WHERE chain_id = ? AND safe = ? AND module = ? AND status = 'pending' AND execute_after = ? RETURNING execute_after`)
    .bind(now.toISOString(), at.chainId, at.safe.toLowerCase(), cancelled.module.toLowerCase(), Number(cancelled.executeAfter))
    .all()) as { results: unknown[] }
  return r.results.length === 1
}
