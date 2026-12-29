import type { AppConfig, FundingView, OpView, StatsView } from '@mamoru/domain'
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { useCallback, useEffect, useReducer } from 'react'
import { ApiRequestError, useApi, type ApiClient } from './client.ts'
import { whenIdle } from '../lib/lazy.tsx'

export const queryKeys = {
  config: ['config'] as const,
  session: ['session'] as const,
  signInChallenge: ['signin-challenge'] as const,
  registrationChallenge: ['registration-challenge'] as const,
  possessionChallenge: ['possession-challenge'] as const,
  dashboard: (accountKey: string) => ['dashboard', accountKey] as const,
  pools: ['pools'] as const,
  apy: ['apy'] as const,
  funding: (accountKey: string) => ['funding', accountKey] as const,
  otherChains: (accountKey: string) => ['other-chains', accountKey] as const,
  bridgeOut: (accountKey: string) => ['bridge-out', accountKey] as const,
  ethereumSibling: (accountKey: string) => ['ethereum-sibling', accountKey] as const,
  yieldLedger: (accountKey: string) => ['yield-ledger', accountKey] as const,
  stats: ['stats'] as const,
  valueSeries: (accountKey: string) => ['value-series', accountKey] as const,
  vsIdle: (accountKey: string) => ['vs-idle', accountKey] as const,
  ops: (accountKey: string) => ['ops', accountKey] as const,
  withdrawAssets: (accountKey: string) => ['withdraw-assets', accountKey] as const,
  guardianStatus: (accountKey: string) => ['guardian-status', accountKey] as const,
  recoveryRequests: (accountKey: string) => ['recovery-requests', accountKey] as const,
  strategy: (accountKey: string) => ['strategy', accountKey] as const,
}

const TERMINAL = new Set(['confirmed', 'failed'])

/** otto/mamoru#617: what the owner chose, here or on another device; read only where the session's `strategies` is on. */
export function useStrategy(accountKey: string, enabled: boolean) {
  const api = useApi()
  return useQuery({ queryKey: queryKeys.strategy(accountKey), queryFn: () => api.strategy(accountKey), enabled, staleTime: 30_000, refetchInterval: 60_000, refetchOnWindowFocus: true })
}

export function useConfig() {
  const api = useApi()
  return useQuery({ queryKey: queryKeys.config, queryFn: () => api.config(), staleTime: Infinity })
}

/**
 * otto/mamoru#520: the /ops flag visitor_example as the config read says it now. Off while the read is pending and off
 * after a failed read, even with an older answer kept beside the error: never a stale "on".
 */
export function visitorExampleOn(config: { data?: AppConfig; isError: boolean }): boolean {
  return !config.isError && config.data?.visitorExample === true
}

export function useSession(enabled = true) {
  const api = useApi()
  return useQuery({ queryKey: queryKeys.session, queryFn: () => api.session(), enabled })
}

/** A sign-in challenge kept ready, so the passkey prompt opens straight from the tap. Renewed before its 5 minutes run out. */
export function useSignInChallenge(enabled: boolean) {
  const api = useApi()
  return useQuery({ queryKey: queryKeys.signInChallenge, queryFn: () => api.signInChallenge(), enabled, staleTime: 0, gcTime: 0, refetchInterval: 4 * 60_000 })
}

/** The registration challenge kept ready while the create step is on screen, so the passkey prompt opens straight from the tap. */
export function useRegistrationChallenge(enabled: boolean) {
  const api = useApi()
  return useQuery({ queryKey: queryKeys.registrationChallenge, queryFn: () => api.registrationChallenge(), enabled, staleTime: 0, gcTime: 0, refetchInterval: 4 * 60_000 })
}

/** otto/mamoru#462: the challenge the new passkey signs right after create(), kept ready the same way so no request sits between the two prompts. */
export function usePossessionChallenge(enabled: boolean) {
  const api = useApi()
  return useQuery({ queryKey: queryKeys.possessionChallenge, queryFn: () => api.possessionChallenge(), enabled, staleTime: 0, gcTime: 0, refetchInterval: 4 * 60_000 })
}

