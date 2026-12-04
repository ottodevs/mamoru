// otto/mamoru#519: the Portfolio's "vs. mix", Revert-style, from the recorded provenance of the owner's positions
// (yield_ledger_principal, written from the operator's receipts) and Mamoru's daily prices. The math is
// web/lib/mix-basket.ts; this file only gathers the events, every chain of the owner, and says whether they cover the
// whole history. No silent approximation: when they do not, the mix is not offered and the reason is given.
//
// Covered when, on every chain where the owner ever held a position (yield_ledger_position_entry):
// - the operator's cover of its moves is complete (yield_ledger_principal_cover.complete = 1), and
// - every position's baseline is 'entry' (its mint is recorded): a baseline only observed mid-life is never an entry.
// Every token of every move must have a price (MIX_PRICE_ASSET and the price store), or no mix.
import { registryFor } from '@mamoru/registry'
import type { Db } from '../env.ts'
import { MIX_PRICE_ASSET, mixSeries, type MixEvent, type MixPoint, type Prices } from '../../web/lib/mix-basket.ts'
import { sleevesOfUser } from './store.ts'
import type { Flow } from './value-series.ts'

export type MixUnavailable = 'provenance' | 'price'
export type MixResult = { series: MixPoint[] } | { unavailable: MixUnavailable }

type Entry = { name: string; kind: string; decimals?: number; token0?: string; token1?: string }
type MoveRow = { t_s: number; block: number; log_index: number; pool: string; dir: 'in' | 'out'; amount0: string; amount1: string }

const missing = (e: unknown) => /no such (table|column)/i.test(e instanceof Error ? e.message : String(e))

function entriesOf(chainId: number): Entry[] {
  try {
    return registryFor(chainId).entries as unknown as Entry[]
  } catch {
    return []
  }
}

/** A raw amount in token units, exact to 1e-9 (no float on the raw integer). */
const units = (raw: string, decimals: number) => {
  const n = BigInt(raw)
  const scale = 10n ** BigInt(decimals)
  return Number(n / scale) + Number(n % scale) / Number(scale)
}

/**
 * The mix on the days of `values`, or why it is not offered. `flows` are the ones the view was built from (one read).
 */
export async function loadMix(db: Db, userId: string, flows: readonly Flow[], values: readonly { day: string; usd: number }[], prices: Prices): Promise<MixResult> {
  const events: MixEvent[] = []
  for (const f of flows) if (f.kind !== 'gap') events.push({ t: f.t_s, kind: f.kind === 'in' ? 'deposit' : 'withdrawal', usd: f.usd / 1e6 })
  try {
    for (const s of await sleevesOfUser(db, userId)) {
      const entries = (await db.prepare('SELECT baseline FROM yield_ledger_position_entry WHERE chain_id = ? AND account_key = ?').bind(s.chain_id, s.account_key).all<{ baseline: string }>()).results
      if (entries.length) {
        const cover = await db.prepare('SELECT complete FROM yield_ledger_principal_cover WHERE chain_id = ? AND account_key = ?').bind(s.chain_id, s.account_key).first<{ complete: number }>()
        if (cover?.complete !== 1 || entries.some((e) => e.baseline !== 'entry')) return { unavailable: 'provenance' }
      }
      const reg = entriesOf(s.chain_id)
      const moves = (await db.prepare('SELECT t_s, block, log_index, pool, dir, amount0, amount1 FROM yield_ledger_principal WHERE chain_id = ? AND account_key = ? ORDER BY block, log_index').bind(s.chain_id, s.account_key).all<MoveRow>()).results
      for (const m of moves) {
        const pool = reg.find((e) => e.name === m.pool)
        const t0 = reg.find((e) => e.kind === 'token' && e.name === pool?.token0)
        const t1 = reg.find((e) => e.kind === 'token' && e.name === pool?.token1)
        const a0 = t0 && MIX_PRICE_ASSET[t0.name]
        const a1 = t1 && MIX_PRICE_ASSET[t1.name]
        if (!t0 || !t1 || !a0 || !a1) return { unavailable: 'price' }
        events.push({ t: m.t_s, ord: m.block * 10_000 + m.log_index, kind: m.dir, tokens: [[a0, units(m.amount0, t0.decimals ?? 18)], [a1, units(m.amount1, t1.decimals ?? 18)]] })
      }
      // Collected fees are earned, never fresh capital (vault growth stays in the vault and is not collected).
      const fees = (await db.prepare("SELECT t_s, usd FROM yield_ledger_income WHERE chain_id = ? AND account_key = ? AND usd IS NOT NULL AND source != 'vault-yield'").bind(s.chain_id, s.account_key).all<{ t_s: number; usd: number }>()).results
      for (const f of fees) events.push({ t: f.t_s, kind: 'fee', usd: f.usd / 1e6 })
    }
  } catch (e) {
    if (missing(e)) return { unavailable: 'provenance' } // not migrated yet: nothing is recorded
    throw e
  }
  const series = mixSeries(events, values, prices)
  return series && series.length === values.length ? { series } : { unavailable: 'price' }
}
