// Yield ledger writer (otto/mamoru#129), built on the snapshot loop (#136). The operator has no D1 binding
// (specs/003-snapshot-loop/spec.md), so this Worker pulls GET /snapshot through the same signed path /metrics
// uses and upserts account_snapshot_latest, account_daily (#136) and the position-level yield tables (#129).
// Behind the `yield_ledger` ops flag (D1, set from /ops; apps/mamoru-app/src/worker.ts `scheduled`, off by default).
import { metricsSignature } from '@mamoru/operator-auth'
import type { Db, DbStatement, DbValue } from './env.ts'
import { writeIncome, type AccountVaultWire, type IncomeEventWire } from './income-ledger.ts'
import { writeSavings } from './savings-ledger.ts'
import { HOLD_SAMPLE, type AccountSavings } from '@mamoru/domain'
import { flowStatements, writeFlows, type FlowWire } from './flows-ledger.ts'
import { writePrincipal, type AccountPrincipalWire } from './principal-ledger.ts'
import { coverStatement, writeCover, type FlowCoverWire } from './flow-cover.ts'

export type OperatorFetch = (input: string, init: RequestInit) => Promise<Response>

export type PoolWire = { sqrtPriceX96: string; tick: number; feeGrowthGlobal0X128: string; feeGrowthGlobal1X128: string }
export type PositionWire = {
  tokenId: string
  pool: string
  token0: string
  token1: string
  liquidity: string
  tickLower: number
  tickUpper: number
  inRange: boolean
  amount0: string
  amount1: string
  accrued0: string
  accrued1: string
  owed0: string
  owed1: string
  collectable0: string
  collectable1: string
  valueUsdc: string
  /** Spec 013 A1-D2: the two legs of `valueUsdc` at the same price. Absent from an older operator. */
  value0Usdc?: string
  value1Usdc?: string
  feesUsdc: string
  owedUsdc: string
  /**
   * otto/mamoru#129: present only when the operator's snapshot loop is running with the yield wrapper
   * (yield-entries.ts, gated by the `yield_ledger` ops flag), and only on a tick where the position's pool was
   * priceable. `entryAmount0/1/Block/Day` are the exact baseline
   * `holdValueUsdc` was computed from: all four travel together with it, and a writer must store these, not a
   * position's current amount0/amount1, into yield_ledger_position_entry (code-review finding, PR #43).
   */
  holdValueUsdc?: string
  entryAmount0?: string
  entryAmount1?: string
  entryBlock?: number
  entryDay?: string
}
export type SafeWire = {
  accountKey: string
  safe: string
  active: boolean
  armed: boolean
  deployed: boolean
  eth: string
  tokens: Record<string, string>
  positions: PositionWire[]
  idleUsdc: string
  lpUsdc: string
  feesUsdc: string
  owedUsdc: string
  totalUsdc: string
  /** otto/mamoru#210: shares in the registry's USDC vaults, each valued at its share price. Absent: none held. */
  vaults?: { name: string; shares: string; valueUsdc: string }[]
  vaultUsdc?: string
  /** Spec 013 A1-D2: `idleUsdc` per token at the read's prices. Absent from an operator older than the field. */
  tokensUsdc?: Record<string, string>
  /** otto/mamoru#618: the token of `tokensUsdc` the account holds on purpose (`70 / 30`). Absent: none, or an older operator. */
  held?: string
  /** otto/mamoru#413: the account's savings layer (operator savings books). Absent: no books, or an older operator. */
  savings?: AccountSavings
}
/** One UTC day's full totals, not a delta: writing them again is a no-op. `collectedUsdc` is absent while a fee of that day is unpriced. */
export type DayReceiptWire = {
  day: string
  gasWei: string
  /** otto/mamoru#380: the day's gas in raw USDC; absent while an op of the day is not priced yet. */
  gasUsdc?: string
  /** otto/mamoru#441: the day's realized swap slippage in raw USDC, signed; absent: no swap with the figure (0). */
  slippageUsdc?: string
  collectedUsdc?: string
  positions: { tokenId: string; collected0: string; collected1: string; collectedUsdc?: string }[]
}
export type SnapshotWire = {
  chainId: number
  block: string
  readAt: string
  pools: Record<string, PoolWire>
  safes: SafeWire[]
  calls: number
  lastError: string | null
  /**
   * otto/mamoru#129: gas and collected fees of every stored account's engine ops per UTC day (operator
   * yield-receipts.ts), the last few days only, including accounts the snapshot did not read (stopped). Absent from
   * an operator older than this field.
   */
  receipts?: { safe: string; days: DayReceiptWire[]; events?: IncomeEventWire[]; vault?: AccountVaultWire; flows?: FlowWire[]; cover?: FlowCoverWire; /** otto/mamoru#519 */ principal?: AccountPrincipalWire }[]
  /** Spec 013 plan §3.5: CCTP transfers between an account's Safes (Base operator only). Absent: journals not read. */
  bridges?: BridgeWire[]
}

/** Spec 013 B8: one CCTP transfer from the operator's journals. */
export type BridgeWire = {
  id: string
  direction: 'out' | 'home'
  accountKey: string
  safe: string
  amountUsdc: string
  state: 'sending' | 'requested' | 'burned' | 'minted'
  burnBlock?: string
  burnAt?: string
  mintedBlock?: string
  mintedAt?: string
}

export const SNAPSHOT_TIMEOUT_MS = 30_000

/**
 * Pulls the operator's latest snapshot, signed like GET /metrics (one HMAC, no account context: this reads
 * every account at once, nothing an owner session scopes). Null, never a thrown error, when the operator has
 * the loop off (404), has not read one yet (503), or is unreachable: the caller's cron tries again next time.
 */