export function useDashboard(accountKey: string | undefined) {
  const api = useApi()
  return useQuery({
    queryKey: queryKeys.dashboard(accountKey ?? ''),
    queryFn: () => api.dashboard(accountKey as string),
    enabled: accountKey !== undefined,
    refetchInterval: 60_000,
  })
}

export function usePools() {
  const api = useApi()
  return useQuery({ queryKey: queryKeys.pools, queryFn: () => api.pools(), refetchInterval: 60_000 })
}

/** Pool fee APR of the plan's live pool. Refreshes every 30 s (APY_REFRESH_MS). */
export const APY_REFRESH_MS = 30_000
export function useApy() {
  const api = useApi()
  return useQuery({ queryKey: queryKeys.apy, queryFn: () => api.apy(), refetchInterval: APY_REFRESH_MS, refetchIntervalInBackground: false })
}

/**
 * otto/mamoru#135: the next funding poll. `fastMs` while the caller says something of the owner's own is in flight
 * (an op just submitted, an entry starting): the owner is watching for it. `engineMs` while the engine is mid-entry on
 * its own (`progress`, or `engine.placing` between steps), #255: an entry takes minutes, so a reading every 10 s
 * follows it without polling at the owner's pace. `intervalMs` otherwise. Pure so the cadence can be checked without
 * a running query.
 */
export function fundingInterval(data: Pick<FundingView, 'progress' | 'engine'> | undefined, inFlight: boolean, intervalMs: number, fastMs = 4_000, engineMs = 10_000): number {
  if (inFlight) return Math.min(fastMs, intervalMs)
  if (data?.progress || data?.engine?.placing === true) return Math.min(engineMs, intervalMs)
  return intervalMs
}

/**
 * #255: the funding poll when nothing is moving. otto/mamoru#340: 15 s, not 60 s: a deposit moves nothing of the
 * account, so this poll is the only way Home learns of one. The operator looks for a deposit at most every 30 s
 * (one log read) and, while that look is current, answers from a balance read up to 60 s old, so the balance costs
 * the chain no more than the 60 s poll did; a deposit it finds sends the next read to the chain.
 */
export const FUNDING_IDLE_MS = 15_000

/**
 * otto/mamoru#340: the Safe's idle USDC went up between two funding reads, most often a deposit landing. The
 * history (GET /ops) is polled only while an op is in flight, so Home asks it again then, for the deposit's row.
 */
export function depositArrived(before: Pick<FundingView, 'address' | 'usdc'> | undefined, after: Pick<FundingView, 'address' | 'usdc'> | undefined): boolean {
  if (!before || !after || before.address.toLowerCase() !== after.address.toLowerCase()) return false
  return BigInt(after.usdc) > BigInt(before.usdc)
}

/**
 * otto/mamoru#486: the engine started, moved on or ended a step between two funding reads (its in-flight op or its
 * pool changed, or it began or stopped working through an entry). The history is not polled while no op is in flight,
 * which is the case between two steps, so Home asks it again then, for the plan in Working capital.
 */
export function engineStepMoved(before: Pick<FundingView, 'progress' | 'engine'> | undefined, after: Pick<FundingView, 'progress' | 'engine'> | undefined): boolean {
  if (!before || !after) return false
  const key = (f: Pick<FundingView, 'progress' | 'engine'>) => `${f.progress?.step ?? ''}|${f.progress?.pool ?? ''}|${f.progress?.since ?? ''}|${f.engine?.placing === true}`
  return key(before) !== key(after)
}

/**
 * What the Safe holds now. FUNDING_IDLE_MS by default; 4 s while `inFlight` (an owner op the caller is watching, or an
 * entry it already knows is starting), 10 s while the engine reports progress on its own. The add-money screen
 * passes a 4 s `intervalMs` outright and `fresh` too (otto/mamoru#135): it is open only to watch a deposit
 * land, which moves nothing of the account, so without `fresh` those polls would answer from the operator's
 * 15-60 s cache; with it each gets a read at most 2 s old, under the 4 s gap, so none is wasted. Paused while the tab is hidden (react-query's default
 * `refetchIntervalInBackground: false`).
 */
