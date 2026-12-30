import { describe, expect, test } from 'bun:test'
import { conservadorLabV10, conservadorLiveV10, V10_MIGRATES_FROM } from './policies-v10.ts'
import { conservadorLabV8, conservadorLiveV8, V8_MIGRATES_FROM } from './policies-v8.ts'
import { v7EnginePolicy } from './policies-v7.ts'
import { liveWmonUsdcMonadV6, liveWmonUsdcMonadV7, sleeveEnginePolicy } from './policies-monad.ts'
import { allFlagsOff, OPS_FLAGS, SCOPABLE_FLAGS } from './ops-flags.ts'
import { policyHash } from './instantiate.ts'
import { POLICIES } from './policies.ts'
import { v4BudgetCaps, V4_POOLS_MONAD, withActionPolicy } from './v4-grants.ts'

const rest = ({ policyId: _i, version: _v, chain: _c, ...r }: typeof conservadorLiveV8) => r

describe('conservador-live-v10 (otto/mamoru#410): v8 on MamoruActionPolicyV5', () => {
  test('nothing but the id differs from v8: same buckets, grants, caps and usage', () => {
    expect(rest(conservadorLiveV10)).toEqual(rest(conservadorLiveV8))
    expect(conservadorLiveV10.chain).toBe('base')
    expect(conservadorLabV10.chain).toBe('fork')
    // The contract is the deployment's (boot.ts), never the policy's: without one no grant can be built.
    expect(conservadorLiveV10.actionPolicy).toBeUndefined()
  })

  test('another id and hash, so its sessions are not v8\'s; not in POLICIES; v8 keeps the hash its accounts signed', () => {
    expect(new Set([conservadorLiveV10, conservadorLabV10, conservadorLiveV8, conservadorLabV8].map(policyHash)).size).toBe(4)
    expect(POLICIES[conservadorLiveV10.policyId]).toBeUndefined()
    expect(policyHash(conservadorLiveV8)).toBe('0x5a3fb51818376331ef6c0df8f439ee3936bb55c5dfce4306a20306e62a704bbc')
  })

  test('offered to v8 accounts only: an earlier one goes to v8 first, and a v10 account never back', () => {
    expect([...V10_MIGRATES_FROM].sort()).toEqual(['conservador-lab-v8', 'conservador-live-v8'])
    expect(V8_MIGRATES_FROM.has(conservadorLiveV10.policyId)).toBe(false)
  })

  test('its engine keeps v7\'s vault floor, as v8\'s', () => {
    expect(v7EnginePolicy(conservadorLiveV10).vaultMinDeposit).toBe(v7EnginePolicy(conservadorLiveV8).vaultMinDeposit!)
  })
})

describe('live-wmon-usdc-monad-v7 (otto/mamoru#410): the Monad Safe on MamoruActionPolicyV5', () => {
  test('nothing but the id and the budget differs from v6, and its engine is v6\'s', () => {
    const { budgetWindowSeconds, ...session } = liveWmonUsdcMonadV7.session
    const window = V4_POOLS_MONAD.growth.caps.budgetWindow
    expect(budgetWindowSeconds).toBe(172_800)
    expect(session.caps.find((f) => f.name === window)!.bpsOfDeposit).toBe(15_000)
    const caps = session.caps.map((f) => (f.name === window ? { ...f, bpsOfDeposit: 30_000 } : f))
    expect({ ...liveWmonUsdcMonadV7, policyId: liveWmonUsdcMonadV6.policyId, session: { ...session, caps } }).toEqual(liveWmonUsdcMonadV6)
    expect(policyHash(liveWmonUsdcMonadV7)).not.toBe(policyHash(liveWmonUsdcMonadV6))
    expect({ ...sleeveEnginePolicy(liveWmonUsdcMonadV7), policyId: liveWmonUsdcMonadV6.policyId, session: liveWmonUsdcMonadV6.session }).toEqual(sleeveEnginePolicy(liveWmonUsdcMonadV6))
    expect(POLICIES[liveWmonUsdcMonadV7.policyId]).toBeUndefined()
  })

  // contracts/action-policy/SECURITY.md "The worst day": the engine's mirror of the budget is the one the Init signs.
  test('1.5 x the cap over two days, 10 x in all; v6 keeps 3 x a day and the hash its Safes commit to', () => {
    const budget = (p: typeof liveWmonUsdcMonadV7) => withActionPolicy(p, `0x${'b5'.repeat(20)}`, [V4_POOLS_MONAD.growth], { caps: v4BudgetCaps(p, 1_000_000_000n) }).actionPolicy!.budgetsByPool
    const pool = V4_POOLS_MONAD.growth.pool
    expect(budget(liveWmonUsdcMonadV7)).toEqual({ [pool]: { windowSeconds: 172_800, in1: true, perWindow: 1_500_000_000n, total: 10_000_000_000n } })
    expect(budget(liveWmonUsdcMonadV6)).toEqual({ [pool]: { windowSeconds: 86_400, in1: true, perWindow: 3_000_000_000n, total: 10_000_000_000n } })
    expect(policyHash(liveWmonUsdcMonadV6)).toBe('0xe251bbb2ee2ac3bfaf9cd294568800262500703479c7dc0396554e43c1039f97')
  })
})

test('per_op_depth is off by default and scoped per account', () => {
  expect(allFlagsOff().per_op_depth).toBe(false)
  expect(OPS_FLAGS.per_op_depth.scopable).toBe(true)
  expect(SCOPABLE_FLAGS).toContain('per_op_depth')
})
