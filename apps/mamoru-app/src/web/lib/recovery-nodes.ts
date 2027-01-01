// otto/mamoru#642 (spec 018 RC-20): what the browser asks a network itself before the recovery file signs, so that nothing is signed on
// Mamoru's word alone. Of three nodes of different operators, by what two of them say: one of them alone, or Mamoru with one of them, says
// nothing, and one that is down stops nobody. With viem, so it is loaded when somebody recovers an account.
import { createPublicClient, getAddress, http, isAddressEqual, keccak256, type Hex, type PublicClient } from 'viem'
import { base, mainnet, monad } from 'viem/chains'
import type { Address } from '@mamoru/domain'
import type { SafeChainId } from '@mamoru/account/guardian/every-safe'
import { recoveryModules, socialRecoveryModuleAbi } from '@mamoru/account/guardian'
import { SIGNER_FACTORY, SIGNER_FACTORY_CODEHASH } from '@mamoru/account/passkey-owner'
import type { RecoveryLeftOut, RecoveryTarget } from '@mamoru/account/guardian/recovery-every'
import { BUILT_TEAM_SAFES, type BuiltTeamSafe } from '@mamoru/account/team-safe/built'
import { address, registryFor, safeAbi } from '@mamoru/registry'

const NODES: Record<SafeChainId, { chain: typeof base | typeof mainnet | typeof monad; urls: readonly [string, string, string] }> = {
  8453: { chain: base, urls: ['https://mainnet.base.org', 'https://base-rpc.publicnode.com', 'https://gateway.tenderly.co/public/base'] },
  1: { chain: mainnet, urls: ['https://ethereum-rpc.publicnode.com', 'https://cloudflare-eth.com', 'https://gateway.tenderly.co/public/mainnet'] },
  143: { chain: monad, urls: ['https://rpc.monad.xyz', 'https://monad-mainnet.drpc.org', 'https://gateway.tenderly.co/public/monad'] },
}

export type Node = Pick<PublicClient, 'getBlock' | 'getCode' | 'multicall' | 'readContract'>
/** Asked again once: a person waits, and the file can be tried again. */
export const nodesOf = (chainId: SafeChainId): Node[] => NODES[chainId].urls.map((u) => createPublicClient({ chain: NODES[chainId].chain, transport: http(u, { timeout: 10_000, retryCount: 1 }) }) as unknown as PublicClient)

/** How long the nodes of a network have to say one thing: a person waits, and one that never answers would be waited for without end. */
export const SAY_MS = 20_000

/** What two of them say alike, as soon as they do. Throws when no two of them do, or not in time. */
export function twoSay<T>(of: readonly Node[], read: (node: Node) => Promise<T>, same: (a: T, b: T) => boolean = Object.is): Promise<T> {
  let late: ReturnType<typeof setTimeout>
  return new Promise<T>((resolve, reject) => {
    const no = () => reject(new Error('no two nodes of a network say the same'))
    const said: { v: T }[] = []
    let left = of.length
    const next = () => void (--left > 0 || no())
    late = setTimeout(no, SAY_MS)
    if (!left) no()
    for (const node of of)
      read(node).then((v) => {
        const before = said.find((x) => same(x.v, v))
        if (before) return resolve(before.v)
        said.push({ v })
        next()
      }, next)
  }).finally(() => clearTimeout(late))
}

/** One Safe that the file is about to sign for, and what for. */
export type SignedFor = Pick<RecoveryTarget, 'chainId' | 'safe' | 'module' | 'recoveryNonce'>
/** What Mamoru named: the Safes that the file is about to sign for, and those that stay behind. */
export type Named = { targets: readonly SignedFor[]; leftOut?: readonly Pick<RecoveryLeftOut, 'chainId' | 'safe' | 'reason'>[] }

/** `same`: nothing of it is other than it was named, as far as a node can say. `unread`: the networks of the Safes that stay behind for a reason that no two nodes said anything of. */
export type Networks = { same: boolean; unread: SafeChainId[] }

/**
 * Whether it is as it was named: on each target that module is on, the file is one of its guardians there, and its next request has that nonce;
 * and each Safe that stays behind is one that the file does not recover alone. A signature for a later nonce would be good after another one is over,
 * and one for a module that is off once it is on; a Safe left behind by a false word would stay with the passkey that was lost. Which side is wrong is
 * not known. Throws when a target is not known; a Safe that the file does not sign for holds back no other one, so that is for the person to say.
 */
