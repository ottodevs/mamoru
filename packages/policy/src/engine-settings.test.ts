import { describe, expect, test } from 'bun:test'
import {
  volatileExposureOf,
  bridgeStuckAfterOf,
  canonicalSettingsJson,
  DEFAULT_BRIDGE_STUCK_AFTER_MIN,
  capBaseUnits,
  DEFAULT_ENGINE_SETTINGS,
  ENGINE_SETTINGS_BOUNDS,
  ENGINE_SETTINGS_TEMPLATES,
  EXPOSURE_NOT_COVERED,
  exposureCovers,
  lazyOf,
  parseEngineSettings,
  riskyChanges,
  validateAccountCapOverride,
  validateAccountCaps,
  validateEngineSettings,
  withEngineSettings,
  type EngineSettings,
} from './engine-settings.ts'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { policyHash } from './instantiate.ts'
import { conservadorLiveV2, POLICIES } from './policies.ts'
import { conservadorLabV4, conservadorLiveV4, conservadorLiveV5 } from './policies-v4.ts'
import { conservadorLiveV6 } from './policies-v6.ts'
import { conservadorLiveV7 } from './policies-v7.ts'
import { conservadorLiveV8 } from './policies-v8.ts'
import { conservadorLiveV10 } from './policies-v10.ts'
import { liveWmonUsdcMonadV6, liveWmonUsdcMonadV7 } from './policies-monad.ts'
import { oneAuthV4Live, oneAuthV4RemoteMonad } from './one-auth-v4.ts'
import { V4_GAS_CAPS, V4_POOLS, withActionPolicy } from './v4-grants.ts'
import type { PolicyVersion } from './types.ts'

const depthOn: EngineSettings = { ...DEFAULT_ENGINE_SETTINGS, depth: { impactBps: 30, shareBps: 500, stablesImpactBps: 5 }, capUsdc: 1000 }

