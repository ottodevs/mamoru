import { decodeFunctionResult, encodeFunctionData, parseAbi, type Hex } from 'viem'
import type { Address } from '@mamoru/domain'
import { smartSessionV4Abi } from '@mamoru/account/one-auth'
import { quoteExactInputSingleAbi, type StopQuote } from '@mamoru/account/stop'
import { address, isDeployed, mamoruActionPolicyV2Abi, type Registry } from '@mamoru/registry'
import { rpc } from './chain-funding.ts'
import { MAX_PROVIDERS, type ChainFetch } from './other-chains.ts'

// otto/mamoru#430 review, #434: what the Worker reads itself before a Stop may be signed, so it is not only the
// operator's word: every session SmartSession lists as enabled on the Safe, and QuoterV2's answer for each swap back to USDC.

const safeNonceAbi = parseAbi(['function nonce() view returns (uint256)'])

async function quotesOf(fetcher: ChainFetch, url: string, registry: Registry, swaps: readonly StopQuote[]): Promise<bigint[]> {
  const quoter = address('QuoterV2', registry)
  const out: bigint[] = []
  for (const sw of swaps) {
    const data = encodeFunctionData({ abi: quoteExactInputSingleAbi, functionName: 'quoteExactInputSingle', args: [{ tokenIn: sw.tokenIn, tokenOut: sw.tokenOut, amountIn: sw.amountIn, fee: sw.fee, sqrtPriceLimitX96: 0n }] })
    const raw = await rpc(fetcher, url, 'eth_call', [{ to: quoter, data }, 'latest'])
    out.push(decodeFunctionResult({ abi: quoteExactInputSingleAbi, functionName: 'quoteExactInputSingle', data: raw as Hex })[0])
  }
  return out
}

/** SmartSession.getPermissionIDs(safe): every session enabled on the Safe now. */
async function enabledOf(fetcher: ChainFetch, url: string, registry: Registry, safe: Address): Promise<Hex[]> {
  const data = encodeFunctionData({ abi: smartSessionV4Abi, functionName: 'getPermissionIDs', args: [safe] })
  const raw = await rpc(fetcher, url, 'eth_call', [{ to: address('SmartSession', registry), data }, 'latest'])
  return [...decodeFunctionResult({ abi: smartSessionV4Abi, functionName: 'getPermissionIDs', data: raw as Hex })] as Hex[]
}

type Policy = 'MamoruActionPolicyV3' | 'MamoruActionPolicyV5'

/**
 * isPaused(safe) on the policy the account runs on: a guardian stopped Mamoru on the Safe, and a new approval ends that.
 * Which contract that is comes from the chain, not from the operator (otto/mamoru#410): MamoruActionPolicyV5 once the Safe has
 * enabled it (an account goes back to V3 only by the `70 / 30` this is read for), else V3.
 */
async function pausedOf(fetcher: ChainFetch, url: string, registry: Registry, safe: Address): Promise<boolean> {
  const ask = (policy: Policy, data: Hex) => rpc(fetcher, url, 'eth_call', [{ to: address(policy, registry), data }, 'latest']) as Promise<Hex>
  let runs: Policy = 'MamoruActionPolicyV3'
  if (isDeployed('MamoruActionPolicyV5', registry)) {
    const used = await ask('MamoruActionPolicyV5', encodeFunctionData({ abi: mamoruActionPolicyV2Abi, functionName: 'generationOf', args: [safe] }))
    if (decodeFunctionResult({ abi: mamoruActionPolicyV2Abi, functionName: 'generationOf', data: used }) > 0n) runs = 'MamoruActionPolicyV5'
  }
  return decodeFunctionResult({ abi: mamoruActionPolicyV2Abi, functionName: 'isPaused', data: await ask(runs, encodeFunctionData({ abi: mamoruActionPolicyV2Abi, functionName: 'isPaused', args: [safe] })) })
}

/**
 * The sessions enabled on `safe` and QuoterV2's answer for each of `swaps`, all from the first provider of `urls` that
 * answers every read (two providers' values are never combined); null when no provider answers.
 */
export const readStopChain = (fetcher: ChainFetch, urls: readonly string[], registry: Registry, safe: Address, swaps: readonly StopQuote[]): Promise<{ enabled: Hex[]; quotes: bigint[] } | null> =>
  fromOne(urls, registry, async (url) => ({ enabled: await enabledOf(fetcher, url, registry, safe), quotes: swaps.length ? await quotesOf(fetcher, url, registry, swaps) : [] }))

/** Safe.nonce(): a transaction signed for any other cannot execute now. */
async function nonceOf(fetcher: ChainFetch, url: string, safe: Address): Promise<bigint> {
  const raw = await rpc(fetcher, url, 'eth_call', [{ to: safe, data: encodeFunctionData({ abi: safeNonceAbi, functionName: 'nonce' }) }, 'latest'])
  return decodeFunctionResult({ abi: safeNonceAbi, functionName: 'nonce', data: raw as Hex })
}

export type MoveChain = { enabled: Hex[]; paused: boolean; nonce: string }
/** The same before an account on MamoruActionPolicyV3 changes its approval (otto/mamoru#618): its sessions, whether it is paused and its nonce. */
export const readMoveChain = (fetcher: ChainFetch, urls: readonly string[], registry: Registry, safe: Address): Promise<MoveChain | null> =>
  fromOne(urls, registry, async (url) => ({
    enabled: await enabledOf(fetcher, url, registry, safe),
    paused: await pausedOf(fetcher, url, registry, safe),
    nonce: (await nonceOf(fetcher, url, safe)).toString(),
  }))

async function fromOne<T>(urls: readonly string[], registry: Registry, read: (url: string) => Promise<T>): Promise<T | null> {
  for (const [i, url] of urls.slice(0, MAX_PROVIDERS).entries()) {
    try {
      return await read(url)
    } catch {
      // The URL carries a key and a foreign error may quote it: the provider is named by its place in the list.
      console.error('stop check read failed', registry.chainId, `provider ${i + 1} of ${urls.length}`)
    }
  }
  return null
}
