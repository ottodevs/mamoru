import { describe, expect, test } from 'bun:test'
import { conservadorLiveV2, conservadorLiveV5, conservadorLiveV6, conservadorLiveV7, conservadorLiveV8, conservadorLiveV9, DEFAULT_ENGINE_SETTINGS, grantKey, hasIncrease, v7EnginePolicy, withEngineSettings, withStrategy, type PolicyVersion } from '@mamoru/policy'
import { address, baseRegistry, entry } from '@mamoru/registry'
import { sqrtRatioAtTick } from '@mamoru/uniswap-v3/quote'
import { holdSeen, outsideHold } from './hold/index.ts'
import { bucketValues, decide, positionValue, type Observation, type PoolObs, type PositionObs, type VaultObs } from './index.ts'
import { weightedPolicy } from './rebalance/weights.ts'
import { inSavings } from './value.ts'

// otto/mamoru#626: with a harvest nobody could read (Observation.harvestUnread) nothing is placed, and less risk still goes.
const at = (p: PolicyVersion, bps?: number) => withEngineSettings(v7EnginePolicy(p), { ...DEFAULT_ENGINE_SETTINGS, ...(bps === undefined ? {} : { exposure: { volatileBps: bps } }) })
const V8 = at(conservadorLiveV8)
const V9 = at(conservadorLiveV9)
const VAULT = withStrategy(V8, { strategy: 'vault', policyId: null })
const USDC = 1_000_000n
const HOUR = 3_600
const big = (_k: string, v: unknown) => (typeof v === 'bigint' ? `${v}` : v)

function pool(name: string, tick: number): PoolObs {
  const e = entry(name, baseRegistry)
  return {
    name, address: e.address, token0: e.token0!, token1: e.token1!, fee: e.fee!, tickSpacing: e.tickSpacing!,
    sqrtPriceX96: sqrtRatioAtTick(tick), tick, liquidity: 10n ** 22n, twapTick: tick, twapLiquidity: 10n ** 22n,
    identity: { factoryPool: e.address, token0: address(e.token0!, baseRegistry), token1: address(e.token1!, baseRegistry), fee: e.fee!, tickSpacing: e.tickSpacing! },
  }
}
const WETH = pool('pool:WETH/USDC/3000', -193_380)
const BTC = pool('pool:USDC/cbBTC/500', -69_080)
const worth = (token: string, p: PoolObs, usdc: bigint) => (usdc * USDC * 10n ** 12n) / inSavings(p, token, 10n ** 12n, 'USDC')
const [weth, btc] = [(usdc: bigint) => worth('WETH', WETH, usdc), (usdc: bigint) => worth('cbBTC', BTC, usdc)]
const vaults = (usdc: bigint) => [['vault:gtUSDCp', usdc * USDC], ['vault:waBasUSDC', 0n]].map(([name, assets]) => ({ name, shares: (assets as bigint) * 10n ** 12n, assets, maxWithdraw: assets, maxDeposit: 10n ** 30n, maxRedeem: (assets as bigint) * 10n ** 12n }) as VaultObs)
/** A position in `p` worth `value` USDC; `shift` moves its range (1,300 puts the price outside), `x` its fees. */
function position(p: PoolObs, tokenId: bigint, value: bigint, shift = 0, x: Partial<PositionObs> = {}): PositionObs {
  const probe: PositionObs = { tokenId, pool: p.name, tickLower: p.tick - 600 + shift, tickUpper: p.tick + 600 + shift, liquidity: 10n ** 15n, collectable0: 0n, collectable1: 0n, principalOwed0: 0n, principalOwed1: 0n, managed: true }
  return { ...probe, liquidity: (probe.liquidity * value * USDC) / positionValue(probe, p, 'USDC'), ...x }
}
const bal = (usdc: bigint, WETH_ = 0n, cbBTC = 0n) => ({ USDC: usdc * USDC, USDT: 0n, cbBTC, WETH: WETH_ })
/** 1,000 USDC under v8: 500 in the vault and 250 in each pool, unless `over` says otherwise. */
function obs(over: Partial<Observation> = {}): Observation {
  return {
    chainId: 8453,
    block: { number: 100n, hash: `0x${'11'.repeat(32)}`, timestamp: 100_000n },
    safeBlock: { number: 98n, hash: `0x${'22'.repeat(32)}` },
    account: { address: '0x00000000000000000000000000000000000000aa', deployed: true, nonceKey: 0n, nonce: 0n },
    sessions: V9.session.grants.concat(V8.session.grants).map((g, i) => ({ grant: grantKey(g), permissionId: `0x${(i + 1).toString(16).padStart(2, '0').repeat(32)}` as const, validUntil: 1_000_000, active: true })),
    native: 10n ** 17n,
    balances: bal(0n),
    positions: [position(WETH, 1n, 250n), position(BTC, 2n, 250n)],
    pools: [pool('pool:USDC/USDT/100', 1), BTC, WETH],
    vaults: vaults(500n),
    ethPrice: { pool: WETH.name, sqrtPriceX96: WETH.sqrtPriceX96, token0: 'WETH' },
    gas: { maxFeePerGas: 2_000_000n, opGasUnits: 5_100_000n },
    deposits: [],
    intents: { paused: false, exitRequested: false },
    slot: null,
    ...over,
  }
}
const hold = (due: bigint) => ({ hold: { left: { window: 9_000n * USDC, total: 45_000n * USDC }, due: due * USDC, reserve: true } })
const harvested = (WETH_: bigint) => ({ harvested: { WETH: { amount: WETH_, since: 100_000 - 200 * HOUR } } })
const unread = { harvestUnread: true as const }
/** Neither the harvests nor the savings are known. */
const noBooks = { ...unread, savingsUnknown: true as const }

