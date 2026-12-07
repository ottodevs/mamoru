// otto/mamoru#569, spec 016: the backoff registry's schedule, outcomes, episodes and re-arm (T-S*, T-O*, T-E*, T-R*),
// and a property test over random sequences (T-P1: invariants I4, I5, I6).
import { describe, expect, test } from 'bun:test'
import type { Origin } from '@mamoru/decide'
import { BackoffRegistry, chooseWithBackoff, fingerprintOf, outcomeClassOf, PAGE_AFTER, PAGE_AGE_S, QUIET_S, ROUTINE_MAX_S, SAFETY_MAX_S, waitAfter, type BackoffEvent, type Outcome } from './op-backoff.ts'

const MIN = 60n
const T0 = 1_800_000_000n
const HARVEST = 'harvest|harvest|pool:A/B/500#7'
const REDUCE = 'drain|reduce|pool:A/B/500#7'

let ids = 0
const fail = (key: string, origin: Origin, code: string, tokenId: string | null = '7'): Outcome => ({ opId: `op-${++ids}`, key, origin, pool: 'pool:A/B/500', tokenId, grant: 'manage-any:pool:A/B/500', success: false, code, detail: `${code} detail` })
const ok = (key: string, origin: Origin): Outcome => ({ opId: `op-${++ids}`, key, origin, pool: 'pool:A/B/500', tokenId: '7', grant: 'manage-any:pool:A/B/500', success: true })

describe('schedule (OBK-S1, OBK-S2)', () => {
  test('T-S1 routine: 10, 20, 40, 80, 160, 320, then 360 min; a divergence goes to the cap at once', () => {
    expect([1, 2, 3, 4, 5, 6, 7, 30].map((n) => waitAfter('routine', n) / MIN)).toEqual([10n, 20n, 40n, 80n, 160n, 320n, 360n, 360n])
    expect(waitAfter('routine', 1, true)).toBe(ROUTINE_MAX_S)
  })
  test('T-S2 (r5) safety: no clock wait; its pace is the 25-min turn of chooseWithBackoff', () => {
    expect([1, 2, 3, 7, 40].map((n) => waitAfter('safety', n))).toEqual([0n, 0n, 0n, 0n, 0n])
  })
})

describe('outcomes (OBK-O1, OBK-O2)', () => {
  test('code classes; an unknown code is a verdict', () => {
    expect(outcomeClassOf('OBS_RPC_UNAVAILABLE')).toBe('transport')
    expect(outcomeClassOf('GAS_PRICE_OVER_CAP')).toBe('wait')
    expect(outcomeClassOf('SESSION_EXPIRED')).toBe('wait')
    expect(outcomeClassOf('EHG_COLLECT_DIVERGENCE')).toBe('divergence')
    expect(outcomeClassOf('EHG_SIM_DELTA_MISMATCH')).toBe('verdict')
    expect(outcomeClassOf('SOMETHING_NEW')).toBe('verdict')
  })

  test('T-O1 transport changes nothing; a wait counts without paging; one opId counts once', () => {
    const r = new BackoffRegistry()
    expect(r.note(fail(HARVEST, 'harvest', 'OBS_RPC_UNAVAILABLE'), T0, 'fp')).toBe(false)
    expect(r.get(HARVEST)).toBeUndefined()
    const o = fail(HARVEST, 'harvest', 'GAS_PRICE_OVER_CAP')
    r.note(o, T0, 'fp')
    r.note(o, T0, 'fp')
    for (let i = 0; i < 4; i++) r.note(fail(HARVEST, 'harvest', 'GAS_PRICE_OVER_CAP'), T0 + BigInt(i), 'fp')
    expect(r.get(HARVEST)).toMatchObject({ count: 5, verdicts: 0, paged: false })
    expect(r.takeEvents()).toEqual([])
    expect(r.blocked(T0 + 4n).has(HARVEST)).toBe(true)
  })
})

