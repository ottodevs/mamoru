import { describe, expect, test } from 'bun:test'
import { conservadorLiveV8, conservadorLiveV9, DEFAULT_ENGINE_SETTINGS, grantKey, v7EnginePolicy, withEngineSettings, withStrategy, type PolicyVersion } from '@mamoru/policy'
import { address, baseRegistry, entry } from '@mamoru/registry'
import { sqrtRatioAtTick } from '@mamoru/uniswap-v3/quote'
import { decide, holdBacking, holdOpeningOf, holdReserved, positionValue, type Observation, type PoolObs, type PositionObs, type VaultObs } from './index.ts'
import { holdMoveDone, vaultMoveDone } from './strategy-done.ts'
import { inSavings } from './value.ts'

// otto/mamoru#618 (spec 020 T2): the held layer of `70 / 30`, on a 10,000 USDC account under conservador-live-v9.
const engine = (p: PolicyVersion, over: Partial<typeof DEFAULT_ENGINE_SETTINGS> = {}) => withEngineSettings(v7EnginePolicy(p), { ...DEFAULT_ENGINE_SETTINGS, ...over })
const V9 = engine(conservadorLiveV9)
const VAULT = withStrategy(V9, { strategy: 'vault', policyId: null })
const UNKNOWN = withStrategy(V9, 'unknown')
const USDC = 1_000_000n
const BTC_POOL = 'pool:USDC/cbBTC/500'
const ONE_ETH = 10n ** 18n

function pool(name: string, tick: number): PoolObs {
  const e = entry(name, baseRegistry)
  return {
    name, address: e.address, token0: e.token0!, token1: e.token1!, fee: e.fee!, tickSpacing: e.tickSpacing!,
    sqrtPriceX96: sqrtRatioAtTick(tick), tick, liquidity: 10n ** 22n, twapTick: tick, twapLiquidity: 10n ** 22n,
    identity: { factoryPool: e.address, token0: address(e.token0!, baseRegistry), token1: address(e.token1!, baseRegistry), fee: e.fee!, tickSpacing: e.tickSpacing! },
  }
}
const TICK = -69_080
const WETH = pool('pool:WETH/USDC/3000', -193_380)
const BTC = pool(BTC_POOL, TICK)
const STABLES = pool('pool:USDC/USDT/100', 1)
const pools = (btc = BTC) => [STABLES, btc, WETH]

/** cbBTC worth `usdc` whole USDC at `p`. */
const btc = (usdc: bigint, p = BTC) => (usdc * USDC * 10n ** 12n) / inSavings(p, 'cbBTC', 10n ** 12n, 'USDC')
const vault = (name: string, assets: bigint): VaultObs => ({ name, shares: assets * 10n ** 12n, assets, maxWithdraw: assets, maxDeposit: 10n ** 30n, maxRedeem: assets * 10n ** 12n }) as VaultObs
const vaults = (usdc: bigint) => [vault('vault:gtUSDCp', usdc * USDC), vault('vault:waBasUSDC', 0n)]
function position(p: PoolObs, tokenId: bigint, value: bigint, shift = 0): PositionObs {
  const probe: PositionObs = { tokenId, pool: p.name, tickLower: p.tick - 600 + shift, tickUpper: p.tick + 600 + shift, liquidity: 10n ** 15n, collectable0: 0n, collectable1: 0n, principalOwed0: 0n, principalOwed1: 0n, managed: true, admitted: true }
  return { ...probe, liquidity: (probe.liquidity * value * USDC) / positionValue(probe, p, 'USDC') }
}

