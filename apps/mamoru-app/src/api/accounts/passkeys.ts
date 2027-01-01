import { Hono, type Context } from 'hono'
import type { AppEnv } from '../context.ts'
import { sha256 } from '../auth/webauthn.ts'
import type { Db } from '../env.ts'
import { accountNotFound, apiError } from '../errors.ts'
import { SLEEVE_KEY } from '../onboarding/account.ts'
import { ownedSleeve } from '../sleeves.ts'
import type { AccountRow } from './store.ts'

// Security panel round 2 (otto/mamoru#512, #496), two small records per account, both public data:
//
// - the passkey backup tick, bound to the account's current passkey credential: the owner says their passkey is backed up (synced by iCloud Keychain or Google Password
//   Manager, or kept in a password manager). Mamoru cannot check it: it is the owner's word, kept per account
//   (passkey_backup_acks), and only ever adds the top level of the security gauge. The owner can untick it.
// - a second passkey's key: after the Safe confirmed a second passkey as owner (its SafeWebAuthnSignerProxy, recorded as
//   the account's passkey backup in account_owner_sets by the backup-owner route), the browser hands over the key and
//   credential id it created. Kept only when the key's proxy address is exactly that confirmed backup. With
//   second_passkey_live on it signs in (auth/signer.ts) and approves (accounts/approver.ts); it is not counted as a signing
//   method until it approves on every Safe of the account (accounts/guardian.ts withUnusableOwners, otto/mamoru#613).

/**
 * Whether the account's owner ticked the passkey backup for the passkey the account has now (a tick made for an earlier
 * credential does not carry over). A missing table (migration not applied yet) reads as not ticked.
 */
export async function passkeyBackupTicked(db: Db, accountKey: string, credentialId: string): Promise<boolean> {
  try {
    return (await db.prepare('SELECT 1 AS ok FROM passkey_backup_acks WHERE account_key = ? AND credential_id = ?').bind(accountKey, credentialId).first<{ ok: number }>()) !== null
  } catch (e) {
    console.error('passkey backup read failed', e instanceof Error ? e.message : String(e))
    return false
  }
}

/**
 * otto/mamoru#592: the name of a passkey in the session and in the backup tick: a digest, so the credential id itself is not
 * handed out. The tick must carry the one its panel showed.
 */
export async function passkeyRef(credentialId: string): Promise<string> {
  const h = await sha256(`mamoru:passkey-ref:v1\n${credentialId}`)
  return Array.from(h.subarray(0, 16), (b) => b.toString(16).padStart(2, '0')).join('')
}

/** Lowercase proxy addresses of the account's second passkeys whose key Mamoru keeps. Empty while the table is missing. */
export async function knownSecondPasskeys(db: Db, accountKey: string): Promise<Set<string>> {
  try {
    const r = await db.prepare('SELECT proxy FROM second_passkeys WHERE account_key = ?').bind(accountKey).all<{ proxy: string }>()
    return new Set((r.results ?? []).map((x) => x.proxy.toLowerCase()))
  } catch (e) {
    console.error('second passkeys read failed', e instanceof Error ? e.message : String(e))
    return new Set()
  }
}

/**
 * otto/mamoru#636: the signers this account proved to hold, lowercase, with what each is (migration 0059). Whether one is an
 * owner now is the Safe's to say. Empty while the table is missing or not read: then only the last one added is known.
 */
export async function provenSigners(db: Db, accountKey: string): Promise<Map<string, 'wallet' | 'passkey'>> {
  try {
    const r = await db.prepare('SELECT signer, kind FROM account_signer_kinds WHERE account_key = ?').bind(accountKey).all<{ signer: string; kind: 'wallet' | 'passkey' }>()
    return new Map((r.results ?? []).map((x) => [x.signer.toLowerCase(), x.kind]))
  } catch (e) {
    console.error('proven signers read failed', e instanceof Error ? e.message : String(e))
    return new Map()
  }
}

/**
 * The signer `account_owner_sets` names now, kept before another one takes its place there: one whose own record could not be
 * written, or that was named before migration 0059 ran, is not lost with it.
 */
export async function keepNamedSigner(db: Db, accountKey: string): Promise<void> {
  try {
    await db
      .prepare("INSERT INTO account_signer_kinds (account_key, signer, kind, proven_at) SELECT account_key, lower(backup), backup_kind, verified_at FROM account_owner_sets WHERE account_key = ? AND backup_kind IN ('wallet', 'passkey') ON CONFLICT(account_key, signer) DO NOTHING")
      .bind(accountKey)
      .run()
  } catch (e) {
    console.error(`named signer not kept for ${accountKey}: ${e instanceof Error ? e.message : String(e)}`)
  }
}

/** Kept once its proof checked. A record for later adds, not a gate: a failure is logged and the add goes on. */
export async function recordProvenSigner(db: Db, accountKey: string, signer: string, kind: 'wallet' | 'passkey', at: string): Promise<void> {
  try {
    await db
      .prepare('INSERT INTO account_signer_kinds (account_key, signer, kind, proven_at) VALUES (?, ?, ?, ?) ON CONFLICT(account_key, signer) DO UPDATE SET kind = excluded.kind, proven_at = excluded.proven_at')
      .bind(accountKey, signer.toLowerCase(), kind, at)
      .run()
  } catch (e) {
    console.error(`proven signer not recorded for ${accountKey}: ${e instanceof Error ? e.message : String(e)}`)
  }
}

export const CREDENTIAL_ID = /^[A-Za-z0-9_-]{16,1366}$/

export function passkeyRoutes() {
  const routes = new Hono<AppEnv>()

  const ownRow = async (c: Context<AppEnv>): Promise<AccountRow | Response> => {
    const session = await c.var.auth.current(c)
    if (!session) return apiError(c, 401, 'Sign in first.', 'AUTH_REQUIRED')
    const accountKey = c.req.param('accountKey') ?? ''
    if (!SLEEVE_KEY.test(accountKey)) return accountNotFound(c)
    const row = await ownedSleeve(c, session.userId, accountKey)
    if (!row) return accountNotFound(c)
    c.set('accountKey', row.account_key)
    return row
  }

  const body = async (c: Context<AppEnv>): Promise<Record<string, unknown> | null> => {
    try {
      const v = (await c.req.json()) as unknown
      return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null
    } catch {
      return null
    }
  }

  routes.put('/:accountKey/passkey-backup', async (c) => {
    const row = await ownRow(c)
    if (row instanceof Response) return row
    const b = await body(c)
    const done = b?.done
    if (typeof done !== 'boolean') return apiError(c, 400, 'Bad request.', 'BAD_REQUEST')
    // otto/mamoru#592: a panel left open from before a recovery (or an app from before this check, which names no passkey)
    // speaks of another passkey: its tick is refused, never recorded for the current one. Taking a tick back needs no name.
    if (done && b?.passkey !== (await passkeyRef(row.passkey_credential_id))) return apiError(c, 409, 'Your account has a different passkey now. Check that it is backed up, then tick again.', 'PASSKEY_CHANGED')
    const db = c.env.DB
    if (done) await db.prepare('INSERT INTO passkey_backup_acks (account_key, credential_id, acked_at) VALUES (?, ?, ?) ON CONFLICT(account_key) DO UPDATE SET credential_id = excluded.credential_id, acked_at = excluded.acked_at').bind(row.account_key, row.passkey_credential_id, c.var.now().toISOString()).run()
    else await db.prepare('DELETE FROM passkey_backup_acks WHERE account_key = ?').bind(row.account_key).run()
    return c.json({ done }, 200, { 'cache-control': 'no-store' })
  })

  return routes
}
