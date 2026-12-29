import { describe, expect, test } from 'bun:test'
import { conservadorLiveV8, conservadorLiveV9, DEFAULT_ENGINE_SETTINGS, type EngineSettings, grantKey, type PolicyVersion, type Stop, v7EnginePolicy, withEngineSettings, withStrategy } from '@mamoru/policy'
import { address, baseRegistry, entry } from '@mamoru/registry'
import { sqrtRatioAtTick } from '@mamoru/uniswap-v3/quote'
import { bucketObs, canonicalJson, decide, positionValue, stopHighAt, stopShareAt, stopShareOf, type StopState, stopStep, stopValueOf, upTicksOf, weightTargets, type Observation, type PoolObs, type PositionObs, type Proposal, type VaultObs } from './index.ts'
import { pausedBuckets } from './guard/pause.ts'
import { amountsForLiquidity, inSavings } from './value.ts'

// otto/mamoru#553 (spec 021): the automatic stop on conservador-live-v8 as the engine runs it (Stable 50 in vaults /
// WETH-USDC 25 / USDC-cbBTC 25). Floor 85 % of the high, multiplier 2: at most 30 % in the pools at the high, none 15 % under it.
const V8 = v7EnginePolicy(conservadorLiveV8)
const STOP: Stop = { floorBps: 8500, multiplier: 2, reentry: 'hand' }
const settings = (stop: Stop | null | undefined, over: Partial<EngineSettings> = {}): EngineSettings => ({ ...DEFAULT_ENGINE_SETTINGS, ...over, ...(stop === undefined ? {} : { stop }) })
const OFF = withEngineSettings(V8, settings(undefined))
const ON = withEngineSettings(V8, settings(STOP))
const USDC = 1_000_000n
const DAY = 86_400
const ONE_SHARE = 10n ** 18n
const PRICE = 1_117_043n

function pool(name: string, tick: number): PoolObs {
  const e = entry(name, baseRegistry)
  return { name, address: e.address, token0: e.token0!, token1: e.token1!, fee: e.fee!, tickSpacing: e.tickSpacing!, sqrtPriceX96: sqrtRatioAtTick(tick), tick, liquidity: 10n ** 22n, twapTick: tick, twapLiquidity: 10n ** 22n, identity: { factoryPool: e.address, token0: address(e.token0!, baseRegistry), token1: address(e.token1!, baseRegistry), fee: e.fee!, tickSpacing: e.tickSpacing! } }
}
const WETH = pool('pool:WETH/USDC/3000', -193_380)
const BTC = pool('pool:USDC/cbBTC/500', -69_080)
const POOLS = [pool('pool:USDC/USDT/100', 1), BTC, WETH]

const sharesOf = (assets: bigint) => (assets * ONE_SHARE) / PRICE
function vault(name: string, assets: bigint): VaultObs {
  const shares = name === 'vault:gtUSDCp' ? sharesOf(assets) : assets
  return { name, shares, assets, maxWithdraw: assets, maxDeposit: 10n ** 30n, maxRedeem: shares } as VaultObs
}
const vaults = (stable: bigint) => [vault('vault:gtUSDCp', stable * USDC), vault('vault:waBasUSDC', 0n)]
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
/** An account with `stable` in the vault and `each` in each pool, whose high is `high` (all in USDC, less the units a position loses to rounding). `high` null: not known. */
const account = (stable: bigint, each: bigint, high: bigint | null, over: Partial<Observation> = {}) =>
  obs({ positions: each > 0n ? [position(WETH, 1n, each * USDC), position(BTC, 2n, each * USDC)] : [], vaults: vaults(stable), ...(high === null ? {} : { guard: { pools: {}, peakValue: high * USDC - 1_000n } }), ...over })
const weights = (o: Observation, p: PolicyVersion) => Object.fromEntries((weightTargets(o, p) ?? []).map((b) => [b.id, b.preference]))
const allowed = new Set(V8.session.grants.map(grantKey))

/** The account after `p` at the pool prices. */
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
  throw new Error(`an account going to Stable must not ${p.kind}`)
}
/** Review after review until the engine has nothing left to do; each step is one the signed sessions allow. */
function settle(o: Observation, p: PolicyVersion): Observation {
  for (let i = 0; i < 20; i++) {
    const d = decide(o, p)
    if (!d.proposal) return o
    expect(allowed.has((d.proposal as { grant: string }).grant)).toBe(true)
    o = after(o, d.proposal)
  }
  throw new Error('never settles')
}

