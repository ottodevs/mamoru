// otto/mamoru#613 (spec 018 RC-30, RC-31): how the request of one Safe of a recovery stands, in a block that is final. The operator
// that finalizes reads it itself, on the networks of the others too: a message of theirs can be lost, and never decides.
import { getAddress, isAddressEqual, type PublicClient } from 'viem'
import type { Address } from '@mamoru/domain'
import { registryFor } from '@mamoru/registry'
import { readGuardian, type GuardianClient } from '@mamoru/account/guardian'
import { isRequestFor } from '@mamoru/account/guardian/recovery'
import { askWitnesses, opinions, WITNESSES_NEEDED, type RecoveryWitnesses } from './recovery-witnesses.ts'

/** Who is asked on one network: this operator's own node there, and who else confirms it. `problem`: why nobody does, when that is not how few they are. */
export type NetReader = { client: PublicClient; witnesses: RecoveryWitnesses; problem?: string }

/** One Safe of the recovery, with what the file signed for it. */
export type AskedSafe = { chainId: number; safe: string; module: string; recoveryNonce: string }

/**
 * `recovered`: the new passkey is the one owner, whoever finalized it. `due`: its request waits and its time is over. `waits`: until
 * `executeAfter`. `not-landed`: the nonce the file signed is not used. `gone`: it was, and that request is not there: cancelled, or
 * another one took its place.
 */
export type SafeStands = { at: 'recovered' | 'due' | 'not-landed' | 'gone' } | { at: 'waits'; executeAfter: bigint }

/**
 * By this operator's own node, and by two independent providers that are more than those that say otherwise, each in the block that
 * it has as final. Throws when it is not read, or they do not agree: nothing is known then. `since` (unix seconds): a block from before it says nothing.
 */
export async function safeStands(net: NetReader, t: AskedSafe, owner: Address, scrub?: (text: string) => string, since = 0): Promise<SafeStands> {
  const own = await standsAt(net.client, t, owner, since)
  if (net.witnesses === 'none') return own
  const said = await askWitnesses(net.witnesses, (client) => standsAt(client, t, owner, since), { scrub })
  const { yes, no } = opinions(said.filter((s) => s.answer), (s) => s.answer!.at === own.at)
  if (yes.length >= WITNESSES_NEEDED && yes.length > no.length) return own
  throw new Error(`that it is ${own.at} is not confirmed by ${WITNESSES_NEEDED} independent providers (${said.map((s) => `${s.operator}: ${s.answer?.at ?? s.why}`).join(', ')})`)
}

async function standsAt(client: PublicClient, t: AskedSafe, owner: Address, since: number): Promise<SafeStands> {
  const { hash, timestamp } = await client.getBlock({ blockTag: 'finalized' })
  if (!hash) throw new Error('the finalized block has no hash')
  if (timestamp < BigInt(since)) throw new Error('the finalized block is from before what is asked')
  const c = client as unknown as GuardianClient
  const at = { blockHash: hash, requireCanonical: true }
  const r = await readGuardian({ getCode: (a) => c.getCode({ ...a, ...at }), readContract: (a) => c.readContract({ ...a, ...at }) }, getAddress(t.safe) as Address, registryFor(t.chainId), getAddress(t.module) as Address)
  if (r.kind !== 'safe') throw new Error(r.kind === 'none' ? 'the Safe reads as not deployed' : r.error)
  if (r.owners.length === 1 && r.threshold === 1n && isAddressEqual(r.owners[0]!, owner)) return { at: 'recovered' }
  if (r.recoveryNonce <= BigInt(t.recoveryNonce)) return { at: 'not-landed' }
  // The module counts one more for each request it takes, and neither a cancel nor a finalize moves it: at any other count what waits is another one.
  if (r.recoveryNonce !== BigInt(t.recoveryNonce) + 1n || !isRequestFor(r.request, owner)) return { at: 'gone' }
  return timestamp >= r.request!.executeAfter ? { at: 'due' } : { at: 'waits', executeAfter: r.request!.executeAfter }
}
