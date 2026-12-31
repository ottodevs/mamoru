import { getAddress, isAddress, isAddressEqual, type Hex } from 'viem'
import type { Address } from '@mamoru/domain'
import { isRemoveOwnerOnly, ownersAfterRemove, prevOwnerOf, safeTxHashOf, sameOwners } from '@mamoru/account/backup-owner'
import type { Db, Env } from '../env.ts'
import { fundingRpcUrls } from './chain-funding.ts'
import type { ChainFetch } from './other-chains.ts'
import { secondPasskeyLive } from './approver.ts'
import { readSafeOwners } from './owner-set.ts'
import { ownersOf, type AccountRow } from './store.ts'
import { ownerRpcUrls, readOwnersTwice } from './safe-owners.ts'
import { endedByRemoval, heldOf, raised, sessionsUnder, type Seen } from './session-owners.ts'

// otto/mamoru#594: the owner removal an account is making (account_owner_removals), and the records that follow it once
// the home Safe shows it: account_owner_sets (the set every other Safe follows) and second_passkeys (a passkey's key).
// Same rule as an add (#498): a record is written only from the Worker's own read of the home Safe, never from the
// operator's word alone.

export type RemovalRow = { account_key: string; owner: string; owners_before: string; state: 'named' | 'done'; home_tx: string | null; named_at: string; updated_at: string }
export type Removal = { owner: Address; before: Address[]; after: Address[]; state: 'named' | 'done' }

const parse = (r: RemovalRow): Removal => {
  const before = (JSON.parse(r.owners_before) as string[]).map((o) => getAddress(o) as Address)
  const owner = getAddress(r.owner) as Address
  return { owner, before, after: ownersAfterRemove(before, owner), state: r.state }
}

/** The account's removal row, or null. A missing table (migration not applied) reads as none. */
export async function removalOf(db: Db, accountKey: string): Promise<Removal | null> {
  try {
    const r = await db.prepare('SELECT * FROM account_owner_removals WHERE account_key = ?').bind(accountKey).first<RemovalRow>()
    return r ? parse(r) : null
  } catch (e) {
    console.error('owner removal read failed', e instanceof Error ? e.message : String(e))
    return null
  }
}

/**
 * The home's owners now, to settle a removal by. While second_passkey_live is on, as every reader that ends sessions needs
 * them: said by two providers, at or after the block the kept set is from. Off: any provider's word, as before, and no block.
 * Null: not read. `expects`: the owners after the change that the caller waits for (readSafeOwners).
 */
export async function homeNow(env: Env, fetcher: ChainFetch, row: AccountRow, expects?: readonly Address[]): Promise<{ owners: Address[]; block: number } | null> {
  if (!(await secondPasskeyLive(env.DB))) {
    const owners = await readSafeOwners(fetcher, fundingRpcUrls(env, row.chain_id), row.address, expects)
    return owners && { owners, block: 0 }
  }
  const held = await heldOf(env.DB, row.account_key)
  const read = await readOwnersTwice(fetcher, ownerRpcUrls(env, row.chain_id), row.chain_id, row.address, held?.session_owners_block ?? 0)
  return read.kind === 'safe' ? read : null
}

/**
 * The records once the home Safe holds `seen.owners` (the removal ran, as homeNow read it): the owner set every other Safe
 * follows, and the second passkey's key when the owner was one. account_owner_sets keeps its named backup (an add in flight
 * is settled against it); its row goes only when the set is back to the one the Safe was created with and the backup is the
 * owner removed. With second_passkey_live on it also ends the account's sessions and its open support links
 * (session-owners.ts): `epoch` is the one a session needs from there on, null when this call ended none. The flag is read
 * before anything is written: a read that fails throws there, the removal stays 'named' and the next reader settles it.
 */
