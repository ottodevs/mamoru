import { describe, expect, test } from 'bun:test'
import { archiveUrls, redact } from '../cli/archive.ts'
import { conservadorLiveV2, conservadorLiveV6, policyHash } from '@mamoru/policy'
import { baseRegistry, entry } from '@mamoru/registry'
import { sqrtRatioAtTick, token0InToken1 } from '@mamoru/uniswap-v3/quote'
import { countersBack, decodeDataset, encodeDataset } from './dataset.ts'
import { POOLS, syntheticDataset } from './fixtures.ts'
import { twapTick } from './observe.ts'
import { runBacktest } from './run.ts'
import type { PoolSample } from './types.ts'
import { accrue, accrued, accruedX128, apply, chargedOf, swapOut, type SimPosition, type World } from './world.ts'

const USDC = 1_000_000n
const Q128 = 1n << 128n
/** A replay is CPU bound: on a busy machine a run can take several times its usual second. */
const SLOW = 60_000
const DEPOSIT = 1_000n * USDC
/** Fee growth per sample sized so the three positions of a 1,000 USDC account earn about a cent each per hour. */
const GROWTH = [1n << 103n, 1n << 104n, 1n << 96n] as const

function sample(over: Partial<PoolSample> = {}): PoolSample {
  return { sqrtPriceX96: sqrtRatioAtTick(0), tick: 0, liquidity: 1_000_000n, feeGrowthGlobal0X128: 0n, feeGrowthGlobal1X128: 0n, tickCumulative: 0n, ...over }
}

function position(over: Partial<SimPosition> = {}): SimPosition {
  return { tokenId: 1n, pool: POOLS[0], tickLower: -100, tickUpper: 100, liquidity: 1_000_000n, owed0: 0n, owed1: 0n, ...over }
}

describe('fee accrual', () => {
  const a = sample()
  const b = sample({ feeGrowthGlobal0X128: 4n * Q128, feeGrowthGlobal1X128: 10n * Q128 })

  test('in range at both ends: the position takes its share of the growth, diluted by itself', () => {
    // Same liquidity as the pool: half of what the pool paid per unit.
    expect(accrued(position(), a, b)).toEqual({ fees0: 2_000_000n, fees1: 5_000_000n })
    // A position that is a thousandth of the pool barely dilutes: almost the full growth per unit.
    expect(accrued(position({ liquidity: 1_000n }), a, b)).toEqual({ fees0: 3_996n, fees1: 9_990n })
    // The replay of a recorded account: the active liquidity has it already, and it takes its share whole.
    const whole = accruedX128(position({ liquidity: 1_000n }), a, b, true)
    expect([whole.fees0X128, whole.fees1X128].map((f) => f / Q128)).toEqual([4_000n, 10_000n])
  })

  test('in range at one end earns half, at neither end nothing', () => {
    expect(accrued(position(), a, { ...b, tick: 100 })).toEqual({ fees0: 1_000_000n, fees1: 2_500_000n })
    expect(accrued(position(), { ...a, tick: -101 }, { ...b, tick: 100 })).toEqual({ fees0: 0n, fees1: 0n })
  })

  test('with the counters of both ticks it earns what the pool counted inside its range, crossed or not', () => {
    // The price left through the upper tick when the pool had counted 3, came back at 7, and it ends at 10.
    const [was, is] = [sample({ outside: { [-100]: [Q128, 0n], [100]: [0n, 0n] } }), sample({ feeGrowthGlobal0X128: 10n * Q128, outside: { [-100]: [Q128, 0n], [100]: [4n * Q128, 0n] } })]
    expect(accruedX128(position(), was, is, true).fees0X128 / Q128).toBe(6_000_000n)
    // Diluted by itself when it was never in the pool.
    expect(accrued(position(), was, is).fees0).toBe(3_000_000n)
    // Out at the end: up to the crossing. Half of all would be 5.
    const gone = { ...is, tick: 100, outside: { [-100]: [Q128, 0n], [100]: [3n * Q128, 0n] } } as const
    expect(accruedX128(position(), was, gone, true).fees0X128 / Q128).toBe(3_000_000n)
    // Below it at both ends, and it was inside in between.
    const [under, still] = [{ ...was, tick: -101 }, { ...is, tick: -101, outside: { [-100]: [3n * Q128, 0n], [100]: [0n, 0n] } }] as const
    expect(accruedX128(position(), under, still, true).fees0X128 / Q128).toBe(2_000_000n)
    // One tick not read at one end, whichever: the estimate, as without them.
    expect(accruedX128(position(), was, { ...gone, outside: { [-100]: [Q128, 0n] } }, true).fees0X128 / Q128).toBe(5_000_000n)
    expect(accruedX128(position(), { ...was, outside: { [100]: [0n, 0n] } }, is, true).fees0X128 / Q128).toBe(10_000_000n)
    // On its lower tick it is inside, and each token has its own counters.
    const edge = [sample({ tick: -100, outside: { [-100]: [Q128, 2n * Q128], [100]: [0n, 0n] } }), sample({ tick: -100, feeGrowthGlobal0X128: 10n * Q128, feeGrowthGlobal1X128: 8n * Q128, outside: { [-100]: [3n * Q128, 5n * Q128], [100]: [0n, 0n] } })] as const
    const both = accruedX128(position(), ...edge, true)
    expect([both.fees0X128, both.fees1X128].map((f) => f / Q128)).toEqual([8_000_000n, 5_000_000n])
  })

  test('fractions of a unit carry over, so a small position earns what the sum of its intervals is worth', () => {
    // A third of a raw unit per interval: nothing in any single one, one unit every three.
    const p = position({ liquidity: 1n })
    const big = sample({ liquidity: 10n ** 30n })
    const step = Q128 / 3n
    let last = big
    let earned = 0n
    for (let i = 1; i <= 9; i++) {
      const next = { ...big, feeGrowthGlobal0X128: step * BigInt(i) }
      expect(accrued(p, last, next).fees0).toBe(0n)
      earned += accrue(p, last, next).fees0
      last = next
    }
    expect(earned).toBe(2n)
    expect(p.owed0).toBe(2n)
  })

  test('the counters wrap like the chain uint256', () => {
    const top = (1n << 256n) - Q128
    expect(accrued(position(), sample({ feeGrowthGlobal0X128: top }), sample({ feeGrowthGlobal0X128: Q128 }))).toEqual({ fees0: 1_000_000n, fees1: 0n })
  })
})

