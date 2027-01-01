// otto/mamoru#682: what was approved shows as done the moment it is signed. What is being sent (lib/lost-answer.ts keeps it from
// before it leaves, so a reload and another tab have it too) is a row of the history like any other, and the money that left is
// out of the figures before the reading that says so arrives. What protects the account is never shown ahead: a signer, a
// recovery, a recovery file, the permission that Stop takes away.
import type { FundingView, OpView } from '@mamoru/domain'
import type { VsIdleView } from '../api/client.ts'
import { inHistory, isOver, ownSeq, ROW, type LostSend } from './lost-answer.ts'
import type { Split } from './money.ts'
import { neverSigned, TERMINAL } from './ops.ts'

/** The row that stands for an approval until its operation is known: after every other one of the owner's. */
export const sentId = (prepareId: string): string => `own-${Number.MAX_SAFE_INTEGER}-sent:${prepareId}`
/** When each of them left, by the clock of this browser: that of its operation is the operator's. */
const leftAt = new Map<string, number>()
const sentAt = (o: OpView): number => leftAt.get(o.prepareId ?? '') ?? Date.parse(o.updatedAt)
/** One name for a row, while it is being sent and once it has its operation: nothing moves or glows again when it comes. */
export const rowKey = (op: OpView): string => (op.prepareId === undefined ? op.opId : sentId(op.prepareId))
/** Whether `op` is the row `id`, now or while it was being sent. */
export const isRow = (op: OpView, id: string): boolean => op.opId === id || rowKey(op) === id
export const isSent = (op: OpView): boolean => op.prepareId !== undefined && op.opId === sentId(op.prepareId)

/** One that was sent and never seen in a block is not counted for ever. */
const OPEN_MS = 30 * 60_000

/** Its answer was lost, and nobody knows yet: its row says that it is being checked. */
export const CHECKING = 'CHECKING'

export function sentRow(l: Pick<LostSend, 'id' | 'kind' | 'at' | 'amountUsdc' | 'state'>): OpView {
  return { opId: sentId(l.id), kind: ROW[l.kind as keyof typeof ROW], state: 'submitted', updatedAt: new Date(l.at).toISOString(), prepareId: l.id, ...(l.amountUsdc ? { amountUsdc: l.amountUsdc } : {}), ...(l.state === 'lost' ? { code: CHECKING } : {}) }
}
/** The history with what is being sent, or looked for, on top. */
export function withSent(ops: readonly OpView[], sends: readonly LostSend[]): readonly OpView[] {
  for (const l of sends) leftAt.set(l.id, l.at)
  const rows = sends.filter((l) => inHistory(l.kind) && !ops.some((o) => o.prepareId === l.id))
  return rows.length ? [...rows.map((l) => sentRow(l)), ...ops] : ops
}
/** What is on its way out, from the signature until it is confirmed: one line for all of it, with no name of its own where there are two. Not one that is being checked, which has its own line. */
export function goingOut(ops: readonly OpView[], now: number = Date.now()): OpView | null {
  const all = ops.filter((o) => o.kind === 'transfer' && ownSeq(o.opId) !== null && !TERMINAL.has(o.state) && o.code !== CHECKING && !neverSigned(o) && now - sentAt(o) < OPEN_MS)
  return all.length < 2 ? (all[0] ?? null) : { ...all[0]!, opId: '', asset: undefined, amountUsdc: all.reduce((a, o) => a + BigInt(o.amountUsdc ?? 0), 0n).toString() }
}

/** What the owner asked for and the account does not have yet: on its way, or done after the reading `f`. Not one that is being checked. */
export const askedFor = (ops: readonly OpView[], kind: OpView['kind'], f: { block: number }): boolean =>
  ops.some((o) => o.kind === kind && ownSeq(o.opId) !== null && (o.state === 'confirmed' ? !!o.block && o.block > f.block : o.state !== 'failed' && o.code !== CHECKING && !neverSigned(o)))

// ---- the approval that a renewal signed ------------------------------------------------------------------------------

/** The approval on screen that a renewal signed, and that renewal. `until`: it ended, and everything read by then may be from before it. */
export type Signed = { key: string; opId: string; until?: number }
/**
 * What is noted of it, each time something is read. The approval that is on screen steps aside from the moment its renewal is on its way, from
 * here or from elsewhere. It is back if that one failed or was never sent, and otto/mamoru#685: an approval that the account still brings when it
 * is read after the renewal ended is another one, also if it was on screen by the time this page heard of the renewal.
 */
