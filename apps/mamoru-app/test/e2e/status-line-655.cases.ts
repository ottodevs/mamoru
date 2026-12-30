import type { FundingView } from '@mamoru/domain'
import { statusLineAccount } from '../../src/web/fixtures/money.ts'

// otto/mamoru#655: every case of the Portfolio status line, with the text it must give and, where it matters, what the idle
// note (under Positions) must say. The test checks each; the pull request's table is made from this list (the text before
// comes from the code of `main`).
const NOW = new Date(2026, 11, 30, 10, 0).getTime()
type Engine = NonNullable<FundingView['engine']>
const a = (): FundingView => statusLineAccount('a', NOW)
const b = (): FundingView => statusLineAccount('b', NOW)
const U = 1_000_000n

/** One position of `placed` USDC and `idle` USDC outside, the operator sending `engine` (the vault minimum only when it says so). */
const account = (placed: bigint, idle: bigint, engine: Partial<Engine> = {}, more: Partial<FundingView> = {}): FundingView => {
  const f = a()
  const half = (placed / 2n).toString()
  const pos = { ...f.positions[1]!, amountUsdc: half, valueUsdc: placed.toString(), amounts: [{ token: 'USDC', amount: half, decimals: 6, valueUsdc: half }, { token: 'USDT', amount: half, decimals: 6, valueUsdc: half }] }
  const total = placed + idle
  const idleList = idle > 0n ? [{ token: 'USDC', amount: idle.toString(), decimals: 6, valueUsdc: idle.toString() }] : []
  return {
    ...f,
    positions: [pos],
    usdc: idle.toString(),
    idle: idleList,
    money: { totalUsdc: total.toString(), complete: true, chains: [{ ...f.money!.chains[0]!, positions: [{ ...pos, chainId: 8453 }], idle: idleList, totalUsdc: total.toString() }], inFlight: [] },
    engine: { placing: false, nextReviewAt: f.engine!.nextReviewAt, ...engine },
    ...more,
  }
}
const vm: Partial<Engine> = { vaultMinUsdc: '1000000' }
/** A minimum above the idle amount: a wait that took nothing would leave that money "waiting to reach" it. */
const vm50: Partial<Engine> = { vaultMinUsdc: (50n * U).toString() }
const wait = (code: string, amount: bigint, pool: string | null = 'pool:USDC/USDT/100') => ({ bucket: 'b', pool, code, amountUsdc: amount.toString() })
const fees = (pending: bigint, floor = 1n * U): Partial<Engine> => ({ savingsWait: { pendingUsdc: pending.toString(), floorUsdc: floor.toString() } })
const over = (usdc: bigint, cap: bigint, extra: Record<string, unknown> = {}) => ({ exposure: { totalUsdc: (usdc + cap).toString(), capUsdc: cap.toString(), overUsdc: usdc.toString(), ...extra } as FundingView['exposure'] })
const noVaultMin = (f: FundingView): FundingView => ({ ...f, engine: { ...f.engine!, vaultMinUsdc: undefined } })

/** A whole-money view (every network summed, as the page reads it): `base` USDC on Base and `other` on another network. */
const twoNetworks = (placed: bigint, base: bigint, other: bigint, engine: Partial<Engine>): FundingView => {
  const f = account(placed, base + other, engine)
  const chain = f.money!.chains[0]!
  const idleOf = (n: bigint) => (n > 0n ? [{ token: 'USDC', amount: n.toString(), decimals: 6, valueUsdc: n.toString() }] : [])
  return { ...f, money: { ...f.money!, totalUsdc: (placed + base + other).toString(), chains: [{ ...chain, idle: idleOf(base) }, { ...chain, chainId: 143, positions: [], idle: idleOf(other), totalUsdc: other.toString() }] } }
}

/** `twoNetworks`, with the engine view the other network's operator gave (the home operator leaves it out when it is stale). */
const withPeer = (f: FundingView, peer: { waiting?: Engine['waiting']; savingsWait?: Engine['savingsWait']; vaultMinUsdc?: string } | null): FundingView => ({
  ...f,
  money: { ...f.money!, chains: f.money!.chains.map((c) => (c.chainId === 143 && peer ? { ...c, engine: { ...peer, asOf: new Date(2026, 11, 30, 12, 40).toISOString() } } : c)) },
})

export type StatusCase = { name: string; f: FundingView; rejoin?: string; after: string | null; /** Substrings the idle note under Positions must have (and the first, never the others). */ note?: string[]; notNote?: string[] }

/**
 * The same account with all of its idle USDC on Monad and everything its engine said given by Monad's operator, Base's
 * engine saying only when it looks again: the line and the note must read as they do with that money on Base. Null for what is
 * Base's alone: a held token, a range move, the limit, a position out of range, an unread network, or no money map.
 */
