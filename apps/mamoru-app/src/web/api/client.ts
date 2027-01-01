import { createContext, useContext } from 'react'
import { isValidPriceDivergence } from '../lib/price-divergence.ts'
import { noteApproval, passkeyHint } from '../lib/passkey-sign.ts'
import type { GuardianStatusJson } from '@mamoru/account/guardian'
import { withBuiltTeam } from '@mamoru/account/team-safe/built'
import type { BackupProof } from '@mamoru/account/backup-owner'
import type { BackupChallenge, BackupDone, BackupToSign, FollowAnswer, FollowDone, SentWithBase } from '../lib/account-security.ts'
import type { GuardianToSign } from '../lib/guardian.ts'
import type { RecoveryClient } from '../lib/recovery-flow.ts'
import { isMoveState, isOpView } from '@mamoru/domain'
import type {
  ApiError,
  ApyView,
  AppConfig,
  BridgeOutToSign,
  BridgeOutView,
  EthConvertToSign,
  EthereumSiblingToSign,
  EthereumSiblingView,
  DashboardPayload,
  FeedbackRequest,
  FeedbackResponse,
  FundingView,
  OpView,
  OtherChainsView,
  OwnerPending,
  OwnerRequest,
  SecondMethodChallenge,
  SecondMethodKind,
  SecondMethodRequest,
  OwnerSignature,
  OwnerTxToSign,
  OwnerResponse,
  PoolsResponse,
  RecoveryRequestsView,
  SessionView,
  SignInChallenge,
  SignInRequest,
  SupportSignInChallenge,
  SupportSignInRequest,
  SleeveView,
  StatsView,
  StrategyChallenge,
  StrategyChoice,
  StrategyMoveRequest,
  StrategyRequest,
  StrategyView,
  TransferPlan,
  TransferRequest,
  WithdrawAsset,
  YieldLedgerView,
} from '@mamoru/domain'

/** `GET /api/accounts/:key/vs-idle` (src/api/accounts/vs-idle.ts, otto/mamoru#380). */
export type VsIdleView = {
  asOf: string | null
  totalUsd: number | null
  netDeposited: { usd: number; status: 'complete' | 'partial' | 'none'; since?: string; wait?: 'cover-behind' | 'movement' }
  since: string | null
  /** otto/mamoru#633: the net is missing only because the operator's cover has not caught up with the last read: ask again shortly. */
  wait?: 'cover-behind' | 'movement'
  breakdown: { feesUsd: number; priceMoveUsd: number | null; costsUsd: number; mamoruFeeUsd: number; netUsd: number | null } | null
  pendingUsd: number
  /** Per pool or vault: earned (net, USDC) and APR 30d (null: n/a). */
  pools: { pool: string; earnedUsd: number; aprPct: number | null }[]
  /** Savings inside the vaults, from the operator's savings books (otto/mamoru#481); inside total and fees, never in a share. */
  savingsUsd: number
  /** APR · 30-day avg, the owner's real net APR; null for the first 30 days (show the Mamoru average) or while nothing worked. */
  apr: { pct: number | null; reason: 'first-30-days' | 'not-measured' | null }
  /** otto/mamoru#468: APR · last 24 h, the same definition over the last day; null while nothing worked in it. */
  apr24h?: { pct: number | null; reason: 'first-30-days' | 'not-measured' | null }
  /** otto/mamoru#481: Total value with the uncollected fees, less the Mamoru fee owed; deposited + net with a complete baseline. */
  valueUsd?: number | null
  status: 'complete' | 'partial'
  notCounted: ('flows' | 'fees' | 'vault-yield' | 'history' | 'costs' | 'value')[]
  /** Net by day and the rows up to each day (yield +, costs and fee ≤ 0; price move is the residual), for 1W / 1M / ALL. */
  series: { day: string; netUsd: number; yieldUsd?: number; costsUsd?: number; feeUsd?: number }[]
  /** otto/mamoru#481: Total value by day as shown (its last point is `valueUsd`); drawn while the baseline is not vouched. */
  values?: { day: string; usd: number }[]
  /** otto/mamoru#519: the other benchmarks of the pill, on the days of `series`; only while the /ops flag vs_benchmarks covers the account. */
  benchmarks?: { asset: 'ETH' | 'BTC' | 'mix'; series: { day: string; netUsd: number; holdUsd: number }[] }[]
  /** otto/mamoru#519: why vs. mix is not offered; the select shows it disabled with a note. */
  mixUnavailable?: 'provenance' | 'price'
}

