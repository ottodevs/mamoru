import { keccak256, stringToHex, type Hex } from 'viem'
import type { ReasonCode } from '@mamoru/domain'
import { grantKeyFor, hasManageAny, policyHash, type PolicyVersion } from '@mamoru/policy'
import { allocate, DEFAULT_MIN_ENTRY, type Waiting } from './allocate/index.ts'
import { enterBucket, safeSavings } from './enter/index.ts'
import { ehgBridge, ehgPreliminary, purgaIdentity, registryOf } from './gates/index.ts'
import { fallFreezeOf } from './guard/index.ts'
import { pausedBuckets } from './guard/pause.ts'
import { depeggedPool, depegExitOf } from './guard/depeg.ts'
import { estimateFees, harvestOf, harvestSaleOf, principalObs } from './harvest/index.ts'
import { bucketObs, savingsSweepOf } from './savings/index.ts'
import { holdEmptied, holdReserved, holdSeen, holdStepOf, outsideHold, type HoldStep } from './hold/index.ts'
import { exposureOf, weightedPolicy } from './rebalance/weights.ts'
import { stopSaleOf } from './rebalance/stop-sale.ts'
import { isVolatile, stopUnread } from './rebalance/stop.ts'
import { releaseOf } from './release/index.ts'
import { CHAIN_EXIT_IMPACT_BPS, chainExitStep } from './guard/chain-exit.ts'
import { depthOf } from './depth/index.ts'
import { anyKey, convertKey, idleConvertOf, isManaged, mergeOf, ratioConvertOf, reduceOf, rerangeOf } from './rerange/index.ts'
import type { Decision, EnterSwapProposal, GateStep, GuardNote, Observation, Proposal, RerangeProposal, ShadowNote, ShadowRisk, VaultRedeemProposal } from './types.ts'
import { capRoomOf, withinCap } from './cap.ts'
import { fitOpRoom } from './op-room.ts'
import { inSavings, opCostInSavings } from './value.ts'
import { poolStatsShadowRisk } from './shadow-pool-stats.ts'
import { poolDepthShadowRisk } from './shadow-pool-depth.ts'

export type * from './types.ts'
export { capRoomOf, placedOf, withinCap } from './cap.ts'
export { estimateFees, harvestSaleOf, principalObs, reinvestFits, reinvestRoomOf, HARVEST_SALE_AGE_SECONDS, REINVEST_RESERVE_BPS } from './harvest/index.ts'
export { bucketObs, savingsPending, savingsSweepOf, sweepFloorOf, SWEEP_FLOOR_BPS } from './savings/index.ts'
export { holdBacking, holdFloorOf, holdOpeningOf, holdReserved, type HoldOpening } from './hold/index.ts'
export { safeSavings } from './enter/index.ts'
export { amountsForLiquidity, bucketVaults, inSavings, poolTvlInSavings, vaultValue, volatileOf } from './value.ts'
export { PACKAGING_STABLES_DAY_PCT, PACKAGING_TVL_DROP_PCT, PACKAGING_VOLUME_RULES, poolStatsShadowRisk } from './shadow-pool-stats.ts'
export { eelOf, impactAt, PACKAGING_EEL_CAP_USD, PACKAGING_EEL_RULES, poolDepthShadowRisk } from './shadow-pool-depth.ts'
export { fallBpsOf, fallFreezeOf, marketOf, type CumulativePoint } from './guard/index.ts'
export { belowShareOf, edgeBpsOf, meanTickAt, rangeFor, realizedVolOf, regimeOf, skewedRange, spiking, volWidthTicks, widenEarly, widthFor, type Regime } from './geometry/index.ts'
export { allocate, reusablePosition, vaultFloorOf, DEFAULT_INCREASE_TOLERANCE_BPS, DEFAULT_MIN_ENTRY, RETURN_DWELL_SECONDS, RETURN_IDLE_BPS, widthOf, type Allocation, type BucketValue, type Waiting } from './allocate/index.ts'
export { depthOf, twapFloor, type Depth } from './depth/index.ts'
export { MAX_FEE_APR_BPS, outOfRangeSinceOf, rerangeWorth, RERANGE_OPS, withOutOfRangeSince, type RerangeWorth } from './rebalance/lazy.ts'
export { weightTargets } from './rebalance/weights.ts'
export { isVolatile, movedHigh, stopActs, stopHeldAt, stopHighAt, stopLimitAt, stopPricesOf, stopShareOf, stopStep, STOP_STEP_BPS, stopUnread, stopValueOf, stopWorthAt, type StopPrices, type StopRead, type StopState, type StopValue } from './rebalance/stop.ts'
export { depegExitOf, depeggedPool, pegDeviationBps, pegStep, PEG_CLEAR, type PegState } from './guard/depeg.ts'
export { fallFromBps, stageStep, thirdsOut, type StageInput, type StageState } from './rebalance/staged.ts'
export { amountsOf, bucketValues, mergeOf, MERGES_PER_DAY, positionValue, rerangeOf, reduceOf, vaultRedeemOf, EDGE_BPS, DRIFT_BPS } from './rerange/index.ts'

