// otto/mamoru#553 (spec 023 SP-05): how the automatic stop sells. A step of its own: `reduceOf` and `idleConvertOf` serve
// weights that move a little, with a band and one bucket at a time in the policy's order.
import { hasManageAny, type PolicyVersion } from '@mamoru/policy'
import { anyKey, bucketValues, convertKey, isManaged, positionValue } from '../rerange/index.ts'
import type { EnterSwapProposal, Observation, PositionObs, ReduceProposal } from '../types.ts'
import { inSavings, opCostInSavings, volatileOf } from '../value.ts'
import { atTwap, isVolatile } from './stop.ts'

/**
 * The next operation that takes the pools down to what the stop lets them hold (`policy`: with its weights already cut), or
 * null when nothing left to sell is worth its gas. No band. The pool most over its target first; in it, the token already in
 * the account before any more of its positions, and its largest position before the rest: with prices moving, a crumb would
 * otherwise take every review. `still`: pools where the token cannot be sold now. `slice`: the part of a sale its pool takes,
 * null when it takes none. `goes`: whether the gate lets it through now. A pool that cannot sell keeps no other one waiting:
 * `waits` names it, or, with none that can, the first the gate holds is returned, so the decision says why.
 */
export function stopSaleOf(obs: Observation, policy: PolicyVersion, policyPools: ReadonlySet<string>, still: ReadonlySet<string>, slice: (sale: EnterSwapProposal) => EnterSwapProposal | null, goes: (p: EnterSwapProposal | ReduceProposal) => boolean): { proposal: EnterSwapProposal | ReduceProposal | null; waits: string[] } {
  const waits: string[] = []
  if (!hasManageAny(policy)) return { proposal: null, waits }
  const savings = policy.savingsAsset
  // As the stop reads the account, or it would sell to one target and measure another.
  const priced = atTwap(obs)
  const worth = (x: bigint) => x * 10_000n > opCostInSavings(obs, savings) * BigInt(policy.harvest.costFactorBps)
  // A token that two pools share counts once, in the first: a pool that may only be left, and takes no swap, is the last one.
  const counted = new Set<string>()
  const over = bucketValues(priced, policy, policyPools)
    .buckets.flatMap((b) => {
      const def = policy.buckets.find((x) => x.id === b.bucket)
      const pool = b.pool ? priced.pools.find((x) => x.name === b.pool) : undefined
      if (!def || !isVolatile(def) || !pool) return []
      const token = volatileOf(pool, savings)
      const amount = counted.has(token) ? 0n : (obs.balances[token] ?? 0n)
      counted.add(token)
      const idle = inSavings(pool, token, amount, savings)
      return [{ pool, token, amount, idle, over: b.value + idle - b.target, exitOnly: def.exitOnly === true }]
    })
    .filter((x) => worth(x.over))
    .sort((x, y) => (y.over > x.over ? 1 : y.over < x.over ? -1 : 0))
  let refused: EnterSwapProposal | ReduceProposal | null = null
  for (const x of over) {
    if (worth(x.idle)) {
      const amountIn = x.over < x.idle ? (x.amount * x.over) / x.idle : x.amount
      const sale = still.has(x.pool.name) || x.exitOnly ? null : slice({ kind: 'enter_swap', grant: convertKey(policy, x.pool.name), pool: x.pool.name, tokenIn: x.token, tokenOut: savings, fee: x.pool.fee, amountIn })
      if (sale && goes(sale)) return { proposal: sale, waits }
      if (sale) refused ??= sale
      else waits.push(x.pool.name)
      continue
    }
    const value = (p: PositionObs) => positionValue(p, x.pool, savings)
    const p = obs.positions.filter((p) => p.pool === x.pool.name && p.liquidity > 0n && isManaged(p, policy, policyPools)).reduce<PositionObs | null>((best, p) => (!best || value(p) > value(best) ? p : best), null)
    const held = p ? value(p) : 0n
    if (!p || held === 0n) continue
    const liquidity = (p.liquidity * (x.over < held ? x.over : held)) / held
    if (liquidity === 0n) continue
    const reduce: ReduceProposal = { kind: 'reduce', grant: anyKey(policy, 'manage-any', x.pool.name), pool: x.pool.name, tokenId: p.tokenId, liquidity }
    if (goes(reduce)) return { proposal: reduce, waits }
    refused ??= reduce
  }
  return { proposal: refused, waits }
}
