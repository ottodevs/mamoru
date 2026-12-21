// otto/mamoru#599: a reading that names its own limit (pool history, refreshed every 15 min) ages by it; everything else keeps the 4 minute rule.
import { describe, expect, test } from 'bun:test'
import type { Provenance } from '@mamoru/domain'
import { aged } from '../../src/api/provenance.ts'

const T0 = new Date('2026-09-26T18:00:00.000Z')
const at = (s: number) => new Date(T0.getTime() + s * 1000)
const prov = (extra: Partial<Provenance> = {}): Provenance => ({ source: 'chain_rpc', chainId: 8453, observedAt: T0.toISOString(), status: 'fresh', ...extra })

describe('aged with staleAfterS', () => {
  const view = { price: { value: '1', provenance: prov() }, swaps: { value: 2, provenance: prov({ staleAfterS: 1800 }) } }

  test('the default reading is stale after four minutes, the slower one only after its own limit', () => {
    const early = aged(view, at(10 * 60))
    expect(early.price.provenance.status).toBe('stale')
    expect(early.swaps.provenance.status).toBe('fresh')
    expect(aged(view, at(1800 + 5)).swaps.provenance.status).toBe('stale')
  })

  test('a reading already not observed is left as it is', () => {
    const v = { x: { value: null, provenance: prov({ status: 'not_observed', staleAfterS: 1800 }) } }
    expect(aged(v, at(99_999)).x.provenance.status).toBe('not_observed')
  })
})
