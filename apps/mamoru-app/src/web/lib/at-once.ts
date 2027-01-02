// otto/mamoru#682: what was approved shows as done the moment it is signed. What is being sent (lib/lost-answer.ts keeps it from
// before it leaves, so a reload and another tab have it too) is a row of the history like any other, and the money that left is
// out of the figures before the reading that says so arrives. What protects the account is never shown ahead: a signer, a
// recovery, a recovery file, the permission that Stop takes away.
import type { FundingView, OpView } from '@mamoru/domain'
import type { VsIdleView } from '../api/client.ts'
import { leftAt } from './kept.ts'
import { inHistory, isOver, ROW, type Answered, type LostSend } from './lost-answer.ts'
import type { Split } from './money.ts'
import { laterOnes, OPEN_MS, ownSeq, preparedAt, TERMINAL, underWay } from './ops.ts'

/** The row that stands for an approval until its operation is known: after every other one of the owner's. */
export const sentId = (prepareId: string): string => `own-${Number.MAX_SAFE_INTEGER}-sent:${prepareId}`
/** One name for a row, while it is being sent and once it has its operation: nothing moves or glows again when it comes. */
export const rowKey = (op: OpView): string => (op.prepareId == null ? op.opId : sentId(op.prepareId))
/** Whether `op` is the row `id`, now or while it was being sent. */
export const isRow = (op: OpView, id: string): boolean => op.opId === id || rowKey(op) === id
export const isSent = (op: OpView): boolean => op.prepareId != null && op.opId === sentId(op.prepareId)

/** Its answer was lost, and nobody knows yet: its row says that it is being checked. */
export const CHECKING = 'CHECKING'

export function sentRow(l: Pick<LostSend, 'id' | 'kind' | 'at' | 'amountUsdc' | 'state'>): OpView {
  return { opId: sentId(l.id), kind: ROW[l.kind as keyof typeof ROW], state: 'submitted', updatedAt: new Date(l.at).toISOString(), prepareId: l.id, ...(l.amountUsdc ? { amountUsdc: l.amountUsdc } : {}), ...(l.state === 'lost' ? { code: CHECKING } : {}) }
}
/** Whether the history that was read has it: by its approval, or by its operation where that does not say it. */
const hasIt = (ops: readonly OpView[], l: LostSend | Answered): boolean => ops.some((o) => o.prepareId === l.id || (l.state === 'answered' && o.opId === l.op.opId))
/** The history with what is being sent or looked for on top, and what was answered since it was read. */
export function withSent(ops: readonly OpView[], sends: readonly (LostSend | Answered)[]): readonly OpView[] {
  for (const { id, at, accountKey } of sends) leftAt.set(id, { at, accountKey })
  const rows = sends.filter((l) => inHistory(l.kind) && !hasIt(ops, l))
  return rows.length ? [...rows.map((l) => (l.state === 'answered' ? { ...l.op, prepareId: l.id } : sentRow(l))), ...ops] : ops
}
const OFTEN_MS = 5 * 60_000
/** How often the history is read while it does not have yet what was answered: until it does, or that is not kept any more (a day). */
export function owedTo(ops: readonly OpView[], sends: readonly (LostSend | Answered)[], now: number = Date.now()): number | false {
  const owed = sends.filter((l) => l.state === 'answered' && !hasIt(ops, l))
  return owed.length ? (owed.some((l) => now - l.at < OFTEN_MS) ? 4_000 : 60_000) : false
}

/** What is on its way out, from the signature until it is confirmed: one line for all of it, with no name of its own where there are two. Not one that is being checked, which has its own line. */
export function goingOut(ops: readonly OpView[], now: number = Date.now()): OpView | null {
  const all = ops.filter((o) => o.kind === 'transfer' && ownSeq(o.opId) !== null && o.code !== CHECKING && underWay(o, now))
  return all.length < 2 ? (all[0] ?? null) : { ...all[0]!, opId: '', asset: undefined, amountUsdc: all.reduce((a, o) => a + BigInt(o.amountUsdc ?? 0), 0n).toString() }
}