describe('engine settings (spec 006)', () => {
  test('every seeded template is valid', () => {
    for (const [name, s] of Object.entries(ENGINE_SETTINGS_TEMPLATES)) expect({ name, errors: validateEngineSettings(s) }).toEqual({ name, errors: [] })
  })

  test('out-of-bounds values, unknown keys and wrong types are refused', () => {
    expect(validateEngineSettings({ ...depthOn, depth: { impactBps: 0, shareBps: 500 } })).toContain('depth.impactBps must be a whole number from 1 to 500')
    expect(validateEngineSettings({ ...depthOn, depth: { impactBps: 30, shareBps: 9000 } })).toContain('depth.shareBps must be a whole number from 1 to 5000')
    expect(validateEngineSettings({ ...depthOn, capUsdc: 1.5 })).toContain('capUsdc must be a whole number from 1 to 1000000')
    expect(validateEngineSettings({ ...depthOn, extra: 1 })).toContain('unknown setting extra')
    expect(validateEngineSettings({ ...depthOn, guard: { ...depthOn.guard, enabled: 'yes' } })).toContain('guard.enabled must be true or false')
    expect(validateEngineSettings({ ...depthOn, guard: { ...depthOn.guard, btc: { fallBps: 50, volBps: 8000 } } })).toContain('guard.btc.fallBps must be a whole number from 100 to 3000')
    expect(validateEngineSettings(null)).toEqual(['settings must be an object'])
    expect(() => parseEngineSettings({})).toThrow('invalid engine settings')
  })

  test('a cap above the default needs depth sizing', () => {
    expect(validateEngineSettings({ ...DEFAULT_ENGINE_SETTINGS, capUsdc: 1000 })).toContain('capUsdc above 100 needs depth sizing')
    expect(validateEngineSettings({ ...DEFAULT_ENGINE_SETTINGS, capUsdc: 100 })).toEqual([])
  })

  test('risky changes are named; safe ones are not', () => {
    expect(riskyChanges(DEFAULT_ENGINE_SETTINGS, depthOn)).toEqual(['cap per account rises from 100 to 1000 USDC'])
    const guardOn = ENGINE_SETTINGS_TEMPLATES['lab guards (fall freeze 7%/9%)']!
    expect(riskyChanges(guardOn, DEFAULT_ENGINE_SETTINGS)).toEqual(['the fall guard turns off'])
    expect(riskyChanges(depthOn, { ...depthOn, depth: null, capUsdc: 100 })).toEqual(['depth sizing turns off'])
    expect(riskyChanges(depthOn, { ...depthOn, depth: { impactBps: 50, shareBps: 500, stablesImpactBps: 5 } })).toEqual(['entries may move the pool price more'])
    expect(riskyChanges(depthOn, { ...depthOn, capUsdc: 500 })).toEqual([])
    // Dropping the stables value loosens it to the general impact limit (30 > 5): risky. Adding one below it: not.
    expect(riskyChanges(depthOn, { ...depthOn, depth: { impactBps: 30, shareBps: 500 } })).toEqual(['stables entries may move the pool price more'])
    expect(riskyChanges({ ...depthOn, depth: { impactBps: 30, shareBps: 500 } }, depthOn)).toEqual([])
    expect(riskyChanges(DEFAULT_ENGINE_SETTINGS, guardOn)).toEqual([])
  })

  test('canonical JSON ignores key order', () => {
    const a = { capUsdc: 1000, guard: depthOn.guard, depth: depthOn.depth } as EngineSettings
    expect(canonicalSettingsJson(a)).toBe(canonicalSettingsJson(depthOn))
  })

  test('the engine policy gets depth and guards; the grants stay exactly the same', () => {
    const p = withEngineSettings(conservadorLiveV2, { ...depthOn, guard: { ...depthOn.guard, enabled: true } })
    expect(p.depth).toEqual({ maxImpactBps: 30, maxShareBps: 500, maxImpactBpsByPool: { 'pool:USDC/USDT/100': 5 } })
    expect(p.guards?.byBucket['btc-usdc']?.fallFreeze).toEqual({ fallBps: 700, volBps: 8000 })
    expect(p.guards?.byBucket.risk?.fallFreeze).toEqual({ fallBps: 900, volBps: 10_000 })
    expect(p.session).toBe(conservadorLiveV2.session)
    expect(p.policyId).toBe(conservadorLiveV2.policyId)
    expect(withEngineSettings(conservadorLiveV2, DEFAULT_ENGINE_SETTINGS)).toBe(conservadorLiveV2)
    expect(capBaseUnits(depthOn)).toBe(1_000_000_000n)
    expect(capBaseUnits(DEFAULT_ENGINE_SETTINGS)).toBeNull()
    // Off means off even when a base policy carries its own depth or guards.
    const carried = { ...conservadorLiveV2, depth: { maxImpactBps: 1, maxShareBps: 1 }, guards: { byBucket: {} } }
    const off = withEngineSettings(carried, DEFAULT_ENGINE_SETTINGS)
    expect(off.depth).toBeUndefined()
    expect(off.guards).toBeUndefined()
  })

  test('bridgeOut (#133): optional, strict, absent keeps the hash, turning it on is a risky change', () => {
    expect(validateEngineSettings({ ...DEFAULT_ENGINE_SETTINGS, bridgeOut: { enabled: true } })).toEqual([])
    expect(validateEngineSettings({ ...DEFAULT_ENGINE_SETTINGS, bridgeOut: { enabled: 'yes' } })).toContain('bridgeOut must be { enabled: true | false }')
    expect(validateEngineSettings({ ...DEFAULT_ENGINE_SETTINGS, bridgeOut: { enabled: true, extra: 1 } })).toContain('bridgeOut must be { enabled: true | false }')
    expect(validateEngineSettings({ ...DEFAULT_ENGINE_SETTINGS, bridgeOut: null })).toContain('bridgeOut must be { enabled: true | false }')
    expect(canonicalSettingsJson(DEFAULT_ENGINE_SETTINGS)).not.toContain('bridgeOut')
    expect(riskyChanges(DEFAULT_ENGINE_SETTINGS, { ...DEFAULT_ENGINE_SETTINGS, bridgeOut: { enabled: true } })).toEqual(['owners can move USDC from Ethereum to Base, and the relayer pays the Ethereum gas'])
    expect(riskyChanges({ ...DEFAULT_ENGINE_SETTINGS, bridgeOut: { enabled: true } }, DEFAULT_ENGINE_SETTINGS)).toEqual([])
  })
})

const LAZY_TEMPLATE = 'conservador-live-v2 + lazy-h24h-b100-d30'
const lazyOn = ENGINE_SETTINGS_TEMPLATES[LAZY_TEMPLATE]!
const lazyParams = { edgeBufferTicks: 100, minDwellSeconds: 1800, horizonSeconds: 86_400, lvrWeightBps: 10_000 }

/** Policy hashes on origin/main before otto/mamoru#172: no setting may move one (nobody re-signs). */
const PINNED_HASHES: Record<string, string> = {
  'conservador-v1': '0xb98c8b55215256eb21ba107ed84e8ee54cfe4658422528cebcdb91e5c9345d18',
  'conservador-lab-v1': '0xcceafbb24a2e9ef40e496a756f97d338eec76a08f4a2e4a3eb9185240339b3c2',
  'conservador-live-v1': '0xa8973212b542a232f25e09b73ef39c8496c5b5f599667f2a9236109fc6660376',
  'conservador-live-v2': '0x3b4759978007f38513d67d64d09b65957e90f9ab4d0c75afa22a1d016d939cf0',
  'lab-weth-usdc-v1': '0x7eb02363bcc36716f3558bded564e9a84ea7ee1866ed7c06ecb408f8eba5405b',
  'conservador-lab-guards-v1': '0x5a1e148c145901727b6848f9188c5a2c7bc362e4ea36fb5bf2a93e7ad9331ed2',
  'conservador-lab-geometry-v1': '0x80523980a91354ff4593b109e62d2168d2a9525ae6e1d37d9fdc7299b4d83162',
}

