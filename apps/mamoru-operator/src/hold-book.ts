// otto/mamoru#618 (spec 020 HB-07 to HB-17): the book of an account whose policy holds a token (`70 / 30`): how much USDC
// is left to spend on it. The file keeps what a choice opened with and what each deposit added; what was spent or withdrawn
// is read from the stored ops at every review, as savings.ts does, so a restart replays the same history to the same number.
//
// Before a buy the book is compared with the chain (`unknownOp`): the account's own operation counters have to be where the
// stored ops leave them. A state file older than the chain is behind them, whatever happened since: a buy, a withdrawal, a
// renewal. Then nothing is bought (`doubt`) until a person clears it.

import { PROPOSAL_STALE_MS } from '@mamoru/scenarios/driver/journal.ts'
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
  /** What the deposits added, by the block they are counted at. `day`: one of them brought as much as was left (HB-11). */
  added: { block: number; amount: string; day?: true }[]
  /** By withdrawal after the mark (`opId`): what came off deposits already for it (`HoldOut.fresh`). */
  carry?: Record<string, string>
  /** Reads with less USDC behind `due` than it says: it stays at that from there on (HB-10). */
  cuts?: { block: number; due: string }[]
  /** When (chain time, s) its USDC started to wait on the Safe, and after which step (HB-11). */
  waits?: { from: number; after: string }
}

/** A transaction that changes signers: it takes a Safe nonce, moves no money and is not stored as an op. `ran`: its receipt says so. `pastAt`: the first look that found the Safe past its nonce and no receipt. */
export type SignerTx = { nonce: string; hash: string; at: number; ran?: true; pastAt?: number }

export type HoldBook = {
  /** The newest choice this book has seen (`StrategyRow.id`): only a newer one opens another. 0: none yet. */
  row: number
  /** Where the counters were when the approval of the policy was sent, or when a person cleared a doubt. */
  counters: Counters
  /** The changes of signers sent since then (a second signer, a recovery file). */
  signers?: SignerTx[]
  open?: HoldOpen
  /** HB-17: why this book is not believed. Stays until a person clears it. */
  doubt?: { at: string; why: string }
}

/** Stored on a withdrawal at prepare (HB-14), raw USDC: what it takes from `due`, and from deposits not counted yet, in by block `through`. */
export type HoldOut = { due: string; fresh?: string; through?: number }

/** HB-14: the least a withdrawal sells of the held token (raw USDC). A smaller part comes from the vault. */
export const HOLD_SALE_MIN_USDC = 1_000_000n

/** How long the USDC of `due` waits on the Safe before it goes to the vault (HB-11). */
export const HOLD_WAIT_SECONDS = 86_400

const isEngine = (o: StoredOp) => o.opId.startsWith('eng-')
const isOwner = (o: StoredOp) => o.opId.startsWith('own-')
const min = (a: bigint, b: bigint) => (a < b ? a : b)
/** Landed and did its job: an op settled failed first and included later too, unless it reverted there. */
export const done = (o: StoredOp): o is StoredOp & { block: number } => o.block !== undefined && (o.state === 'confirmed' || (o.lateIncluded === true && !o.lateReverted))

/** The Safe as the chain has it, for the owner ops whose outcome was never read. `signers`: the nonces changes of signers took. */
export type SafeAt = { nonce: string; signers: readonly string[] }
export const safeAtOf = (nonce: string, book: Pick<HoldBook, 'signers'> | undefined): SafeAt => ({ nonce, signers: (book?.signers ?? []).flatMap((s) => (s.ran ? [s.nonce] : [])) })

/** How long a receipt that was not read is looked for once the Safe is past the nonce of its transaction. */
export const UNREAD_MS = 1_800_000
/** Past it, an approval never sent or a transaction nobody found is not on its way. */
const LOST_MS = 86_400_000

/** An owner op sent whose outcome was never read. */
export const unreadOwner = (o: StoredOp): boolean => isOwner(o) && o.state === 'failed' && o.code === 'OWNER_TX_ERROR' && !o.lateIncluded

