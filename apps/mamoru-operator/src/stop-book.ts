// otto/mamoru#553 (spec 023 SP-06, SP-07): what the operator keeps of an account whose automatic stop is on. The rule itself is
// `stopStep` in @mamoru/decide, which the Lab runs too. Here is what only the operator knows: the money that came in and went
// out, each movement once, and whether a read can be believed.
//
// A read is believed only when it adds up: the last read, plus what is known to have moved, plus or minus what the prices can
// have done to what the pools held. One that does not is not a price (`doubt`). Short of something, nothing is sold or bought on
// it. Over it, the surplus is left out and the stop still sells on the rest: anybody can send an account something.
//
// And a read counts once, by its block, and only when it is whole. Any other may sell on the fall it shows, and of the rest only
// how long a doubt has lasted stays: it makes no high, confirms nothing and lets nothing be bought (`nextStop`).

import { DEFAULT_MIN_ENTRY, isVolatile, stopActs, stopEmptied, stopHighAt, stopStep, type PoolHeld, type StopState, type StopValue } from '@mamoru/decide'
import { stopErrors, type PolicyVersion, type Stop, type StopOff } from '@mamoru/policy'
import { nameOf, type Registry } from '@mamoru/registry'
import type { TransferLog } from './deposits.ts'
import { done } from './hold-book.ts'
import { savingsOf } from './savings.ts'
import type { StoredOp } from './state.ts'
import { needsFacts } from './yield-receipts.ts'

/** What one transaction sent to the Safe or minted on it of one token: raw units, of USDC when `token` is absent. `until`: the last block of several joined in one. */
export type Arrival = { txHash: string; block: string; amount: string; token?: string; until?: string }
const idOf = (a: Pick<Arrival, 'txHash' | 'token'>) => (a.token ? `${a.txHash.toLowerCase()}:${a.token}` : a.txHash.toLowerCase())
/** SP-06: the rows of arrivals the file keeps for an account, and the ones that are not final yet that a review counts. */
export const ARRIVALS_KEPT = 200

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
  /** What moved up to this block is in `high` already, whenever it becomes known. */
  closed: number
  /** Arrivals counted that a reorg may still drop, by transaction and token (raw units of it). */
  ins: Record<string, string>
  /** Withdrawals counted since `closed`, by op id. */
  outs: string[]
  /** The last read that added up: its block and chain time, raw USDC, what each pool held at which price, and what harvests had put in savings by then. */
  last: { block: number; time: number; value: string; pools: Record<string, { held: string; up: number }>; saved: string }
  /**
   * Since when (chain time, s) the reads do not add up. `last` stays at the one that did. `over`: the account has more than is
   * explained, so `last` goes on without that, and the stop still sells.
   */
  doubt?: { since: number; why: string; over?: true }
  /** SP-07: how much of the hour in which it may sell nothing was used up (s), at the end of the last such doubt. */
  waited?: { used: number; at: number }
}

/** What an account keeps while its stop is on. */
export type StopAccount = {
  /** When its first book was made (ISO). Apart from the book, so one that is gone is not taken for a first start (SP-06). */
  on?: string
  /** The rule of the last read. While nobody can say which one the account has, it is under this one, unread (SP-07). */
  rule?: Stop
  book?: StopBook
  /** Every arrival the look for deposits found that no read has counted yet (`keptArrivals`): the lists of the account drop rows, this only joins them. */
  came?: Arrival[]
  /** The high cannot be known any more: nothing is bought or sold until somebody sets a later `rearmAt`. `at`: chain time, s. */
  lost?: { at: number; why: string }
  /** No read has counted since then (ms): why the last one did not, and when each kind was told (ms). `sells`: it still sells. */
  unread?: { why: string; since: number; told?: number; toldSells?: number; falling?: number; sells?: true }
}

/** The rule kept in the file, or null when it is not one. */
export const keptRule = (kept: StopAccount | undefined): Stop | null => (kept?.rule !== undefined && !stopErrors(kept.rule).length ? kept.rule : null)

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
  /** What an amount of a token is worth in this read (`stopWorth`). */
  worth: (token: string, amount: bigint) => bigint | null
  /** A withdrawal was sent and its outcome is not known: it may be what this read is short by. */
  moving: boolean
  /** What came in could not be asked, and why. The rest is as it was read. */
  unasked?: string
}