export function useFunding(accountKey: string | undefined, enabled: boolean, intervalMs = FUNDING_IDLE_MS, inFlight = false, fresh = false) {
  const api = useApi()
  return useQuery({
    queryKey: queryKeys.funding(accountKey ?? ''),
    queryFn: () => api.funding(accountKey as string, fresh ? { fresh: true } : undefined),
    enabled: enabled && accountKey !== undefined,
    refetchInterval: (q) => fundingInterval(q.state.data, inFlight, intervalMs),
    // otto/mamoru#340: back on the tab (a deposit is sent from another app), read at once, not at the next tick.
    refetchOnWindowFocus: true,
  })
}

/**
 * otto/mamoru#135: a read at most 2 s old (the operator's `fresh=1`), into the same query cache `useFunding`
 * reads, for a dialog about to show an amount the poll's 15-60 s cache may not have caught up with (a deposit
 * never moves anything of the account, so it never invalidates that cache). Nothing is blocked on it: every
 * owner action's prepare reads the chain itself. One fetch per account at a time, by react-query: a poll in
 * flight is cancelled first (its answer is then dropped, never written over this one), a poll tick while this
 * is in flight joins it instead of starting its own, and a later call cancels this one and starts its own
 * (the latest call wins). A failed or cancelled read resolves to `undefined` and leaves the cache as it was,
 * so callers may fire and forget.
 */
export async function fetchFreshFunding(qc: QueryClient, api: Pick<ApiClient, 'funding'>, accountKey: string): Promise<FundingView | undefined> {
  const queryKey = queryKeys.funding(accountKey)
  // Before starting, not after: whatever is in flight (a poll, an earlier fresh call) is dropped, never applied.
  await qc.cancelQueries({ queryKey })
  return qc.fetchQuery({ queryKey, queryFn: () => api.funding(accountKey, { fresh: true }), staleTime: 0 }).catch(() => undefined)
}

/** Call the returned function the moment an Add, Withdraw or Start dialog opens (see fetchFreshFunding). */
export function useFreshFunding(accountKey: string | undefined) {
  const api = useApi()
  const qc = useQueryClient()
  return useCallback(async (): Promise<FundingView | undefined> => (accountKey ? fetchFreshFunding(qc, api, accountKey) : undefined), [accountKey, api, qc])
}

/** otto/mamoru#129: uncollected fees, collected, gas Mamoru paid and value vs hold. Slow poll, no retry: a failure shows nothing, same as useOtherChains. */
export function useYieldLedger(accountKey: string | undefined) {
  const api = useApi()
  return useQuery({
    queryKey: queryKeys.yieldLedger(accountKey ?? ''),
    queryFn: () => api.yieldLedger(accountKey as string),
    enabled: accountKey !== undefined,
    retry: false,
    refetchInterval: 60_000,
  })
}

const STATS_STORE = 'mamoru.stats.v1'
/** otto/mamoru#595: how long a Stats read counts as fresh: Stats mounting again (or Home's prefetch) does not read it again. */
export const STATS_FRESH_MS = 60_000
/** The last Stats this browser read is shown at once on the next visit, then replaced by the fresh read. Never past an
 * hour: A1 hides a figure read longer ago than that (privacy.ts STALE_MS), so an older copy is not shown either. */
const STATS_KEEP_MS = 3_600_000

function lastStats(): StatsView | undefined {
  try {
    const kept = JSON.parse(localStorage.getItem(STATS_STORE) ?? 'null') as { at: number; view: StatsView } | null
    return kept && Date.now() - kept.at < STATS_KEEP_MS ? kept.view : undefined
  } catch {
    return undefined
  }
}