describe('episodes and pages (OBK-E1..E3)', () => {
  test(`T-E1 a routine key pages at its ${PAGE_AFTER.routine}rd verdict, a safety key at its ${PAGE_AFTER.safety}nd, once`, () => {
    const r = new BackoffRegistry()
    r.note(fail(HARVEST, 'harvest', 'EHG_SIM_DELTA_MISMATCH'), T0, 'fp')
    r.note(fail(HARVEST, 'harvest', 'EHG_SIM_DELTA_MISMATCH'), T0 + 10n * MIN, 'fp')
    expect(r.takeEvents()).toEqual([])
    r.note(fail(HARVEST, 'harvest', 'EHG_SIM_DELTA_MISMATCH'), T0 + 30n * MIN, 'fp')
    expect(r.takeEvents().map((e) => e.type)).toEqual(['page'])
    for (let i = 4; i < 20; i++) r.note(fail(HARVEST, 'harvest', 'EHG_SIM_REVERT'), T0 + BigInt(i) * 3_600n, 'fp')
    expect(r.takeEvents()).toEqual([])
    r.note(fail(REDUCE, 'drain', 'EHG_SIM_REVERT'), T0, 'fp')
    expect(r.takeEvents()).toEqual([])
    expect(r.blocked(T0).has(REDUCE)).toBe(false)
    r.note(fail(REDUCE, 'drain', 'EHG_SIM_REVERT'), T0 + 15n * MIN, 'fp')
    expect(r.takeEvents().map((e) => [e.type, e.entry.key])).toEqual([['page', REDUCE]])
  })

  test('a divergence pages at once and waits the cap', () => {
    const r = new BackoffRegistry()
    r.note(fail(HARVEST, 'harvest', 'EHG_COLLECT_DIVERGENCE'), T0, 'fp')
    expect(r.takeEvents().map((e) => e.type)).toEqual(['page'])
    expect(r.get(HARVEST)!.nextAt).toBe(T0 + ROUTINE_MAX_S)
  })

  test('T-E2 (finding R4-2) revert x3, a gas wait, revert x3: one episode, one page', () => {
    const r = new BackoffRegistry()
    const codes = ['EHG_SIM_REVERT', 'EHG_SIM_REVERT', 'EHG_SIM_REVERT', 'GAS_PRICE_OVER_CAP', 'EHG_SIM_REVERT', 'EHG_SIM_REVERT', 'EHG_SIM_REVERT']
    const pages = codes.flatMap((c, i) => (r.note(fail(REDUCE, 'drain', c), T0 + BigInt(i) * 15n * MIN, 'fp'), r.takeEvents())).filter((e) => e.type === 'page')
    expect(pages).toHaveLength(1)
    expect(r.get(REDUCE)!.since).toBe(T0)
  })

  test('T-E3 success after a page resolves once; success with no page is silent; quiet closes; a new episode pages again', () => {
    const r = new BackoffRegistry()
    r.note(fail(HARVEST, 'harvest', 'EHG_SIM_REVERT'), T0, 'fp')
    r.note(ok(HARVEST, 'harvest'), T0 + MIN, 'fp')
    expect(r.takeEvents()).toEqual([])
    expect(r.get(HARVEST)).toBeUndefined()
    for (let i = 0; i < 3; i++) r.note(fail(HARVEST, 'harvest', 'EHG_SIM_REVERT'), T0 + BigInt(i) * 3_600n, 'fp')
    r.takeEvents()
    r.note(ok(HARVEST, 'harvest'), T0 + 4n * 3_600n, 'fp')
    expect(r.takeEvents().map((e) => e.type)).toEqual(['recovered'])
    for (let i = 0; i < 3; i++) r.note(fail(HARVEST, 'harvest', 'EHG_SIM_REVERT'), T0 + 10n * 3_600n + BigInt(i) * 3_600n, 'fp')
    expect(r.takeEvents().map((e) => e.type)).toEqual(['page'])
    const e = r.get(HARVEST)!
    r.sweep(e.nextAt + QUIET_S - 1n)
    expect(r.get(HARVEST)).toBeDefined()
    r.sweep(e.nextAt + QUIET_S)
    expect(r.takeEvents().map((x) => [x.type, x.why])).toEqual([['cleared', 'quiet']])
  })

  test('an episode of wait codes pages by age, once', () => {
    const r = new BackoffRegistry()
    r.note(fail(REDUCE, 'drain', 'GAS_PRICE_OVER_CAP'), T0, 'fp')
    r.sweep(T0 + PAGE_AGE_S.safety - 1n)
    expect(r.takeEvents()).toEqual([])
    r.note(fail(REDUCE, 'drain', 'GAS_PRICE_OVER_CAP'), T0 + PAGE_AGE_S.safety, 'fp')
    expect(r.takeEvents().map((e) => e.type)).toEqual(['page'])
    r.sweep(T0 + PAGE_AGE_S.safety + 60n)
    expect(r.takeEvents()).toEqual([])
  })
})