/** The Safe nonces something is known to have taken: nothing else signed for one of them can execute. */
export const takenNonces = (ops: readonly StoredOp[], safe?: SafeAt): Set<string> =>
  new Set([...ops.flatMap((o) => (isOwner(o) && (done(o) || ranAndFailed(o)) && o.safeNonce !== undefined ? [o.safeNonce] : [])), ...(safe?.signers ?? [])])

/**
 * The ops that are not settled: on their way, or with an outcome that was never read (an owner op, until another with its
 * Safe nonce is in). The file keeps owner approvals prepared and never sent: one older than a day is not on its way, nor
 * is one sent that nobody found in a day (it still counts if it lands: its block settles it).
 * An engine op still `proposed` was not signed: its row moves to `submitted` before its bytes are sent. Past
 * PROPOSAL_STALE_MS it never will be (#624: the engine refuses to). With no time to read it counts. One `submitted` counts
 * whatever its age: only what the chain says of it settles its row (Operator.settleStranded).
 * With `safe`, an unread one is over too when the Safe is past its nonce and a change of signers or an op that failed took
 * it, or nobody found its receipt in UNREAD_MS from then: it cannot execute any more, and `unknownOp` asks what took the nonce.
 */
export function unsettledOps(ops: readonly StoredOp[], nowMs: number, safe?: SafeAt): StoredOp[] {
  const spent = takenNonces(ops, safe)
  const age = (o: StoredOp) => nowMs - (Date.parse(o.updatedAt) || 0)
  const past = (o: StoredOp) => !!safe && BigInt(o.safeNonce!) < BigInt(safe.nonce)
  const over = (o: StoredOp) => age(o) > LOST_MS || (o.safeNonce !== undefined && (spent.has(o.safeNonce) || (past(o) && o.pastAt !== undefined && nowMs - o.pastAt > UNREAD_MS)))
  return ops.filter((o) => {
    if (o.lateIncluded || !(isEngine(o) || isOwner(o))) return false
    if (o.state === 'submitted') return true
    if (o.state === 'proposed') return isEngine(o) ? !(nowMs - Date.parse(o.updatedAt) >= PROPOSAL_STALE_MS) : age(o) < LOST_MS
    return unreadOwner(o) && !over(o)
  })
}

/**
 * An owner op the Safe ran and counted that did not do its job. One that reverted whole left its nonce, and what took it is
 * another transaction: a withdrawal whose receipt was not read, for one.
 */
const ranAndFailed = (o: StoredOp): boolean => o.state === 'failed' && o.block !== undefined && (o.nonceSpent === true || o.code === 'RENEWAL_PARTLY_REVOKED')

/** USDC a buy spent: the size it was sent with, which can be under the one decided. */
function spentBy(o: StoredOp): bigint {
  if (!isEngine(o) || !o.hold || o.tokenIn !== 'USDC') return 0n
  const asked = BigInt(o.amountIn ?? '0')
  return o.quotedIn === undefined ? asked : min(asked, BigInt(o.quotedIn))
}

/**
 * HB-10: what is left to buy at `atBlock`, never below zero: deposits, ops and cuts in block order, each once. A buy that is
 * written in several rows (otto/mamoru#624: signed again and again, one landing) is the one of its hash. No row says less
 * than it spent (`spentBy`), so the least of them is nearest to it: a larger one would count as bought what was not.
 */
