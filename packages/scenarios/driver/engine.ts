import { encodeFunctionData, getAddress, isAddressEqual, keccak256, pad, parseAbi, parseEventLogs, toFunctionSelector, toHex, zeroHash, type Hex, type Log, type PublicClient } from 'viem'
import type { LocalAccount } from 'viem/accounts'
import { ReasonError, type Address, type ReasonCode } from '@mamoru/domain'
import { amountsOf, decide, outOfRangeSinceOf, placedOf, safeSavings, twapFloor, withOutOfRangeSince, type Decision, type Observation, type Proposal, type SessionObs, type BridgeLimit } from '@mamoru/decide'
import { signBlocker } from '@mamoru/journal'
import { hasIncrease, hasManageAny, TWAP_SHORT_WINDOW_SECONDS, type GasCaps, type PolicyVersion, type SessionGrant } from '@mamoru/policy'
import { assertPinnedCode, baseRegistry, address, entry, entryPointV07Abi, erc20Abi, erc4626Abi, isDeployed, mamoruActionPolicyV2Abi, nonfungiblePositionManagerAbi, smartSessionAbi, tokenMessengerV2Abi, uniswapV3PoolAbi, type Registry, type RegistryName } from '@mamoru/registry'
import {
  Batch,
  contractRead,
  multicall3Of,
  depositsCursor,
  historyCursor,
  historyFloor,
  type HistoryCursor,
  type HistoryLean,
  storeHistoryCursor,
  type StoredHistoryCursor,
  isSafeAndCanonical,
  observe,
  observeGuardHistory,
  SharedGuardReads,
  principalOwedBefore,
  readPositionHistory,
  type ChainPositionEvent,
  readUserOpEvent,
  type UserOpEventRead,
  rpcClient,
  simulateFromEntryPoint,
  type GuardSeries,
  type ObserveInput,
  type PoolStateCache,
  type Simulation,
} from '@mamoru/rpc'
import { BundlerClient, BundlerRpcError } from '@mamoru/erc4337'
import { SessionLedger, precheck, type ActionPolicyPoolConfig } from '@mamoru/account/precheck'
import { draftUserOp, executeCallData, handleOpsData, sessionNonceKey, signSessionUserOp, useModeSignature, userOpHash, type GasSettings } from '@mamoru/account/sessions'
import type { Execution } from '@mamoru/account/safe'
import { A1BatchError, a1ExpiresAt, buildA1Batch, type A1Intent } from '@mamoru/account/one-auth'
import { policyIncrease, uniswapV3, type UniswapV3, type V3Call } from '@mamoru/uniswap-v3'
import { minOut, PROVIDE_TOLERANCE_TICKS, providedAt, quoteProvide } from '@mamoru/uniswap-v3/quote'
import { diverges, swapMinimum, twapFloor as deviationFloor, twapTickAt } from '@mamoru/uniswap-v3/twap'
import { DEFAULT_BAND_FACTOR_BPS, decreaseMinsInRange, exitRange as v4ExitRange, oracleFromObserve, priceRange, swapBoundsInRange, type OracleRead, type PriceAnchor, type PriceRange } from '@mamoru/uniswap-v3/policy-bounds'
import { applyPrincipal, harvestRow, ledgerTotal, positionEvents, type Pair, type SavingsLogRow } from '@mamoru/projector'
import { MemoryJournal, type DecisionRecord, type OpRecord } from './journal.ts'

/** Spec 007 (#151) T4: the two MamoruActionPolicy views precheck's mirror needs that are not already read for T3's
 * bounds (`swapBounds`/`decreaseMins`, which the engine never calls directly — see `@mamoru/uniswap-v3/policy-bounds`'s
 * TS port). `spendOf` returns the `Spend` struct as one named tuple, same pattern as `findModule` elsewhere in this
 * codebase (`packages/scenarios/action-policy/v4-grant.ts`). T6: the token-bucket `Spend`. */
const mamoruActionPolicyReadAbi = parseAbi([
  'struct Spend { uint64 generation; uint64 updatedAt; bool in1; uint128 debt; uint128 total; }',
  'function spendOf(address account, address pool) view returns (Spend)',
  'function generationOf(address account) view returns (uint64)',
  'function admittedPool(address account, uint256 tokenId) view returns (address)',
])

/** Spec 007 T6: `observe` with the raw `secondsPerLiquidityCumulativeX128s`, which `twapTickAt` (one window, no
 * liquidity) does not return — `poolOracle` below needs both windows' harmonic-mean liquidity. */
const observeAbi = parseAbi(['function observe(uint32[] secondsAgos) view returns (int56[] tickCumulatives, uint160[] secondsPerLiquidityCumulativeX128s)'])
import { reconcileReceipt } from './receipt.ts'
import { checkHarvestCollect, collectPairs, type HarvestCollectVerdict } from './harvest-collect.ts'


/** Monad: no reachable provider serves eth_simulateV1 since 20 Nov 2026 (otto/mamoru#429). */
const MONAD_CHAIN_ID = 143
/**
 * otto/mamoru#429: kinds whose simulation checks (deltaMismatch, vaultMismatch) read only balance deltas, the position
 * count and the revert, never an event, so the eth_call reader's run (no logs) checks them exactly. harvest and
 * bridge_out read events and are left out.
 */
const READER_SAFE_KINDS: ReadonlySet<Proposal['kind']> = new Set(['enter_swap', 'enter_mint', 'increase_liquidity', 'rerange', 'reduce', 'vault_deposit', 'vault_redeem'])
/**
 * Gas limits of every engine userOp. Their sum is the budget `decide` prices for the harvest cost. otto/mamoru#348: they
 * fit a V4 session's A1 batches under MamoruGasPolicyV2's Base caps (verification 3M, call 2M, preVerification 200k).
 * Measured on a Base fork at block 53,140,000, cold, in the builder's shape (contracts/action-policy/test/A1GasFork.t.sol):
 * handleOps / execution / validation + EntryPoint, in thousands of gas: swap 1,111 / 790 / 321; mint 1,457 / 1,117 / 340;
 * increase 1,196 / 858 / 338; harvest 350 / 140 / 210; reduce 644 / 390 / 254; re-range exit 659 / 383 / 277;
 * registerRemote 423 / 223 / 200; bridge 555 / 283 / 271; announceReady 357 / 164 / 192; relayMessage 438 / 230 / 208;
 * vault deposit 898 / 629 / 269; vault redeem 779 / 510 / 269. Largest execution 1.12M (mint), largest validation 340k.
 * The gas policy charges the limits, not the use, so a V4 op does not carry these: V4_OP_GAS sizes each kind.
 */
export const LAB_GAS_LIMITS = { verificationGasLimit: 3_000_000n, callGasLimit: 2_000_000n, preVerificationGas: 100_000n } as const
export const MAX_PRIORITY_FEE_PER_GAS = 1_000_000n
/**
 * The gas of an engine userOp at `baseFee`: maxFeePerGas = 2 x basefee + priority, as always. Spec 007 T7: under a
 * v4 session's MamoruGasPolicy `caps`, maxFeePerGas is clamped to the cap while basefee + priority still fits under
 * it, and `null` (wait) when it does not; the fixed limits and priority fee are under the caps by construction.
 * Without caps (every live policy): exactly today's settings.
 */
export function engineGas(baseFee: bigint, caps?: GasCaps): GasSettings | null {
  const want = baseFee * 2n + MAX_PRIORITY_FEE_PER_GAS
  const gas: GasSettings = { ...LAB_GAS_LIMITS, maxFeePerGas: want, maxPriorityFeePerGas: MAX_PRIORITY_FEE_PER_GAS }
  if (!caps) return gas
  if (
    LAB_GAS_LIMITS.verificationGasLimit > caps.maxVerificationGasLimit || LAB_GAS_LIMITS.callGasLimit > caps.maxCallGasLimit ||
    LAB_GAS_LIMITS.preVerificationGas > caps.maxPreVerificationGas || MAX_PRIORITY_FEE_PER_GAS > caps.maxPriorityFeePerGas
  ) return null
  if (want <= caps.maxFeePerGas) return gas
  if (baseFee + MAX_PRIORITY_FEE_PER_GAS > caps.maxFeePerGas) return null
  return { ...gas, maxFeePerGas: caps.maxFeePerGas }
}

/**
 * viem's errors for a request that got no usable answer: no response in time, a failed HTTP exchange, a closed socket,
 * a rate limit, and a provider that answered that it failed (-32603 internal error, -32002 resource unavailable: live
 * 4 Nov on Monad, a harvest held the slot again after "An internal error was received."). Never a revert or a refusal.
 */
const TRANSPORT_ERRORS = new Set(['TimeoutError', 'HttpRequestError', 'SocketClosedError', 'WebSocketRequestError', 'LimitExceededRpcError', 'InternalRpcError', 'ResourceUnavailableRpcError'])

/**
 * JSON-RPC codes of a request the provider could not take as sent (parse error, invalid request, unknown method, invalid
 * params): ours to fix, never retried blindly.
 */
const REQUEST_ERROR_CODES = new Set([-32700, -32600, -32601, -32602])

/**
 * A provider's answer that it failed with a code viem has no class for (a 429 rate limit, a -32007..-32099 server
 * error): viem throws its bare RpcRequestError ("RPC Request failed."). Live 11 Nov on Base: an eth_getLogs of a harvest
 * answered so kept seven accounts' slots until a restart. Only when viem mapped nothing: a mapped class decides by itself.
 */
function unmappedProviderFailure(chain: unknown[]): boolean {
  if (chain.some((x) => /RpcError$/.test(String((x as { name?: unknown })?.name)))) return false
  return chain.some((x) => {
    const { name, code } = (x ?? {}) as { name?: unknown; code?: unknown }
    return name === 'RpcRequestError' && typeof code === 'number' && !REQUEST_ERROR_CODES.has(code)
  })
}

/** The error and its `.cause` chain (bounded: a cyclic chain ends). */
function causeChain(e: unknown): unknown[] {
  const out: unknown[] = []
  for (let x: unknown = e; x && out.length < 8 && !out.includes(x); x = (x as { cause?: unknown }).cause) out.push(x)
  return out
}

/** viem's errors for a call that reverted: a revert is deterministic, never a provider failure. */
const REVERT_ERRORS = new Set(['ExecutionRevertedError', 'ContractFunctionRevertedError'])

/** A revert anywhere in the chain: by error class, by revert data, or by the node's words (some report one as -32603). */
function revertIn(chain: unknown[]): boolean {
  return chain.some((x) => {
    const { name, data, details, message } = (x ?? {}) as { name?: unknown; data?: unknown; details?: unknown; message?: unknown }
    if (REVERT_ERRORS.has(name as string)) return true
    if (typeof data === 'string' && /^0x[0-9a-fA-F]+$/.test(data) && data.length > 2) return true
    if (typeof data === 'object' && data !== null && typeof (data as { data?: unknown }).data === 'string' && ((data as { data: string }).data.length > 2)) return true
    return /revert/i.test(String(details ?? '')) || /revert/i.test(String(message ?? ''))
  })
}

/**
 * Whether a proposal repeats the last discarded op (same premise): it is not proposed again until the premise changes.
 * otto/mamoru#392: not after a discard the provider caused (OBS_RPC_UNAVAILABLE, #357): that op was freed to be retried,
 * and a harvest's premise does not change between reviews. Live 12 Nov on Base: six accounts decided DECIDE_HARVEST on
 * every review with no op after one such discard.
 */
export function repeatsDiscard(last: Pick<OpRecord, 'premiseHash' | 'stateCode'> | undefined, premiseHash: string): boolean {
  return !!last && last.premiseHash === premiseHash && last.stateCode !== 'OBS_RPC_UNAVAILABLE'
}

/**
 * Why a proposal opens no op this review, or undefined when it runs: REVIEW_DEDUPED when it repeats a discard or is
 * backed off (`repeated`) or the spend gate refuses it, RELAYER_NATIVE_LOW when the relayer cannot pay its bundle
 * (otto/mamoru#412). The relayer is asked before the spend gate, so a held proposal takes no spending room, and the
 * spend gate is asked last; a relayer check that throws lets the proposal through (the send then fails as before).
 */
export async function heldBy(proposal: Proposal | null | undefined, repeated: boolean, gates: { relayerShort?: () => Promise<string | null>; spendGate?: (p: Proposal) => boolean }): Promise<DecisionRecord['code']> {
  if (!proposal) return undefined
  if (repeated) return 'REVIEW_DEDUPED'
  if (gates.relayerShort && (await gates.relayerShort().catch(() => null))) return 'RELAYER_NATIVE_LOW'
  return gates.spendGate?.(proposal) === false ? 'REVIEW_DEDUPED' : undefined
}

/** otto/mamoru#357: a throw that is the provider not answering (anywhere in its cause chain), not a bug, a refusal or a revert. */
export function isTransportError(e: unknown): boolean {
  const chain = causeChain(e)
  return !revertIn(chain) && (chain.some((x) => TRANSPORT_ERRORS.has((x as { name?: unknown })?.name as string)) || unmappedProviderFailure(chain))
}

/**
 * otto/mamoru#357: the first line of a throw, and for a viem request error (anywhere in its cause chain) the JSON-RPC
 * methods of its request body (a batch carries several), so the journal says which read timed out. Never the URL.
 */
export function thrownSummary(e: unknown): string {
  // Total: it runs inside a catch, where an odd thrown value (a throwing getter, a revoked Proxy) must not throw again.
  try {
    const first = (e as Error)?.message?.split('\n')[0] ?? String(e)
    const bodies = causeChain(e).flatMap((x) => {
      const meta = (x as { metaMessages?: unknown })?.metaMessages
      return Array.isArray(meta) ? meta.filter((m): m is string => typeof m === 'string' && m.startsWith('Request body:')) : []
    })
    const methods = [...new Set(bodies.flatMap((b) => [...b.matchAll(/"method":"([A-Za-z0-9_]+)"/g)].map((m) => m[1])))]
    // The provider's JSON-RPC code, so an answer viem has no class for says which it was.
    const code = (causeChain(e).find((x) => (x as { name?: unknown })?.name === 'RpcRequestError') as { code?: unknown } | undefined)?.code
    const notes = [...methods, ...(typeof code === 'number' ? [`code ${code}`] : [])]
    return notes.length ? `${first} (${notes.join(', ')})` : first
  } catch {
    return 'an unreadable thrown value'
  }
}

/** What a V4 op's gas limits are sized by (decide's proposal kinds, exits together). */
export type V4OpKind = 'swap' | 'mint' | 'increase' | 'exit' | 'harvest' | 'bridge' | 'vault' | 'registerRemote' | 'announceReady' | 'relayMessage'
export type GasLimits = { verificationGasLimit: bigint; callGasLimit: bigint; preVerificationGas: bigint }

/** The V4 op kind of an engine proposal. */
export function v4OpKind(kind: Proposal['kind']): V4OpKind {
  switch (kind) {
    case 'enter_swap':
      return 'swap'
    case 'enter_mint':
      return 'mint'
    case 'increase_liquidity':
      return 'increase'
    case 'rerange':
    case 'reduce':
      return 'exit'
    case 'harvest':
      return 'harvest'
    case 'bridge_out':
      return 'bridge'
    case 'vault_deposit':
    case 'vault_redeem':
      return 'vault'
  }
}

const lim = (v: number, c: number, p: number): GasLimits => ({ verificationGasLimit: BigInt(v), callGasLimit: BigInt(c), preVerificationGas: BigInt(p) })

/**
 * Review of #247, gas-rate sizing (operator side; MamoruGasPolicyV2 is unchanged): the gas policy charges each op its
 * LIMITS x maxFeePerGas against the chain's G per window (V4_GAS_RATE_BY_CHAIN), so a V4 op carries limits sized from
 * the A1 fork measurements (see LAB_GAS_LIMITS), not the 5.1M of LAB_GAS_LIMITS. Base: verification 500k over a
 * measured 190-340k (validation + EntryPoint); call gas ~1.5x the measured execution; vault: the measured deposit
 * (execution 629k, rest 269k) and redeem (execution 510k, rest 269k) plus 50 %; announceReady (execution 164k, rest
 * 192k) and relayMessage (execution 230k, rest 208k) for the operator's lane-1 ops (A1GasFork.t.sol). A chain that charges the gas limit
 * (Monad) resizes the call gas from the simulation (tightUserOpGas) and keeps TIGHT_VERIFICATION_GAS; these are its
 * starting limits. Monad fork (revm's schedule, V4RemoteFork.t.sol): the remote's swap 917k and bridge home 514k of
 * handleOps, close to Base's; Monad's own node charges cold state more (TIGHT_VERIFICATION_GAS), hence 1M of
 * verification there.
 */
export const V4_OP_GAS: Readonly<Record<number, Readonly<Record<V4OpKind, GasLimits>>>> = {
  8453: {
    swap: lim(500_000, 1_200_000, 100_000),
    mint: lim(500_000, 1_700_000, 100_000),
    increase: lim(500_000, 1_300_000, 100_000),
    exit: lim(500_000, 600_000, 100_000),
    harvest: lim(500_000, 250_000, 100_000),
    bridge: lim(500_000, 450_000, 100_000),
    vault: lim(410_000, 950_000, 100_000),
    registerRemote: lim(500_000, 350_000, 100_000),
    announceReady: lim(500_000, 250_000, 100_000),
    relayMessage: lim(500_000, 350_000, 100_000),
  },
  143: {
    swap: lim(1_000_000, 1_200_000, 100_000),
    mint: lim(1_000_000, 1_700_000, 100_000),
    increase: lim(1_000_000, 1_300_000, 100_000),
    exit: lim(1_000_000, 600_000, 100_000),
    harvest: lim(1_000_000, 250_000, 100_000),
    bridge: lim(1_000_000, 450_000, 100_000),
    vault: lim(1_000_000, 950_000, 100_000),
    registerRemote: lim(1_000_000, 350_000, 100_000),
    announceReady: lim(1_000_000, 250_000, 100_000),
    relayMessage: lim(1_000_000, 350_000, 100_000),
  },
}

/**
 * The highest maxFeePerGas a V4 op signs, per chain: Base 0.03 gwei (basefee ~0.005 gwei today), Monad 102 gwei (its
 * basefee sits at the 100 gwei floor). Above it (basefee + priority over it) the engine waits rather than sign.
 *
 * Ops a day at the ceiling, G / (sum of the limits x ceiling), V4_GAS_RATE_BY_CHAIN:
 *  - Base (G = 0.002 ETH): swap 37, mint 29, increase 35, exit 55, harvest 78, bridge 63, vault 45, registerRemote 70,
 *    announceReady 78, relayMessage 70.
 *  - Monad (G = 5 MON, raised from 1 MON before T8 for this; starting limits, the call gas is then resized from the
 *    simulation): swap 21, mint 17, increase 20, exit 29, harvest 36, bridge 32, vault 24, registerRemote 34,
 *    announceReady 36, relayMessage 34.
 */
export const V4_MAX_FEE_BY_CHAIN: Readonly<Record<number, bigint>> = { 8453: 30_000_000n, 143: 102_000_000_000n }

/**
 * The gas of a V4 engine op: its kind's limits (V4_OP_GAS) and maxFeePerGas = min(2 x basefee + priority, the chain's
 * ceiling); null (wait) when basefee + priority is over the ceiling, or a limit or the fee is over the session's caps.
 * A chain with no V4 row keeps engineGas.
 */
export function v4EngineGas(kind: V4OpKind, chainId: number, baseFee: bigint, caps?: GasCaps): GasSettings | null {
  const limits = V4_OP_GAS[chainId]?.[kind]
  const ceiling = V4_MAX_FEE_BY_CHAIN[chainId]
  if (!limits || ceiling === undefined) return engineGas(baseFee, caps)
  if (baseFee + MAX_PRIORITY_FEE_PER_GAS > ceiling) return null
  const want = baseFee * 2n + MAX_PRIORITY_FEE_PER_GAS
  const maxFeePerGas = want < ceiling ? want : ceiling
  if (caps && (limits.verificationGasLimit > caps.maxVerificationGasLimit || limits.callGasLimit > caps.maxCallGasLimit || limits.preVerificationGas > caps.maxPreVerificationGas || MAX_PRIORITY_FEE_PER_GAS > caps.maxPriorityFeePerGas || maxFeePerGas > caps.maxFeePerGas)) return null
  return { ...limits, maxFeePerGas, maxPriorityFeePerGas: MAX_PRIORITY_FEE_PER_GAS }
}
const OP_GAS_UNITS = LAB_GAS_LIMITS.verificationGasLimit + LAB_GAS_LIMITS.callGasLimit + LAB_GAS_LIMITS.preVerificationGas

/**
 * otto/mamoru#61: on a chain that charges the gas LIMIT (Monad, `gasModel: 'gas_limit'`) the bundler's handleOps pays
 * for every unit the userOp declares, used or not, and the EntryPoint keeps 10% of unused execution gas. There the
 * limits come from the simulation the engine already runs, plus this stated margin, never from LAB_GAS_LIMITS:
 * - callGasLimit: the gas the account's execute used from the EntryPoint (`simulateFromEntryPoint`), x 5/4 + 30,000
 *   (the 63/64 rule over the nested calls of a mint or a swap, and state that moves between simulation and inclusion);
 * - verificationGasLimit: TIGHT_VERIFICATION_GAS, the SmartSession use-mode validation of one Mamoru session plus the
 *   prefund transfer. A local fork (revm, Ethereum's gas schedule) under-measures Monad: Rowan's first swap of his own
 *   Monad Safe (1 Nov, MamoruActionPolicyV3 setup mode, whose first swap reads slot0, ticks and observe in validation)
 *   used 395,733 in revm but needs between 500k and 600k on Monad's real node (eth_call of the same handleOps: 500k
 *   AA23 out of gas, 600k accepted). 1M is a ~1.8x margin over that measure. It only bounds the prefund (about 0.1 MON
 *   more per op at 200 gwei): the bundle's own gas comes from its estimate (the operator's bundler), not from this limit;
 * - preVerificationGas: what the EntryPoint does not meter, from the bytes of the packed userOp: 21,000 intrinsic, the
 *   calldata at 16 gas a byte (4 for a zero byte) of a handleOps carrying this op, and 30,000 for handleOps' own loop,
 *   the UserOperationEvent and the beneficiary payment.
 * Never above LAB_GAS_LIMITS: a limit that would be is refused (AA_GAS_MARGIN_EXCEEDED), not raised.
 */
export const TIGHT_CALL_GAS = { num: 5n, den: 4n, plus: 30_000n } as const
export const TIGHT_VERIFICATION_GAS = 1_000_000n
export const TIGHT_PRE_VERIFICATION_OVERHEAD = 21_000n + 30_000n

/** Calldata gas of `data` at the pre-EIP-7623 schedule: 16 per non-zero byte, 4 per zero byte. */
function calldataGas(data: Hex): bigint {
  let gas = 0n
  for (let i = 2; i < data.length; i += 2) gas += data.slice(i, i + 2) === '00' ? 4n : 16n
  return gas
}

/** otto/mamoru#61: the userOp limits on a gas-limit chain (see TIGHT_CALL_GAS), or null when they exceed LAB_GAS_LIMITS. */
export function tightUserOpGas(op: { sender: Address; nonce: bigint; callData: Hex } & GasSettings, simulatedCallGas: bigint): GasSettings | null {
  if (simulatedCallGas <= 0n) return null
  const callGasLimit = (simulatedCallGas * TIGHT_CALL_GAS.num) / TIGHT_CALL_GAS.den + TIGHT_CALL_GAS.plus
  const verificationGasLimit = TIGHT_VERIFICATION_GAS
  // The signature is not known yet: a use-mode signature of the same length, every byte non-zero (the dearest case).
  const signature = useModeSignature(`0x${'11'.repeat(32)}`, `0x${'11'.repeat(65)}`)
  const draft = draftUserOp(op.sender, op.nonce, op.callData, { ...op, callGasLimit, verificationGasLimit })
  const preVerificationGas = TIGHT_PRE_VERIFICATION_OVERHEAD + calldataGas(handleOpsData([{ ...draft, signature }], op.sender))
  if (callGasLimit > LAB_GAS_LIMITS.callGasLimit || verificationGasLimit > LAB_GAS_LIMITS.verificationGasLimit || preVerificationGas > LAB_GAS_LIMITS.preVerificationGas) return null
  return { verificationGasLimit, callGasLimit, preVerificationGas, maxFeePerGas: op.maxFeePerGas, maxPriorityFeePerGas: op.maxPriorityFeePerGas }
}
const ETH_PRICE_POOL = 'pool:WETH/USDC/3000'

/**
 * otto/mamoru#215: the CCTP V2 domain of each chain a bridge-out may go to (MessageTransmitterV2.localDomain() there).
 * Monad's is 15 (read on chain 143, 2026-10-27). Base's is 6, for a remote Safe's return home (#278; V4 pins it to its
 * home domain on chain). A chain not listed here is never bridged to, nor the engine's own chain.
 */