describe('less risk never waits for a receipt', () => {
  const same = (o: Observation, p: PolicyVersion, tokenIn: string) => {
    const d = decide({ ...o, ...unread }, p)
    expect(d.proposal).toMatchObject({ kind: 'enter_swap', tokenIn, tokenOut: 'USDC' })
    expect(d.proposal).toEqual(decide(o, p).proposal)
  }
  test('a lower exposure: the token over the cut weight of its bucket', () => {
    same(obs({ balances: bal(0n, weth(100n)), positions: [position(WETH, 1n, 150n), position(BTC, 2n, 150n)], vaults: vaults(600n) }), at(conservadorLiveV8, 6_000), 'WETH')
    same(obs({ balances: bal(0n, 0n, btc(100n)), positions: [position(WETH, 1n, 150n), position(BTC, 2n, 150n)], vaults: vaults(600n) }), at(conservadorLiveV8, 6_000), 'cbBTC')
  })
  test('a lower exposure, where the allocation sells what is over it: with its position, and with none left', () => {
    const cut = at(conservadorLiveV8, 6_000)
    const over = [
      obs({ balances: bal(0n, weth(300n)), positions: [position(WETH, 1n, 150n), position(BTC, 2n, 150n)] }),
      obs({ balances: bal(0n, weth(300n)), positions: [] }),
    ]
    for (const o of over) {
      same(o, cut, 'WETH')
      // Part of it: the rest is what its cut weight still holds.
      expect((decide({ ...o, ...unread }, cut).proposal as { amountIn: bigint }).amountIn).toBeLessThan(weth(300n))
    }
    // It is the allocation's own step that goes, as it is: in a thin pool too, where a sale of the exposure goes in slices.
    const thin = { ...WETH, liquidity: 10n ** 13n, twapLiquidity: 10n ** 13n }
    same({ ...over[0]!, pools: [pool('pool:USDC/USDT/100', 1), BTC, thin] }, cut, 'WETH')
    // The same sale of a bucket at its own weight waits, and so does the entry the rest is for.
    expect(decide(over[0]!, V8).proposal).toMatchObject({ kind: 'enter_swap', tokenIn: 'WETH' })
    expect(decide({ ...over[0]!, ...unread }, V8).proposal).toBeNull()
    const rest = obs({ balances: bal(75n, weth(75n)), positions: [position(BTC, 2n, 150n)], vaults: vaults(700n) })
    expect(decide(rest, cut).proposal).toMatchObject({ kind: 'enter_mint', pool: WETH.name })
    expect(decide({ ...rest, ...unread }, cut)).toMatchObject({ proposal: null, reason: 'DECIDE_WAIT_HARVEST_READ' })
    // Buying for a bucket is an entry, cut or not.
    const buy = { ...rest, balances: bal(150n) }
    expect(decide(buy, cut).proposal).toMatchObject({ kind: 'enter_swap', tokenIn: 'USDC', pool: WETH.name })
    expect(decide({ ...buy, ...unread }, cut).proposal).toBeNull()
  })
  test('an exposure of nothing, and the `vault` strategy: both tokens', () => {
    for (const p of [at(conservadorLiveV8, 0), VAULT]) {
      same(obs({ balances: bal(0n, weth(100n)), positions: [], vaults: vaults(900n) }), p, 'WETH')
      same(obs({ balances: bal(0n, 0n, btc(100n)), positions: [], vaults: vaults(900n) }), p, 'cbBTC')
    }
  })
  test('a pool that cannot take its part now is stepped over, as before', () => {
    const thin = (p: PoolObs) => ({ ...p, liquidity: 10n ** 3n, twapLiquidity: 10n ** 3n })
    const both = (pools: PoolObs[], x: Partial<Observation> = {}) => obs({ balances: bal(0n, weth(100n), btc(100n)), positions: [], vaults: vaults(800n), pools: [pool('pool:USDC/USDT/100', 1), ...pools], ...x })
    // The second one has a bucket that is not cut with a pool of its own: v5's Stable, with nothing on the volatile side.
    const v5 = withEngineSettings(conservadorLiveV5, { ...DEFAULT_ENGINE_SETTINGS, exposure: { volatileBps: 0 } })
    const sessions = conservadorLiveV5.session.grants.map((g, i) => ({ grant: grantKey(g), permissionId: `0x${(i + 1).toString(16).padStart(2, '0').repeat(32)}` as const, validUntil: 1_000_000, active: true }))
    for (const [o, p, sold, waits] of [[both([BTC, thin(WETH)]), VAULT, 'cbBTC', 'risk'], [both([thin(BTC), WETH], { sessions }), v5, 'WETH', 'btc-usdc']] as const) {
      same(o, p, sold)
      expect(decide({ ...o, ...unread }, p).buckets).toEqual(decide(o, p).buckets)
      expect(decide(o, p).buckets).toContainEqual({ bucket: waits, code: 'DECIDE_WAIT_DEPTH' })
    }
  })
  test('the pools emptied for a `70 / 30`: the token it does not hold', () => {
    same(obs({ balances: bal(100n, weth(100n), btc(100n)), positions: [], vaults: vaults(700n), ...hold(0n) }), V9, 'WETH')
  })
  test('a bucket the signed policy leaves', () => {
    const left = { ...V8, buckets: V8.buckets.map((b) => (b.id === 'risk' ? { ...b, preference: 0 } : b.id === 'stables' ? { ...b, preference: 7_500 } : b)) }
    same(obs({ balances: bal(0n, weth(100n)), positions: [position(BTC, 2n, 250n)], vaults: vaults(650n) }), left, 'WETH')
  })
  test('the idle sale of a bucket at its own weight waits, in the same review where another one is cut', () => {
    const o = obs({ balances: bal(0n, weth(100n), btc(100n)) })
    expect(decide(o, V8).proposal).toMatchObject({ kind: 'enter_swap', tokenOut: 'USDC' })
    expect(decide({ ...o, ...unread }, V8).proposal).toBeNull()
    for (const [id, tokenIn, kept] of [['risk', 'WETH', 1], ['btc-usdc', 'cbBTC', 0]] as const) {
      const one = { ...V8, buckets: V8.buckets.map((b) => (b.id === id ? { ...b, preference: 0 } : b)) }
      expect(decide({ ...o, positions: [o.positions[kept]!], ...unread }, one).proposal).toMatchObject({ kind: 'enter_swap', tokenIn })
    }
  })
  test('what it leaves in USDC stays on the Safe until the harvest is read', () => {
    const o = obs({ balances: bal(200n), positions: [], vaults: vaults(800n) })
    expect(decide(o, VAULT).proposal).toMatchObject({ kind: 'vault_deposit' })
    expect(decide({ ...o, ...unread }, VAULT)).toMatchObject({ proposal: null, reason: 'DECIDE_WAIT_HARVEST_READ' })
  })
})

