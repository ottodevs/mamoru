import type { OpView, StrategyChoiceView } from '@mamoru/domain'
import { formatAmount } from './format.ts'
import { lostCopy } from './lost-answer.ts'
import { usd } from './money.ts'
import { feesOf, historyEntries, moveLine, moveState, stepOf, type Entry, type Step, type StrategyChange } from './moves.ts'
import { CHECKING } from './at-once.ts'
import { historyOps, ON_ITS_WAY, opLine, opTone } from './ops.ts'
import { moveSteps, pair, stepLabels } from './plan.ts'
import { chainLabel, pairLabel, poolTokens, vaultName, vaultProtocol } from './positions.ts'
import { bucketOf } from './rates.ts'
import { withdrawSteps } from './withdraw-tiers.ts'

// otto/mamoru#472 (spec "Dashboard v2" §6): every history entry as `[bucket] verb + amount + pair/destination`, a detail
// line, the USDC it moved and its transaction. The panel only lays these out; what each row says is decided here.

export type HistoryBucket = 'pools' | 'stable' | 'savings' | 'networks' | 'account'

/** The bucket chips, in the panel's order. */
export const HISTORY_BUCKETS: readonly HistoryBucket[] = ['pools', 'stable', 'savings', 'networks', 'account']
export const BUCKET_LABEL: Record<HistoryBucket, string> = { pools: 'Pools', stable: 'Stable', savings: 'Savings', networks: 'Networks', account: 'Account' }

export type HistoryRow = {
  /** Stable across polls: the op's id or the move's id. */
  id: string
  at: string
  bucket: HistoryBucket
  /** Verb + amount + pair or destination: "Deposited 40.00 USDC into Morpho vault". */
  text: string
  /** The line under it: why, from where, or how long; null when there is nothing to add. */
  detail: string | null
  /** The USDC the row moved, base units: '+' into the account (or its savings), '-' out of it, '' within it. Null: none known. */
  usdc: { amount: string; sign: '+' | '-' | '' } | null
  /** The transaction to open on the chain's explorer; null while there is none. */
  txHash: string | null
  tone: 'done' | 'pending' | 'retry'
  /** The entry the row came from: its detail sheet, and the owner op a retry approves again. */
  entry: Entry
  /** otto/mamoru#486 (8.2): the steps of a finished range move, or of a change of strategy, "1 of 3 · …". */
  steps?: string[]
}

/** Engine steps the owner never sees as rows: the swaps that adjust token amounts, standalone converts and trims. */
const INTERNAL = new Set<Step>(['enter_swap', 'convert', 'reduce'])

const owner = (op: OpView) => op.opId.startsWith('own-')
const pairOf = (pool: string) => pairLabel(pool).replace(/ /g, '')

function bucketOfOp(op: OpView): HistoryBucket {
  if (owner(op) || op.kind === 'deposit') return 'account'
  const step = stepOf(op)
  if (op.bridge || step === 'bridge_out') return 'networks'
  if (step === 'vault_deposit') return op.savings ? 'savings' : 'stable'
  if (step === 'vault_redeem') return 'stable'
  return 'pools'
}

/** a is before b on chain: by block when both have one, else by time. */
function before(a: OpView, b: OpView): boolean {
  if (a.block !== undefined && b.block !== undefined) return a.block < b.block
  return a.updatedAt < b.updatedAt
}

/** "from USDC/WETH fees": the pools whose harvests this savings deposit swept (since the one before it). */
function savedFrom(dep: OpView, all: readonly OpView[]): string {
  const deposits = all.filter((o) => o.savings && o.state === 'confirmed' && o !== dep && before(o, dep))
  const prev = deposits.reduce<OpView | null>((p, o) => (!p || before(p, o) ? o : p), null)
  const pools = [...new Set(all.filter((o) => o.savingsIn && o.state === 'confirmed' && o.pool && before(o, dep) && (!prev || before(prev, o))).map((o) => pairOf(o.pool!)))]
  return pools.length === 1 || pools.length === 2 ? `from ${pools.join(' and ')} fees` : 'from pool fees'
}

