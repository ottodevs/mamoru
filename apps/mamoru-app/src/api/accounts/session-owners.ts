import type { Address } from '@mamoru/domain'
import { LINK_MAX_ATTEMPTS } from '../auth/rate-limit.ts'
import type { Db, DbStatement, DbValue, Env } from '../env.ts'
import { missingSchema } from '../ops-flags.ts'
import { secondPasskeyLive } from './approver.ts'
import type { ChainFetch } from './other-chains.ts'
import { ownerRpcUrls, readOwnersTwice } from './safe-owners.ts'
import { ownersOf, type AccountRow } from './store.ts'

// otto/mamoru#613 (spec 018 RC-09, RCS-12, RCS-63), behind second_passkey_live: a signer that is gone ends the account's
// sessions and its open support links, however it was removed.
//
// accounts.session_epoch is the number a session cookie must reach; accounts.session_owners the home's owners that epoch was
// issued under. Whenever the Worker holds owners two providers agreed on (a sign-in, the Security panel, the daily renewal
// of a session) they are compared: one of the kept set gone raises the epoch and keeps the new set, in one statement that
// holds only while the kept set is the one compared, so it happens once however many requests see it. A new owner is only
// kept. A removal Mamoru settles itself (owner-removal.ts) and a recovery the operator says is home ready
// (recovery/state.ts) do the same at once, and nothing is raised twice for them.
//
// accounts.session_owners_block is the block that set was read at. Owners from a block before it are not compared: two
// providers that are both behind neither let a removed signer back in nor end the sessions of an account that just added
// one, and a signer removed and added again is kept like any other new owner.

/** An account's home as its sessions were issued. Read before the owners it is compared with. */
export type Held = Pick<AccountRow, 'account_key' | 'user_id' | 'address' | 'owners_json' | 'session_owners' | 'session_owners_block'> & { epoch: number }
/** The home's owners as two providers gave them, and the lower of the blocks they were at. */
export type Seen = { owners: readonly Address[]; block: number }

const HELD = 'SELECT account_key, user_id, address, owners_json, session_owners, session_owners_block, (SELECT MAX(session_epoch) FROM accounts u WHERE u.user_id = accounts.user_id) AS epoch FROM accounts WHERE'

export const heldOf = (db: Db, accountKey: string): Promise<Held | null> => db.prepare(`${HELD} account_key = ?`).bind(accountKey).first<Held>()

/**
 * SQL, of a row of `accounts`: Mamoru has a record that the home's signers changed, or that a change of them was asked for
 * (otto/mamoru#660, spec 018 RC-09). Each is written before Mamoru relays the transaction that makes the change: the add of
 * an owner (account_owner_sets), a removal (account_owner_removals), a recovery (guardian_recovery_challenges); once a passkey
 * was added (second_passkeys); or once it was seen on chain, when it was made outside Mamoru: a recovery (recovery_requests_by_module, and
 * recovery_requests before it, which a Worker from before still writes) and an owner that came or went (session_owners). The set an account was created with has a row in account_owner_sets too, and that is no change. What is
 * written another way than expected reads as a change: the chain is asked, and it decides.
 */
export const SIGNERS_MOVED = `(accounts.session_owners IS NOT NULL
  OR EXISTS (SELECT 1 FROM account_owner_sets s WHERE s.account_key = accounts.account_key AND (instr(lower(accounts.owners_json), lower(s.backup)) = 0 OR lower(COALESCE(s.owners_json, '')) != lower(accounts.owners_json)))
  OR EXISTS (SELECT 1 FROM second_passkeys p WHERE p.account_key = accounts.account_key)
  OR EXISTS (SELECT 1 FROM account_owner_removals r WHERE r.account_key = accounts.account_key)
  OR EXISTS (SELECT 1 FROM guardian_recovery_challenges g WHERE g.account_key = accounts.account_key AND g.new_owner IS NOT NULL)
  OR EXISTS (SELECT 1 FROM recovery_requests_by_module m WHERE m.account_key = accounts.account_key)
  OR EXISTS (SELECT 1 FROM recovery_requests q WHERE q.account_key = accounts.account_key))`

