import { Hono, type Context } from 'hono'
import { getAddress, isAddress, isHex } from 'viem'
import type { Hex0x, OwnerPending, OwnerResponse, SecondMethodChallenge } from '@mamoru/domain'
import { conservadorV1 } from '@mamoru/policy'
import { backupOwnerChallenge, BackupOwnerError, verifyBackupProof, type KeyBackupProof } from '@mamoru/account/backup-owner'
import type { AppEnv } from '../context.ts'
import type { Db } from '../env.ts'
import { apiError } from '../errors.ts'
import { insertAccount, ownersOf, recordPasskeyFlags, type AccountRow } from '../accounts/store.ts'
import { CHALLENGE_TTL_SECONDS, issueChallenge, openChallenge, spendChallenge } from '../auth/challenge.ts'
import { counterfactualAccount } from './account.ts'

// otto/mamoru#495: a new account proves a second method before it exists. The passkey registers and proves possession
// as before (POST /owner with secondMethod: true), which leaves a pending row and no address. The second method (a
// recovery file or the owner's own wallet) then signs a text naming the Safe it will own; only when that checks out is
// the account created, with owners [passkey signer, backup], threshold 1. The address is never answered for a Safe the
// backup is not an owner of.

/** How long a registered passkey waits for its second method. After that it registers again. */
export const PENDING_TTL_MS = 24 * 60 * 60_000

export type PendingRow = {
  user_id: string
  account_key: string
  passkey_credential_id: string
  passkey_x: Hex0x
  passkey_y: Hex0x
  env: 'prod' | 'beta'
  passkey_backup_eligible: number | null
  passkey_backed_up: number | null
  passkey_transports: string | null
  verified_at: string
  expires_at: string
}

export function pendingOfUser(db: Db, userId: string): Promise<PendingRow | null> {
  return db.prepare('SELECT * FROM onboarding_pending WHERE user_id = ?').bind(userId).first<PendingRow>()
}

export async function pendingByCredential(db: Db, credentialId: string): Promise<PendingRow | null> {
  return db.prepare('SELECT * FROM onboarding_pending WHERE passkey_credential_id = ?').bind(credentialId).first<PendingRow>()
}

/** False when the user or the credential id already has a pending row (the unique keys settle a race). */
export async function insertPending(db: Db, row: PendingRow): Promise<boolean> {
  const r = await db
    .prepare(
      `INSERT INTO onboarding_pending (user_id, account_key, passkey_credential_id, passkey_x, passkey_y, env, passkey_backup_eligible, passkey_backed_up, passkey_transports, verified_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING user_id`,
    )
    .bind(row.user_id, row.account_key, row.passkey_credential_id, row.passkey_x, row.passkey_y, row.env, row.passkey_backup_eligible, row.passkey_backed_up, row.passkey_transports, row.verified_at, row.expires_at)
    .first<{ user_id: string }>()
  return r !== null
}

export const pendingView = (row: PendingRow): OwnerPending => ({ pending: true, expiresAt: row.expires_at })

const expired = (row: PendingRow, now: Date) => Date.parse(row.expires_at) <= now.getTime()

/** The time written into the signed text: the challenge's issue time, read back from its expiry so nothing is stored. */
const issuedAtOf = (exp: number) => new Date((exp - CHALLENGE_TTL_SECONDS) * 1000).toISOString()

async function jsonBody(c: Context): Promise<Record<string, unknown> | null> {
  if (!c.req.header('content-type')?.toLowerCase().startsWith('application/json')) return null
  const body: unknown = await c.req.json().catch(() => null)
  return typeof body === 'object' && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : null
}

const KINDS = ['recovery-file', 'wallet'] as const
const kindOf = (v: unknown): KeyBackupProof['kind'] | null => (KINDS.includes(v as KeyBackupProof['kind']) ? (v as KeyBackupProof['kind']) : null)

/** The backup the request names, checksummed, or null when it is not an address or cannot be an owner. */
function backupOf(v: unknown, row: PendingRow): { backup: Hex0x; account: ReturnType<typeof counterfactualAccount> } | null {
  if (typeof v !== 'string' || !isAddress(v, { strict: false })) return null
  const backup = getAddress(v)
  try {
    return { backup, account: counterfactualAccount(row.account_key, { x: row.passkey_x, y: row.passkey_y }, backup) }
  } catch {
    return null
  }
}

export const secondMethod = new Hono<AppEnv>()

/** The session's pending row: 401 without a session, 404 without a row, 410 (row removed) once expired. */
async function openPending(c: Context<AppEnv>): Promise<PendingRow | Response> {
  const session = await c.var.auth.current(c)
  if (!session) return apiError(c, 401, 'Sign in first.', 'AUTH_REQUIRED')
  const row = await pendingOfUser(c.env.DB, session.userId)
  if (!row) return apiError(c, 404, 'Nothing is waiting for a second method.')
  if (expired(row, c.var.now())) {
    await c.env.DB.prepare('DELETE FROM onboarding_pending WHERE user_id = ?').bind(row.user_id).run()
    return apiError(c, 410, 'This sign-up timed out. Start again with a new passkey.', 'ONB_SECOND_METHOD_EXPIRED')
  }
  return row
}

secondMethod.get('/', async (c) => {
  const row = await openPending(c)
  return row instanceof Response ? row : c.json(pendingView(row))
})

