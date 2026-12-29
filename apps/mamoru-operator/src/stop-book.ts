// otto/mamoru#553 (spec 021 SP-06, SP-07): the high of an account under the automatic stop, kept while the stop is on for it
// and no longer. The rule itself is `stopStep` in @mamoru/decide, which the Lab runs too; here is what only the operator
// knows: what came into the account and went out of it since the last read, and whether what the file says can be believed.
//
// The high and the block it was read at are written together, so a restart counts the same money from the same block.

import { stopHighAt, stopShareAt, stopStep, type StopState } from '@mamoru/decide'
import { type PolicyVersion, preferenceTotal, type Stop } from '@mamoru/policy'
import type { Registry } from '@mamoru/registry'
import { done, unreadOwner } from './hold-book.ts'
import { savingsOf, type VaultRead } from './savings.ts'
import type { StoredOp } from './state.ts'

export type StopBook = {
  /** The Safe it was read on, lower case. */
  safe: string
  /** Raw USDC, and when it was made (chain time, s). */
  high: string
  since: number
  averages?: StopState['averages']
  under?: true
  /** The block of the last read: money in or out is counted from the next one on. */
  mark: number
  /** The chain time of that block (s). */
  time: number
  /** What harvests had put in savings by then (raw USDC, everything ever): it left the part the policy manages. */
  saved: string
  /** The wall clock of the last read (ms). */
  at: number
  /** The high the stop measured from at the last read (under `decayDays` it comes down between two of them), and its share since when. */
  from: string
  share: { bps: number; since: number }
  /** The last time the high kept could not be believed and started again (chain time, s). */
  restarted?: { at: number; why: string }
}

/** One review as the book sees it. Amounts raw USDC; `value`: `stopValueOf` at `block`. */
export type StopNow = {
  safe: string
  block: number
  now: number
  value: bigint
  ups: Record<string, number>
  saved: bigint
  ops: readonly StoredOp[]
  /** USDC sent to the Safe and minted on it, final or still arriving, read up to `block`. */
  arrived: readonly { txHash: string; logIndex: number; block: string; amountUsdc: string }[]
  /** The first block the look for `arrived` vouches for (`FlowCover`): after more than a day without one it skips to this. */
  lookedFrom?: number
  vaults: readonly VaultRead[]
  /** ms */
  wall: number
}

/** Everything the harvests ever put in savings, by `atBlock`. A receipt read late counts when it is read, as in the savings books. */
export const savedBy = (ops: readonly StoredOp[], registry: Registry, atBlock: number): bigint => savingsOf(ops.filter((o) => o.opId.startsWith('eng-') && o.savingsIn), registry, { atBlock }).pending

const isWithdrawal = (o: StoredOp) => o.opId.startsWith('own-') && o.kind === 'transfer'

/** What a withdrawal took off the part the policy manages: what it sent and its fee, less what came off savings (SAV-R5). */
function takenBy(o: StoredOp, vaults: readonly VaultRead[]): bigint {
  const total = BigInt(o.amountUsdc ?? '0') + BigInt(o.feeUsdc ?? '0')
  // The savings books take nothing for one that was settled failed first.
  if (!o.savingsOut || o.state !== 'confirmed') return total
  let savings = BigInt(o.savingsOut.pending)
  for (const [name, shares] of Object.entries(o.savingsOut.shares)) {
    const v = vaults.find((x) => x.name === name)
    if (v && v.shares > 0n) savings += (BigInt(shares) * v.assets) / v.shares
  }
  return savings < total ? total - savings : 0n
}

/** What came into the part the policy manages less what left it, from the block after the last read to this one, each thing once. */
export function flowSince(book: Pick<StopBook, 'mark' | 'saved'>, r: Pick<StopNow, 'block' | 'saved' | 'ops' | 'arrived' | 'vaults'>): bigint {
  const own = new Set(r.ops.flatMap((o) => (o.txHash ? [o.txHash.toLowerCase()] : [])))
  const counted = new Set<string>()
  const since = (block: number) => block > book.mark && block <= r.block
  let flow = 0n
  for (const d of r.arrived) {
    const id = `${d.txHash.toLowerCase()}:${d.logIndex}`
    if (!since(Number(d.block)) || own.has(d.txHash.toLowerCase()) || counted.has(id)) continue
    counted.add(id)
    flow += BigInt(d.amountUsdc)
  }
  for (const o of r.ops) if (isWithdrawal(o) && done(o) && since(o.block)) flow -= takenBy(o, r.vaults)
  const saved = r.saved - BigInt(book.saved)
  return saved > 0n ? flow - saved : flow
}

const whole = (v: unknown): v is string => typeof v === 'string' && /^\d{1,30}$/.test(v)
const averagesOk = (v: unknown): boolean =>
  v === undefined || (!!v && typeof v === 'object' && !Array.isArray(v) && Object.values(v).every((a) => !!a && typeof a === 'object' && [a.tick, a.from, a.at].every(Number.isFinite)))

/** Every number of a stored book can be read. */
export function readableStopBook(book: unknown): book is StopBook {
  const b = book as Partial<StopBook> | null | undefined
  return (
    !!b && typeof b === 'object' && typeof b.safe === 'string' && whole(b.high) && whole(b.saved) && whole(b.from) && Number.isSafeInteger(b.since) && Number.isSafeInteger(b.mark) && Number.isSafeInteger(b.time) && Number.isFinite(b.at) &&
    !!b.share && Number.isInteger(b.share.bps) && Number.isSafeInteger(b.share.since) && averagesOk(b.averages)
  )
}

