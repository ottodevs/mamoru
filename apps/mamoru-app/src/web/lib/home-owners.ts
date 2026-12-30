// otto/mamoru#613 (spec 018 RC-37): the owners that an account's home has, read by the browser from Base itself: they become those of a
// Safe that a recovery left behind, so nobody's word is taken for them. Its own chunk, with viem, loaded when somebody recovers one.
import { createPublicClient, fallback, http, parseAbi, type PublicClient } from 'viem'
import { base } from 'viem/chains'
import type { Address } from '@mamoru/domain'
import { ownerSetOf, type OwnerSet } from '@mamoru/account/guardian/recovery-alone'

const RPCS = ['https://mainnet.base.org', 'https://base-rpc.publicnode.com']
const safeAbi = parseAbi(['function getOwners() view returns (address[])', 'function getThreshold() view returns (uint256)'])

const baseClient = () => createPublicClient({ chain: base, transport: fallback(RPCS.map((u) => http(u, { timeout: 10_000 }))) }) as unknown as PublicClient

/** In a block that is final. Throws when Base does not answer, or that is no Safe. */
export async function homeOwners(account: Address, client: Pick<PublicClient, 'getBlock' | 'readContract'> = baseClient()): Promise<OwnerSet> {
  const { number: blockNumber } = await client.getBlock({ blockTag: 'finalized' })
  if (blockNumber === null) throw new Error('no final block')
  const at = { address: account, abi: safeAbi, blockNumber } as const
  const [owners, threshold] = await Promise.all([client.readContract({ ...at, functionName: 'getOwners' }), client.readContract({ ...at, functionName: 'getThreshold' })])
  const set = ownerSetOf({ owners, threshold: Number(threshold) })
  if (!set) throw new Error('not the owners of a Safe')
  return set
}
