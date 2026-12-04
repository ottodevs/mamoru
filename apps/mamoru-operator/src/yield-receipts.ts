// Gas paid and fees collected per account and UTC day for the yield ledger (otto/mamoru#129, phase 2 of the /ops
// redesign). The operator has no D1 binding (specs/003-snapshot-loop/spec.md): every engine op that reached the
// chain gets its receipt read once, the facts are kept on its stored row (accounts.json, so a restart or a new
// deploy never reads it again), and every snapshot GET /snapshot serves carries the per-day totals. The Worker
// writes them into account_daily.collected_usdc/gas_paid_wei and yield_ledger_position_daily.collected_*.
//
// The same path backfills ops confirmed before this existed: they have a txHash and no facts yet.
//
// What counts:
// - gas: the UserOperationEvent.actualGasCost of this Safe's userOp in the transaction (the Safe pays it, there is
//   no paymaster: bundler.ts). A reverted userOp still paid, so failed ops with a txHash count too.
// - fees: per tokenId, what Collect paid to this Safe above what a DecreaseLiquidity of the same transaction freed
//   (packages/projector's splitCollect: a collect pays owed principal first). Principal a decrease left owed in an
//   earlier transaction is not tracked here and would count as fees; the engine always collects in the same batch.
// - USD: priced at the first snapshot read after the facts were taken (minutes after the op for a new one, today's
//   price for a backfilled one), then frozen on the row. A fee whose pool no snapshot prices stays unpriced, and
//   that day's collectedUsdc is left out rather than written short.
// - slippage (otto/mamoru#441): an engine swap (enter_swap) whose userOp succeeded: the tokenOut its quote expected
//   (the stored row's amountOut, from the quote the swap was built with) against what the Safe received in the
//   userOp's own logs. The difference (quoted - executed, signed: a swap that paid more than quoted lowers it) is
//   priced in USDC when the facts are taken, at the swap's own quoted rate (every registry pool pairs USDC, so one
//   side of the swap is USDC): nothing waits for a snapshot, so it is never "not priced yet". Facts read before this
//   existed carry no swap and count 0; they are not read again (a re-read of the whole history for it is not worth
//   the RPC, and the quote of those rows is all there is anyway).

import { isAddressEqual, parseAbi, parseEventLogs, type Address, type Hex, type Log } from 'viem'
import { isChainId, chainOf } from '@mamoru/domain'
import { address, baseRegistry, entryPointV07Abi, nameOf, type Registry } from '@mamoru/registry'
import { inUsdc, nativePricePool } from './chain.ts'
import type { StoredOp } from './state.ts'
import { accountFlows, type FlowWire } from './flows.ts'
import type { FlowCoverWire } from './flow-cover.ts'
import type { DepositRow } from './deposits.ts'
import type { Snapshot } from './snapshot.ts'
import { needsPrincipal, principalOf, principalWire, type AccountPrincipalWire } from './principal.ts'
import { scanStep, type PrincipalScan, type ScanDeps } from './principal-scan.ts'

/** otto/mamoru#519: a caught-up scan steps again (to the new head) at most this often; each Safe's last step, per process. */
export const SCAN_REFRESH_MS = 30 * 60_000
const scanTicks = new Map<string, number>()

const poolCollectAbi = parseAbi(['event Collect(address indexed owner, address recipient, int24 indexed tickLower, int24 indexed tickUpper, uint128 amount0, uint128 amount1)'])
// spec 012 HRV-R5: the ERC-4626 flows of this Safe's own shares (owner = Safe), so vault yield is counted only on the
// shares engine and owner ops explain (yield = shares × the change in assets per share between flows).
const vaultEventsAbi = parseAbi([
  'event Deposit(address indexed sender, address indexed owner, uint256 assets, uint256 shares)',
  'event Withdraw(address indexed sender, address indexed receiver, address indexed owner, uint256 assets, uint256 shares)',
])
const erc20TransferAbi = parseAbi(['event Transfer(address indexed from, address indexed to, uint256 value)'])
const npmEventsAbi = parseAbi([
  'event Collect(uint256 indexed tokenId, address recipient, uint256 amount0, uint256 amount1)',
  'event DecreaseLiquidity(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)',
])

export type FeeFact = {
  tokenId: string
  /** Registry name of the pool (pool:USDC/cbBTC/500), from the pool's own Collect right before the manager's. */
  pool: string
  fee0: string
  fee1: string
  /** Raw USDC, set once by the first snapshot that prices the pool. */
  usdc?: string
  /** spec 012 HRV-R5: the position manager's Collect log index: with the txHash it is the income event's id. */
  logIndex?: number
  /**
   * A piece of a fee the older layout read but never priced: it is never priced now (today's price would rewrite
   * history), so its day stays not counted rather than retro-priced.
   */
  noLatePrice?: true
}

/** spec 012 HRV-R5: one ERC-4626 Deposit or Withdraw of this Safe's own shares, in a registry vault. */
export type VaultFlow = { vault: string; kind: 'deposit' | 'withdraw'; assets: string; shares: string; logIndex: number }

/** The facts layout this reader writes. Facts of an older layout are read again (prices kept), so history gains the new fields. */
export const FACTS_VERSION = 2

export type OpFacts = {
  /** The transaction these facts were read from: a row whose txHash changed is read again. */
  txHash?: string
  /** Block timestamp, ISO: the UTC day the op counts on. */
  at: string
  gasWei: string
  /** otto/mamoru#219: gasWei in raw USDC, set once by the first snapshot that prices the native asset (WETH/USDC). */
  gasUsdc?: string
  fees: FeeFact[]
  /**
   * otto/mamoru#371: the account was in the yield fee's scope both when the op was recorded (StoredOp.feeScoped) and when
   * these facts were taken. Only such facts are the fee's base: yield collected while out of scope is never charged.
   */
  feeable?: true
  /** FACTS_VERSION when read; absent on facts read before spec 012. */
  v?: number
  /** spec 012: the block the receipt was included in (decimal). */
  block?: string
  /** spec 012 HRV-R5: vault flows of this Safe in the op. Absent: none. */
  vaultFlows?: VaultFlow[]
  /**
   * otto/mamoru#413: USDC this Safe received less what it sent in the op (raw, signed decimal): what a harvest sale paid
   * into savings. Absent: 0, or facts read before it existed (those ops are older than the savings books).
   */
  usdcNet?: string
  /** otto/mamoru#441: an engine swap's realized slippage. Absent: no swap, a reverted one, or facts read before it existed (0). */
  swap?: SwapFact
}

