// Income as events (spec 012 HRV-R5, R9; otto/mamoru#107), written by the same cron pull as the yield ledger
// (yield-ledger.ts) into yield_ledger_income and yield_ledger_vault_samples (migrations/d1/0024_income_events.sql).
// earned.ts reads them for "earned so far" and for Stats. Three kinds of rows:
// - fee events, one per Uniswap Collect, from the operator's receipt facts (`receipts[].events`): never overwritten,
//   a later pull only fills a usd that was not priced yet;
// - vault yield, per vault and pull: what the shares the account's own flows explain earned since the previous
//   sample, split at every flow in between (vaultYield);
// - backfill: the collected fees of a day the per-event detail does not cover yet (recomputed every pull, so it
//   shrinks to 0 once the operator has re-read that day's receipts), and the first sample of a vault.
import type { Db } from './env.ts'
import type { SnapshotWire } from './yield-ledger.ts'
import { loadRefs, VaultSampleBlocks, type Refs } from './vault-price.ts'

export type IncomeEventWire = { id: string; t: number; source: 'harvest' | 're-range'; usdc?: string }
export type VaultFlowWire = { vault: string; kind: 'deposit' | 'withdraw'; assets: string; shares: string; logIndex: number; id: string; t: number; block?: number }
/** `incomplete`: the operator gave up on a receipt, so explained shares may be short: every vault of the account is partial. */
export type AccountVaultWire = { flows: VaultFlowWire[]; explained: Record<string, string> | null; incomplete?: true }

/** Chain order: block then log index when both blocks are known (several blocks share a second on Base and Monad), time then log index otherwise. */
export const chainOrder = (a: VaultFlowWire, b: VaultFlowWire) => (a.block && b.block ? a.block - b.block : a.t - b.t) || a.logIndex - b.logIndex

const ONE = 10n ** 18n

/** Assets per share, scaled by 1e18. Null when there are no shares to divide by. */
const ppsOf = (assets: bigint, shares: bigint): bigint | null => (shares > 0n ? (assets * ONE) / shares : null)

/**
 * Where a sample sits on the chain: its time and, when known, the block its state was read at. The snapshot reads at a
 * block fixed when it starts and stamps its time when it ends, so a flow mined in between can have a time at or before
 * the sample's and still not be in its state (Base makes several blocks a second; otto/mamoru#518).
 */
export type SampleAt = { t: number; block?: number | null }

/** The flow is in the sample's state: by block when both blocks are known, by time otherwise. */
export const flowUpTo = (f: VaultFlowWire, s: SampleAt): boolean => (f.block && s.block ? f.block <= s.block : f.t <= s.t)

export type VaultPoint = SampleAt & { shares: bigint; value: bigint; explained: bigint | null }

/**
 * What the explained shares earned between the two samples (flows in now's state and not in prev's): the interval is split at each flow of this vault inside it,
 * each flow giving its own assets per share, and every segment counts the explained shares held during it times the
 * change in assets per share. Shares outside the explained ones never enter. Null when the previous sample's explained
 * shares are unknown. Raw USDC, may be negative (a share price that fell).
 */
export function vaultYield(prev: VaultPoint, now: VaultPoint, flows: readonly VaultFlowWire[]): bigint | null {
  if (prev.explained === null) return null
  const inside = flows.filter((f) => !flowUpTo(f, prev) && flowUpTo(f, now)).sort(chainOrder)
  // The holding must move exactly as the flows say: a change no flow explains (a receipt not read yet, shares from
  // outside) leaves the interval not counted (null) instead of measuring it against a missing price.
  const moved = inside.reduce((n, f) => n + (f.kind === 'deposit' ? BigInt(f.shares) : -BigInt(f.shares)), 0n)
  const gap = prev.shares + moved - now.shares
  if (gap > 1n || gap < -1n) return null
  // otto/mamoru#405: never more explained shares than held (a flow lost with its receipt may have taken some out).
  let e = prev.explained < prev.shares ? prev.explained : prev.shares
  let pps = ppsOf(prev.value, prev.shares)
  let usd = 0n
  for (const f of inside) {
    const at = ppsOf(BigInt(f.assets), BigInt(f.shares))
    if (at !== null) {
      if (pps !== null) usd += (e * (at - pps)) / ONE
      pps = at
    }
    e += f.kind === 'deposit' ? BigInt(f.shares) : -BigInt(f.shares)
    if (e < 0n) e = 0n
  }
  const end = ppsOf(now.value, now.shares)
  if (end !== null && pps !== null) usd += (e * (end - pps)) / ONE
  return usd
}

