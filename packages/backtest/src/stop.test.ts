import { describe, expect, test } from 'bun:test'
import { conservadorLiveV2, type PolicyVersion, type Stop } from '@mamoru/policy'
import { POOLS, syntheticDataset } from './fixtures.ts'
import { runBacktest } from './run.ts'
import { policyOf, type Variant } from './sweep.ts'

const USDC = 1_000_000n
const SLOW = 60_000
const DEPOSIT = 1_000n * USDC
const HAND: Stop = { floorBps: 8500, multiplier: 2, reentry: 'hand' }
/** The mix of the live accounts, 50/25/25: with the 80/10/10 of v2 itself a fall never reaches the floor. */
const MIX: PolicyVersion = { ...conservadorLiveV2, buckets: conservadorLiveV2.buckets.map((b) => ({ ...b, preference: b.id === 'stables' ? 5000 : 2500 })) }
const withStop = (stop: Stop): PolicyVersion => ({ ...MIX, stop })
/** Both volatile pools lose the same: cbBTC is token1 of its pool, WETH token0 of its own. */
const fall = (ticks: (i: number) => number) => (k: number, i: number) => (k === 1 ? ticks(i) : k === 2 ? -ticks(i) : 0)
const STABLES = POOLS[0]

describe('the automatic stop in the Lab (otto/mamoru#553)', () => {
  test('a withdrawal takes the same part of everything, and what was taken is not a loss', () => {
    const ds = syntheticDataset({ samples: 120 })
    const plain = runBacktest(ds, conservadorLiveV2, { deposit: DEPOSIT })
    const r = runBacktest(ds, conservadorLiveV2, { deposit: DEPOSIT, withdrawals: [{ at: 60, shareBps: 3000 }] })
    const kept = Number(r.series.value.at(-1)!) / Number(plain.series.value.at(-1)!)
    expect(kept).toBeCloseTo(0.7, 2)
    expect(Math.abs(r.metrics.returnBps - plain.metrics.returnBps)).toBeLessThanOrEqual(5)
    expect(r.resultHash).not.toBe(plain.resultHash)
    // None asked for: the run and its hash of before.
    expect(runBacktest(ds, conservadorLiveV2, { deposit: DEPOSIT, withdrawals: [] }).resultHash).toBe(plain.resultHash)
  }, SLOW)

  test('a fall to the floor takes the account out of the volatile pools; money in or out in a flat market does not', () => {
    const held = (ps: readonly { pool: string; liquidity: bigint }[]) => ps.some((p) => p.pool !== STABLES && p.liquidity > 0n)
    let last = true
    // Hourly, so spot and TWAP agree: while they do not, nothing trades and the stop waits too.
    const down = syntheticDataset({ samples: 160, step: 3600, tick: fall((i) => Math.max(0, i - 20) * 150) })
    const stopped = runBacktest(down, withStop(HAND), { deposit: DEPOSIT, onSample: (_i, _t, ps) => { last = held(ps) } })
    expect(last).toBe(false)
    expect(stopped.metrics.returnBps).toBeGreaterThan(-1_600)
    // Measured, not inferred: when the share went to 0, when the pools were empty, and that `hand` never went back.
    const { stop } = stopped
    expect(stop!.zeros).toEqual([{ time: expect.any(Number), emptied: expect.any(Number), back: null }])
    expect(stop!.zeros[0]!.emptied!).toBeGreaterThanOrEqual(stop!.zeros[0]!.time)
    expect(stop).toMatchObject({ minShareBps: 0, restarts: 0, unread: 0 })
    expect(stop!.changes.at(-1)).toMatchObject({ shareBps: 0, time: stop!.zeros[0]!.time })
    expect(stop!.changes.map((c) => c.shareBps)).toEqual([...stop!.changes.map((c) => c.shareBps)].sort((a, b) => b - a))
    expect(stop!.nearestBps).toBeGreaterThan(0)
    expect(stop!.fallBps).toBeLessThan(1_500)
    expect(stop!.overLimitBps).toBeLessThan(300)
    // It falls at every read, so a sale has hardly ended when the next one starts; still each one ends.
    expect(stop!.longestSale).toBeGreaterThan(1)
    expect(stop!.longestSale).toBeLessThan(24)
    expect(stop!.selling).toBeLessThan(stop!.reads / 2)
    expect(runBacktest(down, MIX, { deposit: DEPOSIT }).metrics.returnBps).toBeLessThan(-3_000)
    const flat = syntheticDataset({ samples: 160 })
    const still = runBacktest(flat, withStop(HAND), { deposit: DEPOSIT, topUps: [{ at: 50, amount: DEPOSIT }], withdrawals: [{ at: 100, shareBps: 6000 }], onSample: (_i, _t, ps) => { last = held(ps) } })
    expect(last).toBe(true)
    expect(still.stop!.zeros).toEqual([])
    expect(still.stop!.changes.map((c) => c.shareBps)).toEqual([6000])
    expect(runBacktest(flat, MIX, { deposit: DEPOSIT }).stop).toBeUndefined()
  }, SLOW)

  test('a withdrawal of nothing, of more than there is, or at no sample is refused', () => {
    for (const w of [{ at: 1, shareBps: 0 }, { at: 1, shareBps: 10_001 }, { at: 1, shareBps: 12.5 }, { at: -1, shareBps: 100 }, { at: 1.5, shareBps: 100 }]) expect(() => runBacktest(syntheticDataset({ samples: 5 }), conservadorLiveV2, { deposit: DEPOSIT, withdrawals: [w] })).toThrow('1 to 10000 bps')
  }, SLOW)

  test('a variant that asks for the stop runs with it, and its record says so', () => {
    const variant = (stop?: Stop) => policyOf({ name: 'x', policy: 'conservador-live-v2', overrides: {}, engine: { depth: null, ...(stop ? { stop } : {}) } } as unknown as Variant)
    expect([variant(HAND).stop, variant().stop]).toEqual([HAND, undefined])
    const ds = syntheticDataset({ samples: 40 })
    expect(runBacktest(ds, variant(HAND), { deposit: DEPOSIT }).stop!.highs.length).toBeGreaterThan(0)
    expect(runBacktest(ds, variant(), { deposit: DEPOSIT }).stop).toBeUndefined()
  })

  test('a harvest arm that keeps its savings outside is refused', () => {
    expect(() => runBacktest(syntheticDataset({ samples: 5 }), withStop(HAND), { deposit: DEPOSIT, harvest: { kind: 'savings' } as never })).toThrow('harvest arm')
  })
})
