import { decodeFunctionResult, encodeFunctionData, getAddress, isAddressEqual, parseAbi, type Hex } from 'viem'
import type { Address } from '@mamoru/domain'
import { SIGNER_FACTORY, SIGNER_SINGLETON, signerFactoryAbi } from '@mamoru/account/passkey-owner'
import { address, baseRegistry, safeAbi } from '@mamoru/registry'
import type { Env } from '../env.ts'
import { fundingRpcUrls, ReadError, rpc } from './chain-funding.ts'
import { MAX_PROVIDERS, providerUrls, type ChainFetch } from './other-chains.ts'

// otto/mamoru#613 (spec 018 RC-07 to RC-09): the owners a Safe has on chain now, as sign-in and the account's list of
// approving passkeys need them: said by two providers, or not read at all. One eth_call per provider: the chain id, the
// owners and the passkey factory come out of one Multicall3 call, so from one block of one chain.

/** Public Ethereum RPCs for the Worker's own owner read when ETH_RPC_URL is unset (two independent providers). */
export const ETH_RPC_DEFAULT = 'https://ethereum-rpc.publicnode.com,https://eth.drpc.org'

/**
 * `safe`: deployed, with these owners. `none`: no code there. `unread`: fewer than two providers answered, or they said
 * different things about this Safe (`differ`). `factory`: SafeWebAuthnSignerFactory is there, without which no passkey but the shared signer's signs.
 */
export type OwnersRead = { kind: 'safe'; owners: Address[]; factory: boolean } | { kind: 'none'; factory: boolean } | { kind: 'unread'; differ?: true }

/** Providers that must say the same. */
export const OWNERS_QUORUM = 2

const multicallAbi = parseAbi([
  'struct Call3 { address target; bool allowFailure; bytes callData; }',
  'struct Result { bool success; bytes returnData; }',
  'function aggregate3(Call3[] calls) payable returns (Result[] returnData)',
  'function getChainId() view returns (uint256)',
])
/** The same address on every chain Mamoru uses. */
const MULTICALL3 = address('Multicall3', baseRegistry)

/** The RPC pool of a chain the account may have a Safe on: Base, Monad, or Ethereum (the secret pool, then the public one). */
export function ownerRpcUrls(env: Env, chainId: number): string[] {
  if (chainId !== 1) return fundingRpcUrls(env, chainId)
  return [...new Set([...providerUrls(env.ETHEREUM_RPC_URLS), ...providerUrls(env.ETH_RPC_URL ?? ETH_RPC_DEFAULT)])]
}

async function readOnce(fetcher: ChainFetch, url: string, chainId: number, safe: Address): Promise<Exclude<OwnersRead, { kind: 'unread' }>> {
  const calls = [
    { target: MULTICALL3, allowFailure: true, callData: encodeFunctionData({ abi: multicallAbi, functionName: 'getChainId' }) },
    { target: safe, allowFailure: true, callData: encodeFunctionData({ abi: safeAbi, functionName: 'getOwners' }) },
    { target: SIGNER_FACTORY, allowFailure: true, callData: encodeFunctionData({ abi: signerFactoryAbi, functionName: 'SINGLETON' }) },
  ]
  const raw = (await rpc(fetcher, url, 'eth_call', [{ to: MULTICALL3, data: encodeFunctionData({ abi: multicallAbi, functionName: 'aggregate3', args: [calls] }) }, 'latest'])) as Hex
  const [chain, owners, singleton] = decodeFunctionResult({ abi: multicallAbi, functionName: 'aggregate3', data: raw })
  if (!chain?.success || !owners || !singleton || BigInt(chain.returnData) !== BigInt(chainId)) throw new ReadError('provider on another chain')
  // An address with no code answers a call with success and no data.
  const factory = singleton.success && singleton.returnData !== '0x' && isAddressEqual(decodeFunctionResult({ abi: signerFactoryAbi, functionName: 'SINGLETON', data: singleton.returnData }), SIGNER_SINGLETON)
  if (!owners.success) throw new ReadError('no owners there')
  if (owners.returnData === '0x') return { kind: 'none', factory }
  const list = decodeFunctionResult({ abi: safeAbi, functionName: 'getOwners', data: owners.returnData }) as readonly string[]
  if (!list.length) throw new ReadError('no owners there')
  return { kind: 'safe', owners: list.map((o) => getAddress(o) as Address), factory }
}

/**
 * `safe`'s owners on `chainId`, said by two providers of `urls`. The first two are asked at once; one that does not answer
 * is replaced by the next. Never one provider's word: with fewer than two configured, nothing is ever read.
 */
export async function readOwnersTwice(fetcher: ChainFetch, urls: readonly string[], chainId: number, safe: Address): Promise<OwnersRead> {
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
  for (let i = OWNERS_QUORUM; i < pool.length && reads.length < OWNERS_QUORUM; i++) {
    const r = await ask(i)
    if (r) reads.push(r)
  }
  if (reads.length < OWNERS_QUORUM) return { kind: 'unread' }
  if (JSON.stringify(reads[0]) !== JSON.stringify(reads[1])) {
    console.error('owners read: providers disagree', `chain ${chainId}`)
    return { kind: 'unread', differ: true }
  }
  return reads[0]!
}
