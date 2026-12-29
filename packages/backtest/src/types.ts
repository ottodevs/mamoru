import type { Hex, ReasonCode } from '@mamoru/domain'
import type { GateStep, Observation, Proposal } from '@mamoru/decide'
import type { RegistryName } from '@mamoru/registry'
import type { HarvestArm, HarvestReport } from './harvest.ts'
import type { VaultMarkets } from './vaults.ts'
import type { World } from './world.ts'

/** One pool at one block: what `pool_snapshots` stores. */
export type PoolSample = {
  sqrtPriceX96: bigint
  tick: number
  liquidity: bigint
  feeGrowthGlobal0X128: bigint
  feeGrowthGlobal1X128: bigint
  /** Null when the pool oracle could not answer; the TWAP then falls back to the tick. */
  tickCumulative: bigint | null
  /** otto/mamoru#623: the mean tick over `seconds` as the live engine read it at this block. It stands before the one of the samples. */
  twap?: { tick: number; seconds: number }
  /** otto/mamoru#623: the fee growth outside each initialized tick that was read at this block. With both ends of a range at two samples, what it earned between them is exact. */
  outside?: Readonly<Record<number, readonly [bigint, bigint]>>
}

/** Every pool of the dataset at one block. `pools[i]` belongs to `Dataset.pools[i]`; null when that pool was not read. */
export type Sample = { block: number; hash: Hex; time: number; baseFeeWei: bigint; pools: (PoolSample | null)[] }

/** Chain history a run replays. `id` is the hash of everything else, so a result names exactly the data it used. */
export type Dataset = { id: Hex; chainId: number; pools: RegistryName[]; samples: Sample[] }

export type OpKind = Proposal['kind']

/**
 * What an executed operation costs. `decide` prices a harvest with the userOp gas budget, as the live engine does;
 * the account is charged these units instead.
 */
export type GasModel = { unitsByKind: Record<OpKind, bigint>; priorityFeeWei: bigint; l1FeeWei: bigint }

export type SimConfig = {
  /** Savings asset deposited at the first sample, raw units. */
  deposit: bigint
  /** `decide` runs every this many samples. Default 1. */
  reviewEvery?: number
  gas?: Partial<GasModel>
  /**
   * `enforce` (default): an operation whose grant has no uses left in its session window is refused, as the chain
   * would refuse it. `report`: every operation runs and the overuse is only reported.
   */
  sessions?: 'enforce' | 'report'
  /**
   * `renewed` (default): the owner renews every session when it lapses, so each `validitySeconds` window starts with
   * all its uses. `once`: nobody renews; after the first window every operation is refused, as on an account whose
   * owner never comes back. Either way the run assumes every grant of the policy was enabled at activation.
   */
  sessionRenewal?: 'renewed' | 'once'
  /**
   * otto/mamoru#149: the owner renews as soon as the app offers it for usage: once any grant has used `atBps` of its
   * limit, `delaySeconds` later (the tap), every grant starts a fresh window with all its uses and totals. Absent: only
   * the validity lapse renews (`sessionRenewal`).
   */
  usageRefresh?: { atBps: number; delaySeconds: number }
  /** Account cap the grants are sized at, raw savings units: usage tiers and cumulative caps. Default: `deposit`. */
  capUsdc?: bigint
  /** Later deposits of the savings asset: `at` is a sample index, the amount lands before that sample's review. */
  topUps?: { at: number; amount: bigint }[]
  /**
   * Lab (otto/mamoru#178): the harvest arm. `live` only measures what `decide` does; `savings` (A·k) and `compound` (B)
   * turn the engine's own harvest off and harvest by their rule (`harvest.ts`). Absent: nothing is measured and the
   * result hash is the one of before. Present, the arm and its report are part of the hash.
   */
  harvest?: HarvestArm
  /**
   * Lab (otto/mamoru#413): the Stable vault's share price (assets per share, by Unix time) a harvest arm with a vault sink
   * grows its savings with, geometric between readings. Required by such an arm; part of the hash when given.
   */
  vaultPrices?: readonly { time: number; price: number }[]
  /**
   * Lab (#413): where a harvest arm's own operation sits in a review. `first` (default, #178): before `decide`, which then
   * waits for the next review. `engine`: as the engine orders them: `decide`'s re-range or merge first, then the arm's
   * harvest (the harvest slot), then `decide`'s other proposals; a vault deposit of savings only on a review where
   * `decide` proposes nothing.
   */
  labHarvestOrder?: 'first' | 'engine'
  /**
   * otto/mamoru#623: every vault a bucket of the policy names, over the window: its share price, and its limits when known.
   * A run whose policy has a vault and no price for it at some sample throws. Part of the hash when the policy has one.
   */
  vaults?: VaultMarkets
  /**
   * otto/mamoru#623, the replay of a recorded account (`lab:parity`): the state it starts from instead of `deposit` in
   * savings (which then says what that state is worth), the samples it was reviewed at instead of `reviewEvery`, and those
   * whose operation did not land, which the run does not execute either. `readAt`: for a harvest at a sample, the first one
   * at which the operator knew of it (otto/mamoru#626: until then its books are without it). `landAt`: for an operation
   * decided at a sample, the later one on whose state it executes; no review may lie between. Part of the hash when given.
   * `onReview`: a copy of what `decide` is given at each review.
   */
  replay?: { seed: World; reviewAt: ReadonlySet<number>; refuseAt?: ReadonlySet<number>; readAt?: ReadonlyMap<number, number>; landAt?: ReadonlyMap<number, number>; onReview?: (i: number, obs: Observation) => void }
  /** First and last sample to replay, inclusive. Default: the whole dataset. */
  from?: number
  to?: number
  /**
   * otto/mamoru#199 (spec 008 B-02, the Lab bench): called after every recorded sample with the world's open
   * positions at that sample, read-only — a fresh, frozen snapshot (review of #117 P2), never the world's own
   * objects: every field is `readonly` here and actually frozen at the call site, so a callback can neither read a
   * live reference it could later corrupt nor assign through this one. Used to chart the active range band per
   * pool; it reads no state the facts object below does not already fold in, so it never changes `resultHash`.
   */
  onSample?: (
    i: number,
    time: number,
    positions: readonly { readonly pool: RegistryName; readonly tickLower: number; readonly tickUpper: number; readonly liquidity: bigint }[],
  ) => void
}

