// otto/mamoru#615: the team's Safe as a guardian of an account: one Safe at one address on every network, a canonical Safe 1.4.1
// made by the canonical factory. Its address commits to how it was created: its owners, all of them needed, and a salt. What it
// must be now can be something else, because a Safe can change in place, so an environment names both, and only that is taken.
//
// There can be two at once. The one for everybody is created with two owners, so nothing was ever done by it that both did not
// sign. The one of beta is created by one signer and grows to two in place: the team's own trial, with accounts named one by one.
//
// This file computes the address, builds the transaction that creates it (anyone can send it: it gives nobody any power) and the
// one that adds a second signer, and reads a Safe back to say whether it is the one expected. It holds no address and nobody types
// one: an environment is configured with them (MAMORU_TEAM_SAFE and MAMORU_TEAM_SAFE_BETA), and without them the option does not exist.
import { concat, encodeAbiParameters, encodeFunctionData, encodePacked, getAddress, getContractAddress, isAddress, isAddressEqual, keccak256, pad, size, zeroAddress, type Hex } from 'viem'
import type { Address } from '@mamoru/domain'
import { address, baseRegistry, entry, safeAbi, safeProxyFactoryAbi, type Registry } from '@mamoru/registry'
import { GUARD_STORAGE_SLOT } from '../backup-owner/index.ts'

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

/** `created`: what its address commits to, its owners of then all needed. `owners`, `threshold` and `nonce`: what it must be now, every owner needed. */
export type TeamSafe = { address: Address; created: { owners: readonly Address[]; saltNonce: bigint }; owners: readonly Address[]; threshold: bigint; nonce: bigint; /** The one transaction that creates it. */ create: { to: Address; data: Hex } }

/** With its EIP-55 checksum: one wrong digit would make a Safe that nobody can use, or give it an owner that nobody is. */
function signer(s: string): Address {
  if (!isAddress(s, { strict: false })) throw new Error('a signer is not an address')
  const a = getAddress(s)
  if (a !== s) throw new Error('a signer is not written with its EIP-55 checksum')
  if (isAddressEqual(a, zeroAddress) || isAddressEqual(a, SENTINEL)) throw new Error('a signer is a reserved address')
  return a
}

/** One or two, each once, in one order: whoever is named first, it is the same Safe. */
function signers(who: readonly string[]): Address[] {
  const all = who.map(signer).sort((a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : 1))
  if (all.length !== 1 && all.length !== 2) throw new Error('one signer or two are needed')
  if (all.length === 2 && isAddressEqual(all[0]!, all[1]!)) throw new Error('the two signers are the same address')
  return all
}

/**
 * The Safe created with these owners and this salt, and what it must be `now`: as it was created, unless said. One that has sent
 * nothing is still as it was created, so anything else named with nonce 0 is a mistake. One created with two never goes back to one.
 */
export function teamSafe(creators: readonly string[], saltNonce = 0n, now: { owners: readonly string[]; nonce: bigint } = { owners: creators, nonce: 0n }, registry: Registry = baseRegistry): TeamSafe {
  const created = signers(creators)
  const owners = signers(now.owners)
  if (now.nonce === 0n && owners.join() !== created.join()) throw new Error('a Safe that has sent no transaction has the owners it was created with')
  if (owners.length < created.length) throw new Error('a Safe created with two signers needs two')
  const factory = address('SafeProxyFactory_141', registry)
  const singleton = address('SafeL2_141', registry)
  const initializer = encodeFunctionData({ abi: safeAbi, functionName: 'setup', args: [created, BigInt(created.length), zeroAddress, '0x', COMPAT_HANDLER_141, zeroAddress, 0n, zeroAddress] })
  const salt = keccak256(encodePacked(['bytes32', 'uint256'], [keccak256(initializer), saltNonce]))
  const bytecode = concat([SAFE_PROXY_141_CREATION_CODE, encodeAbiParameters([{ type: 'uint256' }], [BigInt(singleton)])])
  return {
    address: getContractAddress({ opcode: 'CREATE2', from: factory, salt, bytecode }),
    created: { owners: created, saltNonce },
    owners,
    threshold: BigInt(owners.length),
    nonce: now.nonce,
    create: { to: factory, data: encodeFunctionData({ abi: safeProxyFactoryAbi, functionName: 'createProxyWithNonce', args: [singleton, initializer, saltNonce] }) },
  }
}

/**
 * One created by one signer, with its second one, both needed, and the one transaction that makes it so on a network. `call`: what the Safe does,
 * a plain call to itself. `send`: the same as the first signer sends it from their own wallet, who approves it by being the sender.
 */
