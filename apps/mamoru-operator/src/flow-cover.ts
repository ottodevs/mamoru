// otto/mamoru#438: the operator vouches for an account's flows, so the Worker can call its net deposited complete.
//
// What it vouches, per account and chain (`FlowCoverWire` on the snapshot's receipts entry):
// - `from`: the block from which every incoming USDC Transfer to the Safe has been read without a hole, AND before which
//   the Safe held nothing: at from - 1 it had no code yet (so it had opened no position, vault or pool of its own) and a
//   dust USDC balance (both read once, verifyCovers), and no op of the account is older than `from`. So every USDC the
//   Safe ever received is a recorded deposit or a listed mint. The deposit look
//   (operator.ts lookForDeposits) sets it where a Safe's first look starts, and moves it up to where a look starts again
//   after a hole (depositRange skips a Safe nobody looked at for longer than its backfill). A start that is not proven
//   (a balance there, an op before it, or a look that began before this field existed) is read back by the log
//   backfill below, 30 days further each time, until it is.
// - `through`: the snapshot's block, when the deposit look's final cursor plus one read of (cursor, block] found no
//   deposit and no mint the operator has not recorded yet. Absent: something arrived that is not on the wire yet.
// - `open`: what the operator cannot vouch for right now (a deposit or mint list at its cap, a withdrawal whose receipt
//   has not given it a date). Sent whole on every snapshot, so a reason that clears is gone at the next pull.
// - `mints`: USDC minted to the Safe (CCTP), which the deposit look never counts as a deposit. The Worker matches each
//   one with a transfer between the owner's own Safes; one that matches none is money it cannot place.
//
// The log backfill: one job per operator (chain), the incoming USDC Transfers to every Safe that needs it in one
// topic-OR filter, none read over the RPC budget. Its finalized part is read from HyperSync first (a few requests cover
// millions of blocks, BACKFILL_HYPERSYNC_PAGES per snapshot tick), the last BACKFILL_SPOT_BLOCKS of each read compared
// with the RPC providers as the proxy does (#459). What HyperSync cannot serve (no token, refused, over its minute's
// budget, past finalized) is read from the RPC in pages: BACKFILL_PAGES_PER_TICK x DEPOSIT_PAGE_BLOCKS blocks per tick
// at most, in pages that grow while they are answered and shrink when one fails. When the job has read its range, each
// of its accounts is covered from the job's start.
import { decodeEventLog, encodeEventTopics, parseAbiItem, type Address, type Hex } from 'viem'
import type { Registry } from '@mamoru/registry'
import { secondsToBlocks } from '@mamoru/domain'
import { DEPOSIT_CONFIRM_SECONDS, DEPOSIT_LOOK_BLOCKS, DEPOSIT_MIN_USDC, DEPOSIT_PAGE_BLOCKS, DEPOSITS_KEPT, depositsOf, mergeDeposits, type DepositRow } from './deposits.ts'
import { accountFlows } from './flows.ts'
import type { Snapshot } from './snapshot.ts'
import type { AccountState, StoredOp } from './state.ts'
import type { AccountReceiptsWire } from './yield-receipts.ts'
import { hypersyncLogs, type HyperSyncConfig, type RpcLog } from './hypersync.ts'
import { historyCapped, historyDeferred } from './history-cap.ts'

const TRANSFER = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)')
const ZERO = '0x0000000000000000000000000000000000000000'
const BALANCE_OF = [parseAbiItem('function balanceOf(address) view returns (uint256)')]

/** USDC minted to the Safe (a CCTP leg). `at`: the block's time (ISO), or when it was found if the node gave none. */
export type MintRow = { txHash: Hex; logIndex: number; block: string; amountUsdc: string; at: string }
/** Where the account's flows are vouched from. `backfill`: the look started again after a hole; the job must read it. */
export type FlowCover = { safe: string; fromBlock: string; backfill?: true; /** The Safe held only dust at fromBlock - 1 and no op is older (verifyCovers). */ verified?: true }
/**
 * The log backfill in progress: [from, to] for these Safes, read up to `next` - 1. `page`: the RPC page size the next
 * RPC page starts at (absent, as on a job planned before it existed: DEPOSIT_PAGE_BLOCKS).
 */
export type FlowBackfillJob = { from: string; to: string; next: string; accounts: { accountKey: string; safe: string }[]; page?: string }
export type FlowCoverWire = { from: number; through?: number; open: string[]; mints: { block: number; t: number; usdc: string }[] }

/** Mint rows kept per account. At the cap the cover says `mints-cap`: one more could not be listed. */
export const MINTS_KEPT = 200
/** How far before an account's first known block the backfill starts: 30 days, turned into blocks of the source's chain (#445). */
export const BACKFILL_MARGIN_SECONDS = 30 * 86_400
/** The same 30 days in blocks at 2 s, the default for a caller without a chain; backfillTick passes its chain's own. */
export const BACKFILL_MARGIN_BLOCKS = 1_296_000n
/** At most this many pages for one job; a longer history starts at to - BACKFILL_MAX_PAGES pages. */
export const BACKFILL_MAX_PAGES = 4_000n
/**
 * Pages of DEPOSIT_PAGE_BLOCKS the RPC fallback may read per snapshot tick (5 min): that many blocks a tick at most,
 * whatever size its pages have grown or shrunk to, so the fallback never costs more RPC than a fixed page did.
 */