export async function fetchSnapshot(operatorUrl: string, operatorSecret: string, fetcher: OperatorFetch): Promise<SnapshotWire | null> {
  const path = '/snapshot'
  const minute = Math.floor(Date.now() / 60_000)
  const sig = await metricsSignature(operatorSecret, 'GET', path, minute)
  try {
    const res = await fetcher(operatorUrl.replace(/\/+$/, '') + path, {
      method: 'GET',
      headers: { 'x-mamoru-sig': sig, accept: 'application/json' },
      signal: AbortSignal.timeout(SNAPSHOT_TIMEOUT_MS),
    })
    if (res.status !== 200) return null
    return (await res.json()) as SnapshotWire
  } catch (e) {
    console.error('yield-ledger: snapshot unreachable', e instanceof Error ? e.message : String(e))
    return null
  }
}

export const dayOf = (iso: string): string => iso.slice(0, 10)
/**
 * otto/mamoru#589: a day's account_daily rows are written only until this long after the day closed (UTC midnight).
 * Stats publishes a closed day drawn with a carried account once this has passed; a row that arrived later would change
 * a published figure by one account's value, so it is refused.
 */
export const DAILY_SETTLE_MS = 60 * 60 * 1000
/** Whether `day`'s account_daily rows may still be written at `now`. */
export const dailyOpen = (day: string, now: Date): boolean => now.getTime() - (Date.parse(`${day}T00:00:00.000Z`) + 86_400_000) < DAILY_SETTLE_MS
/**
 * dailyOpen inside SQL, with the clock read when the statement runs (integer ms, whole seconds): true while the bound
 * day close (ms) is less than DAILY_SETTLE_MS before now. The same boundary as dailyOpen: refused at now - close >= it.
 */
export const DAILY_OPEN_SQL = `? + ${DAILY_SETTLE_MS} > CAST(strftime('%s', 'now') AS INTEGER) * 1000`

/** The account_key of (chainId, address) from this Worker's own accounts table, or null if none owns it. */
type LedgerEnv = 'prod' | 'beta' | 'test' | 'unknown'
type ResolvedAccount = { accountKey: string; env: LedgerEnv }

/**
 * The account behind a Safe and the environment its ledger rows carry (otto/mamoru#130's accounts.env and
 * is_test): a test account is 'test' whatever host created it, so /ops keeps it out of prod numbers. Before
 * migration 0007 (no env/is_test columns) every row stays 'unknown', as before.
 */
export async function resolveAccount(db: Db, chainId: number, address: string): Promise<ResolvedAccount | null> {
  try {
    const row = await db.prepare('SELECT account_key, env, is_test FROM accounts WHERE chain_id = ? AND LOWER(address) = LOWER(?)').bind(chainId, address.toLowerCase()).first<{ account_key: string; env: string | null; is_test: number | null }>()
    if (!row) return null
    const env: LedgerEnv = row.is_test === 1 ? 'test' : row.env === 'prod' || row.env === 'beta' ? row.env : 'unknown'
    return { accountKey: row.account_key, env }
  } catch (e) {
    if (!/no such column|has no column named/i.test(e instanceof Error ? e.message : String(e))) throw e
    const row = await db.prepare('SELECT account_key FROM accounts WHERE chain_id = ? AND LOWER(address) = LOWER(?)').bind(chainId, address.toLowerCase()).first<{ account_key: string }>()
    return row ? { accountKey: row.account_key, env: 'unknown' } : null
  }
}

/**
 * otto/mamoru#619: a stopped account whose Safe is empty (under a cent, no positions, no vault). The operator reads it
 * so its latest row says 0 and not the money that left; it has no history to go on, so no other table gets a row of it.
 */
export const EMPTY_USDC = 10_000
export const leftEmpty = (s: SafeWire): boolean => !s.active && !s.armed && Number(s.totalUsdc) < EMPTY_USDC && !s.positions?.length && !s.vaults?.length
const withoutLeft = (snapshot: SnapshotWire): SnapshotWire => ({ ...snapshot, safes: snapshot.safes.filter((s) => !leftEmpty(s)) })

/** Cumulative totals for the whole UTC day this call's snapshot falls on, not one tx's delta: COALESCE on a later call with none keeps the running total, so a caller that passed only one harvest's amount would silently drop every earlier one on the same day once a call without a receipt follows it. */
export type AccountReceipt = { collectedUsd?: number; gasWei?: string }

/**
 * Upserts account_snapshot_latest (always current) and account_daily (open = first call of the UTC day, close =
 * every call) for every safe the snapshot carries, resolving each one's account_key from this Worker's own
 * `accounts` table by address (the operator truncates accountKey to 8 characters on the wire; address is not
 * truncated and is the join key `accounts` already has, migrations/0001_sprint.sql's accounts_chain_address).
 * `env` comes from the account (resolveAccount); an upsert also refreshes it, so a row written before an account
 * got its environment is corrected on the next pull.
 * `receipts`, keyed by account_key, carries collected_usdc/gas_paid_wei when a caller already knows them. The cron
 * fills those columns with writeReceipts instead, from the operator's per-day totals on the snapshot.
 * Returns how many safes were written and how many had no matching account (not written, not an error).
 */
