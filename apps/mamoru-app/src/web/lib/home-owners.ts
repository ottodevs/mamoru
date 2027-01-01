// otto/mamoru#613 (spec 018 RC-37): the owners that an account's home has, read by the browser from Base itself: they become those of a
// Safe that a recovery left behind, so nobody's word is taken for them. Its own chunk, with viem, loaded when somebody recovers one.
import { createPublicClient, http, parseAbi, type PublicClient } from 'viem'
import { base } from 'viem/chains'
import type { Address } from '@mamoru/domain'
import { MOST_OWNERS, ownerSetOf, sameOwnerSet, type OwnerSet } from '@mamoru/account/guardian/recovery-alone'

/** Of two operators: one of them alone, or Mamoru with one of them, names no owner. */
const RPCS = ['https://mainnet.base.org', 'https://base-rpc.publicnode.com']
const safeAbi = parseAbi(['function getOwners() view returns (address[])', 'function getThreshold() view returns (uint256)'])

type Node = Pick<PublicClient, 'getBlock' | 'readContract'>
/** Asked again once: a person waits, and the file can be tried again. */
const nodes = (): Node[] => RPCS.map((u) => createPublicClient({ chain: base, transport: http(u, { timeout: 10_000, retryCount: 1 }) }) as unknown as PublicClient)

/** As every one of the nodes says. Throws when one of them does not answer or says others, or that is no Safe; with its own code when all of them say that they are too many. */
export async function homeOwners(account: Address, of: readonly Node[] = nodes()): Promise<OwnerSet> {
  const [first, ...rest] = await Promise.all(of.map((node) => ownersAt(account, node)))
  if (rest.length && [first, ...rest].every((set) => set === 'many')) throw Object.assign(new Error('more owners than one Safe alone is given'), { code: 'RECOVERY_TOO_MANY_OWNERS' })
  if (!first || first === 'many' || !rest.length || !rest.every((set) => set !== 'many' && sameOwnerSet(set, first))) throw new Error('the nodes of Base do not say the same owners')
  return first
}

/** In the block that this node has as final. */
async function ownersAt(account: Address, client: Node): Promise<OwnerSet | 'many'> {
  const { number: blockNumber } = await client.getBlock({ blockTag: 'finalized' })
  if (blockNumber === null) throw new Error('no final block')
  const at = { address: account, abi: safeAbi, blockNumber } as const
  const [owners, threshold] = await Promise.all([client.readContract({ ...at, functionName: 'getOwners' }), client.readContract({ ...at, functionName: 'getThreshold' })])
  if (owners.length > MOST_OWNERS) return 'many'
  const set = ownerSetOf({ owners, threshold: Number(threshold) })
  if (!set) throw new Error('not the owners of a Safe')
  return set
}
