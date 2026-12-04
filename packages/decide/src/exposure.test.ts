import { describe, expect, test } from 'bun:test'
import { conservadorLiveV8, DEFAULT_ENGINE_SETTINGS, grantKey, liveWmonUsdcMonadV6, sleeveEnginePolicy, v7EnginePolicy, withEngineSettings } from '@mamoru/policy'
import { address, baseRegistry, entry } from '@mamoru/registry'
import { sqrtRatioAtTick } from '@mamoru/uniswap-v3/quote'
import { decide, positionValue, weightTargets, type Observation, type PoolObs, type PositionObs, type VaultObs } from './index.ts'

// otto/mamoru#552: the engine settings' `exposure` scales the volatile buckets of a live policy. conservador-live-v8 as
// the engine runs it (Stable 50 in vaults / WETH-USDC 25 / USDC-cbBTC 25), on a 1,000 USDC account.
const V8 = v7EnginePolicy(conservadorLiveV8)
/** v8 under an exposure of `bps`, or under the default settings. */
const at = (bps?: number) => withEngineSettings(V8, { ...DEFAULT_ENGINE_SETTINGS, ...(bps === undefined ? {} : { exposure: { volatileBps: bps } }) })
const USDC = 1_000_000n
const ONE_SHARE = 10n ** 18n
const PRICE = 1_117_043n

function pool(name: string, tick: number): PoolObs {
  const e = entry(name, baseRegistry)
  return {
    name,
    address: e.address,
    token0: e.token0!,
    token1: e.token1!,
    fee: e.fee!,
    tickSpacing: e.tickSpacing!,
    sqrtPriceX96: sqrtRatioAtTick(tick),
    tick,
    liquidity: 10n ** 18n,
    twapTick: tick,
    identity: { factoryPool: e.address, token0: address(e.token0!, baseRegistry), token1: address(e.token1!, baseRegistry), fee: e.fee!, tickSpacing: e.tickSpacing! },
  }
}

const WETH = pool('pool:WETH/USDC/3000', -193_380)
const BTC = pool('pool:USDC/cbBTC/500', -69_080)
const POOLS = [pool('pool:USDC/USDT/100', 1), BTC, WETH]

function vault(name: string, assets: bigint): VaultObs {
  const shares = name === 'vault:gtUSDCp' ? (assets * ONE_SHARE) / PRICE : assets
  return { name, shares, assets, maxWithdraw: assets, maxDeposit: 10n ** 30n, maxRedeem: shares } as VaultObs
}
const vaults = (stable: bigint) => [vault('vault:gtUSDCp', stable * USDC), vault('vault:waBasUSDC', 0n)]

/** A position in `p` worth `value` raw USDC at the pool price; `shift` moves its range (1,300 puts the price outside). */
function position(p: PoolObs, tokenId: bigint, value: bigint, shift = 0): PositionObs {
  const probe: PositionObs = { tokenId, pool: p.name, tickLower: p.tick - 600 + shift, tickUpper: p.tick + 600 + shift, liquidity: 10n ** 15n, collectable0: 0n, collectable1: 0n, principalOwed0: 0n, principalOwed1: 0n, managed: true }
  return { ...probe, liquidity: (probe.liquidity * value) / positionValue(probe, p, 'USDC') }
}

function obs(over: Partial<Observation> = {}): Observation {
  return {
    chainId: 8453,
    block: { number: 100n, hash: `0x${'11'.repeat(32)}`, timestamp: 1_000n },
    safeBlock: { number: 98n, hash: `0x${'22'.repeat(32)}` },
    account: { address: '0x00000000000000000000000000000000000000aa', deployed: true, nonceKey: 0n, nonce: 0n },
    sessions: V8.session.grants.map((g, i) => ({ grant: grantKey(g), permissionId: `0x${(i + 1).toString(16).padStart(2, '0').repeat(32)}` as const, validUntil: 10_000, active: true })),
    native: 10n ** 17n,
    balances: { USDC: 0n, USDT: 0n, cbBTC: 0n, WETH: 0n },
    positions: [],
    pools: POOLS,
    vaults: vaults(0n),
    ethPrice: { pool: 'pool:WETH/USDC/3000', sqrtPriceX96: sqrtRatioAtTick(-193_380), token0: 'WETH' },
    gas: { maxFeePerGas: 2_000_000n, opGasUnits: 5_100_000n },
    deposits: [],
    intents: { paused: false, exitRequested: false },
    slot: null,
    ...over,
  }
}

/** The account on its v8 targets: 500 in the vault, 250 in each pool. */
const balanced = (over: Partial<Observation> = {}) => obs({ positions: [position(WETH, 1n, 250n * USDC), position(BTC, 2n, 250n * USDC)], vaults: vaults(500n), ...over })
const grants = new Set(V8.session.grants.map(grantKey))

