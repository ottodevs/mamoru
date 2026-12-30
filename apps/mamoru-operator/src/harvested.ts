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
//   only the owner's signature can move tokens out of the Safe besides the engine's own ops;
// - a cut (a read that held less than this, `clampHarvested`) holds a token to what that read held, at its block.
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

/**
 * What the Safe held of a token at the end of a block, where the books had more or could not say (as SavingsCut, savings.ts).
 * otto/mamoru#626: a balance and not a receipt, so it is the most that everything harvested up to that block can still be,
 * whether it was stored, only read by a review or unread at the time, and however its receipt changes later.
 */
export type HarvestedCut = { token: string; block: number; held: string }

/** How far behind the last review the next one may read (a provider that is behind): no stored balance goes on the word of anything newer. */
export const BACK_BLOCKS = 1_000

/** Whether one of `rows` that is `what` is, or can be as it has no block, after block `from` and not after `to`. */
export const anyBetween = (rows: readonly StoredOp[], from: number, to: number, what: (o: StoredOp) => boolean): boolean => rows.some((o) => !(o.block !== undefined && (o.block <= from || o.block > to)) && what(o))

function tokensOf(pool: string | undefined, registry: Registry): string[] {
  const e = pool ? registry.entries.find((x) => x.name === pool) : undefined
  return e?.token0 && e.token1 ? [e.token0, e.token1] : []
}

/** migrate-v4 step 1 acts on the account's Safe on another chain and is confirmed without a block here: not this Safe. */
const ofThisSafe = (o: StoredOp): boolean => (o.opId.startsWith('eng-') || o.opId.startsWith('own-')) && !(o.kind === 'migrate-v4' && o.migrateStep === 1)

/** Whether an op leaves nothing of what was harvested of the token before it. */
const empties = (o: StoredOp, token: string, registry: Registry): boolean => ofThisSafe(o) && (o.opId.startsWith('own-') || (!(o.tokenIn && o.amountIn) && MINTS.has(o.step ?? '') && tokensOf(o.pool, registry).includes(token)))

/**
 * `atBlock`: only ops at or before the block the balances were read at count, so a harvest the read predates is not clamped
 * away; and only cuts at or before it, for a review can read an older block than the one before it did.
 */