describe('off (every strategy today)', () => {
  test('the same policy bytes, and byte for byte the same decision, whatever the high says', () => {
    expect(canonicalJson(OFF)).toBe(canonicalJson(withEngineSettings(V8, DEFAULT_ENGINE_SETTINGS)))
    expect(canonicalJson(OFF)).not.toContain('stop')
    const cases = [account(500n, 250n, null), account(300n, 250n, null), account(1_000n, 0n, null), account(0n, 0n, null), account(500n, 250n, null, { balances: { USDC: 300n * USDC, USDT: 0n, cbBTC: 0n, WETH: 0n } }), obs({ positions: [position(WETH, 1n, 250n * USDC, 1_300), position(BTC, 2n, 250n * USDC)], vaults: vaults(500n) })]
    for (const o of cases) {
      const plain = canonicalJson(decide(o, V8))
      for (const p of [OFF, withEngineSettings(V8, settings(null)), withEngineSettings(ON, settings(undefined))]) expect(canonicalJson(decide(o, p))).toBe(plain)
      expect(weightTargets(o, OFF)).toBeNull()
      expect(pausedBuckets(o, OFF).size).toBe(0)
    }
  })

  test("the owner's `vault` decides the same with the setting on and off; `70 / 30` too", () => {
    const vaulted = (s: EngineSettings) => withStrategy(withEngineSettings(V8, s), { strategy: 'vault', policyId: null })
    for (const o of [account(500n, 250n, null), account(500n, 250n, 2_000n), account(1_000n, 0n, 1_000n)]) expect(canonicalJson(decide(o, vaulted(settings(STOP))))).toBe(canonicalJson(decide(o, vaulted(settings(undefined)))))
    expect(canonicalJson(withEngineSettings(conservadorLiveV9, settings(STOP)))).toBe(canonicalJson(withEngineSettings(conservadorLiveV9, settings(undefined))))
  })
})

describe('the share in force (SP-05)', () => {
  test('60 % of the volatile weight at the high, less with the fall, none at the floor, in steps of 5 points', () => {
    const share = (value: bigint) => stopShareAt(value * USDC, 1_000n * USDC, V8, STOP)
    expect([1_000n, 990n, 950n, 900n, 860n, 855n, 850n, 700n].map(share)).toEqual([6000, 5500, 4000, 2000, 0, 0, 0, 0])
    // Over the high the high is the value itself.
    expect(share(1_200n)).toBe(6000)
    for (let v = 840n; v < 1_010n; v++) expect(share(v) % 500).toBe(0)
  })

  test('a value of 0 or no volatile weight is not a floor that was hit', () => {
    expect(stopShareAt(0n, 1_000n * USDC, V8, STOP)).toBe(10_000)
    expect(weights(account(0n, 0n, 1_000n), ON)).toEqual({ stables: 5000, risk: 2500, 'btc-usdc': 2500, 'stables-lp': 0 })
    expect(decide(account(0n, 0n, 1_000n), ON).proposal).toBeNull()
  })

  test('the pools take that share and Stable the rest, never above the preferences', () => {
    expect(weights(account(500n, 250n, 1_000n), ON)).toEqual({ stables: 7000, risk: 1500, 'btc-usdc': 1500, 'stables-lp': 0 })
    expect(weights(account(500n, 200n, 1_000n), ON)).toEqual({ stables: 9000, risk: 500, 'btc-usdc': 500, 'stables-lp': 0 })
    const loose = withEngineSettings(V8, settings({ floorBps: 5000, multiplier: 5, reentry: 'hand' }))
    expect(weights(account(500n, 250n, 1_000n), loose)).toEqual({ stables: 5000, risk: 2500, 'btc-usdc': 2500, 'stables-lp': 0 })
  })

  test('with the exposure setting too, the two multiply: neither undoes the other', () => {
    const both = withEngineSettings(V8, settings(STOP, { exposure: { volatileBps: 5000 } }))
    expect(weights(account(500n, 250n, 1_000n), both)).toEqual({ stables: 8500, risk: 750, 'btc-usdc': 750, 'stables-lp': 0 })
    expect(weights(account(500n, 250n, 1_000n), withEngineSettings(V8, settings(STOP, { exposure: { volatileBps: 0 } })))).toEqual({ stables: 10_000, risk: 0, 'btc-usdc': 0, 'stables-lp': 0 })
  })

  test('savings are not the policy\'s: they move neither the value nor the share', () => {
    const plain = account(500n, 200n, 1_000n)
    const saved = { ...account(900n, 200n, 1_000n), savings: { pending: 0n, shares: { 'vault:gtUSDCp': sharesOf(400n * USDC) } } } as Observation
    expect(stopShareOf(bucketObs(saved, ON), ON, STOP)).toBe(stopShareOf(plain, ON, STOP))
    expect(decide(saved, ON).targets).toEqual(decide(plain, ON).targets)
  })

  test('the price of one block neither makes a high nor sells: the value is taken at the TWAP', () => {
    const o = account(500n, 250n, 1_000n)
    const spiked = { ...o, pools: o.pools.map((p) => (p.name === WETH.name ? { ...p, tick: p.tick - 3_000, sqrtPriceX96: sqrtRatioAtTick(p.tick - 3_000) } : p)) }
    expect(stopValueOf(spiked, ON)).toBe(stopValueOf(o, ON)!)
    expect(weights(spiked, ON)).toEqual(weights(o, ON))
  })
})