export type OpEntry = {
  /** Sample index and its block. */
  i: number
  block: number
  time: number
  kind: OpKind
  pool: RegistryName
  grant: string
  code: string
  reason: ReasonCode
  trail: GateStep[]
  /** False when the operation could not be built (a mint with a zero side, for instance). */
  ok: boolean
  detail?: string
  /** Gas of this operation in raw savings units. */
  gasCost: bigint
  /** Fees taken out of the position by this operation, in raw savings units. */
  feesValue: bigint
  /**
   * Lab (otto/mamoru#151 T5): the token amounts this op would spend against MamoruActionPolicy's budget (swaps'
   * `amountIn`, mints' `amount0Desired`/`amount1Desired`, both of harvest's convert leg) — spec 007 "(c) budgets":
   * "token0 and token1 spent by swaps (amountIn) and mints (amountDesired)". Present only on an executed op (`ok`)
   * of kind `enter_swap`, `enter_mint`, or `harvest` with a convert leg; a decrease spends nothing against it.
   */
  spend?: { token: RegistryName; amount: bigint }[]
}

/**
 * `peakSpentBps`: the largest share of a cumulative cap (enter totals) one window used, basis points; null for a grant
 * with none. A grant is `exhausted` when report mode ran it past its usage limit or past a cumulative cap.
 */
export type SessionUse = { grant: string; limit: number | null; uses: number; peakPerWindow: number; peakSpentBps: number | null; exhausted: boolean }

export type Metrics = {
  days: number
  /** Everything deposited over the run, raw savings units. */
  start: bigint
  end: bigint
  /** Value net of gas, minus the deposits. */
  net: bigint
  /** Holding the first entry mix of every bucket without providing liquidity. */
  hodl: bigint
  vsHodl: bigint
  /** Fees accrued by all positions, collected or not. */
  fees: bigint
  gas: bigint
  operations: Record<OpKind, number>
  discarded: number
  /** Operations refused because their grant had no uses left in the session window. */
  refused: number
  /** Share of position value in range, averaged over the samples with a position. Basis points. */
  timeInRangeBps: number
  maxDrawdownBps: number
  worstWeekBps: number
  /** Net return over the window, not annualized. Basis points of the deposit. */
  returnBps: number
}

export type RunResult = {
  simVersion: string
  datasetId: Hex
  policyId: string
  policyHash: Hex
  /** `gaps`: samples stepped over because a pool the policy needs was not read at that block. */
  window: { fromBlock: number; toBlock: number; fromTime: number; toTime: number; samples: number; gaps: number }
  /** One point per sample, raw savings units. `value` is net of gas. */
  series: { time: number[]; value: bigint[]; hodl: bigint[] }
  ops: OpEntry[]
  /** How many reviews ended in each reason code. */
  reasons: Record<string, number>
  sessions: SessionUse[]
  /** #149: renewals the owner made for usage (`usageRefresh`), on top of the validity lapses. */
  usageRefreshes: number
  metrics: Metrics
  /**
   * otto/mamoru#127, outside the result hash: reviews where a bucket waited for pool depth, and the average share of
   * the account held as idle savings over the reviews (basis points).
   */
  capacity: { depthWaits: number; idleBps: number }
  /** Lab (#178): what the harvest arm did, when the run had one. */
  harvest?: HarvestReport
  /** Hash of the integer facts above. Same dataset, policy and simulator version give the same hash on any machine. */
  resultHash: Hex
}