/** Shares a vault's own flows explain at a sample (deposits − withdraws in its state), never below 0. */
export function explainedAt(flows: readonly VaultFlowWire[], s: SampleAt): bigint {
  const n = flows.filter((f) => flowUpTo(f, s)).reduce((m, f) => m + (f.kind === 'deposit' ? BigInt(f.shares) : -BigInt(f.shares)), 0n)
  return n < 0n ? 0n : n
}

/** What the flows put in up to a sample, net of what came out (assets). */
const netIn = (flows: readonly VaultFlowWire[], s: SampleAt): bigint => flows.filter((f) => flowUpTo(f, s)).reduce((n, f) => n + (f.kind === 'deposit' ? BigInt(f.assets) : -BigInt(f.assets)), 0n)

/**
 * A vault's first sample: the explained shares' value now minus what the flows put in (net of what came out). A vault
 * left before any sample (0 shares now) earned what came out above what went in. Null when explained is unknown, or
 * above the shares held (otto/mamoru#405: a flow lost with its receipt took some out, so the principal is not known).
 */
export function firstVaultIncome(shares: bigint, value: bigint, e: bigint | null, flows: readonly VaultFlowWire[], s: SampleAt): bigint | null {
  if (e === null || e - shares > 1n) return null
  if (shares === 0n) return flows.length ? -netIn(flows, s) : null
  if (e === 0n) return null
  return (e * ppsOf(value, shares)!) / ONE - netIn(flows, s)
}

/** Explained shares cover the whole holding, to the wei. */
export const isExplained = (shares: bigint, explained: bigint | null): boolean => explained !== null && (explained - shares <= 1n && shares - explained <= 1n)

type Account = { accountKey: string; env: 'prod' | 'beta' | 'test' | 'unknown' }
type Resolve = (chainId: number, address: string) => Promise<Account | null>
type SampleRow = { vault: string; t_s: number; block: number | null; shares: string; value_usdc: number; explained_shares: string | null }

const UPSERT_EVENT = `INSERT INTO yield_ledger_income (event_id, chain_id, account_key, env, source, t_s, from_s, usd, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(event_id) DO UPDATE SET usd = COALESCE(yield_ledger_income.usd, excluded.usd), env = excluded.env, updated_at = excluded.updated_at`

/**
 * Writes one pull's income rows. Fee events already stored with a price are skipped (one read per chain), so a pull
 * writes only what is new or newly priced. Vault samples are written for safes this snapshot read; a vault the
 * previous sample held and this one does not gets a zero sample, so the yield up to its last withdrawal is counted.
 */
/**
 * `blocks` (otto/mamoru#577): gives a block-less sample the block its state was read at, proven on chain with its
 * price cross-checked (vault-price.ts), for rows the repair pass cannot measure by time. Absent: those rows stay null.
 */
