import type { BridgeStuckReason, FundingView, Hex0x, MoneyChain, MoneyInFlight, OpView } from '@mamoru/domain'
import { FIXTURE_ADDRESS } from './empty-account.ts'

// otto/mamoru#269: Rowan's account around the 2.075638 USDC that crossed Base to Monad by CCTP. In all three moments the
// whole money is 13.78 USDC; the incident was Home showing 11.70 while it was on its way. Dev (?braismoney=...) and tests.
export type RowanMoment = 'before' | 'flight' | 'minted' | 'arriving'
export const ROWAN_MONAD_SAFE: Hex0x = '0xD72A7bC0aB2f18bD5CCe7d6C4a5E3F9E3c3dF108'
export const ROWAN_TOTAL = 13_780_000n
const CROSSING = 2_075_638n
const PLACED = 10_600_000n
const BASE_IDLE = ROWAN_TOTAL - PLACED // all of it before the burn

const position = {
  tokenId: '5101', pool: 'pool:USDC/USDT/100', liquidity: '1', inRange: true, amountUsdc: '5300000', amountCbbtc: '0', valueUsdc: PLACED.toString(),
  range: { lower: -10, upper: 10, tick: 3 },
  amounts: [
    { token: 'USDC', amount: '5300000', decimals: 6, valueUsdc: '5300000' },
    { token: 'USDT', amount: '5300000', decimals: 6, valueUsdc: '5300000' },
  ],
} satisfies FundingView['positions'][number]

const min = 60_000
const at = (now: number, offsetMin: number) => new Date(now + offsetMin * min).toISOString()
const idleOf = (raw: bigint) => (raw > 0n ? [{ token: 'USDC', amount: raw.toString(), decimals: 6, valueUsdc: raw.toString() }] : [])

function baseChain(now: number, idle: bigint): MoneyChain {
  return {
    chainId: 8453, safe: FIXTURE_ADDRESS, explorerUrl: `https://basescan.org/address/${FIXTURE_ADDRESS}`,
    read: { block: 36_000_000, at: at(now, 0), stale: false },
    idle: idleOf(idle), positions: [{ ...position, chainId: 8453 }], gas: { symbol: 'ETH', amount: '300000000000000' }, totalUsdc: (idle + PLACED).toString(),
  }
}

function monadChain(now: number, read: MoneyChain['read'], total: bigint): MoneyChain {
  return {
    chainId: 143, safe: ROWAN_MONAD_SAFE, explorerUrl: `https://monadscan.com/address/${ROWAN_MONAD_SAFE}`,
    read, idle: idleOf(total), positions: [], gas: { symbol: 'MON', amount: '500000000000000000' }, totalUsdc: total.toString(),
  }
}

function crossing(now: number): MoneyInFlight {
  return {
    id: 'cctp-rowan-1', kind: 'cctp', from: 8453, to: 143, recipient: ROWAN_MONAD_SAFE, amountUsdc: CROSSING.toString(), stage: 'burned',
    burnTx: `0x${'b'.repeat(64)}`, burnedAt: at(now, -3), eta: { from: at(now, 3), to: at(now, 9), late: false }, feeUsdc: '0', finality: 'standard',
  }
}

/** Rowan's Base funding view with the operator's money map, at one moment of the crossing. */
export function rowanFunding(moment: RowanMoment, now: number = Date.now()): FundingView {
  const baseIdle = moment === 'before' ? BASE_IDLE : BASE_IDLE - CROSSING
  // 'arriving': minted on Monad, but the Monad read is from before the mint: counted once, as a transfer in flight (PR 1's rule).
  const chains = moment === 'minted'
    ? [baseChain(now, baseIdle), monadChain(now, { block: 41_802_330, at: at(now, 0), stale: false }, CROSSING)]
    : moment === 'arriving'
      ? [baseChain(now, baseIdle), monadChain(now, { block: 41_802_300, at: at(now, 0), stale: false }, 0n)]
      : [baseChain(now, baseIdle)]
  return {
    address: FIXTURE_ADDRESS, deployed: true, block: 36_000_000, eth: '0', cbbtc: '0', gasReserveWei: '300000000000000', active: true, capUsdc: '100000000', engine: { placing: false, nextReviewAt: null },
    approval: { validUntil: 2_000_000_000, renewDue: false, expired: false, policyId: 'conservador-live-v6' },
    usdc: baseIdle.toString(),
    idle: idleOf(baseIdle),
    positions: [structuredClone(position)],
    money: { totalUsdc: ROWAN_TOTAL.toString(), complete: true, chains, inFlight: moment === 'flight' ? [crossing(now)] : moment === 'arriving' ? [{ ...crossing(now), stage: 'minted', mintTx: `0x${'c'.repeat(64)}`, mintedAt: at(now, -1), eta: undefined }] : [] },
  }
}

