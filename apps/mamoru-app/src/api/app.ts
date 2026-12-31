import { Hono, type Handler } from 'hono'
import { PRODUCTION_BANNER, LIVE_BANNER, type AppConfig, type Hex0x, type SessionView } from '@mamoru/domain'
import { SESSION_FLAG_FIELDS, type OpsFlagName } from '@mamoru/policy'
import type { AppEnv } from './context.ts'
import type { Db } from './env.ts'
import { ConfigError, liveFunds, readSettings, walletConnectProjectId } from './env.ts'
import { apiError } from './errors.ts'
import { ApproversUnread } from './accounts/approver.ts'
import { strategyMoveGuards } from './accounts/strategy-move.ts'
import { strategyRoutes } from './accounts/strategy.ts'
import { DeviceSessionAuth } from './auth/device-session.ts'
import { renewalEpoch } from './accounts/session-owners.ts'
import { signIn } from './auth/routes.ts'
import { supportSignIn } from './auth/support-link.ts'
import { opsViewRoutes, readOnlyGuard } from './auth/ops-view.ts'
import { sameOrigin } from './middleware/origin.ts'
import { accountReadLimit } from './middleware/read-limit.ts'
import { onboarding } from './onboarding/routes.ts'
import { closedBy } from './onboarding/signups.ts'
import { accountOfUser, passkeyFlagsView } from './accounts/store.ts'
import { recordActivity } from './accounts/activity.ts'
import { accounts } from './accounts/routes.ts'
import { pools } from './pools/routes.ts'
import { operatorRoutes, type OperatorFetch } from './accounts/operator.ts'
import { backupOwnerRoutes } from './accounts/backup-owner.ts'
import { guardianRoutes } from './accounts/guardian.ts'
import { ownerRpcCounts } from './accounts/safe-owners.ts'
import { passkeyRef, passkeyRoutes, passkeyBackupTicked } from './accounts/passkeys.ts'
import { recoveryRoutes } from './recovery/routes.ts'
import { recoveryStateRoutes } from './recovery/state.ts'
import { otherChainRoutes, type ChainFetch, type ReadGate } from './accounts/other-chains.ts'
import { FundingGate } from './accounts/chain-funding.ts'
import { apyRoutes } from './apy/routes.ts'
import { ens } from './ens/routes.ts'
import { feedbackRoutes, type MattermostFetch } from './feedback.ts'
import { engineSettingsRoutes } from './engine-settings.ts'
import { sessionSleeves } from './sleeves.ts'
import { accountFlagsFor, envFlagsFor } from './ops-flags.ts'
import { envOfHostname } from './accounts/env-of-host.ts'
import type { RemoteRegistry } from './remote.ts'
import type { ApyCache, Fetcher } from './apy/source.ts'

import { statsRoutes, type StatsCache } from './stats/routes.ts'

export type AppOptions = {
  now?: () => Date
  operatorFetch?: OperatorFetch
  apyFetch?: Fetcher
  apyCache?: () => ApyCache | null
  /** Spec 013: the cache `GET /api/stats` uses (default caches.default). */
  statsCache?: () => StatsCache | null
  chainFetch?: ChainFetch
  chainGate?: ReadGate
  fundingGate?: FundingGate
  mattermostFetch?: MattermostFetch
  /** otto/mamoru#251: the registry a remote Safe is rebuilt against (default: the pinned one of its chain). */
  remoteRegistry?: RemoteRegistry
}

/** Hard cap per account in live mode, USDC base units (100 USDC). */
export const LIVE_CAP_USDC = '100000000'

/** otto/mamoru#521, #475, #516, #545, #493: the account-scoped /ops flags the session carries, from one read; the account is the Base one. */
async function sessionFlags(db: Db, account: { account_key: string; address: string; env?: string | null }): Promise<Pick<SessionView, 'depositFirst' | 'userReport' | 'kitchenSink' | 'stoppedInBand' | 'settingsMenu' | 'withdrawTiers' | 'vsBenchmarks' | 'accountSecurity' | 'recoveryKitCopy' | 'recoveryAlertBanner' | 'guardianRecovery' | 'strategies'>> {
  const names = Object.keys(SESSION_FLAG_FIELDS) as OpsFlagName[]
  const f = await accountFlagsFor(db, names, { accountKey: account.account_key, address: account.address, env: account.env })
  return Object.fromEntries(names.filter((n) => f[n]).map((n) => [SESSION_FLAG_FIELDS[n], true]))
}