/** What the owner asked for and the account does not have yet: on its way, or done after the reading `f`. Not one that is being checked. */
export const askedFor = (ops: readonly OpView[], kind: OpView['kind'], f: { block: number }, now: number = Date.now()): boolean =>
  ops.some((o) => o.kind === kind && ownSeq(o.opId) !== null && (o.state === 'confirmed' ? !!o.block && o.block > f.block : o.code !== CHECKING && underWay(o, now)))

/** A withdrawal is on its way, or went out after the reading `f`: the account has less than it says. */
export const leftAfter = (ops: readonly OpView[], f: { block: number }, now: number = Date.now()): boolean => askedFor(ops, 'transfer', { block: f.block > 0 ? f.block : Infinity }, now)
/** USDC that a wallet sent from this page is not in the reading `f` yet: with no block, it is still on its way. */
export const stillComing = (sent: { block?: number } | null, f: { block: number } | null | undefined): boolean => sent !== null && !(sent.block !== undefined && !!f && f.block >= sent.block)
/** USDC arrived after the reading `f`: the account has more than it says. */
export const arrivedAfter = (ops: readonly OpView[], f: { block: number }): boolean => f.block > 0 && ops.some((o) => o.kind === 'deposit' && !!o.block && o.block > f.block)

/** Something of the owner's ended after the block of the last reading: the account is read again soon, as while it was on its way. */
export const behind = (ops: readonly OpView[], block: number | undefined, now: number = Date.now()): boolean =>
  block !== undefined && ops.some((o) => ownSeq(o.opId) !== null && o.state === 'confirmed' && !!o.block && o.block > block && now - Date.parse(o.updatedAt) < OPEN_MS)

// ---- a withdrawal that failed: its money is back ---------------------------------------------------------------------

/** What this page said of each withdrawal that it showed as gone: `out` until it says what came of it, and then the ones that there were when it said that it failed. */
export type Heard = ReadonlyMap<string, 'out' | ReadonlySet<string>>
/** Each time that the page is drawn. `told`: the failures that are on the screen. */
export function heardOf(was: Heard, ops: readonly OpView[], told: readonly OpView[], now: number = Date.now()): Heard {
  const all = new Map(was)
  for (const o of ops) if (o.kind === 'transfer' && ownSeq(o.opId) !== null && underWay(o, now) && !all.has(rowKey(o))) all.set(rowKey(o), 'out')
  for (const o of told) if (o.kind === 'transfer' && typeof (all.get(rowKey(o)) ?? 'out') === 'string') all.set(rowKey(o), new Set(ops.map(rowKey)))
  return all
}
/** Whether its failure is still to be said: this page showed it as gone, and no other one was approved since it was heard of. */
export function stillToSay(op: OpView, ops: readonly OpView[], heard: Heard): boolean {
  const at = heard.get(rowKey(op))
  return op.state === 'failed' && at !== undefined && (at === 'out' || laterOnes(op, ops).every((o) => at.has(rowKey(o))))
}

// ---- the approval that a renewal signed ------------------------------------------------------------------------------

/** The approval on screen that a renewal signed, and that renewal. `until`: it ended, and everything read by then may be from before it. */
export type Signed = { key: string; opId: string; until?: number }
/**
 * What is noted of it, each time something is read. The approval that is on screen steps aside from the moment its renewal is on its way, from
 * here or from elsewhere. It is back if that one failed or was never sent, and otto/mamoru#685: an approval that the account still brings when it
 * is read after the renewal ended is another one, also if it was on screen by the time this page heard of the renewal. After it is both: of its
 * block or a later one, as an older reading can arrive last, and here after its end was known, as the account says it some seconds after its block.
 */