export function signedNow(was: Signed | null, now: { key: string | null; /** The renewal on its way. */ sent: OpView | null; ops: readonly OpView[]; /** What is kept of those that left. */ sends: readonly LostSend[]; opsAt: number; readAt: number }): Signed | null {
  const s = now.sent && now.key && !(was && isRow(now.sent, was.opId)) ? { key: now.key, opId: rowKey(now.sent) } : was
  if (!s || (now.sent && isRow(now.sent, s.opId))) return s && s.until !== undefined ? { key: s.key, opId: s.opId } : s
  const op = now.ops.find((o) => isRow(o, s.opId))
  if (op?.state === 'failed' || now.sends.some((l) => isOver(l) && sentId(l.id) === s.opId)) return null
  if (s.until === undefined) return { ...s, until: Math.max(now.opsAt, now.readAt) }
  // One that the history does not have either was not sent, or is not in it yet.
  return (op ? now.readAt : Math.min(now.opsAt, now.readAt)) > s.until ? null : s
}

// ---- the money -------------------------------------------------------------------------------------------------------

/** A reading of the account: its money, the block it is of, and when it got here. */
export type Reading = { total: bigint; block: number; at: number }
type Out = { amount: bigint; at: number; block?: number }

/** The withdrawals that a reading may not have yet: with the block that has them, or when they were sent. */
export function outs(ops: readonly OpView[], now: number = Date.now()): Out[] {
  return ops.flatMap((o) => {
    if (o.kind !== 'transfer' || ownSeq(o.opId) === null || !o.amountUsdc || o.state === 'failed' || neverSigned(o)) return []
    const amount = BigInt(o.amountUsdc) + BigInt(o.feeUsdc ?? 0)
    if (o.block !== undefined && o.block !== null) return [{ amount, at: 0, block: o.block }]
    const at = sentAt(o)
    return o.state === 'confirmed' || now - at > OPEN_MS ? [] : [{ amount, at }]
  })
}
const sum = (xs: Out[]): bigint => xs.reduce((a, o) => a + o.amount, 0n)
/** Without a block, a reading from before it was sent does not have it; one from after may. */
const without = (r: Reading, o: Out): boolean => (o.block !== undefined ? r.block < o.block : r.at < o.at)
const unclear = (r: Reading, all: Out[]): Out[] => all.filter((o) => o.block === undefined && r.at >= o.at)
/**
 * How much of what left is still in `now`. Where its block is not known yet, the last reading from before it was sent
 * (`before`) says whether the money went already; with none, `now` is believed.
 */
export function stillIn(now: Reading, all: Out[], before: Reading | null): bigint {
  const sure = sum(all.filter((o) => without(now, o)))
  const open = sum(unclear(now, all))
  if (open === 0n || !before || unclear(before, all).length) return sure
  const over = now.total - sure - (before.total - sum(all.filter((o) => without(before, o))))
  return sure + (over <= 0n ? 0n : over < open ? over : open)
}
/** The reading to compare the next ones with. */
export const lastClear = (now: Reading, all: Out[], before: Reading | null): Reading | null => (unclear(now, all).length ? before : now)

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
 * The earnings are read apart, minutes behind: what left after them is out of the value and of the deposits alike. `total`: what
 * the account has now, which says it for one that left while they were being read.
 */
export function vsIdleLess(v: VsIdleView | null, ops: readonly OpView[], total: bigint, now: number = Date.now()): VsIdleView | null {
  const asOf = Date.parse(v?.asOf ?? '')
  if (!v || Number.isNaN(asOf)) return v
  const since = (ms: number) => Number(sum(outs(ops.filter((o) => Date.parse(o.updatedAt) > asOf - ms && now - Date.parse(o.updatedAt) < OPEN_MS), now))) / 1e6
  const [sure, all] = [since(0), since(SPAN_MS)]
  const out = all > sure && (v.valueUsd ?? 0) - sure - Number(total) / 1e6 > (all - sure) / 2 ? all : sure
  if (!out) return v
  const cut = (n: number) => Math.max(0, Math.round((n - out) * 1e6) / 1e6)
  return {
    ...v,
    ...(v.valueUsd != null ? { valueUsd: cut(v.valueUsd) } : {}),
    ...(v.values?.length ? { values: v.values.map((p, i, all) => (i === all.length - 1 ? { ...p, usd: cut(p.usd) } : p)) } : {}),
    netDeposited: { ...v.netDeposited, usd: Math.round((v.netDeposited.usd - out) * 1e6) / 1e6 },
  }
}
