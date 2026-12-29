// otto/mamoru#553 (spec 021 SP-06, SP-07): what the operator keeps of an account whose automatic stop is on. The rule itself is
// `stopStep` in @mamoru/decide, which the Lab runs too. Here is what only the operator knows: the money that came in and went
// out, each movement once, and whether a read can be believed.
//
// A read is believed only when it adds up: the last read, plus what is known to have moved, plus or minus what the prices can
// have done to what the pools held. One that does not is not a price: nothing is sold or bought on it (`doubt`).

import { DEFAULT_MIN_ENTRY, stopHighAt, stopStep, type PoolHeld, type StopState, type StopValue } from '@mamoru/decide'
import type { PolicyVersion, Stop, StopOff } from '@mamoru/policy'
import type { Registry } from '@mamoru/registry'
import { done } from './hold-book.ts'
import { savingsOf } from './savings.ts'
import type { StoredOp } from './state.ts'
import { needsFacts } from './yield-receipts.ts'

/** USDC sent to the Safe or minted on it, one log. */
export type Arrival = { txHash: string; logIndex: number; block: string; amountUsdc: string }

export type StopBook = {
  /** The Safe it was read on, lower case. */
  safe: string
  /** Raw USDC, and when it was made (chain time, s). */
  high: string
  since: number
  averages?: StopState['averages']
  under?: true
  selling?: true
  /** The part of the volatile weight in force, and since when (chain time, s). */
  share: { bps: number; since: number }
  /** The high the stop measured from at the last read (under `decayDays` it comes down between two of them). */
  from: string
  /** What moved up to this block is in `high` already, whenever it becomes known. */
  closed: number
  /** Arrivals counted that a reorg may still drop, by transaction (raw USDC). */
  ins: Record<string, string>
  /** Withdrawals counted since `closed`, by op id. */
  outs: string[]
  /** The last read that added up: its block and chain time, raw USDC, what each pool held at which price, and what harvests had put in savings by then. */
  last: { block: number; time: number; value: string; pools: Record<string, { held: string; up: number }>; saved: string }
  /** Since when (chain time, s) the reads do not add up. `last` stays at the one that did. */
  doubt?: { since: number; why: string }
}

/** What an account keeps while its stop is on. */
export type StopAccount = {
  /** When its first book was made (ISO). Apart from the book, so one that is gone is not taken for a first start (SP-06). */
  on?: string
  book?: StopBook
  /** Every arrival the look for deposits found that no read has counted yet: the lists of the account have a cap, this has none. */
  came?: Arrival[]
  /** The high cannot be known any more: nothing is bought or sold until somebody sets a later `rearmAt`. `at`: chain time, s. */
  lost?: { at: number; why: string }
  /** The last reviews could not tell where the stop stands: why, since when (ms), and when it was told (ms). */
  unread?: { why: string; since: number; told?: number; falling?: number }
}

/** One review as the book sees it: `stopValueOf` at `block`, and what is known to have moved up to there. */
export type StopNow = StopValue & {
  safe: string
  block: number
  /** Chain time, s. */
  now: number
  saved: bigint
  ops: readonly StoredOp[]
  came: readonly Arrival[]
  arriving: readonly Arrival[]
  /** A withdrawal was sent and its outcome is not known: it may be what this read is short by. */
  moving: boolean
}

/** SP-07: a difference nothing explains by then is money that came in or went out (s). */
export const DOUBT_SECONDS = 3_600
/** A block this much older than the last one read is not a provider that lags: the book is from another chain state. */
const BEHIND_SECONDS = 86_400
/** What a read may differ by with nothing to explain it: 1 % of the account for the costs of an operation, fees and interest, and the smallest entry. */
const slackOf = (value: bigint) => value / 100n + DEFAULT_MIN_ENTRY

/** Everything the harvests ever put in savings, by `atBlock`. A receipt read late counts when it is read, as in the savings books. */
export const savedBy = (ops: readonly StoredOp[], registry: Registry, atBlock: number): bigint => savingsOf(ops.filter((o) => o.opId.startsWith('eng-') && o.savingsIn), registry, { atBlock }).pending