/** Lab (#101 round 3): drift band of a bucket under a staged exit, so the risk bucket's third (3.3 points) is reduced. */
const STAGED_DRIFT_BPS = 100

const PROPOSAL_CODE = {
  enter_swap: 'DECIDE_ENTER',
  enter_mint: 'DECIDE_ENTER',
  increase_liquidity: 'DECIDE_ENTER',
  harvest: 'DECIDE_HARVEST',
  rerange: 'DECIDE_RANGE_ADJUST',
  reduce: 'STRATEGY_PREFERENCE_DEVIATION',
  bridge_out: 'DECIDE_BRIDGE_OUT',
  vault_deposit: 'DECIDE_ENTER',
  vault_redeem: 'STRATEGY_PREFERENCE_DEVIATION',
} as const

/** Deterministic JSON: sorted keys, bigints as decimal strings. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_k, v) => {
    if (typeof v === 'bigint') return v.toString()
    if (v && typeof v === 'object' && !Array.isArray(v)) return Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]]))
    return v
  })
}

/**
 * otto/mamoru#552: `sale` cut to what its pool takes now at the depth sizing's impact, or the chain exit's 30 bps where
 * the settings carry no depth sizing (`depthOf` sellRoom, as `chainExitStep`): the token of a whole bucket is never
 * offered in one swap, which the engine's impact gate would refuse review after review. `held`: the pool's TWAP
 * liquidity was not read, or the slice it takes is not worth its gas; the sale waits and says so
 * (DECIDE_WAIT_DEPTH on its bucket), it is never sold blind.
 */
function exposureSlice(obs: Observation, policy: PolicyVersion, sale: EnterSwapProposal | null): { sale: EnterSwapProposal | null; held: string | null } {
  if (!sale || sale.tokenOut !== policy.savingsAsset) return { sale, held: null }
  const pool = obs.pools.find((x) => x.name === sale.pool)
  if (!pool) return { sale, held: null }
  const impact = policy.depth?.maxImpactBpsByPool?.[pool.name] ?? policy.depth?.maxImpactBps ?? CHAIN_EXIT_IMPACT_BPS
  const room = depthOf(obs, { ...policy, depth: { maxImpactBps: impact, maxShareBps: 10_000 } }, pool, policy.range.widthTicksByPool?.[pool.name] ?? policy.range.widthTicks)?.sellRoom ?? 0n
  if (sale.amountIn <= room) return { sale, held: null }
  const floor = opCostInSavings(obs, policy.savingsAsset) * BigInt(policy.harvest.costFactorBps)
  if (inSavings(pool, sale.tokenIn, room, policy.savingsAsset) * 10_000n <= floor) return { sale: null, held: pool.name }
  return { sale: { ...sale, amountIn: room }, held: null }
}

function hashOf(value: unknown): Hex {
  return keccak256(stringToHex(canonicalJson(value)))
}

function inRange(tick: number, lower: number, upper: number): boolean {
  return tick >= lower && tick < upper
}

/**
 * FR-DEC-001: pure and deterministic. The same observation and policy give
 * the same decision, codes and trail, byte for byte.
 */
