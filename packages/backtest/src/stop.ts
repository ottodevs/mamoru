// otto/mamoru#553 (spec 023): what a run records of its automatic stop, read by read, so "it never reached its floor" is
// measured and not inferred from the positions.
import { stopHighAt, type StopState, type StopValue } from '@mamoru/decide'
import type { Stop } from '@mamoru/policy'

/** One move of the share. Raw savings units; `time` unix s. */
export type StopChange = { time: number; shareBps: number; high: bigint; floor: bigint; value: bigint; volatile: bigint }

export type StopTrack = {
  reads: number
  /** Reviews whose account value could not be read. */
  unread: number
  /** Every move of the share, the start included. */
  changes: StopChange[]
  /** Times the high started again under itself: the way back in. */
  restarts: number
  /** When each high was made, unix s. */
  highs: number[]
  minShareBps: number
  /** The nearest the account came to its floor: (value - floor) / high, bps; under 0 it went through it. */
  nearestBps: number
  /** The deepest fall from the high the stop measures from, at the TWAP, bps. A deposit or a withdrawal is no fall. */
  fallBps: number
  /** The most the pools held over multiplier x (value - floor) at a read, before anything was sold for it: bps of the account. */
  overLimitBps: number
  /** Reads with a sale on, and the most of them in a row: one operation a read, so also how long the longest sale took. */
  selling: number
  longestSale: number
  /** The sale in hand, in reads. */
  sale: number
  /** Reads with the share at 0. */
  atZero: number
  /** Each time the share went to 0: when, when nothing was left in the pools, and when it left 0. */
  zeros: { time: number; emptied: number | null; back: number | null }[]
}

export const newStopTrack = (): StopTrack => ({ reads: 0, unread: 0, changes: [], restarts: 0, highs: [], minShareBps: 10_000, nearestBps: 10_000, fallBps: 0, overLimitBps: 0, selling: 0, longestSale: 0, sale: 0, atZero: 0, zeros: [] })

const bps = (n: bigint, of: bigint) => (of === 0n ? 0 : Number((n * 10_000n) / of))

/** Counts one read: the account as it was read, the state after it, and the one before. */
export function trackStop(t: StopTrack, r: StopValue, now: number, before: StopState | null, state: StopState, stop: Stop): void {
  if (r.value === 0n) return
  const high = stopHighAt(state, now, r.value, stop)
  const floor = (high * BigInt(stop.floorBps)) / 10_000n
  const room = r.value > floor ? r.value - floor : 0n
  t.reads++
  t.minShareBps = Math.min(t.minShareBps, state.share)
  t.nearestBps = Math.min(t.nearestBps, bps(r.value - floor, high))
  t.fallBps = Math.max(t.fallBps, bps(high - r.value, high))
  t.overLimitBps = Math.max(t.overLimitBps, bps(r.volatile - room * BigInt(stop.multiplier), r.value))
  t.sale = state.selling ? t.sale + 1 : 0
  if (state.selling) t.selling++
  t.longestSale = Math.max(t.longestSale, t.sale)
  if (before && state.since !== before.since && r.value < before.high) t.restarts++
  if (state.since !== before?.since) t.highs.push(state.since)
  if (state.share !== before?.share) t.changes.push({ time: now, shareBps: state.share, high, floor, value: r.value, volatile: r.volatile })
  const zero = t.zeros.at(-1)
  if (state.share === 0) {
    t.atZero++
    const at = zero && zero.back === null ? zero : { time: now, emptied: null, back: null }
    if (at !== zero) t.zeros.push(at)
    // What a sale leaves under its own cost is not in the pools any more.
    if (at.emptied === null && r.volatile * 1_000n <= r.value) at.emptied = now
  } else if (zero && zero.back === null) zero.back = now
}