export async function writeIncome(
  db: Db,
  snapshot: SnapshotWire & { receipts?: { safe: string; events?: IncomeEventWire[]; vault?: AccountVaultWire }[] },
  now: Date,
  resolve: Resolve,
  blocks?: VaultSampleBlocks,
): Promise<{ events: number; samples: number }> {
  const t = Math.floor(Date.parse(snapshot.readAt) / 1000)
  if (!Number.isFinite(t)) return { events: 0, samples: 0 }
  const readBlock = Number(snapshot.block)
  const here: SampleAt = { t, block: Number.isSafeInteger(readBlock) && readBlock > 0 ? readBlock : null }
  const chainId = snapshot.chainId
  const at = now.toISOString()
  const known = new Set(
    (await db.prepare("SELECT event_id FROM yield_ledger_income WHERE chain_id = ? AND usd IS NOT NULL AND source IN ('harvest', 're-range')").bind(chainId).all<{ event_id: string }>()).results.map((r) => r.event_id),
  )
  const receipts = new Map((snapshot.receipts ?? []).map((r) => [r.safe.toLowerCase(), r]))
  const safes = new Set([...snapshot.safes.map((s) => s.safe.toLowerCase()), ...receipts.keys()])
  let events = 0
  let samples = 0
  for (const address of safes) {
    const account = await resolve(chainId, address)
    if (!account) continue
    const r = receipts.get(address)
    const stmts = []
    for (const ev of r?.events ?? []) {
      if (known.has(ev.id)) continue
      stmts.push(db.prepare(UPSERT_EVENT).bind(ev.id, chainId, account.accountKey, account.env, ev.source, ev.t, null, ev.usdc === undefined ? null : Number(ev.usdc), at))
      events++
    }
    const safe = snapshot.safes.find((s) => s.safe.toLowerCase() === address)
    if (safe) {
      const prevRows = (
        await db
          .prepare(
            `SELECT s.vault, s.t_s, s.block, s.shares, s.value_usdc, s.explained_shares FROM yield_ledger_vault_samples s
             WHERE s.chain_id = ? AND s.account_key = ? AND s.t_s = (SELECT MAX(x.t_s) FROM yield_ledger_vault_samples x WHERE x.chain_id = s.chain_id AND x.account_key = s.account_key AND x.vault = s.vault)`,
          )
          .bind(chainId, account.accountKey)
          .all<SampleRow>()
      ).results
      const held = new Map((safe.vaults ?? []).map((v) => [v.name, v]))
      // otto/mamoru#577: the account's price references, one read (null without a resolver or before the migration).
      const refs = blocks ? await loadRefs(db, chainId, account.accountKey) : null
      // Every flow of the account is on the wire (stored ops are kept whole); `explained` null: a receipt is unread.
      const allFlows = r?.vault ? (r.vault.explained === null ? null : r.vault.flows) : []
      const flowVaults = (allFlows ?? []).map((f) => f.vault)
      const names = new Set([...held.keys(), ...prevRows.filter((p) => BigInt(p.shares) > 0n).map((p) => p.vault), ...flowVaults.filter((v) => !prevRows.some((p) => p.vault === v))])
      for (const vault of names) {
        const prev = prevRows.find((p) => p.vault === vault)
        if (prev && prev.t_s >= t) continue
        const cur = held.get(vault)
        const shares = BigInt(cur?.shares ?? '0')
        const value = BigInt(cur?.valueUsdc ?? '0')
        const flows = (allFlows ?? r?.vault?.flows ?? []).filter((f) => f.vault === vault)
        const e = allFlows === null ? null : explainedAt(flows, here)
        stmts.push(
          db
            .prepare('INSERT INTO yield_ledger_vault_samples (chain_id, account_key, vault, t_s, block, shares, value_usdc, explained_shares, explained) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING')
            .bind(chainId, account.accountKey, vault, t, here.block ?? null, shares.toString(), Number(value), e === null ? null : e.toString(), isExplained(shares, e) && !r?.vault?.incomplete ? 1 : 0),
        )
        samples++
        if (prev) {
          // A block-less previous sample takes its verified block; one whose reading is on record as disagreeing is never used.
          const prevAt: SampleAt = { t: prev.t_s, block: prev.block ?? VaultSampleBlocks.verified(refs, vault, prev.t_s) }
          const rejected = prev.block === null && VaultSampleBlocks.rejected(refs, vault, prev.t_s)
          const ePrev = allFlows === null ? (prev.explained_shares === null ? null : BigInt(prev.explained_shares)) : explainedAt(flows, prevAt)
          const usd = rejected ? null : vaultYield({ ...prevAt, shares: BigInt(prev.shares), value: BigInt(prev.value_usdc), explained: ePrev }, { ...here, shares, value, explained: e }, flows)
          stmts.push(db.prepare(UPSERT_EVENT).bind(`vault:${chainId}:${account.accountKey}:${vault}:${t}`, chainId, account.accountKey, account.env, 'vault-yield', t, prev.t_s, usd === null ? null : Number(usd), at))
        } else {
          const usd = firstVaultIncome(shares, value, e, flows, here)
          if (shares > 0n || flows.length) stmts.push(db.prepare(UPSERT_EVENT).bind(`vault-backfill:${chainId}:${account.accountKey}:${vault}`, chainId, account.accountKey, account.env, 'backfill', t, null, usd === null ? null : Number(usd), at))
        }
      }
      // Rows left not counted while a receipt was unread are measured again once every flow is known.
      if (allFlows !== null && allFlows.length) stmts.push(...(await repairVaultRows(db, chainId, account.accountKey, allFlows, at, blocks && { blocks, refs, safe: address })))
      // While a receipt is unread, a vault this pull cannot see (left before any sample) may have earned: one not-counted
      // row says so until the flows are known, then it is closed at 0 (the vaults themselves are counted above).
      const pending = `vault-pending:${chainId}:${account.accountKey}`
      // Its own upsert: a row closed at 0 earlier opens again (usd back to null) for a new unread period.
      if (allFlows === null)
        stmts.push(
          db
            .prepare(
              `INSERT INTO yield_ledger_income (event_id, chain_id, account_key, env, source, t_s, from_s, usd, updated_at) VALUES (?, ?, ?, ?, 'backfill', ?, NULL, NULL, ?)
               ON CONFLICT(event_id) DO UPDATE SET usd = NULL, t_s = excluded.t_s, updated_at = excluded.updated_at`,
            )
            .bind(pending, chainId, account.accountKey, account.env, t, at),
        )
      else stmts.push(db.prepare('UPDATE yield_ledger_income SET usd = 0, updated_at = ? WHERE event_id = ? AND usd IS NULL').bind(at, pending))
    }
    if (stmts.length) await db.batch(stmts)
  }
  await writeDayBackfill(db, chainId, at)
  return { events, samples }
}

