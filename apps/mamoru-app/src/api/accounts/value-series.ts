// Spec 013 STATS-R14: the Portfolio's Total value chart. One point per UTC day: the owner's accounts on every chain
// (Base account and its sleeves, `sleevesOfUser`) summed from `account_daily.total_close_usdc`, today's row being the
// running close the cron keeps updating. Chains are aligned by last known value, never by an exact join: a chain with
// no row on a day contributes its previous close and the point says `partial`; before a chain's first row it adds
// nothing (the account did not exist). The last point is also `partial` when a chain's latest read is older than
// VALUE_STALE_MS. Each point also carries `deposited`, the owner's net deposited USDC at the end of that UTC day
// (otto/mamoru#380: the flows of `account_flows`, in minus out, on every chain, as the baseline of "vs idle USDC"). It is
// the difference `usd - deposited` the Portfolio charts. `netDeposited.status` is `complete` only when the operator vouches
// that the recorded flows are the whole story on every chain with value (otto/mamoru#438, flow-cover.ts coverComplete);
// otherwise `partial` (or `none` with no flow), and a reader shows n/a for anything that needs the baseline.
// Intraday points from `account_worked_samples` are left out on purpose: those samples omit idle money
// whenever positions exist, so a sum of them would understate the value. Pure D1 reads.
//
// otto/mamoru#460: transfers between Base and Monad (yield_ledger_bridges). After Leave Monad the operator stops
// reading the Monad Safe, so its last close (read before the burn) was carried forward while the same USDC already
// counted on Base. Each day compares the transfers with that day's closing reads (`account_daily.block_close`, carried
// with the close), as Stats `inFlightNow` does for now: a transfer the source read still holds (read before the burn
// block, which is the burn tx's own block) and the destination read already holds (read at or after `minted_block`) is
// taken out of the source once. It is never added for a transfer in neither read: `minted_block` can be later than the
// real mint (an adopted mint records the block it was found at, mamoru-operator return-home.ts), so "not in the
// destination yet" is not certain and adding would count it twice. Such a day is only marked `partial`. With that
// upper bound the subtraction stays safe: at or after it the mint has happened. A chain whose placed value is under a
// cent is empty: a missing day of it is not partial, and its old read does not hold `asOf` back or make the series stale.
import type { Db } from '../env.ts'
import { sleevesOfUser } from './store.ts'
import { bridgesOf, coverComplete, coversOf, EMPTY_USDC, firstValued, type ChainValue } from '../flow-cover.ts'

export const VALUE_STALE_MS = 30 * 60 * 1000
/** Raw USDC under one cent: an empty chain (a left sleeve's dust). */
const EMPTY = 10_000
const BASE = 8453
const MONAD = 143

export type ValuePoint = { day: string; usd: number; partial?: true; /** Net deposited USDC at the end of this UTC day; absent when no flow is known. */ deposited?: number }
/** otto/mamoru#380: `usd` is the net deposited now (USDC sent minus withdrawn). `since`: the day of the first flow known. */
/** Why a figure that is missing is on its way: the operator's cover (or a day row) has not caught up with the last read ('cover-behind': within minutes, the page asks again in 20 s), or a movement is dated inside the read's span ('movement': it clears with the next pull, about 10 minutes). */
export type WaitReason = 'cover-behind' | 'movement'
/** `wait`: partial only because the operator's cover is behind the last read (it lands within minutes): the pull writes both together, but a Worker that still has the old writer can leave the gap (otto/mamoru#633). */
export type NetDeposited = { usd: number; status: 'complete' | 'partial' | 'none'; since?: string; wait?: WaitReason }
export type ValueSeriesView = {
  /** Oldest latest read among the chains that have one (ISO), null before the first read. */
  asOf: string | null
  points: ValuePoint[]
  /** Chain ids that contributed at least one row. */
  chains: number[]
  netDeposited: NetDeposited
}

type Close = { total: number; fees: number; block: number }
type Bridge = { direction: string; amount_usdc: number; state: string; burn_block: number | null; minted_block: number | null }

const usd = (baseUnits: number) => Math.round(baseUnits / 10_000) / 100

/**
 * What the bridges change in one day's closes: the amount each source chain still holds although its destination
 * already does (taken out of the source), and whether a transfer may be in neither read (the point is then partial).
 */
