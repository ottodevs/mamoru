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
 * The policies the sessions enabled on the Safe now are bound to, as SmartSession has them: not the operator's word, nor what
 * the Safe ever ran on (a policy's generation stays above zero after the account has left it). Mamoru binds every action of a
 * session to one policy, so its first action tells. No session on either: V3. Until V5 is deployed there is only V3 to ask.
 */
async function policiesOf(fetcher: ChainFetch, url: string, registry: Registry, safe: Address, enabled: readonly Hex[]): Promise<Policy[]> {
  if (!isDeployed('MamoruActionPolicyV5', registry)) return ['MamoruActionPolicyV3']
  const ask = async (data: Hex) => (await rpc(fetcher, url, 'eth_call', [{ to: address('SmartSession', registry), data }, 'latest'])) as Hex
  const bound = await Promise.all(
    enabled.map(async (id) => {
      const actions = decodeFunctionResult({ abi: smartSessionV4Abi, functionName: 'getEnabledActions', data: await ask(encodeFunctionData({ abi: smartSessionV4Abi, functionName: 'getEnabledActions', args: [safe, id] })) })
      if (!actions[0]) return []
      return decodeFunctionResult({ abi: smartSessionV4Abi, functionName: 'getActionPolicies', data: await ask(encodeFunctionData({ abi: smartSessionV4Abi, functionName: 'getActionPolicies', args: [safe, id, actions[0]] })) })
    }),
  )
  const on = new Set(bound.flat().map((a) => a.toLowerCase()))
  const runs = (['MamoruActionPolicyV3', 'MamoruActionPolicyV5'] as const).filter((p) => on.has(address(p, registry).toLowerCase()))
  return runs.length ? runs : ['MamoruActionPolicyV3']
}

/**
 * isPaused(safe) on the policy the account runs on (`policiesOf`): a guardian stopped Mamoru on the Safe, and a new approval
 * ends that. With sessions on both V3 and V5 (no approval leaves that) a pause on either counts.
 */
async function pausedOf(fetcher: ChainFetch, url: string, registry: Registry, safe: Address, enabled: readonly Hex[]): Promise<boolean> {
  const data = encodeFunctionData({ abi: mamoruActionPolicyV2Abi, functionName: 'isPaused', args: [safe] })
  const paused = await Promise.all(
    (await policiesOf(fetcher, url, registry, safe, enabled)).map(async (p) =>
      decodeFunctionResult({ abi: mamoruActionPolicyV2Abi, functionName: 'isPaused', data: (await rpc(fetcher, url, 'eth_call', [{ to: address(p, registry), data }, 'latest'])) as Hex }),
    ),
  )
  return paused.some(Boolean)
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
  fromOne(urls, registry, async (url) => {
    const enabled = await enabledOf(fetcher, url, registry, safe)
    return { enabled, paused: await pausedOf(fetcher, url, registry, safe, enabled), nonce: (await nonceOf(fetcher, url, safe)).toString() }
  })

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