describe('review of the final round (spec 016 r2)', () => {
  test('a failure counted for an op that is included later closes its episode as recovered', () => {
    const r = new BackoffRegistry()
    const ops = [fail(HARVEST, 'harvest', 'RECON_UNINCLUDABLE'), fail(HARVEST, 'harvest', 'RECON_UNINCLUDABLE'), fail(HARVEST, 'harvest', 'RECON_UNINCLUDABLE')]
    for (const o of ops) r.note(o, T0, 'fp')
    expect(r.takeEvents().map((e) => e.type)).toEqual(['page'])
    expect(r.lateSuccess(ops[2]!.opId, HARVEST)).toBe(true)
    expect(r.takeEvents().map((e) => e.type)).toEqual(['recovered'])
    expect(r.lateSuccess(ops[2]!.opId, HARVEST)).toBe(false)
  })

  test('a seeded episode is never closed as quiet before the new process has had a day to try it', () => {
    const r = new BackoffRegistry()
    for (let i = 0; i < 3; i++) r.note(fail(HARVEST, 'harvest', 'EHG_SIM_REVERT'), T0, 'fp')
    const seeded = new BackoffRegistry(r.entries(), 0n)
    const boot = T0 + 25n * 3_600n
    seeded.sweep(boot)
    expect(seeded.get(HARVEST)).toBeDefined()
    seeded.sweep(boot + QUIET_S)
    expect(seeded.get(HARVEST)).toBeUndefined()
  })

  test('tries that end in a transport fault keep the episode from going quiet', () => {
    const r = new BackoffRegistry()
    r.note(fail(REDUCE, 'drain', 'EHG_SIM_REVERT'), T0, 'fp')
    for (let h = 1n; h <= 30n; h++) {
      r.note(fail(REDUCE, 'drain', 'OBS_RPC_UNAVAILABLE'), T0 + h * 3_600n, 'fp')
      r.sweep(T0 + h * 3_600n)
    }
    expect(r.get(REDUCE)).toMatchObject({ count: 1 })
  })
})

describe('review of the second gate round (spec 016 r3)', () => {
  test('a late inclusion resolves only the episode its op failed in, never a newer one of the same key', () => {
    const r = new BackoffRegistry()
    const old = fail(HARVEST, 'harvest', 'RECON_UNINCLUDABLE')
    r.note(old, T0, 'fp')
    r.sweep(T0 + 10n * MIN + QUIET_S)
    expect(r.get(HARVEST)).toBeUndefined()
    const t1 = T0 + 2n * QUIET_S
    for (let i = 0n; i < 3n; i++) r.note(fail(HARVEST, 'harvest', 'EHG_SIM_REVERT'), t1 + i * 3_600n, 'fp')
    r.takeEvents()
    expect(r.lateSuccess(old.opId, HARVEST)).toBe(false)
    expect(r.get(HARVEST)).toMatchObject({ count: 3, paged: true })
    expect(r.takeEvents()).toEqual([])
  })

  test('a failure seen at a later review waits from when its op was tried', () => {
    const r = new BackoffRegistry()
    const o = { ...fail(HARVEST, 'harvest', 'EHG_SIM_REVERT'), triedAt: T0 }
    r.note({ ...o, opId: 'late-0' }, T0 + 30n * MIN, 'fp')
    // First routine failure: 10 min from the try, so already due at the review (30 min later) that saw it.
    expect(r.get(HARVEST)!.nextAt).toBe(T0 + 10n * MIN)
    expect(r.blocked(T0 + 30n * MIN).has(HARVEST)).toBe(false)
  })

  test('a page is stored as sent only once handed over; one decided and not sent is sent again after a restart', () => {
    const r = new BackoffRegistry()
    for (let i = 0; i < 3; i++) r.note(fail(HARVEST, 'harvest', 'EHG_SIM_REVERT'), T0, 'fp')
    expect(r.persistable()[0]!.paged).toBe(false)
    const lost = new BackoffRegistry(r.persistable(), T0 + MIN)
    expect(lost.takeEvents().map((e) => e.type)).toEqual(['page'])
    expect(lost.persistable()[0]!.paged).toBe(true)
    r.takeEvents()
    expect(r.persistable()[0]!.paged).toBe(true)
    expect(new BackoffRegistry(r.persistable(), T0 + MIN).takeEvents()).toEqual([])
  })
})