export const BACKFILL_PAGES_PER_TICK = 10
/** The smallest RPC page: a page that fails is read again at half its size, down to this. */
export const BACKFILL_MIN_PAGE_BLOCKS = 250n
/**
 * HyperSync requests the backfill may send per tick. The process's minute budget (MAMORU_HYPERSYNC_RPM, default 6) is
 * shared with the RPC proxy's log ranges; a budget spent sends the tick to the RPC fallback.
 */
export const BACKFILL_HYPERSYNC_PAGES = 4
/** The last blocks of each HyperSync read the RPC reads again: they must hold the same Transfers, or the read is not used. */
export const BACKFILL_SPOT_BLOCKS = 10n
/**
 * Pages the `through` check may read per tick; an account whose cursor is further behind is not vouched this tick. An
 * active account's cursor trails the head by up to its idle look (30 min, operator.ts DEPOSIT_IDLE_SCAN_MS) plus the
 * confirmation depth (10 min): 12,000 blocks on Base at 200 ms, past the 8,000 that 4 pages reached, so its cover went
 * unvouched on about every other pull (otto/mamoru#438). 8 pages (16,000 blocks: 53 min on Base, 1.8 h on Monad) reach it.
 */
export const SWEEP_MAX_PAGES = 8n

type TransferLog = { args?: { from?: Address; to?: Address; value?: bigint }; transactionHash?: Hex | null; logIndex?: number | null; blockNumber?: bigint | null; blockTimestamp?: bigint | number | null }

/** The mints among USDC Transfer logs to `safe`, not of the account's own transactions; dust left out (DEPOSIT_MIN_USDC). */
export function mintsOf(logs: readonly TransferLog[], safe: Address, foundAt: string, ownTx: ReadonlySet<string> = new Set()): MintRow[] {
  const out: MintRow[] = []
  for (const l of logs) {
    const value = l.args?.value
    if (l.args?.from?.toLowerCase() !== ZERO || typeof value !== 'bigint' || value < DEPOSIT_MIN_USDC || !l.transactionHash || l.logIndex == null || l.blockNumber == null) continue
    if (l.args?.to?.toLowerCase() !== safe.toLowerCase() || ownTx.has(l.transactionHash.toLowerCase())) continue
    const ts = l.blockTimestamp == null ? null : Number(l.blockTimestamp)
    out.push({ txHash: l.transactionHash, logIndex: l.logIndex, block: l.blockNumber.toString(), amountUsdc: value.toString(), at: ts ? new Date(ts * 1000).toISOString() : foundAt })
  }
  return out
}

/** `kept` with the rows of `found` it does not hold yet, in chain order, at most `max` (the oldest kept: the cover says when it is full). */
export function mergeMints(kept: readonly MintRow[], found: readonly MintRow[], max = MINTS_KEPT): MintRow[] {
  const id = (m: MintRow) => `${m.txHash.toLowerCase()}:${m.logIndex}`
  const have = new Set(kept.map(id))
  const added = found.filter((m) => !have.has(id(m)) && (have.add(id(m)), true))
  if (!added.length) return [...kept]
  return [...kept, ...added].sort((a, b) => (BigInt(a.block) === BigInt(b.block) ? a.logIndex - b.logIndex : BigInt(a.block) < BigInt(b.block) ? -1 : 1)).slice(0, max)
}

/**
 * The cover after a deposit look read from `rangeFrom` on, its cursor having been `cursor` before (undefined: no cursor
 * for this Safe). A first look covers from where it started; a look that starts past cursor + 1 skipped a hole and
 * covers only from there, until the backfill reads the hole. A look that goes on from its cursor changes nothing; an
 * account whose cursor predates the cover keeps none (the backfill gives it one).
 */
export function coverAfterLook(cover: FlowCover | undefined, safe: string, cursor: bigint | undefined, rangeFrom: bigint): FlowCover | undefined {
  const at = safe.toLowerCase()
  if (cursor === undefined) return { safe: at, fromBlock: rangeFrom.toString() }
  if (rangeFrom > cursor + 1n) return { safe: at, fromBlock: rangeFrom.toString(), backfill: true }
  return cover?.safe === at ? cover : undefined
}

/** A confirmed owner withdrawal flows.ts cannot date yet (no receipt facts, or none ever): not on the wire, so not vouched. */
function undatedOut(op: StoredOp): boolean {
  if (op.kind !== 'transfer' || op.state !== 'confirmed' || !op.opId.startsWith('own-') || !op.amountUsdc || !/^\d+$/.test(op.amountUsdc) || BigInt(op.amountUsdc) <= 0n) return false
  const at = op.txHash && op.facts?.txHash?.toLowerCase() === op.txHash.toLowerCase() ? op.facts.at : undefined
  return at === undefined || !Number.isFinite(Date.parse(at))
}

const seconds = (iso: string): number | null => {
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null
}

