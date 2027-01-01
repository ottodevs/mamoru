import { ReasonError, type Address } from '@mamoru/domain'
import { amountsOf, type Observation, type PegState, type Proposal, type StageState } from '@mamoru/decide'
import { baseRegistry, entry, type RegistryEntry, type RegistryName } from '@mamoru/registry'
import { quoteMint, sqrtRatioAtTick, token0InToken1, token1InToken0 } from '@mamoru/uniswap-v3/quote'
import type { Books, HoldState } from './books.ts'
import type { PoolSample } from './types.ts'
import { assetsOf, sharesOf, vaultObs, type VaultNow } from './vaults.ts'

const Q96 = 1n << 96n
const Q128 = 1n << 128n
const U256 = 1n << 256n

/** A position the simulated account holds. It never existed on chain: it earns what a real one of the same size would have. */
export type SimPosition = {
  tokenId: bigint
  pool: RegistryName
  tickLower: number
  tickUpper: number
  liquidity: bigint
  /** Fees accrued and not collected yet. */
  owed0: bigint
  owed1: bigint
  /** Fractions of a raw unit still to be credited, scaled by 2^128, so small positions do not lose them at every sample. */
  rem0?: bigint
  rem1?: bigint
  /** Lab (#101): time of the first sample of the current stretch out of range; null or absent while in range. */
  outSince?: number | null
}

export type World = {
  /** otto/mamoru#623: the account a run stands for; the engine's dwell jitter comes from its address. */
  account?: Address
  balances: Record<RegistryName, bigint>
  positions: SimPosition[]
  nextTokenId: bigint
  /** Timestamp of the last re-range, for the policy cooldown. */
  lastRerangeAt: bigint | null
  /** otto/mamoru#406: every re-range done, for the weekly cap (`Observation.recentReranges`, as the engine builds it). */
  reranges?: { pool: string; at: bigint; merge?: true }[]
  /** otto/mamoru#623: shares held per vault, and the books of an account whose policy has a vault bucket or a held token. */
  vaults?: Partial<Record<RegistryName, bigint>>
  books?: Books
  hold?: HoldState
  /** otto/mamoru#210: the account opted in to leave its `exitOptIn` buckets (`Observation.exitOptIn`). */
  exitOptIn?: boolean
  /** otto/mamoru#623: the account's cap as the operator hands it to `decide`. Absent: none, as every run without a recorded account. */
  cap?: Observation['cap']
  /** Lab (#101 CPPI): highest account value seen at a review, raw savings units. */
  peakValue?: bigint
  /** Lab (#101 round 3): the depeg guard's state and the last deviation measured, as the engine would keep them. */
  peg?: PegState
  pegDeviationBps?: number | null
  /** Lab (#101 round 3): staged-exit state per volatile bucket. */
  stages?: Record<string, StageState>
}

export function newWorld(savings: RegistryName, deposit: bigint): World {
  return { balances: { [savings]: deposit }, positions: [], nextTokenId: 1n, lastRerangeAt: null }
}

function credit(w: World, token: RegistryName, amount: bigint): void {
  w.balances[token] = (w.balances[token] ?? 0n) + amount
}

function debit(w: World, token: RegistryName, amount: bigint): void {
  const held = w.balances[token] ?? 0n
  if (amount > held) throw new Error(`simulated account spends ${amount} ${token}, holds ${held}`)
  w.balances[token] = held - amount
}

export function inRange(tick: number, p: { tickLower: number; tickUpper: number }): boolean {
  return tick >= p.tickLower && tick < p.tickUpper
}

/** Raw units of `savings` worth `amount` of `token` at the price of a pool that pairs the two. */
export function valueIn(e: RegistryEntry, s: PoolSample, token: RegistryName, amount: bigint, savings: RegistryName): bigint {
  if (token === savings || amount === 0n) return token === savings ? amount : 0n
  if (e.token0 === token && e.token1 === savings) return token0InToken1(amount, s.sqrtPriceX96)
  if (e.token1 === token && e.token0 === savings) return token1InToken0(amount, s.sqrtPriceX96)
  throw new Error(`${e.name} does not price ${token} in ${savings}`)
}

