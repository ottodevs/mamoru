// otto/mamoru#438: the operator's word on an account's flows (account_flow_cover) and the rule that turns it into a
// complete net deposited. Writer: one row per chain and account, replaced on every pull. Reader: coverComplete, used by
// value-series.ts. When in doubt the answer is partial: a reader shows n/a then, never a baseline that can claim a
// false gain.
import type { Db, DbStatement } from './env.ts'
import type { FlowWire } from './flows-ledger.ts'

export type FlowCoverWire = { from: number; through?: number; open: string[]; mints: { block: number; t: number; usdc: string }[] }
type Resolve = (chainId: number, address: string) => Promise<{ accountKey: string } | null>

const UPSERT = `INSERT INTO account_flow_cover (chain_id, account_key, from_block, through_block, open_json, mints_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(chain_id, account_key) DO UPDATE SET from_block = excluded.from_block, through_block = excluded.through_block,
  open_json = excluded.open_json, mints_json = excluded.mints_json, updated_at = excluded.updated_at`

const int = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
function valid(c: FlowCoverWire | undefined): c is FlowCoverWire {
  return !!c && int(c.from) && (c.through === undefined || int(c.through)) && Array.isArray(c.open) && c.open.every((r) => typeof r === 'string') && Array.isArray(c.mints) && c.mints.every((m) => int(m?.block) && int(m?.t) && typeof m?.usdc === 'string' && /^\d+$/.test(m.usdc))
}

/** The flows writeFlows stores (flows-ledger.ts): a dated row, in/out with a positive amount, gap with none. */
const storable = (f: FlowWire) => Number.isFinite(f.t) && typeof f.usdc === 'string' && /^\d+$/.test(f.usdc) && (f.kind === 'gap' ? BigInt(f.usdc) === 0n : (f.kind === 'in' || f.kind === 'out') && BigInt(f.usdc) > 0n)

/**
 * The same upsert for the writer behind `ledger_together`, with one rule for which cover stands (otto/mamoru#633): when both rows have a
 * `through_block`, the newer block wins; at the same block, or when either has none, the pull that started later wins (`updated_at` is the pull's own
 * time: a cover taken back at the same block, its `open` or its mints cleared, is the newer word, and an older pull of the same block that ends late is not). An older pull
 * that ends late never takes out an `open` or a mint that a newer one wrote.
 */
const UPSERT_FORWARD = `${UPSERT} WHERE excluded.through_block > account_flow_cover.through_block
  OR ((excluded.through_block IS NULL OR account_flow_cover.through_block IS NULL OR excluded.through_block = account_flow_cover.through_block) AND excluded.updated_at >= account_flow_cover.updated_at)`

/**
 * The cover row of one account as a statement, or null when it is not to be written: a malformed cover, or one whose flows writeFlows
 * would skip (it would vouch for a flow D1 does not hold): the row left behind falls behind the next read and reads as partial.
 */
export function coverStatement(db: Db, chainId: number, accountKey: string, r: { cover?: FlowCoverWire; flows?: FlowWire[] }, now: Date, forward = false): DbStatement | null {
  if (!valid(r.cover) || !(r.flows ?? []).every(storable)) return null
  const c = r.cover
  return db.prepare(forward ? UPSERT_FORWARD : UPSERT).bind(chainId, accountKey, c.from, c.through ?? null, JSON.stringify(c.open), JSON.stringify(c.mints), now.toISOString())
}

/** Replaces the cover row of every account of the snapshot that carries one. Call only after its flows were written. */
export async function writeCover(db: Db, snapshot: { chainId: number; receipts?: { safe: string; cover?: FlowCoverWire; flows?: FlowWire[] }[] }, now: Date, resolve: Resolve, together = false): Promise<number> {
  const stmts = []
  for (const r of snapshot.receipts ?? []) {
    // A malformed cover is not written, nor one whose flows writeFlows would have skipped (it would vouch for a flow D1
    // does not hold): the row left behind falls behind the next read and reads as partial.
    if (!valid(r.cover) || !(r.flows ?? []).every(storable)) continue
    const account = await resolve(snapshot.chainId, r.safe.toLowerCase())
    if (!account) continue
    const c = r.cover
    stmts.push(db.prepare(together ? UPSERT_FORWARD : UPSERT).bind(snapshot.chainId, account.accountKey, c.from, c.through ?? null, JSON.stringify(c.open), JSON.stringify(c.mints), now.toISOString()))
  }
  if (stmts.length) await db.batch(stmts)
  return stmts.length
}