/** What the account's receipts entry carries: undefined without a cover for its current Safe or while its hole is unread. */
export function coverWire(acc: Pick<AccountState, 'deposits' | 'ops' | 'flowCover' | 'flowMints'>, safe: string, through: bigint | undefined): FlowCoverWire | undefined {
  const c = acc.flowCover
  if (!c || c.safe !== safe.toLowerCase() || c.backfill || !c.verified) return undefined
  const open: string[] = []
  if ((acc.deposits?.length ?? 0) >= DEPOSITS_KEPT) open.push('deposits-cap')
  if ((acc.flowMints?.length ?? 0) >= MINTS_KEPT) open.push('mints-cap')
  for (const op of acc.ops) if (undatedOut(op)) open.push(`out:${op.opId}`)
  const mints = (acc.flowMints ?? []).flatMap((m) => {
    const t = seconds(m.at)
    return t === null ? [] : [{ block: Number(m.block), t, usdc: m.amountUsdc }]
  })
  if (mints.length < (acc.flowMints?.length ?? 0)) open.push('mint-undated')
  return { from: Number(c.fromBlock), ...(through !== undefined ? { through: Number(through) } : {}), open, mints }
}

/** One account as the cover reads it: its state and the USDC it counts (the policy's savings asset). */
export type CoverAccount = { acc: AccountState; usdc: Address }
export type CoverSource = {
  accounts(): CoverAccount[]
  registry: Registry
  /** Incoming USDC Transfer logs to any of `safes` in [from, to] (one topic-OR request). */
  readLogs(usdc: Address, safes: Address[], from: bigint, to: bigint): Promise<TransferLog[]>
  /**
   * The same Transfers from HyperSync, from `from` up to `to` or as far as `pages` requests reach: `covered` is the last
   * block read in full (below `from`: none). Throws when HyperSync gave nothing usable. Absent: no HyperSync for this chain.
   */
  readWide?(usdc: Address, safes: Address[], from: bigint, to: bigint, pages: number): Promise<{ logs: TransferLog[]; covered: bigint }>
  /** The chain's finalized block: HyperSync reads nothing above it. Needed with readWide. */
  finalized?(): Promise<bigint>
  /** otto/mamoru#606: HyperSync's token was refused: the backfill reads from the RPC without trying it. */
  wideDead?(): boolean
  /** A block's time (unix seconds), for a row whose log the node served without one. */
  blockTime(block: bigint): Promise<bigint>
  /** The Safe's USDC balance at the end of `block` (an archive read). */
  balanceAt(usdc: Address, safe: Address, block: bigint): Promise<bigint>
  /** Whether the Safe had code at the end of `block` (an archive read). */
  deployedAt(safe: Address, block: bigint): Promise<boolean>
  job(): FlowBackfillJob | undefined
  setJob(job: FlowBackfillJob | undefined): void
  save(): void
  overBudget(): boolean
}

const ownTxOf = (acc: AccountState) => new Set(acc.ops.flatMap((o) => (o.txHash ? [o.txHash.toLowerCase()] : [])))
/** The oldest block the account is known to have acted at: its activation, any op of it. */
function firstOp(acc: AccountState): bigint | undefined {
  const known = [...(BigInt(acc.historyFromBlock || '0') > 0n ? [BigInt(acc.historyFromBlock)] : []), ...acc.ops.flatMap((o) => (o.block !== undefined && /^\d+$/.test(String(o.block)) ? [BigInt(o.block)] : []))]
  return known.length ? known.reduce((a, b) => (b < a ? b : a)) : undefined
}
const cursorOf = (acc: AccountState): bigint | undefined => (acc.depositsSeen && acc.depositsSeen.safe === acc.ctx.address.toLowerCase() ? BigInt(acc.depositsSeen.block) : undefined)

/**
 * A new backfill job, or undefined when no account needs one. Needs one: an account whose look has a cursor but no cover
 * (its look began before the cover existed), whose look skipped a hole or found a balance before its start (`backfill`),
 * or whose cover starts after an op of the account. Its range starts `margin` blocks (30 days) before the earliest block
 * known of any of them (an op, the activation, the cursor, the cover's start) and ends at the latest cursor (or the
 * block before the cover). A start that is still not proven after the job is read back again (verifyCovers).
 */
export function planBackfill(accounts: readonly CoverAccount[], margin = BACKFILL_MARGIN_BLOCKS): FlowBackfillJob | undefined {
  let from: bigint | undefined
  let to = 0n
  const need: { accountKey: string; safe: string }[] = []
  for (const { acc } of accounts) {
    const safe = acc.ctx.address.toLowerCase()
    const cursor = cursorOf(acc)
    if (cursor === undefined) continue
    const c = acc.flowCover?.safe === safe ? acc.flowCover : undefined
    const op = firstOp(acc)
    const known = [cursor, ...(op !== undefined ? [op] : []), ...(c ? [BigInt(c.fromBlock)] : [])]
    const first = known.reduce((a, b) => (b < a ? b : a))
    // A cover from before every op of the account waits for its balance check; one that starts after an op (its first
    // look came late) cannot be proven, so it is read back.
    if (c && !c.backfill && (op === undefined || BigInt(c.fromBlock) <= op)) continue
    const end = c ? BigInt(c.fromBlock) - 1n : cursor
    const start = first > margin ? first - margin : 0n
    from = from === undefined || start < from ? start : from
    if (end > to) to = end
    need.push({ accountKey: acc.accountKey, safe })
  }
  if (!need.length || from === undefined) return undefined
  const max = BACKFILL_MAX_PAGES * DEPOSIT_PAGE_BLOCKS
  if (to - from + 1n > max) from = to - max + 1n
  return { from: from.toString(), to: to.toString(), next: from.toString(), accounts: need }
}

