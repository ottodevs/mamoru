import { keccak256, stringToHex } from 'viem'
import type { Hex } from '@mamoru/domain'
import { amountsOf, canonicalJson, decide, depegExitOf, depeggedPool, pegDeviationBps, pegStep, PEG_CLEAR, stageStep, type Observation, type Proposal } from '@mamoru/decide'
import { computeCaps, grantKey, policyHash, usageLimitFor, type Caps, type GrantTemplate, type PolicyVersion, type Price } from '@mamoru/policy'
import { baseRegistry, entry, type RegistryEntry, type RegistryName } from '@mamoru/registry'
import { sqrtRatioAtTick, token0InToken1, token1InToken0 } from '@mamoru/uniswap-v3/quote'
import { accrueVault, accrueYield, compoundedShare, divertFees, driftStep, harvestReport, heldOutside, keepInKind, labHarvest, newLedger, poolLedger, recordCollect, recordEarned, recordInterval, ruleOf, sinkOf, type HarvestLedger } from './harvest.ts'
import { bookOp, holdDeposit, holdLimits, holdOp, keepsBooks, newBooks, newHold } from './books.ts'
import { isLive } from './live.ts'
import { emaTickOf, ETH_PRICE_POOL, observe, twapTick } from './observe.ts'
import { priceAt } from './vault4626.ts'
import type { Dataset, GasModel, Metrics, OpEntry, OpKind, RunResult, Sample, SessionUse, SimConfig } from './types.ts'
import { assetsOf, vaultsAt, vaultsOf, type VaultNow } from './vaults.ts'
import { accrue, apply, inRange, newWorld, valueIn, type World } from './world.ts'

export const SIM_VERSION = 'backtest-1'

/**
 * Gas of one operation. Swap and mint are the medians of 14 live receipts on Base (2026-09-26 to 2026-10-01): 470,200
 * and 835,285 gas, an L1 data fee near 3.1e9 wei. Harvest, re-range and reduce have no live receipt yet;
 * theirs are estimates between the two. increase_liquidity (#171) has none either: the same batch as a mint through the
 * policy less what only a mint pays in the position manager (the ERC-721 mint and the new position's storage, about
 * 200k), an estimate. vault_deposit/vault_redeem (#210): gtUSDCp's in the #186 study (median direct receipt plus a userOp).
 */
export const DEFAULT_GAS: GasModel = {
  unitsByKind: { enter_swap: 470_000n, enter_mint: 835_000n, increase_liquidity: 635_000n, harvest: 650_000n, rerange: 700_000n, reduce: 600_000n, bridge_out: 0n, vault_deposit: 797_000n, vault_redeem: 783_000n },
  priorityFeeWei: 1_000_000n,
  l1FeeWei: 3_100_000_000n,
}

const WEEK = 7 * 86_400
const KINDS: readonly OpKind[] = ['enter_swap', 'enter_mint', 'increase_liquidity', 'harvest', 'rerange', 'reduce']

export type Pricer = (s: Sample, token: RegistryName, amount: bigint) => bigint

/** For every token of the dataset, the pool that prices it in the savings asset: a policy pool first. */
export function pricer(ds: Dataset, policy: PolicyVersion): Pricer {
  const savings = policy.savingsAsset
  const policyPools = new Set(policy.buckets.flatMap((b) => b.pools))
  const by = new Map<RegistryName, { k: number; e: RegistryEntry }>()
  const order = ds.pools.map((name, k) => ({ k, e: entry(name, baseRegistry) })).sort((a, b) => Number(policyPools.has(b.e.name)) - Number(policyPools.has(a.e.name)))
  for (const { k, e } of order) {
    const other = e.token0 === savings ? e.token1 : e.token1 === savings ? e.token0 : undefined
    if (other && !by.has(other)) by.set(other, { k, e })
  }
  return (s, token, amount) => {
    if (token === savings) return amount
    if (amount === 0n) return 0n
    const via = by.get(token)
    const ps = via && s.pools[via.k]
    if (!via || !ps) throw new Error(`no pool of the dataset prices ${token} in ${savings} at block ${s.block}`)
    return valueIn(via.e, ps, token, amount, savings)
  }
}

function accountValue(ds: Dataset, s: Sample, w: World, price: Pricer, vaults: readonly VaultNow[] = []): { total: bigint; lp: bigint; lpInRange: bigint } {
  let total = 0n
  let lp = 0n
  let lpInRange = 0n
  for (const [token, amount] of Object.entries(w.balances)) total += price(s, token, amount)
  for (const v of vaults) total += assetsOf(v, w.vaults?.[v.name] ?? 0n)
  for (const p of w.positions) {
    const ps = s.pools[ds.pools.indexOf(p.pool)]
    if (!ps) continue
    const e = entry(p.pool, baseRegistry)
    const a = amountsOf(ps.sqrtPriceX96, p.tickLower, p.tickUpper, p.liquidity)
    const v = price(s, e.token0!, a.amount0 + p.owed0) + price(s, e.token1!, a.amount1 + p.owed1)
    total += v
    lp += v
    if (inRange(ps.tick, p)) lpInRange += v
  }
  return { total, lp, lpInRange }
}