/** What a harvest collected per token ("0.31 USDC + 0.000089 WETH"), when its receipt was read. */
function collected(op: OpView): string | null {
  const fees = op.facts?.fees
  if (!fees?.length) return null
  const by = new Map<string, bigint>()
  for (const f of fees) {
    const [t0, t1] = poolTokens(f.pool)
    by.set(t0, (by.get(t0) ?? 0n) + BigInt(f.fee0))
    by.set(t1, (by.get(t1) ?? 0n) + BigInt(f.fee1))
  }
  // USDC first, as in every pair the app names.
  const parts = [...by].filter(([, v]) => v > 0n).sort(([a], [b]) => Number(b === 'USDC') - Number(a === 'USDC')).map(([t, v]) => formatAmount(v.toString(), t))
  return parts.length ? parts.join(' + ') : null
}

function bridgeDetail(op: OpView, from: string): string | null {
  const b = op.bridge
  if (!b) return null
  if (b.state === 'failed') return `the transfer did not go through, so your USDC stayed on ${from}`
  if (b.state === 'sending') return `leaving ${from}`
  if (b.state === 'burned') return b.stuckAt ? `left ${from} · taking longer than it should` : `left ${from} · arrives in about 20 minutes`
  const mins = b.burnedAt && b.mintedAt ? Math.max(1, Math.round((Date.parse(b.mintedAt) - Date.parse(b.burnedAt)) / 60_000)) : null
  const parts = [mins !== null && Number.isFinite(mins) ? `arrived in ${mins} min` : 'arrived', op.pool ? `${bucketOf(op.pool, undefined, undefined, b.chainId)} bucket` : null]
  return parts.filter(Boolean).join(' · ')
}

function moveDetail(why: OpView['why']): string | null {
  if (why === 'out') return 'price left the range'
  if (why === 'edge') return 'price came close to the edge of the range'
  if (why === 'widen') return 'prices got more volatile'
  return null
}

/**
 * otto/mamoru#618 (spec 020 HB-22): "Bought 0.0003 cbBTC with 30.00 USDC", "Sold 0.0003 cbBTC for 30.00 USDC". What came in is
 * the receipt's once it was read, the quote until then; the quote is not said to be what was received.
 */
export function holdSwapLine(op: OpView): string | null {
  // One that failed bought and sold nothing: the next review tries again, as with any other swap of the engine.
  if (!op.hold || op.state === 'failed' || stepOf(op) !== 'enter_swap' || !op.tokenIn || !op.tokenOut || !op.amountIn) return null
  const done = op.state === 'confirmed'
  const got = op.facts?.swap?.executed ?? op.amountOut
  const about = op.facts?.swap?.executed ? '' : 'about '
  const amount = (raw: string, token: string) => (token === 'USDC' ? `${usd(raw)} USDC` : formatAmount(raw, token))
  if (op.tokenIn === 'USDC') return `${done ? 'Bought' : 'Buying'} ${got ? `${about}${amount(got, op.tokenOut)}` : op.tokenOut} with ${amount(op.amountIn, 'USDC')}`
  return `${done ? 'Sold' : 'Selling'} ${amount(op.amountIn, op.tokenIn)}${got ? ` for ${about}${amount(got, op.tokenOut)}` : ''}`
}

