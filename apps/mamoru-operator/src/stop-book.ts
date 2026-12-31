// otto/mamoru#553, #649 (spec 023 SP-06, SP-07): what the operator keeps of an account whose automatic stop is on, from one read to
// the next. The rule itself is `stopStep` in @mamoru/decide, which the Lab runs too. Here is what the Lab is told and nobody tells
// the operator: how much of a change is the prices, and how much is money that moved.
//
// The account says it. The book keeps what it held at the last read and at which prices, so the next one can work out what the
// prices alone did to it (`flowSince`). Less than that is money that went out, more is money that came in. Nobody is asked who
// moved it, when or in which block: every answer to that can be late, missing or taken back.

import { DEFAULT_MIN_ENTRY, isVolatile, stopActs, stopHighAt, stopPricesOf, stopStep, stopValueOf, stopWorthAt, type Observation, type StopPrices, type StopState } from '@mamoru/decide'
import { stopErrors, type PolicyVersion, type Stop, type StopOff } from '@mamoru/policy'
import type { Registry } from '@mamoru/registry'
import { done, movedSince, unsettledOps } from './hold-book.ts'
import { savingsOf } from './savings.ts'
import type { StoredOp } from './state.ts'

/** What an account held of all the stop values (raw units; `vaults`: their assets). */
export type StopHoldings = {
  balances: Record<string, string>
  vaults: Record<string, string>
  positions: { pool: string; ticks: [number, number]; liquidity: string; owed: [string, string]; managed: boolean }[]
}

export type StopBook = {
  /** The Safe it was read on, lower case. */
  safe: string
  /** Raw USDC, and when it was made (chain time, s). */
  high: string
  since: number
  averages?: StopState['averages']
  under?: true
  selling?: true
  over?: true
  zeros?: 1 | 2
  /** The part of the volatile weight in force, and since when (chain time, s). */
  share: { bps: number; since: number }
  /** The high the stop measured from at the last read (under `decayDays` it comes down between two of them). */
  from: string
  /**
   * The last read: its block and chain time, what the account was worth and what the harvests had put in savings (raw USDC), what it
   * held, and the TWAP of each pool, the last one known for a pool that had none then.
   */
  last: { block: number; time: number; value: string; saved: string; held: StopHoldings; prices: Record<string, number> }
}

/** What an account keeps while its stop is on. */
export type StopAccount = {
  /** When its first book was made (ISO). Apart from the book, so one that is gone is not taken for a first start (SP-06). */
  on?: string
  /** The rule of the last read. While nobody can say which one the account has, it is under this one, unread (SP-07). */
  rule?: Stop
  book?: StopBook
  /** The high cannot be known any more: nothing is bought or sold until somebody sets a later `rearmAt`. `at`: chain time, s. */
  lost?: { at: number; why: string }
  /** No read has counted since then (ms): why the last one did not, and when it was told and when that prices fell meanwhile (ms). */
  unread?: { why: string; since: number; told?: number; falling?: number }
}

/** The rule kept in the file, or null when it is not one. */
export const keptRule = (kept: StopAccount | undefined): Stop | null => (kept?.rule !== undefined && !stopErrors(kept.rule).length ? kept.rule : null)

/** One review as the book sees it. */
export type StopNow = {
  /** Without the savings layer (`bucketObs`). */
  obs: Observation
  safe: string
  /** `savedBy` at this block. */
  saved: bigint
  ops: readonly StoredOp[]
}

/** Everything the harvests ever put in savings, by `atBlock`. A receipt read late counts when it is read, as in the savings books. */
export const savedBy = (ops: readonly StoredOp[], registry: Registry, atBlock: number): bigint => savingsOf(ops.filter((o) => o.savingsIn), registry, { atBlock }).pending

/**
 * The USDC that came in after `block` and up to the read, as the observation itself read it, but for what the account's own operations
 * brought to the Safe. Its log may go further than its balances: what they do not have yet is of the next read.
 */
function depositsSince(obs: Observation, block: number, ops: readonly StoredOp[]): bigint {
  const own = new Set(ops.map((o) => o.txHash?.toLowerCase()))
  return obs.deposits.reduce((s, d) => (d.block > BigInt(block) && d.block <= obs.block.number && !own.has(d.txHash.toLowerCase()) ? s + d.amount : s), 0n)
}