const isWithdrawal = (o: StoredOp) => o.opId.startsWith('own-') && o.kind === 'transfer'
const min = (a: bigint, b: bigint) => (a < b ? a : b)

/**
 * What a withdrawal took off the part the policy manages: what it sent and its fee, less what it redeemed of the savings
 * (SAV-R5) as its own receipt says. Null: that receipt is not read yet.
 */
export function takenBy(o: StoredOp): bigint | null {
  const total = BigInt(o.amountUsdc ?? '0') + BigInt(o.feeUsdc ?? '0')
  // The savings books take nothing for one that was settled failed first.
  if (!o.savingsOut || o.state !== 'confirmed') return total
  let savings = BigInt(o.savingsOut.pending)
  const tagged = Object.entries(o.savingsOut.shares).filter(([, s]) => BigInt(s) > 0n)
  if (tagged.length && needsFacts(o)) return null
  for (const [vault, s] of tagged) {
    const flows = (o.facts?.vaultFlows ?? []).filter((f) => f.vault === vault && f.kind === 'withdraw')
    const shares = flows.reduce((n, f) => n + BigInt(f.shares), 0n)
    // More than the savings came out of that vault: the rest is of the Stable bucket.
    if (shares > 0n) savings += (flows.reduce((n, f) => n + BigInt(f.assets), 0n) * min(BigInt(s), shares)) / shares
  }
  return savings < total ? total - savings : 0n
}

/** What moved since the last read, in the order of the chain; what to keep of it; and the withdrawals whose receipt is missing. */
export function movesSince(book: Pick<StopBook, 'closed' | 'ins' | 'outs' | 'last'>, r: Pick<StopNow, 'block' | 'saved' | 'ops' | 'came' | 'arriving'>): { flows: bigint[]; ins: StopBook['ins']; outs: string[]; unread: boolean } {
  const own = new Set(r.ops.flatMap((o) => (o.txHash ? [o.txHash.toLowerCase()] : [])))
  const logs = new Set<string>()
  const byTx = new Map<string, { block: number; amount: bigint; final: boolean }>()
  for (const [rows, final] of [[r.came, true], [r.arriving, false]] as const) {
    for (const a of rows) {
      const tx = a.txHash.toLowerCase()
      const id = `${tx}:${a.logIndex}`
      if (Number(a.block) > r.block || own.has(tx) || logs.has(id)) continue
      logs.add(id)
      byTx.set(tx, { block: Number(a.block), amount: (byTx.get(tx)?.amount ?? 0n) + BigInt(a.amountUsdc), final })
    }
  }
  const moves: { block: number; amount: bigint }[] = []
  // A reorg dropped it, or it turned out to be the account's own operation.
  for (const [tx, amount] of Object.entries(book.ins)) if (!byTx.has(tx)) moves.push({ block: -1, amount: -BigInt(amount) })
  const ins: StopBook['ins'] = {}
  for (const [tx, a] of byTx) {
    const counted = Object.hasOwn(book.ins, tx) ? BigInt(book.ins[tx]!) : a.block <= book.closed ? a.amount : 0n
    if (a.amount !== counted) moves.push({ block: a.block, amount: a.amount - counted })
    if (!a.final) ins[tx] = a.amount.toString()
  }
  let unread = false
  const outs = [...book.outs]
  for (const o of r.ops) {
    if (!isWithdrawal(o) || !done(o) || o.block > r.block || o.block <= book.closed || book.outs.includes(o.opId)) continue
    const taken = takenBy(o)
    if (taken === null) unread = true
    outs.push(o.opId)
    // Without its receipt, all of it.
    moves.push({ block: o.block, amount: -(taken ?? BigInt(o.amountUsdc ?? '0') + BigInt(o.feeUsdc ?? '0')) })
  }
  // In one block, what came in first: money that was there is not a new start.
  const flows = moves.sort((a, b) => a.block - b.block || (a.amount < b.amount ? 1 : a.amount > b.amount ? -1 : 0)).map((m) => m.amount)
  const saved = r.saved - BigInt(book.last.saved)
  return { flows: saved > 0n ? [...flows, -saved] : flows, ins, outs, unread }
}