const LEFT = { window: 9_000n * USDC, total: 45_000n * USDC }
function obs(over: Partial<Observation> = {}): Observation {
  return {
    chainId: 8453,
    block: { number: 100n, hash: `0x${'11'.repeat(32)}`, timestamp: 1_000n },
    safeBlock: { number: 98n, hash: `0x${'22'.repeat(32)}` },
    account: { address: '0x00000000000000000000000000000000000000aa', deployed: true, nonceKey: 0n, nonce: 0n },
    sessions: V9.session.grants.map((g, i) => ({ grant: grantKey(g), permissionId: `0x${(i + 1).toString(16).padStart(2, '0').repeat(32)}` as const, validUntil: 10_000, active: true })),
    native: 10n ** 17n,
    balances: { USDC: 0n, USDT: 0n, cbBTC: 0n, WETH: 0n },
    positions: [],
    pools: pools(),
    vaults: vaults(0n),
    ethPrice: { pool: 'pool:WETH/USDC/3000', sqrtPriceX96: sqrtRatioAtTick(-193_380), token0: 'WETH' },
    gas: { maxFeePerGas: 2_000_000n, opGasUnits: 5_100_000n },
    deposits: [],
    intents: { paused: false, exitRequested: false },
    slot: null,
    ...over,
  }
}
const book = (due: bigint | null, over: Partial<NonNullable<Observation['hold']>> = {}) => ({ hold: { left: LEFT, due, reserve: true, ...over } })
const bal = (usdc: bigint, cbBTC = 0n, weth = 0n) => ({ USDC: usdc * USDC, USDT: 0n, cbBTC, WETH: weth })

describe('v9 leaves the pools (HB-05)', () => {
  test('a position is taken out whatever its size, and never re-ranged', () => {
    for (const [p, value, shift] of [[WETH, 2_500n, 0], [BTC, 2_500n, 0], [WETH, 60n, 0], [WETH, 2_500n, 1_300], [BTC, 60n, 1_300]] as const) {
      const d = decide(obs({ positions: [position(p, 7n, value, shift)], vaults: vaults(7_400n), ...book(null) }), V9)
      expect(d.proposal).toMatchObject({ kind: 'reduce', pool: p.name, tokenId: 7n })
    }
  })
  test('the WETH it leaves is sold, the cbBTC is not', () => {
    const d = decide(obs({ balances: bal(1_000n, btc(1_000n), ONE_ETH / 2n), vaults: vaults(6_000n), ...book(null) }), V9)
    expect(d.proposal).toMatchObject({ kind: 'enter_swap', tokenIn: 'WETH', tokenOut: 'USDC' })
    const after = decide(obs({ balances: bal(1_000n, btc(1_000n)), vaults: vaults(6_000n), ...book(null) }), V9)
    expect(after.proposal).toBeNull()
  })
  test('fees collected in cbBTC are held, never a harvest sale', () => {
    const o = obs({ balances: bal(0n, btc(1_000n)), vaults: vaults(7_000n), harvested: { cbBTC: { amount: btc(1_000n), since: 1 } }, ...book(0n) })
    expect(decide({ ...o, block: { ...o.block, timestamp: 9_000n } }, V9).proposal).toBeNull()
  })
})

