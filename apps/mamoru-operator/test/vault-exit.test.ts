import { describe, expect, test } from 'bun:test'
import { decodeFunctionData } from 'viem'
import { address, baseRegistry, erc4626Abi } from '@mamoru/registry'
import type { VaultHolding } from '../src/chain.ts'
import { planVaultExit, vaultExitCalls } from '../src/unwind.ts'

// otto/mamoru#210: what a withdrawal or a Stop takes out of the stables bucket's vaults.
const USDC = 1_000_000n
const SAFE = '0x00000000000000000000000000000000000000AA' as const
const ORDER = ['vault:waBasUSDC', 'vault:gtUSDCp']

function holding(name: string, assets: bigint, over: Partial<VaultHolding> = {}): VaultHolding {
  return { name, shares: assets * 9n, assets, maxWithdraw: assets, maxRedeem: assets * 9n, ...over }
}

describe('planVaultExit', () => {
  test('a withdrawal takes only what it needs, in order: redeem(all) for a whole vault, withdraw(assets) for a part', () => {
    const p = planVaultExit([holding('vault:gtUSDCp', 500n * USDC), holding('vault:waBasUSDC', 100n * USDC)], 300n * USDC, ORDER)
    expect(p.short).toBe(0n)
    expect(p.exits).toEqual([
      { vault: 'vault:waBasUSDC', mode: 'redeem', assets: 100n * USDC, shares: 900n * USDC, all: true },
      { vault: 'vault:gtUSDCp', mode: 'withdraw', assets: 200n * USDC, shares: 0n, all: false },
    ])
  })

  test('Stop (need null) takes every share of a vault that can pay them all', () => {
    const p = planVaultExit([holding('vault:gtUSDCp', 500n * USDC), holding('vault:waBasUSDC', 0n, { shares: 0n })], null, ORDER)
    expect(p).toEqual({ exits: [{ vault: 'vault:gtUSDCp', mode: 'redeem', assets: 500n * USDC, shares: 4_500n * USDC, all: true }], short: 0n })
  })

  test('Stop takes every share of a MetaMorpho vault, whose maxRedeem reads a rounding under the balance', () => {
    // As gtUSDCp answers on Base: nothing short, and maxRedeem 887,033,479,621 shares (almost one USDC unit) under the balance.
    const v = { name: 'vault:gtUSDCp', shares: 123_789_865_887_033_479_621n, assets: 139_374_757n, maxWithdraw: 139_374_757n, maxRedeem: 123_789_865_000_000_000_000n }
    const all = { vault: v.name, mode: 'redeem' as const, assets: v.assets, shares: v.shares, all: true }
    expect(planVaultExit([v], null, ORDER)).toEqual({ exits: [all], short: 0n })
    expect(planVaultExit([v], v.assets, ORDER)).toEqual({ exits: [all], short: 0n })
    // A large holding whose second floor takes one more share.
    const large = { ...v, shares: 2_000_000_000_003_552_397_868_561n, assets: 2_252_000_000_003n, maxWithdraw: 2_252_000_000_003n, maxRedeem: 2_000_000_000_002_664_298_401_420n }
    expect(planVaultExit([large], null, ORDER).exits[0]).toMatchObject({ all: true, shares: large.shares })
    // One unit short is short, and so is a vault that answers no maximum.
    expect(planVaultExit([{ ...v, maxWithdraw: v.assets - 1n }], null, ORDER).exits[0]).toMatchObject({ all: false })
    expect(planVaultExit([{ ...v, maxRedeem: 0n }], null, ORDER).exits).toEqual([])
    // Any other vault refuses a redeem above maxRedeem: one share under the balance is not the whole, however small.
    for (const w of [{ shares: 454_545_454n, assets: 499_999_999n }, { shares: 9n, assets: 9n }]) {
      for (const name of ['vault:waBasUSDC', 'vault:other']) expect(planVaultExit([{ ...w, name, maxWithdraw: w.assets, maxRedeem: w.shares - 1n }], null, ORDER).exits[0]?.all ?? false).toBe(false)
    }
  })

  test('review of #153: a vault short of liquidity is redeemed under its cap, never at the edge, and counted at the margin', () => {
    // maxWithdraw 120 of 500: redeem 99 % of maxRedeem, counted as 99 % of 120; the rest is short.
    const p = planVaultExit([holding('vault:gtUSDCp', 500n * USDC, { maxWithdraw: 120n * USDC, maxRedeem: 1_080n * USDC })], null, ORDER)
    // Counted at what those shares pay at the holding's rate, one unit under it.
    expect(p.exits).toEqual([{ vault: 'vault:gtUSDCp', mode: 'redeem', assets: 118_799_999n, shares: 1_069_200_000n, all: false }])
    expect(p.short).toBe(500n * USDC - 118_799_999n)
    // A part with less than 1 % of room above it is redeemed under the cap too, not withdrawn at the edge.
    const edge = planVaultExit([holding('vault:gtUSDCp', 500n * USDC, { maxWithdraw: 200n * USDC, maxRedeem: 1_800n * USDC })], 200n * USDC, ORDER)
    expect(edge.exits[0]).toMatchObject({ mode: 'redeem', shares: 1_782n * USDC, assets: 197_999_999n })
    expect(edge.short).toBe(2n * USDC + 1n)
    expect(planVaultExit([holding('vault:gtUSDCp', 500n * USDC, { maxWithdraw: 0n, maxRedeem: 0n })], 50n * USDC, ORDER)).toEqual({ exits: [], short: 50n * USDC })
  })

  test('review round 2 of #153: a 6-decimal share at 1.1 is never counted above what its redeem pays', () => {
    // 120 USDC withdrawable, price 1.1: redeem floors twice; the count must stay at or under the payout.
    const v = { name: 'vault:waBasUSDC', shares: 454_545_454n, assets: 499_999_999n, maxWithdraw: 120n * USDC, maxRedeem: 109_090_909n }
    const x = planVaultExit([v], null, ORDER).exits[0]!
    const paid = (x.shares * 11n) / 10n
    expect(x.assets <= paid).toBe(true)
  })

  test('the calls: redeem(shares, safe, safe) and withdraw(assets, safe, safe), to the vault', () => {
    const calls = vaultExitCalls(SAFE, [
      { vault: 'vault:gtUSDCp', mode: 'redeem', assets: 5n, shares: 7n, all: true },
      { vault: 'vault:waBasUSDC', mode: 'withdraw', assets: 3n, shares: 0n, all: false },
    ], baseRegistry)
    expect(calls[0]!.to).toBe(address('vault:gtUSDCp', baseRegistry))
    expect(decodeFunctionData({ abi: erc4626Abi, data: calls[0]!.data })).toEqual({ functionName: 'redeem', args: [7n, SAFE, SAFE] })
    expect(calls[1]!.to).toBe(address('vault:waBasUSDC', baseRegistry))
    expect(decodeFunctionData({ abi: erc4626Abi, data: calls[1]!.data })).toEqual({ functionName: 'withdraw', args: [3n, SAFE, SAFE] })
    expect(calls.every((c) => c.value === 0n)).toBe(true)
  })
})

describe('otto/mamoru#352: a vault the policy does not name', () => {
  test('a withdrawal the policy vaults cover never touches it; only what they cannot pay comes from it (owner-signed)', () => {
    const vaults = [holding('vault:other', 900n * USDC), holding('vault:gtUSDCp', 500n * USDC)]
    expect(planVaultExit(vaults, 300n * USDC, ['vault:gtUSDCp']).exits.map((e) => e.vault)).toEqual(['vault:gtUSDCp'])
    expect(planVaultExit(vaults, 600n * USDC, ['vault:gtUSDCp']).exits.map((e) => [e.vault, e.assets])).toEqual([
      ['vault:gtUSDCp', 500n * USDC],
      ['vault:other', 100n * USDC],
    ])
  })
})
