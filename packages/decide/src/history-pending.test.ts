// otto/mamoru#486 (review of #461 step 1): a position whose history is still being read (Observation.historyPending)
// takes the conservative principal bound, everything collectable. Its harvest waits; protective decisions do not.
import { describe, expect, test } from 'bun:test'
import { conservadorLiveV2, grantKey, type DepegGuard, type PolicyVersion } from '@mamoru/policy'
import { baseRegistry, address, entry } from '@mamoru/registry'
import { sqrtRatioAtTick } from '@mamoru/uniswap-v3/quote'
import { decide, type Observation, type PoolObs, type PositionObs } from './index.ts'

const USDC = 1_000_000n
const BTC_POOL = 'pool:USDC/cbBTC/500'
const ETH_POOL = 'pool:WETH/USDC/3000'
const STABLE_POOL = 'pool:USDC/USDT/100'
const ETH_TICK = -193_380
const V2 = conservadorLiveV2

function pool(name: string, tick: number): PoolObs {
  const e = entry(name, baseRegistry)
  return {
    name, address: e.address, token0: e.token0!, token1: e.token1!, fee: e.fee!, tickSpacing: e.tickSpacing!,
    sqrtPriceX96: sqrtRatioAtTick(tick), tick, liquidity: 10n ** 18n, twapTick: tick, twapLiquidity: 10n ** 18n,
    identity: { factoryPool: e.address, token0: address(e.token0!, baseRegistry), token1: address(e.token1!, baseRegistry), fee: e.fee!, tickSpacing: e.tickSpacing! },
  }
}

function obs(policy: PolicyVersion, over: Partial<Observation> = {}): Observation {
  return {
    chainId: 8453,
    block: { number: 100n, hash: `0x${'11'.repeat(32)}`, timestamp: 100_000n },
    safeBlock: { number: 98n, hash: `0x${'22'.repeat(32)}` },
    account: { address: '0x00000000000000000000000000000000000000aa', deployed: true, nonceKey: 0n, nonce: 0n },
    sessions: policy.session.grants.filter((g) => !g.perPosition).map((g, i) => ({ grant: grantKey(g), permissionId: `0x${(i + 1).toString(16).padStart(2, '0').repeat(32)}` as const, validUntil: 10_000_000, active: true })),
    native: 10n ** 17n,
    balances: { USDC: 1000n * USDC, USDT: 0n, cbBTC: 0n, WETH: 0n },
    positions: [],
    pools: [pool(STABLE_POOL, 0), pool(BTC_POOL, -69_080), pool(ETH_POOL, ETH_TICK)],
    ethPrice: { pool: ETH_POOL, sqrtPriceX96: sqrtRatioAtTick(ETH_TICK), token0: 'WETH' },
    gas: { maxFeePerGas: 2_000_000n, opGasUnits: 5_100_000n },
    deposits: [],
    intents: { paused: false, exitRequested: false },
    slot: null,
    ...over,
  }
}

const RULE: DepegGuard = { thresholdBps: 50, holdSeconds: 1800, action: 'freeze', releaseBps: 20, releaseSeconds: 72 * 3600, exitImpactBps: 20 }
const guarded = (action: DepegGuard['action'] = 'freeze'): PolicyVersion => ({ ...V2, depegGuard: { ...RULE, action } })
const tripped = (deviationBps = 90): Observation['guard'] => ({ pools: {}, peg: { tripped: true, deviationBps } })
/** A 40-tick stables range around parity, left behind by a depeg to tick 90. */
const stablePos = (over: Partial<PositionObs> = {}): PositionObs => ({ tokenId: 3n, pool: STABLE_POOL, tickLower: -20, tickUpper: 20, liquidity: 10n ** 14n, collectable0: 0n, collectable1: 0n, principalOwed0: 0n, principalOwed1: 0n, managed: true, ...over })
const depegPools = () => [pool(STABLE_POOL, 90), pool(BTC_POOL, -69_080), pool(ETH_POOL, ETH_TICK)]


const FEES = 50n * USDC
/** A position with a lot collectable: fees when its history says no principal is owed, nothing on the conservative bound. */
const rich = (pending: boolean, over: Partial<PositionObs> = {}): PositionObs =>
  stablePos({ collectable0: FEES, collectable1: FEES, principalOwed0: pending ? FEES : 0n, principalOwed1: pending ? FEES : 0n, ...over })

describe('history pending (otto/mamoru#486)', () => {
  test('a depeg exit is still decided for a position on the conservative bound', () => {
    const p = guarded('exit')
    const d = decide(obs(V2, { positions: [rich(true)], historyPending: [3n], pools: depegPools(), guard: tripped() }), p)
    expect(d.proposal).toMatchObject({ kind: 'reduce', pool: STABLE_POOL, tokenId: 3n })
    // The same exit as with its history read.
    const read = decide(obs(V2, { positions: [rich(false)], pools: depegPools(), guard: tripped() }), p)
    expect(d.proposal).toEqual(read.proposal)
  })

  test('its harvest waits: no fees on the conservative bound, where its history read would harvest', () => {
    const inRange = { tickLower: -20, tickUpper: 20 }
    const pools = [pool(STABLE_POOL, 0), pool(BTC_POOL, -69_080), pool(ETH_POOL, ETH_TICK)]
    const read = decide(obs(V2, { positions: [rich(false, inRange)], pools }), V2)
    expect(read.proposal).toMatchObject({ kind: 'harvest', tokenId: 3n })
    const pending = decide(obs(V2, { positions: [rich(true, inRange)], historyPending: [3n], pools }), V2)
    expect(pending.proposal?.kind).not.toBe('harvest')
  })
})
