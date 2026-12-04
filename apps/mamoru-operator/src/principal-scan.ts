// otto/mamoru#519: the principal moves of every position this Safe ever held, from the chain's finalized history, so
// "vs. mix" covers every position, including those opened before this existed. Data recording only: nothing here
// decides, signs or sends anything.
//
// Review of #538:
// - Its own loop and its own budget (PrincipalScanLoop): never inside the snapshot loop, never drawing on the snapshot's
//   receipt budget, and it holds whenever the snapshot's RPC budget is over, so it can never delay or starve snapshots,
//   facts, fees or books. Every read (finalized head, logs, a mint's receipt, a block's time) costs one unit of the run.
// - Finalized history only: a move, once read, is never replaced by a reorg (no receipt read at the `safe` block).
// - Only the Safe's own positions: the token ids minted to it (ERC-721 Transfer from 0x0), then their
//   IncreaseLiquidity/DecreaseLiquidity, at most TOKEN_IDS_PER_READ ids per eth_getLogs.
// - Resumable: the cursor (kept on the account) moves only with a whole window; a token id's pool, once read, is kept
//   even when the window is not finished; a window that does not fit a run's budget shrinks for the next run, so a busy
//   history always makes progress.
// - Where the history starts: the Safe's oldest known block (oldest deposit, op or flow cover). A start found earlier than
//   the one scanned restarts the scan from it (moves are idempotent by `<txHash>:<logIndex>`). Complete only from a
//   proven start: the flow cover's verified first block (the Safe had no code before it, flow-cover.ts verifyCovers).
// Logs are read with eth_getLogs through the operator's proxy, which asks HyperSync first and the RPC providers after.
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

/** eth_getLogs request size of one scan window at most; a window that does not fit a run shrinks (SCAN_WINDOW_MIN_BLOCKS). */
export const SCAN_WINDOW_BLOCKS = 500_000n
export const SCAN_WINDOW_MIN_BLOCKS = 2_000n
/** Token ids in one eth_getLogs topic filter (providers cap OR-lists). */
export const TOKEN_IDS_PER_READ = 50
/** Reads one run of the loop may make. */
export const SCAN_READS_PER_RUN = 8
/** How often the loop runs, and how often a Safe already at the head is stepped again. */
export const SCAN_EVERY_MS = 60_000
export const SCAN_REFRESH_MS = 30 * 60_000

/** A raw eth_getLogs log (hex fields); `blockTimestamp` when the source gives it (HyperSync through the proxy). */
export type RawLog = { address: string; topics: string[]; data: string; blockNumber: string; transactionHash: string; logIndex: string; blockTimestamp?: string }
export type ScanMove = PrincipalMove & { txHash: string; block: string; t: number }
/** Kept on the account. `proven`: `from` is the Safe's verified first block. */
export type PrincipalScan = { from: string; proven: boolean; through: string | null; caught: boolean; window: string; tokens: Record<string, { pool: string | null; mintTx: string }>; moves: ScanMove[]; /** Block times read for the window in progress, kept across runs so a busy window always finishes. */ times?: Record<string, number> }

export type ScanDeps = {
  logs(filter: { address: Address; topics: (Hex | Hex[] | null)[] }, from: bigint, to: bigint): Promise<RawLog[]>
  receipt(hash: Hex): Promise<{ logs: Log[]; blockNumber: bigint } | null>
  blockTime(block: bigint): Promise<bigint>
  finalized(): Promise<bigint>
}
export type ScanBudget = { left: number }
class OutOfBudget extends Error {}

/** The Safe's first known block and whether it is proven (the flow cover's verified start). */
export function scanStart(a: { deposits?: { block: string }[]; ops: { facts?: { block?: string } }[]; flowCover?: { fromBlock: string; verified?: true } }): { block: bigint; proven: boolean } | null {
  const blocks: bigint[] = []
  for (const d of a.deposits ?? []) if (/^\d+$/.test(d.block)) blocks.push(BigInt(d.block))
  for (const o of a.ops) if (o.facts?.block && /^\d+$/.test(o.facts.block)) blocks.push(BigInt(o.facts.block))
  const cover = a.flowCover && /^\d+$/.test(a.flowCover.fromBlock) ? BigInt(a.flowCover.fromBlock) : null
  if (cover !== null) blocks.push(cover)
  if (!blocks.length) return null
  const block = blocks.reduce((m, b) => (b < m ? b : m))
  return { block, proven: !!a.flowCover?.verified && cover === block }
}