/** Gas of one operation in raw savings units, through the ETH price pool. */
function gasCost(ds: Dataset, s: Sample, kind: OpKind, gas: GasModel, savings: RegistryName): bigint {
  const wei = gas.unitsByKind[kind] * (s.baseFeeWei + gas.priorityFeeWei) + gas.l1FeeWei
  const e = entry(ETH_PRICE_POOL, baseRegistry)
  const ps = s.pools[ds.pools.indexOf(ETH_PRICE_POOL)]!
  if (e.token0 !== savings && e.token1 !== savings) throw new Error(`${ETH_PRICE_POOL} does not price gas in ${savings}`)
  return e.token0 === savings ? token1InToken0(wei, ps.sqrtPriceX96) : token0InToken1(wei, ps.sqrtPriceX96)
}

/** The first entry mix of every bucket, held without providing liquidity: half savings, half the other token of its pool. */
function hodlBasket(ds: Dataset, s: Sample, policy: PolicyVersion, money: bigint): Record<RegistryName, bigint> {
  const savings = policy.savingsAsset
  const total = BigInt(policy.buckets.reduce((n, b) => n + b.preference, 0))
  const held: Record<RegistryName, bigint> = { [savings]: 0n }
  // otto/mamoru#623: a held token is its share of the money from the start; the buckets are of the rest.
  let deposit = money
  if (policy.hold) {
    const e = entry(policy.hold.pool, baseRegistry)
    const part = (money * BigInt(policy.hold.shareBps)) / 10_000n
    const ps = s.pools[ds.pools.indexOf(policy.hold.pool)]!
    held[policy.hold.token] = e.token0 === savings ? token0InToken1(part, ps.sqrtPriceX96) : token1InToken0(part, ps.sqrtPriceX96)
    deposit -= part
  }
  for (const b of policy.buckets) {
    const share = total === 0n ? 0n : (deposit * BigInt(b.preference)) / total
    const name = b.pools[0]
    const ps = name ? s.pools[ds.pools.indexOf(name)] : null
    if (!name || !ps) {
      held[savings]! += share
      continue
    }
    const e = entry(name, baseRegistry)
    const half = share / 2n
    const other = e.token0 === savings ? e.token1! : e.token0!
    held[savings]! += share - half
    held[other] = (held[other] ?? 0n) + (e.token0 === savings ? token0InToken1(half, ps.sqrtPriceX96) : token1InToken0(half, ps.sqrtPriceX96))
  }
  return held
}

function bps(num: bigint, den: bigint): number {
  return den === 0n ? 0 : Number((num * 1_000_000n) / den) / 100
}

function drawdowns(time: number[], value: bigint[]): { maxDrawdownBps: number; worstWeekBps: number } {
  let peak = 0n
  let maxDd = 0
  let worst = 0
  let j = 0
  for (let i = 0; i < value.length; i++) {
    const v = value[i]!
    if (v > peak) peak = v
    maxDd = Math.max(maxDd, bps(peak - v, peak))
    while (time[i]! - time[j + 1 <= i ? j + 1 : j]! >= WEEK && j + 1 <= i) j++
    const base = value[j]!
    if (base > v) worst = Math.max(worst, bps(base - v, base))
  }
  return { maxDrawdownBps: maxDd, worstWeekBps: worst }
}

/**
 * Lab (otto/mamoru#151 T5): the token amounts `p` spends against MamoruActionPolicy's budget — swaps' `amountIn`
 * (enter_swap and harvest's convert leg) and mints' both desired amounts (spec 007 "(c) budgets"). A decrease
 * (rerange, reduce) spends nothing against it.
 */
function budgetSpend(p: Proposal, e: RegistryEntry): { token: RegistryName; amount: bigint }[] {
  if (p.kind === 'enter_swap') return [{ token: p.tokenIn, amount: p.amountIn }]
  if (p.kind === 'enter_mint' || p.kind === 'increase_liquidity') return [{ token: e.token0!, amount: p.amount0Desired }, { token: e.token1!, amount: p.amount1Desired }]
  if (p.kind === 'harvest' && p.convert) return [{ token: p.convert.token, amount: p.convert.amount }]
  return []
}