describe('swap model', () => {
  const e = entry('pool:USDC/cbBTC/500', baseRegistry)
  const s = sample({ sqrtPriceX96: sqrtRatioAtTick(-67_420), tick: -67_420, liquidity: 2_225_251_034_900n })

  test('a small swap pays the pool fee and almost no impact', () => {
    const out = swapOut(e, s, 'USDC', 100n * USDC)
    const spot = token0InToken1(100n * USDC, s.sqrtPriceX96)
    expect(out).toBeLessThan(spot)
    // 0.05% fee; impact stays under one basis point at this size.
    expect((spot - out) * 10_000n / spot).toBeLessThanOrEqual(5n)
  })

  test('the output matches the pool arithmetic for one range, to the unit', () => {
    // SwapMath for an exact input inside one range, written out with its own rounding: fee off the input, next
    // price rounded up for token0 in and down for token1 in, output rounded down.
    const Q96 = 1n << 96n
    const L = s.liquidity
    const sp = s.sqrtPriceX96
    const net0 = (250n * USDC * 999_500n) / 1_000_000n
    const den = (L << 96n) + net0 * sp
    const next0 = ((L << 96n) * sp + den - 1n) / den
    expect(swapOut(e, s, 'USDC', 250n * USDC)).toBe((L * (sp - next0)) / Q96)
    const btc = 250_000n
    const net1 = (btc * 999_500n) / 1_000_000n
    const next1 = sp + (net1 * Q96) / L
    expect(swapOut(e, s, 'cbBTC', btc)).toBe(((L << 96n) * (next1 - sp)) / next1 / sp)
    expect(swapOut(e, s, 'USDC', 0n)).toBe(0n)
  })

  test('a replay pays for a mint what the pool takes, rounded up and never more than it was given', () => {
    const [lower, upper] = [-67_600, -67_250], Q96 = 1n << 96n, [a, sp, b] = [sqrtRatioAtTick(lower), s.sqrtPriceX96, sqrtRatioAtTick(upper)]
    const give = { USDC: 5_000n * USDC, cbBTC: 7_000_000n }
    const mint = (charged: boolean) => {
      const w = { balances: { ...give }, positions: [], nextTokenId: 1n } as unknown as World
      expect(apply(w, { kind: 'enter_mint', pool: 'pool:USDC/cbBTC/500', grant: 'a', tickLower: lower, tickUpper: upper, amount0Desired: give.USDC, amount1Desired: give.cbBTC } as unknown as Parameters<typeof apply>[1], s, 0, 100, [], charged).ok).toBe(true)
      return { L: w.positions[0]!.liquidity, usdc: give.USDC - w.balances.USDC!, btc: give.cbBTC - w.balances.cbBTC! }
    }
    const [quoted, taken] = [mint(false), mint(true)]
    // The least the pool can be given for that liquidity, in whole units: x * b * sp >= L * 2^96 * (b - sp), y * 2^96 >= L * (sp - a).
    const enough = (x: bigint, y: bigint) => [x * b * sp >= (taken.L << 96n) * (b - sp), y * Q96 >= taken.L * (sp - a)]
    expect(enough(taken.usdc, taken.btc)).toEqual([true, true])
    expect(enough(taken.usdc - 1n, taken.btc - 1n)).toEqual([false, false])
    expect(taken).toEqual({ L: quoted.L, usdc: quoted.usdc + 1n, btc: quoted.btc + 1n })
    expect(taken.usdc <= give.USDC && taken.btc <= give.cbBTC).toBe(true)
    // Out of the range only one of the two is taken.
    expect(chargedOf(sqrtRatioAtTick(-68_000), lower, upper, 10n ** 12n).amount1).toBe(0n)
    expect(chargedOf(sqrtRatioAtTick(-67_000), lower, upper, 10n ** 12n).amount0).toBe(0n)
  })
  test('a large swap moves the price against itself, in both directions', () => {
    const big = swapOut(e, s, 'USDC', 1_000_000n * USDC)
    const small = swapOut(e, s, 'USDC', 1_000n * USDC)
    expect(big * 1_000n).toBeLessThan(small * 1_000_000n)
    const back = swapOut(e, s, 'cbBTC', small)
    expect(back).toBeLessThan(1_000n * USDC)
    expect(back).toBeGreaterThan(998n * USDC)
  })
})

