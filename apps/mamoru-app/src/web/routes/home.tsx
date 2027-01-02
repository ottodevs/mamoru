import type { ApyView, FundingView, PoolsResponse, WorkedView, Hex0x, MoneyInFlight, OpView, OverCap, PriceDivergenceWarning, StrategyChoiceView, TransferPlan, WithdrawAsset, WithdrawTier } from '@mamoru/domain'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Fragment, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, type FormEvent, type ReactNode, useSyncExternalStore } from 'react'
import { ApiRequestError, useApi } from '../api/client.ts'
import { depositArrived, engineStepMoved, FUNDING_IDLE_MS, fundingInterval, queryKeys, readNow, useApy, useEthereumSibling, useFreshFunding, useFunding, useOps, useOtherChains, useStrategy, useBridgeOut, usePools, useSession, usePrefetchStats, useStats, useVsIdle, useVsIdleShown, useWithdrawAssets, useYieldLedger } from '../api/queries.ts'
import { AssetPicker } from '../components/asset-picker.tsx'
import { PriceDivergenceNotice } from '../components/price-divergence-notice.tsx'
import { WithdrawReview } from '../components/withdraw-review.tsx'
import { openSecurityPanel, recoveryOffered, SecurityNotice, useAccountSecurity } from '../components/account-security.tsx'
import { type CancelledRequest, RecoveryNotice, recoveryBand, toldBy, useRecoveryRequests } from '../components/recovery-notice.tsx'
import { maxOptions, pickTier, savingsMax, savingsShortMessage, tierCopy, withdrawRequest, withdrawTiersFor } from '../lib/withdraw-tiers.ts'
import { TokenMark } from '../components/token-mark.tsx'
import { PositionSheet, venueLine, type PositionInfo } from '../components/position-sheet.tsx'
import { Modal } from '../components/ui.tsx'
import { InfoTip } from '../components/info-tip.tsx'
import { AreaChart, dayLabel } from '../components/charts.tsx'
import { TopNav } from '../components/nav.tsx'
import { EngineLine, historyDot, readHistorySeen, TabHead, tabCopy, TabSkeleton, writeHistorySeen, type Tab } from '../components/tabs.tsx'
import { StatsContent, statsDrawnBefore } from './stats.tsx'
import { SiteFooter } from '../components/site-footer.tsx'
import type { VsIdleView } from '../api/client.ts'
import { TopActions, TopRow } from '../components/top-row.tsx'
import { ReportAction } from '../components/report-dialog.tsx'
import { downloadText } from '../lib/download.ts'
import { useDestination } from '../lib/ens.ts'
import { decimalsOf, formatUnits, shortHex } from '../lib/format.ts'
import { belowMinimumOf, cbbtcPrice, ceilCents, DUST_USDC, humanMessage, MIN_ENTRY_USDC, moneyTotal, overCapOf, wholeMoney, split, usd, usdExactInput, usdInput, usdPlain, type Holding, type Split } from '../lib/money.ts'
import { arrivedAfter, askedFor, behind, goingOut, heardOf, isGuess, isRow, isSent, lastClear, leftAfter, less, lessIdle, outs, owedTo, rowKey, signedNow, splitLess, stillComing, stillIn, stillToSay, vsIdleLess, withSent, type Heard, type Reading, type Signed } from '../lib/at-once.ts'
import { clearOf, fromKept, keepAccount, keptShown, SAY_AGE_MS, setClear } from '../lib/kept.ts'
import { useLastLook, type HeadActions } from '../lib/last-look.ts'
import { inHistory, isMove, isOver, lostCopy, lostLine, lostSends, overtaken, useLostLines, useLostSearch, useLostSends, useOnTheWay, useSaid, type LostSend, type MoveKind } from '../lib/lost-answer.ts'
import { closedNotices, elsewhereId, failuresInOrder, homeLine, homeNotice, lineCopy, onItsWay, OVER, ownersFirst } from '../lib/notices.ts'
import { activationLive, everStarted, failedLine, needsRetry, stoppedBy, STRATEGY_FAILED, toDoAgain, underWay, waitsForMoney, withdrawalLine } from '../lib/ops.ts'
import { BUCKET_LABEL, HISTORY_BUCKETS, historyRows, lastLines, type HistoryBucket, type HistoryRow } from '../lib/history.ts'
import { detailHead, EntryDetail, Sheet } from '../components/activity-detail.tsx'
import { ActionPlan } from '../components/action-plan.tsx'
import { useMaskText } from '../lib/mask.ts'
import { activePlan, recentMovePool, type Plan } from '../lib/plan.ts'
import { parseUsdc, useOwnerAction } from '../lib/owner-flow.ts'
import { bridgeStuck, chainLabel, pairLabel, poolAddress, poolTokens, positionAmounts, progressLine, vaultAddress } from '../lib/positions.ts'
import { activateLine, signatureCopy } from '../lib/signature.ts'
import { SignBanner, signBannerCopy, type BannerPos } from '../components/sign-banner.tsx'
import { StrategiesNotice, StrategyRow } from '../components/strategies-notice.tsx'
import { strategiesCopy, type StageFrom, type StrategyId } from '../lib/strategies.ts'
import { canChoose, strategyNow } from '../lib/strategy-choice.ts'
import { chosenSince, pendingApproval, sentNow, stoppedFirst, undecided, useSettle, type Pending, type Sent } from '../lib/strategy-sent.ts'
import { lazyPreload, whenIdle } from '../lib/lazy.tsx'
import { DAY_S, idleReason, monthlyRate, MONTH_S, positionRates, sourceName, unratedLabels, workedRate, type AccountRate, type PositionRate } from '../lib/rates.ts'
import { acceptancePayload, detectLocale, transferConfirmDisabled, waitLabel, withdrawAnywayLabel, type Locale } from '../lib/price-divergence.ts'
import { clockTime, localTime } from '../lib/time.ts'
import { BASE_SLEEVE, explorerAddress, explorerTx, knownChain, sleeveChain, useChain } from '../lib/chain.tsx'
import { JPYT_CAPTION, receiveLine, withdrawOptions } from '../lib/withdraw-assets.ts'
import { DepositDetails, hasMoney } from './add-money.tsx'
import type { Landed } from '../components/connect-wallet.tsx'
import { askLabel, BRIDGE_CHAIN_ID, elsewhereCopy, elsewhereNow, ElsewhereRow, ElsewhereSheet, fundsElsewhere, goneFrom, moveUnderway, startsFromEthereum } from '../components/other-chain-notice.tsx'
import { DepositFirst, depositFirstCopy, EmptyPointer } from '../components/deposit-first.tsx'
import { emptyAccount, nothingToWithdraw, opOnItsWay, type EmptyAccount } from '../lib/empty-account.ts'
import { useDayLabel, useExampleFrame } from '../lib/example-frame.ts'
import { ExampleAccount, exampleCopy, ExampleNotice } from '../components/example-account.tsx'
import { OneApprovalStart } from '../components/one-approval.tsx'
import { halfWay, useOneApproval, type OneApproval } from '../lib/one-approval.ts'
import { Fig, LiveSync, MaskText, PullToRefresh, reducedMotion, RollPct, RollUsd, useArrival } from '../components/motion.tsx'
import { useThrottledRefresh } from '../lib/refresh-throttle.ts'
import { isMultichainTarget, monadCopy, MonadConsentDialog, splitRows } from '../components/monad-consent.tsx'
import { LeaveMonadCard } from '../components/leave-monad.tsx'
import { leaveSteps } from '../lib/leave-monad.ts'
import { isVaultTarget } from '../lib/policies.ts'
import { ApprovalBody, ApprovalDialog } from '../components/approval-dialog.tsx'
import { betweenLine, moneyCopy, StuckNote, totalScopeNote, travelling, unreadChains } from '../components/money-map.tsx'
import { TransferRow } from '../components/transfer-row.tsx'

/** otto/mamoru#617: the stage of the strategies, in a chunk of its own: most visits never open it. */
const StrategyFlow = lazyPreload(() => import('../components/strategy-flow.tsx').then((m) => m.StrategyFlow))

export const homeCopy = {
  total: 'Total value',
  totalTip: 'Everything your account holds on Base and Monad: positions, vault, uncollected fees and money not placed yet.',
  // otto/mamoru#208: the live read failed (the operator unreachable, incident #205); the last snapshot stands in.
  pastReading: (ago: string) => `Last reading ${ago} ago`,
  /** otto/mamoru#633: the vs USDC figures are the last good read, the latest one failed. */
  vsIdleOld: (ago: string) => `vs USDC: last read ${ago} ago`,
  // otto/mamoru#238: the operator does not answer, so the Worker read the account on-chain. Nothing about the engine is known.
  // otto/mamoru#692: said beside the total, as it is about the total. That Mamoru does not answer is the line under the title.
  chainListed: (ago: string) => `Your money stays in your account. Positions are from ${ago} ago, without fees not yet settled.`,
  chainUnknown: 'Your money stays in your account. Positions could not be read, so this total may be short.',
  noBalance: 'Could not load your balance. Your money stays in your account.',
  noPositions: 'Your money stays in your account. Positions could not be read.',
  /** In a sheet, which covers that line. */
  noReading: 'Could not load your balance. Your money stays in your account. Retrying.',
  // otto/mamoru#682: in the sheet of a withdrawal that was opened before this visit had read the account.
  readingBalance: 'Reading your balance',
  withdrawalsPaused: 'Withdrawals are paused until Mamoru answers. Retrying.',
  // otto/mamoru#198: two rates under the balance, figure over "APY · what"; sources behind (i). The names stay
  // for screen readers and the per-position table.
  monthly: 'Monthly rate',
  current: 'Current rate',
  earnedSoFar: 'Total earned',
  earnedTip: 'Fees and vault yield your account has earned since it started, every token valued in US dollars.',
  since: (day: string) => `since ${day}`,
  monthlyWhat: '30-day avg',
  // Rowan's label, literal (otto/mamoru#198, 23-oct). Rowan, 2 Nov: the figure is the last 24 h of the capital that worked.
  currentWhat: '24h avg',
  sources: 'Rate sources',
  // otto/mamoru#343: shown while the window has no samples of the Monad sleeve (its operator's snapshot loop off, or no money there yet).
  baseOnly: { both: 'Both figures cover the money working on Base. Money working on Monad is not counted yet.', month: 'The 30-day figure covers the money working on Base. Money working on Monad is not counted yet.', day: 'The 24h figure covers the money working on Base. Money working on Monad is not counted yet.' },
  monthlySource: 'Monthly',
  currentSource: '24h avg',
  planPools: 'plan pools, nothing placed yet',
  na: 'n/a',
  // otto/mamoru#363: the figure covers the pools that have a rate; this names the ones left out.
  excludes: (pools: string, pct?: number) => `excludes ${pools}${pct ? `, ${pct}% of capital` : ''} (no rate yet)`,
  poolsWithRate: (covered: number, of: number) => `${covered} of ${of} pools with a rate`,
  gap: {
    loading: 'loading',
    'no-read': 'no live read',
    'no-positions': 'no position earning now',
    'no-data': 'no rate from the source today',
    'no-value': 'a position has no USDC value yet',
  } as Record<NonNullable<AccountRate['gap']>, string>,
  earnedGap: 'not measured yet',
  add: 'Add capital',
  withdraw: 'Withdraw',
  nothingTitle: 'Nothing to withdraw yet.',
  nothingBody: 'Your account has no money in it. Add capital and it shows here once it lands.',
  stop: 'Stop allocation',
  startAllocation: 'Start allocation',
  // otto/mamoru#510: a stopped account, on every tab, next to its restart.
  stoppedNote: 'Mamoru is stopped. Your money stays in your account.',
  // otto/mamoru#682: from the moment it is approved.
  starting: 'Mamoru is starting.',
  startsWhen: 'Mamoru starts when your USDC arrives.',
  stopping: 'Mamoru is stopping.',
  /** Beside Max, for the seconds in which it is not known whether the last withdrawal is in the figures. */
  maxBack: 'Max is back once your last withdrawal is through.',
  /** The same, in each of the two Max. */
  eachBack: 'Back once your last withdrawal is through',
  startBody: 'Mamoru puts your idle USDC back to work in Uniswap v3 USDC/cbBTC. You approve with your passkey.',
  retry: 'Approve again',
  start: 'Start',
  working: 'Working capital',
  idle: 'Idle capital',
  show: 'Show',
  hide: 'Hide',
  // otto/mamoru#469: the kicker of a transfer between networks inside Working capital.
  moving: 'Moving',
  colPosition: 'Position',
  colAmount: 'Amount',
  colShare: 'Share',
  colApr: 'APR · 30d',
  // otto/mamoru#486 (v32): the APR column's head is a switch between the 30-day average and the last 24 h.
  // otto/mamoru#517 (1, Rowan 3 Dec): the head says only 30D · 24H, no "APR" (it is understood).
  apr30: '30D',
  apr24: '24H',
  aprCol: (w: '30d' | '24h') => (w === '30d' ? 'APR · 30d' : 'APR · 24h'),
  aprSwitchLabel: 'APR window',
  // otto/mamoru#517 (Rowan 3 Dec, mock v26b): next to Working capital, only the figure and its share of the total.
  workingShare: (pct: string) => `${pct} of your total value`,
  aboutPosition: (desc: string) => `About ${desc}`,
  // otto/mamoru#486 (v32): idle money is no longer a section, a note under Working capital.
  idleNote: (amount: string) => `Idle ${amount} USDC`,
  idleWaits: ' waits for the next move.',
  // otto/mamoru#549 r2, #655: under Positions, what the status line has no room for: the collected fees and the idle USDC under the savings minimum.
  savingsWait: (amount: string, floor: string) => `${amount} USDC of collected fees waits to reach ${floor} USDC, then goes to savings.`,
  idleFloor: (amount: string, floor: string) => `Idle ${amount} USDC waits to reach the ${floor} USDC minimum.`,
  // otto/mamoru#549: the gas reserve, in view and apart from the money (it pays Mamoru's transactions, Mamoru refills it).
  gasReserve: (eth: string | null, monad: boolean) =>
    `Gas reserve, apart from your money: ${[eth ? `${eth} ETH on Base` : null, monad ? '2 MON on Monad' : null].filter(Boolean).join(' · ')}. Mamoru refills it.`,
  colEarned: 'Earned',
  notMeasured: 'Not measured yet on this network.',
  target: (pct: number) => (pct === 0 ? 'target 0%, closing' : `target ${pct}%`),
  // otto/mamoru#210: a row of USDC supplied to a lending vault; "USDC vault" since otto/mamoru#486 (v32).
  lending: 'USDC vault',
  // otto/mamoru#297: next to the range gauge; the dust, cost and cooldown holds below keep their own, truer lines.
  paused: 'Temporarily out of range. Mamoru will put it back to work soon.',
  // otto/mamoru#238: no promise about what the engine will do while it cannot be reached.
  pausedChain: 'Out of range.',
  // otto/mamoru#223: what the engine decided about an out-of-range position, by its re-range code.
  heldBelowCost: 'Out of range. Too small to re-centre at a profit: moving it would cost more than it earns. It earns again if the price comes back.',
  heldCooldown: 'Out of range. Mamoru waits a little before re-centring it, to avoid paying for a short swing.',
  heldNoHistory: 'Out of range. Mamoru has not measured this pool\'s fees yet, so it does not move the position for now. It earns again if the price comes back.',
  noRate: 'n/a: no rate source for this pool yet.',
  unpriced: (tokens: string) => `n/a: no USDC price for ${tokens} in this view yet, so its value, its share and the account rates show n/a.`,
  unpricedIdle: (tokens: string[]) => (tokens.length === 1 ? `${tokens[0]} has no price yet, so it is not in this total.` : `${tokens.join(', ')} have no price yet, so they are not in this total.`),
  nothingPlaced: 'Nothing in a position right now.',
  placing: 'Placing your money. The next step starts in a few seconds.',
  // otto/mamoru#191: right after a deposit the dashboard names the amount on its way in.
  putting: (amount: string) => `Putting ${amount} USDC to work. A few seconds.`,
  // otto/mamoru#549, #655 (Ot, 30 Dec): one shape for every account, `{state} {amount} USDC waits {why}. Next check at {HH:MM}.`
  // The state is "Your money is working." with at least 95% of the money placed, and nothing otherwise. The middle sentence
  // only from 0.10 USDC up, one only: the largest reason. What needs the owner keeps its own sentence and goes first.
  mostlyWorking: 'Your money is working.',
  waits: (amount: string, why: string) => `${amount} USDC waits ${why}.`,
  // otto/mamoru#655 (coordinator, 30 Dec): idle money from 0.10 USDC up is always named; with no reason known, the fact alone.
  notPlaced: (amount: string) => `${amount} USDC is not placed yet.`,
  whyFloor: (floor: string) => `to reach the ${floor} minimum`,
  whyRejoin: (pair: string) => `to rejoin ${pair}`,
  whyDepth: (pair: string) => `because ${pair} can't take more right now`,
  whyFall: (token: string) => `because ${token} is falling fast`,
  whyGas: 'until moving it is worth the gas',
  whyScheduled: 'because new moves are paused for now',
  whyBridge: 'to move to your other network',
  whyVaultBudget: "because your plan's share for the vault is full right now",
  whyVaultBusy: "because the vault can't take it right now",
  whyMany: (n: number, why: string) => `in ${n} pools because ${why}`,
  // otto/mamoru#549: out-of-range lines name the pair; the per-row notes keep their own wording (#223, #402).
  heldLine: (pair: string, code: string | undefined) =>
    code === 'DECIDE_RANGE_BELOW_COST'
      ? `${pair} is out of range and too small to move at a profit; it earns again if the price returns.`
      : code === 'DECIDE_RANGE_COOLDOWN'
        ? `${pair} is out of range. Mamoru waits out short swings.`
        : code === 'DECIDE_RANGE_NO_FEE_HISTORY'
          ? `${pair} is out of range. Its fees are not measured yet, so Mamoru leaves it for now.`
          : code === 'DECIDE_RANGE_EXIT_ONLY'
            ? `${pair} is out of range. Mamoru is leaving this pool, so it does not re-centre it.`
          : `${pair} is out of range. Mamoru will put it back to work soon.`,
  nextCheck: (time: string) => `Next check at ${time}.`,
  checkedAt: (time: string) => `Checked at ${time}.`,
  // Owner sentences: only the owner ends these, so each keeps its own words and goes first.
  waitRenewal: (amount: string) => `${amount} USDC waits for your approval.`,
  // otto/mamoru#655: a renewal is due but the USDC it named is no longer there (less than 0.10 now): the owner still learns it.
  waitRenewalNone: 'Mamoru waits for your approval.',
  // otto/mamoru#618 (spec 020): what is left to buy or to sell of the token the account holds, and why it waits.
  waitHold: (side: 'buy' | 'sell', amount: string, token: string, why: string | null) => `${amount} USDC of ${token} left to ${side}${why ? `: ${why}` : ''}.`,
  holdWhyDepth: "the pool can't take more right now",
  holdWhyFall: 'its price is falling fast',
  holdWhyPrice: "the pool's price is off the market",
  holdWhyGas: 'waiting until the swap is worth its gas',
  holdWhyRenewal: 'it needs your approval',
  held: 'Held',
  sellsHeld: (amount: string, token: string, min: string) => `Sells ${amount} ${token} for at least ${min} USDC.`,
  heldWhere: (chain: string) => `In your account · ${chain}`,
  // otto/mamoru#212: the cap holds the account's total across every network; above it, new money stays idle.
  overLimit: (amount: string, cap: string) => `${amount} USDC above your ${cap} USDC limit stays idle.`,
  peerUnread: "No new moves for now: can't read your balance on the other network. Retrying shortly.",
  vaultUnread: "No new moves for now: can't read what you lend through a vault. Retrying shortly.",
  capRaiseTitle: (cap: string, signed: string) => `Your limit is now ${cap} USDC. Mamoru keeps to the ${signed} USDC you approved until you renew its approval.`,
  whyManyDepth: "they can't take more right now",
  whyManyFall: 'their markets are falling fast',
  whyManyBoth: "some can't take more right now, and some are falling fast",
  // otto/mamoru#471 (v23): History by bucket and its columns.
  history: 'History',
  colWhen: 'When',
  colBucket: 'Bucket',
  colWhat: 'What happened',
  colTx: 'Tx',
  // otto/mamoru#510: the History tab, its filters and download over the whole history, 10 rows then SHOW OLDER.
  historyAll: 'All',
  historyFilter: 'Show events of',
  download: 'Download',
  seeMore: 'See more ↓',
  showLess: 'Show less ↑',
  showing: (n: number, m: number) => `Showing ${n} of ${m}`,
  notRunning: 'Mamoru is not running on this money yet.',
  armFirst: 'Approve once. Mamoru starts when your money lands.',
  stopBody: 'Mamoru closes every position and swaps back to USDC. Your USDC stays in your account.',
  confirm: 'Confirm with passkey',
  renewSoon: (day: string) => `Mamoru's approval ends on ${day}. Renew it so your money keeps working.`,
  renewEnded: 'Mamoru\'s approval has ended. Your money is where it was, but Mamoru cannot manage it until you renew.',
  renewNote: signBannerCopy.nothingMoves,
  renew: 'Renew approval',
  renewAskTitle: "Renew Mamoru's approval",
  extendTitle: 'Mamoru is missing part of its approval: in some pools it cannot re-range or collect fees until you add it.',
  extend: 'Approve',
  // Spec 007 T7: the move of a running v2/v3 approval to the on-chain action policy.
  upgradeTitle: 'Mamoru can now have tighter limits: it would trade only near the market price, and only the positions it opened. Renew its approval to turn this on.',
  // otto/mamoru#151, #171: the move to MamoruActionPolicyV2 (conservador-live-v5), from v2/v3 or from v4.
  // otto/mamoru#151: the guardian paused the account; the owner's renewal would end the pause.
  pausedTitle: 'A guardian key has paused Mamoru on this account, so it is not acting. Renewing its approval ends that pause: renew only if you know why it was paused.',
  // otto/mamoru#201, #216: the move to a mix that also works on Monad (conservador-live-v6).
  upgradeMonadTitle: 'Mamoru now works on Monad too. See what changes in your mix, then approve it once.',
  upgradeMonadNote: 'One tap with your passkey. Nothing moves until you approve.',
  upgradeMonad: 'See what changes',
  // otto/mamoru#210: the move of a running v6 account to conservador-live-v7 (Stable in lending vaults).
  upgradeVaultsTitle: "Mamoru can now lend your Stable share instead of keeping it in a USDC/USDT pool: USDC supplied to Morpho, then Aave, always to and from your Safe. Your USDC/USDT positions stay as they are. Renew its approval to turn this on.",
  upgradeV5Title: "Mamoru's limits have a new version: it trades only near the market price and only the positions it opened, adds to a position it already holds instead of opening another, and a guardian key can pause it but never move funds. Renew its approval to turn this on.",
  // otto/mamoru#149: a grant that has used 80% or all of what the approval allows.
  usageSoon: (what: string, pair: string) => `Mamoru has used most of what this approval allows for ${what} in ${pair}. Renew it now so that does not stop.`,
  usageSpent: (what: string, pair: string) => `Mamoru has used all that this approval allows for ${what} in ${pair}, so it has stopped doing that. Renew it to start again.`,
  overCap: (o: OverCap) => `This account is over the ${usdPlain(o.capUsdc)} USDC limit, so Mamoru has not started.`,
  overCapAct: (o: OverCap) => `Withdraw ${usd(ceilCents(BigInt(o.excessUsdc)))} USDC`,
}

function plural(n: number, one: string, many: string) {
  return `${n} ${n === 1 ? one : many}`
}

const pct = (v: number | null | undefined) => (v === null || v === undefined ? homeCopy.na : `${v.toFixed(1)}%`)

/** How long ago an ISO time was, in the largest whole unit: "under a minute", "4 min", "3 h", "2 days". */
export function agoText(iso: string, now: number = Date.now()): string {
  const min = Math.max(0, Math.floor((now - Date.parse(iso)) / 60_000))
  if (min < 1) return 'under a minute'
  if (min < 60) return `${min} min`
  const h = Math.floor(min / 60)
  if (h < 48) return `${h} h`
  return `${Math.floor(h / 24)} days`
}

/**
 * otto/mamoru#521 (Ot, 4 Dec): what the tab header offers. The example account: nothing (its notice holds the deposit).
 * Portfolio on the deposit-first card: nothing (the card is the action). An account with nothing to withdraw: ADD
 * CAPITAL alone, Withdraw hidden. Otherwise both.
 */
export function headActions({ tab, example, empty, noWithdraw }: { tab: Tab; example: boolean; empty: EmptyAccount; noWithdraw: boolean }): HeadActions {
  if (example || (tab === 'portfolio' && empty)) return 'none'
  return noWithdraw || empty ? 'add' : 'both'
}

