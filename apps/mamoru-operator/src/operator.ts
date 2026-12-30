import { randomBytes } from 'node:crypto'
import { concat, decodeErrorResult, decodeFunctionData, decodeFunctionResult, encodeAbiParameters, encodeFunctionData, pad, parseAbi, parseAbiItem, parseEventLogs, getAddress, isAddress, isAddressEqual, keccak256, stringToHex, toFunctionSelector, toHex, type Hex, type PublicClient, type TransactionReceipt } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { BASE_CHAIN_ID, chainOf, isChainId, overCap, ReasonError, type AccountContext, type AccountSavings, type Address, type MonadSellInput, type RemoteSpec, type ReturnHomeInput, type ReturnHomeStatus, type StopInput, type WhatsNew, type FundingView, type MoneyChain, type MoneyInFlight, type MoneyMap, type OpView, type OwnerSignature, type OwnerTxToSign, type PriceDivergenceLeg, type PriceDivergenceWarning, type TransferPlan, type TransferRequest, type WithdrawAsset } from '@mamoru/domain'
import { address, baseRegistry, ethereumRegistry, uniswapV3PoolAbi, tokenMessengerV2Abi, entry, entryPointV07Abi, isDeployed, erc20Abi, mamoruActionPolicyV2Abi, monadRegistry, moduleRegistryAbi, nonfungiblePositionManagerAbi, registryFor, safeAbi, safe7579Abi, smartSessionAbi, type Registry, type RegistryName } from '@mamoru/registry'
import { uniswapV3, type UniswapV3 } from '@mamoru/uniswap-v3'
import type { SnapshotTarget } from './snapshot.ts'
import { BATCH_MAX_CALLS, Batch, contractRead, multicall3Of, poolStateCache, restoreHistoryCursor, senderNotEoa, type HistoryCursor, type ObserveInput, SIM_CALL_GAS, simulateCalls, SharedGuardReads, type SimCall, type SimCallResult } from '@mamoru/rpc'
import { V9_CHOSEN_FROM, ENV_SCOPED_ACCOUNT_FLAGS, NAMED_ACCOUNT_FLAGS, MONAD_LAB_POLICIES, POLICIES, V8_MIGRATES_FROM, liveWmonUsdcMonadV6, sleeveEnginePolicy, v7EnginePolicy, USAGE_RENEW_BPS, V4_TX_GAS_TARGET, calibratedGasModel, fitPrefixBySimulation, budgetUsedBps, canonicalSettingsJson, capBaseUnits, computeCaps, estimateSessionGas, grantKey, instantiateGrant, maxGasCostPerOp, orderV4Keys, retargetToPolicy, splitV4Keys, v4BudgetCaps, v4PoolOf, v4PoolsOn, budgetIn1, withActionPolicy, withEngineSettings, withStrategy, GAS_CAPS_V2_BY_CHAIN, v4CapUsdOf, isOneAuthV4, ONE_AUTH_V4, ONE_AUTH_V4_REMOTE, oneAuthV4Lab, oneAuthV4Live, oneAuthV4RemoteMonad, V4_DOMAIN_BY_CHAIN, V4_MAX_ADMIT, withRegistryPools, registryPoolsKey, type OneAuthV4Deployment, type OpsFlagName, type RegistryPool, type PolicyVersion, type SessionGrant } from '@mamoru/policy'
import {
  LIVE_CAP_USDC,
  activationBatch,
  assertionShape,
  deployCall,
  execData,
  fromB64url,
  liveAccountFromContext,
  ownerSafeTx,
  ownerSignatureShape,
  readSafeNonce,
  safeTxHashOf,
  transferBatch,
  type LiveAccount,
  type LiveGasReserve,
  type LivePosition,
  type LiveReceive,
  type LiveSwap,
  type SafeTx,
} from '@mamoru/account/live'
import { multiSendCallOnly } from '@mamoru/account/safe'
import { baseKeyOf, isV4RemoteSpec, ownerSetRemoteAccountKey, remoteAccountKey, remoteInput, remoteSafe, v4RemoteAccountKey, v4RemoteFromSpec } from '@mamoru/account/remote'
import { buildStop, stopCalls } from '@mamoru/account/stop'
import { buildStrategyMove, strategyMoveKeys, strategyMoveLines, type StrategyMoveInput } from '@mamoru/account/strategy-move'
import { buildMonadSell, MONAD_SELL_LIFETIME_SECONDS, MONAD_SELL_POOL, MONAD_SELL_TWAP_WINDOW_SECONDS, monadSellLines, monadSellMinOut, monadSellPrice, monadSellTwapValue, returnHomeLines, RETURN_HOME_WMON_DUST, buildReturnHome, RETURN_HOME_DOMAIN, RETURN_HOME_FINALITY, returnReleaseId, TOKEN_MESSENGER_V2 as RETURN_TOKEN_MESSENGER } from '@mamoru/account/return-home'
import { a1ExpiresAt, buildA1CallData, buildMigrateV4, inventoryOf, mamoruActionPolicyV4Abi, mamoruV4HelperAbi, smartSessionV4Abi, v4Children, readSessionState, sessionCreatedIds, oneAuthRemoteOf, v4HomeSession, v4HomeSessionSalt, V4_REMOTE_SESSION_SALT, type A1Intent, type MigrateV4Input } from '@mamoru/account/one-auth'
import { BundlerClient } from '@mamoru/erc4337'
import type { ReportedRelease, ReturnHome } from './return-home.ts'
import { beforeSign as releaseBeforeSign, cancelRelease, homeOf as releaseHomeOf, releaseObs, ReleaseRefused, releasesToCount, releaseView, requestRelease, applySettle, nonceUsedAtHead, settleOutcome, unsigned as releaseUnsigned, type ReleaseView } from './release.ts'
import { baseStepLines, monadStepLines, readEligiblePools, readHeldPools, readPaused, readV4Remote, RegistryPoolsCache, v4StoredGrant, whatsNewOf, type OneAuthState } from './one-auth.ts'
import { RemotePeerError, type RemotePeer } from './remote-peer.ts'
import { attestationValid, cctpAttestation } from './cctp.ts'
import { peerAnnounce, readinessMismatch, stepReady, userOpOutcome, type AnnounceAnswer, type AnnouncePorts, type AnnounceRecord, type OnSigned, type ReadyFlow, type OpOutcome, type PeerAnnounceAnswer, type ReadyPorts, type SendAnswer, type SentOp } from './readiness.ts'
import { draftUserOp, permissionIdOf, revocationCalls, sessionNonceKey, signSessionUserOp, toSmartSession, userOpHash, v4DeploymentOf, v4PoliciesFor, type V4Deployment } from '@mamoru/account/sessions'
import { minOut, sqrtRatioAtTick } from '@mamoru/uniswap-v3/quote'
import { twapTickAt } from '@mamoru/uniswap-v3/twap'
import { SELF_RESERVE_DEADLINE_SECONDS, SELF_RESERVE_PROBE_USDC, SELF_RESERVE_TWAP_SECONDS, headTooOld, reserveExpired, selfReserveConfirmed, selfReservePlan, usdcForWeiAtTick } from './self-reserve.ts'
import { Engine, engineGas, isTransportError, LAB_GAS_LIMITS, proposalKey, TIGHT_CALL_GAS, thrownSummary, v4EngineGas, type BridgeSigning, type EngineConfig, type EngineSession, type HeldHistory } from '@mamoru/scenarios/driver/engine.ts'
import type { EngineSettingsSource, HeldChoice, StrategySource } from './engine-settings.ts'
import type { FleetTick } from './fleet-tick.ts'
import { BRIDGE_MONAD_CHAIN_ID, withTimeout, type MonadBridge } from './bridge-monad.ts'
import { TWO_PROVIDERS_METHOD } from './rpc-proxy.ts'
import { finalView, STRANDED_PAGES, strandedVerdict, type Stranded, type Verdict } from './stranded.ts'
import { buildMoneyMap, chainLegOf, returnRows, unreadLeg, type ReturnLeg } from './money-map.ts'
import type { GuardReadsState } from './guard-reads-state.ts'
import type { OpRecord } from '@mamoru/scenarios/driver/journal.ts'
import type { BridgeLimit, Decision, Observation, PeerPositionObs, Proposal } from '@mamoru/decide'
import { bucketValues, capRoomOf, DEFAULT_MIN_ENTRY, holdBacking, holdFloorOf, holdOpeningOf, holdReserved, RETURN_IDLE_BPS, savingsPending, sweepFloorOf, vaultFloorOf } from '@mamoru/decide'
import { holdMoveDone, vaultMoveDone } from '@mamoru/decide/strategy-done'
import { isTerminal } from '@mamoru/journal'
import type { RpcBudget } from './budget.ts'
import { MAX_INVENTORY, POSITION_DUST_USDC, amountsForLiquidity, idleTokens, inUsdc, livePool, nativePricePool, positionUsdc, positionView, priceOf, readSafe, safeBalanceContracts, usdcPools, writeRefusal, type PoolPosition, type SafeRead } from './chain.ts'
import { FundingCache, fundingCacheKey, isAccountKey } from './funding-cache.ts'
import { FUNDING_TAIL_MS, FundingTailWatch, type TailWatch } from './funding-tail.ts'
import { ReviewGate, SharedSlot0, type FullView } from './review-gate.ts'
import { coverAfterLook, mergeMints, mintsOf, type CoverAccount, type MintRow } from './flow-cover.ts'
import { balanceMoves, DEPOSIT_BACKFILL_SECONDS, DEPOSIT_CONFIRM_SECONDS, DEPOSIT_LOOK_BLOCKS, DEPOSIT_PAGE_BLOCKS, depositId, depositOpView, depositRange, depositsOf, mergeDeposits, readTransfersIn, type DepositRow } from './deposits.ts'
import { exposureOf, joinReads, totalOf, type ChainExposure, type Covered, type ExposureWire, type PeerExposure, type PeerRead } from './exposure.ts'
import { closeCalls, planReduce, planVaultExit, routeOf, swapBackCalls, vaultExitCalls, type SwapBack, type VaultExit } from './unwind.ts'
import { accepts, divergenceLeg, divergenceWarning, judgeSwap, staleAcceptance, type AcceptedSwap } from './divergence.ts'
import { ONE_ACTION_GAS_UNITS, gasReserveAlertOverrideFromEnv, gasReserveAlertWei, reserveRefillWei } from './gas-reserve.ts'
import { Lock } from './lock.ts'
import { classifyEngineError, EngineHealthTracker, GasReserveTracker, logErr, shortAddress, RELAYER_READ_MS, RelayerWatch, safeMetrics, SLOT_BUSY_ALERT_MS, type EngineHealthSnapshot, type GasReserveSnapshot, type RelayerBalance } from './metrics.ts'
import type { Relayer } from './relayer.ts'
import { yieldFee, YIELD_FEE_BPS, YIELD_FEE_FROM } from './yield-fee.ts'
import { revertData } from './bundler.ts'
import { OWNER_NONCE_KEY } from '@mamoru/account/userop'
import { POLICY_BUDGET_ABI, readChainUsage, readPolicyBudgets, type ChainUsage } from './session-usage.ts'
import { scoped } from './rpc-scope.ts'
import { bridgeLeftOf } from './bridge-left.ts'
import { SpendHold, SPEND_HOLD_PROBE_MS, isSpend, spendDenialOf } from './window-hold.ts'
import { clampHarvested, harvestedOf } from './harvested.ts'
import { clearDoubt, closeBook, countDeposits, cutDue, doubtBook, dueOf, freshDeposits, holdWaits, inTheWay, lastHoldOp, movedSince, readableBook, safeAtOf, splitWithdrawal, takenNonces, unknownOp, unreadOwner, UNREAD_MS, unsettledOps, type Counters, type HoldBook, type HoldOut, type HoldSeen, type SafeAt } from './hold-book.ts'
import { clampSavings, clipBooks, SAVINGS_ASSET, savingsObs, savingsOf, savingsOutOf, savingsView, type SavingsOut, type VaultRead } from './savings.ts'
import { DEFAULT_SPONSOR, RESERVE_REFILLS_PER_DAY, SPONSOR_WINDOW_MS, activationRefusal, refillRefusal, monadSponsor, boundedSponsor, recentSponsored, sponsorRefusal, type SponsoredKind, type SponsorEntry, type SponsorPolicy } from './sponsorship.ts'
import type { AccountState, ArmedActivation, RemoteSafeRecord, StateStore, StoredGrant, StoredOp } from './state.ts'
import { poolDepthFor, type PoolDepthCache } from './pool-depth.ts'
import { livePoolStats, monadPoolStats, type PoolStatsCache } from './pool-stats.ts'
import { depthShortOf, fitRemoteCap, v4OpRoom } from './remote-depth.ts'
import { BackupOwnerRefusal, BackupOwnerRelay, type BackupOwnerDone, type BackupOwnerToSign, type BackupPrepareBody, type BackupRelayDeps, type BackupSubmitBody } from './backup-owner.ts'
import { createSignerTx, execCall, NOT_OWNER, ownersNow, resolveApprover, SIGNER_CREATE_GAS, signerSeen, type Approver, type ApproverCheck } from './approver.ts'
import { followerState, ownerAddsFor, readSafe as readOwners, type OwnerClient } from '@mamoru/account/backup-owner'
import { approvalSignature, verifyApproval, type ApprovingSigner } from '@mamoru/account/passkey-owner'
import { parsePasskeyKey, type RecoveryStateMessage } from '@mamoru/account/guardian/recovery'
import { accountSetup, counterfactualAddress } from '@mamoru/account/recovery'
import { webAuthnSigner } from '@mamoru/account/safe'
import { GUARDIAN_CHANGE_GAS, GuardianRelay, NOT_OFFERED, type GuardianAccount, type GuardianDone, type GuardianPrepareBody, type GuardianToSign, type HomeGuardians } from './guardian.ts'
import { teamKeys, teamOf, teamSafeAt, teamSafeFor, type TeamSafe } from '@mamoru/account/team-safe'
import type { TeamSafeReads } from './team-safe.ts'
import { accountGuardians, accountSafe, type AccountGuardiansJson, type AccountSafeJson } from '@mamoru/account/guardian/every-safe'
import { inPower, readGuardian, readRecoveryWait, RecoveryModuleCodeError, recoveryModulePin, RECOVERY_MODULE, waitText, type GuardianClient, type GuardianRead, type GuardianStatusJson, type RecoveryRequest, setUpWaitSeconds, socialRecoveryModuleAbi, type GuardianFollow } from '@mamoru/account/guardian'
import { alsoDenied, endInEvents, endKnown, landings, moduleProblem, openEntry, ownersAgainst, RECOVERY_EVENTS_UNMARKED_S, RecoveryEvents, RECOVERY_FINAL_ASK_MS, reportedEntry, stepWatch, undoEnd, watchedModule, watchMany, watchOne, type EndBlock, type RecoveriesView, type RecoveryEnd, type WatchedRecovery, type SafeModules, type WatchEvent, type WatchRead } from './recovery-watch.ts'
import { prepareRemoteGuardian, remoteGuardianAtProvision, remoteGuardianHeld, RemoteGuardianError, submitRemoteGuardian, type RemoteGuardianPorts, type RemoteGuardianView } from './remote-guardian.ts'
import { GuardianRecoveryRelay, RECOVERS_EVERY_SAFE, RECOVERY_FINAL_LATE_MS, RECOVERY_NOT_BOUND_EVERY_MS, RECOVERY_OPEN_EVERY_S, RECOVERIES_AT_ONCE, RECOVERY_NONCE_LOST_MS, RECOVERY_PASS_LATE_EVERY_MS, RECOVERY_PASS_LATE_MS, RECOVERY_UNSETTLED_MS, type Finalize, type RecoveryPrepareBody, type RecoveryRecord, type RecoveryRequested, type RecoveryRetry, type RecoveryStep, type RecoveryToSign, type SeenAt, type TxStatus } from './guardian-recovery.ts'
import { endedStands, recoveryStands, type EndedRecovery, type RecoveryStands } from './recovery-progress.ts'
import { guardiansNow, witnessProblem, type RecoveryWitnesses } from './recovery-witnesses.ts'
import { startOwnerMove, stepOwnerMove, type OwnerMove, type OwnerMovePorts, type Registration } from './owner-move.ts'
import { inputHashOf, type DecisionLog } from './decision-log.ts'
import type { ReplayLog } from './replay-log.ts'
import type { LiveStateFollower } from './shadow.ts'

/** Known/active/armed account counts plus the operator's engine health for GET /metrics. */
export type AccountsSummary = { known: number; active: number; armed: number }
/** GET /metrics `opsRecent` (otto/mamoru#129): exactly these seven fields, never a grant, session key, signature,
 * salt or userOp — the same trim GET /ops already applies per-account, here across every account at once.
 * otto/mamoru#525: `step` is the engine's own op kind (`kind` folds a re-range, a trim and a harvest into 'reduce')
 * and `reason` the decision's reason code (OpView `cause`); both closed enums, null on owner ops and older rows. */
export type RecentOp = { accountKey: string; kind: OpView['kind']; state: OpView['state']; at: string; code: string | null; step: NonNullable<OpView['step']> | null; reason: NonNullable<OpView['cause']> | null }

/** Where an account's cap at Start came from (otto/mamoru#26). */
export type CapSource = 'override' | 'canary' | 'env' | 'default' | 'emergency'

/**
 * GET /metrics `authorizations` (otto/mamoru#26, for /ops): what the operator already holds in memory about each
 * account's approval. Never a session key, signature, permission id or grant body. Whole USDC; ISO times.
 */
export type AuthorizationSnapshot = {
  account: string
  active: boolean
  policyId: string
  policyVersion: string
  /** Pools the held grants name (`pool:...`), sorted. */
  pools: string[]
  /** The earliest validUntil of the held grants, or null without grants. */
  validUntil: string | null
  /** Per held grant (and v4 per-pool budget), how much of its allowance is used, bps. */
  grants: { grant: string; usedBps: number }[]
  capUsdc: number
  capSource: CapSource
  /** The cap the held grants were sized for. */
  signedCapUsdc: number
  /** SESSION_* conditions on the held approval (expired, renewal due, grants missing, usage spent, last engine code). */
  holds: string[]
  /** otto/mamoru#140: why the account stopped without its own owner op, or null. */
  deactivated: string | null
  /** otto/mamoru#617: what the owner chose and how far it is, or null for an operator that reads no choices. */
  strategy: StrategyReport | null
}

/**
 * otto/mamoru#617 (spec 019 ST-08). `choice`: the row held for the account (`kept`: the last settings body did not bring
 * it), null when there is none. `runs`: what the engine decides with; `unknown` buys nothing, whatever the choice says,
 * and `none` is the account's policy as before. `finished`: the account got to what was chosen; it stays so until the
 * next choice. `waits` (otto/mamoru#618, spec 020 HB-19): bitcoin left to buy or to sell that waits, since when and why.
 */
export type StrategyReport = { choice: HeldChoice | null; runs: 'vault' | 'policy' | 'unknown' | 'none'; finished: boolean; waits?: { code: string; since: string } }
/** HB-19: a buy or a sale of the held token that waits longer than this is told to ops, once. */
const HOLD_WAIT_ALERT_MS = 86_400_000
const RELAYER_BALANCE_CACHE_MS = 60_000
/**
 * otto/mamoru#412: the gas one engine bundle may take, for the relayer check before an op opens. Above the largest bundle
 * measured on a gas-limit chain (an enter_mint on Monad: handleOps 1.6M with its margin), so a relayer that passes can
 * pay any of them at the fee read.
 */
const RELAYER_BUNDLE_GAS = 2_000_000n
/** otto/mamoru#367: how long the minute timer reads one engine's held history (the review's own read is longer). */
const HELD_TIMER_READ_MS = 20_000
/** otto/mamoru#277: a remote Safe still not provisioned this long after its first non-active answer pages ops once per code. */
export const REMOTE_STUCK_ALERT_MS = 30 * 60_000
/** otto/mamoru#401: how long a remote Safe's policy-depth read is reused across reviews. */
const DEPTH_SHORT_TTL_MS = 60_000
/** otto/mamoru#410: how long a pool's last per-op room stands in for a read that fails. */
const OP_ROOM_STALE_MS = 10 * 60_000
/** otto/mamoru#277 (gate): pages per account for one stuck remote Safe, whatever codes its peer cycles through. */
const REMOTE_STUCK_PAGES = 4
/** otto/mamoru#277 (gate): a remote's code as it may reach a page or /metrics: a code shape, never free text from the peer. */
const remoteCodeOf = (c: string | undefined): string => (c && /^[A-Z][A-Z0-9_]{0,63}$/.test(c) ? c : 'UNRECOGNIZED_CODE')
/**
 * otto/mamoru#135: how old the shared readSafe behind GET funding may be. 15 s for a poll, 60 s while the keyed
 * RPC provider is over its hourly budget, and 2 s for `fresh=1` (the add-money screen watching a deposit land, a
 * dialog opening). 2 s is under the app's 4 s fast poll, so a fresh poll always gets a read of its own, while a
 * client asking fresh=1 in a loop still costs at most one readSafe per account per 2 s. The cache only feeds what
 * the app shows: every owner action's prepare and submit reads the chain itself and decides on that.
 */
const FUNDING_FRESH_MS = 15_000
/**
 * #149: how long the on-chain usage counters of an account are taken as current (about 30 reads per account).
 * otto/mamoru#456: an hour. They feed the renew row and the bridge-out total only, never an owner operation or a Stop
 * (each reads the chain itself); the burns journal covers the bridge's own sends, and a failed one forces a re-read.
 */
const CHAIN_USAGE_TTL_MS = 60 * 60_000
/** otto/mamoru#376: the oldest chain read a V3 bridge-out's remaining total is judged on (one missed refresh, then unknown). */
const BRIDGE_READ_MAX_AGE_MS = CHAIN_USAGE_TTL_MS + 5 * 60_000
const FUNDING_STALE_MS = 60_000
/**
 * otto/mamoru#521: a Safe read with nothing of value in it (no position NFT, no vault shares, every vault read, idle under
 * POSITION_DUST_USDC): what the app may show as an empty account. Errs towards empty: that only costs a read.
 */
export function looksEmpty(r: SafeRead, registry: Registry): boolean {
  if (r.positions.length > 0 || (r.positionCount ?? 0) > 0 || (r.vaultsUnread?.length ?? 0) > 0) return false
  if ((r.vaults ?? []).some((v) => v.shares > 0n)) return false
  return idleTokens(r, registry).reduce((s, t) => s + BigInt(t.valueUsdc), 0n) < POSITION_DUST_USDC
}
const FUNDING_FRESH_READ_MS = 2_000
/**
 * otto/mamoru#340: how often a funding poll also looks for a deposit, and how long the poll waits on that look before
 * it reads the balance anyway. A look is one eth_getLogs of the Safe's incoming USDC from where the last final block
 * ended to the head (75 CU), and an eth_blockNumber shared by every look of the operator for DEPOSIT_HEAD_CACHE_MS (10
 * CU): about 9k CU an hour per account with Home open, at most 120 looks an hour. While the last look reached the
 * head within DEPOSIT_CURRENT_MS, a deposit cannot be missed (the look finds it; everything else of the account
 * invalidates the cache), so a poll answers from a balance read up to FUNDING_STALE_MS old: one readSafe a minute, as
 * with the old 60 s poll. Over the RPC budget the look runs at most every 2 minutes. With no app open, the review
 * loop looks at most every DEPOSIT_IDLE_SCAN_MS (about 150 CU an hour), only so the cursor never falls a day behind.
 */
const DEPOSIT_SCAN_MS = 30_000
const DEPOSIT_SCAN_BRAKED_MS = 120_000
const DEPOSIT_IDLE_SCAN_MS = 30 * 60_000
const DEPOSIT_SCAN_WAIT_MS = 1_000
/** otto/mamoru#618: how long a review waits for the look for a deposit it needs (HB-09, HB-13). Past it the review goes on without. */
const HOLD_DEPOSIT_WAIT_MS = 10_000
/** otto/mamoru#618 (HB-19): what an account waits for while the amount of a change to `70 / 30` is not fixed. For ops, never the app. */
const HOLD_NOT_FIXED = 'HOLD_NOT_FIXED'
/** Quotes a withdrawal asks for to size a sale of the held token, after the one for all of it (saleOf). */
const SALE_STEPS = 3
const DEPOSIT_CURRENT_MS = DEPOSIT_SCAN_MS + 5_000
const DEPOSIT_HEAD_CACHE_MS = 10_000
/** Pages of DEPOSIT_PAGE_BLOCKS one look reads at most: DEPOSIT_LOOK_BLOCKS, one eth_getLogs (otto/mamoru#456). */
const DEPOSIT_PAGES_PER_PASS = Number(DEPOSIT_LOOK_BLOCKS / DEPOSIT_PAGE_BLOCKS)
/**
 * otto/mamoru#340: one account's deposit looks. `cursor`: the last block read for final rows (never past head minus
 * DEPOSIT_CONFIRM_SECONDS), `saved` what the state file holds of it; `arriving`: deposits above it at the last look;
 * `moved`: the transfers that already moved the account (fundingMoved once per transfer, not once per look).
 */
type DepositLook = { at: number; safe?: string; cursor?: bigint; saved?: bigint; okAt?: number; /** The block that look read up to. */ okBlock?: bigint; pending?: Promise<void>; arriving: DepositRow[]; moved: Set<string> }
/**
 * otto/mamoru#212: how old the peer operators' read of an account may be: for a Start check (prepare, submit, the armed
 * watcher, the send), for an engine review and for what funding shows. A peer that cannot be read fails closed.
 */
const PEER_START_MAX_AGE_MS = 10_000
const PEER_ENGINE_MAX_AGE_MS = 2_000
const PEER_FUNDING_MAX_AGE_MS = 30_000

const EXECUTION_SUCCESS = keccak256(stringToHex('ExecutionSuccess(bytes32,uint256)'))
const EXECUTION_FAILURE = keccak256(stringToHex('ExecutionFailure(bytes32,uint256)'))
/** Safe 1.4.1 GuardManager: keccak256("guard_manager.guard.address"), where the Safe's guard address is stored. */
const GUARD_STORAGE_SLOT = '0x4a204f620c8c5ccdca3fd54d003badd85ba500436a431f0cbda4f558c93c34c8'
/** otto/mamoru#163: the range search's pages per settle pass (its checkpoint carries it on next pass). */
const SCAN_PAGES_PER_PASS = 20
/**
 * otto/mamoru#163: chain time above the evidence a settlement waits for (12 blocks on Base), and the evidence block still
 * canonical. otto/mamoru#417: in seconds, so Monad waits as long (80 blocks), not 12 of its 300 ms blocks.
 */
const SETTLE_SECONDS = 24
/** The Safe tx that spent an op's Safe nonce, read from the spending block's own logs. */
/** otto/mamoru#212/#332: what this chain holds for the account, and the read of its Safe it comes from. */
type LocalTotal = { total: bigint; safe: Address; block: bigint }
type SpentBy = { safeTxHash: Hex; tx: Hex; block: bigint; ours: boolean; success: boolean }
const EXECUTION_SUCCESS_EVENT = parseAbiItem('event ExecutionSuccess(bytes32 indexed txHash, uint256 payment)')
/**
 * How far past an owner op's send its ExecutionSuccess is searched for, and the blocks per request: an RPC budget in
 * blocks (22 pages), 2.4 h of Base at 200 ms (otto/mamoru#445). An op that lands later is settled by its Safe nonce
 * (settleByNonce, spentBy: checkpointed range search and the spending block's own logs), not by this search.
 */
const OWNER_LOG_SEARCH_BLOCKS = 43_200n
const OWNER_LOG_PAGE_BLOCKS = 2_000n
/** First and longest wait between reconciliation passes of an account with owner ops still unresolved (doubling). */
const RECONCILE_RETRY_MS = 30_000
const RECONCILE_RETRY_MAX_MS = 1_800_000
/** Above this many tracked permission ids a full grant check alerts (expected ~48 a year: 12 grants, 4 renewals). */
const GRANTS_TRACKED_ALERT = 2_000
/** How often the engine loop reads every grant it uses before a review (otto/mamoru#140, invariant I1). */
const GRANTS_CHECK_MS = 300_000
/** Permission ids per engine-loop grant sweep (one Multicall3 chunk): the engine's always, the others in rotation. */
const GRANTS_SWEEP_MAX = 100

/** Review of #247: how often a V4 account's held pools are read from the chain (its positions and V4's exit entry). */
const V4_HELD_TTL_MS = 60_000
/** Engine-loop sweeps within which every non-engine id the account knows is read again (see enforceGrants). */
export function sweepsToCover(others: number, engine: number): number {
  return others <= GRANTS_SWEEP_MAX - engine ? 1 : Math.ceil(others / Math.max(1, GRANTS_SWEEP_MAX - engine))
}
/** An owner op whose receipt poll failed after the tx was sent: the tx may still have landed. */
const RECEIPT_UNKNOWN = 'OWNER_TX_ERROR'
/**
 * otto/mamoru#457: an unread receipt that kept no tx hash, no Safe tx hash and no Safe nonce. Nothing on chain can be
 * matched to it, so reconciliation settles it with this code instead of asking again on every pass. Its grants stay
 * tracked and revoked by a stop as an unread receipt's are (`unresolvedOwner`): settling it proves nothing about them.
 */
export const OWNER_TX_UNTRACEABLE = 'OWNER_TX_UNTRACEABLE'
/** An owner op whose outcome the chain may still hold: an unread receipt, or one settled untraceable (otto/mamoru#457). */
const unresolvedOwner = (o: OpView): boolean => o.state === 'failed' && (o.code === RECEIPT_UNKNOWN || o.code === OWNER_TX_UNTRACEABLE)
/** otto/mamoru#457: nothing kept that the chain could answer for (no tx hash, Safe tx hash or Safe nonce). */
export const untraceable = (o: StoredOp): boolean => !o.txHash && !o.safeTxHash && (o.safeNonce == null || o.safeNonce === '')
/** Armed activations retry this many times across watcher passes before failing visibly. */
const ARM_MAX_TRIES = 20
/**
 * Wait after the first failed attempt of an armed activation; doubles each try up to ARM_RETRY_MAX_MS. The maximum
 * stays inside the window findOwnerTx looks back (150 blocks, about 5 min), so an attempt that landed after all is
 * still found when the next one sees the Safe nonce moved.
 */
const ARM_RETRY_MS = 30_000
const ARM_RETRY_MAX_MS = 180_000
/**
 * After ARM_MAX_TRIES failed attempts the approval is not dropped: it is parked and tried again this often. An owner's
 * signed approval ends only by running, or by the owner (a moved Safe nonce, a newer approval, a stop).
 */
const ARM_PARKED_MS = 1_800_000
/** How long an approval over the cap, or over the failure budget, waits between looks. */
const ARM_CAP_HOLD_MS = 300_000
const ARM_BUDGET_HOLD_MS = 600_000
/** Minimum gap between two receipt reconciliation passes of one account. */
const RECONCILE_EVERY_MS = 20_000
/**
 * otto/mamoru#456: a background pass that concluded nothing (the same unresolved owner ops before and after) holds the
 * next one, from the retry wait (RECONCILE_RETRY_MS) doubling up to RECONCILE_QUIET_MAX_MS while nothing concludes; an
 * owner op changing state ends the hold. Old ops with no transaction or Safe tx hash kept are searched in the same past
 * window on every pass, and GET /ops (the app polling) asked for one every 20 s whatever the retry timer's backoff.
 * Owner prepares settle their own ops directly, never held.
 */
const RECONCILE_QUIET_MAX_MS = 3_600_000
/** Chain time added before the handover time when looking for the block an activation executed in (clock and block-time slack; 60 blocks on Base, otto/mamoru#417). */
const ACTIVATION_SEARCH_MARGIN_SECONDS = 120
/**
 * Slack before an op's time when its block is searched for (150 blocks on Base: clock skew, provider lag). otto/mamoru#417:
 * in seconds, so Monad gets the same 5 minutes, not 45 s of its blocks.
 */
const SEARCH_SLACK_SECONDS = 300
/** Passes the search for that block is tried before the account is started from the search floor. */
const RECOVER_TRIES = 3
const PREPARE_TTL_MS = 5 * 60_000
/** On top of the policy reserve: the first userOp prefund leaves the Safe's balance into its EntryPoint deposit. */
const TOP_UP_MARGIN_WEI = 200_000_000_000_000n
/**
 * Relayer gas for one activation beyond the Safe top-up: the Safe deploy and the ~14M gas execTransaction on Base.
 * Fixed and on the high side on purpose: with the full top-up it asks for the worst case, so a wait can only be
 * longer than needed, never a send that runs out half way.
 */
const ACTIVATION_GAS_WEI = 200_000_000_000_000n
/** While an activation waits for the relayer to be funded, it is logged at most this often per account. */
const RELAYER_LOW_LOG_MS = 3_600_000
/** Chain time of deposit progress (300 blocks on Base) before it is written to the state file (otto/mamoru#417: in seconds). */
const DEPOSITS_SAVE_SECONDS = 600
/** How long a POST waits for the owner transaction before answering with the op as it stands; the SPA polls /ops. */
const POST_WAIT_MS = 15_000
/** How often the armed-activation watcher runs a pass; one request for every Safe due in that pass. */
const ARM_WATCH_MS = 15_000
/** While the owner is around (armed, seen in the app or paid in within the last hour) the Safe is read every pass. */
const ARM_FRESH_MS = 3_600_000
/**
 * After that: once a minute for a day, then every half hour (otto/mamoru#456: a Safe nobody opened in a day). A deposit
 * nobody is waiting for can take that long to start; the owner opening the app reads it at once (funding).
 */
const ARM_IDLE_MS = 60_000
const ARM_DAY_MS = 86_400_000
const ARM_STALE_MS = 1_800_000
/** otto/mamoru#456: how long funding's display read takes a Safe found without code as still undeployed (no eth_getCode). */
const NO_CODE_KEEP_MS = 10 * 60_000
/** otto/mamoru#613: what a recovery waits for when Ethereum does not say yet what is at the account's address. */
const UNREAD_ON_ETHEREUM = 'whether the account has a Safe on Ethereum could not be read'

/** One request of a Safe, among the ones the watch keeps of it. */
const watchKey = (e: WatchedRecovery): string => `${watchedModule(e)} ${e.executeAfter}`

/** What a person has to look at when nobody settles how a recovery ended. Of ours, no word of it from a provider: it goes where a line is not cut. */
const toLookAt = (rec: RecoveryRecord): string =>
  `runbook: "A recovery whose end nobody settles"; look at another provider for the recovery module's events of this Safe ${rec.openIn === undefined ? `since ${rec.requestedAt}` : `from block ${rec.openIn} on`}, and for its owners: the new passkey is ${shortAddress(rec.owner)}`

/** What one pass of the watch found of a Safe, until it is told and kept. */
type WatchPass = { acc: AccountState; tag: string; next: WatchedRecovery[]; changed: boolean; events: WatchEvent[]; against: string[]; deniedNow: Set<string>; reads: { read: GuardianRead; block?: EndBlock & { time: number } }[] }
/** How a request that is gone ended, or why that is not known. */
type WatchEnd = { entry: WatchedRecovery } & (RecoveryEnd | { why: string; dropped?: boolean; early?: true })
/** otto/mamoru#498: a backup add sent and still unsettled this long is alerted (once per boot); its lock stays. */
const BACKUP_IN_FLIGHT_ALERT_MS = 30 * 60_000
/** otto/mamoru#456: a V4 home whose remote is registered, ready and settled is read by tickOneAuth this often (else every minute). */
const ONE_AUTH_SETTLED_MS = 300_000
/** otto/mamoru#508: how old the last "holds the guardian" read of a guardian account's remote may be when the home bridges to it. */
const REMOTE_GUARDIAN_READ_MAX_AGE_MS = 3 * ONE_AUTH_SETTLED_MS
/** Over the RPC budget an account with nothing in flight is still reviewed at least this often. */
const BUDGET_REVIEW_MS = 900_000
/** Over the RPC budget an operation left `included` is picked up at the normal pace for this long, then at the braked pace. */
const BUDGET_RESUME_MS = 1_800_000
/**
 * An entry is several operations (a swap and a mint per pool) and the engine decides one per review. While a review
 * leaves the next one something to do at once (it waited for the provider's head, or its operation confirmed), the
 * next review comes this soon instead of a whole review period later: a deposit is placed in a couple of minutes, not
 * in half an hour. FOLLOW_UP_MAX in a row at most, so an engine that keeps producing operations cannot spin.
 */
/**
 * Chain time past the head no review looks before, when an engine operation was out at the last stop (otto/mamoru#530:
 * was 30 blocks, "a minute" at 2 s, 6 s at Base's 200 ms blocks). Turned into blocks of the chain (Operator.toBlocks).
 */
export const RESTART_FLOOR_MARGIN_SECONDS = 60
/** otto/mamoru#530: quick reviews in a row a restart floor may still make stale before the normal pace resumes. */
export const FLOOR_RETRY_MAX = 3
/** The nonce lane every engine of this operator signs on, since the first one: a stored row without its nonce was signed on it (otto/mamoru#624). */
export const ENGINE_NONCE_LANE = 0
/** otto/mamoru#530: stranded engine rows asked for per account in one pass, at most; the ones asked longest ago go first. */
export const STRANDED_PER_PASS = 4
/** otto/mamoru#624: how long an owner who prepares a withdrawal or a Stop waits for what the chain says of a stranded row. */
const OWNER_SETTLE_MS = 8_000
export const FOLLOW_UP_MS = 5_000
export const FOLLOW_UP_MAX = 12
/**
 * otto/mamoru#454: at boot every engine's first review is spread over this long (or one review period when shorter),
 * evenly, so a provider is not asked for every account's reads in the same second.
 */
export const BOOT_REVIEW_SPREAD_MS = 20_000

/** The delay of the `i`-th of `n` engines' first review after a boot: evenly over min(BOOT_REVIEW_SPREAD_MS, reviewMs). */
export function bootReviewDelay(i: number, n: number, reviewMs: number): number {
  return n > 1 ? Math.floor((i * Math.min(BOOT_REVIEW_SPREAD_MS, reviewMs)) / n) : 0
}

/** otto/mamoru#454: whether a review that threw `e` gets its one quick follow-up; marks it given. */
export function quickRetry(e: unknown, runner: { transientRetried?: boolean }): boolean {
  if (runner.transientRetried || !transientRpcError(e)) return false
  runner.transientRetried = true
  return true
}

/**
 * otto/mamoru#454: a review that threw on a provider's transient JSON-RPC error (-32603 internal, -32005 limit exceeded,
 * -32002 resource unavailable, HTTP 429) or a request timeout, anywhere in its cause chain. Such a review is still a
 * REVIEW_ERROR; it only earns one quick follow-up instead of waiting a whole review period. Any other error (a revert,
 * invalid params, a bug) waits as before.
 */
export function transientRpcError(e: unknown): boolean {
  let cur = e as { code?: unknown; status?: unknown; name?: unknown; cause?: unknown } | undefined
  for (let i = 0; i < 8 && cur && typeof cur === 'object'; i++) {
    if (cur.code === -32603 || cur.code === -32005 || cur.code === -32002 || cur.code === 429 || cur.status === 429) return true
    if (cur.name === 'TimeoutError') return true
    cur = cur.cause as typeof cur
  }
  return false
}
/** Quick reviews still granted after one that did nothing: the provider may not show the last operation's effect yet. */
export const FOLLOW_UP_GRACE = 2

/** Whether a review that did nothing is still inside an entry: one of the last FOLLOW_UP_GRACE after a quick one. */
export function graceLeft(more: boolean, followUps: number, grace: number): { more: boolean; grace: number } {
  if (more) return { more: true, grace: 0 }
  if (followUps > 0 && grace < FOLLOW_UP_GRACE) return { more: true, grace: grace + 1 }
  return { more: false, grace: 0 }
}

/**
 * otto/mamoru#530: whether a restarted engine sets the restart floor: an engine op stored `submitted` with no block, left
 * within ENGINE_OP_PENDING_MS. One sent longer ago would have landed long before this head, or can land at any later time
 * (still relayable): a floor past this head proves nothing about it either way, and only cost every boot a review. An
 * unreadable time counts as recent (one floor, never a missed landing).
 */
export function restartFloorDue(ops: readonly Pick<OpView, 'opId' | 'state' | 'block' | 'updatedAt'>[], now: number): boolean {
  return ops.some((o) => {
    if (!o.opId.startsWith('eng-') || o.state !== 'submitted' || o.block !== undefined) return false
    const at = Date.parse(o.updatedAt)
    return Number.isNaN(at) || now - at < ENGINE_OP_PENDING_MS
  })
}

/** otto/mamoru#502: what a full review's observation shows the gate (review-gate.ts FullView). */
export function fullViewOf(obs: Pick<Observation, 'block' | 'account' | 'pools' | 'positions'>, at: number): FullView {
  const byName = new Map(obs.pools.map((p) => [p.name, p.address.toLowerCase()]))
  return {
    at,
    block: obs.block.number,
    safe: obs.account.address.toLowerCase(),
    deployed: obs.account.deployed,
    pools: obs.pools.map((p) => ({ address: p.address.toLowerCase(), tick: p.tick, tickSpacing: p.tickSpacing })),
    // A position whose pool the observation did not read keeps a range on no pool: the gate then always asks a full review.
    ranges: obs.positions.flatMap((p) => (p.pool !== null && p.liquidity > 0n ? [{ address: byName.get(p.pool) ?? `unread:${p.pool}`, tickLower: p.tickLower, tickUpper: p.tickUpper }] : [])),
  }
}

/**
 * otto/mamoru#530: when the review after one the restart floor made stale comes: once the floor is past (`floorAt`, ms),
 * plus one FOLLOW_UP_MS for the provider's lag; never sooner than FOLLOW_UP_MS, never later than a review period. Given
 * over the RPC budget too: it is the one review the floor took away.
 */
export function floorFollowUpMs(floorAt: number, now: number, reviewMs: number): number {
  return Math.min(reviewMs, Math.max(FOLLOW_UP_MS, floorAt - now + FOLLOW_UP_MS))
}

/**
 * otto/mamoru#530: whether a review that failed with `code` gets its next one when the restart floor is past instead of a
 * review period later (the RPC budget brake included): a stale observation while the floor this loop set is still
 * undecided, FLOOR_RETRY_MAX times at most. Sets the delay (`floorRetryMs`) the loop takes for its next review.
 */
export function floorRetry(code: string, runner: { floorAt?: number; floorRetries?: number; floorRetryMs?: number }, now: number, reviewMs: number): boolean {
  if (code !== 'EHG_OBSERVATION_STALE' || runner.floorAt === undefined || (runner.floorRetries ?? 0) >= FLOOR_RETRY_MAX) return false
  runner.floorRetries = (runner.floorRetries ?? 0) + 1
  runner.floorRetryMs = floorFollowUpMs(runner.floorAt, now, reviewMs)
  return true
}

/** The block of the latest engine operation stored for an account that reached the chain; 0 when none did. */
export function lastEngineBlock(ops: readonly Pick<OpView, 'opId' | 'block'>[]): bigint {
  return ops.reduce((m, o) => (o.opId.startsWith('eng-') && o.block !== undefined && BigInt(o.block) > m ? BigInt(o.block) : m), 0n)
}

/** When the next review of an account comes, and how many quick follow-ups in a row that makes. */
export function nextReview(more: boolean, followUps: number, overBudget: boolean, reviewMs: number): { ms: number; followUps: number } {
  if (more && !overBudget && followUps < FOLLOW_UP_MAX) return { ms: Math.min(FOLLOW_UP_MS, reviewMs), followUps: followUps + 1 }
  return { ms: reviewMs, followUps: 0 }
}

/**
 * otto/mamoru#135 follow-up: whether two `Runner.waiting` lists report the same thing (order included). Used
 * to invalidate the funding cache only when a review's decision actually changed what it reports, not on every
 * tick a repeated wait holds through (that would undo the cache's point).
 */
export function sameWaiting(a: Runner['waiting'], b: Runner['waiting']): boolean {
  const xs = a ?? []
  const ys = b ?? []
  return xs.length === ys.length && xs.every((w, i) => w.bucket === ys[i]!.bucket && w.pool === ys[i]!.pool && w.code === ys[i]!.code && w.amountUsdc === ys[i]!.amountUsdc && w.hold === ys[i]!.hold)
}
/** otto/mamoru#140 (part2 #9): the most a pending owner tx (prepared, not yet signed) holds engine review for. */
export const REVIEW_HOLD_MAX_MS = 5 * 60_000
/**
 * Whether engine review is held this tick for a pending non-activate prepare on the account, and since when. An
 * owner tx prepared on the current positions is waiting for its passkey: an engine reduce or re-range now would
 * change the liquidity it withdraws (GS013), so review waits for it to run or expire. But `prepare` needs no
 * passkey, so without a bound a compromised app Worker (or a scripted retry loop) could keep one unexpired prepare
 * outstanding forever and starve the account's engine indefinitely. Bounded to REVIEW_HOLD_MAX_MS: past it, review
 * runs anyway and a stale prepare simply reverts on submit (GS013) and is prepared again, same as always.
 */
export function reviewHold(pending: boolean, since: number | undefined, now: number, maxMs = REVIEW_HOLD_MAX_MS): { hold: boolean; since?: number } {
  if (!pending) return { hold: false, since: undefined }
  const at = since ?? now
  return { hold: now - at < maxMs, since: at }
}
/** The relayer does not pay to deploy a Safe that holds less than this (1 USDC). */
export const MIN_DEPLOY_USDC = 1_000_000n
/**
 * Review r2 of #235 (Opus P2-3): a Base deploy backed only by funds at the account's own address on Ethereum (#309) needs
 * this much there: less would never come home at a profit (the sibling's swap and bridge cost Ethereum gas).
 */
export const MIN_SIBLING_DEPLOY_USDC = 20_000_000n
/**
 * Activations the relayer paid for and that failed, per account, in 24 hours. Only a new activation is refused once
 * the budget is spent. A withdrawal or a stop whose signature verified is always attempted: the guards protect the
 * relayer's gas, never at the price of an owner reaching their own funds.
 */
export const MAX_OWNER_FAILURES_PER_DAY = 5
/** Across all accounts this is a figure for the log and an alert, never a gate. */
export const OWNER_FAILURES_ALERT_PER_DAY = 50
const DAY_MS = 24 * 3_600_000
/** What counts: the relayer sent a transaction and it failed, or its outcome is unknown. Refusals before any send cost no gas and do not count. */
const BUDGET_CODES = new Set(['OWNER_TX_FAILED', 'OWNER_TX_ERROR', 'DEPLOY_FAILED', 'SIGNER_CREATE_FAILED'])
/**
 * otto/mamoru#163: owner ops whose Safe tx, once signed, stays executable by anyone until its Safe nonce is spent, and
 * that enable grants: a revert or a missing log never settles them, only the Safe nonce moving does.
 */
const RELAYABLE_KINDS = new Set<string>(['activate', 'renew', 'migrate-v4'])
/** otto/mamoru#293 (review of #202 r2, Opus 6): the least time between two registerRemote userOps of one account. */
const REREGISTER_MS = 600_000
/** otto/mamoru#348: Ethereum, the chain of a V4 home's sibling (CCTP domain 0). */
const ETHEREUM_CHAIN_ID = 1

/** otto/mamoru#613: the changes of guardians that the relayer pays for on Ethereum for one account on one day (UTC): one file taken off and another put on. */
export const ETHEREUM_GUARDIAN_SENDS_A_DAY = 2
/** otto/mamoru#613 (RC-13): the other Safes a home's set-up was judged for. */
type GuardianReach = { safes: string }

/** otto/mamoru#508: what the operator needs of BridgeOut to add an owner on the account's Safe on Ethereum. */
export type SiblingBackupPort = {
  client: PublicClient
  relayer: () => Address
  /** otto/mamoru#613: who else says what is there now (recovery-witnesses.ts). */
  witnesses(): RecoveryWitnesses
  /** `most`: the gas it may take, an owner's by default. `turn`: waited for once nothing else is being sent, right before this is signed. */
  send: (...a: [...Parameters<BackupRelayDeps['send']>, most?: bigint, turn?: () => Promise<void>]) => ReturnType<BackupRelayDeps['send']>
  /** An owner transaction of the account's Safe on Ethereum may be signed or on its way. */
  busy(accountKey: string): Promise<boolean>
  /** otto/mamoru#613 (spec 018 RC-33): drops what is prepared there for the account and not submitted yet. */
  forget(accountKey: string): void
  /** Why a final block does not say yet what this operator sent there for the account did, or null when it does. */
  unsettled(accountKey: string, safe: Address, final: { hash: Hex; timestamp: bigint }): Promise<string | null>
  /** Spends the nonce of what this operator sent there for the account and the network lost, if there is one. */
  spendLost(accountKey: string): Promise<void>
  /** Whether this operator ever sent anything there for the account: a Safe at its address is then one of ours (spec 018 RC-10). */
  sentFor(accountKey: string): boolean
}
/** otto/mamoru#348: what the readiness step asks of the Monad operator. */
type RemoteReadyPeer = NonNullable<NonNullable<OperatorConfig['remotePeers']>[number]>
/**
 * otto/mamoru#348: reading a lane-1 op back from the EntryPoint's logs: blocks per eth_getLogs (Monad's RPCs serve 100),
 * and at most this much chain time from the block it was signed at (its A1 window, T + 300 s, twice), in blocks of the
 * chain. otto/mamoru#461: it was 400 Base blocks, 800 s at 2 s but 80 s at 200 ms, shorter than the window itself: an op
 * included after that was never found and read as gone once its window passed. 600 s: 3,000 Base blocks, 2,000 Monad.
 */
const LANE1_LOG_CHUNK: Readonly<Record<number, bigint>> = { 8453: 1_000n, 143: 100n }
export const LANE1_SCAN_SECONDS = 600
/** The scan in blocks on a chain without a descriptor and no MAMORU_BLOCK_TIME_MS (a lab fork), as it was before. */
export const LANE1_SCAN_FALLBACK_BLOCKS = 1_000n
/** otto/mamoru#293 (review of #202, P1-11): the InitV4 C of a retired design-C Safe: one unit, so its session moves no value. */
const RETIRED_SAFE_CAP_USD = 1n
/**
 * otto/mamoru#293 (review of #202, P1-8): SessionCreated pages one background scan pass reads at most, and how far behind
 * the head the scan may be (chain time) for a prepare to finish it, reading the rest in pages of oneAuthLogPage.
 * otto/mamoru#461: written as 4,000 blocks, 8,000 s at 2 s; at 200 ms that was 13 min, barely above the 10 min between
 * background scans, so a prepare was refused as pending more often. 8,000 s again, and at most INVENTORY_LOCK_PAGES pages
 * read under the account lock: past either, the prepare is refused and the background pass reads the rest. With the
 * default 2,000-block page (oneAuthLogPage is not set at boot, Base and Monad alike) that is 8,000 blocks: 27 min of
 * Base, 40 min of Monad, both above the 10 min between background scans.
 */
const INVENTORY_PAGES_PER_PASS = 200n
export const INVENTORY_SLACK_SECONDS = 8_000
export const INVENTORY_LOCK_PAGES = 4n
/** How long a stored engine operation left `submitted` (sent before a restart) keeps a renewal from revoking its grant. */
export const ENGINE_OP_PENDING_MS = 600_000
/** How long a stop whose receipt was never read keeps a renewal from being prepared. */
const UNKNOWN_STOP_MS = 3_600_000
/** Owner op states after which nothing more happens to it. */
const TERMINAL_STATES = new Set<OpView['state']>(['confirmed', 'failed'])
/** Engine op states in which a user operation is signed or out and not settled yet. */
/**
 * Session uses already on chain, replayed into a new engine's ledger: every stored engine op that ran (confirmed, or
 * landed late) under a permission this engine signs with, from any epoch. An extension keeps earlier grants and their
 * on-chain counters keep counting (Sol review round 3 of #64); a permission's id is unique on chain. One op is one use,
 * however many rows have its hash (otto/mamoru#624: the same op signed again and again, each time in a row of its own).
 */
export function priorIncludedOf(ops: readonly StoredOp[], sessions: readonly { permissionId: Hex }[]): { permissionId: Hex; calls: NonNullable<StoredOp['calls']>; userOpHash?: Hex }[] {
  const active = new Set(sessions.map((s) => s.permissionId.toLowerCase()))
  const ran = ops.filter((o) => o.opId.startsWith('eng-') && (o.state === 'confirmed' || o.lateIncluded) && o.permissionId && o.calls && active.has(o.permissionId.toLowerCase()))
  const uses = new Map(ran.map((o) => [o.userOpHash?.toLowerCase() ?? o.opId, { permissionId: o.permissionId!, calls: o.calls!, ...(o.userOpHash ? { userOpHash: o.userOpHash } : {}) }]))
  return [...uses.values()]
}

/** otto/mamoru#358: the stored held-position histories as the engine's seed; an entry that does not parse is left out. */
export function heldHistorySeedOf(o: AccountState['heldHistory']): EngineConfig['heldHistorySeed'] {
  if (!o || typeof o !== 'object') return undefined
  const out = new Map<string, HeldHistory>()
  // Strict: a decimal string, never '' or a sign (BigInt('') is 0n), so a damaged entry is read again, never folded.
  const dec = (x: unknown): bigint => {
    if (typeof x !== 'string' || !/^\d{1,78}$/.test(x)) throw new Error('not a decimal')
    return BigInt(x)
  }
  const hash32 = /^0x[0-9a-fA-F]{64}$/
  for (const [id, h] of Object.entries(o)) {
    try {
      const from = dec(h.from)
      const through = dec(h.through)
      if (!/^\d+$/.test(id) || through < from || !hash32.test(h.hash) || !Array.isArray(h.events)) throw new Error('entry')
      const events = h.events.map((e) => {
        if (e.kind !== 'decrease' && e.kind !== 'collect') throw new Error('kind')
        if (!Number.isSafeInteger(e.logIndex) || e.logIndex < 0 || !hash32.test(e.txHash) || e.tokenId !== id) throw new Error('event')
        const blockNumber = dec(e.blockNumber)
        if (blockNumber < from || blockNumber > through) throw new Error('event block')
        return { kind: e.kind as 'decrease' | 'collect', tokenId: dec(e.tokenId), amount0: dec(e.amount0), amount1: dec(e.amount1), logIndex: e.logIndex, blockNumber, txHash: e.txHash as Hex }
      })
      out.set(id, { from, through, hash: h.hash as Hex, events })
    } catch {
      // read again from activation
    }
  }
  return out.size ? out : undefined
}

/** Live wait rule: the stored out-of-range clock as the engine's seed; undefined when there is none or it does not parse. */
export function outOfRangeSeedOf(o: AccountState['outOfRange']): EngineConfig['outOfRangeSeed'] {
  if (!o || typeof o !== 'object' || typeof o.seenAt !== 'string' || !o.since || typeof o.since !== 'object') return undefined
  try {
    const since = new Map<bigint, bigint>()
    for (const [id, at] of Object.entries(o.since)) since.set(BigInt(id), BigInt(at))
    return { since, seenAt: BigInt(o.seenAt) }
  } catch {
    return undefined
  }
}

/**
 * otto/mamoru#218: the confirmed re-ranges of the last 7 days from the account's stored ops, for a new engine's
 * cooldown and weekly count. A stored op records the pool and the inclusion block, and `rerangeAt` its block
 * timestamp, written when the engine confirmed it (no RPC at boot, and no clock guess). A row without one is skipped:
 * it predates the field. #220: a merge says so, for the cooldown only.
 */
export function rerangeHistoryOf(ops: readonly StoredOp[], nowSeconds: number): { pool: string; at: bigint; merge?: true }[] {
  const since = BigInt(nowSeconds) - 7n * 86_400n
  return ops
    .filter((o) => o.rerange && o.state === 'confirmed' && o.pool && o.rerangeAt)
    .map((o) => ({ pool: o.pool!, at: BigInt(o.rerangeAt!), ...(o.why === 'merge' ? { merge: true as const } : {}) }))
    .filter((r) => r.at > since)
}

const ENGINE_UNSETTLED = new Set<OpRecord['state']>(['signed', 'submitted', 'included', 'pending_reconciliation'])
/**
 * What a retried activation meets when the Safe nonce it was signed for is already spent. otto/mamoru#613: or once its
 * passkey no longer approves (a recovery, a removal), which says nothing about the copy sent before that.
 */
const SPENT_NONCE_CODES = new Set(['SAFE_NONCE_MOVED', 'OWNER_TX_REVERTS', 'OWNER_TX_FAILED', 'BAD_SIGNATURE', 'SIGNER_NOT_OWNER', 'SIGNER_FACTORY_MISSING'])
/** Spec 018 RC-03: how often, and how far apart, the owners are read for an approval that is spent by not being sent. */
const APPROVER_TRIES = 3
const APPROVER_RETRY_MS = 1_000
/** How often an unavailable simulation or eth_call is tried again before the fallback. */
const SIM_TRIES = 3
/** otto/mamoru#140 (part2 #4): positions one Stop closes; the rest stay in the Safe and the next Stop closes them. */
export const MAX_STOP_POSITIONS = 8
/** Positions worth less than this (raw USDC, 0.01) are not unwound by a Stop nor counted by a withdrawal: dust or unsolicited. */
export { POSITION_DUST_USDC }
/** Positions a withdrawal plans from, and funding shows, at most (largest first). */
export const MAX_SIZING_POSITIONS = 16
/** Outstanding prepares per account (oldest dropped) and in all (refused past it). */
const PREPARED_PER_ACCOUNT = 4
const PREPARED_MAX = 2_000
/**
 * Gas an owner transaction is assumed to take when its sponsorship is reserved and when a Safe-paid fee is quoted: a
 * Stop closing MAX_STOP_POSITIONS positions with swaps, a withdrawal reducing MAX_SIZING_POSITIONS, stay under it.
 */
const OWNER_TX_GAS = 4_000_000n
/** Safe-paid: gas execTransaction is refunded on top of what it measures itself (intrinsic, calldata, the refund transfer). */
const SAFE_PAID_BASE_GAS = 120_000n
/** When the gas price cannot be read: 0.05 gwei, above Base's usual price. */
const FALLBACK_GAS_PRICE = 50_000_000n
/** Owner transactions under the sponsorship limits. Not activations: #82's subsidy and the failure budget hold those. */
const SPONSORED_KINDS = new Set<OwnerKind>(['transfer', 'stop', 'renew'])
/** Activations that land per Safe in any 24 h (Sol review #3); the reserve top-up itself is #82's subsidy model. */
export const ACTIVATIONS_PER_DAY = 3
/** A renewal's gas: near Base's per-tx cap, and never Safe-paid (no room for safeTxGas; a renewal is not an exit). */
const RENEW_TX_GAS = 16_500_000n
/**
 * Sol review round 2 #4: one more position may be minted only while the admitted ones fit in one bounded read
 * (MAX_INVENTORY), so every admitted position stays reachable by withdrawals and Stop. An account from before the
 * record (no list) is not limited here.
 */
export function mintAllowed(admitted: readonly string[] | undefined): boolean {
  return !admitted || admitted.length < MAX_INVENTORY
}

/** An activation's exec gas, reserved against the activation budget: Base's per-tx cap (EIP-7825), an upper bound. */
const ACTIVATE_TX_GAS = 16_777_216n
/** The Safe factory call, reserved with a sponsored transaction of a Safe not deployed yet. */
const DEPLOY_GAS = 500_000n

/**
 * Balance a sender must keep on chains with a protocol reserve. Monad (143): a transaction whose MON value transfer
 * leaves the sender under 10 MON reverts and still pays its gas (docs.monad.xyz/developer-essentials/reserve-balance;
 * the one-off "emptying" exception does not cover an activation's several relayer transactions). The relayer only
 * activates when it can pay the activation and still keep this reserve; otherwise the Start waits armed.
 */
export const SENDER_RESERVE_WEI: Readonly<Record<number, bigint>> = { 143: 10n * 10n ** 18n }

/**
 * Every `HttpError` message is either a static string or built only from values this operator
 * computed itself (an amount, an address, an asset name from a closed set, a call index) — never
 * from a caught exception's own `.message`, which could carry upstream/provider-originated text (an
 * RPC error, a URL). Audited: of every `new HttpError(...)` call site in this file, the ones that
 * used to embed `(e as Error).message` or another RPC/simulation-derived value directly
 * (account-context validation, a simulation RPC failure, owner-signature parsing, and the two
 * owner-signature-check-unavailable sites) are built with `safeHttpError` below instead, which can
 * only ever carry the fixed text for `code` — a call site cannot accidentally pass through a raw
 * exception message for one of these codes, because there is nowhere to pass one. A code already
 * covered by `safeHttpError` is never also thrown with `new HttpError` elsewhere with a different
 * literal, so this fixed text is the one and only message that code ever carries. Every other code
 * keeps its own distinct, equally safe, operator-authored text passed directly to `new HttpError`
 * (e.g. `BAD_SIGNATURE` on a proven chain revert, or `DEPOSIT_OVER_CAP`, which is always built only
 * from the live deposit amount and the constant cap, never from an exception, and must keep
 * carrying those amounts for the SPA). The real exception, redacted, still goes to the journal via
 * `logErr` at every one of the `safeHttpError` call sites.
 */
const SAFE_ERROR_MESSAGE = {
  ACCOUNT_MISMATCH: 'accountKey is bound to another Safe',
  SIMULATION_UNAVAILABLE: 'the operator could not simulate this transaction right now; try again shortly',
  BAD_SIGNATURE: 'the signature could not be verified',
  OPERATOR_ERROR: 'the operator hit an unexpected error handling this request',
  OWNER_CHECK_UNAVAILABLE: 'the signature could not be checked right now; try again in a moment',
  OWNER_FAILURE_BUDGET: `${MAX_OWNER_FAILURES_PER_DAY} activations of this account failed in 24 hours; withdrawals still work, starting again waits`,
  OPERATOR_BUSY: 'the operator is busy, try again in a moment',
} as const

/**
 * otto/mamoru#358, #367: blocks of a held position's history one slice reads on Monad (10 log requests of 100 blocks):
 * a 429 loses little, and the minute timer reads slices in a row. 1000 blocks are about 7 min, past a harvest's reach
 * only if no read lands for that long.
 */
const MONAD_HISTORY_STEP_BLOCKS = 1_000n
/**
 * otto/mamoru#367: a Monad harvest reads up to this many blocks of history itself: 100 requests of the public RPCs,
 * within the proxy's second tier, so never the 10-block keyed one. About 70 min of blocks, past what a review 15 min
 * apart and a slice short of safe leave.
 */
const MONAD_HISTORY_LAG_BLOCKS = 10_000n
/**
 * Blocks of deposits one log read asks for on Monad while an engine catches up on a gap (about 46 min of blocks): 10
 * requests where a provider serves 1000-block ranges, 100 where it serves 100. A gap of days after an RPC outage was one
 * request that outlived the client's timeout on every review, so the engine never caught up.
 */
const MONAD_CATCH_UP_BLOCKS = 10_000n
/**
 * otto/mamoru#388: the widest log range one read asks for on Base while an engine catches up: 4 requests of the upstream's
 * 10k-block ranges, its first tier. After a restart a position's history is read again from the account's activation
 * (2-3.7M blocks); in one read it went past every provider on 11 Nov ("An internal error", timeouts) and was retried
 * whole on every review for hours. In slices, what was read is kept and the next review goes on from there. A request
 * budget, not a time (otto/mamoru#461): 2.2 h of Base at 200 ms a slice (22 h at 2 s).
 */
const BASE_CATCH_UP_BLOCKS = 40_000n
/** otto/mamoru#358: an unchanged held-history read error is logged again after this long. */
const HELD_HISTORY_ERROR_LOG_MS = 15 * 60_000
/** otto/mamoru#358: how long a Monad review keeps reading those slices after its decision, while far behind. */
const MONAD_HISTORY_READ_MS = 45_000

/** An error and its `.cause` chain (bounded). */
function causeChainOf(e: unknown): { name?: unknown; message?: unknown; details?: unknown }[] {
  const out: { name?: unknown; message?: unknown; details?: unknown }[] = []
  for (let x: unknown = e; x && out.length < 8; x = (x as { cause?: unknown }).cause) out.push(x as never)
  return out
}

/**
 * otto/mamoru#275 (gate r2): a read the provider could not answer yet: a transport failure, no data at the address, or
 * a node behind the block asked for (Monad answers -32602 "Block requested not found", geth "header not found").
 */
function notYetReadable(e: unknown): boolean {
  if (isTransportError(e)) return true
  return causeChainOf(e).some(
    (x) => x.name === 'ContractFunctionZeroDataError' || x.name === 'BlockNotFoundError' || /block requested not found|header not found|unknown block/i.test(`${String(x.details ?? '')} ${String(x.message ?? '')}`),
  )
}

/**
 * otto/mamoru#528: findOwnerTx could not read the finalized part of its search (the finalized block, or the one log read
 * over it). Nothing is concluded and nothing is paged instead: the op stays as it is until the next pass.
 */
class OwnerLogDeferred extends Error {}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** The transaction it is about, when one was sent. */
    readonly txHash?: Hex,
  ) {
    super(message)
  }
}

/** RC-14: the file of the creation is not known to be on the home: it left, or it may have. What is made from the account's set-up has it. */
const creationFileOff = (acc?: AccountState): boolean => !!(acc?.creationFileLeft || acc?.creationFileUnsure)

type ScopedFlag = 'multichain_v6' | 'multichain_v6_new' | 'one_auth_v4' | 'vaults_v7' | 'base_v8' | 'strategies' | 'stables_lp_exit' | 'yield_fee' | 'engine_history_lean' | 'review_event_driven' | 'guardian_recovery' | 'approve_any_passkey' | 'team_guardian' | 'team_safe_trial'

/** An `HttpError` whose message can only ever be the fixed, closed-table text for `code` — see `SAFE_ERROR_MESSAGE` above. */
export function safeHttpError(status: number, code: keyof typeof SAFE_ERROR_MESSAGE): HttpError {
  return new HttpError(status, code, SAFE_ERROR_MESSAGE[code])
}

export type OperatorConfig = {
  chainId: number
  /** otto/mamoru#445: block time in ms for seconds-to-blocks, for tests and lab forks; absent: the chain's reference. */
  blockTimeMs?: number
  /**
   * otto/mamoru#63: the registry of the chain this operator reads (boot.ts `operatorRegistry`): pools, tokens, the
   * live pool and every contract address come from it. On a lab fork it is the registry of the forked chain.
   */
  registry: Registry
  /**
   * otto/mamoru#61: the MAMORU_CHAIN_WRITES opt-in this operator runs with (boot.ts `chainWritesFor`), set only when it
   * applies to `registry`'s chain on its own chain id. Absent: Base is the only chain written to, as always.
   */
  chainWrites?: readonly number[]
  live: boolean
  rpcUrl: string
  bundlerUrl: string
  policy: PolicyVersion
  reviewMs: number
  waitBlockMs: number
  maxWaitBlocks: number
  /** Hourly budget of the keyed RPC provider; absent: no limit. */
  rpcBudget?: RpcBudget
  /** Client of the armed watcher's batched balance reads, so the counters tell them apart; absent: the operator's client. */
  watchClient?: PublicClient
  /**
   * otto/mamoru#501: this operator's chain tail (boot.ts, from the RPC proxy), which funding asks to watch each Safe it
   * shows (funding-tail.ts). Absent or null: funding's read ages are what they were without it.
   */
  fundingTail?: TailWatch | null
  /** Per-account cap on the USDC at Start, base units (otto/mamoru#127); absent: LIVE_CAP_USDC. Session caps are sized from it. */
  capUsdc?: bigint
  /** Depth sizing of entries for the engine (otto/mamoru#127); absent: entries are sized as before. */
  depth?: NonNullable<PolicyVersion['depth']>
  /** Spec 006 (otto/mamoru#147): engine settings per account, pulled from D1. Absent: capUsdc and depth above, as before. */
  settings?: Pick<EngineSettingsSource, 'forAccount' | 'status'> & Partial<Pick<EngineSettingsSource, 'otherSafes'>>
  /** otto/mamoru#617 (spec 019): what each owner chose, applied over the settings above. Absent: this operator takes no choices. */
  strategies?: StrategySource
  /**
   * otto/mamoru#140 (part2 #5): independent providers (MAMORU_RPC_TRUSTED) that must agree, at least two of them,
   * before an owner signature the off-chain verifier refused is ever paid for. Absent or fewer than two: such a
   * signature is never sent.
   */
  trustedClients?: { label: string; client: PublicClient }[]
  /** Built once at boot from the trusted URLs (`makeScrubber`): removes their secret parts from error text. A function, so a dump of this config carries no token. */
  trustedScrub?: (text: string) => string
  /**
   * otto/mamoru#613 (spec 018 RC-31): who confirms that a recovery is final (recovery-witnesses.ts): of the trusted providers, the
   * ones an operator other than the upstream's runs. Absent or fewer than two operators: no recovery starts or finishes here.
   */
  recoveryWitnesses?: RecoveryWitnesses
  /** otto/mamoru#140 (part2 #6): what the relayer pays of owner transfers and stops; tests and #147 phase 2 settings only, held to SPONSOR_BOUNDS. Absent: DEFAULT_SPONSOR. */
  sponsor?: SponsorPolicy
  /**
   * Spec 007 T7: the deployed v4 policy (conservadorLiveV4 with MamoruActionPolicy and MamoruGasPolicy, boot.ts
   * `resolveV4Policy`), set only with MAMORU_ONCHAIN_POLICY_V4=1 and both addresses. Absent: nothing of v4 exists for
   * this operator; every account resolves and renews exactly as before.
   */
  v4Policy?: PolicyVersion
  /**
   * otto/mamoru#151: the deployed v5 policy (conservadorLiveV5 with MamoruActionPolicyV2 and MamoruGasPolicy, boot.ts
   * `resolveV5Policy`), set only with the v4 opt-in and MAMORU_ACTION_POLICY_V2_ADDRESS. Absent: nothing of v5 exists.
   */
  v5Policy?: PolicyVersion
  /**
   * otto/mamoru#214: the deployed v6 policy (conservadorLiveV6 with V2, the gas policy and MamoruPauseGate, boot.ts
   * `resolveV6Policy`), set only with the v4 opt-in and both V2 and pause gate addresses. Absent: v6 is not offered.
   */
  v6Policy?: PolicyVersion
  /**
   * otto/mamoru#210: the deployed v7 policy (conservadorLiveV7 on v6's contracts, boot.ts `resolveV7Policy`), set only
   * where v6 is. Offered only through the scoped flag `vaults_v7`. Absent: v7 is not offered.
   */
  v7Policy?: PolicyVersion
  /**
   * otto/mamoru#428: the deployed v8 policy (conservadorLiveV8 on v6's contracts, boot.ts `resolveV8Policy`), set only
   * where v6 is. Offered only through the scoped flag `base_v8`: Starts and the move of v6/v7 accounts. Absent: not offered.
   */
  v8Policy?: PolicyVersion
  /** otto/mamoru#618: the deployed v9 policy (`70 / 30`, boot.ts `resolveV9Policy`), set only where v8 is. Reached only by an owner's choice. */
  v9Policy?: PolicyVersion
  /** otto/mamoru#129 runtime flags from the settings pull; `onchain_action_policy_v4` offers the v4 renewal per account. Absent: every flag off. */
  opsFlags?: () => Partial<Record<OpsFlagName, boolean>>
  /** otto/mamoru#217: enabled scopable flags from the settings pull: null = everyone (explicit), list = those accounts
   * (lowercase keys / Safe addresses). `multichain_v6` is offered ONLY through this: no entry (flag off, an older Worker
   * that sends none, or no source wired) offers nobody v6. */
  opsScopedFlags?: () => Partial<Record<OpsFlagName, string[] | null>>
  /** Spec 018 RC-33: tells the app Worker the state of a finished recovery; resolves once it answered that it applied it (boot.ts, with the settings pull). */
  tellRecovery?: (m: RecoveryStateMessage) => Promise<void>
  /** otto/mamoru#615: the team's Safes and their reads (MAMORU_TEAM_SAFE, MAMORU_TEAM_SAFE_BETA): one is offered as a guardian beside the recovery file or alone. Absent: none. */
  teamSafe?: TeamSafeReads
  /** otto/mamoru#493: the beta accounts of the settings pull (lowercase keys). A recovery flag scoped to `beta` covers them. Absent: none. */
  opsBetaAccounts?: () => readonly string[]
  /** otto/mamoru#615: the settings pull is recent. Asked by what a list that is no longer known must not go on giving (`team_safe_trial`). Absent: no. */
  opsSettingsFresh?: () => boolean
  /** otto/mamoru#172: where the shared guard reads' fee history and fallback series survive a restart (`GuardReadsState`). Absent: memory only. */
  guardReadsState?: Pick<GuardReadsState, 'load' | 'update'>
  /** otto/mamoru#101 (shadow): file for the pool stats cache and its own 31-day TVL series. Absent: memory only. */
  poolStatsStateFile?: string
  /**
   * otto/mamoru#212: the operators that run the same Safe address on the other chains (MAMORU_PEER_OPERATORS). The cap
   * counts what the account holds there too. Absent or empty: this chain alone.
   */
  peers?: Pick<PeerExposure, 'configured' | 'read'>

  /**
   * otto/mamoru#215: the bridge leg to the accounts' Monad sleeves (boot.ts, only with MAMORU_MONAD_RPC_URL on Base). A v6
   * account's engine reads its remote value from it and records every bridge-out in it before signing. Absent: no
   * account has a remote value, and no bridge-out is ever signed.
   */
  bridgeMonad?: Pick<MonadBridge, 'remote' | 'burns' | 'recordSending' | 'discardUnsigned' | 'bridgeFailed' | 'view' | 'pending' | 'sleeveLeg' | 'moneyInFlight' | 'recipients' | 'releaseRecipient' | 'legBudgetMs' | 'capUsdc' | 'metrics' | 'tickRelayer' | 'relayers' | 'fence' | 'fenced' | 'openBridges'>
  /** otto/mamoru#278 (Base): a V4 home's returns from its remote Safe, followed to the mint here. Absent: none asked. */
  returnHome?: Pick<ReturnHome, 'tick' | 'busy' | 'inFlight' | 'floor' | 'open' | 'request' | 'lastClosedAt' | 'capUsdc' | 'returns' | 'holds' | 'noteReported'>
  /**
   * otto/mamoru#251, Base side: the operators that run the accounts' own Safes on the chains of v6's remote buckets
   * (remote-peer.ts), by chain id. A v6 approval asks the remote one for its session key, commits to the Safe that gives,
   * and once it lands asks it to provision that Safe. Absent for a chain: no v6 approval is built for it.
   */
  remotePeers?: Partial<Record<number, Pick<RemotePeer, 'key' | 'provision'> & Partial<Pick<RemotePeer, 'migrateV4' | 'release' | 'releaseStatus' | 'announce' | 'returnHomeStatus' | 'remoteGuardian' | 'guardianSafe'>>>>
  /**
   * otto/mamoru#401, Base side: MamoruActionPolicyV3's depth (`_depthIn`) of `pool` on `chainId` over `bandTicks`, in its
   * budget token (token1 when `in1`), as the remote Safe's first swap will check it. A new remote Safe's cap is sized so
   * its daily budget fits it (`fitRemoteCap`). Absent: the cap is not fitted (as before).
   */
  remoteDepth?: (chainId: number, pool: RegistryName, bandTicks: number, in1: boolean) => Promise<bigint>
  /** otto/mamoru#348: Circle's iris API (the readiness attestations). Absent: fetch. */
  irisFetch?: (input: string, init?: RequestInit) => Promise<Response>
  /** otto/mamoru#251: the registry a remote Safe is derived against, by chain. Absent: the pinned one (`registryFor`). */
  remoteRegistry?: (chainId: number) => Registry
  /**
   * otto/mamoru#293 (spec 010 A1): the V4 stack of this chain (MamoruActionPolicyV4, MamoruGasPolicyV2,
   * MamoruMigrationCheck, MamoruV4Table), from the chain's registry file (boot.ts `oneAuthV4Deployment`). Absent while any
   * of the four is undeployed (A1 is pinned as T8 on Base, Ethereum and Monad since 3 Nov; T7 is retired, #348): nothing of V4 is offered or run, whatever the `one_auth_v4` flag says.
   */
  oneAuth?: OneAuthV4Deployment
  /** otto/mamoru#293: blocks per SessionCreated page of the migration inventory. Default 2,000. */
  oneAuthLogPage?: bigint
  /** otto/mamoru#293, Monad side: a read-only client of the home chain (Base), to check a home's V4 config before step 1. */
  homeClient?: PublicClient
  /** otto/mamoru#613 (spec 018 RC-13): whether this operator recovers an account on every Safe it has. Absent: RECOVERS_EVERY_SAFE. */
  recoversEverySafe?: boolean
  /**
   * otto/mamoru#523: a shadow operator (MAMORU_OPERATOR_SHADOW=1, shadow.ts). Its engines decide only (`decideOnly`), and
   * every loop that would send, sign, settle an owner op or ask a peer operator to act is not run: resume starts the
   * engine loops and nothing else. Absent: the live operator, as always.
   */
  shadow?: boolean
  /**
   * otto/mamoru#523: a shadow's relayer is its own unfunded key; whether the live relayer could pay a bundle (the hold
   * RELAYER_NATIVE_LOW) is read at the live relayer's address. Absent: this operator's relayer, as always.
   */
  relayerReadAddress?: Address
  /** otto/mamoru#523 (boot v3): a shadow's reloads of the live state file, shown on /metrics. Absent: not a shadow. */
  shadowFollow?: Pick<LiveStateFollower, 'stats'>
  /** otto/mamoru#523: where each review that reached a decision is written (decision-log.ts), live and shadow alike. Absent: nowhere. */
  decisionLog?: Pick<DecisionLog, 'append' | 'errors'>
  /** otto/mamoru#523 replay: each review's decide input and decision (replay-log.ts), live only. Absent: nowhere. */
  replayLog?: Pick<ReplayLog, 'append' | 'errors'>
  /**
   * otto/mamoru#534: the fleet tick (MAMORU_FLEET_TICK, fleet-tick.ts), Base only. Shadow: the engines' own observations are
   * diffed against it. On: due engines take their observation from it. Absent: as before.
   */
  fleetTick?: FleetTick
}

/** otto/mamoru#293: the policies whose accounts the move to V4 is offered to (v2-v6). */
const V4_MIGRATES_FROM_ONE_AUTH = new Set(['conservador-live-v2', 'conservador-live-v3', 'conservador-live-v4', 'conservador-live-v5', 'conservador-live-v6', 'conservador-lab-v4', 'conservador-lab-v5', 'conservador-lab-v6'])

/** otto/mamoru#293: the Monad operator's typed refusal of a step 1, as the same code here, with this side's fixed text. */
const PEER_REFUSALS: Record<string, string> = {
  ONE_AUTH_STEP_ORDER: 'the Base step of the update must be confirmed first',
  ONE_AUTH_PAUSED: 'Mamoru is paused on your Safe: the update waits until the pause ends',
  ONE_AUTH_DONE: 'your Safe on Monad is already updated',
  ONE_AUTH_STEP_IN_FLIGHT: 'this step of the update is already on its way: wait for it to settle',
  ONE_AUTH_STEP_MISMATCH: 'this signature is for another step of the update: prepare that step again',
  ONE_AUTH_NOT_OFFERED: 'the update is not available on Monad yet',
  ONE_AUTH_INVENTORY_MISMATCH: 'Mamoru could not account for every permission on your Safe on Monad: nothing was prepared, and the team was alerted',
  REMOTE_SAFE_MISMATCH: 'the destination is not your new Safe on Monad: nothing was prepared',
  PREPARE_UNKNOWN: 'no such prepared transaction for this account',
  PREPARE_EXPIRED: 'the prepared transaction expired, prepare again',
  BAD_SIGNATURE: 'the signature could not be verified',
}
function peerRefusal(e: unknown): never {
  const code = (e as { code?: unknown })?.code
  const status = (e as { status?: unknown })?.status
  if (typeof code === 'string' && PEER_REFUSALS[code]) throw new HttpError(typeof status === 'number' && status >= 400 && status < 600 ? status : 409, code, PEER_REFUSALS[code])
  logErr('[v4] Monad operator:', e)
  throw new HttpError(503, 'REMOTE_UNAVAILABLE', 'Mamoru on Monad is not reachable right now: nothing was changed, try again in a few minutes')
}

/**
 * otto/mamoru#293: the one Safe a migration's calls send tokens to (ERC-20 `transfer` recipients), read from the calls
 * themselves; undefined when none moves funds. Throws on two different recipients (never built: one destination).
 */
export function movedTo(calls: readonly { data: Hex }[]): Address | undefined {
  const to = new Set<string>()
  for (const c of calls) {
    if (!c.data.startsWith('0xa9059cbb')) continue
    try {
      const d = decodeFunctionData({ abi: erc20Abi, data: c.data })
      if (d.functionName === 'transfer') to.add(getAddress(d.args[0] as Address))
    } catch {}
  }
  if (to.size > 1) throw new Error(`a migration sends funds to ${to.size} different Safes`)
  return [...to][0] as Address | undefined
}

/** otto/mamoru#293: what a migrate-v4 prepare answers besides the summary: the step, the destination, and the whole Safe tx. */
function migrateFields(tx: SafeTx, step: 0 | 1, moveTo: Address | undefined): Partial<OwnerTxToSign> {
  const zero = '0x0000000000000000000000000000000000000000' as const
  return {
    step,
    ...(moveTo ? { moveTo } : {}),
    safeTx: {
      to: tx.to,
      value: tx.value.toString(),
      data: tx.data,
      operation: tx.operation,
      safeTxGas: (tx.refund?.safeTxGas ?? 0n).toString(),
      baseGas: (tx.refund?.baseGas ?? 0n).toString(),
      gasPrice: (tx.refund?.gasPrice ?? 0n).toString(),
      gasToken: zero,
      refundReceiver: tx.refund?.refundReceiver ?? zero,
      nonce: tx.nonce.toString(),
    },
  }
}

/**
 * otto/mamoru#428: why `receipt` is not the burn return-home `rh` signed, or null when it is: a successful transaction with
 * exactly one DepositForBurn from TokenMessengerV2 of `usdc`, depositor the Safe, the signed amount, mint recipient the
 * home, destination Base, open caller, no fee, Standard finality, no hook.
 */
export function returnBurnMismatch(receipt: Pick<TransactionReceipt, 'status' | 'logs'>, rh: ReturnHomeInput, usdc: Address): string | null {
  if (receipt.status !== 'success') return 'RETURN_TX_REVERTED'
  const evs = parseEventLogs({ abi: tokenMessengerV2Abi, eventName: 'DepositForBurn', logs: receipt.logs.filter((l) => l.address.toLowerCase() === RETURN_TOKEN_MESSENGER.toLowerCase()) })
  if (evs.length !== 1) return `RETURN_BURNS_${evs.length}`
  const a = evs[0]!.args
  const ok =
    a.burnToken.toLowerCase() === usdc.toLowerCase() &&
    a.depositor.toLowerCase() === rh.safe.toLowerCase() &&
    a.amount === BigInt(rh.amountUsdc) &&
    a.mintRecipient.toLowerCase() === pad(rh.home, { size: 32 }).toLowerCase() &&
    a.destinationDomain === RETURN_HOME_DOMAIN &&
    BigInt(a.destinationCaller) === 0n &&
    a.maxFee === 0n &&
    a.minFinalityThreshold === RETURN_HOME_FINALITY &&
    a.hookData === '0x'
  return ok ? null : 'RETURN_BURN_MISMATCH'
}

/** otto/mamoru#428: reads of a return's receipt that shows no burn log before that is taken as final. */
const RETURN_RECEIPT_READS = 5

/**
 * otto/mamoru#428 (spec 014, copy C2 and C4): what the move to the Base-only policy says about Monad, for the renewal's
 * summary and the "What's new" view alike. `monadSafe`: the account has a Safe on Monad whose USDC comes home in the
 * other step of the same screen.
 */
export function v8MoveLines(target: PolicyVersion, monadSafe: boolean): string[] {
  const mix = target.buckets.filter((b) => b.preference > 0).map((b) => `${(b.preference / 100).toFixed(0)}% in ${b.vaults?.length ? 'Stable' : b.pools.map((p) => p.split(':')[1]!.split('/').slice(0, 2).join('/')).join(' + ')}`).join(', ')
  return [`Mamoru stops sending money to Monad: on Base it aims for ${mix}`, ...(monadSafe ? ['Your USDC on Monad comes here with the other step'] : [])]
}

/** otto/mamoru#428 (spec 014, copy C2): the points of the "Leave Monad" screen; the mix is the target policy's own. */
export function leaveMonadPoints(target: PolicyVersion, steps: number): string[] {
  const mix = target.buckets.filter((b) => b.preference > 0).map((b) => `${(b.preference / 100).toFixed(0)} % ${b.vaults?.length ? 'Stable' : b.pools.map((p) => p.split(':')[1]!.split('/').slice(0, 2).join('/')).join(' + ')}`)
  const said = mix.length > 1 ? `${mix.slice(0, -1).join(', ')} and ${mix[mix.length - 1]}` : mix.join('')
  return [
    'Your USDC on Monad comes back to your Safe on Base, through Circle (about 15-20 minutes, no fee)',
    'Mamoru stops working on Monad: no more money goes there',
    `On Base, Mamoru aims for ${said}`,
    steps === 3 ? 'Three confirmations with your passkey: two on Monad, one on Base' : 'Two confirmations with your passkey, one per network',
  ]
}

/** otto/mamoru#428 (spec 014 RH-07): how long this operator's refusal of the owner sale lets a return home leave the WMON behind. */
const RETURN_SELL_REFUSAL_MS = 60 * 60_000
/** otto/mamoru#428: the Base operator asks its Monad peer for a Safe's return-home status at most this often. */
const RETURN_STATUS_MS = 20_000
const ZERO_HASH: Hex = `0x${'00'.repeat(32)}`

/** POST migrate-v4/prepare of a step 1, as the Base operator sends it to the Monad operator. */
type MigrateV4Body = { step?: unknown; home?: unknown; capUsdc?: unknown; moveTo?: unknown }

/** Spec 007 T7: the live policies whose accounts the renew row moves to v4 (same three pools and weights). */
const V4_MIGRATES_FROM = new Set(['conservador-live-v2', 'conservador-live-v3'])
/** otto/mamoru#151: the policies whose accounts the renew row moves to v5 (MamoruActionPolicyV2): v2/v3, and v4 (V1). */
const V5_MIGRATES_FROM = new Set(['conservador-live-v2', 'conservador-live-v3', 'conservador-live-v4', 'conservador-lab-v4'])
/** otto/mamoru#214: the policies whose accounts the renew row moves to v6 (`multichain_v6`): everything v5 takes, and v5 itself. */
const V6_MIGRATES_FROM = new Set([...V5_MIGRATES_FROM, 'conservador-live-v5', 'conservador-lab-v5'])
/** otto/mamoru#210: the policies whose accounts the renew row moves to v7 (`vaults_v7`): everything v6 takes, and v6 itself. */
const V7_MIGRATES_FROM = new Set([...V6_MIGRATES_FROM, 'conservador-live-v6', 'conservador-lab-v6'])
/** Gas a v4 approval's first transaction carries besides enableSessions, per removeSession (measured: ~1.45M for 8). */
/** otto/mamoru#251: no bridge to an account's remote Safe in the last 30 days of its sessions. */
const REMOTE_BRIDGE_STOP_SECONDS = 30 * 86_400
const REVOKE_GAS_EACH = 190_000n
/** The registry trust calls of a first activation, and one self-attestation call, with margin. */
const TRUST_GAS = 400_000n
const ATTEST_GAS = 150_000n
/** MamoruActionPolicy.MAX_ADMIT: positions one Init may admit. */
const MAX_ADMIT = 64

/** The owner's WebAuthn signature check on top of a Safe transaction's own gas (shared signer + P-256 verification), with margin. */
const PASSKEY_VERIFY_GAS = 300_000n

/** Safe StorageAccessible: delegatecall `targetContract` with `calldataPayload`, then revert with (success, returndata). */
const storageAccessibleAbi = parseAbi(['function simulateAndRevert(address targetContract, bytes calldataPayload)'])

const v4PolicyAbi = parseAbi([
  'function generationOf(address account) view returns (uint64)',
  'struct Config { uint32 twapWindow; uint32 twapShortWindow; uint24 bandTicks; uint64 generation; bool budgetIn1; uint32 budgetWindow; int24 anchorTick; uint24 anchorBand; uint128 perWindow; uint128 total; bytes32 initHash; }',
  'function configOf(address account, address pool) view returns (Config)',
])

/**
 * otto/mamoru#151: the one policy a renewal's grants are of. Throws when they mix policies: the summary describes one
 * policy, so a transaction carrying another's grants is never held for signing.
 */
export function renewPolicyOf(grants: readonly Pick<StoredGrant, 'grant'>[]): string | undefined {
  const ids = [...new Set(grants.map((g) => g.grant.policyId))]
  if (ids.length > 1) throw new Error(`a renewal mixes policies ${ids.join(', ')}`)
  return ids[0]
}

/**
 * otto/mamoru#214: what a move to `target` changes in the split of the account, for the renew row to draw before -> after.
 * Only when the target has buckets on another chain (v6); every other move changes no split worth drawing. `from` is the
 * current policy's buckets that hold a share; `to` all of the target's, a bucket at 0 (cbBTC, exit only) included so the
 * row can show it leaving. Preferences as the policies state them (bps of the account), local buckets on the target's chain.
 */
export function upgradeSplitOf(current: PolicyVersion, target: PolicyVersion): NonNullable<NonNullable<FundingView['approval']>['upgradeSplit']> | undefined {
  if (!target.remoteBuckets?.length) return undefined
  const chainId = target.sourceChainId ?? BASE_CHAIN_ID
  return {
    from: [...current.buckets, ...(current.remoteBuckets ?? [])].filter((b) => b.preference > 0).map((b) => ({ bucket: b.id, bps: b.preference })),
    to: [...target.buckets.map((b) => ({ bucket: b.id as string, chainId: chainId as number, bps: b.preference })), ...target.remoteBuckets.map((b) => ({ bucket: b.id as string, chainId: b.chainId as number, bps: b.preference }))],
  }
}

/** A policy whose grants need MamoruActionPolicy (v4). */
function isV4(policy: PolicyVersion): boolean {
  return policy.session.grants.some((g) => g.requiresActionPolicy)
}

type OwnerKind = 'activate' | 'transfer' | 'stop' | 'renew' | 'migrate-v4'

/**
 * otto/mamoru#202 (withdraw_tiers): what a withdrawal asked with a tier stores on its op for the app's step list: the path,
 * each pool it unwound and by how much (bps of that position's liquidity), each token swapped back to USDC. History
 * only, never in the calldata. Stored only when the prepare named a tier, so an app without the flag sees today's op.
 */
export function tierMeta(tier: 'savings' | 'all', reduce: readonly { pos: { tokenId: bigint; pool: string }; bps: number }[], swaps: readonly { token: string; pool: string }[]): { tier: 'savings' | 'all'; unwind?: { pool: string; tokenId: string; bps: number }[]; swapBack?: { token: string; pool: string }[] } {
  return {
    tier,
    ...(reduce.length ? { unwind: reduce.map((x) => ({ pool: x.pos.pool, tokenId: x.pos.tokenId.toString(), bps: x.bps })) } : {}),
    ...(swaps.length ? { swapBack: swaps.map((x) => ({ token: x.token, pool: x.pool })) } : {}),
  }
}

type Prepared = {
  prepareId: string
  accountKey: string
  kind: OwnerKind
  tx: SafeTx
  safeTxHash: Hex
  expires: number
  /** otto/mamoru#613: the key that approved it and what it signed as; absent: the creation passkey, as the shared signer. */
  signer?: { x: Hex; y: Hex; kind: ApprovingSigner['kind'] }
  /** activate: the grants this tx enables. stop: the permissionIds it revokes. */
  grants?: StoredGrant[]
  revokes?: Hex[]
  /** renew: it only adds the grants the account lacks (see planExtend); `base` is the account's grants it was built on. */
  extend?: boolean
  base?: Hex[]
  /** transfer: what the history line shows. */
  meta?: { amountUsdc: string; asset?: string; to: Hex; feeUsdc?: string; feeVaultUsdc?: string; savingsOut?: SavingsOut; holdOut?: HoldOut; vaultOut?: { vault: string; amountUsdc: string }[] } & Partial<ReturnType<typeof tierMeta>>
  /**
   * transfer (otto/mamoru#155): the price divergence warning this prepare returned, and each diverging swap with the
   * minimum its calldata carries. Submit runs only with this quoteId accepted and no live quote under a minimum.
   */
  divergence?: PriceDivergenceWarning
  accepted?: AcceptedSwap[]
  /** transfer/stop under a policy that holds a token (otto/mamoru#618, spec 020 HB-14): what it was prepared on (holdMoved). */
  held?: HoldSeen
  /** activate (spec 006): the cap, in base units, that the owner's summary named. A later raise of the cap never lets more in under this signature. */
  capUsdc?: string
  /** activate (otto/mamoru#140 part2 #3): the account's owner generation it was prepared at; any owner change since makes it stale. */
  gen?: number
  /** activate (otto/mamoru#15): wei of gas reserve the batch's own USDC -> ETH swap pays into the Safe at least (self-reserve.ts). */
  reserveWei?: string
  /** activate (otto/mamoru#15): the unix time after which that swap reverts; nothing is simulated or sent near it (reserveExpired). */
  reserveDeadline?: string
  /**
   * activate (part2 #7): a session key generated for this prepare, for an account that has none yet. It is written
   * to the account only once the owner's signature over these grants is proven.
   */
  sessionKey?: Hex
  /** transfer/stop/renew (part2 #6): what the relayer's payment is counted as; absent when the SafeTx refunds the fee from the Safe. */
  sponsorKind?: SponsoredKind
  /** stop: it only revokes grants (no position, swap or quote), so it may fall back to an emergency revocation. */
  revokeOnly?: boolean
  /** part2 #7: the Safe, lower case: open prepares are bounded per Safe, whatever accountKey asks. */
  safe?: string
  /** Safe-paid (`tx.refund`): the fee the summary named, in wei; the Safe must hold it when the transaction is sent. */
  feeWei?: string
  /**
   * renew (otto/mamoru#151, GPT-6 review P1): the policy the summary describes and every grant of `tx` is of. Submit
   * refuses it when the policy a renewal would now move the account to is another (a flag flipped since the prepare).
   */
  policyId?: string
  /** renew: it moves the account to another policy (the row's `upgrade`), not a renewal of its own. */
  move?: boolean
  /**
   * renew (otto/mamoru#151, GPT-6 round 2): a full renewal of an account on MamoruActionPolicyV2 ends a guardian pause.
   * `pauseChecked`: the pause state was read for this prepare; `pausedWarned`: it was paused and the summary says the
   * renewal ends it. Submit reads it again and refuses one whose warning no longer matches (PAUSE_STATE_CHANGED).
   */
  pauseChecked?: boolean
  pausedWarned?: boolean
  /** activate/renew (otto/mamoru#251): the account's own Safe on another chain this approval provisions (its bridge-out mints only there). */
  remote?: RemoteSafeRecord
  /** migrate-v4 (otto/mamoru#293): the step, the old ids it removes (`revokes`: every id it revokes), and on Monad the home account. */
  step?: 0 | 1
  removes?: Hex[]
  home?: Address
  /** migrate-v4: the C (USD units) the V4 Init carries (v4CapUsdOf the signed cap). */
  v4CapUsd?: string
  /** migrate-v4: what buildMigrateV4 built from (returned as `input`) and the hash it gave; hold checks its own tx gives it too. */
  built?: { input: MigrateV4Input; safeTxHash: Hex }
  /** otto/mamoru#428: a Stop that sends the Safe's USDC home (return-home): what buildReturnHome built from, and its hash. */
  returnHome?: { input: ReturnHomeInput; safeTxHash: Hex }
  /** otto/mamoru#428 (spec 014 RH-07): a transfer that is the owner sale before a return home (step A0): what buildMonadSell built from, and its hash. */
  monadSell?: { input: MonadSellInput; safeTxHash: Hex }
  /** otto/mamoru#430: what a Stop's calls were built from (buildStop's input without the nonce and the fee); hold completes it and returns it as `stop`. */
  stopPlan?: StopPlan
  /** renew (otto/mamoru#618, spec 020 HB-03): the owner chose `70 / 30`; what buildStrategyMove built the calls from. Sent only by submitStrategyMove. */
  strategyMove?: StrategyMoveInput
}

/** otto/mamoru#430: the part of a Stop's builder input its plan chooses. */
type StopPlan = Pick<StopInput, 'revokes' | 'positions' | 'deadline' | 'vaultExits' | 'swaps'>

type Runner = { engine: Engine; timer: ReturnType<typeof setTimeout> | null; stopped: boolean; /** otto/mamoru#534: a review is running (from its timer or a fleet tick's kick). */ reviewing?: boolean; /** otto/mamoru#502: the last review asked for another at once: the next one is full, whatever the gate knows. */ wantFull?: boolean; /** otto/mamoru#534: starts the review now, in place of the timer. */ kick?: () => void; /** Quick follow-up reviews in a row (see FOLLOW_UP_MS), and how many of the last did nothing. */ followUps?: number; grace?: number; /** An engine op was unsettled when this loop started: the first tick sets the observation floor past the head. */ floorPending?: boolean; /** otto/mamoru#530: when (ms) the restart floor this loop set is past, until a review decides; the quick reviews it took, and the delay of the next one. */ floorAt?: number; floorRetries?: number; floorRetryMs?: number; /** When (ms) the next review is due. */ nextAt?: number; /** otto/mamoru#454: a quick follow-up was given for a transient RPC error since the last review that decided. */ transientRetried?: boolean; /** The provider's head was seen past the account's activation block. */ pastActivation?: boolean; /** When the last review that reached a decision started (ms); absent before the first. */ reviewedAt?: number; /** otto/mamoru#127, #128: buckets of the last decision whose savings wait, with why. */ waiting?: { bucket: string; pool: string | null; code: string; amountUsdc: string; hold?: 'buy' | 'sell'; /** otto/mamoru#655: on a purchase of the held token, the USDC kept on the Safe for it (HB-11). */ keptUsdc?: string }[]; /** otto/mamoru#223: out-of-range positions the last decision does not re-range, with the re-range code. */ rangeHolds?: { tokenId: string; code: string }[]; /** otto/mamoru#549: harvested USDC waiting to reach the savings deposit's floor, from the last review. */ savingsWait?: { pendingUsdc: string; floorUsdc: string } | null; /** otto/mamoru#655: the smallest vault deposit of the plan (base units) at the last review; stored and sent, never compared. */ vaultMin?: string | null; /** The pending amount the last review saw, whatever the floor: only its change is news for /funding. */ savingsPending?: string; /** otto/mamoru#617: the choice the review under way runs for (Operator.strategyMoveOf). */ choice?: { id: number; strategy: 'vault' | 'policy' } | null; /** Since when the journal has had an operation left `included` (ms); absent when it has none. */ includedAt?: number; epoch: number; run: number; seen: Map<string, string>; alias: Map<string, string> }

/** otto/mamoru#617 (ST-15): whether an engine under `policy` decides for a choice of `strategy`. */
const decidesOn = (policy: PolicyVersion, strategy: 'vault' | 'policy') => (strategy === 'vault' ? policy.strategy === 'vault' : policy.strategy === undefined && policy.hold !== undefined)

const ENGINE_STATE: Record<OpRecord['state'], OpView['state'] | null> = {
  proposed: 'proposed',
  prepared: 'proposed',
  simulated: 'proposed',
  signed: 'submitted',
  submitted: 'submitted',
  included: 'submitted',
  pending_reconciliation: 'submitted',
  confirmed: 'confirmed',
  failed: 'failed',
  discarded: null,
}

function engineKind(k: OpRecord['kind']): OpView['kind'] {
  return k === 'close_position' ? 'exit' : k === 'harvest' || k === 'convert' || k === 'rerange' || k === 'reduce' || k === 'vault_redeem' ? 'reduce' : 'enter'
}

/**
 * The pool and, for a swap or a converting harvest, the tokens and amount: every `Proposal` kind carries a
 * `pool`, so this always has something to show the SPA, going from "the USDC/cbBTC pool" (hardcoded) to the
 * pool each history row actually acted on. otto/mamoru#131.
 */
export function opIntentView(intent: Proposal): Pick<OpView, 'pool' | 'tokenIn' | 'tokenOut' | 'amountIn' | 'amountOut' | 'convert' | 'bridge' | 'tokenId' | 'tickLower' | 'tickUpper' | 'why'> {
  // otto/mamoru#215: savings on their way to the sleeve on another chain; the bridge journal updates its state (ops()).
  if (intent.kind === 'bridge_out') return { pool: intent.pool, amountIn: intent.amount.toString(), bridge: { chainId: intent.chainId, amountUsdc: intent.amount.toString(), state: 'sending' } }
  if (intent.kind === 'enter_swap') return { pool: intent.pool, tokenIn: intent.tokenIn, tokenOut: intent.tokenOut, amountIn: intent.amountIn.toString() }
  // otto/mamoru#219: the range a mint opens, the position an op acts on, and why a range moves.
  if (intent.kind === 'enter_mint') return { pool: intent.pool, tickLower: intent.tickLower, tickUpper: intent.tickUpper }
  if (intent.kind === 'increase_liquidity') return { pool: intent.pool, tokenId: intent.tokenId.toString(), tickLower: intent.tickLower, tickUpper: intent.tickUpper }
  if (intent.kind === 'rerange') return { pool: intent.pool, tokenId: intent.tokenId.toString(), ...(intent.why ? { why: intent.why } : {}), ...(intent.tickLower !== undefined && intent.tickUpper !== undefined ? { tickLower: intent.tickLower, tickUpper: intent.tickUpper } : {}) }
  if (intent.kind === 'harvest') return { pool: intent.pool, tokenId: intent.tokenId.toString(), ...(intent.convert ? { convert: intent.convert.token } : {}) }
  // otto/mamoru#210: `pool` is the vault's registry name; the amount is USDC for a deposit and shares for a redeem.
  if (intent.kind === 'vault_deposit') return { pool: intent.pool, tokenIn: 'USDC', tokenOut: intent.vault, amountIn: intent.assets.toString() }
  // otto/mamoru#472: and the USDC those shares are worth, so the history names what came out in USDC.
  if (intent.kind === 'vault_redeem') return { pool: intent.pool, tokenIn: intent.vault, tokenOut: 'USDC', amountIn: intent.shares.toString(), amountOut: intent.assets.toString() }
  return { pool: intent.pool, tokenId: intent.tokenId.toString() }
}

/** otto/mamoru#219: the engine's op kind, its reason, what a swap expected and the tokenId a mint got, for the history. */
export function opStepView(o: Pick<OpRecord, 'kind' | 'causeCode' | 'quote' | 'mintedTokenId'>): Pick<OpView, 'step' | 'cause' | 'amountOut' | 'tokenId'> {
  return {
    step: o.kind,
    cause: o.causeCode,
    ...(o.kind === 'enter_swap' && o.quote ? { amountOut: o.quote.amountOut.toString() } : {}),
    ...(o.mintedTokenId !== undefined ? { tokenId: o.mintedTokenId.toString() } : {}),
  }
}

const now = () => new Date().toISOString()

const SAFE_NONCE_ABI = parseAbi(['function nonce() view returns (uint256)'])

/** An EntryPoint nonce's place on its lane (the low 64 bits; the rest names the lane), decimal. */
const laneSeq = (nonce: bigint): string => (nonce & ((1n << 64n) - 1n)).toString()

/** otto/mamoru#508: the same owners in the same order (Safe `getOwners` order). */
function sameOwnerList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((o, i) => o.toLowerCase() === b[i]!.toLowerCase())
}

type Progress = NonNullable<FundingView['progress']>

/** Engine op kind -> the progress line the SPA shows. close_position is the engine closing a position to re-range it. */
const ENGINE_STEP: Record<OpRecord['kind'], Progress['step']> = {
  enter_swap: 'swapping',
  enter_mint: 'opening',
  // otto/mamoru#171: adding to a held position is the same step for the owner as opening one.
  increase_liquidity: 'opening',
  close_position: 'reranging',
  harvest: 'rebalancing',
  convert: 'rebalancing',
  rerange: 'reranging',
  reduce: 'rebalancing',
  // otto/mamoru#215: savings on their way to the account's sleeve on another chain.
  bridge_out: 'bridging',
  // otto/mamoru#210: savings into the stables bucket's vault, and back out of it.
  vault_deposit: 'opening',
  vault_redeem: 'rebalancing',
}

/** Accounts activated before the operator stored a policy id per account ran this policy. */
const LEGACY_POLICY = 'conservador-live-v1'
/** Base's per-tx gas cap is 2^24 (EIP-7825). Budget the activation well under it: the relayer adds a margin on top of its estimate. */
export const BASE_TX_GAS_CAP = 16_777_216n
const ACTIVATION_GAS_BUDGET = 15_000_000n
/** A renewal revokes eight grants and enables eight in one transaction: its estimate may come closer to the cap. */
const RENEW_GAS_BUDGET = 16_200_000n
/** execTransaction, WebAuthn P-256 verify and MultiSend around the calls. */
const ACTIVATION_OVERHEAD_GAS = 600_000n
/** Measured on Base: enableSessions costs 1.4-2.1M gas per session of the live policies; 2.1M is the conservative bound. */
const STATIC_GAS_PER_SESSION = 2_100_000n
/** otto/mamoru#15: static bound for a self-funded activation's reserve swap (approve, exactInputSingle + unwrapWETH9, approve 0). */
const STATIC_GAS_RESERVE_SWAP = 300_000n
/** otto/mamoru#453: the shortest time between two "due home, needs a renewal" pages of one account. */
const RETURN_BLOCKED_PAGE_MS = 24 * 60 * 60 * 1000

/** otto/mamoru#15: an activation whose gas reserve swap reached its deadline: it never ran and never can, the owner approves again. */
const RESERVE_SWAP_EXPIRED = 'RESERVE_SWAP_EXPIRED'
/** otto/mamoru#360: an armed activation over the cap it signed but within the current one: the owner approves again. */
const APPROVAL_CAP_LOW = 'APPROVAL_CAP_LOW'

/** The engine's and left-behind grants of `acc` that a stop revoking `revokes` leaves enabled: remembered for the next stop. */
function unrevoked(acc: AccountState, revokes: Hex[]): Hex[] {
  const gone = new Set(revokes.map((id) => id.toLowerCase()))
  return [...new Set([...acc.grants.map((g) => g.permissionId), ...(acc.superseded ?? [])])].filter((id) => !gone.has(id.toLowerCase()))
}

/** `ids` once each (case-insensitive), first spelling kept, in order. */
function uniqueIds(ids: readonly Hex[]): Hex[] {
  const seen = new Set<string>()
  return ids.filter((id) => !seen.has(id.toLowerCase()) && !!seen.add(id.toLowerCase()))
}

/** `ids` without those in `gone`. */
function unrevokedIds(ids: Hex[], gone: Hex[]): Hex[] {
  const g = new Set(gone.map((id) => id.toLowerCase()))
  return ids.filter((id) => !g.has(id.toLowerCase()))
}

/** otto/mamoru#210: "Morpho · Gauntlet USDC Prime" for vault:gtUSDCp (the registry's label, else the name). */
function vaultLabel(vault: string, registry: Registry): string {
  return entry(vault, registry).label ?? vault.replace(/^vault:/, '')
}

/** "USDC/cbBTC 0.05%" for pool:USDC/cbBTC/500. */
function poolLabel(pool: string, registry: Registry): string {
  const e = entry(pool, registry)
  return `${e.token0}/${e.token1} ${(e.fee! / 10_000).toFixed(2)}%`
}

/**
 * otto/mamoru#355: whether a home's answer `e`, in the same total, holds release `x` (see Operator.releasesOf): the
 * answer of its home chain for its own mint recipient (releaseHomeOf: the only recipient its burn may have) lists the id.
 * Positive only: nothing is held by its absence from a list, by a time, or by another Safe's answer.
 */
function answerHolds(e: ChainExposure, x: { id: string; chainId: number; home?: Address }): boolean {
  return e.chainId === x.chainId && !!x.home && e.at?.safe.toLowerCase() === x.home.toLowerCase() && !!e.returns?.includes(x.id)
}

/** A cloud region as a host label, strictly `us-east-1`, `eu-west`, `ap-southeast-2` (never a free-form suffix: a key could look like one). */
const REGION_LABEL = /^(?:us|eu|ap|sa|ca|me|af)-(?:north|south|east|west|central|northeast|northwest|southeast|southwest)(?:-\d)?$/i

/** Labels of a provider hostname that name nothing secret: the network and the API's own words. */
const COMMON_HOST_LABELS = new Set(['gateway', 'lb', 'edge', 'cdn', 'proxy', 'public', 'prod', 'production', 'app', 'us', 'eu', 'ap', 'asia', 'east', 'west', 'north', 'south', 'central', 'www', 'api', 'rpc', 'g', 'base', 'mainnet', 'base-mainnet', 'eth', 'eth-mainnet', 'testnet', 'sepolia', 'monad', 'monad-mainnet', 'node', 'nodes', 'ws', 'wss', 'mainnet-beta'])

/**
 * Whether a path segment or query value looks like a key: 16 characters or more, or 8+ mixing letters and digits.
 * A shorter key alone is not caught: a residual risk, accepted.
 */
const keyLike = (x: string): boolean => x.length >= 16 || (x.length >= 8 && /[a-z]/i.test(x) && /\d/.test(x))

/**
 * The parts of a provider URL that are secret (otto/mamoru#601): user info, path segments and query values that look
 * like keys (raw and decoded, each on its own so a malformed escape drops nothing), and the labels of the hostname
 * left of its registrable domain unless they are common words of a provider's name (a key-bearing subdomain alone is
 * redacted; `rpc`, `base`, `v2` are not). Lower case.
 */
export function secretTokens(raw: string): string[] {
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    return []
  }
  const out = new Set<string>()
  const add = (x: string, decode: boolean) => {
    if (!x) return
    out.add(x.toLowerCase())
    if (!decode) return
    try {
      const d = decodeURIComponent(x)
      if (d) out.add(d.toLowerCase())
    } catch {}
  }
  add(u.username, true)
  add(u.password, true)
  const labels = u.hostname.split('.')
  // The leftmost label is the endpoint's own: redacted unless it is exactly a common word. A region may sit between.
  labels.slice(0, Math.max(0, labels.length - 2)).forEach((l, i) => {
    if (COMMON_HOST_LABELS.has(l.toLowerCase()) || (i > 0 && REGION_LABEL.test(l))) return
    add(l, false)
  })
  for (const seg of u.pathname.split('/')) if (keyLike(seg)) add(seg, true)
  for (const v of u.searchParams.values()) if (keyLike(v)) add(v, false)
  for (const pair of u.search.slice(1).split('&')) {
    const i = pair.indexOf('=')
    if (i >= 0 && keyLike(pair.slice(i + 1))) add(pair.slice(i + 1), true)
  }
  return [...out]
}

/** The scrubber of the trusted URLs' secret parts (`secretTokens`), built once: longest token first, case-insensitive. */
export function makeScrubber(urls: readonly string[]): (text: string) => string {
  const tokens = new Set<string>()
  for (const u of urls) for (const t of secretTokens(u)) tokens.add(t)
  if (!tokens.size) return (text) => text
  const re = new RegExp([...tokens].sort((x, y) => y.length - x.length).map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'gi')
  return (text) => text.replace(re, '<redacted>')
}

/** Replaces URL-shaped words (`scheme://...`, `host.tld/path`) with `<url>`, in time linear in the text. */
export function scrubUrlShapes(text: string): string {
  return text
    .split(/(\s+)/)
    .map((tok) => {
      if (!tok || /^\s/.test(tok)) return tok
      const i = tok.indexOf('://')
      if (i >= 0) {
        let j = i
        while (j > 0 && /[a-z0-9+.-]/i.test(tok[j - 1]!)) j--
        return `${tok.slice(0, j)}<url>`
      }
      // The first `host.tld[:port]/` anywhere in the word: each '/' looks back over the host characters up to the
      // previous '/', so the whole scan is linear.
      for (let k = tok.indexOf('/'); k >= 0; k = tok.indexOf('/', k + 1)) {
        let st = k
        while (st > 0 && /[\w.:-]/.test(tok[st - 1]!)) st--
        if (/^[\w-]+(?:\.[\w-]+)+(?::\d+)?$/.test(tok.slice(st, k))) return `${tok.slice(0, st)}<url>`
      }
      return tok
    })
    .join('')
}

export class Operator {
  private readonly prepared = new Map<string, Prepared>()
  private readonly locks = new Map<string, Lock>()
  private readonly runners = new Map<string, Runner>()
  private readonly reconciled = new Map<string, number>()
  /** otto/mamoru#528: owner ops (account:op) whose finalized log read failed, logged once until a read answers. */
  private readonly ownerLogDeferred = new Set<string>()
  /** otto/mamoru#456: per account, the hold after background passes that concluded nothing (RECONCILE_QUIET_MS). */
  private readonly reconcileQuiet = new Map<string, { sig: string; delay: number; until: number }>()
  /** Per account: the pending reconciliation timer and its current backoff (reconcileLater). */
  private readonly reconcileTimers = new Map<string, { timer: ReturnType<typeof setTimeout> | null; delay: number }>()
  private reconcileRetryMs = RECONCILE_RETRY_MS
  private reconcileRetryMaxMs = RECONCILE_RETRY_MAX_MS
  private shutDown = false
  /** When (ms) the engine loop last read every grant of the account (enforceGrants, invariant I1). */
  private readonly grantsChecked = new Map<string, number>()
  /** When (ms) the tracked-ids alert last fired per account. */
  private readonly grantsAlerted = new Map<string, number>()
  /** Where the engine loop's rotating grant sweep resumes, per account (enforceGrants). */
  private readonly sweepCursor = new Map<string, number>()
  /** Since when (ms) engine review has been held for a pending non-activate prepare on this account; see reviewHold. */
  private readonly reviewHeldSince = new Map<string, number>()
  private armTimer: ReturnType<typeof setTimeout> | null = null
  /** Armed watcher, in memory: when each armed Safe was last read, and when its owner was last seen (funding poll, deposit). */
  private readonly armRead = new Map<string, number>()
  private readonly armSeen = new Map<string, number>()
  private armStopped = false
  /** Owner transactions being executed right now, by accountKey. */
  private readonly busy = new Map<string, Progress>()
  private readonly seenAt = new Map<string, string>()
  /** Pause between retries of a pre-send simulation that reverts (a load-balanced provider can answer from a lagging node). */
  private retryMs = 3_000
  /** The waits of a look at the chain (all shorter than retryMs), for the relays too. */
  private readonly pause = (ms: number): Promise<void> => Bun.sleep(Math.min(ms, this.retryMs))
  /** Times the off-chain signature check said no and the chain said yes, since this process started. Logged with each one. */
  mirrorMismatches = 0
  private readonly engineHealth = new EngineHealthTracker()
  /** otto/mamoru#8: per-account gas-reserve alert state, from the engine's own observation. */
  private readonly gasReserve = new GasReserveTracker()
  /** otto/mamoru#262: accounts whose reserve refill is being sent, and the last reason one was not (logged once). */
  private readonly refilling = new Set<string>()
  private readonly refillHeld = new Map<string, string>()
  private readonly gasReserveAlertOverride = gasReserveAlertOverrideFromEnv()
  private relayerBalanceCache: { at: number; value: bigint } | null = null
  /**
   * otto/mamoru#417/#445: the block time that turns seconds into blocks: the config's when set (tests and lab forks that
   * mine at their own pace), else the chain's reference (Base 200 ms since 5 Nov 2026, Monad 300 ms).
   */
  private get blockMs(): bigint {
    const ms = this.cfg.blockTimeMs ?? chainOf(this.cfg.registry?.chainId ?? BASE_CHAIN_ID).blockTimeMs
    // A zero, negative or fractional block time would turn every wait into a division error or a negative range.
    if (!Number.isInteger(ms) || ms <= 0) throw new Error(`block time ${ms} ms is not a positive integer`)
    return BigInt(ms)
  }
  /** `seconds` of chain time in blocks, rounded up. */
  private toBlocks(seconds: number): bigint {
    return (BigInt(seconds) * 1000n + this.blockMs - 1n) / this.blockMs
  }
  /** otto/mamoru#461: how far a lane-1 op is searched for past its block: LANE1_SCAN_SECONDS of this chain's blocks. */
  private lane1ScanBlocks(): bigint {
    if (this.cfg.blockTimeMs === undefined && !isChainId(this.cfg.registry?.chainId ?? BASE_CHAIN_ID)) return LANE1_SCAN_FALLBACK_BLOCKS
    return this.toBlocks(LANE1_SCAN_SECONDS)
  }
  /** How many blocks fit in a span of chain time (bigint seconds), rounded down. */
  private spanBlocks(seconds: bigint): bigint {
    return (seconds * 1000n) / this.blockMs
  }
  /** otto/mamoru#417: the block-count waits of this operator's chain, from their durations in seconds. */
  private get blocks(): { settle: bigint; depositsSave: bigint } {
    return { settle: this.toBlocks(SETTLE_SECONDS), depositsSave: this.toBlocks(DEPOSITS_SAVE_SECONDS) }
  }
  /** otto/mamoru#412: the maxFeePerGas the relayer check last read (RELAYER_BALANCE_CACHE_MS), and when it last logged a hold. */
  private relayerGasPriceCache: { at: number; value: bigint } | null = null
  private relayerShortLoggedAt = 0
  /** otto/mamoru#135: one readSafe shared by every open tab and poll of the same account; dropped whenever the account moves (fundingMoved). */
  private readonly fundingCache = new FundingCache<SafeRead>(Date.now, FUNDING_TAIL_MS)
  /** otto/mamoru#501: the tail's watch of the Safes funding shows; a log of one drops its account's funding read. */
  private readonly tailWatch: FundingTailWatch | null
  /** otto/mamoru#502: the event-driven review's gate (review-gate.ts); null without the chain tail (every review full). */
  private readonly reviewGate: ReviewGate | null
  /** otto/mamoru#456: per account and Safe, when funding's read last found it without code; per account, how many times it moved. */
  private readonly noCodeAt = new Map<string, number>()
  private readonly moveGen = new Map<string, number>()
  /** otto/mamoru#340: per account, the last look for a deposit (watchDeposits): when, how far, and the one in flight. */
  private readonly depositLooks = new Map<string, DepositLook>()
  /** otto/mamoru#376: accounts whose spends the chain refused for a spending limit (window-hold.ts). In memory: a restart probes once. */
  private readonly spendHold = new SpendHold()
  /** otto/mamoru#376: per account, how far into its engine journal's transitions the spend hold has looked. */
  private readonly spendHoldSeen = new Map<string, { journal: object; at: number }>()
  /** #149: usage counters read from the chain per account (readChainUsage), keyed by lower-case permission id. */
  private readonly chainUsage = new Map<string, { at: number; grants: string; byGrant: Map<string, ChainUsage>; budgets?: Map<string, number>; paused?: boolean; readAt?: number; readBlock?: bigint }>()
  /** Ops whose execTransaction went to the provider in this attempt: only then can a refusal be about a copy already out. */
  private readonly execTried = new Set<string>()
  /** Armed ops being sent again after a failed attempt: an earlier copy may have landed although its reply said no. */
  private readonly retried = new Set<string>()
  /** Passes in a row in which the block of an activation found on chain could not be read, by account. */
  private readonly recoverFails = new Map<string, number>()
  /** Until when (ms) the watcher leaves a parked armed account unread. */
  private readonly armHold = new Map<string, number>()
  /** Last time each account's activation was logged as waiting for relayer ETH. */
  private readonly relayerLowLogged = new Map<string, number>()
  /** otto/mamoru#277: this chain's relayer balance on a timer and its low-balance page; when it was last read. */
  private readonly relayerWatch = new RelayerWatch()
  private relayerReadAt = 0
  /** otto/mamoru#277: the codes of each account's not-provisioned remote Safe already paged (memory only, at most REMOTE_STUCK_PAGES each). */
  private readonly remoteStuckPaged = new Map<string, Set<string>>()
  /** Pool state of the last few blocks: accounts reviewed at the same block read it once. */
  private readonly poolCache = poolStateCache()
  /** otto/mamoru#101 (shadow): hourly off-chain pool stats (TVL change, volume); only read for a policy that lists packaging:tvl. */
  private readonly poolStats: PoolStatsCache | undefined
  /**
   * otto/mamoru#248: the hourly pool stats as cached (never a fetch per call), for the app's plan APY: GeckoTerminal
   * answers 429 to Cloudflare's egress. Null where there is no cache (not Base).
   */
  poolStatsView(): NonNullable<Observation['poolStats']> | null {
    return this.poolStats ? this.poolStats.get() : null
  }
  /** otto/mamoru#101 (shadow): hourly exit-direction impact curve of the Base pools (QuoterV2 eth_calls, memory only); only read for a policy that lists packaging:eel. */
  private readonly poolDepth: PoolDepthCache | undefined
  /**
   * #172: guard history of lazy accounts, read once per pool per minute for every engine (see `SharedGuardReads`),
   * with the fee history and fallback series the cost test needs, restored from and saved to `cfg.guardReadsState`.
   */
  readonly guardReads: SharedGuardReads
  /** Uniswap V3 calls and quotes bound to `cfg.registry`. */
  private readonly v3: UniswapV3
  /** otto/mamoru#212: USDC on its way to an account's Safe from Ethereum (bridge-out), counted in its exposure. Set at boot. */
  bridgeInFlight: ((accountKey: string) => bigint) | null = null
  /**
   * otto/mamoru#507: the account has a V4 sibling on Ethereum set up or on its way (BridgeOut's journal). Set at boot.
   * otto/mamoru#508: its owners follow the home's through `siblingBackup`; without that port a sibling still refuses a backup.
   */
  siblingStarted: ((accountKey: string) => boolean) | null = null
  /**
   * otto/mamoru#508: the account's Safe on Ethereum (the home's address there: a V4 sibling, or the Safe a move from
   * Ethereum deployed), as BridgeOut sees it. Set at boot where BridgeOut runs. `busy`: an owner transaction of that Safe
   * may be signed or on its way (a sibling setup, a conversion, a move), so no owner add is prepared beside it.
   */
  siblingBackup: SiblingBackupPort | null = null
  private siblingGuardianHeld: GuardianRelay | null = null
  /** otto/mamoru#507: the backup owner relay on this chain, made on first use. */
  private backupRelay: BackupOwnerRelay | null = null
  /** otto/mamoru#508: the relay of the same add on the account's Safe on Ethereum, made on first use. */
  private siblingRelay: BackupOwnerRelay | null = null
  /** otto/mamoru#498: accounts already alerted for a backup add unsettled too long (once per boot). */
  private readonly backupInFlightAlerted = new Set<string>()
  private guardianRelayHeld: GuardianRelay | null = null
  private recoveryRelay: GuardianRecoveryRelay | null = null
  /** otto/mamoru#497: recoveries for other owners already reported this boot (one alert each, not one a minute). */
  private readonly recoveryForeignSeen = new Set<string>()
  /** otto/mamoru#507: accounts already alerted for an owner set that changed under a V4 remote registration (once per boot). */
  private readonly ownersChangedAlerted = new Set<string>()
  /**
   * otto/mamoru#507: accounts whose owner set is being changed or bound right now (a backup add on its way, a V4 remote
   * registration, an Ethereum sibling setup). Each of those takes it for its whole check-then-send, so none of them can
   * pass its check on owners the other is about to change.
   */
  private readonly ownerSetHeld = new Set<string>()
  /** otto/mamoru#212: the peer operators' read each running engine reviews with (taken right before the review). */
  private readonly enginePeers = new Map<string, PeerRead>()

  constructor(
    readonly cfg: OperatorConfig,
    private readonly client: PublicClient,
    readonly relayer: Relayer,
    private readonly store: StateStore,
  ) {
    // otto/mamoru#445: a block-time override that is not a positive integer stops the boot, not the first settlement.
    if (cfg.blockTimeMs !== undefined) void this.blockMs
    this.v3 = uniswapV3(cfg.registry)
    this.tailWatch = cfg.fundingTail
      ? new FundingTailWatch(cfg.fundingTail, cfg.chainId, safeBalanceContracts(cfg.registry), (key) => this.accountMoved(key))
      : null
    // otto/mamoru#502: one slot0 Multicall3 per review period for the pools of every engine in the `review_event_driven` scope.
    const tailWatch = this.tailWatch
    this.reviewGate = tailWatch
      ? new ReviewGate({
          slot0: new SharedSlot0((pools) => this.readTicks(pools), Math.max(1_000, Math.floor(cfg.reviewMs / 2))),
          watched: (safe, block, deployed, at) => tailWatch.covers(safe, { block, deployed, at }),
          // otto/mamoru#541 lets go of a Safe not asked for in WATCHED_SAFE_IDLE_MS: a light period asks for it again.
          onLight: (key, v) => tailWatch.watch(key, v.safe, v.block),
        })
      : null
    const saved = cfg.guardReadsState
    const restored = saved?.load()
    this.guardReads = new SharedGuardReads({ fees: restored?.fees, series: restored?.series, onUpdate: saved ? (s) => saved.update(s) : undefined })
    // One source per chain the stats know (Base, Monad); another chain gets none (no fetches, no "unread" lines for its pools).
    this.poolStats = cfg.registry?.chainId === baseRegistry.chainId ? livePoolStats(cfg.poolStatsStateFile) : cfg.registry?.chainId === monadRegistry.chainId ? monadPoolStats(cfg.poolStatsStateFile) : undefined
    // Base only, like the stats: the curve reads the Base pools and their QuoterV2. Monad pools are not in the ladder's list.
    this.poolDepth = poolDepthFor(cfg.registry, client, { over: () => cfg.rpcBudget?.over() ?? false })
    // otto/mamoru#534 (on): the tick starts the review of every engine due this period, which then observes at its anchor.
    cfg.fleetTick?.attach({ due: () => this.fleetDue(), kick: (key) => this.kickReview(key) })
  }

  /** otto/mamoru#534: the engines whose regular review falls in the coming period (not stopped, not following up). */
  private fleetDue(now: number = Date.now()): string[] {
    return [...this.runners].filter(([, r]) => !r.stopped && !r.reviewing && (r.followUps ?? 0) === 0 && (r.nextAt === undefined || r.nextAt <= now + this.cfg.reviewMs)).map(([key]) => key)
  }

  /** otto/mamoru#534: starts `key`'s review now, in place of its timer; never while one is running (its timer is set after it). */
  private kickReview(key: string): void {
    const r = this.runners.get(key)
    if (!r || r.stopped || r.reviewing || !r.kick) return
    r.kick()
  }

  /** GET /metrics: accounts known / active / armed. */
  accountsSummary(): AccountsSummary {
    const all = Object.values(this.store.state.accounts)
    return { known: all.length, active: all.filter((a) => a.active).length, armed: all.filter((a) => !!a.armed).length }
  }

  /** GET /metrics `opsRecent` (otto/mamoru#129): the newest `limit` ops across every account, newest first,
   * trimmed to accountKey (8 chars), kind, state, updatedAt, code, step and reason (otto/mamoru#525) only. */
  recentOps(limit: number): RecentOp[] {
    const all: { accountKey: string; op: StoredOp }[] = []
    for (const acc of Object.values(this.store.state.accounts)) for (const op of acc.ops) all.push({ accountKey: acc.accountKey, op })
    all.sort((a, b) => Date.parse(b.op.updatedAt) - Date.parse(a.op.updatedAt))
    return all.slice(0, limit).map(({ accountKey, op }) => ({ accountKey: accountKey.slice(0, 8), kind: op.kind, state: op.state, at: op.updatedAt, code: op.code ?? null, step: op.step ?? null, reason: op.cause ?? null }))
  }

  /** otto/mamoru#438: every account of the state file with the USDC its deposit look reads, for flow-cover.ts. */
  coverAccounts(): CoverAccount[] {
    return Object.values(this.store.state.accounts).flatMap((acc) => {
      try {
        return [{ acc, usdc: address(this.policyOf(acc).savingsAsset, this.cfg.registry) }]
      } catch {
        return []
      }
    })
  }

  /**
   * The Safes the snapshot loop reads (otto/mamoru#136): every account of the state file. A stopped one too
   * (otto/mamoru#619): left out, its last row in D1 kept money the Safe had already sent home.
   */
  snapshotTargets(): SnapshotTarget[] {
    return Object.values(this.store.state.accounts)
      .map((a) => ({ accountKey: a.accountKey, safe: a.ctx.address, active: !!a.active, armed: !!a.armed, ...(this.hasVaults(a) ? { vaults: true } : {}), ...(this.heldTokenOf(a) ? { held: this.heldTokenOf(a)! } : {}) }))
  }

  /**
   * otto/mamoru#210: whether the account's vault shares are read: its policy has a vault bucket, or it once had one
   * (`vaultsSeen`, review of #153: money left in a vault stays visible and exits after a policy change).
   */
  private hasVaults(acc: AccountState): boolean {
    if (acc.vaultsSeen) return true
    try {
      return this.bucketVaults(acc).length > 0
    } catch {
      return false
    }
  }

  /** GET /metrics: engine health of every account with a running loop, newest-first. */
  engineHealthSnapshot(): EngineHealthSnapshot[] {
    return [...this.runners.keys()].map((key) => this.engineHealth.snapshot(key))
  }

  /** GET /metrics: gas-reserve alert state of every account with a running loop (otto/mamoru#8). */
  gasReserveSnapshot(): GasReserveSnapshot[] {
    return [...this.runners.keys()].map((key) => this.gasReserve.snapshot(key))
  }

  /**
   * GET /metrics: accounts currently below their gas-reserve alert threshold, among accounts with a running
   * loop. Derived from `gasReserveSnapshot()` itself, not `GasReserveTracker.lowCount()` (which has no notion
   * of which accounts are still running), so this count can never disagree with the per-account list next to
   * it in the payload (otto/mamoru#8 review, finding #2).
   */
  gasReserveLowCount(): number {
    return this.gasReserveSnapshot().filter((s) => s.low).length
  }

  /** GET /metrics `authorizations` (otto/mamoru#26): every known account, from memory only (no RPC). */
  authorizationsSnapshot(): AuthorizationSnapshot[] {
    return Object.values(this.store.state.accounts).map((acc) => {
      const policy = this.policyOf(acc)
      const { cap, source } = this.capOf(acc)
      const untils = acc.grants.map((g) => g.grant.userOp.validUntil).filter((v) => v > 0)
      // Multi-pool policies name the pool in the grant key; a single-pair policy's grants cover its bucket pools.
      const named = [...new Set(acc.grants.map((g) => g.name.split(':').slice(1).join(':')).filter((p) => p.startsWith('pool:')))]
      const pools = (named.length || !acc.grants.length ? named : this.bucketPools(acc)).sort()
      const view = this.approvalView(acc)
      const last = this.runners.has(acc.accountKey) ? this.engineHealth.snapshot(acc.accountKey).lastDecisionCode : null
      const holds = [
        ...(view?.expired ? ['SESSION_EXPIRED'] : view?.renewDue ? ['SESSION_RENEWAL_DUE'] : []),
        ...(view?.missing ? ['SESSION_MISSING'] : []),
        ...(view?.usage?.spent ? ['SESSION_USAGE_SPENT'] : []),
      ]
      if (last?.startsWith('SESSION_') && !holds.includes(last)) holds.push(last)
      return {
        account: acc.accountKey.slice(0, 8),
        active: acc.active,
        policyId: policy.policyId,
        policyVersion: policy.version,
        pools,
        validUntil: untils.length ? new Date(Math.min(...untils) * 1000).toISOString() : null,
        grants: this.grantUsage(acc),
        capUsdc: Number(cap / 1_000_000n),
        capSource: source,
        signedCapUsdc: Number(this.signedCapOf(acc) / 1_000_000n),
        holds,
        deactivated: acc.deactivated?.code ?? null,
        strategy: this.strategyReport(acc),
      }
    })
  }

  private strategyReport(acc: AccountState): StrategyReport | null {
    if (!this.cfg.strategies) return null
    const choice = this.cfg.strategies.heldChoiceOf(acc.accountKey)
    // On the policy as signed, which decides whether a choice can run: no setting does, and one that fails to build for one
    // account must not take /metrics down for the rest.
    const { strategy } = withStrategy(this.policyOf(acc), this.cfg.strategies.strategyOf(acc.accountKey))
    return { choice, runs: strategy ?? (choice ? 'policy' : 'none'), finished: !!choice && acc.strategyDone === choice.id, ...(acc.holdWait && acc.holdWait.code !== HOLD_NOT_FIXED ? { waits: { code: acc.holdWait.code, since: acc.holdWait.since } } : {}) }
  }

  /**
   * HB-19: what is left to buy or to sell of the held token waits, from the first review that said so until one that does
   * not. A review that only waits for an operation says neither.
   */
  private noteHoldWait(acc: AccountState, d: Decision, hold?: Observation['hold']): void {
    if (d.reason === 'DECIDE_SLOT_BUSY' || d.holdWait?.code === 'DECIDE_SLOT_BUSY') return
    const row = this.choiceRow(acc)
    // Another choice waits for something else: its own day starts.
    const was = acc.holdWait?.row === row ? acc.holdWait : undefined
    // An amount that is not fixed yet (HB-09) waits too: a position that does not close, a price or a vault not read.
    const code = d.holdWait?.code ?? (hold?.due === null ? HOLD_NOT_FIXED : undefined)
    if (!code) {
      // A review that did something else first never got to the held token: what waited still does.
      if (!acc.holdWait || (d.proposal && !('hold' in d.proposal && d.proposal.hold))) return
      delete acc.holdWait
      return this.store.save()
    }
    const since = was?.since ?? now()
    const late = !was?.told && Date.now() - Date.parse(since) > HOLD_WAIT_ALERT_MS
    if (was?.code === code && !late) return
    acc.holdWait = { row, since, code, ...(was?.told || late ? { told: true as const } : {}) }
    this.store.save()
    if (!late) return
    const what = d.holdWait ? `${fmtUsdc(d.holdWait.amount)} USDC of bitcoin to ${this.enginePolicyOf(acc).strategy === 'vault' ? 'sell' : 'buy'} waiting` : 'the amount of bitcoin to buy not fixed'
    logErr('[alert]', `${acc.accountKey.slice(0, 8)} has ${what} since ${since}: ${code}`)
  }

  /**
   * otto/mamoru#617 (spec 019 ST-08): writes down the choice an account got to, once. Only off a review that sent nothing
   * and waits for no operation: what it read is then what the account holds.
   */
  private noteStrategyDone(acc: AccountState, d: Decision, obs: Observation): void {
    const choice = this.cfg.strategies?.heldChoiceOf(acc.accountKey)
    if (!choice || acc.strategyDone === choice.id || d.kind !== 'hold' || d.reason === 'DECIDE_SLOT_BUSY') return
    const policy = this.enginePolicyOf(acc)
    // `70 / 30` is there once its amount was fixed for this choice and what is left of it is not worth a buy.
    const held = choice.strategy === 'policy' && choice.policyId === acc.policyId && !!acc.holdBook?.open && !acc.holdBook.doubt && acc.holdBook.row === choice.id
    if (!(held ? holdMoveDone(obs, policy) : vaultMoveDone(obs, policy))) return
    const was = acc.strategyDone
    acc.strategyDone = choice.id
    // On its steps too (ST-15): `strategyDone` forgets it at the next choice, History does not.
    const steps = acc.ops.flatMap((o) => (o.choice?.id === choice.id ? [o.choice] : []))
    for (const s of steps) s.done = true
    try {
      this.store.save()
    } catch (e) {
      // Not said until it is on disk: a restart would take it back. The next review tries again.
      acc.strategyDone = was
      for (const s of steps) delete s.done
      throw e
    }
    console.log(`[strategy] ${acc.accountKey.slice(0, 8)} is on ${choice.strategy} (choice ${choice.id}) since block ${d.observationRef.block}`)
  }

  /**
   * otto/mamoru#617 (spec 019 ST-15): the choice this account has not got to yet, whose operations are the steps of one
   * History entry; null for none. Only one with a rule that ends its move (`vaultMoveDone`, `holdMoveDone`): under one that
   * never ends, every later operation of the account would hide in that entry. `70 / 30` from its signed transaction on.
   */
  private strategyMoveOf(acc: AccountState): { id: number; strategy: 'vault' | 'policy' } | null {
    const held = this.cfg.strategies?.heldChoiceOf(acc.accountKey)
    if (!held || acc.strategyDone === held.id) return null
    if (held.strategy === 'vault') return { id: held.id, strategy: held.strategy }
    return held.strategy === 'policy' && held.policyId === acc.policyId && this.policyOf(acc).hold ? { id: held.id, strategy: held.strategy } : null
  }

  /**
   * otto/mamoru#618: the owner's transaction that put the account on `70 / 30` is the first step of that change. It was sent
   * before the choice had a row, so it is marked when the row arrives. A later choice of the same strategy has none, also
   * when another one ran in between and the signature was never marked.
   */
  private markSignedChoice(acc: AccountState, choice: { id: number; strategy: 'vault' | 'policy' } | null): void {
    if (choice?.strategy !== 'policy') return
    const at = acc.ops.findLastIndex((o) => o.strategyMove && o.state === 'confirmed')
    const signed = acc.ops[at]
    if (!signed || signed.choice || acc.ops.slice(at + 1).some((o) => o.choice && o.choice.id !== choice.id)) return
    signed.choice = { ...choice }
    this.store.save()
  }

  /** GET /metrics: relayer ETH balance, cached 60s so a metrics poll never adds RPC load. */
  async relayerBalance(): Promise<{ wei: string; cachedAgeMs: number }> {
    const now = Date.now()
    if (!this.relayerBalanceCache || now - this.relayerBalanceCache.at >= RELAYER_BALANCE_CACHE_MS) {
      const value = await this.client.getBalance({ address: this.cfg.relayerReadAddress ?? this.relayer.address })
      this.relayerBalanceCache = { at: now, value }
    }
    return { wei: this.relayerBalanceCache.value.toString(), cachedAgeMs: now - this.relayerBalanceCache.at }
  }

  /**
   * otto/mamoru#412: why the relayer cannot pay one engine bundle now (RELAYER_BUNDLE_GAS at the maxFeePerGas the relayer
   * signs with, what the node checks the balance against), or null.
   * Live 13 Nov on Monad: the relayer fell to 0.07 MON and every harvest of seven accounts was refused at the send
   * ("Signer had insufficient balance") and settled RECON_UNINCLUDABLE, review after review. Balance and price are cached
   * RELAYER_BALANCE_CACHE_MS, so the engines' reviews add at most one read of each per minute; a refill lifts the hold
   * within that. A read that fails throws, and the engine then lets the op go as before (never held on a guess).
   */
  async relayerShortNow(): Promise<string | null> {
    const have = BigInt((await this.relayerBalance()).wei)
    const now = Date.now()
    if (!this.relayerGasPriceCache || now - this.relayerGasPriceCache.at >= RELAYER_BALANCE_CACHE_MS) this.relayerGasPriceCache = { at: now, value: (await this.client.estimateFeesPerGas()).maxFeePerGas }
    const need = RELAYER_BUNDLE_GAS * this.relayerGasPriceCache.value
    if (have >= need) return null
    const why = `relayer ${this.relayer.address} on chain ${this.cfg.chainId} has ${have} wei, under one bundle (${need}): engine ops wait`
    if (now - this.relayerShortLoggedAt >= RELAYER_LOW_LOG_MS) {
      this.relayerShortLoggedAt = now
      logErr('[alert]', `${why}; fund it`)
    }
    return why
  }

  /**
   * otto/mamoru#277: on a timer, at most every RELAYER_READ_MS, reads this chain's relayer (and the bridge's on Monad) so
   * /metrics `relayers` is fresh with no provisioning or mint going on, and pages once under two provisionings:
   * 2 x (gasReserveWei + topUpMarginWei), what relayerCanActivate and the top-ups count for one Safe. A failed read keeps
   * the last value and never throws into the tick.
   */
  /**
   * otto/mamoru#367: each running engine reads its held positions' history between reviews (Monad only: a step is set),
   * HELD_TIMER_READ_MS each, and stops at once when its runner is stopped or replaced.
   */
  async tickHeldHistory(): Promise<void> {
    for (const [key, runner] of [...this.runners]) {
      const live = () => !runner.stopped && this.runners.get(key) === runner
      await runner.engine.readHeldHistory(HELD_TIMER_READ_MS, live).catch((e: unknown) => logErr(`[engine ${key}] held history:`, e))
    }
  }

  async tickRelayers(): Promise<void> {
    const at = Date.now()
    if (at - this.relayerReadAt >= RELAYER_READ_MS) {
      this.relayerReadAt = at
      try {
        const b = await this.relayerBalance()
        const lowBelow = 2n * (this.cfg.policy.gasReserveWei + (await this.topUpMarginWei()))
        this.relayerWatch.observe('operator', this.cfg.chainId, this.relayer.address, BigInt(b.wei), lowBelow, 'provisionings', new Date(at - b.cachedAgeMs).toISOString())
      } catch (e) {
        logErr('[relayer] operator balance not read, last value kept:', e)
      }
    }
    await this.cfg.bridgeMonad?.tickRelayer().catch((e: unknown) => logErr('[relayer] bridge balance:', e))
  }

  /** otto/mamoru#277: every relayer key's balance as last read (operator's, then the bridge's), for /metrics. */
  relayersSnapshot(): RelayerBalance[] {
    const own = this.relayerWatch.last()
    return [...(own ? [own] : []), ...(this.cfg.bridgeMonad?.relayers() ?? [])]
  }

  /** Whether a transaction of the relayer is in a node's pool and not yet mined. */
  private async relayerHasPending(): Promise<boolean> {
    const [pending, latest] = await Promise.all([
      this.client.getTransactionCount({ address: this.relayer.address, blockTag: 'pending' }),
      this.client.getTransactionCount({ address: this.relayer.address, blockTag: 'latest' }),
    ])
    return pending > latest
  }

  /**
   * Whether the relayer can pay one activation now: the Safe top-up plus the deploy and execTransaction gas, or only
   * the gas when the batch buys the Safe's reserve itself (`selfFunded`, otto/mamoru#15). When it cannot, the owner's
   * signed activation waits armed instead of failing; a relayer short of ETH is ours to fix.
   */
  private async relayerCanActivate(acc: AccountState, selfFunded = false): Promise<boolean> {
    // otto/mamoru#61: ACTIVATION_GAS_WEI is in Base ETH. Off Base the deploy and the exec are priced at the chain's gas
    // price (twice it: the bound it may move to), at their full limits, as the chain charges them.
    const gasWei = this.offBase() ? (DEPLOY_GAS + ACTIVATE_TX_GAS) * (await this.gasPrice()) * 2n : ACTIVATION_GAS_WEI
    // The protocol reserve only binds a value transfer: a self-funded activation sends the Safe no MON, gas alone.
    const reserve = selfFunded ? 0n : (SENDER_RESERVE_WEI[this.cfg.registry.chainId] ?? 0n)
    const need = (selfFunded ? 0n : this.cfg.policy.gasReserveWei + (await this.topUpMarginWei())) + gasWei + reserve
    const have = BigInt((await this.relayerBalance()).wei)
    if (have >= need) return true
    const at = Date.now()
    if (at - (this.relayerLowLogged.get(acc.accountKey) ?? 0) >= RELAYER_LOW_LOG_MS) {
      this.relayerLowLogged.set(acc.accountKey, at)
      logErr(`[armed] ${acc.accountKey} relayer short of gas funds (chain reserve included), activation waits armed:`, { have: have.toString(), need: need.toString() })
    }
    return false
  }

  /**
   * otto/mamoru#140 (part2 #4): an account that ever ran before admitted positions were recorded gets, once, the
   * positions its Safe holds now as admitted: before this release only Mamoru put positions there. A Safe holding more
   * than MAX_INVENTORY gets the first MAX_INVENTORY, with an alert.
   */
  private async seedAdmitted(acc: AccountState): Promise<void> {
    if (acc.admittedTokenIds) return
    const r = await readSafe(this.client, acc.ctx.address as Address, this.cfg.registry)
    if (acc.admittedTokenIds) return
    if ((r.positionCount ?? 0) > MAX_INVENTORY) logErr('[alert]', `${acc.accountKey} holds ${r.positionCount} position NFTs: admitted seeded from the first ${MAX_INVENTORY} only`)
    acc.admittedTokenIds = r.positions.map((p) => p.tokenId.toString())
    this.store.save()
    console.log(`[admitted] ${acc.accountKey} seeded with ${acc.admittedTokenIds.length} position(s)`)
  }

  /**
   * otto/mamoru#163, read only, once at boot: owner activations and renewals closed as OWNER_TX_FAILED before this
   * change that may have enabled grants the operator does not track. Their Safe nonce not moved past theirs: the
   * signature can still be relayed by anyone. Moved past it: the block that spent it is read (spentBy); the op is
   * dismissed only when that block proves its own Safe tx did not succeed there (another Safe tx, or its own
   * ExecutionFailure). Its own ExecutionSuccess (a later relay of the reverted signature) means its grants are enabled
   * and must be revoked; no conclusion means a check by hand. Logged for the coordinator; nothing is changed. Returns
   * how many were found.
   */
  async scanRevertedExposure(): Promise<number> {
    let exposed = 0
    for (const acc of Object.values(this.store.state.accounts)) {
      const ops = acc.ops.filter((o) => o.opId.startsWith('own-') && RELAYABLE_KINDS.has(o.kind) && o.state === 'failed' && o.code === 'OWNER_TX_FAILED') as StoredOp[]
      if (!ops.length) continue
      let nonce: bigint | null = null
      try {
        nonce = (await readSafeNonce(this.client, acc.ctx.address as Address)).nonce
      } catch (e) {
        logErr(`[exposure#163] ${acc.accountKey} Safe nonce unreadable:`, e)
      }
      for (const o of ops) {
        const at = `${acc.accountKey} ${o.opId} ${o.kind} tx ${o.txHash ?? '-'} at ${o.updatedAt} safe ${acc.ctx.address}`
        if (o.safeNonce === undefined) {
          exposed++
          console.log(`[exposure#163] ${at}: reverted, its Safe nonce was not kept (Safe now at ${nonce ?? 'unknown'}); check by hand`)
        } else if (nonce === null || nonce <= BigInt(o.safeNonce)) {
          exposed++
          console.log(`[exposure#163] ${at}: reverted at Safe nonce ${o.safeNonce}, Safe now at ${nonce ?? 'unknown'}: its signature is still relayable`)
        } else {
          // Past its nonce: whatever spent it may be this very signature, relayed after the revert.
          const grants = (o.ownerGrants ?? []).map((g) => g.permissionId).join(',') || 'none kept'
          let spent: SpentBy | null = null
          if (o.safeTxHash) {
            try {
              const head = await this.client.getBlockNumber({ cacheTime: 0 })
              spent = await this.spentBy(acc, o, head)
            } catch (e) {
              logErr(`[exposure#163] ${acc.accountKey} ${o.opId} spending block unreadable:`, e)
            }
          }
          if (spent && (!spent.ours || !spent.success)) continue
          exposed++
          if (spent) console.log(`[exposure#163] ${at}: reverted at Safe nonce ${o.safeNonce}, then relayed and executed in tx ${spent.tx} at block ${spent.block}: its grants are enabled (${grants}); revoke them`)
          else console.log(`[exposure#163] ${at}: reverted at Safe nonce ${o.safeNonce}, Safe now at ${nonce}: what spent that nonce is not proven${o.safeTxHash ? '' : ' (no Safe tx hash kept)'}; its grants (${grants}) may be enabled, check by hand`)
        }
      }
    }
    if (exposed) logErr('[alert]', `${exposed} reverted owner activation/renewal op(s) may still be relayable: see [exposure#163] lines`)
    return exposed
  }

  /** Restarts the engine loop of every account that was active. */
  resume(): void {
    // otto/mamoru#63: off Base no engine loop, armed watcher or reconciliation starts: the operator only reads.
    const refusal = this.writeRefusal()
    if (refusal) {
      const active = Object.values(this.store.state.accounts).filter((a) => a.active || a.armed).length
      console.log(`[operator] ${refusal}${active ? `; ${active} active or armed account(s) left untouched` : ''}`)
      return
    }
    // otto/mamoru#523: a shadow runs the engine loops (decide only) and reads what they need, nothing else: no armed
    // approval is fired or re-armed, no owner op is failed, recovered or reconciled. Those belong to the live operator.
    if (this.cfg.shadow) {
      const active = Object.values(this.store.state.accounts).filter((a) => a.active)
      active.forEach((acc, i) => this.startLoop(acc, bootReviewDelay(i, active.length, this.cfg.reviewMs)))
      for (const acc of active) {
        if (acc.trusted && !acc.admittedTokenIds) void this.lock(acc.accountKey).run(() => this.seedAdmitted(acc)).catch((e) => logErr(`[admitted] ${acc.accountKey} not seeded:`, e))
      }
      console.log(`[shadow] ${active.length} engine loop(s), decide only; armed approvals, owner ops and reconciliation left to the live operator`)
      return
    }
    this.noteRecordedFiles()
    void this.scanRevertedExposure().catch((e) => logErr('[exposure#163] scan failed:', e))
    const active = Object.values(this.store.state.accounts).filter((a) => a.active)
    active.forEach((acc, i) => this.startLoop(acc, bootReviewDelay(i, active.length, this.cfg.reviewMs)))
    // otto/mamoru#530: engine rows a restart left `submitted` for good are resolved from the chain (bounded; off the review).
    this.tickStranded()
    for (const acc of Object.values(this.store.state.accounts)) {
      if (acc.trusted && !acc.admittedTokenIds) void this.lock(acc.accountKey).run(() => this.seedAdmitted(acc)).catch((e) => logErr(`[admitted] ${acc.accountKey} not seeded:`, e))
    }
    // An approval a restart caught mid-attempt: once its execTransaction was out, the receipt settles it; before
    // that it is simply armed again.
    for (const acc of Object.values(this.store.state.accounts)) {
      const op = acc.armed && acc.ops.find((o) => o.opId === acc.armed!.opId)
      if (!op || acc.active) continue
      // Armed before ops kept their Safe tx hash: reconciliation matches the execution by it.
      ;(op as StoredOp).safeTxHash ??= acc.armed!.safeTxHash
      ;(op as StoredOp).safeNonce ??= acc.armed!.tx.nonce.toString()
      if (op.txHash) {
        acc.armed = undefined
        this.failOwner(acc, op, RECEIPT_UNKNOWN)
      } else {
        if (op.state !== 'proposed' || op.code !== 'ARMED') this.patchOp(acc, op.opId, { state: 'proposed', code: 'ARMED' })
        // Handed to a provider with no hash kept: it may be pending. The same full wait as after any handover (see
        // retryAt) before anything is sent again; the nonce read on each pass then finds it.
        if (acc.armed!.execSent) acc.armed = { ...acc.armed!, retryAt: Math.max(acc.armed!.retryAt ?? 0, Date.now() + ARM_RETRY_MAX_MS) }
      }
    }
    // An owner transaction that was out when the process stopped is still `submitted` in the state file and nobody
    // is waiting for its receipt any more. It becomes an unread receipt: reconciliation settles it from the chain,
    // and it does not hold what waits on it (a renewal, the app) for ever. Not charged to the owner's budget.
    let recovered = false
    for (const acc of Object.values(this.store.state.accounts)) {
      for (const op of acc.ops) {
        // `proposed` too: the op is stored before its task takes the account lock, and that task did not survive;
        // whether it reached the chain is for the chain to say. A `submitted` one is recovered whatever its age (it
        // was sent). A `proposed` one only from the last day: the state file holds unsigned prepares from weeks
        // ago, and as unread receipts reconciliation would look for them for ever.
        if (!op.opId.startsWith('own-') || acc.armed?.opId === op.opId) continue
        const recent = Date.now() - (Date.parse(op.updatedAt) || 0) < DAY_MS
        if (op.state === 'submitted' || (op.state === 'proposed' && recent)) {
          // Its time is kept: findOwnerTx looks for the transaction around when it was sent, not around this restart.
          Object.assign(op, { state: 'failed', code: RECEIPT_UNKNOWN })
          recovered = true
        }
      }
    }
    if (recovered || Object.values(this.store.state.accounts).some((a) => a.armed)) this.store.save()
    for (const acc of Object.values(this.store.state.accounts)) this.reconcileSoon(acc)
    const armed = Object.values(this.store.state.accounts).filter((a) => a.armed).length
    if (armed) console.log(`[armed] ${armed} armed activation(s) reloaded`)
    this.armStopped = false
    this.armTimer = setTimeout(() => this.watchArmed(), 0)
  }

  shutdown(): void {
    this.armStopped = true
    this.shutDown = true
    this.tailWatch?.close()
    this.cfg.fleetTick?.stop()
    for (const t of this.reconcileTimers.values()) if (t.timer) clearTimeout(t.timer)
    this.reconcileTimers.clear()
    if (this.armTimer) clearTimeout(this.armTimer)
    for (const r of this.runners.values()) {
      r.stopped = true
      if (r.timer) clearTimeout(r.timer)
    }
  }

  private lock(key: string): Lock {
    let l = this.locks.get(key)
    if (!l) this.locks.set(key, (l = new Lock()))
    return l
  }

  /**
   * The stored account for this context; the Safe address is recomputed from the context and must match, in both
   * directions (otto/mamoru#140 part1 #6): an accountKey keeps the same Safe, and a Safe is never known under a
   * second accountKey — a compromised app Worker cannot alias a fresh accountKey onto an address already tracked,
   * to slip past that Safe's lock or its owner-failure budget. `readOnly` (GET /funding, GET /ops): an accountKey
   * never seen before gets the same empty view any new account would, but it is not written into the state file —
   * a compromised Worker (or a scripted GET loop) cannot grow the account store or trigger a disk write with reads.
   */
  account(ctx: AccountContext, opts: { readOnly?: boolean } = {}): { acc: AccountState; live: LiveAccount } {
    if (ctx.chainId !== this.cfg.chainId) throw new HttpError(400, 'CHAIN_MISMATCH', `account is on ${ctx.chainId}, operator on ${this.cfg.chainId}`)
    let live: LiveAccount
    try {
      live = liveAccountFromContext(ctx, this.cfg.registry)
    } catch (e) {
      logErr('[http] account context rejected:', e)
      throw safeHttpError(400, 'ACCOUNT_MISMATCH')
    }
    let acc = this.store.state.accounts[ctx.accountKey]
    if (!acc) {
      const other = Object.values(this.store.state.accounts).find((a) => a.ctx.address.toLowerCase() === ctx.address.toLowerCase())
      if (other) throw new HttpError(409, 'ACCOUNT_MISMATCH', 'this Safe is already known under another accountKey')
      // otto/mamoru#613: who approves belongs to this request, never to the stored account.
      const { approver: _, ...stored } = ctx
      acc = { accountKey: ctx.accountKey, ctx: 'approver' in ctx ? stored : ctx, trusted: false, active: false, grants: [], revoked: [], managedTokenIds: [], depositsAfter: '0', historyFromBlock: '0', epoch: 0, ops: [], seq: 0 }
      if (!opts.readOnly) {
        this.store.state.accounts[ctx.accountKey] = acc
        this.store.save()
      }
    } else if (acc.ctx.address.toLowerCase() !== ctx.address.toLowerCase()) {
      throw new HttpError(409, 'ACCOUNT_MISMATCH', 'accountKey is bound to another Safe')
    }
    return { acc, live: this.withApprover(acc, live, ctx.approver) }
  }

  /**
   * otto/mamoru#613 (spec 018 RC-01): `live` with the key of the passkey that approves, the one a request (or an armed
   * approval) names; none named: the one the account was created with. Outside the flag approve_any_passkey nothing is
   * attached and only the creation passkey approves, whatever the request says.
   */
  private withApprover(acc: AccountState, live: LiveAccount, named: { x: Hex; y: Hex } | undefined): LiveAccount {
    return this.inScope(acc, 'approve_any_passkey') ? this.naming(acc, live, named) : live
  }

  /**
   * The creation key is the one on this operator's record of the account (RC-03), which its Safe's address commits to; a
   * request only names a key, and whether that is the creation one is compared here, never told.
   */
  private naming(acc: AccountState, live: LiveAccount, named: { x: Hex; y: Hex } | undefined): LiveAccount {
    const webauthn = webAuthnSigner(BigInt(acc.ctx.passkey.x), BigInt(acc.ctx.passkey.y), this.cfg.registry)
    const key = named === undefined ? { x: webauthn.x, y: webauthn.y } : parsePasskeyKey(named)
    if (!key) throw new HttpError(400, 'BAD_REQUEST', 'the approving passkey is not a key')
    return { ...live, webauthn, approver: key }
  }

  /**
   * Spec 018 RC-03, RC-05: who approves on this Safe, from its owners on chain now, or why nobody can. `signedAs`: what an
   * approval already given was signed as; the same passkey may be another owner by now (its shared signer replaced by a
   * recovery, its proxy added since), and that signature is not that owner's.
   */
  private async approverCheck(live: LiveAccount, signedAs?: ApprovingSigner['kind']): Promise<ApproverCheck> {
    const c = await resolveApprover(this.client, live.webauthn, live.approver, live.approver ? await ownersNow(this.client, live.safe, live.owners) : null, this.cfg.registry)
    return !c.refusal && signedAs && c.signer.kind !== signedAs ? { refusal: NOT_OWNER } : c
  }

  /** approverCheck, thrown: a prepare refuses before the owner sees a prompt, a submit before anything is checked or paid. */
  private async assertApprover(live: LiveAccount): Promise<Approver> {
    const c = await this.approverCheck(live)
    if (c.refusal) throw new HttpError(c.refusal.status, c.refusal.code, c.refusal.message)
    return c
  }

  /**
   * otto/mamoru#613: the creation key and the key that approves a request, for BridgeOut (which owner it is there comes from
   * the Safe on Ethereum). The scope is decided first, from what cannot fail: outside it BridgeOut is told nothing and goes
   * on exactly as before, without this operator's own checks of the context.
   */
  approverOf(ctx: AccountContext): { creation: { x: bigint; y: bigint }; key: { x: bigint; y: bigint } } | undefined {
    if (!this.inScope(this.store.state.accounts[ctx.accountKey] ?? { accountKey: ctx.accountKey, ctx }, 'approve_any_passkey')) return undefined
    const { live } = this.account(ctx, { readOnly: true })
    return live.approver && { creation: live.webauthn, key: live.approver }
  }

  /**
   * otto/mamoru#140 (part2 #7): the account written into the state file. Prepares run on a readOnly view of an
   * account never seen before; it is stored once an owner signature for it is proven (submit), so a caller that only
   * prepares never grows the state file. The record already stored wins over the view.
   */
  private persist(acc: AccountState): AccountState {
    const have = this.store.state.accounts[acc.accountKey]
    if (have) return have
    // Synchronous with the write: two first submits for one Safe under two accountKeys can both pass account()'s
    // check across their awaits; only one is stored (Sol review #1).
    const safe = acc.ctx.address.toLowerCase()
    if (Object.values(this.store.state.accounts).some((a) => a.ctx.address.toLowerCase() === safe)) throw new HttpError(409, 'ACCOUNT_MISMATCH', 'this Safe is already known under another accountKey')
    this.store.state.accounts[acc.accountKey] = acc
    this.store.save()
    return acc
  }

  /** The per-account cap at Start (otto/mamoru#127, #26): see capOf. */
  /** otto/mamoru#309 (a): what the account holds at its own address on Ethereum, in USDC units (BridgeOut, set by boot): 0 when it does not apply, throws when it cannot be read. */
  siblingHoldingsUsdc: (ctx: AccountContext) => Promise<bigint> = async () => 0n

  /** #333: the account is in the one-authorization scope: V4 is the only grant set it may run from now on. */
  private oneAuthOnly(acc: AccountState): boolean {
    return !!this.cfg.oneAuth && this.inScope(acc, 'one_auth_v4')
  }

  /** For a CAP check: the account's funds on Ethereum, or CAP_CHECK_UNAVAILABLE when they apply and cannot be read (fail closed). */
  private async siblingForCap(acc: AccountState): Promise<bigint | null> {
    try {
      return await this.siblingHoldingsUsdc(acc.ctx)
    } catch {
      return null
    }
  }

  /** otto/mamoru#309: the C of the account's V4 sibling on Ethereum: the C its V4 home holds, else the one it would sign. */
  /** #309 / #333: the account may have a V4 sibling on Ethereum: it is in the one-authorization scope (BridgeOut asks). */
  siblingInScope(ctx: AccountContext): boolean {
    const acc = this.store.state.accounts[ctx.accountKey]
    // otto/mamoru#512: no Ethereum sibling for a home with a recovery guardian relayed after creation (it would hold none), until its set-up
    // can add it (siblingGuardians). One set in the setup at creation is in the sibling's own setup (the same initializer), so it is carried.
    // One whose creation file left the home has its own gate, before Mamoru starts there (siblingGuardians): one it runs goes on.
    return !!acc && this.oneAuthOnly(acc) && (!acc.guardian || this.everySafe)
  }

  /**
   * RC-14: whether Mamoru can start on the account's Safe on Ethereum now. Its set-up gives the file of the creation its power there, so the
   * home has to hold that file at this moment, by two independent providers: one that was taken off elsewhere left no mark here. Then it
   * leaves one, and that Safe is not made. When the read cannot tell, that is kept too (`creationFileUnsure`), for Monad, which asks no
   * provider. One that is there (`made`) is not made here, and Mamoru starts on it only if that file has no power
   * there either, by two providers of Ethereum. Asked only of an account created with a file, before Mamoru is let in there: one it runs already goes on.
   * It is the answer while a set-up adds no guardian there (siblingGuardians).
   */
  async siblingMayStart({ accountKey }: { accountKey: string }, made: boolean): Promise<void> {
    const no = () => new HttpError(404, 'SIBLING_NOT_OFFERED', 'Mamoru on Ethereum is not available for this account yet')
    const unread = () => new HttpError(503, 'SIBLING_UNAVAILABLE', 'your recovery method could not be read just now, try again in a minute')
    const now = (acc: AccountState, target: 'home' | 'sibling') =>
      this.guardiansConfirmed(acc, target).catch(() => {
        throw unread()
      })
    const acc = this.store.state.accounts[accountKey]
    if (!acc || !this.siblingInScope(acc.ctx)) throw no()
    const created = acc.ctx.guardian as Address | undefined
    if (!created) return
    const has = (r: Awaited<ReturnType<typeof now>>) => r.kind === 'safe' && inPower(r).some((g) => isAddressEqual(g, created))
    // The guardians of one module are read. With two of them on, what the other one holds is not known: no way of Mamoru's leaves a Safe so.
    const two = (r: Awaited<ReturnType<typeof now>>) => r.kind === 'safe' && r.recoveryModulesOn.length > 1
    if (!acc.creationFileLeft) {
      const home = await now(acc, 'home')
      // A home that is not made yet starts with it.
      if (home.kind === 'none' && acc.creationFileUnsure) throw unread()
      if (home.kind === 'none' || this.noteCreationFile(acc, home)) return
      if (acc.creationFileUnsure) throw no()
    }
    if (!made) throw no()
    const there = await now(acc, 'sibling')
    if (there.kind === 'none') throw unread()
    if (has(there) || two(there)) throw new HttpError(409, 'SIBLING_FILE_THERE', 'Mamoru did not start on Ethereum for your account, and nothing was changed there')
  }

  /**
   * RC-14: whether the home, as two providers read it, has the file of the creation. That it left is kept for good, for what asks nobody
   * (guardianBlocksRemote). The guardians of one module are read, so with two of them on it may be on the other: that is kept until a
   * later read settles it. Which one is later goes by the Safe's nonce and not by which answers last: a module that goes on or off and a
   * file that is taken off spend one each, and not every caller holds the owner-set lock.
   */
  private noteCreationFile(acc: AccountState, home: Extract<GuardianRead, { kind: 'safe' }>): boolean {
    const has = inPower(home).some((g) => isAddressEqual(g, acc.ctx.guardian as Address))
    try {
      this.keep(acc, () => {
        if (!has) return home.recoveryModulesOn.length > 1 ? this.doubtCreationFile(acc, home.nonce) : this.creationFileGone(acc)
        if (!acc.creationFileUnsure || home.nonce <= BigInt(acc.creationFileUnsure.nonce ?? 0)) return false
        delete acc.creationFileUnsure
        return true
      })
    } catch (e) {
      // Nothing of it stays in memory, so the next read tries again, and until then nothing goes by this one.
      logErr(`[alert] whether the home of ${acc.accountKey.slice(0, 8)} still has the file of its creation is not on disk:`, e)
      throw new HttpError(503, 'GUARDIAN_READ_UNAVAILABLE', 'your recovery method could not be checked just now: nothing was prepared, try again in a minute')
    }
    return has && !acc.creationFileUnsure
  }

  /** It left the home, and that is for good: there is no doubt any more. */
  private creationFileGone(acc: AccountState): true {
    acc.creationFileLeft = true
    delete acc.creationFileUnsure
    return true
  }

  /** Two recovery modules are on at the home at this nonce, and the file is not on the one that is read. Answers whether that is new. */
  private doubtCreationFile(acc: AccountState, nonce: bigint): boolean {
    if (acc.creationFileUnsure && nonce <= BigInt(acc.creationFileUnsure.nonce ?? 0)) return false
    acc.creationFileUnsure = { nonce: nonce.toString() }
    return true
  }

  /**
   * otto/mamoru#512: why an account must get no Safe on another chain, or null: its home's recovery guardian was set after
   * creation (not in the setup another chain would copy), so that Safe would have no recovery method. A guardian set in
   * the setup (`ctx.guardian`) is refused where remotes are derived (remoteInput, v4RemoteFromSpec).
   */
  guardianBlocksRemote(accountKey: string, ctx?: AccountContext): string | null {
    const acc = this.store.state.accounts[accountKey]
    if (acc?.guardian) return 'the account has a recovery guardian on Base, which a Safe on another network would not hold'
    // RC-14: one that is known to be there keeps what it has. One on the record alone may not be made yet, and would be made with that file.
    if (creationFileOff(acc) && !this.madeOnMonad(acc!, ctx)) return `the file of the account's creation ${acc!.creationFileLeft ? 'left its Safe on Base' : 'is not known to be on its Safe on Base'}, and a Safe on another network would still take it`
    if (!acc?.ctx.guardian) return null
    // otto/mamoru#508: a guardian set in the setup goes to the account's V4 remote too (its presigned transaction, held
    // before the remote is announced or gets money: remote-guardian.ts), per request: the home's own context (its remote
    // session key) or a V4 remote context that carries that same guardian. Anything else (a design-C remote, a migration,
    // a context without the guardian, no context) is refused.
    const blocked = 'the account has a recovery guardian on Base, which this Safe on another network would not hold'
    if (!ctx || !this.onV4(acc)) return blocked
    if (!ctx.remote) return ctx.accountKey === accountKey && ctx.address.toLowerCase() === acc.ctx.address.toLowerCase() ? null : blocked
    return isV4RemoteSpec(ctx.remote) && !!ctx.guardian && isAddressEqual(ctx.guardian as Address, acc.ctx.guardian as Address) ? null : blocked
  }

  /**
   * The Safe on Monad this is about is known to be there: its operator said that it runs, V4 on Base holds it ready (it proves that from its own
   * chain), or its guardian was read on it. Of a request that names none (its session key), any of the account's.
   */
  private madeOnMonad(acc: AccountState, about?: AccountContext): boolean {
    const v4 = acc.oneAuth?.remote
    const made = [acc.remote?.ready ? acc.remote.address : null, v4 && (v4.ready || (v4.guardian?.held && v4.guardian.address?.toLowerCase() === v4.address.toLowerCase())) ? v4.address : null].flatMap((a) => (a ? [a.toLowerCase()] : []))
    return about?.remote ? made.includes(about.address.toLowerCase()) : made.length > 0
  }

  // ---- otto/mamoru#508: the recovery guardian on the account's V4 remote, home side -------------------------------------

  /** The V4 remote context the home's guardian goes to now: V4's registration, else the one it would register (peer key, C). */
  private async remoteGuardianContext(acc: AccountState): Promise<{ ctx: AccountContext; peer: RemoteReadyPeer } | null> {
    const d = this.cfg.oneAuth
    const peer = this.cfg.remotePeers?.[BRIDGE_MONAD_CHAIN_ID]
    if (!d || !peer || !acc.ctx.guardian || acc.guardian || creationFileOff(acc) || !this.onV4(acc) || !this.v4PolicyOf(acc).remoteBuckets?.length) return null
    // An owner move takes the guardian to its new remote once V4 registered it (step provisioning); before that, none.
    const move = acc.oneAuth?.ownerMove
    if (move && (move.step !== 'provisioning' || !move.to)) return null
    const owners = move ? move.owners : this.boundOwners(acc)
    const domain = V4_DOMAIN_BY_CHAIN[BRIDGE_MONAD_CHAIN_ID]!
    const reg = await readV4Remote(this.client, d.policy, acc.ctx.address as Address, domain)
    if (!reg) return null
    // Only the remote V4 registered (its session key and C are V4's own): a presign for any other address could never be used.
    if (BigInt(reg.remote) === 0n) return null
    const target = this.v4RemoteTarget(acc, reg.sessionKey as Address, reg.capUsd, owners)
    if (!target || target.address.toLowerCase() !== reg.remote.toLowerCase() || (move && target.address.toLowerCase() !== move.to!.address.toLowerCase())) return null
    const accountKey = move ? move.to!.accountKey : (acc.oneAuth?.remote?.accountKey ?? (this.designC(acc) ? v4RemoteAccountKey(acc.accountKey, BRIDGE_MONAD_CHAIN_ID) : remoteAccountKey(acc.accountKey, BRIDGE_MONAD_CHAIN_ID)))
    return { ctx: this.remoteGuardianCtx(acc, accountKey, target.address, target.spec, owners), peer }
  }

  /** The registered V4 remote's own context, ready or not, for a read of what it holds. Null: it does not add up now (an owner move). */
  private v4RemoteToRead(acc: AccountState): AccountContext | null {
    const r = acc.oneAuth?.remote
    const t = r?.accountKey && r.capUsd ? this.v4RemoteTarget(acc, r.sessionKey as Address, BigInt(r.capUsd)) : null
    return r?.accountKey && t && isAddressEqual(t.address, r.address as Address) ? this.remoteGuardianCtx(acc, r.accountKey, t.address, t.spec) : null
  }

  /** The context the remote's operator gets for a V4 remote: the home's keys (or the owner move's set), the remote's spec, the home's guardian. */
  private remoteGuardianCtx(acc: AccountState, accountKey: string, address: Address, spec: RemoteSpec, owners: readonly Address[] = this.boundOwners(acc)): AccountContext {
    return { accountKey, chainId: BRIDGE_MONAD_CHAIN_ID, address, owners: [...owners], saltNonce: acc.ctx.saltNonce, passkey: acc.ctx.passkey, remote: spec, ...(acc.ctx.guardian ? { guardian: acc.ctx.guardian } : {}) }
  }

  /** `POST guardian/remote/prepare` (Worker): what the passkey signs for the V4 remote's guardian, with the remote it is for. */
  async prepareRemoteGuardianFor(ctx: AccountContext): Promise<RemoteGuardianView & { offer: { chainId: number; address: Address; spec: RemoteSpec } }> {
    const { acc } = this.account(ctx)
    const t = await this.remoteGuardianContext(acc)
    if (!t?.peer.remoteGuardian) throw new HttpError(409, 'REMOTE_GUARDIAN_NOT_OFFERED', 'your account has no Safe on another network that takes the recovery file now')
    const view = (await t.peer.remoteGuardian(t.ctx, 'prepare').catch((e) => this.peerRefusalHttp(e))) as RemoteGuardianView
    return { ...view, offer: { chainId: t.ctx.chainId, address: t.ctx.address as Address, spec: t.ctx.remote! } }
  }

  /** `POST guardian/remote` (Worker): the passkey's signature, passed to the remote's operator (kept for the deploy, or sent). */
  async submitRemoteGuardianFor(ctx: AccountContext, body: unknown): Promise<RemoteGuardianView & { txHash?: Hex }> {
    const { acc } = this.account(ctx)
    const signature = (body as { signature?: unknown } | null)?.signature
    if (typeof signature !== 'string' || !/^0x[0-9a-fA-F]*$/.test(signature)) throw new HttpError(400, 'BAD_REQUEST', 'signature must be hex')
    const t = await this.remoteGuardianContext(acc)
    if (!t?.peer.remoteGuardian) throw new HttpError(409, 'REMOTE_GUARDIAN_NOT_OFFERED', 'your account has no Safe on another network that takes the recovery file now')
    return (await t.peer.remoteGuardian(t.ctx, 'submit', { signature }).catch((e) => this.peerRefusalHttp(e))) as RemoteGuardianView & { txHash?: Hex }
  }

  /** A remote operator's refusal, passed on with its status and code (its message is that operator's own fixed text). */
  private peerRefusalHttp(e: unknown): never {
    if (e instanceof RemotePeerError && e.status >= 400 && e.status < 500) throw new HttpError(e.status, e.code, 'the operator on the other network refused this change: nothing was sent')
    logErr('[remote-guardian] peer:', e)
    throw new HttpError(503, 'REMOTE_UNAVAILABLE', 'Mamoru on the other network is not reachable right now: nothing was changed, try again in a few minutes')
  }

  /**
   * otto/mamoru#507: the home Safe's owners as the chain has them now, or null when they cannot be read (or it has no code).
   * `ctx.owners` (D1 owners_json) are the owners the Safe was created with: they derive its address and never change. The
   * owners it has now are only ever read here.
   */
  async homeOwnersOnChain(ctx: Pick<AccountContext, 'address'>): Promise<Address[] | null> {
    try {
      const owners = (await this.client.readContract({ address: ctx.address as Address, abi: safeAbi, functionName: 'getOwners' })) as Address[]
      return owners.length ? owners.map((o) => getAddress(o)) : null
    } catch {
      return null
    }
  }

  /** otto/mamoru#613: the home's owners now; the ones it was created with while it is not deployed. Null: not read. */
  homeOwnersNow(ctx: Pick<AccountContext, 'address' | 'owners'>): Promise<readonly Address[] | null> {
    return ownersNow(this.client, ctx.address as Address, ctx.owners as Address[])
  }

  /**
   * otto/mamoru#613 (spec 018 RC-40): the home no longer has an owner it was created with (a recovery, or a removal). A Safe
   * derived from the creation owners on another network would start with it: whoever holds that signer would own the Safe,
   * and after a recovery the person would not. Null: not read.
   */
  private async homeLostOwner(ctx: Pick<AccountContext, 'address' | 'owners'>): Promise<boolean | null> {
    const now = await this.homeOwnersNow(ctx)
    return now && (ctx.owners as Address[]).some((o) => !now.some((n) => isAddressEqual(n, o)))
  }

  /**
   * otto/mamoru#507: true when the home's owners on chain are not, in order, the ones it was created with; null when that
   * cannot be read. Everything derived from the owners (a V4 remote, a V4 sibling's owners hash) is only built while this
   * is false: after a backup owner is added it is true, and those paths stay closed until re-registration is supported.
   */
  async ownersChanged(ctx: Pick<AccountContext, 'address' | 'owners'>): Promise<boolean | null> {
    const now = await this.homeOwnersOnChain(ctx)
    if (!now) return null
    return !sameOwnerList(now, ctx.owners as Address[])
  }

  /**
   * otto/mamoru#508: the owner set the account's V4 remote is bound to: the one recorded when its last owner move finished
   * (owner-move.ts), else the one the Safe was created with. Everything derived from the owners on Monad (the remote's
   * address, its provisioning context) uses this set; it changes only once the remote for a new set is ready.
   */
  boundOwners(acc: Pick<AccountState, 'ctx' | 'oneAuth'>): Address[] {
    return (acc.oneAuth?.owners ?? acc.ctx.owners) as Address[]
  }

  /**
   * otto/mamoru#507: takes the account's owner-set lock, or null when something else holds it. Release with the returned
   * function. otto/mamoru#498 (P1-3): a backup add that was sent and is not settled on chain yet (`backupInFlight`,
   * persisted) holds it too, across restarts, until tickBackupInFlight or the next backup request settles it.
   */
  ownerSetLock(accountKey: string): (() => void) | null {
    const acc = this.store.state.accounts[accountKey]
    if (this.ownerSetHeld.has(accountKey) || acc?.backupInFlight || acc?.siblingBackupInFlight) return null
    // otto/mamoru#497: a relayed recovery changes the owners after its wait: nothing else changes them, or sets up a Safe
    // on another chain from the old set, until it is bound and the app knows it (spec 018 RC-32) or cancelled for good
    // (tickGuardianRecoveries).
    if (this.openRecoveries(acc).length) return null
    this.ownerSetHeld.add(accountKey)
    return () => void this.ownerSetHeld.delete(accountKey)
  }

  /**
   * The recovery records that hold the owner-set lock: all but one that is `bound` and that the app was told of. Until it was,
   * the passkey that recovery installed does not sign in, so it could not cancel the next one, and the Worker would learn of
   * the two in the wrong order.
   */
  private openRecoveries(acc: Pick<AccountState, 'guardianRecovery' | 'guardianRecoveryDone'> | undefined): RecoveryRecord[] {
    return [acc?.guardianRecovery, acc?.guardianRecoveryDone].filter((r) => r !== undefined).filter((r) => r.state !== 'bound' || r.told !== 'bound')
  }

  /**
   * One owner-side change at a time: the remote's move to the last one ends first, or null. One that waits for a Safe on Monad that is
   * not made, for the file of the creation (guardianBlocksRemote), does not end by itself, so nobody is told to try again.
   */
  private ownerMoving(acc: AccountState, code: 'BACKUP_BUSY' | 'GUARDIAN_BUSY'): { code: string; message: string } | null {
    const move = acc.oneAuth?.ownerMove
    if (!move) return null
    if (creationFileOff(acc) && move.step !== 'draining') return { code, message: 'after its last owner change Mamoru made no new Safe on Monad for your account, so this cannot be done yet: your money is on Base and nothing was changed' }
    return { code, message: 'your account is still being updated after its last owner change: try again later' }
  }

  /**
   * otto/mamoru#507, #508: why this account cannot get a backup owner through Mamoru now, or null. Explicit, fail closed:
   * - the remote's move to the last owner change still running (one change at a time);
   * - a design-C Safe on another chain: its owners would have to change in the same order, not relayed yet;
   * - a V4 sibling on Ethereum set up or on its way: the same, and it bridges home only while the hashes match (a sibling
   *   set up AFTER the backup adds it in its own setup: bridge-out.ts siblingAdds);
   * - a V4 account with a Monad remote (or a bucket there) where this operator does not run the whole move (owner-move.ts:
   *   the return leg, the Monad peer, the sleeve reads), or that is stopped, or while a return or a readiness flow runs.
   */
  private async backupGate(acc: AccountState): Promise<{ code: string; message: string } | null> {
    // otto/mamoru#508: one owner change at a time: the remote's move to the last one finishes first.
    const moving = this.ownerMoving(acc, 'BACKUP_BUSY')
    if (moving) return moving
    if (acc.remote) {
      // otto/mamoru#508: a design-C Safe on Monad follows the home with the same add, relayed by the Monad operator once
      // the home has it (the Worker refuses a new add on Base while that Safe is behind). Only once it runs: a Safe still
      // being set up is checked against the owners it was created with.
      if (isV4RemoteSpec(acc.remote.spec)) return { code: 'BACKUP_NOT_OFFERED_REMOTE', message: 'a backup cannot be added yet to an account with a Safe on another network' }
      if (!acc.remote.ready) return { code: 'BACKUP_BUSY', message: 'your Safe on another network is still being set up: try again later' }
    }
    // otto/mamoru#508: the account's Safe on Ethereum follows the home too (followerBackup); never beside an owner
    // transaction of its own, and never while it is behind the home (one owner change at a time).
    const sibling = await this.siblingFollowGate(acc)
    if (sibling) return sibling
    if (!this.onV4(acc)) {
      // Design C provisions a remote with the owners recorded at approval: not before that path follows a changed set.
      if (this.enginePolicyOf(acc).remoteBuckets?.length && !acc.remote?.ready) return { code: 'BACKUP_NOT_OFFERED_REMOTE', message: 'a backup cannot be added yet to an account with savings on another network' }
      return null
    }
    // otto/mamoru#508: a V4 account's remote on Monad follows the new owners (owner-move.ts): its funds come home, V4
    // registers the remote for the new set, the Monad operator creates and runs it. Offered only where all of that runs here.
    const buckets = this.v4PolicyOf(acc).remoteBuckets ?? []
    if (!buckets.length && !acc.oneAuth?.remote) return null
    const peer = this.cfg.remotePeers?.[BRIDGE_MONAD_CHAIN_ID]
    const leg = !!this.cfg.oneAuth && !!this.cfg.returnHome && !!this.cfg.bridgeMonad && !!peer?.key && !!peer.provision && !!peer.announce && !!peer.release && !!peer.releaseStatus
    if (!leg || !buckets.length || buckets.some((b) => b.chainId !== BRIDGE_MONAD_CHAIN_ID) || !acc.active) return { code: 'BACKUP_NOT_OFFERED_REMOTE', message: 'a backup cannot be added yet to an account with a Safe on another network' }
    // Its remote's readiness flow or a return home on its way: one thing at a time.
    if (this.readyBusy.has(acc.accountKey) || acc.oneAuth?.remoteReady || this.cfg.returnHome!.busy(acc.accountKey)) return { code: 'BACKUP_BUSY', message: 'Mamoru is moving funds between your Safes right now: try again in a few minutes' }
    return null
  }

  /**
   * otto/mamoru#508: why the home cannot take a new owner because of its Safe on Ethereum, or null. A sibling journal row
   * without BridgeOut here (it cannot be followed), an owner transaction there on its way, a Safe there behind the home
   * or holding other owners, or one that cannot be read: refused, fail closed. Not deployed there: its setup adds the
   * home's owners itself (bridge-out.ts siblingAdds).
   */
  private async siblingFollowGate(acc: AccountState): Promise<{ code: string; message: string } | null> {
    const port = this.siblingBackup
    // Without BridgeOut here the Safe on Ethereum cannot be read: an account that has one, or may (in the sibling's scope),
    // takes no new owner on Base (fail closed).
    if (!port) return this.siblingStarted?.(acc.accountKey) || (this.cfg.chainId === BASE_CHAIN_ID && this.siblingInScope(acc.ctx)) ? { code: 'BACKUP_NOT_OFFERED_SIBLING', message: 'your Safe on Ethereum cannot be checked right now: no signer was added' } : null
    if (await port.busy(acc.accountKey)) return { code: 'BACKUP_BUSY', message: 'your Safe on Ethereum is being updated right now: try again in a few minutes' }
    const home = await this.homeOwnersOnChain(acc.ctx)
    if (!home) return { code: 'BACKUP_READ_UNAVAILABLE', message: 'your Safe could not be read just now: nothing was prepared, try again in a minute' }
    const f = followerState(await readOwners(port.client as unknown as OwnerClient, acc.ctx.address as Address), home)
    if (f.state === 'in-sync' || f.state === 'not-deployed') return null
    if (f.state === 'behind') return { code: 'BACKUP_FOLLOWERS_BEHIND', message: 'finish adding your last signer on Ethereum first' }
    if (f.state === 'behind-remove') return { code: 'BACKUP_FOLLOWERS_BEHIND', message: 'finish removing your last signer on Ethereum first' }
    if (f.state === 'unread') return { code: 'BACKUP_READ_UNAVAILABLE', message: 'your Safe on Ethereum could not be read just now: nothing was prepared, try again in a minute' }
    logErr(`[alert] backup-owner ${acc.accountKey.slice(0, 8)}: the Safe on Ethereum holds owners the home does not follow`, undefined)
    return { code: 'BACKUP_FOLLOWER_DIVERGED', message: 'your Safe on Ethereum has other owners than your Safe on Base: nothing was prepared, and the team was alerted' }
  }

  private backupOwnerRelay(): BackupOwnerRelay {
    this.backupRelay ??= new BackupOwnerRelay({
      chainId: this.cfg.chainId,
      registry: this.cfg.registry,
      client: this.client,
      relayer: () => this.relayer.address,
      send: (tx, onSigned) => this.sendSigners(tx, onSigned),
      sleep: this.pause,
      uncounted: (g) => this.cfg.teamSafe?.counts(g) === false,
      inFlight: {
        get: (k) => this.store.state.accounts[k]?.backupInFlight,
        set: (k, rec) => {
          const acc = this.store.state.accounts[k]
          // Thrown before the broadcast (Relayer.send onSigned): an add that cannot be recorded is not sent.
          if (!acc) throw new Error(`backup-owner: no account ${k.slice(0, 8)} to record the add in flight on`)
          const before = acc.backupInFlight
          acc.backupInFlight = rec
          try {
            this.store.save()
          } catch (e) {
            // Not on disk: not in memory either (nothing is broadcast, and the lock must not hang on a record never kept).
            if (before) acc.backupInFlight = before
            else delete acc.backupInFlight
            throw e
          }
        },
        clear: (k) => {
          const acc = this.store.state.accounts[k]
          if (!acc?.backupInFlight) return
          delete acc.backupInFlight
          this.store.save()
        },
      },
    })
    return this.backupRelay
  }

  /** otto/mamoru#508: the relay of the add on the account's Safe on Ethereum (BridgeOut's client and relayer). */
  private siblingOwnerRelay(): BackupOwnerRelay {
    const port = this.siblingBackup
    if (!port) throw new HttpError(409, 'BACKUP_NOT_OFFERED_SIBLING', 'your Safe on Ethereum cannot take a signer through Mamoru yet')
    this.siblingRelay ??= new BackupOwnerRelay({
      chainId: ETHEREUM_CHAIN_ID,
      registry: ethereumRegistry,
      // Two Ethereum blocks (12 s each) under the head, as BACKUP_CONFIRM_SECONDS is a few blocks on Base.
      confirmations: 2n,
      client: port.client,
      relayer: port.relayer,
      send: (tx, onSigned) => port.send(tx, onSigned),
      sleep: this.pause,
      uncounted: (g) => this.cfg.teamSafe?.counts(g) === false,
      inFlight: {
        get: (k) => this.store.state.accounts[k]?.siblingBackupInFlight,
        set: (k, rec) => {
          const acc = this.store.state.accounts[k]
          if (!acc) throw new Error(`backup-owner: no account ${k.slice(0, 8)} to record the add in flight on`)
          const before = acc.siblingBackupInFlight
          acc.siblingBackupInFlight = rec
          try {
            this.store.save()
          } catch (e) {
            if (before) acc.siblingBackupInFlight = before
            else delete acc.siblingBackupInFlight
            throw e
          }
        },
        clear: (k) => {
          const acc = this.store.state.accounts[k]
          if (!acc?.siblingBackupInFlight) return
          delete acc.siblingBackupInFlight
          this.store.save()
        },
      },
    })
    return this.siblingRelay
  }

  /**
   * otto/mamoru#508: after a backup landed on the home, V4 no longer holds the remote ready (the home's owners hash
   * changed): the engine stops bridging to it now, and the remote's move to the new owners starts at the next pass of
   * tickOneAuth (within a minute).
   */
  private backupLanded(acc: AccountState): void {
    this.oneAuthAt.delete(acc.accountKey)
    if (this.onV4(acc) && acc.oneAuth?.remote?.ready) {
      acc.oneAuth = { ...acc.oneAuth, remote: { ...acc.oneAuth.remote, ready: false } }
      this.store.save()
      if (acc.active) this.startLoop(acc)
    }
  }

  /**
   * otto/mamoru#498: an earlier add still in flight holds the owner-set lock; one more look at the chain may settle it.
   * Landed: the same follow-up as a confirmed submit. Still pending: refused.
   */
  private async settleBackupInFlight(acc: AccountState): Promise<void> {
    if (acc.backupInFlight) {
      const out = await this.backupOwnerRelay().resolveInFlight(acc.accountKey)
      if (out?.kind === 'landed') this.backupLanded(acc)
      if (out?.kind === 'pending') throw new HttpError(409, 'BACKUP_PENDING', 'your last backup add is not confirmed yet: try again in a few minutes')
    }
    if (acc.siblingBackupInFlight && this.siblingBackup) {
      const out = await this.siblingOwnerRelay().resolveInFlight(acc.accountKey)
      if (out?.kind === 'pending') throw new HttpError(409, 'BACKUP_PENDING', 'your last signer add on Ethereum is not confirmed yet: try again in a few minutes')
    }
  }

  /**
   * otto/mamoru#498 (P1-3): every minute, each backup add sent and not settled yet is read again at one block. Landed: the
   * same follow-up as a confirmed submit; landed or proven dropped: the owner-set lock is free again. Still pending after
   * BACKUP_IN_FLIGHT_ALERT_MS: alerted once per boot (the lock stays: nothing else may change the owners meanwhile).
   */
  async tickBackupInFlight(): Promise<void> {
    for (const acc of Object.values(this.store.state.accounts)) {
      const rec = acc.backupInFlight
      if (!rec) continue
      const out = await this.backupOwnerRelay().settleInFlight(acc.accountKey).catch((e: unknown) => ({ kind: 'pending' as const, why: e instanceof Error ? e.message : String(e) }))
      if (out?.kind === 'landed') {
        console.log(`[backup-owner] ${acc.accountKey.slice(0, 8)} ${shortAddress(rec.safe)} add ${rec.safeTxHash} confirmed later: owners now ${out.owners.length}`)
        this.backupLanded(acc)
      } else if ((out?.kind === 'exhausted' || (out?.kind === 'pending' && Date.now() - Date.parse(rec.at) > BACKUP_IN_FLIGHT_ALERT_MS)) && !this.backupInFlightAlerted.has(acc.accountKey)) {
        this.backupInFlightAlerted.add(acc.accountKey)
        logErr(`[alert] backup-owner ${acc.accountKey.slice(0, 8)}: add ${rec.safeTxHash} (tx ${rec.hash}, relayer nonce ${rec.relayerNonce}) unsettled since ${rec.at}; owner changes held (${out.why})`, undefined)
      }
    }
    // otto/mamoru#508: the same for an add on the account's Safe on Ethereum.
    if (!this.siblingBackup) return
    for (const acc of Object.values(this.store.state.accounts)) {
      const rec = acc.siblingBackupInFlight
      if (!rec) continue
      const out = await this.siblingOwnerRelay().settleInFlight(acc.accountKey).catch((e: unknown) => ({ kind: 'pending' as const, why: e instanceof Error ? e.message : String(e) }))
      if (out?.kind === 'landed') console.log(`[backup-owner] ${acc.accountKey.slice(0, 8)} ${rec.safe} on Ethereum add ${rec.safeTxHash} confirmed later: owners now ${out.owners.length}`)
      else if ((out?.kind === 'exhausted' || (out?.kind === 'pending' && Date.now() - Date.parse(rec.at) > BACKUP_IN_FLIGHT_ALERT_MS)) && !this.backupInFlightAlerted.has(`1:${acc.accountKey}`)) {
        this.backupInFlightAlerted.add(`1:${acc.accountKey}`)
        logErr(`[alert] backup-owner ${acc.accountKey.slice(0, 8)}: add on Ethereum ${rec.safeTxHash} (tx ${rec.hash}, relayer nonce ${rec.relayerNonce}) unsettled since ${rec.at}; owner changes held (${out.why})`, undefined)
      }
    }
  }

  private backupRefusal(e: unknown): never {
    if (e instanceof BackupOwnerRefusal) throw new HttpError(e.status, e.code, e.message, e.txHash)
    throw e
  }

  /**
   * otto/mamoru#508: which Safe of the account a backup request is about. The home on Base (its own proof checked by the
   * relay); the account's design-C Safe on Monad, asked of the Monad operator under its own remote context; or the
   * account's Safe on Ethereum (`chainId: 1` on a Base home), relayed here through BridgeOut. A following Safe only ever
   * adds the home's newest owner so that it ends with the home's set (the relay checks `intendedOwners`).
   */
  private backupTarget(ctx: AccountContext, chainId: unknown): 'home' | 'remote' | 'sibling' {
    if (ctx.remote) {
      if (isV4RemoteSpec(ctx.remote)) throw new HttpError(409, 'BACKUP_NOT_OFFERED_REMOTE', 'add the backup from your account on Base')
      return 'remote'
    }
    if (chainId === undefined || chainId === null || chainId === this.cfg.chainId) return 'home'
    if (chainId === ETHEREUM_CHAIN_ID && this.cfg.chainId === BASE_CHAIN_ID) return 'sibling'
    throw new HttpError(400, 'BAD_REQUEST', 'that network is not one of your Safes')
  }

  /**
   * otto/mamoru#508: why a following Safe cannot take the add now, or null (the relay plans the rest from chain reads).
   * `owners`: the set the add would leave it with (the prepare's intendedOwners, the held prepare's expected set at the
   * submit). It must be the home's set on Base now, read here, never taken from the request: a signer Base does not hold
   * (never added, or removed since) is not added anywhere else.
   */
  private async followGate(acc: AccountState, ctx: AccountContext, target: 'remote' | 'sibling', owners: Address[] | null): Promise<{ code: string; message: string } | null> {
    const moving = this.ownerMoving(acc, 'BACKUP_BUSY')
    if (moving) return moving
    if (target === 'sibling') {
      if (!this.siblingBackup) return { code: 'BACKUP_NOT_OFFERED_SIBLING', message: 'your Safe on Ethereum cannot take a signer through Mamoru yet' }
      if (await this.siblingBackup.busy(acc.accountKey)) return { code: 'BACKUP_BUSY', message: 'your Safe on Ethereum is being updated right now: try again in a few minutes' }
    }
    if (!owners) return null
    const home = target === 'sibling' ? await this.homeOwnersOnChain(acc.ctx) : await this.designCHomeOwners(ctx)
    if (!home) return { code: 'BACKUP_READ_UNAVAILABLE', message: 'your Safe on Base could not be read just now: nothing was changed, try again in a minute' }
    if (!sameOwnerList(home, owners)) return { code: 'BACKUP_ORDER_MISMATCH', message: 'this Safe would not end with the same owners, in the same order, as your Safe on Base: nothing was changed' }
    return null
  }

  /**
   * otto/mamoru#508, on the remote's chain: the owners of a design-C account's home on Base now. The home is the plain
   * Safe of the same keys (a design-C account has no guardian and was not created on V4), read through the home client;
   * null when this operator has none or the read fails (the add is then refused).
   */
  private async designCHomeOwners(ctx: AccountContext): Promise<Address[] | null> {
    const client = this.cfg.homeClient
    if (!client || ctx.guardian) return null
    try {
      const home = counterfactualAddress(accountSetup(ctx.owners as Address[], BigInt(ctx.saltNonce), webAuthnSigner(BigInt(ctx.passkey.x), BigInt(ctx.passkey.y), baseRegistry)), baseRegistry)
      const owners = (await client.readContract({ address: home, abi: safeAbi, functionName: 'getOwners' })) as Address[]
      return owners.length ? owners.map((o) => getAddress(o)) : null
    } catch {
      return null
    }
  }

  /**
   * otto/mamoru#594: a removal on the home of an account with a Safe on another network (or on its way there) must leave
   * the home with two owners: those Safes follow the home's owners but not its recovery file, so one owner and the file
   * on Base would be one owner and nothing on the others, and their removal would be refused (one owner change at a
   * time: the account would be stuck behind it). The relay checks each Safe's own rule; this is the account's.
   */
  private async removalGate(acc: AccountState): Promise<void> {
    if (!this.otherChainSafe(acc)) return
    const home = await this.homeOwnersOnChain(acc.ctx)
    if (!home) throw new HttpError(503, 'BACKUP_READ_UNAVAILABLE', 'your Safe could not be read just now: nothing was prepared, try again in a minute')
    if (home.length < 3) throw new HttpError(409, 'SIGNER_LAST_METHOD', 'your Safes on other networks would keep one way to sign: add another signer first')
  }

  /**
   * otto/mamoru#613 (spec 018 RC-06): the passkey the account was created with is not removed yet, whoever approves. A Safe
   * of the account not created yet has it as an owner by its address, so it would be back there; and on Monad no other
   * passkey can sign (any other needs a proxy, and there is no factory to create it), so that Safe would be left with nobody
   * able to approve. The Worker says the same (removalVerdict); it may be an older one, so it is asked here too. T4 and T5
   * lift it. Without a passkey named (the flag off) the relay's own refusal answers, as before.
   */
  private firstPasskeyGate(live: LiveAccount, owner: unknown): void {
    if (!live.approver || typeof owner !== 'string' || owner.toLowerCase() !== address('SafeWebAuthnSharedSigner', this.cfg.registry).toLowerCase()) return
    throw new HttpError(409, 'SIGNER_FIRST_PASSKEY', 'your first passkey cannot be removed yet: on a network your account has not used so far, your account would still open with it')
  }

  private relayFor(target: 'home' | 'remote' | 'sibling'): BackupOwnerRelay {
    return target === 'sibling' ? this.siblingOwnerRelay() : this.backupOwnerRelay()
  }

  /**
   * otto/mamoru#507: POST backup-owner/prepare. The Worker checked the backup's proof against a nonce it issued and
   * consumed; here the Safe is read and the one transaction a backup needs is built and held. otto/mamoru#508: also the
   * same add on a Safe of the account on another chain (backupTarget), once the home has it.
   */
  async prepareBackupOwner(ctx: AccountContext, body: BackupPrepareBody): Promise<BackupOwnerToSign> {
    this.assertLive()
    const target = this.backupTarget(ctx, body?.chainId)
    const { acc, live } = this.account(ctx, { readOnly: true })
    await this.settleBackupInFlight(acc)
    // otto/mamoru#539: held for the prepare too. A prepare that read the Safe while a submit was between its reads and its
    // send would build on owners about to change, and the Worker would name its backup over the one being sent.
    const release = this.ownerSetLock(ctx.accountKey)
    if (!release) throw new HttpError(409, 'BACKUP_BUSY', 'your account is being updated, try again in a minute')
    try {
      const intended = Array.isArray(body?.intendedOwners) && body.intendedOwners.every((o) => typeof o === 'string' && isAddress(o, { strict: false })) ? (body.intendedOwners as string[]).map((o) => getAddress(o) as Address) : null
      if (target !== 'home' && !intended) throw new HttpError(409, 'BACKUP_HOME_FIRST', 'add the backup on Base first')
      const gate = target === 'home' ? await this.backupGate(acc) : await this.followGate(acc, ctx, target, intended)
      if (gate) throw new HttpError(gate.code === 'BACKUP_READ_UNAVAILABLE' ? 503 : 409, gate.code, gate.message)
      if (target === 'home' && body?.remove !== undefined) {
        this.firstPasskeyGate(live, body.remove)
        await this.removalGate(acc)
      }
      // otto/mamoru#615: what the team's Safe counts for, asked by the relay on whichever Safe this is, is from a read of the last minute.
      if (body?.remove !== undefined) await this.cfg.teamSafe?.fresh()
      return await this.relayFor(target).prepare({ accountKey: ctx.accountKey, safe: live.safe, role: target, webauthn: live.webauthn, approver: live.approver, found: this.foundOn(acc) }, body).catch((e) => this.backupRefusal(e))
    } finally {
      release()
    }
  }

  /** otto/mamoru#507: POST backup-owner. The passkey's signature over the held add; the gate is asked again before the send. */
  async submitBackupOwner(ctx: AccountContext, body: BackupSubmitBody): Promise<BackupOwnerDone> {
    this.assertLive()
    const target = this.backupTarget(ctx, body?.chainId)
    const { acc, live } = this.account(ctx, { readOnly: true })
    await this.settleBackupInFlight(acc)
    // Held from the gate to the confirmed add (or, sent and unconfirmed, until the chain settles it: backupInFlight): a
    // remote registration or a sibling setup cannot start in between.
    const release = this.ownerSetLock(ctx.accountKey)
    if (!release) throw new HttpError(409, 'BACKUP_BUSY', 'your account is being updated, try again in a minute')
    try {
      // otto/mamoru#508: a follower's held add is checked against the home's set on Base once more, right before the send.
      const expected = target === 'home' ? null : this.relayFor(target).expectedOf(ctx.accountKey, body?.prepareId)
      if (target !== 'home' && !expected) throw new HttpError(404, 'PREPARE_NOT_FOUND', 'that approval is not known, tap again')
      const gate = target === 'home' ? await this.backupGate(acc) : await this.followGate(acc, ctx, target, expected)
      if (gate) throw new HttpError(gate.code === 'BACKUP_READ_UNAVAILABLE' ? 503 : 409, gate.code, gate.message)
      if (target === 'home' && body?.namedRemove !== undefined) {
        this.firstPasskeyGate(live, body.namedRemove)
        await this.removalGate(acc)
      }
      if (body?.namedRemove !== undefined) await this.cfg.teamSafe?.fresh()
      // otto/mamoru#508: the home's owners on Base once more, right before the send: a signer removed there since is not sent.
      // Accepted (narrowed, not closed): a removal on Base between this read and the broadcast, by the owner while their
      // own approval is being sent elsewhere (docs/backup-owner-in-flight.md).
      const beforeSend =
        target === 'home'
          ? undefined
          : async (want: Address[]) => {
              const home = target === 'sibling' ? await this.homeOwnersOnChain(acc.ctx) : await this.designCHomeOwners(ctx)
              if (!home) throw new BackupOwnerRefusal(503, 'BACKUP_READ_UNAVAILABLE', 'your Safe on Base could not be read just now: nothing was sent, try again in a minute')
              if (!sameOwnerList(home, want)) throw new BackupOwnerRefusal(409, 'BACKUP_ORDER_MISMATCH', 'your Safe on Base changed: nothing was sent')
            }
      const done = await this.relayFor(target).submit({ accountKey: ctx.accountKey, safe: live.safe, role: target, webauthn: live.webauthn, approver: live.approver, found: this.foundOn(acc), ...(beforeSend ? { beforeSend } : {}) }, body).catch((e) => this.backupRefusal(e))
      console.log(`[backup-owner] ${ctx.accountKey.slice(0, 8)} ${shortAddress(live.safe)} on ${done.chainId} owners now ${done.owners.length}${done.txHash ? ` tx ${done.txHash}` : ''}`)
      if (target === 'home') this.backupLanded(acc)
      return done
    } finally {
      release()
    }
  }

  /**
   * otto/mamoru#512: why this account cannot take the recovery file as guardian through Mamoru now, or null. The guardian
   * is per Safe and per chain, and only the home Safe on Base is relayed yet: an account with a Safe on another network (or
   * on its way there) would keep that Safe without a recovery method, so it is refused, fail closed, until that Safe can
   * take the guardian in the same flow. One owner-side change at a time.
   */
  private guardianGate(acc: AccountState, teamAlone = false, reach?: GuardianReach): { code: string; message: string } | null {
    // A guardian set in the Safe's setup at creation: that is the account's recovery file already. The team's Safe can still join it.
    // With every Safe in reach the chain says what the home holds (the relay), so a file that was removed is replaced (RC-14).
    if (acc.ctx.guardian && !teamAlone && !reach) return { code: 'GUARDIAN_PRESENT', message: 'your account already has a recovery file' }
    const moving = this.ownerMoving(acc, 'GUARDIAN_BUSY')
    if (moving) return moving
    // otto/mamoru#613 (RC-13): the Safes that were read are still the account's, or the answer is about others.
    if (reach) return reach.safes === this.otherSafesKey(acc) ? null : { code: 'GUARDIAN_BUSY', message: 'your account is being updated, try again in a minute' }
    if (this.safeElsewhere(acc)) {
      return { code: 'GUARDIAN_NOT_OFFERED_REMOTE', message: 'a recovery file cannot be set up yet for an account with a Safe on another network' }
    }
    return null
  }

  /** The account has, or is on its way to, a Safe on another network (design C, V4 remote or buckets, Ethereum sibling). */
  private otherChainSafe(acc: AccountState): boolean {
    return !!(acc.remote || acc.oneAuth?.remote || this.siblingStarted?.(acc.accountKey)) || this.remoteSafe(acc)
  }

  /** The same without the Ethereum sibling: the Safe on Monad the engine invests through (design C, or V4's remote), or its buckets. */
  private remoteSafe(acc: AccountState): boolean {
    return !!(acc.remote || acc.oneAuth?.remote || (this.onV4(acc) ? this.v4PolicyOf(acc) : this.enginePolicyOf(acc)).remoteBuckets?.length)
  }

  // ---- otto/mamoru#613 (spec 018 RC-10 to RC-14): the guardians on every Safe of the account -----------------------------

  /** Whether this operator recovers an account on every Safe it has (RECOVERS_EVERY_SAFE). Without it no Safe but the home takes a guardian here. */
  private get everySafe(): boolean {
    return this.cfg.recoversEverySafe ?? RECOVERS_EVERY_SAFE
  }

  /** The account's Safes on Monad by this operator's records: its own there (design C), and the one that follows the home. */
  private monadSafes(acc: AccountState): { role: 'remote' | 'v4-remote'; safe: Address; ctx: AccountContext | null }[] {
    const own = this.designC(acc)
    const v4 = acc.oneAuth?.remote
    return [
      ...(own ? [{ role: 'remote' as const, safe: getAddress(own.address) as Address, ctx: this.remoteContext(acc, own) }] : []),
      // One that cannot be named to its operator now is listed as not read, never left out.
      ...(v4 ? [{ role: 'v4-remote' as const, safe: getAddress(v4.address) as Address, ctx: this.v4RemoteToRead(acc) }] : []),
    ]
  }

  /** By our records the account has a Safe besides its home, or anything of ours was ever sent to its address on Ethereum. */
  private safeElsewhere(acc: AccountState): boolean {
    return this.otherChainSafe(acc) || this.siblingKnown(acc)
  }

  private siblingKnown(acc: AccountState): boolean {
    return !!this.siblingStarted?.(acc.accountKey) || !!this.siblingBackup?.sentFor(acc.accountKey)
  }

  /** Which other Safes the account has now, as one text: a set-up that was judged for these is not sent for others. */
  private otherSafesKey(acc: AccountState): string {
    return [acc.remote?.address, acc.oneAuth?.remote?.address, this.siblingKnown(acc) ? 'sibling' : undefined, acc.oneAuth?.ownerMove ? 'moving' : undefined].map((x) => x?.toLowerCase() ?? '-').join()
  }

  /**
   * RC-14: this Safe has had this file: it was made with it (the one on Ethereum repeats the home's set-up), it was seen there, or its
   * set-up was sent and the Safe is past the nonce of that. `nonce`: the Safe's now; without it, one that was sent may have.
   */
  private readonly hadFile = (acc: AccountState, chainId: number, safe: string) => (file: string, nonce?: bigint): boolean => {
    const same = (a: string | undefined, b: string) => a?.toLowerCase() === b.toLowerCase()
    const was = (f: { sent?: string }) => f.sent === undefined || nonce === undefined || nonce > BigInt(f.sent)
    return (!acc.ctx.remote && same(acc.ctx.guardian, file) && same(acc.ctx.address, safe)) || !!acc.filesHad?.some((f) => f.chainId === chainId && same(f.safe, safe) && same(f.address, file) && was(f))
  }

  /** RC-14: it was the account's file on one of its Safes, whether it is on any now. */
  private wasFile(acc: AccountState, guardian: string): boolean {
    return [acc.ctx.guardian, ...(acc.filesHad ?? []).filter((f) => !f.found).map((f) => f.address)].some((f) => f?.toLowerCase() === guardian.toLowerCase())
  }

  /**
   * RC-14: the files that `there` says are on a Safe of the account are on its list from now on; of a `whole` read, the ones that are not
   * there any more are marked, and with the recovery module `off` those that are listed too: they can do nothing there. The team's Safe
   * is no file. Answers whether anything changed, for the caller to write.
   */
  private noteFiles(acc: AccountState, chainId: number, safe: string, there: readonly string[], { whole = false, off = false }: { whole?: boolean; off?: boolean } = {}): boolean {
    const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()
    const found = this.foundOn(acc)
    const was = acc.filesHad ?? []
    const here = (f: { chainId: number; safe: string }) => f.chainId === chainId && same(f.safe, safe)
    let now = was
    for (const g of there) {
      if (this.isTeam(g) || acc.teamGuardians?.includes(g.toLowerCase())) continue
      const unknown = found(g) && !this.wasFile(acc, g)
      const file = { address: getAddress(g), chainId, safe: getAddress(safe), ...(unknown ? { found: true as const } : {}), ...(off ? { gone: true as const } : {}) }
      const at = now.find((f) => here(f) && same(f.address, g))
      if (!at) now = [...now, file]
      else if (!!at.gone !== off || at.sent !== undefined || (at.found && !unknown)) now = now.map((f) => (f === at ? file : f))
    }
    // One that was only sent is not known to have been there: its nonce says it (hadFile).
    if (whole) now = now.map((f) => (here(f) && !f.gone && f.sent === undefined && !there.some((g) => same(g, f.address)) ? { ...f, gone: true as const } : f))
    if (now.length === was.length && now.every((f, i) => f === was[i])) return false
    acc.filesHad = now
    return true
  }

  /**
   * RC-14: a set-up of this file is about to be sent, with this nonce of the Safe. From when the Safe is past it the file has been there,
   * whatever became of the send and whoever reads it; until then it never was, and it can be sent again. What the list has already stays.
   */
  private noteSent(acc: AccountState, chainId: number, safe: string, file: string, nonce: bigint | string): void {
    const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()
    if (this.isTeam(file) || acc.filesHad?.some((f) => f.chainId === chainId && same(f.safe, safe) && same(f.address, file))) return
    acc.filesHad = [...(acc.filesHad ?? []), { address: getAddress(file), chainId, safe: getAddress(safe), sent: nonce.toString() }]
  }

  /**
   * RC-14: what this operator already records of files that were on a Safe, or were sent to one, on the list once: it was not kept before.
   * An ended recovery (`guardianRecoveryEnded`) names no guardian. A record that cannot be read stops nothing but itself.
   */
  private noteRecordedFiles(): void {
    const changed: string[] = []
    for (const acc of Object.values(this.store.state.accounts)) {
      const was = acc.filesHad
      try {
        const g = acc.guardian
        if (g?.pending) this.noteSent(acc, this.cfg.chainId, acc.ctx.address, g.address, g.pending.nonce)
        else if (g) this.noteFiles(acc, this.cfg.chainId, acc.ctx.address, [g.address])
        for (const r of [acc.guardianRecovery, acc.guardianRecoveryDone]) if (r) this.noteFiles(acc, r.chainId, r.safe, [r.guardian])
      } catch (e) {
        logErr(`[alert] the recovery files on record of ${acc.accountKey?.slice(0, 8)} are not on its list:`, e)
      }
      if (acc.filesHad !== was) changed.push(acc.accountKey)
    }
    if (!changed.length) return
    try {
      this.store.save()
    } catch (e) {
      // The next boot lists them again from the same records, and until then nothing of these accounts is sent without it.
      for (const k of changed) this.recordUnsaved.add(k)
      logErr('[alert]', `the recovery files on record are not on their list on disk yet: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`)
    }
  }

  /**
   * RC-14: a file that was on one of these Safes and has no power there now goes on none again. It may have signed a recovery there that
   * anybody who has it can send once the file is a guardian again, and no read can show that it did not. That it is still there is not
   * left to one provider. Nothing is read for a file that is not on the list, nor for one whose set-up was only sent, with the same nonce
   * that this approval spends (`spends`, on the first of these Safes): the Safe itself runs it only if that one never did.
   */
  private async refuseLeftFile(acc: AccountState, file: unknown, on: readonly ('home' | 'sibling')[], spends?: bigint): Promise<void> {
    if (typeof file !== 'string' || !isAddress(file, { strict: false })) return
    for (const [i, target] of on.entries()) {
      const had = this.hadFile(acc, target === 'home' ? this.cfg.chainId : ETHEREUM_CHAIN_ID, acc.ctx.address)
      if (!had(file, i === 0 ? spends : undefined)) continue
      const r = await this.guardiansConfirmed(acc, target)
      if (r.kind === 'safe' && !inPower(r).some((g) => isAddressEqual(g, file as Address)) && had(file, r.nonce)) throw new HttpError(409, 'GUARDIAN_FILE_USED', 'this recovery file was taken off your account: make a new file')
    }
  }

  /** What the home or the Safe on Ethereum holds now, by two independent providers: a 503 when they do not say the same. */
  private async guardiansConfirmed(acc: AccountState, target: 'home' | 'sibling'): Promise<Awaited<ReturnType<typeof guardiansNow>>> {
    const [chainId, registry, net] = target === 'home' ? [this.cfg.chainId, this.cfg.registry, { client: this.client, witnesses: this.cfg.recoveryWitnesses ?? [] }] : [ETHEREUM_CHAIN_ID, ethereumRegistry, this.siblingPort()]
    try {
      return await guardiansNow(net, getAddress(acc.ctx.address) as Address, registry ?? baseRegistry, { after: acc.guardiansChangedAt?.[chainId], scrub: (t) => this.trustedText(t) })
    } catch (e) {
      logErr(`[guardian] ${acc.accountKey.slice(0, 8)} nothing prepared or sent, chain ${chainId}:`, e)
      throw new HttpError(503, 'GUARDIAN_READ_UNAVAILABLE', `your Safe on ${target === 'home' ? 'Base' : 'Ethereum'} could not be read well enough just now: nothing was sent, try again in a minute`)
    }
  }

  private siblingPort(): { client: PublicClient; witnesses: RecoveryWitnesses } & Pick<SiblingBackupPort, 'relayer' | 'send'> {
    const port = this.siblingBackup
    if (!port) throw new HttpError(409, 'GUARDIAN_NOT_OFFERED_REMOTE', 'your Safe on Ethereum cannot be reached through Mamoru right now')
    return { client: port.client, witnesses: port.witnesses(), relayer: port.relayer, send: port.send }
  }

  /**
   * RC-10: the account's Safes, by this operator's records, and what each holds on its chain now: the home and the one on
   * Ethereum read here, those on Monad by their operator. A Safe at the account's address on Ethereum that no record of ours
   * names is listed as not ours. `recovers`: this operator and every one asked recover an account on all its Safes, and each takes its
   * approvals through Mamoru: one on Monad does not yet. Reads on three chains: only for a person who looks at it or approves.
   */
  async guardianSafes(ctx: AccountContext): Promise<AccountGuardiansJson & { recovers: boolean }> {
    if (ctx.remote) throw new HttpError(409, 'GUARDIAN_NOT_OFFERED_REMOTE', 'ask from your account on Base')
    const { acc, live } = this.account(ctx, { readOnly: true })
    // Its file is the one that was shown to be the account's. A key only found there is somebody's, and is listed as such.
    const mine = (this.fileOf(acc) ?? null) as Address | null
    const offered = this.cfg.teamSafe?.offered(this.teamFor(acc)) ?? null
    const read = await this.guardianRelay().look(live.safe)
    const has = read.kind === 'safe' ? inPower(read) : []
    const homeTeam = teamOf(this.cfg.teamSafe?.safes, has) ?? offered
    const all = async (named: Address | null) => {
      const at = { file: named, team: homeTeam?.address ?? null }
      const [home, others] = await Promise.all([this.guardianRelay().safeNow(live.safe, { role: 'home', known: true, ...at, had: this.hadFile(acc, this.cfg.chainId, live.safe) }, read), this.guardianSafesElsewhere(acc, at)])
      return { safes: [home, ...others.safes], recovers: others.recovers }
    }
    let now = await all(mine)
    let removing = read.kind === 'safe' ? this.leavingFile(acc, has, now.safes) : null
    // One the home does not hold now is still the file of the others: it is gone when no Safe has it (RC-14).
    let file = mine
    if (removing && !(mine && (isAddressEqual(mine, removing) || has.some((g) => isAddressEqual(g, mine))))) {
      now = await all((file = removing))
      removing = this.leavingFile(acc, has, now.safes)
    }
    const { safes, recovers } = now
    const seen = safes.filter((s) => s.known && s.state === 'deployed').map((s) => this.noteFiles(acc, s.chainId, s.safe, s.guardians.map((g) => g.address), { whole: true, off: !s.module }))
    if (seen.some(Boolean)) this.saveRecord(acc)
    // The team's Safe is on another one alone: taken off the home first, or set up there by nobody we know.
    const there = safes.flatMap((s) => (s.known ? s.guardians.filter((g) => g.kind === 'team') : []))[0]
    const team = homeTeam ?? teamSafeAt(this.cfg.teamSafe?.safes, there?.address ?? '') ?? null
    const on = teamOf(this.cfg.teamSafe?.safes, safes.flatMap((s) => (s.known ? s.guardians.map((g) => g.address) : [])))
    const account = accountGuardians(safes, { file, team: team?.address ?? null, teamOffered: !!offered && !on, teamKeys: team ? teamKeys(team) : null, teamCounts: !!team && !!this.cfg.teamSafe?.counts(team.address), createdWith: (acc.ctx.guardian ?? null) as Address | null, removing, waitSeconds: setUpWaitSeconds(this.cfg.registry) })
    return { ...account, recovers: this.everySafe && recovers && !this.remoteSafe(acc) }
  }

  /** RC-14: a file of the account that its home, as just read, does not hold, and that another of its Safes holds, or may: that one could not be read, and had it. */
  private leavingFile(acc: AccountState, home: readonly Address[], safes: readonly AccountSafeJson[]): Address | null {
    const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()
    const files = [acc.ctx.remote ? undefined : acc.ctx.guardian, ...(acc.filesHad ?? []).filter((f) => !f.found).map((f) => f.address)]
    const may = (s: AccountSafeJson, file: string) =>
      s.state === 'not-read' ? this.hadFile(acc, s.chainId, s.safe)(file) && !acc.filesHad?.some((f) => f.gone && f.chainId === s.chainId && same(f.safe, s.safe) && same(f.address, file)) : !!s.module && s.guardians.some((g) => same(g.address, file))
    const file = files.find((f) => f && !home.some((g) => same(g, f)) && safes.some((s) => s.known && s.role !== 'home' && may(s, f)))
    return file ? (getAddress(file) as Address) : null
  }

  private async guardianSafesElsewhere(acc: AccountState, at: { file: Address | null; team: Address | null }): Promise<{ safes: AccountSafeJson[]; recovers: boolean }> {
    const safe = getAddress(acc.ctx.address) as Address
    const sibling = async (): Promise<AccountSafeJson | null> => {
      const port = this.siblingBackup
      const known = this.siblingKnown(acc)
      if (!port) return known ? accountSafe({ chainId: ETHEREUM_CHAIN_ID, safe, role: 'sibling', known, read: { kind: 'unread', error: 'no Ethereum here' }, waitSeconds: null, names: at, passkeys: null }) : null
      const now = await this.siblingGuardianRelay().safeNow(safe, { role: 'sibling', known, ...at, had: this.hadFile(acc, ETHEREUM_CHAIN_ID, safe) })
      return known || now.state === 'deployed' ? now : null
    }
    const monad = this.monadSafes(acc).map(async ({ role, safe: there, ctx }) => {
      const answer = await ((ctx && this.cfg.remotePeers?.[BRIDGE_MONAD_CHAIN_ID]?.guardianSafe?.(ctx, { role, ...at })) || Promise.resolve(null)).catch((e: unknown) => (logErr(`[guardian] ${acc.accountKey.slice(0, 8)} the Safe on Monad was not read:`, e), null))
      if (answer && answer.safe.chainId === BRIDGE_MONAD_CHAIN_ID && isAddressEqual(answer.safe.safe, there) && answer.safe.role === role) return { ...answer, safe: { ...answer.safe, known: true, /** Not said by an operator of before. */ ends: answer.safe.ends ?? null } }
      return { recovers: false, safe: accountSafe({ chainId: BRIDGE_MONAD_CHAIN_ID, safe: there, role, known: true, read: { kind: 'unread', error: 'not answered' }, waitSeconds: null, names: at, passkeys: null }) }
    })
    const [eth, ...rest] = await Promise.all([sibling(), ...monad])
    // What goes from the home to Ethereum is confirmed by two providers of each: with fewer it could never be sent.
    const cannot = eth?.known && (witnessProblem(this.cfg.recoveryWitnesses ?? []) ?? (this.siblingBackup ? witnessProblem(this.siblingBackup.witnesses()) : null))
    if (cannot && this.everySafe) logErr(`[guardian] ${acc.accountKey.slice(0, 8)} the recovery of its Safe on Ethereum is not offered:`, cannot)
    return { safes: [...(eth ? [eth] : []), ...rest.map((r) => r!.safe)], recovers: !cannot && rest.every((r) => r!.recovers) }
  }

  /** The home's operator asks (RemotePeer.guardianSafe): what the account's Safe on this chain holds, against the file its home has. */
  async guardianSafeHere(ctx: AccountContext, body: { role?: unknown; file?: unknown; team?: unknown } | null): Promise<{ safe: AccountSafeJson; recovers: boolean }> {
    const role = body?.role === 'v4-remote' ? 'v4-remote' : body?.role === 'remote' ? 'remote' : null
    if (!ctx.remote || !role || isV4RemoteSpec(ctx.remote) !== (role === 'v4-remote')) throw new HttpError(400, 'BAD_REQUEST', 'not a Safe of this network')
    const said = (v: unknown) => (typeof v === 'string' && isAddress(v, { strict: false }) ? (getAddress(v) as Address) : null)
    const file = said(body?.file)
    // The team's is one of this operator's own configuration, or it is a guardian like any other here.
    const team = teamSafeAt(this.cfg.teamSafe?.safes, said(body?.team) ?? '')?.address ?? null
    const { acc, live } = this.account(ctx, { readOnly: true })
    const safe = await this.guardianRelay().safeNow(live.safe, { role, known: true, file, team, had: this.hadFile(acc, this.cfg.chainId, live.safe) })
    // What its passkey signed already goes on with its creation, so it is said like what is on a Safe, whichever file it is.
    const kept = role === 'v4-remote' && safe.state === 'not-deployed' ? (this.keptRemoteGuardian(live.safe)?.guardian ?? null) : null
    if (!kept) return { safe, recovers: this.everySafe }
    const is = (a: Address | null) => !!a && isAddressEqual(a, getAddress(kept) as Address)
    return { safe: { ...safe, guardians: [{ address: getAddress(kept) as Address, kind: is(file) ? 'file' : is(team) ? 'team' : 'other' }], ...(is(file) ? { signed: true as const } : {}) }, recovers: this.everySafe }
  }

  /**
   * RC-13: whether the home of an account with other Safes may take what is asked for: every operator involved recovers on all of
   * them, and on each a recovery can end and nothing stops the same set-up there, so nothing is left on part of the account by us.
   * Undefined: not offered, or no other Safe is recovered here. Nothing is read for an account that has no other.
   */
  private async guardianReach(acc: AccountState, asked: { file?: unknown; team?: Address | null; own?: boolean }): Promise<GuardianReach | undefined> {
    if (!this.everySafe) return undefined
    const key = this.otherSafesKey(acc)
    if (!this.safeElsewhere(acc)) return { safes: key }
    // Nothing on Monad takes an approval of this through Mamoru yet, and a Safe of the owner's own never goes from the home to the others.
    if (this.remoteSafe(acc) || asked.own) return undefined
    const file = typeof asked.file === 'string' && isAddress(asked.file, { strict: false }) ? asked.file : this.fileOf(acc)
    const { safes, recovers } = await this.guardianSafesElsewhere(acc, { file: file ? (getAddress(file) as Address) : null, team: asked.team ?? teamOf(this.cfg.teamSafe?.safes, (acc.teamGuardians ?? []) as Address[])?.address ?? null })
    const known = safes.filter((s) => s.known)
    if (!recovers || known.some((s) => s.blocked?.code === 'NO_PASSKEY_SIGNER')) return undefined
    if (known.some((s) => s.ends === null)) throw new HttpError(503, 'GUARDIAN_READ_UNAVAILABLE', 'your account on another network could not be read just now: nothing was prepared, try again in a minute')
    const stops = known.find((s) => !s.ends || (s.blocked && s.blocked.code !== 'NOT_CREATED'))
    if (stops) throw new HttpError(409, stops.blocked?.code === 'FILE_USED' ? 'GUARDIAN_FILE_USED' : 'GUARDIAN_BLOCKED', `${stops.network}: ${stops.blocked?.message ?? 'nothing can be set up there'}`)
    return { safes: key }
  }

  /** Which Safe of the account a guardian request is about. One on Monad is not relayed yet, from either operator. */
  private guardianTarget(ctx: AccountContext, chainId: unknown): 'home' | 'sibling' {
    if (ctx.remote) throw new HttpError(409, 'GUARDIAN_NOT_OFFERED_REMOTE', 'do this from your account on Base')
    if (chainId === undefined || chainId === null || chainId === this.cfg.chainId) return 'home'
    if (chainId !== ETHEREUM_CHAIN_ID || this.cfg.chainId !== BASE_CHAIN_ID) throw new HttpError(400, 'BAD_REQUEST', 'that network is not one of your Safes')
    if (!this.everySafe || !this.siblingBackup) throw new HttpError(409, 'GUARDIAN_NOT_OFFERED_REMOTE', 'this network does not take the recovery file through Mamoru yet')
    return 'sibling'
  }

  private siblingGuardianRelay(): GuardianRelay {
    const port = this.siblingPort()
    this.siblingGuardianHeld ??= new GuardianRelay({
      chainId: ETHEREUM_CHAIN_ID,
      registry: ethereumRegistry,
      client: port.client,
      relayer: port.relayer,
      send: (tx, onSigned, turn) => port.send(tx, (hash) => onSigned?.(hash), GUARDIAN_CHANGE_GAS, turn),
      sleep: this.pause,
      ...(this.cfg.teamSafe ? { team: this.cfg.teamSafe } : {}),
    })
    return this.siblingGuardianHeld
  }

  /**
   * RC-11, RC-12: what the account's Safe on Ethereum takes from its home, as two independent providers show it now: the recovery file on record
   * and the team's Safe this account can be offered. A guardian nobody has shown to be the account's goes nowhere, and neither does
   * anything beside one.
   */
  private async homeGuardians(acc: AccountState, read?: Exclude<GuardianRead, { kind: 'unread' }>): Promise<HomeGuardians> {
    const r = read ?? (await this.guardiansConfirmed(acc, 'home'))
    if (r.kind === 'none' || !r.guardians.length) throw new HttpError(409, 'GUARDIAN_HOME_FIRST', 'set it up on Base first')
    if (r.requests.length) throw new HttpError(409, 'RECOVERY_PENDING', 'a recovery is waiting on your account on Base: cancel it first')
    if (!r.moduleEnabled || r.recoveryModulesOn.length !== 1 || r.guardianThreshold !== 1n) throw new HttpError(409, 'GUARDIAN_BLOCKED', 'the recovery of your account on Base is not as Mamoru leaves it: nothing was prepared')
    const keys = r.guardians.filter((g) => !this.isTeam(g))
    const file = (this.fileOf(acc) ?? null) as Address | null
    if (keys.length > 1 || (keys.length && !(file && isAddressEqual(keys[0]!, file)))) throw new HttpError(409, 'GUARDIAN_BLOCKED', 'your account on Base has a recovery method that Mamoru does not know: remove it first')
    // One of the team that is not offered any more stays where it is.
    const offered = this.teamFor(acc)
    const team = offered && r.guardians.some((g) => isAddressEqual(g, offered.address)) ? offered.address : null
    if (!keys.length && !team) throw new HttpError(409, 'TEAM_NOT_OFFERED', NOT_OFFERED)
    return { file: keys.length ? file : null, team }
  }

  /**
   * RC-13: what leaves the account's Safe on Ethereum with the guardians its home has, read on both now. It goes in the
   * transaction that sets that Safe up, so no money passes through a Safe without them. Null: nothing to add. Asked at the
   * prepare, and again under the owner-set lock before each send. What the home has goes by two independent providers. `made`:
   * that Safe is there already. `nonce`: the one of it that the set-up spends.
   */
  async siblingGuardians({ accountKey }: { accountKey: string }, { made, nonce }: { made: boolean; nonce: bigint }): Promise<GuardianFollow | null> {
    // Until every operator recovers every Safe a set-up adds none and takes none off.
    if (!this.everySafe) return this.siblingMayStart({ accountKey }, made).then(() => null)
    const acc = this.store.state.accounts[accountKey]
    if (!acc || !this.siblingInScope(acc.ctx)) throw new HttpError(404, 'SIBLING_NOT_OFFERED', 'Mamoru on Ethereum is not available for this account yet')
    const tag = `${acc.accountKey.slice(0, 8)} ${acc.ctx.address}`
    const unread = () => new HttpError(503, 'SIBLING_UNAVAILABLE', 'your recovery method could not be read just now, try again in a minute')
    const refused = (e: unknown): never => {
      const known = e instanceof HttpError || e instanceof BackupOwnerRefusal
      if (known && e.status !== 503) return notOffered(e.message)
      throw known ? unread() : e
    }
    const notOffered = (why: string): never => {
      logErr(`[guardian] ${tag}: no set-up on Ethereum, which would not have the guardians of its home:`, why)
      throw new HttpError(404, 'SIBLING_NOT_OFFERED', 'Mamoru on Ethereum is not available for this account yet')
    }
    const created = (acc.ctx.guardian ?? null) as Address | null
    const home = await this.guardiansConfirmed(acc, 'home')
      .then((r) => this.homeKnown(acc, r))
      .catch(refused)
    // The guardians of one module are read: what a second one holds is not known, so nothing goes by it.
    if (home === 'two-modules') return notOffered('two recovery modules are on at home')
    // Nothing goes by it, so that Safe is not asked.
    if (home === 'not-read') throw unread()
    // The file that Safe would be left with: a home that is not made yet has the one of the creation.
    let file = home === 'not-made' ? created : null
    if (typeof home === 'object' && home.guardians.length) {
      const goes = await this.homeGuardians(acc, home).catch(refused)
      if (home.guardians.some((g) => ![goes.file, goes.team].some((x) => x && isAddressEqual(x, g)))) return notOffered("the team's Safe there is not offered any more")
      file = goes.file
    }
    await this.refuseLeftFile(acc, file, ['sibling'], nonce).catch(refused)
    return this.siblingGuardianRelay()
      .follow(getAddress(acc.ctx.address) as Address, { made, home, created })
      .catch(refused)
  }

  /**
   * The home as two providers just read it, for a Safe that follows it. It is not read while what they show can be from before something
   * this operator knows: a file of the creation that left it, or that may have (RC-14, noteCreationFile), or a guardian on record that is
   * not there, whose set-up is on its way.
   */
  private homeKnown(acc: AccountState, r: Exclude<GuardianRead, { kind: 'unread' }>): Extract<GuardianRead, { kind: 'safe' }> | 'not-made' | 'not-read' | 'two-modules' {
    const recorded = acc.guardian?.address
    if (r.kind === 'none') return recorded || creationFileOff(acc) ? 'not-read' : 'not-made'
    // A file of the creation that was taken off elsewhere left no mark. This read leaves it.
    if (acc.ctx.guardian && !acc.creationFileLeft) this.noteCreationFile(acc, r)
    if (r.recoveryModulesOn.length > 1) return 'two-modules'
    return acc.creationFileUnsure || (recorded && !r.guardians.some((g) => isAddressEqual(g, recorded as Address))) ? 'not-read' : r
  }

  /** RC-14: that set-up is about to be sent with this change and this nonce of that Safe: its files are on the list, on disk, or nothing is sent. */
  siblingGuardiansSent(accountKey: string, change: GuardianFollow, nonce: bigint): void {
    const acc = this.store.state.accounts[accountKey]
    if (!acc) throw new Error('the account of this set-up is not known here')
    this.keep(acc, () => {
      const was = acc.filesHad
      // The one it takes off is there until then.
      this.noteFiles(acc, ETHEREUM_CHAIN_ID, acc.ctx.address, change.drop.map((d) => d.guardian))
      for (const g of change.add) this.noteSent(acc, ETHEREUM_CHAIN_ID, acc.ctx.address, g, nonce)
      return acc.filesHad !== was
    })
  }

  /**
   * RC-14: the set-up of the Safe on Ethereum ran with this change, in `block` where it is known: that Safe has had the files it put there, and
   * the one it took off left. It throws where that cannot be kept, and is told again: whoever keeps the set-up says it is done only after.
   */
  siblingGuardiansSet(accountKey: string, change: GuardianFollow, block: number): void {
    const acc = this.store.state.accounts[accountKey]
    if (!acc) return
    this.keep(acc, () => {
      const [had, at] = [acc.filesHad, acc.guardiansChangedAt?.[ETHEREUM_CHAIN_ID] ?? 0]
      this.noteFiles(acc, ETHEREUM_CHAIN_ID, acc.ctx.address, change.add)
      this.noteFiles(acc, ETHEREUM_CHAIN_ID, acc.ctx.address, change.drop.map((d) => d.guardian), { off: true })
      if (block > at) acc.guardiansChangedAt = { ...acc.guardiansChangedAt, [ETHEREUM_CHAIN_ID]: block }
      return acc.filesHad !== had || block > at
    })
  }

  /** What stops a change of the guardians on Ethereum that this process knows without reading anything, or null. */
  private guardianFollowStop(acc: AccountState): { code: string; message: string } | null {
    const moving = this.ownerMoving(acc, 'GUARDIAN_BUSY')
    if (moving) return moving
    const today = acc.ethereumGuardianSends
    if (today?.day === new Date().toISOString().slice(0, 10) && today.sent >= ETHEREUM_GUARDIAN_SENDS_A_DAY) return { code: 'GUARDIAN_BUSY', message: 'your recovery on Ethereum was changed twice today already: go on tomorrow' }
    return null
  }

  /** Why the account's Safe on Ethereum cannot change its guardians now, or null. `removes`: the one that is taken off. */
  private async guardianFollowGate(acc: AccountState, removes?: unknown): Promise<{ code: string; message: string } | null> {
    if (!this.siblingKnown(acc)) return { code: 'GUARDIAN_NOT_OFFERED_REMOTE', message: 'your account has no Safe on Ethereum that Mamoru knows of' }
    if (this.remoteSafe(acc) && !this.canAlwaysGo(acc, removes)) return { code: 'GUARDIAN_NOT_OFFERED_REMOTE', message: 'the recovery file cannot be changed yet on an account with a Safe on Monad' }
    const stop = this.guardianFollowStop(acc)
    if (stop) return stop
    return (await this.siblingBackup!.busy(acc.accountKey)) ? { code: 'GUARDIAN_BUSY', message: 'your Safe on Ethereum is being updated right now: try again in a few minutes' } : null
  }

  /** RC-11, RC-12: the home's guardians on the account's Safe on Ethereum; the request names the network and nothing else. */
  private async prepareGuardianFollow(acc: AccountState, live: LiveAccount): Promise<GuardianToSign> {
    const gate = await this.guardianFollowGate(acc)
    if (gate) throw new HttpError(409, gate.code, gate.message)
    const home = await this.homeGuardians(acc)
    const p = await this.siblingGuardianRelay().prepareFollow(this.following(acc, live, home), home).catch((e) => this.backupRefusal(e))
    await this.refuseLeftFile(acc, home.file, ['sibling'], BigInt(p.tx.nonce))
    return p
  }

  /** The account as the relay of a Safe that follows the home takes it. */
  private following(acc: AccountState, live: LiveAccount, home: HomeGuardians): GuardianAccount {
    const team = home.team ? this.teamFor(acc) : null
    if (home.team && !team) throw new HttpError(409, 'TEAM_NOT_OFFERED', NOT_OFFERED)
    return { accountKey: acc.accountKey, safe: live.safe, webauthn: live.webauthn, approver: live.approver, ...(home.file ? { file: home.file } : {}), ...(team ? { team } : {}) }
  }

  /**
   * The account as a removal takes it. A guardian nobody knows is no way back; the file that is being taken off every Safe is still
   * one of those that hold it (RC-14).
   */
  private removing(acc: AccountState, live: LiveAccount, target: 'home' | 'sibling'): GuardianAccount {
    const found = this.foundOn(acc)
    return { accountKey: acc.accountKey, safe: live.safe, webauthn: live.webauthn, approver: live.approver, found: (g: string) => found(g) && !(target === 'sibling' && this.wasFile(acc, g)) }
  }

  private guardianRelay(): GuardianRelay {
    this.guardianRelayHeld ??= new GuardianRelay({
      chainId: this.cfg.chainId,
      registry: this.cfg.registry,
      client: this.client,
      relayer: () => this.relayer.address,
      send: (tx, onSigned, turn) => this.sendSigners(tx, onSigned, turn),
      sleep: this.pause,
      ...(this.cfg.teamSafe ? { team: this.cfg.teamSafe } : {}),
    })
    return this.guardianRelayHeld
  }

  /** otto/mamoru#615: a Safe of the team, offered now or before. */
  private isTeam(a: string): boolean {
    return !!teamSafeAt(this.cfg.teamSafe?.safes, a)
  }

  /** The account's recovery file: the one set at creation while it never left the Safe, or the one that signed at Mamoru for the recorded setup. Never a key that was only found there. */
  private fileOf(acc: AccountState): string | undefined {
    if (acc.ctx.guardian && !acc.creationFileLeft) return acc.ctx.guardian
    return acc.guardian?.proof?.kind === 'file' ? acc.guardian.address : undefined
  }

  /** A guardian nobody has shown Mamoru whose it is: neither the account's file, nor one that signed at Mamoru, nor a Safe of the team. */
  private foundOn(acc: AccountState): (guardian: string) => boolean {
    const known = [this.fileOf(acc), acc.guardian?.proof ? acc.guardian.address : undefined]
    return (g) => !this.isTeam(g) && !known.some((k) => k && isAddressEqual(k as Address, g as Address))
  }

  /**
   * The account as its guardian relay takes it, which looks for its file on the Safe itself. The team's Safe is the one this account
   * can be offered by the settings this operator pulled, whatever the app says of it: `team_guardian` turns the option on for it, and
   * `team_safe_trial` names the accounts of beta that get the one of the trial.
   */
  private guardianAccount(acc: AccountState, live: { safe: Address; webauthn: { x: bigint; y: bigint }; approver?: { x: bigint; y: bigint } }): GuardianAccount {
    const file = this.fileOf(acc)
    const team = this.teamFor(acc)
    return { accountKey: acc.accountKey, safe: live.safe, webauthn: live.webauthn, approver: live.approver, found: this.foundOn(acc), ...(file ? { file: file as Address } : {}), ...(team ? { team } : {}) }
  }

  /** otto/mamoru#615: the team's Safe this account can take by the settings of this moment, their age included. */
  private teamFor(acc: AccountState): TeamSafe | null {
    if (!this.inScope(acc, 'team_guardian')) return null
    return teamSafeFor(this.cfg.teamSafe?.safes, { beta: this.isBeta(acc), named: this.cfg.opsSettingsFresh?.() === true && this.inScope(acc, 'team_safe_trial') })
  }

  /** An account of beta, by the last pull of the settings. One this operator cannot place (no pull yet) is not. */
  private isBeta(acc: Pick<AccountState, 'accountKey'>): boolean {
    return (this.cfg.opsBetaAccounts?.() ?? []).includes(acc.accountKey.toLowerCase().split('@')[0]!)
  }

  /**
   * The record follows the home's Safe as just read. It names the guardian Mamoru set up while that one is there, else one found
   * there, a key before the team's Safe. Any record keeps a Safe on another network from being set up without a recovery
   * method. One set at creation is in that Safe's own setup, so of such an account only the team's Safe is recorded, which is not;
   * and one that already has Safes elsewhere keeps them running. Answers whether anything of it changed, for the caller to write.
   */
  private recordGuardian(acc: AccountState, status: Extract<GuardianStatusJson, { state: 'deployed' }>): boolean {
    const at = inPower(status)
    const created = acc.ctx.guardian
    // A home holds its creation file from its first block. Once it is gone, a key there again is one that was found. Taking it off is
    // an owner's transaction, and every module has to have said what it holds.
    const said = status.modulesNotRead === undefined && BigInt(status.nonce) > 0n
    const off = !!created && said && !acc.ctx.remote && !acc.creationFileLeft && !at.some((g) => isAddressEqual(g as Address, created as Address))
    // With a second recovery module on it may be on that one (noteCreationFile). This is the word of one node, so it takes no doubt away.
    const left = off && (status.moduleProblem?.several ? this.doubtCreationFile(acc, BigInt(status.nonce)) : this.creationFileGone(acc))
    const on = created && !(this.everySafe && acc.creationFileLeft) ? at.filter((g) => this.isTeam(g)) : at
    const rec = acc.guardian
    // One that signed at Mamoru is recorded on any account, also on one created with another file.
    const there = !!rec && (rec.proof ? at : on).some((g) => isAddressEqual(g as Address, rec.address as Address))
    // The Safe is not past the recorded setup: it can still land, or this read is from before it did. Nothing else that is there takes its place.
    const setup = rec?.pending ?? rec?.proof
    if (rec && !there && setup && BigInt(status.nonce) <= BigInt(setup.nonce)) return left
    const found = on.find((g) => !this.isTeam(g)) ?? on[0]
    if (rec && there) {
      if (!rec.pending) return left
      acc.guardian = { address: rec.address, at: new Date().toISOString(), ...(rec.proof ? { proof: rec.proof } : {}) }
    } else if (found) {
      if (!rec && !this.everySafe && this.otherChainSafe(acc)) return left
      acc.guardian = { address: getAddress(found), at: new Date().toISOString() }
    } else if (rec && (rec.pending || created)) {
      // The Safe spent that nonce on something else and holds no guardian: the setup can never land. Or the team's was removed.
      delete acc.guardian
    } else if (rec?.proof) {
      // Gone from the Safe: if a key is there again, it is one that was found.
      acc.guardian = { address: rec.address, at: rec.at }
    } else return left
    return true
  }

  /** Which of the home's guardians are the team's, by this configuration or by the one that knew them: a value that is taken out is noticed by it. */
  private recordTeam(acc: AccountState, status: Extract<GuardianStatusJson, { state: 'deployed' }>): boolean {
    const was = acc.teamGuardians ?? []
    const now = inPower(status).map((g) => g.toLowerCase()).filter((g) => this.isTeam(g) || was.includes(g))
    if (now.join() === was.join()) return false
    if (now.length) acc.teamGuardians = now
    else delete acc.teamGuardians
    return true
  }

  /** The accounts whose guardian record as it is now is not on disk. */
  private readonly recordUnsaved = new Set<string>()

  /**
   * The guardian record after a read, or after what already landed: a disk that fails never costs that answer. The next read, or any
   * other save of this process, writes it; a restart before that goes back to what the disk has.
   */
  private saveRecord(acc: AccountState): void {
    // A view of an account this operator never stored: a read does not store it (`account`), and what is sent for it did (`keep`).
    if (this.store.state.accounts[acc.accountKey] !== acc) return
    try {
      this.store.save()
      this.recordUnsaved.delete(acc.accountKey)
    } catch (e) {
      this.recordUnsaved.add(acc.accountKey)
      logErr('[alert]', `guardian record of ${acc.accountKey.slice(0, 8)} not on disk yet, and a restart now would lose it: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`)
    }
  }

  /**
   * What `note` writes of the account right before a change of its guardians is sent, on disk with the account itself: a request on one
   * this operator never stored works on a view, and what is written on the view alone is written nowhere. When it cannot be saved it
   * throws, so nothing is sent, and nothing of it stays in memory. `note` says whether it changed anything: what is on disk already
   * needs no disk that can be written.
   */
  private keep(acc: AccountState, note: () => boolean): void {
    const { accounts } = this.store.state
    const stored = accounts[acc.accountKey]
    // Another request stored it since this one began: that one is the account now, and this view of it is not.
    if (stored && stored !== acc) throw new HttpError(409, 'GUARDIAN_BUSY', 'your account is being updated, try again in a minute')
    const was = { ...acc }
    try {
      if (!note() && stored && !this.recordUnsaved.has(acc.accountKey)) return
      if (!stored) this.persist(acc)
      else this.store.save()
      this.recordUnsaved.delete(acc.accountKey)
    } catch (e) {
      for (const k of Object.keys(acc) as (keyof AccountState)[]) if (!(k in was)) delete acc[k]
      Object.assign(acc, was)
      if (!stored && accounts[acc.accountKey] === acc) delete accounts[acc.accountKey]
      throw e
    }
  }

  /** A status of the home with what only this operator knows of it: its record follows it, and the panel is told by it. */
  private told(acc: AccountState, status: GuardianStatusJson): GuardianStatusJson {
    if (status.state !== 'deployed') return status
    // A guardian found on chain that this operator did not record (a lost state, a setup outside Mamoru): recorded now,
    // so no Safe on another chain is set up without it.
    const changed = [this.recordGuardian(acc, status), this.recordTeam(acc, status), this.noteFiles(acc, this.cfg.chainId, acc.ctx.address, status.guardians, { whole: status.modulesNotRead === undefined, off: !status.moduleEnabled })].some(Boolean)
    if (changed || this.recordUnsaved.has(acc.accountKey)) this.saveRecord(acc)
    const foundGuardians = inPower(status).filter(this.foundOn(acc))
    // The team's Safe is offered only to an account that could take it now.
    const reach = this.everySafe && !this.remoteSafe(acc) ? { safes: this.otherSafesKey(acc) } : undefined
    const team = status.team?.offered && this.guardianGate(acc, true, reach) ? { team: { ...status.team, offered: false } } : {}
    const rec = acc.guardianRecovery
    return { ...status, ...team, foundGuardians, ...(rec?.state === 'taken' || rec?.taken || rec?.others ? { heldByOthers: true as const } : {}) }
  }

  /**
   * The answer of a setup, a removal or a cancel that landed: nothing of what is told beside it can turn it into a failure. `acc` is the
   * entry of the Safe it was sent for: of a cancel on a Safe that is not a home, that Safe's own, and never the home's.
   */
  private landed(acc: AccountState, done: GuardianDone): GuardianDone {
    try {
      return { ...done, status: this.told(acc, done.status) }
    } catch (e) {
      logErr(`[guardian] ${acc.accountKey.slice(0, 8)} ${done.action} is done, and its status is told as the relay read it:`, e)
      return done
    }
  }

  /** otto/mamoru#512: GET guardian. The home Safe's guardian, module and any recovery under way, read from chain now. */
  async guardianStatus(ctx: AccountContext): Promise<GuardianStatusJson> {
    const { acc, live } = this.account(ctx, { readOnly: true })
    return this.told(acc, await this.guardianRelay().status(this.guardianAccount(acc, live)))
  }

  /** otto/mamoru#512: POST guardian/prepare. The Worker checked the file's proof against a nonce it issued and spent. */
  async prepareGuardian(ctx: AccountContext, body: GuardianPrepareBody): Promise<GuardianToSign> {
    this.assertLive()
    const target = this.guardianTarget(ctx, body?.chainId)
    const { acc, live } = this.account(ctx, { readOnly: true })
    if (target !== 'home') return this.prepareGuardianFollow(acc, live)
    const reach = await this.guardianReach(acc, { file: body?.guardian, team: body?.team === true ? this.teamFor(acc)?.address : null, own: (body?.proof as { kind?: unknown } | undefined)?.kind === 'safe' })
    const gate = this.guardianGate(acc, body?.team === true && body.guardian === undefined && body.proof === undefined, reach)
    if (gate) throw new HttpError(409, gate.code, gate.message)
    const p = await this.guardianRelay().prepareSetup(this.guardianAccount(acc, live), body).catch((e) => this.backupRefusal(e))
    await this.refuseLeftFile(acc, body?.guardian, this.fileSafes(acc), BigInt(p.tx.nonce))
    return p
  }

  /** otto/mamoru#512: POST guardian. The passkey's signature over the held setup; the gate is asked again before the send. */
  async submitGuardian(ctx: AccountContext, body: OwnerSignature & { team?: unknown; chainId?: unknown }): Promise<GuardianDone> {
    this.assertLive()
    const target = this.guardianTarget(ctx, body?.chainId)
    const { acc, live } = this.account(ctx, { readOnly: true })
    if (target !== 'home') return this.submitGuardianFollow(acc, live, 'setup', body)
    // What the held approval was asked for decides, not what the account has. One that is not held any more is not known to be anything.
    const asked = this.guardianRelay().askedFor(ctx.accountKey, body?.prepareId)
    const spends = this.guardianRelay().spends(ctx.accountKey, body?.prepareId)
    const reached = () => this.guardianReach(acc, { file: asked?.file, team: asked?.team, own: asked?.proof === 'safe' })
    let reach = await reached()
    // Held from the gate to the confirmed setup: a remote registration or a sibling setup cannot start in between.
    const release = this.ownerSetLock(ctx.accountKey)
    if (!release) throw new HttpError(409, 'GUARDIAN_BUSY', 'your account is being updated, try again in a minute')
    try {
      // The team alone is exactly that: its Safe of now, with no file and nobody's proof.
      const { team, ...account } = this.guardianAccount(acc, live)
      if (asked?.team && !(team && isAddressEqual(asked.team, team.address))) throw new HttpError(409, 'TEAM_NOT_OFFERED', NOT_OFFERED)
      const teamAlone = !!asked?.team && asked.file === null && asked.proof === null
      const gate = this.guardianGate(acc, teamAlone, reach)
      if (gate) throw new HttpError(409, gate.code, gate.message)
      const notLeft = () => this.refuseLeftFile(acc, asked?.file, this.fileSafes(acc), spends)
      await notLeft()
      // Recorded as pending before the broadcast (fail closed): a send that errors may still land, and from then on no Safe
      // of the account on another chain may be set up. A status read clears it only when it can no longer land.
      const gateNow = () => {
        // The app asks the /ops flags before it passes the send on; creating a passkey's proxy takes longer than that. All three of
        // them (RC-50), and only for a set-up: a cancel and a removal never ask. With no settings source there is no switch here.
        if (this.cfg.opsFlags && !this.inScope(acc, 'guardian_recovery')) throw new HttpError(409, 'GUARDIAN_NOT_OFFERED', 'recovery cannot be set up for this account now')
        const again = this.guardianGate(acc, teamAlone, reach)
        if (again) throw new HttpError(409, again.code, again.message)
        // The account may have been taken off the list of the trial, or the settings gone old, while the checks of the send ran.
        if (asked?.team && this.teamFor(acc)?.address !== asked.team) throw new HttpError(409, 'TEAM_NOT_OFFERED', NOT_OFFERED)
      }
      // RC-13, RC-14: the other Safes and the file itself are read again as late as that, under the lock: what held it before may have changed them.
      const turn = async () => {
        ;[reach] = await Promise.all([reached(), notLeft()])
      }
      const onSend = ({ guardian, nonce }: { guardian: Address | null; nonce: bigint }) => {
        // Asked again once the transaction is signed, with no await before the record nor between it and the broadcast: a remote
        // or sibling that started while the passkey's signature, the simulation or the relayer's turn were waited for stops the
        // setup here. After this it is out, and nothing takes it back.
        gateNow()
        // The team's Safe never takes the place of a recovery file on record.
        if (teamAlone && acc.guardian) return
        const at = { nonce: nonce.toString() }
        this.keep(acc, () => {
          if (asked?.file) this.noteSent(acc, this.cfg.chainId, live.safe, asked.file, nonce)
          acc.guardian = { address: getAddress(guardian!), at: new Date().toISOString(), pending: at, ...(asked?.proof ? { proof: { kind: asked.proof, ...at } } : {}) }
          return true
        })
      }
      // otto/mamoru#615: the app says at the send too which Safe of the team this account can take. Another one, or none, ends a setup with the team.
      const agreed = team && typeof body?.team === 'string' && body.team.toLowerCase() === team.address.toLowerCase() ? { team } : {}
      const done = await this.guardianRelay().submit({ ...account, ...agreed }, 'setup', body, onSend, gateNow, { turn, landed: (block) => this.guardiansChanged(acc, this.cfg.chainId, block) }).catch((e) => this.backupRefusal(e))
      console.log(`[guardian] ${ctx.accountKey.slice(0, 8)} ${shortAddress(live.safe)} guardian set${done.txHash ? ` tx ${done.txHash}` : ''}`)
      return this.landed(acc, done)
    } finally {
      release()
    }
  }

  /** The Safes of the account that a file from its home goes on: here, and on Ethereum when it has one. */
  private fileSafes(acc: AccountState): ('home' | 'sibling')[] {
    return this.everySafe && this.siblingBackup && this.siblingKnown(acc) ? ['home', 'sibling'] : ['home']
  }

  /** otto/mamoru#613: the block of a change of guardians that ran: what a provider shows of an earlier one is what was before. */
  private guardiansChanged(acc: AccountState, chainId: number, block: number): void {
    acc.guardiansChangedAt = { ...acc.guardiansChangedAt, [chainId]: Math.max(block, acc.guardiansChangedAt?.[chainId] ?? 0) }
    this.saveRecord(acc)
  }

  /** The passkey's signature over what was prepared for the Safe on Ethereum: under the same lock as every owner change. */
  private async submitGuardianFollow(acc: AccountState, live: LiveAccount, action: 'setup' | 'remove', body: OwnerSignature & { team?: unknown }): Promise<GuardianDone> {
    const release = this.ownerSetLock(acc.accountKey)
    if (!release) throw new HttpError(409, 'GUARDIAN_BUSY', 'your account is being updated, try again in a minute')
    try {
      const relay = this.siblingGuardianRelay()
      const file = relay.askedFor(acc.accountKey, body?.prepareId)?.file ?? null
      const gate = await this.guardianFollowGate(acc, action === 'remove' ? this.goingBy(relay, acc.accountKey, body?.prepareId) : undefined)
      if (gate) throw new HttpError(409, gate.code, gate.message)
      const still = async () => {
        if (await this.siblingBackup!.busy(acc.accountKey)) throw new HttpError(409, 'GUARDIAN_BUSY', 'your Safe on Ethereum is being updated right now: try again in a few minutes')
      }
      const sent = (account: GuardianAccount, gateNow: () => void, turn: (over: AbortSignal) => Promise<void>) =>
        relay
          .submit(account, action, body, ({ guardian, nonce }) => (gateNow(), this.ethereumSend(acc, action === 'remove' ? { off: guardian } : { on: file, nonce })), gateNow, { turn, landed: (block) => this.guardiansChanged(acc, ETHEREUM_CHAIN_ID, block) })
          .catch((e) => this.backupRefusal(e))
      const stopped = () => {
        const stop = this.guardianFollowStop(acc)
        if (stop) throw new HttpError(409, stop.code, stop.message)
      }
      const done = action === 'remove' ? await sent(this.removing(acc, live, 'sibling'), stopped, still) : await this.followNow(acc, live, body, relay, stopped, still, sent)
      // Of this Safe alone: the account's record is about its home.
      if (done.status.state === 'deployed' && this.noteFiles(acc, ETHEREUM_CHAIN_ID, live.safe, done.status.guardians, { whole: done.status.modulesNotRead === undefined, off: !done.status.moduleEnabled })) this.saveRecord(acc)
      console.log(`[guardian] ${acc.accountKey.slice(0, 8)} ${live.safe} on ${done.chainId} guardian ${action === 'setup' ? 'set' : 'removed'}${done.txHash ? ` tx ${done.txHash}` : ''}`)
      return done
    } finally {
      release()
    }
  }

  /** The guardian that a held removal takes off. An approval nobody holds is not known to be anything, and that is the answer. */
  private goingBy(relay: GuardianRelay, accountKey: string, prepareId: unknown): Address {
    const going = relay.removalOf(accountKey, prepareId)
    if (!going) throw new HttpError(404, 'PREPARE_NOT_FOUND', 'that approval is not known, tap again')
    return going
  }

  /** A change of guardians on Ethereum about to go out: counted, and the file it puts on or takes off is on the list, or nothing is sent. */
  private ethereumSend(acc: AccountState, file: { off: Address | null } | { on: Address | null; nonce: bigint }): void {
    const day = new Date().toISOString().slice(0, 10)
    this.keep(acc, () => {
      const today = acc.ethereumGuardianSends?.day === day ? acc.ethereumGuardianSends.sent : 0
      acc.ethereumGuardianSends = { day, sent: today + 1 }
      if ('off' in file) this.noteFiles(acc, ETHEREUM_CHAIN_ID, acc.ctx.address, file.off ? [file.off] : [])
      else if (file.on) this.noteSent(acc, ETHEREUM_CHAIN_ID, acc.ctx.address, file.on, file.nonce)
      return true
    })
  }

  /**
   * The set-up on the Safe on Ethereum: what was prepared is still what the home holds, and what this account can take, when the approval
   * comes and again right before it is sent.
   */
  private async followNow(acc: AccountState, live: LiveAccount, body: { prepareId?: unknown; team?: unknown }, relay: GuardianRelay, stopped: () => void, still: () => Promise<void>, send: (account: GuardianAccount, gateNow: () => void, turn: (over: AbortSignal) => Promise<void>) => Promise<GuardianDone>): Promise<GuardianDone> {
    const asked = relay.askedFor(acc.accountKey, body?.prepareId)
    if (!asked) throw new HttpError(404, 'PREPARE_NOT_FOUND', 'that approval is not known, tap again')
    const spends = relay.spends(acc.accountKey, body?.prepareId)
    const same = (a: Address | null, b: Address | null) => !a || (!!b && isAddressEqual(a, b))
    const asPrepared = async () => {
      const home = await this.homeGuardians(acc)
      if (!same(asked.file, home.file) || !same(asked.team, home.team)) throw new HttpError(409, 'GUARDIAN_STALE', 'your account on Base is not as it was when this was prepared: approve again')
      await this.refuseLeftFile(acc, asked.file, ['sibling'], spends)
      return home
    }
    // otto/mamoru#615: the app says at the send too which Safe of the team this account can take.
    const { team, ...account } = this.following(acc, live, await asPrepared())
    const agreed = team && typeof body?.team === 'string' && body.team.toLowerCase() === team.address.toLowerCase() ? { team } : {}
    const gateNow = () => {
      stopped()
      if (this.cfg.opsFlags && !this.inScope(acc, 'guardian_recovery')) throw new HttpError(409, 'GUARDIAN_NOT_OFFERED', 'recovery cannot be set up for this account now')
      if (asked.team && this.teamFor(acc)?.address !== asked.team) throw new HttpError(409, 'TEAM_NOT_OFFERED', NOT_OFFERED)
    }
    return send({ ...account, ...agreed }, gateNow, async (over) => {
      await still()
      over.throwIfAborted()
      await asPrepared()
    })
  }

  /**
   * otto/mamoru#594: why the recovery file cannot be removed through Mamoru now, or null. Only from the home on Base, and
   * only on an account whose one Safe is that home: a Safe on another network may hold the same file (created with it, or
   * a V4 remote that took it) and would keep it, so it is refused, fail closed, until those are relayed too (`everySafe`).
   * Two can always go: a Safe of the team (otto/mamoru#615), which until then is put on the home alone, and a guardian that nobody
   * knows. What either can do on this Safe ends, whatever is on another.
   */
  private guardianRemoveGate(acc: AccountState, guardian: unknown): { code: string; message: string } | null {
    const moving = this.ownerMoving(acc, 'GUARDIAN_BUSY')
    if (moving) return moving
    if (this.canAlwaysGo(acc, guardian)) return null
    // RC-14: with every Safe in reach each one is removed with its own approval, and it is removed when none holds it. One on Monad is not relayed yet.
    // Until then it is as it was before: `otherChainSafe` does not know of a Safe on Ethereum that a withdrawal made and no set-up of
    // Mamoru's (`safeElsewhere` does), so from such an account the file goes from Base and stays there, if it was made with it.
    // RECOVERS_EVERY_SAFE cannot go true with this as it is, and guardian-every-safe.test.ts fails on the day it does.
    if (this.everySafe ? this.remoteSafe(acc) : this.otherChainSafe(acc)) return { code: 'GUARDIAN_NOT_OFFERED_REMOTE', message: 'the recovery file cannot be removed yet from an account with a Safe on another network' }
    return null
  }

  /** A guardian that goes from one Safe whatever is on the others: the team's Safe, or one nobody knows. */
  private canAlwaysGo(acc: AccountState, guardian: unknown): boolean {
    return typeof guardian === 'string' && isAddress(guardian, { strict: false }) && (this.isTeam(guardian) || this.foundOn(acc)(guardian))
  }

  /** otto/mamoru#594: POST guardian/remove/prepare. The passkey removes the recovery file from the home Safe's module. */
  async prepareGuardianRemove(ctx: AccountContext, body: { guardian?: unknown; chainId?: unknown }): Promise<GuardianToSign> {
    this.assertLive()
    const target = this.guardianTarget(ctx, body?.chainId)
    const { acc, live } = this.account(ctx, { readOnly: true })
    const gate = target === 'home' ? this.guardianRemoveGate(acc, body?.guardian) : await this.guardianFollowGate(acc, body?.guardian)
    if (gate) throw new HttpError(409, gate.code, gate.message)
    return (target === 'home' ? this.guardianRelay() : this.siblingGuardianRelay()).prepareRemove(this.removing(acc, live, target), body).catch((e) => this.backupRefusal(e))
  }

  /** otto/mamoru#594: POST guardian/remove. Under the owner-set lock, the gate asked again before the send. */
  async submitGuardianRemove(ctx: AccountContext, body: OwnerSignature & { chainId?: unknown }): Promise<GuardianDone> {
    this.assertLive()
    const target = this.guardianTarget(ctx, body?.chainId)
    const { acc, live } = this.account(ctx, { readOnly: true })
    if (target !== 'home') return this.submitGuardianFollow(acc, live, 'remove', body)
    const release = this.ownerSetLock(ctx.accountKey)
    if (!release) throw new HttpError(409, 'GUARDIAN_BUSY', 'your account is being updated, try again in a minute')
    try {
      const going = this.goingBy(this.guardianRelay(), ctx.accountKey, body?.prepareId)
      const gate = this.guardianRemoveGate(acc, going)
      if (gate) throw new HttpError(409, gate.code, gate.message)
      // RC-14: it is on the list, on disk, before it can leave; a removal that fails takes nothing off, and the file is still there. A
      // full disk stops only the removal of a file that no read has listed yet.
      const onSend = ({ guardian }: { guardian: Address | null }) => this.keep(acc, () => !!guardian && this.noteFiles(acc, this.cfg.chainId, live.safe, [guardian]))
      const landed = (block: number) => {
        // Also when the Safe cannot be read after it: from here on no Safe is made on another network with that file.
        if (acc.ctx.guardian && isAddressEqual(going, acc.ctx.guardian as Address)) this.creationFileGone(acc)
        this.guardiansChanged(acc, this.cfg.chainId, block)
      }
      const done = await this.guardianRelay().submit(this.removing(acc, live, 'home'), 'remove', body, onSend, undefined, { landed }).catch((e) => this.backupRefusal(e))
      // The record follows the chain: no guardian left there, none recorded here, and the one that stays when one does.
      const none = done.status.state === 'deployed' ? !done.status.guardians.length : done.remaining === '0'
      if (none && acc.guardian) {
        delete acc.guardian
        // Written with what its status says of it, when that was read.
        if (done.status.state === 'deployed') this.recordUnsaved.add(acc.accountKey)
        else this.saveRecord(acc)
      }
      console.log(`[guardian] ${ctx.accountKey.slice(0, 8)} ${shortAddress(live.safe)} guardian removed${done.txHash ? ` tx ${done.txHash}` : ''}`)
      return this.landed(acc, done)
    } finally {
      release()
    }
  }

  /**
   * otto/mamoru#512: POST guardian/cancel/prepare. The live passkey stops a recovery that waits on this Safe. No gate but
   * the request itself: an owner can always cancel, whatever else the account holds.
   */
  async prepareCancelRecovery(ctx: AccountContext, body: { module?: unknown } = {}): Promise<GuardianToSign> {
    // Only what makes a send impossible (a read-only chain, a dry run): the cancel answers to nothing else.
    this.assertLive()
    const { live } = this.cancelling(ctx)
    return this.guardianRelay().prepareCancel({ accountKey: ctx.accountKey, safe: live.safe, webauthn: live.webauthn, approver: live.approver }, body).catch((e) => this.backupRefusal(e))
  }

  /**
   * Spec 018 RC-26, RC-50: the account of a cancel. With the switch second_passkey_live on, any passkey the Safe has as an
   * owner cancels, checked like every other approval; off, only the creation passkey, as before. approve_any_passkey has
   * no say here, either way.
   */
  private cancelling(ctx: AccountContext): { acc: AccountState; live: LiveAccount } {
    const { acc, live } = this.account({ ...ctx, approver: undefined }, { readOnly: true })
    const { approver: _, ...bare } = live
    return { acc, live: this.cfg.opsFlags?.().second_passkey_live === true ? this.naming(acc, bare, ctx.approver) : bare }
  }

  /** otto/mamoru#512: POST guardian/cancel. */
  async submitCancelRecovery(ctx: AccountContext, body: OwnerSignature): Promise<GuardianDone> {
    this.assertLive()
    const { acc, live } = this.cancelling(ctx)
    const done = await this.guardianRelay().submit({ accountKey: ctx.accountKey, safe: live.safe, webauthn: live.webauthn, approver: live.approver }, 'cancel', body).catch((e) => this.backupRefusal(e))
    console.log(`[guardian] ${ctx.accountKey.slice(0, 8)} ${shortAddress(live.safe)} recovery cancelled${done.txHash ? ` tx ${done.txHash}` : ''}`)
    return this.landed(acc, done)
  }

  /**
   * otto/mamoru#497: why this account cannot be recovered through Mamoru now, or null. The owners change on every chain
   * the account has a Safe on, or on none: until a recovery is relayed on each of them in step, only an account whose one
   * Safe is the Base home is offered (no remote, no sibling on Ethereum, none on its way, no owner move running, and no
   * Safe at its address there that no record of ours names).
   */
  private async recoveryGate(acc: AccountState): Promise<{ status: number; code: string; message: string } | null> {
    // The /ops flag is checked here too, not only in the Worker: turning it off stops new requests at the operator.
    if (!this.inScope(acc, 'guardian_recovery')) return { status: 409, code: 'RECOVERY_NOT_OFFERED', message: 'no recovery with a recovery file is offered for this account' }
    const elsewhere = { status: 409, code: 'RECOVERY_NOT_OFFERED_MULTICHAIN', message: 'this account has a Safe on another network: its recovery is not relayed yet' }
    if (!this.oneSafe(acc)) return elsewhere
    // One that starts here must be able to finish here. Why it could not is for the log: whoever asks is told only that.
    const cannot = this.siblingBackup ? witnessProblem(this.cfg.recoveryWitnesses ?? []) : 'Ethereum is not read here (MAMORU_L1_RPC_URL)'
    if (cannot) {
      logErr(`[guardian-recovery] ${acc.accountKey.slice(0, 8)} ${acc.ctx.address}: a recovery was asked for and refused:`, cannot)
      return { status: 409, code: 'RECOVERY_NOT_OFFERED', message: 'no recovery is offered here now' }
    }
    const there = await this.onEthereum(acc, null)
    if (there === 'unread') return { status: 503, code: 'RECOVERY_READ_UNAVAILABLE', message: 'whether this account has a Safe on Ethereum could not be read just now: nothing was prepared, try again in a minute' }
    return there === 'clear' ? null : elsewhere
  }

  /**
   * otto/mamoru#613 (spec 018 RC-31): what is at the account's address on Ethereum, asked of the chain. An account that once
   * moved money from there has a Safe with the first passkey as its owner, and no record here says so: with only the home
   * recovered, the lost passkey would still own it. `clear`: no code, or a Safe whose one owner is `owner` already.
   * `unread`: also where this operator has no Ethereum RPC; never taken for `clear`. All of it from one final block that has
   * whatever BridgeOut sent there for the account: a node behind, or on a side the chain left, would show no Safe yet.
   */
  private async onEthereum(acc: AccountState, owner: string | null): Promise<'clear' | 'others' | 'unread'> {
    if (!this.siblingBackup) return 'unread'
    const unread = (why: unknown) => {
      logErr(`[guardian-recovery] ${acc.accountKey.slice(0, 8)} ${acc.ctx.address}: the Safe on Ethereum could not be read:`, why)
      return 'unread' as const
    }
    const port = this.siblingBackup
    let final: Hex | null
    try {
      const { number, hash, timestamp } = await port.client.getBlock({ blockTag: 'finalized' })
      const why = number === null || !hash ? 'the finalized block has no number or hash' : await port.unsettled(acc.accountKey, getAddress(acc.ctx.address) as Address, { hash, timestamp })
      if (why) return unread(why)
      final = hash
    } catch (e) {
      return unread(e)
    }
    const at = { blockHash: final!, requireCanonical: true }
    const c = port.client as unknown as OwnerClient
    const r = await readOwners({ getCode: (a) => c.getCode({ ...a, ...at }), readContract: (a) => c.readContract({ ...a, ...at }) }, getAddress(acc.ctx.address) as Address)
    if (r.kind === 'none') return 'clear'
    if (r.kind !== 'safe') return unread(r.error)
    return owner && r.owners.length === 1 && r.threshold === 1n && isAddressEqual(r.owners[0]!, getAddress(owner)) ? 'clear' : 'others'
  }

  /** By our records, the home is the account's only Safe: none on another network, none on its way, no policy that sets one up. */
  private oneSafe(acc: AccountState): boolean {
    if (acc.ctx.remote || acc.remote || acc.oneAuth?.remote || acc.oneAuth?.ownerMove || this.siblingStarted?.(acc.accountKey)) return false
    return !(this.onV4(acc) ? this.v4PolicyOf(acc) : this.enginePolicyOf(acc)).remoteBuckets?.length
  }

  /**
   * otto/mamoru#497: the account's relayed request that may be sent again: still `sending`, and its transaction, if one
   * was signed (the hash is stored then, before it leaves), pending nowhere. Whoever lost the passkey can then retry with the
   * file; the relay refuses unless the chain shows nothing waiting and the signed nonce unspent.
   */
  private async retryableRecovery(acc: AccountState): Promise<RecoveryRetry | null> {
    const r = acc.guardianRecovery
    if (!r || r.state !== 'sending' || r.chainId !== this.cfg.chainId) return null
    // Its transaction, when one was signed, must be pending nowhere: never mined (dropped, replaced) or mined and reverted.
    // The signed request is single use (the module's nonce), so sending it again can never start two recoveries.
    if (r.txHash && (await this.guardianRecoveryRelay().txPending(r.txHash as Hex).catch(() => true))) return null
    return { recoveryNonce: r.recoveryNonce, guardian: r.guardian, owner: r.owner, module: r.module ?? RECOVERY_MODULE }
  }

  /**
   * otto/mamoru#497: the account's current recovery attempt is over (cancelled on chain, or released by ops): the finished
   * recovery kept apart before it, if any, takes its place again; otherwise nothing is left and the lock is free. The one
   * way an attempt leaves `guardianRecovery`, so a finished record is never orphaned.
   */
  private endRecoveryAttempt(acc: AccountState): void {
    if (acc.guardianRecoveryDone) {
      acc.guardianRecovery = acc.guardianRecoveryDone
      delete acc.guardianRecoveryDone
    } else delete acc.guardianRecovery
  }

  private recoveryRetryHold(accountKey: string): (() => void) | null {
    if (this.ownerSetHeld.has(accountKey)) return null
    this.ownerSetHeld.add(accountKey)
    return () => void this.ownerSetHeld.delete(accountKey)
  }

  private guardianRecoveryRelay(): GuardianRecoveryRelay {
    this.recoveryRelay ??= new GuardianRecoveryRelay({
      chainId: this.cfg.chainId,
      registry: this.cfg.registry,
      client: this.client,
      relayer: () => this.relayer.address,
      send: (tx, onSigned, only) => this.relayer.send(tx, undefined, undefined, onSigned, only),
      witnesses: () => this.cfg.recoveryWitnesses ?? [],
      blocks: (seconds) => Number(this.toBlocks(seconds)),
      scrub: (text) => this.trustedText(text),
      ...(this.cfg.teamSafe ? { teamSafes: this.cfg.teamSafe.safes } : {}),
    })
    return this.recoveryRelay
  }

  /**
   * otto/mamoru#497: POST guardian-recovery/prepare. No session: the Worker spent a nonce it issued for this account and
   * checked the recovery file's signed request; it is checked again here. Holds the EIP-712 request the file signs.
   */
  /**
   * otto/mamoru#497: takes the account's recovery hold first, then decides under it (nothing changes the record between the
   * check and what follows): free when the account has no recovery record (the owner-set lock itself), or when its record
   * lets a new request start (a request in doubt pending nowhere, or a recovery that is bound and that the app was told of:
   * openRecoveries). Null when it may not.
   */
  private async recoveryStartHold(acc: AccountState): Promise<{ release: () => void; retry: RecoveryRetry | null } | null> {
    if (!this.openRecoveries(acc).length) {
      const release = this.ownerSetLock(acc.accountKey)
      return release ? { release, retry: null } : null
    }
    const release = this.recoveryRetryHold(acc.accountKey)
    if (!release) return null
    try {
      const retry = await this.retryableRecovery(acc)
      if (retry) return { release, retry }
    } catch {
      // unreadable: not now
    }
    release()
    return null
  }

  async prepareGuardianRecovery(ctx: AccountContext, body: RecoveryPrepareBody): Promise<RecoveryToSign> {
    this.assertLive()
    const { acc, live } = this.account(ctx, { readOnly: true })
    // A finished recovery does not block the next one (the new passkey may be lost in turn): the file starts it again.
    const hold = await this.recoveryStartHold(acc)
    if (!hold) throw new HttpError(409, 'RECOVERY_PENDING', 'a recovery is already waiting on this account, or it is being updated')
    try {
      const gate = await this.recoveryGate(acc)
      if (gate) throw new HttpError(gate.status, gate.code, gate.message)
      return await this.guardianRecoveryRelay().prepare({ accountKey: ctx.accountKey, safe: live.safe }, body, hold.retry ?? undefined).catch((e) => this.backupRefusal(e))
    } finally {
      hold.release()
    }
  }

  /**
   * otto/mamoru#613: POST guardian-recovery/progress. How the recovery to `newOwner` stands, by its record; null when there is
   * none. The Worker asks it for whoever holds that attempt's id. By the passkey, not by the challenge: asking again with the
   * same one is the same recovery (`retryableRecovery`). Behind no flag: one that runs is always shown.
   */
  recoveryProgress(ctx: AccountContext, body: { newOwner?: unknown }): RecoveryStands | null {
    const { acc } = this.account(ctx, { readOnly: true })
    if (typeof body?.newOwner !== 'string' || !isAddress(body.newOwner, { strict: false })) throw new HttpError(400, 'BAD_REQUEST', 'name the new passkey by its owner address')
    const owner = body.newOwner
    const wait = (module: string | undefined) => recoveryModulePin((module ?? RECOVERY_MODULE) as Address, this.cfg.registry)?.waitSeconds ?? setUpWaitSeconds(this.cfg.registry)
    const rec = [acc.guardianRecovery, acc.guardianRecoveryDone].find((r) => r && isAddressEqual(getAddress(r.owner), owner))
    if (rec) return recoveryStands(rec, wait(rec.module))
    const ended = acc.guardianRecoveryEnded
    return ended && isAddressEqual(getAddress(ended.owner), owner) ? endedStands(ended, wait(ended.module)) : null
  }

  /** otto/mamoru#497: POST guardian-recovery. The file's EIP-712 signature; the recovery hold is taken before any check and kept to the record. */
  async requestGuardianRecovery(ctx: AccountContext, body: { prepareId?: unknown; signature?: unknown }): Promise<RecoveryRequested> {
    this.assertLive()
    const { acc, live } = this.account(ctx, { readOnly: true })
    const hold = await this.recoveryStartHold(acc)
    if (!hold) throw new HttpError(409, 'RECOVERY_BUSY', 'this account is being updated or a recovery already waits, try again later')
    const release = hold.release
    try {
      const gate = await this.recoveryGate(acc)
      if (gate) throw new HttpError(gate.status, gate.code, gate.message)
      // The record is stored before the request is broadcast (and again once it is read back): a send whose outcome is
      // unknown still holds the owner-set lock, and the tick settles it from the chain. Read-only above: no write before
      // the file's signature checked out.
      const persist = (rec: RecoveryRecord) => {
        const had = { rec: acc.guardianRecovery, done: acc.guardianRecoveryDone, files: acc.filesHad, known: !!this.store.state.accounts[ctx.accountKey] }
        // A finished recovery moves aside (never overwritten): it comes back if this one is cancelled.
        if (acc.guardianRecovery?.state === 'bound') acc.guardianRecoveryDone = acc.guardianRecovery
        acc.guardianRecovery = { ...rec }
        // RC-14: the relay just saw it there.
        this.noteFiles(acc, rec.chainId, rec.safe, [rec.guardian])
        this.store.state.accounts[ctx.accountKey] ??= acc
        try {
          this.store.save()
        } catch (e) {
          // Not on disk: nothing is sent, and nothing stays in memory either.
          if (had.rec) acc.guardianRecovery = had.rec
          else delete acc.guardianRecovery
          if (had.done) acc.guardianRecoveryDone = had.done
          else delete acc.guardianRecoveryDone
          if (had.files) acc.filesHad = had.files
          else delete acc.filesHad
          if (!had.known) delete this.store.state.accounts[ctx.accountKey]
          throw e
        }
      }
      const done = await this.guardianRecoveryRelay().request({ accountKey: ctx.accountKey, safe: live.safe }, body, persist).catch((e) => this.backupRefusal(e))
      logErr('[alert]', `recovery requested by the recovery file on ${ctx.accountKey.slice(0, 8)} ${live.safe} chain ${this.cfg.chainId}: new owner ${done.newOwner} after ${new Date(Number(done.executeAfter) * 1000).toISOString()}${done.txHash ? ` tx ${done.txHash}` : ''}; the live passkey can cancel until then`)
      return done
    } finally {
      release()
    }
  }

  /**
   * otto/mamoru#497: the ops release of a recovery record stuck with its lock (a request that will never land, `taken`,
   * `void`, a finished one an operator decides to settle). Refused while a request waits on chain (only an owner's cancel
   * ends that) and while the account's record is being relayed. Ends the attempt as a cancel would (a finished record kept
   * apart comes back); `all` also drops a finished one. One the app was not told of is dropped only with `force`: nothing
   * tells it afterwards, so the passkey it installed never signs in. Logged as an alert with the reason.
   */
  async releaseGuardianRecovery(accountKey: string, reason: string, all: boolean, force = false): Promise<{ released: string[]; kept: string | null }> {
    const acc = this.store.state.accounts[accountKey]
    if (!acc?.guardianRecovery && !acc?.guardianRecoveryDone) throw new HttpError(404, 'NO_RECOVERY_RECORD', 'this account has no recovery record')
    if (reason.trim().length < 8) throw new HttpError(400, 'BAD_REQUEST', 'say why (at least 8 characters)')
    // The owner-set hold for the whole release (a retry with the file takes the same hold): nothing relays meanwhile.
    const release = this.recoveryRetryHold(accountKey)
    if (!release) throw new HttpError(409, 'RECOVERY_BUSY', 'a recovery of this account is being relayed right now')
    try {
      const rec = acc.guardianRecovery ?? acc.guardianRecoveryDone!
      const seen = { rec, state: rec.state, txHash: rec.txHash }
      const relay = this.guardianRecoveryRelay()
      const inFlight = rec.state === 'sending' && !!rec.txHash
      // The request's own transaction is read once before and once after the module, each a single status read (receipt,
      // else whether the node knows it): two separate checks could be answered by different replicas and lose a receipt
      // one of them saw. Refused while either read is pending or unknown.
      const txStatus = async (): Promise<TxStatus | null> => (inFlight ? await relay.txStatus(rec.txHash as Hex).catch(() => null) : 'absent')
      const inFlightRefusal = (s: TxStatus | null) => {
        if (s === null || s === 'pending') throw new HttpError(409, 'RECOVERY_IN_FLIGHT', s === null ? 'its transaction could not be read: nothing released' : 'its transaction is still pending: nothing released')
      }
      const before = await txStatus()
      inFlightRefusal(before)
      // Then the module, read after that answer.
      const r = await relay.read(getAddress(rec.safe) as Address)
      if (r.kind === 'unread') throw new HttpError(503, 'RECOVERY_READ_UNAVAILABLE', 'the Safe could not be read: nothing released')
      if (r.kind === 'safe' && r.request) throw new HttpError(409, 'RECOVERY_PENDING', 'a recovery waits on chain: only an owner cancel ends it')
      // A request record whose Safe reads as not deployed is a read that cannot be trusted here: refused.
      if (r.kind === 'none' && rec.state === 'sending') throw new HttpError(409, 'RECOVERY_IN_FLIGHT', 'the Safe reads as not deployed: nothing released, look again')
      // And the transaction again, after the module read.
      const after = await txStatus()
      inFlightRefusal(after)
      // Landed at either look: released only when the module read positively shows the signed nonce spent (landed, then
      // cancelled); a read behind (nonce unspent, no request yet) or with no Safe refuses.
      if ((before === 'landed' || after === 'landed') && !(r.kind === 'safe' && r.recoveryNonce > BigInt(rec.recoveryNonce))) {
        throw new HttpError(409, 'RECOVERY_IN_FLIGHT', 'its transaction landed but the module read does not show it yet: nothing released, look again')
      }
      // The record must be the one read: same object, state and transaction.
      const now = acc.guardianRecovery ?? acc.guardianRecoveryDone
      if (now !== seen.rec || now.state !== seen.state || now.txHash !== seen.txHash) throw new HttpError(409, 'RECOVERY_CHANGED', 'the record changed meanwhile: nothing released, look again')
      const finished = (x: RecoveryRecord) => ['done', 'home_ready', 'bound'].includes(x.state)
      // A recovery that ran since the last pass looked finished already, whatever its record says.
      const ran = r.kind === 'safe' && r.owners.length === 1 && isAddressEqual(r.owners[0]!, getAddress(rec.owner))
      const untold = [acc.guardianRecovery, acc.guardianRecoveryDone].filter((x) => x !== undefined).filter((x) => (finished(x) ? all && x.told !== x.state : x === rec && ran))
      if (untold.length && !force) throw new HttpError(409, 'RECOVERY_NOT_TOLD', `the app does not know yet that this account was recovered (${untold.map((x) => x.state).join(', ')}): nothing released; with "force": true it is released, and the new passkey then never signs in by itself`)
      const released: string[] = []
      if (acc.guardianRecovery && !finished(acc.guardianRecovery)) {
        released.push(acc.guardianRecovery.state)
        this.endRecoveryAttempt(acc)
      }
      if (all) {
        for (const x of [acc.guardianRecovery, acc.guardianRecoveryDone]) if (x) released.push(x.state)
        delete acc.guardianRecovery
        delete acc.guardianRecoveryDone
      }
      this.store.save()
      for (const k of this.recoveryUntold) if (k.startsWith(`${accountKey}|`)) this.recoveryUntold.delete(k)
      logErr('[alert]', `recovery record of ${accountKey.slice(0, 8)} released by ops (${released.join(',') || 'nothing'}${untold.length ? `; the app was not told of ${untold.map((x) => x.owner).join(', ')}` : ''}): ${reason.slice(0, 200)}`)
      return { released, kept: acc.guardianRecovery?.state ?? null }
    } finally {
      release()
    }
  }

  /**
   * Spec 018 RC-33: what the signers that are gone signed or prepared for this account and has not run, dropped under the
   * account's lock, so nothing under way puts it back. The generation moves, as with every owner transaction: a Start of
   * theirs whose submit is already past its checks is stale by the time it is armed. The engine's permission stays (RC-34).
   * Nothing is dropped for a recovery that is not the account's any more once the lock is free.
   */
  private async dropSigned(acc: AccountState, rec: RecoveryRecord): Promise<void> {
    await this.lock(acc.accountKey).run(async () => {
      if (acc.guardianRecovery !== rec) return
      acc.gen = (acc.gen ?? 0) + 1
      for (const [id, p] of this.prepared) if (p.accountKey === acc.accountKey) this.prepared.delete(id)
      for (const relay of [this.backupRelay, this.siblingRelay, this.guardianRelayHeld, this.siblingGuardianHeld, this.recoveryRelay, this.siblingBackup]) relay?.forget(acc.accountKey)
      const a = acc.armed
      if (!a) return
      // Handed to a provider before: that copy may have run while they were owners, and reconciliation says so.
      const sent = !!a.execSent || !!acc.ops.find((o) => o.opId === a.opId)?.txHash
      this.disarm(acc, sent ? RECEIPT_UNKNOWN : 'SIGNER_REPLACED')
      if (sent) this.reconcileSoon(acc)
    })
  }

  /**
   * Spec 018 RC-33: tells the Worker of a finished recovery's state until it answers that it applied it. The owner-set lock is
   * held until then (openRecoveries), so no new attempt puts one aside before it was told.
   */
  private async tellRecovery(acc: AccountState): Promise<void> {
    const rec = acc.guardianRecovery
    if (!rec || rec.chainId !== this.cfg.chainId || (rec.state !== 'home_ready' && rec.state !== 'bound') || rec.told === rec.state) return
    const state = rec.state
    const tag = `${acc.accountKey.slice(0, 8)} ${shortAddress(rec.safe)}`
    const key = `${acc.accountKey}|${rec.owner}|${state}`
    try {
      if (!this.cfg.tellRecovery) throw new Error('no Worker to tell (MAMORU_SETTINGS_URL)')
      await this.cfg.tellRecovery({ accountKey: acc.accountKey, chainId: rec.chainId, safe: getAddress(rec.safe), newOwner: getAddress(rec.owner), state, block: rec.finalBlock!, ...(rec.challenge ? { nonce: rec.challenge } : {}) })
      // Released by ops meanwhile: nothing is left to write.
      if (acc.guardianRecovery !== rec) return
      rec.told = state
      this.store.save()
      this.recoveryUntold.delete(key)
      console.log(`[guardian-recovery] ${tag} the app was told: ${state}`)
    } catch (e) {
      // Said once while it lasts: until it is told, the new passkey does not sign in.
      const why = `${tag} chain ${rec.chainId}: the app could not be told that the recovery is ${state} (${e instanceof Error ? e.message.split('\n')[0] : String(e)}); told again every minute, and the new passkey ${shortAddress(rec.owner)} signs in only then`
      if (this.recoveryUntold.has(key)) console.log(`[guardian-recovery] ${why}`)
      else logErr('[alert]', why)
      this.recoveryUntold.add(key)
    }
  }
  /** What was already reported as not told: `account|new owner|state`. */
  private readonly recoveryUntold = new Set<string>()

  /**
   * otto/mamoru#497: every minute, each recovery this operator relayed, from the chain: a request still `sending` is
   * settled (seen on chain, or kept and reported while the signed nonce is unspent); one that waits is finalized once its delay is over (the new passkey's
   * proxy becomes the one owner); a cancelled one is dropped and frees the lock. A request for other owners is never
   * finalized here. One that finished, whoever finalized it, or was cancelled is followed until the block that shows it is
   * final (spec 018 RC-31). A finished one then drops what the lost signers left, is told to the app, and releases the lock
   * once every Safe shows it and the app answered. The /ops flag guardian_recovery off stops every send here and nothing else
   * (RC-50). A shadow follows the live operator's records, and an operator that is not live (a fork, a lab) may hold a copy
   * of them: neither says anything about them to the app.
   */
  async tickGuardianRecoveries(): Promise<void> {
    if (this.cfg.shadow || !this.cfg.live) return
    // One pass at a time, and in it each account once: two would each write what they saw of one record. A few accounts at once,
    // so that one provider that hangs, or one finalize that is not mined, does not hold the others. A pass that does not end
    // stops every recovery, so that is said.
    const running = this.recoveryPass
    if (running) {
      const why = `the recovery pass that started ${Math.round((Date.now() - running.since) / 1000)} s ago is still at ${[...running.at].join(', ') || 'its start'}: this one is skipped`
      if (Date.now() - running.since < RECOVERY_PASS_LATE_MS || (running.told !== null && Date.now() - running.told < RECOVERY_PASS_LATE_EVERY_MS)) return void console.log(`[guardian-recovery] ${why}`)
      running.told = Date.now()
      return logErr('[alert]', why)
    }
    const pass = (this.recoveryPass = { since: Date.now(), at: new Set<string>(), told: null })
    this.guardianRecoveryRelay().events.begin()
    const left = Object.values(this.store.state.accounts).filter((acc) => acc.guardianRecovery)
    const follow = async () => {
      for (let acc = left.shift(); acc; acc = left.shift()) {
        const at = `${acc.accountKey.slice(0, 8)} ${shortAddress(acc.ctx.address)}`
        pass.at.add(at)
        // Each on its own: a finished one is told to the app whatever fails in what follows it.
        for (const step of [() => this.followRecovery(acc), () => this.tellRecovery(acc)]) await step().catch((e) => logErr(`[guardian-recovery] ${at}:`, e))
        pass.at.delete(at)
      }
    }
    try {
      await Promise.all(Array.from({ length: RECOVERIES_AT_ONCE }, follow))
    } finally {
      this.recoveryPass = null
    }
  }
  /** The pass that is running: since when, at which accounts, and when it was last reported. */
  private recoveryPass: { since: number; at: Set<string>; told: number | null } | null = null

  private async followRecovery(acc: AccountState): Promise<void> {
    const rec = acc.guardianRecovery
    if (!rec || rec.chainId !== this.cfg.chainId || rec.state === 'bound') return
    // A request being relayed right now holds the owner-set lock: its own path writes the record.
    if (this.ownerSetHeld.has(acc.accountKey)) return
    const tag = `${acc.accountKey.slice(0, 8)} ${shortAddress(rec.safe)}`
    try {
      // Home ready was final already: what is left is the account's other Safes.
      if (rec.state === 'home_ready') {
        const waits = await this.recovered(acc, rec, rec.finalBlock!, tag)
        if (acc.guardianRecovery === rec) this.noteLate(rec, tag, waits)
        return
      }
      const kept = rec.seen
      const step = await this.guardianRecoveryRelay().advance(rec, this.inScope(acc, 'guardian_recovery'), (finalize) => {
        // Released by ops, or asked for again, while the chain was read: what follows is not for this record, nor is it sent.
        if (acc.guardianRecovery !== rec || rec.seen !== kept) throw new Error('the recovery changed while the chain was read')
        // On disk before it leaves, as the request is: its receipt says what it did even if this process never sees it land.
        const had = rec.finalize
        this.setFinalize(rec, finalize)
        try {
          this.store.save()
        } catch (e) {
          this.setFinalize(rec, had ?? null)
          throw e
        }
      })
      // Released by ops, or asked for again, while the chain was read.
      if (acc.guardianRecovery !== rec || rec.seen !== kept) return
      // Kept with whatever it becomes below: what one node shows next does not undo what two providers said.
      if (rec.state === 'taken') rec.taken = true
      this.noteOthers(rec, step, tag)
      this.noteDisputed(rec, step, tag)
      if ('block' in step && step.block - (rec.openIn ?? 0) >= Number(this.toBlocks(RECOVERY_OPEN_EVERY_S))) {
        rec.openIn = step.block
        this.store.save()
      }
      if (rec.lostAt && (step.kind === 'wait' || step.kind === 'due' || step.kind === 'seen' || step.kind === 'foreign' || step.kind === 'unsaid')) {
        delete rec.lostAt
        this.store.save()
      }
      if ((rec.reported === 'unsaid' || rec.toldAt || rec.unknownAt) && step.kind !== 'unsaid' && step.kind !== 'unread' && step.kind !== 'held') {
        if (rec.reported === 'unsaid') delete rec.reported
        delete rec.toldAt
        delete rec.unknownAt
        this.store.save()
      }
      // What is followed until its block is final has its own report (noteLate); nothing else says since when the rest is so.
      if (step.kind === 'unread' && rec.denied && (step.final || (!rec.seen && !rec.finalize)) && !rec.unknownAt) {
        rec.unknownAt = new Date().toISOString()
        this.store.save()
      }
      if (step.kind === 'unread' || step.kind === 'unsaid') this.tellUnknown(rec, tag, step.why, step.kind === 'unsaid' ? step.owners : undefined)
      else if (step.kind === 'held') this.tellUnknown(rec, tag, `block ${rec.seen!.block} is still not final`)
      switch (step.kind) {
        case 'unread':
          logErr(`[guardian-recovery] ${tag} chain ${rec.chainId}: not read, asked again in a minute:`, step.why)
          break
        case 'wait':
          if (rec.state !== 'waiting' || rec.executeAfter !== step.executeAfter.toString()) {
            rec.state = 'waiting'
            rec.executeAfter = step.executeAfter.toString()
            this.store.save()
            logErr('[alert]', `recovery by the recovery file seen on chain for ${tag} chain ${rec.chainId}: new owner ${shortAddress(rec.owner)} after ${new Date(Number(step.executeAfter) * 1000).toISOString()}`)
          }
          break
        case 'seen': {
          const { kind, block, owners } = step.seen
          // Held by others and final already: followed all the same, unsaid, so that no older block can show what was before it.
          rec.seen = step.seen
          if (kind === 'failed') {
            this.store.save()
            logErr('[alert]', `recovery on ${tag} chain ${rec.chainId}: our finalize ${shortAddress(step.txHash!)} was mined in block ${block} and did not finish it (${step.why}); the Safe is read again once that block is final, account locked`)
            break
          }
          if (kind === 'done') {
            rec.state = 'done'
            rec.doneAt ??= step.seen.at
          }
          this.store.save()
          const until = `the account stays locked until block ${block} is final`
          if (kind === 'done') logErr('[alert]', `recovery finalized on ${tag} chain ${rec.chainId}: the new passkey ${shortAddress(rec.owner)} is the owner${step.txHash ? ` (tx ${shortAddress(step.txHash)})` : ' (finalized by someone else)'}; ${until}, and the new passkey does not sign in before`)
          // `taken` was said by noteOthers, and the person sees it: nothing else moves until that block is final.
          else if (kind !== 'taken') console.log(`[guardian-recovery] ${tag} ${kind === 'cancelled' ? 'recovery cancelled on chain' : `no recovery waits and the owners are ${owners.map(shortAddress).join(',')}, the new passkey ${shortAddress(rec.owner)} among others`}: ${until}`)
          break
        }
        case 'dropped':
        case 'denied':
          // Either way what that block showed is not so. A finalize of ours stays on the record: what it did is asked for again.
          logErr('[alert]', step.kind === 'denied' ? `recovery on ${tag} chain ${rec.chainId}: block ${step.seen.block} is final and does not show it ${step.seen.kind}, by who else was asked (${step.why}): read again from the start, account locked` : `recovery on ${tag} chain ${rec.chainId}: a reorg dropped block ${step.seen.block}, which showed it ${step.seen.kind}: read again from the start`)
          if (step.kind === 'denied') {
            const { kind, block, tx } = step.seen
            // What became of a finalize of ours is asked for by its own hash, not among the events.
            const event = tx && kind !== 'failed' && !rec.finalize?.txs.some((x) => x.toLowerCase() === tx.toLowerCase())
            rec.denied = { block: Math.max(block, rec.denied?.block ?? 0), ends: event ? alsoDenied(rec.denied?.ends, tx) : (rec.denied?.ends ?? []) }
            rec.unknownAt = new Date().toISOString()
          }
          this.settled(rec)
          if (rec.state === 'done') {
            rec.state = rec.taken ? 'taken' : 'waiting'
            delete rec.doneAt
          }
          this.store.save()
          break
        case 'final':
          // Whatever it showed, no older block says anything of this attempt any more.
          rec.finalBlock = Math.max(rec.finalBlock ?? 0, step.seen.block)
          if (step.seen.kind === 'failed') {
            // It has the relayer's nonce for good, so no other of ours is mined either: who changed the owners is on the Safe.
            this.settled(rec)
            this.setFinalize(rec, null)
            this.store.save()
            console.log(`[guardian-recovery] ${tag} the finalize that did not finish the recovery is final in block ${step.seen.block}: the Safe is read again`)
          } else if (step.seen.kind === 'done') await this.recovered(acc, rec, step.seen.block, tag)
          else if (step.seen.kind === 'taken' && rec.state === 'taken') {
            // Said the first time. This block is later: nothing older than it counts from here on.
            this.settled(rec)
            this.store.save()
          } else if (step.seen.kind === 'taken') {
            rec.state = 'taken'
            this.settled(rec)
            delete rec.others
            // The owners are someone else's now, and that is final: a finished recovery kept apart no longer describes them.
            // Settled here, and said, rather than left behind; the `taken` record keeps the lock.
            this.supersedeDone(acc, tag)
            this.store.save()
            logErr('[alert]', `${tag} chain ${rec.chainId}: held by others, and final at block ${step.seen.block}: the owners are ${step.seen.owners.map(shortAddress).join(',')}, none of them known for this account, after a recovery for ${shortAddress(rec.owner)}; the account stays locked`)
          } else this.recoveryEnded(acc, rec, step.seen, tag)
          break
        case 'unsettled':
          // It waited on chain, and is not there with the signed nonce unspent: a reorg took it, or this node is behind.
          if (rec.taken || (rec.state !== 'waiting' && rec.state !== 'done')) break
          rec.lostAt ??= new Date().toISOString()
          if (Date.now() - Date.parse(rec.lostAt) > RECOVERY_UNSETTLED_MS) {
            // As a request whose send is in doubt: kept with its lock, and the file may ask for the same recovery again once the
            // first transaction is pending nowhere (retryableRecovery).
            Object.assign(rec, { state: 'sending', executeAfter: '0', reported: 'stale' })
            delete rec.lostAt
            delete rec.doneAt
            logErr('[alert]', `recovery request for ${tag}: it waited on chain and is gone since ${RECOVERY_UNSETTLED_MS / 60_000} min, its nonce unspent; account locked, the file can ask for the same one again${rec.txHash ? ` (tx ${shortAddress(rec.txHash)})` : ''}`)
          }
          this.store.save()
          break
        case 'stale':
        case 'reverted':
        case 'void':
          // Reported once (the mark is on the record, so a restart does not report it again); a revert can follow a stale.
          if (rec.reported !== step.kind) {
            rec.reported = step.kind
            this.store.save()
            const why = step.kind === 'void' ? `the file ${shortAddress(rec.guardian)} is no longer a guardian there (or the module is off); it would sign again once it is` : step.kind === 'reverted' ? `its transaction ${shortAddress(rec.txHash!)} reverted` : `not seen on chain after ${RECOVERY_UNSETTLED_MS / 60_000} min${rec.txHash ? ` (tx ${shortAddress(rec.txHash)} not mined)` : ' (no transaction hash recorded)'}`
            logErr('[alert]', `recovery request for ${tag} chain ${rec.chainId}: ${why}; the file's signature stays valid until the module nonce moves, so the record and the owner-set lock are kept until the module nonce moves`)
          }
          break
        case 'foreign':
          if (!this.recoveryForeignSeen.has(`${acc.accountKey}:${step.executeAfter}`)) {
            this.recoveryForeignSeen.add(`${acc.accountKey}:${step.executeAfter}`)
            logErr('[alert]', `${tag}: a recovery for other owners (${step.newOwners.map(shortAddress).join(',')}) waits until ${new Date(Number(step.executeAfter) * 1000).toISOString()}; not finalized by Mamoru`)
          }
          break
        default:
          break
      }
    } catch (e) {
      logErr(`[guardian-recovery] ${tag}:`, e)
      if (acc.guardianRecovery === rec) this.tellUnknown(rec, tag, 'the pass that asks for it failed, and the log says why')
    }
    if (acc.guardianRecovery === rec) this.noteLate(rec, tag)
  }

  /**
   * An end that nothing settles, and an account locked by it: told an hour after it is not known, and then every day. `owners`: its request is gone and no event
   * of the module says how, which is told at once the first time. That is not a cancel until the module says so: a finished one whose passkey put an owner from
   * before back looks the same.
   */
  private tellUnknown(rec: RecoveryRecord, tag: string, why: string, owners?: readonly string[]): void {
    const first = !!owners && rec.reported !== 'unsaid'
    const [since, every] = rec.toldAt ? [rec.toldAt, RECOVERY_NOT_BOUND_EVERY_MS] : [rec.unknownAt, RECOVERY_FINAL_LATE_MS]
    if (!first && (!since || Date.now() - Date.parse(since) < every)) return
    if (first) rec.reported = 'unsaid'
    rec.toldAt = new Date(Date.now()).toISOString()
    if (first) logErr(`[alert] recovery on ${tag} chain ${rec.chainId}: account locked, asked again every minute; the owners are ${owners.map(shortAddress).join(',')} (${toLookAt(rec)}):`, `gone, and not known how it ended (${why})`)
    else logErr(`[alert] recovery on ${tag} chain ${rec.chainId}: still not known how it ended, account locked (${toLookAt(rec)}):`, why)
    // After it: one that is not stored is told again by the next process, and one that is stored and was not told never is.
    this.store.save()
  }

  /** What the record has of our finalizes. The report that one was late goes with the last of them: the next one has its own. */
  private setFinalize(rec: RecoveryRecord, finalize: Finalize | null): void {
    if (finalize) rec.finalize = finalize
    else {
      delete rec.finalize
      if (rec.reported === 'not-final') delete rec.reported
    }
  }

  /**
   * Spec 018 RC-31: the home is recovered, and that is final. Bound once every Safe of the account shows it. Only accounts whose
   * one Safe is the home are recovered here: one that has another by now, or whose address on Ethereum cannot be read, stays
   * home ready, with its lock.
   */
  private async recovered(acc: AccountState, rec: RecoveryRecord, block: number, tag: string): Promise<string | null> {
    // A move from Ethereum sent before the recovery finished can still create the Safe there, owned by the lost passkey: with
    // one in flight, "no Safe there" is not known yet. Asked before the chain is read, so one that lands in between is seen,
    // and before anything is dropped: what is dropped there is part of what says that a move is under way.
    let waits = await (this.siblingBackup?.busy(acc.accountKey) ?? Promise.resolve(false)).then(
      (moving) => (moving ? 'a move from Ethereum is under way' : null),
      (e) => {
        logErr(`[guardian-recovery] ${tag}: whether a move from Ethereum is under way could not be read:`, e)
        return 'whether a move from Ethereum is under way could not be read'
      },
    )
    // Once, before the other Safes are looked at: a set-up on Ethereum that a lost signer prepared goes with the rest.
    if (rec.state !== 'home_ready') await this.dropSigned(acc, rec)
    if (acc.guardianRecovery !== rec) return null
    if (!waits) {
      const there = this.oneSafe(acc) ? await this.onEthereum(acc, rec.owner) : 'others'
      waits = there === 'clear' ? null : there === 'unread' ? UNREAD_ON_ETHEREUM : 'the account has another Safe'
    }
    if (acc.guardianRecovery !== rec) return null
    if (waits === UNREAD_ON_ETHEREUM && rec.homeReadyAt && Date.now() - Date.parse(rec.homeReadyAt) > RECOVERY_NONCE_LOST_MS && this.inScope(acc, 'guardian_recovery')) {
      await this.siblingBackup?.spendLost(acc.accountKey).catch((e) => logErr(`[guardian-recovery] ${tag}: a nonce the network lost on Ethereum could not be spent:`, e))
      if (acc.guardianRecovery !== rec) return null
    }
    const state = waits ? 'home_ready' : 'bound'
    if (rec.state === state) return waits
    // Either one opens the account to the new passkey, and it was all read a while ago: nothing is waited for between this answer and the write.
    const gone = await this.guardianRecoveryRelay().notOwner(rec, block)
    if (acc.guardianRecovery !== rec) return null
    if (gone) return gone
    rec.state = state
    rec.finalBlock = Math.max(rec.finalBlock ?? 0, block)
    delete rec.taken
    if (state === 'home_ready') rec.homeReadyAt = new Date(Date.now()).toISOString()
    else delete rec.notBoundAt
    this.settled(rec)
    // An earlier recovery's passkey is no owner any more: nothing is left to tell of it.
    delete acc.guardianRecoveryDone
    this.store.save()
    logErr('[alert]', `recovery of ${tag} chain ${rec.chainId} ${waits ? `home ready, not complete: ${waits}` : 'complete'}; final block ${block} shows the new passkey ${shortAddress(rec.owner)} as the one owner; what the earlier signers had approved is dropped, ${waits ? 'the lock stays' : 'the lock is released once the app knows it'}`)
    return waits
  }

  /** What a kept block showed is known now, or gone: a later wait for a final block is another one, and is reported again. */
  private settled(rec: RecoveryRecord): void {
    delete rec.seen
    if (rec.reported === 'not-final') delete rec.reported
  }

  /** Providers that name different blocks of one number: said once for a kept block, whether they were outvoted or it is open. */
  private noteDisputed(rec: RecoveryRecord, step: RecoveryStep, tag: string): void {
    if (!('disputed' in step) || !step.disputed || !rec.seen || rec.seen.disputed) return
    // Held by others, each later block is kept in its turn: whoever was outvoted on the first is not said again for each.
    if (rec.state === 'taken' && step.kind !== 'unread') return
    rec.seen.disputed = true
    this.store.save()
    logErr('[alert]', `recovery on ${tag}: providers disagree on block ${rec.seen.block} (${rec.seen.kind}), ${step.kind === 'unread' ? 'nothing settled, account locked' : `outvoted, it is ${step.kind}`}: ${step.disputed}`)
  }

  /** The recovery ended with no new owner alone on the home, and that is final: the lock is free. */
  private recoveryEnded(acc: AccountState, rec: RecoveryRecord, seen: SeenAt, tag: string): void {
    if (seen.kind === 'cancelled') {
      console.log(`[guardian-recovery] ${tag} recovery cancelled on chain: ${acc.guardianRecoveryDone ? 'the finished one before it stays' : 'lock released'}`)
      this.noteEnded(acc, rec, 'cancelled')
      this.endRecoveryAttempt(acc)
      this.store.save()
      return
    }
    // Its new passkey is an owner among others: it acted outside Mamoru before any block that shows it alone was seen, or was
    // added after a cancel. Not a recovery to bind (RC-51), and an approving signer of the account is there (RC-38). The
    // finished one before it is not brought back: this one changed the owners after it.
    this.supersedeDone(acc, tag)
    this.noteEnded(acc, rec, 'changed')
    this.endRecoveryAttempt(acc)
    this.store.save()
    logErr('[alert]', `${tag} chain ${rec.chainId}: no recovery waits, lock released, not bound: the new passkey ${shortAddress(rec.owner)} is not the one owner (${seen.owners.map(shortAddress).join(',')}); if it does not sign in it has to be linked to the account by hand`)
  }

  private noteEnded(acc: AccountState, rec: RecoveryRecord, how: EndedRecovery['how']): void {
    const { chainId, safe, owner, module, requestedAt, executeAfter } = rec
    acc.guardianRecoveryEnded = { chainId, safe, owner, ...(module ? { module } : {}), requestedAt, executeAfter, how }
  }

  private supersedeDone(acc: AccountState, tag: string): void {
    if (!acc.guardianRecoveryDone) return
    console.log(`[guardian-recovery] ${tag} the earlier finished recovery to ${shortAddress(acc.guardianRecoveryDone.owner)} is superseded by the owner change`)
    delete acc.guardianRecoveryDone
  }

  /**
   * Spec 018 RC-38: no owner is one the account had, and the request may still land, or landed in a block that is not final yet:
   * the person is told, and ops once. The record goes on by its own rules, and a finished recovery before it stays.
   */
  private noteOthers(rec: RecoveryRecord, step: RecoveryStep, tag: string): void {
    if (step.kind === 'held' || step.kind === 'final' || rec.state === 'taken') return
    // It says nothing of who the owners are.
    if (step.kind === 'unread' && !step.others) return
    if (step.kind === 'seen' && step.seen.kind === 'failed') return
    const landed = step.kind === 'seen' && step.seen.kind === 'taken'
    const others = landed ? step.seen.owners : 'others' in step ? step.others : undefined
    if (!!others === !!rec.others) return
    if (others) rec.others = true
    else delete rec.others
    this.store.save()
    if (others) logErr('[alert]', `${tag} chain ${rec.chainId}: held by others${landed ? ' (in a block not final yet)' : ''}: the owners are ${others.map(shortAddress).join(',')}, none of them known for this account, ${landed ? `after a recovery for ${shortAddress(rec.owner)}` : step.kind === 'unread' ? 'and a finalize of ours has no outcome yet' : `and the recovery to ${shortAddress(rec.owner)} never landed; its signed request can still land`}, so the account stays locked`)
  }

  /**
   * Reports once a recovery whose block, or whose finalize, is not settled after RECOVERY_FINAL_LATE_MS, whatever keeps it from
   * being; and a home ready that is not bound after as long, every day and with what it waits for: nothing else says so.
   */
  private noteLate(rec: RecoveryRecord, tag: string, waits?: string | null): void {
    if (rec.state === 'bound') return
    if (rec.state === 'home_ready') {
      if (!rec.homeReadyAt) {
        // Left by a version that did not write it: counted from now.
        rec.homeReadyAt = new Date(Date.now()).toISOString()
        this.store.save()
      }
      const late = Date.now() - Date.parse(rec.homeReadyAt) > RECOVERY_FINAL_LATE_MS
      if (!late || (rec.notBoundAt && Date.now() - Date.parse(rec.notBoundAt) < RECOVERY_NOT_BOUND_EVERY_MS)) return
      rec.notBoundAt = new Date(Date.now()).toISOString()
      const why = `${waits ?? 'the last look at the other Safes failed'}; home ready since ${rec.homeReadyAt}`
      if (rec.denied) logErr(`[alert] recovery on ${tag} not complete, account locked (${toLookAt(rec)}):`, why)
      else logErr('[alert]', `recovery on ${tag} not complete, account locked: ${why}`)
      this.store.save()
      return
    }
    if (rec.state === 'done' && !rec.doneAt) {
      // Left by a version that did not write it: counted from now, or it would never be late.
      rec.doneAt = new Date(Date.now()).toISOString()
      this.store.save()
    }
    // Told by the pass itself, with what to look at.
    if (rec.toldAt || rec.unknownAt) return
    const since = rec.state === 'done' ? rec.doneAt : (rec.seen?.at ?? rec.finalize?.at)
    if (!since || rec.reported === 'not-final' || Date.now() - Date.parse(since) <= RECOVERY_FINAL_LATE_MS) return
    rec.reported = 'not-final'
    // Once denied, what cannot be read any more of the block that is kept may never be: told every day too.
    if (rec.denied) rec.toldAt = new Date(Date.now()).toISOString()
    logErr('[alert]', `recovery on ${tag} chain ${rec.chainId}: ${rec.seen?.kind ?? (rec.state === 'done' ? 'done' : `finalize ${shortAddress(rec.finalize?.txs.at(-1) ?? '?')} sent`)} since ${since}, and the block that shows it is not known to be final yet: the account stays locked${rec.state === 'done' ? `, and the new passkey ${shortAddress(rec.owner)} cannot sign in` : ''}`)
    this.store.save()
  }

  /** otto/mamoru#512: when the recovery watch last read every Safe it holds without a failure (GET /recoveries). */
  private recoveryWatchPassAt: string | null = null
  /** otto/mamoru#512: per account and recovery module, the last full read of its Safe there that succeeded (kept in memory; GET /recoveries `checkedAt`). */
  private readonly recoveryWatchChecked = new Map<string, string>()

  /** otto/mamoru#512: the request on chain is the one this operator relayed for the account (its record names it). */
  private relayedRecovery(acc: AccountState, r: RecoveryRequest): boolean {
    if (r.newOwners.length !== 1) return false
    return [acc.guardianRecovery, acc.guardianRecoveryDone].some(
      (rec) =>
        !!rec &&
        rec.chainId === this.cfg.chainId &&
        isAddressEqual(getAddress(rec.safe), getAddress(acc.ctx.address)) &&
        isAddressEqual(r.newOwners[0]!, getAddress(rec.owner)) &&
        (rec.executeAfter === r.executeAfter.toString() || rec.state === 'sending'),
    )
  }

  /**
   * otto/mamoru#512: every few minutes, each Safe this operator holds on its chain: does a recovery module hold a
   * request for it? Relayed by Mamoru or started straight on chain by whoever holds the recovery file, it is recorded
   * (recovery-watch.ts: first seen, then cancelled or finalized as the chain shows) and served to the Worker (GET
   * /recoveries), which alerts ops and shows the owner the banner with the cancel. Read only, and for every account
   * whatever its /ops flags: a request is a threat whether or not the account may start one in the app. One call per Safe
   * and module with nothing pending; the full read only while a request waits or one was pending. Each module on its own
   * (otto/mamoru#615): one that did not answer changes nothing of its entries and leaves the pass incomplete, and the others go
   * on. The same pass reports a module on the Safe that Mamoru does not know, which no read here can vouch for. How those that are gone
   * ended is searched for last, once what waits was read for every account: a search can be long.
   */
  async tickRecoveryWatch(now: () => number = Date.now): Promise<void> {
    if (!this.cfg.registry.recoveryModules.length) return
    let complete = await this.checkRecoveryModules()
    // otto/mamoru#607: the one-call check of every Safe with nothing pending, batched in Multicall3; what is missing from
    // the batch's answer is read on its own below, as before.
    const quiet = Object.values(this.store.state.accounts)
      .filter((a) => a.ctx.chainId === this.cfg.chainId && !(a.recoveryWatch ?? []).some((e) => e.status === 'pending'))
      .map((a) => getAddress(a.ctx.address) as Address)
    const batched = await watchMany(this.client, quiet, this.cfg.registry).catch((e) => {
      logErr('[recovery-watch] batch:', e)
      return new Map<Address, WatchRead>()
    })
    // One question for the final block a pass, and only when a request ended a short while ago.
    let final: Promise<bigint | null> | undefined
    const finalNow = () => (final ??= this.client.getBlock({ blockTag: 'finalized' }).then((b) => b.number))
    this.watchEvents.begin()
    const gone: WatchPass[] = []
    for (const acc of Object.values(this.store.state.accounts)) {
      if (acc.ctx.chainId !== this.cfg.chainId) continue
      const safe = getAddress(acc.ctx.address) as Address
      const tag = `${acc.accountKey.slice(0, 8)} ${shortAddress(safe)}`
      let next = acc.recoveryWatch ?? []
      let changed = false
      let modules: SafeModules | null = null
      try {
        const first = batched.get(safe)
        // Only what the batch did not answer.
        const alone = !first || first.unread.length ? await watchOne(this.client, safe, this.cfg.registry, first?.unread) : null
        const unread = alone?.unread ?? []
        if (unread.length) {
          complete = false
          logErr('[recovery-watch]', `${tag}: whether a recovery waits was not read on ${unread.join(',')}`)
        }
        modules = first?.modules ?? alone?.modules ?? null
        // First, whether the block that says how each one ended is still the chain's.
        const stands = new Set<string>()
        const against: string[] = []
        const deniedNow = new Set<string>()
        const key = watchKey
        for (const [i, e] of next.entries()) {
          if (openEntry(e) || e.final || !e.endedIn || now() - endKnown(e) > RECOVERY_FINAL_ASK_MS) continue
          const { block, hash } = e.endedIn
          // The final number first: a header read before it could be of a block that was replaced before that height was final.
          const until = await finalNow().catch(() => null)
          const there = await this.client.getBlock({ blockNumber: BigInt(block) }).then((b) => b.hash).catch(() => null)
          if (there === null) {
            complete = false
            logErr('[recovery-watch]', `${tag}: block ${block}, where the recovery on ${watchedModule(e)} ended, was not read`)
            continue
          }
          if (there === hash) stands.add(key(e))
          if (there === hash && (until === null || until < BigInt(block))) continue
          const said = there === hash && (await this.endSaid(e))
          if (typeof said === 'string') {
            logErr('[recovery-watch]', `${tag}: that the recovery on ${watchedModule(e)} was ${e.status} in block ${block} is not confirmed yet: ${said}`)
            continue
          }
          if (said) next = next.with(i, { ...e, final: true })
          else {
            next = next.with(i, { ...undoEnd(e, now()), ...(there === hash ? { denied: alsoDenied(e.denied, e.endedIn.tx) } : {}) })
            if (there === hash) deniedNow.add(key(e))
            if (there === hash) against.push(`recovery request on ${tag} chain ${e.chainId} module ${shortAddress(watchedModule(e))}: two independent providers do not have the event of its end (${e.status}, block ${block}): open again, look at it on chain`)
          }
          changed = true
        }
        const openOn = next.filter(openEntry).map(watchedModule)
        const reads: { read: GuardianRead; block?: EndBlock & { time: number } }[] = []
        const modulesToRead = new Set([...openOn, ...(first?.waiting ?? []), ...(alone?.waiting ?? [])])
        // With one pending, its module is read in full whatever it holds now; a second request, on another module, is a request too.
        for (const module of modulesToRead) {
          const { read, block } = await this.readInBlock(safe, module)
          if (read.kind === 'unread') {
            complete = false
            logErr('[recovery-watch]', `${tag}: the recovery on ${module} was not read: ${read.error}`)
          } else this.recoveryWatchChecked.set(`${acc.accountKey} ${module}`, new Date(now()).toISOString())
          reads.push({ read, block })
        }
        if (!reads.length) {
          if (!next.length) continue
          // Nothing waits and nothing was pending: only ended entries old enough are dropped.
          reads.push({ read: { kind: 'none' } })
        }
        const events: WatchEvent[] = []
        for (const { read, block } of reads) {
          const lost = new Set<string>()
          if (read.kind === 'safe' && block) for (const e of next) if (openEntry(e) && isAddressEqual(watchedModule(e), read.module) && read.recoveryNonce < BigInt(e.recoveryNonce) && (await this.seenOffChain(e, block))) lost.add(key(e))
          const where: Parameters<typeof stepWatch>[2] = { chainId: this.cfg.chainId, safe, waitOf: (m) => (this.recoveryModulesKnown.has(getAddress(m)) ? recoveryModulePin(m, this.cfg.registry)?.waitSeconds : undefined), nowMs: now(), ours: (r) => this.relayedRecovery(acc, r), block, stands: (e) => stands.has(key(e)), lost: (e) => lost.has(key(e)) }
          const step = stepWatch(next, read, where)
          if (step.behind) {
            complete = false
            logErr('[recovery-watch]', `${tag}: block ${block?.block} says less of the recoveries on ${read.kind === 'safe' ? read.module : '?'} than what is known: nothing is taken from it`)
          }
          next = step.next
          changed ||= step.changed
          events.push(...step.events)
        }
        const pass: WatchPass = { acc, tag, next, changed, events, against, deniedNow, reads }
        if (next.some((e) => e.status === 'ended')) gone.push(pass)
        else this.keepWatch(pass)
      } catch (e) {
        complete = false
        logErr(`[recovery-watch] ${tag}:`, e)
      } finally {
        // Last, and on its own: what is said of the Safe's modules never keeps a request from being recorded and alerted.
        try {
          this.noteModules(acc, modules, tag)
        } catch (e) {
          logErr(`[recovery-watch] ${tag}: modules:`, e)
        }
      }
    }
    // Each on its own: what was read of a Safe is told and kept, whatever fails in the search.
    for (const pass of gone) {
      for (const step of [() => this.searchEnds(pass, now), async () => (this.keepWatch(pass), true)]) {
        const whole = await step().catch((e) => (logErr(`[recovery-watch] ${pass.tag}:`, e), false))
        complete &&= whole
      }
    }
    if (complete) this.recoveryWatchPassAt = new Date(now()).toISOString()
  }

  /** How each request of a Safe that is gone ended, by its module's events. False: of one of them they do not say it. */
  private async searchEnds(p: WatchPass, now: () => number): Promise<boolean> {
    const { tag } = p
    let complete = true
    for (const [i, e] of p.next.entries()) {
      if (e.status !== 'ended') continue
      const of = p.reads.find((r) => r.read.kind === 'safe' && isAddressEqual(r.read.module, watchedModule(e)))
      const end: WatchEnd = of?.block ? await this.recoveryEnd(e, of.block) : { why: 'the Safe was not read', entry: e }
      if (end.entry !== e) Object.assign(p, { next: p.next.with(i, end.entry), changed: true })
      if ('why' in end && !end.dropped) {
        complete = false
        // Known, and not final yet for who else has to say it: nobody has to look.
        if (end.early) p.events = p.events.filter((ev) => ev.kind !== 'ended' || watchKey(ev.entry) !== watchKey(e))
        logErr('[recovery-watch]', `${tag}: how the recovery on ${shortAddress(watchedModule(e))} (due ${e.executeAfter}) ended is not known: ${end.why}`)
        continue
      }
      const { undone, ...rest } = end.entry
      const known: WatchedRecovery = { ...rest, foundAt: new Date(now()).toISOString(), ...('how' in end ? { status: end.how, endedIn: end.in } : { status: 'dropped' }) }
      Object.assign(p, { next: p.next.with(i, known), changed: true, events: p.events.filter((ev) => ev.kind !== 'ended' || watchKey(ev.entry) !== watchKey(e)) })
      if (undone?.told !== known.status) p.events.push({ kind: known.status as 'cancelled' | 'finalized' | 'dropped', entry: known })
      const other = of && 'how' in end && ownersAgainst(e, end.how, of.read as Extract<GuardianRead, { kind: 'safe' }>)
      if (other) p.against.push(`recovery request on ${tag} chain ${e.chainId} module ${shortAddress(watchedModule(e))}: ${end.how} by its event, but ${other} (look at it on chain)`)
    }
    return complete
  }

  /** What one pass found of a Safe, told and then kept. */
  private keepWatch({ acc, tag, next, changed, events, against, deniedNow }: WatchPass): void {
    if (!changed) return
    if (next.length) acc.recoveryWatch = next
    else delete acc.recoveryWatch
    // Told before it is kept: a save that fails never costs the alert of a request.
    for (const ev of events) {
      const e = ev.entry
      // One alert for the two: `against` says it, and why.
      if (ev.kind === 'ended' && deniedNow.has(watchKey(e))) continue
      const when = (s: string) => new Date(Number(s) * 1000).toISOString()
      const on = `on ${tag} chain ${e.chainId} module ${shortAddress(watchedModule(e))}`
      if (ev.kind === 'started' || ev.kind === 'waits again') logErr('[alert]', `recovery request ${ev.kind === 'started' ? '' : 'waits again (its end did not stay) '}${on}${e.ours ? ' (relayed by Mamoru)' : ' (NOT relayed by Mamoru)'}: new owners ${e.newOwners.map(shortAddress).join(',')} after ${when(e.executeAfter)}; the live passkey can cancel until then`)
      else if (ev.kind === 'ended') logErr('[alert]', `recovery request gone, and not known how it ended (asked again on every pass; look at it on chain) ${on} (due ${when(e.executeAfter)})`)
      else if (ev.kind === 'dropped') logErr('[alert]', `recovery request gone with the block it was in, which a reorg replaced ${on} (due ${when(e.executeAfter)}): it can still land again`)
      else if (ev.kind === 'waits after its end') logErr('[alert]', `recovery request waits on chain after it was ${e.status} for good (look at it on chain) ${on} (due ${when(e.executeAfter)})`)
      else logErr('[alert]', `recovery request ${on} (due ${when(e.executeAfter)}) ${ev.kind}`)
    }
    for (const l of against) logErr('[alert]', l)
    this.store.save()
  }

  /** What a Safe holds on a module, in the latest block and by its hash; asked twice, for the node of the second read can lack the block of the first. */
  private async readInBlock(safe: Address, module: Address): Promise<{ read: GuardianRead; block?: EndBlock & { time: number } }> {
    for (let again = true; ; again = false) {
      try {
        const { number, hash, timestamp } = await this.client.getBlock()
        if (number === null || hash === null) throw new Error('the latest block has no number or hash')
        const read = await this.guardianRecoveryRelay().read(safe, hash, module)
        if (read.kind !== 'unread' || !again) return { read, block: { block: Number(number), hash, time: Number(timestamp) } }
      } catch (e) {
        if (!again) return { read: { kind: 'unread', error: e instanceof Error ? e.message.split('\n')[0]! : String(e) } }
      }
    }
  }

  /**
   * Whether what an entry was seen with, a nonce above the one of this later block, was of a block that is not the chain's any more. One
   * that a version from before kept has no block: an hour of chain after it was seen, that nonce was never this chain's.
   */
  private async seenOffChain(e: WatchedRecovery, block: { time: number }): Promise<boolean> {
    if (!e.waitedIn) return block.time * 1000 - Date.parse(e.firstSeenAt) >= RECOVERY_EVENTS_UNMARKED_S * 1000
    const there = await this.client.getBlock({ blockNumber: BigInt(e.waitedIn.block) }).then((b) => b.hash).catch(() => null)
    return there !== null && there !== e.waitedIn.hash
  }

  /**
   * otto/mamoru#613: how a request that is gone ended, by its module's own events, from where it was last seen to wait to the block that
   * no longer has it, or why they do not say. `dropped`: it never landed on this chain. `entry`: it, with the nonce and the block that two
   * independent providers say it landed with, when a version from before read another one.
   */
  private async recoveryEnd(e: WatchedRecovery, block: EndBlock & { time: number }): Promise<WatchEnd> {
    const [module, safe, search, relay] = [watchedModule(e), getAddress(e.safe) as Address, this.watchEvents, this.guardianRecoveryRelay()]
    const from = async () => (e.waitedIn ? search.margin(e.waitedIn.block) : search.before(Date.parse(e.firstSeenAt), block))
    const said = await relay.endByEvents(search, { module, safe, of: `${e.executeAfter} ${e.waitedIn?.block}`, from, to: block.block, denied: e.denied }, (events) => endInEvents(e, events))
    if ('found' in said) return { ...said.found, entry: e }
    const { why, events, no, early } = said
    if (no) return { why, entry: { ...e, denied: alsoDenied(e.denied, no.in.tx) } }
    if (early) return { why, entry: e, early }
    try {
      const { as, other } = landings(e, events)
      if (as && !e.waitedIn) {
        const told = this.cfg.recoveryWitnesses === 'none' ? [as] : await relay.toldEvents(as.transactionHash!)
        const landed = told && landings(e, told).as
        const entry = landed ? { ...e, recoveryNonce: (landed.args!.nonce! + 1n).toString(), waitedIn: { block: Number(landed.blockNumber), hash: landed.blockHash! } } : e
        const how = endInEvents(entry, landed ? events : events.filter((l) => l.transactionHash !== as.transactionHash))
        return how && !e.denied ? { ...how, entry } : { why, entry }
      }
      if (other) return { why: 'another request landed with the nonce it was read with', entry: e, dropped: !!e.waitedIn && (await this.seenOffChain(e, block)) }
      return { why: as ? `an event says that it landed with the nonce ${as.args!.nonce}, and it was read with ${BigInt(e.recoveryNonce) - 1n}` : why, entry: e }
    } catch (err) {
      return { why: `${why}; ${err instanceof Error ? err.message.split('\n')[0]! : String(err)}`, entry: e }
    }
  }

  /** Whether two independent providers have the event that ended an entry, each by the receipt of its transaction in a block that is final for it. A string: not known. */
  private async endSaid(e: WatchedRecovery): Promise<boolean | string> {
    const { tx, block, hash } = e.endedIn!
    if (this.cfg.recoveryWitnesses === 'none') return true
    try {
      const end = endInEvents(e, (await this.guardianRecoveryRelay().toldEvents(tx as Hex, BigInt(block))) ?? [])
      return !!end && end.how === e.status && end.in.hash === hash
    } catch (err) {
      return err instanceof Error ? err.message.split('\n')[0]! : String(err)
    }
  }

  /** The searches of the watch: a relayed recovery has its own (guardian-recovery.ts). */
  private get watchEvents(): RecoveryEvents {
    return (this.watchEventsHeld ??= new RecoveryEvents(this.client, (seconds) => Number(this.toBlocks(seconds))))
  }
  private watchEventsHeld: RecoveryEvents | null = null

  /** The registry's recovery modules whose code was read and is the pinned one, this boot. */
  private readonly recoveryModulesKnown = new Set<Address>()
  /** What was reported of the others, this boot: not answered, or another code than the pinned one. */
  private readonly recoveryModulesFailed = new Set<string>()

  /**
   * otto/mamoru#615: at boot, and on every pass until each has answered: the code of each recovery module of the registry, which
   * must be the pinned one and have its wait. Every date the watch gives comes from it, and nobody sets up a recovery on another.
   * Reported once per module for a node that does not answer and once for another code: the first never hides the second. True
   * once all of them are known.
   */
  async checkRecoveryModules(): Promise<boolean> {
    for (const { address: module, waitSeconds } of this.cfg.registry.recoveryModules) {
      if (this.recoveryModulesKnown.has(getAddress(module))) continue
      try {
        await readRecoveryWait(this.client as unknown as GuardianClient, module, this.cfg.registry)
        this.recoveryModulesKnown.add(getAddress(module))
        console.log(`[recovery-watch] chain ${this.cfg.chainId} module ${shortAddress(module)}: the pinned code, ${waitText(waitSeconds)}`)
      } catch (e) {
        const other = e instanceof RecoveryModuleCodeError
        if (this.recoveryModulesFailed.has(`${module} ${other}`)) continue
        this.recoveryModulesFailed.add(`${module} ${other}`)
        logErr('[alert]', `recovery module ${shortAddress(module)} of chain ${this.cfg.chainId} ${other ? 'did not check out' : 'was not read'}: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}; asked again on every pass`)
      }
    }
    return this.recoveryModulesKnown.size === this.cfg.registry.recoveryModules.length
  }

  /** otto/mamoru#615: a module on the Safe that Mamoru does not know, or a second recovery module, reported when it changes. `on` null: not read, nothing is said. */
  private noteModules(acc: AccountState, on: SafeModules | null, tag: string): void {
    if (!on) return
    const problem = moduleProblem(on, this.cfg.registry)
    if (problem === (acc.moduleProblem ?? null)) return
    if (problem) acc.moduleProblem = problem
    else delete acc.moduleProblem
    // Told before it is saved: a save that fails costs a repeat after a restart, never the alert.
    // Kept whole, for it is compared; a whole address is redacted from the log.
    logErr('[alert]', problem ? `${tag} chain ${this.cfg.chainId} has ${problem.replace(/0x[0-9a-fA-F]{40}/g, shortAddress)}. A module acts for the Safe without its owners, and "no recovery waits" says nothing of these` : `${tag} chain ${this.cfg.chainId}: the modules on the Safe are the ones Mamoru knows again`)
    this.store.save()
  }

  /** otto/mamoru#512: GET /recoveries. Every request the watch holds (pending and recently ended), with its account. */
  recoveriesView(now: () => number = Date.now): RecoveriesView {
    const requests = Object.values(this.store.state.accounts).flatMap((acc) => (acc.recoveryWatch ?? []).map((e) => reportedEntry(e, acc.accountKey, this.recoveryWatchChecked.get(`${acc.accountKey} ${watchedModule(e)}`) ?? null)))
    return { chainId: this.cfg.chainId, generatedAt: new Date(now()).toISOString(), passAt: this.recoveryWatchPassAt, requests }
  }

  siblingCapUsd(ctx: AccountContext): bigint | null {
    const acc = this.store.state.accounts[ctx.accountKey]
    if (!acc) return null
    if (this.onV4(acc) && acc.oneAuth?.capUsd) return BigInt(acc.oneAuth.capUsd)
    return v4CapUsdOf(this.capFor(acc))
  }

  capFor(acc: AccountState): bigint {
    return this.capOf(acc).cap
  }

  /**
   * The per-account cap at Start and where it came from: the account's own cap (otto/mamoru#26), else its engine
   * settings (spec 006: canary, else environment), else configured, else the code default. `emergency`: the local
   * emergency file or MAMORU_CAP_USDC.
   */
  capOf(acc: AccountState): { cap: bigint; source: CapSource } {
    // With settings, they are the whole answer (the env override is already merged into them, and an account cap is
    // dropped under it): no fall-through to the env cap.
    const s = this.cfg.settings?.forAccount(acc.accountKey)
    if (!s) return this.cfg.capUsdc !== undefined ? { cap: this.cfg.capUsdc, source: 'emergency' } : { cap: LIVE_CAP_USDC, source: 'default' }
    const own = s.accountCapUsdc ?? null
    const cap = own !== null ? BigInt(own) * 1_000_000n : (capBaseUnits(s.settings) ?? LIVE_CAP_USDC)
    // The same rule as the boot check on MAMORU_CAP_USDC, for pulled settings and account caps alike: a cap above the
    // default needs depth sizing actually applied to this account, which happens under a target-weights policy only.
    // Otherwise the account keeps the default cap and the status names it.
    if (cap > LIVE_CAP_USDC && (!s.settings.depth || this.policyOf(acc).allocation !== 'target-weights')) {
      // otto/mamoru#453: the cap only sizes entries; while this chain takes none for the account, the refusal is listed
      // (settingsStatus) but not paged, and it pages again once entries reopen.
      if (this.entriesClosed(acc)) this.capPaged.delete(acc.accountKey)
      else if (!this.capPaged.has(acc.accountKey)) {
        this.capPaged.add(acc.accountKey)
        console.log(`[alert] engine settings: ${own !== null ? 'account cap' : 'cap'} ${fmtUsdc(cap)} refused for ${acc.accountKey.slice(0, 8)} (${s.settings.depth ? `policy ${this.policyOf(acc).policyId} cannot size entries to depth` : 'depth sizing is off'}); default cap kept`)
      }
      this.capRefused.add(acc.accountKey)
      return { cap: LIVE_CAP_USDC, source: 'default' }
    }
    this.capRefused.delete(acc.accountKey)
    this.capPaged.delete(acc.accountKey)
    const source: CapSource =
      own !== null ? 'override' : s.source === 'local' || s.override.includes('capUsdc') ? 'emergency' : s.settings.capUsdc === null ? 'default' : s.canary ? 'canary' : 'env'
    return { cap, source }
  }

  /** Accounts whose pulled cap was refused by capFor; reported in /metrics. */
  private readonly capRefused = new Set<string>()
  /** otto/mamoru#453: the accounts whose cap refusal was paged (once each, while entries are open). */
  private readonly capPaged = new Set<string>()

  /**
   * otto/mamoru#453: whether this account's engine settings close new entries into this operator's chain: a `chainExit`
   * of it, or an `entryPause` of it that has not ended. Depth and cap pages are noise then (no new money goes there);
   * they come back by themselves when the settings reopen the chain.
   */
  private entriesClosed(acc: AccountState): boolean {
    const s = this.cfg.settings?.forAccount(acc.accountKey)?.settings
    if (!s) return false
    const chain = this.cfg.chainId
    if ((s.chainExit ?? []).some((e) => e.chainId === chain)) return true
    const now = Math.floor(Date.now() / 1000)
    return (s.entryPause ?? []).some((e) => e.chainId === chain && e.until > now)
  }

  /**
   * The cap an activation runs under: the current one, never above the cap its signed summary named. An approval
   * prepared or armed before spec 006 carries no cap: it was signed under LIVE_CAP_USDC (the default; above it the
   * operator would not have started without MAMORU_DEPTH), so that is its ceiling, never the current cap.
   */
  activationCap(acc: AccountState, signed?: string): bigint {
    const now = this.capFor(acc)
    const ceiling = signed && /^[0-9]+$/.test(signed) ? BigInt(signed) : LIVE_CAP_USDC
    return ceiling < now ? ceiling : now
  }

  /** The cap the account's grants were sized for (spec 006). */
  signedCapOf(acc: AccountState): bigint {
    return acc.signedCapUsdc && /^[0-9]+$/.test(acc.signedCapUsdc) ? BigInt(acc.signedCapUsdc) : LIVE_CAP_USDC
  }

  /** One line when the plan now allows a different cap than the one these grants carry. */
  private capNotice(acc: AccountState, cap: bigint): string[] {
    const now = this.capFor(acc)
    return now === cap ? [] : [`Your plan now allows up to ${fmtUsdc(now)} USDC per account; this approval keeps the ${fmtUsdc(cap)} USDC limits you signed`]
  }

  /**
   * otto/mamoru#212: the cap the account's total across chains is held to. Before Start, the current cap (the
   * activation then runs under the cap the owner signs). Running: the current cap, never above the one its grants were
   * signed for; a higher cap takes a renewal, which funding offers (`approval.capRaise`).
   */
  effectiveCap(acc: AccountState): bigint {
    return acc.active ? this.activationCap(acc, acc.signedCapUsdc) : this.capFor(acc)
  }

  /**
   * otto/mamoru#212: this chain's share of the account's exposure, valued as funding shows it (idle tokens, positions
   * and, otto/mamoru#352, the USDC lent in every registry vault, which readSafe always reads). `acc` undefined: an
   * address no account here uses (nothing admitted, nothing in flight, not active). A vault the read could not value
   * (`vaultsUnread`) is left out: the total is then a floor, and `capReadable` says nothing new may be placed on it.
   */
  private localExposure(acc: AccountState | undefined, r: SafeRead): ChainExposure {
    const reg = this.cfg.registry
    const held = acc ?? { admittedTokenIds: undefined }
    // Every position Mamoru admitted (up to MAX_INVENTORY), not only the MAX_SIZING_POSITIONS largest a withdrawal plans from.
    const positions = this.heldPositions(held, r).map((p) => positionUsdc(p, r.prices[p.pool]!.sqrtPriceX96, reg))
    // otto/mamoru#352: the vaults as funding's rows value them (vaultRows: `assets`, shares > 0), placed money.
    const vaults = (r.vaults ?? []).filter((v) => v.shares > 0n).map((v) => v.assets)
    return exposureOf(this.cfg.chainId, idleTokens(r, reg), [...positions, ...vaults], acc ? (this.bridgeInFlight?.(acc.accountKey) ?? 0n) : 0n, acc?.active ?? false)
  }

  /**
   * otto/mamoru#212: the owner's other Safes (an owner holding more than one address in its environment, from the
   * settings pull). Normally none: a Base account and its sleeves share one address.
   */
  private otherSafes(acc: AccountState): Address[] {
    const own = acc.ctx.address.toLowerCase()
    return [...new Set((this.cfg.settings?.otherSafes?.(acc.accountKey) ?? []).map((a) => a.toLowerCase()))].filter((a) => a !== own) as Address[]
  }

  /** Whether the cap of this account needs anything read beyond this chain's Safe. */
  private readsElsewhere(acc: AccountState): boolean {
    return !!this.cfg.peers?.configured || this.otherSafes(acc).length > 0
  }

  /**
   * otto/mamoru#212: everything the account's owner holds outside this chain's Safe: the same address on the peer
   * chains, and any other Safe of the owner here and on the peer chains. Never throws: a failure reads `ok: false`.
   */
  private async peerRead(acc: AccountState, maxAgeMs: number, covered?: Covered): Promise<PeerRead> {
    const peers = this.cfg.peers
    const others = this.otherSafes(acc)
    let out: PeerRead = { ok: true, chains: [] }
    try {
      for (const address of peers?.configured ? [acc.ctx.address as Address, ...others] : []) out = joinReads(out, await peers!.read(address, maxAgeMs, covered))
      for (const address of others) {
        const sibling = Object.values(this.store.state.accounts).find((a) => a.ctx.address.toLowerCase() === address)
        const r = sibling ? await this.readSafeCached(sibling, getAddress(address), maxAgeMs <= PEER_START_MAX_AGE_MS) : await this.readUnowned(getAddress(address))
        // otto/mamoru#352: a vault of that Safe that could not be valued is an unread leg (caught below: ok false).
        if (r.vaultsUnread?.length) throw new Error(`${address}: vault ${r.vaultsUnread.join(', ')} unreadable`)
        // otto/mamoru#355: with the Safe and block of that read, so a return minted to it stops counting once it holds it.
        out = joinReads(out, { ok: true, chains: [{ ...this.localExposure(sibling, r), at: { safe: address.toLowerCase(), block: r.block } }] })
      }
      return out
    } catch (e) {
      logErr(`[peer] ${acc.accountKey} exposure read failed:`, e)
      return { ok: false, chainId: 0 }
    }
  }

  /** otto/mamoru#212: a Safe no account here uses (an owner's other Safe, a peer's question), read from the chain, kept nowhere. */
  private async readUnowned(safe: Address): Promise<SafeRead> {
    // otto/mamoru#456: the other chain's operator asks for its remote Safe's exposure on every review, an address with no
    // code here: found without code, it is not asked for its code again for NO_CODE_KEEP_MS (balances and positions are
    // read every time; exposure never reads `deployed`). No account here moves it, so the mark only ages out.
    const codeKey = `unowned:${safe.toLowerCase()}`
    const startedAt = Date.now()
    const noCode = this.noCodeAt.get(codeKey)
    const undeployed = noCode !== undefined && startedAt >= noCode && startedAt - noCode < NO_CODE_KEEP_MS
    const r = await readSafe(this.client, safe, this.cfg.registry, undeployed ? { undeployed: true } : {})
    if (r.deployed) this.noCodeAt.delete(codeKey)
    else if (!undeployed) this.noCodeAt.set(codeKey, startedAt)
    return r
  }

  /** otto/mamoru#212: what this chain holds for the account now (a live read), for the Start checks after prepare. */
  private async localTotal(acc: AccountState, safe: Address): Promise<LocalTotal> {
    const r = await this.readOf(acc, safe)
    return { total: this.capTotal(acc, r), safe, block: r.block }
  }

  /**
   * otto/mamoru#352: this chain's total for a cap check that places money (Start, an armed activation, the peer
   * endpoint). A vault the read could not value fails it closed (CAP_CHECK_UNAVAILABLE), as an unread peer does.
   */
  private capTotal(acc: AccountState | undefined, r: SafeRead): bigint {
    if (r.vaultsUnread?.length) throw capCheckUnavailable()
    return totalOf(this.localExposure(acc, r))
  }

  /**
   * otto/mamoru#332: the read of this chain's Safe a total uses, sent to the peers so the Base operator stops counting a
   * burn minted to that Safe once this read holds it. Only the Monad operator sends it (the burns' destination); any
   * other chain sends none, and the Base operator counts every burn not yet in its own peer read (burnsOf).
   */
  private coverOf(safe: Address, block: bigint): Covered | undefined {
    return this.cfg.chainId === BRIDGE_MONAD_CHAIN_ID ? { chainId: this.cfg.chainId, safe: safe.toLowerCase(), block } : undefined
  }

  /**
   * otto/mamoru#332, Base: the CCTP burns to Monad this account's cap still counts (the journal is the only record of them
   * between the burn and the mint): those that left its own Safe or any of the owner's other Safes, the Safes this total
   * reads here (peerRead). By source Safe, so a sibling's burn is counted once, here, and never under another account
   * key. A minted one stops counting only when `peers` holds a read of its recipient Safe on Monad at or after its
   * mintedBlock; a failed peer read covers nothing. 0 where there is no bridge journal.
   */
  private burnsOf(acc: AccountState, peers: PeerRead): bigint {
    const bridge = this.cfg.bridgeMonad
    if (!bridge) return 0n
    const reads = peers.ok ? peers.chains.filter((e) => e.chainId === BRIDGE_MONAD_CHAIN_ID && e.at) : []
    return bridge.capUsdc([acc.ctx.address, ...this.otherSafes(acc)], (recipient) => {
      let at: bigint | undefined
      for (const e of reads) if (e.at!.safe.toLowerCase() === recipient.toLowerCase() && (at === undefined || e.at!.block > at)) at = e.at!.block
      return at
    })
  }

  /**
   * otto/mamoru#212/#332/#355: what the account holds outside this chain's Safe: the peers' reads and the bridged USDC not
   * yet in them (extrasOf). `local`: the read of this chain's Safe the same total adds (absent: every return minted here
   * counts). Null when a peer could not be read.
   */
  private elsewhereOf(acc: AccountState, peers: PeerRead, local?: { safe: Address; block: bigint }): bigint | null {
    if (!peers.ok) return null
    return peers.chains.reduce((s, e) => s + totalOf(e), 0n) + this.extrasOf(acc, peers, local)
  }

  /**
   * The USDC between two chains a total counts besides the Safe reads: Base→Monad burns (#332, Base), Monad→Base returns
   * (#355: the home's journal on Base, and the releases its peer reports that the journal does not hold yet), and this
   * chain's own releases (#355, Monad) the home's answers do not hold yet. With `peers` failed: all of them.
   */
  private extrasOf(acc: AccountState, peers: PeerRead, local?: { safe: Address; block: bigint }): bigint {
    return this.burnsOf(acc, peers) + this.returnsOf(acc, peers, local) + this.releasesOf(acc, peers)
  }

  /**
   * otto/mamoru#355, the home side of the return leg: the returns to the account's home Safes (its own and the owner's
   * other Safes of this chain, the ones this total reads) that are in no Safe read of this total: burned, or minted
   * after the read of their home here (`local`, or a sibling's read in `peers`). Then the releases a remote Safe's
   * operator reports (`releases` of its answer) that this total does not positively hold (ReturnHome.holds: burned or
   * minted here to one of these homes, counted above): burned there before this side learned of it, sending, or one this
   * journal lost or pruned (until resolved on chain and adopted). Each counted once, by id. 0 without a journal or report.
   */
  private returnsOf(acc: AccountState, peers: PeerRead, local?: { safe: Address; block: bigint }): bigint {
    const homes = [acc.ctx.address as Address, ...this.otherSafes(acc)]
    const own = peers.ok ? peers.chains.filter((e) => e.chainId === this.cfg.chainId && e.at) : []
    const readAt = (home: Address): bigint | undefined => {
      let at = local && local.safe.toLowerCase() === home.toLowerCase() ? local.block : undefined
      for (const e of own) if (e.at!.safe.toLowerCase() === home.toLowerCase() && (at === undefined || e.at!.block > at)) at = e.at!.block
      return at
    }
    const mine = this.cfg.returnHome?.capUsdc(homes, readAt) ?? { usdc: 0n, ids: [] }
    const held = new Set(mine.ids)
    let sum = mine.usdc
    for (const e of peers.ok ? peers.chains : []) {
      // A remote operator's successful report: the prune waits on it, and an id this journal does not hold is resolved on chain.
      if (e.releases && e.at && e.chainId !== this.cfg.chainId) this.cfg.returnHome?.noteReported(e.at.safe, e.releases as ReportedRelease[], acc.accountKey, homes)
      for (const x of e.releases ?? []) {
        if (held.has(x.id) || this.cfg.returnHome?.holds(x.id, homes)) continue
        held.add(x.id)
        sum += BigInt(x.amount)
      }
    }
    return sum
  }

  /**
   * otto/mamoru#355, the remote side of the return leg: this chain's releases sending or burned from the Safes this total
   * reads here (the account's own and the owner's others, by source Safe), until an answer of the home's chain in the
   * same total holds it: the answer for its home Safe lists the id (`returns`: on its way, or in its read). The burning
   * side is the only one that knows the burn until the home's journal learns it. A failed read, or an older home that
   * lists nothing, holds nothing: all count.
   */
  private releasesOf(acc: AccountState, peers: PeerRead): bigint {
    const answers = peers.ok ? peers.chains.filter((e) => e.at && e.returns) : []
    let sum = 0n
    for (const x of this.releasesFrom([acc.ctx.address, ...this.otherSafes(acc)])) if (!answers.some((e) => answerHolds(e, x))) sum += x.amount
    return sum
  }

  /** otto/mamoru#355: the releases to count (releasesToCount) of every account here whose Safe is one of `sources`, once per id. */
  private releasesFrom(sources: readonly string[]): ReturnType<typeof releasesToCount> {
    const from = new Set(sources.map((a) => a.toLowerCase()))
    const seen = new Set<string>()
    const out: ReturnType<typeof releasesToCount> = []
    for (const a of Object.values(this.store.state.accounts)) {
      // Only accounts with a release (V4 remote Safes on Monad): elsewhere this reads nothing.
      if ((!a.release && !a.releasesDone?.length) || !from.has(a.ctx.address.toLowerCase())) continue
      for (const x of releasesToCount(a)) if (!seen.has(x.id)) (seen.add(x.id), out.push(x))
    }
    return out
  }

  /**
   * otto/mamoru#212: the account's total across chains for a Start check, `local` being what this chain holds (and the
   * read it came from, otto/mamoru#332). A peer that cannot be read refuses the Start (CAP_CHECK_UNAVAILABLE): nothing
   * new is placed on a guess.
   */
  private async startTotal(acc: AccountState, local: LocalTotal): Promise<{ total: bigint; across: boolean }> {
    const elsewhere = this.elsewhereOf(acc, await this.peerRead(acc, PEER_START_MAX_AGE_MS, this.coverOf(local.safe, local.block)), local)
    if (elsewhere === null) throw capCheckUnavailable()
    return { total: local.total + elsewhere, across: elsewhere > 0n }
  }

  /**
   * otto/mamoru#212: the cap an engine review places within (`Observation.cap`), from the read taken before it.
   * otto/mamoru#332, Monad: the peers are read here, after the review's observation, with that observation's block as the
   * covered read: the Base operator then leaves out exactly the mints that observation holds, and the review counts its
   * own Safe at that same block. (Read before it, as on other chains, a lagging observation could miss a mint the cover
   * already left out.)
   */
  private async engineCap(acc: AccountState, observedBlock: bigint): Promise<NonNullable<Observation['cap']>> {
    if (this.cfg.chainId === BRIDGE_MONAD_CHAIN_ID && this.readsElsewhere(acc)) this.enginePeers.set(acc.accountKey, await this.peerRead(acc, PEER_ENGINE_MAX_AGE_MS, this.coverOf(getAddress(acc.ctx.address), observedBlock)))
    const peers: PeerRead = this.readsElsewhere(acc) ? (this.enginePeers.get(acc.accountKey) ?? { ok: false, chainId: 0 }) : { ok: true, chains: [] }
    // otto/mamoru#355: the review counts its own Safe at the observation's block.
    const elsewhereUsdc = this.elsewhereOf(acc, peers, { safe: getAddress(acc.ctx.address), block: observedBlock })
    // otto/mamoru#382: a remote Safe's own cap is its home's bridge-out total, not the account's. The total above is the
    // account's, so it is held to the account's cap, which the home answers when asked for this very Safe (the account
    // whose remote Safe it is), and what this Safe places to its own. No cap answered (a home on older code, or not
    // running the account): the remote cap alone, as before.
    // otto/mamoru#384: with the account's cap answered there, this Safe's own cap is the one its grants were signed for.
    // Not effectiveCap: this operator runs without engine settings, so capFor is the 100 USDC code default, below it.
    const own = getAddress(acc.ctx.address).toLowerCase()
    const homeCaps = this.cfg.chainId === BRIDGE_MONAD_CHAIN_ID && peers.ok ? peers.chains.flatMap((e) => (e.chainId !== this.cfg.chainId && e.at?.safe.toLowerCase() === own && e.capUsdc !== undefined ? [e.capUsdc] : [])) : []
    if (!homeCaps.length) return { capUsdc: this.effectiveCap(acc), elsewhereUsdc, ...this.remoteInElsewhere(acc, peers) }
    return { capUsdc: homeCaps.reduce((a, b) => (b < a ? b : a)), elsewhereUsdc, chainCapUsdc: this.signedCapOf(acc) }
  }

  /**
   * otto/mamoru#408: whether `elsewhereUsdc` already holds the Safes the engine's `remote` values (remoteOf: the sleeve on
   * Monad, and a V4 account's retired design-C Safe there), so decide counts them exactly once. Every one of them in a
   * peer read of Monad: true; none: false (decide adds `remote` to it); some only: not said, and decide places nothing new.
   * No such Safe (no remote): nothing said.
   */
  private remoteInElsewhere(acc: AccountState, peers: PeerRead): { elsewhereIncludesRemote?: boolean } {
    if (!peers.ok || this.cfg.chainId === BRIDGE_MONAD_CHAIN_ID) return {}
    const safes = this.onV4(acc) ? [acc.oneAuth?.remote?.address, this.designC(acc)?.address] : [acc.remote?.chainId === BRIDGE_MONAD_CHAIN_ID ? acc.remote.address : undefined]
    const want = [...new Set(safes.flatMap((a) => (a ? [String(a).toLowerCase()] : [])))]
    if (!want.length) return {}
    const read = new Set(peers.chains.filter((e) => e.chainId === BRIDGE_MONAD_CHAIN_ID && e.at).map((e) => e.at!.safe.toLowerCase()))
    const held = want.filter((a) => read.has(a)).length
    return held === want.length ? { elsewhereIncludesRemote: true } : held === 0 ? { elsewhereIncludesRemote: false } : {}
  }

  /**
   * otto/mamoru#391: what the account's remote Safes (remoteOf: the Monad sleeve, a V4 account's remote and its retired
   * design-C Safe) collected that owes the fee, as their operator answers it, each Safe once. Any read that fails or
   * says nothing counts 0: the withdrawal then charges less, and the rest is owed on the next one.
   */
  private remoteSafesOf(acc: AccountState): string[] {
    const safes = this.onV4(acc) ? [acc.oneAuth?.remote?.address, this.designC(acc)?.address] : [acc.remote?.chainId === BRIDGE_MONAD_CHAIN_ID ? acc.remote.address : undefined]
    return [...new Set(safes.flatMap((a) => (a ? [String(a).toLowerCase()] : [])))]
  }

  private async remoteFeeBase(acc: AccountState): Promise<bigint> {
    const peers = this.cfg.peers
    if (!peers?.configured) return 0n
    let total = 0n
    for (const safe of this.remoteSafesOf(acc)) {
      // A remote Safe two accounts here name is charged by neither: its base would otherwise be charged twice.
      if (Object.values(this.store.state.accounts).filter((a) => a.accountKey !== acc.accountKey && this.remoteSafesOf(a).includes(safe)).length) continue
      try {
        const r = await peers.read(safe, PEER_START_MAX_AGE_MS)
        if (!r.ok) continue
        const e = r.chains.find((c) => c.chainId === BRIDGE_MONAD_CHAIN_ID && c.at?.safe.toLowerCase() === safe)
        total += e?.feeCollectedUsdc ?? 0n
      } catch (err) {
        logErr(`[peer] ${acc.accountKey} remote fee base not read:`, err)
      }
    }
    return total
  }

  /**
   * otto/mamoru#212: GET /internal/exposure/<address>, what a peer operator counts of this Safe on this chain. Read only:
   * an address no account here uses is read from the chain and stored nowhere.
   */
  async exposureFor(address: Address, covered?: Covered): Promise<ExposureWire> {
    const safe = getAddress(address)
    // otto/mamoru#250: PeerExposure.check() probes with the zero address, which is no Safe and holds nothing; reading
    // it reverts (the position manager is ERC-721: balanceOf(0) reverts). The block read still proves this chain's RPC.
    if (/^0x0{40}$/.test(safe)) return { chainId: this.cfg.chainId, address: safe.toLowerCase(), block: (await this.client.getBlockNumber()).toString(), idleUsdc: '0', placedUsdc: '0', active: false }
    const acc = Object.values(this.store.state.accounts).find((a) => a.ctx.address.toLowerCase() === safe.toLowerCase())
    // A read at most FUNDING_FRESH_READ_MS old: the caller's own cache age then bounds how old the balances are.
    const r = acc ? await this.readSafeCached(acc, safe, true) : await this.readUnowned(safe)
    // otto/mamoru#352: a vault that could not be valued answers 503 (CAP_CHECK_UNAVAILABLE): the peer reads this chain as
    // unread and places nothing new, never a total that leaves the vault out.
    if (r.vaultsUnread?.length) throw capCheckUnavailable()
    const e = this.localExposure(acc, r)
    // otto/mamoru#382: asked for the remote Safe of an account running here, its home answers that account's cap (the
    // lowest, should two name it), for the remote Safe to place within. Only a home chain answers one.
    let homeCap: bigint | undefined
    if (this.cfg.chainId !== BRIDGE_MONAD_CHAIN_ID) {
      for (const a of Object.values(this.store.state.accounts)) {
        if (!a.active || a.remote?.address.toLowerCase() !== safe.toLowerCase()) continue
        const c = this.effectiveCap(a)
        if (homeCap === undefined || c < homeCap) homeCap = c
      }
    }
    // otto/mamoru#332 (Base): the account's burns to Monad not yet in the caller's own read (`covered`, the Safe and Monad
    // block the caller's total uses), as idle USDC on its way. Asked without one (the older path): every burn not failed.
    // By source Safe: the burns that left this very address, whether or not an account here still names it.
    const burns = this.burnsCoveredBy(safe, covered)
    // otto/mamoru#355 (home): the returns to this Safe not in this very read, as idle USDC on its way, and the ids this
    // answer holds (on their way or in the read): the remote operator stops counting exactly those.
    // otto/mamoru#428: a return home whose burn is not recorded yet is read from its receipt first, so it is reported now.
    if (acc && this.cfg.chainId === BRIDGE_MONAD_CHAIN_ID) await this.afterReturnHome(acc).catch((e: unknown) => logErr(`[return] ${acc.accountKey} burn not recorded yet:`, e))
    const returns = this.cfg.returnHome?.capUsdc([safe], (home) => (home.toLowerCase() === safe.toLowerCase() ? r.block : undefined))
    // otto/mamoru#355 (remote): this Safe's releases sending or burned, not in `idleUsdc`: the home counts those it does not hold.
    // A sending one whose nonce is used at this read's block has landed by then: that block, so a display can tell
    // whether a read of this Safe still holds it (money map). Unreadable: reported without a block (still counted).
    // A sending one is looked up at this read's block: nonce used, reported with that block (out of the Safe by then);
    // unused, with notLandedAt (the read still holds it); unreadable, with neither. Always a list, empty too: the home
    // takes it as this Safe's full report (the prune of its journal waits on it).
    const releases = await Promise.all(
      this.releasesFrom([safe]).map(async (x) => {
        const used = x.block === undefined && x.sending ? await this.nonceUsedAt(safe, x.sending, r.block) : undefined
        const block = x.block !== undefined ? BigInt(x.block) : used === true ? r.block : undefined
        return { id: x.id, amount: x.amount.toString(), ...(block !== undefined ? { block: block.toString() } : {}), ...(x.tx ? { tx: x.tx } : {}), ...(used === false ? { notLandedAt: r.block.toString() } : {}), ...(x.owner ? { owner: x.owner } : {}) }
      }),
    )
    return {
      chainId: this.cfg.chainId,
      address: safe.toLowerCase(),
      block: r.block.toString(),
      idleUsdc: (e.idleUsdc + burns + (returns?.usdc ?? 0n)).toString(),
      placedUsdc: e.placedUsdc.toString(),
      active: e.active,
      releases,
      ...(returns?.ids.length ? { returns: returns.ids } : {}),
      ...(homeCap !== undefined ? { capUsdc: homeCap.toString() } : {}),
      // otto/mamoru#391: a remote chain tells the home what this Safe's ops collected that owes the fee.
      ...(acc && this.cfg.chainId === BRIDGE_MONAD_CHAIN_ID ? { feeCollectedUsdc: yieldFee(acc.ops).collectedUsdc.toString() } : {}),
    }
  }

  /** otto/mamoru#355: whether `safe`'s EntryPoint nonce of a sending release is used at `block`; undefined when unreadable. */
  private async nonceUsedAt(safe: Address, n: { nonceKey: bigint; nonce: bigint }, block: bigint): Promise<boolean | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const read = this.client.readContract({ address: address('EntryPointV07', this.cfg.registry), abi: entryPointV07Abi, functionName: 'getNonce', args: [safe, n.nonceKey], blockNumber: block }) as Promise<bigint>
      // Display only: never holds the peer's answer up past a second.
      const used = await Promise.race([read, new Promise<null>((done) => (timer = setTimeout(() => done(null), 1_000)))])
      return used === null ? undefined : used > n.nonce
    } catch {
      return undefined
    } finally {
      clearTimeout(timer)
    }
  }

  /** otto/mamoru#332: burnsOf for a peer's total, covered by the peer's own read of a Safe on Monad (if any). */
  private burnsCoveredBy(source: Address, covered: Covered | undefined): bigint {
    const bridge = this.cfg.bridgeMonad
    if (!bridge) return 0n
    const c = covered && covered.chainId === BRIDGE_MONAD_CHAIN_ID ? covered : undefined
    return bridge.capUsdc([source], (recipient) => (c && c.safe.toLowerCase() === recipient.toLowerCase() ? c.block : undefined))
  }

  settingsStatus(): (ReturnType<EngineSettingsSource['status']> & { capRefused: string[] }) | null {
    const s = this.cfg.settings?.status()
    return s ? { ...s, capRefused: [...this.capRefused].map((k) => k.slice(0, 8)) } : null
  }

  private readonly settingsPolicies = new Map<string, PolicyVersion>()

  /**
   * The fall guard (#101) reads the 24 h history of the volatile buckets' pools; the lazy re-range (#172) the volatility
   * and fee growth of every pool it may re-range in. Nothing is read while both are off.
   */
  guardHistoryOf(policy: PolicyVersion): EngineConfig['guardHistory'] {
    const guarded = policy.guards ? policy.buckets.filter((b) => policy.guards?.byBucket[b.id]?.fallFreeze).map((b) => b.pools[0]).filter((p): p is NonNullable<typeof p> => !!p) : []
    const lazy = policy.range.lazy ? policy.buckets.flatMap((b) => b.pools) : []
    const pools = [...new Set([...guarded, ...lazy])] as RegistryName[]
    if (!pools.length) return undefined
    // Guard-only accounts keep their own reads pinned to their block, as before.
    return policy.range.lazy ? { pools, shared: this.guardReads } : { pools }
  }

  /** Spec 006: new settings reach every running engine on its next review; nothing restarts. */
  retuneEngines(): void {
    for (const [key, runner] of this.runners) {
      const acc = this.store.state.accounts[key]
      if (!acc) continue
      try {
        const policy = this.enginePolicyOf(acc)
        runner.engine.retune(policy, this.guardHistoryOf(policy))
        // otto/mamoru#502: new settings are decided on at the next review, a full one.
        this.reviewGate?.moved(key)
      } catch (e) {
        logErr(`[settings] ${key} not retuned:`, e)
      }
    }
  }

  private readonly depthPolicies = new WeakMap<PolicyVersion, PolicyVersion>()

  /**
   * The policy the engine decides with: the account's, plus depth sizing when the operator is configured for it.
   * Grants are always built from `policyOf`: depth sizing changes how much an entry places, never what a session allows.
   */
  /**
   * otto/mamoru#389: the saved position history for the engine, only when read for the account's current origin. One that
   * cannot be used (malformed, another origin) is dropped here, so the next save replaces it (review of #389: the save
   * check reads its `through`).
   */
  private savedHistory(acc: AccountState): { historyCursor?: HistoryCursor } {
    const c = acc.historyCursor ? restoreHistoryCursor(acc.historyCursor) : null
    if (c && c.fromBlock === BigInt(acc.historyFromBlock)) return { historyCursor: c }
    delete acc.historyCursor
    return {}
  }

  enginePolicyOf(acc: AccountState): PolicyVersion {
    const p = this.settingsPolicyOf(acc)
    if (!this.cfg.strategies) return p
    // otto/mamoru#617 (spec 019 ST-07): last, over every setting. One object per outcome, as the memos below.
    const chosen = withStrategy(p, this.cfg.strategies.strategyOf(acc.accountKey))
    if (!chosen.strategy) return p
    const made = this.strategyPolicies.get(p) ?? {}
    this.strategyPolicies.set(p, made)
    return (made[chosen.strategy] ??= chosen)
  }

  private readonly strategyPolicies = new WeakMap<PolicyVersion, Partial<Record<NonNullable<PolicyVersion['strategy']>, PolicyVersion>>>()

  /** The account's policy under its engine settings, before what its owner chose (`enginePolicyOf`). */
  private settingsPolicyOf(acc: AccountState): PolicyVersion {
    // otto/mamoru#293: a V4 account's pools are MamoruRegistry's, read on chain (v4Engine), never the static template's.
    if (this.onV4(acc) && this.cfg.oneAuth && acc.grants[0]?.grant.oneAuthV4) {
      const v = this.v4Engine(acc).policy
      return this.cfg.settings ? withEngineSettings(v, this.cfg.settings.forAccount(acc.accountKey).settings) : v
    }
    // otto/mamoru#347: a remote Safe's policy runs on target weights, outside its signed hash; #390: v7 with a 1 USDC vault floor.
    const p = this.withAccountBudgets(acc, sleeveEnginePolicy(v7EnginePolicy(this.policyOf(acc))))
    if (this.cfg.settings) {
      // Spec 006: depth sizing and the guard come from the account's engine settings. Memoized per settings, so an
      // unchanged version hands every review the same policy object.
      const s = this.cfg.settings.forAccount(acc.accountKey).settings
      // A v4 account's policy carries its own budgets (withAccountBudgets): its signed cap is part of the key.
      const key = `${p.policyId}@${p.version}${isV4(p) ? ` cap ${this.signedCapOf(acc)}` : ''} ${canonicalSettingsJson(s)}`
      let d = this.settingsPolicies.get(key)
      if (!d) {
        d = withEngineSettings(p, s)
        this.settingsPolicies.set(key, d)
      }
      return d
    }
    const depth = this.cfg.depth
    if (!depth || p.allocation !== 'target-weights') return p
    let d = this.depthPolicies.get(p)
    if (!d) {
      d = { ...p, depth }
      this.depthPolicies.set(p, d)
    }
    return d
  }

  /** The policy the account was activated with; accounts activated before policy ids were stored run conservador-live-v1. */
  /** otto/mamoru#413: the account keeps savings books: its policy has a vault bucket (Base v7/v8; never Monad). */
  private savingsBooked(acc: AccountState): boolean {
    const policy = this.policyOf(acc)
    return policy.savingsAsset === SAVINGS_ASSET && policy.buckets.some((b) => (b.vaults?.length ?? 0) > 0)
  }

  /** otto/mamoru#413: the savings books for a review (Observation.savings), storing any cut a balance below them takes. */
  private savingsForReview(acc: AccountState, balances: Observation['balances'], vaults: Observation['vaults'], block: bigint): Observation['savings'] | undefined {
    if (!this.savingsBooked(acc)) return undefined
    const read = { block: Number(block), usdc: balances[SAVINGS_ASSET], vaults: (vaults ?? []).map((v) => ({ name: v.name, shares: v.shares, assets: v.assets })) }
    const r = clampSavings(acc.ops, this.cfg.registry, read, acc.savingsCuts)
    if (JSON.stringify(r.cuts) !== JSON.stringify(acc.savingsCuts ?? { epoch: r.cuts.epoch, cuts: [] })) {
      acc.savingsCuts = r.cuts
      this.store.save()
    }
    return savingsObs(r.books)
  }

  /** otto/mamoru#618: the id of the newest choice of this account's owner, 0 without one. */
  private choiceRow(acc: AccountState): number {
    const row = this.cfg.strategies?.strategyOf(acc.accountKey)
    return row && row !== 'unknown' ? row.id : 0
  }

  /** Whether this policy holds a token beside its weights (`70 / 30`). */
  private holds(policyId: string | undefined): boolean {
    return [this.cfg.v9Policy, this.cfg.policy].some((p) => p?.hold !== undefined && p.policyId === policyId)
  }

  /** HB-20: the token a running account holds on purpose (`70 / 30`), or undefined. A display: a policy that cannot be read has none. */
  private heldTokenOf(acc: AccountState): string | undefined {
    try {
      return acc.active ? this.policyOf(acc).hold?.token : undefined
    } catch {
      return undefined
    }
  }

  private setHoldBook(acc: AccountState, book: HoldBook): void {
    if (acc.holdBook === book) return
    acc.holdBook = book
    this.store.save()
  }

  /**
   * HB-17: the approval that first put this account on a policy with `hold` ran: its book starts at the counters kept with it.
   * An account that ran one before keeps its book, and one that lost it gets none here (holdForReview says so).
   */
  private openHoldBook(acc: AccountState, before: string | undefined): void {
    if (acc.holdBook || !this.holds(acc.policyId) || this.holds(before)) return
    const from = acc.ops.findLast((o) => o.holdFrom && o.opId.startsWith('own-'))?.holdFrom
    if (from) acc.holdBook = { row: 0, counters: from }
  }

  /** HB-16: a Stop ends what was left to buy; started again, the account buys nothing until its owner chooses again. */
  private closeHoldBook(acc: AccountState): void {
    if (acc.holdBook) acc.holdBook = closeBook(acc.holdBook, this.choiceRow(acc))
    delete acc.holdWait
  }

  /**
   * HB-17: a transaction of the owner that changes signers takes a Safe nonce and moves no money, and is not stored as an
   * op: for an account with a hold book its nonce and hash are written down right before it goes out, and its nonce counts as
   * known once its receipt says it ran (signersUnread reads the one nobody waited for). Nothing is sent when the nonce cannot be read.
   */
  private async sendSigners(tx: { to: Address; data?: Hex; gas?: bigint }, onSigned?: (hash: Hex, nonce: number) => void, turn?: () => Promise<void>): Promise<{ hash: Hex; receipt: TransactionReceipt }> {
    const acc = Object.values(this.store.state.accounts).find((a) => a.holdBook && a.ctx.address.toLowerCase() === tx.to.toLowerCase())
    if (!acc) return this.relayer.send(tx, undefined, undefined, onSigned, undefined, turn)
    const nonce = ((await this.client.readContract({ address: tx.to, abi: SAFE_NONCE_ABI, functionName: 'nonce' })) as bigint).toString()
    const sent = await this.relayer.send(tx, undefined, undefined, (hash, relayerNonce) => {
      onSigned?.(hash, relayerNonce)
      if (acc.holdBook) this.setHoldBook(acc, { ...acc.holdBook, signers: [...(acc.holdBook.signers ?? []), { nonce, hash, at: Date.now() }] })
    }, undefined, turn)
    this.settleSigner(acc, sent.hash, sent.receipt.status === 'success')
    return sent
  }

  /** A change of signers of the hold book: its nonce is known from here on, or it took none. */
  private settleSigner(acc: AccountState, hash: string, ran: boolean): void {
    const all = acc.holdBook?.signers
    if (!all?.some((s) => s.hash === hash)) return
    this.setHoldBook(acc, { ...acc.holdBook!, signers: all.flatMap((s) => (s.hash !== hash ? [s] : ran ? [{ ...s, ran: true as const }] : [])) })
  }

  /**
   * HB-17: whether a change of signers whose outcome nobody read may be what took a Safe nonce under `nonce`. Its receipt is
   * asked by its hash. One not found is let go when something else is known to have taken its nonce, or UNREAD_MS after the
   * first look past it, and then unknownOp asks what took the nonce.
   */
  private async signersUnread(acc: AccountState, nonce: string): Promise<boolean> {
    const open = () => (acc.holdBook?.signers ?? []).filter((s) => !s.ran && BigInt(s.nonce) < BigInt(nonce))
    for (const s of open()) {
      const receipt = await this.receiptOf(s.hash as Hex)
      if (receipt) this.settleSigner(acc, s.hash, receipt.status === 'success')
      else if (takenNonces(acc.ops, safeAtOf(nonce, acc.holdBook)).has(s.nonce) || (s.pastAt !== undefined && Date.now() - s.pastAt > UNREAD_MS)) this.settleSigner(acc, s.hash, false)
      else if (s.pastAt === undefined && acc.holdBook?.signers) this.setHoldBook(acc, { ...acc.holdBook, signers: acc.holdBook.signers.map((x) => (x.hash === s.hash ? { ...x, pastAt: Date.now() } : x)) })
    }
    return open().length > 0
  }

  /** The Safe at `nonce` for the hold book's checks; an owner op never read has its time counted from the first look past its nonce. */
  private safeOf(acc: AccountState, nonce: string): SafeAt {
    const past = acc.ops.filter((o) => unreadOwner(o) && o.pastAt === undefined && o.safeNonce !== undefined && BigInt(o.safeNonce) < BigInt(nonce))
    for (const o of past) o.pastAt = Date.now()
    if (past.length) this.store.save()
    return safeAtOf(nonce, acc.holdBook)
  }

  /**
   * HB-17, asked by ops (POST /hold-book/<account key>, signed). `doubt`: nothing more is bought for the account (what whoever
   * restores a state file asks for every one of them). `clear`: the book starts again with what was left to buy, 0 when that
   * cannot be shown; refused while an operation of the account is on its way.
   */
  async opsHoldBook(accountKey: string, p: { action: 'doubt' | 'clear'; dueUsdc?: string; reason: string }): Promise<{ due: string; doubt: string | null }> {
    const acc = this.store.state.accounts[accountKey]
    if (!acc) throw new HttpError(404, 'ACCOUNT_UNKNOWN', 'no such account')
    if (!acc.holdBook) throw new HttpError(409, 'HOLD_BOOK_NONE', 'this account never ran a policy that holds a token')
    this.checkBook(acc)
    if (!p.reason.trim()) throw new HttpError(400, 'BAD_REQUEST', 'say why')
    if (p.action === 'doubt') {
      this.doubtHold(acc, `by ops: ${p.reason.trim().slice(0, 200)}`)
      return { due: '0', doubt: acc.holdBook.doubt?.why ?? null }
    }
    if (!acc.holdBook.doubt) throw new HttpError(409, 'HOLD_BOOK_FINE', 'this book is not in doubt: nothing to clear')
    if (p.dueUsdc === undefined || !/^\d{1,15}$/.test(p.dueUsdc)) throw new HttpError(400, 'BAD_REQUEST', 'dueUsdc: what is left to buy, in USDC base units, 0 when it cannot be shown')
    const due = BigInt(p.dueUsdc)
    return this.lock(accountKey).run(async () => {
      const block = await this.client.getBlockNumber({ cacheTime: 0 })
      const counters = await this.countersOf(acc, block)
      if (!acc.holdBook?.doubt) throw new HttpError(409, 'HOLD_BOOK_BUSY', 'the account moved meanwhile: look again')
      if ((await this.signersUnread(acc, counters.safe)) || unsettledOps(acc.ops, Date.now(), this.safeOf(acc, counters.safe)).length) throw new HttpError(409, 'HOLD_BOOK_BUSY', 'an operation of this account is on its way: look again when it settles')
      const why = acc.holdBook.doubt.why
      this.setHoldBook(acc, clearDoubt(acc.holdBook, { due, counters, block: Number(block), row: this.choiceRow(acc) }))
      logErr('[alert]', `hold book of ${accountKey.slice(0, 8)} cleared by ops at block ${block} with ${fmtUsdc(due)} USDC left to buy (it was: ${why}; ${p.reason.trim().slice(0, 200)})`)
      return { due: due.toString(), doubt: null }
    })
  }

  /** HB-17: a stored book with a number that cannot be read is in doubt, before anything counts with it. */
  private checkBook(acc: AccountState): void {
    if (acc.holdBook && !readableBook(acc.holdBook)) this.doubtHold(acc, 'it cannot be read')
  }

  /**
   * The Safe's nonce at `block`, asked only when an owner op with an unread outcome may be over (unsettledOps); undefined, and
   * no read, when there is none.
   */
  private async safeAt(acc: AccountState, block: bigint): Promise<SafeAt | undefined> {
    if (!unsettledOps(acc.ops, Date.now()).some(unreadOwner)) return undefined
    const nonce = (await this.client.readContract({ address: acc.ctx.address as Address, abi: SAFE_NONCE_ABI, functionName: 'nonce', blockNumber: block })) as bigint
    return this.safeOf(acc, nonce.toString())
  }

  /** HB-17: the book of this account is not believed from here on; the first time, somebody is told. */
  private doubtHold(acc: AccountState, why: string): NonNullable<Observation['hold']> {
    const book = readableBook(acc.holdBook) ? acc.holdBook : { row: 0, counters: { owner: '0', engine: '0', safe: '0' } }
    if (!book.doubt) {
      this.setHoldBook(acc, doubtBook(book, why, now()))
      logErr('[alert]', `hold book of ${acc.accountKey.slice(0, 8)} not believed: ${why}; nothing is bought until somebody clears it with what was left to buy`)
    }
    return { left: { window: 0n, total: 0n }, due: 0n, reserve: false, wait: 'DECIDE_HOLD_BOOK_WRONG' }
  }

  /** The account's operation counters (hold-book.ts), at `block` or at the head. `safeNonce`: read already. */
  private async countersOf(acc: AccountState, block?: bigint, safeNonce?: bigint): Promise<Counters> {
    const safe = acc.ctx.address as Address
    const at = block === undefined ? {} : { blockNumber: block }
    const entryPoint = { address: address('EntryPointV07', this.cfg.registry), abi: entryPointV07Abi, functionName: 'getNonce' as const, ...at }
    const [owner, engine, nonce] = await Promise.all([
      this.client.readContract({ ...entryPoint, args: [safe, OWNER_NONCE_KEY] }) as Promise<bigint>,
      this.client.readContract({ ...entryPoint, args: [safe, sessionNonceKey(ENGINE_NONCE_LANE, address('SmartSession', this.cfg.registry))] }) as Promise<bigint>,
      safeNonce ?? (this.client.readContract({ address: safe, abi: SAFE_NONCE_ABI, functionName: 'nonce', ...at }) as Promise<bigint>),
    ])
    return { owner: laneSeq(owner), engine: laneSeq(engine), safe: nonce.toString() }
  }

  /** What the signed limits of the held pool still let through, as the contract counts them, less 1 % (a price that moved). */
  private async holdLeft(acc: AccountState, policy: PolicyVersion, block: bigint): Promise<{ window: bigint; total: bigint }> {
    const [window, total] = await this.client.readContract({
      address: policy.actionPolicy!.address,
      abi: POLICY_BUDGET_ABI,
      functionName: 'budgetLeft',
      args: [acc.ctx.address as Address, entry(policy.hold!.pool, this.cfg.registry).address as Address],
      blockNumber: block,
    })
    return { window: (window * 99n) / 100n, total: (total * 99n) / 100n }
  }

  /** HOLD_DEPOSIT_WAIT_MS; a test sets its own. */
  private holdDepositWaitMs = HOLD_DEPOSIT_WAIT_MS

  /**
   * otto/mamoru#618 (spec 020 HB-07 to HB-17): what the account's book says for this review, opened, counted and compared
   * with the chain first. Undefined: nothing to buy nor to keep aside. The chain is read only when there is something to
   * buy or to sell, so an account that is done costs no reads.
   */
  private async holdForReview(acc: AccountState, obs: Observation): Promise<Observation['hold'] | undefined> {
    const policy = this.enginePolicyOf(acc)
    const rule = policy.hold
    if (!rule || policy.strategy === 'unknown') return undefined
    const block = Number(obs.block.number)
    const row = this.cfg.strategies?.strategyOf(acc.accountKey)
    if (!acc.holdBook) return this.doubtHold(acc, 'there is none')
    this.checkBook(acc)
    if (policy.strategy === 'vault') {
      // HB-12: nothing is left to buy, and what is held goes, within what the approval still lets through.
      if (acc.holdBook.open || acc.holdBook.row < this.choiceRow(acc)) this.setHoldBook(acc, closeBook(acc.holdBook, this.choiceRow(acc)))
      if ((obs.balances[rule.token] ?? 0n) === 0n || obs.slot) return undefined
      // HB-14: no slice beside a withdrawal or a Stop on its way, nor off a balance from before the last operation. No room
      // to sell in the meantime.
      const at = await this.safeAt(acc, obs.block.number)
      if (unsettledOps(acc.ops, Date.now(), at).length || movedSince(acc.ops, block)) return { left: { window: 0n, total: 0n }, wait: 'DECIDE_SLOT_BUSY' }
      return { left: await this.holdLeft(acc, policy, obs.block.number) }
    }
    if (acc.holdBook.doubt) return this.doubtHold(acc, acc.holdBook.doubt.why)
    // Nothing chosen, or the choice names a policy the account does not run yet: nothing is bought for it (HB-08).
    if (!row || row === 'unknown' || row.strategy !== 'policy' || row.policyId !== acc.policyId) return undefined
    const none = { window: 0n, total: 0n }
    const safe = acc.ctx.address as Address
    const at = await this.safeAt(acc, obs.block.number)
    // An operation on its way, or in a later block than this observation: its balances are not the account's any more.
    const unsettled = () => unsettledOps(acc.ops, Date.now(), at).length > 0 || movedSince(acc.ops, block)
    const moving = !!obs.slot || unsettled()
    const minEntry = policy.minEntry ?? DEFAULT_MIN_ENTRY

    if (!acc.holdBook.open) {
      if (row.id <= acc.holdBook.row) return undefined
      // HB-09: fixed once, with the pools empty, nothing on its way and no young deposit. Its USDC waits meanwhile.
      const opening = holdOpeningOf(obs, policy)
      if (moving || 'wait' in opening) return { left: none, due: null }
      const read = await this.depositsThrough(acc, safe, obs.block.number)
      const young = (this.depositLooks.get(acc.accountKey)?.arriving ?? []).some((d) => BigInt(d.amountUsdc) >= minEntry)
      if (young || !read) return { left: none, due: null }
      const counters = await this.countersOf(acc, obs.block.number)
      if (await this.signersUnread(acc, counters.safe)) return { left: none, due: null }
      const unknown = unknownOp(acc.holdBook, acc.ops, counters, Date.now())
      if (unknown) return this.doubtHold(acc, `${unknown} is on chain and not in the state file`)
      // Asked again after the reads: an owner op or a newer choice may have come in meanwhile.
      if (unsettled() || this.choiceRow(acc) !== row.id || !acc.holdBook || acc.holdBook.doubt) return { left: none, due: null }
      this.setHoldBook(acc, { ...acc.holdBook, row: row.id, open: { block, due: opening.due.toString(), mark: block.toString(), added: [] } })
      console.log(`[hold] ${acc.accountKey.slice(0, 8)} choice ${row.id} at block ${block}: ${fmtUsdc(opening.due)} USDC to buy`)
    }

    // The same strategy chosen again keeps what there is (HB-08).
    if (acc.holdBook.row < row.id) this.setHoldBook(acc, { ...acc.holdBook, row: row.id })
    // HB-13: with idle USDC to place, the deposits are read first, so their part is kept aside. Without an answer it goes to
    // the vault with the rest, and the buy takes it from there once the deposit is counted.
    if ((obs.balances[policy.savingsAsset] ?? 0n) >= minEntry) await this.depositsThrough(acc, safe, obs.block.number)
    let open = acc.holdBook.open
    if (!open || acc.holdBook.doubt) return undefined
    const through = acc.depositsSeen?.safe === safe.toLowerCase() ? BigInt(acc.depositsSeen.block) : 0n
    // Up to the block of this observation: its balances hold every deposit the book counts.
    if (!obs.slot) open = countDeposits(open, acc.deposits ?? [], acc.ops, through < obs.block.number ? through : obs.block.number, rule.shareBps, Date.now(), at)
    const due = dueOf(open, acc.ops, block)
    const coming = (freshDeposits(open, this.depositsFound(acc), acc.ops, obs.block.number) * BigInt(rule.shareBps)) / 10_000n
    const keep = (o: NonNullable<HoldBook['open']>) => o !== acc.holdBook!.open && this.setHoldBook(acc, { ...acc.holdBook!, open: o })
    // Under the smallest buy there is nothing to keep aside, to check nor to read: it adds up.
    const floor = holdFloorOf(obs, policy)
    // HB-10: what is due is never more than its share of the rest of the account, nor than the USDC behind it.
    const backing = moving ? null : holdBacking(obs, policy)
    if (due + coming < floor) {
      keep(backing ? cutDue(open, due, backing.pays, block) : open)
      return undefined
    }
    if (backing && due > backing.most) {
      keep(open)
      return this.doubtHold(acc, `${fmtUsdc(due)} USDC left to buy, over the ${fmtUsdc(backing.most)} the rest of the account allows`)
    }
    if (backing) open = cutDue(open, due, backing.pays, block)
    const waits = holdWaits(open, acc.ops, block, Number(obs.block.timestamp))
    keep(waits.open)
    const book = { due: dueOf(waits.open, acc.ops, block), ...(coming > 0n ? { coming } : {}), reserve: waits.reserve }
    if (book.due < floor) return { left: none, ...book }
    if (moving) return { left: none, ...book, wait: 'DECIDE_SLOT_BUSY' }
    const read = acc.holdBook
    const [counters, left] = await Promise.all([this.countersOf(acc, obs.block.number), this.holdLeft(acc, policy, obs.block.number)])
    // Ops, or a change of signers, wrote in the book during those reads, or an operation moved: the next review starts from
    // what they say now.
    if ((await this.signersUnread(acc, counters.safe)) || acc.holdBook !== read || unsettled()) return { left: none, ...book, wait: 'DECIDE_SLOT_BUSY' }
    const unknown = unknownOp(acc.holdBook, acc.ops, counters, Date.now())
    if (unknown) return this.doubtHold(acc, `${unknown} is on chain and not in the state file`)
    return { left, ...book }
  }

  /**
   * otto/mamoru#413: an account's savings figure (AccountSavings) at `block`, within what that read holds (`usdc`, the
   * vaults, valued at their rates). Every account that keeps books gets one, zero included, so a figure that drops to
   * nothing is written as such (review of #397). Undefined: unknown account, or no books (no vault bucket). Read only.
   */
  savingsFigure(accountKey: string, read: { usdc: bigint | undefined; vaults: VaultRead[] }, block: number): AccountSavings | undefined {
    const acc = this.store.state.accounts[accountKey]
    if (!acc || !this.savingsBooked(acc)) return undefined
    const books = savingsOf(acc.ops, this.cfg.registry, { atBlock: block, rates: read.vaults, cuts: acc.savingsCuts })
    return savingsView(clipBooks(books, read.usdc, read.vaults), read.vaults)
  }

  /** otto/mamoru#413 (SAV-R5): the savings-first split of a withdrawal of `amount` leaving the Safe, at the read `r`. */
  private savingsOutFor(acc: AccountState, r: Pick<SafeRead, 'block' | 'vaults' | 'usdc'>, amount: bigint): SavingsOut | undefined {
    if (!this.savingsBooked(acc)) return undefined
    const vaults = (r.vaults ?? []).map((v) => ({ name: v.name, shares: v.shares, assets: v.assets }))
    // Within what this read holds (review of #395): a split never assigns more pending than the idle USDC there is.
    const books = clipBooks(savingsOf(acc.ops, this.cfg.registry, { atBlock: Number(r.block), rates: vaults, cuts: acc.savingsCuts }), r.usdc, vaults)
    return savingsOutOf(books, amount, vaults)
  }

  policyOf(acc: AccountState): PolicyVersion {
    if (!acc.policyId) return acc.active || acc.grants.length ? (POLICIES[LEGACY_POLICY] ?? this.cfg.policy) : this.cfg.policy
    // otto/mamoru#293: an account on V4 runs on its registry-resolved twin (enginePolicyOf); this is its static template.
    if (isOneAuthV4(acc.policyId)) return this.v4PolicyOf(acc)
    const p = POLICIES[acc.policyId]
    if (p) return p
    // Spec 007 T7: a v4 account resolves only to the deployed v4 policy this operator was configured with.
    if (this.cfg.v4Policy?.policyId === acc.policyId) return this.cfg.v4Policy
    if (this.cfg.v5Policy?.policyId === acc.policyId) return this.cfg.v5Policy
    if (this.cfg.v6Policy?.policyId === acc.policyId) return this.cfg.v6Policy
    if (this.cfg.v7Policy?.policyId === acc.policyId) return this.cfg.v7Policy
    if (this.cfg.v8Policy?.policyId === acc.policyId) return this.cfg.v8Policy
    if (this.cfg.v9Policy?.policyId === acc.policyId) return this.cfg.v9Policy
    if (this.cfg.policy.policyId === acc.policyId) return this.cfg.policy
    // The lab twin on a fork serves lab v1 sleeves the same way (no chain-writes opt-in on a fork).
    if (MONAD_LAB_POLICIES[acc.policyId] && this.cfg.policy.chain === 'fork') return MONAD_LAB_POLICIES[acc.policyId]!
    throw new Error(`${acc.accountKey}: unknown policy ${acc.policyId}`)
  }

  /**
   * Spec 007 T7 (d): the v4 policy the renew row moves this account to, or null: v4 configured (env opt-in and both
   * deployed addresses), the `onchain_action_policy_v4` ops flag on, the account running on a v2/v3 policy of the
   * same chain. Accounts that never tap keep their grants.
   */
  /**
   * otto/mamoru#217: whether a scopable ops flag is offered to this account. Only the explicit signal of the scoped-flags
   * field counts: null = everyone (and the boolean agrees); a list = only those accounts (key or Safe address, a remote account counting as its home key);
   * malformed reached us as [] = nobody; missing (an older Worker) = nobody.
   */
  private inScope(acc: Pick<AccountState, 'accountKey' | 'ctx'>, flag: ScopedFlag): boolean {
    // Spec 018 RC-50: without these two the passkey a recovery installs could neither sign in nor approve.
    if (flag === 'guardian_recovery' && !(this.cfg.opsFlags?.().second_passkey_live === true && this.inScope(acc, 'approve_any_passkey'))) return false
    const scope = this.cfg.opsScopedFlags?.()[flag]
    if (scope === null) return this.cfg.opsFlags?.()[flag] === true && !NAMED_ACCOUNT_FLAGS.includes(flag)
    if (!Array.isArray(scope)) return false
    // otto/mamoru#426: a remote account's key is `<home key>@<chain>[.v4|.o<hash>]`; a list naming the home account covers its remotes.
    const key = acc.accountKey.toLowerCase()
    const home = key.split('@')[0]!
    if (scope.includes(key) || scope.includes(home) || scope.includes(String(acc.ctx.address).toLowerCase())) return true
    // otto/mamoru#493: `beta` in a recovery flag's scope covers every beta account (ENV_SCOPED_ACCOUNT_FLAGS). Only beta:
    // an account this operator cannot place (no pull yet) is never counted as prod.
    return ENV_SCOPED_ACCOUNT_FLAGS.includes(flag) && scope.includes('beta') && this.isBeta(acc)
  }

  private vaultFeeSkipLogged = new Map<string, number>()

  /** otto/mamoru#433: a vault left out of the fee because its history does not reconcile: one log line per account, vault and reason an hour. */
  private noteVaultFeeSkip(accountKey: string, vault: string, why: string): void {
    const key = `${accountKey}|${vault}|${why}`
    const now = Date.now()
    if (now - (this.vaultFeeSkipLogged.get(key) ?? 0) < 3_600_000) return
    this.vaultFeeSkipLogged.set(key, now)
    console.log(`[fee] vault growth not charged for ${accountKey}${vault ? ` (${vault})` : ''}: ${why}`)
  }

  /** otto/mamoru#371: whether the yield fee applies to this account now (the scoped `yield_fee` flag); yield-receipts marks facts with it. */
  yieldFeeScope(accountKey: string): boolean {
    const acc = this.store.state.accounts[accountKey]
    return !!acc && this.inScope(acc, 'yield_fee')
  }

  /**
   * otto/mamoru#231: the policy a Start activates. v6 (Base + the account's own Safe on Monad, provisioned by this same
   * approval, the bridge held until it runs) for an account in the `multichain_v6_new` scope where this operator offers
   * v6 on the same chain; the operator's default policy otherwise. v6 is never the process default (assertBootPolicies).
   * otto/mamoru#368: v7 first, wherever it is offered (`vaults_v7`): a new account starts on the newest policy, never
   * on the default only to be asked for the move right after.
   */
  activationPolicy(acc: AccountState): PolicyVersion {
    // otto/mamoru#428: while no new capital goes to Monad (`base_v8`), a Start activates v8: no Safe on Monad, no bridge.
    const v8 = this.cfg.v8Policy
    if (v8 && v8.chain === this.cfg.policy.chain && this.inScope(acc, 'base_v8')) return v8
    const v7 = this.cfg.v7Policy
    if (v7 && v7.chain === this.cfg.policy.chain && this.inScope(acc, 'vaults_v7')) return v7
    const v6 = this.cfg.v6Policy
    if (v6 && v6.chain === this.cfg.policy.chain && this.inScope(acc, 'multichain_v6_new')) return v6
    return this.cfg.policy
  }

  v4Target(acc: AccountState): PolicyVersion | null {
    if (!acc.active) return null
    let cur: PolicyVersion
    try {
      cur = this.policyOf(acc)
    } catch {
      return null
    }
    const flags = this.cfg.opsFlags?.()
    // otto/mamoru#428: v8 (v7 without Monad) for every earlier Base version, ahead of everything (owner, 21 Nov: every
    // account on the newest version). For a Monad account it is step 0 of leaving Monad.
    const v8 = this.cfg.v8Policy
    if (v8 && this.inScope(acc, 'base_v8') && V8_MIGRATES_FROM.has(cur.policyId) && cur.chain === v8.chain) return v8
    // otto/mamoru#210: v7 (v6 with Stable in lending vaults) configured and offered through its own scoped flag: v2-v6
    // accounts move to it, ahead of v6. Same scope rules as v6 (#217): only the scoped-flags field offers it.
    const v7 = this.cfg.v7Policy
    if (v7 && this.inScope(acc, 'vaults_v7') && V7_MIGRATES_FROM.has(cur.policyId) && cur.chain === v7.chain) return v7
    // otto/mamoru#214: v6 (Base + Monad growth) configured and offered: v2-v5 accounts move to it, ahead of v5.
    const v6 = this.cfg.v6Policy
    // otto/mamoru#217: v6 needs the explicit signal of the scoped-flags field (inScope).
    if (v6 && this.inScope(acc, 'multichain_v6') && V6_MIGRATES_FROM.has(cur.policyId) && cur.chain === v6.chain) return v6
    // otto/mamoru#151: MamoruActionPolicyV2 deployed and offered: v2/v3 and v4 accounts move to v5.
    const v5 = this.cfg.v5Policy
    if (v5 && flags?.onchain_action_policy_v5 === true && V5_MIGRATES_FROM.has(cur.policyId) && cur.chain === v5.chain) return v5
    const v4 = this.cfg.v4Policy
    if (!v4 || flags?.onchain_action_policy_v4 !== true) return null
    return V4_MIGRATES_FROM.has(cur.policyId) && cur.chain === v4.chain ? v4 : null
  }

  private readonly v4Sized = new Map<string, PolicyVersion>()

  /**
   * Spec 007 T7: a v4 account's engine policy with its own budgets (W_p, T_p at the cap it signed: the same values its
   * Inits carry), so precheck mirrors the budget check. Unchanged for every other policy.
   */
  private withAccountBudgets(acc: AccountState, p: PolicyVersion): PolicyVersion {
    const ap = p.actionPolicy
    if (!ap || !isV4(p) || isOneAuthV4(p)) return p
    const cap = this.signedCapOf(acc)
    const key = `${p.policyId}@${p.version} ${ap.address} ${cap}`
    let sized = this.v4Sized.get(key)
    if (!sized) {
      const pools = v4PoolsOn(p.sourceChainId).filter((v) => p.buckets.some((b) => b.pools.includes(v.pool)))
      sized = withActionPolicy(p, ap.address, pools, { caps: v4BudgetCaps(p, cap), ...(ap.gasPolicy ? { gasPolicy: ap.gasPolicy } : {}), ...(ap.bandFactorBps !== undefined ? { bandFactorBps: ap.bandFactorBps } : {}), ...(ap.twapShortWindowSeconds !== undefined ? { twapShortWindowSeconds: ap.twapShortWindowSeconds } : {}), ...(ap.contractVersion ? { contractVersion: ap.contractVersion as 2 | 3 } : {}), ...(ap.pauseGate ? { pauseGate: ap.pauseGate } : {}) })
      this.v4Sized.set(key, sized)
    }
    return sized
  }

  private bucketPools(acc: AccountState): string[] {
    return this.policyOf(acc).buckets.flatMap((b) => b.pools)
  }

  /**
   * otto/mamoru#210: the order an owner exit takes the vaults in: the policy's, last first (as the engine's own redeem,
   * so the first vault keeps the bucket); a vault the policy does not name after them.
   */
  private bucketVaults(acc: AccountState): string[] {
    return this.policyOf(acc)
      .buckets.flatMap((b) => b.vaults ?? [])
      .reverse()
  }

  /**
   * Until when the engine's grants of a running account are valid (the earliest of them), and whether the renewal
   * is due: inside the policy's renewal window, or already lapsed. Null when the account is not running.
   */
  private approvalView(acc: AccountState): FundingView['approval'] {
    if (!acc.active) return null
    // otto/mamoru#293: an account on V4 has nothing to renew; its approval row carries only a step left on Monad, if any.
    if (this.onV4(acc)) {
      const w = this.whatsNewView(acc)
      return { validUntil: 0, renewDue: false, expired: false, policyId: acc.policyId, ...(acc.oneAuth?.paused ? { paused: true } : {}), ...(w ? { whatsNew: w } : {}) }
    }
    const untils = acc.grants.map((g) => g.grant.userOp.validUntil).filter((v) => v > 0)
    if (!untils.length) return null
    const validUntil = Math.min(...untils)
    const left = validUntil - Math.floor(Date.now() / 1000)
    const missing = this.missingGrants(acc).length
    const usage = this.usageView(acc)
    const target = this.v4Target(acc)
    const upgrade = target !== null
    const split = target ? upgradeSplitOf(this.policyOf(acc), target) : undefined
    const paused = this.chainUsage.get(acc.accountKey)?.paused === true
    // otto/mamoru#212: the cap was raised above the one these grants were signed for; a full renewal signs the new one.
    const cap = this.capFor(acc)
    const signed = this.signedCapOf(acc)
    const capRaise = cap > signed ? { capUsdc: cap.toString(), signedUsdc: signed.toString() } : null
    // otto/mamoru#293: only for an account the move is offered to (flag scope, V4 pinned, not paused, clean inventory).
    const whatsNew = this.whatsNewView(acc)
    return { validUntil, renewDue: left <= this.policyOf(acc).session.renewalWindowSeconds, expired: left <= 0, policyId: this.policyOf(acc).policyId, ...(missing ? { missing } : {}), ...(usage ? { usage } : {}), ...(upgrade ? { upgrade, upgradePolicy: target.policyId } : {}), ...(split ? { upgradeSplit: split } : {}), ...(paused ? { paused } : {}), ...(capRaise ? { capRaise } : {}), ...(whatsNew ? { whatsNew } : {}) }
  }

  /**
   * otto/mamoru#149: how much of what its approval allows each engine grant has used, in bps (its usage limit or, for
   * an entry grant, its fullest cumulative cap), counted by the chain or the operator's own count, whichever is
   * higher; then a v4 account's per-pool MamoruActionPolicy budgets as `enter-swap:<pool>`. In memory, no RPC.
   */
  private grantUsage(acc: AccountState): { grant: string; usedBps: number }[] {
    const ledger = this.runners.get(acc.accountKey)?.engine.ledger
    const chain = this.chainUsage.get(acc.accountKey)?.byGrant
    const out: { grant: string; usedBps: number }[] = []
    for (const g of acc.grants) {
      const u = ledger?.usageOf(g.permissionId)
      const limit = g.grant.userOp.usageLimit
      const id = g.permissionId.toLowerCase()
      const c = chain?.get(id)
      const own = u?.used ?? acc.ops.filter((o) => o.state === 'confirmed' && o.permissionId?.toLowerCase() === id).length
      const used = Math.max(own, c?.used ?? 0)
      const usedBps = Math.max(limit > 0 ? Math.floor((used * 10_000) / limit) : 10_000, u?.spentBps ?? 0, c?.spentBps ?? 0)
      out.push({ grant: g.name, usedBps })
    }
    // Spec 007 T7 (e): a v4 account's MamoruActionPolicy budget per pool (T_p, charged by swaps and mints) counts the
    // same way, as the pool's entry: the renewal (a new generation) starts it from zero before it binds.
    for (const [pool, usedBps] of this.chainUsage.get(acc.accountKey)?.budgets ?? []) {
      out.push({ grant: `enter-swap:${pool}`, usedBps })
    }
    return out
  }

  /**
   * otto/mamoru#149: the engine grant closest to the end of what its approval allows, once it has used USAGE_RENEW_BPS
   * of it: its usage limit (userOps included under it) or, for an entry grant, its fullest cumulative cap. Counted by
   * the chain (refreshChainUsage: uses made with the key by anyone), or by the operator's own count where that is
   * higher or the chain was not read. The renewal row offers a renewal from then on, so the engine is never blocked
   * silently; `spent` says it already is (SESSION_USAGE_SPENT). Null when every grant is under the threshold.
   */
  usageView(acc: AccountState): NonNullable<NonNullable<FundingView['approval']>['usage']> | null {
    let worst: { grant: string; usedBps: number } | null = null
    for (const u of this.grantUsage(acc)) if (!worst || u.usedBps > worst.usedBps) worst = u
    if (!worst || worst.usedBps < USAGE_RENEW_BPS) return null
    const pool = worst.grant.split(':').slice(1).join(':')
    const name = worst.grant.split(':')[0]!
    const action = name === 'convert-any' ? 'collect' : name === 'manage-any' ? 'rerange' : 'enter'
    return { action, pool: pool.startsWith('pool:') ? pool : null, usedBps: Math.min(worst.usedBps, 10_000), spent: worst.usedBps >= 10_000 }
  }

  /**
   * Grants of the account's policy that it does not hold: the manage-any/convert-any pairs an activation (or a
   * renewal) left out to fit Base's per-tx gas cap. Without them the engine cannot re-range, reduce or harvest in that
   * pool (SESSION_MISSING); one more owner approval adds them (planExtend).
   */
  private missingGrants(acc: AccountState): string[] {
    const have = new Set(acc.grants.map((g) => g.name))
    return this.policyOf(acc).session.grants.filter((g) => !g.perPosition).map(grantKey).filter((k) => !have.has(k))
  }

  /** The manage-any/convert-any keys of one pool per entry, lowest-preference bucket first: what is left out first when a grant set does not fit one transaction. */
  private droppablePairs(policy: PolicyVersion, keys: string[]): string[][] {
    return [...policy.buckets]
      .sort((a, b) => a.preference - b.preference)
      .flatMap((b) => b.pools)
      .map((pool) => keys.filter((k) => (k.startsWith('manage-any') || k.startsWith('convert-any')) && (k.endsWith(`:${pool}`) || !k.includes(':'))))
      .filter((ks) => ks.length > 0)
  }

  /**
   * #149: the usage counters of the account's grants as the chain has them, at most CHAIN_USAGE_TTL_MS old. A use the
   * operator did not make (the key used elsewhere) is logged; either way the larger count is what the row follows.
   */
  private refreshChainUsage(acc: AccountState): Promise<void> {
    return scoped('usage', () => this.refreshChainUsageNow(acc))
  }

  private async refreshChainUsageNow(acc: AccountState): Promise<void> {
    if (!acc.active || !acc.grants.length) return
    // otto/mamoru#293: a V4 session has no usage limit or expiry to count: no usage refresh (its pause is read by refreshOneAuth).
    if (this.onV4(acc)) return
    const ids = acc.grants.map((g) => g.permissionId.toLowerCase()).join(',')
    const had = this.chainUsage.get(acc.accountKey)
    if (had && had.grants === ids && Date.now() - had.at < CHAIN_USAGE_TTL_MS) return
    // Taken before the read, so a slow or failing RPC is not asked again on every poll.
    // otto/mamoru#376: no `readAt` until this read succeeds. A V3 bridge grant's remaining total is judged only on a read
    // that is the latest attempt: while this one runs, or if it fails, the bridge waits (unknown) instead of using the old.
    const same = had?.grants === ids
    this.chainUsage.set(acc.accountKey, { at: Date.now(), grants: ids, byGrant: same ? had.byGrant : new Map(), ...(same && had.budgets ? { budgets: had.budgets } : {}), ...(same && had.paused ? { paused: had.paused } : {}) })
    const readAt = Date.now()
    // otto/mamoru#376: every counter at one block, so a burn is known to be in the read or not by its own block.
    const readBlock = await this.client.getBlockNumber({ cacheTime: 0 })
    const byGrant = await readChainUsage(this.client as never, acc.ctx.address as Address, acc.grants, this.cfg.registry, readBlock)
    const budgets = await this.readBudgets(acc)
    const paused = (await this.readPaused(acc)) === true
    if (!byGrant.size && !budgets?.size && !paused) return
    this.chainUsage.set(acc.accountKey, { at: Date.now(), grants: ids, byGrant, ...(budgets?.size ? { budgets } : {}), ...(paused ? { paused } : {}), readAt, readBlock })
    const ledger = this.runners.get(acc.accountKey)?.engine.ledger
    for (const g of acc.grants) {
      const c = byGrant.get(g.permissionId.toLowerCase())
      const own = ledger?.usesOf(g.permissionId) ?? acc.ops.filter((o) => o.state === 'confirmed' && o.permissionId?.toLowerCase() === g.permissionId.toLowerCase()).length
      if (c && c.used > own) console.log(`[usage] ${acc.accountKey} ${g.name}: the chain counts ${c.used} uses, the operator ${own}`)
    }
  }

  /**
   * otto/mamoru#151: whether the guardian of the account's MamoruActionPolicyV2 or V3 has paused it (V1 and V4 have no pause:
   * false; null when the read fails). The renew row says so, and a renewal is not prepared without knowing: it ends a pause.
   */
  private async readPaused(acc: AccountState, blockNumber?: bigint): Promise<boolean | null> {
    let p: PolicyVersion
    try {
      p = this.policyOf(acc)
    } catch {
      return false
    }
    const ap = p.actionPolicy
    if (!ap || (ap.contractVersion !== 2 && ap.contractVersion !== 3)) return false
    try {
      return await this.client.readContract({ address: ap.address, abi: mamoruActionPolicyV2Abi, functionName: 'isPaused', args: [acc.ctx.address as Address], ...(blockNumber !== undefined ? { blockNumber } : {}) })
    } catch (e) {
      // GPT-6 review of the v2 diffs (P1): an unreadable pause is not "not paused". null: the renewal refuses to prepare.
      logErr(`[v5] ${acc.accountKey} isPaused unreadable:`, e)
      return null
    }
  }

  /** Spec 007 T7 (e): the v4 account's policy budgets used per pool (bps of T_p), from the chain; undefined for any other account. */
  private async readBudgets(acc: AccountState): Promise<Map<string, number> | undefined> {
    let p: PolicyVersion
    try {
      p = this.policyOf(acc)
    } catch {
      return undefined
    }
    if (!isV4(p) || !p.actionPolicy) return undefined
    const pools = [...new Set(acc.grants.map((g) => g.grant.pool).filter((x): x is NonNullable<typeof x> => !!x))].map((name) => ({ name, address: address(name, this.cfg.registry) }))
    return readPolicyBudgets(this.client as never, p.actionPolicy.address, acc.ctx.address as Address, pools, budgetUsedBps)
  }

  /** `fresh`: a read at most FUNDING_FRESH_READ_MS old (a deposit lands without anything of the account moving). */
  /** USDC supplied to vaults as working-capital rows (one per vault held), as funding and the money map show them. */
  private vaultRows(r: SafeRead): FundingView['positions'] {
    return (r.vaults ?? [])
      .filter((v) => v.shares > 0n)
      .map((v) => ({
        tokenId: v.name,
        pool: v.name,
        liquidity: v.shares.toString(),
        inRange: true,
        amountUsdc: v.assets.toString(),
        amountCbbtc: '0',
        amounts: [{ token: 'USDC', amount: v.assets.toString(), decimals: 6, valueUsdc: v.assets.toString() }],
        valueUsdc: v.assets.toString(),
        vault: { name: v.name, label: vaultLabel(v.name, this.cfg.registry), shares: v.shares.toString(), withdrawableUsdc: v.maxWithdraw.toString() },
      }))
  }

  /**
   * otto/mamoru#269, DISPLAY ONLY (nothing here feeds the cap, the exposure or the engine): the account's own Safes on
   * Monad as the engine's `remote` resolves them (V4: the registered remote, then the retired design-C Safe; any other
   * account: `acc.remote`), and every Safe a burn of the account went to, until a live read shows it empty.
   */
  private remoteSafes(acc: AccountState): { key: string; safe: Address }[] {
    const bridge = this.cfg.bridgeMonad
    const out: { key: string; safe: Address }[] = []
    const add = (key: string, safe: Address) => {
      if (!out.some((x) => x.safe.toLowerCase() === safe.toLowerCase())) out.push({ key, safe })
    }
    if (this.onV4(acc)) {
      const v = acc.oneAuth?.remote
      const old = this.designC(acc)
      if (v?.address) add(acc.accountKey, v.address as Address)
      if (old && old.chainId === BRIDGE_MONAD_CHAIN_ID) add(`${acc.accountKey}#retired`, old.address as Address)
    } else if (acc.remote && acc.remote.chainId === BRIDGE_MONAD_CHAIN_ID) add(acc.accountKey, acc.remote.address as Address)
    // Every Safe an owner approval of this account provisioned on Monad (rotations leave the older ones here as long as the
    // operator keeps the op), and the one an armed activation will provision.
    for (const o of acc.ops) if (o.ownerRemote && o.ownerRemote.chainId === BRIDGE_MONAD_CHAIN_ID) add(`${acc.accountKey}#past:${o.ownerRemote.address.toLowerCase()}`, o.ownerRemote.address as Address)
    if (acc.armed?.remote && acc.armed.remote.chainId === BRIDGE_MONAD_CHAIN_ID) add(`${acc.accountKey}#past:${acc.armed.remote.address.toLowerCase()}`, acc.armed.remote.address as Address)
    // Without the bridge leg nothing can be read (the account's Safes show unread), and the journal is not there to ask.
    if (bridge) for (const r of bridge.recipients(acc.accountKey)) add(`${acc.accountKey}#past:${r.toLowerCase()}`, r)
    return out
  }

  /** The Monad legs of the money map, each read at most as often as the funding cache reads Base; never throws. */
  private async remoteLegs(acc: AccountState, deadline: number): Promise<{ safe: Address; key: string; leg: MoneyChain }[]> {
    const bridge = this.cfg.bridgeMonad
    if (!bridge) return []
    const age = (this.cfg.rpcBudget?.over(Date.now()) ?? false) ? FUNDING_STALE_MS : FUNDING_FRESH_MS
    try {
      return await Promise.all(this.remoteSafes(acc).map(async (s) => ({ ...s, leg: await bridge.sleeveLeg(s.key, s.safe, age, deadline) })))
    } catch (e) {
      logErr(`[money] ${acc.accountKey} Monad legs:`, e)
      return []
    }
  }

  private readonly homeReadAt = new WeakMap<SafeRead, number>()

  /**
   * otto/mamoru#269: the money map. Total = Σ chains + Σ in flight (buildMoneyMap), always. The in-flight rows are the
   * burns of the bridge journal that the engine's own rule (inFlightOf) still counts; the Ethereum to Base route amount is a
   * row of its own. A Monad Safe that could not be read at all is on the map, unread, and the map says it is not complete.
   */
  private async moneyMapOf(acc: AccountState, safe: Address, r: SafeRead, legsP: Promise<{ safe: Address; key: string; leg: MoneyChain }[]>, engine: FundingView['engine'], deadline: number, peers?: PeerRead): Promise<MoneyMap> {
    const bridge = this.cfg.bridgeMonad
    const legs = await legsP
    const waiting = acc.active ? engine?.waiting?.find((w) => w.hold !== 'sell') : undefined
    const readAt = this.homeReadAt.get(r) ?? Date.now()
    const home = chainLegOf({
      chainId: this.cfg.chainId,
      safe,
      registry: this.cfg.registry,
      r,
      held: this.heldPositions(acc, r).filter((p) => p.liquidity > 0n || p.tokensOwed0 > 0n || p.tokensOwed1 > 0n),
      extraPositions: this.vaultRows(r),
      ...(this.heldTokenOf(acc) ? { heldToken: this.heldTokenOf(acc)! } : {}),
      at: new Date(readAt).toISOString(),
      // otto/mamoru#501: a read the chain tail watches the Safe from is current for FUNDING_TAIL_MS.
      // otto/mamoru#521: the age of this very read (taken when it was made, kept with it), never the state of a deposit
      // scan or of the budget brake: a zero is current only from a full Safe read inside the window. readSafeCached keeps
      // an empty-looking read no longer than that window, so an empty account is answered current without stretching it.
      // An empty-looking read gets no tail extension: the tail may miss a transfer just after its last observation.
      stale: Date.now() - readAt > (!looksEmpty(r, this.cfg.registry) && this.tailKeeps(safe, r) ? FUNDING_TAIL_MS : FUNDING_FRESH_MS),
      gasSymbol: 'ETH',
      reserveTarget: this.policyOf(acc).gasReserveWei.toString(),
      ...(waiting ? { why: { code: waiting.code, ...(engine?.reviewedAt ? { since: engine.reviewedAt } : {}) } } : {}),
    })
    const route = this.bridgeInFlight?.(acc.accountKey) ?? 0n
    const flight = bridge
      ? await bridge.moneyInFlight(acc.accountKey, r.block, (b) => {
          const l = legs.find((x) => x.safe.toLowerCase() === b.recipient.toLowerCase())?.leg
          if (l) return { ...(l.read.at !== null ? { block: BigInt(l.read.block) } : {}), stale: l.read.stale }
          // A Safe the account tracks but has no leg for now (its read failed as a whole) is unread, not forgotten.
          return this.remoteSafes(acc).some((x) => x.safe.toLowerCase() === b.recipient.toLowerCase()) ? { stale: true } : undefined
        }, deadline)
      : { rows: [] as MoneyInFlight[], unsure: false }
    const inFlight: MoneyInFlight[] = [
      ...(route > 0n ? [{ id: 'ethereum-route', kind: 'bridge' as const, from: 1, to: this.cfg.chainId, recipient: safe, amountUsdc: route.toString(), stage: 'burned' as const, feeUsdc: '0', finality: 'standard' as const }] : []),
      ...flight.rows,
      ...this.returnRowsOf(acc, safe, r.block, legs, peers),
    ]
    const missing = this.remoteSafes(acc).filter((x) => !legs.some((l) => l.safe.toLowerCase() === x.safe.toLowerCase()))
    const unread = missing.map((x) => unreadLeg({ chainId: BRIDGE_MONAD_CHAIN_ID, safe: x.safe, gasSymbol: 'MON', known: null }))
    // A past Safe a live read shows empty is forgotten.
    if (bridge) for (const l of legs) if (l.key.includes('#past:') && l.leg.read.at !== null) bridge.releaseRecipient(acc.accountKey, l.safe, { block: l.leg.read.block, stale: l.leg.read.stale, empty: l.leg.idle.length === 0 && l.leg.positions.every((p) => BigInt(p.valueUsdc ?? '0') === 0n) && !l.leg.partial })
    return buildMoneyMap([home, ...legs.map((l) => l.leg), ...unread], inFlight)
  }

  /**
   * otto/mamoru#355: the money map's rows of the returns Monad→Base of this account (from 143 to this chain): its journal's
   * burned and minted returns, and the releases the remote Safes' operator reports that the journal does not hold as
   * burned yet (requested here, or not known). Display only.
   */
  private returnRowsOf(acc: AccountState, home: Address, homeBlock: bigint, legs: readonly { safe: Address; leg: MoneyChain }[], peers: PeerRead | undefined): MoneyInFlight[] {
    const rh = this.cfg.returnHome
    const remotes = this.remoteSafes(acc).map((x) => x.safe.toLowerCase())
    // The Safe a journal return left: the V4 remote when the account names it, else any of its remote Safes (legOf takes
    // the earliest fresh read among them: a read before the burn may still hold it).
    const v4 = acc.oneAuth?.remote?.address?.toLowerCase()
    const journalRemotes = v4 ? [v4] : remotes
    const out: ReturnLeg[] = []
    const known = new Set<string>()
    for (const e of rh?.returns() ?? []) {
      if (e.accountKey !== acc.accountKey || !e.burn || (e.state !== 'burned' && e.state !== 'minted')) continue
      known.add(e.id)
      out.push({ id: e.id, home: e.home, amount: BigInt(e.burn.amount), state: e.state, burnBlock: BigInt(e.burn.block), burnTx: e.burn.txHash, ...(e.mintTx ? { mintTx: e.mintTx } : {}), ...(e.mintedBlock !== undefined ? { mintedBlock: BigInt(e.mintedBlock) } : {}), ...(e.state === 'minted' && e.mintAt ? { mintedAt: e.mintAt } : {}), remotes: journalRemotes })
    }
    for (const c of peers?.ok ? peers.chains : []) {
      if (c.chainId !== BRIDGE_MONAD_CHAIN_ID || !c.at || !remotes.includes(c.at.safe.toLowerCase())) continue
      for (const x of c.releases ?? []) {
        if (known.has(x.id)) continue
        known.add(x.id)
        out.push({ id: x.id, home, amount: BigInt(x.amount), state: x.block !== undefined ? 'burned' : 'sending', ...(x.block !== undefined ? { burnBlock: BigInt(x.block) } : {}), ...(x.notLandedAt !== undefined ? { notLandedAt: BigInt(x.notLandedAt) } : {}), remotes: [c.at.safe.toLowerCase()] })
      }
    }
    return returnRows(out, {
      from: BRIDGE_MONAD_CHAIN_ID,
      to: this.cfg.chainId,
      homeBlock,
      legOf: (x) => {
        const of = x.remotes ?? []
        const found = legs.filter((y) => of.includes(y.safe.toLowerCase())).map((y) => y.leg)
        const fresh = found.filter((l) => l.read.at !== null && !l.read.stale).sort((a, b) => a.read.block - b.read.block)[0]
        if (fresh) return { block: BigInt(fresh.read.block), stale: false }
        return found.length ? { stale: true } : undefined
      },
    })
  }

  async funding(ctx: AccountContext, fresh = false): Promise<FundingView> {
    const { acc, live } = this.account(ctx, { readOnly: true })
    // In the background: the row follows on the next poll, and a slow read never holds the balance up.
    void this.refreshChainUsage(acc).catch((e) => logErr(`[usage] ${acc.accountKey}`, e))
    // otto/mamoru#293: the migration inventory and V4's pause, in the background (only where V4 is pinned and in scope).
    if (this.cfg.oneAuth) void this.refreshOneAuth(acc).catch((e) => logErr(`[v4] ${acc.accountKey} inventory:`, e))
    // The app is open on this account: an armed activation is watched at full pace again.
    if (acc.armed) this.armSeen.set(acc.accountKey, Date.now())
    // otto/mamoru#269 (display only): the Monad Safes are read alongside the reads below, never ahead of them.
    const deadline = Date.now() + (this.cfg.bridgeMonad?.legBudgetMs() ?? 0)
    const legs = this.remoteLegs(acc, deadline)
    // otto/mamoru#332: on Monad the peers are asked with this very read (its block), so the read comes first there.
    const rP = this.fundingRead(acc, live.safe, fresh)
    const [r, peers] = await Promise.all([rP, this.cfg.chainId === BRIDGE_MONAD_CHAIN_ID ? rP.then((x) => this.peerRead(acc, PEER_FUNDING_MAX_AGE_MS, this.coverOf(live.safe, x.block))) : this.peerRead(acc, PEER_FUNDING_MAX_AGE_MS)])
    // otto/mamoru#212: the cap holds the account's total across every chain, idle and placed; #332: and the burns on
    // their way to Monad (all of them when a peer could not be read).
    // otto/mamoru#352: a vault that could not be valued leaves the total a floor; funding still answers and says so.
    // #355: and the returns Monad→Base (all of them too).
    const local = { safe: live.safe, block: r.block }
    const total = totalOf(this.localExposure(acc, r)) + (this.elsewhereOf(acc, peers, local) ?? this.extrasOf(acc, peers, local))
    const cap = this.effectiveCap(acc)
    const engine = this.engineView(acc)
    // Display only: a failure here never fails the balance.
    const money = await this.moneyMapOf(acc, live.safe, r, legs, engine, deadline, peers).catch((e: unknown) => (logErr(`[money] ${acc.accountKey}:`, e), undefined))
    return {
      address: live.safe,
      ...(money ? { money } : {}),
      deployed: r.deployed,
      block: Number(r.block),
      usdc: r.usdc.toString(),
      eth: r.eth.toString(),
      capUsdc: this.capFor(acc).toString(),
      // Only while the engine is off: that is when the cap refuses Start.
      overCap: acc.active ? null : overCap(total, cap),
      exposure: { totalUsdc: total.toString(), capUsdc: cap.toString(), overUsdc: (total > cap ? total - cap : 0n).toString(), ...(peers.ok ? {} : { peerUnavailable: true }), ...(r.vaultsUnread?.length ? { vaultUnavailable: true } : {}) },
      deployMinUsdc: MIN_DEPLOY_USDC.toString(),
      ...(acc.remote ? { remote: { chainId: acc.remote.chainId, address: acc.remote.address, spec: acc.remote.spec, ready: acc.remote.ready === true } } : {}),
      cbbtc: (r.tokens.cbBTC ?? 0n).toString(),
      gasReserveWei: this.policyOf(acc).gasReserveWei.toString(),
      active: acc.active,
      approval: this.approvalView(acc),
      idle: idleTokens(r, this.cfg.registry, this.heldTokenOf(acc)),
      engine,
      positions: [
        // A position the engine emptied (liquidity and owed fees 0, NFT not burned) is no longer working capital: no row.
        ...this.sizingPositions(acc, r).filter((p) => p.liquidity > 0n || p.tokensOwed0 > 0n || p.tokensOwed1 > 0n).map((p) => positionView(p, r, this.cfg.registry)),
        // otto/mamoru#210: USDC supplied to a vault is working capital too, one row per vault held.
        ...this.vaultRows(r),
      ],
      progress: this.progressOf(acc),
    }
  }

  /**
   * readSafe shared by every open tab and poll of the same account (see FUNDING_FRESH_MS). Cleared whenever the
   * account moves (fundingMoved), so the engine and op state funding reports next to it are never paired with a
   * balance read before that move, even one the invalidation raced with. Every other caller of readSafe
   * (prepare, submit, renew) reads live: only the display read funding serves is cached.
   */
  private async readSafeCached(acc: AccountState, safe: Address, fresh: boolean): Promise<SafeRead> {
    // otto/mamoru#340: a deposit look that reached the head lately stands in for the 15 s age (see DEPOSIT_SCAN_MS).
    const maxAge = fresh ? FUNDING_FRESH_READ_MS : (this.cfg.rpcBudget?.over(Date.now()) ?? false) || this.depositsCurrent(acc, safe) ? FUNDING_STALE_MS : FUNDING_FRESH_MS
    // otto/mamoru#501: a read the chain tail watches the Safe from is kept FUNDING_TAIL_MS (a log of the Safe drops it); `fresh` as before.
    const watch = this.tailWatch
    // otto/mamoru#521: a read that shows nothing of value is the one the app may show as an empty account, and funding calls
    // it current only up to FUNDING_FRESH_MS of its own age. A USDC-only deposit scan cannot vouch for it (cbBTC or any other
    // token arrives unseen by that scan), so off the budget brake it is re-read past that age. Under the brake it may be kept
    // longer, and is then reported stale (the app fails closed), never current.
    const keep = (v: SafeRead): number => {
      if (fresh) return maxAge
      // Empty-looking: the 15 s cap holds on the tail path too (fail-safe; only the brake may keep it longer, as stale).
      if (looksEmpty(v, this.cfg.registry)) return (this.cfg.rpcBudget?.over(Date.now()) ?? false) ? maxAge : FUNDING_FRESH_MS
      return watch && this.tailKeeps(safe, v) ? FUNDING_TAIL_MS : maxAge
    }
    const r = await this.fundingCache.get(fundingCacheKey(acc.accountKey, safe), keep, () => this.readOf(acc, safe, true))
    watch?.watch(acc.accountKey, safe, r.block)
    return r
  }

  /** otto/mamoru#501: whether the chain tail watches `safe` well enough for read `r` to be kept FUNDING_TAIL_MS (funding-tail.ts). */
  private tailKeeps(safe: Address, r: SafeRead): boolean {
    return this.tailWatch?.covers(safe, { block: r.block, deployed: r.deployed, at: this.homeReadAt.get(r) }) ?? false
  }

  /** otto/mamoru#340: funding's read of the Safe, after a look for a deposit. */
  private async fundingRead(acc: AccountState, safe: Address, fresh: boolean): Promise<SafeRead> {
    await this.waitForDeposits(acc, safe)
    return this.readSafeCached(acc, safe, fresh)
  }

  /** A look for a deposit (watchDeposits), waited on for `ms` at most. */
  private async waitForDeposits(acc: AccountState, safe: Address, ms = DEPOSIT_SCAN_WAIT_MS, through?: bigint): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([through === undefined ? this.watchDeposits(acc, safe) : this.watchDeposits(acc, safe, 0, through), new Promise<void>((done) => (timer = setTimeout(done, ms)))])
    clearTimeout(timer)
  }

  /**
   * otto/mamoru#618 (spec 020 HB-09, HB-13, HB-14): the deposits read up to `block`, so what a balance of that block holds is
   * not taken for money that was there before. A look that ended under it is made again, whatever its age, and waited on for
   * holdDepositWaitMs at most. False: not read.
   */
  private async depositsThrough(acc: AccountState, safe: Address, block: bigint): Promise<boolean> {
    const end = Date.now() + this.holdDepositWaitMs
    const read = () => this.depositsReadTo(acc, safe, block)
    // Twice: the look on its way may have started before that block.
    for (let i = 0; i < 2 && !read() && Date.now() < end; i++) await this.waitForDeposits(acc, safe, end - Date.now(), block)
    return read()
  }

  /** Whether a look for deposits read this Safe up to `block`. */
  private depositsReadTo(acc: AccountState, safe: Address, block: bigint): boolean {
    const w = this.depositLooks.get(acc.accountKey)
    return !!w && w.safe === safe.toLowerCase() && w.okBlock !== undefined && w.okBlock >= block
  }

  /** otto/mamoru#340: the last look for a deposit on this Safe read up to the head within DEPOSIT_CURRENT_MS. */
  private depositsCurrent(acc: AccountState, safe: Address): boolean {
    const w = this.depositLooks.get(acc.accountKey)
    return !!w && w.safe === safe.toLowerCase() && w.okAt !== undefined && Date.now() - w.okAt < DEPOSIT_CURRENT_MS
  }

  /**
   * otto/mamoru#340: looks for USDC sent to the Safe since the last look (deposits.ts), at most every `every` ms per
   * account (DEPOSIT_SCAN_MS; DEPOSIT_SCAN_BRAKED_MS over the RPC budget) and one look at a time. A deposit found is kept as a
   * history row and moves the account (fundingMoved), so the funding read after it goes to the chain. Never throws.
   * Only for an account of the state file: a read of an accountKey never seen (readOnly) leaves nothing behind.
   * `through`: a block the caller read already, so the look ends there or later (the head it asks for is shared and older).
   */
  private watchDeposits(acc: AccountState, safe: Address, every = DEPOSIT_SCAN_MS, through?: bigint): Promise<void> {
    if (this.store.state.accounts[acc.accountKey] !== acc) return Promise.resolve()
    let w = this.depositLooks.get(acc.accountKey)
    if (!w) this.depositLooks.set(acc.accountKey, (w = { at: 0, arriving: [], moved: new Set() }))
    if (w.pending) return w.pending
    const now = Date.now()
    if (now - w.at < (this.rpcOverBudget(now) ? Math.max(every, DEPOSIT_SCAN_BRAKED_MS) : every)) return Promise.resolve()
    w.at = now
    const look = w
    const p: Promise<void> = scoped('deposits', () => this.lookForDeposits(acc, safe, look, through))
      .catch((e) => logErr(`[deposits] ${acc.accountKey}:`, e))
      .finally(() => {
        if (look.pending === p) look.pending = undefined
      })
    look.pending = p
    return p
  }

  private async lookForDeposits(acc: AccountState, safe: Address, w: DepositLook, through = 0n): Promise<void> {
    const at = safe.toLowerCase()
    if (w.safe !== at) {
      w.safe = at
      w.cursor = w.saved = acc.depositsSeen?.safe === at ? BigInt(acc.depositsSeen.block) : undefined
      w.arriving = []
      w.okBlock = undefined
      w.moved.clear()
    }
    const known = await this.client.getBlockNumber({ cacheTime: DEPOSIT_HEAD_CACHE_MS })
    const head = known > through ? known : through
    // Final rows only up to `line`; the cursor never passes it (see DEPOSIT_CONFIRM_SECONDS). Above it, up to the head,
    // deposits are read again on every look, in the same eth_getLogs once the cursor is caught up, shown as arriving.
    const confirm = this.toBlocks(DEPOSIT_CONFIRM_SECONDS)
    const line = head > confirm ? head - confirm : 0n
    const usdc = address(this.policyOf(acc).savingsAsset, this.cfg.registry)
    const ownTx = new Set(acc.ops.flatMap((o) => (o.txHash ? [o.txHash.toLowerCase()] : [])))
    const foundAt = now()
    const found: DepositRow[] = []
    const moves: string[] = []
    // otto/mamoru#438: the USDC minted to the Safe (never a deposit) and where this look started, for the flow cover.
    const mints: MintRow[] = []
    const cursorBefore = w.cursor
    let rangeFrom: bigint | undefined
    try {
      const range = depositRange(w.cursor, head, DEPOSIT_PAGES_PER_PASS, this.toBlocks(DEPOSIT_BACKFILL_SECONDS))
      rangeFrom = range?.from
      let arriving: DepositRow[] | null = range ? null : []
      const above: DepositRow[] = []
      if (range) {
        // otto/mamoru#456: the pass in one request (DEPOSIT_LOOK_BLOCKS), the proxy splitting it into each provider's range.
        for (let from = range.from; from <= range.to; from += DEPOSIT_LOOK_BLOCKS) {
          const to = from + DEPOSIT_LOOK_BLOCKS - 1n < range.to ? from + DEPOSIT_LOOK_BLOCKS - 1n : range.to
          const logs = await readTransfersIn(this.client, usdc, safe, from, to)
          const rows = depositsOf(logs, safe, this.cfg.registry, foundAt, ownTx)
          found.push(...rows.filter((d) => BigInt(d.block) <= line))
          mints.push(...mintsOf(logs, safe, foundAt, ownTx).filter((m) => BigInt(m.block) <= line))
          moves.push(...balanceMoves(logs, safe))
          above.push(...rows.filter((d) => BigInt(d.block) > line))
          if (to === head) arriving = above
          w.cursor = to < line ? to : line > (w.cursor ?? 0n) ? line : w.cursor
        }
      }
      if (arriving) {
        // A row seen on an earlier look keeps its time; one a reorg dropped is gone from this read, so from the history.
        const before = new Map(w.arriving.map((d) => [depositId(d), d]))
        w.arriving = arriving.map((d) => before.get(depositId(d)) ?? d)
        w.okAt = Date.now()
        w.okBlock = head
      }
    } finally {
      // What the pages that answered found is kept, and the cursor stays where they ended.
      const { rows, added } = mergeDeposits(acc.deposits ?? [], found)
      if (added.length) acc.deposits = rows
      if (mints.length) acc.flowMints = mergeMints(acc.flowMints ?? [], mints)
      const cover = rangeFrom !== undefined && w.cursor !== cursorBefore ? coverAfterLook(acc.flowCover, at, cursorBefore, rangeFrom) : acc.flowCover
      const coverMoved = cover !== acc.flowCover
      acc.flowCover = cover
      if (w.cursor !== undefined) {
        acc.depositsSeen = { safe: at, block: w.cursor.toString() }
        if (added.length || mints.length || coverMoved || w.saved === undefined || w.cursor - w.saved >= this.blocks.depositsSave) {
          this.store.save()
          w.saved = w.cursor
        }
      }
      // Once per transfer (an arriving one moved the account already when it is confirmed later), dust never.
      const fresh = moves.filter((id) => !w.moved.has(id))
      if (w.moved.size > 1_000) w.moved.clear()
      for (const id of fresh) w.moved.add(id)
      if (added.length) console.log(`[deposits] ${acc.accountKey} ${added.length} deposit${added.length === 1 ? '' : 's'} to ${safe} through block ${w.cursor}`)
      if (fresh.length) this.fundingMoved(acc)
    }
    // The block's own time for a row the node gave none (rare: only for new deposits), after the balance moved.
    const untimed = [...(acc.deposits ?? []), ...w.arriving].filter((d) => d.at === foundAt)
    for (const block of new Set(untimed.map((d) => d.block))) {
      const t = await this.client.getBlock({ blockNumber: BigInt(block) }).then((b) => new Date(Number(b.timestamp) * 1000).toISOString(), () => null)
      if (t) for (const d of untimed) if (d.block === block) d.at = t
    }
    if (untimed.some((d) => (acc.deposits ?? []).includes(d))) this.store.save()
  }


  /** readSafe with the positions Mamoru admitted on this account named (otto/mamoru#140 part2 #4: see MAX_INVENTORY). */
  /**
   * `display`: funding's shared read (readSafeCached), the only one that may take a Safe read without code within
   * NO_CODE_KEEP_MS as still undeployed (otto/mamoru#456). Owner prepares and submits always ask the chain.
   */
  private async readOf(acc: AccountState, safe: Address, display = false): Promise<SafeRead> {
    // The ids as they were when the read started: an id admitted while it was in flight (onMinted) was not looked
    // for, and is never pruned on this read's word.
    const asked = acc.admittedTokenIds ? [...acc.admittedTokenIds] : undefined
    if (this.hasVaults(acc) && !acc.vaultsSeen && this.store.state.accounts[acc.accountKey] === acc) {
      acc.vaultsSeen = true
      this.store.save()
    }
    const codeKey = `${acc.accountKey}:${safe.toLowerCase()}`
    const startedAt = Date.now()
    const gen = this.moveGen.get(acc.accountKey) ?? 0
    const noCode = this.noCodeAt.get(codeKey)
    const undeployed = display && noCode !== undefined && startedAt >= noCode && startedAt - noCode < NO_CODE_KEEP_MS
    const r = await readSafe(this.client, safe, this.cfg.registry, { ...(asked ? { admitted: asked.map((id) => BigInt(id)) } : {}), ...(undeployed ? { undeployed: true } : {}) })
    // Kept only from a read that asked the chain with no move of the account (an owner op, a deposit) while it ran: a
    // generation, not a time, so a clock set back cannot let a read from before a move through.
    if (r.deployed) this.noCodeAt.delete(codeKey)
    else if (!undeployed && (this.moveGen.get(acc.accountKey) ?? 0) === gen) this.noCodeAt.set(codeKey, startedAt)
    this.homeReadAt.set(r, Date.now())
    // Sol review #6: the record holds what the Safe still owns, so it stays bounded. Pruned from a read that saw every
    // NFT (enumerated) or checked the admitted ids one by one (ownerOf), never from a capped enumeration.
    const sawAll = r.byId ? (asked?.length ?? 0) <= MAX_INVENTORY : (r.positionCount ?? 0) <= MAX_INVENTORY
    if (asked && acc.admittedTokenIds && sawAll && this.store.state.accounts[acc.accountKey] === acc) {
      const owned = new Set([...(r.ownedIds ?? r.positions.map((p) => p.tokenId))].map((id) => id.toString()))
      const wasAsked = new Set(asked)
      // One synchronous step from the current record: only ids this read looked for and did not find go, and only
      // when the read's block is not before the id's mint (Sol review round 2 #3: a lagging provider never prunes it).
      const before = (id: string) => acc.admittedAt?.[id] !== undefined && r.block < BigInt(acc.admittedAt[id]!)
      const kept = acc.admittedTokenIds.filter((id) => !wasAsked.has(id) || owned.has(id) || before(id))
      if (kept.length !== acc.admittedTokenIds.length) {
        const gone = new Set(acc.admittedTokenIds.filter((id) => !kept.includes(id)))
        acc.admittedTokenIds = kept
        if (acc.admittedAt) acc.admittedAt = Object.fromEntries(Object.entries(acc.admittedAt).filter(([id]) => !gone.has(id)))
        this.store.save()
      }
    }
    return r
  }

  /**
   * otto/mamoru#135: something of this account moved (an owner op, the owner-tx progress line, an engine journal
   * move, the engine starting or ending an entry): the next funding read goes to the chain.
   */
  private fundingMoved(acc: AccountState): void {
    this.accountMoved(acc.accountKey)
  }

  /** fundingMoved by the account's key (otto/mamoru#501: the chain tail names a Safe funding read, whatever the store holds). */
  private accountMoved(accountKey: string): void {
    // otto/mamoru#456: and a Safe read without code is asked about its code again (an owner op may have deployed it).
    this.moveGen.set(accountKey, (this.moveGen.get(accountKey) ?? 0) + 1)
    for (const k of [...this.noCodeAt.keys()]) if (k.startsWith(`${accountKey}:`)) this.noCodeAt.delete(k)
    // Every Safe this account was read for, not only acc.ctx's: a request's context is what funding keys by.
    this.fundingCache.invalidateWhere((k) => isAccountKey(k, accountKey))
    // otto/mamoru#502: and its next review is a full one.
    this.reviewGate?.moved(accountKey)
  }

  /** Between operations: whether the engine is working through an entry, and when it looks at the account next. */
  private engineView(acc: AccountState): FundingView['engine'] {
    const runner = acc.active ? this.runners.get(acc.accountKey) : undefined
    if (!runner || runner.stopped) return null
    const waiting = runner.waiting?.length ? { waiting: runner.waiting, reviewedAt: runner.reviewedAt === undefined ? null : new Date(runner.reviewedAt).toISOString() } : {}
    const holds = runner.rangeHolds?.length ? { rangeHolds: runner.rangeHolds } : {}
    const savings = { ...(runner.savingsWait ? { savingsWait: runner.savingsWait } : {}), ...(runner.vaultMin ? { vaultMinUsdc: runner.vaultMin } : {}) }
    return { placing: (runner.followUps ?? 0) > 0, nextReviewAt: runner.nextAt === undefined ? null : new Date(runner.nextAt).toISOString(), ...holds, ...waiting, ...savings }
  }

  /** What is in flight for this account: an owner transaction the operator is executing, else a live engine op. */
  progressOf(acc: AccountState): Progress | null {
    const owner = this.busy.get(acc.accountKey)
    if (owner) return { ...owner }
    const runner = this.runners.get(acc.accountKey)
    if (!runner) return null
    const o = runner.engine.journal.ops.findLast((x) => !isTerminal(x.state))
    if (!o) {
      // otto/mamoru#215: a burn on its way to the Monad sleeve, until it is minted there.
      const b = this.cfg.bridgeMonad?.pending(acc.accountKey)
      return b ? { step: 'bridging', pool: b.pool, since: b.at, bridge: this.cfg.bridgeMonad!.view(b.id)! } : null
    }
    return { step: ENGINE_STEP[o.kind], pool: o.intent.pool, since: this.since(acc.accountKey, `${runner.epoch}-${runner.run}-${o.opId}`), ...(o.intent.kind === 'bridge_out' ? { bridge: opIntentView(o.intent).bridge! } : {}) }
  }

  /** First time this engine op was seen in flight (the journal keeps no timestamps). */
  private since(key: string, opKey: string): string {
    const k = `${key}|${opKey}`
    let at = this.seenAt.get(k)
    if (!at) {
      if (this.seenAt.size > 1000) this.seenAt.clear()
      this.seenAt.set(k, (at = now()))
    }
    return at
  }

  private setBusy(acc: AccountState, step: Progress['step']): void {
    this.busy.set(acc.accountKey, { step, since: now() })
    this.fundingMoved(acc)
  }

  /** GET /ops. Failed engine ops are internal attempts: left out unless `all` (debugging). */
  ops(ctx: AccountContext, after: string | null, includeFailedEngine = false, kind?: string | null, withDeposits = false): { ops: OpView[] } {
    const { acc } = this.account(ctx, { readOnly: true })
    // otto/mamoru#293 (#295): every migrate-v4 op of the account, unwindowed, with its migrateStep and state.
    if (kind === 'migrate-v4') return { ops: acc.ops.filter((o) => o.kind === 'migrate-v4').map((o) => ({ ...o })) }
    // reconcileSoon is itself a no-op on an account with no unsettled own-* op (true of any account this readOnly
    // call just built in memory, which always starts with ops: []) — but it is never run against one that is not
    // the store's own record, so it can never schedule work against an object a mutating call will later replace.
    if (this.store.state.accounts[acc.accountKey] === acc) this.reconcileSoon(acc)
    const kept = collapseFailed(includeFailedEngine ? acc.ops : acc.ops.filter((o) => !(o.opId.startsWith('eng-') && o.state === 'failed')))
    // otto/mamoru#215: a bridge row shows where its burn is now (burned on Base, minted on Monad), from the bridge journal.
    const moving = acc.active ? this.strategyMoveOf(acc)?.id : undefined
    const all: OpView[] = kept.map((o) => {
      const b = o.bridge && this.cfg.bridgeMonad?.view((o as { userOpHash?: Hex }).userOpHash)
      const op = b ? { ...o, bridge: b } : o
      return op.choice && op.choice.id === moving ? { ...op, choice: { ...op.choice, running: true } } : op
    })
    // otto/mamoru#340: and every deposit found (watchDeposits), after the ops (the history orders by block and time):
    // the final ones, then those less than DEPOSIT_CONFIRM_SECONDS deep, as arriving.
    // Only to a client that asks (`deposits=1`): an app from before them would count an arriving one as an op in flight
    // and poll at its 4 s pace until it is final. A transfer in a transaction of one of the account's ops (a vault
    // redeem the look saw before the op's hash was stored) is never a deposit.
    const look = this.depositLooks.get(acc.accountKey)
    const ownTx = new Set(acc.ops.flatMap((o) => (o.txHash ? [o.txHash.toLowerCase()] : [])))
    const deposits = !withDeposits
      ? []
      : [...(acc.deposits ?? []).map((d) => depositOpView(d)), ...(look?.safe === acc.ctx.address.toLowerCase() ? look.arriving.map((d) => depositOpView(d, true)) : [])].filter((d) => !ownTx.has(d.txHash!.toLowerCase()))
    if (!after) return { ops: [...all, ...deposits] }
    // An op id cursor pages the ops as before; deposit rows are not in that order, so a deposit's id as the cursor is
    // answered like an unknown one (everything), never with a slice that would skip ops added after it.
    if (after.startsWith('dep-')) return { ops: [...all, ...deposits] }
    const i = all.findIndex((o) => o.opId === after)
    if (i >= 0) return { ops: all.slice(i + 1) }
    const t = Date.parse(after)
    return { ops: Number.isNaN(t) ? [...all, ...deposits] : [...all, ...deposits].filter((o) => Date.parse(o.updatedAt) > t) }
  }

  // ---- owner side: prepare -------------------------------------------------

  private assertLive(): void {
    // otto/mamoru#63: off Base nothing is prepared or signed, live or not, fork or mainnet (fail closed), unless this
    // operator was opted into writing to that chain (otto/mamoru#61).
    const refusal = this.writeRefusal()
    if (refusal) throw new HttpError(503, 'CHAIN_READ_ONLY', refusal)
    if (!this.cfg.live) throw new HttpError(503, 'DRY_RUN_STOP', 'operator is not live (MAMORU_LIVE=1 on chain 8453 required)')
  }

  /** otto/mamoru#63, #61: why this operator may not write (chain.ts `writeRefusal` with its opt-in), or null. */
  private writeRefusal(): string | null {
    return writeRefusal(this.cfg.registry, this.cfg.chainWrites ? { chainId: this.cfg.chainId, optIn: this.cfg.chainWrites } : undefined)
  }

  /** The name of the chain the operator writes to, for the summaries the owner signs ("Base" on Base). */
  private chainName(): string {
    return isChainId(this.cfg.registry.chainId) ? chainOf(this.cfg.registry.chainId).name : this.cfg.registry.chain
  }

  /** The symbol of the chain's native asset ("ETH" on Base, "MON" on Monad). */
  private nativeSymbol(): string {
    return isChainId(this.cfg.registry.chainId) ? chainOf(this.cfg.registry.chainId).native.symbol : 'ETH'
  }

  /**
   * What the relayer's top-up adds over the policy reserve: the first userOp's prefund leaves the Safe for its EntryPoint
   * deposit, and decide holds every operation while the Safe is under the reserve. On Base, TOP_UP_MARGIN_WEI as always.
   * otto/mamoru#61: off Base (MON at ~100 gwei) that figure is nothing; it is one engine userOp's prefund at its largest
   * (the engine's fixed limits, ONE_ACTION_GAS_UNITS) at twice the gas price read now.
   */
  private async topUpMarginWei(): Promise<bigint> {
    return this.offBase() ? ONE_ACTION_GAS_UNITS * (await this.gasPrice()) * 2n : TOP_UP_MARGIN_WEI
  }

  /** Whether the operator writes to a chain other than Base (otto/mamoru#61): Base-only routes stay closed there. */
  private offBase(): boolean {
    return this.cfg.registry.chainId !== BASE_CHAIN_ID
  }

  private async hold(acc: AccountState, live: LiveAccount, kind: OwnerKind, calls: Parameters<typeof ownerSafeTx>[0], summary: string[], extra: Partial<Prepared> = {}): Promise<OwnerTxToSign> {
    if (this.strandedForHold(acc, kind, extra)) throw operationSettling()
    const { nonce, deployed } = await readSafeNonce(this.client, live.safe)
    const approver = await this.assertApprover(live)
    // otto/mamoru#163: an activation whose outcome is unresolved can still run while the Safe nonce is its own. One that
    // replaces it is signed for that same nonce (the current one), so only one of them can ever execute. If the Safe
    // moved past it, it ran or never will: that is settled first (under this same account lock), and no new start is
    // signed while it cannot be. (An unresolved renewal is already handled by settleRenewals: the next renewal or stop
    // revokes its grants, and it is applied only once proven.)
    if (kind === 'activate') {
      let n = this.unresolvedNonce(acc)
      if (n !== null && n < nonce) {
        try {
          await this.reconcileOwner(acc)
        } catch (e) {
          logErr(`[reconcile] ${acc.accountKey} before a Start:`, e)
        }
        n = this.unresolvedNonce(acc)
        // The earlier start may have just been settled as run (relayed by anyone between Start's checks and the nonce
        // read): the account runs now, or has grants to revoke first. No approval for the next nonce is handed out.
        if (acc.active) throw new HttpError(409, 'ALREADY_ACTIVE', 'the engine is already active for this account')
        if (acc.superseded?.length) throw new HttpError(409, 'STOP_FIRST', 'earlier Mamoru grants are still enabled on your Safe: stop first to revoke them, then start')
      }
      if (n !== null && n < nonce) throw new HttpError(409, 'OWNER_OP_SETTLING', 'an earlier approval of this account is still being settled from the chain: try again in a minute')
    }
    // otto/mamoru#140 (part2 #6): past the sponsorship limits the Safe pays its own fee, and the summary says so.
    const fee = await this.feePlan(acc, live, kind, extra.revokeOnly === true, deployed, approver.create ? SIGNER_CREATE_GAS : 0n)
    const tx: SafeTx = fee.refund ? { ...ownerSafeTx(calls, nonce, this.cfg.registry), refund: fee.refund } : ownerSafeTx(calls, nonce, this.cfg.registry)
    const safeTxHash = safeTxHashOf(live, tx)
    // otto/mamoru#293: a migration is exactly what buildMigrateV4 gives for its input (the Worker rebuilds it the same way).
    if (kind === 'migrate-v4' && (!extra.built || extra.built.safeTxHash.toLowerCase() !== safeTxHash.toLowerCase() || extra.built.input.safeNonce !== nonce.toString() || fee.refund)) {
      throw new HttpError(409, 'ONE_AUTH_STALE', 'your Safe changed while the update was prepared: prepare it again')
    }
    // #309 (a): a V4 activation is the builder's tx too. Review r2 of #235 (Opus P2-2): never one the Safe pays itself (a
    // refund changes the hash, the Worker could not rebuild what the owner signs): as a migration, it waits for Mamoru to pay.
    // otto/mamoru#428: a return home is exactly the builder's tx too (the Worker rebuilds it), so never one the Safe pays itself.
    if (extra.returnHome && (fee.refund || extra.returnHome.safeTxHash.toLowerCase() !== safeTxHash.toLowerCase() || extra.returnHome.input.safeNonce !== nonce.toString())) {
      throw new HttpError(fee.refund ? 503 : 409, fee.refund ? 'SPONSOR_UNAVAILABLE' : 'RETURN_HOME_STALE', fee.refund ? 'Mamoru cannot pay for this right now: nothing was changed, try again later' : 'your Safe on Monad changed while this was prepared: prepare it again')
    }
    // Spec 014 RH-07: the owner sale (step A0) is exactly the builder's tx as well, and never Safe-paid.
    if (extra.monadSell && (fee.refund || extra.monadSell.safeTxHash.toLowerCase() !== safeTxHash.toLowerCase() || extra.monadSell.input.safeNonce !== nonce.toString())) {
      throw new HttpError(fee.refund ? 503 : 409, fee.refund ? 'SPONSOR_UNAVAILABLE' : 'RETURN_HOME_STALE', fee.refund ? 'Mamoru cannot pay for this right now: nothing was changed, try again later' : 'your Safe on Monad changed while this was prepared: prepare it again')
    }
    // otto/mamoru#430: a Stop is exactly what buildStop gives for its input, the fee included (the Worker rebuilds it).
    let stopInput: StopInput | undefined
    if (extra.stopPlan) {
      const r = fee.refund
      stopInput = { chainId: this.cfg.chainId, safe: live.safe, safeNonce: nonce.toString(), ...extra.stopPlan, ...(r ? { refund: { safeTxGas: r.safeTxGas.toString(), baseGas: r.baseGas.toString(), gasPrice: r.gasPrice.toString(), refundReceiver: r.refundReceiver } } : {}) }
      let rebuilt: Hex | null = null
      try {
        rebuilt = buildStop(stopInput, this.cfg.registry).safeTxHash
      } catch (e) {
        logErr(`[owner] ${acc.accountKey} stop: the builder refuses its own input:`, e)
      }
      if (rebuilt?.toLowerCase() !== safeTxHash.toLowerCase()) throw safeHttpError(500, 'OPERATOR_ERROR')
    }
    // otto/mamoru#618: a change of strategy is the builder's tx too (the Worker rebuilds it), so never one the Safe pays itself.
    if (extra.strategyMove) {
      if (fee.refund) throw new HttpError(503, 'SPONSOR_UNAVAILABLE', 'Mamoru cannot pay for this right now: nothing was changed, try again later')
      extra.strategyMove = { ...extra.strategyMove, safeNonce: nonce.toString() }
      if (buildStrategyMove(extra.strategyMove, this.cfg.registry).safeTxHash.toLowerCase() !== safeTxHash.toLowerCase()) throw safeHttpError(500, 'OPERATOR_ERROR')
    }
    if (kind === 'activate' && extra.built && fee.refund) throw new HttpError(503, 'SPONSOR_UNAVAILABLE', 'Mamoru cannot pay for this Start right now: nothing was changed, try again later')
    if (kind === 'activate' && extra.built && (extra.built.safeTxHash.toLowerCase() !== safeTxHash.toLowerCase() || extra.built.input.safeNonce !== nonce.toString())) {
      throw new HttpError(409, 'ONE_AUTH_STALE', 'your Safe changed while the Start was prepared: prepare it again')
    }
    const prepareId = toHex(randomBytes(16)).slice(2)
    const expires = Date.now() + PREPARE_TTL_MS
    for (const [id, p] of this.prepared) if (p.expires < Date.now()) this.prepared.delete(id)
    // part2 #7: a few open prepares per account and kind of exit (the oldest goes; a Stop never evicts, nor is evicted
    // by, anything else), and a ceiling over all of them that a Stop is never refused by.
    const stop = kind === 'stop'
    const safe = live.safe.toLowerCase()
    const mine = [...this.prepared.values()].filter((p) => (p.safe ?? '') === safe && (p.kind === 'stop') === stop).sort((a, b) => a.expires - b.expires)
    for (const p of mine.slice(0, Math.max(0, mine.length - PREPARED_PER_ACCOUNT + 1))) this.prepared.delete(p.prepareId)
    if (!stop && this.prepared.size >= PREPARED_MAX) throw safeHttpError(503, 'OPERATOR_BUSY')
    // otto/mamoru#151: a renewal's grants are all of one policy, the one its summary was built from (renewPolicyOf).
    const policyId = kind === 'renew' ? renewPolicyOf(extra.grants ?? []) : undefined
    this.prepared.set(prepareId, { prepareId, accountKey: acc.accountKey, kind, tx, safeTxHash, expires, ...extra, ...(policyId ? { policyId } : {}), safe, ...(fee.sponsorKind ? { sponsorKind: fee.sponsorKind } : {}), ...(fee.feeWei ? { feeWei: fee.feeWei.toString() } : {}) })
    return { safe: live.safe, chainId: this.cfg.chainId, safeTxHash, summary: fee.line ? [...summary, fee.line] : summary, expiresAt: new Date(expires).toISOString(), prepareId, ...(policyId ? { policyId } : {}), ...(kind === 'renew' ? { move: extra.move === true } : {}), ...(extra.remote ? { remote: { chainId: extra.remote.chainId, address: extra.remote.address, spec: extra.remote.spec } } : {}), ...(kind === 'migrate-v4' ? { ...migrateFields(tx, extra.step ?? 0, movedTo(calls)), ...(extra.built ? { input: extra.built.input } : {}) } : {}), ...(kind === 'activate' && extra.built ? { input: extra.built.input } : {}), ...(extra.returnHome ? { returnHome: extra.returnHome.input } : {}), ...(extra.monadSell ? { monadSell: extra.monadSell.input } : {}), ...(stopInput ? { stop: stopInput } : {}), ...(extra.strategyMove ? { strategyMove: extra.strategyMove } : {}) }
  }

  /** The policy a renewal of `acc` targets now: the move's target when one is offered, else the account's own. */
  renewTarget(acc: AccountState): string {
    return (this.v4Target(acc) ?? this.policyOf(acc)).policyId
  }

  // ---- owner side: who pays (otto/mamoru#140 part2 #6) -----------------------

  private sponsorPolicy(): SponsorPolicy {
    // otto/mamoru#61: DEFAULT_SPONSOR and SPONSOR_BOUNDS are Base ETH; an operator writing to Monad counts in MON, and a
    // configured policy is never loosened by the Monad default (monadSponsor: the stricter of the two, field by field).
    if (this.offBase()) return monadSponsor(this.cfg.sponsor)
    return this.cfg.sponsor ? boundedSponsor(this.cfg.sponsor) : DEFAULT_SPONSOR
  }

  /** This account's sponsored owner transactions of the last 24 h, pruned in place, and every account's. */
  private sponsoredOf(acc: AccountState, at: number): { own: SponsorEntry[]; all: SponsorEntry[] } {
    const own = recentSponsored(acc.sponsored, at)
    if (acc.sponsored && own.length !== acc.sponsored.length) acc.sponsored = own
    const all = Object.values(this.store.state.accounts).flatMap((a) => (a.accountKey === acc.accountKey ? own : recentSponsored(a.sponsored, at)))
    // A view not stored yet (an account's first prepare) has entries of its own only once stored.
    return { own, all: this.store.state.accounts[acc.accountKey] ? all : [...all, ...own] }
  }

  private async gasPrice(): Promise<bigint> {
    try {
      const p = await this.client.getGasPrice()
      if (p > 0n) return p
    } catch (e) {
      // otto/mamoru#61: FALLBACK_GAS_PRICE is a Base figure: off Base nothing is priced or sent on a guess.
      if (this.offBase()) throw Object.assign(new HttpError(503, 'GAS_PRICE_UNAVAILABLE', 'the network fee could not be read just now: nothing was sent, try again in a minute'), { cause: e })
    }
    if (this.offBase()) throw new HttpError(503, 'GAS_PRICE_UNAVAILABLE', 'the network fee could not be read just now: nothing was sent, try again in a minute')
    return FALLBACK_GAS_PRICE
  }

  private gasOf(kind: OwnerKind | SponsoredKind): bigint {
    return kind === 'renew' ? RENEW_TX_GAS : OWNER_TX_GAS
  }

  /**
   * Whether the relayer pays this owner transaction or the Safe does. Within the sponsorship limits the relayer pays,
   * as before, and the payment is counted (chargeSponsor, before anything is sent). Past them:
   * - a transfer or a Stop: the SafeTx refunds the fee from the Safe's ETH to the relayer, at no more than twice the
   *   current gas price, so an exit is never locked behind a limit while the Safe can pay for itself;
   * - a revoke-only Stop whose Safe cannot pay: an emergency revocation, sponsored up to EMERGENCY_REVOKES_PER_DAY per
   *   account and counted; it does no work but revoking, so the exemption buys nothing else;
   * - a renewal: refused until the limit frees (it is not an exit, and too large to be Safe-paid).
   * Anything else that cannot be paid is told what to send or when sponsorship frees up.
   */
  private async feePlan(acc: AccountState, live: LiveAccount, kind: OwnerKind, revokeOnly: boolean, deployed: boolean, signerGas = 0n): Promise<{ refund?: NonNullable<SafeTx['refund']>; feeWei?: bigint; line?: string; sponsorKind?: SponsoredKind }> {
    if (!SPONSORED_KINDS.has(kind)) return {}
    const price = await this.gasPrice()
    const at = Date.now()
    const { own, all } = this.sponsoredOf(acc, at)
    const policy = this.sponsorPolicy()
    const no = sponsorRefusal(policy, own, all, kind as SponsoredKind, this.gasOf(kind) * price, at)
    if (!no) return { sponsorKind: kind as SponsoredKind }
    const until = new Date(no.until).toISOString()
    if (kind === 'renew') throw new HttpError(429, no.code, `Mamoru has paid for as many renewals as it can today; renew after ${until}`)
    const gasPrice = price * 2n
    // Sol review round 2 #2: a Safe not deployed yet is deployed by the relayer first; the refund pays that back too.
    const baseGas = SAFE_PAID_BASE_GAS + (deployed ? 0n : DEPLOY_GAS) + signerGas
    const feeWei = (this.gasOf(kind) + baseGas) * gasPrice
    // An undeployed Safe can pay too: ETH sent to its address is there once the relayer deploys it.
    const eth = await this.client.getBalance({ address: live.safe })
    if (eth >= feeWei) {
      return {
        refund: { safeTxGas: this.gasOf(kind), baseGas, gasPrice, refundReceiver: this.relayer.address as Address },
        feeWei,
        line: `Your Safe pays this transaction's network fee to Mamoru's relayer, at most about ${fmtUnits(feeWei, 18)} ${this.nativeSymbol()} (sponsored transactions are used up until ${until})`,
      }
    }
    if (kind === 'stop' && revokeOnly && !sponsorRefusal(policy, own, all, 'revoke', 0n, at)) return { sponsorKind: 'revoke' }
    // Rounded up to what fmtUnits shows (6 decimals), so the amount named is always enough.
    const short = ((feeWei - eth + 999_999_999_999n) / 1_000_000_000_000n) * 1_000_000_000_000n
    throw new HttpError(429, no.code, `Mamoru has paid for as many of this account's transactions as it can today. Send at least ${fmtUnits(short, 18)} ${this.nativeSymbol()} to your Safe ${live.safe} so it pays its own network fee, or try again after ${until}`)
  }

  /**
   * Base caps a transaction at 2^24 gas (EIP-7825); a fork does not. SmartSession.enableSessions costs ~1-3M gas per
   * session, so the full multi-pool v2 set (12 sessions, ~18.2M) reverts GS013 on real Base. Keep every entry grant
   * and drop the manage-any/convert-any pairs of the lowest-preference buckets until the simulated tx fits. The engine
   * discards a proposal whose session is missing (SESSION_MISSING), so a dropped pair only disables re-range/reduce
   * for that pool, until the owner adds it with one more approval (planExtend).
   */
  private async fitActivation(
    live: LiveAccount,
    policy: PolicyVersion,
    allKeys: string[],
    build: (keys: string[]) => ReturnType<typeof instantiateGrant>[],
    acc: AccountState,
    block: bigint,
    reserve?: LiveGasReserve,
  ): Promise<{ keys: string[]; grants: ReturnType<typeof instantiateGrant>[]; batch: ReturnType<typeof activationBatch> }> {
    const droppable = this.droppablePairs(policy, allKeys)
    let keys = allKeys
    for (let i = 0; ; i++) {
      const grants = build(keys)
      const batch = activationBatch(live, grants, acc.revoked, { trust: !acc.trusted, ...(reserve ? { reserve } : {}) })
      // otto/mamoru#15: the static estimate counts the reserve swap too (the simulation sees it).
      const gas = await this.activationGas(live, batch.calls, grants.length, block, reserve ? 400_000n + BigInt(grants.length) * STATIC_GAS_PER_SESSION + STATIC_GAS_RESERVE_SWAP : undefined)
      if (gas <= ACTIVATION_GAS_BUDGET || i >= droppable.length) {
        if (keys.length < allKeys.length) console.log(`[activate] ${live.safe} ~${gas} gas: dropped ${allKeys.filter((k) => !keys.includes(k)).join(', ')} to fit ${this.chainName()}'s per-tx gas cap`)
        return { keys, grants, batch }
      }
      keys = keys.filter((k) => !droppable[i]!.includes(k))
    }
  }

  /** Simulated gas of the activation calls from the Safe plus calldata and Safe/WebAuthn overhead; a static estimate when the simulation is unavailable (e.g. undeployed Safe). */
  private async activationGas(live: LiveAccount, calls: Parameters<typeof ownerSafeTx>[0], sessions: number, block: bigint, fallback?: bigint): Promise<bigint> {
    return (await this.activationGasOf(live, calls, sessions, block, fallback)).gas
  }

  /**
   * otto/mamoru#446 (#259 b): the gas the owner's Safe transaction carrying `calls` needs, as eth_estimateGas of that
   * very execTransaction sent by an owner with a pre-validated signature (`r` = the owner, `s` = 0, `v` = 1: the Safe
   * takes a hash its sender approves). On Base this measured within 33k of the signed transaction's estimate, the
   * difference being the WebAuthn check, which PASSKEY_VERIFY_GAS covers. The SAR figure (×9/8 + 300k) came to ~1.6x
   * the receipt and split the v5 -> v6 move into two signatures. Only for a deployed Safe: a call to an address with
   * no code succeeds without running the batch, a figure that measures nothing (merge gate r1). Null when it cannot be
   * read (a batch that reverts, a node that will not estimate from a contract): ownerTxGasLimit then, as before. A
   * Safe that pays its own fee (`refund` in the held tx) also pays the relayer inside execTransaction: an ETH transfer
   * of some 10k gas, inside the margin PASSKEY_VERIFY_GAS leaves over the ~33k WebAuthn check.
   */
  private async ownerTxGasEstimate(live: LiveAccount, calls: Parameters<typeof ownerSafeTx>[0], block: bigint): Promise<bigint | null> {
    // otto/mamoru#613: the owner that will sign, when any passkey of the account may.
    const approver = live.approver ? await this.approverCheck(live) : null
    const owner = approver && !approver.refusal ? approver.signer.address : live.owners[0]
    if (!owner || !calls.length) return null
    try {
      const approved = concat([pad(owner, { size: 32 }), pad('0x00', { size: 32 }), '0x01'])
      const est = await this.client.estimateGas({ account: owner, to: live.safe, data: execData(ownerSafeTx(calls, 0n, this.cfg.registry), approved), blockNumber: block })
      // otto/mamoru#287: a chain that reports the whole gas given measured nothing.
      return est > 0n && est < SIM_CALL_GAS ? est + PASSKEY_VERIFY_GAS : null
    } catch {
      return null
    }
  }

  /**
   * otto/mamoru#151: the gas limit the owner's Safe transaction carrying `calls` needs, or null when it cannot be read.
   * The batch runs in one simulation in the Safe's own context: `Safe.simulateAndRevert(MultiSendCallOnly, multiSend)`
   * delegatecalls the batch exactly as execTransaction does, then reverts, so no refund is netted out of the gas used
   * (a reverted call refunds nothing). Inner success is the first word of the revert data. Scaled by 9/8 and plus
   * PASSKEY_VERIFY_GAS: on a Base fork eth_estimateGas of the signed owner transaction was 1.10-1.113 x this figure over
   * eight v4/v5 approval transactions (t8-fork.ts prints both), from execTransaction around the batch and the nested
   * calls' 63/64 rule; the passkey (WebAuthn) check replaces the fork's EOA signature.
   */
  private async ownerTxGasLimit(live: LiveAccount, calls: Parameters<typeof ownerSafeTx>[0], block: bigint): Promise<bigint | null> {
    const run = await this.batchInSafe(live.safe, calls, block)
    // otto/mamoru#287: Monad reports the whole gas a simulated call is given as its gasUsed; that measured nothing.
    if (!run?.success || run.gasUsed >= SIM_CALL_GAS) return null
    return (run.gasUsed * 9n) / 8n + PASSKEY_VERIFY_GAS
  }

  /**
   * The owner batch run once in the Safe's own context: `Safe.simulateAndRevert(MultiSendCallOnly, multiSend)`, sent by
   * the relayer, delegatecalls the batch exactly as execTransaction does, then reverts with the inner success as its
   * first word. One call or many, through MultiSendCallOnly (a single call is sent to its target directly; through
   * MultiSend it costs a little more, so a gas figure stays on the safe side). Null when it could not be read (no
   * provider answer, an undeployed Safe). otto/mamoru#287: the relayer is an EOA, so Monad runs it too.
   */
  private async batchInSafe(safe: Address, calls: readonly { to: Address; data: Hex; value?: bigint }[], block: bigint): Promise<{ success: boolean; gasUsed: bigint } | null> {
    if (!calls.length) return null
    try {
      const ms = multiSendCallOnly(calls.map((c) => ({ to: c.to, value: c.value ?? 0n, data: c.data })), this.cfg.registry)
      const data = encodeFunctionData({ abi: storageAccessibleAbi, functionName: 'simulateAndRevert', args: [ms.to, ms.data] })
      const [res] = await simulateCalls(this.client, [{ from: this.relayer.address, to: safe, data }], block)
      if (!res || res.returnData.length < 2 + 64 * 2) return null
      return { success: BigInt(res.returnData.slice(0, 66)) === 1n, gasUsed: res.gasUsed }
    } catch {
      return null
    }
  }

  /** `activationGas`, and whether it was simulated (false: the static estimate). */
  private async activationGasOf(live: LiveAccount, calls: Parameters<typeof ownerSafeTx>[0], sessions: number, block: bigint, fallback?: bigint): Promise<{ gas: bigint; simulated: boolean }> {
    const bytes = calls.reduce((n, c) => n + BigInt((c.data.length - 2) / 2), 0n)
    const overhead = 16n * bytes + ACTIVATION_OVERHEAD_GAS
    let res: SimCallResult[] | null = null
    try {
      res = await simulateCalls(this.client, calls.map((c) => ({ from: live.safe, to: c.to, data: c.data })), block)
    } catch {
      // fall through to the static estimate
    }
    // otto/mamoru#287: a gasUsed of the whole gas given (Monad) measured nothing.
    if (res?.every((x) => x.status === 'success' && x.gasUsed < SIM_CALL_GAS)) return { gas: res.reduce((n, x) => n + x.gasUsed, 0n) + overhead, simulated: true }
    // otto/mamoru#286: a call that reverts here is never sent to the owner to sign. The per-call run is not the Safe's
    // own execution, so the batch is run once in the Safe's context first: only a revert there refuses the prepare.
    // On Monad the per-call run is refused ("sender not eoa", res null) and only the Safe-context run can say it.
    const bad = res?.findIndex((x) => x.status !== 'success') ?? -1
    if ((bad >= 0 || res === null) && (await this.batchInSafe(live.safe, calls, block))?.success === false) {
      if (bad >= 0) logErr(`[owner] ${live.safe} gas simulation: call ${bad} to ${calls[bad]!.to} (${calls[bad]!.data.slice(0, 10)}) reverts:`, res![bad]!.error ?? res![bad]!.returnData)
      throw new HttpError(409, 'SIMULATION_FAILED', bad >= 0 ? `call ${bad + 1} of ${calls.length} (${calls[bad]!.data.slice(0, 10)} on ${calls[bad]!.to}) would revert` : `the batch of ${calls.length} call(s) would revert`)
    }
    return { gas: (fallback ?? 400_000n + BigInt(sessions) * STATIC_GAS_PER_SESSION) + overhead, simulated: false }
  }

  /**
   * The engine's session grants for one owner approval, sized at the account cap and valid from now for the policy's
   * validity, with the Safe transaction that enables them. A first approval and a renewal sign the same thing.
   */
  /** `reserve`: a first activation that buys the Safe's own gas reserve in the same transaction (otto/mamoru#15, self-reserve.ts). */
  private async approval(acc: AccountState, live: LiveAccount, policy: PolicyVersion, r: Awaited<ReturnType<typeof readSafe>>, cap: bigint, only?: string[], mode: 'full' | 'extend' = 'full', reserve?: LiveGasReserve, remote?: RemoteSafeRecord) {
    // otto/mamoru#140 (part2 #7): a new key stays with the prepare (Prepared.sessionKey) until the owner's signature
    // over these grants is proven; nothing is written for an account that only prepares.
    const newKey = acc.sessionKey ? undefined : generatePrivateKey()
    const sessionKey = privateKeyToAccount(acc.sessionKey ?? newKey!).address
    // Sized at the account cap, not the observed deposit: the same signature bounds any deposit up to the cap,
    // so the owner can sign before any USDC arrives (armed activation). Priced at each pool's TWAP, not slot0, which a
    // swap in the read block could move to shrink or inflate the volatile caps the owner signs (otto/mamoru#140).
    const prices = await this.approvalPrices(policy, r.block)
    const caps = computeCaps(policy, cap, prices)
    // Spec 007 T7 (P1 1): a v4 policy's grants go out with MamoruActionPolicy (and its per-pool Init) and
    // MamoruGasPolicy, bound to the deployed addresses the policy config names; never without them.
    const v4 = isV4(policy) ? await this.v4Context(acc, live, policy, r.block, mode) : null
    const block = await this.client.getBlock({ blockNumber: r.block })
    const t = Number(block.timestamp)
    const allKeys = policy.session.grants.filter((g) => !g.perPosition).map(grantKey)
    const build = (keys: string[]) => keys.map((key) => {
      const g = instantiateGrant(policy, key, {
        account: live.safe,
        sessionKey,
        chainId: this.cfg.chainId,
        salt: toHex(randomBytes(32)),
        validAfter: t - 60,
        validUntil: t + policy.session.validitySeconds,
        caps,
        admittedTokenIds: [],
        // #149: usage limits sized for the approval's validity at this account cap; spec 006: the one cap captured
        // for this prepare, the same one the caps above, the summary and the stored ceiling use.
        capUsdc: cap,
        // otto/mamoru#251: bridge-out mints only to the account's own Safe on the remote chain, derived by remoteFor from
        // this account's keys (never an address taken from a caller).
        ...(remote ? { remoteAccount: remote.address } : {}),
      })
      return v4 && g.requiresActionPolicy ? retargetToPolicy(g, v4.d.actionPolicy, this.cfg.registry) : g
    })
    const batchOf = (grants: SessionGrant[]) =>
      activationBatch(live, grants, acc.revoked, {
        trust: !acc.trusted,
        ...(v4 ? { policiesFor: v4PoliciesFor(grants, v4.d, v4.generation, v4BudgetCaps(policy, cap), v4.admitByPool, this.cfg.registry), attest: v4.attest, reattest: v4.reattest, attestData: v4.attestData } : {}),
        ...(reserve ? { reserve } : {}),
      })
    // A first approval takes as many grants as fit the gas cap. A renewal takes exactly the ones the account has
    // (`only`): it neither loses a grant nor gains one the owner did not have.
    const exact = only?.filter((k) => allKeys.includes(k))
    // Built once: every build draws new salts, and the batch must enable the very grants that are stored.
    const exactGrants = exact ? build(exact) : null
    if (v4 && !exactGrants) throw new Error('a v4 approval is always built on the keys fitV4 chose')
    const { keys, grants, batch } = exact && exactGrants
      ? { keys: exact, grants: exactGrants, batch: batchOf(exactGrants) }
      : await this.fitActivation(live, policy, allKeys, build, acc, r.block, reserve)
    // Spec 007 T7: the first grant of each pool carried that pool's Init.admit (v4PoliciesFor); kept for the engine's mirror.
    const firstOfPool = new Map<string, number>()
    grants.forEach((g, i) => {
      if (g.pool && !firstOfPool.has(g.pool)) firstOfPool.set(g.pool, i)
    })
    const stored: StoredGrant[] = grants.map((g, i) => {
      const admit = v4 && g.pool && firstOfPool.get(g.pool) === i ? (v4.admitByPool[g.pool] ?? []).map(String) : []
      return { name: keys[i]!, grant: g, permissionId: batch.permissionIds[i]!, ...(admit.length ? { admit } : {}) }
    })
    // What this transaction admits (a pool whose sessions all come in a later step is admitted there).
    return { sessionKey, caps, stored, batch, ...(newKey ? { newKey } : {}), ...(v4 ? { v4: { generation: v4.generation, admitted: stored.reduce((n, g) => n + (g.admit?.length ?? 0), 0) } } : {}) }
  }

  /** The TWAP of each pool of `policy`, that sizes the limits an approval counts in tokens (`approval`). */
  private async approvalPrices(policy: PolicyVersion, block: bigint): Promise<Record<string, { num: bigint; den: bigint }>> {
    return Object.fromEntries(
      await Promise.all(
        [...new Set([livePool(this.cfg.registry), ...policy.buckets.flatMap((b) => b.pools)])].map(async (pool) => {
          const tick = await twapTickAt(this.client, address(pool, this.cfg.registry), policy.execution.twapWindowSeconds, block).catch(() => null)
          if (tick === null) throw new HttpError(503, 'PRICE_UNAVAILABLE', 'a pool price could not be checked right now; try again in a moment')
          const pr = priceOf(pool, sqrtRatioAtTick(tick), this.cfg.registry)
          return [pr.asset, { num: pr.num, den: pr.den }]
        }),
      ),
    )
  }

  /**
   * Spec 007 T7 (c): what a v4 approval of `acc` needs from the chain, read at `block`.
   * - Both policies are registered (`findModule`) under the resolver of Mamoru's other policies, before any account
   *   attests them (Deploy.s.sol writes the record in the deploy transaction itself); otherwise refused.
   * - Self-attestation: each policy the Safe has not attested yet (`findAttestation`) is attested in this transaction.
   * - Generation: a full approval (activation, renewal, the move from v2/v3) enables `generationOf + 1`, which retires
   *   every older config of the account; an extension (the next transaction of the same approval) enables the current
   *   one, and only while the pools the account already holds are configured at it (otherwise a full renewal).
   * - Init.admit (T6 M-4): the positions the operator minted for this Safe (`admittedTokenIds`) that the Safe still
   *   owns, grouped by the v4 pool they belong to; each Init of a pool admits them again (harmless: same pool).
   */
  private async v4Context(acc: AccountState, live: LiveAccount, policy: PolicyVersion, block: bigint, mode: 'full' | 'extend'): Promise<{ d: V4Deployment; generation: bigint; attest: Address[]; reattest: Address[]; attestData: Hex; admitByPool: Partial<Record<string, bigint[]>> }> {
    const d = v4DeploymentOf(policy)
    if (!d) throw new HttpError(503, 'ACTION_POLICY_UNCONFIGURED', 'the on-chain action policy is not configured on this operator')
    const read = <T,>(args: Parameters<PublicClient['readContract']>[0]) => this.client.readContract({ ...args, blockNumber: block } as never) as Promise<T>
    const reference = await read<{ resolverUID: Hex; sender: Address }>({ address: address('ModuleRegistry', this.cfg.registry), abi: moduleRegistryAbi, functionName: 'findModule', args: [address('TimeFramePolicy', this.cfg.registry)] })
    // otto/mamoru#214: v6's bridge-out grant also names MamoruPauseGate: registered and attested like the other two.
    const modules = [d.actionPolicy, d.gasPolicy, ...(d.pauseGate ? [d.pauseGate] : [])]
    for (const m of modules) {
      const rec = await read<{ resolverUID: Hex; sender: Address }>({ address: address('ModuleRegistry', this.cfg.registry), abi: moduleRegistryAbi, functionName: 'findModule', args: [m] })
      if (BigInt(rec.sender) === 0n || rec.resolverUID !== reference.resolverUID) {
        logErr(`[v4] ${m} has no ModuleRecord under Mamoru's resolver (sender ${rec.sender}): not attested`, undefined)
        throw new HttpError(503, 'ACTION_POLICY_NOT_REGISTERED', 'the on-chain action policy is not registered yet: nothing was changed')
      }
    }
    // An attestation counts only if it stays in force for the whole approval being signed: made, not revoked, and with
    // no expiry before the approval ends (review rounds 2 and 3). Otherwise it is made again in this owner transaction,
    // or the registry would refuse every userOp from the day it lapses. Mamoru's own self-attestations never expire.
    const now = Number((await this.client.getBlock({ blockNumber: block })).timestamp)
    const approvalEnd = now + policy.session.validitySeconds
    const attest: Address[] = []
    // Unrevoked but lapsing: the registry refuses a new attestation over it (AlreadyAttested), so it is revoked first.
    const reattest: Address[] = []
    for (const m of modules) {
      const a = await read<{ time: number; expirationTime: number; revocationTime: number; attester: Address }>({ address: address('ModuleRegistry', this.cfg.registry), abi: moduleRegistryAbi, functionName: 'findAttestation', args: [m, live.safe] })
      const lapses = Number(a.expirationTime) !== 0 && Number(a.expirationTime) <= approvalEnd
      const inForce = Number(a.time) !== 0 && Number(a.revocationTime) === 0
      if (!inForce || lapses) attest.push(m)
      if (inForce && lapses) reattest.push(m)
    }
    const current = await read<bigint>({ address: d.actionPolicy, abi: v4PolicyAbi, functionName: 'generationOf', args: [live.safe] })
    // otto/mamoru#151: the move to another policy contract (v4 on V1 -> v5 on V2) is a renewal at the old contract's
    // generation + 1 (spec 007: "a migration carries the old deployment's generation"; V2 accepts that jump only on its
    // first enable for the account). Read at the same block as the rest.
    const prior = mode === 'full' ? await this.priorGeneration(acc, live.safe, d, read) : 0n
    let generation = (prior > current ? prior : current) + 1n
    if (mode === 'extend') {
      generation = current
      const held = [...new Set(acc.grants.map((g) => g.grant.pool).filter((x): x is NonNullable<typeof x> => !!x))]
      const configs = await Promise.all(held.map((pool) => read<{ generation: bigint }>({ address: d.actionPolicy, abi: v4PolicyAbi, functionName: 'configOf', args: [live.safe, address(pool, this.cfg.registry)] })))
      if (current === 0n || configs.some((c) => c.generation !== current)) {
        throw new HttpError(409, 'POLICY_GENERATION_MOVED', "the approval on your Safe changed since the last step: renew it in full instead")
      }
    }
    const admitByPool: Partial<Record<string, bigint[]>> = {}
    for (const id of acc.admittedTokenIds ?? []) {
      const tokenId = BigInt(id)
      let owner: Address
      let pos: readonly unknown[]
      try {
        owner = await read<Address>({ address: address('NonfungiblePositionManager', this.cfg.registry), abi: nonfungiblePositionManagerAbi, functionName: 'ownerOf', args: [tokenId] })
        pos = await read<readonly unknown[]>({ address: address('NonfungiblePositionManager', this.cfg.registry), abi: nonfungiblePositionManagerAbi, functionName: 'positions', args: [tokenId] })
      } catch (e) {
        // Only the position manager's own answer that the token does not exist means burned (review round 3). Any
        // other failure (a provider error) refuses the prepare: a renewal signed without a position the Safe still
        // owns would leave it out of the new generation's admitted set.
        if (/invalid token id|nonexistent token|ERC721: (owner query for nonexistent|invalid token)/i.test(e instanceof Error ? e.message : String(e))) continue
        logErr(`[v4] ${acc.accountKey} position ${tokenId} unreadable while preparing the approval:`, e)
        throw new HttpError(503, 'POSITION_READ_UNAVAILABLE', 'your positions could not be read just now: nothing was changed, try again in a minute')
      }
      if (owner.toLowerCase() !== live.safe.toLowerCase()) continue
      const [t0, t1, fee] = [String(pos[2]).toLowerCase(), String(pos[3]).toLowerCase(), Number(pos[4])]
      const spec = v4PoolsOn(policy.sourceChainId).find((v) => policy.buckets.some((b) => b.pools.includes(v.pool)) && address(v.token0, this.cfg.registry).toLowerCase() === t0 && address(v.token1, this.cfg.registry).toLowerCase() === t1 && v.fee === fee)
      if (!spec) continue
      ;(admitByPool[spec.pool] ??= []).push(tokenId)
    }
    for (const [pool, ids] of Object.entries(admitByPool)) {
      if ((ids?.length ?? 0) > MAX_ADMIT) throw new HttpError(409, 'ADMIT_TOO_LARGE', `more than ${MAX_ADMIT} open positions in ${poolLabel(pool, this.cfg.registry)}: close some first`)
    }
    // Unique per prepare (generation and block time): the registry cannot store the same attestation bytes twice.
    const attestData = encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }], [generation, BigInt(now)])
    return { d, generation, attest, reattest, attestData, admitByPool }
  }

  /** The account's generation at the action policy contract it runs on now, when that is another one than `d`'s; else 0. */
  private async priorGeneration(acc: AccountState, safe: Address, d: V4Deployment, read: <T>(args: Parameters<PublicClient['readContract']>[0]) => Promise<T>): Promise<bigint> {
    let cur: PolicyVersion
    try {
      cur = this.policyOf(acc)
    } catch {
      return 0n
    }
    const old = cur.actionPolicy?.address
    if (!isV4(cur) || !old || old.toLowerCase() === d.actionPolicy.toLowerCase()) return 0n
    return read<bigint>({ address: old, abi: v4PolicyAbi, functionName: 'generationOf', args: [safe] })
  }

  /**
   * Spec 007 T7 (c): one v4 approval as consecutive owner transactions. The keys are ordered (orderV4Keys); the first
   * transaction takes the longest prefix of whole sessions whose SIMULATED gas (bounded up to the gas limit it needs,
   * refunds included), revokes, trust and attest included, stays at or under min(`budget`, V4_TX_GAS_TARGET) (otto/mamoru#151: ~2.2M under 2^24). The static per-action model only
   * seeds that search (`fitPrefixBySimulation`); when the Safe cannot be simulated (undeployed) the model's split stands
   * and must fit `budget` as before. What is left over is the account's missing grants: the renew row offers them, one
   * owner transaction at a time, through planExtend (fitted the same way), once this one has landed.
   */
  private async fitV4(acc: AccountState, live: LiveAccount, policy: PolicyVersion, r: Awaited<ReturnType<typeof readSafe>>, cap: bigint, keys: string[], revokes: Hex[], mode: 'full' | 'extend', budget: bigint, reserve?: LiveGasReserve, remote?: RemoteSafeRecord) {
    // otto/mamoru#15: a self-funded activation's reserve swap rides in the same transaction, after the grants.
    const overheadGas = BigInt(revokes.length) * REVOKE_GAS_EACH + (acc.trusted ? 0n : TRUST_GAS) + ATTEST_GAS + (reserve ? STATIC_GAS_RESERVE_SWAP : 0n)
    const ordered = orderV4Keys(policy, keys)
    const target = budget < V4_TX_GAS_TARGET ? budget : V4_TX_GAS_TARGET
    const guess = splitV4Keys(policy, ordered, { overheadGas, ceiling: target })[0]?.length ?? 0
    const built = new Map<number, { a: Awaited<ReturnType<Operator['approval']>>; calls: ReturnType<typeof revocationCalls>; gas: bigint; simulated: boolean }>()
    const build = async (ks: string[]) => {
      const a = await this.approval(acc, live, policy, r, cap, ks, mode, reserve, remote)
      const calls = [...revocationCalls(revokes, this.cfg.registry), ...a.batch.calls]
      const fallback = overheadGas + a.stored.reduce((n, g) => n + estimateSessionGas(g.grant.actions.length), 0n)
      // The gas LIMIT the owner transaction needs, before refunds (a revoke clears storage: t8-fork measured
      // eth_estimateGas 13.78M against a receipt of 11.31M on the v5 move's first transaction): eth_estimateGas of the
      // owner's execTransaction itself, pre-validated (otto/mamoru#446), else one simulation of the whole batch in the
      // Safe's own context. Neither available (an undeployed Safe): the per-call simulation, bounded
      // up by 5/4 (EIP-3529: a refund is at most 1/5 of the gas before it), else the static estimate.
      const limit = (r.deployed ? await this.ownerTxGasEstimate(live, calls, r.block) : null) ?? (await this.ownerTxGasLimit(live, calls, r.block))
      const sim = limit === null ? await this.activationGasOf(live, calls, a.stored.length, r.block, fallback) : { gas: limit, simulated: true }
      const gas = limit !== null || !sim.simulated ? sim.gas : (sim.gas * 5n) / 4n
      built.set(ks.length, { a, calls, gas, simulated: sim.simulated })
      return built.get(ks.length)!
    }
    const fit = await fitPrefixBySimulation(ordered, guess, async (ks) => {
      const b = await build(ks)
      return b.simulated ? b.gas : null
    }, target)
    let n = fit.n
    // Not simulable: the static split, held to `budget` (its estimate shrinks it one session at a time, as before).
    while (n > 0 && !fit.simulated && (built.get(n) ?? (await build(ordered.slice(0, n)))).gas > budget) n -= 1
    if (n === 0) throw new HttpError(409, 'RENEWAL_TOO_LARGE', 'this approval does not fit one transaction on Base: nothing was changed, Mamoru keeps running')
    const { a, calls, gas, simulated } = built.get(n) ?? (await build(ordered.slice(0, n)))
    const ks = ordered.slice(0, n)
    const rest = ordered.filter((k) => !ks.includes(k))
    // How many more owner transactions the rest takes, priced per action as this one simulated (else the static model).
    const actions = a.stored.reduce((m, g) => m + g.grant.actions.length, 0)
    const model = simulated ? calibratedGasModel(gas, overheadGas, actions) : undefined
    const steps = 1 + (rest.length ? splitV4Keys(policy, rest, { ...(model ? { model } : {}), ceiling: target }).length : 0)
    console.log(`[v4] ${live.safe} ~${gas} gas${simulated ? ' (simulated)' : ' (estimated)'}: ${a.stored.length} sessions now (generation ${a.v4?.generation}), ${rest.length} in ${steps - 1} later step(s)`)
    return { ...a, calls, rest, steps }
  }

  /**
   * Renewal of a running account's approval: the same grants with a fresh validity, usage and totals. Nothing is
   * moved and no position is touched; the engine switches to the new grants when the transaction lands. The grants
   * it replaces are left to lapse on their own date.
   */
  /** Planned under the account lock: nothing else of the account (an engine review, another owner action) runs in between. */
  prepareRenew(ctx: AccountContext): Promise<OwnerTxToSign> {
    // otto/mamoru#293: an account on V4 never renews, extends or upgrades (its one session has no end).
    if (this.onV4(this.account(ctx, { readOnly: true }).acc)) return Promise.reject(new HttpError(409, 'ONE_AUTH_NO_RENEWAL', 'this account runs on one approval that does not expire: there is nothing to renew'))
    return this.lock(ctx.accountKey).run(() => this.planRenew(ctx))
  }

  /**
   * otto/mamoru#618 (spec 020 HB-03): the signature that puts an account on `70 / 30`, prepared because its owner chose it
   * and for no other reason: v4Target never offers this policy and a Start never picks it. One signature or none.
   */
  prepareStrategyMove(ctx: AccountContext, req: { policyId?: unknown }): Promise<OwnerTxToSign> {
    return this.lock(ctx.accountKey).run(() => this.planStrategyMove(ctx, req?.policyId))
  }

  submitStrategyMove(ctx: AccountContext, body: OwnerSignature): Promise<OpView> {
    return this.submit(ctx, 'renew', body, { strategyMove: true })
  }

  private async planStrategyMove(ctx: AccountContext, policyId: unknown): Promise<OwnerTxToSign> {
    this.assertLive()
    const { acc, live } = this.account(ctx, { readOnly: true })
    await this.settleRenewals(acc)
    const policy = await this.strategyMoveTarget(acc, policyId)
    this.assertRenewable(acc)
    if (!acc.sessionKey) throw safeHttpError(500, 'OPERATOR_ERROR')
    const r = await this.readOf(acc, live.safe)
    const paused = await this.readPaused(acc, r.block)
    if (paused === null) throw new HttpError(503, 'PAUSE_STATE_UNAVAILABLE', 'whether a guardian has paused Mamoru on your Safe could not be read just now: nothing was changed, try again in a minute')
    // As a renewal: sized for the cap now, never under the one signed, and every session there may be goes in the same transaction.
    const signed = this.signedCapOf(acc)
    const now = this.capFor(acc)
    const cap = now > signed ? now : signed
    const revokes = [...new Set([...acc.grants.map((g) => g.permissionId), ...(acc.superseded ?? []), ...this.unsettledRenewalGrants(acc)].map((id) => id.toLowerCase() as Hex))]
    const [v4, prices, block] = await Promise.all([this.v4Context(acc, live, policy, r.block, 'full'), this.approvalPrices(policy, r.block), this.client.getBlock({ blockNumber: r.block })])
    const t = Number(block.timestamp)
    const input: StrategyMoveInput = {
      chainId: this.cfg.chainId,
      safe: live.safe,
      safeNonce: '0', // hold reads it
      policyId: policy.policyId,
      capUsdc: cap.toString(),
      sessionKey: privateKeyToAccount(acc.sessionKey).address,
      validAfter: t - 60,
      validUntil: t + policy.session.validitySeconds,
      salts: strategyMoveKeys(policy).map(() => toHex(randomBytes(32))),
      prices: Object.entries(prices).map(([asset, p]) => ({ asset, num: p.num.toString(), den: p.den.toString() })),
      generation: v4.generation.toString(),
      admit: Object.entries(v4.admitByPool).map(([pool, ids]) => ({ pool, tokenIds: (ids ?? []).map(String) })),
      trust: !acc.trusted,
      attest: v4.attest,
      reattest: v4.reattest,
      attestData: v4.attestData,
      revokes,
      ...(paused ? { pauseEnds: true } : {}),
    }
    const { calls, grants } = buildStrategyMove(input, this.cfg.registry)
    const gas = (await this.ownerTxGasEstimate(live, calls, r.block)) ?? (await this.ownerTxGasLimit(live, calls, r.block))
    if (gas === null) throw new HttpError(503, 'SIMULATION_UNAVAILABLE', 'this approval could not be simulated just now: nothing was changed, try again in a minute')
    if (gas > RENEW_GAS_BUDGET) {
      logErr(`[strategy] ${acc.accountKey} the change to ${policy.policyId} takes ~${gas} gas, over ${RENEW_GAS_BUDGET}`, { revokes: revokes.length, admit: input.admit })
      throw new HttpError(409, 'RENEWAL_TOO_LARGE', 'this approval does not fit one transaction on Base: nothing was changed, Mamoru keeps running')
    }
    console.log(`[strategy] ${acc.accountKey} prepared the change to ${policy.policyId}: ~${gas} gas, ${grants.length} sessions, ${revokes.length} revoked`)
    return this.hold(acc, live, 'renew', calls, strategyMoveLines(input, this.cfg.registry), { grants, revokes, capUsdc: cap.toString(), move: true, pauseChecked: true, pausedWarned: paused, strategyMove: input })
  }

  /**
   * HB-03: the policy a choice of `70 / 30` moves this account to, or the refusal. Only from the policies whose accounts can
   * choose it, on this chain, and with no money on another one: what is on Monad would be outside the strategy.
   */
  private async strategyMoveTarget(acc: AccountState, policyId: unknown): Promise<PolicyVersion> {
    const v9 = this.cfg.v9Policy
    const cur = acc.active ? this.policyOf(acc) : null
    // The Worker asks the flag too (ST-16). An operator that is not served the choices could not run what it offers.
    const open = !!this.cfg.strategies && this.inScope(acc, 'strategies')
    if (!v9 || !cur || !open || policyId !== v9.policyId || !V9_CHOSEN_FROM.has(cur.policyId) || cur.chain !== v9.chain || this.offBase()) {
      throw new HttpError(409, 'STRATEGY_NOT_OFFERED', 'this strategy is not available for this account')
    }
    if (this.cfg.bridgeMonad?.pending(acc.accountKey)) throw new HttpError(409, 'BRIDGE_IN_FLIGHT', 'a transfer to your Safe on Monad is still on its way: try again once it lands, in about 20 minutes')
    const rs = this.designC(acc)
    if (rs) {
      const peer = this.cfg.remotePeers?.[rs.chainId]
      const status = await peer?.returnHomeStatus?.(this.remoteContext(acc, rs), acc.ctx.address as Address).catch(() => null)
      if (!status) throw new HttpError(503, 'REMOTE_UNAVAILABLE', 'your Safe on Monad could not be read just now: nothing was changed, try again in a minute')
      if (status.next !== 'done') throw new HttpError(409, 'FUNDS_ON_MONAD', 'part of your money is still on Monad: bring it home first, then choose this strategy')
    }
    return v9
  }

  private async planRenew(ctx: AccountContext): Promise<OwnerTxToSign> {
    this.assertLive()
    const { acc, live } = this.account(ctx, { readOnly: true })
    await this.settleRenewals(acc)
    this.assertRenewable(acc)
    const r = await this.readOf(acc, live.safe)
    // Spec 007 T7 (d): the renew row moves a v2/v3 account to the on-chain action policy when that is offered.
    const target = this.v4Target(acc)
    const policy = target ?? this.policyOf(acc)
    // otto/mamoru#428 (review r1): a move that drops the Monad bucket waits for a bridge to Monad still in flight, so the
    // money it carries is counted on the account until it lands there (the mint itself runs from the bridge journal).
    if (target && this.policyOf(acc).remoteBuckets?.length && !target.remoteBuckets?.length && this.cfg.bridgeMonad?.pending(acc.accountKey)) {
      throw new HttpError(409, 'BRIDGE_IN_FLIGHT', 'a transfer to your Safe on Monad is still on its way: try again once it lands, in about 20 minutes')
    }
    // Grants the account lacks are added by an approval of their own, unless the renewal is due: then the renewal goes
    // first (it revokes every grant the account has, and the added ones would be revoked with them) and the missing
    // grants are offered once it has landed. Nor while a renewal's outcome is unknown: if it ran unseen, the grants the
    // engine has are revoked on chain and only a full renewal (which revokes everything and enables a fresh set) is
    // safe to build on them.
    const missing = this.missingGrants(acc)
    // #149: a grant near the end of its usage needs fresh counts, which only a full renewal gives (an extension keeps the
    // grants the account has): it goes first, like a due renewal.
    const view = this.approvalView(acc)
    if (!target && missing.length && !view?.renewDue && !view?.usage && !this.unsettledRenewalGrants(acc).length) return this.planExtend(acc, live, policy, r, missing)
    // The grants it replaces are revoked in the same Safe transaction, always: two sets are never enabled at once
    // and each limit exists once. Measured on Base: revoking eight grants is about 1.45M gas on top of the 12.7M that
    // enabling eight takes. When the whole does not fit the cap, manage-any/convert-any pairs are left out of the new
    // set (lowest-preference bucket first), never the revokes; an approval of their own adds them back afterwards.
    // The grants of a renewal whose outcome is still unknown go with them: if it ran unseen (a read behind the
    // chain), its grants are revoked here all the same; the removal of a session that is not there is taken.
    const old = [...new Set([...acc.grants.map((g) => g.permissionId), ...(acc.superseded ?? []), ...this.unsettledRenewalGrants(acc)])]
    // otto/mamoru#212: a full renewal sizes the new grants for the account's cap now, raised or lowered from the one it
    // signed before (spec 006 kept the old one, so a raised cap could never be used short of a stop and a new start).
    // The summary names the cap and, when it changes, both figures: the owner signs the new limits knowingly.
    const signed = this.signedCapOf(acc)
    // Never below the signed cap (coordinator, merge gate round 1): a lowered cap holds the engine (effectiveCap) but
    // never shrinks the grants that manage what is already placed.
    const now = this.capFor(acc)
    const cap = now > signed ? now : signed
    if (isV4(policy)) {
      // The move to v4 enables every grant of the v4 policy; a v4 renewal the ones the account has, as before.
      // otto/mamoru#151: a renewal on MamoruActionPolicyV2 ends a guardian pause; the owner signs knowing it. Fails
      // closed: when the pause cannot be read, nothing is prepared (the owner could otherwise end one unaware).
      const paused = await this.readPaused(acc, r.block)
      if (paused === null) throw new HttpError(503, 'PAUSE_STATE_UNAVAILABLE', "whether a guardian has paused Mamoru on your Safe could not be read just now: nothing was changed, try again in a minute")
      const keys = target ? policy.session.grants.filter((g) => !g.perPosition).map(grantKey) : acc.grants.map((g) => g.name)
      // otto/mamoru#251: v6 provisions the account's own Safe on Monad in this same approval.
      const remote = await this.remoteFor(acc, policy, cap, r.block)
      const f = await this.fitV4(acc, live, policy, r, cap, keys, old, 'full', RENEW_GAS_BUDGET, undefined, remote)
      // otto/mamoru#151: the move to MamoruActionPolicyV2 (v5) names what it adds besides the on-chain limits.
      const toV5 = !!target && !!target.actionPolicy && target.actionPolicy.contractVersion === 2
      const summary = [
        ...(paused ? ['A guardian key has paused Mamoru on this Safe. This renewal ends that pause: approve it only if you know why it was paused'] : []),
        target ? `Renew Mamoru's approval on your Safe ${live.safe} and move it to ${toV5 ? 'the new version of its on-chain limits' : 'on-chain limits'}` : `Renew Mamoru's approval on your Safe ${live.safe}`,
        ...(target ? ['Mamoru can now trade only near the market price, and only the positions it opened'] : []),
        ...this.remoteLines(policy, remote),
        ...(target?.remoteBuckets?.length ? ['USDC/cbBTC is only wound down, nothing new goes into it'] : []),
        // otto/mamoru#428: the move to v8 ends the bridge to Monad; what the Safe there holds comes home in the next step.
        ...(target && this.policyOf(acc).remoteBuckets?.length && V8_MIGRATES_FROM.has(this.policyOf(acc).policyId) && !target.remoteBuckets?.length ? v8MoveLines(target, !!acc.remote) : []),
        // otto/mamoru#210: v7 moves Stable to lending; the old USDC/USDT positions stay until the owner opts in to their exit.
        ...(target?.buckets.some((b) => b.vaults?.length) ? [`Stable (${(target.buckets.find((b) => b.vaults?.length)!.preference / 100).toFixed(0)}%) is now USDC lent through ${target.buckets.flatMap((b) => b.vaults ?? []).map((v) => vaultLabel(v, this.cfg.registry)).join(', then ')}; nothing new goes into USDC/USDT, and positions you hold there stay as they are until you ask Mamoru to move them`] : []),
        ...(toV5 ? ['It can add to a position it already holds instead of opening another one', 'A guardian key can pause it at any time; that key can never move your funds, and your next renewal ends a pause'] : []),
        `Engine key ${f.sessionKey} may keep doing the same kinds of actions for ${Math.round(policy.session.validitySeconds / 86_400)} more days, within new limits counted from zero, sized for deposits up to ${fmtUsdc(cap)} USDC (your cap):`,
        ...this.v4Lines(f.stored, policy, cap),
        ...capChange(signed, cap),
        ...(f.v4?.admitted ? [`Your ${f.v4.admitted} open position${f.v4.admitted === 1 ? '' : 's'} stay under Mamoru's management`] : []),
        'The approval it replaces is revoked in the same transaction',
        ...this.stepLines(f.steps, f.rest),
        'Nothing is moved: your positions stay as they are',
        'Whatever it collects, mints or swaps is paid to your Safe, never to anyone else',
      ]
      return this.hold(acc, live, 'renew', f.calls, summary, { grants: f.stored, revokes: old, capUsdc: cap.toString(), move: !!target, pauseChecked: true, pausedWarned: paused, ...(remote ? { remote } : {}) })
    }
    const { sessionKey, stored, calls, dropped } = await this.fitGrants(acc, live, policy, r, acc.grants.map((g) => g.name), old, cap)
    // Named so the renewal says, every time, exactly what the engine keeps doing without asking again: not every
    // renewed account holds manage-any/convert-any (a gas-capped activation can leave them out, see "fitGrants"),
    // and the renewal must not claim more authority than what it is actually renewing. manage-any's decrease,
    // collect and burn take any tokenId the Safe owns, in any pool, not only this policy's pools (grants.ts);
    // droppablePairs keeps a pool's manage-any and convert-any together, so `dropped` below and `liveManage`
    // here never name the same pool.
    const liveManage = stored.filter((g) => g.name.startsWith('manage-any') || g.name.startsWith('convert-any')).map((g) => g.name)
    const summary = [
      `Renew Mamoru's approval on your Safe ${live.safe}`,
      `Engine key ${sessionKey} may keep doing the same kinds of actions for ${Math.round(policy.session.validitySeconds / 86_400)} more days, within new limits counted from zero, sized for deposits up to ${fmtUsdc(cap)} USDC (your cap):`,
      ...this.limitLines(stored, policy),
      ...capChange(signed, cap),
      'The approval it replaces is revoked in the same transaction',
      ...(dropped.length ? [`Re-ranging and collecting fees in ${this.poolsOf(dropped)} needs one more approval after this one`] : []),
      ...(liveManage.length
        ? [`It also keeps acting, without asking again, on any Uniswap v3 position your Safe owns, in any pool: take liquidity out, collect fees, burn it once empty, and convert ${this.volatileOf(liveManage)} back to USDC`]
        : []),
      'Nothing is moved: your positions stay as they are',
      'Whatever it collects, mints or swaps is paid to your Safe, never to anyone else',
    ]
    return this.hold(acc, live, 'renew', calls, summary, { grants: stored, revokes: old, capUsdc: cap.toString() })
  }

  /**
   * One more approval for a running account that lacks grants of its policy: it enables only those, valid from now
   * for the policy's validity, and keeps every grant the account has. It revokes only what a renewal would revoke
   * besides the engine's grants (left-over and unsettled ones), so nothing the engine uses stops working. It travels
   * as a renewal (kind `renew`, same route, same one-at-a-time rules) and is applied by adding its grants.
   */
  private async planExtend(acc: AccountState, live: LiveAccount, policy: PolicyVersion, r: Awaited<ReturnType<typeof readSafe>>, missing: string[]): Promise<OwnerTxToSign> {
    const old = [...new Set([...(acc.superseded ?? []), ...this.unsettledRenewalGrants(acc)])]
    // The added grants are sized like the ones the account holds: for the cap it signed (spec 006), named below.
    const cap = this.signedCapOf(acc)
    if (isV4(policy)) {
      // Spec 007 T7 (c): the next transaction of a v4 approval, at the generation the earlier ones enabled.
      const remote = await this.remoteFor(acc, policy, cap, r.block)
      const f = await this.fitV4(acc, live, policy, r, cap, missing, old, 'extend', RENEW_GAS_BUDGET, undefined, remote)
      const summary = [
        `Finish Mamoru's approval on your Safe ${live.safe}: ${this.poolsOf(f.stored.map((g) => g.name))}`,
        `Engine key ${f.sessionKey} may, for the rest of this approval and within limits sized for deposits up to ${fmtUsdc(cap)} USDC:`,
        ...this.v4Lines(f.stored, policy, cap),
        ...(f.v4?.admitted ? [`Your ${f.v4.admitted} open position${f.v4.admitted === 1 ? '' : 's'} there stay under Mamoru's management`] : []),
        ...this.stepLines(f.steps, f.rest),
        ...this.capNotice(acc, cap),
        'Nothing is moved now: your positions stay as they are',
        'Whatever it collects, mints or swaps is paid to your Safe, never to anyone else',
      ]
      return this.hold(acc, live, 'renew', f.calls, summary, { grants: f.stored, revokes: old, extend: true, base: acc.grants.map((g) => g.permissionId), capUsdc: cap.toString(), ...(remote ? { remote } : {}) })
    }
    const { sessionKey, stored, calls, dropped } = await this.fitGrants(acc, live, policy, r, missing, old, cap)
    const added = stored.map((g) => g.name)
    const summary = [
      `Let Mamoru's engine re-range and collect fees in ${this.poolsOf(added)} on your Safe ${live.safe}`,
      `Engine key ${sessionKey} may, for ${Math.round(policy.session.validitySeconds / 86_400)} days and within limits sized for deposits up to ${fmtUsdc(cap)} USDC: take liquidity out of any position your Safe owns and collect it, with its fees, into your Safe; burn a position once it is empty; open positions again in those pools; and swap ${this.volatileOf(added)} to USDC`,
      'It does this without asking you again, only within these limits, and whatever it collects, mints or swaps is paid to your Safe, never to anyone else',
      ...this.limitLines(stored, policy),
      ...(dropped.length ? [`${this.poolsOf(dropped)} needs one more approval after this one`] : []),
      ...this.capNotice(acc, cap),
      'Nothing is moved now: your positions stay as they are',
    ]
    return this.hold(acc, live, 'renew', calls, summary, { grants: stored, revokes: old, extend: true, base: acc.grants.map((g) => g.permissionId), capUsdc: cap.toString() })
  }

  /**
   * The grants for `keys` and the Safe calls that revoke `revokes` and enable them, fitted to one Base transaction:
   * manage-any/convert-any pairs are left out, lowest-preference bucket first, until the simulated gas fits. Refused
   * when nothing is left to enable or it still does not fit; the revokes are never left out.
   */
  private async fitGrants(acc: AccountState, live: LiveAccount, policy: PolicyVersion, r: Awaited<ReturnType<typeof readSafe>>, keys: string[], revokes: Hex[], cap: bigint) {
    if (isV4(policy)) throw new Error('fitGrants: a v4 approval goes through fitV4')
    const droppable = this.droppablePairs(policy, keys)
    let ks = keys
    for (let i = 0; ; i++) {
      const { sessionKey, stored, batch } = await this.approval(acc, live, policy, r, cap, ks)
      const calls = [...revocationCalls(revokes, this.cfg.registry), ...batch.calls]
      const gas = stored.length ? await this.activationGas(live, calls, stored.length, r.block) : 0n
      if (stored.length && gas <= RENEW_GAS_BUDGET) {
        const dropped = keys.filter((k) => !ks.includes(k))
        if (dropped.length) console.log(`[renew] ${live.safe} ~${gas} gas: left out ${dropped.join(', ')} to fit Base's per-tx gas cap`)
        return { sessionKey, stored, calls, dropped }
      }
      if (!stored.length || i >= droppable.length) {
        logErr(`[renew] ${acc.accountKey} ~${gas} gas over ${RENEW_GAS_BUDGET}:`, { grants: stored.length, revokes: revokes.length })
        throw new HttpError(409, 'RENEWAL_TOO_LARGE', 'this approval does not fit one transaction on Base: nothing was changed, Mamoru keeps running')
      }
      ks = ks.filter((k) => !droppable[i]!.includes(k))
    }
  }

  /**
   * #149: the limits the owner signs, read from the very grants being enabled, one line per pool: the USDC an entry
   * swap may spend per swap and in total, and how many transactions (userOps) each grant allows. A transaction can
   * hold several steps (collect and swap, take out and burn), so the counts are of transactions, and say so.
   */
  private limitLines(stored: StoredGrant[], policy: PolicyVersion): string[] {
    const n = (v: number) => v.toLocaleString('en-US')
    // Bare names (single-pair policies, conservador-live-v1): '' stands for the policy's one pool.
    const poolOf = (name: string) => name.split(':').slice(1).join(':')
    const pools = [...new Set(stored.map((g) => poolOf(g.name)).filter((p) => p === '' || p.startsWith('pool:')))]
    const bare = policy.buckets.flatMap((b) => b.pools)[0]
    return pools.map((pool) => {
      const of = (name: string) => stored.find((g) => g.name === (pool ? `${name}:${pool}` : name))
      const swap = of('enter-swap')?.grant.actions.find((a) => a.signature.startsWith('exactInputSingle'))?.params.find((p) => p.field === 'amountIn')
      const counts = [
        ['enter-swap', 'to swap USDC in'],
        ['enter-mint', 'to open a position'],
        ['manage-any', 'to take liquidity out, burn or re-open a position'],
        ['convert-any', 'to collect fees and swap them to USDC'],
      ].flatMap(([name, what]) => {
        const g = of(name!)
        return g ? [`${n(g.grant.userOp.usageLimit)} ${what}`] : []
      }).map((c, i) => (i === 0 ? c.replace(' to ', ' transactions to ') : c))
      // The per-call cap binds each swap call; a transaction may batch several, so only the total bounds one transaction.
      const total = swap ? fmtUsdc(swap.cumulativeLimit ?? swap.ref) : ''
      const money = swap ? `USDC swapped in at most ${fmtUsdc(swap.ref)} per swap and ${total} in total, so at most ${total} in one transaction, which can hold several swaps; ` : ''
      const label = pool ? poolLabel(pool, this.cfg.registry) : bare ? poolLabel(bare, this.cfg.registry) : 'its pool'
      return `In ${label}: ${money}at most ${counts.join(', ')} (one transaction can hold several of these steps)`
    })
  }

  /**
   * Spec 007 T7 (d): the v4 limits the owner signs, one line per pool, read from the grants and Inits being enabled:
   * the price band around the market (two TWAPs, the stables anchor), the policy budget (W_p a day, T_p in total), and
   * the gas cap per engine transaction with what that allows in all. Short on purpose: the unified approval dialog
   * (PR #80) shows every line.
   */
  private v4Lines(stored: StoredGrant[], policy: PolicyVersion, cap: bigint): string[] {
    const budgets = v4BudgetCaps(policy, cap)
    const pools = [...new Set(stored.map((g) => g.grant.pool).filter((x): x is NonNullable<typeof x> => !!x))]
    const lines = pools.map((pool) => {
      const spec = v4PoolOf(pool, policy.sourceChainId)
      if (!spec) return `In ${poolLabel(pool, this.cfg.registry)}: no on-chain limits`
      const band = `${(spec.bandTicks / 100).toFixed(2)}%`
      const anchor = spec.anchor ? ` and within ${(spec.anchor.band / 100).toFixed(2)}% of 1:1` : ''
      const day = budgets[spec.caps.budgetWindow] ?? 0n
      const total = budgets[spec.caps.budgetTotal] ?? 0n
      return `In ${poolLabel(pool, this.cfg.registry)}: swaps, new positions and withdrawals only within ${band} of the 30- and 5-minute average price${anchor}; swaps and new positions worth at most ${fmtUsdc(day)} USDC a day and ${fmtUsdc(total)} USDC in total on this approval`
    })
    // otto/mamoru#210: the vault-family grants (MamoruActionPolicyV3 decides every rule, the vaults are its constructor's).
    const vaults = [...new Set(stored.map((g) => g.grant.vault).filter((x): x is NonNullable<typeof x> => !!x))]
    if (vaults.length) {
      lines.push(`Lending: it may supply USDC to ${vaults.map((v) => vaultLabel(v, this.cfg.registry)).join(' and ')} and take it back, the shares and the USDC always to and from your Safe; no other vault (the list is fixed in the on-chain limits), no transfer of the shares; a guardian pause stops it`)
    }
    if (stored.some((g) => g.name === 'bridge-out')) {
      lines.push(`Bridge: it may burn USDC with Circle's CCTP only to your own address on Monad (never to another address, never any fee), at most ${fmtUsdc(budgets.bridgePerCall ?? 0n)} USDC a time and ${fmtUsdc(budgets.bridgeTotal ?? 0n)} USDC in total on this approval; a guardian pause stops it`)
    }
    const caps = policy.actionPolicy?.gasPolicy?.caps
    if (caps) {
      const per = maxGasCostPerOp(caps)
      const ops = stored.reduce((n, g) => n + BigInt(g.grant.userOp.usageLimit), 0n)
      lines.push(`Each engine transaction pays at most ${fmtUnits(per, 18)} ${this.nativeSymbol()} of network fee (at most ${fmtUnits(caps.maxFeePerGas, 9)} gwei per gas), from your Safe's ${this.nativeSymbol()}; these grants allow ${ops.toLocaleString('en-US')} transactions in all`)
    }
    return lines
  }

  /** Spec 007 T7 (c): where this transaction sits in a v4 approval that takes several. */
  private stepLines(steps: number, rest: string[]): string[] {
    if (steps <= 1) return []
    return [`Base limits how much one transaction can carry, so this approval takes ${steps} steps: after this one, ${steps - 1 === 1 ? 'one more' : `${steps - 1} more`} for ${this.poolsOf(rest)} (until then Mamoru does not act there with those permissions)`]
  }

  /** "cbBTC and WETH": the tokens other than USDC of the pools named in a set of grant keys (what a harvest converts). */
  private volatileOf(keys: string[]): string {
    const pools = [...new Set(keys.map((k) => k.split(':').slice(1).join(':')).filter((p) => p.startsWith('pool:')))]
    const tokens = [...new Set(pools.flatMap((p) => [entry(p, this.cfg.registry).token0, entry(p, this.cfg.registry).token1]).filter((t): t is string => !!t && t !== 'USDC'))]
    return tokens.length ? tokens.join(' and ') : 'what it collects'
  }

  /** "USDC/cbBTC 0.05% and WETH/USDC 0.30%" for the pools named in a set of grant keys. */
  private poolsOf(keys: string[]): string {
    const pools = [...new Set(keys.map((k) => k.split(':').slice(1).join(':')).filter((p) => p.startsWith('pool:')))]
    return pools.length ? pools.map((p) => poolLabel(p, this.cfg.registry)).join(' and ') : 'its pools'
  }

  /**
   * Renewals that failed only because their receipt was not read. Invariant I2 (otto/mamoru#140): a renewal is
   * confirmed only by its own receipt, or the Safe's ExecutionSuccess carrying its own Safe tx hash; never from its
   * grants reading enabled (the owner may enable the same sessions in a transaction of their own) nor from the nonce.
   * Proven, it is applied only if every one of its grants is still enabled (otherwise partlyRevoked). Not proven: it
   * stays an unread receipt while its Safe nonce is not spent; once spent it ends RENEWAL_SUPERSEDED (none of its
   * grants enabled) or RENEWAL_UNPROVEN, and whatever of it is enabled stays tracked (I3, enforceGrants).
   */
  private async settleRenewals(acc: AccountState): Promise<void> {
    const unknown = acc.ops.filter((o) => o.opId.startsWith('own-') && o.kind === 'renew' && o.state === 'failed' && o.code === RECEIPT_UNKNOWN) as StoredOp[]
    const superseded = (op: StoredOp) => acc.ops.slice(acc.ops.indexOf(op) + 1).some((l) => l.opId.startsWith('own-') && (l.kind === 'renew' || l.kind === 'exit') && l.state === 'confirmed')
    for (const op of unknown) {
      const ids = (op.ownerGrants ?? []).map((g) => g.permissionId)
      if (!ids.length) continue
      // A later renewal or stop confirmed after it: nothing of it is applied (that would put the engine back on
      // revoked grants). What of it is still enabled stays tracked by enforceGrants.
      if (superseded(op)) {
        this.patchOp(acc, op.opId, { state: 'failed', code: 'RENEWAL_SUPERSEDED' })
        continue
      }
      // otto/mamoru#163: one block B for "not run": the execution is searched exactly to B (and B's hash checked), and the
      // grants and the Safe nonce that decide RENEWAL_UNPROVEN / RENEWAL_SUPERSEDED are read at that same B, never later.
      let pin: { number: bigint; hash: Hex }
      try {
        const b = await this.client.getBlock()
        if (b.number === null || !b.hash) continue
        pin = { number: b.number, hash: b.hash }
      } catch (e) {
        logErr(`[settle] ${acc.accountKey} head unreadable:`, e)
        continue
      }
      // otto/mamoru#163: with its Safe nonce and Safe tx hash kept, its own receipt first, then the chain at B: nothing
      // searched while the nonce is unspent (it may still land: left as it is, its grants revoked by a stop or renewal
      // meanwhile); past it, the spending block's logs say which Safe tx spent it.
      let spent: SpentBy | null = null
      let proof: { hash: Hex; block: number } | null = null
      if (op.safeTxHash && op.safeNonce !== undefined) {
        const own = await this.provenOwnerTx(acc, op, undefined, { receiptOnly: true })
        if (own === 'unknown') continue
        if (own !== 'none') proof = own
        else {
          const v = await this.executionAt(acc, op, pin)
          if (!v) continue
          if (v.ran) proof = v.ran
          else if (v.nonce <= BigInt(op.safeNonce) || !v.spent) continue
          else spent = v.spent
        }
      } else {
        const answer = await this.provenOwnerTx(acc, op, pin)
        // A read error decides nothing: it stays an unread receipt, asked again (#140).
        if (answer === 'unknown') continue
        proof = answer === 'none' ? null : answer
        // Without a Safe nonce and Safe tx hash kept, nothing proves it did not run: left as it is.
        if (!proof) continue
      }
      // Proven: read at a head not below the account's floor nor the renewal's own block (a lagging provider defers,
      // #140). Not proven: at B itself, which must not be below the account's floor.
      const block = proof ? await this.headAtLeast(acc, BigInt(proof.block)) : pin.number >= this.floorOf(acc, 0n) ? pin.number : null
      if (block === null) continue
      const on = await this.enabledAt(acc, ids, block)
      if (!on) continue
      if (superseded(op) || op.state !== 'failed' || op.code !== RECEIPT_UNKNOWN) continue
      if (proof) {
        if (on.every(Boolean)) {
          console.log(`[renew] ${acc.accountKey} ${op.opId} executed on chain (tx ${proof.hash}), every grant enabled at block ${block}: applied`)
          this.afterOwner(acc, { prepareId: op.opId, accountKey: acc.accountKey, kind: 'renew', tx: undefined as never, safeTxHash: '0x', expires: 0, grants: op.ownerGrants, ...(op.ownerRemote ? { remote: op.ownerRemote } : {}), revokes: op.revokes, extend: op.extend, ...(op.capUsdc ? { capUsdc: op.capUsdc } : {}) }, { blockNumber: BigInt(proof.block) } as TransactionReceipt)
          this.patchOp(acc, op.opId, { state: 'confirmed', code: 'EXEC_OK', txHash: proof.hash, block: proof.block })
        } else {
          this.partlyRevoked(acc, op, ids, on, block)
          this.patchOp(acc, op.opId, { state: 'failed', code: 'RENEWAL_PARTLY_REVOKED', txHash: proof.hash, block: proof.block })
        }
        continue
      }
      // Its Safe nonce was spent by another Safe tx (or by this one failing: ExecutionFailure), proven by that block's
      // own log: it can no longer run. Its time is kept (findOwnerTx looks around it): reconcileOwner still asks.
      if (!spent) continue
      Object.assign(op, { state: 'failed', code: on.some(Boolean) ? 'RENEWAL_UNPROVEN' : 'RENEWAL_SUPERSEDED', spentBy: spent.safeTxHash, block: Number(spent.block) })
      this.store.save()
    }
    // Stops after renewals: a renewal applied above replaced the engine's grants, and the stop is judged on those.
    await this.settleStops(acc)
    await this.enforceGrants(acc)
  }

  /**
   * Stops that failed only because their receipt was not read. Disabled grants do not prove a stop ran (the owner
   * may have revoked them elsewhere, and then its position close and swaps never happened): once an engine grant
   * reads disabled, the stop is confirmed only by its own receipt or the ExecutionSuccess of its own Safe tx hash
   * (I2). Without that proof it stays an unread receipt, never reported as done; the engine is stopped by
   * enforceGrants (I1), with a typed reason.
   */
  private async settleStops(acc: AccountState): Promise<void> {
    // Unread receipts, and any stop still not settled that this process is not executing (left over from a stop of the operator).
    const unknown = acc.ops.filter((o) => o.opId.startsWith('own-') && o.kind === 'exit' && ((o.state === 'failed' && o.code === RECEIPT_UNKNOWN) || (!TERMINAL_STATES.has(o.state) && !this.busy.has(acc.accountKey)))) as StoredOp[]
    if (!unknown.length || !acc.active || !acc.grants.length) return
    const op = unknown.at(-1)!
    const ids = [...new Set([...acc.grants.map((g) => g.permissionId), ...(acc.superseded ?? []), ...this.unsettledRenewalGrants(acc), ...(op.revokes ?? [])])]
    const block = await this.headAtLeast(acc, 0n)
    if (block === null) return
    // Every engine grant, at one block: all enabled means the stop has not run.
    const on = await this.enabledAt(acc, acc.grants.map((g) => g.permissionId), block)
    if (!on || on.every(Boolean)) return
    const answer = await this.provenOwnerTx(acc, op)
    const proof = typeof answer === 'object' ? answer : null
    if (proof) {
      console.log(`[stop] ${acc.accountKey} ${op.opId} executed on chain (tx ${proof.hash}): applied`)
      this.afterOwner(acc, { prepareId: op.opId, accountKey: acc.accountKey, kind: 'stop', tx: undefined as never, safeTxHash: '0x', expires: 0, revokes: ids }, { blockNumber: BigInt(proof.block) } as TransactionReceipt)
      this.patchOp(acc, op.opId, { state: 'confirmed', code: 'EXEC_OK', txHash: proof.hash, block: proof.block })
      return
    }
    // Not proven: it stays an unread receipt for reconciliation (one left over from a stop of the operator becomes
    // one, its time kept for findOwnerTx's window); enforceGrants stops the engine.
    for (const o of unknown) if (!TERMINAL_STATES.has(o.state)) Object.assign(o, { state: 'failed', code: RECEIPT_UNKNOWN })
    this.store.save()
  }

  /**
   * Whether the engine may review now (invariant I1): its grants were verified within GRANTS_CHECK_MS, or the sweep
   * run now read the chain. A sweep that fails or is deferred (provider behind the account) returns false: the review
   * is held, and the sweep is tried again at the next tick, not GRANTS_CHECK_MS later.
   */
  private async grantGate(acc: AccountState, at: number): Promise<boolean> {
    // The engine's grants are read on every tick (one Multicall3 call), so I1 holds within one tick; the rotating
    // window of the other ids rides along every GRANTS_CHECK_MS.
    const others = at - (this.grantsChecked.get(acc.accountKey) ?? 0) >= GRANTS_CHECK_MS
    if (!(await this.enforceGrants(acc, { full: false, others }))) return false
    if (others) this.grantsChecked.set(acc.accountKey, at)
    return true
  }

  /**
   * otto/mamoru#140 invariants, from one block of the chain:
   * - I1: the engine runs only while every grant it uses reads enabled. One disabled (revoked by a transaction we
   *   did not send), whatever owner op is pending: the loop stops, the account is inactive with a typed reason
   *   (GRANTS_PARTLY_REVOKED, or GRANTS_REVOKED_ELSEWHERE when none is left), the grants still enabled are kept.
   * - I3: a grant leaves tracking (`grants`/`superseded`) only when it reads disabled. Every permission id the account
   *   ever knew (its grants, superseded, revoked, every owner op's grants and revocations, an armed approval's) that
   *   reads enabled and is not the engine's is put in `superseded`, so the next stop or renewal revokes it and Start
   *   waits for that stop (STOP_FIRST); one in `superseded` that reads disabled leaves it (recorded as revoked).
   * A read that fails, or a provider head below the account's floor, changes nothing. Full sweep (every id at one
   * pinned block, sequential batches) after every settle pass and before a Start. The engine loop reads the engine's
   * grants on every tick (grantGate), and every GRANTS_CHECK_MS a rotating window of the other ids with them, each
   * again within sweepsToCover(others, engine) such sweeps: with 12 engine grants, 500 other ids within 6 (30 min).
   */
  private async enforceGrants(acc: AccountState, opts: { full?: boolean; others?: boolean } = { full: true }): Promise<boolean> {
    const low = (id: string) => id.toLowerCase()
    const engine = acc.grants.map((g) => g.permissionId)
    const pendingOps = acc.ops.filter((o) => o.opId.startsWith('own-') && (!TERMINAL_STATES.has(o.state) || unresolvedOwner(o)))
    // Every other permission id the account knows, in a stable order: superseded, pending ops' and the armed
    // approval's, then every owner op's grants and revocations and the revoked list. None is ever dropped (I3).
    const mine = new Set(engine.map(low))
    const others = new Map<string, Hex>()
    for (const id of [
      ...(acc.superseded ?? []),
      ...pendingOps.flatMap((o) => ((o as StoredOp).ownerGrants ?? []).map((g) => g.permissionId)),
      ...(acc.armed?.grants ?? []).map((g) => g.permissionId),
      ...acc.ops.flatMap((o) => [...((o as StoredOp).ownerGrants ?? []).map((g) => g.permissionId), ...((o as StoredOp).revokes ?? [])]),
      ...acc.revoked,
    ]) {
      const k = low(id)
      if (!mine.has(k) && !others.has(k)) others.set(k, id)
    }
    // A full sweep (settle passes, Start) reads them all, in chunks of BATCH_MAX_CALLS. The engine loop's sweep reads
    // the engine's grants every time and a rotating window of the others: GRANTS_SWEEP_MAX ids per sweep, so each
    // one is read again within ceil(others / (GRANTS_SWEEP_MAX - engine)) sweeps (sweepsToCover).
    const list = [...others.values()]
    let window = list
    // A full sweep (settle passes, Start) reads every id the account tracks at one pinned block, in sequential
    // batches of BATCH_MAX_CALLS at that same block: a consistent view, verified as a whole or not at all. A grant
    // the owner enables after that block is caught by the engine loop's sweep within sweepsToCover() sweeps.
    if (opts.full === false && opts.others === false) window = []
    else if (opts.full === false && list.length > GRANTS_SWEEP_MAX - engine.length) {
      // The engine loop's sweep: the engine's grants every time, a rotating window of the others.
      const size = Math.max(1, GRANTS_SWEEP_MAX - engine.length)
      const start = (this.sweepCursor.get(acc.accountKey) ?? 0) % list.length
      window = Array.from({ length: size }, (_, i) => list[(start + i) % list.length]!)
      this.sweepCursor.set(acc.accountKey, (start + size) % list.length)
    }
    const universe = [...engine, ...window]
    // Nothing tracked yet (a first Start): a full check still needs the chain readable, or it answers unavailable.
    if (!universe.length) return opts.full === false || (await this.headAtLeast(acc, 0n)) !== null
    // otto/mamoru#140, a deliberate tradeoff with I3: no id is ever dropped, so a full check grows with the account's
    // history (expected ~48 ids a year: 12 grants, 4 renewals). Past GRANTS_TRACKED_ALERT it alerts, once an hour.
    if (opts.full !== false && list.length + engine.length > GRANTS_TRACKED_ALERT && Date.now() - (this.grantsAlerted.get(acc.accountKey) ?? 0) > 3_600_000) {
      this.grantsAlerted.set(acc.accountKey, Date.now())
      logErr('[alert]', `${acc.accountKey} tracks ${list.length + engine.length} permission ids: every full grant check reads them all (over ${GRANTS_TRACKED_ALERT})`)
    }
    const block = await this.headAtLeast(acc, 0n)
    if (block === null) return false
    const on = await this.enabledAt(acc, universe, block)
    if (!on) return false
    const enabled = new Set(universe.filter((_, i) => on[i]).map(low))
    let changed = false
    if (acc.active && engine.some((id) => !enabled.has(low(id)))) {
      const off = engine.filter((id) => !enabled.has(low(id)))
      const by = pendingOps.at(-1)?.opId
      const code = off.length === engine.length ? 'GRANTS_REVOKED_ELSEWHERE' : 'GRANTS_PARTLY_REVOKED'
      logErr(`[grants] ${acc.accountKey} ${off.length}/${engine.length} engine grants disabled at block ${block}${by ? ` (${by} not proven)` : ''}: engine stopped (${code})`, undefined)
      // The reason first: afterOwner saves, and the inactive account is never stored without it.
      acc.deactivated = { code, ...(by ? { opId: by } : {}), block: block.toString(), at: now() }
      this.afterOwner(acc, { prepareId: by ?? 'grants', accountKey: acc.accountKey, kind: 'stop', tx: undefined as never, safeTxHash: '0x', expires: 0, revokes: off }, { blockNumber: block } as TransactionReceipt)
      changed = true
    }
    const read = new Set(universe.map(low))
    const now_ = new Set(acc.grants.map((g) => low(g.permissionId)))
    const before = acc.superseded ?? []
    // Only ids read in this sweep are decided on; the others stay as they are until their turn.
    const kept = before.filter((id) => !now_.has(low(id)) && (!read.has(low(id)) || enabled.has(low(id))))
    const gone = before.filter((id) => read.has(low(id)) && !enabled.has(low(id)))
    const known = new Set(kept.map(low))
    const added = universe.filter((id) => enabled.has(low(id)) && !now_.has(low(id)) && !known.has(low(id)))
    if (gone.length || added.length || kept.length !== before.length) {
      if (added.length) logErr(`[grants] ${acc.accountKey} ${added.length} enabled grants were untracked at block ${block}: kept for revocation`, undefined)
      acc.revoked.push(...gone.filter((id) => !acc.revoked.some((r) => low(r) === low(id))))
      acc.superseded = [...kept, ...added]
      changed = true
    }
    if (changed) this.store.save()
    return true
  }


  /** The account's floor and `min`: no grant is read at a block below it (see headAtLeast). */
  private floorOf(acc: AccountState, min: bigint): bigint {
    let floor = min
    for (const b of [acc.grantsFromBlock, acc.active ? acc.historyFromBlock : undefined, ...acc.ops.filter((o) => o.opId.startsWith('own-')).map((o) => o.block)]) {
      if (b === undefined || b === null || b === '') continue
      const n = BigInt(b)
      if (n > floor) floor = n
    }
    return floor
  }

  /**
   * The block number of the head, when it is not below `min` nor the account's floor: the block its current grants
   * were enabled in (grantsFromBlock), its activation block, and the block of its latest owner op. A provider behind
   * that answers null: whatever was to be read is deferred, never decided on an older view of the chain (#140).
   */
  private async headAtLeast(acc: AccountState, min: bigint): Promise<bigint | null> {
    const floor = this.floorOf(acc, min)
    try {
      // The cached head (viem keeps it for the polling interval) may predate an owner op that just confirmed and raised the
      // floor: asked once more uncached before deferring, or a Stop right after a transfer answers 503 for seconds.
      let head = await this.client.getBlockNumber()
      if (head < floor) head = await this.client.getBlockNumber({ cacheTime: 0 })
      if (head >= floor) return head
      console.log(`[grants] ${acc.accountKey} provider head ${head} behind block ${floor}: deferred`)
      return null
    } catch (e) {
      logErr(`[grants] ${acc.accountKey} head unreadable:`, e)
      return null
    }
  }

  /**
   * The owner tx of `op`, proven: its own receipt (status success, the Safe's ExecutionSuccess carrying the op's Safe
   * tx hash when one is kept), or without a receipt the ExecutionSuccess log of that Safe tx hash (findOwnerTx). Null
   * when nothing proves it ran; any read that fails counts as not proven.
   */
  /** `pin` (otto/mamoru#163): "none" only from a search that reached exactly that block, whose hash still matches. */
  private async provenOwnerTx(acc: AccountState, op: StoredOp, pin?: { number: bigint; hash: Hex }, opts: { receiptOnly?: boolean } = {}): Promise<{ hash: Hex; block: number } | 'none' | 'unknown'> {
    const safe = (acc.ctx.address as string).toLowerCase()
    const own = op.safeTxHash?.toLowerCase()
    try {
      if (op.txHash) {
        let receipt: TransactionReceipt | null = null
        try {
          receipt = await this.client.getTransactionReceipt({ hash: op.txHash as Hex })
        } catch (e) {
          // Not found is an answer (the logs below decide); any other error is not one: nothing is decided.
          if ((e as { name?: string })?.name !== 'TransactionReceiptNotFoundError') {
            logErr(`[settle] ${acc.accountKey} ${op.opId} receipt unreadable, undecided:`, e)
            return 'unknown'
          }
        }
        if (receipt) {
          const ok = receipt.status === 'success' && receipt.logs.some((l) => l.address.toLowerCase() === safe && l.topics[0] === EXECUTION_SUCCESS && (!own || l.topics[1]?.toLowerCase() === own))
          if (ok) return { hash: receipt.transactionHash, block: Number(receipt.blockNumber) }
          // otto/mamoru#163: our copy reverted, but the same signature may have run in another transaction (anyone can
          // relay it): with a Safe tx hash, its ExecutionSuccess below decides. Without one, this copy's revert is all.
          if (!own) return 'none'
        }
      }
      if (opts.receiptOnly) return 'none'
      // Without a Safe tx hash nothing tells its log from another's: undecided, never "not run".
      if (!own) return 'unknown'
      const found = await this.findOwnerTx(acc, op, { anyTx: true, ...(pin ? { toBlock: pin.number } : {}) })
      if (found?.ok) return { hash: found.hash, block: found.block }
      if (pin) {
        const again = await this.client.getBlock({ blockNumber: pin.number })
        if (again.hash?.toLowerCase() !== pin.hash.toLowerCase()) return 'unknown'
      }
      return 'none'
    } catch (e) {
      // otto/mamoru#528: already logged once by findOwnerTx.
      if (!(e instanceof OwnerLogDeferred)) logErr(`[settle] ${acc.accountKey} ${op.opId} execution unreadable, undecided:`, e)
      return 'unknown'
    }
  }

  /**
   * A renewal that ran (proven by its receipt, its log, or its own grants enabled) and some of whose grants were
   * removed since by another transaction: not made the engine's approval, part of it is gone. The ones still enabled
   * are never dropped from tracking: remembered as superseded, so the next stop revokes them (and Start is refused
   * until then, see STOP_FIRST). Having run, it also revoked what it was built to revoke. A full renewal revoked the
   * engine's grants: the engine is not left running on revoked grants, the account stops (as a stop would leave it)
   * and says why. An extension revoked none of them: the engine runs on. The caller marks the op.
   */
  private partlyRevoked(acc: AccountState, op: { opId: string; revokes?: Hex[]; extend?: boolean }, ids: Hex[], on: boolean[], block: bigint): void {
    const still = ids.filter((_, i) => on[i])
    acc.superseded = [...new Set([...(acc.superseded ?? []), ...still])]
    logErr(`[renew] ${acc.accountKey} ${op.opId} ran but ${ids.length - still.length}/${ids.length} of its grants are disabled at block ${block}: not applied, ${still.length} kept for revocation`, undefined)
    if (op.extend) {
      acc.revoked.push(...(op.revokes ?? []).filter((id) => !acc.revoked.includes(id)))
      acc.superseded = unrevokedIds(acc.superseded, op.revokes ?? [])
      this.store.save()
    } else {
      // The reason first: afterOwner saves, and the inactive account is never stored without it.
      acc.deactivated = { code: 'GRANTS_REVOKED_ELSEWHERE', opId: op.opId, block: block.toString(), at: now() }
      this.afterOwner(acc, { prepareId: op.opId, accountKey: acc.accountKey, kind: 'stop', tx: undefined as never, safeTxHash: '0x', expires: 0, revokes: op.revokes ?? [] }, { blockNumber: block } as TransactionReceipt)
    }
  }

  /**
   * Every grant of a renewal that ran in block `from`, read now: the head block, not one behind `from`. 'behind' when
   * the head is not past `from` yet (nothing can have removed a grant after it there), null when a read fails.
   */
  private async renewalGrantsNow(acc: AccountState, ids: Hex[], from: bigint): Promise<{ block: bigint; on: boolean[] } | 'behind' | null> {
    try {
      const block = await this.client.getBlockNumber()
      // Not below the receipt nor the account's floor (grantsFromBlock, activation, latest owner op): an older view
      // could show grants a later op revoked (#140).
      if (block < this.floorOf(acc, from)) return 'behind'
      const on = await this.enabledAt(acc, ids, block)
      return on ? { block, on } : null
    } catch (e) {
      logErr(`[renew] ${acc.accountKey} head unreadable:`, e)
      return null
    }
  }

  /** Whether block `block` shows none of `ids` enabled on the Safe; false when any read fails. */
  private async noneEnabledAt(acc: AccountState, ids: Hex[], block: bigint): Promise<boolean> {
    const on = await this.enabledAt(acc, ids, block)
    return !!on && !on.some(Boolean)
  }

  /** Whether each of `ids` is enabled on the Safe at block `block`; null when any read fails. */
  private async enabledAt(acc: AccountState, ids: Hex[], block: bigint): Promise<boolean[] | null> {
    try {
      // Multicall3 batches pinned at `block`, BATCH_MAX_CALLS ids each, sent one after another (no burst); a call that
      // fails in its batch is read on its own.
      const out: boolean[] = []
      for (let i = 0; i < ids.length; i += BATCH_MAX_CALLS) {
        const batch = new Batch(this.client, multicall3Of(this.cfg.registry), block)
        const handles = ids.slice(i, i + BATCH_MAX_CALLS).map((id) => batch.add(contractRead(this.client, { address: address('SmartSession', this.cfg.registry), abi: smartSessionAbi, functionName: 'isPermissionEnabled', args: [id, acc.ctx.address as Address], blockNumber: block })))
        await batch.run()
        for (const h of handles) out.push(!!(await h.need()))
      }
      return out
    } catch (e) {
      logErr(`[settle] ${acc.accountKey} grants at block ${block} unreadable, left for later:`, e)
      return null
    }
  }

  /** Whether one block shows the Safe nonce past `nonce` and none of `ids` enabled: an op signed for `nonce` can never run. */
  private async spentWithout(acc: AccountState, nonce: bigint, ids: Hex[]): Promise<boolean> {
    try {
      const block = await this.client.getBlockNumber()
      const now = await this.client.readContract({ address: acc.ctx.address as Address, abi: safeAbi, functionName: 'nonce', blockNumber: block })
      return now > nonce && (await this.noneEnabledAt(acc, ids, block))
    } catch (e) {
      logErr(`[settle] ${acc.accountKey} Safe nonce unreadable, left for later:`, e)
      return false
    }
  }

  /**
   * Permission ids of renewals whose outcome is not known (sent, or receipt unread). A stop revokes them whether or
   * not they are enabled: Smart Sessions takes the removal of a session that is not there, and asking the chain
   * first would leave a gap between that answer and the Safe nonce the stop is signed for.
   */
  private unsettledRenewalGrants(acc: AccountState): Hex[] {
    return acc.ops
      .filter((o) => o.opId.startsWith('own-') && o.kind === 'renew' && (!TERMINAL_STATES.has(o.state) || unresolvedOwner(o)))
      .flatMap((o) => ((o as StoredOp).ownerGrants ?? []).map((g) => g.permissionId))
  }

  /**
   * A stop of this account is on its way (sent, or failed only for an unread receipt). A stop with an unread receipt
   * counts only while it still can land: until a later owner transaction is confirmed (that one spent the Safe nonce
   * the stop was signed for), and for an hour at most. The engine is paused meanwhile (US6): it opens nothing that the
   * stop's revocation would cut in half.
   */
  private stopInFlight(acc: AccountState): boolean {
    return acc.ops.some((o, i) => {
      if (!o.opId.startsWith('own-') || o.kind !== 'exit') return false
      // In flight for at most a day: one left unsettled longer was never recovered by a restart in time. If it did
      // run, settleStops has already applied it from the chain.
      if (!TERMINAL_STATES.has(o.state)) return Date.now() - (Date.parse(o.updatedAt) || 0) < DAY_MS
      if (o.state !== 'failed' || o.code !== RECEIPT_UNKNOWN) return false
      const spent = acc.ops.slice(i + 1).some((l) => l.opId.startsWith('own-') && l.state === 'confirmed')
      return !spent && Date.now() - (Date.parse(o.updatedAt) || 0) < UNKNOWN_STOP_MS
    })
  }

  /**
   * Why this account cannot renew now, or null. Not running: it starts instead. A stop on its way (sent, or failed
   * only for an unread receipt): the renewal could land after it and enable grants on a stopped account. An engine
   * operation not settled yet: it was signed under the grants the renewal revokes.
   */
  private renewRefusal(acc: AccountState, except?: string): { code: string; message: string } | null {
    if (!acc.active) return { code: 'NOT_ACTIVE', message: 'Mamoru is not running on this account: start it instead of renewing' }
    if (this.stopInFlight(acc)) return { code: 'STOP_IN_FLIGHT', message: 'a stop of this account is on its way: nothing to renew' }
    // One renewal at a time: a second one would be built on grants the first is about to replace.
    // (One left unsettled for more than a day was never recovered by a restart in time: it no longer counts.)
    if (acc.ops.some((o) => o.opId.startsWith('own-') && o.kind === 'renew' && !TERMINAL_STATES.has(o.state) && o.opId !== except && Date.now() - (Date.parse(o.updatedAt) || 0) < DAY_MS)) {
      return { code: 'RENEWAL_IN_FLIGHT', message: 'a renewal of this account is already on its way' }
    }
    const runner = this.runners.get(acc.accountKey)
    // The journal of the running engine, and what is stored: after a restart the journal is empty while a user
    // operation sent before it may still be on its way. A stored one counts for ENGINE_OP_PENDING_MS, not for ever.
    const carriedIds = new Set((acc.carried ?? []).filter((o) => o.state === 'pending_reconciliation').map((o) => o.storedId))
    const stored = acc.ops.some((o) => o.opId.startsWith('eng-') && o.state === 'submitted' && !carriedIds.has(o.opId) && Date.now() - (Date.parse(o.updatedAt) || 0) < ENGINE_OP_PENDING_MS)
    // An op waiting in pending_reconciliation with signed bytes (a bundler rejection; a legacy grant's swap has no
    // deadline and could wait for ever) does not hold the renewal: it is carried to the next engine and watched until
    // it lands or its nonce passes (Sol review round 2 of #64), whatever the renewal does to its grant.
    // Only an op waiting in pending_reconciliation is let through: one in flight (signed, submitted, included) still
    // holds the renewal for the minute it takes, as before.
    const carried = new Set((runner?.engine.carried() ?? []).filter((o) => o.state === 'pending_reconciliation'))
    if (stored || runner?.engine.journal.ops.some((o) => ENGINE_UNSETTLED.has(o.state) && !carried.has(o))) return { code: 'ENGINE_BUSY', message: 'Mamoru is finishing an operation on this account. Try again in a minute.' }
    return null
  }

  private assertRenewable(acc: AccountState): void {
    const no = this.renewRefusal(acc)
    if (no) throw new HttpError(409, no.code, no.message)
  }

  /**
   * otto/mamoru#140 (part2 #3): planned under the account lock from the first read to the stored prepare, so no
   * activation, stop or renewal of the account lands in between; the prepare carries the account's owner
   * generation, and submit and execute refuse it once that has moved (ACTIVATION_STALE).
   */
  /**
   * otto/mamoru#309 (a), #333: the Start of an account in the one-authorization scope that is not on V4 yet and has no
   * Mamoru session on its Safe (never activated, or stopped with everything revoked): ONE owner Safe tx built by
   * buildMigrateV4 (step 0, empty inventory: trust + self-attest + enableSessions + assertMigrated), held as an
   * activation, so the activation's checks, its sponsored gas and the engine's start apply as they are. A Safe that still
   * lists a Mamoru session goes through the migration (What's new), never through this.
   */
  private async planV4Activation(acc: AccountState, live: LiveAccount, r: Awaited<ReturnType<Operator['readOf']>>, cap: bigint, gen: number): Promise<OwnerTxToSign> {
    const d = this.cfg.oneAuth!
    if (r.deployed) {
      const ids = (await this.client.readContract({ address: address('SmartSession', this.cfg.registry), abi: smartSessionV4Abi, functionName: 'getPermissionIDs', args: [live.safe] })) as Hex[]
      if (ids.length) this.refuseMigrate('ONE_AUTH_NOT_OFFERED', 'your Safe still holds Mamoru permissions: update it from the What\'s new screen')
    }
    const newKey = acc.sessionKey ? undefined : generatePrivateKey()
    const sessionKey = privateKeyToAccount((acc.sessionKey ?? newKey)!).address
    const v4Cap = v4CapUsdOf(cap)
    const remote = await this.v4RemoteBinding(acc)
    const { nonce: safeNonce } = await readSafeNonce(this.client, live.safe)
    const input: MigrateV4Input = { remote, chainId: this.cfg.chainId, safe: live.safe, safeNonce: safeNonce.toString(), step: 0, capUsdc: v4Cap.toString(), sessionKey, generation: '1', admit: [], oldPermissionIds: [], removeIds: [], noncesBefore: [], home: '0x0000000000000000000000000000000000000000', homeDomain: 0 }
    const tx = buildMigrateV4(input, this.cfg.registry)
    const stored: StoredGrant = { name: 'one-auth-v4', grant: v4StoredGrant({ account: live.safe, chainId: this.cfg.chainId, sessionKey, permissionId: tx.permissionId, salt: v4HomeSessionSalt(1n), deployment: d, registry: this.cfg.registry }), permissionId: tx.permissionId, remote }
    const remoteChain = this.v4PolicyOf(acc).remoteBuckets?.length ? 'Monad' : undefined
    const summary = [
      `${r.deployed ? 'Use' : 'Create'} your Safe ${live.safe} on ${this.chainName()}`,
      ...baseStepLines({ remove: 0, revoke: 0, capUsd: v4Cap, admitted: 0, ...(remoteChain ? { remoteChain } : {}) }).slice(1),
    ]
    return this.hold(acc, live, 'activate', tx.calls, summary, { grants: [stored], capUsdc: cap.toString(), v4CapUsd: v4Cap.toString(), gen, ...(newKey ? { sessionKey: newKey } : {}), built: { input, safeTxHash: tx.safeTxHash } })
  }

  prepareActivate(ctx: AccountContext): Promise<OwnerTxToSign> {
    return this.lock(ctx.accountKey).run(() => this.planActivate(ctx))
  }

  private async planActivate(ctx: AccountContext): Promise<OwnerTxToSign> {
    this.assertLive()
    const { acc, live } = this.account(ctx, { readOnly: true })
    // otto/mamoru#140: what is enabled on the Safe now decides a Start (I1, I3): an engine on a revoked grant is
    // stopped, grants revoked since leave `superseded`, untracked ones join it.
    // Refused while that read cannot be made (a failed read, a provider behind the account): never decided blind.
    // Already under the account lock (prepareActivate): called directly, the lock is not re-entrant.
    const checked = await this.enforceGrants(acc)
    if (acc.active) throw new HttpError(409, 'ALREADY_ACTIVE', 'the engine is already active for this account')
    if (!checked) throw new HttpError(503, 'GRANT_CHECK_UNAVAILABLE', 'the approvals on your Safe could not be read just now: nothing was changed, try again in a minute')
    // An activation does not revoke grants left enabled (a partly revoked renewal's survivors, a renewal that landed
    // after a stop): they would stay beside the new approval. A stop revokes them first.
    if (acc.superseded?.length) throw new HttpError(409, 'STOP_FIRST', 'earlier Mamoru grants are still enabled on your Safe: stop first to revoke them, then start')
    const gen = acc.gen ?? 0
    const r = await this.readOf(acc, live.safe)
    // One cap for the whole prepare (spec 006): the check, the grants, the summary and the stored ceiling all use this
    // value, so a settings pull in the middle cannot make them disagree.
    const cap = this.capFor(acc)
    // otto/mamoru#212: what the account holds here and on every other chain, idle and placed.
    const start = await this.startTotal(acc, { total: this.capTotal(acc, r), safe: live.safe, block: r.block })
    // otto/mamoru#309 (a) / #333: an account in the one-authorization scope never gets a v1-v6 grant set: its Start IS
    // the V4 activation. What it holds at its own address on Ethereum (its sibling, still to come home) counts toward the
    // cap and toward the deploy minimum (review r1 of #235).
    const v4 = !!this.cfg.oneAuth && this.inScope(acc, 'one_auth_v4')
    const sib = v4 ? await this.siblingForCap(acc) : 0n
    if (sib === null) throw capCheckUnavailable()
    const elsewhere = sib
    if (start.total + elsewhere > cap) throw depositOverCap(start.total + elsewhere, cap, start.across)
    if (!r.deployed && r.usdc > 0n && r.usdc < MIN_DEPLOY_USDC && elsewhere < MIN_SIBLING_DEPLOY_USDC) throw belowDeployMinimum(r.usdc, this.chainName())
    if (v4) return this.planV4Activation(acc, live, r, cap, gen)
    const policy = this.activationPolicy(acc)
    // otto/mamoru#15: a Safe holding enough USDC buys its own gas reserve in this very transaction (self-reserve.ts):
    // the relayer then sends no top-up. Any other start keeps the relayer's top-up, within the activation budget.
    const self = r.usdc > 0n ? await this.selfReserve(live.safe, r) : null
    const reserve = self?.reserve
    const invested = r.usdc - (reserve?.amountIn ?? 0n)
    const reserveLine = self ? [`Convert ${fmtUnitsExact(self.reserve.amountIn, 6)} USDC to at least ${fmtUnits(self.reserve.amountOutMinimum, 18)} ETH on ${self.route}, kept in your Safe as its gas reserve`] : []
    const own = reserve ? { reserveWei: reserve.amountOutMinimum.toString(), reserveDeadline: reserve.deadline.toString() } : {}
    if (isV4(policy)) {
      // Spec 007 T7 (c): a v4 Start enables what fits one Base transaction; the rest follows as one more approval each.
      const keys = policy.session.grants.filter((g) => !g.perPosition).map(grantKey)
      const remote = await this.remoteFor(acc, policy, cap, r.block)
      const f = await this.fitV4(acc, live, policy, r, cap, keys, [], 'full', ACTIVATION_GAS_BUDGET, reserve, remote)
      const days = Math.round(policy.session.validitySeconds / 86_400)
      const pools = policy.buckets.filter((b) => b.pools[0] && b.preference > 0).map((b) => `${poolLabel(b.pools[0]!, this.cfg.registry)} ${b.preference / 100}%`)
      const summary = [
        `${r.deployed ? 'Use' : 'Create'} your Safe ${live.safe} on ${this.chainName()}`,
        ...reserveLine,
        r.usdc > 0n
          ? `Let Mamoru's engine keep your ${fmtUsdc(invested)} USDC invested across Uniswap v3 ${pools.join(', ')}`
          : `Let Mamoru's engine keep your deposit (up to ${fmtUsdc(cap)} USDC) invested across Uniswap v3 ${pools.join(', ')} as soon as it arrives`,
        ...this.remoteLines(policy, remote),
        `Engine key ${f.sessionKey} may swap USDC into those pools' tokens, open positions there, and take out, collect and close only the positions it opened, only near the market price, for ${days} days:`,
        ...this.v4Lines(f.stored, policy, cap),
        ...this.stepLines(f.steps, f.rest),
        `Whatever it collects, mints or swaps is paid to your Safe, never to anyone else. Cap ${fmtUsdc(cap)} USDC`,
      ]
      return this.hold(acc, live, 'activate', f.calls, summary, { grants: f.stored, capUsdc: cap.toString(), gen, ...(f.newKey ? { sessionKey: f.newKey } : {}), ...own, ...(remote ? { remote } : {}) })
    }
    const { sessionKey, caps, stored, batch, newKey } = await this.approval(acc, live, policy, r, cap, undefined, 'full', reserve)
    const bind = { gen, ...(newKey ? { sessionKey: newKey } : {}), ...own }
    // What this activation actually enables, not what the policy could: a gas-capped activation (fitActivation)
    // can leave manage-any/convert-any out of `stored`, and the summary must not claim authority that is not
    // in `batch.calls`. manage-any's decrease/collect/burn take any tokenId the Safe owns (grants.ts), in any
    // pool, not only the policy's pools; convert-any's swap stays pinned to that pair's volatile token. The
    // baseline per-position 'manage' grant is excluded here (perPosition, not part of an activation batch) and
    // is kept revoked by the live engine (revokeManage): activation alone never grants decrease/collect/burn,
    // only enter-swap/enter-mint, plus manage-any/convert-any when `liveManage` is non-empty.
    const liveManage = stored.filter((g) => g.name.startsWith('manage-any') || g.name.startsWith('convert-any')).map((g) => g.name)
    const days = Math.round(policy.session.validitySeconds / 86_400)
    const paidToSafe = `It does this without asking you again, within these limits, and whatever it collects, mints or swaps is paid to your Safe, never to anyone else. For ${days} days; cap ${fmtUsdc(cap)} USDC`
    const pools = policy.buckets.filter((b) => b.pools[0]).map((b) => `${poolLabel(b.pools[0]!, this.cfg.registry)} ${b.preference / 100}%`)
    if (pools.length > 1) {
      const summary = [
        `${r.deployed ? 'Use' : 'Create'} your Safe ${live.safe} on ${this.chainName()}`,
        ...reserveLine,
        r.usdc > 0n
          ? `Let Mamoru's engine keep your ${fmtUsdc(invested)} USDC invested across Uniswap v3 ${pools.join(', ')}`
          : `Let Mamoru's engine keep your deposit (up to ${fmtUsdc(cap)} USDC) invested across Uniswap v3 ${pools.join(', ')} as soon as it arrives`,
        `Engine key ${sessionKey} may swap USDC into those pools' tokens and mint positions there`,
        ...(liveManage.length
          ? [`It may also act on any Uniswap v3 position your Safe owns, in any pool: take liquidity out, collect fees, burn it once empty, and convert ${this.volatileOf(liveManage)} back to USDC`]
          : []),
        ...this.limitLines(stored, policy),
        paidToSafe,
      ]
      return this.hold(acc, live, 'activate', batch.calls, summary, { grants: stored, capUsdc: cap.toString(), ...bind })
    }
    // One pool: its label and its token other than USDC, read from the registry ("USDC/cbBTC 0.05%" and "cbBTC" on Base,
    // as these lines always said; "WMON/USDC 0.30%" and "WMON" on Monad, otto/mamoru#61).
    const onePool = policy.buckets.find((b) => b.pools[0])?.pools[0]
    if (!onePool) throw new Error(`${policy.policyId} allocates to no pool`)
    const oneLabel = poolLabel(onePool, this.cfg.registry)
    const oneEntry = entry(onePool, this.cfg.registry)
    const volatile = oneEntry.token0 === 'USDC' ? oneEntry.token1! : oneEntry.token0!
    const summary = [
      `${r.deployed ? 'Use' : 'Create'} your Safe ${live.safe} on ${this.chainName()}`,
      ...reserveLine,
      r.usdc > 0n
        ? `Let Mamoru's engine allocate your ${fmtUsdc(invested)} USDC into Uniswap v3 ${oneLabel}`
        : `Let Mamoru's engine allocate your deposit (up to ${fmtUsdc(cap)} USDC) into Uniswap v3 ${oneLabel} as soon as it arrives`,
      `Engine key ${sessionKey} may swap USDC->${volatile} (max ${fmtUsdc(caps.usdcSwapPerCall ?? 0n)} per swap) and mint that pool`,
      ...(liveManage.length
        ? [`It may also act on any Uniswap v3 position your Safe owns, in any pool: take liquidity out, collect fees, burn it once empty, and convert ${volatile} back to USDC`]
        : []),
      paidToSafe,
    ]
    return this.hold(acc, live, 'activate', batch.calls, summary, { grants: stored, capUsdc: cap.toString(), ...bind })
  }

  /**
   * otto/mamoru#15: the Safe's own gas reserve, bought in the activation batch (self-reserve.ts), or null when this
   * start keeps the relayer's top-up. Quoted at the prepare block on the WETH/USDC pools a withdrawal to ETH uses (best
   * rate wins), priced at that pool's TWAP, and confirmed by a quote of the exact amount.
   */
  private async selfReserve(safe: Address, r: SafeRead): Promise<{ reserve: LiveGasReserve; route: string } | null> {
    // otto/mamoru#61: the reserve swap is priced and routed in WETH on Base's pools. Off Base the relayer tops the Safe up.
    if (this.offBase()) return null
    const target = this.cfg.policy.gasReserveWei + TOP_UP_MARGIN_WEI
    let probe: { receive: LiveReceive; quoted: bigint; route: string; pool: string } | null = null
    // The swap's time: read only when one could be planned (ETH short, USDC in the Safe).
    let timestamp = 0n
    if (r.eth < target && r.usdc > 0n) {
      try {
        ;({ timestamp } = await this.client.getBlock({ blockNumber: r.block }))
      } catch (e) {
        logErr(`[activate] ${safe} no time for block ${r.block}, gas reserve not bought in the batch:`, e)
        return null
      }
      const wall = BigInt(Math.floor(Date.now() / 1000))
      if (headTooOld(timestamp, wall)) {
        console.log(`[activate] ${safe} gas reserve not bought in the batch: STALE_HEAD (block ${r.block} is ${wall - timestamp} s behind the host clock)`)
        return null
      }
      try {
        probe = await this.receiveQuote('ETH', SELF_RESERVE_PROBE_USDC, r.block, this.cfg.policy.execution.slippageBps)
      } catch (e) {
        logErr(`[activate] ${safe} no USDC -> ETH quote for the gas reserve:`, e)
      }
    }
    // The pool the spot quote chose, read for its TWAP: no answer (window not covered, provider down) means no swap.
    let fairCost: bigint | null = null
    if (probe) {
      try {
        const tick = await twapTickAt(this.client, address(probe.pool, this.cfg.registry), SELF_RESERVE_TWAP_SECONDS, r.block)
        fairCost = usdcForWeiAtTick(target - r.eth, tick, entry(probe.pool, this.cfg.registry).token0 === 'WETH')
      } catch (e) {
        logErr(`[activate] ${safe} no TWAP for the gas reserve swap:`, e)
      }
    }
    const fee = probe?.receive.fee ?? 0
    const plan = selfReservePlan({ usdc: r.usdc, eth: r.eth, target, probeOut: probe?.quoted ?? null, fairCost, feeBps: BigInt(fee / 100) })
    if ('skip' in plan) {
      if (plan.skip !== 'FUNDED') console.log(`[activate] ${safe} gas reserve not bought in the batch: ${plan.skip}${fairCost !== null ? ` (TWAP cost ${fairCost} USDC units)` : ''}`)
      return null
    }
    try {
      const quoted = await this.v3.quoteExactInputSingle(this.client, { tokenIn: address('USDC', this.cfg.registry), tokenOut: address('WETH', this.cfg.registry), fee, amountIn: plan.amountIn, blockNumber: r.block })
      if (!selfReserveConfirmed(plan.minOut, quoted)) {
        console.log(`[activate] ${safe} gas reserve not bought in the batch: QUOTE_SHORT (${plan.amountIn} USDC -> ${quoted} wei, need ${plan.minOut})`)
        return null
      }
    } catch (e) {
      logErr(`[activate] ${safe} no quote for the gas reserve swap:`, e)
      return null
    }
    return { reserve: { fee, amountIn: plan.amountIn, amountOutMinimum: plan.minOut, deadline: timestamp + SELF_RESERVE_DEADLINE_SECONDS }, route: probe!.route }
  }

  /** Planned under the account lock: an in-flight engine op (reduce, re-range) lands first, so the plan sees its liquidity. */
  async prepareTransfer(ctx: AccountContext, req: TransferRequest): Promise<TransferPlan> {
    await this.settleForOwner(ctx.accountKey)
    return this.lock(ctx.accountKey).run(() => this.planTransfer(ctx, req))
  }

  private async planTransfer(ctx: AccountContext, req: TransferRequest): Promise<TransferPlan> {
    this.assertLive()
    const { acc, live } = this.account(ctx, { readOnly: true })
    if (!req || typeof req.to !== 'string' || !isAddress(req.to)) throw new HttpError(400, 'BAD_REQUEST', 'to must be an address')
    let amount: bigint
    try {
      amount = BigInt(req.amountUsdc)
    } catch {
      throw new HttpError(400, 'BAD_REQUEST', 'amountUsdc must be an integer string')
    }
    if (amount <= 0n) throw new HttpError(400, 'BAD_REQUEST', 'amountUsdc must be positive')
    // otto/mamoru#202 (withdraw_tiers): 'savings' pays from the Safe's USDC and its vaults only, never an unwind; absent or
    // 'all' is the plan as it always was. It only narrows what the batch may hold: it never adds a call.
    if (req.tier !== undefined && req.tier !== 'savings' && req.tier !== 'all') throw new HttpError(400, 'BAD_REQUEST', "tier must be 'savings' or 'all'")
    const savingsOnly = req.tier === 'savings'
    const asset: WithdrawAsset = req.asset ?? 'USDC'
    const avail = WITHDRAW_ASSETS.find((a) => a.asset === asset)
    if (!avail) throw new HttpError(400, 'BAD_REQUEST', 'asset must be USDC, EURC, ETH or JPYC')
    if (!avail.available) throw new HttpError(409, 'ASSET_UNAVAILABLE', avail.reason ?? `${asset} is not available`)
    // otto/mamoru#61: payouts in another asset route through Base's pools; off Base a withdrawal pays USDC only.
    if (asset !== 'USDC' && this.offBase()) throw new HttpError(409, 'ASSET_UNAVAILABLE', `${asset} payouts are not available on ${this.chainName()}: withdraw USDC`)
    const payoutCap = PAYOUT_CAP_USDC[asset]
    if (payoutCap !== undefined && amount > payoutCap) throw new HttpError(409, 'CAP_EXCEEDED', `${ASSET_LABEL[asset] ?? asset} payouts are capped at ${fmtUsdc(payoutCap)} USD each`)
    const to = getAddress(req.to)
    if (to.toLowerCase() === live.safe.toLowerCase()) throw new HttpError(400, 'BAD_REQUEST', 'recipient is the Safe itself')
    // An undeployed Safe can still pay out: the relayer deploys it right before the owner transfer (executeOwner).
    const r = await this.readOf(acc, live.safe)
    if (!r.deployed && r.usdc < MIN_DEPLOY_USDC) throw belowDeployMinimum(r.usdc, this.chainName())
    const slip = this.policyOf(acc).execution.slippageBps
    // otto/mamoru#371: Mamoru's yield fee, for an account in the `yield_fee` scope: paid to the relayer in this same
    // batch, on top of the amount. When the Safe cannot free both, the fee comes out of the amount, and the owner is
    // told what they receive; a withdrawal no larger than the fee pays no fee (it is owed on the next one).
    // otto/mamoru#391: the home charges the fee its remote Safes owe too (their money comes home to be withdrawn here); a
    // remote chain charges none, so nothing is charged twice.
    const owed = this.inScope(acc, 'yield_fee') && this.cfg.chainId !== BRIDGE_MONAD_CHAIN_ID ? yieldFee(acc.ops, YIELD_FEE_BPS, YIELD_FEE_FROM, await this.remoteFeeBase(acc), this.store.state.vaultFeeFrom ? { from: this.store.state.vaultFeeFrom, now: (r.vaults ?? []).map((v) => ({ name: v.name, shares: v.shares, assets: v.assets })), onSkip: (vault, why) => this.noteVaultFeeSkip(acc.accountKey, vault, why) } : undefined) : null
    let fee = owed?.owedUsdc ?? 0n
    let pay = amount
    // otto/mamoru#618: null for every policy that holds no token, and then nothing below changes.
    const held = await this.heldOf(acc, live.safe, r)
    const planFor = async (total: bigint) => {
      let reduce: { pos: PoolPosition; bps: number; lp: LivePosition }[] = []
      let swaps: QuotedSwap[] = []
      // Spec 020 HB-14: the held side gives its part first, `due` and then a sale; HB-15: the savings path sells none.
      const split = held?.split ? splitWithdrawal({ total, ...held.split }) : undefined
      if (held && split && split.sell > 0n && !savingsOnly) {
        // All of it when all of it brings a little less than its part: the other side covers the rest.
        const { sale, all } = await this.saleOf(acc, held, split.sell, r.block, slip)
        if (sale ?? all) swaps = [(sale ?? all)!]
      }
      const sold = swaps.reduce((s, x) => s + x.amountOutMinimum, 0n)
      const holdOut = split && { due: split.due.toString(), ...(split.fresh > 0n ? { fresh: split.fresh.toString(), through: Number(r.block) } : {}) }
      // otto/mamoru#210: the stables bucket's vaults pay first (no swap, no price risk); positions only for what they cannot.
      let vaultExits: VaultExit[] = []
      let fromVaults = 0n
      if (r.usdc + sold < total && r.vaults?.length) {
        vaultExits = planVaultExit(r.vaults, total - r.usdc - sold, this.bucketVaults(acc)).exits
        fromVaults = vaultExits.reduce((s, x) => s + x.assets, 0n)
      }
      if (r.usdc + sold + fromVaults < total) {
        // otto/mamoru#202: the savings path never unwinds a position. Refused with what savings can pay now; with a fee
        // that does not fit, the retry below takes the fee out of the amount, as for any withdrawal.
        if (savingsOnly) throw new HttpError(409, 'SAVINGS_SHORT', `savings can pay about ${fmtUsdc(r.usdc + fromVaults)} USDC right now, less than ${fmtUsdc(total)}; nothing is unwound on this path`)
        // HB-15: the held token covers what is missing, and no more of it than that; positions only for what it cannot.
        const { sale, all } = held ? await this.saleOf(acc, held, total - r.usdc - fromVaults, r.block, slip) : { sale: null, all: null }
        if (sale) swaps = [sale]
        else {
          const plan = await this.reducePlan(acc, live.safe, { ...r, usdc: r.usdc + fromVaults }, total, slip, all?.amountOutMinimum)
          reduce = plan.reduce
          swaps = plan.swaps
        }
      }
      return { reduce, swaps, vaultExits, holdOut }
    }
    let planned: Awaited<ReturnType<typeof planFor>>
    try {
      planned = await planFor(amount + fee)
    } catch (e) {
      // Whatever refused amount + fee, the withdrawal plans exactly as it did without a fee; its refusal, if any, is the answer.
      if (fee === 0n || !(e instanceof HttpError)) throw e
      planned = await planFor(amount)
      if (amount > fee) pay = amount - fee
      else fee = 0n
    }
    const { reduce, swaps, vaultExits, holdOut } = planned
    // otto/mamoru#413 (spec 012 SAV-R5): what this withdrawal takes from the savings books, savings first (pending, then
    // savings shares at this read's vault rate). Where the Safe pays from is unchanged; only the shares' tag moves. Stored
    // on the op and applied when it confirms (savings.ts), never above what the books hold then.
    const savingsOut = this.savingsOutFor(acc, r, pay + fee)
    const out = asset === 'USDC' ? undefined : await this.receiveQuote(asset, pay, r.block, slip)
    const deadline = (await this.client.getBlock()).timestamp + 1800n
    const calls = [
      ...vaultExitCalls(live.safe, vaultExits, this.cfg.registry),
      ...closeCalls(live.safe, reduce.map((x) => x.lp), deadline, false, this.cfg.registry),
      ...swapBackCalls(live.safe, swaps, this.cfg.registry),
      ...transferBatch({ account: live.safe, to, amountUsdc: pay, reduce: [], deadline, receive: out?.receive, registry: this.cfg.registry }),
      ...(fee > 0n ? [{ to: address('USDC', this.cfg.registry), value: 0n, data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [this.relayer.address as Address, fee] }) }] : []),
    ]
    const probe = out ? balanceProbe(asset, to, this.cfg.registry) : undefined
    const sim = await this.checkFromSafe(live.safe, calls, r.block, probe)
    if (out && probe) {
      const delta = probe.decode(sim.after!) - probe.decode(sim.before!)
      if (delta < out.receive.amountOutMinimum) throw new HttpError(409, 'SIMULATION_FAILED', `the recipient would receive ${delta} ${asset} units, less than the minimum ${out.receive.amountOutMinimum}`)
    }
    const short = `${to.slice(0, 6)}…${to.slice(-4)}`
    const summary = [
      ...(r.deployed ? [] : [`Create your Safe ${live.safe} on ${this.chainName()}`]),
      ...vaultExits.map((x) => `Take ${fmtUsdc(x.assets)} USDC out of ${vaultLabel(x.vault, this.cfg.registry)}${x.all ? ' (all of it)' : ''}`),
      ...reduce.map((x) => `Withdraw ${(x.bps / 100).toFixed(2)}% of position #${x.pos.tokenId} (${poolLabel(x.pos.pool, this.cfg.registry)})`),
      ...swaps.map((sw) => (sw.token === held?.token ? `Sell ${fmtUnits(sw.amountIn, entry(sw.token, this.cfg.registry).decimals!)} ${sw.token} for at least ${fmtUsdc(sw.amountOutMinimum)} USDC` : `Swap ${sw.amountIn} ${sw.token} units to at least ${fmtUsdc(sw.amountOutMinimum)} USDC`)),
      ...(out
        ? [
            `Swap ${fmtUsdc(pay)} USDC from your Safe on ${out.route}`,
            `Receive at least ${fmtUnits(out.receive.amountOutMinimum, out.decimals)} ${ASSET_LABEL[asset] ?? asset} at ${short} (${to})`,
          ]
        : [`Send ${fmtUsdc(pay)} USDC from your Safe to ${to}`]),
      ...(fee > 0n
        ? [
            `Pay Mamoru's fee: ${fmtUsdc(fee)} USDC to Mamoru's relayer ${this.relayer.address}, ${Number(YIELD_FEE_BPS) / 100}% of the ${fmtUsdc(owed!.collectedUsdc + owed!.vaultGrowthUsdc)} USDC your positions earned${owed!.vaultGrowthUsdc > 0n ? ` (${fmtUsdc(owed!.vaultGrowthUsdc)} USDC of it vault growth)` : ''} since ${YIELD_FEE_FROM.slice(0, 10)}${owed!.chargedUsdc > 0n ? `, less ${fmtUsdc(owed!.chargedUsdc)} USDC already paid` : ''}`,
            ...(pay < amount ? [`The fee comes out of this withdrawal: your Safe cannot free ${fmtUsdc(amount + fee)} USDC, so ${fmtUsdc(pay)} USDC is sent`] : []),
          ]
        : []),
    ]
    // otto/mamoru#155: a swap under its pool's TWAP is never refused. The plan (and the minimums the owner signs) stay
    // what they are without it; prepare adds the warning, and submit runs only with it accepted.
    const div = await this.divergenceOf(acc, r, slip, swaps, out ? { ...out, amountIn: pay } : undefined)
    const ownerTx = await this.hold(acc, live, 'transfer', calls, summary, { ...(held ? { held: held.seen } : {}), meta: { amountUsdc: pay.toString(), ...(asset === 'USDC' ? {} : { asset }), to, ...(fee > 0n ? { feeUsdc: fee.toString(), ...(owed && owed.owedVaultUsdc > 0n ? { feeVaultUsdc: (owed.owedVaultUsdc < fee ? owed.owedVaultUsdc : fee).toString() } : {}) } : {}), ...(savingsOut ? { savingsOut } : {}), ...(holdOut ? { holdOut } : {}), ...(vaultExits.length ? { vaultOut: vaultExits.map((x) => ({ vault: x.vault, amountUsdc: x.assets.toString() })) } : {}), ...(req.tier ? tierMeta(req.tier, reduce, swaps) : {}) }, ...(div ? { divergence: div.warning, accepted: div.accepted } : {}) })
    return {
      ...(div ? { divergence: div.warning } : {}),
      ...(fee > 0n ? { fee: { feeUsdc: fee.toString(), requestedUsdc: amount.toString(), sentUsdc: pay.toString() } } : {}),
      reduce: reduce.map((x) => ({ tokenId: x.pos.tokenId.toString(), liquidityBps: x.bps })),
      ...(held ? { held: swaps.filter((sw) => sw.token === held.token).map((sw) => ({ token: sw.token, amount: sw.amountIn.toString(), minimumUsdc: sw.amountOutMinimum.toString() })) } : {}),
      ...(out
        ? { receive: { asset, quoted: out.quoted.toString(), minimum: out.receive.amountOutMinimum.toString(), decimals: out.decimals, route: out.route } }
        : { receive: { asset, quoted: pay.toString(), minimum: pay.toString(), decimals: 6, route: 'Direct USDC transfer' } }),
      ownerTx,
    }
  }

  /** GET withdraw-assets: what a withdraw can pay out in, with the reason when it cannot. */
  async withdrawAssets(): Promise<{ assets: { asset: WithdrawAsset; available: boolean; reason?: string }[] }> {
    const block = await this.client.getBlockNumber()
    const assets = await Promise.all(
      WITHDRAW_ASSETS.map(async (a) => {
        if (!a.available || a.asset === 'USDC') return a
        if (this.offBase()) return { asset: a.asset, available: false, reason: `Not available on ${this.chainName()}: withdraw USDC` }
        try {
          await this.receiveQuote(a.asset, 1_000_000n, block, this.cfg.policy.execution.slippageBps)
          return a
        } catch (e) {
          // otto/mamoru#140 (part1 #7): the caught exception can be a raw RPC/viem error (an HttpRequestError's
          // message carries the full provider URL, key included); never interpolate it into a client-facing reason.
          logErr(`[withdraw-assets] ${a.asset} quote unavailable:`, e)
          return { asset: a.asset, available: false, reason: `No Uniswap quote for ${a.asset} right now; try again shortly` }
        }
      }),
    )
    return { assets }
  }

  /** QuoterV2 at the prepare block over every registered pool for the asset; the best output wins. */
  private async receiveQuote(asset: WithdrawAsset, amountIn: bigint, blockNumber: bigint, slip: number): Promise<{ receive: LiveReceive; quoted: bigint; decimals: number; route: string; pool: string; tokenOut: string }> {
    const routes = RECEIVE_ROUTES[asset as ReceiveAsset]
    if (!routes) throw new HttpError(409, 'ASSET_UNAVAILABLE', `${asset} is not available`)
    let best: { pool: string; fee: number; out: bigint } | undefined
    for (const pool of routes.pools) {
      const fee = entry(pool, this.cfg.registry).fee!
      try {
        const out = await this.v3.quoteExactInputSingle(this.client, { tokenIn: address('USDC', this.cfg.registry), tokenOut: address(routes.tokenOut, this.cfg.registry), fee, amountIn, blockNumber })
        if (!best || out > best.out) best = { pool, fee, out }
      } catch {
        // an empty or broken pool only drops out of the route set
      }
    }
    if (!best) throw new HttpError(503, 'QUOTE_UNAVAILABLE', `no Uniswap v3 quote for USDC -> ${asset}`)
    const pair = `USDC/${routes.tokenOut}`
    const route = `Uniswap v3 ${pair} ${(best.fee / 10_000).toFixed(2)}%${asset === 'ETH' ? ' + unwrap' : ''}`
    return { receive: { asset: routes.receive, fee: best.fee, amountOutMinimum: minOut(best.out, slip) }, quoted: best.out, decimals: entry(routes.tokenOut, this.cfg.registry).decimals!, route, pool: best.pool, tokenOut: routes.tokenOut }
  }

  /**
   * otto/mamoru#155: every swap of a withdrawal (each swap back to USDC, and the payout) judged against its pool's TWAP
   * at the prepare block. A diverging one becomes a leg of the warning, at the minimum the batch already carries. A
   * pool whose TWAP cannot be read is judged as before this check (no warning), and logged.
   */
  private async divergenceOf(
    acc: AccountState,
    r: SafeRead,
    slip: number,
    swaps: QuotedSwap[],
    payout: { pool: string; tokenOut: string; amountIn: bigint; quoted: bigint; decimals: number; receive: LiveReceive } | undefined,
  ): Promise<{ warning: PriceDivergenceWarning; accepted: AcceptedSwap[] } | undefined> {
    const policy = this.policyOf(acc)
    const legs: { leg: PriceDivergenceLeg; usdcIn?: bigint }[] = []
    const accepted: AcceptedSwap[] = []
    const judge = async (pool: string, tokenIn: string, amountIn: bigint, quote: bigint, minimum: bigint) => {
      const e = entry(pool, this.cfg.registry)
      let twapTick: number
      try {
        twapTick = await twapTickAt(this.client, address(pool, this.cfg.registry), policy.execution.twapWindowSeconds, r.block)
      } catch (err) {
        logErr(`[owner] ${acc.accountKey} withdrawal: ${poolLabel(pool, this.cfg.registry)} TWAP unreadable, priced without the divergence check:`, err)
        return null
      }
      const j = judgeSwap({ amountIn, fee: e.fee!, tokenInIsToken0: e.token0 === tokenIn, twapTick, spotTick: r.prices[pool]?.tick, quote, minimum, maxTwapDeviationTicks: policy.execution.maxTwapDeviationTicks, slippageBps: slip })
      return j.divergent ? j.fair : null
    }
    for (const sw of swaps) {
      const fair = await judge(sw.pool, sw.token, sw.amountIn, sw.quoted, sw.amountOutMinimum)
      if (fair === null) continue
      legs.push({ leg: divergenceLeg({ kind: 'swap-back', token: 'USDC', sellToken: sw.token, decimals: 6, fair, quote: sw.quoted, minimum: sw.amountOutMinimum }) })
      accepted.push({ pool: sw.pool, tokenIn: sw.token, tokenOut: 'USDC', fee: entry(sw.pool, this.cfg.registry).fee!, amountIn: sw.amountIn, minimum: sw.amountOutMinimum })
    }
    if (payout) {
      const fair = await judge(payout.pool, 'USDC', payout.amountIn, payout.quoted, payout.receive.amountOutMinimum)
      if (fair !== null) {
        legs.push({ leg: divergenceLeg({ kind: 'payout', token: payout.receive.asset, decimals: payout.decimals, fair, quote: payout.quoted, minimum: payout.receive.amountOutMinimum }), usdcIn: payout.amountIn })
        accepted.push({ pool: payout.pool, tokenIn: 'USDC', tokenOut: payout.tokenOut, fee: payout.receive.fee, amountIn: payout.amountIn, minimum: payout.receive.amountOutMinimum })
      }
    }
    const warning = divergenceWarning(legs)
    if (!warning) return undefined
    console.log(`[owner] ${acc.accountKey} withdrawal under the TWAP: ${warning.legs.map((l) => `${l.kind} ${l.sellToken ?? 'USDC'}->${l.token} fair ${l.fairAmount} min ${l.minAmount} (${l.shortfallBps} bps)`).join('; ')}, quote ${warning.quoteId}`)
    return { warning, accepted }
  }

  /**
   * Withdraw: reduce the stables bucket first, then BTC, then risk (policy bucket order), only as far as needed,
   * plus swaps of what the reduce frees back to USDC; sized from a simulated decrease+collect at the prepare block.
   */
  private async reducePlan(acc: AccountState, safe: Address, r: SafeRead, amount: bigint, slip: number, idle = 0n): Promise<{ reduce: { pos: PoolPosition; bps: number; lp: LivePosition }[]; swaps: QuotedSwap[] }> {
    // A position can be worth collecting at 0 current liquidity if a past decrease left tokensOwed uncollected.
    // otto/mamoru#140 (part2 #4): only the positions Mamoru admitted, never dust or ones sent to the Safe unasked.
    const open = this.sizingPositions(acc, r).filter((p) => p.liquidity > 0n || p.tokensOwed0 > 0n || p.tokensOwed1 > 0n)
    const value = open.reduce((s, p) => s + positionUsdc(p, r.prices[p.pool]!.sqrtPriceX96, this.cfg.registry), 0n)
    // `idle`: what a token held on purpose brings when all of it is sold (otto/mamoru#618), so positions pay only the rest.
    const need = amount - r.usdc - idle
    // otto/mamoru#140 (part1 #4): no open position is not "nothing to withdraw" — idle non-USDC tokens (left by an
    // enter_swap, a close_position, or a failed enter_mint) still swap back below. The loop's own check a few lines
    // down (`target >= value`) is the real "nothing left to free" answer, reached only after that swap is tried.
    const keep = BigInt(10_000 - slip)
    const order = this.bucketPools(acc)
    let margin = 103n
    for (;;) {
      const target = (need * margin) / 100n
      const plan = planReduce(open, r.prices, target > value ? value : target, order, this.cfg.registry)
      const reduce = plan.map(({ pos, bps }) => {
        const liquidity = (pos.liquidity * BigInt(bps)) / 10_000n
        const a = amountsForLiquidity(r.prices[pos.pool]!.sqrtPriceX96, pos.tickLower, pos.tickUpper, liquidity)
        return { pos, bps, lp: { tokenId: pos.tokenId, liquidity, amount0Min: (a.amount0 * keep) / 10_000n, amount1Min: (a.amount1 * keep) / 10_000n } }
      })
      const got = await this.simulateCollect(safe, reduce.map((x) => ({ lp: x.lp, pos: x.pos })), r.block)
      // Idle volatile tokens (left by an engine reduce or re-range) swap back with what the reduce frees.
      for (const [token, raw] of Object.entries(r.tokens)) if (token !== 'USDC' && raw > 0n) got[token] = (got[token] ?? 0n) + raw
      const swaps = await this.swapQuotes(acc, got, r.block, slip)
      const freed = (got.USDC ?? 0n) + swaps.reduce((s, x) => s + x.amountOutMinimum, 0n)
      if (r.usdc + freed >= amount) return { reduce, swaps }
      if (target >= value) {
        // otto/mamoru#210: savings a vault holds but cannot pay right now (its markets lent out) are said apart.
        const locked = (r.vaults ?? []).reduce((s, v) => s + (v.assets > v.maxWithdraw ? v.assets - v.maxWithdraw : 0n), 0n)
        const wait = locked > 0n ? `; ${fmtUsdc(locked)} USDC more sits in a lending vault that cannot pay it out right now, try again later` : ''
        throw new HttpError(409, 'INSUFFICIENT_FUNDS', `the Safe can free about ${fmtUsdc(r.usdc + freed)} USDC, less than ${fmtUsdc(amount)}${wait}`)
      }
      margin = (margin * 120n) / 100n
    }
  }

  /**
   * otto/mamoru#618 (spec 020 HB-14, HB-15): the token the account's policy holds, as a withdrawal at read `r` takes from it.
   * `split`: the book is open and believed, so the held side gives its part. Without it (nothing fixed yet, `100% vault`, a
   * book in doubt) the token pays only what USDC and vaults cannot. Null: a policy that holds none. Refused while another
   * operation of the account is not settled. Runs under the account lock.
   */
  private async heldOf(acc: AccountState, safe: Address, r: SafeRead): Promise<{ token: string; raw: bigint; split?: { held: bigint; rest: bigint; due: bigint; fresh: bigint; partial?: boolean }; seen: HoldSeen } | null> {
    const policy = this.enginePolicyOf(acc)
    const rule = policy.hold
    if (!rule) return null
    this.checkBook(acc)
    const counters = await this.countersOf(acc, r.block)
    if ((await this.signersUnread(acc, counters.safe)) || inTheWay(acc.ops, this.safeOf(acc, counters.safe), Date.now()).length) throw operationSettling()
    const raw = r.tokens[rule.token] ?? 0n
    const after = lastHoldOp(acc.ops)
    const last = { token: rule.token, raw, seen: { mode: 'last' as const, after } }
    if (this.holdMode(acc, counters) === 'last') return last
    // What came in up to this read leaves whole (HB-14). A withdrawal never waits for a log provider: with no answer in time,
    // the USDC on the Safe that is not due is taken for a deposit not counted yet.
    const read = await this.depositsThrough(acc, safe, r.block)
    const open = acc.holdBook!.open!
    const pool = entry(rule.pool, this.cfg.registry)
    const twapTick = await twapTickAt(this.client, pool.address as Address, policy.execution.twapWindowSeconds, r.block).catch((e: unknown) => {
      logErr(`[owner] ${acc.accountKey} withdrawal: ${poolLabel(rule.pool, this.cfg.registry)} TWAP unreadable, nothing prepared:`, e)
      throw new HttpError(503, 'PRICE_UNAVAILABLE', 'the price of the bitcoin in your account could not be read just now: nothing was changed, try again in a minute')
    })
    const value = (name: string, token: string, amount: bigint) => inUsdc(name, token, amount, name === rule.pool ? sqrtRatioAtTick(twapTick) : r.prices[name]!.sqrtPriceX96, this.cfg.registry)
    const paying = r.usdc + (r.vaults ?? []).reduce((s, v) => s + v.assets, 0n)
    const idle = Object.entries(r.tokens).reduce((s, [token, amount]) => {
      const route = token === 'USDC' || token === rule.token || amount === 0n ? undefined : routeOf(token, this.bucketPools(acc), usdcPools(this.cfg.registry), this.cfg.registry)
      return route && r.prices[route] ? s + value(route, token, amount) : s
    }, 0n)
    const placed = this.sizingPositions(acc, r).reduce((s, p) => s + positionUsdc(p, r.prices[p.pool]!.sqrtPriceX96, this.cfg.registry), 0n)
    const rest = paying + idle + placed
    // HB-10: as before a buy, never over its share of the rest (1 % for rounding), and no more than there is to pay it. A
    // vault that did not answer is missing from the rest: that says nothing of the book, nor what part each side is.
    const left = dueOf(open, acc.ops, Number(r.block))
    const most = (rest * BigInt(rule.shareBps) * 101n) / 1_000_000n
    const partial = !!r.vaultsUnread?.length
    if (left > most && !partial) {
      this.doubtHold(acc, `${fmtUsdc(left)} USDC left to buy, over the ${fmtUsdc(most)} the rest of the account allows`)
      return last
    }
    const due = left < paying ? left : paying
    const seen = freshDeposits(open, this.depositsFound(acc), acc.ops, r.block)
    const loose = !read && r.usdc > due ? r.usdc - due : 0n
    return {
      token: rule.token,
      raw,
      split: { held: value(rule.pool, rule.token, raw), rest, due, fresh: loose > seen ? loose : seen, ...(partial ? { partial } : {}) },
      seen: { mode: 'split', after, block: Number(r.block), mark: open.mark, ...(loose > seen ? { unread: true as const } : {}) },
    }
  }

  /**
   * HB-15, HB-17: whether a withdrawal takes the held side's part (`split`) or leaves it for last. The book is compared with
   * the chain here as before a buy, and one that is wrong is in doubt from here on. `100% vault` ends what was due (HB-12).
   */
  private holdMode(acc: AccountState, counters: Counters): HoldSeen['mode'] {
    if (acc.holdBook?.open && this.enginePolicyOf(acc).strategy === 'vault') this.setHoldBook(acc, closeBook(acc.holdBook, this.choiceRow(acc)))
    const book = acc.holdBook
    if (!book?.open || book.doubt) return 'last'
    const unknown = unknownOp(book, acc.ops, counters, Date.now())
    if (unknown) this.doubtHold(acc, `${unknown} is on chain and not in the state file`)
    return unknown ? 'last' : 'split'
  }

  /** The deposits this account's look has, counted by the book or not, final or still arriving. */
  private depositsFound(acc: AccountState): DepositRow[] {
    return [...(acc.deposits ?? []), ...(this.depositLooks.get(acc.accountKey)?.arriving ?? [])]
  }

  /**
   * HB-14: why an owner transaction prepared under a policy that holds a token is not sent, or null: another operation of
   * the account is on its way, the hold step stored one since, or a withdrawal was split on a book that is another now
   * (opened, closed, in doubt, or with less left of `due`, or of the deposits there were when it was prepared, than it
   * takes). A deposit after that changes nothing in it, so nobody's dust can hold a withdrawal back. Runs under the account lock.
   */
  private async holdMoved(acc: AccountState, p: Pick<Prepared, 'kind' | 'held' | 'meta' | 'tx'>): Promise<'HOLD_STALE' | 'OWNER_OP_SETTLING' | null> {
    if (!p.held) return null
    this.checkBook(acc)
    if (inTheWay(acc.ops, this.safeOf(acc, p.tx.nonce.toString()), Date.now()).length) return 'OWNER_OP_SETTLING'
    if (lastHoldOp(acc.ops) !== p.held.after) return 'HOLD_STALE'
    if (p.kind !== 'transfer') return null
    const counters = await this.countersOf(acc).catch((e: unknown) => {
      logErr(`[owner] ${acc.accountKey} the account's operation counters could not be read, nothing sent:`, e)
      throw safeHttpError(503, 'OWNER_CHECK_UNAVAILABLE')
    })
    if (await this.signersUnread(acc, counters.safe)) return 'OWNER_OP_SETTLING'
    if (this.holdMode(acc, counters) !== p.held.mode) return 'HOLD_STALE'
    const out = p.meta?.holdOut
    const open = acc.holdBook?.open
    if (!out || !open) return null
    if (dueOf(open, acc.ops, Number.MAX_SAFE_INTEGER) < BigInt(out.due)) return 'HOLD_STALE'
    const fresh = BigInt(out.fresh ?? '0')
    if (fresh === 0n) return null
    const block = BigInt(p.held.block ?? 0)
    // Prepared with the deposits unread, and they still are: only a count since then can have changed what it takes.
    if (p.held.unread && !this.depositsReadTo(acc, acc.ctx.address as Address, block)) return open.mark === p.held.mark ? null : 'HOLD_STALE'
    return freshDeposits(open, this.depositsFound(acc), acc.ops, block) < fresh ? 'HOLD_STALE' : null
  }

  /**
   * The least of the held token whose sale brings `need` at the minimum the owner signs, or null when all of it does not;
   * `all`: the sale of all of it. A pool pays less per unit the more it is sold, so the part of a quote that pays enough
   * pays enough too: each step only brings the size nearer.
   */
  private async saleOf(acc: AccountState, held: { token: string; raw: bigint }, need: bigint, block: bigint, slip: number): Promise<{ sale: QuotedSwap | null; all: QuotedSwap | null }> {
    // swapQuotes leaves one unit behind.
    const quote = async (amountIn: bigint) => (await this.swapQuotes(acc, { [held.token]: amountIn < held.raw ? amountIn + 1n : held.raw }, block, slip))[0] ?? null
    const all = held.raw > 0n ? await quote(held.raw) : null
    if (!all || all.amountOutMinimum < need) return { sale: null, all }
    let sale = all
    for (let i = 0; i < SALE_STEPS; i++) {
      // Ten units over: what the rounding of a pool can take from a sale of a few.
      const amountIn = (sale.amountIn * need) / sale.amountOutMinimum + 10n
      if (amountIn >= sale.amountIn) break
      const next = await quote(amountIn)
      if (next && next.amountOutMinimum >= need) sale = next
      // HB-15: never all of it because a smaller quote did not come out.
      else if (sale === all) throw new HttpError(503, 'PRICE_UNAVAILABLE', 'the price of the bitcoin in your account could not be read just now: nothing was changed, try again in a minute')
      else break
    }
    return { sale, all }
  }

  /**
   * otto/mamoru#140 (part2 #4): the positions a withdrawal sizes from and funding shows. Anyone can mint or send a
   * position NFT to a Safe; only the ones Mamoru's engine minted on it count (`admittedTokenIds`). An account from
   * before that record (`admittedTokenIds` absent) counts every position worth more than dust. Largest first, at
   * most MAX_SIZING_POSITIONS.
   */
  /** otto/mamoru#212: the positions the cap counts: every admitted one (an account from before the record: every one above dust). */
  private heldPositions(acc: Pick<AccountState, 'admittedTokenIds'>, r: SafeRead): PoolPosition[] {
    const admitted = acc.admittedTokenIds ? new Set(acc.admittedTokenIds) : null
    return r.positions.filter((p) => (admitted ? admitted.has(p.tokenId.toString()) : positionUsdc(p, r.prices[p.pool]!.sqrtPriceX96, this.cfg.registry) >= POSITION_DUST_USDC))
  }

  private sizingPositions(acc: Pick<AccountState, 'admittedTokenIds'>, r: SafeRead): PoolPosition[] {
    const admitted = acc.admittedTokenIds ? new Set(acc.admittedTokenIds) : null
    return r.positions
      .filter((p) => (admitted ? admitted.has(p.tokenId.toString()) : positionUsdc(p, r.prices[p.pool]!.sqrtPriceX96, this.cfg.registry) >= POSITION_DUST_USDC))
      .map((p) => ({ p, v: positionUsdc(p, r.prices[p.pool]!.sqrtPriceX96, this.cfg.registry) }))
      .sort((a, b) => (a.v === b.v ? 0 : a.v > b.v ? -1 : 1))
      .slice(0, MAX_SIZING_POSITIONS)
      .map((x) => x.p)
  }

  /** What decreaseLiquidity + collect of these positions returns to the Safe, per token, simulated from the Safe at `block`. */
  private async simulateCollect(safe: Address, lps: { lp: LivePosition; pos: PoolPosition }[], block: bigint): Promise<Record<string, bigint>> {
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 3600)
    const calls: { to: Address; data: Hex; pos?: PoolPosition }[] = lps.flatMap(({ lp: p, pos }) => [
      ...(p.liquidity > 0n ? [this.v3.decreaseLiquidity({ tokenId: p.tokenId, liquidity: p.liquidity, amount0Min: p.amount0Min, amount1Min: p.amount1Min, deadline })] : []),
      { ...this.v3.collect({ account: safe, tokenId: p.tokenId }), pos },
    ])
    const res = await this.simulateFromSafe(safe, calls, block)
    const out: Record<string, bigint> = {}
    res.forEach((x, i) => {
      const pos = calls[i]!.pos
      if (pos && calls[i]!.data.startsWith(COLLECT_SELECTOR)) {
        const [a0, a1] = decodeFunctionResult({ abi: nonfungiblePositionManagerAbi, functionName: 'collect', data: x.returnData })
        out[pos.token0] = (out[pos.token0] ?? 0n) + a0
        out[pos.token1] = (out[pos.token1] ?? 0n) + a1
      }
    })
    return out
  }

  /**
   * Quotes every non-USDC amount back to USDC on its route; amounts too small to quote a positive minimum stay in the
   * Safe. Each swap keeps its quote (`quoted`) for the withdrawal's price divergence check (otto/mamoru#155).
   */
  private async swapQuotes(acc: AccountState, amounts: Record<string, bigint>, blockNumber: bigint, slip: number): Promise<QuotedSwap[]> {
    const out: QuotedSwap[] = []
    for (const [token, raw] of Object.entries(amounts)) {
      if (token === 'USDC') continue
      // one unit less: collect rounding can leave the Safe a unit short of the simulated amount
      const amountIn = raw > 1n ? raw - 1n : 0n
      if (amountIn <= 0n) continue
      const pool = routeOf(token, this.bucketPools(acc), usdcPools(this.cfg.registry), this.cfg.registry)
      if (!pool) continue
      const q = await this.v3.quoteExactInputSingle(this.client, { tokenIn: address(token, this.cfg.registry), tokenOut: address('USDC', this.cfg.registry), fee: entry(pool, this.cfg.registry).fee!, amountIn, blockNumber }).catch(() => 0n)
      if (q <= 1n) continue
      const amountOutMinimum = minOut(q, slip)
      if (amountOutMinimum > 0n) out.push({ token, pool, amountIn, amountOutMinimum, quoted: q })
    }
    return out
  }

  /**
   * Every call of the owner batch, in order, from the Safe (what MultiSendCallOnly does under delegatecall), with
   * eth_simulateV1 at `block`. Refuses before the owner is asked to sign if any call reverts.
   */
  private async simulateFromSafe(safe: Address, calls: { to: Address; data: Hex }[], block: bigint): Promise<SimCallResult[]>
  private async simulateFromSafe(safe: Address, calls: { to: Address; data: Hex }[], block: bigint, probe: Probe | undefined): Promise<SimCallResult[] & { before?: Hex; after?: Hex }>
  private async simulateFromSafe(safe: Address, calls: { to: Address; data: Hex }[], block: bigint, probe?: Probe): Promise<SimCallResult[] & { before?: Hex; after?: Hex }> {
    let res: SimCallResult[] & { before?: Hex; after?: Hex }
    try {
      const batch = calls.map((c) => ({ from: safe, to: c.to, data: c.data }))
      const read = probe ? [{ from: safe, to: probe.to, data: probe.data }] : []
      const all = await this.simulateAsSafe(safe, [...read, ...batch, ...read], calls, block)
      if (probe) {
        const [before, after] = [all[0]!, all[all.length - 1]!]
        if (before.status !== 'success' || after.status !== 'success') throw new Error('recipient balance read failed')
        res = Object.assign(all.slice(1, -1), { before: before.returnData, after: after.returnData })
      } else res = all
    } catch (e) {
      logErr('[owner] simulation unavailable:', e)
      throw safeHttpError(503, 'SIMULATION_UNAVAILABLE')
    }
    const bad = res.findIndex((x) => x.status !== 'success')
    if (bad >= 0) {
      const reason = res[bad]!.error ?? res[bad]!.returnData
      logErr(`[owner] simulation: call ${bad} to ${calls[bad]!.to} (${calls[bad]!.data.slice(0, 10)}) reverts:`, reason)
      // The revert reason itself is chain-decoded data, not an operator-authored string (and could in
      // principle carry something opaque from an unexpected contract): it goes to the journal above
      // (redacted by logErr), never into the client-facing message.
      throw new HttpError(409, 'SIMULATION_FAILED', `call ${bad + 1} of ${calls.length} (${calls[bad]!.data.slice(0, 10)} on ${calls[bad]!.to}) would revert`)
    }
    return res
  }

  /**
   * otto/mamoru#287: `sims` (each sent from the Safe) in one eth_simulateV1 block. Monad refuses a sender with code
   * ("sender not eoa"); only then they run again with the Safe given no code in the simulated block (its balances and
   * storage stay), and only when no call is to the Safe itself, whose own code would have to run. That run is not the
   * Safe's execution, so its verdict must match the owner batch run in the Safe's context (`batchInSafe`): when they
   * disagree, or that run cannot be read, the simulation is unavailable, never a revert the owner is refused on.
   */
  private async simulateAsSafe(safe: Address, sims: SimCall[], calls: readonly { to: Address; data: Hex }[], block: bigint): Promise<SimCallResult[]> {
    try {
      return await simulateCalls(this.client, sims, block)
    } catch (e) {
      if (!senderNotEoa(e)) throw e
    }
    if (sims.some((c) => c.to.toLowerCase() === safe.toLowerCase())) throw new Error('sender not eoa, and a call is to the Safe itself')
    const res = await simulateCalls(this.client, sims, block, { [safe]: { code: '0x' } })
    const inSafe = await this.batchInSafe(safe, calls, block)
    const ok = res.every((x) => x.status === 'success')
    if (inSafe === null || inSafe.success !== ok) throw new Error(`sender not eoa: the Safe's own run ${inSafe === null ? 'is unreadable' : inSafe.success ? 'succeeds' : 'reverts'}, the run without its code ${ok ? 'succeeds' : 'reverts'}`)
    return res
  }

  /**
   * The pre-signing check of an owner batch. When nothing is read from the result (no payout probe), an unavailable
   * simulation does not stop the owner from preparing a withdrawal or a stop: the preflight decides before sending.
   */
  private async checkFromSafe(safe: Address, calls: { to: Address; data: Hex }[], block: bigint, probe: Probe | undefined): Promise<SimCallResult[] & { before?: Hex; after?: Hex }> {
    try {
      return await this.simulateFromSafe(safe, calls, block, probe)
    } catch (e) {
      if (probe || !(e instanceof HttpError) || e.code !== 'SIMULATION_UNAVAILABLE') throw e
      logErr(`[owner] ${safe} prepare: simulation unavailable, prepared without it:`, e)
      return []
    }
  }

  private async swapQuote(amountIn: bigint, blockNumber: bigint, slip: number): Promise<LiveSwap | undefined> {
    if (amountIn <= 0n) return undefined
    const out = await this.v3.quoteExactInputSingle(this.client, { tokenIn: address('cbBTC', this.cfg.registry), tokenOut: address('USDC', this.cfg.registry), fee: 500, amountIn, blockNumber })
    return { amountIn, amountOutMinimum: minOut(out, slip) }
  }

  /**
   * A revoke-only Stop is planned outside the account lock: it never waits behind another prepare or an engine review.
   * It only reads the grants (synchronously) and the Safe nonce; a renewal landing meanwhile leaves grants it did not
   * name, which the stop records as superseded for the next Stop (afterOwner), as any stop does.
   */
  async prepareStop(ctx: AccountContext, opts: { revokeOnly?: boolean } = {}): Promise<OwnerTxToSign> {
    if (opts.revokeOnly) return this.planStop(ctx, opts)
    await this.settleForOwner(ctx.accountKey)
    return this.lock(ctx.accountKey).run(() => this.planStop(ctx, opts))
  }

  /** Every grant enabled on the Safe: the ones the engine uses, the ones a renewal left behind, and those of a renewal whose receipt is not known yet, enabled or not. */
  private stopRevokes(acc: AccountState): Hex[] {
    return [...new Set([...acc.grants.map((g) => g.permissionId), ...(acc.superseded ?? []), ...this.unsettledRenewalGrants(acc), ...this.unsettledActivationGrants(acc)])]
  }

  /**
   * otto/mamoru#163: grants of every activation whose outcome is unresolved. One of its Safe txs may have run unseen
   * (relayed by anyone) or may still run before the stop takes the nonce: a stop revokes them too (a session that is
   * not enabled is removed all the same).
   */
  private unsettledActivationGrants(acc: AccountState): Hex[] {
    // A grant id is unique to the Safe tx that enables it, and a Safe tx runs at most once: one already revoked was
    // enabled by this very op and cannot come back.
    const revoked = new Set(acc.revoked.map((id) => id.toLowerCase()))
    return acc.ops
      .filter((o) => o.opId.startsWith('own-') && o.kind === 'activate' && unresolvedOwner(o))
      .flatMap((o) => ((o as StoredOp).ownerGrants ?? []).map((g) => g.permissionId))
      .filter((id) => !revoked.has(id.toLowerCase()))
  }

  /** The lowest Safe nonce of an activation whose outcome is unresolved, or null (otto/mamoru#163). */
  private unresolvedNonce(acc: AccountState): bigint | null {
    const ns = acc.ops
      .filter((o) => o.opId.startsWith('own-') && o.kind === 'activate' && o.state === 'failed' && o.code === RECEIPT_UNKNOWN && (o as StoredOp).safeNonce !== undefined)
      .map((o) => BigInt((o as StoredOp).safeNonce!))
    return ns.length ? ns.reduce((a, b) => (b < a ? b : a)) : null
  }

  /**
   * otto/mamoru#163: an activation or renewal with no proof it ran. Its Safe nonce still unspent: it can run, `open`.
   * Past it: the Safe's ExecutionSuccess of its Safe tx hash, searched from its first handover to the head, in any
   * transaction (anyone may have relayed it), proves it ran; none means another Safe tx took the nonce: SUPERSEDED when
   * one of this account's own owner ops of that nonce ran, else SAFE_NONCE_MOVED. A read that fails throws: nothing
   * is concluded.
   */
  private async settleByNonce(acc: AccountState, op: StoredOp): Promise<'open' | { close: string; spentBy?: Hex; block?: number } | { hash: Hex; block: number; ok: true }> {
    const v = await this.executionAt(acc, op)
    if (!v) return 'open'
    // Found (by the range search, or in the block that spent the nonce): proof.
    if (v.ran) return { ...v.ran, ok: true }
    if (v.nonce <= BigInt(op.safeNonce!)) {
      // otto/mamoru#15: its reserve swap past its deadline at a final block with the nonce still unspent: it never ran,
      // and never can. Closed, so the owner can approve again; anything short of that proof leaves it open.
      const past = await this.reserveSwapPast(acc, op)
      return past ? { close: RESERVE_SWAP_EXPIRED, block: Number(past) } : 'open'
    }
    const spent = v.spent
    if (!spent) return 'open'
    if (spent.ours) return { close: 'OWNER_TX_FAILED', spentBy: spent.safeTxHash, block: Number(spent.block) }
    const replaced = acc.ops.some((o) => o !== op && o.opId.startsWith('own-') && (o as StoredOp).safeTxHash?.toLowerCase() === spent.safeTxHash.toLowerCase())
    return { close: replaced ? 'SUPERSEDED' : 'SAFE_NONCE_MOVED', spentBy: spent.safeTxHash, block: Number(spent.block) }
  }

  /**
   * otto/mamoru#15: the block that proves an activation's reserve swap can never run, or null. One block B, read by
   * hash, SETTLE_SECONDS of blocks below the head and still canonical (finalAt), whose own timestamp is past the swap's
   * deadline and at which the Safe nonce is still the op's: up to B the SafeTx did not run, and from B on SwapRouter02
   * refuses the swap ("Transaction too old"), and with it the whole execTransaction (safeTxGas 0: GS013). Any read that
   * fails, or a B not past the deadline yet, is null: no conclusion.
   */
  private async reserveSwapPast(acc: AccountState, op: StoredOp): Promise<bigint | null> {
    if (op.kind !== 'activate' || !op.reserveDeadline || op.safeNonce === undefined) return null
    try {
      const head = await this.client.getBlockNumber({ cacheTime: 0 })
      if (head < this.blocks.settle) return null
      const b = await this.client.getBlock({ blockNumber: head - this.blocks.settle })
      if (!b.hash || b.number === null || b.timestamp <= BigInt(op.reserveDeadline)) return null
      if ((await this.nonceAtHash(acc.ctx.address as Address, b.hash)) > BigInt(op.safeNonce)) return null
      return (await this.finalAt(b.number, b.hash)) ? b.number : null
    } catch (e) {
      logErr(`[reconcile] ${acc.accountKey} ${op.opId} reserve swap deadline not checked:`, e)
      return null
    }
  }

  /**
   * otto/mamoru#163: positive evidence of which Safe tx spent this op's Safe nonce N, given a block `upTo` at which the
   * Safe nonce is past N. The block X where it went past N is found by a binary search of the Safe nonce read at block
   * numbers (from before the op's first handover); X's hash is read, and the Safe's logs of X are fetched by that hash
   * (EIP-234: a node without the block errors instead of answering empty). The Safe executions of X in log order
   * (ExecutionSuccess or ExecutionFailure, each spending one nonce) name the one that spent N by its topics[1]. Any read
   * that fails, or an X with no such log where one must be, is null: no conclusion.
   */
  private async spentBy(acc: AccountState, op: StoredOp, upTo: bigint): Promise<SpentBy | null> {
    const safe = acc.ctx.address as Address
    const n = BigInt(op.safeNonce!)
    try {
      const nonceAt = async (b: bigint): Promise<bigint> => {
        if (!(await this.client.getCode({ address: safe, blockNumber: b }))) return 0n
        return (await this.client.readContract({ address: safe, abi: safeAbi, functionName: 'nonce', blockNumber: b })) as bigint
      }
      // From before the op's first handover (the Safe nonce was N or lower then), widened until it is.
      const top = await this.client.getBlock({ blockNumber: upTo })
      const since = BigInt(Math.floor((op.broadcastAt ?? op.sentAt ?? Date.parse(op.updatedAt)) / 1000))
      let back = (top.timestamp > since ? this.spanBlocks(top.timestamp - since) : 0n) + this.toBlocks(SEARCH_SLACK_SECONDS)
      let lo = upTo > back ? upTo - back : 0n
      let loNonce = await nonceAt(lo)
      while (loNonce > n && lo > 0n) {
        back *= 2n
        lo = upTo > back ? upTo - back : 0n
        loNonce = await nonceAt(lo)
      }
      if (loNonce > n) return null
      let hi = upTo
      while (hi - lo > 1n) {
        const mid = (lo + hi) / 2n
        const m = await nonceAt(mid)
        if (m > n) hi = mid
        else {
          lo = mid
          loNonce = m
        }
      }
      // One view, by hash: X's header, the Safe nonce at X and at its parent (X must cross N on that very chain), and
      // X's own logs. Final only once X is SETTLE_SECONDS of blocks deep and still canonical.
      const x = await this.client.getBlock({ blockNumber: hi })
      if (!x.hash || !x.parentHash || x.number === null) return null
      const [atX, atParent] = [await this.nonceAtHash(safe, x.hash), await this.nonceAtHash(safe, x.parentHash)]
      if (!(atX > n && atParent <= n)) {
        console.log(`[reconcile] ${acc.accountKey} ${op.opId} block ${hi} (${x.hash}) does not cross Safe nonce ${n} on its own chain (parent ${atParent}, block ${atX}): no conclusion`)
        return null
      }
      if (!(await this.finalAt(x.number, x.hash))) return null
      const logs = (await this.client.getLogs({ address: safe, blockHash: x.hash } as never)) as unknown as { address: string; topics: Hex[]; logIndex: number | null; transactionHash: Hex | null }[]
      const runs = logs.filter((l) => l.address.toLowerCase() === safe.toLowerCase() && (l.topics[0] === EXECUTION_SUCCESS || l.topics[0] === EXECUTION_FAILURE) && l.topics[1] && l.transactionHash)
      // Ours in X decides by its own log. Log order is not nonce order (a guard can execute another signed Safe tx
      // inside ours, whose log then comes first), so nothing is attributed by position.
      const mine = op.safeTxHash ? runs.find((l) => l.topics[1]!.toLowerCase() === op.safeTxHash!.toLowerCase()) : undefined
      if (mine) return { safeTxHash: mine.topics[1]!, tx: mine.transactionHash!, block: hi, ours: true, success: mine.topics[0] === EXECUTION_SUCCESS }
      // Not ours: another Safe tx spent N only if X holds exactly one Safe execution and the Safe had no guard at X
      // (read at X's hash), so nothing else can have run inside it. Anything else is no conclusion.
      const guard = (await this.client.request({ method: 'eth_getStorageAt', params: [safe, GUARD_STORAGE_SLOT, { blockHash: x.hash }] } as never)) as Hex
      if (runs.length !== 1 || BigInt(guard) !== 0n) {
        console.log(`[reconcile] ${acc.accountKey} ${op.opId} block ${hi} spent Safe nonce ${n} with ${runs.length} Safe execution(s), guard ${BigInt(guard) === 0n ? 'none' : 'set'}: no conclusion`)
        return null
      }
      const run = runs[0]!
      return { safeTxHash: run.topics[1]!, tx: run.transactionHash!, block: hi, ours: false, success: run.topics[0] === EXECUTION_SUCCESS }
    } catch (e) {
      logErr(`[reconcile] ${acc.accountKey} ${op.opId} the block that spent its Safe nonce could not be read:`, e)
      return null
    }
  }

  /**
   * otto/mamoru#163: one view of the chain at a block B (the head, or `pin`). The Safe nonce at B is read first: while
   * it is still the op's own nothing is searched (a relayed execution would have moved it). Past it: a bounded range
   * search (scanFast, from a saved checkpoint) may find the op's ExecutionSuccess quickly, and whatever it does, the
   * block that spent the nonce is read for evidence (spentBy). Null when B or the nonce cannot be read.
   */
  private async executionAt(acc: AccountState, op: StoredOp, pin?: { number: bigint; hash: Hex }): Promise<{ block: bigint; nonce: bigint; ran: { hash: Hex; block: number } | null; spent: SpentBy | null } | null> {
    const safe = acc.ctx.address as Address
    const n = BigInt(op.safeNonce!)
    let block: bigint
    let nonce: bigint
    try {
      if (pin) block = pin.number
      else {
        const b = await this.client.getBlock()
        if (b.number === null) return null
        block = b.number
      }
      if (!(await this.client.getCode({ address: safe, blockNumber: block }))) return { block, nonce: 0n, ran: null, spent: null }
      nonce = (await this.client.readContract({ address: safe, abi: safeAbi, functionName: 'nonce', blockNumber: block })) as bigint
    } catch (e) {
      logErr(`[reconcile] ${acc.accountKey} ${op.opId} Safe nonce unreadable, no conclusion:`, e)
      return null
    }
    if (nonce <= n) return { block, nonce, ran: null, spent: null }
    try {
      const fast = await this.scanFast(acc, op, block)
      if (fast) return { block, nonce, ran: fast, spent: null }
    } catch (e) {
      // The fast path never holds up the evidence below.
      logErr(`[reconcile] ${acc.accountKey} ${op.opId} range search failed, reading the spending block instead:`, e)
    }
    const spent = await this.spentBy(acc, op, block)
    if (spent?.ours && spent.success) return { block, nonce, ran: { hash: spent.tx, block: Number(spent.block) }, spent }
    return { block, nonce, ran: null, spent }
  }

  /**
   * otto/mamoru#163: the op's ExecutionSuccess (topics[1], any transaction) in a range search, bounded: from the op's
   * saved checkpoint (or before its first handover) on, at most SCAN_PAGES_PER_PASS pages of OWNER_LOG_PAGE_BLOCKS
   * per pass, the checkpoint advancing as pages answer. Only a hit counts: an empty page proves nothing.
   * otto/mamoru#528: everything up to the finalized block is the first of those pages, in one request.
   */
  private async scanFast(acc: AccountState, op: StoredOp, upTo: bigint): Promise<{ hash: Hex; block: number } | null> {
    const own = op.safeTxHash
    if (!own) return null
    const safe = acc.ctx.address as Address
    let from = op.scannedTo !== undefined ? BigInt(op.scannedTo) + 1n : await this.firstSendBlock(op, upTo)
    // otto/mamoru#528: the part at or below the finalized block is one request (HyperSync behind the proxy), whatever
    // its length; above it, pages as before. A finalized block that cannot be read throws (executionAt reads the
    // spending block instead): no pages in its place.
    const fin = from <= upTo ? await this.finalizedBlock() : upTo
    try {
      for (let i = 0; i < SCAN_PAGES_PER_PASS && from <= upTo; i++) {
        const pageEnd = from + OWNER_LOG_PAGE_BLOCKS - 1n < upTo ? from + OWNER_LOG_PAGE_BLOCKS - 1n : upTo
        const to = from <= fin ? (fin < upTo ? fin : upTo) : pageEnd
        const page = (await this.client.getLogs({ address: safe, event: EXECUTION_SUCCESS_EVENT, args: { txHash: own }, fromBlock: from, toBlock: to } as never)) as unknown as { address: string; topics: Hex[]; transactionHash: Hex | null; blockNumber: bigint | null }[]
        const hit = (page as { topics: Hex[]; transactionHash: Hex | null; blockNumber: bigint | null; blockHash?: Hex | null }[]).find((l) => l.transactionHash && l.topics[0] === EXECUTION_SUCCESS && l.topics[1]?.toLowerCase() === own.toLowerCase())
        // A hit counts only on the canonical chain, deep enough, with the Safe nonce past N at that very block.
        if (hit && hit.blockHash && hit.blockNumber !== null && (await this.finalAt(hit.blockNumber, hit.blockHash)) && (await this.nonceAtHash(safe, hit.blockHash)) > BigInt(op.safeNonce!)) {
          return { hash: hit.transactionHash!, block: Number(hit.blockNumber) }
        }
        if (hit) {
          console.log(`[reconcile] ${acc.accountKey} ${op.opId} execution log at block ${hit.blockNumber} not final or not canonical yet: not taken`)
          return null
        }
        op.scannedTo = to.toString()
        from = to + 1n
      }
    } finally {
      this.store.save()
    }
    return null
  }

  /** The Safe nonce at a block given by its hash (EIP-1898); 0 before the Safe has code there. Throws on any read error. */
  private async nonceAtHash(safe: Address, blockHash: Hex): Promise<bigint> {
    const code = (await this.client.request({ method: 'eth_getCode', params: [safe, { blockHash }] } as never)) as Hex
    if (!code || code === '0x') return 0n
    const data = encodeFunctionData({ abi: safeAbi, functionName: 'nonce' })
    const raw = (await this.client.request({ method: 'eth_call', params: [{ to: safe, data }, { blockHash }] } as never)) as Hex
    return decodeFunctionResult({ abi: safeAbi, functionName: 'nonce', data: raw }) as bigint
  }

  /** otto/mamoru#528: the chain's finalized block (the proxy's block clock serves the tag). Throws when it cannot be read. */
  private async finalizedBlock(): Promise<bigint> {
    const b = await this.client.getBlock({ blockTag: 'finalized' })
    if (b.number === null || b.number === undefined) throw new Error('no finalized block')
    return b.number
  }

  /**
   * otto/mamoru#163: whether block `number` with `hash` is final enough to settle on: at least SETTLE_SECONDS of blocks
   * below the head, and still the block at that height (read again by number, same hash).
   */
  private async finalAt(number: bigint, hash: Hex): Promise<boolean> {
    const head = await this.client.getBlockNumber({ cacheTime: 0 })
    if (head < number + this.blocks.settle) return false
    const again = await this.client.getBlock({ blockNumber: number })
    return again.hash?.toLowerCase() === hash.toLowerCase()
  }

  /** A block from before the op's first handover (the Safe nonce was its own or lower then), estimated from `upTo`'s time. */
  private async firstSendBlock(op: StoredOp, upTo: bigint): Promise<bigint> {
    const top = await this.client.getBlock({ blockNumber: upTo })
    const since = BigInt(Math.floor((op.broadcastAt ?? op.sentAt ?? Date.parse(op.updatedAt)) / 1000))
    const back = (top.timestamp > since ? this.spanBlocks(top.timestamp - since) : 0n) + this.toBlocks(SEARCH_SLACK_SECONDS)
    return upTo > back ? upTo - back : 0n
  }

  /**
   * otto/mamoru#140 (part2 #4): Stop. The engine's grants are revoked, and up to MAX_STOP_POSITIONS positions are
   * closed and swapped back to USDC, largest first (the ones Mamoru admitted before any other); dust is left alone,
   * and what is left over is closed by the next Stop. `revokeOnly` (or a full plan that cannot be built: a read, a
   * quote or a simulation failing) revokes the grants and nothing else: it reads no position, price or quote, so an
   * attacker who fills the Safe with position NFTs can never keep the owner from revoking the engine.
   */
  private async planStop(ctx: AccountContext, opts: { revokeOnly?: boolean } = {}): Promise<OwnerTxToSign> {
    this.assertLive()
    const { acc, live } = this.account(ctx, { readOnly: true })
    // otto/mamoru#140 (#60): every id the account ever knew is read on chain first, so one the owner enabled again
    // after it was revoked is revoked by this stop too. A full Stop runs under the account lock: the full sweep, which
    // records what it finds. A revoke-only Stop runs outside it: a read that changes nothing, its finds added to this
    // stop's revocations. Unreadable: refused (GRANT_CHECK_UNAVAILABLE), like any read a Stop needs.
    // otto/mamoru#434: and every id SmartSession lists as enabled on the Safe, whether this account knows it or not: the
    // Worker reads the same list and refuses a Stop that leaves one of them enabled.
    const unreadable = () => new HttpError(503, 'GRANT_CHECK_UNAVAILABLE', 'the approvals on your Safe could not be read just now: nothing was changed, try again in a minute')
    if (opts.revokeOnly) {
      const again = await this.enabledElsewhere(acc)
      const listed = again && (await this.listedEnabled(live))
      if (!again || !listed) throw unreadable()
      return this.planRevokeOnly(acc, live, uniqueIds([...this.stopRevokes(acc), ...again, ...listed]))
    }
    if (!(await this.enforceGrants(acc))) throw unreadable()
    const listed = await this.listedEnabled(live)
    if (!listed) throw unreadable()
    const revokes = uniqueIds([...this.stopRevokes(acc), ...listed])
    try {
      return await this.planFullStop(acc, live, revokes)
    } catch (e) {
      if (!revokes.length || (e instanceof HttpError && ['NOT_DEPLOYED', 'NOTHING_TO_STOP', 'OPERATOR_BUSY'].includes(e.code))) throw e
      logErr(`[owner] ${acc.accountKey} stop: the full plan could not be built, revoking only:`, e)
      return this.planRevokeOnly(acc, live, revokes, true)
    }
  }

  /**
   * The ids this account knows besides the ones a Stop already revokes (stopRevokes) that read enabled now: revoked
   * ones the owner enabled again, an owner op's grants. A read only, nothing recorded (it runs outside the account
   * lock); null when it cannot be read.
   */
  private async enabledElsewhere(acc: AccountState): Promise<Hex[] | null> {
    const low = (id: string) => id.toLowerCase()
    const known = new Set(this.stopRevokes(acc).map(low))
    const ids = new Map<string, Hex>()
    for (const id of [
      ...(acc.armed?.grants ?? []).map((g) => g.permissionId),
      ...acc.ops.flatMap((o) => [...((o as StoredOp).ownerGrants ?? []).map((g) => g.permissionId), ...((o as StoredOp).revokes ?? [])]),
      ...acc.revoked,
    ]) {
      if (!known.has(low(id)) && !ids.has(low(id))) ids.set(low(id), id)
    }
    const list = [...ids.values()]
    if (!list.length) return []
    const block = await this.headAtLeast(acc, 0n)
    if (block === null) return null
    const on = await this.enabledAt(acc, list, block)
    return on ? list.filter((_, i) => on[i]) : null
  }

  /** otto/mamoru#434: SmartSession.getPermissionIDs(safe), every id enabled on the Safe now; null when it cannot be read. */
  private async listedEnabled(live: LiveAccount): Promise<Hex[] | null> {
    try {
      return (await this.client.readContract({ address: address('SmartSession', this.cfg.registry), abi: smartSessionV4Abi, functionName: 'getPermissionIDs', args: [live.safe] })) as Hex[]
    } catch (e) {
      logErr(`[owner] ${live.safe} stop: the Safe's enabled sessions unreadable:`, e)
      return null
    }
  }

  private async planRevokeOnly(acc: AccountState, live: LiveAccount, revokes: Hex[], fallback = false): Promise<OwnerTxToSign> {
    const { deployed } = await readSafeNonce(this.client, live.safe)
    if (!deployed) throw new HttpError(409, 'NOT_DEPLOYED', 'the Safe is not deployed yet')
    if (!revokes.length) throw new HttpError(409, 'NOTHING_TO_STOP', 'no grant to revoke')
    // otto/mamoru#430: built by the Stop builder the Worker rebuilds it with.
    const plan: StopPlan = { revokes, positions: [], deadline: '0', vaultExits: [], swaps: [] }
    const calls = stopCalls({ chainId: this.cfg.chainId, safe: live.safe, safeNonce: '0', ...plan }, this.cfg.registry)
    const summary = [
      `Revoke the engine's ${revokes.length} session grant(s)`,
      fallback ? 'Your positions could not be read just now: they stay in your Safe as they are, and Stop again closes them' : 'Your positions and tokens stay in your Safe as they are; Stop again closes them',
    ]
    return this.hold(acc, live, 'stop', calls, summary, { revokes, revokeOnly: true, stopPlan: plan })
  }

  private async planFullStop(acc: AccountState, live: LiveAccount, revokes: Hex[]): Promise<OwnerTxToSign> {
    const r = await this.readOf(acc, live.safe)
    if (!r.deployed) throw new HttpError(409, 'NOT_DEPLOYED', 'the Safe is not deployed yet')
    // Spec 020 HB-14: not with a buy or a sale on its way; the Stop is then the one that only revokes (planStop).
    const seen: HoldSeen | undefined = this.enginePolicyOf(acc).hold ? { mode: 'last', after: lastHoldOp(acc.ops) } : undefined
    if (seen) {
      this.checkBook(acc)
      const { nonce } = await readSafeNonce(this.client, live.safe)
      if (inTheWay(acc.ops, this.safeOf(acc, nonce.toString()), Date.now()).length) throw operationSettling()
    }
    const slip = this.policyOf(acc).execution.slippageBps
    const keep = BigInt(10_000 - slip)
    const admitted = new Set(acc.admittedTokenIds ?? [])
    const worth = (p: PoolPosition) => positionUsdc(p, r.prices[p.pool]!.sqrtPriceX96, this.cfg.registry)
    // Only what Mamoru admitted, once that is recorded: a position sent to the Safe unasked is never part of a Stop, so
    // it cannot make the unwind revert and keep the admitted ones from being closed.
    const ranked = r.positions
      .filter((p) => (p.liquidity > 0n || p.tokensOwed0 > 0n || p.tokensOwed1 > 0n) && worth(p) >= POSITION_DUST_USDC && (!acc.admittedTokenIds || admitted.has(p.tokenId.toString())))
      .sort((a, b) => (worth(a) === worth(b) ? 0 : worth(a) > worth(b) ? -1 : 1))
    const chosen = ranked.slice(0, MAX_STOP_POSITIONS)
    const left = ranked.length - chosen.length
    const positions: LivePosition[] = chosen.map((p) => ({ tokenId: p.tokenId, liquidity: p.liquidity, amount0Min: (p.amount0 * keep) / 10_000n, amount1Min: (p.amount1 * keep) / 10_000n }))
    const got = positions.length ? await this.simulateCollect(live.safe, positions.map((lp, i) => ({ lp, pos: chosen[i]! })), r.block) : {}
    const held: Record<string, bigint> = {}
    for (const [t, v] of Object.entries(r.tokens)) if (t !== 'USDC' && v > 0n) held[t] = v + 1n
    for (const [t, v] of Object.entries(got)) if (t !== 'USDC') held[t] = (held[t] ?? 1n) + v
    const swaps = await this.swapQuotes(acc, held, r.block, slip)
    // otto/mamoru#210: Stop takes every vault share back to USDC, as far as each vault can pay now.
    const vault = planVaultExit(r.vaults ?? [], null, this.bucketVaults(acc))
    if (!revokes.length && !positions.length && !swaps.length && !vault.exits.length) throw new HttpError(409, 'NOTHING_TO_STOP', 'no grant, no position and nothing to swap back')
    const deadline = (await this.client.getBlock()).timestamp + 1800n
    // otto/mamoru#430: built by the Stop builder the Worker rebuilds it with, from these explicit inputs.
    const plan: StopPlan = {
      revokes,
      positions: positions.map((p) => ({ tokenId: p.tokenId.toString(), liquidity: p.liquidity.toString(), amount0Min: p.amount0Min.toString(), amount1Min: p.amount1Min.toString() })),
      deadline: deadline.toString(),
      vaultExits: vault.exits.map((x) => ({ vault: x.vault, mode: x.mode, assets: x.assets.toString(), shares: x.shares.toString() })),
      swaps: swaps.filter((sw) => sw.amountIn > 0n).map((sw) => ({ token: sw.token, pool: sw.pool, amountIn: sw.amountIn.toString(), amountOutMinimum: sw.amountOutMinimum.toString() })),
    }
    const calls = stopCalls({ chainId: this.cfg.chainId, safe: live.safe, safeNonce: '0', ...plan }, this.cfg.registry)
    await this.checkFromSafe(live.safe, calls, r.block, undefined)
    const summary = [
      ...(revokes.length ? [`Revoke the engine's ${revokes.length} session grant(s)`] : []),
      ...chosen.map((p) => `Close and burn position #${p.tokenId} (${poolLabel(p.pool, this.cfg.registry)})`),
      ...vault.exits.map((x) => `Take ${fmtUsdc(x.assets)} USDC out of ${vaultLabel(x.vault, this.cfg.registry)}`),
      ...(vault.short > 0n ? [`${fmtUsdc(vault.short)} USDC stays in a lending vault that cannot pay it out right now: Stop again later to take it`] : []),
      ...swaps.map((sw) => `Swap ${sw.amountIn} ${sw.token} units to at least ${fmtUsdc(sw.amountOutMinimum)} USDC`),
      'Everything stays in your Safe as USDC',
      ...(left > 0 ? [`${left} more position(s) stay in your Safe: Stop again to close them`] : []),
    ]
    return this.hold(acc, live, 'stop', calls, summary, { revokes, stopPlan: plan, ...(seen ? { held: seen } : {}) })
  }

  // ---- owner side: submit --------------------------------------------------

  async submit(ctx: AccountContext, kind: OwnerKind, body: OwnerSignature, via: { strategyMove?: true } = {}): Promise<OpView> {
    this.assertLive()
    // otto/mamoru#140 (part2 #7): an account never seen before is stored only once its owner's signature is proven.
    const view = this.account(ctx, { readOnly: true })
    const live = view.live
    let acc = view.acc
    const p = body && typeof body.prepareId === 'string' ? this.prepared.get(body.prepareId) : undefined
    // otto/mamoru#618: a change of strategy is sent only by its own route, the one where the Worker stores the choice.
    if (!p || p.accountKey !== acc.accountKey || p.kind !== kind || !!p.strategyMove !== !!via.strategyMove) throw new HttpError(404, 'PREPARE_UNKNOWN', 'no such prepared transaction for this account')
    if (p.expires < Date.now()) {
      this.prepared.delete(p.prepareId)
      throw new HttpError(410, 'PREPARE_EXPIRED', 'the prepared transaction expired, prepare again')
    }
    // otto/mamoru#155: a withdrawal prepared under a price divergence runs only with that warning's quote accepted.
    // Anything else drops the approval (nothing signed stays usable) and the app prepares again, with fresh numbers.
    if (p.divergence && !accepts(p.divergence, body.acceptDivergence)) {
      this.prepared.delete(p.prepareId)
      throw divergenceStale()
    }
    // otto/mamoru#151 (GPT-6 review P1): the renewal signed is the one the row offers now. A move prepared for one policy
    // (v4) after which the offer changed (the v5 flag on) is not sent: the owner prepares again and reads the new summary.
    // otto/mamoru#293: a migrate-v4 submit names the step it signs; another step than the prepared one is refused.
    if (kind === 'migrate-v4' && (body as { step?: unknown }).step !== undefined && (body as { step?: unknown }).step !== (p.step ?? 0)) {
      throw new HttpError(409, 'ONE_AUTH_STEP_MISMATCH', 'this signature is for another step of the update: prepare that step again')
    }
    if (kind === 'renew' && this.onV4(acc)) {
      this.prepared.delete(p.prepareId)
      throw new HttpError(409, 'ONE_AUTH_NO_RENEWAL', 'this account runs on one approval that does not expire: there is nothing to renew')
    }
    // What was true of the account when it was prepared is asked again: a renewal or a bridge may have come in between.
    if (this.strandedForHold(acc, p.kind, p)) throw operationSettling()
    if (p.strategyMove) await this.strategyMoveTarget(acc, p.policyId)
    else if (kind === 'renew' && p.policyId !== undefined && p.policyId !== this.renewTarget(acc)) {
      this.prepared.delete(p.prepareId)
      throw new HttpError(409, 'APPROVAL_TARGET_CHANGED', 'what this approval would move your Safe to changed since it was prepared: prepare it again')
    }
    // otto/mamoru#151 (GPT-6 round 2): a full renewal ends a guardian pause. The pause is read again now, before any
    // signature check or send: one set after the prepare (whose summary did not warn) is refused and the approval
    // dropped, so the next tap prepares it with the warning; an unreadable pause is refused as retryable (fail closed).
    if (kind === 'renew' && p.pauseChecked) {
      const paused = await this.readPaused(acc)
      if (paused === null) throw new HttpError(503, 'PAUSE_STATE_UNAVAILABLE', "whether a guardian has paused Mamoru on your Safe could not be read just now: nothing was sent, try again in a minute")
      if (paused && !p.pausedWarned) {
        this.prepared.delete(p.prepareId)
        throw new HttpError(409, 'PAUSE_STATE_CHANGED', 'a guardian paused Mamoru on your Safe after this approval was prepared, and this renewal would end that pause: prepare it again to read why')
      }
    }
    // Spec 018 RC-03: the passkey that approves is an owner of the Safe now, read from the chain, before anything else.
    const { signer } = await this.assertApprover(live)
    let signature: Hex
    try {
      signature = approvalSignature(body, p.safeTxHash, signer, this.cfg.registry)
    } catch (e) {
      // No Safe signature can be built from this body, so there is nothing to ask the chain about. The shape is kept for diagnosis.
      logErr(`[owner] OWNER_SIG_UNPARSEABLE ${acc.accountKey} ${kind} ${JSON.stringify(bodyShape(body))}:`, e)
      throw safeHttpError(400, 'BAD_SIGNATURE')
    }
    // otto/mamoru#140 (part2 #5): the off-chain check mirrors the on-chain verifier for this account's passkey. When
    // it says no, one provider's simulation is not enough to pay for the transaction (a dishonest one would say yes
    // to anything): at least two independent providers of MAMORU_RPC_TRUSTED must each run the exact sequence the
    // relayer would send and see execTransaction return true, and none may see it revert. Without that pool the
    // signature is refused; a pool that cannot answer is a retryable 503.
    // otto/mamoru#613: that second opinion is the creation passkey's alone. Any other passkey's check must say yes.
    if (!(await verifyApproval(signature, p.safeTxHash, signer, this.cfg.registry))) {
      if (signer.kind === 'proxy') {
        this.prepared.delete(p.prepareId)
        throw new HttpError(400, 'BAD_SIGNATURE', 'the passkey signature does not match this account and transaction')
      }
      const truth = await this.quorum(live, execData(p.tx, signature))
      if (truth.outcome === 'unavailable') {
        logErr(`[owner] ${acc.accountKey} ${kind} signature not verified off chain and not proven by the trusted providers, retryable:`, truth.why)
        throw safeHttpError(503, 'OWNER_CHECK_UNAVAILABLE')
      }
      if (truth.outcome === 'revert') {
        this.prepared.delete(p.prepareId)
        throw new HttpError(400, 'BAD_SIGNATURE', 'the passkey signature does not match this account and transaction')
      }
      if (truth.outcome === 'unproven') {
        this.prepared.delete(p.prepareId)
        // The shape is closed and pre-vetted (see mirrorMismatch): embedded verbatim, not cut by logErr's redaction.
        logErr(`[alert] ${acc.accountKey} ${kind} OWNER_SIG_UNVERIFIED: off-chain check refused a signature one provider accepts; not sent. shape ${JSON.stringify(bodyShape(body))}`, undefined)
        throw new HttpError(400, 'OWNER_SIG_UNVERIFIED', 'the signature could not be verified for this account')
      }
      this.mirrorMismatch(acc, kind, bodyShape(body))
    }
    // What it was signed with and as: checked against the Safe's owners again right before the send, days later if it waits armed.
    const approved: Prepared = live.approver ? { ...p, signer: { x: toHex(signer.webauthn.x, { size: 32 }), y: toHex(signer.webauthn.y, { size: 32 }), kind: signer.kind } } : p
    acc = this.persist(acc)
    if (kind === 'activate') {
      // part2 #3: an activation prepared before the account's last activation, stop or renewal is not sent, nor one
      // for an account that runs now. Checked again under the account lock right before the send (executeOwner).
      if (this.staleActivation(acc, p)) {
        this.prepared.delete(p.prepareId)
        this.assertFresh(acc, p)
      }
      // part2 #7: the session key generated for this prepare becomes the account's once the owner signed its grants.
      if (p.sessionKey) {
        if (acc.sessionKey && acc.sessionKey !== p.sessionKey) {
          this.prepared.delete(p.prepareId)
          throw new HttpError(409, 'ACTIVATION_STALE', 'the account changed since this Start was prepared: prepare it again')
        }
        acc.sessionKey = p.sessionKey
        this.store.save()
      }
    }
    this.prepared.delete(p.prepareId)
    // otto/mamoru#155: the accepted minimums are in the signed calldata; one the live price has fallen under would only
    // revert. Nothing is sent: the approval is already dropped above, and the app prepares again.
    if (p.accepted?.length && staleAcceptance(p.accepted, await this.liveQuotes(p.accepted))) {
      console.log(`[owner] ${acc.accountKey} ${p.prepareId} accepted quote ${p.divergence?.quoteId} went stale: not sent`)
      throw divergenceStale()
    }
    if (kind === 'renew') {
      // It sends the same costly grant transaction as an activation: the same failure budget applies.
      this.assertBudget(acc)
      await this.lock(acc.accountKey).run(() => this.settleRenewals(acc))
      this.assertRenewable(acc)
      // Built on the grants the account had when it was prepared: if a renewal was applied since, prepare again.
      const now = new Set(acc.grants.map((g) => g.permissionId.toLowerCase()))
      const known = new Set([...now, ...(acc.superseded ?? []).map((s) => s.toLowerCase()), ...this.unsettledRenewalGrants(acc).map((s) => s.toLowerCase()), ...acc.revoked.map((s) => s.toLowerCase())])
      // A renewal must revoke every grant the account has now; an extension must find exactly the grants it was built on.
      const base = new Set((p.base ?? []).map((id) => id.toLowerCase()))
      const changed = p.extend
        ? base.size !== now.size || [...now].some((id) => !base.has(id)) || this.unsettledRenewalGrants(acc).length > 0
        : ![...now].every((id) => (p.revokes ?? []).some((r) => r.toLowerCase() === id))
      if (changed || (p.revokes ?? []).some((id) => !known.has(id.toLowerCase()))) {
        throw new HttpError(409, 'RENEWAL_STALE', 'the approval changed since this renewal was prepared: prepare it again')
      }
    }
    if (kind === 'activate') {
      if (!(await this.lock(acc.accountKey).run(() => this.enforceGrants(acc)))) throw new HttpError(503, 'GRANT_CHECK_UNAVAILABLE', 'the approvals on your Safe could not be read just now: nothing was changed, try again in a minute')
      if (acc.superseded?.length) throw new HttpError(409, 'STOP_FIRST', 'earlier Mamoru grants are still enabled on your Safe: stop first to revoke them, then start')
      // Only a new activation or a renewal is subject to the failure budget; a proven owner's transfer or stop never is.
      this.assertBudget(acc)
      const usdc = await this.usdcOf(live.safe)
      // The relayer deploys a Safe only for USDC on this chain, whatever the account holds elsewhere (otto/mamoru#212),
      // with one exception (#309 a, #333): a V4 activation whose funds sit at the account's own address on Ethereum, its
      // sibling. That USDC reaches Base only through the sibling's bridge, which needs this Safe deployed (#310): waiting
      // for USDC here would never end. Read on chain (BridgeOut.siblingHoldingsUsdc).
      const elsewhere = p.grants?.[0]?.grant.oneAuthV4 && usdc < MIN_DEPLOY_USDC ? ((await this.siblingHoldingsUsdc(acc.ctx).catch(() => null)) ?? 0n) : 0n
      if (usdc === 0n && elsewhere < MIN_SIBLING_DEPLOY_USDC) return this.armFresh(acc, approved, signature)
      if (!(await readSafeNonce(this.client, live.safe)).deployed && usdc < MIN_DEPLOY_USDC && elsewhere < MIN_SIBLING_DEPLOY_USDC) throw belowDeployMinimum(usdc, this.chainName())
      // otto/mamoru#212: the total across chains, and USDC on its way here from Ethereum.
      const start = await this.startTotal(acc, await this.localTotal(acc, live.safe))
      // #309 (a), review r1 of #235: a V4 activation counts the account's funds at its own address on Ethereum too.
      const there = p.grants?.[0]?.grant.oneAuthV4 ? await this.siblingForCap(acc) : 0n
      if (there === null) throw capCheckUnavailable()
      if (start.total + there > this.activationCap(acc, p.capUsdc)) throw depositOverCap(start.total + there, this.activationCap(acc, p.capUsdc), start.across)
      // The relayer cannot pay for it now: the signature waits armed and the watcher runs it once the relayer is funded.
      // A batch that buys its own gas reserve needs no top-up from it (otto/mamoru#15).
      if (!(await this.relayerCanActivate(acc, BigInt(p.reserveWei ?? 0) > 0n))) return this.armFresh(acc, approved, signature)
      // part2 #3: checked again after the reads above, with no await before the approval it supersedes is dropped.
      this.assertFresh(acc, p)
      this.disarm(acc, 'ARMED_SUPERSEDED')
    }
    // Spec 014 RH-07: the owner sale is no withdrawal: its history row is a sale in the pool ('reduce'), never a transfer out.
    const record = () => {
      const o = this.newOp(acc, kind === 'stop' ? 'exit' : p.monadSell ? 'reduce' : kind)
      this.stash(acc, o, p)
      return o
    }
    // Spec 020 HB-14: checked and stored in one turn of the lock, so the engine stores no buy between the two.
    const op = p.held
      ? await this.lock(acc.accountKey).run(async () => {
          const no = await this.holdMoved(acc, p)
          if (no) throw no === 'HOLD_STALE' ? holdStale() : operationSettling()
          return record()
        })
      : record()
    const run = this.lock(acc.accountKey).run(() => this.execute(acc, live, approved, signature, op))
    run.catch((e) => {
      logErr(`[owner] ${op.opId}:`, e)
      this.relayerBalanceCache = null
      // The relayer ran out of ETH before the owner's transaction went out: same op, back to waiting armed.
      // The relayer ran out of ETH, or the provider refused the transaction outright: the owner's execTransaction never
      // went out and the signature is still good, so the same op goes back to waiting armed and the watcher tries again.
      if (kind === 'activate' && !(e instanceof HttpError) && !(this.execTried.has(opKey(acc, op)) && maybeBroadcast(e)) && (relayerShort(e) || providerRefused(e))) {
        this.lock(acc.accountKey)
          .run(async () => this.rearm(acc, op, approved, signature, relayerShort(e) ? 0 : 1))
          .catch((err) => logErr(`[armed] ${op.opId} rearm:`, err))
        return
      }
      // A refusal before anything was sent keeps its own code; anything else may have reached the chain.
      this.failOwner(acc, op, e instanceof HttpError ? e.code : 'OWNER_TX_ERROR')
    })
    await Promise.race([run.catch(() => undefined), Bun.sleep(POST_WAIT_MS)])
    return { ...acc.ops.find((o) => o.opId === op.opId)! }
  }

  /** QuoterV2 at the head for each accepted swap; null where it cannot answer. */
  private async liveQuotes(swaps: readonly AcceptedSwap[]): Promise<(bigint | null)[]> {
    const blockNumber = await this.client.getBlockNumber().catch(() => null)
    if (blockNumber === null) return swaps.map(() => null)
    return Promise.all(
      swaps.map((s) =>
        this.v3.quoteExactInputSingle(this.client, { tokenIn: address(s.tokenIn, this.cfg.registry), tokenOut: address(s.tokenOut, this.cfg.registry), fee: s.fee, amountIn: s.amountIn, blockNumber }).catch((e: unknown) => {
          logErr(`[owner] accepted ${s.tokenIn}->${s.tokenOut} quote unavailable at submit:`, e)
          return null
        }),
      ),
    )
  }

  // ---- owner side: what the relayer will not pay for ------------------------

  /** Failure times of the last 24 h, pruned in place. */
  private recentFailures(acc: AccountState): string[] {
    const since = Date.now() - DAY_MS
    const kept = (acc.ownerFailures ?? []).filter((t) => Date.parse(t) > since)
    if (acc.ownerFailures && kept.length !== acc.ownerFailures.length) acc.ownerFailures = kept
    return kept
  }

  private noteFailure(acc: AccountState): void {
    acc.ownerFailures = [...this.recentFailures(acc), now()]
    this.store.save()
    const all = Object.values(this.store.state.accounts).reduce((n, a) => n + this.recentFailures(a).length, 0)
    if (all >= OWNER_FAILURES_ALERT_PER_DAY) logErr('[alert]', `${all} failed owner executions paid by the relayer in 24 hours, across all accounts`)
  }

  /** Whether this account may not start another activation today. Exit paths never ask. */
  private overBudget(acc: AccountState): boolean {
    return this.recentFailures(acc).length >= MAX_OWNER_FAILURES_PER_DAY
  }

  private assertBudget(acc: AccountState): void {
    if (this.overBudget(acc)) throw safeHttpError(429, 'OWNER_FAILURE_BUDGET')
  }

  /**
   * otto/mamoru#140 (part2 #3): why this activation must not run now, or null. An account that runs refuses any;
   * one whose owner generation (bumped by every activation, stop and renewal that lands) moved since the prepare
   * refuses it as stale. A prepare or armed approval from before generations were kept carries none: only the
   * first rule applies to it.
   */
  private staleActivation(acc: AccountState, p: Pick<Prepared, 'gen'>): 'ALREADY_ACTIVE' | 'ACTIVATION_STALE' | null {
    if (acc.active) return 'ALREADY_ACTIVE'
    if (p.gen !== undefined && p.gen !== (acc.gen ?? 0)) return 'ACTIVATION_STALE'
    return null
  }

  /**
   * otto/mamoru#140 (part2 #6): reserves one sponsored owner transaction of `kind` for this account, at an estimate
   * of its cost, or says which limit refuses it. Synchronous: two sends can never both pass the last free slot.
   */
  private chargeSponsor(acc: AccountState, kind: SponsoredKind, gasPrice: bigint, extraGas = 0n): SponsorEntry | { code: string } {
    const at = Date.now()
    const { own, all } = this.sponsoredOf(acc, at)
    const estimate = (this.gasOf(kind) + extraGas) * gasPrice
    const no = sponsorRefusal(this.sponsorPolicy(), own, all, kind, estimate, at)
    if (no) {
      logErr(`[sponsor] ${acc.accountKey} ${kind} not sponsored (${no.code}) at send time: prepare again, the Safe pays`, undefined)
      return { code: no.code }
    }
    const entry: SponsorEntry = { at: new Date(at).toISOString(), wei: estimate.toString(), kind }
    acc.sponsored = [...own, entry]
    this.store.save()
    return entry
  }

  /**
   * Sol review round 2 #1: reserves the relayer's spend on one activation against the daily activation budget across
   * all accounts, or says it is used up. Synchronous, like chargeSponsor: two activations never both pass the last slot.
   */
  private chargeActivation(acc: AccountState, opId: string, estimate: bigint): SponsorEntry | { code: string } {
    const at = Date.now()
    const { own, all } = this.sponsoredOf(acc, at)
    // A retry of the same activation (an armed one the relayer could not send) holds one slot, not one per try.
    const prior = own.find((e) => e.kind === 'activation' && e.opId === opId)
    if (prior) return prior
    const no = activationRefusal(this.sponsorPolicy(), all, estimate, at)
    if (no) {
      logErr(`[sponsor] ${acc.accountKey} activation not sent (${no.code}): the daily activation budget is used up until ${new Date(no.until).toISOString()}`, undefined)
      return { code: no.code }
    }
    const entry: SponsorEntry = { at: new Date(at).toISOString(), wei: estimate.toString(), kind: 'activation', opId }
    acc.sponsored = [...own, entry]
    this.store.save()
    return entry
  }

  /** What the relayer paid for a Safe-paid transaction that reverted, counted like a sponsored one. */
  private recordSponsor(acc: AccountState, kind: SponsoredKind, receipt: TransactionReceipt, before = 0n): void {
    const paid = before + (receipt.gasUsed !== undefined && receipt.effectiveGasPrice !== undefined ? receipt.gasUsed * receipt.effectiveGasPrice : 0n)
    acc.sponsored = [...recentSponsored(acc.sponsored, Date.now()), { at: now(), wei: paid.toString(), kind }]
    this.store.save()
  }

  private unchargeSponsor(acc: AccountState, entry: SponsorEntry): void {
    acc.sponsored = (acc.sponsored ?? []).filter((e) => e !== entry)
    this.store.save()
  }

  /** The reserved estimate becomes what the receipt says the relayer paid, when it says. */
  private settleSponsor(acc: AccountState, entry: SponsorEntry, receipt: TransactionReceipt, before = 0n): void {
    const paid = receipt.gasUsed !== undefined && receipt.effectiveGasPrice !== undefined ? receipt.gasUsed * receipt.effectiveGasPrice : null
    if (paid === null) return
    entry.wei = (before + paid).toString()
    this.store.save()
  }

  /**
   * otto/mamoru#8: the Safe's native balance this review already read (its own observation, no new RPC call)
   * against this account's gas-reserve alert threshold (gas-reserve.ts). Logs a line only the one cycle the
   * account crosses the threshold, in either direction — not every cycle, which would flood the journal for an
   * account that stays low (refillReserve tops it up, within its limits; see gas-reserve.ts's module doc).
   */
  private recordGasReserve(acc: AccountState, nativeWei: bigint, gas: { maxFeePerGas: bigint; opGasUnits: bigint }): void {
    // The floor the engine's own gate checks (the policy it reviews with), and one prefund at the fee it bid this review.
    const threshold = gasReserveAlertWei(this.enginePolicyOf(acc).gasReserveWei, this.gasReserveAlertOverride, gas.maxFeePerGas, gas.opGasUnits)
    const { low, transitioned } = this.gasReserve.record(acc.accountKey, nativeWei, threshold)
    if (transitioned) {
      const state = low ? 'below' : 'back above'
      console.log(`[gas-reserve] ${acc.accountKey} ${state} its alert threshold: ${nativeWei} of ${threshold} wei`)
    }
  }

  /**
   * otto/mamoru#262: a running account whose Safe is under its gas-reserve alert threshold gets the relayer's ETH up to
   * that threshold plus the activation margin, before it reaches the floor where the engine stops acting
   * (ACCT_GAS_RESERVE_LOW: 5a7e0021 held a merge and every other action on 2 Nov 2026). Only an account the engine
   * still has money to manage for (a live position, or savings of at least MIN_DEPLOY_USDC), and not one whose owner
   * moved money out or stopped in the last 24 h (a withdrawal may have taken the ETH; the refill would be theirs).
   * Bounded: RESERVE_REFILLS_PER_DAY per account, REFILL_BUDGET_BPS of the daily activation budget for refills, and
   * that budget across all accounts; checked and reserved in one synchronous step right before the send, with the
   * account still active, and released if nothing was signed. Never throws: it runs off the review's path.
   */
  private async refillReserve(acc: AccountState, obs: Observation): Promise<void> {
    // otto/mamoru#523: the relayer sends the refill; a shadow never does (its relayer refuses too).
    if (this.cfg.shadow) return
    const key = acc.accountKey
    if (this.refilling.has(key)) return
    this.refilling.add(key)
    const held = (why: string) => {
      if (this.refillHeld.get(key) === why) return
      this.refillHeld.set(key, why)
      logErr(`[gas-reserve] ${key} not refilled: ${why}`, undefined)
    }
    try {
      if (!acc.active) return
      const policy = this.enginePolicyOf(acc)
      const threshold = gasReserveAlertWei(policy.gasReserveWei, this.gasReserveAlertOverride, obs.gas.maxFeePerGas, obs.gas.opGasUnits)
      if (reserveRefillWei(obs.native, threshold, 0n) === 0n) {
        this.refillHeld.delete(key)
        return
      }
      if (!obs.positions.some((p) => p.liquidity > 0n) && (obs.balances[policy.savingsAsset] ?? 0n) < MIN_DEPLOY_USDC) return held('no money left to manage')
      // Checked here, again before the reservation and once more inside the relayer's lock right before the broadcast,
      // so a Stop or a withdrawal that lands meanwhile sends nothing.
      const movedOut = () => acc.ops.some((o) => o.opId.startsWith('own-') && (o.kind === 'transfer' || o.kind === 'exit') && (Date.parse(o.updatedAt) || 0) > Date.now() - SPONSOR_WINDOW_MS)
      const due = () => acc.active && !movedOut()
      if (movedOut()) return held('the owner moved money out or stopped in the last 24 h')
      // The balance is read again at send time: the observation may be minutes old, and an op may have spent since.
      const native = await this.client.getBalance({ address: obs.account.address })
      const value = reserveRefillWei(native, threshold, await this.topUpMarginWei())
      if (value === 0n) return
      const estimate = value + 50_000n * (await this.gasPrice())
      // Synchronous from here to the record, as chargeActivation: two refills never both take the last slot, and a
      // Stop that landed during the reads above is seen.
      const at = Date.now()
      if (!due()) return
      const { own, all } = this.sponsoredOf(acc, at)
      if (own.filter((e) => e.kind === 'refill').length >= RESERVE_REFILLS_PER_DAY) return held(`${RESERVE_REFILLS_PER_DAY} refills in 24 h`)
      const no = refillRefusal(this.sponsorPolicy(), all, estimate, at)
      if (no) return held(`${no.code} until ${new Date(no.until).toISOString()}`)
      const entry: SponsorEntry = { at: new Date(at).toISOString(), wei: estimate.toString(), kind: 'refill' }
      acc.sponsored = [...own, entry]
      this.store.save()
      let signed = false
      try {
        const { hash, receipt } = await this.relayer.send({ to: obs.account.address, value, gas: 50_000n }, undefined, () => {
          // Thrown before the broadcast: nothing leaves, the relayer's nonce is not used and the reservation goes.
          if (!due()) throw new Error('the account stopped or its owner moved money out before the send')
          signed = true
        })
        this.settleSponsor(acc, entry, receipt, receipt.status === 'success' ? value : 0n)
        this.refillHeld.delete(key)
        if (receipt.status === 'success') console.log(`[gas-reserve] ${key} refilled +${value} wei (was ${native}, threshold ${threshold}) tx ${hash}`)
        else logErr(`[gas-reserve] ${key} refill reverted, tx ${hash}`, undefined)
      } catch (e) {
        if (!signed) this.unchargeSponsor(acc, entry)
        throw e
      }
    } catch (e) {
      logErr(`[gas-reserve] ${key} refill failed:`, (e as Error).message?.split('\n')[0])
    } finally {
      this.refilling.delete(key)
    }
  }

  private failOwner(acc: AccountState, op: OpView, code: string, detail: Partial<StoredOp> = {}): void {
    if (BUDGET_CODES.has(code)) this.noteFailure(acc)
    this.patchOp(acc, op.opId, { state: 'failed', code, ...detail })
  }

  /**
   * Everything that can be known before the relayer spends gas on an owner signature. Every owner path runs through
   * here (activate, armed activate, transfer, stop). Returns the refusal, or null to go ahead.
   * - The passkey signed exactly this SafeTx (Safe, chain, nonce): checked off chain, with the chain as ground truth
   *   when that check says no (a successful simulation overrules it, and is logged as OWNER_SIG_MIRROR_MISMATCH). A
   *   forged request needs one of the two to pass, so it never costs the relayer anything.
   * - The whole sequence (deploy if needed, then execTransaction) is simulated. A revert refuses: nothing is sent and
   *   nothing counts against a budget. When the simulation cannot run (provider does not serve eth_simulateV1, rate
   *   limit, timeout) it is tried again, then an eth_call of execTransaction stands in when the Safe is deployed; for
   *   an undeployed Safe, or when eth_call cannot run either, the verified signature and the minimum balance are
   *   enough and the transaction is sent. An unavailable simulation never stops a proven owner.
   */
  private async preflight(acc: AccountState, live: LiveAccount, p: Prepared, signature: Hex): Promise<{ code: string; detail?: Partial<OpView> } | null> {
    if (safeTxHashOf(live, p.tx).toLowerCase() !== p.safeTxHash.toLowerCase()) return { code: 'BAD_SIGNATURE' }
    // #333, review r2 of #235 (Opus P2-1): a v1-v6 Start prepared before the account entered the one-authorization scope.
    if (p.kind === 'activate' && this.oneAuthOnly(acc) && !p.grants?.[0]?.grant.oneAuthV4) return { code: 'ONE_AUTH_REQUIRED' }
    // The mirror of the on-chain verifier. When it says yes the signature is proven. When it says no, the trusted
    // providers decide (quorum): their agreement is the proof, any revert is the refusal, one provider alone is neither.
    const data = execData(p.tx, signature)
    // Spec 018 RC-03: an armed approval may be days old: what signed it is an owner of the Safe now, or nothing is sent.
    const approver = await this.approverForSend(live, p)
    if (approver.refusal) return { code: approver.refusal.code }
    const { signer, create } = approver
    let proven = await verifyApproval(signature, p.safeTxHash, signer, this.cfg.registry)
    if (!proven && signer.kind === 'proxy') return { code: 'BAD_SIGNATURE' }
    if (!proven) {
      const truth = await this.quorum(live, data)
      if (truth.outcome === 'revert') return { code: 'BAD_SIGNATURE' }
      if (truth.outcome === 'unproven') return { code: 'OWNER_SIG_UNVERIFIED' }
      if (truth.outcome === 'unavailable') {
        logErr(`[owner] ${acc.accountKey} ${p.kind} signature not verified off chain and not proven by the trusted providers:`, truth.why)
        throw safeHttpError(503, 'OWNER_CHECK_UNAVAILABLE')
      }
      this.mirrorMismatch(acc, p.kind, ownerSignatureShape(signature))
      proven = true
    }
    for (let attempt = 0; ; attempt++) {
      const { deployed, nonce } = await readSafeNonce(this.client, live.safe)
      if (nonce !== p.tx.nonce) return { code: 'SAFE_NONCE_MOVED' }
      const usdc = await this.usdcOf(live.safe)
      if (p.kind === 'activate') {
        // otto/mamoru#212: the total across chains; a peer that cannot be read keeps it from running now.
        const start = await this.localTotal(acc, live.safe).then((local) => this.startTotal(acc, local)).catch(() => null)
        if (!start) return { code: 'CAP_CHECK_UNAVAILABLE' }
        const there = p.grants?.[0]?.grant.oneAuthV4 ? await this.siblingForCap(acc) : 0n
        if (there === null) return { code: 'CAP_CHECK_UNAVAILABLE' }
        if (start.total + there > this.activationCap(acc, p.capUsdc)) return { code: 'DEPOSIT_OVER_CAP', detail: { amountUsdc: (start.total + there).toString(), capUsdc: this.activationCap(acc, p.capUsdc).toString() } }
      }
      // otto/mamoru#309 (a): a V4 activation whose funds sit at the account's own address on Ethereum (its sibling, #307)
      // deploys on Base without USDC there yet: the USDC arrives only through the sibling's bridge home, which needs this
      // Safe deployed (V4's announceReady reads it back, A1; #348: announceReady by the operator, noema-d3: the A1 builder's { kind: 'announceReady' } intent, sent by sendV4SessionOp). Counted from Ethereum, read on chain (siblingHoldingsUsdc).
      if (!deployed && usdc < MIN_DEPLOY_USDC && !(p.kind === 'activate' && p.grants?.[0]?.grant.oneAuthV4 && ((await this.siblingHoldingsUsdc(acc.ctx).catch(() => null)) ?? 0n) >= MIN_SIBLING_DEPLOY_USDC)) return { code: 'BELOW_DEPLOY_MINIMUM' }
      // otto/mamoru#140 (part2 #6): a Safe-paid transaction needs the ETH its fee was quoted at, or the relayer pays a revert (GS011).
      if (p.tx.refund && p.feeWei && (await this.client.getBalance({ address: live.safe })) < BigInt(p.feeWei)) return { code: 'SAFE_FEE_UNFUNDED' }
      let sim = await this.simulateOwner(this.client, live, deployed, data, create)
      if (sim.outcome === 'unavailable') {
        logErr(`[owner] ${acc.accountKey} ${p.kind} simulation unavailable:`, sim.why)
        if (deployed) sim = await this.callOwner(this.client, live, data, create)
        if (sim.outcome === 'unavailable') {
          // The signature is proven (off chain, or by the trusted providers): an unavailable simulation never stops it.
          logErr(`[owner] ${acc.accountKey} ${p.kind}:`, `proceeding on the verified signature${deployed ? '' : ' and the minimum balance (Safe not deployed)'}`)
          return null
        }
      }
      if (sim.outcome === 'ok') return null
      if (attempt >= 2) {
        logErr(`[owner] ${acc.accountKey} ${p.kind} would revert, nothing sent:`, sim.why)
        return { code: 'OWNER_TX_REVERTS' }
      }
      logErr(`[owner] ${acc.accountKey} ${p.kind} simulation reverts, retry ${attempt + 1}:`, sim.why)
      await Bun.sleep(this.retryMs)
    }
  }

  /** What the chain says about this execTransaction, from `client`: the relayer's sequence simulated, or an eth_call when the Safe is deployed and the simulation cannot run. A revert is asked again twice (lagging node). */
  private async groundTruth(client: PublicClient, live: LiveAccount, deployed: boolean, data: Hex): Promise<Outcome> {
    for (let attempt = 0; ; attempt++) {
      let sim = await this.simulateOwner(client, live, deployed, data)
      if (sim.outcome === 'unavailable' && deployed) sim = await this.callOwner(client, live, data)
      if (sim.outcome !== 'revert' || attempt >= 2) return sim
      await Bun.sleep(this.retryMs)
    }
  }

  /**
   * What a trusted provider's error may be reported as. It can carry its URL, or its host or key alone (`getaddrinfo ENOTFOUND
   * <key>.host`, `host/v2/<key>`, a body echoing the key): the boot's scrubber removes the secret parts of the trusted URLs
   * wherever they appear, after any URL-shaped word.
   */
  private trustedText(m: string): string {
    // Bounded before any pattern runs; the URL shapes are found by splitting, not by backtracking patterns.
    const out = scrubUrlShapes(m.slice(0, 4096))
    return (this.cfg.trustedScrub ? this.cfg.trustedScrub(out) : out).slice(0, 160)
  }

  /**
   * otto/mamoru#140 (part2 #5): whether a signature the off-chain verifier refused is valid on chain, decided by
   * independent providers. Any provider (the operator's own included) that sees the sequence revert refuses it. It
   * is proven only when at least two of MAMORU_RPC_TRUSTED, each with execTransaction returning true, agree; the
   * operator's own provider alone is `unproven`. Fewer than two answers is `unavailable` (retryable).
   */
  private async quorum(live: LiveAccount, data: Hex): Promise<Proof> {
    const { deployed } = await readSafeNonce(this.client, live.safe)
    const own = await this.groundTruth(this.client, live, deployed, data)
    if (own.outcome === 'revert') return own
    const trusted = this.cfg.trustedClients ?? []
    if (trusted.length < 2) return own.outcome === 'ok' ? { outcome: 'unproven', why: 'MAMORU_RPC_TRUSTED has fewer than two providers' } : own
    const answers = await Promise.all(trusted.map(async (t) => ({ label: t.label, a: await this.groundTruth(t.client, live, deployed, data).catch((e): Outcome => ({ outcome: 'unavailable', why: (e as Error).message.split('\n')[0] ?? 'error' })) })))
    const whyOf = (x: { a: Outcome }) => this.trustedText((x.a as { why?: string }).why ?? '')
    const revert = answers.find((x) => x.a.outcome === 'revert')
    if (revert) return { outcome: 'revert', why: `${revert.label}: ${whyOf(revert)}` }
    const ok = answers.filter((x) => x.a.outcome === 'ok').length
    const failed = answers.filter((x) => x.a.outcome !== 'ok').map((x) => `${x.label} ${whyOf(x)}`).join('; ')
    // otto/mamoru#601: keys of one provider domain are one opinion (one outage domain): a proof needs two distinct
    // provider domains (a label is `domain#n`, the same domain the proxy's witnesses are counted by).
    const okHosts = new Set(answers.filter((x) => x.a.outcome === 'ok').map((x) => x.label.replace(/#\d+$/, '').toLowerCase()))
    if (ok >= 2 && okHosts.size >= 2) return { outcome: 'ok' }
    if (ok >= 2) return { outcome: 'unavailable', why: `${ok} trusted keys proved it but only one provider domain (${[...okHosts][0]}): not independent${failed ? `; the others: ${failed}` : ''}` }
    return { outcome: 'unavailable', why: `${ok} of ${trusted.length} trusted providers proved it: ${failed}` }
  }

  /**
   * The mirror refused a signature the chain accepts. Loud on purpose: the mirror has a bug for this authenticator.
   * `shape` is already a closed, pre-vetted diagnostic shape (lengths, flags, a fixed set of key names — never a
   * key, a signature or a challenge/origin value), so it is embedded verbatim rather than passed through
   * `logErr`'s generic redaction: that path truncates at 160 chars and would otherwise cut the JSON off mid-object.
   */
  private mirrorMismatch(acc: AccountState, kind: OwnerKind, shape: unknown): void {
    this.mirrorMismatches++
    logErr(
      `[owner] OWNER_SIG_MIRROR_MISMATCH #${this.mirrorMismatches} ${acc.accountKey} ${kind}: off-chain check refused a signature the chain accepts; proceeding. shape ${JSON.stringify(shape)}`,
      undefined,
    )
  }

  /** The relayer's own sequence in one eth_simulateV1 block: the factory call when the Safe has no code, `create`'s proxy when the approving passkey has none, then execTransaction. */
  private async simulateOwner(client: PublicClient, live: LiveAccount, deployed: boolean, data: Hex, create: ApprovingSigner | null = null): Promise<Outcome> {
    const from = this.relayer.address
    const calls = [...(deployed ? [] : [{ from, ...deployCall(live) }]), ...(create ? [{ from, ...createSignerTx(create, this.cfg.registry) }] : []), { from, to: live.safe, data }]
    let res: SimCallResult[] | undefined
    let why = 'simulation unavailable'
    for (let i = 0; i < SIM_TRIES && !res; i++) {
      try {
        res = await simulateCalls(client, calls, await client.getBlockNumber({ cacheTime: 0 }))
      } catch (e) {
        why = (e as Error).message.split('\n')[0] ?? why
        if (i < SIM_TRIES - 1) await Bun.sleep(this.retryMs)
      }
    }
    if (!res) return { outcome: 'unavailable', why }
    const bad = res.findIndex((x) => x.status !== 'success')
    if (bad >= 0) return { outcome: 'revert', why: `${bad === res.length - 1 ? 'execTransaction' : bad === 0 && !deployed ? 'deploy' : 'createSigner'}: ${res[bad]!.error ?? res[bad]!.returnData}` }
    try {
      if (decodeFunctionResult({ abi: safeAbi, functionName: 'execTransaction', data: res.at(-1)!.returnData }) !== true) return { outcome: 'revert', why: 'execTransaction returned false' }
    } catch {
      return { outcome: 'revert', why: 'execTransaction returned no result' }
    }
    return { outcome: 'ok' }
  }

  /**
   * A plain eth_call of execTransaction from the relayer on a deployed Safe: a revert is a revert, anything else is
   * the provider. otto/mamoru#140 (part2 #5): an answer counts as ok only when it decodes to `true`; any other
   * result (empty, false, garbage) is a revert, never a pass.
   */
  private async callOwner(client: PublicClient, live: LiveAccount, data: Hex, create: ApprovingSigner | null = null): Promise<Outcome> {
    const ask = execCall(live.safe, data, create, this.cfg.registry)
    let why = 'eth_call unavailable'
    for (let i = 0; i < SIM_TRIES; i++) {
      try {
        const res = await client.call({ account: this.relayer.address, to: ask.to, data: ask.data })
        return ask.ok(res.data) ? { outcome: 'ok' } : { outcome: 'revert', why: 'execTransaction did not return true' }
      } catch (e) {
        if (isRevert(e)) return { outcome: 'revert', why: revertReason(e) }
        why = (e as Error).message.split('\n')[0] ?? why
        if (i < SIM_TRIES - 1) await Bun.sleep(this.retryMs)
      }
    }
    return { outcome: 'unavailable', why }
  }

  private usdcOf(safe: Address): Promise<bigint> {
    return this.client.readContract({ address: address('USDC', this.cfg.registry), abi: erc20Abi, functionName: 'balanceOf', args: [safe] })
  }

  /** otto/mamoru#140 (part2 #3): refuses a stale activation; synchronous, so nothing lands between it and what follows. */
  private assertFresh(acc: AccountState, p: Prepared): void {
    const stale = this.staleActivation(acc, p)
    if (stale) throw new HttpError(409, stale, stale === 'ALREADY_ACTIVE' ? 'the engine is already active for this account' : 'the account changed since this Start was prepared: prepare it again')
  }

  /** arm, under the account lock and after a last staleness check: a stale approval never replaces an armed one. */
  private armFresh(acc: AccountState, p: Prepared, signature: Hex): Promise<OpView> {
    return this.lock(acc.accountKey).run(async () => {
      this.assertFresh(acc, p)
      return this.arm(acc, p, signature)
    })
  }

  /** Stores the signed activation (0600 state file); the watcher executes it when USDC lands. */
  private arm(acc: AccountState, p: Prepared, signature: Hex): OpView {
    this.disarm(acc, 'ARMED_SUPERSEDED')
    this.armHold.delete(acc.accountKey)
    const op = this.newOp(acc, 'activate')
    op.code = 'ARMED'
    this.stash(acc, op, p)
    acc.armed = { opId: op.opId, tx: p.tx, safeTxHash: p.safeTxHash, signature, ...(p.signer ? { signer: p.signer } : {}), grants: p.grants ?? [], ...(p.remote ? { remote: p.remote } : {}), armedAt: now(), ...(p.capUsdc ? { capUsdc: p.capUsdc } : {}), ...(p.gen !== undefined ? { gen: p.gen } : {}), ...(p.reserveWei ? { reserveWei: p.reserveWei, reserveDeadline: p.reserveDeadline } : {}) }
    this.store.save()
    console.log(`[armed] ${acc.accountKey} ${op.opId} armed for ${acc.ctx.address} at Safe nonce ${p.tx.nonce}`)
    return { ...op }
  }

  /**
   * Puts an activation that could not be sent back to waiting armed, on the same op; it costs the owner nothing.
   * `tries` is what this attempt counts towards ARM_MAX_TRIES: none for a relayer short of ETH, one for a refusal.
   * Only while its execTransaction never went out (no hash on the op): once broadcast, it is the receipt's to settle.
   * A newer armed activation or an account that started meanwhile wins: this op is dropped as superseded.
   */
  private rearm(acc: AccountState, op: OpView, p: Prepared, signature: Hex, tries = 0): void {
    const current = acc.ops.find((o) => o.opId === op.opId)
    if (current?.txHash) return this.failOwner(acc, op, 'OWNER_TX_ERROR')
    if (acc.active || acc.armed) return this.patchOp(acc, op.opId, { state: 'failed', code: 'ARMED_SUPERSEDED' })
    acc.armed = { opId: op.opId, tx: p.tx, safeTxHash: p.safeTxHash, signature, ...(p.signer ? { signer: p.signer } : {}), grants: p.grants ?? [], ...(p.remote ? { remote: p.remote } : {}), armedAt: now(), ...(p.capUsdc ? { capUsdc: p.capUsdc } : {}), ...(p.gen !== undefined ? { gen: p.gen } : {}), ...(p.reserveWei ? { reserveWei: p.reserveWei, reserveDeadline: p.reserveDeadline } : {}), ...(tries || this.execTried.has(opKey(acc, op)) ? { tries, retryAt: retryAt(tries, this.execTried.has(opKey(acc, op))) } : {}), ...(this.execTried.has(opKey(acc, op)) ? { execSent: true } : {}) }
    this.armHold.delete(acc.accountKey)
    this.patchOp(acc, op.opId, { state: 'proposed', code: 'ARMED' })
    this.execTried.delete(opKey(acc, op))
    console.log(`[armed] ${acc.accountKey} ${op.opId} back to armed: ${tries ? 'the provider refused the transaction' : 'the relayer could not pay for it'}`)
  }

  /** Drops a pending armed activation, failing its op with `code` (and what `detail` adds to the op). */
  private disarm(acc: AccountState, code: string, detail: Partial<OpView> = {}): void {
    const a = acc.armed
    if (!a) return
    acc.armed = undefined
    this.patchOp(acc, a.opId, { state: 'failed', code, ...detail })
  }

  /** Every ARM_WATCH_MS: one pass over the armed accounts. */
  private async watchArmed(): Promise<void> {
    // otto/mamoru#523: an armed approval is executed by the relayer: never from a shadow.
    if (this.armStopped || this.cfg.shadow) return
    await scoped('armed', () => this.checkArmed())
    if (!this.armStopped) this.armTimer = setTimeout(() => this.watchArmed(), ARM_WATCH_MS)
  }

  /**
   * The USDC balance of every armed Safe in one Multicall3 request, whatever their number; executes the armed
   * activation once 0 < USDC <= cap. The batch only says who received something: the amount acted on is read
   * again, on its own, right before executing.
   */
  private async checkArmed(): Promise<void> {
    const at = Date.now()
    const due = Object.values(this.store.state.accounts).filter((a) => a.armed && this.armDue(a, at))
    // One request per BATCH_MAX_CALLS accounts, each on its own: a request that fails loses only its accounts, until the next pass.
    for (let i = 0; i < due.length && !this.armStopped; i += BATCH_MAX_CALLS) await this.checkArmedGroup(due.slice(i, i + BATCH_MAX_CALLS), at)
  }

  private async checkArmedGroup(armed: AccountState[], at: number): Promise<void> {
    const client = this.cfg.watchClient ?? this.client
    const batch = new Batch(client, multicall3Of(this.cfg.registry))
    const balances = armed.map((acc) => batch.add(contractRead(client, { address: address('USDC', this.cfg.registry), abi: erc20Abi, functionName: 'balanceOf', args: [acc.ctx.address as Address] })))
    try {
      await batch.run()
    } catch (e) {
      return logErr('[armed] balances', e)
    }
    for (const [i, acc] of armed.entries()) {
      if (!acc.armed || this.armStopped) continue
      try {
        // Counted as read only once the balance is known: a failed read is tried again on the next pass.
        const seen = await balances[i]!.need()
        this.armRead.set(acc.accountKey, at)
        if (seen === 0n) {
          // The money left, but an approval sent once may have landed first: it still reads its Safe nonce.
          if (acc.armed.execSent) await this.lock(acc.accountKey).run(() => this.fireArmed(acc, 0n))
          continue
        }
        // Something landed: until it is executed or dropped, this account is read every pass (retries included).
        this.armSeen.set(acc.accountKey, at)
        const usdc = await this.usdcOf(acc.ctx.address as Address)
        if (usdc === 0n) continue
        await this.lock(acc.accountKey).run(() => this.fireArmed(acc, usdc))
      } catch (e) {
        logErr(`[armed] ${acc.accountKey}`, e)
      }
    }
  }

  /**
   * Whether an armed Safe is read in this pass: every pass while its owner is around, then slower the longer
   * nothing happens. A clock set back (a last read or a last sighting in the future) reads it at once.
   */
  private armDue(acc: AccountState, at: number): boolean {
    const read = this.armRead.get(acc.accountKey)
    if (read === undefined || read > at) return true
    // Parked: nothing to read until the hold ends. A hold further away than the longest one is a clock set back.
    const hold = this.armHold.get(acc.accountKey)
    if (hold !== undefined && at < hold && hold - at <= ARM_PARKED_MS) return false
    const armedAt = Date.parse(acc.ops.find((o) => o.opId === acc.armed?.opId)?.updatedAt ?? '') || 0
    const idle = at - Math.max(armedAt, this.armSeen.get(acc.accountKey) ?? 0)
    const every = idle < ARM_FRESH_MS ? 0 : idle < ARM_DAY_MS ? ARM_IDLE_MS : ARM_STALE_MS
    // Over the RPC budget no armed Safe is read more than once a minute.
    return at - read >= (this.rpcOverBudget(at) ? Math.max(every, ARM_IDLE_MS) : every)
  }

  /**
   * Leaves an armed approval waiting for something only time or the owner changes: the watcher does not read its
   * Safe again for `ms`. An approval whose execTransaction went to a provider is still read once a minute, so a copy
   * that landed reaches reconciliation while findOwnerTx can find it.
   */
  private park(acc: AccountState, ms: number): void {
    this.armSeen.delete(acc.accountKey)
    this.armHold.set(acc.accountKey, Date.now() + (acc.armed?.execSent ? Math.min(ms, ARM_IDLE_MS) : ms))
  }

  /**
   * The Safe nonce an armed activation was signed for is spent. Its execTransaction never handed to a provider:
   * another owner transaction took the nonce, the activation is dropped. Handed over before: that copy may have
   * landed after all. The chain says which: the permission ids of a signed activation are its own (random salt), so
   * one of them enabled on the Safe means this activation executed, however long ago, and the account is started.
   * Otherwise the op fails as an unknown receipt and reconcileOwner has the last word.
   */
  private async nonceMoved(acc: AccountState, a: ArmedActivation, nonce: bigint): Promise<void> {
    // The owner approved again while the nonce was being read: that approval was signed for the nonce there is now.
    if (acc.armed?.opId !== a.opId) return
    console.log(`[armed] ${acc.accountKey} Safe nonce ${nonce} != armed ${a.tx.nonce}`)
    const op = acc.ops.find((o) => o.opId === a.opId)
    if (!a.execSent && !op?.txHash) return this.disarm(acc, 'ARMED_NONCE_MOVED')
    const permissionId = a.grants[0]?.permissionId
    if (op && permissionId) {
      const enabledAt = (blockNumber?: bigint) =>
        this.client.readContract({ address: address('SmartSession', this.cfg.registry), abi: smartSessionAbi, functionName: 'isPermissionEnabled', args: [permissionId, acc.ctx.address as Address], ...(blockNumber === undefined ? {} : { blockNumber }) })
      const enabled = await enabledAt()
      if (acc.armed?.opId !== a.opId) return
      if (enabled) {
        // The block it executed in, not the one it is noticed in: deposits and history are read from there. It is the
        // first block with the grant enabled, searched from just before the transaction was first handed over.
        const head = await this.client.getBlockNumber()
        const since = a.sentAt ?? (Date.parse(op.updatedAt) || Date.now())
        const back = this.spanBlocks(BigInt(Math.ceil(Math.max(0, Date.now() - since) / 1000))) + this.toBlocks(ACTIVATION_SEARCH_MARGIN_SECONDS)
        const floor = head > back ? head - back : 0n
        let block: bigint
        let depositsFrom: bigint | undefined
        // The head may come from a node behind the one that answered "enabled": the upper bound has to hold itself, or
        // the search (and an engine started on that head) would be looking at blocks before the execution. Stay armed
        // until the head has it, however many passes that takes; only a head that cannot be read at all counts below.
        let headHasIt: boolean | null = null
        try {
          headHasIt = await enabledAt(head)
        } catch {
          // no historical state: decided by the tries below
        }
        if (headHasIt === false) throw new Error(`grant enabled at latest but not at head ${head}: provider behind`)
        try {
          let lo = floor
          let hi = head
          if (headHasIt === null) throw new Error(`no state served for block ${head}`)
          if (await enabledAt(lo)) hi = lo
          while (lo + 1n < hi) {
            const mid = (lo + hi) / 2n
            if (await enabledAt(mid)) hi = mid
            else lo = mid
          }
          block = hi
          this.recoverFails.delete(acc.accountKey)
        } catch (e) {
          // No provider serves the state of those blocks (a long outage, no archive): tried again for a few passes,
          // then left to reconciliation as an unread receipt. Never started from grant state alone (I2).
          const fails = (this.recoverFails.get(acc.accountKey) ?? 0) + 1
          this.recoverFails.set(acc.accountKey, fails)
          if (fails < RECOVER_TRIES) throw e
          logErr('[alert]', `${acc.accountKey} ${a.opId} grants enabled but the block of its execution could not be read in ${fails} passes: left to reconciliation`)
          this.recoverFails.delete(acc.accountKey)
          block = -1n
        }
        // otto/mamoru#140 (I2): the grants enabled are not proof (the owner may enable the same sessions elsewhere).
        // The block where they were first enabled must hold the Safe's ExecutionSuccess of this approval's own Safe tx hash.
        const own = a.safeTxHash.toLowerCase()
        const proven =
          block >= 0n &&
          (await this.client.getLogs({ address: acc.ctx.address as Address, fromBlock: block, toBlock: block }).then(
            (ls) => ls.some((l) => l.topics[0] === EXECUTION_SUCCESS && l.topics[1]?.toLowerCase() === own),
            (e) => {
              logErr(`[armed] ${acc.accountKey} logs of block ${block} unreadable:`, e)
              return false
            },
          ))
        if (!proven) {
          if (acc.armed?.opId !== a.opId) return
          console.log(`[armed] ${acc.accountKey} ${a.opId} grants enabled but no ExecutionSuccess of its Safe tx hash at block ${block}: left to reconciliation`)
          acc.armed = undefined
          this.failOwner(acc, op, RECEIPT_UNKNOWN)
          this.reconcileSoon(acc)
          return
        }
        if (acc.armed?.opId !== a.opId) return
        console.log(`[armed] ${acc.accountKey} ${a.opId} executed on chain at block ${block} (ExecutionSuccess of its Safe tx hash): account started`)
        this.afterOwner(acc, { prepareId: `armed-${a.opId}`, accountKey: acc.accountKey, kind: 'activate', tx: a.tx, safeTxHash: a.safeTxHash, expires: 0, grants: a.grants, ...(a.remote ? { remote: a.remote } : {}), ...(a.capUsdc ? { capUsdc: a.capUsdc } : {}) }, { blockNumber: block } as TransactionReceipt, depositsFrom)
        return this.patchOp(acc, op.opId, { state: 'confirmed', code: 'EXEC_OK', block: Number(block) })
      }
    }
    acc.armed = undefined
    if (op) this.failOwner(acc, op, RECEIPT_UNKNOWN)
    this.reconcileSoon(acc)
  }

  private async fireArmed(acc: AccountState, usdc: bigint): Promise<void> {
    const a = acc.armed
    if (!a || acc.active) return this.disarm(acc, 'ALREADY_ACTIVE')
    // otto/mamoru#140 (part2 #3): armed before the account's last activation, stop or renewal: never run.
    if (this.staleActivation(acc, a) === 'ACTIVATION_STALE') return this.disarm(acc, 'ACTIVATION_STALE')
    // #333, review r2 of #235 (Opus P2-1): an account in the one-authorization scope runs only V4. A v1-v6 Start armed
    // before it entered the scope never runs (unless its approval was already sent once: that one goes to reconciliation);
    // the owner approves the V4 one, which replaces it.
    if (!a.execSent && this.oneAuthOnly(acc) && !a.grants[0]?.grant.oneAuthV4) return this.disarm(acc, 'ONE_AUTH_REQUIRED')
    // An op whose execTransaction went to a provider once reads its Safe nonce first, on every pass, before anything
    // can hold it (the wait between tries, budget, cap, relayer short): an attempt that landed after all must reach
    // reconciliation while its transaction is still recent.
    const tried = a.execSent === true
    const live = this.withApprover(acc, liveAccountFromContext(acc.ctx, this.cfg.registry), a.signer)
    if (tried) {
      const { deployed, nonce } = await readSafeNonce(this.client, live.safe)
      if (deployed && nonce !== a.tx.nonce) return this.nonceMoved(acc, a, nonce)
    }
    // otto/mamoru#15: its reserve swap at or near its deadline can never run. An approval never sent is dropped and the
    // owner asked for a new one (a failed start); one sent before goes on to executeOwner, which leaves it to the chain.
    if (!tried && a.reserveDeadline && reserveExpired(BigInt(a.reserveDeadline), BigInt(Math.floor(Date.now() / 1000)))) {
      console.log(`[armed] ${acc.accountKey} ${a.opId} gas reserve swap near its deadline, never sent: dropped, the owner approves again`)
      return this.disarm(acc, RESERVE_SWAP_EXPIRED)
    }
    // otto/mamoru#613: signed by a passkey's proxy, and the flag was turned off since: kept, not sent, until it is back on.
    if (a.signer?.kind === 'proxy' && !live.approver) return this.park(acc, ARM_CAP_HOLD_MS)
    // Nothing in the Safe: the look was only for the nonce of an approval already sent once.
    if (usdc === 0n) return
    // otto/mamoru#140: earlier grants still enabled on the Safe (STOP_FIRST): not run beside them, held until a stop.
    if (acc.superseded?.length) {
      logErr(`[armed] ${acc.accountKey} ${a.opId} held: ${acc.superseded.length} earlier grants still enabled (STOP_FIRST)`, undefined)
      return this.park(acc, ARM_CAP_HOLD_MS)
    }
    // A failed attempt is not tried again at once: the wait grows with the tries.
    if (a.retryAt !== undefined && Date.now() < a.retryAt) return this.park(acc, a.retryAt - Date.now())
    // Over its failure budget the account waits, armed: the budget is a pause on what the relayer pays, and the day
    // that frees it must not cost the owner a new signature.
    if (this.overBudget(acc)) return this.park(acc, ARM_BUDGET_HOLD_MS)
    // Over the cap the approval waits too: it runs if the excess leaves through a path that keeps the Safe nonce, or
    // the cap is raised. The app reads the excess from funding and offers the withdrawal.
    // otto/mamoru#212: the relayer deploys a Safe only for USDC on this chain; money elsewhere never stands in for it.
    if (usdc < MIN_DEPLOY_USDC && !(await readSafeNonce(this.client, live.safe)).deployed) return
    const cap = this.activationCap(acc, a.capUsdc)
    // otto/mamoru#212: counted across chains. The other chains unreadable: the approval waits, kept.
    // The whole of this chain (other tokens, positions, USDC in flight), read now; unreadable: the approval waits. Read
    // before the peers: on Monad they are asked with its block (otto/mamoru#332).
    const local = await this.localTotal(acc, live.safe).catch((e: unknown) => (logErr(`[armed] ${acc.accountKey} ${a.opId} held: Safe unreadable for the cap check`, e), null))
    if (local === null) return this.park(acc, ARM_RETRY_MS)
    const elsewhere = this.elsewhereOf(acc, await this.peerRead(acc, PEER_START_MAX_AGE_MS, this.coverOf(local.safe, local.block)), local)
    if (elsewhere === null) {
      logErr(`[armed] ${acc.accountKey} ${a.opId} held: the other chains could not be read (CAP_CHECK_UNAVAILABLE)`, undefined)
      return this.park(acc, ARM_RETRY_MS)
    }
    const total = local.total + elsewhere
    if (total > cap) {
      // otto/mamoru#360: over the cap its signature named, but within the account's current cap. The app measures the
      // current cap, so it offers no withdrawal and, with an approval armed, no Start: the money would sit with nothing
      // to press. This approval can never run as signed and a new one would: dropped, the owner approves again under the
      // current cap. An approval already sent once is left to reconciliation.
      if (!tried && total <= this.capFor(acc)) {
        console.log(`[armed] ${acc.accountKey} ${a.opId} over its signed cap ${fmtUsdc(cap)} (${fmtUsdc(total)}) but within the current ${fmtUsdc(this.capFor(acc))}: dropped, the owner approves again (APPROVAL_CAP_LOW)`)
        return this.disarm(acc, APPROVAL_CAP_LOW, { amountUsdc: total.toString(), capUsdc: cap.toString() })
      }
      const shown = acc.ops.find((o) => o.opId === a.opId)
      if (shown?.amountUsdc !== total.toString() || shown.capUsdc !== cap.toString()) this.patchOp(acc, a.opId, { amountUsdc: total.toString(), capUsdc: cap.toString() })
      return this.park(acc, ARM_CAP_HOLD_MS)
    }
    // The relayer cannot pay for it yet: stay armed, without using up a try. Waiting is not activity, so the watcher
    // slows down on this account as it does on an idle one, instead of reading it every pass.
    const selfFunded = BigInt(a.reserveWei ?? 0) > 0n
    if (!tried && !(await this.relayerCanActivate(acc, selfFunded))) return this.park(acc, ARM_IDLE_MS)
    const { deployed, nonce } = await readSafeNonce(this.client, live.safe)
    if (deployed && nonce !== a.tx.nonce) return this.nonceMoved(acc, a, nonce)
    // Too little to deploy a Safe for: stay armed and wait for more (funding reports deployMinUsdc).
    if (!deployed && usdc < MIN_DEPLOY_USDC) return
    if (tried && !(await this.relayerCanActivate(acc, selfFunded))) return this.park(acc, ARM_IDLE_MS)
    // A copy handed to a provider earlier may still be pending: while the relayer has a transaction not yet mined,
    // nothing is sent again. Mined, it shows in the Safe nonce above; dropped, the pending count falls back.
    if (tried && (await this.relayerHasPending())) return this.park(acc, ARM_RETRY_MS)
    // otto/mamoru#140: a full grant sweep right before it runs. Unreadable: held (GRANT_CHECK_UNAVAILABLE), tried
    // again on a later pass; earlier grants found enabled: held until a stop (STOP_FIRST).
    if (!(await this.enforceGrants(acc))) {
      logErr(`[armed] ${acc.accountKey} ${a.opId} held: grant check unavailable (GRANT_CHECK_UNAVAILABLE)`, undefined)
      return this.park(acc, ARM_RETRY_MS)
    }
    if (acc.superseded?.length) {
      logErr(`[armed] ${acc.accountKey} ${a.opId} held: ${acc.superseded.length} earlier grants still enabled (STOP_FIRST)`, undefined)
      return this.park(acc, ARM_CAP_HOLD_MS)
    }
    // The approval stays in the state file through the attempt: a restart in the middle must not lose it. It is
    // cleared when the account starts, or when the attempt ends in a failure that is final.
    this.patchOp(acc, a.opId, { code: undefined })
    console.log(`[armed] ${acc.accountKey} ${a.opId} deposit ${usdc} landed, executing`)
    const p: Prepared = { prepareId: `armed-${a.opId}`, accountKey: acc.accountKey, kind: 'activate', tx: a.tx, safeTxHash: a.safeTxHash, expires: Number.MAX_SAFE_INTEGER, ...(a.signer ? { signer: a.signer } : {}), grants: a.grants, ...(a.remote ? { remote: a.remote } : {}), ...(a.capUsdc ? { capUsdc: a.capUsdc } : {}), ...(a.gen !== undefined ? { gen: a.gen } : {}), ...(a.reserveWei ? { reserveWei: a.reserveWei, reserveDeadline: a.reserveDeadline } : {}) }
    const op = acc.ops.find((o) => o.opId === a.opId)!
    if (a.execSent) this.retried.add(opKey(acc, op))
    try {
      await this.execute(acc, live, p, a.signature, op)
    } catch (e) {
      // Transient RPC/relay failures keep the signed activation armed; the watcher retries it on the next pass.
      // A relayer short of ETH before the execTransaction went out is ours to fix, not the owner's: it does not use up a try.
      this.relayerBalanceCache = null
      const unsent = !acc.ops.find((o) => o.opId === op.opId)?.txHash
      const tries = (a.tries ?? 0) + (relayerShort(e) && unsent ? 0 : 1)
      logErr(`[armed] ${op.opId} attempt ${tries}:`, e)
      // Once the execTransaction went out it is never sent again: the receipt settles it (reconcileOwner reads it).
      // Nor when the answer may mean an earlier copy of it is already in a node (a transport retry after a lost reply).
      if (acc.active) return
      // The owner approved again while this attempt was out: that approval is the one that counts now.
      const current = acc.armed?.opId === op.opId
      if (!unsent || (this.execTried.has(opKey(acc, op)) && maybeBroadcast(e))) {
        if (current) acc.armed = undefined
        return this.failOwner(acc, op, 'OWNER_TX_ERROR')
      }
      if (!current) return
      // Never dropped for failing: past ARM_MAX_TRIES it is parked and tried again every ARM_PARKED_MS, and says so.
      if (tries >= ARM_MAX_TRIES && tries > (a.tries ?? 0)) logErr('[alert]', `${acc.accountKey} ${op.opId} failed ${tries} times, parked: next try in ${ARM_PARKED_MS / 60_000} min`)
      const handed = this.execTried.has(opKey(acc, op))
      acc.armed = { ...a, tries, retryAt: tries > (a.tries ?? 0) || handed ? retryAt(tries, handed) : undefined, execSent: a.execSent || handed || undefined }
      this.execTried.delete(opKey(acc, op))
      this.patchOp(acc, op.opId, { state: 'proposed', code: 'ARMED' })
      return
    }
    if (acc.active || acc.armed?.opId !== op.opId) return
    const ended = acc.ops.find((o) => o.opId === op.opId)
    if (ended?.state !== 'failed') return
    // The cap was met inside the attempt (a deposit landed meanwhile): same wait as above, the approval is kept.
    if ((ended.code === 'DEPOSIT_OVER_CAP' || ended.code === 'CAP_CHECK_UNAVAILABLE') && !ended.txHash) {
      this.patchOp(acc, op.opId, { state: 'proposed', code: 'ARMED' })
      return this.park(acc, ARM_CAP_HOLD_MS)
    }
    // Any other failure the attempt recorded is final for this signature.
    acc.armed = undefined
    this.store.save()
  }

  private newOp(acc: AccountState, kind: OpView['kind']): OpView {
    const op: OpView = { opId: `own-${++acc.seq}-${kind}`, kind, state: 'proposed', updatedAt: now() }
    // otto/mamoru#371: in the yield fee's scope as the op is recorded (see StoredOp.feeScoped).
    if (this.inScope(acc, 'yield_fee')) (op as StoredOp).feeScoped = true
    // When it was created, before anything is sent: the earliest its transaction can be on chain (findOwnerTx).
    ;(op as StoredOp).sentAt = Date.now()
    acc.ops.push(op)
    this.store.save()
    return op
  }

  /** Keeps on the op what a late receipt needs to apply the owner tx (grants, revokes) and what history shows (transfer). */
  private stash(acc: AccountState, op: OpView, p: Prepared): void {
    const o = op as StoredOp
    if ((p.kind === 'activate' || p.kind === 'renew') && p.grants) o.ownerGrants = p.grants
    if ((p.kind === 'activate' || p.kind === 'renew') && p.remote) o.ownerRemote = p.remote
    if ((p.kind === 'activate' || p.kind === 'renew') && p.capUsdc) o.capUsdc = p.capUsdc
    if ((p.kind === 'stop' || p.kind === 'renew') && p.revokes) o.revokes = p.revokes
    if (p.kind === 'stop' && p.returnHome) o.returnHome = p.returnHome.input
    if (p.kind === 'transfer' && p.monadSell) {
      o.monadSell = p.monadSell.input
      o.pool = MONAD_SELL_POOL
    }
    if (p.kind === 'renew' && p.extend) o.extend = true
    if (p.strategyMove) o.strategyMove = true
    // otto/mamoru#293: what a late receipt of a migration needs to apply it.
    if (p.kind === 'migrate-v4') {
      if (p.grants) o.ownerGrants = p.grants
      if (p.revokes) o.revokes = p.revokes
      if (p.removes) o.removes = p.removes
      if (p.capUsdc) o.capUsdc = p.capUsdc
      if (p.v4CapUsd) o.v4CapUsd = p.v4CapUsd
      o.migrateStep = p.step ?? 0
    }
    o.safeTxHash = p.safeTxHash
    o.safeNonce = p.tx.nonce.toString()
    // otto/mamoru#15: past this time (at a final block, Safe nonce unspent) the activation can never run (settleByNonce).
    if (p.kind === 'activate' && p.reserveDeadline) o.reserveDeadline = p.reserveDeadline
    if (p.meta) Object.assign(o, p.meta)
    this.store.save()
  }

  private patchOp(acc: AccountState, opId: string, patch: Partial<StoredOp>): void {
    const op = acc.ops.find((o) => o.opId === opId)
    if (!op) return
    Object.assign(op, patch, { updatedAt: now() })
    // otto/mamoru#456: an owner op changing state may settle the unresolved ones (a Safe nonce moved): no hold on the next pass.
    if (opId.startsWith('own-') && patch.state !== undefined) this.reconcileQuiet.delete(acc.accountKey)
    if (patch.state === 'failed' || patch.state === 'confirmed') {
      this.execTried.delete(opKey(acc, op))
      this.retried.delete(opKey(acc, op))
    }
    this.fundingMoved(acc)
    this.store.save()
  }

  private async execute(acc: AccountState, live: LiveAccount, p: Prepared, signature: Hex, op: OpView): Promise<void> {
    this.setBusy(acc, p.kind === 'activate' || p.kind === 'renew' || p.kind === 'migrate-v4' ? 'activating' : p.kind === 'stop' ? 'closing' : 'withdrawing')
    try {
      await this.executeOwner(acc, live, p, signature, op)
    } finally {
      this.busy.delete(acc.accountKey)
      // otto/mamoru#212: whatever an owner transfer or stop moved is not the engine's to put back above the cap.
      if (p.kind === 'transfer' || p.kind === 'stop') this.runners.get(acc.accountKey)?.engine.resetCapReinvest()
      this.fundingMoved(acc)
    }
  }

  /**
   * A retried activation that finds its Safe nonce spent, or its execTransaction reverting, may be looking at its own
   * earlier copy, executed behind an answer that said no. It fails as an unknown receipt with no hash, and
   * reconcileOwner reads the Safe's logs: the account is activated if that copy landed. Returns false for any other op.
   */
  private settleRetried(acc: AccountState, op: OpView, code: string): boolean {
    if (!this.retried.has(opKey(acc, op)) || !SPENT_NONCE_CODES.has(code)) return false
    console.log(`[armed] ${op.opId} retry met ${code}: left to reconciliation`)
    this.failOwner(acc, op, RECEIPT_UNKNOWN, { txHash: undefined })
    this.reconcileSoon(acc)
    return true
  }

  /**
   * otto/mamoru#15: an activation whose reserve swap can no longer be sent (at or near its deadline): nothing more is
   * sent for it. A copy an earlier attempt may have handed to a provider may have landed before the deadline: that op
   * is an unread receipt, settled from the chain (settleByNonce). Otherwise the owner approves again.
   */
  private async reserveExpiredOwner(acc: AccountState, op: OpView, p: Prepared): Promise<boolean> {
    if (p.kind !== 'activate' || !p.reserveDeadline || !reserveExpired(BigInt(p.reserveDeadline), await this.chainNow())) return false
    logErr(`[owner] ${op.opId} gas reserve swap near its deadline, not sent:`, { deadline: p.reserveDeadline })
    if (this.retried.has(opKey(acc, op)) || this.execTried.has(opKey(acc, op))) {
      this.failOwner(acc, op, RECEIPT_UNKNOWN, { txHash: undefined })
      this.reconcileSoon(acc)
    } else this.failOwner(acc, op, RESERVE_SWAP_EXPIRED)
    return true
  }

  /** Unix seconds: the later of this clock and the provider's head, so neither one lagging lets a stale swap through. */
  private async chainNow(): Promise<bigint> {
    const wall = BigInt(Math.floor(Date.now() / 1000))
    try {
      const { timestamp } = await this.client.getBlock()
      return timestamp > wall ? timestamp : wall
    } catch {
      return wall
    }
  }

  private async executeOwner(acc: AccountState, live: LiveAccount, p: Prepared, signature: Hex, op: OpView): Promise<void> {
    let activation: SponsorEntry | null = null
    // otto/mamoru#15: a reserve swap at or near its deadline reverts: nothing is reserved, simulated or sent for it.
    if (await this.reserveExpiredOwner(acc, op, p)) return
    // otto/mamoru#613: who signed it still approves, before anything is reserved. The proxy of the approving passkey is
    // created by the relayer too when it has no code: reserved with the rest.
    const approver = await this.approverForSend(live, p)
    if (approver.refusal) return this.settleRetried(acc, op, approver.refusal.code) ? undefined : this.failOwner(acc, op, approver.refusal.code)
    const signerGas = approver.create ? SIGNER_CREATE_GAS : 0n
    // A transaction its Safe pays gives the proxy's gas back only when it was in the fee the owner signed: one prepared for
    // another passkey does not have it, and past the sponsorship limits the relayer pays for nothing. Prepared again, it has.
    if (approver.create && p.tx.refund) {
      const { deployed } = await readSafeNonce(this.client, live.safe)
      if (p.tx.refund.baseGas < SAFE_PAID_BASE_GAS + (deployed ? 0n : DEPLOY_GAS) + SIGNER_CREATE_GAS) return this.failOwner(acc, op, 'SIGNER_NOT_IN_FEE')
    }
    // Under the account lock, right before anything is sent: what was true at submit may not be any more.
    if (this.strandedForHold(acc, p.kind, p)) return this.failOwner(acc, op, 'OWNER_OP_SETTLING')
    if (p.kind === 'renew') {
      await this.settleRenewals(acc)
      const no = this.renewRefusal(acc, op.opId)
      if (no) return this.failOwner(acc, op, no.code)
    }
    // otto/mamoru#140 (part2 #3): under the account lock, the last word on an activation: not on an account that runs,
    // nor once the account's owner generation moved past the one it was prepared (or armed) at.
    if (p.kind === 'activate') {
      // otto/mamoru#140 (#60): a Start's checks at submit ran outside this lock; the grant state may have changed since
      // (a reconciliation, a settle pass). Checked again here, under the lock, right before anything is sent.
      if (!(await this.enforceGrants(acc))) return this.failOwner(acc, op, 'GRANT_CHECK_UNAVAILABLE')
      if (acc.superseded?.length) return this.failOwner(acc, op, 'STOP_FIRST')
      if (acc.active) return this.failOwner(acc, op, 'ALREADY_ACTIVE')
      const stale = this.staleActivation(acc, p)
      if (stale) return this.failOwner(acc, op, stale)
      // Sol review #3: successful activations are bounded per Safe too, or activate/stop cycles drain the relayer.
      const at = Date.now()
      const done = recentSponsored(acc.sponsored, at).filter((e) => e.kind === 'activate')
      if (done.length >= ACTIVATIONS_PER_DAY) return this.failOwner(acc, op, 'ACTIVATION_LIMIT')
      // Sol review round 2 #1: and across all Safes, what the relayer spends on them (deploy, top-up, exec) is reserved
      // against the daily activation budget before anything is sent, so fresh Safes cannot drain it either.
      const price = await this.gasPrice()
      const { deployed } = await readSafeNonce(this.client, live.safe)
      // otto/mamoru#15: what the batch's own swap pays into the Safe (at least its minimum, or the whole transaction
      // reverts) counts as held: a self-funded activation reserves only its deploy and exec gas, never a top-up.
      const eth = (await this.client.getBalance({ address: live.safe })) + BigInt(p.reserveWei ?? 0)
      const target = this.cfg.policy.gasReserveWei + (await this.topUpMarginWei())
      const reserved = this.chargeActivation(acc, op.opId, ((deployed ? 0n : DEPLOY_GAS) + signerGas + ACTIVATE_TX_GAS) * price + (eth < target ? target - eth : 0n))
      if ('code' in reserved) return this.failOwner(acc, op, reserved.code)
      activation = reserved
    }
    // A Stop revokes what it was prepared with: a grant enabled since (a renewal that landed meanwhile) would stay on
    // the Safe with the account shown stopped. Prepare again (Sol review #2).
    if (p.kind === 'stop') {
      const stale = await this.stopStale(acc, live, p)
      if (stale) return this.failOwner(acc, op, stale)
    }
    const moved = await this.holdMoved(acc, p)
    if (moved) return this.failOwner(acc, op, moved)
    // part2 #6: a sponsored transaction is counted against the limits in one synchronous step (no await between the
    // check and the record) before anything is sent, deploy included; the reservation goes if nothing is spent after all.
    let sponsored: SponsorEntry | { code: string } | null = null
    if (p.sponsorKind) {
      const price = await this.gasPrice()
      // An undeployed Safe: the deploy is paid by the relayer too, reserved with the transaction (Sol review #4).
      const deployGas = ((await readSafeNonce(this.client, live.safe)).deployed ? 0n : DEPLOY_GAS) + signerGas
      sponsored = this.chargeSponsor(acc, p.sponsorKind, price, deployGas)
      // A revoke-only Stop over the stop limit by now is still an emergency revocation, within its own limit.
      if ('code' in sponsored && p.revokeOnly && p.sponsorKind === 'stop') sponsored = this.chargeSponsor(acc, 'revoke', price, deployGas)
    }
    if (sponsored && 'code' in sponsored) {
      if (activation) this.unchargeSponsor(acc, activation)
      return this.failOwner(acc, op, sponsored.code)
    }
    const spent: { any: boolean; deployWei?: bigint; deploySent?: boolean; deployMaxWei?: bigint; exec?: boolean } = { any: false }
    try {
      return await this.executeCharged(acc, live, p, signature, op, sponsored as SponsorEntry | null, spent, signerGas)
    } finally {
      if (sponsored && !spent.any && !this.execTried.has(opKey(acc, op))) this.unchargeSponsor(acc, sponsored)
      // The activation's reservation stays at its estimate once anything was sent (an upper bound: the top-up is in it).
      if (activation && !spent.any && !this.execTried.has(opKey(acc, op))) this.unchargeSponsor(acc, activation)
      // A Safe-paid transaction whose Safe the relayer deployed but whose exec never went out: no refund came back.
      // Its receipt lost (Sol review round 3 #1): the deploy is counted at the most it could cost, its gas limit at the
      // maxFeePerGas it was signed with when it was sent (round 4), not the SafeTx's earlier price.
      if (!sponsored && p.tx.refund && spent.deploySent && !spent.exec) this.recordSponsor(acc, p.kind as SponsoredKind, {} as TransactionReceipt, spent.deployWei ?? spent.deployMaxWei ?? DEPLOY_GAS * p.tx.refund.gasPrice)
    }
  }

  /**
   * Spec 018 RC-03: approverCheck of an approval about to be sent, as what it was signed. Owners or code that could not be
   * read are no answer: asked again, briefly, since one failed read is not worth an approval the owner has to give again;
   * then thrown as the retryable 503, so an approval that waits armed is kept, never failed for it.
   */
  private async approverForSend(live: LiveAccount, p: Pick<Prepared, 'signer'>): Promise<ApproverCheck> {
    for (let i = 1; ; i++) {
      const c = await this.approverCheck(live, p.signer?.kind ?? 'shared')
      if (c.refusal?.code !== 'OWNER_CHECK_UNAVAILABLE') return c
      if (i === APPROVER_TRIES) throw safeHttpError(503, 'OWNER_CHECK_UNAVAILABLE')
      await this.pause(APPROVER_RETRY_MS)
    }
  }

  /** Creates a passkey's proxy (createSigner). What it costs is counted like the Safe's deploy, a lost receipt at its most. */
  private async createSigner(signer: ApprovingSigner, spent: { any: boolean; deployWei?: bigint; deploySent?: boolean; deployMaxWei?: bigint }): Promise<boolean> {
    const before = spent.deployWei ?? 0n
    const { hash, receipt } = await this.relayer.send(createSignerTx(signer, this.cfg.registry), undefined, (maxFeeWei) => {
      spent.any = true
      spent.deploySent = true
      spent.deployMaxWei = (spent.deployMaxWei ?? 0n) + maxFeeWei
      spent.deployWei = undefined
    })
    if (receipt.gasUsed !== undefined && receipt.effectiveGasPrice !== undefined) spent.deployWei = before + receipt.gasUsed * receipt.effectiveGasPrice
    console.log(`[owner] signer ${signer.address} created tx ${hash} ${receipt.status}`)
    return receipt.status === 'success'
  }

  /**
   * Why a signed Stop is not sent, or null. A Stop revokes what it was prepared with: a grant this account records that it
   * does not revoke is STOP_STALE. otto/mamoru#428 (spec 014 RH-02): a return home is prepared from the sessions enabled
   * on chain, not from this account's record (which may name grants no longer enabled, never removed by it), so it is
   * judged against the chain again: any session SmartSession lists now that the signature does not remove is STOP_STALE;
   * the list unreadable, nothing is sent (GRANT_CHECK_UNAVAILABLE).
   */
  private async stopStale(acc: AccountState, live: LiveAccount, p: Pick<Prepared, 'revokes' | 'returnHome'>): Promise<'STOP_STALE' | 'GRANT_CHECK_UNAVAILABLE' | null> {
    const signed = new Set((p.revokes ?? []).map((id) => id.toLowerCase()))
    if (!p.returnHome) return this.stopRevokes(acc).some((id) => !signed.has(id.toLowerCase())) ? 'STOP_STALE' : null
    const listed = await this.listedEnabled(live)
    if (!listed) return 'GRANT_CHECK_UNAVAILABLE'
    return listed.some((id) => !signed.has(id.toLowerCase())) ? 'STOP_STALE' : null
  }

  private async executeCharged(acc: AccountState, live: LiveAccount, p: Prepared, signature: Hex, op: OpView, sponsored: SponsorEntry | null, spent: { any: boolean; deployWei?: bigint; deploySent?: boolean; deployMaxWei?: bigint; exec?: boolean }, signerGas: bigint): Promise<void> {
    const safe = live.safe
    // Before any relayer transaction: signature, guards and a simulation of everything about to be sent.
    const refusal = await this.preflight(acc, live, p, signature)
    if (refusal) return this.settleRetried(acc, op, refusal.code) ? undefined : this.failOwner(acc, op, refusal.code, refusal.detail)
    // A transfer may be the first owner tx of a Safe that never started (deposit over the cap): deploy it first too.
    if (p.kind === 'activate' || p.kind === 'transfer') {
      const { deployed } = await readSafeNonce(this.client, safe)
      if (!deployed) {
        this.setBusy(acc, 'deploying')
        const d = deployCall(live)
        // Spent from the moment the signed deploy goes to the provider (onSending), not before: a failure in the gas
        // estimate or the fee reads sends nothing (Sol review round 3 #2). From then on a lost receipt still counts.
        const { hash, receipt } = await this.relayer.send(d, undefined, (maxFeeWei) => {
          spent.any = true
          spent.deploySent = true
          spent.deployMaxWei = maxFeeWei
        })
        if (receipt.gasUsed !== undefined && receipt.effectiveGasPrice !== undefined) spent.deployWei = receipt.gasUsed * receipt.effectiveGasPrice
        console.log(`[owner] deploy ${safe} tx ${hash} ${receipt.status}`)
        if (receipt.status !== 'success') return this.failOwner(acc, op, 'DEPLOY_FAILED', { txHash: hash })
        this.setBusy(acc, p.kind === 'activate' ? 'activating' : 'withdrawing')
      }
    }
    // Spec 018 RC-05: the Safe asks the passkey's proxy whether it signed, so the proxy exists before the owner's transaction.
    // The factory's code is read here too: createSigner sent to an address with no code would succeed and create nothing.
    const approver = await this.approverForSend(live, p)
    if (approver.refusal) return this.settleRetried(acc, op, approver.refusal.code) ? undefined : this.failOwner(acc, op, approver.refusal.code)
    if (approver.create) {
      // Never paid unreserved: with no gas reserved its proxy had code then, so this answer is from a node behind, waited for
      // like one right after the creation (the Safe may just have been deployed for this approval: it is not dropped for it).
      if (signerGas && !(await this.createSigner(approver.create, spent))) return this.failOwner(acc, op, 'SIGNER_CREATE_FAILED')
      if (!(await signerSeen(this.client, approver.create, this.cfg.registry, this.pause))) throw safeHttpError(503, 'OWNER_CHECK_UNAVAILABLE')
    }
    // otto/mamoru#140 (part 1 #5): the nonce is read before the top-up, not after it, so a Safe whose nonce moved since
    // the preflight never receives the relayer's ETH for a transaction that can no longer run.
    const { nonce } = await readSafeNonce(this.client, safe)
    if (nonce !== p.tx.nonce) return this.settleRetried(acc, op, 'SAFE_NONCE_MOVED') ? undefined : this.patchOp(acc, op.opId, { state: 'failed', code: 'SAFE_NONCE_MOVED' })
    // otto/mamoru#618 (spec 020 HB-17): where the account's counters are before it first runs a policy that holds a token:
    // its hold book starts from them (openHoldBook). Without them nothing is sent: every op after this one must be known.
    if (!acc.holdBook && (p.kind === 'activate' || p.kind === 'renew') && this.holds(p.grants?.[0]?.grant.policyId)) {
      ;(op as StoredOp).holdFrom = await this.countersOf(acc, undefined, nonce)
      this.store.save()
    }
    if (p.kind === 'activate') {
      const target = this.cfg.policy.gasReserveWei + (await this.topUpMarginWei())
      // otto/mamoru#15: the batch's own swap fills the reserve (or the whole activation reverts): no top-up for it.
      const own = BigInt(p.reserveWei ?? 0)
      if (own > 0n) console.log(`[owner] ${op.opId} the batch buys the gas reserve: at least ${own} wei into ${safe}`)
      const eth = (await this.client.getBalance({ address: safe })) + own
      if (eth < target) {
        const { hash, receipt } = await this.relayer.send({ to: safe, value: target - eth, gas: 50_000n }, undefined, () => {
          spent.any = true
        })
        console.log(`[owner] top-up ${safe} +${target - eth} wei tx ${hash} ${receipt.status}`)
      }
    }
    const data = execData(p.tx, signature)
    // A load-balanced provider can answer from a lagging node: retry the static check before failing the op.
    for (let attempt = 0; ; attempt++) {
      try {
        // otto/mamoru#140 (part2 #5): only an execTransaction that returns true passes; anything else is a revert.
        const res = await this.client.call({ account: this.relayer.address, to: safe, data })
        if (!execReturnsTrue(res.data)) throw Object.assign(new Error('execution reverted: execTransaction did not return true'), { code: 3 })
        break
      } catch (e) {
        const why = revertReason(e)
        if (attempt >= 2) {
          if (!isRevert(e)) {
            // The provider could not answer; that is not a revert. The signature is proven, so the transaction goes out.
            logErr(`[owner] ${op.opId} eth_call unavailable, sending on the verified signature:`, why)
            break
          }
          logErr(`[owner] ${op.opId} simulation reverts:`, why)
          return this.settleRetried(acc, op, 'OWNER_TX_REVERTS') ? undefined : this.failOwner(acc, op, 'OWNER_TX_REVERTS')
        }
        logErr(`[owner] ${op.opId} simulation reverts, retry ${attempt + 1}:`, why)
        await Bun.sleep(this.retryMs)
      }
    }
    if (p.kind === 'activate') {
      // The balance is read again right before the send, so a deposit that landed since the prepare or the preflight is
      // counted. This narrows the window; it is not atomic: a deposit mined between this read and the activation still
      // gets through, and the chain itself enforces no account cap. Deposits to an account that is already running are
      // outside this check altogether (otto/mamoru#71).
      const usdc = await this.usdcOf(safe)
      // The relayer deploys a Safe only for USDC on this chain, whatever the account holds elsewhere (otto/mamoru#212).
      if (!(await readSafeNonce(this.client, safe)).deployed && usdc < MIN_DEPLOY_USDC) return this.failOwner(acc, op, 'BELOW_DEPLOY_MINIMUM')
      const cap = this.activationCap(acc, p.capUsdc)
      // otto/mamoru#212: the total across chains; a peer that cannot be read keeps it from running now.
      const start = await this.localTotal(acc, safe).then((local) => this.startTotal(acc, local)).catch(() => null)
      if (!start) {
        logErr(`[owner] ${op.opId} the other chains could not be read at send time, not activating`, undefined)
        return this.failOwner(acc, op, 'CAP_CHECK_UNAVAILABLE')
      }
      // #309 (c), review r2 of #235: a V4 activation counts its funds on Ethereum here too, read or not run.
      const there = p.grants?.[0]?.grant.oneAuthV4 ? await this.siblingForCap(acc) : 0n
      if (there === null) return this.failOwner(acc, op, 'CAP_CHECK_UNAVAILABLE')
      if (start.total + there > cap) {
        logErr(`[owner] ${op.opId} deposit over cap at send time, not activating:`, { usdc: (start.total + there).toString(), cap: cap.toString() })
        return this.failOwner(acc, op, 'DEPOSIT_OVER_CAP', { amountUsdc: (start.total + there).toString(), capUsdc: cap.toString() })
      }
    }
    // otto/mamoru#15: checked again right before the exec leaves (the deploy and the simulation took time).
    if (await this.reserveExpiredOwner(acc, op, p)) return
    // Keep the hash as soon as the tx is out: if the receipt poll fails, reconciliation reads it later.
    const sent = this.relayer.send(
      { to: safe, data },
      (h) => this.patchOp(acc, op.opId, { state: 'submitted', txHash: h }),
      (_maxFeeWei, signed?: { hash: Hex; nonce: number }) => {
        this.execTried.add(opKey(acc, op))
        // otto/mamoru#140: when a copy was really handed to a provider (the first and the latest), not when the op was
        // prepared or armed: findOwnerTx searches for its ExecutionSuccess from there.
        const so = op as StoredOp
        so.broadcastAt ??= Date.now()
        so.lastBroadcastAt = Date.now()
        // otto/mamoru#163: every copy of an activation or renewal, by hash, before it leaves.
        if (RELAYABLE_KINDS.has(p.kind) && signed) so.signedTxs = [...(so.signedTxs ?? []), { hash: signed.hash, nonce: signed.nonce }]
        this.store.save()
        // Written before the provider gets it: a restart from here on must know a copy may be out.
        if (acc.armed?.opId === op.opId && !acc.armed.execSent) {
          acc.armed.execSent = true
          acc.armed.sentAt = Date.now()
          this.store.save()
        }
      },
    )
    const { hash, receipt } = await sent
    spent.any = true
    spent.exec = true
    if (sponsored) this.settleSponsor(acc, sponsored, receipt, spent.deployWei ?? 0n)
    // A Safe-paid transaction that reverted (the Safe short of its fee by then, GS011) was paid by the relayer after
    // all: it counts against the account's limits like a sponsored one, so it cannot be repeated for free.
    else if (p.tx.refund && receipt.status !== 'success') this.recordSponsor(acc, p.kind as SponsoredKind, receipt, spent.deployWei ?? 0n)
    this.patchOp(acc, op.opId, { state: 'submitted', txHash: hash })
    const ok = receipt.status === 'success' && receipt.logs.some((l) => l.address.toLowerCase() === safe.toLowerCase() && l.topics[0] === EXECUTION_SUCCESS)
    console.log(`[owner] ${op.opId} tx ${hash} block ${receipt.blockNumber} ${ok ? 'ok' : 'FAILED'}`)
    // A second copy fails when the first one executed after all (the Safe nonce it was signed for is spent).
    if (!ok && this.settleRetried(acc, op, 'OWNER_TX_FAILED')) return
    // otto/mamoru#163: a reverted activation or renewal leaves its Safe nonce unspent, and the owner's signature can be
    // relayed by anyone until something else takes that nonce. Not final: an unread outcome that only the Safe nonce
    // moving settles (reconcileOwner), and a new approval of it is signed for that same nonce (hold), so only one runs.
    if (!ok && RELAYABLE_KINDS.has(p.kind)) {
      const copy = (op as StoredOp).signedTxs?.at(-1)
      if (copy) copy.reverted = true
      this.failOwner(acc, op, RECEIPT_UNKNOWN, { block: Number(receipt.blockNumber) })
      this.reconcileSoon(acc)
      return
    }
    if (!ok) return this.failOwner(acc, op, 'OWNER_TX_FAILED', { block: Number(receipt.blockNumber), ...(receipt.status === 'success' ? { nonceSpent: true } : {}) })
    if (p.kind === 'renew' && p.grants?.length) {
      // The same check as every other path that applies a renewal (otto/mamoru#140): its grants are read at the head.
      // A head not past the receipt yet cannot show a later removal; the receipt itself proves them enabled then. A
      // read that fails decides nothing: the op becomes an unread receipt (hash kept) and reconciliation reads again.
      const ids = p.grants.map((g) => g.permissionId)
      const cur = await this.renewalGrantsNow(acc, ids, receipt.blockNumber)
      if (cur === null) {
        this.patchOp(acc, op.opId, { state: 'failed', code: RECEIPT_UNKNOWN, block: Number(receipt.blockNumber) })
        this.reconcileSoon(acc)
        return
      }
      if (cur !== 'behind' && !cur.on.every(Boolean)) {
        this.partlyRevoked(acc, { opId: op.opId, revokes: p.revokes, extend: p.extend }, ids, cur.on, cur.block)
        return this.patchOp(acc, op.opId, { state: 'failed', code: 'RENEWAL_PARTLY_REVOKED', block: Number(receipt.blockNumber) })
      }
    }
    this.afterOwner(acc, p, receipt)
    this.patchOp(acc, op.opId, { state: 'confirmed', code: 'EXEC_OK', block: Number(receipt.blockNumber) })
  }

  /** `depositsFrom`: where deposits are read from when it is not the block of the receipt (a recovered activation). */
  private afterOwner(acc: AccountState, p: Prepared, receipt: TransactionReceipt, depositsFrom?: bigint): void {
    // otto/mamoru#140 (part2 #3): what the account's grants are changed: every activation prepared before is stale.
    if (p.kind !== 'transfer') acc.gen = (acc.gen ?? 0) + 1
    if (p.kind === 'activate') {
      acc.trusted = true
      acc.active = true
      acc.deactivated = undefined
      acc.sponsored = [...recentSponsored(acc.sponsored, Date.now()), { at: now(), wei: receipt.gasUsed !== undefined && receipt.effectiveGasPrice !== undefined ? (receipt.gasUsed * receipt.effectiveGasPrice).toString() : '0', kind: 'activate' }]
      // The approval ran: it is spent. One armed meanwhile for the same Safe nonce can no longer run.
      if (acc.armed?.opId === p.prepareId.replace(/^armed-/, '')) acc.armed = undefined
      else this.disarm(acc, 'ALREADY_ACTIVE')
      acc.grants = p.grants ?? []
      // The engine's own grants are never also in `superseded` (a renewal or stop revokes those).
      acc.superseded = unrevokedIds(acc.superseded ?? [], acc.grants.map((g) => g.permissionId))
      const ran = acc.policyId
      acc.policyId = p.grants?.[0]?.grant.policyId ?? this.cfg.policy.policyId
      this.openHoldBook(acc, ran)
      // #309 (a): an activation on V4 carries the Init's C and generation, as a migration does (afterMigration).
      if (p.grants?.[0]?.grant.oneAuthV4) acc.oneAuth = { ...acc.oneAuth, ...(p.v4CapUsd ? { capUsd: p.v4CapUsd } : {}), generation: '1' }
      // Unknown (a late receipt of an op from before spec 006): the default, the conservative side.
      acc.signedCapUsdc = p.capUsdc ?? LIVE_CAP_USDC.toString()
      acc.managedTokenIds = []
      // part2 #4: from this activation on, the positions this engine mints are the ones that count (sizingPositions).
      // The ones an earlier run minted (left by a bounded Stop) stay counted.
      acc.admittedTokenIds ??= []
      acc.depositsAfter = (depositsFrom ?? receipt.blockNumber).toString()
      acc.historyFromBlock = receipt.blockNumber.toString()
      acc.epoch++
      this.recordRemote(acc, p)
      this.store.save()
      this.startLoop(acc)
    } else if (p.kind === 'stop') {
      this.stopLoop(acc.accountKey)
      this.disarm(acc, 'STOPPED')
      // otto/mamoru#428: a return home's burn is recorded from its own receipt (recordReturnBurns), whichever path settled it.
      queueMicrotask(() => void this.afterReturnHome(acc).catch((e: unknown) => logErr(`[return] ${acc.accountKey} burn not recorded yet:`, e)))
      acc.active = false
      this.closeHoldBook(acc)
      acc.revoked.push(...(p.revokes ?? []))
      acc.superseded = unrevoked(acc, p.revokes ?? [])
      acc.grants = []
      acc.managedTokenIds = []
      this.store.save()
    } else if (p.kind === 'migrate-v4') {
      this.afterMigration(acc, p, receipt)
    } else if (p.kind === 'renew') {
      const gone = new Set((p.revokes ?? []).map((id) => id.toLowerCase()))
      const kept = (ids: Hex[]) => ids.filter((id) => !gone.has(id.toLowerCase()))
      acc.revoked.push(...(p.revokes ?? []))
      if (acc.active && p.grants?.length) {
        // The engine works with the renewed grants from here on: positions, deposits and history stay as they are.
        // What the transaction did not revoke of the old ones stays enabled until it lapses: remembered for a stop.
        // An extension adds its grants to the ones the engine has; one of the same name (never expected: it is built
        // on the missing ones) replaces the old, which stays enabled and is remembered the same way.
        const names = new Set(p.grants.map((g) => g.name))
        const replaced = p.extend ? acc.grants.filter((g) => names.has(g.name)) : acc.grants
        acc.superseded = kept([...(acc.superseded ?? []), ...replaced.map((g) => g.permissionId)])
        acc.grants = p.extend ? [...acc.grants.filter((g) => !names.has(g.name)), ...p.grants] : p.grants
        if (!p.extend) acc.signedCapUsdc = p.capUsdc ?? LIVE_CAP_USDC.toString()
        // Spec 007 T7: a full renewal into v4 grants moves the account to their policy (the move from v2/v3). Read from
        // the grants themselves, so a late receipt (settleRenewals, reconcileOwner) applies it the same way.
        const first = p.grants[0]?.grant
        if (!p.extend && first?.requiresActionPolicy && first.policyId !== acc.policyId) {
          console.log(`[v4] ${acc.accountKey} moved from ${acc.policyId ?? LEGACY_POLICY} to ${first.policyId}`)
          const ran = acc.policyId
          acc.policyId = first.policyId
          this.openHoldBook(acc, ran)
        }
        acc.superseded = unrevokedIds(acc.superseded ?? [], acc.grants.map((g) => g.permissionId))
        // The engine restarts on these grants and must not look at the chain from before they were enabled.
        acc.grantsFromBlock = receipt.blockNumber.toString()
        acc.epoch++
        this.recordRemote(acc, p)
        this.store.save()
        this.startLoop(acc)
      } else {
        // It landed on an account that is no longer running (the checks before the send make this a late receipt
        // at most): the grants it enabled are on the Safe with no engine using them. Remembered, so the next stop
        // revokes them.
        acc.superseded = kept([...(acc.superseded ?? []), ...(p.grants ?? []).map((g) => g.permissionId)])
        this.store.save()
      }
    } else {
      // The Safe nonce moved, so an activation signed earlier can never run: drop it and let the app ask for a fresh Start.
      this.disarm(acc, 'ARMED_SUPERSEDED')
    }
  }

  // ---- owner side: late receipts -------------------------------------------

  /** Background pass (throttled, under the account lock): owner ops failed only because the receipt poll failed. */
  private reconcileSoon(acc: AccountState): void {
    // otto/mamoru#523: owner ops are settled by the live operator; a shadow never acts on them.
    if (this.cfg.shadow || !this.unresolved(acc)) return
    const last = this.reconciled.get(acc.accountKey) ?? 0
    if (Date.now() - last < RECONCILE_EVERY_MS) return this.reconcileLater(acc)
    if (this.reconcileHeld(acc)) return this.reconcileLater(acc)
    this.reconciled.set(acc.accountKey, Date.now())
    const before = this.unresolvedSig(acc)
    this.lock(acc.accountKey)
      .run(() => scoped('reconcile', () => this.reconcileOwner(acc)))
      .catch((e) => logErr(`[reconcile] ${acc.accountKey}`, e))
      .finally(() => {
        // A pass that threw concluded nothing either.
        this.noteReconciled(acc, before)
        this.reconcileLater(acc, true)
      })
  }

  /** otto/mamoru#456: the unresolved owner ops as they stand (ids and codes): a pass that leaves it unchanged concluded nothing. */
  private unresolvedSig(acc: AccountState): string {
    return acc.ops
      .filter((o) => o.opId.startsWith('own-') && o.state === 'failed' && (o.code === RECEIPT_UNKNOWN || (o.kind === 'renew' && o.code === 'RENEWAL_UNPROVEN')))
      .map((o) => `${o.opId}:${o.code}`)
      .join(',')
  }

  /** otto/mamoru#456: a pass that concluded nothing doubles the hold (from the retry wait, at most RECONCILE_QUIET_MAX_MS); one that did ends it. */
  private noteReconciled(acc: AccountState, before: string): void {
    const sig = this.unresolvedSig(acc)
    if (!sig || sig !== before) return void this.reconcileQuiet.delete(acc.accountKey)
    const had = this.reconcileQuiet.get(acc.accountKey)
    const delay = had?.sig === sig ? Math.min(had.delay * 2, RECONCILE_QUIET_MAX_MS) : this.reconcileRetryMs
    this.reconcileQuiet.set(acc.accountKey, { sig, delay, until: Date.now() + delay })
  }

  /** otto/mamoru#456: held after passes that concluded nothing, for these same ops. A hold further away than the longest one is a clock set back: not held. */
  private reconcileHeld(acc: AccountState): boolean {
    const q = this.reconcileQuiet.get(acc.accountKey)
    if (!q || q.sig !== this.unresolvedSig(acc)) return false
    const left = q.until - Date.now()
    return left > 0 && left <= RECONCILE_QUIET_MAX_MS
  }

  /** Owner ops whose outcome is still being asked: unread receipts, and renewals not proven yet. */
  private unresolved(acc: AccountState): boolean {
    return acc.ops.some((o) => o.opId.startsWith('own-') && o.state === 'failed' && (o.code === RECEIPT_UNKNOWN || (o.kind === 'renew' && o.code === 'RENEWAL_UNPROVEN')))
  }

  /**
   * otto/mamoru#140: while an account has unresolved owner ops, reconciliation runs again on its own, not only when
   * a request comes in: after reconcileRetryMs, doubling up to reconcileRetryMaxMs (an RPC outage is waited out without
   * hammering it). Nothing left unresolved: the timer and its backoff are dropped. Only a pass that ran (afterPass)
   * doubles the wait: a call that found it throttled or held keeps the current step (otto/mamoru#456).
   */
  private reconcileLater(acc: AccountState, afterPass = false): void {
    const key = acc.accountKey
    const t = this.reconcileTimers.get(key)
    if (!this.unresolved(acc) || this.shutDown) {
      if (t?.timer) clearTimeout(t.timer)
      this.reconcileTimers.delete(key)
      return
    }
    if (t?.timer) return
    const delay = !t ? this.reconcileRetryMs : afterPass ? Math.min(t.delay * 2, this.reconcileRetryMaxMs) : t.delay
    // otto/mamoru#456: never before a hold ends (the timer would only find it held). A timer that fired just short of
    // it (Date.now rounding) waits out only the rest.
    const q = this.reconcileHeld(acc) ? this.reconcileQuiet.get(key)! : undefined
    const left = q ? q.until - Date.now() : 0
    const wait = q ? (afterPass ? Math.max(delay, left) : left) : delay
    const timer = setTimeout(() => {
      const e = this.reconcileTimers.get(key)
      if (e) e.timer = null
      this.reconciled.delete(key)
      this.reconcileSoon(acc)
    }, wait)
    ;(timer as { unref?: () => void }).unref?.()
    this.reconcileTimers.set(key, { timer, delay })
  }

  /** Reads every owner op marked failed with an unknown receipt; a tx that executed becomes confirmed with its side effects. */
  async reconcileOwner(acc: AccountState): Promise<void> {
    const safe = (acc.ctx.address as string).toLowerCase()
    // An unproven renewal too (otto/mamoru#140): asked again until its receipt or log answers for good.
    for (const op of acc.ops.filter((o) => o.opId.startsWith('own-') && o.state === 'failed' && (o.code === RECEIPT_UNKNOWN || (o.kind === 'renew' && o.code === 'RENEWAL_UNPROVEN')))) {
      // otto/mamoru#457: nothing kept to match on chain (no receipt, log or nonce can ever answer for it): settled with a
      // reason once UNKNOWN_STOP_MS old, so a stop among them still counts as in flight for as long as it did before.
      if (op.code === RECEIPT_UNKNOWN && untraceable(op as StoredOp)) {
        if (Date.now() - (Date.parse(op.updatedAt) || 0) < UNKNOWN_STOP_MS) continue
        console.log(`[reconcile] ${op.opId} ${OWNER_TX_UNTRACEABLE}: no tx hash, Safe tx hash or Safe nonce was kept; nothing on chain can be matched to it`)
        this.patchOp(acc, op.opId, { code: OWNER_TX_UNTRACEABLE })
        continue
      }
      let found: { hash: Hex; block: number; ok: boolean; spent?: boolean } | null = null
      const receipt = op.txHash ? await this.receiptOf(op.txHash as Hex) : null
      if (receipt) {
        // The Safe's ExecutionSuccess must carry the Safe tx hash this op was signed for, when one is kept (otto/mamoru#140).
        const own = (op as StoredOp).safeTxHash?.toLowerCase()
        const ok = receipt.status === 'success' && receipt.logs.some((l) => l.address.toLowerCase() === safe && l.topics[0] === EXECUTION_SUCCESS && (!own || l.topics[1]?.toLowerCase() === own))
        found = { hash: receipt.transactionHash, block: Number(receipt.blockNumber), ok, spent: receipt.status === 'success' }
      } else if (!(RELAYABLE_KINDS.has(op.kind) && (op as StoredOp).safeNonce !== undefined && (op as StoredOp).safeTxHash)) {
        try {
          found = await this.findOwnerTx(acc, op)
        } catch (e) {
          // otto/mamoru#528: its finalized history could not be read (logged once): left as it is for the next pass.
          if (e instanceof OwnerLogDeferred) continue
          throw e
        }
      }
      // (An activation or renewal with its Safe nonce and Safe tx hash kept is read through executionAt below: no log
      // search while its nonce is unspent, a bounded one otherwise.)
      // otto/mamoru#163: a reverted activation or renewal is not final: its Safe nonce is unspent and anyone may relay its
      // signature. A renewal stays an unread receipt for settleRenewals (applied only once proven; its grants revoked by
      // the next renewal or stop meanwhile). An activation is settled by its Safe nonce (settleByNonce).
      // A renewal not proven by its own receipt (reverted, unreadable, missing; or recorded RENEWAL_UNPROVEN earlier):
      // its ExecutionSuccess in any transaction applies it (anyone may have relayed it). Not found: left as it is.
      // otto/mamoru#293 (review of #202 r2): a migration is relayable too (its signature stays valid while its Safe nonce is
      // unspent): proven by its ExecutionSuccess in whatever transaction carried it, as a renewal is.
      if (!found?.ok && (op.kind === 'renew' || op.kind === 'migrate-v4') && (op as StoredOp).safeTxHash) {
        const v = await this.executionAt(acc, op as StoredOp)
        if (!v?.ran) continue
        found = { ...v.ran, ok: true }
      }
      // An activation not proven by its own receipt (reverted, or not readable, or not found): settled by the Safe
      // nonce whenever it has moved past its own, by its ExecutionSuccess in whatever transaction carried it.
      if (!found?.ok && op.kind === 'activate' && (op as StoredOp).safeNonce !== undefined) {
        const s = await this.settleByNonce(acc, op as StoredOp)
        if (s === 'open') continue
        if ('close' in s) {
          console.log(`[reconcile] ${op.opId} ${s.close}: ${s.close === RESERVE_SWAP_EXPIRED ? `Safe nonce still ${(op as StoredOp).safeNonce} at final block ${s.block}, past the reserve swap's deadline` : `Safe nonce past ${(op as StoredOp).safeNonce}, not by this Safe tx`}`)
          if (s.spentBy) (op as StoredOp).spentBy = s.spentBy
          this.patchOp(acc, op.opId, { code: s.close, ...(found ? { txHash: found.hash } : {}), ...(s.block !== undefined ? { block: s.block } : {}), ...(s.close === 'OWNER_TX_FAILED' ? { nonceSpent: true } : {}) })
          continue
        }
        found = s
      }
      if (!found) continue
      const { hash, block } = found
      if (!found.ok) {
        console.log(`[reconcile] ${op.opId} tx ${hash} did not execute`)
        this.patchOp(acc, op.opId, { code: 'OWNER_TX_FAILED', txHash: hash, block, ...(found.spent ? { nonceSpent: true } : {}) })
        continue
      }
      const i = acc.ops.indexOf(op)
      const later = (kind: OpView['kind']) => acc.ops.slice(i + 1).some((o) => o.opId.startsWith('own-') && o.kind === kind && o.state === 'confirmed')
      if (op.kind === 'exit' && !later('activate')) {
        this.stopLoop(acc.accountKey)
        this.disarm(acc, 'STOPPED')
        acc.active = false
        this.closeHoldBook(acc)
        const revokes = op.revokes ?? acc.grants.map((g) => g.permissionId)
        acc.revoked.push(...revokes.filter((r) => !acc.revoked.includes(r)))
        // Grants enabled after this stop (a renewal once it no longer counted as in flight) are still on the Safe.
        acc.superseded = unrevoked(acc, revokes)
        acc.grants = []
        acc.managedTokenIds = []
        // Proven now: the account was stopped by this very stop, not by grants revoked elsewhere.
        if (acc.deactivated?.opId === op.opId) acc.deactivated = undefined
        this.store.save()
      } else if (op.kind === 'activate') {
        if (!op.ownerGrants) {
          console.log(`[reconcile] ${op.opId} landed but its grants were not kept; left as is`)
          continue
        }
        if (!later('exit') && !acc.active) {
          const r = receipt ?? ({ blockNumber: BigInt(block) } as TransactionReceipt)
          this.afterOwner(acc, { prepareId: op.opId, accountKey: acc.accountKey, kind: 'activate', tx: undefined as never, safeTxHash: '0x', expires: 0, grants: op.ownerGrants, ...(op.ownerRemote ? { remote: op.ownerRemote } : {}), ...(op.capUsdc ? { capUsdc: op.capUsdc } : {}) }, r)
        } else {
          // It ran but is not the account's approval: its grants are enabled with no engine using them. Remembered, so a stop revokes them.
          const known = new Set([...acc.revoked, ...acc.grants.map((g) => g.permissionId)].map((id) => id.toLowerCase()))
          acc.superseded = [...new Set([...(acc.superseded ?? []), ...op.ownerGrants.map((g) => g.permissionId).filter((id) => !known.has(id.toLowerCase()))])]
          this.store.save()
        }
      }
      else if (op.kind === 'migrate-v4' && op.ownerGrants && !later('exit')) {
        // otto/mamoru#293: a migration whose receipt was not read when it ran: applied now, as afterOwner would have.
        this.afterOwner(acc, { prepareId: op.opId, accountKey: acc.accountKey, kind: 'migrate-v4', tx: undefined as never, safeTxHash: '0x', expires: 0, grants: op.ownerGrants, revokes: op.revokes, removes: op.removes, step: op.migrateStep === 1 ? 1 : 0, ...(op.capUsdc ? { capUsdc: op.capUsdc } : {}), ...(op.v4CapUsd ? { v4CapUsd: op.v4CapUsd } : {}) }, receipt ?? ({ blockNumber: BigInt(block) } as TransactionReceipt))
      }
      else if (op.kind === 'renew' && op.ownerGrants && later('exit')) {
        // It landed, and a stop came after it: whatever that stop did not revoke of its grants is still enabled.
        const revokedNow = new Set(acc.revoked.map((id) => id.toLowerCase()))
        acc.superseded = [...new Set([...(acc.superseded ?? []), ...op.ownerGrants.map((g) => g.permissionId).filter((id) => !revokedNow.has(id.toLowerCase()))])]
        this.store.save()
      } else if (op.kind === 'renew' && op.ownerGrants && (later('renew') || later('activate'))) {
        // A later renewal or Start was applied without knowing this one had run: never applied over it (that would
        // put the engine back on this one's grants); what it did not revoke is still enabled, remembered for a stop.
        const revokedNow = new Set(acc.revoked.map((id) => id.toLowerCase()))
        acc.superseded = [...new Set([...(acc.superseded ?? []), ...op.ownerGrants.map((g) => g.permissionId).filter((id) => !revokedNow.has(id.toLowerCase()))])]
        this.store.save()
      } else if (op.kind === 'renew' && op.ownerGrants) {
        // Proven to have run, but applied only if every one of its grants is still enabled now (otto/mamoru#140): one
        // removed since must not restart the engine on it. Unreadable now: left as an unread receipt, asked again.
        const ids = op.ownerGrants.map((g) => g.permissionId)
        const cur = await this.renewalGrantsNow(acc, ids, BigInt(block))
        if (!cur || cur === 'behind') continue
        if (!cur.on.every(Boolean)) {
          this.partlyRevoked(acc, op, ids, cur.on, cur.block)
          this.patchOp(acc, op.opId, { state: 'failed', code: 'RENEWAL_PARTLY_REVOKED', txHash: hash, block })
          continue
        }
        this.afterOwner(acc, { prepareId: op.opId, accountKey: acc.accountKey, kind: 'renew', tx: undefined as never, safeTxHash: '0x', expires: 0, grants: op.ownerGrants, ...(op.ownerRemote ? { remote: op.ownerRemote } : {}), revokes: op.revokes, extend: op.extend, ...(op.capUsdc ? { capUsdc: op.capUsdc } : {}) }, receipt ?? ({ blockNumber: BigInt(block) } as TransactionReceipt))
      }
      console.log(`[reconcile] ${op.opId} tx ${hash} landed at block ${block}, confirmed`)
      this.patchOp(acc, op.opId, { state: 'confirmed', code: 'EXEC_OK', txHash: hash, block })
    }
    await this.enforceGrants(acc)
  }

  /** The receipt, or null when the provider does not serve it after a few tries (lagging node, or publicnode's archive gate). */
  private async receiptOf(hash: Hex): Promise<TransactionReceipt | null> {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await this.client.getTransactionReceipt({ hash })
      } catch (e) {
        logErr(`[reconcile] receipt ${hash.slice(0, 10)}, retry ${attempt + 1}:`, e)
        await Bun.sleep(1_500)
      }
    }
    return null
  }

  /**
   * Without a receipt: the Safe's ExecutionSuccess log of the op's own Safe tx hash. Only an owner execTransaction
   * emits it (engine userOps run through the module), so the log proves the tx executed. otto/mamoru#140: searched
   * from the block it was first handed to a provider around (broadcastAt; else sentAt, else its time) up to the head,
   * at most OWNER_LOG_SEARCH_BLOCKS (a block budget) past the latest handover (lastBroadcastAt), in pages of OWNER_LOG_PAGE_BLOCKS sent one after another and filtered by that Safe tx hash, so
   * a transaction that landed late (sent, its hash lost in a timeout) is still found. The Safe tx hash alone is the
   * match, in any transaction (otto/mamoru#163: the owner's signature can be relayed by anyone). `anyTx`: searched to
   * the head (the Safe nonce is past the op's). Without a Safe tx hash (an op stored before it was kept): only the old
   * narrow window around its time, and the log of the op's own relayer transaction, or nothing.
   * otto/mamoru#528: the part of the search at or below the finalized block is one request, and what it proved empty is
   * kept (op.ownerLogScan) so no later pass reads it again; only the blocks above finalized are paged. When the
   * finalized part cannot be read it throws OwnerLogDeferred (logged once), never pages it instead.
   */
  private async findOwnerTx(acc: AccountState, op: StoredOp, opts: { anyTx?: boolean; toBlock?: bigint } = {}): Promise<{ hash: Hex; block: number; ok: boolean } | null> {
    // otto/mamoru#528: without a Safe tx hash and without a tx hash nothing the window below could hold is ever taken
    // for it (the answer is null whatever the logs say): it is not read.
    if (!op.safeTxHash && !op.txHash) return null
    const head = await this.client.getBlock()
    // From the first time a copy was handed to a provider (an armed Start may wait days between prepare and send),
    // else its creation, else its time; to a day past the latest handover.
    const blockAt = (ms: number) => {
      const t = BigInt(Math.floor(ms / 1000))
      const lag = head.timestamp > t ? this.spanBlocks(head.timestamp - t) : 0n
      return head.number > lag ? head.number - lag : 0n
    }
    const at = blockAt(op.broadcastAt ?? op.sentAt ?? Date.parse(op.updatedAt))
    const slack = this.toBlocks(SEARCH_SLACK_SECONDS)
    const fromBlock = at > slack ? at - slack : 0n
    const lastAt = blockAt(op.lastBroadcastAt ?? op.broadcastAt ?? op.sentAt ?? Date.parse(op.updatedAt))
    const own = op.safeTxHash?.toLowerCase() as Hex | undefined
    if (!own) {
      const toBlock = at + 10n < head.number ? at + 10n : head.number
      const logs = (await this.client.getLogs({ address: acc.ctx.address as Address, fromBlock, toBlock })).filter((l) => l.topics[0] === EXECUTION_SUCCESS && l.transactionHash)
      if (op.txHash) {
        const l = logs.find((x) => x.transactionHash!.toLowerCase() === op.txHash!.toLowerCase())
        return l ? { hash: l.transactionHash!, block: Number(l.blockNumber), ok: true } : null
      }
      return null
    }
    // `anyTx` (otto/mamoru#163): the Safe nonce is past this op's, so its Safe tx ran by now or never will: searched to
    // the head, in whatever transaction carried it.
    // `toBlock`: exactly to that block (a pinned view, executionAt), whatever this head says.
    const last = opts.toBlock ?? (!opts.anyTx && lastAt + OWNER_LOG_SEARCH_BLOCKS < head.number ? lastAt + OWNER_LOG_SEARCH_BLOCKS : head.number)
    const logs: Awaited<ReturnType<PublicClient['getLogs']>> = []
    const read = async (from: bigint, to: bigint) => {
      const page = await this.client.getLogs({ address: acc.ctx.address as Address, event: EXECUTION_SUCCESS_EVENT, args: { txHash: own }, fromBlock: from, toBlock: to } as never)
      // ExecutionSuccess(bytes32 indexed txHash, uint256 payment): checked here too, whatever the provider filtered.
      logs.push(...(page as typeof logs).filter((l) => l.topics[0] === EXECUTION_SUCCESS && l.transactionHash && l.topics[1]?.toLowerCase() === own))
    }
    // otto/mamoru#528: what an earlier pass proved empty at or below a finalized block (same Safe tx hash, a search
    // that started no later than this one) is not read again. The checkpoint only ever extends contiguously: the read
    // starts right past it, even when that is before this search's own start (a gap left by the block estimate's
    // drift is read, never skipped), so every block of [from, to] was read.
    const cp = op.ownerLogScan?.safeTxHash.toLowerCase() === own && BigInt(op.ownerLogScan.from) <= fromBlock ? op.ownerLogScan : undefined
    let start = cp ? BigInt(cp.to) + 1n : fromBlock
    if (start <= last) {
      // At or below the finalized block, one request (the proxy reads finalized history from HyperSync and spot-checks
      // it): no reorg reaches it, so an empty answer is kept as the checkpoint. If it cannot be read, nothing is paged
      // instead: the op is left for the next pass, logged once.
      const key = `${acc.accountKey}:${op.opId}`
      let fin: bigint | undefined
      try {
        fin = await this.finalizedBlock()
        const end = fin < last ? fin : last
        if (start <= end) {
          await read(start, end)
          if (!logs.length) {
            op.ownerLogScan = { safeTxHash: own, from: (cp ? BigInt(cp.from) : fromBlock).toString(), to: end.toString() }
            this.store.save()
            start = end + 1n
          }
        }
        this.ownerLogDeferred.delete(key)
      } catch (e) {
        if (!this.ownerLogDeferred.has(key)) {
          this.ownerLogDeferred.add(key)
          logErr(`[reconcile] ${acc.accountKey} ${op.opId} finalized log read ${fin === undefined ? '(finalized block unknown)' : `${start}-${fin < last ? fin : last}`} failed; left for a later pass:`, e)
        }
        throw new OwnerLogDeferred(`${op.opId}: finalized log read failed`)
      }
    }
    // Above the finalized block: pages sent one after another, as before; an empty one proves nothing (reorg), not kept.
    for (let from = start; !logs.length && from <= last; from += OWNER_LOG_PAGE_BLOCKS) {
      const to = from + OWNER_LOG_PAGE_BLOCKS - 1n < last ? from + OWNER_LOG_PAGE_BLOCKS - 1n : last
      await read(from, to)
    }
    // otto/mamoru#163: the Safe tx hash (topics[1]) is the match, in whatever transaction carried it: the owner's
    // signature can be relayed by anyone, so a log in another transaction than our copy is still this op's execution.
    // A Safe tx runs at most once, so there is at most one.
    return logs[0] ? { hash: logs[0].transactionHash!, block: Number(logs[0].blockNumber), ok: true } : null
  }

  // ---- engine side ---------------------------------------------------------

  private manageSession(acc: AccountState, tokenId: bigint, pool?: string): EngineSession {
    const policy = this.policyOf(acc)
    const key = pool && policy.session.grants.some((g) => g.name === 'manage' && g.pool === pool) ? `manage:${pool}` : 'manage'
    const grant = instantiateGrant(policy, key, {
      account: acc.ctx.address as Address,
      sessionKey: privateKeyToAccount(acc.sessionKey!).address,
      chainId: this.cfg.chainId,
      salt: toHex(randomBytes(32)),
      validAfter: 0,
      validUntil: 0,
      caps: Object.fromEntries(policy.session.caps.map((c) => [c.name, 0n])),
      tokenId,
      admittedTokenIds: [tokenId],
    })
    return { name: `manage:${tokenId}`, grant, permissionId: permissionIdOf(toSmartSession(grant, undefined, this.cfg.registry)) }
  }

  /**
   * Revokes in the engine's ledger every session named `manage`, the per-position baseline grant the engine requests through
   * `requestManageGrant` when a policy has no manage-any grant. Harvest has two paths (packages/decide): a policy with
   * manage-any harvests under convert-any when it has one, otherwise under manage-any, which this does not touch; a policy without manage-any harvests under the
   * per-position `manage` grant, so for that policy this method does stop harvest. What an activation keeps within the gas
   * limit (otto/mamoru#5) limits harvest and re-range for the pools that have manage-any.
   */
  private revokeManage(engine: Engine): void {
    for (const s of engine.sessions) if (s.grant.name === 'manage') engine.ledger.revoke(s.permissionId)
  }

  /**
   * otto/mamoru#215: the engine's `remote` for an account whose policy has a bucket on Monad, when the bridge leg runs
   * (MAMORU_MONAD_RPC_URL): its sleeve there (same Safe address) at the TWAP of the policy's window, plus in flight.
   * Any other account, or no bridge leg: none (a remote bucket then waits, DECIDE_WAIT_BRIDGE).
   */
  /** otto/mamoru#508: V4 remotes whose provision answered REMOTE_GUARDIAN_UNSIGNED, logged once each. */
  private readonly unsignedLogged = new Set<string>()

  /**
   * otto/mamoru#508: whether the account's V4 remote holds its recovery guardian, from the remote operator's last answer
   * about it. Kept in memory every read (its time is what the bridge ages it by), written to disk when it changes.
   */
  private recordRemoteGuardian(acc: AccountState, remote: Hex, held: boolean): void {
    const r = acc.oneAuth?.remote
    // A read about another remote (an owner move's new one) is never recorded on this one.
    if (!r || r.address.toLowerCase() !== remote.toLowerCase()) return
    const was = r.guardian?.held === true && r.guardian.address?.toLowerCase() === r.address.toLowerCase()
    r.guardian = { held, at: now(), address: r.address }
    if (was === held) return
    this.store.save()
    if (!held) logErr(`[alert] ${acc.accountKey} V4 remote ${r.address} does not hold the recovery file: nothing is bridged to it`, undefined)
  }

  /** otto/mamoru#508: the bridge's rule, read at every bridge: no guardian on the account, or the remote held it at a read younger than REMOTE_GUARDIAN_READ_MAX_AGE_MS. */
  private remoteGuardianFresh(acc: AccountState): boolean {
    if (!acc.ctx.guardian) return true
    const r = acc.oneAuth?.remote
    const g = r?.guardian
    const at = g ? Date.parse(g.at) : NaN
    // Bound to the remote it was read for: a record without that address, or for another one, does not count.
    const fresh = g?.held === true && !!g.address && !!r && g.address.toLowerCase() === r.address.toLowerCase() && Number.isFinite(at) && Date.now() - at <= REMOTE_GUARDIAN_READ_MAX_AGE_MS && at <= Date.now() + 60_000
    // A held read that aged out (the remote's operator did not answer about it): fail closed, and said once.
    if (!fresh && g?.held === true && g.address?.toLowerCase() === r?.address.toLowerCase() && !this.guardianAgedLogged.has(acc.accountKey)) {
      this.guardianAgedLogged.add(acc.accountKey)
      logErr(`[alert] ${acc.accountKey} V4 remote guardian not read since ${g.at}: nothing is bridged to it until it is`, undefined)
    }
    if (fresh) this.guardianAgedLogged.delete(acc.accountKey)
    return fresh
  }

  private readonly guardianAgedLogged = new Set<string>()

  private remoteOf(acc: AccountState): Pick<EngineConfig, 'remote'> {
    const bridge = this.cfg.bridgeMonad
    const policy = this.enginePolicyOf(acc)
    if (!bridge || !(policy.remoteBuckets ?? []).some((b) => b.chainId === BRIDGE_MONAD_CHAIN_ID)) return {}
    // Every remote bucket must be one this leg serves: a bucket on another chain would be counted as nothing.
    if ((policy.remoteBuckets ?? []).some((b) => b.chainId !== BRIDGE_MONAD_CHAIN_ID)) return {}
    // otto/mamoru#293: a V4 home bridges only to the remote V4 registered and holds ready (A1: announceReady), with no end (no
    // REMOTE_BRIDGE_STOP: the remote's session does not expire). Not ready yet: no remote (the bucket waits).
    if (this.onV4(acc)) {
      // otto/mamoru#508: while the remote moves to a new owner set, nothing is bridged out (not ready) and nothing is asked
      // back by the engine (the move asks itself); what the old remote still holds, and its returns, count as before.
      const move = acc.oneAuth?.ownerMove
      if (move) {
        const from = move.from
        if (!from) return {}
        return { remote: async (block: bigint) => ({ ...this.withReturns(acc, await bridge.remote(acc.accountKey, from.address, this.enginePolicyOf(acc).execution.twapWindowSeconds, block, [])), ready: false }) }
      }
      const v = acc.oneAuth?.remote
      if (!v?.ready || !v.capUsd) return {}
      const t = this.v4RemoteTarget(acc, v.sessionKey as Address, BigInt(v.capUsd))
      if (!t || t.address.toLowerCase() !== v.address.toLowerCase()) return {}
      const ids = [v4RemoteFromSpec(acc.ctx, t.spec, this.remoteRegistryOf(BRIDGE_MONAD_CHAIN_ID), BASE_CHAIN_ID).permissionId]
      // Review of #202 r2 (Argon 2): the new V4 Safe (its own journal key) and, while the account has one, its retired
      // design-C Safe there (what it still holds counts toward the cap; nothing is bridged to it).
      const old = this.designC(acc)
      return {
        remote: async (block: bigint, local?: Observation) => {
          const read = this.withReturns(acc, await bridge.remote(acc.accountKey, v.address as Address, this.enginePolicyOf(acc).execution.twapWindowSeconds, block, ids, this.idleMinOf(acc, local)))
          // otto/mamoru#508: an account with a recovery guardian bridges only to a remote that held it at a recent read
          // (asked at each bridge, so a change needs no loop restart); otherwise it counts as not ready: nothing goes out.
          const a = this.remoteGuardianFresh(acc) ? read : { ...read, ready: false }
          if (!old) return a
          const b = await bridge.remote(`${acc.accountKey}#retired`, old.address as Address, this.enginePolicyOf(acc).execution.twapWindowSeconds, block, [])
          return { ...a, value: a.value + b.value - b.inFlight, inFlight: a.inFlight, ready: a.ready }
        },
      }
    }
    // otto/mamoru#251: the account's own Safe there, fixed by its approval; none yet: no remote (the bucket waits).
    const rs = acc.remote
    if (!rs || rs.chainId !== BRIDGE_MONAD_CHAIN_ID) return {}
    // GPT-6 r2 P1 2: the remote Safe's sessions end at its spec's validUntil (fixed in its setup); nothing more is bridged
    // to it from REMOTE_BRIDGE_STOP_SECONDS before then, so no USDC lands where Mamoru can no longer act. What is there
    // stays counted; renewing the remote sessions is otto/mamoru#253.
    // Judged at every review, not when the engine starts: an engine runs for months.
    // otto/mamoru#401: a Safe too small to ever be funded is never read: empty, no room, its share stays here.
    if (this.unfundable(acc, rs)) return { remote: async () => ({ value: 0n, inFlight: 0n, ready: false, cap: 0n }) }
    return {
      remote: async (block: bigint, local?: Observation) => {
        // otto/mamoru#428 (review r2): no new capital to Monad for an account in the `base_v8` scope, from the moment the
        // flag applies: nothing is bridged while it waits to move to v8, so no burn can start between that move's prepare
        // and its landing (what it holds there stays counted).
        // Spec 014 RH-11: nor for an account whose owner is taking its Monad funds home (the fence; the journal refuses the
        // signature too).
        const open = Math.floor(Date.now() / 1000) < rs.spec.validUntil - REMOTE_BRIDGE_STOP_SECONDS && !this.inScope(acc, 'base_v8') && !bridge.fenced(acc.accountKey)
        // otto/mamoru#401: with its idle USDC (spec 012 HRV-R4) and its own signed cap (nothing is bridged past it).
        const r = await bridge.remote(acc.accountKey, rs.address as Address, this.enginePolicyOf(acc).execution.twapWindowSeconds, block, open ? rs.permissionIds : [], this.idleMinOf(acc, local))
        return /^[0-9]+$/.test(rs.spec.capUsdc) ? { ...r, cap: BigInt(rs.spec.capUsdc) } : r
      },
    }
  }

  /**
   * otto/mamoru#401 (spec 012 HRV-R4, owner rule): the return threshold the sleeve's idle clock runs above: max(1 % of the
   * account's value, the entry floor). The figure goes to decide with the clock (`idleThreshold`), which judges against it,
   * so a return needs a full dwell period continuously above it.
   */
  private idleMinOf(acc: AccountState, local?: Observation): (value: bigint) => bigint {
    const policy = this.enginePolicyOf(acc)
    const min = policy.minEntry ?? DEFAULT_MIN_ENTRY
    // This chain's part of the account (its savings, idle volatile, positions, vaults), as decide values it; the sleeve's
    // value (with what is in flight) is added per read.
    const here = local ? bucketValues({ ...local, remote: undefined }, policy, new Set(policy.buckets.flatMap((b) => b.pools))).total : 0n
    return (sleeve) => {
      const byValue = ((here + sleeve) * RETURN_IDLE_BPS) / 10_000n
      return byValue > min ? byValue : min
    }
  }

  /**
   * otto/mamoru#401, remote side: for a Safe whose sessions were enabled at its setup (MamoruActionPolicyV3, a remote
   * Safe's own policy), the pools whose deferred depth check would refuse now (`Observation.depthShort`), read at most
   * every DEPTH_SHORT_TTL_MS. Any other account: none.
   */
  private depthShortFor(acc: AccountState): Pick<EngineConfig, 'depthShort'> {
    const policy = this.enginePolicyOf(acc)
    const ap = policy.actionPolicy
    if (!acc.ctx.remote || this.onV4(acc) || !ap || ap.contractVersion !== 3) return {}
    const reg = this.cfg.registry
    const pools = policy.buckets.flatMap((b) => b.pools).map((name) => {
      const e = entry(name, reg)
      return { name, address: e.address as Address, token0: address(e.token0!, reg), token1: address(e.token1!, reg) }
    })
    let last: { at: number; short: NonNullable<Observation['depthShort']> } | undefined
    return {
      depthShort: async (block) => {
        if (last && Date.now() - last.at < DEPTH_SHORT_TTL_MS) return last.short
        const short = await depthShortOf(this.client as never, ap.address, acc.ctx.address as Address, pools, block)
        last = { at: Date.now(), short }
        safeMetrics(() => this.noteDepthShort(acc, short))
        return short
      },
    }
  }

  /** otto/mamoru#410: V4's per-op bound by pool, shared by every account here (it depends on the pool only). */
  private readonly opRooms = new Map<string, { at: number; room: bigint }>()

  /**
   * otto/mamoru#410: for an account on MamoruActionPolicyV4, the most one swap, mint or increase in each of its pools may
   * be worth (`Observation.opRoom`): V4 refuses a priced op above 1/DEPTH_MULTIPLE of the pool's band depth (I2), so a
   * thin pool (WMON/USDC on Monad, ~7.4k deep) takes a large entry over several reviews. Read at most every
   * DEPTH_SHORT_TTL_MS per pool. Only pools whose budget unit is the savings asset (the bound is in it). Any other
   * account: none.
   */
  private opRoomFor(acc: AccountState): Pick<EngineConfig, 'opRoom'> {
    if (!this.onV4(acc)) return {}
    const policy = this.enginePolicyOf(acc)
    const reg = this.cfg.registry
    const pools = [...new Set(policy.buckets.flatMap((b) => b.pools))].flatMap((name) => {
      const spec = v4PoolOf(name, this.cfg.chainId)
      if (!spec || spec.stable !== policy.savingsAsset) return []
      const e = entry(name, reg)
      return [{ pool: { name, address: e.address as Address, token0: address(e.token0!, reg), token1: address(e.token1!, reg) }, band: spec.bandTicks, in1: budgetIn1(spec) }]
    })
    if (!pools.length) return {}
    return {
      opRoom: async (block) => {
        // Each pool on its own: a pool whose read fails keeps its last room while it is recent (OP_ROOM_STALE_MS), else
        // goes without one this review; the other pools keep theirs.
        const out: NonNullable<Observation['opRoom']> = []
        for (const p of pools) {
          const key = `${p.pool.name}:${p.band}:${p.in1}`
          let hit = this.opRooms.get(key)
          if (!hit || Date.now() - hit.at >= DEPTH_SHORT_TTL_MS) {
            try {
              hit = { at: Date.now(), room: await v4OpRoom(this.client as never, p.pool, p.band, p.in1, block) }
              this.opRooms.set(key, hit)
            } catch (e) {
              console.error(`[engine] ${acc.accountKey.slice(0, 8)}: per-op depth of ${p.pool.name} not read: ${(e as Error).message?.split('\n')[0]}`)
              if (!hit || Date.now() - hit.at >= OP_ROOM_STALE_MS) continue
            }
          }
          out.push({ pool: p.pool.name, room: hit.room })
        }
        return out
      },
    }
  }

  /** otto/mamoru#401: remote Safes whose entries wait for their pool's depth, since when (ms). */
  private readonly depthHeld = new Map<string, { pool: string; depth: bigint; perWindow: bigint; since: number }>()

  /** Pages once when an account starts waiting on its pool's depth; cleared when it no longer does. */
  private noteDepthShort(acc: AccountState, short: NonNullable<Observation['depthShort']>): void {
    const s = short[0]
    const had = this.depthHeld.get(acc.accountKey)
    // otto/mamoru#453: while the account's entries into this chain are closed, a short pool holds nothing back: not paged
    // nor listed, so the first one after the chain reopens pages again.
    if (s && this.entriesClosed(acc)) {
      this.depthHeld.delete(acc.accountKey)
      return
    }
    if (!s) {
      if (had) console.log(`[remote] ${acc.accountKey}: ${had.pool} is deep enough again for this Safe's daily budget; entries resume`)
      this.depthHeld.delete(acc.accountKey)
      return
    }
    // The line is the tag (not redacted): it carries a reason code and figures only.
    if (!had) logErr(`[alert] remote Safe ${acc.ctx.address} of ${acc.accountKey.slice(0, 8)} on chain ${this.cfg.chainId}: ${s.pool} is ${fmtUsdc(s.depth)} deep, under its daily budget of ${fmtUsdc(s.perWindow)}; its policy refuses every entry, so they wait (REMOTE_DEPTH_BELOW_BUDGET) and nothing is sent; a renewal with a smaller cap ends it`, undefined)
    this.depthHeld.set(acc.accountKey, { pool: s.pool, depth: s.depth, perWindow: s.perWindow, since: had?.since ?? Date.now() })
  }

  /** otto/mamoru#401: for /metrics `remote.depthHeld`. */
  remoteDepthHeld(): { account: string; pool: string; depthUsdc: string; perWindowUsdc: string; sinceS: number }[] {
    return [...this.depthHeld].map(([k, v]) => ({ account: k.slice(0, 8), pool: v.pool, depthUsdc: v.depth.toString(), perWindowUsdc: v.perWindow.toString(), sinceS: Math.round((Date.now() - v.since) / 1000) }))
  }

  /** otto/mamoru#401 (spec 012 HRV-R4): accounts whose sleeve's idle USDC is due home but whose signed approval has no way back. */
  private readonly returnBlocked = new Map<string, { amount: bigint; since: number }>()

  /**
   * otto/mamoru#401 (spec 012 HRV-R4, V3): a design-C sleeve's own policy has no bridge-out grant, so idle USDC due home
   * cannot be sent: the account is recorded as needing a renewal, paged once, and listed on /metrics. V4 goes home
   * through `askReturn`.
   */
  private noteReturnBlocked(acc: AccountState, due: Decision['returnDue']): void {
    if (!due || this.onV4(acc) || !acc.remote) {
      this.returnBlocked.delete(acc.accountKey)
      return
    }
    const had = this.returnBlocked.get(acc.accountKey)
    // otto/mamoru#453: the page goes out at most once a day per account, across restarts (each deploy re-paged it).
    const paged = !had && Date.now() - (acc.returnBlockedPagedAt ?? 0) >= RETURN_BLOCKED_PAGE_MS
    if (paged) {
      acc.returnBlockedPagedAt = Date.now()
      this.store.save()
      logErr(`[alert] account ${acc.accountKey.slice(0, 8)}: ${fmtUsdc(due.amount)} USDC idle on its Safe ${acc.remote.address} on chain ${due.chainId} is due home (spec 012 HRV-R4), and that Safe's signed policy cannot bridge it back: needs a renewal`, undefined)
    }
    this.returnBlocked.set(acc.accountKey, { amount: due.amount, since: had?.since ?? Date.now() })
  }

  /** otto/mamoru#401: for /metrics `remote.returnBlocked`. */
  remoteReturnBlocked(): { account: string; amountUsdc: string; sinceS: number }[] {
    return [...this.returnBlocked].map(([k, v]) => ({ account: k.slice(0, 8), amountUsdc: v.amount.toString(), sinceS: Math.round((Date.now() - v.since) / 1000) }))
  }

  /**
   * otto/mamoru#376 (spec 011 CAP-R5): what the account's bridge-out grant still allows. V4: no total (`none`, set from
   * the policy family). V3: the chain's counter of the grant's cumulative rule plus what the journal knows the chain has
   * not counted yet (bridge-left.ts); a failed send after the last read asks for a fresh read and waits until then.
   */
  private bridgeLimitFor(acc: AccountState): BridgeLimit {
    if (this.onV4(acc)) return { kind: 'none' }
    const g = acc.grants.find((x) => x.name === 'bridge-out')
    // The engine's own reviews keep the chain read fresh (not only /funding): a restart or an unvisited account would
    // otherwise wait forever. TTL-guarded inside; this review waits, the next one has the read.
    try {
      const burns = (this.cfg.bridgeMonad?.burns() ?? []).filter((b) => b.accountKey === acc.accountKey)
      const had = this.chainUsage.get(acc.accountKey)
      // A send that failed since the last read: expire it before asking, so this very review starts the re-read.
      if (had?.readAt !== undefined && burns.some((b) => b.state === 'failed' && (b.failedBlock === undefined ? Date.parse(b.updatedAt) >= had.readAt! : had.readBlock === undefined || BigInt(b.failedBlock) > had.readBlock))) had.at = 0
      if (g) void this.refreshChainUsage(acc).catch((e) => logErr(`[usage] ${acc.accountKey}:`, e))
      const usage = this.chainUsage.get(acc.accountKey)
      return bridgeLeftOf({ grant: g?.grant, chain: g ? usage?.byGrant.get(g.permissionId.toLowerCase()) : undefined, chainReadBlock: usage?.readBlock, chainReadAt: usage?.readAt, burns, now: Date.now(), maxAgeMs: BRIDGE_READ_MAX_AGE_MS })
    } catch (e) {
      // Fail closed on the bridge only: a bad journal row or a throwing read never stops the account's other reviews.
      logErr(`[bridge-limit] ${acc.accountKey}:`, e)
      return { kind: 'unknown' }
    }
  }

  /** otto/mamoru#376: a hold belongs to the grants it was refused under; a renewal (new grants) starts clean. */
  private spendHoldKey(acc: AccountState): string {
    return `${acc.accountKey}:${acc.grants.map((g) => g.permissionId.toLowerCase()).join(',')}:${acc.oneAuth?.capUsd ?? ''}`
  }

  /**
   * otto/mamoru#376 (spec 011 T-CAP-07): every transition of a spend op since the last look, whichever review it came
   * in: a refusal for a spending limit holds the account's spends (one probe per 6 h); a spend that confirms lifts it.
   * Logged once per hold, never shown in the app.
   */
  private watchSpendHold(acc: AccountState, engine: Engine): void {
    const ts = engine.journal.transitions
    const seen = this.spendHoldSeen.get(acc.accountKey)
    // An engine this watcher was not told about (seeded at construction) starts from its current end, never from 0.
    let from = seen && seen.journal === engine.journal && seen.at <= ts.length ? seen.at : ts.length
    const key = this.spendHoldKey(acc)
    for (; from < ts.length; from++) {
      const t = ts[from]!
      let intent: Proposal
      try {
        intent = engine.journal.op(t.opId).intent
      } catch {
        continue
      }
      if (!isSpend(intent)) continue
      if (t.to === 'confirmed') {
        if (this.spendHold.landed(key)) console.log(`[spend-hold] ${acc.accountKey}: a spend landed, hold lifted`)
        continue
      }
      const denial = spendDenialOf(t.detail)
      if (denial && this.spendHold.denied(key, denial, Date.now())) console.log(`[spend-hold] ${acc.accountKey}: ${denial}; spends held, one probe per ${SPEND_HOLD_PROBE_MS / 3600_000} h`)
    }
    this.spendHoldSeen.set(acc.accountKey, { journal: engine.journal, at: ts.length })
  }

  // ---- one authorization: MamoruActionPolicyV4 (otto/mamoru#293, spec 010) ----------------------------------

  private v4PoolsCache: RegistryPoolsCache | null = null
  private readonly inventoryRunning = new Set<string>()
  /** The registry pool key each V4 account's engine was started on: a change restarts the loop on the new pools. */
  private readonly v4LoopKey = new Map<string, string>()

  /** The pools V4's rules make eligible on this chain (A1), one read per minute for every V4 account; null without the V4 stack. */
  private v4Pools(): RegistryPoolsCache | null {
    const d = this.cfg.oneAuth
    if (!d) return null
    return (this.v4PoolsCache ??= new RegistryPoolsCache(() => readEligiblePools(this.client, d, this.cfg.chainId)))
  }

  /**
   * Review of #247 (P1): per V4 account, the pools it holds a position in, read from the chain (readHeldPools: its
   * admitted positions, each one's pool from the factory and V4's exit entry), at most once per V4_HELD_TTL_MS. Read at
   * the first tick after a boot, before the first review, so a restart while a pool is not eligible keeps its exit.
   */
  private readonly v4Held = new Map<string, { at: number; pools: RegistryPool[] }>()

  private async refreshV4Held(acc: AccountState): Promise<void> {
    const d = this.cfg.oneAuth
    if (!d) return
    const last = this.v4Held.get(acc.accountKey)
    if (last && Date.now() - last.at < V4_HELD_TTL_MS) return
    const ids = [...new Set([...(acc.admittedTokenIds ?? []), ...(acc.grants[0]?.admit ?? [])])].map((x) => BigInt(x))
    const pools = await readHeldPools(this.client, d, this.cfg.chainId, acc.ctx.address as Address, ids)
    this.v4Held.set(acc.accountKey, { at: Date.now(), pools })
  }

  /**
   * Review of #245 (rule 7) and #247: the pools an account's engine runs on: the settled eligible set (hysteresis in
   * RegistryPoolsCache), and the pools it holds a position in (`held`), which withRegistryPools makes exit-only when the
   * eligible set does not serve them (A1 never gates exits). The key changes only with the eligible set or with a held
   * pool that is not in it, so a new position in an eligible pool restarts nothing. Null before the first read.
   */
  private v4PoolsFor(acc: Pick<AccountState, 'accountKey'>): { pools: RegistryPool[]; held: RegistryPool[]; key: string } | null {
    const read = this.v4Pools()?.peek()
    if (!read) return null
    const held = this.v4Held.get(acc.accountKey)?.pools ?? []
    const live = new Set(read.pools.map((p) => p.address.toLowerCase()))
    const out = held.filter((p) => !live.has(p.address.toLowerCase()))
    return { pools: read.pools, held, key: out.length ? `${read.key}|exit:${registryPoolsKey(out)}` : read.key }
  }

  /** The account runs on MamoruActionPolicyV4 (home or remote). */
  private onV4(acc: Pick<AccountState, 'policyId'>): boolean {
    return isOneAuthV4(acc.policyId)
  }

  /** The V4 policy an account on V4 resolves to on this operator (home on Base or a fork, remote on Monad). */
  private v4PolicyOf(acc: Pick<AccountState, 'policyId'>): PolicyVersion {
    if (acc.policyId === ONE_AUTH_V4_REMOTE) return oneAuthV4RemoteMonad
    return this.cfg.policy.chain === 'fork' ? oneAuthV4Lab : oneAuthV4Live
  }

  /**
   * The engine's V4 policy, registry and sessions: the account's buckets served by the pools V4 makes eligible (the
   * last read; before the first, none: the engine idles until the tick reads them and restarts the loop), and one engine
   * session per pool template, all the account's one V4 permission.
   */
  private readonly v4EngineMemo = new Map<string, { policy: PolicyVersion; registry: Registry; sessions: EngineSession[]; key: string }>()

  private v4Engine(acc: AccountState): { policy: PolicyVersion; registry: Registry; sessions: EngineSession[]; key: string } {
    const memoKey = `${acc.accountKey}|${acc.grants[0]?.permissionId}|${acc.policyId}|${this.v4PoolsFor(acc)?.key ?? ''}`
    const hit = this.v4EngineMemo.get(memoKey)
    if (hit) return hit
    const built = this.v4EngineBuild(acc)
    this.v4EngineMemo.set(memoKey, built)
    return built
  }

  private v4EngineBuild(acc: AccountState): { policy: PolicyVersion; registry: Registry; sessions: EngineSession[]; key: string } {
    const d = this.cfg.oneAuth
    if (!d) throw new ReasonError('CHAIN_UNSUPPORTED', `${acc.accountKey} runs on V4 but this operator has no V4 deployment`)
    const read = this.v4PoolsFor(acc) ?? { pools: [], held: [], key: '' }
    const r = withRegistryPools(this.v4PolicyOf(acc), d, read.pools, this.cfg.registry, { held: read.held })
    const g = acc.grants[0]
    if (!g?.grant.oneAuthV4) throw new Error(`${acc.accountKey}: a V4 account holds its V4 session`)
    const sessions: EngineSession[] = r.policy.session.grants.map((t) => ({ name: grantKey(t), grant: { ...g.grant, ...(t.pool ? { pool: t.pool } : {}) }, permissionId: g.permissionId, ...(g.admit?.length ? { admit: g.admit.map(BigInt) } : {}) }))
    // Review of #202 (P0-4): `r.registry` is this build's own copy; the operator's registry is never touched (only pools the
    // registry json pins are used, registryPoolEntry), so a flag-off account reads exactly what it read before.
    return { policy: r.policy, registry: r.registry, sessions, key: read.key }
  }

  /**
   * otto/mamoru#278: a V4 home's remote value with its return home: a burned return not minted yet is value in flight
   * (on neither Safe), and while any return is open the bridge waits (in flight above 0: one raw unit when nothing of it
   * is burned yet).
   */
  private withReturns(acc: AccountState, a: NonNullable<Observation['remote']>): NonNullable<Observation['remote']> {
    const r = this.cfg.returnHome
    if (!r?.busy(acc.accountKey)) return a
    const returning = r.inFlight(acc.accountKey)
    const floor = r.floor(acc.accountKey)
    const value = a.value + returning
    return { ...a, value: value < floor ? floor : value, inFlight: (a.inFlight ?? 0n) + (returning > 0n ? returning : 1n) }
  }

  /** otto/mamoru#278: the context the home asks its V4 remote Safe with (the same one it provisions it with). */
  private v4RemoteContext(acc: AccountState): AccountContext | null {
    const v = acc.oneAuth?.remote
    if (!v?.ready || !v.capUsd || !v.accountKey) return null
    const t = this.v4RemoteTarget(acc, v.sessionKey as Address, BigInt(v.capUsd))
    if (!t || t.address.toLowerCase() !== v.address.toLowerCase()) return null
    return { accountKey: v.accountKey, chainId: BRIDGE_MONAD_CHAIN_ID, address: v.address as Address, owners: this.boundOwners(acc), saltNonce: acc.ctx.saltNonce, passkey: acc.ctx.passkey, remote: t.spec }
  }

  /**
   * otto/mamoru#508: the context the home asks its OLD V4 remote with while the remote moves to a new owner set (the
   * remote it was before: its address, its key on Monad, the owners it was derived from, its session key and C).
   */
  private ownerMoveFromContext(acc: AccountState): AccountContext | null {
    const from = acc.oneAuth?.ownerMove?.from
    if (!from) return null
    const spec: RemoteSpec = { chainId: BRIDGE_MONAD_CHAIN_ID, policyId: ONE_AUTH_V4_REMOTE, sessionKey: from.sessionKey, validAfter: 0, validUntil: 0, capUsdc: from.capUsd, home: acc.ctx.address as Address, homeDomain: V4_DOMAIN_BY_CHAIN[BASE_CHAIN_ID]! }
    return { accountKey: from.accountKey, chainId: BRIDGE_MONAD_CHAIN_ID, address: from.address, owners: this.boundOwners(acc), saltNonce: acc.ctx.saltNonce, passkey: acc.ctx.passkey, remote: spec }
  }

  /**
   * otto/mamoru#278: a V4 home's review found its remote bucket above target and band: the remote Safe is asked for
   * the excess, once (one open return per account), and never while the account is stopping or migrating.
   */
  private async askReturn(acc: AccountState, amount: bigint, remoteValue: bigint, observedAt: number): Promise<void> {
    if (this.cfg.shadow) return
    const r = this.cfg.returnHome
    const peer = this.cfg.remotePeers?.[BRIDGE_MONAD_CHAIN_ID]
    if (!r || !peer?.release || !peer.releaseStatus || !this.onV4(acc) || !acc.active || r.busy(acc.accountKey) || acc.oneAuth?.ownerMove) return
    // A return that closed since this review began makes its view of the remote stale: the next review decides again.
    if (r.lastClosedAt(acc.accountKey) >= observedAt) return
    // Never against a bridge the other way still in flight (the review that found the excess saw none; one signed
    // since would be on the bridge journal).
    if (this.stopInFlight(acc) || this.migrationHold(acc) || this.cfg.bridgeMonad?.pending(acc.accountKey)) return
    const remote = this.v4RemoteContext(acc)
    if (!remote) return
    const e = await r.request(acc.accountKey, acc.ctx.address as Address, remote, peer as Required<Pick<RemotePeer, 'release' | 'releaseStatus'>>, amount, remoteValue)
    console.log(`[return] ${acc.accountKey}: asked ${remote.address} for ${amount} home (${e.id})`)
  }

  /** otto/mamoru#278: every minute (with tickOneAuth), each V4 home's open return is followed and minted. */
  async tickReturns(): Promise<void> {
    // otto/mamoru#523: asks the remote operator to send and mints here: never from a shadow.
    if (this.cfg.shadow) return
    const r = this.cfg.returnHome
    const peer = this.cfg.remotePeers?.[BRIDGE_MONAD_CHAIN_ID]
    if (!r || !peer?.release || !peer.releaseStatus) return
    await scoped('returns', () => r.tick((key) => {
      const acc = this.store.state.accounts[key]
      // otto/mamoru#508: during an owner move, the returns are the old remote's.
      const remote = acc ? (this.v4RemoteContext(acc) ?? this.ownerMoveFromContext(acc)) : null
      return remote ? { remote, peer: peer as Required<Pick<RemotePeer, 'release' | 'releaseStatus'>> } : null
    }))
  }

  /** The V4 stack, the flag scope and the account's policy allow offering the move (no reads: approvalView is sync). */
  private v4Eligible(acc: AccountState): boolean {
    if (!this.cfg.oneAuth || !acc.active || this.onV4(acc) || !this.inScope(acc, 'one_auth_v4')) return false
    let cur: PolicyVersion
    try {
      cur = this.policyOf(acc)
    } catch {
      return false
    }
    return V4_MIGRATES_FROM_ONE_AUTH.has(cur.policyId) && cur.chain === this.cfg.policy.chain
  }

  /** Paused now (the V2/V3 guardian on a v5/v6 account; never on V4, which has no pause, A1), from the last read. */
  private pausedNow(acc: AccountState): boolean {
    return this.chainUsage.get(acc.accountKey)?.paused === true || acc.oneAuth?.paused === true
  }

  /** The design-C Safe on Monad an account still has to migrate (step 1), or undefined. */
  private designC(acc: AccountState): RemoteSafeRecord | undefined {
    return acc.remote && !isOneAuthV4(acc.remote.spec.policyId) ? acc.remote : undefined
  }

  /** A migrate-v4 op of `step` still on its way (not confirmed, not failed): no second prepare or submit of it meanwhile. */
  private v4StepInFlight(acc: AccountState, step: 0 | 1): boolean {
    return acc.ops.some((o) => o.kind === 'migrate-v4' && ((o as StoredOp).migrateStep ?? 0) === step && (o.state !== 'confirmed' && (o.state !== 'failed' || o.code === RECEIPT_UNKNOWN)))
  }

  /** Refuses a step already confirmed (ONE_AUTH_DONE) or one with an op in flight (ONE_AUTH_STEP_IN_FLIGHT). */
  private assertStepOpen(acc: AccountState, step: 0 | 1): void {
    if (this.v4StepsDone(acc).has(step) || (step === 0 && this.onV4(acc))) this.refuseMigrate('ONE_AUTH_DONE', step === 0 ? 'this account already runs on the new approval' : 'your Safe on Monad is already updated')
    if (this.v4StepInFlight(acc, step)) this.refuseMigrate('ONE_AUTH_STEP_IN_FLIGHT', 'this step of the update is already on its way: wait for it to settle')
  }

  /** A migrate-v4 is prepared (unexpired) or on its way for this account: its engine holds (intents.paused). */
  private migrationHold(acc: AccountState): boolean {
    const now = Date.now()
    if ([...this.prepared.values()].some((p) => p.accountKey === acc.accountKey && p.kind === 'migrate-v4' && p.expires > now)) return true
    return this.v4StepInFlight(acc, 0) || this.v4StepInFlight(acc, 1)
  }

  /** An engine operation out and not settled (its effect on positions and balances unknown yet): no migration is built on it. */
  private assertEngineSettled(acc: AccountState): void {
    if (acc.ops.some((o) => o.opId.startsWith('eng-') && o.state === 'submitted')) {
      throw new HttpError(409, 'ONE_AUTH_ENGINE_BUSY', 'Mamoru is finishing an operation on your Safe: try again in a minute')
    }
  }

  /** The confirmed migrate-v4 steps of the account. */
  private v4StepsDone(acc: AccountState): Set<number> {
    return new Set(acc.ops.filter((o) => o.kind === 'migrate-v4' && o.state === 'confirmed').map((o) => (o as StoredOp).migrateStep ?? 0))
  }

  /** The V4 Safe on Monad an account's migration moves its design-C funds to: V4's derivation over the account's keys. */
  private v4RemoteTarget(acc: AccountState, sessionKey: Address, capUsd: bigint, owners: readonly Address[] = this.boundOwners(acc)): { address: Address; spec: RemoteSpec; ownersHash: Hex } | null {
    const reg = this.remoteRegistryOf(BRIDGE_MONAD_CHAIN_ID)
    const spec: RemoteSpec = { chainId: BRIDGE_MONAD_CHAIN_ID, policyId: ONE_AUTH_V4_REMOTE, sessionKey, validAfter: 0, validUntil: 0, capUsdc: capUsd.toString(), home: acc.ctx.address as Address, homeDomain: V4_DOMAIN_BY_CHAIN[BASE_CHAIN_ID]! }
    try {
      const r = v4RemoteFromSpec({ ...acc.ctx, owners: [...owners] }, spec, reg, BASE_CHAIN_ID)
      return { address: r.address, spec, ownersHash: r.ownersHash }
    } catch {
      return null
    }
  }

  /**
   * otto/mamoru#293: approval.whatsNew of an account the move is offered to, or null: in the flag's scope, on a v2-v6
   * policy, the V4 stack pinned, never while paused, and only once the permission inventory read back clean (fail
   * closed). For a V4 account with a design-C Safe on Monad still to move: step 1 (`currentStep` 1).
   */
  private whatsNewView(acc: AccountState): WhatsNew | null {
    // otto/mamoru#428 (spec 014): leaving Monad for the Base-only policy, where that is what the account is offered.
    const leave = this.baseV8View(acc)
    if (leave) return leave
    if (!this.cfg.oneAuth || this.pausedNow(acc)) return null
    const done = this.v4StepsDone(acc)
    const c = this.designC(acc)
    // Review of #202 r2 (Opus 1): the offer states the C its prepare signs (the D1 cap, v4CapUsdOf); a V4 account's C is the
    // one V4 holds (refreshed from configOf); the Monad step's destination is only ever the remote V4 itself registered.
    const cap = this.onV4(acc) ? BigInt(acc.oneAuth?.capUsd ?? '0') : v4CapUsdOf(this.capFor(acc))
    const monad = c
      ? (() => {
          const moveTo = acc.oneAuth?.remote?.address
          return { summary: monadStepLines({ remove: c.permissionIds.length, revoke: c.permissionIds.length, moveTo: moveTo ?? 'your new Safe on Monad', tokens: ['USDC', 'WMON'], positions: 0 }), ...(moveTo ? { moveTo } : {}) }
        })()
      : undefined
    if (this.onV4(acc)) {
      if (!c || done.has(1) || !done.has(0)) return null
      return whatsNewOf({ base: [], monad, currentStep: 1 })
    }
    if (!this.v4Eligible(acc)) return null
    const inv = acc.oneAuth?.inventory
    if (!inv?.ok || !inv.remove || !inv.revoke) return null
    const base = baseStepLines({ remove: inv.remove.length, revoke: inv.revoke.length, capUsd: cap, admitted: (acc.admittedTokenIds ?? []).length, ...(this.v4PolicyOf(acc).remoteBuckets?.length ? { remoteChain: 'Monad' } : {}) })
    return whatsNewOf({ base, monad, currentStep: done.has(0) ? 1 : 0 })
  }

  /**
   * POST one-auth-key (otto/mamoru#293): the session key and cap of an account to be created on V4 (setup mode), for an
   * account in the flag's scope where V4 is pinned. Generated once per account and kept (0600 state): the Safe's address
   * commits to it, so it never changes afterwards.
   */
  /**
   * Review of #356 (P1-5): under the account lock from the first read to the write. The remote is resolved with network
   * calls in between, so two requests at once (a retry while the Monad operator is slow) would otherwise both find no key
   * and the second would replace the key the first answered, leaving a Safe built from it that no Start accepts.
   */
  oneAuthKey(ctx: AccountContext): Promise<{ sessionKey: Address; capUsdc: string; remote?: { domain: number; sessionKey: Address } | null }> {
    return this.lock(ctx.accountKey).run(() => this.oneAuthKeyNow(ctx))
  }

  private async oneAuthKeyNow(ctx: AccountContext): Promise<{ sessionKey: Address; capUsdc: string; remote?: { domain: number; sessionKey: Address } | null }> {
    if (!this.cfg.oneAuth || this.cfg.chainId !== BASE_CHAIN_ID && this.cfg.policy.chain !== 'fork') this.refuseMigrate('ONE_AUTH_NOT_OFFERED', 'accounts on one approval are not offered here')
    const view = this.store.state.accounts[ctx.accountKey] ?? ({ accountKey: ctx.accountKey, ctx } as AccountState)
    if (!this.inScope(view, 'one_auth_v4')) this.refuseMigrate('ONE_AUTH_NOT_OFFERED', 'accounts on one approval are not offered for this account')
    const keys = (this.store.state.oneAuthKeys ??= {})
    const remotes = (this.store.state.oneAuthRemotes ??= {})
    if (!keys[ctx.accountKey]) {
      // #356: the remote the session may register is part of the setup, so of the address. It is resolved first and saved
      // with the key in one write: a failed resolution gives no key, and a key is never saved without its remote.
      const remote = await this.v4RemoteBinding(view, { policyId: ONE_AUTH_V4 })
      // Review of #202 (P1-9): the head when the key is given; the Safe's address (and so any deposit to it) comes after,
      // so a Start counts deposits from here on (depositsAfter), the first one included.
      const block = await this.client.getBlockNumber()
      keys[ctx.accountKey] = generatePrivateKey()
      ;(this.store.state.oneAuthKeyBlocks ??= {})[ctx.accountKey] = block.toString()
      remotes[ctx.accountKey] = remote
      this.store.save()
    }
    const answer = { sessionKey: privateKeyToAccount(keys[ctx.accountKey]!).address, capUsdc: v4CapUsdOf(this.capFor(view)).toString() }
    // #356: so a key with no remote entry was given before the remote was fixed with it: it keeps the session its Safe may
    // already commit to (no remote in the answer, as then), and startOneAuth never runs that session.
    if (!(ctx.accountKey in remotes)) return answer
    const remote = remotes[ctx.accountKey]!
    return { ...answer, remote: remote ? { domain: remote.domain, sessionKey: getAddress(remote.sessionKey) } : null }
  }

  /**
   * POST one-auth-start (otto/mamoru#293): an account created on V4 starts with no owner signature (creating its Safe was
   * the authorization): the relayer deploys the Safe once its USDC is there, the V4 session and its Init are read back
   * on chain, the gas reserve is topped up and the engine runs. Idempotent.
   */
  startOneAuth(ctx: AccountContext): Promise<{ state: 'active' | 'waiting'; code?: string }> {
    return this.lock(ctx.accountKey).run(() => this.startOneAuthNow(ctx))
  }

  private async startOneAuthNow(ctx: AccountContext): Promise<{ state: 'active' | 'waiting'; code?: string }> {
    this.assertLive()
    const d = this.cfg.oneAuth
    if (!d || !ctx.oneAuth) this.refuseMigrate('ONE_AUTH_NOT_OFFERED', 'this account is not an account on one approval')
    const { acc, live } = this.account(ctx, { readOnly: true })
    // Review of #356 (P1): an account already running a session that predates the pinned remote is retired here too,
    // never answered `active`: the refusal comes before that return.
    const legacy = () => new HttpError(409, 'ONE_AUTH_LEGACY_SESSION', "this Safe's approval lets its session key register any Safe on another chain: Mamoru does not run it. Your funds stay in your Safe: Stop to revoke that approval and close your positions")
    if (this.retireUnpinnedV4Home(acc)) throw legacy()
    if (acc.active) return { state: 'active' }
    if (!this.inScope(acc, 'one_auth_v4')) this.refuseMigrate('ONE_AUTH_NOT_OFFERED', 'accounts on one approval are not offered for this account')
    const priv = this.store.state.oneAuthKeys?.[ctx.accountKey]
    if (!priv || privateKeyToAccount(priv).address.toLowerCase() !== ctx.oneAuth.sessionKey.toLowerCase()) throw new HttpError(409, 'REMOTE_KEY_UNKNOWN', 'this Safe names a session key this operator did not give')
    // #356: and the remote its session may register is the one this operator fixed with that key. A Safe whose session
    // predates that (no remote: any key the session gives could be registered) is never run; its owner keeps it.
    const named = oneAuthRemoteOf(ctx.oneAuth)
    if (named === undefined) throw legacy()
    const remotes = this.store.state.oneAuthRemotes ?? {}
    const given = remotes[ctx.accountKey]
    if (!(ctx.accountKey in remotes) || (given?.domain ?? null) !== (named?.domain ?? null) || (given?.sessionKey ?? '').toLowerCase() !== (named?.sessionKey ?? '').toLowerCase()) {
      throw new HttpError(409, 'REMOTE_KEY_UNKNOWN', 'this Safe names a remote session key this operator did not give')
    }
    const cap = BigInt(ctx.oneAuth.capUsdc)
    if (cap !== v4CapUsdOf(this.capFor(acc))) throw new HttpError(409, 'REMOTE_SAFE_MISMATCH', "this Safe's approval names another limit than this account's: nothing runs on it")
    const refusal = this.writeRefusal()
    if (refusal) throw new HttpError(503, 'CHAIN_UNSUPPORTED', refusal)
    const { deployed } = await readSafeNonce(this.client, live.safe)
    const usdc = await this.usdcOf(live.safe)
    // Review of #202 (P1-9): deployed or not (a first attempt, or anyone, may have deployed it), no start under the minimum.
    if (usdc < MIN_DEPLOY_USDC) return { state: 'waiting', code: 'BELOW_DEPLOY_MINIMUM' }
    if (usdc > this.capFor(acc)) return { state: 'waiting', code: 'DEPOSIT_OVER_CAP' }
    if (!deployed) {
      const { hash, receipt } = await this.relayer.send(deployCall(live))
      console.log(`[v4] deploy ${live.safe} tx ${hash} ${receipt.status}`)
      if (receipt.status !== 'success') throw new HttpError(502, 'DEPLOY_FAILED', 'the Safe could not be created just now: it is retried')
    }
    const session = v4HomeSession({ sessionKey: ctx.oneAuth.sessionKey as Address, deployment: d, capUsd: cap, generation: 1n, admit: [], remote: named, registry: this.cfg.registry })
    const pid = permissionIdOf(session)
    const block = await this.client.getBlockNumber()
    const [on, cfg] = await Promise.all([
      this.client.readContract({ address: address('SmartSession', this.cfg.registry), abi: smartSessionAbi, functionName: 'isPermissionEnabled', args: [pid, live.safe], blockNumber: block }),
      this.client.readContract({ address: d.policy, abi: mamoruActionPolicyV4Abi, functionName: 'configOf', args: [live.safe], blockNumber: block }),
    ])
    if (!on || !cfg.set || cfg.capUsd !== cap || cfg.generation !== 1n || BigInt(cfg.home) !== 0n) {
      logErr(`[v4] ${ctx.accountKey} ${live.safe} does not check out (session ${on}, config ${cfg.set} ${cfg.capUsd} ${cfg.generation})`, undefined)
      throw new HttpError(409, 'REMOTE_SAFE_UNVERIFIED', 'the Safe on chain is not the one its creation committed to: nothing runs on it')
    }
    const eth = await this.client.getBalance({ address: live.safe })
    const target = this.v4PolicyOf({ policyId: ONE_AUTH_V4 }).gasReserveWei + (await this.topUpMarginWei())
    if (eth < target) {
      const { receipt } = await this.relayer.send({ to: live.safe, value: target - eth, gas: 50_000n })
      if (receipt.status !== 'success') throw new HttpError(502, 'GAS_TOPUP_FAILED', 'the Safe could not be funded for gas just now: it is retried')
    }
    const real = this.persist(acc)
    const stored: StoredGrant = { name: 'one-auth-v4', grant: v4StoredGrant({ account: live.safe, chainId: this.cfg.chainId, sessionKey: ctx.oneAuth.sessionKey as Address, permissionId: pid, salt: session.salt, deployment: d, registry: this.cfg.registry, policyId: this.v4PolicyOf({ policyId: ONE_AUTH_V4 }).policyId }), permissionId: pid, remote: named }
    Object.assign(real, { trusted: true, active: true, deactivated: undefined, sessionKey: priv, grants: [stored], policyId: stored.grant.policyId, signedCapUsdc: this.capFor(acc).toString(), managedTokenIds: [], admittedTokenIds: real.admittedTokenIds ?? [], depositsAfter: this.store.state.oneAuthKeyBlocks?.[ctx.accountKey] ?? block.toString(), historyFromBlock: block.toString(), epoch: real.epoch + 1, gen: (real.gen ?? 0) + 1, oneAuth: { ...real.oneAuth, capUsd: cap.toString(), generation: '1' } })
    this.store.save()
    this.startLoop(real)
    console.log(`[v4] ${ctx.accountKey} ${live.safe} created on V4 and running`)
    queueMicrotask(() => void this.lock(real.accountKey).run(() => this.oneAuthRemote(real)).catch((e) => logErr(`[v4] ${real.accountKey} remote:`, e)))
    return { state: 'active' }
  }

  /** The ids the operator's state has for the account: grants, revoked, superseded, and every owner op's. */
  private knownIds(acc: AccountState): Hex[] {
    return [...new Set([...acc.grants.map((g) => g.permissionId), ...acc.revoked, ...(acc.superseded ?? []), ...acc.ops.flatMap((o) => [...((o as StoredOp).ownerGrants ?? []).map((g) => g.permissionId), ...((o as StoredOp).revokes ?? [])])].map((x) => x.toLowerCase() as Hex))]
  }

  /**
   * The migration inventory (spec 010 r1 finding 4): SmartSession's SessionCreated for the Safe from the account's first
   * block (incremental from the last checkpoint), its enumeration now, and the operator's records. A mismatch is an ops
   * alert and no offer. In the background from funding; once more, at the head, by the prepare itself.
   */
  /** The first block the inventory reads SessionCreated from: before the account's first owner op (or its history). */
  private inventoryFirst(acc: AccountState): bigint {
    const first = BigInt(acc.ops.find((o) => o.opId.startsWith('own-') && o.block !== undefined)?.block ?? acc.historyFromBlock)
    const margin = this.cfg.chainId === BRIDGE_MONAD_CHAIN_ID ? 10_000n : 50n
    return first > margin ? first - margin : 0n
  }

  private readonly scanning = new Set<string>()

  /**
   * Review of #202 (P1-8): the SessionCreated scan, never under the account lock nor on a request path: at most
   * INVENTORY_PAGES_PER_PASS pages per call, its checkpoint (`scannedTo`, the events) saved after every page, resumed by
   * the next call (funding polls, the prepare that found it behind). Unreadable: tried again on the next call.
   */
  private async scanInventory(acc: AccountState): Promise<void> {
    if (this.scanning.has(acc.accountKey)) return
    this.scanning.add(acc.accountKey)
    try {
      const head = await this.client.getBlockNumber()
      const first = this.inventoryFirst(acc)
      const had = acc.oneAuth?.inventory
      const same = had && BigInt(had.scannedFrom) <= first
      let events = same ? [...had.events] : []
      let to = same ? BigInt(had.scannedTo) : first - 1n
      const page = this.cfg.oneAuthLogPage ?? 2_000n
      const until = to + page * INVENTORY_PAGES_PER_PASS < head ? to + page * INVENTORY_PAGES_PER_PASS : head
      if (to < until) {
        await sessionCreatedIds(this.client, this.cfg.registry, acc.ctx.address as Address, to + 1n, until, page, (pageTo, ids) => {
          events = [...new Set([...events, ...ids])] as Hex[]
          to = pageTo
          acc.oneAuth = { ...acc.oneAuth, inventory: { ...(acc.oneAuth?.inventory ?? { ok: false, at: now() }), scannedFrom: (same ? BigInt(had.scannedFrom) : first).toString(), scannedTo: to.toString(), events } }
          if (this.store.state.accounts[acc.accountKey] === acc) this.store.save()
        })
      }
    } finally {
      this.scanning.delete(acc.accountKey)
    }
  }

  /**
   * The inventory now, under the account lock and cheap: refused (null) while the background scan is more than
   * INVENTORY_SLACK_SECONDS of blocks or INVENTORY_LOCK_PAGES pages behind the head (no log read then); otherwise the
   * last few blocks are read, SmartSession's enumeration is read, and inventoryOf decides. A mismatch is an ops alert
   * and no offer.
   */
  private async inventoryNow(acc: AccountState): Promise<NonNullable<OneAuthState['inventory']> | null> {
    const head = await this.client.getBlockNumber()
    const had = acc.oneAuth?.inventory
    const page = this.cfg.oneAuthLogPage ?? 2_000n
    const behind = had && head > BigInt(had.scannedTo) ? head - BigInt(had.scannedTo) : 0n
    if (!had || BigInt(had.scannedFrom) > this.inventoryFirst(acc) || behind > this.toBlocks(INVENTORY_SLACK_SECONDS) || (behind + page - 1n) / page > INVENTORY_LOCK_PAGES) {
      queueMicrotask(() => void this.scanInventory(acc).catch((e) => logErr(`[v4] ${acc.accountKey} inventory scan:`, e)))
      return null
    }
    const tail = BigInt(had.scannedTo) < head ? await sessionCreatedIds(this.client, this.cfg.registry, acc.ctx.address as Address, BigInt(had.scannedTo) + 1n, head, page) : []
    const events = [...new Set([...had.events, ...tail])] as Hex[]
    const { enabled } = await readSessionState(this.client, this.cfg.registry, acc.ctx.address as Address, [], head)
    const inv = inventoryOf({ events, enabled, stored: this.knownIds(acc) })
    const out = { at: now(), scannedFrom: had.scannedFrom, scannedTo: head.toString(), events, ok: inv.ok, ...(inv.ok ? { remove: inv.remove, revoke: inv.revoke } : { code: inv.code, detail: inv.detail, unknown: inv.unknown }) }
    if (!inv.ok && had.ok !== false) logErr(`[alert] ${acc.accountKey} ONE_AUTH_INVENTORY_MISMATCH: ${inv.detail}; the move to V4 is not offered (${inv.unknown.join(',')})`, undefined)
    acc.oneAuth = { ...acc.oneAuth, inventory: out }
    if (this.store.state.accounts[acc.accountKey] === acc) this.store.save()
    return out
  }

  /** Typed, retryable: the inventory is still being read (it is never read on the request path). */
  private inventoryPending(): never {
    throw new HttpError(503, 'ONE_AUTH_INVENTORY_PENDING', 'Mamoru is still reading the permissions on your Safe: try again in a few minutes')
  }


  /** From funding, in the background: the account's pause, and the inventory of an eligible one (at most every 10 minutes). */
  private async refreshOneAuth(acc: AccountState): Promise<void> {
    if (!this.cfg.oneAuth || this.inventoryRunning.has(acc.accountKey)) return
    if (!this.onV4(acc) && !this.v4Eligible(acc)) return
    this.inventoryRunning.add(acc.accountKey)
    try {
      const p = await this.pauseRead(acc)
      if (p !== null && p !== (acc.oneAuth?.paused === true)) {
        acc.oneAuth = { ...acc.oneAuth, paused: p }
        this.store.save()
      }
      if (this.onV4(acc)) return
      const last = acc.oneAuth?.inventory?.at
      if (last && Date.now() - Date.parse(last) < 600_000) return
      await this.scanInventory(acc)
      await this.lock(acc.accountKey).run(() => this.inventoryNow(acc))
    } finally {
      this.inventoryRunning.delete(acc.accountKey)
    }
  }

  /** The account's pause now: MamoruActionPolicyV2/V3's guardian on a v5/v6 one; false on V4 (no pause, A1) and before; null unreadable. */
  private async pauseRead(acc: AccountState): Promise<boolean | null> {
    if (this.onV4(acc)) return false
    let ap: PolicyVersion['actionPolicy']
    try {
      ap = this.policyOf(acc).actionPolicy
    } catch {
      return null
    }
    if (!ap || (ap.contractVersion !== 2 && ap.contractVersion !== 3)) return false
    return readPaused(this.client, ap.address, acc.ctx.address as Address)
  }

  /** Typed refusals of the move (never the generic "try again"). */
  private refuseMigrate(code: 'ONE_AUTH_NOT_OFFERED' | 'ONE_AUTH_PAUSED' | 'ONE_AUTH_STEP_ORDER' | 'ONE_AUTH_INVENTORY_MISMATCH' | 'ONE_AUTH_DONE' | 'ONE_AUTH_STEP_IN_FLIGHT', message: string): never {
    throw new HttpError(409, code, message)
  }

  /**
   * POST migrate-v4/prepare {step}: the owner transaction of one step of the move to V4.
   * - step 0, Base: ONE Safe tx (results section 7): removeSession every enabled old id, revokeEnableSignature every
   *   known old id, trust + self-attest V4 and MamoruGasPolicyV2, enable the V4 session (the account's positions admitted),
   *   MamoruMigrationCheck.assertMigrated last.
   * - step 1, a design-C Safe on Monad: asked of the Monad operator (it holds that Safe), only once step 0 is confirmed.
   * Refused while the account is paused, and when the inventory does not read back clean.
   */
  prepareMigrateV4(ctx: AccountContext, body: unknown): Promise<OwnerTxToSign> {
    const step = (body as { step?: unknown } | null)?.step
    if (step !== 0 && step !== 1) throw new HttpError(400, 'BAD_REQUEST', 'step is 0 or 1')
    return this.lock(ctx.accountKey).run(() => (this.cfg.chainId === BRIDGE_MONAD_CHAIN_ID ? this.planRemoteMigration(ctx, body as MigrateV4Body) : step === 0 ? this.planMigration(ctx) : this.planMonadStep(ctx)))
  }

  /** Refused while paused (typed), and while the pause cannot be read (retryable 503); the read is kept for the view. */
  private async assertNotPaused(acc: AccountState): Promise<void> {
    const p = await this.pauseRead(acc)
    if (p === null) throw new HttpError(503, 'PAUSE_STATE_UNAVAILABLE', 'whether Mamoru is paused on your Safe could not be read just now: nothing was changed, try again in a minute')
    if (p !== (acc.oneAuth?.paused === true) && this.store.state.accounts[acc.accountKey]) {
      acc.oneAuth = { ...acc.oneAuth, paused: p }
      this.store.save()
    }
    if (p) this.refuseMigrate('ONE_AUTH_PAUSED', 'Mamoru is paused on your Safe: the update waits until the pause ends')
  }

  /**
   * otto/mamoru#356 (R7): the one remote the account's V4 session may register, pinned in the session the owner signs:
   * the Monad operator's remote session key for this account (stable: that operator keeps the key it gave, `remoteKey`).
   * A leaked session key can then register no remote of its own (V4.registerRemote derives the remote from the key it is
   * given). An account whose policy has a remote bucket waits for it (503 while that operator does not answer: signing
   * without it would leave the bucket unusable until another signature). Any other account gets it when that operator
   * answers, so a remote bucket added later needs no new signature, and none when it does not (logged): a Base-only
   * Start never waits on Monad.
   */
  private async v4RemoteBinding(acc: AccountState, policyOf: Pick<AccountState, 'policyId'> = acc): Promise<{ domain: number; sessionKey: Address } | null> {
    const peer = this.cfg.remotePeers?.[BRIDGE_MONAD_CHAIN_ID]
    let needed = true
    try {
      needed = !!this.v4PolicyOf(policyOf).remoteBuckets?.length
    } catch {}
    const unreachable = () => new HttpError(503, 'REMOTE_UNAVAILABLE', 'Mamoru on Monad is not reachable right now: nothing was changed, try again in a few minutes')
    if (!peer) {
      if (needed) throw unreachable()
      return null
    }
    // RC-14: refused by us, for as long as no Safe is known there, and not by a network that is down.
    if (needed && creationFileOff(acc) && this.guardianBlocksRemote(acc.accountKey, acc.ctx)) throw new HttpError(409, 'REMOTE_NOT_OFFERED', 'Mamoru makes no Safe on Monad for your account now, so this was not started and nothing was changed')
    try {
      const key = getAddress(await peer.key(acc.ctx))
      // A zero key would be pinned for good (V4 refuses it: BadBridge(5)); it counts as no answer.
      if (BigInt(key) === 0n) throw new Error('the remote operator gave the zero address as session key')
      return { domain: V4_DOMAIN_BY_CHAIN[BRIDGE_MONAD_CHAIN_ID]!, sessionKey: key }
    } catch (e) {
      logErr(`[v4] ${acc.accountKey} remote key${needed ? '' : ' (no remote bucket: the session registers none)'}:`, e)
      if (needed) throw unreachable()
      return null
    }
  }

  /**
   * Review of #356 (P1): an account whose V4 home grant carries no pinned remote (StoredGrant.remote absent: built
   * before #356, a fallback-only session whose key may call V4.registerRemote with any remote session key) is never
   * run. It winds down: its engine loop stops and no new remote work is done for it (no new risk), it goes inactive
   * (ONE_AUTH_LEGACY_SESSION), and the grant, still enabled on the Safe, moves to `superseded`, so the owner's next Stop
   * revokes it and a new Start waits for that Stop (STOP_FIRST). Unwinding stays open (review P1-4): what the account
   * holds is left as recorded (managed and admitted positions, its remote on Monad), the owner's Stop closes the open
   * positions from the chain as for any account, and a return of the Monad balance home goes on (tickReturns does not
   * need the home active). True when the account holds such a grant (then retired, if it was active). A shadow only
   * refuses to run it.
   */
  private retireUnpinnedV4Home(acc: AccountState): boolean {
    const unpinned = acc.grants.filter((g) => g.name === 'one-auth-v4' && g.grant.salt.toLowerCase() !== V4_REMOTE_SESSION_SALT.toLowerCase() && g.remote === undefined)
    if (!unpinned.length) return false
    this.stopLoop(acc.accountKey)
    if (this.cfg.shadow || !acc.active) return true
    logErr('[alert]', `[v4] ${acc.accountKey} ${acc.ctx.address}: its V4 home session predates the pinned remote (#356): not run; the owner's next stop revokes ${unpinned.map((g) => g.permissionId).join(', ')}`)
    acc.deactivated = { code: 'ONE_AUTH_LEGACY_SESSION', block: acc.grantsFromBlock ?? acc.historyFromBlock, at: now() }
    acc.active = false
    // unrevoked keeps every id already in `superseded` (a GRANTS_PARTLY_REVOKED leftover included) and adds these.
    acc.superseded = unrevoked(acc, [])
    acc.grants = []
    this.store.save()
    return true
  }

  private async planMigration(ctx: AccountContext): Promise<OwnerTxToSign> {
    this.assertLive()
    const { acc, live } = this.account(ctx, { readOnly: true })
    this.assertStepOpen(acc, 0)
    if (!this.v4Eligible(acc)) this.refuseMigrate('ONE_AUTH_NOT_OFFERED', 'the update is not offered for this account')
    await this.assertNotPaused(acc)
    if (!acc.sessionKey) throw new Error(`${acc.accountKey} has no session key`)
    this.assertEngineSettled(acc)
    const inv = (await this.inventoryNow(acc)) ?? this.inventoryPending()
    if (!inv.ok || !inv.remove || !inv.revoke) this.refuseMigrate('ONE_AUTH_INVENTORY_MISMATCH', 'Mamoru could not account for every permission on your Safe: nothing was prepared, and the team was alerted')
    const d = this.cfg.oneAuth!
    const r = await readSafe(this.client, live.safe, this.cfg.registry)
    const admit = this.sizingPositions(acc, r).map((p) => p.tokenId).slice(0, V4_MAX_ADMIT)
    const cap = v4CapUsdOf(this.capFor(acc)) // the cap D1 holds for the account: the Worker derives the same C (review of #202)
    const { nonces } = await readSessionState(this.client, this.cfg.registry, live.safe, inv.revoke, r.block)
    const remote = await this.v4RemoteBinding(acc)
    const { nonce: safeNonce } = await readSafeNonce(this.client, live.safe)
    // The one builder the Worker rebuilds with (packages/account/one-auth buildMigrateV4): explicit inputs only.
    const input: MigrateV4Input = { remote, chainId: this.cfg.chainId, safe: live.safe, safeNonce: safeNonce.toString(), step: 0, capUsdc: cap.toString(), sessionKey: privateKeyToAccount(acc.sessionKey).address, generation: '1', admit: admit.map(String), oldPermissionIds: inv.revoke, removeIds: inv.remove, noncesBefore: nonces.map(String), home: '0x0000000000000000000000000000000000000000', homeDomain: 0 }
    const tx = buildMigrateV4(input, this.cfg.registry)
    const stored: StoredGrant = { name: 'one-auth-v4', grant: v4StoredGrant({ account: live.safe, chainId: this.cfg.chainId, sessionKey: privateKeyToAccount(acc.sessionKey).address, permissionId: tx.permissionId, salt: v4HomeSessionSalt(1n), deployment: d, registry: this.cfg.registry }), permissionId: tx.permissionId, remote, ...(admit.length ? { admit: admit.map(String) } : {}) }
    const summary = baseStepLines({ remove: inv.remove.length, revoke: inv.revoke.length, capUsd: cap, admitted: admit.length, ...(this.v4PolicyOf(acc).remoteBuckets?.length ? { remoteChain: 'Monad' } : {}) })
    return this.hold(acc, live, 'migrate-v4', tx.calls, summary, { step: 0, grants: [stored], revokes: inv.revoke, removes: inv.remove, capUsdc: this.signedCapOf(acc).toString(), v4CapUsd: cap.toString(), built: { input, safeTxHash: tx.safeTxHash } })
  }

  /** Base side of step 1: refused before step 0 is confirmed; the Monad operator builds it on the design-C Safe. */
  private async planMonadStep(ctx: AccountContext): Promise<OwnerTxToSign> {
    this.assertLive()
    const { acc } = this.account(ctx, { readOnly: true })
    const done = this.v4StepsDone(acc)
    if (!done.has(0) || !this.onV4(acc)) this.refuseMigrate('ONE_AUTH_STEP_ORDER', 'the Base step of the update must be confirmed first')
    this.assertStepOpen(acc, 1)
    const c = this.designC(acc)
    if (!c) this.refuseMigrate('ONE_AUTH_NOT_OFFERED', 'this account has no Safe on Monad to update')
    await this.assertNotPaused(acc)
    const peer = this.cfg.remotePeers?.[c.chainId]
    if (!peer?.migrateV4) throw new HttpError(503, 'REMOTE_UNAVAILABLE', 'Mamoru on Monad is not reachable right now: nothing was changed, try again in a few minutes')
    // Review of #202 r2 (Opus 1): the destination is the remote V4 registered (its address and C read on chain), checked
    // against the account's keys; before V4 registers it there is no step 1 (typed, retryable).
    const d = this.cfg.oneAuth!
    const reg = await readV4Remote(this.client, d.policy, acc.ctx.address as Address, V4_DOMAIN_BY_CHAIN[c.chainId]!)
    if (!reg) throw new HttpError(503, 'REMOTE_UNAVAILABLE', 'your Safe on Base could not be read just now: nothing was changed, try again in a minute')
    if (BigInt(reg.remote) === 0n) throw new HttpError(409, 'ONE_AUTH_REMOTE_PENDING', 'Mamoru is still creating your new Safe on Monad: try again in a few minutes')
    const target = this.v4RemoteTarget(acc, reg.sessionKey, reg.capUsd)
    if (!target || target.address.toLowerCase() !== reg.remote.toLowerCase()) throw new HttpError(409, 'REMOTE_SAFE_MISMATCH', 'your Safe on Monad is being registered again: try again in a few minutes')
    const tx = (await peer.migrateV4(this.remoteContext(acc, c), 'prepare', { step: 1, home: acc.ctx.address as Address, capUsdc: target.spec.capUsdc, moveTo: target.address }).catch(peerRefusal)) as OwnerTxToSign
    if (!tx || typeof tx.safeTxHash !== 'string' || tx.chainId !== c.chainId || tx.safe.toLowerCase() !== c.address.toLowerCase()) throw new HttpError(502, 'REMOTE_UNAVAILABLE', 'Mamoru on Monad answered with something else: nothing was signed')
    // The destination the Monad operator read from its built calls must be the one the account's keys give (or none moves).
    if (tx.moveTo && tx.moveTo.toLowerCase() !== target.address.toLowerCase()) throw new HttpError(409, 'REMOTE_SAFE_MISMATCH', 'the destination is not your new Safe on Monad: nothing was prepared')
    return { ...tx, step: 1, ...(tx.moveTo ? { moveTo: tx.moveTo, remote: { chainId: c.chainId, address: tx.moveTo, spec: target.spec } } : {}) }
  }

  /**
   * Monad side of step 1, on the design-C Safe itself: home migrated on Base (read there: V4's config of the home is
   * set), `moveTo` V4's own derivation of the account's new Safe here (the twin over the keys, this operator's session
   * key, the home's C, and V4's registration on Base when there is one). One Safe tx: remove and revoke this Safe's old
   * sessions, trust + attest, enable a V4 session (home = the Base account: it may only manage its positions here and
   * send funds home), move its idle USDC and WMON to `moveTo`, assertMigrated.
   */
  private async planRemoteMigration(ctx: AccountContext, body: MigrateV4Body): Promise<OwnerTxToSign> {
    this.assertLive()
    const { acc, live } = this.account(ctx, { readOnly: true })
    const spec = ctx.remote
    const baseKey = baseKeyOf(ctx.accountKey, this.cfg.chainId)
    if (!spec || !baseKey || isOneAuthV4(spec.policyId) || body?.step !== 1) this.refuseMigrate('ONE_AUTH_NOT_OFFERED', 'this Safe has no update to make')
    if (this.onV4(acc)) this.refuseMigrate('ONE_AUTH_DONE', 'your Safe on Monad is already updated')
    if (this.v4StepInFlight(acc, 1)) this.refuseMigrate('ONE_AUTH_STEP_IN_FLIGHT', 'this step of the update is already on its way: wait for it to settle')
    const d = this.cfg.oneAuth
    if (!d || !this.cfg.homeClient) this.refuseMigrate('ONE_AUTH_NOT_OFFERED', 'the update is not available on Monad yet')
    const home = getAddress(String(body.home)) as Address
    const homeCfg = await this.cfg.homeClient.readContract({ address: d.policy, abi: mamoruActionPolicyV4Abi, functionName: 'configOf', args: [home] }).catch(() => null)
    if (!homeCfg) throw new HttpError(503, 'HOME_UNAVAILABLE', 'your Safe on Base could not be read just now: nothing was changed, try again in a minute')
    if (!homeCfg.set) this.refuseMigrate('ONE_AUTH_STEP_ORDER', 'the Base step of the update must be confirmed first')
    // Spec 010 A1: V4 has no pause, so the home's V4 config is the only thing step 1 waits for.
    const priv = this.store.state.remoteKeys?.[baseKey]
    if (!priv) throw new HttpError(409, 'REMOTE_KEY_UNKNOWN', 'this Safe names a session key this operator did not give')
    const sessionKey = privateKeyToAccount(priv).address
    const v4spec: RemoteSpec = { chainId: this.cfg.chainId, policyId: ONE_AUTH_V4_REMOTE, sessionKey, validAfter: 0, validUntil: 0, capUsdc: homeCfg.capUsd.toString(), home, homeDomain: V4_DOMAIN_BY_CHAIN[BASE_CHAIN_ID]! }
    const target = v4RemoteFromSpec({ address: home, owners: ctx.owners, passkey: ctx.passkey }, v4spec, this.cfg.registry, BASE_CHAIN_ID)
    if (target.address.toLowerCase() !== String(body.moveTo).toLowerCase()) throw new HttpError(409, 'REMOTE_SAFE_MISMATCH', 'the destination is not your new Safe on Monad: nothing was prepared')
    const registered = await this.cfg.homeClient.readContract({ address: d.policy, abi: mamoruActionPolicyV4Abi, functionName: 'remoteOf', args: [home, V4_DOMAIN_BY_CHAIN[this.cfg.chainId]!] }).catch(() => null)
    if (registered && BigInt(registered.remote) !== 0n && registered.remote.toLowerCase() !== target.address.toLowerCase()) throw new HttpError(409, 'REMOTE_SAFE_MISMATCH', 'V4 on Base registered another Safe here: nothing was prepared')
    this.assertEngineSettled(acc)
    // Review of #202 (P1-8): the scan runs in the background (it starts here when behind); the prepare only finishes it.
    const inv = (await this.inventoryNow(this.store.state.accounts[acc.accountKey] ?? acc)) ?? this.inventoryPending()
    if (!inv.ok || !inv.remove || !inv.revoke) {
      this.refuseMigrate('ONE_AUTH_INVENTORY_MISMATCH', 'Mamoru could not account for every permission on your Safe on Monad: nothing was prepared, and the team was alerted')
    }
    const r = await readSafe(this.client, live.safe, this.cfg.registry)
    const admit = this.sizingPositions(acc, r).map((p) => p.tokenId).slice(0, V4_MAX_ADMIT)
    const { nonces } = await readSessionState(this.client, this.cfg.registry, live.safe, inv.revoke, r.block)
    const { nonce: safeNonce } = await readSafeNonce(this.client, live.safe)
    const transfers = (['USDC', 'WMON'] as const).filter((t) => isDeployed(t, this.cfg.registry) && (r.tokens[t] ?? 0n) > 0n).map((t) => ({ token: address(t, this.cfg.registry), amount: r.tokens[t]!.toString() }))
    // Review of #202 (P1-11): the old Safe keeps one V4 session that can move no value (C = 1 unit): it is retired, not run.
    const input: MigrateV4Input = { chainId: this.cfg.chainId, safe: live.safe, safeNonce: safeNonce.toString(), step: 1, capUsdc: RETIRED_SAFE_CAP_USD.toString(), sessionKey, generation: '1', admit: admit.map(String), oldPermissionIds: inv.revoke, removeIds: inv.remove, noncesBefore: nonces.map(String), home, homeDomain: V4_DOMAIN_BY_CHAIN[BASE_CHAIN_ID]!, ...(transfers.length ? { moveTo: target.address, transfers } : {}) }
    const tx = buildMigrateV4(input, this.cfg.registry)
    const stored: StoredGrant = { name: 'one-auth-v4', grant: v4StoredGrant({ account: live.safe, chainId: this.cfg.chainId, sessionKey, permissionId: tx.permissionId, salt: V4_REMOTE_SESSION_SALT, deployment: d, registry: this.cfg.registry, policyId: ONE_AUTH_V4_REMOTE }), permissionId: tx.permissionId, ...(admit.length ? { admit: admit.map(String) } : {}) }
    const summary = monadStepLines({ remove: inv.remove.length, revoke: inv.revoke.length, moveTo: target.address, tokens: (['USDC', 'WMON'] as const).filter((t) => (r.tokens[t] ?? 0n) > 0n).map((t) => `${fmtUnits(r.tokens[t]!, entry(t, this.cfg.registry).decimals ?? 18)} ${t}`), positions: admit.length })
    return this.hold(acc, live, 'migrate-v4', tx.calls, summary, { step: 1, grants: [stored], revokes: inv.revoke, removes: inv.remove, capUsdc: homeCfg.capUsd.toString(), home, built: { input, safeTxHash: tx.safeTxHash } })
  }

  /**
   * otto/mamoru#428 (spec 014), step 1 of leaving Monad, on a design-C Safe here: ONE owner Safe tx (buildReturnHome) that
   * removes every session on the Safe (Stop's set) and CCTP-burns its whole USDC to the owner's Base Safe `home`. Held as a
   * Stop, so it settles as one (the engine stops, the grants are revoked); the burn is then kept as an owner-signed release
   * that the home mints. Refused while a position is open or WMON is held: #427 winds those down first, so nothing is
   * priced at signing time. `home` comes from the app; the Worker checks it is the owner's own Base Safe before signing.
   */
  prepareReturnHome(ctx: AccountContext, body: unknown): Promise<OwnerTxToSign> {
    return this.lock(ctx.accountKey).run(() => this.planReturnHome(ctx, body))
  }

  /**
   * otto/mamoru#428 (spec 014 RH-07): whether this operator's own refusal of the owner sale still stands for a Safe holding
   * `wmon`: recorded for exactly this balance, at most RETURN_SELL_REFUSAL_MS ago.
   */
  private sellRefusalStands(acc: AccountState, wmon: bigint): boolean {
    const x = acc.monadSellRefused
    return !!x && x.code === 'MONAD_DEPTH_TOO_LOW' && x.wmon === wmon.toString() && Date.now() - Date.parse(x.at) < RETURN_SELL_REFUSAL_MS
  }

  /**
   * otto/mamoru#428 (spec 014 RH-07), step A0 on a design-C Safe here whose engine cannot sell: ONE owner Safe tx
   * (buildMonadSell) that sells the Safe's whole WMON to USDC on the growth pool, paid to the Safe itself. It revokes
   * nothing, sends nothing and is not a Stop: the account stays active. Only for a Safe with no open position, WMON above
   * dust, and whose session's swaps the action policy refuses for the pool's depth (#410): any other Safe's WMON is the
   * engine's to sell, with no signature. The minimum out is the full sale's QuoterV2 quote less 30 bps; a quote more than
   * 300 bps under the TWAP value is refused (MONAD_DEPTH_TOO_LOW) and that refusal is kept on the account, which is what
   * lets the USDC go home alone. The Worker rebuilds the tx and checks the amount and the price from its own reads.
   */
  prepareMonadSell(ctx: AccountContext): Promise<OwnerTxToSign> {
    return this.lock(ctx.accountKey).run(() => this.planMonadSell(ctx))
  }

  /**
   * otto/mamoru#428 (spec 014), Monad side (`POST return-home/status {home}`, from the Base operator): where this design-C
   * Safe stands on its way out, read from the chain now, with the lines the next prepare would show. Signs and records
   * nothing. `done`: no session enabled and no USDC left. A read that fails is a 503: the caller keeps its last answer.
   */
  async returnHomeStatus(ctx: AccountContext, body: unknown): Promise<ReturnHomeStatus> {
    if (this.cfg.chainId !== BRIDGE_MONAD_CHAIN_ID || !ctx.remote || isOneAuthV4(ctx.remote.policyId)) throw new HttpError(409, 'NOT_A_REMOTE', 'this Safe has nothing to send home')
    const h = (body as { home?: unknown } | null)?.home
    if (typeof h !== 'string' || !isAddress(h) || BigInt(h) === 0n) throw new HttpError(400, 'BAD_REQUEST', 'home must be the address of your Safe on Base')
    const home = getAddress(h)
    const { acc, live } = this.account(ctx, { readOnly: true })
    const unavailable = () => new HttpError(503, 'REMOTE_UNAVAILABLE', 'the Safe on Monad could not be read just now')
    const r = await this.readOf(acc, live.safe).catch(() => null)
    if (!r) throw unavailable()
    const base = { usdc: r.usdc.toString(), wmon: (r.tokens.WMON ?? 0n).toString(), block: r.block.toString() }
    if (!r.deployed) return { next: 'done', sessions: 0, openPositions: 0, ...base, home: [] }
    const listed = await this.listedEnabled(live)
    if (!listed) throw unavailable()
    const open = r.positions.filter((p) => p.liquidity > 0n || p.tokensOwed0 > 0n || p.tokensOwed1 > 0n).length
    const wmon = r.tokens.WMON ?? 0n
    const facts = { sessions: listed.length, openPositions: open, ...base }
    if (!listed.length && r.usdc === 0n) return { next: 'done', ...facts, home: [] }
    const plain = returnHomeLines({ sessions: listed.length, usdc: r.usdc, home })
    const moving = this.stopInFlight(acc) || acc.ops.some((o) => o.opId.startsWith('own-') && !!(o as StoredOp).monadSell && o.state !== 'confirmed' && o.state !== 'failed')
    if (moving) return { next: 'in-flight', ...facts, home: plain }
    if (open) return { next: 'unwinding', ...facts, home: plain }
    if (wmon <= RETURN_HOME_WMON_DUST) return { next: 'return-home', ...facts, home: plain }
    if (this.sellRefusalStands(acc, wmon)) return { next: 'return-home', ...facts, home: returnHomeLines({ sessions: listed.length, usdc: r.usdc, home, wmonStays: wmon }) }
    // WMON held: the engine's to sell, unless the action policy refuses its swaps for the pool's depth (then the owner's).
    const reg = this.cfg.registry
    const pool = entry(MONAD_SELL_POOL, reg)
    const ap = this.enginePolicyOf(acc).actionPolicy
    if (!ap || ap.contractVersion !== 3) return { next: 'unwinding', ...facts, home: plain }
    try {
      const held = (await depthShortOf(this.client as never, ap.address, live.safe, [{ name: MONAD_SELL_POOL, address: pool.address as Address, token0: address(pool.token0!, reg), token1: address(pool.token1!, reg) }], r.block)).length > 0
      if (!held) return { next: 'unwinding', ...facts, home: plain }
      const quote = await this.v3.quoteExactInputSingle(this.client, { tokenIn: address('WMON', reg), tokenOut: address('USDC', reg), fee: pool.fee!, amountIn: wmon, blockNumber: r.block })
      const min = monadSellMinOut(quote)
      return { next: 'monad-sell', ...facts, sell: monadSellLines(wmon, min), home: returnHomeLines({ sessions: listed.length, usdc: r.usdc + min, home, afterSale: true }) }
    } catch (e) {
      logErr(`[return] ${acc.accountKey} status: the pool could not be read:`, e)
      throw unavailable()
    }
  }

  /** otto/mamoru#428 (Base): the last status each account's Monad peer gave (returnHomeStatus), and when it was asked. */
  private readonly returnPeer = new Map<string, { at: number; asking: boolean; status?: ReturnHomeStatus }>()

  /**
   * The Monad peer's last answer for the account's design-C Safe, never older than it can help: asked again in the
   * background once RETURN_STATUS_MS old (the view is read on every funding poll and must not wait on Monad). Undefined
   * until the peer has answered once.
   */
  private returnPeerStatus(acc: AccountState, rs: RemoteSafeRecord): ReturnHomeStatus | undefined {
    const ask = this.cfg.remotePeers?.[rs.chainId]?.returnHomeStatus
    const peer = this.cfg.remotePeers?.[rs.chainId]
    if (!peer || !ask) return undefined
    let e = this.returnPeer.get(acc.accountKey)
    if (!e) this.returnPeer.set(acc.accountKey, (e = { at: 0, asking: false }))
    if (!e.asking && Date.now() - e.at >= RETURN_STATUS_MS) {
      const entry = e
      entry.asking = true
      void ask
        .call(peer, this.remoteContext(acc, rs), acc.ctx.address as Address)
        .then((status) => {
          if (status) entry.status = status
        })
        .catch(() => {})
        .finally(() => {
          entry.at = Date.now()
          entry.asking = false
        })
    }
    return e.status
  }

  /**
   * otto/mamoru#428 (spec 014 RH-01, RH-06, RH-10): the "What's new" view of leaving Monad (`policy: 'base-v8'`), or null:
   * for an account in the `base_v8` scope, here on Base, that still has the renewal to v8 to sign or a design-C Safe on
   * Monad with a session or USDC left. Steps in order: the owner sale (only where the Monad peer says the engine cannot
   * sell), the return home, the renewal to v8. An account with a Safe on Monad is offered nothing until its peer has
   * answered (fail closed: the Monad step is never left out of the screen).
   */
  private baseV8View(acc: AccountState): WhatsNew | null {
    const v8 = this.cfg.v8Policy
    if (!v8 || this.cfg.chainId === BRIDGE_MONAD_CHAIN_ID || !this.inScope(acc, 'base_v8') || this.onV4(acc)) return null
    const target = this.v4Target(acc)
    const renewLeft = !!target && target.policyId === v8.policyId
    const onV8 = acc.policyId === v8.policyId
    if (!renewLeft && !onV8) return null
    const rs = this.designC(acc)
    const steps: WhatsNew['steps'] = []
    if (rs && rs.chainId === BRIDGE_MONAD_CHAIN_ID) {
      const st = this.returnPeerStatus(acc, rs)
      if (!st) return null
      const waiting = st.next === 'unwinding' || st.next === 'in-flight' ? { waiting: st.next } : {}
      if (st.next === 'monad-sell') steps.push({ chain: 'monad', kind: 'monad-sell', summary: st.sell ?? [] })
      steps.push({ chain: 'monad', kind: 'return-home', summary: st.home, ...(st.next === 'done' ? { done: true } : {}), ...waiting })
    }
    steps.push({ chain: 'base', kind: 'renew', summary: v8MoveLines(v8, !!rs), ...(renewLeft ? {} : { done: true }) })
    const currentStep = steps.findIndex((x) => !x.done)
    if (currentStep < 0) return null
    return { policy: 'base-v8', points: steps.length > 1 ? leaveMonadPoints(v8, steps.length) : [v8MoveLines(v8, false)[0]!], signatures: steps.length as 1 | 2 | 3, currentStep, steps }
  }

  /** The signed step A0: only a prepare of prepareMonadSell is sent through here; it runs and settles as a transfer does. */
  submitMonadSell(ctx: AccountContext, body: OwnerSignature): Promise<OpView> {
    const p = body && typeof body.prepareId === 'string' ? this.prepared.get(body.prepareId) : undefined
    if (!p || p.accountKey !== ctx.accountKey || p.kind !== 'transfer' || !p.monadSell) return Promise.reject(new HttpError(404, 'PREPARE_UNKNOWN', 'no such prepared transaction for this account'))
    return this.submit(ctx, 'transfer', body)
  }

  private async planMonadSell(ctx: AccountContext): Promise<OwnerTxToSign> {
    this.assertLive()
    if (this.cfg.chainId !== BRIDGE_MONAD_CHAIN_ID || !ctx.remote || isOneAuthV4(ctx.remote.policyId)) throw new HttpError(409, 'NOT_A_REMOTE', 'this Safe has nothing to sell')
    const { acc, live } = this.account(ctx, { readOnly: true })
    if (this.stopInFlight(acc)) throw new HttpError(409, 'STOP_IN_FLIGHT', 'a stop of this Safe is already on its way')
    this.assertEngineSettled(acc)
    const r = await this.readOf(acc, live.safe)
    if (!r.deployed) throw new HttpError(409, 'NOT_DEPLOYED', 'the Safe is not deployed yet')
    const pending = () => new HttpError(409, 'MONAD_UNWIND_PENDING', 'Mamoru is still moving your Monad position to USDC: try again in a few minutes')
    if (r.positions.some((p) => p.liquidity > 0n || p.tokensOwed0 > 0n || p.tokensOwed1 > 0n)) throw pending()
    const wmon = r.tokens.WMON ?? 0n
    if (wmon <= RETURN_HOME_WMON_DUST) throw new HttpError(409, 'NOTHING_TO_SELL', 'there is no WMON to sell in this Safe')
    const reg = this.cfg.registry
    const pool = entry(MONAD_SELL_POOL, reg)
    const unavailable = () => new HttpError(503, 'REMOTE_UNAVAILABLE', 'Mamoru could not read the pool on Monad just now: nothing was prepared, try again in a minute')
    // Held by the depth check (#410)? Read as the contract reads it. Not held: the engine sells it itself.
    const ap = this.enginePolicyOf(acc).actionPolicy
    if (!ap || ap.contractVersion !== 3) throw pending()
    let held: boolean
    let quote: bigint
    let twapTick: number
    try {
      held = (await depthShortOf(this.client as never, ap.address, live.safe, [{ name: MONAD_SELL_POOL, address: pool.address as Address, token0: address(pool.token0!, reg), token1: address(pool.token1!, reg) }], r.block)).length > 0
      if (!held) throw pending()
      quote = await this.v3.quoteExactInputSingle(this.client, { tokenIn: address('WMON', reg), tokenOut: address('USDC', reg), fee: pool.fee!, amountIn: wmon, blockNumber: r.block })
      twapTick = await twapTickAt(this.client, pool.address as Address, MONAD_SELL_TWAP_WINDOW_SECONDS, r.block)
    } catch (e) {
      if (e instanceof HttpError) throw e
      logErr(`[return] ${acc.accountKey} sale: the pool could not be read:`, e)
      throw unavailable()
    }
    const amountOutMinimum = monadSellMinOut(quote)
    const refusal = monadSellPrice({ amountIn: wmon, amountOutMinimum, quote, twapTick }, reg)
    const stored = this.store.state.accounts[acc.accountKey]
    if (refusal) {
      // Kept with what was read: the only thing that lets a return home leave the WMON behind (planReturnHome).
      if (stored) {
        stored.monadSellRefused = { code: 'MONAD_DEPTH_TOO_LOW', wmon: wmon.toString(), quote: quote.toString(), twapValue: monadSellTwapValue(wmon, twapTick, reg).toString(), block: r.block.toString(), at: new Date().toISOString() }
        this.store.save()
      }
      console.log(`[return] ${acc.accountKey} sale of ${fmtUnits(wmon, 18)} WMON refused (${refusal}): quote ${fmtUsdc(quote)} USDC against ${fmtUsdc(monadSellTwapValue(wmon, twapTick, reg))} at the TWAP, block ${r.block}`)
      throw new HttpError(409, 'MONAD_DEPTH_TOO_LOW', 'the pool on Monad is too shallow to sell your WMON at a fair price right now: your USDC can still come home')
    }
    if (stored?.monadSellRefused) {
      delete stored.monadSellRefused
      this.store.save()
    }
    const { nonce } = await readSafeNonce(this.client, live.safe)
    // A deadline in the batch itself: a signature that is not sent now cannot be run later at this minimum.
    const input: MonadSellInput = { chainId: this.cfg.chainId, safe: live.safe, safeNonce: nonce.toString(), amountIn: wmon.toString(), amountOutMinimum: amountOutMinimum.toString(), deadline: (Math.floor(Date.now() / 1000) + MONAD_SELL_LIFETIME_SECONDS).toString() }
    const tx = buildMonadSell(input, reg)
    const summary = monadSellLines(wmon, amountOutMinimum)
    return this.hold(acc, live, 'transfer', tx.calls, summary, { monadSell: { input, safeTxHash: tx.safeTxHash } })
  }

  /**
   * otto/mamoru#428 (spec 014 RH-11), on Base, asked by the Worker before the Monad operator prepares the return home: the
   * account's fence. Taken under the account lock, the one an engine review signs and sends its bridges under, and on disk
   * before this answers: from then on no bridge to Monad is signed for the account, and every one signed before is in the
   * bridge journal. While any of those is not terminal (it may still mint USDC on the Monad Safe after the owner's burn):
   * 409 BRIDGE_IN_FLIGHT, nothing prepared; the fence stays, so the wait ends. Without a bridge journal nothing is answered
   * (503): a fence that is not on disk fences nothing.
   */
  returnHomeFence(ctx: AccountContext): Promise<{ fenced: true; at: string }> {
    if (this.cfg.chainId !== BASE_CHAIN_ID && this.cfg.policy.chain !== 'fork') return Promise.reject(new HttpError(409, 'NOT_A_HOME', 'the fence of a return home is taken on Base'))
    const bridge = this.cfg.bridgeMonad
    if (!bridge) return Promise.reject(new HttpError(503, 'REMOTE_UNAVAILABLE', 'Mamoru could not check the transfers to your Safe on Monad just now: nothing was prepared, try again in a minute'))
    return this.lock(ctx.accountKey).run(async () => {
      let f: ReturnType<MonadBridge['fence']>
      try {
        f = bridge.fence(ctx.accountKey)
      } catch (e) {
        logErr(`[return] ${ctx.accountKey} fence not written:`, e)
        throw new HttpError(503, 'REMOTE_UNAVAILABLE', 'Mamoru could not check the transfers to your Safe on Monad just now: nothing was prepared, try again in a minute')
      }
      if (f.open.length) {
        console.log(`[return] ${ctx.accountKey} fenced at ${f.at}; ${f.open.length} bridge(s) to Monad not terminal (${f.open.map((b) => `${b.id.slice(0, 10)} ${b.state}`).join(', ')})`)
        throw new HttpError(409, 'BRIDGE_IN_FLIGHT', 'a transfer to your Safe on Monad is still on its way: try again once it lands, in about 20 minutes')
      }
      return { fenced: true as const, at: f.at }
    })
  }

  private async planReturnHome(ctx: AccountContext, body: unknown): Promise<OwnerTxToSign> {
    this.assertLive()
    if (this.cfg.chainId !== BRIDGE_MONAD_CHAIN_ID || !ctx.remote || isOneAuthV4(ctx.remote.policyId)) throw new HttpError(409, 'NOT_A_REMOTE', 'this Safe has nothing to send home')
    const h = (body as { home?: unknown } | null)?.home
    if (typeof h !== 'string' || !isAddress(h) || BigInt(h) === 0n) throw new HttpError(400, 'BAD_REQUEST', 'home must be the address of your Safe on Base')
    const home = getAddress(h)
    const { acc, live } = this.account(ctx, { readOnly: true })
    if (home.toLowerCase() === live.safe.toLowerCase()) throw new HttpError(400, 'BAD_REQUEST', 'home must be the address of your Safe on Base')
    if (this.stopInFlight(acc)) throw new HttpError(409, 'STOP_IN_FLIGHT', 'a stop of this Safe is already on its way')
    if (!(await this.enforceGrants(acc))) throw new HttpError(503, 'GRANT_CHECK_UNAVAILABLE', 'the approvals on your Safe could not be read just now: nothing was changed, try again in a minute')
    const r = await this.readOf(acc, live.safe)
    if (!r.deployed) throw new HttpError(409, 'NOT_DEPLOYED', 'the Safe is not deployed yet')
    const open = r.positions.filter((p) => p.liquidity > 0n || p.tokensOwed0 > 0n || p.tokensOwed1 > 0n)
    const wmon = r.tokens.WMON ?? 0n
    // Spec 014 RH-07: WMON still held goes first (the engine's sale, or the owner's step A0 where the engine cannot sell).
    // Only this operator's own refusal of that sale for the pool's depth, of this very balance and recent, lets the USDC go
    // home alone: the WMON then stays the owner's on Monad, and the summary says so.
    const wmonStays = wmon > RETURN_HOME_WMON_DUST && !open.length && this.sellRefusalStands(acc, wmon)
    if (open.length || (wmon > RETURN_HOME_WMON_DUST && !wmonStays)) throw new HttpError(409, 'MONAD_UNWIND_PENDING', 'Mamoru is still moving your Monad position to USDC: try again in a few minutes')
    // Spec 014 RH-02 (threats S5): the sessions removed are the ones SmartSession lists as enabled on the Safe now, whether
    // this account knows them or not, and no other (the Worker reads the same list and refuses any other set).
    const revokes = await this.listedEnabled(live)
    if (!revokes) throw new HttpError(503, 'GRANT_CHECK_UNAVAILABLE', 'the approvals on your Safe could not be read just now: nothing was changed, try again in a minute')
    if (!revokes.length && r.usdc === 0n) throw new HttpError(409, 'NOTHING_TO_STOP', 'nothing to send home and no approval to revoke')
    const { nonce } = await readSafeNonce(this.client, live.safe)
    const input: ReturnHomeInput = { chainId: this.cfg.chainId, safe: live.safe, safeNonce: nonce.toString(), home, amountUsdc: r.usdc.toString(), removeIds: revokes }
    const tx = buildReturnHome(input, this.cfg.registry)
    const summary = returnHomeLines({ sessions: revokes.length, usdc: r.usdc, home, ...(wmonStays ? { wmonStays: wmon } : {}) })
    return this.hold(acc, live, 'stop', tx.calls, summary, { revokes, returnHome: { input, safeTxHash: tx.safeTxHash } })
  }

  /**
   * otto/mamoru#428 (review r1): every confirmed return home of this account whose burn is not recorded yet, read from its
   * own transaction's receipt: kept as a burned owner-signed release only when that receipt holds exactly one
   * DepositForBurn of the signed amount, from this Safe, of this chain's USDC, to the signed home on Base, open caller, no
   * fee. Anything else is recorded as why not (nothing reported home, an alert): the USDC then shows on this Safe again.
   */
  private async recordReturnBurns(acc: AccountState): Promise<void> {
    for (const op of acc.ops as StoredOp[]) {
      const rh = op.returnHome
      // Review r2: one read per op at a time (the settle's microtask and an exposure answer may both get here); marked
      // before the await, checked again after it.
      if (!rh || op.returnRecorded || op.state !== 'confirmed' || !op.txHash || this.returnRecording.has(op.opId)) continue
      if (BigInt(rh.amountUsdc) === 0n) {
        op.returnRecorded = 'NOTHING_BURNED'
        this.store.save()
        continue
      }
      this.returnRecording.add(op.opId)
      try {
        const receipt = await this.client.getTransactionReceipt({ hash: op.txHash as Hex })
        if (op.returnRecorded) continue
        const why = returnBurnMismatch(receipt, rh, address('USDC', this.cfg.registry))
        // No burn log at all in a successful receipt may be a provider's incomplete answer: read again, a few times.
        if (why === 'RETURN_BURNS_0' && (op.returnReads = (op.returnReads ?? 0) + 1) < RETURN_RECEIPT_READS) {
          this.store.save()
          continue
        }
        if (why) {
          op.returnRecorded = why
          logErr(`[alert] ${acc.accountKey} return home ${op.opId} (tx ${op.txHash}): ${why}; no release recorded`, undefined)
          this.store.save()
          continue
        }
        const id = returnReleaseId(op.txHash as Hex)
        if (!(acc.releasesDone ?? []).some((r) => r.id === id)) {
          const at = new Date().toISOString()
          acc.releasesDone = [...(acc.releasesDone ?? []), { id, amount: rh.amountUsdc, chainId: BASE_CHAIN_ID, state: 'burned', burn: { userOpHash: ZERO_HASH, amount: rh.amountUsdc, txHash: op.txHash as Hex, block: Number(receipt.blockNumber) }, owner: { home: getAddress(rh.home) }, at, updatedAt: at }]
        }
        op.returnRecorded = 'burned'
        this.store.save()
        console.log(`[return] ${acc.accountKey} ${op.opId}: ${rh.amountUsdc} USDC burned home to ${rh.home} (tx ${op.txHash})`)
      } finally {
        this.returnRecording.delete(op.opId)
      }
    }
  }

  /** otto/mamoru#428: return-home ops whose receipt is being read now (recordReturnBurns). */
  private readonly returnRecording = new Set<string>()

  /**
   * otto/mamoru#428 (spec 014, plan "Session found after settle"): once a return home is confirmed, the Safe's enabled
   * sessions are read back from SmartSession. Any left (enabled by a transaction this operator never saw) is alerted and
   * kept on the op: the Monad step is then offered again and removes it. Read once per op; an unreadable chain is read
   * again on the next pass.
   */
  private async returnReadBack(acc: AccountState): Promise<void> {
    for (const op of acc.ops as StoredOp[]) {
      const rh = op.returnHome
      if (!rh || op.returnLeft !== undefined || op.state !== 'confirmed' || this.returnReading.has(op.opId)) continue
      this.returnReading.add(op.opId)
      try {
        const left = await this.listedEnabled({ safe: getAddress(rh.safe) } as LiveAccount)
        if (!left || op.returnLeft !== undefined) continue
        op.returnLeft = left.length
        this.store.save()
        if (left.length) logErr(`[alert] ${acc.accountKey} return home ${op.opId}: ${left.length} session(s) still enabled on ${rh.safe} after it confirmed (${left.join(', ')}); the Monad step is offered again`, undefined)
      } finally {
        this.returnReading.delete(op.opId)
      }
    }
  }

  private readonly returnReading = new Set<string>()

  /** otto/mamoru#428: what follows a confirmed return home, from the chain: its burn recorded, its sessions read back. */
  private async afterReturnHome(acc: AccountState): Promise<void> {
    await this.recordReturnBurns(acc)
    await this.returnReadBack(acc)
  }

  /** Monad side (`POST migrate-v4/status`, from the Base operator): whether step 1 is confirmed on this Safe. */
  migrateV4Status(ctx: AccountContext): { done: boolean; failed: boolean; code?: string } {
    const acc = this.store.state.accounts[ctx.accountKey]
    if (!acc) return { done: false, failed: false }
    const last = acc.ops.findLast((o) => o.kind === 'migrate-v4')
    // Review of #202 (P1-7): a step 1 that failed here is reported, so the Base side reopens it (never stuck in flight).
    return { done: this.v4StepsDone(acc).has(1), failed: last?.state === 'failed', ...(last?.state === 'failed' && last.code ? { code: last.code } : {}) }
  }

  /** The step a migrate-v4 submit names (a body without one is step 0). */
  /**
   * The step a migrate-v4 submit is for (review of #202 r2, Argon 3): the one it names; otherwise the step its prepare was
   * for when this operator holds it; otherwise step 1 once step 0 is done (a step-1 prepare lives on the Monad operator).
   */
  private submitStep(body: unknown, acc?: AccountState): 0 | 1 {
    const b = body as { step?: unknown; prepareId?: unknown } | null
    if (b?.step === 0 || b?.step === 1) return b.step
    const p = typeof b?.prepareId === 'string' ? this.prepared.get(b.prepareId) : undefined
    if (p?.kind === 'migrate-v4') return p.step === 1 ? 1 : 0
    return acc && this.v4StepsDone(acc).has(0) ? 1 : 0
  }

  /**
   * POST migrate-v4 on Base: step 0 through the ordinary owner path (submit), with the pause and the order checked again
   * right before; step 1 forwarded to the Monad operator, mirrored here as an op that the tick settles from its status.
   */
  /** Accounts with a migrate-v4 submit in progress (review of #202, P1-7): one at a time per account, never two step ops. */
  private readonly migrating = new Set<string>()

  async submitMigrateV4(ctx: AccountContext, body: OwnerSignature & { step?: unknown }): Promise<OpView> {
    if (this.migrating.has(ctx.accountKey)) this.refuseMigrate('ONE_AUTH_STEP_IN_FLIGHT', 'this step of the update is already on its way: wait for it to settle')
    this.migrating.add(ctx.accountKey)
    try {
      return await this.submitMigrateV4Now(ctx, body)
    } finally {
      this.migrating.delete(ctx.accountKey)
    }
  }

  private async submitMigrateV4Now(ctx: AccountContext, body: OwnerSignature & { step?: unknown }): Promise<OpView> {
    const step = this.submitStep(body, this.store.state.accounts[ctx.accountKey])
    // The checks under the account lock (nothing of the account changes between them); `submit` takes the lock itself
    // for what it runs, so step 0 is sent after it, still behind `migrating` (one submit per account at a time).
    const checked = await this.lock(ctx.accountKey).run(async () => {
      const { acc } = this.account(ctx, { readOnly: true })
      if (this.cfg.chainId === BRIDGE_MONAD_CHAIN_ID) {
        // Review of #202 r2 (Argon 3): first of all, the signature is for a step-1 prepare of this very account.
        const prep = typeof body?.prepareId === 'string' ? this.prepared.get(body.prepareId) : undefined
        if (!prep || prep.accountKey !== ctx.accountKey || prep.kind !== 'migrate-v4' || prep.step !== 1 || step !== 1) throw new HttpError(409, 'ONE_AUTH_STEP_MISMATCH', 'this signature is not for the Monad step of this account: prepare that step again')
        if (this.onV4(acc)) this.refuseMigrate('ONE_AUTH_DONE', 'your Safe on Monad is already updated')
        if (this.v4StepInFlight(acc, 1)) this.refuseMigrate('ONE_AUTH_STEP_IN_FLIGHT', 'this step of the update is already on its way: wait for it to settle')
        const home = await this.homeMigrated(ctx, body)
        if (home === null) throw new HttpError(503, 'HOME_UNAVAILABLE', 'your Safe on Base could not be read just now: nothing was changed, try again in a minute')
        if (!home.migrated) this.refuseMigrate('ONE_AUTH_STEP_ORDER', 'the Base step of the update must be confirmed first')
        if (home.paused === null) throw new HttpError(503, 'PAUSE_STATE_UNAVAILABLE', 'whether Mamoru is paused on your Safe could not be read just now: nothing was changed, try again in a minute')
        if (home.paused) this.refuseMigrate('ONE_AUTH_PAUSED', 'Mamoru is paused on your Safe: the update waits until the pause ends')
        return { acc, kind: 'local' as const }
      }
      if (step === 1 && !this.v4StepsDone(acc).has(0)) this.refuseMigrate('ONE_AUTH_STEP_ORDER', 'the Base step of the update must be confirmed first')
      this.assertStepOpen(acc, step)
      await this.assertNotPaused(acc)
      // The flag may have been turned off since the prepare: a step 0 is sent only while the move is still offered.
      if (step === 0 && !this.v4Eligible(acc)) this.refuseMigrate('ONE_AUTH_NOT_OFFERED', 'the update is not offered for this account any more')
      if (step === 0) return { acc, kind: 'local' as const }
      const c = this.designC(acc)
      const peer = c ? this.cfg.remotePeers?.[c.chainId] : undefined
      if (!c || !peer?.migrateV4) throw new HttpError(503, 'REMOTE_UNAVAILABLE', 'Mamoru on Monad is not reachable right now: nothing was changed, try again in a few minutes')
      const res = (await peer.migrateV4(this.remoteContext(acc, c), 'submit', { ...body, step: 1 }).catch(peerRefusal)) as OpView
      const real = this.persist(acc)
      const op = this.newOp(real, 'migrate-v4')
      ;(op as StoredOp).migrateStep = 1
      this.patchOp(real, op.opId, { state: res?.state === 'confirmed' ? 'confirmed' : res?.state === 'failed' ? 'failed' : 'submitted', ...(res?.code ? { code: res.code } : {}), ...(res?.txHash ? { txHash: res.txHash } : {}) })
      return { acc: real, kind: 'done' as const, op: { ...real.ops.find((o) => o.opId === op.opId)! } }
    })
    if (checked.kind === 'done') return checked.op
    return this.submit(ctx, 'migrate-v4', body)
  }


  /** Monad side: whether the prepared step 1's home account has its V4 config set on Base (never paused there: A1); null unreadable. */
  private async homeMigrated(ctx: AccountContext, body: { prepareId?: unknown }): Promise<{ migrated: boolean; paused: boolean | null } | null> {
    const d = this.cfg.oneAuth
    const p = typeof body?.prepareId === 'string' ? this.prepared.get(body.prepareId) : undefined
    if (!d || !this.cfg.homeClient || !p || p.accountKey !== ctx.accountKey || !p.home) return { migrated: false, paused: null }
    const c = await this.cfg.homeClient.readContract({ address: d.policy, abi: mamoruActionPolicyV4Abi, functionName: 'configOf', args: [p.home] }).catch(() => null)
    if (!c) return null
    return { migrated: c.set === true, paused: false }
  }

  /**
   * Base side, on a timer: a V4 home with a remote bucket registers its remote on Monad (a session userOp,
   * V4.registerRemote, lane 1), asks the Monad operator to deploy and run it, and follows V4's readiness (A1: announceReady
   * on Monad, a CCTP message to Base; #348: announceReady by the operator, noema-d3: the A1 builder's { kind: 'announceReady' } intent, sent by sendV4SessionOp);
   * a step 1 forwarded to Monad is settled from its status there.
   */
  async tickOneAuth(): Promise<void> {
    // otto/mamoru#523: registers, provisions and announces remotes (peer POSTs, session ops): never from a shadow.
    if (this.cfg.shadow) return
    await this.tickReturns().catch((e) => logErr('[return] tick:', e))
    const at = Date.now()
    for (const acc of Object.values(this.store.state.accounts)) {
      if (!acc.active || !this.onV4(acc) || acc.policyId === ONE_AUTH_V4_REMOTE) continue
      // Review of #356 (P1): a home on a session that predates the pinned remote gets no remote work; it is retired.
      if (await this.lock(acc.accountKey).run(async () => this.retireUnpinnedV4Home(acc))) continue
      if (!this.oneAuthDue(acc, at)) continue
      this.oneAuthAt.set(acc.accountKey, at)
      const job = await this.lock(acc.accountKey)
        .run(() => this.oneAuthRemote(acc))
        .catch((e) => logErr(`[v4] ${acc.accountKey} remote:`, e))
      // #348: the remote's readiness step, outside the account lock (review r1 of #253, P2: iris and the peer are network calls).
      if (job) await this.stepRemoteReady(acc, job.ctx, job.peer).catch((e) => logErr(`[v4] ${acc.accountKey} remote readiness:`, e))
    }
  }

  /** otto/mamoru#456: when tickOneAuth last read each V4 home. */
  private readonly oneAuthAt = new Map<string, number>()

  /**
   * otto/mamoru#456: a V4 home is read every minute while something of its remote is on its way (not registered or not
   * ready yet, its readiness flow running, a migration prepared or unsettled, design-C's step 1 open); settled, every
   * ONE_AUTH_SETTLED_MS. A clock set back reads it at once.
   */
  private oneAuthDue(acc: AccountState, at: number): boolean {
    const last = this.oneAuthAt.get(acc.accountKey)
    if (last === undefined || last > at || at - last >= ONE_AUTH_SETTLED_MS) return true
    const done = this.v4StepsDone(acc)
    const moving = !acc.oneAuth?.remote?.ready || !!acc.oneAuth.remoteReady || !!acc.oneAuth.ownerMove || this.readyBusy.has(acc.accountKey) || this.migrationHold(acc) || (!!this.designC(acc) && done.has(0) && !done.has(1))
    return moving
  }

  /** When the remote was last (re-)registered by this operator, per account: at most once per REREGISTER_MS. */
  private readonly registeredAt = new Map<string, number>()

  private async oneAuthRemote(acc: AccountState): Promise<{ ctx: AccountContext; peer: RemoteReadyPeer } | void> {
    const d = this.cfg.oneAuth
    if (!d || !this.v4PolicyOf(acc).remoteBuckets?.length) return
    const domain = V4_DOMAIN_BY_CHAIN[BRIDGE_MONAD_CHAIN_ID]!
    const peer = this.cfg.remotePeers?.[BRIDGE_MONAD_CHAIN_ID]
    await this.settleMonadStep(acc)
    // Review of #202 r2 (Opus 1): C is V4's own (configOf the home), never recomputed here.
    const cfg = await this.client.readContract({ address: d.policy, abi: mamoruActionPolicyV4Abi, functionName: 'configOf', args: [acc.ctx.address as Address] }).catch(() => null)
    if (!cfg?.set) return
    if (acc.oneAuth?.capUsd !== cfg.capUsd.toString()) {
      acc.oneAuth = { ...acc.oneAuth, capUsd: cfg.capUsd.toString() }
      this.store.save()
    }
    const now0 = await readV4Remote(this.client, d.policy, acc.ctx.address as Address, domain)
    if (!now0) return
    // otto/mamoru#508: the remote follows the home's owners. A remote V4 holds ready proves them unchanged (isReady compares
    // the home's current owners hash with the registered one); otherwise they are read, and a change moves the remote.
    if (acc.oneAuth?.ownerMove || !now0.ready) {
      const owners = await this.homeOwnersOnChain(acc.ctx)
      if (!owners) return
      if (acc.oneAuth?.ownerMove || !sameOwnerList(owners, this.boundOwners(acc))) return this.ownerMoveStep(acc, owners, now0, peer, cfg.capUsd)
    }
    const reregister = async (why: string) => {
      if (!peer || Date.now() - (this.registeredAt.get(acc.accountKey) ?? 0) < REREGISTER_MS) return
      this.registeredAt.set(acc.accountKey, Date.now())
      // otto/mamoru#507: V4 derives the remote from the home's owners on chain, this operator from the ones the account
      // was created with (D1). Read before every (re-)registration: when they differ (a backup owner was added, or the
      // owner changed them), nothing is registered: the remote this operator would provision and bridge to is not the one
      // V4 would register, and moving to a new remote with the old one's funds is not supported yet. Funds stay on Base;
      // an unreadable answer waits for the next pass.
      // Under the owner-set lock, so a backup add cannot land between this read and the registration.
      const release = this.ownerSetLock(acc.accountKey)
      if (!release) return
      try {
        // otto/mamoru#508: a change found here is the owner move's (next pass), never a plain registration.
        const changed = await this.ownersChanged({ address: acc.ctx.address, owners: this.boundOwners(acc) })
        if (changed !== false) {
          if (changed && !this.ownersChangedAlerted.has(acc.accountKey)) {
            this.ownersChangedAlerted.add(acc.accountKey)
            console.log(`[v4] ${acc.accountKey} registerRemote(${domain}) held: the home's owners changed; the remote moves to them on the next pass`)
          }
          return
        }
        console.log(`[v4] ${acc.accountKey} registerRemote(${domain}): ${why}`)
        await this.registerRemoteV4(acc, domain, BigInt(now0.remote) === 0n ? await peer.key(acc.ctx) : now0.sessionKey)
      } finally {
        release()
      }
    }
    if (BigInt(now0.remote) === 0n) return reregister('no remote yet')
    // The remote V4 registered, at the C V4 gave it: the account's keys must give that very address.
    const target = this.v4RemoteTarget(acc, now0.sessionKey, now0.capUsd)
    if (!target || target.address.toLowerCase() !== now0.remote.toLowerCase()) {
      // Review of #202 r2 (Opus 6): after an owner rotation the registered remote no longer matches the keys and is not
      // ready: registered again (V4 derives it from the current owners), which announceReady then proves (#348: announceReady by the operator, noema-d3: the A1 builder's { kind: 'announceReady' } intent, sent by sendV4SessionOp).
      if (!now0.ready) return reregister('the registered remote is not the one the current keys give')
      logErr(`[alert] ${acc.accountKey} V4 registered remote ${now0.remote}, the account's keys give ${target?.address ?? 'nothing'}: nothing is bridged`, undefined)
      return
    }
    const rec = acc.oneAuth?.remote
    if (!rec || rec.address.toLowerCase() !== now0.remote.toLowerCase() || rec.ready !== now0.ready || rec.capUsd !== now0.capUsd.toString()) {
      acc.oneAuth = { ...acc.oneAuth, remote: { domain, address: now0.remote, sessionKey: now0.sessionKey, ready: now0.ready, capUsd: now0.capUsd.toString(), registeredAt: rec?.registeredAt ?? now(), accountKey: rec?.accountKey ?? (this.designC(acc) ? v4RemoteAccountKey(acc.accountKey, BRIDGE_MONAD_CHAIN_ID) : remoteAccountKey(acc.accountKey, BRIDGE_MONAD_CHAIN_ID)), ...(rec?.guardian && rec.address.toLowerCase() === now0.remote.toLowerCase() ? { guardian: rec.guardian } : {}) } }
      this.store.save()
      // The engine's remote leg is fixed when its loop starts (remoteOf): a remote that became ready, or stopped being
      // ready, restarts the loop so the bridge follows V4's readiness.
      if (acc.active && (rec?.ready === true) !== now0.ready) this.startLoop(acc)
    }
    if (now0.ready && acc.oneAuth?.remoteReady) {
      delete acc.oneAuth.remoteReady
      this.store.save()
    }
    // #348 (A1): a provisioned remote is proven ready by its own V4 on Monad (announceReady, sent by the Monad operator from
    // the remote's session), a CCTP message Circle attests, relayed here by the home's own session (relayMessage). Until
    // Base's V4 holds it ready, nothing is bridged to it (remoteOf reads `ready` from the chain). The step itself runs
    // outside the account lock (review r1 of #253, P2: it calls iris and the peer), from tickOneAuth.
    // otto/mamoru#508: a remote of an account with a recovery guardian is asked every pass (ready or not) whether it
    // holds it; the answer is what the bridge reads (remoteOf), and readiness is not proven without it.
    const guarded = !!acc.ctx.guardian
    if ((!now0.ready || guarded) && peer) {
      // Review of #202 (P0-3): with a design-C Safe still under remoteAccountKey there, the V4 remote has a key of its own.
      const ctx = this.remoteGuardianCtx(acc, acc.oneAuth!.remote!.accountKey!, now0.remote, target.spec)
      const res = await peer.provision(ctx)
      if (guarded) {
        // Recorded only from an answer about the guardian: a peer that did not answer leaves the last read to age out.
        if (res.state === 'active' && (res.guardian === 'held' || res.guardian === 'missing')) this.recordRemoteGuardian(acc, now0.remote, res.guardian === 'held')
        else if (res.state === 'pending' && (res.code === 'REMOTE_GUARDIAN_UNSIGNED' || res.code === 'REMOTE_GUARDIAN_MISSING')) this.recordRemoteGuardian(acc, now0.remote, false)
      }
      if (res.state !== 'active') {
        const quiet = res.code === 'REMOTE_GUARDIAN_UNSIGNED' && this.unsignedLogged.has(now0.remote.toLowerCase())
        if (!quiet) logErr(`[v4] ${acc.accountKey} remote ${now0.remote} not provisioned yet:`, res.code)
        if (res.code === 'REMOTE_GUARDIAN_UNSIGNED') this.unsignedLogged.add(now0.remote.toLowerCase())
      } else if (!now0.ready && this.oneAuthOnly(acc) && (!guarded || res.guardian === 'held')) return { ctx, peer }
    }
  }

  /**
   * otto/mamoru#508: one pass of a V4 home's remote move to its new owner set (owner-move.ts), under the account's owner-set
   * lock (no backup add or sibling setup in between). Started here when the home's owners on chain differ from the set its
   * remote is bound to; persisted on the account before anything is asked, so a restart resumes it. Done only when Base's
   * V4 holds the new remote ready: then the owner set is recorded and the engine bridges to the new remote.
   */
  private async ownerMoveStep(acc: AccountState, owners: Address[], reg: Registration, peer: RemoteReadyPeer | undefined, capUsd: bigint): Promise<{ ctx: AccountContext; peer: RemoteReadyPeer } | void> {
    const d = this.cfg.oneAuth
    if (!d || !peer) return
    const release = this.ownerSetLock(acc.accountKey)
    if (!release) return
    try {
      const domain = V4_DOMAIN_BY_CHAIN[BRIDGE_MONAD_CHAIN_ID]!
      let move = acc.oneAuth?.ownerMove
      if (!move) {
        const rec = acc.oneAuth?.remote
        const registered = BigInt(reg.remote) !== 0n
        const fromKey = rec && rec.address.toLowerCase() === reg.remote.toLowerCase() && rec.accountKey ? rec.accountKey : this.designC(acc) ? v4RemoteAccountKey(acc.accountKey, BRIDGE_MONAD_CHAIN_ID) : remoteAccountKey(acc.accountKey, BRIDGE_MONAD_CHAIN_ID)
        const from: OwnerMove['from'] = registered ? { address: getAddress(reg.remote) as Address, accountKey: fromKey, sessionKey: getAddress(reg.sessionKey) as Address, capUsd: reg.capUsd.toString() } : undefined
        move = startOwnerMove(owners, from, now())
        const next = { ...acc.oneAuth, ownerMove: move }
        if (next.remote) next.remote = { ...next.remote, ready: false }
        delete next.remoteReady
        acc.oneAuth = next
        this.store.save()
        console.log(`[v4] ${acc.accountKey} owners changed on Base (${owners.length} now): the Monad remote moves to them${from ? `, ${from.address}'s funds come home first` : ''}; bridges to Monad wait meanwhile`)
        if (acc.active) this.startLoop(acc)
      }
      const r = this.cfg.returnHome
      const ports: OwnerMovePorts = {
        fromValue: async (from) => {
          const bridge = this.cfg.bridgeMonad
          if (!bridge) return null
          try {
            const v = await bridge.remote(acc.accountKey, from.address, this.enginePolicyOf(acc).execution.twapWindowSeconds, undefined, [])
            return { value: v.value - v.inFlight, inFlight: v.inFlight }
          } catch {
            return null
          }
        },
        returnOpen: () => !!r?.busy(acc.accountKey),
        askReturn: async (from, amount) => {
          const ctx = this.ownerMoveFromContext(acc)
          if (!r || !peer.release || !peer.releaseStatus || !ctx || ctx.address.toLowerCase() !== from.address.toLowerCase()) throw new Error('no return leg to bring the old remote home')
          const e = await r.request(acc.accountKey, acc.ctx.address as Address, ctx, peer as Required<Pick<RemotePeer, 'release' | 'releaseStatus'>>, amount, amount)
          console.log(`[v4] ${acc.accountKey} owner move: asked ${from.address} for ${amount} home (${e.id})`)
        },
        sessionKey: async () => getAddress(await peer.key(acc.ctx)) as Address,
        target: (o, sessionKey, cap) => {
          const t = this.v4RemoteTarget(acc, sessionKey, cap, o)
          return t ? { address: t.address, accountKey: ownerSetRemoteAccountKey(acc.accountKey, BRIDGE_MONAD_CHAIN_ID, t.ownersHash) } : null
        },
        register: async (sessionKey) => {
          if (Date.now() - (this.registeredAt.get(acc.accountKey) ?? 0) < REREGISTER_MS) return false
          this.registeredAt.set(acc.accountKey, Date.now())
          console.log(`[v4] ${acc.accountKey} registerRemote(${domain}): owner move to ${owners.length} owners`)
          return (await this.sendV4SessionOp(acc, [{ kind: 'registerRemote', domain, sessionKey }])) !== null
        },
        provision: async (to, sessionKey, cap) => {
          const t = this.v4RemoteTarget(acc, sessionKey, cap, owners)
          if (!t || t.address.toLowerCase() !== to.address.toLowerCase()) return false
          // otto/mamoru#508: with the home's guardian, so the new remote is created holding it (or refused until presigned).
          const res = await peer.provision(this.remoteGuardianCtx(acc, to.accountKey, to.address, t.spec, owners)).catch((e: unknown) => {
            logErr(`[v4] ${acc.accountKey} owner move: remote ${to.address} not provisioned yet:`, e)
            return null
          })
          return res?.state === 'active' && (!acc.ctx.guardian || res.guardian === 'held')
        },
        now,
      }
      const step = await stepOwnerMove(move, owners, reg, capUsd, ports)
      if (step.done) {
        const to = step.move.to!
        const next = { ...acc.oneAuth, owners: step.move.owners, remote: { domain, address: to.address, sessionKey: getAddress(reg.sessionKey) as Hex, ready: true, capUsd: reg.capUsd.toString(), registeredAt: now(), accountKey: to.accountKey } }
        delete next.ownerMove
        delete next.remoteReady
        acc.oneAuth = next
        this.store.save()
        console.log(`[v4] ${acc.accountKey} owner move done: remote ${to.address} ready for the ${step.move.owners.length} owners; bridges to Monad resume`)
        if (acc.active) this.startLoop(acc)
        return
      }
      if (step.changed) {
        acc.oneAuth = { ...acc.oneAuth, ownerMove: step.move }
        this.store.save()
      }
      if (step.readiness && step.move.to && this.oneAuthOnly(acc)) {
        const t = this.v4RemoteTarget(acc, getAddress(reg.sessionKey) as Address, reg.capUsd, owners)
        if (t) return { ctx: { accountKey: step.move.to.accountKey, chainId: BRIDGE_MONAD_CHAIN_ID, address: step.move.to.address, owners, saltNonce: acc.ctx.saltNonce, passkey: acc.ctx.passkey, remote: t.spec }, peer }
      }
    } finally {
      release()
    }
  }

  /** otto/mamoru#508: the V4 remotes moving to a new owner set, for /metrics `remote.ownerMoves`. */
  ownerMoves(): { account: string; step: OwnerMove['step']; from?: string; to?: string; owners: number; note?: string; sinceS: number }[] {
    const out: { account: string; step: OwnerMove['step']; from?: string; to?: string; owners: number; note?: string; sinceS: number }[] = []
    for (const acc of Object.values(this.store.state.accounts)) {
      const m = acc.oneAuth?.ownerMove
      if (!m) continue
      const since = Date.parse(m.at)
      out.push({ account: acc.accountKey.slice(0, 8), step: m.step, ...(m.from ? { from: m.from.address } : {}), ...(m.to ? { to: m.to.address } : {}), owners: m.owners.length, ...(m.note ? { note: m.note } : {}), sinceS: Number.isFinite(since) ? Math.round((Date.now() - since) / 1000) : 0 })
    }
    return out
  }

  /** otto/mamoru#348: the iris client (Circle's attestation API); a config port so tests stand in for Circle. */
  private iris(): (input: string, init?: RequestInit) => Promise<Response> {
    return this.cfg.irisFetch ?? fetch
  }

  /** otto/mamoru#348: the readiness flows' clock (a field so the fork E2E can move it past a backoff). */
  private readyNow: () => number = Date.now
  /** Accounts whose readiness step is running (one at a time each: the step runs outside the account lock). */
  private readonly readyBusy = new Set<string>()

  /**
   * otto/mamoru#348, Base side: one step of the Monad remote's readiness flow (readiness.ts), persisted on the account
   * (`oneAuth.remoteReady`) so a restart resumes it; an op is on disk before it is sent (review r1 of #253, P1-2). The
   * announce is the Monad operator's (`POST remote-announce`, the remote's own session there); the attestation is
   * Circle's, checked here against V4's message shape, the owners hash V4 requires now (P1-3) and Base's enabled
   * attesters; the relay is the home's own session op (lane 1). Readiness is read from Base's V4 first: ready, nothing
   * is sent. Runs outside the account lock (iris and the peer are network calls): its writes are synchronous, and one
   * step per account runs at a time.
   */
  private async stepRemoteReady(acc: AccountState, ctx: AccountContext, peer: RemoteReadyPeer): Promise<void> {
    const d = this.cfg.oneAuth
    if (!d || !peer?.announce || this.readyBusy.has(acc.accountKey)) return
    this.readyBusy.add(acc.accountKey)
    try {
      const home = acc.ctx.address as Address
      const remote = ctx.address as Address
      const domain = V4_DOMAIN_BY_CHAIN[BRIDGE_MONAD_CHAIN_ID]!
      const homeDomain = V4_DOMAIN_BY_CHAIN[this.cfg.chainId]!
      // A flow for another remote (re-registered since) starts over.
      let prev = acc.oneAuth?.remoteReady
      if (prev && prev.target?.toLowerCase() !== remote.toLowerCase()) prev = undefined
      const persist = (flow: ReadyFlow | undefined) => {
        const next = { ...acc.oneAuth }
        if (flow) next.remoteReady = { ...flow, target: remote }
        else delete next.remoteReady
        acc.oneAuth = next
        this.store.save()
      }
      const ports: ReadyPorts = {
        isReady: async () => {
          const r = await readV4Remote(this.client, d.policy, home, domain)
          if (!r) throw new Error('V4 readiness unreadable')
          return r.ready && r.remote.toLowerCase() === remote.toLowerCase()
        },
        announce: async (again) => {
          const a = await peer.announce!(ctx, again)
          if (a.state === 'announced') return { txHash: a.txHash }
          if (a.state === 'pending' && (a.code === 'ANNOUNCE_SENT' || a.code === 'ANNOUNCE_PENDING' || a.code === 'ANNOUNCE_BACKOFF')) return { pending: a.code, sent: a.code === 'ANNOUNCE_SENT' }
          return { wait: a.state === 'ready' ? 'the Monad operator reads it ready already' : a.code }
        },
        outcome: async (_side, op) => this.lane1Outcome(op),
        attestations: (srcTx) => cctpAttestation(srcTx, this.iris(), domain),
        reject: async (m, a) => {
          // P1-3: the owners hash V4 here requires now: the registered remote's, which must also be the home's current one.
          const [reg, current] = await Promise.all([
            this.client.readContract({ address: d.policy, abi: mamoruActionPolicyV4Abi, functionName: 'remoteOf', args: [home, domain] }),
            this.client.readContract({ address: v4Children(d.policy).helper, abi: mamoruV4HelperAbi, functionName: 'ownersHashOf', args: [home] }),
          ])
          if (reg.ownersHash.toLowerCase() !== current.toLowerCase()) return { why: "the registered remote's owners hash is not the home's current one (it is registered again first)" }
          return readinessMismatch(m, { source: domain, destination: homeDomain, v4: d.policy, home, safe: remote, ownersHash: current }) ?? ((await attestationValid(this.client, m, a)) ? null : { why: 'not signed by the attesters enabled on Base' })
        },
        relay: (message, attestation, onSigned) => this.sendV4SessionOpAt(acc, [{ kind: 'relayMessage', message, attestation }], onSigned),
        persist,
      }
      const step = await stepReady(prev, ports, this.readyNow())
      if (step.note) console.log(`[v4] ${acc.accountKey} remote ${remote} readiness: ${step.note}`)
      if (step.changed || prev !== acc.oneAuth?.remoteReady) persist(step.flow)
    } finally {
      this.readyBusy.delete(acc.accountKey)
    }
  }

  /** otto/mamoru#348: where a lane-1 op of this operator stands, from the EntryPoint's logs (readiness.ts userOpOutcome). */
  lane1Outcome(op: SentOp): Promise<OpOutcome> {
    return userOpOutcome(this.client, address('EntryPointV07', this.cfg.registry), op, { expiresAt: a1ExpiresAt(BigInt(op.t)), chunk: LANE1_LOG_CHUNK[this.cfg.chainId] ?? 1_000n, maxBlocks: this.lane1ScanBlocks() })
  }

  /**
   * otto/mamoru#348, Base side, for BridgeOut: the home's announceReady to its Ethereum sibling (toDomain 0), from the
   * home's own session (lane 1). Only an active V4 home (never a remote) in the one-authorization scope; otherwise not
   * sent. `onSigned` is BridgeOut's write of the op, awaited before the op is sent (review r1 of #253, P1-2).
   */
  async announceSiblingHome(accountKey: string, onSigned: OnSigned): Promise<AnnounceAnswer> {
    const acc = this.store.state.accounts[accountKey]
    const g = acc?.grants[0]
    if (!acc || !acc.active || !this.onV4(acc) || acc.policyId === ONE_AUTH_V4_REMOTE || !this.oneAuthOnly(acc)) return { wait: 'not an active V4 home in scope' }
    if (!g?.grant.oneAuthV4 || !acc.sessionKey) return { wait: 'no V4 session' }
    return this.sendV4SessionOpAt(acc, [{ kind: 'announceReady', safe: acc.ctx.address as Address, toDomain: V4_DOMAIN_BY_CHAIN[ETHEREUM_CHAIN_ID]!, sessionKey: privateKeyToAccount(acc.sessionKey).address, permissionId: g.permissionId }], onSigned)
  }

  /**
   * otto/mamoru#348 (review r1 of #253, P2): a V4 remote's home in the `one_auth_v4` scope. The scope lists home account
   * keys and Safe addresses; the remote is named by its home's (its Base account key, and the home address its spec names).
   */
  private homeInScope(acc: AccountState, home: Address): boolean {
    const scope = this.cfg.opsScopedFlags?.().one_auth_v4
    if (scope === null) return this.cfg.opsFlags?.().one_auth_v4 === true
    const baseKey = baseKeyOf(acc.accountKey, this.cfg.chainId)
    return Array.isArray(scope) && ((!!baseKey && scope.includes(baseKey.toLowerCase())) || scope.includes(home.toLowerCase()))
  }

  /**
   * otto/mamoru#348, remote side (`POST remote-announce`, from the home's operator): the V4 remote Safe of this context
   * proves itself ready to its home's chain: announceReady from its own session (lane 1), toDomain its home domain.
   * Idempotent (readiness.ts peerAnnounce): the announce that ran is answered again, and a new one is sent only when the
   * home names that one as unusable (`again`), or when none ran; failures back off; at most READY_ROUNDS_PER_DAY ops a
   * day. The op is on disk (`readyAnnounce`) before it is sent, so a restart reads it back from the chain.
   */
  announceRemote(ctx: AccountContext, body: unknown): Promise<PeerAnnounceAnswer> {
    return this.lock(ctx.accountKey).run(async () => {
      const acc = this.releaseAccount(ctx, true)
      const d = this.cfg.oneAuth
      const g = acc.grants[0]
      const home = releaseHomeOf(acc)
      if (!d || !g?.grant.oneAuthV4 || !acc.sessionKey || !home) throw new HttpError(404, 'NOT_A_REMOTE', 'no running V4 remote Safe of this account here')
      if (!this.homeInScope(acc, home.home)) throw new HttpError(404, 'NOT_A_REMOTE', 'no running V4 remote Safe of this account here')
      const raw = (body as { again?: unknown } | null)?.again
      if (raw !== undefined && (typeof raw !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(raw))) throw new HttpError(400, 'BAD_REQUEST', 'again must be a transaction hash')
      // otto/mamoru#508: a remote of an account with a recovery guardian is proven ready only while it holds it.
      const guarded = this.remoteGuardianTarget(acc.ctx)
      const held = guarded ? await remoteGuardianHeld(guarded, this.remoteGuardianPorts()) : 'held'
      if (held === 'unknown') throw new HttpError(503, 'REMOTE_GUARDIAN_UNREADABLE', 'the remote Safe could not be read just now: it is not announced, it is retried')
      if (held !== 'held') throw new HttpError(409, 'REMOTE_GUARDIAN_MISSING', 'the remote Safe does not hold the recovery file: it is not announced')
      const safe = acc.ctx.address as Address
      const persist = (record: AnnounceRecord | undefined) => {
        if (record) acc.readyAnnounce = record
        else delete acc.readyAnnounce
        this.store.save()
      }
      const ports: AnnouncePorts = {
        ...(this.cfg.homeClient ? { alreadyReady: async () => ((await this.cfg.homeClient!.readContract({ address: d.policy, abi: mamoruActionPolicyV4Abi, functionName: 'isReady', args: [home.home as Address, V4_DOMAIN_BY_CHAIN[this.cfg.chainId]!] }).catch(() => false)) as boolean) } : {}),
        send: (onSigned) => this.sendV4SessionOpAt(acc, [{ kind: 'announceReady', safe, toDomain: home.homeDomain, sessionKey: privateKeyToAccount(acc.sessionKey!).address, permissionId: g.permissionId }], onSigned),
        outcome: (op) => this.lane1Outcome(op),
        persist,
      }
      const r = await peerAnnounce(acc.readyAnnounce, raw as Hex | undefined, ports, this.readyNow())
      if (r.changed) persist(r.record)
      if (r.answer.state !== 'pending' || r.answer.code === 'ANNOUNCE_SENT') console.log(`[v4] ${acc.accountKey} announceReady to domain ${home.homeDomain}: ${r.answer.state === 'announced' ? `ran in ${r.answer.txHash}` : r.answer.state === 'ready' ? 'already ready there' : `userOp ${r.record?.op?.userOpHash}`}`)
      return r.answer
    })
  }

  /**
   * Review of #202 r2 (Opus 3): whenever step 0 is done and a design-C Safe still has step 1 to do, the Monad operator's
   * status of step 1 settles it here: a confirmed step there is confirmed here (the mirror op created if the submit's
   * answer was lost), a failed one fails here (the step opens again).
   */
  private async settleMonadStep(acc: AccountState): Promise<void> {
    const c = this.designC(acc)
    const done = this.v4StepsDone(acc)
    const peer = c ? this.cfg.remotePeers?.[c.chainId] : undefined
    if (!c || !done.has(0) || done.has(1) || !peer?.migrateV4) return
    const s = (await peer.migrateV4(this.remoteContext(acc, c), 'status', {}).catch(() => null)) as { done?: boolean; failed?: boolean; code?: string } | null
    if (!s) return
    const pending = acc.ops.find((o) => o.kind === 'migrate-v4' && (o as StoredOp).migrateStep === 1 && o.state !== 'confirmed' && o.state !== 'failed')
    if (s.done) {
      if (pending) this.patchOp(acc, pending.opId, { state: 'confirmed', code: 'EXEC_OK' })
      else {
        const op = this.newOp(acc, 'migrate-v4')
        ;(op as StoredOp).migrateStep = 1
        this.patchOp(acc, op.opId, { state: 'confirmed', code: 'EXEC_OK' })
      }
    } else if (s.failed && pending) this.patchOp(acc, pending.opId, { state: 'failed', code: typeof s.code === 'string' ? s.code : 'OWNER_TX_FAILED' })
  }


  /** V4.registerRemote(domain, sessionKey) as a session userOp of the account's V4 session (nonce lane 1, beside the engine's 0). */
  private async registerRemoteV4(acc: AccountState, domain: number, sessionKey: Address): Promise<void> {
    const hash = await this.sendV4SessionOp(acc, [{ kind: 'registerRemote', domain, sessionKey }])
    if (hash) console.log(`[v4] ${acc.accountKey} registerRemote(${domain}) userOp ${hash}`)
  }

  /**
   * otto/mamoru#348: one userOp of the account's V4 session outside the engine (nonce lane 1, beside the engine's 0),
   * built by the one A1 builder (`buildA1CallData`: clock at the block's time first, approvals reset and asserted) and
   * checked by its validator before signing. registerRemote uses it; so does the operator's announceReady
   * (#348: announceReady by the operator, noema-d3: `[{ kind: 'announceReady', safe, toDomain, sessionKey, permissionId }]`,
   * or `[{ kind: 'relayMessage', message, attestation }]` to deliver the CCTP readiness message on the other chain).
   * Review of #247 (P2):
   *  - one lane-1 send at a time per account (`lane1Lock`), and a ledger of the last lane-1 op: while its nonce is unspent
   *    and its window (T + S) is open nothing else is signed on lane 1, so two senders never sign the same nonce;
   *  - the calls are run from the EntryPoint first (eth_call at the block): an op that would validate and then revert is
   *    never sent (under A1 it would still charge the account and its gas rate);
   *  - the kind's measured limits and the chain's fee ceiling (v4EngineGas).
   * Returns the userOp hash, or null when nothing was sent (no V4 session, another lane-1 op open, gas over the ceiling,
   * the simulation refused).
   */
  private async sendV4SessionOp(acc: AccountState, intents: A1Intent[]): Promise<Hex | null> {
    const r = await this.sendV4SessionOpAt(acc, intents)
    return 'op' in r ? r.op.userOpHash : null
  }

  /**
   * sendV4SessionOp, for the readiness flow (#348): the block the op was signed at and its claimed time T (it is read back
   * from there), and why nothing was sent: `fault` when the op would revert (the simulation refused it), `wait` for a
   * passing reason (no V4 session, another lane-1 op open, gas over the ceiling). Review r1 of #253 (P1-2): the lane-1
   * ledger (the op's nonce and A1 window) is on disk before the op is sent, and `onSigned` (the caller's own write) is
   * awaited before it is handed to the bundler: after a crash the op is read back from the chain, never sent twice. A
   * bundler call that throws after that is the op sent (its outcome comes from the chain).
   */
  private async sendV4SessionOpAt(acc: AccountState, intents: A1Intent[], onSigned?: OnSigned): Promise<SendAnswer> {
    let lock = this.lane1Locks.get(acc.accountKey)
    if (!lock) this.lane1Locks.set(acc.accountKey, (lock = new Lock()))
    return lock.run(async (): Promise<SendAnswer> => {
      const d = this.cfg.oneAuth!
      const g = acc.grants[0]
      if (!g?.grant.oneAuthV4 || !acc.sessionKey) return { wait: 'no V4 session' }
      const account = acc.ctx.address as Address
      const block = await this.client.getBlock()
      const key = sessionNonceKey(1, address('SmartSession', this.cfg.registry))
      const nonce = (await this.client.readContract({ address: address('EntryPointV07', this.cfg.registry), abi: entryPointV07Abi, functionName: 'getNonce', args: [account, key], blockNumber: block.number })) as bigint
      const open = acc.lane1Open
      if (open && nonce <= BigInt(open.nonce) && block.timestamp <= BigInt(open.expiresAt)) {
        console.log(`[v4] ${acc.accountKey} lane-1 op with nonce ${open.nonce} still open (until ${open.expiresAt}): nothing signed`)
        return { wait: `lane-1 op with nonce ${open.nonce} still open` }
      }
      const { callData } = buildA1CallData({ chainId: this.cfg.chainId, account, policy: d.policy, t: block.timestamp }, intents)
      const kind = intents.length === 1 && (intents[0]!.kind === 'registerRemote' || intents[0]!.kind === 'announceReady' || intents[0]!.kind === 'relayMessage') ? intents[0]!.kind : null
      const gas = kind ? v4EngineGas(kind, this.cfg.chainId, block.baseFeePerGas ?? 0n, GAS_CAPS_V2_BY_CHAIN[this.cfg.chainId]) : engineGas(block.baseFeePerGas ?? 0n, GAS_CAPS_V2_BY_CHAIN[this.cfg.chainId])
      if (!gas) return { wait: 'gas over the ceiling' }
      try {
        await this.client.call({ account: address('EntryPointV07', this.cfg.registry), to: account, data: callData, blockNumber: block.number })
      } catch (e) {
        const why = e instanceof Error ? (e.message.split('\n')[0] ?? 'reverts') : String(e)
        logErr(`[v4] ${acc.accountKey} lane-1 op (${intents.map((i) => i.kind).join(', ')}) would revert, nothing signed:`, why)
        return { fault: `would revert: ${why.slice(0, 120)}` }
      }
      // otto/mamoru#508: a lane-1 op whose calls measure more than the kind's call gas (announceReady from a remote with
      // more owners reads each of them) gets its call gas from the measure, as the engine sizes it on Monad (TIGHT_CALL_GAS),
      // never above LAB_GAS_LIMITS; otherwise it would validate, pay, and revert out of gas. Never lowered.
      let limits = gas
      let measured: bigint | null = null
      try {
        measured = await this.client.estimateGas({ account: address('EntryPointV07', this.cfg.registry), to: account, data: callData, blockNumber: block.number })
      } catch {
        measured = null // not measured: the kind's limits, as before
      }
      if (measured !== null) {
        const need = (measured * TIGHT_CALL_GAS.num) / TIGHT_CALL_GAS.den + TIGHT_CALL_GAS.plus
        if (need > gas.callGasLimit) {
          if (need > LAB_GAS_LIMITS.callGasLimit) return { wait: `lane-1 op measures ${measured} gas` }
          limits = { ...gas, callGasLimit: need }
        }
      }
      const op = await signSessionUserOp(draftUserOp(account, nonce, callData, limits), this.cfg.chainId, g.permissionId, privateKeyToAccount(acc.sessionKey), this.cfg.registry)
      const sent: SentOp = { userOpHash: userOpHash(op, this.cfg.chainId, this.cfg.registry), fromBlock: block.number!.toString(), t: block.timestamp.toString() }
      acc.lane1Open = { nonce: nonce.toString(), expiresAt: a1ExpiresAt(block.timestamp).toString() }
      this.store.save()
      await onSigned?.(sent)
      try {
        await this.lane1Bundler().sendUserOperation(op)
      } catch (e) {
        if (!onSigned) throw e
        logErr(`[v4] ${acc.accountKey} lane-1 op ${sent.userOpHash}: the bundler call failed, its outcome is read from the chain:`, e instanceof Error ? e.message.split('\n')[0] : e)
      }
      return { op: sent }
    })
  }

  /** The bundler lane-1 ops go to (a method so tests can stand in for it). */
  private lane1Bundler(): Pick<BundlerClient, 'sendUserOperation'> {
    return new BundlerClient({ url: this.cfg.bundlerUrl, mode: 'live', chainId: this.cfg.chainId, signingChainIds: [this.cfg.chainId], registry: this.cfg.registry })
  }

  /** Review of #247: one lane-1 sender per account at a time (the last lane-1 op signed is on the account, `lane1Open`). */
  private readonly lane1Locks = new Map<string, Lock>()

  /**
   * A confirmed migration step: the account's grants are its one V4 session from here on (home on Base; on Monad the
   * design-C Safe becomes a V4 Safe whose home is the Base account), every old id is revoked, the engine restarts on V4.
   */
  private afterMigration(acc: AccountState, p: Prepared, receipt: TransactionReceipt): void {
    const g = p.grants?.[0]
    if (!g?.grant.oneAuthV4) {
      logErr(`[v4] ${acc.accountKey} migration confirmed without its V4 session kept: left as is`, undefined)
      return
    }
    const revoked = new Set(acc.revoked.map((x) => x.toLowerCase()))
    acc.revoked.push(...(p.revokes ?? []).filter((x) => !revoked.has(x.toLowerCase())))
    acc.superseded = []
    // The C the signed Init carries (kept on the op); oneAuthRemote refreshes it from V4's configOf on every tick.
    acc.oneAuth = { ...acc.oneAuth, from: acc.policyId, ...(p.v4CapUsd ? { capUsd: p.v4CapUsd } : {}), generation: '1' }
    acc.policyId = g.grant.policyId
    acc.grants = [g]
    acc.managedTokenIds = []
    if (g.admit?.length) acc.admittedTokenIds = [...new Set([...(acc.admittedTokenIds ?? []), ...g.admit])]
    acc.grantsFromBlock = receipt.blockNumber.toString()
    acc.epoch++
    console.log(`[v4] ${acc.accountKey} moved from ${acc.oneAuth.from ?? LEGACY_POLICY} to ${acc.policyId} (step ${p.step ?? 0})`)
    // Review of #202 (P1-11): a design-C Safe migrated on Monad is retired: no engine runs on it (no new entries); what it
    // still holds stays the owner's to withdraw.
    if (p.step === 1 && this.cfg.chainId === BRIDGE_MONAD_CHAIN_ID) {
      this.stopLoop(acc.accountKey)
      acc.active = false
      this.store.save()
      return
    }
    this.store.save()
    if (acc.active) this.startLoop(acc)
    if (this.cfg.chainId !== BRIDGE_MONAD_CHAIN_ID) queueMicrotask(() => void this.lock(acc.accountKey).run(() => this.oneAuthRemote(acc)).catch((e) => logErr(`[v4] ${acc.accountKey} remote:`, e)))
  }

  // ---- the account's own Safe on another chain (otto/mamoru#251) ----------------------------------------

  private remoteRegistryOf(chainId: number): Registry {
    return this.cfg.remoteRegistry?.(chainId) ?? registryFor(chainId)
  }

  /**
   * Base side: the account's own Safe on the chain of `policy`'s remote bucket that this approval commits to, or undefined
   * for a policy without one. Once an approval has fixed it, the same Safe (re-derived from this account's keys, never
   * read back on trust); before that, a new one: the remote operator's session key for the account, the validity of the
   * remote policy from this block, and the cap its sessions are sized at, the most the bridge-out grant lets cross. The
   * address comes only from `remoteSafe` over this account's verified context: the mint recipient the owner signs is the
   * Safe of the owner's own keys (GPT-6 review of #251, P1). Fails closed: no remote operator, no approval.
   */
  private async remoteFor(acc: AccountState, policy: PolicyVersion, cap: bigint, block: bigint): Promise<RemoteSafeRecord | undefined> {
    const buckets = policy.remoteBuckets ?? []
    if (!buckets.length) return undefined
    if (buckets.length !== 1) throw new Error(`${policy.policyId}: one remote bucket per policy`)
    const b = buckets[0]!
    // otto/mamoru#613 (spec 018 RC-40): no approval commits to a Safe that would start with an owner the home has lost.
    if (!acc.remote?.ready) {
      const lost = await this.homeLostOwner(acc.ctx)
      if (lost === null) throw new HttpError(503, 'OWNER_CHECK_UNAVAILABLE', 'your Safe could not be read just now: nothing was changed, try again in a minute')
      if (lost) throw new HttpError(409, 'REMOTE_OLD_OWNERS', `your account on ${chainOf(b.chainId).name} would start with a signer your account no longer has: nothing was changed`)
    }
    const registry = this.remoteRegistryOf(b.chainId)
    if (acc.remote) {
      if (acc.remote.chainId !== b.chainId || acc.remote.spec.policyId !== b.policyId) throw new HttpError(409, 'REMOTE_SAFE_MISMATCH', "this account's Safe on the other chain runs another policy: nothing was changed")
      const again = remoteSafe(remoteInput(acc.ctx, acc.remote.spec, registry))
      if (again.address.toLowerCase() !== acc.remote.address.toLowerCase()) throw new Error(`${acc.accountKey}: stored remote Safe ${acc.remote.address} is not what its keys give (${again.address})`)
      return acc.remote
    }
    const peer = this.cfg.remotePeers?.[b.chainId]
    if (!peer) throw new HttpError(503, 'REMOTE_UNAVAILABLE', `Mamoru on ${chainOf(b.chainId).name} is not reachable right now: nothing was changed, try again in a few minutes`)
    let sessionKey: Address
    try {
      sessionKey = await peer.key(acc.ctx)
    } catch (e) {
      logErr(`[remote] ${acc.accountKey} session key from chain ${b.chainId}:`, e)
      throw new HttpError(503, 'REMOTE_UNAVAILABLE', `Mamoru on ${chainOf(b.chainId).name} is not reachable right now: nothing was changed, try again in a few minutes`)
    }
    const t = Number((await this.client.getBlock({ blockNumber: block })).timestamp)
    const remotePolicy = remoteInput(acc.ctx, { chainId: b.chainId, policyId: b.policyId, sessionKey, validAfter: 0, validUntil: 0, capUsdc: '1' }, registry).policy
    const bridgeTotal = policy.session.grants.find((g) => g.name === 'bridge-out')?.actions.flatMap((a) => a.params).find((r) => r.cumulative)?.cumulative
    const bridged = bridgeTotal ? v4BudgetCaps(policy, cap)[bridgeTotal.slice(4)] : undefined
    if (!bridged || bridged <= 0n) throw new Error(`${policy.policyId}: no bridge total to size the remote Safe at`)
    const capUsdc = await this.fitRemote(acc, b.chainId, remotePolicy, bridged)
    const spec: RemoteSpec = { chainId: b.chainId, policyId: b.policyId, sessionKey, validAfter: t - 60, validUntil: t + remotePolicy.session.validitySeconds, capUsdc: capUsdc.toString() }
    const r = remoteSafe(remoteInput(acc.ctx, spec, registry))
    return { chainId: b.chainId, address: r.address, spec, permissionIds: r.permissionIds }
  }

  /**
   * otto/mamoru#401, Base side: the cap a new remote Safe is sized at, at most the bridge-out total, so that each pool's
   * daily budget (`perWindow`, a multiple of the cap) fits REMOTE_DEPTH_FIT_BPS of that pool's depth now. Its
   * MamoruActionPolicyV3 checks the depth at the first swap or mint, and refuses every one while the budget is above it.
   * The cap is part of the Safe's setup, so of its address: it is fixed here, once, and kept with the approval. A depth
   * that cannot be read fails closed (nothing is prepared); no reader configured: the bridge total, as before.
   */
  private async fitRemote(acc: AccountState, chainId: number, remotePolicy: PolicyVersion, bridged: bigint): Promise<bigint> {
    const read = this.cfg.remoteDepth
    if (!read) return bridged
    const name = chainOf(chainId).name
    let cap = bridged
    const pools = remotePolicy.buckets.flatMap((b) => b.pools).map((n) => v4PoolOf(n, chainId))
    for (const p of pools) {
      if (!p) continue
      let depth: bigint
      try {
        depth = await read(chainId, p.pool, p.bandTicks, budgetIn1(p))
      } catch (e) {
        logErr(`[remote] ${acc.accountKey} depth of ${p.pool} on chain ${chainId}:`, e)
        throw new HttpError(503, 'REMOTE_UNAVAILABLE', `Mamoru on ${name} is not reachable right now: nothing was changed, try again in a few minutes`)
      }
      const fitted = fitRemoteCap(cap, depth, (c) => v4BudgetCaps(remotePolicy, c)[p.caps.budgetWindow] ?? 0n)
      if (fitted < cap) console.log(`[remote] ${acc.accountKey}: ${p.pool} on chain ${chainId} is ${fmtUsdc(depth)} deep; the Safe there is sized at ${fmtUsdc(fitted)} USDC, not ${fmtUsdc(cap)}`)
      cap = fitted
    }
    // Under what one entry must be worth, no bridge would ever go to it: the spec still names a Safe (the bridge-out grant
    // needs its address), but it is never provisioned nor funded (`unfundable`), and its share works on this chain.
    if (cap < this.remoteFloor(acc)) console.log(`[remote] ${acc.accountKey}: the Safe on ${name} would hold at most ${fmtUsdc(cap)} USDC, under one entry (${fmtUsdc(this.remoteFloor(acc))}); it is not created and its share stays here`)
    return cap > 0n ? cap : 1n
  }

  /**
   * otto/mamoru#401: the least a remote Safe's cap must allow for a bridge to it ever to be proposed: the home's entry floor
   * (decide refuses a bridge under it) and the sleeve engine's own (it could not place less).
   */
  private remoteFloor(acc: AccountState): bigint {
    const home = this.enginePolicyOf(acc).minEntry ?? DEFAULT_MIN_ENTRY
    const sleeve = sleeveEnginePolicy(liveWmonUsdcMonadV6).minEntry ?? DEFAULT_MIN_ENTRY
    return home > sleeve ? home : sleeve
  }

  /**
   * otto/mamoru#401: a design-C remote Safe whose signed cap is under `remoteFloor` and that was never provisioned: nothing
   * would ever be bridged to it, so it is not deployed, and the home reads it as empty with no room (cap 0), which keeps
   * its whole share working on the home chain. One already running is read as usual (it may hold money).
   */
  private unfundable(acc: AccountState, rs: RemoteSafeRecord): boolean {
    return !rs.ready && /^[0-9]+$/.test(rs.spec.capUsdc) && BigInt(rs.spec.capUsdc) < this.remoteFloor(acc)
  }

  /** Base side, a confirmed approval that provisions a remote Safe: fixed on the account, and its provisioning starts. */
  private recordRemote(acc: AccountState, p: Prepared): void {
    if (!p.remote || !p.grants?.some((g) => g.grant.name === 'bridge-out')) return
    if (acc.remote && acc.remote.address.toLowerCase() !== p.remote.address.toLowerCase()) {
      logErr(`[remote] ${acc.accountKey}: confirmed approval names ${p.remote.address}, the account has ${acc.remote.address}; kept`, undefined)
      return
    }
    acc.remote = { ...p.remote, ready: acc.remote?.ready === true }
    queueMicrotask(() => void this.provisionRemote(acc).catch((e) => logErr(`[remote] ${acc.accountKey} provision:`, e)))
  }

  /** The remote Safe's account context: the Base account's keys, its own address and spec, its own account key. */
  private remoteContext(acc: AccountState, rs: RemoteSafeRecord): AccountContext {
    return { accountKey: remoteAccountKey(acc.accountKey, rs.chainId), chainId: rs.chainId, address: rs.address, owners: acc.ctx.owners, saltNonce: acc.ctx.saltNonce, passkey: acc.ctx.passkey, remote: rs.spec }
  }

  /**
   * Base side: asks the remote operator to provision the account's Safe there (deploy, check, run) until it reports it
   * running. Called when the approval lands and by `tickRemotes`; never throws to its caller's flow (the bridge reads the
   * Safe on chain itself and sends nothing to it before it is ready).
   */
  async provisionRemote(acc: AccountState): Promise<void> {
    const rs = acc.remote
    if (!rs || rs.ready || !acc.active || this.unfundable(acc, rs)) return
    // otto/mamoru#335: the Monad peer is kept for V4 (migrateV4, provision), so a design-C remote left over from a v6 that is
    // off now must not be provisioned there: only a V4 remote, or a chain that v6 still has a bucket on.
    if (!isV4RemoteSpec(rs.spec) && !(this.cfg.v6Policy?.remoteBuckets ?? []).some((b) => b.chainId === rs.chainId)) return
    // otto/mamoru#497: under the owner-set lock, as the sibling and the V4 remote: never a Safe on another chain from
    // owners a relayed recovery is changing (or changed); the lock refuses while a recovery record exists.
    const ownerSet = this.ownerSetLock(acc.accountKey)
    if (!ownerSet) return
    try {
      await this.provisionRemoteLocked(acc, rs)
    } finally {
      ownerSet()
    }
  }

  private async provisionRemoteLocked(acc: AccountState, rs: NonNullable<AccountState['remote']>): Promise<void> {
    const peer = this.cfg.remotePeers?.[rs.chainId]
    if (!peer) return
    // otto/mamoru#613 (spec 018 RC-40): approved before the home lost an owner, and not created yet: it never is, from the old ones.
    const lost = await this.homeLostOwner(acc.ctx)
    const res = lost === false ? await peer.provision(this.remoteContext(acc, rs)) : { state: 'pending' as const, code: lost ? 'REMOTE_OLD_OWNERS' : 'OWNER_CHECK_UNAVAILABLE' }
    rs.checkedAt = now()
    if (res.state === 'active') {
      if (res.address.toLowerCase() !== rs.address.toLowerCase()) {
        // otto/mamoru#277 (gate): stuck like any other answer, so it is listed and paged.
        rs.lastCode = 'REMOTE_ADDRESS_MISMATCH'
        rs.pendingSince ??= now()
        this.store.save()
        throw new Error(`remote operator provisioned ${res.address}, not ${rs.address}`)
      }
      rs.ready = true
      rs.lastCode = undefined
      rs.pendingSince = undefined
      console.log(`[remote] ${acc.accountKey} Safe ${rs.address} on chain ${rs.chainId} runs`)
    } else {
      rs.lastCode = res.code
      rs.pendingSince ??= now()
      logErr(`[remote] ${acc.accountKey} Safe ${rs.address} on chain ${rs.chainId} not provisioned yet:`, remoteCodeOf(res.code))
    }
    this.store.save()
  }

  /** otto/mamoru#277: the remote Safes of running accounts not provisioned for REMOTE_STUCK_ALERT_MS, for /metrics `remote.stuck`. */
  remoteStuck(): { account: string; chainId: number; safe: string; code: string; sinceS: number }[] {
    const out: { account: string; chainId: number; safe: string; code: string; sinceS: number }[] = []
    for (const acc of Object.values(this.store.state.accounts)) {
      const rs = acc.remote
      if (!rs || rs.ready || !acc.active || !rs.pendingSince) continue
      const since = Date.parse(rs.pendingSince)
      if (!Number.isFinite(since) || Date.now() - since < REMOTE_STUCK_ALERT_MS) continue
      out.push({ account: acc.accountKey.slice(0, 8), chainId: rs.chainId, safe: rs.address, code: remoteCodeOf(rs.lastCode), sinceS: Math.round((Date.now() - since) / 1000) })
    }
    return out
  }

  /** otto/mamoru#277: pages once per (account, code) when a remote Safe crosses REMOTE_STUCK_ALERT_MS; a new code pages again. */
  private pageRemoteStuck(acc: AccountState): void {
    const rs = acc.remote
    if (!rs || rs.ready || !rs.pendingSince) return
    const since = Date.parse(rs.pendingSince)
    if (!Number.isFinite(since) || Date.now() - since < REMOTE_STUCK_ALERT_MS) return
    const code = remoteCodeOf(rs.lastCode)
    const paged = this.remoteStuckPaged.get(acc.accountKey) ?? new Set<string>()
    // A peer cycling codes pages a few times per account, never a storm (gate of #277).
    if (paged.has(code) || paged.size >= REMOTE_STUCK_PAGES) return
    paged.add(code)
    this.remoteStuckPaged.set(acc.accountKey, paged)
    logErr(`[alert] remote Safe ${rs.address} of account ${acc.accountKey.slice(0, 8)} on chain ${rs.chainId} not provisioned for over ${Math.round((Date.now() - since) / 60_000)} min (${code}): it is retried; nothing runs on it`, undefined)
  }

  /** Base side, on a timer: every running account whose remote Safe is not running yet is provisioned again. */
  async tickRemotes(): Promise<void> {
    // otto/mamoru#523: asks the remote operator to deploy and run a Safe: never from a shadow.
    if (this.cfg.shadow) return
    for (const acc of Object.values(this.store.state.accounts)) {
      if (!acc.remote || acc.remote.ready || !acc.active || this.unfundable(acc, acc.remote)) continue
      await this.lock(acc.accountKey)
        .run(() => this.provisionRemote(acc))
        .catch((e) => {
          logErr(`[remote] ${acc.accountKey} provision:`, e)
          // otto/mamoru#277 (gate): a peer that does not answer is stuck too: listed and paged like an answer.
          const rs = acc.remote
          if (rs && !rs.ready && !String((e as Error)?.message).startsWith('remote operator provisioned')) {
            rs.lastCode = 'REMOTE_UNREACHABLE'
            rs.pendingSince ??= now()
            this.store.save()
          }
        })
      // Whether the call answered or not (gate of #277).
      this.pageRemoteStuck(acc)
    }
  }

  /**
   * Remote side (`POST remote-key`, from the Base operator): the session key this operator signs the userOps of the
   * Base account's own Safe here with. Generated once and kept (0600 state); the Base approval commits to its address.
   * The context is the Base account's, checked the way the Base operator checks it.
   */
  remoteKey(base: AccountContext): { sessionKey: Address } {
    if (base.chainId !== BASE_CHAIN_ID || base.remote || base.accountKey.includes('@')) throw new HttpError(400, 'BAD_REQUEST', 'a remote key is asked for a Base account')
    try {
      liveAccountFromContext(base, baseRegistry)
    } catch (e) {
      logErr('[remote] remote-key context rejected:', e)
      throw safeHttpError(400, 'ACCOUNT_MISMATCH')
    }
    const keys = (this.store.state.remoteKeys ??= {})
    if (!keys[base.accountKey]) {
      keys[base.accountKey] = generatePrivateKey()
      this.store.save()
    }
    return { sessionKey: privateKeyToAccount(keys[base.accountKey]!).address }
  }

  /**
   * Remote side (`POST provision`, from the Base operator once the owner's approval landed): deploys the account's own
   * Safe here with the relayer if it has no code (its setup is the owner's act: sessions and owners are in it), checks
   * on chain that it is that Safe (owners, threshold 1, SmartSession installed, every session of the spec enabled), tops
   * up its gas reserve, and runs it. Idempotent. Refused: a context without a spec, a spec whose session key is not the
   * one this operator gave, a Safe that does not check out (nothing is run on it).
   */
  provision(ctx: AccountContext): Promise<{ state: 'active'; address: Address; guardian?: 'held' | 'missing' | 'unknown' }> {
    return this.lock(ctx.accountKey).run(() => this.provisionNow(ctx))
  }

  // ---- otto/mamoru#508: the recovery guardian on a V4 remote, remote side (remote-guardian.ts) --------------------------

  /** The V4 remote of a context that carries the home's guardian (`ctx.guardian`), rebuilt from its keys; null otherwise. */
  private remoteGuardianTarget(ctx: AccountContext) {
    const spec = ctx.remote
    if (!ctx.guardian || !spec || !isV4RemoteSpec(spec)) return null
    // A V4 remote context that carries a guardian this operator cannot serve is refused, never run as an unguarded one.
    if (spec.chainId !== this.cfg.chainId || !this.cfg.oneAuth) throw new HttpError(503, 'CHAIN_UNSUPPORTED', 'the V4 stack is not pinned on this chain')
    const remote = v4RemoteFromSpec({ address: spec.home ?? '0x', owners: ctx.owners, passkey: ctx.passkey }, spec, this.cfg.registry, BASE_CHAIN_ID)
    if (remote.address.toLowerCase() !== ctx.address.toLowerCase()) throw safeHttpError(400, 'ACCOUNT_MISMATCH')
    return { remote, owners: ctx.owners as Address[], guardian: getAddress(ctx.guardian), registry: this.cfg.registry }
  }

  private remoteGuardianPorts(): RemoteGuardianPorts {
    return {
      read: (safe) => readGuardian(this.client as never, safe, this.cfg.registry),
      preflight: async (call) => {
        await this.client.call({ account: this.relayer.address, to: call.to, data: call.data })
      },
      send: async (call) => {
        const { hash, receipt } = await this.relayer.send(call)
        return { hash, status: receipt.status }
      },
    }
  }

  private keptRemoteGuardian(remote: Address) {
    return this.store.state.remoteGuardianSigs?.[remote.toLowerCase()]
  }

  private remoteGuardianHttp(e: unknown): never {
    if (e instanceof RemoteGuardianError) throw new HttpError(e.status, e.code, e.message)
    throw e
  }

  /** The remote session key of the context is the one this operator gave (as provisionNow requires). */
  private ownRemoteKey(ctx: AccountContext): void {
    const baseKey = baseKeyOf(ctx.accountKey, this.cfg.chainId)
    const priv = baseKey ? this.store.state.remoteKeys?.[baseKey] : undefined
    if (!priv || !ctx.remote || privateKeyToAccount(priv).address.toLowerCase() !== ctx.remote.sessionKey.toLowerCase()) throw new HttpError(409, 'REMOTE_KEY_UNKNOWN', 'this Safe names a session key this operator did not give')
  }

  /** `POST remote-guardian/prepare` (from the home's operator): what the passkey signs for this remote's guardian now. */
  prepareRemoteGuardianHere(ctx: AccountContext): Promise<RemoteGuardianView> {
    return this.lock(ctx.accountKey).run(async () => {
      const t = this.remoteGuardianTarget(ctx)
      if (!t) throw new HttpError(400, 'BAD_REQUEST', 'not a V4 remote of an account with a recovery file')
      this.ownRemoteKey(ctx)
      this.account(ctx, { readOnly: true })
      return prepareRemoteGuardian(t, this.remoteGuardianPorts(), this.keptRemoteGuardian(t.remote.address)).catch((e) => this.remoteGuardianHttp(e))
    })
  }

  /** `POST remote-guardian` (from the home's operator): the passkey's signature; kept for the deploy, or sent now. */
  submitRemoteGuardianHere(ctx: AccountContext, body: unknown): Promise<RemoteGuardianView & { txHash?: Hex }> {
    return this.lock(ctx.accountKey).run(async () => {
      const t = this.remoteGuardianTarget(ctx)
      if (!t) throw new HttpError(400, 'BAD_REQUEST', 'not a V4 remote of an account with a recovery file')
      this.ownRemoteKey(ctx)
      const signature = (body as { signature?: unknown } | null)?.signature
      if (typeof signature !== 'string' || !/^0x[0-9a-fA-F]*$/.test(signature)) throw new HttpError(400, 'BAD_REQUEST', 'signature must be hex')
      const refusal = this.writeRefusal()
      if (refusal) throw new HttpError(503, 'CHAIN_UNSUPPORTED', refusal)
      this.account(ctx, { readOnly: true })
      const r = await submitRemoteGuardian(t, signature as Hex, this.remoteGuardianPorts()).catch((e) => this.remoteGuardianHttp(e))
      if (r.keep) {
        this.store.state.remoteGuardianSigs = { ...this.store.state.remoteGuardianSigs, [r.keep.remote.toLowerCase()]: r.keep }
        this.store.save()
      }
      console.log(`[remote-guardian] ${ctx.accountKey} ${t.remote.address} ${r.keep ? 'signature kept for the deploy' : `guardian set tx ${r.txHash}`}`)
      return { ...r.view, ...(r.txHash ? { txHash: r.txHash } : {}) }
    })
  }

  /**
   * otto/mamoru#278, remote side (`POST release`, from the home account's operator): send `amount` of savings home. The
   * engine frees it and bridges it in one burn (decide's releaseOf); `POST release/status` follows it to `burned`.
   * Refused: no running V4 remote Safe of this context here, a bad body, another request still open.
   */
  requestRelease(ctx: AccountContext, body: unknown): Promise<ReleaseView> {
    return this.lock(ctx.accountKey).run(async () => this.releaseWrite(this.releaseAccount(ctx, true), (acc) => requestRelease(acc, body, now())))
  }

  /** otto/mamoru#278: the home withdraws a request nothing was signed for yet. */
  cancelRelease(ctx: AccountContext, body: unknown): Promise<ReleaseView> {
    return this.lock(ctx.accountKey).run(async () => this.releaseWrite(this.releaseAccount(ctx, false), (acc) => cancelRelease(acc, body, now())))
  }

  /** otto/mamoru#278: where a request is (`{ id }`, or the latest), settled against the chain first. Served while stopped too. */
  releaseStatus(ctx: AccountContext, body: unknown): Promise<ReleaseView> {
    return this.lock(ctx.accountKey).run(async () => {
      const acc = this.releaseAccount(ctx, false)
      await this.settleReleaseOf(acc)
      const id = (body as { id?: unknown } | null)?.id
      return releaseView(acc, typeof id === 'string' ? id : undefined)
    })
  }

  /** otto/mamoru#278: every minute, each V4 remote Safe's sending request is settled against the chain. */
  async tickReleases(): Promise<void> {
    // otto/mamoru#523: settles a release against the chain and the remote's journal: the live operator's to do.
    if (this.cfg.shadow) return
    for (const acc of Object.values(this.store.state.accounts)) {
      if (acc.policyId !== ONE_AUTH_V4_REMOTE || acc.release?.state !== 'sending') continue
      await this.lock(acc.accountKey).run(() => this.settleReleaseOf(acc))
    }
  }

  /**
   * A sending request settled against the chain: reads first (nothing is changed while they run, and a read error
   * changes nothing), then the outcome applied at once, only to the same request at the same nonce, saved, and undone
   * if the save throws.
   */
  private async settleReleaseOf(acc: AccountState): Promise<void> {
    const r = acc.release
    if (r?.state !== 'sending' || !r.sending) return
    const read = r.sending
    let o: Awaited<ReturnType<typeof settleOutcome>>
    try {
      o = await settleOutcome(acc, this.client, this.cfg.registry)
    } catch (e) {
      console.error(`[release] ${acc.accountKey}: ${(e as Error).message?.split('\n')[0]}`)
      return
    }
    const before = structuredClone(r)
    if (!applySettle(acc, read, o, now())) return
    try {
      this.store.save()
      if (o.kind === 'reopen') console.log(`[release] ${acc.accountKey}: ${r.id} open again (${o.why})`)
    } catch (e) {
      Object.assign(r, before)
      if (!before.sending) delete r.sending
      if (!before.burn) delete r.burn
      console.error(`[release] ${acc.accountKey}: could not save the settled ${r.id}: ${(e as Error).message?.split('\n')[0]}`)
    }
  }

  /**
   * The engine's `release` on a V4 remote Safe, before each review: the request settled against the chain; while a
   * sending burn's nonce is used at the head but not settled at `safe`, the review holds (the burn may be out).
   */
  private async releaseForReview(acc: AccountState): Promise<Observation['release'] | undefined> {
    // No account lock: a review never waits behind an owner operation; settle applies only to an unchanged request.
    await this.settleReleaseOf(acc)
    if (await nonceUsedAtHead(acc, this.client, this.cfg.registry)) throw new ReasonError('DECIDE_RELEASE', `release ${acc.release?.id}: its burn's nonce is used, settling at safe`)
    return releaseObs(acc)
  }

  /** A change to the release state, on disk before it is answered; a save that throws leaves the state as it was. */
  private releaseWrite(acc: AccountState, f: (acc: AccountState) => ReleaseView): ReleaseView {
    const before = { release: structuredClone(acc.release), releasesDone: structuredClone(acc.releasesDone) }
    try {
      const v = f(acc)
      this.store.save()
      return v
    } catch (e) {
      acc.release = before.release
      acc.releasesDone = before.releasesDone
      if (e instanceof ReleaseRefused) throw new HttpError(e.status, e.code, e.message)
      throw e
    }
  }

  /**
   * The V4 remote Safe of this context: stored here under that key, the same address and the same home (the signed
   * context names the home it asks for). `running`: only while it runs (a new request); status and cancel also after.
   */
  private releaseAccount(ctx: AccountContext, running: boolean): AccountState {
    const acc = this.store.state.accounts[ctx.accountKey]
    const home = acc ? releaseHomeOf(acc) : null
    const asked = ctx.remote
    const same = !!acc && !!home && acc.ctx.address.toLowerCase() === ctx.address.toLowerCase() && !!asked?.home && asked.home.toLowerCase() === home.home.toLowerCase() && asked.homeDomain === home.homeDomain
    if (!acc || acc.policyId !== ONE_AUTH_V4_REMOTE || !same || (running && !acc.active)) throw new HttpError(404, 'NOT_A_REMOTE', 'no running V4 remote Safe of this account here')
    return acc
  }

  /** The engine's beforeBridgeSign on a V4 remote Safe: the burn is on disk before it is signed, or it is not signed. */
  private releaseSigning(acc: AccountState, b: BridgeSigning): void {
    const before = structuredClone(acc.release)
    releaseBeforeSign(acc, b, now())
    try {
      this.store.save()
    } catch (e) {
      acc.release = before
      throw e
    }
  }

  /** The engine's bridgeUnsigned on a V4 remote Safe: that try was never signed (on disk, or left as it was). */
  private releaseUnsigned(acc: AccountState, hash: Hex): void {
    const before = structuredClone(acc.release)
    if (!releaseUnsigned(acc, hash, now())) return
    try {
      this.store.save()
    } catch (e) {
      // Kept as a try: settle reopens it once its nonce is used without it.
      acc.release = before
      console.error(`[release] ${acc.accountKey}: could not save an unsigned try: ${(e as Error).message?.split('\n')[0]}`)
    }
  }

  private async provisionNow(ctx: AccountContext): Promise<{ state: 'active'; address: Address }> {
    const spec = ctx.remote
    if (!spec || spec.chainId !== this.cfg.chainId) throw new HttpError(400, 'BAD_REQUEST', 'not a remote Safe of this chain')
    const baseKey = baseKeyOf(ctx.accountKey, this.cfg.chainId)
    const priv = baseKey ? this.store.state.remoteKeys?.[baseKey] : undefined
    if (!priv || privateKeyToAccount(priv).address.toLowerCase() !== spec.sessionKey.toLowerCase()) throw new HttpError(409, 'REMOTE_KEY_UNKNOWN', 'this Safe names a session key this operator did not give')
    const { acc, live } = this.account(ctx, { readOnly: true })
    // otto/mamoru#508: the remote of an account with a recovery guardian is created and started only holding it; every
    // provision answers whether it holds it now. A running remote that loses it keeps managing what it holds (stopping it
    // would strand its positions), but the home sends it nothing more and it is not announced again.
    const guarded = this.remoteGuardianTarget(ctx)
    if (acc.active) return { state: 'active', address: live.safe, ...(guarded ? { guardian: await remoteGuardianHeld(guarded, this.remoteGuardianPorts()) } : {}) }
    const refusal = this.writeRefusal()
    if (refusal) throw new HttpError(503, 'CHAIN_UNSUPPORTED', refusal)
    // otto/mamoru#293: a V4 remote is V4's own derivation over the home's keys (its session committed in MamoruRemoteInit's setup).
    const v4 = isV4RemoteSpec(spec)
    if (v4 && !this.cfg.oneAuth) throw new HttpError(503, 'CHAIN_UNSUPPORTED', 'the V4 stack is not pinned on this chain')
    const r = v4 ? null : remoteSafe(remoteInput(ctx, spec, this.cfg.registry))
    const r4 = v4 ? v4RemoteFromSpec({ address: spec.home ?? '0x', owners: ctx.owners, passkey: ctx.passkey }, spec, this.cfg.registry, BASE_CHAIN_ID) : null
    if ((r?.address ?? r4!.address).toLowerCase() !== live.safe.toLowerCase()) throw safeHttpError(400, 'ACCOUNT_MISMATCH')
    // otto/mamoru#508: deployed only together with its guardian transaction (or a bare one given it), after every check
    // that needs no chain and before anything else is sent.
    if (guarded) {
      const g = await remoteGuardianAtProvision(guarded, this.remoteGuardianPorts(), this.keptRemoteGuardian(guarded.remote.address)).catch((e) => this.remoteGuardianHttp(e))
      if (g.txHash) console.log(`[remote-guardian] ${ctx.accountKey} ${live.safe} ${g.deployedBy ? 'deployed with its guardian' : 'guardian set'} tx ${g.txHash}`)
      if (g.deployedBy) {
        const sigs = { ...this.store.state.remoteGuardianSigs }
        delete sigs[guarded.remote.address.toLowerCase()]
        this.store.state.remoteGuardianSigs = sigs
        this.store.save()
      }
    }
    let deployedAt: bigint | null = null
    if (!(await readSafeNonce(this.client, live.safe)).deployed) {
      const { hash, receipt } = await this.relayer.send(deployCall(live))
      console.log(`[remote] deploy ${live.safe} tx ${hash} ${receipt.status}`)
      // otto/mamoru#275 (gate r1): a retry whose code read hit a node behind an earlier deploy sends it again, and the
      // factory reverts on an address that has code. The Safe is there: the checks below decide, at that block. The code
      // is read once the provider has that block (gate r2), and a node that cannot answer yet is retried, not a failure.
      if (receipt.status !== 'success') {
        const at = await this.headPast(receipt.blockNumber)
        if (at === null) throw new HttpError(503, 'DEPLOY_PENDING_VISIBILITY', 'the Safe creation is not visible on chain yet: it is retried')
        let code: Hex | undefined
        try {
          code = await this.client.getCode({ address: live.safe, blockNumber: receipt.blockNumber })
        } catch (e) {
          if (!notYetReadable(e)) throw e
          throw new HttpError(503, 'REMOTE_CHECK_UNAVAILABLE', 'the Safe could not be read on chain just now: it is retried')
        }
        if (!code?.slice(2)) throw new HttpError(502, 'DEPLOY_FAILED', 'the Safe could not be created just now: it is retried')
      }
      deployedAt = receipt.blockNumber
    }
    // otto/mamoru#275: a load-balanced provider can answer from a node that has not seen the deploy yet (live 1 Nov:
    // getOwners "returned no data"). The checks read at a block at or after the receipt's, once the provider has it.
    const block = await this.headPast(deployedAt)
    if (block === null) throw new HttpError(503, 'DEPLOY_PENDING_VISIBILITY', 'the Safe was created; the chain does not show it yet: it is retried')
    let checked: string | null
    try {
      // otto/mamoru#508: a design-C Safe that followed its home's owner adds also passes, checked against Base's owners
      // read live here (nothing persisted for it); never with an owner Base does not hold now.
      const home = v4 ? null : await this.designCHomeOwners(ctx)
      checked = await this.remoteChecks(live.safe, ctx.owners as Address[], r ? r.permissionIds : [r4!.permissionId], block, home)
    } catch (e) {
      // Only a read the provider could not answer (no data yet, a node behind the block, a timeout, a failed exchange) is
      // retried; anything else (a revert, a decode error) fails as before.
      if (!notYetReadable(e)) throw e
      logErr(`[remote] ${ctx.accountKey} ${live.safe} checks unreadable at ${block}:`, e)
      throw new HttpError(503, 'REMOTE_CHECK_UNAVAILABLE', 'the Safe could not be read on chain just now: it is retried')
    }
    if (checked) {
      logErr(`[remote] ${ctx.accountKey} ${live.safe} does not check out:`, checked)
      throw new HttpError(409, 'REMOTE_SAFE_UNVERIFIED', 'the Safe on chain is not the one the approval committed to: nothing runs on it')
    }
    const policy = v4 ? oneAuthV4RemoteMonad : this.policyOf({ ...acc, policyId: spec.policyId })
    const eth = await this.client.getBalance({ address: live.safe })
    const target = policy.gasReserveWei + (await this.topUpMarginWei())
    if (eth < target) {
      const { hash, receipt } = await this.relayer.send({ to: live.safe, value: target - eth, gas: 50_000n })
      console.log(`[remote] gas reserve ${live.safe} tx ${hash} ${receipt.status}`)
      // GPT-6 r2 P1 3: a Safe without its gas reserve cannot pay its userOps; it is not reported running (retried).
      if (receipt.status !== 'success') throw new HttpError(502, 'GAS_TOPUP_FAILED', 'the Safe could not be funded for gas just now: it is retried')
    }
    const stored: StoredGrant[] = r
      ? r.grants.map((g, i) => ({ name: r.keys[i]!, grant: g, permissionId: r.permissionIds[i]! }))
      : [{ name: 'one-auth-v4', grant: v4StoredGrant({ account: live.safe, chainId: this.cfg.chainId, sessionKey: spec.sessionKey as Address, permissionId: r4!.permissionId, salt: V4_REMOTE_SESSION_SALT, deployment: this.cfg.oneAuth!, registry: this.cfg.registry, policyId: ONE_AUTH_V4_REMOTE }), permissionId: r4!.permissionId }]
    Object.assign(acc, {
      trusted: true,
      active: true,
      deactivated: undefined,
      sessionKey: priv,
      grants: stored,
      policyId: spec.policyId,
      signedCapUsdc: spec.capUsdc,
      managedTokenIds: [],
      admittedTokenIds: acc.admittedTokenIds ?? [],
      depositsAfter: block.toString(),
      historyFromBlock: block.toString(),
      epoch: acc.epoch + 1,
      gen: (acc.gen ?? 0) + 1,
    })
    this.persist(acc)
    this.store.save()
    this.startLoop(acc)
    console.log(`[remote] ${ctx.accountKey} ${live.safe} provisioned and running (${stored.length} session${stored.length === 1 ? '' : 's'})`)
    return { state: 'active', address: live.safe, ...(guarded ? { guardian: 'held' as const } : {}) }
  }

  /** otto/mamoru#275: the provider's head once it is at or past `atLeast` (none: the head now), waiting a few blocks; null when it never gets there. */
  private async headPast(atLeast: bigint | null): Promise<bigint | null> {
    for (let i = 0; ; i++) {
      const head = await this.client.getBlockNumber({ cacheTime: 0 })
      if (atLeast === null || head >= atLeast) return head
      if (i >= this.cfg.maxWaitBlocks) return null
      await Bun.sleep(this.cfg.waitBlockMs)
    }
  }

  /** Why `safe` is not the committed Safe at `block`, or null: owners, threshold 1, SmartSession, every session enabled. */
  /**
   * `home`: otto/mamoru#508, the design-C account's home owners on Base read live now. The Safe passes with the owners it
   * was created with, or with owners added in front of them (Safe puts a new owner first) when every one of them is an
   * owner on Base now: the live Base set itself, or an earlier one on the way to it.
   */
  private async remoteChecks(safe: Address, owners: Address[], permissionIds: readonly Hex[], block: bigint, home: Address[] | null = null): Promise<string | null> {
    const read = <T,>(args: Parameters<PublicClient['readContract']>[0]) => this.client.readContract({ ...args, blockNumber: block } as never) as Promise<T>
    const got = await read<Address[]>({ address: safe, abi: safeAbi, functionName: 'getOwners' })
    const want = new Set(owners.map((o) => o.toLowerCase()))
    const asCreated = got.length === want.size && got.every((o) => want.has(o.toLowerCase()))
    const followed = !!home && got.length > owners.length && ownerAddsFor(got, owners) !== null && got.every((o) => home.some((h) => isAddressEqual(h, o)))
    if (!asCreated && !followed) return `owners ${got.join(',')}`
    if ((await read<bigint>({ address: safe, abi: safeAbi, functionName: 'getThreshold' })) !== 1n) return 'threshold'
    if (!(await read<boolean>({ address: safe, abi: safe7579Abi, functionName: 'isModuleInstalled', args: [1n, address('SmartSession', this.cfg.registry), '0x'] }))) return 'SmartSession not installed'
    for (const id of permissionIds) {
      if (!(await read<boolean>({ address: address('SmartSession', this.cfg.registry), abi: smartSessionAbi, functionName: 'isPermissionEnabled', args: [id, safe] }))) return `session ${id} not enabled`
    }
    return null
  }

  /** The summary lines of an approval that provisions the account's own Safe on another chain. */
  private remoteLines(policy: PolicyVersion, remote: RemoteSafeRecord | undefined): string[] {
    if (!remote) return []
    const b = (policy.remoteBuckets ?? []).find((x) => x.chainId === remote.chainId)
    const name = chainOf(remote.chainId).name
    return [
      `${b ? `${b.preference / 100}% of your savings (Growth)` : 'Part of your savings'} goes to your own Safe on ${name}, ${remote.address}: same owner (your passkey), created by Mamoru with no other signature`,
      `On ${name} Mamoru may only swap and provide liquidity in ${(b?.pools ?? []).map((p) => poolLabel(p, this.remoteRegistryOf(remote.chainId))).join(', ')}, near the market price, paid only to that Safe, until ${new Date(remote.spec.validUntil * 1000).toISOString().slice(0, 10)}`,
      `USDC crosses only to that Safe, through Circle's bridge (CCTP), at no fee`,
    ]
  }

  /** `firstMs`: when the first review comes (otto/mamoru#454: spread at boot; at once otherwise). */
  private startLoop(acc: AccountState, firstMs = 0): void {
    const refusal = this.writeRefusal()
    if (refusal) throw new ReasonError('CHAIN_UNSUPPORTED', `${acc.accountKey} engine not started: ${refusal}`)
    this.stopLoop(acc.accountKey)
    // Review of #356 (P1): every engine start (boot, activation, migration, armed approval) passes here: a V4 home grant
    // that predates the pinned remote is never run.
    if (this.retireUnpinnedV4Home(acc)) return
    if (!acc.sessionKey) throw new Error(`${acc.accountKey} has no session key`)
    // otto/mamoru#358: the last held-history read error logged per position (an unchanged one waits HELD_HISTORY_ERROR_LOG_MS).
    const heldErrors = new Map<string, { msg: string; at: number }>()
    acc.runs = (acc.runs ?? 0) + 1
    this.store.save()
    // otto/mamoru#293: a V4 account's one session serves every pool of MamoruRegistry (one engine session per template).
    const v4 = this.onV4(acc) ? this.v4Engine(acc) : null
    if (v4) this.v4LoopKey.set(acc.accountKey, v4.key)
    const sessions: EngineSession[] = v4 ? v4.sessions : [...acc.grants.map((g) => ({ name: g.name, grant: g.grant, permissionId: g.permissionId, ...(g.admit?.length ? { admit: g.admit.map(BigInt) } : {}) })), ...(isV4(this.policyOf(acc)) ? [] : acc.managedTokenIds.map((id) => this.manageSession(acc, BigInt(id))))]
    const priorIncluded = priorIncludedOf(acc.ops, sessions)
    const engine = new Engine(
      {
        mode: 'live',
        // otto/mamoru#523: a shadow's engine decides and stops there (no op proposed, prepared, simulated or signed).
        ...(this.cfg.shadow ? { decideOnly: true } : {}),
        chainId: this.cfg.chainId,
        signingChainIds: [this.cfg.chainId],
        rpcUrl: this.cfg.rpcUrl,
        bundlerUrl: this.cfg.bundlerUrl,
        policy: this.enginePolicyOf(acc),
        guardHistory: this.guardHistoryOf(this.enginePolicyOf(acc)),
        account: acc.ctx.address as Address,
        sessionKey: privateKeyToAccount(acc.sessionKey),
        nonceLane: ENGINE_NONCE_LANE,
        depositsAfter: BigInt(acc.depositsAfter),
        historyFromBlock: BigInt(acc.historyFromBlock),
        // otto/mamoru#389: the history read before the restart, when it was read for this same origin.
        ...this.savedHistory(acc),
        // otto/mamoru#358: Monad's providers serve 100-block log ranges; one read of a position's whole history timed out.
        ...(this.cfg.chainId === BRIDGE_MONAD_CHAIN_ID ? { historyStepBlocks: MONAD_HISTORY_STEP_BLOCKS, historyLagBlocks: MONAD_HISTORY_LAG_BLOCKS, historyReadMs: MONAD_HISTORY_READ_MS, catchUpBlocks: MONAD_CATCH_UP_BLOCKS } : this.offBase() ? {} : { catchUpBlocks: BASE_CATCH_UP_BLOCKS }),
        // otto/mamoru#461: on Base, lean position-history reads for the accounts in the `engine_history_lean` scope (read at
        // every review), from the mint blocks recorded for this account's positions (onMinted). Same events either way.
        ...(this.offBase() ? {} : { historyLean: () => this.inScope(acc, 'engine_history_lean'), mintedAt: acc.admittedAt ?? {} }),
        sessions,
        priorIncluded,
        carried: acc.carried ?? [],
        maxWaitBlocks: this.cfg.maxWaitBlocks,
        poolCache: this.poolCache,
        // otto/mamoru#534: shadow, every observation of the engine's own is diffed by the fleet tick; on, the tick observes for it.
        ...(this.cfg.fleetTick?.mode === 'shadow' ? { onObserved: (obs: Observation, input: ObserveInput) => this.cfg.fleetTick!.noteEngineObservation(acc.accountKey, obs, input) } : {}),
        ...(this.cfg.fleetTick?.mode === 'on' ? { fleetObserve: (input: ObserveInput) => this.cfg.fleetTick!.observeFor(acc.accountKey, input) } : {}),
        // otto/mamoru#61: off Base the engine reads the chain's registry, prices gas on its native pool and, where the
        // chain charges the gas limit, sizes each userOp from its simulation. On Base none of these is set (as before).
        ...(this.offBase() ? { registry: this.cfg.registry, nativePricePool: nativePricePool(this.cfg.registry), gasModel: chainOf(this.cfg.registry.chainId).gasModel } : {}),
        // otto/mamoru#293: the registry the V4 policy's pools resolve in (the chain's, plus V4's eligible pools), and the
        // remote V4 mints to once V4 holds it ready (announceReady, A1; the bridge's only recipient).
        ...(v4 ? { registry: v4.registry, v4BridgeRecipient: () => (acc.oneAuth?.remote?.ready ? (acc.oneAuth.remote.address as Address) : undefined) } : {}),
        // otto/mamoru#278: a V4 remote Safe bridges only home (V4 pins it on chain), and only for its home's open release.
        ...(v4 && acc.policyId === ONE_AUTH_V4_REMOTE ? { v4BridgeRecipient: () => (releaseObs(acc) ? releaseHomeOf(acc)?.home : undefined), release: () => this.releaseForReview(acc) } : {}),
        // The only owner intent the operator has today: a stop on its way pauses the engine (US6).
        // otto/mamoru#293 (review of #202 r2, Opus 2): also while a migration is prepared or not settled, so the positions it
        // admits and the balances it moves are the ones it was built on.
        intents: () => ({ paused: this.stopInFlight(acc) || this.migrationHold(acc), exitRequested: false }),
        peerPositions: () => this.peerPositionsOf(acc.accountKey),
        ...(this.poolStats ? { poolStats: () => this.poolStats!.get() } : {}),
        ...(this.poolDepth ? { poolDepth: () => this.poolDepth!.get() } : {}),
        onEntering: (pool) => this.markEntering(acc, pool),
        // otto/mamoru#212: new money is placed only within the cap, counted across chains.
        cap: (observedBlock) => this.engineCap(acc, observedBlock),
        // otto/mamoru#210: v7's USDC/USDT is wound down only for an account in the `stables_lp_exit` scope (opt-in).
        exitOptIn: () => this.inScope(acc, 'stables_lp_exit'),
        // otto/mamoru#107 (spec 012 HT5): harvested volatile not sold yet, from the stored ops at every review.
        // The clamp to the balance is stored (acc.harvestedCut), so a dip lowers it for good (coordinator, #318).
        harvested: (balances, block) => {
          const r = clampHarvested(harvestedOf(acc.ops, this.cfg.registry, Number(block)), balances, acc.harvestedCut)
          if (JSON.stringify(r.cut) !== JSON.stringify(acc.harvestedCut ?? {})) {
            acc.harvestedCut = r.cut
            this.store.save()
          }
          return r.harvested
        },
        // otto/mamoru#413 (spec 012 savings-layer.md): the savings books from the stored ops at every review, within what
        // the Safe holds; a balance below them is stored as a cut (acc.savingsCuts), so it is never re-tagged later.
        savings: (balances, vaults, block) => this.savingsForReview(acc, balances, vaults, block),
        // otto/mamoru#618 (spec 020): what is left to buy of the token the policy holds, from the account's book.
        hold: (obs) => this.holdForReview(acc, obs),
        ...this.remoteOf(acc),
        ...this.depthShortFor(acc),
        ...this.opRoomFor(acc),
        bridgeLimit: () => this.bridgeLimitFor(acc),
        spendGate: (p) => this.spendHold.admit(this.spendHoldKey(acc), p, Date.now()),
        relayerShort: () => this.relayerShortNow(),
        rerangeHistory: rerangeHistoryOf(acc.ops, Math.floor(Date.now() / 1000)),
        ...(outOfRangeSeedOf(acc.outOfRange) ? { outOfRangeSeed: outOfRangeSeedOf(acc.outOfRange)! } : {}),
        ...(heldHistorySeedOf(acc.heldHistory) ? { heldHistorySeed: heldHistorySeedOf(acc.heldHistory)! } : {}),
      },
      {
        waitBlock: () => Bun.sleep(this.cfg.waitBlockMs),
        requestManageGrant: async (tokenId, pool) => {
          // A retried landing asks again: the id is kept once.
          if (!acc.managedTokenIds.includes(tokenId.toString())) acc.managedTokenIds.push(tokenId.toString())
          this.store.save()
          return this.manageSession(acc, tokenId, pool)
        },
        // Live wait rule: the out-of-range clock survives a restart (the engine drops it after a long gap).
        onOutOfRange: (since, seenAt) => {
          acc.outOfRange = { since: Object.fromEntries([...since].map(([id, at]) => [id.toString(), at.toString()])), seenAt: seenAt.toString() }
          this.store.save()
        },
        // otto/mamoru#358: a Monad position's history survives a restart (one slice per review is hours from activation).
        onHeldHistoryError: (tokenId, e) => {
          const msg = thrownSummary(e)
          const last = heldErrors.get(tokenId)
          if (last && last.msg === msg && Date.now() - last.at < HELD_HISTORY_ERROR_LOG_MS) return
          heldErrors.set(tokenId, { msg, at: Date.now() })
          logErr(`[engine ${acc.accountKey}] history of position ${tokenId} not read, read again next review:`, msg)
        },
        onHeldHistory: (tokenId, h) => {
          const all = { ...acc.heldHistory }
          if (h && h.hash) {
            const s = (e: (typeof h.events)[number]) => ({ kind: e.kind, tokenId: e.tokenId.toString(), amount0: e.amount0.toString(), amount1: e.amount1.toString(), logIndex: e.logIndex, blockNumber: e.blockNumber.toString(), txHash: e.txHash })
            all[tokenId] = { from: h.from.toString(), through: h.through.toString(), hash: h.hash, events: h.events.map(s) }
          } else delete all[tokenId]
          acc.heldHistory = all
          this.store.save()
        },
        onReranged: (pool, at, block) => {
          const row = acc.ops.findLast((o) => o.rerange && o.block === Number(block) && o.pool === pool)
          if (!row) return
          row.rerangeAt = at.toString()
          this.store.save()
        },
        // otto/mamoru#101: shadow only, logged when the set of Packaging rules that would fire changes.
        onShadowRisk: (risk) => console.log(`[shadow] ${acc.accountKey} ${risk.length ? risk.map((r) => `${r.code} ${r.pool}${r.window ? ` ${r.window}` : ''}${r.label ? ` ${r.label}` : ''}`).join('; ') : 'clear'}`),
        onMinted: (tokenId, block) => {
          const id = tokenId.toString()
          // An account from before the record counts every position until seedAdmitted has read them.
          if (!acc.admittedTokenIds || acc.admittedTokenIds.includes(id)) return
          acc.admittedTokenIds = [...acc.admittedTokenIds, id]
          if (block !== undefined) acc.admittedAt = { ...acc.admittedAt, [id]: block.toString() }
          this.store.save()
        },
        // Sol review round 2 #4: never more admitted positions than one bounded read sees (chain.ts MAX_INVENTORY).
        mintAllowed: () => mintAllowed(acc.admittedTokenIds),
        // otto/mamoru#215: a bridge-out is on disk in the bridge journal before it is signed; without one it is never signed.
        // otto/mamoru#278: a V4 remote Safe's return home is on disk as its release's burn before it is signed; the bridge
        // journal (#215, Base to Monad) is never its journal.
        ...(acc.policyId === ONE_AUTH_V4_REMOTE
          ? { beforeBridgeSign: (b: BridgeSigning) => this.releaseSigning(acc, b), bridgeUnsigned: (h: Hex) => this.releaseUnsigned(acc, h) }
          : this.cfg.bridgeMonad
            ? { beforeBridgeSign: (b: BridgeSigning) => this.cfg.bridgeMonad!.recordSending(acc.accountKey, b), bridgeUnsigned: (h: Hex) => this.cfg.bridgeMonad!.discardUnsigned(h), bridgeFailed: (_opId: string, code: string) => this.cfg.bridgeMonad!.bridgeFailed(acc.accountKey, code) }
            : {}),
      },
    )
    // otto/mamoru#376: the spend hold reads only transitions made from here on (none replayed from a rebuilt journal).
    this.spendHoldSeen.set(acc.accountKey, { journal: engine.journal, at: engine.journal.transitions.length })
    // The journal of a restarted engine is empty: the block of the last operation stored for the account stands in
    // for it, so the first review does not decide on a view from before that operation.
    engine.minObservationBlock = lastEngineBlock(acc.ops)
    // A renewal enabled the grants this engine starts on: a view from before it would show them as not enabled.
    if (acc.grantsFromBlock && BigInt(acc.grantsFromBlock) > engine.minObservationBlock) engine.minObservationBlock = BigInt(acc.grantsFromBlock)
    // An engine operation that was out when the process stopped has no block stored: it may have landed since. The
    // first tick then puts the floor a margin past the head it reads, so a provider still before it is not believed.
    // otto/mamoru#530: only one sent within ENGINE_OP_PENDING_MS: an old one never settled sets no floor (restartFloorDue).
    const unsettled = restartFloorDue(acc.ops, Date.now())
    this.revokeManage(engine)
    const runner: Runner = { engine, timer: null, stopped: false, epoch: acc.epoch, run: acc.runs, seen: new Map(), alias: new Map() }
    this.runners.set(acc.accountKey, runner)
    runner.floorPending = unsettled
    // Every move of an engine operation is stored as it happens: a restart in the middle of a review still knows
    // which block the operation landed in.
    this.watchJournal(acc, runner)
    const tick = async () => {
      if (runner.stopped) return
      // Whether this review leaves the next one something to do at once.
      let more = false
      runner.reviewing = true
      try {
      await this.lock(acc.accountKey).run(async () => {
        if (runner.stopped || this.reviewBraked(runner)) return
        try {
          if (runner.floorPending) {
            const head = await this.client.getBlockNumber()
            const floor = head + this.toBlocks(RESTART_FLOOR_MARGIN_SECONDS)
            if (floor > engine.minObservationBlock) engine.minObservationBlock = floor
            runner.floorPending = false
            runner.floorAt = Date.now() + RESTART_FLOOR_MARGIN_SECONDS * 1000
            runner.floorRetries = 0
            console.log(`[engine ${acc.accountKey}] an operation was out at the last stop: no review before block ${floor}`)
          }
          // The provider may still serve a block before the activation that enabled the grants: wait for it.
          if (!runner.pastActivation) {
            const head = await this.client.getBlockNumber()
            if (head <= BigInt(acc.historyFromBlock)) {
              console.log(`[engine ${acc.accountKey}] rpc head ${head} not past activation block ${acc.historyFromBlock}, waiting`)
              more = true
              return
            }
            // The head only moves forward past it: not asked again in this run.
            runner.pastActivation = true
          }
          // An owner tx prepared on the current positions is waiting for its passkey: an engine reduce or
          // re-range now would change the liquidity it withdraws (GS013). Hold until it runs or expires — but
          // only up to REVIEW_HOLD_MAX_MS: an unsigned prepare needs no passkey, so otherwise a compromised app
          // Worker (or a retry loop) could keep one outstanding forever and starve this account's engine.
          const now = Date.now()
          const pendingOwnerTx = [...this.prepared.values()].some((p) => p.accountKey === acc.accountKey && p.kind !== 'activate' && p.expires > now)
          const held = reviewHold(pendingOwnerTx, this.reviewHeldSince.get(acc.accountKey), now)
          if (held.since !== undefined) this.reviewHeldSince.set(acc.accountKey, held.since)
          else this.reviewHeldSince.delete(acc.accountKey)
          if (held.hold) {
            console.log(`[engine ${acc.accountKey}] owner tx pending, review held`)
            return
          }
          // I1 (otto/mamoru#140): every grant the engine uses must read enabled, checked at least every
          // GRANTS_CHECK_MS: one revoked elsewhere stops the loop here, before the engine acts on it.
          if (!(await this.grantGate(acc, now))) {
            // Never acts on a grant set it could not verify: no review this tick, the check is tried again at the next.
            console.log(`[engine ${acc.accountKey}] grant check unavailable, review held (GRANT_CHECK_UNAVAILABLE)`)
            safeMetrics(() => this.engineHealth.record(acc.accountKey, false, 'GRANT_CHECK_UNAVAILABLE', classifyEngineError('GRANT_CHECK_UNAVAILABLE')))
            more = true
            return
          }
          if (runner.stopped || !acc.active) return
          // otto/mamoru#212: the other chains as this review counts them (a failed read: nothing new is placed).
          // otto/mamoru#332: on Monad the peers are read inside the review, with its observation's block (engineCap).
          if (this.readsElsewhere(acc) && this.cfg.chainId !== BRIDGE_MONAD_CHAIN_ID) this.enginePeers.set(acc.accountKey, await this.peerRead(acc, PEER_ENGINE_MAX_AGE_MS))
          if (runner.stopped || !acc.active) return
          // otto/mamoru#293: MamoruRegistry listed, removed or re-parametrized a pool since this loop started: it restarts on them.
          if (this.onV4(acc)) {
            const read = await this.v4Pools()?.get().catch((e) => logErr(`[v4] registry pools unreadable:`, e))
            // Review of #247: the account's held pools from the chain (a failed read keeps the last).
            await this.refreshV4Held(acc).catch((e) => logErr(`[v4] ${acc.accountKey} held pools unreadable:`, e))
            // Rule 7 (review of #245): the settled eligible set, plus the account's held pools as exit-only.
            const pools = read ? this.v4PoolsFor(acc) : null
            if (pools && pools.key !== this.v4LoopKey.get(acc.accountKey)) {
              console.log(`[v4] ${acc.accountKey} MamoruRegistry pools changed: engine restarts on them`)
              queueMicrotask(() => {
                try {
                  if (acc.active) this.startLoop(acc)
                } catch (e) {
                  logErr(`[v4] ${acc.accountKey} restart:`, e)
                }
              })
              return
            }
          }
          // otto/mamoru#502: in the `review_event_driven` scope, a period with no tail event, no open operation, every
          // tick in band and a full review within the hour ends on the shared slot0 read: nothing is observed, decided or sent.
          if (this.reviewGate && this.inScope(acc, 'review_event_driven')) {
            const g = await this.reviewGate.check(acc.accountKey, this.reviewOpen(acc, runner))
            if (!g.full) return
            if (runner.stopped || !acc.active) return
          } else this.reviewGate?.forget(acc.accountKey) // Out of scope: back in, it starts from a full review.
          const startedAt = Date.now()
          // otto/mamoru#617 (ST-15): the choice this review runs for, read with the policy it takes at its start. One that
          // arrives while it runs is the next review's.
          runner.choice = this.strategyMoveOf(acc)
          this.markSignedChoice(acc, runner.choice)
          const r = await engine.review()
          this.revokeManage(engine)
          if (r.kind === 'observation-failed') {
            logErr(`[engine ${acc.accountKey}] observation failed ${r.code}:`, r.detail)
            // The provider is behind the engine's last operation: asked again in seconds, not a whole period later.
            if (r.code === 'EHG_OBSERVATION_STALE') more = true
            // otto/mamoru#530: stale on the restart floor: the next review once it is past, over the RPC budget too.
            floorRetry(r.code, runner, Date.now(), this.cfg.reviewMs)
            safeMetrics(() => this.engineHealth.record(acc.accountKey, false, r.code, classifyEngineError(r.code, r.detail)))
          } else {
            this.recordPeerView(acc, r.observation, r.op)
            const d = r.record.decision
            const pools = new Map<string, string | null>(this.enginePolicyOf(acc).buckets.map((b) => [b.id, b.pools[0] ?? null]))
            const waiting: NonNullable<Runner['waiting']> = (d.waiting ?? []).map((w) => ({ bucket: w.bucket, pool: pools.get(w.bucket) ?? null, code: w.code, amountUsdc: w.amount.toString() }))
            // otto/mamoru#618 (HB-19): and what is left to buy or to sell of the held token, under its own words.
            if (d.holdWait) {
              const hold = this.enginePolicyOf(acc).strategy === 'vault' ? 'sell' : 'buy'
              // otto/mamoru#655: on a purchase, the USDC kept on the Safe for it (the page takes only that from the idle USDC). Reported
              // only: absent when it cannot be read, and never on a sale.
              let keptUsdc: string | undefined
              if (hold === 'buy') {
                try {
                  keptUsdc = holdReserved(r.observation, this.enginePolicyOf(acc)).toString()
                } catch (e) {
                  logErr(`[engine ${acc.accountKey}] kept cash:`, e)
                }
              }
              waiting.push({ bucket: d.holdWait.bucket, pool: this.policyOf(acc).hold?.pool ?? null, code: d.holdWait.code, amountUsdc: d.holdWait.amount.toString(), hold, ...(keptUsdc !== undefined ? { keptUsdc } : {}) })
            }
            // otto/mamoru#135 follow-up: a new (or cleared) waiting reason is itself something /funding reports
            // (engineView), decided off this review's own observation of the chain (a deposit, a position). Without
            // this, that fresh decision could be paired with a balance /funding still answers from before it.
            if (!sameWaiting(runner.waiting, waiting)) this.fundingMoved(acc)
            runner.waiting = waiting
            // otto/mamoru#223: why an out-of-range position is left where it is, for the app to say so.
            const rangeHolds = d.positions.flatMap((x) => (x.codes.includes('OBS_POSITION_OUT_OF_RANGE') ? x.codes.filter((c) => c === 'DECIDE_RANGE_COOLDOWN' || c === 'DECIDE_RANGE_WAIT' || c === 'DECIDE_RANGE_WEEKLY_CAP' || c === 'DECIDE_RANGE_EXIT_ONLY' || c === 'DECIDE_RANGE_BELOW_COST' || c === 'DECIDE_RANGE_NO_FEE_HISTORY').map((code) => ({ tokenId: x.tokenId.toString(), code })) : []))
            if (JSON.stringify(rangeHolds) !== JSON.stringify(runner.rangeHolds ?? [])) this.fundingMoved(acc)
            runner.rangeHolds = rangeHolds
            // otto/mamoru#549: harvested USDC under the savings deposit's floor waits for the next harvests on purpose; the
            // app names it with the floor it needs, never as money idle for no reason. Off this review's own observation.
            const policy = this.enginePolicyOf(acc)
            const pendingSav = savingsPending(r.observation, policy)
            const floorSav = pendingSav > 0n ? sweepFloorOf(r.observation, policy) : 0n
            const savingsWait = pendingSav > 0n && pendingSav < floorSav ? { pendingUsdc: pendingSav.toString(), floorUsdc: floorSav.toString() } : null
            // Only a new pending amount is news for /funding: the floor follows the account's value every review, and a
            // move recorded here would make the review gate run full reviews on a quiet account (RPC budget).
            if (pendingSav.toString() !== (runner.savingsPending ?? '0')) this.fundingMoved(acc)
            runner.savingsPending = pendingSav.toString()
            runner.savingsWait = savingsWait
            // otto/mamoru#655: the smallest vault deposit of the plan, so the app names it for the USDC under it. Reported only: it
            // follows the plan and the gas cost of each review, so it moves nothing (no fundingMoved) and no decision reads it.
            try {
              runner.vaultMin = policy.buckets.some((x) => x.vaults?.length) ? vaultFloorOf(r.observation, policy).toString() : null
            } catch (e) {
              runner.vaultMin = null
              logErr(`[engine ${acc.accountKey}] vault minimum:`, e)
            }
            safeMetrics(() => this.noteStrategyDone(acc, d, r.observation))
            safeMetrics(() => this.noteHoldWait(acc, d, r.observation.hold))
            const o = r.op ? engine.journal.op(r.op.opId) : null
            const last = o ? engine.journal.transitions.filter((t) => t.opId === o.opId).at(-1) : null
            safeMetrics(() => this.watchSpendHold(acc, engine))
            // `last.detail` is free text (unlike d.reason/o.state/o.stateCode, all closed enums): redact it.
            // otto/mamoru#384: a hold for want of capital says what the cap left, so a cap hold reads without a replay.
            const cap = d.reason === 'DECIDE_NO_CAPITAL' ? r.observation.cap : undefined
            const capNote = cap ? ` (cap ${fmtUsdc(cap.capUsdc)}, elsewhere ${cap.elsewhereUsdc === null ? 'unread' : fmtUsdc(cap.elsewhereUsdc)}${cap.chainCapUsdc !== undefined ? `, this Safe ${fmtUsdc(cap.chainCapUsdc)}` : ''}, room ${fmtUsdc(capRoomOf(r.observation, this.enginePolicyOf(acc)) ?? 0n)})` : ''
            const prefix = `[engine ${acc.accountKey}] block ${d.observationRef.block} ${d.kind} ${d.reason}${capNote}${o ? ` -> ${o.opId} ${o.state} ${o.stateCode}` : r.record.code === 'RELAYER_NATIVE_LOW' ? ' -> held RELAYER_NATIVE_LOW' : ''}`
            if (last?.detail) logErr(prefix, last.detail)
            else console.log(prefix)
            safeMetrics(() => this.engineHealth.record(acc.accountKey, true, d.code, undefined))
            // otto/mamoru#525: why the engine holds (DECIDE_RANGE_COOLDOWN, DECIDE_ENTRY_PAUSED_FALL, EHG_PRICE_DIVERGENCE,
            // DECIDE_WAIT_DEPTH, ...), so an idle-money alert tells a known wait from stuck money; null once it acts.
            safeMetrics(() => this.engineHealth.wait(acc.accountKey, d.kind === 'hold' ? d.reason : null))
            // otto/mamoru#523: the review's decision, for comparing a shadow build with the live one. Never breaks the review.
            safeMetrics(() =>
              this.cfg.decisionLog?.append({
                at: new Date().toISOString(),
                chainId: this.cfg.chainId,
                account: acc.accountKey,
                block: d.observationRef.block.toString(),
                kind: d.kind,
                reason: d.reason,
                code: d.code,
                premiseHash: d.premiseHash,
                proposal: d.proposal ? proposalKey(d.proposal) : null,
                held: r.record.code ?? null,
                inputHash: inputHashOf(r.observation, engine.cfg.policy),
                reviewMs: this.cfg.reviewMs,
              }),
            )
            // otto/mamoru#523 replay: the same review's decide input, so a candidate build can decide on it again.
            safeMetrics(() =>
              this.cfg.replayLog?.append({
                at: new Date().toISOString(),
                chainId: this.cfg.chainId,
                account: acc.accountKey,
                obs: r.observation,
                policy: engine.cfg.policy,
                decision: { kind: d.kind, reason: d.reason, code: d.code, premiseHash: d.premiseHash, proposal: d.proposal ? proposalKey(d.proposal) : null },
              }),
            )
            // otto/mamoru#277: an op that holds the slot for long (neither sent nor settled) pages ops once.
            safeMetrics(() => {
              if (this.engineHealth.slot(acc.accountKey, d.reason === 'DECIDE_SLOT_BUSY')) logErr('[alert]', `engine ${acc.accountKey.slice(0, 8)}@${this.cfg.chainId} has held DECIDE_SLOT_BUSY for over ${SLOT_BUSY_ALERT_MS / 60_000} min: an op is neither sent nor settled (live op ${engine.journal.live ? `${engine.journal.live.opId} ${engine.journal.live.state}` : 'unknown'}); nothing else runs for this account until it clears`)
            })
            // otto/mamoru#278: Growth above its target and band on the remote Safe: ask it for the excess.
            safeMetrics(() => this.noteReturnBlocked(acc, d.returnDue))
            // otto/mamoru#523: asking the remote for money and refilling a reserve both send: never from a shadow.
            if (d.returnDue && !this.cfg.shadow) await this.askReturn(acc, d.returnDue.amount, r.observation.remote?.value ?? 0n, startedAt).catch((e) => logErr(`[return] ${acc.accountKey}:`, e))
            // otto/mamoru#8: this review's own balance read (no extra RPC call), against the account's alert threshold.
            safeMetrics(() => this.recordGasReserve(acc, r.observation.native, r.observation.gas))
            // otto/mamoru#262: and a low reserve is refilled, off the review's path (it never waits on the relayer).
            if (!this.cfg.shadow) void this.refillReserve(acc, r.observation).catch(() => {})
            // Only a review that reached a decision counts, from when it started (it may then wait minutes on its
            // operation): one that was held, failed to observe or threw is tried again on the next tick.
            runner.reviewedAt = startedAt
            runner.transientRetried = false
            runner.wantFull = false
            // otto/mamoru#502: what this full review saw, for the gate; and the tail asked to watch the Safe from its block.
            // Only in scope: off, the tail is asked nothing more than before.
            if (this.reviewGate && this.inScope(acc, 'review_event_driven')) {
              this.reviewGate.noteFull(acc.accountKey, fullViewOf(r.observation, startedAt))
              this.tailWatch?.watch(acc.accountKey, r.observation.account.address, r.observation.block.number)
            }
            runner.floorAt = undefined
            // Its operation landed: the next step of the entry (the mint after the swap, the next pool) is decided now.
            if (o?.state === 'confirmed') more = true
          }
        } catch (e) {
          // `e` goes to the classifier as it is: reading or coercing an odd thrown value here could itself throw.
          // otto/mamoru#358: with the JSON-RPC methods of a request that failed (a Monad harvest timed out on an unknown read).
          logErr(`[engine ${acc.accountKey}] review error:`, thrownSummary(e))
          safeMetrics(() => this.engineHealth.record(acc.accountKey, false, 'REVIEW_ERROR', classifyEngineError('REVIEW_ERROR', e)))
          // otto/mamoru#454: a provider's transient error gets one quick follow-up (FOLLOW_UP_MS) instead of a whole review
          // period (5 min on Monad, past the redeploy's 4 min watch). Once per streak: a provider that keeps failing goes
          // back to the review period, and the error stays recorded either way.
          if (quickRetry(e, runner)) more = true
        }
        // otto/mamoru#340: the history's own look for deposits, rarely (DEPOSIT_IDLE_SCAN_MS), so its cursor never falls
        // a day behind while no app is open; the engine finds deposits for its own use from its observation.
        void this.watchDeposits(acc, acc.ctx.address as Address, DEPOSIT_IDLE_SCAN_MS)
        // Persist how far deposits were read, so a restart or a failed review does not rescan from activation.
        if (runner.engine.depositsAfter - BigInt(acc.depositsAfter) >= this.blocks.depositsSave) {
          acc.depositsAfter = runner.engine.depositsAfter.toString()
          this.store.save()
        }
        // otto/mamoru#389: the position history as well (a restart read it again from activation, 2-3.7M blocks on Base).
        if (runner.engine.historyThrough - savedThrough(acc) >= this.blocks.depositsSave) {
          acc.historyCursor = runner.engine.storedHistory()
          this.store.save()
        }
        this.syncEngineOps(acc, runner)
      })
      } catch (e) {
        // Nothing thrown by a tick may end the loop: the account would silently stop being reviewed.
        logErr(`[engine ${acc.accountKey}] tick error:`, e)
      } finally {
        runner.reviewing = false
        if (!runner.stopped) {
          const g = graceLeft(more, runner.followUps ?? 0, runner.grace ?? 0)
          runner.grace = g.grace
          const next = nextReview(g.more, runner.followUps ?? 0, this.rpcOverBudget(Date.now()), this.cfg.reviewMs)
          if (runner.floorRetryMs !== undefined) {
            next.ms = runner.floorRetryMs
            runner.floorRetryMs = undefined
          }
          this.setFollowUps(acc, runner, next.followUps)
          // otto/mamoru#502: this review left the next one something to do (the mint after a swap, a retry): a full one,
          // even when the follow-up count is spent or over the RPC budget.
          if (g.more) runner.wantFull = true
          runner.nextAt = Date.now() + next.ms
          runner.timer = setTimeout(() => scoped('review', tick), next.ms)
        }
      }
    }
    runner.nextAt = Date.now() + firstMs
    runner.timer = setTimeout(() => scoped('review', tick), firstMs)
    // otto/mamoru#534: the fleet tick (on) starts the review now; the timer it replaces is set again after the review.
    runner.kick = () => {
      if (runner.stopped || runner.reviewing) return
      if (runner.timer) clearTimeout(runner.timer)
      runner.nextAt = Date.now()
      runner.timer = setTimeout(() => scoped('review', tick), 0)
    }
    console.log(`[engine ${acc.accountKey}] loop started for ${acc.ctx.address} every ${this.cfg.reviewMs}ms${firstMs ? ` (first review in ${Math.round(firstMs / 1000)} s)` : ''}`)
  }

  /**
   * Over the hourly RPC budget, a review that can wait is skipped: its last review that reached a decision
   * started less than BUDGET_REVIEW_MS ago and the next review has nothing to finish. The only operation a
   * review picks up again is one left `included` (Engine.resumeIncluded, until `safe` reaches its block); every
   * other state is driven to its end inside the review that started it, or by the reconcile path, which the
   * budget does not touch. An operation can stay `included` without end (a `safe` head that does not move, an
   * event that cannot be read again), so it holds the brake off for BUDGET_RESUME_MS and no longer: after
   * that it is picked up at the braked pace. Reads are never moved to another provider; the operator does less.
   */
  private reviewBraked(runner: Pick<Runner, 'engine' | 'reviewedAt' | 'includedAt'>, now: number = Date.now()): boolean {
    // Kept whatever the budget says: how long the journal has had an operation left `included`.
    if (!runner.engine.journal.ops.some((o) => o.state === 'included')) runner.includedAt = undefined
    else if (runner.includedAt === undefined || now < runner.includedAt) runner.includedAt = now
    if (!this.rpcOverBudget(now)) return false
    if (runner.includedAt !== undefined && now - runner.includedAt < BUDGET_RESUME_MS) return false
    return runner.reviewedAt !== undefined && now >= runner.reviewedAt && now - runner.reviewedAt < BUDGET_REVIEW_MS
  }

  /**
   * otto/mamoru#502: the operator's reasons for a full review whatever the gate knows: an operation not settled, a
   * follow-up or a retry due, the restart floor not passed, money the last decision left waiting (some waits clear on
   * time alone), or a release asked from another chain (no log here says so).
   */
  private reviewOpen(acc: AccountState, runner: Runner): boolean {
    const j = runner.engine.journal
    if (j.live !== null || j.ops.some((o) => o.state === 'included')) return true
    if (runner.wantFull || (runner.followUps ?? 0) > 0 || runner.transientRetried || runner.floorPending || runner.floorAt !== undefined) return true
    if ((runner.waiting?.length ?? 0) > 0 || (runner.rangeHolds?.length ?? 0) > 0) return true
    return runner.engine.cfg.release !== undefined || !!acc.oneAuth?.remote
  }

  /** otto/mamoru#502: the tick of each pool now, in one Multicall3 of slot0 at the head; a read that failed is null. */
  private async readTicks(pools: readonly string[]): Promise<Map<string, number | null>> {
    const batch = new Batch(this.client, multicall3Of(this.cfg.registry))
    const reads = pools.map((a) => batch.add(contractRead(this.client, { address: a as Address, abi: uniswapV3PoolAbi, functionName: 'slot0' })))
    await batch.run()
    return new Map(pools.map((a, i) => {
      const s0 = reads[i]!.maybe()
      return [a, s0 ? Number(s0[1]) : null]
    }))
  }

  private budgetLoggedHour = -1
  /** Whether the keyed provider spent its hour; says so once per hour. */
  private rpcOverBudget(now: number): boolean {
    const budget = this.cfg.rpcBudget
    if (!budget?.over(now)) return false
    const hour = Math.floor(now / 3_600_000)
    if (hour !== this.budgetLoggedHour) {
      this.budgetLoggedHour = hour
      console.log(`[budget] keyed RPC provider over its hourly budget (${budget.cuPerHour} Alchemy CU or ${budget.creditsPerHour} QuickNode credits): reviews at most every ${BUDGET_REVIEW_MS / 60_000} min and armed Safes read at most once a minute until the hour ends; owner operations are not affected`)
    }
    return true
  }

  /** Every move of an engine operation is stored as it happens, and the next funding read goes to the chain. */
  private watchJournal(acc: AccountState, runner: Runner): void {
    runner.engine.journal.onMove = (op) => {
      this.fundingMoved(acc)
      this.syncEngineOps(acc, runner, op)
    }
  }

  /** funding reports `engine.placing` as followUps > 0: when that flips, an entry started or ended. */
  private setFollowUps(acc: AccountState, runner: Runner, followUps: number): void {
    if ((runner.followUps ?? 0) > 0 !== followUps > 0) this.fundingMoved(acc)
    runner.followUps = followUps
  }

  /**
   * otto/mamoru#184: every other account's positions, as its last decided review saw them, so depth sizing holds
   * Mamoru as a whole under the share limit of a pool, from `peerView`, which every account keeps across stops and
   * restarts (a lapsed session leaves its positions in the pool; a stop that withdrew them overcounts until the account
   * runs again, never undercounts). Null while an account that may hold positions (activated, with any admitted or
   * managed id or none recorded yet) has no view: the pool-wide share is unknown and no account gets share room until it is seen. That
   * fails closed for entries only, and is logged with the account that holds it up.
   */
  private peerPositionsOf(key: string): Pick<Observation, 'peerPositions' | 'peerEntering'> {
    const now = Date.now()
    const positions: PeerPositionObs[] = []
    const entering = new Set<RegistryName>()
    for (const acc of Object.values(this.store.state.accounts)) {
      if (acc.accountKey === key) continue
      const v = acc.peerView
      if (v?.entering) entering.add(v.entering as RegistryName)
      if (!v?.positions) {
        // Holds no Mamoru position: none admitted or managed, or never activated (the engine mints only after that).
        if (acc.admittedTokenIds && acc.admittedTokenIds.length === 0 && acc.managedTokenIds.length === 0) continue
        if (!acc.runs && !acc.ops.some((o) => o.kind === 'activate' && o.state === 'confirmed')) continue
        if (now - this.peerUnknownLoggedAt > 60_000) {
          this.peerUnknownLoggedAt = now
          console.log(`[depth] no share room for new entries: ${acc.accountKey} may hold positions and has not been observed yet (otto/mamoru#184)`)
        }
        return { peerPositions: null }
      }
      for (const p of v.positions) positions.push({ ...p, pool: p.pool as RegistryName | null, liquidity: BigInt(p.liquidity) })
    }
    return { peerPositions: positions, ...(entering.size ? { peerEntering: [...entering] } : {}) }
  }

  private peerUnknownLoggedAt = 0

  /** otto/mamoru#184: an entry into `pool` was just proposed; the others see the pool as taken from this same step on. */
  private markEntering(acc: AccountState, pool: RegistryName): void {
    acc.peerView = { positions: acc.peerView?.positions ?? null, entering: pool }
    this.store.save()
  }

  /**
   * otto/mamoru#184: what the other accounts' depth sizing counts of this one, from a decided review. Only positions
   * Mamoru opened or was handed to manage: an NFT anyone transfers into a Safe must not take share room from the other
   * accounts (an account from before the admitted record counts all of its own). An entry decided now is not in this
   * observation: its pool stays marked until a review sees it, i.e. one with no operation of the account still out.
   */
  private recordPeerView(acc: AccountState, obs: Observation, op: OpRecord | null): void {
    const ours = acc.admittedTokenIds ? new Set([...acc.admittedTokenIds, ...acc.managedTokenIds]) : null
    const positions = obs.positions.filter((p) => !ours || ours.has(p.tokenId.toString())).map((p) => ({ pool: p.pool, tickLower: p.tickLower, tickUpper: p.tickUpper, liquidity: p.liquidity.toString() }))
    const i = op?.intent
    const entering = i && (i.kind === 'enter_mint' || i.kind === 'increase_liquidity' || i.kind === 'rerange') ? i.pool : obs.slot ? (acc.peerView?.entering ?? null) : null
    const view = { positions, entering }
    if (JSON.stringify(view) === JSON.stringify(acc.peerView)) return
    acc.peerView = view
    this.store.save()
  }

  private stopLoop(key: string): void {
    const r = this.runners.get(key)
    if (!r) return
    r.stopped = true
    if (r.timer) clearTimeout(r.timer)
    this.runners.delete(key)
    this.reviewHeldSince.delete(key)
    this.enginePeers.delete(key)
    // otto/mamoru#8: a stopped (or about-to-restart, startLoop calls this first) account must not keep counting
    // towards gasReserveLowCount, nor hand its stale pre-stop balance to a restarted loop's first /metrics read.
    this.gasReserve.evict(key)
    this.cfg.fleetTick?.forget(key)
    this.reviewGate?.forget(key)
    console.log(`[engine ${key}] loop stopped`)
  }

  /**
   * otto/mamoru#530, #624: engine rows left `submitted` with no block for longer than ENGINE_OP_PENDING_MS, settled from what
   * the chain has at or below its final block (stranded.ts): at boot, every ENGINE_OP_PENDING_MS (tickStranded), and when the
   * owner of a holding account prepares a withdrawal or a Stop, as such a row holds it whole (hold-book.ts). One pass per
   * account at a time, shared, STRANDED_PAGES of search each. How far the search went, and what a first pass said, stay on the
   * row; the pass that finds the same again writes its outcome. One nothing shows is marked `outcome: 'unknown'` and keeps
   * its state. A row whose read fails is left as it was; the others of the pass are written.
   *
   * A row closed RECON_UNINCLUDABLE whose event shows up even so: it can only have reverted, but it took a nonce, so the
   * account's counters hold an op its book does not know, and nothing is bought until somebody clears that (HB-17). While the
   * book is in doubt its search goes on from where it was, and the landing found corrects the row. One the engine still
   * watches (Engine.watchReleased) is corrected by it as well (syncEngineOps).
   */
  settleStranded(acc: AccountState, at: number = Date.now()): Promise<number> {
    const key = acc.accountKey
    const running = this.settling.get(key)
    if (running) return running
    // Its own purpose, whoever asks: its history reads are capped, and a page over the cap waits (history-cap.ts).
    const pass = scoped('stranded', () => this.settlePass(acc, at)).finally(() => this.settling.delete(key))
    this.settling.set(key, pass)
    return pass
  }
  private readonly settling = new Map<string, Promise<number>>()
  /** Per account: when its last pass started. */
  private readonly settledAt = new Map<string, number>()
  /** Per row: the last pass that asked for it. */
  private readonly strandedAsked = new Map<string, number>()
  /** Per row: what it waits for, or why nothing shows what became of it, as last logged. */
  private readonly strandedWhy = new Map<string, string>()
  private strandedPass = 0

  private async settlePass(acc: AccountState, at: number): Promise<number> {
    this.settledAt.set(acc.accountKey, at)
    const pass = ++this.strandedPass
    const runner = this.runners.get(acc.accountKey)
    const live = runner ? `eng-${runner.epoch}-${runner.run}-` : null
    const carriedOf = (o: StoredOp) => acc.carried?.find((c) => c.storedId === o.opId)
    const askedOf = (o: StoredOp) => this.strandedAsked.get(`${acc.accountKey}|${o.opId}`) ?? 0
    const rows = acc.ops
      .filter((o) => (isStranded(o, at) || (acc.holdBook?.doubt !== undefined && isWrittenOff(o))) && !(live && o.opId.startsWith(live)))
      .sort((a, b) => askedOf(a) - askedOf(b))
      .slice(0, STRANDED_PER_PASS)
    if (!rows.length) return 0
    // The time of what is read, not of the pass: a search takes minutes, and its first read can.
    const began = Date.now()
    const both = (method: string, params: unknown[]) => this.client.request({ method: TWO_PROVIDERS_METHOD as never, params: [{ method, params }] as never }) as Promise<unknown[]>
    const view = await finalView(this.client, both, this.cfg.chainId)
    const pages = { left: STRANDED_PAGES }
    const clock = () => at + Date.now() - began
    const lane = sessionNonceKey(ENGINE_NONCE_LANE, address('SmartSession', this.cfg.registry))
    // Each Start moves historyFromBlock to its own block, past what the ones before it left unsettled. No op lands in block 0.
    const since = acc.ops.reduce((least, o) => (o.block && BigInt(o.block) < least ? BigInt(o.block) : least), BigInt(acc.historyFromBlock))
    const looks: { opId: string; read: string; mark: Stranded; verdict: Verdict }[] = []
    for (const stored of rows) {
      if (pages.left <= 0) break
      this.strandedAsked.set(`${acc.accountKey}|${stored.opId}`, pass)
      const row = { ...stored }
      const carried = carriedOf(row)
      const look = { opId: row.opId, read: provedFrom(row, carried), mark: { ...row.stranded }, verdict: 'waits' as Verdict }
      looks.push(look)
      try {
        look.verdict = await strandedVerdict({ client: this.client, both, registry: this.cfg.registry, chainId: this.cfg.chainId, view, account: acc.ctx.address as Address, since, lane, ops: [...acc.ops], row, carried, mark: look.mark, clock, pages })
      } catch (e) {
        logErr(`[engine ${acc.accountKey}] ${row.opId} stranded, not read from the chain: left as it is, asked again:`, e)
      }
    }
    // Written under the account's lock, each row only if all its proof was read from is still what is stored.
    return this.lock(acc.accountKey).run(async () => {
      let n = 0
      let saved = false
      for (const { opId, read, mark, verdict } of looks) {
        const row = acc.ops.find((o) => o.opId === opId)
        const carried = row && carriedOf(row)
        if (!row || provedFrom(row, carried) !== read) continue
        const since = row.updatedAt
        // Not a move: its time is kept (a fresh one would make it recent and set a restart floor).
        if (JSON.stringify(mark) !== JSON.stringify(row.stranded ?? {})) {
          row.stranded = mark
          saved = true
        }
        if (verdict === 'waits') continue
        const key = `${acc.accountKey}|${opId}`
        const once = (why: string) => {
          if (this.strandedWhy.get(key) !== why) console.log(`[engine ${acc.accountKey}] ${opId} stranded since ${since}, read up to block ${mark.to ?? 'none'}: ${why}: kept, asked again`)
          this.strandedWhy.set(key, why)
        }
        if ('waits' in verdict) {
          once(`it waits ${verdict.waits}`)
          continue
        }
        if ('unknown' in verdict) {
          if (row.state !== 'submitted') continue
          if (row.outcome !== 'unknown') {
            row.outcome = 'unknown'
            saved = true
          }
          once(verdict.unknown)
          continue
        }
        let why: string
        if ('over' in verdict) {
          why = verdict.why
          Object.assign(row, { state: 'failed', code: verdict.over, updatedAt: now() })
          // Nothing can land any more once its nonce is taken; else its search is kept (isWrittenOff).
          const { seen: _seen, ...searched } = mark
          if (verdict.over === 'RECON_UNINCLUDABLE') row.stranded = searched
          else delete row.stranded
        } else {
          const { success, block, txHash, nonce } = verdict.landed
          why = `its UserOperationEvent is in block ${block}`
          // What it used is replayed on a restart, as for one the engine finds late (syncEngineOps).
          Object.assign(row, { state: success ? 'confirmed' : 'failed', code: success ? 'EXEC_OK' : 'EXEC_INNER_REVERT', txHash, block: Number(block), nonce: laneSeq(nonce), lateIncluded: true, ...(success ? {} : { lateReverted: true as const }), ...(carried?.permissionId && carried.calls ? { permissionId: carried.permissionId, calls: carried.calls } : {}), updatedAt: now() })
          delete row.stranded
          const r = this.runners.get(acc.accountKey)
          if (r && block > r.engine.minObservationBlock) r.engine.minObservationBlock = block
        }
        delete row.outcome
        console.log(`[engine ${acc.accountKey}] ${opId} stranded since ${since}: settled ${row.state} ${row.code} (${why})`)
        n++
      }
      if (n || saved) this.store.save()
      return n
    })
  }

  /** otto/mamoru#624: every ENGINE_OP_PENDING_MS, the stranded rows of every account: a stopped one has no review to ask from. */
  tickStranded(at: number = Date.now()): void {
    if (this.cfg.shadow) return
    for (const acc of Object.values(this.store.state.accounts)) {
      if (at - (this.settledAt.get(acc.accountKey) ?? 0) < ENGINE_OP_PENDING_MS) continue
      void this.settleStranded(acc, at).catch((e) => logErr(`[engine ${acc.accountKey}] stranded ops not resolved, asked again in ${ENGINE_OP_PENDING_MS / 60_000} min:`, e))
    }
  }

  /**
   * otto/mamoru#624: whether this approval would put the account on a policy that holds a token while an engine op of it has
   * no outcome: that op would hold the whole account, its withdrawals too, and no age frees it (unsettledOps). A renewal of
   * the policy it runs puts it on nothing: without that approval it would be held all the same, and not run. A Start, a
   * migration and a change of strategy wait, whatever policy it had.
   */
  private strandedForHold(acc: AccountState, kind: OwnerKind, p: Pick<Prepared, 'grants'>): boolean {
    const to = p.grants?.[0]?.grant.policyId
    return this.holds(to) && !(kind === 'renew' && to === acc.policyId) && acc.ops.some((o) => isStranded(o, Date.now()))
  }

  /**
   * otto/mamoru#624: before a withdrawal or a full Stop of a holding account is prepared, whatever the chain can say of its
   * stranded rows by now, sooner than the next tick. Outside the account lock, which the pass writes under. No answer in
   * time: the plan refuses as it does, and the pass goes on for the next try.
   */
  private ownerSettleMs = OWNER_SETTLE_MS
  private async settleForOwner(key: string): Promise<void> {
    try {
      const acc = this.store.state.accounts[key]
      if (acc && !this.cfg.shadow && this.enginePolicyOf(acc).hold) await withTimeout(this.settleStranded(acc), this.ownerSettleMs)
    } catch (e) {
      logErr(`[owner] ${key} stranded ops not resolved before the plan:`, e)
    }
  }

  /** Journal ops that reached the chain path, as OpViews (discarded ones stay in the engine log only). */
  private syncEngineOps(acc: AccountState, runner: Runner, moved?: OpRecord): void {
    let changed = false
    // An op carried from an earlier engine that landed late: its stored row says so, with what it used (replayed).
    if (moved?.storedId && moved.lateIncluded && moved.included && !runner.engine.journal.ops.includes(moved)) {
      const row = acc.ops.find((x) => x.opId === moved.storedId)
      if (row && !row.lateIncluded) {
        // An op carried while still in flight (not settled failed first) is simply settled: confirmed or reverted.
        const inFlight = row.state === 'submitted'
        Object.assign(row, { lateIncluded: true, ...(moved.included.success ? {} : { lateReverted: true as const }), txHash: moved.included.txHash, block: Number(moved.included.blockNumber), ...(moved.nonce !== undefined ? { nonce: laneSeq(moved.nonce) } : {}), ...(moved.userOpHash ? { userOpHash: moved.userOpHash } : {}), updatedAt: now(), ...(inFlight ? { state: moved.included.success ? 'confirmed' : 'failed', code: moved.included.success ? 'EXEC_OK' : 'EXEC_INNER_REVERT' } : {}), ...(moved.permissionId && moved.calls ? { permissionId: moved.permissionId, calls: moved.calls } : {}) })
        changed = true
      }
    }
    // otto/mamoru#530: a carried op the engine stopped watching without a landing (Engine.watchReleased: its nonce spent at
    // `safe` by another userOp, no event of its own): it can never land. Its row, still in flight, is settled failed;
    // before this it stayed `submitted` for ever. (A journal op, or one still carried, is not such a drop.)
    if (moved?.storedId && !moved.lateIncluded && !runner.engine.journal.ops.includes(moved) && !runner.engine.carried().includes(moved)) {
      const row = acc.ops.find((x) => x.opId === moved.storedId)
      if (row && row.state === 'submitted' && row.block === undefined) {
        Object.assign(row, { state: 'failed', code: 'RECON_NONCE_CONSUMED_BY_OTHER', updatedAt: now() })
        console.log(`[engine ${acc.accountKey}] ${row.opId} settled failed RECON_NONCE_CONSUMED_BY_OTHER: its nonce was spent by another userOp`)
        changed = true
      }
    }
    const savingsBooked = this.savingsBooked(acc)
    for (const o of runner.engine.journal.ops) {
      const state = ENGINE_STATE[o.state]
      if (!state) continue
      const own = `eng-${runner.epoch}-${runner.run}-${o.opId}-${o.kind}`
      const opId = runner.alias.get(own) ?? own
      const view: StoredOp = {
        opId,
        kind: engineKind(o.kind),
        state,
        code: o.stateCode,
        txHash: o.included?.txHash,
        block: o.included ? Number(o.included.blockNumber) : undefined,
        ...(o.userOpHash ? { userOpHash: o.userOpHash } : {}),
        updatedAt: now(),
        ...opIntentView(o.intent),
        ...opStepView(o),
        ...(o.kind === 'enter_swap' && o.quote ? { quotedIn: o.quote.amountIn.toString() } : {}),
        ...((o.state === 'confirmed' || o.lateIncluded) && o.permissionId && o.calls ? { permissionId: o.permissionId, calls: o.calls } : {}),
        ...(o.lateIncluded ? { lateIncluded: true, ...(o.included?.success === false ? { lateReverted: true as const } : {}) } : {}),
        ...(o.intent.kind === 'rerange' ? { rerange: true as const } : {}),
        // otto/mamoru#413: what the savings books count (savings.ts), only for an account whose policy keeps savings.
        ...(savingsBooked && (o.intent.kind === 'harvest' || (o.intent.kind === 'enter_swap' && o.intent.harvestSale)) ? { savingsIn: true as const } : {}),
        ...(o.intent.kind === 'vault_deposit' && o.intent.savings ? { savings: true as const } : {}),
        // otto/mamoru#618: what the hold book counts, and what it knows the account's nonces by (hold-book.ts).
        ...((o.intent.kind === 'enter_swap' || o.intent.kind === 'vault_redeem') && o.intent.hold ? { hold: true as const } : {}),
        ...(o.nonce !== undefined ? { nonce: laneSeq(o.nonce) } : {}),
        ...(o.nonceKey !== undefined ? { nonceKey: o.nonceKey.toString() } : {}),
        ...(o.prepareBlock !== undefined ? { prepareBlock: o.prepareBlock.toString() } : {}),
      }
      // #218 (Sol r1): the confirmation may reach `onReranged` before this row exists; the engine's own list has the time.
      if (view.rerange && state === 'confirmed' && o.included) {
        const r = runner.engine.reranges.find((x) => x.block === o.included!.blockNumber && x.pool === view.pool)
        if (r) view.rerangeAt = r.at.toString()
      }
      // #219: a mint's tokenId lands after the move to confirmed (afterConfirmed): it re-syncs the row when it does.
      const sig = `${view.state}|${view.code}|${view.txHash ?? ''}|${o.mintedTokenId ?? ''}`
      if (runner.seen.get(own) === sig) continue
      runner.seen.set(own, sig)
      const existing = acc.ops.find((x) => x.opId === opId)
      if (existing) {
        // #218: the timestamp is stored by `onReranged`; a later sync of the same row must not drop it.
        Object.assign(existing, view)
      } else {
        // An identical failure right after the last one (same kind and code, nothing in between) bumps its count instead of a new row.
        const last = acc.ops.at(-1)
        if (view.state === 'failed' && last && last.opId.startsWith('eng-') && last.state === 'failed' && last.kind === view.kind && last.code === view.code) {
          runner.alias.set(own, last.opId)
          Object.assign(last, { updatedAt: view.updatedAt, count: (last.count ?? 1) + 1, ...(o.included && view.nonce !== undefined ? { nonces: [...(last.nonces ?? []), view.nonce] } : {}) })
        } else {
          // otto/mamoru#617 (ST-15): only when the engine decided on that choice's weights, not on what it ran before them.
          const choice = runner.choice && decidesOn(runner.engine.cfg.policy, runner.choice.strategy) ? runner.choice : null
          acc.ops.push({ ...view, ...(this.inScope(acc, 'yield_fee') ? { feeScoped: true as const } : {}), ...(choice ? { choice } : {}) })
        }
      }
      changed = true
    }
    // What a later engine must keep watching, each op named by its stored row.
    const carried = runner.engine.carried().map((o) => {
      if (!o.storedId) {
        const own = `eng-${runner.epoch}-${runner.run}-${o.opId}-${o.kind}`
        o.storedId = runner.alias.get(own) ?? own
      }
      return o
    })
    if (carriedKey(carried) !== carriedKey(acc.carried)) {
      acc.carried = carried.length ? carried.map((o) => ({ ...o })) : undefined
      changed = true
    }
    if (changed) this.store.save()
  }
}

/** otto/mamoru#530, #624: an engine row signed longer than ENGINE_OP_PENDING_MS ago with no outcome. An unreadable time is a long time ago. */
function isStranded(o: StoredOp, at: number): boolean {
  return o.opId.startsWith('eng-') && o.state === 'submitted' && o.block === undefined && at - (Date.parse(o.updatedAt) || 0) >= ENGINE_OP_PENDING_MS
}

/** One closed by its search (settleStranded) with no landing found. */
function isWrittenOff(o: StoredOp): boolean {
  return o.opId.startsWith('eng-') && o.code === 'RECON_UNINCLUDABLE' && o.block === undefined && o.stranded !== undefined
}

/** Everything stored that a verdict of stranded.ts is read from: a row where any of it changed meanwhile is not written. */
function provedFrom(o: StoredOp, carried: OpRecord | undefined): string {
  const signed = carried && [carried.userOpHash, carried.nonce, carried.prepareBlock, carried.expiresAt, carried.permissionId, carried.calls]
  return JSON.stringify([o.state, o.code, o.block, o.updatedAt, o.userOpHash, o.nonce, o.nonceKey, o.prepareBlock, o.nonces, o.step, o.tokenId, o.stranded, signed], (_, v) => (typeof v === 'bigint' ? `${v}n` : v))
}

/**
 * What of the carried ops is saved: a change of it saves them. otto/mamoru#564 (review of #556 round 2): includes the
 * re-quote pin, so a pin settled since the last save is saved and a restart never brings it back.
 */
export function carriedKey(ops: readonly OpRecord[] | undefined): string {
  return (ops ?? []).map((o) => `${o.storedId}|${o.state}|${o.nonce}|${o.requotePending === true ? 'pin' : ''}`).join(',')
}

/** GET /ops: failed engine ops with the same kind and code collapse into the newest one, with the summed count. */
export function collapseFailed(ops: StoredOp[]): OpView[] {
  const newest = new Map<string, number>()
  const counts = new Map<string, number>()
  const keyOf = (o: StoredOp) => (o.opId.startsWith('eng-') && o.state === 'failed' ? `${o.kind}|${o.code ?? ''}` : null)
  ops.forEach((o, i) => {
    const k = keyOf(o)
    if (!k) return
    newest.set(k, i)
    counts.set(k, (counts.get(k) ?? 0) + (o.count ?? 1))
  })
  const out: OpView[] = []
  ops.forEach((o, i) => {
    const k = keyOf(o)
    const { permissionId: _p, calls: _c, ownerGrants: _g, revokes: _r, safeTxHash: _h, safeNonce: _n, sentAt: _s, broadcastAt: _b, lastBroadcastAt: _lb, holdOut: _ho, holdFrom: _hf, nonce: _en, nonceKey: _enk, prepareBlock: _epb, nonces: _ens, nonceSpent: _ns, pastAt: _pa, stranded: _sr, ...view } = o
    if (!k) return void out.push(view)
    if (newest.get(k) !== i) return
    const n = counts.get(k)!
    out.push(n > 1 ? { ...view, count: n } as OpView : view)
  })
  return out
}

/** Start refused: the Safe holds more USDC than the per-account cap. The message carries the amounts for the SPA. */
function depositOverCap(usdc: bigint, cap: bigint, across = false): HttpError {
  return new HttpError(409, 'DEPOSIT_OVER_CAP', `this account holds ${fmtUsdc(usdc)} USDC${across ? ' across its networks' : ''}, over the ${fmtUsdc(cap)} USDC cap; withdraw at least ${fmtUsdcUp(usdc - cap)} USDC to start`)
}

/** otto/mamoru#212: the renewal line that names a cap change, or nothing when the cap is the one signed before. */
function capChange(signed: bigint, cap: bigint): string[] {
  return signed === cap ? [] : [`Your cap changes from ${fmtUsdc(signed)} to ${fmtUsdc(cap)} USDC: the limits above are sized for the new one`]
}

/** otto/mamoru#212: Start refused because the account's other chains could not be read (fail closed). */
function capCheckUnavailable(): HttpError {
  return new HttpError(503, 'CAP_CHECK_UNAVAILABLE', 'your balance on the other networks could not be read just now: nothing was changed, try again in a minute')
}

function belowDeployMinimum(usdc: bigint, chain = 'Base'): HttpError {
  return new HttpError(409, 'BELOW_DEPLOY_MINIMUM', `this account holds ${fmtUsdc(usdc)} USDC; Mamoru creates the account on ${chain} from ${fmtUsdc(MIN_DEPLOY_USDC)} USDC`)
}

const COLLECT_SELECTOR = toFunctionSelector('collect((uint256,address,uint128,uint128))')

function revertReason(e: unknown): string {
  const data = revertData(e)
  if (data && data.startsWith('0x08c379a0')) {
    try {
      return String(decodeErrorResult({ abi: [{ type: 'error', name: 'Error', inputs: [{ type: 'string' }] }], data }).args[0])
    } catch {}
  }
  return data ?? (e as Error).message.split('\n')[0] ?? 'reverted'
}

/** The non-secret shape of a submitted assertion, for the log. Fields that do not decode count as empty. */
function bodyShape(body: OwnerSignature): unknown {
  const bytes = (v: unknown) => {
    try {
      return typeof v === 'string' ? fromB64url(v) : new Uint8Array()
    } catch {
      return new Uint8Array()
    }
  }
  return assertionShape({ authenticatorData: bytes(body?.authenticatorData), clientDataJSON: bytes(body?.clientDataJSON), signature: bytes(body?.signature) })
}

type Outcome = { outcome: 'ok' } | { outcome: 'revert' | 'unavailable'; why: string }
/** `unproven`: one provider says the chain would accept it, which is not proof (otto/mamoru#140 part2 #5). */
type Proof = Outcome | { outcome: 'unproven'; why: string }

/** Whether execTransaction's return data is ABI `true`. */
function execReturnsTrue(data: Hex | undefined): boolean {
  try {
    return !!data && decodeFunctionResult({ abi: safeAbi, functionName: 'execTransaction', data }) === true
  } catch {
    return false
  }
}

/** True when the node executed the call and it reverted; false for transport, rate-limit and unsupported-method errors. */
function isRevert(e: unknown): boolean {
  if (revertData(e) !== undefined) return true
  let cur = e as { message?: string; details?: string; code?: number; cause?: unknown } | undefined
  for (let i = 0; i < 8 && cur; i++) {
    if (cur.code === 3 || /execution reverted|\bGS\d{3}\b/i.test(`${cur.message ?? ''} ${cur.details ?? ''}`)) return true
    cur = cur.cause as typeof cur
  }
  return false
}

export { idleTokens }

/** True when the node refused a relayer transaction for lack of ETH (geth: `insufficient funds for gas * price + value`). */
function relayerShort(e: unknown): boolean {
  let cur = e as { message?: string; details?: string; cause?: unknown } | undefined
  for (let i = 0; i < 8 && cur; i++) {
    if (/insufficient funds for gas/i.test(`${cur.message ?? ''} ${cur.details ?? ''}`)) return true
    cur = cur.cause as typeof cur
  }
  return false
}

/** Op ids restart at own-1 in every account: what is remembered about an op in memory is keyed by both. */
function opKey(acc: AccountState, op: { opId: string }): string {
  return `${acc.accountKey}:${op.opId}`
}

/** When an armed activation that failed `tries` times may be tried again. */
function retryAt(tries: number, execSent = false): number {
  if (tries >= ARM_MAX_TRIES) return Date.now() + ARM_PARKED_MS
  // A copy handed to a provider may be pending whatever the answer was: it gets the full wait to land before another
  // is sent (90 Base blocks). Left over: a copy pending longer than that which no node reports; the second then
  // fails at the Safe for its gas, and settleRetried still records the account from the first.
  if (execSent) return Date.now() + ARM_RETRY_MAX_MS
  return Date.now() + Math.min(ARM_RETRY_MAX_MS, ARM_RETRY_MS * 2 ** Math.max(0, tries - 1))
}

/**
 * True when a refusal may be about a copy of the transaction a node already holds or mined: the transport retries a
 * send whose reply was lost, and the second answer is then "already known" or a nonce error. Such an op is not sent
 * again; it fails as an unknown receipt and reconcileOwner settles it from the chain.
 */
function maybeBroadcast(e: unknown): boolean {
  let cur = e as { message?: string; details?: string; cause?: unknown } | undefined
  for (let i = 0; i < 8 && cur; i++) {
    if (/already known|known transaction|already imported|nonce too low|nonce provided|replacement transaction|already exists/i.test(`${cur.message ?? ''} ${cur.details ?? ''}`)) return true
    cur = cur.cause as typeof cur
  }
  return false
}

/**
 * True when a provider answered a send with a JSON-RPC error: the node looked at the transaction and did not take it,
 * so nothing was broadcast. A timeout or a transport failure carries no such code and says nothing either way, and
 * neither does -32603 (internal error): the operator's own proxy answers it when a provider took a request and the
 * reply was lost.
 */
function providerRefused(e: unknown): boolean {
  let cur = e as { code?: unknown; name?: string; cause?: unknown } | undefined
  for (let i = 0; i < 8 && cur; i++) {
    if (cur.code === -32603) return false
    if (typeof cur.code === 'number' && cur.code < 0 && cur.name !== 'TimeoutError' && cur.name !== 'HttpRequestError') return true
    cur = cur.cause as typeof cur
  }
  return false
}

type Probe = { to: Address; data: Hex; decode: (ret: Hex) => bigint }

/** Spec 020 HB-14: the account has one operation at a time under a policy that holds a token. */
function operationSettling(): HttpError {
  return new HttpError(409, 'OWNER_OP_SETTLING', 'another operation of this account is still being settled from the chain: try again in a minute')
}

/** Spec 020 HB-14: Mamoru bought or sold, or counted a deposit, since this was prepared. */
function holdStale(): HttpError {
  return new HttpError(409, 'HOLD_STALE', 'the account changed since this was prepared: prepare it again')
}

/** otto/mamoru#155: the owner's accepted quote is no longer on file or the price moved past it; nothing was sent. */
function divergenceStale(): HttpError {
  return new HttpError(409, 'PRICE_DIVERGENCE_STALE', 'the price moved since you accepted it: nothing was sent, review the new numbers')
}

/** A swap back to USDC with the quote its minimum was taken from (otto/mamoru#155). */
type QuotedSwap = SwapBack & { quoted: bigint }

const multicall3Abi = parseAbi(['function getEthBalance(address addr) view returns (uint256 balance)'])

/** A read of the recipient's balance of `asset`, run before and after the batch in the same simulation. */
function balanceProbe(asset: WithdrawAsset, holder: Address, registry: Registry): Probe {
  if (asset === 'ETH') {
    return { to: address('Multicall3', registry), data: encodeFunctionData({ abi: multicall3Abi, functionName: 'getEthBalance', args: [holder] }), decode: (d) => decodeFunctionResult({ abi: multicall3Abi, functionName: 'getEthBalance', data: d }) }
  }
  return { to: address(RECEIVE_ROUTES[asset as ReceiveAsset]?.tokenOut ?? asset, registry), data: encodeFunctionData({ abi: erc20Abi, functionName: 'balanceOf', args: [holder] }), decode: (d) => decodeFunctionResult({ abi: erc20Abi, functionName: 'balanceOf', data: d }) }
}

/** Registered pools a withdraw may route through, best quote wins. */
type ReceiveAsset = Exclude<WithdrawAsset, 'USDC'>
/**
 * Registered pools a withdraw may route through, best quote wins. `tokenOut` is the registry token read for
 * decimals and the recipient balance probe, `receive` the swap output handed to the batch (ETH unwraps WETH).
 * JPYC slot: official JPYC is not on Base (the "JPYC" at 0xaf94…2fb3 on Base is unofficial and never used),
 * so the yen payout is Dephaser JPYT, USDC-collateralized at an oracle USD/JPY rate.
 */
const RECEIVE_ROUTES: Record<ReceiveAsset, { tokenOut: string; receive: LiveReceive['asset']; pools: string[] }> = {
  EURC: { tokenOut: 'EURC', receive: 'EURC', pools: ['pool:EURC/USDC/500'] },
  ETH: { tokenOut: 'WETH', receive: 'ETH', pools: ['pool:WETH/USDC/500', 'pool:WETH/USDC/3000'] },
  JPYC: { tokenOut: 'JPYT', receive: 'JPYT', pools: ['pool:USDC/JPYT/3000'] },
}

/** Display label where it differs from the enum value. */
const ASSET_LABEL: Partial<Record<WithdrawAsset, string>> = { JPYC: 'JPY (JPYT)' }

/** Hard per-payout ceiling in USDC base units: JPYT is unregulated and its pool is thin (~$6.5k). */
export const PAYOUT_CAP_USDC: Partial<Record<WithdrawAsset, bigint>> = { JPYC: 25_000_000n }

/** `reason` on an available asset is a caption the app shows under it. */
export const WITHDRAW_ASSETS: { asset: WithdrawAsset; available: boolean; reason?: string }[] = [
  { asset: 'USDC', available: true },
  { asset: 'EURC', available: true },
  { asset: 'ETH', available: true },
  { asset: 'JPYC', available: true, reason: 'Dephaser JPYT, backed by USDC. Not a regulated issuer.' },
]

/** Raw units rounded down for a minimum: 2 decimals for 6-decimal stablecoins, 6 for ETH. */
function fmtUnits(v: bigint, decimals: number): string {
  const s = v.toString().padStart(decimals + 1, '0')
  const frac = s.slice(-decimals).slice(0, decimals > 6 ? 6 : 2).replace(/0+$/, '')
  return frac ? `${s.slice(0, -decimals)}.${frac}` : s.slice(0, -decimals)
}

/** otto/mamoru#389: how far the saved position history goes; -1 when there is none or it cannot be read (then it is replaced). */
function savedThrough(acc: AccountState): bigint {
  try {
    return acc.historyCursor ? BigInt(acc.historyCursor.through) : -1n
  } catch {
    return -1n
  }
}

function fmtUsdc(v: bigint): string {
  const s = v.toString().padStart(7, '0')
  return `${s.slice(0, -6)}.${s.slice(-6, -4)}`
}

/** Every decimal that is there, none that is not: an amount the owner signs to spend, shown exactly. */
function fmtUnitsExact(v: bigint, decimals: number): string {
  const s = v.toString().padStart(decimals + 1, '0')
  const frac = s.slice(-decimals).replace(/0+$/, '')
  return frac ? `${s.slice(0, -decimals)}.${frac}` : s.slice(0, -decimals)
}

/** Cents rounded up: an amount the owner must reach is never understated. */
function fmtUsdcUp(v: bigint): string {
  return fmtUsdc(((v + 9_999n) / 10_000n) * 10_000n)
}