describe('dataset', () => {
  test('a script that reads the past has no node of its own: with none given it stops', () => {
    const was = process.env.BACKFILL_RPC_URL
    try {
      for (const none of [undefined, '', ' , ']) {
        if (none === undefined) delete process.env.BACKFILL_RPC_URL
        else process.env.BACKFILL_RPC_URL = none
        expect(archiveUrls).toThrow('BACKFILL_RPC_URL is not set')
      }
      process.env.BACKFILL_RPC_URL = 'http://127.0.0.1:1/a, http://127.0.0.1:1/b'
      expect(archiveUrls()).toEqual(['http://127.0.0.1:1/a', 'http://127.0.0.1:1/b'])
      // What is no URL can still be a key: it is told by its place.
      for (const odd of ['5a7e-key', 'ftp://node/5a7e-key', 'node.example/5a7e-key']) {
        process.env.BACKFILL_RPC_URL = `http://127.0.0.1:1/a, ${odd}`
        expect(archiveUrls).toThrow(/^entry 2 of BACKFILL_RPC_URL is not an http\(s\) URL$/)
      }
      expect(redact(new Error('no answer from https://node.example/5a7e-key at block 1\nhttps://node.example/5a7e-key'))).toBe('no answer from <url> at block 1')
    } finally {
      if (was === undefined) delete process.env.BACKFILL_RPC_URL
      else process.env.BACKFILL_RPC_URL = was
    }
  })

  test('a fee counter that goes back names both blocks: one of them has the state of another', () => {
    const at = (block: number, ...pools: (Partial<PoolSample> | null)[]) => ({ block, hash: `0x${block}` as const, time: block, baseFeeWei: 0n, pools: pools.map((p) => p && sample(p)) })
    const g0 = (feeGrowthGlobal0X128: bigint) => ({ feeGrowthGlobal0X128 })
    const g1 = (feeGrowthGlobal1X128: bigint) => ({ feeGrowthGlobal1X128 })
    expect(countersBack([at(1, g0(5n), g1(5n)), at(2, g0(5n), g1(6n)), at(3, g0(9n), g1(7n))])).toEqual([])
    expect(countersBack([at(1, g0(5n)), at(2, g0(9n)), at(3, g0(7n)), at(4, g0(8n))])).toEqual([2, 3])
    // In the other token, of the second pool, over a sample that does not have it.
    expect(countersBack([at(1, {}, g1(5n)), at(2, {}, null), at(3, {}, g1(4n))])).toEqual([1, 3])
    // It wraps at 2^256: that is an advance.
    expect(countersBack([at(1, g0(2n ** 256n - 1n)), at(2, g0(3n))])).toEqual([])
  })
  test('round trips through its file form and refuses changed content', () => {
    const ds = syntheticDataset({ samples: 5, growth: [3n, 5n, 7n] })
    const file = JSON.parse(JSON.stringify(encodeDataset(ds)))
    expect(decodeDataset(file)).toEqual(ds)
    file.samples[2].p[1][1] += 1
    expect(() => decodeDataset(file)).toThrow(/hashes to/)
  })

  test('the TWAP is the mean tick over the policy window', () => {
    const ds = syntheticDataset({ samples: 20, tick: (_k, i) => (i < 10 ? 0 : 100) })
    expect(twapTick(ds, 1, 5, 1800)).toBe(-67_420)
    // Six samples back covers 1800 s: three flat, three at +100 after the jump at sample 10.
    expect(twapTick(ds, 1, 12, 1800)).toBe(-67_420 + 50)
    expect(twapTick(ds, 1, 19, 1800)).toBe(-67_420 + 100)
  })

  test('a mean tick that is not whole rounds toward negative infinity, as the pool oracle does', () => {
    // Stable pool at tick 9, then one sample at 8 inside a 1800 s window: mean 8.83, and -0.17 when shifted below zero.
    const up = syntheticDataset({ samples: 20, tick: (_k, i) => (i === 12 ? -1 : 0) })
    expect(twapTick(up, 0, 14, 1800)).toBe(8)
    const down = syntheticDataset({ samples: 20, tick: (_k, i) => (i === 12 ? -10 : -9) })
    expect(twapTick(down, 0, 14, 1800)).toBe(-1)
  })
})

