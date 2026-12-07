import { isAddressEqual, parseAbi, parseEventLogs, type Hex, type Log } from 'viem'
import type { Address, Provenance, ReasonCode, SavingsRowView } from '@mamoru/domain'
import { baseRegistry, address, type Registry } from '@mamoru/registry'

export const positionEventsAbi = parseAbi([
  'event Collect(uint256 indexed tokenId, address recipient, uint256 amount0, uint256 amount1)',
  'event DecreaseLiquidity(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)',
])
export const poolSwapAbi = parseAbi(['event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)'])

export type Pair = readonly [bigint, bigint]

export type CollectSplit = { principal: Pair; fees: Pair; pendingAfter: Pair }

/**
 * FR-PRJ-003: a Collect first pays the principal still owed for the tokenId,
 * never below zero. Only what is collected above it is fees.
 */
export function splitCollect(pending: Pair, collected: Pair): CollectSplit {
  const principal = [collected[0] < pending[0] ? collected[0] : pending[0], collected[1] < pending[1] ? collected[1] : pending[1]] as const
  return {
    principal,
    fees: [collected[0] - principal[0], collected[1] - principal[1]],
    pendingAfter: [pending[0] - principal[0], pending[1] - principal[1]],
  }
}

export type PositionEvent =
  | { kind: 'decrease'; tokenId: bigint; amount0: bigint; amount1: bigint; logIndex: number }
  | { kind: 'collect'; tokenId: bigint; amount0: bigint; amount1: bigint; logIndex: number }

/** Collect and DecreaseLiquidity of the NonfungiblePositionManager, in log order. */
export function positionEvents(logs: Log[], registry: Registry = baseRegistry): PositionEvent[] {
  const npm = address('NonfungiblePositionManager', registry)
  return parseEventLogs({ abi: positionEventsAbi, logs: logs.filter((l) => isAddressEqual(l.address, npm)) }).map((e) => ({
    kind: e.eventName === 'Collect' ? 'collect' : 'decrease',
    tokenId: e.args.tokenId,
    amount0: e.args.amount0,
    amount1: e.args.amount1,
    logIndex: e.logIndex,
  }))
}

/** Principal owed per tokenId after a batch of position events: decreases add, collects pay it back first. */
export function applyPrincipal(owed: ReadonlyMap<bigint, Pair>, events: PositionEvent[]): Map<bigint, Pair> {
  const next = new Map(owed)
  for (const e of events) {
    const cur = next.get(e.tokenId) ?? [0n, 0n]
    next.set(e.tokenId, e.kind === 'decrease' ? [cur[0] + e.amount0, cur[1] + e.amount1] : splitCollect(cur, [e.amount0, e.amount1]).pendingAfter)
  }
  return next
}

/** otto/mamoru#569: the pool's Collect, which carries what the pool PAID (the manager's carries what it asked for). */
export const poolCollectAbi = parseAbi(['event Collect(address indexed owner, address recipient, int24 indexed tickLower, int24 indexed tickUpper, uint128 amount0, uint128 amount1)'])
const managerCollectAbi = parseAbi(['event Collect(uint256 indexed tokenId, address recipient, uint256 amount0, uint256 amount1)'])

export type ManagerCollect = { tokenId: bigint; recipient: Address; amounts: Pair; logIndex?: number }
export type PoolCollect = { owner: Address; recipient: Address; tickLower: number; tickUpper: number; amounts: Pair; logIndex?: number }

/**
 * Every Collect of the position manager for `tokenId` in these logs, each with the pool Collect that paid it: the
 * nearest earlier Collect of `pool` whose owner is the manager (UniswapV3Pool.collect emits before the manager does).
 * `pool: null` when no such Collect precedes it.
 */
