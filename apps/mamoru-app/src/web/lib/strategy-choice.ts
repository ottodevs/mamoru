// otto/mamoru#617 (spec 019 ST-10, ST-13, ST-14): what the app says of an account's strategy, read from what the operator
// and the Worker answer. The words of the flow are lib/strategies.ts; what is wired to it is components/strategy-flow.tsx.
import type { FundingView, OpView, StrategyChoice, StrategyChoiceView, StrategyView } from '@mamoru/domain'
import { conservadorLiveV7, conservadorLiveV8, conservadorLiveV9 } from '@mamoru/policy'
import { DUST_USDC, MIN_ENTRY_USDC } from './money.ts'
import { stepOf } from './moves.ts'
import { vaultLabel } from './positions.ts'
import type { Mix, StrategyId, StrategyVault } from './strategies.ts'
import type { Sent } from './strategy-sent.ts'

/** The policy `70 / 30` is, and the ones an owner can choose from (ST-02): those that hold Stable in vaults. */
export const MIX_POLICY = conservadorLiveV9.policyId
const VAULT_POLICIES = [conservadorLiveV7, conservadorLiveV8, conservadorLiveV9]
const JUST_MS = 2 * 60_000
const FIRST_STEP_MS = 60 * 60_000
/** How far apart the clocks of the Worker and the operator may be. */
const CLOCKS_MS = 30_000
const TERMINAL: ReadonlySet<OpView['state']> = new Set(['confirmed', 'failed'])

/** ST-02, ST-14: the account runs now, read from its operator, on a policy a strategy can be chosen on. */
export const canChoose = (f: FundingView | undefined): f is FundingView => !!f && f.source !== 'chain' && f.active && VAULT_POLICIES.some((p) => p.policyId === f.approval?.policyId)

export const idOf = (c: Pick<StrategyChoiceView, 'strategy'>): StrategyId => (c.strategy === 'vault' ? 'vault' : 'mix')
export const choiceOf = (s: StrategyId): StrategyChoice => (s === 'vault' ? { strategy: 'vault' } : { strategy: 'policy', policyId: MIX_POLICY })

/** The first `70 / 30` is the signed transaction that puts the account on its policy; any other choice is an assertion. */
export const needsMove = (s: StrategyId, f: FundingView): boolean => s === 'mix' && f.approval?.policyId !== MIX_POLICY

/**
 * What the account does for its newest choice (ST-02, ST-14). `strategy` null: none is in force. A stopped account has none
 * until it runs again, and `70 / 30` is in force only while the account runs its policy: until then it is `next` while its
 * transaction is on its way (`signing`), and `lapsed` when there is none. `moving`: the engine is on its way there.
 * `sent`: the one whose approval is being sent, which is `next` from its signature (ST-03) with what is said of it once it is taken.
 */
export type StrategyNow = { strategy: StrategyId | null; state: 'moving' | 'signing' | 'set'; next?: StrategyId; lapsed?: true }
export function strategyNow(view: StrategyView | undefined, f: FundingView, ops: readonly OpView[], now: number = Date.now(), sent: Pick<Sent, 'strategy'> | null = null): StrategyNow {
  const choice = view?.choice
  if (!canChoose(f)) return { strategy: null, state: 'set' }
  /** Whether the engine has anything to do for it. */
  const moves = (s: StrategyId): boolean => f.positions.some((p) => leaves(p, feeOf(ops).floor)) || (s === 'vault' ? mixNow(f).bitcoin > 0 : mixNow(f).bitcoin === 0)
  if (sent) return { strategy: null, next: sent.strategy, state: needsMove(sent.strategy, f) ? 'signing' : moves(sent.strategy) ? 'moving' : 'set' }
  if (!choice) return { strategy: null, state: 'set' }
  const strategy = idOf(choice)
  if (needsMove(strategy, f)) {
    // The operator names the choice of its transaction once it has pulled it; until then it is the one sent after the choice.
    const its = (o: OpView) => (o.choice ? o.choice.id === choice.id : Date.parse(o.updatedAt) > Date.parse(choice.approvedAt) - CLOCKS_MS)
    // Confirmed a moment ago counts too: the account's own read can be a poll behind it.
    const signing = ops.some((o) => o.strategyMove && its(o) && (!TERMINAL.has(o.state) || (o.state === 'confirmed' && now - Date.parse(o.updatedAt) < JUST_MS)))
    return signing ? { strategy: null, next: strategy, state: 'signing' } : { strategy: null, state: 'set', lapsed: true }
  }
  const steps = ops.filter((o) => o.choice?.id === choice.id)
  // The engine starts on its next review: until its first step, a new choice with something to move is on its way too.
  const due = !steps.length && now - Date.parse(choice.approvedAt) < FIRST_STEP_MS && moves(strategy)
  return { strategy, state: due || steps.some((o) => o.choice!.running) ? 'moving' : 'set' }
}

