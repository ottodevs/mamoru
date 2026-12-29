// otto/mamoru#615: the team's Safe as a guardian of an account. One Safe of two people, 2-of-2, at one address on every
// network: a canonical Safe 1.4.1 made by the canonical factory, whose address commits to its two owners, its threshold and
// its salt. This file computes that address, builds the transaction that creates it (anyone can send it: it gives nobody
// any power), and reads a Safe back to say whether it is still that one. It holds no address and nobody types one: an
// environment is configured with the two people and the salt (MAMORU_TEAM_SAFE), and without them the option does not exist.
import { concat, encodeAbiParameters, encodeFunctionData, encodePacked, getAddress, getContractAddress, isAddress, isAddressEqual, keccak256, pad, size, zeroAddress, type Hex } from 'viem'
import type { Address } from '@mamoru/domain'
import { address, baseRegistry, entry, safeAbi, safeProxyFactoryAbi, type Registry } from '@mamoru/registry'
import { GUARD_STORAGE_SLOT } from '../backup-owner/index.ts'

export const TEAM_OWNERS = 2
export const TEAM_THRESHOLD = 2n

/** keccak256 of the runtime code of a SafeProxy 1.4.1, the same on every network. */
export const SAFE_PROXY_141_CODEHASH: Hex = '0xd7d408ebcd99b2b70be43e20253d6d92a8ea8fab29bd3be7f55b10032331fb4c'
/** `proxyCreationCode()` of the canonical SafeProxyFactory 1.4.1, the same on Base, Ethereum and Monad (read 29 Dec 2026): the address is computed from it. */
export const SAFE_PROXY_141_CREATION_CODE: Hex = '0x608060405234801561001057600080fd5b506040516101e63803806101e68339818101604052602081101561003357600080fd5b8101908080519060200190929190505050600073ffffffffffffffffffffffffffffffffffffffff168173ffffffffffffffffffffffffffffffffffffffff1614156100ca576040517f08c379a00000000000000000000000000000000000000000000000000000000081526004018080602001828103825260228152602001806101c46022913960400191505060405180910390fd5b806000806101000a81548173ffffffffffffffffffffffffffffffffffffffff021916908373ffffffffffffffffffffffffffffffffffffffff1602179055505060ab806101196000396000f3fe608060405273ffffffffffffffffffffffffffffffffffffffff600054167fa619486e0000000000000000000000000000000000000000000000000000000060003514156050578060005260206000f35b3660008037600080366000845af43d6000803e60008114156070573d6000fd5b3d6000f3fea264697066735822122003d1488ee65e08fa41e58e888a9865554c535f2c77126a82cb4c0f917f31441364736f6c63430007060033496e76616c69642073696e676c65746f6e20616464726573732070726f7669646564'
/** The CompatibilityFallbackHandler of Safe 1.4.1 and its code; the singleton and the factory are in the registry. Read on Base, Ethereum and Monad on 29 Dec 2026: the same on the three. */
export const COMPAT_HANDLER_141: Address = '0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99'
export const COMPAT_HANDLER_141_CODEHASH: Hex = '0x7c6007a5d711cea8dfd5d91f5940ec29c7f200fe511eb1fc1397b367af3c42f9'
/** keccak256("fallback_manager.handler.address"): where a Safe keeps its fallback handler. */
const FALLBACK_HANDLER_SLOT: Hex = '0x6c9a6c4a39284e37ed1cf53d337577d14212a4870fb976a4366c693b939918d5'
const SENTINEL: Address = '0x0000000000000000000000000000000000000001'

export type TeamSafe = { address: Address; owners: [Address, Address]; saltNonce: bigint; /** The one transaction that creates it. */ create: { to: Address; data: Hex } }

/**
 * The Safe of two signers. Its owners are put in order first, so the same two people give the same address whoever is named
 * first. Each is written with its EIP-55 checksum: one wrong digit would make a Safe that nobody can use.
 */