/** `GET /api/accounts/:key/value-series` (src/api/accounts/value-series.ts). */
export type ValueSeriesView = {
  asOf: string | null
  points: { day: string; usd: number; partial?: true; deposited?: number }[]
  chains: number[]
  /** otto/mamoru#380: net deposited now (USDC sent minus withdrawn); `status` says how far the flows reach. */
  netDeposited: { usd: number; status: 'complete' | 'partial' | 'none'; since?: string }
}

// Every call goes to same-origin /api (FR-DSH-019). The SPA never reaches RPC, bundler or MultiBaas.
export type ApiClient = {
  config(): Promise<AppConfig>
  /** null when the API answers 401: nobody is signed in. */
  session(): Promise<SessionView | null>
  dashboard(accountKey: string): Promise<DashboardPayload>
  pools(): Promise<PoolsResponse>
  apy(): Promise<ApyView>
  /** The challenge the new passkey is created over; createOwner sends back what the browser returned for it. */
  registrationChallenge(): Promise<SignInChallenge>
  /** otto/mamoru#462: the challenge the new passkey signs after create(); createOwner sends that assertion as `possession`. */
  possessionChallenge(): Promise<SignInChallenge>
  /** otto/mamoru#495: with `secondMethod: true` the answer is OwnerPending (202): no account and no address until the second way in. */
  createOwner(body: OwnerRequest): Promise<OwnerResponse | OwnerPending>
  /** otto/mamoru#495: the session's passkey waiting for its second way in, or null. */
  secondMethodPending(): Promise<OwnerPending | null>
  secondMethodChallenge(body: { address: string; kind: SecondMethodKind }): Promise<SecondMethodChallenge>
  /** Creates the account (201) with its second way in, bound by the registered passkey, the terms accepted. */
  secondMethod(body: SecondMethodRequest): Promise<OwnerResponse>
  /** Returning owner: a one-time challenge, then the passkey assertion over it. signIn sets the session cookie. */
  signInChallenge(): Promise<SignInChallenge>
  signIn(body: SignInRequest): Promise<SessionView>
  /** otto/mamoru#488: a support link's challenge (asks for its account's credential only), then the assertion over it. */
  supportChallenge(link: string): Promise<SupportSignInChallenge>
  supportSignIn(body: SupportSignInRequest): Promise<SessionView>
  /** otto/mamoru#485: spends an /ops view link; the server sets a read-only view cookie. endOpsView clears it. */
  opsView(link: string): Promise<{ readOnly: true }>
  endOpsView(): Promise<{ ok: true }>
  /** otto/mamoru#473: Log out. The server clears this device's session cookie. */
  signOut(): Promise<{ ok: true }>
  recoveryKit(accountKey: string): Promise<unknown>
  ackRecovery(accountKey: string): Promise<{ ok: true }>
  // Live happy path (fundsGate 'live'). Owner actions are prepared by the API and signed by the passkey here.
  /** `fresh`: bypass the operator's funding-poll cache (otto/mamoru#135) — the Add/Withdraw dialogs ask for this the moment they open, so a stale total never blocks or rejects the owner action about to happen. */
  funding(accountKey: string, opts?: { fresh?: boolean }): Promise<FundingView>
  /** What the account address holds on chains Mamoru does not run on. Never part of the balance. */
  otherChains(accountKey: string): Promise<OtherChainsView>
  /** otto/mamoru#129: uncollected fees, collected, gas Mamoru paid and value vs hold, from the yield ledger. */
  yieldLedger(accountKey: string): Promise<YieldLedgerView>
  /** Spec 013: the public Stats, aggregates only, no session needed. */
  stats(): Promise<StatsView>
  /** Spec 013 STATS-R14: the owner's total value by UTC day, every chain. */
  valueSeries(accountKey: string): Promise<ValueSeriesView>
  /** `benchmarks`: ask for the pill's other benchmarks (otto/mamoru#519), only while the session's `vsBenchmarks` is on. */
  vsIdle(accountKey: string, benchmarks?: boolean): Promise<VsIdleView>
  /** otto/mamoru#475, #476: the one-page PDF of the account for UTC days `from`..`to`, as a file to save. */
  report(accountKey: string, q: { from: string; to: string; preset: 'last' | 'start' | 'custom' }): Promise<{ blob: Blob; filename: string }>
  ops(accountKey: string): Promise<{ ops: OpView[] }>
  /** otto/mamoru#680: what came of an approval, by its id. `readApproval` says whether it is an answer. */
  approval(accountKey: string, prepareId: string): Promise<unknown>
  activatePrepare(accountKey: string): Promise<OwnerTxToSign>
  activate(accountKey: string, sig: OwnerSignature): Promise<OpView>
  withdrawAssets(accountKey: string): Promise<{ assets: { asset: WithdrawAsset; available: boolean; reason?: string }[] }>
  transferPrepare(accountKey: string, body: TransferRequest): Promise<TransferPlan>
  transfer(accountKey: string, sig: OwnerSignature): Promise<OpView>
  stopPrepare(accountKey: string): Promise<OwnerTxToSign>
  stop(accountKey: string, sig: OwnerSignature): Promise<OpView>
  renewPrepare(accountKey: string): Promise<OwnerTxToSign>
  renew(accountKey: string, sig: OwnerSignature): Promise<OpView>
  /** otto/mamoru#617: what the owner chose. `Keep`: "Keep my pools". A choice is an assertion over its challenge, or, the first `70 / 30`, a signed transaction (the two `Move`). */
  strategy(accountKey: string): Promise<StrategyView>
  strategyKeep(accountKey: string): Promise<StrategyView>
  strategyChallenge(accountKey: string, choice: StrategyChoice): Promise<StrategyChallenge>
  strategyChoose(accountKey: string, body: StrategyRequest): Promise<StrategyView>
  strategyMovePrepare(accountKey: string, body: { policyId: string }): Promise<OwnerTxToSign>
  strategyMove(accountKey: string, body: StrategyMoveRequest): Promise<OpView>
  /**
   * otto/mamoru#428 (spec 014), on the account's Safe on Monad (`accountKey` is that Safe's): the return home (revoke
   * Mamoru's sessions there and send its USDC to `home`, the owner's Safe on Base) and, where the engine cannot sell
   * the WMON left, the owner sale that comes first.
   */
  returnHomePrepare(accountKey: string, home: string): Promise<OwnerTxToSign>
  returnHome(accountKey: string, sig: OwnerSignature): Promise<OpView>
  monadSellPrepare(accountKey: string): Promise<OwnerTxToSign>
  monadSell(accountKey: string, sig: OwnerSignature): Promise<OpView>
  /** #133: move the USDC found on Ethereum to this account on Base. */
  bridgeOutPrepare(accountKey: string): Promise<BridgeOutToSign>
  bridgeOut(accountKey: string, sig: OwnerSignature): Promise<BridgeOutView>
  bridgeOutStatus(accountKey: string): Promise<BridgeOutView>
  /** #211: swap the ETH found on Ethereum to USDC in the same account there, so it can be moved. */
  ethConvertPrepare(accountKey: string): Promise<EthConvertToSign>
  ethConvert(accountKey: string, sig: OwnerSignature): Promise<BridgeOutView>
  /** #311: Mamoru's session on the account's own Safe on Ethereum, the second half of the one approval. */
  ethereumSiblingStatus(accountKey: string): Promise<EthereumSiblingView>
  ethereumSiblingPrepare(accountKey: string): Promise<EthereumSiblingToSign>
  ethereumSibling(accountKey: string, sig: OwnerSignature): Promise<EthereumSiblingView>
  /** Works with or without a session. */
  feedback(body: FeedbackRequest): Promise<FeedbackResponse>
  /** otto/mamoru#493 (account_security): the Base Safe's owners, recovery module and guardians, read from chain (#512). */
  guardianStatus(accountKey: string): Promise<GuardianStatusJson>
  /** otto/mamoru#507: a backup owner (own wallet or second passkey) on the Base Safe: challenge, prepare, the passkey's submit. */
  backupOwnerChallenge(accountKey: string, body: { address: string; kind: 'wallet' | 'passkey' }): Promise<BackupChallenge>
  backupOwnerPrepare(accountKey: string, body: { nonce: string; proof: BackupProof }): Promise<BackupToSign>
  backupOwner(accountKey: string, sig: OwnerSignature & { next?: SentWithBase[] }): Promise<BackupDone>
  /** otto/mamoru#675: the account's other networks and what each still needs of the last signer change. It prepares nothing. */
  signerNetworks(accountKey: string): Promise<SignerNetworks>
  /** otto/mamoru#508: the same add on the account's other Safes (Monad design C, Ethereum), once Base has it. */
  backupOwnerFollow(accountKey: string, body: { chainId: number }): Promise<FollowAnswer>
  backupOwnerFollowSubmit(accountKey: string, body: OwnerSignature & { chainId: number }): Promise<FollowDone>
  /** otto/mamoru#512: the passkey cancels a recovery that waits. */
  /** otto/mamoru#594: remove a signer from the account (Base home first; the other Safes follow through backupOwnerFollow). */
  signerRemovePrepare(accountKey: string, body: { owner: string }): Promise<BackupToSign>
  signerRemove(accountKey: string, sig: OwnerSignature & { next?: SentWithBase[] }): Promise<BackupDone>
  guardianRemovePrepare(accountKey: string, body: { guardian: string }): Promise<GuardianToSign>
  guardianRemove(accountKey: string, sig: OwnerSignature): Promise<{ state: 'done'; status: GuardianStatusJson }>
  /** `module`: the recovery module of the request the owner was shown; absent when only its end is known, which the answer then says. */
  guardianCancelPrepare(accountKey: string, body: { module?: string }): Promise<GuardianToSign>
  guardianCancel(accountKey: string, sig: OwnerSignature): Promise<{ state: 'done'; status: GuardianStatusJson }>
  /** otto/mamoru#497: what the recovery screens do with no session: its own chunk, loaded when they open. */
  recovery(): Promise<RecoveryClient>
  /** otto/mamoru#512 (guardian_recovery): recovery requests pending on the owner's Safes, every chain. */
  recoveryRequests(accountKey: string): Promise<RecoveryRequestsView>
  /** Security panel: the owner's own tick that their passkey is backed up (or the untick). */
  setPasskeyBackup(accountKey: string, done: boolean, passkey: string | undefined): Promise<{ done: boolean }>
  /** Security panel (#496): the key of a second passkey the Safe confirmed as owner, so Mamoru knows that signer. */
  recordSecondPasskey(accountKey: string, body: { credentialId: string; x: string; y: string }): Promise<{ ok: true; proxy: string }>
}

