import type { ReasonCode } from '@mamoru/domain'
import { convertKey, isManaged, positionValue, vaultRedeemOf } from '../rerange/index.ts'
import { grantKeyFor, type HoldRule, type PolicyVersion } from '@mamoru/policy'
import { sqrtRatioAtTick } from '@mamoru/uniswap-v3/quote'
import { DEFAULT_MIN_ENTRY, entryFloorOf } from '../allocate/index.ts'
import { capRoomOf, elsewhereOf } from '../cap.ts'
import { depthOf } from '../depth/index.ts'
import { safeSavings } from '../enter/index.ts'
import { ehgPreliminary, purgaIdentity, registryOf } from '../gates/index.ts'
import { CHAIN_EXIT_IMPACT_BPS } from '../guard/chain-exit.ts'
import { exposureOf } from '../rebalance/weights.ts'
import { principalObs } from '../harvest/index.ts'
import { bucketObs, savingsPending } from '../savings/index.ts'
import type { EnterSwapProposal, Observation, PoolObs, VaultRedeemProposal } from '../types.ts'
import { inSavings, opCostInSavings, vaultValue, volatileOf } from '../value.ts'

// otto/mamoru#618 (spec 020): the held layer of `70 / 30`. The policy's `hold` token is on the Safe and outside every
// weight: it is bought once, for the USDC the operator's book says is due (`Observation.hold`), and sold here only under
// the `vault` strategy. A withdrawal, a Stop and a chain exit sell it elsewhere.

const atTwap = (pool: PoolObs): PoolObs => (pool.twapTick === null ? pool : { ...pool, sqrtPriceX96: sqrtRatioAtTick(pool.twapTick) })

/** USDC the Safe can pay a buy with: safe deposits only, never the pending savings (spec 012). */
function payable(obs: Observation, policy: PolicyVersion): bigint {
  const free = safeSavings(obs, policy) - savingsPending(obs, policy)
  return free > 0n ? free : 0n
}

/** The smallest buy: the smallest entry, and never less than what any op here must be worth (cost times the factor). */
export function holdFloorOf(obs: Observation, policy: PolicyVersion): bigint {
  const entry = entryFloorOf(obs, policy)
  const worth = (opCostInSavings(obs, policy.savingsAsset) * BigInt(policy.harvest.costFactorBps)) / 10_000n
  return worth > entry ? worth : entry
}

/** Whether the held token is being bought at all: not under `vault`, nor under a strategy this code does not know. */
const holding = (policy: PolicyVersion) => policy.hold !== undefined && policy.strategy === undefined

/** HB-04: fees collected in the held token are held too, never a harvest to sell. The same object without a `hold`. */
export function holdSeen(obs: Observation, policy: PolicyVersion): Observation {
  if (!policy.hold || !obs.harvested?.[policy.hold.token]) return obs
  const { [policy.hold.token]: _fees, ...harvested } = obs.harvested
  return { ...obs, harvested }
}

/**
 * HB-11: the USDC on the Safe that waits for a buy. All of it while the amount is not fixed (`due` null, HB-09), then what
 * is due, and none once the operator says it waited too long (`reserve` false) or it is not worth an entry.
 */
export function holdReserved(obs: Observation, policy: PolicyVersion): bigint {
  const due = obs.hold?.due
  if (due === undefined || !holding(policy)) return 0n
  const free = payable(obs, policy)
  if (due === null) return free
  const kept = due + (obs.hold?.coming ?? 0n)
  if (obs.hold?.reserve !== true || kept < holdFloorOf(obs, policy)) return 0n
  return kept < free ? kept : free
}

/**
 * HB-04: the account as everything but the hold step sees it: without the held token and without the USDC reserved for its
 * buy. Without `policy.hold` the same object, so every other policy decides and hashes as before.
 */
export function outsideHold(obs: Observation, policy: PolicyVersion): Observation {
  if (!policy.hold) return obs
  const { hold: _book, ...rest } = obs
  const savings = policy.savingsAsset
  const balances = { ...obs.balances, [policy.hold.token]: 0n, [savings]: (obs.balances[savings] ?? 0n) - holdReserved(obs, policy) }
  return { ...rest, balances }
}

/** The buckets a policy with `hold` is leaving (HB-05): every one with a pool, whatever it is worth. */
export function holdEmptied(policy: PolicyVersion): string[] {
  return policy.hold ? policy.buckets.filter((b) => b.pools.length > 0 && b.preference === 0).map((b) => b.id) : []
}

