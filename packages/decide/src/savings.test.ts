import { describe, expect, test } from 'bun:test'
import { conservadorLiveV8, grantKey, v7EnginePolicy } from '@mamoru/policy'
import { address, baseRegistry, entry } from '@mamoru/registry'
import { sqrtRatioAtTick } from '@mamoru/uniswap-v3/quote'
import { allocate, bucketObs, decide, placedOf, harvestSaleOf, positionValue, reinvestRoomOf, idleWaitOf, savingsSweepOf, sweepFloorOf, type Observation, type PoolObs, type PositionObs, type VaultObs } from './index.ts'

// otto/mamoru#413 (spec 012 savings-layer.md): harvested USDC is savings in the Stable vault, outside the bucket weights.
// conservador-live-v8 as the engine runs it (Stable 50 in vaults / WETH-USDC 25 / USDC-cbBTC 25, vault floor 1 USDC).
const V8 = v7EnginePolicy(conservadorLiveV8)
const USDC = 1_000_000n
const ONE_SHARE = 10n ** 18n
/** gtUSDCp: 18-decimal shares worth ~1.117 USDC each. */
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

const sharesOf = (assets: bigint) => (assets * ONE_SHARE) / PRICE

function vault(name: string, assets: bigint, over: Partial<VaultObs> = {}): VaultObs {
  const shares = name === 'vault:gtUSDCp' ? sharesOf(assets) : assets
  return { name, shares, assets, maxWithdraw: assets, maxDeposit: 10n ** 30n, maxRedeem: shares, ...over } as VaultObs
}

/** A position in `p` worth `value` raw USDC at the pool price. */
function position(p: PoolObs, tokenId: bigint, value: bigint): PositionObs {
  const probe: PositionObs = { tokenId, pool: p.name, tickLower: p.tick - 600, tickUpper: p.tick + 600, liquidity: 10n ** 15n, collectable0: 0n, collectable1: 0n, principalOwed0: 0n, principalOwed1: 0n, managed: true }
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
    vaults: [vault('vault:gtUSDCp', 0n), vault('vault:waBasUSDC', 0n)],
    ethPrice: { pool: 'pool:WETH/USDC/3000', sqrtPriceX96: sqrtRatioAtTick(-193_380), token0: 'WETH' },
    gas: { maxFeePerGas: 2_000_000n, opGasUnits: 5_100_000n },
    deposits: [],
    intents: { paused: false, exitRequested: false },
    slot: null,
    ...over,
  }
}

/**
 * A 1,000 USDC account on its v8 targets (500 Stable in gtUSDCp, 250 in each pool), plus `savings` USDC of savings
 * shares in the same vault and `pending` harvested USDC in the Safe.
 */
function account(stable: bigint, savings = 0n, pending = 0n, over: Partial<Observation> = {}): Observation {
  return obs({
    balances: { USDC: pending, USDT: 0n, cbBTC: 0n, WETH: 0n },
    positions: [position(WETH, 1n, 250n * USDC), position(BTC, 2n, 250n * USDC)],
    vaults: [vault('vault:gtUSDCp', stable + savings), vault('vault:waBasUSDC', 0n)],
    ...(savings > 0n || pending > 0n ? { savings: { pending, shares: savings > 0n ? { 'vault:gtUSDCp': sharesOf(savings) } : {} } } : {}),
    ...over,
  })
}