function opRow(op: OpView, all: readonly OpView[], chainName: string): HistoryRow {
  const step = stepOf(op)
  const bucket = bucketOfOp(op)
  const row = { id: op.opId, at: op.updatedAt, bucket, txHash: op.txHash ?? null, tone: opTone(op), entry: { type: 'op', op } as Entry }
  const amount = (raw: string | undefined, sign: '+' | '-' | '') => (raw ? { amount: raw, sign } : null)
  if (op.kind === 'transfer') {
    // The fee goes on the line under it; the line says what was sent and where.
    const fee = op.feeUsdc && BigInt(op.feeUsdc) > 0n ? `Mamoru fee ${usd(op.feeUsdc)} USDC` : null
    // otto/mamoru#486: one line per operation; what the vault paid toward it goes on the line under it.
    const vault = (op.vaultOut ?? []).map((v) => `${op.state === 'confirmed' ? 'took' : 'taking'} ${usd(v.amountUsdc)} USDC out of ${vaultName(v.vault)}`)
    const way = op.state === 'confirmed' || op.state === 'failed' ? null : op.code === CHECKING ? lostCopy.busy : ON_ITS_WAY
    const detail = [way, fee, ...vault].filter(Boolean).join(' · ') || null
    // otto/mamoru#202 (withdraw_tiers): a withdrawal that unwound positions is still one row (one transaction); its line
    // says how many steps, and its sheet lists them, as a finished range move does.
    if (op.state !== 'failed' && op.tier && (op.unwind?.length || op.swapBack?.length)) {
      const steps = withdrawSteps(op).map((x, i, all) => `${i + 1} of ${all.length} · ${x.text}`)
      return { ...row, text: opLine({ ...op, feeUsdc: undefined }), detail: [way, `${steps.length} steps`].filter(Boolean).join(' · '), steps, usdc: amount(op.amountUsdc && (!op.asset || op.asset === 'USDC') ? op.amountUsdc : undefined, '-') }
    }
    return { ...row, text: opLine({ ...op, feeUsdc: undefined }), detail: op.state === 'failed' ? null : detail, usdc: op.state === 'failed' ? null : amount(op.amountUsdc && (!op.asset || op.asset === 'USDC') ? op.amountUsdc : undefined, '-') }
  }
  if (op.kind === 'deposit') return { ...row, text: opLine(op), detail: chainName, usdc: amount(op.amountUsdc, '+') }
  if (bucket === 'networks') {
    // The arrival time goes on the line under it, not in brackets after the destination.
    const b = op.bridge
    const text = b ? `${b.state === 'minted' ? 'Moved' : b.state === 'failed' ? 'Did not move' : 'Moving'} ${usd(b.amountUsdc)} USDC to ${chainLabel(b.chainId)}` : opLine(op)
    return { ...row, text, detail: bridgeDetail(op, chainName), usdc: amount(b?.amountUsdc ?? op.amountIn, '') }
  }
  if (step === 'vault_deposit') {
    const proto = vaultProtocol(op.pool)
    const detail = op.savings ? `${savedFrom(op, all)} · into ${vaultName(op.pool)}` : `USDC vault · ${proto ? `${proto} · ` : ''}Base`
    return { ...row, text: opLine(op), detail, usdc: amount(op.amountIn, op.savings ? '+' : '') }
  }
  // otto/mamoru#618: a buy of the held token after a deposit is an entry of its own, and so is the vault redeem that pays it.
  const held = holdSwapLine(op)
  if (held) return { ...row, bucket: 'account', text: held, detail: chainName, usdc: amount(op.tokenIn === 'USDC' ? op.amountIn : (op.facts?.swap?.executed ?? op.amountOut), '') }
  if (step === 'vault_redeem') return { ...row, text: opLine(op), detail: op.hold ? 'to buy bitcoin' : 'back to your mix', usdc: amount(op.amountOut, '') }
  if (step === 'harvest') {
    const fees = feesOf(op)
    return { ...row, text: opLine(op), detail: collected(op), usdc: fees !== null && fees > 0n ? { amount: fees.toString(), sign: '+' } : null }
  }
  return { ...row, text: opLine(op), detail: null, usdc: null }
}

const STRATEGY: Record<StrategyChange['strategy'], string> = { vault: '100% vault', policy: '70 / 30' }

/** otto/mamoru#617 (spec 019 ST-15): "Changed strategy to 100% vault". */
export function changeLine(c: StrategyChange): string {
  if (c.state === 'chosen') return `Chose ${STRATEGY[c.strategy]}`
  return `${{ running: 'Changing', done: 'Changed', left: 'Started changing' }[c.state]} strategy to ${STRATEGY[c.strategy]}`
}

/** One step of a change of strategy. The swap names what the Safe received once its receipt was read. */
export function changeStepLine(op: OpView): string {
  const done = op.state === 'confirmed'
  const step = stepOf(op)
  // otto/mamoru#618: the owner's transaction, the first step of a change to `70 / 30`.
  if (op.strategyMove) return `${done ? 'Approved' : 'Approving'} ${STRATEGY.policy}`
  const held = holdSwapLine(op)
  if (held) return held
  if (step === 'reduce' && op.pool) return `${done ? 'Took' : 'Taking'} capital out of ${pairOf(op.pool)}`
  if (step === 'enter_swap' && op.tokenIn && op.tokenOut && op.amountIn && op.amountOut) {
    const got = op.facts?.swap?.executed
    const out = got ?? op.amountOut
    return `${done ? 'Swapped' : 'Swapping'} ${formatAmount(op.amountIn, op.tokenIn)} to ${got ? '' : 'about '}${op.tokenOut === 'USDC' ? `${usd(out)} USDC` : formatAmount(out, op.tokenOut)}`
  }
  return opLine(op)
}

