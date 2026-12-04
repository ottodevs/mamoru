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
// - Resumable: every read of a window is kept on the account (the window in progress), so a run with any budget goes on
//   where the last one stopped; the cursor moves only with a whole window. A hard cap of reads per run, whatever the Safe
//   holds, and `hold()` checked before every read.
// - Only the Safe's own positions (security reviews of #538): a mint in a transaction anchored to the Safe by the
//   transaction itself (sent by Mamoru's own relayer/bundler, or to the Safe by one of its owners), checked on its
//   receipt (principal.ts ownMint: the Safe's execution, bounded by the EntryPoint's or the Safe's own events, encloses
//   the mint, and it paid the minted pool exactly). One transaction and one receipt read per transaction. Position NFTs minted to it by anyone
//   else are never read further and never hold `complete` back; a mint the Safe sent that does not check out keeps the
//   account incomplete (fail closed), never dropped.
// - Where the history starts: the Safe's oldest known block (oldest deposit, op or flow cover). A start found earlier than
//   the one scanned restarts the scan from it (moves are idempotent by `<txHash>:<logIndex>`). Complete only from a
//   proven start: the flow cover's verified first block (the Safe had no code before it, flow-cover.ts verifyCovers).
// Logs are read with eth_getLogs through the operator's proxy, which asks HyperSync first and the RPC providers after.
import { decodeEventLog, isAddressEqual, keccak256, pad, parseAbi, toHex, type Address, type Hex, type Log } from 'viem'
import { address, type Registry } from '@mamoru/registry'
import { ownMint, SAFE_EXECUTED, USER_OP_EVENT, type MintAnchor, type PrincipalMove } from './principal.ts'

const npmAbi = parseAbi([
  'event IncreaseLiquidity(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)',
  'event DecreaseLiquidity(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)',
])
const TRANSFER = keccak256(toHex('Transfer(address,address,uint256)'))
const INCREASE = keccak256(toHex('IncreaseLiquidity(uint256,uint128,uint256,uint256)'))
const DECREASE = keccak256(toHex('DecreaseLiquidity(uint256,uint128,uint256,uint256)'))
const ZERO = pad('0x', { size: 32 })

/** eth_getLogs request size of one scan window (blocks). */
export const SCAN_WINDOW_BLOCKS = 500_000n
/** Token ids in one eth_getLogs topic filter (providers cap OR-lists). */
export const TOKEN_IDS_PER_READ = 50
/** Reads one run of the loop may make: a hard cap, whatever the Safe holds (security review of #538). */
export const SCAN_READS_PER_RUN = 8
/** How often the loop runs, and how often a Safe already at the head is stepped again. */
export const SCAN_EVERY_MS = 60_000
export const SCAN_REFRESH_MS = 30 * 60_000

/** A raw eth_getLogs log (hex fields); `blockTimestamp` when the source gives it (HyperSync through the proxy). */
export type RawLog = { address: string; topics: string[]; data: string; blockNumber: string; transactionHash: string; logIndex: string; blockTimestamp?: string }
export type ScanMove = PrincipalMove & { txHash: string; block: string; t: number }
/**
 * The window in progress, kept across runs so every read is made once: its end, the Safe's own mints in it (a mint
 * whose transaction the Safe itself paid tokens in), the next token-id chunk to read, the moves' logs read so far, and
 * the block times read.
 */
export type ScanWindow = { to: string; head: string; mints?: { id: string; tx: string }[]; /** Transactions of the Safe's UserOperations, then with its own executions. */ userOps?: string[]; executed?: string[]; /** Mint transactions done (each read once). */ checked: string[]; /** Each candidate transaction's anchor, once read. */ anchors?: Record<string, MintAnchor | 'none'>; chunk: number; raw: RawLog[]; times: Record<string, number> }
/** Kept on the account. `proven`: `from` is the Safe's verified first block. `tokens`: the Safe's own positions only. */
/** Bumped when what the scan keeps changes meaning; a scan of another version is dropped and done again. */
export const SCAN_VERSION = 3
export type PrincipalScan = { v?: number; from: string; proven: boolean; through: string | null; caught: boolean; tokens: Record<string, { pool: string | null; mintTx: string }>; moves: ScanMove[]; window?: ScanWindow }