describe('the bucket books (SAV-R4)', () => {
  test('without savings the observation is the same object, and decides as before', () => {
    const o = account(500n * USDC)
    expect(bucketObs(o, V8)).toBe(o)
  })

  test('pending savings come off the USDC, savings shares off the vault, at its rate; taken twice changes nothing', () => {
    const o = account(500n * USDC, 200n * USDC, 3n * USDC, { balances: { USDC: 10n * USDC, USDT: 0n, cbBTC: 0n, WETH: 0n } })
    const b = bucketObs(o, V8)
    expect(b.balances.USDC).toBe(7n * USDC)
    const gt = b.vaults!.find((v) => v.name === 'vault:gtUSDCp')!
    const held = o.vaults!.find((v) => v.name === 'vault:gtUSDCp')!
    expect(gt.shares).toBe(held.shares - sharesOf(200n * USDC))
    // Floored at the vault's rate: never above the 500 the bucket put in.
    expect(gt.assets <= 500n * USDC && gt.assets >= 500n * USDC - 2n).toBe(true)
    expect(gt.maxRedeem).toBe(gt.shares)
    expect(b.savings).toBeUndefined()
    expect(bucketObs(b, V8)).toBe(b)
  })

  test('books above what is held are clipped to it: never a negative balance or share count', () => {
    const o = obs({ balances: { USDC: 2n * USDC, USDT: 0n, cbBTC: 0n, WETH: 0n }, vaults: [vault('vault:gtUSDCp', 10n * USDC), vault('vault:waBasUSDC', 0n)], savings: { pending: 5n * USDC, shares: { 'vault:gtUSDCp': sharesOf(50n * USDC) } } })
    const b = bucketObs(o, V8)
    expect(b.balances.USDC).toBe(0n)
    expect(b.vaults![0]!.shares).toBe(0n)
    expect(b.vaults![0]!.assets).toBe(0n)
  })

  test('targets are computed on bucket principal: 200 of savings change no target and no weight (SAV-S4)', () => {
    const plain = allocate(account(500n * USDC), V8, false)
    const withSavings = allocate(bucketObs(account(500n * USDC, 200n * USDC, 3n * USDC), V8), V8, false)
    expect(withSavings.total).toBe(plain.total)
    expect(withSavings.buckets.map((b) => [b.bucket, b.target, b.weightBps])).toEqual(plain.buckets.map((b) => [b.bucket, b.target, b.weightBps]))
  })

  test('review of #392: Lab weight scaling (CPPI) reads the bucket books: savings move no weight', () => {
    const cppi = { ...V8, cppi: { floorBps: 9_000, multiplier: 3 } } as typeof V8
    const guard = { peakValue: 1_050n * USDC, pools: {} } as unknown as Observation['guard']
    const plain = decide(account(500n * USDC, 0n, 0n, { guard }), cppi)
    const withSavings = decide(account(500n * USDC, 400n * USDC, 0n, { guard }), cppi)
    expect(plain.targets).toBeDefined()
    expect(withSavings.targets).toEqual(plain.targets)
  })

  test('the drain band never redeems savings: the same shares untagged would be redeemed (SAV-S4)', () => {
    // 700 of shares in gtUSDCp on 1,200: 58 % Stable, past target + 5 points.
    const untagged = decide(account(700n * USDC), V8)
    expect(untagged.proposal?.kind).toBe('vault_redeem')
    // 500 of bucket and 200 of savings in the same vault: the bucket is on its target.
    const tagged = decide(account(500n * USDC, 200n * USDC), V8)
    expect(tagged.proposal?.kind).not.toBe('vault_redeem')
  })

  test('an over-weight bucket redeems exactly what it would without savings, never into the savings shares', () => {
    const without = decide(account(700n * USDC), V8).proposal
    const withSavings = decide(account(700n * USDC, 1_000n * USDC), V8).proposal
    expect(without?.kind).toBe('vault_redeem')
    expect(withSavings).toEqual(without)
  })
})