export function bridgeMoves(bridges: readonly Bridge[], base: Close | undefined, monad: Close | undefined): { out: Map<number, number>; unplaced: boolean } {
  const out = new Map<number, number>()
  let unplaced = false
  if (!base || !monad) return { out, unplaced }
  for (const b of bridges) {
    if ((b.state === 'burned' && b.burn_block === null) || (b.state === 'minted' && b.minted_block === null)) {
      unplaced = true
      continue
    }
    const [src, dst, srcChain] = b.direction === 'out' ? [base, monad, BASE] : [monad, base, MONAD]
    const inSource = b.burn_block === null ? b.state === 'sending' || b.state === 'requested' : src.block < b.burn_block
    const inDest = b.state === 'minted' && dst.block >= b.minted_block!
    if (inSource && inDest) {
      // The read is before the burn, but it holds the burned money only if nothing arrived on the source chain between
      // the two (review #426 r3). A transfer into that chain minted after the read and by the burn: not certain, so the
      // day is partial and nothing is taken out. A deposit from outside the app in that window is not visible here (the
      // same limit as Stats); the clamp at zero bounds what it can take out.
      const arrived = bridges.some((a) => a !== b && a.state === 'minted' && a.minted_block !== null && (a.direction === 'out' ? MONAD : BASE) === srcChain && a.minted_block > src.block && a.minted_block <= b.burn_block!)
      if (arrived) unplaced = true
      else out.set(srcChain, (out.get(srcChain) ?? 0) + b.amount_usdc)
    } else if (!inSource && !inDest) unplaced = true
  }
  return { out, unplaced }
}

export async function loadValueSeries(db: Db, userId: string, now: Date): Promise<ValueSeriesView> {
  return (await loadValueSeriesDetail(db, userId, now)).view
}

/**
 * The series plus, per day, the uncollected fees inside each day's total (account_daily.fees_close_usdc, carried the
 * same way, raw USDC): vs-idle.ts takes them out of a total, since pending fees are shown apart, not as earned.
 */
type Detail = { view: ValueSeriesView; pending: Map<string, number>; flows: Flow[]; /** Some chain's latest row was written in the last minutes. */ fresh?: boolean; /** The block on Base that the last point is of. */ block?: number }

/** How long after a read's row was written the figure may still be waiting for the rest of its pull (the Worker pulls every 10 minutes). */
const FRESH_MS = 10 * 60_000

/**
 * What a pull writes, as one string: each Safe's latest read, its cover and its flows, and the day row of that read. A reader that finds
 * it changed across its own reads has mixed two pulls (the old value with the new flows and cover): it reads again, once.
 */
async function writeStamp(db: Db, sleeves: readonly { chain_id: number; account_key: string }[]): Promise<string> {
  const sql = [
    'SELECT block, read_at, updated_at FROM account_snapshot_latest WHERE chain_id = ? AND account_key = ?',
    'SELECT through_block, from_block, updated_at FROM account_flow_cover WHERE chain_id = ? AND account_key = ?',
    'SELECT COUNT(*) AS n, MAX(updated_at) AS at FROM account_flows WHERE chain_id = ? AND account_key = ?',
    'SELECT day, block_close, total_close_usdc FROM account_daily WHERE chain_id = ? AND account_key = ? ORDER BY day DESC LIMIT 1',
  ]
  if (sleeves.length === 0) return '[]'
  const statements = sleeves.flatMap((s) => sql.map((q) => db.prepare(q).bind(s.chain_id, s.account_key)))
  try {
    // One round trip for all of them (a batch is one transaction: the stamp is of one moment, which separate reads are not).
    return JSON.stringify((await db.batch(statements)).map((r) => (r as { results?: unknown[] }).results ?? []))
  } catch (e) {
    // A table not migrated yet: read what there is, one by one.
    if (!/no such table/i.test(e instanceof Error ? e.message : String(e))) throw e
    const parts: unknown[] = []
    for (const st of statements) {
      try {
        parts.push((await st.all<unknown>()).results)
      } catch (e2) {
        if (!/no such table/i.test(e2 instanceof Error ? e2.message : String(e2))) throw e2
        parts.push(null)
      }
    }
    return JSON.stringify(parts)
  }
}