/**
 * otto/mamoru#675: where the last signer change of the account stands: the signer Base was last asked to add, and the other
 * networks it has a Safe on. `pending`: sent there and not confirmed; `removes`: the change left there is a removal.
 */
export type SignerNetworks = {
  signer: { address: string; kind: 'passkey' | 'wallet'; onBase: boolean } | null
  /** The set on Base that the states below are said against. */
  owners?: string[]
  /** `adds`, `removes`: of whom the change is that is still missing there, or under way (`pending`). */
  networks: { chainId: number; state: 'in-sync' | 'behind' | 'behind-remove' | 'pending' | 'diverged' | 'unread'; adds?: string; removes?: string }[]
}

export class ApiRequestError extends Error {
  readonly status: number
  readonly code?: string
  /** What was sent may not have arrived: Mamoru got no answer to it either. */
  readonly unsure: boolean

  constructor(status: number, body: (ApiError & { unsure?: boolean }) | null) {
    super(body?.error ?? `HTTP ${status}`)
    this.status = status
    this.code = body?.code
    this.unsure = !!body?.unsure
  }
}

/** The Worker answers within 90 s, or twice that where it asks two things. A connection that hangs longer than this is cut: what waits for it ends. */
const REQUEST_LIMIT_MS = 3 * 60_000