/** The grant template a proposal runs under (`manage:<tokenId>` is the per-position `manage`), or undefined. */
function templateOf(policy: PolicyVersion, grant: string): GrantTemplate | undefined {
  const perPosition = /^manage:\d+$/.test(grant)
  return policy.session.grants.find((g) => (perPosition ? g.name === 'manage' : grantKey(g) === grant))
}

/** Usage limit of the session a proposal runs under, at the account cap the grants are sized at; null without such a grant. */
function limitOf(policy: PolicyVersion, grant: string, capUsdc: bigint): number | null {
  const t = templateOf(policy, grant)
  return t ? usageLimitFor(t, capUsdc) : null
}

/**
 * What a proposal adds to each cumulative rule of its grant, as the chain counts it (the calldata word): the swap's
 * `amountIn`, the mint's desired amounts. One entry per rule: [rule key, cap name, amount].
 */
function cumulativeSpend(t: GrantTemplate, p: Proposal): [string, string, bigint][] {
  const out: [string, string, bigint][] = []
  for (const [ai, a] of t.actions.entries()) {
    for (const [ri, r] of a.params.entries()) {
      if (typeof r.cumulative !== 'string' || !r.cumulative.startsWith('cap:')) continue
      const v =
        r.field === 'amountIn' ? (p.kind === 'enter_swap' ? p.amountIn : p.kind === 'harvest' ? (p.convert?.amount ?? 0n) : 0n)
        : r.field === 'amount0Desired' && (p.kind === 'enter_mint' || p.kind === 'increase_liquidity') ? p.amount0Desired
        : r.field === 'amount1Desired' && (p.kind === 'enter_mint' || p.kind === 'increase_liquidity') ? p.amount1Desired
        : 0n
      if (v > 0n) out.push([`${ai}:${ri}`, r.cumulative.slice(4), v])
    }
  }
  return out
}

/** The caps an approval signed at sample `s` carries: bps of the account cap, at that sample's prices (#149). */
export function capsAt(policy: PolicyVersion, s: Sample, price: Pricer, capUsdc: bigint): Caps {
  const ONE = 10n ** 24n
  const prices: Record<string, Price> = {}
  for (const f of policy.session.caps) {
    if (f.asset === policy.savingsAsset || prices[f.asset]) continue
    const v = price(s, f.asset, ONE)
    if (v === 0n) throw new Error(`no price for ${f.asset} at block ${s.block}`)
    prices[f.asset] = { num: ONE, den: v }
  }
  return computeCaps(policy, capUsdc, prices)
}

type GrantTally = { uses: number; peak: number; peakSpentBps: number | null }

function sessionUses(policy: PolicyVersion, tally: Map<string, GrantTally>, capUsdc: bigint): SessionUse[] {
  // Code-unit order, the same on every machine: the list goes into the result hash.
  return [...tally.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([grant, t]) => {
      const limit = limitOf(policy, grant, capUsdc)
      return { grant, limit, uses: t.uses, peakPerWindow: t.peak, peakSpentBps: t.peakSpentBps, exhausted: (limit !== null && t.peak > limit) || (t.peakSpentBps ?? 0) > 10_000 }
    })
}

/**
 * Replays a dataset through the production `decide`. Each sample: positions earn the fees of the interval, the
 * engine reviews the account as it would have on chain, and at most one proposal is executed at that sample's price.
 */