export async function asNamed({ targets, leftOut = [] }: Named, guardian: Address, of: (chainId: SafeChainId) => readonly Node[] = nodesOf, team: readonly BuiltTeamSafe[] = BUILT_TEAM_SAFES): Promise<Networks> {
  const [signed, left] = await Promise.all([
    Promise.all(targets.map(async (s) => (await twoSay(of(s.chainId), (node) => stands(s, guardian, node))) === `true true ${BigInt(s.recoveryNonce)}`)),
    Promise.all(leftOut.map((s) => twoSay(of(s.chainId), (node) => notSo(s, guardian, node, team)).catch(() => null))),
  ])
  return { same: signed.length > 0 && signed.every(Boolean) && !left.includes(true), unread: leftOut.flatMap((s, i) => (left[i] === null ? [s.chainId] : [])) }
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
    allowFailure: false,
    contracts: [
      { address: safe, abi: safeAbi, functionName: 'isModuleEnabled', args: [module] },
      { ...of, functionName: 'isGuardian', args: [safe, getAddress(guardian)] },
      { ...of, functionName: 'nonce', args: [safe] },
    ],
  })
  return `${on} ${holds} ${nonce}`
}

/** By the contract that our registry pins, and never in two parts. */
const oneCall = (chainId: SafeChainId) => ({ multicallAddress: address('Multicall3', registryFor(chainId)!), batchSize: 0 }) as const

/**
 * Of one that is named as left behind, that the reason is not so: there is a Safe after all, or a new passkey can sign there; or, of the two that
 * are about the file, it is on a module that is on, or it is on none of those, or it recovers that Safe by itself, as the operator judges it.
 */
async function notSo({ chainId, safe, reason }: Pick<RecoveryLeftOut, 'chainId' | 'safe' | 'reason'>, guardian: Address, node: Node, team: readonly BuiltTeamSafe[]): Promise<boolean> {
  const code = async (at: Address): Promise<Hex> => (await node.getCode({ address: at })) ?? '0x'
  if (reason === 'not-deployed') return (await code(safe)) !== '0x'
  if (reason === 'no-passkey-signer') return keccak256(await code(SIGNER_FACTORY)) === SIGNER_FACTORY_CODEHASH
  // No node knows whose a Safe is, now or later: the person is asked about it with that reason, as about any Safe that can hold money.
  if (reason === 'another-home') return false
  const on = (await modulesOf(chainId, safe, node)).filter((m) => m.on)
  const has = on.some((m) => m.guardians.some((g) => isAddressEqual(g, guardian)))
  if (reason === 'no-file') return has
  const known = (g: Address) => isAddressEqual(g, guardian) || team.some((t) => t.address === g.toLowerCase())
  const alone = has && on.length === 1 && on[0]!.threshold === 1n && on[0]!.guardians.every(known)
  // Of one that Mamoru could not read, only that the file recovers it by itself after all.
  return reason === 'unread' ? alone : !has || alone
}

/** What each recovery module of that network says of the Safe, in one call, so of one block: with the modules of one and the guardians of the next, a change would be read as what never was. */
async function modulesOf(chainId: SafeChainId, safe: Address, node: Node): Promise<{ on: boolean; guardians: readonly Address[]; threshold: bigint }[]> {
  const modules = recoveryModules(registryFor(chainId)!).map((m) => m.address)
  const said = await node.multicall({
    ...oneCall(chainId),
    allowFailure: true,
    contracts: modules.flatMap((address) => {
      const of = { address, abi: socialRecoveryModuleAbi, args: [safe] } as const
      return [{ address: safe, abi: safeAbi, functionName: 'isModuleEnabled', args: [address] } as const, { ...of, functionName: 'getGuardians' } as const, { ...of, functionName: 'threshold' } as const]
    }),
  })
  return modules.map((_, i) => {
    const [on, guardians, threshold] = [0, 1, 2].map((k) => said[3 * i + k]?.result) as [boolean | undefined, readonly Address[] | undefined, bigint | undefined]
    // A module answers for any address, so without it this node said nothing. A Safe does not where there is none, which has no guardians either.
    if (!guardians || threshold === undefined || (on === undefined && guardians.length)) throw new Error('a node did not say who the guardians are')
    return { on: !!on, guardians, threshold }
  })
}