/** The same view with Monad's last read 6 minutes old and failing now: its last value stays, marked. */
export function withStaleMonad(f: FundingView, now: number = Date.now()): FundingView {
  const m = f.money!
  return { ...f, money: { ...m, chains: m.chains.map((c) => (c.chainId === 143 ? { ...c, read: { ...c.read, at: at(now, -6), stale: true } } : c)) } }
}

/** Monad never read: its money is not in the total and the map says so. */
export function withUnreadMonad(f: FundingView): FundingView {
  const m = f.money!
  const chains = [...m.chains.filter((c) => c.chainId !== 143), monadChain(0, { block: 0, at: null, stale: true }, 0n)]
  const totalUsdc = chains.reduce((a, c) => a + BigInt(c.totalUsdc), 0n) + m.inFlight.reduce((a, t) => a + BigInt(t.amountUsdc), 0n)
  return { ...f, money: { ...m, totalUsdc: totalUsdc.toString(), complete: false, chains } }
}

/** Base's position list could not be read in full (no ids to read them by): the total may be short and the map is not complete. */
export function withPartialBase(f: FundingView): FundingView {
  const m = f.money!
  return { ...f, money: { ...m, complete: false, chains: m.chains.map((c) => (c.chainId === 8453 ? { ...c, partial: true } : c)) } }
}

/** An operator from before the money map: only the Base balance. */
export function withoutMoney(f: FundingView): FundingView {
  const { money: _m, ...old } = f
  return old
}

/** A transfer that failed before anything was burned: the money never left Base, so it is in Base's total and not in flight's. */
export function withFailedTransfer(f: FundingView, now: number = Date.now()): FundingView {
  const m = f.money!
  return { ...f, money: { ...m, inFlight: [...m.inFlight, { ...crossing(now), id: 'cctp-rowan-failed', stage: 'failed', eta: undefined, burnTx: undefined, burnedAt: undefined }] } }
}

/** Every position is on Monad; Base holds only idle money. */
export function withMonadOnlyPositions(now: number = Date.now()): FundingView {
  const f = rowanFunding('minted', now)
  const m = f.money!
  const base = m.chains.find((c) => c.chainId === 8453)!
  const monad = m.chains.find((c) => c.chainId === 143)!
  const placed = base.positions
  base.positions = []
  base.totalUsdc = base.idle.reduce((a, t) => a + BigInt(t.valueUsdc), 0n).toString()
  monad.positions = placed.map((p) => ({ ...p, chainId: 143, pool: 'pool:WMON/USDC/3000', tokenId: '5101' }))
  monad.totalUsdc = (BigInt(monad.totalUsdc) + PLACED).toString()
  return { ...f, positions: [] }
}

/**
 * otto/mamoru#245: the crossing past its deadline, flagged stuck by the operator for `reason` (any string: an unknown code
 * reads as generic words). The money map's row and the engine's bridging progress both carry the flag and the burn.
 */
export function withStuckTransfer(reason: BridgeStuckReason | string = 'mint_budget', now: number = Date.now()): FundingView {
  const f = rowanFunding('flight', now)
  const t = crossing(now)
  const stuck = { stuckAt: at(now, -2), stuckReason: reason as BridgeStuckReason }
  const burnedAt = at(now, -45)
  const eta = { from: at(now, -32), to: at(now, -26), late: true }
  return {
    ...f,
    progress: { step: 'bridging', pool: 'pool:WMON/USDC/3000', since: burnedAt, bridge: { chainId: 143, amountUsdc: CROSSING.toString(), state: 'burned', burnTx: t.burnTx, burnedAt, recipient: ROWAN_MONAD_SAFE, eta, ...stuck } },
    money: { ...f.money!, inFlight: [{ ...t, burnedAt, eta, ...stuck }] },
  }
}

