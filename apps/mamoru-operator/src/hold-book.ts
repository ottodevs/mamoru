// otto/mamoru#618 (spec 020 HB-07 to HB-17): the book of an account whose policy holds a token (`70 / 30`): how much USDC
// is left to spend on it. The file keeps what a choice opened with and what each deposit added; what was spent or withdrawn
// is read from the stored ops at every review, as savings.ts does, so a restart replays the same history to the same number.
//
// Before a buy the book is compared with the chain (`unknownOp`): the account's own operation counters have to be where the
// stored ops leave them. A state file older than the chain is behind them, whatever happened since: a buy, a withdrawal, a
// renewal. Then nothing is bought (`doubt`) until a person clears it.

import type { DepositRow } from './deposits.ts'
import type { StoredOp } from './state.ts'

/** The account's operation counters, decimal: how many ops the EntryPoint took from the owner's key and from the engine's lane, and `Safe.nonce`. */
export type Counters = { owner: string; engine: string; safe: string }

/** What a change to `70 / 30` opened (HB-08, HB-09). Amounts in raw USDC. */
export type HoldOpen = {
  /** The block the amount was read at, and the amount. A deposit at or below it was in it already. */
  block: number
  due: string
  /** Deposits are counted up to this block, each range whole and once. */
  mark: string
  /** What the deposits added, by the block they are counted at. */
  added: { block: number; amount: string }[]
  /** How much of what withdrawals took from deposits not counted yet (`HoldOut.fresh`) came off one already. */
  netted?: string
  /** Reads with less USDC behind `due` than it says: it stays at that from there on (HB-10). */
  cuts?: { block: number; due: string }[]
  /** When (chain time, s) its USDC started to wait on the Safe, and after which step (HB-11). */
  waits?: { from: number; after: string }
}

export type HoldBook = {
  /** The newest choice this book has seen (`StrategyRow.id`): only a newer one opens another. 0: none yet. */
  row: number
  /** Where the counters were when the approval of the policy was sent, or when a person cleared a doubt. */
  counters: Counters
  /** Safe nonces of owner transactions that move no money and are not stored as ops (a second signer, a recovery file). */
  signerNonces?: string[]
  open?: HoldOpen
  /** HB-17: why this book is not believed. Stays until a person clears it. */
  doubt?: { at: string; why: string }
}

/** Stored on a withdrawal at prepare (HB-14), raw USDC: what it takes from `due`, and from deposits not counted yet. */
export type HoldOut = { due: string; fresh?: string }

/** HB-14: the least a withdrawal sells of the held token (raw USDC). A smaller part comes from the vault. */
export const HOLD_SALE_MIN_USDC = 1_000_000n

/** How long the USDC of `due` waits on the Safe before it goes to the vault (HB-11). */
export const HOLD_WAIT_SECONDS = 86_400

const isEngine = (o: StoredOp) => o.opId.startsWith('eng-')
const isOwner = (o: StoredOp) => o.opId.startsWith('own-')
const min = (a: bigint, b: bigint) => (a < b ? a : b)
/** Landed and did its job: an op settled failed first and included later too, unless it reverted there. */
const done = (o: StoredOp): o is StoredOp & { block: number } => o.block !== undefined && (o.state === 'confirmed' || (o.lateIncluded === true && !o.lateReverted))

/** The Safe as the chain has it, for the owner ops whose outcome was never read. `signerNonces`: the book's. */
export type SafeAt = { nonce: string; signerNonces?: readonly string[] }

/** How long a receipt that was not read is looked for (reconcileOwner) once the Safe is past the nonce of its op. */
const UNREAD_MS = 1_800_000
/** Past it, an approval never sent or a transaction nobody found is not on its way. */
const LOST_MS = 86_400_000

/**
 * The ops that are not settled: on their way, or with an outcome that was never read (an owner op, until another with its
 * Safe nonce is in). The file keeps owner approvals prepared and never sent: one older than a day is not on its way, nor
 * is one sent that nobody found in a day (it still counts if it lands: its block settles it).
 * With `safe`, an unread one is over too when the Safe is past its nonce and a change of signers or an op that failed took
 * it, or nobody found its receipt in UNREAD_MS: it cannot execute any more, and `unknownOp` asks what took the nonce.
 */