export async function writeAccountSnapshot(db: Db, snapshot: SnapshotWire, now: Date, receipts: Map<string, AccountReceipt> = new Map(), together = false, budget: { left: number } = { left: NEW_MOVEMENTS_PER_PULL }): Promise<{ written: number; unmatched: number; failed: number; committed?: Set<string>; held?: Set<string> }> {
  const day = dayOf(snapshot.readAt)
  let written = 0
  let unmatched = 0
  let failed = 0
  let lastError: unknown
  // The Safes whose flows and cover were committed with their snapshot (only with `together`): the separate flows writer leaves them out.
  const committed = new Set<string>()
  // The Safes whose value and day row could not be written at all: the separate writer must not write their cover (a cover ahead of its value).
  const held = new Set<string>()
  for (const safe of snapshot.safes) {
    // otto/mamoru#589: one account whose write fails is logged and skipped; it never stops the others' rows for the day.
    try {
      if (await writeSafeSnapshot(safe)) written++
      else unmatched++
    } catch (e) {
      failed++
      lastError = e
      // With `together`, a Safe whose write failed anywhere (its account lookup too) is left alone by the separate writer: no cover ahead of its value.
      if (together && typeof safe.safe === 'string') held.add(safe.safe.toLowerCase())
      console.error('yield-ledger: account snapshot not written', JSON.stringify({ chainId: snapshot.chainId, error: e instanceof Error ? e.message : String(e) }))
    }
  }
  // Every account failed (D1 down, a schema change): the pull fails as before, so the cron reports it.
  if (failed > 0 && written === 0) throw lastError
  return { written, unmatched, failed, ...(together ? { committed, held } : {}) }

  async function writeSafeSnapshot(safe: SnapshotWire['safes'][number]): Promise<boolean> {
    const account = await resolveAccount(db, snapshot.chainId, safe.safe)
    if (!account) return false
    const { accountKey, env } = account
    const address = safe.safe.toLowerCase()
    // Spec 013 A1-D2: each position's tokens, amounts and legs in USD too, so Stats splits value by token exactly.
    const positionsJson = JSON.stringify(safe.positions.map((p) => ({
      tokenId: p.tokenId, pool: p.pool, inRange: p.inRange, valueUsdc: p.valueUsdc, accrued0: p.accrued0, accrued1: p.accrued1, owed0: p.owed0, owed1: p.owed1, feesUsdc: p.feesUsdc, owedUsdc: p.owedUsdc,
      token0: p.token0, token1: p.token1, amount0: p.amount0, amount1: p.amount1,
      ...(p.value0Usdc !== undefined && p.value1Usdc !== undefined ? { value0Usdc: p.value0Usdc, value1Usdc: p.value1Usdc } : {}),
    })))
    const tokensJson = safe.tokensUsdc ? JSON.stringify(safe.tokensUsdc) : null
    // With `together` a read of an older block never takes the place of a newer one (two Workers on one D1, a pull that ends late).
    const latestSql = (tokens: boolean) => `INSERT INTO account_snapshot_latest (chain_id, address, account_key, env, block, read_at, deployed, idle_usdc, lp_usdc, fees_usdc, owed_usdc, total_usdc, positions_json, updated_at${tokens ? ', tokens_json' : ''})
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${tokens ? ', ?' : ''})
         ON CONFLICT(chain_id, address) DO UPDATE SET
           account_key = excluded.account_key, env = excluded.env, block = excluded.block, read_at = excluded.read_at, deployed = excluded.deployed,
           idle_usdc = excluded.idle_usdc, lp_usdc = excluded.lp_usdc, fees_usdc = excluded.fees_usdc, owed_usdc = excluded.owed_usdc,
           total_usdc = excluded.total_usdc, positions_json = excluded.positions_json, updated_at = excluded.updated_at${tokens ? ', tokens_json = excluded.tokens_json' : ''}${together ? ' WHERE excluded.block >= account_snapshot_latest.block' : ''}`
    const latestValues = [snapshot.chainId, address, accountKey, env, Number(snapshot.block), snapshot.readAt, safe.deployed ? 1 : 0, Number(safe.idleUsdc), Number(safe.lpUsdc), Number(safe.feesUsdc), Number(safe.owedUsdc), Number(safe.totalUsdc), positionsJson, now.toISOString()]
    // A Worker running before the A1-D2 migration writes the row without tokens_json instead of failing the pull.
    const latestRun = async () => {
      try {
        await db.prepare(latestSql(true)).bind(...latestValues, tokensJson).run()
      } catch (e) {
        if (!/no such column|has no column/i.test(e instanceof Error ? e.message : String(e))) throw e
        await db.prepare(latestSql(false)).bind(...latestValues).run()
      }
    }
    const receipt = receipts.get(accountKey)
    // collected/gas fall back to yield_ledger_account_receipts: a row created after that day's receipt was delivered
    // (an account stopped, then restarted the same day) still carries it; writeReceipts skips an unchanged day.
    const dailySql = `INSERT INTO account_daily (day, chain_id, address, account_key, env, block_open, block_close, total_open_usdc, total_close_usdc, idle_close_usdc, lp_close_usdc, fees_open_usdc, fees_close_usdc, collected_usdc, gas_paid_wei)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
           COALESCE(?, (SELECT r.collected_usdc FROM yield_ledger_account_receipts r WHERE r.day = ? AND r.chain_id = ? AND r.address = ?)),
           COALESCE(?, (SELECT r.gas_paid_wei FROM yield_ledger_account_receipts r WHERE r.day = ? AND r.chain_id = ? AND r.address = ?))
         -- otto/mamoru#589: a settled day (closed DAILY_SETTLE_MS ago, by the clock when the statement runs) gets no row.
         WHERE ${DAILY_OPEN_SQL}
         ON CONFLICT(day, chain_id, address) DO UPDATE SET
           env = excluded.env, block_close = excluded.block_close, total_close_usdc = excluded.total_close_usdc, idle_close_usdc = excluded.idle_close_usdc,
           lp_close_usdc = excluded.lp_close_usdc, fees_close_usdc = excluded.fees_close_usdc,
           collected_usdc = COALESCE(excluded.collected_usdc, account_daily.collected_usdc),
           gas_paid_wei = COALESCE(excluded.gas_paid_wei, account_daily.gas_paid_wei)${together ? ' WHERE excluded.block_close >= account_daily.block_close' : ''}`
    const dailyValues = [day, snapshot.chainId, address, accountKey, env, Number(snapshot.block), Number(snapshot.block), Number(safe.totalUsdc), Number(safe.totalUsdc), Number(safe.idleUsdc), Number(safe.lpUsdc), Number(safe.feesUsdc), Number(safe.feesUsdc), receipt?.collectedUsd ?? null, day, snapshot.chainId, address, receipt?.gasWei ?? null, day, snapshot.chainId, address, Date.parse(`${day}T00:00:00.000Z`) + 86_400_000]

    if (together) return await writeTogether()

    await latestRun()
    if (leftEmpty(safe)) return true
    await db.prepare(dailySql).bind(...dailyValues).run()
    return true

    /**
     * otto/mamoru#633, flag `ledger_together`: this account's snapshot (latest block), its day row, the movements D1 does not hold yet and
     * the operator's cover are one D1 batch (a transaction): a reader sees all of one read or none, and a cover is never seen before the
     * value it is held to, nor movements before the value that holds them (a deposit the value lacks would read as a loss). Each upsert
     * takes only a block that is not older than the row's (the cover by the rule in flow-cover.ts).
     * One budget of new movements for the whole cron tick (NEW_MOVEMENTS_PER_PULL): an account whose movements do not fit writes value and day
     * only, and its movements and cover go through the separate writer after every account, as before; so no long history rides in the same
     * transaction as an account's value. A failure of the movements or the cover leaves value and day written, says so, and leaves the Safe to the separate
     * writer. Two receipts entries for one Safe also leave it to the separate writer (it writes both).
     */
    async function writeTogether(): Promise<boolean> {
      const mine = (snapshot.receipts ?? []).filter((r) => typeof r?.safe === 'string' && r.safe.toLowerCase() === address)
      const rec = mine[0]
      let moves: DbStatement[] = []
      let cover: DbStatement | null = null
      let planned = mine.length <= 1
      try {
        if (planned && rec) {
          if (rec.flows?.length) {
            // Oldest first; and no SELECT of the known ones when there are no movements to ask about.
            const all = await flowStatements(db, snapshot.chainId, accountKey, [...rec.flows].sort((a, b) => a.t - b.t), now)
            if (all.length > budget.left) planned = false
            else moves = all
          }
          if (planned) cover = coverStatement(db, snapshot.chainId, accountKey, rec, now, true)
        }
      } catch (e) {
        planned = false
        console.error('yield-ledger: movements and cover not written with the snapshot', e instanceof Error ? e.message : String(e))
      }
      const valueAndDay = (tokens: boolean): DbStatement[] => [
        tokens ? db.prepare(latestSql(true)).bind(...latestValues, tokensJson) : db.prepare(latestSql(false)).bind(...latestValues),
        ...(leftEmpty(safe) ? [] : [db.prepare(dailySql).bind(...dailyValues)]),
      ]
      // The A1-D2 fallback as before: without tokens_json when the column is not there.
      const run = async (rest: DbStatement[]): Promise<void> => {
        try {
          await db.batch([...valueAndDay(true), ...rest])
        } catch (e) {
          if (!/no such column|has no column/i.test(e instanceof Error ? e.message : String(e))) throw e
          await db.batch([...valueAndDay(false), ...rest])
        }
      }
      if (planned) {
        // Spent before the batch is tried: one that fails has used it (it was sent).
        budget.left -= moves.length
        try {
          await run([...moves, ...(cover ? [cover] : [])])
          committed.add(address)
          return true
        } catch (e) {
          console.error('yield-ledger: movements and cover not written with the snapshot', e instanceof Error ? e.message : String(e))
          // Nothing but value and day in it: the same batch again would fail the same way.
          if (moves.length === 0 && !cover) throw e
        }
      }
      // The movements or the cover could not go in with it: value and day alone, as the writer that was (a failure here is the pull's, as before).
      try {
        await run([])
      } catch (e) {
        held.add(address)
        throw e
      }
      return true
    }
  }
}

