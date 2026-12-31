// otto/mamoru#553 (spec 023): who may have the automatic stop, and which one runs.
import { describe, expect, test } from 'bun:test'
import * as policy from './index.ts'
import { canonicalSettingsJson, conservadorLiveV8, conservadorLiveV9, DEFAULT_ENGINE_SETTINGS, ENGINE_SETTINGS_BOUNDS, type EngineSettings, NAMED_ACCOUNT_FLAGS, type PolicyVersion, policyHash, riskyChanges, type Stop, STRATEGY_STOP, stopChanges, stopDeclarationOf, stopReach, stopRuleOf, strategyCovers, v7EnginePolicy, validateEngineSettings, withEngineSettings, withStrategy } from './index.ts'

const V8 = v7EnginePolicy(conservadorLiveV8)
const STOP: Stop = { floorBps: 8500, multiplier: 2, reentry: 'hand' }
const withStop = (stop: unknown) => ({ ...DEFAULT_ENGINE_SETTINGS, stop }) as unknown as EngineSettings
/** The policy of an account the ops flag names. */
const engine = (p: PolicyVersion, s: EngineSettings) => withEngineSettings(p, s, { stopNamed: true })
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
    for (const p of live) expect(engine(p, DEFAULT_ENGINE_SETTINGS).stop).toBeUndefined()
  })

  test('one that admits it can be stopped: target weights, a Stable bucket to go to, pools to leave, all on one chain', () => {
    for (const p of live.filter((x) => stopDeclarationOf(x) !== 'refused' && stopDeclarationOf(x) !== undefined)) {
      expect(p.allocation).toBe('target-weights')
      expect(p.buckets.some((b) => b.id === 'stables' && b.preference > 0)).toBe(true)
      expect(p.buckets.some((b) => b.id !== 'stables' && b.pools.length > 0 && b.preference > 0)).toBe(true)
      expect(p.remoteBuckets ?? []).toEqual([])
      expect(p.hold).toBeUndefined()
    }
  })

  test('one nobody wrote down has none; only the fork twin of a live policy is that policy', () => {
    expect(stopDeclarationOf({ policyId: 'conservador-live-v99' })).toBeUndefined()
    expect(stopDeclarationOf({ policyId: 'conservador-lab-v8' })).toBe('admitted')
    expect(stopDeclarationOf({ policyId: 'conservador-lab-v9' })).toBe('refused')
    // Not by its name alone, nor by a name every object has.
    for (const policyId of ['conservador-lab-v2', 'conservador-lab-v99', 'x-lab-v8', 'constructor']) expect(stopRuleOf({ policyId }, STOP, true)).toEqual({ stop: null, off: 'strategy-unlisted' })
    const twins = Object.values(policy).filter(isPolicy).filter((p) => p.chain === 'fork' && p.policyId !== 'conservador-lab-v1' && Object.hasOwn(STRATEGY_STOP, p.policyId.replace('-lab-', '-live-')))
    expect(twins.length).toBeGreaterThan(4)
    for (const p of twins) expect(stopDeclarationOf(p)).toBe(STRATEGY_STOP[p.policyId.replace('-lab-', '-live-')]!)
  })
})