async function request<T>(path: string, init?: RequestInit, limitMs = REQUEST_LIMIT_MS): Promise<T> {
  noteApproval(path, typeof init?.body === 'string' ? init.body : undefined)
  const res = await fetch(path, {
    ...init,
    signal: AbortSignal.timeout(limitMs),
    credentials: 'same-origin',
    headers: { accept: 'application/json', ...(init?.body ? { 'content-type': 'application/json' } : {}), ...passkeyHint(path) },
  })
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as ApiError | null
    throw new ApiRequestError(res.status, body)
  }
  return (await res.json()) as T
}

/** otto/mamoru#595: an early answer older than this (the page sat in a background tab) is not used; the read goes out again. */
export const EARLY_STATS_MAX_MS = 30_000

type EarlyStats = { at: number; res: Promise<StatsView | null>; view?: StatsView | null }

function takeEarly(now: number): EarlyStats | undefined {
  const w = globalThis as { __mamoruStats?: EarlyStats }
  const early = w.__mamoruStats
  if (!early) return undefined
  delete w.__mamoruStats
  return now - early.at < EARLY_STATS_MAX_MS ? early : undefined
}

/**
 * otto/mamoru#595: index.html asks for /api/stats as the page starts on /stats, beside the app's code. When its answer is
 * already here as the app starts, main.tsx puts it in the query cache, so the first paint shows the figures. Once.
 */
