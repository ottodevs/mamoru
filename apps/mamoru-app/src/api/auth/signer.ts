import { getAddress, keccak256, toHex, type Hex } from 'viem'
import { approves, approvingSigner, proofKey } from '@mamoru/account/passkey-owner'
import { baseRegistry } from '@mamoru/registry'
import type { Address } from '@mamoru/domain'
import type { Context } from 'hono'
import type { AppEnv } from '../context.ts'
import type { Db } from '../env.ts'
import { apiError } from '../errors.ts'
import { ownerRpcUrls, readOwnersTwice, type OwnersAnswer } from '../accounts/safe-owners.ts'
import { sessionsUnder, type Seen } from '../accounts/session-owners.ts'
import { advanceSignCount, markPasskeyVerified, ownersOf, recordPasskeyFlags, type AccountRow } from '../accounts/store.ts'
import { advanceRecoveredSignCount, recoveredSeen } from '../recovery/binding.ts'
import type { SigningKey } from './owner-assertion.ts'
import { DECOY_KEY } from './webauthn.ts'

// otto/mamoru#613 (spec 018 RC-08, RC-09), behind the /ops flag second_passkey_live: a passkey signs in when it is an
// owner of the home Safe now, whichever it is: the one the account was created with, a second one, or the one a recovery
// installed, once the operator said that recovery is home ready (RC-33, recovery/state.ts). What the account's rows say only
// names the candidate; the chain decides.
//
// Nothing about a credential shows in the answer or in its cost. For every request, whatever is wrong with it: one lookup
// over the three tables, one account row, one read of an owner set (the home's, or a fixed address when there is no
// account), and one P-256 verification (owner-assertion.ts). An unknown credential, one of a removed signer, and one two
// accounts name all end as "no row", the same path and the same refusal, and none of them writes anything about an account.
// When fewer than two providers answer the refusal is "try again", for an unknown credential as for the owner. When no two
// agree, that is about one home, which an unknown credential does not have: "try again" goes only to whoever proved to hold
// a passkey that at least one of them lists as an owner, and anyone else, a removed signer too, gets the refusal an unknown
// credential gets.

/** Read when no account matches: an address nobody deploys to, so the read costs the same and says "no Safe". */
const NO_HOME = getAddress(`0x${keccak256(toHex('mamoru:signin:no-home:v1')).slice(26)}`) as Address

type Named = { kind: 'creation' | 'second' | 'recovery'; account_key: string; x: Hex; y: Hex; count: number; nonce: string | null; live: number }

/**
 * `row`: the account, whose passkey fields are the passkey it was created with, whoever signs. `credentialId`, `x`, `y`,
 * `count`: the passkey that signs in. `epoch`: the user's, read before the owners. `seen`: the home's owners, as two
 * providers said; null when it is not deployed, or when they did not agree.
 */
export type Signer = Pick<Named, 'kind' | 'x' | 'y' | 'count' | 'nonce'> & { row: AccountRow; credentialId: string; epoch: number; seen: Seen | null }

/**
 * The account `credentialId` signs in to, or null. `unread`: the owners could not be read, by anyone (`all`), or no two
 * providers agree about this home (`home`): `signer` is then who the credential is for at least one of them, with nothing
 * decided. The session epoch is read before the owners: a signer removed in between ends the session this sign-in opens.
 */
export async function signerOf(c: Context<AppEnv>, credentialId: string): Promise<{ signer: Signer | null; unread: false | 'all' | 'home' }> {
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
    .prepare('SELECT a.*, (SELECT MAX(session_epoch) FROM accounts WHERE user_id = a.user_id) AS user_epoch FROM accounts a WHERE a.account_key = ? AND a.chain_id = ? AND a.remote_json IS NULL')
    .bind(named?.account_key ?? '', chainId)
    .first<AccountRow & { user_epoch: number }>()
  const read = await readOwnersTwice(c.var.chainFetch, ownerRpcUrls(c.env, chainId), chainId, account?.address ?? NO_HOME, account?.session_owners_block ?? 0)
  if (read.kind === 'unread' && !read.differ) return { signer: null, unread: 'all' }

  // The signer is derived with or without an account, from the decoy key when there is none.
  const creation = proofKey(account ? { x: account.passkey_x, y: account.passkey_y } : DECOY_KEY)
  const key = proofKey(named ?? DECOY_KEY)
  const owns = (said: OwnersAnswer): boolean => {
    // A home not deployed yet has its creation owners.
    const owners = said.kind === 'safe' ? said.owners : account ? ownersOf(account) : []
    const signer = creation && key ? approvingSigner(creation, key, owners, baseRegistry) : null
    return !!signer && approves(signer, owners)
  }
  // When no two agree, one that lists it is enough to say "try again", and no more than that.
  const eligible = (read.kind === 'unread' ? (read.differ ?? []) : [read]).map(owns).includes(true)
  if (!named || !account || !eligible) {
    if (named && account) console.log(`signin: the ${named.kind} passkey of account ${account.account_key} is not an owner of its Safe`)
    return { signer: null, unread: false }
  }
  const { user_epoch, ...row } = account
  const { kind, x, y, count, nonce } = named
  return { signer: { kind, x, y, count, nonce, credentialId, row, epoch: user_epoch, seen: read.kind === 'safe' ? read : null }, unread: read.kind === 'unread' && 'home' }
}

/** RC-09: the one answer when the owners could not be read, whoever asks. */
export const tryAgain = (c: Context) => apiError(c, 503, 'Mamoru could not read the account just now. Try again.', 'AUTH_SIGNIN_UNAVAILABLE')

/**
 * RC-09: the epoch of the session this sign-in opens, once its assertion checked out and before the cookie: the owners it was
 * allowed under are compared with the ones the open sessions were issued under (accounts/session-owners.ts), so a signer
 * that is gone loses its sessions now. Null: that could not be done, and no session is opened.
 */
export const epochFor = async (db: Db, s: Signer): Promise<number | null> => (s.seen ? sessionsUnder(db, { ...s.row, epoch: s.epoch }, s.seen, true) : s.epoch)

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
