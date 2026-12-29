// otto/mamoru#107 (spec 012 HRV-R1, R2): volatile the engine's own harvests collected and has not sold yet, per token.
// Derived at every review from the account's stored ops (accounts.json), not kept as a separate counter: it survives a
// restart with the ops themselves, and a review never sees a counter out of step with the history it came from.
//
// Walking the confirmed ops in block order:
// - a harvest adds the non-savings side of each fee its receipt collected (yield-receipts.ts facts), from that op's time;
// - any engine op that spends the token by `tokenIn`/`amountIn` (a harvest sale is an enter_swap; any other swap too)
//   takes its amount off, harvested first;
// - an op that mints or adds liquidity in a pool with the token (an entry, an increase, a re-range) may have used it in
//   amounts no stored field gives: the token's harvested-unsold goes to 0, so a later sale can never reach principal.
// - any owner op (a Stop, a withdrawal, a renewal) clears everything: what it moved out is not in a stored field, and
//   only the owner's signature can move tokens out of the Safe besides the engine's own ops.
// A confirmed op whose block is not recorded yet cannot be put in order, so nothing is known (null) and no sale goes until
// it is. A harvest (or a sale of one) whose receipt is not read yet adds nothing here: the result is then the least there
// is, and `unreadHarvests` names it, for the review to place nothing (otto/mamoru#626). An operator serves one chain, so
// `ops` are all of this chain.
import type { Registry, RegistryName } from '@mamoru/registry'
import type { StoredOp } from './state.ts'
import { distinctFees, type FeeFact, type OpFacts } from './yield-receipts.ts'

export type Harvested = Partial<Record<RegistryName, { amount: bigint; since: number }>>

const SAVINGS = 'USDC'
const MINTS = new Set(['enter_mint', 'increase_liquidity', 'rerange'])

/** Whether what an op brought to the Safe is only in its receipt: a harvest, or a sale of one that feeds the savings book. */
export const bringsHarvest = (o: StoredOp): boolean => o.opId.startsWith('eng-') && (o.step === 'harvest' || o.savingsIn === true)

/** One operation, whatever rows it is on: its transaction and its userOp. */
export const harvestKey = (o: Pick<StoredOp, 'txHash' | 'userOpHash'>): string => `${o.txHash}|${o.userOpHash}`.toLowerCase()

/**
 * otto/mamoru#626: the confirmed ops as every book counts them at `atBlock`. `early`: what a review read of a receipt before
 * the ledger stored it.
 * - A row's facts count only if they are of its own transaction and of a block no later than `atBlock`; the ledger's first. A
 *   harvest or a sale with no userOp on its row has none: what is in its transaction can be another op's.
 * - Its block is the one of that receipt, which a row can lack or have from an inclusion that is no more.
 * - Rows of one step that are the same operation count once (a retry can leave several): a userOp is one op, a Collect log one
 *   fee.
 */
export function bookOps(ops: readonly StoredOp[], atBlock: number, early: (o: StoredOp) => OpFacts | undefined = () => undefined): StoredOp[] {
  const out: StoredOp[] = []
  const byUserOp = new Map<string, number>()
  for (const o of ops) {
    if (o.state !== 'confirmed') continue
    const tx = bringsHarvest(o) && !o.userOpHash ? undefined : o.txHash?.toLowerCase()
    const facts = [o.facts, early(o)].find((f) => f && tx !== undefined && f.txHash?.toLowerCase() === tx && /^\d+$/.test(f.block ?? '') && Number(f.block) <= atBlock)
    const row = { ...o, facts, block: facts ? Number(facts.block) : o.block }
    const userOp = o.opId.startsWith('eng-') && o.userOpHash ? `${o.userOpHash.toLowerCase()} ${o.step}` : undefined
    const twin = userOp === undefined ? undefined : byUserOp.get(userOp)
    if (twin !== undefined) {
      if (!out[twin]!.facts && (facts || out[twin]!.block === undefined)) out[twin] = row
      continue
    }
    if (userOp !== undefined) byUserOp.set(userOp, out.length)
    out.push(row)
  }
  const fees = new Map<StoredOp, FeeFact[]>()
  for (const { op, fee } of distinctFees(out.filter((o) => o.step === 'harvest')).fees) fees.set(op, [...(fees.get(op) ?? []), fee])
  return out.map((o) => (o.step === 'harvest' && o.facts ? { ...o, facts: { ...o.facts, fees: fees.get(o) ?? [] } } : o))
}