export function unsettledOps(ops: readonly StoredOp[], nowMs: number, safe?: SafeAt): StoredOp[] {
  const noncesOf = (is: (o: StoredOp) => boolean) => new Set(ops.flatMap((o) => (isOwner(o) && is(o) && o.safeNonce !== undefined ? [o.safeNonce] : [])))
  const spent = noncesOf(done)
  // One that failed may have reverted whole and left its nonce: it took it only once the Safe is past it.
  const taken = noncesOf(ranAndFailed)
  for (const n of safe?.signerNonces ?? []) taken.add(n)
  const age = (o: StoredOp) => nowMs - (Date.parse(o.updatedAt) || 0)
  const past = (o: StoredOp) => !!safe && BigInt(o.safeNonce!) < BigInt(safe.nonce)
  const over = (o: StoredOp) => age(o) > LOST_MS || (o.safeNonce !== undefined && (spent.has(o.safeNonce) || (past(o) && (taken.has(o.safeNonce) || age(o) > UNREAD_MS))))
  return ops.filter((o) => {
    if (o.lateIncluded || !(isEngine(o) || isOwner(o))) return false
    if (o.state === 'submitted') return true
    if (o.state === 'proposed') return isEngine(o) || age(o) < LOST_MS
    return isOwner(o) && o.state === 'failed' && o.code === 'OWNER_TX_ERROR' && !over(o)
  })
}

/**
 * An owner op the chain has that did not do its job. The Safe counts one whose calls failed and does not count one that
 * reverted whole; the file does not say which, so its nonce is known either way.
 */
const ranAndFailed = (o: StoredOp): boolean => o.state === 'failed' && o.block !== undefined && (o.code === 'OWNER_TX_FAILED' || o.code === 'RENEWAL_PARTLY_REVOKED')

/** USDC a buy spent: the size it was sent with, which can be under the one decided. */
function spentBy(o: StoredOp): bigint {
  if (!isEngine(o) || !o.hold || o.tokenIn !== 'USDC') return 0n
  const asked = BigInt(o.amountIn ?? '0')
  return o.quotedIn === undefined ? asked : min(asked, BigInt(o.quotedIn))
}

/** HB-10: what is left to buy at `atBlock`, never below zero: deposits, ops and cuts in block order, each once. */
export function dueOf(open: HoldOpen, ops: readonly StoredOp[], atBlock: number): bigint {
  const events: { block: number; rank: number; add?: bigint; take?: bigint; cap?: bigint }[] = [
    ...open.added.filter((a) => a.block <= atBlock).map((a) => ({ block: a.block, rank: 0, add: BigInt(a.amount) })),
    ...(open.cuts ?? []).map((c) => ({ block: c.block, rank: 2, cap: BigInt(c.due) })),
  ]
  for (const o of ops) {
    if (!done(o) || o.block <= open.block || o.block > atBlock) continue
    const take = isOwner(o) ? BigInt(o.holdOut?.due ?? '0') : spentBy(o)
    if (take > 0n) events.push({ block: o.block, rank: 1, take })
  }
  events.sort((a, b) => a.block - b.block || a.rank - b.rank)
  let due = BigInt(open.due)
  for (const e of events) {
    due += e.add ?? 0n
    due -= min(due, e.take ?? 0n)
    if (e.cap !== undefined) due = min(due, e.cap)
  }
  return due
}

/** HB-10: `open` with `due` held to `pays`, the USDC there is behind it at `block`; the same one when it is enough. */
export function cutDue(open: HoldOpen, due: bigint, pays: bigint, block: number): HoldOpen {
  return pays < due ? { ...open, cuts: [...(open.cuts ?? []), { block, due: pays.toString() }] } : open
}

/**
 * HB-17: the first operation the chain counted that the book does not know, or null when it knows them all. `now`: the
 * counters at a block. An op still on its way is known. A counter behind the book is a read of an older block, no alert.
 */
export function unknownOp(book: Pick<HoldBook, 'counters' | 'signerNonces'>, ops: readonly StoredOp[], now: Counters, nowMs: number): string | null {
  const onTheWay = new Set(unsettledOps(ops, nowMs, { nonce: now.safe, ...(book.signerNonces ? { signerNonces: book.signerNonces } : {}) }))
  const engine = new Set<string>()
  const safe = new Set<string>(book.signerNonces ?? [])
  for (const o of ops) {
    if (isEngine(o)) {
      if ((o.block !== undefined || onTheWay.has(o)) && o.nonce !== undefined) engine.add(o.nonce)
      for (const n of o.nonces ?? []) engine.add(n)
    } else if (isOwner(o) && o.safeNonce !== undefined && (done(o) || onTheWay.has(o) || ranAndFailed(o))) safe.add(o.safeNonce)
  }
  // Every owner op of the app is a Safe transaction: anything on the owner's EntryPoint key is not the app's.
  if (BigInt(now.owner) > BigInt(book.counters.owner)) return `owner operation ${book.counters.owner}`
  for (let n = BigInt(book.counters.engine); n < BigInt(now.engine); n++) if (!engine.has(n.toString())) return `engine operation ${n}`
  for (let n = BigInt(book.counters.safe); n < BigInt(now.safe); n++) if (!safe.has(n.toString())) return `Safe transaction ${n}`
  return null
}