describe('what a change buys (HB-09)', () => {
  const due = (o: Observation, p = V9) => holdOpeningOf(o, p)
  test('30 % of the account, less the cbBTC there is, and never below 0', () => {
    expect(due(obs({ balances: bal(3_000n), vaults: vaults(7_000n) }))).toEqual({ due: 3_000n * USDC })
    const some = due(obs({ balances: bal(2_000n, btc(1_000n)), vaults: vaults(7_000n) }))
    expect('due' in some && some.due > 1_999n * USDC && some.due < 2_001n * USDC).toBe(true)
    expect(due(obs({ balances: bal(0n, btc(5_000n)), vaults: vaults(5_000n) }))).toEqual({ due: 0n })
  })
  test('waits for the pools, and dust in them does not hold it', () => {
    expect(due(obs({ balances: bal(3_000n), positions: [position(WETH, 1n, 100n)], vaults: vaults(7_000n) }))).toEqual({ wait: 'STRATEGY_PREFERENCE_DEVIATION' })
    expect(due(obs({ balances: bal(3_000n, 0n, ONE_ETH), vaults: vaults(7_000n) }))).toEqual({ wait: 'STRATEGY_PREFERENCE_DEVIATION' })
    const tiny = { ...position(WETH, 1n, 1n), liquidity: 1n }
    expect('due' in due(obs({ balances: bal(3_000n), positions: [tiny], vaults: vaults(7_000n) }))).toBe(true)
  })
  test('a USDC/USDT position not opted out of stays, and counts', () => {
    const r = due(obs({ balances: bal(3_000n), positions: [position(STABLES, 1n, 1_000n)], vaults: vaults(6_000n) }))
    expect('due' in r && r.due > 2_999n * USDC && r.due <= 3_000n * USDC).toBe(true)
  })
  test('never above the USDC there is to pay it', () => {
    expect(due(obs({ balances: bal(1_000n), positions: [position(STABLES, 1n, 9_000n)] }))).toEqual({ due: 1_000n * USDC })
  })
  test('savings are not part of the account', () => {
    expect(due(obs({ balances: bal(3_000n), vaults: vaults(8_000n), savings: { pending: 0n, shares: { 'vault:gtUSDCp': 1_000n * USDC * 10n ** 12n } } }))).toEqual({ due: 3_000n * USDC })
    expect(due(obs({ balances: bal(3_500n), vaults: vaults(7_000n), savings: { pending: 500n * USDC, shares: {} } }))).toEqual({ due: 3_000n * USDC })
  })
  test('nothing is fixed on a read with a hole in it', () => {
    const base = { balances: bal(3_000n), vaults: vaults(7_000n) }
    expect('wait' in due(obs({ ...base, vaultsUnread: ['vault:gtUSDCp'] }))).toBe(true)
    expect('wait' in due(obs({ ...base, vaults: undefined }))).toBe(true)
    expect('wait' in due(obs({ ...base, balances: { USDC: 3_000n * USDC, USDT: 0n, WETH: 0n } }))).toBe(true)
    expect('wait' in due(obs({ ...base, pools: pools({ ...BTC, twapTick: null }) }))).toBe(true)
    expect('wait' in due(obs({ ...base, slot: { userOpHash: `0x${'33'.repeat(32)}` } as unknown as Observation['slot'] }))).toBe(true)
    expect('wait' in due(obs(base), VAULT)).toBe(true)
    expect('wait' in due(obs(base), engine(conservadorLiveV8))).toBe(true)
  })
  test('until it is fixed the USDC waits; with no book it goes to the vault', () => {
    const o = { balances: bal(3_000n), vaults: vaults(7_000n) }
    expect(decide(obs({ ...o, ...book(null) }), V9).proposal).toBeNull()
    for (const hold of [undefined, { left: LEFT }]) expect(decide(obs({ ...o, hold }), V9).proposal).toMatchObject({ kind: 'vault_deposit', assets: 3_000n * USDC })
  })
})

