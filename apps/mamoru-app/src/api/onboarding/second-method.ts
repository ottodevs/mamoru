import { Hono, type Context } from 'hono'
import { getAddress, isAddress, isHex } from 'viem'
import { TERMS_VERSION, type Hex0x, type OwnerPending, type OwnerResponse, type SecondMethodChallenge } from '@mamoru/domain'
import { conservadorV1 } from '@mamoru/policy'
import { backupOwnerChallenge, BackupOwnerError, verifyBackupProof, type KeyBackupProof } from '@mamoru/account/backup-owner'
import type { AppEnv } from '../context.ts'
import type { Db } from '../env.ts'
import { apiError } from '../errors.ts'
import { recordProvenSigner } from '../accounts/passkeys.ts'
import { insertAccount, ownersOf, recordPasskeyFlags, type AccountRow } from '../accounts/store.ts'
import { credentialOnRecovery, credentialOnSecondPasskey } from '../recovery/binding.ts'
import { CHALLENGE_TTL_SECONDS, issueChallenge, openChallenge, spendChallenge } from '../auth/challenge.ts'
import { checkPossession } from '../auth/registration.ts'
import { decodeB64url } from '../auth/webauthn.ts'
import { counterfactualAccount } from './account.ts'

// otto/mamoru#495: a new account proves a second method before it exists. The passkey registers and proves possession
// as before (POST /owner with secondMethod: true), which leaves a pending row and no address. The second method (a
// recovery file or the owner's own wallet) then signs a text naming the Safe it will have, and the registered passkey
// signs the same choice (account, kind, address, nonce): a session cookie alone cannot pick the second method. Only when
// both check out is the account created, threshold 1:
// - own wallet: owners [passkey signer, wallet];
// - recovery file (otto/mamoru#512): owners [passkey signer], and the file is the guardian of Candide's 7-day
//   SocialRecoveryModule, enabled and set inside the Safe's setup. Stealing the file then only opens a recovery that
//   waits 7 days and that the live passkey cancels.
// The address commits to the second method either way, so it is never answered for a Safe without it.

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

export const pendingView = (row: PendingRow): OwnerPending => ({ pending: true, expiresAt: row.expires_at, credentialId: row.passkey_credential_id })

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

/**
 * The second method the request names, checksummed, and the account it gives: a wallet is a second owner, a recovery file
 * the guardian of the recovery module (#512). Null when it is not an address or cannot be that.
 */
function backupOf(v: unknown, kind: KeyBackupProof['kind'], row: PendingRow): { backup: Hex0x; account: ReturnType<typeof counterfactualAccount> } | null {
  if (typeof v !== 'string' || !isAddress(v, { strict: false })) return null
  const backup = getAddress(v)
  const passkey = { x: row.passkey_x, y: row.passkey_y }
  try {
    return { backup, account: kind === 'recovery-file' ? counterfactualAccount(row.account_key, passkey, undefined, backup) : counterfactualAccount(row.account_key, passkey, backup) }
  } catch {
    return null
  }
}

