// otto/mamoru#617 (spec 019 ST-06, ST-07): the policy the engine decides with under what the owner chose.
import { describe, expect, test } from 'bun:test'
import { conservadorLiveV5, conservadorLiveV7, conservadorLiveV8, liveWmonUsdcMonadV6, oneAuthV4Live, v7EnginePolicy, withStrategy } from './index.ts'

const V8 = v7EnginePolicy(conservadorLiveV8)
const VAULT = { strategy: 'vault', policyId: null }

describe('withStrategy', () => {
  test('no choice is the policy itself; `vault` rides on a policy that lends its Stable bucket', () => {
    expect(withStrategy(V8, null)).toBe(V8)
    for (const p of [V8, conservadorLiveV7]) {
      const chosen = withStrategy(p, VAULT)
      expect(chosen).toEqual({ ...p, strategy: 'vault' })
      // `Engine.retune` takes it only with the session and buckets the engine started with.
      expect(chosen.session).toBe(p.session)
      expect(chosen.buckets).toBe(p.buckets)
    }
  })

  test('a policy that cannot run the choice buys nothing, never as if there were none', () => {
    for (const p of [conservadorLiveV5, oneAuthV4Live, liveWmonUsdcMonadV6]) expect(withStrategy(p, VAULT).strategy).toBe('unknown')
    expect(withStrategy(V8, 'unknown').strategy).toBe('unknown')
    expect(withStrategy(V8, { strategy: 'a-later-one', policyId: null }).strategy).toBe('unknown')
  })

  test('`policy` is that policy once the account runs it, and nothing is bought until then', () => {
    expect(withStrategy(V8, { strategy: 'policy', policyId: V8.policyId })).toBe(V8)
    expect(withStrategy(V8, { strategy: 'policy', policyId: 'conservador-live-v9' }).strategy).toBe('unknown')
    expect(withStrategy(V8, { strategy: 'policy', policyId: null }).strategy).toBe('unknown')
  })
})