export const BASE_CHAIN = 8453
export const MONAD_CHAIN = 143
const DAY_S = 86_400
/**
 * First-day tolerance (a second line of defence only). The day's first read is taken before the first deposit (its open
 * is 0 on every account seen), so the close is the only anchor and it carries what the money did between the deposits
 * and the end of the day. What can move it without a flow, each part bounded on its own:
 * - rounding and the yield of money outside positions (idle, the USDC vault): max(0.5 USDC, 0.1 %);
 * - the positions' accrued fees, which the day's row measures (fees_close_usdc), counted whole;
 * - the price of the positions' non-USDC side: 1 % of their principal at the close (lp_close_usdc), about a 2 % move
 *   of the other token in a half-USDC position (otto/mamoru#438: 5a7e0048's first day moved 0.4 % of its principal).
 * Money outside positions keeps the 0.5 USDC floor, so a missed deposit of the smallest amount the app deploys for
 * (1 USDC) on a first day without positions is caught.
 */
const TOLERANCE_ABS = 500_000
const TOLERANCE_REL = 1_000
const LP_DRIFT = 100
/** Raw USDC under one cent: an empty chain (value-series.ts EMPTY). Leading rows under it are not the first valued day. */
export const EMPTY_USDC = 10_000
/** Seconds before a chain's latest read within which a flow may still be in a later block (block time vs the operator's clock). */
/**
 * How far before a read's `read_at` a movement may be dated and still be missing from the value of an older read that a Worker puts back.
 * The snapshot reads the chain head at the START of a read and stamps `read_at` at its END (operator snapshot.ts: getBlockNumber ... new
 * Date()); the loop starts a read one interval (default 5 minutes, MAMORU_SNAPSHOT_MS) after the one before ended, and a read never outlasts its
 * interval. A value of the read before can therefore lack a movement dated from that read's block to this read's end: at most one interval
 * (between the starts) plus the time of this read plus the time of that one, under 2 intervals; plus 60 s for the operator's clock against
 * the block's time (the 60 s that were here) and the block time. 2 x 300 + 60 = 660 s: the figure may wait about 11 minutes after a
 * deposit or a withdrawal, never show it as a loss or a gain.
 */
export const READ_SPAN_S = 2 * 300 + 60

/**
 * The first row with value (close of at least one cent) of a chain's daily rows in day order: rows before it hold
 * nothing (a sleeve's rows from before it was funded), so neither the cover's start nor the first-day check is held to
 * them. All under a cent: the first row, as before.
 */
export function firstValued<T extends { total_close_usdc: number }>(rows: readonly T[]): T | undefined {
  return rows.find((r) => r.total_close_usdc >= EMPTY_USDC) ?? rows[0]
}
/** A CCTP mint is the amount burned less the transfer's fee: at most this share of it (1 %). */
const MINT_FEE_MAX = 100

/**
 * One chain with value: its first valued UTC day in account_daily (firstValued: blocks of the day's first and last read, close,
 * the positions' principal and accrued fees in that close), its latest read (block, unix seconds) and what it places on
 * the series' last day (after the transfers between the owner's Safes, value-series.ts bridgeMoves; raw USDC).
 */
export type ChainValue = { chainId: number; firstDay: string; firstBlock: number; firstCloseBlock: number; firstClose: number; firstLp: number; firstFees: number; latestBlock: number | null; latestT: number | null; placedNow: number; /** The latest row's total (raw USDC). */ latestTotal?: number }
export type CoverRow = { chain_id: number; from_block: number; through_block: number | null; open_json: string; mints_json: string }
export type CoverFlow = { kind: 'in' | 'out' | 'gap'; t_s: number; usd: number; chain_id: number }
export type CoverBridge = { direction: 'out' | 'home'; amount_usdc: number; state: string; burn_at: string | null; burn_block: number | null; minted_block: number | null }