describe('re-range setting (otto/mamoru#172)', () => {
  test('the lazy template is the Lab candidate lazy-h24h-b100-d30, byte for byte', () => {
    const file = join(import.meta.dir, '../../../specs/004-loss-control/results/variants/test-candidates.json')
    const variant = (JSON.parse(readFileSync(file, 'utf8')) as { name: string; policy: string; overrides?: { range?: { lazy?: unknown } } }[]).find((v) => v.name === 'lazy-h24h-b100-d30')!
    expect(variant.policy).toBe('conservador-live-v2')
    // The Lab numbers, plus the live fail-closed flag (GPT-6 review): a missing estimate holds.
    expect(lazyOf(lazyOn)).toEqual({ ...(variant.overrides!.range!.lazy as object), requireCostEstimate: true } as never)
    // Everything else is today's settings.
    expect({ ...lazyOn, rerange: undefined }).toEqual({ ...DEFAULT_ENGINE_SETTINGS, rerange: undefined })
  })

  test('absent means eager, and the settings written before the knob keep their canonical JSON', () => {
    expect(DEFAULT_ENGINE_SETTINGS.rerange).toBeUndefined()
    expect(lazyOf(DEFAULT_ENGINE_SETTINGS)).toBeNull()
    expect(lazyOf({ ...DEFAULT_ENGINE_SETTINGS, rerange: { mode: 'eager', ...lazyParams } })).toBeNull()
    expect(canonicalSettingsJson(DEFAULT_ENGINE_SETTINGS)).toBe(
      '{"capUsdc":null,"depth":null,"guard":{"btc":{"fallBps":700,"volBps":8000},"enabled":false,"eth":{"fallBps":900,"volBps":10000}}}',
    )
  })

  test('bounds: every number of lazy is required and in range; eager may carry them, in range', () => {
    const at = (r: unknown) => validateEngineSettings({ ...DEFAULT_ENGINE_SETTINGS, rerange: r })
    expect(at({ mode: 'lazy', ...lazyParams })).toEqual([])
    expect(at({ mode: 'eager' })).toEqual([])
    expect(at({ mode: 'eager', ...lazyParams })).toEqual([])
    const B = ENGINE_SETTINGS_BOUNDS
    for (const k of ['edgeBufferTicks', 'minDwellSeconds', 'horizonSeconds', 'lvrWeightBps'] as const) {
      const msg = `rerange.${k} must be a whole number from ${B[k].min} to ${B[k].max}`
      expect(at({ mode: 'lazy', ...lazyParams, [k]: B[k].min })).toEqual([])
      expect(at({ mode: 'lazy', ...lazyParams, [k]: B[k].max })).toEqual([])
      expect(at({ mode: 'lazy', ...lazyParams, [k]: B[k].max + 1 })).toContain(msg)
      expect(at({ mode: 'lazy', ...lazyParams, [k]: B[k].min - 1 })).toContain(msg)
      expect(at({ mode: 'lazy', ...lazyParams, [k]: 1.5 })).toContain(msg)
      expect(at({ mode: 'lazy', ...lazyParams, [k]: undefined })).toContain(msg)
      expect(at({ mode: 'eager', [k]: B[k].max + 1 })).toContain(msg)
    }
    expect(at({ mode: 'sometimes' })).toContain("rerange.mode must be 'eager' or 'lazy'")
    expect(at({ mode: 'lazy', ...lazyParams, cooldownSeconds: 1 })).toContain('unknown rerange setting cooldownSeconds')
    expect(at(null)).toContain('rerange must be an object')
    expect(at([])).toContain('rerange must be an object')
    expect(() => parseEngineSettings({ ...DEFAULT_ENGINE_SETTINGS, rerange: { mode: 'lazy' } })).toThrow('rerange.edgeBufferTicks')
  })

  test('confirm step: turning lazy on, or making it lazier, is risky; back to eager or less lazy is not', () => {
    expect(riskyChanges(DEFAULT_ENGINE_SETTINGS, lazyOn)).toEqual(['re-ranges become lazy: an out-of-range position waits for the buffer, the dwell and the cost test, and may stay out of range'])
    expect(riskyChanges(lazyOn, DEFAULT_ENGINE_SETTINGS)).toEqual([])
    expect(riskyChanges(lazyOn, { ...lazyOn, rerange: { mode: 'eager', ...lazyParams } })).toEqual([])
    const lazier = { ...lazyOn, rerange: { mode: 'lazy' as const, edgeBufferTicks: 200, minDwellSeconds: 7200, horizonSeconds: 21_600, lvrWeightBps: 15_000 } }
    expect(riskyChanges(lazyOn, lazier)).toEqual([
      'a position must be further out of range before it is re-ranged',
      'a position waits longer out of range before it is re-ranged',
      'the cost test counts fewer hours of fees, so it lets fewer re-ranges through',
      'the cost test weighs LVR more, so it lets fewer re-ranges through',
    ])
    expect(riskyChanges(lazier, lazyOn)).toEqual([])
  })

  test('overlay: lazy sets range.lazy on a new object; session, buckets, cooldown and widths are the same', () => {
    const p = withEngineSettings(conservadorLiveV2, lazyOn)
    expect(p).not.toBe(conservadorLiveV2)
    expect(p.range.lazy).toEqual({ ...lazyParams, requireCostEstimate: true })
    expect({ ...p.range, lazy: undefined }).toEqual({ ...conservadorLiveV2.range, lazy: undefined })
    expect(p.session).toBe(conservadorLiveV2.session)
    expect(p.buckets).toBe(conservadorLiveV2.buckets)
    expect(conservadorLiveV2.range.lazy).toBeUndefined()
    // Eager, or absent, hands the account's policy back untouched; a base policy's own lazy is dropped (off means off).
    expect(withEngineSettings(conservadorLiveV2, { ...DEFAULT_ENGINE_SETTINGS, rerange: { mode: 'eager', ...lazyParams } })).toBe(conservadorLiveV2)
    const carried = withEngineSettings(conservadorLiveV2, lazyOn)
    const off = withEngineSettings(carried, DEFAULT_ENGINE_SETTINGS)
    expect('lazy' in off.range).toBe(false)
    expect(off.range).toEqual(conservadorLiveV2.range)
  })

  test('no setting changes a policy hash: every policy, every template, before and after the overlay', () => {
    expect(Object.keys(POLICIES).sort()).toEqual(Object.keys(PINNED_HASHES).sort())
    const before = Object.fromEntries(Object.entries(POLICIES).map(([k, p]) => [k, JSON.stringify(p, (_, v) => (typeof v === 'bigint' ? `${v}n` : v))]))
    for (const s of Object.values(ENGINE_SETTINGS_TEMPLATES)) for (const p of Object.values(POLICIES)) withEngineSettings(p, s)
    for (const [k, p] of Object.entries(POLICIES)) {
      expect({ k, hash: policyHash(p) as string }).toEqual({ k, hash: PINNED_HASHES[k]! })
      // Not mutated either (policyHash memoizes per object, so compare the content as well).
      expect(JSON.stringify(p, (_, v) => (typeof v === 'bigint' ? `${v}n` : v))).toBe(before[k]!)
    }
  })

  // Spec 007 (merged after this knob was written): the v4 policies are kept out of POLICIES and reach the operator as
  // `withActionPolicy(conservadorLiveV4, …)` (boot.ts deployedV4). The overlay must leave them, and what their grants
  // bind to (actionPolicy, gas policy), exactly as unchanged as the v2 family.
  test('v4 policies: no setting changes their hash, mutates them, or touches session, buckets or actionPolicy', () => {
    const deployed = withActionPolicy(conservadorLiveV4, '0x00000000000000000000000000000000000000a1', Object.values(V4_POOLS), {
      gasPolicy: { address: '0x00000000000000000000000000000000000000a2', caps: V4_GAS_CAPS },
    })
    // Hashes on origin/main 3cd720a, before this knob.
    const pinned: [PolicyVersion, string][] = [
      [conservadorLiveV4, '0xdabdedb0d116c1135a085c3f295e8d3297c37e9ae11165c172fde776e0121955'],
      [conservadorLabV4, '0x732bd7b8afa2d27805941c8f6aae0facdf57ebe2895b2e136828599f3875d429'],
      [deployed, '0x5d5041adb7a9bec244c3188c5d59776d24862d0d07735af5dc3143c9d12fcc01'],
    ]
    const json = (p: PolicyVersion) => JSON.stringify(p, (_, v) => (typeof v === 'bigint' ? `${v}n` : v))
    for (const [p, hash] of pinned) {
      const before = json(p)
      for (const s of Object.values(ENGINE_SETTINGS_TEMPLATES)) withEngineSettings(p, s)
      expect({ id: p.policyId, hash: policyHash(p) as string }).toEqual({ id: p.policyId, hash })
      expect(json(p)).toBe(before)
      const lazy = withEngineSettings(p, lazyOn)
      expect(lazy.range.lazy).toEqual({ ...lazyParams, requireCostEstimate: true })
      expect(lazy.session).toBe(p.session)
      expect(lazy.buckets).toBe(p.buckets)
      expect(lazy.actionPolicy).toBe(p.actionPolicy)
      expect(withEngineSettings(lazy, DEFAULT_ENGINE_SETTINGS).range).toEqual(p.range)
    }
  })
})