export function grownTeamSafe(team: TeamSafe, second: string, registry: Registry = baseRegistry): { safe: TeamSafe; call: { to: Address; data: Hex }; send: { from: Address; to: Address; data: Hex } } {
  const [first] = team.owners
  if (team.owners.length !== 1) throw new Error('it has its two signers already')
  const safe = teamSafe(team.created.owners, team.created.saltNonce, { owners: [first!, second], nonce: team.nonce + 1n }, registry)
  const data = encodeFunctionData({ abi: safeAbi, functionName: 'addOwnerWithThreshold', args: [signer(second), 2n] })
  // `v` 1: approved by the sender, who is the owner in `r`.
  const approved = concat([pad(first!, { size: 32 }), pad('0x00', { size: 32 }), '0x01'])
  return { safe, call: { to: team.address, data }, send: { from: first!, to: team.address, data: encodeFunctionData({ abi: safeAbi, functionName: 'execTransaction', args: [team.address, 0n, data, 0, 0n, 0n, 0n, zeroAddress, zeroAddress, approved] }) } }
}

/** What `readTeamSafe` needs from a client: a viem PublicClient fits. */
export type TeamSafeClient = {
  getCode(args: { address: Address }): Promise<Hex | undefined>
  getStorageAt(args: { address: Address; slot: Hex }): Promise<Hex | undefined>
  readContract(args: { address: Address; abi: readonly unknown[]; functionName: string; args?: readonly unknown[] }): Promise<unknown>
}

export type TeamSafeRead = { kind: 'ok' } | { kind: 'none' } | { kind: 'unread'; error: string } | { kind: 'other'; why: string }

/** `2 of 2 with 1 transaction sent`. */
const shape = (threshold: bigint, owners: number, nonce: bigint) => `${threshold} of ${owners} with ${nonce} transaction${nonce === 1n ? '' : 's'} sent`

/**
 * Whether the team's Safe on this network is, now, the one this environment expects. Its address says who made it and nothing of
 * who controls it since, so everything that decides that is read: Safe 1.4.1's own code, the owners named here and no other, all of
 * them needed and with no code, not even delegated (EIP-7702), no module (one could approve without them), no guard, and the
 * standard fallback handler (the recovery module checks a contract guardian by ERC-1271, which a Safe answers only through it).
 *
 * What this cannot say: that a Safe which one key once controlled needs two people now. With a delegatecall that key could write any
 * of its storage, and what it left there (a hash approved for a later owner, a message already signed, the nonce itself) counts
 * after it grows and no getter lists it. Only how it was created says that, and `teamSafeFor` goes by it.
 *
 * The number of transactions is a tripwire and no proof of anything: the team signs a recovery off chain, so growing is the one
 * transaction a Safe of theirs has to send, and any other is one that nobody announced here and a person has to look at.
 */
export async function readTeamSafe(client: TeamSafeClient, team: Pick<TeamSafe, 'address' | 'owners' | 'threshold' | 'nonce'>, registry: Registry = baseRegistry): Promise<TeamSafeRead> {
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
    const [owners, threshold, modules, nonce] = await Promise.all([ask('getOwners') as Promise<readonly Address[]>, ask('getThreshold') as Promise<bigint>, ask('getModulesPaginated', [SENTINEL, 1n]) as Promise<readonly [readonly Address[], Address]>, ask('nonce') as Promise<bigint>])
    if (owners.length !== team.owners.length || threshold !== team.threshold || nonce !== team.nonce) {
      const what = nonce > team.nonce ? 'something was sent that this configuration does not know of' : nonce < team.nonce ? 'what this configuration expects has not been done there' : 'its owners changed with no transaction of its own'
      return { kind: 'other', why: `it is ${shape(threshold, owners.length, nonce)}, and it should be ${shape(team.threshold, team.owners.length, team.nonce)}: ${what}` }
    }
    if (!team.owners.every((o) => owners.some((x) => isAddressEqual(x, o)))) return { kind: 'other', why: 'its owners are not the ones expected' }
    if (modules[0].length) return { kind: 'other', why: 'it has a module on' }
    const codes = await Promise.all(owners.map((o) => client.getCode({ address: o })))
    if (codes.some((c) => !!c && size(c) > 0)) return { kind: 'other', why: 'one of its owners has code, delegated accounts included' }
    return { kind: 'ok' }
  } catch (e) {
    return { kind: 'unread', error: e instanceof Error ? e.message.split('\n')[0]! : String(e) }
  }
}

/**
 * The team's Safes of an environment. `current` is the one that is offered to every account, `beta` the one that the accounts of its
 * trial are offered instead (`teamSafeFor`). `former`: the ones it had before, offered to nobody
 * and still known for what they are, so that an account that holds one beside its recovery file goes on recovering with the file
 * and is told who that guardian is.
 */
export type TeamSafes = { current: TeamSafe | null; beta: TeamSafe | null; former: TeamSafe[] }

/** All of them, the ones offered first. */
export const everyTeamSafe = (teams: TeamSafes): TeamSafe[] => [teams.current, teams.beta, ...teams.former].filter((t) => t !== null)

/** The team's Safe that `a` is, or undefined. */
export const teamSafeAt = (teams: TeamSafes | null | undefined, a: string): TeamSafe | undefined =>
  teams ? everyTeamSafe(teams).find((t) => t.address.toLowerCase() === a.toLowerCase()) : undefined