/** otto/mamoru#350: the minted moment with a WMON/USDC position on Monad beside the Base one, worth `valueUsdc`. */
export function withMonadPosition(f: FundingView, valueUsdc: string): FundingView {
  const monad = f.money!.chains.find((c) => c.chainId === 143)!
  monad.positions = [{ tokenId: '9001', chainId: 143, pool: 'pool:WMON/USDC/3000', liquidity: '1', inRange: true, amountUsdc: '1000000', amountCbbtc: '0', valueUsdc, amounts: [{ token: 'WMON', amount: '1000000000000000000', decimals: 18, valueUsdc: '1000000' }, { token: 'USDC', amount: '1000000', decimals: 6, valueUsdc: '1000000' }] }]
  monad.idle = []
  // Totals follow: the chain holds only the position now, and the account total is the chains plus what is in flight.
  monad.totalUsdc = valueUsdc
  f.money!.totalUsdc = (f.money!.chains.reduce((a, c) => a + BigInt(c.totalUsdc), 0n) + f.money!.inFlight.filter((t) => t.stage !== 'failed').reduce((a, t) => a + BigInt(t.amountUsdc), 0n)).toString()
  return f
}

/**
 * otto/mamoru#350: Rowan's account as on 3 Nov: the Stable half lent to Morpho, Balanced in WETH/USDC on Base, Growth in
 * WMON/USDC on Monad (conservador-live-v7), a few cents idle on each chain. Dev (?braismoney=today) and tests.
 */
export function rowanToday(now: number = Date.now()): FundingView {
  const vault = {
    tokenId: 'vault:gtUSDCp', pool: 'vault:gtUSDCp', liquidity: '80000000000000000000', inRange: true, amountUsdc: '89090000', amountCbbtc: '0', valueUsdc: '89090000',
    amounts: [{ token: 'USDC', amount: '89090000', decimals: 6, valueUsdc: '89090000' }],
    vault: { name: 'vault:gtUSDCp', label: 'Morpho · Gauntlet USDC Prime', shares: '80000000000000000000', withdrawableUsdc: '89090000' },
  } satisfies FundingView['positions'][number]
  const weth = {
    tokenId: '6436365', pool: 'pool:WETH/USDC/3000', liquidity: '1', inRange: true, amountUsdc: '28310000', amountCbbtc: '0', valueUsdc: '60550000',
    range: { lower: -199000, upper: -197000, tick: -198000 },
    amounts: [
      { token: 'WETH', amount: '14301000000000000', decimals: 18, valueUsdc: '32240000' },
      { token: 'USDC', amount: '28310000', decimals: 6, valueUsdc: '28310000' },
    ],
  } satisfies FundingView['positions'][number]
  const wmon = {
    tokenId: '49233', chainId: 143, pool: 'pool:WMON/USDC/3000', liquidity: '1', inRange: true, amountUsdc: '3730000', amountCbbtc: '0', valueUsdc: '26440000',
    range: { lower: -280000, upper: -270000, tick: -278000 },
    amounts: [
      { token: 'WMON', amount: '1300552900000000000000', decimals: 18, valueUsdc: '22710000' },
      { token: 'USDC', amount: '3730000', decimals: 6, valueUsdc: '3730000' },
    ],
  } satisfies MoneyChain['positions'][number]
  const baseIdle = 470_000n
  const monadIdle = 10_000n
  const base: MoneyChain = { ...baseChain(now, baseIdle), positions: [{ ...vault, chainId: 8453 }, { ...weth, chainId: 8453 }], totalUsdc: (baseIdle + 89_090_000n + 60_550_000n).toString() }
  const monad: MoneyChain = { ...monadChain(now, { block: 41_900_000, at: at(now, 0), stale: false }, monadIdle), positions: [wmon], totalUsdc: (monadIdle + 26_440_000n).toString() }
  const total = BigInt(base.totalUsdc) + BigInt(monad.totalUsdc)
  return {
    address: FIXTURE_ADDRESS, deployed: true, block: 36_000_000, eth: '0', cbbtc: '0', gasReserveWei: '300000000000000', active: true, capUsdc: '500000000', engine: { placing: false, nextReviewAt: null },
    approval: { validUntil: 2_000_000_000, renewDue: false, expired: false, policyId: 'conservador-live-v7' },
    usdc: baseIdle.toString(),
    idle: idleOf(baseIdle),
    positions: [vault, weth],
    money: { totalUsdc: total.toString(), complete: true, chains: [base, monad], inFlight: [] },
  }
}

/**
 * otto/mamoru#469: the account of prototype v23 (30 Nov): Stable 510.20 lent to Morpho on Base, Balanced 355.28 in
 * WETH/USDC on Base, Growth 164.90 in WMON/USDC on Monad, 2.40 USDC idle on Base and 30.00 USDC on its way to Monad.
 * Dev (?braismoney=v23) and tests.
 */