describe('exposure (otto/mamoru#552)', () => {
  test('settings map: under 10000 the policy carries the share; absent or 10000 it carries nothing and decides as before', () => {
    expect(at(6000).volatileExposureBps).toBe(6000)
    expect(at(0).volatileExposureBps).toBe(0)
    expect(at().volatileExposureBps).toBeUndefined()
    expect(at(10_000).volatileExposureBps).toBeUndefined()
    // Off means off: settings without the key drop a share an earlier version put on the policy.
    expect(withEngineSettings(at(0), DEFAULT_ENGINE_SETTINGS).volatileExposureBps).toBeUndefined()
    expect(weightTargets(balanced(), at())).toBeNull()
    expect(decide(balanced(), at())).toEqual(decide(balanced(), at(10_000)))
    expect(decide(balanced(), at()).proposal).toBeNull()
  })

  test('the pool buckets take the share of their weight and the Stable bucket the rest', () => {
    const w = (bps: number) => Object.fromEntries(weightTargets(balanced(), at(bps))!.map((b) => [b.id, b.preference]))
    expect(w(6000)).toEqual({ stables: 7000, risk: 1500, 'btc-usdc': 1500, 'stables-lp': 0 })
    expect(w(0)).toEqual({ stables: 10_000, risk: 0, 'btc-usdc': 0, 'stables-lp': 0 })
  })

  test('at 6000 a bucket over its new weight gives back the excess, and only the excess, under its own session', () => {
    const o = balanced()
    const d = decide(o, at(6000))
    // 250 held against a target of 150: 40% of the position.
    const whole = o.positions[0]!.liquidity
    expect(d.reason).toBe('STRATEGY_PREFERENCE_DEVIATION')
    expect(d.proposal).toMatchObject({ kind: 'reduce', grant: 'manage-any:pool:WETH/USDC/3000', pool: WETH.name, tokenId: 1n })
    const cut = (d.proposal as { liquidity: bigint }).liquidity
    expect(cut * 1000n / whole).toBe(400n)
  })

  test('at 6000 the freed USDC goes to the vault, and the account settles at 70/15/15 with nothing left to do', () => {
    const freed = obs({ balances: { USDC: 200n * USDC, USDT: 0n, cbBTC: 0n, WETH: 0n }, positions: [position(WETH, 1n, 150n * USDC), position(BTC, 2n, 150n * USDC)], vaults: vaults(500n) })
    expect(decide(freed, at(6000)).proposal).toMatchObject({ kind: 'vault_deposit', grant: 'vault-supply:vault:gtUSDCp', bucket: 'stables' })
    const settled = obs({ positions: [position(WETH, 1n, 150n * USDC), position(BTC, 2n, 150n * USDC)], vaults: vaults(700n) })
    const d = decide(settled, at(6000))
    expect(d.proposal).toBeNull()
    expect(d.reason).toBe('DECIDE_IN_RANGE')
  })

  test('a cut inside the usual 5-point band sells nothing by itself: 9000 leaves a 25 % bucket where it is', () => {
    // Targets 22.5 / 22.5 / 55: each pool bucket is 2.5 points over, the vault 5 under.
    const d = decide(balanced(), at(9000))
    expect(d.proposal).toBeNull()
    // 7000 puts them 7.5 points over: reduced to the new target.
    expect(decide(balanced(), at(7000)).proposal).toMatchObject({ kind: 'reduce', pool: WETH.name })
  })

  test('a policy with no Stable bucket (a remote sleeve) is not scaled, at any share', () => {
    const sleeve = sleeveEnginePolicy(liveWmonUsdcMonadV6)
    for (const bps of [0, 6000]) {
      const p = withEngineSettings(sleeve, { ...DEFAULT_ENGINE_SETTINGS, exposure: { volatileBps: bps } })
      expect(p.volatileExposureBps).toBe(bps)
      expect(weightTargets(balanced(), p)).toBeNull()
    }
  })

  test('at 0 a position is taken out whole, in range or not, and never re-ranged', () => {
    const o = balanced()
    expect(decide(o, at(0)).proposal).toEqual({ kind: 'reduce', grant: 'manage-any:pool:WETH/USDC/3000', pool: WETH.name, tokenId: 1n, liquidity: o.positions[0]!.liquidity })
    const out = balanced({ positions: [position(WETH, 1n, 250n * USDC, 1_300), position(BTC, 2n, 250n * USDC)] })
    // The same account under the default settings re-ranges it.
    expect(decide(out, at()).proposal).toMatchObject({ kind: 'rerange', tokenId: 1n })
    expect(decide(out, at(0)).proposal).toEqual({ kind: 'reduce', grant: 'manage-any:pool:WETH/USDC/3000', pool: WETH.name, tokenId: 1n, liquidity: out.positions[0]!.liquidity })
  })

  test('at 0 dust left in one pool does not hold the other pool back', () => {
    const o = obs({ positions: [position(BTC, 2n, 2_000n), position(WETH, 1n, 250n * USDC)], vaults: vaults(750n) })
    expect(decide(o, at(0)).proposal).toMatchObject({ kind: 'reduce', pool: WETH.name, tokenId: 1n, liquidity: o.positions[1]!.liquidity })
  })

  test('at 0 the volatile token on the Safe is sold for USDC, the USDC goes to the vault, and no pool takes an entry', () => {
    // 0.0125 WETH, about 50 USDC at the pool price.
    const weth = obs({ balances: { USDC: 0n, USDT: 0n, cbBTC: 0n, WETH: 12_500_000_000_000_000n }, vaults: vaults(950n) })
    expect(decide(weth, at(0)).proposal).toMatchObject({ kind: 'enter_swap', grant: 'manage-any:pool:WETH/USDC/3000', tokenIn: 'WETH', tokenOut: 'USDC', amountIn: 12_500_000_000_000_000n })
    const usdc = obs({ balances: { USDC: 500n * USDC, USDT: 0n, cbBTC: 0n, WETH: 0n }, vaults: vaults(500n) })
    expect(decide(usdc, at(0)).proposal).toMatchObject({ kind: 'vault_deposit', bucket: 'stables', assets: 500n * USDC })
    const done = obs({ vaults: vaults(1_000n) })
    expect(decide(done, at(0)).proposal).toBeNull()
  })

  test('lifting it refills the pools from the vault by the ordinary steps', () => {
    const done = obs({ vaults: vaults(1_000n) })
    // Back to the signed weights: the vault holds 500 over its half.
    expect(decide(done, at()).proposal).toMatchObject({ kind: 'vault_redeem', bucket: 'stables', assets: 500n * USDC })
    // Or to a share of them: 300 over its 70%.
    expect(decide(done, at(6000)).proposal).toMatchObject({ kind: 'vault_redeem', bucket: 'stables', assets: 300n * USDC })
  })

  test('with depth sizing on, the sale goes in slices the pool takes; a deep pool takes it whole; an unread pool waits', () => {
    const sized = withEngineSettings(V8, { ...DEFAULT_ENGINE_SETTINGS, capUsdc: 10_000, depth: { impactBps: 30, shareBps: 500, stablesImpactBps: 5 }, exposure: { volatileBps: 0 } })
    // 2.5 WETH on the Safe, about 10,000 USDC at the pool price.
    const weth = 2_500_000_000_000_000_000n
    const withPool = (twapLiquidity: bigint | undefined) => obs({ balances: { USDC: 0n, USDT: 0n, cbBTC: 0n, WETH: weth }, pools: [POOLS[0]!, BTC, { ...WETH, liquidity: twapLiquidity ?? WETH.liquidity, ...(twapLiquidity === undefined ? {} : { twapLiquidity }) }], vaults: vaults(1_000n) })
    const thin = decide(withPool(10n ** 17n), sized).proposal as { kind: string; amountIn: bigint } | null
    expect(thin).toMatchObject({ kind: 'enter_swap', tokenIn: 'WETH', tokenOut: 'USDC' })
    expect(thin!.amountIn > 0n && thin!.amountIn < weth).toBe(true)
    const deep = decide(withPool(10n ** 22n), sized).proposal
    expect(deep).toMatchObject({ kind: 'enter_swap', tokenIn: 'WETH', tokenOut: 'USDC', amountIn: weth })
    // No TWAP liquidity read: no room is known, so nothing is sold blind.
    expect(decide(withPool(undefined), sized).proposal).toBeNull()
    // Depth sizing off: the sale as the idle convert sizes it.
    expect(decide(withPool(10n ** 17n), at(0)).proposal).toMatchObject({ kind: 'enter_swap', amountIn: weth })
  })

  test('every step it asks for is one the signed sessions of v8 already allow', () => {
    const cases: [Observation, number][] = [
      [balanced(), 6000],
      [balanced(), 0],
      [obs({ balances: { USDC: 200n * USDC, USDT: 0n, cbBTC: 0n, WETH: 0n }, positions: [position(WETH, 1n, 150n * USDC), position(BTC, 2n, 150n * USDC)], vaults: vaults(500n) }), 6000],
      [obs({ balances: { USDC: 0n, USDT: 0n, cbBTC: 0n, WETH: 12_500_000_000_000_000n }, vaults: vaults(950n) }), 0],
      [obs({ balances: { USDC: 0n, USDT: 0n, cbBTC: 100_000n, WETH: 0n }, vaults: vaults(950n) }), 0],
    ]
    for (const [o, bps] of cases) {
      const d = decide(o, at(bps))
      expect(d.proposal).not.toBeNull()
      expect(grants.has((d.proposal as { grant: string }).grant)).toBe(true)
      expect(d.reason).not.toBe('DECIDE_WAIT_RENEWAL')
    }
  })
})