describe('run', () => {
  test('a flat market: the live policy enters its three buckets and keeps the deposit', () => {
    const r = runBacktest(syntheticDataset({ samples: 60 }), conservadorLiveV2, { deposit: DEPOSIT })
    expect(r.policyHash).toBe(policyHash(conservadorLiveV2))
    expect(r.metrics.operations.enter_mint).toBe(3)
    expect(r.metrics.operations.enter_swap).toBe(3)
    expect(r.metrics.operations.rerange).toBe(0)
    expect(r.metrics.discarded).toBe(0)
    expect(r.metrics.timeInRangeBps).toBe(10_000)
    // No fees and no price move: the cost is swap fees and gas, under 0.2% of the deposit.
    expect(r.metrics.fees).toBe(0n)
    expect(r.metrics.net).toBeLessThan(0n)
    expect(-r.metrics.net).toBeLessThan(DEPOSIT / 500n)
    expect(r.reasons.DECIDE_IN_RANGE).toBeGreaterThan(40)
    expect(r.series.value).toHaveLength(60)
  }, SLOW)

  test('fee growth is earned, harvested once it beats the cost, and counted', () => {
    const growth = GROWTH
    const flat = runBacktest(syntheticDataset({ samples: 400 }), conservadorLiveV2, { deposit: DEPOSIT })
    const paid = runBacktest(syntheticDataset({ samples: 400, growth }), conservadorLiveV2, { deposit: DEPOSIT })
    expect(paid.metrics.fees).toBeGreaterThan(0n)
    expect(paid.metrics.end).toBeGreaterThan(flat.metrics.end)
    expect(paid.metrics.operations.harvest).toBeGreaterThan(0)
    const harvested = paid.ops.filter((o) => o.kind === 'harvest').reduce((n, o) => n + o.feesValue, 0n)
    expect(harvested).toBeGreaterThan(0n)
    expect(harvested).toBeLessThanOrEqual(paid.metrics.fees)
    for (const s of paid.sessions) expect(s.exhausted).toBe(false)
  }, SLOW)

  /** conservador-live-v2 with the 2.0.0 convert-any limit of 64 in every pool, whatever the cap. */
  const tight = { ...conservadorLiveV2, session: { ...conservadorLiveV2.session, grants: conservadorLiveV2.session.grants.map((g) => (g.name === 'convert-any' ? { ...g, usageLimit: 64, usageByCap: undefined } : g)) } }
  // Fees that clear the bar at every review: more harvests in one session window than a convert-any limit of 64.
  const busy = () => syntheticDataset({ samples: 300, growth: [1n << 110n, 1n << 126n, 1n << 100n] })

  test('a strategy that harvests more often than its grant allows is flagged', () => {
    const ds = busy()
    const r = runBacktest(ds, tight, { deposit: DEPOSIT, sessions: 'report' })
    const s = r.sessions.find((x) => x.grant === 'convert-any:pool:USDC/USDT/100')!
    expect(s.limit).toBe(64)
    expect(s.peakPerWindow).toBeGreaterThan(64)
    expect(s.exhausted).toBe(true)
    // Enforced, as on chain: the grant stops at its limit and the rest are refused.
    const e = runBacktest(ds, tight, { deposit: DEPOSIT })
    expect(e.sessions.find((x) => x.grant === 'convert-any:pool:USDC/USDT/100')).toMatchObject({ peakPerWindow: 64, exhausted: false })
    expect(e.metrics.refused).toBeGreaterThan(0)
    expect(e.reasons.SESSION_USAGE_SPENT).toBe(e.metrics.refused)
  }, SLOW)

  test('#149: the live limits are sized at the account cap, and the same harvests fit them', () => {
    const r = runBacktest(busy(), conservadorLiveV2, { deposit: DEPOSIT })
    expect(r.sessions.find((x) => x.grant === 'convert-any:pool:USDC/USDT/100')?.limit).toBe(1_000)
    expect(runBacktest(busy(), conservadorLiveV2, { deposit: DEPOSIT, capUsdc: 100_000n * USDC, sessions: 'report' }).sessions.find((x) => x.grant === 'convert-any:pool:USDC/USDT/100')?.limit).toBe(32_000)
    expect(r.reasons.SESSION_USAGE_SPENT).toBeUndefined()
  }, SLOW)

  test('#149: an owner who renews when the app offers it at 80% is never refused for usage', () => {
    const ds = busy()
    const r = runBacktest(ds, tight, { deposit: DEPOSIT, usageRefresh: { atBps: 8_000, delaySeconds: 600 } })
    expect(r.usageRefreshes).toBeGreaterThan(0)
    expect(r.reasons.SESSION_USAGE_SPENT).toBeUndefined()
    // Each window starts with all its uses: the peak of one window stays under the limit.
    for (const s of r.sessions) expect(s.exhausted).toBe(false)
    expect(r.sessions.find((x) => x.grant === 'convert-any:pool:USDC/USDT/100')!.uses).toBeGreaterThan(64)
    // A tap that comes too late (a day, over 300 samples of 5 minutes) leaves the grant spent in between.
    const late = runBacktest(ds, tight, { deposit: DEPOSIT, usageRefresh: { atBps: 8_000, delaySeconds: 86_400 } })
    expect(late.reasons.SESSION_USAGE_SPENT).toBeGreaterThan(0)
  }, SLOW)

  test('#149: an entry total the swaps outgrow is refused as the chain refuses it', () => {
    // A swap total of 1 bp of the cap: the first entry swap of every bucket is over it.
    const small = { ...conservadorLiveV2, session: { ...conservadorLiveV2.session, caps: conservadorLiveV2.session.caps.map((c) => (c.name.endsWith('SwapTotal') ? { ...c, bpsOfDeposit: 1 } : c)) } }
    const ds = syntheticDataset({ samples: 40 })
    const e = runBacktest(ds, small, { deposit: DEPOSIT })
    expect(e.reasons.POLICY_DENIED_CUMULATIVE).toBeGreaterThan(0)
    expect(e.metrics.operations.enter_swap).toBe(0)
    const r = runBacktest(ds, small, { deposit: DEPOSIT, sessions: 'report' })
    const s = r.sessions.find((x) => x.grant.startsWith('enter-swap'))!
    expect(s.peakSpentBps).toBeGreaterThan(10_000)
    expect(s.exhausted).toBe(true)
    // An owner who renews from the row at 80% of a cap: a total of 30% of the cap per window, so each entry swap
    // (half of a bucket's share) opens the next window, and nothing is refused.
    const third = { ...conservadorLiveV2, session: { ...conservadorLiveV2.session, caps: conservadorLiveV2.session.caps.map((c) => (c.name.endsWith('SwapTotal') ? { ...c, bpsOfDeposit: 3_000 } : c)) } }
    const renewing = runBacktest(syntheticDataset({ samples: 120 }), third, { deposit: DEPOSIT, usageRefresh: { atBps: 8_000, delaySeconds: 0 } })
    expect(renewing.usageRefreshes).toBeGreaterThan(0)
    expect(renewing.reasons.POLICY_DENIED_CUMULATIVE).toBeUndefined()
    // The live totals cover the same entries.
    const live = runBacktest(ds, conservadorLiveV2, { deposit: DEPOSIT })
    expect(live.reasons.POLICY_DENIED_CUMULATIVE).toBeUndefined()
    expect(live.metrics.operations.enter_swap).toBeGreaterThan(0)
  }, SLOW)

  test('a price that walks out of the range is re-ranged after the cooldown, and that costs against holding', () => {
    // cbBTC pool drifts 4 ticks per sample: out of a 2000-tick range in about 250 samples.
    const ds = syntheticDataset({ samples: 700, tick: (k, i) => (k === 1 ? 4 * i : 0) })
    const r = runBacktest(ds, conservadorLiveV2, { deposit: DEPOSIT })
    expect(r.metrics.operations.rerange).toBeGreaterThan(0)
    expect(r.ops.find((o) => o.kind === 'rerange')).toMatchObject({ pool: 'pool:USDC/cbBTC/500', code: 'DECIDE_RANGE_ADJUST' })
    expect(r.metrics.timeInRangeBps).toBeGreaterThan(9_000)
    // A one-way drift is the textbook loss against holding the entry mix.
    expect(r.metrics.vsHodl).toBeLessThan(0n)
  }, SLOW)

  test('same dataset, policy and config give the same hash; a change in any of them does not', () => {
    const ds = syntheticDataset({ samples: 80, growth: GROWTH })
    const a = runBacktest(ds, conservadorLiveV2, { deposit: DEPOSIT })
    expect(runBacktest(ds, conservadorLiveV2, { deposit: DEPOSIT }).resultHash).toBe(a.resultHash)
    expect(runBacktest(ds, conservadorLiveV2, { deposit: DEPOSIT + 1n }).resultHash).not.toBe(a.resultHash)
    const wider = { ...conservadorLiveV2, range: { ...conservadorLiveV2.range, widthTicks: 4000 } }
    expect(runBacktest(ds, wider, { deposit: DEPOSIT }).resultHash).not.toBe(a.resultHash)
  }, SLOW)

  test('what the replay of an account needed (otto/mamoru#623) changes no other run: the hashes are the ones from before it', () => {
    const ds = syntheticDataset({ samples: 700, growth: GROWTH, tick: (k, i) => (k === 1 ? 4 * i : 0) })
    const hashOf = (policy: Parameters<typeof runBacktest>[1], more: object = {}) => runBacktest(ds, policy, { deposit: DEPOSIT, ...more }).resultHash
    expect(hashOf(conservadorLiveV2)).toBe('0x4ddf15f6724d4c0147c4b8ec8a21a1424f857f58e45105c44b69e73f64dbd007')
    expect(hashOf(conservadorLiveV2, { harvest: { kind: 'savings', k: 5 } })).toBe('0x6923f1a0406170253ae185dc0c31116b136b9a2ed07655c9e3d7d5ceefff5d36')
    expect(hashOf(conservadorLiveV6)).toBe('0xc5380b63f0c9d446bf5f5313e8eb72c69a57ebe93dffceea898c219da38d853b')
  }, SLOW)

  test('a later deposit is counted as money in, for the run and for the benchmark alike', () => {
    const ds = syntheticDataset({ samples: 120 })
    const r = runBacktest(ds, conservadorLiveV2, { deposit: DEPOSIT, topUps: [{ at: 40, amount: DEPOSIT / 2n }] })
    expect(r.metrics.start).toBe(DEPOSIT + DEPOSIT / 2n)
    expect(r.series.value[39]! < DEPOSIT).toBe(true)
    expect(r.series.value[40]! > DEPOSIT + DEPOSIT / 3n).toBe(true)
    // Flat market: the benchmark holds exactly what went in.
    const drift = r.series.hodl.at(-1)! - r.metrics.start
    expect((drift < 0n ? -drift : drift) < r.metrics.start / 10_000n).toBe(true)
    expect(-r.metrics.net).toBeLessThan(r.metrics.start / 300n)
  }, SLOW)

  test('a deposit due at a sample the run steps over lands at the next one', () => {
    const ds = syntheticDataset({ samples: 60 })
    const holed = { ...ds, samples: ds.samples.map((x, i) => (i === 40 ? { ...x, pools: x.pools.map((p, k) => (k === 2 ? null : p)) } : x)) }
    const r = runBacktest(holed, conservadorLiveV2, { deposit: DEPOSIT, topUps: [{ at: 40, amount: DEPOSIT }] })
    expect(r.window.gaps).toBe(1)
    expect(r.metrics.start).toBe(2n * DEPOSIT)
    expect(r.series.value.at(-1)! > DEPOSIT + DEPOSIT / 2n).toBe(true)
  }, SLOW)

  test('drawdown and worst week follow the value of the account', () => {
    // cbBTC falls 6% (600 ticks) over a day, flat before and after; 40% of the account sits in that bucket.
    const ds = syntheticDataset({ samples: 3 * 288, tick: (k, i) => (k === 1 ? 2 * Math.max(0, Math.min(300, i - 288)) : 0) })
    const r = runBacktest(ds, conservadorLiveV2, { deposit: DEPOSIT })
    expect(r.metrics.maxDrawdownBps).toBeGreaterThan(50)
    expect(r.metrics.maxDrawdownBps).toBeLessThan(400)
    // The whole run is shorter than a week: the worst week is the same fall.
    expect(r.metrics.worstWeekBps).toBeGreaterThan(50)
    expect(r.metrics.worstWeekBps).toBeLessThanOrEqual(r.metrics.maxDrawdownBps)
  }, SLOW)

  test('sessions nobody renews refuse everything after their first window', () => {
    // 31 days of samples one hour apart; the price walks out of the cbBTC range in the second month.
    const ds = syntheticDataset({ samples: 31 * 24 + 48, step: 3600, tick: (k, i) => (k === 1 && i > 30 * 24 ? 60 * (i - 30 * 24) : 0) })
    // A 30-day approval, so the window ends inside the dataset (the live policy's lasts a year).
    const monthly = { ...conservadorLiveV2, session: { ...conservadorLiveV2.session, validitySeconds: 30 * 86_400 } }
    const renewed = runBacktest(ds, monthly, { deposit: DEPOSIT })
    const once = runBacktest(ds, monthly, { deposit: DEPOSIT, sessionRenewal: 'once' })
    expect(renewed.metrics.operations.rerange).toBeGreaterThan(0)
    expect(once.metrics.operations.rerange).toBe(0)
    expect(once.reasons.SESSION_EXPIRED).toBeGreaterThan(0)
    expect(once.resultHash).not.toBe(renewed.resultHash)
  }, SLOW)

  test('a policy pool the dataset lacks is refused before the run', () => {
    const ds = syntheticDataset({ samples: 3 })
    expect(() => runBacktest({ ...ds, pools: ['x', ...ds.pools.slice(1)] }, conservadorLiveV2, { deposit: DEPOSIT })).toThrow(/has no pool:USDC\/USDT\/100/)
  })
})