const big = (v: string | undefined): bigint => BigInt(v ?? 0)
type Position = FundingView['positions'][number]
const worth = (p: Position): bigint => (p.valueUsdc !== undefined ? big(p.valueUsdc) : big(p.amountUsdc))
/** USDC/USDT positions stay as they are (ST-08); any other pool is left when it is worth more than `floor`. */
const stays = (p: Position): boolean => !p.vault && /USDT/.test(p.pool)
const leaves = (p: Position, floor: bigint): boolean => !p.vault && !stays(p) && worth(p) > floor

const sum = (xs: bigint[]): bigint => xs.reduce((a, b) => a + b, 0n)
/** `v` of `total` in basis points. A part under half a percent is left out: it would read as 0 %. */
const partOf = (v: bigint, total: bigint): number => {
  const bps = total > 0n ? Number((v * 10_000n) / total) : 0
  return bps >= 50 ? bps : 0
}
function valueOf(f: FundingView) {
  const parts = {
    vault: sum(f.positions.filter((p) => p.vault).map(worth)),
    pools: sum(f.positions.filter((p) => !p.vault).map(worth)),
    bitcoin: sum((f.idle ?? []).filter((t) => t.held).map((t) => big(t.valueUsdc))),
    idle: f.idle ? sum(f.idle.filter((t) => !t.held).map((t) => big(t.valueUsdc))) : big(f.usdc),
  }
  return { parts, total: sum(Object.values(parts)) }
}

/** Where the capital is. */
export function mixNow(f: FundingView): Mix {
  const { parts, total } = valueOf(f)
  return total > 0n ? { vault: partOf(parts.vault, total), pools: partOf(parts.pools, total), bitcoin: partOf(parts.bitcoin, total), idle: partOf(parts.idle, total) } : { vault: 0, pools: 0, bitcoin: 0, idle: 10_000 }
}

/**
 * Where it will be. A USDC/USDT position stays (ST-08), as one not worth its exit does, and bitcoin above its part is not
 * sold (spec 020 HB-09), so the vault has what they leave.
 */
export function mixAfter(s: StrategyId, f: FundingView, ops: readonly OpView[] = []): Mix {
  const { floor } = feeOf(ops)
  const pools = partOf(sum(f.positions.filter((p) => !p.vault && !leaves(p, floor)).map(worth)), valueOf(f).total)
  const bitcoin = s === 'vault' ? 0 : Math.min(Math.max(HELD.shareBps, mixNow(f).bitcoin), 10_000 - pools)
  return { vault: 10_000 - pools - bitcoin, pools, bitcoin, idle: 0 }
}

/** The vault that lends the account's USDC (its largest one), or the first the engine would use, and its rate of the last 30 days. */
export function vaultOf(f: FundingView, byPool: { pool: string; monthlyPct: number | null }[] | undefined): StrategyVault {
  const largest = f.positions.filter((p) => p.vault).sort((a, b) => Number(worth(b) - worth(a)))[0]?.vault
  const policy = VAULT_POLICIES.find((p) => p.policyId === f.approval?.policyId) ?? conservadorLiveV9
  const name = largest?.name ?? policy.buckets.find((b) => b.vaults?.length)!.vaults![0]!
  return { label: largest?.label ?? vaultLabel(name), ratePct: byPool?.find((b) => b.pool === name)?.monthlyPct ?? null }
}