/** The pool's fee growth inside a range, both tokens, as the pool computes it; null when one of its ticks was not read. */
function growthInside(p: { tickLower: number; tickUpper: number }, s: PoolSample): [bigint, bigint] | null {
  const [lower, upper] = [s.outside?.[p.tickLower], s.outside?.[p.tickUpper]]
  if (!lower || !upper) return null
  const inside = (all: bigint, k: 0 | 1) => all - (s.tick >= p.tickLower ? lower[k] : all - lower[k]) - (s.tick < p.tickUpper ? upper[k] : all - upper[k])
  return [inside(s.feeGrowthGlobal0X128, 0), inside(s.feeGrowthGlobal1X128, 1)]
}

/**
 * Fees one position earned between two samples of its pool.
 *
 * `feeGrowthGlobal` is the fee per unit of active liquidity, already net of the protocol fee. The position was not in
 * the pool, so its share is its liquidity over the active liquidity plus itself. In range at both ends: the whole
 * interval. At one end only: half. At neither: nothing. A price that crosses the whole range between two samples is
 * not seen; denser samples shrink that error. With the counters of both its ticks read at both samples (`outside`), it is
 * what the pool counted inside the range, and nothing is estimated. The result is scaled by 2^128, as the counters are.
 * `inPool` (otto/mamoru#623): the replay of a recorded account, whose liquidity the counters already have.
 */
export function accruedX128(p: SimPosition, a: PoolSample, b: PoolSample, inPool = false): { fees0X128: bigint; fees1X128: bigint } {
  const growth = (now: bigint, before: bigint) => (((now - before) % U256) + U256) % U256
  const active = (a.liquidity + b.liquidity) / 2n
  const [was, is] = [growthInside(p, a), growthInside(p, b)]
  if (was && is) {
    const share = (g: bigint) => (inPool || active === 0n ? p.liquidity * g : (p.liquidity * g * active) / (active + p.liquidity))
    return { fees0X128: share(growth(is[0], was[0])), fees1X128: share(growth(is[1], was[1])) }
  }
  const halves = BigInt((inRange(a.tick, p) ? 1 : 0) + (inRange(b.tick, p) ? 1 : 0))
  if (halves === 0n || p.liquidity === 0n || active === 0n) return { fees0X128: 0n, fees1X128: 0n }
  const share = (g: bigint) => (inPool ? (p.liquidity * g * halves) / 2n : (p.liquidity * g * active * halves) / ((active + p.liquidity) * 2n))
  return { fees0X128: share(growth(b.feeGrowthGlobal0X128, a.feeGrowthGlobal0X128)), fees1X128: share(growth(b.feeGrowthGlobal1X128, a.feeGrowthGlobal1X128)) }
}

/** The same in whole raw units, for one interval on its own. */
export function accrued(p: SimPosition, a: PoolSample, b: PoolSample): { fees0: bigint; fees1: bigint } {
  const f = accruedX128(p, a, b)
  return { fees0: f.fees0X128 / Q128, fees1: f.fees1X128 / Q128 }
}

/** Credits one interval to the position, carrying the fraction of a unit to the next one. Returns the whole units credited. */
export function accrue(p: SimPosition, a: PoolSample, b: PoolSample, inPool = false): { fees0: bigint; fees1: bigint } {
  const f = accruedX128(p, a, b, inPool)
  const t0 = (p.rem0 ?? 0n) + f.fees0X128
  const t1 = (p.rem1 ?? 0n) + f.fees1X128
  const fees0 = t0 / Q128
  const fees1 = t1 / Q128
  p.rem0 = t0 % Q128
  p.rem1 = t1 % Q128
  p.owed0 += fees0
  p.owed1 += fees1
  return { fees0, fees1 }
}

/**
 * Output of an exact-input swap against the active liquidity of the sample, with the pool fee and the price impact
 * of a single tick range, rounded the way the pool rounds. A swap large enough to cross a tick is priced as if the
 * liquidity stayed the same. The historical price path is not moved by it.
 */