export const CCTP_DOMAIN_BY_CHAIN: Readonly<Record<number, number>> = { 143: 15, 8453: 6 }
/**
 * otto/mamoru#251: MamoruActionPolicyV3 keeps every V2 path as it is (increase, the guardian pause, the swap deadline, the
 * exit range without the anchor), so whatever the engine does for V2 it does for V3.
 */
function atLeastV2(ap: PolicyVersion['actionPolicy'] | undefined): ap is NonNullable<PolicyVersion['actionPolicy']> {
  return ap?.contractVersion === 2 || ap?.contractVersion === 3 || ap?.contractVersion === 4
}

/**
 * otto/mamoru#293 (spec 010): MamoruActionPolicyV4. Its price checks, pause, admission, mint through the policy and
 * increase are V3's (so every atLeastV2 path holds), but I1 sends every spending action through V4 itself: a swap is
 * V4.swap(.., deadline) (no router call, no `multicall(deadline)`), a bridge V4.bridge. otto/mamoru#348: every V4 batch
 * comes from `buildA1Batch` (`Engine.a1`), in MamoruGasPolicyV2's A1 shape: clock(T) first, each approval of V4 reset to
 * 0 and asserted, checkExit right before each decrease.
 */
function isV4Policy(ap: PolicyVersion['actionPolicy'] | undefined): ap is NonNullable<PolicyVersion['actionPolicy']> {
  return ap?.contractVersion === 4
}

/** CCTP V2 Standard finality: attested at finality, no fee. The only threshold the bridge-out grant allows (>= 2000). */
export const CCTP_STANDARD_FINALITY = 2000

/**
 * otto/mamoru#215: what the engine hands the operator's bridge journal right before it signs a bridge-out, so the burn
 * is counted in flight from before it can exist on chain. `userOpHash`, `nonceKey`/`nonce` and `prepareBlock` are how
 * the operator settles it from the chain later (its UserOperationEvent, or the nonce taken without it).
 */
export type BridgeSigning = {
  opId: string
  account: Address
  /** otto/mamoru#251: the account's own Safe on `chainId`, the only mint recipient its bridge-out grant allows. */
  recipient: Address
  /** The DepositForBurn depositor and the CCTP message sender: the account itself, or V4 under one authorization (#293). */
  depositor: Address
  chainId: number
  pool: RegistryName
  bucket: string
  amount: bigint
  destinationDomain: number
  userOpHash: Hex
  nonceKey: bigint
  nonce: bigint
  /** otto/mamoru#428: the unix time the signing session stops validating userOps (its grant's validUntil; 0: no bound). */
  validUntil?: bigint
  prepareBlock: bigint
}
/** Bounded waits for the bundler receipt and for `safe`, in blocks the lab lets pass. */
const MAX_WAIT_BLOCKS = 32
/**
 * otto/mamoru#461: how far behind the safe block the position history may trail while there is no tokenId to read before
 * one slice of what it holds is read (HistoryLean.idleBlocks). 9,000 blocks: 5 h on Base, and the read is one request
 * of the upstream's 10,000-block log range.
 */
export const HISTORY_IDLE_BLOCKS = 9_000n
/** Live: after a bundler rejection that left the nonce unmoved, the same premise or kind+pool is not proposed again for this long. */
export const UNINCLUDABLE_BACKOFF_SECONDS = 600n
/**
 * otto/mamoru#401: the most a premise the bundler keeps rejecting is held back. Each rejection in a row of the same kind
 * and pool doubles the hold from UNINCLUDABLE_BACKOFF_SECONDS (10, 20, 40 min ...) up to this; an inclusion of that kind
 * and pool resets it. A Monad sleeve's swap refused at validation (AA23) was sent every ~15 minutes for days.
 */
export const UNINCLUDABLE_BACKOFF_MAX_SECONDS = 6n * 3_600n

/** otto/mamoru#401: the hold after the `n`th rejection in a row (n >= 1) of one kind and pool. */
export function unincludableBackoff(n: number): bigint {
  const wait = UNINCLUDABLE_BACKOFF_SECONDS * 2n ** BigInt(Math.min(Math.max(n, 1) - 1, 16))
  return wait > UNINCLUDABLE_BACKOFF_MAX_SECONDS ? UNINCLUDABLE_BACKOFF_MAX_SECONDS : wait
}

/** otto/mamoru#569 (spec 015 HEA-B2): identical simulation discards of one proposal (stuckKeyOf: kind, pool and position) in a row before it is stuck. */
export const SIM_DISCARD_STUCK_AFTER = 3
/**
 * otto/mamoru#569 (HEA-B1): the discards that are the simulation's verdict on the op itself. Provider faults
 * (EHG_SIM_UNAVAILABLE, OBS_RPC_UNAVAILABLE) neither count nor reset.
 */
export const SIM_VERDICT_CODES: ReadonlySet<ReasonCode> = new Set<ReasonCode>(['EHG_SIM_REVERT', 'EHG_SIM_DELTA_MISMATCH', 'EHG_COLLECT_DIVERGENCE'])
const PROVIDER_FAULT_CODES: ReadonlySet<ReasonCode> = new Set<ReasonCode>(['EHG_SIM_UNAVAILABLE', 'OBS_RPC_UNAVAILABLE'])

/**
 * otto/mamoru#569 (HEA-B2): a proposal the engine stopped proposing after identical simulation discards. `holds` false:
 * an exit (reduce, re-range, vault redeem) is counted and paged but never held: it keeps being tried.
 */
export type StuckKey = { key: string; pool: string; code: ReasonCode; count: number; since: bigint; detail: string; fingerprint: string; holds: boolean }

/** HEA-B2: kinds that take money out of a position or vault: never held by a stuck key (review of #575, P1). */
const NEVER_HELD: ReadonlySet<Proposal['kind']> = new Set<Proposal['kind']>(['reduce', 'rerange', 'vault_redeem'])

/** HEA-B1: what "the same proposal" is for the stuck count: its kind and pool, and its position when it has one. */
export function stuckKeyOf(p: Proposal): string {
  return 'tokenId' in p && typeof p.tokenId === 'bigint' ? `${proposalKey(p)}|${p.tokenId}` : proposalKey(p)
}

/** Canonical JSON: object keys sorted, bigints as strings, Maps and Sets as sorted entries (the policy is plain today). */
function stableJson(v: unknown): string {
  return JSON.stringify(v, (_k, x: unknown) => {
    if (typeof x === 'bigint') return x.toString()
    if (x instanceof Map) return [...x.entries()].map(([k, y]) => [String(k), y]).sort((a, b) => (a[0]! < b[0]! ? -1 : 1))
    if (x instanceof Set) return [...x].map((y) => stableJson(y)).sort()
    if (x && typeof x === 'object' && !Array.isArray(x)) return Object.fromEntries(Object.entries(x as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)))
    return x
  })
}

/**
 * otto/mamoru#569 (HEA-B3): the state a stuck key waits on to change: the whole policy (its id and every setting, so a
 * retune re-arms it: review of #575) and the account's positions on that pool (tokenId, ticks, liquidity). Fees,
 * prices and blocks are left out: they move every review.
 */
export function stuckFingerprint(obs: Pick<Observation, 'positions'>, policy: unknown, pool: string): string {
  const ps = obs.positions.filter((p) => p.pool === pool).map((p) => `${p.tokenId}:${p.tickLower}:${p.tickUpper}:${p.liquidity}`)
  return `${keccak256(toHex(stableJson(policy)))}|${ps.sort().join(',')}`
}

export type EngineSession = {
  name: string
  grant: SessionGrant
  permissionId: Hex
  /**
   * Spec 007 T6 (M-4): tokenIds this session's own owner-signed `Init.admit` admitted at enable (positions minted
   * outside this deployment — the contract's `admittedPool` already has them the moment the session is enabled,
   * never only from this engine's own later `enter_mint`). Whoever builds the Init and calls `addSession` passes
   * the same list it signed, so precheck's mirror (`SessionLedger.isAdmitted`) agrees with the chain from the
   * start, the same way `afterConfirmed` admits a tokenId this engine itself later mints.
   */
  admit?: readonly bigint[]
}

export type EngineConfig = {
  /** 'live' signs and sends on Base only with MAMORU_LIVE=1 (journal signBlocker and the bundler client both check). */
  mode: 'production' | 'lab' | 'live'
  /**
   * otto/mamoru#523: a shadow operator's engine. A review observes and decides, records the decision and returns with
   * no op: nothing is proposed, prepared, simulated or signed. Ops carried from the live state (released, pending,
   * included) are not settled either: their landing is the live operator's to apply, and a shadow acts on no op.
   */
  decideOnly?: boolean
  chainId: number
  signingChainIds: readonly number[]
  rpcUrl: string
  bundlerUrl: string
  policy: PolicyVersion
  account: Address
  /** Generated in the test process, never written anywhere. */
  sessionKey: LocalAccount
  nonceLane: number
  depositsAfter: bigint
  sessions: EngineSession[]
  /** Blocks to wait for the UserOperationEvent and for `safe`. Default 32; live Base needs more for its safe head. */
  maxWaitBlocks?: number
  /**
   * otto/mamoru#61: the registry of the chain the engine runs on: tokens, pools, the position manager, the router, the
   * quoter, SmartSession and the EntryPoint all come from it. Absent: Base's, as every engine before Monad.
   */
  registry?: Registry
  /** The pool that prices the native asset in the savings asset (decide's gas cost). Absent: Base's WETH/USDC 0.3%. */
  nativePricePool?: RegistryName
  /**
   * How the chain charges gas (`ChainDescriptor.gasModel`). 'gas_limit' (Monad): the userOp limits are sized from the
   * simulation (`tightUserOpGas`), never the fixed LAB_GAS_LIMITS. Absent or 'gas_used': LAB_GAS_LIMITS, as always.
   */
  gasModel?: 'gas_used' | 'gas_limit'
  /** First block of the managed positions' history on a restarted engine. Default: depositsAfter. */
  historyFromBlock?: bigint
  /** otto/mamoru#389: the position history read before a restart (restoreHistoryCursor); absent: read from historyFromBlock. */
  historyCursor?: HistoryCursor
  /**
   * otto/mamoru#358: at most this many blocks of a held position's history are read per review, for a position the
   * observation's cursor does not follow (one admitted before this run). Set where one read of the whole history times
   * out (Monad: 100-block log ranges); a harvest then waits until it is read. Absent: the whole remaining range at once,
   * and a harvest before that falls back to the full read, as before.
   */
  historyStepBlocks?: bigint
  /**
   * otto/mamoru#367: how far a held position's history may trail the harvest block before the prepare waits; the
   * harvest reads the rest itself. Absent: one `historyStepBlocks`. Apart from the slice so small slices (a 429 costs
   * little) do not make a harvest wait on reviews 15 min apart.
   */
  historyLagBlocks?: bigint
  /** otto/mamoru#358: how long a review may keep reading held-history slices after its decision. Absent: one slice. */
  historyReadMs?: number
  /**
   * The widest range of safe blocks one deposits log read asks for (ObserveInput.catchUpBlocks). Set where a gap of a
   * few days, left by an RPC outage, cannot be read in one request before the client times out (Monad: 1000-block log
   * ranges, about 216k blocks a day). Absent: one read, as before.
   */
  catchUpBlocks?: bigint
  /**
   * otto/mamoru#461: lean position-history reads (ObserveInput.historyLean), asked at every read (an /ops flag); absent
   * or false: as before. Same events either way: a tokenId has no history before its mint block.
   */
  historyLean?: () => boolean
  /** otto/mamoru#461: blocks the positions of `historyLean` were minted in, by tokenId (the operator's record of this engine's mints). */
  mintedAt?: Readonly<Record<string, string>>
  /** Session uses already confirmed on chain before this engine started (restart): replayed into the ledger so caps and usage limits count them. */
  priorIncluded?: { permissionId: Hex; calls: Execution[] }[]
  /**
   * otto/mamoru#140 (Sol review round 2 of #64): ops a previous engine of this account signed whose bytes may still be
   * included (see `carried()`): watched from the start like `released`, so a restart or a renewal never drops them.
   */
  carried?: OpRecord[]
  /** Pool state per block, shared with the other engines of the process. */
  poolCache?: PoolStateCache
  /**
   * otto/mamoru#534 (MAMORU_FLEET_TICK=on): this review's observation from the fleet tick, made from the same input the
   * engine would observe with (its cursors move, its first-batch reads apply, as in its own observe); null: the engine
   * observes on its own. A failed read of the account throws, as its own observe would. Absent: as before.
   */
  fleetObserve?: (input: ObserveInput) => Promise<Observation | null>
  /** otto/mamoru#534 (shadow): every observation the engine made on its own, with its input, for the fleet tick to diff. Never changes the review. */
  onObserved?: (obs: Observation, input: ObserveInput) => void
  /**
   * Spec 004 (#101) LC-T6: builds `Observation.guard.pools` for these pools every review, one more Multicall3
   * batch pinned to the same block as the rest of the observation (`@mamoru/rpc`'s `observeGuardHistory`).
   * Absent, or `pools` empty: `Observation.guard` is never set, byte-identical to before this field existed
   * (FR-LC-001). `series` seeds the rolling fallback for a pool whose on-chain oracle cannot answer the full
   * 24.5 h window (restores it after a restart, when the caller persisted `Engine.guardSeries`); omitted, every
   * such pool starts cold and abstains until its series is long enough (FR-LC-007, fail safe, never a guess).
   * Enabling a policy's guard rules to act on this is a later decision (LC-T9); conservador-live-v2 itself does
   * not change here.
   */
  guardHistory?: {
    pools: readonly RegistryName[]
    series?: ReadonlyMap<RegistryName, GuardSeries>
    /**
     * otto/mamoru#172: the lazy re-range's cost test also needs each pool's fee growth over the last 24 h. Given, the
     * guard history comes from this process-wide reader instead (one read per pool per TTL for every engine, fee
     * growth included; see `SharedGuardReads`), and `series` above is not used. Absent: this engine's own reads,
     * pinned to its block, without fee growth, as before.
     */
    shared?: SharedGuardReads
  }
  /**
   * The owner's intents, read at every observation (plan §9 step 4, US6). Absent: neither paused nor exiting.
   * Paused, decide holds with DECIDE_PAUSED; an operation already out is still reconciled.
   */
  intents?: () => Observation['intents']
  /**
   * otto/mamoru#184: every other Mamoru account's positions on the chain, read at every review for depth sizing
   * (`Observation.peerPositions`, `peerEntering`). Absent: a single-account run.
   */
  peerPositions?: () => Pick<Observation, 'peerPositions' | 'peerEntering'>
  /**
   * otto/mamoru#184 (Sol review round 2): an operation that adds liquidity to `pool` was just proposed. Called in the
   * same synchronous step as `peerPositions` and `decide`, before any await, so no other account's review can size
   * against the room this one is taking.
   */
  onEntering?: (pool: RegistryName) => void
  /**
   * otto/mamoru#212: the account's cap and what it has placed on its other chains (`Observation.cap`), read at every
   * review. Absent: no cap (backtest, lab); the operator always sets it.
   */
  cap?: (observedBlock: bigint) => Observation['cap'] | Promise<Observation['cap']>
  /**
   * otto/mamoru#210: whether the account opted in to the exit of its policy's `exitOptIn` buckets (v7's USDC/USDT), read
   * at every review (`Observation.exitOptIn`). Absent: never, those buckets are held.
   */
  exitOptIn?: () => boolean
  /**
   * otto/mamoru#107 (spec 012 HRV-R1): the harvested volatile not sold yet, per token, at every review, given the
   * balances just read (the operator keeps what a dip took off; harvested.ts clampHarvested). The engine clips it to
   * those balances again (`Observation.harvested`). Null: unknown (a harvest receipt not read yet), set as absent so
   * nothing is sold. Absent: none.
   */
  harvested?: (balances: Observation['balances'], block: bigint) => Observation['harvested'] | null
  /**
   * otto/mamoru#413 (spec 012 savings-layer.md): the account's savings books at every review, given the balances and the
   * vaults just read (the operator keeps what a balance below them took off; savings.ts clampSavings). Decide clips them
   * to what is held again (`Observation.savings`). Undefined: no savings, set as absent. Absent: none (Monad).
   */
  savings?: (balances: Observation['balances'], vaults: Observation['vaults'], block: bigint) => Observation['savings'] | undefined

  /**
   * otto/mamoru#215: the account's value on other chains for the policy's `remoteBuckets` (its sleeve there valued at the
   * TWAP, plus every bridge burned here and not yet minted there), read at every review as `Observation.remote`. Throws
   * (any error): the review holds as an observation failure. Absent: no `remote` (a remote bucket then waits with
   * DECIDE_WAIT_BRIDGE and nothing is bridged). `block` is the observation's block on this chain: a bridge signed but
   * not yet landed there is still in the local balances read at it, and is not counted in flight a second time.
   * `local` (otto/mamoru#401): this chain's observation just read, for what depends on the account's value (the idle threshold).
   */
  remote?: (block: bigint, local?: Observation) => Promise<NonNullable<Observation['remote']>>
  /**
   * otto/mamoru#376 (spec 011 CAP-R5): what the bridge-out grant still allows, set on that session as
   * `SessionObs.bridgeLimit` at every review. Absent: the session carries none, which decide reads as unknown (waits).
   */
  bridgeLimit?: () => BridgeLimit
  /**
   * otto/mamoru#376 (spec 011 T-CAP-07): whether a proposal may run now. False: the review records it as deduped and
   * sends nothing (a spending limit the chain refused has not had time to move). Absent: every proposal may run.
   */
  spendGate?: (p: Proposal) => boolean
  /**
   * otto/mamoru#412: why the relayer cannot pay a bundle now, or null. Set: the review records RELAYER_NATIVE_LOW and
   * opens no op (each would be refused at the send and settle RECON_UNINCLUDABLE). Asked before the spend gate, so a
   * held proposal takes no spending room. A throw counts as null: the send then fails as before. Absent: never held.
   */
  relayerShort?: () => Promise<string | null>
  /**
   * otto/mamoru#293: under MamoruActionPolicyV4 the bridge-out recipient is not in any session rule: V4 mints only to the
   * remote it registered and the guardian marked ready. The operator passes that address (read from V4) so the engine
   * checks the simulated burn against it. Absent under V4: no bridge-out is ever prepared.
   */
  v4BridgeRecipient?: () => Address | undefined
  /**
   * otto/mamoru#278: on a V4 remote Safe, savings its home asked to have sent back (`Observation.release`), read at every
   * review. Absent or undefined: no release.
   */
  release?: () => Promise<Observation['release'] | undefined>
  /**
   * otto/mamoru#401: the pools whose action policy still owes its deferred depth check and would refuse it now
   * (`Observation.depthShort`), read at every review. A read that fails leaves the field absent (entries go on; the
   * rejection backoff still bounds them). Absent: never read (every account but a remote Safe enabled at setup).
   */
  depthShort?: (block: bigint) => Promise<NonNullable<Observation['depthShort']>>
  /**
   * otto/mamoru#410: the most one priced op in each pool may be worth for the account's action policy
   * (`Observation.opRoom`), read at every review. A read that fails leaves the field absent (ops are not cut; the
   * rejection backoff still bounds them). Absent: never read (an account not on MamoruActionPolicyV4).
   */
  opRoom?: (block: bigint) => Promise<NonNullable<Observation['opRoom']>>
  /**
   * otto/mamoru#218: this account's confirmed re-ranges from before this engine started (block timestamp and pool),
   * for the weekly cap and the cooldown across a restart. The newest also seeds `lastRerangeAt`. Absent: none.
   */
  rerangeHistory?: { pool: string; at: bigint; merge?: true }[]
  /**
   * Live wait rule: since when each position was out of range at this account's last review before a restart, and the
   * block time of that review (`seenAt`). Kept only when the first review comes within OUT_OF_RANGE_SEED_GAP_S of it:
   * across a longer gap the price may have come back and left again, and the clock restarts as before. Absent: none.
   */
  outOfRangeSeed?: { since: ReadonlyMap<bigint, bigint>; seenAt: bigint }
  /**
   * otto/mamoru#358: each held position's history as read before a restart (`onHeldHistory`), by tokenId. A harvest
   * folds an entry only once a review found its last block still canonical; one that is not starts over. Absent: none.
   */
  heldHistorySeed?: ReadonlyMap<string, HeldHistory>
  /**
   * otto/mamoru#101 phase 1b (shadow): the latest off-chain pool statistics, by pool name (`Observation.poolStats`). Used
   * only for a policy that lists `packaging:tvl`. Must not throw or wait: the operator answers from its cache.
   */
  poolStats?: () => Observation['poolStats']
  /**
   * otto/mamoru#101 phase 1c (shadow): the latest exit-direction impact curves, by pool name (`Observation.poolDepth`). Used
   * only for a policy that lists `packaging:eel`. Must not throw or wait: the operator answers from its cache.
   */
  poolDepth?: () => Observation['poolDepth']
}

/** Live wait rule: the longest gap between two reviews (across a restart or not) that keeps the out-of-range clock. */
export const OUT_OF_RANGE_SEED_GAP_S = 5_400n
/** Live wait rule: how often an unchanged out-of-range clock is handed out again, so its `seenAt` stays recent. */
export const OUT_OF_RANGE_SAVE_S = 1_800n

/** Live wait rule: the clock a restarted engine starts from: the stored one when its review is recent enough, else empty. */
/** otto/mamoru#358: a held position's history read so far: its events from `from` (activation then) up to `through`, whose block hash was `hash`. */
export type HeldHistory = { from: bigint; through: bigint; hash: Hex | null; events: ChainPositionEvent[] }

/** otto/mamoru#358: the seed entries read from this same activation, up to a block whose hash they kept, not yet checked. */
export function heldHistoryFromSeed(seed: ReadonlyMap<string, HeldHistory> | undefined, historyFromBlock: bigint): Map<string, HeldHistory & { checked: boolean }> {
  const out = new Map<string, HeldHistory & { checked: boolean }>()
  for (const [id, h] of seed ?? []) if (h.hash && h.from === historyFromBlock && h.through >= h.from) out.set(id, { ...h, checked: false })
  return out
}

/** otto/mamoru#367: after a failed held-history read, the operator's timer leaves the provider alone this long (reviews still read). */
export const HELD_TIMER_BACKOFF_MS = 3 * 60_000

export function outOfRangeFromSeed(seed: NonNullable<EngineConfig['outOfRangeSeed']>, now: bigint): Map<bigint, bigint> {
  const gap = now - seed.seenAt
  return gap >= 0n && gap <= OUT_OF_RANGE_SEED_GAP_S ? new Map(seed.since) : new Map()
}

/** Live op states whose signed bytes may still land or have landed without being settled here (Engine.carried). */
const CARRIED_STATES = new Set<OpRecord['state']>(['signed', 'submitted', 'included', 'pending_reconciliation'])

export type EngineHooks = {
  /** Lets one block pass on the fork. The engine itself never calls anvil methods. */
  waitBlock: () => Promise<void>
  /**
   * The owner activates `manage:<tokenId>` for a position that enter-mint minted (plan §12.4).
   * Not called under a policy with the live `manage-any` grants, enabled at activation.
   */
  requestManageGrant?: (tokenId: bigint, pool: string) => Promise<EngineSession>
  /**
   * A position this engine minted for the account, once its mint is confirmed (otto/mamoru#140 part2 #4: the live
   * operator records it as admitted), with the block it was minted in.
   */
  onMinted?: (tokenId: bigint, block?: bigint) => void
  /** Whether one more position may be minted (the live operator: under MAX_INVENTORY admitted). Absent: always. */
  mintAllowed?: () => boolean
  /**
   * otto/mamoru#215: a bridge-out is about to be signed. The operator records it in its bridge journal (state
   * 'sending', on disk) before this returns; a throw discards the op unsigned (BRIDGE_JOURNAL_UNAVAILABLE). Absent: the
   * engine never signs a bridge-out.
   */
  beforeBridgeSign?: (b: BridgeSigning) => void
  /**
   * Review of #144: a bridge-out journaled by `beforeBridgeSign` whose signing then failed: no signed bytes exist, so it
   * can never burn. The journal stops counting it in flight. Errors here are ignored (the chain settles it later).
   */
  bridgeUnsigned?: (userOpHash: Hex) => void
  /**
   * Review round 2 of #144: a bridge-out op ended discarded or failed (refusal, precheck, simulation, revert). The
   * operator holds bridging for a while (the remote reads not ready), so the same failing bridge does not take every
   * review from the local entries. Called once per op; errors here are ignored.
   */
  bridgeFailed?: (opId: string, code: string) => void
  /** otto/mamoru#218: a re-range was confirmed: its pool, block timestamp and block (the live operator stores it). */
  onReranged?: (pool: string, at: bigint, block: bigint) => void
  /**
   * Live wait rule: the out-of-range clock changed (a position left or came back), or OUT_OF_RANGE_SAVE_S passed since it
   * was last handed out; `seenAt` is the review's block time. The live operator stores it for `outOfRangeSeed`.
   */
  onOutOfRange?: (since: ReadonlyMap<bigint, bigint>, seenAt: bigint) => void
  /** otto/mamoru#358: a held position's history read further (or dropped: null), for `heldHistorySeed` after a restart. */
  onHeldHistory?: (tokenId: string, history: HeldHistory | null) => void
  /** otto/mamoru#358: a held-history slice that could not be read (it is read again); for the operator's log. */
  onHeldHistoryError?: (tokenId: string, error: unknown) => void
  /** otto/mamoru#101: the shadow risk entries changed (rule, pool), with their latest values; the operator logs it. Never acts. */
  onShadowRisk?: (risk: NonNullable<Decision['shadowRisk']>) => void
}

