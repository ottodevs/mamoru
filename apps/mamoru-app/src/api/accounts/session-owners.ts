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
// kept. A removal Mamoru settles itself (owner-removal.ts) does the same at once, and nothing is raised twice for it.
//
// That also bounds a late answer: a removed signer let in by two providers that are both behind is kept as an owner, and
// the next answer without it ends that session.

/** An account's home as its sessions were issued. Read before the owners it is compared with. */
export type Held = Pick<AccountRow, 'account_key' | 'user_id' | 'address' | 'owners_json' | 'session_owners'> & { epoch: number }

const HELD = 'SELECT account_key, user_id, address, owners_json, session_owners, (SELECT MAX(session_epoch) FROM accounts u WHERE u.user_id = accounts.user_id) AS epoch FROM accounts WHERE'

export const heldOf = (db: Db, accountKey: string): Promise<Held | null> => db.prepare(`${HELD} account_key = ?`).bind(accountKey).first<Held>()

const setOf = (owners: readonly string[]): string[] => [...new Set(owners.map((o) => o.toLowerCase()))].sort()
const keptSet = (h: Held): string[] => setOf(h.session_owners ? (JSON.parse(h.session_owners) as string[]) : ownersOf(h))

/**
 * What ends every session of the account and its open support links, for one batch, and only while `holds` is true of the
 * home's row. The raise is last: the links are judged by the same row before it changes. A session's epoch is checked
 * against the highest of the user's accounts, so raising the home's is enough.
 */
async function ending(db: Db, home: Pick<AccountRow, 'account_key' | 'user_id'>, next: readonly string[], holds: string, args: DbValue[]): Promise<DbStatement[]> {
  const raise = db
    .prepare(`UPDATE accounts SET session_epoch = (SELECT MAX(session_epoch) FROM accounts WHERE user_id = ?) + 1, session_owners = ? WHERE account_key = ? AND ${holds} RETURNING session_epoch`)
    .bind(home.user_id, JSON.stringify(next), home.account_key, ...args)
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
 * removal ends the sessions once, and a sign-in of its own that is under way ends with them. Empty while the flag is off.
 */
export async function keptForRemoval(db: Db, row: AccountRow, owner: Address): Promise<DbStatement[]> {
  if (!(await secondPasskeyLive(db))) return []
  const kept = 'COALESCE(session_owners, lower(owners_json))'
  const goes = owner.toLowerCase()
  return [db.prepare(`UPDATE accounts SET session_owners = json_insert(${kept}, '$[#]', ?) WHERE account_key = ? AND instr(${kept}, ?) = 0`).bind(goes, row.account_key, goes)]
}

/**
 * For the batch that settles the removal of `owner`, which left `after`: what ends the sessions issued while it was an
 * owner. Nothing when a reader already ended them: it is no longer in the kept set. Empty while second_passkey_live is off;
 * a flag that cannot be read throws, and the caller has written nothing yet.
 */
export async function endedByRemoval(db: Db, row: AccountRow, owner: Address, after: readonly Address[]): Promise<DbStatement[]> {
  if (!(await secondPasskeyLive(db))) return []
  const gone = owner.toLowerCase()
  // No set kept: it was named while the flag was off, and nobody has compared since.
  return ending(db, row, setOf(after), 'instr(COALESCE(session_owners, ?), ?) > 0', [gone, gone])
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
export async function sessionsUnder(db: Db, held: Held, now: readonly Address[], opening: boolean): Promise<number | null> {
  const next = setOf(now)
  let h = held
  for (let i = 0; i < TRIES; i++) {
    const kept = keptSet(h)
    const gone = kept.filter((o) => !next.includes(o))
    const was = h.session_owners ?? null
    if (gone.length) {
      const batch = await ending(db, h, next, 'session_owners IS ?', [was])
      const epoch = raised(await db.batch(batch), batch.length - 1)
      if (epoch !== null) {
        console.log(`sessions of ${h.account_key} ended: ${gone.join(', ')} no longer on its Safe`)
        return epoch
      }
    } else {
      const added = next.filter((o) => !kept.includes(o))
      if (!added.length) return h.epoch
      // A reader does not take back the owner of a removal Mamoru settled: its answer may be a block late, and the next one
      // would sign out the device that approved it. A sign-in does: that owner may be the one signing in.
      const settled = opening ? '' : " AND NOT EXISTS (SELECT 1 FROM account_owner_removals r WHERE r.account_key = accounts.account_key AND r.state = 'done' AND instr(?, lower(r.owner)) > 0)"
      const took = await db
        .prepare(`UPDATE accounts SET session_owners = ? WHERE account_key = ? AND session_owners IS ?${settled} RETURNING account_key`)
        .bind(JSON.stringify(next), h.account_key, was, ...(opening ? [] : [JSON.stringify(added)]))
        .first<{ account_key: string }>()
      if (took) return h.epoch
    }
    // Another request changed the kept set first. A sign-in compares again; a reader answers what that request left.
    const again = await heldOf(db, h.account_key)
    if (!opening || !again) return again?.epoch ?? null
    // And it ended the sessions: an owner of this reading that is not in the set it left may be the one that went. It is not
    // taken back; the next attempt reads the owners again.
    const left = keptSet(again)
    if (again.epoch !== held.epoch && next.some((o) => !left.includes(o))) return null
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
 * needs now, and the answer while the flag is off. Null: not known, so it is not renewed and goes on until its own end.
 */
export async function renewalEpoch(env: Env, fetcher: ChainFetch, chainId: number, userId: string, epoch: number): Promise<number | null> {
  try {
    if (!(await secondPasskeyLive(env.DB))) return epoch
    const { results: homes } = await env.DB.prepare(`${HELD} user_id = ? AND chain_id = ? AND remote_json IS NULL`).bind(userId, chainId).all<Held>()
    let needed = epoch
    for (const h of homes) {
      const read = await readOwnersTwice(fetcher, ownerRpcUrls(env, chainId), chainId, h.address)
      if (read.kind === 'unread') return null
      const e = read.kind === 'safe' ? await sessionsUnder(env.DB, h, read.owners, false) : h.epoch
      if (e === null) return null
      needed = Math.max(needed, e)
    }
    return needed
  } catch (e) {
    console.error('session not renewed', e instanceof Error ? e.message : String(e))
    return null
  }
}