export async function recordRemoval(db: Db, row: AccountRow, owner: Address, seen: Seen, at: string, txHash?: string | null): Promise<{ epoch: number | null }> {
  const after = seen.owners
  const ends = await endedByRemoval(db, row, owner, seen)
  const created = ownersOf(row)
  const set = await db.prepare('SELECT backup FROM account_owner_sets WHERE account_key = ?').bind(row.account_key).first<{ backup: string }>()
  if (set && isAddressEqual(set.backup as Address, owner) && sameOwners(after, created)) {
    await db.prepare('DELETE FROM account_owner_sets WHERE account_key = ? AND backup = ?').bind(row.account_key, set.backup).run()
  } else if (set) {
    await db.prepare('UPDATE account_owner_sets SET owners_json = ?, updated_at = ? WHERE account_key = ?').bind(JSON.stringify(after), at, row.account_key).run()
  } else if (!sameOwners(after, created)) {
    // An owner the account was created with: the set now differs from the created one, so it is recorded (the removed
    // owner stands as the row's backup only because the column needs one; it is no owner, and settleOwnerSet reads the
    // home to confirm the recorded set).
    await db.prepare("INSERT INTO account_owner_sets (account_key, backup, backup_kind, verified_at, owners_json, updated_at) VALUES (?, ?, 'wallet', ?, ?, ?)").bind(row.account_key, owner, at, JSON.stringify(after), at).run()
  }
  try {
    await db.prepare('DELETE FROM second_passkeys WHERE account_key = ? AND lower(proxy) = ?').bind(row.account_key, owner.toLowerCase()).run()
  } catch (e) {
    console.error('second passkey not cleared', e instanceof Error ? e.message : String(e))
  }
  const done = db.prepare("UPDATE account_owner_removals SET state = 'done', home_tx = COALESCE(?, home_tx), updated_at = ? WHERE account_key = ? AND lower(owner) = ?").bind(txHash ?? null, at, row.account_key, owner.toLowerCase())
  if (!ends.length) {
    await done.run()
    return { epoch: null }
  }
  return { epoch: raised(await db.batch([...ends, done]), ends.length - 1) }
}

/**
 * A named removal settled against the home Safe, read by the Worker: holding the set without the owner, it ran and is
 * recorded ('done'); holding the set it was named on, it has not run (yet): 'named'. A home that moved otherwise settles
 * it too (below). No answer: 'unsettled', and nothing may build on the account's owners until it is.
 */
export async function settleRemoval(env: Env, fetcher: ChainFetch | undefined, row: AccountRow, at: string): Promise<{ state: 'none' | 'done' | 'named' } | { state: 'unsettled'; why: string }> {
  const r = await removalOf(env.DB, row.account_key)
  if (!r) return { state: 'none' }
  if (r.state === 'done') return { state: 'done' }
  if (!fetcher) return { state: 'unsettled', why: 'no chain read' }
  const home = await homeNow(env, fetcher, row, r.after).catch((e) => {
    console.error('home owners not read', e instanceof Error ? e.message : String(e))
    return null
  })
  if (!home) return { state: 'unsettled', why: 'the home Safe could not be read' }
  const chain = home.owners
  const record = async (): Promise<{ state: 'done' } | { state: 'unsettled'; why: string }> => {
    try {
      await recordRemoval(env.DB, row, r.owner, { owners: r.after, block: home.block }, at)
      return { state: 'done' }
    } catch (e) {
      // It ran and is not recorded: still named, so the next reader tries again. The error stays in the log.
      console.error(`owner removal of ${row.account_key} not recorded: ${e instanceof Error ? e.message : String(e)}`)
      return { state: 'unsettled', why: 'the removal could not be recorded' }
    }
  }
  if (sameOwners(chain, r.after)) {
    const s = await record()
    if (s.state === 'done') console.log(`owner removal of ${row.account_key} recorded from the home Safe`)
    return s
  }
  if (sameOwners(chain, r.before)) return { state: 'named' }
  // The home moved some other way. The owner gone: the removal ran (with something else since, which the owner-set
  // settle judges on its own). The owner still there: the Safe's nonce moved past the one the removal was prepared at
  // (any owner change spends it), so that approval can never run: the row is dropped and nothing waits on it.
  if (!chain.some((o) => isAddressEqual(o, r.owner))) {
    const s = await record()
    if (s.state === 'done') console.error(`owner removal of ${row.account_key} recorded, the home Safe holds ${chain.join(',')}`)
    return s
  }
  // otto/mamoru#660: the row may be the account's only record that its signers changed (SIGNERS_MOVED), so what two providers
  // just said is kept before it goes. With no block it is one provider's word (homeNow), and that ends nothing.
  try {
    const held = home.block ? await heldOf(env.DB, row.account_key) : null
    if (held && (await sessionsUnder(env.DB, held, home, false)) === null) return { state: 'unsettled', why: 'the owners of the home could not be kept' }
  } catch (e) {
    console.error(`owners of ${row.account_key} not kept: ${e instanceof Error ? e.message : String(e)}`)
    return { state: 'unsettled', why: 'the owners of the home could not be kept' }
  }
  await env.DB.prepare("DELETE FROM account_owner_removals WHERE account_key = ? AND state = 'named' AND lower(owner) = ?").bind(row.account_key, r.owner.toLowerCase()).run()
  console.error(`owner removal of ${row.account_key} dropped: it can no longer run, the home Safe holds ${chain.join(',')}`)
  return { state: 'none' }
}