/**
 * #101: the answer of a shadow-input callback. No callback: undefined (the chain has none, e.g. Monad, deliberately silent,
 * #171). A callback that throws or answers nothing is "supplied, nothing read": `{}`, so decide reports every pool
 * unread instead of staying silent. A review never fails on shadow data.
 */
function safeShadow<T extends object>(f: (() => T | undefined) | undefined): T | undefined {
  if (!f) return undefined
  try {
    return f() ?? ({} as T)
  } catch {
    return {} as T
  }
}

function safePoolStats(f: (() => Observation['poolStats']) | undefined): Observation['poolStats'] {
  return safeShadow(f)
}

/** #101: same for the depth curves. */
export function safePoolDepth(f: (() => Observation['poolDepth']) | undefined): Observation['poolDepth'] {
  return safeShadow(f)
}

/** #101: the shadow inputs one review reads, each only for the policy that lists its gate (the callbacks are not called otherwise). */
export function shadowInputsOf(policy: Pick<EngineConfig['policy'], 'shadow'>, cfg: Pick<EngineConfig, 'poolStats' | 'poolDepth'>): Pick<Observation, 'poolStats' | 'poolDepth'> {
  const poolStats = policy.shadow.includes('packaging:tvl') ? safePoolStats(cfg.poolStats) : undefined
  const poolDepth = policy.shadow.includes('packaging:eel') ? safePoolDepth(cfg.poolDepth) : undefined
  return { ...(poolStats ? { poolStats } : {}), ...(poolDepth ? { poolDepth } : {}) }
}

/** The block of the latest operation that reached the chain: no review may observe before it. */
export function observationFloor(ops: readonly Pick<OpRecord, 'included'>[]): bigint {
  return ops.reduce((floor, o) => (o.included && o.included.blockNumber > floor ? o.included.blockNumber : floor), 0n)
}

export type ReviewResult =
  | { kind: 'observation-failed'; code: ReasonCode; detail?: string }
  | { kind: 'decided'; observation: Observation; record: DecisionRecord; op: OpRecord | null }

type Prepared = {
  calls: Execution[]
  quote?: OpRecord['quote']
  /** otto/mamoru#564: a mint or increase's minimums, read back when validation refuses it. */
  provide?: { amount0Min: bigint; amount1Min: bigint }
  /** Harvest: principal owed for the tokenId at the prepare block. */
  owed?: Pair
  /** See OpRecord.expiresAt. */
  expiresAt: bigint | null
}

/** Spec 007, #151 review P1-3: how many times a swap under the action policy is halved to fill within its price limit (down to 1/16). */
export const V4_SWAP_SIZE_DOWN_STEPS = 4

/** SwapRouter02.multicall(uint256,bytes[]): the action a session grant holds for an on-chain swap expiry. */
const DEADLINE_SELECTOR = toFunctionSelector('function multicall(uint256,bytes[])').toLowerCase()

/** The grant has the SwapRouter02 deadline action (grants from before otto/mamoru#140 do not). */
export function grantHasSwapDeadline(grant: SessionGrant, registry: Registry = baseRegistry): boolean {
  return grant.actions.some((a) => a.selector.toLowerCase() === DEADLINE_SELECTOR && isAddressEqual(a.targetAddress, address('SwapRouter02', registry)))
}

/**
 * otto/mamoru#140: what a signed userOp the bundler did not include (rejected, or accepted and not seen) becomes.
 * An unmoved nonce does not mean the op cannot land: the bundler (or anyone it gave the bytes to) may still include
 * it. A terminal verdict is taken only on reads at the `safe` block, which no reorg undoes (Sol review of #64):
 * - its UserOperationEvent is on chain (at any height): `included`; confirmation then waits for `safe` as usual;
 * - the nonce moved at `safe` and there is no event: another op took the nonce, ours can never land;
 * - the nonce did not move at `safe` and `safe` is past the op's on-chain expiry: every block it could still land in
 *   is past the expiry too, so its priced calls revert (it may still spend the nonce: see `Engine.released`);
 * - the nonce did not move at `safe` and its permission is not enabled there: it cannot validate any more;
 * - an op that prices nothing (`expiresAt` null) and that the bundler rejected is freed at once, as before: run late,
 *   it only collects to the account (and is still watched, `Engine.released`).
 * Anything else stays pending and holds the slot.
 */
export function settleUnincluded(p: {
  opNonce: bigint
  /** EntryPoint nonce of the op's key at the `safe` block. */
  nonceAtSafe: bigint
  /** The op's UserOperationEvent, read up to `latest`. */
  eventFound: boolean
  safeTimestamp: bigint
  expiresAt: bigint | null
  permissionEnabledAtSafe: boolean
  rejected: boolean
}): { to: 'included' } | { to: 'failed'; code: 'RECON_UNINCLUDABLE' | 'RECON_NONCE_CONSUMED_BY_OTHER'; detail: string } | null {
  if (p.eventFound) return { to: 'included' }
  if (p.nonceAtSafe !== p.opNonce) return { to: 'failed', code: 'RECON_NONCE_CONSUMED_BY_OTHER', detail: `nonce ${p.opNonce} spent by another userOp (${p.nonceAtSafe} at safe)` }
  if (p.expiresAt === null) return p.rejected ? { to: 'failed', code: 'RECON_UNINCLUDABLE', detail: `bundler rejected; nonce ${p.opNonce} unmoved, the op prices nothing` } : null
  if (p.safeTimestamp > p.expiresAt) return { to: 'failed', code: 'RECON_UNINCLUDABLE', detail: `nonce ${p.opNonce} unmoved at a safe block past the on-chain expiry ${p.expiresAt}` }
  if (!p.permissionEnabledAtSafe) return { to: 'failed', code: 'RECON_UNINCLUDABLE', detail: `nonce ${p.opNonce} unmoved and its permission not enabled at a safe block` }
  return null
}

/** Kind and pool of a proposal: the unit a live backoff holds back, and what the decision log names (otto/mamoru#523). */
export function proposalKey(p: Proposal): string {
  // otto/mamoru#215: a bridge's pool is on the other chain; its chain keeps it apart from any pool of this one.
  if (p.kind === 'bridge_out') return `${p.kind}|${p.chainId}|${p.pool}`
  return `${p.kind}|${p.pool}`
}

function exec(c: V3Call): Execution {
  return { target: c.to, value: c.value, callData: c.data }
}

/**
 * The engine in one process (plan §13.1 without the Durable Object and the
 * Workflow): observe, decide, then take one operation from `proposed` to a
 * terminal state through the plan §10 machine. Same packages as production;
 * only the configuration differs (FR-LAB-006).
 */
/**
 * otto/mamoru#210: how far (bps) a vault op's simulated result may fall short of the vault's own preview at the prepare
 * block. The simulation runs a block or more later, after interest moved the share price (a deposit gets fewer shares, a
 * rounding vault pays a wei less); 1 bp is weeks of a stable vault's interest and bounds what the check lets through.
 */
export const VAULT_PREVIEW_TOLERANCE_BPS = 1n

/**
 * otto/mamoru#564: tags on a BUNDLER_REJECTED op's detail. A PolicyViolation by the account's MamoruActionPolicy at
 * validation is not a spending limit for the operator's spend hold (`spendDenialOf`): that policy refuses a price band,
 * a minimum and a budget alike with it, and the engine checks the budget before signing (precheck).
 */
export const PROVIDE_MINIMUMS_REFUSED = 'PROVIDE_MINIMUMS_REFUSED'
export const ACTION_POLICY_REFUSED = 'ACTION_POLICY_REFUSED'
/**
 * Review of #556 (P1): a PolicyViolation by the account's MamoruActionPolicy on a mint or increase that could not be
 * classified (a spot read failed). Neither re-quoted nor a spending limit: settled as before, tried again later.
 */
export const VALIDATION_REFUSAL_UNCLASSIFIED = 'VALIDATION_REFUSAL_UNCLASSIFIED'

/**
 * Review of #556 round 3: ops that only take risk off, which a re-quote pin on another nonce key never holds back
 * (Engine.replacementRefusal): `reduce` (part or all of a position back to the Safe), `rerange` (the whole position
 * back to the Safe; the re-mint is a later, separate op) and an `enter_swap` that sells into the savings asset.
 * Everything else, the provides (`enter_mint`, `increase_liquidity`, an `enter_swap` out of savings) first, stays held:
 * also `harvest`, `vault_deposit`, `vault_redeem` and `bridge_out`, which add or move value without reducing a position.
 */
export function isRiskReducing(p: Proposal, savingsAsset: string): boolean {
  if (p.kind === 'reduce' || p.kind === 'rerange') return true
  return p.kind === 'enter_swap' && p.tokenOut === savingsAsset && p.tokenIn !== savingsAsset
}
/** otto/mamoru#564: a mint or increase refused for its minimums is quoted again by a new op at most this many times in a row. */
export const PROVIDE_REQUOTES = 2
/** otto/mamoru#564: blocks back from the latest whose spot is checked against a refused op's minimums (the bundler validates over ~4). */
export const PROVIDE_REFUSAL_BLOCKS = 5

/** The least a vault op's simulation must return against the vault's `preview` (VAULT_PREVIEW_TOLERANCE_BPS below it). */
export const vaultMinimumOf = (preview: bigint): bigint => preview - (preview * VAULT_PREVIEW_TOLERANCE_BPS) / 10_000n

export class Engine {
  readonly journal = new MemoryJournal()
  readonly ledger = new SessionLedger()
  readonly sessions: EngineSession[] = []
  readonly allowedTokenIds: bigint[] = []
  readonly savingsLog: SavingsLogRow[] = []
  /** Managed positions are minted by this engine after this block (plan §12.4), so their whole history is on chain from here. */
  readonly historyFromBlock: bigint
  /** Position history read so far: each review scans only the blocks after it (otto/mamoru#389: kept across restarts). */
  private readonly historyCursor: HistoryCursor
  /** otto/mamoru#461: the block each position was minted in, when known (`EngineConfig.mintedAt` and this engine's own mints). */
  private readonly mintedAt = new Map<string, bigint>()

  /** otto/mamoru#461: the history reads' HistoryLean when `historyLean` is on; undefined otherwise. */
  private historyLean(): HistoryLean | undefined {
    if (!this.cfg.historyLean?.()) return undefined
    return { mintedAt: this.mintedAt, idleBlocks: HISTORY_IDLE_BLOCKS }
  }
  /** otto/mamoru#389: the position history read so far, as the operator saves it. */
  storedHistory(): StoredHistoryCursor {
    return storeHistoryCursor(this.historyCursor)
  }

  /** How far the position history is read (-1: not yet). */
  get historyThrough(): bigint {
    return this.historyCursor.through
  }

  /** Deposits read so far after `depositsAfter`, while a long gap is read in slices (`catchUpBlocks`). */
  private readonly depositsCursor = depositsCursor()
  /** otto/mamoru#358: history of held positions the observation's cursor does not follow, read up to `through` (a safe block). */
  private heldTurn = 0
  private heldReading = false
  private heldFailedAt = 0
  /** `checked`: its last block was found canonical by this process (a seed is not, until a review checks it). */
  private readonly heldHistory = new Map<string, HeldHistory & { checked: boolean }>()
  depositsAfter: bigint
  lastObservation?: Observation
  /** Live: premises the bundler rejected as unincludable, held back until `until` (block timestamp, seconds). */
  private readonly backoff: { premiseHash: string; key: string; until: bigint }[] = []
  /** otto/mamoru#401: bundler rejections in a row per kind and pool (`proposalKey`), for the doubling backoff. */
  private readonly rejections = new Map<string, number>()
  /** otto/mamoru#569 (HEA-B1): the current run of identical simulation discards per proposal (stuckKeyOf: kind, pool and position). */
  private readonly simDiscards = new Map<string, { code: ReasonCode; count: number }>()
  /** otto/mamoru#569 (HEA-B2): proposals (stuckKeyOf) held until their state changes (HEA-B3) or the process restarts. */
  private readonly stuckKeys = new Map<string, StuckKey>()
  /** otto/mamoru#569 (HEA-A2): keys re-armed after being stuck, until an op of theirs is included; then `recovered`. */
  private readonly rearmed = new Set<string>()
  private recoveredKeys: string[] = []
  /** Block timestamp of the last confirmed re-range, for the policy cooldown. */
  lastRerangeAt: bigint | null = null
  /** otto/mamoru#218: confirmed re-ranges (seeded, then appended on inclusion); handed to `decide` only when not empty. */
  readonly reranges: { pool: string; at: bigint; block?: bigint; merge?: true }[] = []
  /**
   * otto/mamoru#172: since when each position has been out of range, as this engine saw it (`outOfRangeSinceOf`).
   * Kept at every review; handed to `decide` only under a policy with `range.lazy`, so an eager observation stays
   * byte for byte what it was, and a switch to lazy already knows how long a position has been out.
   */
  private outOfRange = new Map<bigint, bigint>()
  /** Live wait rule: the clock from before a restart, until the first review decides whether it still holds. */
  private outOfRangeSeed: EngineConfig['outOfRangeSeed']
  /** Block time the clock was last handed to `onOutOfRange`. */
  private outOfRangeSavedAt: bigint | null = null
  /** Block time of the last review that kept the clock. */
  private outOfRangeReviewedAt: bigint | null = null
  /** otto/mamoru#101: rules and pools of the last shadow risk reported (`onShadowRisk`). */
  private shadowSig = ''
  /**
   * Spec 004 (#101) LC-T6: the rolling fallback series `cfg.guardHistory` feeds from each review (per pool),
   * updated after every `observe()`. Read this after a review and persist it (`state.ts`-style, atomic write)
   * so a restart passes `cfg.guardHistory.series` back in instead of starting cold.
   */
  readonly guardSeries = new Map<RegistryName, GuardSeries>()
  private readonly client: PublicClient
  private readonly bundler: BundlerClient
  private readonly nonceKey: bigint
  /** otto/mamoru#61: the chain's registry (`cfg.registry`, else Base's), its Uniswap calls and its Multicall3. */
  private readonly registry: Registry
  private readonly v3: UniswapV3
  private readonly multicall3: Address | null

  constructor(
    readonly cfg: EngineConfig,
    private readonly hooks: EngineHooks,
  ) {
    this.historyCursor = cfg.historyCursor ?? historyCursor()
    for (const [id, block] of Object.entries(cfg.mintedAt ?? {})) {
      try {
        this.mintedAt.set(BigInt(id).toString(), BigInt(block))
      } catch {
        // a malformed entry is no floor: that tokenId is read from the origin
      }
    }
    this.client = rpcClient(cfg.rpcUrl)
    this.registry = cfg.registry ?? baseRegistry
    this.v3 = uniswapV3(this.registry)
    this.multicall3 = multicall3Of(this.registry)
    this.bundler = new BundlerClient({ url: cfg.bundlerUrl, mode: cfg.mode, chainId: cfg.chainId, signingChainIds: cfg.signingChainIds, ...(cfg.registry ? { registry: cfg.registry } : {}) })
    this.nonceKey = sessionNonceKey(cfg.nonceLane, address('SmartSession', this.registry))
    this.depositsAfter = cfg.depositsAfter
    this.historyFromBlock = cfg.historyFromBlock ?? cfg.depositsAfter
    for (const s of cfg.sessions) this.addSession(s)
    for (const u of cfg.priorIncluded ?? []) this.ledger.recordIncluded(u.permissionId, u.calls)
    for (const op of cfg.carried ?? []) if (op.userOpHash && op.nonce !== undefined && op.prepareBlock !== undefined) this.released.push(op)
    for (const [name, series] of cfg.guardHistory?.series ?? []) this.guardSeries.set(name, series)
    this.outOfRangeSeed = cfg.outOfRangeSeed
    for (const [id, h] of heldHistoryFromSeed(cfg.heldHistorySeed, this.historyFromBlock)) this.heldHistory.set(id, h)
    // #218: a restart keeps the cooldown and the weekly count.
    for (const r of cfg.rerangeHistory ?? []) {
      this.reranges.push({ pool: r.pool, at: r.at, ...(r.merge ? { merge: true as const } : {}) })
      if (this.lastRerangeAt === null || r.at > this.lastRerangeAt) this.lastRerangeAt = r.at
    }
  }

  /** Live: a session the owner removed on chain (SmartSession) is revoked in the ledger, so decide never proposes an op it cannot authorize. */
  /**
   * The sessions' on-chain state, read with the observation: one isPermissionEnabled per session in its first
   * batch, at its block (the provider's head minus its lag, a few seconds behind `latest`: a permission removed
   * in between is still listed for one review, and its userOp is refused on chain by the SmartSession validator).
   * A session the chain no longer has enabled is revoked in the ledger before the observation lists the sessions.
   */
  private readEnabled(batch: Batch, blockNumber: bigint): (() => Promise<void>) | void {
    if (this.cfg.mode !== 'live') return
    // A provider that is behind the activation does not have the grants yet: every permission would read as
    // not enabled and be revoked here for good. That view is no observation of this account.
    if (blockNumber <= this.historyFromBlock) throw new ReasonError('OBS_BLOCK_INCONSISTENT', `rpc block ${blockNumber} is not past the activation block ${this.historyFromBlock}`)
    // The same for any later point the engine must not look before: the block a renewal enabled the current grants
    // in, or its own last operation. Checked here, before a session is read: a view from before a renewal shows
    // the renewed grants as not enabled, and they would be revoked in the ledger for good.
    const floor = this.observationFloorNow()
    if (blockNumber < floor) throw new ReasonError('EHG_OBSERVATION_STALE', `observed at block ${blockNumber}, not before block ${floor}`)
    const sessions = this.sessions.filter((s) => !this.ledger.get(s.permissionId)?.revoked)
    if (sessions.length === 0) return
    const enabled = sessions.map((s) => batch.add(contractRead(this.client, { address: address('SmartSession', this.registry), abi: smartSessionAbi, functionName: 'isPermissionEnabled', args: [s.permissionId, this.cfg.account], blockNumber })))
    return async () => {
      // Every answer first: a read that fails revokes nothing.
      const answers = await Promise.all(enabled.map((h) => h.need()))
      for (const [i, s] of sessions.entries()) if (!answers[i]) this.ledger.revoke(s.permissionId)
    }
  }

  addSession(s: EngineSession): void {
    this.sessions.push(s)
    this.ledger.activate(s.permissionId, s.grant)
    if (s.grant.tokenId !== undefined && !this.allowedTokenIds.includes(s.grant.tokenId)) this.allowedTokenIds.push(s.grant.tokenId)
    // Spec 007 T6 (M-4): this session's own Init.admit, mirrored into the ledger right away — same admitted set the
    // contract already has the moment the session is enabled, not only from this engine's own later mints.
    if (s.admit?.length && s.grant.pool) for (const tokenId of s.admit) this.ledger.admitTokenId(tokenId, s.grant.pool)
  }

  savingsTotal(): bigint {
    return ledgerTotal(this.savingsLog)
  }

  private sessionObs(): SessionObs[] {
    return this.sessions.map((s) => ({
      grant: s.name,
      permissionId: s.permissionId,
      tokenId: s.grant.tokenId,
      validUntil: s.grant.userOp.validUntil,
      active: !this.ledger.get(s.permissionId)?.revoked,
      usesLeft: Math.max(0, s.grant.userOp.usageLimit - this.ledger.usesOf(s.permissionId)),
      ...(s.name === 'bridge-out' && this.cfg.bridgeLimit ? { bridgeLimit: this.cfg.bridgeLimit() } : {}),
    }))
  }

  /**
   * Set by whoever restores this engine after a restart: the block of the last operation it ran before. The journal
   * starts empty then, and the first review must not look at the chain from before that operation either.
   */
  minObservationBlock = 0n

  /** The block no observation may be before: the latest of the engine's own operations and what its restorer set. */
  private observationFloorNow(): bigint {
    const inJournal = observationFloor(this.journal.ops)
    return inJournal > this.minObservationBlock ? inJournal : this.minObservationBlock
  }

  async observe(): Promise<Observation> {
    return this.withAdmission(await this.observeChain())
  }

  /**
   * otto/mamoru#171: under a policy that increases through MamoruActionPolicyV2 (`hasIncrease`), which of the account's
   * positions the policy admitted, read at the observation block, so `decide` never proposes an increase the policy
   * refuses (a v2/v3 or V1 position it never admitted). Any other policy: the observation is returned unchanged, and
   * no read is made.
   */
  private async withAdmission(obs: Observation): Promise<Observation> {
    const ap = this.cfg.policy.actionPolicy
    if (!ap || !obs.positions.length) return obs
    const pools = this.cfg.policy.buckets.flatMap((b) => b.pools).filter((p) => hasIncrease(this.cfg.policy, p))
    if (!pools.length) return obs
    const asked = obs.positions.filter((p) => p.pool !== null && pools.includes(p.pool))
    let at: Address[]
    try {
      at = await this.admittedPools(ap.address, asked.map((p) => p.tokenId), obs.block.number)
    } catch (e) {
      throw new ReasonError('OBS_RPC_UNAVAILABLE', `MamoruActionPolicy.admittedPool at ${obs.block.number}: ${(e as Error).message.split('\n')[0]}`)
    }
    const admitted = new Map(asked.map((p, i) => [p.tokenId, isAddressEqual(at[i]!, entry(p.pool!, this.registry).address)]))
    return { ...obs, positions: obs.positions.map((p) => (admitted.has(p.tokenId) ? { ...p, admitted: admitted.get(p.tokenId)! } : p)) }
  }

  /**
   * otto/mamoru#461: `admittedPool` of each position at `blockNumber`, in one Multicall3 request instead of one each. A
   * read the batch did not answer is asked on its own (its error is the answer, as before), and a batch the provider
   * refuses as a whole falls back to the reads one by one.
   */
  private async admittedPools(policy: Address, tokenIds: bigint[], blockNumber: bigint): Promise<Address[]> {
    const one = (tokenId: bigint) => this.client.readContract({ address: policy, abi: mamoruActionPolicyV2Abi, functionName: 'admittedPool', args: [this.cfg.account, tokenId], blockNumber })
    if (tokenIds.length < 2 || this.multicall3 === null) return Promise.all(tokenIds.map(one))
    const batch = new Batch(this.client, this.multicall3, blockNumber)
    const reads = tokenIds.map((tokenId) => batch.add(contractRead(this.client, { address: policy, abi: mamoruActionPolicyV2Abi, functionName: 'admittedPool', args: [this.cfg.account, tokenId], blockNumber })))
    try {
      await batch.run()
    } catch {
      return Promise.all(tokenIds.map(one))
    }
    return Promise.all(reads.map((r) => r.need() as Promise<Address>))
  }

  /**
   * The vaults an observation reads: the policy's, then (otto/mamoru#352) every other vault of the engine's registry in
   * the savings asset, whatever the policy: anyone can credit shares to the Safe, and they count under the cap. The same
   * set funding values (operator readSafe: the registry's USDC vaults); a V4 engine's registry is the operator's plus
   * pools, so its vaults are the same.
   */
  private observedVaults(): RegistryName[] {
    const own = this.registry.entries.filter((e) => e.kind === 'vault' && e.asset === this.cfg.policy.savingsAsset).map((e) => e.name)
    return [...new Set([...this.cfg.policy.buckets.flatMap((b) => b.vaults ?? []), ...own])]
  }