/** otto/mamoru#405: rows repaired per account and pull at most; each reads up to two samples, and a Worker invocation has a D1 query budget. */
export const REPAIR_PER_PULL = 100

/**
 * Vault income rows stored as not counted (null) are measured again from the stored samples once every flow of the
 * account is known: an interval from its two samples, a first sample from its own. Rows that stay unmeasurable stay null.
 * REPAIR_PER_PULL at a time, picked at random so rows that stay unmeasurable never hold the rest back: a long unread
 * period (1,183 rows for one account) drains over a few pulls.
 * otto/mamoru#577: a row still not measurable whose samples lack a block gets their blocks from `chain` (proven on
 * chain, price cross-checked; null when not verified) and is measured again with them.
 */
async function repairVaultRows(db: Db, chainId: number, accountKey: string, flows: readonly VaultFlowWire[], at: string, chain?: { blocks: VaultSampleBlocks; refs: Refs | null; safe: string }) {
  const nulls = (
    await db
      .prepare("SELECT event_id, source, t_s, from_s FROM yield_ledger_income WHERE chain_id = ? AND account_key = ? AND usd IS NULL AND (event_id LIKE 'vault:%' OR event_id LIKE 'vault-backfill:%') ORDER BY RANDOM() LIMIT ?")
      .bind(chainId, accountKey, REPAIR_PER_PULL)
      .all<{ event_id: string; source: string; t_s: number; from_s: number | null }>()
  ).results
  const out = []
  for (const row of nulls) {
    const vault = row.event_id.startsWith('vault-backfill:') ? row.event_id.slice(`vault-backfill:${chainId}:${accountKey}:`.length) : row.event_id.slice(`vault:${chainId}:${accountKey}:`.length, row.event_id.lastIndexOf(':'))
    const vf = flows.filter((f) => f.vault === vault)
    const sample = (t: number) => db.prepare('SELECT block, shares, value_usdc FROM yield_ledger_vault_samples WHERE chain_id = ? AND account_key = ? AND vault = ? AND t_s = ?').bind(chainId, accountKey, vault, t).first<{ block: number | null; shares: string; value_usdc: number }>()
    const nowS = await sample(row.t_s)
    if (!nowS) continue
    const prevS = row.source === 'vault-yield' && row.from_s !== null ? await sample(row.from_s) : null
    if (row.source === 'vault-yield' && !prevS) continue
    const measure = (prevBlock: number | null, nowBlock: number | null): bigint | null => {
      const nowAt: SampleAt = { t: row.t_s, block: nowBlock }
      if (!prevS) return firstVaultIncome(BigInt(nowS.shares), BigInt(nowS.value_usdc), explainedAt(vf, nowAt), vf, nowAt)
      const prevAt: SampleAt = { t: row.from_s!, block: prevBlock }
      return vaultYield({ ...prevAt, shares: BigInt(prevS.shares), value: BigInt(prevS.value_usdc), explained: explainedAt(vf, prevAt) }, { ...nowAt, shares: BigInt(nowS.shares), value: BigInt(nowS.value_usdc), explained: explainedAt(vf, nowAt) }, vf)
    }
    const refs = chain?.refs ?? null
    // A block-less sample whose reading is on record as disagreeing is never used, by time or by block.
    const rejectedAt = [nowS.block === null && VaultSampleBlocks.rejected(refs, vault, row.t_s) ? row.t_s : null, prevS && prevS.block === null && VaultSampleBlocks.rejected(refs, vault, row.from_s!) ? row.from_s! : null].filter((x): x is number => x !== null)
    if (rejectedAt.length) {
      // Reminded until its alert is delivered, and rechecked once a day: only a verified recheck lets it be used.
      if (!chain) continue
      for (const t of rejectedAt) {
        await chain.blocks.remind(db, refs, { chainId, accountKey, vault, t })
        const s = t === row.t_s ? nowS : prevS!
        await chain.blocks.blockFor(db, refs, { chainId, accountKey, vault, t }, chain.safe, { shares: BigInt(s.shares), value: BigInt(s.value_usdc) }, vf, at)
      }
      if (rejectedAt.some((t) => VaultSampleBlocks.verified(refs, vault, t) === null)) continue
    }
    let usd = measure(prevS ? (prevS.block ?? VaultSampleBlocks.verified(refs, vault, row.from_s!)) : null, nowS.block ?? VaultSampleBlocks.verified(refs, vault, row.t_s))
    if (usd === null && chain && (nowS.block === null || (prevS && prevS.block === null))) {
      const blockOf = async (t: number, s: { block: number | null; shares: string; value_usdc: number }) =>
        s.block ?? (await chain.blocks.blockFor(db, refs, { chainId, accountKey, vault, t }, chain.safe, { shares: BigInt(s.shares), value: BigInt(s.value_usdc) }, vf, at))
      const nowBlock = await blockOf(row.t_s, nowS)
      const prevBlock = prevS ? await blockOf(row.from_s!, prevS) : null
      // Only a sample proven on chain gets a block: one left without keeps the row not counted.
      if (nowBlock !== null && (!prevS || prevBlock !== null)) usd = measure(prevBlock, nowBlock)
    }
    if (usd !== null) out.push(db.prepare('UPDATE yield_ledger_income SET usd = ?, updated_at = ? WHERE event_id = ? AND usd IS NULL').bind(Number(usd), at, row.event_id))
  }
  return out
}