const signersMoved = async (db: Db, accountKey: string): Promise<boolean> => !!(await db.prepare(`SELECT ${SIGNERS_MOVED} AS moved FROM accounts WHERE account_key = ?`).bind(accountKey).first<{ moved: number }>())?.moved

const setOf = (owners: readonly string[]): string[] => [...new Set(owners.map((o) => o.toLowerCase()))].sort()
const keptSet = (h: Held): string[] => setOf(h.session_owners ? (JSON.parse(h.session_owners) as string[]) : ownersOf(h))
/** Whether `owner` is in the set the open sessions were issued under. */
export const keeps = (h: Held, owner: Address): boolean => keptSet(h).includes(owner.toLowerCase())
/** SQL: nothing newer than block `?` was kept. */
const NOT_NEWER = 'COALESCE(session_owners_block, 0) <= ?'

/**
 * What ends every session of the account and its open support links, for one batch, and only while `holds` is true of the
 * home's row. The raise is last: the links are judged by the same row before it changes. A session's epoch is checked
 * against the highest of the user's accounts, so raising the home's is enough. The kept block never goes back.
 */
export async function ending(db: Db, home: Pick<AccountRow, 'account_key' | 'user_id'>, next: Seen, holds: string, args: DbValue[]): Promise<DbStatement[]> {
  const raise = db
    .prepare(`UPDATE accounts SET session_epoch = (SELECT MAX(session_epoch) FROM accounts WHERE user_id = ?) + 1, session_owners = ?, session_owners_block = MAX(COALESCE(session_owners_block, 0), ?) WHERE account_key = ? AND ${holds} RETURNING session_epoch`)
    .bind(home.user_id, JSON.stringify(setOf(next.owners)), next.block, home.account_key, ...args)
  try {
    await db.prepare('SELECT 1 AS x FROM support_signin_links LIMIT 1').first()
  } catch (e) {
    if (!missingSchema(e)) throw e
    return [raise]
  }
  // Out of attempts, not used: nobody signed in with it.
  const links = db
    .prepare(`UPDATE support_signin_links SET attempts = MAX(attempts, ?) WHERE account_key = ? AND used_at IS NULL AND EXISTS (SELECT 1 FROM accounts WHERE account_key = ? AND ${holds})`)
    .bind(LINK_MAX_ATTEMPTS, home.account_key, home.account_key, ...args)
  return [links, raise]
}

/**
 * For the batch that names the removal of `owner`: it is kept as an owner now, seen by a reader or not, so that settling its
 * removal ends the sessions once, and a sign-in of its own that is under way ends with them. Empty while the flag is off, and
 * when it cannot be read: the removal is prepared all the same, and an owner that signed in is in the kept set already.
 */
export async function keptForRemoval(db: Db, row: AccountRow, owner: Address): Promise<DbStatement[]> {
  try {
    if (!(await secondPasskeyLive(db))) return []
  } catch (e) {
    console.error('owner of a removal not kept for its sessions', e instanceof Error ? e.message : String(e))
    return []
  }
  const kept = 'COALESCE(session_owners, lower(owners_json))'
  const goes = owner.toLowerCase()
  return [db.prepare(`UPDATE accounts SET session_owners = json_insert(${kept}, '$[#]', ?) WHERE account_key = ? AND instr(${kept}, ?) = 0`).bind(goes, row.account_key, goes)]
}

/**
 * For the batch that settles the removal of `owner`, which left `after`: what ends the sessions issued while it was an
 * owner. Nothing when a reader already ended them: it is no longer in the kept set. Empty while second_passkey_live is off;
 * a flag that cannot be read throws, and the caller has written nothing yet.
 */
export async function endedByRemoval(db: Db, row: AccountRow, owner: Address, after: Seen): Promise<DbStatement[]> {
  if (!(await secondPasskeyLive(db))) return []
  const gone = owner.toLowerCase()
  // No set kept: it was named while the flag was off, and nobody has compared since.
  return ending(db, row, after, `instr(COALESCE(session_owners, ?), ?) > 0 AND ${NOT_NEWER}`, [gone, gone, after.block])
}