  private async observeChain(): Promise<Observation> {
    const live = this.journal.live
    const input: ObserveInput = {
      chainId: this.cfg.chainId,
      account: this.cfg.account,
      nonceKey: this.nonceKey,
      depositsAfter: this.depositsAfter,
      sessions: () => this.sessionObs(),
      firstBatch: (batch, blockNumber) => this.readEnabled(batch, blockNumber),
      allowedTokenIds: this.allowedTokenIds,
      historyFromBlock: this.historyFromBlock,
      historyCursor: this.historyCursor,
      ...(this.cfg.catchUpBlocks !== undefined ? { catchUpBlocks: this.cfg.catchUpBlocks, depositsCursor: this.depositsCursor } : {}),
      ...(this.historyLean() ? { historyLean: this.historyLean() } : {}),
      poolCache: this.cfg.poolCache,
      intents: this.cfg.intents?.() ?? { paused: false, exitRequested: false },
      slot: live ? { opId: live.opId, state: live.state } : null,
      twapWindowSeconds: this.cfg.policy.execution.twapWindowSeconds,
      opGasUnits: OP_GAS_UNITS,
      maxPriorityFeePerGas: MAX_PRIORITY_FEE_PER_GAS,
      savingsAsset: this.cfg.policy.savingsAsset,
      ethPricePool: this.cfg.nativePricePool ?? ETH_PRICE_POOL,
      ...(this.cfg.registry ? { registry: this.cfg.registry } : {}),
      // otto/mamoru#210: the vaults of a vault bucket; otto/mamoru#352: and every other savings vault of the registry.
      ...(this.observedVaults().length ? { vaults: this.observedVaults() } : {}),
    }
    // otto/mamoru#534: the fleet tick's observation at its anchor when it has one for this review; otherwise the engine's own.
    const fleet = this.cfg.fleetObserve ? await this.cfg.fleetObserve(input) : null
    const obs = fleet ?? (await observe(this.client, input))
    if (!fleet && this.cfg.onObserved) {
      try {
        this.cfg.onObserved(obs, input)
      } catch {}
    }
    const gh = this.cfg.guardHistory
    if (!gh || gh.pools.length === 0) return obs
    // Pinned to the same block as the rest of the observation (FR-RPC-001): a second Multicall3 batch, never a second block.
    const targets = gh.pools.map((name) => ({ name, address: entry(name, this.registry).address }))
    if (gh.shared) return { ...obs, guard: { pools: await gh.shared.read(this.client, this.multicall3, targets, obs.block.number, Number(obs.block.timestamp), this.cfg.policy.execution.twapWindowSeconds) } }
    const result = await observeGuardHistory(this.client, this.multicall3, targets, obs.block.number, Number(obs.block.timestamp), this.cfg.policy.execution.twapWindowSeconds, this.guardSeries)
    this.guardSeries.clear()
    for (const [name, series] of result.series) this.guardSeries.set(name, series)
    return { ...obs, guard: { pools: result.pools } }
  }

  /** One review: observe at a fixed block, decide, and run at most one operation. */
  private pendingRetune: { policy: PolicyVersion; guardHistory: EngineConfig['guardHistory'] } | null = null

  /**
   * Spec 006 (otto/mamoru#147): new engine settings for the next review. Applied at the start of a review, never in
   * the middle of one, so a review decides and executes under one policy. Only the decision side may change (depth
   * sizing, guards): the policy id, buckets and session templates must be the ones the engine started with, since
   * its sessions were granted for them.
   */
  retune(policy: PolicyVersion, guardHistory: EngineConfig['guardHistory']): void {
    const cur = this.cfg.policy
    if (policy.policyId !== cur.policyId || policy.session !== cur.session || policy.buckets !== cur.buckets) throw new Error(`retune: ${policy.policyId} is not a retuning of ${cur.policyId}`)
    this.pendingRetune = { policy, guardHistory }
  }

  async review(): Promise<ReviewResult> {
    if (this.pendingRetune) {
      this.cfg.policy = this.pendingRetune.policy
      this.cfg.guardHistory = this.pendingRetune.guardHistory
      this.pendingRetune = null
    }
    if (!this.cfg.decideOnly) {
      await this.watchReleased()
      await this.resumePending()
      await this.resumeIncluded()
    }
    // A bridge-out settled failed by the resumes above (a late revert, unincludable) holds bridging before this review decides.
    this.reportBridgeFailures()
    let obs: Observation
    try {
      obs = await this.observe()
    } catch (e) {
      if (e instanceof ReasonError) return { kind: 'observation-failed', code: e.code, detail: e.detail }
      throw e
    }
    // otto/mamoru#215: what the account holds on its other chains. A hook that cannot answer holds the review: a
    // decision without it would size the local buckets on part of the account.
    if (this.cfg.remote) {
      try {
        obs = { ...obs, remote: await this.cfg.remote(obs.block.number, obs) }
      } catch (e) {
        if (e instanceof ReasonError) return { kind: 'observation-failed', code: e.code, detail: e.detail }
        return { kind: 'observation-failed', code: 'OBS_RPC_UNAVAILABLE', detail: `remote value: ${(e as Error).message?.split('\n')[0] ?? String(e)}` }
      }
    }
    // otto/mamoru#278: an open release on a V4 remote Safe. A hook that cannot answer holds the review: deciding without
    // it could place what the home asked back.
    if (this.cfg.release) {
      try {
        const release = await this.cfg.release()
        if (release && release.amount > 0n) obs = { ...obs, release }
      } catch (e) {
        if (e instanceof ReasonError) return { kind: 'observation-failed', code: e.code, detail: e.detail }
        return { kind: 'observation-failed', code: 'OBS_RPC_UNAVAILABLE', detail: `release: ${(e as Error).message?.split('\n')[0] ?? String(e)}` }
      }
    }
    // otto/mamoru#401: a pool the policy would refuse every entry in. A failed read decides without it, as before.
    if (this.cfg.depthShort) {
      try {
        const short = await this.cfg.depthShort(obs.block.number)
        if (short.length) obs = { ...obs, depthShort: short }
      } catch (e) {
        console.error(`[engine] ${this.cfg.account}: policy depth not read, entries are not held for it this review: ${thrownSummary(e)}`)
      }
    }
    // otto/mamoru#410: each priced op sized to what the policy takes in that pool. A failed read decides without it.
    if (this.cfg.opRoom) {
      try {
        const room = await this.cfg.opRoom(obs.block.number)
        if (room.length) obs = { ...obs, opRoom: room }
      } catch (e) {
        console.error(`[engine] ${this.cfg.account}: per-op depth not read, ops are not cut for it this review: ${thrownSummary(e)}`)
      }
    }
    // Never decide on a view older than the engine's own last operation: a provider serving a head behind it shows
    // the account as it was before that operation, and the same step would be proposed again. The reviews used to be
    // minutes apart, which hid this; they can now follow each other in seconds.
    const floor = this.observationFloorNow()
    if (obs.block.number < floor) {
      return { kind: 'observation-failed', code: 'EHG_OBSERVATION_STALE', detail: `observed at block ${obs.block.number}, the last operation is in block ${floor}` }
    }
    // otto/mamoru#332: with the observation's block, so a peer read for the cap can be pinned to this very read.
    const cap = await this.cfg.cap?.(obs.block.number)
    const weekAgo = obs.block.timestamp - 7n * 86_400n
    const recent = this.reranges.filter((r) => r.at > weekAgo)
    obs = { ...obs, lastRerangeAt: this.lastRerangeAt, ...(recent.length ? { recentReranges: recent } : {}), ...this.cfg.peerPositions?.(), ...shadowInputsOf(this.cfg.policy, this.cfg), ...(cap ? { cap: { ...cap, reinvestUsdc: this.reinvestOf(obs) } } : {}), ...(this.cfg.exitOptIn?.() === true ? { exitOptIn: true } : {}), ...harvestedObs(this.cfg.harvested?.(obs.balances, obs.block.number), obs.balances) }
    // otto/mamoru#413: the savings books, read after the balances and vaults they are kept within.
    const books = this.cfg.savings?.(obs.balances, obs.vaults, obs.block.number)
    if (books) obs = { ...obs, savings: books }
    if (this.outOfRangeSeed) {
      const seed = this.outOfRangeSeed
      this.outOfRangeSeed = undefined
      // Only the wait rule reads time from before this engine: any other version keeps the dwell it had (it restarts).
      if (this.cfg.policy.range.lazy?.maxWaitSeconds !== undefined) this.outOfRange = outOfRangeFromSeed(seed, obs.block.timestamp)
    }
    // The same freshness while running: reviews that stopped for longer than the gap (no restart) may have missed the
    // price coming back, so the clock starts again.
    if (this.outOfRangeReviewedAt !== null && obs.block.timestamp - this.outOfRangeReviewedAt > OUT_OF_RANGE_SEED_GAP_S) this.outOfRange = new Map()
    this.outOfRangeReviewedAt = obs.block.timestamp
    const before = this.outOfRange
    this.outOfRange = outOfRangeSinceOf(before, obs)
    const changed = before.size !== this.outOfRange.size || [...this.outOfRange].some(([id, at]) => before.get(id) !== at)
    // An empty clock that stays empty is never handed out: nothing to keep, and no write for every in-range account.
    if (changed || (this.outOfRange.size > 0 && (this.outOfRangeSavedAt === null || obs.block.timestamp - this.outOfRangeSavedAt >= OUT_OF_RANGE_SAVE_S))) {
      this.outOfRangeSavedAt = obs.block.timestamp
      this.hooks.onOutOfRange?.(this.outOfRange, obs.block.timestamp)
    }
    if (this.cfg.policy.range.lazy) obs = withOutOfRangeSince(obs, this.outOfRange)
    this.lastObservation = obs
    // otto/mamoru#358: the held history is read after the decision and its op, never in front of a risk rule.
    try {
      return await this.decideAndRun(obs)
    } finally {
      await this.catchUpHeldHistory(obs)
    }
  }

  private async decideAndRun(obs: Observation): Promise<ReviewResult> {
    // otto/mamoru#569 (HEA-B2, review of #575 round 4): stuck proposals are left out before the choice, so another
    // position's harvest (or the next candidate) is planned in their place instead of the review holding.
    this.pruneStuck(obs)
    const skip = (p: Proposal) => this.stuckHolds(p)
    let decision = decide(obs, this.cfg.policy, skip)
    // Merge gate, round 7: a proposal whose premise is the one its simulation just refused is not simulated again (the
    // premise dedupe), so it never reached noteOutcome and its streak stayed at one: on a quiet pool it was held for good
    // and starved the next position. Such a repeat counts as the same refusal once more; once it is stuck, the choice is
    // made again without it.
    if (this.countRepeat(decision, obs)) decision = decide(obs, this.cfg.policy, skip)
    // #101: report only when the set of rules that would fire changes, not on every review.
    const shadowSig = (decision.shadowRisk ?? []).map((r) => `${r.code}:${r.pool}:${r.window ?? ''}`).join(',')
    if (shadowSig !== this.shadowSig) {
      this.shadowSig = shadowSig
      this.hooks.onShadowRisk?.(decision.shadowRisk ?? [])
    }
    this.depositsAfter = obs.safeBlock.number > this.depositsAfter ? obs.safeBlock.number : this.depositsAfter
    const key = decision.proposal ? proposalKey(decision.proposal) : ''
    const backedOff = !!decision.proposal && this.backoff.some((b) => b.until > obs.block.timestamp && (b.premiseHash === decision.premiseHash || b.key === key))
    const repeated = (!!decision.proposal && repeatsDiscard(this.journal.lastDiscarded(), decision.premiseHash)) || backedOff
    // otto/mamoru#569 (HEA-B2): belt and braces: decide already left stuck proposals out.
    const stuck = !!decision.proposal && this.stuckHolds(decision.proposal)
    const held = stuck ? 'REVIEW_STUCK' : await heldBy(decision.proposal, repeated, this.cfg)
    const record = this.journal.recordDecision(decision, held)
    if (!decision.proposal || held || this.cfg.decideOnly) return { kind: 'decided', observation: obs, record, op: null }
    const op = this.journal.propose(record, decision.proposal.grant)
    const p = decision.proposal
    this.capFreeing = p.kind === 'rerange' || p.kind === 'reduce' || p.kind === 'harvest' || (p.kind === 'enter_swap' && p.tokenIn !== this.cfg.policy.savingsAsset)
    this.capSpending = !this.capFreeing
    if (p.kind === 'enter_mint' || p.kind === 'increase_liquidity' || p.kind === 'rerange') this.cfg.onEntering?.(p.pool)
    // An op settled RECON_UNINCLUDABLE is backed off where it is settled (`settlePending`).
    try {
      await this.runOp(op, obs, decision)
      this.noteOutcome(op, obs)
    } finally {
      this.reportBridgeFailures()
    }
    return { kind: 'decided', observation: obs, record, op }
  }

  /** otto/mamoru#569 (HEA-B2): the proposals stuck now, for the operator's health snapshot and its one alert. */
  stuck(): StuckKey[] {
    return [...this.stuckKeys.values()]
  }

  /** otto/mamoru#569 (HEA-A2): keys that were stuck, re-armed, and had an op included since the last call. */
  takeRecovered(): string[] {
    const out = this.recoveredKeys
    this.recoveredKeys = []
    return out
  }

  /** otto/mamoru#569 (HEA-A2): an op was included: it is not stuck any more, and a re-armed key has landed again. */
  private includedAgain(op: OpRecord): void {
    const key = stuckKeyOf(op.intent)
    this.simDiscards.delete(key)
    // A stuck exit (never held) or a re-armed key that lands has recovered (review of #575 round 5).
    const wasStuck = this.stuckKeys.delete(key)
    if (this.rearmed.delete(key) || wasStuck) this.recoveredKeys.push(key)
  }

  /**
   * HEA-B3, every review: a stuck key whose state changed (the policy, or the positions on its pool, a re-range that
   * replaced its tokenId included) is re-armed, counted from zero, whether or not it is proposed again. Review of #575:
   * a key that never came back stayed stuck, and /ops kept showing REVIEW_STUCK.
   */
  private pruneStuck(obs: Observation): void {
    for (const [key, s] of this.stuckKeys) {
      if (stuckFingerprint(obs, this.cfg.policy, s.pool) === s.fingerprint) continue
      this.stuckKeys.delete(key)
      this.simDiscards.delete(key)
      this.rearmed.add(key)
    }
  }

  /** HEA-B2: held while stuck on the same state (pruneStuck ran first this review); an exit never is. */
  private stuckHolds(p: Proposal): boolean {
    return this.stuckKeys.get(stuckKeyOf(p))?.holds === true
  }

  /**
   * Merge gate, round 7: a decision that repeats the premise of the last discarded op, refused by a simulation verdict
   * for the same proposal, is that refusal once more (nothing it was decided on changed). Counted like a new discard;
   * true when that made the proposal stuck now, so the caller decides again without it.
   */
  private countRepeat(decision: Decision, obs: Observation): boolean {
    const last = this.journal.lastDiscarded()
    const p = decision.proposal
    if (!p || !last || !repeatsDiscard(last, decision.premiseHash) || !SIM_VERDICT_CODES.has(last.stateCode) || stuckKeyOf(last.intent) !== stuckKeyOf(p)) return false
    if (this.stuckHolds(p)) return false
    this.noteOutcome(last, obs)
    return this.stuckHolds(p)
  }

  /** HEA-B1/B2: counts this review's op outcome against its proposal (stuckKeyOf: kind, pool and position). */
  private noteOutcome(op: OpRecord, obs: Observation): void {
    const key = stuckKeyOf(op.intent)
    // Review of #575 round 4: a streak that ends ends its episode too, so a new streak opens a new one (and pages).
    const end = () => {
      this.simDiscards.delete(key)
      this.stuckKeys.delete(key)
    }
    if (op.state !== 'discarded') {
      if (op.state === 'proposed' || op.state === 'prepared' || op.state === 'simulated') return
      // Landed while still listed stuck (includedAgain did not see it first): recovered all the same.
      const landed = this.stuckKeys.has(key) && (op.state === 'included' || op.state === 'confirmed')
      end()
      if (landed && !this.recoveredKeys.includes(key)) this.recoveredKeys.push(key)
      return
    }
    if (PROVIDER_FAULT_CODES.has(op.stateCode)) return
    if (!SIM_VERDICT_CODES.has(op.stateCode)) return end()
    const prev = this.simDiscards.get(key)
    if (prev && prev.code !== op.stateCode) end()
    const count = prev?.code === op.stateCode ? prev.count + 1 : 1
    this.simDiscards.set(key, { code: op.stateCode, count })
    if (count < SIM_DISCARD_STUCK_AFTER && op.stateCode !== 'EHG_COLLECT_DIVERGENCE') return
    const detail = this.journal.transitions.filter((t) => t.opId === op.opId).at(-1)?.detail ?? ''
    // The same streak goes on (an exit, tried every review): same episode, same `since`, so it pages once.
    const cur = this.stuckKeys.get(key)
    const since = cur ? cur.since : obs.block.timestamp
    this.stuckKeys.set(key, { key, pool: op.intent.pool, code: op.stateCode, count, since, detail, fingerprint: stuckFingerprint(obs, this.cfg.policy, op.intent.pool), holds: !NEVER_HELD.has(op.intent.kind) })
    this.rearmed.delete(key)
  }

  /**
   * otto/mamoru#357: a provider that did not answer (a Monad RPC timeout in prepare or the simulation) left the unsigned
   * op live, and every review after it held DECIDE_SLOT_BUSY until a restart. Such an op is discarded. Nothing of it left
   * the process: `run` signs locally with the session key and records `signed` before the bundler sees any byte, so an op
   * still proposed, prepared or simulated was never sent. Any other throw (a bug) keeps the op live, as before: fail-stop.
   * The original error always reaches the caller, which logs the review error.
   */
  private async runOp(op: OpRecord, obs: Observation, decision: Decision): Promise<void> {
    try {
      await this.run(op, obs, decision)
    } catch (e) {
      if (isTransportError(e)) {
        try {
          this.journal.discardUnsigned(op.opId, 'OBS_RPC_UNAVAILABLE', `provider did not answer before signing: ${thrownSummary(e)}`)
        } catch (d) {
          console.error(`[engine] ${op.opId}: discard after a provider error failed: ${(d as Error)?.message?.split('\n')[0] ?? String(d)}`)
        }
      }
      throw e
    }
  }

  /**
   * otto/mamoru#212: what was placed and idle at the last review, what the operation since did (took money out of the
   * positions, or spent savings on an entry), and what may be put back.
   */
  private capPlaced: bigint | null = null
  private capIdle: bigint | null = null
  private capFreeing = false
  private capSpending = false
  private reinvest = 0n

  /**
   * otto/mamoru#212: savings the engine's own operation freed (a re-range, a reduce, a sale of idle volatile, a
   * converting harvest), which it may put back whatever the cap says: completing a re-range is not new money. Credited
   * only with the idle savings that operation actually added, never more than what left the positions: a price drop,
   * a deposit or an owner operation credits nothing. Placing uses it up; idle savings that fall without an entry (the
   * owner took money out) clear it, and so does any owner operation (resetCapReinvest). In memory: a restart forgets it.
   */
  private reinvestOf(obs: Observation): bigint {
    const placed = placedOf(obs, this.cfg.policy)
    const idle = safeSavings(obs, this.cfg.policy)
    if (this.capPlaced !== null && this.capIdle !== null) {
      const dPlaced = placed - this.capPlaced
      const dIdle = idle - this.capIdle
      if (this.capFreeing && dIdle > 0n && dPlaced < 0n) this.reinvest += dIdle < -dPlaced ? dIdle : -dPlaced
      else if (dPlaced > 0n) this.reinvest = this.reinvest > dPlaced ? this.reinvest - dPlaced : 0n
      if (dIdle < 0n && !this.capSpending && !this.capFreeing) this.reinvest = 0n
    }
    this.capPlaced = placed
    this.capIdle = idle
    this.capFreeing = false
    this.capSpending = false
    if (this.reinvest > idle) this.reinvest = idle
    return this.reinvest
  }

  /** otto/mamoru#212: an owner operation (a withdrawal, a stop) ran: nothing it moved is the engine's to put back. */
  resetCapReinvest(): void {
    this.reinvest = 0n
    this.capPlaced = null
    this.capIdle = null
  }

  /** Bridge-out ops already handed to `bridgeFailed`. */
  private readonly bridgeFailuresReported = new Set<string>()

  /**
   * Review round 2 of #144: every bridge-out op that ended discarded or failed, once, to `bridgeFailed`. Not one whose
   * nonce another op took (nothing was wrong with the bridge).
   */
  private reportBridgeFailures(): void {
    if (!this.hooks.bridgeFailed) return
    for (const o of this.journal.ops) {
      if (o.intent.kind !== 'bridge_out' || (o.state !== 'discarded' && o.state !== 'failed') || this.bridgeFailuresReported.has(o.opId)) continue
      this.bridgeFailuresReported.add(o.opId)
      if (o.stateCode === 'RECON_NONCE_CONSUMED_BY_OTHER') continue
      try {
        this.hooks.bridgeFailed(o.opId, o.stateCode ?? 'failed')
      } catch {}
    }
  }

  private session(name: string): EngineSession | undefined {
    return [...this.sessions].reverse().find((s) => s.name === name)
  }

