import type { Context } from 'hono'
import type { Address } from '@mamoru/domain'
import type { AppEnv } from '../context.ts'
import { apiError } from '../errors.ts'
import { ownerRpcUrls, readNonceTwice } from './safe-owners.ts'

/**
 * otto/mamoru#670: an approval is passed on to sign only when it spends the nonce its Safe is at now, as two providers of that network say
 * (0 where there is no Safe yet). One of a later nonce would still be good after what runs before it, so an operator that kept it could bring
 * back a signer, a recovery method or Mamoru's own permissions once they were taken off.
 *
 * Null when it is that one. What nobody may stop (the cancel of a recovery) and what stops Mamoru or takes the money
 * home (stop-reads.ts, return-home-reads.ts) do not ask here: a second provider that is down must not hold those.
 */
export async function nonceRefusal(c: Context<AppEnv>, at: { chainId: number; safe: Address }, nonce: unknown, what: string): Promise<Response | null> {
  const now = await nonceTwice(c, at)
  if (now === null) {
    console.error(`${what} held: the nonce of the Safe on ${at.chainId} could not be read`)
    return apiError(c, 503, NOTHING_CHANGED, 'CHAIN_UNREADABLE')
  }
  return String(nonce) === now.toString() ? null : anotherNonce(c, what, nonce, now)
}

/** The nonce that `at` is at, as two providers say it; of a Safe that is not there yet, the first. Null: not read. */
export async function nonceTwice(c: Context<AppEnv>, at: { chainId: number; safe: Address }): Promise<bigint | null> {
  const read = await readNonceTwice(c.var.chainFetch, ownerRpcUrls(c.env, at.chainId), at.chainId, at.safe)
  return read.kind === 'unread' ? null : read.kind === 'none' ? 0n : read.nonce
}

/** The answer to what was not read, before an approval or after one: nobody knows here whether the person signed already. */
export const NOTHING_CHANGED = 'Mamoru could not read your account just now. Nothing was changed. Try again in a minute.'

/** What an operator prepared is not at the nonce that its Safe is at. The providers can be a block behind, so the person tries again; an operator that does it twice is one to look at. */
export function anotherNonce(c: Context<AppEnv>, what: string, nonce: unknown, now: bigint): Response {
  console.error(`[alert] ${what} refused: the operator prepared nonce ${String(nonce).slice(0, 40)}, the Safe is at ${now}`)
  return apiError(c, 502, 'Mamoru could not confirm what you are about to approve. Nothing was changed. Try again in a minute.', 'BUILD_MISMATCH')
}