export type ScanDeps = {
  /** Mamoru's own sending addresses on this chain (the operator's relayer, which also sends the bundles). Public. */
  senders: readonly Address[]
  tx(hash: Hex): Promise<{ from: Address; to: Address | null; blockNumber: bigint } | null>
  /** The Safe's owners at a block (getOwners). */
  owners(safe: Address, block: bigint): Promise<readonly Address[]>
  logs(filter: { address: Address | Address[]; topics: (Hex | Hex[] | null)[] }, from: bigint, to: bigint): Promise<RawLog[]>
  receipt(hash: Hex): Promise<{ logs: Log[]; blockNumber: bigint } | null>
  blockTime(block: bigint): Promise<bigint>
  finalized(): Promise<bigint>
}
/** `hold`: checked before every read; true stops the run (the snapshot's RPC budget is over). */
export type ScanBudget = { left: number; hold?: () => boolean }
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
  const fresh = { v: SCAN_VERSION, from: start.block.toString(), proven: start.proven, through: null, caught: false }
  // A scan of another version (an older classification of the Safe's own mints): dropped, moves and all, and done again.
  if (!kept || kept.v !== SCAN_VERSION) return { ...fresh, tokens: {}, moves: [] }
  if (start.block < BigInt(kept.from)) {
    const { window: _w, ...rest } = kept
    return { ...rest, ...fresh }
  }
  return start.proven && !kept.proven && start.block === BigInt(kept.from) ? { ...kept, proven: true } : kept
}

const big = (h: string) => BigInt(h)

/**
 * One run on one window: every read costs one unit of `budget` (a hard cap) and is kept in `window`, so the next run goes
 * on where this one stopped; the cursor moves only when the window is whole. Only the Safe's own positions count: a
 * mint whose transaction the Safe paid tokens in (an ERC-20 Transfer from it). Position NFTs minted to it by anyone else
 * (airdrops) are never read further, never take budget beyond the window's two listing reads, and never hold
 * `complete` back. A failed read throws and keeps nothing of this run.
 */
