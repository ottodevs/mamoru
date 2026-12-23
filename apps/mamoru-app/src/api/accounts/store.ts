import type { Address, Hex, PasskeyFlagsView } from '@mamoru/domain'
import type { Db } from '../env.ts'

export type AccountRow = {
  account_key: string
  user_id: string
  chain_id: number
  address: Address
  owners_json: string
  passkey_credential_id: string
  passkey_x: Hex
  passkey_y: Hex
  salt_nonce: string
  preset: string
  policy_version: string
  recovery_ack_at: string | null
  created_at: string
  /** Last WebAuthn signature counter seen at sign-in (migration 0005; 0 until then). */
  passkey_sign_count?: number
  /** 'prod' | 'beta', from the hostname that served the onboarding request (migration ...accounts_env, otto/mamoru#130). */
  env: 'prod' | 'beta'
  /** 1 for Ot's test account and any coordinator smoke-test account; 0 for a real signup (same migration). */
  is_test: number
  /**
   * otto/mamoru#462: when the passkey last proved it can sign (registration with a possession assertion, or a sign-in).
   * Null on an account registered from create() alone that has not signed in since.
   */
  passkey_verified_at?: string | null
  /** otto/mamoru#489: BE and BS flags (1/0) and the transports (JSON array), null until seen. */
  passkey_backup_eligible?: number | null
  passkey_backed_up?: number | null
  passkey_transports?: string | null
  /** otto/mamoru#251: the RemoteSpec (JSON) of an account that is the remote Safe of a Base account; null on Base and on every account before the migration. */
  remote_json?: string | null
  /**
   * otto/mamoru#512: the recovery file's address, guardian of the 7-day SocialRecoveryModule set inside the Safe's setup
   * (so the address commits to it). Null on every account created without one.
   */
  guardian?: Address | null
  /** otto/mamoru#613: the lowest epoch a session of this user must carry; raised when a signer is removed (migration 0055; 0 until then). */
  session_epoch?: number
  /** otto/mamoru#613: the home's owners that epoch was issued under (JSON, lowercase); null, the ones it was created with. */
  session_owners?: string | null
  /** otto/mamoru#613: the block those owners were read at; null, not known (migration 0056). */
  session_owners_block?: number | null
}

/** The owner's default sleeve: the Base account (otto/mamoru#67: a Monad sleeve is never the one a session opens on). */
export function accountOfUser(db: Db, userId: string): Promise<AccountRow | null> {
  return db.prepare('SELECT * FROM accounts WHERE user_id = ? AND chain_id = 8453 ORDER BY created_at LIMIT 1').bind(userId).first<AccountRow>()
}

/** Every sleeve of the owner, Base first, then by chain id; within a chain the oldest (the one accountOfUser picks). */
export async function sleevesOfUser(db: Db, userId: string): Promise<AccountRow[]> {
  const { results } = await db
    .prepare('SELECT * FROM accounts WHERE user_id = ? ORDER BY (chain_id = 8453) DESC, chain_id, created_at')
    .bind(userId)
    .all<AccountRow>()
  const seen = new Set<number>()
  return results.filter((r) => !seen.has(r.chain_id) && (seen.add(r.chain_id), true))
}

/** The account this credential id owns on this chain. At most one: the pair is unique (migration 0005). */
export function accountByCredential(db: Db, chainId: number, credentialId: string): Promise<AccountRow | null> {
  return db.prepare('SELECT * FROM accounts WHERE passkey_credential_id = ? AND chain_id = ?').bind(credentialId, chainId).first<AccountRow>()
}

/** Stores a signature counter only if it is higher than the one stored. False when it is not: a replayed or cloned authenticator. */
export async function advanceSignCount(db: Db, accountKey: string, count: number): Promise<boolean> {
  const row = await db
    .prepare('UPDATE accounts SET passkey_sign_count = ? WHERE account_key = ? AND passkey_sign_count < ? RETURNING account_key')
    .bind(count, accountKey, count)
    .first<{ account_key: string }>()
  return row !== null
}

