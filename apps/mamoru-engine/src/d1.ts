import type { PoolView } from '@mamoru/domain'
import type { D1Like, D1Statement } from './env.ts'
import type { PreviousIndexState } from './sync/multibaas-index.ts'
import type { AccountRow, AccountState, PreviousAccount } from './sync/accounts.ts'
import type { PoolSnapshot } from './sync/pool-snapshot.ts'
import type { Anchor } from './sync/provenance.ts'

export type SourceStateRow = {
  chainId: number
  rpcStatus: 'ok' | 'unavailable'
  block: number | null
  safeBlock: number | null
  observedAt: string
  indexProvider: 'multibaas'
  indexStatus: 'indexing' | 'behind' | 'not_indexing_base' | 'failing' | 'not_configured'
  indexBlock: number | null
  indexCode: string | null
  indexCheckedAt: string
}

export function upsertSourceState(db: D1Like, s: SourceStateRow): D1Statement {
  // A failed read keeps the last known blocks.
  return db
    .prepare(
      `INSERT INTO source_state (chain_id, rpc_status, block, safe_block, observed_at, index_provider, index_status, index_block, index_code, index_checked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(chain_id) DO UPDATE SET rpc_status = excluded.rpc_status,
         block = COALESCE(excluded.block, source_state.block), safe_block = COALESCE(excluded.safe_block, source_state.safe_block),
         observed_at = excluded.observed_at, index_provider = excluded.index_provider, index_status = excluded.index_status,
         index_block = COALESCE(excluded.index_block, source_state.index_block), index_code = excluded.index_code,
         index_checked_at = excluded.index_checked_at`,
    )
    .bind(s.chainId, s.rpcStatus, s.block, s.safeBlock, s.observedAt, s.indexProvider, s.indexStatus, s.indexBlock, s.indexCode, s.indexCheckedAt)
}

/** RPC down: only the reader fields change; the index health stays as it was (dashboard.md §6.6). */
export function markRpcUnavailable(db: D1Like, chainId: number, observedAt: string, indexConfigured: boolean): D1Statement {
  return db
    .prepare(
      `INSERT INTO source_state (chain_id, rpc_status, observed_at, index_provider, index_status, index_code, index_checked_at)
       VALUES (?, 'unavailable', ?, 'multibaas', ?, ?, ?)
       ON CONFLICT(chain_id) DO UPDATE SET rpc_status = excluded.rpc_status, observed_at = excluded.observed_at`,
    )
    .bind(chainId, observedAt, indexConfigured ? 'failing' : 'not_configured', indexConfigured ? 'OBS_RPC_UNAVAILABLE' : null, observedAt)
}

export function upsertPoolState(db: D1Like, anchor: Anchor, source: 'chain_rpc' | 'multibaas', view: PoolView): D1Statement {
  return db
    .prepare(
      `INSERT INTO proj_pool_state (chain_id, pool_address, block, block_hash, observed_at, source, payload_json)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(chain_id, pool_address) DO UPDATE SET block = excluded.block, block_hash = excluded.block_hash,
         observed_at = excluded.observed_at, source = excluded.source, payload_json = excluded.payload_json`,
    )
    .bind(anchor.chainId, view.pool.address, anchor.blockNumber, anchor.blockHash, anchor.observedAt, source, JSON.stringify(view))
}

