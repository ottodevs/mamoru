import type { Hex } from 'viem'
import { approves, approvingSigner, proofKey } from '@mamoru/account/passkey-owner'
import { baseRegistry } from '@mamoru/registry'
import type { Context } from 'hono'
import type { AppEnv } from '../context.ts'
import type { Db } from '../env.ts'
import { apiError } from '../errors.ts'
import { ownerRpcUrls, readOwnersTwice, type OwnersAnswer } from '../accounts/safe-owners.ts'
import { sessionsUnder, SIGNERS_MOVED, type Seen } from '../accounts/session-owners.ts'
import { advanceSignCount, markPasskeyVerified, ownersOf, recordPasskeyFlags, type AccountRow } from '../accounts/store.ts'
import { advanceRecoveredSignCount, recoveredSeen } from '../recovery/binding.ts'
import type { SigningKey } from './owner-assertion.ts'
import { DECOY_KEY } from './webauthn.ts'

// otto/mamoru#613 (spec 018 RC-08, RC-09), behind the /ops flag second_passkey_live: a passkey signs in when it is an
// owner of the home Safe now, whichever it is: the one the account was created with, a second one, or the one a recovery
// installed, once the operator said that recovery is home ready (RC-33, recovery/state.ts). What the account's rows say only
// names the candidate; the chain decides, for an account whose signers Mamoru has a record of changing (SIGNERS_MOVED).
//
// otto/mamoru#660: every other account has its creation owners, as far as Mamoru knows, and signs in as it did before the flag:
// nobody whose signers never changed waits for a provider to sign in. Its owners are read once it is in
// (lookLater), so a signer removed outside Mamoru gets one sign-in at most while the chain can be read.
//
// Nothing about a credential shows in the answer. For every request, whatever is wrong with it: one lookup over the three
// tables, one account row, and one P-256 verification (owner-assertion.ts). An unknown credential, one of a removed signer,
// and one two accounts name all end in the same refusal, and none of them writes anything about an account but the count of
// refusals under a credential id that exists, which only the log reads. When the owners could not be read, "try again" goes only to whoever proved to hold a passkey that may be an
// owner: one that a provider lists, or any that the account names when fewer than two answered. Anyone else gets the refusal
// an unknown credential gets. The time tells one thing, to whoever knows a credential id: that this account's signers changed.

type Named = { kind: 'creation' | 'second' | 'recovery'; account_key: string; x: Hex; y: Hex; count: number; nonce: string | null; live: number }

/**
 * `row`: the account, whose passkey fields are the passkey it was created with, whoever signs. `credentialId`, `x`, `y`,
 * `count`: the passkey that signs in. `epoch`: the user's, read before the owners. `seen`: the home's owners, as two
 * providers said; null when it is not deployed, when they did not agree, or when they were not asked (`asked`).
 */
export type Signer = Pick<Named, 'kind' | 'x' | 'y' | 'count' | 'nonce'> & { row: AccountRow; credentialId: string; epoch: number; seen: Seen | null; asked: boolean }

/**
 * The account `credentialId` signs in to, or null. `unread`: no two providers said the same about its home: `signer` is then
 * who the credential may be of, with nothing decided. The session epoch is read before the owners: a signer removed in
 * between ends the session this sign-in opens. `ask`: whether the owners are read for any account, or only for one with a
 * record of a change (and for one whose creation owners do not have the passkey, which nobody expects).
 */
export async function signerOf(c: Context<AppEnv>, credentialId: string, ask: 'always' | 'once changed'): Promise<{ signer: Signer | null; unread: boolean }> {
  const db = c.env.DB
  const chainId = c.var.settings.chainId
  const { results } = await db
    .prepare(
      `SELECT 'creation' AS kind, account_key, passkey_x AS x, passkey_y AS y, passkey_sign_count AS count, NULL AS nonce, 1 AS live FROM accounts WHERE passkey_credential_id = ? AND chain_id = ?
       UNION ALL SELECT 'second', account_key, x, y, sign_count, NULL, 1 FROM second_passkeys WHERE credential_id = ?
       UNION ALL SELECT 'recovery', account_key, passkey_x, passkey_y, COALESCE(sign_count, 0), nonce, bound_at IS NOT NULL FROM guardian_recovery_challenges WHERE credential_id = ? AND new_owner IS NOT NULL`,
    )
    .bind(credentialId, chainId, credentialId, credentialId)
    .all<Named>()
  // Named twice, by two accounts or twice by one: it signs in to neither, and the log says so.
  if (results.length > 1) console.warn(`signin: a credential is named ${results.length} times (${results.map((r) => `${r.kind} of ${r.account_key}`).join(', ')}): refused as ambiguous`)
  // A recovery that is not home ready names nobody yet, whatever a read of the latest block would show (RC-31).
  const named = results.length === 1 && results[0]!.live ? results[0]! : null
  const account = await db
    .prepare(`SELECT accounts.*, (SELECT MAX(session_epoch) FROM accounts u WHERE u.user_id = accounts.user_id) AS user_epoch, ${SIGNERS_MOVED} AS moved FROM accounts WHERE account_key = ? AND chain_id = ? AND remote_json IS NULL`)
    .bind(named?.account_key ?? '', chainId)
    .first<AccountRow & { user_epoch: number; moved: number }>()

  // The signer is derived with or without an account, from the decoy key when there is none.
  const creation = proofKey(account ? { x: account.passkey_x, y: account.passkey_y } : DECOY_KEY)
  const key = proofKey(named ?? DECOY_KEY)
  const owns = (said: OwnersAnswer | null): boolean => {
    // A home not deployed yet has its creation owners, and so has one that was not asked for.
    const owners = said?.kind === 'safe' ? said.owners : account ? ownersOf(account) : []
    const signer = creation && key ? approvingSigner(creation, key, owners, baseRegistry) : null
    return !!signer && approves(signer, owners)
  }
  const read = account && (ask === 'always' || account.moved || !owns(null)) ? await readOwnersTwice(c.var.chainFetch, ownerRpcUrls(c.env, chainId), chainId, account.address, account.session_owners_block ?? 0) : null
  // When no two agree, one that lists it is enough to say "try again", and no more than that; so is that too few answered.
  const eligible = read?.kind === 'unread' ? !read.differ || read.differ.some(owns) : owns(read)
  if (!named || !account || !eligible) {
    if (named && account) console.log(`signin: the ${named.kind} passkey of account ${account.account_key} is not an owner of its Safe`)
    return { signer: null, unread: false }
  }
  const { user_epoch, moved: _, ...row } = account
  const { kind, x, y, count, nonce } = named
  return { signer: { kind, x, y, count, nonce, credentialId, row, epoch: user_epoch, seen: read?.kind === 'safe' ? read : null, asked: !!read }, unread: read?.kind === 'unread' }
}

