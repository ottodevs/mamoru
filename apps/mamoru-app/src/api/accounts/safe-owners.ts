import { decodeFunctionResult, encodeFunctionData, getAddress, isAddressEqual, parseAbi, type Hex } from 'viem'
import type { Address } from '@mamoru/domain'
import { guardiansOn, recoveryModules, socialRecoveryModuleAbi, type ModuleHolds } from '@mamoru/account/guardian'
import { SIGNER_FACTORY, SIGNER_SINGLETON, signerFactoryAbi } from '@mamoru/account/passkey-owner'
import { address, baseRegistry, registryFor, safeAbi } from '@mamoru/registry'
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
 * Safe, one that is behind the caller's block left out (`differ`: what each address said, that one too, when it was not all the same).
 */
export type OwnersRead = OwnersAnswer | Unread<OwnersAnswer>

/** Providers that must say the same. */
export const OWNERS_QUORUM = 2

/** otto/mamoru#670: whose an address is, by its domain. Two addresses of one provider are one opinion: what one node of it says wrong, the other can. */
const providerOf = (url: string): string => new URL(url).hostname.split('.').slice(-2).join('.')
export const providersIn = (urls: readonly string[]): number => new Set(urls.map(providerOf)).size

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
 * The RPC pool of a chain the account may have a Safe on: Base, Monad, or Ethereum (the secret pool, then the public one), each address
 * once. In the order written, but for a second address of a provider, which goes after the first of every other: of those that are asked
 * (MAX_PROVIDERS), as many are of different providers as there are.
 */
export function ownerRpcUrls(env: Env, chainId: number): string[] {
  const urls = chainId === 1 ? [...providerUrls(env.ETHEREUM_RPC_URLS, Infinity), ...providerUrls(env.ETH_RPC_URL ?? ETH_RPC_DEFAULT, Infinity)] : fundingRpcUrls(env, chainId, Infinity)
  const all = [...new Map(urls.map((u) => [new URL(u).href, u])).values()]
  const first = new Map([...all].reverse().map((u) => [providerOf(u), u]))
  const again = (u: string) => first.get(providerOf(u)) !== u
  return [...all.filter((u) => !again(u)), ...all.filter(again)]
}

/**
 * otto/mamoru#613: the same pool in numbers, as the reads below use it: addresses, and the domains they are of, which are what has to
 * be two. Nothing of an address is said.
 */
export function ownerRpcCounts(env: Env): Record<string, { addresses: number; domains: number }> {
  return Object.fromEntries(
    [1, 143, 8453].map((chainId) => {
      const urls = ownerRpcUrls(env, chainId).slice(0, MAX_PROVIDERS)
      return [chainId, { addresses: urls.length, domains: providersIn(urls) }]
    }),
  )
}

/** `asked` in one call, with the block it ran in; a provider on another chain is not an answer. */
async function atOnce(fetcher: ChainFetch, url: string, chainId: number, asked: readonly { target: Address; callData: Hex }[]): Promise<{ block: number; said: readonly { success: boolean; returnData: Hex }[] }> {
  const calls = [{ target: MULTICALL3, callData: encodeFunctionData({ abi: multicallAbi, functionName: 'getChainId' }) }, { target: MULTICALL3, callData: encodeFunctionData({ abi: multicallAbi, functionName: 'getBlockNumber' }) }, ...asked].map((c) => ({ ...c, allowFailure: true }))
  const raw = (await rpc(fetcher, url, 'eth_call', [{ to: MULTICALL3, data: encodeFunctionData({ abi: multicallAbi, functionName: 'aggregate3', args: [calls] }) }, 'latest'])) as Hex
  const [chain, height, ...said] = decodeFunctionResult({ abi: multicallAbi, functionName: 'aggregate3', data: raw })
  if (!chain?.success || !height?.success || said.length !== asked.length || BigInt(chain.returnData) !== BigInt(chainId)) throw new ReadError('provider on another chain')
  return { block: Number(BigInt(height.returnData)), said }
}

type Asked = { target: Address; callData: Hex }
type Said = readonly { success: boolean; returnData: Hex }[]