/** What withdrawals took from deposits not counted yet, less what came off one already. */
function freshLeft(open: HoldOpen, ops: readonly StoredOp[]): bigint {
  const taken = ops.reduce((s, o) => (isOwner(o) && done(o) && o.block > open.block ? s + BigInt(o.holdOut?.fresh ?? '0') : s), 0n)
  const left = taken - BigInt(open.netted ?? '0')
  return left > 0n ? left : 0n
}

/** The deposits after the mark, up to `through`: never a transfer of an op of the account's own. */
function notCounted(open: HoldOpen, found: readonly Pick<DepositRow, 'block' | 'amountUsdc' | 'txHash'>[], ops: readonly StoredOp[], through?: bigint): bigint {
  const own = new Set(ops.flatMap((o) => (o.txHash ? [o.txHash.toLowerCase()] : [])))
  const mark = BigInt(open.mark)
  return found.reduce((s, d) => (BigInt(d.block) > mark && (through === undefined || BigInt(d.block) <= through) && !own.has(d.txHash.toLowerCase()) ? s + BigInt(d.amountUsdc) : s), 0n)
}

/**
 * HB-13: `open` with the deposits up to `through` counted; the same one when there is none. Never with an operation of the
 * account unsettled: a transfer of its own cannot be told from a deposit yet, nor what a withdrawal took from one. `shareBps`: the held share.
 */
export function countDeposits(open: HoldOpen, found: readonly Pick<DepositRow, 'block' | 'amountUsdc' | 'txHash'>[], ops: readonly StoredOp[], through: bigint, shareBps: number, nowMs: number, safe?: SafeAt): HoldOpen {
  if (through <= BigInt(open.mark) || unsettledOps(ops, nowMs, safe).length) return open
  const sum = notCounted(open, found, ops, through)
  if (sum === 0n) return open
  const off = min(sum, freshLeft(open, ops))
  const add = ((sum - off) * BigInt(shareBps)) / 10_000n
  return {
    ...open,
    mark: through.toString(),
    ...(off > 0n ? { netted: (BigInt(open.netted ?? '0') + off).toString() } : {}),
    ...(add > 0n ? { added: [...open.added, { block: Number(through), amount: add.toString() }] } : {}),
  }
}

/** The deposits not counted yet, final or still arriving, less what withdrawals took from them (HB-13, HB-14). */
export function freshDeposits(open: HoldOpen, found: readonly Pick<DepositRow, 'block' | 'amountUsdc' | 'txHash'>[], ops: readonly StoredOp[]): bigint {
  const sum = notCounted(open, found, ops)
  return sum - min(sum, freshLeft(open, ops))
}

/**
 * HB-11: whether the USDC of `due` still waits on the Safe: a day from the last thing that put it there or took part of it
 * (the opening, a redeem, a buy, a deposit). A deposit that adds less than what was waiting starts no new day: nobody's
 * dust holds the rest out of the vault. `open` comes back with the wait written when it changed.
 */
export function holdWaits(open: HoldOpen, ops: readonly StoredOp[], atBlock: number, now: number): { open: HoldOpen; reserve: boolean } {
  let at = open.block
  let after = `open@${at}`
  const later = (block: number, name: string) => {
    if (block < at) return
    at = block
    after = name
  }
  for (const a of open.added) if (BigInt(a.amount) >= dueOf(open, ops, a.block - 1)) later(a.block, `added@${a.block}`)
  for (const o of ops) if (isEngine(o) && o.hold && done(o) && o.block > open.block && o.block <= atBlock) later(o.block, o.opId)
  if (open.waits?.after === after) return { open, reserve: now - open.waits.from < HOLD_WAIT_SECONDS }
  return { open: { ...open, waits: { from: now, after } }, reserve: true }
}