/**
 * Most new movements that the writer behind `ledger_together` puts in batches in one cron tick, over all accounts and both chains together. One batch is one
 * transaction: it holds the database while it runs and has a time limit, and an account's value and day row must not depend on a long history going in with
 * them. An account whose movements do not fit what is left has its value and day written alone, and its movements and cover go through the separate writer
 * after every account, as before. (This is not a count of D1 queries: a `db.batch()` is one query against the invocation's 1,000, however many statements it holds.)
 */
export const NEW_MOVEMENTS_PER_PULL = 100

/** 10% of collected_usd, readiness for otto/mamoru#108: stored so it can decide with real numbers, never charged by this writer or anything that reads it. */
export const FEE_ON_YIELD_BPS = 1_000
export function feeReadinessUsd(collectedUsd: number | null | undefined): number | null {
  return collectedUsd == null ? null : Math.round((collectedUsd * FEE_ON_YIELD_BPS) / 10_000)
}

/** Same cumulative-day-total contract as AccountReceipt, per position. */
export type PositionReceipt = { collectedUsd?: number; collected0?: string; collected1?: string }

/**
 * Upserts yield_ledger_position_entry (once per token id) and yield_ledger_position_daily (open on the day's
 * first call, close on every call) for every position whose `holdValueUsdc` the operator computed (the same
 * `yield_ledger` flag turns that on there too; a position without it is skipped, counted, never written with a
 * guessed baseline). `receipts`, keyed by token id, carries collected amounts the same way writeAccountSnapshot's do;
 * the cron fills them with writeReceipts.
 */
