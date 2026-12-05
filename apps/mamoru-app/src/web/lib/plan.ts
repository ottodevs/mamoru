import type { FundingView, OpView } from '@mamoru/domain'
import { formatAmount } from './format.ts'
import { usd } from './money.ts'
import { historyEntries, MOVE_WINDOW_MS, moveState, rangeLabel, stepOf, type Move } from './moves.ts'
import { poolTokens } from './positions.ts'

// otto/mamoru#486 (8.2, mockup v32): what Mamoru is doing now, as a plan inside Working capital. The engine decides one
// step per review (close, then a swap if the token amounts need it, then the open), so no plan exists ahead of the
// steps: the plan is the move's own shape, filled in from the ops the operator already serves (GET /ops) as each step
// is decided. When the move is done it is the one grouped History row (historyEntries, otto/mamoru#219).

export type PlanStep = { text: string; state: 'done' | 'now' | 'next' }

export type Plan = {
  /** The move's id (its close): the History row it becomes. */
  id: string
  /** Working capital's status line while the plan runs. */
  line: string
  /** The block's title. */
  title: string
  steps: PlanStep[]
  /** 1-based index of the step running now (the last one once every step is done). */
  at: number
}

/** "WETH / USDC": the pool's tokens in its own order, as Working capital names the position. */
export const pair = (pool: string | undefined) => poolTokens(pool).join(' / ')

/** "41.20 USDC" (dollars with cents), "0.0115 WETH". */
const amount = (raw: string, token: string) => (token === 'USDC' || token === 'USDT' || token === 'EURC' ? `${usd(raw)} ${token}` : formatAmount(raw, token))

function swapText(op: OpView): string {
  if (!op.tokenIn || !op.tokenOut) return 'Swap to balance the two tokens'
  const from = op.amountIn ? amount(op.amountIn, op.tokenIn) : op.tokenIn
  const to = op.amountOut ? amount(op.amountOut, op.tokenOut) : op.tokenOut
  return `Swap ${from} for ${to}`
}

/** "3,410 – 3,780": the range without its unit. */
function rangeOf(op: OpView, pool: string | undefined): string | null {
  const r = rangeLabel(pool, op.tickLower, op.tickUpper)
  return r ? r.split(' ').slice(0, 3).join(' ') : null
}

function openText(op: OpView | null, m: Move): string {
  if (m.why === 'merge') return 'Add it to the other position'
  const r = op ? rangeOf(op, m.pool) : null
  return r ? `Put it back in ${r}` : 'Put it back in a new range'
}

const stateOf = (op: OpView): PlanStep['state'] => (op.state === 'confirmed' ? 'done' : 'now')

/**
 * The steps of a range move, oldest first: the close, each swap, the open. Before a swap or an open was decided, the
 * step that comes next stands in for it (a swap only until the open shows up without one).
 */
export function moveSteps(m: Move): PlanStep[] {
  const close: PlanStep = { text: m.why === 'merge' ? 'Take the second position out' : 'Take the position out of the old range', state: stateOf(m.close) }
  const swaps = m.ops.filter((o) => stepOf(o) === 'enter_swap').map((o): PlanStep => ({ text: swapText(o), state: stateOf(o) }))
  // A merge adds to the position that stays: no swap is planned for it.
  if (!swaps.length && !m.open && m.why !== 'merge') swaps.push({ text: 'Swap to balance the two tokens', state: 'next' })
  const open: PlanStep = { text: openText(m.open, m), state: m.open ? stateOf(m.open) : 'next' }
  const steps = [close, ...swaps, open]
  // The first step not done is the one running now, even before its op exists (the engine is deciding it).
  const first = steps.findIndex((s) => s.state !== 'done')
  if (first >= 0 && steps[first]!.state === 'next') steps[first] = { ...steps[first]!, state: 'now' }
  return steps
}

/** "1 of 3 · Take the position out of the old range". */
export function stepLabels(steps: readonly PlanStep[]): string[] {
  return steps.map((s, i) => `${i + 1} of ${steps.length} · ${s.text}`)
}

/** Ops the plan reads: every engine op that was not dropped (proposed and submitted ones are in flight). */
function liveOps(ops: readonly OpView[]): OpView[] {
  return ops.filter((o) => o.state !== 'failed')
}

/**
 * The move Mamoru is working through now, as a plan; null when none is. A move that has not reopened is live while one
 * of its steps is in flight, or while the engine says it is mid-way (`engine.placing`, or an op in flight in its pool);
 * a close that the engine left (no follow-up) stays a History row.
 */
export function activePlan(ops: readonly OpView[], f: Pick<FundingView, 'progress' | 'engine'> | undefined, now: number = Date.now()): Plan | null {
  const moves = historyEntries(liveOps(ops), now).flatMap((e) => (e.type === 'move' && moveState(e.move) === 'pending' ? [e.move] : []))
  const m = moves.find((x) => x.ops.some((o) => o.state !== 'confirmed') || f?.engine?.placing === true || (f?.progress?.pool !== undefined && f.progress.pool === x.pool))
  if (!m) return null
  const steps = moveSteps(m)
  const now1 = steps.findIndex((s) => s.state === 'now')
  const p = pair(m.pool)
  const merge = m.why === 'merge'
  return {
    id: m.id,
    line: merge ? `Mamoru is merging your two ${p} positions.` : `Mamoru is moving your ${p} pool to a new range.`,
    title: merge ? `Merging the two ${p} positions` : `Moving the ${p} pool to a new range`,
    steps,
    at: now1 >= 0 ? now1 + 1 : steps.length,
  }
}

/**
 * otto/mamoru#549: the pool of the newest range move of the last MOVE_WINDOW_MS, settled or not, when no other op came
 * after it; null otherwise. Money
 * left idle after such a move is money that did not fit its new range, so the status line says it waits to rejoin it.
 */
export function recentMovePool(ops: readonly OpView[], now: number = Date.now()): string | null {
  // Newest first: an op after the move (a deposit, an entry, a harvest) means idle money is no longer only its left-over.
  for (const e of historyEntries(liveOps(ops), now)) {
    if (e.type !== 'move') return null
    if (now - Date.parse(e.move.updatedAt) > MOVE_WINDOW_MS) return null
    return e.move.pool ?? null
  }
  return null
}