/** The pool a leftover token is sold in, and the pool of the bitcoin: what a swap there pays, in millionths. */
const SWAP_FEE: Record<string, bigint> = { WETH: 3000n, cbBTC: 500n }
const HELD = conservadorLiveV9.hold!
/** Of the account's last operations, the ones its network fee is estimated with. */
const FEES_READ = 12
/** The engine leaves alone what is worth less than three times its operation (`harvest.costFactorBps`). */
const WORTH_ITS_OP = 3n

/** What one operation of the account costs, null without a history, and what is worth one. */
function feeOf(ops: readonly OpView[]): { gas: bigint | null; floor: bigint } {
  const paid = ops
    .filter((o) => o.state === 'confirmed' && stepOf(o) !== null && o.facts?.gasUsdc !== undefined)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, FEES_READ)
    .map((o) => big(o.facts!.gasUsdc))
  const gas = paid.length ? paid.reduce((a, b) => a + b, 0n) / BigInt(paid.length) + 1n : null
  return { gas, floor: gas === null ? DUST_USDC : gas * WORTH_ITS_OP }
}

/**
 * ST-13: about what the change costs, in raw USDC: the pools' fee on what has to be swapped, and the network fee of each
 * operation, at the mean of what this account's last ones paid. Null when a value, a fee or the history is missing: never
 * a part of it as if it were the whole. The first `70 / 30`'s own transaction is Mamoru's to pay. What a swap moves the
 * price is not in it: it is not known before.
 */
export function strategyCost(s: StrategyId, f: FundingView, ops: readonly OpView[]): bigint | null {
  const { gas, floor } = feeOf(ops)
  // One without a value could be worth its exit, or not.
  if (f.positions.some((p) => !p.vault && !stays(p) && p.valueUsdc === undefined)) return null
  const leaving = f.positions.filter((p) => leaves(p, floor))
  const tokens = new Map<string, bigint>()
  const add = (token: string, value: bigint) => tokens.set(token, (tokens.get(token) ?? 0n) + value)
  for (const p of leaving) {
    if (!p.amounts?.length || p.amounts.some((a) => a.valueUsdc === undefined)) return null
    for (const a of p.amounts) add(a.token, big(a.valueUsdc))
  }
  if (!f.idle) return null
  for (const t of f.idle) add(t.token, big(t.valueUsdc))

  const swaps: { token: string; usdc: bigint }[] = []
  for (const [token, usdc] of tokens) {
    if (token === 'USDC' || token === 'USDT' || usdc <= floor || (s === 'mix' && token === HELD.token)) continue
    swaps.push({ token, usdc })
  }
  let steps = leaving.length + swaps.length
  let toVault = tokens.get('USDC') ?? 0n
  for (const x of swaps) toVault += x.usdc
  if (s === 'mix') {
    const held = tokens.get(HELD.token) ?? 0n
    const total = f.positions.reduce((a, p) => a + worth(p), 0n) + f.idle.reduce((a, t) => a + big(t.valueUsdc), 0n)
    const due = (total * BigInt(HELD.shareBps)) / 10_000n - held
    if (due >= MIN_ENTRY_USDC && due > floor) {
      swaps.push({ token: HELD.token, usdc: due })
      steps += 1
      // Paid by what is freed first; the vault gives the rest, in an operation of its own.
      if (toVault < due) steps += 1
      toVault = toVault > due ? toVault - due : 0n
    }
  }
  if (toVault >= MIN_ENTRY_USDC && toVault > floor) steps += 1
  if (!steps) return 0n
  if (gas === null) return null
  let cost = gas * BigInt(steps)
  for (const x of swaps) {
    const fee = SWAP_FEE[x.token]
    if (fee === undefined) return null
    cost += (x.usdc * fee) / 1_000_000n + 1n
  }
  return cost
}
