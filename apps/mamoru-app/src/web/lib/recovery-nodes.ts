// otto/mamoru#642 (spec 018 RC-20): what the browser asks a network itself before the recovery file signs, so that nothing is signed on
// Mamoru's word alone. Of three nodes of different operators, by what two of them say: one of them alone, or Mamoru with one of them, says
// nothing, and one that is down stops nobody. With viem, so it is loaded when somebody recovers an account.
import { createPublicClient, getAddress, http, keccak256, type Hex, type PublicClient } from 'viem'
import { base, mainnet, monad } from 'viem/chains'
import type { Address } from '@mamoru/domain'
import type { SafeChainId } from '@mamoru/account/guardian/every-safe'
import { recoveryModules, socialRecoveryModuleAbi } from '@mamoru/account/guardian'
import { SIGNER_FACTORY, SIGNER_FACTORY_CODEHASH } from '@mamoru/account/passkey-owner'
import type { RecoveryLeftOut, RecoveryTarget } from '@mamoru/account/guardian/recovery-every'
import { address, registryFor, safeAbi } from '@mamoru/registry'

const NODES: Record<SafeChainId, { chain: typeof base | typeof mainnet | typeof monad; urls: readonly [string, string, string] }> = {
  8453: { chain: base, urls: ['https://mainnet.base.org', 'https://base-rpc.publicnode.com', 'https://gateway.tenderly.co/public/base'] },
  1: { chain: mainnet, urls: ['https://ethereum-rpc.publicnode.com', 'https://cloudflare-eth.com', 'https://gateway.tenderly.co/public/mainnet'] },
  143: { chain: monad, urls: ['https://rpc.monad.xyz', 'https://monad-mainnet.drpc.org', 'https://gateway.tenderly.co/public/monad'] },
}

export type Node = Pick<PublicClient, 'getBlock' | 'getCode' | 'multicall' | 'readContract'>
/** Asked again once: a person waits, and the file can be tried again. */
export const nodesOf = (chainId: SafeChainId): Node[] => NODES[chainId].urls.map((u) => createPublicClient({ chain: NODES[chainId].chain, transport: http(u, { timeout: 10_000, retryCount: 1 }) }) as unknown as PublicClient)

/** What two of them say alike, as soon as they do. Throws when no two of them do. */
export function twoSay<T>(of: readonly Node[], read: (node: Node) => Promise<T>, same: (a: T, b: T) => boolean = Object.is): Promise<T> {
  return new Promise((resolve, reject) => {
    const said: { v: T }[] = []
    let left = of.length
    const next = () => void (--left > 0 || reject(new Error('no two nodes of a network say the same')))
    if (!left) next()
    for (const node of of)
      read(node).then((v) => {
        const before = said.find((x) => same(x.v, v))
        if (before) return resolve(before.v)
        said.push({ v })
        next()
      }, next)
  })
}

/** One Safe that the file is about to sign for, and what for. */
export type SignedFor = Pick<RecoveryTarget, 'chainId' | 'safe' | 'module' | 'recoveryNonce'>
/** What Mamoru named: the Safes that the file is about to sign for, and those that stay behind. */
export type Named = { targets: readonly SignedFor[]; leftOut?: readonly Pick<RecoveryLeftOut, 'chainId' | 'safe' | 'reason'>[] }

/**
 * Whether it is as it was named. `same`: on each target that module is on, the file is one of its guardians there, and its next request has that nonce;
 * and each Safe that stays behind is one that the file cannot recover. A signature for a later nonce would be good after another one is over, and one
 * for a module that is off once it is on; a Safe left behind by a false word would stay with the passkey that was lost. `behind`: only the nonce is not so,
 * and is the one before: a request that Mamoru saw and these nodes did not yet. `other`: anything else. Throws when it is not known.
 */
export async function asNamed({ targets, leftOut = [] }: Named, guardian: Address, of: (chainId: SafeChainId) => readonly Node[] = nodesOf): Promise<'same' | 'behind' | 'other'> {
  const [signed, left] = await Promise.all([
    Promise.all(
      targets.map(async (s) => {
        const said = await twoSay(of(s.chainId), (node) => stands(s, guardian, node))
        const is = (nonce: bigint) => said === `true true ${nonce}`
        return is(BigInt(s.recoveryNonce)) ? 'same' : is(BigInt(s.recoveryNonce) - 1n) ? 'behind' : 'other'
      }),
    ),
    // One that the file does not recover alone has it, as was said, and the person is asked about it.
    Promise.all(leftOut.map(async (s) => s.reason !== 'other-guardians' && (await twoSay(of(s.chainId), (node) => notSo(s, guardian, node))))),
  ])
  return !signed.length || signed.includes('other') || left.includes(true) ? 'other' : signed.includes('behind') ? 'behind' : 'same'
}

/**
 * Now, as the operator reads it: the nonce of a request that was made a moment ago is in no final block yet. The three in one call, so of one
 * block: with the file as guardian of one block and the nonce of the next, where a recovery used the last one and took the file off, a node would
 * say what never was, and the file would sign for later.
 */
async function stands({ chainId, safe, module }: SignedFor, guardian: Address, node: Node): Promise<string> {
  const of = { address: module, abi: socialRecoveryModuleAbi } as const
  const [on, holds, nonce] = await node.multicall({
    ...oneCall(chainId),
    contracts: [
      { address: safe, abi: safeAbi, functionName: 'isModuleEnabled', args: [module] },
      { ...of, functionName: 'isGuardian', args: [safe, getAddress(guardian)] },
      { ...of, functionName: 'nonce', args: [safe] },
    ],
  })
  return `${on} ${holds} ${nonce}`
}

/** By the contract that our registry pins, and never in two parts. */
const oneCall = (chainId: SafeChainId) => ({ multicallAddress: address('Multicall3', registryFor(chainId)!), allowFailure: false, batchSize: 0 }) as const

/** Of one that is named as left behind, the reason: there is a Safe after all, a new passkey can sign there, or the file is a guardian on a module that is on. */
async function notSo({ chainId, safe, reason }: Pick<RecoveryLeftOut, 'chainId' | 'safe' | 'reason'>, guardian: Address, node: Node): Promise<boolean> {
  const code = async (at: Address): Promise<Hex> => (await node.getCode({ address: at })) ?? '0x'
  if (reason === 'not-deployed') return (await code(safe)) !== '0x'
  if (reason === 'no-passkey-signer') return keccak256(await code(SIGNER_FACTORY)) === SIGNER_FACTORY_CODEHASH
  const modules = recoveryModules(registryFor(chainId)!).map((m) => m.address)
  const holds = await node.multicall({ ...oneCall(chainId), contracts: modules.map((address) => ({ address, abi: socialRecoveryModuleAbi, functionName: 'isGuardian', args: [safe, getAddress(guardian)] }) as const) })
  // Where no module has it there is nothing to ask of the Safe, and on Ethereum there may be none.
  const on = await Promise.all(modules.filter((_, i) => holds[i]).map((m) => node.readContract({ address: safe, abi: safeAbi, functionName: 'isModuleEnabled', args: [m] })))
  return on.includes(true)
}
