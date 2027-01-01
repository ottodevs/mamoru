import type { PolicyVersion } from '@mamoru/policy'
import { vaultFloorOf } from './allocate/index.ts'
import { capRoomOf, elsewhereOf } from './cap.ts'
import { safeSavings } from './enter/index.ts'
import { positionValue } from './rerange/index.ts'
import { savingsPending, sweepFloorOf } from './savings/index.ts'
import type { Observation } from './types.ts'
import { inSavings, opCostInSavings, volatileOf } from './value.ts'

/**
 * otto/mamoru#617 (spec 019 ST-08): the move to `100% vault` is finished. Read from what the account holds, never from
 * the reason of a hold, which names one bucket and can hide another. True when nothing the engine would still move is
 * left, with the engine's own floors: no positions outside `stables-lp` worth their exit, no volatile token worth its
 * sale, and no USDC a vault deposit would take. USDC above the account's cap is not waiting: the engine leaves it on
 * purpose. USDC a full vault cannot take is. What could not be read is never finished: with another chain unread the cap
 * leaves no room, and the engine holds USDC it will lend at the next review.
 */
export function vaultMoveDone(obs: Observation, policy: PolicyVersion): boolean {
  return policy.strategy === 'vault' && nothingLeft(obs, policy)
}

/**
 * otto/mamoru#618 (spec 020 HB-19): the change to `70 / 30` is finished: the same, but for the token it holds. What is left
 * to buy is the operator's book, which gives no `hold` once that is under the smallest buy. Whether the book was opened for
 * this choice is the operator's to say.
 */
export function holdMoveDone(obs: Observation, policy: PolicyVersion): boolean {
  return policy.hold !== undefined && policy.strategy === undefined && obs.hold === undefined && nothingLeft(obs, policy, policy.hold.token)
}

/** Nothing the engine would still move but `held`, which stays. */
function nothingLeft(obs: Observation, policy: PolicyVersion, held?: string): boolean {
  if (obs.vaultsUnread?.length || obs.harvestUnread || (obs.cap && elsewhereOf(obs) === null) || obs.deposits.some((d) => !d.safe)) return false
  const savings = policy.savingsAsset
  const worthAnOp = (value: bigint) => value * 10_000n > opCostInSavings(obs, savings) * BigInt(policy.harvest.costFactorBps)

  for (const name of new Set(policy.buckets.filter((b) => b.id !== 'stables-lp').flatMap((b) => b.pools))) {
    const pool = obs.pools.find((x) => x.name === name)
    // A pool that was not read prices nothing: its token may still be there.
    if (!pool) return false
    // Together, as `reduceOf` weighs a bucket: several small positions can be worth taking out.
    if (worthAnOp(obs.positions.filter((p) => p.pool === name).reduce((s, p) => s + positionValue(p, pool, savings), 0n))) return false
    const volatile = volatileOf(pool, savings)
    if (volatile !== held && worthAnOp(inSavings(pool, volatile, obs.balances[volatile] ?? 0n, savings))) return false
  }

  // Harvested USDC under its own floor waits for more on purpose (SAV-R2).
  const pending = savingsPending(obs, policy)
  const free = safeSavings(obs, policy) - (pending < sweepFloorOf(obs, policy) ? pending : 0n)
  const room = capRoomOf(obs, policy)
  return (room !== null && room < free ? room : free) < vaultFloorOf(obs, policy)
}