/**
 * otto/mamoru#441: `quoted` the tokenOut the swap's quote expected, `executed` what the Safe received (raw units of
 * `token`), `usdc` (quoted - executed) in raw USDC, signed.
 */
export type SwapFact = { token: string; quoted: string; executed: string; usdc: string }

/** What a stored enter_swap row says of the quote it was built with (operator.ts syncEngineOps). */
export type SwapQuote = { tokenIn: string; tokenOut: string; quotedOut: string; quotedIn?: string }

/** The quote of a stored engine swap, when the row has it (rows stored before #219 have no amountOut). */
export function swapQuoteOf(op: StoredOp): SwapQuote | undefined {
  if (!op.opId.startsWith('eng-') || op.step !== 'enter_swap' || !op.tokenIn || !op.tokenOut || !op.amountOut) return undefined
  return { tokenIn: op.tokenIn, tokenOut: op.tokenOut, quotedOut: op.amountOut, ...(op.quotedIn ? { quotedIn: op.quotedIn } : {}) }
}

/**
 * otto/mamoru#441: the swap's slippage from the logs of its own userOp. Only what reached the Safe counts as executed
 * (Transfers of tokenOut to it): anything the userOp pays out of the Safe (a token paymaster's charge) is not the swap's.
 * Priced at the quote's own rate: USDC out is USDC; USDC in prices the tokenOut shortfall at quotedIn / quotedOut.
 * A swap with no USDC side (no registry pool has one) or a quote without its input size records nothing.
 */
function swapFromLogs(logs: Log[], safe: Address, q: SwapQuote, registry: Registry): SwapFact | undefined {
  const token = registry.entries.find((x) => x.name === q.tokenOut)?.address
  const quoted = BigInt(q.quotedOut)
  if (!token || quoted <= 0n) return undefined
  let executed = 0n
  for (const e of parseEventLogs({ abi: erc20TransferAbi, logs: logs.filter((l) => isAddressEqual(l.address, token)) })) if (isAddressEqual(e.args.to, safe)) executed += e.args.value
  const diff = quoted - executed
  let usdc: bigint
  if (q.tokenOut === 'USDC') usdc = diff
  else if (q.tokenIn === 'USDC' && q.quotedIn !== undefined) usdc = (diff * BigInt(q.quotedIn)) / quoted
  else return undefined
  return { token: q.tokenOut, quoted: quoted.toString(), executed: executed.toString(), usdc: usdc.toString() }
}

/**
 * Reads what a receipt says this Safe paid and collected. Pure: the caller fetched `logs` and the block time.
 * With `userOpHash` (an engine op), only that userOp counts: its gas, and the logs it emitted, which in EntryPoint
 * v0.7 sit after the previous UserOperationEvent of the bundle and before its own. The operator's bundler sends one
 * userOp per handleOps (bundler.ts), so this matters only for a bundle someone else built. Without it (an owner
 * transaction, or an engine op stored before its hash was kept) the whole transaction counts.
 */
/**
 * otto/mamoru#380: gas counts as a cost of the user's Safe only when the Safe's own prefund paid it: a userOp with no
 * paymaster (Base runs without one, bundler.ts). A userOp with a paymaster was paid by it, so no ETH of the Safe is
 * counted. Owner transactions go through the relayer (no userOp of the Safe: gas 0 here, the relayer's subsidy is in
 * acc.sponsored and is not a user cost; past the sponsorship limits the Safe refunds the relayer, which this does not
 * see yet).
 */
const paidBySafe = (paymaster: Address | undefined) => !paymaster || /^0x0{40}$/i.test(paymaster)

/**
 * otto/mamoru#519: the logs that are this op's own, as factsFromLogs cuts them: with `userOpHash`, those its userOp
 * emitted (null when the bundle has no such userOp of this Safe); without it, the whole transaction.
 */
export function ownLogs(logs: Log[], safe: Address, userOpHash: Hex | undefined, registry: Registry = baseRegistry): Log[] | null {
  if (!userOpHash) return logs
  const entryPoint = address('EntryPointV07', registry)
  const opEvents = parseEventLogs({ abi: entryPointV07Abi, eventName: 'UserOperationEvent', logs: logs.filter((l) => isAddressEqual(l.address, entryPoint)) })
  const i = opEvents.findIndex((e) => e.args.userOpHash.toLowerCase() === userOpHash.toLowerCase() && isAddressEqual(e.args.sender, safe))
  const own = opEvents[i]
  if (!own) return null
  const from = i > 0 ? opEvents[i - 1]!.logIndex : -1
  return logs.filter((l) => l.logIndex !== null && l.logIndex > from && l.logIndex < own.logIndex)
}