describe('the buy (HB-10, HB-11)', () => {
  test('buys what is due with the USDC on the Safe, and the rest goes to the vault', () => {
    const d = decide(obs({ balances: bal(4_000n), vaults: vaults(6_000n), ...book(3_000n * USDC) }), V9)
    expect(d.proposal).toMatchObject({ kind: 'enter_swap', pool: BTC_POOL, tokenIn: 'USDC', tokenOut: 'cbBTC', amountIn: 3_000n * USDC, hold: true })
    const after = decide(obs({ balances: bal(1_000n, btc(3_000n)), vaults: vaults(6_000n), ...book(0n) }), V9)
    expect(after.proposal).toMatchObject({ kind: 'vault_deposit', assets: 1_000n * USDC })
  })
  test('H-02: a price move trades nothing', () => {
    for (const tick of [TICK - 4_055, TICK + 6_932]) {
      const p = pool(BTC_POOL, tick)
      const d = decide(obs({ balances: bal(0n, btc(3_000n)), pools: pools(p), vaults: vaults(7_000n), ...book(0n) }), V9)
      expect(d.kind).toBe('hold')
      expect(d.holdWait).toBeUndefined()
    }
  })
  test('the vaults pay what the Safe is short of, once, and that USDC does not go back', () => {
    const o = obs({ balances: bal(500n), vaults: vaults(9_500n), ...book(3_000n * USDC) })
    expect(decide(o, V9).proposal).toMatchObject({ kind: 'vault_redeem', assets: 2_500n * USDC, hold: true })
    const paid = { balances: bal(3_000n), vaults: vaults(7_000n) }
    expect(decide(obs({ ...paid, ...book(3_000n * USDC) }), V9).proposal).toMatchObject({ kind: 'enter_swap', amountIn: 3_000n * USDC })
    // It cannot go now: the USDC waits for a day, then goes to the vault.
    const away = { ...BTC, tick: TICK + 500, sqrtPriceX96: sqrtRatioAtTick(TICK + 500) }
    const waits = decide(obs({ ...paid, pools: pools(away), ...book(3_000n * USDC) }), V9)
    expect(waits.proposal).toBeNull()
    expect(waits.holdWait).toMatchObject({ code: 'EHG_PRICE_DIVERGENCE', amount: 3_000n * USDC })
    expect(decide(obs({ ...paid, pools: pools(away), ...book(3_000n * USDC, { reserve: false }) }), V9).proposal).toMatchObject({ kind: 'vault_deposit', assets: 3_000n * USDC })
  })
  test('H-11: a price away from the TWAP redeems nothing', () => {
    const away = { ...BTC, tick: TICK + 500, sqrtPriceX96: sqrtRatioAtTick(TICK + 500) }
    expect(decide(obs({ vaults: vaults(10_000n), pools: pools(away), ...book(3_000n * USDC) }), V9).proposal).toBeNull()
  })
  test('HB-10: more than 30 % of what is not bitcoin is a book that is wrong, whatever it says', () => {
    const wrong = (o: Partial<Observation>, due: bigint) => {
      const d = decide(obs({ ...o, ...book(due * USDC, { reserve: false }) }), V9)
      expect(d.holdWait?.code === 'DECIDE_HOLD_BOOK_WRONG').toBe(!(d.proposal && 'hold' in d.proposal))
      return d.holdWait?.code === 'DECIDE_HOLD_BOOK_WRONG'
    }
    // The buy was made already, with bitcoin at the same price or at half of it.
    expect(wrong({ balances: bal(0n, btc(3_000n)), vaults: vaults(7_000n) }, 3_000n)).toBe(true)
    expect(wrong({ balances: bal(0n, btc(1_500n)), vaults: vaults(7_000n) }, 3_000n)).toBe(true)
    // Half of the account was withdrawn, or a deposit that was counted is gone.
    expect(wrong({ vaults: vaults(5_000n) }, 3_000n)).toBe(true)
    expect(wrong({ vaults: vaults(10_000n) }, 6_000n)).toBe(true)
    // Right ones: a whole change, half of it bought, a deposit on a full account.
    expect(wrong({ vaults: vaults(10_000n) }, 3_000n)).toBe(false)
    expect(wrong({ balances: bal(0n, btc(1_500n)), vaults: vaults(8_500n) }, 1_500n)).toBe(false)
    expect(wrong({ balances: bal(1_000n, btc(4_500n)), vaults: vaults(7_000n) }, 300n)).toBe(false)
  })
  test('savings never pay for it', () => {
    const d = decide(obs({ balances: bal(3_000n), vaults: vaults(1_000n), savings: { pending: 3_000n * USDC, shares: { 'vault:gtUSDCp': 1_000n * USDC * 10n ** 12n } }, ...book(3_000n * USDC) }), V9)
    expect(d.proposal?.kind === 'enter_swap' || d.proposal?.kind === 'vault_redeem').toBe(false)
  })
  test('no more than the pool and both limits take now', () => {
    const at = (hold: Observation['hold'], p = BTC) => decide(obs({ balances: bal(3_000n), vaults: vaults(7_000n), pools: pools(p), hold }), V9)
    expect(at({ left: { window: 800n * USDC, total: 45_000n * USDC }, due: 3_000n * USDC, reserve: true }).proposal).toMatchObject({ amountIn: 800n * USDC })
    expect(at({ left: { window: 9_000n * USDC, total: 700n * USDC }, due: 3_000n * USDC, reserve: true }).proposal).toMatchObject({ amountIn: 700n * USDC })
    expect(at({ left: { window: 0n, total: 45_000n * USDC }, due: 3_000n * USDC, reserve: true }).holdWait?.code).toBe('DECIDE_WAIT_BUDGET')
    expect(at({ left: { window: 9_000n * USDC, total: 0n }, due: 3_000n * USDC, reserve: true }).holdWait?.code).toBe('DECIDE_WAIT_RENEWAL')
    const thin = { ...BTC, liquidity: 10n ** 10n, twapLiquidity: 10n ** 10n }
    const d = at({ left: LEFT, due: 3_000n * USDC, reserve: true }, thin)
    expect(d.proposal?.kind === 'enter_swap' && d.proposal.amountIn > 400n * USDC && d.proposal.amountIn < 500n * USDC).toBe(true)
  })
  test('the cap leaves room for what is due, and an unread chain never drains the vault', () => {
    const cap = (capUsdc: bigint, elsewhereUsdc: bigint | null = 0n) => ({ cap: { capUsdc: capUsdc * USDC, elsewhereUsdc } })
    // 1,000 of room, 600 due: 600 to cbBTC, then 400 to the vault.
    const buy = decide(obs({ balances: bal(2_000n), vaults: vaults(9_000n), ...cap(10_000n), ...book(600n * USDC) }), V9)
    expect(buy.proposal).toMatchObject({ kind: 'enter_swap', amountIn: 600n * USDC })
    const rest = decide(obs({ balances: bal(1_400n, btc(600n)), vaults: vaults(9_000n), ...cap(10_000n), ...book(0n) }), V9)
    expect(rest.proposal).toMatchObject({ kind: 'vault_deposit' })
    const assets = rest.proposal?.kind === 'vault_deposit' ? rest.proposal.assets : 0n
    expect(assets >= 399n * USDC && assets <= 401n * USDC).toBe(true)
    // Past the cap by its interest: the vault pays, and what it paid needs no room.
    const over = obs({ vaults: vaults(10_300n), ...cap(10_000n), ...book(3_090n * USDC) })
    expect(decide(over, V9).proposal).toMatchObject({ kind: 'vault_redeem', assets: 3_090n * USDC, hold: true })
    const paid = obs({ balances: bal(3_090n), vaults: vaults(7_210n), cap: { capUsdc: 10_000n * USDC, elsewhereUsdc: 0n, reinvestUsdc: 3_090n * USDC }, ...book(3_090n * USDC) })
    expect(decide(paid, V9).proposal).toMatchObject({ kind: 'enter_swap', amountIn: 3_090n * USDC })
    // USDC over the cap pays nothing, and holds no buy back: the vault pays, and no more is placed than before.
    const full = obs({ balances: bal(1_000n), vaults: vaults(10_000n), ...cap(10_000n), ...book(300n * USDC) })
    expect(decide(full, V9).proposal).toMatchObject({ kind: 'vault_redeem', assets: 300n * USDC, hold: true })
    const freed = obs({ balances: bal(1_300n), vaults: vaults(9_700n), cap: { capUsdc: 10_000n * USDC, elsewhereUsdc: 0n, reinvestUsdc: 300n * USDC }, ...book(300n * USDC) })
    expect(decide(freed, V9).proposal).toMatchObject({ kind: 'enter_swap', amountIn: 300n * USDC })
    const settled = decide(obs({ balances: bal(1_000n, btc(300n)), vaults: vaults(9_700n), ...cap(10_000n), ...book(0n) }), V9)
    expect(settled.proposal).toBeNull()
    // Another chain not read: it waits, and no vault is emptied for USDC the Safe may be free to place.
    const blind = decide(obs({ balances: bal(1_000n), vaults: vaults(10_000n), ...cap(10_000n, null), ...book(300n * USDC) }), V9)
    expect(blind.proposal).toBeNull()
    expect(blind.holdWait?.code).toBe('DECIDE_NO_CAPITAL')
  })
  test('below the floor nothing is reserved, and it says why', () => {
    const o = obs({ balances: bal(2n), gas: { maxFeePerGas: 2_000_000_000n, opGasUnits: 5_100_000n }, vaults: vaults(7_000n), ...book(600_000n) })
    const d = decide(o, V9)
    // The USDC of `due` is free for the vault, as any other.
    expect(d.proposal?.kind === 'enter_swap').toBe(false)
    expect(d.holdWait?.code).toBe('DECIDE_WAIT_GAS')
    expect(holdReserved(o, V9)).toBe(0n)
  })
})