/** The team's Safe among an account's guardians, or undefined. With more than one, the one that needs a single key is named. */
export const teamOf = (teams: TeamSafes | null | undefined, guardians: readonly string[]): TeamSafe | undefined => {
  const on = guardians.flatMap((g) => teamSafeAt(teams, g) ?? [])
  return on.find((t) => teamKeys(t) === 1) ?? on[0]
}

/**
 * How many keys a Safe of the team needs for certain: the owners it was created with, whatever it is now (`readTeamSafe` says what
 * cannot be read of one that grew).
 */
export const teamKeys = (team: Pick<TeamSafe, 'created'>): 1 | 2 => (team.created.owners.length === 2 ? 2 : 1)

/** `a` is a Safe of the team that one key controls for good. It can always be taken off an account, so it is never a way back to count on (`guardiansThatCount`). */
export const isOneKeyTeam = (teams: TeamSafes | null | undefined, a: string): boolean => {
  const team = teamSafeAt(teams, a)
  return !!team && teamKeys(team) === 1
}

/**
 * The team's Safe an account can be offered: only one that was CREATED with two owners, and it makes no difference what it is now. The one
 * of beta is for the accounts of its trial: of beta, and named one by one in /ops (`team_safe_trial`), both. Beta alone is not enough:
 * anybody can sign up there. It is decided for each account because beta and production have the same operators and the same database.
 */
export const teamSafeFor = (teams: TeamSafes | null | undefined, account: { beta: boolean; named: boolean }): TeamSafe | null => {
  if (account.beta && account.named && teams?.beta) return teams.beta
  return teams?.current && teamKeys(teams.current) === 2 ? teams.current : null
}

/**
 * MAMORU_TEAM_SAFE, the one for everybody, created with two owners: `<owner>,<owner>,<salt>`. MAMORU_TEAM_SAFE_BETA, the one of beta:
 * `<owner>,<salt>`. MAMORU_TEAM_SAFE_FORMER: the ones of before, separated by `;`. One that is no longer as it was created says after
 * a `/` what it must be now: `/<owner>[,<owner>],<threshold>,<nonce>`. As `bun run team:safe` prints it. Null when there is none.
 * Throws on anything else: a value that cannot be read is never "none".
 */
export function teamSafesFromEnv(env: Partial<Record<string, unknown>>): TeamSafes | null {
  const parse = (name: string, raw: string): TeamSafe => {
    const [created = [], now, ...more] = raw.split('/').map((side) => side.split(',').map((x) => x.trim()))
    const numbers = [created.at(-1), ...(now ? [now.at(-2), now.at(-1)] : [])]
    if (more.length || created.length < 2 || (now && now.length < 3) || !numbers.every((n) => /^(0|[1-9][0-9]{0,29})$/.test(n ?? ''))) throw new Error(`${name} is not <owner>[,<owner>],<salt>[/<owner>[,<owner>],<threshold>,<nonce>]`)
    const [salt, threshold, nonce] = numbers.map((n) => BigInt(n!))
    try {
      const team = teamSafe(created.slice(0, -1), salt, now && { owners: now.slice(0, -2), nonce: nonce! })
      if (now && team.threshold !== threshold) throw new Error(`threshold ${threshold}, and each of its ${team.owners.length} owner(s) has to be needed`)
      return team
    } catch (e) {
      throw new Error(`${name}: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  const read = (name: string) => (typeof env[name] === 'string' ? (env[name] as string).split(';').filter((x) => x.trim()).map((x) => parse(name, x)) : [])
  const [now, trial, former] = ['MAMORU_TEAM_SAFE', 'MAMORU_TEAM_SAFE_BETA', 'MAMORU_TEAM_SAFE_FORMER'].map(read) as [TeamSafe[], TeamSafe[], TeamSafe[]]
  if (now.length > 1 || trial.length > 1) throw new Error('MAMORU_TEAM_SAFE and MAMORU_TEAM_SAFE_BETA take one Safe each')
  const teams: TeamSafes = { current: now[0] ?? null, beta: trial[0] ?? null, former }
  if (teams.current && teams.current.created.owners.length !== 2) throw new Error('MAMORU_TEAM_SAFE: only a Safe created with two owners is for every account. One created by one signer is for MAMORU_TEAM_SAFE_BETA')
  const all = everyTeamSafe(teams)
  if (new Set(all.map((t) => t.address)).size !== all.length) throw new Error('MAMORU_TEAM_SAFE, MAMORU_TEAM_SAFE_BETA and MAMORU_TEAM_SAFE_FORMER name the same Safe twice')
  return all.length ? teams : null
}

/** What `teamSafesFromEnv` reads, of one Safe. */
export const teamSafeConfig = (t: Pick<TeamSafe, 'created' | 'owners' | 'threshold' | 'nonce'>): string =>
  [...t.created.owners, t.created.saltNonce].join(',') + (t.nonce ? `/${[...t.owners, t.threshold, t.nonce].join(',')}` : '')