export function factsFromLogs(logs: Log[], safe: Address, blockTime: bigint, userOpHash?: Hex, registry: Registry = baseRegistry, quote?: SwapQuote): OpFacts {
  // otto/mamoru#358: the chain's own contracts; Monad's position manager is another address than Base's.
  const entryPoint = address('EntryPointV07', registry)
  const npm = address('NonfungiblePositionManager', registry)
  const opEvents = parseEventLogs({ abi: entryPointV07Abi, eventName: 'UserOperationEvent', logs: logs.filter((l) => isAddressEqual(l.address, entryPoint)) })
  let gas = 0n
  let swap: SwapFact | undefined
  if (userOpHash) {
    const i = opEvents.findIndex((e) => e.args.userOpHash.toLowerCase() === userOpHash.toLowerCase() && isAddressEqual(e.args.sender, safe))
    const own = opEvents[i]
    if (!own) return { at: new Date(Number(blockTime) * 1000).toISOString(), gasWei: '0', fees: [], v: FACTS_VERSION }
    gas = paidBySafe(own.args.paymaster) ? own.args.actualGasCost : 0n
    const from = i > 0 ? opEvents[i - 1]!.logIndex : -1
    logs = logs.filter((l) => l.logIndex !== null && l.logIndex > from && l.logIndex < own.logIndex)
    // otto/mamoru#441: only a swap that ran: a reverted userOp moved nothing (its gas is counted above).
    if (quote && own.args.success) swap = swapFromLogs(logs, safe, quote, registry)
  } else {
    for (const e of opEvents) if (isAddressEqual(e.args.sender, safe) && paidBySafe(e.args.paymaster)) gas += e.args.actualGasCost
  }

  // The pool emits its Collect right before the manager's: the nearest one earlier in the log names the pool.
  const poolCollects = parseEventLogs({ abi: poolCollectAbi, logs: logs.filter((l) => !isAddressEqual(l.address, npm)) })
    .filter((e) => isAddressEqual(e.args.owner, npm))
    .map((e) => ({ logIndex: e.logIndex, pool: e.address }))
  // packages/projector's splitCollect: a collect pays the principal a decrease freed first, never below zero. Decreases
  // and collects are taken together in log order, so principal counts only from the decrease that frees it on, and each
  // collect is its own fee (spec 012: one income event per Collect log).
  const freed = new Map<bigint, [bigint, bigint]>()
  const fees: FeeFact[] = []
  const npmLogs = parseEventLogs({ abi: npmEventsAbi, logs: logs.filter((l) => isAddressEqual(l.address, npm)) }).sort((a, b) => a.logIndex - b.logIndex)
  for (const e of npmLogs) {
    const owed = freed.get(e.args.tokenId) ?? [0n, 0n]
    if (e.eventName === 'DecreaseLiquidity') {
      freed.set(e.args.tokenId, [owed[0] + e.args.amount0, owed[1] + e.args.amount1])
      continue
    }
    if (!isAddressEqual(e.args.recipient, safe)) continue
    const poolAddr = poolCollects.filter((p) => p.logIndex < e.logIndex).at(-1)?.pool
    const pool = poolAddr ? nameOf(poolAddr, registry) : undefined
    if (!pool) continue
    const a = [e.args.amount0, e.args.amount1] as const
    const f = [a[0] > owed[0] ? a[0] - owed[0] : 0n, a[1] > owed[1] ? a[1] - owed[1] : 0n] as const
    freed.set(e.args.tokenId, [owed[0] > a[0] ? owed[0] - a[0] : 0n, owed[1] > a[1] ? owed[1] - a[1] : 0n])
    if (f[0] === 0n && f[1] === 0n) continue
    fees.push({ tokenId: e.args.tokenId.toString(), pool, fee0: f[0].toString(), fee1: f[1].toString(), logIndex: e.logIndex })
  }
  const vaults = registry.entries.filter((x) => x.kind === 'vault')
  // MamoruActionPolicyV4.redeem pulls the Safe's shares and redeems them as their owner, paying the Safe: its Withdraw
  // has owner = V4 and receiver = the Safe. Those are the Safe's shares leaving too.
  const v4 = registry.entries.filter((x) => x.name === 'MamoruActionPolicyV4').map((x) => x.address)
  const vaultFlows: VaultFlow[] = []
  for (const e of parseEventLogs({ abi: vaultEventsAbi, logs: logs.filter((l) => vaults.some((v) => isAddressEqual(l.address, v.address))) })) {
    const viaV4 = e.eventName === 'Withdraw' && isAddressEqual(e.args.receiver, safe) && v4.some((a) => isAddressEqual(e.args.owner, a))
    if (!isAddressEqual(e.args.owner, safe) && !viaV4) continue
    const vault = vaults.find((v) => isAddressEqual(e.address, v.address))!.name
    vaultFlows.push({ vault, kind: e.eventName === 'Deposit' ? 'deposit' : 'withdraw', assets: e.args.assets.toString(), shares: e.args.shares.toString(), logIndex: e.logIndex })
  }
  // otto/mamoru#413: the Safe's net USDC in the op (a harvest sale's proceeds), from the token's own Transfer logs.
  const usdc = registry.entries.find((x) => x.name === 'USDC')?.address
  let usdcNet = 0n
  if (usdc) {
    for (const e of parseEventLogs({ abi: erc20TransferAbi, logs: logs.filter((l) => isAddressEqual(l.address, usdc)) })) {
      if (isAddressEqual(e.args.to, safe)) usdcNet += e.args.value
      if (isAddressEqual(e.args.from, safe)) usdcNet -= e.args.value
    }
  }
  return { at: new Date(Number(blockTime) * 1000).toISOString(), gasWei: gas.toString(), fees, v: FACTS_VERSION, ...(vaultFlows.length ? { vaultFlows } : {}), ...(usdcNet !== 0n ? { usdcNet: usdcNet.toString() } : {}), ...(swap ? { swap } : {}) }
}

/**
 * An op with a transaction and no facts for that transaction yet, whatever its stored state: an engine op stored
 * `submitted` whose engine stopped before confirming it is still read here, and so is an owner op (a stop or a
 * withdrawal collects the positions' fees to the Safe too; its gas is the relayer's or a refund, not a userOp's, so
 * it counts no gas here: the relayer's side is in acc.sponsored). Finality is not taken from the state
 * but checked on the receipt itself (withReceipts: at or below the chain's `safe` block), so a reorged inclusion
 * is never frozen and an account stopped mid-confirmation still gets its op counted.
 */
export function needsFacts(op: StoredOp): boolean {
  if (!(op.opId.startsWith('eng-') || op.opId.startsWith('own-')) || !op.txHash) return false
  return op.facts?.txHash?.toLowerCase() !== op.txHash.toLowerCase() || (op.facts.v ?? 1) < FACTS_VERSION
}

/** A receipt not found this many times over at least GIVE_UP_MS stops holding the account's vault state as unknown. */
export const GIVE_UP_MISSES = 20
export const GIVE_UP_MS = 24 * 3_600_000

/** The op's receipt keeps failing (spec 012, #305 review): still retried, but no longer blocks `explained`; the account's vault yield is partial instead. */
export function gaveUp(op: StoredOp): boolean {
  const m = op.factsMisses
  // Misses count for the hash they were recorded against: a replaced transaction starts again.
  return !!m && m.txHash?.toLowerCase() === op.txHash?.toLowerCase() && m.count >= GIVE_UP_MISSES && Date.now() - m.first >= GIVE_UP_MS
}

