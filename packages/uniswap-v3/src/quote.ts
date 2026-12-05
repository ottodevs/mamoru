import { decodeFunctionResult, encodeFunctionData, parseAbi, type PublicClient } from 'viem'
import { ReasonError, type Address } from '@mamoru/domain'
import { address, baseRegistry, entry, nameOf, type Registry } from '@mamoru/registry'

export const quoterV2Abi = parseAbi([
  'struct QuoteExactInputSingleParams { address tokenIn; address tokenOut; uint256 amountIn; uint24 fee; uint160 sqrtPriceLimitX96; }',
  'function quoteExactInputSingle(QuoteExactInputSingleParams params) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)',
])

export type QuoteRequest = { tokenIn: Address; tokenOut: Address; fee: number; amountIn: bigint; blockNumber: bigint }

/** A quote taken with a price limit: `filled` false when QuoterV2 stopped at the limit before the whole input. */
export type LimitQuote = { amountOut: bigint; sqrtPriceX96After: bigint; filled: boolean }

export type QuoterV2 = {
  readonly registry: Registry
  /** FR-UNI-001: QuoterV2.quoteExactInputSingle at the block of the operation, as an eth_call to this registry's QuoterV2. */
  quoteExactInputSingle(client: PublicClient, q: QuoteRequest): Promise<bigint>
  /**
   * Spec 007 (#151 review P1-3): the same quote with the price limit a swap under MamoruActionPolicyV2 is sent with.
   * QuoterV2 stops at the limit and answers what that partial swap returns; `sqrtPriceX96After` equal to the limit
   * means it did not fill the whole input (`filled` false), so the router would take less than `amountIn`.
   */
  quoteExactInputSingleWithLimit(client: PublicClient, q: QuoteRequest & { sqrtPriceLimitX96: bigint }): Promise<LimitQuote>
}

/**
 * The quoter of one registry. The QuoterV2 address comes from it and from nothing else, and both tokens of a request
 * must be token entries of it: an address from another chain's registry (or no registry) is refused with
 * POLICY_TARGET_NOT_IN_REGISTRY before any RPC, never quoted as some other pair.
 */
export function quoterV2(registry: Registry): QuoterV2 {
  function registryToken(addr: Address, side: 'tokenIn' | 'tokenOut'): Address {
    const name = nameOf(addr, registry)
    if (name === undefined || entry(name, registry).kind !== 'token') {
      throw new ReasonError('POLICY_TARGET_NOT_IN_REGISTRY', `${side} ${addr} is not a token of the ${registry.chain} registry`)
    }
    return addr
  }

  async function quote(client: PublicClient, q: QuoteRequest, sqrtPriceLimitX96: bigint): Promise<{ amountOut: bigint; sqrtPriceX96After: bigint }> {
    const tokenIn = registryToken(q.tokenIn, 'tokenIn')
    const tokenOut = registryToken(q.tokenOut, 'tokenOut')
    const data = encodeFunctionData({
      abi: quoterV2Abi,
      functionName: 'quoteExactInputSingle',
      args: [{ tokenIn, tokenOut, amountIn: q.amountIn, fee: q.fee, sqrtPriceLimitX96 }],
    })
    let raw
    try {
      raw = await client.call({ to: address('QuoterV2', registry), data, blockNumber: q.blockNumber })
    } catch (e) {
      throw new ReasonError('EHG_QUOTE_UNAVAILABLE', (e as Error).message.split('\n')[0])
    }
    if (!raw.data) throw new ReasonError('EHG_QUOTE_UNAVAILABLE', 'empty QuoterV2 answer')
    const [amountOut, sqrtPriceX96After] = decodeFunctionResult({ abi: quoterV2Abi, functionName: 'quoteExactInputSingle', data: raw.data })
    return { amountOut, sqrtPriceX96After }
  }

  async function quoteExactInputSingle(client: PublicClient, q: QuoteRequest): Promise<bigint> {
    return (await quote(client, q, 0n)).amountOut
  }

  async function quoteExactInputSingleWithLimit(client: PublicClient, q: QuoteRequest & { sqrtPriceLimitX96: bigint }): Promise<LimitQuote> {
    if (q.sqrtPriceLimitX96 === 0n) throw new Error('quoteExactInputSingleWithLimit: a zero limit is no limit')
    const r = await quote(client, q, q.sqrtPriceLimitX96)
    return { ...r, filled: r.sqrtPriceX96After !== q.sqrtPriceLimitX96 }
  }
  return { registry, quoteExactInputSingle, quoteExactInputSingleWithLimit }
}

