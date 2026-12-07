// otto/mamoru#569, spec 015 (HEA-R1..R4): what a harvest's collect really pays, and the checks on it.
//
// NonfungiblePositionManager.collect computes what the NFT is owed (its own tokensOwed after a burn(0) poke), asks the
// pool for that, and emits its Collect with the amounts ASKED. UniswapV3Pool.collect pays min(asked, what the pool's
// own position, owner = the manager, same ticks, is owed) and emits its Collect with the amounts PAID. Both owed
// amounts are floored (FullMath.mulDiv) on their own schedule: the pool position once per poke of that tick range by any
// NFT, each NFT once per poke of that NFT. So the pool can pay a few units less than the manager says (5a7e0026, op-149:
// asked 941659 USDC units, paid 941657). The pool's Collect is the contracts' own answer to "what was paid", so the
// harvest is checked exactly against it; the gap to the manager's number is checked apart, as a divergence.
import { isAddressEqual, parseAbi, parseEventLogs, type Log } from 'viem'
import type { Address } from '@mamoru/domain'
import { address, type Registry } from '@mamoru/registry'

/**
 * HEA-R3: the most the pool may pay below what the manager asked, per token and per collect, before the harvest halts as
 * a divergence. Each unit of gap needs one more floor on the pool position than on this NFT between two of its pokes:
 * one poke of the same tick range by another NFT (mint, increase, decrease, collect). Production showed 2. 16 leaves
 * room for a busy range between two harvests 15 min apart and is worth at most 16 base units of a token (0.000016 USDC,
 * 16 sats of cbBTC). Anything above it is not rounding: a bug in the manager, the pool or our reading of them.
 */
export const HARVEST_COLLECT_GAP_MAX = 16n

export const poolCollectAbi = parseAbi(['event Collect(address indexed owner, address recipient, int24 indexed tickLower, int24 indexed tickUpper, uint128 amount0, uint128 amount1)'])
const managerCollectAbi = parseAbi(['event Collect(uint256 indexed tokenId, address recipient, uint256 amount0, uint256 amount1)'])

type Pair = readonly [bigint, bigint]

export type ManagerCollect = { tokenId: bigint; recipient: Address; amounts: Pair; logIndex?: number }
export type PoolCollect = { owner: Address; recipient: Address; tickLower: number; tickUpper: number; amounts: Pair; logIndex?: number }

export type HarvestCollectEvidence = {
  /** The pool's token0 and token1, by registry name. */
  tokens: readonly [string, string]
  account: Address
  pool: Address
  /** The position's ticks, when known: the pool Collect must be of this range. */
  ticks?: readonly [number, number]
  /** The position manager, when the pool Collect's owner is to be checked against it. */
  manager?: Address
  /** The manager's Collect: what it asked the pool for. */
  managerCollect: ManagerCollect
  /** The pool's Collect: what it paid. */
  paid: PoolCollect
  /** Balance deltas of the account per registry token. */
  moved: Readonly<Record<string, bigint>>
}

export type HarvestCollectVerdict = { code: 'EHG_SIM_DELTA_MISMATCH' | 'EHG_COLLECT_DIVERGENCE'; detail: string }

/**
 * HEA-R1..R3, in this order:
 *  - the pool Collect is the manager's (owner), to the account, of the position's ticks; the manager's Collect is to
 *    the account (a mismatch: EHG_SIM_DELTA_MISMATCH);
 *  - per token the pool paid at most what the manager asked, and at most HARVEST_COLLECT_GAP_MAX less (else
 *    EHG_COLLECT_DIVERGENCE: halt, never retried as is);
 *  - per token the account received exactly what the pool paid, and no other token moved (else EHG_SIM_DELTA_MISMATCH).
 * Null: the harvest pays what it says.
 */