/** When the job has read its range: each of its accounts still on that Safe is covered from the job's start, if no hole opened after the job's end. */
export function finishBackfill(job: FlowBackfillJob, accounts: readonly CoverAccount[]): void {
  const byKey = new Map(accounts.map((a) => [a.acc.accountKey, a.acc]))
  for (const j of job.accounts) {
    const acc = byKey.get(j.accountKey)
    if (!acc || acc.ctx.address.toLowerCase() !== j.safe) continue
    const c = acc.flowCover?.safe === j.safe ? acc.flowCover : undefined
    // No cover: the look has gone on from a cursor at or below the job's end. A cover that started again after a hole
    // is covered only if the job reached the block before it; a later hole waits for the next job.
    if (!c || BigInt(c.fromBlock) <= BigInt(job.to) + 1n) acc.flowCover = { safe: j.safe, fromBlock: job.from }
  }
}

/**
 * Runs one tick of the backfill (planning one when none runs): the finalized part from HyperSync when the source has
 * it, then RPC pages for what is left, at most `pages` x DEPOSIT_PAGE_BLOCKS blocks. Never throws: a failed read is
 * read again next tick. A job planned before readWide existed (no `page`) goes on from its `next`.
 */
export async function backfillTick(src: CoverSource, pages = BACKFILL_PAGES_PER_TICK): Promise<void> {
  if (src.overBudget()) return
  const accounts = src.accounts()
  let job = src.job()
  if (!job) {
    job = planBackfill(accounts, secondsToBlocks(src.registry.chainId, BACKFILL_MARGIN_SECONDS))
    if (!job) return
    src.setJob(job)
    src.save()
    console.log(`[flow-cover] backfill of ${job.accounts.length} Safe${job.accounts.length === 1 ? '' : 's'}, blocks ${job.from}..${job.to}`)
  }
  const inJob = accounts.filter((a) => job!.accounts.some((j) => j.accountKey === a.acc.accountKey && j.safe === a.acc.ctx.address.toLowerCase()))
  const byUsdc = new Map<string, CoverAccount[]>()
  for (const a of inJob) byUsdc.set(a.usdc.toLowerCase(), [...(byUsdc.get(a.usdc.toLowerCase()) ?? []), a])
  const foundAt = new Date().toISOString()
  const wide = await wideTick(src, job, byUsdc, foundAt)
  // HyperSync answered and has more of the finalized range to read: it goes on next tick, the RPC reads none of it.
  if (wide !== 'more') await rpcPages(src, job, byUsdc, foundAt, pages)
  if (BigInt(job.next) > BigInt(job.to)) {
    finishBackfill(job, accounts)
    src.setJob(undefined)
    console.log(`[flow-cover] backfill done, blocks ${job.from}..${job.to}`)
  }
  src.save()
}

/**
 * The finalized part of the job from HyperSync, for every USDC group (in practice one): the job moves to the least
 * block every group read in full. Each read's last BACKFILL_SPOT_BLOCKS are read again from the RPC and must hold the
 * same Transfers. 'more': read, and more finalized blocks are left for HyperSync; 'done': nothing finalized is left for
 * it; 'none': no HyperSync, or it gave nothing usable (the RPC pages read this tick, as before HyperSync).
 */
async function wideTick(src: CoverSource, job: FlowBackfillJob, byUsdc: Map<string, CoverAccount[]>, foundAt: string): Promise<'more' | 'done' | 'none'> {
  if (!src.readWide || !src.finalized || !byUsdc.size || src.wideDead?.()) return 'none'
  const from = BigInt(job.next)
  try {
    const finalized = await src.finalized()
    const end = finalized < BigInt(job.to) ? finalized : BigInt(job.to)
    if (from > end) return 'done'
    let covered = end
    const reads: { group: CoverAccount[]; logs: TransferLog[] }[] = []
    for (const [, group] of byUsdc) {
      const usdc = group[0]!.usdc
      const safes = group.map((a) => a.acc.ctx.address as Address)
      const r = await src.readWide(usdc, safes, from, end, BACKFILL_HYPERSYNC_PAGES)
      if (r.covered < from) return 'none'
      const spotFrom = r.covered - BACKFILL_SPOT_BLOCKS + 1n > from ? r.covered - BACKFILL_SPOT_BLOCKS + 1n : from
      const spot = await src.readLogs(usdc, safes, spotFrom, r.covered)
      const inSpot = (l: TransferLog) => l.blockNumber != null && l.blockNumber >= spotFrom && l.blockNumber <= r.covered
      if (!sameTransfers(r.logs.filter(inSpot), spot.filter(inSpot))) {
        console.warn(`[flow-cover] HyperSync and the RPC differ on blocks ${spotFrom}..${r.covered}; the backfill reads this tick from the RPC`)
        return 'none'
      }
      if (r.covered < covered) covered = r.covered
      reads.push({ group, logs: r.logs })
    }
    // Rows past `covered` (another group read further) are kept too: they are read again next tick, and merged once.
    for (const { group, logs } of reads) await record(src, group, logs, foundAt)
    job.next = (covered + 1n).toString()
    console.log(`[flow-cover] backfill read blocks ${from}..${covered} from HyperSync`)
    return covered < end ? 'more' : 'done'
  } catch (e) {
    console.error('[flow-cover] backfill HyperSync read failed; RPC pages this tick', e instanceof Error ? e.message : String(e))
    return 'none'
  }
}