/**
 * otto/mamoru#405: an op sent that never got its transaction stored, for GIVE_UP_MS: an engine op submitted while a
 * later engine op of the account landed (the EntryPoint nonce moved past it), or an owner op the owner signed (a stored owner op
 * is always signed: Operator.newOp). It may have landed unseen, so like a receipt given up on it no longer holds the
 * vault state as unknown: the account's vault yield is partial instead. One such engine op from 26 Sep kept every
 * vault yield row of an account unpriced from 12 Nov, which withheld every Stats series.
 */
export function lostSubmit(op: StoredOp, ops: readonly StoredOp[]): boolean {
  if (op.txHash) return false
  const at = Date.parse(op.updatedAt)
  if (!Number.isFinite(at) || Date.now() - at < GIVE_UP_MS) return false
  if (op.opId.startsWith('own-')) return op.state === 'submitted' || op.state === 'proposed'
  // The engine's own later op: owner transactions use the Safe's nonce, not the engine's EntryPoint nonce.
  return op.opId.startsWith('eng-') && op.state === 'submitted' && ops.some((o) => o.opId.startsWith('eng-') && o.state === 'confirmed' && !!o.txHash && Date.parse(o.updatedAt) > at)
}

/**
 * An engine or owner op on its way (no receipt read can exist yet): what it moves is not in any flow until it lands.
 * An engine proposal never sent is dropped by the next engine tick, which proposes a new op: once a later op of the
 * account has landed, the old proposal is not on its way. Kept unknown forever it held one beta account's vault yield
 * unpriced from 6 Nov, which withheld every Stats series.
 */
const inFlight = (op: StoredOp, ops: readonly StoredOp[]): boolean => {
  if (!(op.opId.startsWith('eng-') || op.opId.startsWith('own-')) || op.txHash) return false
  if (lostSubmit(op, ops)) return false
  if (op.state === 'submitted') return true
  if (op.state !== 'proposed') return false
  // Times compared as instants: stored ops mix second and millisecond precision, so their strings do not sort.
  const at = Date.parse(op.updatedAt)
  return !(op.opId.startsWith('eng-') && Number.isFinite(at) && ops.some((o) => o.state === 'confirmed' && Date.parse(o.updatedAt) > at))
}

/**
 * Facts read again for a newer layout keep what the old ones had priced: a price is frozen at the first snapshot after
 * the op, and today's would rewrite history.
 */
export function keepPrices(next: OpFacts, prev: OpFacts | undefined): OpFacts {
  if (!prev || prev.txHash?.toLowerCase() !== next.txHash?.toLowerCase()) return next
  const gas = prev.gasUsdc !== undefined && prev.gasWei === next.gasWei ? { gasUsdc: prev.gasUsdc } : {}
  if ((prev.v ?? 1) >= FACTS_VERSION) {
    // Same layout read again (a reorg check): a piece keeps its price only when it is the very same collect.
    const fees = next.fees.map((f) => {
      const same = prev.fees.find((o) => o.tokenId === f.tokenId && o.logIndex === f.logIndex && o.fee0 === f.fee0 && o.fee1 === f.fee1)
      return same?.usdc !== undefined ? { ...f, usdc: same.usdc } : f
    })
    return { ...next, fees, ...gas }
  }
  // An older layout: its per-position totals stay authoritative (#305 review). The re-read only adds where each collect
  // sits (log index): pieces are capped to the legacy amounts in log order, the remainder goes to the first piece, the
  // frozen price goes whole to the first piece and 0 to the rest, a position the old read had no fee for gets none, and
  // a legacy fee never priced is never priced now. Day totals, prices and the yield fee's base do not move.
  const fees: FeeFact[] = []
  for (const legacy of prev.fees) {
    const pieces = next.fees.filter((f) => f.tokenId === legacy.tokenId).sort((a, b) => (a.logIndex ?? 0) - (b.logIndex ?? 0))
    let r0 = BigInt(legacy.fee0)
    let r1 = BigInt(legacy.fee1)
    const out: FeeFact[] = []
    for (const p of pieces) {
      const c0 = BigInt(p.fee0) < r0 ? BigInt(p.fee0) : r0
      const c1 = BigInt(p.fee1) < r1 ? BigInt(p.fee1) : r1
      r0 -= c0
      r1 -= c1
      if (c0 === 0n && c1 === 0n) continue
      out.push({ tokenId: legacy.tokenId, pool: legacy.pool, fee0: c0.toString(), fee1: c1.toString(), ...(p.logIndex !== undefined ? { logIndex: p.logIndex } : {}) })
    }
    if (!out.length) {
      fees.push(legacy)
      continue
    }
    out[0] = { ...out[0]!, fee0: (BigInt(out[0]!.fee0) + r0).toString(), fee1: (BigInt(out[0]!.fee1) + r1).toString() }
    out.forEach((f, i) => fees.push(legacy.usdc !== undefined ? { ...f, usdc: i === 0 ? legacy.usdc : '0' } : { ...f, noLatePrice: true }))
  }
  return { ...next, fees, ...gas }
}

/** Sets `gasUsdc`, and `usdc` on every fee, when the snapshot can price them. Returns whether anything changed (the caller saves).
 * Gas is priced by the chain's native pool (chain.ts NATIVE_PRICE_POOLS: WETH/USDC on Base, WMON/USDC on Monad), the
 * native asset and its wrapped token sharing 18 decimals. */
export function priceFees(facts: OpFacts, pools: Snapshot['pools'], registry: Registry = baseRegistry): boolean {
  let changed = false
  const nativePool = nativePricePool(registry)
  const native = pools[nativePool]
  const wrapped = isChainId(registry.chainId) ? chainOf(registry.chainId).wrappedNative : 'WETH'
  if (facts.gasUsdc === undefined && native) {
    facts.gasUsdc = inUsdc(nativePool, wrapped, BigInt(facts.gasWei), native.sqrtPriceX96, registry).toString()
    changed = true
  }
  for (const f of facts.fees) {
    if (f.usdc !== undefined || f.noLatePrice) continue
    const state = pools[f.pool]
    if (!state) continue
    const e = registry.entries.find((x) => x.name === f.pool)
    if (!e?.token0 || !e.token1) continue
    f.usdc = (inUsdc(f.pool, e.token0, BigInt(f.fee0), state.sqrtPriceX96, registry) + inUsdc(f.pool, e.token1, BigInt(f.fee1), state.sqrtPriceX96, registry)).toString()
    changed = true
  }
  return changed
}