export function checkHarvestCollect(e: HarvestCollectEvidence): HarvestCollectVerdict | null {
  const mismatch = (detail: string): HarvestCollectVerdict => ({ code: 'EHG_SIM_DELTA_MISMATCH', detail })
  const divergence = (detail: string): HarvestCollectVerdict => ({ code: 'EHG_COLLECT_DIVERGENCE', detail })
  const { managerCollect: m, paid: p } = e
  if (e.manager && !isAddressEqual(p.owner, e.manager)) return mismatch(`the pool Collect is of ${p.owner}, not the position manager`)
  if (!isAddressEqual(p.recipient, e.account)) return mismatch(`the pool paid ${p.recipient}, not the account`)
  if (!isAddressEqual(m.recipient, e.account)) return mismatch(`the position manager collected to ${m.recipient}, not the account`)
  if (e.ticks && (p.tickLower !== e.ticks[0] || p.tickUpper !== e.ticks[1])) return mismatch(`the pool Collect is of ticks [${p.tickLower}, ${p.tickUpper}], the position's are [${e.ticks[0]}, ${e.ticks[1]}]`)
  for (const i of [0, 1] as const) {
    const t = e.tokens[i]
    if (p.amounts[i] > m.amounts[i]) return divergence(`${t}: the pool paid ${p.amounts[i]}, above the ${m.amounts[i]} the position manager asked`)
    if (m.amounts[i] - p.amounts[i] > HARVEST_COLLECT_GAP_MAX) return divergence(`${t}: the position manager asked ${m.amounts[i]}, the pool paid ${p.amounts[i]}: ${m.amounts[i] - p.amounts[i]} short, above ${HARVEST_COLLECT_GAP_MAX}`)
  }
  for (const i of [0, 1] as const) {
    const t = e.tokens[i]
    const d = e.moved[t] ?? 0n
    if (d !== p.amounts[i]) return mismatch(`${t} moved ${d}, the pool paid ${p.amounts[i]}`)
  }
  for (const [t, v] of Object.entries(e.moved)) if (t !== e.tokens[0] && t !== e.tokens[1] && v !== 0n) return mismatch(`${t} moved ${v} in a harvest`)
  return null
}

export type CollectPair = { manager: ManagerCollect; pool: PoolCollect }

/**
 * Every Collect of the position manager for `tokenId` in these logs, each with the pool Collect that paid it: the
 * nearest earlier Collect of `pool` whose owner is the manager (UniswapV3Pool.collect emits before the manager does).
 * `pool: null` when no such Collect precedes it.
 */
export function collectPairs(logs: readonly Log[], registry: Registry, tokenId: bigint, pool: Address): { manager: ManagerCollect; pool: PoolCollect | null }[] {
  const npm = address('NonfungiblePositionManager', registry)
  const ordered = [...logs].sort((a, b) => (a.logIndex ?? 0) - (b.logIndex ?? 0))
  const out: { manager: ManagerCollect; pool: PoolCollect | null }[] = []
  let last: PoolCollect | null = null
  for (const l of ordered) {
    if (isAddressEqual(l.address, pool)) {
      const [ev] = parseEventLogs({ abi: poolCollectAbi, logs: [l], strict: true })
      if (ev && isAddressEqual(ev.args.owner, npm)) last = { owner: ev.args.owner, recipient: ev.args.recipient, tickLower: ev.args.tickLower, tickUpper: ev.args.tickUpper, amounts: [ev.args.amount0, ev.args.amount1], logIndex: l.logIndex ?? undefined }
      continue
    }
    if (!isAddressEqual(l.address, npm)) continue
    const [ev] = parseEventLogs({ abi: managerCollectAbi, logs: [l], strict: true })
    if (!ev) continue
    // A manager Collect consumes the pool Collect before it, whichever NFT it is for.
    if (ev.args.tokenId === tokenId) out.push({ manager: { tokenId, recipient: ev.args.recipient, amounts: [ev.args.amount0, ev.args.amount1], logIndex: l.logIndex ?? undefined }, pool: last })
    last = null
  }
  return out
}