/** Spec 013: the public Stats. The API caches it for minutes; a slow poll is enough. */
export function useStats(enabled = true) {
  const api = useApi()
  // otto/mamoru#521: `enabled` false until the example account is asked for, so Home does not read Stats for nothing.
  // otto/mamoru#595: a read under STATS_FRESH_MS old is not asked again when Stats mounts again (another layout, a tab
  // switch, the read index.html started): the API caches the view for minutes anyway.
  const q = useQuery({ queryKey: queryKeys.stats, queryFn: () => api.stats(), enabled, retry: 1, staleTime: STATS_FRESH_MS, refetchInterval: 5 * 60_000, placeholderData: lastStats })
  useEffect(() => {
    if (!q.data || q.isPlaceholderData) return
    try {
      localStorage.setItem(STATS_STORE, JSON.stringify({ at: Date.now(), view: q.data }))
    } catch {
      // storage full or blocked: the next visit loads without the last read
    }
  }, [q.data, q.isPlaceholderData])
  return q
}


/**
 * otto/mamoru#595: Home reads Stats once, when the browser is idle after `ready` (its first figures painted), so opening
 * the Stats tab shows the figures at once instead of the skeleton. Every signed-in account has the tab (tabsFor), so
 * this is never a read for nothing (otto/mamoru#521 still holds for the example account: useStats(enabled)). One read per
 * Home; a read already fresh (the tab was open) is not asked again.
 */
export function usePrefetchStats(ready: boolean) {
  const api = useApi()
  const qc = useQueryClient()
  useEffect(() => {
    if (!ready) return
    return whenIdle(() => void qc.prefetchQuery({ queryKey: queryKeys.stats, queryFn: () => api.stats(), staleTime: STATS_FRESH_MS }))
  }, [ready, api, qc])
}

/** Spec 013 STATS-R14: the Portfolio's Total value by day. No retry: a failure hides the chart. */
export function useValueSeries(accountKey: string | undefined) {
  const api = useApi()
  return useQuery({ queryKey: queryKeys.valueSeries(accountKey ?? ''), queryFn: () => api.valueSeries(accountKey as string), enabled: accountKey !== undefined, retry: false, refetchInterval: 10 * 60_000 })
}

/** otto/mamoru#519: a vs-idle read that failed is asked again this soon (not at the 5-minute poll). */
export const VS_IDLE_RETRY_MS = 15_000

/**
 * otto/mamoru#380: the Portfolio's net against idle USDC, its rows, series and APR.
 * otto/mamoru#519 (review round 2): the first read after a reload is the heaviest (every account read at once), and it
 * used to have no retry: one failed answer left the pill and both APRs at n/a until the 5-minute poll, so only a reload
 * brought them back. Now a failure is asked again twice at once (not a 401/403/404: those answer the same again), then
 * every VS_IDLE_RETRY_MS until an answer; n/a shows only once an answer lacks the figure, or every retry failed.
 * The flag `benchmarks` is part of the key: when it changes, the previous answer stays on screen while the new one loads.
 */
/** A vs-idle failure that answers the same when asked again: not retried, and polled at the normal pace. */
const vsIdleFinal = (e: unknown) => e instanceof ApiRequestError && [401, 403, 404].includes(e.status)

export function vsIdleQuery(api: Pick<ApiClient, 'vsIdle'>, accountKey: string | undefined, benchmarks = false) {
  return {
    queryKey: [...queryKeys.vsIdle(accountKey ?? ''), benchmarks ? 'benchmarks' : 'usdc'] as const,
    queryFn: () => api.vsIdle(accountKey as string, benchmarks),
    enabled: accountKey !== undefined,
    retry: (n: number, e: unknown) => n < 2 && !vsIdleFinal(e),
    retryDelay: (n: number) => 1_000 * 2 ** n,
    refetchInterval: (q: { state: { status: string; error: unknown } }) => (q.state.status === 'error' && !vsIdleFinal(q.state.error) ? VS_IDLE_RETRY_MS : 5 * 60_000),
    // Only the same account's answer stands in (the benchmarks flag changed); another account's figures never do.
    placeholderData: <T,>(prev: T | undefined, prevQuery?: { queryKey: readonly unknown[] }) => (accountKey !== undefined && prevQuery?.queryKey[1] === accountKey ? prev : undefined),
  }
}