export type PositionReceiptWire = { tokenId: string; collected0: string; collected1: string; collectedUsdc?: string }
export type DayReceiptWire = {
  day: string
  gasWei: string
  /** otto/mamoru#380: the day's gas in raw USDC; absent while an op of the day is not priced yet. */
  gasUsdc?: string
  /** otto/mamoru#441: the day's realized swap slippage in raw USDC, signed (SwapFact). Absent: no swap with the figure that day (0). */
  slippageUsdc?: string
  /** Absent when a fee of the day is not priced yet: the reader leaves the column as it was. */
  collectedUsdc?: string
  positions: PositionReceiptWire[]
}

/**
 * otto/mamoru#423: several stored ops can carry facts of the same transaction (retries stored apart, an op stored without
 * its userOp hash, facts of an older layout next to a re-read). Each collect counts once, from its best copy.
 */
const txOf = (op: StoredOp): string | undefined => (op.facts?.txHash ?? op.txHash)?.toLowerCase()

/** `feeable`: every copy of the transaction was read in the yield fee's scope (#371): when in doubt, the owner is not charged. */
export type CountedFee = { op: StoredOp; facts: OpFacts; fee: FeeFact; feeable: boolean }

/** The userOp an op read alone (an engine op with its hash), or the whole transaction. */
const scopeOf = (op: StoredOp): string => (op.opId.startsWith('eng-') && op.userOpHash ? op.userOpHash.toLowerCase() : 'tx')

/** A collect's id inside its transaction: the log index, or for facts of the older layout its userOp, position, amounts and order. */
function collectIds(op: StoredOp): string[] {
  const facts = op.facts as OpFacts
  const legacy = (facts.v ?? 1) < FACTS_VERSION
  const nth = new Map<string, number>()
  return facts.fees.map((fee) => {
    if (!legacy && fee.logIndex !== undefined) return `${fee.logIndex}`
    const id = `${scopeOf(op)}:t${fee.tokenId}:${fee.fee0}:${fee.fee1}`
    const n = nth.get(id) ?? 0
    nth.set(id, n + 1)
    return `${id}:${n}`
  })
}

/**
 * The collects of `ops`, each once, and the days a transaction's copies leave unsettled. Copies of one transaction are
 * taken as one read:
 * - Copies of both layouts: the receipt is being read again (needsFacts re-reads every older-layout op).
 * - Only older-layout copies: a whole-transaction one holds what any userOp's own read found, so it is the read; else
 *   one copy per userOp.
 * - The read's copies are merged by collect, the price from the first copy that has one (each copy froze its own
 *   snapshot's price; the first is the closest to the transaction). Copies that disagree on a collect's amounts, or
 *   where one holds the 0 an older layout put on a position's later collects (keepPrices) and another a price, leave
 *   the transaction unsettled too.
 * An unsettled transaction counts its collects with no price and no fee, and its day is `pending`: the Worker keeps the
 * day as it has it and nothing is charged until the copies agree.
 */
export function distinctFees(ops: readonly StoredOp[]): { fees: CountedFee[]; pending: Set<string> } {
  const groups = new Map<string, StoredOp[]>()
  const fees: CountedFee[] = []
  const pending = new Set<string>()
  for (const op of ops) {
    if (!op.facts) continue
    const tx = txOf(op)
    if (!tx) {
      for (const fee of op.facts.fees) fees.push({ op, facts: op.facts, fee, feeable: op.facts.feeable === true })
      continue
    }
    groups.set(tx, [...(groups.get(tx) ?? []), op])
  }
  for (const group of groups.values()) {
    const current = group.filter((op) => (op.facts!.v ?? 1) >= FACTS_VERSION)
    let unsettled = current.length > 0 && current.length < group.length
    let read = current
    if (!read.length) {
      const whole = group.filter((op) => scopeOf(op) === 'tx')
      read = whole.length ? whole : group
    }
    const byId = new Map<string, CountedFee>()
    for (const op of read) {
      const ids = collectIds(op)
      op.facts!.fees.forEach((fee, i) => {
        const prev = byId.get(ids[i]!)
        if (!prev) return void byId.set(ids[i]!, { op, facts: op.facts!, fee, feeable: false })
        if (prev.fee.fee0 !== fee.fee0 || prev.fee.fee1 !== fee.fee1 || (prev.fee.usdc !== undefined && fee.usdc !== undefined && (prev.fee.usdc === '0') !== (fee.usdc === '0'))) unsettled = true
        else if (prev.fee.usdc === undefined && fee.usdc !== undefined) byId.set(ids[i]!, { op, facts: op.facts!, fee, feeable: false })
      })
    }
    if (unsettled) pending.add(group[0]!.facts!.at.slice(0, 10))
    const feeable = !unsettled && group.every((op) => op.facts!.feeable === true)
    for (const c of byId.values()) {
      const { usdc: _u, ...unpriced } = c.fee
      fees.push({ ...c, fee: unsettled ? unpriced : c.fee, feeable })
    }
  }
  return { fees, pending }
}

/**
 * otto/mamoru#423: gas per UTC day, each transaction once. Inside a transaction each userOp counts once (an engine op
 * reads only its own); an op that read the whole transaction (no userOp hash) holds all of the Safe's userOps, so the
 * transaction counts the larger of the two.
 */
type Gas = { wei: bigint; usdc: bigint | null }
const addGas = (x: Gas, y: Gas): Gas => ({ wei: x.wei + y.wei, usdc: x.usdc === null || y.usdc === null ? null : x.usdc + y.usdc })
const gasOf = (f: OpFacts): Gas => ({ wei: BigInt(f.gasWei), usdc: f.gasUsdc === undefined ? (BigInt(f.gasWei) === 0n ? 0n : null) : BigInt(f.gasUsdc) })