/**
 * The history, newest first: what historyOps shows, range moves folded into one row (historyEntries), the engine's
 * internal steps hidden; one row per operation (otto/mamoru#486: what a vault paid toward a withdrawal is on its line). A
 * change of strategy is one row, with every step in its sheet (otto/mamoru#617).
 * `chainName`: the chain these ops are on (one sleeve's GET /ops).
 */
export function historyRows(ops: readonly OpView[], opts: { chainName?: string; now?: number; /** otto/mamoru#486: the move Working capital shows as a plan while it runs. */ live?: string | null; /** otto/mamoru#617: what the owner chose. */ choices?: readonly StrategyChoiceView[]; /** otto/mamoru#682: a failure that is still to be said (lib/ops.ts historyOps). */ owed?: (op: OpView) => boolean } = {}): HistoryRow[] {
  const chainName = opts.chainName ?? 'Base'
  const rows: HistoryRow[] = []
  for (const e of historyEntries(historyOps([...ops], opts.owed), opts.now, opts.choices)) {
    if (e.type === 'move') {
      const m = e.move
      if (m.id === opts.live) continue
      const last = [...m.ops].reverse().find((o) => o.txHash)
      const s = moveState(m)
      // otto/mamoru#486 (8.2, mockup v32): a finished move is one row, "Moved X / Y to a new range", with its steps.
      if (s === 'done') {
        const steps = stepLabels(moveSteps(m))
        const text = m.why === 'merge' ? moveLine(m) : `Moved ${pair(m.pool)} to a new range`
        rows.push({ id: m.id, at: m.updatedAt, bucket: 'pools', text, detail: `${steps.length} steps`, usdc: null, txHash: last?.txHash ?? null, tone: 'done', entry: e, steps })
        continue
      }
      rows.push({ id: m.id, at: m.updatedAt, bucket: 'pools', text: moveLine(m), detail: moveDetail(m.why), usdc: null, txHash: last?.txHash ?? null, tone: 'pending', entry: e })
      continue
    }
    if (e.type === 'strategy') {
      const c = e.change
      if (c.state === 'chosen') {
        rows.push({ id: c.id, at: c.updatedAt, bucket: 'account', text: changeLine(c), detail: null, usdc: null, txHash: null, tone: 'done', entry: e })
        continue
      }
      const n = c.ops.length
      const last = [...c.ops].reverse().find((o) => o.txHash)
      // How many there will be is not known until it is done.
      const detail = `${n} step${n === 1 ? '' : 's'}${c.state === 'running' ? ' so far' : ''}`
      const steps = c.ops.map((o, i) => `${i + 1}${c.state === 'done' ? ` of ${n}` : ''} · ${changeStepLine(o)}`)
      rows.push({ id: c.id, at: c.updatedAt, bucket: 'account', text: changeLine(c), detail, usdc: null, txHash: last?.txHash ?? null, tone: c.state === 'running' ? 'pending' : 'done', entry: e, steps })
      continue
    }
    const op = e.op
    const step = stepOf(op)
    if (!owner(op) && step && INTERNAL.has(step) && !holdSwapLine(op)) continue
    rows.push(opRow(op, ops, chainName))
  }
  return rows
}

/** otto/mamoru#682: how many lines the browser keeps between two visits (lib/kept.ts). */
export const KEPT_LINES = 20
/** The operations behind the newest lines, with the steps that those lines are told from. */
export function lastLines(ops: readonly OpView[], lines: number = KEPT_LINES, opts: Parameters<typeof historyRows>[1] = {}): OpView[] {
  const rows = historyRows(ops, opts)
  if (rows.length <= lines) return [...ops]
  const of = (r: HistoryRow) => (r.entry.type === 'op' ? [r.entry.op] : r.entry.type === 'move' ? r.entry.move.ops : r.entry.change.ops).map((o) => o.opId)
  const shown = new Set(rows.slice(0, lines).flatMap(of))
  const older = new Set(rows.slice(lines).flatMap(of))
  const since = Math.min(...rows.slice(0, lines).map((r) => Date.parse(r.at)))
  return ops.filter((o) => shown.has(o.opId) || (!older.has(o.opId) && Date.parse(o.updatedAt) >= since))
}