export const asMonad = (c: StatusCase): FundingView | null => {
  const f = c.f
  const e = f.engine
  const base = f.money?.chains[0]
  if (!e || !base || base.chainId !== 8453 || f.money!.chains.length !== 1 || c.rejoin || f.exposure || e.placing) return null
  if ((e.waiting ?? []).some((w) => w.hold) || f.positions.some((p) => !p.inRange) || f.idle?.some((t) => t.token !== 'USDC' || t.held) || f.cbbtc !== '0') return null
  const idle = base.idle
  const peer = { ...(e.waiting ? { waiting: e.waiting } : {}), ...(e.savingsWait ? { savingsWait: e.savingsWait } : {}), ...(e.vaultMinUsdc ? { vaultMinUsdc: e.vaultMinUsdc } : {}), asOf: new Date(2026, 11, 30, 12, 40).toISOString() }
  const idleSum = idle.reduce((a, t) => a + BigInt(t.amount), 0n)
  const monad = { ...base, chainId: 143, positions: [], idle, totalUsdc: idleSum.toString(), engine: peer }
  const mine = { ...base, idle: [], totalUsdc: (BigInt(base.totalUsdc) - idleSum).toString() }
  return { ...f, engine: { placing: false, nextReviewAt: e.nextReviewAt, ...(e.reviewedAt ? { reviewedAt: e.reviewedAt } : {}) }, money: { ...f.money!, chains: [mine, monad] } }
}