/** Gas per UTC day as wei and, when every counted op is priced (`gasUsdc`), as raw USDC (otto/mamoru#380: the Costs row). */
function dayGas(ops: readonly StoredOp[]): Map<string, Gas> {
  const days = new Map<string, Gas>()
  const txs = new Map<string, { day: string; whole: Gas; userOps: Map<string, Gas> }>()
  const zero: Gas = { wei: 0n, usdc: 0n }
  for (const op of ops) {
    const f = op.facts
    if (!f) continue
    const day = f.at.slice(0, 10)
    const gas = gasOf(f)
    const tx = txOf(op)
    if (!tx) {
      days.set(day, addGas(days.get(day) ?? zero, gas))
      continue
    }
    const t = txs.get(tx) ?? { day, whole: zero, userOps: new Map() }
    txs.set(tx, t)
    const own = op.opId.startsWith('eng-') ? op.userOpHash?.toLowerCase() : undefined
    if (own) {
      const seen = t.userOps.get(own) ?? zero
      // Copies of one transaction have equal wei: a priced copy must not lose to an unpriced one that came first.
      t.userOps.set(own, gas.wei > seen.wei || (gas.wei === seen.wei && seen.usdc === null) ? gas : seen)
    } else if (gas.wei > t.whole.wei || (gas.wei === t.whole.wei && t.whole.usdc === null)) t.whole = gas
  }
  for (const t of txs.values()) {
    let sum: Gas = zero
    for (const g of t.userOps.values()) sum = addGas(sum, g)
    // Equal wei (the same userOp read both ways): keep the priced one, an unpriced copy must not hide it.
    const pick = sum.wei > t.whole.wei || (sum.wei === t.whole.wei && t.whole.usdc === null && sum.usdc !== null) ? sum : t.whole
    days.set(t.day, addGas(days.get(t.day) ?? zero, pick))
  }
  return days
}

/**
 * otto/mamoru#441: realized swap slippage per UTC day, each userOp once (copies of one op's transaction: a retry stored
 * apart reads the same userOp). Swap facts exist only on an engine op read with its userOp hash.
 */
function daySlippage(ops: readonly StoredOp[]): Map<string, bigint> {
  const seen = new Set<string>()
  const days = new Map<string, bigint>()
  for (const op of ops) {
    const f = op.facts
    if (!f?.swap || !op.userOpHash) continue
    const id = op.userOpHash.toLowerCase()
    if (seen.has(id)) continue
    seen.add(id)
    const day = f.at.slice(0, 10)
    days.set(day, (days.get(day) ?? 0n) + BigInt(f.swap.usdc))
  }
  return days
}

/**
 * Per-day totals of one account's ops, oldest day first, the whole history: the Worker writes only the days whose
 * digest changed, so a day recovered late (a receipt read after an outage) is still delivered. Days with no op
 * that reached the chain are absent.
 */
export function dayReceipts(ops: readonly StoredOp[]): DayReceiptWire[] {
  const days = new Map<string, { gas: Gas; slippage: bigint | null; usdc: bigint; priced: boolean; positions: Map<string, { c0: bigint; c1: bigint; usdc: bigint; priced: boolean }> }>()
  const day = (d: string) => {
    const x = days.get(d) ?? { gas: { wei: 0n, usdc: 0n } as Gas, slippage: null, usdc: 0n, priced: true, positions: new Map() }
    days.set(d, x)
    return x
  }
  for (const [d, gas] of dayGas(ops)) day(d).gas = gas
  for (const [d, usdc] of daySlippage(ops)) day(d).slippage = usdc
  const { fees, pending } = distinctFees(ops)
  for (const d of pending) day(d).priced = false
  for (const { facts, fee } of fees) {
    const d = day(facts.at.slice(0, 10))
    const p = d.positions.get(fee.tokenId) ?? { c0: 0n, c1: 0n, usdc: 0n, priced: true }
    d.positions.set(fee.tokenId, p)
    p.c0 += BigInt(fee.fee0)
    p.c1 += BigInt(fee.fee1)
    if (fee.usdc === undefined) {
      p.priced = false
      d.priced = false
    } else {
      p.usdc += BigInt(fee.usdc)
      d.usdc += BigInt(fee.usdc)
    }
  }
  return [...days.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([day, d]) => ({
      day,
      gasWei: d.gas.wei.toString(),
      ...(d.gas.usdc !== null ? { gasUsdc: d.gas.usdc.toString() } : {}),
      ...(d.slippage !== null ? { slippageUsdc: d.slippage.toString() } : {}),
      ...(d.priced ? { collectedUsdc: d.usdc.toString() } : {}),
      positions: [...d.positions.entries()].map(([tokenId, p]) => ({ tokenId, collected0: p.c0.toString(), collected1: p.c1.toString(), ...(p.priced ? { collectedUsdc: p.usdc.toString() } : {}) })),
    }))
}

/** What the snapshot wrapper needs from the operator: every account it has stored (stopped ones too), and a way to persist them. */
export type ReceiptSource = {
  accounts(): { accountKey: string; safe: Address; ops: StoredOp[]; /** otto/mamoru#380: USDC sent to the Safe from outside (deposits.ts), for the flows on the wire. */ deposits?: DepositRow[] }[]
  save(): void
  /** otto/mamoru#371: whether the account is in the yield fee's scope now. Absent: never (no fee on this chain). */
  feeScope?(accountKey: string): boolean
  /** otto/mamoru#519: the account's principal scan (principal-scan.ts), kept on its state; absent: no scan on this chain. */
  principalScan?: { get(accountKey: string): PrincipalScan | undefined; set(accountKey: string, s: PrincipalScan): void; start(accountKey: string): bigint | null }
}

export type ReceiptReader = (txHash: Hex) => Promise<{ logs: Log[]; blockNumber: bigint } | null>
export type BlockTimeReader = (block: bigint) => Promise<bigint>
/** The chain's `safe` block number: a receipt at or below it is final. */
export type SafeBlockReader = () => Promise<bigint>