/** The chain a bridge leaves from and the one it mints on: 'out' Base to Monad, 'home' Monad to Base. */
const legs = (b: CoverBridge) => (b.direction === 'out' ? { src: BASE_CHAIN, dst: MONAD_CHAIN } : { src: MONAD_CHAIN, dst: BASE_CHAIN })

/**
 * Whether the recorded flows are the whole story, per chain with value. The proof is the operator's: a cover row exists
 * only when the Safe held nothing before `from_block` (USDC balance at from - 1 under 0.01, no op older) and every
 * incoming USDC transfer since is a recorded flow or a listed mint. Each chain needs:
 * 1. a cover row with nothing open, from a block at or before the chain's first read (in that chain's own blocks);
 * 2. through the chain's latest read (a pull that failed to write flows, or a cover no longer sent, falls behind).
 *    A cover vouched past the latest read (the operator reads the flows of a Safe it no longer snapshots, a sleeve that
 *    was left) stands only for a chain that places nothing now and has no flow or mint after that read: the value
 *    series carries that read forward, so it must hold everything the flows hold;
 * 3. every mint matched, one to one, by a transfer between the owner's own Safes minted on that chain in that block for
 *    that amount less at most 1 % (a CCTP mint from elsewhere is money the flows do not hold);
 * 4. as a second line of defence, the first valued day's close not above what reached the chain by the end of that day
 *    (in - out + mints - bridges out burned by then) by more than the first-day tolerance (TOLERANCE_ABS above).
 * And no chain may hold flows or mints without value rows (its money would sit in the baseline and not in the value).
 * `bridges` null: the bridges table cannot be read; complete only with no mint to match and no bridge to count.
 */
