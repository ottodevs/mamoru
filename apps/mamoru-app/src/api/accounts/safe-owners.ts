import { decodeFunctionResult, encodeFunctionData, getAddress, isAddressEqual, parseAbi, type Hex } from 'viem'
import type { Address } from '@mamoru/domain'
import { SIGNER_FACTORY, SIGNER_SINGLETON, signerFactoryAbi } from '@mamoru/account/passkey-owner'
import { address, baseRegistry, safeAbi } from '@mamoru/registry'
import type { Env } from '../env.ts'
import { fundingRpcUrls, ReadError, rpc } from './chain-funding.ts'
import { MAX_PROVIDERS, providerUrls, type ChainFetch } from './other-chains.ts'

// otto/mamoru#613 (spec 018 RC-07 to RC-09): the owners a Safe has on chain now, as sign-in and the account's list of
// approving passkeys need them: said by two providers, or not read at all. One eth_call per provider: the chain id, the block,
// the owners and the passkey factory come out of one Multicall3 call, so from one block of one chain.
//
// "Now" is each provider's own. One that is behind still answers, so a caller that knows of a later block (the one it last
// kept these owners at) names it: an answer from before it is not one, or two that are behind would let a removed signer back
// in, or end the sessions of an account whose signer was just added.

/** Public Ethereum RPCs for the Worker's own owner read when ETH_RPC_URL is unset (two independent providers). */
export const ETH_RPC_DEFAULT = 'https://ethereum-rpc.publicnode.com,https://eth.drpc.org'

/**
 * One provider's answer, at `block`. `safe`: deployed, with these owners. `none`: no code there. `factory`:
 * SafeWebAuthnSignerFactory is there, without which no passkey but the shared signer's signs.
 */
export type OwnersAnswer = ({ kind: 'safe'; owners: Address[] } | { kind: 'none' }) & { factory: boolean; block: number }
/**
 * What two providers said, at the lower of their blocks. `unread`: fewer than two answered, or no two said the same about this
 * Safe, one that is behind the caller's block left out (`differ`: what each said, that one too).
 */
export type OwnersRead = OwnersAnswer | { kind: 'unread'; differ?: OwnersAnswer[] }

/** Providers that must say the same. */
export const OWNERS_QUORUM = 2

const multicallAbi = parseAbi([
  'struct Call3 { address target; bool allowFailure; bytes callData; }',
  'struct Result { bool success; bytes returnData; }',
  'function aggregate3(Call3[] calls) payable returns (Result[] returnData)',
  'function getChainId() view returns (uint256)',
  'function getBlockNumber() view returns (uint256)',
])
/** The same address on every chain Mamoru uses. */
const MULTICALL3 = address('Multicall3', baseRegistry)

/**
 * The RPC pool of a chain the account may have a Safe on: Base, Monad, or Ethereum (the secret pool, then the public one).
 * One provider written twice is one provider: it would otherwise agree with itself.
 */
export function ownerRpcUrls(env: Env, chainId: number): string[] {
  const urls = chainId === 1 ? [...providerUrls(env.ETHEREUM_RPC_URLS), ...providerUrls(env.ETH_RPC_URL ?? ETH_RPC_DEFAULT)] : fundingRpcUrls(env, chainId)
  return [...new Map(urls.map((u) => [new URL(u).href, u])).values()]
}

async function readOnce(fetcher: ChainFetch, url: string, chainId: number, safe: Address): Promise<OwnersAnswer> {
  const calls = [
    { target: MULTICALL3, allowFailure: true, callData: encodeFunctionData({ abi: multicallAbi, functionName: 'getChainId' }) },
    { target: MULTICALL3, allowFailure: true, callData: encodeFunctionData({ abi: multicallAbi, functionName: 'getBlockNumber' }) },
    { target: safe, allowFailure: true, callData: encodeFunctionData({ abi: safeAbi, functionName: 'getOwners' }) },
    { target: SIGNER_FACTORY, allowFailure: true, callData: encodeFunctionData({ abi: signerFactoryAbi, functionName: 'SINGLETON' }) },
  ]
  const raw = (await rpc(fetcher, url, 'eth_call', [{ to: MULTICALL3, data: encodeFunctionData({ abi: multicallAbi, functionName: 'aggregate3', args: [calls] }) }, 'latest'])) as Hex
  const [chain, height, owners, singleton] = decodeFunctionResult({ abi: multicallAbi, functionName: 'aggregate3', data: raw })
  if (!chain?.success || !height?.success || !owners || !singleton || BigInt(chain.returnData) !== BigInt(chainId)) throw new ReadError('provider on another chain')
  const block = Number(BigInt(height.returnData))
  // An address with no code answers a call with success and no data.
  const factory = singleton.success && singleton.returnData !== '0x' && isAddressEqual(decodeFunctionResult({ abi: signerFactoryAbi, functionName: 'SINGLETON', data: singleton.returnData }), SIGNER_SINGLETON)
  if (!owners.success) throw new ReadError('no owners there')
  if (owners.returnData === '0x') return { kind: 'none', factory, block }
  const list = decodeFunctionResult({ abi: safeAbi, functionName: 'getOwners', data: owners.returnData }) as readonly string[]
  if (!list.length) throw new ReadError('no owners there')
  return { kind: 'safe', owners: list.map((o) => getAddress(o) as Address), factory, block }
}

/**
 * `safe`'s owners on `chainId`, said by two providers of `urls`. The first two are asked at once; the next is asked when one
 * does not answer or they do not say the same, and the first two equal answers win. Never one provider's word: with fewer
 * than two configured, nothing is ever read. `since`: the block the caller already knows these owners at; an answer from
 * before it agrees with nobody.
 */
export async function readOwnersTwice(fetcher: ChainFetch, urls: readonly string[], chainId: number, safe: Address, since = 0): Promise<OwnersRead> {
  const pool = urls.slice(0, MAX_PROVIDERS)
  const ask = async (i: number) => {
    try {
      return await readOnce(fetcher, pool[i]!, chainId, safe)
    } catch (e) {
      // The reason only: a foreign error may quote the provider's URL, which may carry its key.
      console.error('owners read failed', `chain ${chainId} provider ${i + 1} of ${pool.length}:`, e instanceof ReadError ? e.message : 'bad answer')
      return null
    }
  }
  if (pool.length < OWNERS_QUORUM) {
    console.error('owners read: two providers are needed', `chain ${chainId}: ${pool.length} configured`)
    return { kind: 'unread' }
  }
  const reads = (await Promise.all([ask(0), ask(1)])).filter((r) => r !== null)
  const same = (a: OwnersAnswer, b: OwnersAnswer) => JSON.stringify({ ...a, block: 0 }) === JSON.stringify({ ...b, block: 0 })
  const agreed = (): OwnersAnswer | null => {
    const fresh = reads.filter((r) => r.block >= since)
    for (const [i, a] of fresh.entries()) {
      const b = fresh.slice(i + 1).find((q) => same(a, q))
      if (b) return { ...a, block: Math.min(a.block, b.block) }
    }
    return null
  }
  for (let i = OWNERS_QUORUM; i < pool.length && !agreed(); i++) {
    const r = await ask(i)
    if (r) reads.push(r)
  }
  const read = agreed()
  if (read) return read
  if (reads.length < OWNERS_QUORUM) return { kind: 'unread' }
  const behind = reads.filter((r) => r.block < since).length
  console.error('owners read: no two providers agree', `chain ${chainId}${behind ? `, ${behind} behind block ${since}` : ''}`)
  return { kind: 'unread', differ: reads }
}
