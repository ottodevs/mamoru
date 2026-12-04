// otto/mamoru#519: the operator's principal moves (apps/mamoru-operator/src/principal.ts) into `yield_ledger_principal`, one
// row per move, written once, and its cover into `yield_ledger_principal_cover`. A mint recorded for a token id marks that
// position's entry baseline 'entry' (else it stays 'observed'). Pure D1 writes over the snapshot the cron already pulled;
// the reader is the Portfolio's "vs. mix".
import type { Db } from './env.ts'

export type PrincipalWire = { id: string; t: number; block: number; tokenId: string; pool: string; dir: 'in' | 'out'; amount0: string; amount1: string; logIndex: number; mint?: true }
export type AccountPrincipalWire = { moves: PrincipalWire[]; complete: boolean }
type Resolve = (chainId: number, address: string) => Promise<{ accountKey: string } | null>

const INSERT = 'INSERT INTO yield_ledger_principal (chain_id, account_key, event_id, t_s, block, log_index, token_id, pool, dir, minted, amount0, amount1, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING'
const COVER = 'INSERT INTO yield_ledger_principal_cover (chain_id, account_key, complete, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (chain_id, account_key) DO UPDATE SET complete = excluded.complete, updated_at = excluded.updated_at'
// Every pull, after the moves: an entry row written after its mint was recorded (the snapshot reads positions on its own
// schedule) is marked then. Token ids are integers there and decimal strings here.
const ENTRY = "UPDATE yield_ledger_position_entry SET baseline = 'entry' WHERE chain_id = ? AND account_key = ? AND baseline != 'entry' AND token_id IN (SELECT CAST(token_id AS INTEGER) FROM yield_ledger_principal WHERE chain_id = ? AND account_key = ? AND dir = 'in' AND minted = 1)"

const valid = (m: PrincipalWire) => typeof m.id === 'string' && Number.isFinite(m.t) && Number.isFinite(m.block) && Number.isInteger(m.logIndex) && /^\d+$/.test(m.tokenId) && typeof m.pool === 'string' && (m.dir === 'in' || m.dir === 'out') && /^\d+$/.test(m.amount0) && /^\d+$/.test(m.amount1)

/** Writes every move and cover of the snapshot's receipts for the accounts this Worker knows. Returns the moves offered. */
export async function writePrincipal(db: Db, snapshot: { chainId: number; receipts?: { safe: string; principal?: AccountPrincipalWire }[] }, now: Date, resolve: Resolve): Promise<number> {
  let offered = 0
  const at = now.toISOString()
  for (const r of snapshot.receipts ?? []) {
    if (!r.principal) continue
    const account = await resolve(snapshot.chainId, r.safe.toLowerCase())
    if (!account) continue
    const known = new Set((await db.prepare('SELECT event_id FROM yield_ledger_principal WHERE chain_id = ? AND account_key = ?').bind(snapshot.chainId, account.accountKey).all<{ event_id: string }>()).results.map((x) => x.event_id))
    const fresh = r.principal.moves.filter((m) => valid(m) && !known.has(m.id))
    const stmts = fresh.map((m) => db.prepare(INSERT).bind(snapshot.chainId, account.accountKey, m.id, Math.floor(m.t), Math.floor(m.block), m.logIndex, m.tokenId, m.pool, m.dir, m.mint ? 1 : 0, m.amount0, m.amount1, at))
    stmts.push(db.prepare(ENTRY).bind(snapshot.chainId, account.accountKey, snapshot.chainId, account.accountKey))
    // The cover only after the moves it vouches for (one batch: all or none).
    stmts.push(db.prepare(COVER).bind(snapshot.chainId, account.accountKey, r.principal.complete ? 1 : 0, at))
    offered += fresh.length
    await db.batch(stmts)
  }
  return offered
}