/**
 * SP-07: what a read holds over or under anything the known movements and the prices explain, 0 when they do. What a pool
 * holds loses at most the fall of its token and gains at most its rise (a range only does less), whether it was held at the
 * last read or bought since.
 */
export function unexplained(last: StopBook['last'], r: { value: bigint; pools: Readonly<Record<string, { held: bigint | string; up: number }>> }, flow: bigint): bigint {
  const value = BigInt(last.value)
  let fall = 0
  let rise = 0
  for (const [name, was] of Object.entries(last.pools)) {
    const is = r.pools[name]
    if (!is) continue
    const p = 1.0001 ** (is.up - was.up)
    if (p < 1) fall += Math.max(Number(was.held) * (1 - p), Number(is.held) * (1 / p - 1))
    else rise += Math.max(Number(was.held) * (p - 1), Number(is.held) * (1 - 1 / p))
  }
  const [lo, hi] = [value + flow - BigInt(Math.ceil(fall)), value + flow + BigInt(Math.ceil(rise))]
  const slack = slackOf(value)
  return r.value < lo - slack ? r.value - lo : r.value > hi + slack ? r.value - hi : 0n
}

/** How much the pools are down by their prices since the last read that added up, bps of what the account had: what a stop that cannot read is not acting on. */
export function fallenSince(last: StopBook['last'], ups: Readonly<Record<string, number>>): number {
  const value = Number(last.value)
  if (!(value > 0)) return 0
  let lost = 0
  for (const [name, was] of Object.entries(last.pools)) if (ups[name] !== undefined && ups[name] < was.up) lost += Number(was.held) * (1 - 1.0001 ** (ups[name] - was.up))
  return Math.round((lost * 10_000) / value)
}

const whole = (v: unknown): v is string => typeof v === 'string' && /^\d{1,30}$/.test(v)
const natural = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0
const tick = (v: unknown): boolean => typeof v === 'number' && Math.abs(v) <= 887_272
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const every = (v: unknown, ok: (x: Record<string, unknown>) => boolean): boolean => record(v) && Object.values(v).every((x) => record(x) && ok(x))

/** Every field of a stored book is one a review could have written. */
export function readableStopBook(book: unknown): book is StopBook {
  if (!record(book)) return false
  const { share, last, doubt } = book
  return (
    typeof book.safe === 'string' && whole(book.high) && whole(book.from) && natural(book.since) && natural(book.closed) &&
    record(share) && natural(share.bps) && share.bps <= 10_000 && natural(share.since) &&
    record(book.ins) && Object.values(book.ins).every(whole) && Array.isArray(book.outs) && book.outs.every((x) => typeof x === 'string') &&
    record(last) && natural(last.block) && natural(last.time) && whole(last.value) && whole(last.saved) && every(last.pools, (p) => whole(p.held) && tick(p.up)) &&
    (book.averages === undefined || every(book.averages, (a) => tick(a.tick) && natural(a.from) && natural(a.at))) &&
    (book.under === undefined || book.under === true) && (book.selling === undefined || book.selling === true) &&
    (doubt === undefined || (record(doubt) && natural(doubt.since) && typeof doubt.why === 'string'))
  )
}

/** Why the book of an account whose stop is on is not one to go on from, or null. A provider that lags is not (`older`). */
function lostWhy(rec: StopAccount, r: Pick<StopNow, 'safe' | 'block' | 'now'>): string | null {
  if (rec.book === undefined || rec.book === null) return 'its book is gone'
  if (!readableStopBook(rec.book)) return 'its book cannot be read'
  if (rec.book.safe !== r.safe) return 'its book is of another Safe'
  const { block, time } = rec.book.last
  if (rec.book.since > r.now + BEHIND_SECONDS || time > r.now + BEHIND_SECONDS || (r.block < block && r.now > time)) return 'its book is of another state of the chain'
  return null
}