/** otto/mamoru#462: the passkey of every account with this credential id just signed a server challenge (sign-in). */
export async function markPasskeyVerified(db: Db, credentialId: string, at: string): Promise<void> {
  try {
    await db.prepare('UPDATE accounts SET passkey_verified_at = ? WHERE passkey_credential_id = ?').bind(at, credentialId).run()
  } catch (e) {
    // A record, never a gate: sign-in goes on (for instance before the migration is applied).
    console.warn(`passkey_verified_at not recorded: ${e instanceof Error ? e.message : String(e)}`)
  }
}

/** The transports WebAuthn names; anything else a client sends is dropped. */
const TRANSPORTS = ['usb', 'nfc', 'ble', 'internal', 'hybrid', 'smart-card'] as const

/** A transports list from a request body, reduced to the known names (no repeats); empty when it is not a list. */
export function cleanTransports(v: unknown): string[] {
  if (!Array.isArray(v)) return []
  return TRANSPORTS.filter((t) => v.includes(t))
}

/**
 * otto/mamoru#489: stores BE and BS from an authenticatorData that was just verified, and the transports when given
 * (registration only: an assertion does not carry them). A record, never a gate: sign-in goes on without the columns.
 */
export async function recordPasskeyFlags(db: Db, credentialId: string, flags: { backupEligible: boolean; backedUp: boolean } | null, transports?: string[]): Promise<void> {
  if (!flags) return
  try {
    if (transports) {
      await db
        .prepare('UPDATE accounts SET passkey_backup_eligible = ?, passkey_backed_up = ?, passkey_transports = ? WHERE passkey_credential_id = ?')
        .bind(flags.backupEligible ? 1 : 0, flags.backedUp ? 1 : 0, JSON.stringify(transports), credentialId)
        .run()
    } else {
      await db
        .prepare('UPDATE accounts SET passkey_backup_eligible = ?, passkey_backed_up = ? WHERE passkey_credential_id = ?')
        .bind(flags.backupEligible ? 1 : 0, flags.backedUp ? 1 : 0, credentialId)
        .run()
    }
  } catch (e) {
    console.warn(`passkey flags not recorded: ${e instanceof Error ? e.message : String(e)}`)
  }
}

/** Read-only view of what the row knows about the passkey's copies; undefined while the flags have not been seen. */
export function passkeyFlagsView(row: AccountRow): PasskeyFlagsView | undefined {
  if (row.passkey_backup_eligible == null || row.passkey_backed_up == null) return undefined
  let transports: string[] = []
  try {
    transports = cleanTransports(row.passkey_transports ? JSON.parse(row.passkey_transports) : [])
  } catch {
    // unreadable: none
  }
  return { backupEligible: row.passkey_backup_eligible === 1, backedUp: row.passkey_backed_up === 1, transports }
}

/** The account only if it belongs to this user; a foreign key reads as absent. */
export function ownedAccount(db: Db, userId: string, accountKey: string): Promise<AccountRow | null> {
  return db.prepare('SELECT * FROM accounts WHERE account_key = ? AND user_id = ?').bind(accountKey, userId).first<AccountRow>()
}

/**
 * False when the credential id already owns an account on this chain (unique index, migration 0005).
 * Falls back to the pre-otto/mamoru#130 13-column INSERT when `env`/`is_test` are not on this D1 yet —
 * the coordinator applies the migration by hand, after this Worker deploys, so the first requests to land
 * must not 500 (or, worse, misread the schema error as a credential race and tear down the session the
 * caller just built).
 */
/** SQLite's words for an INSERT naming a column the table does not have yet (D1 is SQLite). */
const MISSING_COLUMN = /no such column|has no column named/i

