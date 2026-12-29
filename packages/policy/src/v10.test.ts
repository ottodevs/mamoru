import { describe, expect, test } from 'bun:test'
import { conservadorLabV10, conservadorLiveV10, V10_MIGRATES_FROM } from './policies-v10.ts'
import { conservadorLabV8, conservadorLiveV8, V8_MIGRATES_FROM } from './policies-v8.ts'
import { v7EnginePolicy } from './policies-v7.ts'
import { liveWmonUsdcMonadV6, liveWmonUsdcMonadV7, sleeveEnginePolicy } from './policies-monad.ts'
import { allFlagsOff, OPS_FLAGS, SCOPABLE_FLAGS } from './ops-flags.ts'
import { policyHash } from './instantiate.ts'
import { POLICIES } from './policies.ts'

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
  test('nothing but the id differs from v6, and its engine is v6\'s', () => {
    expect({ ...liveWmonUsdcMonadV7, policyId: liveWmonUsdcMonadV6.policyId }).toEqual(liveWmonUsdcMonadV6)
    expect(policyHash(liveWmonUsdcMonadV7)).not.toBe(policyHash(liveWmonUsdcMonadV6))
    expect({ ...sleeveEnginePolicy(liveWmonUsdcMonadV7), policyId: liveWmonUsdcMonadV6.policyId }).toEqual(sleeveEnginePolicy(liveWmonUsdcMonadV6))
    expect(POLICIES[liveWmonUsdcMonadV7.policyId]).toBeUndefined()
  })
})

test('per_op_depth is off by default and scoped per account', () => {
  expect(allFlagsOff().per_op_depth).toBe(false)
  expect(OPS_FLAGS.per_op_depth.scopable).toBe(true)
  expect(SCOPABLE_FLAGS).toContain('per_op_depth')
})