export type StopRead = {
  next: StopAccount
  /** What `decide` acts on; null: not known, and `unread` says why. */
  stop: { shareBps: number; selling?: true } | null
  unread?: string
  /** What to tell ops of this review, and whether it is an alert. */
  said?: { alert: boolean; text: string }[]
  /** The file must have it before the next step. */
  save: boolean
}

const usd = (raw: bigint) => `${raw < 0n ? '-' : ''}${(Number(raw < 0n ? -raw : raw) / 1e6).toFixed(2)} USDC`

/**
 * SP-06, SP-07: the account after this review. The first one starts from the value there is. From then on only three things
 * make a high again: a new one, an account that was emptied, and the way back in (SP-08). A loss never does, whatever its size.
 */
export function nextStop(kept: StopAccount | undefined, r: StopNow, policy: PolicyVersion, stop: Stop, iso: string): StopRead {
  const write = (state: StopState, over: Pick<StopBook, 'closed' | 'ins' | 'outs'>, before?: StopBook): StopBook => ({
    safe: r.safe,
    high: state.high.toString(),
    since: state.since,
    ...(state.averages ? { averages: state.averages } : {}),
    ...(state.under ? { under: true as const } : {}),
    ...(state.selling ? { selling: true as const } : {}),
    share: before && before.share.bps === state.share ? before.share : { bps: state.share, since: r.now },
    from: stopHighAt(state, r.now, r.value, stop).toString(),
    ...over,
    last: { block: r.block, time: r.now, value: r.value.toString(), pools: Object.fromEntries(Object.entries(r.pools).map(([name, p]: [string, PoolHeld]) => [name, { held: p.held.toString(), up: p.up }])), saved: r.saved.toString() },
  })
  const acts = (state: StopState): StopRead['stop'] => ({ shareBps: state.share, ...(state.selling ? { selling: true as const } : {}) })
  const later = r.came.filter((a) => Number(a.block) > r.block)
  const start = (on: string, text: string, alert: boolean): StopRead => {
    const state = stopStep(null, { ...r, flows: [] }, policy, stop)
    const { ins } = movesSince({ closed: r.block, ins: {}, outs: [], last: { block: r.block, time: r.now, value: '0', pools: {}, saved: r.saved.toString() } }, r)
    return { next: { on, book: write(state, { closed: r.block, ins, outs: [] }), ...(later.length ? { came: later } : {}) }, stop: acts(state), said: [{ alert, text }], save: true }
  }
  if (!kept?.on) return start(iso, `starts: its high is the ${usd(r.value)} there are`, false)
  const why = kept.lost?.why ?? lostWhy(kept, r)
  if (why !== null) {
    const at = kept.lost?.at ?? r.now
    if (stop.rearmAt !== undefined && stop.rearmAt > at && r.now >= stop.rearmAt) return start(kept.on, `starts again at ${usd(r.value)}, because somebody asked for it after ${why}`, true)
    // What came in is in the value it starts from: kept until then, a stranger's dust would only fill the file.
    const { came: _c, ...rest } = kept
    const next: StopAccount = { ...rest, lost: { at, why }, ...(later.length ? { came: later } : {}) }
    return { next, stop: null, unread: `${why}, and nobody has started its high again`, save: !kept.lost, ...(kept.lost ? {} : { said: [{ alert: true, text: `has no high to measure from: ${why}. Nothing is bought or sold for it until a later stop.rearmAt starts it again` }] }) }
  }
  const book = kept.book!
  if (r.block < book.last.block) return { next: kept, stop: null, unread: 'this read is of an older block than the last one', save: false }

  const moved = movesSince(book, r)
  const flow = moved.flows.reduce((a, b) => a + b, 0n)
  const odd = unexplained(book.last, r, flow)
  // What it may have taken is not told from a fall by any price.
  const sent = r.moving && unexplained(book.last, { value: r.value, pools: book.last.pools }, flow) < 0n
  const doubted = moved.unread ? 'the receipt of a withdrawal of savings is not read yet' : sent ? 'a withdrawal is on its way' : odd !== 0n ? `${usd(odd < 0n ? -odd : odd)} ${odd < 0n ? 'less' : 'more'} than the last read, the known movements and the prices explain` : null
  const since = book.doubt?.since ?? r.now
  if (doubted !== null && r.now - since < DOUBT_SECONDS) {
    // Told when it starts; a receipt not read yet or a withdrawal on its way is not news.
    const said = book.doubt || moved.unread || sent ? {} : { said: [{ alert: true, text: `cannot tell where it stands: ${doubted}. Nothing is bought or sold for it; in ${DOUBT_SECONDS / 60} minutes it counts as money that moved` }] }
    return { next: { ...kept, book: { ...book, doubt: { since, why: doubted } } }, stop: null, unread: doubted, save: !book.doubt, ...said }
  }
  const flows = odd !== 0n ? [...moved.flows, odd] : moved.flows
  const prev: StopState = { high: BigInt(book.high), since: book.since, share: book.share.bps, ...(book.averages ? { averages: book.averages } : {}), ...(book.under ? { under: true } : {}), ...(book.selling ? { selling: true } : {}) }
  const state = stopStep(prev, { ...r, flows }, policy, stop)
  // A high made now, or a difference taken as money that moved, has everything up to this block in it.
  const settled = odd !== 0n || moved.unread
  const closed = state.since === r.now || settled ? r.block : book.closed
  const next = write(state, { closed, ins: moved.ins, outs: closed === r.block ? [] : moved.outs }, book)
  const { lost: _l, came: _c, ...rest } = kept
  return {
    next: { ...rest, book: next, ...(later.length ? { came: later } : {}) },
    stop: acts(state),
    ...(settled ? { said: [{ alert: true, text: `reads again: nothing explained it in ${DOUBT_SECONDS / 60} minutes, so ${odd === 0n ? 'that withdrawal counts whole, savings or not' : `${usd(odd < 0n ? -odd : odd)} count as money ${odd < 0n ? 'taken out' : 'put in'}`}; its high is ${usd(state.high)}` }] } : {}),
    save: doubted !== null || !!book.doubt || flows.length > 0 || state.share !== book.share.bps || !!state.selling !== !!book.selling || Object.keys(moved.ins).length !== Object.keys(book.ins).length,
  }
}

