// otto/mamoru#519: the operator's principal moves (apps/mamoru-operator/src/principal-scan.ts, finalized history only) into
// `yield_ledger_principal`, one row per move, written once, and its cover into `yield_ledger_principal_cover`. A mint
// recorded for a token id sets that position's `mint_recorded` (its observed entry amounts are never rewritten). Pure D1
// writes over the snapshot the cron already pulled; the reader is the Portfolio's "vs. mix".
//
// Review of #538: a pull that brings nothing new writes nothing (one count read per account), new moves go in batches of
// BATCH statements, and the cover is written only when it changes.
import type { Db, DbStatement } from './env.ts'

export type PrincipalWire = { id: string; t: number; block: number; tokenId: string; pool: string; dir: 'in' | 'out'; amount0: string; amount1: string; logIndex: number; mint?: true }
export type AccountPrincipalWire = { moves: PrincipalWire[]; complete: boolean }
type Resolve = (chainId: number, address: string) => Promise<{ accountKey: string } | null>

export const BATCH = 50
const INSERT = 'INSERT INTO yield_ledger_principal (chain_id, account_key, event_id, t_s, block, log_index, token_id, pool, dir, minted, amount0, amount1, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING'
const COVER = 'INSERT INTO yield_ledger_principal_cover (chain_id, account_key, complete, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (chain_id, account_key) DO UPDATE SET complete = excluded.complete, updated_at = excluded.updated_at WHERE yield_ledger_principal_cover.complete != excluded.complete'
// Token ids are integers in yield_ledger_position_entry and decimal strings here.
const MINTED = "UPDATE yield_ledger_position_entry SET mint_recorded = 1 WHERE chain_id = ? AND account_key = ? AND mint_recorded = 0 AND token_id IN (SELECT CAST(token_id AS INTEGER) FROM yield_ledger_principal WHERE chain_id = ? AND account_key = ? AND dir = 'in' AND minted = 1)"

const valid = (m: PrincipalWire) => typeof m.id === 'string' && Number.isFinite(m.t) && Number.isFinite(m.block) && Number.isInteger(m.logIndex) && /^\d+$/.test(m.tokenId) && typeof m.pool === 'string' && (m.dir === 'in' || m.dir === 'out') && /^\d+$/.test(m.amount0) && /^\d+$/.test(m.amount1)

/** Writes the new moves and a changed cover of the snapshot's receipts for the accounts this Worker knows. Returns the moves offered. */
export async function writePrincipal(db: Db, snapshot: { chainId: number; receipts?: { safe: string; principal?: AccountPrincipalWire }[] }, now: Date, resolve: Resolve): Promise<number> {
  let offered = 0
  const at = now.toISOString()
  for (const r of snapshot.receipts ?? []) {
    if (!r.principal) continue
    const account = await resolve(snapshot.chainId, r.safe.toLowerCase())
    if (!account) continue
    const moves = r.principal.moves.filter(valid)
    const held = await db
      .prepare(
        `SELECT (SELECT COUNT(*) FROM yield_ledger_principal WHERE chain_id = ?1 AND account_key = ?2) AS n,
           (SELECT complete FROM yield_ledger_principal_cover WHERE chain_id = ?1 AND account_key = ?2) AS complete,
           (SELECT COUNT(*) FROM yield_ledger_position_entry e WHERE e.chain_id = ?1 AND e.account_key = ?2 AND e.mint_recorded = 0
              AND EXISTS (SELECT 1 FROM yield_ledger_principal p WHERE p.chain_id = e.chain_id AND p.account_key = e.account_key AND p.dir = 'in' AND p.minted = 1 AND CAST(p.token_id AS INTEGER) = e.token_id)) AS unmarked`,
      )
      .bind(snapshot.chainId, account.accountKey)
      .first<{ n: number; complete: number | null; unmarked: number }>()
    const coverChanged = held?.complete !== (r.principal.complete ? 1 : 0)
    // The operator's moves only grow (finalized history): as many rows as moves means nothing new.
    const anyNew = (held?.n ?? 0) < moves.length
    // An entry row the snapshot wrote after its mint was recorded is marked at the next pull.
    if (!anyNew && !coverChanged && !held?.unmarked) continue
    const stmts: DbStatement[] = anyNew ? moves.map((m) => db.prepare(INSERT).bind(snapshot.chainId, account.accountKey, m.id, Math.floor(m.t), Math.floor(m.block), m.logIndex, m.tokenId, m.pool, m.dir, m.mint ? 1 : 0, m.amount0, m.amount1, at)) : []
    for (let i = 0; i < stmts.length; i += BATCH) await db.batch(stmts.slice(i, i + BATCH))
    offered += anyNew ? moves.length - (held?.n ?? 0) : 0
    // The cover and the marks only after every move it vouches for is written.
    await db.batch([db.prepare(MINTED).bind(snapshot.chainId, account.accountKey, snapshot.chainId, account.accountKey), db.prepare(COVER).bind(snapshot.chainId, account.accountKey, r.principal.complete ? 1 : 0, at)])
  }
  return offered
}