type Rest = { wait: ReasonCode } | {
  /** USDC that can pay a buy: on the Safe and in the vaults, savings books apart. */
  pays: bigint
  /** Everything the account holds that is not the held token, savings books apart, at the TWAP (raw savings units). */
  value: bigint
  /** A pool being left still has something worth its exit, or its token something worth its sale. */
  open: boolean
}

/** The account beside the held token, or the code of what could not be read: missing is unknown, never zero (HB-09). */
function restOf(obs: Observation, policy: PolicyVersion, hold: HoldRule): Rest {
  if (obs.vaultsUnread?.length || policy.buckets.some((b) => (b.vaults ?? []).some((v) => !obs.vaults?.some((x) => x.name === v)))) return { wait: 'DECIDE_WAIT_VAULT_LIQUIDITY' }
  if (obs.harvestUnread) return { wait: 'DECIDE_WAIT_HARVEST_READ' }
  const savings = policy.savingsAsset
  if (obs.balances[savings] === undefined || obs.balances[hold.token] === undefined) return { wait: 'DECIDE_NO_CAPITAL' }
  // Harvested volatile is on its way to the savings books (spec 012): neither the account's here nor in the way.
  const own = principalObs(bucketObs(obs, policy))
  const dust = (value: bigint) => value * 10_000n <= opCostInSavings(obs, savings) * BigInt(policy.harvest.costFactorBps)
  const policyPools = new Set(policy.buckets.flatMap((b) => b.pools))
  const pays = payable(obs, policy) + policy.buckets.reduce((s, b) => s + vaultValue(own, b), 0n)
  let value = pays
  let open = false
  for (const b of policy.buckets) {
    for (const name of b.pools) {
      const seen = obs.pools.find((p) => p.name === name)
      if (!seen || seen.twapTick === null) return { wait: 'EHG_TWAP_UNAVAILABLE' }
      const pool = atTwap(seen)
      const placed = obs.positions.filter((p) => p.pool === name && isManaged(p, policy, policyPools)).reduce((s, p) => s + positionValue(p, pool, savings), 0n)
      const volatile = volatileOf(pool, savings)
      if (obs.balances[volatile] === undefined) return { wait: 'DECIDE_NO_CAPITAL' }
      const idle = volatile === hold.token ? 0n : inSavings(pool, volatile, own.balances[volatile]!, savings)
      // A position held until its own opt-in stays, and counts on the Stable side.
      const stays = b.exitOptIn === true && obs.exitOptIn !== true
      if (!stays && (!dust(placed) || !dust(idle))) open = true
      value += placed + idle
    }
  }
  return { pays, value, open }
}

export type HoldOpening = { due: bigint } | { wait: ReasonCode }

/**
 * HB-09: what a change to `70 / 30` buys, in USDC, or why it cannot be fixed yet. The held share of everything this Safe
 * holds outside the savings books, at the TWAP, less the held token there is; never below 0 nor above the USDC there is
 * to pay it. Only once the pools are empty but for dust. The operator writes it down once, with the block.
 */
export function holdOpeningOf(obs: Observation, policy: PolicyVersion): HoldOpening {
  const hold = policy.hold
  if (!hold || !holding(policy)) return { wait: 'DECIDE_HOLD' }
  if (obs.slot) return { wait: 'DECIDE_SLOT_BUSY' }
  if (obs.deposits.some((d) => !d.safe)) return { wait: 'OBS_DEPOSIT_UNSAFE' }
  const rest = restOf(obs, policy, hold)
  if ('wait' in rest) return rest
  if (rest.open) return { wait: 'STRATEGY_PREFERENCE_DEVIATION' }
  const held = inSavings(atTwap(obs.pools.find((p) => p.name === hold.pool)!), hold.token, obs.balances[hold.token]!, policy.savingsAsset)
  const share = ((rest.value + held) * BigInt(hold.shareBps)) / 10_000n
  const due = share > held ? share - held : 0n
  return { due: due < rest.pays ? due : rest.pays }
}

/** The most a right book can say is due: the held share of the rest of the account, and 1 % of it for rounding. */
const mostOf = (rest: bigint, hold: HoldRule) => (rest * BigInt(hold.shareBps) * 101n) / 1_000_000n