export function swapOut(e: RegistryEntry, s: PoolSample, tokenIn: RegistryName, amountIn: bigint): bigint {
  const net = (amountIn * BigInt(1_000_000 - (e.fee ?? 0))) / 1_000_000n
  const L = s.liquidity
  const sp = s.sqrtPriceX96
  if (net === 0n) return 0n
  if (tokenIn === e.token0) {
    if (L === 0n) return token0InToken1(net, sp)
    // As the pool does for an exact input of token0: the next price rounds up, the output rounds down.
    const den = (L << 96n) + net * sp
    const next = ((L << 96n) * sp + den - 1n) / den
    return (L * (sp - next)) / Q96
  }
  if (L === 0n) return token1InToken0(net, sp)
  const next = sp + (net * Q96) / L
  return ((L << 96n) * (next - sp)) / next / sp
}

/** `out`: what a swap or a redeem paid, or the shares a deposit minted. `sold`: of the fees, what a harvest swapped for it. */
export type Applied = { ok: true; fees0: bigint; fees1: bigint; out?: bigint; sold?: bigint } | { ok: false; detail: string }

/** otto/mamoru#623: a deposit or a redeem at the vault's share price now, refused past what the engine reads as its limits. */
function applyVault(w: World, p: Extract<Proposal, { kind: 'vault_deposit' | 'vault_redeem' }>, v: VaultNow, savings: RegistryName): Applied {
  const held = w.vaults?.[p.vault] ?? 0n
  if (p.kind === 'vault_deposit') {
    if (p.assets > v.maxDeposit) return { ok: false, detail: `${p.vault} takes ${v.maxDeposit}, asked ${p.assets}` }
    const out = sharesOf(v, p.assets)
    if (out === 0n) return { ok: false, detail: `${p.assets} buys no share of ${p.vault}` }
    debit(w, savings, p.assets)
    w.vaults = { ...w.vaults, [p.vault]: held + out }
    return { ok: true, fees0: 0n, fees1: 0n, out }
  }
  const { maxRedeem } = vaultObs(v, held)
  if (p.shares > maxRedeem!) return { ok: false, detail: `${p.vault} redeems ${maxRedeem} shares of the ${held} held, asked ${p.shares}` }
  const out = assetsOf(v, p.shares)
  w.vaults = { ...w.vaults, [p.vault]: held - p.shares }
  credit(w, savings, out)
  return { ok: true, fees0: 0n, fees1: 0n, out }
}

/** What the pool takes for `liquidity`: each amount rounded up, where the quote of a mint rounds it down. */
export function chargedOf(sp: bigint, tickLower: number, tickUpper: number, liquidity: bigint): { amount0: bigint; amount1: bigint } {
  const up = (x: bigint, by: bigint) => (x + by - 1n) / by
  const [a, b] = [sqrtRatioAtTick(tickLower), sqrtRatioAtTick(tickUpper)]
  const s = sp < a ? a : sp > b ? b : sp
  return { amount0: up(up((liquidity << 96n) * (b - s), b), s), amount1: up(liquidity * (s - a), Q96) }
}

/**
 * One proposal of `decide`, executed the way the engine builds its calls. `s`: the proposal's pool; `vaults`: the policy's.
 * `charged`: a mint costs what the pool takes, to the unit; without it, what its quote says.
 */
