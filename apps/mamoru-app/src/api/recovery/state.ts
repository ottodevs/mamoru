import { Hono } from 'hono'
import { verifyOpsRequest } from '@mamoru/operator-auth'
import { parseRecoveryState, RECOVERY_STATE_PATH, type RecoveryStateMessage } from '@mamoru/account/guardian/recovery'
import type { AppEnv } from '../context.ts'
import type { Db } from '../env.ts'
import { apiError } from '../errors.ts'
import { ending } from '../accounts/session-owners.ts'
import type { AccountRow } from '../accounts/store.ts'

// otto/mamoru#613 (spec 018 RC-33): the operator's word that a recovery is home ready or bound, read from finalized blocks. It
// is the only thing that binds an account to the passkey a recovery installed (guardian_recovery_challenges.bound_at); the
// Worker never does it from a read of its own. Signed with OPERATOR_SECRET over the path, the exact body and the time
// (verifyOpsRequest). Told again until this answers the state, so applying it twice changes nothing.

/**
 * Binds the account to the recovery `m` names (the challenge the operator relayed, when it says which) and ends what the lost signers left, in one transaction: their sessions and
 * open support links, the keys of second passkeys that are no longer owners, a removal under way, the backup tick of the lost
 * passkey, and the kept owner set, which is the new passkey's proxy alone, at the finalized block that showed it: a provider
 * that is behind it does not bring a lost signer back. Every statement holds only while the recovery is not bound and no
 * later one of the account is: told again, or told `bound` after `home_ready`, it touches nothing the new passkey did since,
 * and a recovery that another one overtook since it was looked up changes nothing. The owners are not taken as seen: the
 * first sign-in reads them. False: no recovery of this account named that passkey, or a later one is bound already.
 */
export async function homeReady(db: Db, m: RecoveryStateMessage, at: string): Promise<boolean> {
  const row = await db.prepare('SELECT * FROM accounts WHERE account_key = ? AND chain_id = ? AND lower(address) = ? AND remote_json IS NULL').bind(m.accountKey, m.chainId, m.safe.toLowerCase()).first<AccountRow>()
  if (!row) return false
  const proxy = m.newOwner.toLowerCase()
  const overtaken = 'EXISTS (SELECT 1 FROM guardian_recovery_challenges l WHERE l.account_key = r.account_key AND l.bound_at IS NOT NULL AND l.used_at > r.used_at)'
  // More than one can name the same key, each with its own credential id (one row per credential has a name): the one that ran
  // has the credential of the challenge the operator relayed, that row or a later prepare that took its name (nameNewPasskey).
  const named = await db
    .prepare(
      `SELECT nonce, bound_at FROM guardian_recovery_challenges r WHERE account_key = ?1 AND lower(new_owner) = ?2 AND used_at IS NOT NULL AND NOT ${overtaken}
       ORDER BY credential_id = (SELECT credential_id FROM guardian_recovery_challenges WHERE nonce = ?3 AND account_key = ?1) DESC, used_at DESC LIMIT 1`,
    )
    .bind(row.account_key, proxy, m.nonce ?? null)
    .first<{ nonce: string; bound_at: string | null }>()
  if (!named) return false
  if (named.bound_at) return true
  const key = row.account_key
  const open = `EXISTS (SELECT 1 FROM guardian_recovery_challenges r WHERE r.nonce = ? AND r.bound_at IS NULL AND NOT ${overtaken})`
  await db.batch([
    ...(await ending(db, row, { owners: [m.newOwner], block: m.block }, open, [named.nonce])),
    db.prepare(`DELETE FROM second_passkeys WHERE account_key = ? AND lower(proxy) != ? AND ${open}`).bind(key, proxy, named.nonce),
    // The backup column names an owner to build the next add on (backup-owner.ts): the one there is.
    db
      .prepare(
        `INSERT INTO account_owner_sets (account_key, backup, backup_kind, verified_at, owners_json, home_tx, updated_at) SELECT ?, ?, 'passkey', ?, ?, NULL, ? WHERE ${open}
         ON CONFLICT(account_key) DO UPDATE SET backup = excluded.backup, backup_kind = excluded.backup_kind, verified_at = excluded.verified_at, owners_json = excluded.owners_json, home_tx = NULL, updated_at = excluded.updated_at`,
      )
      .bind(key, m.newOwner, at, JSON.stringify([m.newOwner]), at, named.nonce),
    // Named by a signer that is gone: settled later, it would write that signer's owner set over this one.
    db.prepare(`DELETE FROM account_owner_removals WHERE account_key = ? AND ${open}`).bind(key, named.nonce),
    db.prepare(`DELETE FROM passkey_backup_acks WHERE account_key = ? AND ${open}`).bind(key, named.nonce),
    // Only the latest recovery counts: the passkey of an older one no longer signs in.
    db.prepare(`UPDATE guardian_recovery_challenges SET bound_at = NULL, checked_at = NULL WHERE account_key = ? AND nonce != ? AND bound_at IS NOT NULL AND ${open}`).bind(key, named.nonce, named.nonce),
    // Last: it is what the others hold on.
    db.prepare(`UPDATE guardian_recovery_challenges SET bound_at = ?, checked_at = NULL WHERE nonce = ? AND ${open}`).bind(at, named.nonce, named.nonce),
  ])
  if (!(await db.prepare('SELECT 1 AS x FROM guardian_recovery_challenges WHERE nonce = ? AND bound_at IS NOT NULL').bind(named.nonce).first<{ x: number }>())) return false
  console.log(`guardian-recovery: ${key} is ${m.state}: bound to the passkey of ${m.newOwner}, the sessions and links of before ended`)
  return true
}

export function recoveryStateRoutes() {
  const routes = new Hono<AppEnv>()
  routes.post(RECOVERY_STATE_PATH, async (c) => {
    const text = await c.req.text()
    if (text.length > 4096) return apiError(c, 413, 'Request body too large.', 'BODY_TOO_LARGE')
    const secret = c.env.OPERATOR_SECRET
    if (!secret || !(await verifyOpsRequest(secret, RECOVERY_STATE_PATH, text, c.req.header('x-mamoru-sig'), c.req.header('x-mamoru-ts'), c.var.now().getTime()))) return apiError(c, 401, 'Not allowed.', 'AUTH_REQUIRED')
    let raw: unknown
    try {
      raw = JSON.parse(text)
    } catch {
      raw = null
    }
    const m = parseRecoveryState(raw)
    if (!m) return apiError(c, 400, 'Bad request.', 'BAD_REQUEST')
    // The home of this Worker's accounts, whatever another operator with the same secret says of its own chain.
    if (m.chainId !== c.var.settings.chainId || !(await homeReady(c.env.DB, m, c.var.now().toISOString()))) {
      console.error(`guardian-recovery: the operator says ${m.accountKey} was recovered to ${m.newOwner} on chain ${m.chainId}, and no recovery of it there names that passkey`)
      return apiError(c, 404, 'No such recovery.', 'RECOVERY_UNKNOWN')
    }
    return c.json({ state: m.state }, 200, { 'cache-control': 'no-store' })
  })
  return routes
}