export function dashboardV23(now: number = Date.now()): FundingView {
  const vault = {
    tokenId: 'vault:gtUSDCp', pool: 'vault:gtUSDCp', liquidity: '480000000000000000000', inRange: true, amountUsdc: '510200000', amountCbbtc: '0', valueUsdc: '510200000',
    amounts: [{ token: 'USDC', amount: '510200000', decimals: 6, valueUsdc: '510200000' }],
    vault: { name: 'vault:gtUSDCp', label: 'Morpho · Gauntlet USDC Prime', shares: '480000000000000000000', withdrawableUsdc: '510200000' },
  } satisfies FundingView['positions'][number]
  const weth = {
    tokenId: '6436365', pool: 'pool:WETH/USDC/3000', liquidity: '1', inRange: true, amountUsdc: '182400000', amountCbbtc: '0', valueUsdc: '355280000',
    range: { lower: -199000, upper: -197000, tick: -198000 },
    amounts: [
      { token: 'WETH', amount: '57100000000000000', decimals: 18, valueUsdc: '172880000' },
      { token: 'USDC', amount: '182400000', decimals: 6, valueUsdc: '182400000' },
    ],
  } satisfies FundingView['positions'][number]
  const wmon = {
    tokenId: '49233', chainId: 143, pool: 'pool:WMON/USDC/3000', liquidity: '1', inRange: true, amountUsdc: '96100000', amountCbbtc: '0', valueUsdc: '164900000',
    range: { lower: -280000, upper: -270000, tick: -278000 },
    amounts: [
      { token: 'WMON', amount: '1529000000000000000000', decimals: 18, valueUsdc: '68800000' },
      { token: 'USDC', amount: '96100000', decimals: 6, valueUsdc: '96100000' },
    ],
  } satisfies MoneyChain['positions'][number]
  const baseIdle = 2_400_000n
  const moving = 30_000_000n
  const base: MoneyChain = { ...baseChain(now, baseIdle), positions: [{ ...vault, chainId: 8453 }, { ...weth, chainId: 8453 }], totalUsdc: (baseIdle + 510_200_000n + 355_280_000n).toString() }
  const monad: MoneyChain = { ...monadChain(now, { block: 41_900_000, at: at(now, 0), stale: false }, 0n), positions: [wmon], totalUsdc: '164900000' }
  const flight: MoneyInFlight = { ...crossing(now), id: 'cctp-v23', amountUsdc: moving.toString(), eta: { from: at(now, 18), to: at(now, 22), late: false } }
  const total = BigInt(base.totalUsdc) + BigInt(monad.totalUsdc) + moving
  return {
    address: FIXTURE_ADDRESS, deployed: true, block: 36_000_000, eth: '0', cbbtc: '0', gasReserveWei: '300000000000000', active: true, capUsdc: '5000000000',
    engine: { placing: false, nextReviewAt: at(now, 40) },
    approval: { validUntil: 2_000_000_000, renewDue: false, expired: false, policyId: 'conservador-live-v7' },
    usdc: baseIdle.toString(),
    idle: idleOf(baseIdle),
    positions: [vault, weth],
    money: { totalUsdc: total.toString(), complete: true, chains: [base, monad], inFlight: [flight] },
  }
}

/**
 * otto/mamoru#469 (beta, 5 Dec): the v23 account with a second Stable vault, as policy v7 places it (Morpho first, Aave
 * waBasUSDC when Morpho does not take a deposit): a small Aave remainder beside the Morpho vault.
 */
export function dashboardV23TwoVaults(now: number = Date.now()): FundingView {
  const f = dashboardV23(now)
  const aave = {
    tokenId: 'vault:waBasUSDC', pool: 'vault:waBasUSDC', liquidity: '2000000', inRange: true, amountUsdc: '2150000', amountCbbtc: '0', valueUsdc: '2150000',
    amounts: [{ token: 'USDC', amount: '2150000', decimals: 6, valueUsdc: '2150000' }],
    vault: { name: 'vault:waBasUSDC', label: 'Aave · Base USDC', shares: '2000000', withdrawableUsdc: '2150000' },
  } satisfies FundingView['positions'][number]
  const chains = f.money!.chains.map((c) => (c.chainId === 8453 ? { ...c, positions: [...c.positions, { ...aave, chainId: 8453 }], totalUsdc: (BigInt(c.totalUsdc) + 2_150_000n).toString() } : c))
  return { ...f, positions: [...f.positions, aave], money: { ...f.money!, chains, totalUsdc: (BigInt(f.money!.totalUsdc) + 2_150_000n).toString() } }
}

