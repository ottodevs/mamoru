import type { Address } from '@mamoru/domain'
import type { MultiSendCall } from '@mamoru/account/safe'
import type { LivePosition } from '@mamoru/account/live'
import { entry, type Registry } from '@mamoru/registry'
import { uniswapV3 } from '@mamoru/uniswap-v3'
import { positionUsdc, type PoolPosition, type PoolPrice, type VaultHolding } from './chain.ts'

// otto/mamoru#430: the swap-back and vault-exit calls are the Stop builder's (packages/account/stop), which the Worker
// rebuilds a Stop with; re-exported here for the operator's other exits.
import { vaultExitCalls as vaultCalls } from '@mamoru/account/stop'
export { swapBackCalls, type SwapBack } from '@mamoru/account/stop'

const strip = (c: { to: Address; value: bigint; data: `0x${string}` }): MultiSendCall => ({ to: c.to, value: c.value, data: c.data })

/**
 * Withdraw order: the policy's buckets in order (stables first: the largest and cheapest to unwind, then BTC,
 * then risk), positions outside the policy pools last.
 */
export function reduceOrder(positions: PoolPosition[], bucketPools: string[]): PoolPosition[] {
  const rank = (p: PoolPosition) => {
    const i = bucketPools.indexOf(p.pool)
    return i < 0 ? bucketPools.length : i
  }
  // otto/mamoru#140 (part1 #4 / part2 #8): a position can be worth decreasing+collecting with 0 current liquidity
  // if a past decrease left tokensOwed uncollected — collect() sweeps it regardless of how much liquidity a call
  // in the same batch removes. Excluding it here left that value with no path out of the Safe.
  return positions.filter((p) => p.liquidity > 0n || p.tokensOwed0 > 0n || p.tokensOwed1 > 0n).sort((a, b) => rank(a) - rank(b) || (a.tokenId < b.tokenId ? -1 : 1))
}

/**
 * Which positions to reduce, and by how much, to free `need` raw USDC of value: whole pools in `reduceOrder`,
 * each only as far as still needed (a partial reduce is proportional over that pool's positions).
 * No rebalancing here: the next engine review restores the target mix from what is left.
 */
export function planReduce(positions: PoolPosition[], prices: Record<string, PoolPrice>, need: bigint, bucketPools: string[], registry: Registry): { pos: PoolPosition; bps: number }[] {
  const ordered = reduceOrder(positions, bucketPools)
  const pools = [...new Set(ordered.map((p) => p.pool))]
  const out: { pos: PoolPosition; bps: number }[] = []
  let remaining = need
  for (const pool of pools) {
    if (remaining <= 0n) break
    const ps = ordered.filter((p) => p.pool === pool)
    const value = ps.reduce((s, p) => s + positionUsdc(p, prices[pool]!.sqrtPriceX96, registry), 0n)
    if (value === 0n) continue
    const bps = remaining >= value ? 10_000 : Math.min(10_000, Number((remaining * 10_000n) / value) + 1)
    for (const pos of ps) out.push({ pos, bps })
    remaining -= (value * BigInt(bps)) / 10_000n
  }
  return out
}

export function closeCalls(account: Address, ps: LivePosition[], deadline: bigint, burnIt: boolean, registry: Registry): MultiSendCall[] {
  const { burn, collect, decreaseLiquidity } = uniswapV3(registry)
  return ps.flatMap((p) =>
    [
      ...(p.liquidity > 0n ? [decreaseLiquidity({ tokenId: p.tokenId, liquidity: p.liquidity, amount0Min: p.amount0Min, amount1Min: p.amount1Min, deadline })] : []),
      collect({ account, tokenId: p.tokenId }),
      ...(burnIt ? [burn(p.tokenId)] : []),
    ].map(strip),
  )
}

/** The pool a token is swapped back to USDC on: the policy's pool for it, else the first registry USDC pool that has it. */
export function routeOf(token: string, bucketPools: string[], usdcPools: string[], registry: Registry): string | undefined {
  const has = (p: string) => entry(p, registry).token0 === token || entry(p, registry).token1 === token
  return bucketPools.find(has) ?? usdcPools.find(has)
}

/**
 * otto/mamoru#210: what an owner exit takes out of the Safe's vaults. `redeem` burns `shares` (every share for a whole
 * vault, or a margin under `maxRedeem` when the vault is short of liquidity); `withdraw` takes exactly `assets` out of a
 * vault with room to spare. `assets` is the least the call pays the Safe, what the rest of the batch may count on.
 */