export function collectPairs(logs: readonly Log[], registry: Registry, tokenId: bigint, pool: Address): { manager: ManagerCollect; pool: PoolCollect | null }[] {
  const npm = address('NonfungiblePositionManager', registry)
  const ordered = [...logs].sort((a, b) => (a.logIndex ?? 0) - (b.logIndex ?? 0))
  const out: { manager: ManagerCollect; pool: PoolCollect | null }[] = []
  let last: PoolCollect | null = null
  for (const l of ordered) {
    if (isAddressEqual(l.address, pool)) {
      const [ev] = parseEventLogs({ abi: poolCollectAbi, logs: [l], strict: true })
      if (ev && isAddressEqual(ev.args.owner, npm)) last = { owner: ev.args.owner, recipient: ev.args.recipient, tickLower: ev.args.tickLower, tickUpper: ev.args.tickUpper, amounts: [ev.args.amount0, ev.args.amount1], logIndex: l.logIndex ?? undefined }
      continue
    }
    if (!isAddressEqual(l.address, npm)) continue
    const [ev] = parseEventLogs({ abi: managerCollectAbi, logs: [l], strict: true })
    if (!ev) continue
    // A manager Collect consumes the pool Collect before it, whichever NFT it is for.
    if (ev.args.tokenId === tokenId) out.push({ manager: { tokenId, recipient: ev.args.recipient, amounts: [ev.args.amount0, ev.args.amount1], logIndex: l.logIndex ?? undefined }, pool: last })
    last = null
  }
  return out
}

/**
 * otto/mamoru#569, spec 015 HEA-I1/I2: a collect's principal and fees when the pool paid `paid` against the manager's
 * `asked`. Principal follows the manager's own bookkeeping (it repays principal out of its tokensOwed first, by what it
 * asked); fees are what was really received above that principal, never below zero.
 */
export function splitPaidCollect(pending: Pair, asked: Pair, paid: Pair): CollectSplit {
  const s = splitCollect(pending, asked)
  const fee = (i: 0 | 1) => (paid[i] > s.principal[i] ? paid[i] - s.principal[i] : 0n)
  return { principal: s.principal, fees: [fee(0), fee(1)], pendingAfter: s.pendingAfter }
}

export type SwapFill = { pool: Address; recipient: Address; zeroForOne: boolean; amountIn: bigint; amountOut: bigint; tick: number; logIndex: number }

/** Swap events of `pool` in these logs, as positive in and out amounts with their direction and recipient. */
export function swapFills(logs: Log[], pool: Address): SwapFill[] {
  return parseEventLogs({ abi: poolSwapAbi, logs: logs.filter((l) => isAddressEqual(l.address, pool)) }).map((e) => ({
    pool,
    recipient: e.args.recipient,
    zeroForOne: e.args.amount0 > 0n,
    amountIn: e.args.amount0 > 0n ? e.args.amount0 : e.args.amount1,
    amountOut: e.args.amount0 < 0n ? -e.args.amount0 : -e.args.amount1,
    tick: e.args.tick,
    logIndex: e.logIndex,
  }))
}

export type SavingsLogRow = {
  kind: 'harvest'
  opId: string
  tokenId: bigint
  chainId: number
  block: bigint
  blockHash: Hex
  txHash: Hex
  logIndex: number
  at: string
  principal: Pair
  fees: Pair
  conversion: { amountIn: bigint; amountOut: bigint } | null
  /** Savings asset credited to the ledger. Only harvests credit (FR-PRJ-004). */
  credited: bigint
  status: 'confirmed'
  code: ReasonCode
  provenance: Provenance[]
}

export type HarvestProjection = {
  opId: string
  tokenId: bigint
  chainId: number
  block: bigint
  blockHash: Hex
  txHash: Hex
  at: string
  /** The logs of this userOp only (between its bundle boundaries), never the whole transaction's. */
  logs: Log[]
  account: Address
  pool: Address
  /** Principal owed for the tokenId just before this operation's Collect, from the canonical history. */
  pendingBefore: Pair
  savingsIsToken0: boolean
  /** Whether the harvest converted the volatile fees. */
  converted: boolean
  /** The chain's registry: its position manager emits the Collect. Default Base (otto/mamoru#358: Monad's is another address). */
  registry?: Registry
}

