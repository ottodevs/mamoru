import type { FundingView, OpView } from '@mamoru/domain'
import { DUST_USDC, moneyTotal, wholeMoney } from './money.ts'
import { TERMINAL } from './ops.ts'

/**
 * otto/mamoru#521: when a signed-in account counts as empty, and which kind of empty.
 *
 * - `never`: nothing was ever deposited. Portfolio opens on the deposit card.
 * - `withdrawn`: the account had money and all of it was taken out. The same card, and History keeps its rows.
 * - `null`: not empty, or not known to be. Anything uncertain lands here, so the dashboard shows as it always did:
 *   no live read, a reading from the chain alone, a money map that missed a chain, the Monad sleeve not read yet, the
 *   history not loaded yet, and every kind of money in flight (a transfer between networks, a bridge, an engine step,
 *   an owner operation on its way, a deposit row still arriving, money seen on another network).
 */
export type EmptyAccount = 'never' | 'withdrawn' | null

export type EmptyInputs = {
  /** The live funding read; undefined while there is none. */
  f: FundingView | undefined
  /** The read is live and complete enough to say "zero": not down, not a past reading, not a chain-only read. */
  live: boolean
  /** cbBTC price, for the totals. */
  price: bigint | null
  /** The Monad sleeve: 0n when there is none or it is known empty (the map's fresh Monad chain, or its own last good read), more when it holds or moves money, null when not known. */
  otherChainsUsdc: bigint | null
  /** The account's history; null while it loads. */
  ops: readonly OpView[] | null
  /** USDC or ETH seen at the account's address on another network, or a move from there on its way. */
  elsewhere: boolean
}

/** An op the owner or the engine still has on its way. An owner prepare never signed is not one (as Home's poll). */
export function opOnItsWay(o: OpView): boolean {
  return !TERMINAL.has(o.state) && !(o.state === 'proposed' && o.code !== 'ARMED' && !o.txHash)
}

/** Money ever went through the account: a deposit, a withdrawal or an engine move that confirmed. */
function hadMoney(ops: readonly OpView[]): boolean {
  return ops.some((o) => o.kind === 'deposit' || (o.state === 'confirmed' && (o.kind === 'transfer' || o.kind === 'enter' || o.kind === 'reduce' || o.kind === 'exit')))
}

export function emptyAccount(i: EmptyInputs): EmptyAccount {
  const { f } = i
  if (!f || !i.live || f.source === 'chain' || i.ops === null || i.elsewhere) return null
  // `complete` stays true for a chain kept at its last value after a failed read (`stale`): zero there is not known.
  // A vault (or the peer chain) that could not be valued is left out of the total: a balance not known, never a zero.
  if (f.exposure?.vaultUnavailable || f.exposure?.peerUnavailable) return null
  if (f.money && (!f.money.complete || f.money.chains.some((c) => c.read.stale || c.read.at === null))) return null
  // The Monad sleeve, as the caller read it (0n when there is none, or when the map's fresh Monad chain covers it).
  if (i.otherChainsUsdc === null || i.otherChainsUsdc > 0n) return null
  // In flight, whatever the balances say.
  if ((f.money?.inFlight ?? []).length > 0 || f.progress || f.engine?.placing || i.ops.some(opOnItsWay)) return null
  const whole = wholeMoney(f, i.price)
  if (whole.f.positions.length > 0 || whole.s.idleTokens.length > 0) return null
  if (moneyTotal(f, i.price) >= DUST_USDC || BigInt(f.cbbtc) > 0n) return null
  return hadMoney(i.ops) ? 'withdrawn' : 'never'
}

/**
 * otto/mamoru#521 (Ot, 4 Dec): Withdraw has nothing to act on, so it is not offered at all (hidden, never disabled).
 * The same test as `emptyAccount`, without the history and the other networks: money there is not what Withdraw takes
 * from this account, and a deposit or an operation still on its way leaves nothing to withdraw yet. Anything not known
 * (no live read, a chain-only read, a chain or vault not read, the Monad sleeve not read) keeps Withdraw.
 * Independent of the /ops flag deposit_first_empty: this is a fix of existing behaviour.
 */
export function nothingToWithdraw(i: Pick<EmptyInputs, 'f' | 'live' | 'price' | 'otherChainsUsdc'>): boolean {
  return emptyAccount({ ...i, ops: [], elsewhere: false }) !== null
}