describe('a cut bucket with less in its position than its cut weight, and more of its token than that takes', () => {
  // 665 at 30 % of a quarter is 50, about half of it in WETH: some 25 of the 40 go into the position, and nothing takes the rest.
  const cut = at(conservadorLiveV8, 3_000)
  const o = obs({ balances: bal(75n, weth(40n)), positions: [position(BTC, 2n, 50n)], vaults: vaults(500n) })
  const more = obs({ balances: bal(200n, weth(300n)), positions: [position(WETH, 1n, 50n), position(BTC, 2n, 150n)], vaults: vaults(300n) })
  const sold = (x: Observation, p: PolicyVersion) => {
    const d = decide({ ...x, ...unread }, p)
    expect(d.proposal).toMatchObject({ kind: 'enter_swap', pool: WETH.name, tokenIn: 'WETH', tokenOut: 'USDC' })
    return Number(inSavings(WETH, 'WETH', (d.proposal as { amountIn: bigint }).amountIn, 'USDC')) / Number(USDC)
  }
  test('the allocation mints first; with a harvest unread, what that mint would leave is sold now', () => {
    expect(decide(o, cut).proposal).toMatchObject({ kind: 'enter_mint', pool: WETH.name })
    expect(Math.abs(sold(o, cut) - 15)).toBeLessThan(1)
    // Never for less than its gas is worth.
    expect(decide({ ...o, gas: { maxFeePerGas: 2_000_000_000n, opGasUnits: 5_100_000n }, ...unread }, cut).proposal).toBeNull()
    // What is left is what its weight takes: nothing more is sold, and nothing is placed.
    expect(decide({ ...o, balances: bal(90n, weth(25n)), ...unread }, cut)).toMatchObject({ proposal: null, reason: 'DECIDE_WAIT_HARVEST_READ' })
  })
  test('the same where it is the deposit of another bucket that goes first', () => {
    // 1,000 at 60 % of a quarter is 150: 100 short, about half of it in WETH.
    expect(decide(more, at(conservadorLiveV8, 6_000)).proposal).toMatchObject({ kind: 'vault_deposit' })
    expect(Math.abs(sold(more, at(conservadorLiveV8, 6_000)) - 250)).toBeLessThan(2)
  })
  test('a bucket at its own weight keeps it; a pool that takes no slice of it now says so', () => {
    expect(decide({ ...more, ...unread }, V8).proposal).toBeNull()
    const d = decide({ ...o, pools: [pool('pool:USDC/USDT/100', 1), BTC, { ...WETH, liquidity: 10n ** 3n, twapLiquidity: 10n ** 3n }], ...unread }, cut)
    expect(d.proposal).toBeNull()
    expect(d.buckets).toContainEqual({ bucket: 'risk', code: 'DECIDE_WAIT_DEPTH' })
  })
  test('a pool the idle sale has stepped over says so once', () => {
    const pools = [pool('pool:USDC/USDT/100', 1), BTC, { ...WETH, liquidity: 10n ** 3n, twapLiquidity: 10n ** 3n }]
    const full = { ...o, balances: bal(0n, weth(40n)), pools, positions: [position(WETH, 1n, 50n), ...o.positions] }
    expect(decide({ ...full, pools: o.pools }, cut).proposal).toMatchObject({ kind: 'enter_swap', tokenIn: 'WETH' })
    const d = decide({ ...full, ...unread }, cut)
    expect(d.proposal).toBeNull()
    expect(d.buckets.filter((b) => b.bucket === 'risk' && b.code === 'DECIDE_WAIT_DEPTH').length).toBe(1)
  })
  test('a bucket paused by a fall keeps its token, as it does with every harvest read', () => {
    const guarded: PolicyVersion = { ...cut, guards: { byBucket: { risk: { fallFreeze: { fallBps: 700, volBps: 8_000 } } } } }
    const fell = (ticks: number) => ({ guard: { pools: { [WETH.name]: { twap24hAgoTick: WETH.tick + ticks, realizedVol24hBps: 9_000 } } } })
    expect(Math.abs(sold({ ...o, ...fell(0) }, guarded) - 15)).toBeLessThan(1)
    expect(decide({ ...o, ...fell(1_000), ...unread }, guarded).proposal).toBeNull()
  })
})