/** Whether an operation its owner signed may have moved money after `block`. One prepared and never sent does not: that is the withdraw screen left open. */
export function ownerMoved(ops: readonly StoredOp[], block: number, nowMs: number): boolean {
  const own = ops.filter((o) => o.opId.startsWith('own-') && o.state !== 'proposed')
  return unsettledOps(own, nowMs).length > 0 || movedSince(own, block)
}

/**
 * The operations of the engine that landed after the last read and up to `block`, this one's. They were decided on it and land at once,
 * so before the prices moved. One that reverted moved nothing. One still on its way has landed, for the interval it was sent in and for
 * no other: a row that nobody settles stays for days.
 */
export const engineOps = (ops: readonly StoredOp[], last: Pick<StopBook['last'], 'block' | 'time'>, block: number): StoredOp[] =>
  ops.filter((o) => o.opId.startsWith('eng-') && (done(o) ? o.block > last.block && o.block <= block : o.state === 'submitted' && (o.block ?? Infinity) > last.block && Date.parse(o.updatedAt) >= last.time * 1_000))

/** What the engine bought and what it sold since the last read, by token: what its quotes said. A landing written in several rows is one. */
function tradedSince(landed: readonly StoredOp[]): Pick<Known, 'bought' | 'sold'> {
  const swaps = landed.filter((o) => o.amountIn && o.amountOut && o.tokenIn && o.tokenOut && o.step === 'enter_swap')
  const [bought, sold]: Record<string, bigint>[] = [{}, {}]
  for (const o of new Map(swaps.map((x) => [x.userOpHash?.toLowerCase() || x.opId, x])).values()) {
    bought![o.tokenOut!] = (bought![o.tokenOut!] ?? 0n) + BigInt(o.amountOut!)
    sold![o.tokenIn!] = (sold![o.tokenIn!] ?? 0n) + BigInt(o.quotedIn ?? o.amountIn!)
  }
  return { bought: bought!, sold: sold! }
}

/**
 * What the withdrawals made here since the last read took out of what the policy manages: the account had that much less at some
 * moment, whatever came in after. Savings are apart, and one that took savings nobody can price says nothing.
 */
function paidSince(ops: readonly StoredOp[], last: StopBook['last'], obs: Observation): bigint {
  const rate = (name: string) => (obs.vaults ?? []).find((v) => v.name === name && v.shares > 0n)
  return ops.reduce((sum, o) => {
    if (!o.opId.startsWith('own-') || o.kind !== 'transfer' || !o.amountUsdc || !done(o) || o.block <= last.block || BigInt(o.block) > obs.block.number) return sum
    let left = BigInt(o.amountUsdc) + BigInt(o.feeUsdc ?? '0') - BigInt(o.savingsOut?.pending ?? '0')
    for (const [name, shares] of Object.entries(o.savingsOut?.shares ?? {})) {
      const v = rate(name)
      if (!v) return sum
      left -= (BigInt(shares) * v.assets) / v.shares
    }
    return left > 0n ? sum + left : sum
  }, 0n)
}

/** A block this much older than the last one read is not a provider that lags: the book is from another chain state. */
const BEHIND_SECONDS = 86_400
/** SP-06: how much more than the prices explain is still a gain (fees, interest): 0.5 % of the account and the smallest entry. */
export const gainSlackOf = (value: bigint) => value / 200n + DEFAULT_MIN_ENTRY

function holdingsOf(obs: Observation, policy: PolicyVersion): StopHoldings {
  const pools = obs.pools.filter((p) => policy.buckets.some((b) => b.pools.includes(p.name as never)))
  const tokens = new Set<string>([policy.savingsAsset, ...pools.flatMap((p) => [p.token0, p.token1])])
  return {
    balances: Object.fromEntries(Object.entries(obs.balances).flatMap(([t, x]) => (x && tokens.has(t) ? [[t, x.toString()]] : []))),
    vaults: Object.fromEntries((obs.vaults ?? []).map((v) => [v.name, v.assets.toString()])),
    positions: obs.positions.flatMap((p) => (p.pool && pools.some((x) => x.name === p.pool) && (p.liquidity || p.collectable0 || p.collectable1) ? [{ pool: p.pool, ticks: [p.tickLower, p.tickUpper], liquidity: p.liquidity.toString(), owed: [p.collectable0.toString(), p.collectable1.toString()], managed: p.managed }] : [])),
  }
}