export function teamSafe(signers: readonly string[], saltNonce = 0n, registry: Registry = baseRegistry): TeamSafe {
  if (signers.length !== TEAM_OWNERS || signers.some((s) => !isAddress(s, { strict: false }))) throw new Error('two signer addresses are needed')
  if (signers.some((s) => getAddress(s) !== s)) throw new Error('a signer is not written with its EIP-55 checksum')
  const owners = signers.map((s) => getAddress(s)).sort((a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : 1)) as [Address, Address]
  if (isAddressEqual(owners[0], owners[1])) throw new Error('the two signers are the same address')
  if (owners.some((o) => isAddressEqual(o, zeroAddress) || isAddressEqual(o, SENTINEL))) throw new Error('a signer is a reserved address')
  const factory = address('SafeProxyFactory_141', registry)
  const singleton = address('SafeL2_141', registry)
  const initializer = encodeFunctionData({ abi: safeAbi, functionName: 'setup', args: [owners, TEAM_THRESHOLD, zeroAddress, '0x', COMPAT_HANDLER_141, zeroAddress, 0n, zeroAddress] })
  const salt = keccak256(encodePacked(['bytes32', 'uint256'], [keccak256(initializer), saltNonce]))
  const bytecode = concat([SAFE_PROXY_141_CREATION_CODE, encodeAbiParameters([{ type: 'uint256' }], [BigInt(singleton)])])
  return {
    address: getContractAddress({ opcode: 'CREATE2', from: factory, salt, bytecode }),
    owners,
    saltNonce,
    create: { to: factory, data: encodeFunctionData({ abi: safeProxyFactoryAbi, functionName: 'createProxyWithNonce', args: [singleton, initializer, saltNonce] }) },
  }
}

/** What `readTeamSafe` needs from a client: a viem PublicClient fits. */
export type TeamSafeClient = {
  getCode(args: { address: Address }): Promise<Hex | undefined>
  getStorageAt(args: { address: Address; slot: Hex }): Promise<Hex | undefined>
  readContract(args: { address: Address; abi: readonly unknown[]; functionName: string; args?: readonly unknown[] }): Promise<unknown>
}

export type TeamSafeRead = { kind: 'ok' } | { kind: 'none' } | { kind: 'unread'; error: string } | { kind: 'other'; why: string }

/**
 * Whether the team's Safe on this network is, now, the one it was made to be. Its address says who made it and nothing of who
 * controls it since, so everything that decides that is read: Safe 1.4.1's own code, its two owners the ones named here and
 * plain addresses, threshold 2, no module (one could approve without them), no guard, and the standard fallback handler (the
 * recovery module checks a contract guardian by ERC-1271, which a Safe answers only through it).
 */
