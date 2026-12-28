import type { OpView, StrategyChoiceView } from '@mamoru/domain'
import { decimalsOf, formatAmount } from './format.ts'
import { usd } from './money.ts'
import { pairLabel, poolTokens } from './positions.ts'

// otto/mamoru#219: a range move is three engine ops (close the position, adjust the tokens, open in range) that the
// history used to show as three unrelated rows. Here they become one entry with its reason, its steps and its cost.

export type Step = NonNullable<OpView['step']>

const STEPS: readonly Step[] = ['enter_swap', 'enter_mint', 'increase_liquidity', 'harvest', 'convert', 'rerange', 'reduce', 'close_position', 'bridge_out', 'vault_deposit', 'vault_redeem']

/** The engine's op kind: the row's own `step`, or the opId suffix on rows stored before it existed. Null for owner ops. */
export function stepOf(op: OpView): Step | null {
  if (op.step) return op.step
  if (!op.opId.startsWith('eng-')) return null
  return STEPS.find((s) => op.opId.endsWith(`-${s}`)) ?? null
}

export type Move = {
  /** The closing op's id: stable across polls. */
  id: string
  pool: string | undefined
  /** Oldest first: the close, any swaps, then the open (once it happened). */
  ops: OpView[]
  close: OpView
  open: OpView | null
  why: OpView['why']
  /** The newest step's time: where the entry sorts. */
  updatedAt: string
  /** No open came: a newer close in the pool took over, or the window passed. Failed steps never reach the history. */
  stalled?: boolean
}

/** otto/mamoru#617 (spec 019 ST-15): a change of strategy: every step the engine ran for one choice of the owner, or the choice alone when nothing had to move. */
export type StrategyChange = {
  /** `strategy-<row id of the choice>`: stable across polls. */
  id: string
  strategy: NonNullable<OpView['choice']>['strategy']
  /** Oldest first. */
  ops: OpView[]
  /** `left`: before the end, by a stop or a later choice. A stopped one goes on when Mamoru starts again. `chosen`: no step of it yet, or none needed. */
  state: 'running' | 'done' | 'left' | 'chosen'
  /** The newest step's time: where the entry sorts. */
  updatedAt: string
}

export type Entry = { type: 'op'; op: OpView } | { type: 'move'; move: Move } | { type: 'strategy'; change: StrategyChange }

/** Steps of a move that follow its close: later than this, a swap or an open in the pool is a different decision. */
export const MOVE_WINDOW_MS = 6 * 60 * 60 * 1000

/** Closes this close together in one pool are siblings (two positions in the pool moved by one review), not a takeover. */
export const SIBLING_CLOSE_MS = 30 * 60 * 1000

/** How far before its close a step's `updatedAt` may read (re-stamps): earlier than that, it is not this move's. */
const RESTAMP_SLACK_MS = 10 * 60 * 1000

/**
 * Chain order as a total order (a mixed block/time comparator is not one): rows stored before `block` existed come
 * first by time, then rows on chain by block, then rows not included yet by time. `updatedAt` is rewritten on every
 * state change, so it only orders rows that have no block.
 */
function chainOrder(a: OpView, b: OpView): number {
  const tier = (o: OpView) => (o.block !== undefined ? 1 : o.state === 'confirmed' || o.state === 'failed' ? 0 : 2)
  const ta = tier(a)
  const tb = tier(b)
  if (ta !== tb) return ta - tb
  if (ta === 1 && a.block !== b.block) return a.block! - b.block!
  return a.updatedAt.localeCompare(b.updatedAt)
}

/**
 * Folds every range move into one entry. A move starts at a `rerange` and takes, in the same pool and within
 * MOVE_WINDOW_MS, the swaps that follow it and the open (mint or add) that ends it. Two moves open in one pool take
 * steps oldest first. The ops are one account's on one chain (one sleeve's GET /ops), so the pool name is the key.
 * otto/mamoru#617: what ran for one choice of strategy is one entry too, and never a step of a range move: a close still
 * open when the owner chose does not reopen.
 * `choices`: what the owner chose, so one with no operation of its own is an entry too.
 * Input in any order, output newest first like historyOps.
 */