/** A block this much older than the last one read is not a provider that lags: the book is from another chain state. */
const BEHIND_SECONDS = 86_400
/** A block under the last one read: of a provider that lags, or (much older, or newer with a lower number) of another chain state. */
const behind = (book: Pick<StopBook, 'mark' | 'time'>, r: Pick<StopNow, 'block' | 'now'>): 'lags' | 'other' | null =>
  r.block >= book.mark ? null : r.now <= book.time && book.time - r.now <= BEHIND_SECONDS ? 'lags' : 'other'

/**
 * Whether a high could be this one's: the pools going to nothing leave the Stable bucket's weight, less the two bands it
 * may be short by. An account under that lost money no price took: what left it, or the high, is not what the file says.
 */
function possible(high: bigint, value: bigint, policy: PolicyVersion): boolean {
  const total = preferenceTotal(policy)
  const stable = policy.buckets.reduce((s, b) => s + (b.id === 'stables' ? b.preference : 0), 0)
  return value * BigInt(total) >= high * BigInt(Math.max(0, Math.floor(stable - total / 10)))
}

/**
 * SP-06: the book after this review. One that is missing, cannot be read or cannot be this account's starts again from the
 * current value, so it never sells for a fall nobody saw; `started` says why. Null: this read says nothing (an older block
 * than the last, or an account that is empty and nobody emptied), and the book stays as it is.
 */
export function nextStopBook(kept: unknown, r: StopNow, policy: PolicyVersion, stop: Stop): { book: StopBook; high: bigint; started?: string } | null {
  const book = readableStopBook(kept) ? kept : null
  const known = (): { state: StopState } | { why: string } => {
    if (kept === undefined || kept === null) return { why: 'there was none' }
    if (!book) return { why: 'the one kept cannot be read' }
    if (book.safe !== r.safe) return { why: 'the one kept is of another Safe' }
    if (behind(book, r) === 'other' || book.since > r.now + BEHIND_SECONDS) return { why: 'the one kept is from the future' }
    if (r.lookedFrom !== undefined && r.lookedFrom > book.mark + 1) return { why: 'blocks since the last read were never looked at for deposits' }
    // Its outcome was never read and is not looked for any more: what it took, if anything, is not known.
    if (r.ops.some((o) => isWithdrawal(o) && unreadOwner(o) && (Date.parse(o.updatedAt) || 0) > book.at)) return { why: 'a withdrawal since the last read has no known outcome' }
    const prev: StopState = { high: BigInt(book.high), since: book.since, ...(book.averages ? { averages: book.averages } : {}), ...(book.under ? { under: true } : {}) }
    const state = stopStep(prev, { now: r.now, value: r.value, flow: flowSince(book, r), ups: r.ups }, stop)
    return possible(state.high, r.value, policy) ? { state } : { why: 'the one kept is out of all proportion to what the account holds' }
  }
  if (book && book.safe === r.safe) {
    if (behind(book, r) === 'lags') return null
    if (r.value === 0n && BigInt(book.high) > 0n && flowSince(book, r) >= 0n) return null
  }
  const found = known()
  const state = 'state' in found ? found.state : stopStep(null, { now: r.now, value: r.value, flow: 0n, ups: r.ups }, stop)
  const high = stopHighAt(state, r.now, r.value, stop)
  const bps = stopShareAt(r.value, high, policy, stop)
  const why = 'why' in found ? found.why : undefined
  // The first one an account has is a start, not a doubt.
  const restarted = why !== undefined && kept !== undefined && kept !== null ? { at: r.now, why } : book?.restarted
  return {
    high,
    ...(why !== undefined ? { started: why } : {}),
    book: {
      safe: r.safe,
      high: state.high.toString(),
      since: state.since,
      ...(state.averages ? { averages: state.averages } : {}),
      ...(state.under ? { under: true as const } : {}),
      mark: r.block,
      time: r.now,
      saved: r.saved.toString(),
      at: r.wall,
      from: high.toString(),
      share: book && why === undefined && book.share.bps === bps ? book.share : { bps, since: r.now },
      ...(restarted ? { restarted } : {}),
    },
  }
}

/** SP-09, GET /metrics: the stop of an account. Whole USDC, ISO times. Null amounts: on, and no review has read them yet. */
export type StopReport = {
  floorBps: number
  multiplier: number
  reentry: Stop['reentry']
  highUsdc: number | null
  floorUsdc: number | null
  /** The part of the volatile weight in force (10000: all of it), and since when. */
  shareBps: number | null
  since: string | null
  restarted?: { at: string; why: string }
  /** The stop neither sells nor lets anything be bought: what it could not read, and since when. */
  unread?: { why: string; since: string }
}

export function stopReportOf(stop: Stop, kept: unknown, unread?: { why: string; since: number }): StopReport {
  const book = readableStopBook(kept) ? kept : null
  const usdc = (raw: bigint) => Number(raw / 10_000n) / 100
  const iso = (s: number) => new Date(s * 1000).toISOString()
  return {
    floorBps: stop.floorBps,
    multiplier: stop.multiplier,
    reentry: stop.reentry,
    highUsdc: book ? usdc(BigInt(book.from)) : null,
    floorUsdc: book ? usdc((BigInt(book.from) * BigInt(stop.floorBps)) / 10_000n) : null,
    shareBps: book?.share.bps ?? null,
    since: book ? iso(book.share.since) : null,
    ...(book?.restarted ? { restarted: { at: iso(book.restarted.at), why: book.restarted.why } } : {}),
    ...(unread ? { unread: { why: unread.why, since: new Date(unread.since).toISOString() } } : {}),
  }
}