/** How long the last good vs-idle answer stands with no newer one, whatever the reason; past it the figures are n/a. */
export const VS_IDLE_MAX_OLD_MS = 30 * 60_000
/** Past two polls with no newer answer (a phone offline: its polls pause, they do not fail) the page says how old it is. */
export const VS_IDLE_SAY_AGE_MS = 10 * 60_000
type VsIdleRead<T> = { data: T | undefined; isError?: boolean; isPending?: boolean; dataUpdatedAt?: number; fetchStatus?: string; failureCount?: number }
/** The age of the answer in hand; null for one that stands in for a read on its way (the benchmarks flag changed), which has none. */
const vsIdleAge = <T,>(q: VsIdleRead<T>, now: number) => (q.data !== undefined && q.dataUpdatedAt ? now - q.dataUpdatedAt : null)
/** A read under way that has not failed yet: its answer is a moment off. */
const vsIdleOnItsWay = <T,>(q: VsIdleRead<T>) => q.fetchStatus === 'fetching' && !q.failureCount
/**
 * otto/mamoru#633: what the page shows of a vs-idle query. A read that fails after one that worked (a poll or a return to the
 * tab while the phone's network is still waking, a Worker error) leaves the query in `error` with the last good answer still in
 * `data`: that answer stands, for VS_IDLE_MAX_OLD_MS at most, and the page says how old it is (`vsIdleOldSince`), instead of the
 * pill turning to n/a at the first failure. Only a query that never answered, or whose answer is past the limit, shows nothing.
 */
export function vsIdleShown<T>(q: VsIdleRead<T>, now: number = Date.now()): T | null {
  if (q.data === undefined) return null
  return (vsIdleAge(q, now) ?? 0) >= VS_IDLE_MAX_OLD_MS ? null : q.data
}

/**
 * When the answer on screen was read, as an ISO time, for the page to name its age: while the latest read failed, or once it is
 * VS_IDLE_SAY_AGE_MS old, but for the first try of a read under way (back on the tab, the new answer is a moment off).
 */
export function vsIdleOldSince<T>(q: VsIdleRead<T>, now: number = Date.now()): string | null {
  const age = vsIdleAge(q, now)
  if (age === null || !q.dataUpdatedAt || vsIdleShown(q, now) === null) return null
  return q.isError || (age >= VS_IDLE_SAY_AGE_MS && !vsIdleOnItsWay(q)) ? new Date(q.dataUpdatedAt).toISOString() : null
}

/** No figure to show and one on its way: the first read, or the one after an absence longer than the limit. Skeletons, not n/a. */
export const vsIdleComing = <T,>(q: VsIdleRead<T>, now: number = Date.now()): boolean => q.isPending === true || (vsIdleShown(q, now) === null && !q.isError && q.fetchStatus === 'fetching')

/** How long until what is shown changes by the clock alone (the age appears, goes up a minute, or passes the limit); null: never. */
export function vsIdleNextChange<T>(q: VsIdleRead<T>, now: number = Date.now()): number | null {
  const age = vsIdleAge(q, now)
  if (age === null || age >= VS_IDLE_MAX_OLD_MS) return null
  if (!q.isError && age < VS_IDLE_SAY_AGE_MS) return VS_IDLE_SAY_AGE_MS - age
  return Math.min(60_000 - (age % 60_000), VS_IDLE_MAX_OLD_MS - age)
}

/**
 * The three above, kept true as time passes with no read ending. `rows`: for the lists that have no skeleton of their own (Working),
 * the old answer stays until the one on its way lands, so they do not empty and fill again.
 */
export function useVsIdleShown<T>(q: VsIdleRead<T>): { view: T | null; oldSince: string | null; coming: boolean; rows: T | null } {
  const [, tick] = useReducer((n: number) => n + 1, 0)
  const now = Date.now()
  const next = vsIdleNextChange(q, now)
  useEffect(() => {
    if (next === null) return
    const t = setTimeout(tick, next)
    return () => clearTimeout(t)
  })
  const [view, coming] = [vsIdleShown(q, now), vsIdleComing(q, now)]
  return { view, oldSince: vsIdleOldSince(q, now), coming, rows: coming ? (q.data ?? null) : view }
}