describe('per-account cap overrides (otto/mamoru#26)', () => {
  const key = '5a7e002d-0000-4000-8000-000000000001'
  test('whole USDC within the cap bounds, or null to remove; a sane account key', () => {
    expect(validateAccountCapOverride({ accountKey: key, capUsdc: 2000 })).toEqual([])
    expect(validateAccountCapOverride({ accountKey: key, capUsdc: null })).toEqual([])
    expect(validateAccountCapOverride({ accountKey: key, capUsdc: ENGINE_SETTINGS_BOUNDS.capUsdc.min })).toEqual([])
    expect(validateAccountCapOverride({ accountKey: key, capUsdc: ENGINE_SETTINGS_BOUNDS.capUsdc.max })).toEqual([])
    for (const bad of [0, -1, 1_000_001, 1.5, '2000', Number.NaN, undefined]) expect(validateAccountCapOverride({ accountKey: key, capUsdc: bad })).not.toEqual([])
    for (const bad of ['', 'a b', 'x'.repeat(129), 7, null, "k'; DROP"]) expect(validateAccountCapOverride({ accountKey: bad, capUsdc: 2000 })).not.toEqual([])
  })

  test('the payload map: lowercase keys to in-bounds numbers, nothing else', () => {
    expect(validateAccountCaps({})).toEqual([])
    expect(validateAccountCaps({ [key]: 2000, other: 5000 })).toEqual([])
    for (const bad of [null, [], 'x', { [key]: null }, { [key]: 0 }, { [key.toUpperCase()]: 2000 }, { 'a b': 5 }]) expect(validateAccountCaps(bad)).not.toEqual([])
  })
})