export async function insertAccount(db: Db, row: AccountRow): Promise<boolean> {
  // otto/mamoru#512: a guardian derives the address, so its row is written with it in one statement or not at all.
  if (row.guardian) return insertAccountWithGuardian(db, row)
  try {
    await db
    .prepare(
      `INSERT INTO accounts (account_key, user_id, chain_id, address, owners_json, passkey_credential_id, passkey_x, passkey_y,
        salt_nonce, preset, policy_version, recovery_ack_at, created_at, env, is_test, passkey_verified_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      row.account_key, row.user_id, row.chain_id, row.address, row.owners_json, row.passkey_credential_id, row.passkey_x, row.passkey_y,
      row.salt_nonce, row.preset, row.policy_version, row.recovery_ack_at, row.created_at, row.env, row.is_test, row.passkey_verified_at ?? null,
    )
    .run()
    return true
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    if (/UNIQUE constraint failed/i.test(message)) return false
    // otto/mamoru#462: a Worker that reached D1 before the passkey_verified_at migration still stores env and is_test.
    if (MISSING_COLUMN.test(message)) return insertAccountWithoutVerifiedAt(db, row)
    throw e
  }
}

/** otto/mamoru#512: the row of an account created with a recovery guardian; no fallback (fail closed without the column). */
async function insertAccountWithGuardian(db: Db, row: AccountRow): Promise<boolean> {
  try {
    await db
      .prepare(
        `INSERT INTO accounts (account_key, user_id, chain_id, address, owners_json, passkey_credential_id, passkey_x, passkey_y,
          salt_nonce, preset, policy_version, recovery_ack_at, created_at, env, is_test, passkey_verified_at, guardian) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        row.account_key, row.user_id, row.chain_id, row.address, row.owners_json, row.passkey_credential_id, row.passkey_x, row.passkey_y,
        row.salt_nonce, row.preset, row.policy_version, row.recovery_ack_at, row.created_at, row.env, row.is_test, row.passkey_verified_at ?? null, row.guardian ?? null,
      )
      .run()
    return true
  } catch (e) {
    if (/UNIQUE constraint failed/i.test(e instanceof Error ? e.message : String(e))) return false
    throw e
  }
}

/** The 15-column INSERT this function ran before XXXX_passkey_verified_at.sql; falls back to the 13-column one before 0007. */
async function insertAccountWithoutVerifiedAt(db: Db, row: AccountRow): Promise<boolean> {
  try {
    await db
    .prepare(
      `INSERT INTO accounts (account_key, user_id, chain_id, address, owners_json, passkey_credential_id, passkey_x, passkey_y,
        salt_nonce, preset, policy_version, recovery_ack_at, created_at, env, is_test) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      row.account_key, row.user_id, row.chain_id, row.address, row.owners_json, row.passkey_credential_id, row.passkey_x, row.passkey_y,
      row.salt_nonce, row.preset, row.policy_version, row.recovery_ack_at, row.created_at, row.env, row.is_test,
    )
    .run()
    console.warn('accounts.passkey_verified_at is missing: apply the migration (otto/mamoru#462)')
    return true
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    if (/UNIQUE constraint failed/i.test(message)) return false
    if (MISSING_COLUMN.test(message)) return insertAccountLegacy(db, row)
    throw e
  }
}

/** The exact 13-column INSERT this function always ran before migration 0007_accounts_env.sql. */
async function insertAccountLegacy(db: Db, row: AccountRow): Promise<boolean> {
  try {
    await db
    .prepare(
      `INSERT INTO accounts (account_key, user_id, chain_id, address, owners_json, passkey_credential_id, passkey_x, passkey_y,
        salt_nonce, preset, policy_version, recovery_ack_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      row.account_key, row.user_id, row.chain_id, row.address, row.owners_json, row.passkey_credential_id, row.passkey_x, row.passkey_y,
      row.salt_nonce, row.preset, row.policy_version, row.recovery_ack_at, row.created_at,
    )
    .run()
    return true
  } catch (e) {
    if (/UNIQUE constraint failed/i.test(e instanceof Error ? e.message : String(e))) return false
    throw e
  }
}

export async function acknowledgeRecovery(db: Db, accountKey: string, at: string): Promise<void> {
  await db.prepare('UPDATE accounts SET recovery_ack_at = COALESCE(recovery_ack_at, ?) WHERE account_key = ?').bind(at, accountKey).run()
}

export function ownersOf(row: Pick<AccountRow, 'owners_json'>): Address[] {
  return JSON.parse(row.owners_json) as Address[]
}