describe('going to Stable', () => {
  test('turned on at the high it sells down to 70 / 15 / 15 and stays there', () => {
    const done = settle(account(500n, 250n, 1_000n), ON)
    expect(done.positions.map((p) => p.tokenId)).toEqual([1n, 2n])
    for (const p of done.positions) expect(Number(positionValue(p, p.pool === WETH.name ? WETH : BTC, 'USDC'))).toBeCloseTo(150e6, -6)
    expect(Number(done.vaults![0]!.assets) / 1e6).toBeCloseTo(700, 0)
  })

  test('at the floor every position is taken out whole, whatever its size, and all of it ends in the vault', () => {
    for (const each of [175n, 20n]) {
      const o = account(850n - 2n * each, each, 1_000n)
      const done = settle(o, ON)
      expect(done.positions).toEqual([])
      expect(done.balances).toMatchObject({ cbBTC: 0n, WETH: 0n })
      expect(Number(done.vaults![0]!.assets) / 1e6).toBeCloseTo(850, 0)
      expect(decide(done, ON).proposal).toBeNull()
    }
  })

  test('at the floor an out-of-range position is closed, not re-ranged', () => {
    const o = account(350n, 0n, 1_000n, { positions: [position(WETH, 1n, 250n * USDC, 1_300), position(BTC, 2n, 250n * USDC)] })
    expect(decide(o, OFF).proposal).toMatchObject({ kind: 'rerange' })
    expect(decide(o, ON).proposal).toMatchObject({ kind: 'reduce', liquidity: o.positions[0]!.liquidity })
  })

  test('the token is sold in the slices its pool takes, never the whole of it into a thin pool', () => {
    const weth = 2_500_000_000_000_000_000n
    const thin = obs({ balances: { USDC: 0n, USDT: 0n, cbBTC: 0n, WETH: weth }, pools: [POOLS[0]!, BTC, { ...WETH, liquidity: 10n ** 17n, twapLiquidity: 10n ** 17n }], vaults: vaults(1_000n), guard: { pools: {}, peakValue: 100_000n * USDC } })
    const p = decide(thin, ON).proposal as { kind: string; tokenIn: string; amountIn: bigint }
    expect(p).toMatchObject({ kind: 'enter_swap', tokenIn: 'WETH', tokenOut: 'USDC' })
    expect(p.amountIn > 0n && p.amountIn < weth).toBe(true)
  })

  test('a deposit at the floor goes to Stable: the pools stay shut', () => {
    const o = account(850n, 0n, 1_000n, { balances: { USDC: 100n * USDC, USDT: 0n, cbBTC: 0n, WETH: 0n } })
    // The high as the operator moves it: 1,000 x 950 / 850.
    const moved = { ...o, guard: { pools: {}, peakValue: (1_000n * USDC * 950n) / 850n } }
    expect(decide(moved, ON).proposal).toMatchObject({ kind: 'vault_deposit', bucket: 'stables', assets: 100n * USDC })
  })

  test('turned off while in Stable it goes back to the pools by the ordinary steps', () => {
    const parked = account(850n, 0n, 1_000n)
    expect(decide(parked, ON).proposal).toBeNull()
    expect(decide(parked, OFF).proposal).toMatchObject({ kind: 'vault_redeem', bucket: 'stables', assets: 425n * USDC })
    // And so it does when its high starts again: 60 % of the weight.
    expect(decide(account(850n, 0n, 850n), ON).proposal).toMatchObject({ kind: 'vault_redeem', bucket: 'stables', assets: 255n * USDC })
  })

  test('between two reviews in the same step the premise is the same: a price that moves a little asks for nothing new', () => {
    const at = (high: bigint) => decide({ ...account(700n, 150n, null), guard: { pools: {}, peakValue: high } }, ON)
    expect(at(1_000n * USDC + 500_000n).premiseHash).toBe(at(1_000n * USDC + 900_000n).premiseHash)
  })
})

