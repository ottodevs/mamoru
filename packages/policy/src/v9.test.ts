import { describe, expect, test } from 'bun:test'
import { grantKey, grantKeyFor } from './grants.ts'
import { computeCaps, instantiateGrant, policyHash, type GrantContext } from './instantiate.ts'
import { hasManageAny, POLICIES } from './policies.ts'
import { preferenceTotal } from './policies-v6.ts'
import { conservadorLiveV7, v7EnginePolicy } from './policies-v7.ts'
import { conservadorLabV8, conservadorLiveV8, V8_MIGRATES_FROM } from './policies-v8.ts'
import { conservadorLabV9, conservadorLiveV9, V9_CHOSEN_FROM, V9_POOLS } from './policies-v9.ts'
import { strategyCovers, withStrategy } from './strategy.ts'
import { hasIncrease } from './v4-grants.ts'

const CAP = 1_000n * 1_000_000n
const PRICES = { USDT: { num: 1n, den: 1n }, cbBTC: { num: 1n, den: 100_000n }, WETH: { num: 1n, den: 3_000n } }
const HOLD = 'pool:USDC/cbBTC/500'

function ctx(): GrantContext {
  return { account: '0x00000000000000000000000000000000000000aa', sessionKey: '0x00000000000000000000000000000000000000bb', chainId: 8453, salt: `0x${'00'.repeat(32)}`, validAfter: 0, validUntil: 1, caps: computeCaps(conservadorLiveV9, CAP, PRICES) }
}
const actionsOf = (pool: string) => instantiateGrant(conservadorLiveV9, `manage-any:${pool}`, ctx()).actions
const names = (pool: string) => actionsOf(pool).map((a) => a.signature.split('(')[0]!)

describe('conservador-live-v9 (otto/mamoru#618, spec 020): 70 / 30', () => {
  test('HB-01: the weights are all Stable, every pool is at 0, and the held token is apart from them', () => {
    expect(conservadorLiveV9.buckets).toEqual([
      { id: 'stables', preference: 10_000, pools: [], vaults: ['vault:gtUSDCp', 'vault:waBasUSDC'] },
      { id: 'risk', preference: 0, pools: ['pool:WETH/USDC/3000'] },
      { id: 'btc-usdc', preference: 0, pools: [HOLD] },
      { id: 'stables-lp', preference: 0, pools: ['pool:USDC/USDT/100'], exitOptIn: true },
    ])
    expect(conservadorLiveV9.hold).toEqual({ token: 'cbBTC', pool: HOLD, shareBps: 3000 })
    expect(preferenceTotal(conservadorLiveV9)).toBe(10_000)
    expect('remoteBuckets' in conservadorLiveV9).toBe(false)
  })

  test('HB-01: no other policy holds a token; v7 and v8 keep the hash their accounts signed', () => {
    for (const p of [...Object.values(POLICIES), conservadorLiveV7, conservadorLiveV8, conservadorLabV8]) expect('hold' in p, p.policyId).toBe(false)
    // Read on main before the field existed: the hash salts the session ids, so a change here would move every live grant.
    expect(policyHash(conservadorLiveV7)).toBe('0xe717d5f1d92acea9ee21220cd0a5e30c81594bbc57c245307a383f5c7a9e95ed')
    expect(policyHash(conservadorLiveV8)).toBe('0x5a3fb51818376331ef6c0df8f439ee3936bb55c5dfce4306a20306e62a704bbc')
    expect(conservadorLabV9).toEqual({ ...conservadorLiveV9, policyId: 'conservador-lab-v9', chain: 'fork' })
  })

  test('HB-02: the hold pool swaps both ways and closes old positions; no pool can be entered', () => {
    expect(conservadorLiveV9.session.grants.map(grantKey)).toEqual(['vault-supply:vault:gtUSDCp', 'vault-supply:vault:waBasUSDC', 'manage-any:pool:WETH/USDC/3000', 'manage-any:pool:USDC/USDT/100', `manage-any:${HOLD}`])
    for (const pool of ['pool:WETH/USDC/3000', 'pool:USDC/USDT/100', HOLD]) {
      expect(names(pool).some((n) => /^(mint|increase)/i.test(n)), pool).toBe(false)
      expect(hasIncrease(conservadorLiveV9, pool), pool).toBe(false)
      for (const n of ['decreaseLiquidity', 'collect', 'burn', 'exactInputSingle']) expect(names(pool).filter((x) => x === n), `${pool} ${n}`).toHaveLength(1)
    }
    const approves = (pool: string) => actionsOf(pool).filter((a) => a.signature.startsWith('approve')).map((a) => a.target).sort()
    expect(approves(HOLD)).toEqual(['USDC', 'cbBTC'])
    // The pools being left cannot spend USDC.
    expect(approves('pool:WETH/USDC/3000')).toEqual(['WETH'])
    expect(approves('pool:USDC/USDT/100')).toEqual(['USDT'])
    for (const g of conservadorLiveV9.session.grants.filter((x) => x.pool)) expect(g.requiresActionPolicy).toBe(true)
    expect(hasManageAny(conservadorLiveV9)).toBe(true)
    expect(grantKeyFor(conservadorLiveV9, 'enter-swap', HOLD)).toBe(`manage-any:${HOLD}`)
  })

  test('HB-02: the WETH exit swaps WETH to USDC only, whatever USDC allowance the hold session left on the router', () => {
    const exit = conservadorLiveV9.session.grants.find((g) => g.pool === 'pool:WETH/USDC/3000')!
    expect(exit.actionPolicyOnly).toBeUndefined()
    const swap = exit.actions.find((a) => a.signature.startsWith('exactInputSingle'))!
    expect(swap.params.find((p) => p.field === 'tokenIn')).toMatchObject({ condition: 'EQUAL', ref: 'WETH' })
    expect(swap.params.find((p) => p.field === 'tokenOut')).toMatchObject({ condition: 'EQUAL', ref: 'USDC' })
  })

  test('HB-02: the hold pool trades at most 60 % of the cap a day and 300 % per approval', () => {
    const caps = computeCaps(conservadorLiveV9, CAP, PRICES)
    expect(caps[V9_POOLS.btc.caps.budgetWindow]).toBe((CAP * 6000n) / 10_000n)
    expect(caps[V9_POOLS.btc.caps.budgetTotal]).toBe(CAP * 3n)
  })

  test('HB-03: chosen from v7, v8 and v10 (v8 on the per-operation depth, #410) only, and never an update of an earlier version', () => {
    expect([...V9_CHOSEN_FROM].sort()).toEqual(['conservador-lab-v10', 'conservador-lab-v7', 'conservador-lab-v8', 'conservador-live-v10', 'conservador-live-v7', 'conservador-live-v8'])
    expect(V8_MIGRATES_FROM.has(conservadorLiveV9.policyId)).toBe(false)
    expect(POLICIES[conservadorLiveV9.policyId]).toBeUndefined()
  })

  test('spec 019: both strategies run on it, and its engine keeps the vault floor of v7', () => {
    expect(strategyCovers(conservadorLiveV9)).toBe(true)
    expect(withStrategy(conservadorLiveV9, { strategy: 'vault', policyId: null }).strategy).toBe('vault')
    expect(withStrategy(conservadorLiveV9, { strategy: 'policy', policyId: 'conservador-live-v9' })).toBe(conservadorLiveV9)
    expect(withStrategy(conservadorLiveV8, { strategy: 'policy', policyId: 'conservador-live-v9' }).strategy).toBe('unknown')
    expect(v7EnginePolicy(conservadorLiveV9).vaultMinDeposit).toBe(1_000_000n)
  })
})