export async function writeYieldLedger(db: Db, snapshot: SnapshotWire, now: Date, receipts: Map<string, PositionReceipt> = new Map()): Promise<{ written: number; skipped: number }> {
  const day = dayOf(snapshot.readAt)
  let written = 0
  let skipped = 0
  for (const safe of snapshot.safes) {
    const account = await resolveAccount(db, snapshot.chainId, safe.safe)
    if (!account) {
      skipped += safe.positions.length
      continue
    }
    const { accountKey, env } = account
    const address = safe.safe.toLowerCase()
    for (const p of safe.positions) {
      // holdValueUsdc and the four entry* fields travel together (yield-entries.ts's withHoldValue); any one
      // missing means the operator could not price this position's baseline on this tick, so none of it is
      // trustworthy. Never fall back to the position's current amount0/amount1 here: that is not the baseline.
      if (p.holdValueUsdc === undefined || p.entryAmount0 === undefined || p.entryAmount1 === undefined || p.entryBlock === undefined || p.entryDay === undefined) {
        skipped++
        continue
      }
      await db
        .prepare(
          `INSERT INTO yield_ledger_position_entry (chain_id, token_id, account_key, address, env, pool, entry_day, entry_block, entry_amount0, entry_amount1, captured_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(chain_id, token_id) DO UPDATE SET env = excluded.env`,
        )
        .bind(snapshot.chainId, Number(p.tokenId), accountKey, address, env, p.pool, p.entryDay, p.entryBlock, p.entryAmount0, p.entryAmount1, now.toISOString())
        .run()

      const receipt = receipts.get(p.tokenId)
      const feeAccruedUsd = feeReadinessUsd(receipt?.collectedUsd)
      await db
        // The collected columns fall back to yield_ledger_position_collected (writeReceipts), so a row this day's
        // first snapshot creates after the receipt was delivered still carries it (writeReceipts skips an
        // unchanged day by digest and would not write it again).
        .prepare(
          `INSERT INTO yield_ledger_position_daily (day, chain_id, token_id, account_key, address, env, pool, block_open, block_close, accrued0_open, accrued1_open, accrued_usd_open, accrued0_close, accrued1_close, accrued_usd_close, value_usd, hold_value_usd, collected0, collected1, collected_usd, fee_accrued_usd, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
             COALESCE(?, (SELECT c.collected0 FROM yield_ledger_position_collected c WHERE c.day = ? AND c.chain_id = ? AND c.token_id = ?)),
             COALESCE(?, (SELECT c.collected1 FROM yield_ledger_position_collected c WHERE c.day = ? AND c.chain_id = ? AND c.token_id = ?)),
             COALESCE(?, (SELECT c.collected_usd FROM yield_ledger_position_collected c WHERE c.day = ? AND c.chain_id = ? AND c.token_id = ?)),
             COALESCE(?, (SELECT CAST(ROUND(c.collected_usd * ${FEE_ON_YIELD_BPS} / 10000.0) AS INTEGER) FROM yield_ledger_position_collected c WHERE c.day = ? AND c.chain_id = ? AND c.token_id = ?)),
             ?)
           ON CONFLICT(day, chain_id, token_id) DO UPDATE SET
             env = excluded.env, block_close = excluded.block_close, accrued0_close = excluded.accrued0_close, accrued1_close = excluded.accrued1_close,
             accrued_usd_close = excluded.accrued_usd_close, value_usd = excluded.value_usd, hold_value_usd = excluded.hold_value_usd,
             collected0 = COALESCE(excluded.collected0, yield_ledger_position_daily.collected0),
             collected1 = COALESCE(excluded.collected1, yield_ledger_position_daily.collected1),
             collected_usd = COALESCE(excluded.collected_usd, yield_ledger_position_daily.collected_usd),
             fee_accrued_usd = COALESCE(excluded.fee_accrued_usd, yield_ledger_position_daily.fee_accrued_usd),
             updated_at = excluded.updated_at`,
        )
        .bind(
          day, snapshot.chainId, Number(p.tokenId), accountKey, address, env, p.pool,
          Number(snapshot.block), Number(snapshot.block),
          p.accrued0, p.accrued1, Number(p.feesUsdc),
          p.accrued0, p.accrued1, Number(p.feesUsdc),
          Number(p.valueUsdc), Number(p.holdValueUsdc),
          ...[receipt?.collected0 ?? null, receipt?.collected1 ?? null, receipt?.collectedUsd ?? null, feeAccruedUsd].flatMap((v) => [v, day, snapshot.chainId, Number(p.tokenId)]),
          now.toISOString(),
        )
        .run()
      written++
    }
  }
  return { written, skipped }
}

const WORKED_KEEP_MS = 31 * 86_400_000

/**
 * otto/mamoru#343: what capital worked, sampled at each snapshot. For every account of the snapshot, one row per LP
 * pool and per vault holding value now (a pool's row sums its in-range positions; a pool with only out-of-range
 * ones gets in_range 0) and for a token held on purpose (`hold:<token>`), or one 'idle' row when nothing works, so every snapshot seen leaves its time. All rows of
 * one account's snapshot go in one batch (atomic), ON CONFLICT DO NOTHING: the same snapshot pulled twice, by the
 * beta and the prod Worker alike, is written once, and a failed batch leaves nothing for the retry to trip on. No
 * interval is computed here: the reader derives it from the stored times (accounts/worked.ts). Rows older than
 * 31 days are deleted.
 */