describe('its high or the value not known (SP-07)', () => {
  const unreadVault = (o: Observation): Observation => ({ ...o, vaults: o.vaults!.slice(1), vaultsUnread: ['vault:gtUSDCp'] })
  const noTwap = (o: Observation): Observation => ({ ...o, pools: o.pools.map((p) => (p.name === WETH.name ? { ...p, twapTick: null } : p)) })

  test('nothing is sold because of it, and nothing is bought into what it cuts', () => {
    const full = account(500n, 250n, null)
    expect(weights(full, ON)).toEqual({ stables: 5000, risk: 2500, 'btc-usdc': 2500, 'stables-lp': 0 })
    expect(decide(full, ON).proposal).toBeNull()
    expect([...pausedBuckets(full, ON)].sort()).toEqual(['btc-usdc', 'risk', 'stables-lp'])
    // Parked in Stable by the stop before the read failed: it stays there.
    expect(decide(account(850n, 0n, null), ON).proposal).toBeNull()
    // Out of range: not closed, because it could not be opened again.
    expect(decide(account(500n, 0n, null, { positions: [position(WETH, 1n, 250n * USDC, 1_300), position(BTC, 2n, 250n * USDC)] }), ON).proposal).toBeNull()
  })

  test('a vault or a TWAP that was not read is not a fall', () => {
    for (const broken of [unreadVault, noTwap]) {
      const o = broken(account(500n, 250n, 1_000n))
      expect(stopValueOf(o, ON)).toBeNull()
      expect(stopShareOf(o, ON, STOP)).toBeNull()
      expect(['reduce', 'enter_swap', 'rerange']).not.toContain(decide(o, ON).proposal?.kind as string)
    }
  })
})

describe('the high (SP-06)', () => {
  const S = STOP
  const at = (now: number, value: bigint, flow = 0n, ups: Record<string, number> = {}) => ({ now, value: value * USDC, flow: flow * USDC, ups })
  const high = (h: bigint, since = 0): StopState => ({ high: h * USDC, since })

  test('starts at the value, follows it up, stays when it falls', () => {
    const a = stopStep(null, at(10, 900n), S)
    expect(a).toEqual(high(900n, 10))
    expect(stopStep(a, at(20, 1_000n), S)).toEqual(high(1_000n, 20))
    expect(stopStep(high(1_000n, 20), at(30, 900n), S)).toEqual(high(1_000n, 20))
  })

  test('a deposit and a withdrawal move it in proportion: the share is the one before them, also at the floor', () => {
    const share = (s: StopState, value: bigint) => stopShareAt(value * USDC, s.high, V8, S)
    for (const [before, was] of [[950n, 4000], [850n, 0], [600n, 0]] as const) {
      expect(share(high(1_000n), before)).toBe(was)
      for (const flow of [500n, 10_000n, -before / 2n, -(before - 1n)]) {
        const s = stopStep(high(1_000n), at(5, before + flow, flow), S)
        expect(s.since).toBe(0)
        expect(share(s, before + flow)).toBe(was)
      }
    }
    // Neither is a new high nor a fall.
    expect(stopStep(high(1_000n), at(5, 1_400n, 500n), S).high).toBe((1_000n * USDC * 1_400n) / 900n)
  })

  test('nothing left, or nothing before a deposit: it starts again from the value', () => {
    expect(stopStep(high(1_000n), at(5, 0n, -900n), S)).toEqual(high(0n, 5))
    expect(stopStep(high(0n), at(6, 300n, 300n), S)).toEqual(high(300n, 6))
    expect(stopStep(high(1_000n), at(7, 300n, 300n), S)).toEqual(high(300n, 7))
    // More came in than there is: books that do not add up are not a fall.
    expect(stopStep(high(1_000n), at(8, 300n, 500n), S)).toEqual(high(300n, 8))
  })
})