// otto/mamoru#195: the gas multiple of the smallest entry.
describe('minEntry.gasMultiple', () => {
  const on = { ...DEFAULT_ENGINE_SETTINGS, minEntry: { gasMultiple: 5 } }

  test('is validated: a whole number from 1 to 50, nothing else in the object', () => {
    expect(validateEngineSettings(on)).toEqual([])
    expect(validateEngineSettings({ ...on, minEntry: { gasMultiple: 0 } })).toEqual(['minEntry.gasMultiple must be a whole number from 1 to 50'])
    expect(validateEngineSettings({ ...on, minEntry: { gasMultiple: 2.5 } })).toHaveLength(1)
    expect(validateEngineSettings({ ...on, minEntry: { gasMultiple: 5, extra: 1 } })).toEqual(['minEntry must be { gasMultiple }'])
    expect(validateEngineSettings({ ...on, minEntry: null })).toEqual(['minEntry must be { gasMultiple }'])
  })

  test('reaches the policy the engine decides with; the policy grants are built from is untouched', () => {
    const p = withEngineSettings(conservadorLiveV2, on)
    expect(p.minEntryGasMultiple).toBe(5)
    expect(conservadorLiveV2.minEntryGasMultiple).toBeUndefined()
    expect(p.session).toBe(conservadorLiveV2.session)
    expect(withEngineSettings({ ...conservadorLiveV2, minEntryGasMultiple: 3 }, DEFAULT_ENGINE_SETTINGS).minEntryGasMultiple).toBeUndefined()
  })

  test('absent keeps the stored hash of every older version', () => {
    expect(canonicalSettingsJson(DEFAULT_ENGINE_SETTINGS)).not.toContain('minEntry')
  })

  test('lowering it or turning it off asks for a confirm; raising it does not', () => {
    expect(riskyChanges(on, DEFAULT_ENGINE_SETTINGS)).toContain('smaller entries go through, where gas is a larger share of what they place')
    expect(riskyChanges(on, { ...on, minEntry: { gasMultiple: 2 } })).toHaveLength(1)
    expect(riskyChanges(DEFAULT_ENGINE_SETTINGS, on)).toEqual([])
  })
})