/** @deprecated Bound to `baseRegistry`. Use `quoterV2(registry).quoteExactInputSingle` or `uniswapV3(registry).quoteExactInputSingle`. */
export async function quoteExactInputSingle(client: PublicClient, q: QuoteRequest): Promise<bigint> {
  return quoterV2(baseRegistry).quoteExactInputSingle(client, q)
}

/** @deprecated Bound to `baseRegistry`. Use `quoterV2(registry).quoteExactInputSingleWithLimit`. */
export async function quoteExactInputSingleWithLimit(client: PublicClient, q: QuoteRequest & { sqrtPriceLimitX96: bigint }): Promise<LimitQuote> {
  return quoterV2(baseRegistry).quoteExactInputSingleWithLimit(client, q)
}

/** FR-UNI-002: the minimum out from a fresh quote and the policy tolerance. Never zero. */
export function minOut(quote: bigint, slippageBps: number): bigint {
  const min = (quote * BigInt(10_000 - slippageBps)) / 10_000n
  if (min <= 0n) throw new ReasonError('EHG_QUOTE_UNAVAILABLE', `quote ${quote} leaves no positive minimum`)
  return min
}

const Q96 = 1n << 96n
const Q192 = 1n << 192n
const MAX_UINT256 = (1n << 256n) - 1n
const MAX_TICK = 887272

// Uniswap V3 TickMath, bit by bit.
const TICK_FACTORS: readonly [bigint, bigint][] = [
  [0x2n, 0xfff97272373d413259a46990580e213an],
  [0x4n, 0xfff2e50f5f656932ef12357cf3c7fdccn],
  [0x8n, 0xffe5caca7e10e4e61c3624eaa0941cd0n],
  [0x10n, 0xffcb9843d60f6159c9db58835c926644n],
  [0x20n, 0xff973b41fa98c081472e6896dfb254c0n],
  [0x40n, 0xff2ea16466c96a3843ec78b326b52861n],
  [0x80n, 0xfe5dee046a99a2a811c461f1969c3053n],
  [0x100n, 0xfcbe86c7900a88aedcffc83b479aa3a4n],
  [0x200n, 0xf987a7253ac413176f2b074cf7815e54n],
  [0x400n, 0xf3392b0822b70005940c7a398e4b70f3n],
  [0x800n, 0xe7159475a2c29b7443b29c7fa6e889d9n],
  [0x1000n, 0xd097f3bdfd2022b8845ad8f792aa5825n],
  [0x2000n, 0xa9f746462d870fdf8a65dc1f90e061e5n],
  [0x4000n, 0x70d869a156d2a1b890bb3df62baf32f7n],
  [0x8000n, 0x31be135f97d08fd981231505542fcfa6n],
  [0x10000n, 0x9aa508b5b7a84e1c677de54f3e99bc9n],
  [0x20000n, 0x5d6af8dedb81196699c329225ee604n],
  [0x40000n, 0x2216e584f5fa1ea926041bedfe98n],
  [0x80000n, 0x48a170391f7dc42444e8fa2n],
]

export function sqrtRatioAtTick(tick: number): bigint {
  const abs = BigInt(Math.abs(tick))
  if (abs > BigInt(MAX_TICK)) throw new Error(`tick ${tick} out of bounds`)
  let ratio = (abs & 1n) !== 0n ? 0xfffcb933bd6fad37aa2d162d1a594001n : 1n << 128n
  for (const [bit, factor] of TICK_FACTORS) if ((abs & bit) !== 0n) ratio = (ratio * factor) >> 128n
  if (tick > 0) ratio = MAX_UINT256 / ratio
  return (ratio >> 32n) + (ratio % (1n << 32n) === 0n ? 0n : 1n)
}

function liquidity0(sqrtA: bigint, sqrtB: bigint, amount0: bigint): bigint {
  return (amount0 * ((sqrtA * sqrtB) / Q96)) / (sqrtB - sqrtA)
}

function liquidity1(sqrtA: bigint, sqrtB: bigint, amount1: bigint): bigint {
  return (amount1 * Q96) / (sqrtB - sqrtA)
}