export function Balance({
  actions = true,
  s,
  vsIdle = null,
  vsIdleLoading = false,
  vsIdleNetComing = false,
  vsIdleOld = null,
  mamoruAprPct = null,
  onAdd,
  onWithdraw,
  past = null,
  down = false,
  chain = null,
  total = null,
  scopeNote = null,
  transfers = [],
  arrives = false,
}: {
  /** It comes in the place of the loading look. */
  arrives?: boolean
  /** otto/mamoru#510: false when the tab's header carries ADD CAPITAL · WITHDRAW. */
  actions?: boolean
  s: Split | null
  /** otto/mamoru#380: the net against idle USDC, its rows and series (GET .../vs-idle); null while it loads or fails (n/a). */
  vsIdle?: VsIdleView | null
  /** otto/mamoru#519: the vs-idle read has no answer yet (first read, retries included): skeletons instead of n/a. */
  vsIdleLoading?: boolean
  /** otto/mamoru#633: the net is on its way (the cover is behind): its pill shows a skeleton. */
  vsIdleNetComing?: boolean
  /** otto/mamoru#633: ISO time of the vs-idle answer shown while the latest read failed. */
  vsIdleOld?: string | null
  /** The Mamoru average the APR shows during the account's first 30 days. */
  mamoruAprPct?: number | null
  onAdd: () => void
  onWithdraw: () => void
  /** otto/mamoru#208: set only while the live read fails; then it is what the balance shows, marked as past. */
  past?: { totalUsd: string; readAt: string } | null
  /** The live read is failing: both actions are off (their dialogs need it), past reading or not. */
  down?: boolean
  /** otto/mamoru#238: the balance is a read from chain (the operator is down): the total is live, every action is off. */
  chain?: FundingView['chainRead'] | null
  /** otto/mamoru#269: the whole money (every chain and what is in flight); without it the Base balance `s.total` stands in. */
  total?: bigint | null
  /** otto/mamoru#269: why the total is not the whole account (a chain not read yet, an operator that sees Base only). */
  scopeNote?: string | null
  /** otto/mamoru#264: transfers between the owner's Safes the total counts, one row each, under it. */
  transfers?: MoneyInFlight[]
}) {
  const shownPast = past
  // otto/mamoru#481: Total value with the uncollected fees, less the Mamoru fee owed (deposited + vs. idle USDC), from
  // the vs-idle read; the live balance stands in until that read has it.
  const value = !shownPast && vsIdle?.valueUsd != null ? vsIdle.valueUsd : null
  const shownTotal = shownPast ? usd(shownPast.totalUsd) : value !== null ? <RollUsd raw={String(Math.round(value * 100) * 10_000)} of="vs-idle" arrives={arrives} /> : s ? <RollUsd raw={total ?? s.total} of="live" arrives={arrives} /> : '0.00'
  const under = (
    <>
      {shownPast ? (
        <p className="past-reading" data-testid="past-reading">
          {homeCopy.pastReading(agoText(shownPast.readAt))}
        </p>
      ) : null}
      {vsIdleOld && !shownPast ? (
        <p className="past-reading" data-testid="vs-idle-old" role="status">
          {homeCopy.vsIdleOld(agoText(vsIdleOld))}
        </p>
      ) : null}
      {transfers.length ? (
        <div className="mm-transfers" role="status" aria-live="polite">
          {transfers.map((t) => (
            <TransferRow key={t.id} flight={t} />
          ))}
        </div>
      ) : null}
      {scopeNote ? (
        <p className="past-reading" data-testid="total-scope" role="status">
          {scopeNote}
        </p>
      ) : null}
      {chain ? (
        <p className="past-reading" data-testid="chain-reading">
          {chain.positions === 'listed' && chain.listedAt ? homeCopy.chainListed(agoText(chain.listedAt)) : homeCopy.chainUnknown}
        </p>
      ) : null}
    </>
  )
  return (
    <section className="tr" aria-labelledby="total-title">
      {actions ? <TopActions onAdd={onAdd} onWithdraw={onWithdraw} addOff={down || !!shownPast || !!chain} withdrawOff={!s || down || !!shownPast || !!chain} /> : null}
      <TopRow v={vsIdle} loading={vsIdleLoading && !shownPast} netComing={vsIdleNetComing && !shownPast} total={shownTotal} totalPast={!!shownPast} under={under} mamoruAprPct={mamoruAprPct} />
    </section>
  )
}

/** The label under a rate: "APY · what", then why there is none or what it covers, never the source. */
function RateSub({ name, what, tail, info = null }: { name: string; what: string; tail: string | null; info?: ReactNode }) {
  return (
    <div className="rate-label">
      <p className="rate-sub">
        <span className="sr-only">{name} </span>
        APY
        <span className="rate-what">
          <span className="rate-dot"> · </span>
          {what}
          {tail ? ` · ${tail}` : null}
        </span>
      </p>
      {info}
    </div>
  )
}

/**
 * otto/mamoru#198 (was #193's three indicators): Monthly rate and Current rate, one row under the balance, the
 * figure over its label. The sources sit behind (i). A figure that is not known says n/a and why, never a guess.
 */
const LEDGER_DAY_MAX_AGE_MS = 6 * 60 * 60_000

export function Indicators({ f, apy, price, worked = null, otherChain = false, noRead = false }: { f: FundingView | undefined; apy: ApyView | undefined; price: bigint | null; worked?: WorkedView | null; otherChain?: boolean; noRead?: boolean }) {
  const waiting = noRead ? ('no-read' as const) : ('loading' as const)
  // Rowan, 2 Nov: both figures count only the capital that worked in the window, never idle money. Before anything
  // has worked, the 30-day figure is the plan pools' mean (`monthlyRate` with no positions).
  // A ledger more than 6 h behind (its cron stalled) would show an old window, for both figures: the positions open now stand in instead.
  const fresh = worked && Date.now() - Date.parse(worked.asOf) < LEDGER_DAY_MAX_AGE_MS ? worked : null
  const nothingWorked = !!f && f.positions.length === 0 && !f.idle?.some((t) => t.held) && !fresh?.month.length
  const monthly = !f ? { pct: null, gap: waiting, covered: 0, of: 0, plan: false } : nothingWorked ? monthlyRate([], apy) : { ...workedRate(f, fresh?.month, apy, 'monthlyPct', MONTH_S, price, otherChain, !!fresh?.chains?.month.length), plan: false }
  const current = f ? workedRate(f, fresh?.day, apy, 'currentPct', DAY_S, price, otherChain, !!fresh?.chains?.day.length) : { pct: null, gap: waiting, covered: 0, of: 0 }
  const partial = (r: AccountRate) => (r.pct === null ? null : r.unrated?.length ? homeCopy.excludes(unratedLabels(r.unrated).join(', '), r.unratedPct) : r.covered < r.of ? homeCopy.poolsWithRate(r.covered, r.of) : null)
  const monthlySrc = sourceName(apy?.monthlySource)
  const currentSrc = sourceName(apy?.currentSource)
  const monthlyTail = monthly.gap ? homeCopy.gap[monthly.gap] : [monthly.plan ? homeCopy.planPools : null, partial(monthly)].filter(Boolean).join(' · ') || null
  // Rowan, 2 Nov: the 24 h figure is the working capital's, so it needs no scope words.
  const currentTail = current.gap ? homeCopy.gap[current.gap] : partial(current)
  // Rowan, 23-oct: the (i) sits right after the label it explains, not floating at the end of the row.
  // Each figure has its own scope: the 24 h one can come from the open positions (every chain) while the 30-day one is Base-measured.
  const baseOnly = monthly.baseOnly && current.baseOnly ? homeCopy.baseOnly.both : monthly.baseOnly ? homeCopy.baseOnly.month : current.baseOnly ? homeCopy.baseOnly.day : null
  const info =
    monthlySrc || currentSrc || baseOnly ? (
      <InfoTip label={homeCopy.sources} testid="rate-sources">
        {monthlySrc ? <span>{homeCopy.monthlySource}: {monthlySrc}</span> : null}
        {currentSrc ? <span>{homeCopy.currentSource}: {currentSrc}</span> : null}
        {baseOnly ? <span data-testid="rate-base-only">{baseOnly}</span> : null}
      </InfoTip>
    ) : null
  return (
    <section className="rates" aria-label="Rates">
      <div className="rate">
        <p className={`rate-value${monthly.pct === null ? ' rate-na' : ''}`} data-testid="rate-monthly">
          {monthly.pct === null ? homeCopy.na : <RollPct value={monthly.pct} />}
        </p>
        <RateSub name={homeCopy.monthly} what={homeCopy.monthlyWhat} tail={monthlyTail} />
      </div>
      <div className="rate">
        <p className={`rate-value${current.pct === null ? ' rate-na' : ''}`} data-testid="rate-current">
          {current.pct === null ? homeCopy.na : <RollPct value={current.pct} />}
        </p>
        <RateSub name={homeCopy.current} what={homeCopy.currentWhat} tail={currentTail} info={info} />
      </div>
    </section>
  )
}

/** The pool's pair in pool order, as the venue names it: "USDC/USDT", "WETH/USDC". */
function pair(p: FundingView['positions'][number]): string {
  return poolTokens(p.pool, p.amounts).join('/')
}

const RANGE_HOLD_COPY_CODES: ReadonlySet<string> = new Set(['DECIDE_RANGE_COOLDOWN', 'DECIDE_RANGE_BELOW_COST', 'DECIDE_RANGE_NO_FEE_HISTORY'])

/** otto/mamoru#223: the truth about an out-of-range position, from the engine's re-range code; the generic line when it says none. */
export function rangeHoldCopy(code: string | undefined): string {
  if (code === 'DECIDE_RANGE_BELOW_COST') return homeCopy.heldBelowCost
  if (code === 'DECIDE_RANGE_COOLDOWN') return homeCopy.heldCooldown
  if (code === 'DECIDE_RANGE_NO_FEE_HISTORY') return homeCopy.heldNoHistory
  return homeCopy.paused
}

/** otto/mamoru#350: largest USDC value first; a position that cannot be valued goes last, the API order breaks ties. */
function bySize(rows: PositionRate[]): number[] {
  return rows
    .map((_, i) => i)
    .sort((a, b) => {
      const va = rows[a]!.valueUsdc
      const vb = rows[b]!.valueUsdc
      if (va === vb) return a - b
      if (va === null) return 1
      if (vb === null) return -1
      return vb > va ? 1 : -1
    })
}

/** otto/mamoru#469 (v23): the plain description of a row, never the vault's product name: "USDC vault" (#486), "WETH / USDC pool". */
export function positionDescription(p: FundingView['positions'][number]): string {
  return p.vault ? homeCopy.lending : `${poolTokens(p.pool, p.amounts).join(' / ')} pool`
}

/** A percentage with one decimal ("49.8%"), n/a without a figure. */
const pct1 = (v: number | null | undefined) => (v === null || v === undefined ? homeCopy.na : `${v.toFixed(1)}%`)

/** otto/mamoru#486: the window of the APR column, switched from its head (30-day avg / last 24 h). */
export type AprWindow = '30d' | '24h'

/**
 * otto/mamoru#486: the APR a row shows. 30D is the owner's own net APR of that pool (otto/mamoru#380), or the pool's
 * 30-day rate in the account's first 30 days (#481). 24H is the pool's own last-day rate (/api/apy): the owner's
 * per-pool 24 h figure is not read (collect events carry no pool), so the column says the pool's.
 */
export function rowApr(window: AprWindow, earn: VsIdleView['pools'][number] | null | undefined, planAprPct: number | null, pool24hPct: number | null, loaded: boolean): number | null {
  if (window === '24h') return pool24hPct
  return earn === undefined && loaded ? null : (earn?.aprPct ?? planAprPct ?? null)
}

function PositionRow({ p, r, i, readFromChain = false, hold, earn, loaded = false, savingsUsd = 0, planAprPct = null, pool24hPct = null, aprWindow = '30d', onOpen }: { p: FundingView['positions'][number] & { chainId?: number }; r: PositionRate; i: number; readFromChain?: boolean; hold?: string; /** The pool's earnings; null: none measured; undefined: not shown on this row. */ earn?: VsIdleView['pools'][number] | null; loaded?: boolean; savingsUsd?: number; /** otto/mamoru#481: the pool's own 30-day rate, shown in the account's first 30 days when its own APR is not measured yet. */ planAprPct?: number | null; /** otto/mamoru#486: the pool's own last-day rate, for the 24H switch. */ pool24hPct?: number | null; aprWindow?: AprWindow; /** otto/mamoru#486: opens the pool's sheet. */ onOpen?: (info: PositionInfo) => void }) {
  // Pools show their token split under the amount, USDC first (v23: "182.40 USDC · 0.0571 WETH"); a vault shows its savings there.
  const legs = p.vault ? [] : positionAmounts(p).filter((l) => l.amount !== '0').sort((a, b) => (a.token === 'USDC' ? -1 : b.token === 'USDC' ? 1 : 0))
  // otto/mamoru#210: USDC supplied to a lending vault: one token, the vault as venue, always earning.
  const addr = p.vault ? vaultAddress(p.vault.name) : poolAddress(p.pool, p.chainId)
  // otto/mamoru#269: a position of the money map names its own chain; one of an older operator is the sleeve's.
  const sleeve = useChain()
  // An id this SPA does not know keeps its raw label and gets no explorer link (never a wrong chain's).
  const chain = p.chainId === undefined ? sleeve : sleeveChain(p.chainId)
  const known = p.chainId === undefined || knownChain(p.chainId)
  const chainName = known ? chain.name : chainLabel(p.chainId!)
  const tokens = p.vault ? ['USDC'] : poolTokens(p.pool, p.amounts)
  const desc = positionDescription(p)
  // otto/mamoru#486 (12): every money figure of the row follows the masked total.
  // otto/mamoru#216: against a target, the share is of the whole account (the target's own base); otherwise of working capital.
  // otto/mamoru#469: the vault's value holds its savings, so the share counts them; the target itself is not shown (v23).
  const share = r.targetPct !== null && r.accountPct !== null ? r.accountPct : r.sharePct
  const apr = rowApr(aprWindow, earn, planAprPct, pool24hPct, loaded)
  // 30D waits for the owner's figures (vs-idle); 24H is the pool's and needs no wait.
  const aprBlank = aprWindow === '30d' && earn === undefined && loaded
  const marks = (size: number) => (
    <span className="wc-marks" aria-hidden="true">
      {tokens.map((t, k) => (
        <span key={t} className={k > 0 ? 'wc-mark-next' : undefined}>
          <TokenMark symbol={t} size={size} />
        </span>
      ))}
    </span>
  )
  const savings = savingsUsd > 0 ? (
    <span className="wc-savings" data-testid="position-savings">
      <Fig text={`+${savingsUsd.toFixed(2)}`} />
      <span className="wc-savings-unit"> USDC</span> <i>savings</i>
    </span>
  ) : null
  const open = () => onOpen?.({ p, bucket: r.bucket, desc, chain, chainName, known, address: addr, sharePct: share, earn, savingsUsd })
  return (
    <li data-testid="position" className={`wc-row${onOpen ? ' wc-row-open' : ''}`} style={{ ['--i' as string]: i }}>
      {/* otto/mamoru#486: the whole row opens the pool's sheet; the button carries it for keyboard and screen readers. */}
      {onOpen ? (
        <button type="button" className="wc-open" onClick={open} aria-haspopup="dialog" data-testid="position-open">
          <span className="sr-only">{homeCopy.aboutPosition(desc)}</span>
        </button>
      ) : null}
      <span className="wc-pos">
        {marks(34)}
        <span className="wc-name">
          <span className="wc-kicker">{r.bucket}</span>
          <span className="wc-desc">{desc}</span>
          <span className="wc-venue">
            {venueLine(p, chainName)}
          </span>
        </span>
      </span>
      <span className="wc-amount">
        <span className="wc-num wc-big">
          <span className="sr-only">{homeCopy.colAmount} </span>
          {r.valueUsdc === null ? homeCopy.na : <RollUsd raw={r.valueUsdc} />}
        </span>
        {p.vault ? null : (
          <span className="wc-legs">
            {legs.map((l, k) => (
              <Fragment key={l.token}>
                {k ? ' · ' : ''}
                <span className="seg">
                  <Fig text={tokenAmount(l.amount, l.token, l.decimals)} /> {l.token}
                </span>
              </Fragment>
            ))}
          </span>
        )}
        {savings}
        {/* Mobile (v23): the row's own APR under the amount. */}
        <span className={`wc-apr-m${apr === null ? ' text-stone' : ''}`} data-testid="position-apr-compact">
          <span className="sr-only">{homeCopy.aprCol(aprWindow)} </span>
          <b>{pct1(apr)}</b> <span aria-hidden="true">APR</span>
        </span>
      </span>
      <span className="wc-share wc-num">
        <span className="sr-only">{homeCopy.colShare} </span>
        {pct1(share)}
      </span>
      {/* otto/mamoru#380: APR 30d and Earned are the owner's own, net of the fee; no measure says n/a and why. */}
      <span className={`wc-rate wc-num${apr === null ? ' text-stone' : ''}`} data-testid="position-apr">
        <span className="sr-only">{homeCopy.aprCol(aprWindow)} </span>
        {aprBlank ? '' : pct1(apr)}
      </span>
      <span className={`wc-rate wc-num${earn ? ' wc-earned' : ' text-stone'}`} data-testid="position-earned">
        <span className="sr-only">{homeCopy.colEarned} </span>
        {earn === undefined && loaded ? '' : earn ? <Fig text={`${earn.earnedUsd >= 0 ? '+' : ''}${earn.earnedUsd.toFixed(2)}`} /> : homeCopy.na}
      </span>
      <span className="wc-chev" aria-hidden="true">
        ›
      </span>
      {loaded && earn === null ? (
        <span className="wc-why" data-testid="position-not-measured">
          {homeCopy.notMeasured}
        </span>
      ) : null}
      {r.unpriced.length ? (
        <span className="wc-why" data-testid="position-unpriced">
          {homeCopy.unpriced(r.unpriced.join(', '))}
        </span>
      ) : null}
      {p.inRange ? null : <span className="wc-paused" data-testid="position-hold">{readFromChain ? homeCopy.pausedChain : rangeHoldCopy(hold)}</span>}
    </li>
  )
}

/** Range holds name a token id only, and ids repeat across chains: they belong to the account's own chain's positions. */
function holdsApply(p: { chainId?: number }, homeChain: number): boolean {
  return p.chainId === undefined || p.chainId === homeChain
}

/** otto/mamoru#618 (spec 020 HB-20): a token held on purpose, among the positions: amount, value and share. It earns nothing, so no rate and no earnings. */
function HeldRow({ h, i, share }: { h: Holding; i: number; share: number | null }) {
  const chain = useChain()
  return (
    <li data-testid="position-held" className="wc-row" style={{ ['--i' as string]: i }}>
      <span className="wc-pos">
        <span className="wc-marks" aria-hidden="true">
          <span>
            <TokenMark symbol={h.token} size={34} />
          </span>
        </span>
        <span className="wc-name">
          <span className="wc-kicker">{homeCopy.held}</span>
          <span className="wc-desc">{h.token}</span>
          <span className="wc-venue">{homeCopy.heldWhere(chain.name)}</span>
        </span>
      </span>
      <span className="wc-amount">
        <span className="wc-num wc-big">
          <span className="sr-only">{homeCopy.colAmount} </span>
          <RollUsd raw={h.valueUsdc} />
        </span>
        <span className="wc-legs">
          <span className="seg">
            <Fig text={tokenAmount(h.amount.toString(), h.token, h.decimals)} /> {h.token}
          </span>
        </span>
      </span>
      <span className="wc-share wc-num">
        <span className="sr-only">{homeCopy.colShare} </span>
        {pct1(share)}
      </span>
      <span className="wc-rate" />
      <span className="wc-rate" />
      <span className="wc-chev" />
    </li>
  )
}

/**
 * otto/mamoru#469 (prototype v23): Working capital, open by default. The engine speaks inside it: the status line with its
 * pulsing dot, then the notes that need no signature (money moving between networks, a stuck bridge, the limit, the
 * minimum, a stale reading) as bordered notes, then one row per position: coin marks, bucket, plain description and the
 * venue's link; amount (token split for pools, savings for the vault), share, the owner's APR 30d and Earned. Mobile keeps
 * the bucket with an (i), the marks, the amount, the savings and the APR.
 *
 * Notices that need the owner's signature are never passed here: they are the "Needs your signature" band above
 * everything (otto/mamoru#470, SignBanner).
 */
export function Working({ asked = null, hush = false, rejoin = null, f, s, apy, price = null, onStart = null, otherChainsUsdc = 0n, pools = null, savingsUsd = 0, firstDays = false, transfers = [], notes = [], plan = null, poolReads, monad = false }: { /** What is being done is said under the title: the status line says nothing meanwhile, and keeps its room. */ hush?: boolean; /** otto/mamoru#682: what the owner just asked for, before anything the engine says. */ asked?: EngineStatus | null; /** otto/mamoru#549: the pool of a recent range move (recentMovePool). */ rejoin?: string | null; /** otto/mamoru#486 (8.2): the move Mamoru is working through now, as a plan. */ plan?: Plan | null; /** otto/mamoru#486: the public pool reads (/api/pools), for a pool's TVL in its sheet. */ poolReads?: PoolsResponse; /** The account has a Monad sleeve: the idle note says where its gas reserve is. */ monad?: boolean; f: FundingView; s: Split; apy?: ApyView; price?: bigint | null; /** otto/mamoru#481: the account is in its first 30 days (vs-idle `apr.reason`): a pool whose own APR is not measured shows the pool's 30-day rate, as the top row shows the Mamoru average. */ firstDays?: boolean; /** otto/mamoru#380: what each pool or vault earned the owner, from GET .../vs-idle; null while it loads. */ pools?: VsIdleView['pools'] | null; /** otto/mamoru#413 seam: the savings layer inside the Stable vault, shown under the Stable amount. */ savingsUsd?: number; onStart?: (() => void) | null; otherChainsUsdc?: bigint | null; /** otto/mamoru#264: transfers between the owner's Safes, one MOVING note each. */ transfers?: MoneyInFlight[]; /** Engine notes that need no signature, each shown as a bordered note under the status line. */ notes?: ReactNode[] }) {
  const n = f.positions.length
  const homeChain = useChain().chainId
  // otto/mamoru#216: targets are shares of the whole account, sleeves on other chains included; while their value is
  // unknown (null) no share is set against a target.
  // otto/mamoru#269: with the operator's money map the share is against the whole money, in flight included.
  // No share is set against a total that is not the whole money: a chain never read, or a transfer not confirmed (#216).
  const accountTotal = f.money ? (f.money.complete && unreadChains(f.money).length === 0 ? BigInt(f.money.totalUsdc) : null) : s.priced && otherChainsUsdc !== null ? s.total + otherChainsUsdc : null
  const rows = positionRates(f, apy, price, accountTotal)
  // otto/mamoru#517: the share of the total value that is working, one decimal, beside the figure; none without a total.
  const totalForShare = accountTotal ?? (s.priced ? s.total : null)
  // otto/mamoru#618: a token held on purpose is one of the rows, so the head counts it.
  const inPlace = s.working + s.held
  const workingPct = totalForShare !== null && totalForShare > 0n && inPlace > 0n ? Math.min(100, (Number(inPlace) / Number(totalForShare)) * 100) : null
  // An operation in flight says what it is; between operations the engine says whether more is coming and when it looks next.
  const maskText = useMaskText()
  const shown = asked ?? shownStatus(plan, f, rejoin, transfers.some(travelling))
  const shownLine = shown?.line ?? null
  // otto/mamoru#486 (12): the engine's sentence names amounts ("Putting 41.20 USDC to work"); masked with the total.
  const line = shownLine === null ? null : maskText(shownLine)
  const bridge = f.progress?.bridge
  const order = bySize(rows)
  // Each held token goes before the first position worth less than it: one list, largest first.
  const shareOf = (v: bigint) => (totalForShare !== null && totalForShare > 0n ? (Number(v) / Number(totalForShare)) * 100 : null)
  const heldAt = (h: Holding) => {
    const at = order.findIndex((k) => (rows[k]!.valueUsdc ?? -1n) < h.valueUsdc)
    return at < 0 ? order.length : at
  }
  const heldBefore = (at: number) => s.heldTokens.filter((h) => heldAt(h) === at).map((h) => <HeldRow key={`held:${h.token}`} h={h} i={at} share={shareOf(h.valueUsdc)} />)
  const savingsRow = order.find((k) => rows[k]!.bucket === 'Stable' && Boolean(f.positions[k]!.vault))
  // otto/mamoru#486: the APR column's window, and the row whose sheet is open.
  const [aprWindow, setAprWindow] = useState<AprWindow>('30d')
  const [sheet, setSheet] = useState<PositionInfo | null>(null)
  const pool24 = (pool: string) => (apy?.currentWindow === '24h' ? (apy.byPool?.find((b) => b.pool === pool)?.currentPct ?? null) : null)
  const aprSwitch = (
    <span className="wc-sw" role="group" aria-label={homeCopy.aprSwitchLabel} data-testid="apr-switch">
      {(['30d', '24h'] as const).map((w) => (
        <Fragment key={w}>
          {w === '24h' ? <span aria-hidden="true"> · </span> : null}
          <button type="button" className={aprWindow === w ? 'on' : undefined} aria-pressed={aprWindow === w} onClick={() => setAprWindow(w)}>
            {w === '30d' ? homeCopy.apr30 : homeCopy.apr24}
          </button>
        </Fragment>
      ))}
    </span>
  )
  const allNotes: ReactNode[] = [
    ...transfers.map((t) => (
      <div key={`t:${t.id}`} className="wc-note" data-testid="wc-note">
        <span className="wc-note-k">{homeCopy.moving}</span>
        <TransferRow flight={t} />
      </div>
    )),
    ...(bridgeStuck(bridge)
      ? [
          <div key="stuck" className="wc-note" data-testid="wc-note">
            <StuckNote reason={bridge.stuckReason} from={homeChain} to={bridge.chainId} burnTx={bridge.burnTx} landed={bridge.state === 'burned'} />
          </div>,
        ]
      : []),
    ...notes.map((x, k) => (
      <div key={`n:${k}`} className="wc-note" data-testid="wc-note">
        {x}
      </div>
    )),
  ]
  return (
    // otto/mamoru#510: Working capital is the Positions tab's own content, always open: no fold.
    <section className="panel is-open panel-static panel-v2 wc-panel" data-testid="working" data-open="true">
      <div className="panel-head">
        <span className="panel-head-main">
          <span className="dash-title">{homeCopy.working}</span>
          <span className="panel-sum wc-sum">
            <RollUsd raw={inPlace} /> <span className="panel-unit-v2">USDC</span>
          </span>
          {workingPct !== null ? (
            <span className="wc-sum-pct" data-testid="working-share">
              <span aria-hidden="true">{pct1(workingPct)}</span>
              <span className="sr-only">{homeCopy.workingShare(pct1(workingPct))}</span>
            </span>
          ) : null}
        </span>
      </div>
      <div className="panel-body">
        <div className="panel-inner">
      {line ? (
        <p className={`progress wc-status is-${shown!.tier}${hush ? ' hush' : ''}`} role="status" aria-live="polite" data-testid="progress">
          <span className="progress-dot" aria-hidden="true" />
          {line}
        </p>
      ) : null}
      {plan ? <ActionPlan plan={plan} /> : null}
      {allNotes.length ? <div className="wc-notes">{allNotes}</div> : null}
      {n === 0 && s.heldTokens.length === 0 ? (
        <p className="m-0 pt-3 text-[0.95rem] text-stone">{homeCopy.nothingPlaced}</p>
      ) : (
        <>
          <div className="wc-row wc-cols">
            <span className="wc-pos" aria-hidden="true">
              {homeCopy.colPosition}
            </span>
            <span className="wc-amount">
              <span aria-hidden="true">{homeCopy.colAmount}</span>
              {/* Mobile (v32): the switch sits beside AMOUNT, the only other head. */}
              <span className="wc-sw-m">
                <span aria-hidden="true"> · </span>
                {aprSwitch}
              </span>
            </span>
            <span className="wc-share" aria-hidden="true">
              {homeCopy.colShare}
            </span>
            <span className="wc-rate wc-sw-d">{aprSwitch}</span>
            <span className="wc-rate" aria-hidden="true">
              {homeCopy.colEarned}
            </span>
            <span className="wc-chev" aria-hidden="true" />
          </div>
          <ul className="wc-list m-0 list-none p-0">
            {/* Ot, 5 Nov: one list, largest first; each row names its own chain, no header per chain. */}
            {order.map((k, i) => {
              const p = f.positions[k]! as FundingView['positions'][number] & { chainId?: number }
              const key = p.vault ? p.vault.name : p.pool
              // One figure per pool or vault: a second position of the same one (a re-range in flight) shows none.
              const first = order.findIndex((j) => (f.positions[j]!.vault ? f.positions[j]!.vault!.name : f.positions[j]!.pool) === key) === i
              // otto/mamoru#469: the savings figure is the whole account's (every vault together), so it shows once, on the
              // largest Stable vault; a second vault (policy v7: Morpho first, Aave as fallback) shows its amount only.
              const savings = savingsUsd > 0 && k === savingsRow ? savingsUsd : 0
              const earn = pools === null ? undefined : first ? (pools.find((x) => x.pool === key) ?? null) : undefined
              const planAprPct = firstDays && earn && earn.aprPct === null ? (apy?.byPool?.find((b) => b.pool === key)?.monthlyPct ?? null) : null
              const row = <PositionRow key={`${p.chainId ?? ''}:${p.tokenId}`} p={p} r={rows[k]!} i={i} earn={earn} loaded={pools !== null} savingsUsd={savings} planAprPct={planAprPct} pool24hPct={pool24(key)} aprWindow={aprWindow} onOpen={setSheet} readFromChain={f.source === 'chain'} hold={holdsApply(p, homeChain) ? f.engine?.rangeHolds?.find((h) => h.tokenId === p.tokenId)?.code : undefined} />
              return [...heldBefore(i), row]
            })}
            {heldBefore(order.length)}
          </ul>
        </>
      )}
      <IdleNote s={s} monad={monad} gasWei={f.active ? f.eth : undefined} facts={idleFacts(f, rejoin)} />
      {onStart ? (
        <div className="flex justify-end pt-4">
          <button type="button" className="act" onClick={() => onStart()}>
            {homeCopy.startAllocation}
          </button>
        </div>
      ) : null}
      <PositionSheet info={sheet} apy={apy} pools={poolReads} onClose={() => setSheet(null)} />
        </div>
      </div>
    </section>
  )
}