describe('rerange.maxPerWeek (#218)', () => {
  const at = (r: unknown) => validateEngineSettings({ ...DEFAULT_ENGINE_SETTINGS, rerange: r })
  const withCap = (n: number | undefined, mode: 'eager' | 'lazy' = 'eager'): EngineSettings => ({
    ...DEFAULT_ENGINE_SETTINGS,
    rerange: mode === 'lazy' ? { mode, ...lazyParams, ...(n === undefined ? {} : { maxPerWeek: n }) } : { mode, ...(n === undefined ? {} : { maxPerWeek: n }) },
  })

  test('validation: 1..50 whole numbers, in both modes', () => {
    for (const n of [1, 3, 50]) {
      expect(at({ mode: 'eager', maxPerWeek: n })).toEqual([])
      expect(at({ mode: 'lazy', ...lazyParams, maxPerWeek: n })).toEqual([])
    }
    for (const n of [0, 51, -1, 2.5, '3', null]) expect(at({ mode: 'eager', maxPerWeek: n })).toContain('rerange.maxPerWeek must be a whole number from 1 to 50')
  })

  test('absent stays byte for byte: canonical JSON and policy are untouched', () => {
    expect(canonicalSettingsJson(withCap(undefined))).not.toContain('maxPerWeek')
    const p = withEngineSettings(conservadorLiveV2, withCap(undefined))
    expect('maxPerWeek' in p.range).toBe(false)
    expect(canonicalSettingsJson(withCap(3))).toContain('"maxPerWeek":3')
  })

  test('withEngineSettings puts it in policy.range.maxPerWeek, eager and lazy; removing it removes it', () => {
    expect(withEngineSettings(conservadorLiveV2, withCap(3)).range.maxPerWeek).toBe(3)
    expect(withEngineSettings(conservadorLiveV2, withCap(4, 'lazy')).range.maxPerWeek).toBe(4)
    const capped = { ...conservadorLiveV2, range: { ...conservadorLiveV2.range, maxPerWeek: 2 } }
    expect('maxPerWeek' in withEngineSettings(capped, DEFAULT_ENGINE_SETTINGS).range).toBe(false)
  })

  test('riskyChanges: raising or removing the cap is risky, lowering or adding one is not', () => {
    const msg = 'more re-ranges per week are allowed'
    expect(riskyChanges(withCap(3), withCap(4))).toEqual([msg])
    expect(riskyChanges(withCap(3), withCap(undefined))).toEqual([msg])
    expect(riskyChanges(withCap(3), DEFAULT_ENGINE_SETTINGS)).toEqual([msg])
    expect(riskyChanges(withCap(3), withCap(3))).toEqual([])
    expect(riskyChanges(withCap(3), withCap(2))).toEqual([])
    expect(riskyChanges(DEFAULT_ENGINE_SETTINGS, withCap(3))).toEqual([])
    expect(riskyChanges(withCap(undefined), withCap(3))).toEqual([])
  })
})

describe('lazy wait rule (Ot, 1 Nov 2026)', () => {
  const at = (r: unknown) => validateEngineSettings({ ...DEFAULT_ENGINE_SETTINGS, rerange: r })
  const wait = { edgeBufferBps: 2500, maxWaitSeconds: 21_600, costTest: 'off' as const }

  test('validation: optional keys in bounds; the wait is never shorter than the dwell; costTest veto | off', () => {
    expect(at({ mode: 'lazy', ...lazyParams, ...wait })).toEqual([])
    expect(at({ mode: 'lazy', ...lazyParams, edgeBufferBps: 10_001 })).toContain('rerange.edgeBufferBps must be a whole number from 0 to 10000')
    expect(at({ mode: 'lazy', ...lazyParams, maxWaitSeconds: 600 })).toContain('rerange.maxWaitSeconds must be a whole number from 1800 to 604800')
    expect(at({ mode: 'lazy', ...lazyParams, minDwellSeconds: 7200, maxWaitSeconds: 3600 })).toContain('rerange.maxWaitSeconds must be at least rerange.minDwellSeconds')
    expect(at({ mode: 'lazy', ...lazyParams, costTest: 'maybe' })).toContain("rerange.costTest must be 'veto' or 'off'")
  })

  test('the live version validates, and lazyOf hands the wait keys to decide (still fail closed on the veto path)', () => {
    const t: EngineSettings = { ...DEFAULT_ENGINE_SETTINGS, rerange: { mode: 'lazy', ...lazyParams, ...wait, maxPerWeek: 2 } }
    expect(validateEngineSettings(t)).toEqual([])
    expect(lazyOf(t)).toMatchObject({ edgeBufferBps: 2500, maxWaitSeconds: 21_600, costTest: 'off', requireCostEstimate: true })
  })

  test('absent keys stay out of the canonical JSON and of lazyOf', () => {
    const plain: EngineSettings = { ...DEFAULT_ENGINE_SETTINGS, rerange: { mode: 'lazy', ...lazyParams } }
    expect(canonicalSettingsJson(plain)).not.toMatch(/edgeBufferBps|maxWaitSeconds|costTest/)
    expect(Object.keys(lazyOf(plain)!)).not.toContain('costTest')
  })

  test('riskyChanges names each step towards moving sooner', () => {
    const from: EngineSettings = { ...DEFAULT_ENGINE_SETTINGS, rerange: { mode: 'lazy', ...lazyParams } }
    const to: EngineSettings = { ...DEFAULT_ENGINE_SETTINGS, rerange: { mode: 'lazy', ...lazyParams, ...wait } }
    const out = riskyChanges(from, to)
    expect(out).toContain('re-ranges no longer wait for the cost test: an out-of-range position is moved even when the next day of fees does not pay the gas')
    expect(out).toContain('a position out of range for a while is moved at any distance from the edge')
    expect(out).toContain('narrow ranges are moved closer to their edge')
    expect(riskyChanges(to, from)).toEqual([])
  })
})