/** The scan to step from: a new one, or the kept one restarted from an earlier start (moves and pools kept). */
export function scanFrom(kept: PrincipalScan | undefined, start: { block: bigint; proven: boolean }): PrincipalScan {
  const fresh = { from: start.block.toString(), proven: start.proven, through: null, caught: false, window: SCAN_WINDOW_BLOCKS.toString() }
  if (!kept) return { ...fresh, tokens: {}, moves: [] }
  if (start.block < BigInt(kept.from)) return { ...kept, ...fresh }
  return start.proven && !kept.proven && start.block === BigInt(kept.from) ? { ...kept, proven: true } : kept
}

const big = (h: string) => BigInt(h)

/**
 * One window of the scan: the next state. Out of budget, the same cursor with what was learnt (pools) and a smaller
 * window; a failed read throws and changes nothing.
 */
export async function scanStep(state: PrincipalScan, safe: Address, registry: Registry, deps: ScanDeps, budget: ScanBudget): Promise<PrincipalScan> {
  const spend = () => {
    if (budget.left <= 0) throw new OutOfBudget()
    budget.left--
  }
  const tokens = { ...state.tokens }
  let learnt: Record<string, number> = { ...(state.times ?? {}) }
  try {
    const npm = address('NonfungiblePositionManager', registry)
    spend()
    const head = await deps.finalized()
    const from = state.through === null ? BigInt(state.from) : BigInt(state.through) + 1n
    // Not finalized yet: nothing scanned, nothing caught (review of #538).
    if (from > head) return state.through === null ? state : { ...state, caught: true }
    const window = BigInt(state.window)
    const to = from + window - 1n < head ? from + window - 1n : head
    spend()
    for (const m of await deps.logs({ address: npm, topics: [TRANSFER, ZERO, pad(safe.toLowerCase() as Hex, { size: 32 })] }, from, to)) {
      const id = big(m.topics[3]!).toString()
      if (!tokens[id]) tokens[id] = { pool: null, mintTx: m.transactionHash.toLowerCase() }
    }
    const ids = Object.keys(tokens)
    const raw: RawLog[] = []
    for (let i = 0; i < ids.length; i += TOKEN_IDS_PER_READ) {
      spend()
      raw.push(...(await deps.logs({ address: npm, topics: [[INCREASE, DECREASE], ids.slice(i, i + TOKEN_IDS_PER_READ).map((x) => pad(toHex(BigInt(x)), { size: 32 }))] }, from, to)))
    }
    for (const id of new Set(raw.map((l) => big(l.topics[1]!).toString()))) {
      const tk = tokens[id]
      if (!tk || tk.pool !== null) continue
      spend()
      const r = await deps.receipt(tk.mintTx as Hex)
      if (!r) throw new Error(`mint receipt ${tk.mintTx} not found`)
      const own = principalFromLogs(r.logs, safe, registry, new Set([id])).find((m) => m.tokenId === id && m.dir === 'in')
      // A pool not in the registry: its moves cannot be priced; kept as '' (the account is then not complete).
      tokens[id] = { ...tk, pool: own?.pool ?? '' }
    }
    const times = new Map<string, number>(Object.entries(state.times ?? {}))
    const moves: ScanMove[] = []
    for (const l of raw.sort((a, b) => Number(big(a.blockNumber) - big(b.blockNumber)) || Number(big(a.logIndex) - big(b.logIndex)))) {
      const id = big(l.topics[1]!).toString()
      const tk = tokens[id]!
      if (!tk.pool) continue
      const block = big(l.blockNumber).toString()
      if (!times.has(block)) {
        if (l.blockTimestamp) times.set(block, Number(big(l.blockTimestamp)))
        else {
          spend()
          times.set(block, Number(await deps.blockTime(BigInt(block))))
          learnt = Object.fromEntries(times)
        }
      }
      const ev = decodeEventLog({ abi: npmAbi, data: l.data as Hex, topics: l.topics as [Hex, ...Hex[]] })
      const args = ev.args as { amount0: bigint; amount1: bigint }
      if (args.amount0 === 0n && args.amount1 === 0n) continue
      const tx = l.transactionHash.toLowerCase()
      const inc = ev.eventName === 'IncreaseLiquidity'
      moves.push({ tokenId: id, pool: tk.pool, dir: inc ? 'in' : 'out', amount0: args.amount0.toString(), amount1: args.amount1.toString(), logIndex: Number(big(l.logIndex)), txHash: tx, block, t: times.get(block)!, ...(inc && tx === tk.mintTx ? { mint: true as const } : {}) })
    }
    const known = new Set(state.moves.map((m) => `${m.txHash}:${m.logIndex}`))
    const { times: _done, ...rest } = state
    return { ...rest, tokens, through: to.toString(), caught: to >= head, moves: [...state.moves, ...moves.filter((m) => !known.has(`${m.txHash}:${m.logIndex}`))] }
  } catch (e) {
    if (!(e instanceof OutOfBudget)) throw e
    // Keep what was learnt (pools, block times); the next run tries a quarter of the window. With both kept, each run
    // reads things the one before did not, so even a window at its minimum size finishes.
    const smaller = BigInt(state.window) / 4n
    return { ...state, tokens, times: learnt, window: (smaller < SCAN_WINDOW_MIN_BLOCKS ? SCAN_WINDOW_MIN_BLOCKS : smaller).toString() }
  }
}