export async function writeWorkedSamples(db: Db, snapshot: SnapshotWire, now: Date): Promise<{ accounts: number; rows: number; failed: number }> {
  let accounts = 0
  let rows = 0
  let failed = 0
  let lastError: unknown
  const at = Date.parse(snapshot.readAt)
  if (!Number.isFinite(at)) return { accounts, rows, failed }
  // Spec 013 B5: with the accrued fees of each pool row. A Worker deployed before its migration writes without them.
  let withFees = true
  const insert = (fees: boolean) => fees
    ? 'INSERT INTO account_worked_samples (chain_id, account_key, read_at, t_s, pool, value_usd, in_range, fees_usd) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING'
    : 'INSERT INTO account_worked_samples (chain_id, account_key, read_at, t_s, pool, value_usd, in_range) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING'
  for (const safe of snapshot.safes) {
    // otto/mamoru#589: one account whose samples fail is logged and skipped; the others' samples are still written.
    try {
      const account = await resolveAccount(db, snapshot.chainId, safe.safe)
      if (!account) continue
      const by = new Map<string, { inV: number; outV: number; fees: number | null }>()
      const add = (pool: string, value: bigint, inRange: boolean, fees: number | null) => {
        if (value <= 0n) return
        const cur = by.get(pool) ?? { inV: 0, outV: 0, fees: null }
        if (inRange) cur.inV += Number(value)
        else cur.outV += Number(value)
        if (fees !== null) cur.fees = (cur.fees ?? 0) + fees
        by.set(pool, cur)
      }
      // A missing or malformed feesUsdc (an older operator) is stored as NULL, never NaN (D1 refuses NaN).
      const feesOf = (v: string | undefined) => (v !== undefined && Number.isFinite(Number(v)) ? Number(v) : null)
      for (const p of safe.positions) if (BigInt(p.liquidity) > 0n) add(p.pool, BigInt(p.valueUsdc), p.inRange, feesOf(p.feesUsdc))
      for (const v of safe.vaults ?? []) add(v.name, BigInt(v.valueUsdc), true, null)
      // otto/mamoru#618 (HB-20): bitcoin the account holds on purpose is capital in place that earns nothing: every rate counts it at 0 %.
      if (safe.held) add(`${HOLD_SAMPLE}${safe.held}`, BigInt(safe.tokensUsdc?.[safe.held] ?? 0), true, null)
      const idle = Number(safe.idleUsdc)
      if (!by.size) by.set('idle', { inV: 0, outV: Number.isFinite(idle) ? idle : 0, fees: null })
      const statements = (fees: boolean) => [...by].map(([pool, { inV, outV, fees: f }]) => {
        const values = [snapshot.chainId, account.accountKey, snapshot.readAt, Math.floor(at / 1000), pool, inV > 0 ? inV : outV, inV > 0 ? 1 : 0]
        return db.prepare(insert(fees)).bind(...(fees ? [...values, f] : values))
      })
      try {
        await db.batch(statements(withFees))
      } catch (e) {
        if (!withFees || !/no such column|has no column/i.test(e instanceof Error ? e.message : String(e))) throw e
        withFees = false
        await db.batch(statements(false))
      }
      rows += by.size
      accounts++
    } catch (e) {
      failed++
      lastError = e
      console.error('yield-ledger: worked samples not written', JSON.stringify({ chainId: snapshot.chainId, error: e instanceof Error ? e.message : String(e) }))
    }
  }
  // Every account failed: the pull fails as before, so the cron reports it.
  if (failed > 0 && accounts === 0) throw lastError
  await db.prepare('DELETE FROM account_worked_samples WHERE read_at < ?').bind(new Date(now.getTime() - WORKED_KEEP_MS).toISOString()).run()
  return { accounts, rows, failed }
}

async function digestOf(day: DayReceiptWire): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(day)))
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * Writes the operator's per-day receipts (gas paid, fees collected). The operator serves every day it has, every
 * pull; a day is written only when its digest differs from the stored one (migration 0015), so the D1 work per pull
 * is the days that changed, and a day recovered late is still delivered. The totals are absolute, so a rewrite is a
 * no-op; a collected USD figure the operator could not price yet leaves the stored one as it was.
 * - yield_ledger_account_receipts and yield_ledger_position_collected: always written, with or without a snapshot
 *   row for that day (an account stopped right after an op, a position a rerange burned). loadYieldLedger reads these.
 * - account_daily and yield_ledger_position_daily: their collected/gas columns follow when that day's row exists.
 */