export function decide(observed: Observation, given: PolicyVersion): Decision {
  // otto/mamoru#618 (spec 020 HB-04): under a policy with `hold`, every step but the hold one, the cap and a chain exit reads
  // the account without the held token and the USDC reserved for its buy. Without it, `obs` is the observation itself.
  const seen = holdSeen(observed, given)
  const obs = outsideHold(seen, given)
  // otto/mamoru#212, #353: the cap limits only the new savings an entry places. Under target weights allocate takes the
  // room and reads everything else (total, targets, sales, returns) from the observation as it is; the fixed-weight
  // entries size from `entryObs`. Re-range, harvest, reduce, merges and idle sales read the observation as it is.
  // otto/mamoru#107 (spec 012 HRV-R1): entries and idle sales see the Safe without its harvested volatile, which only
  // the harvest sale takes. Without `obs.harvested`, `held` is `obs` itself.
  // otto/mamoru#413 (spec 012 SAV-R4): every bucket decision also sees the account without its savings layer (pending
  // savings and savings shares), so the targets are computed on bucket principal only. The cap still counts savings
  // as placed: they never add room for new money. Without `obs.savings`, `held` is `principal`.
  const principal = principalObs(obs)
  const held = bucketObs(principal, given)
  const entryObs = withinCap(held, given)
  const room = roomBeside(capRoomOf(given.hold ? principalObs(seen) : principal, given), given.hold ? holdReserved(seen, given) : 0n)
  // Lab (#101 experiment 6): every step reads the scaled preferences; the decision still names the policy as given.
  // otto/mamoru#413 (review of #392, P1): Lab weight scaling reads the bucket books too, so savings never move a weight.
  const weighted = weightedPolicy(bucketObs(obs, given), given)
  const policy: PolicyVersion = weighted ?? given
  // otto/mamoru#552, #617: the share of the volatile weight in force where the weights were scaled, or null for none.
  const exposure = weighted ? exposureOf(given) : null
  const observationCodes: ReasonCode[] = ['OBS_OK']
  const unsafeDeposit = obs.deposits.some((d) => !d.safe)
  if (obs.deposits.some((d) => d.safe)) observationCodes.push('OBS_DEPOSIT_DETECTED')
  if (unsafeDeposit) observationCodes.push('OBS_DEPOSIT_UNSAFE')

  const trail: GateStep[] = [{ gate: 'observation', verdict: 'GO', reason: 'OBS_OK' }]
  const shadow: ShadowNote[] = []
  const buckets: Decision['buckets'] = []
  const positions: Decision['positions'] = []
  const policyPools = new Set(policy.buckets.flatMap((b) => b.pools))
  // Lab (#101 round 3): the stables pool while the depeg guard is tripped, and the buckets under a staged exit.
  const depegged = depeggedPool(obs, policy)
  const labGuards: NonNullable<Decision['labGuards']> = []
  if (depegged) labGuards.push({ bucket: 'stables', code: 'RISK_DEPEG_PAIRED', value: obs.guard?.peg?.deviationBps ?? 0 })
  const stagedDrift: Partial<Record<string, number>> = {}
  if (policy.stagedExit) for (const b of policy.buckets) {
    const out = obs.guard?.stages?.[b.id] ?? 0
    if (out <= 0) continue
    labGuards.push({ bucket: b.id, code: 'RISK_STAGED_EXIT', value: out })
    stagedDrift[b.id] = STAGED_DRIFT_BPS
  }
  // otto/mamoru#552: a pool bucket the exposure leaves with no weight is emptied whatever its size (the usual 5-point
  // band would leave a 25 % bucket's last fifth where it is, re-ranged by nobody). That is every pool bucket at 0, and
  // also one a share of a few basis points rounds down to nothing. Any other share moves a bucket only past the usual
  // band, as a change of weights always has. Only where the weights were scaled: a policy `weightTargets` leaves alone
  // is left alone here.
  const emptied = new Set<string>()
  // otto/mamoru#617: under the `vault` strategy also one the signed policy already had at 0 (v7's USDC/cbBTC), which the
  // band would leave for ever. The one held until the account opts in to its exit (USDC/USDT) stays held (`reduceOf`).
  if (exposure !== null) for (const b of given.buckets) {
    // By the exposure alone: a bucket another rule of the Lab brings to 0 (a CPPI floor, a staged exit) keeps that rule's band.
    if (b.id === 'stables' || !b.pools[0]) continue
    if (given.strategy === 'vault' || (b.preference > 0 && Math.floor((b.preference * exposure) / 10_000) === 0)) emptied.add(b.id)
  }

  // otto/mamoru#553 (spec 023 SP-07): the stop cannot tell where it stands: the last step below proposes nothing but the way out.
  const unread = stopUnread(obs, given)
  // SP-05: the pools are over what the stop lets them hold. Only its own step sells what it cuts then (`stopSaleOf`): the
  // ordinary ones would sell whole the token it holds for a pool too thin to take it.
  const selling = !unread && given.stop !== undefined && obs.stop?.selling === true
  const cutPools = selling ? policy.buckets.filter(isVolatile).flatMap((b) => b.pools) : []

  // otto/mamoru#618 (HB-05): a policy with `hold` leaves every pool it names, whatever is there.
  for (const id of holdEmptied(given)) emptied.add(id)

  // Plan §9, step 10 and FR-DEC-009: annotations for every position, harvest only for managed ones.
  const harvests: Proposal[] = []
  const reranges: Proposal[] = []
  const manageAny = hasManageAny(policy)
  // After a re-range, re-mints go through manage-any: enter-mint's cumulative cap covers the first entry only.
  const remint = manageAny && (obs.lastRerangeAt ?? null) !== null
  let managedInRange = 0
  let managedOutOfRange = 0
  // otto/mamoru#223: why a managed out-of-range position is not re-ranged (cooldown, below cost, no fee history); the first one names the hold.
  let rangeHold: ReasonCode | null = null
  for (const p of obs.positions) {
    const codes: ReasonCode[] = []
    const pool = p.pool ? obs.pools.find((x) => x.name === p.pool) : undefined
    const managed = !!pool && isManaged(p, policy, policyPools)
    if (!managed) codes.push('OBS_UNMANAGED_ASSET')
    if (pool) {
      const within = inRange(pool.tick, p.tickLower, p.tickUpper)
      if (!within) codes.push('OBS_POSITION_OUT_OF_RANGE')
      const est = estimateFees(obs, policy, p, pool)
      if (est.aboveCost) codes.push('OBS_FEES_ABOVE_COST')
      if (managed && depegged && pool.name === depegged.name) {
        // Nothing moves in a depegged pool but the guard's own exit.
        codes.push('RISK_DEPEG_PAIRED')
        if (p.liquidity > 0n) { if (within) managedInRange++; else managedOutOfRange++ }
      } else if (managed) {
        // otto/mamoru#402: an empty NFT (liquidity 0) is neither in nor out of range.
        if (p.liquidity > 0n) { if (within) managedInRange++; else managedOutOfRange++ }
        const r = rerangeOf(obs, policy, p, pool)
        if (r.code) codes.push(r.code)
        if (!within && !r.proposal && !rangeHold && r.code && RANGE_HOLD_CODES.has(r.code)) rangeHold = r.code
        // otto/mamoru#617: a re-range sells to buy again: none starts while the owner's strategy is not known.
        // otto/mamoru#618 (HB-05): nor in a pool that is only being left.
        if (r.proposal && policy.strategy !== 'unknown' && !policy.hold) reranges.push(r.proposal)
        const h = harvestOf(p, pool, policy, est)
        codes.push(h.code)
        if (h.proposal) harvests.push(manageAny ? { ...h.proposal, grant: convertKey(policy, pool.name) } : h.proposal)
      }
    }
    positions.push({ tokenId: p.tokenId, codes })
  }

  // Spec 004 (#101): buckets frozen by a fast fall get no entry this review.
  const guards: GuardNote[] = policy.guards ? fallFreezeOf(obs, policy) : []
  const frozen = new Set(guards.filter((g) => g.code === 'DECIDE_ENTRY_PAUSED_FALL').map((g) => g.bucket))
  if (depegged) frozen.add('stables')
  // otto/mamoru#401: pools whose action policy would refuse a swap, mint or increase at validation (deferred depth check).
  const depthHeld = new Set((obs.depthShort ?? []).map((d) => d.pool))
  // otto/mamoru#415: buckets ops paused for new money until a set time. Entries and bridges to them only: unlike a fall,
  // their pools are not held still, so re-ranges, merges, harvests and the harvest sale go on.
  const paused = pausedBuckets(obs, policy)

  // Plan §9, step 7: entry, bucket by bucket.
  const entries: Proposal[] = []
  let enterEvaluated = false
  // Target weights: pools whose idle volatile the allocation is about to mint.
  let pendingMint: ReadonlySet<string> | undefined
  let waiting: Waiting[] = []
  let capHold = false
  let returnDue: Decision['returnDue']
  // otto/mamoru#215: the local entry a bridge took the review from, used when the bridge cannot go.
  let displaced: Proposal | undefined
  if (policy.allocation === 'target-weights') {
    const a = allocate(held, policy, unsafeDeposit, frozen, room)
    // Only where the next step has a live session: without one it never goes and the token would wait for ever.
    // A mint after a re-range runs under manage-any, as below.
    const live = (grant: string) => obs.sessions.some((s) => s.grant === grant && s.active && BigInt(s.validUntil) > obs.block.timestamp && (s.usesLeft ?? 1) > 0)
    const needs = (p: { pool: string; grant: string }) => (remint && p.grant.startsWith('enter-mint') ? anyKey(policy, 'manage-any', p.pool) : p.grant)
    pendingMint = new Set(a.pendingMint.filter((p) => live(needs(p))).map((p) => p.pool))
    // Lab (#101 round 3): a bucket frozen by the depeg guard says so, not that it waits for a fall.
    for (const b of a.buckets) buckets.push({ bucket: b.bucket, code: depegged && b.bucket === 'stables' && b.code === 'DECIDE_ENTRY_PAUSED_FALL' ? 'RISK_DEPEG_PAIRED' : b.code })
    waiting = a.waiting
    capHold = a.capHold === true
    // Never while paused or with the owner's exit asked for: the stop decides where the money goes then.
    if (!obs.intents.paused && !obs.intents.exitRequested) returnDue = a.returnDue
    trail.push(...a.trail)
    if (a.proposal) {
      enterEvaluated = true
      // otto/mamoru#215: a bridge has no pool here (its remote pool is checked by that chain's engine), nor a vault op
      // (#210); every other proposal's pool is looked up exactly as before, so a missing one still fails closed.
      if (!poolless(a.proposal)) trail.push(purgaIdentity(obs.pools.find((x) => x.name === a.proposal!.pool)!, registryOf(obs)))
      trail.push({ gate: 'strategy', verdict: 'GO', reason: 'STRATEGY_PREFERENCE_DEVIATION' }, { gate: 'eny', verdict: 'SKIP', reason: 'ENY_SHADOW' })
      entries.push(remint && a.proposal.kind === 'enter_mint' ? { ...a.proposal, grant: anyKey(policy, 'manage-any', a.proposal.pool) } : a.proposal)
      displaced = a.displaced
    }
  } else for (const b of policy.buckets) {
    const poolName = b.pools[0]
    const pool = poolName ? obs.pools.find((x) => x.name === poolName) : undefined
    if (!pool) {
      buckets.push({ bucket: b.id, code: 'PLAN_BUCKET_NO_EXECUTABLE_POOL' })
      continue
    }
    const entered = obs.positions.some((p) => p.pool === pool.name && isManaged(p, policy, policyPools))
    if (entered) {
      buckets.push({ bucket: b.id, code: 'STRATEGY_PREFERENCE' })
      continue
    }
    if (frozen.has(b.id)) {
      buckets.push({ bucket: b.id, code: 'DECIDE_ENTRY_PAUSED_FALL' })
      continue
    }
    if (paused.has(b.id)) {
      buckets.push({ bucket: b.id, code: 'DECIDE_ENTRY_PAUSED_SCHEDULED' })
      continue
    }
    if (depthHeld.has(pool.name)) {
      buckets.push({ bucket: b.id, code: 'REMOTE_DEPTH_BELOW_BUDGET' })
      continue
    }
    const purga = purgaIdentity(pool, registryOf(obs))
    if (purga.verdict !== 'GO') {
      trail.push(purga)
      buckets.push({ bucket: b.id, code: purga.reason })
      continue
    }
    if (unsafeDeposit) {
      buckets.push({ bucket: b.id, code: 'OBS_DEPOSIT_UNSAFE' })
      continue
    }
    // The sale of idle volatile to pair it reads the savings actually held: the cap never makes it sell (otto/mamoru#353).
    const convert = ratioConvertOf(held, policy, b.preference, pool, safeSavings(held, policy))
    const e = convert ? { code: 'DECIDE_CONVERT' as const, proposal: convert } : enterBucket(entryObs, policy, b.preference, pool)
    if (remint && e.proposal?.kind === 'enter_mint') e.proposal = { ...e.proposal, grant: anyKey(policy, 'manage-any', pool.name) }
    buckets.push({ bucket: b.id, code: e.code })
    if (e.proposal) {
      enterEvaluated = true
      trail.push(purga, { gate: 'strategy', verdict: 'GO', reason: 'STRATEGY_PREFERENCE' }, { gate: 'eny', verdict: 'SKIP', reason: 'ENY_SHADOW' })
      entries.push(e.proposal)
    }
  }
  if (enterEvaluated && policy.shadow.includes('packaging:eny')) {
    shadow.push({ code: 'ENY_SHADOW', note: 'packaging:eny is not evaluated in v1 and has no effect on the decision' })
  }
  // otto/mamoru#101 phase 1: Packaging's TVL change and activity rules, shadow only, outside the hashed body
  // (Decision.shadowRisk). No TVL floor: every policy pool is one Mamoru chose and recommends (D15, Rowan 2 Nov).
  const shadowRisk: ShadowRisk[] = [
    ...(policy.shadow.includes('packaging:tvl') ? poolStatsShadowRisk(obs, policy, policyPools) : []),
    // otto/mamoru#101 phase 1c: Packaging's EEL, exit slippage and position ratio (Observation.poolDepth), gated by packaging:eel.
    ...(policy.shadow.includes('packaging:eel') ? poolDepthShadowRisk(obs, policy, policyPools) : []),
  ]

  // Plan §9, steps 2, 4 and 8: slot, pause, then one proposal in FR-DEC-011 order.
  let proposal: Proposal | null = null
  let reason: ReasonCode
  let releasing = false
  let hold: HoldStep | null = null
  if (obs.slot) {
    reason = 'DECIDE_SLOT_BUSY'
  } else if (obs.intents.paused) {
    reason = 'DECIDE_PAUSED'
  } else {
    // Lab (#101 round 3): the depeg exit goes before anything else.
    const exit = depegged ? depegExitOf(obs, policy, depegged) : null
    const lab = depegged || policy.stagedExit || emptied.size > 0 || selling ? { ...(depegged || selling ? { skip: new Set([...(depegged ? [depegged.name] : []), ...cutPools]) } : {}), driftBps: stagedDrift, ...(emptied.size > 0 ? { emptied } : {}) } : undefined
    // otto/mamoru#220: a second position in a pool is folded into the other before fees or weights are looked at.
    // Never in a pool the guards hold still: depegged, frozen by a fall, or under a staged exit.
    const still = new Set([...(depegged ? [depegged.name] : []), ...policy.buckets.filter((b) => frozen.has(b.id) || stagedDrift[b.id] !== undefined).flatMap((b) => b.pools)])
    const merge = exit || reranges.length || policy.strategy === 'unknown' ? null : mergeOf(obs, policy, policyPools, still)
    if (merge) reranges.push(merge)
    // A frozen bucket's idle token waits where it is: the guard never turns a pause into a sell-back.
    const frozenPools = guards.filter((g) => frozen.has(g.bucket)).map((g) => g.pool)
    if (depegged) frozenPools.push(depegged.name)
    // otto/mamoru#401: a pool the policy would refuse every swap in: its idle token waits there too.
    frozenPools.push(...depthHeld)
    const keep = frozenPools.length || selling ? new Set([...(pendingMint ?? []), ...frozenPools, ...cutPools]) : pendingMint
    // otto/mamoru#107: the sale of harvested volatile goes right after the harvests, before reduce, idle sales and entries,
    // never through a pool the guards hold still.
    const sale = exit || reranges.length || harvests.length || !obs.harvested ? null : harvestSaleOf(obs, policy, new Set([...frozenPools, ...policy.buckets.filter((b) => frozen.has(b.id)).flatMap((b) => b.pools)]))
    if (sale) for (const w of sale.waits) buckets.push(w)
    const sold = sale?.proposal ?? null
    // otto/mamoru#413 (SAV-R2): pending savings go into the Stable vault, tagged savings, right after the harvest sale.
    const sweep = exit || reranges.length || harvests.length || sold ? null : savingsSweepOf(obs, policy, frozen)
    if (sweep?.wait) buckets.push(sweep.wait)
    const swept = sweep?.proposal ?? null
    // SAV-R4: the drain band reads the bucket books only, so it never redeems savings back to the pools.
    let reduce = exit || reranges.length || harvests.length || sold || swept ? null : reduceOf(bucketObs(obs, given), policy, policyPools, lab)
    // otto/mamoru#400: the sweep fills the vault to just under the drain line, so its own interest (or a fall in the
    // other buckets) crosses it within minutes. A redeem whose savings the next allocation would only put back in a vault,
    // or leave idle, is not made: it would undo the sweep every review (5a7e0033, 13 Nov: 72 vault ops in a day). A
    // bucket being left (preference 0) still redeems.
    if (reduce?.proposal?.kind === 'vault_redeem' && policy.allocation === 'target-weights' && redeemReturns(reduce.proposal)) reduce = { code: null, proposal: null }
    // otto/mamoru#210: a vault that cannot pay out its excess yet says so on its bucket.
    if (reduce?.code === 'DECIDE_WAIT_VAULT_LIQUIDITY') buckets.push({ bucket: 'stables', code: reduce.code })
    const idleAt = (kept?: ReadonlySet<string>) => (exit || reranges.length || harvests.length || sold || swept || reduce?.proposal ? null : idleConvertOf(held, policy, policyPools, kept))
    // otto/mamoru#552: under an exposure setting (or the `vault` strategy, #617) the token of a cut bucket is sold in slices the pool takes at the depth
    // sizing's impact, as the chain exit sells: a whole bucket never goes in one swap. A pool that cannot take its slice
    // now says so on its bucket and is stepped over, so the other bucket's token is not left waiting behind it.
    let idle = idleAt(keep)
    if (given.hold || (weighted && (given.strategy === 'vault' || given.volatileExposureBps !== undefined))) {
      const waits = new Set<string>(keep)
      let sale: EnterSwapProposal | null = null
      for (let tries = 0; idle && tries <= obs.pools.length; tries++) {
        const sliced = exposureSlice(obs, policy, idle)
        if (!sliced.held) {
          sale = sliced.sale
          break
        }
        for (const b of policy.buckets) if (b.pools.includes(sliced.held as never)) buckets.push({ bucket: b.id, code: 'DECIDE_WAIT_DEPTH' })
        waits.add(sliced.held)
        idle = idleAt(waits)
      }
      // Only a sale that went through the slice leaves this block: running out of tries sells nothing.
      idle = sale
    }
    // otto/mamoru#553 (SP-05): the automatic stop's own sale, before anything that would only move what it sells. A fall is also
    // when the guard freezes its pools' entries: that does not hold it back.
    const stopSale = (): Proposal | null => {
      if (!selling) return null
      const cut = stopSaleOf(held, policy, policyPools, new Set([...(depegged ? [depegged.name] : []), ...depthHeld]), (sale) => exposureSlice(obs, policy, sale).sale, (p) => ehgPreliminary(obs, policy, obs.pools.find((x) => x.name === p.pool)!, p.grant).verdict === 'GO')
      for (const name of cut.waits) for (const b of policy.buckets) if (b.pools.includes(name as never)) buckets.push({ bucket: b.id, code: 'DECIDE_WAIT_DEPTH' })
      return cut.proposal
    }
    // otto/mamoru#278: an open release (the home account wants savings back) is all this Safe does until it is sent.
    // Every pool of a frozen bucket, not only the guard's own, and the depegged one.
    const release = releaseOf(obs, policy, policyPools, new Set([...frozenPools, ...policy.buckets.filter((b) => frozen.has(b.id)).flatMap((b) => b.pools)]))
    // otto/mamoru#427: a chain being left does nothing but leave, after an open release (which sends savings home).
    // otto/mamoru#618 (HB-06): the held token leaves with everything else.
    const leaving = release ? null : chainExitStep(seen, policy, policyPools)
    if (release) {
      releasing = true
      proposal = exit ?? release.proposal
      reason = exit ? PROPOSAL_CODE[exit.kind] : release.code
    } else if (leaving) {
      // The guard's own exit (depeg) still goes first, as it does over a release.
      releasing = true
      proposal = exit ?? leaving.proposal
      reason = exit ? PROPOSAL_CODE[exit.kind] : leaving.code
    } else if ((unread || (given.stop && obs.stop?.only)) && !exit) {
      // SP-07, in this one place: what an ordinary step would do is not known to be right, so none is taken. The owner's
      // withdrawal and Stop never pass through here.
      proposal = stopSale()
      reason = proposal ? PROPOSAL_CODE[proposal.kind] : 'RISK_STOP_UNREAD'
    } else {
      // otto/mamoru#618: the held token goes once the pools have given everything back, and before a vault deposit.
      const first = exit ?? stopSale() ?? reranges[0] ?? harvests[0] ?? sold ?? swept ?? reduce?.proposal ?? idle ?? null
      if (given.hold && !first) hold = holdStepOf(seen, policy, new Set([...frozenPools, ...still]), paused)
      // While the stop sells, nothing is bought for the pools it cuts: a sale that waits for its pool must not let another one
      // grow. What a re-range left idle still goes back, up to its bucket's target: held here it would be neither sold nor in range.
      const buys = (e: Proposal) => e.kind === 'enter_swap' && e.tokenIn === policy.savingsAsset && !policy.buckets.some((b) => b.id === 'stables' && b.pools.includes(e.pool))
      const entry = selling ? entries.find((e) => !buys(e)) : entries[0]
      proposal = first ?? hold?.proposal ?? entry ?? null
      reason = proposal === sold && sold ? 'DECIDE_HARVEST' : proposal ? PROPOSAL_CODE[proposal.kind] : holdReason()
    }
  }

  // otto/mamoru#410: a priced op the action policy would refuse as too large for the pool's depth is cut to what it
  // takes, before the gate, so the gate judges the op that is sent.
  const fitted = (p: Proposal): Proposal | null => {
    if (!obs.opRoom) return p
    const minEntry = policy.minEntry ?? DEFAULT_MIN_ENTRY
    const gas = 10n * opCostInSavings(obs, policy.savingsAsset)
    return fitOpRoom(p, obs, policy.savingsAsset, { entry: gas > minEntry ? gas : minEntry, sale: gas })
  }
  if (proposal) {
    proposal = fitted(proposal)
    if (!proposal) reason = 'DECIDE_WAIT_DEPTH'
  }
  // Plan §9, step 9: a preliminary NO GO drops the proposal with its code.
  if (proposal) {
    const gateOf = (p: Proposal) => (poolless(p) ? ehgBridge(obs, policy, p.grant) : ehgPreliminary(obs, policy, obs.pools.find((x) => x.name === p.pool)!, p.grant))
    let gate = gateOf(proposal)
    trail.push(gate)
    // otto/mamoru#215: a bridge that cannot go now never starves the Base buckets: the entry it displaced goes instead.
    // otto/mamoru#410: that entry is cut to its pool's per-op room too, before its own gate.
    const instead = gate.verdict !== 'GO' && proposal.kind === 'bridge_out' && displaced && !releasing ? fitted(displaced) : undefined
    if (instead !== undefined) {
      proposal = instead
      if (!proposal) reason = 'DECIDE_WAIT_DEPTH'
      else {
        reason = PROPOSAL_CODE[proposal.kind]
        gate = gateOf(proposal)
        trail.push(gate)
      }
    }
    if (proposal && gate.verdict !== 'GO') {
      proposal = null
      reason = gate.reason
    }
  }


  /** otto/mamoru#400: true when the savings a redeem frees would go back into a vault, or nowhere, at the next allocation. */
  function redeemReturns(p: VaultRedeemProposal): boolean {
    if ((policy.buckets.find((b) => b.id === p.bucket)?.preference ?? 0) === 0) return false
    const savings = policy.savingsAsset
    const vaults = held.vaults?.map((v) => (v.name !== p.vault ? v : { ...v, shares: v.shares - p.shares, assets: v.assets - p.assets, maxWithdraw: v.maxWithdraw > p.assets ? v.maxWithdraw - p.assets : 0n, maxRedeem: v.maxRedeem > p.shares ? v.maxRedeem - p.shares : 0n }))
    const after: Observation = { ...held, balances: { ...held.balances, [savings]: (held.balances[savings] ?? 0n) + p.assets }, vaults }
    const next = allocate(after, policy, unsafeDeposit, frozen, room).proposal
    if (!next || next.kind === 'vault_deposit') return true
    // An entry the preliminary gate would hold (no live session, an unknown pool) leaves the savings idle just the same.
    const pool = poolless(next) ? null : obs.pools.find((x) => x.name === next.pool)
    if (!poolless(next) && !pool) return true
    return (pool ? ehgPreliminary(obs, policy, pool, next.grant) : ehgBridge(obs, policy, next.grant)).verdict !== 'GO'
  }

  /** Proposals that act on no pool of this chain: a bridge (its pool is on the other chain) and a vault op (#210). */
  function poolless(p: Proposal): p is Extract<Proposal, { kind: 'bridge_out' | 'vault_deposit' | 'vault_redeem' }> {
    return p.kind === 'bridge_out' || p.kind === 'vault_deposit' || p.kind === 'vault_redeem'
  }

  function holdReason(): ReasonCode {
    if (unsafeDeposit) return 'OBS_DEPOSIT_UNSAFE'
    if (depegged) return 'RISK_DEPEG_PAIRED'
    if (managedOutOfRange > 0) return rangeHold ?? 'OBS_POSITION_OUT_OF_RANGE'
    // Spec 004: the app and /ops show that money waits because of a fall, not that nothing is to do.
    if (frozen.size > 0) return 'DECIDE_ENTRY_PAUSED_FALL'
    if (managedInRange > 0) {
      // otto/mamoru#402: idle money above the minimum entry that waits names its bucket's wait; the largest amount wins, then the bucket id.
      const idle = waiting.filter((w) => BUCKET_WAIT_CODES.has(w.code)).sort((a, b) => (a.amount === b.amount ? (a.bucket < b.bucket ? -1 : 1) : a.amount > b.amount ? -1 : 1))[0]
      // otto/mamoru#408: savings the cap holds back say so; the operator logs the cap, elsewhere and room beside it.
      return idle?.code ?? (capHold ? 'DECIDE_NO_CAPITAL' : 'DECIDE_IN_RANGE')
    }
    if (hold?.wait) return hold.wait.code
    const blocking = buckets.find((b) => b.code !== 'PLAN_BUCKET_NO_EXECUTABLE_POOL')
    return blocking?.code ?? 'PLAN_BUCKET_NO_EXECUTABLE_POOL'
  }

  const kind = proposal?.kind ?? 'hold'
  const code = kind === 'hold' ? 'DECIDE_HOLD' : PROPOSAL_CODE[kind]
  const policyRef = { policyId: given.policyId, version: given.version, hash: policyHash(given) }
  // FR-LC-001: without `policy.guards` the body, and so every hash, is the one of today.
  const body = { policyRef, observationCodes, kind, code, reason, trail, proposal, shadow, buckets, positions, ...(policy.guards ? { guards } : {}), ...(weighted ? { targets: weighted.buckets.map((b) => ({ bucket: b.id, preference: b.preference })) } : {}), ...(labGuards.length ? { labGuards } : {}) } as const
  const observationRef = { block: obs.block.number, hash: obs.block.hash }
  // otto/mamoru#219: a rerange's `why` and old range are for the owner's history only; the premise stays today's.
  const premiseHash = hashOf(proposal?.kind === 'rerange' ? { ...body, proposal: premiseOf(proposal) } : body)
  // `waiting` moves with every price, so it is reported beside the decision and never part of its premise or id.
  return { decisionId: hashOf({ observationRef, premiseHash }), premiseHash, observationRef, ...body, ...(waiting.length ? { waiting } : {}), ...(returnDue ? { returnDue } : {}), ...(hold?.wait ? { holdWait: hold.wait } : {}), ...(shadowRisk.length ? { shadowRisk } : {}) } as Decision
}

