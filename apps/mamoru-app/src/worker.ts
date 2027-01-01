import { createApp } from './api/app.ts'
import { edgeFront } from './api/edge-front.ts'
import { operatorUrlFor, type Env } from './api/env.ts'
import { DRAIN_PER_CRON, drainFeedback } from './api/feedback.ts'
import { readOpsFlagState, type OpsFlagState } from './api/ops-flags.ts'
import { refreshPrices, type Fetcher as PriceFetch } from './api/prices/store.ts'
import { pullOperatorMetrics } from './api/operator-metrics.ts'
import { runOperatorLinkWatch } from './api/operator-link-watch.ts'
import { runRecoveryWatch } from './api/recovery-watch.ts'
import { refreshStatsView } from './api/stats/routes.ts'
import { NEW_MOVEMENTS_PER_PULL, pullWorkedSamples, pullYieldLedger, type OperatorFetch } from './api/yield-ledger.ts'

// mamoru-app Worker (plan §19.1): /api/* runs here first; everything else is the SPA from ASSETS.
const app = createApp()

/**
 * otto/mamoru#129, phase 2 of #136: pulls the operator's snapshot into D1. Off unless the `yield_ledger` ops
 * flag is on (D1, set from /ops) and the operator is configured; a missing answer or an unexpected error never
 * fails the cron. `fetcher` is injectable for tests; the real cron always uses the global fetch.
 */
/**
 * otto/mamoru#519 (review #530 r3): the flags of one cron tick, read once in one shared place and used by the yield
 * ledger and the price store alike: one read per tick, never two, whether or not an operator is configured.
 */
export type TickFlags = { read(): Promise<OpsFlagState> }
export const tickFlags = (env: Env): TickFlags => {
  let p: Promise<OpsFlagState> | null = null
  return { read: () => (p ??= readOpsFlagState(env.DB)) }
}

export async function runYieldLedger(env: Env, fetcher: OperatorFetch = (input, init) => fetch(input, init), flags: TickFlags = tickFlags(env)): Promise<void> {
  if (!env.OPERATOR_URL || !env.OPERATOR_SECRET) return
  // otto/mamoru#633: one budget of new movements for the whole tick, the Base pull and the Monad pull sharing it (a batch is one transaction with a time limit: no long history goes in with an account's value).
  const budget = { left: NEW_MOVEMENTS_PER_PULL }
  try {
    // Inside the try: a D1 read that fails skips this run like any other error, it never fails the cron.
    const state = await flags.read()
    if (!state.flags.yield_ledger) return
    // otto/mamoru#633: read once, here, for the whole pull; unreadable counts as off (readOpsFlagState throws before this line).
    await pullYieldLedger(env.DB, env.OPERATOR_URL, env.OPERATOR_SECRET, fetcher, new Date(), state.flags.ledger_together === true, budget)
  } catch (e) {
    console.error('yield-ledger: cron run failed', e instanceof Error ? e.message : String(e))
  }
  // otto/mamoru#343 phase B: Monad capital for the worked APY, behind the same flag. Worked samples only; its own
  // try so a Monad failure never costs the Base pull. Unset URL, 404 (its loop is off) or unreachable: skipped quietly.
  try {
    const monadUrl = operatorUrlFor(env, 143)
    const state = monadUrl ? await flags.read() : null
    if (monadUrl && state?.flags.yield_ledger) await pullWorkedSamples(env.DB, 143, monadUrl, env.OPERATOR_SECRET, fetcher, new Date(), state.flags.ledger_together === true, budget)
  } catch (e) {
    console.error('yield-ledger: monad worked samples run failed', e instanceof Error ? e.message : String(e))
  }
}

/**
 * otto/mamoru#129 follow-up: pulls the operator's signed /metrics into D1 for the /ops console
 * (operator-metrics.ts), every cron tick regardless of the `yield_ledger` flag — unlike runYieldLedger's
 * /snapshot pull, this one costs the operator nothing beyond its own cached relayer balance read. A missing
 * answer or an unexpected error never fails the cron.
 */
export async function runOperatorMetrics(env: Env, fetcher: OperatorFetch = (input, init) => fetch(input, init)): Promise<void> {
  if (!env.OPERATOR_URL || !env.OPERATOR_SECRET) return
  try {
    await pullOperatorMetrics(env.DB, env.OPERATOR_URL, env.OPERATOR_SECRET, fetcher, new Date())
  } catch (e) {
    console.error('operator-metrics: cron run failed', e instanceof Error ? e.message : String(e))
  }
}

/**
 * otto/mamoru#519: keeps Mamoru's daily price store (prices/store.ts) while the /ops flag vs_benchmarks is on for anyone:
 * a backfill on the first run, then at most once an hour. One fetch for every account. A failure never fails the cron.
 * It reads the tick's shared flags (one read per tick, with the yield ledger's); off, it fetches nothing.
 */
export async function runPriceStore(env: Env, fetcher: PriceFetch = (input, init) => fetch(input, init), now = new Date(), flags: TickFlags = tickFlags(env)): Promise<void> {
  try {
    const s = await flags.read()
    if (!(s.flags.vs_benchmarks || (s.scopedFlags.vs_benchmarks?.length ?? 0) > 0)) return
    await refreshPrices(env.DB, fetcher, now)
  } catch (e) {
    console.error('price-store: cron run failed', e instanceof Error ? e.message : String(e))
  }
}

export default {
  // otto/mamoru#465: requests through the self-hosted front arrive on an edge host and are rewritten (or refused) first.
  fetch(request: Request, env: Env, ctx: Parameters<typeof app.fetch>[2]) {
    const handed = edgeFront(request, env)
    return handed instanceof Response ? handed : app.fetch(handed, env, ctx)
  },
  // Cron (wrangler.jsonc `triggers`): posts the help and feedback notes that are stored and not yet in Mattermost,
  // then pulls the operator's yield-ledger snapshot (otto/mamoru#129) and builds the public Stats view from it, its /metrics (otto/mamoru#129 follow-up,
  // ungated) into D1, and probes the link to each operator (otto/mamoru#207).
  scheduled(_event: unknown, env: Env, ctx: { waitUntil(p: Promise<unknown>): void }) {
    ctx.waitUntil(drainFeedback(env.DB, (input, init) => fetch(input, init), env, new Date(), DRAIN_PER_CRON))
    // Stats are built from what the pull just stored.
    // One read of the flags for the whole tick, shared by the yield ledger and the price store (otto/mamoru#519).
    const flags = tickFlags(env)
    const ledger = runYieldLedger(env, undefined, flags)
    ctx.waitUntil(ledger.then(() => refreshStatsView(env.DB, new Date())))
    ctx.waitUntil(runOperatorMetrics(env))
    ctx.waitUntil(runPriceStore(env, undefined, undefined, flags))
    ctx.waitUntil(runOperatorLinkWatch(env, (input, init) => fetch(input, init), new Date()))
    // otto/mamoru#512: recovery requests on the accounts' Safes, from each operator's watch: stored, alerted once each.
    ctx.waitUntil(runRecoveryWatch(env, (input, init) => fetch(input, init), new Date()))
  },
}