export function earlyStatsView(now = Date.now()): StatsView | undefined {
  const early = (globalThis as { __mamoruStats?: EarlyStats }).__mamoruStats
  if (!early?.view) return undefined
  return takeEarly(now)?.view ?? undefined
}

/**
 * otto/mamoru#595: otherwise the first Stats read takes that answer when it comes, once; any later read (the poll, a
 * retry) goes out as usual. Undefined when there is none or it is too old. A failed early answer (an error, a refusal)
 * is never served: the read goes out again and fails or succeeds on its own.
 */
export function earlyStats(now = Date.now()): Promise<StatsView> | undefined {
  const early = takeEarly(now)
  if (!early) return undefined
  return early.res.then((v) => v ?? request<StatsView>('/api/stats')).catch(() => request<StatsView>('/api/stats'))
}

const acct = (k: string, rest: string) => `/api/accounts/${encodeURIComponent(k)}/${rest}`
const post = <T>(path: string, body?: unknown) =>
  request<T>(path, { method: 'POST', body: JSON.stringify(body ?? {}) })

/**
 * An answer that says that nothing left: a refusal, or Mamoru's own word that it could not (503). The Worker's rule for what the operator
 * answers (`nothingSent`) asks a 4xx for a code as well. Here one without it is the Worker's own, from before it passes anything on (an
 * account that is not of who is signed in), or of what stands in front of it.
 */
const refused = (e: unknown): boolean => e instanceof ApiRequestError && ((e.status >= 400 && e.status < 500) || (e.status === 503 && !!e.code && e.code !== 'OPERATOR_ERROR'))