/** `atBlock`: only ops at or before the block the balances were read at count, so a harvest the read predates is not clamped away. */
export function harvestedOf(ops: readonly StoredOp[], registry: Registry, atBlock?: number): Harvested | null {
  const tokensOf = (pool: string | undefined): string[] => {
    const e = pool ? registry.entries.find((x) => x.name === pool) : undefined
    return e?.token0 && e.token1 ? [e.token0, e.token1] : []
  }
  // migrate-v4 step 1 acts on the account's Safe on another chain and is confirmed without a block here: not this Safe.
  const confirmed = ops.filter((o) => (o.opId.startsWith('eng-') || o.opId.startsWith('own-')) && o.state === 'confirmed' && !(o.kind === 'migrate-v4' && o.migrateStep === 1) && !(atBlock !== undefined && o.block !== undefined && o.block > atBlock))
  if (confirmed.some((o) => o.block === undefined && !bringsHarvest(o))) return null
  // A sale of a harvest with no block goes last, where it takes the most off: what is left stays the least there is.
  const at = (o: StoredOp) => o.block ?? Number.MAX_SAFE_INTEGER
  confirmed.sort((a, b) => at(a) - at(b))
  const out = new Map<string, { amount: bigint; since: number }>()
  for (const op of confirmed) {
    if (op.opId.startsWith('own-')) {
      out.clear()
      continue
    }
    if (op.step === 'harvest') {
      if (!op.facts) continue
      const t = Math.floor(Date.parse(op.facts.at) / 1000)
      for (const f of op.facts.fees) {
        const [t0, t1] = tokensOf(f.pool)
        for (const [token, amt] of [[t0, BigInt(f.fee0)], [t1, BigInt(f.fee1)]] as const) {
          if (!token || token === SAVINGS || amt <= 0n) continue
          const cur = out.get(token)
          out.set(token, { amount: (cur?.amount ?? 0n) + amt, since: cur && cur.amount > 0n ? cur.since : t })
        }
      }
      continue
    }
    if (op.tokenIn && op.amountIn) {
      const cur = out.get(op.tokenIn)
      if (cur) {
        const left = cur.amount - BigInt(op.amountIn)
        if (left > 0n) out.set(op.tokenIn, { ...cur, amount: left })
        else out.delete(op.tokenIn)
      }
      continue
    }
    if (op.step && MINTS.has(op.step)) for (const token of tokensOf(op.pool)) out.delete(token)
  }
  return Object.fromEntries(out) as Harvested
}

/**
 * otto/mamoru#626: the harvests, and their sales, of `rows` (bookOps) that nobody can say what they brought: it is on the Safe
 * and in no book. One of a later block is not in these balances; one with no block may be.
 */
export function unreadHarvests(rows: readonly StoredOp[], atBlock: number): StoredOp[] {
  return rows.filter((o) => bringsHarvest(o) && !o.facts && !(o.block !== undefined && o.block > atBlock))
}

export type HarvestedCut = Record<string, { since: number; cut: string }>

/**
 * The spec's rule made persistent: harvested = min(harvested, balance) at every observation, and what the clamp took off
 * is kept (`cut`, per token and accumulation `since`). The counter is the ops-derived amount less that cut, never above
 * the balance just read; a new accumulation (a later `since`) starts with no cut. One whose `since` is earlier than the cut's is
 * the same, seen from a harvest before it that was not read when the cut was taken (otto/mamoru#626): the cut stays on it.
 * Returns the observation's value and the cut to store (the caller saves it when it changed).
 */
export function clampHarvested(derived: Harvested | null, balances: Partial<Record<RegistryName, bigint>>, stored: HarvestedCut = {}): { harvested: Harvested | null; cut: HarvestedCut } {
  if (derived === null) return { harvested: null, cut: stored }
  const out: Harvested = {}
  const cut: HarvestedCut = {}
  for (const [token, v] of Object.entries(derived) as [RegistryName, { amount: bigint; since: number }][]) {
    const kept = stored[token]
    const prior = kept && kept.since >= v.since ? BigInt(kept.cut) : 0n
    let amount = v.amount > prior ? v.amount - prior : 0n
    let taken = prior
    // A token the read did not return is not a dip: no cut grows from a missing entry.
    const bal = balances[token] ?? amount
    if (amount > bal) {
      taken += amount - bal
      amount = bal
    }
    if (taken > 0n) cut[token] = { since: v.since, cut: taken.toString() }
    if (amount > 0n) out[token] = { amount, since: v.since }
  }
  return { harvested: out, cut }
}