test('a cut bucket keeps of its idle token what the gap to its cut weight takes, by the share its range holds of it, and sells the rest', () => {
  const sessions = [conservadorLiveV2, conservadorLiveV5, conservadorLiveV6, conservadorLiveV7, conservadorLiveV8, conservadorLiveV9].flatMap((p) => p.session.grants).map((g, i) => ({ grant: grantKey(g), permissionId: `0x${(i + 1).toString(16).padStart(2, '0').repeat(32)}` as const, validUntil: 1_000_000, active: true }))
  const settings = (bps: number) => ({ ...DEFAULT_ENGINE_SETTINGS, exposure: { volatileBps: bps } })
  const policies = [
    ...[conservadorLiveV2, conservadorLiveV5, conservadorLiveV6].map((p) => withEngineSettings(p, settings(3_000))),
    at(conservadorLiveV7, 6_000), ...[0, 3_000, 6_000, 9_000].map((bps) => at(conservadorLiveV8, bps)), VAULT, V9,
  ]
  // The last ones take the entry themselves, and their ranges hold more of one side than of the other.
  const admitted = { admitted: true }
  const places = [[], [position(WETH, 1n, 50n)], [position(BTC, 2n, 50n)], [position(WETH, 1n, 100n), position(BTC, 2n, 200n)], [position(WETH, 1n, 50n, 400, admitted), position(BTC, 2n, 50n, 400, admitted)], [position(WETH, 1n, 50n, -400, admitted), position(BTC, 2n, 50n, -400, admitted)]]
  /** The volatile share of a range, from the price and its two ends alone: L is the same on both sides. */
  const shareOf = (p: PoolObs, r: { tickLower: number; tickUpper: number }) => {
    const [low, now, high] = [r.tickLower, p.tick, r.tickUpper].map((t) => 1.0001 ** (t / 2)) as [number, number, number]
    const [side0, side1] = [now - (now * now) / high, now - low]
    return (p === WETH ? side0 : side1) / (side0 + side1)
  }
  /** What the entry goes to: the position that takes it, else a new range of the policy's width around the price. */
  const rangeOf = (p: PoolObs, policy: PolicyVersion, positions: PositionObs[]) => {
    const takes = hasIncrease(policy, p.name) ? positions.find((x) => x.pool === p.name && x.admitted) : undefined
    const [s, width] = [p.tickSpacing, policy.range.widthTicksByPool?.[p.name] ?? policy.range.widthTicks]
    const [base, half] = [Math.floor(p.tick / s) * s, Math.floor(width / 2 / s) * s]
    return takes ?? { tickLower: base - half, tickUpper: base + half + s }
  }
  const dollars = (x: bigint) => Number(x) / Number(USDC)
  const n = { cases: 0, held: 0, sold: 0, redeemed: 0, reduced: 0, all: 0, lopsided: 0 }
  for (const p of policies) for (const usdc of [0n, 75n, 400n]) for (const w of [0n, 40n, 300n]) for (const b of [0n, 40n, 300n]) for (const positions of places) for (const v of [0n, 500n]) {
    const o = obs({ sessions, balances: bal(usdc, weth(w), btc(b)), positions, vaults: vaults(v), ...(p === V9 ? hold(0n) : {}) })
    const [read, known, d] = [{}, unread, noBooks].map((x) => decide({ ...o, ...x }, p).proposal)
    // What is over the weight of a vault is redeemed as ever while the savings are known; nothing else asks for them.
    if (known?.kind === 'vault_redeem') n.redeemed++
    expect(known).toEqual(known?.kind === 'vault_redeem' ? read : d)
    const seen = outsideHold(holdSeen(o, p), p)
    const policy = weightedPolicy(seen, p) ?? p
    const cut = policy.buckets.filter((x) => x.preference === 0 || x.preference < p.buckets.find((y) => y.id === x.id)!.preference).map((x) => x.id as string)
    const values = bucketValues(seen, policy, new Set(policy.buckets.flatMap((x) => x.pools)))
    const idle = values.buckets
      .flatMap((x) => (!cut.includes(x.bucket) || (x.pool !== WETH.name && x.pool !== BTC.name) ? [] : [{ ...x, token: x.pool === WETH.name ? 'WETH' as const : 'cbBTC' as const, at: x.pool === WETH.name ? WETH : BTC }]))
      .map((x) => {
        const [has, gap, share] = [dollars(inSavings(x.at, x.token, seen.balances[x.token] ?? 0n, 'USDC')), Math.max(0, dollars(x.target) - dollars(x.value)), shareOf(x.at, rangeOf(x.at, policy, positions))]
        // An entry takes the gap, or as much of it as there is with the USDC to pair it.
        return { ...x, has, gap, share, over: has - Math.min(gap, has + dollars(seen.balances.USDC!)) * share }
      })
    const what = (x: (typeof idle)[number]) => [p.policyId, usdc, w, b, places.indexOf(positions), v, x.bucket, x.has, x.gap, x.share]
    n.cases++
    // One USDC is far under the smallest sale worth its gas, and over what the rounding of a share can be.
    if (!d) for (const x of idle) expect([...what(x), x.over > 1]).toEqual([...what(x), false])
    if (!d && read) n.held++
    if (JSON.stringify(read, big) === JSON.stringify(d, big) || !d) continue
    if (d.kind === 'reduce') {
      // The redeem of the vault waits, and what else is over its weight goes down now.
      const over = values.buckets.find((x) => x.pool === d.pool)!
      expect([read?.kind, over.value * 100n > over.target * 100n + 5n * values.total]).toEqual(['vault_redeem', true])
      n.reduced++
      continue
    }
    n.sold++
    expect(d).toMatchObject({ kind: 'enter_swap', tokenOut: 'USDC' })
    const of = idle.find((x) => x.pool === d.pool)!
    const sale = dollars(inSavings(of.at, of.token, (d as { amountIn: bigint }).amountIn, 'USDC'))
    // All of it only where the bucket is within the usual 5 points of its cut weight without it.
    const all = sale > of.has - 1e-6 && of.gap <= 0.05 * dollars(values.total)
    expect([...what(of), sale, of.over, all || Math.abs(sale - of.over) < 1]).toEqual([...what(of), sale, of.over, true])
    if (all) n.all++
    else if (Math.abs(of.share - 0.5) > 0.2) n.lopsided++
  }
  for (const k of ['held', 'sold', 'redeemed', 'lopsided'] as const) expect(n[k]).toBeGreaterThan(100)
  for (const k of ['all', 'reduced'] as const) expect(n[k]).toBeGreaterThan(5)
}, 60_000)

