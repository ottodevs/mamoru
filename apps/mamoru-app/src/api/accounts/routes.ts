import { LIVE_BANNER } from '@mamoru/domain'
import { liveFunds } from '../env.ts'
import { Hono } from 'hono'
import type { AppEnv } from '../context.ts'
import { accountNotFound, apiError } from '../errors.ts'
import { ACCOUNT_KEY } from '../onboarding/account.ts'
import { buildDashboard, loadDashboardInput } from './dashboard.ts'
import { ownedSleeve } from '../sleeves.ts'
import { loadYieldLedger } from './yield.ts'
import { loadValueSeries } from './value-series.ts'
import { loadVsIdle } from './vs-idle.ts'
import { loadBenchmarks } from './benchmarks.ts'
import type { Flow } from './value-series.ts'
import { reportRoute } from '../report/route.ts'

export const accounts = new Hono<AppEnv>()

// TEN: an account is reachable only from the session that owns it; anything else is the same 404.
accounts.get('/:accountKey/dashboard', async (c) => {
  const session = await c.var.auth.current(c)
  if (!session) return apiError(c, 401, 'Sign in first.', 'AUTH_REQUIRED')
  const accountKey = c.req.param('accountKey')
  if (!ACCOUNT_KEY.test(accountKey)) return accountNotFound(c)
  const account = await ownedSleeve(c, session.userId, accountKey)
  if (!account) return accountNotFound(c)
  c.set('accountKey', account.account_key)
  // Independent D1 reads (code-review finding, PR #43): the dashboard projection and the yield ledger share no
  // input, so there is no reason to wait for one before starting the other.
  const [input, yieldLedger] = await Promise.all([loadDashboardInput(c.env.DB, account), loadYieldLedger(c.env.DB, account.chain_id, account.account_key)])
  const payload = buildDashboard(input, c.var.now())
  payload.yield = yieldLedger
  if (liveFunds(c.env)) payload.banner = { ...payload.banner, kind: 'live', text: LIVE_BANNER }
  return c.json(payload)
})

// GET /api/accounts/:accountKey/yield -> YieldLedgerView (otto/mamoru#129): the same figures as the dashboard's
// `yield` field, on their own for a caller that does not need the rest of the dashboard payload.
accounts.get('/:accountKey/yield', async (c) => {
  const session = await c.var.auth.current(c)
  if (!session) return apiError(c, 401, 'Sign in first.', 'AUTH_REQUIRED')
  const accountKey = c.req.param('accountKey')
  if (!ACCOUNT_KEY.test(accountKey)) return accountNotFound(c)
  const account = await ownedSleeve(c, session.userId, accountKey)
  if (!account) return accountNotFound(c)
  c.set('accountKey', account.account_key)
  return c.json(await loadYieldLedger(c.env.DB, account.chain_id, account.account_key))
})

// GET /api/accounts/:accountKey/value-series -> ValueSeriesView (spec 013 STATS-R14): the Portfolio's Total value
// chart, every chain of the session's owner summed by day. Same ownership rule as the reads above.
accounts.get('/:accountKey/value-series', async (c) => {
  const session = await c.var.auth.current(c)
  if (!session) return apiError(c, 401, 'Sign in first.', 'AUTH_REQUIRED')
  const accountKey = c.req.param('accountKey')
  if (!ACCOUNT_KEY.test(accountKey)) return accountNotFound(c)
  const account = await ownedSleeve(c, session.userId, accountKey)
  if (!account) return accountNotFound(c)
  c.set('accountKey', account.account_key)
  return c.json(await loadValueSeries(c.env.DB, session.userId, c.var.now()))
})

// GET /api/accounts/:accountKey/vs-idle -> VsIdleView (otto/mamoru#380): the owner's net against leaving the net
// deposited USDC idle, its rows and its daily series. Same ownership rule as the reads above.
accounts.get('/:accountKey/vs-idle', async (c) => {
  const session = await c.var.auth.current(c)
  if (!session) return apiError(c, 401, 'Sign in first.', 'AUTH_REQUIRED')
  const accountKey = c.req.param('accountKey')
  if (!ACCOUNT_KEY.test(accountKey)) return accountNotFound(c)
  const account = await ownedSleeve(c, session.userId, accountKey)
  if (!account) return accountNotFound(c)
  c.set('accountKey', account.account_key)
  // otto/mamoru#519: `?benchmarks=1` adds the pill's other benchmarks, from the same flows as the view. The SPA asks only
  // while GET /api/session (its one read of the flags) says the /ops flag vs_benchmarks covers the account, so the
  // route reads no flag of its own: the flag gates what the Portfolio shows, and the figures are the owner's own
  // (their flows, Mamoru's public prices). Without it nothing more is read.
  const asked = c.req.query('benchmarks') === '1'
  const snapshot: { flows?: Flow[] } = {}
  const view = await loadVsIdle(c.env.DB, session.userId, c.var.now(), undefined, asked ? snapshot : undefined)
  if (asked) {
    const note: { mixUnavailable?: 'provenance' | 'price' } = {}
    view.benchmarks = await loadBenchmarks(c.env.DB, view, snapshot.flows ?? [], { userId: session.userId, note })
    if (note.mixUnavailable) view.mixUnavailable = note.mixUnavailable
  }
  return c.json(view)
})

// GET /api/accounts/:accountKey/report?from&to -> application/pdf (otto/mamoru#476): the one-page report of the owner's
// account for those UTC days. Same ownership rule as the reads above, plus its own rate limit (report/route.ts).
accounts.get('/:accountKey/report', reportRoute)