describe('the way back in (SP-08)', () => {
  const read = (day: number, value: bigint, ups: Record<string, number> = {}) => ({ now: day * DAY, value: value * USDC, flow: 0n, ups })

  test('`hand`: never by itself; once for each time somebody asks', () => {
    const s: StopState = { high: 1_000n * USDC, since: 0 }
    expect(stopStep(s, read(400, 850n), STOP)).toEqual(s)
    const armed: Stop = { ...STOP, rearmAt: 10 * DAY }
    expect(stopStep(s, read(9, 850n), armed)).toEqual(s)
    const again = stopStep(s, read(10, 850n), armed)
    expect(again).toEqual({ high: 850n * USDC, since: 10 * DAY })
    expect(stopStep(again, read(11, 700n), armed)).toEqual(again)
  })

  test('`decayDays`: down in a straight line to the value, the same whenever it is read, and made again at the end', () => {
    const rule: Stop = { ...STOP, reentry: { decayDays: 30 } }
    const s: StopState = { high: 1_000n * USDC, since: 0 }
    expect([0, 10, 15, 30].map((d) => stopHighAt(s, d * DAY, 700n * USDC, rule) / USDC)).toEqual([1_000n, 900n, 850n, 700n])
    // Stepping every day changes nothing until the last one.
    let x = s
    for (let d = 1; d < 30; d++) x = stopStep(x, read(d, 700n), rule)
    expect(x).toEqual(s)
    expect(stopStep(x, read(30, 700n), rule)).toEqual({ high: 700n * USDC, since: 30 * DAY })
    expect(stopHighAt(s, -5, 700n * USDC, rule)).toBe(s.high)
    // Any other rule reads the high as it is.
    expect(stopHighAt(s, 400 * DAY, 700n * USDC, STOP)).toBe(s.high)
  })

  test('`ema`: only after a pool was under its average, and only once every pool is back over it', () => {
    const rule: Stop = { ...STOP, reentry: 'ema' }
    const run = (path: [value: bigint, a: number, b: number][]) => path.reduce<StopState | null>((s, [v, a, b], i) => stopStep(s, read(i, v, { a, b }), rule), null)!
    const fall: [bigint, number, number][] = [[1_000n, 0, 0], [1_000n, 0, 0], [900n, -1_000, -1_000], [850n, -2_000, -2_000]]
    expect(run(fall)).toMatchObject({ high: 1_000n * USDC, under: true })
    // One pool back over its average is not enough.
    expect(run([...fall, [860n, 500, -2_500]])).toMatchObject({ high: 1_000n * USDC, under: true })
    const back = run([...fall, [860n, 500, 500]])
    expect(back).toMatchObject({ high: 860n * USDC, since: 4 * DAY })
    expect(back.under).toBeUndefined()
    // A small dip that never took a pool under its average re-arms nothing.
    expect(run([[1_000n, 0, 0], [990n, 0, 0], [980n, 10, 10], [970n, 20, 20]])).toMatchObject({ high: 1_000n * USDC })
    // Less than a day of prices is no average.
    const young = [0, 1, 2].reduce<StopState | null>((s, h) => stopStep(s, { now: h * 3600, value: (1_000n - BigInt(h) * 50n) * USDC, flow: 0n, ups: { a: h === 1 ? -500 : 500 } }, rule), null)!
    expect(young).toMatchObject({ high: 1_000n * USDC })
  })

  test('the averages read each pool as the price of its volatile token, whichever side it is on', () => {
    expect(upTicksOf(obs(), V8)).toEqual({ [WETH.name]: WETH.twapTick!, [BTC.name]: -BTC.twapTick! })
  })
})