describe('nothing but the owner sells it (HB-06, HB-12)', () => {
  const o = obs({ balances: bal(0n, btc(4_000n)), vaults: vaults(6_000n), ...book(0n) })
  test('the part of a deposit still arriving waits on the Safe, and is not bought yet (HB-13)', () => {
    const o = obs({ balances: bal(1_000n), vaults: vaults(7_000n), ...book(0n, { coming: 300n * USDC }) })
    expect(holdReserved(o, V9)).toBe(300n * USDC)
    expect(decide(o, V9).proposal).toMatchObject({ kind: 'vault_deposit', assets: 700n * USDC })
    expect(holdReserved({ ...o, hold: { ...o.hold!, reserve: false } }, V9)).toBe(0n)
  })
  test('a book that says to wait buys nothing, and says why (HB-17)', () => {
    const o = obs({ balances: bal(3_000n), vaults: vaults(7_000n), ...book(3_000n * USDC, { wait: 'DECIDE_HOLD_BOOK_WRONG', reserve: false }) })
    const d = decide(o, V9)
    expect(d.proposal).toMatchObject({ kind: 'vault_deposit' })
    expect(d.holdWait).toMatchObject({ code: 'DECIDE_HOLD_BOOK_WRONG' })
  })
  test('what is behind the book: the USDC that can pay, and the most it can say (HB-10)', () => {
    const o = obs({ balances: bal(1_000n, btc(3_000n)), vaults: vaults(6_000n) })
    expect(holdBacking(o, V9)).toEqual({ pays: 7_000n * USDC, most: 2_121n * USDC })
    expect(holdBacking({ ...o, vaultsUnread: ['vault:gtUSDCp'] }, V9)).toBeNull()
    expect(holdBacking(o, engine(conservadorLiveV8))).toBeNull()
  })
  test('H-08: exposure, pause, a strategy not known or more than 30 %: no sale', () => {
    for (const p of [V9, UNKNOWN, engine(conservadorLiveV9, { exposure: { volatileBps: 0 } }), engine(conservadorLiveV9, { exposure: { volatileBps: 5_000 } }), { ...V9, entryPauseUntil: { 'btc-usdc': 5_000 } } as PolicyVersion]) expect(decide(o, p).proposal).toBeNull()
  })
  test('H-08: and no buy', () => {
    const due = obs({ balances: bal(3_000n), vaults: vaults(7_000n), ...book(3_000n * USDC) })
    for (const p of [UNKNOWN, engine(conservadorLiveV9, { exposure: { volatileBps: 0 } }), { ...V9, entryPauseUntil: { 'btc-usdc': 5_000 } } as PolicyVersion]) expect(decide(due, p).proposal?.kind === 'enter_swap').toBe(false)
  })
  test('`vault` sells it all, in slices the pool and the limits take', () => {
    expect(decide(o, VAULT).proposal).toMatchObject({ kind: 'enter_swap', tokenIn: 'cbBTC', tokenOut: 'USDC', amountIn: btc(4_000n), hold: true })
    const day = decide({ ...o, hold: { left: { window: 1_000n * USDC, total: 45_000n * USDC } } }, VAULT).proposal
    expect(day?.kind === 'enter_swap' && day.amountIn > (btc(1_000n) * 99n) / 100n && day.amountIn <= (btc(1_000n) * 101n) / 100n).toBe(true)
    // With no read of the limits it still sells: the chain has the last word.
    expect(decide({ ...o, hold: undefined }, VAULT).proposal).toMatchObject({ tokenIn: 'cbBTC' })
    expect(decide({ ...o, hold: { left: { window: 9_000n * USDC, total: 0n } } }, VAULT).holdWait?.code).toBe('DECIDE_WAIT_RENEWAL')
  })
  test('under `vault` the USDC goes to the vault, never back into cbBTC', () => {
    const d = decide(obs({ balances: bal(3_000n), vaults: vaults(7_000n), ...book(3_000n * USDC) }), VAULT)
    expect(d.proposal).toMatchObject({ kind: 'vault_deposit', assets: 3_000n * USDC })
  })
  test('a chain that is being left sells it', () => {
    expect(decide(o, { ...V9, chainExit: true } as PolicyVersion).proposal).toMatchObject({ tokenIn: 'cbBTC', tokenOut: 'USDC' })
  })
})

