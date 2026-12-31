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
 * Null when it is that one. Another nonce is told as "not now" and no more, since the providers can be a block behind; the line says which,
 * and one that repeats is an operator to look at. What nobody may stop (the cancel of a recovery) and what stops Mamoru or takes the money
 * home (stop-reads.ts, return-home-reads.ts) do not ask here: a second provider that is down must not hold those.
 */
export async function nonceRefusal(c: Context<AppEnv>, at: { chainId: number; safe: Address }, nonce: unknown, what: string): Promise<Response | null> {
  const read = await readNonceTwice(c.var.chainFetch, ownerRpcUrls(c.env, at.chainId), at.chainId, at.safe)
  const now = read.kind === 'unread' ? null : read.kind === 'none' ? 0n : read.nonce
  if (now !== null && String(nonce) === now.toString()) return null
  console.error(`${what} refused: it was prepared at nonce ${String(nonce).slice(0, 40)}, the Safe on ${at.chainId} ${now === null ? 'could not be read' : `is at ${now}`}`)
  return apiError(c, 503, 'Mamoru could not read your account just now. Nothing was signed. Try again in a minute.', 'CHAIN_UNREADABLE')
}