export function historyEntries(ops: readonly OpView[], now: number = Date.now(), choices: readonly StrategyChoiceView[] = []): Entry[] {
  const asc = [...ops].sort(chainOrder)
  const open = new Map<string, Move[]>()
  const taken = new Set<string>()
  const moves: Move[] = []
  const changes = new Map<number, StrategyChange>()
  const later = (a: string, b: string) => (a.localeCompare(b) >= 0 ? a : b)
  const ms = (o: OpView) => Date.parse(o.updatedAt)
  // A step belongs to a close only if it comes after it: by block when both are on chain; a step not on chain yet
  // follows an included close (its re-stamped time says nothing); an included step never follows a close that is
  // not; without blocks, not clearly before it in time. Always within the window either way, so a stale row that
  // never resolved cannot attach to a move days apart.
  const follows = (op: OpView, close: OpView) => {
    if (Math.abs(ms(op) - ms(close)) > MOVE_WINDOW_MS) return false
    if (op.block !== undefined && close.block !== undefined) return op.block > close.block
    if (close.block !== undefined) return true
    if (op.block !== undefined) return false
    return ms(op) >= ms(close) - RESTAMP_SLACK_MS
  }
  for (const op of asc) {
    const step = stepOf(op)
    if (op.choice) {
      const { id, strategy, done, running } = op.choice
      const c = changes.get(id) ?? { id: `strategy-${id}`, strategy, ops: [], state: done ? 'done' : running ? 'running' : 'left', updatedAt: op.updatedAt }
      c.ops.push(op)
      c.updatedAt = later(c.updatedAt, op.updatedAt)
      changes.set(id, c)
      taken.add(op.opId)
      for (const queue of open.values()) for (const m of queue) m.stalled = true
      open.clear()
      continue
    }
    // Rows stored before pools were tagged (#131) cannot be told apart: they stay single rows.
    if (!op.pool) continue
    const key = op.pool
    const queue = open.get(key) ?? []
    if (step === 'rerange') {
      // A newer close takes over a move that never reopened; a sibling close of the same review waits its turn.
      const kept = queue.filter((m) => {
        if (Math.abs(ms(op) - ms(m.close)) <= SIBLING_CLOSE_MS) return true
        m.stalled = true
        return false
      })
      const m: Move = { id: op.opId, pool: op.pool, ops: [op], close: op, open: null, why: op.why, updatedAt: op.updatedAt }
      moves.push(m)
      taken.add(op.opId)
      // A close that did not go through never opens: it takes no steps (its retry is a close of its own).
      if (op.state === 'failed') m.stalled = true
      open.set(key, op.state === 'failed' ? kept : [...kept, m])
      continue
    }
    if (step !== 'enter_swap' && step !== 'enter_mint' && step !== 'increase_liquidity') continue
    // Past the window a move is over: its later steps belong to another decision.
    while (queue.length && ms(op) - ms(queue[0]!.close) > MOVE_WINDOW_MS) queue.shift()!.stalled = true
    const m = queue[0]
    if (!m || !follows(op, m.close)) continue
    m.ops.push(op)
    m.updatedAt = later(m.updatedAt, op.updatedAt)
    taken.add(op.opId)
    if (step !== 'enter_swap') {
      m.open = op
      queue.shift()
    }
  }
  for (const queue of open.values()) for (const m of queue) if (!m.open && now - Date.parse(m.close.updatedAt) > MOVE_WINDOW_MS) m.stalled = true
  for (const c of choices) if (!changes.has(c.id)) changes.set(c.id, { id: `strategy-${c.id}`, strategy: c.strategy, ops: [], state: 'chosen', updatedAt: c.approvedAt })
  const entries: Entry[] = [
    ...ops.filter((o) => !taken.has(o.opId)).map((op): Entry => ({ type: 'op', op })),
    ...moves.map((move): Entry => ({ type: 'move', move })),
    ...[...changes.values()].map((change): Entry => ({ type: 'strategy', change })),
  ]
  const at = (e: Entry) => (e.type === 'op' ? e.op : e.type === 'move' ? e.move : e.change).updatedAt
  return entries.sort((a, b) => at(b).localeCompare(at(a)))
}

const pair = (pool: string | undefined) => pairLabel(pool).replace(/ /g, '')

/** Settled when its open is confirmed; stalled when a step failed or no open came in time; else still moving. */
export function moveState(m: Move): 'done' | 'pending' | 'stalled' {
  if (m.open?.state === 'confirmed') return 'done'
  if (m.stalled || m.ops.some((o) => o.state === 'failed')) return 'stalled'
  return 'pending'
}