/** Base units to a short amount: registry decimals, capped at 6 fraction digits (8 for cbBTC). */
function tokenAmount(raw: string, token: string, decimals: number): string {
  if (decimalsOf(token) !== undefined) return token === 'USDC' || token === 'USDT' || token === 'EURC' ? usd(raw) : formatUnits(raw, token)
  const s = raw.padStart(decimals + 1, '0')
  const frac = s.slice(-decimals).slice(0, 6).replace(/0+$/, '')
  return `${s.slice(0, -decimals) || '0'}${frac ? `.${frac}` : ''}`
}

/**
 * otto/mamoru#549: the tier of the status line, for its dot. `acting`: an operation runs (the dot pulses). `waiting`: money
 * or a position is held back, or the engine cannot read something. `working`: everything is placed.
 */
export type EngineTier = 'acting' | 'waiting' | 'working'
export type EngineStatus = { line: string; tier: EngineTier }

/** otto/mamoru#549: the pair in the order its row and the plan write it ("WETH/USDC"). */
const pairOf = (pool: string | undefined, amounts?: FundingView['positions'][number]['amounts']) => poolTokens(pool, amounts).join('/')

// otto/mamoru#655: 24 h whatever the browser's language, from the one helper every clock on screen shares.
const hhmm = clockTime

/** The token of a pool that is not USDC ("cbBTC" for USDC/cbBTC); the pair when both or neither are. */
function marketOf(pool: string | null | undefined): string {
  if (!pool) return 'its market'
  const t = poolTokens(pool ?? undefined).filter((x) => x !== 'USDC')
  return t.length === 1 ? t[0]! : pairOf(pool ?? undefined)
}

/**
 * One waiting entry as the reason after "waits", by its code (otto/mamoru#128, #549, #655: every code the engine sends); null
 * for a code the owner has no use for, which names no reason (never an invented one).
 */
function whyOfWait(code: string, pool: string | null): string | null {
  // A wait without a pool names none: the default pair would name the wrong one.
  const pair = pool ? pairOf(pool) : 'the pool'
  switch (code) {
    case 'DECIDE_WAIT_DEPTH':
    case 'REMOTE_DEPTH_BELOW_BUDGET':
      return homeCopy.whyDepth(pair)
    case 'DECIDE_ENTRY_PAUSED_FALL':
      return homeCopy.whyFall(marketOf(pool))
    case 'DECIDE_WAIT_GAS':
      return homeCopy.whyGas
    case 'DECIDE_ENTRY_PAUSED_SCHEDULED':
      return homeCopy.whyScheduled
    case 'DECIDE_WAIT_BRIDGE':
    case 'DECIDE_WAIT_BRIDGE_LIMIT':
      return homeCopy.whyBridge
    // The policy's vault ratio is full (allocate WAIT_BUDGET); the vault itself takes no deposit now (WAIT_VAULT_LIQUIDITY).
    case 'DECIDE_WAIT_BUDGET':
      return homeCopy.whyVaultBudget
    case 'DECIDE_WAIT_VAULT_LIQUIDITY':
      return homeCopy.whyVaultBusy
    default:
      return null
  }
}

/** otto/mamoru#618: why a buy or a sale of the held token waits; null for a reason the owner has no use for. */
function holdWhy(code: string): string | null {
  switch (code) {
    case 'DECIDE_WAIT_DEPTH':
      return homeCopy.holdWhyDepth
    case 'DECIDE_ENTRY_PAUSED_FALL':
      return homeCopy.holdWhyFall
    case 'EHG_PRICE_DIVERGENCE':
      return homeCopy.holdWhyPrice
    case 'DECIDE_WAIT_GAS':
      return homeCopy.holdWhyGas
    case 'DECIDE_WAIT_RENEWAL':
      return homeCopy.holdWhyRenewal
    default:
      return null
  }
}

/** Everything the account holds outside a position, valued in USDC (every token the operator lists; else its USDC), but what it holds on purpose. */
function idleValue(f: FundingView): bigint {
  const listed = f.idle ? f.idle.reduce((a, t) => a + (t.held ? 0n : BigInt(t.valueUsdc)), 0n) : 0n
  const usdc = BigInt(f.usdc)
  return listed > usdc ? listed : usdc
}

/**
 * otto/mamoru#655: the figures of the money the status line and the idle note both name, worked out once from the operator's
 * view. `usdc` is Base's idle USDC alone (USDC only: another token counts for `rejoin`, nothing else): the home chain's of the
 * money map, nothing when the map has no home chain, the view's own `usdc` without a map.
 *  - `sav`: collected fees waiting for the savings deposit's sweep minimum, never more than Base's USDC.
 *  - `over`: what stays idle above the account's limit, from 0.10 USDC.
 *  - `vaultMin`: the smallest vault deposit of the plan (`engine.vaultMinUsdc`), or null (no vault, an older operator).
 */
function basics(f: FundingView) {
  const sw = f.engine?.savingsWait
  const homeChain = f.money?.chains.find((c) => c.chainId === BASE_SLEEVE.chainId)
  const usdcNow = f.money ? (homeChain ? homeChain.idle.reduce((a, t) => a + (t.token === 'USDC' && !t.held ? BigInt(t.amount) : 0n), 0n) : 0n) : BigInt(f.usdc)
  const swOk = !!sw && /^\d+$/.test(sw.pendingUsdc) && /^\d+$/.test(sw.floorUsdc)
  const savRead = swOk ? BigInt(sw.pendingUsdc) : 0n
  const sav = savRead < usdcNow ? savRead : usdcNow
  const idleAll = idleValue(f)
  const idle = idleAll > sav ? idleAll - sav : 0n
  const over = BigInt(f.exposure?.overUsdc ?? '0')
  const heldOver = over < idle ? over : idle
  const overAmt = heldOver >= MIN_ENTRY_USDC ? heldOver : 0n
  // Every token of Base, valued (what a range move left out of its range), and the same without a map.
  const homeAll = f.money ? (homeChain ? homeChain.idle.reduce((a, t) => a + (t.held ? 0n : BigInt(t.valueUsdc)), 0n) : 0n) : idleAll
  const vm = f.engine?.vaultMinUsdc
  const vaultMin = vm !== undefined && /^\d+$/.test(vm) && BigInt(vm) > 0n ? BigInt(vm) : null
  return { usdcNow, sav, savFloor: swOk ? BigInt(sw.floorUsdc) : 0n, idleAll, idle, overAmt, homeChain, homeAll, vaultMin, cap: f.exposure ? usdPlain(f.exposure.capUsdc) : '' }
}

/**
 * The accounting of the idle money, once: each reason takes its part of Base's idle USDC (less the pending savings and what is
 * over the limit), in the order there is: the engine's waits (added up by reason), the cash kept for a purchase of the held
 * token. A range move then takes the rest of Base (tokens too): it is rejoining, and does not wait for a minimum. What is
 * left in USDC, above zero and under the smallest vault deposit, waits to reach it (`floorAmt`); at or above it, or without
 * the field, it is not placed yet. Nothing names more than is there now. A renewal is the owner's: its sentence is said by the
 * line before this, and here it only takes its money, first of all, so that money is named once.
 */
function ledger(f: FundingView, rejoin: string | null) {
  const b = basics(f)
  const { sav, idle, overAmt, homeAll, vaultMin } = b
  const waitsAll = f.engine?.waiting ?? []
  // otto/mamoru#618 (spec 020 HB-19): what is left to buy or to sell of the held token.
  const hold = waitsAll.find((w) => w.hold && BigInt(w.amountUsdc) >= MIN_ENTRY_USDC)
  // otto/mamoru#128, #549: money held back on purpose says why, so a still account never looks stopped. A renewal is the
  // owner's sentence, said by the line before this: here it only takes its money, first of all, so that money is named once.
  const renewals = waitsAll.filter((w) => !w.hold && w.code === 'DECIDE_WAIT_RENEWAL' && BigInt(w.amountUsdc) >= MIN_ENTRY_USDC)
  const waits = waitsAll.filter((w) => !w.hold && w.code !== 'DECIDE_WAIT_RENEWAL' && BigInt(w.amountUsdc) >= MIN_ENTRY_USDC)
  const reasons: { amount: bigint; text: string }[] = []
  const free = b.usdcNow > sav ? b.usdcNow - sav : 0n
  let usdc = free > overAmt ? free - overAmt : 0n
  let budget = idle - overAmt
  let base = homeAll > sav ? homeAll - sav : 0n
  base = base > overAmt ? base - overAmt : 0n
  const take = (a: bigint) => {
    const t = a < usdc ? (a < budget ? a : budget) : usdc < budget ? usdc : budget
    usdc -= t
    budget -= t
    base = base > t ? base - t : 0n
    return t
  }
  take(renewals.reduce((a, w) => a + BigInt(w.amountUsdc), 0n))
  // The cash kept for a purchase that waits for the owner is spoken for too.
  const holdCash = (h: NonNullable<typeof hold>) => {
    const trade = BigInt(h.amountUsdc)
    const vaultsPay = f.positions.filter((p) => p.vault).reduce((a, p) => a + BigInt(p.valueUsdc ?? p.amountUsdc), 0n)
    const cash = h.keptUsdc !== undefined && /^\d+$/.test(h.keptUsdc) ? BigInt(h.keptUsdc) : trade > vaultsPay ? trade - vaultsPay : 0n
    return cash < trade ? cash : trade
  }
  if (hold?.code === 'DECIDE_WAIT_RENEWAL' && hold.hold === 'buy') take(holdCash(hold))
  const depthFall = (code: string) => (code === 'DECIDE_WAIT_DEPTH' || code === 'REMOTE_DEPTH_BELOW_BUDGET' ? 'depth' : code === 'DECIDE_ENTRY_PAUSED_FALL' ? 'fall' : null)
  if (waits.length > 1 && waits.every((w) => depthFall(w.code) !== null)) {
    const kinds = new Set(waits.map((w) => depthFall(w.code)))
    const why = kinds.size > 1 ? homeCopy.whyManyBoth : kinds.has('depth') ? homeCopy.whyManyDepth : homeCopy.whyManyFall
    const sum = take(waits.reduce((a, w) => a + BigInt(w.amountUsdc), 0n))
    if (sum >= MIN_ENTRY_USDC) reasons.push({ amount: sum, text: homeCopy.waits(usd(sum), homeCopy.whyMany(waits.length, why)) })
  } else {
    // Two waits with the same reason are one: added up by reason, then compared. A code the page has no words for takes
    // nothing: its money stays in the USDC that is left, which is "not placed yet" from the minimum up and, under the
    // minimum, waits to reach it.
    const byWhy = new Map<string, bigint>()
    for (const w of waits) {
      const why = whyOfWait(w.code, w.pool)
      if (why) byWhy.set(why, (byWhy.get(why) ?? 0n) + BigInt(w.amountUsdc))
    }
    for (const [why, sum] of byWhy) {
      const amount = take(sum)
      if (amount >= MIN_ENTRY_USDC) reasons.push({ amount, text: homeCopy.waits(usd(amount), why) })
    }
  }
  // A purchase of the held token: its sentence is the trade's own (the amount is the trade, not idle money). It takes from
  // the idle USDC only the cash kept for it: the operator says how much (`keptUsdc`); an older one does not, and then the
  // vaults are taken to pay first.
  if (hold && hold.code !== 'DECIDE_WAIT_RENEWAL') {
    const trade = BigInt(hold.amountUsdc)
    if (hold.hold === 'buy') take(holdCash(hold))
    reasons.push({ amount: trade, text: homeCopy.waitHold(hold.hold!, usd(trade), marketOf(hold.pool), holdWhy(hold.code)) })
  }
  // A range move of the last hours took the rest of Base's money (tokens too) out of its range: it rejoins the pool.
  if (rejoin !== null) {
    const r = base < budget ? base : budget
    budget -= r
    usdc = usdc > r ? usdc - r : 0n
    base -= r
    if (r >= MIN_ENTRY_USDC) reasons.push({ amount: r, text: homeCopy.waits(usd(r), homeCopy.whyRejoin(pairOf(rejoin))) })
  }
  // The USDC that is left, under the smallest vault deposit, cannot be placed: it waits to reach it.
  const floorAmt = vaultMin !== null && usdc > 0n && usdc < vaultMin ? usdc : 0n
  budget -= floorAmt
  if (floorAmt >= MIN_ENTRY_USDC) reasons.push({ amount: floorAmt, text: homeCopy.waits(usd(floorAmt), homeCopy.whyFloor(usd(vaultMin!))) })
  if (f.engine?.savingsWait && sav >= MIN_ENTRY_USDC) reasons.push({ amount: sav, text: homeCopy.waits(usd(sav), homeCopy.whyFloor(usd(b.savFloor))) })
  return { ...b, reasons, budget, floorAmt, hold, waits }
}

/** The figures the idle note under Positions names, the same as the status line's (`rejoin`: the pool of a recent range move). */
export function idleFacts(f: FundingView, rejoin: string | null = null) {
  const b = basics(f)
  return { sav: b.sav, savFloor: b.savFloor, overAmt: b.overAmt, cap: b.cap, vaultMin: b.vaultMin, floorAmt: ledger(f, rejoin).floorAmt }
}

/**
 * What the engine of a running account says between operations, and its tier; null when it is not running. First that
 * applies: placing, a reading missing, what only the owner ends (a renewal, then the limit), then the one shape of
 * otto/mamoru#655 (Ot, 30 Dec): `{state} {amount} USDC waits {why}. Next check at {HH:MM}.`
 *  - state: "Your money is working." with at least 95% of the money placed, nothing otherwise. What waits under a savings
 *    minimum (collected fees, Base's idle USDC under the smallest vault deposit) does not count against the 95%.
 *  - the middle sentence only from 0.10 USDC up, one only: the largest reason (the engine's waits, the minimum, rejoining a
 *    pool, money in flight, a token left to buy or sell, a position out of range by its value). Every idle amount is counted
 *    once (see `ledger`). What no reason covers, from 0.10 USDC up, is "not placed yet": the fact alone.
 * `rejoin`: the pool of a range move of the last hours, so money left out of its new range is named as rejoining it.
 * `crossingSaid`: the money between two networks has its own row or line (otto/mamoru#692), so where it is the largest reason none is named here.
 */
export function engineStatus(f: FundingView, rejoin: string | null = null, crossingSaid = false): EngineStatus | null {
  if (!f.active || !f.engine) return null
  const b = basics(f)
  const { usdcNow, sav, idleAll, idle, overAmt, cap } = b
  const putting = usdcNow - sav
  if (f.engine.placing) return { line: putting >= MIN_ENTRY_USDC ? homeCopy.putting(usd(putting)) : homeCopy.placing, tier: 'acting' }
  // otto/mamoru#212: past the cap (counted across networks) new money stays idle; gains on what is placed are kept.
  if (f.exposure?.peerUnavailable) return { line: homeCopy.peerUnread, tier: 'waiting' }
  if (f.exposure?.vaultUnavailable) return { line: homeCopy.vaultUnread, tier: 'waiting' }
  const next = f.engine.nextReviewAt ? hhmm(f.engine.nextReviewAt) : null
  const checked = !next && f.engine.reviewedAt ? hhmm(f.engine.reviewedAt) : null
  const check = next ? homeCopy.nextCheck(next) : checked ? homeCopy.checkedAt(checked) : ''
  const joined = (...parts: string[]) => parts.filter(Boolean).join(' ')
  const waitsAll = f.engine.waiting ?? []
  const holdOwner = waitsAll.find((w) => w.hold && BigInt(w.amountUsdc) >= MIN_ENTRY_USDC)
  // Only the owner ends these, so they are said before anything that ends on its own; a renewal before the limit, which
  // stays under Positions (the idle note).
  if (holdOwner?.code === 'DECIDE_WAIT_RENEWAL') return { line: joined(homeCopy.waitHold(holdOwner.hold!, usd(BigInt(holdOwner.amountUsdc)), marketOf(holdOwner.pool), holdWhy(holdOwner.code)), check), tier: 'waiting' }
  const renewal = waitsAll.filter((w) => !w.hold && w.code === 'DECIDE_WAIT_RENEWAL' && BigInt(w.amountUsdc) >= MIN_ENTRY_USDC)
  if (renewal.length) {
    // Never more than Base's USDC now; when less than 0.10 is left the sentence stays, without the amount.
    const named = renewal.reduce((a, w) => a + BigInt(w.amountUsdc), 0n)
    // The engine's renewal (a purchase of the held token, its `due`) is not limited by the account's limit, so it can name money
    // that is also over it: that part is the limit's, said under Positions, and is not counted twice.
    const free = usdcNow > sav ? usdcNow - sav : 0n
    const room = free > overAmt ? free - overAmt : 0n
    const shown = named < room ? named : room
    return { line: joined(shown >= MIN_ENTRY_USDC ? homeCopy.waitRenewal(usd(shown)) : homeCopy.waitRenewalNone, check), tier: 'waiting' }
  }
  if (overAmt > 0n) return { line: homeCopy.overLimit(usd(overAmt), cap), tier: 'waiting' }

  const { reasons, budget, floorAmt, hold, waits } = ledger(f, rejoin)
  // What the money map lists in flight (only its rows; a gap the map does not explain is not called a transfer).
  const moving = (f.money?.inFlight ?? []).filter((t) => t.stage !== 'failed' && t.stage !== 'minted' && /^\d+$/.test(t.amountUsdc)).reduce((a, t) => a + BigInt(t.amountUsdc), 0n)
  if (moving >= MIN_ENTRY_USDC) reasons.push({ amount: moving, text: crossingSaid ? '' : homeCopy.waits(usd(moving), homeCopy.whyBridge) })
  // Any network's position out of range keeps the working state away; its hold code is read only on the account's own chain.
  // otto/mamoru#402: the precise codes DECIDE_RANGE_WAIT / _WEEKLY_CAP / _EXIT_ONLY read as the generic line, as on the row.
  // It competes by its value with the other reasons (otto/mamoru#655).
  const outs = f.positions.filter((p) => !p.inRange && !p.vault)
  const valueOf = (p: FundingView['positions'][number]) => BigInt(p.valueUsdc ?? p.amountUsdc)
  const out = outs.reduce<(typeof outs)[number] | undefined>((m, p) => (m === undefined || valueOf(p) > valueOf(m) ? p : m), undefined)
  if (out) {
    const code = holdsApply(out as { chainId?: number }, BASE_SLEEVE.chainId) ? f.engine.rangeHolds?.find((h) => h.tokenId === out.tokenId)?.code : undefined
    // EXIT_ONLY is named too: the generic line would promise a re-entry that is not planned.
    const shown = code && (RANGE_HOLD_COPY_CODES.has(code) || code === 'DECIDE_RANGE_EXIT_ONLY') ? code : undefined
    reasons.push({ amount: valueOf(out), text: homeCopy.heldLine(pairOf(out.pool, out.amounts), shown) })
  }

  // otto/mamoru#549 r2 (Ot, 8 Dec): working only with at least 95% of the money placed. The whole is the money map's
  // total when the operator sends one (every network and what is in flight between them), else placed + idle.
  // otto/mamoru#618: a token held on purpose is where the owner wants it, so it counts as placed.
  const kept = (f.idle ?? []).reduce((a, t) => a + (t.held ? BigInt(t.valueUsdc) : 0n), 0n)
  const placed = f.positions.reduce((a, p) => a + (p.valueUsdc !== undefined ? BigInt(p.valueUsdc) : BigInt(p.amountUsdc)), kept)
  const mapTotal = f.money && /^\d+$/.test(f.money.totalUsdc) ? BigInt(f.money.totalUsdc) : 0n
  const total = mapTotal > placed + idleAll ? mapTotal : placed + idleAll
  // An older view lists no idle tokens and values no cbBTC here: cbBTC outside a position is no gap to name, nor all working.
  const unlisted = !f.idle && BigInt(f.cbbtc) > 0n
  // What nothing explains (the total less what is placed, idle and moving) is not placed yet, with what no reason took (a code with no words included).
  const gap = unlisted ? 0n : total - placed - idleAll - moving > 0n ? total - placed - idleAll - moving : 0n
  const notPlaced = budget + gap
  const main = reasons.reduce<{ amount: bigint; text: string } | null>((m, r) => (m === null || r.amount > m.amount ? r : m), null)
  // A reason wins a tie; the fact alone speaks when it is the larger amount, so nothing from 0.10 USDC up is left unnamed.
  const plain = notPlaced >= MIN_ENTRY_USDC && (main === null || notPlaced > main.amount)
  const reasonLine = plain ? homeCopy.notPlaced(usd(notPlaced)) : main ? main.text : ''
  // Nothing placed is no cruise: the panel says so on its own (nothingPlaced). A token without a price is said beside the
  // total; a few wei of a priced token value at 0 and are rounding, so value 0 alone is not read as unpriced here.
  if (!main && !plain && (f.positions.length === 0 || unlisted) && idle < MIN_ENTRY_USDC && waits.length === 0 && !hold) return null
  if (!main && !plain && unlisted) return null
  // otto/mamoru#655 (Ot, 30 Dec): what waits under a savings minimum is not apart: it cannot be placed yet.
  const exempt = sav + floorAmt
  const apart = total - placed > exempt ? total - placed - exempt : 0n
  const working = f.positions.length > 0 && !out && !unlisted && apart * 100n <= total * 5n
  const line = joined(working ? homeCopy.mostlyWorking : '', reasonLine, check)
  return line ? { line, tier: working ? 'working' : 'waiting' } : null
}

