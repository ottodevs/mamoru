import { decodeFunctionResult, encodeFunctionData, getAddress, isAddressEqual, type Hex } from 'viem'
import type { Address } from '@mamoru/domain'
import { ownersAfterAdd, sameOwners } from '@mamoru/account/backup-owner'
import { safeAbi } from '@mamoru/registry'
import type { Env } from '../env.ts'
import { fundingRpcUrls, rpc } from './chain-funding.ts'
import { MAX_PROVIDERS, type ChainFetch } from './other-chains.ts'
import { ownersOf, type AccountRow } from './store.ts'
import { removalOf, settleRemoval } from './owner-removal.ts'

// otto/mamoru#498: the account's owner set (account_owner_sets.owners_json), recorded only as the set its proven backup's
// add gives, and only once the Worker's own read of the home Safe shows it. Written by the backup submit and, when that
// could not (a confirmation that came later, a lagging read), by the next reader that needs it (a sibling's build check).

/** What a provider has to answer in before the next one is asked too. Its own answer still counts when it comes. */
export const OWNERS_NEXT_MS = 700

/**
 * getOwners() of `safe` from the first provider of `urls` that answers; null when none does. The next one is asked when the
 * one before failed, or was slow (otto/mamoru#675: one that hung held up every signer change by seconds). Their order still
 * decides: a later one may be a block behind, so its answer waits for those before it, unless it is `expects`, the set that
 * the caller knows to be the newest one.
 */
export async function readSafeOwners(fetcher: ChainFetch, urls: readonly string[], safe: Address, expects?: readonly Address[]): Promise<Address[] | null> {
  const data = encodeFunctionData({ abi: safeAbi, functionName: 'getOwners' })
  const pool = urls.slice(0, MAX_PROVIDERS)
  const one = async (i: number): Promise<Address[] | null> => {
    try {
      const raw = await rpc(fetcher, pool[i]!, 'eth_call', [{ to: safe, data }, 'latest'])
      const owners = decodeFunctionResult({ abi: safeAbi, functionName: 'getOwners', data: raw as Hex }) as readonly string[]
      return owners.length ? owners.map((o) => getAddress(o)) : null
    } catch {
      // The URL carries a key and a foreign error may quote it: the provider is named by its place in the list.
      console.error('backup-owner owners read failed', `provider ${i + 1} of ${urls.length}`)
      return null
    }
  }
  return new Promise((resolve) => {
    /** What each one said, in their order: null failed, undefined not yet. */
    const said: (Address[] | null | undefined)[] = pool.map(() => undefined)
    let asked = 0
    let settled = false
    let slow: ReturnType<typeof setTimeout> | undefined
    const done = (owners: Address[] | null) => {
      settled = true
      clearTimeout(slow)
      resolve(owners)
    }
    const next = () => {
      clearTimeout(slow)
      if (settled || asked === pool.length) return
      const i = asked++
      if (asked < pool.length) slow = setTimeout(next, OWNERS_NEXT_MS)
      void one(i).then((owners) => {
        if (settled) return
        said[i] = owners
        if (owners && expects && sameOwners(owners, expects)) return done(owners)
        const first = said.find((s) => s !== null)
        if (first) return done(first)
        if (said.every((s) => s === null)) return done(null)
        if (!owners) next()
      })
    }
    if (pool.length) next()
    else resolve(null)
  })
}

/**
 * The set the add of `backup` gives on a Safe holding `base` (the last recorded set, else the one it was created with):
 * the backup first, as Safe inserts it. A base that already holds it is the set itself.
 */
export function signedOwnerSet(base: readonly Address[], backup: Address): Address[] {
  return base.some((o) => isAddressEqual(o, backup)) ? base.map((o) => getAddress(o)) : ownersAfterAdd(base, backup)
}

export type OwnerSetRow = { backup: string; owners_json: string | null }

/** The recorded set of `row`, and the one its proven backup's add gives. Null: no backup was ever proven. */
export async function ownerSetRow(db: Env['DB'], row: AccountRow): Promise<{ backup: Address; recorded: Address[] | null; signed: Address[] } | null> {
  const set = await db.prepare('SELECT backup, owners_json FROM account_owner_sets WHERE account_key = ?').bind(row.account_key).first<OwnerSetRow>()
  if (!set) return null
  const recorded = set.owners_json ? (JSON.parse(set.owners_json) as string[]).map((o) => getAddress(o)) : null
  const backup = getAddress(set.backup)
  return { backup, recorded, signed: signedOwnerSet(recorded ?? ownersOf(row), backup) }
}