export const CASES: StatusCase[] = [
  { name: 'A: 0.26 idle of 4.37 (6%), under the 1.00 minimum the operator sends', f: a(), after: 'Your money is working. 0.26 USDC waits to reach the 1.00 minimum. Next check at 12:53.', note: ['Idle 0.26 USDC waits to reach the 1.00 USDC minimum.'] },
  { name: 'B: 0.66 of collected fees of 14.66, minimum 1.00', f: b(), after: 'Your money is working. 0.66 USDC waits to reach the 1.00 minimum. Next check at 12:23.', note: ['0.66 USDC of collected fees waits to reach 1.00 USDC, then goes to savings.'] },
  { name: 'A against an older operator (no vault minimum): no reason is guessed', f: noVaultMin(a()), after: '0.26 USDC is not placed yet. Next check at 12:53.', note: ['Idle 0.26 USDC waits for the next move.'], notNote: ['reach the 1.00'] },
  // 95%: the gap is idle USDC with no reason known.
  { name: '95%, on the line: 5.00 of 100.00 apart, no reason known', f: account(95n * U, 5n * U), after: 'Your money is working. 5.00 USDC is not placed yet. Next check at 12:53.' },
  { name: '95%, just under: 5.01 of 100.00 apart', f: account(94_990_000n, 5_010_000n), after: '5.01 USDC is not placed yet. Next check at 12:53.' },
  // 0.10: the middle sentence only from 0.10 USDC up.
  { name: '0.10 of fees (the smallest named)', f: account(20n * U, 100_000n, fees(100_000n)), after: 'Your money is working. 0.10 USDC waits to reach the 1.00 minimum. Next check at 12:53.' },
  { name: '0.09 of fees (under 0.10: not named)', f: account(20n * U, 90_000n, fees(90_000n)), after: 'Your money is working. Next check at 12:53.' },
  { name: '0.09 idle USDC under the minimum (not named, not counted)', f: account(1n * U, 90_000n, vm), after: 'Your money is working. Next check at 12:53.' },
  { name: '0.10 idle USDC that waits for the minimum', f: account(1n * U, 100_000n, vm), after: 'Your money is working. 0.10 USDC waits to reach the 1.00 minimum. Next check at 12:53.' },
  // The minimum: what the operator says waits for it does not count against the 95%; at the minimum nothing waits for it.
  { name: 'minimum: 0.99 idle of 16.00 (6.2%), under 1.00', f: account(15_010_000n, 990_000n, vm), after: 'Your money is working. 0.99 USDC waits to reach the 1.00 minimum. Next check at 12:53.' },
  { name: 'minimum: 1.00 idle of 16.00, at the 1.00 minimum: it can be placed, no reason known', f: account(15n * U, 1n * U, vm), after: '1.00 USDC is not placed yet. Next check at 12:53.' },
  { name: 'minimum grows with the account: 2.00 of fees, 50.00 sent by the operator', f: account(98n * U, 2n * U, fees(2n * U, 50n * U)), after: 'Your money is working. 2.00 USDC waits to reach the 50.00 minimum. Next check at 12:53.' },
  { name: 'fees and idle under the minimum together (0.66 and 0.26): apart, the larger is named', f: account(3_450_000n, 920_000n, { ...fees(660_000n), ...vm }), after: 'Your money is working. 0.66 USDC waits to reach the 1.00 minimum. Next check at 12:53.', note: ['Idle 0.26 USDC waits to reach the 1.00 USDC minimum.', '0.66 USDC of collected fees waits to reach 1.00 USDC, then goes to savings.'] },
  // Reasons come from the last review, the balance is of now.
  { name: 'a cap with 0.40 of room and 0.90 idle: 0.50 over the limit on the line, the 0.40 under the minimum under Positions', f: account(80n * U, 900_000n, vm, over(500_000n, 90n * U)), after: '0.50 USDC above your 90 USDC limit stays idle.', note: ['0.50 USDC above your 90 USDC limit stays idle.', 'Idle 0.40 USDC waits to reach the 1.00 USDC minimum.'] },
  { name: 'only WETH idle (0.50 in value) and no USDC: tokens do not wait for a minimum', f: { ...account(80n * U, 0n, vm), idle: [{ token: 'WETH', amount: '1', decimals: 18, valueUsdc: '500000' }] }, after: 'Your money is working. 0.50 USDC is not placed yet. Next check at 12:53.', notNote: ['reach the 1.00'] },
  { name: 'a map without Base: the other network\'s 5.00 is not Base\'s money', f: ((): FundingView => { const f = account(80n * U, 5n * U, { ...vm, waiting: [wait('DECIDE_WAIT_GAS', 12n * U)] }); const chain = f.money!.chains[0]!; return { ...f, money: { ...f.money!, chains: [{ ...chain, chainId: 143, positions: [], idle: [{ token: 'USDC', amount: (5n * U).toString(), decimals: 6, valueUsdc: (5n * U).toString() }] }] } } })(), after: '5.00 USDC is not placed yet. Next check at 12:53.' },
  { name: 'a map without Base, a renewal of 12.00: the sentence stays, without an amount', f: ((): FundingView => { const f = account(80n * U, 5n * U, { waiting: [wait('DECIDE_WAIT_RENEWAL', 12n * U)] }); const chain = f.money!.chains[0]!; return { ...f, money: { ...f.money!, chains: [{ ...chain, chainId: 143, positions: [], idle: [{ token: 'USDC', amount: (5n * U).toString(), decimals: 6, valueUsdc: (5n * U).toString() }] }] } } })(), after: 'Mamoru waits for your approval. Next check at 12:53.' },
  { name: 'a wait of 40.00 after a withdrawal that left 5.00', f: account(95n * U, 5n * U, { waiting: [wait('DECIDE_WAIT_DEPTH', 40n * U)] }), after: "Your money is working. 5.00 USDC waits because USDC/USDT can't take more right now. Next check at 12:53." },
  // Reasons the engine gives: the largest one, one only.
  { name: 'depth wait larger than fees', f: account(80n * U, 10n * U, { ...fees(660_000n), waiting: [wait('DECIDE_WAIT_DEPTH', 9n * U)] }), after: "9.00 USDC waits because USDC/USDT can't take more right now. Next check at 12:53." },
  { name: 'fees larger than a depth wait', f: account(980n * U, 12n * U, { ...fees(20n * U, 50n * U), waiting: [wait('DECIDE_WAIT_DEPTH', 500_000n)] }), after: 'Your money is working. 12.00 USDC waits to reach the 50.00 minimum. Next check at 12:53.' },
  { name: 'fall of one market', f: account(60n * U, 12_500_000n, { waiting: [wait('DECIDE_ENTRY_PAUSED_FALL', 12_500_000n, 'pool:USDC/cbBTC/500')] }), after: '12.50 USDC waits because cbBTC is falling fast. Next check at 12:53.' },
  { name: 'two pools, depth and fall', f: account(60n * U, 50n * U, { waiting: [wait('DECIDE_WAIT_DEPTH', 40n * U), wait('DECIDE_ENTRY_PAUSED_FALL', 10n * U, 'pool:USDC/cbBTC/500')] }), after: "50.00 USDC waits in 2 pools because some can't take more right now, and some are falling fast. Next check at 12:53." },
  { name: 'gas', f: account(80n * U, 20n * U, { ...vm50, waiting: [wait('DECIDE_WAIT_GAS', 20n * U)] }), after: '20.00 USDC waits until moving it is worth the gas. Next check at 12:53.', notNote: ['reach the 50.00'] },
  { name: 'gas, with 0.20 left under the minimum (never both for the same money)', f: account(80n * U, 20n * U, { waiting: [wait('DECIDE_WAIT_GAS', 19_800_000n)], ...vm }), after: '19.80 USDC waits until moving it is worth the gas. Next check at 12:53.', note: ['Idle 0.20 USDC waits to reach the 1.00 USDC minimum.'] },
  { name: 'new moves paused', f: account(80n * U, 20n * U, { waiting: [wait('DECIDE_ENTRY_PAUSED_SCHEDULED', 20n * U)] }), after: '20.00 USDC waits because new moves are paused for now. Next check at 12:53.' },
  { name: 'bridge', f: account(80n * U, 20n * U, { waiting: [wait('DECIDE_WAIT_BRIDGE', 20n * U)] }), after: '20.00 USDC waits to move to your other network. Next check at 12:53.' },
  { name: 'vault share of the plan full', f: account(80n * U, 20n * U, { waiting: [wait('DECIDE_WAIT_BUDGET', 20n * U)] }), after: "20.00 USDC waits because your plan's share for the vault is full right now. Next check at 12:53." },
  { name: 'vault cannot take it', f: account(80n * U, 20n * U, { waiting: [wait('DECIDE_WAIT_VAULT_LIQUIDITY', 20n * U)] }), after: "20.00 USDC waits because the vault can't take it right now. Next check at 12:53." },
  { name: 'a code the page does not know', f: account(80n * U, 20n * U, { waiting: [wait('DECIDE_SOMETHING_NEW', 20n * U)] }), after: '20.00 USDC is not placed yet. Next check at 12:53.' },
  { name: 'range move left money out of its range', f: account(80n * U, 20n * U), rejoin: 'pool:USDC/USDT/100', after: '20.00 USDC waits to rejoin USDC/USDT. Next check at 12:53.' },
  { name: 'range move, 0.50 left on Base under the minimum: it is rejoining, it does not wait for a minimum', f: account(80n * U, 500_000n, vm), rejoin: 'pool:USDC/USDT/100', after: 'Your money is working. 0.50 USDC waits to rejoin USDC/USDT. Next check at 12:53.' },
  { name: 'range move, 0.50 left, no idle wait sent', f: account(80n * U, 500_000n), rejoin: 'pool:USDC/USDT/100', after: 'Your money is working. 0.50 USDC waits to rejoin USDC/USDT. Next check at 12:53.' },
  // A planned purchase takes from the idle USDC only the part paid with cash.
  { name: 'a purchase of 900.00 of bitcoin paid from a vault of 900.00, 5.00 apart', f: ((): FundingView => { const f = account(0n, 5n * U, { waiting: [{ ...wait('DECIDE_WAIT_DEPTH', 900n * U, 'pool:USDC/cbBTC/500'), hold: 'buy' }] }); const vault = { ...f.positions[0]!, tokenId: 'vault:gtUSDCp', pool: 'vault:gtUSDCp', amountUsdc: (900n * U).toString(), valueUsdc: (900n * U).toString(), vault: { name: 'vault:gtUSDCp', label: 'v', shares: '1', withdrawableUsdc: (900n * U).toString() } }; return { ...f, positions: [vault], money: { ...f.money!, totalUsdc: (905n * U).toString() } } })(), after: "Your money is working. 900.00 USDC of cbBTC left to buy: the pool can't take more right now. Next check at 12:53.", note: ['Idle 5.00 USDC waits for the next move.'] },
  { name: 'a vault of 950.00, 50.50 idle with 50.00 kept for a purchase: 0.50 waits for the minimum', f: ((): FundingView => { const f = account(0n, 50_500_000n, { ...vm, waiting: [{ ...wait('DECIDE_WAIT_DEPTH', 50n * U, 'pool:USDC/cbBTC/500'), hold: 'buy', keptUsdc: (50n * U).toString() }] }); const vault = { ...f.positions[0]!, tokenId: 'vault:gtUSDCp', pool: 'vault:gtUSDCp', amountUsdc: (950n * U).toString(), valueUsdc: (950n * U).toString(), vault: { name: 'vault:gtUSDCp', label: 'v', shares: '1', withdrawableUsdc: (950n * U).toString() } }; return { ...f, positions: [vault], money: { ...f.money!, totalUsdc: (1000_500_000n).toString() } } })(), after: "Your money is working. 50.00 USDC of cbBTC left to buy: the pool can't take more right now. Next check at 12:53.", note: ['Idle 0.50 USDC waits to reach the 1.00 USDC minimum.'] },
  { name: 'a depth wait of a purchase paid from the vaults (no cash field) with 0.50 apart', f: ((): FundingView => { const f = account(0n, 500_000n, { ...vm, waiting: [{ ...wait('DECIDE_WAIT_DEPTH', 900n * U, 'pool:USDC/cbBTC/500'), hold: 'buy' }] }); const vault = { ...f.positions[0]!, tokenId: 'vault:gtUSDCp', pool: 'vault:gtUSDCp', amountUsdc: (900n * U).toString(), valueUsdc: (900n * U).toString(), vault: { name: 'vault:gtUSDCp', label: 'v', shares: '1', withdrawableUsdc: (900n * U).toString() } }; return { ...f, positions: [vault], money: { ...f.money!, totalUsdc: (900_500_000n).toString() } } })(), after: "Your money is working. 900.00 USDC of cbBTC left to buy: the pool can't take more right now. Next check at 12:53.", note: ['Idle 0.50 USDC waits to reach the 1.00 USDC minimum.'] },
  { name: 'a purchase of 20.00 paid in cash (no vault)', f: account(80n * U, 20n * U, { waiting: [{ ...wait('DECIDE_WAIT_DEPTH', 20n * U, 'pool:USDC/cbBTC/500'), hold: 'buy' }] }), after: "20.00 USDC of cbBTC left to buy: the pool can't take more right now. Next check at 12:53." },
  // What needs the owner keeps its own sentence and goes first; the limit stays under Positions.
  // A renewal takes its money first of all: named once, never again as waiting for a minimum.
  { name: 'a renewal of 0.50 with the 1.00 minimum sent: 0.50 waits for the approval, not for the minimum', f: account(95n * U, 500_000n, { ...vm, waiting: [wait('DECIDE_WAIT_RENEWAL', 500_000n)] }), after: '0.50 USDC waits for your approval. Next check at 12:53.', note: ['Idle 0.50 USDC waits for the next move.'], notNote: ['reach the 1.00'] },
  { name: '0.80 idle with a renewal of 0.50: the 0.30 left waits for the minimum, in the note only', f: account(95n * U, 800_000n, { ...vm, waiting: [wait('DECIDE_WAIT_RENEWAL', 500_000n)] }), after: '0.50 USDC waits for your approval. Next check at 12:53.', note: ['Idle 0.30 USDC waits to reach the 1.00 USDC minimum.'] },
  { name: 'a purchase that waits for the approval, 20.00 kept in cash with a vault of 950.00 beside it, 0.50 more idle: the kept cash is read, not the vault', f: ((): FundingView => { const f = account(0n, 20_500_000n, { ...vm, waiting: [{ ...wait('DECIDE_WAIT_RENEWAL', 20n * U, 'pool:USDC/cbBTC/500'), hold: 'buy', keptUsdc: (20n * U).toString() }] }); const vault = { ...f.positions[0]!, tokenId: 'vault:gtUSDCp', pool: 'vault:gtUSDCp', amountUsdc: (950n * U).toString(), valueUsdc: (950n * U).toString(), vault: { name: 'vault:gtUSDCp', label: 'v', shares: '1', withdrawableUsdc: (950n * U).toString() } }; return { ...f, positions: [vault], money: { ...f.money!, totalUsdc: (970_500_000n).toString() } } })(), after: '20.00 USDC of cbBTC left to buy: it needs your approval. Next check at 12:53.', note: ['Idle 0.50 USDC waits to reach the 1.00 USDC minimum.'] },
  { name: 'a renewal of 15.00 on Base with 20.00 there and 10.00 over the limit: the limit has 10.00, the renewal gets the other 10.00', f: account(80n * U, 20n * U, { ...vm, waiting: [wait('DECIDE_WAIT_RENEWAL', 15n * U)] }, over(10n * U, 90n * U)), after: '10.00 USDC waits for your approval. Next check at 12:53.', note: ['10.00 USDC above your 90 USDC limit stays idle.'], notNote: ['reach the 1.00'] },
  { name: 'renewal on a wait, with fees', f: account(80n * U, 20n * U, { ...fees(660_000n), waiting: [wait('DECIDE_WAIT_RENEWAL', 20n * U)] }), after: '19.34 USDC waits for your approval. Next check at 12:53.' },
  { name: 'renewal on a held token, with fees', f: account(80n * U, 1n * U, { ...fees(660_000n), waiting: [{ ...wait('DECIDE_WAIT_RENEWAL', 20n * U, 'pool:USDC/cbBTC/500'), hold: 'sell' }] }), after: '20.00 USDC of cbBTC left to sell: it needs your approval. Next check at 12:53.' },
  { name: 'a renewal and money over the limit together: the renewal on the line, the limit under Positions', f: account(80n * U, 20n * U, { waiting: [wait('DECIDE_WAIT_RENEWAL', 5n * U)] }, over(10n * U, 90n * U)), after: '5.00 USDC waits for your approval. Next check at 12:53.', note: ['10.00 USDC above your 90 USDC limit stays idle.'] },
  { name: 'over the limit, with fees', f: account(80n * U, 20n * U, fees(660_000n), over(10n * U, 90n * U)), after: '10.00 USDC above your 90 USDC limit stays idle.', note: ['10.00 USDC above your 90 USDC limit stays idle.'] },
  { name: 'over the limit and gas: the gas wait gets what the limit leaves, never a savings reason', f: account(80n * U, 20n * U, { ...vm50, waiting: [wait('DECIDE_WAIT_GAS', 10n * U)] }, over(10n * U, 90n * U)), after: '10.00 USDC above your 90 USDC limit stays idle.', notNote: ['reach the 50.00'] },
  { name: 'a network that cannot be read', f: account(80n * U, 20n * U, fees(660_000n), over(0n, 90n * U, { peerUnavailable: true })), after: "No new moves for now: can't read your balance on the other network. Retrying shortly." },
  { name: 'a vault that cannot be read', f: account(80n * U, 20n * U, {}, over(0n, 90n * U, { vaultUnavailable: true })), after: "No new moves for now: can't read what you lend through a vault. Retrying shortly." },
  // A position out of range competes by its value.
  { name: 'a position out of range, nothing else', f: account(100n * U, 0n, {}, { positions: [{ ...account(100n * U, 0n).positions[0]!, inRange: false }] }), after: 'USDC/USDT is out of range. Mamoru will put it back to work soon. Next check at 12:53.' },
  { name: 'a position out of range (100.00) and 0.66 of fees: the position, as the larger', f: account(100n * U, 660_000n, fees(660_000n), { positions: [{ ...account(100n * U, 0n).positions[0]!, inRange: false }] }), after: 'USDC/USDT is out of range. Mamoru will put it back to work soon. Next check at 12:53.' },
  { name: 'a position out of range (0.50) and 20.00 of depth wait: the wait, as the larger', f: account(500_000n, 20n * U, { waiting: [wait('DECIDE_WAIT_DEPTH', 20n * U)] }, { positions: [{ ...account(500_000n, 0n).positions[0]!, inRange: false }] }), after: "20.00 USDC waits because USDC/USDT can't take more right now. Next check at 12:53." },
  // In flight and the part of the total nothing explains.
  { name: 'money on its way to another network (listed)', f: ((): FundingView => { const f = account(50n * U, 600_000n, fees(600_000n)); return { ...f, money: { ...f.money!, totalUsdc: '70600000', inFlight: [{ id: 'b1', kind: 'cctp', from: 1, to: 8453, recipient: '0x0', amountUsdc: '20000000', stage: 'sending', feeUsdc: '0', finality: 'standard' }] } as FundingView['money'] } })(), after: '20.00 USDC waits to move to your other network. Next check at 12:53.' },
  { name: '50.00 placed, 70.60 in all, 0.60 of fees, no transfer listed: 20.00 nothing explains', f: ((): FundingView => { const f = account(50n * U, 600_000n, fees(600_000n)); return { ...f, money: { ...f.money!, totalUsdc: '70600000' } } })(), after: '20.00 USDC is not placed yet. Next check at 12:53.' },
  // Review of the first round: the amounts and the reasons that were false.
  { name: 'a purchase of 300.00 with 300.00 kept in cash, 7,000.00 in a vault, 0.50 apart: the operator says the cash, the page does not guess', f: ((): FundingView => { const f = account(0n, 300_500_000n, { waiting: [{ ...wait('DECIDE_WAIT_DEPTH', 300n * U, 'pool:USDC/cbBTC/500'), hold: 'buy', keptUsdc: (300n * U).toString() }] }); const vault = { ...f.positions[0]!, tokenId: 'vault:gtUSDCp', pool: 'vault:gtUSDCp', amountUsdc: (7000n * U).toString(), valueUsdc: (7000n * U).toString(), vault: { name: 'vault:gtUSDCp', label: 'v', shares: '1', withdrawableUsdc: (7000n * U).toString() } }; return { ...f, positions: [vault], money: { ...f.money!, totalUsdc: (7300n * U + 500_000n).toString() } } })(), after: "Your money is working. 300.00 USDC of cbBTC left to buy: the pool can't take more right now. Next check at 12:53." },
  { name: 'rejoin names only what is left on Base: 20.00 on Base, 3.00 gas wait, 2.00 on another network', f: ((): FundingView => { const f = account(80n * U, 22n * U, { waiting: [wait('DECIDE_WAIT_GAS', 3n * U)] }); const base = f.money!.chains[0]!; return { ...f, money: { ...f.money!, totalUsdc: (102n * U).toString(), chains: [{ ...base, idle: [{ token: 'USDC', amount: (20n * U).toString(), decimals: 6, valueUsdc: (20n * U).toString() }] }, { ...base, chainId: 143, positions: [], idle: [{ token: 'USDC', amount: (2n * U).toString(), decimals: 6, valueUsdc: (2n * U).toString() }], totalUsdc: (2n * U).toString() }] } } })(), rejoin: 'pool:USDC/USDT/100', after: '17.00 USDC waits to rejoin USDC/USDT. Next check at 12:53.' },
  { name: 'two waits with the same reason (gas 5.00 and 4.00) are one: 9.00', f: account(80n * U, 9n * U, { waiting: [wait('DECIDE_WAIT_GAS', 5n * U), { ...wait('DECIDE_WAIT_GAS', 4n * U), bucket: 'c' }] }), after: '9.00 USDC waits until moving it is worth the gas. Next check at 12:53.' },
  { name: 'two positions out of range (1.00 and 5.00): the larger competes', f: ((): FundingView => { const f = account(6n * U, 0n); const p = f.positions[0]!; const one = { ...p, tokenId: '1', inRange: false, valueUsdc: (1n * U).toString() }; const two = { ...p, tokenId: '2', pool: 'pool:USDC/cbBTC/500', inRange: false, valueUsdc: (5n * U).toString(), amounts: undefined }; return { ...f, positions: [one, two] } })(), after: 'USDC/cbBTC is out of range. Mamoru will put it back to work soon. Next check at 12:53.' },
  { name: 'a renewal of 40.00 and 5.00 held now: no more than there is', f: account(95n * U, 5n * U, { waiting: [wait('DECIDE_WAIT_RENEWAL', 40n * U)] }), after: '5.00 USDC waits for your approval. Next check at 12:53.' },
  { name: 'a renewal of 40.00 and 0.05 held now: the sentence stays, without the amount', f: account(95n * U, 50_000n, { waiting: [wait('DECIDE_WAIT_RENEWAL', 40n * U)] }), after: 'Mamoru waits for your approval. Next check at 12:53.' },
  { name: 'a wait of 12.00 on Base, 2.00 left there after a withdrawal, 1.00 on another network: Base\'s money limits it', f: twoNetworks(80n * U, 2n * U, 1n * U, { waiting: [wait('DECIDE_WAIT_GAS', 12n * U)] }), after: 'Your money is working. 2.00 USDC waits until moving it is worth the gas. Next check at 12:53.' },
  { name: 'a renewal of 12.00 on Base, 2.00 left there, 1.00 on another network: Base\'s money limits it', f: twoNetworks(80n * U, 2n * U, 1n * U, { waiting: [wait('DECIDE_WAIT_RENEWAL', 12n * U)] }), after: '2.00 USDC waits for your approval. Next check at 12:53.' },
  // otto/mamoru#659: the other network's idle money, by what its own operator said.
  { name: 'Monad: 5.00 idle there, its operator says gas; Base has 2.00 under no reason', f: withPeer(twoNetworks(80n * U, 2n * U, 5n * U, {}), { waiting: [wait('DECIDE_WAIT_GAS', 5n * U, 'pool:WMON/USDC/3000')] }), after: '5.00 USDC waits until moving it is worth the gas. Next check at 12:53.' },
  { name: 'Monad: the same 5.00 with 2.00 on Base, its view left out (stale, or an older peer): all 7.00 not placed yet', f: withPeer(twoNetworks(80n * U, 2n * U, 5n * U, {}), null), after: '7.00 USDC is not placed yet. Next check at 12:53.' },
  { name: 'Monad: a wait of 12.00 said, 3.00 held there now: never more than it holds', f: withPeer(twoNetworks(80n * U, 0n, 3n * U, {}), { waiting: [wait('DECIDE_WAIT_DEPTH', 12n * U, 'pool:USDC/WMON/3000')] }), after: "Your money is working. 3.00 USDC waits because USDC/WMON can't take more right now. Next check at 12:53." },
  { name: 'Monad: 0.40 idle under its 1.00 vault minimum, under Positions too', f: withPeer(twoNetworks(80n * U, 0n, 400_000n, {}), { vaultMinUsdc: U.toString() }), after: 'Your money is working. 0.40 USDC waits to reach the 1.00 minimum. Next check at 12:53.', note: ['Idle 0.40 USDC waits to reach the 1.00 USDC minimum.'] },
  { name: 'Monad: 0.66 of collected fees under its sweep minimum, named under Positions', f: withPeer(twoNetworks(80n * U, 0n, 660_000n, {}), { savingsWait: { pendingUsdc: '660000', floorUsdc: U.toString() } }), after: 'Your money is working. 0.66 USDC waits to reach the 1.00 minimum. Next check at 12:53.', note: ['0.66 USDC of collected fees waits to reach 1.00 USDC, then goes to savings.'] },
  { name: 'both networks: Base waits 3.00 for gas, Monad 5.00 for depth: the larger is the line', f: withPeer(twoNetworks(80n * U, 3n * U, 5n * U, { waiting: [wait('DECIDE_WAIT_GAS', 3n * U)] }), { waiting: [wait('DECIDE_WAIT_DEPTH', 5n * U, 'pool:USDC/WMON/3000')] }), after: "5.00 USDC waits because USDC/WMON can't take more right now. Next check at 12:53." },
  // otto/mamoru#659, review: one accounting for every chain.
  { name: 'Monad: a renewal of 5.00 there, nothing idle on Base: the owner\'s sentence, once', f: withPeer(twoNetworks(95n * U, 0n, 5n * U, {}), { waiting: [wait('DECIDE_WAIT_RENEWAL', 5n * U, 'pool:USDC/WMON/3000')] }), after: '5.00 USDC waits for your approval. Next check at 12:53.' },
  { name: 'the same wait on both networks is one: gas 5.00 on Base and 4.00 on Monad beat depth 6.00 on Base', f: withPeer(twoNetworks(80n * U, 11n * U, 4n * U, { waiting: [wait('DECIDE_WAIT_GAS', 5n * U), wait('DECIDE_WAIT_DEPTH', 6n * U)] }), { waiting: [wait('DECIDE_WAIT_GAS', 4n * U)] }), after: '9.00 USDC waits until moving it is worth the gas. Next check at 12:53.' },
  { name: 'Monad: fees come before its waits, as on Base: 3.00 held, a gas wait of 3.00 and 0.66 of fees', f: withPeer(twoNetworks(80n * U, 0n, 3n * U, {}), { waiting: [wait('DECIDE_WAIT_GAS', 3n * U, 'pool:WMON/USDC/3000')], savingsWait: { pendingUsdc: '660000', floorUsdc: U.toString() } }), after: 'Your money is working. 2.34 USDC waits until moving it is worth the gas. Next check at 12:53.', note: ['0.66 USDC of collected fees waits to reach 1.00 USDC, then goes to savings.'] },
  { name: 'two pools waiting, one on each network: one sentence for both', f: withPeer(twoNetworks(60n * U, 40n * U, 10n * U, { waiting: [wait('DECIDE_WAIT_DEPTH', 40n * U)] }), { waiting: [wait('DECIDE_ENTRY_PAUSED_FALL', 10n * U, 'pool:USDC/WMON/3000')] }), after: "50.00 USDC waits in 2 pools because some can't take more right now, and some are falling fast. Next check at 12:53." },
  { name: 'both networks under their minimum (0.40 on Base, 0.50 on Monad): each line names its network', f: withPeer(twoNetworks(80n * U, 400_000n, 500_000n, { ...vm }), { vaultMinUsdc: U.toString() }), after: 'Your money is working. 0.50 USDC waits to reach the 1.00 minimum. Next check at 12:53.', note: ['Idle 0.40 USDC on Base waits to reach the 1.00 USDC minimum.', 'Idle 0.50 USDC on Monad waits to reach the 1.00 USDC minimum.'] },
  // otto/mamoru#659, round 2: a Base-only account reads as it did.
  { name: 'waits taken by reason in the order the reasons appear: gas 5.00, depth 6.00, gas 4.00 with 10.00 idle', f: account(80n * U, 10n * U, { waiting: [wait('DECIDE_WAIT_GAS', 5n * U), wait('DECIDE_WAIT_DEPTH', 6n * U), { ...wait('DECIDE_WAIT_GAS', 4n * U), bucket: 'c' }] }), after: '9.00 USDC waits until moving it is worth the gas. Next check at 12:53.' },
  { name: 'gas 4.00, depth 8.00, gas 3.00 with 10.00 idle: gas 7.00 wins over depth 3.00', f: account(80n * U, 10n * U, { waiting: [wait('DECIDE_WAIT_GAS', 4n * U), wait('DECIDE_WAIT_DEPTH', 8n * U), { ...wait('DECIDE_WAIT_GAS', 3n * U), bucket: 'c' }] }), after: '7.00 USDC waits until moving it is worth the gas. Next check at 12:53.' },
  { name: 'a tie of gas and rejoin (5.00 each): the wait is named, as before', f: account(80n * U, 10n * U, { waiting: [wait('DECIDE_WAIT_GAS', 5n * U)] }), rejoin: 'pool:USDC/USDT/100', after: '5.00 USDC waits until moving it is worth the gas. Next check at 12:53.' },
  { name: 'a pool that got no money is not counted in "in N pools": 5.00 idle, depth waits of 5.00 and 3.00', f: account(80n * U, 5n * U, { waiting: [wait('DECIDE_WAIT_DEPTH', 5n * U), wait('DECIDE_WAIT_DEPTH', 3n * U, 'pool:USDC/cbBTC/500')] }), after: "5.00 USDC waits because USDC/USDT can't take more right now. Next check at 12:53." },
  { name: 'Monad: 5.00 there, all of it over the limit, and 0.66 of fees: the limit only, the fees are not named twice', f: { ...withPeer(twoNetworks(80n * U, 0n, 5n * U, {}), { savingsWait: { pendingUsdc: '660000', floorUsdc: U.toString() } }), ...over(5n * U, 90n * U) }, after: '5.00 USDC above your 90 USDC limit stays idle.', note: ['5.00 USDC above your 90 USDC limit stays idle.'], notNote: ['collected fees'] },
  { name: 'Monad: its operator cannot be read: no reason of Monad, on the line or in the note', f: { ...withPeer(twoNetworks(80n * U, 0n, 400_000n, {}), { vaultMinUsdc: U.toString() }), ...over(0n, 90n * U, { peerUnavailable: true }) }, after: "No new moves for now: can't read your balance on the other network. Retrying shortly.", notNote: ['reach the 1.00'] },
  // otto/mamoru#659, round 3.
  { name: 'Monad: 0.66 there, all of it over the limit, 0.66 of fees and a 1.00 minimum: the limit only, nothing twice', f: { ...withPeer(twoNetworks(80n * U, 0n, 660_000n, {}), { savingsWait: { pendingUsdc: '660000', floorUsdc: U.toString() }, vaultMinUsdc: U.toString() }), ...over(660_000n, 90n * U) }, after: '0.66 USDC above your 90 USDC limit stays idle.', note: ['0.66 USDC above your 90 USDC limit stays idle.'], notNote: ['collected fees', 'reach the 1.00'] },
  { name: 'pools in one list: depth 5.00 and 3.00 and a fall of 4.00 that gets nothing (8.00 idle): "2 pools" and a reason that is theirs', f: account(80n * U, 8n * U, { waiting: [wait('DECIDE_WAIT_DEPTH', 5n * U), wait('DECIDE_WAIT_DEPTH', 3n * U, 'pool:USDC/cbBTC/500'), wait('DECIDE_ENTRY_PAUSED_FALL', 4n * U, 'pool:WETH/USDC/3000')] }), after: "8.00 USDC waits in 2 pools because they can't take more right now. Next check at 12:53." },
  { name: 'Monad: fees with a zero minimum take nothing', f: withPeer(twoNetworks(80n * U, 0n, 5n * U, {}), { savingsWait: { pendingUsdc: '660000', floorUsdc: '0' } }), after: '5.00 USDC is not placed yet. Next check at 12:53.', notNote: ['collected fees'] },
  { name: 'cbBTC outside a position in a view with no idle list', f: { ...account(80n * U, 0n), idle: undefined, cbbtc: '1000' }, after: null },
  { name: 'no next check, only the last one', f: account(95n * U, 5n * U, { nextReviewAt: null, reviewedAt: new Date(2026, 11, 30, 12, 5).toISOString() }), after: 'Your money is working. 5.00 USDC is not placed yet. Checked at 12:05.' },
]
