// otto/mamoru#326: an account pays its own network fees. The relayer may advance ETH to a Safe that runs low
// (Operator.refillReserve), because an engine without gas cannot protect the money; what it advanced is kept here in USDC
// and paid back in the owner's next withdrawal, on its own line of the summary the owner signs (the engine cannot pay
// anyone but the account). Only refills made while the account is in the `gas_payback` scope are kept, so nothing from
// before is ever charged. When in doubt the owner is not charged, and a withdrawal never waits for this.
import type { Observation } from '@mamoru/decide'
import type { Registry } from '@mamoru/registry'
import { sqrtRatioAtTick } from '@mamoru/uniswap-v3/quote'
import { inUsdc } from './chain.ts'
import type { StoredOp } from './state.ts'

/** One refill the relayer sent: what it cost it (the ETH plus the transaction's gas), and that in raw USDC at the time. */
export type GasAdvance = { at: string; wei: string; usdc: string; txHash: string }

/** Below this (raw USDC, 0.01) nothing is charged, as for the yield fee. */
export const GAS_PAYBACK_MIN = 10_000n

const uint = (v: unknown): v is string => typeof v === 'string' && /^\d+$/.test(v)

/**
 * `wei` in raw USDC as the review that asked for the refill saw the price: the lower of the pool's spot and its TWAP, so
 * a spot pushed up for one block charges nobody more. Null when the review has no price.
 */
export function advanceUsdc(wei: bigint, obs: Pick<Observation, 'ethPrice' | 'pools'>, wrapped: string, registry: Registry): bigint | null {
  const { pool, sqrtPriceX96 } = obs.ethPrice
  if (sqrtPriceX96 <= 0n) return null
  const spot = inUsdc(pool, wrapped, wei, sqrtPriceX96, registry)
  const twapTick = obs.pools.find((p) => p.name === pool)?.twapTick ?? null
  if (twapTick === null) return spot
  const twap = inUsdc(pool, wrapped, wei, sqrtRatioAtTick(twapTick), registry)
  return twap < spot ? twap : spot
}

/**
 * What the next withdrawal pays back, raw USDC: every advance less what withdrawals already paid, 0 under GAS_PAYBACK_MIN.
 * A withdrawal counts as paid from the moment it is signed until it fails (as yield-fee.ts `charged`), so the same advance
 * is never in two of them. An advance that cannot be read is left out; a payment that cannot be read stops the charge.
 */
export function gasPaybackOwed(advances: readonly GasAdvance[] | undefined, ops: readonly StoredOp[]): bigint {
  let owed = 0n
  for (const a of advances ?? []) if (uint(a?.usdc)) owed += BigInt(a.usdc)
  for (const op of ops) {
    if (op.kind !== 'transfer' || op.gasPaybackUsdc === undefined || op.state === 'failed') continue
    if (!uint(op.gasPaybackUsdc)) return 0n
    owed -= BigInt(op.gasPaybackUsdc)
  }
  return owed >= GAS_PAYBACK_MIN ? owed : 0n
}