function amount0Of(sqrtA: bigint, sqrtB: bigint, liquidity: bigint): bigint {
  return ((liquidity << 96n) * (sqrtB - sqrtA)) / sqrtB / sqrtA
}

function amount1Of(sqrtA: bigint, sqrtB: bigint, liquidity: bigint): bigint {
  return (liquidity * (sqrtB - sqrtA)) / Q96
}

export type MintQuote = { liquidity: bigint; amount0: bigint; amount1: bigint; amount0Min: bigint; amount1Min: bigint }

/**
 * FR-UNI-003: what a mint at the current price will take from each token,
 * and minimums from those amounts and the policy tolerance.
 */
export function quoteMint(p: {
  sqrtPriceX96: bigint
  tickLower: number
  tickUpper: number
  amount0Desired: bigint
  amount1Desired: bigint
  slippageBps: number
}): MintQuote {
  const a = sqrtRatioAtTick(p.tickLower)
  const b = sqrtRatioAtTick(p.tickUpper)
  const s = p.sqrtPriceX96
  let liquidity: bigint
  let amount0 = 0n
  let amount1 = 0n
  if (s <= a) {
    liquidity = liquidity0(a, b, p.amount0Desired)
    amount0 = amount0Of(a, b, liquidity)
  } else if (s < b) {
    const l0 = liquidity0(s, b, p.amount0Desired)
    const l1 = liquidity1(a, s, p.amount1Desired)
    liquidity = l0 < l1 ? l0 : l1
    amount0 = amount0Of(s, b, liquidity)
    amount1 = amount1Of(a, s, liquidity)
  } else {
    liquidity = liquidity1(a, b, p.amount1Desired)
    amount1 = amount1Of(a, b, liquidity)
  }
  const keep = BigInt(10_000 - p.slippageBps)
  const amount0Min = (amount0 * keep) / 10_000n
  const amount1Min = (amount1 * keep) / 10_000n
  if (liquidity <= 0n || amount0Min <= 0n || amount1Min <= 0n) {
    throw new ReasonError('EHG_QUOTE_UNAVAILABLE', 'the mint leaves a zero minimum on one side')
  }
  return { liquidity, amount0, amount1, amount0Min, amount1Min }
}

/** Raw units of token0 worth `amount1` raw units of token1 at `sqrtPriceX96`. */
export function token1InToken0(amount1: bigint, sqrtPriceX96: bigint): bigint {
  return (amount1 * Q192) / (sqrtPriceX96 * sqrtPriceX96)
}

/** Raw units of token1 worth `amount0` raw units of token0 at `sqrtPriceX96`. */
export function token0InToken1(amount0: bigint, sqrtPriceX96: bigint): bigint {
  return (amount0 * sqrtPriceX96 * sqrtPriceX96) / Q192
}

/** Ticks of a range of `widthTicks` centred on `tick`, on the pool spacing. */
export function rangeAround(tick: number, widthTicks: number, spacing: number): { tickLower: number; tickUpper: number } {
  const half = Math.floor(widthTicks / 2 / spacing) * spacing
  const base = Math.floor(tick / spacing) * spacing
  return { tickLower: base - half, tickUpper: base + half + spacing }
}

/**
 * otto/mamoru#564: what the position manager takes for `amount0Desired`/`amount1Desired` over [tickLower, tickUpper] at
 * `sqrtPriceX96`: LiquidityAmounts.getLiquidityForAmounts then getAmountsForLiquidity, the arithmetic
 * MamoruActionPolicy's `_checkProvide` runs at validation against the op's minimums.
 */
export function providedAt(sqrtPriceX96: bigint, tickLower: number, tickUpper: number, amount0Desired: bigint, amount1Desired: bigint): { amount0: bigint; amount1: bigint } {
  const a = sqrtRatioAtTick(tickLower)
  const b = sqrtRatioAtTick(tickUpper)
  const s = sqrtPriceX96
  if (s <= a) return { amount0: amount0Of(a, b, liquidity0(a, b, amount0Desired)), amount1: 0n }
  if (s >= b) return { amount0: 0n, amount1: amount1Of(a, b, liquidity1(a, b, amount1Desired)) }
  const l0 = liquidity0(s, b, amount0Desired)
  const l1 = liquidity1(a, s, amount1Desired)
  const l = l0 < l1 ? l0 : l1
  return { amount0: amount0Of(s, b, l), amount1: amount1Of(a, s, l) }
}

