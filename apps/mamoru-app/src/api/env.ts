import { BASE_CHAIN_ID, type Address, type ReasonCode } from '@mamoru/domain'
import { teamSafesFromEnv, type TeamSafes } from '@mamoru/account/team-safe'

// Subset of the D1 API the app uses. Cloudflare D1 and the test adapter both satisfy it.
export type DbValue = string | number | null
export interface DbStatement {
  bind(...values: DbValue[]): DbStatement
  first<T = Record<string, unknown>>(): Promise<T | null>
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>
  run(): Promise<unknown>
}
export interface Db {
  prepare(sql: string): DbStatement
  /** D1's batch: the statements run in one transaction, all or none. One answer per statement, with the rows it returned. */
  batch(statements: DbStatement[]): Promise<{ results: unknown[] }[]>
}

export type Env = {
  DB: Db
  ASSETS?: { fetch(request: Request): Promise<Response> }
  MODE?: string
  CHAIN_ID?: string
  CORE_DRY_RUN?: string
  SESSION_SECRET?: string
  // otto/mamoru#465: shared key of the self-hosted front (edge-front.ts). A secret; unset, the edge hosts refuse everything.
  EDGE_FRONT_KEY?: string
  // Live funds (sprint amendment 2026-09-26 21:40): LIVE_FUNDS is a var; OPERATOR_URL and OPERATOR_SECRET are secrets.
  LIVE_FUNDS?: string
  OPERATOR_URL?: string
  OPERATOR_SECRET?: string
  // Var, optional (otto/mamoru#613): 'off' on beta, whose cron stores the recovery requests and sends no ops card of them:
  // production, on the same D1, sends one for each. Unset: sent.
  RECOVERY_ALERTS?: string
  // Secret, optional (otto/mamoru#67): the operator that runs Monad (143). The operator refuses an account of another
  // chain (CHAIN_MISMATCH), so a Monad sleeve is forwarded here, signed with the same OPERATOR_SECRET. Unset: every
  // operator route of a Monad sleeve answers OPERATOR_UNAVAILABLE and nothing is sent.
  OPERATOR_URL_143?: string
  // Var, optional (otto/mamoru#430): who a Safe-paid Stop may refund and at most at what gas price, per chain, as
  // `chainId:relayerAddress:maxGasPriceWei` separated by commas (packages/account/stop parseRefundPolicy). A Stop whose
  // Safe pays a refund on a chain without an entry is refused (BUILD_MISMATCH); a Stop Mamoru pays needs none.
  STOP_REFUND_POLICY?: string
  // Secret. Read-only Ethereum Mainnet RPC pool for the wrong-network notice (accounts/other-chains.ts): https URLs
  // separated by commas, tried in order (docs/process/rpc-providers.md). Unset: nothing is read.
  ETHEREUM_RPC_URLS?: string
  // Var (otto/mamoru#508): public Ethereum RPCs (comma separated) the Worker reads a Safe's owners from, besides
  // ETHEREUM_RPC_URLS; at least two must agree (accounts/backup-owner.ts). Default ETH_RPC_DEFAULT (accounts/safe-owners.ts).
  ETH_RPC_URL?: string
  // Secrets, optional (otto/mamoru#238): read-only RPC pools of Base and Monad, same format as ETHEREUM_RPC_URLS (https
  // URLs separated by commas or spaces, at most three, tried in order). Used only for the balance read the funding route
  // answers with while the operator is unreachable (accounts/chain-funding.ts). Unset: that route answers as before.
  BASE_RPC_URLS?: string
  MONAD_RPC_URLS?: string
  // Rate Limiting binding for those reads, per account (wrangler.jsonc `ratelimits`). Absent in tests and local runs.
  FUNDING_CHAIN_LIMIT?: RateLimiter
  // Workers Rate Limiting binding (wrangler.jsonc `ratelimits`): reads of the Ethereum RPC per account, counted per
  // Cloudflare location and not per isolate. Absent in tests and local runs.
  OTHER_CHAINS_LIMIT?: RateLimiter
  // In-app feedback (feedback.ts, otto/mamoru#72). Workers Rate Limiting binding, keyed by device session when
  // there is one, else a hash of the connecting IP. Absent in tests and local runs.
  FEEDBACK_LIMIT?: RateLimiter
  // otto/mamoru#255: reads of one account per client address (middleware/read-limit.ts). Absent in tests and local runs.
  ACCOUNT_READ_LIMIT?: RateLimiter
  // Spec 013: reads of the public GET /api/stats per client address (stats/routes.ts). Absent in tests and local runs.
  STATS_READ_LIMIT?: RateLimiter
  // otto/mamoru#476: the account report (PDF), per account (report/route.ts). Absent in tests and local runs.
  REPORT_LIMIT?: RateLimiter
  // Mattermost fan-out for feedback (feedback.ts). All secrets, all optional: unset, a row is still stored and
  // nothing is posted. MATTERMOST_BOT_TOKEN is never logged.
  MATTERMOST_URL?: string
  MATTERMOST_BOT_TOKEN?: string
  MATTERMOST_SUPPORT_CHANNEL_ID?: string
  MATTERMOST_FEEDBACK_CHANNEL_ID?: string
  // Worker -> operator link watch (operator-link-watch.ts, otto/mamoru#207). Secrets, all optional: the alert goes to
  // #mamoru-ops through the bot above, and to Telegram when both are set (the path that does not depend on lady).
  MATTERMOST_OPS_CHANNEL_ID?: string
  TELEGRAM_BOT_TOKEN?: string
  TELEGRAM_ALERT_CHAT_ID?: string
  // Vars, optional (otto/mamoru#615): the team's Safe (one address on every network) as a guardian of an account, the one for
  // everybody, the one only for the accounts of beta that /ops names one by one (`team_safe_trial`), and the ones of before
  // (@mamoru/account/team-safe). The same values the operators have. Unset: not offered, and nothing else changes.
  MAMORU_TEAM_SAFE?: string
  MAMORU_TEAM_SAFE_BETA?: string
  MAMORU_TEAM_SAFE_FORMER?: string
  // Var or secret, optional (otto/mamoru#593): the WalletConnect (Reown) project id, public by design (it ships to every
  // browser in /api/config). Unset, or not 32 hex characters: the Security panel offers injected wallets only.
  WALLETCONNECT_PROJECT_ID?: string
}