/** Whether two lists hold the same Transfers (by tx, log index, block, recipient and value), order aside. */
function sameTransfers(a: readonly TransferLog[], b: readonly TransferLog[]): boolean {
  const key = (l: TransferLog) => [l.transactionHash?.toLowerCase(), l.logIndex, l.blockNumber, l.args?.from?.toLowerCase(), l.args?.to?.toLowerCase(), l.args?.value].map(String).join('|')
  if (a.length !== b.length) return false
  const x = a.map(key).sort()
  const y = b.map(key).sort()
  return x.every((k, i) => k === y[i])
}

/**
 * RPC pages from job.next, at most `pages` x DEPOSIT_PAGE_BLOCKS blocks this tick. A page answered lets the next one
 * be twice as long (up to the tick's blocks); a failed one ends the tick and halves the page (down to
 * BACKFILL_MIN_PAGE_BLOCKS), so a range a provider refuses as too wide is read in smaller pieces. otto/mamoru#608: a page
 * the proxy refuses under its history cap also ends the tick with job.next where it was (the range is not covered, and
 * asked again next tick). Deferred to a later window, it keeps its size: it was not refused for its width. Wider than
 * the whole window, it is halved like a page a provider refuses as too wide, so it fits a later window.
 */
async function rpcPages(src: CoverSource, job: FlowBackfillJob, byUsdc: Map<string, CoverAccount[]>, foundAt: string, pages: number): Promise<void> {
  const budget = BigInt(Math.max(0, pages)) * DEPOSIT_PAGE_BLOCKS
  if (budget === 0n || BigInt(job.next) > BigInt(job.to)) return
  let page = pageOf(job, budget)
  let read = 0n
  try {
    while (read < budget && BigInt(job.next) <= BigInt(job.to) && !src.overBudget()) {
      const from = BigInt(job.next)
      const size = page < budget - read ? page : budget - read
      const to = from + size - 1n < BigInt(job.to) ? from + size - 1n : BigInt(job.to)
      try {
        for (const [, group] of byUsdc) await record(src, group, await src.readLogs(group[0]!.usdc, group.map((a) => a.acc.ctx.address as Address), from, to), foundAt)
      } catch (e) {
        if (!historyDeferred(e)) page = page / 2n > BACKFILL_MIN_PAGE_BLOCKS ? page / 2n : BACKFILL_MIN_PAGE_BLOCKS
        throw e
      }
      read += to - from + 1n
      job.next = (to + 1n).toString()
      page = page * 2n < budget ? page * 2n : budget
    }
  } catch (e) {
    if (historyCapped(e)) console.log(`[flow-cover] backfill page from block ${job.next} ${historyDeferred(e) ? 'deferred: the RPC history cap is spent this hour' : 'wider than the RPC history cap: halved'}; read again next tick`)
    else console.error('[flow-cover] backfill page failed', e instanceof Error ? e.message : String(e))
  }
  job.page = page.toString()
}

/** The job's RPC page size: its `page` within [BACKFILL_MIN_PAGE_BLOCKS, max], else DEPOSIT_PAGE_BLOCKS (at most max). */
function pageOf(job: FlowBackfillJob, max: bigint): bigint {
  const p = job.page !== undefined && /^\d+$/.test(job.page) ? BigInt(job.page) : DEPOSIT_PAGE_BLOCKS
  const low = BACKFILL_MIN_PAGE_BLOCKS < max ? BACKFILL_MIN_PAGE_BLOCKS : max
  return p < low ? low : p > max ? max : p
}

/**
 * Keeps the deposits and mints of `logs` for each account of `group`, every row dated by its block's time. A row whose
 * log came without one costs an RPC block read; over the RPC budget the read stops and nothing of the group is kept
 * (the range is read again, so a wide read can never spend past the budget).
 */
async function record(src: CoverSource, group: readonly CoverAccount[], logs: readonly TransferLog[], foundAt: string): Promise<void> {
  // Rows are dated before any is kept: a row dated when it was found would be a months-old deposit dated today.
  const rows = group.map(({ acc }) => ({ acc, ...rowsOf(acc, logs, src.registry, foundAt) }))
  const times = new Map<string, string>()
  for (const r of rows)
    for (const x of [...r.deposits, ...r.mints])
      if (x.at === foundAt && !times.has(x.block)) {
        if (src.overBudget()) throw new Error('over the RPC budget while dating rows')
        times.set(x.block, new Date(Number(await src.blockTime(BigInt(x.block))) * 1000).toISOString())
      }
  for (const r of rows) {
    for (const x of [...r.deposits, ...r.mints]) if (x.at === foundAt) x.at = times.get(x.block)!
    keep(r.acc, r.deposits, r.mints)
  }
}

/** The deposits and mints of `logs` for `acc`'s Safe. */
function rowsOf(acc: AccountState, logs: readonly TransferLog[], registry: Registry, foundAt: string) {
  const safe = acc.ctx.address as Address
  const ownTx = ownTxOf(acc)
  const mine = logs.filter((l) => l.args?.to?.toLowerCase() === safe.toLowerCase())
  return { deposits: depositsOf(mine, safe, registry, foundAt, ownTx), mints: mintsOf(mine, safe, foundAt, ownTx) }
}

/** Merges rows into the account's lists. */
function keep(acc: AccountState, deposits: DepositRow[], mints: MintRow[]): void {
  if (deposits.length) {
    const { rows, added } = mergeDeposits(acc.deposits ?? [], deposits)
    if (added.length) acc.deposits = rows
  }
  if (mints.length) acc.flowMints = mergeMints(acc.flowMints ?? [], mints)
}