/** Whether a batch that ends with `ending`'s raise at `i` raised. */
export const raised = (batch: { results: unknown[] }[], i: number): number | null => (batch[i]?.results[0] as { session_epoch: number } | undefined)?.session_epoch ?? null

/** How often a sign-in compares again after another request changed the kept set first. */
const TRIES = 3

/**
 * `now`: the home's owners as two providers just gave them. Ends the sessions when a kept owner is gone, and answers the
 * epoch a session must carry from here on. `opening`: for a sign-in, before its cookie: its owners are kept, and null means
 * that could not be done (the caller opens no session).
 */
export async function sessionsUnder(db: Db, held: Held, now: Seen, opening: boolean): Promise<number | null> {
  const next = setOf(now.owners)
  let h = held
  for (let i = 0; i < TRIES; i++) {
    const kept = keptSet(h)
    if (kept.join() === next.join()) return h.epoch
    // Another request kept a later answer: this one decides nothing. A sign-in reads the owners again, a reader answers what
    // that request left.
    if (now.block < (h.session_owners_block ?? 0)) return opening ? null : h.epoch
    const gone = kept.filter((o) => !next.includes(o))
    const was = h.session_owners ?? null
    if (gone.length) {
      const batch = await ending(db, h, now, `session_owners IS ? AND ${NOT_NEWER}`, [was, now.block])
      const epoch = raised(await db.batch(batch), batch.length - 1)
      if (epoch !== null) {
        console.log(`sessions of ${h.account_key} ended: ${gone.join(', ')} no longer on its Safe`)
        return epoch
      }
    } else {
      const took = await db
        .prepare(`UPDATE accounts SET session_owners = ?, session_owners_block = ? WHERE account_key = ? AND session_owners IS ? AND ${NOT_NEWER} RETURNING account_key`)
        .bind(JSON.stringify(next), now.block, h.account_key, was, now.block)
        .first<{ account_key: string }>()
      if (took) return h.epoch
    }
    // Another request changed the kept set first. A sign-in compares again; a reader answers what that request left.
    const again = await heldOf(db, h.account_key)
    if (!opening || !again) return again?.epoch ?? null
    h = again
  }
  return null
}

/** The epoch a session of this user must carry now; 0 until migration 0055 is applied. */
export async function sessionEpochOf(db: Db, userId: string): Promise<number> {
  try {
    return (await db.prepare('SELECT COALESCE(MAX(session_epoch), 0) AS epoch FROM accounts WHERE user_id = ?').bind(userId).first<{ epoch: number }>())?.epoch ?? 0
  } catch (e) {
    if (!missingSchema(e)) throw e
    return 0
  }
}

/**
 * The epoch a session of `userId` needs to be renewed, once the owners of its home were read again. `epoch`: the one it
 * needs now, and the answer while the flag is off. Null: not known, so it is not renewed and goes on until its own end. Owners
 * that nobody could read stop no renewal for an account whose signers never changed (SIGNERS_MOVED): it is renewed as before
 * the flag. Two providers that differ do: one of them may have seen a signer go.
 */
export async function renewalEpoch(env: Env, fetcher: ChainFetch, chainId: number, userId: string, epoch: number): Promise<number | null> {
  try {
    if (!(await secondPasskeyLive(env.DB))) return epoch
    const { results: homes } = await env.DB.prepare(`${HELD} user_id = ? AND chain_id = ? AND remote_json IS NULL`).bind(userId, chainId).all<Held>()
    let needed = epoch
    for (const h of homes) {
      const read = await readOwnersTwice(fetcher, ownerRpcUrls(env, chainId), chainId, h.address, h.session_owners_block ?? 0)
      if (read.kind === 'unread' && (read.differ || (await signersMoved(env.DB, h.account_key)))) return null
      const e = read.kind === 'safe' ? await sessionsUnder(env.DB, h, read, false) : h.epoch
      if (e === null) return null
      needed = Math.max(needed, e)
    }
    return needed
  } catch (e) {
    console.error('session not renewed', e instanceof Error ? e.message : String(e))
    return null
  }
}