/**
 * FR-PRJ-003 and FR-PRJ-004: the Savings Log row of a confirmed harvest.
 * Fees come from the Collect event after the principal owed, the conversion
 * from the Swap event, and only fees in the savings asset are credited.
 */
export function harvestRow(h: HarvestProjection): SavingsLogRow {
  // otto/mamoru#569 (spec 015 HEA-I1): fees from what the pool paid; the manager's Collect says what it asked for.
  const pairs = collectPairs(h.logs, h.registry ?? baseRegistry, h.tokenId, h.pool)
  if (pairs.length !== 1) throw new Error(`${pairs.length} Collect events for tokenId ${h.tokenId} in ${h.opId}`)
  const { manager: collect, pool: paid } = pairs[0]!
  if (!paid) throw new Error(`${h.opId}: no pool Collect paid the Collect of tokenId ${h.tokenId}`)
  // Review of #574: only a collect that paid this account is its income.
  if (!isAddressEqual(collect.recipient, h.account) || !isAddressEqual(paid.recipient, h.account)) throw new Error(`${h.opId}: the Collect of tokenId ${h.tokenId} paid ${paid.recipient}, not the account`)
  const split = splitPaidCollect(h.pendingBefore, collect.amounts, paid.amounts)
  // Only a swap of the volatile token into the savings asset, paid to the account, is this harvest's conversion.
  // Volatile in means token1 in (zeroForOne false) when savings is token0, and token0 in otherwise.
  const volatileToSavings = !h.savingsIsToken0
  const swaps = swapFills(h.logs, h.pool)
  const conversions = swaps.filter((f) => f.zeroForOne === volatileToSavings && isAddressEqual(f.recipient, h.account))
  if (swaps.length !== conversions.length) throw new Error(`${h.opId}: a Swap of the pool is not volatile to savings for the account`)
  if (conversions.length !== (h.converted ? 1 : 0)) throw new Error(`${h.opId}: ${conversions.length} conversions, expected ${h.converted ? 1 : 0}`)
  const swap = conversions[0] ?? null
  const volatileFees = h.savingsIsToken0 ? split.fees[1] : split.fees[0]
  if (swap && swap.amountIn > volatileFees) throw new Error(`${h.opId}: converted ${swap.amountIn}, above the volatile fees ${volatileFees}`)
  const feesInSavings = h.savingsIsToken0 ? split.fees[0] : split.fees[1]
  const provenance: Provenance[] = [
    { source: 'journal', chainId: h.chainId, observedAt: h.at, status: 'fresh', detail: 'PROJ_CONFIRMED' },
    { source: 'fork_rpc', chainId: h.chainId, blockNumber: Number(h.block), blockHash: h.blockHash, observedAt: h.at, status: 'fresh' },
  ]
  return {
    kind: 'harvest',
    opId: h.opId,
    tokenId: h.tokenId,
    chainId: h.chainId,
    block: h.block,
    blockHash: h.blockHash,
    txHash: h.txHash,
    logIndex: collect.logIndex ?? -1,
    at: h.at,
    principal: split.principal,
    fees: split.fees,
    conversion: swap ? { amountIn: swap.amountIn, amountOut: swap.amountOut } : null,
    credited: feesInSavings + (swap?.amountOut ?? 0n),
    status: 'confirmed',
    code: 'PROJ_CONFIRMED',
    provenance,
  }
}

export function ledgerTotal(rows: readonly SavingsLogRow[]): bigint {
  return rows.reduce((s, r) => s + r.credited, 0n)
}

/** The row as the dashboard contract shows it. */
export function savingsRowView(r: SavingsLogRow): SavingsRowView {
  return {
    kind: 'harvest',
    block: Number(r.block),
    blockHash: r.blockHash,
    txHash: r.txHash,
    logIndex: r.logIndex,
    at: r.at,
    opId: r.opId,
    amount: { value: r.credited.toString(), unit: 'USDC', provenance: r.provenance[1]! },
    code: r.code,
    provenance: r.provenance[0]!,
  }
}