/** The history line of a move. */
export function moveLine(m: Move): string {
  const s = moveState(m)
  if (m.why === 'merge') return s === 'done' ? `Merged your two ${pair(m.pool)} positions` : s === 'stalled' ? `Closed your second ${pair(m.pool)} position` : `Merging your two ${pair(m.pool)} positions`
  if (s === 'stalled') return `Closed your ${pair(m.pool)} range, not reopened yet`
  return s === 'done' ? `Moved your ${pair(m.pool)} range` : `Moving your ${pair(m.pool)} range`
}

/** Why the range moved, in plain words. Rows stored before the engine said why get the general rule. */
export function moveReason(why: OpView['why']): string {
  if (why === 'out') return 'The price left your range. Outside it, the money stops earning fees, so Mamoru closed the position and opened a new one around the current price.'
  if (why === 'edge') return 'The price came close to the edge of your range. Mamoru moved the range so the money keeps earning if the price goes on.'
  if (why === 'widen') return 'Prices got more volatile. Mamoru widened the range so it keeps earning through larger moves.'
  if (why === 'merge') return 'You had two positions in this pool. Mamoru closed one and put its money into a single position, so there is one range to follow.'
  return 'Mamoru moves a range when the price leaves it or comes close to its edge: outside the range, the money stops earning fees.'
}

/** One line per step, in the words of the move. */
export function stepLine(op: OpView, why?: OpView['why']): string {
  const done = op.state === 'confirmed'
  switch (stepOf(op)) {
    case 'rerange':
      if (why === 'out') return done ? 'Closed the out-of-range position' : 'Closing the out-of-range position'
      if (why === 'edge') return done ? 'Closed the position near the edge of its range' : 'Closing the position near the edge of its range'
      if (why === 'merge') return done ? 'Closed the second position' : 'Closing the second position'
      return done ? 'Closed the old position' : 'Closing the old position'
    case 'enter_swap': {
      const out = op.amountOut && op.tokenOut ? `about ${formatAmount(op.amountOut, op.tokenOut)}` : op.tokenOut
      const what = op.tokenIn && op.tokenOut ? `: ${op.amountIn ? formatAmount(op.amountIn, op.tokenIn) : op.tokenIn} to ${out}` : ''
      return `${done ? 'Adjusted' : 'Adjusting'} the token amounts${what}`
    }
    case 'enter_mint':
      return done ? 'Opened a position in range' : 'Opening a position in range'
    case 'increase_liquidity':
      return done ? 'Added to the position in range' : 'Adding to the position in range'
    default:
      return done ? 'Done' : 'In progress'
  }
}

/** Gas a set of ops paid: USDC when every one is priced, else ETH; null when no receipt was read yet. */
export function gasOf(ops: readonly OpView[]): { usdc: bigint | null; wei: bigint; count: number } | null {
  const read = ops.filter((o) => o.facts)
  if (!read.length) return null
  const wei = read.reduce((s, o) => s + BigInt(o.facts!.gasWei), 0n)
  const priced = read.every((o) => o.facts!.gasUsdc !== undefined)
  return { usdc: priced ? read.reduce((s, o) => s + BigInt(o.facts!.gasUsdc!), 0n) : null, wei, count: read.length }
}

/**
 * otto/mamoru#617 (ST-15): what these ops cost in USDC: gas, the pools' fee on each swap and what a swap fell short of its
 * quote. Null while a receipt or its price is missing, or for a swap that cannot be told in USDC: never a part of it as
 * if it were the whole. Ops not on chain yet have cost nothing; null too while none is.
 */
export function costOf(ops: readonly OpView[]): bigint | null {
  const settled = ops.filter((o) => o.state === 'confirmed')
  if (!settled.length) return null
  let sum = 0n
  for (const o of settled) {
    if (o.facts?.gasUsdc === undefined) return null
    sum += BigInt(o.facts.gasUsdc)
    if (stepOf(o) !== 'enter_swap') continue
    // The fee a pool takes of what goes in, in millionths, from its registry name ("pool:USDC/cbBTC/500").
    const fee = BigInt(/\/(\d+)$/.exec(o.pool ?? '')?.[1] ?? 0)
    // A sale pays it before the quote: what the quote gave is worth the rest.
    const paid = o.tokenOut === 'USDC' && o.amountOut ? (BigInt(o.amountOut) * fee) / (1_000_000n - fee) : o.tokenIn === 'USDC' && o.amountIn ? (BigInt(o.amountIn) * fee) / 1_000_000n : null
    if (!fee || paid === null || !o.facts.swap) return null
    sum += paid + BigInt(o.facts.swap.usdc)
  }
  // A swap that got more than its quote can outweigh the rest; the change then cost nothing.
  return sum > 0n ? sum : 0n
}