describe('what still goes takes nothing of what the Safe has loose', () => {
  test('a re-range takes its position out, by its liquidity: the same with nothing on the Safe', () => {
    const [positions, vs] = [[position(WETH, 1n, 250n, 1_300), position(BTC, 2n, 250n)], vaults(500n)]
    const d = decide({ ...obs({ positions, vaults: vs, balances: bal(0n) }), ...unread }, V8).proposal
    expect(d).toMatchObject({ kind: 'rerange', tokenId: 1n, liquidity: positions[0]!.liquidity })
    expect(Object.keys(d!).filter((k) => !['kind', 'grant', 'pool', 'tokenId', 'liquidity', 'why', 'tickLower', 'tickUpper'].includes(k))).toEqual([])
    expect(decide({ ...obs({ positions, vaults: vs, balances: bal(300n, weth(90n), btc(90n)) }), ...unread }, V8).proposal).toEqual(d)
    // The mint that follows it is an entry, and waits.
    const after = obs({ positions: [positions[1]!], balances: bal(125n, weth(125n)), lastRerangeAt: 99_000n })
    expect(decide({ ...after, ...unread }, V8).proposal).toBeNull()
  })
  test('the deposit of savings moves the savings that are known, whatever else is there', () => {
    for (const usdc of [5n, 300n]) {
      const o = obs({ balances: bal(usdc), savings: { pending: 5n * USDC, shares: {} } })
      expect(decide({ ...o, ...unread }, V8).proposal).toMatchObject({ kind: 'vault_deposit', savings: true, assets: 5n * USDC })
    }
    expect(decide({ ...obs({ balances: bal(300n) }), ...unread }, V8).proposal).toBeNull()
  })
})

