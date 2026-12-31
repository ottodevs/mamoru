import { describe, expect, test } from 'bun:test'
import { conservadorLiveV8, conservadorLiveV9, DEFAULT_ENGINE_SETTINGS, type EngineSettings, grantKey, type PolicyVersion, type Stop, v7EnginePolicy, withEngineSettings, withStrategy } from '@mamoru/policy'
import { address, baseRegistry, entry } from '@mamoru/registry'
import { sqrtRatioAtTick } from '@mamoru/uniswap-v3/quote'
import { bucketObs, canonicalJson, decide, positionValue, stopActs, stopHeldAt, stopHighAt, stopLimitAt, type StopRead, type StopState, stopStep, stopValueOf, stopPricesOf, stopWorthAt, weightTargets, type Observation, type PoolObs, type PositionObs, type Proposal, type VaultObs } from './index.ts'
import { stopSaleOf } from './rebalance/stop-sale.ts'
import { amountsForLiquidity, inSavings } from './value.ts'

// otto/mamoru#553 (spec 023): the automatic stop on conservador-live-v8 as the engine runs it (Stable 50 in vaults /
// WETH-USDC 25 / USDC-cbBTC 25). Floor 85 % of the high, multiplier 2: at most 30 % in the pools at the high, none 15 % under it.
const V8 = v7EnginePolicy(conservadorLiveV8)
const STOP: Stop = { floorBps: 8500, multiplier: 2, reentry: 'hand' }
const settings = (stop: Stop | null | undefined, over: Partial<EngineSettings> = {}): EngineSettings => ({ ...DEFAULT_ENGINE_SETTINGS, ...over, ...(stop === undefined ? {} : { stop }) })
/** The policy of an account the ops flag names. */
const engine = (p: PolicyVersion, s: EngineSettings) => withEngineSettings(p, s, { stopNamed: true })
const OFF = engine(V8, settings(undefined))
const ON = engine(V8, settings(STOP))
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
function position(p: PoolObs, tokenId: bigint, value: bigint, shift = 0, width = 600): PositionObs {
  const probe: PositionObs = { tokenId, pool: p.name, tickLower: p.tick - width + shift, tickUpper: p.tick + width + shift, liquidity: 10n ** 15n, collectable0: 0n, collectable1: 0n, principalOwed0: 0n, principalOwed1: 0n, managed: true }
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
/** An account with `stable` in the vault and `each` in each pool (USDC, less the units a position loses to rounding). */
const account = (stable: bigint, each: bigint, over: Partial<Observation> = {}, width?: number) =>
  obs({ positions: each > 0n ? [position(WETH, 1n, each * USDC, 0, width), position(BTC, 2n, each * USDC, 0, width)] : [], vaults: vaults(stable), ...over })
const weights = (o: Observation, p: PolicyVersion) => Object.fromEntries((weightTargets(o, p) ?? []).map((b) => [b.id, b.preference]))
/** A high of `usdc`, made at 0, with the stop at `share`. */
const high = (usdc: bigint, share = 6000): StopState => ({ high: usdc * USDC, since: 0, seen: usdc * USDC, share })
/** Under `hand`, after two reads that left nothing in the pools. */
const out = (usdc: bigint): StopState => ({ ...high(usdc, 0), zeros: 2 })
/** One review as the operator and the Lab make it: the read, the state after it, and the observation `decide` gets. */
function review(o: Observation, prev: StopState | null, p: PolicyVersion = ON, flow = 0n, now = 1): { o: Observation; state: StopState } {
  const state = stopStep(prev, { ...stopValueOf(bucketObs(o, p), p)!, now, flow }, p, p.stop!)
  return { state, o: { ...o, stop: stopActs(state) } }
}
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
function settle(o: Observation, prev: StopState | null, p: PolicyVersion = ON): { o: Observation; state: StopState; ops: number } {
  for (let ops = 0; ops < 20; ops++) {
    const r = review(o, prev, p)
    const d = decide(r.o, p)
    if (!d.proposal) return { ...r, ops }
    expect(allowed.has((d.proposal as { grant: string }).grant)).toBe(true)
    o = after(r.o, d.proposal)
    prev = r.state
  }
  throw new Error('never settles')
}
/** Both tokens worth `by` of what they were: 0.9 is a fall of 10 %. */
function priced(o: Observation, by: number): Observation {
  const d = Math.round(Math.log(by) / Math.log(1.0001))
  return { ...o, pools: o.pools.map((p) => (p.name === WETH.name || p.name === BTC.name ? { ...p, ...((t) => ({ tick: t, twapTick: t, sqrtPriceX96: sqrtRatioAtTick(t) }))(p.tick + (p.name === WETH.name ? d : -d)) } : p)) }
}
const inPools = (o: Observation, id: bigint) => o.positions.filter((p) => p.tokenId === id).reduce((s, p) => s + Number(positionValue(p, o.pools.find((x) => x.name === p.pool)!, 'USDC')) / 1e6, 0)
const valueOf = (o: Observation) => stopValueOf(o, ON)!
/** What the pools hold over what the account has above its floor. */
const multiplier = (o: Observation, h: bigint) => Number(valueOf(o).volatile) / (Number(valueOf(o).value) - Number(h) * 0.85)

describe('off (every strategy today)', () => {
  test('the same policy bytes, and byte for byte the same decision, whatever a stop would say', () => {
    expect(canonicalJson(OFF)).toBe(canonicalJson(engine(V8, DEFAULT_ENGINE_SETTINGS)))
    expect(canonicalJson(OFF)).not.toContain('stop')
    const cases = [account(500n, 250n), account(300n, 250n), account(1_000n, 0n), account(0n, 0n), account(500n, 250n, { balances: { USDC: 300n * USDC, USDT: 0n, cbBTC: 0n, WETH: 0n } }), obs({ positions: [position(WETH, 1n, 250n * USDC, 1_300)], vaults: vaults(500n) })]
    for (const o of cases) {
      const plain = canonicalJson(decide(o, V8))
      for (const p of [OFF, engine(V8, settings(null)), engine(ON, settings(undefined))]) {
        expect(canonicalJson(decide(o, p))).toBe(plain)
        // A field left behind moves nothing.
        expect(canonicalJson(decide({ ...o, stop: { shareBps: 0, selling: true } }, p))).toBe(canonicalJson(decide({ ...o, stop: { shareBps: 6000 } }, p)))
        expect(decide({ ...o, stop: { shareBps: 0, selling: true } }, p).proposal).toEqual(decide(o, V8).proposal)
      }
      expect(weightTargets(o, OFF)).toBeNull()
    }
  })

  test("the owner's `vault` decides the same with the setting on and off; `70 / 30` too", () => {
    const vaulted = (s: EngineSettings) => withStrategy(engine(V8, s), { strategy: 'vault', policyId: null })
    for (const o of [account(500n, 250n), account(1_000n, 0n)]) expect(canonicalJson(decide(o, vaulted(settings(STOP))))).toBe(canonicalJson(decide(o, vaulted(settings(undefined)))))
    expect(canonicalJson(engine(conservadorLiveV9, settings(STOP)))).toBe(canonicalJson(engine(conservadorLiveV9, settings(undefined))))
  })
})

describe('the limit and the share in force (SP-05)', () => {
  const H = 1_000n * USDC
  const limit = (value: bigint) => stopLimitAt(value, H, V8, STOP)

  test('60 % of the volatile weight at the high, less with the fall, none at the floor', () => {
    expect([1_000n, 990n, 950n, 900n, 860n, 855n, 850n, 700n].map((v) => limit(v * USDC))).toEqual([6000, 5656, 4210, 2222, 465, 233, 0, 0])
    // Over the high the high is the value itself.
    expect(limit(1_200n * USDC)).toBe(6000)
  })

  test('one division, rounded down: a unit of value has the limit of its own high, not all of it', () => {
    for (const v of [1n, 2n, 7n, 99n, 1_000_000n, 10n ** 15n]) expect(stopLimitAt(v, v, V8, STOP)).toBe(6000)
    expect(stopLimitAt(H - 1n, H, V8, STOP)).toBe(5999)
    expect(stopLimitAt(850n * USDC, H, V8, STOP)).toBe(0)
    expect(stopLimitAt(850n * USDC + 1n, H, V8, STOP)).toBe(0)
  })

  test('a value of 0 or no volatile weight is not a floor that was hit', () => {
    expect(stopLimitAt(0n, H, V8, STOP)).toBe(10_000)
    const r = review(account(0n, 0n), null)
    expect(r.state).toEqual({ high: 0n, since: 1, seen: 0n, share: 10_000 })
    expect(decide(r.o, ON).proposal).toBeNull()
  })

  const read = (value: bigint, volatile: bigint, over: Partial<StopRead> = {}): StopRead => ({ value: value * USDC, volatile: volatile * USDC, ups: {}, now: 5, flow: 0n, ...over })
  const share = (s: StopState) => s.share

  test('the share does not flip at an edge: down only once the limit is a twentieth under it, up only once it is that much over the next step', () => {
    // At the high and a hair under it, again and again: one share.
    let s = stopStep(null, read(1_000n, 300n), ON, STOP)
    expect(share(s)).toBe(6000)
    for (const v of [999n, 1_000n, 995n, 1_001n, 998n, 1_002n, 994n]) expect(share((s = stopStep(s, read(v, 300n), ON, STOP)))).toBe(6000)
    // 5700 is the edge of 6000: 991.3.
    expect([992n, 991n, 990n].map((v) => share(stopStep(high(1_000n), read(v, 0n), ON, STOP)))).toEqual([6000, 5500, 5500])
    // From 3000 up: 3500 needs a limit of 3685.
    expect([930n, 936n, 937n, 960n].map((v) => share(stopStep(high(1_000n, 3000), read(v, 0n), ON, STOP)))).toEqual([3000, 3000, 3500, 4000])
    // A new high takes it to the step of a high.
    expect(share(stopStep(high(1_000n, 3000), read(1_001n, 0n), ON, STOP))).toBe(6000)
  })

  test('the share of a price going up and down a step moves once', () => {
    let s = high(1_000n)
    const seen = [986n, 989n, 986n, 990n, 986n, 988n, 987n].map((v) => share((s = stopStep(s, read(v, 0n), ON, STOP))))
    expect(new Set(seen)).toEqual(new Set([5500]))
  })

  test('the pools take that share and Stable the rest, never above the preferences', () => {
    const at = (shareBps: number, p = ON) => weights({ ...account(500n, 250n), stop: { shareBps } }, p)
    expect(at(6000)).toEqual({ stables: 7000, risk: 1500, 'btc-usdc': 1500, 'stables-lp': 0 })
    expect(at(2000)).toEqual({ stables: 9000, risk: 500, 'btc-usdc': 500, 'stables-lp': 0 })
    expect(at(10_000)).toEqual({ stables: 5000, risk: 2500, 'btc-usdc': 2500, 'stables-lp': 0 })
  })

  test('with the exposure setting too, the smaller of the two: the share is of the whole weight already', () => {
    const o = { ...account(500n, 250n), stop: { shareBps: 6000 } }
    // At the high: 30 % of the account in the pools, what the rule says and what 6000 of the weight is.
    const both = engine(V8, settings(STOP, { exposure: { volatileBps: 6000 } }))
    expect(weights(o, both)).toEqual({ stables: 7000, risk: 1500, 'btc-usdc': 1500, 'stables-lp': 0 })
    expect(weights({ ...o, stop: { shareBps: 2000 } }, both)).toEqual({ stables: 9000, risk: 500, 'btc-usdc': 500, 'stables-lp': 0 })
    const done = settle(account(500n, 250n), null, both)
    expect([inPools(done.o, 1n), inPools(done.o, 2n)].map(Math.round)).toEqual([150, 150])
    expect(weights(o, engine(V8, settings(STOP, { exposure: { volatileBps: 5000 } })))).toEqual({ stables: 7500, risk: 1250, 'btc-usdc': 1250, 'stables-lp': 0 })
    expect(weights(o, engine(V8, settings(STOP, { exposure: { volatileBps: 0 } })))).toEqual({ stables: 10_000, risk: 0, 'btc-usdc': 0, 'stables-lp': 0 })
  })

  test('savings are not the policy\'s: they move neither the value nor what is held', () => {
    const plain = account(500n, 200n)
    const saved = { ...account(900n, 200n), savings: { pending: 0n, shares: { 'vault:gtUSDCp': sharesOf(400n * USDC) } } } as Observation
    const [a, b] = [stopValueOf(bucketObs(saved, ON), ON)!, stopValueOf(plain, ON)!]
    expect([Number(a.value - b.value) <= 1, a.volatile === b.volatile]).toEqual([true, true])
  })

  test('the price of one block neither makes a high nor sells: every number is taken at the TWAP', () => {
    const o = account(500n, 250n)
    const spiked = { ...o, pools: o.pools.map((p) => (p.name === WETH.name ? { ...p, tick: p.tick - 3_000, sqrtPriceX96: sqrtRatioAtTick(p.tick - 3_000) } : p)) }
    expect(valueOf(spiked)).toEqual(valueOf(o))
    const settled = settle(account(500n, 250n), high(1_000n))
    expect(review({ ...settled.o, pools: spiked.pools }, settled.state).state).toEqual(settled.state)
    // And so is what an account is worth at the prices of another read (SP-06).
    expect(stopWorthAt(spiked, stopPricesOf(spiked), ON)).toBe(valueOf(o).value)
    // While the block and the TWAP of a pool are apart nothing is sent there, as for every trade; the other pool is sold.
    const sold = { ...review(spiked, high(1_000n)).o, stop: { shareBps: 3000, selling: true as const } }
    expect(decide(sold, ON).proposal).toMatchObject({ kind: 'reduce', pool: BTC.name })
    // With both apart the stop waits, and the decision says why.
    const both = decide({ ...sold, pools: spiked.pools.map((p) => (p.name === BTC.name ? { ...p, tick: p.tick + 3_000, sqrtPriceX96: sqrtRatioAtTick(p.tick + 3_000) } : p)) }, ON)
    expect([both.proposal, both.reason]).toEqual([null, 'EHG_PRICE_DIVERGENCE'])
    // The same for a session that ended.
    const ended = { ...account(500n, 250n), sessions: o.sessions.map((s) => (s.grant.includes(WETH.name) ? { ...s, active: false } : s)), stop: { shareBps: 3000, selling: true as const } }
    expect(decide({ ...ended, positions: [position(WETH, 1n, 300n * USDC), position(BTC, 2n, 200n * USDC)] }, ON).proposal).toMatchObject({ kind: 'reduce', pool: BTC.name })
  })

  test('the token idle in the account counts as held; the USDC/USDT kept until its owner opts in does not', () => {
    expect(valueOf(account(700n, 0n, { balances: { USDC: 0n, USDT: 0n, cbBTC: 0n, WETH: 100n * 10n ** 15n } })).volatile > 0n).toBe(true)
    const lp = { ...account(700n, 0n), positions: [position(POOLS[0]!, 9n, 300n * USDC)] }
    expect(valueOf(lp)).toMatchObject({ volatile: 0n })
    expect(review(lp, null).state).toMatchObject({ share: 6000 })
    expect(review(lp, null).state.selling).toBeUndefined()
  })
})

describe('it is a limit: what the pools hold after each read (SP-05)', () => {
  test('turned on at the high it sells down to 70 / 15 / 15 and stays there', () => {
    const done = settle(account(500n, 250n), null)
    expect([inPools(done.o, 1n), inPools(done.o, 2n)].map(Math.round)).toEqual([150, 150])
    expect(Number(done.o.vaults![0]!.assets) / 1e6).toBeCloseTo(700, 0)
    expect(done.state.selling).toBeUndefined()
  })

  test.each([0.9, 0.8, 0.7, 0.55])('settled, then the pools fall to %p: both are sold to the target of the share, and hold no more than twice the cushion', (by) => {
    const start = settle(account(500n, 250n, {}, 12_000), null)
    const fallen = priced(start.o, by)
    const done = settle(fallen, start.state)
    const { value } = valueOf(done.o)
    const target = (Number(value) / 1e6) * 0.25 * (done.state.share / 10_000)
    for (const id of [1n, 2n]) expect(Math.abs(inPools(done.o, id) - target)).toBeLessThan(0.5)
    expect(done.state.share).toBeLessThan(6000)
    expect(multiplier(done.o, start.state.high)).toBeLessThanOrEqual(2.02)
  })

  test('a fall of 45 % in steps of 1 %: at no read is there more than 2.11 times the cushion once it acted, and the floor holds', () => {
    let { o, state } = settle(account(500n, 250n, {}, 12_000), null)
    const H = state.high
    let ops = 0
    for (let i = 0; i < 60; i++) {
      const done = settle(priced(o, 0.99), state)
      ;({ o, state } = done)
      ops += done.ops
      if (state.share > 0) expect(multiplier(o, H)).toBeLessThanOrEqual(2.12)
      expect(Number(valueOf(o).value)).toBeGreaterThan(Number(H) * 0.85)
    }
    expect(state.share).toBeLessThanOrEqual(3000)
    // It is not a trade at every read: a reduce, a sale and a deposit for each pool at each of the steps it went down.
    expect(ops).toBeLessThan(75)
  })

  test('a rise with no new step sells nothing until the pools hold a twentieth over the limit, and then only down to it', () => {
    const start = settle(account(500n, 250n, {}, 12_000), null)
    const up = review(priced(start.o, 1.03), start.state)
    expect(up.state).toMatchObject({ share: 6000 })
    expect(up.state.selling).toBeUndefined()
    // One read of it may be wrong; the second sells.
    const once = review(priced(start.o, 1.4), start.state)
    expect(decide(once.o, ON).proposal).toBeNull()
    expect(settle(start.o, once.state).ops).toBe(0)
    const far = settle(priced(start.o, 1.4), once.state)
    expect(far.ops).toBeGreaterThan(0)
    expect(multiplier(far.o, far.state.high)).toBeLessThanOrEqual(2.02)
  })

  test('the token a reduce took out is sold before anything more is taken out', () => {
    // Both pools over their target by a little, and WETH idle from the last step.
    const o = { ...account(700n, 170n, { balances: { USDC: 0n, USDT: 0n, cbBTC: 0n, WETH: 8n * 10n ** 15n } }), stop: { shareBps: 6000, selling: true as const } }
    expect(decide(o, ON).proposal).toMatchObject({ kind: 'enter_swap', pool: WETH.name, tokenIn: 'WETH', tokenOut: 'USDC' })
    // A pool that cannot take it now holds nothing else back.
    const thin = { ...o, pools: [POOLS[0]!, BTC, { ...WETH, liquidity: 1n, twapLiquidity: 1n }] }
    expect(decide(thin, ON).proposal).toMatchObject({ kind: 'reduce' })
  })

  test('of the token in the account only what is over the target is sold: the rest is for its range', () => {
    // WETH: 100 in range and about 80 idle, over a target of about 156.
    const o = { ...account(700n, 0n, { positions: [position(WETH, 1n, 100n * USDC), position(BTC, 2n, 150n * USDC)], balances: { USDC: 0n, USDT: 0n, cbBTC: 0n, WETH: 20n * 10n ** 15n } }), stop: { shareBps: 6000, selling: true as const } }
    const p = decide(o, ON).proposal
    expect(p).toMatchObject({ kind: 'enter_swap', tokenIn: 'WETH' })
    const sold = p?.kind === 'enter_swap' ? p.amountIn : 0n
    expect(sold).toBeGreaterThan(10n ** 15n)
    expect(sold).toBeLessThan(15n * 10n ** 15n)
  })

  test('a pool that takes no swap now keeps its token and its positions, says so, and the other one goes on', () => {
    const o = { ...account(700n, 190n, { balances: { USDC: 0n, USDT: 0n, cbBTC: 0n, WETH: 20n * 10n ** 15n } }), stop: { shareBps: 6000, selling: true as const } }
    for (const held of [{ depthShort: [{ pool: WETH.name, depth: 0n, perWindow: 1n }] }, { pools: [POOLS[0]!, BTC, { ...WETH, liquidity: 1n, twapLiquidity: 1n }] }]) {
      const d = decide({ ...o, ...held } as Observation, ON)
      expect(d.proposal).toMatchObject({ kind: 'reduce', pool: BTC.name })
      expect(d.buckets).toContainEqual({ bucket: ON.buckets.find((b) => b.pools.includes(WETH.name as never))!.id, code: 'DECIDE_WAIT_DEPTH' })
      // cbBTC at its target: nothing else is taken out of the pool that waits, however far over it is.
      const alone = decide({ ...o, ...held, positions: [position(WETH, 1n, 300n * USDC)] } as Observation, ON)
      expect(alone.proposal?.kind === 'reduce' || alone.proposal?.kind === 'enter_swap').toBe(false)
    }
  })

  test('while it sells, what is not of its pools goes on: the USDC/USDT its owner asked to leave', () => {
    // Over the limit by too little to pay for its gas, on a pool that cannot sell, or with nothing in the way.
    const usdt = position(POOLS[0]!, 9n, 400n * USDC)
    const o = { ...account(300n, 0n, { positions: [usdt, position(WETH, 1n, 150n * USDC + 2_000n), position(BTC, 2n, 150n * USDC)], exitOptIn: true }), stop: { shareBps: 6000, selling: true as const } }
    expect(decide(o, ON).proposal).toMatchObject({ kind: 'reduce', tokenId: 9n })
    // The pools it cuts first, when there is something to sell.
    expect(decide({ ...o, positions: [usdt, position(WETH, 1n, 200n * USDC), position(BTC, 2n, 150n * USDC)] }, ON).proposal).toMatchObject({ kind: 'reduce', tokenId: 1n })
  })

  test('what is over by less than its gas is left; Stable is never sold; a token two pools share is sold once, where it can be', () => {
    const sale = (o: Observation, p: PolicyVersion = ON) => stopSaleOf(o, p, new Set(p.buckets.flatMap((b) => b.pools)), new Set(), (s) => s, () => true)
    const cut = { ...ON, buckets: weightTargets({ ...obs(), stop: { shareBps: 6000 } }, ON)! }
    const at = (weth: bigint) => account(700n, 0n, { positions: [position(WETH, 1n, weth), position(BTC, 2n, 150n * USDC)] })
    expect(sale(at(150n * USDC + 2_000n), cut)).toEqual({ proposal: null, waits: [] })
    expect(sale(at(160n * USDC), cut).proposal).toMatchObject({ kind: 'reduce', tokenId: 1n })
    // At the TWAP, as the account is read: the price of the block does not change how much.
    const near = (o: Observation): Observation => ({ ...o, pools: o.pools.map((p) => ({ ...p, tick: p.tick + 90, sqrtPriceX96: sqrtRatioAtTick(p.tick + 90) })) })
    expect(sale(near(at(200n * USDC)), cut)).toEqual(sale(at(200n * USDC), cut))
    // The USDC/USDT an account holds until it opts in to leave it.
    const usdt = position(POOLS[0]!, 9n, 400n * USDC)
    expect(sale(account(300n, 0n, { positions: [usdt] }), cut)).toEqual({ proposal: null, waits: [] })
    // One more pool of the same token that may only be left, as `one-auth-v4` lists it: last.
    const left = { ...WETH, name: 'pool:WETH/USDC/100' } as PoolObs
    const both = { ...cut, buckets: [...cut.buckets, { id: 'exit-only' as const, preference: 0, exitOnly: true as const, pools: [left.name as never] }] }
    const o = account(700n, 0n, { pools: [...POOLS, left], positions: [position(WETH, 1n, 150n * USDC), position(BTC, 2n, 150n * USDC)], balances: { USDC: 0n, USDT: 0n, cbBTC: 0n, WETH: 10n ** 16n } })
    expect(sale(o, both)).toMatchObject({ proposal: { kind: 'enter_swap', pool: WETH.name }, waits: [] })
    expect(stopValueOf(o, both)!.volatile).toBe(stopValueOf(o, cut)!.volatile)
    expect(stopValueOf(o, cut)!.volatile).toBeGreaterThan(330n * USDC)
    // And its own token, that no other pool sells, waits there.
    const only = { ...cut, buckets: [...cut.buckets.filter((b) => !b.pools.includes(WETH.name as never)), both.buckets.at(-1)!] }
    expect(() => sale(o, only)).not.toThrow()
    expect(sale(o, only)).toMatchObject({ proposal: null, waits: [left.name] })
  })

  test('the pool that is most over its target goes first, whatever their order', () => {
    const at = (weth: bigint, btc: bigint) => decide({ ...account(700n, 0n, { positions: [position(WETH, 1n, weth * USDC), position(BTC, 2n, btc * USDC)] }), stop: { shareBps: 6000, selling: true } }, ON).proposal
    expect(at(165n, 200n)).toMatchObject({ kind: 'reduce', tokenId: 2n })
    expect(at(200n, 165n)).toMatchObject({ kind: 'reduce', tokenId: 1n })
  })

  test('the largest position of a pool goes first: a dust one in front of it does not take the turn', () => {
    const o = { ...account(700n, 0n, { positions: [position(BTC, 2n, 2n * USDC), position(BTC, 3n, 200n * USDC), position(WETH, 1n, 150n * USDC)] }), stop: { shareBps: 6000, selling: true as const } }
    expect(decide(o, ON).proposal).toMatchObject({ kind: 'reduce', tokenId: 3n })
  })

  test('with the price moving at every review, one operation each, a step down is over in a few of them and not in a reduce for every move', () => {
    // Out of range below: a position there is all token, so a reduce alone leaves the account as exposed as before.
    let o = priced(account(700n, 0n, { positions: [position(WETH, 1n, 150n * USDC, 1_300), position(BTC, 2n, 150n * USDC, -1_300)] }), 0.9)
    let state: StopState = high(1_000n)
    const kinds: string[] = []
    for (let i = 0; i < 12; i++) {
      const r = review(o, state)
      state = r.state
      if (!state.selling) break
      const { proposal } = decide(r.o, ON)
      if (!proposal) break
      kinds.push(proposal.kind)
      // Up and down by 0.2 %: at each review the positions are worth a little more than their target again.
      o = priced(after(r.o, proposal), i % 2 ? 0.998 : 1.003)
    }
    expect(state.selling).toBeUndefined()
    expect(kinds.filter((k) => k === 'enter_swap').length).toBeGreaterThanOrEqual(2)
    expect(kinds.length).toBeLessThanOrEqual(8)
    expect(multiplier(o, high(1_000n).high)).toBeLessThanOrEqual(2.12)
  })

  test('the second pool is sold although the first is over its target by dust', () => {
    const o = { ...account(700n, 150n), positions: [position(WETH, 1n, 150n * USDC + 2_000n), position(BTC, 2n, 180n * USDC)], stop: { shareBps: 6000, selling: true as const } }
    expect(decide(o, ON).proposal).toMatchObject({ kind: 'reduce', pool: BTC.name, tokenId: 2n })
  })

  test('what it sells goes before a re-range and a harvest, which would only move it first', () => {
    const o = account(500n, 0n, { positions: [position(WETH, 1n, 250n * USDC, 1_300), { ...position(BTC, 2n, 250n * USDC), collectable0: 5n * USDC }] })
    expect(decide({ ...o, stop: { shareBps: 10_000 } }, ON).proposal).toMatchObject({ kind: 'rerange' })
    expect(decide(review(o, null).o, ON).proposal).toMatchObject({ kind: 'reduce', tokenId: 2n })
  })

  test('a sale that waits for its pool never lets the other one be bought meanwhile', () => {
    // WETH idle in a pool too thin to take it, cbBTC under its own part.
    const o = { ...account(700n, 0n, { balances: { USDC: 60n * USDC, USDT: 0n, cbBTC: 0n, WETH: 100n * 10n ** 15n } }), pools: [POOLS[0]!, BTC, { ...WETH, liquidity: 1n, twapLiquidity: 1n }] }
    expect(decide({ ...o, stop: { shareBps: 4000 } }, ON).proposal).toMatchObject({ kind: 'enter_swap', pool: BTC.name, tokenIn: 'USDC' })
    expect(decide({ ...o, stop: { shareBps: 4000, selling: true } }, ON).proposal).toBeNull()
    // New USDC still goes to Stable.
    const paid = { ...o, balances: { ...o.balances, USDC: 600n * USDC } }
    expect(decide({ ...paid, stop: { shareBps: 0, selling: true } }, ON).proposal).toMatchObject({ kind: 'vault_deposit', bucket: 'stables' })
  })

  test('what a re-range left idle goes back into its range while the stop sells: neither side waits for the other', () => {
    // cbBTC at its part, WETH in the middle of its re-range.
    const o = { ...account(700n, 0n, { balances: { USDC: 60n * USDC, USDT: 0n, cbBTC: 0n, WETH: 15n * 10n ** 15n } }), positions: [position(BTC, 2n, 91n * USDC)], stop: { shareBps: 4000, selling: true as const } }
    expect(decide(o, ON).proposal).toMatchObject({ kind: 'enter_mint', pool: WETH.name })
  })

  test('the freeze of a fast fall holds entries, never what the stop sells', () => {
    const guarded = engine(V8, settings(STOP, { guard: { ...DEFAULT_ENGINE_SETTINGS.guard, enabled: true } }))
    const crash = { twap24hAgoTick: WETH.twapTick! + 2_000, realizedVol24hBps: 30_000 }
    const o: Observation = { ...account(700n, 100n, { balances: { USDC: 0n, USDT: 0n, cbBTC: 0n, WETH: 50n * 10n ** 15n } }), guard: { pools: { [WETH.name]: crash } } as never }
    expect(decide({ ...o, stop: { shareBps: 6000 } }, guarded).guards).toEqual(expect.arrayContaining([expect.objectContaining({ bucket: 'risk', code: 'DECIDE_ENTRY_PAUSED_FALL' })]))
    expect(decide({ ...o, stop: { shareBps: 4000 } }, guarded).proposal?.kind).not.toBe('enter_swap')
    expect(decide({ ...o, stop: { shareBps: 4000, selling: true } }, guarded).proposal).toMatchObject({ kind: 'enter_swap', tokenIn: 'WETH', tokenOut: 'USDC' })
  })
})

describe('going to Stable', () => {
  test('at the floor every position is taken out whole, whatever its size, and all of it ends in the vault', () => {
    for (const each of [175n, 20n]) {
      const done = settle(account(850n - 2n * each, each), high(1_000n))
      expect(done.state.share).toBe(0)
      expect(done.o.positions).toEqual([])
      expect(done.o.balances).toMatchObject({ cbBTC: 0n, WETH: 0n })
      expect(Number(done.o.vaults![0]!.assets) / 1e6).toBeCloseTo(850, 0)
    }
  })

  test('at the floor an out-of-range position is closed, not re-ranged', () => {
    const o = account(350n, 0n, { positions: [position(WETH, 1n, 250n * USDC, 1_300), position(BTC, 2n, 250n * USDC)] })
    expect(decide(o, OFF).proposal).toMatchObject({ kind: 'rerange' })
    expect(decide(review(o, high(1_000n)).o, ON).proposal).toMatchObject({ kind: 'reduce', liquidity: o.positions[0]!.liquidity })
  })

  test('the token is sold in the slices its pool takes, never the whole of it into a thin pool', () => {
    const weth = 2_500_000_000_000_000_000n
    const thin = obs({ balances: { USDC: 0n, USDT: 0n, cbBTC: 0n, WETH: weth }, pools: [POOLS[0]!, BTC, { ...WETH, liquidity: 10n ** 17n, twapLiquidity: 10n ** 17n }], vaults: vaults(1_000n) })
    const p = decide(review(thin, high(100_000n)).o, ON).proposal as { kind: string; tokenIn: string; amountIn: bigint }
    expect(p).toMatchObject({ kind: 'enter_swap', tokenIn: 'WETH', tokenOut: 'USDC' })
    expect(p.amountIn > 0n && p.amountIn < weth).toBe(true)
  })

  test('a deposit into an account at its floor goes to Stable and waits there', () => {
    const o = account(850n, 0n, { balances: { USDC: 100n * USDC, USDT: 0n, cbBTC: 0n, WETH: 0n } })
    const r = review(o, high(1_000n, 0), ON, 100n * USDC)
    expect(r.state.share).toBe(0)
    expect(decide(r.o, ON).proposal).toMatchObject({ kind: 'vault_deposit', bucket: 'stables', assets: 100n * USDC })
  })

  test('turned off while in Stable it goes back to the pools by the ordinary steps', () => {
    const parked = account(850n, 0n)
    expect(decide(review(parked, high(1_000n, 0)).o, ON).proposal).toBeNull()
    expect(decide(parked, OFF).proposal).toMatchObject({ kind: 'vault_redeem', bucket: 'stables', assets: 425n * USDC })
    // And so it does when its high starts again: 60 % of the weight.
    expect(decide(review(parked, null).o, ON).proposal).toMatchObject({ kind: 'vault_redeem', bucket: 'stables', assets: 255n * USDC })
  })

  test('between two reviews in the same step the premise is the same: a price that moves a little asks for nothing new', () => {
    const at = (h: bigint) => decide(review(account(700n, 150n), { high: h, since: 0, seen: h, share: 6000 }).o, ON)
    expect(at(1_000n * USDC + 500_000n).premiseHash).toBe(at(1_000n * USDC + 4_900_000n).premiseHash)
  })
})

describe('where it stands is not known (SP-07): only the way out is proposed', () => {
  const weth = (n: bigint) => ({ USDC: 0n, USDT: 0n, cbBTC: 0n, WETH: n })
  const frozen = { guard: { pools: { [WETH.name]: { twap24hAgoTick: WETH.twapTick! + 2_000, realizedVol24hBps: 30_000 } } } as never }
  const guarded = engine(V8, settings(STOP, { guard: { ...DEFAULT_ENGINE_SETTINGS.guard, enabled: true } }))
  const lowered = engine(V8, settings(STOP, { exposure: { volatileBps: 2000 } }))
  // Each one with what the engine does for it when the stop is known, so none passes for having nothing to do.
  const cases: [name: string, o: Observation, p: PolicyVersion, without: object][] = [
    ['balanced, with new USDC to place', account(500n, 250n, { balances: { USDC: 300n * USDC, USDT: 0n, cbBTC: 0n, WETH: 0n } }), ON, { kind: 'enter_swap' }],
    ['the pools far over their weight', account(200n, 400n), ON, { kind: 'reduce', tokenId: 1n }],
    ['the token idle in the account', account(500n, 250n, { balances: weth(100n * 10n ** 15n) }), ON, { kind: 'enter_swap', tokenIn: 'WETH', tokenOut: 'USDC' }],
    ['fees to harvest', { ...account(500n, 250n), positions: [{ ...position(WETH, 1n, 250n * USDC), collectable1: 5n * USDC }, position(BTC, 2n, 250n * USDC)] }, ON, { kind: 'harvest' }],
    ['a position out of range', account(500n, 0n, { positions: [position(WETH, 1n, 250n * USDC, 1_300), position(BTC, 2n, 250n * USDC)] }), ON, { kind: 'rerange' }],
    ['parked in Stable', account(850n, 0n), ON, { kind: 'vault_redeem' }],
    ['an exposure setting that asks to sell', account(500n, 250n), lowered, { kind: 'reduce' }],
    ['a freeze already in force, and the token idle', { ...account(200n, 400n), ...frozen }, guarded, { kind: 'reduce' }],
  ]
  test.each(cases)('%s', (_name, o, p, without) => {
    expect(decide({ ...o, stop: { shareBps: 10_000 } }, p).proposal).toMatchObject(without)
    for (const unknown of [o, { ...o, stop: { shareBps: Number.NaN } }, { ...o, stop: { shareBps: -1 } }, { ...o, stop: { shareBps: 10_001 } }, { ...o, guard: { pools: {}, ...o.guard, peakValue: 2_000n * USDC } }]) {
      const d = decide(unknown as Observation, p)
      expect(d.proposal).toBeNull()
      expect(d.reason).toBe('RISK_STOP_UNREAD')
    }
  })

  test.each(cases)('with more than is known to be its own only the stop may sell: %s', (_name, o, p) => {
    const still = decide({ ...o, stop: { shareBps: 6000, only: true } }, p)
    expect([still.proposal, still.reason]).toEqual([null, 'RISK_STOP_UNREAD'])
    const d = decide({ ...o, stop: { shareBps: 1000, selling: true, only: true } }, p)
    const sale = decide({ ...o, stop: { shareBps: 1000, selling: true } }, p)
    if (p === ON) expect(d.proposal).toEqual(stopValueOf(o, p)!.volatile > 0n ? sale.proposal : null)
    if (d.proposal) expect(d.proposal.kind === 'reduce' || (d.proposal.kind === 'enter_swap' && d.proposal.tokenOut === 'USDC')).toBe(true)
    if (d.proposal) expect(d.reason).toBe(sale.reason)
  })

  test('the way out of a depeg goes first, whether the stop sells or not', () => {
    // The USDC/USDT pool as the one of Stable, as before v8.
    const buckets = ON.buckets.filter((b) => b.id !== 'stables-lp').map((b) => (b.id === 'stables' ? { ...b, pools: [POOLS[0]!.name as never] } : b))
    const p = { ...ON, buckets, depegGuard: { thresholdBps: 50, holdSeconds: 1, releaseBps: 20, releaseSeconds: 1, action: 'exit' as const, exitImpactBps: 50 } }
    const o = { ...account(300n, 300n), guard: { pools: {}, peg: { tripped: true, deviationBps: 90 } } }
    const held = { ...o, positions: [...o.positions, position(POOLS[0]!, 9n, 100n * USDC)] } as Observation
    for (const stop of [undefined, { shareBps: 1000, selling: true as const }, { shareBps: 1000, selling: true as const, only: true as const }]) expect(decide({ ...held, ...(stop ? { stop } : {}) }, p).proposal).toMatchObject({ kind: 'reduce', tokenId: 9n })
    expect(decide({ ...o, stop: { shareBps: 1000, selling: true } } as Observation, p).proposal).toMatchObject({ kind: 'reduce', tokenId: 1n })
  })

  test('an open release and a chain exit go on; a pause and a slot say so first', () => {
    const o = account(200n, 400n, { balances: { USDC: 50n * USDC, USDT: 0n, cbBTC: 0n, WETH: 0n } })
    for (const x of [o, { ...o, stop: { shareBps: 6000, only: true as const } }]) expect(decide(x, { ...ON, chainExit: true }).proposal).toMatchObject({ kind: 'reduce', tokenId: 1n, liquidity: o.positions[0]!.liquidity })
    expect(decide({ ...o, release: { amount: 1_000n * USDC, chainId: 8453 } }, ON).reason).not.toBe('RISK_STOP_UNREAD')
    expect(decide({ ...o, intents: { paused: true, exitRequested: false } }, ON).reason).toBe('DECIDE_PAUSED')
  })

  test('a vault or the TWAP of a pool with weight that was not read leaves no value; any other pool counts at its last TWAP, or not at all', () => {
    const o = account(500n, 250n)
    expect(stopValueOf({ ...o, vaults: o.vaults!.slice(1), vaultsUnread: ['vault:gtUSDCp'] }, ON)).toBeNull()
    expect(stopValueOf({ ...o, vaultsUnread: ['vault:gtUSDCp'] }, ON)).toBeNull()
    const noTwap = (x: Observation, name: string): Observation => ({ ...x, pools: x.pools.map((p) => (p.name === name ? { ...p, twapTick: null } : p)) })
    const name = POOLS[0]!.name
    for (const last of [undefined, stopPricesOf(o)]) expect(stopValueOf(noTwap(o, WETH.name), ON, last)).toBeNull()
    expect(stopValueOf(noTwap(o, name), ON)!.value).toBe(valueOf(o).value)
    // Anybody can send some of its token, or a position in it. Its spot price, which one block can move, is never asked.
    const moved = (x: Observation) => ({ ...x, pools: x.pools.map((p) => (p.name === name ? { ...p, tick: p.tick + 9_000, sqrtPriceX96: sqrtRatioAtTick(p.tick + 9_000) } : p)) })
    for (const sent of [{ ...o, balances: { ...o.balances, USDT: 500n * USDC } }, { ...o, positions: [...o.positions, position(POOLS[0]!, 9n, 100n * USDC)] }]) {
      expect(valueOf(sent).value).toBeGreaterThan(valueOf(o).value + 99n * USDC)
      for (const x of [noTwap(sent, name), moved(noTwap(sent, name))]) {
        const bare = stopValueOf(x, ON)!
        expect([bare.value, bare.volatile, bare.ups[name]]).toEqual([valueOf(o).value, valueOf(o).volatile, undefined])
        expect(stopValueOf(x, ON, stopPricesOf(o))).toEqual(valueOf(sent))
      }
    }
    // With nothing else in it the account is not empty: what it is worth is not known.
    const alone = (over: Partial<Observation>) => obs({ vaults: vaults(0n), ...over })
    const usdt = { balances: { USDC: 5n, USDT: 500n * USDC, cbBTC: 0n, WETH: 0n } }
    for (const over of [usdt, { positions: [position(POOLS[0]!, 9n, 100n * USDC)] }, { positions: [{ ...position(POOLS[0]!, 9n, 100n * USDC), liquidity: 0n, collectable0: 4n }] }, { positions: [{ ...position(POOLS[0]!, 9n, 100n * USDC), liquidity: 0n, collectable1: 4n }] }]) {
      expect(stopValueOf(noTwap(alone(over), name), ON)).toBeNull()
      expect(stopValueOf(alone(over), ON)).not.toBeNull()
    }
    expect(stopValueOf(noTwap(alone({}), name), ON)).toMatchObject({ value: 0n })
    expect(stopValueOf(noTwap(alone(usdt), name), ON, stopPricesOf(o))!.value).toBeGreaterThan(499n * USDC)
    // A TWAP that was read is the one that counts, whatever the last was.
    expect(stopPricesOf(o, { [name]: 700, 'pool:OTHER/USDC/500': 5 })).toEqual(stopPricesOf(o))
  })
})

describe('the high (SP-06)', () => {
  const at = (now: number, value: bigint, flow = 0n): StopRead => ({ now, value: value * USDC, volatile: 0n, ups: {}, flow: flow * USDC })
  const step = (s: StopState | null, r: StopRead) => stopStep(s, r, ON, STOP)

  test('starts at the value, follows it up, stays when it falls', () => {
    const a = step(null, at(10, 900n))
    expect(a).toEqual({ high: 900n * USDC, since: 10, seen: 900n * USDC, share: 6000 })
    // One read late: what two in a row agree on.
    const b = step(a, at(20, 1_000n))
    expect(b.high).toBe(900n * USDC)
    expect(step(b, at(30, 1_100n))).toMatchObject({ high: 1_000n * USDC, since: 30 })
    expect(step(high(1_000n), at(30, 900n))).toMatchObject({ high: 1_000n * USDC, since: 0 })
  })

  test('money in or out moves it in proportion: the share is the one before, also at the floor and after a loss of any size', () => {
    for (const before of [950n, 850n, 600n, 300n, 40n]) {
      const same = step(high(1_000n, 0), at(5, before)).share
      for (const flow of [500n, 10_000n, -before / 2n, -(before - 1n)]) {
        const s = step(high(1_000n, 0), at(5, before + flow, flow))
        expect(s.since).toBe(0)
        expect(s.share).toBe(same)
      }
    }
    expect(step(high(1_000n), at(5, 1_400n, 500n)).high).toBe(1_555_555_556n)
  })

  test('only an account that a read finds empty, or that was before what moved, is another one: what went out and came back between two reads is not', () => {
    expect(step(high(1_000n, 0), at(5, 850n))).toMatchObject({ high: 1_000n * USDC, since: 0, share: 0 })
    expect(step(high(1_000n, 0), at(5, 400n, 400n))).toMatchObject({ high: 400n * USDC, since: 5, share: 6000 })
    const emptied = step(high(1_000n, 0), at(5, 0n, -850n))
    // At the read that finds it so, with a remainder under 0.10 too, and out of `hand`.
    expect(step(out(1_000n), { ...at(5, 0n), value: 99_999n, flow: -999_900_001n })).toEqual({ high: 99_999n, since: 5, seen: 99_999n, share: 6000 })
    expect(step(emptied, at(6, 400n, 400n))).toMatchObject({ high: 400n * USDC, since: 6, share: 6000 })
    // Not one with little left.
    expect(step(high(1_000n, 0), at(5, 402n, 400n))).toMatchObject({ since: 0, share: 0 })
  })

  test('what goes up needs two reads in a row, and the lower one counts: a price read too high once and back does nothing', () => {
    for (const by of [1.02, 1.1, 1.5, 3]) {
      const o = account(700n, 150n)
      const a = review(o, null, ON, 0n, 10)
      const b = review(priced(o, by), a.state, ON, 0n, 20)
      const c = review(o, b.state, ON, 0n, 30)
      expect([b.state.share, c.state.share]).toEqual([6000, 6000])
      expect(b.state.high).toBe(a.state.high)
      expect([c.state.high, c.state.selling]).toEqual([a.state.high, undefined])
      expect(decide(c.o, ON).proposal).toBeNull()
      // Two reads of it are a price.
      const twice = review(priced(o, by), b.state, ON, 0n, 30)
      expect(twice.state.high).toBe(valueOf(priced(o, by)).value)
    }
    // The share too, with money that came in between: from 3000, 960 of 1,000 allow 4000.
    const low = { ...high(1_000n, 3000), seen: 930n * USDC }
    const up = step(low, at(5, 960n))
    expect(up.share).toBe(3000)
    expect(step(up, at(6, 1_100n)).share).toBe(4000)
    expect(step(low, at(5, 1_920n, 960n)).share).toBe(3000)
    // In proportion: what goes out with the read does not make the one before look smaller.
    expect(step({ ...high(1_000n, 3000), seen: 960n * USDC }, at(5, 480n, -480n)).share).toBe(4000)
    expect(step(high(1_000n), at(5, 1_600n, 500n))).toMatchObject({ high: (1_000n * USDC * 1_600n + 1_099n) / 1_100n, share: 6000 })
    // What goes down needs one.
    expect(step(high(1_000n), at(5, 900n)).share).toBe(2000)
  })

  test('dust left behind says nothing of the next deposit', () => {
    const dust = { ...at(5, 0n), value: 4_800n }
    const left = stopStep({ high: 6_000n, since: 0, seen: 6_000n, share: 6000 }, dust, ON, STOP)
    const next = stopStep(left, { ...at(6, 0n), value: 4_800n + 1_000n * USDC, flow: 1_000n * USDC }, ON, STOP)
    expect(next).toMatchObject({ high: 1_000n * USDC + 4_800n, since: 6, share: 6000 })
    // Nothing left, and nothing before a deposit, too.
    expect(step(high(1_000n), at(5, 0n, -900n))).toEqual({ high: 0n, since: 5, seen: 0n, share: 10_000 })
    expect(step({ high: 0n, since: 5, seen: 0n, share: 10_000 }, at(6, 300n, 300n))).toMatchObject({ high: 300n * USDC, since: 6 })
  })

  test('ten thousand small transfers do not move the share: each one rounds against the pools by a unit', () => {
    let s: StopState = high(1_000n, 1000)
    let value = 880n * USDC
    const before = stopLimitAt(value, s.high, V8, STOP)
    for (let i = 0; i < 10_000; i++) s = stopStep(s, { now: 1, value: (value += 10_000n), volatile: 0n, ups: {}, flow: 10_000n }, ON, STOP)
    expect(Math.abs(stopLimitAt(value, s.high, V8, STOP) - before)).toBeLessThanOrEqual(1)
  })
})

describe('the way back in (SP-08)', () => {
  const read = (day: number, value: bigint, ups: [number, number] = [0, 0]): StopRead => ({ now: day * DAY, value: value * USDC, volatile: 0n, flow: 0n, ups: { [WETH.name]: ups[0], [BTC.name]: ups[1] } })

  test('`hand`: never by itself; once for each time somebody asks', () => {
    const s = out(1_000n)
    expect(stopStep(s, read(400, 850n), ON, STOP)).toEqual({ ...s, seen: 850n * USDC })
    const armed: Stop = { ...STOP, rearmAt: 10 * DAY }
    expect(stopStep(s, read(9, 850n), ON, armed)).toEqual({ ...s, seen: 850n * USDC })
    const again = stopStep(s, read(10, 850n), ON, armed)
    expect(again).toEqual({ high: 850n * USDC, since: 10 * DAY, seen: 850n * USDC, share: 6000 })
    expect(stopStep(again, read(11, 700n), ON, armed)).toEqual({ ...again, seen: 700n * USDC, share: 0, zeros: 1 })
  })

  test('`hand`: what the vault earns does not let an account that went out whole back in; with the other rules it does', () => {
    expect(stopStep(out(1_000n), read(90, 880n), ON, STOP).share).toBe(0)
    expect(stopStep(high(1_000n, 0), read(0, 880n), ON, { ...STOP, reentry: { decayDays: 30 } }).share).toBe(1000)
    // One that did not go out whole follows its value.
    expect(stopStep(high(1_000n, 500), read(90, 900n), ON, STOP).share).toBe(2000)
  })

  test('`hand`: after two zeros no value lets it back in, only somebody or an account that was emptied; after one it does', () => {
    const at = (s: StopState, stop: Stop = STOP, flow = 0n) => [1, 2, 3].reduce((x, d) => stopStep(x, { ...read(d, 1_200n), flow: d === 1 ? flow : 0n }, ON, stop), s)
    expect(at(out(1_000n))).toEqual({ ...out(1_000n), seen: 1_200n * USDC })
    expect(at({ ...out(1_000n), zeros: 1 })).toMatchObject({ high: 1_200n * USDC, share: 6000 })
    expect(at(out(1_000n), { ...STOP, rearmAt: 2 * DAY })).toMatchObject({ high: 1_200n * USDC, share: 6000 })
    // The last read saw nothing in it. That all there is came in since says nothing: nobody saw it empty.
    expect(at({ ...out(1_000n), seen: 0n }, STOP, 1_200n * USDC)).toMatchObject({ high: 1_200n * USDC, share: 6000 })
    expect(at(out(1_000n), STOP, 1_200n * USDC)).toMatchObject({ share: 0, zeros: 2 })
    // Not `hand` any more: the rule there is now decides, from its first read.
    expect(at(out(1_000n), { ...STOP, reentry: { decayDays: 90 } })).toMatchObject({ high: 1_200n * USDC, share: 6000 })
    expect(stopStep({ ...out(1_000n), seen: 960n * USDC }, read(1, 960n), ON, { ...STOP, reentry: 'ema' })).toMatchObject({ high: 1_000n * USDC, share: 4000 })
  })

  test('money that moves beside an account at its high does not cost it the new date of that high', () => {
    // 0.034783 came in: the high and what both reads agree on do not divide by it, and round the same way.
    const s = stopStep({ ...high(961n), high: 960_999_999n, seen: 960_999_999n }, { ...read(9, 0n), value: 963_897_317n, flow: 34_852n }, ON, { ...STOP, reentry: { decayDays: 30 } })
    expect(s).toMatchObject({ high: 961_034_748n, since: 9 * DAY })
  })

  test('an account that was emptied starts from what there is, whatever its dust did', () => {
    // 0.0276 of dust, 80 % up, beside 10 that came in.
    const s = stopStep({ ...high(1_000n), high: 27_595n, seen: 27_595n }, { ...read(1, 0n), value: 10_050_281n, flow: 10_000_610n }, ON, STOP)
    expect(s).toMatchObject({ high: 10_050_281n, share: 6000 })
  })

  test('`hand`: a read that leaves the share where it is, over 0, is no zero, however little its limit is', () => {
    // 860.6 of 1,000 allow 488: under the first step, and not a twentieth under the 500 in force.
    const at = { ...read(1, 0n), value: 860_600_000n }
    expect(stopLimitAt(at.value, 1_000n * USDC, ON, STOP)).toBe(492)
    let s: StopState = high(1_000n, 500)
    for (let i = 0; i < 4; i++) expect(s = stopStep(s, at, ON, STOP)).toMatchObject({ share: 500 })
    expect(s.zeros).toBeUndefined()
    // It follows its value up again.
    expect([1, 2].reduce((x) => stopStep(x, read(2, 960n), ON, STOP), s)).toMatchObject({ share: 4000 })
    // At 0 the same limit is one, and the second closes it.
    const zero = stopStep(high(1_000n, 0), at, ON, STOP)
    expect([zero.zeros, stopStep(zero, at, ON, STOP).zeros]).toEqual([1, 2])
  })

  test('`hand`: one read too low sells nothing at the next good one and takes nothing for good; two in a row do', () => {
    const o = account(700n, 150n)
    const start = settle(o, null)
    // A little under its high, which would start it again by itself.
    const good = settle(priced(start.o, 0.99), start.state)
    const low = review(priced(good.o, 0.4), good.state)
    expect(low.state).toMatchObject({ share: 0, selling: true, zeros: 1 })
    // The next one is right: it neither goes on selling nor buys, and the one after is where it was.
    const next = review(good.o, low.state)
    expect([next.state.share, next.state.zeros, next.o.stop]).toEqual([0, undefined, { shareBps: 0, only: true }])
    expect(decide(next.o, ON)).toMatchObject({ proposal: null, reason: 'RISK_STOP_UNREAD' })
    const back = review(good.o, next.state)
    expect(back.state.share).toBeGreaterThanOrEqual(5500)
    expect(decide(back.o, ON).proposal).toBeNull()
    // Every way back in, not only this one.
    for (const reentry of ['ema', { decayDays: 90 }] as const) {
      const p = engine(V8, settings({ ...STOP, reentry }))
      const a = review(priced(good.o, 0.4), good.state, p)
      expect(a.state).toMatchObject({ share: 0, selling: true })
      expect(a.state.zeros).toBeUndefined()
      expect(decide(review(good.o, a.state, p).o, p).proposal).toBeNull()
    }
    // Two in a row are a fall: it goes out, and no price brings it back.
    const twice = review(priced(good.o, 0.4), low.state)
    expect(twice.state).toMatchObject({ share: 0, selling: true, zeros: 2 })
    const after = review(good.o, twice.state)
    expect([after.state.zeros, after.o.stop]).toEqual([2, { shareBps: 0, selling: true }])
    expect(review(good.o, after.state).state.share).toBe(0)
    // Two that are not in a row are not.
    expect(review(priced(good.o, 0.4), next.state).state.zeros).toBe(1)
  })

  test('a sale in hand goes on through a small bounce, and through one that leaves the pools over the limit', () => {
    const start = settle(account(500n, 250n, {}, 12_000), null)
    const fell = review(priced(start.o, 0.8), start.state)
    expect(fell.o.stop).toEqual({ shareBps: fell.state.share, selling: true })
    for (const by of [0.805, 0.83]) expect(review(priced(start.o, by), fell.state).o.stop?.selling).toBe(true)
  })

  test('a sale in hand goes on when this read has room for more and the pools are over that too', () => {
    // 60 % of the weight sold down to 20 %, and the limit is 40 % now: 5000 of 10000 held are over it, 3500 are not.
    const selling: StopState = { ...high(1_000n, 2000), seen: 900n * USDC, selling: true }
    const at = (held: bigint) => stopStep(selling, { ...read(1, 944n), volatile: (944n * USDC * held) / 20_000n }, ON, STOP)
    expect([at(5000n).share, at(5000n).selling, at(5000n).waits]).toEqual([2000, true, undefined])
    expect([at(3500n).share, at(3500n).selling, at(3500n).waits]).toEqual([2000, true, true])
  })

  test('`decayDays`: the older the high, the less of a fall it sees', () => {
    // The case of the review of #666: 90 days, a high of 1,000, 950 from there to day 80, and 840 at day 85.
    const rule: Stop = { ...STOP, reentry: { decayDays: 90 } }
    const flat = Array.from({ length: 80 }, (_, i) => i + 1).reduce((s, d) => stopStep(s, read(d, 950n), ON, rule), high(1_000n))
    const late = stopStep(flat, read(85, 840n), ON, rule)
    expect([late.since, late.share]).toEqual([0, 5500])
    expect(stopStep(high(1_000n), read(85, 840n), ON, STOP).share).toBe(0)
    // The same fall from a high of today.
    expect(stopStep(high(1_000n), read(1, 840n), ON, rule).share).toBe(0)
  })

  test('`decayDays`: down in a straight line to the value, the same whenever it is read, and made again at the end', () => {
    const rule: Stop = { ...STOP, reentry: { decayDays: 30 } }
    const s = high(1_000n, 0)
    expect([0, 10, 15, 30].map((d) => stopHighAt(s, d * DAY, 700n * USDC, rule) / USDC)).toEqual([1_000n, 900n, 850n, 700n])
    let x = s
    for (let d = 1; d < 30; d++) x = stopStep(x, read(d, 700n), ON, rule)
    expect(x).toMatchObject({ high: 1_000n * USDC, since: 0 })
    expect(x.share).toBeGreaterThan(4000)
    expect(stopStep(x, read(30, 700n), ON, rule)).toEqual({ high: 700n * USDC, since: 30 * DAY, seen: 700n * USDC, share: 6000 })
    expect(stopHighAt(s, -5, 700n * USDC, rule)).toBe(s.high)
    // Any other rule reads the high as it is.
    expect(stopHighAt(s, 400 * DAY, 700n * USDC, STOP)).toBe(s.high)
  })

  test('`ema`: only after a pool was under its average, and only once every pool is back over it', () => {
    const rule: Stop = { ...STOP, reentry: 'ema' }
    const run = (path: [value: bigint, a: number, b: number][]) => path.reduce<StopState | null>((s, [v, a, b], i) => stopStep(s, read(i, v, [a, b]), ON, rule), null)!
    const fall: [bigint, number, number][] = [[1_000n, 0, 0], [1_000n, 0, 0], [900n, -1_000, -1_000], [850n, -2_000, -2_000]]
    expect(run(fall)).toMatchObject({ high: 1_000n * USDC, under: true })
    // One pool back over its average is not enough.
    expect(run([...fall, [860n, 500, -2_500]])).toMatchObject({ high: 1_000n * USDC, under: true })
    // Nor is one read of it, by both.
    expect(run([...fall, [860n, 500, 500]])).toMatchObject({ high: 1_000n * USDC, under: true })
    expect(run([...fall, [860n, 500, 500], [850n, -2_000, -2_000], [860n, 500, 500]])).toMatchObject({ high: 1_000n * USDC, under: true })
    const back = run([...fall, [855n, 500, 500], [860n, 500, 500]])
    expect(back).toMatchObject({ high: 855n * USDC, since: 5 * DAY })
    expect(back.under).toBeUndefined()
    // A small dip that never took a pool under its average re-arms nothing.
    expect(run([[1_000n, 0, 0], [990n, 0, 0], [980n, 10, 10], [970n, 20, 20]])).toMatchObject({ high: 1_000n * USDC })
    // Less than a day of prices is no average.
    const young = [0, 1, 2].reduce<StopState | null>((s, h) => stopStep(s, { ...read(0, 1_000n - BigInt(h) * 50n, h === 1 ? [-500, -500] : [500, 500]), now: h * 3600 }, ON, rule), null)!
    expect(young).toMatchObject({ high: 1_000n * USDC })
  })

  test('each pool is read as the price of its volatile token, whichever side it is on', () => {
    const { ups } = stopValueOf(account(500n, 250n), V8)!
    expect([ups[WETH.name], ups[BTC.name]]).toEqual([WETH.twapTick!, -BTC.twapTick!])
    expect(stopHeldAt(valueOf(account(500n, 250n)), V8)).toBe(10_000)
  })
})