/** One move on the wire: `id` = `<txHash>:<logIndex>`, `t` block time (unix s). */
export type PrincipalWire = PrincipalMove & { id: string; t: number; block: number }
/** `complete`: the scan started at the Safe's proven first block, reached the finalized head past every op it holds, and knows every position's pool. */
export type AccountPrincipalWire = { moves: PrincipalWire[]; complete: boolean }

export function principalWire(scan: PrincipalScan | null, ops: readonly { txHash?: string; facts?: { block?: string } }[]): AccountPrincipalWire | undefined {
  if (!scan) return ops.some((o) => o.txHash) ? { moves: [], complete: false } : undefined
  const through = scan.through === null ? -1n : BigInt(scan.through)
  // An op that landed past the scanned head (or whose block is not known yet) has moves the scan has not read.
  const behind = ops.some((o) => o.txHash && (!o.facts?.block || BigInt(o.facts.block) > through))
  const complete = scan.proven && scan.caught && !behind && Object.values(scan.tokens).every((t) => !!t.pool)
  const moves = scan.moves.map(({ txHash, block, t, ...m }) => ({ ...m, id: `${txHash}:${m.logIndex}`, t, block: Number(block) }))
  return { moves, complete }
}

/** The loop's view of the accounts and where it keeps each scan. */
export type ScanSource = {
  accounts(): { accountKey: string; safe: Address; start: { block: bigint; proven: boolean } | null; scan: PrincipalScan | undefined }[]
  set(accountKey: string, s: PrincipalScan): void
  save(): void
}

/**
 * The scan's own loop: one Safe a run (one not at the head first, then the least recently stepped), at most
 * SCAN_READS_PER_RUN reads, and none while `hold()` (the snapshot's RPC budget is over). Errors are logged; the run ends.
 */
export class PrincipalScanLoop {
  private timer: ReturnType<typeof setInterval> | null = null
  private running = false
  private readonly stepped = new Map<string, number>()
  constructor(
    private readonly source: ScanSource,
    private readonly deps: ScanDeps,
    private readonly registry: Registry,
    private readonly hold: () => boolean,
    private readonly opts: { readsPerRun?: number; everyMs?: number; now?: () => number } = {},
  ) {}

  start(): void {
    if (this.timer) return
    this.timer = setInterval(() => void this.runOnce(), this.opts.everyMs ?? SCAN_EVERY_MS)
  }
  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  async runOnce(): Promise<boolean> {
    if (this.running || this.hold()) return false
    this.running = true
    const now = this.opts.now?.() ?? Date.now()
    try {
      const due = this.source
        .accounts()
        .filter((a) => a.start !== null && (!a.scan?.caught || now - (this.stepped.get(a.accountKey) ?? 0) >= SCAN_REFRESH_MS))
        .sort((x, y) => Number(!!x.scan?.caught) - Number(!!y.scan?.caught) || (this.stepped.get(x.accountKey) ?? 0) - (this.stepped.get(y.accountKey) ?? 0))
      const a = due[0]
      if (!a) return false
      this.stepped.set(a.accountKey, now)
      const from = scanFrom(a.scan, a.start!)
      // A run always has room to learn something beyond its fixed reads (head, mints, one read per TOKEN_IDS_PER_READ ids).
      const fixed = 2 + Math.ceil(Object.keys(from.tokens).length / TOKEN_IDS_PER_READ)
      const next = await scanStep(from, a.safe, this.registry, this.deps, { left: Math.max(this.opts.readsPerRun ?? SCAN_READS_PER_RUN, fixed + 2) })
      if (next !== a.scan) {
        this.source.set(a.accountKey, next)
        this.source.save()
      }
      return true
    } catch (e) {
      console.error('[principal-scan] run failed', e instanceof Error ? e.message : String(e))
      return false
    } finally {
      this.running = false
    }
  }
}