/**
 * otto/mamoru#675: the newest owner set that the home may hold, as D1 knows it, for a reader that must not take an older one
 * for it (readSafeOwners `expects`): the one after the change under way, else the last confirmed one. Undefined when D1
 * cannot tell: the row still names a backup that a removal took off, and the set with it may be the one from before.
 */
export async function newestOwners(db: Env['DB'], row: AccountRow): Promise<Address[] | undefined> {
  const [removal, set] = await Promise.all([removalOf(db, row.account_key), ownerSetRow(db, row)])
  if (removal?.state === 'named') return removal.after
  if (!set) return ownersOf(row)
  const gone = removal?.state === 'done' && isAddressEqual(removal.owner, set.backup) && !set.recorded?.some((o) => isAddressEqual(o, set.backup))
  return gone ? undefined : set.signed
}

/**
 * The owner sets that a Safe which follows the home can have been made with, as this side knows them: the last confirmed one and the one of
 * the creation. Its address is that of the owners it was made with, whoever owns it since.
 */
export async function ownerSetsOf(db: Env['DB'], row: AccountRow): Promise<Address[][]> {
  const recorded = (await ownerSetRow(db, row))?.recorded
  return [...(recorded ? [recorded] : []), ownersOf(row)]
}

/** Whether the recorded owner set can be built on now. `unsettled`: a proven backup's add may have run and the home could not say. */
export type SettledOwnerSet = { state: 'settled'; owners: Address[] | null; backup: Address | null } | { state: 'unsettled'; why: string }

/**
 * The account's owner set for anything that builds on it (a sibling's build check, the next backup's prepare). When the
 * proven backup's add is not recorded, the home Safe decides, read by the Worker itself: holding exactly the set that add
 * gives, it is recorded (conditional on the same backup) and returned; holding the recorded set (else the one it was
 * created with), the add never ran and the recorded set stands. Anything else, or no answer, is `unsettled`: the caller
 * refuses, so nothing is built on a set the home may no longer hold.
 */
export async function settleOwnerSet(env: Env, fetcher: ChainFetch | undefined, row: AccountRow, at: string): Promise<SettledOwnerSet> {
  // otto/mamoru#594: a removal named and not settled is settled first (it may have run): nothing builds on a set the home
  // may no longer hold.
  const removal = await settleRemoval(env, fetcher, row, at)
  if (removal.state === 'unsettled') return { state: 'unsettled', why: `owner removal: ${removal.why}` }
  const set = await ownerSetRow(env.DB, row)
  if (!set) return { state: 'settled', owners: null, backup: null }
  if (set.recorded && sameOwners(set.recorded, set.signed)) return { state: 'settled', owners: set.recorded, backup: set.backup }
  if (!fetcher) return { state: 'unsettled', why: 'no chain read' }
  const chain = await readSafeOwners(fetcher, fundingRpcUrls(env, row.chain_id), row.address as Address, await newestOwners(env.DB, row))
  if (!chain) return { state: 'unsettled', why: 'the home Safe could not be read' }
  if (sameOwners(chain, set.signed)) {
    await env.DB.prepare('UPDATE account_owner_sets SET owners_json = ?, updated_at = ? WHERE account_key = ? AND backup = ?').bind(JSON.stringify(set.signed), at, row.account_key, set.backup).run()
    console.log(`backup-owner owner set of ${row.account_key} recorded from the home Safe`)
    return { state: 'settled', owners: set.signed, backup: set.backup }
  }
  if (sameOwners(chain, set.recorded ?? ownersOf(row))) return { state: 'settled', owners: set.recorded, backup: set.backup }
  return { state: 'unsettled', why: `the home Safe holds ${chain.join(',')}` }
}

/** settleOwnerSet for a build check: the owners, or a throw that refuses the build. */
export async function reconciledOwnerSet(env: Env, fetcher: ChainFetch | undefined, row: AccountRow, at: string): Promise<Address[] | null> {
  const s = await settleOwnerSet(env, fetcher, row, at)
  if (s.state === 'unsettled') throw new Error(`owner set unsettled: ${s.why}`)
  return s.owners
}