describe('gate round 3 (spec 016 r4)', () => {
  /** A choice over a fixed order [exit, harvest]: the first key not excluded, as decide does. */
  const ORDER = [REDUCE, HARVEST]
  const pick = (order: string[], bl: ReadonlySet<string>) => { const k = order.find((x) => !bl.has(x)); return k ? { proposal: k, candidateKey: k } : { proposal: null } }
  const choose = (r: BackoffRegistry, t: bigint) => chooseWithBackoff(r, t, (bl) => pick(ORDER, bl))

  for (const period of [900n, 300n]) {
    test(`P0: a failing exit never takes two reviews in a row from a healthy candidate, and is tried at least every other review (every ${period / 60n} min)`, () => {
      const r = new BackoffRegistry()
      const taken: string[] = []
      for (let i = 0n; i < 40n; i++) {
        const t = T0 + i * period
        r.rearm(t, () => 'fp', new Set(['7']))
        const key = choose(r, t).proposal!
        taken.push(key)
        r.note(key === REDUCE ? { ...fail(REDUCE, 'drain', 'EHG_SIM_REVERT') } : ok(HARVEST, 'harvest'), t, 'fp')
      }
      for (let i = 1; i < taken.length; i++) expect(taken[i] === REDUCE && taken[i - 1] === REDUCE).toBe(false)
      // Tried again within its 25-min turn plus one review.
      const tries = taken.flatMap((k, i) => (k === REDUCE ? [BigInt(i) * period] : []))
      for (let i = 1; i < tries.length; i++) expect(tries[i]! - tries[i - 1]! <= SAFETY_MAX_S + period).toBe(true)
      expect(taken.filter((k) => k === HARVEST).length).toBeGreaterThan(10)
    })
  }

  test('P0: two failing exits and a healthy one behind: each failing one is tried again within its wait plus k + 2 reviews, the healthy one runs', () => {
    const A = 'chain-exit|reduce|pool:A/B/500#7'
    const B = 'chain-exit|reduce|pool:A/B/500#8'
    const C = 'chain-exit|enter_swap|pool:A/B/500:B>A'
    const r = new BackoffRegistry()
    const taken: string[] = []
    for (let i = 0n; i < 30n; i++) {
      const t = T0 + i * 900n
      const key = chooseWithBackoff(r, t, (bl) => pick([A, B, C], bl)).proposal!
      taken.push(key)
      r.note(key === C ? ok(C, 'chain-exit') : fail(key, 'chain-exit', 'EHG_SIM_REVERT'), t, 'fp')
    }
    expect(taken.filter((k) => k === C).length).toBeGreaterThan(5)
    for (const k of [A, B]) {
      const at = taken.flatMap((x, i) => (x === k ? [i] : []))
      // Failing turns alternate with the healthy one, least recently tried first: each failing one every 4 reviews.
      for (let i = 1; i < at.length; i++) expect(at[i]! - at[i - 1]!).toBeLessThanOrEqual(4)
    }
  })

  test('round 4: with only failing safety keys, they are tried least recently tried first, none starved', () => {
    const keys = ['chain-exit|reduce|p#1', 'chain-exit|reduce|p#2', 'chain-exit|reduce|p#3', 'chain-exit|reduce|p#4']
    for (const period of [900n, 300n]) {
      const r = new BackoffRegistry()
      const at = new Map<string, number[]>()
      for (let i = 0; i < 60; i++) {
        const t = T0 + BigInt(i) * period
        const k = chooseWithBackoff(r, t, (bl) => pick(keys, bl)).proposal!
        at.set(k, [...(at.get(k) ?? []), i])
        r.note(fail(k, 'chain-exit', 'EHG_SIM_REVERT'), t, 'fp')
      }
      for (const k of keys) {
        const xs = at.get(k)!
        for (let i = 1; i < xs.length; i++) expect(xs[i]! - xs[i - 1]!).toBeLessThanOrEqual(keys.length)
      }
    }
  })

  test('round 4: a candidate held by the gate is an answer: it is returned (and counted by the engine), not passed over', () => {
    const r = new BackoffRegistry()
    r.note(fail(REDUCE, 'drain', 'EHG_SIM_REVERT'), T0, 'fp')
    // Review 2: REDUCE stands aside; the next candidate is held by the gate: that decision is what comes back.
    r.chose({ candidateKey: REDUCE })
    const d = chooseWithBackoff(r, T0 + 900n, (bl) => (bl.has(REDUCE) ? { proposal: null, gated: { key: HARVEST } } : { proposal: REDUCE, candidateKey: REDUCE }))
    expect(d).toEqual({ proposal: null, gated: { key: HARVEST } })
  })

  test('P1: a dormant episode (one failure, never tried again) never pages by age; it closes as quiet', () => {
    const r = new BackoffRegistry()
    r.note(fail(HARVEST, 'harvest', 'GAS_PRICE_OVER_CAP'), T0, 'fp')
    for (let h = 1n; h <= 30n; h++) r.sweep(T0 + h * 3_600n)
    expect(r.takeEvents()).toEqual([])
  })
})