/**
 * otto/mamoru#564: ticks of price movement a mint or increase's minimums tolerate around the tick they are quoted at,
 * on top of `slippageBps`. An op is validated over ~4 blocks after its prepare block and lands by ~6. Measured on Base
 * USDC/cbBTC/500 (the pool of the refusals; 400 random blocks over the 7 days to 5 Dec 2026), the largest move within 6
 * blocks was ≤ 3 ticks (about what 50 bps alone tolerated near an edge) 86.5% of the time, ≤ 10 ticks 96.3%, ≤ 20
 * ticks 99.8%. 10 lets ~96% of entries validate at the first try; a refused one is quoted again (Engine, PROVIDE_REQUOTES).
 * What a deposit can lose inside the band is second order in the move (~0.04 bps of its value at 12 ticks). Override
 * per policy with `execution.provideToleranceTicks`.
 */
export const PROVIDE_TOLERANCE_TICKS = 10
/** The largest tolerance a policy may set: beyond it the minimums stop meaning much (one tick is ~1 bp of price). */
export const MAX_PROVIDE_TOLERANCE_TICKS = 50

/**
 * otto/mamoru#564: `quoteMint` with minimums that survive `toleranceTicks` of price movement from `tick` (the tick of
 * `sqrtPriceX96`). Validation (MamoruActionPolicy `_checkProvide`) and execution (the position manager) both recompute
 * what the position takes at their own spot. With the desired amounts fixed, what it takes of token0 never rises with
 * the price and what it takes of token1 never falls, so the least each side can take with the spot anywhere in
 * [tick − K, tick + K] is token0 at the top of that band and token1 at its bottom. Each minimum is that amount less
 * `slippageBps`. The band stays strictly inside the position (outside it one side is zero); a side whose band minimum
 * rounds to zero keeps the at-spot minimum. A spot outside the position is refused as `quoteMint` refuses it. Every
 * minimum is positive or the quote is refused (EHG_QUOTE_UNAVAILABLE), and none is above `quoteMint`'s.
 */
export function quoteProvide(p: {
  sqrtPriceX96: bigint
  tick: number
  tickLower: number
  tickUpper: number
  amount0Desired: bigint
  amount1Desired: bigint
  slippageBps: number
  toleranceTicks: number
}): MintQuote {
  const k = p.toleranceTicks
  if (!Number.isInteger(k) || k < 0 || k > MAX_PROVIDE_TOLERANCE_TICKS) throw new ReasonError('EHG_QUOTE_UNAVAILABLE', `provide tolerance ${k} ticks is not an integer in [0, ${MAX_PROVIDE_TOLERANCE_TICKS}]`)
  const spot = quoteMint(p)
  const a = sqrtRatioAtTick(p.tickLower)
  const b = sqrtRatioAtTick(p.tickUpper)
  const s = p.sqrtPriceX96
  if (k === 0 || s <= a || s >= b) return spot
  // The band in sqrt prices: ticks tick − K .. tick + K (the top of tick + K is tick + K + 1), clipped one tick inside
  // the position, and never narrower than the spot itself.
  const lowTick = Math.max(p.tick - k, p.tickLower + 1)
  const highTick = Math.min(p.tick + k + 1, p.tickUpper - 1)
  const lo = sqrtRatioAtTick(lowTick) < s ? sqrtRatioAtTick(lowTick) : s
  const hi = sqrtRatioAtTick(highTick) > s ? sqrtRatioAtTick(highTick) : s
  const keep = BigInt(10_000 - p.slippageBps)
  const band0 = (providedAt(hi, p.tickLower, p.tickUpper, p.amount0Desired, p.amount1Desired).amount0 * keep) / 10_000n
  const band1 = (providedAt(lo, p.tickLower, p.tickUpper, p.amount0Desired, p.amount1Desired).amount1 * keep) / 10_000n
  const amount0Min = band0 > 0n && band0 < spot.amount0Min ? band0 : spot.amount0Min
  const amount1Min = band1 > 0n && band1 < spot.amount1Min ? band1 : spot.amount1Min
  return { ...spot, amount0Min, amount1Min }
}