export function apply(w: World, p: Proposal, s: PoolSample | null, time: number, slippageBps: number, vaults: readonly VaultNow[] = [], charged = false): Applied {
  // otto/mamoru#215: the Lab runs one chain; a bridge to another is not simulated here.
  if (p.kind === 'bridge_out') return { ok: false, detail: 'bridge_out is not simulated by the one-chain Lab' }
  if (p.kind === 'vault_deposit' || p.kind === 'vault_redeem') {
    const v = vaults.find((x) => x.name === p.vault)
    if (!v) throw new Error(`${p.kind}: the run has no ${p.vault}`)
    return applyVault(w, p, v, entry(p.vault, baseRegistry).asset!)
  }
  if (!s) return { ok: false, detail: `${p.pool} was not read` }
  const e = entry(p.pool, baseRegistry)
  const none = { ok: true as const, fees0: 0n, fees1: 0n }
  if (p.kind === 'enter_swap') {
    const out = swapOut(e, s, p.tokenIn, p.amountIn)
    debit(w, p.tokenIn, p.amountIn)
    credit(w, p.tokenOut, out)
    return { ...none, out }
  }
  if (p.kind === 'enter_mint') {
    let q
    try {
      q = quoteMint({ sqrtPriceX96: s.sqrtPriceX96, tickLower: p.tickLower, tickUpper: p.tickUpper, amount0Desired: p.amount0Desired, amount1Desired: p.amount1Desired, slippageBps })
    } catch (err) {
      if (err instanceof ReasonError) return { ok: false, detail: `${err.code}${err.detail ? `: ${err.detail}` : ''}` }
      throw err
    }
    const cost = charged ? chargedOf(s.sqrtPriceX96, p.tickLower, p.tickUpper, q.liquidity) : q
    debit(w, e.token0!, cost.amount0)
    debit(w, e.token1!, cost.amount1)
    w.positions.push({ tokenId: w.nextTokenId++, pool: p.pool, tickLower: p.tickLower, tickUpper: p.tickUpper, liquidity: q.liquidity, owed0: 0n, owed1: 0n })
    return none
  }
  const pos = w.positions.find((x) => x.tokenId === p.tokenId)
  if (!pos) return { ok: false, detail: `no position ${p.tokenId}` }
  if (p.kind === 'increase_liquidity') {
    // otto/mamoru#171: the same quote as a mint, over the held position's range; it collects nothing.
    if (pos.pool !== p.pool || pos.tickLower !== p.tickLower || pos.tickUpper !== p.tickUpper) return { ok: false, detail: `position ${p.tokenId} is not ${p.pool} [${p.tickLower}, ${p.tickUpper}]` }
    let q
    try {
      q = quoteMint({ sqrtPriceX96: s.sqrtPriceX96, tickLower: p.tickLower, tickUpper: p.tickUpper, amount0Desired: p.amount0Desired, amount1Desired: p.amount1Desired, slippageBps })
    } catch (err) {
      if (err instanceof ReasonError) return { ok: false, detail: `${err.code}${err.detail ? `: ${err.detail}` : ''}` }
      throw err
    }
    const cost = charged ? chargedOf(s.sqrtPriceX96, p.tickLower, p.tickUpper, q.liquidity) : q
    debit(w, e.token0!, cost.amount0)
    debit(w, e.token1!, cost.amount1)
    pos.liquidity += q.liquidity
    return none
  }
  const fees = { fees0: pos.owed0, fees1: pos.owed1 }
  // Every remaining kind starts with a collect to the account.
  credit(w, e.token0!, pos.owed0)
  credit(w, e.token1!, pos.owed1)
  pos.owed0 = 0n
  pos.owed1 = 0n
  if (p.kind === 'harvest') {
    if (p.convert) {
      // Fees only: never more of the volatile token than the fees just collected.
      const collected = p.convert.token === e.token0 ? fees.fees0 : fees.fees1
      const amount = p.convert.amount < collected ? p.convert.amount : collected
      const savings = p.convert.token === e.token0 ? e.token1! : e.token0!
      const out = swapOut(e, s, p.convert.token, amount)
      debit(w, p.convert.token, amount)
      credit(w, savings, out)
      return { ok: true, ...fees, out, sold: amount }
    }
    return { ok: true, ...fees }
  }
  const liquidity = p.kind === 'rerange' || p.liquidity > pos.liquidity ? pos.liquidity : p.liquidity
  const out = amountsOf(s.sqrtPriceX96, pos.tickLower, pos.tickUpper, liquidity)
  credit(w, e.token0!, out.amount0)
  credit(w, e.token1!, out.amount1)
  pos.liquidity -= liquidity
  if (p.kind === 'rerange') {
    w.positions.splice(w.positions.indexOf(pos), 1)
    w.lastRerangeAt = BigInt(time)
    ;(w.reranges ??= []).push({ pool: p.pool, at: BigInt(time), ...(p.why === 'merge' ? { merge: true as const } : {}) })
  }
  return { ok: true, ...fees }
}