  private async run(op: OpRecord, obs: Observation, decision: Decision): Promise<void> {
    const j = this.journal
    const proposal = decision.proposal!
    const session = this.session(proposal.grant)
    if (!session) return void j.move(op.opId, 'discarded', 'SESSION_MISSING')
    if (proposal.kind === 'enter_mint' && this.hooks.mintAllowed && !this.hooks.mintAllowed()) return void j.move(op.opId, 'discarded', 'INVENTORY_FULL')

    // prepare: fresh block, quotes, calls, pre-check and the unsigned userOp.
    const block = await this.client.getBlock({ blockTag: 'latest' })
    let prepared: Prepared
    try {
      prepared = await this.prepareCalls(proposal, block.number, block.timestamp, session)
    } catch (e) {
      if (e instanceof ReasonError) return void j.move(op.opId, 'discarded', e.code, {}, e.detail)
      throw e
    }
    const callData = executeCallData(prepared.calls)
    // otto/mamoru#215: a bridge's pool is on the other chain; no MamoruActionPolicy of this one covers it.
    // otto/mamoru#210: a vault op touches no pool either.
    if (proposal.kind !== 'bridge_out' && proposal.kind !== 'vault_deposit' && proposal.kind !== 'vault_redeem') await this.syncActionPolicyLedger(proposal.pool, block.number, 'tokenId' in proposal && typeof proposal.tokenId === 'bigint' ? proposal.tokenId : undefined)
    const pre = precheck(
      { sender: this.cfg.account, callData, signature: useModeSignature(session.permissionId, '0x') },
      { chainId: this.cfg.chainId, now: Number(block.timestamp), ledger: this.ledger },
    )
    if (!pre.ok && pre.code.startsWith('SESSION_')) return void j.move(op.opId, 'discarded', pre.code, {}, pre.detail)
    const nonce = await this.entryPointNonce(block.number)
    const baseFee = block.baseFeePerGas ?? 0n
    // Review of #247: a V4 op carries its kind's measured limits and the chain's fee ceiling (gas-rate sizing).
    const caps = this.cfg.policy.actionPolicy?.gasPolicy?.caps
    const gas = isV4Policy(this.cfg.policy.actionPolicy) ? v4EngineGas(v4OpKind(proposal.kind), this.cfg.chainId, baseFee, caps) : engineGas(baseFee, caps)
    // Spec 007 T7: a v4 session's MamoruGasPolicy refuses an op over its owner-signed caps; at a basefee that leaves no
    // room under maxFeePerGas the engine waits instead of sending one that cannot validate.
    if (!gas) return void j.move(op.opId, 'discarded', 'GAS_PRICE_OVER_CAP', {}, `basefee ${baseFee}`)
    let userOp = draftUserOp(this.cfg.account, nonce, callData, gas)
    j.move(op.opId, 'prepared', 'EHG_OK', {
      prepareBlock: block.number,
      permissionId: session.permissionId,
      calls: prepared.calls,
      callData,
      quote: prepared.quote,
      expiresAt: prepared.expiresAt,
      precheck: pre.ok ? 'SESSION_ACTIVE' : pre.code,
      nonceKey: this.nonceKey,
      nonce,
      userOp,
      ehg: [{ gate: 'ehg', verdict: 'GO', reason: 'EHG_OK' }],
    })
    if (!pre.ok) return void j.move(op.opId, 'discarded', pre.code, {}, pre.detail)

    // simulate: eth_simulateV1 from the EntryPoint, deltas against the intent.
    let sim: Simulation
    try {
      // otto/mamoru#429: the eth_call reader (no logs) only for kinds whose checks read no event, on Monad.
      const readerFallback = this.registry.chainId === MONAD_CHAIN_ID && READER_SAFE_KINDS.has(proposal.kind)
      sim = await simulateFromEntryPoint(this.client, this.cfg.account, callData, block.number, this.registry, { readerFallback })
    } catch (e) {
      if (e instanceof ReasonError) return void j.move(op.opId, 'discarded', e.code, {}, e.detail)
      throw e
    }
    if (!sim.ok) return void j.move(op.opId, 'discarded', 'EHG_SIM_REVERT', { simulation: sim }, sim.revert)
    // otto/mamoru#429: a run without logs never reaches a check that reads events (harvest: its Collect; bridge-out: its
    // DepositForBurn). Belt and braces: the reader is only asked for READER_SAFE_KINDS.
    if (sim.logsRead === false && !READER_SAFE_KINDS.has(proposal.kind)) {
      return void j.move(op.opId, 'discarded', 'EHG_SIM_UNAVAILABLE', {}, `a ${proposal.kind} is checked against its events, and no provider served eth_simulateV1`)
    }
    // otto/mamoru#569, spec 015 HEA-R3: a harvest whose pool pays far from what the position manager reports halts with its
    // own code (EHG_COLLECT_DIVERGENCE), never as an ordinary mismatch.
    if (proposal.kind === 'harvest') {
      const v = this.harvestVerdict(proposal, sim, obs.positions.find((x) => x.tokenId === proposal.tokenId))
      if (v) return void j.move(op.opId, 'discarded', v.code, { simulation: sim }, v.detail)
    }
    const mismatch = this.deltaMismatch(proposal, prepared, sim)
    if (mismatch) return void j.move(op.opId, 'discarded', 'EHG_SIM_DELTA_MISMATCH', { simulation: sim }, mismatch)
    // otto/mamoru#61: a chain that charges the gas limit gets limits sized from this simulation (tightUserOpGas).
    if (this.cfg.gasModel === 'gas_limit') {
      const tight = tightUserOpGas(userOp, sim.gasUsed)
      if (!tight) return void j.move(op.opId, 'discarded', 'AA_GAS_MARGIN_EXCEEDED', { simulation: sim }, `simulated ${sim.gasUsed} gas: the tight limits would exceed the engine's`)
      userOp = draftUserOp(this.cfg.account, nonce, callData, tight)
    }
    j.move(op.opId, 'simulated', 'EHG_OK', { simulation: sim, ...(this.cfg.gasModel === 'gas_limit' ? { userOp } : {}), ehg: [...op.ehg, { gate: 'ehg', verdict: 'GO', reason: 'EHG_OK' }] })
    if (proposal.kind === 'harvest' && !this.harvestCollectsFees(proposal, prepared, sim)) {
      return void j.move(op.opId, 'discarded', 'OP_DECISION_STALE', {}, 'the harvest no longer collects any fees')
    }

    // sign: nonce, userOp, hash and signature in one step, only from `simulated`.
    const now = await this.client.getBlock({ blockTag: 'latest' })
    const premise = await this.client.getBlock({ blockNumber: obs.block.number })
    const blocker = signBlocker({
      mode: this.cfg.mode,
      chainId: this.cfg.chainId,
      signingChainIds: this.cfg.signingChainIds,
      observationAgeSeconds: Number(now.timestamp - obs.block.timestamp),
      observationTtlSeconds: this.cfg.policy.execution.observationTtlSeconds,
      observationCanonical: premise.hash === obs.block.hash,
      preparedNonce: nonce,
      chainNonce: await this.entryPointNonce(now.number),
    })
    if (blocker) return void j.move(op.opId, 'discarded', blocker)
    const replaced = this.replacementRefusal(nonce, now.timestamp, proposal)
    if (replaced) return void j.move(op.opId, 'discarded', 'OP_NONCE_MOVED', {}, replaced)
    const hash = userOpHash(userOp, this.cfg.chainId, this.registry)
    // otto/mamoru#215: a bridge-out is in the operator's bridge journal (on disk, counted in flight) before it is signed;
    // without the journal it is never signed.
    if (proposal.kind === 'bridge_out') {
      const refusal = this.journalBridge(op.opId, proposal, hash, nonce, block.number, BigInt(session.grant.userOp.validUntil))
      if (refusal) return void j.move(op.opId, 'discarded', 'BRIDGE_JOURNAL_UNAVAILABLE', {}, refusal)
    }
    const signed = await this.signUserOp(proposal, userOp, hash, session.permissionId)
    j.move(op.opId, 'signed', 'OP_SIGNED', { userOp: signed, userOpHash: hash })

    // send: the same bytes to a standard ERC-4337 endpoint.
    try {
      const accepted = await this.bundler.sendUserOperation(signed)
      if (accepted.toLowerCase() !== hash.toLowerCase()) throw new Error(`bundler answered hash ${accepted}, journal has ${hash}`)
    } catch (e) {
      if (e instanceof BundlerRpcError) return void (await this.bundlerRejected(op, proposal, prepared, e.message))
      if (e instanceof ReasonError && e.code === 'BUNDLER_UNAVAILABLE') return void j.move(op.opId, 'pending_reconciliation', 'BUNDLER_UNAVAILABLE', {}, e.detail)
      throw e
    }
    j.move(op.opId, 'submitted', 'BUNDLER_ACCEPTED')

    // await: the RPC's UserOperationEvent is the proof; the bundler receipt is checked against it.
    let ev = null
    const maxWait = this.cfg.maxWaitBlocks ?? MAX_WAIT_BLOCKS
    for (let i = 0; i < maxWait && !ev; i++) {
      ev = await readUserOpEvent(this.client, hash, block.number, this.registry)
      if (!ev) await this.hooks.waitBlock()
    }
    if (!ev) return void j.move(op.opId, 'pending_reconciliation', 'RECON_TIMEOUT')
    // The RPC event stays the authority; the bundler receipt is reconciled against it and the journal, and any conflict is kept.
    const receipt = await this.bundler.getUserOperationReceipt(hash)
    const receiptCheck = reconcileReceipt({ userOpHash: hash, sender: this.cfg.account, nonce }, ev, receipt)
    if (ev.sender.toLowerCase() !== this.cfg.account.toLowerCase() || ev.nonce !== nonce) throw new Error(`${op.opId}: UserOperationEvent of ${ev.sender} nonce ${ev.nonce} for our hash`)
    this.rejections.delete(proposalKey(op.intent))
    this.requotes.delete(proposalKey(op.intent))
    this.includedAgain(op)
    j.move(
      op.opId,
      'included',
      'OP_INCLUDED',
      {
        included: { blockNumber: ev.blockNumber, blockHash: ev.blockHash, txHash: ev.txHash, success: ev.success, actualGasCost: ev.actualGasCost },
        bundlerReceipt: receipt ?? undefined,
        receiptCheck,
      },
      receiptCheck.status === 'match' ? undefined : `bundler receipt ${receiptCheck.status}${receiptCheck.status === 'mismatch' ? `: ${receiptCheck.fields.join(', ')}` : ''}; RPC event kept`,
    )

    // confirm: only in a block at or below `safe` whose hash is still canonical (FR-ENG-008).
    for (let i = 0; i < maxWait; i++) {
      const s = await isSafeAndCanonical(this.client, ev.blockNumber, ev.blockHash)
      if (!s.canonical) return void j.move(op.opId, 'pending_reconciliation', 'RECON_REORGED')
      if (s.safe) {
        if (!ev.success) return void j.move(op.opId, 'failed', 'EXEC_INNER_REVERT', { confirmedSafeBlock: s.safeBlock })
        j.move(op.opId, 'confirmed', 'EXEC_OK', { confirmedSafeBlock: s.safeBlock })
        await this.afterConfirmed(op, proposal, pre.calls, ev.logs)
        return
      }
      await this.hooks.waitBlock()
    }
    // Still above `safe`: stays `included`; the next review holds on the busy slot.
  }

  /** A signed op the bundler refused (BUNDLER_REJECTED). */
  private async bundlerRejected(op: OpRecord, proposal: Proposal, prepared: Prepared, message: string): Promise<void> {
    const refusal = await this.validationRefusal(proposal, prepared, message)
    this.journal.move(op.opId, 'pending_reconciliation', 'BUNDLER_REJECTED', {}, refusal ? `${refusal.tag} ${refusal.detail}: ${message}` : message)
    // otto/mamoru#564: minimums the price moved past at validation are quoted again by a new op, never re-sent. Review
    // of #556 (P1): only when the latest block still refuses them (`confirmed`), not on a dip that may already be over.
    if (refusal?.tag === PROVIDE_MINIMUMS_REFUSED && refusal.confirmed && this.cfg.mode === 'live' && this.requoteRefused(this.journal.op(op.opId))) return
    // Live (otto/mamoru#140): a rejection is not a cancellation. The signed bytes may still land while the nonce is
    // unused; the op is settled from the chain (nonce, expiry, permission) now and at every later review.
    if (this.cfg.mode === 'live') await this.settlePending(this.journal.op(op.opId))
  }

  /**
   * otto/mamoru#564: what a validation refusal of this op was, when the bundler's reason names a PolicyViolation by the
   * account's own MamoruActionPolicy (`entryPointReason` in the operator's bundler). For a mint or increase, a refusal
   * is a minimum refusal (PROVIDE_MINIMUMS_REFUSED) when what the position takes at the spot of one of the last
   * PROVIDE_REFUSAL_BLOCKS blocks (the bundler's validation window) is under the op's minimums: `_checkProvide`'s own
   * arithmetic (`providedAt`); `confirmed` when the latest of them still is. Any other refusal by that policy is
   * ACTION_POLICY_REFUSED. Review of #556 (P1): a spot that cannot be read leaves it VALIDATION_REFUSAL_UNCLASSIFIED,
   * never untagged (an untagged PolicyViolation is a spending limit to the spend hold). Null when the reason names no
   * PolicyViolation by that policy: the op is then journaled and settled as before.
   */
  private async validationRefusal(p: Proposal, prepared: Prepared, message: string): Promise<{ tag: typeof PROVIDE_MINIMUMS_REFUSED | typeof ACTION_POLICY_REFUSED | typeof VALIDATION_REFUSAL_UNCLASSIFIED; detail: string; confirmed?: boolean } | null> {
    const policy = this.cfg.policy.actionPolicy?.address
    const named = /PolicyViolation\(0x[0-9a-fA-F]{64}, (0x[0-9a-fA-F]{40})\)/.exec(message)?.[1]
    if (!policy || !named || !isAddressEqual(named as Address, policy)) return null
    const other = { tag: ACTION_POLICY_REFUSED, detail: `refused by ${policy}` } as const
    if ((p.kind !== 'enter_mint' && p.kind !== 'increase_liquidity') || !prepared.provide) return other
    const mins = prepared.provide
    try {
      const latest = await this.client.getBlockNumber()
      const pool = entry(p.pool, this.registry).address
      const blocks = Array.from({ length: PROVIDE_REFUSAL_BLOCKS }, (_, i) => latest - BigInt(i)).filter((b) => b >= 0n)
      const slots = await Promise.all(blocks.map((blockNumber) => this.client.readContract({ address: pool, abi: uniswapV3PoolAbi, functionName: 'slot0', blockNumber })))
      const read = slots.map(([sqrtPriceX96, tick]) => {
        const took = providedAt(sqrtPriceX96, p.tickLower, p.tickUpper, p.amount0Desired, p.amount1Desired)
        return { tick, took, under: took.amount0 < mins.amount0Min || took.amount1 < mins.amount1Min }
      })
      const i = read.findIndex((r) => r.under)
      if (i < 0) return other
      const { tick, took } = read[i]!
      const confirmed = read[0]!.under
      return { tag: PROVIDE_MINIMUMS_REFUSED, confirmed, detail: `block ${blocks[i]} tick ${tick}: takes ${took.amount0}/${took.amount1}, minimums ${mins.amount0Min}/${mins.amount1Min}${confirmed ? '' : '; the latest block takes them again'}` }
    } catch (e) {
      // A read or the arithmetic on what it returned failed: unclassified, never untagged.
      return { tag: VALIDATION_REFUSAL_UNCLASSIFIED, detail: `refused by ${policy}; spot not read: ${thrownSummary(e)}` }
    }
  }

  /**
   * otto/mamoru#564: a mint or increase refused at validation for its minimums is freed now (RECON_UNINCLUDABLE, watched
   * in `released` like any freed op) so the next review decides and quotes it again at its own block and signs a new op.
   * Review of #556 (P1): the freed op stays pinned (`requotePending`) until the next op is about to be signed, which
   * must use exactly its nonce key and nonce (`replacementRefusal`), so at most one of the two can ever land. At most
   * PROVIDE_REQUOTES in a row for one kind and pool; past that the op is settled as before (it holds the slot until its
   * expiry, then backs off). The count restarts when one lands or after that backoff. False when it is not freed here.
   */
  private requoteRefused(op: OpRecord): boolean {
    const key = proposalKey(op.intent)
    const n = this.requotes.get(key) ?? 0
    // Review of #556 round 2: an op without an on-chain expiry would pin every later op on another key for ever.
    if (n >= PROVIDE_REQUOTES || op.nonce === undefined || op.nonceKey === undefined || op.expiresAt === undefined || op.expiresAt === null) return false
    this.requotes.set(key, n + 1)
    this.journal.move(op.opId, 'failed', 'RECON_UNINCLUDABLE', { requotePending: true }, `minimums refused at validation; quoted again by a new op on nonce ${op.nonce} (${n + 1} of ${PROVIDE_REQUOTES})`)
    this.released.push(this.journal.op(op.opId))
    return true
  }

  /**
   * Review of #556 (P1, round 2): before any op is signed, every op freed for a re-quote (`requotePending`, also those
   * carried from earlier engines) must agree with it. Null: sign (the pins it replaces are settled). Otherwise why the op
   * about to be signed is dropped. For each pin:
   * - past its expiry its calls revert wherever it lands: settled, no check;
   * - another nonce key: refused, the pin stays while it can still execute, except for an exit (`isRiskReducing`),
   *   which is signed with the pin left in place;
   * - another nonce (the freed op, or anything else, took it): refused, the pin settled;
   * - the same key and nonce: this op replaces it, settled once the op is cleared to sign.
   * The nonce about to be signed is the EntryPoint's full nonce (key << 64 | sequence) read at the latest block
   * (`signBlocker`), as journaled on the freed op; one whose key is not the engine's is refused outright. Every
   * settlement goes through `journal.settleRequotePin`, so a restart (Engine.carried, the operator's state) never brings a
   * settled pin back.
   */
  private replacementRefusal(nonce: bigint, nowTimestamp: bigint, p: Proposal): string | null {
    const exit = isRiskReducing(p, this.cfg.policy.savingsAsset)
    if (nonce >> 64n !== this.nonceKey) return `nonce ${nonce} is not on this engine's key ${this.nonceKey}`
    const refusals: string[] = []
    const replaced: OpRecord[] = []
    for (const pinned of this.released.filter((o) => o.requotePending)) {
      if (pinned.expiresAt === undefined || pinned.expiresAt === null || pinned.nonce === undefined || pinned.nonceKey === undefined) {
        refusals.push(`${pinned.opId} was freed for a re-quote without a nonce or expiry`)
        continue
      }
      if (nowTimestamp > pinned.expiresAt) {
        this.journal.settleRequotePin(pinned)
        continue
      }
      if (pinned.nonceKey !== this.nonceKey) {
        // Review of #556 round 3: an exit is never held for hours behind a pin on another key. It is not the decision the
        // freed op made (so the two cannot be the same entry twice), and it only takes risk off; the pin stays for the
        // next provide.
        if (exit) continue
        refusals.push(`${pinned.opId} was freed for a re-quote on nonce key ${pinned.nonceKey}; this op is on ${this.nonceKey}`)
        continue
      }
      if (pinned.nonce !== nonce) {
        this.journal.settleRequotePin(pinned)
        refusals.push(`${pinned.opId} was freed for a re-quote on nonce ${pinned.nonce}; the account is at ${nonce}`)
        continue
      }
      replaced.push(pinned)
    }
    if (refusals.length) return refusals.join('; ')
    for (const pinned of replaced) this.journal.settleRequotePin(pinned)
    return null
  }

  /** otto/mamoru#564: minimum refusals re-quoted in a row, by kind and pool (`requoteRefused`). */
  private readonly requotes = new Map<string, number>()

  /** Signs the userOp; a bridge-out whose signing fails is handed back to the journal as never signed (review of #144). */
  private async signUserOp(proposal: Proposal, userOp: Parameters<typeof signSessionUserOp>[0], hash: Hex, permissionId: Hex): ReturnType<typeof signSessionUserOp> {
    try {
      return await signSessionUserOp(userOp, this.cfg.chainId, permissionId, this.cfg.sessionKey, this.registry)
    } catch (e) {
      // Journaled but never signed: nothing can land, so the journal must not keep it in flight.
      if (proposal.kind === 'bridge_out') {
        try {
          this.hooks.bridgeUnsigned?.(hash)
        } catch {}
      }
      throw e
    }
  }

  /**
   * otto/mamoru#215: hands a bridge-out about to be signed to the operator's bridge journal (`beforeBridgeSign`). Returns
   * why it may not be signed (no journal, or the journal refused or failed to write it), or null once it is recorded.
   */
  private journalBridge(opId: string, p: Extract<Proposal, { kind: 'bridge_out' }>, hash: Hex, nonce: bigint, prepareBlock: bigint, validUntil: bigint): string | null {
    if (!this.hooks.beforeBridgeSign) return 'no bridge journal: a bridge-out is never signed without one'
    const destinationDomain = CCTP_DOMAIN_BY_CHAIN[p.chainId]
    if (destinationDomain === undefined) return `no CCTP domain for chain ${p.chainId}`
    try {
      this.hooks.beforeBridgeSign({ opId, account: this.cfg.account, recipient: this.bridgeRecipient(), depositor: this.bridgeDepositor(), chainId: p.chainId, pool: p.pool, bucket: p.bucket, amount: p.amount, destinationDomain, userOpHash: hash, nonceKey: this.nonceKey, nonce, validUntil, prepareBlock })
      return null
    } catch (e) {
      return `bridge journal: ${(e as Error).message?.split('\n')[0] ?? String(e)}`
    }
  }

  /** A live op left `pending_reconciliation` with signed bytes: settled from the chain when it can be (`settleUnincluded`). */
  private async resumePending(): Promise<void> {
    const op = this.journal.live
    // RECON_REORGED too: an op whose block was reorged out is looked for again, like any other (Sol review of #64).
    if (this.cfg.mode !== 'live' || !op || op.state !== 'pending_reconciliation') return
    await this.settlePending(op)
  }

  private async settlePending(op: OpRecord): Promise<void> {
    if (!op.userOpHash || op.nonce === undefined || !op.permissionId || op.prepareBlock === undefined) return
    const safe = await this.client.getBlock({ blockTag: 'safe' })
    const [nonceAtSafe, permissionEnabledAtSafe, ev] = await Promise.all([
      this.entryPointNonce(safe.number),
      this.client.readContract({ address: address('SmartSession', this.registry), abi: smartSessionAbi, functionName: 'isPermissionEnabled', args: [op.permissionId, this.cfg.account], blockNumber: safe.number }),
      readUserOpEvent(this.client, op.userOpHash, op.prepareBlock, this.registry),
    ])
    // Read before the move below: the journal may update the record in place.
    const rejected = op.stateCode === 'BUNDLER_REJECTED'
    const verdict = settleUnincluded({
      opNonce: op.nonce,
      nonceAtSafe,
      eventFound: !!ev,
      safeTimestamp: safe.timestamp,
      expiresAt: op.expiresAt ?? null,
      permissionEnabledAtSafe,
      rejected,
    })
    if (!verdict) return
    if (verdict.to === 'included') {
      if (ev!.sender.toLowerCase() !== this.cfg.account.toLowerCase() || ev!.nonce !== op.nonce) throw new Error(`${op.opId}: UserOperationEvent of ${ev!.sender} nonce ${ev!.nonce} for our hash`)
      this.rejections.delete(proposalKey(op.intent))
      this.requotes.delete(proposalKey(op.intent))
      return void this.journal.move(op.opId, 'included', 'OP_INCLUDED', { included: { blockNumber: ev!.blockNumber, blockHash: ev!.blockHash, txHash: ev!.txHash, success: ev!.success, actualGasCost: ev!.actualGasCost } }, 'found on chain after the bundler did not report it')
    }
    this.journal.move(op.opId, 'failed', verdict.code, {}, verdict.detail)
    if (verdict.code === 'RECON_UNINCLUDABLE') {
      // otto/mamoru#401: the same kind and pool rejected again waits twice as long (up to UNINCLUDABLE_BACKOFF_MAX_SECONDS).
      const key = proposalKey(op.intent)
      const n = rejected ? (this.rejections.get(key) ?? 0) + 1 : 1
      if (rejected) this.rejections.set(key, n)
      this.requotes.delete(key)
      this.backoff.push({ premiseHash: op.premiseHash, key, until: safe.timestamp + unincludableBackoff(n) })
      // Its bytes can still be included (past the expiry they revert, but they spend the nonce): watched until then.
      this.released.push(op)
    }
  }

  /**
   * otto/mamoru#140 (Sol review of #64): ops freed as RECON_UNINCLUDABLE whose signed bytes may still be included. Past
   * its expiry a swap, mint or decrease reverts inside the batch, but the userOp still validates, spends the nonce and
   * counts against the session's usage; a collect-only op still collects. The next op signed on that nonce then sees it
   * spent by another (RECON_NONCE_CONSUMED_BY_OTHER, handled). This keeps the account's own books right: once such an
   * op lands at a safe, canonical block it is recorded on its op (`lateIncluded`), its uses go into the ledger and, if
   * it executed, its effects (a harvest's savings row, a burn) are applied. An op is dropped from here once the nonce
   * at `safe` is past its own without its event: it can never land.
   */
  private readonly released: OpRecord[] = []

  /**
   * What the account must keep watching past this engine (a restart, a renewal, a stop): every released op, and the
   * live op whenever it is unsettled with signed bytes: signed, submitted, included but not yet safe (Sol review of the
   * rebase onto #60: a grant sweep can stop the engine before it confirms an included mint), or in
   * pending_reconciliation (a bundler rejection, a reorg). The operator stores these and hands them to the next engine
   * (`carried`), which applies a landing's effects.
   */
  carried(): OpRecord[] {
    const live = this.journal.live
    const unsettled = live && CARRIED_STATES.has(live.state) && live.userOpHash && live.nonce !== undefined && live.prepareBlock !== undefined
    const pending = unsettled ? [live] : []
    return [...this.released, ...pending.filter((o) => !this.released.includes(o))]
  }

  /** #337: blocks already searched for a released op's event without finding it, up to `through` (a safe block whose hash is `hash`). */
  private readonly opSearch = new Map<string, { through: bigint; hash: Hex }>()

  /**
   * #337: a released op's event, searched from its prepare block. Under `catchUpBlocks` a range wider than it (an op
   * carried for days) is searched one slice per review, ending at safe blocks whose hash held across the read and joined
   * to the slice before by its kept hash, so no request outlives the client's timeout. Null while the search is still
   * short of the safe block: no conclusion may be drawn from a missing event then.
   */
  private async searchReleased(op: OpRecord, safe: { number: bigint; hash: Hex }): Promise<UserOpEventRead | null | 'searching'> {
    const step = this.cfg.catchUpBlocks
    if (step === undefined) return readUserOpEvent(this.client, op.userOpHash!, op.prepareBlock!, this.registry)
    const key = op.userOpHash!
    const kept = this.opSearch.get(key)
    const joined = kept && kept.through >= op.prepareBlock! && kept.through <= safe.number && (await this.client.getBlock({ blockNumber: kept.through })).hash === kept.hash
    const from = joined ? kept.through + 1n : op.prepareBlock!
    // The blocks kept as searched are still the ones before this read once it is done, or the search starts over
    // (gate of #340: a reorg during the read could have moved a landing into what was already searched).
    const stillJoined = async () => !joined || (await this.client.getBlock({ blockNumber: kept.through })).hash === kept.hash
    if (safe.number >= from && safe.number - from >= step) {
      const to = from + step - 1n
      const before = (await this.client.getBlock({ blockNumber: to })).hash
      const ev = await readUserOpEvent(this.client, key, from, this.registry, to)
      if (ev) return ev
      if ((await this.client.getBlock({ blockNumber: to })).hash === before && (await stillJoined())) this.opSearch.set(key, { through: to, hash: before })
      else this.opSearch.delete(key)
      return 'searching'
    }
    const ev = await readUserOpEvent(this.client, key, from, this.registry)
    this.opSearch.delete(key)
    if (!ev && !(await stillJoined())) return 'searching'
    return ev
  }

