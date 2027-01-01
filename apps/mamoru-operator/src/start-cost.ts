import { START_COST_MAX_USDC } from '@mamoru/domain'
import { usdcForWeiAtTick } from './self-reserve.ts'

/**
 * What a new account pays for its own sign-up (otto/mamoru#667): the relayer creates the Safe, sends the activation and
 * tops its gas reserve up in ETH, and the activation the owner signs pays that back in USDC, in the same batch.
 *
 * It is a plain USDC transfer to the relayer, not a swap, because nearly everyone approves before depositing: a transfer
 * has no quote and no deadline, so it can wait armed with the approval and run when the first deposit lands. The reserve
 * swap of self-reserve.ts needs the USDC already there; a start that carries it pays only the gas here.
 *
 * Fixed when it is signed, at the WETH/USDC 30-minute TWAP (a spot moved for one block charges nobody more; no TWAP, no
 * charge). What the network fee or the price does between the signature and the deposit is Mamoru's, either way.
 */

/** Gas of creating the Safe and running its activation: ten activations of Dec 2026 used ~10.27M each. On a fork (test/e2e-start-cost.ts) a whole sign-up used 9.85M: 0.54M to create the Safe, 0.03M for its reserve, 9.29M for the activation. What it uses, not the limits it is sent with. */
export const START_GAS = 10_700_000n
/** The most gas a sign-up is charged for (the relayer's own bound for one, ACTIVATION_GAS_WEI): a fee spike is Mamoru's cost. */
export const START_GAS_MAX_WEI = 200_000_000_000_000n

/** `usdc`: what the batch pays. `reserveUsdc`: the part of it that comes back to the Safe as its ETH reserve. Both in whole cents, so the figure shown is the figure signed. */
export type StartCost = { usdc: bigint; reserveUsdc: bigint }

const CENT = 10_000n
const ceilCent = (x: bigint): bigint => ((x + CENT - 1n) / CENT) * CENT

/** `reserveWei`: what the relayer will have to add to the Safe's ETH (0 when the batch buys it). `tick`: the TWAP of a WETH/USDC pool. */
export function startCost(i: { gasPrice: bigint; reserveWei: bigint; tick: number; wethIsToken0: boolean }): StartCost {
  const used = START_GAS * i.gasPrice
  const gas = ceilCent(usdcForWeiAtTick(used < START_GAS_MAX_WEI ? used : START_GAS_MAX_WEI, i.tick, i.wethIsToken0))
  const reserve = i.reserveWei > 0n ? ceilCent(usdcForWeiAtTick(i.reserveWei, i.tick, i.wethIsToken0)) : 0n
  const usdc = gas + reserve < START_COST_MAX_USDC ? gas + reserve : START_COST_MAX_USDC
  return { usdc, reserveUsdc: usdc > gas ? usdc - gas : 0n }
}