/**
 * otto/mamoru#618 (spec 020 H-15): an account on `70 / 30`: 7,000 USDC in the vault and 0.03 cbBTC worth 3,000, held on
 * purpose, with 12.40 USDC on its way to the vault.
 */
export function dashboardHeld(now: number = Date.now()): FundingView {
  const vault = {
    tokenId: 'vault:gtUSDCp', pool: 'vault:gtUSDCp', liquidity: '6600000000000000000000', inRange: true, amountUsdc: '7000000000', amountCbbtc: '0', valueUsdc: '7000000000',
    amounts: [{ token: 'USDC', amount: '7000000000', decimals: 6, valueUsdc: '7000000000' }],
    vault: { name: 'vault:gtUSDCp', label: 'Morpho · Gauntlet USDC Prime', shares: '6600000000000000000000', withdrawableUsdc: '7000000000' },
  } satisfies FundingView['positions'][number]
  const idle = [
    { token: 'USDC', amount: '12400000', decimals: 6, valueUsdc: '12400000' },
    { token: 'cbBTC', amount: '3000000', decimals: 8, valueUsdc: '3000000000', held: true as const },
  ]
  const base: MoneyChain = { ...baseChain(now, 12_400_000n), idle, positions: [{ ...vault, chainId: 8453 }], totalUsdc: '10012400000' }
  return {
    address: FIXTURE_ADDRESS, deployed: true, block: 36_000_000, eth: '0', cbbtc: '3000000', gasReserveWei: '300000000000000', active: true, capUsdc: '15000000000',
    engine: { placing: false, nextReviewAt: at(now, 40) },
    approval: { validUntil: 2_000_000_000, renewDue: false, expired: false, policyId: 'conservador-live-v9' },
    usdc: '12400000', idle, positions: [vault],
    money: { totalUsdc: '10012400000', complete: true, chains: [base], inFlight: [] },
  }
}

/**
 * otto/mamoru#618 (spec 020 HB-22, spec 019 ST-15): the history of that account. The change to `70 / 30` (the owner's
 * transaction, the vault's part, the buy), then a deposit and the buy that followed it, an entry of its own.
 */
export function heldOps(now: number = Date.now()): OpView[] {
  const TX = (n: number) => `0x${n.toString(16).padStart(64, '0')}` as Hex0x
  const t = (min: number) => new Date(now - min * 60_000).toISOString()
  const BTC = 'pool:USDC/cbBTC/500'
  const VAULT = 'vault:gtUSDCp'
  const choice = { id: 11, strategy: 'policy' as const, done: true as const }
  const facts = (min: number, gasUsdc: string) => ({ at: t(min), gasWei: '1', gasUsdc, fees: [] })
  return [
    { opId: 'eng-9-1-op-45-enter_swap', kind: 'enter', state: 'confirmed', step: 'enter_swap', hold: true, pool: BTC, tokenIn: 'USDC', tokenOut: 'cbBTC', amountIn: '30000000', amountOut: '30010', txHash: TX(45), block: 145, updatedAt: t(5), facts: { ...facts(5, '9000'), swap: { token: 'cbBTC', quoted: '30010', executed: '30000', usdc: '10000' } } },
    { opId: `dep-${TX(44)}-1`, kind: 'deposit', state: 'confirmed', amountUsdc: '100000000', from: `0x5a7e${'0'.repeat(34)}3f` as Hex0x, txHash: TX(44), block: 144, updatedAt: t(9) },
    { opId: 'eng-9-1-op-43-enter_swap', kind: 'enter', state: 'confirmed', step: 'enter_swap', hold: true, choice, pool: BTC, tokenIn: 'USDC', tokenOut: 'cbBTC', amountIn: '2970000000', amountOut: '2971000', txHash: TX(43), block: 143, updatedAt: t(50), facts: { ...facts(50, '9000'), swap: { token: 'cbBTC', quoted: '2971000', executed: '2970000', usdc: '1000000' } } },
    { opId: 'eng-9-1-op-42-vault_redeem', kind: 'reduce', state: 'confirmed', step: 'vault_redeem', hold: true, choice, pool: VAULT, tokenIn: VAULT, tokenOut: 'USDC', amountIn: '2800000000000000000000', amountOut: '2970000000', txHash: TX(42), block: 142, updatedAt: t(51), facts: facts(51, '7000') },
    { opId: 'own-12-renew', kind: 'renew', state: 'confirmed', strategyMove: true, choice, txHash: TX(41), block: 141, updatedAt: t(55), facts: facts(55, '0') },
  ]
}