/** otto/mamoru#549: the line Working capital and Portfolio show: the plan or step in flight, else the engine's. */
export function shownStatus(plan: Plan | null, f: FundingView, rejoin: string | null = null, crossingSaid = false): EngineStatus | null {
  if (plan) return { line: plan.line, tier: 'acting' }
  const step = crossingSaid && f.progress?.bridge ? null : progressLine(f.progress)
  return step ? { line: step, tier: 'acting' } : engineStatus(f, rejoin, crossingSaid)
}

/** otto/mamoru#682: what the owner just asked for, until the reading that has it. Never that it stopped: that waits for the account. */
export function askedStatus(ops: readonly OpView[], f: FundingView, /** It holds more or less than Mamoru starts with. */ held = false): EngineStatus | null {
  if (f.active && askedFor(ops, 'exit', f)) return { line: homeCopy.stopping, tier: 'acting' }
  if (f.active || !askedFor(ops, 'activate', f) || (held && waitsForMoney(ops))) return null
  return hasMoney(f) ? { line: homeCopy.starting, tier: 'acting' } : { line: homeCopy.startsWhen, tier: 'waiting' }
}

/** The status line's text alone (engineStatus). */
export function engineLine(f: FundingView, rejoin: string | null = null): string | null {
  return engineStatus(f, rejoin)?.line ?? null
}

/**
 * otto/mamoru#486 (mockup v32), #510: idle money is no longer a section. Under the positions, at most two lines: the fact
 * in ink (how much waits for the next move: everything outside a position, every chain, valued in USDC) and, on an account
 * that runs on Monad, the explanation smaller in stone (not a gas reserve: the Monad Safe keeps 2 MON apart for gas).
 * A token not priced yet is a notice in the tabs' frame (it changes what the total means). Nothing under dust is named.
 */
export function IdleNote({ s, monad = false, gasWei, facts }: { s: Split; monad?: boolean; /** otto/mamoru#549: the Base Safe's ETH, its gas reserve, on a running account; absent otherwise. */ gasWei?: string; /** otto/mamoru#655: the figures the status line names too (idleFacts): fees, idle USDC waiting for the vault minimum, USDC over the limit; absent without the engine's view. */ facts?: ReturnType<typeof idleFacts> }) {
  const unpriced = s.idleTokens.filter((t) => t.unpriced).map((t) => t.token)
  // otto/mamoru#549: the gas reserve is always in view on a running account (full transparency), empty included, apart
  // from the money and never called idle. `gasWei` absent: the account does not run yet, no reserve to speak of.
  const gas = gasWei !== undefined && /^\d+$/.test(gasWei) ? formatUnits(gasWei, 'ETH') : null
  const gasLine = gasWei !== undefined ? homeCopy.gasReserve(gas, monad) : null
  // An unpriced token is named even when nothing priced is idle: it is money, just not counted yet.
  // otto/mamoru#655: the same figures, and the same reasons, as the status line (idleFacts). Each part has its own line; the
  // minimum is told only for Base's USDC that is left under it, never for money that waits for gas, an approval or the limit.
  const sav = facts ? facts.sav : 0n
  const savShown = sav >= DUST_USDC
  const floorShown = facts !== undefined && facts.floorAmt >= DUST_USDC
  const overShown = facts !== undefined && facts.overAmt >= DUST_USDC
  const rest = s.idle - sav - (floorShown ? facts!.floorAmt : 0n) - (overShown ? facts!.overAmt : 0n)
  const idleShown = rest >= DUST_USDC || unpriced.length > 0
  if (!idleShown && !gasLine && !savShown && !floorShown && !overShown) return null
  return (
    <div className="wc-idle" data-testid="idle-note">
      {floorShown ? (
        <p className="wc-idle-l1" data-testid="idle-floor">
          <MaskText text={homeCopy.idleFloor(usd(facts!.floorAmt), usd(facts!.vaultMin!))} amount={usd(facts!.floorAmt)} />
        </p>
      ) : null}
      {overShown ? (
        <p className="wc-idle-l1" data-testid="idle-over">
          <MaskText text={homeCopy.overLimit(usd(facts!.overAmt), facts!.cap)} amount={usd(facts!.overAmt)} />
        </p>
      ) : null}
      {idleShown ? (
        <p className="wc-idle-l1">
          <MaskText text={homeCopy.idleNote(usd(rest > 0n ? rest : 0n))} amount={usd(rest > 0n ? rest : 0n)} />
          {homeCopy.idleWaits}
        </p>
      ) : null}
      {savShown ? (
        <p className="wc-idle-l1" data-testid="savings-wait">
          <MaskText text={homeCopy.savingsWait(usd(sav), usd(facts!.savFloor))} amount={usd(sav)} />
        </p>
      ) : null}
      {gasLine ? (
        <p className="wc-idle-l2" data-testid="gas-reserve">
          {gasLine}
        </p>
      ) : null}
    </div>
  )
}

/** "29 Nov 09:12" (prototype v23): day, short month and the 24-hour time, in the owner's time zone. */
const WHEN = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false })
export function historyWhen(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const p = Object.fromEntries(WHEN.formatToParts(d).map((x) => [x.type, x.value]))
  return `${p.day} ${p.month} ${p.hour}:${p.minute}`
}

/** The USDC a row moved as the table writes it: "+0.58", "−100.00", "40.00"; empty when none. */
export function historyUsdc(r: HistoryRow): string {
  if (!r.usdc) return ''
  return `${r.usdc.sign === '-' ? '−' : r.usdc.sign}${usd(r.usdc.amount)}`
}

/** otto/mamoru#471: the account's operations as CSV (History's ↓ DOWNLOAD), every row whatever the filter. */
export function historyCsv(rows: readonly HistoryRow[], explorer: (tx: string) => string): string {
  // A text cell that a spreadsheet would read as a formula starts with a quote; a negative amount stays a number.
  const safe = (v: string) => (/^(\s*[=+\-@]|[\t\r\n])/.test(v) && !/^-\d+(\.\d+)?$/.test(v) ? `'${v}` : v)
  const cell = (raw: string) => {
    const v = safe(raw)
    return /[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v
  }
  const lines = [['when', 'bucket', 'what happened', 'detail', 'usdc', 'tx'].join(',')]
  for (const r of rows) lines.push([r.at, BUCKET_LABEL[r.bucket], r.text, r.detail ?? '', r.usdc ? `${r.usdc.sign === '-' ? '-' : ''}${usd(r.usdc.amount).replace(/,/g, '')}` : '', r.txHash ? explorer(r.txHash) : ''].map(cell).join(','))
  return `${lines.join('\n')}\n`
}

/** otto/mamoru#510: History shows 10 rows, then SHOW OLDER adds 10 more each time. */
export const HISTORY_PAGE = 10

/**
 * The rows History lists, in their order: the first `shown` of the (filtered) history, newest first, and every row still
 * waiting or needing the owner (a retry is never hidden behind SHOW OLDER); `more` when older ones wait.
 */
export function historyPage<T extends { tone?: HistoryRow['tone'] }>(rows: readonly T[], shown: number): { page: T[]; more: boolean } {
  const page = rows.filter((r, i) => i < shown || (r.tone !== undefined && r.tone !== 'done'))
  return { page, more: rows.length > page.length }
}

function DownloadMark() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
      <path d="M8 2v8M4.5 6.5 8 10l3.5-3.5M2.5 13.5h11" />
    </svg>
  )
}

/**
 * otto/mamoru#471 (prototype v23), #510 (prototype v24): the History tab. The bucket filters and ↓ DOWNLOAD over the
 * whole history, then the table WHEN · BUCKET · WHAT HAPPENED · USDC (no TX column: a row opens its detail, which links the
 * transaction), 10 rows then SHOW OLDER ↓ and "Showing N of M". One line per operation; what each row says is
 * lib/history.ts's (otto/mamoru#472).
 */
export function History({ ops, onRetry, canRetry = () => true, loaded = true, pending = false, live = null, choices, owed }: { ops: OpView[]; /** otto/mamoru#682: a failure that is still to be said. */ owed?: (op: OpView) => boolean; /** otto/mamoru#617: what the owner chose. */ choices?: readonly StrategyChoiceView[]; onRetry?: (kind: Retried, op: OpView) => void; canRetry?: (kind: Retried) => boolean | null; loaded?: boolean; /** otto/mamoru#517 (6): the first read is on its way: the tabs' one loading look. */ pending?: boolean; /** otto/mamoru#486: the move shown as a plan in Working capital, left out here until done. */ live?: string | null }) {
  const when = useDayLabel()
  const chain = useChain()
  // otto/mamoru#219: a range move is one entry, and any entry opens its detail (reason, cost, range, transactions).
  // otto/mamoru#472: each row says its bucket, what happened and a detail line; internal steps are hidden.
  const rows = historyRows(ops, { chainName: chain.name, live, ...(choices ? { choices } : {}), ...(owed ? { owed } : {}) })
  // otto/mamoru#486 (12): the amounts in each row (sentence, detail line, USDC column) follow the masked total.
  const maskText = useMaskText()
  const [openId, setOpenId] = useState<string | null>(null)
  const [filter, setFilter] = useState<HistoryBucket | 'all'>('all')
  const [shown, setShown] = useState(HISTORY_PAGE)
  const topRef = useRef<HTMLElement>(null)
  // otto/mamoru#682: a row that is being sent keeps its name when its operation comes.
  const nameOf = (r: HistoryRow) => (r.entry.type === 'op' && r.entry.op.opId === r.id ? rowKey(r.entry.op) : r.id)
  const opened = openId ? rows.find((r) => nameOf(r) === openId)?.entry : undefined
  const head = opened ? detailHead(opened) : null
  // #235: an event that lands while the page is open glows once; what the first completed read returned does not.
  // The baseline waits for that read (`loaded`), so an account's past events never arrive as new ones.
  const seen = useRef<Set<string> | null>(null)
  // Until when each arrival glows: the class outlives the render that found it, or the next poll would cut it short.
  const glowUntil = useRef(new Map<string, number>())
  const now = Date.now()
  if (seen.current === null) {
    if (loaded) seen.current = new Set(rows.map(nameOf))
  } else for (const r of rows) if (!seen.current.has(nameOf(r)) && !glowUntil.current.has(nameOf(r))) glowUntil.current.set(nameOf(r), now + 2000)
  const fresh = new Set([...glowUntil.current].filter(([, until]) => until > now).map(([id]) => id))
  useEffect(() => {
    if (seen.current) for (const r of rows) seen.current.add(nameOf(r))
  })
  const download = () => downloadText(`mamoru-history-${new Date().toISOString().slice(0, 10)}.csv`, historyCsv(rows, (tx) => explorerTx(chain, tx)), 'text/csv')
  const tools = (
    <div className="hist-tools">
      <div className="hist-chips" role="group" aria-label={homeCopy.historyFilter}>
        {(['all', ...HISTORY_BUCKETS] as const).map((b) => (
          <button
            key={b}
            type="button"
            className={filter === b ? 'on' : undefined}
            aria-pressed={filter === b}
            onClick={() => {
              setFilter(b)
              setShown(HISTORY_PAGE)
            }}
          >
            {b === 'all' ? homeCopy.historyAll : BUCKET_LABEL[b]}
          </button>
        ))}
      </div>
      <button type="button" className="hist-dl" onClick={download} disabled={!rows.length} data-testid="history-download">
        <DownloadMark />
        {homeCopy.download}
      </button>
    </div>
  )
  // otto/mamoru#517 (6): the first read on its way: the same skeleton as every other tab.
  if (!rows.length && pending) return <TabSkeleton />
  // Nothing to list yet: the filters and download, with nothing under them.
  if (!rows.length)
    return (
      <section className="panel panel-static panel-v2 history-panel" data-testid="history">
        {tools}
      </section>
    )
  const listed = filter === 'all' ? rows : rows.filter((r) => r.bucket === filter)
  const { page, more } = historyPage(listed, shown)
  // A row that needs the owner again keeps its retry, under the sentence now that the TX column is gone.
  const retryOf = (op: OpView | null) =>
    op && needsRetry(op) && onRetry && !(op.strategyMove && chosenSince(op, choices ?? [])) ? <AgainButton on={canRetry(againOf(op))} onAgain={() => onRetry(againOf(op), op)} className=" hist-retry" /> : null
  return (
    <>
      <section ref={topRef} className="panel is-open panel-static panel-v2 history-panel" data-testid="history" data-open="true">
        {tools}
        <div className="panel-body">
          <div className="panel-inner">
        <div className="hist-cols" aria-hidden="true">
          <span>{homeCopy.colWhen}</span>
          <span>{homeCopy.colBucket}</span>
          <span>{homeCopy.colWhat}</span>
          <span className="r">USDC</span>
        </div>
        <ol className="hist-list">
          {page.map((r, i) => {
            const e = r.entry
            const op = e.type === 'op' && e.op.opId === r.id ? e.op : null
            const amount = historyUsdc(r)
            return (
              <li
                key={nameOf(r)}
                data-testid={e.type}
                data-tone={r.tone}
                data-bucket={r.bucket}
                style={{ ['--i' as string]: Math.min(i, 8) }}
                className={`op-row hist-row${fresh.has(nameOf(r)) ? ' is-new' : ''}`}
              >
                <time className="hist-when" dateTime={r.at}>
                  {when(r.at, historyWhen(r.at))}
                </time>
                <span className="hist-bucket">
                  <span className="sr-only">{homeCopy.colBucket} </span>
                  <span className={`hist-tag hist-tag-${r.bucket}`}>{BUCKET_LABEL[r.bucket]}</span>
                </span>
                <span className="hist-whatc">
                  {/* otto/mamoru#517 (5): a move of several steps says only how many; its steps are in the sheet it opens. */}
                  <button type="button" className={`row-open hist-what${r.tone === 'done' ? '' : ' text-stone'}`} onClick={() => setOpenId(nameOf(r))} aria-haspopup="dialog">
                    <span className={`hist-tag hist-tag-m hist-tag-${r.bucket}`} aria-hidden="true">
                      {BUCKET_LABEL[r.bucket]}
                    </span>
                    <MaskText text={r.text} />
                    {r.detail ? (
                      <span className={`hist-detail${r.steps ? ' hist-steps-x' : ''}`} data-testid="op-detail">
                        {r.steps ? <span className="hist-sev">{r.detail}</span> : <MaskText text={r.detail} />}
                      </span>
                    ) : null}
                    {/* The whole row takes the finger (press.css). */}
                    <span className="row-hit" aria-hidden="true" />
                  </button>
                  {retryOf(op)}
                </span>
                <span className={`hist-usdc${r.usdc?.sign === '+' ? ' pos' : r.usdc?.sign === '-' ? ' neg' : ''}`}>
                  {amount ? (
                    <>
                      <span className="sr-only">USDC </span>
                      <Fig text={amount} />
                    </>
                  ) : null}
                </span>
              </li>
            )
          })}
        </ol>
        <div className="hist-foot">
          {/* otto/mamoru#517 (prototype v26f): SEE MORE adds 10 rows while older ones wait; SHOW LESS, once expanded, folds
              back to the first 10 and brings the top of History into view. */}
          {more || shown > HISTORY_PAGE ? (
            <div className="hist-mores">
              {more ? (
                <button type="button" className="hist-more" onClick={() => setShown((n) => n + HISTORY_PAGE)} data-testid="history-more">
                  {homeCopy.seeMore}
                </button>
              ) : null}
              {shown > HISTORY_PAGE ? (
                <button
                  type="button"
                  className="hist-more"
                  onClick={() => {
                    setShown(HISTORY_PAGE)
                    topRef.current?.scrollIntoView({ behavior: reducedMotion() ? 'auto' : 'smooth', block: 'start' })
                  }}
                  data-testid="history-less"
                >
                  {homeCopy.showLess}
                </button>
              ) : null}
            </div>
          ) : null}
          <p className="hist-count" data-testid="history-count">
            {homeCopy.showing(page.length, listed.length)}
          </p>
        </div>
          </div>
        </div>
      </section>
      <Sheet open={!!opened} onClose={() => setOpenId(null)} kicker={head?.kicker ?? ''} title={maskText(head?.title ?? '')}>
        {opened ? <EntryDetail entry={opened} /> : null}
      </Sheet>
    </>
  )
}

/**
 * `onCancel`/`confirmLabel`/`confirmDisabled` are only passed by WithdrawDialog when prepare returned a
 * PriceDivergenceWarning (otto/mamoru#155): a calm "wait" next to the gated confirm, instead of the usual
 * single button. Every other caller omits them and gets exactly today's single centered confirm button.
 *
 * Security review on 1c54819: the buttons below call `onApprove()`/`onCancel()` with no arguments, never
 * `onClick={onApprove}` directly — a raw `onClick={onApprove}` would hand the button's click SyntheticEvent to
 * `onApprove` as its first argument. Every caller today passes an already-wrapped zero-arg closure, so this is
 * currently harmless either way, but `useOwnerAction`'s `approve(accept?)` takes an optional argument now
 * (otto/mamoru#155's acceptDivergence) — a future caller that forwards `flow.approve` unwrapped would leak the
 * event into it. Exported so a regression test can exercise this wiring directly.
 */
export function Review({
  lines,
  busy,
  error,
  onApprove,
  onCancel,
  cancelLabel,
  confirmLabel,
  confirmDisabled = false,
  scope,
  children,
}: {
  /** otto/mamoru#19: one plain line on what this signature does, said before the passkey prompt. */
  scope: ReactNode
  lines: string[]
  busy: string | null
  error: string | null
  onApprove: () => void
  onCancel?: () => void
  cancelLabel?: string
  confirmLabel?: string
  confirmDisabled?: boolean
  children?: ReactNode
}) {
  return (
    <div className="grid min-w-0 gap-3 [overflow-wrap:anywhere]" data-testid="review">
      {children}
      <p className="m-0 text-[0.95rem] leading-[1.45]" data-testid="sign-scope">
        {scope}
      </p>
      {lines.length ? (
        <ul className="m-0 grid gap-1 pl-5 text-[0.95rem]">
          {lines.map((l) => (
            <li key={l}>{l}</li>
          ))}
        </ul>
      ) : null}
      {error ? <p className="err">{error}</p> : null}
      <div className={onCancel ? 'mt-1 flex justify-between gap-2' : 'flex justify-end'}>
        {onCancel ? (
          <button type="button" className="cta" onClick={() => onCancel()} disabled={busy !== null}>
            {cancelLabel}
          </button>
        ) : null}
        <button type="button" className={onCancel ? 'chipbtn' : 'cta'} onClick={() => onApprove()} disabled={busy !== null || confirmDisabled}>
          {busy === 'signing' ? 'Waiting for passkey' : confirmLabel ?? homeCopy.confirm}
        </button>
      </div>
    </div>
  )
}

/** otto/mamoru#521 (Ot, 4 Dec): what Withdraw shows on an account with nothing in it: no form, the deposit instead. */
export function NothingToWithdraw({ onAdd }: { onAdd: () => void }) {
  return (
    <div className="grid gap-4" data-testid="withdraw-nothing">
      <p className="m-0 text-[1.05rem]">{homeCopy.nothingTitle}</p>
      <p className="m-0 text-stone">{homeCopy.nothingBody}</p>
      <div className="sheet-acts flex justify-end">
        <button type="button" className="tr-btn dark" onClick={onAdd} data-testid="withdraw-nothing-add">
          {homeCopy.add}
        </button>
      </div>
    </div>
  )
}

/** otto/mamoru#618 (spec 020 HB-14): the bitcoin a withdrawal sells, said before the owner signs. Nothing when it sells none. */
export function HeldSale({ held }: { held: TransferPlan['held'] }) {
  return held?.map((h) => (
    <p key={h.token} className="m-0 text-[0.95rem]" data-testid="withdraw-held">
      {homeCopy.sellsHeld(tokenAmount(h.amount, h.token, decimalsOf(h.token) ?? 18), h.token, usd(h.minimumUsdc))}
    </p>
  ))
}

/** otto/mamoru#680: the answer to an approval was lost. What is being looked for, and the way out: Home says the same, and what comes of it. */
function CheckingPane({ accountKey, kind, onClose }: { accountKey: string; kind: LostSend['kind']; onClose: () => void }) {
  const maskText = useMaskText()
  const l = useLostSends(accountKey).find((x) => x.kind === kind)
  return (
    <div className="grid gap-4" data-testid="checking" role="status">
      <p className="m-0 text-[1.05rem]">{lostCopy.checking(kind)}</p>
      {l ? <p className="m-0 font-mono text-[0.8rem] text-stone">{maskText(lostCopy.meta(l))}</p> : null}
      <div className="sheet-acts flex justify-end">
        <button type="button" className="cta" onClick={onClose}>
          {lostCopy.close}
        </button>
      </div>
    </div>
  )
}

/**
 * `savings` (otto/mamoru#202, the withdraw_tiers flag): what the Safe pays without unwinding (lib/withdraw-tiers.ts). Null
 * (flag off): today's screen, one Max, no path sent with the prepare. Null too for an account that holds bitcoin
 * (otto/mamoru#618): a withdrawal takes from both sides (spec 020 HB-14), and the savings path would take from one.
 */