export type VaultExit = { vault: string; mode: 'redeem' | 'withdraw'; assets: bigint; shares: bigint; all: boolean }

/** A partial `withdraw` needs this much more liquidity than it takes (bps); with less, the exit redeems under the cap. */
const WITHDRAW_ROOM_BPS = 10_100n
/** Share of `maxRedeem` a liquidity-capped redeem takes, so a borrow landing before the owner's tx does not revert it. */
const CAPPED_REDEEM_BPS = 9_900n

/**
 * Vaults whose `redeem` does not check `maxRedeem`, each verified on chain (otto/mamoru#620). MetaMorpho floors `maxRedeem`
 * twice (shares to USDC and back), so with nothing short it still reads a rounding under the balance, for every holder.
 */
const REDEEMS_ABOVE_MAX: ReadonlySet<string> = new Set(['vault:gtUSDCp'])

/** The vault can pay the whole holding at the read block. Any other vault refuses a redeem above its `maxRedeem`. */
const paysWhole = (v: VaultHolding): boolean => v.maxWithdraw >= v.assets && (v.maxRedeem >= v.shares || (v.maxRedeem > 0n && REDEEMS_ABOVE_MAX.has(v.name)))

/**
 * otto/mamoru#210: the vault part of a withdrawal or a Stop. Vaults first (they are the stables bucket and pay out
 * without a swap), in `order` (the policy's), each only as far as still needed. `need` null: everything (Stop).
 * Review of #153: the batch is one MultiSend, so a part never sits at the edge of what the vault can pay at the
 * read block: a whole vault is `redeem(all)` only when it can pay all of it (`paysWhole`); a part is `withdraw(assets)` only with 1 %
 * of liquidity to spare; otherwise `redeem` of 99 % of `maxRedeem`, counted at what those shares pay less a unit.
 * Returns the exits and what of `need` (or of the holdings, for a Stop) the vaults cannot pay now.
 * Known limit: `maxRedeem`/`maxWithdraw` are capped at the holding, so a whole-vault redeem cannot see that the liquidity
 * is no more than it; a borrow (or the interest of the wait) then reverts the batch, nothing moves, and the next prepare
 * reads the shortfall and takes the capped path.
 */
export function planVaultExit(vaults: readonly VaultHolding[], need: bigint | null, order: readonly string[]): { exits: VaultExit[]; short: bigint } {
  const rank = (v: VaultHolding) => {
    const i = order.indexOf(v.name)
    return i < 0 ? order.length : i
  }
  const exits: VaultExit[] = []
  let remaining = need
  let short = 0n
  for (const v of [...vaults].filter((x) => x.shares > 0n).sort((a, b) => rank(a) - rank(b))) {
    if (remaining !== null && remaining <= 0n) break
    const want = remaining === null || remaining >= v.assets ? v.assets : remaining
    let exit: VaultExit | null
    if (want === v.assets && paysWhole(v)) exit = { vault: v.name, mode: 'redeem', assets: v.assets, shares: v.shares, all: true }
    else if (v.maxWithdraw * 10_000n >= want * WITHDRAW_ROOM_BPS) exit = { vault: v.name, mode: 'withdraw', assets: want, shares: 0n, all: false }
    else {
      const shares = (v.maxRedeem * CAPPED_REDEEM_BPS) / 10_000n
      // What those shares pay, from the holding's own rate and one unit under it: the vault floors the redeem again, and
      // a later call of the batch that spends this exactly must never find less (review round 2 of #153).
      const pays = (v.assets * shares) / v.shares
      const assets = pays > 1n ? pays - 1n : 0n
      exit = shares > 0n && assets > 0n ? { vault: v.name, mode: 'redeem', assets: assets < want ? assets : want, shares, all: false } : null
    }
    const paid = exit?.assets ?? 0n
    if (exit) exits.push(exit)
    short += want - paid
    if (remaining !== null) remaining -= paid
  }
  return { exits, short: remaining !== null && remaining > short ? remaining : short }
}

/** Each exit: the vault's redeem(shares) or withdraw(assets), with the Safe as receiver and owner (the Stop builder's). */
export function vaultExitCalls(account: Address, exits: readonly VaultExit[], registry: Registry): MultiSendCall[] {
  return vaultCalls(account, exits, registry)
}