  private async watchReleased(): Promise<void> {
    if (!this.released.length) return
    const safe = await this.client.getBlock({ blockTag: 'safe' })
    // otto/mamoru#530: each op is judged on its own nonce key (the upper 192 bits of its nonce), read once per key.
    const nonces = new Map<bigint, Promise<bigint>>()
    const nonceAt = (op: OpRecord) => {
      const key = op.nonce! >> 64n
      if (!nonces.has(key)) nonces.set(key, key === this.nonceKey ? this.entryPointNonce(safe.number) : this.client.readContract({ address: address('EntryPointV07', this.registry), abi: entryPointV07Abi, functionName: 'getNonce', args: [this.cfg.account, key], blockNumber: safe.number }))
      return nonces.get(key)!
    }
    for (const op of [...this.released]) {
      const nonceAtSafe = await nonceAt(op)
      // #337: the nonce at `safe` still the op's own means it has not landed at or below `safe` (a landing spends it),
      // and only a safe landing is applied below: nothing to search for yet. A days-old op of an account whose nonce
      // never moved was searched from its prepare block on every review, a request that outlived the client's timeout.
      if (this.cfg.catchUpBlocks !== undefined && nonceAtSafe === op.nonce) continue
      const found = await this.searchReleased(op, safe)
      if (found === 'searching') continue
      const ev = found
      if (!ev) {
        // otto/mamoru#530: dropped only once its own nonce is spent at `safe` (past it, never short of it: a reorg can
        // leave the chain's nonce below an op prepared on an unfinalized one) and its own event is not there: another
        // userOp spent it. The operator settles its row RECON_NONCE_CONSUMED_BY_OTHER.
        if (nonceAtSafe > op.nonce!) {
          this.released.splice(this.released.indexOf(op), 1)
          // The operator's stored copy goes too.
          try {
            this.journal.onMove?.(op)
          } catch {
            // dropped here all the same
          }
        }
        continue
      }
      if (ev.sender.toLowerCase() !== this.cfg.account.toLowerCase() || ev.nonce !== op.nonce) throw new Error(`${op.opId}: UserOperationEvent of ${ev.sender} nonce ${ev.nonce} for our hash`)
      const s = await isSafeAndCanonical(this.client, ev.blockNumber, ev.blockHash)
      if (!s.canonical || !s.safe) continue
      // Sol review round 3 of #64: the op stays watched until its effects are applied and the operator has stored it.
      // Effects that throw (an RPC read inside afterConfirmed) leave it here for the next tick; applied once
      // (`lateApplied`), they are not applied again when only the store failed.
      if (!op.lateApplied) {
        op.included = { blockNumber: ev.blockNumber, blockHash: ev.blockHash, txHash: ev.txHash, success: ev.success, actualGasCost: ev.actualGasCost }
        op.confirmedSafeBlock = s.safeBlock
        if (ev.success) await this.afterConfirmed(op, op.intent, op.calls ?? [], ev.logs)
        else this.recordUse(op, op.calls ?? [])
        op.lateIncluded = true
        op.lateApplied = true
      }
      this.released.splice(this.released.indexOf(op), 1)
      try {
        this.journal.onMove?.(op)
      } catch {
        // Not stored: watched again, so the next tick stores it (its effects are not applied twice).
        this.released.push(op)
      }
    }
  }

  /** An op left `included` when the wait ran out (slow `safe` head): confirm it once `safe` reaches its block. */
  private async resumeIncluded(): Promise<void> {
    const op = this.journal.live
    if (!op || op.state !== 'included' || !op.included || !op.userOpHash) return
    const s = await isSafeAndCanonical(this.client, op.included.blockNumber, op.included.blockHash)
    if (!s.canonical) return void this.journal.move(op.opId, 'pending_reconciliation', 'RECON_REORGED')
    if (!s.safe) return
    if (!op.included.success) return void this.journal.move(op.opId, 'failed', 'EXEC_INNER_REVERT', { confirmedSafeBlock: s.safeBlock })
    const ev = await readUserOpEvent(this.client, op.userOpHash, op.included.blockNumber, this.registry)
    if (!ev) return
    this.journal.move(op.opId, 'confirmed', 'EXEC_OK', { confirmedSafeBlock: s.safeBlock })
    await this.afterConfirmed(op, op.intent, op.calls ?? [], ev.logs)
  }

  private async afterConfirmed(op: OpRecord, proposal: Proposal, calls: Execution[], logs: Log[]): Promise<void> {
    // Once per op: a late landing whose later effects failed (a history read) is retried, its use is not counted again
    // (Sol review round 4 of #64).
    this.recordUse(op, calls)
    if (proposal.kind === 'enter_mint') {
      const minted = parseEventLogs({ abi: nonfungiblePositionManagerAbi, logs, eventName: 'Transfer' }).find(
        (l) => isAddressEqual(l.address, address('NonfungiblePositionManager', this.registry)) && isAddressEqual(l.args.to, this.cfg.account),
      )
      if (!minted) throw new Error(`${op.opId}: confirmed mint without a position transfer to the account`)
      op.mintedTokenId = minted.args.tokenId
      // otto/mamoru#461: the block of the transaction that minted it (its Transfer is among this userOp's logs).
      if (op.included) this.mintedAt.set(minted.args.tokenId.toString(), op.included.blockNumber)
      if (!this.allowedTokenIds.includes(minted.args.tokenId)) this.allowedTokenIds.push(minted.args.tokenId)
      this.hooks.onMinted?.(minted.args.tokenId, op.included?.blockNumber)
      // Spec 007 (#151) T4: a tokenId minted under a pool MamoruActionPolicy covers went through the policy's own
      // `mint` (T3's `prepareCalls`), which is exactly what `admittedPool` on chain records — mirror it here so a
      // later decrease/collect/burn of this tokenId passes precheck's admission check.
      if (this.actionPolicyConfigFor(proposal.pool)) this.ledger.admitTokenId(minted.args.tokenId, proposal.pool)
      if (!hasManageAny(this.cfg.policy)) {
        if (!this.hooks.requestManageGrant) throw new Error(`${op.opId}: policy ${this.cfg.policy.policyId} needs a manage grant per position`)
        this.addSession(await this.hooks.requestManageGrant(minted.args.tokenId, proposal.pool))
      }
    }
    if (proposal.kind === 'rerange') {
      const inc = op.included!
      this.lastRerangeAt = (await this.client.getBlock({ blockNumber: inc.blockNumber })).timestamp
      // #220: a merge keeps the cooldown and the re-mint path, not the weekly cap.
      this.reranges.push({ pool: proposal.pool, at: this.lastRerangeAt, block: inc.blockNumber, ...(proposal.why === 'merge' ? { merge: true as const } : {}) })
      this.hooks.onReranged?.(proposal.pool, this.lastRerangeAt, inc.blockNumber)
      const i = this.allowedTokenIds.indexOf(proposal.tokenId)
      if (i >= 0) this.allowedTokenIds.splice(i, 1)
    }
    if (proposal.kind === 'harvest') {
      const inc = op.included!
      const pool = entry(proposal.pool, this.registry)
      const collect = positionEvents(logs, this.registry).find((e) => e.kind === 'collect' && e.tokenId === proposal.tokenId)
      if (!collect) throw new Error(`${op.opId}: confirmed harvest without a Collect of ${proposal.tokenId}`)
      // FR-PRJ-003: the principal owed right before this Collect, folded from the canonical history, owner actions included.
      const owed = await this.principalOwed(proposal.tokenId, { block: inc.blockNumber, logIndex: collect.logIndex }, true)
      this.savingsLog.push(
        harvestRow({
          opId: op.opId,
          tokenId: proposal.tokenId,
          chainId: this.cfg.chainId,
          block: inc.blockNumber,
          blockHash: inc.blockHash,
          txHash: inc.txHash,
          at: new Date(Number((await this.client.getBlock({ blockNumber: inc.blockNumber })).timestamp) * 1000).toISOString(),
          logs,
          account: this.cfg.account,
          pool: pool.address,
          pendingBefore: owed.get(proposal.tokenId) ?? [0n, 0n],
          savingsIsToken0: pool.token0 === this.cfg.policy.savingsAsset,
          // otto/mamoru#140: a harvest only collects; the volatile fees stay in the account.
          converted: false,
          registry: this.registry,
        }),
      )
    }
  }

  /** The op's session use, into the ledger once (`useRecorded`). */
  private recordUse(op: OpRecord, calls: Execution[]): void {
    if (op.useRecorded) return
    this.ledger.recordIncluded(op.permissionId!, calls)
    op.useRecorded = true
  }

  private async entryPointNonce(blockNumber: bigint): Promise<bigint> {
    return this.client.readContract({
      address: address('EntryPointV07', this.registry),
      abi: entryPointV07Abi,
      functionName: 'getNonce',
      args: [this.cfg.account, this.nonceKey],
      blockNumber,
    })
  }

  /**
   * otto/mamoru#140. `decide` checked spot against the TWAP at the observation block; the calls are priced at a later
   * block, where a swap in that block could have moved slot0 and QuoterV2. The same check runs again here, at the
   * prepare block, for every operation that prices a pool. Returns the TWAP tick.
   */
  private async priceGuard(pool: string, blockNumber: bigint): Promise<number> {
    const e = entry(pool, this.registry)
    const { twapWindowSeconds, maxTwapDeviationTicks } = this.cfg.policy.execution
    const [[, tick], twap] = await Promise.all([
      this.client.readContract({ address: e.address, abi: uniswapV3PoolAbi, functionName: 'slot0', blockNumber }),
      twapTickAt(this.client, e.address, twapWindowSeconds, blockNumber),
    ])
    if (diverges(tick, twap, maxTwapDeviationTicks)) throw new ReasonError('EHG_PRICE_DIVERGENCE', `${pool}: tick ${tick} at block ${blockNumber}, TWAP ${twap}`)
    return twap
  }

  /**
   * Spec 007 T6: `priceGuard` for a v4-covered pool — the same slot0-vs-TWAP divergence check (otto/mamoru#140,
   * kept for every policy), but the TWAP read is MamoruActionPolicy's own two-window oracle (`poolOracle`, one
   * `observe([long, short, 0])`) instead of `twapTickAt`'s single-window one: no extra eth_call versus before (T3:
   * "no extra RPC per op if avoidable"), and the short window and liquidity it also returns feed the range math
   * (`v4Range`) right below. The divergence check itself still runs against the long TWAP, same as `priceGuard`.
   */
  private async priceGuardV4(pool: RegistryName, blockNumber: bigint, shortWindowSeconds: number): Promise<OracleRead> {
    const e = entry(pool, this.registry)
    const { twapWindowSeconds, maxTwapDeviationTicks } = this.cfg.policy.execution
    const [[, tick], oracle] = await Promise.all([
      this.client.readContract({ address: e.address, abi: uniswapV3PoolAbi, functionName: 'slot0', blockNumber }),
      this.poolOracle(pool, this.longWindow(pool, twapWindowSeconds), shortWindowSeconds, blockNumber),
    ])
    if (diverges(tick, oracle.twapLong, maxTwapDeviationTicks)) throw new ReasonError('EHG_PRICE_DIVERGENCE', `${pool}: tick ${tick} at block ${blockNumber}, TWAP ${oracle.twapLong}`)
    return oracle
  }

  /**
   * The router minimum of an engine swap, judged at the pool's TWAP and never at its spot: slot0 and a quote at the
   * block we read can both be moved by a swap in that same block, and the grant only asks amountOutMinimum > 0.
   * - otto/mamoru#140: never under what the input buys at the TWAP moved `maxTwapDeviationTicks` against the swap,
   *   less the tolerance (slippage, or the impact budget with depth sizing on); a quote under it is refused
   *   (EHG_PRICE_DIVERGENCE).
   * - otto/mamoru#127, depth sizing on: the quote (which crosses ticks) must be within `maxImpactBps` of what the
   *   input buys at the TWAP itself, the pool fee aside (EHG_SWAP_IMPACT_OVER_LIMIT).
   * The minimum is the largest of the usual slippage minimum on the quote and both floors.
   */
  private async swapMin(p: { pool: string; tokenIn: string; fee: number; amountIn: bigint }, amountOut: bigint, blockNumber: bigint, knownTwapTick?: number): Promise<bigint> {
    const e = entry(p.pool, this.registry)
    const { slippageBps, maxTwapDeviationTicks } = this.cfg.policy.execution
    const depth = this.cfg.policy.depth
    const impactBps = depth ? (depth.maxImpactBpsByPool?.[p.pool] ?? depth.maxImpactBps) : null
    const tokenInIsToken0 = e.token0 === p.tokenIn
    // Spec 007 (#151) T3: a v4-covered pool already read the TWAP (and ran the divergence check) for its own band
    // math right above; reuse it here rather than a second `observe`+`slot0` (T3: "no extra RPC per op if avoidable").
    const twapTick = knownTwapTick ?? (await this.priceGuard(p.pool, blockNumber))
    const tolerance = impactBps !== null && impactBps > slippageBps ? impactBps : slippageBps
    const floor = deviationFloor({ amountIn: p.amountIn, fee: p.fee, twapTick, tokenInIsToken0, deviationTicks: maxTwapDeviationTicks, slippageBps: tolerance })
    const impactFloor = impactBps !== null ? twapFloor(p.amountIn, p.fee, twapTick, tokenInIsToken0, impactBps) : 0n
    if (amountOut < impactFloor) throw new ReasonError('EHG_SWAP_IMPACT_OVER_LIMIT', `${p.pool}: quote ${amountOut} for ${p.amountIn}, under ${impactFloor} (TWAP tick ${twapTick}, ${impactBps} bps)`)
    const min = swapMinimum(amountOut, slippageBps, floor)
    if (min === null) throw new ReasonError('EHG_PRICE_DIVERGENCE', `${p.pool}: quote ${amountOut} for ${p.amountIn} ${p.tokenIn}, under the TWAP floor ${floor} (tick ${twapTick})`)
    return impactFloor > min ? impactFloor : min
  }

  /**
   * otto/mamoru#140: the on-chain expiry of a swap batch. With the deadline action in the session grant, the batch
   * carries SwapRouter02.multicall(deadline, []) and cannot execute after `deadline`. A grant from before has no
   * such action: the only on-chain bound is then the session's own validUntil (TimeFramePolicy), until the owner
   * renews to grants that have it.
   */
  private swapExpiry(session: EngineSession, deadline: bigint): { calls: V3Call[]; expiresAt: bigint } {
    if (grantHasSwapDeadline(session.grant, this.registry)) return { calls: [this.v3.deadlineCheck(deadline)], expiresAt: deadline }
    // validUntil 0 is no bound at all (ERC-4337 validationData): nothing settles the op but its nonce then.
    const until = session.grant.userOp.validUntil
    return { calls: [], expiresAt: until > 0 ? BigInt(until) : 2n ** 64n }
  }

  /**
   * The pool's TWAP tick at `blockNumber`, shared by depth sizing (`depthFloor`) for a non-v4 pool, so a swap under
   * it needs only one read (spec 007 T3: "no extra RPC per op if avoidable"). otto/mamoru#140 (Sol review of #64)
   * moved the one `observe` eth_call and its floor rounding (`OracleLibrary.consult`'s own rounding, the same
   * formula `MamoruActionPolicy._twapTick` uses on chain) into `@mamoru/uniswap-v3/twap`'s `twapTickAt`, which
   * `priceGuard` above also calls: one code path. A v4-covered pool reads `poolOracle`/`priceGuardV4` instead (both
   * TWAPs in one `observe`).
   */
  /** otto/mamoru#293: the pool's long TWAP window as MamoruRegistry lists it for V4 (`actionPolicy.twapByPool`), else `fallback`. */
  private longWindow(pool: RegistryName, fallback: number): number {
    return this.cfg.policy.actionPolicy?.twapByPool?.[pool]?.long ?? fallback
  }

  private async poolTwapTick(pool: RegistryName, windowSeconds: number, blockNumber: bigint): Promise<number> {
    return twapTickAt(this.client, entry(pool, this.registry).address as Address, windowSeconds, blockNumber)
  }

  /**
   * Spec 007 T6 (M-1, H-1): MamoruActionPolicy's own oracle read — one `observe([long, short, 0])` at `blockNumber`,
   * folded exactly as `MamoruActionPolicy._oracle` does (`oracleFromObserve`): both TWAP ticks. `twapLong` is the
   * same tick `poolTwapTick(pool, long)` returns.
   */
  private async poolOracle(pool: RegistryName, longSeconds: number, shortSeconds: number, blockNumber: bigint): Promise<OracleRead> {
    try {
      const [ticks] = await this.client.readContract({ address: entry(pool, this.registry).address as Address, abi: observeAbi, functionName: 'observe', args: [[longSeconds, shortSeconds, 0]], blockNumber })
      return oracleFromObserve(ticks, longSeconds, shortSeconds)
    } catch {
      throw new ReasonError('EHG_TWAP_UNAVAILABLE', `${pool}: observe(${longSeconds}, ${shortSeconds}) did not answer at ${blockNumber}`)
    }
  }

  /**
   * Spec 007 T6: the range the engine builds a v4 call against — MamoruActionPolicy's `_range` at the engine's
   * narrower band, clipped to the pool's anchor. Refuses (POLICY_PRICE_BAND) where the policy would find it empty
   * anyway: TWAPs too far apart, or the price outside the anchor.
   */
  private v4Range(pool: RegistryName, v4: { bandTicks: number; anchor?: PriceAnchor }, o: OracleRead): PriceRange {
    const r = priceRange(o, v4.bandTicks, v4.anchor)
    if (!r) throw new ReasonError('POLICY_PRICE_BAND', `${pool}: empty range (twap ${o.twapLong}/${o.twapShort}, band ${v4.bandTicks})`)
    return r
  }

  /**
   * otto/mamoru#127, with depth sizing on. Slot0 and a quote at the block we read can both be moved by a swap in that
   * same block, so the entry swap is judged against the pool's TWAP, never against its spot:
   * - the quote (which crosses ticks) must be within `maxImpactBps` of what the input buys at the TWAP, the pool fee
   *   aside; otherwise it is refused before anything is sent (EHG_SWAP_IMPACT_OVER_LIMIT);
   * - the router minimum is the larger of the usual slippage minimum on the quote and that TWAP bound, so whatever
   *   happens to the price before inclusion, the swap never executes worse than the limit against the TWAP.
   * `tick`: the pool's TWAP at the review block, already read once by the caller (`poolTwapTick`). Returns the
   * minimum out to use, or null when depth sizing is off (the usual minimum applies).
   */
  private depthFloor(p: Extract<Proposal, { kind: 'enter_swap' }>, amountOut: bigint, tick: number): bigint | null {
    const depth = this.cfg.policy.depth
    if (!depth) return null
    const pool = entry(p.pool, this.registry)
    const limit = depth.maxImpactBpsByPool?.[p.pool] ?? depth.maxImpactBps
    const floor = twapFloor(p.amountIn, p.fee, tick, pool.token0 === p.tokenIn, limit)
    if (amountOut < floor) throw new ReasonError('EHG_SWAP_IMPACT_OVER_LIMIT', `${p.pool}: quote ${amountOut} for ${p.amountIn}, under ${floor} (TWAP tick ${tick}, ${limit} bps)`)
    return floor
  }

  /**
   * Spec 007 (#151) T3: when the engine's policy carries a deployed MamoruActionPolicy covering `pool`
   * (`cfg.policy.actionPolicy.bandTicksByPool[pool]`), the narrower band it computes bounds at — the pool's own
   * `bandTicks` scaled down by `bandFactorBps` (default 0.8x, `DEFAULT_BAND_FACTOR_BPS`). A pool the config does
   * not list, or no `actionPolicy` at all (every live policy today), returns `undefined`: every call for it stays
   * byte-identical to today (fail safe — never assume a band the caller did not confirm it enabled on chain).
   */
  private v4PoolConfig(pool: RegistryName): { address: Address; bandTicks: number; anchor?: PriceAnchor; twapShortSeconds: number } | undefined {
    const ap = this.cfg.policy.actionPolicy
    const bandTicks = ap?.bandTicksByPool[pool]
    if (!ap || bandTicks === undefined) return undefined
    const factor = ap.bandFactorBps ?? DEFAULT_BAND_FACTOR_BPS
    const anchor = ap.anchorByPool?.[pool]
    return { address: ap.address, bandTicks: Math.floor((bandTicks * factor) / 10_000), ...(anchor ? { anchor } : {}), twapShortSeconds: ap.twapByPool?.[pool]?.short ?? ap.twapShortWindowSeconds ?? TWAP_SHORT_WINDOW_SECONDS }
  }

  /**
   * Spec 007 (#151) T4: `pool`'s FULL (1.0x, the account's actually-enabled) MamoruActionPolicy config for
   * precheck's own mirror of `checkAction` — never `v4PoolConfig`'s narrower band, which only exists to build
   * calls the policy accepts with margin. `undefined`: same fail-safe as `v4PoolConfig` (no `actionPolicy`, the
   * pool is not in `bandTicksByPool`, or it has no `budgetsByPool` entry — precheck cannot mirror (c) without
   * knowing the budget caps, since the contract exposes no getter for them) — precheck then runs grant-only
   * checks for this pool, exactly as it did before this unit.
   */
  private actionPolicyConfigFor(pool: RegistryName): ActionPolicyPoolConfig | undefined {
    const ap = this.cfg.policy.actionPolicy
    const bandTicks = ap?.bandTicksByPool[pool]
    const budget = ap?.budgetsByPool?.[pool]
    if (!ap || bandTicks === undefined || !budget) return undefined
    const anchor = ap.anchorByPool?.[pool]
    const e = entry(pool, this.registry)
    if (!e.token0 || !e.token1 || !e.fee) return undefined
    return {
      pool,
      address: ap.address,
      token0: address(e.token0, this.registry),
      token1: address(e.token1, this.registry),
      feePips: e.fee,
      bandTicks,
      ...(anchor ? { anchor } : {}),
      ...(atLeastV2(ap) ? { exitIgnoresAnchor: true } : {}),
      budgetIn1: budget.in1,
      budgetWindowSeconds: budget.windowSeconds,
      perWindow: budget.perWindow,
      total: budget.total,
    }
  }

  /**
   * Spec 007 (#151) T4: refreshes the ledger's mirror of MamoruActionPolicy for `pool` right before precheck runs
   * on this op — the same "read right before validating" discipline T3's bound-building already follows for the
   * TWAP (`poolTwapTick`). Two extra eth_calls (`spendOf`, `generationOf`) plus one `observe`, all at this op's own
   * block; a no-op for any pool `actionPolicyConfigFor` does not cover — every live policy today, since
   * `actionPolicy` is never set on `POLICIES`.
   */
  private async syncActionPolicyLedger(pool: RegistryName, blockNumber: bigint, tokenId?: bigint): Promise<void> {
    const cfg = this.actionPolicyConfigFor(pool)
    if (!cfg) return
    this.ledger.watchActionPolicyPool(cfg)
    const poolAddress = entry(pool, this.registry).address
    // Spec 007 T7: a position admitted on chain before this engine started (an earlier run's mint through the policy,
    // or a renewal's owner-signed Init.admit) is read from `admittedPool` once, so precheck's mirror agrees with the
    // chain after an operator restart too. Only ever adds what the chain already has.
    if (tokenId !== undefined && !this.ledger.isAdmitted(tokenId, pool)) {
      const at = await this.client.readContract({ address: cfg.address, abi: mamoruActionPolicyReadAbi, functionName: 'admittedPool', args: [this.cfg.account, tokenId], blockNumber })
      if (at.toLowerCase() === poolAddress.toLowerCase()) this.ledger.admitTokenId(tokenId, pool)
    }
    const [spend, currentGeneration, oracle] = await Promise.all([
      this.client.readContract({ address: cfg.address, abi: mamoruActionPolicyReadAbi, functionName: 'spendOf', args: [this.cfg.account, poolAddress], blockNumber }),
      this.client.readContract({ address: cfg.address, abi: mamoruActionPolicyReadAbi, functionName: 'generationOf', args: [this.cfg.account], blockNumber }),
      this.poolOracle(pool, this.cfg.policy.execution.twapWindowSeconds, this.cfg.policy.actionPolicy?.twapShortWindowSeconds ?? TWAP_SHORT_WINDOW_SECONDS, blockNumber),
    ])
    this.ledger.syncActionPolicyReads(pool, { oracle, spend, currentGeneration })
  }

  /**
   * otto/mamoru#151: under MamoruActionPolicyV2 (`actionPolicy.contractVersion` 2), a guardian pause refuses every session
   * action at validation; the engine reads it at the prepare block and waits (POLICY_PAUSED) instead of sending an op
   * that cannot validate. V1 has no pause: no read.
   */
  private async refuseWhilePaused(blockNumber: bigint): Promise<void> {
    const ap = this.cfg.policy.actionPolicy
    if (!atLeastV2(ap)) return
    let paused: boolean
    try {
      paused = await this.client.readContract({ address: ap.address, abi: mamoruActionPolicyV2Abi, functionName: 'isPaused', args: [this.cfg.account], blockNumber })
    } catch (e) {
      throw new ReasonError('EHG_TWAP_UNAVAILABLE', `MamoruActionPolicyV2.isPaused at ${blockNumber}: ${(e as Error).message.split('\n')[0]}`)
    }
    if (paused) throw new ReasonError('POLICY_PAUSED', `MamoruActionPolicyV2 ${ap.address}: the guardian paused ${this.cfg.account}`)
  }