/** otto/mamoru#593: the project id /api/config hands the SPA, only when it has the shape of one. */
export function walletConnectProjectId(env: Pick<Env, 'WALLETCONNECT_PROJECT_ID'>): string | undefined {
  const id = env.WALLETCONNECT_PROJECT_ID?.trim()
  return id && /^[0-9a-f]{32}$/i.test(id) ? id : undefined
}

/** otto/mamoru#615: the team's Safes of this environment. Null: none is set. 'unread': one of the values cannot be read, which is logged and never taken for none. */
export type TeamsKnown = TeamSafes | null | 'unread'
export function teamSafes(env: Pick<Env, 'MAMORU_TEAM_SAFE' | 'MAMORU_TEAM_SAFE_BETA' | 'MAMORU_TEAM_SAFE_FORMER'>): TeamsKnown {
  try {
    return teamSafesFromEnv(env)
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e))
    return 'unread'
  }
}

/** The part of the Workers Rate Limiting binding the app uses. */
export interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>
}

export type AppSettings = { mode: 'production'; chainId: typeof BASE_CHAIN_ID; sessionSecret: string }

export class ConfigError extends Error {
  constructor(readonly code: ReasonCode, message: string) {
    super(message)
  }
}

const MIN_SECRET_LENGTH = 32

/** The app only runs in production mode on Base with CORE_DRY_RUN=true; anything else refuses every request. */
export function readSettings(env: Env): AppSettings {
  if (env.MODE !== 'production') throw new ConfigError('CONFIG_MODE_INVALID', `MODE must be production, got ${env.MODE ?? 'unset'}`)
  if (env.CHAIN_ID !== String(BASE_CHAIN_ID)) throw new ConfigError('CONFIG_MODE_INVALID', `CHAIN_ID must be ${BASE_CHAIN_ID} in production`)
  if (env.CORE_DRY_RUN !== 'true') throw new ConfigError('CONFIG_DRY_RUN_REQUIRED', 'CORE_DRY_RUN must be true')
  if (!env.SESSION_SECRET || env.SESSION_SECRET.length < MIN_SECRET_LENGTH) {
    throw new ConfigError('CONFIG_MODE_INVALID', `SESSION_SECRET must be set, at least ${MIN_SECRET_LENGTH} characters`)
  }
  return { mode: 'production', chainId: BASE_CHAIN_ID, sessionSecret: env.SESSION_SECRET }
}

/** Live funds are on only when the var says so and an operator is configured. */
export function liveFunds(env: Env): boolean {
  return env.LIVE_FUNDS === '1' && !!env.OPERATOR_URL
}

/** The operator that serves accounts of `chainId`: OPERATOR_URL for Base, OPERATOR_URL_<chainId> otherwise; null when none is set. */
export function operatorUrlFor(env: Env, chainId: number): string | null {
  const url = chainId === BASE_CHAIN_ID ? env.OPERATOR_URL : chainId === 143 ? env.OPERATOR_URL_143 : undefined
  return url ? url.replace(/\/+$/, '') : null
}
