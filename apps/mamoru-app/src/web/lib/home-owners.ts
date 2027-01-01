// otto/mamoru#613 (spec 018 RC-37): the owners that an account's home has, read by the browser from Base itself: they become those of a
// Safe that a recovery left behind, so nobody's word is taken for them. Its own chunk, with viem, loaded when somebody recovers one.
import { parseAbi } from 'viem'
import type { Address } from '@mamoru/domain'
import { MOST_OWNERS, ownerSetOf, sameOwnerSet, type OwnerSet } from '@mamoru/account/guardian/recovery-alone'
import { nodesOf, twoSay, type Node } from './recovery-nodes.ts'

const safeAbi = parseAbi(['function getOwners() view returns (address[])', 'function getThreshold() view returns (uint256)'])

/** As two of the nodes say. Throws when no two of them say the same, or that is no Safe; with its own code when they say that they are too many. */
export async function homeOwners(account: Address, of: readonly Node[] = nodesOf(8453)): Promise<OwnerSet> {
  const set = await twoSay(of, (node) => ownersAt(account, node), (a, b) => (a === 'many' || b === 'many' ? a === b : sameOwnerSet(a, b)))
  if (set === 'many') throw Object.assign(new Error('more owners than one Safe alone is given'), { code: 'RECOVERY_TOO_MANY_OWNERS' })
  return set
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