/**
 * At most this many starts verified per snapshot tick (two archive reads each); a failed one waits VERIFY_RETRY_MS.
 * Once a job is read in a tick or two, this is what paces the covers: 48 Safes take 3 ticks (the same reads in all).
 */
export const VERIFY_PER_TICK = 16
export const VERIFY_RETRY_MS = 3_600_000
const verifyFailedAt = new WeakMap<AccountState, number>()

/**
 * Proves each unproven cover's start: no op of the account older than it, and at fromBlock - 1 the Safe had no code and
 * its USDC was under DEPOSIT_MIN_USDC. Code or a balance there sends the start back to the backfill (the job reads
 * BACKFILL_MARGIN_BLOCKS further back, down to before the Safe existed). VERIFY_PER_TICK starts per tick, none over the
 * RPC budget; a read that fails is tried again after VERIFY_RETRY_MS (a node without history keeps the cover unsent).
 */
export async function verifyCovers(src: CoverSource, now = Date.now()): Promise<void> {
  let changed = false
  let reads = 0
  for (const { acc, usdc } of src.accounts()) {
    if (reads >= VERIFY_PER_TICK || src.overBudget()) break
    if (now - (verifyFailedAt.get(acc) ?? -Infinity) < VERIFY_RETRY_MS) continue
    const c = acc.flowCover
    const safe = acc.ctx.address.toLowerCase()
    if (!c || c.safe !== safe || c.backfill || c.verified) continue
    const op = firstOp(acc)
    const from = BigInt(c.fromBlock)
    if (op !== undefined && from > op) continue // planBackfill reads it back
    let empty = true
    try {
      if (from > 0n) {
        reads++
        const deployed = await src.deployedAt(acc.ctx.address as Address, from - 1n)
        empty = !deployed && (await src.balanceAt(usdc, acc.ctx.address as Address, from - 1n)) < DEPOSIT_MIN_USDC
      }
    } catch (e) {
      verifyFailedAt.set(acc, now)
      console.error(`[flow-cover] ${acc.accountKey} start ${from - 1n} not read`, e instanceof Error ? e.message : String(e))
      continue
    }
    if (acc.flowCover !== c) continue // a look moved it meanwhile
    // A new object either way: a later start never inherits `verified`.
    acc.flowCover = empty ? { safe: c.safe, fromBlock: c.fromBlock, verified: true } : { safe: c.safe, fromBlock: c.fromBlock, backfill: true }
    changed = true
  }
  if (changed) src.save()
}

/**
 * Moves the deposit cursor of each idle account (neither active nor armed: no engine runs its deposit look, as for a
 * sleeve that was left) up to `block` less the deposit look's confirmation depth, reading the incoming USDC Transfers
 * of (cursor, line] as the backfill reads them (HyperSync up to finalized, then RPC pages) and keeping the deposits and
 * mints found. Without it such a cursor stays where the last look left it and sweepThrough never vouches the account
 * through a later block (otto/mamoru#438: Monad sleeves left on 23-26 Nov). Only while no backfill job runs, so a tick
 * never reads more RPC pages than the backfill alone; a cursor a deposit look moved meanwhile is left as the look set it.
 * Never throws; what was read stays read (the cursor is where the reads reached).
 */
export async function catchUpIdle(src: CoverSource, block: bigint, pages = BACKFILL_PAGES_PER_TICK): Promise<void> {
  if (src.overBudget() || src.job()) return
  const line = block - secondsToBlocks(src.registry.chainId, DEPOSIT_CONFIRM_SECONDS)
  const due: { a: CoverAccount; seen: NonNullable<AccountState['depositsSeen']> }[] = []
  for (const a of src.accounts()) {
    const { acc } = a
    const cursor = cursorOf(acc)
    if (acc.active || acc.armed || cursor === undefined || cursor >= line || !acc.flowCover?.verified || acc.flowCover.backfill || acc.flowCover.safe !== acc.ctx.address.toLowerCase()) continue
    due.push({ a, seen: acc.depositsSeen! })
  }
  if (!due.length) return
  const start = due.reduce((m, d) => (BigInt(d.seen.block) < m ? BigInt(d.seen.block) : m), line) + 1n
  // The backfill's readers over a job of its own, never stored: the cursors are where it resumes.
  const job: FlowBackfillJob = { from: start.toString(), to: line.toString(), next: start.toString(), accounts: [] }
  const byUsdc = new Map<string, CoverAccount[]>()
  for (const { a } of due) byUsdc.set(a.usdc.toLowerCase(), [...(byUsdc.get(a.usdc.toLowerCase()) ?? []), a])
  const foundAt = new Date().toISOString()
  try {
    const wide = await wideTick(src, job, byUsdc, foundAt)
    if (wide !== 'more') await rpcPages(src, job, byUsdc, foundAt, pages)
  } catch (e) {
    console.error('[flow-cover] idle catch-up failed', e instanceof Error ? e.message : String(e))
  }
  const reached = BigInt(job.next) - 1n
  let moved = 0
  for (const { a, seen } of due) {
    if (a.acc.depositsSeen !== seen || reached <= BigInt(seen.block)) continue
    a.acc.depositsSeen = { safe: seen.safe, block: reached.toString() }
    moved++
  }
  if (moved) {
    src.save()
    console.log(`[flow-cover] idle catch-up: ${moved} Safe${moved === 1 ? '' : 's'} read through block ${reached}`)
  }
}