export async function loadValueSeriesDetail(db: Db, userId: string, now: Date): Promise<Detail> {
  const sleeves = await sleevesOfUser(db, userId)
  // otto/mamoru#633: the rows are read in separate queries, and a pull that commits between them gives the value of one read with the
  // flows and cover of another. Read again if they moved; if they moved twice, the answer is partial and says it is on its way.
  let last: Detail | null = null
  for (let attempt = 0; attempt < 2; attempt++) {
    const before = await writeStamp(db, sleeves)
    last = await readValueSeries(db, sleeves, now)
    if ((await writeStamp(db, sleeves)) === before) return last
  }
  // Moved under twice: a pull is landing as it reads. The answer is partial, and it waits only when a reason stands for it: the read's own
  // (a cover behind, a day row behind, a movement in the span) or rows written in the last minutes (that is what moved the stamp).
  const v = last!.view.netDeposited
  if (v.status !== 'none') last!.view.netDeposited = { ...v, status: 'partial', ...(v.wait ? {} : last!.fresh ? { wait: 'cover-behind' as const } : {}) }
  return last!
}

async function readValueSeries(db: Db, sleeves: Awaited<ReturnType<typeof sleevesOfUser>>, now: Date): Promise<Detail> {
  const pending = new Map<string, number>()
  const perChain: { chainId: number; byDay: Map<string, Close>; readAt: string | null }[] = []
  const valued: ChainValue[] = []
  // What each chain's rows say, for the one rule below: the newest day row against the latest row, and whether the latest was written lately.
  const rowsOf = new Map<number, { newestDay: string; newestBlock: number; latestDay: string | null; latestBlock: number | null; latestTotal: number; fresh: boolean }>()
  for (const s of sleeves) {
    const rows = (await db
      .prepare('SELECT day, total_close_usdc, fees_close_usdc, lp_close_usdc, block_open, block_close FROM account_daily WHERE chain_id = ? AND account_key = ? ORDER BY day')
      .bind(s.chain_id, s.account_key)
      .all<{ day: string; total_close_usdc: number; fees_close_usdc: number; lp_close_usdc: number; block_open: number; block_close: number }>()).results
    if (!rows.length) continue
    const last = await db
      .prepare('SELECT read_at, block, updated_at, total_usdc FROM account_snapshot_latest WHERE chain_id = ? AND account_key = ?')
      .bind(s.chain_id, s.account_key)
      .first<{ read_at: string; block: number; updated_at: string | null; total_usdc: number }>()
    perChain.push({
      chainId: s.chain_id,
      byDay: new Map(rows.map((r) => [r.day, { total: r.total_close_usdc, fees: r.fees_close_usdc ?? 0, block: r.block_close }])),
      readAt: last?.read_at ?? null,
    })
    // otto/mamoru#438: the cover is held to the first row with value; a sleeve's rows from before it was funded hold nothing.
    const first = firstValued(rows)!
    const readT = last ? Date.parse(last.read_at) / 1000 : NaN
    const newest = rows[rows.length - 1]!
    rowsOf.set(s.chain_id, {
      newestDay: newest.day,
      newestBlock: newest.block_close,
      latestDay: last ? last.read_at.slice(0, 10) : null,
      latestBlock: last?.block ?? null,
      latestTotal: last?.total_usdc ?? 0,
      fresh: !!last?.updated_at && now.getTime() - Date.parse(last.updated_at) < FRESH_MS,
    })
    valued.push({
      chainId: s.chain_id,
      firstDay: first.day,
      firstBlock: first.block_open,
      firstCloseBlock: first.block_close,
      firstClose: first.total_close_usdc,
      firstLp: first.lp_close_usdc ?? 0,
      firstFees: first.fees_close_usdc ?? 0,
      latestBlock: last?.block ?? null,
      latestT: Number.isFinite(readT) ? Math.floor(readT) : null,
      latestTotal: last?.total_usdc ?? 0,
      placedNow: 0, // set from the last point below
    })
  }
  if (!perChain.length) return { view: { asOf: null, points: [], chains: [], netDeposited: { usd: 0, status: 'none' } }, pending, flows: [] }

  const baseKey = sleeves.find((s) => s.chain_id === BASE)?.account_key
  let bridges: Bridge[] = []
  if (baseKey && perChain.some((c) => c.chainId === MONAD)) {
    try {
      bridges = (await db
        .prepare("SELECT direction, amount_usdc, state, burn_block, minted_block FROM yield_ledger_bridges WHERE account_key = ? AND state IN ('sending', 'requested', 'burned', 'minted')")
        .bind(baseKey)
        .all<Bridge>()).results
    } catch {
      bridges = [] // table not migrated yet: closes as they are
    }
  }

  const days = [...new Set(perChain.flatMap((c) => [...c.byDay.keys()]))].sort()
  const firstDay = new Map(perChain.map((c) => [c.chainId, [...c.byDay.keys()].sort()[0]!]))
  const lastKnown = new Map<number, Close>()
  const placedOn = new Map<number, number>() // each chain's placed value on the last day
  const points: ValuePoint[] = days.map((day) => {
    const closes = new Map<number, { close: Close; carried: boolean }>()
    for (const c of perChain) {
      if (day < firstDay.get(c.chainId)!) continue
      const v = c.byDay.get(day)
      if (v !== undefined) lastKnown.set(c.chainId, v)
      closes.set(c.chainId, { close: v ?? lastKnown.get(c.chainId)!, carried: v === undefined })
    }
    const moves = bridgeMoves(bridges, closes.get(BASE)?.close, closes.get(MONAD)?.close)
    let total = 0
    let partial = moves.unplaced
    let fees = 0
    for (const [chainId, { close, carried }] of closes) {
      const placed = Math.max(0, close.total - (moves.out.get(chainId) ?? 0))
      placedOn.set(chainId, placed)
      if (carried && placed >= EMPTY) partial = true
      total += placed
      // Pending fees are inside the close; a chain whose money already counts elsewhere (#460) keeps at most what it still places.
      fees += Math.min(close.fees, placed)
    }
    pending.set(day, fees)
    return { day, usd: usd(total), ...(partial ? { partial: true as const } : {}) }
  })

  const flows = await flowsOf(db, sleeves)
  const netDeposited = applyFlows(points, flows)
  // otto/mamoru#438: complete only on the operator's word for every chain with value (flow-cover.ts).
  for (const v of valued) v.placedNow = placedOn.get(v.chainId) ?? 0
  if (netDeposited.status === 'partial') {
    const covers = await coversOf(db, sleeves)
    const bridges = await bridgesOf(db, sleeves)
    const cover = coverComplete(valued, flows, covers, bridges)
    // The one rule. The net is whole only if, for every chain that places value (by its latest row, or by what its day rows carry after the
    // transfers between the owner's Safes, whichever is larger): (a) its newest day row is of the day and block of its latest row; (b) its
    // cover reaches that block; (c) no movement is dated inside the span before the read (flow-cover.ts READ_SPAN_S), the cover at that
    // block or past it. A Safe that left and was emptied carries nothing after the transfers, so its stale day row asks nothing of (a).
    const behind = [...rowsOf].filter(([chain, r]) => (r.latestTotal >= EMPTY_USDC || (placedOn.get(chain) ?? 0) >= EMPTY_USDC) && (r.newestDay !== r.latestDay || r.newestBlock !== r.latestBlock))
    if (cover.complete && behind.length === 0) netDeposited.status = 'complete'
    else {
      // Missing only because its pull is not whole yet, and the rows of the chain that the reason names were written in the last minutes:
      // it lands with the next write. Only that chain is held to what it will be, so a cover unread or a movement after the read on
      // another chain is not hidden behind it.
      const why = cover.why ?? ''
      const chain = Number(why.split(':')[1])
      const freshOf = (c: number) => rowsOf.get(c)?.fresh === true
      const held = (patch: Partial<ChainValue>) => coverComplete(valued.map((v) => (v.chainId === chain ? { ...v, ...patch } : v)), flows, covers, bridges).complete
      const named = freshOf(chain)
      if (why.startsWith('flows-after-read:') && named && bridges !== null && behind.every(([c]) => freshOf(c)) && held({ latestT: Number.MAX_SAFE_INTEGER })) {
        // A movement in the span blocks by itself (a day row behind or not): it clears with the next pull.
        netDeposited.wait = 'movement'
      } else if (behind.length) {
        // (a) fails on a chain: the pull wrote its latest row and not yet its day row (or the reverse). Waits when every such chain is fresh and the cover,
        // once caught up, would vouch; the first day short for a moment (production's close over a newer one) is this too, on a chain that is behind.
        const caught = cover.complete || (why.startsWith('first-day-unexplained:') && behind.some(([c]) => c === chain)) || (why.startsWith('cover-behind:') && named && held({ latestBlock: covers.get(chain)?.through_block ?? null }))
        if (caught && behind.every(([c]) => freshOf(c))) netDeposited.wait = 'cover-behind'
      } else if (named && why.startsWith('cover-behind:') && held({ latestBlock: covers.get(chain)?.through_block ?? null })) netDeposited.wait = 'cover-behind'
    }
  }

  // An empty sleeve (left, or never refilled) is not read any more and says nothing about freshness. Base always counts.
  const live = perChain.filter((c) => c.chainId === BASE || (placedOn.get(c.chainId) ?? 0) >= EMPTY)
  const reads = live.map((c) => c.readAt)
  const known = reads.filter((r): r is string => r !== null).sort()
  const stale = reads.some((r) => r === null || now.getTime() - Date.parse(r) > VALUE_STALE_MS)
  if (stale && points.length) points[points.length - 1] = { ...points[points.length - 1]!, partial: true }
  return { view: { asOf: known[0] ?? null, points, chains: perChain.map((c) => c.chainId), netDeposited }, pending, flows, fresh: [...rowsOf.values()].some((r) => r.fresh), block: rowsOf.get(BASE)?.newestBlock || undefined }
}