export function dueOf(open: HoldOpen, ops: readonly StoredOp[], atBlock: number): bigint {
  const events: { block: number; rank: number; add?: bigint; take?: bigint; cap?: bigint }[] = [
    ...open.added.filter((a) => a.block <= atBlock).map((a) => ({ block: a.block, rank: 0, add: BigInt(a.amount) })),
    ...(open.cuts ?? []).map((c) => ({ block: c.block, rank: 2, cap: BigInt(c.due) })),
  ]
  const taken = new Map<string, { block: number; take: bigint }>()
  for (const o of ops) {
    if (!done(o) || o.block <= open.block || o.block > atBlock) continue
    const take = isOwner(o) ? BigInt(o.holdOut?.due ?? '0') : spentBy(o)
    const op = (isEngine(o) && o.userOpHash?.toLowerCase()) || o.opId
    const other = taken.get(op)
    if (take > 0n) taken.set(op, { block: Math.min(o.block, other?.block ?? o.block), take: other ? min(take, other.take) : take })
  }
  for (const t of taken.values()) events.push({ ...t, rank: 1 })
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
export function unknownOp(book: Pick<HoldBook, 'counters' | 'signers'>, ops: readonly StoredOp[], now: Counters, nowMs: number): string | null {
  const at = safeAtOf(now.safe, book)
  const onTheWay = new Set(unsettledOps(ops, nowMs, at))
  const engine = new Set<string>()
  const safe = new Set<string>(at.signers)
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

type Found = Pick<DepositRow, 'block' | 'amountUsdc' | 'txHash'>

/**
 * The deposits after the mark and up to `through`, less what withdrawals took from them (HB-13, HB-14); never a transfer of
 * an op of the account's own. A withdrawal takes only from what there was when it was prepared, the oldest first: what it
 * says it took and none of those covers comes off no later one. `carry`: what came off for each withdrawal after `through`.
 */
function notCounted(open: HoldOpen, found: readonly Found[], ops: readonly StoredOp[], through: bigint): { left: bigint[]; carry: Record<string, string> } {
  const own = new Set(ops.flatMap((o) => (o.txHash ? [o.txHash.toLowerCase()] : [])))
  const mark = BigInt(open.mark)
  const deposits = found
    .filter((d) => BigInt(d.block) > mark && BigInt(d.block) <= through && !own.has(d.txHash.toLowerCase()))
    .map((d) => ({ block: Number(d.block), left: BigInt(d.amountUsdc) }))
    .sort((a, b) => a.block - b.block)
  const carry: Record<string, string> = {}
  const took = ops.filter((o): o is StoredOp & { block: number } => isOwner(o) && done(o) && BigInt(o.block) > mark && !!o.holdOut?.fresh)
  for (const o of took.sort((a, b) => a.block - b.block)) {
    let fresh = BigInt(o.holdOut!.fresh!)
    const before = min(fresh, BigInt(open.carry?.[o.opId] ?? '0'))
    fresh -= before
    let off = before
    const until = Math.min(o.block, o.holdOut!.through ?? o.block)
    for (const d of deposits) {
      if (d.block > until) break
      const part = min(fresh, d.left)
      d.left -= part
      fresh -= part
      off += part
    }
    if (off > 0n && BigInt(o.block) > through) carry[o.opId] = off.toString()
  }
  return { left: deposits.map((d) => d.left), carry }
}
const sumOf = (xs: readonly bigint[]) => xs.reduce((s, x) => s + x, 0n)

/**
 * HB-13: `open` with the deposits up to `through` counted; the same one when there is none. Never with an operation of the
 * account unsettled: a transfer of its own cannot be told from a deposit yet, nor what a withdrawal took from one. `shareBps`: the held share.
 */
export function countDeposits(open: HoldOpen, found: readonly Found[], ops: readonly StoredOp[], through: bigint, shareBps: number, nowMs: number, safe?: SafeAt): HoldOpen {
  if (through <= BigInt(open.mark) || unsettledOps(ops, nowMs, safe).length) return open
  const { left, carry } = notCounted(open, found, ops, through)
  if (!left.length) return open
  const partOf = (x: bigint) => (x * BigInt(shareBps)) / 10_000n
  const add = partOf(sumOf(left))
  // As it was then: a cut after `through` lowers what is left now, not what was waiting.
  const waiting = dueOf({ ...open, cuts: open.cuts?.filter((c) => c.block <= Number(through)) }, ops, Number(through))
  const { carry: _before, ...rest } = open
  return {
    ...rest,
    mark: through.toString(),
    ...(Object.keys(carry).length ? { carry } : {}),
    ...(add > 0n ? { added: [...open.added, { block: Number(through), amount: add.toString(), ...(left.some((x) => partOf(x) > 0n && partOf(x) >= waiting) ? { day: true as const } : {}) }] } : {}),
  }
}

/** The deposits up to `through` not counted yet, final or still arriving, less what withdrawals took from them (HB-13, HB-14). */
export const freshDeposits = (open: HoldOpen, found: readonly Found[], ops: readonly StoredOp[], through: bigint): bigint => sumOf(notCounted(open, found, ops, through).left)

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
  for (const a of open.added) if (a.day) later(a.block, `added@${a.block}`)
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
  if (b.signers !== undefined && !(Array.isArray(b.signers) && b.signers.every((s) => !!s && typeof s === 'object' && whole(s.nonce) && typeof s.hash === 'string' && Number.isFinite(s.at) && (s.ran === undefined || s.ran === true) && (s.pastAt === undefined || Number.isFinite(s.pastAt))))) return false
  const o = b.open as Partial<HoldOpen> | null | undefined
  return o === undefined || (!!o && Number.isSafeInteger(o.block) && whole(o.due) && whole(o.mark) && listOf(o.added, 'amount') && (o.carry === undefined || (!!o.carry && typeof o.carry === 'object' && Object.values(o.carry).every(whole))) && (o.cuts === undefined || listOf(o.cuts, 'due')))
}

/** HB-17: the book is not believed from here on. The first reason stays. */
export function doubtBook(book: HoldBook, why: string, at: string): HoldBook {
  return book.doubt ? book : { ...book, doubt: { at, why } }
}

/**
 * HB-17: a person clears the doubt with what was left to buy (raw USDC, 0 when that cannot be shown). Counters and deposits
 * start again at `block`. `row`: the choice in force; the owner does not have to choose again. A change of signers still on
 * its way stays.
 */
export function clearDoubt(book: HoldBook, p: { due: bigint; counters: Counters; block: number; row: number }): HoldBook {
  const signers = (book.signers ?? []).filter((s) => BigInt(s.nonce) >= BigInt(p.counters.safe))
  return { row: p.row > book.row ? p.row : book.row, counters: p.counters, ...(signers.length ? { signers } : {}), open: { block: p.block, due: p.due.toString(), mark: p.block.toString(), added: [] } }
}

/**
 * HB-14: how a withdrawal of `total` splits, raw USDC. `held`: the held token at the TWAP; `rest`: everything else, the USDC
 * of `due` and the savings included. What fits in deposits not counted yet comes whole from the USDC and the vault. Of what
 * is above it, the held side gives the part it is of the account: `due` first, then a sale that brings at least `sell`.
 * `partial`: a vault did not answer, so nobody knows what part that is. Only `due` is taken, which leaves less to buy, and
 * nothing is sold for the proportion.
 */
export function splitWithdrawal(p: { total: bigint; held: bigint; rest: bigint; due: bigint; fresh: bigint; partial?: boolean }): { due: bigint; fresh: bigint; sell: bigint } {
  const fresh = min(p.total, p.fresh)
  const above = p.total - fresh
  const account = p.held + p.rest - min(p.rest, p.fresh)
  if (above === 0n || account === 0n) return { due: 0n, fresh, sell: 0n }
  if (p.partial) return { due: min(above, p.due), fresh, sell: 0n }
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
  /** `split`: the block its balances were read at, and the mark of the book then. */
  block?: number
  mark?: string
  /** The deposits could not be read up to it: `fresh` is the USDC on the Safe that is not due, whatever brought it. */
  unread?: true
}

/** The newest op of the hold step, whatever became of it. */
export const lastHoldOp = (ops: readonly StoredOp[]): string | null => ops.findLast((o) => isEngine(o) && o.hold)?.opId ?? null

/**
 * HB-14: the account has one operation at a time. The ops that are in the way of an owner transaction signed for the nonce
 * of `safe`: every unsettled one but the owner's own for that same nonce, which it replaces (only one of the two can execute).
 */
export function inTheWay(ops: readonly StoredOp[], safe: SafeAt, nowMs: number): StoredOp[] {
  return unsettledOps(ops, nowMs, safe).filter((o) => !(isOwner(o) && (o.safeNonce === undefined || o.safeNonce === safe.nonce)))
}

/** An op of the account landed in a later block than this one: a balance read there is not the account's any more. */
export const movedSince = (ops: readonly StoredOp[], block: number): boolean => ops.some((o) => (isEngine(o) || isOwner(o)) && o.block !== undefined && o.block > block)
