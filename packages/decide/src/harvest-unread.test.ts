import { describe, expect, test } from 'bun:test'
import { conservadorLiveV5, conservadorLiveV8, conservadorLiveV9, DEFAULT_ENGINE_SETTINGS, grantKey, v7EnginePolicy, withEngineSettings, withStrategy, type PolicyVersion } from '@mamoru/policy'
import { address, baseRegistry, entry } from '@mamoru/registry'
import { sqrtRatioAtTick } from '@mamoru/uniswap-v3/quote'
import { decide, positionValue, type Observation, type PoolObs, type PositionObs, type VaultObs } from './index.ts'
import { inSavings } from './value.ts'

// otto/mamoru#626: with a harvest nobody could read (Observation.harvestUnread) nothing is placed, and less risk still goes.
const at = (p: PolicyVersion, bps?: number) => withEngineSettings(v7EnginePolicy(p), { ...DEFAULT_ENGINE_SETTINGS, ...(bps === undefined ? {} : { exposure: { volatileBps: bps } }) })
const V8 = at(conservadorLiveV8)
const V9 = at(conservadorLiveV9)
const VAULT = withStrategy(V8, { strategy: 'vault', policyId: null })
const USDC = 1_000_000n
const HOUR = 3_600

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
      expect(decide({ ...o, ...unread }, p).buckets).toContainEqual({ bucket: waits, code: 'DECIDE_WAIT_DEPTH' })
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
