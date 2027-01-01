// otto/mamoru#642 (spec 018 RC-20): what the browser asks a network itself before the recovery file signs, so that nothing is signed on
// Mamoru's word alone. Of two nodes of different operators: one of them alone, or Mamoru with one of them, says nothing. With viem, so it
// is loaded when somebody recovers an account.
import { createPublicClient, getAddress, http, type PublicClient } from 'viem'
import { base, mainnet, monad } from 'viem/chains'
import type { Address } from '@mamoru/domain'
import type { SafeChainId } from '@mamoru/account/guardian/every-safe'
import { socialRecoveryModuleAbi } from '@mamoru/account/guardian'
import type { RecoveryTarget } from '@mamoru/account/guardian/recovery-every'
import { safeAbi } from '@mamoru/registry'

const NODES: Record<SafeChainId, { chain: typeof base | typeof mainnet | typeof monad; urls: readonly [string, string] }> = {
  8453: { chain: base, urls: ['https://mainnet.base.org', 'https://base-rpc.publicnode.com'] },
  1: { chain: mainnet, urls: ['https://ethereum-rpc.publicnode.com', 'https://cloudflare-eth.com'] },
  143: { chain: monad, urls: ['https://rpc.monad.xyz', 'https://monad-mainnet.drpc.org'] },
}

export type Node = Pick<PublicClient, 'getBlock' | 'multicall' | 'readContract'>
/** Asked again once: a person waits, and the file can be tried again. */
export const nodesOf = (chainId: SafeChainId): Node[] => NODES[chainId].urls.map((u) => createPublicClient({ chain: NODES[chainId].chain, transport: http(u, { timeout: 10_000, retryCount: 1 }) }) as unknown as PublicClient)

/** One Safe that the file is about to sign for, and what for. */
export type SignedFor = Pick<RecoveryTarget, 'chainId' | 'safe' | 'module' | 'recoveryNonce'>

/**
 * Whether each Safe is as it was named: that module is on, the file is one of its guardians there, and its next request has that nonce.
 * A signature for a later nonce would be good after another one is over, and one for a module that is off once it is on. Throws when a
 * node does not answer, or two of them differ.
 */
export async function asNamed(safes: readonly SignedFor[], guardian: Address, of: (chainId: SafeChainId) => readonly Node[] = nodesOf): Promise<boolean> {
  const all = await Promise.all(
    safes.map(async (s) => {
      const [first, ...rest] = await Promise.all(of(s.chainId).map((node) => stands(s, guardian, node)))
      if (!first || !rest.length || rest.some((r) => r !== first)) throw new Error('the nodes of a network do not say the same of a Safe')
      return first === `true true ${BigInt(s.recoveryNonce)}`
    }),
  )
  return all.length > 0 && !all.includes(false)
}

/**
 * Now, as the operator reads it: the nonce of a request that was made a moment ago is in no final block yet. The three in one call, so of one
 * block: with the file as guardian of one block and the nonce of the next, where a recovery used the last one and took the file off, a node would
 * say what never was, and the file would sign for later.
 */
async function stands({ safe, module }: SignedFor, guardian: Address, node: Node): Promise<string> {
  const of = { address: module, abi: socialRecoveryModuleAbi } as const
  const [on, holds, nonce] = await node.multicall({
    allowFailure: false,
    batchSize: 0,
    contracts: [
      { address: safe, abi: safeAbi, functionName: 'isModuleEnabled', args: [module] },
      { ...of, functionName: 'isGuardian', args: [safe, getAddress(guardian)] },
      { ...of, functionName: 'nonce', args: [safe] },
    ],
  })
  return `${on} ${holds} ${nonce}`
}
