// otto/mamoru#613 (spec 018 RC-30, RC-31): how the request of one Safe of a recovery stands, in a block that is final. The operator
// that finalizes reads it itself, on the networks of the others too: a message of theirs can be lost, and never decides.
import { getAddress, type Hex, type PublicClient } from 'viem'
import type { Address } from '@mamoru/domain'
import { registryFor, safeAbi } from '@mamoru/registry'
import { readGuardian, type GuardianClient } from '@mamoru/account/guardian'
import { hasOwners, isRequestFor, type NewOwners } from '@mamoru/account/guardian/recovery'
import { MOST_OWNERS, type OwnerSet } from '@mamoru/account/guardian/recovery-alone'
import { askWitnesses, opinions, WITNESSES_NEEDED, type RecoveryWitnesses } from './recovery-witnesses.ts'

/** Who is asked on one network: this operator's own node there, and who else confirms it. `problem`: why nobody does, when that is not how few they are. */
export type NetReader = { client: PublicClient; witnesses: RecoveryWitnesses; problem?: string }

/** One Safe of the recovery, with what the file signed for it. */
export type AskedSafe = { chainId: number; safe: string; module: string; recoveryNonce: string }

/**
 * `recovered`: the new passkey is the one owner, or the Safe has the owners it was to have, whoever finalized it. `due`: its request waits and its time is over. `waits`: until
 * `executeAfter`. Both also when it has those owners already, for it can still be finalized over the ones of that day. `not-landed`: the nonce the file signed is not used. `gone`: it was, and that request is not there: cancelled, or
 * another one took its place. `unspent`: those owners came in another way, so it can still land. `pending`: they did too, and another request
 * waits there, that can take them away again. `early`: nor is the nonce before it, or what used that one waits still in this block, so a later one
 * that has neither can be taken back.
 */
export type SafeStands = { at: 'due' | 'gone' } | { at: 'recovered'; unspent?: true; pending?: true } | { at: 'not-landed'; early?: true } | { at: 'waits'; executeAfter: bigint }
const wordOf = (s: SafeStands): string => ('pending' in s ? `${s.at}, and another one waits` : 'unspent' in s ? `${s.at}, its nonce unspent` : 'early' in s ? `${s.at}, with one before it` : s.at)

/** It has those owners, and nothing waits there that could change them. */
export const isWhole = (s: SafeStands | null | undefined): s is Extract<SafeStands, { at: 'recovered' }> => s?.at === 'recovered' && !s.pending

/**
 * By this operator's own node, and by two independent providers that are more than those that say otherwise, each in the block that
 * it has as final. Throws when it is not read, or they do not agree: nothing is known then. `since` (unix seconds): a block from before it says nothing.
 */
export const safeStands = (net: NetReader, t: AskedSafe, to: NewOwners, scrub?: (text: string) => string, since = 0): Promise<SafeStands> =>
  agreed(net, (client) => standsAt(client, t, to, since), wordOf, scrub)

/** `word`: what two of them have to say the same of, and what is told when they do not. */
async function agreed<T>(net: NetReader, read: (client: PublicClient) => Promise<T>, word: (answer: T) => string, scrub?: (text: string) => string): Promise<T> {
  const own = await read(net.client)
  if (net.witnesses === 'none') return own
  const said = await askWitnesses(net.witnesses, read, { scrub })
  const { yes, no } = opinions(said.filter((s) => s.answer), (s) => word(s.answer!) === word(own))
  if (yes.length >= WITNESSES_NEEDED && yes.length > no.length) return own
  throw new Error(`that it is ${word(own)} is not confirmed by ${WITNESSES_NEEDED} independent providers (${said.map((s) => `${s.operator}: ${s.answer ? word(s.answer) : s.why}`).join(', ')})`)
}

/** `contracts`: those of them that have code there: a passkey's signer, or a wallet that is a contract. Not asked for more owners than a request can name. */
export type HomeOwners = OwnerSet & { contracts: Address[] }

/** RC-37: the owners that the home has, in the order it gives them, by the same rule. */
export const homeOwners = (net: NetReader, home: string, scrub?: (text: string) => string): Promise<HomeOwners> =>
  agreed(net, (client) => ownersAt(client, getAddress(home) as Address), (s) => `${s.threshold} of ${s.owners.map((o) => (s.contracts.includes(o) ? `${o} (code)` : o)).sort().join(',')}`, scrub)

/** RC-37: which of these are a contract on that network, by the same rule. */
export const contractsAt = (net: NetReader, of: readonly Address[], scrub?: (text: string) => string): Promise<Address[]> =>
  agreed(net, async (client) => {
    const { hash } = await client.getBlock({ blockTag: 'finalized' })
    if (!hash) throw new Error('the finalized block has no hash')
    return withCode(client, of, hash)
  }, (at) => at.map((o) => `${o} (code)`).join(',') || 'no contract', scrub)

/** A wallet that let a contract act for it is still that wallet's key (EIP-7702). */
const DELEGATED = '0xef0100'

async function withCode(client: PublicClient, of: readonly Address[], blockHash: Hex): Promise<Address[]> {
  const codes = await Promise.all(of.map((address) => client.getCode({ address, blockHash, requireCanonical: true })))
  return of.filter((_, i) => codes[i] && codes[i] !== '0x' && !codes[i].toLowerCase().startsWith(DELEGATED))
}

async function ownersAt(client: PublicClient, address: Address): Promise<HomeOwners> {
  const { hash: blockHash } = await client.getBlock({ blockTag: 'finalized' })
  if (!blockHash) throw new Error('the finalized block has no hash')
  const at = { address, abi: safeAbi, blockHash, requireCanonical: true } as const
  const [owners, threshold] = await Promise.all([client.readContract({ ...at, functionName: 'getOwners' }), client.readContract({ ...at, functionName: 'getThreshold' })])
  if (!owners.length || !threshold) throw new Error('those are not the owners of a Safe')
  return { owners: [...owners], threshold: Number(threshold), contracts: owners.length > MOST_OWNERS ? [] : await withCode(client, owners, blockHash) }
}

async function standsAt(client: PublicClient, t: AskedSafe, to: NewOwners, since: number): Promise<SafeStands> {
  const { hash, timestamp } = await client.getBlock({ blockTag: 'finalized' })
  if (!hash) throw new Error('the finalized block has no hash')
  if (timestamp < BigInt(since)) throw new Error('the finalized block is from before what is asked')
  const c = client as unknown as GuardianClient
  const at = { blockHash: hash, requireCanonical: true }
  const r = await readGuardian({ getCode: (a) => c.getCode({ ...a, ...at }), readContract: (a) => c.readContract({ ...a, ...at }) }, getAddress(t.safe) as Address, registryFor(t.chainId), getAddress(t.module) as Address)
  if (r.kind !== 'safe') throw new Error(r.kind === 'none' ? 'the Safe reads as not deployed' : r.error)
  const spent = r.recoveryNonce - BigInt(t.recoveryNonce)
  // The module counts one more for each request it takes, and neither a cancel nor a finalize moves it: at any other count what waits is another one.
  const its = spent === 1n && isRequestFor(r.request, to)
  if (its) return timestamp >= r.request!.executeAfter ? { at: 'due' } : { at: 'waits', executeAfter: r.request!.executeAfter }
  if (hasOwners(r, to)) return { at: 'recovered', ...(r.request ? { pending: true } : spent > 0n ? {} : { unspent: true }) }
  return spent > 0n ? { at: 'gone' } : { at: 'not-landed', ...(spent < 0n || r.request ? { early: true } : {}) }
}
