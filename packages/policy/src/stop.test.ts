// otto/mamoru#553 (spec 021): who may have the automatic stop, and which one runs.
import { describe, expect, test } from 'bun:test'
import * as policy from './index.ts'
import { canonicalSettingsJson, conservadorLiveV8, conservadorLiveV9, DEFAULT_ENGINE_SETTINGS, ENGINE_SETTINGS_BOUNDS, type EngineSettings, type PolicyVersion, policyHash, riskyChanges, type Stop, STRATEGY_STOP, stopDeclarationOf, stopOf, strategyCovers, v7EnginePolicy, validateEngineSettings, withEngineSettings, withStrategy } from './index.ts'

const V8 = v7EnginePolicy(conservadorLiveV8)
const STOP: Stop = { floorBps: 8500, multiplier: 2, reentry: 'hand' }
const withStop = (stop: unknown) => ({ ...DEFAULT_ENGINE_SETTINGS, stop }) as unknown as EngineSettings
const isPolicy = (x: unknown): x is PolicyVersion => !!x && typeof x === 'object' && 'policyId' in x && 'buckets' in x && 'session' in x
/** Every policy the package exports that an account can run. */
const live = [...new Map(Object.values(policy).filter(isPolicy).filter((p) => p.chain !== 'fork').map((p) => [p.policyId, p])).values()]

describe('what a strategy says (SP-01)', () => {
  test('every live policy is in the table, and nothing in it is unknown', () => {
    expect(live.length).toBeGreaterThan(8)
    expect(Object.keys(STRATEGY_STOP).sort()).toEqual(['vault', ...live.map((p) => p.policyId)].sort())
  })

  test('today none has a stop of its own', () => {
    for (const d of Object.values(STRATEGY_STOP)) expect(['refused', 'admitted']).toContain(d as string)
    for (const p of live) expect(withEngineSettings(p, DEFAULT_ENGINE_SETTINGS).stop).toBeUndefined()
  })

  test('one that admits it can be stopped: target weights, a Stable bucket to go to, pools to leave, all on one chain', () => {
    for (const p of live.filter((x) => stopDeclarationOf(x) !== 'refused')) {
      expect(p.allocation).toBe('target-weights')
      expect(p.buckets.some((b) => b.id === 'stables' && b.preference > 0)).toBe(true)
      expect(p.buckets.some((b) => b.id !== 'stables' && b.pools.length > 0 && b.preference > 0)).toBe(true)
      expect(p.remoteBuckets ?? []).toEqual([])
      expect(p.hold).toBeUndefined()
    }
  })

  test('one nobody wrote down is refused; the fork twin of a live policy is that policy', () => {
    expect(stopDeclarationOf({ policyId: 'conservador-live-v99' })).toBe('refused')
    expect(stopDeclarationOf({ policyId: 'conservador-lab-v8' })).toBe('admitted')
    expect(stopDeclarationOf({ policyId: 'conservador-lab-v9' })).toBe('refused')
    // Not a name every object has.
    expect(stopDeclarationOf({ policyId: 'constructor' })).toBe('refused')
  })
})

describe('which one decides (SP-02, SP-03, SP-04)', () => {
  const own: Stop = { floorBps: 9000, multiplier: 3, reentry: 'ema' }
  const table = { admits: 'admitted', refuses: 'refused', has: own } as const
  const of = (policyId: string, setting: Stop | null | undefined, strategy?: 'vault' | 'unknown') => stopOf({ policyId, ...(strategy ? { strategy } : {}) }, setting, table)

  test('the table says whether; the setting says which; without a setting, the strategy its own', () => {
    expect([of('refuses', undefined), of('refuses', STOP), of('refuses', null)]).toEqual([null, null, null])
    expect([of('admits', undefined), of('admits', STOP), of('admits', null)]).toEqual([null, STOP, null])
    expect([of('has', undefined), of('has', STOP), of('has', null)]).toEqual([own, STOP, null])
    expect(of('nobody-knows', STOP)).toBeNull()
  })

  test('the setting reaches the pools policy and never `70 / 30`, a Monad bucket or a sleeve', () => {
    expect(withEngineSettings(V8, withStop(STOP)).stop).toEqual(STOP)
    for (const p of live) expect(withEngineSettings(p, withStop(STOP)).stop).toEqual(STRATEGY_STOP[p.policyId] === 'admitted' ? STOP : undefined)
    expect(withEngineSettings(conservadorLiveV9, withStop(STOP)).stop).toBeUndefined()
  })

  test("the owner's `vault` wins, in whichever order the two reach the policy: the same policy as with no setting", () => {
    const chosen = { strategy: 'vault', policyId: null }
    expect(strategyCovers(V8)).toBe(true)
    const off = withStrategy(withEngineSettings(V8, DEFAULT_ENGINE_SETTINGS), chosen)
    const on = withStrategy(withEngineSettings(V8, withStop(STOP)), chosen)
    expect(on).toEqual(off)
    expect('stop' in on).toBe(false)
    expect(on.session).toBe(V8.session)
    expect(on.buckets).toBe(V8.buckets)
    expect(withEngineSettings(withStrategy(V8, chosen), withStop(STOP)).stop).toBeUndefined()
  })

  test('a choice that cannot be read keeps the stop: buying nothing is no reason to stop protecting', () => {
    expect(withStrategy(withEngineSettings(V8, withStop(STOP)), 'unknown')).toMatchObject({ strategy: 'unknown', stop: STOP })
  })

  test('off means off: settings without it drop the one an earlier version put on the policy', () => {
    const on = withEngineSettings(V8, withStop(STOP))
    for (const s of [DEFAULT_ENGINE_SETTINGS, withStop(null)]) {
      expect(withEngineSettings(on, s).stop).toBeUndefined()
      expect(policyHash(withEngineSettings(on, s))).toBe(policyHash(withEngineSettings(V8, DEFAULT_ENGINE_SETTINGS)))
    }
  })
})

