// otto/mamoru#617 (spec 019 ST-10, ST-13, ST-14): what the app says of an account's strategy, read from what the operator
// and the Worker answer. The words of the flow are lib/strategies.ts; what is wired to it is components/strategy-flow.tsx.
import type { FundingView, OpView, StrategyChoice, StrategyChoiceView, StrategyView } from '@mamoru/domain'
import { conservadorLiveV7, conservadorLiveV8, conservadorLiveV9 } from '@mamoru/policy'
import { DUST_USDC, MIN_ENTRY_USDC } from './money.ts'
import { stepOf } from './moves.ts'
import { vaultLabel } from './positions.ts'
import type { Mix, StrategyId, StrategyVault } from './strategies.ts'

/** The policy `70 / 30` is, and the ones an owner can choose from (ST-02): those that hold Stable in vaults. */
export const MIX_POLICY = conservadorLiveV9.policyId
const VAULT_POLICIES = [conservadorLiveV7, conservadorLiveV8, conservadorLiveV9]
const JUST_MS = 2 * 60_000
const FIRST_STEP_MS = 60 * 60_000
const TERMINAL: ReadonlySet<OpView['state']> = new Set(['confirmed', 'failed'])

/** ST-02, ST-14: the account runs now, read from its operator, on a policy a strategy can be chosen on. */
export const canChoose = (f: FundingView | undefined): f is FundingView => !!f && f.source !== 'chain' && f.active && VAULT_POLICIES.some((p) => p.policyId === f.approval?.policyId)

export const idOf = (c: Pick<StrategyChoiceView, 'strategy'>): StrategyId => (c.strategy === 'vault' ? 'vault' : 'mix')
export const choiceOf = (s: StrategyId): StrategyChoice => (s === 'vault' ? { strategy: 'vault' } : { strategy: 'policy', policyId: MIX_POLICY })

/** The first `70 / 30` is the signed transaction that puts the account on its policy; any other choice is an assertion. */
export const needsMove = (s: StrategyId, f: FundingView): boolean => s === 'mix' && f.approval?.policyId !== MIX_POLICY

/**
 * What the account does for its newest choice (ST-02, ST-14). `strategy` null: none is in force. A stopped account has none
 * until it runs again, and `70 / 30` is in force only while the account runs its policy. `moving`: the engine is on its
 * way there. `signing`: the transaction that puts it on `70 / 30` is not on chain yet.
 */
export function strategyNow(view: StrategyView | undefined, f: FundingView, ops: readonly OpView[], now: number = Date.now()): { strategy: StrategyId | null; state: 'moving' | 'signing' | 'set' } {
  const choice = view?.choice
  if (!choice || !canChoose(f)) return { strategy: null, state: 'set' }
  const strategy = idOf(choice)
  if (needsMove(strategy, f)) {
    // Confirmed a moment ago counts too: the account's own read can be a poll behind it.
    const signing = ops.some((o) => o.strategyMove && (o.choice === undefined || o.choice.id === choice.id) && (!TERMINAL.has(o.state) || (o.state === 'confirmed' && now - Date.parse(o.updatedAt) < JUST_MS)))
    return signing ? { strategy, state: 'signing' } : { strategy: null, state: 'set' }
  }
  const steps = ops.filter((o) => o.choice?.id === choice.id)
  // The engine starts on its next review: until its first step, a new choice with something to move is on its way too.
  const mix = mixNow(f)
  const due = !steps.length && now - Date.parse(choice.approvedAt) < FIRST_STEP_MS && (mix.pools > 0 || (strategy === 'vault' ? mix.bitcoin > 0 : mix.bitcoin === 0))
  return { strategy, state: due || steps.some((o) => o.choice!.running) ? 'moving' : 'set' }
}

const big = (v: string | undefined): bigint => BigInt(v ?? 0)
const worth = (p: FundingView['positions'][number]): bigint => (p.valueUsdc !== undefined ? big(p.valueUsdc) : big(p.amountUsdc))

/** Where the capital is, in basis points. A part under half a percent is left out: it would read as 0 %. */
export function mixNow(f: FundingView): Mix {
  const sum = (xs: bigint[]) => xs.reduce((a, b) => a + b, 0n)
  const parts = {
    vault: sum(f.positions.filter((p) => p.vault).map(worth)),
    pools: sum(f.positions.filter((p) => !p.vault).map(worth)),
    bitcoin: sum((f.idle ?? []).filter((t) => t.held).map((t) => big(t.valueUsdc))),
    idle: f.idle ? sum(f.idle.filter((t) => !t.held).map((t) => big(t.valueUsdc))) : big(f.usdc),
  }
  const total = sum(Object.values(parts))
  const bps = (v: bigint) => (total > 0n ? Number((v * 10_000n) / total) : 0)
  const seen = (v: bigint) => (bps(v) >= 50 ? bps(v) : 0)
  return total > 0n ? { vault: seen(parts.vault), pools: seen(parts.pools), bitcoin: seen(parts.bitcoin), idle: seen(parts.idle) } : { vault: 0, pools: 0, bitcoin: 0, idle: 10_000 }
}

/** The vault that lends the account's USDC (its largest one), or the first the engine would use, and its rate of the last 30 days. */
export function vaultOf(f: FundingView, byPool: { pool: string; monthlyPct: number | null }[] | undefined): StrategyVault {
  const largest = f.positions.filter((p) => p.vault).sort((a, b) => (worth(b) > worth(a) ? 1 : -1))[0]?.vault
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

/**
 * ST-13: about what the change costs, in raw USDC: the pools' fee on what has to be swapped, and the network fee of each
 * operation, at the mean of what this account's last ones paid. Null when a value, a fee or the history is missing: never
 * a part of it as if it were the whole. The first `70 / 30`'s own transaction is Mamoru's to pay. What a swap moves the
 * price is not in it: it is not known before.
 */
export function strategyCost(s: StrategyId, f: FundingView, ops: readonly OpView[]): bigint | null {
  const paid = ops
    .filter((o) => o.state === 'confirmed' && stepOf(o) !== null && o.facts?.gasUsdc !== undefined)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, FEES_READ)
    .map((o) => big(o.facts!.gasUsdc))
  const gas = paid.length ? paid.reduce((a, b) => a + b, 0n) / BigInt(paid.length) + 1n : null
  const floor = gas === null ? DUST_USDC : gas * WORTH_ITS_OP
  // USDC/USDT positions stay as they are (ST-08).
  const leaving = f.positions.filter((p) => !p.vault && !/USDT/.test(p.pool) && worth(p) > floor)
  const tokens = new Map<string, bigint>()
  const add = (token: string, value: bigint) => tokens.set(token, (tokens.get(token) ?? 0n) + value)
  for (const p of leaving) {
    if (!p.amounts || p.amounts.some((a) => a.valueUsdc === undefined)) return null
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