// The exact text the backup signs. Stateless: the token carries the nonce and its expiry, MAC'd for this host.
secondMethod.post('/challenge', async (c) => {
  const row = await openPending(c)
  if (row instanceof Response) return row
  const body = await jsonBody(c)
  const kind = kindOf(body?.kind)
  const named = backupOf(body?.address, row)
  if (!kind || !named) return apiError(c, 400, 'Name the address of your recovery file or wallet.', 'ONB_SECOND_METHOD_REFUSED')
  const issued = await issueChallenge(c.var.settings.sessionSecret, new URL(c.req.url).hostname, c.var.now(), 'backup')
  const exp = Math.floor(Date.parse(issued.expiresAt) / 1000)
  const issuedAt = issuedAtOf(exp)
  const out: SecondMethodChallenge = {
    token: issued.token,
    account: named.account.address,
    nonce: issued.challenge,
    issuedAt,
    expiresAt: issued.expiresAt,
    message: backupOwnerChallenge({ account: named.account.address, backup: named.backup, nonce: issued.challenge, issuedAt }),
  }
  return c.json(out)
})

const refused = (c: Context, why: string, message = 'Your second method could not be checked. Sign again.') => {
  console.log(`second method refused: ${why}`)
  return apiError(c, 400, message, 'ONB_SECOND_METHOD_REFUSED')
}

// The account is created here, and only here on this path: owners [passkey signer, backup], the backup proven.
secondMethod.post('/', async (c) => {
  const row = await openPending(c)
  if (row instanceof Response) return row
  const db = c.env.DB
  const now = c.var.now()
  const body = await jsonBody(c)
  const proof = typeof body?.proof === 'object' && body.proof !== null ? (body.proof as Record<string, unknown>) : null
  const kind = kindOf(proof?.kind)
  const named = backupOf(proof?.address, row)
  if (!proof || !kind || !named || typeof proof.message !== 'string' || proof.message.length > 1024 || typeof proof.signature !== 'string' || !isHex(proof.signature) || proof.signature.length > 300) {
    return refused(c, 'malformed proof')
  }
  const opened = await openChallenge(c.var.settings.sessionSecret, new URL(c.req.url).hostname, body?.token, now, 'backup')
  if (!opened) return refused(c, 'challenge token', 'That signature request expired. Sign again.')
  // Spent before the proof is checked: one challenge is one attempt.
  if (!(await spendChallenge(db, opened.challenge, opened.exp, now))) return refused(c, 'challenge replayed')
  try {
    await verifyBackupProof(
      { kind, address: named.backup, message: proof.message, signature: proof.signature as Hex0x },
      { account: named.account.address, nonce: opened.challenge, issuedAt: issuedAtOf(opened.exp), now: now.getTime() },
    )
  } catch (e) {
    return refused(c, e instanceof BackupOwnerError ? e.code : 'proof')
  }

  const account = named.account
  const accountRow: AccountRow = {
    account_key: row.account_key,
    user_id: row.user_id,
    chain_id: c.var.settings.chainId,
    address: account.address,
    owners_json: JSON.stringify(account.owners),
    passkey_credential_id: row.passkey_credential_id,
    passkey_x: row.passkey_x,
    passkey_y: row.passkey_y,
    salt_nonce: account.saltNonce.toString(),
    preset: conservadorV1.preset,
    policy_version: conservadorV1.version,
    recovery_ack_at: null,
    created_at: now.toISOString(),
    env: row.env,
    is_test: 0,
    passkey_verified_at: row.verified_at,
  }
  if (!(await insertAccount(db, accountRow))) return refused(c, 'credential id already registered', 'This passkey already has an account. Sign in with it.')
  await db.prepare('DELETE FROM onboarding_pending WHERE user_id = ?').bind(row.user_id).run()
  if (row.passkey_backup_eligible !== null && row.passkey_backed_up !== null) {
    let transports: string[] | undefined
    try {
      transports = row.passkey_transports ? (JSON.parse(row.passkey_transports) as string[]) : undefined
    } catch {
      transports = undefined
    }
    await recordPasskeyFlags(db, row.passkey_credential_id, { backupEligible: row.passkey_backup_eligible === 1, backedUp: row.passkey_backed_up === 1 }, transports)
  }
  // The backup and the owner set the account holds from creation, in getOwners order (the table #507 reads).
  // A record, not a gate: the owners are in accounts.owners_json, which derives the address.
  const at = now.toISOString()
  try {
    await db
      .prepare('INSERT INTO account_owner_sets (account_key, backup, backup_kind, verified_at, owners_json, home_tx, updated_at) VALUES (?, ?, ?, ?, ?, NULL, ?) ON CONFLICT(account_key) DO NOTHING')
      .bind(row.account_key, named.backup, kind, at, JSON.stringify(account.owners), at)
      .run()
  } catch (e) {
    console.error(`second method owner set not recorded for ${row.account_key}: ${e instanceof Error ? e.message : String(e)}`)
  }
  c.set('accountKey', row.account_key)
  const out: OwnerResponse = { accountKey: accountRow.account_key, chainId: accountRow.chain_id, address: accountRow.address, owners: ownersOf(accountRow), deployed: false }
  return c.json(out, 201)
})