/** "0.044 USDC" under a dime (gas is cents: two decimals would hide it), "1.20 USDC" above; the ETH amount when unpriced. */
export function gasLabel(g: NonNullable<ReturnType<typeof gasOf>>, native: 'ETH' | 'MON' | string = 'ETH'): string {
  // MON is 18 decimals like ETH; formatAmount knows ETH's, so format as ETH and name the chain's own asset.
  if (g.usdc === null) return `${formatAmount(g.wei.toString(), 'ETH').replace(/ ETH$/, '')} ${native}`
  return `${small(g.usdc)} USDC`
}

/** Raw USDC as "0.013" under 0.10 (three decimals, "< 0.001" below), else the usual two. */
export function small(raw: bigint): string {
  if (raw >= 100_000n) return usd(raw)
  if (raw > 0n && raw < 1_000n) return '< 0.001'
  return `0.${(raw / 1_000n).toString().padStart(3, '0')}`
}

/** Fees the closing op collected, in USDC, when it has fees and every one is priced. */
export function feesOf(op: OpView): bigint | null {
  const fees = op.facts?.fees
  // No fee read for this op (or none collected): say nothing rather than "0.000 USDC earned".
  if (!fees?.length) return null
  if (fees.some((f) => f.usdc === undefined)) return null
  return fees.reduce((s, f) => s + BigInt(f.usdc!), 0n)
}

/**
 * A range as prices: the pool's other token in USDC ("0.9989 – 1.0030 USDC per USDT"); for a pool without USDC,
 * token1 per token0. Null when the row has no ticks or the registry lacks the decimals.
 */
export function rangeLabel(pool: string | undefined, tickLower: number | undefined, tickUpper: number | undefined): string | null {
  if (tickLower === undefined || tickUpper === undefined) return null
  const [t0, t1] = poolTokens(pool)
  const d0 = decimalsOf(t0)
  const d1 = decimalsOf(t1)
  if (d0 === undefined || d1 === undefined) return null
  // Human price of token0 in token1 at a tick.
  const p = (tick: number) => Math.pow(1.0001, tick) * Math.pow(10, d0 - d1)
  let lo: number, hi: number, unit: string
  if (t0 === 'USDC') {
    lo = 1 / p(tickUpper)
    hi = 1 / p(tickLower)
    unit = `USDC per ${t1}`
  } else {
    lo = p(tickLower)
    hi = p(tickUpper)
    unit = `${t1} per ${t0}`
  }
  // Both ends with the same decimals: four significant digits of the lower one (0.9948 – 0.9989, 2,250 – 2,410).
  const digits = lo >= 1000 || !(lo > 0) ? 0 : Math.max(0, 3 - Math.floor(Math.log10(lo)))
  return `${price(lo, digits)} – ${price(hi, digits)} ${unit}`
}

/**
 * otto/mamoru#486: the pool's price at a tick, oriented and rounded as rangeLabel writes the range ("3,596", "0.4700"),
 * with the same unit. Null when the registry lacks the decimals.
 */
export function tickPriceLabel(pool: string | undefined, tick: number | undefined): { price: string; unit: string } | null {
  if (tick === undefined) return null
  const [t0, t1] = poolTokens(pool)
  const d0 = decimalsOf(t0)
  const d1 = decimalsOf(t1)
  if (d0 === undefined || d1 === undefined) return null
  const p = Math.pow(1.0001, tick) * Math.pow(10, d0 - d1)
  const v = t0 === 'USDC' ? 1 / p : p
  const digits = v >= 1000 || !(v > 0) ? 0 : Math.max(0, 3 - Math.floor(Math.log10(v)))
  return { price: price(v, digits), unit: t0 === 'USDC' ? `USDC per ${t1}` : `${t1} per ${t0}` }
}

function price(n: number, digits: number): string {
  if (!Number.isFinite(n) || n <= 0) return '—'
  return n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })
}
