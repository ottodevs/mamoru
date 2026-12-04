// otto/mamoru#380: what each pool or vault earned the owner, for the Working capital table's APR 30d and Earned columns.
// Realized income only (collected fees, vault share growth), net of Mamoru's 10 % fee for income from 5 Nov on (same
// rule and same seam as vs-idle.ts: `MAMORU_FEE_*`). Pure D1 reads.
// - Earned: lifetime, per pool (`pool:WETH/USDC/3000`) or vault (`vault:gtUSDCp`), every chain of the owner. A pool that
//   re-ranged keeps what its burned positions collected (collected fees are keyed by token id, read through the entry's pool).
// - APR 30d: that pool's income of the last 30 days over the capital that worked in it in that window times its time
//   (worked samples, in range only), annualised, the income being that of the same sampled intervals. Null (the app says
//   n/a) when nothing worked in the pool or any contributing sleeve was sampled under COVERAGE_MIN of the window.
import type { Db } from '../env.ts'
import { MAMORU_FEE_BPS, MAMORU_FEE_FROM } from './vs-idle.ts'
import { loadWorked } from './worked.ts'
import { COVERAGE_MIN, coverage, sampledIntervals, sampledShare, type Interval } from './sampled.ts'

const DAY_S = 86_400
const MONTH_S = 30 * DAY_S
const YEAR_S = 365 * DAY_S

export type PoolEarning = { pool: string; earnedUsd: number; aprPct: number | null }

/** One income row of a pool or vault: `t` unix s (an LP day's collects at that day's end), `usd` raw USDC, gross. */
export type EarningRow = { pool: string; t: number; usd: number; from?: number | null; vault: boolean; chain: number }
type Row = EarningRow

const net = (usd: number, t: number) => (t >= MAMORU_FEE_FROM ? usd * (1 - Number(MAMORU_FEE_BPS) / 10_000) : usd)
const VAULT_YIELD = /^vault:\d+:[^:]+:(.+):\d+$/
const VAULT_BACKFILL = /^vault-backfill:\d+:[^:]+:(.+)$/

/** otto/mamoru#476: also the account report's yield per position, so both say the same per pool. */
export async function rowsOf(db: Db, chainId: number, accountKey: string): Promise<Row[]> {
  // `chain` tags each row so the APR counts only the chains whose capital-time it divides by.
  const rows: Row[] = []
  const lp = (
    await db
      .prepare(
        `SELECT e.pool AS pool, c.day AS day, c.collected_usd AS usd FROM yield_ledger_position_collected c
         JOIN yield_ledger_position_entry e ON e.chain_id = c.chain_id AND e.token_id = c.token_id
         WHERE c.chain_id = ? AND c.account_key = ? AND c.collected_usd IS NOT NULL`,
      )
      .bind(chainId, accountKey)
      .all<{ pool: string; day: string; usd: number }>()
  ).results
  // A day's collects are credited at its end: the day is whole in the window or out of it.
  for (const r of lp) rows.push({ pool: r.pool, t: Date.parse(`${r.day}T00:00:00.000Z`) / 1000 + DAY_S - 1, usd: r.usd, vault: false, chain: chainId })
  const income = (
    await db
      .prepare("SELECT event_id, source, t_s, from_s, usd FROM yield_ledger_income WHERE chain_id = ? AND account_key = ? AND usd IS NOT NULL AND (source = 'vault-yield' OR event_id LIKE 'vault-backfill:%')")
      .bind(chainId, accountKey)
      .all<{ event_id: string; source: string; t_s: number; from_s: number | null; usd: number }>()
  ).results
  for (const r of income) {
    const m = VAULT_YIELD.exec(r.event_id) ?? VAULT_BACKFILL.exec(r.event_id)
    if (m) rows.push({ pool: m[1]!, t: r.t_s, usd: r.usd, from: r.from_s, vault: true, chain: chainId })
  }
  return rows
}

export async function loadPoolEarnings(db: Db, sleeves: { chain_id: number; account_key: string }[]): Promise<PoolEarning[]> {
  const rows: Row[] = []
  try {
    for (const s of sleeves) rows.push(...(await rowsOf(db, s.chain_id, s.account_key)))
  } catch (e) {
    if (/no such table/i.test(e instanceof Error ? e.message : String(e))) return []
    throw e
  }
  const base = sleeves.find((s) => s.chain_id === 8453) ?? sleeves[0]
  const worked = base ? await loadWorked(db, base.chain_id, base.account_key) : null
  // The capital-time below exists only where samples were taken: the window counts when every contributing sleeve
  // (Base plus the chains loadWorked says contributed) has most of it sampled (COVERAGE_MIN), and the income counted is
  // the income of those same sampled intervals (sampled.ts), never the whole 30 days over a partial capital-time.
  let window: { start: number; end: number } | null = null
  const intervals = new Map<number, Interval[]>()
  if (worked && base) {
    const end = Math.floor(Date.parse(worked.asOf) / 1000)
    const start = end - MONTH_S
    if (Number.isFinite(end)) {
      let enough = (worked.chains?.month ?? []).every((c) => sleeves.some((sl) => sl.chain_id === c)) // a contributing chain we cannot check is not enough
      for (const sl of sleeves) {
        if (sl.chain_id !== base.chain_id && !(worked.chains?.month ?? []).includes(sl.chain_id)) continue
        const iv = await sampledIntervals(db, sl.chain_id, sl.account_key, start, end)
        if (coverage(iv, start, end) < COVERAGE_MIN) enough = false
        intervals.set(sl.chain_id, iv)
      }
      if (enough) window = { start, end }
    }
  }
  const capital = new Map((worked?.month ?? []).map((p) => [p.pool, p.usdSeconds / 1e6]))
  // A pool that worked but collected nothing yet is 0 earned and 0 %, not unmeasured.
  const pools = [...new Set([...rows.map((r) => r.pool), ...(window ? [...capital].filter(([, c]) => c > 0).map(([p]) => p) : [])])].sort()
  if (!pools.length) return []
  return pools.map((pool) => {
    const mine = rows.filter((r) => r.pool === pool)
    const earned = mine.reduce((n, r) => n + net(r.usd / 1e6, r.t), 0)
    let aprPct: number | null = null
    const cap = capital.get(pool) ?? 0
    if (window && cap > 0) {
      let inWindow = 0
      for (const r of mine) {
        const iv = intervals.get(r.chain)
        if (!iv) continue // a chain whose samples are not in the capital-time
        const share = sampledShare(iv, { kind: r.vault ? 'span' : 'day', t: r.t, from: r.from }, window.start, window.end)
        inWindow += net(r.usd / 1e6, r.t) * share
      }
      aprPct = Math.round((inWindow / cap) * YEAR_S * 1000) / 10
    }
    return { pool, earnedUsd: Math.round(earned * 100) / 100, aprPct }
  })
}