  /**
   * Spec 007 T3, a swap in a pool MamoruActionPolicyV2 covers: minimum and price limit from the policy's range at the
   * engine band, and a quote taken WITH that limit, as the router will run it (#151 review P1-3). Near the band edge the
   * bounded swap stops at the limit and fills only part of the input, so the batch's deltas would not match: such a size
   * is halved, at most V4_SWAP_SIZE_DOWN_STEPS times, until the quote fills the whole input within the limit and meets
   * the bound. No size works: not sent (EHG_PRICE_DIVERGENCE). The prepared quote names the size sent.
   */
  private async prepareV4Swap(p: Extract<Proposal, { kind: 'enter_swap' }>, blockNumber: bigint, timestamp: bigint, session: EngineSession, deadline: bigint, v4: NonNullable<ReturnType<Engine['v4PoolConfig']>>): Promise<Prepared> {
    const oracle = await this.priceGuardV4(p.pool, blockNumber, v4.twapShortSeconds)
    const range = this.v4Range(p.pool, v4, oracle)
    const zeroForOne = entry(p.pool, this.registry).token0 === p.tokenIn
    let amountIn = p.amountIn
    for (let step = 0; ; step++) {
      const bound = swapBoundsInRange({ range, feePips: p.fee, zeroForOne, tokenIn: address(p.tokenIn, this.registry), tokenOut: address(p.tokenOut, this.registry), amountIn })
      const q = await this.v3.quoteExactInputSingleWithLimit(this.client, { tokenIn: address(p.tokenIn, this.registry), tokenOut: address(p.tokenOut, this.registry), fee: p.fee, amountIn, sqrtPriceLimitX96: bound.sqrtPriceLimitX96, blockNumber })
      if (q.filled && q.amountOut >= bound.minOut) {
        // otto/mamoru#140: never under today's TWAP floors either (the max of the minimums, the tighter limit).
        let amountOutMinimum = await this.swapMin({ ...p, amountIn }, q.amountOut, blockNumber, oracle.twapLong)
        if (bound.minOut > amountOutMinimum) amountOutMinimum = bound.minOut
        if (isV4Policy(this.cfg.policy.actionPolicy)) {
          return { quote: { amountIn, amountOut: q.amountOut, amountOutMinimum }, calls: this.v4SwapCalls(p.pool, p.tokenIn, amountIn, amountOutMinimum, bound.sqrtPriceLimitX96, deadline, timestamp), expiresAt: deadline }
        }
        const expiry = this.swapExpiry(session, deadline)
        return {
          quote: { amountIn, amountOut: q.amountOut, amountOutMinimum },
          calls: [...expiry.calls, this.v3.approve(p.tokenIn, 'SwapRouter02', amountIn), this.v3.exactInputSingle({ account: this.cfg.account, tokenIn: p.tokenIn, tokenOut: p.tokenOut, fee: p.fee, amountIn, amountOutMinimum, sqrtPriceLimitX96: bound.sqrtPriceLimitX96 })].map(exec),
          expiresAt: expiry.expiresAt,
        }
      }
      if (step >= V4_SWAP_SIZE_DOWN_STEPS || amountIn / 2n === 0n) {
        throw new ReasonError('EHG_PRICE_DIVERGENCE', `${p.pool}: ${amountIn} ${p.tokenIn} (of ${p.amountIn}) ${q.filled ? `returns ${q.amountOut}, under the policy bound ${bound.minOut}` : 'stops at the price limit'} (range ${range.lo}..${range.hi})`)
      }
      amountIn /= 2n
    }
  }

  /**
   * otto/mamoru#564: a mint or increase's minimums, tolerant of `execution.provideToleranceTicks` of price movement from
   * the prepare block's tick (`quoteProvide`), then `slippageBps`. At-spot minimums with 50 bps were refused at
   * validation after 2 to 3 ticks near a position's edge, and the bundler cannot re-validate a signed op into passing.
   */
  private provideQuote(p: { tickLower: number; tickUpper: number; amount0Desired: bigint; amount1Desired: bigint }, sqrtPriceX96: bigint, tick: number) {
    const { slippageBps, provideToleranceTicks } = this.cfg.policy.execution
    return quoteProvide({ sqrtPriceX96, tick, tickLower: p.tickLower, tickUpper: p.tickUpper, amount0Desired: p.amount0Desired, amount1Desired: p.amount1Desired, slippageBps, toleranceTicks: provideToleranceTicks ?? PROVIDE_TOLERANCE_TICKS })
  }

  /**
   * otto/mamoru#171: an entry added to a held position, only through MamoruActionPolicyV2.increase (`policyIncrease`):
   * approvals of the policy for the desired amounts (it pulls exactly them and refunds the rest, like its mint), then the
   * policy's increase. Re-read at the prepare block: the policy admitted the tokenId for this pool and the account still
   * owns it (the policy refuses otherwise), the position is the one decide split the amounts for (pool and range) with
   * the price strictly inside it, the divergence check and a non-empty policy range. Minimums as for a mint, from the
   * same quote over the position's range.
   */
  private async prepareIncrease(p: Extract<Proposal, { kind: 'increase_liquidity' }>, blockNumber: bigint, deadline: bigint, timestamp: bigint): Promise<Prepared> {
    const v4 = this.v4PoolConfig(p.pool)
    if (!v4 || !atLeastV2(this.cfg.policy.actionPolicy)) throw new ReasonError('SESSION_MISSING', `${p.grant}: no MamoruActionPolicyV2 covers ${p.pool}; no session may call the position manager's increaseLiquidity`)
    const oracle = await this.priceGuardV4(p.pool, blockNumber, v4.twapShortSeconds)
    this.v4Range(p.pool, v4, oracle)
    const pool = entry(p.pool, this.registry)
    const [admittedAt, owner, pos, [sqrtPriceX96, tick]] = await Promise.all([
      this.client.readContract({ address: v4.address, abi: mamoruActionPolicyV2Abi, functionName: 'admittedPool', args: [this.cfg.account, p.tokenId], blockNumber }),
      this.client.readContract({ address: address('NonfungiblePositionManager', this.registry), abi: nonfungiblePositionManagerAbi, functionName: 'ownerOf', args: [p.tokenId], blockNumber }),
      this.client.readContract({ address: address('NonfungiblePositionManager', this.registry), abi: nonfungiblePositionManagerAbi, functionName: 'positions', args: [p.tokenId], blockNumber }),
      this.client.readContract({ address: pool.address, abi: uniswapV3PoolAbi, functionName: 'slot0', blockNumber }),
    ])
    if (!isAddressEqual(admittedAt, pool.address)) throw new ReasonError('POLICY_NOT_ADMITTED', `position ${p.tokenId} is not admitted for ${p.pool} by ${v4.address}`)
    if (!isAddressEqual(owner, this.cfg.account)) throw new ReasonError('POLICY_DENIED_POSITION', `position ${p.tokenId} is no longer owned by the account (owner ${owner})`)
    if (!isAddressEqual(pos[2], address(pool.token0!, this.registry)) || !isAddressEqual(pos[3], address(pool.token1!, this.registry)) || pos[4] !== pool.fee || pos[5] !== p.tickLower || pos[6] !== p.tickUpper) {
      throw new ReasonError('OP_DECISION_STALE', `position ${p.tokenId} is not ${p.pool} [${p.tickLower}, ${p.tickUpper}]`)
    }
    if (!(p.tickLower < tick && tick < p.tickUpper)) throw new ReasonError('OP_DECISION_STALE', `${p.pool}: tick ${tick} is not inside [${p.tickLower}, ${p.tickUpper}]`)
    const q = this.provideQuote(p, sqrtPriceX96, tick)
    if (isV4Policy(this.cfg.policy.actionPolicy)) {
      const params = { tokenId: p.tokenId, amount0Desired: p.amount0Desired, amount1Desired: p.amount1Desired, amount0Min: q.amount0Min, amount1Min: q.amount1Min, deadline }
      return { expiresAt: deadline, provide: q, calls: this.a1([{ kind: 'increase', token0: address(pool.token0!, this.registry), token1: address(pool.token1!, this.registry), params }], timestamp) }
    }
    return {
      expiresAt: deadline,
      provide: q,
      calls: [
        this.v3.approveTo(pool.token0!, v4.address, p.amount0Desired),
        this.v3.approveTo(pool.token1!, v4.address, p.amount1Desired),
        policyIncrease(v4.address, { tokenId: p.tokenId, amount0Desired: p.amount0Desired, amount1Desired: p.amount1Desired, amount0Min: q.amount0Min, amount1Min: q.amount1Min, deadline }),
      ].map(exec),
    }
  }

  /**
   * otto/mamoru#251: the mint recipient the owner signed into the bridge-out grant (its `mintRecipient EQUAL` rule): the
   * account's own Safe on the remote chain. Read from the session itself, so the engine never builds a burn its grant
   * would refuse, and never falls back to this account's address.
   */
  private bridgeRecipient(): Address {
    if (isV4Policy(this.cfg.policy.actionPolicy)) {
      const to = this.cfg.v4BridgeRecipient?.()
      if (!to || BigInt(to) === 0n) throw new ReasonError('POLICY_DENIED_RECIPIENT', 'bridge_out: V4 has no remote marked ready for this account, or no home for this remote')
      if (isAddressEqual(to, this.cfg.account)) throw new ReasonError('POLICY_DENIED_RECIPIENT', 'bridge_out: the mint recipient is this account itself, not its Safe on the other chain')
      return getAddress(to)
    }
    const s = this.session('bridge-out')
    const rule = s?.grant.actions.find((a) => a.signature.startsWith('depositForBurn'))?.params.find((r) => r.field === 'mintRecipient' && r.condition === 'EQUAL')
    if (!rule || rule.ref === 0n || rule.ref >= 1n << 160n) throw new ReasonError('POLICY_DENIED_RECIPIENT', 'bridge_out: no bridge-out session names a mint recipient')
    const to = getAddress(pad(toHex(rule.ref), { size: 20 }))
    if (isAddressEqual(to, this.cfg.account)) throw new ReasonError('POLICY_DENIED_RECIPIENT', 'bridge_out: the mint recipient is this account itself, not its Safe on the other chain')
    return to
  }

  /**
   * otto/mamoru#215: savings to the account's own Safe on another chain, exactly what the bridge-out grant allows:
   * approve(TokenMessengerV2, amount) on the savings token, then depositForBurn(amount, the chain's CCTP domain, that
   * Safe (#251, `bridgeRecipient`), the savings token, any caller, fee 0, Standard finality). The approval is spent in full by the burn. No
   * on-chain expiry (CCTP has none): a late landing is a real burn, which the operator's bridge journal counts in flight
   * from before signing until the chain settles it.
   */
  /**
   * otto/mamoru#348: the V4 session batch of `intents` at claimed time `t` (the prepare block's timestamp), from the one
   * builder: clock(t), each approval of V4 reset and asserted, checkExit before each decrease. An intent V4 would refuse
   * whatever the chain state is never prepared.
   */
  private a1(intents: A1Intent[], t: bigint): Execution[] {
    try {
      return buildA1Batch({ chainId: this.cfg.chainId, account: this.cfg.account, policy: this.cfg.policy.actionPolicy!.address, t }, intents)
    } catch (e) {
      if (e instanceof A1BatchError) throw new ReasonError('POLICY_DENIED_CALLTYPE', e.message)
      throw e
    }
  }

  /** otto/mamoru#293: a V4 swap: approve V4 for exactly `amountIn`, V4.swap (recipient the account, deadline on chain), reset. */
  private v4SwapCalls(pool: RegistryName, tokenIn: RegistryName, amountIn: bigint, amountOutMinimum: bigint, sqrtPriceLimitX96: bigint, deadline: bigint, t: bigint): Execution[] {
    return this.a1([{ kind: 'swap', params: { pool: entry(pool, this.registry).address, tokenIn: address(tokenIn, this.registry), amountIn, amountOutMinimum, sqrtPriceLimitX96, deadline } }], t)
  }

  /**
   * otto/mamoru#293: a V4 bridge-out: approve V4 for exactly `amount` of the savings token, then V4.bridge(domain, token,
   * amount). V4 mints only to the remote the guardian marked ready; the engine needs that address to check the burn.
   */
  private prepareBridgeOutV4(p: Extract<Proposal, { kind: 'bridge_out' }>, t: bigint): Prepared {
    const domain = CCTP_DOMAIN_BY_CHAIN[p.chainId]
    if (domain === undefined || p.chainId === this.cfg.chainId) throw new ReasonError('POLICY_DENIED_TARGET', `bridge_out to chain ${p.chainId}: no CCTP domain known for it, or this chain`)
    if (p.amount <= 0n) throw new ReasonError('POLICY_DENIED_AMOUNT', `bridge_out of ${p.amount}`)
    this.bridgeRecipient() // refuses when V4 has no ready remote (a home) or no home (a remote, #278)
    const token = address(this.cfg.policy.savingsAsset, this.registry)
    // #345 P2-5: maxFee 0 (CCTP Standard carries no fee today); the builder refuses one over the chain's cap.
    return { expiresAt: null, calls: this.a1([{ kind: 'bridge', domain, token, amount: p.amount, maxFee: 0n }], t) }
  }