describe('what leaves, or lowers the risk after a loss, is the same step as with every harvest read', () => {
  const gone = { ...V8, chainExit: true } as PolicyVersion
  const staged: PolicyVersion = { ...V8, stagedExit: { step1Bps: 800, step2Bps: 1_500, step3Bps: 2_500, reentry: 'ema', ladderGapBps: 500 } }
  const depeg: PolicyVersion = { ...conservadorLiveV2, depegGuard: { thresholdBps: 50, holdSeconds: 1_800, action: 'exit', releaseBps: 20, releaseSeconds: 72 * HOUR, exitImpactBps: 20 } }
  const stage = (risk: number) => ({ guard: { pools: {}, stages: { risk } } })
  const loose = { balances: bal(0n, weth(100n)), positions: [], vaults: vaults(900n) }
  // A stables range around 1.0 with the price 90 ticks away.
  const off: Partial<Observation> = {
    sessions: conservadorLiveV2.session.grants.map((g, i) => ({ grant: grantKey(g), permissionId: `0x${(i + 1).toString(16).padStart(2, '0').repeat(32)}` as const, validUntil: 1_000_000, active: true })),
    pools: [pool('pool:USDC/USDT/100', 90), BTC, WETH],
    positions: [{ ...position(BTC, 3n, 100n), pool: 'pool:USDC/USDT/100', tickLower: -20, tickUpper: 20 }],
    guard: { pools: {}, peg: { tripped: true, deviationBps: 90 } },
  }
  const cases: Record<string, [Observation, PolicyVersion, object | null, string?]> = {
    'the owner stops it': [obs({ balances: bal(300n), intents: { paused: true, exitRequested: false } }), V8, null, 'DECIDE_PAUSED'],
    'a chain that is left: its position': [obs(), gone, { kind: 'reduce', tokenId: 1n, burn: true }],
    'a chain that is left: its token': [obs(loose), gone, { kind: 'enter_swap', tokenIn: 'WETH', tokenOut: 'USDC' }],
    'a chain that is left: its vault stays, with the savings in it': [obs({ positions: [], vaults: vaults(900n) }), gone, null, 'DECIDE_CHAIN_EXIT_DONE'],
    'a staged exit after a fall: its position': [obs(stage(1)), staged, { kind: 'reduce', tokenId: 1n }],
    'a staged exit after a fall: its token': [obs({ ...stage(3), ...loose, positions: [position(BTC, 2n, 250n)], vaults: vaults(650n) }), staged, { kind: 'enter_swap', tokenIn: 'WETH', tokenOut: 'USDC' }],
    'the exit of a coin off its peg': [obs(off), depeg, { kind: 'reduce', tokenId: 3n }],
    'more in a position than its weight': [obs({ positions: [position(WETH, 1n, 900n), position(BTC, 2n, 250n)] }), V8, { kind: 'reduce', tokenId: 1n }],
  }
  for (const [state, missing] of [['', unread], [', with no books at all', noBooks]] as const) for (const [name, [o, p, step, reason]] of Object.entries(cases)) test(`${name}${state}`, () => {
    const [read, d] = [decide(o, p), decide({ ...o, ...missing }, p)]
    if (step) expect(d.proposal).toMatchObject(step)
    else expect([d.proposal, d.reason]).toEqual([null, reason as never])
    expect([d.proposal, d.reason]).toEqual([read.proposal, read.reason])
  })
})