export function runBacktest(ds: Dataset, policy: PolicyVersion, config: SimConfig): RunResult {
  const from = config.from ?? 0
  const to = config.to ?? ds.samples.length - 1
  if (ds.samples.length === 0 || from < 0 || to >= ds.samples.length || from > to) throw new Error(`empty window ${from}..${to} over ${ds.samples.length} samples`)
  for (const name of new Set([...policy.buckets.flatMap((b) => b.pools), ...(policy.hold ? [policy.hold.pool] : [])])) if (!ds.pools.includes(name)) throw new Error(`the dataset has no ${name}, a pool of ${policy.policyId}`)
  const every = Math.max(1, config.reviewEvery ?? 1)
  const gas: GasModel = { ...DEFAULT_GAS, ...config.gas, unitsByKind: { ...DEFAULT_GAS.unitsByKind, ...config.gas?.unitsByKind } }
  const savings = policy.savingsAsset
  const price = pricer(ds, policy)
  const replay = config.replay
  // otto/mamoru#623: to the unit, as the pool settles them, for the policies production runs. The others keep the results they have.
  const exact = replay !== undefined || isLive(policy.policyId)
  const w: World = replay ? structuredClone(replay.seed) : newWorld(savings, config.deposit)
  // otto/mamoru#623: vaults, the operator's books and the held layer, only for a policy that has them.
  const vaultNames = vaultsOf(policy)
  if (keepsBooks(policy)) w.books ??= newBooks()
  if (policy.hold) w.hold ??= newHold()
  const series = { time: [] as number[], value: [] as bigint[], hodl: [] as bigint[] }
  const ops: OpEntry[] = []
  const reasons: Record<string, number> = {}
  let depthWaits = 0
  let idleSum = 0
  let idleSamples = 0
  const tally = new Map<string, GrantTally>()
  const count = Object.fromEntries(KINDS.map((k) => [k, 0])) as Record<OpKind, number>
  let gasSpent = 0n
  let deposited = config.deposit
  let fees = 0n
  let discarded = 0
  let refused = 0
  const enforce = (config.sessions ?? 'enforce') === 'enforce'
  const renewal = config.sessionRenewal ?? 'renewed'
  const capUsdc = config.capUsdc ?? config.deposit
  const refresh = renewal === 'renewed' ? config.usageRefresh : undefined
  let rangeSum = 0
  let rangeSamples = 0
  const stablesPool = policy.buckets.find((b) => b.id === 'stables')?.pools[0]
  const stablesK = stablesPool ? ds.pools.indexOf(stablesPool) : -1
  // Volatile buckets: their pool, and the sign that turns its tick into the volatile token's price (an up tick).
  const staged = policy.buckets.filter((b) => b.id !== 'stables' && b.pools[0]).map((b) => {
    const e = entry(b.pools[0]!, baseRegistry)
    return { bucket: b.id, k: ds.pools.indexOf(b.pools[0]!), sign: e.token0 === savings ? -1 : 1, highs: [] as { time: number; up: number }[] }
  })

  // A sample that lacks a pool the policy needs, or the pool that prices gas, is a gap: the run steps over it.
  const needed = [...new Set([...policy.buckets.flatMap((b) => b.pools), ...(policy.hold ? [policy.hold.pool] : []), ETH_PRICE_POOL])].map((name) => ds.pools.indexOf(name))
  const usable = (s: Sample) => needed.every((k) => k >= 0 && s.pools[k])
  const first = ds.samples.slice(from, to + 1).find(usable)
  if (!first) throw new Error(`no sample of the window has every pool of ${policy.policyId} and ${ETH_PRICE_POOL}`)
  const hodl = hodlBasket(ds, first, policy, config.deposit)
  const limits = policy.hold ? holdLimits(policy, capUsdc) : undefined
  let prevIndex = -1
  // One session window: what the grants have used since the approval that opened it (#149).
  let winStart = first.time
  let caps = capsAt(policy, first, price, capUsdc)
  let usedIn = new Map<string, number>()
  let spentIn = new Map<string, bigint>()
  let refreshAt: number | null = null
  let usageRefreshes = 0
  const openWindow = (s: Sample, at: number) => {
    winStart = at
    caps = capsAt(policy, s, price, capUsdc)
    usedIn = new Map()
    spentIn = new Map()
    refreshAt = null
  }
  const topUps = [...(config.topUps ?? [])].sort((a, b) => a.at - b.at)
  let nextTopUp = 0
  let gaps = 0
  // Lab (otto/mamoru#178): the harvest arm, when one is set. Absent, the run is the one of before, hash included.
  const lab: HarvestLedger | null = config.harvest ? newLedger(config.harvest) : null
  // Lab (#413): a vault sink grows its savings with the vault's share price, which must cover the whole window.
  const vaultPrice = (t: number) => {
    const p = priceAt(config.vaultPrices ?? [], t)
    if (p === null) throw new Error(`no vault share price at ${t}: a vault sink needs SimConfig.vaultPrices over the window`)
    return p
  }
  if (lab && sinkOf(lab.arm)) vaultPrice(first.time)
  const engineOrderUsed = lab !== null && lab.arm.kind !== 'live' && config.labHarvestOrder === 'engine'
  let minValue: bigint | null = null
  /** The savings side of the harvests the operator had not read yet (`replay.readAt`), and the sample at which it had: in no book until then. */
  let unread: { at: number; amount: bigint }[] = []

  for (let i = from; i <= to; i++) {
    const s = ds.samples[i]!
    if (!usable(s)) {
      gaps++
      continue
    }
    const vaults = vaultsAt(config.vaults, vaultNames, s.time)
    /** Where this sample ends: past it only when its operation landed later (`replay.landAt`). */
    let upTo = i
    if (prevIndex >= 0) {
      const prev = ds.samples[prevIndex]!
      let stableFees = 0n
      let stableValue = 0n
      // Lab (#413) switch arm: each pool's fees and position value over the interval, for its trailing APR.
      const byPool = lab?.arm.kind === 'switch' ? new Map<RegistryName, { fees: bigint; value: bigint }>() : null
      for (const p of w.positions) {
        const k = ds.pools.indexOf(p.pool)
        const a = prev.pools[k]
        const b = s.pools[k]
        if (!a || !b) continue
        const f = accrue(p, a, b, replay !== undefined)
        const e = entry(p.pool, baseRegistry)
        const v = price(s, e.token0!, f.fees0) + price(s, e.token1!, f.fees1)
        fees += v
        if (lab) {
          recordEarned(lab, e, f.fees0, f.fees1, v)
          if (k === stablesK && lab.savings > 0n) {
            const amt = amountsOf(b.sqrtPriceX96, p.tickLower, p.tickUpper, p.liquidity)
            stableFees += v
            stableValue += price(s, e.token0!, amt.amount0) + price(s, e.token1!, amt.amount1)
          }
          if (byPool) {
            const amt = amountsOf(b.sqrtPriceX96, p.tickLower, p.tickUpper, p.liquidity)
            const cur = byPool.get(p.pool) ?? { fees: 0n, value: 0n }
            byPool.set(p.pool, { fees: cur.fees + v, value: cur.value + price(s, e.token0!, amt.amount0) + price(s, e.token1!, amt.amount1) })
          }
        }
      }
      if (byPool && lab) for (const [pool, x] of byPool) recordInterval(lab, pool, s.time, x.fees, x.value, s.time - prev.time)
      if (lab && sinkOf(lab.arm)) accrueVault(lab, vaultPrice(prev.time), vaultPrice(s.time))
      else if (lab) accrueYield(lab, stableFees, stableValue)
    }
    // A deposit due at a sample the run stepped over lands at the next one it replays.
    for (; nextTopUp < topUps.length && topUps[nextTopUp]!.at <= i; nextTopUp++) {
      const t = topUps[nextTopUp]!
      w.balances[savings] = (w.balances[savings] ?? 0n) + t.amount
      deposited += t.amount
      if (w.hold) holdDeposit(w.hold, policy, t.amount)
      // The benchmark receives the same money at the same time, in the same mix.
      for (const [token, amount] of Object.entries(hodlBasket(ds, s, policy, t.amount))) hodl[token] = (hodl[token] ?? 0n) + amount
    }
    const due = replay ? replay.reviewAt.has(i) : series.time.length % every === 0
    // Lab (#101): how long each position has been out of range, and the account's peak, as the engine would track them.
    // The engine sees it at its reviews only (#623).
    if (policy.range.lazy && (!replay || due)) for (const p of w.positions) {
      const ps = s.pools[ds.pools.indexOf(p.pool)]
      if (!ps) continue
      if (inRange(ps.tick, p) || (replay && p.liquidity === 0n)) p.outSince = null
      else p.outSince ??= s.time
    }
    if (policy.cppi) {
      const v = accountValue(ds, s, w, price, vaults).total
      if (w.peakValue === undefined || v > w.peakValue) w.peakValue = v
    }
    // Lab (#101 round 3): the depeg guard and the staged exits step at every sample, from the TWAP, as the engine would.
    const tw = policy.execution.twapWindowSeconds
    if (policy.depegGuard && stablesK >= 0) {
      const dev = s.pools[stablesK] ? pegDeviationBps(twapTick(ds, stablesK, i, tw)) : null
      w.peg = pegStep(w.peg ?? PEG_CLEAR, s.time, dev, policy.depegGuard)
      w.pegDeviationBps = dev
    }
    if (policy.stagedExit) for (const st of staged) {
      if (!s.pools[st.k]) continue
      const up = st.sign * twapTick(ds, st.k, i, tw)
      // Rolling 7-day high of the up tick: a deque of decreasing values.
      while (st.highs.length && s.time - st.highs[0]!.time > 7 * 86_400) st.highs.shift()
      while (st.highs.length && st.highs.at(-1)!.up <= up) st.highs.pop()
      st.highs.push({ time: s.time, up })
      const ema = emaTickOf(ds, st.k, i, tw)
      w.stages ??= {}
      w.stages[st.bucket] = stageStep(w.stages[st.bucket], { now: s.time, price: up, high7d: st.highs[0]!.up, ema: ema === null ? null : st.sign * ema }, policy.stagedExit)
    }
    // Lab (#178): a harvest arm's own harvest takes the review's one operation; `decide` then waits for the next.
    for (const h of unread) if (h.at <= i) w.books!.savings.pending += h.amount
    unread = unread.filter((h) => h.at > i)
    const obs = due ? observe(ds, i, w, policy, gas.priorityFeeWei, { vaults, ...(limits ? { holdLimits: limits } : {}) }) : null
    if (obs && unread.length) delete obs.harvested
    if (obs) replay?.onReview?.(i, structuredClone(obs))
    if (obs && lab) driftStep(lab, obs, policy)
    // Under a Lab arm the engine's own harvest is off: a position it would harvest is shown to it without its fees, so
    // the review goes on to what it would propose next. Re-ranges and reduces still collect, as they do on chain.
    const masked = (o: Observation) => {
      let d = decide(o, policy)
      while (lab && lab.arm.kind !== 'live' && d.proposal?.kind === 'harvest') {
        const id = d.proposal.tokenId
        o.positions = o.positions.map((p) => (p.tokenId === id ? { ...p, collectable0: 0n, collectable1: 0n } : p))
        d = decide(o, policy)
      }
      return d
    }
    // #413 `engine` order: `decide` first; its re-range keeps the place it has ahead of harvests in the engine (a merge
    // is a re-range too: `mergeOf` proposes kind 'rerange', why 'merge'). As in the engine, one review makes one
    // proposal, so on that review no harvest follows; the arm's harvest takes the harvest slot of the next review that
    // has no re-range. A vault deposit of savings waits for a review where `decide` proposes nothing.
    const engineOrder = engineOrderUsed
    const pre = obs && engineOrder ? masked(obs) : null
    // Ahead of harvests in the engine: the depeg exit, then re-ranges and merges. The exit is `decide`'s own proposal
    // whenever its depeg guard has tripped, so on such a review the arm waits too. (Releases and chain exits, also ahead,
    // need intents or a remote bucket the backtest never has.)
    const ahead = pre !== null && (pre.proposal?.kind === 'rerange' || (pre.proposal !== null && depeggedPool(obs!, policy) !== null && depegExitOf(obs!, policy, depeggedPool(obs!, policy)!) !== null))
    const labOps = obs && lab && !ahead ? labHarvest(lab, w, ds, s, savings, policy.execution.slippageBps, (kind) => gasCost(ds, s, kind, gas, savings), !engineOrder || pre?.proposal === null) : null
    if (labOps) {
      reasons.LAB_HARVEST = (reasons.LAB_HARVEST ?? 0) + 1
      for (const o of labOps) {
        ops.push({ i, block: s.block, time: s.time, kind: o.kind, pool: o.pool, grant: o.grant, code: o.kind === 'harvest' ? 'DECIDE_HARVEST' : o.kind === 'enter_swap' ? 'DECIDE_CONVERT' : 'DECIDE_ENTER', reason: 'DECIDE_HARVEST', trail: [], ok: true, gasCost: o.gasCost, feesValue: o.feesValue })
        gasSpent += o.gasCost
        // A vault deposit (#413) is not one of the pool kinds counted for `decide`'s runs.
        count[o.kind] = (count[o.kind] ?? 0) + 1
      }
    } else if (obs) {
      const d = pre ?? masked(obs)
      reasons[d.reason] = (reasons[d.reason] ?? 0) + 1
      // otto/mamoru#127: how often a bucket waited for depth, and how much savings sat idle at each review.
      if (d.waiting?.some((w) => w.code === 'DECIDE_WAIT_DEPTH')) depthWaits++
      const idleNow = w.balances[savings] ?? 0n
      const totalNow = accountValue(ds, s, w, price, vaults).total
      if (totalNow > 0n) {
        idleSum += Number((idleNow * 10_000n) / totalNow)
        idleSamples++
      }
      const p: Proposal | null = d.proposal
      // Sessions are renewed every `validitySeconds`, and with `usageRefresh` also once the app offers it for usage;
      // inside one window a grant has `usageLimit` uses and each cumulative rule its cap.
      if (refreshAt !== null && s.time >= refreshAt) {
        openWindow(s, s.time)
        usageRefreshes++
      } else if (renewal === 'renewed' && s.time - winStart >= policy.session.validitySeconds) {
        let at = winStart
        while (s.time - at >= policy.session.validitySeconds) at += policy.session.validitySeconds
        openWindow(s, at)
      }
      const t = p ? templateOf(policy, p.grant) : undefined
      const limit = t ? usageLimitFor(t, capUsdc) : null
      const used = p ? (usedIn.get(p.grant) ?? 0) : 0
      const spend = p && t ? cumulativeSpend(t, p) : []
      const overCap = spend.some(([k, cap, v]) => (spentIn.get(`${p!.grant}|${k}`) ?? 0n) + v > (caps[cap] ?? 0n))
      if (p && replay?.refuseAt?.has(i)) {
        refused++
        reasons.NOT_LANDED = (reasons.NOT_LANDED ?? 0) + 1
      } else if (p && renewal === 'once' && s.time - first.time >= policy.session.validitySeconds) {
        refused++
        reasons.SESSION_EXPIRED = (reasons.SESSION_EXPIRED ?? 0) + 1
      } else if (p && enforce && limit !== null && used >= limit) {
        refused++
        reasons.SESSION_USAGE_SPENT = (reasons.SESSION_USAGE_SPENT ?? 0) + 1
      } else if (p && enforce && overCap) {
        refused++
        reasons.POLICY_DENIED_CUMULATIVE = (reasons.POLICY_DENIED_CUMULATIVE ?? 0) + 1
      } else if (p) {
        const e = entry(p.pool, baseRegistry)
        // A vault operation names its vault where the others name a pool, and collects no fee.
        upTo = replay?.landAt?.get(i) ?? i
        if (upTo < i || upTo > to) throw new Error(`an operation of sample ${i} cannot land at ${upTo}`)
        for (let k = i + 1; k <= upTo; k++) if (replay!.reviewAt.has(k)) throw new Error(`an operation of sample ${i} lands at ${upTo}, past the review at ${k}`)
        const on = ds.samples[upTo]!
        if (on !== s) for (const x of w.positions) {
          const [a, b] = [s, on].map((y) => y.pools[ds.pools.indexOf(x.pool)])
          if (a && b) accrue(x, a, b, true)
        }
        const ps = on.pools[ds.pools.indexOf(p.pool)] ?? null
        // Lab (#178) compound arm: the compounded share of what a re-range or reduce takes out, booked if it goes through.
        const held = 'tokenId' in p ? w.positions.find((x) => x.tokenId === p.tokenId) : undefined
        const share = (lab?.arm.kind === 'compound' || lab?.arm.kind === 'switch') && held && (p.kind === 'rerange' || p.kind === 'reduce') ? compoundedShare(lab, held, p.kind === 'reduce' ? p.liquidity : held.liquidity, sqrtRatioAtTick(twapTick(ds, ds.pools.indexOf(p.pool), i, policy.execution.twapWindowSeconds)), savings) : null
        const done = apply(w, p, ps, on.time, policy.execution.slippageBps, on === s ? vaults : vaultsAt(config.vaults, vaultNames, on.time), exact)
        const cost = done.ok ? gasCost(ds, s, p.kind, gas, savings) : 0n
        ops.push({
          i, block: s.block, time: s.time, kind: p.kind, pool: p.pool, grant: p.grant, code: d.code, reason: d.reason, trail: d.trail, ok: done.ok,
          ...(done.ok ? { spend: budgetSpend(p, e) } : { detail: done.detail }),
          gasCost: cost,
          feesValue: done.ok && ps ? price(s, e.token0!, done.fees0) + price(s, e.token1!, done.fees1) : 0n,
        })
        if (done.ok) {
          // otto/mamoru#623: an operation settles the fees of its position, and the pool drops what is under a unit.
          if (exact && held) Object.assign(held, { rem0: 0n, rem1: 0n })
          gasSpent += cost
          count[p.kind] = (count[p.kind] ?? 0) + 1
          if (w.books) bookOp(w.books, p, e, done, on.time, savings)
          if (w.books && p.kind === 'harvest' && replay?.readAt?.has(i)) {
            const amount = e.token0 === savings ? done.fees0 : e.token1 === savings ? done.fees1 : 0n
            w.books.savings.pending -= amount
            unread.push({ at: replay.readAt.get(i)!, amount })
          }
          if (w.hold) holdOp(w.hold, p, obs, policy, limits!)
          if (lab && ps && (p.kind === 'harvest' || p.kind === 'rerange' || p.kind === 'reduce')) {
            // Savings arm: the fees a re-range or reduce collected go to the savings layer, not the account (#178).
            // A switch arm (#413) follows the pool's current mode; a compounded share leaves with the position either way.
            const rule = ruleOf(lab, p.pool).kind
            if (rule === 'savings' && p.kind !== 'harvest') divertFees(lab, w, e, ps, done.fees0, done.fees1, savings)
            else recordCollect(lab, e, ps, done.fees0, done.fees1, savings)
            if (rule === 'compound' && p.kind !== 'harvest') keepInKind(lab, e, done.fees0, done.fees1)
            if (p.kind !== 'harvest') share?.commit()
            if (p.kind === 'harvest') {
              const pl = poolLedger(lab, p.pool)
              pl.harvests++
              pl.gas += cost
            }
          }
          const n = used + 1
          usedIn.set(p.grant, n)
          const g = tally.get(p.grant) ?? { uses: 0, peak: 0, peakSpentBps: null }
          g.uses++
          g.peak = Math.max(g.peak, n)
          for (const [k, cap, v] of spend) {
            const key = `${p.grant}|${k}`
            const total = (spentIn.get(key) ?? 0n) + v
            spentIn.set(key, total)
            const c = caps[cap] ?? 0n
            g.peakSpentBps = Math.max(g.peakSpentBps ?? 0, c === 0n ? Number.MAX_SAFE_INTEGER : Number((total * 10_000n) / c))
          }
          tally.set(p.grant, g)
          // The app offers the renewal once a grant has used `atBps` of its limit or of a cumulative cap, as the operator
          // does (usageView); the owner taps `delaySeconds` later.
          const nearCap = spend.some(([k, cap]) => (caps[cap] ?? 0n) > 0n && (spentIn.get(`${p.grant}|${k}`) ?? 0n) * 10_000n >= (caps[cap] ?? 0n) * BigInt(refresh?.atBps ?? 10_000))
          if (refresh && refreshAt === null && ((limit !== null && n * 10_000 >= limit * refresh.atBps) || nearCap)) refreshAt = s.time + refresh.delaySeconds
        } else discarded++
      }
    }
    const v = accountValue(ds, s, w, price, vaults)
    const outside = lab ? heldOutside(lab, s, price) : 0n
    series.time.push(s.time)
    series.value.push(v.total + outside - gasSpent)
    if (minValue === null || v.total + outside - gasSpent < minValue) minValue = v.total + outside - gasSpent
    // Review of #117 P2: never hand out the live SimPosition objects. w.positions' entries are mutated in place as
    // the run continues (fee accrual, outSince, ...); a callback that grabbed a field off one of them — or, worse,
    // assigned to one — would corrupt the simulation's own state and change resultHash from inside a "read-only"
    // hook. A fresh, frozen, data-only snapshot can't do either: it shares no reference with the world, and
    // assigning to it throws (this is strict-mode ESM) instead of silently doing nothing.
    config.onSample?.(
      i,
      s.time,
      Object.freeze(w.positions.map((p) => Object.freeze({ pool: p.pool, tickLower: p.tickLower, tickUpper: p.tickUpper, liquidity: p.liquidity }))),
    )
    series.hodl.push(Object.entries(hodl).reduce((n, [token, amount]) => n + price(s, token, amount), 0n))
    if (v.lp > 0n) {
      rangeSum += bps(v.lpInRange, v.lp)
      rangeSamples++
    }
    prevIndex = i = upTo
  }

  const last = ds.samples[prevIndex]!
  const end = series.value.at(-1)!
  const hodlEnd = series.hodl.at(-1)!
  const metrics: Metrics = {
    days: (last.time - first.time) / 86_400,
    start: deposited,
    end,
    net: end - deposited,
    hodl: hodlEnd,
    vsHodl: end - hodlEnd,
    fees,
    gas: gasSpent,
    operations: count,
    discarded,
    refused,
    timeInRangeBps: rangeSamples === 0 ? 0 : Math.round(rangeSum / rangeSamples),
    ...drawdowns(series.time, series.value),
    returnBps: bps(end - deposited, deposited),
  }
  const sessions = sessionUses(policy, tally, capUsdc)
  const harvest = lab ? harvestReport(lab, w, ds, last, price, minValue!) : undefined
  const pHash = policyHash(policy)
  const facts = { simVersion: SIM_VERSION, datasetId: ds.id, policyHash: pHash, from, to, every, gaps, enforce, renewal, refused, deposit: config.deposit, topUps, gas, end, hodlEnd, fees, gasSpent, ops: ops.map(({ trail: _t, ...o }) => o), reasons, sessions, ...(config.capUsdc === undefined ? {} : { capUsdc }), ...(refresh ? { refresh, usageRefreshes } : {}), ...(harvest ? { harvestArm: config.harvest, harvest } : {}), ...(lab && sinkOf(lab.arm) ? { vaultPrices: config.vaultPrices } : {}), ...(engineOrderUsed ? { labHarvestOrder: 'engine' } : {}), ...(replay ? { seed: replay.seed, reviewAt: [...replay.reviewAt], refuseAt: [...(replay.refuseAt ?? [])], ...(replay.readAt ? { readAt: [...replay.readAt] } : {}), ...(replay.landAt ? { landAt: [...replay.landAt] } : {}) } : {}), ...(vaultNames.length ? { vaults: Object.fromEntries(vaultNames.map((v) => [v, config.vaults![v]])) } : {}) }
  return {
    simVersion: SIM_VERSION,
    datasetId: ds.id,
    policyId: policy.policyId,
    policyHash: pHash,
    window: { fromBlock: first.block, toBlock: last.block, fromTime: first.time, toTime: last.time, samples: series.time.length, gaps },
    series,
    ops,
    reasons,
    sessions,
    usageRefreshes,
    metrics,
    capacity: { depthWaits, idleBps: idleSamples === 0 ? 0 : Math.round(idleSum / idleSamples) },
    ...(harvest ? { harvest } : {}),
    resultHash: keccak256(stringToHex(canonicalJson(facts))) as Hex,
  }
}