export async function writeReceipts(db: Db, snapshot: SnapshotWire, now: Date): Promise<void> {
  if (!snapshot.receipts?.length) return
  const stored = await db.prepare('SELECT address, day, digest FROM yield_ledger_account_receipts WHERE chain_id = ?').bind(snapshot.chainId).all<{ address: string; day: string; digest: string }>()
  const seen = new Map(stored.results.map((r) => [`${r.address}|${r.day}`, r.digest]))
  for (const r of snapshot.receipts) {
    const address = r.safe.toLowerCase()
    const pending: { d: DayReceiptWire; digest: string }[] = []
    for (const d of r.days) {
      const digest = await digestOf(d)
      if (seen.get(`${address}|${d.day}`) !== digest) pending.push({ d, digest })
    }
    if (!pending.length) continue
    const account = await resolveAccount(db, snapshot.chainId, r.safe)
    if (!account) continue
    for (const { d, digest } of pending) {
      const collected = d.collectedUsdc === undefined ? null : Number(d.collectedUsdc)
      await db
        .prepare('UPDATE account_daily SET gas_paid_wei = ?, collected_usdc = COALESCE(?, collected_usdc) WHERE day = ? AND chain_id = ? AND address = ?')
        .bind(d.gasWei, collected, d.day, snapshot.chainId, address)
        .run()
      for (const p of d.positions) {
        const usd = p.collectedUsdc === undefined ? null : Number(p.collectedUsdc)
        await db
          .prepare(
            `INSERT INTO yield_ledger_position_collected (day, chain_id, token_id, account_key, address, env, collected0, collected1, collected_usd, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(day, chain_id, token_id) DO UPDATE SET
               env = excluded.env, collected0 = excluded.collected0, collected1 = excluded.collected1,
               collected_usd = COALESCE(excluded.collected_usd, yield_ledger_position_collected.collected_usd), updated_at = excluded.updated_at`,
          )
          .bind(d.day, snapshot.chainId, Number(p.tokenId), account.accountKey, address, account.env, p.collected0, p.collected1, usd, now.toISOString())
          .run()
        await db
          .prepare(
            `UPDATE yield_ledger_position_daily SET collected0 = ?, collected1 = ?, collected_usd = COALESCE(?, collected_usd), fee_accrued_usd = COALESCE(?, fee_accrued_usd)
             WHERE day = ? AND chain_id = ? AND token_id = ? AND address = ?`,
          )
          .bind(p.collected0, p.collected1, usd, feeReadinessUsd(usd), d.day, snapshot.chainId, Number(p.tokenId), address)
          .run()
      }
      // Last: if a write above failed, the digest is not stored and the day is written again next pull.
      // gas_paid_usdc (otto/mamoru#380) and slippage_usdc (otto/mamoru#441) are written when their migrations are applied;
      // before them the row is written without them, so the receipts and the collected figures keep syncing if the
      // Worker ships first. A day written short gets a digest no wire day has, so it is written again once they exist.
      const base = [d.day, snapshot.chainId, address, account.accountKey, account.env, d.gasWei] as const
      const gasUsdc = d.gasUsdc === undefined ? null : Number(d.gasUsdc)
      const slippage = d.slippageUsdc === undefined ? null : Number(d.slippageUsdc)
      const upsert = (cols: string[], sets: string[], values: DbValue[]) =>
        db
          .prepare(
            `INSERT INTO yield_ledger_account_receipts (day, chain_id, address, account_key, env, gas_paid_wei, ${cols.map((c) => `${c}, `).join('')}collected_usdc, digest, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ${cols.map(() => '?, ').join('')}?, ?, ?)
             ON CONFLICT(day, chain_id, address) DO UPDATE SET
               account_key = excluded.account_key, env = excluded.env, gas_paid_wei = excluded.gas_paid_wei,
               ${sets.map((x) => `${x}, `).join('')}collected_usdc = COALESCE(excluded.collected_usdc, yield_ledger_account_receipts.collected_usdc),
               digest = excluded.digest, updated_at = excluded.updated_at`,
          )
          .bind(...base, ...values)
          .run()
      const missingColumn = (e: unknown) => /no such column|has no column named/i.test(e instanceof Error ? e.message : String(e))
      // The day's gas and slippage are whole or as served: a later unpriced op makes the gas unknown again (NULL), never the stale sum.
      const attempts: [string[], string[], DbValue[], string][] = [
        [['gas_paid_usdc', 'slippage_usdc'], ['gas_paid_usdc = excluded.gas_paid_usdc', 'slippage_usdc = excluded.slippage_usdc'], [gasUsdc, slippage], digest],
        [['gas_paid_usdc'], ['gas_paid_usdc = excluded.gas_paid_usdc'], [gasUsdc], slippage === null ? digest : `noslip:${digest}`],
        [[], [], [], `nogas:${digest}`],
      ]
      for (let i = 0; ; i++) {
        const [cols, sets, values, stored] = attempts[i]!
        try {
          await upsert(cols, sets, [...values, collected, stored, now.toISOString()])
          break
        } catch (e) {
          if (!missingColumn(e) || i === attempts.length - 1) throw e
        }
      }
    }
  }
}

/** One cron tick: pull the operator's snapshot and write everything it can. No-op, never throws, when the operator answers nothing (loop off, not reachable, or no read yet). */
export async function pullYieldLedger(db: Db, operatorUrl: string, operatorSecret: string, fetcher: OperatorFetch, now: Date, together = false, budget?: { left: number }): Promise<{ accounts: number; positions: number } | null> {
  const read = await fetchSnapshot(operatorUrl, operatorSecret, fetcher)
  if (!read) return null
  const accounts = await writeAccountSnapshot(db, read, now, new Map(), together, budget)
  const snapshot = withoutLeft(read)
  const positions = await writeYieldLedger(db, snapshot, now)
  await writeWorkedSamples(db, snapshot, now)
  await writeReceipts(db, snapshot, now)
  await writeIncomeSafely(db, snapshot, now)
  await writeFlowsSafely(db, withoutCommitted(snapshot, new Set([...(accounts.committed ?? []), ...(accounts.held ?? [])])), now, together)
  await writePrincipalSafely(db, snapshot, now)
  await writeStatsFactsSafely(db, snapshot, now)
  await writeSavingsSafely(db, snapshot, now)
  return { accounts: accounts.written, positions: positions.written }
}

/**
 * With `ledger_together` the flows and cover of a Safe whose snapshot was written are already in D1, in the batch of that snapshot: only
 * the receipts of Safes whose movements were really committed are left out of the separate writer (a failure puts the Safe back in it, a Safe the
 * operator reads flows for and no longer snapshots was never in it). `withoutLeft` takes out Safes only, never receipts, so the batch reads the
 * same receipts the separate writer did.
 */
const withoutCommitted = (snapshot: SnapshotWire, committed: ReadonlySet<string>): SnapshotWire =>
  committed.size === 0 ? snapshot : { ...snapshot, receipts: (snapshot.receipts ?? []).filter((r) => !(typeof r?.safe === 'string' && committed.has(r.safe.toLowerCase()))) }

/** otto/mamoru#519: principal moves (principal-ledger.ts); a failure (the tables not migrated yet) is logged and leaves the rest written. */
async function writePrincipalSafely(db: Db, snapshot: SnapshotWire, now: Date): Promise<void> {
  try {
    await writePrincipal(db, snapshot, now, (chainId, address) => resolveAccount(db, chainId, address))
  } catch (e) {
    console.error('yield-ledger: principal not written', e instanceof Error ? e.message : String(e))
  }
}

/** otto/mamoru#413: the savings layer; a failure (the table not migrated yet) is logged and leaves the other tables written. */
async function writeSavingsSafely(db: Db, snapshot: SnapshotWire, now: Date): Promise<void> {
  try {
    await writeSavings(db, snapshot, now)
  } catch (e) {
    console.error('yield-ledger: savings not written', e instanceof Error ? e.message : String(e))
  }
}

