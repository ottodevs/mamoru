// otto/mamoru#519: the principal moves of every position this Safe ever held, from the chain's own history, so "vs. mix"
// also covers positions whose op predates the recording (or was never an op the operator stored). Data recording only:
// nothing here decides, signs or sends anything, and a failure is logged and the scan resumes at the next tick.
//
// The scan walks the Safe's history in windows, from the Safe's first known block to the finalized head, and keeps its
// cursor on the account (resumable). In each window: the position manager's ERC-721 mints to the Safe (Transfer from 0x0),
// then every IncreaseLiquidity/DecreaseLiquidity of the token ids it knows. A token id's pool comes from its mint's own
// receipt (principalFromLogs). Moves are keyed `<txHash>:<logIndex>`, as the receipt recording keys them, so the two
// sources merge without double counting (idempotent). Logs are read with eth_getLogs through the operator's proxy, which
// asks HyperSync first and the RPC providers after (otto/mamoru#459). Reads are bounded per tick by the caller's budget.
import { decodeEventLog, keccak256, pad, parseAbi, toHex, type Address, type Hex, type Log } from 'viem'
import { address, type Registry } from '@mamoru/registry'
import { principalFromLogs, type PrincipalMove } from './principal.ts'

const npmAbi = parseAbi([
  'event IncreaseLiquidity(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)',
  'event DecreaseLiquidity(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)',
])
const TRANSFER = keccak256(toHex('Transfer(address,address,uint256)'))
const INCREASE = keccak256(toHex('IncreaseLiquidity(uint256,uint128,uint256,uint256)'))
const DECREASE = keccak256(toHex('DecreaseLiquidity(uint256,uint128,uint256,uint256)'))
const ZERO = pad('0x', { size: 32 })

/** Blocks per window: wide, since HyperSync answers a window in one or a few requests. */
export const SCAN_WINDOW_BLOCKS = 500_000n

/** A raw eth_getLogs log (hex fields). */
export type RawLog = { address: string; topics: string[]; data: string; blockNumber: string; transactionHash: string; logIndex: string }
export type ScanMove = PrincipalMove & { txHash: string; block: string; t: number }
/** Kept on the account: the cursor, the token ids minted to the Safe (pool once known) and the moves read. */
export type PrincipalScan = { from: string; through: string | null; caught: boolean; tokens: Record<string, { pool: string | null; mintTx: string }>; moves: ScanMove[] }

export type ScanDeps = {
  /** eth_getLogs through the proxy (HyperSync first, RPC after). */
  logs(filter: { address: Address; topics: (Hex | Hex[] | null)[] }, from: bigint, to: bigint): Promise<RawLog[]>
  receipt(hash: Hex): Promise<{ logs: Log[]; blockNumber: bigint } | null>
  blockTime(block: bigint): Promise<bigint>
  finalized(): Promise<bigint>
}
/** How many receipt and block reads this step may still make (shared with the tick's receipt budget). */
export type ScanBudget = { left: number }

/** The Safe's first known block: its oldest deposit, op or verified flow cover. Unknown: the scan does not start. */
export function scanStart(a: { deposits?: { block: string }[]; ops: { facts?: { block?: string } }[]; flowCover?: { fromBlock: string } }): bigint | null {
  const blocks: bigint[] = []
  for (const d of a.deposits ?? []) if (/^\d+$/.test(d.block)) blocks.push(BigInt(d.block))
  for (const o of a.ops) if (o.facts?.block && /^\d+$/.test(o.facts.block)) blocks.push(BigInt(o.facts.block))
  if (a.flowCover && /^\d+$/.test(a.flowCover.fromBlock)) blocks.push(BigInt(a.flowCover.fromBlock))
  return blocks.length ? blocks.reduce((m, b) => (b < m ? b : m)) : null
}

const big = (h: string) => BigInt(h)

/**
 * One window of the scan for one Safe: returns the next state, or the same state when the window could not be finished
 * within `budget` or a read failed (nothing half-applied: the cursor moves only with the whole window's moves).
 */
export async function scanStep(state: PrincipalScan, safe: Address, registry: Registry, deps: ScanDeps, budget: ScanBudget): Promise<PrincipalScan> {
  const npm = address('NonfungiblePositionManager', registry)
  const head = await deps.finalized()
  const from = state.through === null ? BigInt(state.from) : BigInt(state.through) + 1n
  if (from > head) return { ...state, caught: true }
  const to = from + SCAN_WINDOW_BLOCKS - 1n < head ? from + SCAN_WINDOW_BLOCKS - 1n : head
  const tokens = { ...state.tokens }
  const mints = await deps.logs({ address: npm, topics: [TRANSFER, ZERO, pad(safe.toLowerCase() as Hex, { size: 32 })] }, from, to)
  for (const m of mints) {
    const id = big(m.topics[3]!).toString()
    if (!tokens[id]) tokens[id] = { pool: null, mintTx: m.transactionHash.toLowerCase() }
  }
  const ids = Object.keys(tokens)
  const raw = ids.length ? await deps.logs({ address: npm, topics: [[INCREASE, DECREASE], ids.map((i) => pad(toHex(BigInt(i)), { size: 32 }))] }, from, to) : []
  // A token id's pool, from its mint's receipt (once).
  for (const id of new Set(raw.map((l) => big(l.topics[1]!).toString()))) {
    const tk = tokens[id]
    if (!tk || tk.pool !== null) continue
    if (budget.left <= 0) return state
    budget.left--
    const r = await deps.receipt(tk.mintTx as Hex)
    if (!r) return state
    const own = principalFromLogs(r.logs, safe, registry).find((m) => m.tokenId === id && m.dir === 'in')
    // A mint whose pool is not in the registry: its moves cannot be priced; kept unknown (the account is then not complete).
    tokens[id] = { ...tk, pool: own?.pool ?? '' }
  }
  const times = new Map<string, number>()
  const moves: ScanMove[] = []
  for (const l of raw) {
    const id = big(l.topics[1]!).toString()
    const tk = tokens[id]!
    if (!tk.pool) continue
    const block = big(l.blockNumber).toString()
    if (!times.has(block)) {
      if (budget.left <= 0) return state
      budget.left--
      times.set(block, Number(await deps.blockTime(BigInt(block))))
    }
    const ev = decodeEventLog({ abi: npmAbi, data: l.data as Hex, topics: l.topics as [Hex, ...Hex[]] })
    const args = ev.args as { amount0: bigint; amount1: bigint }
    if (args.amount0 === 0n && args.amount1 === 0n) continue
    const tx = l.transactionHash.toLowerCase()
    const inc = ev.eventName === 'IncreaseLiquidity'
    moves.push({ tokenId: id, pool: tk.pool, dir: inc ? 'in' : 'out', amount0: args.amount0.toString(), amount1: args.amount1.toString(), logIndex: Number(big(l.logIndex)), txHash: tx, block, t: times.get(block)!, ...(inc && tx === tk.mintTx ? { mint: true as const } : {}) })
  }
  const known = new Set(state.moves.map((m) => `${m.txHash}:${m.logIndex}`))
  return { from: state.from, through: to.toString(), caught: to >= head, tokens, moves: [...state.moves, ...moves.filter((m) => !known.has(`${m.txHash}:${m.logIndex}`))] }
}

/** Every token id the scan found has a priced pool (an unknown pool keeps the account incomplete). */
export const scanPriced = (s: PrincipalScan) => Object.values(s.tokens).every((t) => !!t.pool)