describe('the savings deposit (SAV-R1, R2)', () => {
  test('harvested USDC goes to the vault tagged savings, not into the pools (SAV-S1)', () => {
    // The risk bucket is 100 short: untagged, the same 50 USDC would go into WETH/USDC.
    const short = (o: Partial<Observation>) => account(500n * USDC, 0n, 0n, { positions: [position(WETH, 1n, 150n * USDC), position(BTC, 2n, 250n * USDC)], ...o })
    const untagged = decide(short({ balances: { USDC: 50n * USDC, USDT: 0n, cbBTC: 0n, WETH: 0n } }), V8)
    expect(untagged.proposal?.kind).toBe('enter_swap')
    const d = decide(short({ balances: { USDC: 50n * USDC, USDT: 0n, cbBTC: 0n, WETH: 0n }, savings: { pending: 50n * USDC, shares: {} } }), V8)
    expect(d.proposal).toEqual({ kind: 'vault_deposit', grant: 'vault-supply:vault:gtUSDCp', bucket: 'stables', pool: 'vault:gtUSDCp', vault: 'vault:gtUSDCp', assets: 50n * USDC, savings: true })
    expect(d.trail.at(-1)).toEqual({ gate: 'ehg', verdict: 'GO', reason: 'EHG_OK' })
  })

  test('free bucket money next to pending savings: the entry spends only the bucket money', () => {
    const o = account(500n * USDC, 0n, 0n, { positions: [position(WETH, 1n, 150n * USDC), position(BTC, 2n, 250n * USDC)], balances: { USDC: 100n * USDC + 40n * USDC, USDT: 0n, cbBTC: 0n, WETH: 0n }, savings: { pending: 40n * USDC, shares: {} } })
    // The savings deposit goes first; with it done, the entry sees 100 free, not 140.
    expect(decide(o, V8).proposal).toMatchObject({ kind: 'vault_deposit', savings: true, assets: 40n * USDC })
    const a = allocate(bucketObs(o, V8), V8, false)
    expect(a.free).toBe(100n * USDC)
    expect(a.proposal?.kind).toBe('enter_swap')
    expect((a.proposal as { amountIn: bigint }).amountIn <= 100n * USDC).toBe(true)
  })

  test('under the vault floor it waits silently and adds up; at the floor it goes (SAV-S2)', () => {
    const at = (pending: bigint) => decide(account(500n * USDC, 0n, pending), V8)
    const small = at(900_000n)
    expect(small.proposal).toBeNull()
    expect(small.buckets.some((b) => b.code === 'DECIDE_WAIT_BUDGET')).toBe(false)
    expect(at(1n * USDC).proposal).toMatchObject({ kind: 'vault_deposit', savings: true, assets: 1n * USDC })
  })

  test('V4 room short of the all-positions reserve: it waits with DECIDE_WAIT_BUDGET (SAV-S3, HRV-R7)', () => {
    const d = decide(account(500n * USDC, 0n, 5n * USDC, { budget: { room: 10n * USDC } }), V8)
    expect(d.proposal).toBeNull()
    expect(d.buckets).toContainEqual({ bucket: 'stables', code: 'DECIDE_WAIT_BUDGET' })
    // Room for the deposit plus 1.5 x the 500 of positions: it goes.
    expect(decide(account(500n * USDC, 0n, 5n * USDC, { budget: { room: 800n * USDC } }), V8).proposal).toMatchObject({ kind: 'vault_deposit', savings: true })
  })

  test('review of #392: room for part of it past the reserve takes that part, so a room refilling in parts drains it', () => {
    // Positions worth ~500: the reserve is ~750. 3 USDC of room past it takes 3 of the 200 pending.
    const big = 10_000n * USDC
    const reserve = big - reinvestRoomOf(account(500n * USDC, 0n, 0n, { budget: { room: big } }), V8)!
    expect(reserve > 740n * USDC && reserve < 760n * USDC).toBe(true)
    const p = decide(account(500n * USDC, 0n, 200n * USDC, { budget: { room: reserve + 3n * USDC } }), V8).proposal as { assets: bigint; savings?: true }
    expect(p).toMatchObject({ kind: 'vault_deposit', savings: true, assets: 3n * USDC })
    // Past the reserve by less than the floor: it waits.
    expect(savingsSweepOf(account(500n * USDC, 0n, 200n * USDC, { budget: { room: reserve + 500_000n } }), V8).wait).toEqual({ bucket: 'stables', code: 'DECIDE_WAIT_BUDGET' })
  })

  test('the V4 vault ratio caps it; under the floor it waits', () => {
    const capped = savingsSweepOf(account(500n * USDC, 0n, 30n * USDC, { budget: { room: 10_000n * USDC, vaultRoom: 12n * USDC } }), V8)
    expect(capped.proposal?.assets).toBe(12n * USDC)
    const full = savingsSweepOf(account(500n * USDC, 0n, 30n * USDC, { budget: { room: 10_000n * USDC, vaultRoom: 500_000n } }), V8)
    expect(full).toEqual({ proposal: null, wait: { bucket: 'stables', code: 'DECIDE_WAIT_BUDGET' } })
  })

  test('the first vault full or without a session: the next one takes it; none open: it waits for liquidity', () => {
    const full = account(500n * USDC, 0n, 5n * USDC)
    full.vaults = [vault('vault:gtUSDCp', 500n * USDC, { maxDeposit: 0n }), vault('vault:waBasUSDC', 0n)]
    expect(savingsSweepOf(full, V8).proposal).toMatchObject({ vault: 'vault:waBasUSDC', savings: true })
    full.vaults = [vault('vault:gtUSDCp', 500n * USDC, { maxDeposit: 0n }), vault('vault:waBasUSDC', 0n, { maxDeposit: 0n })]
    expect(savingsSweepOf(full, V8)).toEqual({ proposal: null, wait: { bucket: 'stables', code: 'DECIDE_WAIT_VAULT_LIQUIDITY' } })
  })

  test('never with an unsafe deposit, an unread vault, or the stables bucket held still', () => {
    const o = account(500n * USDC, 0n, 5n * USDC)
    expect(savingsSweepOf({ ...o, deposits: [{ token: 'USDC', amount: 1n, safe: false } as Observation['deposits'][number]] }, V8).proposal).toBeNull()
    expect(savingsSweepOf({ ...o, vaultsUnread: ['vault:waBasUSDC'] }, V8).proposal).toBeNull()
    expect(savingsSweepOf(o, V8, new Set(['stables'])).proposal).toBeNull()
  })

  test('pending above the USDC held deposits only what is held', () => {
    const o = account(500n * USDC, 0n, 0n, { balances: { USDC: 3n * USDC, USDT: 0n, cbBTC: 0n, WETH: 0n }, savings: { pending: 8n * USDC, shares: {} } })
    expect(decide(o, V8).proposal).toMatchObject({ kind: 'vault_deposit', savings: true, assets: 3n * USDC })
  })

  test('after the deposit the books are a partition: bucket + savings = what the vault holds, and nothing moves (SAV-S7)', () => {
    const o = account(500n * USDC, 0n, 20n * USDC)
    const p = decide(o, V8).proposal as { kind: string; assets: bigint }
    expect(p.kind).toBe('vault_deposit')
    // What the chain and the books do with it: 20 USDC out of the Safe, its shares in gtUSDCp tagged savings.
    const after = account(500n * USDC, p.assets, 0n)
    const books = bucketObs(after, V8)
    const held = after.vaults![0]!.shares
    expect(books.vaults![0]!.shares + after.savings!.shares['vault:gtUSDCp']!).toBe(held)
    const next = decide(after, V8)
    expect(next.proposal).toBeNull()
    expect(allocate(books, V8, false).total).toBe(allocate(account(500n * USDC), V8, false).total)
  })

  test('the books hold no pool still: a harvest of the pools still goes first', () => {
    const o = account(500n * USDC, 0n, 20n * USDC)
    const rich = { ...o, positions: o.positions.map((p, i) => (i === 0 ? { ...p, collectable0: 10n ** 17n, collectable1: 300n * USDC } : p)) }
    expect(decide(rich, V8).proposal?.kind).toBe('harvest')
  })
})

