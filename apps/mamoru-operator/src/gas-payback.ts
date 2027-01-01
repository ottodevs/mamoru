// otto/mamoru#326: an account pays its own network fees. The relayer may advance ETH to a Safe that runs low
// (Operator.refillReserve), because an engine without gas cannot protect the money; what it advanced is kept here in USDC
// and paid back in the owner's next withdrawal, on its own line of the summary the owner signs (the engine cannot pay
// anyone but the account). Only refills made while the account is in the `gas_payback` scope are kept, so nothing from
// before is ever charged. When in doubt the owner is not charged, and a withdrawal never waits for this.
import type { StoredOp } from './state.ts'

/** One refill the relayer sent: the part of its cost that is charged (Operator.noteGasAdvance), and that in raw USDC then. */
export type GasAdvance = { at: string; wei: string; usdc: string; txHash: string }

/** Below this (raw USDC, 0.01) nothing is charged, as for the yield fee. */
export const GAS_PAYBACK_MIN = 10_000n
/** One withdrawal pays back at most this part of what the owner asked for; the rest stays owed. */
export const GAS_PAYBACK_MAX_BPS = 1_000n

/** `pay` is what this withdrawal pays back; `left` what stays owed after it. Raw USDC. */
export type GasPayback = { pay: bigint; advanced: bigint; paid: bigint; left: bigint; refills: number; since: string }

const uint = (v: unknown): v is string => typeof v === 'string' && /^\d+$/.test(v)

/** Recorded as failed, but nobody knows: its receipt was not read, or nothing was kept to look for it. It may have run. */
const OUTCOME_UNKNOWN = new Set(['OWNER_TX_ERROR', 'OWNER_TX_UNTRACEABLE'])

/**
 * What a withdrawal of `amount` pays back: every advance less what withdrawals already paid, at most GAS_PAYBACK_MAX_BPS
 * of the amount; null when that is under GAS_PAYBACK_MIN. A withdrawal counts as paid from the moment it is signed until
 * it is known not to have paid, so the same advance is never in two of them: a proven failure, or an unknown outcome
 * (nobody saw it land) whose Safe nonce a confirmed operation used. An advance that cannot be read is left out; a payment
 * that cannot be read stops the charge.
 */
export function gasPayback(advances: readonly GasAdvance[] | undefined, ops: readonly StoredOp[], amount: bigint): GasPayback | null {
  const kept = (advances ?? []).filter((a) => uint(a?.usdc) && typeof a.at === 'string')
  const advanced = kept.reduce((n, a) => n + BigInt(a.usdc), 0n)
  const used = new Set(ops.flatMap((op) => (op.opId.startsWith('own-') && op.state === 'confirmed' && op.safeNonce !== undefined ? [op.safeNonce] : [])))
  const unpaid = (op: StoredOp) => op.state === 'failed' && (!OUTCOME_UNKNOWN.has(op.code ?? '') || (op.safeNonce !== undefined && used.has(op.safeNonce)))
  let paid = 0n
  for (const op of ops) {
    if (op.kind !== 'transfer' || op.gasPaybackUsdc === undefined || unpaid(op)) continue
    if (!uint(op.gasPaybackUsdc)) return null
    paid += BigInt(op.gasPaybackUsdc)
  }
  const owed = advanced - paid
  const most = (amount * GAS_PAYBACK_MAX_BPS) / 10_000n
  const pay = owed < most ? owed : most
  return pay >= GAS_PAYBACK_MIN ? { pay, advanced, paid, left: owed - pay, refills: kept.length, since: kept[0]!.at } : null
}