// otto/mamoru#245: the deadlines after which a CCTP burn to Monad is flagged stuck.
describe('bridge.stuckAfterMin', () => {
  const on = { ...DEFAULT_ENGINE_SETTINGS, bridge: { stuckAfterMin: { sending: 40, burned: 90 } } }

  test('is validated: whole minutes from 20 to 1440 per state, nothing else in the object', () => {
    expect(validateEngineSettings(on)).toEqual([])
    expect(validateEngineSettings({ ...on, bridge: { stuckAfterMin: { sending: 5, burned: 90 } } })).toEqual(['bridge.stuckAfterMin.sending must be a whole number from 20 to 1440'])
    expect(validateEngineSettings({ ...on, bridge: { stuckAfterMin: { sending: 40, burned: 2000 } } })).toHaveLength(1)
    expect(validateEngineSettings({ ...on, bridge: { stuckAfterMin: { sending: 40 } } })).toHaveLength(1)
    for (const bad of [null, {}, { stuckAfterMin: null }, { stuckAfterMin: { sending: 40, burned: 90, minted: 1 } }, { stuckAfterMin: { sending: 40, burned: 90 }, extra: 1 }])
      expect(validateEngineSettings({ ...on, bridge: bad })).toEqual(['bridge must be { stuckAfterMin: { sending, burned } }'])
  })

  test('absent: the code defaults (sending 30, burned 45 min), and every older version keeps its hash', () => {
    expect(bridgeStuckAfterOf(DEFAULT_ENGINE_SETTINGS)).toEqual(DEFAULT_BRIDGE_STUCK_AFTER_MIN)
    expect(DEFAULT_BRIDGE_STUCK_AFTER_MIN).toEqual({ sending: 30, burned: 45 })
    expect(bridgeStuckAfterOf(on)).toEqual({ sending: 40, burned: 90 })
    expect(canonicalSettingsJson(DEFAULT_ENGINE_SETTINGS)).not.toContain('bridge')
  })

  test('a later deadline asks for a confirm; an earlier one does not', () => {
    expect(riskyChanges(DEFAULT_ENGINE_SETTINGS, on)).toEqual(['a stuck bridge to Monad is flagged and paged later'])
    expect(riskyChanges(on, DEFAULT_ENGINE_SETTINGS)).toEqual([])
  })

  test('clamped per field whatever the source: a value that is not a whole number in bounds is that field\'s default', () => {
    const of = (m: unknown) => bridgeStuckAfterOf({ ...DEFAULT_ENGINE_SETTINGS, bridge: { stuckAfterMin: m } } as never)
    expect(of({ sending: 5, burned: 90 })).toEqual({ sending: 30, burned: 90 })
    expect(of({ sending: 40, burned: 5000 })).toEqual({ sending: 40, burned: 45 })
    expect(of({ sending: Number.NaN, burned: Number.POSITIVE_INFINITY })).toEqual(DEFAULT_BRIDGE_STUCK_AFTER_MIN)
    expect(of({ sending: '40', burned: 40.5 })).toEqual(DEFAULT_BRIDGE_STUCK_AFTER_MIN)
    expect(of(null)).toEqual(DEFAULT_BRIDGE_STUCK_AFTER_MIN)
    expect(of({ sending: 20, burned: 1440 })).toEqual({ sending: 20, burned: 1440 })
  })
})

