// otto/mamoru#413 (spec 012 savings-layer.md): the savings layer of each account, as the operator's books serve it on
// the Base snapshot (SafeWire.savings), stored once per account, chain and UTC day (the day's last read wins). Savings
// are a part of the account's idle and vault values, never added to them: this table is only read to show them.

import type { AccountSavings } from '@mamoru/domain'
import type { Db } from './env.ts'
import { dayOf, resolveAccount, type SnapshotWire } from './yield-ledger.ts'

const isAmount = (s: unknown): s is string => typeof s === 'string' && /^\d{1,30}$/.test(s)

/** A wire figure written only when every amount is a plain non-negative integer: an odd one is skipped, never stored half. */
function valid(s: AccountSavings | undefined): s is AccountSavings {
  if (!s || !isAmount(s.usdc) || !isAmount(s.basisUsdc) || !isAmount(s.pendingUsdc)) return false
  if (s.status !== 'counted' && s.status !== 'partial') return false
  return Array.isArray(s.vaults) && s.vaults.every((v) => typeof v.vault === 'string' && isAmount(v.shares) && isAmount(v.usdc) && isAmount(v.basisUsdc))
}

/** Writes every Safe's savings of the snapshot; returns how many rows. Safes without the field (no books) are skipped. */
export async function writeSavings(db: Db, snapshot: SnapshotWire, now: Date): Promise<number> {
  const day = dayOf(snapshot.readAt)
  let written = 0
  for (const safe of snapshot.safes) {
    if (!valid(safe.savings)) continue
    const account = await resolveAccount(db, snapshot.chainId, safe.safe)
    if (!account) continue
    const s = safe.savings
    await db
      .prepare(
        `INSERT INTO account_savings_daily (day, chain_id, account_key, env, usdc, basis_usdc, pending_usdc, status, vaults_json, block, read_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(account_key, chain_id, day) DO UPDATE SET env = excluded.env, usdc = excluded.usdc, basis_usdc = excluded.basis_usdc,
           pending_usdc = excluded.pending_usdc, status = excluded.status, vaults_json = excluded.vaults_json, block = excluded.block,
           read_at = excluded.read_at, updated_at = excluded.updated_at
         WHERE excluded.block >= account_savings_daily.block`,
      )
      .bind(day, snapshot.chainId, account.accountKey, account.env, Number(s.usdc), Number(s.basisUsdc), Number(s.pendingUsdc), s.status, JSON.stringify(s.vaults), Number(snapshot.block), snapshot.readAt, now.toISOString())
      .run()
    written++
  }
  return written
}

/** A day's savings row older than this is not shown: the vault row it sits under is a live read. */
export const SAVINGS_MAX_AGE_MS = 2 * 86_400_000

/**
 * otto/mamoru#481: the savings inside the owner's vaults, USDC (2 decimals), summed over the sleeves: the vault part of
 * each sleeve's latest row, when that row is `counted` (pending savings are idle USDC, not in the vault, so they are not
 * under the vault row). 0 with no row, or when the latest one is `partial` or over SAVINGS_MAX_AGE_MS old: an older
 * counted row is not used then, since the books' current word is that they cannot vouch for the figure.
 */
export async function loadVaultSavingsUsd(db: Db, sleeves: readonly { chain_id: number; account_key: string }[], now: Date): Promise<number> {
  let raw = 0n
  for (const s of sleeves) {
    let row: { status: string; vaults_json: string; read_at: string } | null
    try {
      row = await db.prepare('SELECT status, vaults_json, read_at FROM account_savings_daily WHERE chain_id = ? AND account_key = ? ORDER BY day DESC LIMIT 1').bind(s.chain_id, s.account_key).first()
    } catch (e) {
      if (/no such table/i.test(e instanceof Error ? e.message : String(e))) return 0
      throw e
    }
    if (!row || row.status !== 'counted' || !(now.getTime() - Date.parse(row.read_at) <= SAVINGS_MAX_AGE_MS)) continue
    for (const v of JSON.parse(row.vaults_json) as { usdc?: unknown }[]) if (isAmount(v.usdc)) raw += BigInt(v.usdc)
  }
  return Number((raw + 5_000n) / 10_000n) / 100
}
