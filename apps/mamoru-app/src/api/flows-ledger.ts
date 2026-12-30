// otto/mamoru#380: the operator's external USDC flows (deposits in, owner withdrawals out) into `account_flows`, one
// row per flow id, written once. Pure D1 writes over the snapshot the cron already pulled; the reader is
// value-series.ts (net deposited).
import type { Db, DbStatement } from './env.ts'

export type FlowWire = { id: string; t: number; kind: 'in' | 'out' | 'gap'; usdc: string }
type Resolve = (chainId: number, address: string) => Promise<{ accountKey: string } | null>

const INSERT = 'INSERT INTO account_flows (chain_id, account_key, flow_id, kind, t_s, usd, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING'

/**
 * The inserts of the flows D1 does not hold yet for one account (the operator sends its whole history on every tick), in the order they
 * came. The writer that puts them in one batch with the account's snapshot and cover (yield-ledger.ts, flag `ledger_together`) uses the same.
 */
export async function flowStatements(db: Db, chainId: number, accountKey: string, flows: readonly FlowWire[], now: Date): Promise<DbStatement[]> {
  const at = now.toISOString()
  const known = new Set((await db.prepare('SELECT flow_id FROM account_flows WHERE chain_id = ? AND account_key = ?').bind(chainId, accountKey).all<{ flow_id: string }>()).results.map((r) => r.flow_id))
  return flows
    .filter((f) => !known.has(f.id))
    .filter((f) => Number.isFinite(f.t) && /^\d+$/.test(f.usdc) && (f.kind === 'gap' ? BigInt(f.usdc) === 0n : (f.kind === 'in' || f.kind === 'out') && BigInt(f.usdc) > 0n))
    .map((f) => db.prepare(INSERT).bind(chainId, accountKey, f.id, f.kind, Math.floor(f.t), Number(f.usdc), at))
}

/** Writes every flow of the snapshot's receipts for the accounts this Worker knows. Returns the flows offered (not the new rows). */
export async function writeFlows(db: Db, snapshot: { chainId: number; receipts?: { safe: string; flows?: FlowWire[] }[] }, now: Date, resolve: Resolve): Promise<number> {
  let offered = 0
  for (const r of snapshot.receipts ?? []) {
    if (!r.flows?.length) continue
    const account = await resolve(snapshot.chainId, r.safe.toLowerCase())
    if (!account) continue
    // Only what D1 does not hold yet: the operator sends its whole history on every tick.
    const stmts = await flowStatements(db, snapshot.chainId, account.accountKey, r.flows, now)
    offered += stmts.length
    if (stmts.length) await db.batch(stmts)
  }
  return offered
}
