// otto/mamoru#623: the ERC-4626 vaults of a policy, as a run prices them. Shares grow with the vault's own share price;
// nothing here models a rate, and a price the run does not have is an error, never a guess.
import type { VaultObs } from '@mamoru/decide'
import type { PolicyVersion } from '@mamoru/policy'
import { baseRegistry, entry, type RegistryName } from '@mamoru/registry'
import { priceAt, type PricePoint } from './vault4626.ts'

/**
 * One vault over a window. `prices`: assets per share by Unix time, geometric between readings (`priceAt`). `limits`: what
 * the vault takes (`maxDeposit`) and can pay out (`liquidity`), raw assets, each reading in force until the next; absent, the
 * run puts no limit on it.
 */
export type VaultMarket = { prices: readonly PricePoint[]; limits?: readonly { time: number; maxDeposit: bigint; liquidity: bigint }[] }
export type VaultMarkets = Partial<Record<RegistryName, VaultMarket>>

/** A vault at one sample. `price`: raw assets of one raw share, times `unit`. */
export type VaultNow = { name: RegistryName; price: bigint; unit: bigint; roundsRedeem: boolean; maxDeposit: bigint; liquidity: bigint }

const PRICE_DIGITS = 12
const NO_LIMIT = 2n ** 128n

export function vaultsOf(policy: PolicyVersion): RegistryName[] {
  return [...new Set(policy.buckets.flatMap((b) => b.vaults ?? []))]
}

/** Every vault of `names` at `time`, in order. Throws on one without a share price there. */
export function vaultsAt(markets: VaultMarkets | undefined, names: readonly RegistryName[], time: number): VaultNow[] {
  return names.map((name) => {
    const m = markets?.[name]
    const price = m ? priceAt(m.prices, time) : null
    if (!m || price === null) throw new Error(`no share price of ${name} at ${time} (${new Date(time * 1000).toISOString()}): a policy with this vault needs SimConfig.vaults to cover the window`)
    const e = entry(name, baseRegistry)
    const decimals = e.decimals!
    const asset = entry(e.asset!, baseRegistry).decimals!
    const l = m.limits?.findLast((x) => x.time <= time) ?? m.limits?.[0]
    return {
      name,
      price: BigInt(Math.round(price * 10 ** PRICE_DIGITS)),
      unit: 10n ** BigInt(PRICE_DIGITS + decimals - asset),
      // MetaMorpho answers maxRedeem as the shares of the assets it pays, rounded down, so it is always just under the
      // holding (and `vaultRedeemOf` then asks for 99 % of it). The Aave wrapper, with the asset's decimals, answers the holding.
      roundsRedeem: decimals > asset,
      maxDeposit: l?.maxDeposit ?? NO_LIMIT,
      liquidity: l?.liquidity ?? NO_LIMIT,
    }
  })
}

/** Both rounded down, as the vaults do on a deposit and on a redeem. */
export const assetsOf = (v: VaultNow, shares: bigint): bigint => (shares * v.price) / v.unit
export const sharesOf = (v: VaultNow, assets: bigint): bigint => (assets * v.unit) / v.price

/** The vault as the engine reads it for an account that holds `shares`. */
export function vaultObs(v: VaultNow, shares: bigint): VaultObs {
  const assets = assetsOf(v, shares)
  const maxWithdraw = assets < v.liquidity ? assets : v.liquidity
  const maxRedeem = v.roundsRedeem || maxWithdraw < assets ? sharesOf(v, maxWithdraw) : shares
  return { name: v.name, shares, assets, maxWithdraw, maxDeposit: v.maxDeposit, maxRedeem }
}