/**
 * Chain time under the last vouched head the next sweep reads again: the deposit look's own finality depth
 * (DEPOSIT_CONFIRM_SECONDS, 10 min), the depth the cursor itself never passes. Only what lay deeper than that, and was
 * found clean, is not read again; a reorg reaching deeper would already break the deposit look's cursor.
 */
export const SWEEP_REREAD_SECONDS = DEPOSIT_CONFIRM_SECONDS
/**
 * Over the keyed RPC budget the sweep still runs, at most this many pages per tick: an incremental Base tick reads
 * 3,000 blocks again plus 1,500 new (5 min), one request of DEPOSIT_LOOK_BLOCKS; 4 pages of span leave room for a late tick.
 */
export const SWEEP_OVER_BUDGET_PAGES = 4n
/** Per account, the last range the sweep found clean: (cursor, block] of `safe` held no deposit or mint. Process memory. */
const swept = new WeakMap<AccountState, { safe: string; cursor: bigint; block: bigint }>()

/**
 * The block each covered account is vouched through: the snapshot's block when (cursor, block] holds no deposit or mint
 * (one topic-OR read for every such Safe, at most `maxPages` pages). Incremental (otto/mamoru#438): a range an earlier
 * sweep found clean for the same Safe and a cursor at or past that sweep's is not read again, except its last
 * SWEEP_REREAD_SECONDS; so a tick reads one request of about 4,500 blocks on Base instead of up to 16,000 blocks, and the sweep can go on over the RPC budget (withCover). An
 * account with an arrival there, or whose unread range is longer than `maxPages` pages, is not vouched this tick (the
 * next look records the arrival once it is final).
 */
export async function sweepThrough(src: CoverSource, block: bigint, maxPages = SWEEP_MAX_PAGES): Promise<Map<string, bigint>> {
  const out = new Map<string, bigint>()
  const reread = secondsToBlocks(src.registry.chainId, SWEEP_REREAD_SECONDS)
  const due: { a: CoverAccount; cursor: bigint; from: bigint }[] = []
  for (const a of src.accounts()) {
    const cursor = cursorOf(a.acc)
    if (cursor === undefined || !a.acc.flowCover?.verified || a.acc.flowCover.backfill) continue
    if (cursor >= block) {
      out.set(a.acc.accountKey, block)
      continue
    }
    const safe = a.acc.ctx.address.toLowerCase()
    const prior = swept.get(a.acc)
    // A clean (c0, b0] with c0 <= cursor holds (cursor, b0 - reread] clean too; a cursor moved back reads it all again.
    const known = prior && prior.safe === safe && prior.cursor <= cursor && prior.block - reread > cursor ? prior.block - reread : cursor
    const from = known < block ? known : block
    if (block - from <= maxPages * DEPOSIT_PAGE_BLOCKS) due.push({ a, cursor, from })
  }
  const byUsdc = new Map<string, typeof due>()
  for (const d of due) byUsdc.set(d.a.usdc.toLowerCase(), [...(byUsdc.get(d.a.usdc.toLowerCase()) ?? []), d])
  for (const [, group] of byUsdc) {
    const start = group.reduce((m, d) => (d.from < m ? d.from : m), block) + 1n
    const logs: TransferLog[] = []
    try {
      // otto/mamoru#456: requests of DEPOSIT_LOOK_BLOCKS (two at most), not SWEEP_MAX_PAGES pages: the same blocks.
      for (let from = start; from <= block; from += DEPOSIT_LOOK_BLOCKS) {
        const to = from + DEPOSIT_LOOK_BLOCKS - 1n < block ? from + DEPOSIT_LOOK_BLOCKS - 1n : block
        logs.push(...(await src.readLogs(group[0]!.a.usdc, group.map((d) => d.a.acc.ctx.address as Address), from, to)))
      }
    } catch (e) {
      console.error('[flow-cover] through check failed', e instanceof Error ? e.message : String(e))
      continue
    }
    for (const { a, cursor, from } of group) {
      const safe = a.acc.ctx.address as Address
      const after = logs.filter((l) => l.args?.to?.toLowerCase() === safe.toLowerCase() && l.blockNumber != null && l.blockNumber > from)
      const ownTx = ownTxOf(a.acc)
      if (!depositsOf(after, safe, src.registry, '', ownTx).length && !mintsOf(after, safe, '', ownTx).length) {
        out.set(a.acc.accountKey, block)
        swept.set(a.acc, { safe: safe.toLowerCase(), cursor, block })
      } else swept.delete(a.acc)
    }
  }
  return out
}

/**
 * The snapshot with each covered account's cover on its receipts entry (one is added for an account with none). The
 * entry's flows are built again at the same moment as its cover: a deposit look or a backfill page that recorded rows
 * after the receipts were built moved the cursor the cover vouches from, so the flows must hold those rows too.
 */