describe('Lab round 3 options in a run (#101)', () => {
  const STABLE = 'pool:USDC/USDT/100'
  const ETH = 'pool:WETH/USDC/3000'
  const run = (ds: ReturnType<typeof syntheticDataset>, policy: typeof conservadorLiveV2) => runBacktest(ds, policy, { deposit: 1000n * 1_000_000n, sessions: 'report' })

  test('depeg guard, freeze: the stables range left behind by a depeg is not re-ranged while the guard holds', () => {
    // From sample 100 the stables pool is 50 bps off and drifts one tick per 5-minute sample to 160: the live policy
    // keeps re-ranging after it; the 30-minute hold trips the guard about 30 minutes in.
    const ds = syntheticDataset({ samples: 400, tick: (k, i) => (k === 0 && i >= 100 ? Math.min(160, 50 + i - 100) : 0) })
    const guarded = { ...conservadorLiveV2, policyId: 'lab-depeg', depegGuard: { thresholdBps: 50, holdSeconds: 1800, action: 'freeze' as const, releaseBps: 20, releaseSeconds: 259_200, exitImpactBps: 20 } }
    const late = (r: ReturnType<typeof run>) => r.ops.filter((o) => o.pool === STABLE && o.i >= 140 && o.ok).length
    expect(late(run(ds, conservadorLiveV2))).toBeGreaterThan(0)
    expect(late(run(ds, guarded))).toBe(0)
    // No depeg: the guarded run trades exactly as live.
    const flat = syntheticDataset({ samples: 200 })
    expect(run(flat, guarded).ops.map((o) => [o.i, o.kind, o.pool])).toEqual(run(flat, conservadorLiveV2).ops.map((o) => [o.i, o.kind, o.pool]))
  })

  test('staged exit: a 12% WETH fall sells the risk bucket down in thirds', () => {
    // WETH is token0 of its pool: its price falls with the tick. -1300 ticks is about -12%, over 6 h from sample 100.
    const ds = syntheticDataset({ samples: 400, tick: (k, i) => (k === 2 ? -Math.min(1300, Math.max(0, (i - 100) * 18)) : 0) })
    const staged = { ...conservadorLiveV2, policyId: 'lab-staged', stagedExit: { step1Bps: 300, step2Bps: 600, step3Bps: 1000, reentry: 'ema' as const, ladderGapBps: 1000 } }
    const reduces = (r: ReturnType<typeof run>) => r.ops.filter((o) => o.pool === ETH && o.kind === 'reduce' && o.ok).length
    expect(reduces(run(ds, conservadorLiveV2))).toBe(0)
    expect(reduces(run(ds, staged))).toBeGreaterThan(0)
  })
})