/** RC-09: the answer when the owners could not be read, for whoever proved to hold a passkey that may be one of them. */
export const tryAgain = (c: Context) => apiError(c, 503, 'Mamoru could not read the account just now. Try again.', 'AUTH_SIGNIN_UNAVAILABLE')

/**
 * RC-09: the epoch of the session this sign-in opens, once its assertion checked out and before the cookie: the owners it was
 * allowed under are compared with the ones the open sessions were issued under (accounts/session-owners.ts), so a signer
 * that is gone loses its sessions now. Null: that could not be done, and no session is opened.
 */
export const epochFor = async (db: Db, s: Signer): Promise<number | null> => (s.seen ? sessionsUnder(db, { ...s.row, epoch: s.epoch }, s.seen, true) : s.epoch)

/**
 * otto/mamoru#660: for a sign-in that asked no chain, after it: the owners are read, and a signer that is gone ends the
 * account's sessions, the one just opened with them, and leaves a record (SIGNERS_MOVED), so the chain decides from then on.
 * Nobody waits for it, and a read that fails decides nothing: the next sign-in, renewal or Security panel reads again. The
 * session goes too when the one that is gone is another signer: the next sign-in opens one that stays.
 */
export function lookLater(c: Context<AppEnv>, s: Signer): void {
  if (s.asked) return
  const chainId = c.var.settings.chainId
  const look = async () => {
    const read = await readOwnersTwice(c.var.chainFetch, ownerRpcUrls(c.env, chainId), chainId, s.row.address, s.row.session_owners_block ?? 0)
    if (read.kind === 'safe') await sessionsUnder(c.env.DB, { ...s.row, epoch: s.epoch }, read, false)
  }
  const later = look().catch((e) => console.error('owners not compared after a sign-in', e instanceof Error ? e.message : String(e)))
  try {
    c.executionCtx.waitUntil(later)
  } catch {
    // No ExecutionContext in this runtime (e.g. tests): it runs detached.
  }
}

/** The key verifyOwner checks. Each passkey has its own signature counter: one that signs in never holds another back. */
export const signingKey = (db: Db, s: Signer | null, decided: boolean): SigningKey | null => s && { x: s.x, y: s.y, count: s.count, advance: advanceSigner(db, s, decided) }

function advanceSigner(db: Db, s: Signer, decided: boolean): (count: number) => Promise<boolean> {
  // Nobody signs in on this one: nothing is written.
  if (!decided) return async () => true
  if (s.kind === 'creation') return (n) => advanceSignCount(db, s.row.account_key, n)
  if (s.kind === 'recovery') return (n) => advanceRecoveredSignCount(db, s.nonce!, n)
  return async (n) =>
    (await db
      .prepare('UPDATE second_passkeys SET sign_count = ? WHERE account_key = ? AND credential_id = ? AND sign_count < ? RETURNING proxy')
      .bind(n, s.row.account_key, s.credentialId, n)
      .first<{ proxy: string }>()) !== null
}

/** What is kept once this passkey signed in: when, and its copy flags. */
export async function recordSignIn(db: Db, s: Signer, flags: { backupEligible: boolean; backedUp: boolean } | null, at: string): Promise<void> {
  if (s.kind === 'creation') {
    await markPasskeyVerified(db, s.credentialId, at)
    await recordPasskeyFlags(db, s.credentialId, flags)
  } else if (s.kind === 'recovery') await recoveredSeen(db, s.nonce!, at)
  else {
    await db
      .prepare('UPDATE second_passkeys SET verified_at = ?, backup_eligible = COALESCE(?, backup_eligible), backed_up = COALESCE(?, backed_up) WHERE account_key = ? AND credential_id = ?')
      .bind(at, flags ? Number(flags.backupEligible) : null, flags ? Number(flags.backedUp) : null, s.row.account_key, s.credentialId)
      .run()
  }
}