export function WithdrawDialog({ accountKey, s, open, onClose, initialAmount = '', deployed = true, nothing = false, onAdd, savings = null, maxOff = false, guess = false, kept = null, ops = [] }: { /** otto/mamoru#682: whether the last withdrawal is in the figures is not known yet, so the most that there is is not either. An amount can be written. */ guess?: boolean; /** The account's history: what became of the withdrawal while its sheet is open. */ ops?: readonly OpView[]; /** otto/mamoru#682: opened on the figures of an earlier visit: how old they are. Nothing is filled in from them or prepared until this visit's are in; `off`, why there are none to withdraw from. */ kept?: { ago?: string; off?: string } | null; accountKey: string; s: Split; open: boolean; onClose: () => void; initialAmount?: string; deployed?: boolean; /** Nothing to withdraw: the empty state with the deposit, never the form. */ nothing?: boolean; onAdd?: () => void; savings?: bigint | null; /** otto/mamoru#682: that this account has the two Max is known from an earlier visit only: they keep their place, off, and the form is today's. */ maxOff?: boolean }) {
  const flow = useOwnerAction(accountKey, 'transfer', { atOnce: true })
  const two = savings !== null
  const tiers = two && !maxOff
  // The path the last prepare was sent with: what the review checks the plan against.
  const [sentTier, setSentTier] = useState<WithdrawTier | null>(null)
  const [amount, setAmount] = useState(initialAmount)
  const [to, setTo] = useState('')
  const [asset, setAsset] = useState<WithdrawAsset>('USDC')
  const [invalid, setInvalid] = useState<string | null>(null)
  // otto/mamoru#155: which PriceDivergenceWarning object the owner ticked, if any — the exact instance from a
  // prepare response, not its quoteId. Compared by reference against the current `divergence` below rather
  // than cleared explicitly, so any fresh prepare (a new amount, or a stale-rewarn) un-ticks it on its own: a
  // new prepare always returns a new object, so the acceptance never carries over even if an operator were to
  // reuse the same quoteId by mistake.
  const [acceptedWarning, setAcceptedWarning] = useState<PriceDivergenceWarning | null>(null)
  const dest = useDestination(to)
  const chain = useChain()
  const assetsQ = useWithdrawAssets(accountKey, open && !nothing)
  const options = withdrawOptions(assetsQ.data?.assets)
  const locale = detectLocale()
  const close = () => {
    flow.reset()
    setInvalid(null)
    setAcceptedWarning(null)
    setSentTier(null)
    onClose()
  }
  // otto/mamoru#202: any change to the amount, recipient or asset drops the last answer (a SAVINGS_SHORT and its
  // "Take it from everything"), so nothing on screen refers to an earlier request.
  const edit =
    <T,>(set: (v: T) => void) =>
    (v: T) => {
      set(v)
      // Flag off: the form behaves as it always did.
      if (tiers && (flow.error !== null || sentTier !== null)) {
        flow.reset()
        setSentTier(null)
      }
    }
  const send = async (tier: WithdrawTier | ((raw: bigint) => WithdrawTier) | null) => {
    // otto/mamoru#135: no local check against `s.total`, which can be behind a deposit. prepareTransfer reads
    // the chain, and its refusal (INSUFFICIENT_FUNDS -> humanMessage below) is what the amount field shows.
    const r = withdrawRequest({ raw: parseUsdc(amount), dest, asset, available: !!options.find((o) => o.asset === asset)?.available }, tier)
    if ('invalid' in r) return setInvalid(r.invalid)
    setInvalid(null)
    setSentTier(r.body.tier ?? null)
    await flow.prepare(r.body)
  }
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (kept) return
    await send(tiers ? (raw) => pickTier(raw, savings) : null)
  }
  // otto/mamoru#202: after SAVINGS_SHORT, only on the owner's tap: what is on screen now, on the everything path.
  const takeFromEverything = () => send('all')
  const short = tiers && sentTier === 'savings' ? savingsShortMessage(flow.error) : null
  const error = flow.error ? short ?? humanMessage(flow.error, s.maxWithdraw) : null
  // otto/mamoru#202: fail closed. A savings-path prepare must never come back with an unwind (an operator that ignores
  // the path would plan one): the review then says so and its confirm stays off.
  const unexpectedUnwind = tiers && sentTier === 'savings' && (flow.prepared?.reduce?.length ?? 0) > 0
  const typed = parseUsdc(amount)
  const path = tiers && typed !== null ? pickTier(BigInt(typed), savings) : null
  const maxes = two ? maxOptions(savings, s.maxWithdraw) : []
  const done = flow.result !== null
  const checking = flow.busy === 'checking'
  const divergence = flow.prepared?.divergence

  return (
    <Modal open={open} onClose={close} title={homeCopy.withdraw} plain={!done && !checking && !!flow.prepared}>
      {checking ? (
        <CheckingPane accountKey={accountKey} kind="transfer" onClose={close} />
      ) : done ? (
        <div className="grid gap-4">
          <p className="m-0 text-[1.05rem]" role="status">
            {withdrawalLine(ops.find((o) => isRow(o, rowKey(flow.result!))) ?? flow.result!)}
          </p>
          <div className="sheet-acts flex justify-end">
            <button type="button" className="cta" onClick={close}>
              Done
            </button>
          </div>
        </div>
      ) : nothing && !flow.prepared ? (
        <NothingToWithdraw onAdd={onAdd ?? close} />
      ) : flow.prepared ? (
        <WithdrawReview
          amount={usdExactInput(BigInt(parseUsdc(amount) ?? '0'))}
          asset="USDC"
          address={dest.state === 'ok' ? dest.address : to.trim()}
          name={dest.state === 'ok' ? dest.name : null}
          chain={chain.name}
          scope={signatureCopy.withdraw(asset, { create: !deployed, fromPool: !!flow.prepared.reduce?.length })}
          busy={flow.busy}
          error={unexpectedUnwind ? tierCopy.unexpectedUnwind : error}
          onApprove={() => void flow.approve(acceptancePayload(divergence, acceptedWarning))}
          onCancel={close}
          cancelLabel={divergence ? waitLabel(locale) : undefined}
          confirmLabel={divergence ? withdrawAnywayLabel(locale) : undefined}
          confirmDisabled={unexpectedUnwind || transferConfirmDisabled(flow.busy, divergence, acceptedWarning)}
        >
          {flow.prepared.receive && flow.prepared.receive.asset !== 'USDC' ? (
            <div className="grid gap-1" data-testid="receive">
              <p className="m-0 flex items-center gap-2 text-[1.05rem]">
                <TokenMark symbol={flow.prepared.receive.asset} size={20} />
                {receiveLine(flow.prepared.receive)}
              </p>
              <p className="m-0 font-mono text-[0.8rem] text-stone">{flow.prepared.receive.route}</p>
            </div>
          ) : null}
          <HeldSale held={flow.prepared.held} />
          {divergence ? (
            <PriceDivergenceNotice
              warning={divergence}
              accepted={acceptedWarning === divergence}
              onAcceptedChange={(v) => setAcceptedWarning(v ? divergence : null)}
              locale={locale}
            />
          ) : null}
        </WithdrawReview>
      ) : (
        <form className="grid gap-[0.55rem]" onSubmit={submit}>
          <div className={`grid ${two ? 'grid-cols-[auto_minmax(0,1fr)]' : 'grid-cols-[auto_minmax(0,1fr)_auto]'} items-stretch gap-2`}>
            <AssetPicker value={asset} options={options} onChange={edit(setAsset)} />
            <label className="relative block min-w-0">
              <span className="sr-only">Amount in USD</span>
              <span aria-hidden="true" className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-stone">
                $
              </span>
              <input className="field pl-7" value={amount} onChange={(e) => edit(setAmount)(e.target.value)} inputMode="decimal" placeholder="0.00" autoComplete="off" />
            </label>
            {two ? null : (
              <button type="button" className="chipbtn" disabled={!!kept || guess} onClick={() => setAmount(usdExactInput(s.maxWithdraw))}>
                Max
              </button>
            )}
          </div>
          {two ? (
            <div className={`grid gap-2 ${maxes.length > 1 ? 'sm:grid-cols-2' : ''}`} data-testid="withdraw-maxes">
              {maxes.map((m) => (
                <button key={m.tier} type="button" disabled={!!kept || maxOff || guess} className="chipbtn grid! h-auto! justify-items-start gap-[0.15rem] py-2! text-left" onClick={() => edit(setAmount)(usdExactInput(m.amount))} data-testid={`max-${m.tier}`}>
                  <span>{m.label}</span>
                  <span className="font-mono text-[0.72rem] font-normal tracking-[0.03em] text-stone normal-case">{guess ? homeCopy.eachBack : m.sub}</span>
                </button>
              ))}
            </div>
          ) : (
            <p className="m-0 text-[0.85rem] text-stone">{guess ? homeCopy.maxBack : `$${usd((s.maxWithdraw / 10_000n) * 10_000n)} available`}</p>
          )}
          {kept?.ago ? <p className="m-0 font-mono text-[0.8rem] text-stone">{kept.ago}</p> : null}
          {path ? (
            <p className="m-0 text-[0.85rem] text-stone" data-testid="withdraw-path" data-tier={path} aria-live="polite">
              {path === 'savings' ? tierCopy.pathSavings : tierCopy.pathEverything}
            </p>
          ) : null}
          {asset !== 'USDC' ? (
            <p className="m-0 flex items-center gap-2 text-[0.88rem]" data-testid="receive-estimate">
              <TokenMark symbol={asset} size={16} />
              You receive {asset === 'JPYC' ? 'JPY*' : asset}. Mamoru swaps on Uniswap and shows the quote before your passkey.
            </p>
          ) : null}
          <label className="mt-2 grid gap-[0.35rem] text-[0.88rem]">
            <span>To</span>
            <input className="field mono" value={to} onChange={(e) => edit(setTo)(e.target.value)} placeholder="0x… or name.eth" autoComplete="off" spellCheck={false} autoCapitalize="off" />
          </label>
          <p className="m-0 min-h-[1.3rem] font-mono text-[0.8rem] text-stone" aria-live="polite">
            {dest.state === 'resolving' ? 'Looking up name' : dest.state === 'ok' && dest.name ? <span title={dest.address}>→ {shortHex(dest.address)}</span> : dest.state === 'invalid' && to.trim().length > 3 ? <span className="text-alert-ink">{dest.message}</span> : null}
          </p>
          {invalid || error ? <p className="err">{invalid ?? error}</p> : kept?.off ? <p className="err">{kept.off}</p> : null}
          {short && !invalid ? (
            <div className="flex justify-start">
              <button type="button" className="chipbtn" onClick={() => void takeFromEverything()} disabled={flow.busy !== null} data-testid="take-from-everything">
                {tierCopy.takeFromEverything}
              </button>
            </div>
          ) : null}
          <div className="mt-1 sheet-acts flex justify-end">
            <button type="submit" className="cta" disabled={flow.busy !== null || dest.state === 'resolving' || !!kept}>
              {flow.busy === 'preparing' ? 'Preparing' : kept && !kept.off ? homeCopy.readingBalance : homeCopy.withdraw}
            </button>
          </div>
          {asset === 'JPYC' ? <p className="m-0 text-[0.78rem] text-stone">* {JPYT_CAPTION}</p> : null}
        </form>
      )}
    </Modal>
  )
}

/** otto/mamoru#682: what the sheet of Stop or Start says from its signature on: what it does, or that it failed once the history has it so. */
const askedLine = (result: OpView, ops: readonly OpView[], line: string): string => {
  const op = ops.find((o) => isRow(o, rowKey(result)))
  return op?.state === 'failed' ? failedLine(op) : line
}

function StopDialog({ accountKey, s, ops, open, onClose }: { accountKey: string; s: Split; ops: readonly OpView[]; open: boolean; onClose: () => void }) {
  const flow = useOwnerAction(accountKey, 'stop', { atOnce: true })
  const close = () => {
    flow.reset()
    onClose()
  }
  return (
    <Modal open={open} onClose={close} title={homeCopy.stop}>
      {flow.result ? null : (
        <>
          <p className="m-0 text-[0.88rem] text-stone">{usd(s.working)} USDC working</p>
          <p className="mt-2 mb-4 border border-[color-mix(in_srgb,#9b2c2c_55%,var(--color-wash))] bg-[color-mix(in_srgb,#9b2c2c_8%,var(--color-paper))] px-[0.7rem] py-[0.55rem] text-[0.88rem] leading-[1.4] text-alert-ink">
            {homeCopy.stopBody}
          </p>
        </>
      )}
      <div>
        {flow.busy === 'checking' ? (
          <CheckingPane accountKey={accountKey} kind="exit" onClose={close} />
        ) : flow.result ? (
          <div className="grid gap-4">
            <p className="m-0 text-[1.05rem]" role="status">
              {askedLine(flow.result, ops, homeCopy.stopping)}
            </p>
            <div className="sheet-acts flex justify-end">
              <button type="button" className="cta" onClick={close}>
                Done
              </button>
            </div>
          </div>
        ) : flow.prepared ? (
          <Review scope={signatureCopy.stop} lines={flow.prepared.tx.summary} busy={flow.busy} error={flow.error} onApprove={() => void flow.approve()} />
        ) : (
          <>
            {flow.error ? <p className="err mb-3">{flow.error}</p> : null}
            <div className="sheet-acts flex justify-end">
              <button type="button" className="cta" onClick={() => void flow.prepare()} disabled={flow.busy !== null}>
                {flow.busy === 'preparing' ? 'Preparing' : homeCopy.stop}
              </button>
            </div>
          </>
        )}
      </div>
    </Modal>
  )
}

function StartDialog({ accountKey, s, ops, open, onClose }: { accountKey: string; s: Split; ops: readonly OpView[]; open: boolean; onClose: () => void }) {
  const flow = useOwnerAction(accountKey, 'activate', { atOnce: true })
  const close = () => {
    flow.reset()
    onClose()
  }
  return (
    <Modal open={open} onClose={close} title={homeCopy.startAllocation}>
      {flow.result ? null : (
        <>
          <p className="m-0 text-[0.88rem] text-stone">{usd(s.idle)} USDC idle</p>
          <p className="mt-2 mb-4 text-[0.95rem]">{homeCopy.startBody}</p>
        </>
      )}
      <div>
        {flow.busy === 'checking' ? (
          <CheckingPane accountKey={accountKey} kind="activate" onClose={close} />
        ) : flow.result ? (
          <div className="grid gap-4">
            <p className="m-0 text-[1.05rem]" role="status">
              {askedLine(flow.result, ops, homeCopy.starting)}
            </p>
            <div className="sheet-acts flex justify-end">
              <button type="button" className="cta" onClick={close}>
                Done
              </button>
            </div>
          </div>
        ) : flow.prepared ? (
          <Review scope={<ActivateScope summary={flow.prepared.tx.summary} />} lines={flow.prepared.tx.summary} busy={flow.busy} error={flow.error} onApprove={() => void flow.approve()} />
        ) : (
          <>
            {flow.error ? <p className="err mb-3">{flow.error}</p> : null}
            <div className="sheet-acts flex justify-end">
              <button type="button" className="cta" onClick={() => void flow.prepare()} disabled={flow.busy !== null}>
                {flow.busy === 'preparing' ? 'Preparing' : homeCopy.startAllocation}
              </button>
            </div>
          </>
        )}
      </div>
    </Modal>
  )
}

/** The day an approval ends, as the v20 band writes it: "6 Dec"; the year only when it is not this one. */
export function approvalDay(validUntil: number): string {
  const d = new Date(validUntil * 1000)
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', ...(d.getFullYear() !== new Date().getFullYear() ? { year: 'numeric' } : {}) })
}

/**
 * Identity of the approval row: a renewal or an extension that lands changes the approval (a new end date, fewer
 * grants missing), so the row mounts afresh and offers the next approval instead of staying hidden on the last result.
 */
export function approvalRowKey(approval: NonNullable<FundingView['approval']>): string {
  return `${approval.validUntil}-${approval.missing ?? 0}${approval.usage ? `-${approval.usage.spent ? 'spent' : 'used'}` : ''}${approval.upgrade ? `-upgrade-${approval.upgradePolicy ?? ''}` : ''}${approval.paused ? '-paused' : ''}${approval.capRaise ? `-cap-${approval.capRaise.capUsdc}` : ''}`
}

/**
 * otto/mamoru#151 (GPT-6 review P1, round 2): a prepared renewal is shown and approved only while it is what the row
 * offers right now: the same kind (a move to another policy, or a renewal of the account's own) and the same policy
 * (`upgradePolicy` for a move, the account's `policyId` otherwise). A v4 move prepared before the v5 flag came on, or a
 * v5 move prepared before the flag went off, is dropped and prepared again; the operator refuses both as well
 * (APPROVAL_TARGET_CHANGED). A prepare from an operator that names neither is judged on what it does name.
 */
export function preparedFitsRow(approval: NonNullable<FundingView['approval']>, tx: { policyId?: string; move?: boolean }): boolean {
  const move = approval.upgrade === true
  if (tx.move !== undefined && tx.move !== move) return false
  const offered = move ? approval.upgradePolicy : approval.policyId
  if (tx.policyId !== undefined && offered !== undefined && tx.policyId !== offered) return false
  return true
}

/** The renew flow's prepared transaction while it fits the row; one that no longer does is dropped (the next tap prepares). */
function useFittingPrepared(approval: NonNullable<FundingView['approval']>, flow: ReturnType<typeof useOwnerAction>) {
  const fits = !flow.prepared || preparedFitsRow(approval, flow.prepared.tx)
  const { reset } = flow
  useEffect(() => {
    if (!fits) reset()
  }, [fits, reset])
  return fits ? flow.prepared : null
}

const USAGE_WHAT: Record<NonNullable<NonNullable<FundingView['approval']>['usage']>['action'], string> = { collect: 'collecting fees', rerange: 're-ranging', enter: 'adding money' }

/**
 * otto/mamoru#210: a move to v7 from an account already on Monad (v6): only Stable changes, so it is a plain renewal, not
 * the Monad screen. From v2-v5 the move to v7 also brings Monad, and takes the Monad screen like v6.
 */
function isVaultMove(approval: NonNullable<FundingView['approval']>): boolean {
  return isVaultTarget(approval.upgradePolicy) && isMultichainTarget(approval.policyId)
}

/** The row's title: an ended approval first, then a spent grant, a due renewal, a grant near its end, a missing grant. */
export function approvalTitle(approval: NonNullable<FundingView['approval']>): string {
  const u = approval.usage
  const usage = u ? (u.spent ? homeCopy.usageSpent : homeCopy.usageSoon)(USAGE_WHAT[u.action], u.pool ? pairLabel(u.pool) : 'its pools') : null
  if (approval.paused) return homeCopy.pausedTitle
  if (approval.expired) return homeCopy.renewEnded
  if (u?.spent) return usage!
  if (approval.renewDue) return homeCopy.renewSoon(approvalDay(approval.validUntil))
  if (usage) return usage
  if (approval.upgrade && isVaultMove(approval)) return homeCopy.upgradeVaultsTitle
  if (approval.upgrade && isMultichainTarget(approval.upgradePolicy)) return homeCopy.upgradeMonadTitle
  // otto/mamoru#212: grants still missing are added first, without accepting a raise; the raise is the next tap.
  if (approval.capRaise && !(approval.missing ?? 0)) return homeCopy.capRaiseTitle(usdPlain(approval.capRaise.capUsdc), usdPlain(approval.capRaise.signedUsdc))
  return approval.upgrade ? (approval.upgradePolicy?.includes('-v5') ? homeCopy.upgradeV5Title : homeCopy.upgradeTitle) : homeCopy.extendTitle
}

/**
 * A running account whose approval is in its last weeks, or over, or has a grant that used 80% of what it allows
 * (#149): one tap renews it, nothing is moved. Or one that lacks grants of its plan (left out to fit Base's gas cap):
 * one tap adds them. The renewal, when due, goes first. The row only says so; the approval itself is reviewed and
 * signed in the approval dialog, the same one Home opens on its own when a renewal is due (#176).
 */
export function ApprovalRow({ approval, onOpen, pos = null }: { approval: NonNullable<FundingView['approval']>; onOpen: () => void; /** otto/mamoru#470: its place among the signatures waiting. */ pos?: BannerPos | null }) {
  const monad = approval.upgrade === true && isMultichainTarget(approval.upgradePolicy) && !isVaultMove(approval) && !approval.renewDue && !approval.expired && !approval.usage && !approval.paused
  // otto/mamoru#470: the NEEDS YOUR SIGNATURE band; SIGN opens today's dialog for the case (the Monad one shows what changes).
  return <SignBanner opens testid="renew" sentence={approvalTitle(approval)} sub={monad ? homeCopy.upgradeMonadNote : homeCopy.renewNote} onSign={onOpen} pos={pos} />
}

/**
 * otto/mamoru#470: the signatures waiting, most urgent first: an approval that has stopped Mamoru (guardian pause, ended,
 * a grant spent), Start, the rest of Start's one approval (Ethereum), an approval running out (due, a grant near its
 * end), Leave Monad, then an approval that changes the mix (Monad, vault, new limits, a cap raise, missing grants).
 */
export type SignCase = 'approval' | 'stopped' | 'start' | 'one' | 'leave'
/** otto/mamoru#516: `stopped`, a stopped account's restart, comes after an approval that has stopped Mamoru, Start and its one approval, and before renewals due. */
export function signCases(c: { approval: NonNullable<FundingView['approval']> | null; stopped?: boolean; start: boolean; one: boolean; leave: boolean }): SignCase[] {
  const a = c.approval
  const stopped = !!a && (!!a.paused || !!a.expired || !!a.usage?.spent)
  const soon = !!a && !stopped && (!!a.renewDue || !!a.usage)
  const out: SignCase[] = []
  if (stopped) out.push('approval')
  if (c.start) out.push('start')
  if (c.one) out.push('one')
  if (c.stopped) out.push('stopped')
  if (soon) out.push('approval')
  if (c.leave) out.push('leave')
  if (a && !stopped && !soon) out.push('approval')
  return out
}

/** The dialog's title and one sentence under it, in the same order of precedence as the row's title. */
/** otto/mamoru#225: the approval dialog's title and lead in Spanish and Japanese; English is approvalHeading's own text. */
const headingCopy = {
  es: {
    what: { collect: 'cobrar comisiones', rerange: 'recentrar', enter: 'añadir dinero' },
    where: (pool: string | null) => (pool ? `en ${pool}` : 'en sus pools'),
    paused: { title: 'Una clave guardiana ha pausado Mamoru', lead: 'No está actuando en esta cuenta. Renovar su aprobación quita esa pausa: renueva solo si sabes por qué se pausó.' },
    expired: { title: 'La aprobación de Mamoru ha terminado', lead: 'Tu dinero sigue donde estaba. Renuévala para que Mamoru siga trabajando.' },
    spent: (what: string, where: string) => ({ title: `Mamoru ha dejado de ${what} ${where}`, lead: 'Ha usado todo lo que permite esta aprobación. Renovarla restablece sus límites, contando desde cero.' }),
    renew: "Renueva la aprobación de Mamoru",
    due: (day: string) => `Termina el ${day}. Renovarla mantiene a Mamoru trabajando para ti.`,
    near: (what: string, where: string) => ({ title: 'Renueva antes de que se agote un límite', lead: `Mamoru ha usado casi todo lo que esta aprobación permite para ${what} ${where}. Renueva ahora para que no se detenga.` }),
    capRaise: (cap: string, signed: string) => `Tu límite ahora es ${cap} USDC. Mamoru se mantiene en los ${signed} USDC que aprobaste hasta que renueves su aprobación.`,
    upgradeV5: 'Los límites de Mamoru tienen una versión nueva: solo opera cerca del precio de mercado y solo con las posiciones que abrió, amplía una posición que ya tiene en vez de abrir otra, y una clave guardiana puede pausarlo pero nunca mover fondos. Renueva su aprobación para activarlo.',
    upgrade: 'Ahora puedes poner límites más estrictos a Mamoru: solo operaría cerca del precio de mercado y solo con las posiciones que abrió. Renueva su aprobación para activarlo.',
    missing: { title: 'Deja que Mamoru trabaje en todos los pools', lead: 'Falta parte de la aprobación: en algunos pools Mamoru no puede recentrar ni cobrar comisiones hasta que la añadas.' },
  },
  ja: {
    what: { collect: '手数料の回収', rerange: 'レンジの再調整', enter: '資金の追加' },
    where: (pool: string | null) => (pool ? `${pool} での` : '各プールでの'),
    paused: { title: 'ガーディアン鍵が Mamoru を一時停止しています', lead: 'このアカウントでは動いていません。承認を更新すると一時停止は解除されます。理由が分かっている場合のみ更新してください。' },
    expired: { title: 'Mamoru の承認が終了しました', lead: '資金は元の場所にあります。Mamoru が動き続けられるよう、承認を更新してください。' },
    spent: (what: string, where: string) => ({ title: `Mamoru は${where}${what}を停止しました`, lead: 'この承認で許される分をすべて使いました。更新すると上限がゼロから数え直されます。' }),
    renew: 'Mamoru の承認を更新',
    due: (day: string) => `${day}に終了します。更新すると Mamoru は引き続き働きます。`,
    near: (what: string, where: string) => ({ title: '上限に達する前に更新', lead: `Mamoru は${where}${what}について、この承認で許される分の大半を使いました。止まらないよう、今すぐ更新してください。` }),
    capRaise: (cap: string, signed: string) => `上限が ${cap} USDC になりました。承認を更新するまで、Mamoru は承認済みの ${signed} USDC の上限内にとどまります。`,
    upgradeV5: 'Mamoru の上限に新しいバージョンがあります。市場価格の近くでのみ取引し、取引できるのは Mamoru が開いたポジションだけです。新しく開く代わりに Mamoru がすでに保有しているポジションに追加します。ガーディアン鍵は一時停止できますが、資金を動かすことはできません。承認を更新すると有効になります。',
    upgrade: 'Mamoru の上限をより厳しくできるようになりました。市場価格の近くでのみ取引し、取引できるのは Mamoru が開いたポジションだけになります。承認を更新すると有効になります。',
    missing: { title: 'すべてのプールで Mamoru を動かす', lead: '承認の一部が不足しています。一部のプールでは、追加するまで Mamoru はレンジの再調整や手数料の回収ができません。' },
  },
}

export function approvalHeading(approval: NonNullable<FundingView['approval']>, locale: Locale = 'en'): { title: string; lead: string } {
  if (locale !== 'en') return approvalHeadingIn(headingCopy[locale], approval)
  const u = approval.usage
  const what = u ? `${USAGE_WHAT[u.action]} in ${u.pool ? pairLabel(u.pool) : 'its pools'}` : ''
  if (approval.paused) return { title: 'A guardian key has paused Mamoru', lead: 'It is not acting on this account. Renewing its approval ends that pause: renew only if you know why it was paused.' }
  if (approval.expired) return { title: "Mamoru's approval has ended", lead: 'Your money is where it was. Renew it so Mamoru can keep working.' }
  if (u?.spent) return { title: `Mamoru has stopped ${what}`, lead: 'It used all that this approval allows. Renewing restores its limits, counted from zero.' }
  if (approval.renewDue) return { title: homeCopy.renewAskTitle, lead: `It ends on ${approvalDay(approval.validUntil)}. Renewing keeps Mamoru working for you.` }
  if (u) return { title: 'Renew before a limit runs out', lead: `Mamoru has used most of what this approval allows for ${what}. Renew now so that does not stop.` }
  if (approval.capRaise && !(approval.missing ?? 0)) return { title: homeCopy.renewAskTitle, lead: homeCopy.capRaiseTitle(usdPlain(approval.capRaise.capUsdc), usdPlain(approval.capRaise.signedUsdc)) }
  if (approval.upgrade) return { title: homeCopy.renewAskTitle, lead: approval.upgradePolicy?.includes('-v5') ? homeCopy.upgradeV5Title : homeCopy.upgradeTitle }
  return { title: 'Let Mamoru work in every pool', lead: 'Part of the approval is missing: in some pools Mamoru cannot re-range or collect fees until you add it.' }
}

/** The same order of cases as approvalHeading, in another language. */
function approvalHeadingIn(c: (typeof headingCopy)['es'], approval: NonNullable<FundingView['approval']>): { title: string; lead: string } {
  const u = approval.usage
  const what = u ? c.what[u.action] : ''
  const where = u ? c.where(u.pool ? pairLabel(u.pool) : null) : ''
  if (approval.paused) return c.paused
  if (approval.expired) return c.expired
  if (u?.spent) return c.spent(what, where)
  if (approval.renewDue) return { title: c.renew, lead: c.due(approvalDay(approval.validUntil)) }
  if (u) return c.near(what, where)
  if (approval.capRaise && !(approval.missing ?? 0)) return { title: c.renew, lead: c.capRaise(usdPlain(approval.capRaise.capUsdc), usdPlain(approval.capRaise.signedUsdc)) }
  if (approval.upgrade) return { title: c.renew, lead: approval.upgradePolicy?.includes('-v5') ? c.upgradeV5 : c.upgrade }
  return c.missing
}