export async function scanStep(state: PrincipalScan, safe: Address, registry: Registry, deps: ScanDeps, budget: ScanBudget): Promise<PrincipalScan> {
  const spend = () => {
    if (budget.left <= 0 || budget.hold?.()) throw new OutOfBudget()
    budget.left--
  }
  const tokens = { ...state.tokens }
  const npm = address('NonfungiblePositionManager', registry)
  const from = state.through === null ? BigInt(state.from) : BigInt(state.through) + 1n
  let w: ScanWindow | undefined = state.window ? { ...state.window, raw: [...state.window.raw], times: { ...state.window.times } } : undefined
  try {
    if (!w) {
      spend()
      const head = await deps.finalized()
      // Not finalized yet: nothing scanned, nothing caught (review of #538).
      if (from > head) return state.through === null ? state : { ...state, caught: true }
      w = { to: (from + SCAN_WINDOW_BLOCKS - 1n < head ? from + SCAN_WINDOW_BLOCKS - 1n : head).toString(), head: head.toString(), checked: [], chunk: 0, raw: [], times: {} }
    }
    const to = BigInt(w.to)
    if (!w.mints) {
      spend()
      w.mints = (await deps.logs({ address: npm, topics: [TRANSFER, ZERO, pad(safe.toLowerCase() as Hex, { size: 32 })] }, from, to)).map((m) => ({ id: big(m.topics[3]!).toString(), tx: m.transactionHash.toLowerCase() }))
    }
    if (!w.executed) {
      // The transactions the Safe executed: its UserOperations (EntryPoint UserOperationEvent, sender = Safe) and its own
      // executions (ExecutionSuccess / ExecutionFromModuleSuccess emitted by the Safe). Only their mints can be its own;
      // anyone can mint an NFT to it, nobody else can make it execute.
      if (!w.userOps) {
        spend()
        w.userOps = [...new Set((await deps.logs({ address: address('EntryPointV07', registry), topics: [USER_OP_EVENT, null, pad(safe.toLowerCase() as Hex, { size: 32 })] }, from, to)).map((l) => l.transactionHash.toLowerCase()))]
      }
      spend()
      const own = await deps.logs({ address: safe, topics: [SAFE_EXECUTED] }, from, to)
      w.executed = [...new Set([...w.userOps, ...own.map((l) => l.transactionHash.toLowerCase())])]
    }
    const executed = new Set(w.executed)
    const checked = new Set(w.checked)
    // One receipt per mint transaction, every candidate id of it classified at once (principal.ts ownMint). A mint the
    // Safe sent that does not check out is kept with pool '' (the account is then not complete: fail closed).
    for (const tx of new Set(w.mints.filter((m) => executed.has(m.tx) && !tokens[m.id]).map((m) => m.tx))) {
      if (checked.has(tx)) continue
      // The anchor first, from the transaction itself (security review of #538): sent by Mamoru's own relayer/bundler,
      // or to the Safe by one of its owners. Without one the transaction is an outsider's: its mints are ignored.
      if (w.anchors?.[tx] === undefined) {
        spend()
        const t = await deps.tx(tx as Hex)
        if (!t) throw new Error(`transaction ${tx} not found`)
        let anchor: MintAnchor | 'none' = 'none'
        if (deps.senders.some((a) => isAddressEqual(a, t.from))) anchor = t.to && isAddressEqual(t.to, address('EntryPointV07', registry)) ? 'userops' : 'whole'
        else if (t.to && isAddressEqual(t.to, safe)) {
          spend()
          if ((await deps.owners(safe, t.blockNumber)).some((o) => isAddressEqual(o, t.from))) anchor = 'whole'
        }
        w.anchors = { ...(w.anchors ?? {}), [tx]: anchor }
      }
      const anchor = w.anchors![tx]!
      if (anchor !== 'none') {
        spend()
        const r = await deps.receipt(tx as Hex)
        if (!r) throw new Error(`mint receipt ${tx} not found`)
        for (const m of w.mints) {
          if (m.tx !== tx || tokens[m.id]) continue
          const pool = ownMint(r.logs, safe, registry, m.id, anchor)
          if (pool !== null) tokens[m.id] = { pool, mintTx: tx }
        }
      }
      checked.add(tx)
      w.checked = [...checked]
    }
    const ids = Object.keys(tokens).sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1))
    for (; w.chunk * TOKEN_IDS_PER_READ < ids.length; w.chunk++) {
      spend()
      w.raw.push(...(await deps.logs({ address: npm, topics: [[INCREASE, DECREASE], ids.slice(w.chunk * TOKEN_IDS_PER_READ, (w.chunk + 1) * TOKEN_IDS_PER_READ).map((x) => pad(toHex(BigInt(x)), { size: 32 }))] }, from, to)))
    }
    const moves: ScanMove[] = []
    for (const l of [...w.raw].sort((a, b) => Number(big(a.blockNumber) - big(b.blockNumber)) || Number(big(a.logIndex) - big(b.logIndex)))) {
      const id = big(l.topics[1]!).toString()
      const tk = tokens[id]
      if (!tk?.pool) continue
      const block = big(l.blockNumber).toString()
      if (w.times[block] === undefined) {
        if (l.blockTimestamp) w.times[block] = Number(big(l.blockTimestamp))
        else {
          spend()
          w.times[block] = Number(await deps.blockTime(BigInt(block)))
        }
      }
      const ev = decodeEventLog({ abi: npmAbi, data: l.data as Hex, topics: l.topics as [Hex, ...Hex[]] })
      const args = ev.args as { amount0: bigint; amount1: bigint }
      if (args.amount0 === 0n && args.amount1 === 0n) continue
      const tx = l.transactionHash.toLowerCase()
      const inc = ev.eventName === 'IncreaseLiquidity'
      moves.push({ tokenId: id, pool: tk.pool, dir: inc ? 'in' : 'out', amount0: args.amount0.toString(), amount1: args.amount1.toString(), logIndex: Number(big(l.logIndex)), txHash: tx, block, t: w.times[block]!, ...(inc && tx === tk.mintTx ? { mint: true as const } : {}) })
    }
    const known = new Set(state.moves.map((m) => `${m.txHash}:${m.logIndex}`))
    const { window: _done, ...rest } = state
    // Caught once a window ends at the head read when it started; the next run asks the head again.
    return { ...rest, tokens, through: w.to, caught: BigInt(w.to) >= BigInt(w.head), moves: [...state.moves, ...moves.filter((m) => !known.has(`${m.txHash}:${m.logIndex}`))] }
  } catch (e) {
    if (!(e instanceof OutOfBudget)) throw e
    // Keep everything read so far; the next run goes on from here.
    // A window open is never caught up (review of #538 r2): the loop resumes it at its next run.
    return { ...state, tokens, ...(w ? { window: w, caught: false } : {}) }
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
  const complete = scan.v === SCAN_VERSION && scan.proven && scan.caught && !scan.window && !behind && Object.values(scan.tokens).every((t) => !!t.pool)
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
        .filter((a) => a.start !== null && (!a.scan?.caught || !!a.scan.window || a.scan.v !== SCAN_VERSION || now - (this.stepped.get(a.accountKey) ?? 0) >= SCAN_REFRESH_MS))
        .sort((x, y) => Number(!!x.scan?.caught) - Number(!!y.scan?.caught) || (this.stepped.get(x.accountKey) ?? 0) - (this.stepped.get(y.accountKey) ?? 0))
      const a = due[0]
      if (!a) return false
      this.stepped.set(a.accountKey, now)
      const from = scanFrom(a.scan, a.start!)
      // A hard cap per run, whatever the Safe holds; the window kept on the scan carries the rest to the next run.
      const next = await scanStep(from, a.safe, this.registry, this.deps, { left: this.opts.readsPerRun ?? SCAN_READS_PER_RUN, hold: this.hold })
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
