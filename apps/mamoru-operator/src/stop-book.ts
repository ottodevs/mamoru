// otto/mamoru#553, #649 (spec 023 SP-06, SP-07): what the operator keeps of an account whose automatic stop is on, from one read to
// the next. The rule itself is `stopStep` in @mamoru/decide, which the Lab runs too. Here is what the Lab is told and nobody tells
// the operator: how much of a change is the prices, and how much is money that moved.
//
// The account says it. The book keeps what it held at the last read and at which prices, so the next one can work out what the
// prices alone did to it (`movesSince`). Less than that is money that went out, more is money that came in. Nobody is asked who
// moved it, when or in which block: every answer to that can be late, missing or taken back.

import { DEFAULT_MIN_ENTRY, stopActs, stopHighAt, stopPricesOf, stopStep, stopValueOf, stopWorthAt, type Observation, type StopPrices, type StopState } from '@mamoru/decide'
import { stopErrors, type PolicyVersion, type Stop, type StopOff } from '@mamoru/policy'
import type { Registry } from '@mamoru/registry'
import { movedSince, unsettledOps } from './hold-book.ts'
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
export const savedBy = (ops: readonly StoredOp[], registry: Registry, atBlock: number): bigint => savingsOf(ops.filter((o) => o.opId.startsWith('eng-') && o.savingsIn), registry, { atBlock }).pending

/** The USDC that came in after `block`, as the observation itself read it, but for what the account's own operations brought to the Safe. */
function depositsSince(obs: Observation, block: number, ops: readonly StoredOp[]): bigint {
  const own = new Set(ops.map((o) => o.txHash?.toLowerCase()))
  return obs.deposits.reduce((s, d) => (d.block > BigInt(block) && !own.has(d.txHash.toLowerCase()) ? s + d.amount : s), 0n)
}

/** Whether an operation its owner signed may have moved money after `block`. One prepared and never sent does not: that is the withdraw screen left open. */
export function ownerMoved(ops: readonly StoredOp[], block: number, nowMs: number): boolean {
  const own = ops.filter((o) => o.opId.startsWith('own-') && o.state !== 'proposed')
  return unsettledOps(own, nowMs).length > 0 || movedSince(own, block)
}

/** The most a batch of the engine can land after the read it was decided on: its own deadline, the longer of the two it signs. */
const ENGINE_LANDS_SECONDS = 300
/**
 * Whether the account's own operations since the last read that counted were decided on it, so they came before the prices moved. One
 * that landed later was not: only a way out, while the stop is not read. One still on its way landed now at the latest.
 */
export function engineMoved(ops: readonly StoredOp[], last: { block: number; time: number }, obs: Observation): boolean {
  const [block, now] = [Number(obs.block.number), Number(obs.block.timestamp)]
  const landed = ops.flatMap((o) => (o.opId.startsWith('eng-') ? [o.block ?? (o.state === 'submitted' ? block : 0)] : [])).filter((b) => b > last.block && b <= block)
  return landed.length > 0 && landed.every((b) => ((b - last.block) * (now - last.time)) / (block - last.block) <= ENGINE_LANDS_SECONDS)
}

/** A block this much older than the last one read is not a provider that lags: the book is from another chain state. */
const BEHIND_SECONDS = 86_400
/** SP-06: how much more than the prices explain is still a gain (fees, interest): 0.5 % of the account and the smallest entry. */
export const gainSlackOf = (value: bigint) => value / 200n + DEFAULT_MIN_ENTRY