/**
 * otto/mamoru#148: owners cannot be messaged, so an approval in its last weeks (or over) is asked for in a dialog
 * the moment Home opens, once per visit and per approval. The row at the top stays for whoever closes it.
 */
export function renewAskFor(f: FundingView | undefined, renewing: boolean): string | null {
  if (!f || !f.active || !f.approval || renewing) return null
  // #149: a grant that ran out of what its approval allows has stopped the engine there: asked like a due renewal.
  if (f.approval.usage?.spent) return `mamoru:renew-asked:${f.address}:${f.approval.validUntil}:spent`
  if (!f.approval.renewDue) return null
  return `mamoru:renew-asked:${f.address}:${f.approval.validUntil}`
}

/** Keys already asked in this page load: the guarantee holds even when storage is blocked. */
const askedThisLoad = new Set<string>()

type AskStorage = Pick<Storage, 'getItem' | 'setItem'>

/** Even reading `sessionStorage` can throw (a SecurityError getter when the browser denies it). */
function tabStorage(): AskStorage | null {
  return typeof sessionStorage === 'undefined' ? null : sessionStorage
}

export function askedBefore(key: string, storageOf: () => AskStorage | null = tabStorage): boolean {
  if (askedThisLoad.has(key)) return true
  askedThisLoad.add(key)
  try {
    const storage = storageOf()
    if (storage?.getItem(key)) return true
    storage?.setItem(key, '1')
  } catch {
    // No storage (private mode, blocked): the in-memory set alone keeps it to once per page load.
  }
  return false
}

function RenewDialog({ accountKey, approval, open, onClose }: { accountKey: string; approval: NonNullable<FundingView['approval']>; open: boolean; onClose: () => void }) {
  const flow = useOwnerAction(accountKey, 'renew', { open, atOnce: true })
  const prepared = useFittingPrepared(approval, flow)
  const { title, lead } = approvalHeading(approval, detectLocale())
  return (
    <ApprovalDialog title={title} open={open} onClose={onClose}>
      <ApprovalBody lead={lead} summary={prepared?.tx.summary ?? null} busy={flow.busy} error={flow.error} onPrepare={() => void flow.prepare()} onApprove={() => void (prepared ? flow.approve() : flow.prepare())} onLater={onClose} />
    </ApprovalDialog>
  )
}

/**
 * otto/mamoru#216, #251: the move to a mix with a share on Monad: the renewal on Base to the target policy, one signature.
 * The approval also provisions the owner's own Safe on Monad (the operator creates it from the same passkey after the
 * renewal lands; the Worker checks its address against the owner's keys before this dialog ever sees it).
 */
function MonadUpgradeDialog({ accountKey, approval, open, onClose }: { accountKey: string; approval: NonNullable<FundingView['approval']>; open: boolean; onClose: () => void }) {
  const flow = useOwnerAction(accountKey, 'renew', { open, atOnce: true })
  const prepared = useFittingPrepared(approval, flow)
  const rows = splitRows(approval.policyId ?? '', approval.upgradePolicy ?? '')
  return (
    <MonadConsentDialog
      open={open}
      rows={rows}
      onClose={onClose}
      flow={{ busy: flow.busy, error: flow.error, summary: prepared?.tx.summary ?? null, prepare: () => void flow.prepare(), approve: () => void (prepared ? flow.approve() : flow.prepare()) }}
    />
  )
}

/** The activation line, with the one thing it never does in bold. */
export function ActivateScope({ summary }: { summary: string[] }) {
  return (
    <>
      {activateLine(summary)} <strong>{signatureCopy.activate.never}</strong>
    </>
  )
}

/** otto/mamoru#516: a stopped account in the NEEDS YOUR SIGNATURE band; SIGN opens its restart. Close (otto/mamoru#692): it may stay so for months. */
export function StoppedRow({ onRestart, onClose, pos = null }: { onRestart: () => void; onClose: () => void; pos?: BannerPos | null }) {
  return <SignBanner testid="stopped" sentence={homeCopy.stoppedNote} sub={signBannerCopy.oneTap} onSign={onRestart} onClose={onClose} btnTestid="restart" pos={pos} />
}

function StartRow({ accountKey, funded, one, pos }: { accountKey: string; funded: boolean; one: OneApproval; /** Null: another signature holds the band; the row keeps its state, hidden. */ pos: BannerPos | null }) {
  // otto/mamoru#311: when the operator offers the Ethereum part, Start is the one approval for Base and Ethereum (with
  // nothing there, its prepare answers SIBLING_NOTHING and the approval is Base alone). Reviews of #243 (GPT-6 P1, r1-r2):
  // - Start waits until the offer is known: an answer, or a 404 (an operator without Ethereum offers nothing). Any other
  //   failure keeps it waiting (the read retries every minute), so Base is never approved alone on an unknown offer.
  // - The flow follows the latest answer until the first tap, then stays: a poll never swaps it between two taps.
  // - The last answer counts after a failed poll (react-query keeps it).
  const sibling = useEthereumSibling(accountKey)
  const known = sibling.data !== undefined || (sibling.error instanceof ApiRequestError && sibling.error.status === 404)
  const [tapped, setTapped] = useState<'one' | 'plain' | null>(null)
  const mode = tapped ?? (one.parts || one.busy ? 'one' : !known ? null : sibling.data?.offered ? 'one' : 'plain')
  if (mode === 'one') return pos ? <OneApprovalStart flow={one} title={funded ? homeCopy.notRunning : homeCopy.armFirst} startLabel={funded ? homeCopy.start : 'Approve'} pos={pos} /> : null
  return <PlainStartRow accountKey={accountKey} funded={funded} waiting={mode === null} onTap={() => setTapped('plain')} pos={pos} />
}

function PlainStartRow({ accountKey, funded, waiting = false, onTap, pos }: { accountKey: string; funded: boolean; waiting?: boolean; onTap?: () => void; pos: BannerPos | null }) {
  const flow = useOwnerAction(accountKey, 'activate', { atOnce: true })
  const tap = () => {
    onTap?.()
    void (flow.prepared ? flow.approve() : flow.prepare())
  }
  if (flow.result || !pos) return null
  // otto/mamoru#470: the NEEDS YOUR SIGNATURE band. SIGN prepares and shows what the signature does, the next SIGN asks the passkey.
  return (
    <SignBanner
      testid="start"
      sentence={funded ? homeCopy.notRunning : homeCopy.armFirst}
      sub={signBannerCopy.oneTap}
      onSign={tap}
      busy={flow.busy === 'signing' ? 'Waiting for passkey' : flow.busy === 'preparing' || waiting ? 'Preparing' : null}
      pos={pos}
    >
      {flow.prepared || flow.error ? (
        <>
          {flow.prepared ? (
            <span className="block" data-testid="sign-scope">
              <ActivateScope summary={flow.prepared.tx.summary} />
            </span>
          ) : null}
          {flow.error ? <span className="err mt-1 block">{flow.error}</span> : null}
        </>
      ) : null}
    </SignBanner>
  )
}

/** otto/mamoru#680: what Home says of an approval whose answer was lost, once it is known that it was not sent, or that nobody can say. */
export function LostNote({ l, can, onRetry, onClose }: { l: LostSend; can: (kind: Retried | MoveKind) => boolean | null; onRetry: (kind: Retried | MoveKind) => void; onClose: () => void }) {
  const maskText = useMaskText()
  // One that could not be checked is not offered again from here, nor one that has a screen of its own.
  const kind = l.state === 'never' && (inHistory(l.kind) || l.kind === 'strategy' || isMove(l.kind)) ? l.kind : null
  return (
    <span className="flex flex-wrap items-center justify-between gap-3" role="status" data-over={l.state}>
      <span className="text-[0.85rem]">{maskText(lostLine(l))}</span>
      <span className="flex gap-2">
        {kind && <AgainButton on={can(kind)} onAgain={() => onRetry(kind)} />}
        <button type="button" className="chipbtn" onClick={onClose}>
          {lostCopy.close}
        </button>
      </span>
    </span>
  )
}

/** A failed owner operation is offered again in the frame for a week; after that it is only a row of History. */
const RETRY_NOTE_MS = 7 * 86_400_000
/** What is approved again: an operation by its kind, and the transaction of a strategy, which is a renewal, by the stage. */
type Retried = OpView['kind'] | 'strategy'
const againOf = (op: OpView): Retried => (op.strategyMove ? 'strategy' : op.kind)
/** `on`: whether it can be approved again now; null: not from here. */
function AgainButton({ on, onAgain, className = '' }: { on: boolean | null; onAgain: () => void; className?: string }) {
  return on === null ? null : (
    <button type="button" className={`chipbtn${className}`} disabled={!on} onClick={onAgain}>
      {homeCopy.retry}
    </button>
  )
}
/** One more try for a read that has to come. */
const READ_AGAIN_MS = 5_000
/** An approval of the last visit holds the row that asks for the next one this long, where this visit's history does not come (otto/mamoru#682). */
const HOLD_ROW_MS = 5_000
/** otto/mamoru#692: other networks may take many seconds to answer. Once the account is read, the notices that come after theirs wait this much for them. */
const AWAY_MS = 2_000

/**
 * The signed-in app (otto/mamoru#510): one view for the four tabs, so the account's reads, an open dialog and a prepared
 * signature survive a tab switch, and signing or saving the kit in one tab clears it in every tab. Each tab has the same
 * frame (kit band, signature band, header with ADD CAPITAL · WITHDRAW, footer) around its own content.
 */
