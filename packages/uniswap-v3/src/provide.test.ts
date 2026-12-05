// otto/mamoru#564: mint and increase minimums that survive a few ticks of price movement between the prepare block and
// the policy's validation (`_checkProvide`) or the position manager's own check at execution.
import { describe, expect, test } from 'bun:test'
import { MAX_PROVIDE_TOLERANCE_TICKS, PROVIDE_TOLERANCE_TICKS, providedAt, quoteMint, quoteProvide, sqrtRatioAtTick } from './quote.ts'

// 909fa964's tokenId 6792366 on USDC/cbBTC/500: range -61320..-59310, spot -60980 (340 ticks above the lower edge).
const lower = -61320
const upper = -59310
const slippageBps = 50

/** Desired amounts as decide splits them: what the position takes at `tick` for ~100 USDC, both sides binding. */
function balanced(tick: number): { amount0Desired: bigint; amount1Desired: bigint } {
  const q = quoteMint({ sqrtPriceX96: sqrtRatioAtTick(tick), tickLower: lower, tickUpper: upper, amount0Desired: 10n ** 12n, amount1Desired: 10n ** 12n, slippageBps: 0 })
  const k = 100_000_000n * 10n ** 6n / (q.amount0 + 1n)
  return { amount0Desired: (q.amount0 * k) / 10n ** 6n + 1n, amount1Desired: (q.amount1 * k) / 10n ** 6n + 1n }
}

/** `_checkProvide`'s arithmetic at both ends of tick `t` (the policy reads a sqrt price anywhere in it). */
function passesAt(t: number, d: { amount0Desired: bigint; amount1Desired: bigint }, m: { amount0Min: bigint; amount1Min: bigint }): boolean {
  return [sqrtRatioAtTick(t), sqrtRatioAtTick(t + 1) - 1n].every((s) => {
    const u = providedAt(s, lower, upper, d.amount0Desired, d.amount1Desired)
    return u.amount0 >= m.amount0Min && u.amount1 >= m.amount1Min
  })
}

function quotes(tick: number, d = balanced(tick), toleranceTicks = PROVIDE_TOLERANCE_TICKS) {
  const sqrtPriceX96 = sqrtRatioAtTick(tick)
  const today = quoteMint({ sqrtPriceX96, tickLower: lower, tickUpper: upper, ...d, slippageBps })
  const next = quoteProvide({ sqrtPriceX96, tick, tickLower: lower, tickUpper: upper, ...d, slippageBps, toleranceTicks })
  return { d, today, next }
}

describe('quoteProvide: minimums that pass the policy after a move of up to K ticks', () => {
  test('default K is 10 and the policy may not set more than 50', () => {
    expect(PROVIDE_TOLERANCE_TICKS).toBe(10)
    expect(MAX_PROVIDE_TOLERANCE_TICKS).toBe(50)
  })

  test('providedAt is quoteMint before the tolerance (the same LiquidityAmounts arithmetic)', () => {
    const d = balanced(-60980)
    const s = sqrtRatioAtTick(-60980)
    const q = quoteMint({ sqrtPriceX96: s, tickLower: lower, tickUpper: upper, ...d, slippageBps: 0 })
    expect(providedAt(s, lower, upper, d.amount0Desired, d.amount1Desired)).toEqual({ amount0: q.amount0, amount1: q.amount1 })
  })

  for (const [name, tick] of [
    ['in range (spot centred)', -60315],
    ['near the lower edge (340 ticks above it, the ticket position)', -60980],
    ['next to the lower edge (30 ticks above it)', -61290],
    ['near the upper edge (340 ticks below it)', -59650],
    ['next to the upper edge (30 ticks below it)', -59340],
  ] as const) {
    test(`${name}: every tick within ±10 validates; today's minimums are refused within ±5`, () => {
      const { d, today, next } = quotes(tick)
      for (let t = tick - 10; t <= tick + 10; t++) expect(passesAt(t, d, next)).toBe(true)
      // The ticket's acceptance: still passes after a ±5 tick move...
      expect(passesAt(tick - 5, d, next) && passesAt(tick + 5, d, next)).toBe(true)
      // ...where the at-spot 50 bps minimums do not.
      expect(passesAt(tick - 5, d, today) && passesAt(tick + 5, d, today)).toBe(false)
      // Never above today's minimums, never zero.
      expect(next.amount0Min).toBeLessThanOrEqual(today.amount0Min)
      expect(next.amount1Min).toBeLessThanOrEqual(today.amount1Min)
      expect(next.amount0Min).toBeGreaterThan(0n)
      expect(next.amount1Min).toBeGreaterThan(0n)
      // Same liquidity and amounts as quoteMint: only the minimums change.
      expect([next.liquidity, next.amount0, next.amount1]).toEqual([today.liquidity, today.amount0, today.amount1])
    })
  }

  test('the ticket replay: spot -60979, 3 ticks lower refuses the at-spot minimums and passes the new ones', () => {
    // Desired amounts of the refused op are not public here; the account's balances at block 66519336 bound them.
    const d = { amount0Desired: 36_600_000n, amount1Desired: 18_832n }
    const { today, next } = quotes(-60979, d)
    expect(passesAt(-60982, d, today)).toBe(false)
    for (let t = -60989; t <= -60969; t++) expect(passesAt(t, d, next)).toBe(true)
  })

  test('the minimums still mean something: a move well past K is refused', () => {
    for (const tick of [-60315, -60980, -59650]) {
      const { d, next } = quotes(tick)
      expect(passesAt(tick - 25, d, next) && passesAt(tick + 25, d, next)).toBe(false)
    }
  })

  test('within K of an edge the band is clipped inside the position, minimums stay positive', () => {
    const tick = lower + 3
    const { d, next } = quotes(tick)
    expect(next.amount0Min).toBeGreaterThan(0n)
    expect(next.amount1Min).toBeGreaterThan(0n)
    for (let t = lower + 1; t <= tick + 10; t++) expect(passesAt(t, d, next)).toBe(true)
  })

  test('K = 0 is quoteMint; a spot outside the position is refused as quoteMint refuses it (a zero minimum)', () => {
    const { today, next } = quotes(-60980, balanced(-60980), 0)
    expect(next).toEqual(today)
    const s = sqrtRatioAtTick(lower - 50)
    const one = { amount0Desired: 10n ** 8n, amount1Desired: 10n ** 8n }
    expect(() => quoteMint({ sqrtPriceX96: s, tickLower: lower, tickUpper: upper, ...one, slippageBps })).toThrow('zero minimum')
    expect(() => quoteProvide({ sqrtPriceX96: s, tick: lower - 50, tickLower: lower, tickUpper: upper, ...one, slippageBps, toleranceTicks: 10 })).toThrow('zero minimum')
  })

  test('a tolerance that is not an integer in [0, 50] is refused (EHG_QUOTE_UNAVAILABLE)', () => {
    for (const k of [-1, 1.5, 51, Number.NaN]) {
      expect(() => quotes(-60980, balanced(-60980), k)).toThrow('provide tolerance')
    }
  })
})