/** HB-12, HB-16: nothing is left to buy. `row`: the newest choice there is, so the one that was in force opens no other. */
export function closeBook(book: HoldBook, row: number): HoldBook {
  const { open: _over, ...rest } = book
  return { ...rest, row: row > book.row ? row : book.row }
}

const whole = (v: unknown): v is string => typeof v === 'string' && /^\d{1,78}$/.test(v)
const listOf = (v: unknown, amount: 'amount' | 'due'): boolean =>
  Array.isArray(v) && v.every((x) => !!x && typeof x === 'object' && Number.isSafeInteger((x as { block?: unknown }).block) && whole((x as Record<string, unknown>)[amount]))

/** HB-17: whether every number of a stored book can be read. One that cannot is as good as none. */
export function readableBook(book: unknown): book is HoldBook {
  const b = book as Partial<HoldBook> | null | undefined
  if (!b || typeof b !== 'object' || !Number.isSafeInteger(b.row)) return false
  const c = b.counters as Partial<Counters> | undefined
  if (!c || !whole(c.owner) || !whole(c.engine) || !whole(c.safe)) return false
  if (b.signerNonces !== undefined && !(Array.isArray(b.signerNonces) && b.signerNonces.every(whole))) return false
  const o = b.open as Partial<HoldOpen> | undefined
  return o === undefined || (Number.isSafeInteger(o.block) && whole(o.due) && whole(o.mark) && listOf(o.added, 'amount') && (o.netted === undefined || whole(o.netted)) && (o.cuts === undefined || listOf(o.cuts, 'due')))
}

/** HB-17: the book is not believed from here on. The first reason stays. */
export function doubtBook(book: HoldBook, why: string, at: string): HoldBook {
  return book.doubt ? book : { ...book, doubt: { at, why } }
}

/**
 * HB-17: a person clears the doubt with what was left to buy (raw USDC, 0 when that cannot be shown). Counters and deposits
 * start again at `block`. `row`: the choice in force; the owner does not have to choose again.
 */
export function clearDoubt(book: HoldBook, p: { due: bigint; counters: Counters; block: number; row: number }): HoldBook {
  return { row: p.row > book.row ? p.row : book.row, counters: p.counters, open: { block: p.block, due: p.due.toString(), mark: p.block.toString(), added: [] } }
}

/**
 * HB-14: how a withdrawal of `total` splits, raw USDC. `held`: the held token at the TWAP; `rest`: everything else, the USDC
 * of `due` and the savings included. What fits in deposits not counted yet comes whole from the USDC and the vault. Of what
 * is above it, the held side gives the part it is of the account: `due` first, then a sale that brings at least `sell`.
 */
export function splitWithdrawal(p: { total: bigint; held: bigint; rest: bigint; due: bigint; fresh: bigint }): { due: bigint; fresh: bigint; sell: bigint } {
  const fresh = min(p.total, p.fresh)
  const above = p.total - fresh
  const account = p.held + p.rest - min(p.rest, p.fresh)
  if (above === 0n || account === 0n) return { due: 0n, fresh, sell: 0n }
  const part = min(above, (above * (p.held + p.due)) / account)
  const due = min(part, p.due)
  const sell = part - due
  return { due, fresh, sell: sell < HOLD_SALE_MIN_USDC ? 0n : sell }
}

/** What an owner transaction was prepared on (HB-14): it is not sent once one of these is another. */
export type HoldSeen = {
  /** `split`: the book was open and believed, so the withdrawal took its part of `due`. `last`: the held token pays only what is missing. */
  mode: 'split' | 'last'
  /** The newest buy, sale or redeem of the hold step there was. */
  after: string | null
  /** The deposits could not be read up to it: `fresh` is the USDC on the Safe that is not due, whatever brought it. */
  unread?: true
}

/** The newest op of the hold step, whatever became of it. */
export const lastHoldOp = (ops: readonly StoredOp[]): string | null => ops.findLast((o) => isEngine(o) && o.hold)?.opId ?? null

/**
 * HB-14: the account has one operation at a time. The ops that are in the way of an owner transaction signed for Safe nonce
 * `nonce`: every unsettled one but the owner's own for that same nonce, which it replaces (only one of the two can execute).
 */
export function inTheWay(ops: readonly StoredOp[], nonce: string, nowMs: number, signerNonces?: readonly string[]): StoredOp[] {
  return unsettledOps(ops, nowMs, { nonce, ...(signerNonces ? { signerNonces } : {}) }).filter((o) => !(isOwner(o) && (o.safeNonce === undefined || o.safeNonce === nonce)))
}
