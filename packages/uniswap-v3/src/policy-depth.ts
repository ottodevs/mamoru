/**
 * otto/mamoru#378: MamoruActionPolicy's depth check at a config write (LeftClaw M-5). `initializeWithMultiplexer`
 * refuses an Init whose `perWindow` budget is more than selling into the pool can absorb within `bandTicks`
 * (`BadInit(11)`), and the whole owner transaction reverts with it (GS013). The budget follows the signed cap, so a
 * large cap (~80k USDC and up at the Base fork block of #378) asks for more than the USDC/USDT pool holds in its
 * 10-tick band. This mirrors `_depthIn` and `_depth` read for read, so the operator can size `perWindow` under it
 * before the owner signs.
 */
import type { Address } from '@mamoru/domain'
import { MAX_TICK, MIN_TICK, quoteAtTick } from './policy-bounds.ts'
import { sqrtRatioAtTick } from './quote.ts'

const Q96 = 1n << 96n

/** What `_depth` reads from the pool: the spot, the in-range liquidity, the spacing and each crossed tick's net. */
export type DepthReads = {
  sqrtPriceX96: bigint
  tick: number
  liquidity: bigint
  tickSpacing: number
  /** `ticks(b).liquidityNet` for an initialized-or-not boundary `b` (0 when the tick is not initialized). */
  liquidityNet: (tick: number) => Promise<bigint>
}

function clamp(t: number): number {
  return t > MAX_TICK ? MAX_TICK : t < MIN_TICK ? MIN_TICK : t
}

/** LiquidityAmounts.getAmount1ForLiquidity. */
function amount1For(a: bigint, b: bigint, l: bigint): bigint {
  const [lo, hi] = a > b ? [b, a] : [a, b]
  return (l * (hi - lo)) / Q96
}

/** LiquidityAmounts.getAmount0ForLiquidity. */
function amount0For(a: bigint, b: bigint, l: bigint): bigint {
  const [lo, hi] = a > b ? [b, a] : [a, b]
  return ((l << 96n) * (hi - lo)) / hi / lo
}

/**
 * Mirrors `_depth(pool, band, up)`: what selling token1 (up) or token0 (down) takes to move the price `band` ticks.
 * `maxSteps`: MamoruActionPolicyV4's walk stops after that many boundaries (MAX_DEPTH_STEPS, otto/mamoru#410); V3's
 * does not (absent).
 */
export async function policyDepth(r: DepthReads, band: number, up: boolean, maxSteps?: number): Promise<bigint> {
  let sp = r.sqrtPriceX96
  let liq = r.liquidity
  const spacing = r.tickSpacing
  const end = clamp(up ? r.tick + band : r.tick - band)
  // Solidity's int division truncates toward zero, as Math.trunc does.
  let b = Math.trunc(r.tick / spacing) * spacing
  if (r.tick < 0 && r.tick % spacing !== 0) b -= spacing
  if (up) b += spacing
  let d = 0n
  for (let steps = 0; ; steps++) {
    const last = up ? b >= end : b <= end
    const sb = sqrtRatioAtTick(last ? end : b)
    const l = liq > 0n ? liq : 0n
    d += up ? amount1For(sp, sb, l) : amount0For(sb, sp, l)
    if (last || (maxSteps !== undefined && steps + 1 >= maxSteps)) return d
    const net = await r.liquidityNet(b)
    liq = up ? liq + net : liq - net
    sp = sb
    b = up ? b + spacing : b - spacing
  }
}

/** Mirrors `_depthIn(pool, p, band, in1)` (V3) and `depthIn` (V4, with `maxSteps`): the depth in the budget's own token, the smaller of the two directions. */
export async function policyDepthIn(r: DepthReads, token0: Address, token1: Address, band: number, in1: boolean, maxSteps?: number): Promise<bigint> {
  let up = await policyDepth(r, band, true, maxSteps)
  let down = await policyDepth(r, band, false, maxSteps)
  if (in1) down = quoteAtTick(clamp(r.tick - band), down, token0, token1)
  else up = quoteAtTick(clamp(r.tick + band), up, token1, token0)
  return up < down ? up : down
}

// ---------------------------------------------------------------- MamoruActionPolicyV5 (otto/mamoru#410)

/** MamoruV5Depth.IMPACT_DIVISOR: one operation may move the price a tenth of the signed band, at least one tick. */
export const V5_IMPACT_DIVISOR = 10