export function HomeView({ accountKey, tab = 'portfolio', initialExample = false }: { accountKey: string; tab?: Tab; /** Opens on the example (tests and screenshots); it still shows only while the account is empty. */ initialExample?: boolean }) {
  // otto/mamoru#595: decided once, at mount: a frame that takes over Stats already drawn does not fade in again.
  const [enters] = useState(() => !(tab === 'stats' && statsDrawnBefore()))
  const api = useApi()
  const qc = useQueryClient()
  const chain = useChain()
  const maskText = useMaskText()
  // otto/mamoru#682: what left is a row like any other from its signature on, in this page, in another tab and after a reload.
  const onTheWay = useOnTheWay(accountKey)
  const ops = useOps(accountKey, true, (had) => owedTo(had, onTheWay))
  const yieldLedger = useYieldLedger(accountKey)
  // otto/mamoru#519: the benchmarks are asked for only while the /ops flag vs_benchmarks covers the account (session).
  const session = useSession()
  const sessionData = session.data
  // otto/mamoru#682: what was kept of the session names the account and paints its page; who is signed in, what this account can do
  // and what it is asked come with this visit's own (`mine`), and a read that failed is none.
  const sessionRead = !!sessionData && !fromKept('session', session.dataUpdatedAt)
  const mine = sessionRead ? sessionData : undefined
  // What the last visit's page had keeps its place, off, so nothing moves when this visit's session is in; one that cannot be read has none.
  const placed = mine ?? (session.isError ? undefined : sessionData)
  const vsIdle = useVsIdle(accountKey, sessionData?.vsBenchmarks === true)
  const vsKept = fromKept('vsIdle', vsIdle.dataUpdatedAt)
  const vsShown = useVsIdleShown({ ...vsIdle, kept: vsKept })
  const opsRead = ops.data?.ops
  const opList = useMemo(() => withSent(opsRead ?? [], onTheWay) as OpView[], [opsRead, onTheWay])
  const opsKept = fromKept('ops', ops.dataUpdatedAt)
  const opsPending = ops.isPending || (opsKept && !ops.isError)
  // An owner prepare that was never signed is not in flight; only armed or sent ops are. Keeps funding polling
  // fast (otto/mamoru#135) while one is on its way: an activation, renewal, transfer or stop.
  // otto/mamoru#340: an arriving deposit is no op of the owner's: already in the balance, nothing to poll fast for.
  // otto/mamoru#680: an approval whose answer was lost may be one of them.
  const lost = useLostSends(accountKey).filter((l) => !isMove(l.kind) && l.state !== 'asked')
  // One that is being sent is not among them: its dialog, mounted below, is the one that says how it ends.
  const checking = (kind: LostSend['kind']) => lost.some((l) => l.kind === kind && !isOver(l))
  const inFlight = lost.some((l) => !isOver(l)) || opList.some((o) => o.kind !== 'deposit' && underWay(o))
  // What was on its way in an earlier visit says nothing of now.
  const readBlock = qc.getQueryData<FundingView>(queryKeys.funding(accountKey))?.block
  // otto/mamoru#692: USDC that a wallet sent from here, until the account is read with it. No block: it is still on its way.
  const [coming, setComing] = useState<{ block?: number } | null>(null)
  const comesIn = useCallback((landed: Promise<Landed>) => {
    setComing({})
    void landed.then((at) => setComing(at ? { block: at.block } : null))
  }, [])
  const pollFast = (opsKept ? onTheWay.some((l) => l.state !== 'answered' || underWay(l.op)) : inFlight || behind(opList, readBlock)) || (coming?.block !== undefined && (readBlock ?? 0) < coming.block)
  const funding = useFunding(accountKey, true, FUNDING_IDLE_MS, pollFast)
  // otto/mamoru#682: painted from the last visit while this one's reads are on their way. The figures, the positions and the
  // history show it; nothing is offered or asked on it: that waits for `read`, this visit's own.
  const kept = fromKept('funding', funding.dataUpdatedAt)
  // The history was painted as the page opened: its lines stay while what the owner chose is read.
  const [opsPainted] = useState(opsKept)
  useEffect(() => keptShown(), [])
  // otto/mamoru#595: once Home has its first figures, Stats is read in the background so its tab opens painted.
  usePrefetchStats(funding.data !== undefined && !kept)
  // otto/mamoru#135: the poll can be 15-60 s behind a deposit. Opening a dialog that shows an amount asks for a
  // read at most 2 s old; nothing waits on it, and nothing is decided on it (prepare reads the chain).
  const refreshFunding = useFreshFunding(accountKey)
  const pools = usePools()
  // otto/mamoru#216: the Monad sleeve's balance, for shares of the whole account against a multichain target.
  const monadSleeve = (sessionData?.sleeves ?? []).find((x) => x.chainId === 143 && x.accountKey !== accountKey)
  // otto/mamoru#680: a page that was lost on the way, a reload and another tab go on looking for what was sent, in every account of
  // whoever is signed in, and say the same of it.
  useLostSearch(mine?.accountKey && !mine.readOnly ? [...new Set([mine.accountKey, accountKey, ...(mine.sleeves ?? []).map((x) => x.accountKey)])] : null, funding.dataUpdatedAt)
  const said = useSaid()
  const monadLost = useLostSends(monadSleeve?.accountKey)
  const redone = lost.find((l) => overtaken(opList, l))?.id
  useEffect(() => {
    if (redone) lostSends.drop(redone)
  }, [redone])
  // With the operator's money map Monad is read once, there; the sleeve's own read is for an operator without it.
  const monadFunding = useFunding(monadSleeve?.accountKey, !!monadSleeve && funding.data !== undefined && !funding.data.money, 60_000)
  // otto/mamoru#493, behind the /ops flag account_security: the account's security level, read only while the flag covers
  // it (the session's account is the Base one). Off: nothing is read and no note shows.
  const security = useAccountSecurity(mine?.accountSecurity === true ? mine.accountKey : undefined, mine?.passkeyBackup, mine?.address)
  // otto/mamoru#512, behind the /ops flag recovery_alert_banner: recovery requests pending on the owner's Safes (every chain).
  const recoveries = useRecoveryRequests(mine?.recoveryAlertBanner === true ? mine.accountKey : undefined)
  // What the owner cancelled from this page, by account, so a band that goes and comes back says only that. It stays to say what
  // to do next until they open Security, or another request waits on that Safe.
  const [recoveryOff, setRecoveryOff] = useState<Record<string, readonly CancelledRequest[]>>({})
  // otto/mamoru#617, behind the /ops flags strategies and account_security (the choice needs the account's security read):
  // what the owner chose, read only while both cover the account. The strategy is the Base account's.
  const strategiesOn = mine?.strategies === true && mine.accountSecurity === true && mine.accountKey === accountKey
  // otto/mamoru#682: the one whose approval is being sent is shown from its signature (spec 019 ST-03).
  const strategyHere = useSyncExternalStore(pendingApproval.subscribe, () => pendingApproval.get(accountKey), () => null)
  const strategy = useStrategy(accountKey, strategiesOn, strategyHere?.state === 'unsure')
  const strategyView = strategiesOn ? strategy.data : undefined
  const choices = strategyView?.choices
  const [wasSent, setWasSent] = useState<Sent | null>(null)
  const sentStrategy = sentNow(wasSent, { here: strategyHere, sends: useLostSends(accountKey) })
  if (sentStrategy !== wasSent) setWasSent(sentStrategy)
  // Answered in another tab: it is shown until the strategy and the history are both read, each by a read that left after that.
  const answeredAway = sentStrategy?.over ? sentStrategy.at : null
  useEffect(() => {
    if (answeredAway === null) return
    let on = true
    const read = async () => {
      while (on) {
        const all = await Promise.all([readNow(qc, queryKeys.strategy(accountKey)), readNow(qc, queryKeys.ops(accountKey))])
        if (on && all.every(Boolean)) return setWasSent((w) => (w?.over && w.at === answeredAway ? null : w))
        await new Promise((r) => setTimeout(r, READ_AGAIN_MS))
      }
    }
    void read()
    return () => void (on = false)
  }, [answeredAway, qc, accountKey])
  // otto/mamoru#682: what did not go through and whose notice was closed.
  const [closed, setClosed] = useState(() => closedNotices.get(accountKey))
  /** What the stage has to say of that one, if it is what it has to say. */
  const refusalOf = (opId: string | undefined): Pending | null => (opId !== undefined && strategyHere?.state === 'refused' && strategyHere.line === opId ? strategyHere : null)
  const closeNotice = (opId: string) => {
    closedNotices.add(accountKey, opId)
    setClosed((all) => [...all.filter((id) => id !== opId), opId])
    const was = refusalOf(opId)
    if (was) pendingApproval.end(accountKey, was, null)
  }
  /** `at`: the strategy that it opens on, when it was approved already and has to be again. */
  const [stage, setStage] = useState<null | { from: StageFrom; at?: StrategyId }>(null)
  const [dialog, setDialog] = useState<null | 'add' | 'withdraw' | 'stop' | 'start'>(null)
  // What a dialog is about is said there while it is open, and here once it is closed: never in both.
  const inDialog = dialog === 'withdraw' ? 'transfer' : dialog === 'stop' ? 'exit' : dialog === 'start' ? 'activate' : null
  /** otto/mamoru#692: the network whose money has its sheet open, and what the button that opened it asked for. */
  const [awayAt, setAwayAt] = useState<number | null>(null)
  const begin = useRef<MoveKind | null>(null)
  const openAway = (chainId: number, act: MoveKind | null) => {
    begin.current = act
    setAwayAt(chainId)
  }
  const lostLines = useLostLines([accountKey, monadSleeve?.accountKey]).filter((l) => l.kind !== inDialog && !(isMove(l.kind) && awayAt !== null))
  const [renewAsked, setRenewAsked] = useState(false)
  const renewShown = useRef(false)
  // Amount the withdraw form opens with; a new value remounts the dialog.
  const [withdrawSeed, setWithdrawSeed] = useState('')
  // otto/mamoru#208 (reviews of PR #133): the live read is down whenever the last poll failed, cached data or not —
  // TanStack keeps the last good `data` next to the error. While it is down the page shows no cached read as current:
  // `f` is undefined (no cards, no actions, rates say "no live read") and the balance shows a past reading instead.
  // A 401 is a signed-out session, not an outage. Sticky through retries (review round 3): a refetch with no data yet
  // puts the query back to `pending` and clears `error`, so "down" is "the last outcome was a failure", from the two
  // timestamps TanStack keeps, and the last failure's status is remembered across the retry.
  const lastFailure401 = useRef(false)
  if (funding.error) lastFailure401.current = funding.error instanceof ApiRequestError && funding.error.status === 401
  const liveDown = funding.errorUpdatedAt > funding.dataUpdatedAt && !lastFailure401.current
  const cached = funding.data
  // Review round 4: a dialog the owner has open (a signed withdraw, stop, start or renewal may be on its way) is never
  // unmounted by an outage; it keeps the cached read until it is closed, and its own request reports what happened.
  const keepOpen = dialog !== null || renewAsked || stage !== null
  const f = liveDown && !keepOpen ? undefined : cached
  const read = kept ? undefined : f
  // The stage that is open says how its approval ended.
  useSettle(accountKey, stage === null && read ? { view: strategyView, f: read, ops: opList } : null)
  // One that went with what it is about was closed: Home says how its approval ended, and it is not back by itself.
  const stageGone = stage !== null && !(read && strategyView && !mine?.readOnly)
  useEffect(() => {
    if (stageGone) setStage(null)
  }, [stageGone])
  const multichain = isMultichainTarget(f?.approval?.policyId)
  // otto/mamoru#428 (spec 014): the operator offers to leave Monad (a Safe there with a session or USDC left): one card
  // and one screen for both chains. While its Base step is still to sign, that screen is where the move to the Base-only
  // mix is approved, so the plain renewal row and its dialog stay out of the way.
  const leave = monadSleeve && read?.active && read.approval?.whatsNew && leaveSteps(read.approval.whatsNew) ? read.approval.whatsNew : null
  const leaveRenews = !!leave && leave.steps.some((x) => x.kind === 'renew' && !x.done)
  const baseAddress = (sessionData?.sleeves ?? []).find((x) => x.accountKey === accountKey)?.address
  // Unknown until the session has said whether a Monad sleeve exists and, if so, its balance has loaded (#142 review).
  const otherChainsUsdc = funding.data?.money ? null : !multichain ? 0n : !sessionData ? null : !monadSleeve ? 0n : monadFunding.data ? split(monadFunding.data, null).total : null
  // otto/mamoru#340: a deposit raised the idle balance: the history is asked again for its row (the operator keeps
  // the row before it answers with the new balance, so the one read after this shows it).
  const lastFunding = useRef(kept ? undefined : funding.data)
  useEffect(() => {
    if (kept) return
    // otto/mamoru#486: and when the engine starts, moves on or ends a step, for the plan in Working capital (the history
    // is not polled between two steps, when no op is in flight).
    if (depositArrived(lastFunding.current, funding.data) || engineStepMoved(lastFunding.current, funding.data)) void qc.invalidateQueries({ queryKey: queryKeys.ops(accountKey) })
    if (funding.data) lastFunding.current = funding.data
  }, [funding.data, kept, qc, accountKey])
  const signedOut = funding.error instanceof ApiRequestError && funding.error.status === 401
  // otto/mamoru#486 (8.2): the move the engine is working through, as a plan inside Working capital.
  const plan = activePlan(opList, funding.data)
  // otto/mamoru#549: a range move of the last hours names the pool its left-over money waits to rejoin.
  const rejoin = plan ? null : recentMovePool(opList)
  // The session ended while Home was open: ask again, and the first screen offers the sign-in.
  useEffect(() => {
    if (signedOut) void qc.invalidateQueries({ queryKey: queryKeys.session })
  }, [signedOut, qc])
  const price = cbbtcPrice(pools.data)
  // otto/mamoru#682: what the owner withdrew is out of every figure from the moment it is signed, and only once.
  const left = outs(opList)
  const reading: Reading | null = f ? { total: moneyTotal(f, price), block: f.block, at: funding.dataUpdatedAt } : null
  const was = clearOf(accountKey)
  const leaving = reading ? stillIn(reading, left, was) : 0n
  if (reading) setClear(accountKey, lastClear(reading, left, was))
  const s = f ? splitLess(split(f, price), leaving) : null
  // otto/mamoru#269: what Home calls the balance is the whole money; `s` stays the Base balance the actions work on.
  const total = reading ? less(reading.total, leaving) : null
  const whole = f ? wholeMoney(lessIdle(f, leaving, chain.chainId), price) : null
  // otto/mamoru#486: the idle note names the Monad gas reserve only for an account that runs there.
  const hasMonad = !!monadSleeve || !!f?.money?.chains.some((c) => c.chainId === 143)
  // The past reading: this tab's last good read, or, with none, the last snapshot in D1. Its total is the one shown
  // while the read was live (review round 4): re-pricing it with a newer pool price would move a "last reading".
  const lastLiveTotal = useRef<bigint | null>(null)
  if (!liveDown && total !== null) lastLiveTotal.current = total
  const past = !liveDown
    ? null
    : cached
      ? { totalUsd: (lastLiveTotal.current ?? moneyTotal(cached, price)).toString(), readAt: new Date(funding.dataUpdatedAt).toISOString() }
      : (yieldLedger.data?.lastBalance ?? null)
  const apy = useApy()
  const armed = activationLive(opList)
  // A renewal the owner signed is on its way: the row that asks for it steps aside until it settles.
  // otto/mamoru#682: one of an earlier visit may be over by now. It holds the row back until this visit's history is in or fails to come,
  // and never for more than a few seconds once the account is read.
  const sentRenewal = opList.find((o) => o.kind === 'renew' && underWay(o)) ?? null
  const oldRenewal = opsKept && !!sentRenewal && !isSent(sentRenewal)
  // So does one that did not go through in that visit, which comes before a signature.
  const oldFailure = opsKept && opList.some((o) => toDoAgain(o, opList) && !closed.includes(o.opId) && Date.now() - Date.parse(o.updatedAt) < RETRY_NOTE_MS)
  const holdsRow = (oldRenewal || oldFailure) && !kept && !ops.isError
  const [heldEnough, setHeldEnough] = useState(false)
  useEffect(() => {
    if (!holdsRow) return
    const t = setTimeout(() => setHeldEnough(true), HOLD_ROW_MS)
    return () => clearTimeout(t)
  }, [holdsRow])
  const renewing = checking('renew') || checking('strategy') || (sentRenewal !== null && !(oldRenewal && (ops.isError || heldEnough)))
  const renewAsk = renewAskFor(read, renewing)
  useEffect(() => {
    if (renewAsk && !askedBefore(renewAsk)) setRenewAsked(true)
  }, [renewAsk])
  const closeRenewAsk = useCallback(() => setRenewAsked(false), [])
  const openApproval = useCallback(() => setRenewAsked(true), [])
  // The approval just signed here: its row steps aside until the funding poll shows the next one (a new end date,
  // fewer grants missing), so it never offers a button whose dialog has nothing left to do (#176 review).
  // #176 review (Opus P1 2, 3): the signed approval is tied to its op. If that op fails, the row comes back so the
  // renewal can be tried again; while a renewal is on its way the dialog's gate drops, so the ask is closed too and
  // nothing reopens on its own for an approval just renewed.
  const [signed, setSigned] = useState<Signed | null>(null)
  const approvalKey = read?.approval ? approvalRowKey(read.approval) : null
  // Not one of an earlier visit: the approval shown now may be the one after it.
  const renewalNow = oldRenewal ? null : sentRenewal
  const inFlightRenew = renewalNow && rowKey(renewalNow)
  useEffect(() => {
    if (inFlightRenew) setRenewAsked(false)
  }, [inFlightRenew])
  const signedNext = signedNow(signed, { key: approvalKey, sent: renewalNow, ops: opList, sends: lost, opsAt: ops.dataUpdatedAt, readAt: funding.dataUpdatedAt, block: f?.block ?? 0 })
  if (signedNext !== signed) setSigned(signedNext)
  const approvalOpen = !!f?.approval && approvalKey !== signedNext?.key
  // A confirmed activation exists somewhere in this account's history (Stop and restart only matter once this
  // is true); ops history, not the funding poll, so this is never behind it.
  const ranBefore = everStarted(opList)
  // Stopped after running: the Working card offers the restart where Stop was, so no Start row too.
  // otto/mamoru#238: a chain read knows nothing of the engine (`active` false is "not known"): no Start, no Stop, no restart.
  const fromChain = f?.source === 'chain'
  const [onCopy, setOnCopy] = useState(false)
  // Positions not read: no Working card ("nothing placed" would be a claim) and no rates, only the idle money.
  const noPositions = fromChain && f?.chainRead?.positions !== 'listed'
  const stopped = !!read && !fromChain && !read.active && whole!.f.positions.length === 0 && !inFlight && ranBefore
  // otto/mamoru#692: with more than Mamoru starts with, or less, neither Start nor the restart is offered: the operator refuses both, and the
  // withdrawal or the deposit that it takes is what is said. The reading can be a minute behind that money: once the account is read with it
  // (it is read often until then), Start is back by itself.
  const withdrawing = checking('transfer') || (!!read && leftAfter(opList, read))
  const overNow = overCapOf(read)
  const belowNow = belowMinimumOf(read)
  // One approval covers what is on Ethereum too: with enough there, the account starts with less than that on Base.
  const chainKey = chain.chainId === BASE_SLEEVE.chainId ? accountKey : undefined
  const sibling = useEthereumSibling(chainKey)
  const otherChains = useOtherChains(chainKey)
  const bridgeOut = useBridgeOut(chainKey)
  const lostMoves = useLostSends(chainKey).filter((l) => l.state === 'lost')
  const shortNow = belowNow && !(sibling.data?.offered && startsFromEthereum(otherChains.isError ? undefined : otherChains.data)) ? belowNow : null
  const heldBack = !!overNow || !!shortNow
  // Nothing is said of it while the money that changes it is on its way, nor until the account is read with it. Start waits for that reading.
  const over = withdrawing ? null : overNow
  const below = withdrawing || stillComing(coming, read) || (!!read && arrivedAfter(opList, read)) ? null : shortNow
  const canRestart = stopped && !heldBack
  const unstarted = !!read && !fromChain && !read.active && !inFlight && !armed && !stopped
  const canStart = unstarted && !heldBack
  const one = useOneApproval(accountKey, true)
  const oneOpen = halfWay(one, heldBack)
  // otto/mamoru#692: the money on other networks: what is asked about it, the line of what goes from there, and the words beside the total. An amount
  // seen before a check that failed is not claimed to be there now; a move on its way stays so while one read of it fails.
  const startPending = unstarted || oneOpen
  const away = elsewhereNow({ view: otherChains.isError ? undefined : otherChains.data, move: bridgeOut.data, canMove: !bridgeOut.isError && bridgeOut.data?.enabled === true, sibling: sibling.data, startPending, lost: lostMoves })
  // otto/mamoru#135 review: whether this card offers Stop or a restart turns on f.positions, part of the
  // operator's cache (up to 60 s behind) — never invalidated by an engine move this client did not just submit
  // itself (another tab's stop, say). The moment the account looks idle, ask for a fresh (<=2 s) read instead
  // of waiting on the regular poll, so a stale zero positions can never hide Stop behind one that is still
  // really there; the Working card below rereads `f` once this lands.
  useEffect(() => {
    if (read && !fromChain && !read.active && !inFlight && ranBefore) void refreshFunding()
  }, [read?.active, fromChain, inFlight, ranBefore, refreshFunding])
  const addMoney = () => {
    void refreshFunding()
    setDialog('add')
  }
  const start = () => {
    void refreshFunding()
    setDialog('start')
  }
  const withdraw = (seed = '') => {
    void refreshFunding()
    setWithdrawSeed(seed)
    setDialog('withdraw')
  }
  /** The review of a strategy whose approval came to nothing. `was`: that refusal, read where this was pressed. Another one is still to be read. */
  const chooseAgain = (at: StrategyId, was: Pending | null) => {
    if (was) pendingApproval.end(accountKey, was, null)
    setStage({ from: tab === 'stats' ? 'portfolio' : tab, at })
  }
  const retry = (kind: Retried, op?: OpView) => (kind === 'strategy' ? chooseAgain('mix', refusalOf(op?.opId)) : kind === 'renew' ? openApproval() : kind === 'transfer' ? withdraw() : kind === 'exit' ? setDialog('stop') : start())
  // #226: pull down (home-screen app) or tap the live pill: every read on the page again, the balance at most 2 s old.
  const refreshAll = useCallback(
    () =>
      Promise.all([
        refreshFunding(),
        qc.invalidateQueries({ queryKey: queryKeys.ops(accountKey) }),
        qc.invalidateQueries({ queryKey: queryKeys.yieldLedger(accountKey) }),
        qc.invalidateQueries({ queryKey: queryKeys.apy }),
        qc.invalidateQueries({ queryKey: queryKeys.pools }),
      ]),
    [refreshFunding, qc, accountKey],
  )
  // #255: through the throttle; a refused one reads nothing and says "Up to date".
  const manual = useThrottledRefresh(refreshAll, funding.dataUpdatedAt)

  // otto/mamoru#521, behind the /ops flag deposit_first_empty: an account with nothing in it opens on the deposit. Money
  // seen at its address on another network, or on its way from there, is money: the read its notice shows (same query).
  // Base sleeve only: the card, its copy and the reads below are about Base and the chains it watches.
  const depositFirstOn = sessionData?.depositFirst === true && chain.chainId === BASE_SLEEVE.chainId
  // otto/mamoru#202: two Max options on Withdraw and its progress in the notice area; off, today's screen.
  const withdrawTiersOn = withdrawTiersFor(placed?.withdrawTiers, chain.chainId, BASE_SLEEVE.chainId)
  const otherKey = depositFirstOn && chain.chainId === BASE_SLEEVE.chainId ? accountKey : undefined
  const route = bridgeOut.data?.route ?? null
  // Fail closed: a read not answered yet or failed is not "nothing there". The move from Ethereum answers 404 where the
  // operator has no Ethereum route at all, which is the one failure that means none.
  // The last poll failing counts even with an older answer kept beside it (TanStack keeps `data` next to the error).
  const otherUnknown = otherChains.data === undefined || otherChains.isError
  const bridgeNone = bridgeOut.error instanceof ApiRequestError && bridgeOut.error.status === 404
  const bridgeUnknown = !bridgeNone && (bridgeOut.data === undefined || bridgeOut.isError)
  // Every watched chain must have been observed: a 'not_observed' one (read failed or skipped) is a balance not known.
  const notObserved = (otherChains.data?.chains ?? []).some((c) => c.chainId !== otherChains.data?.accountChainId && c.status !== 'observed')
  // A move from Ethereum is in flight unless it ended (filled on Base, failed with nothing sent, refunded to Ethereum,
  // where the read above sees it): any other state, today's or a future one, fails closed.
  const elsewhere = !!otherKey && (otherUnknown || bridgeUnknown || notObserved || fundsElsewhere(otherChains.data).length > 0 || (route !== null && !['filled', 'failed', 'refunded'].includes(route.state)))
  // Without the money map, the Monad sleeve counts only from a read that answered last time, from the operator, with
  // every vault valued: a zero kept beside a failed poll is not a zero. Positions there are money whatever their value.
  const m = monadFunding.data
  // Ot, 4 Dec: Withdraw goes when there is nothing to withdraw, flag or not. Base alone at zero is where the Monad sleeve
  // decides it, so that is the one other case its history is read.
  const baseLive = !liveDown && !past
  const baseZero = nothingToWithdraw({ f, live: baseLive, price, otherChainsUsdc: 0n })
  // The Monad sleeve's own operations (a leave, a burn to Base): one on its way is money moving. Read only for the flag,
  // or for an account whose Base sleeve holds nothing.
  const monadOps = useOps((depositFirstOn || baseZero) && monadSleeve ? monadSleeve.accountKey : undefined, true)
  const monadOpsKnown = !monadSleeve || (monadOps.isSuccess && !monadOps.isError)
  // With the money map, Monad counts as read only when the map has a fresh Monad chain; else its own read decides.
  const mapHasMonad = !!f?.money?.chains.some((c) => c.chainId === 143 && !c.read.stale && c.read.at !== null)
  // The same test as Base: anything there or on its way (an engine step, a position, cbBTC, any token) counts as money.
  // Monad for the empty test: null = not known, DUST_USDC = money there or moving, 0n = a known zero. The map's Monad chain
  // when it has a fresh one (its money is then in the map's own total), else the sleeve's own last good read.
  const monadMoving = (monadOps.data?.ops ?? []).some(opOnItsWay)
  const monadForEmpty = !monadSleeve
    ? 0n
    : !monadOpsKnown
      ? null
      : monadMoving
        ? DUST_USDC
        : f?.money && mapHasMonad
          ? 0n
          : m === undefined || monadFunding.isError || monadFunding.isPlaceholderData
            ? null
            : emptyAccount({ f: m, live: true, price, otherChainsUsdc: 0n, ops: [], elsewhere: false }) === null
              ? DUST_USDC
              : 0n
  // Ot, 4 Dec: no Withdraw where it has nothing to act on (hidden, never off), and none before any reading at all; a past
  // reading with money keeps it, off, as before.
  const noWithdraw = (!f && (!past || BigInt(past.totalUsd) < DUST_USDC)) || nothingToWithdraw({ f, live: baseLive, price, otherChainsUsdc: monadForEmpty })
  const empty = depositFirstOn ? emptyAccount({ f, live: !liveDown && !past, price, otherChainsUsdc: monadForEmpty, ops: ops.isSuccess ? opList : null, elsewhere }) : null
  // Zero on the poll but the history not read yet: the loading look, never a flash of 0.00 before the deposit card.
  // Only the first load of the history, and only for an account with nothing anywhere (every chain, positions); a failed
  // history read keeps the dashboard.
  const emptyInputs = { f, live: !liveDown && !past, price, otherChainsUsdc: monadForEmpty, elsewhere }
  // Every other check of `empty` already passes and only the history is missing: the first load, never a failure.
  const emptyPending = depositFirstOn && ops.isPending && emptyAccount({ ...emptyInputs, ops: [] }) !== null
  // The example account, only on request and only while the account is empty: this tab's state, never stored, never
  // sent; money arriving ends it. Its notice sits in the frame on every tab (#510) with the deposit and the way out.
  // History's own pointer only when there is truly nothing in it: rows of any kind are never hidden.
  const historyNone = empty === 'never' && ops.isSuccess && opList.length === 0 && !choices?.length
  const [exampleAsked, setExampleAsked] = useState(initialExample)
  const example = exampleAsked && !!empty
  // The ask ends with the empty state: money arriving closes the example for good, never to reopen it on its own later.
  useEffect(() => {
    if (exampleAsked && !empty && !emptyPending) setExampleAsked(false)
  }, [exampleAsked, empty, emptyPending])
  const exampleStats = useStats(example)

  // otto/mamoru#520: the visitor's example account is this page with the visitor's header (the greeting, OPEN ACCOUNT).
  // otto/mamoru#682: what this visit read is what the next one opens with; the example is nobody's account.
  const exampleFrame = useExampleFrame()
  const worth = !!cached && moneyTotal(cached, price) >= DUST_USDC
  useEffect(() => {
    if (!exampleFrame && !kept && funding.data) keepAccount(qc, accountKey, worth ? (all) => lastLines(all, undefined, choices ? { choices } : {}) : null)
  }, [exampleFrame, kept, worth, choices, funding.dataUpdatedAt, ops.dataUpdatedAt, vsIdle.dataUpdatedAt, session.dataUpdatedAt, qc, accountKey])

  // otto/mamoru#469 (spec section 5): engine notes that need no signature sit inside Working capital, under its status line.
  // Signature notices (Start, renewals, Leave Monad) are not among them: they are the "Needs your signature" band above
  // everything (otto/mamoru#470).
  const workingShown = !!f && !noPositions && !empty
  // The one from Ethereum is said from its own read, which knows how it goes, and for which this one can be late. Sent from another device, it is not
  // known there until it is asked for again.
  const ownRoute = !!route && (moveUnderway(route) || Date.parse(route.at) > funding.dataUpdatedAt - 60_000)
  const inFlightNow = (read?.money?.inFlight ?? []).filter((t) => t.stage !== 'failed')
  const transfers = ownRoute ? inFlightNow.filter((t) => t.from !== BRIDGE_CHAIN_ID) : inFlightNow
  const routeUnknown = !ownRoute && chainKey !== undefined && inFlightNow.some((t) => t.from === BRIDGE_CHAIN_ID)
  useEffect(() => {
    if (routeUnknown) for (const key of [queryKeys.bridgeOut, queryKeys.otherChains]) void qc.invalidateQueries({ queryKey: key(accountKey) })
  }, [routeUnknown, funding.dataUpdatedAt, qc, accountKey])
  // otto/mamoru#692: an account that was over the limit, or had money on another network, and not any more, as it was seen there or it left: if it is so
  // again, it is said again.
  const notSo = [...(!!read && !fromChain && !overNow ? [OVER] : []), ...goneFrom(otherChains.isError ? undefined : otherChains.data, away).map(elsewhereId)].filter((id) => closed.includes(id)).join(' ')
  useEffect(() => {
    if (!notSo) return
    for (const id of notSo.split(' ')) closedNotices.forget(accountKey, id)
    setClosed((all) => all.filter((id) => !notSo.split(' ').includes(id)))
  }, [notSo, accountKey])
  // otto/mamoru#470: one signature at a time in the band above everything, the most urgent first.
  const asked = read?.active ? read.approval : null
  const approvalAsk = !!asked && approvalOpen && (asked.renewDue || !!asked.paused || !!asked.expired || (asked.missing ?? 0) > 0 || !!asked.usage || !!asked.upgrade || !!asked.capRaise) && !renewing && !leaveRenews
  // otto/mamoru#680: not while one of its steps is looked for. Its screen, when it is open, says it itself.
  const leaveAsk = !!read && !!monadSleeve && !!baseAddress && !!leave && !checking('renew') && !monadLost.some((l) => !isOver(l))
  // otto/mamoru#692: closed, it is the line under the title, and Start is under the positions.
  const stopId = stopped ? stoppedBy(opList) : null
  const cases = read ? signCases({ approval: approvalAsk ? asked! : null, stopped: canRestart && !(stopId !== null && closed.includes(stopId)), start: canStart, one: !canStart && oneOpen, leave: leaveAsk }) : []
  const signFirst = cases[0] ?? null
  // otto/mamoru#512: only while the flag covers the account: a read cached before it went off shows nothing.
  const recoveryAsks = mine?.accountKey && mine.recoveryAlertBanner === true ? (recoveries.data?.requests ?? []) : []
  const askedFor = mine?.accountKey ?? ''
  const asks = recoveryBand(recoveryAsks, mine?.recoveryAlertBanner === true ? (recoveryOff[askedFor] ?? []) : [], recoveries.dataUpdatedAt)
  const passed = toldBy(recoveryOff[askedFor] ?? [], asks.waiting)
  useEffect(() => {
    if (passed !== recoveryOff[askedFor] && passed.length) setRecoveryOff((all) => ({ ...all, [askedFor]: toldBy(all[askedFor] ?? [], asks.waiting) }))
  }, [passed, recoveryOff, askedFor, asks.waiting])
  // otto/mamoru#682: an approval of a strategy that came to nothing, or that nobody could say of, with its stage closed.
  const ended = stage === null && (strategyHere?.state === 'unsure' || strategyHere?.state === 'refused') ? strategyHere : null
  /** That one has a line of the history, which says it below. */
  const itsLine = ended?.state === 'refused' ? ended.line : undefined
  // otto/mamoru#682: the withdrawals that this page showed as gone, until it has said of each that it failed.
  const heard = useRef<Heard>(new Map())
  const owed = (op: OpView) => stillToSay(op, opList, heard.current)
  const histRows = historyRows(opList, { chainName: chain.name, live: noPositions ? null : (plan?.id ?? null), ...(choices ? { choices } : {}), owed })
  // otto/mamoru#682: not from the last visit's history, where what failed may be done by now, nor beside its account: a retry acts on both.
  const opsNow = opsKept || kept ? [] : opList
  // otto/mamoru#682: the transaction of a strategy is nothing to approve again once another one was chosen, which the strategy says: until that is read nothing is said of it.
  const choicesPending = strategiesOn && strategy.isPending
  const lastMove = opsNow.find((o) => o.strategyMove && toDoAgain(o, opsNow))
  /** A Stop took its turn, which was said once; its notice was closed; another one was chosen since; or what comes of a later one is what is said now. */
  const moveOver = (op: OpView) => stoppedFirst(op, opList) || closed.includes(op.opId) || chosenSince(op, choices ?? []) || !!sentStrategy || (ended !== null && !itsLine)
  // A failed owner operation still to approve again, from the last 7 days. Not while the screen where that is done is open, or says it itself.
  const retries = (opsKept || kept ? [] : histRows).flatMap((r) => {
    if (r.entry.type !== 'op' || r.entry.op.opId !== r.id) return []
    const op = r.entry.op
    if (op.strategyMove ? choicesPending || moveOver(op) : closed.includes(op.opId)) return []
    return toDoAgain(op, opList, owed) && op.kind !== inDialog && !said.includes(op.opId) && Date.now() - Date.parse(op.updatedAt) < RETRY_NOTE_MS ? [{ r, op }] : []
  })
  const itsOp = itsLine ? opList.find((o) => o.opId === itsLine) : undefined
  // Said once: by its line, or here when the history does not have that line.
  const unsaid = ended && (!itsLine || !(retries.some(({ op }) => op.opId === itsLine) || closed.includes(itsLine) || sentStrategy || (itsOp && chosenSince(itsOp, choices ?? [])))) ? ended : null
  // otto/mamoru#682: what came to nothing, or could not be checked, one at a time too, and the next one once it is approved again or closed.
  const failures = failuresInOrder({ lost: lostLines.filter(isOver), refused: unsaid?.state === 'refused' ? unsaid : null, rows: retries })
  // otto/mamoru#617 (spec 019 ST-10, ST-14, ST-17), #616: one notice at a time (lib/notices.ts). The strategy waits behind any
  // signature and until the account's security is settled. Whoever only looks at the account sees its strategy, with nothing to press.
  const choosable = !!strategyView && !past && canChoose(read)
  // otto/mamoru#634: neither is known before its own reads are in (or gave up).
  const fundsRead = !!read || liveDown
  const awayIn = !otherChains.isLoading && (fundsElsewhere(otherChains.data).length === 0 || !(bridgeOut.isLoading || sibling.isLoading))
  const [awayLate, setAwayLate] = useState<string | null>(null)
  const awayWaits = fundsRead && !awayIn
  useEffect(() => {
    if (!awayWaits) return
    const t = setTimeout(() => setAwayLate(accountKey), AWAY_MS)
    return () => clearTimeout(t)
  }, [awayWaits, accountKey])
  const awayRead = awayIn || awayLate === accountKey
  const strategyRead = sessionRead && (!strategiesOn || (fundsRead && !strategy.isPending && !opsPending))
  const canChooseNow = choosable && !mine?.readOnly
  /** One of an earlier visit did not go through: what comes after it waits for this visit's history, and not for long. */
  const failureFirst = oldFailure && !ops.isError && !heldEnough
  const awayAsk = away.asks.find((a) => !closed.includes(elsewhereId(a.c.chainId))) ?? null
  const notice = homeNotice({
    sec: security.sec,
    recovery: asks.waiting.length > 0 || asks.off.length > 0,
    failed: failures.length > 0 || (opsPending || (choicesPending && !!lastMove && !moveOver(lastMove)) ? null : false),
    over: over && !closed.includes(OVER) ? (failureFirst ? null : true) : false,
    signature: cases.length > 0 ? (failureFirst ? null : true) : fundsRead ? false : null,
    // Behind a guardian nobody knows, so not before that is read.
    elsewhere: !awayRead || security.pending ? null : awayAsk !== null,
    // Nor is one asked for while nobody can say what came of the last one.
    strategies: strategyRead ? choosable && !empty && !strategyView.choice && !sentStrategy && !undecided(strategyHere) && !checking('strategy') && !strategyView.keptPools && !mine?.readOnly : null,
    recoveryOffered: recoveryOffered(mine),
  })
  const failure = notice === 'failed' ? failures[0]! : null
  useEffect(() => {
    // Under an open dialog, with the example, on a tab with no notices or in a window that is not in front, nobody has seen it.
    const seen = quiet || (depositFirstOn && example) || document.hidden || document.querySelector('dialog[open]') ? null : failure
    heard.current = heardOf(heard.current, opList, seen && 'op' in seen ? [seen.op] : [])
    if (seen && 'lost' in seen) lostSends.seen(seen.lost.id, failures.flatMap((f) => ('lost' in f ? [f.lost.id] : [])))
  })
  // otto/mamoru#512, #497: one band for every request, whatever its network.
  const recoveryNote =
    notice === 'recovery' ? (
      <RecoveryNotice
        key={mine!.accountKey!}
        requests={asks.waiting}
        accountKey={mine!.accountKey!}
        off={asks.off}
        cancelOn={mine!.readOnly ? null : ((mine!.address as Hex0x | undefined) ?? null)}
        onCancelled={(request) => setRecoveryOff((all) => ({ ...all, [askedFor]: [...(all[askedFor] ?? []), { request, at: Date.now(), told: false }] }))}
        onSecurity={() => {
          setRecoveryOff((all) => ({ ...all, [askedFor]: (all[askedFor] ?? []).map((c) => ({ ...c, told: true })) }))
          openSecurityPanel()
        }}
      />
    ) : null
  // What holds the band hides the others: their steps stay mounted (or in this page's state), so nothing prepared is lost.
  const signs = notice === 'signature'
  // The renewal's own dialog opens by itself: not over a recovery the owner has to cancel, nor before that is known. Once open
  // it stays, or a passkey answer on its way would be lost.
  const signWaits = notice === 'recovery' || (notice === 'security' && ownersFirst(security.sec))
  const ownersPending = !sessionRead || security.pending || recoveries.isLoading
  const renewOpen = renewAsked && dialog === null && awayAt === null && !example && (renewShown.current || !(signWaits || ownersPending))
  // After the commit: a render React throws away has shown nothing.
  useLayoutEffect(() => {
    renewShown.current = renewOpen
  }, [renewOpen])
  const signPos = { i: 1, n: cases.length }
  const signBanner = !read || !signs ? null : signFirst === 'approval' ? (
    <ApprovalRow key={approvalRowKey(read.approval!)} approval={read.approval!} onOpen={openApproval} pos={signPos} />
  ) : signFirst === 'stopped' ? (
    <StoppedRow onRestart={start} onClose={() => stopId !== null && closeNotice(stopId)} pos={signPos} />
  ) : signFirst === 'one' ? (
    <OneApprovalStart flow={one} title={homeCopy.notRunning} startLabel={homeCopy.start} pos={signPos} />
  ) : null
  // Start stays mounted while another case holds the band, hidden, so a prepared Start is not lost when one comes first.
  const startRow = read && canStart ? <StartRow accountKey={accountKey} funded={hasMoney(read)} one={one} pos={signs && signFirst === 'start' ? signPos : null} /> : null
  // One instance whatever holds the band, so its open screen survives the last step (it then says it is done).
  const leaveCard = read && monadSleeve && baseAddress ? <LeaveMonadCard baseKey={accountKey} monadKey={monadSleeve.accountKey} home={baseAddress} view={leave} pos={signs && signFirst === 'leave' ? signPos : null} /> : null

  const strategiesNotice = notice === 'strategies' && tab === 'portfolio' ? <StrategiesNotice onOpen={() => setStage({ from: 'portfolio' })} /> : null
  const securityNote = (notice === 'security' || notice === 'backup') && security.sec?.known ? <SecurityNotice sec={security.sec} onOpen={openSecurityPanel} act={mine?.readOnly !== true} /> : null
  const strategyAt = choosable && !opsPending ? strategyNow(strategyView, read!, opList, Date.now(), sentStrategy) : null
  // The history is not polled between two steps of a change: each reading of the account asks for it again until it ends.
  const changing = !!strategyAt && strategyAt.state !== 'set'
  useEffect(() => {
    if (changing) void qc.invalidateQueries({ queryKey: queryKeys.ops(accountKey) })
  }, [changing, funding.dataUpdatedAt, qc, accountKey])
  const strategyRow = strategyAt ? <StrategyRow {...strategyAt} {...(mine?.readOnly ? {} : { onChange: () => setStage({ from: 'positions' }) })} /> : null
  const stageOffered = strategiesNotice !== null || (strategyRow !== null && tab === 'positions' && !mine?.readOnly)
  useEffect(() => {
    // Its chunk is here before the tap.
    if (stageOffered) return whenIdle(() => void StrategyFlow.preload().catch(() => undefined))
  }, [stageOffered])

  // otto/mamoru#510: POSITIONS has a dot while money is moving (a transfer between networks, a move the engine works
  // through, an operation in progress); HISTORY while there are rows newer than this viewer's last visit to History.
  const moving = !!f && (transfers.length > 0 || away.going !== null || !!plan || !!f.progress || !!f.engine?.placing)
  const latestAt = ops.isSuccess ? (histRows.reduce<string | null>((a, r) => (r.entry.type === 'op' && isSent(r.entry.op) ? a : a === null || Date.parse(r.at) > Date.parse(a) ? r.at : a), null) ?? null) : null
  const [seenAt, setSeenAt] = useState(() => readHistorySeen(accountKey))
  useEffect(() => {
    if (!ops.isSuccess || opsKept) return
    // Opening History clears its dot; the first read with no record is the baseline, so a first visit shows no dot. An
    // empty history is seen as of the epoch (never the device clock, which may run ahead): its first row brings the dot.
    const at = latestAt ?? new Date(0).toISOString()
    if (tab === 'history' || seenAt === null) {
      if (seenAt !== null && !historyDot(at, seenAt)) return
      writeHistorySeen(accountKey, at)
      setSeenAt(at)
    }
  }, [tab, latestAt, seenAt, ops.isSuccess, opsKept, accountKey])
  const dots = { positions: moving, history: tab !== 'history' && !opsKept && historyDot(latestAt, seenAt) }
  const actionsOff = { addOff: liveDown || !!past || fromChain, withdrawOff: !s || liveDown || !!past || fromChain || !!sentStrategy || lostSends.checking(accountKey, 'transfer') }
  // A withdrawal is approved again when the button is on. Nor is a strategy approved again while another one may still arrive.
  const canRetry = (kind: Retried): boolean | null => (mine?.readOnly ? null : kind === 'strategy' ? (canChooseNow ? !sentStrategy && !undecided(strategyHere) && !lostSends.checking(accountKey, 'strategy') : null) : kind === 'renew' ? approvalAsk || null : kind === 'activate' ? canStart || canRestart || null : kind !== 'transfer' || !actionsOff.withdrawOff)
  // otto/mamoru#682: a withdrawal opened on the last visit's figures waits for a first reading that this button would open on.
  const waitsOnCopy = dialog === 'withdraw' && (kept || (onCopy && actionsOff.withdrawOff))
  if (waitsOnCopy !== onCopy) setOnCopy(waitsOnCopy)
  // otto/mamoru#521: on the deposit-first Portfolio the card is the action; the header keeps its title only.
  // otto/mamoru#475: REPORT and its period card on Portfolio, while the /ops flag user_report covers the account.
  const report = tab === 'portfolio' && placed?.userReport === true && chain.chainId === BASE_SLEEVE.chainId ? <ReportAction key={accountKey} accountKey={accountKey} since={vsIdle.data?.since ?? null} off={!sessionRead} /> : undefined
  // otto/mamoru#520 (Ot, 8 Dec): Stats is one page, the same for everyone: no actions, banners, notices or signatures.
  const quiet = tab === 'stats' || !!exampleFrame
  const askedShown = read ? askedStatus(opList, read, heldBack) : null
  // Over a quarter of an hour old, what was kept says so, in the line that is there anyway: nothing under it moves. The oldest of what this tab
  // still shows: the reads come apart, and one of them may not come. Earnings that could not be read say their own age.
  const ofKept = tab === 'stats' ? [] : tab === 'history' ? [opsKept && ops.dataUpdatedAt] : [kept && !!f && !past && funding.dataUpdatedAt, vsKept && !past && !!vsShown.view && !vsShown.oldSince && vsIdle.dataUpdatedAt, opsKept && !!plan && ops.dataUpdatedAt]
  const keptAt = Math.min(...ofKept.map((at) => (at === false ? Number.POSITIVE_INFINITY : at)))
  const [, minute] = useReducer((n: number) => n + 1, 0)
  const aging = Number.isFinite(keptAt)
  // So does the line of what is being checked, which says something else when that takes long.
  const checks = [...lostLines.filter((l) => !isOver(l)), ...(ended?.state === 'unsure' ? [{ kind: 'strategy' as const, at: ended.since }] : [])]
  const ticks = aging || checks.length > 0 || away.checking
  useEffect(() => {
    if (!ticks) return
    const t = setInterval(minute, 60_000)
    return () => clearInterval(t)
  }, [ticks])
  const ageOf = (at: number) => (Date.now() - at > SAY_AGE_MS && Number.isFinite(at) ? homeCopy.pastReading(agoText(new Date(at).toISOString())) : undefined)
  const keptAgo = ageOf(keptAt)
  const stuck = read?.progress?.bridge && bridgeStuck(read.progress.bridge) ? read.progress.bridge : null
  // otto/mamoru#682, #692: what is on its way, and how the account is, are no notice, and take the place of the line under the title (lib/notices.ts).
  const between = tab === 'positions' && workingShown ? null : betweenLine(transfers, stuck?.chainId ?? null)
  // otto/mamoru#692: on Positions, a row for each other network that has something, or that it goes from, which opens what there is to know and to do.
  const going = away.going?.replace(/\.$/, '')
  const awayRows = [...(going && !away.there.some((c) => c.chainId === BRIDGE_CHAIN_ID) ? [{ id: BRIDGE_CHAIN_ID, name: elsewhereCopy.ethereum, text: going }] : []), ...away.there.map((c) => ({ id: c.chainId, name: c.name, text: (c.chainId === BRIDGE_CHAIN_ID && going) || elsewhereCopy.row(c) }))].map((r) => (
    <ElsewhereRow key={r.id} name={r.name} text={maskText(r.text)} onOpen={() => openAway(r.id, null)} />
  ))
  const line = homeLine({
    down: liveDown || read?.source === 'chain',
    old: keptAgo,
    way: onItsWay({
      history: tab === 'history',
      out: inDialog === 'transfer' ? null : goingOut(opList),
      asked: askedShown?.tier === 'acting' && inDialog === null ? askedShown.line : null,
      strategy: sentStrategy && !(tab === 'positions' && strategyRow) ? sentStrategy.strategy : null,
      checks,
    }),
    // Positions has each one in a row that opens, and why one is late.
    ethereum: tab === 'positions' && f ? null : away.going,
    between,
    needs: over && notice !== 'over' && !failureFirst ? lineCopy.over(usd(ceilCents(BigInt(over.excessUsdc)))) : below ? lineCopy.below(usd(ceilCents(below.missingUsdc))) : null,
    stopped: stopped && !(signs && signFirst === 'stopped'),
  })
  const doing = line && line.kind !== 'age' ? line.text : null
  // Said there, or by its dialog, it is not said by the status line too, which keeps its room.
  const askedOnTop = !!askedShown && (doing === askedShown.line || (askedShown.tier === 'acting' && inDialog !== null))
  const engineStatusShown = whole ? ((askedOnTop ? null : askedShown) ?? shownStatus(plan, whole.f, rejoin, between !== null && doing === between)) : null
  const engineShown = engineStatusShown?.line ?? null
  // No live read and no past one: said where the balance would be. Waiting for the first read: a placeholder in the tab.
  const noBalance = !f && liveDown && !past
  // otto/mamoru#517 (6): the tabs' one loading look, the same on Portfolio, Positions, History and Stats.
  const skeleton = !f && !liveDown ? <TabSkeleton /> : null
  const arrives = useArrival(skeleton !== null || emptyPending)
  // otto/mamoru#510 (gate of PR 475): a notice is in the frame, on all four tabs, never inside one tab. otto/mamoru#692: only what the person can
  // act on is one, and one at a time; what the total lacks is said beside it.
  const unpricedIdle = read && whole ? [...new Set(whole.s.idleTokens.filter((t) => t.unpriced).map((t) => t.token))] : []
  const note = (key: string, body: ReactNode, testid = 'frame-note') => (
    <div key={key} className="wc-note" data-testid={testid}>
      {body}
    </div>
  )
  /** What came to nothing, with the way to approve it again and the way to have read it. */
  const failureNote = (f: (typeof failures)[number]): ReactNode => {
    if ('lost' in f) {
      const again = (kind: Retried | MoveKind) => (isMove(kind) ? (!mine?.readOnly && away.asks.some((a) => a.act === kind) ? true : null) : canRetry(kind) && !(kept || opsKept))
      const onRetry = (kind: Retried | MoveKind) => (lostSends.drop(f.lost.id), isMove(kind) ? openAway(BRIDGE_CHAIN_ID, kind) : retry(kind))
      return note(`lost:${f.lost.id}`, <LostNote l={f.lost} can={again} onRetry={onRetry} onClose={() => lostSends.close(f.lost.id)} />, 'lost-note')
    }
    const line = 'op' in f ? (f.op.kind === 'transfer' || f.op.kind === 'exit' || f.op.strategyMove ? failedLine(f.op) : f.r.text) : itsLine ? STRATEGY_FAILED : f.refused.message
    return note(
      'op' in f ? `retry:${f.r.id}` : 'strategy',
      <span className="flex flex-wrap items-center justify-between gap-3" role="status">
        <span className="text-[0.85rem]">{maskText(line)}</span>
        <span className="flex gap-2">
          <AgainButton on={canRetry('op' in f ? againOf(f.op) : 'strategy')} onAgain={() => ('op' in f ? retry(againOf(f.op), f.op) : chooseAgain(f.refused.strategy, f.refused))} />
          <button type="button" className="chipbtn" onClick={() => ('op' in f ? closeNotice(f.op.opId) : itsLine ? closeNotice(itsLine) : pendingApproval.end(accountKey, f.refused, null))}>
            {lostCopy.close}
          </button>
        </span>
      </span>,
      'op' in f ? 'retry-note' : 'strategy-refused',
    )
  }
  // Start is offered once: by the band, by what did not go through, or under the positions.
  const startAgain = !!failure && ('op' in failure ? failure.op.kind === 'activate' : 'lost' in failure && failure.lost.state === 'never' && failure.lost.kind === 'activate')
  const frameNotes: ReactNode[] = [
    ...(failure ? [failureNote(failure)] : []),
    ...(over && notice === 'over'
      ? [
          note(
            'over',
            <span className="flex flex-wrap items-center justify-between gap-3" role="status">
              <span className="text-[0.85rem]">{homeCopy.overCap(over)}</span>
              <span className="flex gap-2">
                {mine?.readOnly ? null : (
                  <button type="button" className="chipbtn" disabled={actionsOff.withdrawOff} onClick={() => withdraw(usdInput(ceilCents(BigInt(over.excessUsdc))))}>
                    {maskText(homeCopy.overCapAct(over))}
                  </button>
                )}
                <button type="button" className="chipbtn" onClick={() => closeNotice(OVER)}>
                  {lostCopy.close}
                </button>
              </span>
            </span>,
            'over-cap',
          ),
        ]
      : []),
    ...(awayAsk && notice === 'elsewhere'
      ? [
          note(
            'elsewhere',
            <span className="flex flex-wrap items-center justify-between gap-3" role="status">
              <span className="text-[0.85rem]">{maskText(awayAsk.text)}</span>
              <span className="flex gap-2">
                {awayAsk.act && !mine?.readOnly ? (
                  <button type="button" className="chipbtn" aria-haspopup="dialog" onClick={() => openAway(awayAsk.c.chainId, awayAsk.act)}>
                    {askLabel[awayAsk.act]}
                  </button>
                ) : null}
                <button type="button" className="chipbtn" onClick={() => closeNotice(elsewhereId(awayAsk.c.chainId))}>
                  {lostCopy.close}
                </button>
              </span>
            </span>,
            'elsewhere',
          ),
        ]
      : []),
  ]
  // otto/mamoru#634: the band and Withdraw arrive with reads of their own; until those are in, the tab keeps the room and the
  // buttons it had on the last visit. Withdraw is off until there is something it can act on, as with a past reading.
  const wrap = useRef<HTMLDivElement>(null)
  const settled = fundsRead && strategyRead && !ownersPending && !opsPending && awayRead
  const readActions = headActions({ tab, example, empty, noWithdraw })
  const look = useLastLook({ accountKey, tab, settled, live: !liveDown && !security.failed && !recoveries.isError && !strategy.isError, head: readActions, wrap })
  const shownActions = f || liveDown ? readActions : (look.head ?? readActions)
  const head = exampleFrame || tab === 'stats' ? <TabHead tab={tab} /> : <TabHead tab={tab} sub={line?.kind === 'age' ? line.text : undefined} doing={doing === null ? null : maskText(doing)} still={line?.kind === 'state'} actions={shownActions === 'none' ? null : { onAdd: addMoney, onWithdraw: shownActions === 'both' ? () => withdraw() : null, ...actionsOff, report }} />
  // The example's notice, first in the frame and the one live control while the example shows (see `inert` below).
  const exampleNote = example ? (
    <div className="wc-notes frame-notes" data-testid="example-frame">
      {note(
        'example',
        <ExampleNotice
          addOff={actionsOff.addOff}
          onAdd={() => {
            setExampleAsked(false)
            addMoney()
          }}
          onExit={() => setExampleAsked(false)}
        />,
        'example-note',
      )}
    </div>
  ) : null
  const frame = frameNotes.length ? (
    <div className="wc-notes frame-notes" data-testid="frame-notes">
      {frameNotes}
    </div>
  ) : null

  return (
    <>
    <main className={enters ? 'page home enter' : 'page home'} data-tab={tab}>
      <title>{tab === 'portfolio' ? 'Mamoru' : `Mamoru · ${tabCopy[tab].title}`}</title>
      <PullToRefresh onRefresh={() => manual.run({ note: false })} />
      <TopNav dots={dots} live={<LiveSync chain={fromChain} updatedAt={funding.dataUpdatedAt} intervalMs={fundingInterval(funding.data, pollFast, FUNDING_IDLE_MS)} fetching={funding.isFetching} down={liveDown} note={manual.note} onRefresh={() => void manual.run()} />} />
      {quiet ? null : exampleNote}
      {/* otto/mamoru#520: the visitor's example account: its one banner, with OPEN ACCOUNT, where a signature would be. */}
      {exampleFrame && tab !== 'stats' ? exampleFrame.banner : null}
      {/* otto/mamoru#521 (Ot, 4 Dec): while the example shows, the deposit is its one action: the frame's notices and
          their buttons (signature, Start, restart, Leave Monad, retry) are hidden, kept mounted so a prepared step is not
          lost, and come back as they were when the example closes. otto/mamoru#520: the same on Stats, for everyone. One
          wrapper on every tab, so switching to Stats (or the example opening) never remounts what it holds. */}
      <div ref={wrap} className="frame-wrap" inert={(depositFirstOn && example) || quiet} hidden={(depositFirstOn && example) || quiet} data-example={(depositFirstOn && example) || undefined}>
        {recoveryNote}
        {signBanner}
        {startRow}
        {leaveCard}
        {securityNote}
        {strategiesNotice}
        {frame}
        {look.room ? (
          <div className="band-room" style={{ height: look.room }} aria-hidden="true" data-testid="band-room">
            <i />
          </div>
        ) : null}
      </div>
      {head}
      {tab === 'portfolio' ? (
        skeleton && !past ? (
          skeleton
        ) : example ? (
          <ExampleAccount stats={exampleStats.data} view="portfolio" />
        ) : empty && f ? (
          <DepositFirst
            kind={empty}
            address={f.address}
            capUsdc={f.capUsdc}
            minUsdc={f.deployMinUsdc ? BigInt(f.deployMinUsdc) : null}
            active={f.active}
            onConfirmed={() => void qc.invalidateQueries({ queryKey: queryKeys.funding(accountKey) })}
            onExample={() => {
              setExampleAsked(true)
              window.scrollTo({ top: 0 })
            }}
          />
        ) : emptyPending ? (
          <TabSkeleton />
        ) : noBalance ? (
          <p className="no-read" data-testid="no-reading">
            {homeCopy.noBalance}
          </p>
        ) : (
        <>
          <Balance
            actions={false}
            arrives={arrives}
            s={s}
            vsIdle={past ? null : vsIdleLess(vsShown.view, opList, total)}
            vsIdleOld={past ? null : vsShown.oldSince}
            vsIdleLoading={!past && vsShown.coming}
            vsIdleNetComing={!past && vsShown.netComing}
            mamoruAprPct={apy.data?.monthlyPct ?? null}
            onAdd={addMoney}
            onWithdraw={() => withdraw()}
            past={past}
            down={liveDown}
            chain={fromChain ? (f?.chainRead ?? { positions: 'unknown', listedAt: null }) : null}
            total={total}
            scopeNote={past && !cached ? moneyCopy.pastScope : [totalScopeNote(f, !!monadSleeve, false), unpricedIdle.length ? homeCopy.unpricedIdle(unpricedIdle) : null, away.there.length ? maskText(elsewhereCopy.total(away.there)) : null].filter(Boolean).join(' ') || null}
            transfers={[]}
          />
          {/* No positions: what is idle, under the total (with positions it is under the table, on Positions). */}
          {f && noPositions ? <IdleNote s={whole!.s} monad={hasMonad} gasWei={f.active ? f.eth : undefined} facts={idleFacts(whole!.f, rejoin)} /> : null}
          {engineShown ? <EngineLine line={maskText(engineShown)} tier={engineStatusShown!.tier} hush={askedOnTop} /> : null}
        </>
        )
      ) : tab === 'positions' ? (
        !f ? (
          // No live read: the line says why; waiting for the first read, a placeholder.
          (skeleton ?? (
            <p className="no-read" data-testid="no-positions">
              {homeCopy.noPositions}
            </p>
          ))
        ) : example ? (
          <ExampleAccount stats={exampleStats.data} view="positions" />
        ) : empty ? (
          <EmptyPointer line={empty === 'never' ? depositFirstCopy.positionsNever : depositFirstCopy.positionsWithdrawn} testid="positions-empty" />
        ) : (
          <>
            {strategyRow}
            {awayRows.length ? <div className="wc-notes frame-notes">{awayRows}</div> : null}
            {noPositions ? (
              <IdleNote s={whole!.s} monad={hasMonad} gasWei={f.active ? f.eth : undefined} facts={idleFacts(whole!.f, rejoin)} />
            ) : (
              <Working asked={askedOnTop ? null : askedShown} hush={askedOnTop} plan={plan} rejoin={rejoin} f={whole!.f} poolReads={pools.data} monad={hasMonad} s={whole!.s} apy={apy.data} pools={vsShown.rows?.pools ?? null} savingsUsd={vsShown.rows?.savingsUsd ?? 0} firstDays={vsShown.rows?.apr.reason === 'first-30-days'} price={price} otherChainsUsdc={otherChainsUsdc} transfers={transfers} onStart={canRestart && !mine?.readOnly && !startAgain && !(signs && signFirst === 'stopped') ? start : null} />
            )}
          </>
        )
      ) : tab === 'stats' ? (
        <div className="sx">
          <StatsContent />
        </div>
      ) : null}
      {/* History stays mounted on every tab, hidden but on the other three, so its filter, its pages and what arrived
          while it was away (#235's glow) survive a tab switch. */}
      {tab === 'history' && (example || historyNone) ? <EmptyPointer line={example ? exampleCopy.history : depositFirstCopy.historyNever} testid="history-empty" onAdd={example ? () => setExampleAsked(false) : undefined} /> : null}
      <div className="tab-history" hidden={tab !== 'history' || example || historyNone} data-testid="tab-history">
        <History ops={opList} owed={owed} {...(choices ? { choices } : {})} {...(kept || opsKept ? {} : { onRetry: retry, canRetry })} loaded={sessionRead && ops.isSuccess && !opsKept && (!strategiesOn || !strategy.isPending)} pending={ops.isPending || (strategiesOn && strategy.isPending && !opsPainted)} live={noPositions ? null : (plan?.id ?? null)} />
      </div>
      <SiteFooter />

      <Modal open={awayAt !== null} onClose={() => setAwayAt(null)} title={elsewhereCopy.sheet(otherChains.data?.chains.find((c) => c.chainId === awayAt)?.name ?? elsewhereCopy.ethereum)}>
        {awayAt !== null ? <ElsewhereSheet accountKey={accountKey} chainId={awayAt} startPending={startPending} act={!mine?.readOnly} begin={begin} /> : null}
      </Modal>
      {f && s ? (
        <>
          <Modal open={dialog === 'add'} onClose={() => setDialog(null)} title={homeCopy.add}>
            {/* The address to send to is always one read in this visit (otto/mamoru#682). */}
            {read ? (
              <DepositDetails
                address={read.address}
                capUsdc={read.source === 'chain' && !read.chainRead?.capKnown ? undefined : read.capUsdc}
                minUsdc={shortNow?.minUsdc ?? null}
                onSent={comesIn}
                onConfirmed={() => {
                  // otto/mamoru#191: no Sent screen to close by hand. Base confirmed (and said so): close, read the balance now.
                  setDialog(null)
                  void qc.invalidateQueries({ queryKey: queryKeys.funding(accountKey) })
                }}
              />
            ) : liveDown ? (
              <p className="err m-0">{homeCopy.noReading}</p>
            ) : (
              // About as tall as what comes, so the sheet does not move when it does.
              <div className="h-[33rem] overflow-hidden">
                <TabSkeleton />
              </div>
            )}
          </Modal>
          <WithdrawDialog ops={opList} guess={!!reading && isGuess(reading, left)} key={withdrawSeed} accountKey={accountKey} s={s} open={dialog === 'withdraw'} onClose={() => setDialog(null)} initialAmount={withdrawSeed} deployed={f.deployed} nothing={noWithdraw} onAdd={addMoney} savings={withdrawTiersOn && s.held === 0n ? less(savingsMax(f), leaving) : null} maxOff={!sessionRead} kept={waitsOnCopy ? { ...(kept ? { ago: ageOf(funding.dataUpdatedAt) } : {}), ...(liveDown ? { off: homeCopy.noReading } : fromChain ? { off: homeCopy.withdrawalsPaused } : {}) } : null} />
          {read ? (
            <>
              <StopDialog ops={opList} accountKey={accountKey} s={s} open={dialog === 'stop'} onClose={() => setDialog(null)} />
              <StartDialog ops={opList} accountKey={accountKey} s={s} open={dialog === 'start'} onClose={() => setDialog(null)} />
            </>
          ) : null}
          {f.approval && asked && !renewing && !leaveRenews && approvalOpen && (renewAsk || f.approval.renewDue || f.approval.paused || f.approval.expired || (f.approval.missing ?? 0) > 0 || f.approval.usage || f.approval.upgrade || f.approval.capRaise) ? (
            // otto/mamoru#142 review: a renewal that moves to the mix with Monad always goes through its consent and the
            // Monad step, due, expired or paused alike: never a one-tap renewal to it, never one the Worker must refuse.
            f.approval.upgrade && isMultichainTarget(f.approval.upgradePolicy) && !isVaultMove(f.approval) ? (
              <MonadUpgradeDialog key={approvalRowKey(f.approval)} accountKey={accountKey} approval={f.approval} open={renewOpen} onClose={closeRenewAsk} />
            ) : (
              <RenewDialog key={approvalRowKey(f.approval)} accountKey={accountKey} approval={f.approval} open={renewOpen} onClose={closeRenewAsk} />
            )
          ) : null}
        </>
      ) : null}
      {stage && read && strategyView && !mine?.readOnly ? (
        <Suspense fallback={null}>
          <StrategyFlow accountKey={accountKey} f={read} ops={ops.data ? opList : null} byPool={apy.data?.byPool} view={strategyView} sent={sentStrategy} from={stage.from} {...(stage.at ? { at: stage.at } : {})} onClose={() => setStage(null)} />
        </Suspense>
      ) : null}
    </main>
    </>
  )
}