test('a policy without `hold` ignores the field, byte for byte', () => {
  const v8 = engine(conservadorLiveV8)
  const o = obs({ balances: bal(4_000n, btc(500n)), positions: [position(WETH, 1n, 1_500n)], vaults: vaults(4_000n) })
  expect(decide({ ...o, ...book(3_000n * USDC) }, v8)).toEqual(decide(o, v8))
})

describe('the change is finished (HB-19)', () => {
  const end = obs({ balances: bal(0n, btc(3_000n)), vaults: vaults(7_000n) })
  test('with the held token, the rest in the vault and nothing left to buy; and never for `100% vault`', () => {
    expect([holdMoveDone(end, V9), vaultMoveDone(end, V9), vaultMoveDone(end, VAULT)]).toEqual([true, false, false])
    expect(decide(end, V9).proposal).toBeNull()
    expect([holdMoveDone(end, VAULT), holdMoveDone(end, UNKNOWN), holdMoveDone(end, engine(conservadorLiveV8))]).toEqual([false, false, false])
  })
  test('not while there is a pool to empty, WETH to sell, something to buy or USDC to lend, nor off what was not read', () => {
    const left: Partial<Observation>[] = [
      { positions: [position(WETH, 1n, 500n)] }, { positions: [position(BTC, 1n, 500n)] }, { balances: bal(0n, btc(3_000n), 10n ** 17n) }, { balances: bal(500n, btc(3_000n)) },
      book(1_000n * USDC), book(null), book(0n, { wait: 'DECIDE_HOLD_BOOK_WRONG' }), { vaultsUnread: ['vault:gtUSDCp'] }, { pools: [STABLES, BTC] },
    ]
    for (const [i, x] of left.entries()) expect([i, holdMoveDone({ ...end, ...x }, V9)]).toEqual([i, false])
  })
})