/** The room new savings have under the cap once `reserved` is spoken for (otto/mamoru#618). Null: no cap. */
function roomBeside(room: bigint | null, reserved: bigint): bigint | null {
  if (room === null || reserved === 0n) return room
  return room > reserved ? room - reserved : 0n
}

/** otto/mamoru#223: the re-range codes that say why an out-of-range position waits. */
const RANGE_HOLD_CODES: ReadonlySet<ReasonCode> = new Set(['DECIDE_RANGE_COOLDOWN', 'DECIDE_RANGE_WAIT', 'DECIDE_RANGE_WEEKLY_CAP', 'DECIDE_RANGE_EXIT_ONLY', 'DECIDE_RANGE_BELOW_COST', 'DECIDE_RANGE_NO_FEE_HISTORY'])
const BUCKET_WAIT_CODES: ReadonlySet<ReasonCode> = new Set(['DECIDE_WAIT_GAS', 'DECIDE_WAIT_DEPTH', 'DECIDE_WAIT_BUDGET', 'DECIDE_WAIT_VAULT_LIQUIDITY', 'DECIDE_ENTRY_PAUSED_SCHEDULED'])

/** A rerange proposal without its display-only fields (otto/mamoru#219), as FR-LC-001 hashed it before them. */
function premiseOf(p: RerangeProposal): RerangeProposal {
  const { why: _why, tickLower: _lower, tickUpper: _upper, ...rest } = p
  return rest
}
