// otto/mamoru#615: the team's Safe as a guardian of an account: one Safe at one address on every network, a canonical Safe 1.4.1
// made by the canonical factory. Its address commits to how it was created: its owners, all of them needed, and a salt. What it
// must be now can be something else, because a Safe can change in place, so an environment names both, and only that is taken.
//
// There can be two at once. The one for everybody is created with two owners and shows that it sent nothing: the first thing it does
// needs both. What they sign can leave it to one of them, for a while or for good, so one that has sent anything is replaced by another.
// It can write any of its state too, so "sent nothing" is what its creation and its state show now, and no proof of its history. The one
// of beta is created by one signer and grows to two in place: the team's own trial, with accounts named one by one.
//
// This file computes the address, builds the transaction that creates it (anyone can send it: it gives nobody any power) and the
// one that adds a second signer, and reads a Safe back to say whether it is the one expected. It holds no address and nobody types
// one: an environment is configured with them (MAMORU_TEAM_SAFE and MAMORU_TEAM_SAFE_BETA), and without them the option does not exist.
import { concat, encodeAbiParameters, encodeFunctionData, encodePacked, getAddress, getContractAddress, isAddress, isAddressEqual, keccak256, pad, size, slice, stringToHex, zeroAddress, type Hex, type PublicClient } from 'viem'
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
 * The Safe created with these owners and this salt, and what it must be `now`: as it was created, unless said. With nonce 0 it is
 * expected as it was created, so anything else named with it is a mistake.
 */