export const V23_TWO_VAULT_POOLS = [{ pool: 'vault:waBasUSDC', earnedUsd: 0, aprPct: 2.5 }]

/** otto/mamoru#469: the per-pool earnings and savings of the v23 account, as GET .../vs-idle returns them. */
export const V23_POOLS = [
  { pool: 'vault:gtUSDCp', earnedUsd: 4.12, aprPct: 5.6 },
  { pool: 'pool:WETH/USDC/3000', earnedUsd: 17.9, aprPct: 21.4 },
  { pool: 'pool:WMON/USDC/3000', earnedUsd: 9.58, aprPct: 32.0 },
]
export const V23_SAVINGS_USD = 6.38

/**
 * otto/mamoru#471: the history of the v23 account, one event per bucket as in the prototype: savings swept from WETH/USDC
 * fees, the harvest, a range move, a vault deposit, a withdrawal the vault paid (and its fee), a move to Monad and a deposit.
 */
export function v23Ops(now: number = Date.now()): OpView[] {
  const TX = (n: number) => `0x${n.toString(16).padStart(64, '0')}` as Hex0x
  const t = (h: number) => new Date(now - h * 3_600_000).toISOString()
  const POOL = 'pool:WETH/USDC/3000'
  const VAULT = 'vault:gtUSDCp'
  const owner = `0x7a${'0'.repeat(36)}3f` as Hex0x
  return [
    { opId: 'eng-9-1-op-20-vault_deposit', kind: 'enter', state: 'confirmed', step: 'vault_deposit', savings: true, pool: VAULT, amountIn: '580000', txHash: TX(20), block: 120, updatedAt: t(2) },
    { opId: 'eng-9-1-op-19-harvest', kind: 'reduce', state: 'confirmed', step: 'harvest', pool: POOL, savingsIn: true, txHash: TX(19), block: 119, updatedAt: t(2.01), facts: { at: t(2.01), gasWei: '1', fees: [{ tokenId: '6436365', pool: POOL, fee0: '89000000000000', fee1: '310000', usdc: '580000' }] } },
    { opId: 'eng-9-1-op-17-rerange', kind: 'reduce', state: 'confirmed', step: 'rerange', why: 'out', pool: POOL, tokenId: '6436000', txHash: TX(17), block: 117, updatedAt: t(12.5) },
    { opId: 'eng-9-1-op-18-enter_mint', kind: 'enter', state: 'confirmed', step: 'enter_mint', pool: POOL, tokenId: '6436365', txHash: TX(18), block: 118, updatedAt: t(12.5) },
    { opId: 'eng-9-1-op-16-vault_deposit', kind: 'enter', state: 'confirmed', step: 'vault_deposit', pool: VAULT, tokenIn: 'USDC', tokenOut: VAULT, amountIn: '40000000', txHash: TX(16), block: 116, updatedAt: t(17) },
    { opId: 'own-9-transfer', kind: 'transfer', state: 'confirmed', amountUsdc: '100000000', feeUsdc: '880000', to: owner, vaultOut: [{ vault: VAULT, amountUsdc: '100000000' }], txHash: TX(15), block: 115, updatedAt: t(42) },
    { opId: 'eng-9-1-op-14-bridge_out', kind: 'enter', state: 'confirmed', step: 'bridge_out', pool: 'pool:WMON/USDC/3000', amountIn: '30000000', txHash: TX(14), block: 114, updatedAt: t(70), bridge: { chainId: 143, amountUsdc: '30000000', state: 'minted', burnedAt: t(70.3), mintedAt: t(70) } },
    { opId: `dep-${TX(13)}-1`, kind: 'deposit', state: 'confirmed', amountUsdc: '120000000', from: owner, txHash: TX(13), block: 113, updatedAt: t(410) },
  ]
}

/**
 * otto/mamoru#510: older weeks of the v23 account, for a History longer than one page (10 rows): `pairs` fee collections,
 * each with its sweep to savings, one every two days before the account's first deposit in v23Ops.
 */