/** This read with what the account held at another one. */
const holding = (obs: Observation, held: StopHoldings): Observation => ({
  ...obs,
  balances: Object.fromEntries(Object.entries(held.balances).map(([t, x]) => [t, BigInt(x)])) as Observation['balances'],
  vaults: Object.entries(held.vaults).map(([name, assets]) => ({ name, assets: BigInt(assets) }) as NonNullable<Observation['vaults']>[number]),
  positions: held.positions.map((p) => ({ pool: p.pool, tickLower: p.ticks[0], tickUpper: p.ticks[1], liquidity: BigInt(p.liquidity), collectable0: BigInt(p.owed[0]), collectable1: BigInt(p.owed[1]), managed: p.managed }) as Observation['positions'][number]),
})

/**
 * What the operator knows that moved since the last read: the USDC that came in and that went to savings, what withdrawals made here
 * paid out, and the tokens the engine bought and sold.
 */
export type Known = { came: bigint; saved: bigint; paid: bigint; bought: Record<string, bigint>; sold: Record<string, bigint> }
export const NOTHING: Known = { came: 0n, saved: 0n, paid: 0n, bought: {}, sold: {} }

/**
 * SP-06: what the prices alone can have made of an account since the last read.
 * - `still`: with what it held then, if nothing moved until now.
 * - `atOnce`: with what it holds now, if it all moved at once, before them. `off`: what the account is over or under that, in the same
 *   parts of it: with a harvest beside them there was less to fall.
 * - `least`: the least of every order there can have been. A movement may have come before the prices or after, so a fall was of what
 *   it held at any moment, over the smallest account it can have been then, and a rise of the least it held, over the largest.
 * While it holds the same they are one. A pool that had no price then moved nothing: its first one is no rise. `others`: the pools
 * hold less than the engine had left in them, or rose by more than that did, so not only the engine moved something.
 */