describe('no savings, no change', () => {
  test('a policy with no vault bucket (Monad) never proposes a savings deposit', () => {
    const noVault = { ...V8, buckets: V8.buckets.filter((b) => !b.vaults?.length) } as typeof V8
    expect(savingsSweepOf(account(0n, 0n, 50n * USDC), noVault).proposal).toBeNull()
  })

  test('empty books decide byte for byte as no books: free bucket USDC is swept as bucket money (HRV-R3)', () => {
    const o = account(500n * USDC, 0n, 0n, { balances: { USDC: 20n * USDC, USDT: 0n, cbBTC: 0n, WETH: 0n } })
    const d = decide(o, V8)
    expect(d.proposal).toMatchObject({ kind: 'vault_deposit' })
    expect(d.proposal).not.toHaveProperty('savings')
    const e = decide({ ...o, savings: { pending: 0n, shares: {} } }, V8)
    expect(e.decisionId).toBe(d.decisionId)
    expect(e.proposal).toEqual(d.proposal)
  })
})

describe('otto/mamoru#655: the idle USDC that waits for the smallest vault deposit (idleWaitOf)', () => {
  const usdc = (raw: bigint, over: Partial<Observation> = {}) => account(500n * USDC, 0n, 0n, { balances: { USDC: raw, USDT: 0n, cbBTC: 0n, WETH: 0n }, ...over })
  const wait = (o: Observation, over: Partial<Parameters<typeof idleWaitOf>[2]> = {}) => idleWaitOf(o, V8, { ...decide(o, V8), reason: 'DECIDE_IN_RANGE', ...over })
  const OK = { amount: 260_000n, floor: 1n * USDC }

  test('an account on its targets with 0.26 idle: that money waits for the 1.00 minimum, and the decision is untouched', () => {
    const o = usdc(260_000n)
    const d = decide(o, V8)
    expect(d.proposal).toBeNull()
    expect(wait(o)).toEqual(OK)
    // Read-only: deciding again with the function's answer around changes nothing (same id, same record).
    expect(decide(o, V8).decisionId).toBe(d.decisionId)
  })
  test('nothing: no idle USDC, or the minimum reached (the engine deposits it)', () => {
    expect(wait(usdc(0n))).toBeNull()
    expect(wait(usdc(1n * USDC), { proposal: null })).toBeNull()
    expect(decide(usdc(1n * USDC), V8).proposal).toMatchObject({ kind: 'vault_deposit' })
    expect(wait(usdc(5n * USDC))).toBeNull()
  })
  test('a decision that moves something this review: the money is being used, not waiting', () => {
    expect(wait(usdc(260_000n), { proposal: { kind: 'vault_deposit' } })).toBeNull()
  })
  test('pending savings are not idle USDC for this: they have their own minimum', () => {
    expect(wait(usdc(260_000n, { savings: { pending: 260_000n, shares: {} } }))).toBeNull()
    // 0.66 pending and 0.26 beside it: only the 0.26.
    expect(wait(usdc(920_000n, { savings: { pending: 660_000n, shares: {} } }))).toEqual(OK)
  })
  test('the vault bucket\'s own wait is not kept aside by the comparison, as in allocate: with it the engine would deposit', () => {
    // 1.10 free, a 0.20 wait of the vault bucket itself: spare is 1.10, at the minimum, so this is not the comparison that stopped it.
    expect(wait(usdc(1_100_000n), { proposal: null, waiting: [{ bucket: 'stables', amount: 200_000n }] })).toBeNull()
    // The same 0.20 on another bucket: spare is 0.90, and what is reported is 0.90 (nothing else named).
    expect(wait(usdc(1_100_000n), { proposal: null, waiting: [{ bucket: 'weth-usdc', amount: 200_000n }] })).toEqual({ amount: 900_000n, floor: 1n * USDC })
    // Under the minimum with the vault bucket's own wait: the wait is taken off what is reported.
    expect(wait(usdc(900_000n), { proposal: null, waiting: [{ bucket: 'stables', amount: 200_000n }] })).toEqual({ amount: 700_000n, floor: 1n * USDC })
  })
  test('a decision that did not reach the comparison, or acted before it: nothing is said', () => {
    const o = usdc(260_000n)
    const d = decide(o, V8)
    expect(idleWaitOf(o, V8, d)).toEqual(OK)
    for (const reason of ['DECIDE_SLOT_BUSY', 'DECIDE_PAUSED', 'OBS_DEPOSIT_UNSAFE', 'RISK_DEPEG_PAIRED'] as const) expect(idleWaitOf(o, V8, { ...d, reason })).toBeNull()
    // A proposal the gate dropped ends with the gate's reason: the money was being used.
    expect(idleWaitOf(o, V8, { ...d, reason: 'SESSION_MISSING', trail: [{ gate: 'ehg', verdict: 'NO_GO', reason: 'SESSION_MISSING' }] })).toBeNull()
    // A purga step of a pool's row that says the same code as the hold is not a dropped proposal.
    expect(idleWaitOf(o, V8, { ...d, reason: 'STRATEGY_PREFERENCE', trail: [{ gate: 'purga', verdict: 'NO_GO', reason: 'STRATEGY_PREFERENCE' }] })).toEqual(OK)
    // `DECIDE_WAIT_DEPTH`: a depth cut of a proposal (no wait of depth beside it) did not reach it; a bucket's wait of depth did.
    expect(idleWaitOf(o, V8, { ...d, reason: 'DECIDE_WAIT_DEPTH' })).toBeNull()
    expect(idleWaitOf(o, V8, { ...d, reason: 'DECIDE_WAIT_DEPTH', waiting: [{ bucket: 'weth-usdc', code: 'DECIDE_WAIT_DEPTH', amount: 10_000n }] })).toEqual({ amount: 250_000n, floor: 1n * USDC })
    // And as `decide` itself ends: a busy slot, a pause.
    const busy = usdc(260_000n, { slot: { opId: 'x', state: 'sent' } })
    expect(idleWaitOf(busy, V8, decide(busy, V8))).toBeNull()
    const paused = usdc(260_000n, { intents: { paused: true, exitRequested: false } })
    expect(idleWaitOf(paused, V8, decide(paused, V8))).toBeNull()
  })
  test('a plan that does not allocate by target weights never reaches that comparison', () => {
    const o = usdc(260_000n)
    expect(idleWaitOf(o, { ...V8, allocation: undefined } as typeof V8, decide(o, V8))).toBeNull()
  })
  test('the limit is read as decide reads it: savings shares count as placed, so they add no room', () => {
    const o = usdc(260_000n, { savings: { pending: 0n, shares: { 'vault:gtUSDCp': sharesOf(100n * USDC) } }, vaults: [vault('vault:gtUSDCp', 600n * USDC), vault('vault:waBasUSDC', 0n)] })
    const placed = placedOf(o, V8)
    // A limit that leaves 0.05 beyond everything placed, shares included: 0.05, not more.
    const capped = { ...o, cap: { capUsdc: placed + 50_000n, elsewhereUsdc: 0n } }
    expect(idleWaitOf(capped, V8, { ...decide(capped, V8), proposal: null, reason: 'DECIDE_IN_RANGE' })?.amount).toBe(50_000n)
  })
  test('what a wait names is not counted (and never more than there is)', () => {
    expect(wait(usdc(260_000n), { waiting: [{ bucket: 'weth-usdc', amount: 260_000n }] })).toBeNull()
    expect(wait(usdc(260_000n), { waiting: [{ bucket: 'weth-usdc', amount: 100_000n }] })).toEqual({ amount: 160_000n, floor: 1n * USDC })
    expect(wait(usdc(260_000n), { waiting: [{ bucket: 'weth-usdc', amount: 40n * USDC }] })).toBeNull()
  })
  test('above the account limit it is not savings minimum that holds it', () => {
    expect(wait(usdc(260_000n, { cap: { capUsdc: 900n * USDC, elsewhereUsdc: 0n } }))).toBeNull()
    // The limit leaves 0.05 of room: only that part could go.
    expect(wait(usdc(260_000n, { cap: { capUsdc: placedOf(usdc(0n), V8) + 50_000n, elsewhereUsdc: 0n } }))).toEqual({ amount: 50_000n, floor: 1n * USDC })
  })
  test('a deposit still unsafe', () => {
    expect(wait(usdc(260_000n, { deposits: [{ token: 'USDC', amount: 260_000n, safe: false } as never] }))).toBeNull()
  })
  test('the vault is unread', () => {
    expect(wait(usdc(260_000n, { vaultsUnread: ['vault:gtUSDCp'] }))).toBeNull()
  })
  test('the vault bucket is held still (a fall, a schedule, a depeg)', () => {
    for (const code of ['DECIDE_ENTRY_PAUSED_FALL', 'DECIDE_ENTRY_PAUSED_SCHEDULED', 'RISK_DEPEG_PAIRED'] as const) {
      const o = usdc(260_000n)
      const d = decide(o, V8)
      expect(idleWaitOf(o, V8, { ...d, buckets: d.buckets.map((b) => (b.bucket === 'stables' ? { ...b, code } : b)) })).toBeNull()
    }
  })
  test('the vault takes no deposit at all (its own limit)', () => {
    expect(wait(usdc(260_000n, { vaults: [vault('vault:gtUSDCp', 500n * USDC, { maxDeposit: 0n }), vault('vault:waBasUSDC', 0n, { maxDeposit: 0n })] }))).toBeNull()
  })
  test('what the engine never looks at below the minimum does not matter: the vault ratio, the V4 room, the room under the drain line', () => {
    expect(wait(usdc(260_000n, { budget: { room: 10n ** 12n, vaultRoom: 0n } }))).toEqual(OK)
    // A vault bucket over its line (the drain side would redeem): still the comparison that stops 0.26.
    expect(wait(account(700n * USDC, 0n, 0n, { balances: { USDC: 260_000n, USDT: 0n, cbBTC: 0n, WETH: 0n } }), { proposal: null })).toEqual(OK)
  })
  test('a small account in proportion (A of the ticket): half in the vault near its target, two pools in their band, 6% idle', () => {
    // 4.56 in all: 2.20 in the vault, 1.05 in each pool, 0.26 idle (5.8%): every part within a tenth of its target.
    const small = obs({
      balances: { USDC: 262_600n, USDT: 0n, cbBTC: 0n, WETH: 0n },
      positions: [position(WETH, 1n, 1_050_000n), position(BTC, 2n, 1_050_000n)],
      vaults: [vault('vault:gtUSDCp', 2_200_000n), vault('vault:waBasUSDC', 0n)],
    })
    const d = decide(small, V8)
    expect(d.proposal).toBeNull()
    expect(idleWaitOf(small, V8, d)).toEqual({ amount: 262_600n, floor: 1n * USDC })
  })
  test('no vault in the plan (Monad)', () => {
    const noVault = { ...V8, buckets: V8.buckets.filter((b) => !b.vaults?.length) } as typeof V8
    const o = usdc(260_000n)
    expect(idleWaitOf(o, noVault, { ...decide(o, V8), proposal: null })).toBeNull()
  })
})