/** MamoruV5Depth.impactTicks. */
export function impactTicks(bandTicks: number): number {
  return Math.max(Math.trunc(bandTicks / V5_IMPACT_DIVISOR), 1)
}

/** What `MamoruV5Depth.depth` reads: DepthReads, the observations the pool holds and its liquidity accumulator. */
export type OpDepthReads = DepthReads & {
  /** `slot0().observationCardinality`: the ring held, not the one asked for. */
  observationCardinality: number
  /** `observe([window, 0])`'s second value: seconds per liquidity, `window` seconds ago and now. */
  secondsPerLiquidityX128: readonly [ago: bigint, now: bigint]
}

const MIN_SQRT = sqrtRatioAtTick(MIN_TICK)
const MAX_SQRT = sqrtRatioAtTick(MAX_TICK)
const U128_MAX = (1n << 128n) - 1n
const U160 = 1n << 160n

/** MamoruV5Depth._walk: what selling token1 (up) or token0 (down) takes to move the price `n` ticks from the exact spot. */
async function opWalk(r: OpDepthReads, cap: bigint, n: number, up: boolean): Promise<bigint> {
  let sp = r.sqrtPriceX96
  const ratio = sqrtRatioAtTick(-n)
  let end = up ? (sp * Q96) / ratio : (sp * ratio + Q96 - 1n) / Q96
  if (end > MAX_SQRT) end = MAX_SQRT
  if (end < MIN_SQRT) end = MIN_SQRT
  let liq = r.liquidity
  let b = Math.trunc(r.tick / r.tickSpacing) * r.tickSpacing
  if (r.tick < 0 && r.tick % r.tickSpacing !== 0) b -= r.tickSpacing
  if (up) b += r.tickSpacing
  let d = 0n
  for (;;) {
    let sb = sqrtRatioAtTick(clamp(b))
    const last = up ? sb >= end : sb <= end
    if (last) sb = end
    const l = liq > cap ? cap : liq > 0n ? liq : 0n
    d += up ? amount1For(sp, sb, l) : amount0For(sb, sp, l)
    if (last) return d > U128_MAX ? U128_MAX : d
    const net = await r.liquidityNet(b)
    liq = up ? liq + net : liq - net
    sp = sb
    b = up ? b + r.tickSpacing : b - r.tickSpacing
  }
}

/** What `MamoruV5Depth.depth` gives for each kind of priced call, in the budget unit. */
export type V5Depth = {
  /** A swap of the budget token: `op` for one operation (all the priced calls of one block timestamp), `flow` for one long window. */
  entry: { op: bigint; flow: bigint }
  /** A swap into the budget token: the live liquidity alone, no ring, no flow. */
  exit: bigint
  /** A mint or increase: the smaller of both directions, with the average's cap. */
  provide: { op: bigint; flow: bigint }
}

/**
 * Mirrors `MamoruV5Depth.depth(pool, token0, token1, bandTicks, window, long, in1, …)` for the three kinds of call. The
 * engine sizes with the policy's own `opRoom` (remote-depth.ts), which also counts what is already used; this is the
 * independent model the contract is held to, on the states of contracts/action-policy/test/fixtures/v5-op-depth.json.
 */
export async function policyOpDepth(r: OpDepthReads, token0: Address, token1: Address, bandTicks: number, window: number, long: number, in1: boolean): Promise<V5Depth> {
  const delta = (((r.secondsPerLiquidityX128[1] - r.secondsPerLiquidityX128[0]) % U160) + U160) % U160
  const mean = delta === 0n ? 0n : (BigInt(window) << 128n) / (delta + BigInt(window) + 1n)
  const worth = async (n: number, up: boolean, cap: bigint) => {
    const d = await opWalk(r, cap, n, up)
    if (up) return in1 ? d : quoteAtTick(clamp(r.tick + n + 1), d, token1, token0)
    return in1 ? quoteAtTick(clamp(r.tick - n), d, token0, token1) : d
  }
  const min = (a: bigint, b: bigint) => (a < b ? a : b)
  const n = impactTicks(bandTicks)
  // The budget token is token1 when `in1`: selling it moves the price up.
  const exit = await worth(n, !in1, U160)
  if (r.observationCardinality <= long) return { entry: { op: 0n, flow: 0n }, exit, provide: { op: 0n, flow: 0n } }
  const entry = { op: await worth(n, in1, mean), flow: await worth(bandTicks, in1, mean) }
  const provide = { op: min(entry.op, await worth(n, !in1, mean)), flow: min(entry.flow, await worth(bandTicks, !in1, mean)) }
  return { entry, exit, provide }
}