describe('re-arm (OBK-R1..R3)', () => {
  const policy = { policyId: 'p', harvest: { minUsdc: 1n } }
  const positions = [{ tokenId: 7n, pool: 'pool:A/B/500', tickLower: -10, tickUpper: 10, liquidity: 5n }]
  const sessions = [{ grant: 'manage-any:pool:A/B/500', permissionId: '0x01', active: true, validUntil: 9 }]
  const entry = { pool: 'pool:A/B/500', grant: 'manage-any:pool:A/B/500', origin: 'harvest' as Origin }

  test('T-R1 a retune, a changed position on the pool or a renewed session makes a blocked key due, count kept', () => {
    const base = fingerprintOf({ policy, positions, sessions }, entry)
    expect(fingerprintOf({ policy: { harvest: { minUsdc: 1n }, policyId: 'p' }, positions, sessions }, entry)).toBe(base)
    for (const changed of [
      fingerprintOf({ policy: { ...policy, harvest: { minUsdc: 2n } }, positions, sessions }, entry),
      fingerprintOf({ policy, positions: [{ ...positions[0]!, liquidity: 6n }], sessions }, entry),
      fingerprintOf({ policy, positions, sessions: [{ ...sessions[0]!, permissionId: '0x02' }] }, entry),
    ]) {
      const r = new BackoffRegistry()
      for (let i = 0; i < 3; i++) r.note(fail(HARVEST, 'harvest', 'EHG_SIM_REVERT'), T0, base)
      expect(r.blocked(T0 + MIN).has(HARVEST)).toBe(true)
      r.rearm(T0 + MIN, () => base, new Set(['7']))
      expect(r.blocked(T0 + MIN).has(HARVEST)).toBe(true)
      r.rearm(T0 + MIN, () => changed, new Set(['7']))
      expect(r.blocked(T0 + MIN).has(HARVEST)).toBe(false)
      expect(r.get(HARVEST)!.count).toBe(3)
    }
    // Fees, prices and other pools do not count.
    expect(fingerprintOf({ policy, positions: [...positions, { tokenId: 9n, pool: 'pool:C/D/500', tickLower: 0, tickUpper: 1, liquidity: 1n }], sessions }, entry)).toBe(base)
  })

  test('T-R2 (finding R9-3) a re-armed key is counted again only when an op of it ends', () => {
    const r = new BackoffRegistry()
    for (let i = 0; i < 3; i++) r.note(fail(HARVEST, 'harvest', 'EHG_SIM_REVERT'), T0, 'a')
    r.takeEvents()
    for (let i = 0; i < 5; i++) r.rearm(T0 + BigInt(i) * MIN, () => `b${i}`, new Set(['7']))
    expect(r.get(HARVEST)).toMatchObject({ count: 3, nextAt: T0 })
    expect(r.blocked(T0 + 5n * MIN).has(HARVEST)).toBe(false)
  })

  test('T-R3 its position gone, the key is dropped; a paged episode logs cleared', () => {
    const r = new BackoffRegistry()
    for (let i = 0; i < 3; i++) r.note(fail(HARVEST, 'harvest', 'EHG_SIM_REVERT'), T0, 'a')
    r.takeEvents()
    r.rearm(T0 + MIN, () => 'a', new Set(['8']))
    expect(r.get(HARVEST)).toBeUndefined()
    expect(r.takeEvents().map((e) => [e.type, e.why])).toEqual([['cleared', 'subject-gone']])
  })

  test('OBK-R2 a seed keeps count, episode and paged flag, and is due now', () => {
    const r = new BackoffRegistry()
    for (let i = 0; i < 3; i++) r.note(fail(HARVEST, 'harvest', 'EHG_SIM_REVERT'), T0, 'a')
    const seeded = new BackoffRegistry(r.entries(), T0 + MIN)
    expect(seeded.get(HARVEST)).toMatchObject({ count: 3, since: T0, paged: true, nextAt: T0 + MIN })
    seeded.note(fail(HARVEST, 'harvest', 'EHG_SIM_REVERT'), T0 + MIN, 'a')
    expect(seeded.takeEvents()).toEqual([])
  })
})