describe('Lab harvest modes (22 Nov): sweep floor by size and the 50x sale trigger', () => {
  test('the sweep floor grows with the account: 5 bps of its value, never under the 1 USDC vault floor', () => {
    expect(sweepFloorOf(account(500n * USDC), V8)).toBe(1n * USDC)
    // A 100k account (50k Stable, 25k per pool): 50 USDC.
    const big = (pending: bigint) => obs({ balances: { USDC: pending, USDT: 0n, cbBTC: 0n, WETH: 0n }, positions: [position(WETH, 1n, 25_000n * USDC), position(BTC, 2n, 25_000n * USDC)], vaults: [vault('vault:gtUSDCp', 50_000n * USDC), vault('vault:waBasUSDC', 0n)], savings: { pending, shares: {} } })
    const floor = sweepFloorOf(big(0n), V8)
    expect(floor >= 50n * USDC - 2n && floor <= 50n * USDC + 2n).toBe(true)
    expect(savingsSweepOf(big(30n * USDC), V8)).toEqual({ proposal: null, wait: null })
    expect(savingsSweepOf(big(60n * USDC), V8).proposal).toMatchObject({ savings: true, assets: 60n * USDC })
    // Review of edae4a3e: 30 USDC of room in gtUSDCp, none in waBasUSDC: 30 of the 60 go now, the rest later.
    const tight = big(60n * USDC)
    tight.vaults = [vault('vault:gtUSDCp', 50_000n * USDC, { maxDeposit: 30n * USDC }), vault('vault:waBasUSDC', 0n, { maxDeposit: 0n })]
    expect(savingsSweepOf(tight, V8).proposal).toMatchObject({ vault: 'vault:gtUSDCp', savings: true, assets: 30n * USDC })
    // The V4 vault ratio leaving 30: the same.
    expect(savingsSweepOf({ ...big(60n * USDC), budget: { room: 10n ** 12n, vaultRoom: 30n * USDC } }, V8).proposal).toMatchObject({ savings: true, assets: 30n * USDC })
  })

  test('v7/v8 engine: harvested volatile is sold at 50x its op cost, not 3x; the signed policy keeps 3x', () => {
    expect(V8.harvestSaleFactorBps).toBe(500_000)
    expect(conservadorLiveV8.harvestSaleFactorBps).toBeUndefined()
    const at = (weth: bigint) => account(500n * USDC, 0n, 0n, { balances: { USDC: 0n, USDT: 0n, cbBTC: 0n, WETH: weth }, harvested: { WETH: { amount: weth, since: 900 } } })
    // ~0.8 USDC of WETH, ~20x the op cost: sold under 3x, waits under 50x.
    expect(harvestSaleOf(at(2n * 10n ** 14n), conservadorLiveV8).proposal).toMatchObject({ harvestSale: true })
    expect(harvestSaleOf(at(2n * 10n ** 14n), V8)).toMatchObject({ proposal: null, waits: [{ code: 'DECIDE_WAIT_HARVEST_SALE' }] })
    // ~4 USDC, ~100x: sold. After 7 days the bar is 1x whatever the factor.
    expect(harvestSaleOf(at(10n ** 15n), V8).proposal).toMatchObject({ harvestSale: true })
    const aged = at(2n * 10n ** 14n)
    expect(harvestSaleOf({ ...aged, harvested: { WETH: { amount: 2n * 10n ** 14n, since: 1_000 - 7 * 86_400 } } }, V8).proposal).toMatchObject({ harvestSale: true })
  })
})