export function pricedSince(last: StopBook['last'], obs: Observation, prices: StopPrices, known: Known, policy: PolicyVersion): { still: bigint; atOnce: bigint; off: bigint; least: bigint; others: boolean } {
  const was = BigInt(last.value)
  const now = Object.fromEntries(Object.keys(last.prices).map((k) => [k, prices[k]!]))
  // The cash (idle, in the vaults, in fees not collected yet), and the rest, which has a price.
  const asset = policy.savingsAsset
  const cut = policy.buckets.filter(isVolatile).flatMap((b) => b.pools as readonly string[])
  const tokens = new Set<string>(obs.pools.flatMap((p) => (cut.includes(p.name) ? [p.token0, p.token1] : [])))
  // Without the stable ones, which are in the pools and as good as cash.
  const risky = (o: Observation): Observation => ({ ...o, balances: Object.fromEntries(Object.entries(o.balances).filter(([t]) => tokens.has(t))) as Observation['balances'], positions: o.positions.filter((p) => cut.includes(p.pool ?? '')) })
  const parts = (o: Observation) => {
    const fees = (p: Observation['positions'][number]) => { const pool = o.pools.find((x) => x.name === p.pool); return { ...p, ...(pool?.token0 === asset ? { collectable0: 0n } : pool?.token1 === asset ? { collectable1: 0n } : {}) } }
    const pools: Observation = { ...o, balances: { ...o.balances, [asset]: 0n }, vaults: [], positions: o.positions.map(fees) }
    const [rest, risk] = [stopWorthAt(pools, last.prices, policy), stopWorthAt(risky(pools), last.prices, policy)]
    const [by, fell] = [stopWorthAt(pools, now, policy) - rest, stopWorthAt(risky(pools), now, policy) - risk]
    // `calm`: the cash and the stable tokens. `core`: what of it the prices moved, which is those too when they moved more, or when the
    // rest alone cannot have lost that much.
    return { rest, risk, calm: stopWorthAt(o, last.prices, policy) - risk, by, core: 2n * fell <= by && -by < risk ? risk : rest }
  }
  const then = holding(obs, last.held)
  const swapped = (by: Record<string, bigint>, sign: bigint) => parts({ ...then, balances: { ...then.balances, ...Object.fromEntries(Object.entries(by).map(([t, x]) => [t, (then.balances[t as never] ?? 0n) + sign * x])) } })
  // What it held then, what it holds now, and in between: with all that the engine bought, and without all that it sold.
  const [a, b, c, d] = [parts(then), parts(obs), swapped(known.bought, 1n), swapped(known.sold, -1n)]
  const [net, slack] = [c.rest + d.rest - a.rest, gainSlackOf(was)]
  const [min, max] = [(p: bigint, q: bigint) => (p < q ? p : q), (p: bigint, q: bigint) => (p > q ? p : q)]
  const on = (by: bigint, base: bigint) => (base > 0n ? was + (was * by) / base : was)
  // What came in may be in the pools already.
  const left = max(0n, b.calm - known.came)
  // The largest account it can have been, what it is now and what it was then, with what has its first price now.
  const own = stopWorthAt(obs, prices, policy) + known.saved
  const [full, held] = [own - b.by, stopWorthAt(then, prices, policy) - a.by]
  const base = b.by < 0n ? b.risk + left : full
  const atOnce = on(b.by, base)
  // The smallest one with `x` in the pools: that and the cash of now, less what those of `x` that are gone would pay for, if they were
  // sold after the prices moved. No more than it was less what was paid out, for what came in may have come after. No less than what
  // the prices moved of it, nor than the dust of an emptied one, where a unit of rounding would be a fall.
  const small = (x: typeof a) => [x.core, DEFAULT_MIN_ENTRY, min(was - known.paid, x.risk + left - max(0n, x.risk + x.by - (b.risk + b.by)))].reduce(max)
  // What it sold missed a rise, at most all of it: more than it held then is something that came in.
  const ways = [b, c, { ...a, by: max(0n, d.by) }].map((x) => on(x.by, x.by < 0n ? small(x) : max(held + known.came, full)))
  return { still: was + a.by, atOnce, off: on(own - known.came - was, base) - atOnce, least: ways.reduce(min), others: (c.rest !== d.rest && b.rest + slack < net) || b.by > max(0n, c.by + d.by - a.by) + slack }
}

/**
 * SP-06: what came in (over 0) or went out (under 0) since the last read, in what this one is worth. One number: the order of what
 * moved is not known, and no part of it says that the account was empty in between.
 *
 * It is measured from the least that the prices can have left (`pricedSince`), so a fall is never made smaller by what moved beside
 * it. Under it, money went out, whatever took it: a withdrawal, a fee, what a swap cost. None is ever a fall. Over it, up to the slack,
 * it is a gain, and more is money that came in. Beside something that is known to have moved there is no gain.
 *
 * `by.engine`: the account's own operations moved it at once, so `atOnce` is what the prices did, and what is `off` it, up to the slack,
 * is what they cost. More than that is something else that moved, and the least counts. So it does with an operation of the owner beside
 * them, and when it is not sure (`by.unsure`): a review in between did not count, so what the engine did then may have come after the
 * prices moved; or what came in may be what the engine sold for.
 */
export function flowSince(last: StopBook['last'], obs: Observation, value: bigint, prices: StopPrices, known: Known, by: { owner: boolean; engine: boolean; unsure: boolean }, policy: PolicyVersion): bigint {
  const { atOnce, off, least, others } = pricedSince(last, obs, prices, known, policy)
  const slack = gainSlackOf(BigInt(last.value))
  const own = value - known.came + known.saved
  const traded = by.engine && !by.unsure && !by.owner && !others && off >= -slack && off <= slack
  const from = traded ? atOnce : least
  const money = by.owner || known.came !== 0n || known.saved !== 0n || own < from || own > from + slack
  return money ? value - from : 0n
}