/**
 * spec 012 HRV-R5: income events and vault samples (income-ledger.ts), after the receipts its day backfill reads. A
 * failure (the tables not migrated yet) is logged and leaves every other table of the pull written.
 */
async function writeIncomeSafely(db: Db, snapshot: SnapshotWire, now: Date): Promise<void> {
  try {
    await writeIncome(db, snapshot, now, (chainId, address) => resolveAccount(db, chainId, address))
  } catch (e) {
    console.error('yield-ledger: income not written', e instanceof Error ? e.message : String(e))
  }
}

/** otto/mamoru#380: the external USDC flows (flows-ledger.ts). A failure (the table not migrated yet) is logged and leaves every other table of the pull written. */
async function writeFlowsSafely(db: Db, snapshot: SnapshotWire, now: Date, together = false): Promise<void> {
  try {
    await writeFlows(db, snapshot, now, (chainId, address) => resolveAccount(db, chainId, address))
  } catch (e) {
    console.error('yield-ledger: flows not written', e instanceof Error ? e.message : String(e))
    return
  }
  // otto/mamoru#438: the operator's word on those flows, only once they are written (a cover must never vouch for flows
  // D1 does not hold); a cover not written this pull falls behind the latest read and reads as partial.
  try {
    await writeCover(db, snapshot, now, (chainId, address) => resolveAccount(db, chainId, address), together)
  } catch (e) {
    console.error('yield-ledger: flow cover not written', e instanceof Error ? e.message : String(e))
  }
}

/**
 * otto/mamoru#343 phase B: one cron tick for a chain whose operator measures capital only for the worked APY (Monad):
 * pulls its /snapshot and stores the worked samples under the sleeve's account_key. otto/mamoru#358: and its receipts
 * (gas paid, fees collected by the Monad engine ops), under chain_id `chainId`. Spec 013 B1: and the account snapshot
 * and daily totals (account_snapshot_latest, account_daily) under the sleeve's account_key and chain_id, so Monad
 * counts in Stats' TVL and in each owner's Total value from this deploy on (Day0-Monad; no backfill). That writer has
 * no Base assumption: it stores the operator's own per-Safe totals, which the Monad operator values on the Monad
 * registry. Only the hold-value yield ledger (writeYieldLedger) is Base-bound and stays on `pullYieldLedger`. Null
 * when the operator answers nothing (loop off, 404, not reachable) or answers for another chain than `chainId`.
 */
export async function pullWorkedSamples(db: Db, chainId: number, operatorUrl: string, operatorSecret: string, fetcher: OperatorFetch, now: Date, together = false, budget?: { left: number }): Promise<{ accounts: number; rows: number } | null> {
  const read = await fetchSnapshot(operatorUrl, operatorSecret, fetcher)
  if (!read || read.chainId !== chainId) return null
  const written = await writeAccountSnapshot(db, read, now, new Map(), together, budget)
  const snapshot = withoutLeft(read)
  const samples = await writeWorkedSamples(db, snapshot, now)
  await writeReceipts(db, snapshot, now)
  await writeIncomeSafely(db, snapshot, now)
  await writeFlowsSafely(db, withoutCommitted(snapshot, new Set([...(written.committed ?? []), ...(written.held ?? [])])), now, together)
  await writeStatsFactsSafely(db, snapshot, now)
  return samples
}

/**
 * Spec 013 B5: the CCTP transfers of the journals (yield_ledger_bridges); a transfer only moves forward. A failure (the
 * table not migrated yet) is logged and leaves every other table of the pull written.
 */
async function writeStatsFactsSafely(db: Db, snapshot: SnapshotWire, now: Date): Promise<void> {
  try {
    await writeBridges(db, snapshot, now)
  } catch (e) {
    console.error('yield-ledger: stats facts not written', e instanceof Error ? e.message : String(e))
  }
}

// sending (out) and requested (home) never share an id; each direction's states are ranked so neither moves back.
const BRIDGE_ORDER: Record<BridgeWire['state'], number> = { requested: 0, sending: 1, burned: 2, minted: 3 }

export async function writeBridges(db: Db, snapshot: SnapshotWire, now: Date): Promise<number> {
  if (!snapshot.bridges?.length) return 0
  let written = 0
  for (const b of snapshot.bridges) {
    // The Base Safe of the account names it; the journal's own key is the operator's, not necessarily this Worker's.
    const account = await resolveAccount(db, snapshot.chainId, b.safe)
    if (!account) continue
    const prev = await db.prepare('SELECT state FROM yield_ledger_bridges WHERE id = ?').bind(b.id).first<{ state: BridgeWire['state'] }>()
    if (prev && BRIDGE_ORDER[prev.state] > BRIDGE_ORDER[b.state]) continue
    await db
      .prepare(
        `INSERT INTO yield_ledger_bridges (id, direction, account_key, env, amount_usdc, state, burn_block, burn_at, minted_block, minted_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET env = excluded.env, amount_usdc = excluded.amount_usdc, state = excluded.state,
           burn_block = COALESCE(excluded.burn_block, yield_ledger_bridges.burn_block), burn_at = COALESCE(excluded.burn_at, yield_ledger_bridges.burn_at),
           minted_block = COALESCE(excluded.minted_block, yield_ledger_bridges.minted_block), minted_at = COALESCE(excluded.minted_at, yield_ledger_bridges.minted_at),
           updated_at = excluded.updated_at`,
      )
      .bind(b.id, b.direction, account.accountKey, account.env, Number(b.amountUsdc), b.state, b.burnBlock ? Number(b.burnBlock) : null, b.burnAt ?? null, b.mintedBlock ? Number(b.mintedBlock) : null, b.mintedAt ?? null, now.toISOString())
      .run()
    written++
  }
  return written
}