/** Receipts read per snapshot tick at most: a backfill of old ops spreads over a few ticks instead of one burst. */
export const FACTS_PER_TICK = 20

/** spec 012 HRV-R5: one fee income event; `id` = `<txHash>:<logIndex>`, `t` = block time (unix s). */
export type IncomeEventWire = { id: string; t: number; source: 'harvest' | 're-range'; usdc?: string }
export type VaultFlowWire = VaultFlow & { id: string; t: number; block?: number }
/**
 * spec 012 HRV-R5: every vault flow of the account and, per vault, the shares those flows explain (deposits − withdraws).
 * `explained` is null while any op of the account still waits for its receipt: until then the sum may be short.
 */
/** `incomplete`: a receipt was given up on (gaveUp), so `explained` may be short: the Worker counts the vault as partial. */
export type AccountVaultWire = { flows: VaultFlowWire[]; explained: Record<string, string> | null; incomplete?: true }
/** otto/mamoru#380: `flows` are the account's external USDC flows (flows.ts), whole as the operator keeps them. */
export type AccountReceiptsWire = { safe: string; days: DayReceiptWire[]; events?: IncomeEventWire[]; vault?: AccountVaultWire; flows?: FlowWire[]; /** otto/mamoru#438: what the operator vouches of those flows (flow-cover.ts). */ cover?: FlowCoverWire; /** otto/mamoru#519: principal in and out of positions (principal.ts). */ principal?: AccountPrincipalWire }

/** otto/mamoru#519: the op's principal from the receipt just read; recording only, so a failure leaves the op as it was. */
function recordPrincipal(op: StoredOp, txHash: Hex, r: { logs: Log[]; blockNumber: bigint }, t: bigint, safe: Address, registry: Registry): void {
  try {
    const logs = ownLogs(r.logs, safe, op.opId.startsWith('eng-') ? op.userOpHash : undefined, registry)
    op.principal = principalOf(txHash, logs ?? [], safe, new Date(Number(t) * 1000).toISOString(), r.blockNumber, registry)
  } catch (e) {
    console.error(`yield-receipts: ${op.opId} principal not recorded`, e instanceof Error ? e.message : String(e))
  }
}

/** The fee events of stored ops with facts of the current layout; an op's step says whether it was a harvest. */
export function incomeEvents(ops: readonly StoredOp[]): IncomeEventWire[] {
  // otto/mamoru#423: one event per collect, from the same copy the day receipts count (a retry or an op stored without
  // its userOp hash reads the same transaction).
  const out: (IncomeEventWire & { block: number; logIndex: number })[] = []
  for (const { op, facts: f, fee } of distinctFees(ops).fees) {
    if (!f.txHash || (f.v ?? 1) < FACTS_VERSION || fee.logIndex === undefined) continue
    const t = Math.floor(Date.parse(f.at) / 1000)
    out.push({ id: `${f.txHash.toLowerCase()}:${fee.logIndex}`, t, source: op.step === 'harvest' ? 'harvest' : 're-range', ...(fee.usdc !== undefined ? { usdc: fee.usdc } : {}), block: Number(f.block ?? 0), logIndex: fee.logIndex })
  }
  return out.sort((a, b) => a.t - b.t || a.block - b.block || a.logIndex - b.logIndex).map(({ block: _b, logIndex: _l, ...e }) => e)
}

/** spec 012 HRV-R5: the account's vault flows, oldest first, and the shares they explain per vault. */
export function vaultWire(ops: readonly StoredOp[]): AccountVaultWire | undefined {
  // One flow per id (two stored ops can read the same transaction), in chain order: block, then log index.
  const byId = new Map<string, VaultFlowWire>()
  for (const op of ops) {
    const f = op.facts
    if (!f?.txHash || (f.v ?? 1) < FACTS_VERSION) continue
    const t = Math.floor(Date.parse(f.at) / 1000)
    for (const v of f.vaultFlows ?? []) {
      const id = `${f.txHash.toLowerCase()}:${v.logIndex}`
      if (!byId.has(id)) byId.set(id, { ...v, id, t, block: Number(f.block ?? 0) })
    }
  }
  const flows = [...byId.values()]
  // Unknown while a receipt is due (not given up on) or an engine op is on its way; a receipt given up on makes it partial.
  const pending = ops.some((o) => (needsFacts(o) && !gaveUp(o)) || inFlight(o, ops))
  const incomplete = ops.some((o) => (needsFacts(o) && gaveUp(o)) || lostSubmit(o, ops))
  // No flow read yet but receipts still due: say "unknown", not "none", or a vault held since before would count as unexplained-zero.
  if (!flows.length) return pending ? { flows, explained: null } : incomplete ? { flows, explained: {}, incomplete: true } : undefined
  flows.sort((a, b) => a.t - b.t || (a.block ?? 0) - (b.block ?? 0) || a.logIndex - b.logIndex)
  const explained: Record<string, bigint> = {}
  for (const v of flows) explained[v.vault] = (explained[v.vault] ?? 0n) + (v.kind === 'deposit' ? BigInt(v.shares) : -BigInt(v.shares))
  return { flows, explained: pending ? null : Object.fromEntries(Object.entries(explained).map(([k, n]) => [k, (n < 0n ? 0n : n).toString()])), ...(incomplete && !pending ? { incomplete: true as const } : {}) }
}

/**
 * Reads facts for up to FACTS_PER_TICK ops that need them, prices what the snapshot can, and adds `receipts` for
 * every stored account with an op, whether or not the snapshot read its Safe (an account stopped right after an op
 * still gets that op counted). A receipt counts only once its block is at or below the chain's `safe` block; until
 * then, or when it cannot be read (RPC error, not found, reorged out), the op is tried again later. Ops are taken
 * least recently tried first (`tried`, kept by the caller across ticks), so receipts that keep failing go to the
 * back instead of using every tick. Nothing here throws into the snapshot loop.
 */