/** Append-only: a second sync on the same safe block keeps the first row. */
export function insertPoolSnapshot(db: D1Like, anchor: Anchor, blockTime: number, baseFeeWei: bigint | null, s: PoolSnapshot): D1Statement {
  return db
    .prepare(
      `INSERT OR IGNORE INTO pool_snapshots (chain_id, pool_address, block, block_hash, block_time, sqrt_price_x96, tick, liquidity,
         fee_growth_global0_x128, fee_growth_global1_x128, tick_cumulative, fee_protocol, base_fee_wei)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      anchor.chainId, s.pool, anchor.blockNumber, anchor.blockHash, blockTime, s.sqrtPriceX96.toString(), s.tick, s.liquidity.toString(),
      s.feeGrowthGlobal0X128.toString(), s.feeGrowthGlobal1X128.toString(), s.tickCumulative === null ? null : s.tickCumulative.toString(), s.feeProtocol,
      baseFeeWei === null ? null : baseFeeWei.toString(),
    )
}

/** Drops the rows of one pool below `block`. A range on the primary key, so it reads only what it deletes. */
export function prunePoolSnapshots(db: D1Like, chainId: number, pool: string, block: number): D1Statement {
  return db.prepare('DELETE FROM pool_snapshots WHERE chain_id = ? AND pool_address = ? AND block < ?').bind(chainId, pool, block)
}

export function upsertAccountState(db: D1Like, anchor: Anchor, accountKey: string, s: AccountState): D1Statement {
  return db
    .prepare(
      `INSERT INTO proj_account_state (account_key, chain_id, block, block_hash, observed_at, deployed, tokens_json, total_value)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(account_key) DO UPDATE SET chain_id = excluded.chain_id, block = excluded.block, block_hash = excluded.block_hash,
         observed_at = excluded.observed_at, deployed = excluded.deployed, tokens_json = excluded.tokens_json, total_value = excluded.total_value`,
    )
    .bind(accountKey, anchor.chainId, anchor.blockNumber, anchor.blockHash, anchor.observedAt, s.deployed ? 1 : 0, JSON.stringify(s.tokens), s.totalValue)
}

export async function listAccounts(db: D1Like, chainId: number): Promise<AccountRow[]> {
  const { results } = await db.prepare('SELECT account_key, address FROM accounts WHERE chain_id = ? ORDER BY account_key').bind(chainId).all<AccountRow>()
  return results
}

export type DeployedProjection = { accountKey: string; block: number; blockHash: string }

/**
 * Accounts whose last projection saw them deployed, at a block not after `block`, with the block and hash that
 * projection was written at. A row from a later block (a provider that is behind today) is left out. The caller
 * checks the hash before it trusts the row (vouchedDeployed in sync/run.ts): a safe block can still be replaced.
 */
export async function deployedProjections(db: D1Like, chainId: number, block: number): Promise<DeployedProjection[]> {
  const { results } = await db
    .prepare('SELECT account_key, block, block_hash FROM proj_account_state WHERE chain_id = ? AND deployed = 1 AND block <= ?')
    .bind(chainId, block)
    .all<{ account_key: string; block: number; block_hash: string }>()
  return results.map((r) => ({ accountKey: r.account_key, block: r.block, blockHash: r.block_hash }))
}

/** The stored view and source of a pool. A D1 error or an unreadable payload is no previous row: it costs the history reuse, never the sync. */
export async function previousPoolState(db: D1Like, chainId: number, pool: string): Promise<{ view: PoolView; source: 'chain_rpc' | 'multibaas' } | null> {
  try {
    const { results } = await db.prepare('SELECT payload_json, source FROM proj_pool_state WHERE chain_id = ? AND pool_address = ?').bind(chainId, pool).all<{ payload_json: string; source: string }>()
    const row = results[0]
    return row ? { view: JSON.parse(row.payload_json) as PoolView, source: row.source === 'multibaas' ? 'multibaas' : 'chain_rpc' } : null
  } catch {
    return null
  }
}

export async function previousPoolView(db: D1Like, chainId: number, pool: string): Promise<PoolView | null> {
  return (await previousPoolState(db, chainId, pool))?.view ?? null
}

/** RPC read fine, no index work this run: only the reader fields change, the index health and block stay as they were. */
export function touchRpcOk(db: D1Like, s: Pick<SourceStateRow, 'chainId' | 'block' | 'safeBlock' | 'observedAt'>, indexConfigured: boolean): D1Statement {
  return db
    .prepare(
      `INSERT INTO source_state (chain_id, rpc_status, block, safe_block, observed_at, index_provider, index_status, index_checked_at)
       VALUES (?, 'ok', ?, ?, ?, 'multibaas', ?, ?)
       ON CONFLICT(chain_id) DO UPDATE SET rpc_status = 'ok', block = COALESCE(excluded.block, source_state.block),
         safe_block = COALESCE(excluded.safe_block, source_state.safe_block), observed_at = excluded.observed_at`,
    )
    .bind(s.chainId, s.block, s.safeBlock, s.observedAt, indexConfigured ? 'failing' : 'not_configured', s.observedAt)
}

export async function previousIndexState(db: D1Like, chainId: number): Promise<PreviousIndexState | null> {
  const { results } = await db
    .prepare('SELECT index_status AS status, index_checked_at AS checkedAt, index_block AS block, index_code AS code FROM source_state WHERE chain_id = ?')
    .bind(chainId)
    .all<PreviousIndexState>()
  return results[0] ?? null
}

/** Deployed flag and token amounts of the last projection of every account, for the deployment re-check. */
export async function previousAccounts(db: D1Like, chainId: number): Promise<Map<string, PreviousAccount>> {
  const { results } = await db.prepare('SELECT account_key, deployed, tokens_json, observed_at FROM proj_account_state WHERE chain_id = ?').bind(chainId).all<{ account_key: string; deployed: number; tokens_json: string; observed_at: string }>()
  const out = new Map<string, PreviousAccount>()
  for (const r of results) {
    try {
      const amounts = new Map<string, string>()
      for (const t of JSON.parse(r.tokens_json) as { token: string; amount: { value: string | null } }[]) if (t.amount.value !== null) amounts.set(t.token, t.amount.value)
      out.set(r.account_key, { deployed: r.deployed === 1, amounts, observedAtMs: Date.parse(r.observed_at) })
    } catch {
      // An unreadable row is treated as no previous projection: the code is read.
    }
  }
  return out
}