const kitchenOnBeta: Handler<AppEnv> = (c) => {
  if (envOfHostname(new URL(c.req.url).hostname) !== 'beta' || !c.env.ASSETS) return c.text('Not found', 404, { 'cache-control': 'no-store' })
  return c.env.ASSETS.fetch(c.req.raw)
}

export function createApp(options: AppOptions = {}) {
  const now = options.now ?? (() => new Date())
  const operatorFetch: OperatorFetch = options.operatorFetch ?? ((input, init) => fetch(input, init))
  const app = new Hono<AppEnv>()

  app.use('/api/*', async (c, next) => {
    let settings
    try {
      settings = readSettings(c.env)
    } catch (e) {
      if (e instanceof ConfigError) return apiError(c, 500, 'The app is misconfigured and refuses to serve.', e.code)
      throw e
    }
    c.set('settings', settings)
    c.set('now', now)
    c.set('operatorFetch', operatorFetch)
    c.set('chainFetch', chainFetch)
    c.set('auth', new DeviceSessionAuth(c.env.DB, settings.sessionSecret, now, (userId, epoch) => renewalEpoch(c.env, chainFetch, settings.chainId, userId, epoch)))
    c.header('cache-control', 'no-store')
    // Single choke point: any route that resolves an account sets c.var.accountKey; this records it.
    try {
      await next()
      // otto/mamoru#504: sliding session, on the final response so a hand-built Response carries it too.
      await c.var.auth.commit(c)
    } finally {
      // otto/mamoru#485: an /ops view is not the owner using the app.
      if (c.var.accountKey && !c.var.opsView) recordActivity(c, c.var.accountKey)
    }
  })
  app.use('/api/*', sameOrigin)
  // otto/mamoru#485: while an /ops view is open, nothing but reads.
  app.use('/api/*', readOnlyGuard)
  app.use('/api/accounts/:accountKey/*', accountReadLimit)

  app.get('/api/config', async (c) => {
    const base: AppConfig = {
      mode: c.var.settings.mode,
      chainId: c.var.settings.chainId,
      banner: { kind: 'simulation', text: PRODUCTION_BANNER },
      fundsGate: 'closed',
      dryRun: true,
      chainReads: ownerRpcCounts(c.env),
    }
    // Live funds: the operator moves funds; the engine Worker stays read-only (CORE_DRY_RUN unchanged).
    const config: AppConfig = liveFunds(c.env) ? { ...base, banner: { kind: 'live', text: LIVE_BANNER }, fundsGate: 'live', dryRun: false, capUsdc: LIVE_CAP_USDC } : base
    // otto/mamoru#531, #520: only on app.mamoru.lol and beta.mamoru.lol (any other host fails closed), when the flag covers it.
    const env = envOfHostname(new URL(c.req.url).hostname)
    if (env) {
      const f = await envFlagsFor(c.env.DB, ['signin_env_hint', 'visitor_example', 'recovery_kit_copy', 'second_method_required', 'guardian_recovery', 'second_passkey_live', 'signups_closed', 'signups_gate'], env)
      if (f.signin_env_hint) config.envHint = env
      if (f.visitor_example) config.visitorExample = true
      if (f.recovery_kit_copy) config.recoveryKitCopy = true
      if (f.second_method_required) config.secondMethodRequired = true
      if (f.guardian_recovery && f.second_passkey_live) config.recovery = true
      if (await closedBy(c.env.DB, f, c.var.now())) config.signupsClosed = true
    }
    const wc = walletConnectProjectId(c.env)
    if (wc) config.walletConnectProjectId = wc
    return c.json(config)
  })

  app.get('/api/session', async (c) => {
    const session = await c.var.auth.current(c)
    if (!session) return apiError(c, 401, 'No session yet. It starts with onboarding.', 'AUTH_REQUIRED')
    const account = await accountOfUser(c.env.DB, session.userId)
    if (account) c.set('accountKey', account.account_key)
    const view: SessionView = { ...session, ...(account ? { accountKey: account.account_key, recoverySaved: account.recovery_ack_at !== null, ...((await passkeyBackupTicked(c.env.DB, account.account_key, account.passkey_credential_id)) ? { passkeyBackup: true } : {}), passkeyRef: await passkeyRef(account.passkey_credential_id), address: account.address as Hex0x, ...(passkeyFlagsView(account) ? { passkey: passkeyFlagsView(account) } : {}), ...(await sessionSleeves(c, c.env.DB, session.userId)), ...(await sessionFlags(c.env.DB, account)) } : {}) }
    // otto/mamoru#544: the component catalogue is beta only, whatever the flag scope says. Fail-closed: only the exact beta host.
    if (envOfHostname(new URL(c.req.url).hostname) !== 'beta') delete view.kitchenSink
    return c.json(view)
  })

  app.route('/api/auth', signIn)
  // otto/mamoru#488: one-time support link that asks for the account's stored credential id.
  app.route('/api/auth/support', supportSignIn)
  // otto/mamoru#485: the read-only /ops view link.
  app.route('/api/auth/ops-view', opsViewRoutes)
  app.route('/api/onboarding', onboarding)
  // otto/mamoru#238: the chain read the funding route answers with when the operator cannot (same fetch as other-chains).
  const chainFetch: ChainFetch = options.chainFetch ?? ((input, init) => fetch(input, init))
  app.route('/api/accounts', operatorRoutes(operatorFetch, { fetch: chainFetch, gate: options.fundingGate ?? new FundingGate(), capUsdc: LIVE_CAP_USDC }, options.remoteRegistry, { strategyMove: strategyMoveGuards(operatorFetch) }))
  app.route('/api/accounts', backupOwnerRoutes(operatorFetch, chainFetch))
  app.route('/api/accounts', guardianRoutes(operatorFetch))
  app.route('/api/accounts', passkeyRoutes())
  // otto/mamoru#617: the strategy an owner chooses, behind /ops strategies.
  app.route('/api/accounts', strategyRoutes(operatorFetch))
  // otto/mamoru#497: a recovery with the recovery file; no session (the passkey is lost), behind /ops guardian_recovery.
  app.route('/api/recovery', recoveryRoutes(operatorFetch))
  app.route('/api/accounts', accounts)
  app.route('/api/accounts', otherChainRoutes(chainFetch, options.chainGate))
  app.route('/api/pools', pools)
  app.route('/api/ens', ens)
  app.route('/api/stats', statsRoutes(options.statsCache))
  app.route('/api/apy', apyRoutes(options.apyFetch ?? ((input, init) => fetch(input, init)), options.apyCache))
  app.route('/api', feedbackRoutes(options.mattermostFetch ?? ((input, init) => fetch(input, init))))
  // Spec 006 (otto/mamoru#147): the operator's signed pull of the active engine settings.
  app.route('/', engineSettingsRoutes(now))
  // otto/mamoru#613 (spec 018 RC-33): the operator's signed word that a recovery is home ready or bound.
  app.route('/', recoveryStateRoutes())

  app.all('/api/*', (c) => apiError(c, 404, 'No such API route.'))
  // otto/mamoru#544: /kitchen is beta only (owner decision, 7 Dec 2026). wrangler.jsonc runs the Worker first for this path;
  // off the exact beta host it is a plain 404, and the production build has no such page either. Fail-closed on the host.
  app.all('/kitchen/*', kitchenOnBeta)
  app.all('/kitchen', kitchenOnBeta)
  app.onError((err, c) => {
    console.error('api error', err instanceof Error ? err.message : String(err))
    // otto/mamoru#613: asked before anything goes to an operator, so nothing was sent.
    if (err instanceof ApproversUnread) return apiError(c, 503, 'Mamoru could not read who approves for your account just now. Nothing was sent. Try again.', 'SIGNER_NOT_READ')
    return apiError(c, 500, 'Something failed on our side. Try again.')
  })
  return app
}