describe('the setting', () => {
  test('its bounds, and nothing else in it', () => {
    const B = ENGINE_SETTINGS_BOUNDS
    for (const ok of [undefined, null, STOP, { ...STOP, reentry: 'ema' }, { ...STOP, reentry: { decayDays: 30 } }, { ...STOP, rearmAt: B.pauseUntil.min }]) expect(validateEngineSettings(withStop(ok))).toEqual([])
    for (const bad of [8500, 'hand', [], {}, { ...STOP, floor: 1 }, { floorBps: 8500, multiplier: 2 }]) expect(validateEngineSettings(withStop(bad)).length).toBeGreaterThan(0)
    for (const floorBps of [B.stopFloorBps.min - 1, B.stopFloorBps.max + 1, 8500.5, '8500', null]) expect(validateEngineSettings(withStop({ ...STOP, floorBps }))).toEqual([`stop.floorBps must be a whole number from ${B.stopFloorBps.min} to ${B.stopFloorBps.max}`])
    for (const multiplier of [0, 6, 1.5, '2']) expect(validateEngineSettings(withStop({ ...STOP, multiplier }))).toEqual(['stop.multiplier must be a whole number from 1 to 5'])
    for (const reentry of [undefined, null, 'never', 30, [], {}, { decayDays: 30, x: 1 }, { decayDays: 0 }, { decayDays: 366 }]) expect(validateEngineSettings(withStop({ ...STOP, reentry }))).toHaveLength(1)
    for (const rearmAt of [0, 1.5, 'now']) expect(validateEngineSettings(withStop({ ...STOP, rearmAt }))).toHaveLength(1)
  })

  test('a damaged one that got past the validator is none: it never sells', () => {
    for (const bad of [{ ...STOP, floorBps: 10_000 }, { ...STOP, multiplier: 0 }, { floorBps: 8500, multiplier: 2 }, 'on', []]) expect(withEngineSettings(V8, withStop(bad)).stop).toBeUndefined()
  })

  test('settings without the key keep their canonical JSON: stored versions keep their hash', () => {
    expect(canonicalSettingsJson(DEFAULT_ENGINE_SETTINGS)).not.toContain('stop')
    expect(canonicalSettingsJson(withStop({ reentry: { decayDays: 30 }, multiplier: 2, floorBps: 8500 }))).toBe(canonicalSettingsJson(withStop({ floorBps: 8500, multiplier: 2, reentry: { decayDays: 30 } })))
  })

  test('the confirm screen names every change, because each one trades at the current price', () => {
    const of = (from: unknown, to: unknown) => riskyChanges(withStop(from), withStop(to))
    expect(of(undefined, STOP)).toHaveLength(1)
    expect(of(undefined, STOP)[0]).toContain('turns on: the pools outside the Stable bucket hold at most 30% of the account at its high and nothing from about 15% under it, and it gets back in only when somebody starts its high again')
    expect(of(undefined, STOP)[0]).toContain('conservador-live-v8')
    expect(of(undefined, STOP)[0]).not.toContain('conservador-live-v9')
    expect(of(STOP, null)[0]).toContain('turns off: an account it holds in Stable buys back into the pools at the current price')
    expect(of(STOP, undefined)).toHaveLength(1)
    expect(of(STOP, { ...STOP, floorBps: 9000 })[0]).toContain('changes: the pools outside the Stable bucket hold at most 20%')
    expect(of(STOP, { ...STOP, reentry: { decayDays: 30 } })[0]).toContain('over 30 days')
    expect(of(STOP, { ...STOP, rearmAt: 1_800_000_000 })).toEqual([expect.stringContaining('every high made before 2027-01-15T08:00:00.000Z starts again')])
    for (const same of [undefined, null, STOP]) expect(of(same, same)).toEqual([])
    expect(of(undefined, null)).toEqual([])
  })
})