/**
 * HB-10, for the operator's book: the USDC there is to pay what is due (on the Safe and in the vaults, savings books apart),
 * and the most a right book can say. Null when the account could not be read whole.
 */
export function holdBacking(obs: Observation, policy: PolicyVersion): { pays: bigint; most: bigint } | null {
  if (!policy.hold) return null
  const rest = restOf(obs, policy, policy.hold)
  return 'wait' in rest ? null : { pays: rest.pays, most: mostOf(rest.value, policy.hold) }
}

export type HoldStep = { proposal: EnterSwapProposal | VaultRedeemProposal | null; wait: { bucket: string; code: ReasonCode; amount: bigint } | null }
const NOTHING: HoldStep = { proposal: null, wait: null }

/**
 * HB-06, HB-11, HB-12: the one step that trades the held token. Under `vault` it sells it in slices; otherwise it buys what
 * is due, or redeems from the vaults what the Safe is short of for a buy that would go in this same review. `still`: pools
 * the guards hold (a fall, a depeg, an action policy that would refuse the swap). `paused`: buckets with no new money.
 */
export function holdStepOf(obs: Observation, policy: PolicyVersion, still: ReadonlySet<string>, paused: ReadonlySet<string>): HoldStep {
  const hold = policy.hold
  if (!hold) return NOTHING
  const pool = obs.pools.find((p) => p.name === hold.pool)
  const bucket = policy.buckets.find((b) => b.pools.includes(hold.pool as never))
  if (!pool || !bucket) return NOTHING
  const savings = policy.savingsAsset
  const wait = (code: ReasonCode, amount: bigint): HoldStep => ({ proposal: null, wait: { bucket: bucket.id, code, amount } })
  const impact = policy.depth?.maxImpactBpsByPool?.[pool.name] ?? policy.depth?.maxImpactBps ?? CHAIN_EXIT_IMPACT_BPS
  const depth = depthOf(obs, { ...policy, depth: { maxImpactBps: impact, maxShareBps: 10_000 } }, pool, policy.range.widthTicksByPool?.[pool.name] ?? policy.range.widthTicks)
  const min = (...xs: bigint[]) => xs.reduce((a, b) => (b < a ? b : a))

  if (policy.strategy === 'vault') {
    const amount = obs.balances[hold.token] ?? 0n
    const worth = (x: bigint) => inSavings(pool, hold.token, x, savings) * 10_000n > opCostInSavings(obs, savings) * BigInt(policy.harvest.costFactorBps)
    if (!worth(amount)) return NOTHING
    const value = inSavings(pool, hold.token, amount, savings)
    // An operation of the account is on its way. A book in doubt (the other wait) sells all the same (HB-17).
    if (obs.hold?.wait === 'DECIDE_SLOT_BUSY') return wait('DECIDE_SLOT_BUSY', value)
    if (still.has(pool.name)) return wait('DECIDE_ENTRY_PAUSED_FALL', value)
    // No more than the signed limits still let through, when the operator could read them.
    const upTo = (usdc: bigint) => (usdc >= value ? amount : (amount * usdc) / value)
    if (obs.hold && !worth(upTo(obs.hold.left.total))) return wait('DECIDE_WAIT_RENEWAL', value)
    if (obs.hold && !worth(upTo(obs.hold.left.window))) return wait('DECIDE_WAIT_BUDGET', value)
    const amountIn = min(amount, depth?.sellRoom ?? 0n, ...(obs.hold ? [upTo(obs.hold.left.total), upTo(obs.hold.left.window)] : []))
    if (!worth(amountIn)) return wait('DECIDE_WAIT_DEPTH', value)
    return { proposal: { kind: 'enter_swap', grant: convertKey(policy, pool.name), pool: pool.name, tokenIn: hold.token, tokenOut: savings, fee: pool.fee, amountIn, hold: true }, wait: null }
  }

  if (!holding(policy) || !obs.hold || typeof obs.hold.due !== 'bigint') return NOTHING
  if (obs.hold.wait) return wait(obs.hold.wait, obs.hold.due)
  const floor = holdFloorOf(obs, policy)
  const own = bucketObs(obs, policy)
  const free = payable(obs, policy)
  const rest = restOf(obs, policy, hold)
  if ('wait' in rest) return obs.hold.due >= floor ? wait(rest.wait, obs.hold.due) : NOTHING
  // HB-10: every rule keeps what is due within the held share of the rest of the account. More than that (1 % for
  // rounding) is a book that is wrong, whatever it says: a buy already made, or money that is no longer here.
  if (obs.hold.due > mostOf(rest.value, hold)) return wait('DECIDE_HOLD_BOOK_WRONG', obs.hold.due)
  const due = min(obs.hold.due, rest.pays)
  if (due < floor) return due >= (policy.minEntry ?? DEFAULT_MIN_ENTRY) ? wait('DECIDE_WAIT_GAS', due) : NOTHING
  // HB-06: an exposure setting, a pause or a fall only stop the buy.
  if (exposureOf(policy) !== null || paused.has(bucket.id)) return wait('DECIDE_ENTRY_PAUSED_SCHEDULED', due)
  if (still.has(pool.name)) return wait('DECIDE_ENTRY_PAUSED_FALL', due)
  if (obs.deposits.some((d) => !d.safe)) return wait('OBS_DEPOSIT_UNSAFE', due)
  const grant = grantKeyFor(policy, 'enter-swap', pool.name) as EnterSwapProposal['grant']
  const purga = purgaIdentity(pool, registryOf(obs))
  if (purga.verdict !== 'GO') return wait(purga.reason, due)
  const gate = ehgPreliminary(obs, policy, pool, grant)
  if (gate.verdict !== 'GO') return wait(gate.reason, due)
  // What both signed limits still let through, as the contract counts them. The approval's total does not come back.
  if (obs.hold.left.total < floor) return wait('DECIDE_WAIT_RENEWAL', due)
  if (obs.hold.left.window < floor) return wait('DECIDE_WAIT_BUDGET', due)
  const slice = min(due, depth?.swapRoom ?? 0n, obs.hold.left.total, obs.hold.left.window)
  if (slice < floor) return wait('DECIDE_WAIT_DEPTH', due)
  // What the Safe can place now: its USDC, within the account's cap.
  const placeable = (o: Observation) => {
    const room = capRoomOf(o, policy)
    const usdc = payable(o, policy)
    return room === null || room > usdc ? usdc : room
  }
  const now = placeable(obs)
  if (now >= slice) return { proposal: buy(slice), wait: null }
  // The vaults pay what the Safe cannot place, USDC over the cap too: what a redeem brings was placed already and needs no
  // room (`cap.reinvestUsdc`), so nothing more is placed than before. With another chain unread the room is not known, and
  // no vault is emptied for USDC the Safe may be free to place.
  const all = min(due, obs.hold.left.total, obs.hold.left.window)
  const has = obs.cap && elsewhereOf(obs) === null ? free : now
  const redeem = has < slice ? vaultRedeemOf(own, policy, stableOf(policy), all - has).proposal : null
  if (redeem && placeable(afterRedeem(obs, policy, redeem)) >= floor) return { proposal: { ...redeem, hold: true }, wait: null }
  // Nothing worth a redeem, or no liquidity in the vaults now: what the Safe has goes on its own when it is worth it.
  if (now >= floor) return { proposal: buy(now), wait: null }
  return wait(free >= floor ? 'DECIDE_NO_CAPITAL' : 'DECIDE_WAIT_VAULT_LIQUIDITY', due)

  function buy(amountIn: bigint): EnterSwapProposal {
    return { kind: 'enter_swap', grant, pool: pool!.name, tokenIn: savings, tokenOut: hold!.token, fee: pool!.fee, amountIn, hold: true }
  }
}

/** `obs` once `r` is in: its assets on the Safe, off the vault, and the engine's own to place again. */
function afterRedeem(obs: Observation, policy: PolicyVersion, r: VaultRedeemProposal): Observation {
  const savings = policy.savingsAsset
  const vaults = obs.vaults?.map((v) => (v.name === r.vault ? { ...v, shares: v.shares - r.shares, assets: v.assets - r.assets } : v))
  return { ...obs, balances: { ...obs.balances, [savings]: (obs.balances[savings] ?? 0n) + r.assets }, ...(vaults ? { vaults } : {}), ...(obs.cap ? { cap: { ...obs.cap, reinvestUsdc: (obs.cap.reinvestUsdc ?? 0n) + r.assets } } : {}) }
}

const stableOf = (policy: PolicyVersion): string => policy.buckets.find((b) => (b.vaults?.length ?? 0) > 0)?.id ?? 'stables'
