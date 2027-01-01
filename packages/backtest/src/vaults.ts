// otto/mamoru#623: the ERC-4626 vaults of a policy, as a run prices them. Shares grow with the vault's own share price;
// nothing here models a rate, and a price the run does not have is an error, never a guess.
import { keccak256, stringToHex, type Hex } from 'viem'
import { canonicalJson, type VaultObs } from '@mamoru/decide'
import type { PolicyVersion } from '@mamoru/policy'
import { baseRegistry, entry, type RegistryName } from '@mamoru/registry'
import { priceAt, type PricePoint } from './vault4626.ts'

/**
 * One vault over a window. `prices`: assets per share by Unix time, geometric between readings (`priceAt`). `limits`: what
 * the vault takes (`maxDeposit`) and can pay out (`liquidity`), raw assets, each reading in force until the next. Before the
 * first one, and without any, no limit is known and the run puts none.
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
    const l = m.limits?.findLast((x) => x.time <= time)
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

/** Why the prices do not cover `names` at every one of `times`; null when they do. */
export function vaultPriceGap(markets: VaultMarkets | undefined, names: readonly RegistryName[], times: readonly number[]): string | null {
  try {
    for (const t of times) vaultsAt(markets, names, t)
    return null
  } catch (e) {
    return e instanceof Error ? e.message : String(e)
  }
}

/** A price file (cli/vault-prices.ts): `{ format, vaults: { <vault>: { prices: [{ time, price }], limits?: [{ time, maxDeposit, liquidity }] } } }`, the limits as strings of raw units. */
export const VAULT_PRICES_FORMAT = 'mamoru-vault-prices-v1'
export function readVaultPrices(json: string): VaultMarkets {
  const f = JSON.parse(json) as { format?: unknown; vaults?: Record<string, { prices?: unknown; limits?: unknown }> }
  if (f.format !== VAULT_PRICES_FORMAT || !f.vaults) throw new Error(`not a ${VAULT_PRICES_FORMAT} file`)
  const out: VaultMarkets = {}
  for (const [name, v] of Object.entries(f.vaults)) {
    if (entry(name, baseRegistry).kind !== 'vault') throw new Error(`${name} is not a vault`)
    const prices = (v.prices ?? []) as PricePoint[]
    if (!Array.isArray(prices) || prices.length === 0 || prices.some((p, i) => !Number.isInteger(p.time) || !(p.price > 0) || (i > 0 && p.time <= prices[i - 1]!.time))) throw new Error(`${name}: prices must be { time, price } in time order`)
    const limits = v.limits === undefined ? undefined : limitsOf(name, v.limits)
    out[name] = { prices, ...(limits ? { limits } : {}) }
  }
  return out
}

function limitsOf(name: string, rows: unknown): NonNullable<VaultMarket['limits']> {
  const raw = (x: unknown) => typeof x === 'string' && /^\d+$/.test(x)
  const ok = Array.isArray(rows) && rows.length > 0 && rows.every((r, i) => Number.isInteger(r?.time) && raw(r.maxDeposit) && raw(r.liquidity) && (i === 0 || r.time > rows[i - 1].time))
  if (!ok) throw new Error(`${name}: limits must be { time, maxDeposit, liquidity } in time order, amounts as strings of raw units`)
  return (rows as { time: number; maxDeposit: string; liquidity: string }[]).map((r) => ({ time: r.time, maxDeposit: BigInt(r.maxDeposit), liquidity: BigInt(r.liquidity) }))
}

/** Names a price series in a result. */
export const vaultPricesHash = (m: VaultMarkets): Hex => keccak256(stringToHex(canonicalJson(m)))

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