describe('onSample (otto/mamoru#199, spec 008 B-02)', () => {
  test('a run with the hook gives the same resultHash as without it', () => {
    const ds = syntheticDataset({ samples: 80 })
    const plain = runBacktest(ds, conservadorLiveV2, { deposit: DEPOSIT })
    let calls = 0
    const watched = runBacktest(ds, conservadorLiveV2, {
      deposit: DEPOSIT,
      onSample: (i, time, positions) => {
        calls++
        expect(time).toBe(ds.samples[i]!.time)
        for (const p of positions) expect(typeof p.liquidity).toBe('bigint')
      },
    })
    expect(watched.resultHash).toBe(plain.resultHash)
    expect(calls).toBe(plain.series.time.length)
  }, SLOW)

  test('positions passed to the hook mirror the world at that sample, read-only', () => {
    const ds = syntheticDataset({ samples: 60 })
    const seen: number[] = []
    const r = runBacktest(ds, conservadorLiveV2, {
      deposit: DEPOSIT,
      onSample: (_i, _time, positions) => {
        seen.push(positions.filter((p) => p.liquidity > 0n).length)
      },
    })
    // The three buckets have all entered by the end of the run; the hook sees exactly as many open positions.
    expect(r.metrics.operations.enter_mint).toBe(3)
    expect(seen.at(-1)).toBe(3)
    // Before any entry, the hook sees none.
    expect(seen[0]).toBe(0)
  }, SLOW)

  test('review of #117 P2: the hook cannot corrupt the world — a callback that tries to mutate a position leaves resultHash unchanged', () => {
    const ds = syntheticDataset({ samples: 80 })
    const plain = runBacktest(ds, conservadorLiveV2, { deposit: DEPOSIT })
    let mutationAttempts = 0
    let mutationThrew = 0
    const watched = runBacktest(ds, conservadorLiveV2, {
      deposit: DEPOSIT,
      onSample: (_i, _time, positions) => {
        for (const p of positions) {
          mutationAttempts++
          try {
            // @ts-expect-error -- deliberately trying to write through the readonly type, as a hostile callback would
            p.liquidity = 999_999n
            // @ts-expect-error -- same, on a different field
            p.tickLower = -1
          } catch {
            mutationThrew++
          }
        }
      },
    })
    expect(mutationAttempts).toBeGreaterThan(0)
    // Frozen: every attempted write throws (strict-mode ESM), it never silently no-ops past a frozen object.
    expect(mutationThrew).toBe(mutationAttempts)
    expect(watched.resultHash).toBe(plain.resultHash)
  }, SLOW)

  test('review of #117 P2: positions are snapshots, never the same object the world holds', () => {
    const ds = syntheticDataset({ samples: 20 })
    let sawAny = false
    runBacktest(ds, conservadorLiveV2, {
      deposit: DEPOSIT,
      onSample: (_i, _time, positions) => {
        for (const p of positions) {
          sawAny = true
          expect(Object.isFrozen(p)).toBe(true)
          expect(Object.keys(p).sort()).toEqual(['liquidity', 'pool', 'tickLower', 'tickUpper'])
        }
        expect(Object.isFrozen(positions)).toBe(true)
      },
    })
    expect(sawAny).toBe(true)
  }, SLOW)
})