/** SP-09, GET /metrics: the stop of an account. Whole USDC, ISO times. Null amounts: on, and no review has read them yet. */
export type StopReport =
  | { off: StopOff | 'unknown' }
  | {
      off: null
      floorBps: number
      multiplier: number
      reentry: Stop['reentry']
      highUsdc: number | null
      /** When that high was made. */
      highSince: string | null
      floorUsdc: number | null
      /** The part of the volatile weight in force (10000: all of it), and since when. */
      shareBps: number | null
      since: string | null
      /** The stop neither sells nor lets anything be bought: what it could not read, and since when. `lost`: until somebody starts it again. */
      unread?: { why: string; since: string; lost?: true }
    }

export function stopReportOf(stop: Stop, kept: StopAccount | undefined): StopReport {
  const book = readableStopBook(kept?.book) ? kept.book : null
  const usdc = (raw: bigint) => Number(raw / 10_000n) / 100
  const iso = (s: number) => new Date(s * 1000).toISOString()
  const unread = kept?.unread
  return {
    off: null,
    floorBps: stop.floorBps,
    multiplier: stop.multiplier,
    reentry: stop.reentry,
    highUsdc: book ? usdc(BigInt(book.from)) : null,
    highSince: book ? iso(book.since) : null,
    floorUsdc: book ? usdc((BigInt(book.from) * BigInt(stop.floorBps)) / 10_000n) : null,
    shareBps: book?.share.bps ?? null,
    since: book ? iso(book.share.since) : null,
    ...(unread ? { unread: { why: unread.why, since: new Date(unread.since).toISOString(), ...(kept?.lost ? { lost: true as const } : {}) } } : {}),
  }
}
