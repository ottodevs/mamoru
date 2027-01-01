// otto/mamoru#623: the operator's books of one account, kept by a run as its operations land: harvested volatile not sold
// yet (operator harvested.ts), savings (savings.ts) and what is left to buy of a held token (hold-book.ts). Every operation
// of a run settles at its own sample, so none of the operator's waits for a receipt, a nonce or a deposit's depth exist here.
import { holdBacking, holdFloorOf, holdOpeningOf, inSavings, type Observation, type Proposal } from '@mamoru/decide'
import { BUDGET_WINDOW_SECONDS, v4BudgetCaps, v4PoolOf, type PolicyVersion } from '@mamoru/policy'
import type { RegistryEntry, RegistryName } from '@mamoru/registry'
import type { World } from './world.ts'

const min = (a: bigint, b: bigint) => (a < b ? a : b)

export type Books = {
  harvested: Partial<Record<RegistryName, { amount: bigint; since: number }>>
  /** `pending`: harvested savings asset on the account. `shares`: per vault, the shares bought with it. */
  savings: { pending: bigint; shares: Partial<Record<RegistryName, bigint>> }
}

export const newBooks = (): Books => ({ harvested: {}, savings: { pending: 0n, shares: {} } })

/** The account of a policy with a vault bucket keeps them, as the operator's (`savingsBooked`). */
export const keepsBooks = (policy: PolicyVersion): boolean => policy.buckets.some((b) => (b.vaults?.length ?? 0) > 0)

/** What an executed operation did: fees collected, what it paid out (a swap's output, a deposit's shares), and what a harvest sold of its fees for it. */
export type Done = { fees0: bigint; fees1: bigint; out?: bigint; sold?: bigint }

export function bookOp(b: Books, p: Proposal, e: RegistryEntry, done: Done, time: number, savings: RegistryName): void {
  if (p.kind === 'harvest') {
    // `decide` never sells in the harvest itself (otto/mamoru#140). One that did sold part of its fees, and the rest waits.
    if (p.convert) b.savings.pending += done.out ?? 0n
    for (const [token, all] of [[e.token0!, done.fees0], [e.token1!, done.fees1]] as const) {
      const fee = token === p.convert?.token ? all - (done.sold ?? 0n) : all
      if (fee <= 0n) continue
      if (token === savings) b.savings.pending += fee
      else b.harvested[token] = { amount: (b.harvested[token]?.amount ?? 0n) + fee, since: b.harvested[token]?.since ?? time }
    }
  } else if (p.kind === 'enter_swap') {
    const h = b.harvested[p.tokenIn]
    if (h && h.amount > p.amountIn) h.amount -= p.amountIn
    else delete b.harvested[p.tokenIn]
    if (p.harvestSale) b.savings.pending += done.out ?? 0n
  } else if (p.kind === 'enter_mint' || p.kind === 'increase_liquidity' || p.kind === 'rerange') {
    // It may have used harvested volatile: none is left to sell apart.
    delete b.harvested[e.token0!]
    delete b.harvested[e.token1!]
  } else if (p.kind === 'vault_deposit' && p.savings) {
    b.savings.pending -= min(b.savings.pending, p.assets)
    b.savings.shares[p.vault] = (b.savings.shares[p.vault] ?? 0n) + (done.out ?? 0n)
  }
}

/** The books are part of what the account holds: a balance below them lowers them for good. */
export function clampBooks(w: World): void {
  const b = w.books
  if (!b) return
  for (const [token, h] of Object.entries(b.harvested) as [RegistryName, { amount: bigint; since: number }][]) {
    h.amount = min(h.amount, w.balances[token] ?? 0n)
    if (h.amount === 0n) delete b.harvested[token]
  }
  for (const [vault, shares] of Object.entries(b.savings.shares) as [RegistryName, bigint][]) {
    const held = min(shares, w.vaults?.[vault] ?? 0n)
    if (held > 0n) b.savings.shares[vault] = held
    else delete b.savings.shares[vault]
  }
}

/** The books as the engine observes them; empty ones are absent, as there. */
export function booksObs(b: Books, savingsHeld: bigint): Pick<Observation, 'harvested' | 'savings'> {
  b.savings.pending = min(b.savings.pending, savingsHeld)
  const harvested = Object.fromEntries(Object.entries(b.harvested).map(([t, h]) => [t, { ...h! }])) as NonNullable<Observation['harvested']>
  const { pending, shares } = b.savings
  return {
    ...(Object.keys(harvested).length ? { harvested } : {}),
    ...(pending > 0n || Object.keys(shares).length ? { savings: { pending, shares: { ...shares } } } : {}),
  }
}