export function harvestedOf(ops: readonly StoredOp[], registry: Registry, atBlock?: number, cuts: readonly HarvestedCut[] = []): Harvested | null {
  const confirmed = ops.filter((o) => ofThisSafe(o) && o.state === 'confirmed' && !(atBlock !== undefined && o.block !== undefined && o.block > atBlock))
  if (confirmed.some((o) => o.block === undefined && !bringsHarvest(o))) return null
  // A sale of a harvest with no block goes last, where it takes the most off: what is left stays the least there is.
  // A cut goes after every op of its block, those last ones too: they are in what this very read held.
  const placed = (yes: boolean) => confirmed.flatMap((op) => ((op.block !== undefined) === yes ? [{ block: op.block ?? atBlock ?? Number.MAX_SAFE_INTEGER, op }] : []))
  const events: { block: number; op?: StoredOp; cut?: HarvestedCut }[] = [...placed(true), ...placed(false), ...cuts.flatMap((cut) => (atBlock !== undefined && cut.block > atBlock ? [] : [{ block: cut.block, cut }]))]
  events.sort((a, b) => a.block - b.block)
  const out = new Map<string, { amount: bigint; since: number }>()
  const leave = (token: string, amount: bigint) => {
    const cur = out.get(token)
    if (!cur || amount >= cur.amount) return
    if (amount > 0n) out.set(token, { ...cur, amount })
    else out.delete(token)
  }
  for (const { op, cut } of events) {
    if (cut) leave(cut.token, BigInt(cut.held))
    if (!op) continue
    if (op.opId.startsWith('own-')) {
      out.clear()
      continue
    }
    if (op.step === 'harvest') {
      if (!op.facts) continue
      const t = Math.floor(Date.parse(op.facts.at) / 1000)
      for (const f of op.facts.fees) {
        const [t0, t1] = tokensOf(f.pool, registry)
        for (const [token, amt] of [[t0, BigInt(f.fee0)], [t1, BigInt(f.fee1)]] as const) {
          if (!token || token === SAVINGS || amt <= 0n) continue
          const cur = out.get(token)
          out.set(token, { amount: (cur?.amount ?? 0n) + amt, since: cur && cur.amount > 0n ? cur.since : t })
        }
      }
      continue
    }
    if (op.tokenIn && op.amountIn) {
      leave(op.tokenIn, (out.get(op.tokenIn)?.amount ?? 0n) - BigInt(op.amountIn))
      continue
    }
    if (op.step && MINTS.has(op.step)) for (const token of tokensOf(op.pool, registry)) out.delete(token)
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

/**
 * The spec's rule made persistent: harvested = min(harvested, balance) at every observation. A read that holds less of a token
 * is stored as a cut at its block, so principal that comes back later is never sold as harvested. While a harvest is unread, or
 * an op has no place in the order, nobody can say whether a balance is less: each one is stored then, but for those that say
 * nothing. The books are the same as with every balance there was, wherever an op with no block turns out to be:
 * - one that is no lower than one before it, with no harvest that can lie between them, is not stored;
 * - one goes when an equal one follows it and nothing between them can have taken any of the token, or when an op of the owner
 *   or a mint with the token left nothing of what was before it; each only once BACK_BLOCKS old, and as another is stored.
 * Returns the observation's value and the cuts to store (the caller saves them when they changed). Those of a later block, from
 * a review that read further than this one, stay as they are.
 */
export function clampHarvested(rows: readonly StoredOp[], registry: Registry, read: { block: number; balances: Partial<Record<RegistryName, bigint>> }, stored: readonly HarvestedCut[] = []): { harvested: Harvested | null; cuts: HarvestedCut[] } {
  const derived = harvestedOf(rows, registry, read.block, stored)
  // What a sale takes off is on its row, read or not: only its place can be missing.
  const unsure = derived === null || unreadHarvests(rows, read.block).some((o) => o.step === 'harvest' || o.block === undefined)
  // The pool on its row, and those its receipt names.
  const harvestOf = new Map(rows.filter((o) => o.step === 'harvest').map((o) => [o, new Set([o.pool, ...(o.facts?.fees ?? []).map((f) => f.pool)].flatMap((p) => tokensOf(p, registry)))]))
  const old = read.block - BACK_BLOCKS
  let cuts = stored.filter((c) => c.block <= read.block)
  for (const token of unsure ? new Set([...harvestOf.values()].flatMap((x) => [...x])) : Object.keys(derived)) {
    const held = read.balances[token as RegistryName]
    // A token the read did not return is not a dip.
    if (token === SAVINGS || held === undefined || (!unsure && derived![token as RegistryName]!.amount <= held)) continue
    const of = cuts.filter((c) => c.token === token)
    if (of.some((c) => BigInt(c.held) <= held && !anyBetween(rows, c.block, read.block, (o) => o.step === 'harvest' && (!o.facts || harvestOf.get(o)!.has(token))))) continue
    const gone = new Set(of.filter((c, i) => {
      const next = of[i + 1]
      const same = next?.held === c.held && next.block <= old && !anyBetween(rows, c.block, next.block, (o) => o.tokenIn === token || empties(o, token, registry))
      return same || rows.some((o) => o.block !== undefined && o.block > c.block && o.block <= old && empties(o, token, registry))
    }))
    cuts = [...cuts.filter((c) => !gone.has(c)), { token, block: read.block, held: held.toString() }]
  }
  cuts = [...cuts, ...stored.filter((c) => c.block > read.block)]
  return { harvested: harvestedOf(rows, registry, read.block, cuts), cuts }
}
