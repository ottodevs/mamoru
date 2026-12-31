import { getAddress, isAddress } from 'viem'
import type { Address, RemoteSpec } from '@mamoru/domain'
import type { Db } from '../env.ts'
import { defaultRemoteRegistry, verifyRemote, type RemoteRegistry } from '../remote.ts'
import { accountContext } from './operator.ts'
import { removalOf } from './owner-removal.ts'
import { ownerSetsOf } from './owner-set.ts'
import { provenSigners } from './passkeys.ts'
import type { AccountRow } from './store.ts'

/** What an operator says of a Safe that follows a home: what it was made of, and the owners it was made with. */
export type SaidFollower = { chainId: number; address: Address; spec: unknown; owners?: unknown }

/** More than any Safe of ours has. */
const MOST_OWNERS = 20

/** The owners an operator names, or null when they are no owner set. */
function named(owners: unknown): Address[] | null {
  if (!Array.isArray(owners) || !owners.length || owners.length > MOST_OWNERS || !owners.every((o) => typeof o === 'string' && isAddress(o, { strict: false }))) return null
  const list = owners.map((o: string) => getAddress(o) as Address)
  return new Set(list).size === list.length ? list : null
}

/** The signers the account has or had by this side's own records, lowercase: of its creation and of the last confirmed set, each that proved it is the account's, and those of its last removal. */
async function signersEver(db: Db, home: AccountRow, sets: readonly (readonly Address[])[]): Promise<Set<string>> {
  const removal = await removalOf(db, home.account_key)
  return new Set([...sets.flat(), ...(removal ? [removal.owner, ...removal.before] : []), ...(await provenSigners(db, home.account_key)).keys()].map((o) => o.toLowerCase()))
}

/**
 * otto/mamoru#613: whether a Safe is the one that follows this home. Its address is that of the owners it was made with, in their order, of the
 * home and of what the operator says of it, whoever owns it since. They are the last confirmed ones, those of the creation, or the ones that the
 * operator names, for a Safe made between two changes is of neither: these only when each is a signer that this account has or had by this
 * side's own records. All it says is which Safe it is: who can sign for it is what that Safe says.
 */
export async function isFollower(db: Db, home: AccountRow, said: SaidFollower, registryOf: RemoteRegistry = defaultRemoteRegistry): Promise<boolean> {
  const gives = (owners: readonly Address[]) => {
    try {
      verifyRemote({ ...accountContext(home), owners: [...owners] }, { chainId: said.chainId, address: said.address, spec: said.spec as RemoteSpec }, registryOf)
      return true
    } catch {
      return false
    }
  }
  const sets = await ownerSetsOf(db, home)
  if (sets.some(gives)) return true
  const made = named(said.owners)
  if (!made || !gives(made)) return false
  const ever = await signersEver(db, home, sets)
  return made.every((o) => ever.has(o.toLowerCase()))
}