const ownersAsked = (safe: Address): Asked[] => [
  { target: safe, callData: encodeFunctionData({ abi: safeAbi, functionName: 'getOwners' }) },
  { target: SIGNER_FACTORY, callData: encodeFunctionData({ abi: signerFactoryAbi, functionName: 'SINGLETON' }) },
]

async function readOnce(fetcher: ChainFetch, url: string, chainId: number, safe: Address): Promise<OwnersAnswer> {
  const { block, said } = await atOnce(fetcher, url, chainId, ownersAsked(safe))
  return ownersSaid(said, block)
}

function ownersSaid(said: Said, block: number): OwnersAnswer {
  const [owners, singleton] = said as [Said[number], Said[number]]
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
 * does not answer or they do not say the same, and the first two equal answers of different providers win. Never one provider's word:
 * with fewer than two configured, whatever number of addresses they have, nothing is ever read. `since`: the block the caller already
 * knows these owners at; an answer from before it agrees with nobody.
 */
export function readOwnersTwice(fetcher: ChainFetch, urls: readonly string[], chainId: number, safe: Address, since = 0): Promise<OwnersRead> {
  return saidTwice('owners', urls, chainId, (url) => readOnce(fetcher, url, chainId, safe), since)
}

/**
 * What every recovery module of the chain's registry holds for a Safe, on or off, in the registry's order; `guardians`: the ones
 * of the modules it has on. `none`: no code at the Safe.
 */
export type GuardiansAnswer = ({ kind: 'safe'; guardians: Address[]; modules: ModuleHolds[] } | { kind: 'none' }) & { block: number }
export type GuardiansTwice = GuardiansAnswer | Unread<GuardiansAnswer>

/**
 * otto/mamoru#615: what the recovery modules hold for `safe` now, as readOwnersTwice reads its owners. Of what an operator
 * prepares, this is what says which module is on, which guardians were there before and whether a recovery waits: the operator
 * that built it does not get to.
 */
export function readGuardiansTwice(fetcher: ChainFetch, urls: readonly string[], chainId: number, safe: Address, since = 0): Promise<GuardiansTwice> {
  return saidTwice<GuardiansAnswer>(
    'guardians',
    urls,
    chainId,
    async (url) => {
      const { block, said } = await atOnce(fetcher, url, chainId, modulesAsked(chainId, safe))
      return modulesSaid(chainId, said, block)
    },
    since,
  )
}

/** The same with the nonce its next transaction spends, of the same block: for what a passkey is about to sign for it. */
export type GuardiansAtNonce = (Extract<GuardiansAnswer, { kind: 'safe' }> & { nonce: bigint }) | Extract<GuardiansAnswer, { kind: 'none' }>

/** otto/mamoru#613: readGuardiansTwice, and unread too while the two do not say the same nonce. */
export function readGuardiansAtNonceTwice(fetcher: ChainFetch, urls: readonly string[], chainId: number, safe: Address): Promise<GuardiansAtNonce | Unread<GuardiansAtNonce>> {
  return saidTwice<GuardiansAtNonce>(
    'guardians',
    urls,
    chainId,
    async (url) => {
      const { block, said } = await atOnce(fetcher, url, chainId, [nonceAsked(safe), ...modulesAsked(chainId, safe)])
      const held = modulesSaid(chainId, said.slice(1), block)
      return held.kind === 'none' ? held : { ...held, nonce: nonceSaid(said[0]!) }
    },
    0,
  )
}

/** What one recovery module holds for a Safe now, with the nonce that its next request is signed with. `none`: that address, or the module's, has no code. */
export type RequestableAnswer = { kind: 'module'; on: boolean; guardians: Address[]; threshold: bigint; recoveryNonce: bigint; block: number } | { kind: 'none'; block: number }

/** otto/mamoru#613 (spec 018 RC-20): what a recovery file is about to sign for on `safe`, as readOwnersTwice reads its owners. */
export function readRequestableTwice(fetcher: ChainFetch, urls: readonly string[], chainId: number, safe: Address, module: Address): Promise<RequestableAnswer | Unread<RequestableAnswer>> {
  const asked = [{ target: safe, callData: encodeFunctionData({ abi: safeAbi, functionName: 'isModuleEnabled', args: [module] }) }, ...(['getGuardians', 'threshold', 'nonce'] as const).map((functionName) => ({ target: module, callData: encodeFunctionData({ abi: socialRecoveryModuleAbi, functionName, args: [safe] }) }))]
  return saidTwice<RequestableAnswer>(
    'recovery target',
    urls,
    chainId,
    async (url) => {
      const { block, said } = await atOnce(fetcher, url, chainId, asked)
      // A call to an address with no code succeeds with no data.
      if (said.some((r) => r.success && r.returnData === '0x')) return { kind: 'none', block }
      if (said.some((r) => !r.success)) throw new ReadError('the recovery module there says nothing of it')
      const [on, guardians, threshold, nonce] = said.map((r) => r.returnData) as [Hex, Hex, Hex, Hex]
      return {
        kind: 'module',
        on: decodeFunctionResult({ abi: safeAbi, functionName: 'isModuleEnabled', data: on }) as boolean,
        guardians: (decodeFunctionResult({ abi: socialRecoveryModuleAbi, functionName: 'getGuardians', data: guardians }) as readonly string[]).map((g) => getAddress(g) as Address),
        threshold: decodeFunctionResult({ abi: socialRecoveryModuleAbi, functionName: 'threshold', data: threshold }) as bigint,
        recoveryNonce: decodeFunctionResult({ abi: socialRecoveryModuleAbi, functionName: 'nonce', data: nonce }) as bigint,
        block,
      }
    },
    0,
  )
}

/** otto/mamoru#670: the nonce the next transaction of `safe` spends, as two providers say. `none`: no code there. */
export function readNonceTwice(fetcher: ChainFetch, urls: readonly string[], chainId: number, safe: Address): Promise<NonceAnswer | Unread<NonceAnswer>> {
  return saidTwice<NonceAnswer>(
    'nonce',
    urls,
    chainId,
    async (url) => {
      const { block, said } = await atOnce(fetcher, url, chainId, [nonceAsked(safe)])
      return said[0]!.success && said[0]!.returnData === '0x' ? { kind: 'none', block } : { kind: 'safe', nonce: nonceSaid(said[0]!), block }
    },
    0,
  )
}
type NonceAnswer = ({ kind: 'safe'; nonce: bigint } | { kind: 'none' }) & { block: number }

const nonceAsked = (safe: Address): Asked => ({ target: safe, callData: encodeFunctionData({ abi: safeAbi, functionName: 'nonce' }) })

function nonceSaid(said: Said[number]): bigint {
  if (!said.success || said.returnData === '0x') throw new ReadError('no nonce there')
  return decodeFunctionResult({ abi: safeAbi, functionName: 'nonce', data: said.returnData }) as bigint
}

const modulesOf = (chainId: number) => recoveryModules(registryFor(chainId)).map((m) => m.address)

const modulesAsked = (chainId: number, safe: Address): Asked[] =>
  modulesOf(chainId).flatMap((m) => [
    { target: safe, callData: encodeFunctionData({ abi: safeAbi, functionName: 'isModuleEnabled', args: [m] }) },
    ...(['getGuardians', 'threshold', 'getRecoveryRequest'] as const).map((functionName) => ({ target: m, callData: encodeFunctionData({ abi: socialRecoveryModuleAbi, functionName, args: [safe] }) })),
  ])

function modulesSaid(chainId: number, said: Said, block: number): GuardiansAnswer {
  const all = modulesOf(chainId)
  const of = all.map((_, i) => said.slice(4 * i, 4 * i + 4))
  // No code at an address answers a call with success and no data: at the Safe, there is none; at a module, no answer.
  if (of.every(([on]) => on!.success && on!.returnData === '0x')) return { kind: 'none', block }
  if (said.some((r) => !r.success || r.returnData === '0x')) throw new ReadError('no guardians there')
  const modules = of.map(([on, guardians, threshold, request], i): ModuleHolds => ({
    module: all[i]!,
    on: decodeFunctionResult({ abi: safeAbi, functionName: 'isModuleEnabled', data: on!.returnData }) as boolean,
    guardians: (decodeFunctionResult({ abi: socialRecoveryModuleAbi, functionName: 'getGuardians', data: guardians!.returnData }) as readonly string[]).map((g) => getAddress(g) as Address),
    threshold: decodeFunctionResult({ abi: socialRecoveryModuleAbi, functionName: 'threshold', data: threshold!.returnData }) as bigint,
    waits: (decodeFunctionResult({ abi: socialRecoveryModuleAbi, functionName: 'getRecoveryRequest', data: request!.returnData }) as { executeAfter: bigint }).executeAfter > 0n,
  }))
  return { kind: 'safe', guardians: guardiansOn(modules), modules, block }
}

/** A Safe's ways in, all of one block: its owners, how many have to sign, whether a second passkey can sign there, and what its recovery modules hold; with the nonce its next transaction spends. */
export type WaysInAnswer = { kind: 'safe'; owners: Address[]; threshold: bigint; nonce: bigint; guardians: Address[]; modules: ModuleHolds[]; factory: boolean; block: number }

/** otto/mamoru#613: the ways in of `safe` now, as readOwnersTwice reads its owners: unread too when there is no Safe there. For the rule of what can be taken off it. */
export function readWaysInTwice(fetcher: ChainFetch, urls: readonly string[], chainId: number, safe: Address): Promise<WaysInAnswer | Unread<WaysInAnswer>> {
  const asked = [{ target: safe, callData: encodeFunctionData({ abi: safeAbi, functionName: 'getThreshold' }) }, nonceAsked(safe), ...ownersAsked(safe), ...modulesAsked(chainId, safe)]
  return saidTwice<WaysInAnswer>(
    'ways in',
    urls,
    chainId,
    async (url) => {
      const { block, said } = await atOnce(fetcher, url, chainId, asked)
      const [threshold, owners, held] = [said[0]!, ownersSaid(said.slice(2, 4), block), modulesSaid(chainId, said.slice(4), block)]
      if (owners.kind === 'none' || held.kind === 'none' || !threshold.success || threshold.returnData === '0x') throw new ReadError('no owners there')
      return { ...owners, guardians: held.guardians, modules: held.modules, nonce: nonceSaid(said[1]!), threshold: decodeFunctionResult({ abi: safeAbi, functionName: 'getThreshold', data: threshold.returnData }) as bigint }
    },
    0,
  )
}

type Unread<T> = { kind: 'unread'; differ?: T[] }

async function saidTwice<T extends { block: number }>(what: string, urls: readonly string[], chainId: number, once: (url: string) => Promise<T>, since: number): Promise<T | Unread<T>> {
  const pool = urls.slice(0, MAX_PROVIDERS)
  const reads: { of: string; said: T }[] = []
  const ask = async (i: number): Promise<void> => {
    try {
      reads.push({ of: providerOf(pool[i]!), said: await once(pool[i]!) })
    } catch (e) {
      // The reason only: a foreign error may quote the provider's URL, which may carry its key.
      console.error(`${what} read failed`, `chain ${chainId} provider ${i + 1} of ${pool.length}:`, e instanceof ReadError ? e.message : 'bad answer')
    }
  }
  if (providersIn(pool) < OWNERS_QUORUM) {
    console.error(`${what} read: two providers are needed`, `chain ${chainId}: ${providersIn(pool)} configured, ${pool.length} addresses`)
    return { kind: 'unread' }
  }
  await Promise.all([ask(0), ask(1)])
  const text = (a: T) => JSON.stringify({ ...a, block: 0 }, (_, v) => (typeof v === 'bigint' ? v.toString() : v))
  const same = (a: T, b: T) => text(a) === text(b)
  const agreed = (): T | null => {
    const fresh = reads.filter((r) => r.said.block >= since)
    for (const a of fresh) {
      const b = fresh.find((q) => q.of !== a.of && same(a.said, q.said))
      if (b) return { ...a.said, block: Math.min(a.said.block, b.said.block) }
    }
    return null
  }
  for (let i = OWNERS_QUORUM; i < pool.length && !agreed(); i++) await ask(i)
  const read = agreed()
  if (read) return read
  const behind = reads.filter((r) => r.said.block < since).length
  // One answer, or the same one twice from one provider: nobody says otherwise, and nobody else says so.
  if (reads.length < OWNERS_QUORUM || (!behind && reads.every((r) => same(r.said, reads[0]!.said)))) return { kind: 'unread' }
  console.error(`${what} read: no two providers agree`, `chain ${chainId}${behind ? `, ${behind} behind block ${since}` : ''}`)
  return { kind: 'unread', differ: reads.map((r) => r.said) }
}