export async function withReceipts(snapshot: Snapshot, source: ReceiptSource, readReceipt: ReceiptReader, blockTime: BlockTimeReader, safeBlock: SafeBlockReader, tried: Map<string, number> = new Map(), registry: Registry = baseRegistry, scan?: Pick<ScanDeps, 'logs' | 'finalized'>): Promise<Snapshot & { receipts: AccountReceiptsWire[] }> {
  const accounts = source.accounts()
  const due = accounts
    .flatMap((a) => a.ops.filter(needsFacts).map((op) => ({ a, op, key: `${a.accountKey}:${op.opId}` })))
    .sort((x, y) => (tried.get(x.key) ?? -1) - (tried.get(y.key) ?? -1))
    .slice(0, FACTS_PER_TICK)
  // otto/mamoru#519: ops whose facts were read before the principal was recorded, read once more for it alone, with what
  // this tick's budget leaves. Their facts are not touched; a failure is logged and tried again on a later tick.
  const backfill = accounts
    .flatMap((a) => a.ops.filter((o) => !needsFacts(o) && needsPrincipal(o)).map((op) => ({ a, op, key: `p:${a.accountKey}:${op.opId}` })))
    .sort((x, y) => (tried.get(x.key) ?? -1) - (tried.get(y.key) ?? -1))
    .slice(0, Math.max(0, FACTS_PER_TICK - due.length))
  let changed = false
  let safe: bigint | null = null
  if (due.length || backfill.length) {
    try {
      safe = await safeBlock()
    } catch (e) {
      console.error('yield-receipts: safe block not read', e instanceof Error ? e.message : String(e))
    }
  }
  const times = new Map<bigint, bigint>()
  for (const { a, op, key } of safe === null ? [] : due) {
    tried.set(key, Date.now())
    try {
      const txHash = op.txHash as Hex
      const r = await readReceipt(txHash)
      if (!r) {
        const same = op.factsMisses?.txHash?.toLowerCase() === txHash.toLowerCase()
        op.factsMisses = { txHash, count: (same ? op.factsMisses!.count : 0) + 1, first: same ? op.factsMisses!.first : Date.now() }
        changed = true
        continue
      }
      if (r.blockNumber > safe!) continue
      const t = times.get(r.blockNumber) ?? (await blockTime(r.blockNumber))
      times.set(r.blockNumber, t)
      const read: OpFacts = { txHash, ...factsFromLogs(r.logs, a.safe, t, op.opId.startsWith('eng-') ? op.userOpHash : undefined, registry, swapQuoteOf(op)), block: r.blockNumber.toString() }
      // A layout upgrade keeps the old fee scope too: it was decided when the facts were first taken (#371).
      const upgrade = op.facts?.txHash?.toLowerCase() === txHash.toLowerCase()
      const feeable = upgrade ? op.facts!.feeable === true : !!(op.feeScoped && source.feeScope?.(a.accountKey))
      op.facts = { ...keepPrices(read, op.facts), ...(feeable ? { feeable: true as const } : {}) }
      recordPrincipal(op, txHash, r, t, a.safe, registry)
      delete op.factsMisses
      tried.delete(key)
      changed = true
    } catch (e) {
      console.error(`yield-receipts: ${a.accountKey.slice(0, 8)} ${op.opId} receipt not read`, e instanceof Error ? e.message : String(e))
    }
  }
  if (safe !== null) {
    for (const { a, op, key } of backfill) {
      tried.set(key, Date.now())
      try {
        const txHash = op.txHash as Hex
        const r = await readReceipt(txHash)
        if (!r || r.blockNumber > safe) continue
        const t = times.get(r.blockNumber) ?? (await blockTime(r.blockNumber))
        times.set(r.blockNumber, t)
        recordPrincipal(op, txHash, r, t, a.safe, registry)
        changed = true
      } catch (e) {
        console.error(`yield-receipts: ${a.accountKey.slice(0, 8)} ${op.opId} principal not read`, e instanceof Error ? e.message : String(e))
      }
    }
  }
  // otto/mamoru#519: the principal scan of the chain's history, one Safe per tick (least recently stepped first), with what
  // the receipt budget leaves for its receipt and block reads. Resumable: the cursor moves only with a whole window.
  if (scan && source.principalScan) {
    const ps = source.principalScan
    const pending = accounts.filter((a) => !ps.get(a.accountKey)?.caught || (scanTicks.get(a.accountKey) ?? 0) + SCAN_REFRESH_MS < Date.now())
    const next = pending.sort((x, y) => (scanTicks.get(x.accountKey) ?? 0) - (scanTicks.get(y.accountKey) ?? 0))[0]
    if (next) {
      scanTicks.set(next.accountKey, Date.now())
      try {
        const start = ps.get(next.accountKey) ?? (() => {
          const b = ps.start(next.accountKey)
          return b === null ? null : { from: b.toString(), through: null, caught: false, tokens: {}, moves: [] }
        })()
        if (start) {
          const used = { left: Math.max(0, FACTS_PER_TICK - due.length - backfill.length) }
          const after = await scanStep(start, next.safe, registry, { ...scan, receipt: readReceipt, blockTime }, used)
          if (after !== start) {
            ps.set(next.accountKey, after)
            changed = true
          }
        }
      } catch (e) {
        console.error(`yield-receipts: ${next.accountKey.slice(0, 8)} principal scan`, e instanceof Error ? e.message : String(e))
      }
    }
  }
  for (const a of accounts) for (const op of a.ops) if (op.facts && priceFees(op.facts, snapshot.pools, registry)) changed = true
  if (changed) source.save()
  const receipts = accounts
    .map((a) => {
      const events = incomeEvents(a.ops)
      const vault = vaultWire(a.ops)
      const flows = accountFlows(a.deposits, a.ops)
      const principal = principalWire(a.ops, (o) => inFlight(o, a.ops) || lostSubmit(o, a.ops) || gaveUp(o), scan && source.principalScan ? (source.principalScan.get(a.accountKey) ?? null) : undefined)
      return { safe: a.safe, days: dayReceipts(a.ops), ...(events.length ? { events } : {}), ...(vault ? { vault } : {}), ...(flows.length ? { flows } : {}), ...(principal ? { principal } : {}) }
    })
    // An account with no day yet still goes out when its vault state is unknown: "pending" must reach the Worker, not "none".
    .filter((r) => r.days.length > 0 || r.vault !== undefined || r.events !== undefined || r.flows !== undefined || r.principal !== undefined)
  return { ...snapshot, receipts }
}