/** The held layer (spec 020): `due` undefined until it is fixed; the pool's value budget as MamoruActionPolicyV3 counts it. */
export type HoldState = { due?: bigint; doubt?: true; waitFrom: number | null; debt: bigint; debtAt: number; spent: bigint }
export const newHold = (): HoldState => ({ waitFrom: null, debt: 0n, debtAt: 0, spent: 0n })

const HOLD_WAIT_SECONDS = 86_400

/** The signed budget of the held token's pool at an account cap: a day's and the approval's, in savings. */
export function holdLimits(policy: PolicyVersion, capUsdc: bigint): { perWindow: bigint; total: bigint } {
  const caps = v4BudgetCaps(policy, capUsdc)
  const names = v4PoolOf(policy.hold!.pool)?.caps
  const perWindow = names && caps[names.budgetWindow]
  const total = names && caps[names.budgetTotal]
  if (perWindow === undefined || total === undefined) throw new Error(`${policy.policyId}: no signed budget for ${policy.hold!.pool}`)
  return { perWindow, total }
}

function debtAt(h: HoldState, perWindow: bigint, now: number): bigint {
  const refill = (perWindow * BigInt(now - h.debtAt)) / BigInt(BUDGET_WINDOW_SECONDS)
  return h.debt > refill ? h.debt - refill : 0n
}

/** `Observation.hold`, the way the operator answers it (holdForReview). Moves the book, as a review does there. */
export function holdObs(h: HoldState, obs: Observation, policy: PolicyVersion, limits: { perWindow: bigint; total: bigint }): Observation['hold'] {
  const rule = policy.hold
  if (!rule || policy.strategy === 'unknown') return undefined
  const now = Number(obs.block.timestamp)
  const less = (x: bigint) => ((x > 0n ? x : 0n) * 99n) / 100n
  const left = { window: less(limits.perWindow - debtAt(h, limits.perWindow, now)), total: less(limits.total - h.spent) }
  if (policy.strategy === 'vault') {
    delete h.due
    return (obs.balances[rule.token] ?? 0n) === 0n ? undefined : { left }
  }
  const none = { window: 0n, total: 0n }
  if (h.doubt) return { left: none, due: 0n, reserve: false, wait: 'DECIDE_HOLD_BOOK_WRONG' }
  if (h.due === undefined) {
    const opening = holdOpeningOf(obs, policy)
    if ('wait' in opening) return { left: none, due: null }
    h.due = opening.due
  }
  const backing = holdBacking(obs, policy)
  const floor = holdFloorOf(obs, policy)
  if (h.due < floor) {
    if (backing) h.due = min(h.due, backing.pays)
    return undefined
  }
  if (backing && h.due > backing.most) {
    h.doubt = true
    return { left: none, due: 0n, reserve: false, wait: 'DECIDE_HOLD_BOOK_WRONG' }
  }
  if (backing) h.due = min(h.due, backing.pays)
  h.waitFrom ??= now
  return { left: h.due < floor ? none : left, due: h.due, reserve: now - h.waitFrom < HOLD_WAIT_SECONDS }
}

/** An executed operation in the held layer: a buy takes from `due`, and every swap of the pool from its signed budget. */
export function holdOp(h: HoldState, p: Proposal, obs: Observation, policy: PolicyVersion, limits: { perWindow: bigint; total: bigint }): void {
  if ((p.kind === 'enter_swap' || p.kind === 'vault_redeem') && p.hold) h.waitFrom = null
  const sold = p.kind === 'enter_swap' ? { token: p.tokenIn, amount: p.amountIn } : p.kind === 'harvest' ? p.convert : null
  if (!sold || p.pool !== policy.hold!.pool) return
  const now = Number(obs.block.timestamp)
  const value = inSavings(obs.pools.find((x) => x.name === p.pool)!, sold.token, sold.amount, policy.savingsAsset)
  if (p.kind === 'enter_swap' && p.hold && p.tokenIn === policy.savingsAsset && h.due !== undefined) h.due -= min(h.due, p.amountIn)
  h.debt = debtAt(h, limits.perWindow, now) + value
  h.debtAt = now
  h.spent += value
}

/** A deposit's share goes to what is left to buy; one that brings at least as much as was waiting starts the day again. */
export function holdDeposit(h: HoldState, policy: PolicyVersion, amount: bigint): void {
  if (h.due === undefined) return
  const part = (amount * BigInt(policy.hold!.shareBps)) / 10_000n
  if (part > 0n && part >= h.due) h.waitFrom = null
  h.due += part
}