describe('the vault goes down to its weight without the savings in it, and not at all while nobody can say how much they are', () => {
  const savings = { savings: { pending: 0n, shares: { 'vault:gtUSDCp': 400n * USDC * 10n ** 12n } } }
  const weighing = (stables: number) => ({ ...V8, buckets: V8.buckets.map((b) => ({ ...b, preference: b.id === 'stables' ? stables : b.id === 'stables-lp' ? 0 : (10_000 - stables) / 2 })) })
  /** What a review takes out of the vault, in USDC. */
  const redeemed = (o: Observation, p: PolicyVersion) => {
    const d = decide(o, p).proposal
    expect(d?.kind ?? 'vault_redeem').toBe('vault_redeem')
    return d?.kind === 'vault_redeem' ? Number(d.assets / USDC) : 0
  }
  // 900 in the vault, 400 of them savings, and 250 in each pool: its bucket has 500 of 1,000.
  const o = obs({ vaults: vaults(900n) })
  test.each([['its weight', 5_000, 0], ['lowered from 50 % to 20 %', 2_000, 300], ['left', 0, 500]])('%s', (_, weight, takes) => {
    const p = weighing(weight)
    expect([{}, unread].map((x) => redeemed({ ...o, ...savings, ...x }, p))).toEqual([takes, takes])
    expect(decide({ ...o, ...noBooks }, p)).toMatchObject({ proposal: null, reason: 'DECIDE_WAIT_HARVEST_READ' })
    // Taken for an account with no savings, those 400 would go with it.
    expect(redeemed(o, p)).toBeGreaterThan(takes + 100)
  })
  test('it never holds back what is over its weight beside it', () => {
    const over = { ...o, vaults: vaults(1_500n), positions: [position(WETH, 1n, 900n)] }
    expect(decide({ ...over, ...unread }, V8).proposal).toMatchObject({ kind: 'vault_redeem' })
    const d = decide({ ...over, ...noBooks }, V8).proposal
    expect(d).toMatchObject({ kind: 'reduce', tokenId: 1n })
    // 300 of its 900 are over a quarter of 2,400.
    expect(Number(((d as { liquidity: bigint }).liquidity * 900_000n) / over.positions[0]!.liquidity) / 1_000).toBeCloseTo(300, 1)
  })
})

test('the decision says so whatever it does; what is known of the harvests is still sold', () => {
  const sale = obs({ balances: bal(0n, weth(60n)), ...harvested(weth(60n)) })
  const cut = obs({ positions: [position(WETH, 1n, 900n), position(BTC, 2n, 250n)] })
  for (const [o, kind] of [[sale, 'enter_swap'], [cut, 'reduce'], [obs(), 'hold']] as const) {
    expect(decide(o, V8)).toMatchObject({ kind, observationCodes: ['OBS_OK'] })
    const d = decide({ ...o, ...unread }, V8)
    expect(d).toMatchObject({ kind, observationCodes: ['OBS_OK', 'OBS_HARVEST_UNREAD'] })
    expect(d.proposal).toEqual(decide(o, V8).proposal)
  }
})