/** How much of the account the prices took since the last read, bps: what a stop that cannot read is not acting on. */
export function fallenSince(last: StopBook['last'], obs: Observation, policy: PolicyVersion): number {
  const was = BigInt(last.value)
  return was > 0n ? Math.max(0, Number(((was - pricedSince(last, obs, stopPricesOf(obs, last.prices), NOTHING, policy).still) * 10_000n) / was)) : 0
}

const whole = (v: unknown): v is string => typeof v === 'string' && /^\d{1,60}$/.test(v)
const natural = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0
const tick = (v: unknown): boolean => typeof v === 'number' && Math.abs(v) <= 887_272
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const every = (v: unknown, ok: (x: any) => boolean): boolean => record(v) && Object.values(v).every(ok)
const pair = (v: unknown, ok: (x: unknown) => boolean): boolean => Array.isArray(v) && v.length === 2 && v.every(ok)
const flag = (v: unknown): boolean => v === undefined || v === true

/** Every field of a stored book is one a review could have written. One from before otto/mamoru#649 has no `held`: it is not. */
export function readableStopBook(book: unknown): book is StopBook {
  if (!record(book)) return false
  const { share, last } = book
  return (
    typeof book.safe === 'string' && whole(book.high) && whole(book.from) && natural(book.since) &&
    record(share) && natural(share.bps) && share.bps <= 10_000 && natural(share.since) &&
    record(last) && natural(last.block) && natural(last.time) && whole(last.value) && whole(last.saved) && every(last.prices, tick) &&
    record(last.held) && every(last.held.balances, whole) && every(last.held.vaults, whole) && Array.isArray(last.held.positions) &&
    last.held.positions.every((p) => record(p) && typeof p.pool === 'string' && pair(p.ticks, tick) && whole(p.liquidity) && pair(p.owed, whole) && typeof p.managed === 'boolean') &&
    (book.averages === undefined || every(book.averages, (a) => record(a) && tick(a.tick) && tick(a.up) && natural(a.from) && natural(a.at))) &&
    (book.zeros === undefined || book.zeros === 1 || book.zeros === 2) && flag(book.under) && flag(book.selling) && flag(book.over)
  )
}

/** Why the book of an account whose stop is on is not one to go on from, or null. A provider that lags is not. */
function lostWhy(book: unknown, safe: string, block: number, now: number): string | null {
  if (book === undefined || book === null) return 'its book is gone'
  if (!readableStopBook(book)) return 'its book cannot be read'
  if (book.safe !== safe) return 'its book is of another Safe'
  const { last } = book
  if (book.since > now + BEHIND_SECONDS || last.time > now + BEHIND_SECONDS || (block < last.block && now > last.time)) return 'its book is of another state of the chain'
  return null
}

export type StopRead = {
  next: StopAccount
  /** What `decide` acts on; null: not known, and `unread` says why. */
  stop: NonNullable<Observation['stop']> | null
  unread?: string
  /** What to tell ops of this review, and whether it is an alert. */
  said?: { alert: boolean; text: string }
  /** What moved that nobody told, when it is more than fees and interest: raw USDC, under 0 when it went out. */
  moved?: bigint
  /** With no answer: what changed all the same, and the file must have. One with an answer is always written. */
  save?: true
}

export const usd = (raw: bigint) => `${raw < 0n ? '-' : ''}${(Number(raw < 0n ? -raw : raw) / 1e6).toFixed(2)} USDC`

/**
 * SP-06, SP-07: the account after this review. The first one starts from the value there is. A read counts when it is whole and of
 * a later block than the last one; any other changes nothing, and `decide` gets no answer. So whatever took the share down is the
 * read the next one has to agree with, and it takes two after it to go up (SP-05).
 */
