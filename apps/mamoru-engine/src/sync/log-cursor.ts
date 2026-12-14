import type { Address, PublicClient } from 'viem'
import type { D1Like, D1Statement } from '../env.ts'
import type { LogSource } from './client.ts'
import { readPoolEventsFrom, type LogsRead, type PoolEvent } from './logs.ts'

const BIGINT_KEYS = new Set(['amount', 'amount0', 'amount1', 'sqrtPriceX96', 'liquidity'])

export const encodeEvents = (events: readonly PoolEvent[]): string => JSON.stringify(events, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))
export const decodeEvents = (json: string): PoolEvent[] => JSON.parse(json, (k, v) => (BIGINT_KEYS.has(k) && typeof v === 'string' ? BigInt(v) : v)) as PoolEvent[]

export type LogCursor = { fromBlock: number; nextBlock: number; lastHash: string; events: PoolEvent[] }

export async function loadLogCursor(db: D1Like, chainId: number, pool: string): Promise<LogCursor | null> {
  const { results } = await db
    .prepare('SELECT from_block, next_block, last_hash, events_json FROM engine_log_cursor WHERE chain_id = ? AND pool_address = ?')
    .bind(chainId, pool.toLowerCase())
    .all<{ from_block: number; next_block: number; last_hash: string; events_json: string }>()
  const r = results[0]
  return r ? { fromBlock: r.from_block, nextBlock: r.next_block, lastHash: r.last_hash, events: decodeEvents(r.events_json) } : null
}

export function saveLogCursor(db: D1Like, chainId: number, pool: string, c: LogCursor, updatedAt: string): D1Statement {
  return db
    .prepare(
      `INSERT INTO engine_log_cursor (chain_id, pool_address, from_block, next_block, last_hash, events_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(chain_id, pool_address) DO UPDATE SET from_block = excluded.from_block, next_block = excluded.next_block,
         last_hash = excluded.last_hash, events_json = excluded.events_json, updated_at = excluded.updated_at`,
    )
    .bind(chainId, pool.toLowerCase(), c.fromBlock, c.nextBlock, c.lastHash, encodeEvents(c.events), updatedAt)
}

export type WindowRead = LogsRead & {
  /** Events served from the cursor, not asked of a provider. */
  cached: number
  /** The cursor to store once this run's projection is written; null when the read does not give a continuous window. */
  cursor: LogCursor | null
  /** Why the whole window was read: no cursor, a gap, a replaced block or a failed cursor read. Absent when the cursor was used. */
  full?: 'none' | 'gap' | 'reorg' | 'unreadable'
}

/**
 * Events of [from, to] for one pool, read from where the last run stopped. The cursor holds the events it read and the
 * block after the last one; this run asks the providers for [next, to] only. The window is read whole when there is no
 * cursor, when it ends before `from` (a gap larger than the window), or when the block it ended at no longer has the
 * hash it was read with: the safe block follows L1, and L1 can reorg, so a replaced tip means the cached tail is not on
 * this chain. One numbered block read checks it, and a matching tip proves every block behind it.
 * `toHash` is the hash of `to` as this run's anchor saw it.
 */
export async function readWindowEvents(
  deps: { client: PublicClient; db: D1Like; chainId: number; sources: LogSource[]; /** Hashes of earlier blocks already read this run; filled by this read. */ known?: Map<number, string> },
  pool: Address,
  from: number,
  to: number,
  toHash: string,
): Promise<WindowRead> {
  let cursor: LogCursor | null = null
  let full: WindowRead['full'] = 'none'
  try {
    cursor = await loadLogCursor(deps.db, deps.chainId, pool)
  } catch {
    full = 'unreadable'
  }
  if (cursor) {
    const usable = cursor.fromBlock <= from && cursor.nextBlock - 1 >= from && cursor.nextBlock - 1 <= to
    if (!usable) {
      full = 'gap'
      cursor = null
    } else {
      const tip = cursor.nextBlock - 1
      let hash: string | null | undefined = tip === to ? toHash : deps.known?.get(tip)
      if (!hash) {
        hash = await deps.client.getBlock({ blockNumber: BigInt(tip) }).then((b) => b.hash, () => null)
        if (hash) deps.known?.set(tip, hash)
      }
      if (!hash || hash.toLowerCase() !== cursor.lastHash.toLowerCase()) {
        full = 'reorg'
        cursor = null
      }
    }
  }
  if (!cursor) {
    const r = await readPoolEventsFrom(deps.sources, pool, from, to)
    // A source with a short window starts later than asked: the window is then not what the cursor promises.
    const whole = r.fromBlock === from
    return { ...r, cached: 0, full, cursor: whole ? { fromBlock: from, nextBlock: to + 1, lastHash: toHash, events: r.events } : null }
  }
  const kept = cursor.events.filter((e) => e.block >= from)
  if (cursor.nextBlock > to) return { events: kept, requests: 0, source: 'cursor', fromBlock: from, failures: [], cached: kept.length, cursor: { fromBlock: from, nextBlock: to + 1, lastHash: toHash, events: kept } }
  const r = await readPoolEventsFrom(deps.sources, pool, cursor.nextBlock, to)
  if (r.fromBlock !== cursor.nextBlock) {
    // A source that cannot reach back to the cursor: what it read is a shorter window, as before the cursor existed.
    return { ...r, cached: 0, cursor: null }
  }
  const events = [...kept, ...r.events]
  return { ...r, events, fromBlock: from, cached: kept.length, cursor: { fromBlock: from, nextBlock: to + 1, lastHash: toHash, events } }
}
