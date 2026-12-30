import { describe, expect, it } from 'bun:test'
import { quoteAtTick } from './policy-bounds.ts'
import { impactTicks, policyDepth, policyDepthIn, policyOpDepth, type DepthReads, type OpDepthReads } from './policy-depth.ts'
import { sqrtRatioAtTick } from './quote.ts'

const Q96 = 1n << 96n
const T0 = '0x0000000000000000000000000000000000000001' as const
const T1 = '0x0000000000000000000000000000000000000002' as const

function pool(tick: number, liquidity: bigint, tickSpacing: number, nets: Record<number, bigint> = {}): DepthReads & { asked: number[] } {
  const asked: number[] = []
  return {
    sqrtPriceX96: sqrtRatioAtTick(tick),
    tick,
    liquidity,
    tickSpacing,
    asked,
    liquidityNet: async (t) => {
      asked.push(t)
      return nets[t] ?? 0n
    },
  }
}

describe('policyDepth: MamoruActionPolicy._depth, read for read (otto/mamoru#378)', () => {
  it('without a crossed boundary is the amount between spot and the band edge at the in-range liquidity', async () => {
    const l = 10n ** 18n
    // Spacing 60 against a 10-tick band: one segment each way, as the contract's loop would take it.
    const r = pool(0, l, 60)
    const up = await policyDepth(r, 10, true)
    expect(up).toBe((l * (sqrtRatioAtTick(10) - sqrtRatioAtTick(0))) / Q96)
    const down = await policyDepth(r, 10, false)
    const a = sqrtRatioAtTick(-10)
    const b = sqrtRatioAtTick(0)
    expect(down).toBe(((l << 96n) * (b - a)) / b / a)
  })

  it('applies liquidityNet at each crossed boundary, added going up and subtracted going down', async () => {
    const l = 10n ** 18n
    const net = 10n ** 18n
    const flat = await policyDepth(pool(0, l, 5), 10, true)
    const r = pool(0, l, 5, { 5: net })
    const crossed = await policyDepth(r, 10, true)
    expect(crossed).toBeGreaterThan(flat)
    expect(r.asked).toEqual([5])
    const rd = pool(0, l, 5, { 0: net })
    // Going down from tick 0: the first boundary is 0 itself (spot sits on it), its net is subtracted.
    const down = await policyDepth(rd, 10, false)
    expect(rd.asked).toEqual([0, -5])
    expect(down).toBeLessThan(await policyDepth(pool(0, l, 5), 10, false))
  })

  it('rounds the start boundary like Solidity for a negative tick between boundaries', async () => {
    const r = pool(-7, 10n ** 18n, 5)
    await policyDepth(r, 10, false)
    expect(r.asked).toEqual([-10, -15])
  })

  it('a net that takes the running liquidity below zero counts as zero liquidity, as the contract does (`liq > 0 ? liq : 0`)', async () => {
    const l = 10n ** 18n
    const r = pool(0, l, 5, { 5: -3n * l })
    const once = await policyDepth(pool(0, l, 60), 5, true)
    // Up from 0: spot to 5 at l, then liquidity l − 3l < 0 → nothing more from 5 to 10.
    expect(await policyDepth(r, 10, true)).toBe(once)
  })

  it('policyDepthIn takes the smaller side, the other one quoted into the budget token at the band edge', async () => {
    const r = pool(0, 10n ** 18n, 1)
    const in1 = await policyDepthIn(r, T0, T1, 10, true)
    const up = await policyDepth(r, 10, true)
    expect(in1).toBeLessThanOrEqual(up)
    const in0 = await policyDepthIn(r, T0, T1, 10, false)
    expect(in0).toBeLessThanOrEqual(await policyDepth(r, 10, false))
  })
})

describe('policyDepth with V4\'s step cap (MamoruV4Helper.MAX_DEPTH_STEPS, otto/mamoru#410)', () => {
  it('stops after maxSteps boundaries, a lower bound of the uncapped walk, and reads no tick past it', async () => {
    const l = 10n ** 18n
    // Spacing 1 against a 10-tick band: ten segments up; a cap of 3 walks three and reads two boundaries.
    const full = await policyDepth(pool(0, l, 1), 10, true)
    const r = pool(0, l, 1)
    const capped = await policyDepth(r, 10, true, 3)
    expect(capped).toBe([0, 1, 2].reduce((d, t) => d + (l * (sqrtRatioAtTick(t + 1) - sqrtRatioAtTick(t))) / Q96, 0n))
    expect(capped).toBeLessThan(full)
    expect(r.asked).toEqual([1, 2])
    expect(await policyDepth(pool(0, l, 1), 10, true, 64)).toBe(full)
  })
})