/** `token`: what a deposit brought, when the record names it (account_flows records USDC only today). */
export type Flow = { kind: 'in' | 'out' | 'gap'; t_s: number; usd: number; chain_id: number; token?: { asset: string; amount: number } }

export async function flowsOf(db: Db, sleeves: { chain_id: number; account_key: string }[]): Promise<Flow[]> {
  const out: Flow[] = []
  for (const s of sleeves) {
    try {
      const rows = (await db.prepare('SELECT kind, t_s, usd, chain_id FROM account_flows WHERE chain_id = ? AND account_key = ? ORDER BY t_s').bind(s.chain_id, s.account_key).all<Flow>()).results
      out.push(...rows)
    } catch (e) {
      // Not migrated yet: the Total value chart must keep working; the baseline is simply unknown.
      if (!/no such table/i.test(e instanceof Error ? e.message : String(e))) throw e
    }
  }
  return out.sort((a, b) => a.t_s - b.t_s)
}

const DAY_S = 86_400
const signedOf = (f: Flow) => (f.kind === 'in' ? f.usd : f.kind === 'out' ? -f.usd : 0)

/**
 * Sets `deposited` on every point (cumulative in - out up to the end of its UTC day, signed: more out than in is a
 * negative baseline, the gains taken out). Returned as `partial`: the recorded flows alone may miss older money (one day
 * of first backfill, 200 rows), and a withdrawal recorded without the principal it returned would read as a gain. The
 * caller raises it to `complete` only on the operator's cover (otto/mamoru#438). `gap` rows are not read for that: the
 * cover's `open` is the operator's current word, and an old gap row could never be taken back.
 */
function applyFlows(points: ValuePoint[], flows: Flow[]): NetDeposited {
  const money = flows.filter((f) => f.kind === 'in' || f.kind === 'out')
  if (!money.length) return { usd: 0, status: 'none' }
  let net = 0
  let i = 0
  for (const p of points) {
    const endOfDay = Date.parse(`${p.day}T00:00:00.000Z`) / 1000 + DAY_S - 1
    while (i < money.length && money[i]!.t_s <= endOfDay) net += signedOf(money[i++]!)
    // Before the first recorded flow the baseline is unknown, not zero: a zero would chart the whole balance as gain.
    if (i > 0) p.deposited = usd(net)
  }
  for (; i < money.length; i++) net += signedOf(money[i]!)
  return { usd: usd(net), status: 'partial', since: new Date(money[0]!.t_s * 1000).toISOString().slice(0, 10) }
}