export function teamSafe(creators: readonly string[], saltNonce = 0n, now: { owners: readonly string[]; nonce: bigint } = { owners: creators, nonce: 0n }, registry: Registry = baseRegistry): TeamSafe {
  const created = signers(creators)
  const owners = signers(now.owners)
  if (now.nonce === 0n && owners.join() !== created.join()) throw new Error('a Safe expected with no transaction sent has the owners it was created with')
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

/** What `readTeamSafe` asks of viem's own client, by its own types: that each read takes the hash of a block is checked where it is written. */
export type TeamSafeClient = Pick<PublicClient, 'getBlock' | 'getCode' | 'getStorageAt' | 'readContract'>

/** `block`: the one all of it was read from, and `at` that block's own time, in milliseconds: how old what it says is, however late it was asked. */
export type TeamSafeRead = { kind: 'unread'; error: string } | (({ kind: 'ok' } | { kind: 'none' } | { kind: 'other'; why: string }) & { block: bigint; at: number })

/** `2 of 2 with 1 transaction sent`. */
const shape = (threshold: bigint, owners: number, nonce: bigint) => `${threshold} of ${owners} with ${nonce} transaction${nonce === 1n ? '' : 's'} sent`

/** The code at `a` as a node said it. No code is an answer, and no answer is not. */
export function codeSaid(a: Address, code: Hex | null | undefined): Hex {
  if (code === null) throw new Error(`the code of ${a} did not come`)
  return code ?? '0x'
}

/**
 * Whether the team's Safe on this network is, in its latest block, the one this environment expects. Its address says who made it and
 * nothing of who controls it since, so everything that decides that is read, all of it from that one block: Safe 1.4.1's own code, the
 * owners named here and no other, all of them needed and with no code, not even delegated (EIP-7702), no module (one could approve without them), no guard, and the
 * standard fallback handler (the recovery module checks a contract guardian by ERC-1271, which a Safe answers only through it).
 *
 * What this cannot say: that a Safe which one key once controlled needs two people now. With a delegatecall that key could write any
 * of its storage, and what it left there (a hash approved for a later owner, a message already signed, the nonce itself) counts
 * after it grows and no getter lists it. One created with two owners can have been left to one of them the same way, by a transaction
 * that both signed, and that one can have put the nonce back to 0. So a Safe of two people is one that was created so and shows nothing
 * sent (`teamKeys`): that is what its creation and its state say now, and no proof of its history.
 *
 * The number of transactions is a tripwire and no proof of anything: the team signs a recovery off chain, so growing is the one
 * transaction a Safe of theirs has to send, and any other is one that nobody announced here and a person has to look at.
 */
export async function readTeamSafe(client: TeamSafeClient, team: Pick<TeamSafe, 'address' | 'owners' | 'threshold' | 'nonce'>, registry: Registry = baseRegistry): Promise<TeamSafeRead> {
  const safe = team.address
  try {
    const { number: block, hash, timestamp } = await client.getBlock()
    if (block === null || hash === null || typeof timestamp !== 'bigint') throw new Error('the latest block has no number, hash or time')
    const of = { block, at: Number(timestamp) * 1000 }
    const at = { blockHash: hash, requireCanonical: true } as const
    const other = (why: string): TeamSafeRead => ({ kind: 'other', why, ...of })
    const codeOf = async (a: Address) => codeSaid(a, await client.getCode({ address: a, ...at }))
    const code = await codeOf(safe)
    if (size(code) === 0) return { kind: 'none', ...of }
    if (keccak256(code) !== SAFE_PROXY_141_CODEHASH) return other('not a Safe 1.4.1')
    // A whole word or nothing: what is short or missing was not read, and is no zero either.
    const slot = async (n: Hex) => {
      const word = await client.getStorageAt({ address: safe, slot: n, ...at })
      if (!word || size(word) !== 32) throw new Error(`the storage word ${n} did not come whole`)
      return getAddress(slice(word, 12))
    }
    const asked = { address: safe, abi: safeAbi, ...at } as const
    const singleton = entry('SafeL2_141', registry)
    const [master, handler, guard, singletonCode, handlerCode] = await Promise.all([slot(pad('0x00', { size: 32 })), slot(FALLBACK_HANDLER_SLOT), slot(GUARD_STORAGE_SLOT), codeOf(singleton.address), codeOf(COMPAT_HANDLER_141)])
    if (!isAddressEqual(master, singleton.address) || keccak256(singletonCode) !== singleton.codeHash) return other('not a Safe 1.4.1')
    if (!isAddressEqual(handler, COMPAT_HANDLER_141) || keccak256(handlerCode) !== COMPAT_HANDLER_141_CODEHASH) return other('it cannot confirm signatures: another fallback handler')
    if (!isAddressEqual(guard, zeroAddress)) return other('it has a guard')
    const [owners, threshold, modules, nonce] = await Promise.all([
      client.readContract({ ...asked, functionName: 'getOwners' }),
      client.readContract({ ...asked, functionName: 'getThreshold' }),
      client.readContract({ ...asked, functionName: 'getModulesPaginated', args: [SENTINEL, 1n] }),
      client.readContract({ ...asked, functionName: 'nonce' }),
    ])
    if (owners.length !== team.owners.length || threshold !== team.threshold || nonce !== team.nonce) {
      const what = nonce > team.nonce ? 'something was sent that this configuration does not know of' : nonce < team.nonce ? 'what this configuration expects has not been done there' : 'its owners changed with no transaction of its own'
      return other(`it is ${shape(threshold, owners.length, nonce)}, and it should be ${shape(team.threshold, team.owners.length, team.nonce)}: ${what}`)
    }
    if (!team.owners.every((o) => owners.some((x) => isAddressEqual(x, o)))) return other('its owners are not the ones expected')
    if (modules[0].length) return other('it has a module on')
    const codes = await Promise.all(owners.map(codeOf))
    if (codes.some((c) => size(c) > 0)) return other('one of its owners has code, delegated accounts included')
    return { kind: 'ok', ...of }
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

/** The team's Safe among an account's guardians, or undefined. With more than one, the one that needs a single key is named, then one of before. */
export const teamOf = (teams: TeamSafes | null | undefined, guardians: readonly string[]): TeamSafe | undefined => {
  const on = guardians.flatMap((g) => teamSafeAt(teams, g) ?? [])
  return on.find((t) => teamKeys(t) === 1) ?? on.find((t) => t !== teams?.current) ?? on[0]
}

/** Everybody who can act for it or could once: the account of one of them is not guarded by it. */
export const teamPeople = (team: Pick<TeamSafe, 'created' | 'owners'>): Address[] => [...team.owners, ...team.created.owners]

/**
 * How many keys a Safe of the team needs, by its configuration. Two only for one created with two owners that is expected with nothing
 * sent: after that `readTeamSafe` cannot say who can act for it. Whether it is so now is for its reads to say (`good`): one that is not
 * needs one key as far as anybody knows.
 */
export const teamKeys = (team: Pick<TeamSafe, 'created' | 'nonce'>): 1 | 2 => (team.created.owners.length === 2 && team.nonce === 0n ? 2 : 1)

/**
 * `a` counts as a way back into an account (`guardiansThatCount`). Of the team's Safes only the one for everybody does, which needs two
 * people, and only while it is `good`: not the one of the trial, that one key controls, nor one of before. Any other guardian does.
 */
export const teamCounts = (teams: TeamSafes | null | undefined, a: string, good: (team: TeamSafe) => boolean): boolean => {
  const team = teamSafeAt(teams, a)
  return !team || (team === teams!.current && teamKeys(team) === 2 && good(team))
}

/**
 * The team's Safe an account can be offered: only one that needs two people (`teamKeys`), and it makes no difference what it is now. The one
 * of beta is for the accounts of its trial: of beta, and named one by one in /ops (`team_safe_trial`), both. Beta alone is not enough:
 * anybody can sign up there. It is decided for each account because beta and production have the same operators and the same database.
 */
export const teamSafeFor = (teams: TeamSafes | null | undefined, account: { beta: boolean; named: boolean }): TeamSafe | null => {
  if (account.beta && account.named && teams?.beta) return teams.beta
  return teams?.current && teamKeys(teams.current) === 2 ? teams.current : null
}

const [EVERYBODY, TRIAL, FORMER] = ['MAMORU_TEAM_SAFE', 'MAMORU_TEAM_SAFE_BETA', 'MAMORU_TEAM_SAFE_FORMER'] as const

/**
 * MAMORU_TEAM_SAFE, the one for everybody, created with two owners and as it was created: `<owner>,<owner>,<salt>`. Once it sends anything
 * it goes to the former ones and another salt takes its place. MAMORU_TEAM_SAFE_BETA, the one of beta, created by one signer:
 * `<owner>,<salt>`. MAMORU_TEAM_SAFE_FORMER: the ones of before, separated by `;`. One of these two that is no longer as it was created
 * says after a `/` what it must be now: `/<owner>[,<owner>],<threshold>,<nonce>`. As `bun run team:safe` prints it. One that is empty or
 * blank is not set, as a deploy may leave it, and null is none of the three set. Throws on anything else: a value with something in it
 * that cannot be read is never "none".
 */
export function teamSafesFromEnv(env: Partial<Record<string, unknown>>): TeamSafes | null {
  const parse = (name: string, raw: string): TeamSafe => {
    const [created = [], now, ...more] = raw.split('/').map((side) => side.split(',').map((x) => x.trim()))
    const numbers = [created.at(-1), ...(now ? [now.at(-2), now.at(-1)] : [])]
    if (more.length || created.length < 2 || (now && now.length < 3) || !numbers.every((n) => /^(0|[1-9][0-9]{0,29})$/.test(n ?? ''))) throw new Error(`${name} is not <owner>[,<owner>],<salt>${name === EVERYBODY ? '' : '[/<owner>[,<owner>],<threshold>,<nonce>]'}`)
    const [salt, threshold, nonce] = numbers.map((n) => BigInt(n!))
    try {
      const team = teamSafe(created.slice(0, -1), salt, now && { owners: now.slice(0, -2), nonce: nonce! })
      if (now && team.threshold !== threshold) throw new Error(`threshold ${threshold}, and each of its ${team.owners.length} owner(s) has to be needed`)
      return team
    } catch (e) {
      throw new Error(`${name}: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  const text = (name: string): string | undefined => {
    const raw = env[name]
    if (raw === undefined) return undefined
    if (typeof raw !== 'string') throw new Error(`${name} is not text`)
    return raw.trim() ? raw : undefined
  }
  const one = (name: string) => {
    const raw = text(name)
    if (raw?.includes(';')) throw new Error(`${name} takes one Safe`)
    return raw === undefined ? null : parse(name, raw)
  }
  const teams: TeamSafes = { current: one(EVERYBODY), beta: one(TRIAL), former: text(FORMER)?.split(';').map((x) => parse(FORMER, x)) ?? [] }
  if (teams.current && teams.current.created.owners.length !== 2) throw new Error(`${EVERYBODY}: only a Safe created with two owners is for every account. One created by one signer is for ${TRIAL}`)
  if (teams.current && (env[EVERYBODY] as string).includes('/')) throw new Error(`${EVERYBODY}: it is as it was created. One that has sent anything is for ${FORMER}, and another salt takes its place`)
  if (teams.beta && teams.beta.created.owners.length !== 1) throw new Error(`${TRIAL}: it is the one created by one signer. One created with two owners is for ${EVERYBODY}`)
  const all = everyTeamSafe(teams)
  if (new Set(all.map((t) => t.address)).size !== all.length) throw new Error(`${EVERYBODY}, ${TRIAL} and ${FORMER} name the same Safe twice`)
  return all.length ? teams : null
}
/** What `teamSafesFromEnv` reads, of one Safe. */
export const teamSafeConfig = (t: Pick<TeamSafe, 'created' | 'owners' | 'threshold' | 'nonce'>): string =>
  [...t.created.owners, t.created.saltNonce].join(',') + (t.nonce ? `/${[...t.owners, t.threshold, t.nonce].join(',')}` : '')

/** What the app's build takes of them (`built.ts`): each address with how many signers created it, and no signer. Throws as the servers do. */
export const teamSafesForBuild = (env: Partial<Record<string, unknown>>): string => {
  const teams = teamSafesFromEnv(env)
  return teams ? everyTeamSafe(teams).map((t) => `${t.address.toLowerCase()}:${teamKeys(t)}`).join(' ') : ''
}

/**
 * An environment's team Safes as one side tells them to another to compare: each address, with a digest of how it was created and of
 * what it must be now. Nobody's address but the Safe's is in it.
 */
export type TeamSafeIds = { current: string | null; beta: string | null; former: string[] }
const idOf = (t: TeamSafe) => `${t.address.toLowerCase()}:${keccak256(stringToHex(teamSafeConfig(t))).slice(2, 18)}`
export const teamSafeIds = (t: TeamSafes | null | undefined): TeamSafeIds => ({ current: t?.current ? idOf(t.current) : null, beta: t?.beta ? idOf(t.beta) : null, former: (t?.former ?? []).map(idOf).sort() })