describe('which one decides, and why there is none (SP-02, SP-03, SP-04)', () => {
  const own: Stop = { floorBps: 9000, multiplier: 3, reentry: 'ema' }
  const table = { admits: 'admitted', refuses: 'refused', has: own, broken: { ...own, floorBps: 10_000 } } as const
  const of = (policyId: string, setting: unknown, strategy?: 'vault' | 'unknown', named = true) => {
    const r = stopRuleOf({ policyId, ...(strategy ? { strategy } : {}) }, setting, named, table)
    return r.stop ?? r.off
  }

  test('no setting is enough: an account the ops flag does not name has none, its strategy\'s own included, and a caller that does not ask gets none', () => {
    expect([of('admits', STOP, undefined, false), of('has', undefined, undefined, false), of('has', STOP, undefined, false)]).toEqual(['not-named', 'not-named', 'not-named'])
    // Every other reason comes first: naming the account would not turn it on.
    expect([of('admits', undefined, undefined, false), of('refuses', STOP, undefined, false), of('has', STOP, 'vault', false), of('admits', 'on', undefined, false)]).toEqual(['not-set', 'refused', 'vault', 'damaged'])
    for (const p of live) for (const s of [withStop(STOP), withStop(null)]) expect(withEngineSettings(p, s)).toEqual(withEngineSettings(p, DEFAULT_ENGINE_SETTINGS))
    expect(NAMED_ACCOUNT_FLAGS).toContain('automatic_stop')
  })

  test('the table says whether; the setting says which; without a setting, the strategy its own', () => {
    expect([of('refuses', undefined), of('refuses', STOP), of('refuses', null)]).toEqual(['refused', 'refused', 'refused'])
    expect([of('admits', undefined), of('admits', STOP), of('admits', null)]).toEqual(['not-set', STOP, 'not-set'])
    expect([of('has', undefined), of('has', STOP), of('has', null)]).toEqual([own, STOP, 'not-set'])
    expect(of('nobody-knows', STOP)).toBe('strategy-unlisted')
  })

  test('numbers that are not right are no stop, from a setting or from the strategy, and it says so', () => {
    for (const bad of [{ ...STOP, floorBps: 10_000 }, { ...STOP, multiplier: 0 }, { ...STOP, multiplier: Number.NaN }, { floorBps: 8500, multiplier: 2 }, 'on', [], 0, false, '']) expect(of('admits', bad)).toBe('damaged')
    expect(of('broken', undefined)).toBe('damaged')
    expect(of('broken', STOP)).toEqual(STOP)
  })

  test('the setting reaches the pools policy and never `70 / 30`, a Monad bucket or a sleeve', () => {
    expect(engine(V8, withStop(STOP)).stop).toEqual(STOP)
    for (const p of live) expect(engine(p, withStop(STOP)).stop).toEqual(STRATEGY_STOP[p.policyId] === 'admitted' ? STOP : undefined)
    expect(engine(conservadorLiveV9, withStop(STOP)).stop).toBeUndefined()
  })

  test("the owner's `vault` wins, in whichever order the two reach the policy: the same policy as with no setting", () => {
    const chosen = { strategy: 'vault', policyId: null }
    expect(strategyCovers(V8)).toBe(true)
    const off = withStrategy(engine(V8, DEFAULT_ENGINE_SETTINGS), chosen)
    const on = withStrategy(engine(V8, withStop(STOP)), chosen)
    expect(on).toEqual(off)
    expect('stop' in on).toBe(false)
    expect(on.session).toBe(V8.session)
    expect(on.buckets).toBe(V8.buckets)
    expect(engine(withStrategy(V8, chosen), withStop(STOP)).stop).toBeUndefined()
    expect(of('has', STOP, 'vault')).toBe('vault')
  })

  test('a choice nobody can read has no stop, in either order, and it says so', () => {
    for (const p of [withStrategy(engine(V8, withStop(STOP)), 'unknown'), engine(withStrategy(V8, 'unknown'), withStop(STOP)), withStrategy(engine(V8, withStop(STOP)), { strategy: 'newer', policyId: null })]) {
      expect(p.strategy).toBe('unknown')
      expect(p.stop).toBeUndefined()
      expect(stopRuleOf(p, STOP, true)).toEqual({ stop: null, off: 'strategy-unknown' })
    }
    expect(of('has', STOP, 'unknown')).toBe('strategy-unknown')
  })

  test('off means off: settings without it drop the one an earlier version put on the policy', () => {
    const on = engine(V8, withStop(STOP))
    for (const s of [DEFAULT_ENGINE_SETTINGS, withStop(null)]) {
      expect(engine(on, s).stop).toBeUndefined()
      expect(policyHash(engine(on, s))).toBe(policyHash(engine(V8, DEFAULT_ENGINE_SETTINGS)))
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

  test('a damaged one that got past the validator reaches no policy: it never sells', () => {
    for (const bad of [{ ...STOP, floorBps: 10_000 }, { ...STOP, multiplier: 0 }, { floorBps: 8500, multiplier: 2 }, 'on', []]) expect(engine(V8, withStop(bad)).stop).toBeUndefined()
  })

  test('settings without the key keep their canonical JSON: stored versions keep their hash', () => {
    expect(canonicalSettingsJson(DEFAULT_ENGINE_SETTINGS)).not.toContain('stop')
    expect(canonicalSettingsJson(withStop({ reentry: { decayDays: 30 }, multiplier: 2, floorBps: 8500 }))).toBe(canonicalSettingsJson(withStop({ floorBps: 8500, multiplier: 2, reentry: { decayDays: 30 } })))
  })

  test('what it reaches, as numbers: the pools at the high, where nothing is left, and the fall between two reads that breaks the floor', () => {
    expect(stopReach(STOP)).toEqual({ mostPct: 30, underPct: 15, gapPct: 47 })
    expect(stopReach({ ...STOP, floorBps: 9000, multiplier: 3 })).toEqual({ mostPct: 30, underPct: 10, gapPct: 31 })
    expect(stopReach({ ...STOP, floorBps: 5000, multiplier: 5 })).toEqual({ mostPct: 100, underPct: 50, gapPct: 19 })
  })

  test('the confirm screen names every change, because each one trades at the current price', () => {
    const of = (from: unknown, to: unknown) => riskyChanges(withStop(from), withStop(to))
    expect(of(undefined, STOP)).toHaveLength(1)
    const on = of(undefined, STOP)[0]!
    expect(on).toContain('turns on: at each read, minutes apart, or up to an hour while prices are quiet, what the pools outside the Stable bucket hold over 2 times what the account has above 85% of its high is sold (30% of the account at its high')
    expect(on).toContain('It acts at a read, not before: a fall of the pools between two reads is lost whole, and one of over 47% can go through the floor')
    expect(on).toContain('gets back in only when somebody starts its high again')
    expect(on).not.toContain('at most')
    expect(on).toContain('conservador-live-v8')
    expect(on.startsWith('for the accounts the ops flag automatic_stop names, on ')).toBe(true)
    expect(on).not.toContain('conservador-live-v9')
    expect(of(STOP, null)[0]).toContain('turns off: an account it holds in Stable buys back into the pools at the current price')
    expect(of(STOP, undefined)).toHaveLength(1)
    expect(of(STOP, { ...STOP, floorBps: 9000 })[0]).toContain('changes: at each read, minutes apart, or up to an hour while prices are quiet, what the pools outside the Stable bucket hold over 2 times what the account has above 90%')
    expect(of(STOP, { ...STOP, reentry: { decayDays: 30 } })[0]).toContain('over 30 days. The floor comes down with it, so the older the high the less it sees of a fall: 15 days after a high only half of one, and a fall that lasts or comes late can take more than 15%')
    expect(of(null, STOP)[0]).not.toContain('The floor comes down')
    for (const same of [undefined, null, STOP]) expect(of(same, same)).toEqual([])
    expect(of(undefined, null)).toEqual([])
  })

  test('starting the highs again is confirmed, and so is taking it back', () => {
    const armed = { ...STOP, rearmAt: 1_800_000_000 }
    const of = (from: unknown, to: unknown) => riskyChanges(withStop(from), withStop(to))
    expect(of(STOP, armed)).toEqual([expect.stringContaining('every high made before 2027-01-15T08:00:00.000Z starts again')])
    expect(of(armed, STOP)).toEqual([expect.stringContaining('the highs no longer start again at 2027-01-15T08:00:00.000Z')])
    expect(of(armed, { ...STOP, rearmAt: 1_800_000_060 })).toHaveLength(1)
  })

  test('no setting and `null` are the same for a strategy with none of its own, and not for one that has', () => {
    const table = { a: 'admitted', b: 'admitted', own: STOP, no: 'refused' } as const
    expect(stopChanges(undefined, null, table)).toEqual([expect.stringMatching(/ on own .* turns off/)])
    expect(stopChanges(null, undefined, table)).toEqual([expect.stringMatching(/ on own .* turns on/)])
    const both = stopChanges(undefined, { ...STOP, multiplier: 3 }, table)
    expect(both.map((x) => x.split(' the automatic stop ')).map(([who, what]) => [who!.split(' (')[0]!.split(' names, ')[1], what!.split(':')[0]])).toEqual([['on a, b', 'turns on'], ['on own', 'changes']])
  })
})