  private prepareBridgeOut(p: Extract<Proposal, { kind: 'bridge_out' }>): Prepared {
    const domain = CCTP_DOMAIN_BY_CHAIN[p.chainId]
    if (domain === undefined || p.chainId === this.cfg.chainId) throw new ReasonError('POLICY_DENIED_TARGET', `bridge_out to chain ${p.chainId}: no CCTP domain known for it, or this chain`)
    if (p.amount <= 0n) throw new ReasonError('POLICY_DENIED_AMOUNT', `bridge_out of ${p.amount}`)
    const savings = this.cfg.policy.savingsAsset
    if (!isDeployed('TokenMessengerV2', this.registry) || !isDeployed(savings, this.registry)) throw new ReasonError('POLICY_TARGET_NOT_IN_REGISTRY', `bridge_out: TokenMessengerV2 or ${savings} is not in the ${this.registry.chain} registry`)
    const token = address(savings, this.registry)
    const messenger = address('TokenMessengerV2', this.registry)
    return {
      expiresAt: null,
      calls: [
        { target: token, value: 0n, callData: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [messenger, p.amount] }) },
        {
          target: messenger,
          value: 0n,
          callData: encodeFunctionData({ abi: tokenMessengerV2Abi, functionName: 'depositForBurn', args: [p.amount, domain, pad(this.bridgeRecipient(), { size: 32 }), token, zeroHash, 0n, CCTP_STANDARD_FINALITY] }),
        },
      ],
    }
  }

  /**
   * otto/mamoru#210: a vault bucket's op, exactly what the vault-supply grant allows. A deposit is approve(vault, assets)
   * on the savings token then deposit(assets, this account): the approval is spent in full. A redeem is redeem(shares,
   * this account, this account). Both are read again at the prepare block: the vault must take the whole deposit
   * (`maxDeposit`), and a redeem takes at most what it pays now (`maxRedeem`, nothing at all waits for a later review:
   * DECIDE_WAIT_VAULT_LIQUIDITY). The quote is the vault's own preview at that block, which the simulation must meet.
   * A deposit also needs the vault's pinned code at that block (`assertPinnedCode`, LAB_REGISTRY_CODE_MISMATCH otherwise).
   * No on-chain expiry: ERC-4626 has no deadline and the share price only moves with the vault's interest, so a late
   * landing deposits or redeems at that later price, within the grant's caps.
   */
  private async prepareVault(p: Extract<Proposal, { kind: 'vault_deposit' | 'vault_redeem' }>, blockNumber: bigint, timestamp: bigint): Promise<Prepared> {
    const e = entry(p.vault, this.registry)
    if (e.kind !== 'vault') throw new ReasonError('POLICY_TARGET_NOT_IN_REGISTRY', `${p.vault} is not a vault of the ${this.registry.chain} registry`)
    if (!this.cfg.policy.buckets.some((b) => b.vaults?.includes(p.vault))) throw new ReasonError('POLICY_DENIED_TARGET', `${p.vault} is not a vault of ${this.cfg.policy.policyId}`)
    const read = <T>(functionName: 'maxDeposit' | 'maxRedeem' | 'previewDeposit' | 'previewRedeem', arg: Address | bigint) =>
      this.client.readContract({ address: e.address, abi: erc4626Abi, functionName, args: [arg as never], blockNumber }).catch((err: Error) => {
        throw new ReasonError('OBS_RPC_UNAVAILABLE', `${p.vault}.${functionName} at ${blockNumber}: ${err.message.split('\n')[0]}`)
      }) as Promise<T>
    const acct = this.cfg.account
    if (p.kind === 'vault_deposit') {
      if (p.assets <= 0n) throw new ReasonError('POLICY_DENIED_AMOUNT', `vault_deposit of ${p.assets}`)
      // Review of #152: no money into code other than the pinned one (an upgraded proxy included), read at this block.
      // A redeem is not held back by it: taking the money out of a vault whose code changed is what the owner wants.
      await assertPinnedCode(this.client, this.registry, p.vault, blockNumber)
      if ((await read<bigint>('maxDeposit', acct)) < p.assets) throw new ReasonError('DECIDE_WAIT_VAULT_LIQUIDITY', `${p.vault} takes less than ${p.assets} now`)
      const shares = await read<bigint>('previewDeposit', p.assets)
      if (shares === 0n) throw new ReasonError('POLICY_DENIED_AMOUNT', `${p.vault} gives no shares for ${p.assets}`)
      const token = address(this.cfg.policy.savingsAsset, this.registry)
      return {
        expiresAt: null,
        // Live 2 Nov (5a7e0031, gtUSDCp): the simulation runs at a later block than this preview, where the vault's interest
        // has raised the share price, so it mints a few parts per billion fewer shares; every deposit was discarded.
        quote: { amountIn: p.assets, amountOut: shares, amountOutMinimum: vaultMinimumOf(shares) },
        // #348: under V4 the deposit is V4.deposit (it pulls the assets and deposits them for the account, I1).
        calls: isV4Policy(this.cfg.policy.actionPolicy)
          ? this.a1([{ kind: 'deposit', vault: e.address, asset: token, assets: p.assets }], timestamp)
          : [
              { target: token, value: 0n, callData: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [e.address, p.assets] }) },
              { target: e.address, value: 0n, callData: encodeFunctionData({ abi: erc4626Abi, functionName: 'deposit', args: [p.assets, acct] }) },
            ],
      }
    }
    if (p.shares <= 0n) throw new ReasonError('POLICY_DENIED_AMOUNT', `vault_redeem of ${p.shares} shares`)
    // Review of #153: what the vault redeems now, never more than proposed. Liquidity that moved since the observation
    // shrinks the redeem rather than holding it back for ever; none at all waits for a later review.
    const max = await read<bigint>('maxRedeem', acct)
    // Short of liquidity at this block: 99 % of what it redeems, never its edge (review round 2 of #153).
    const shares = max < p.shares ? (max * 9_900n) / 10_000n : p.shares
    if (shares === 0n) throw new ReasonError('DECIDE_WAIT_VAULT_LIQUIDITY', `${p.vault} redeems nothing now`)
    const assets = await read<bigint>('previewRedeem', shares)
    return {
      expiresAt: null,
      quote: { amountIn: shares, amountOut: assets, amountOutMinimum: vaultMinimumOf(assets) },
      // #348: under V4 the redeem is V4.redeem (it pulls the shares, the assets go to the account).
      calls: isV4Policy(this.cfg.policy.actionPolicy) ? this.a1([{ kind: 'redeem', vault: e.address, shares }], timestamp) : [{ target: e.address, value: 0n, callData: encodeFunctionData({ abi: erc4626Abi, functionName: 'redeem', args: [shares, acct, acct] }) }],
    }
  }

  /**
   * otto/mamoru#210: a deposit moves the savings token by exactly -assets and gives at least the previewed shares less
   * VAULT_PREVIEW_TOLERANCE_BPS; a redeem takes exactly -shares and pays at least the previewed assets less the same. No position and no other token moves.
   */
  private vaultMismatch(p: Extract<Proposal, { kind: 'vault_deposit' | 'vault_redeem' }>, prepared: Prepared, sim: Simulation): string | null {
    const savings = this.cfg.policy.savingsAsset
    const d = (t: string) => sim.deltas[t] ?? 0n
    if (sim.nftDelta !== 0n) return `positions changed by ${sim.nftDelta}`
    for (const [t, v] of Object.entries(sim.deltas)) if (t !== savings && t !== p.vault && v !== 0n) return `${t} moved ${v} in a vault op`
    const q = prepared.quote!
    if (p.kind === 'vault_deposit') {
      if (d(savings) !== -p.assets) return `${savings} moved ${d(savings)}, intent ${-p.assets}`
      if (d(p.vault) < q.amountOutMinimum) return `${p.vault} shares rose ${d(p.vault)}, below the preview ${q.amountOutMinimum}`
      return null
    }
    // The shares prepared (the proposal's, or fewer when the vault's maxRedeem fell: prepareVault).
    if (d(p.vault) !== -q.amountIn || q.amountIn > p.shares) return `${p.vault} shares moved ${d(p.vault)}, prepared ${-q.amountIn}`
    if (d(savings) < q.amountOutMinimum) return `${savings} rose ${d(savings)}, below the preview ${q.amountOutMinimum}`
    return null
  }

  /**
   * FR-UNI-001 to FR-UNI-006: calls from fresh quotes, exact approvals, nothing left approved. Review of #247 (P1): under
   * V4 every op is dead after T + S (MamoruGasPolicyV2's validUntil, T the prepare block's time), whatever it prices: its
   * `expiresAt` is never later, so a dropped op is settled (settleUnincluded) and frees its slot and nonce from there.
   */
  private async prepareCalls(p: Proposal, blockNumber: bigint, timestamp: bigint, session: EngineSession): Promise<Prepared> {
    const prepared = await this.prepareCallsOf(p, blockNumber, timestamp, session)
    if (!isV4Policy(this.cfg.policy.actionPolicy)) return prepared
    const dead = a1ExpiresAt(timestamp)
    return { ...prepared, expiresAt: prepared.expiresAt === null || prepared.expiresAt > dead ? dead : prepared.expiresAt }
  }

  private async prepareCallsOf(p: Proposal, blockNumber: bigint, timestamp: bigint, session: EngineSession): Promise<Prepared> {
    const acct = this.cfg.account
    const slippage = this.cfg.policy.execution.slippageBps
    // Every priced call of the batch expires on chain at the same time (NonfungiblePositionManager and SwapRouter02).
    // Review of #247 (P2): under V4 the deadline covers the op's whole window (T + S): one inside it lets the op
    // validate, charge the account and its gas rate, and then revert in V4 with Expired.
    const deadline = isV4Policy(this.cfg.policy.actionPolicy) ? a1ExpiresAt(timestamp) : timestamp + BigInt(this.cfg.policy.execution.observationTtlSeconds)
    await this.refuseWhilePaused(blockNumber)
    if (p.kind === 'bridge_out') return isV4Policy(this.cfg.policy.actionPolicy) ? this.prepareBridgeOutV4(p, timestamp) : this.prepareBridgeOut(p)
    if (p.kind === 'vault_deposit' || p.kind === 'vault_redeem') return this.prepareVault(p, blockNumber, timestamp)
    // MamoruActionPolicyV2 accounts (v5) quote their swaps with the price limit; the deployed V1's (v4) keep the path below.
    const v4Swap = p.kind === 'enter_swap' && atLeastV2(this.cfg.policy.actionPolicy) ? this.v4PoolConfig(p.pool) : undefined
    if (p.kind === 'enter_swap' && v4Swap) return this.prepareV4Swap(p, blockNumber, timestamp, session, deadline, v4Swap)
    if (p.kind === 'enter_swap' && isV4Policy(this.cfg.policy.actionPolicy)) throw new ReasonError('SESSION_MISSING', `${p.pool}: MamoruRegistry lists no parameters V4 could price it with`)
    if (p.kind === 'enter_swap') {
      const amountOut = await this.v3.quoteExactInputSingle(this.client, { tokenIn: address(p.tokenIn, this.registry), tokenOut: address(p.tokenOut, this.registry), fee: p.fee, amountIn: p.amountIn, blockNumber })
      const v4 = this.v4PoolConfig(p.pool)
      // otto/mamoru#140: every engine swap is judged at the TWAP, not just depth-sized ones — `swapMin` runs the
      // divergence check (EHG_PRICE_DIVERGENCE) and the TWAP/impact floors unconditionally, for every policy
      // (spec 007 T6 conflict note: kept as-is here). A v4-covered pool reads both TWAPs in one `observe`
      // (`priceGuardV4`) instead of `priceGuard`'s single-window one — same eth_call count, no extra RPC per op —
      // and reuses the long tick for `swapMin` exactly as before (spec 007 T3).
      const oracle = v4 ? await this.priceGuardV4(p.pool, blockNumber, v4.twapShortSeconds) : undefined
      let amountOutMinimum = await this.swapMin(p, amountOut, blockNumber, oracle?.twapLong)
      let sqrtPriceLimitX96: bigint | undefined
      if (v4 && oracle) {
        // Spec 007 T3/T6: amountOutMinimum and sqrtPriceLimitX96 from the same math as MamoruActionPolicy's
        // `_range`/`_swapBounds`, at a narrower band (v4.bandTicks is already scaled by bandFactorBps) — "never
        // below today's TWAP floor (take the max of minimums, the tighter limit)".
        const pool = entry(p.pool, this.registry)
        const bound = swapBoundsInRange({
          range: this.v4Range(p.pool, v4, oracle),
          feePips: p.fee,
          zeroForOne: pool.token0 === p.tokenIn,
          tokenIn: address(p.tokenIn, this.registry),
          tokenOut: address(p.tokenOut, this.registry),
          amountIn: p.amountIn,
        })
        if (bound.minOut > amountOutMinimum) amountOutMinimum = bound.minOut
        sqrtPriceLimitX96 = bound.sqrtPriceLimitX96
      }
      const expiry = this.swapExpiry(session, deadline)
      return {
        quote: { amountIn: p.amountIn, amountOut, amountOutMinimum },
        calls: [...expiry.calls, this.v3.approve(p.tokenIn, 'SwapRouter02', p.amountIn), this.v3.exactInputSingle({ account: acct, tokenIn: p.tokenIn, tokenOut: p.tokenOut, fee: p.fee, amountIn: p.amountIn, amountOutMinimum, sqrtPriceLimitX96 })].map(exec),
        expiresAt: expiry.expiresAt,
      }
    }
    if (p.kind === 'enter_mint') {
      await this.priceGuard(p.pool, blockNumber)
      const pool = entry(p.pool, this.registry)
      const [sqrtPriceX96, tick] = await this.client.readContract({ address: pool.address, abi: uniswapV3PoolAbi, functionName: 'slot0', blockNumber })
      const q = this.provideQuote(p, sqrtPriceX96, tick)
      const v4 = this.v4PoolConfig(p.pool)
      if (!v4) {
        return {
          expiresAt: deadline,
          provide: q,
          calls: [
            this.v3.approve(pool.token0!, 'NonfungiblePositionManager', p.amount0Desired),
            this.v3.approve(pool.token1!, 'NonfungiblePositionManager', p.amount1Desired),
            this.v3.mint({ account: acct, pool: p.pool, tickLower: p.tickLower, tickUpper: p.tickUpper, amount0Desired: p.amount0Desired, amount1Desired: p.amount1Desired, amount0Min: q.amount0Min, amount1Min: q.amount1Min, deadline }),
            this.v3.approve(pool.token0!, 'NonfungiblePositionManager', 0n),
            this.v3.approve(pool.token1!, 'NonfungiblePositionManager', 0n),
          ].map(exec),
        }
      }
      // Spec 007 T3 "(b) positions": mint through the policy, not the manager; approvals go to the policy, which
      // pulls exactly amount*Desired and refunds what it does not use (MamoruActionPolicy.mint), so the allowance
      // is spent in full without a trailing reset — packages/scenarios/action-policy/t1-fork.ts's "engine op 2"
      // mint does the same, no zero-approves.
      const mintParams = {
        token0: address(pool.token0!, this.registry),
        token1: address(pool.token1!, this.registry),
        fee: pool.fee!,
        tickLower: p.tickLower,
        tickUpper: p.tickUpper,
        amount0Desired: p.amount0Desired,
        amount1Desired: p.amount1Desired,
        amount0Min: q.amount0Min,
        amount1Min: q.amount1Min,
        recipient: acct,
        deadline,
      }
      if (isV4Policy(this.cfg.policy.actionPolicy)) return { expiresAt: deadline, provide: q, calls: this.a1([{ kind: 'mint', params: mintParams }], timestamp) }
      const approveToPolicy = (tokenName: RegistryName, amount: bigint): Execution => ({
        target: address(tokenName, this.registry),
        value: 0n,
        callData: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [v4.address, amount] }),
      })
      return {
        expiresAt: deadline,
        provide: q,
        calls: [
          approveToPolicy(pool.token0!, p.amount0Desired),
          approveToPolicy(pool.token1!, p.amount1Desired),
          { target: v4.address, value: 0n, callData: encodeFunctionData({ abi: nonfungiblePositionManagerAbi, functionName: 'mint', args: [mintParams] }) },
        ],
      }
    }
    if (p.kind === 'rerange' || p.kind === 'reduce') {
      // decreaseLiquidity(all or part) + collect(to the Safe) [+ burn]: nothing leaves the account.
      await this.priceGuard(p.pool, blockNumber)
      const [pos, [sqrtPriceX96]] = await Promise.all([
        this.client.readContract({ address: address('NonfungiblePositionManager', this.registry), abi: nonfungiblePositionManagerAbi, functionName: 'positions', args: [p.tokenId], blockNumber }),
        this.client.readContract({ address: entry(p.pool, this.registry).address, abi: uniswapV3PoolAbi, functionName: 'slot0', blockNumber }),
      ])
      const liquidity = p.kind === 'rerange' ? pos[7] : p.liquidity < pos[7] ? p.liquidity : pos[7]
      // otto/mamoru#427: a chain exit's reduce burns the NFT too, only when it takes every unit of liquidity the chain shows.
      const burnIt = p.kind === 'rerange' || (p.burn === true && liquidity === pos[7])
      const calls: V3Call[] = []
      if (liquidity > 0n) {
        const a = amountsOf(sqrtPriceX96, pos[5], pos[6], liquidity)
        let amount0Min = a.amount0 > 0n ? minOut(a.amount0, slippage) : 0n
        let amount1Min = a.amount1 > 0n ? minOut(a.amount1, slippage) : 0n
        const v4 = this.v4PoolConfig(p.pool)
        if (v4) {
          // Spec 007 T3: decrease minimums from the same math as MamoruActionPolicy._decreaseMins, at the narrower
          // band; never below the usual slippage minimum either (take the max, same reasoning as the swap floor).
          const oracle = await this.poolOracle(p.pool, this.longWindow(p.pool, this.cfg.policy.execution.twapWindowSeconds), v4.twapShortSeconds, blockNumber)
          // LeftClaw M-6: MamoruActionPolicyV2 prices a decrease off the TWAP range alone, so a depeg past the anchor
          // does not lock the exit; V1 still clips it to the anchor.
          // #345: V4 prices exits on the hull of the two TWAP bands (never empty): mirror it at the narrower band, which
          // stays inside V4's.
          const ap = this.cfg.policy.actionPolicy
          const range = isV4Policy(ap)
            ? v4ExitRange(oracle, ap.bandTicksByPool[p.pool] ?? v4.bandTicks, v4.bandTicks)
            : this.v4Range(p.pool, atLeastV2(ap) ? { bandTicks: v4.bandTicks } : v4, oracle)
          const bound = decreaseMinsInRange({ range, tickLower: pos[5], tickUpper: pos[6], liquidity })
          if (bound.amount0Min > amount0Min) amount0Min = bound.amount0Min
          if (bound.amount1Min > amount1Min) amount1Min = bound.amount1Min
        }
        if (isV4Policy(this.cfg.policy.actionPolicy)) {
          // #348 (I9): checkExit with the decrease's own arguments right before it, then collect (and burn).
          return { calls: this.a1([{ kind: 'decrease', tokenId: p.tokenId, liquidity, amount0Min, amount1Min, deadline, burn: burnIt, positionLiquidity: pos[7] }], timestamp), expiresAt: deadline }
        }
        calls.push(this.v3.decreaseLiquidity({ tokenId: p.tokenId, liquidity, amount0Min, amount1Min, deadline }))
      }
      if (isV4Policy(this.cfg.policy.actionPolicy)) {
        const intents: A1Intent[] = [{ kind: 'collect', tokenId: p.tokenId }]
        if (burnIt) intents.push({ kind: 'burn', tokenId: p.tokenId })
        return { calls: this.a1(intents, timestamp), expiresAt: null }
      }
      calls.push(this.v3.collect({ account: acct, tokenId: p.tokenId }))
      if (burnIt) calls.push(this.v3.burn(p.tokenId))
      // Without a decrease the batch prices nothing (collect and burn to the account): late, it is harmless.
      return { calls: calls.map(exec), expiresAt: liquidity > 0n ? deadline : null }
    }
    if (p.kind === 'increase_liquidity') return this.prepareIncrease(p, blockNumber, deadline, timestamp)
    // otto/mamoru#140: a harvest only collects, to the account. A conversion in the same batch swapped a fixed amount
    // checked against the simulated Collect only: if the fees were collected elsewhere before inclusion, it swapped
    // idle principal instead. The volatile fees stay in the account, where a later idle sell-back (priced at the
    // TWAP, on the balance the chain shows then) or an entry uses them.
    if (p.convert) throw new ReasonError('EHG_SIM_DELTA_MISMATCH', `harvest of ${p.tokenId} asks to convert ${p.convert.amount} ${p.convert.token}: harvests only collect`)
    const owed = (await this.principalOwed(p.tokenId, { block: blockNumber + 1n, logIndex: 0 })).get(p.tokenId) ?? [0n, 0n]
    if (isV4Policy(this.cfg.policy.actionPolicy)) return { calls: this.a1([{ kind: 'collect', tokenId: p.tokenId }], timestamp), owed, expiresAt: null }
    return { calls: [this.v3.collect({ account: acct, tokenId: p.tokenId })].map(exec), owed, expiresAt: null }
  }

  /**
   * otto/mamoru#358: under `historyStepBlocks`, reads one more slice of the history of each held position
   * the observation's cursor does not follow, up to the observation's safe block. A slice counts only if the block it
   * ends at has the same hash after the read as before it. Best effort: a slice that fails is read again next review.
   */
  /**
   * otto/mamoru#358: far behind (a new account on Monad, reviews budget-limited to one per 15 min), more slices while
   * each one lands and `historyReadMs` lasts; without it, one slice per review.
   */
  private async catchUpHeldHistory(obs: Observation, readMs = this.cfg.historyReadMs ?? 0, live: () => boolean = () => true): Promise<void> {
    // One reader at a time: the review's and the operator's timer (`readHeldHistory`) never interleave on the map.
    if (this.heldReading) return
    this.heldReading = true
    try {
      const until = Date.now() + readMs
      let more: boolean
      do more = await this.advanceHeldHistory(obs)
      while (more && Date.now() < until && live())
    } finally {
      this.heldReading = false
    }
  }

  /**
   * otto/mamoru#367: the held-history catch-up on the operator's own timer, between reviews (budget-limited to one per
   * 15 min, they left a Monad position days behind), against the last review's observation. Nothing before a review.
   */
  async readHeldHistory(readMs: number, live: () => boolean): Promise<void> {
    if (!this.lastObservation || this.cfg.historyStepBlocks === undefined || !live()) return
    // A read that failed lately waits HELD_TIMER_BACKOFF_MS (gate of #367: no extra load on a provider refusing it).
    if (Date.now() - this.heldFailedAt < HELD_TIMER_BACKOFF_MS) return
    await this.catchUpHeldHistory(this.lastObservation, readMs, live)
  }

  private async advanceHeldHistory(obs: Observation): Promise<boolean> {
    const step = this.cfg.historyStepBlocks
    // Only where it is set: elsewhere (Base) nothing is read here, and a harvest reads as before.
    if (step === undefined) return false
    const c = this.historyCursor
    const safe = obs.safeBlock.number
    // A safe head not yet past activation has nothing to read (and must not move a slice back before it).
    if (safe < this.historyFromBlock) return false
    let read = false
    let stored = false
    // One slice per review across all positions (about 200 log requests on Monad), from a start that rotates so a
    // position whose reads keep failing does not hold the others back (gate of #358).
    const ids = obs.positions.map((p) => p.tokenId)
    // A position no longer held is never harvested: its history goes (gate of #358: no stale entry kept or seeded).
    for (const id of [...this.heldHistory.keys()]) {
      if (ids.some((t) => String(t) === id)) continue
      this.heldHistory.delete(id)
      this.hooks.onHeldHistory?.(id, null)
    }
    const start = ids.length ? this.heldTurn++ % ids.length : 0
    for (const tokenId of [...ids.slice(start), ...ids.slice(0, start)]) {
      if (c.fromBlock === this.historyFromBlock && c.ids.has(String(tokenId))) continue
      const id = String(tokenId)
      let h = this.heldHistory.get(id) ?? { from: this.historyFromBlock, through: this.historyFromBlock - 1n, hash: null, events: [], checked: true }
      try {
        // The last slice's end is still canonical, or what was read starts over and leaves the map at once, so a harvest
        // never folds a forked read (gate of #358: no fork mix across slices). A seed from before a restart counts from here.
        if (h.hash) {
          if ((await this.client.getBlock({ blockNumber: h.through })).hash !== h.hash) {
            this.heldHistory.delete(id)
            this.hooks.onHeldHistory?.(id, null)
            h = { from: this.historyFromBlock, through: this.historyFromBlock - 1n, hash: null, events: [], checked: true }
          } else if (!h.checked) {
            h = { ...h, checked: true }
            this.heldHistory.set(id, h)
          }
        }
        // Caught up within a quarter step: the tail read at harvest time covers the rest, with room for the head to
        // move a review's worth before a harvest asks for at most a step (`principalOwed`).
        if (h.through >= this.historyFromBlock && safe - h.through <= step / 4n) continue
        if (read) return stored
        read = true
        const to = h.through + step < safe ? h.through + step : safe
        const before = (await this.client.getBlock({ blockNumber: to })).hash
        const events = await readPositionHistory(this.client, [tokenId], h.through + 1n, to, this.registry)
        if ((await this.client.getBlock({ blockNumber: to })).hash !== before) continue
        const next = { from: this.historyFromBlock, through: to, hash: before, events: [...h.events, ...events] }
        this.heldHistory.set(id, { ...next, checked: true })
        this.hooks.onHeldHistory?.(id, next)
        stored = true
      } catch (e) {
        // read again on the next review
        this.heldFailedAt = Date.now()
        this.hooks.onHeldHistoryError?.(id, e)
      }
    }
    return stored
  }

  /**
   * Principal owed per tokenId just before (block, logIndex), as `principalOwedBefore`. otto/mamoru#358: from a history
   * already read (the observation's cursor, or `heldHistory`), both kept only up to a safe block whose hash held, plus
   * the few blocks after it, never from activation again: on Monad (100-block log ranges) that re-read was thousands of
   * requests and every harvest timed out. Without one, or one too far behind: under `historyStepBlocks` the prepare
   * waits (OBS_RPC_UNAVAILABLE, the history is still being read); otherwise, and always for `full`, the full read.
   */
  private async principalOwed(tokenId: bigint, at: { block: bigint; logIndex: number }, full = false): Promise<Map<bigint, Pair>> {
    const c = this.historyCursor
    const held = this.heldHistory.get(String(tokenId))
    const read =
      c.fromBlock === this.historyFromBlock && c.ids.has(String(tokenId)) && c.through >= this.historyFromBlock
        ? { through: c.through, events: c.events }
        : held && held.checked && held.through >= this.historyFromBlock
          ? held
          : null
    // Nothing at or after (block, 0) is used: do not ask for a block that may not exist yet.
    const end = at.logIndex === 0 ? at.block - 1n : at.block
    const step = this.cfg.historyStepBlocks
    // `full` (an included harvest's row): whatever was read plus all the rest, never the whole history again (gate of #358).
    // How far behind a harvest still reads the rest itself (#367: apart from the slice size; default a step).
    const lag = this.cfg.historyLagBlocks ?? step
    if (!read || (step !== undefined && !full && end - read.through > lag!)) {
      // otto/mamoru#461: from the position's mint block when known and lean (nothing of it is before).
      if (step === undefined || full) return principalOwedBefore(this.client, [tokenId], this.historyLean() ? historyFloor([tokenId], this.historyFromBlock, this.mintedAt, at.block) : this.historyFromBlock, at, this.registry)
      throw new ReasonError('OBS_RPC_UNAVAILABLE', `position ${tokenId}: its history is read to block ${read?.through ?? this.historyFromBlock - 1n} of ${end}, one slice per review`)
    }
    // Only what the read answers for (up to `through`), then the tail after it: no event is counted twice. The fold
    // clamps a collect against what is owed, so it runs in chain order, as `readPositionHistory` gives it.
    const known = read.events.filter((e) => e.tokenId === tokenId && e.blockNumber >= this.historyFromBlock && e.blockNumber <= (read.through < end ? read.through : end))
    const tail = read.through < end ? await readPositionHistory(this.client, [tokenId], read.through + 1n, end, this.registry) : []
    const history = [...known, ...tail].sort((a, b) => (a.blockNumber === b.blockNumber ? a.logIndex - b.logIndex : a.blockNumber < b.blockNumber ? -1 : 1))
    return applyPrincipal(new Map(), history.filter((e) => e.blockNumber < at.block || e.logIndex < at.logIndex))
  }

  /**
   * The harvest's simulated collect pays more than the principal owed on at least one side. otto/mamoru#569 (HEA-R5):
   * what the pool paid, not what the position manager asked.
   */
  private harvestCollectsFees(p: Extract<Proposal, { kind: 'harvest' }>, prepared: Prepared, sim: Simulation): boolean {
    const pair = collectPairs(sim.logs, this.registry, p.tokenId, entry(p.pool, this.registry).address as Address)[0]
    if (!pair?.pool) return false
    const [owed0, owed1] = prepared.owed ?? [0n, 0n]
    return pair.pool.amounts[0] > owed0 || pair.pool.amounts[1] > owed1
  }

  /**
   * otto/mamoru#215: a bridge-out moves the savings token by exactly -amount and nothing else (no position, no other
   * token), and burns once: one DepositForBurn of TokenMessengerV2, from this account, of the amount, to this account
   * on the chain's domain, any caller, no fee, Standard finality, no hook.
   */
  /** otto/mamoru#293: under V4 the burn is V4's own call (it pulled the amount from the account first), so V4 is the depositor. */
  private bridgeDepositor(): Address {
    return isV4Policy(this.cfg.policy.actionPolicy) ? this.cfg.policy.actionPolicy.address : this.cfg.account
  }

  private bridgeMismatch(p: Extract<Proposal, { kind: 'bridge_out' }>, sim: Simulation): string | null {
    const savings = this.cfg.policy.savingsAsset
    const d = sim.deltas[savings] ?? 0n
    if (d !== -p.amount) return `${savings} moved ${d}, intent ${-p.amount}`
    if (sim.nftDelta !== 0n) return `positions changed by ${sim.nftDelta}`
    for (const [t, v] of Object.entries(sim.deltas)) if (t !== savings && v !== 0n) return `${t} moved ${v} in a bridge`
    const messenger = address('TokenMessengerV2', this.registry)
    const burns = parseEventLogs({ abi: tokenMessengerV2Abi, eventName: 'DepositForBurn', logs: sim.logs.filter((l) => isAddressEqual(l.address, messenger)) })
    if (burns.length !== 1) return `${burns.length} DepositForBurn events`
    const a = burns[0]!.args
    const ok =
      isAddressEqual(a.burnToken, address(savings, this.registry)) &&
      // otto/mamoru#293: under V4 the burn is V4's own call (it pulled the amount from the account first).
      isAddressEqual(a.depositor, this.bridgeDepositor()) &&
      a.amount === p.amount &&
      a.mintRecipient.toLowerCase() === pad(this.bridgeRecipient(), { size: 32 }).toLowerCase() &&
      a.destinationDomain === CCTP_DOMAIN_BY_CHAIN[p.chainId] &&
      BigInt(a.destinationCaller) === 0n &&
      a.maxFee === 0n &&
      a.minFinalityThreshold === CCTP_STANDARD_FINALITY &&
      a.hookData === '0x'
    return ok ? null : 'the simulated DepositForBurn is not this account to its own Safe on the bridge-out terms'
  }

  /** FR-RPC-002: the simulated deltas must be the ones the intent expects. Returns why not, or null. */
  private deltaMismatch(p: Proposal, prepared: Prepared, sim: Simulation): string | null {
    const d = (t: string) => sim.deltas[t] ?? 0n
    if (p.kind === 'enter_swap') {
      // A swap under the action policy may be sized down to fill within its price limit (prepareV4Swap): the size sent is the quote's.
      const amountIn = prepared.quote?.amountIn ?? p.amountIn
      if (d(p.tokenIn) !== -amountIn) return `${p.tokenIn} moved ${d(p.tokenIn)}, intent ${-amountIn}`
      if (d(p.tokenOut) < prepared.quote!.amountOutMinimum) return `${p.tokenOut} rose ${d(p.tokenOut)}, below the minimum`
      return null
    }
    if (p.kind === 'enter_mint') {
      const pool = entry(p.pool, this.registry)
      if (sim.nftDelta !== 1n) return `positions changed by ${sim.nftDelta}`
      if (d(pool.token0!) > 0n || -d(pool.token0!) > p.amount0Desired) return `${pool.token0} moved ${d(pool.token0!)}`
      if (d(pool.token1!) > 0n || -d(pool.token1!) > p.amount1Desired) return `${pool.token1} moved ${d(pool.token1!)}`
      return null
    }
    if (p.kind === 'increase_liquidity') {
      // otto/mamoru#171: no new NFT, and nothing but the pool's two tokens leaves, at most the desired amounts.
      const pool = entry(p.pool, this.registry)
      if (sim.nftDelta !== 0n) return `positions changed by ${sim.nftDelta}`
      if (d(pool.token0!) > 0n || -d(pool.token0!) > p.amount0Desired) return `${pool.token0} moved ${d(pool.token0!)}`
      if (d(pool.token1!) > 0n || -d(pool.token1!) > p.amount1Desired) return `${pool.token1} moved ${d(pool.token1!)}`
      if (d(pool.token0!) === 0n && d(pool.token1!) === 0n) return 'the increase took nothing'
      return null
    }
    if (p.kind === 'rerange' || p.kind === 'reduce') {
      // otto/mamoru#427: a chain exit's reduce burns the NFT when it took the whole position: the batch prepared for it
      // holds the position manager's burn, and only then is one position fewer the intent.
      const npm = address('NonfungiblePositionManager', this.registry)
      const burnSel = toFunctionSelector('function burn(uint256)')
      // Bound to this position: burn(p.tokenId), no value, sent straight to the position manager (a Monad reduce is never
      // wrapped in a multicall: decrease, collect and burn are three calls). Under the event-free simulation (#429) there
      // are no logs to read the Transfer to zero from, so the batch this engine prepared is the evidence.
      const burns =
        p.kind === 'reduce' &&
        p.burn === true &&
        prepared.calls.some((c) => isAddressEqual(c.target, npm) && (c.value ?? 0n) === 0n && c.callData.length === 2 + 8 + 64 && c.callData.slice(0, 10).toLowerCase() === burnSel && BigInt(`0x${c.callData.slice(10)}`) === p.tokenId)
      const want = p.kind === 'rerange' || burns ? -1n : 0n
      if (sim.nftDelta !== want) return `positions changed by ${sim.nftDelta}, intent ${want}`
      const pool = entry(p.pool, this.registry)
      if (d(pool.token0!) < 0n || d(pool.token1!) < 0n) return `${pool.token0} moved ${d(pool.token0!)}, ${pool.token1} moved ${d(pool.token1!)}: a ${p.kind} only returns tokens to the account`
      return null
    }
    if (p.kind === 'bridge_out') return this.bridgeMismatch(p, sim)
    if (p.kind === 'vault_deposit' || p.kind === 'vault_redeem') return this.vaultMismatch(p, prepared, sim)
    if (sim.nftDelta !== 0n) return `positions changed by ${sim.nftDelta}`
    // FR-UNI-005, otto/mamoru#140: a harvest only collects to the account; nothing else moves. otto/mamoru#569: exactly
    // what the pool paid (harvestVerdict).
    return this.harvestVerdict(p, sim)?.detail ?? null
  }

  /**
   * otto/mamoru#569, spec 015 HEA-R1..R3: the harvest's one position-manager Collect, the pool Collect that paid it, and
   * the account's deltas checked against what the pool paid (checkHarvestCollect). `position` adds its ticks to the check.
   */
  private harvestVerdict(p: Extract<Proposal, { kind: 'harvest' }>, sim: Simulation, position?: { tickLower: number; tickUpper: number }): HarvestCollectVerdict | null {
    const pool = entry(p.pool, this.registry)
    const pairs = collectPairs(sim.logs, this.registry, p.tokenId, pool.address as Address)
    if (pairs.length !== 1) return { code: 'EHG_SIM_DELTA_MISMATCH', detail: `${pairs.length} Collect events for ${p.tokenId}` }
    const { manager, pool: paid } = pairs[0]!
    if (!paid) return { code: 'EHG_SIM_DELTA_MISMATCH', detail: `no pool Collect paid the Collect of ${p.tokenId}` }
    return checkHarvestCollect({
      tokens: [pool.token0!, pool.token1!],
      account: this.cfg.account,
      pool: pool.address as Address,
      manager: address('NonfungiblePositionManager', this.registry),
      ...(position ? { ticks: [position.tickLower, position.tickUpper] as const } : {}),
      managerCollect: manager,
      paid,
      moved: sim.deltas,
    })
  }
}

/** otto/mamoru#107: `harvested` never above the balance just read; empty or unknown: absent (the observation hashes as before). */
function harvestedObs(h: Observation['harvested'] | null | undefined, balances: Observation['balances']): Pick<Observation, 'harvested'> {
  if (!h) return {}
  const out: NonNullable<Observation['harvested']> = {}
  for (const [token, v] of Object.entries(h) as [keyof typeof balances, { amount: bigint; since: number }][]) {
    const bal = balances[token] ?? 0n
    const amount = v.amount < bal ? v.amount : bal
    if (amount > 0n) out[token] = { amount, since: v.since }
  }
  return Object.keys(out).length ? { harvested: out } : {}
}