export function signedNow(was: Signed | null, now: { key: string | null; /** The renewal on its way. */ sent: OpView | null; ops: readonly OpView[]; /** What is kept of those that left. */ sends: readonly LostSend[]; opsAt: number; readAt: number; /** The block of that reading. */ block: number }): Signed | null {
  const s = now.sent && now.key && !(was && isRow(now.sent, was.opId)) ? { key: now.key, opId: rowKey(now.sent) } : was
  if (!s || (now.sent && isRow(now.sent, s.opId))) return s && s.until !== undefined ? { key: s.key, opId: s.opId } : s
  const op = now.ops.find((o) => isRow(o, s.opId))
  if (op?.state === 'failed' || now.sends.some((l) => isOver(l) && sentId(l.id) === s.opId)) return null
  if (s.until === undefined) return { ...s, until: Math.max(now.opsAt, now.readAt) }
  // One that the history does not have either was not sent, or is not in it yet.
  return (op ? now.readAt : Math.min(now.opsAt, now.readAt)) > s.until && now.block >= (op?.block ?? 0) ? null : s
}

// ---- the money -------------------------------------------------------------------------------------------------------

/** A reading of the account: its money, the block it is of, and when it got here. */
export type Reading = { total: bigint; block: number; at: number }
type Out = { amount: bigint; at: number; block?: number }

/**
 * The withdrawals that a reading may not have yet: with the block that has them, or when they were sent. One that another browser sent says that by
 * the operator's clock, which is not the one of the readings: any of them may have it, and what was read is believed.
 */
export function outs(ops: readonly OpView[], now: number = Date.now()): Out[] {
  return ops.flatMap((o) => {
    if (o.kind !== 'transfer' || ownSeq(o.opId) === null || !o.amountUsdc || !(o.state === 'confirmed' || underWay(o, now))) return []
    const amount = BigInt(o.amountUsdc) + BigInt(o.feeUsdc ?? 0)
    if (o.block != null) return [{ amount, at: 0, block: o.block }]
    return o.state === 'confirmed' ? [] : [{ amount, at: leftAt.get(o.prepareId ?? '')?.at ?? 0 }]
  })
}
const sum = (xs: Out[]): bigint => xs.reduce((a, o) => a + o.amount, 0n)
/** Without a block, a reading from before it was sent does not have it; one from after may. */
const without = (r: Reading, o: Out): boolean => (o.block !== undefined ? r.block < o.block : r.at < o.at)
const unclear = (r: Reading, all: Out[]): Out[] => all.filter((o) => o.block === undefined && r.at >= o.at)
/** Those that can be compared: with no block and sent from elsewhere, nothing says which readings are from before it. */
const placed = (all: Out[]): Out[] => all.filter((o) => o.block !== undefined || o.at > 0)
/**
 * How much of what left is still in `now`. Where its block is not known yet, the last reading from before it was sent
 * (`before`) says whether the money went already; with none, `now` is believed.
 */
export function stillIn(now: Reading, left: Out[], before: Reading | null): bigint {
  const all = placed(left)
  const sure = sum(all.filter((o) => without(now, o)))
  const open = sum(unclear(now, all))
  if (open === 0n || !before || unclear(before, all).length) return sure
  const over = now.total - sure - (before.total - sum(all.filter((o) => without(before, o))))
  return sure + (over <= 0n ? 0n : over < open ? over : open)
}
/** What the account has now is a guess: one of them has no block yet, and the reading is from after it left, with it or without it. */
export const isGuess = (now: Reading, all: Out[]): boolean => unclear(now, all).length > 0
/**
 * The reading to compare the next ones with. While it is held, what arrives is added to it: it is there with the withdrawal, and would hide later
 * that this one is gone. `gone`: those that left between the two by their blocks.
 */
export function lastClear(now: Reading, left: Out[], before: Reading | null): Reading | null {
  const all = placed(left)
  if (!unclear(now, all).length) return now
  if (!before) return null
  const gone = sum(all.filter((o) => o.block !== undefined && without(before, o) && !without(now, o)))
  return now.total + gone > before.total ? { ...before, total: now.total + gone } : before
}