export function v23OlderOps(pairs = 8, now: number = Date.now()): OpView[] {
  const TX = (n: number) => `0x${n.toString(16).padStart(64, '0')}` as Hex0x
  const t = (h: number) => new Date(now - h * 3_600_000).toISOString()
  const POOL = 'pool:WETH/USDC/3000'
  const VAULT = 'vault:gtUSDCp'
  return Array.from({ length: pairs }, (_, i) => {
    const h = 430 + i * 48
    const usdc = String(410000 + i * 13000)
    return [
      { opId: `eng-8-${i}-op-2-vault_deposit`, kind: 'enter', state: 'confirmed', step: 'vault_deposit', savings: true, pool: VAULT, amountIn: usdc, txHash: TX(200 + 2 * i), block: 90 - i, updatedAt: t(h) },
      { opId: `eng-8-${i}-op-1-harvest`, kind: 'reduce', state: 'confirmed', step: 'harvest', pool: POOL, savingsIn: true, txHash: TX(201 + 2 * i), block: 90 - i, updatedAt: t(h + 0.01), facts: { at: t(h + 0.01), gasWei: '1', fees: [{ tokenId: '6436000', pool: POOL, fee0: '61000000000000', fee1: String(Number(usdc) - 200000), usdc }] } },
    ] as OpView[]
  }).flat()
}

/**
 * otto/mamoru#486 (8.2, mockup v32): a range move of the v23 account's WETH / USDC pool, on top of v23Ops. 'running':
 * the old range is closed and the swap is on its way (step 2 of 3); 'done': swapped and back in 3,410 – 3,780.
 */
export function v23PlanOps(stage: 'running' | 'done', now: number = Date.now()): OpView[] {
  const TX = (n: number) => `0x${n.toString(16).padStart(64, '0')}` as Hex0x
  const t = (min: number) => new Date(now - min * 60_000).toISOString()
  const POOL = 'pool:WETH/USDC/3000'
  const close: OpView = { opId: 'eng-9-1-op-21-rerange', kind: 'reduce', state: 'confirmed', step: 'rerange', why: 'out', pool: POOL, tokenId: '6436365', tickLower: -195800, tickUpper: -194900, txHash: TX(21), block: 121, updatedAt: t(3) }
  const swap: OpView = { opId: 'eng-9-1-op-22-enter_swap', kind: 'enter', state: 'submitted', step: 'enter_swap', pool: POOL, tokenIn: 'USDC', tokenOut: 'WETH', amountIn: '41200000', amountOut: '11500000000000000', updatedAt: t(1) }
  if (stage === 'running') return [swap, close]
  const mint: OpView = { opId: 'eng-9-1-op-23-enter_mint', kind: 'enter', state: 'confirmed', step: 'enter_mint', pool: POOL, tokenId: '6436400', tickLower: -194975, tickUpper: -193945, txHash: TX(23), block: 123, updatedAt: t(0.5) }
  return [mint, { ...swap, state: 'confirmed', txHash: TX(22), block: 122 }, close]
}

/**
 * otto/mamoru#617 (spec 019 ST-15): the v23 account after its owner chose `100% vault`, newest first. 'running': out of the
 * pool, the sale on its way. 'done': all of it in the vault, a deposit that arrived during the move, and the loan of a later
 * one, which is no step of it. 'left': stopped after the first two steps.
 */
export function strategyOps(stage: 'running' | 'done' | 'left', now: number = Date.now()): OpView[] {
  const TX = (n: number) => `0x${n.toString(16).padStart(64, '0')}` as Hex0x
  const t = (min: number) => new Date(now - min * 60_000).toISOString()
  const POOL = 'pool:WETH/USDC/3000'
  const VAULT = 'vault:gtUSDCp'
  const choice = { id: 7, strategy: 'vault' as const, ...(stage === 'left' ? {} : { [stage]: true as const }) }
  const step = (n: number, min: number, gasUsdc: string, p: Partial<OpView> & Pick<OpView, 'step' | 'kind'>): OpView => ({
    opId: `eng-9-1-op-${n}-${p.step}`, state: 'confirmed', choice, txHash: TX(n), block: 100 + n, updatedAt: t(min), facts: { at: t(min), gasWei: '1', gasUsdc, fees: [] }, ...p,
  })
  const out = step(31, 14, '14000', { kind: 'reduce', step: 'reduce', pool: POOL, tokenId: '6436365' })
  const sale = { kind: 'enter', step: 'enter_swap', pool: POOL, tokenIn: 'WETH', tokenOut: 'USDC', amountIn: '11500000000000000', amountOut: '41200000' } as const
  if (stage === 'running') return [{ ...step(32, 13, '0', sale), state: 'submitted', txHash: undefined, block: undefined, facts: undefined }, out]
  const sold = { ...step(32, 13, '16000', sale), facts: { at: t(13), gasWei: '1', gasUsdc: '16000', fees: [], swap: { token: 'USDC', quoted: '41200000', executed: '41190000', usdc: '10000' } } }
  if (stage === 'left') return [sold, out]
  return [
    { ...step(35, 2, '9000', { kind: 'enter', step: 'vault_deposit', pool: VAULT, tokenIn: 'USDC', tokenOut: VAULT, amountIn: '25000000' }), choice: undefined },
    step(33, 11, '9000', { kind: 'enter', step: 'vault_deposit', pool: VAULT, tokenIn: 'USDC', tokenOut: VAULT, amountIn: '132400000' }),
    { opId: `dep-${TX(34)}-1`, kind: 'deposit', state: 'confirmed', amountUsdc: '50000000', from: `0x5a7e${'0'.repeat(34)}3f` as Hex0x, txHash: TX(34), block: 132, updatedAt: t(12) },
    sold,
    out,
  ]
}