export function useVsIdle(accountKey: string | undefined, benchmarks = false) {
  const api = useApi()
  // otto/mamoru#519: `benchmarks` only while the session says the /ops flag vs_benchmarks covers the account.
  return useQuery(vsIdleQuery(api, accountKey, benchmarks))
}

/** The account address on chains Mamoru does not run on (a transfer sent on the wrong network). Slow poll, no retry: a failure shows nothing. */
export function useOtherChains(accountKey: string | undefined) {
  const api = useApi()
  return useQuery({
    queryKey: queryKeys.otherChains(accountKey ?? ''),
    queryFn: () => api.otherChains(accountKey as string),
    enabled: accountKey !== undefined,
    retry: false,
    refetchInterval: 60_000,
  })
}

/** The last move from Ethereum (#133). Polls every 5 s while it is on its way; a failed read shows nothing. */
export function useBridgeOut(accountKey: string | undefined) {
  const api = useApi()
  return useQuery({
    queryKey: queryKeys.bridgeOut(accountKey ?? ''),
    queryFn: () => api.bridgeOutStatus(accountKey as string),
    enabled: accountKey !== undefined,
    retry: false,
    refetchInterval: (q) => (q.state.data?.route && ['sending', 'deposited', 'unconfirmed', 'expired'].includes(q.state.data.route.state) ? (q.state.data.route.state === 'expired' ? 60_000 : 5_000) : false),
  })
}

/**
 * #311: Mamoru's session on the account's own Safe on Ethereum. Polls every 5 s while its setup is being sent, every
 * minute otherwise; a read that never succeeded shows nothing (an operator without Ethereum: 404).
 */
export function useEthereumSibling(accountKey: string | undefined) {
  const api = useApi()
  return useQuery({
    queryKey: queryKeys.ethereumSibling(accountKey ?? ''),
    queryFn: () => api.ethereumSiblingStatus(accountKey as string),
    enabled: accountKey !== undefined,
    retry: false,
    // Review of #243 (GPT-6 P1): every minute in every other state too, so funds that reach Ethereum later, or a scope
    // turned on in /ops, show the offer in an open page. The operator answers this from memory.
    refetchInterval: (q) => (q.state.data && (q.state.data.state === 'sending' || q.state.data.state === 'unconfirmed') ? 5_000 : 60_000),
  })
}

/**
 * Operations on the account. Polls every 4 s while any operation is not confirmed or failed; otto/mamoru#340: every
 * 30 s while only a deposit is arriving (it turns confirmed about 10 minutes later, once its block is deep enough).
 */
export function opsInterval(ops: readonly Pick<OpView, 'kind' | 'state'>[] | undefined): number | false {
  const open = (ops ?? []).filter((op) => !TERMINAL.has(op.state))
  if (open.some((op) => op.kind !== 'deposit')) return 4_000
  return open.length ? 30_000 : false
}

export function useOps(accountKey: string | undefined, enabled: boolean) {
  const api = useApi()
  return useQuery({
    queryKey: queryKeys.ops(accountKey ?? ''),
    queryFn: () => api.ops(accountKey as string),
    enabled: enabled && accountKey !== undefined,
    refetchInterval: (q) => opsInterval(q.state.data?.ops),
  })
}

/** Which assets a withdraw can pay out in. A failure is not retried: the dialog falls back to a static list. */
export function useWithdrawAssets(accountKey: string | undefined, enabled: boolean) {
  const api = useApi()
  return useQuery({
    queryKey: queryKeys.withdrawAssets(accountKey ?? ''),
    queryFn: () => api.withdrawAssets(accountKey as string),
    enabled: enabled && accountKey !== undefined,
    retry: false,
    staleTime: 60_000,
  })
}