/** Mulberry32: a seeded PRNG, so a failing sequence is reproduced by its seed. */
function prng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
  }
}

describe('T-P1 property: random sequences of outcomes, re-arms and gaps', () => {
  const KEYS: [string, Origin][] = [
    ['harvest|harvest|pool:A/B/500#7', 'harvest'],
    ['entry|enter_mint|pool:A/B/500', 'entry'],
    ['release|enter_swap|pool:A/B/500:B>A', 'release'],
    ['drain|reduce|pool:A/B/500#7', 'drain'],
    ['rerange|rerange|pool:A/B/500#8', 'rerange'],
  ]
  const CODES = ['EHG_SIM_REVERT', 'EHG_SIM_DELTA_MISMATCH', 'GAS_PRICE_OVER_CAP', 'OBS_RPC_UNAVAILABLE', 'EHG_COLLECT_DIVERGENCE', 'RECON_UNINCLUDABLE', 'SESSION_MISSING']

  test('I4 one page per episode, a resolve exactly when a paged episode closes; I5 counts only from notes; I6 waits bounded', () => {
    for (let seed = 1; seed <= 2_000; seed++) {
      const rnd = prng(seed)
      const r = new BackoffRegistry()
      let now = T0
      /** Per key: the open episode (pages so far, verdicts so far) as the test's own model. */
      const model = new Map<string, { pages: number; verdicts: number; counted: number; since: bigint }>()
      const events: BackoffEvent[] = []
      for (let step = 0; step < 200; step++) {
        now += BigInt(Math.floor(rnd() * 3_600))
        const [key, origin] = KEYS[Math.floor(rnd() * KEYS.length)]!
        const roll = rnd()
        const before = r.get(key)
        if (roll < 0.6) {
          const code = CODES[Math.floor(rnd() * CODES.length)]!
          const changed = r.note(fail(key, origin, code, key.includes('#') ? key.split('#')[1]! : null), now, 'fp')
          const after = r.get(key)
          if (outcomeClassOf(code) === 'transport') {
            // A transport fault is a try (lastTry moves) and nothing else.
            expect(changed).toBe(false)
            expect(after === undefined ? undefined : { ...after, lastTry: before!.lastTry }).toEqual(before)
          } else {
            const m = model.get(key) ?? { pages: 0, verdicts: 0, counted: 0, since: now }
            m.counted++
            if (outcomeClassOf(code) !== 'wait') m.verdicts++
            model.set(key, m)
            // I5: the count is exactly the counted notes of this episode.
            expect(after!.count).toBe(m.counted)
            // I6: the next try is never further than the class's cap.
            expect(after!.nextAt - now <= (after!.cls === 'safety' ? SAFETY_MAX_S : ROUTINE_MAX_S)).toBe(true)
            // A verdict threshold reached means the episode has paged.
            if (m.verdicts >= PAGE_AFTER[after!.cls]) expect(after!.paged).toBe(true)
          }
        } else if (roll < 0.75) {
          r.note(ok(key, origin), now, 'fp')
          model.delete(key)
          expect(r.get(key)).toBeUndefined()
        } else if (roll < 0.9) {
          r.rearm(now, () => `fp${Math.floor(rnd() * 3)}`, new Set(['7', '8']))
          for (const e of r.entries()) expect(e.nextAt <= now || e.fingerprint === 'fp0' || e.fingerprint === 'fp1' || e.fingerprint === 'fp2').toBe(true)
        } else {
          r.sweep(now)
          for (const k of model.keys()) if (!r.get(k)) model.delete(k)
        }
        for (const ev of r.takeEvents()) {
          events.push(ev)
          if (ev.type === 'page') {
            const m = model.get(ev.entry.key)
            expect(m).toBeDefined()
            m!.pages++
            expect(m!.pages).toBe(1)
          } else {
            // A resolve only for an episode that paged.
            expect(ev.entry.paged).toBe(true)
          }
        }
      }
      // Pages and resolves alternate per key: page, resolve, page, ... never two pages in a row.
      for (const [key] of KEYS) {
        const seq = events.filter((e) => e.entry.key === key).map((e) => (e.type === 'page' ? 'p' : 'r')).join('')
        expect(seq).not.toContain('pp')
        expect(seq).not.toContain('rr')
        expect(seq.startsWith('r')).toBe(false)
      }
    }
  })
})