/**
 * otto/mamoru#655 (30 Dec): the two accounts whose Portfolio status line read differently. Both are nearly all placed, a vault
 * and a pool, with a little idle USDC under the savings minimum (1.00 USDC). `a`: 0.26 idle of 4.37 in all, no collected
 * fees, so the operator sends `idleWait`. `b`: 0.66 of collected fees of 14.66 in all, so it sends `savingsWait` too.
 * The next check is 12:53 and 12:23 on the viewer's own clock. Synthetic values; dev (?dashboard=status-a|status-b) and tests.
 */
export function statusLineAccount(kind: 'a' | 'b', now: number = Date.now()): FundingView {
  const day = new Date(now)
  const clock = (h: number, m: number) => new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, m).toISOString()
  const a = kind === 'a'
  const idle = a ? 260_000n : 660_000n
  const vaultUsdc = a ? 2_000_000n : 7_000_000n
  const poolUsdc = a ? 2_110_000n : 7_000_000n
  const vault = {
    tokenId: 'vault:gtUSDCp', pool: 'vault:gtUSDCp', liquidity: '1', inRange: true, amountUsdc: vaultUsdc.toString(), amountCbbtc: '0', valueUsdc: vaultUsdc.toString(),
    amounts: [{ token: 'USDC', amount: vaultUsdc.toString(), decimals: 6, valueUsdc: vaultUsdc.toString() }],
    vault: { name: 'vault:gtUSDCp', label: 'Morpho · Gauntlet USDC Prime', shares: '1', withdrawableUsdc: vaultUsdc.toString() },
  } satisfies FundingView['positions'][number]
  const half = (poolUsdc / 2n).toString()
  const pool = {
    tokenId: '5101', pool: 'pool:USDC/USDT/100', liquidity: '1', inRange: true, amountUsdc: half, amountCbbtc: '0', valueUsdc: poolUsdc.toString(),
    range: { lower: -10, upper: 10, tick: 3 },
    amounts: [
      { token: 'USDC', amount: half, decimals: 6, valueUsdc: half },
      { token: 'USDT', amount: half, decimals: 6, valueUsdc: half },
    ],
  } satisfies FundingView['positions'][number]
  const total = idle + vaultUsdc + poolUsdc
  const base: MoneyChain = { ...baseChain(now, idle), positions: [{ ...vault, chainId: 8453 }, { ...pool, chainId: 8453 }], totalUsdc: total.toString() }
  return {
    address: FIXTURE_ADDRESS, deployed: true, block: 36_000_000, eth: '0', cbbtc: '0', gasReserveWei: '300000000000000', active: true, capUsdc: '5000000000',
    engine: { placing: false, nextReviewAt: clock(12, a ? 53 : 23), ...(a ? { idleWait: { amountUsdc: idle.toString(), floorUsdc: '1000000' } } : { savingsWait: { pendingUsdc: idle.toString(), floorUsdc: '1000000' } }) },
    approval: { validUntil: 2_000_000_000, renewDue: false, expired: false, policyId: 'conservador-live-v9' },
    usdc: idle.toString(), idle: idleOf(idle), positions: [vault, pool],
    money: { totalUsdc: total.toString(), complete: true, chains: [base], inFlight: [] },
  }
}