export function coverComplete(chains: readonly ChainValue[], flows: readonly CoverFlow[], covers: ReadonlyMap<number, CoverRow>, bridges: readonly CoverBridge[] | null): { complete: boolean; why?: string } {
  if (!chains.length) return { complete: false, why: 'no-value' }
  const valued = new Set(chains.map((c) => c.chainId))
  for (const f of flows) if ((f.kind === 'in' || f.kind === 'out') && !valued.has(f.chain_id)) return { complete: false, why: `flows-without-value:${f.chain_id}` }
  for (const [chain, row] of covers) if (!valued.has(chain) && parse<unknown[]>(row.mints_json)?.length) return { complete: false, why: `mints-without-value:${chain}` }
  for (const c of chains) {
    const row = covers.get(c.chainId)
    if (!row) return { complete: false, why: `no-cover:${c.chainId}` }
    const open = parse<string[]>(row.open_json)
    const mints = parse<{ block: number; t: number; usdc: string }[]>(row.mints_json)
    if (!Array.isArray(open) || !Array.isArray(mints)) return { complete: false, why: `bad-cover:${c.chainId}` }
    if (open.length) return { complete: false, why: `open:${c.chainId}:${open[0]}` }
    if (row.from_block > c.firstBlock) return { complete: false, why: `cover-late:${c.chainId}` }
    if (row.through_block === null || c.latestBlock === null || row.through_block < c.latestBlock) return { complete: false, why: `cover-behind:${c.chainId}` }
    // A cover at the block read, or past it, vouches for no movement dated inside the span before that read (READ_SPAN_S): a value put back
    // from an older read may lack it while the flows hold it (a loss), or hold what the flows lack (a gain). One whose time is inside the
    // span counts as after, whatever the cover says.
    const after = (t: number) => c.latestT === null || t >= c.latestT - READ_SPAN_S
    // A chain that is empty by its latest row and by what it places, and no longer read after its withdrawal, would stay inside the span for good
    // (and keep the owner's other chains with it): a withdrawal dated at or before its last read is in that empty read. One later than it needs a
    // deposit or a mint before it, and those are not excused.
    // The block of a read is from its START, `latestT` from its end: a mint and the withdrawal of it inside one read would be excused with the burn already out
    // of the other chain, a false gain. So no excuse while a transfer towards this chain is not minted at or before the block read, or when the transfers are unknown.
    const towards = bridges === null || bridges.some((b) => legs(b).dst === c.chainId && b.state !== 'failed' && (b.minted_block === null || b.minted_block > c.latestBlock!))
    const empty = c.latestTotal !== undefined && c.latestTotal < EMPTY_USDC && c.placedNow < EMPTY_USDC && !towards
    const counts = (f: CoverFlow) => !(empty && f.kind === 'out' && c.latestT !== null && f.t_s <= c.latestT)
    if (flows.some((f) => f.chain_id === c.chainId && (f.kind === 'in' || f.kind === 'out') && after(f.t_s) && counts(f))) return { complete: false, why: `flows-after-read:${c.chainId}` }
    if (row.through_block > c.latestBlock) {
      if (c.placedNow >= EMPTY_USDC) return { complete: false, why: `cover-unread:${c.chainId}` }
      // A mint carries its block, compared exactly.
      if (mints.some((m) => m.block > c.latestBlock!)) return { complete: false, why: `flows-after-read:${c.chainId}` }
    }
    if (mints.length && !bridges) return { complete: false, why: `bridges-unknown:${c.chainId}` }
    const used = new Set<CoverBridge>()
    for (const m of mints) {
      const amount = Number(m.usdc)
      const b = bridges!.find((x) => !used.has(x) && x.state === 'minted' && legs(x).dst === c.chainId && x.minted_block === m.block && amount <= x.amount_usdc && amount >= x.amount_usdc - Math.floor(x.amount_usdc / MINT_FEE_MAX))
      if (!b) return { complete: false, why: `mint-unmatched:${c.chainId}:${m.block}` }
      used.add(b)
    }
    const end = Date.parse(`${c.firstDay}T00:00:00.000Z`) / 1000 + DAY_S - 1
    let explained = 0
    for (const f of flows) if (f.chain_id === c.chainId && f.t_s <= end) explained += f.kind === 'in' ? f.usd : f.kind === 'out' ? -f.usd : 0
    for (const m of mints) if (m.t <= end) explained += Number(m.usdc)
    for (const b of bridges ?? []) {
      if (legs(b).src !== c.chainId || (b.state !== 'burned' && b.state !== 'minted')) continue
      // The burn's block against the day's last read, on the source chain itself: a burn after that read is still in the
      // close (a send home records no burn time). Without a block, its time against the day's end; with neither, taken
      // as before the close: the stricter reading.
      const after = b.burn_block !== null ? b.burn_block > c.firstCloseBlock : b.burn_at !== null && Date.parse(b.burn_at) / 1000 > end
      if (!after) explained -= b.amount_usdc
    }
    const tolerance = Math.max(TOLERANCE_ABS, Math.abs(explained) / TOLERANCE_REL) + Math.max(0, c.firstFees) + Math.max(0, c.firstLp) / LP_DRIFT
    if (c.firstClose > explained + tolerance) return { complete: false, why: `first-day-unexplained:${c.chainId}` }
  }
  return { complete: true }
}

function parse<T>(json: string): T | null {
  try {
    return JSON.parse(json) as T
  } catch {
    return null
  }
}

const missing = (e: unknown) => /no such table/i.test(e instanceof Error ? e.message : String(e))

/** The cover rows of the owner's sleeves by chain; empty when the table is not migrated yet. */
export async function coversOf(db: Db, sleeves: readonly { chain_id: number; account_key: string }[]): Promise<Map<number, CoverRow>> {
  const out = new Map<number, CoverRow>()
  for (const s of sleeves) {
    try {
      const row = await db.prepare('SELECT chain_id, from_block, through_block, open_json, mints_json FROM account_flow_cover WHERE chain_id = ? AND account_key = ?').bind(s.chain_id, s.account_key).first<CoverRow>()
      if (row) out.set(s.chain_id, row)
    } catch (e) {
      if (!missing(e)) throw e
    }
  }
  return out
}

/** The owner's CCTP transfers between its Safes (keyed by the Base account); null when they cannot be read. */
export async function bridgesOf(db: Db, sleeves: readonly { chain_id: number; account_key: string }[]): Promise<CoverBridge[] | null> {
  const base = sleeves.find((s) => s.chain_id === BASE_CHAIN)
  if (!base) return []
  try {
    return (await db.prepare('SELECT direction, amount_usdc, state, burn_at, burn_block, minted_block FROM yield_ledger_bridges WHERE account_key = ?').bind(base.account_key).all<CoverBridge>()).results
  } catch (e) {
    if (!missing(e)) throw e
    return null
  }
}