/**
 * otto/mamoru#680: a signed action, sent once. A cut connection, half an answer, a proxy's page or a failure along the way do not say
 * what came of it: it may be on its way, and the flow that sent it looks for it (lib/lost-answer.ts). Nor does a 200 with something else in it.
 */
async function send<T>(path: string, body: unknown, is: (v: unknown, prepareId: unknown) => boolean): Promise<T> {
  // The browser may be wrong about being offline, so a small read decides, before anything signed leaves: any answer to it will do.
  if (typeof navigator !== 'undefined' && navigator.onLine === false)
    await request('/api/config').catch((e: unknown) => {
      if (!(e instanceof ApiRequestError || e instanceof SyntaxError)) throw new ApiRequestError(0, { error: 'You are offline. Try again when you are back.', code: 'OFFLINE' })
    })
  try {
    const answer = await post<T>(path, body)
    if (is(answer, (body as { prepareId?: unknown }).prepareId)) return answer
  } catch (e) {
    if (refused(e)) throw e
  }
  throw new ApiRequestError(504, { error: 'Mamoru is checking it. Look at your account before you approve again.', code: 'SEND_UNKNOWN' })
}
/** The operation of this approval. An operator from before they had names says none. */
const sendOp = (path: string, body: unknown) => send<OpView>(path, body, (v, prepareId) => isOpView(v) && (v.prepareId === undefined || v.prepareId === prepareId))
/** The move that was approved, as its own status has it. */
const sendMove = <T extends BridgeOutView | EthereumSiblingView>(path: string, body: unknown, of: (v: T) => { state: string } | null | undefined) =>
  send<T>(path, body, (v) => !!v && isMoveState(of(v as T)?.state))

/**
 * otto/mamoru#155 (security review on 1c54819): the client boundary, where a prepare response's `divergence` is
 * validated before anything downstream (gating, formatting, the Review screen) ever sees it. A malformed
 * warning fails the whole prepare closed — nothing is set, nothing is submittable, and the owner sees the same
 * calm "try again" treatment as any other prepare failure — rather than either crashing render or silently
 * treating a real (but malformed) divergence as if none were sent.
 */
async function transferPrepareValidated(path: string, body: unknown): Promise<TransferPlan> {
  const plan = await post<TransferPlan>(path, body)
  if (plan.divergence !== undefined && !isValidPriceDivergence(plan.divergence)) {
    throw new ApiRequestError(502, { error: 'Mamoru sent back a price warning it could not read. Nothing was sent. Try again.', code: 'PRICE_DIVERGENCE_INVALID' })
  }
  return plan
}