// The decisions of `decide` as it was at 9438fc9d4, before this change: with every harvest read, none of them moves.
describe('with every harvest read, each decision is the one of before, by its hashes', () => {
  const cases: Record<string, [Observation, PolicyVersion]> = {
    'nothing to do': [obs(), V8],
    'a harvest': [obs({ positions: [position(WETH, 1n, 250n, 0, { collectable1: 20n * USDC }), position(BTC, 2n, 250n)] }), V8],
    'the sale of a harvest': [obs({ balances: bal(0n, weth(60n)), ...harvested(weth(60n)) }), V8],
    'the deposit of savings': [obs({ balances: bal(5n), savings: { pending: 5n * USDC, shares: {} } }), V8],
    'a re-range': [obs({ positions: [position(WETH, 1n, 250n, 1_300), position(BTC, 2n, 250n)] }), V8],
    'a reduce': [obs({ positions: [position(WETH, 1n, 900n), position(BTC, 2n, 250n)] }), V8],
    'the swap before an entry': [obs({ balances: bal(300n), positions: [position(BTC, 2n, 250n)] }), V8],
    'an entry': [obs({ balances: bal(125n, weth(125n)), positions: [position(BTC, 2n, 250n)] }), V8],
    'more in a position': [obs({ balances: bal(75n, weth(75n)), positions: [position(WETH, 1n, 100n), position(BTC, 2n, 250n)] }), V8],
    'a vault deposit': [obs({ balances: bal(200n), vaults: vaults(300n) }), V8],
    'an idle sale': [obs({ balances: bal(0n, weth(100n)) }), V8],
    'a cut, at 6000': [obs(), at(conservadorLiveV8, 6_000)],
    'the sale after a cut, at 6000': [obs({ balances: bal(0n, weth(100n)), positions: [position(WETH, 1n, 150n), position(BTC, 2n, 150n)], vaults: vaults(600n) }), at(conservadorLiveV8, 6_000)],
    'the sale of a pool left, `vault`': [obs({ balances: bal(0n, weth(100n)), positions: [], vaults: vaults(900n) }), VAULT],
    'a pool left, `70 / 30`': [obs({ ...hold(300n) }), V9],
    'a buy, `70 / 30`': [obs({ balances: bal(300n), positions: [], vaults: vaults(700n), ...hold(300n) }), V9],
    'the USDC of a buy, `70 / 30`': [obs({ positions: [], vaults: vaults(1_000n), ...hold(300n) }), V9],
    paused: [obs({ balances: bal(300n), intents: { paused: true, exitRequested: false } }), V8],
  }
  const BEFORE: Record<string, [kind: string, premiseHash: string, decisionId: string]> = {
    'nothing to do': ['hold', '0xd52ab8cc3700e6b4806a01066e813b3483281fc7f2ed1e072c9b8fe6980bd765', '0x9337225bdca917e5cb4a20aa6fa6df7df77faf06e1bd710f2f9e9801e63d760b'],
    'a harvest': ['harvest', '0x482d287b56e1a2d01ff941ff4892a1cd73b7a6e726934a3fc18deefd856e656e', '0x6c8607f9f42fd9bc763fe9815f8e3ee312a9dcae264407c8b3b3a34b504dad25'],
    'the sale of a harvest': ['enter_swap', '0xf987103a8fc90fef556edd97b23e8afa86df84871fd4ad528017d77608b461be', '0x0fa289cafdc05e4bd6ea4990a7089c854b635b5044c290a2332ed0cad4460394'],
    'the deposit of savings': ['vault_deposit', '0xbd3e8de6a11e2e308a466d8f8bfa998b37c74d4dd330167d7c49bfeaea0f6b5d', '0xe2211839aba53b7c433645bdf6fd40094467d0f0c6d2ff0ca29aa3bd782c383e'],
    'a re-range': ['rerange', '0xf6fff44820f9a2d535fea6a4f0a015e41b83fda9ee92c72451014076562486d3', '0x773d28c950f3eb2599dd32aba3558bfc8451a772c847dcf6e86826f6c4d7afbe'],
    'a reduce': ['reduce', '0xd6ff58f55a1f148dc52fc5723678aabe9ff5390c36175b92fd60c520aa3cbdc6', '0x4dcaa693fe00fe8c55a9d4e3b60f7934e4b187bccdea17a975a91f1ab3aa7245'],
    'the swap before an entry': ['enter_swap', '0xa8ed1275193cccee4ffc0b0b99bb13825d6968ed8bdd6318f8cbf555e290b1b2', '0xdc63cd86ca4f0da660af201ef66e5e13af665ef31a3a4a67526a1bda0131fbea'],
    'an entry': ['enter_mint', '0x5d3ae20ec799fec7837d40193912ddae37679e19a48d8e57ac8e9a76667aa2f0', '0x874bccc192581a545e9137709269685e7253ebc7a16aebee602903a2ae2d78f2'],
    'more in a position': ['enter_mint', '0x44ace6814bbf1b71597c8bc3f0df927c0c03b25c94b5a5dab978d2ba8775e691', '0x553098818e022fab0cbd975364315499845c1f97d2bb37e25fb2de40bd447a43'],
    'a vault deposit': ['vault_deposit', '0x479954b02a4b466827c474fd15a7d8b2af24ec41731a10d66bd1be290f1c1dfe', '0xe30a7a18e6f37d8c31facbb44261e5395025597abe42e939948be90b4486e34e'],
    'an idle sale': ['enter_swap', '0x233d2b8e35a78be2657d4a27e04452fc5988db88d189fd41e7c952088ed5ecf0', '0x8379ac21f7651f481cf42dff4daa422a1314b4c319c74c83f6a58a3844c63091'],
    'a cut, at 6000': ['reduce', '0xb927f31fb62dc20a3be84eedbe7b4466177a6a9dbe8562831fcf70f0de51acef', '0x58ac92bada0cc53fd2ac4479b312f7d6b99092ce901c17a79477076311faba27'],
    'the sale after a cut, at 6000': ['enter_swap', '0x5f3a1eb30e6ea928d24a65f9cb87133d8d7bfd48d2805b535d2652033d43b16f', '0xa57b2a471f4556edeed8d38be6d7499041b8f5f71e228ff390f3e2ef6dfbc033'],
    'the sale of a pool left, `vault`': ['enter_swap', '0x983737160db9fe899b26b82f40c36afef6068061e93b87fa1c11d71398393d77', '0xa9798295f8bef94a8c3d8077104919a0404ef7e490278526ec54b7bbce2dc451'],
    'a pool left, `70 / 30`': ['reduce', '0x126ffd9b9801dbe291584b1a777c9b75b30b8621c730360f589c09f749633f41', '0x9d16e2a122bbd553a424601683d42d36c9a9da47499b4eabdf382ad3060d0630'],
    'a buy, `70 / 30`': ['enter_swap', '0x9768d01e201bd0457b5696dc5cfbea8ea171da69c07aade3cac4c9a97b7fa6d1', '0x5a212888a7ec62825989b0c8bd43e6c2a82497f7f67c3183c38cf76f3bb5dba3'],
    'the USDC of a buy, `70 / 30`': ['vault_redeem', '0xf2f2029c7cde65e9a0c0c6644419dedc8d186667f42a837e94ab476d3e63cde5', '0x841ed98c31f6e221832efd7dbcc4398d058a3f713f4b759fdcbc7cd39e6f6dfa'],
    paused: ['hold', '0x0eef72b068b929cb2c9434209938fd89c2dcfe0aa9c7c3a3c0ae59b7b000b06c', '0xed44fce27fdd08be36b74e20e41fdd2c685a9d2246c66df78d8140fd526850c7'],
  }
  for (const [name, [o, p]] of Object.entries(cases)) test(name, () => {
    const d = decide(o, p)
    expect([d.kind, d.premiseHash, d.decisionId]).toEqual(BEFORE[name] as never)
  })
})