describe('exposure (otto/mamoru#552)', () => {
  const withX = (x: unknown) => ({ ...DEFAULT_ENGINE_SETTINGS, exposure: x }) as unknown as EngineSettings

  test('a whole number from 0 to 10000 and nothing else', () => {
    for (const ok of [0, 1, 6000, 10_000]) expect(validateEngineSettings(withX({ volatileBps: ok }))).toEqual([])
    for (const bad of [-1, 10_001, 6000.5, '6000', null, undefined]) expect(validateEngineSettings(withX({ volatileBps: bad }))).toEqual(['exposure.volatileBps must be a whole number from 0 to 10000'])
    for (const bad of [null, 6000, [], { volatileBps: 6000, btcBps: 0 }]) expect(validateEngineSettings(withX(bad))).toEqual(['exposure must be { volatileBps }'])
  })

  test('settings without the key keep their canonical JSON: stored versions keep their hash', () => {
    expect(canonicalSettingsJson(DEFAULT_ENGINE_SETTINGS)).not.toContain('exposure')
    expect(validateEngineSettings(DEFAULT_ENGINE_SETTINGS)).toEqual([])
  })

  test('the policy carries a share under 10000 and nothing otherwise; a damaged value is the whole weight', () => {
    expect(withEngineSettings(conservadorLiveV2, withX({ volatileBps: 6000 })).volatileExposureBps).toBe(6000)
    expect(withEngineSettings(conservadorLiveV2, withX({ volatileBps: 0 })).volatileExposureBps).toBe(0)
    expect(withEngineSettings(conservadorLiveV2, withX({ volatileBps: 10_000 })).volatileExposureBps).toBeUndefined()
    expect(withEngineSettings(conservadorLiveV2, DEFAULT_ENGINE_SETTINGS).volatileExposureBps).toBeUndefined()
    // A damaged share never reaches the engine: the version is refused whole, so the operator keeps the one it had.
    expect(() => parseEngineSettings(withX({ volatileBps: '0' }))).toThrow('exposure.volatileBps must be a whole number from 0 to 10000')
    // Whatever the settings came from: never a sale from a value the validator would refuse.
    for (const bad of [-1, 10_001, 0.5, '0', null]) expect(volatileExposureOf(withX({ volatileBps: bad }))).toBe(10_000)
    expect(volatileExposureOf(withX(null))).toBe(10_000)
    // The engine policy without the setting is the same object it was before it existed.
    expect(policyHash(withEngineSettings(conservadorLiveV2, DEFAULT_ENGINE_SETTINGS))).toBe(policyHash(withEngineSettings(conservadorLiveV2, withX({ volatileBps: 10_000 }))))
  })

  test('the confirm screen says what moves and what does not: a cut sells, the brake closes the Base pools, a rise buys back', () => {
    const notCovered = 'not covered: the Monad WMON/USDC sleeves (live-wmon-usdc-monad-v6, live-wmon-usdc-monad-v7, one-auth-v4-remote) have no Stable bucket and keep their whole WMON exposure, and a Base account\'s Monad bucket keeps its weight, so USDC can still be bridged to it; to leave Monad, exit chain 143'
    const cut = riskyChanges(DEFAULT_ENGINE_SETTINGS, withX({ volatileBps: 6000 }))
    expect(cut).toEqual(['on every policy with a Stable bucket (the Base accounts) the targets of the pool buckets outside the Stable bucket are cut to 60% of their weight; a bucket is reduced and its token sold for USDC only once it is more than 5 points over its new target (or its new weight is 0), so a small cut may sell nothing now and only makes later entries smaller', notCovered])
    expect(riskyChanges(withX({ volatileBps: 6000 }), withX({ volatileBps: 0 }))).toEqual(['on every policy with a Stable bucket (the Base accounts) every pool position outside the Stable bucket is closed, its other token sold for USDC, and no new money goes into those pools; a pool the Stable bucket itself holds (USDC/USDT, where the policy puts one there) is not closed and takes the freed weight', notCovered])
    expect(riskyChanges(withX({ volatileBps: 0 }), DEFAULT_ENGINE_SETTINGS)).toEqual(['on every policy with a Stable bucket (the Base accounts) the volatile buckets go back to 100% of their weight: USDC buys the volatile tokens at the current price', notCovered])
    expect(riskyChanges(withX({ volatileBps: 6000 }), withX({ volatileBps: 6000 }))).toEqual([])
  })

  test('the exception list is every live policy without a Stable bucket, and only those', () => {
    const live = [...Object.values(POLICIES), conservadorLiveV4, conservadorLiveV5, conservadorLiveV6, conservadorLiveV7, conservadorLiveV8, conservadorLiveV10, liveWmonUsdcMonadV6, liveWmonUsdcMonadV7, oneAuthV4Live, oneAuthV4RemoteMonad].filter((p) => p.chain !== 'fork')
    expect([...EXPOSURE_NOT_COVERED].sort()).toEqual(live.filter((p) => !exposureCovers(p)).map((p) => p.policyId).sort())
    expect(EXPOSURE_NOT_COVERED).toContain(liveWmonUsdcMonadV6.policyId)
    // Every Base policy has one: the confirm screen's "the Base accounts" holds.
    for (const p of live) if (p.chain === 'base') expect(exposureCovers(p)).toBe(true)
  })
})