/**
 * The collected fees a day's receipts hold above that day's fee events, as one 'backfill' row per account and day:
 * fees collected before the operator kept per-collect detail keep counting in "earned so far". Recomputed every pull
 * from both tables (an upsert of the difference), and skipped for a day with an unpriced event, so it is never
 * counted twice and drops to 0 once the events cover the day.
 */
export async function writeDayBackfill(db: Db, chainId: number, at: string): Promise<void> {
  await db
    .prepare(
      `INSERT INTO yield_ledger_income (event_id, chain_id, account_key, env, source, t_s, from_s, usd, updated_at)
       SELECT 'backfill:' || r.chain_id || ':' || r.account_key || ':' || r.day, r.chain_id, r.account_key, r.env, 'backfill',
              CAST(strftime('%s', r.day) AS INTEGER), NULL,
              MAX(0, r.collected_usdc - COALESCE((SELECT SUM(i.usd) FROM yield_ledger_income i
                WHERE i.chain_id = r.chain_id AND i.account_key = r.account_key AND i.source IN ('harvest', 're-range')
                  AND i.t_s >= CAST(strftime('%s', r.day) AS INTEGER) AND i.t_s < CAST(strftime('%s', r.day) AS INTEGER) + 86400), 0)),
              ?
       FROM yield_ledger_account_receipts r
       WHERE r.chain_id = ? AND r.collected_usdc IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM yield_ledger_income u WHERE u.chain_id = r.chain_id AND u.account_key = r.account_key
           AND u.source IN ('harvest', 're-range') AND u.usd IS NULL
           AND u.t_s >= CAST(strftime('%s', r.day) AS INTEGER) AND u.t_s < CAST(strftime('%s', r.day) AS INTEGER) + 86400)
       ON CONFLICT(event_id) DO UPDATE SET usd = excluded.usd, env = excluded.env, updated_at = excluded.updated_at`,
    )
    .bind(at, chainId)
    .run()
}