export const less = (v: bigint, out: bigint): bigint => (v > out ? v - out : 0n)
/** What can be withdrawn next, with what left already out. */
export const splitLess = (s: Split, out: bigint): Split => (out === 0n ? s : { ...s, total: less(s.total, out), maxWithdraw: less(s.maxWithdraw, out) })
/**
 * The account as its breakdown shows it: what left is out of the USDC that sits idle, which pays first. What a position paid is not told
 * apart before the account is read again.
 */
export function lessIdle(f: FundingView, out: bigint, chainId: number): FundingView {
  const take = out < BigInt(f.usdc) ? out : BigInt(f.usdc)
  if (take === 0n) return f
  const cut = (v: string) => less(BigInt(v), take).toString()
  const usdc = <T extends { token: string; amount: string; valueUsdc: string; held?: boolean }>(idle: T[]): T[] => idle.map((t) => (t.token === 'USDC' && !t.held ? { ...t, amount: cut(t.amount), valueUsdc: cut(t.valueUsdc) } : t))
  return {
    ...f,
    usdc: cut(f.usdc),
    ...(f.idle ? { idle: usdc(f.idle) } : {}),
    ...(f.money ? { money: { ...f.money, totalUsdc: cut(f.money.totalUsdc), chains: f.money.chains.map((c) => (c.chainId === chainId ? { ...c, idle: usdc(c.idle) } : c)) } } : {}),
  }
}
/** A reading carries the time it ended and the block it began with, as far apart as this (READ_SPAN_S in api/flow-cover.ts). */
const SPAN_MS = 11 * 60_000
/**
 * The earnings are read apart, minutes behind, and can be from long before: what left after them is out of the value and of the deposits alike, for
 * as long as they are not read again. The block of the withdrawal and theirs say whether they have it. Where one of the two is not known, a
 * withdrawal leaves between its approval was prepared and it was seen confirmed, both by Mamoru's clock, as theirs: they do not have one prepared
 * after them, and have one confirmed well before. For the ones in between, the newest first, `total` says it, what the account has now: as many of
 * them are out as bring the value nearest to it. Null: not known, and then only the sure ones.
 */
export function vsIdleLess(v: VsIdleView | null, ops: readonly OpView[], total: bigint | null, now: number = Date.now()): VsIdleView | null {
  if (!v) return v
  const asOf = Date.parse(v.asOf ?? '')
  const theirs = v.block ?? 0
  /** Whether they have it; null: in between. With neither their block nor their time, they are shown as they are. */
  const had = (o: OpView, block: number | undefined): boolean | null => {
    if (block !== undefined && theirs > 0) return block <= theirs
    if (Number.isNaN(asOf)) return true
    if (asOf < (preparedAt(o.prepareId) ?? 0)) return false
    return TERMINAL.has(o.state) && asOf >= Date.parse(o.updatedAt) + SPAN_MS ? true : null
  }
  const left = ops
    .flatMap((o) => outs([o], now).map(({ amount, block }) => ({ usd: Number(amount) / 1e6, seq: ownSeq(o.opId)!, had: had(o, block) })))
    .filter((o) => o.had !== true)
    .sort((a, b) => b.seq - a.seq)
  const more = total === null || v.valueUsd == null ? null : v.valueUsd - Number(total) / 1e6
  let out = left.filter((o) => o.had === false).reduce((a, o) => a + o.usd, 0)
  let all = out
  for (const o of left) {
    if (o.had === false || more === null) continue
    all += o.usd
    if (Math.abs(more - all) < Math.abs(more - out)) out = all
  }
  if (!out) return v
  const cut = (n: number) => Math.max(0, Math.round((n - out) * 1e6) / 1e6)
  return {
    ...v,
    ...(v.valueUsd != null ? { valueUsd: cut(v.valueUsd) } : {}),
    ...(v.values?.length ? { values: v.values.map((p, i, all) => (i === all.length - 1 ? { ...p, usd: cut(p.usd) } : p)) } : {}),
    netDeposited: { ...v.netDeposited, usd: Math.round((v.netDeposited.usd - out) * 1e6) / 1e6 },
  }
}