/** SP-07: a difference nothing explains by then is money that came in or went out (s). */
export const DOUBT_SECONDS = 3_600
/**
 * SP-07: that hour is all the time the stop may sell nothing for a doubt. It comes back at a 24th of the time that passes, so a
 * doubt right after another has none of it, and one an hour later has 150 s.
 */
const usedOf = (w: StopBook['waited'], now: number): number => (w ? Math.max(0, w.used - Math.max(0, now - w.at) / 24) : 0)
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

/**
 * What moved since the last read, in the order of the chain, and without what came in (`others`); what to keep of it; and whether
 * the receipt of a withdrawal is missing. Only the block of a movement is known: `flows` has what came in as early as it can have
 * been, `late` as late. `back`: how much of what was counted as money that came in a reorg took back.
 */
export function movesSince(book: Pick<StopBook, 'closed' | 'ins' | 'outs' | 'last'>, r: Pick<StopNow, 'block' | 'saved' | 'ops' | 'came' | 'arriving' | 'worth'>): { flows: bigint[]; late: bigint[]; others: bigint[]; back: bigint; ins: StopBook['ins']; outs: string[]; unread: boolean } {
  const own = new Set(r.ops.flatMap((o) => (o.txHash ? [o.txHash.toLowerCase()] : [])))
  const counted = (id: string) => Object.hasOwn(book.ins, id)
  const worth = (token: string | undefined, amount: bigint) => (token === undefined ? amount : (r.worth(token, amount) ?? 0n))
  const seen = new Map<string, { block: number; until: number; amount: bigint; token?: string; final: boolean; worth: bigint }>()
  for (const [rows, final] of [[r.came, true], [r.arriving, false]] as const) {
    for (const a of rows) {
      const id = idOf(a)
      if (Number(a.block) > r.block || own.has(a.txHash.toLowerCase()) || seen.has(id)) continue
      const amount = BigInt(a.amount)
      // Under the smallest entry it is left to the slack: anybody can send dust for nothing.
      if (counted(id) || worth(a.token, amount) >= DEFAULT_MIN_ENTRY) seen.set(id, { block: Number(a.block), until: Number(a.until ?? a.block), amount, ...(a.token ? { token: a.token } : {}), final, worth: worth(a.token, amount) })
    }
  }
  // What the book keeps by transaction has a cap too: over it, the smallest wait to be final.
  const early = [...seen].filter(([, a]) => !a.final).sort(([x, a], [y, b]) => Number(counted(y)) - Number(counted(x)) || (b.worth > a.worth ? 1 : b.worth < a.worth ? -1 : 0))
  for (const [id] of early.slice(ARRIVALS_KEPT)) seen.delete(id)
  const moves: { block: number; until?: number; amount: bigint; came?: true; own?: boolean }[] = []
  // A reorg dropped it, or it turned out to be the account's own operation.
  for (const [id, amount] of Object.entries(book.ins)) if (!seen.has(id)) moves.push({ block: -1, amount: -worth(id.split(':')[1], BigInt(amount)), came: true, own: own.has(id.split(':')[0]!) })
  const ins: StopBook['ins'] = {}
  for (const [id, a] of seen) {
    const before = counted(id) ? BigInt(book.ins[id]!) : a.block <= book.closed ? a.amount : 0n
    if (a.amount !== before) moves.push({ block: a.block, until: a.until, amount: worth(a.token, a.amount - before), came: true })
    if (!a.final) ins[id] = a.amount.toString()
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
  const saved = r.saved - BigInt(book.last.saved)
  if (saved > 0n) moves.push({ block: Number.MAX_SAFE_INTEGER, amount: -saved })
  const inOrder = (at: (m: (typeof moves)[number]) => number, first: 1 | -1) => [...moves].sort((a, b) => at(a) - at(b) || first * Number(b.amount - a.amount)).map((m) => m.amount)
  const back = moves.reduce((s, m) => (m.came && !m.own && m.amount < 0n ? s - m.amount : s), 0n)
  return { flows: inOrder((m) => m.block, 1), late: inOrder((m) => m.until ?? m.block, -1), others: moves.filter((m) => !m.came).map((m) => m.amount), back, ins, outs, unread }
}

/**
 * SP-06: what the file keeps of what came in until a read counts it: `came` and what this look found final. Over the cap the
 * rest goes together, one row for each token from the block of the first to the one of the last, so nothing is lost and whoever
 * sends a thousand small transfers does not fill the file. What the book already counted keeps its transaction.
 */
export function keptArrivals(kept: StopAccount, found: readonly Arrival[]): Arrival[] {
  const all = [...(kept.came ?? []), ...found]
  if (all.length <= ARRIVALS_KEPT) return all
  const book = readableStopBook(kept.book) ? kept.book : null
  const out: Arrival[] = []
  const joined = new Map<string | undefined, Arrival>()
  for (const a of all) {
    if (book && Object.hasOwn(book.ins, idOf(a))) out.push(a)
    else if (!book || Number(a.block) > book.closed) {
      const had = joined.get(a.token)
      const until = a.until ?? a.block
      joined.set(a.token, { ...a, txHash: 'joined', until, ...(had ? { amount: (BigInt(had.amount) + BigInt(a.amount)).toString(), block: Number(had.block) < Number(a.block) ? had.block : a.block, until: Number(had.until) > Number(until) ? had.until! : until } : {}) })
    }
  }
  return [...out, ...joined.values()]
}

/** Transfers of one token as arrivals, one for each transaction. */
export function arrivalsOf(rows: readonly { txHash: string; block: string; amount: bigint }[], token?: string): Arrival[] {
  const out = new Map<string, Arrival>()
  for (const { txHash, block, amount } of rows) out.set(txHash.toLowerCase(), { txHash, block, amount: (BigInt(out.get(txHash.toLowerCase())?.amount ?? 0) + amount).toString(), ...(token ? { token } : {}) })
  return [...out.values()]
}

/**
 * What came to `safe` of the tokens in `names` (by address, lower case), by the rule of `depositsOf` for USDC: not from a
 * contract of the registry, not from the Safe, not in a transaction of its own. A mint is one: no operation of the account makes any.
 */
export function tokensIn(logs: readonly (TransferLog & { address?: string })[], safe: string, registry: Registry, names: ReadonlyMap<string, string>, ownTx: ReadonlySet<string>): Arrival[] {
  const at = safe.toLowerCase()
  const rows = logs.flatMap((l) => {
    const { from, to, value } = l.args ?? {}
    const token = names.get(l.address?.toLowerCase() ?? '')
    if (!token || !from || typeof value !== 'bigint' || value <= 0n || !l.transactionHash || l.blockNumber == null || (to && to.toLowerCase() !== at)) return []
    if (from.toLowerCase() === at || nameOf(from, registry) !== undefined || ownTx.has(l.transactionHash.toLowerCase())) return []
    return [{ token, txHash: l.transactionHash as string, block: l.blockNumber.toString(), amount: value }]
  })
  return [...new Set(names.values())].flatMap((token) => arrivalsOf(rows.filter((x) => x.token === token), token))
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

/**
 * SP-07: the account without a surplus that nothing explains: `read`, the least that what is its own can be worth now, and
 * `last`, what the next read is measured from. Pool by pool. What its price can have done counts as it was read. One that holds
 * more than that has the surplus, or a purchase of the engine: its own part fell as its token did, and a rise of it waits. One
 * that holds less was sold, and lost at most what all of it would have.
 */
export function withoutSurplus(last: StopBook['last'], r: StopValue, flow: bigint, policy: PolicyVersion): { read: StopValue; last: Pick<StopBook['last'], 'value' | 'pools'> } {
  const volatile = new Set<string>(policy.buckets.flatMap((b) => (isVolatile(b) ? [b.pools[0]!] : [])))
  const rows = Object.entries(r.pools).map(([name, now]) => {
    const was = last.pools[name] ?? { held: '0', up: now.up }
    const p = 1.0001 ** (now.up - was.up)
    return { name, now, was, had: Number(was.held), is: Number(now.held), fell: Math.min(1, p), top: Number(was.held) * Math.max(1, p) }
  })
  const base = Number(BigInt(last.value) + flow)
  const surplus = Number(r.value) - base + rows.reduce((s, x) => s + x.had * (1 - x.fell), 0)
  let value = base
  let kept = base
  let cut = Number(r.volatile)
  const pools: StopValue['pools'] = {}
  const next: StopBook['last']['pools'] = {}
  for (const x of rows) {
    let own = x.is
    if (x.is > x.top + Number(DEFAULT_MIN_ENTRY)) {
      own = Math.max(x.had * x.fell, x.is - surplus)
      value -= own * (1 / x.fell - 1)
      next[x.name] = x.was
    } else {
      const moved = x.is < x.had * x.fell ? x.had * (x.fell - 1) : x.is - x.had
      value += moved
      kept += moved
      next[x.name] = { held: x.now.held.toString(), up: x.now.up }
    }
    if (volatile.has(x.name)) cut -= x.is - own
    pools[x.name] = { held: BigInt(Math.floor(own)), up: x.now.up }
  }
  const whole = (n: number) => BigInt(Math.max(0, Math.floor(n)))
  return { read: { value: whole(value), volatile: whole(cut), pools }, last: { value: whole(kept).toString(), pools: next } }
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
    (book.averages === undefined || every(book.averages, (a) => tick(a.tick) && tick(a.up) && natural(a.from) && natural(a.at))) &&
    (book.zeros === undefined || book.zeros === 1 || book.zeros === 2) && (book.under === undefined || book.under === true) && (book.selling === undefined || book.selling === true) && (book.over === undefined || book.over === true) &&
    (doubt === undefined || (record(doubt) && natural(doubt.since) && typeof doubt.why === 'string' && (doubt.over === undefined || doubt.over === true))) &&
    (book.waited === undefined || (record(book.waited) && natural(book.waited.used) && natural(book.waited.at)))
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
  stop: { shareBps: number; selling?: true; only?: true } | null
  unread?: string
  /** Why this read does not count, when it sells all the same. */
  sells?: string
  /** What to tell ops of this review, and whether it is an alert. */
  said?: { alert: boolean; text: string }[]
  /** The file must have it before the next step. */
  save: boolean
}

/** The weights are of all there is: the share brought down to the part of it that is the account's own. */
const ownShare = (share: number, own: ReturnType<typeof withoutSurplus>, r: StopValue) => Number((BigInt(share) * own.read.value) / r.value)

const usd = (raw: bigint) => `${raw < 0n ? '-' : ''}${(Number(raw < 0n ? -raw : raw) / 1e6).toFixed(2)} USDC`

/**
 * SP-06, SP-07: the account after this review. The first one starts from the value there is. From then on only three things
 * make a high again: a new one, an account that was emptied, and the way back in (SP-08). A loss never does, whatever its size.
 * What only every read since then, made again, could answer is not guessed: that book is lost.
 */
export function nextStop(kept: StopAccount | undefined, r: StopNow, policy: PolicyVersion, stop: Stop, iso: string): StopRead {
  const write = (state: StopState, over: Pick<StopBook, 'closed' | 'ins' | 'outs' | 'doubt' | 'waited'>, before?: StopBook, own?: ReturnType<typeof withoutSurplus>): StopBook => ({
    safe: r.safe,
    high: state.high.toString(),
    since: state.since,
    ...(state.averages ? { averages: state.averages } : {}),
    ...(state.under ? { under: true as const } : {}),
    ...(state.selling ? { selling: true as const } : {}),
    ...(state.over ? { over: true as const } : {}),
    ...(state.zeros ? { zeros: state.zeros } : {}),
    share: before && before.share.bps === state.share ? before.share : { bps: state.share, since: r.now },
    from: stopHighAt(state, r.now, own?.read.value ?? r.value, stop).toString(),
    ...over,
    last: { block: r.block, time: r.now, value: r.value.toString(), pools: Object.fromEntries(Object.entries(r.pools).map(([name, p]: [string, PoolHeld]) => [name, { held: p.held.toString(), up: p.up }])), saved: r.saved.toString(), ...own?.last },
  })
  const later = r.came.filter((a) => Number(a.block) > r.block)
  const start = (on: string, text: string, alert: boolean): StopRead => {
    const state = stopStep(null, { ...r, flows: [] }, policy, stop)
    const { ins } = movesSince({ closed: r.block, ins: {}, outs: [], last: { block: r.block, time: r.now, value: '0', pools: {}, saved: r.saved.toString() } }, r)
    return { next: { on, book: write(state, { closed: r.block, ins, outs: [] }), ...(later.length ? { came: later } : {}) }, stop: stopActs(state), said: [{ alert, text }], save: true }
  }
  if (!kept?.on && r.unasked !== undefined) return { next: kept ?? {}, stop: null, unread: `${r.unasked}, so it has not started`, save: false }
  if (!kept?.on) return start(iso, `starts: its high is the ${usd(r.value)} there are`, false)
  const lose = (why: string): StopRead => {
    // What came in is in the value it starts from: kept until then, a stranger's dust would only fill the file.
    const { came: _c, ...rest } = kept
    const next: StopAccount = { ...rest, lost: { at: kept.lost?.at ?? r.now, why }, ...(later.length ? { came: later } : {}) }
    return { next, stop: null, unread: `${why}, and nobody has started its high again`, save: !kept.lost, ...(kept.lost ? {} : { said: [{ alert: true, text: `lost its high (${why}): nothing is bought or sold until a later stop.rearmAt starts it again` }] }) }
  }
  const why = kept.lost?.why ?? lostWhy(kept, r)
  if (why !== null) {
    const asked = r.unasked === undefined && stop.rearmAt !== undefined && stop.rearmAt > (kept.lost?.at ?? r.now) && r.now >= stop.rearmAt
    return asked ? start(kept.on, `starts again at ${usd(r.value)}, because somebody asked for it after ${why}`, true) : lose(why)
  }
  const book = kept.book!
  // Also one from before something it counted, which a reorg put in a later block.
  if (r.block < book.last.block || [...r.came, ...r.arriving].some((a) => Number(a.block) > r.block && Object.hasOwn(book.ins, idOf(a)))) return { next: kept, stop: null, unread: 'this read is of an older block than the last one', save: false }
  const uncounted = r.unasked ?? (r.block === book.last.block ? 'this block was counted already' : undefined)

  const moved = movesSince(book, r)
  const sum = (xs: readonly bigint[]) => xs.reduce((a, b) => a + b, 0n)
  let { flows } = moved
  let odd = unexplained(book.last, r, sum(flows))
  // Short by what came in: the owner bought or sold with another wallet, and what was paid is not seen to leave.
  if (odd < 0n && unexplained(book.last, r, sum(moved.others)) === 0n) [flows, odd] = [moved.others, 0n]
  const flow = sum(flows)
  // The high went up with that money at one price and would come down without it at another. Under the slack it is no matter.
  if (uncounted === undefined && moved.back > slackOf(r.value) && odd <= 0n) return lose('a reorg took back money it had counted')
  // What it may have taken is not told from a fall by any price.
  const sent = r.moving && unexplained(book.last, { value: r.value, pools: book.last.pools }, flow) < 0n
  const blind = moved.unread ? 'the receipt of a withdrawal of savings is not read yet' : sent ? 'a withdrawal is on its way' : odd < 0n ? `${usd(-odd)} less than prices and movements explain` : null
  const told = blind ?? (odd > 0n ? `${usd(odd)} more than prices and movements explain` : null)
  const over = blind === null && told !== null
  const was = book.doubt
  const since = was && !!was.over === over ? was.since : r.now
  // The time in which it could sell nothing, until now.
  const spent = (until: number) => usedOf(book.waited, until) + r.now - until
  const waited = was && !was.over ? { used: Math.min(DOUBT_SECONDS, Math.ceil(spent(was.since))), at: r.now } : book.waited
  const waits = told !== null && (over ? r.now - since : spent(since)) < DOUBT_SECONDS
  if (waits && !over) {
    // Told when it starts; a receipt not read yet or a withdrawal on its way is not news.
    const said = (was && !was.over) || moved.unread || sent ? {} : { said: [{ alert: true, text: `buys and sells nothing: it has ${told}. In ${Math.ceil((DOUBT_SECONDS - spent(since)) / 60)} minutes that is money taken out` }] }
    return { next: { ...kept, book: { ...book, doubt: { since, why: told } } }, stop: null, unread: told, save: since !== was?.since, ...said }
  }
  const prev: StopState = { high: BigInt(book.high), since: book.since, seen: BigInt(book.last.value), share: book.share.bps, ...(book.averages ? { averages: book.averages } : {}), ...(book.under ? { under: true } : {}), ...(book.selling ? { selling: true } : {}), ...(book.over ? { over: true } : {}), ...(book.zeros ? { zeros: book.zeros } : {}) }
  const own = odd > 0n ? withoutSurplus(book.last, r, flow, policy) : null
  // SP-07: money that came in unseen only makes the account look better than it is, so a fall this read shows is one: it takes the
  // share down, and a sale in hand goes on while this read asks for it too. The rest stays as the last read that counted left it.
  if (uncounted !== undefined) {
    const state = stopStep(prev, { ...(own ? { ...r, ...own.read } : r), flows: told === null || own ? flows : [...flows, odd] }, policy, stop)
    const down = state.share < prev.share
    const acts: Pick<StopState, 'share' | 'selling' | 'waits'> = down || (prev.selling && state.share === prev.share) ? state : { share: prev.share }
    const next: StopBook = down ? { ...book, ...(state.selling ? { selling: true as const } : {}), share: { bps: state.share, since: r.now } } : book
    return { next: { ...kept, book: next }, stop: { ...stopActs({ ...acts, share: own && acts.selling ? ownShare(acts.share, own, r) : acts.share }), only: true }, sells: uncounted, save: down }
  }
  if (flows === moved.flows && stopEmptied({ value: r.value, flows }, policy) !== stopEmptied({ value: r.value, flows: moved.late }, policy)) return lose('whether it was emptied is not known')
  // Nothing explained it: money that moved, measured from what was there without it.
  const settles = told !== null && !waits
  const extra = !settles ? 0n : own ? r.value - own.read.value : odd
  const state = stopStep(prev, { ...(waits && own ? { ...r, ...own.read } : r), flows: extra === 0n ? flows : [...flows, extra] }, policy, stop)
  // A high made now, or a difference taken as money that moved, has everything up to this block in it.
  const settled = extra !== 0n || (settles && moved.unread)
  // Not a surplus that is still left out: the transfer that explains it may be known later.
  const closed = (state.since === r.now && !waits) || settled ? r.block : book.closed
  const left = { closed, ins: moved.ins, outs: closed === r.block ? [] : moved.outs, ...(waited ? { waited } : {}) }
  const next = waits && own ? write(state, { ...left, doubt: { since, why: told, over: true } }, book, own) : write(state, left, book)
  const { lost: _l, came: _c, ...rest } = kept
  const said =
    waits && !was?.over ? [{ alert: true, text: `buys nothing and still sells: it has ${told}. In ${DOUBT_SECONDS / 60} minutes that is money put in` }]
    : settled ? [{ alert: true, text: `reads again: nothing explained it in time, so ${extra === 0n ? 'that withdrawal counts whole, savings or not' : `${usd(extra < 0n ? -extra : extra)} count as money ${extra < 0n ? 'taken out' : 'put in'}`}; its high is ${usd(state.high)}` }]
    : undefined
  return {
    next: { ...rest, book: next, ...(later.length ? { came: later } : {}) },
    stop: waits && own ? { ...stopActs({ ...state, share: state.selling ? ownShare(state.share, own, r) : state.share }), only: true } : stopActs(state),
    ...(said ? { said } : {}),
    save: was?.since !== next.doubt?.since || settled || flows.length > 0 || state.share !== book.share.bps || !!state.selling !== !!book.selling || state.zeros !== book.zeros || Object.keys(moved.ins).length !== Object.keys(book.ins).length,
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
      /** The block time of the last read that added up: what all of this is of. */
      readAt: string | null
      /**
       * The stop neither sells nor lets anything be bought: what it could not read, and since when. `lost`: until somebody starts it
       * again. `sells`: it only lets nothing be bought, and still sells.
       */
      unread?: { why: string; since: string; lost?: true; sells?: true }
    }

export function stopReportOf(stop: Stop, kept: StopAccount | undefined): StopReport {
  const book = readableStopBook(kept?.book) ? kept.book : null
  const usdc = (raw: bigint) => Number(raw / 10_000n) / 100
  const iso = (s: number) => new Date(s * 1000).toISOString()
  const unread = kept?.unread
  const over = book?.doubt?.over ? book.doubt : null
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
    ...(unread ? { unread: { why: unread.why, since: new Date(unread.since).toISOString(), ...(kept?.lost ? { lost: true as const } : {}), ...(unread.sells ? { sells: true as const } : {}) } } : over ? { unread: { why: over.why, since: iso(over.since), sells: true as const } } : {}),
  }
}