function holdingsOf(obs: Observation, policy: PolicyVersion): StopHoldings {
  const pools = obs.pools.filter((p) => policy.buckets.some((b) => b.pools.includes(p.name as never)))
  const tokens = new Set<string>([policy.savingsAsset, ...pools.flatMap((p) => [p.token0, p.token1])])
  const vaults = new Set<string>(policy.buckets.flatMap((b) => b.vaults ?? []))
  return {
    balances: Object.fromEntries(Object.entries(obs.balances).flatMap(([t, x]) => (x && tokens.has(t) ? [[t, x.toString()]] : []))),
    vaults: Object.fromEntries((obs.vaults ?? []).flatMap((v) => (vaults.has(v.name) ? [[v.name, v.assets.toString()]] : []))),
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
 * What an account worth `was` at the last read is worth by the move of the prices alone, had it held what `obs` holds. A pool that
 * had no price then is left out of both sides: its first one is no rise.
 */
function byPrices(was: bigint, obs: Observation, then: StopPrices, now: StopPrices, policy: PolicyVersion): bigint {
  const before = stopWorthAt(obs, then, policy)
  return before > 0n ? (was * stopWorthAt(obs, Object.fromEntries(Object.keys(then).map((k) => [k, now[k]!])), policy)) / before : was
}

/**
 * SP-06: the two values the prices alone can have made of the account since the last read: with what it held then, if nothing moved
 * until now, and with what it holds now, if it all moved at once. While it holds the same they are one.
 */
export const pricedSince = (last: StopBook['last'], obs: Observation, prices: StopPrices, policy: PolicyVersion): [still: bigint, atOnce: bigint] =>
  [byPrices(BigInt(last.value), holding(obs, last.held), last.prices, prices, policy), byPrices(BigInt(last.value), obs, last.prices, prices, policy)]

/**
 * SP-06: what came in (over 0) and went out (under 0) since the last read, in what this one is worth. Between the two values of
 * `pricedSince` the change is a gain or a loss. Under both, money went out, whatever took it: a withdrawal, a fee, what a swap cost.
 * None is ever a fall. Over both by the slack, money came in. What moved is measured from the lower of the two, so a fall next to it
 * is never made smaller.
 *
 * `known`: deposits seen, less what was put in savings. Taken off first, however small. `engine`: the account's own operations moved
 * it at once, so the second of the two is what the prices did, and what is missing from it is what they cost. `owner`: an operation of
 * the owner may be in between. Then all that is off is money, since a withdrawal would fit between the two.
 */
export function movesSince(last: StopBook['last'], obs: Observation, value: bigint, prices: StopPrices, known: bigint, by: { owner: boolean; engine: boolean }, policy: PolicyVersion): bigint[] {
  const [still, atOnce] = pricedSince(last, obs, prices, policy)
  const [low, top] = still < atOnce ? [still, atOnce] : [atOnce, still]
  const own = value - known
  const least = by.engine ? atOnce : low
  const moved = by.owner || own < least ? own - least : own > top + gainSlackOf(BigInt(last.value)) ? own - low : 0n
  return [known, moved].filter((x) => x !== 0n)
}

/** How much of the account the prices took since the last read, bps: what a stop that cannot read is not acting on. */
export function fallenSince(last: StopBook['last'], obs: Observation, policy: PolicyVersion): number {
  const was = BigInt(last.value)
  return was > 0n ? Math.max(0, Number(((was - pricedSince(last, obs, stopPricesOf(obs, last.prices), policy)[0]) * 10_000n) / was)) : 0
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
  /** The file must have it before the next step. */
  save: boolean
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
  if (value === null) return { next: same, stop: null, unread: 'a vault or a price of the account was not read', save: false }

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
    const state = stopStep(null, { ...value, now, flows: [] }, policy, stop)
    return { next: { on, book: write(state), ...(same.rule ? { rule: same.rule } : {}), ...(same.unread ? { unread: same.unread } : {}) }, stop: stopActs(state), said: { alert, text }, save: true }
  }
  if (!kept?.on) return start(iso, `starts: its high is the ${usd(value.value)} there are`, false)
  if (why !== null) {
    if (stop.rearmAt !== undefined && stop.rearmAt > (kept.lost?.at ?? now) && now >= stop.rearmAt) return start(kept.on, `starts again at ${usd(value.value)}, because somebody asked for it after ${why}`, true)
    return { next: { ...same, lost: kept.lost ?? { at: now, why } }, stop: null, unread: `${why}, and nobody has started its high again`, save: !kept.lost, ...(kept.lost ? {} : { said: { alert: true, text: `lost its high (${why}): nothing is bought or sold until a later stop.rearmAt starts it again` } }) }
  }
  if (block <= book!.last.block) return { next: same, stop: null, unread: block === book!.last.block ? 'this block was counted already' : 'this read is of an older block than the last one', save: false }

  const { last, share, high: _h, from: _f, safe: _s, since, ...marks } = book!
  const known = depositsSince(r.obs, last.block, r.ops) - (r.saved - BigInt(last.saved))
  const flows = movesSince(last, r.obs, value.value, prices, known, { owner: ownerMoved(r.ops, last.block, Date.parse(iso)), engine: engineMoved(r.ops, last, r.obs) }, policy)
  const state = stopStep({ high: BigInt(book!.high), since, seen: BigInt(last.value), share: share.bps, ...marks }, { ...value, now, flows }, policy, stop)
  const moved = flows.reduce((s, f) => s + f, 0n) - known
  return {
    next: { ...same, book: write(state) },
    stop: stopActs(state),
    ...((moved < 0n ? -moved : moved) > gainSlackOf(BigInt(last.value)) ? { moved } : {}),
    // The rest of a book the next read works out again from an older one.
    save: state.share !== share.bps || !!state.selling !== !!marks.selling || state.zeros !== marks.zeros,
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