export const httpClient: ApiClient = {
  config: () => request<AppConfig>('/api/config'),
  session: async () => {
    try {
      return await request<SessionView>('/api/session')
    } catch (e) {
      if (e instanceof ApiRequestError && e.status === 401) return null
      throw e
    }
  },
  dashboard: (accountKey) => request<DashboardPayload>(`/api/accounts/${encodeURIComponent(accountKey)}/dashboard`),
  pools: () => request<PoolsResponse>('/api/pools'),
  apy: () => request<ApyView>('/api/apy'),
  registrationChallenge: () => post<SignInChallenge>('/api/onboarding/challenge'),
  possessionChallenge: () => post<SignInChallenge>('/api/onboarding/possession-challenge'),
  createOwner: (body) => request<OwnerResponse | OwnerPending>('/api/onboarding/owner', { method: 'POST', body: JSON.stringify(body) }),
  secondMethodPending: async () => {
    try {
      return await request<OwnerPending>('/api/onboarding/second-method')
    } catch (e) {
      if (e instanceof ApiRequestError && (e.status === 401 || e.status === 404 || e.status === 410)) return null
      throw e
    }
  },
  secondMethodChallenge: (body) => post<SecondMethodChallenge>('/api/onboarding/second-method/challenge', body),
  secondMethod: (body) => post<OwnerResponse>('/api/onboarding/second-method', body),
  signInChallenge: () => post<SignInChallenge>('/api/auth/challenge'),
  signIn: (body) => post<SessionView>('/api/auth/signin', body),
  supportChallenge: (link) => post<SupportSignInChallenge>('/api/auth/support/challenge', { link }),
  supportSignIn: (body) => post<SessionView>('/api/auth/support/signin', body),
  opsView: (link) => post<{ readOnly: true }>('/api/auth/ops-view', { link }),
  endOpsView: () => post<{ ok: true }>('/api/auth/ops-view/end'),
  signOut: () => post<{ ok: true }>('/api/auth/signout'),
  recoveryKit: (accountKey) => request<unknown>(`/api/onboarding/kit?accountKey=${encodeURIComponent(accountKey)}`),
  ackRecovery: (accountKey) =>
    request<{ ok: true }>('/api/onboarding/recovery-ack', { method: 'POST', body: JSON.stringify({ accountKey }) }),
  funding: (k, opts) => request<FundingView>(acct(k, 'funding') + (opts?.fresh ? '?fresh=1' : '')),
  otherChains: (k) => request<OtherChainsView>(acct(k, 'other-chains')),
  yieldLedger: (k) => request<YieldLedgerView>(acct(k, 'yield')),
  stats: () => earlyStats() ?? request<StatsView>('/api/stats'),
  valueSeries: (k) => request<ValueSeriesView>(acct(k, 'value-series')),
  vsIdle: (k, benchmarks) => request<VsIdleView>(acct(k, benchmarks ? 'vs-idle?benchmarks=1' : 'vs-idle')),
  report: async (k, q) => {
    const res = await fetch(acct(k, `report?${new URLSearchParams(q).toString()}`), { credentials: 'same-origin', headers: { accept: 'application/pdf' } })
    if (!res.ok) throw new ApiRequestError(res.status, (await res.json().catch(() => null)) as ApiError | null)
    const name = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') ?? '')?.[1]
    return { blob: await res.blob(), filename: name ?? `mamoru-report-${q.from}-${q.to}.pdf` }
  },
  // otto/mamoru#340: with the deposit rows (the operator leaves them out for apps that do not ask).
  ops: (k) => request<{ ops: OpView[] }>(acct(k, 'ops?deposits=1')),
  activatePrepare: (k) => post<OwnerTxToSign>(acct(k, 'activate/prepare')),
  activate: (k, sig) => sendOp(acct(k, 'activate'), sig),
  // otto/mamoru#680: the Worker asks the operator for 15 s at most (ASK_TIMEOUT_MS).
  approval: (k, prepareId) => request<unknown>(acct(k, 'approval'), { method: 'POST', body: JSON.stringify({ prepareId }) }, 20_000),
  withdrawAssets: (k) => request<{ assets: { asset: WithdrawAsset; available: boolean; reason?: string }[] }>(acct(k, 'withdraw-assets')),
  transferPrepare: (k, body) => transferPrepareValidated(acct(k, 'transfer/prepare'), body),
  transfer: (k, sig) => sendOp(acct(k, 'transfer'), sig),
  stopPrepare: (k) => post<OwnerTxToSign>(acct(k, 'stop/prepare')),
  stop: (k, sig) => sendOp(acct(k, 'stop'), sig),
  renewPrepare: (k) => post<OwnerTxToSign>(acct(k, 'renew/prepare')),
  strategy: (k) => request<StrategyView>(acct(k, 'strategy')),
  strategyKeep: (k) => post<StrategyView>(acct(k, 'strategy/keep')),
  strategyChallenge: (k, choice) => post<StrategyChallenge>(acct(k, 'strategy/challenge'), choice),
  strategyChoose: (k, body) => post<StrategyView>(acct(k, 'strategy'), body),
  strategyMovePrepare: (k, body) => post<OwnerTxToSign>(acct(k, 'strategy-move/prepare'), body),
  strategyMove: (k, body) => sendOp(acct(k, 'strategy-move'), body),
  renew: (k, sig) => sendOp(acct(k, 'renew'), sig),
  returnHomePrepare: (k, home) => post<OwnerTxToSign>(acct(k, 'return-home/prepare'), { home }),
  returnHome: (k, sig) => sendOp(acct(k, 'return-home'), sig),
  monadSellPrepare: (k) => post<OwnerTxToSign>(acct(k, 'monad-sell/prepare')),
  monadSell: (k, sig) => sendOp(acct(k, 'monad-sell'), sig),
  bridgeOutPrepare: (k) => post<BridgeOutToSign>(acct(k, 'bridge-out/prepare')),
  bridgeOut: (k, sig) => sendMove<BridgeOutView>(acct(k, 'bridge-out'), sig, (v) => v.route),
  bridgeOutStatus: (k) => request<BridgeOutView>(acct(k, 'bridge-out')),
  ethConvertPrepare: (k) => post<EthConvertToSign>(acct(k, 'eth-convert/prepare')),
  ethConvert: (k, sig) => sendMove<BridgeOutView>(acct(k, 'eth-convert'), sig, (v) => v.convert),
  ethereumSiblingStatus: (k) => request<EthereumSiblingView>(acct(k, 'ethereum-sibling')),
  ethereumSiblingPrepare: (k) => post<EthereumSiblingToSign>(acct(k, 'ethereum-sibling/prepare')),
  ethereumSibling: (k, sig) => sendMove<EthereumSiblingView>(acct(k, 'ethereum-sibling'), sig, (v) => v),
  guardianStatus: async (k) => withBuiltTeam(await request<GuardianStatusJson>(acct(k, 'guardian'))),
  backupOwnerChallenge: (k, body) => post<BackupChallenge>(acct(k, 'backup-owner/challenge'), body),
  backupOwnerPrepare: (k, body) => post<BackupToSign>(acct(k, 'backup-owner/prepare'), body),
  backupOwner: (k, sig) => post<BackupDone>(acct(k, 'backup-owner'), sig),
  signerNetworks: (k) => request<SignerNetworks>(acct(k, 'backup-owner/networks')),
  backupOwnerFollow: (k, body) => post<FollowAnswer>(acct(k, 'backup-owner/follow'), body),
  backupOwnerFollowSubmit: (k, body) => post<FollowDone>(acct(k, 'backup-owner/follow/submit'), body),
  signerRemovePrepare: (k, body) => post<BackupToSign>(acct(k, 'signers/remove/prepare'), body),
  signerRemove: (k, sig) => post<BackupDone>(acct(k, 'signers/remove'), sig),
  guardianRemovePrepare: (k, body) => post<GuardianToSign>(acct(k, 'guardian/remove/prepare'), body),
  guardianRemove: (k, sig) => post<{ state: 'done'; status: GuardianStatusJson }>(acct(k, 'guardian/remove'), sig),
  guardianCancelPrepare: (k, body) => post<GuardianToSign>(acct(k, 'guardian/cancel/prepare'), body),
  guardianCancel: (k, sig) => post<{ state: 'done'; status: GuardianStatusJson }>(acct(k, 'guardian/cancel'), sig),
  recovery: () => import('../lib/recovery-client.ts').then((m) => m.recoveryClient),
  recoveryRequests: (k) => request<RecoveryRequestsView>(acct(k, 'recovery-requests')),
  setPasskeyBackup: (k, done, passkey) => request<{ done: boolean }>(acct(k, 'passkey-backup'), { method: 'PUT', body: JSON.stringify({ done, ...(passkey ? { passkey } : {}) }) }),
  recordSecondPasskey: (k, body) => post<{ ok: true; proxy: string }>(acct(k, 'second-passkey'), body),
  feedback: (body) => post<FeedbackResponse>('/api/feedback', body),
}

export const ApiContext = createContext<ApiClient>(httpClient)

export function useApi(): ApiClient {
  return useContext(ApiContext)
}