export async function readTeamSafe(client: TeamSafeClient, team: Pick<TeamSafe, 'address' | 'owners'>, registry: Registry = baseRegistry): Promise<TeamSafeRead> {
  const safe = team.address
  try {
    const code = await client.getCode({ address: safe })
    if (!code || size(code) === 0) return { kind: 'none' }
    if (keccak256(code) !== SAFE_PROXY_141_CODEHASH) return { kind: 'other', why: 'not a Safe 1.4.1' }
    const slot = async (at: Hex) => getAddress(`0x${((await client.getStorageAt({ address: safe, slot: at })) ?? '0x').slice(2).padStart(64, '0').slice(-40)}`)
    const ask = (functionName: string, args: readonly unknown[] = []) => client.readContract({ address: safe, abi: safeAbi, functionName, args })
    const singleton = entry('SafeL2_141', registry)
    const [at, handler, guard, singletonCode, handlerCode] = await Promise.all([slot(pad('0x00', { size: 32 })), slot(FALLBACK_HANDLER_SLOT), slot(GUARD_STORAGE_SLOT), client.getCode({ address: singleton.address }), client.getCode({ address: COMPAT_HANDLER_141 })])
    if (!isAddressEqual(at, singleton.address) || !singletonCode || keccak256(singletonCode) !== singleton.codeHash) return { kind: 'other', why: 'not a Safe 1.4.1' }
    if (!isAddressEqual(handler, COMPAT_HANDLER_141) || !handlerCode || keccak256(handlerCode) !== COMPAT_HANDLER_141_CODEHASH) return { kind: 'other', why: 'it cannot confirm signatures: another fallback handler' }
    if (!isAddressEqual(guard, zeroAddress)) return { kind: 'other', why: 'it has a guard' }
    const [owners, threshold, modules] = await Promise.all([ask('getOwners') as Promise<readonly Address[]>, ask('getThreshold') as Promise<bigint>, ask('getModulesPaginated', [SENTINEL, 1n]) as Promise<readonly [readonly Address[], Address]>])
    if (owners.length !== TEAM_OWNERS || threshold !== TEAM_THRESHOLD) return { kind: 'other', why: `${threshold} of ${owners.length}, not 2 of 2` }
    if (!team.owners.every((o) => owners.some((x) => isAddressEqual(x, o)))) return { kind: 'other', why: 'its owners are not the two it was made for' }
    if (modules[0].length) return { kind: 'other', why: 'it has a module on' }
    const codes = await Promise.all(owners.map((o) => client.getCode({ address: o })))
    if (codes.some((c) => !!c && size(c) > 0)) return { kind: 'other', why: 'one of its owners is a contract' }
    return { kind: 'ok' }
  } catch (e) {
    return { kind: 'unread', error: e instanceof Error ? e.message.split('\n')[0]! : String(e) }
  }
}

/**
 * The team's Safes of an environment. `current` is the one that is offered. `former`: the ones it had before, offered to nobody
 * and still known for what they are, so that an account that holds one beside its recovery file goes on recovering with the file
 * and is told who that guardian is.
 */
export type TeamSafes = { current: TeamSafe | null; former: TeamSafe[] }

/** The team's Safe that `a` is, or undefined. */
export const teamSafeAt = (teams: TeamSafes | null | undefined, a: string): TeamSafe | undefined =>
  teams ? [...(teams.current ? [teams.current] : []), ...teams.former].find((t) => t.address.toLowerCase() === a.toLowerCase()) : undefined

/**
 * MAMORU_TEAM_SAFE: `<owner>,<owner>,<salt>`, as `bun run team:safe` prints it. MAMORU_TEAM_SAFE_FORMER: the same of each earlier
 * one, separated by `;`. Null when there is none. Throws on anything else: a value that cannot be read is never "none".
 */
export function teamSafesFromEnv(env: Partial<Record<string, unknown>>): TeamSafes | null {
  const parse = (name: string, raw: string): TeamSafe => {
    const [a = '', b = '', salt = '', ...more] = raw.split(',').map((x) => x.trim())
    if (!/^[0-9]{1,30}$/.test(salt) || more.length) throw new Error(`${name} is not <owner>,<owner>,<salt>`)
    try {
      return teamSafe([a, b], BigInt(salt))
    } catch (e) {
      throw new Error(`${name}: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  const [now, before] = [env.MAMORU_TEAM_SAFE, env.MAMORU_TEAM_SAFE_FORMER].map((v) => (typeof v === 'string' ? v.trim() : ''))
  const current = now ? parse('MAMORU_TEAM_SAFE', now) : null
  const former = before ? before.split(';').filter((x) => x.trim()).map((x) => parse('MAMORU_TEAM_SAFE_FORMER', x)) : []
  if (current && former.some((f) => f.address === current.address)) throw new Error('MAMORU_TEAM_SAFE_FORMER names the Safe that is offered now')
  return current || former.length ? { current, former } : null
}

/** What `teamSafesFromEnv` reads, of one Safe. */
export const teamSafeConfig = (t: Pick<TeamSafe, 'owners' | 'saltNonce'>): string => [...t.owners, t.saltNonce].join(',')
