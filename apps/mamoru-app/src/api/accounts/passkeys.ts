import { Hono, type Context } from 'hono'
import { isAddress, isAddressEqual } from 'viem'
import { passkeyOwner, proofKey } from '@mamoru/account/passkey-owner'
import { baseRegistry } from '@mamoru/registry'
import type { AppEnv } from '../context.ts'
import type { Db } from '../env.ts'
import { accountNotFound, apiError } from '../errors.ts'
import { SLEEVE_KEY } from '../onboarding/account.ts'
import { ownedSleeve } from '../sleeves.ts'
import type { AccountRow } from './store.ts'

// Security panel round 2 (otto/mamoru#512, #496), two small records per account, both public data:
//
// - the passkey backup tick: the owner says their passkey is backed up (synced by iCloud Keychain or Google Password
//   Manager, or kept in a password manager). Mamoru cannot check it: it is the owner's word, kept per account
//   (passkey_backup_acks), and only ever adds the top level of the security gauge. The owner can untick it.
// - a second passkey's key: after the Safe confirmed a second passkey as owner (its SafeWebAuthnSignerProxy, recorded as
//   the account's passkey backup in account_owner_sets by the backup-owner route), the browser hands over the key and
//   credential id it created. Kept only when the key's proxy address is exactly that confirmed backup, for the sign-in and
//   approval support that comes next; until the app can approve with it, it is not counted as a signing method
//   (accounts/guardian.ts withUnusableOwners).

/** Whether the account's owner ticked the passkey backup. A missing table (migration not applied yet) reads as not ticked. */
export async function passkeyBackupTicked(db: Db, accountKey: string): Promise<boolean> {
  try {
    return (await db.prepare('SELECT 1 AS ok FROM passkey_backup_acks WHERE account_key = ?').bind(accountKey).first<{ ok: number }>()) !== null
  } catch (e) {
    console.error('passkey backup read failed', e instanceof Error ? e.message : String(e))
    return false
  }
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

const CREDENTIAL_ID = /^[A-Za-z0-9_-]{16,1366}$/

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
    const done = (await body(c))?.done
    if (typeof done !== 'boolean') return apiError(c, 400, 'Bad request.', 'BAD_REQUEST')
    const db = c.env.DB
    if (done) await db.prepare('INSERT INTO passkey_backup_acks (account_key, acked_at) VALUES (?, ?) ON CONFLICT(account_key) DO NOTHING').bind(row.account_key, c.var.now().toISOString()).run()
    else await db.prepare('DELETE FROM passkey_backup_acks WHERE account_key = ?').bind(row.account_key).run()
    return c.json({ done }, 200, { 'cache-control': 'no-store' })
  })

  routes.post('/:accountKey/second-passkey', async (c) => {
    const row = await ownRow(c)
    if (row instanceof Response) return row
    const b = await body(c)
    const key = proofKey({ x: b?.x, y: b?.y })
    const credentialId = b?.credentialId
    if (!key || typeof credentialId !== 'string' || !CREDENTIAL_ID.test(credentialId)) return apiError(c, 400, 'Bad request.', 'BAD_REQUEST')
    let proxy: `0x${string}`
    try {
      proxy = passkeyOwner(key.x, key.y, baseRegistry).address
    } catch {
      return apiError(c, 400, 'Bad request.', 'BAD_REQUEST')
    }
    const db = c.env.DB
    // Only the passkey backup the Safe confirmed (account_owner_sets is written once the add is read back from chain).
    const set = await db.prepare("SELECT backup FROM account_owner_sets WHERE account_key = ? AND backup_kind = 'passkey'").bind(row.account_key).first<{ backup: string }>()
    if (!set || !isAddress(set.backup, { strict: false }) || !isAddressEqual(set.backup as `0x${string}`, proxy)) return apiError(c, 409, 'That passkey is not a confirmed signer of this account.', 'SECOND_PASSKEY_NOT_CONFIRMED')
    // The key is bound to the confirmed proxy; the credential id is only the browser's handle for it, so a later call by
    // the owner replaces a wrong one.
    const hex = (v: bigint) => `0x${v.toString(16).padStart(64, '0')}`
    await db
      .prepare('INSERT INTO second_passkeys (account_key, proxy, credential_id, x, y, created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(account_key, proxy) DO UPDATE SET credential_id = excluded.credential_id')
      .bind(row.account_key, proxy.toLowerCase(), credentialId, hex(key.x), hex(key.y), c.var.now().toISOString())
      .run()
    return c.json({ ok: true as const, proxy }, 200, { 'cache-control': 'no-store' })
  })

  return routes
}