/**
 * What the operator's prepare of a removal must be, rebuilt here: `removeOwner(prev, owner, 1)` on this Safe on this
 * chain, `prev` the owner before it in the owners the operator read, and the hash. Null when it is exactly that.
 */
export function preparedRemoveMismatch(row: Pick<AccountRow, 'address' | 'chain_id'>, owner: Address, body: unknown): string | null {
  if (typeof body !== 'object' || body === null) return 'no body'
  const b = body as { op?: unknown; safe?: unknown; chainId?: unknown; safeTxHash?: unknown; backup?: unknown; prev?: unknown; owners?: unknown; expectedOwners?: unknown; tx?: { to?: unknown; value?: unknown; data?: unknown; operation?: unknown; nonce?: unknown } }
  if (b.op !== 'remove') return 'not a removal'
  if (typeof b.safe !== 'string' || !isAddress(b.safe, { strict: false }) || !isAddressEqual(b.safe, row.address)) return 'another Safe'
  if (b.chainId !== row.chain_id) return 'another chain'
  if (typeof b.backup !== 'string' || !isAddress(b.backup, { strict: false }) || !isAddressEqual(b.backup, owner)) return 'another owner'
  const list = (v: unknown) => (Array.isArray(v) && v.every((o) => typeof o === 'string' && isAddress(o, { strict: false })) ? (v as string[]).map((o) => getAddress(o) as Address) : null)
  const owners = list(b.owners)
  const expected = list(b.expectedOwners)
  if (!owners || !expected) return 'owner set'
  const prev = prevOwnerOf(owners, owner)
  if (!prev || typeof b.prev !== 'string' || !isAddress(b.prev, { strict: false }) || !isAddressEqual(b.prev, prev)) return 'prev'
  if (!sameOwners(expected, ownersAfterRemove(owners, owner))) return 'owner set'
  const t = b.tx
  if (!t || typeof t.to !== 'string' || !isAddress(t.to, { strict: false }) || t.value !== '0' || t.operation !== 0 || typeof t.data !== 'string' || typeof t.nonce !== 'string' || !/^[0-9]{1,30}$/.test(t.nonce)) return 'malformed tx'
  const tx = { to: getAddress(t.to), value: 0n, data: t.data as Hex, operation: 0 as const, nonce: BigInt(t.nonce) }
  if (!isRemoveOwnerOnly(tx, row.address as Address, prev, owner)) return 'not the removal alone'
  if (typeof b.safeTxHash !== 'string' || safeTxHashOf(row.address as Address, row.chain_id, tx).toLowerCase() !== b.safeTxHash.toLowerCase()) return 'safeTxHash'
  return null
}