describe('a harvest nobody read yet, under `70 / 30` (otto/mamoru#626)', () => {
  const unread = { harvestUnread: true as const }
  test('what the change buys is not fixed on it, and its book is not judged by it', () => {
    const o = obs({ balances: bal(3_000n), vaults: vaults(7_000n) })
    expect(holdOpeningOf(o, V9)).toEqual({ due: 3_000n * USDC })
    expect(holdOpeningOf({ ...o, ...unread }, V9)).toEqual({ wait: 'DECIDE_WAIT_HARVEST_READ' })
    expect(holdBacking({ ...o, ...unread }, V9)).toBeNull()
  })
  test('nothing is bought nor redeemed for it, and it says so; then it goes', () => {
    for (const o of [obs({ balances: bal(3_000n), vaults: vaults(7_000n), ...book(3_000n * USDC) }), obs({ balances: bal(100n), vaults: vaults(9_900n), ...book(3_000n * USDC) })]) {
      expect(decide(o, V9).proposal).not.toBeNull()
      const d = decide({ ...o, ...unread }, V9)
      expect(d.proposal).toBeNull()
      expect(d.holdWait).toMatchObject({ code: 'DECIDE_WAIT_HARVEST_READ', amount: 3_000n * USDC })
    }
  })
  test('the held token is still sold under `vault`: its fees are held too', () => {
    const o = obs({ balances: bal(0n, btc(1_000n)), vaults: vaults(7_000n), hold: { left: LEFT } })
    expect(decide({ ...o, ...unread }, VAULT).proposal).toEqual(decide(o, VAULT).proposal)
    expect(decide(o, VAULT).proposal).toMatchObject({ kind: 'enter_swap', tokenIn: 'cbBTC' })
  })
  test('no change of strategy is finished on it', () => {
    const o = obs({ balances: bal(0n, btc(3_000n)), vaults: vaults(7_000n) })
    expect(holdMoveDone(o, V9)).toBe(true)
    expect(holdMoveDone({ ...o, ...unread }, V9)).toBe(false)
  })
})