export function nextStop(kept: StopAccount | undefined, r: StopNow, policy: PolicyVersion, stop: Stop, iso: string): StopRead {
  const block = Number(r.obs.block.number)
  const now = Number(r.obs.block.timestamp)
  const safe = r.safe.toLowerCase()
  // Field by field: what an older version kept beside them is not carried on.
  const same: StopAccount = { ...(kept?.on ? { on: kept.on } : {}), ...(kept?.rule ? { rule: kept.rule } : {}), ...(kept?.book ? { book: kept.book } : {}), ...(kept?.lost ? { lost: kept.lost } : {}), ...(kept?.unread ? { unread: kept.unread } : {}) }
  const why = kept?.on ? (kept.lost?.why ?? lostWhy(kept.book, safe, block, now)) : null
  const book = kept?.on && why === null ? kept.book! : null
  const prices = stopPricesOf(r.obs, book?.last.prices)
  const value = stopValueOf(r.obs, policy, book?.last.prices)
  const asked = kept?.lost !== undefined && stop.rearmAt !== undefined && stop.rearmAt > kept.lost.at && now >= stop.rearmAt
  // Before what this read says of the account: it is lost whether that is whole or not.
  if (why !== null && !asked) {
    const lost = kept!.lost ? {} : { save: true as const, said: { alert: true, text: `lost its high (${why}): nothing is bought or sold until a later stop.rearmAt starts it again` } }
    return { next: { ...same, lost: kept!.lost ?? { at: now, why } }, stop: null, unread: `${why}, and nobody has started its high again`, ...lost }
  }
  if (value === null) return { next: same, stop: null, unread: 'a vault or a price of the account was not read' }

  const write = (state: StopState): StopBook => ({
    safe,
    high: state.high.toString(),
    since: state.since,
    ...(state.averages ? { averages: state.averages } : {}),
    ...(state.under ? { under: true as const } : {}),
    ...(state.selling ? { selling: true as const } : {}),
    ...(state.over ? { over: true as const } : {}),
    ...(state.zeros ? { zeros: state.zeros } : {}),
    share: book && book.share.bps === state.share ? book.share : { bps: state.share, since: now },
    from: stopHighAt(state, now, value.value, stop).toString(),
    last: { block, time: now, value: value.value.toString(), saved: r.saved.toString(), held: holdingsOf(r.obs, policy), prices },
  })
  const start = (on: string, text: string, alert: boolean): StopRead => {
    const state = stopStep(null, { ...value, now, flow: 0n }, policy, stop)
    return { next: { on, book: write(state), ...(same.rule ? { rule: same.rule } : {}), ...(same.unread ? { unread: same.unread } : {}) }, stop: stopActs(state), said: { alert, text } }
  }
  if (!kept?.on) return start(iso, `starts: its high is the ${usd(value.value)} there are`, false)
  if (why !== null) return start(kept.on, `starts again at ${usd(value.value)}, because somebody asked for it after ${why}`, true)
  if (block <= book!.last.block) return { next: same, stop: null, unread: block === book!.last.block ? 'this block was counted already' : 'this read is of an older block than the last one' }

  const { last, share, high: _h, from: _f, safe: _s, since, ...marks } = book!
  const landed = engineOps(r.ops, last, block)
  const known: Known = { came: depositsSince(r.obs, last.block, r.ops), saved: r.saved - BigInt(last.saved), paid: paidSince(r.ops, last, r.obs), ...tradedSince(landed) }
  // What came in beside one whose hash nobody has yet may be what that one sold for.
  const unsure = kept.unread !== undefined || (known.came > 0n && landed.some((o) => !o.txHash))
  const flow = flowSince(last, r.obs, value.value, prices, known, { owner: ownerMoved(r.ops, last.block, Date.parse(iso)), engine: landed.length > 0, unsure }, policy)
  const state = stopStep({ high: BigInt(book!.high), since, seen: BigInt(last.value), share: share.bps, ...marks }, { ...value, now, flow }, policy, stop)
  const moved = flow - known.came + known.saved
  return {
    next: { ...same, book: write(state) },
    stop: stopActs(state),
    ...((moved < 0n ? -moved : moved) > gainSlackOf(BigInt(last.value)) ? { moved } : {}),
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
      /** The pools are being sold down to that share. */
      selling: boolean
      /** The block time of the last read that counted: what all of this is of. */
      readAt: string | null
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
    selling: book?.selling === true,
    readAt: book ? iso(book.last.time) : null,
    ...(unread ? { unread: { why: unread.why, since: new Date(unread.since).toISOString(), ...(kept?.lost ? { lost: true as const } : {}) } } : {}),
  }
}