const b64url = (b: Uint8Array) => {
  let bin = ''
  for (const x of b) bin += String.fromCharCode(x)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/**
 * The challenge the registered passkey asserts to bind its second method (P1 of the #498 audit): base64url of
 * SHA-256 over a text naming the account, the kind, the address and the nonce. Without the passkey's signature over it,
 * whoever holds the session cookie could put their own address in as the second method.
 */
export async function bindChallenge(p: { account: Hex0x; kind: KeyBackupProof['kind']; address: Hex0x; nonce: string }): Promise<string> {
  const text = `Mamoru second method\nAccount: ${getAddress(p.account)}\nKind: ${p.kind}\nAddress: ${getAddress(p.address)}\nNonce: ${p.nonce}`
  return b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))))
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
  const named = kind ? backupOf(body?.address, kind, row) : null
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
    passkeyChallenge: await bindChallenge({ account: named.account.address, kind, address: named.backup, nonce: issued.challenge }),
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
  const named = kind ? backupOf(proof?.address, kind, row) : null
  const pk = typeof body?.passkey === 'object' && body.passkey !== null ? (body.passkey as Record<string, unknown>) : null
  const assertion = {
    authenticatorData: decodeB64url(pk?.authenticatorData, 2048),
    clientDataJSON: decodeB64url(pk?.clientDataJSON, 4096),
    signature: decodeB64url(pk?.signature, 256),
  }
  // otto/mamoru#495: the landing's terms and risks are accepted in this same step; no account without it.
  if (body?.acceptedTerms !== TERMS_VERSION) return apiError(c, 400, 'Accept the terms and the risks to open the account.', 'ONB_TERMS_REQUIRED')
  if (!assertion.authenticatorData || !assertion.clientDataJSON || !assertion.signature) return refused(c, 'no passkey assertion over the second method')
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
  // The registered passkey binds this exact second method to itself (same origin and RP ID as its registration).
  const url = new URL(c.req.url)
  const bound = await checkPossession(
    { authenticatorData: assertion.authenticatorData, clientDataJSON: assertion.clientDataJSON, signature: assertion.signature },
    { challenge: await bindChallenge({ account: named.account.address, kind, address: named.backup, nonce: opened.challenge }), origin: url.origin, rpId: url.hostname },
    { credentialId: row.passkey_credential_id, x: row.passkey_x, y: row.passkey_y },
  )
  if (bound) return refused(c, `passkey binding: ${bound}`)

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
    ...(account.guardian ? { guardian: account.guardian } : {}),
  }
  // otto/mamoru#497: named by a recovery since the sign-up started: one credential, one account.
  if (await credentialOnRecovery(db, row.passkey_credential_id)) return refused(c, 'credential id named by a recovery', 'This passkey cannot open an account. Create a new one and start again.')
  if (await credentialOnSecondPasskey(db, row.passkey_credential_id)) return refused(c, "credential id is an account's second passkey", 'This passkey cannot open an account. Create a new one and start again.')
  // otto/mamoru#495: the acceptance is written before the account, so no account exists without it. A failed write
  // refuses (nothing created, the owner tries again); a row left by an account insert that then loses is harmless.
  try {
    await db.prepare('INSERT INTO terms_acceptances (account_key, user_id, terms_version, accepted_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING').bind(row.account_key, row.user_id, TERMS_VERSION, now.toISOString()).run()
  } catch (e) {
    console.error(`terms acceptance not recorded: ${e instanceof Error ? e.message : String(e)}`)
    return apiError(c, 503, 'Your account could not be opened right now. Try again in a minute.', 'ONB_TERMS_REQUIRED')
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
  // A record, not a gate: the owners are in accounts.owners_json, which derives the address. A guardian is no owner: it
  // is in accounts.guardian, and this table (owner sets for other chains) does not name it.
  const at = now.toISOString()
  if (!account.guardian) try {
    await db
      .prepare('INSERT INTO account_owner_sets (account_key, backup, backup_kind, verified_at, owners_json, home_tx, updated_at) VALUES (?, ?, ?, ?, ?, NULL, ?) ON CONFLICT(account_key) DO NOTHING')
      .bind(row.account_key, named.backup, kind, at, JSON.stringify(account.owners), at)
      .run()
  } catch (e) {
    console.error(`second method owner set not recorded for ${row.account_key}: ${e instanceof Error ? e.message : String(e)}`)
  }
  if (kind === 'wallet') await recordProvenSigner(db, row.account_key, named.backup, kind, at)
  c.set('accountKey', row.account_key)
  const out: OwnerResponse = { accountKey: accountRow.account_key, chainId: accountRow.chain_id, address: accountRow.address, owners: ownersOf(accountRow), ...(account.guardian ? { guardian: account.guardian } : {}), deployed: false }
  return c.json(out, 201)
})
