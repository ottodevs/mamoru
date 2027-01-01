import { decodeFunctionResult, encodeFunctionData, parseAbi, type Hex } from 'viem'
import type { Address } from '@mamoru/domain'
import { smartSessionV4Abi } from '@mamoru/account/one-auth'
import { quoteExactInputSingleAbi, type StopQuote } from '@mamoru/account/stop'
import { address, mamoruActionPolicyV2Abi, type Registry } from '@mamoru/registry'
import { rpc } from './chain-funding.ts'
import { MAX_PROVIDERS, providerOf, type ChainFetch } from './other-chains.ts'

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

/** MamoruActionPolicyV3.isPaused(safe): a guardian stopped Mamoru on the Safe, and a new approval ends that. */
async function pausedOf(fetcher: ChainFetch, url: string, registry: Registry, safe: Address): Promise<boolean> {
  const data = encodeFunctionData({ abi: mamoruActionPolicyV2Abi, functionName: 'isPaused', args: [safe] })
  const raw = await rpc(fetcher, url, 'eth_call', [{ to: address('MamoruActionPolicyV3', registry), data }, 'latest'])
  return decodeFunctionResult({ abi: mamoruActionPolicyV2Abi, functionName: 'isPaused', data: raw as Hex })
}

/**
 * The sessions enabled on `safe` and QuoterV2's answer for each of `swaps`, all from the first provider of `urls` that
 * answers every read (two providers' values are never combined) and has the Safe at `nonce`, the one the Stop spends; null when there is
 * none, or `another`. otto/mamoru#670: a Stop of a later nonce could be sent weeks after, with the minimums of today. One provider is
 * enough for it: a second one that is down must not keep anybody from stopping Mamoru.
 */
export async function readStopChain(fetcher: ChainFetch, urls: readonly string[], registry: Registry, safe: Address, swaps: readonly StopQuote[], nonce: string): Promise<{ enabled: Hex[]; quotes: bigint[] } | Another | null> {
  const said: SaidNonce[] = []
  const read = await fromOne(urls, registry, async (url) => {
    await atNonce(fetcher, url, safe, nonce, said)
    return { enabled: await enabledOf(fetcher, url, registry, safe), quotes: swaps.length ? await quotesOf(fetcher, url, registry, swaps) : [] }
  })
  return read ?? another(said, nonce)
}

/** The nonce that a provider has the Safe at, and whose provider it is. */
export type SaidNonce = { of: string; now: bigint }
/** otto/mamoru#670: what was prepared spends another nonce than this one, which the Safe is at. */
export type Another = { another: bigint }

/** Notes in `said` the nonce that this provider has the Safe at, and throws when it is not `nonce`. */
export async function atNonce(fetcher: ChainFetch, url: string, safe: Address, nonce: string, said: SaidNonce[]): Promise<void> {
  const now = await nonceOf(fetcher, url, safe)
  said.push({ of: providerOf(url), now })
  if (now.toString() === nonce) return
  console.error(`prepared at nonce ${nonce.slice(0, 40)}, one provider has the Safe at ${now}`)
  throw new Error('another nonce')
}

/**
 * The other nonce that two providers say alike, when none has the Safe at `nonce`; null is "not read". One alone can be behind for a moment,
 * right after a transaction of that Safe, and the operator that prepared is not to blame for it.
 */
export function another(said: readonly SaidNonce[], nonce: string): Another | null {
  if (said.some((s) => s.now.toString() === nonce)) return null
  const two = said.find((s) => said.some((q) => q.of !== s.of && q.now === s.now))
  return two ? { another: two.now } : null
}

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