/** At rest for the whole window: the accumulator grew by window / liquidity, floored, as the pool writes it. */
function opPool(tick: number, liquidity: bigint, spacing: number, nets: Record<number, bigint> = {}, over: Partial<OpDepthReads> = {}): OpDepthReads & { asked: number[] } {
  const r = pool(tick, liquidity, spacing, nets)
  return Object.assign(r, { observationCardinality: 1_801, secondsPerLiquidityX128: [0n, (300n << 128n) / (liquidity || 1n)] as const }, over)
}
const depth = (r: OpDepthReads, band = 100, in1 = true) => policyOpDepth(r, T0, T1, band, 300, 1_800, in1)
/** Each direction as a buy, in token1: `up` sells it, `down` sells token0 valued in it (as a mint's smaller side needs). */
const op = async (r: OpDepthReads, band = 100) => {
  const [buy1, buy0] = [await depth(r, band), await depth(r, band, false)]
  return { up: buy1.entry.op, down: buy0.entry.op }
}

// The exact values are held to the contract by contracts/action-policy/test/V5EngineParity.t.sol over 200 states.
describe('policyOpDepth: MamoruV5Depth.depth (otto/mamoru#410)', () => {
  const L = 10n ** 18n

  it('measures a tenth of the band, at least one tick', () => {
    expect([1, 9, 10, 19, 20, 100, 500].map(impactTicks)).toEqual([1, 1, 1, 1, 2, 10, 50])
  })

  it('is what moves the price that many ticks from the exact spot, the other token quoted at the end of the move', async () => {
    const { down, up } = await op(opPool(0, L, 60))
    const exact = (L * (sqrtRatioAtTick(10) - sqrtRatioAtTick(0))) / Q96
    expect(up).toBeLessThanOrEqual(exact)
    expect(up).toBeGreaterThan((exact * 999_999n) / 1_000_000n)
    const sold0 = ((L << 96n) * (sqrtRatioAtTick(0) - sqrtRatioAtTick(-10))) / sqrtRatioAtTick(0) / sqrtRatioAtTick(-10)
    expect(down).toBeLessThanOrEqual(sold0)
    expect(down).toBeGreaterThan((sold0 * 999_999n) / 1_000_000n)
    const { exit } = await depth(opPool(0, L, 60))
    expect(exit).toBe(quoteAtTick(-10, down, T0, T1))
  })

  it('counts live liquidity up to the pool\'s mean over the window: what was added in this block adds nothing', async () => {
    const rest = await op(opPool(0, L, 60))
    const history = (300n << 128n) / L
    expect(await op(opPool(0, 1_000n * L, 60, {}, { secondsPerLiquidityX128: [0n, history] }))).toEqual(rest)
    // And what was taken away is gone at once.
    const half = await op(opPool(0, L / 2n, 60, {}, { secondsPerLiquidityX128: [0n, history] }))
    expect(half.up).toBeLessThanOrEqual(rest.up / 2n + 1n)
    // On the ticks next to the spot too: the cap is on every segment.
    expect(await op(opPool(0, L, 5, { 5: 1_000n * L, [-5]: -1_000n * L }))).toEqual(await op(opPool(0, L, 5)))
  })

  it('an entry and a mint are 0 with no liquidity, no history, or no more observations than the long window has seconds', async () => {
    for (const r of [opPool(0, 0n, 60), opPool(0, L, 60, {}, { secondsPerLiquidityX128: [7n, 7n] }), opPool(0, L, 60, {}, { observationCardinality: 1_800 })]) {
      const d = await depth(r)
      expect([d.entry.op, d.entry.flow, d.provide.op, d.provide.flow]).toEqual([0n, 0n, 0n, 0n])
    }
  })

  it('an exit is measured on what the pool holds now: no average, no ring', async () => {
    const { exit } = await depth(opPool(0, L, 60))
    expect(exit).toBeGreaterThan(0n)
    for (const over of [{ secondsPerLiquidityX128: [7n, 7n] as const }, { secondsPerLiquidityX128: [0n, (300n << 128n) / 1_000n] as const }, { observationCardinality: 1 }]) expect((await depth(opPool(0, L, 60, {}, over))).exit).toBe(exit)
    expect((await depth(opPool(0, 0n, 60))).exit).toBe(0n)
  })

  it('the flow is the same measure over the whole band', async () => {
    const d = await depth(opPool(0, L, 200))
    expect(Number((d.entry.flow * 1_000n) / d.entry.op) / 1_000).toBeCloseTo(10, 0)
    expect(d.provide.flow).toBeLessThanOrEqual(d.entry.flow)
  })

  it('reads the accumulator across its wrap at 2^160', async () => {
    const grown = (300n << 128n) / L
    const ago = (1n << 160n) - grown / 2n
    expect(await op(opPool(0, L, 60, {}, { secondsPerLiquidityX128: [ago, (ago + grown) % (1n << 160n)] }))).toEqual(await op(opPool(0, L, 60)))
  })

  it('stops at the tick limits and at uint128', async () => {
    const top = await op(opPool(887_271, L, 60))
    expect(top.up).toBeGreaterThanOrEqual(0n)
    const deep = await op(opPool(0, (1n << 128n) - 1n, 60, {}, { secondsPerLiquidityX128: [0n, 1n] }))
    expect(deep.up).toBeLessThan(1n << 128n)
  })
})
