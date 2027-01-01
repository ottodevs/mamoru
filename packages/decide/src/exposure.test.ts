import { describe, expect, test } from 'bun:test'
import { type PolicyVersion, POLICIES, conservadorLiveV5, conservadorLiveV7, conservadorLiveV8, DEFAULT_ENGINE_SETTINGS, EXPOSURE_NOT_COVERED, exposureCovers, grantKey, riskyChanges, liveWmonUsdcMonadV6, oneAuthV4Live, sleeveEnginePolicy, strategyCovers, v7EnginePolicy, withEngineSettings } from '@mamoru/policy'
import { address, baseRegistry, entry, monadRegistry } from '@mamoru/registry'
import { sqrtRatioAtTick } from '@mamoru/uniswap-v3/quote'
import { decide, positionValue, weightTargets, type Observation, type PoolObs, type PositionObs, type Proposal, type VaultObs } from './index.ts'
import { pausedBuckets } from './guard/pause.ts'
import { vaultMoveDone } from './strategy-done.ts'
import { vaultFloorOf } from './allocate/index.ts'
import { amountsForLiquidity, inSavings, opCostInSavings } from './value.ts'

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
    liquidity: 10n ** 22n,
    twapTick: tick,
    twapLiquidity: 10n ** 22n,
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
    // The confirm screen says as much: a small cut may sell nothing now.
    expect(riskyChanges(DEFAULT_ENGINE_SETTINGS, { ...DEFAULT_ENGINE_SETTINGS, exposure: { volatileBps: 9000 } })[0]).toContain('only once it is more than 5 points over its new target')
  })

  test('a pool the Stable bucket holds is not scaled at 0: it takes the freed weight, and the confirm screen says so', () => {
    const p = withEngineSettings(conservadorLiveV5, { ...DEFAULT_ENGINE_SETTINGS, exposure: { volatileBps: 0 } })
    const stables = conservadorLiveV5.buckets.find((b) => b.id === 'stables')!
    expect(stables.pools.length).toBeGreaterThan(0)
    const t = weightTargets(balanced(), p)!
    expect(t.find((b) => b.id === 'stables')).toEqual({ ...stables, preference: 10_000 })
    for (const b of t) if (b.id !== 'stables') expect(b.preference).toBe(0)
    expect(riskyChanges(DEFAULT_ENGINE_SETTINGS, { ...DEFAULT_ENGINE_SETTINGS, exposure: { volatileBps: 0 } })[0]).toContain('a pool the Stable bucket itself holds (USDC/USDT, where the policy puts one there) is not closed and takes the freed weight')
  })

  test('a policy with no Stable bucket (a remote sleeve) is not scaled and decides as before, at any share', () => {
    const sleeve = sleeveEnginePolicy(liveWmonUsdcMonadV6)
    const e = entry('pool:WMON/USDC/3000', monadRegistry)
    const tick = -260_000
    const monad: PoolObs = { name: e.name, address: e.address, token0: e.token0!, token1: e.token1!, fee: e.fee!, tickSpacing: e.tickSpacing!, sqrtPriceX96: sqrtRatioAtTick(tick), tick, liquidity: 10n ** 18n, twapTick: tick, twapLiquidity: 10n ** 18n, identity: { factoryPool: e.address, token0: address(e.token0!, monadRegistry), token1: address(e.token1!, monadRegistry), fee: e.fee!, tickSpacing: e.tickSpacing! } }
    const held: PositionObs = { tokenId: 50_578n, pool: monad.name, tickLower: tick - 1_500, tickUpper: tick + 1_500, liquidity: 10n ** 15n, collectable0: 0n, collectable1: 0n, principalOwed0: 0n, principalOwed1: 0n, managed: true }
    const o = obs({ chainId: 143, registry: monadRegistry, sessions: liveWmonUsdcMonadV6.session.grants.map((g, i) => ({ grant: grantKey(g), permissionId: `0x${(i + 1).toString(16).padStart(2, '0').repeat(32)}` as const, validUntil: 10_000, active: true })), balances: { USDC: 5n * USDC, WMON: 10n ** 20n }, positions: [held], pools: [monad], vaults: [], ethPrice: { pool: monad.name, sqrtPriceX96: monad.sqrtPriceX96, token0: 'WMON' } })
    const plain = decide(o, withEngineSettings(sleeve, DEFAULT_ENGINE_SETTINGS))
    for (const bps of [0, 6000]) {
      const p = withEngineSettings(sleeve, { ...DEFAULT_ENGINE_SETTINGS, exposure: { volatileBps: bps } })
      expect(weightTargets(o, p)).toBeNull()
      const d = decide(o, p)
      expect(d.proposal).toEqual(plain.proposal)
      expect(d.reason).toBe(plain.reason)
      expect(d.buckets).toEqual(plain.buckets)
    }
    // The confirm screen does not promise otherwise: the sleeve is named as not covered when the brake is set.
    expect(exposureCovers(sleeve)).toBe(false)
    expect(EXPOSURE_NOT_COVERED).toContain(liveWmonUsdcMonadV6.policyId)
    expect(riskyChanges(DEFAULT_ENGINE_SETTINGS, { ...DEFAULT_ENGINE_SETTINGS, exposure: { volatileBps: 0 } }).join('\n')).toContain(`keep their whole WMON exposure`)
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

  test('the sale goes in slices the pool takes; a deep pool takes it whole; an unread pool waits and says so', () => {
    const sized = withEngineSettings(V8, { ...DEFAULT_ENGINE_SETTINGS, capUsdc: 10_000, depth: { impactBps: 30, shareBps: 500, stablesImpactBps: 5 }, exposure: { volatileBps: 0 } })
    // 2.5 WETH on the Safe, about 10,000 USDC at the pool price.
    const weth = 2_500_000_000_000_000_000n
    const withPool = (twapLiquidity: bigint | undefined) => {
      const { twapLiquidity: _drop, ...bare } = WETH
      return obs({ balances: { USDC: 0n, USDT: 0n, cbBTC: 0n, WETH: weth }, pools: [POOLS[0]!, BTC, { ...bare, liquidity: twapLiquidity ?? WETH.liquidity, ...(twapLiquidity === undefined ? {} : { twapLiquidity }) }], vaults: vaults(1_000n) })
    }
    // With depth sizing and without it (the chain exit's 30 bps then): never the whole bucket into a thin pool.
    for (const policy of [sized, at(0)]) {
      const thin = decide(withPool(10n ** 17n), policy).proposal as { kind: string; amountIn: bigint } | null
      expect(thin).toMatchObject({ kind: 'enter_swap', tokenIn: 'WETH', tokenOut: 'USDC' })
      expect(thin!.amountIn > 0n && thin!.amountIn < weth).toBe(true)
      expect(decide(withPool(10n ** 22n), policy).proposal).toMatchObject({ kind: 'enter_swap', tokenIn: 'WETH', tokenOut: 'USDC', amountIn: weth })
      // No TWAP liquidity read: no room is known. Nothing is sold blind, and the bucket says what it waits for.
      const unread = decide(withPool(undefined), policy)
      expect(unread.proposal).toBeNull()
      expect(unread.buckets).toContainEqual({ bucket: 'risk', code: 'DECIDE_WAIT_DEPTH' })
    }
  })

  test('at 0 two positions in one pool are not merged: each is taken out', () => {
    const o = obs({ positions: [{ ...position(WETH, 1n, 125n * USDC), admitted: true }, { ...position(WETH, 3n, 125n * USDC, 60), admitted: true }, { ...position(BTC, 2n, 250n * USDC), admitted: true }], vaults: vaults(500n) })
    // Under the default settings the second position is folded into the first.
    expect(decide(o, at()).proposal).toMatchObject({ kind: 'rerange', why: 'merge' })
    const d = decide(o, at(0)).proposal
    expect(d).toMatchObject({ kind: 'reduce', pool: WETH.name })
    expect((d as { why?: string }).why).toBeUndefined()
  })

  test('at 0 dust in front of a funded position in the same pool does not hide it: the funded one goes first', () => {
    const o = obs({ positions: [position(WETH, 1n, 2_000n), position(WETH, 3n, 250n * USDC, 60), position(BTC, 2n, 250n * USDC)], vaults: vaults(500n) })
    expect(decide(o, at(0)).proposal).toEqual({ kind: 'reduce', grant: 'manage-any:pool:WETH/USDC/3000', pool: WETH.name, tokenId: 3n, liquidity: o.positions[1]!.liquidity })
  })

  test('a share so small that a bucket rounds to no weight empties it like 0: no position is left that nobody manages', () => {
    // 3 of 10000 on a preference of 2500 is 0.
    expect(Object.fromEntries(weightTargets(balanced(), at(3))!.map((b) => [b.id, b.preference]))).toEqual({ stables: 10_000, risk: 0, 'btc-usdc': 0, 'stables-lp': 0 })
    // A bucket inside the usual band (40 of 1,000) would stay under a bare weight of 0; here it is taken out whole.
    const small = obs({ positions: [position(WETH, 1n, 40n * USDC)], vaults: vaults(960n) })
    expect(decide(small, at(3)).proposal).toEqual({ kind: 'reduce', grant: 'manage-any:pool:WETH/USDC/3000', pool: WETH.name, tokenId: 1n, liquidity: small.positions[0]!.liquidity })
    expect(decide(small, at(0)).proposal).toEqual(decide(small, at(3)).proposal)
  })

  test('a pool that cannot take its slice now is stepped over: the other token is sold, and the wait is named', () => {
    // WETH and cbBTC both on the Safe after the two reduces; the WETH pool's TWAP liquidity was not read.
    const { twapLiquidity: _drop, ...unread } = WETH
    const o = obs({ balances: { USDC: 0n, USDT: 0n, cbBTC: 500_000n, WETH: 12_500_000_000_000_000n }, pools: [POOLS[0]!, BTC, unread], vaults: vaults(900n) })
    const d = decide(o, at(0))
    expect(d.proposal).toMatchObject({ kind: 'enter_swap', pool: BTC.name, tokenIn: 'cbBTC', tokenOut: 'USDC', amountIn: 500_000n })
    expect(d.buckets).toContainEqual({ bucket: 'risk', code: 'DECIDE_WAIT_DEPTH' })
    // The slice is in the token sold, whichever side of the pool it is: cbBTC is token1 of its pool. 5 cbBTC into a thin pool.
    const thin = obs({ balances: { USDC: 0n, USDT: 0n, cbBTC: 500_000_000n, WETH: 0n }, pools: [POOLS[0]!, { ...BTC, liquidity: 10n ** 13n, twapLiquidity: 10n ** 13n }, WETH], vaults: vaults(900n) })
    const cut = decide(thin, at(0)).proposal as { tokenIn: string; amountIn: bigint }
    expect(cut.tokenIn).toBe('cbBTC')
    expect(cut.amountIn > 0n && cut.amountIn < 500_000_000n).toBe(true)
  })

  test('at 6000, what a reduce left on the Safe is sold and placed: the token first, then the USDC', () => {
    // After the reduce of 100: 0.0125 WETH (about 50 USDC) and 50 USDC on the Safe, 150 still in the position.
    const after = obs({ balances: { USDC: 50n * USDC, USDT: 0n, cbBTC: 0n, WETH: 12_500_000_000_000_000n }, positions: [position(WETH, 1n, 150n * USDC), position(BTC, 2n, 150n * USDC)], vaults: vaults(600n) })
    expect(decide(after, at(6000)).proposal).toMatchObject({ kind: 'enter_swap', tokenIn: 'WETH', tokenOut: 'USDC', amountIn: 12_500_000_000_000_000n })
  })

  test('v7 (Stable 50 in vaults, WETH/USDC 35, a remote 15): its pool bucket is scaled the same way', () => {
    const V7 = v7EnginePolicy(conservadorLiveV7)
    const v7 = (bps: number) => withEngineSettings(V7, { ...DEFAULT_ENGINE_SETTINGS, exposure: { volatileBps: bps } })
    const o = obs({ sessions: V7.session.grants.map((g, i) => ({ grant: grantKey(g), permissionId: `0x${(i + 1).toString(16).padStart(2, '0').repeat(32)}` as const, validUntil: 10_000, active: true })), positions: [position(WETH, 1n, 400n * USDC)], vaults: vaults(600n) })
    const w = (bps: number) => Object.fromEntries(weightTargets(o, v7(bps))!.map((b) => [b.id, b.preference]))
    const signed = Object.fromEntries(V7.buckets.map((b) => [b.id, b.preference]))
    expect(w(6000).risk).toBe(Math.floor((signed.risk! * 6000) / 10_000))
    expect(w(6000).stables).toBe(signed.stables! + signed.risk! - w(6000).risk!)
    expect(w(0).risk).toBe(0)
    expect(decide(o, v7(0)).proposal).toEqual({ kind: 'reduce', grant: 'manage-any:pool:WETH/USDC/3000', pool: WETH.name, tokenId: 1n, liquidity: o.positions[0]!.liquidity })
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

// otto/mamoru#617 (spec 019 T2): the owner's `100% vault`, on the fixtures above.
describe('strategy vault (otto/mamoru#617)', () => {
  const V7 = v7EnginePolicy(conservadorLiveV7)
  const vaulted = (p: PolicyVersion, bps?: number, over: object = {}) => withEngineSettings({ ...p, strategy: 'vault' }, { ...DEFAULT_ENGINE_SETTINGS, ...(bps === undefined ? {} : { exposure: { volatileBps: bps } }), ...over })
  const sessionsOf = (p: PolicyVersion) => p.session.grants.map((g, i) => ({ grant: grantKey(g), permissionId: `0x${(i + 1).toString(16).padStart(2, '0').repeat(32)}` as const, validUntil: 10_000, active: true, ...(grantKey(g) === 'bridge-out' ? { bridgeLimit: { kind: 'v3' as const, perCall: 10n ** 12n, amountLeft: 10n ** 12n } } : {}) }))
  const SLEEVE = { ready: true, inFlight: 0n }
  const weights = (p: PolicyVersion) => Object.fromEntries(weightTargets(balanced(), p)!.map((b) => [b.id, b.preference]))

  /** The account after `p` at the pool prices. Anything but a way out of the pools, or into the vault, fails the test. */
  function after(o: Observation, p: Proposal): Observation {
    const balances: Record<string, bigint> = { ...o.balances }
    const add = (token: string, amount: bigint) => { balances[token] = (balances[token] ?? 0n) + amount }
    const at = o.pools.find((x) => x.name === p.pool)!
    if (p.kind === 'reduce') {
      const held = o.positions.find((x) => x.tokenId === p.tokenId)!
      const out = amountsForLiquidity(at.sqrtPriceX96, held.tickLower, held.tickUpper, p.liquidity)
      add(at.token0, out.amount0)
      add(at.token1, out.amount1)
      return { ...o, balances, positions: o.positions.map((x) => (x === held ? { ...x, liquidity: x.liquidity - p.liquidity } : x)).filter((x) => x.liquidity > 0n) }
    }
    if (p.kind === 'enter_swap' && p.tokenOut === 'USDC') {
      add(p.tokenIn, -p.amountIn)
      add('USDC', inSavings(at, p.tokenIn, p.amountIn, 'USDC'))
      return { ...o, balances }
    }
    if (p.kind === 'vault_deposit') {
      add('USDC', -p.assets)
      return { ...o, balances, vaults: o.vaults!.map((v) => (v.name === p.vault ? vault(v.name, v.assets + p.assets) : v)) }
    }
    throw new Error(`a vault account must not ${p.kind}`)
  }
  /** Review after review until the engine has nothing left to do. */
  function settle(o: Observation, p: PolicyVersion): Observation {
    for (let i = 0; i < 20; i++) {
      const d = decide(o, p)
      if (!d.proposal) return o
      expect(p.session.grants.map(grantKey)).toContain((d.proposal as { grant: string }).grant)
      o = after(o, d.proposal)
    }
    throw new Error('never settles')
  }

  test('every bucket but Stable is at 0 and Stable takes the whole weight, whatever the settings say', () => {
    const all = { stables: 10_000, risk: 0, 'btc-usdc': 0, 'stables-lp': 0 }
    for (const bps of [undefined, 10_000, 6000, 0]) expect(weights(vaulted(V8, bps))).toEqual(all)
    expect(weights(vaulted(V7))).toEqual(all)
    // Without the choice nothing changes.
    expect(weightTargets(balanced(), at())).toBeNull()
  })

  test('a bucket with no pool is at 0 too', () => {
    const p: PolicyVersion = { ...V8, strategy: 'vault', buckets: V8.buckets.map((b) => (b.id === 'btc-usdc' ? { ...b, pools: [] } : b)) }
    expect(weights(p)).toEqual({ stables: 10_000, risk: 0, 'btc-usdc': 0, 'stables-lp': 0 })
  })

  test('v8 at 50/25/25 ends with no position, no token and all its USDC in the vault, by grants it already signed', () => {
    const end = settle(balanced(), vaulted(V8))
    expect(end.positions).toEqual([])
    expect(end.balances).toMatchObject({ WETH: 0n, cbBTC: 0n, USDC: 0n })
    expect(end.vaults![0]!.assets > 999n * USDC).toBe(true)
    // It stays there: a deposit goes to the vault, and only there.
    const more = settle({ ...end, balances: { ...end.balances, USDC: 400n * USDC } }, vaulted(V8))
    expect(more.vaults![0]!.assets > 1_399n * USDC).toBe(true)
  })

  test('v7 with a remote 15 %: Base ends in the vault, nothing is bridged, and what the sleeve holds is due home', () => {
    const base = obs({ sessions: sessionsOf(V7), positions: [position(WETH, 1n, 350n * USDC)], balances: { USDC: 150n * USDC, USDT: 0n, cbBTC: 0n, WETH: 0n }, vaults: vaults(500n), remote: { ...SLEEVE, value: 0n } })
    // The fixture bridges without the choice, so the silence below is the strategy's.
    expect(decide(obs({ ...base, positions: [position(WETH, 1n, 350n * USDC)] }), withEngineSettings(V7, DEFAULT_ENGINE_SETTINGS)).proposal).toMatchObject({ kind: 'bridge_out' })
    for (const over of [{}, { entryPause: [{ chainId: 143, until: 9_000 }] }]) {
      const end = settle(base, vaulted(V7, undefined, over))
      expect(end.positions).toEqual([])
      expect(end.vaults![0]!.assets > 999n * USDC).toBe(true)
      const d = decide(end, vaulted(V7, undefined, over))
      expect(d.returnDue).toBeUndefined()
      expect(d.waiting ?? []).toEqual([])
      const held = decide({ ...end, remote: { ...SLEEVE, value: 150n * USDC } }, vaulted(V7, undefined, over))
      expect(held.proposal).toBeNull()
      expect(held.returnDue).toMatchObject({ chainId: 143, amount: 150n * USDC })
    }
  })

  test('v7: the USDC/cbBTC the signed policy already had at 0 is emptied under the 5-point band; USDC/USDT stays as it is', () => {
    const stable = position(POOLS[0]!, 9n, 100n * USDC)
    const o = obs({ sessions: sessionsOf(V7), positions: [position(BTC, 2n, 30n * USDC), stable], vaults: vaults(720n), remote: { ...SLEEVE, value: 150n * USDC } })
    // At exposure 0 the band leaves its 3 % where it is.
    expect(decide(o, withEngineSettings(V7, { ...DEFAULT_ENGINE_SETTINGS, exposure: { volatileBps: 0 } })).proposal).toBeNull()
    const end = settle(o, vaulted(V7))
    expect(end.positions).toEqual([stable])
    expect(end.balances).toMatchObject({ cbBTC: 0n, USDC: 0n })
    expect(end.vaults![0]!.assets > 749n * USDC).toBe(true)
    // With no sleeve the 3 % is inside the deposit band: it goes to the vault all the same.
    const whole = settle({ ...o, vaults: vaults(870n), remote: { ...SLEEVE, value: 0n } }, vaulted(V7))
    expect(whole.balances).toMatchObject({ cbBTC: 0n, USDC: 0n })
    expect(whole.vaults![0]!.assets > 899n * USDC).toBe(true)
  })

  test('a price move alone never makes it trade, and a position out of range is taken out, never re-ranged', () => {
    // With what a finished account can still hold: a USDC/USDT position and dust of both tokens.
    const dust = { USDC: 0n, USDT: 0n, cbBTC: 1n, WETH: 1_000_000_000n }
    const end = obs({ balances: dust, positions: [position(POOLS[0]!, 9n, 100n * USDC)], vaults: vaults(900n) })
    for (const by of [-3_000, 0, 3_000]) {
      const moved = { ...end, pools: end.pools.map((p) => (p.name === POOLS[0]!.name ? p : { ...p, tick: p.tick + by, twapTick: p.tick + by, sqrtPriceX96: sqrtRatioAtTick(p.tick + by) })) }
      expect(decide(moved, vaulted(V8)).proposal).toBeNull()
      // The same account without the choice moves money.
      expect(decide(moved, at()).proposal).not.toBeNull()
    }
    const out = balanced({ positions: [position(WETH, 1n, 250n * USDC, 1_300), position(BTC, 2n, 250n * USDC)] })
    expect(decide(out, at()).proposal).toMatchObject({ kind: 'rerange', tokenId: 1n })
    expect(decide(out, vaulted(V8)).proposal).toMatchObject({ kind: 'reduce', tokenId: 1n })
  })

  test('an account worth more than its cap: what the engine took out of a pool still goes to the vault', () => {
    const o = obs({ balances: { USDC: 250n * USDC, USDT: 0n, cbBTC: 0n, WETH: 0n }, vaults: vaults(750n), cap: { capUsdc: 500n * USDC, elsewhereUsdc: 0n, reinvestUsdc: 250n * USDC } })
    expect(decide(o, vaulted(V8)).proposal).toMatchObject({ kind: 'vault_deposit', assets: 250n * USDC })
  })

  test('its sales go in slices the pool takes, with no exposure setting; an unread pool waits and says so', () => {
    const weth = 2_500_000_000_000_000_000n
    const withPool = (twapLiquidity: bigint | undefined) => {
      const { twapLiquidity: _drop, ...bare } = WETH
      return obs({ balances: { USDC: 0n, USDT: 0n, cbBTC: 0n, WETH: weth }, pools: [POOLS[0]!, BTC, { ...bare, liquidity: twapLiquidity ?? WETH.liquidity, ...(twapLiquidity === undefined ? {} : { twapLiquidity }) }], vaults: vaults(1_000n) })
    }
    const p = vaulted(V8, undefined, { capUsdc: 10_000 })
    expect(p.volatileExposureBps).toBeUndefined()
    const thin = decide(withPool(10n ** 17n), p).proposal as { kind: string; amountIn: bigint } | null
    expect(thin).toMatchObject({ kind: 'enter_swap', tokenIn: 'WETH', tokenOut: 'USDC' })
    expect(thin!.amountIn > 0n && thin!.amountIn < weth).toBe(true)
    const unread = decide(withPool(undefined), p)
    expect(unread.proposal).toBeNull()
    expect(unread.buckets).toContainEqual({ bucket: 'risk', code: 'DECIDE_WAIT_DEPTH' })
  })

  test('finished (ST-08) says what the engine does: false while a step is left, true when none is, near every floor', () => {
    const p = vaulted(V8)
    let steps = 0
    let done = 0
    // Raw USDC around the op cost (a few cents) and the deposit floor, and well over both.
    for (const risk of [0n, 3_000n, 60_000n, 250n * USDC])
      for (const btc of [0n, 20_000n, 40n * USDC])
        for (const weth of [0n, 10_000_000_000n, 40_000_000_000_000n, 10n ** 16n])
          for (const usdc of [0n, 900_000n, 4n * USDC, 9n * USDC, 30n * USDC]) {
            const positions = [...(risk ? [position(WETH, 1n, risk)] : []), ...(btc ? [position(BTC, 2n, btc)] : [])]
            let o = obs({ positions, balances: { USDC: usdc, USDT: 0n, cbBTC: 0n, WETH: weth }, vaults: vaults(500n) })
            for (let i = 0; ; i++) {
              if (i > 20) throw new Error('never settles')
              const { proposal } = decide(o, p)
              expect([proposal?.kind ?? null, vaultMoveDone(o, p)]).toEqual([proposal?.kind ?? null, !proposal])
              if (!proposal) break
              steps++
              o = after(o, proposal)
            }
            done++
          }
    expect([done, steps > 200]).toEqual([240, true])
  })

  test('finished at the edges of the floors: two positions worth an exit only together, and the smallest deposit', () => {
    const p = vaulted(V8)
    const cost = (opCostInSavings(obs(), 'USDC') * BigInt(p.harvest.costFactorBps)) / 10_000n
    const small = (id: bigint) => position(WETH, id, (cost * 7n) / 10n)
    for (const [positions, left] of [[[small(1n)], false], [[small(1n), small(3n)], true]] as const) {
      const o = obs({ positions: [...positions], vaults: vaults(500n) })
      expect([!!decide(o, p).proposal, vaultMoveDone(o, p)]).toEqual([left, !left])
    }
    const floor = vaultFloorOf(obs(), p)
    for (const [usdc, left] of [[floor - 1n, false], [floor, true]] as const) {
      const o = obs({ balances: { USDC: usdc, USDT: 0n, cbBTC: 0n, WETH: 0n }, vaults: vaults(500n) })
      expect([!!decide(o, p).proposal, vaultMoveDone(o, p)]).toEqual([left, !left])
    }
  })

  test('finished: USDC/USDT does not count, USDC over the cap does not count, USDC a full vault cannot take does', () => {
    const p = vaulted(V8)
    const idle = { USDC: 100n * USDC, USDT: 0n, cbBTC: 0n, WETH: 0n }
    expect(vaultMoveDone(obs({ positions: [position(POOLS[0]!, 9n, 100n * USDC)], vaults: vaults(900n) }), p)).toBe(true)
    const capped = obs({ balances: idle, vaults: vaults(500n), cap: { capUsdc: 500n * USDC, elsewhereUsdc: 0n } })
    expect(decide(capped, p).proposal).toBeNull()
    expect(vaultMoveDone(capped, p)).toBe(true)
    const full = obs({ balances: idle, vaults: vaults(500n).map((v) => ({ ...v, maxDeposit: 0n })) })
    expect(decide(full, p).proposal).toBeNull()
    expect(vaultMoveDone(full, p)).toBe(false)
  })

  test('finished: harvested USDC under its own floor does not count, over it does', () => {
    // 5 bps of 40,000 USDC: harvested savings wait up to 20, a plain deposit does not.
    const big = (pending: bigint, usdc = 15n) => obs({ balances: { USDC: usdc * USDC, USDT: 0n, cbBTC: 0n, WETH: 0n }, vaults: vaults(40_000n), savings: { pending, shares: {} } })
    expect([vaultMoveDone(big(15n * USDC), vaulted(V8)), vaultMoveDone(big(0n), vaulted(V8)), vaultMoveDone(big(25n * USDC, 25n), vaulted(V8))]).toEqual([true, false, false])
  })

  test('finished is never said of what could not be read, of a deposit not safe yet, or of another strategy', () => {
    const end = obs({ vaults: vaults(1_000n) })
    expect(vaultMoveDone(end, vaulted(V8))).toBe(true)
    const unsafe = { ...end, balances: { ...end.balances, USDC: 50n * USDC }, deposits: [{ token: 'USDC', amount: 50n * USDC, safe: false }] } as unknown as Observation
    const cap = { capUsdc: 5_000n * USDC, elsewhereUsdc: null }
    // USDC the engine holds only because it does not know what the account has on another chain, and lends once it does.
    const sleeve = (elsewhereIncludesRemote?: boolean) => ({ ...end, balances: { ...end.balances, USDC: 300n * USDC }, remote: { ...SLEEVE, value: 100n * USDC }, cap: { capUsdc: 5_000n * USDC, elsewhereUsdc: 0n, ...(elsewhereIncludesRemote === undefined ? {} : { elsewhereIncludesRemote }) } })
    expect([sleeve(), sleeve(false), sleeve(true)].map((o) => decide(o, vaulted(V8)).proposal?.kind ?? null)).toEqual([null, 'vault_deposit', 'vault_deposit'])
    for (const o of [sleeve(), sleeve(false), sleeve(true)]) expect(vaultMoveDone(o, vaulted(V8))).toBe(false)
    expect(vaultMoveDone({ ...sleeve(false), balances: end.balances }, vaulted(V8))).toBe(true)
    for (const o of [{ ...end, vaultsUnread: ['vault:gtUSDCp'] }, { ...end, cap }, unsafe, { ...end, pools: [POOLS[0]!, BTC] }, { ...end, pools: [POOLS[0]!, BTC], positions: [position(WETH, 1n, 250n * USDC)] }]) expect(vaultMoveDone(o as Observation, vaulted(V8))).toBe(false)
    for (const p of [at(), at(0), { ...V8, strategy: 'unknown' as const }]) expect(vaultMoveDone(end, p)).toBe(false)
  })

  test('a policy whose Stable bucket is a pool is not covered: the weights never put the account in that pool', () => {
    expect([V7, V8].every(strategyCovers)).toBe(true)
    expect([conservadorLiveV5, oneAuthV4Live].some(strategyCovers)).toBe(false)
    expect(weightTargets(balanced(), { ...conservadorLiveV5, strategy: 'vault' })).toBeNull()
  })

  test('the choice is in the hash of the policy the decision names, and a policy with no Stable bucket is left as it is', () => {
    expect(decide(balanced(), vaulted(V8)).policyRef.hash).not.toBe(decide(balanced(), at()).policyRef.hash)
    const sleeve: PolicyVersion = { ...sleeveEnginePolicy(liveWmonUsdcMonadV6), strategy: 'vault' }
    expect(weightTargets(balanced(), sleeve)).toBeNull()
  })
})

describe('strategy unknown (otto/mamoru#617)', () => {
  const unknown = (p: PolicyVersion, over: object = {}): PolicyVersion => ({ ...withEngineSettings(p, { ...DEFAULT_ENGINE_SETTINGS, ...over }), strategy: 'unknown' })
  const V7 = v7EnginePolicy(conservadorLiveV7)
  const sessionsOf = (p: PolicyVersion) => p.session.grants.map((g, i) => ({ grant: grantKey(g), permissionId: `0x${(i + 1).toString(16).padStart(2, '0').repeat(32)}` as const, validUntil: 10_000, active: true, ...(grantKey(g) === 'bridge-out' ? { bridgeLimit: { kind: 'none' as const } } : {}) }))
  const idle = (usdc: bigint) => ({ USDC: usdc * USDC, USDT: 0n, cbBTC: 0n, WETH: 0n })
  /** What an account may still do: collect, take out of a pool, sell to USDC, lend. Anything else buys. */
  const buys = (p: Proposal | null) => !!p && !['harvest', 'reduce', 'vault_deposit'].includes(p.kind) && !(p.kind === 'enter_swap' && p.tokenOut === 'USDC')

  test('no policy buys with money waiting, where each of them does when the strategy is known', () => {
    let bought = 0
    for (const p of Object.values(POLICIES)) {
      const o = obs({ sessions: sessionsOf(p), balances: idle(1_000n), remote: { ready: true, inFlight: 0n, value: 0n } })
      for (const policy of [p, v7EnginePolicy(p)]) {
        if (buys(decide(o, withEngineSettings(policy, DEFAULT_ENGINE_SETTINGS)).proposal)) bought++
        const d = decide(o, unknown(policy))
        expect([p.policyId, d.proposal?.kind ?? 'hold', buys(d.proposal)]).toEqual([p.policyId, d.proposal?.kind ?? 'hold', false])
      }
    }
    expect(bought).toBeGreaterThan(8)
  })

  test('an account already in the vault stays there: nothing is redeemed for an entry', () => {
    const o = obs({ vaults: vaults(1_000n) })
    expect(decide(o, at()).proposal).toMatchObject({ kind: 'vault_redeem' })
    expect(decide(o, unknown(V8)).proposal).toBeNull()
  })

  test('new money may be lent, up to the share of the policy, and the rest says it waits', () => {
    const o = obs({ balances: idle(1_000n) })
    expect(decide(o, unknown(V8)).proposal).toMatchObject({ kind: 'vault_deposit', assets: 500n * USDC })
    const lent = decide(obs({ balances: idle(500n), vaults: vaults(500n) }), unknown(V8))
    expect(lent.proposal).toBeNull()
    expect(lent.waiting!.map((w) => [w.bucket, w.code])).toEqual([['risk', 'DECIDE_ENTRY_PAUSED_SCHEDULED'], ['btc-usdc', 'DECIDE_ENTRY_PAUSED_SCHEDULED']])
  })

  test('nothing is bridged out, and what the account holds of a token is not sold because of it', () => {
    expect([...pausedBuckets(obs(), unknown(V7))].sort()).toEqual([...V7.buckets, ...V7.remoteBuckets!].map((b) => b.id).filter((id) => id !== 'stables').sort())
    const o = obs({ sessions: sessionsOf(V7), positions: [position(WETH, 1n, 350n * USDC)], balances: idle(150n), vaults: vaults(500n), remote: { ready: true, inFlight: 0n, value: 0n } })
    expect(decide(o, withEngineSettings(V7, DEFAULT_ENGINE_SETTINGS)).proposal).toMatchObject({ kind: 'bridge_out' })
    expect(decide(o, unknown(V7)).proposal).toBeNull()
    const token = obs({ balances: { ...idle(0n), WETH: 10n ** 17n }, vaults: vaults(1_000n) })
    expect(decide(token, unknown(V8)).proposal).toBeNull()
  })

  test('an entry already begun is not finished, a re-mint after a re-range included, and a small position is not added to', () => {
    for (const after of [null, 900n]) {
      const swapped = obs({ balances: { ...idle(125n), WETH: 31n * 10n ** 15n }, vaults: vaults(500n), positions: [position(BTC, 2n, 250n * USDC)], lastRerangeAt: after })
      expect(decide(swapped, at()).proposal).toMatchObject({ kind: 'enter_mint', pool: WETH.name })
      expect(decide(swapped, unknown(V8)).proposal).toBeNull()
    }
    const small = obs({ balances: { ...idle(75n), WETH: 185n * 10n ** 14n }, vaults: vaults(500n), positions: [{ ...position(WETH, 1n, 100n * USDC), admitted: true }, position(BTC, 2n, 250n * USDC)] })
    expect(decide(small, at()).proposal).toMatchObject({ kind: 'increase_liquidity', tokenId: 1n })
    expect(decide(small, unknown(V8)).proposal).toBeNull()
  })

  test('a position out of range stays as it is, and two in one pool are not merged', () => {
    const out = balanced({ positions: [position(WETH, 1n, 250n * USDC, 1_300), position(BTC, 2n, 250n * USDC)] })
    expect(decide(out, at()).proposal).toMatchObject({ kind: 'rerange', tokenId: 1n })
    expect(decide(out, unknown(V8)).proposal).toBeNull()
    const two = balanced({ positions: [{ ...position(WETH, 1n, 125n * USDC), admitted: true }, { ...position(WETH, 3n, 125n * USDC, 120), admitted: true }, position(BTC, 2n, 250n * USDC)] })
    expect(decide(two, at()).proposal).toMatchObject({ kind: 'rerange', why: 'merge' })
    expect(decide(two, unknown(V8)).proposal).toBeNull()
  })

  test('the ways out run as always: a bucket over its weight is trimmed, and a brake of the settings empties it', () => {
    const heavy = obs({ positions: [position(WETH, 1n, 500n * USDC), position(BTC, 2n, 250n * USDC)], vaults: vaults(250n) })
    expect(decide(heavy, unknown(V8)).proposal).toEqual(decide(heavy, at()).proposal)
    expect(decide(heavy, unknown(V8)).proposal).toMatchObject({ kind: 'reduce', tokenId: 1n })
    expect(decide(balanced(), unknown(V8, { exposure: { volatileBps: 0 } })).proposal).toMatchObject({ kind: 'reduce' })
  })
})