export async function withCover<S extends Snapshot & { receipts?: AccountReceiptsWire[] }>(snapshot: S, src: CoverSource): Promise<S> {
  try {
    await backfillTick(src)
  } catch (e) {
    console.error('[flow-cover] backfill tick failed', e instanceof Error ? e.message : String(e))
  }
  let through = new Map<string, bigint>()
  try {
    if (!src.overBudget()) {
      await catchUpIdle(src, snapshot.block)
      await verifyCovers(src)
      through = await sweepThrough(src, snapshot.block)
    } else {
      // Over the keyed RPC budget (most hours from about :20 to :00 on Base) only the incremental sweep runs (a few pages):
      // without it every cover went out with no `through` and the Portfolio read n/a until the hour turned (#438).
      through = await sweepThrough(src, snapshot.block, SWEEP_OVER_BUDGET_PAGES)
    }
  } catch (e) {
    console.error('[flow-cover] through check failed', e instanceof Error ? e.message : String(e))
  }
  const receipts = [...(snapshot.receipts ?? [])]
  for (const { acc } of src.accounts()) {
    const cover = coverWire(acc, acc.ctx.address, through.get(acc.accountKey))
    if (!cover) continue
    const flows = accountFlows(acc.deposits, acc.ops)
    const i = receipts.findIndex((r) => r.safe.toLowerCase() === acc.ctx.address.toLowerCase())
    const entry: AccountReceiptsWire = { ...(i >= 0 ? receipts[i]! : { safe: acc.ctx.address, days: [] }), cover }
    if (flows.length) entry.flows = flows
    else delete entry.flows
    if (i >= 0) receipts[i] = entry
    else receipts.push(entry)
  }
  return { ...snapshot, receipts }
}

/** The topic-OR read of incoming USDC Transfers for a viem client. */
export function transfersTo(client: { getLogs(args: unknown): Promise<unknown> }): CoverSource['readLogs'] {
  return async (usdc, safes, from, to) => (await client.getLogs({ address: usdc, event: TRANSFER, args: { to: safes }, fromBlock: from, toBlock: to })) as TransferLog[]
}

/** The CoverSource of an operator: its state file, its accounts and one log reader (and HyperSync, when it has it). */
export function coverSource(
  store: { state: { flowBackfill?: FlowBackfillJob }; save(): void },
  operator: { coverAccounts(): CoverAccount[] },
  readLogs: CoverSource['readLogs'],
  blockTime: CoverSource['blockTime'],
  balanceAt: CoverSource['balanceAt'],
  deployedAt: CoverSource['deployedAt'],
  registry: Registry,
  overBudget: () => boolean,
  wide?: Pick<CoverSource, 'readWide' | 'finalized' | 'wideDead'>,
): CoverSource {
  return {
    accounts: () => operator.coverAccounts(),
    registry,
    readLogs,
    ...(wide?.readWide && wide.finalized ? { readWide: wide.readWide, finalized: wide.finalized, ...(wide.wideDead ? { wideDead: wide.wideDead } : {}) } : {}),
    blockTime,
    balanceAt,
    deployedAt,
    job: () => store.state.flowBackfill,
    setJob: (job) => {
      store.state.flowBackfill = job
    },
    save: () => store.save(),
    overBudget,
  }
}

/** The archive balance read for a viem client. */
export function usdcBalanceAt(client: { readContract(args: unknown): Promise<unknown> }): CoverSource['balanceAt'] {
  return async (usdc, safe, block) => (await client.readContract({ address: usdc, abi: BALANCE_OF, functionName: 'balanceOf', args: [safe], blockNumber: block })) as bigint
}

/** The archive code read for a viem client. */
export function codeAt(client: { getCode(args: { address: Address; blockNumber: bigint }): Promise<Hex | undefined> }): CoverSource['deployedAt'] {
  return async (safe, block) => {
    const code = await client.getCode({ address: safe, blockNumber: block })
    return !!code && code !== '0x'
  }
}

const TRANSFER_TOPIC = encodeEventTopics({ abi: [TRANSFER], eventName: 'Transfer' })[0] as Hex
const padded = (a: Address) => `0x${a.slice(2).toLowerCase().padStart(64, '0')}`

/** A HyperSync log as the Transfer the RPC reader decodes (no block time: hypersyncTransfers adds HyperSync's); null when it is not one. */
export function transferOf(l: RpcLog): TransferLog | null {
  try {
    const d = decodeEventLog({ abi: [TRANSFER], topics: l.topics as [Hex, ...Hex[]], data: l.data as Hex })
    return { args: d.args as TransferLog['args'], transactionHash: l.transactionHash as Hex, logIndex: Number(BigInt(l.logIndex)), blockNumber: BigInt(l.blockNumber) }
  } catch {
    return null
  }
}

/**
 * The backfill's HyperSync reader (#459's reader, its process-wide minute budget): incoming USDC Transfers to `safes`,
 * up to `pages` requests, stopping where they reach. Each request is counted on /metrics as the proxy counts its own.
 */
export function hypersyncTransfers(cfg: HyperSyncConfig, onRequest?: (page: number) => void): NonNullable<CoverSource['readWide']> {
  return async (usdc, safes, from, to, pages) => {
    const filter = { address: usdc, topics: [TRANSFER_TOPIC, null, safes.map(padded)] }
    const r = await hypersyncLogs({ ...cfg, maxPages: pages }, filter, from, to, { partial: true, onRequest, blockTimes: true })
    const logs = r.logs.flatMap((l) => {
      const t = transferOf(l)
      if (!t || l.address.toLowerCase() !== usdc.toLowerCase()) return []
      // Dated by HyperSync's block, so a long read costs no RPC block read per row.
      const at = r.times?.get(BigInt(l.blockNumber).toString())
      return [at !== undefined ? { ...t, blockTimestamp: at } : t]
    })
    return { logs, covered: r.covered }
  }
}
