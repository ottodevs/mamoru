// HTTP contract between the SPA and the mamoru-app API (sprint cut of plan §6 and dashboard.md §3).
// Only the integrator changes this file. Every route is same-origin under /api.
import type { DashboardPayload, Hex0x, PoolView } from './dashboard-payload.ts'

// GET /api/config
export type AppConfig = {
  mode: 'production' | 'lab'
  chainId: number
  banner: DashboardPayload['banner']
  fundsGate: 'closed' | 'lab' | 'live'
  dryRun: boolean
  capUsdc?: string        // live only: hard cap per account, base units
  /** otto/mamoru#531: the /ops flag signin_env_hint covers this host's environment; the value is that environment. Absent = off. */
  envHint?: 'prod' | 'beta'
  /** otto/mamoru#520: the /ops flag visitor_example covers this host's environment: four tabs and the example on request without an account. Absent = off. */
  visitorExample?: true
  /** otto/mamoru#490: the /ops flag recovery_kit_copy covers this host's environment: the screens before an account use the new recovery kit texts. Absent = off. */
  recoveryKitCopy?: true
  /** otto/mamoru#495: the /ops flag second_method_required covers this host's environment: a new account proves a second way in before its address exists. Absent = off. */
  secondMethodRequired?: true
  /**
   * otto/mamoru#667: the /ops flag start_cost covers this host's environment: a new account pays its own sign-up out of its
   * first deposit, at most this much (USDC base units). Absent = off, Mamoru pays it.
   */
  startCostMaxUsdc?: string
  /** otto/mamoru#497: the sign-in card offers to recover an account with its recovery file. Absent = off, and not set anywhere yet: it comes with the routes of otto/mamoru#613, behind the /ops flags guardian_recovery and second_passkey_live. */
  recovery?: true
  /** otto/mamoru#593: the public WalletConnect (Reown) project id, for a wallet on a phone. Absent = only injected wallets. */
  walletConnectProjectId?: string
  /**
   * otto/mamoru#613: by chain id, how many RPC addresses this Worker has for what two of them have to agree on, and of how many domains.
   * With fewer than two that is refused. For whoever deploys: the secrets with the addresses cannot be read back.
   */
  chainReads?: Record<string, { addresses: number; domains: number }>
}

// GET /api/session -> 200 SessionView | 401
export type SessionView = {
  userId: string
  email?: string
  /** The Base account: the default sleeve, what every screen opens on. */
  accountKey?: string
  /**
   * otto/mamoru#67: every sleeve of this owner, Base first, each with its chain. Present only where Monad sleeves are
   * on (the `monad_sleeves` ops flag, app and beta hosts); absent, the SPA behaves exactly as with Base alone.
   */
  sleeves?: SleeveView[]
  /** otto/mamoru#473: the recovery kit of the Base account was saved (recovery-ack). False shows the band at the top of Portfolio. */
  recoverySaved?: boolean
  /** The owner ticked that their passkey is backed up (Security panel). Their word only: never a signing or recovery method. */
  passkeyBackup?: boolean
  /** otto/mamoru#592: which passkey the account has now (a digest of its credential id). The backup tick names it, so a panel opened before a recovery cannot tick the new passkey. */
  passkeyRef?: string
  /** otto/mamoru#489: the Base account's address, so the SPA can name its passkey in the password manager. */
  address?: Hex0x
  /** otto/mamoru#489: what the owner's passkey reported about its copies; absent until it has been seen. */
  passkey?: PasskeyFlagsView
  /** otto/mamoru#521: the /ops flag deposit_first_empty covers this account: an empty account opens on the deposit-first Portfolio. Absent = off. */
  depositFirst?: boolean
  /** otto/mamoru#475: the /ops flag user_report covers this account: Portfolio shows REPORT and GET .../report answers. Absent = off. */
  userReport?: boolean
  /** otto/mamoru#544: the /ops flag kitchen_sink covers this account: /kitchen (the component catalogue, fixture data) opens. Absent = off. */
  kitchenSink?: boolean
  /** otto/mamoru#516: the /ops flag stopped_in_signature_band covers this account: a stopped account shows in the signature band with its restart. Absent = off. */
  stoppedInBand?: boolean
  /** otto/mamoru#545: the /ops flag settings_menu covers this account: the nav shows SETTINGS (Log out, Lock, Language, Theme, Version) in place of LOG OUT. Absent = off. */
  settingsMenu?: boolean
  /** otto/mamoru#202: the /ops flag withdraw_tiers covers this account: Withdraw offers Max from savings and Max from everything, with progress. Absent = off. */
  withdrawTiers?: boolean
  /** otto/mamoru#519: the /ops flag vs_benchmarks covers this account: Portfolio asks GET .../vs-idle?benchmarks=1 and shows the select. Absent = off. */
  vsBenchmarks?: boolean
  /** otto/mamoru#493: the /ops flag account_security covers this account: the security level, its notice and the Security panel. Absent = off. */
  accountSecurity?: boolean
  /** otto/mamoru#490: the /ops flag recovery_kit_copy covers this account: the recovery kit texts say what the kit is and is not. Absent = off. */
  recoveryKitCopy?: boolean
  /** otto/mamoru#512: the /ops flag recovery_alert_banner covers this account: Home shows a note for each recovery request pending on its Safes. Absent = off. */
  recoveryAlertBanner?: boolean
  /** otto/mamoru#512: guardian_recovery covers this account: Mamoru can run a recovery with its recovery file. */
  guardianRecovery?: boolean
  /** otto/mamoru#617: the /ops flag strategies covers this account: the notice of the strategies, their stage and the strategy on Positions. Absent = off. */
  strategies?: boolean
  /**
   * otto/mamoru#485: an /ops operator's read-only view of this account, not the owner's session. The SPA shows the
   * owner's screens with a banner and every action disabled; the API refuses anything but reads. Absent = the owner.
   */
  readOnly?: true
}

/**
 * otto/mamoru#512: a recovery request pending on one of the owner's Safes (the recovery module, the recovery file as
 * guardian), as the operator's watch last read it. GET /api/accounts/<key>/recovery-requests, behind recovery_alert_banner.
 * `startedAt` and `executeAfter` are ISO times; from `executeAfter` on anyone can finalize it. `module` (otto/mamoru#615), in lower
 * case: the recovery module it waits on. Two on one Safe are each on their own, and its cancel names it. `accountKey` (otto/mamoru#652): the account
 * it is of, that of its home whichever Safe it is on; a user can have more than one. Absent: a Worker from before.
 */
export type RecoveryRequestView = { accountKey?: string; chainId: number; chain: string; safe: string; module: string; startedAt: string; executeAfter: string; ours: boolean }
export type RecoveryRequestsView = { requests: RecoveryRequestView[] }

/**
 * otto/mamoru#613 (spec 018 RC-24): a recovery with the recovery file, for the device that asked for it. No session.
 * `unsettled`: the request was signed and is not known to be on chain; it can still be, so nothing has ended.
 * POST /api/recovery/progress  body: { account, attempt } -> RecoveryProgressView | 404 RECOVERY_NOT_FOUND
 */
export type RecoveryProgressView = {
  state: 'staging' | 'unsettled' | 'waiting' | 'home_ready' | 'bound' | 'split' | 'ended' | 'taken' | 'dropped'
  startedAt: string
  /** The latest of every wait, unix seconds; null until every request is on chain. */
  readyAt: string | null
  /** The account's Safes, home first. `confirming`: an owner cancelled it (`waiting`) or closed it (`open`) a moment ago, and that is not final yet. */
  targets: { chainId: number; network: string; safe: string; state: 'staged' | 'sending' | 'unsettled' | 'waiting' | 'done' | 'cancelled' | 'left-behind' | 'taken' | 'open'; executeAfter: string | null; waitSeconds: number; confirming?: true; /** It waits, and Mamoru does not finalize it: its new owners are not the ones that the home has now, or it was closed. */ held?: 'home-changed' | 'closed' }[]
  leftOut: { chainId: number; network: string; safe: string }[]
}

/**
 * otto/mamoru#613: what POST /api/recovery/request answers (4xx) when it refused and nothing was sent, the operator's codes
 * included. Any other answer that is not the request itself is `RECOVERY_UNKNOWN`: the request may have left.
 */
export const RECOVERY_REQUEST_REFUSALS: readonly string[] = [
  'BAD_REQUEST',
  'BODY_TOO_LARGE',
  'RECOVERY_NOT_OFFERED',
  'RECOVERY_RATE_LIMITED',
  'RECOVERY_CHALLENGE_NOT_FOUND',
  'OPERATOR_AUTH',
  'ACCOUNT_BUSY',
  'PREPARE_NOT_FOUND',
  'PREPARE_EXPIRED',
  'BAD_SIGNATURE',
  'RECOVERY_BUSY',
  'RECOVERY_STALE',
  'RECOVERY_PENDING',
  'RECOVERY_NOT_GUARDIAN',
  'RECOVERY_ALREADY_OWNER',
  'RECOVERY_SAFE_NOT_DEPLOYED',
  'RECOVERY_NOT_OFFERED_MULTICHAIN',
  'RECOVERY_SIMULATION_FAILED',
]

/** The same for POST /api/recovery/start, with any status: the account could not be read (503), or one network did not take its request. */
export const RECOVERY_START_REFUSALS: readonly string[] = [
  ...RECOVERY_REQUEST_REFUSALS,
  'RECOVERY_CHALLENGE_EXPIRED',
  'RECOVERY_PROOF_REFUSED',
  'RECOVERY_PASSKEY_REFUSED',
  'RECOVERY_BAD_PASSKEY',
  'RECOVERY_UNBOUND',
  'RECOVERY_TARGET_REFUSED',
  'RECOVERY_OTHER_GUARDIANS',
  'RECOVERY_READ_UNAVAILABLE',
  'CHAIN_UNREADABLE',
]

/** The same for POST /api/recovery/alone/start: the home is not recovered yet or has other owners since, or that Safe is not one that was left behind. */
export const RECOVERY_ALONE_REFUSALS: readonly string[] = [...RECOVERY_START_REFUSALS, 'RECOVERY_HOME_FIRST', 'RECOVERY_NOT_BEHIND', 'RECOVERY_OWNERS_DIFFER']

/** otto/mamoru#489: backupEligible false = device-bound (lost with the device); true + backedUp = synced by a password manager or platform. */
export type PasskeyFlagsView = { backupEligible: boolean; backedUp: boolean; transports: string[] }

/** One sleeve: the account of an owner on one chain. The address is never shown without its chain. */
export type SleeveView = { accountKey: string; chainId: number; chain: string; address: Hex0x }
// otto/mamoru#251: a sleeve off Base is the owner's own Safe on that chain, provisioned by the Base approval that moves the
// account to a policy with a share there; the Worker stores it once it has recomputed its address from the owner's keys.

// Returning owner: sign in with the passkey that owns the account. Grants what the device session grants, nothing more.
// POST /api/auth/challenge -> SignInChallenge (single use, 5 minutes, bound to this host)
export type SignInChallenge = { challenge: string; token: string; rpId: string; expiresAt: string }
// POST /api/auth/signout -> 200 { ok: true }: clears this device's session cookie (otto/mamoru#473).
// POST /api/auth/signin  body: SignInRequest -> 200 SessionView + session cookie | 401 AUTH_SIGNIN_FAILED | 429 AUTH_RATE_LIMITED
// Every field is base64url, as navigator.credentials.get returns them; token is SignInChallenge.token.
export type SignInRequest = { token: string; credentialId: string; authenticatorData: string; clientDataJSON: string; signature: string }
// otto/mamoru#488: support sign-in link. /ops issues a one-time link for one account; `link` is the token after '#'.
// POST /api/auth/support/challenge  body: { link } -> SupportSignInChallenge | 404 AUTH_LINK_INVALID | 429 AUTH_RATE_LIMITED
// credentialId: the one credential the browser is asked for (allowCredentials); transports: the stored ones, if any.
export type SupportSignInChallenge = SignInChallenge & { credentialId: string; transports?: string[] }
// POST /api/auth/support/signin  body: SupportSignInRequest -> 200 SessionView + session cookie | 401 AUTH_SIGNIN_FAILED | 429 AUTH_RATE_LIMITED
export type SupportSignInRequest = SignInRequest & { link: string }
// otto/mamoru#485: /ops view link, /ops-view#<token>. Spent once; opens a read-only view of the link's account.
// POST /api/auth/ops-view  body: { link } -> 200 { readOnly: true } + view cookie | 404 OPS_VIEW_LINK_INVALID | 429 AUTH_RATE_LIMITED
// POST /api/auth/ops-view/end -> 200 { ok: true }, the view cookie cleared. While a view is open, any other write answers 403 OPS_VIEW_READ_ONLY.

// Passkey owner as produced by navigator.credentials.create (P-256).
export type PasskeyOwner = { credentialId: string; x: Hex0x; y: Hex0x }

// POST /api/onboarding/challenge -> SignInChallenge: the challenge navigator.credentials.create() must carry.
// POST /api/onboarding/owner  body: OwnerRequest -> OwnerResponse | 400 ONB_PASSKEY_REFUSED | 429 AUTH_RATE_LIMITED
// proof: what create() returned for that challenge (base64url). The API checks the challenge, the origin, the RP ID,
// and that the credential id and public key inside authenticatorData are the ones in `passkey`.
export type RegistrationProof = { token: string; clientDataJSON: string; authenticatorData: string }
// otto/mamoru#462: create() alone does not show the authenticator kept the private key. After it, the SPA asks
// POST /api/onboarding/possession-challenge -> SignInChallenge and has the new passkey sign it with navigator.credentials.get
// (allowCredentials: that credential only, user verification required). The API registers the account only when that
// assertion verifies against the public key in `passkey`. Fields as navigator.credentials.get returns them (base64url).
export type PossessionProof = { token: string; authenticatorData: string; clientDataJSON: string; signature: string }
// transports: PublicKeyCredential response getTransports() at create(), stored for /ops (otto/mamoru#489).
// secondMethod (otto/mamoru#495): the client will prove a second method before the account exists. The answer is then
// 202 OwnerPending (no address); with the /ops flag second_method_required on for this env, a request without it is 400 ONB_SECOND_METHOD_REQUIRED.
export type OwnerRequest = { passkey: PasskeyOwner; proof: RegistrationProof; possession: PossessionProof; backupOwner?: Hex0x; transports?: string[]; secondMethod?: true }
// credentialId: the registered passkey, so a reloaded tab can ask it to bind the second method (it is the session's own; never a secret).
export type OwnerPending = { pending: true; expiresAt: string; credentialId: string }

// otto/mamoru#495: the second method of a new account, after a 202 OwnerPending (session required).
// GET  /api/onboarding/second-method -> OwnerPending | 404
// POST /api/onboarding/second-method/challenge  body: { address, kind } -> SecondMethodChallenge: `message` is the exact
//   text the backup signs (personal_sign); it names the Safe the account will have. A wallet becomes a second owner
//   [passkey, wallet]; a recovery file (otto/mamoru#512) is the guardian of the 7-day recovery module set in the setup,
//   owners [passkey]. `passkeyChallenge` is what the registered passkey must assert (navigator.credentials.get) to bind
//   that second method to itself: it commits to the account, the kind, the address and the nonce, so a session cookie
//   alone can never choose the second method.
// POST /api/onboarding/second-method  body: SecondMethodRequest -> 201 OwnerResponse
//   | 400 ONB_SECOND_METHOD_REFUSED | 400 ONB_TERMS_REQUIRED | 404 | 410 ONB_SECOND_METHOD_EXPIRED
export type SecondMethodKind = 'recovery-file' | 'wallet'
export type SecondMethodChallenge = { token: string; account: Hex0x; nonce: string; issuedAt: string; expiresAt: string; message: string; passkeyChallenge: string }
export type SecondMethodRequest = {
  token: string
  proof: { kind: SecondMethodKind; address: Hex0x; message: string; signature: Hex0x }
  /** The registered passkey's assertion over `passkeyChallenge` (base64url fields, as navigator.credentials.get returns them). */
  passkey: { authenticatorData: string; clientDataJSON: string; signature: string }
  /** otto/mamoru#495: the version of the landing's terms and risks the owner accepted in the same step (TERMS_VERSION). Recorded with the account. */
  acceptedTerms: string
}

/** otto/mamoru#495: the landing's terms and risks a new account accepts, and the version shown ("Last updated" on both pages). */
export const TERMS_VERSION = '2026-11-02'
export const TERMS_URL = 'https://mamoru.lol/terms/'
export const RISKS_URL = 'https://mamoru.lol/risks/'
export type OwnerResponse = {
  accountKey: string
  chainId: number
  address: Hex0x          // counterfactual Safe on Base
  owners: Hex0x[]
  /** otto/mamoru#512: the recovery file's address, guardian of the 7-day recovery module, when the account has one. */
  guardian?: Hex0x
  deployed: false
}

// POST /api/onboarding/recovery-ack  body: { accountKey } -> { ok: true }
// GET  /api/onboarding/kit?accountKey=  -> RecoveryKit JSON (packages/account/recovery), download
// GET  /api/accounts/:accountKey/dashboard -> DashboardPayload
// GET  /api/pools -> PoolsResponse (public pool rows of the Conservador plan)
export type PoolsResponse = { chainId: number; pools: PoolView[]; syncedAt: string | null }

export type ApiError = { error: string; code?: string }

// Real happy path (sprint amendment 2026-09-26 21:10). Owner actions are signed by the passkey
// in the browser; engine actions are signed by the engine's session key. A relayer submits both.

/** otto/mamoru#667: the most a new account pays for its own sign-up, USDC base units (3 USDC). The operator charges what it costs, never more. */
export const START_COST_MAX_USDC = 3_000_000n

// GET /api/accounts/:accountKey/funding -> FundingView (what the Safe holds now, at a block)
export type FundingView = {
  /**
   * otto/mamoru#251: the account's own Safe on another chain, provisioned by its confirmed approval (the Worker stores it
   * as that chain's account once it has recomputed the address); `ready` once it runs there. Absent: none.
   */
  remote?: { chainId: number; address: Hex0x; spec: RemoteSpec; ready: boolean }
  /** otto/mamoru#269: the money across every chain and in flight; absent from an older operator (the app then shows this chain only). */
  money?: MoneyMap
  address: Hex0x
  deployed: boolean
  block: number
  usdc: string            // base units
  eth: string             // wei
  capUsdc: string         // hard cap per account, base units
  // Set while the engine is not running and the account holds more than the cap (otto/mamoru#212: its total across every
  // chain, idle and placed): Start is refused until the excess leaves.
  overCap?: OverCap | null
  // otto/mamoru#212: the account's total with Mamoru across every chain, idle and placed, against the cap it is held to
  // (running: the current cap, never above the one its approval was signed for). `overUsdc`: how far the total is above
  // it (0 within). A running account places nothing new past the cap; what is above it stays idle, and nothing is sold
  // because positions gained. `peerUnavailable`: another chain could not be read, so nothing new is placed until it is.
  // `vaultUnavailable` (otto/mamoru#352): a vault on this chain could not be valued; the total leaves it out (a floor)
  // and nothing new is placed until it is read.
  exposure?: { totalUsdc: string; capUsdc: string; overUsdc: string; peerUnavailable?: boolean; vaultUnavailable?: boolean }
  // The relayer deploys the Safe only once it holds this much USDC (base units); below it nothing starts and nothing can be sent.
  // otto/mamoru#667: with an approval waiting for its deposit that pays for the sign-up, that cost is in it.
  deployMinUsdc?: string
  /** otto/mamoru#667: what the approval waiting for its deposit pays for the sign-up, and the part of it that stays in the account as its ETH reserve. Absent: nothing. */
  startCostUsdc?: string
  startReserveUsdc?: string
  cbbtc: string           // base units
  gasReserveWei: string   // the relayer tops the Safe up to this at activation
  active: boolean         // engine grants enabled and the engine loop running
  // Every token the account holds outside a position (USDC, and what a swap leaves until its mint: USDT, cbBTC, WETH),
  // base units, each with its value in USDC base units. `usdc` and `cbbtc` above are the same balances, kept for
  // older app versions.
  // `held` (otto/mamoru#618, spec 020 HB-20): the token a running account holds on purpose (`70 / 30`): a row of its own, never idle money.
  idle?: { token: string; amount: string; decimals: number; valueUsdc: string; held?: true }[]
  // What the engine of a running account is up to between operations: `placing` while it is working through an
  // entry (the next step comes in seconds), and when its next review of the account is due. Null when not running.
  // `waiting` (otto/mamoru#127, #128): money the engine is holding back as USDC on purpose, per bucket, with the reason
  // code of the last review (DECIDE_WAIT_DEPTH: the pool cannot take more now; DECIDE_ENTRY_PAUSED_FALL: its market is
  // falling fast) and when that review ran. Absent when nothing waits.
  // `hold` on one (otto/mamoru#618): what is left to buy or to sell of the token the account holds, `amountUsdc` its worth.
  // `keptUsdc` on a purchase (otto/mamoru#655): the USDC kept on the Safe for it; the rest of the purchase is paid from the vaults.
  // `rangeHolds` (otto/mamoru#223): out-of-range positions the engine leaves where they are, with the re-range code (DECIDE_RANGE_COOLDOWN / _WAIT / _WEEKLY_CAP / _EXIT_ONLY / _BELOW_COST / _NO_FEE_HISTORY).
  // `savingsWait` (otto/mamoru#549): harvested USDC (base units) waiting in the Safe until it reaches `floorUsdc`, the
  // smallest savings deposit into the Stable vault; it adds up with the next harvests. Absent when none waits.
  // `vaultMinUsdc` (otto/mamoru#655): the smallest vault deposit of the plan (base units) at the last review. USDC on the Safe
  // under it cannot be placed: it waits to reach it. Absent when the plan has no vault bucket, and from an older operator.
  engine?: { placing: boolean; nextReviewAt: string | null; waiting?: { bucket: string; pool: string | null; code: string; amountUsdc: string; hold?: 'buy' | 'sell'; keptUsdc?: string }[]; reviewedAt?: string | null; rangeHolds?: { tokenId: string; code: string }[]; savingsWait?: { pendingUsdc: string; floorUsdc: string }; vaultMinUsdc?: string } | null
  // The owner's approval of a running account: until when (unix seconds) the engine's grants are valid, whether the
  // renewal is due (inside the renewal window) and whether they already lapsed. Null or absent when not running.
  // `missing`: how many grants of its policy the account lacks (left out to fit Base's per-tx gas cap); the renew
  // route then adds them with one more approval. Absent when none is missing.
  // `usage` (otto/mamoru#149): the grant closest to the end of what the approval allows, once it has used 80% of it
  // (its userOp count, or an entry grant's cumulative cap): what it does (`collect` fees, `rerange` or reduce, `enter`),
  // in which pool, how much is used (bps) and whether it is `spent` (the engine has stopped doing it,
  // SESSION_USAGE_SPENT). The renew route then renews every grant with fresh counts. Absent under 80%.
  // `upgrade` (spec 007 T7): the renew route moves this account's approval to the on-chain action policy (v4): one
  // more tap, nothing moved. Absent when not offered. `upgradePolicy` (otto/mamoru#151): the policy id it moves to
  // (conservador-live-v4, or conservador-live-v5 on MamoruActionPolicyV2), so the row says what changes.
  // `upgradeSplit` (otto/mamoru#214): with `upgrade`, when the target policy spans two chains (conservador-live-v6), the
  // account's split before and after, in bps: `from` the current policy's buckets that hold a share, `to` every bucket of
  // the target with the chain that serves it (a bucket at 0 is leaving, e.g. cbBTC). Absent for every other move.
  // `paused` (otto/mamoru#151): MamoruActionPolicyV2's guardian has paused the account; a renewal would end that pause.
  // `policyId`: the account's own policy, what a renewal that moves nothing renews.
  // `capRaise` (otto/mamoru#212): the account's cap is now above the one its approval was signed for; a renewal signs
  // limits sized for the new cap. Until then the account is held to the signed one. Absent otherwise.
  approval?: {
    validUntil: number; renewDue: boolean; expired: boolean; missing?: number; upgrade?: boolean; upgradePolicy?: string; upgradeSplit?: { from: { bucket: string; bps: number }[]; to: { bucket: string; chainId: number; bps: number }[] }; paused?: boolean; policyId?: string
    capRaise?: { capUsdc: string; signedUsdc: string }
    usage?: { action: 'collect' | 'rerange' | 'enter'; pool: string | null; usedBps: number; spent: boolean }
    whatsNew?: WhatsNew
  } | null
  positions: {
    tokenId: string; pool: string; liquidity: string; inRange: boolean; amountUsdc: string; amountCbbtc: string
    amounts?: { token: string; amount: string; decimals: number; valueUsdc?: string }[]   // both sides of any pool, base units, each with its value in USDC
    valueUsdc?: string                                                  // position value in USDC base units
    range?: { lower: number; upper: number; tick: number }              // otto/mamoru#233: its ticks and the pool's tick now, for the range gauge
    // otto/mamoru#210: a row for USDC supplied to an ERC-4626 vault, not an LP position. `tokenId` and `pool` are the
    // vault's registry name, `amounts` its one USDC leg; `vault` says how to name it and what it can pay out now.
    vault?: { name: string; label: string; shares: string; withdrawableUsdc: string }
  }[]
  // What the engine is doing right now, for a subtle progress line in Working capital.
  // otto/mamoru#215: 'bridging' is savings on their way to the account's sleeve on another chain, with `bridge` saying how far.
  progress?: { step: 'deploying' | 'activating' | 'swapping' | 'opening' | 'rebalancing' | 'reranging' | 'closing' | 'withdrawing' | 'bridging'; pool?: string; since: string; bridge?: BridgeProgress } | null
  // otto/mamoru#238: set only when the operator could not be reached and the Worker read the balance on chain instead.
  // Then `active` is false and means "not known", never "stopped"; `approval`, `engine`, `progress`, `overCap` (null),
  // `exposure` and `deployMinUsdc` are not set, `capUsdc` is the default cap and `gasReserveWei` is '0' (neither is read), and the app keeps every action off.
  // The total counts idle tokens and the positions the engine last recorded (D1 snapshot), each read on chain at
  // `block`; it leaves out ETH and fees a position has accrued but not yet settled (tokensOwed is counted).
  source?: 'chain'
  // `positions`: 'listed' when the ids come from the snapshot taken at `listedAt` (a position opened after it is not
  // in the total); 'unknown' when there was no usable snapshot, or a listed position could not be valued, and the
  // total is then idle money only (understated, and the app says so).
  // `capKnown`: `capUsdc` is the account's cap per the D1 (its override, else the default); false when that could not be
  // read, and the app then shows no cap.
  chainRead?: { positions: 'listed' | 'unknown'; listedAt: string | null; capKnown?: boolean }
}

// GET /api/accounts/:accountKey/yield -> YieldLedgerView (otto/mamoru#129): what the yield ledger knows so far,
// read from D1 (account_snapshot_latest, account_daily, yield_ledger_position_daily — migrations/d1/0010_yield_ledger.sql).
// A null field is not_observed, never a fabricated zero: every field stays null until the Worker's cron
// (the `yield_ledger` ops flag on) has pulled at least one operator snapshot for this account. `collectedUsd`
// and `gasPaidWei` specifically stay null until a harvest/close_position receipt is known for this account (none has fired on
// any account yet, otto/mamoru#129 research 15 Oct); `earnedSoFarUsd` folds a null collected in as 0, which is
// accurate for every account's real history today but will need a receipt tracker once a harvest actually lands.
export type YieldLedgerView = {
  asOf: string | null // ISO, the latest pulled snapshot this is built from
  accruedUsd: string | null // uncollected fees right now, USDC base units (yield only, never owed principal)
  collectedUsd: string | null // lifetime fees collected (harvest, close), USDC base units; null until any receipt exists
  earnedSoFarUsd: string | null // accruedUsd + collectedUsd, USDC base units: the figure "earned so far" shows
  gasPaidWei: string | null // lifetime gas Mamoru paid for this account's ops, wei; shown separately, never subtracted from earnedSoFarUsd
  valueVsHoldUsd: string | null // today's (position value + accrued) minus the hold baseline, summed over positions, USDC base units; can be negative
  feeAccruedUsd: string | null // #108 readiness: 10% of collectedUsd, stored, never charged by anything that reads this
  // otto/mamoru#208: the account's total value at the latest pulled snapshot (idle + positions + fees + owed, USDC
  // base units, gas ETH left out) and when the operator read it. What Home shows, marked as a past reading, when the
  // live /funding read fails (the operator unreachable, incident #205). Null until any snapshot exists.
  lastBalance?: { totalUsd: string; readAt: string } | null
  // otto/mamoru#234: what the account had earned at the close of each UTC day, oldest first, at most the last 30
  // days (account_daily: that day's accrued fees plus everything collected up to it). For the line by "earned so
  // far". Null until the cron has written a day for this account.
  earnedDaily?: { day: string; earnedUsd: string }[] | null
  // Rowan, 2 Nov: the capital that worked in each pool over the last 24 h and 30 days, for the APY figures (idle
  // money does not count). Base LP positions only, as far as the ledger covers. Null until a snapshot exists.
  worked?: WorkedView | null
  // spec 012 HRV-R9/R10: `earnedSoFarUsd` is the income ledger's figure (fees, vault yield, history) when the ledger has
  // one; 'partial' names what it does not count yet (the figure is then a floor), which the app marks. Absent from
  // older Workers: the fees-only figure, read as 'complete'.
  earnedStatus?: 'complete' | 'partial'
  notCounted?: ('fees' | 'vault-yield' | 'history' | 'accrued-24h')[]
  earned24hUsd?: string | null
  // The 24 h figure's own gaps (it also misses the accrued change until fee samples exist): empty means complete.
  earned24hNotCounted?: ('fees' | 'vault-yield' | 'history' | 'accrued-24h')[]
}

/** USDC base units x seconds that worked in each pool, per window, up to the ledger's latest snapshot (`asOf`). */
export type WorkedView = {
  asOf: string
  day: { pool: string; usdSeconds: number }[]
  month: { pool: string; usdSeconds: number }[]
  /** otto/mamoru#343: the chains other than the account's own whose samples are in each window (the owner's Monad sleeve). Absent: Base alone was measured. */
  chains?: { day: number[]; month: number[] }
}

// GET /api/accounts/:accountKey/other-chains -> OtherChainsView
// What sits at the account's address on a chain Mamoru does not run on (a transfer sent on the wrong network).
// Read-only and separate from FundingView on purpose: these amounts are never part of the Mamoru balance,
// never count towards the cap and never start anything. Each row carries the chain id it was read on.
export type OtherChainFunds =
  | { chainId: number; name: string; status: 'observed'; block: number; usdc: string; eth: string; observedAt: string }   // usdc base units, eth wei
  | { chainId: number; name: string; status: 'not_observed'; observedAt: string }
export type OtherChainsView = { address: Hex0x; accountChainId: number; chains: OtherChainFunds[] }

// Moving USDC found on Ethereum to the same account on Base (ticket #133). Amounts in USDC base units.
// sending: the relayer is on it. deposited: the bridge holds it, Base fill pending. filled: on Base.
// failed: nothing left Ethereum. unconfirmed: the owner transaction was sent and its outcome is not known here.
// expired: Across did not fill it in time, refund to the account on Ethereum pending. refunded: back on Ethereum.
export type BridgeOutRoute = {
  state: 'sending' | 'deposited' | 'filled' | 'failed' | 'unconfirmed' | 'expired' | 'refunded'
  amountUsdc: string
  outputUsdc: string
  at: string
  deployTx?: Hex0x
  l1Tx?: Hex0x
  depositId?: string
  fillTx?: Hex0x
  /** userOp path (#180): the account deployed itself and paid its gas in USDC; no relayer transaction. */
  userOpHash?: Hex0x
  /** USDC the account paid for Ethereum gas, once known. */
  gasUsdc?: string
  /** Which bridge (#180). Absent: Across (routes stored before CCTP). cctp: deposited = burned, waiting for Circle. */
  bridge?: 'across' | 'cctp'
  /** cctp: the operator's receiveMessage on Base, once sent. fillTx is set when it minted. */
  mintTx?: Hex0x
}
// ETH found at the account's address on Ethereum (otto/mamoru#211): one owner transaction there swaps all of it to
// native USDC in the same account (Uniswap v3), which Move to Base then takes. Mamoru pays the Ethereum gas.
// sending: the relayer is on it. done: the USDC is at the address on Ethereum. failed: the ETH did not move.
// unconfirmed: sent, outcome not known yet. ethWei in wei; minUsdc, usdcOut in USDC base units.
export type EthConvert = {
  state: 'sending' | 'done' | 'failed' | 'unconfirmed'
  ethWei: string
  minUsdc: string
  usdcOut?: string
  deployTx?: Hex0x
  l1Tx?: Hex0x
  at: string
}
// enabled: the /ops flag (engine settings bridgeOut) is on for this account and the operator has an Ethereum RPC.
// convert (#211): the account's last ETH-to-USDC conversion on Ethereum, if any.
export type BridgeOutView = { route: BridgeOutRoute | null; enabled: boolean; convert?: EthConvert | null }
// #211: quotedUsdc is what the pool pays now; minUsdc is the least the swap accepts (it reverts below it).
export type EthConvertToSign = OwnerTxToSign & { convert: { ethWei: string; quotedUsdc: string; minUsdc: string } }
// gasUsdc (userOp path, #180): the most the account pays for Ethereum gas, in USDC. Absent: Mamoru pays it.
export type BridgeOutToSign = OwnerTxToSign & { route: { outputUsdc: string; feeUsdc: string; fillSec: number; gasUsdc?: string; bridge?: 'across' | 'cctp' } }
// otto/mamoru#309 (b) x #311: the account's own Safe on Ethereum gets Mamoru's session there with one owner Safe tx; from
// then on Mamoru turns what it holds into USDC and brings it to the same account on Base with no further signature.
// POST /api/accounts/:accountKey/ethereum-sibling/prepare -> EthereumSiblingToSign; POST .../ethereum-sibling -> EthereumSiblingView
export type EthereumSiblingToSign = OwnerTxToSign & { built: { input: MigrateV4Input; safeTxHash: Hex0x } }
// GET /api/accounts/:accountKey/ethereum-sibling. `offered`: the account may set it up now (none yet, or the last one failed).
export type EthereumSiblingView = { state: 'none' | 'sending' | 'unconfirmed' | 'done' | 'failed'; offered: boolean; safe?: Hex0x; l1Tx?: Hex0x; sessionKey?: Hex0x }

// What the operator found when a deposit is above the per-account cap. Amounts in USDC base units.
export type OverCap = { code: 'DEPOSIT_OVER_CAP'; usdc: string; capUsdc: string; excessUsdc: string }

// POST /api/accounts/:accountKey/activate/prepare -> OwnerTxToSign
// POST /api/accounts/:accountKey/activate            body: OwnerSignature -> OpView
// Deploys the Safe if needed and enables the session grants sized to the observed deposit.
// POST /api/accounts/:accountKey/transfer/prepare   body: TransferRequest -> TransferPlan
// POST /api/accounts/:accountKey/transfer           body: OwnerSignature -> OpView | 409 PRICE_DIVERGENCE_STALE
// Frees USDC by reducing positions if idle USDC is short (engine), then the owner transfer. The reduce step runs
// BEFORE the owner transfer and is engine-executed, not part of the signed ownerTx — see PriceDivergenceLeg.minAmount
// below for what that means for a 'swap-back' leg's floor. PRICE_DIVERGENCE_STALE: the submit carried an
// acceptDivergence whose quote the price has since moved past; nothing was sent and nothing was refused outright
// (otto/mamoru#155). "Nothing was sent" has to be true of the WHOLE withdrawal, reduce included: the operator must
// run the staleness check, and must have decided to answer STALE, before the engine executes any reduce for this
// request — never partially execute a withdrawal that is about to be told to wait. On STALE the operator also
// discards the prior prepareId's already-signed safeTxHash (the re-prepare should reuse the same Safe nonce) so
// that old, still-validly-signed transaction can never later be executed on its own, even if the owner never
// resubmits — the app re-prepares and shows the fresh PriceDivergenceWarning; the owner tapping "Wait" must be a
// real wait, not a signed transaction left live in the background.
// Works on a Safe that is not deployed yet (a deposit that never started): the relayer deploys it, then the transfer runs.
// POST /api/accounts/:accountKey/stop/prepare        -> OwnerTxToSign
// POST /api/accounts/:accountKey/renew/prepare       -> OwnerTxToSign   (running account: same grants, fresh validity; or, with grants missing and no renewal due, only the missing ones)
// POST /api/accounts/:accountKey/renew  OwnerSignature -> OpView
// POST /api/accounts/:accountKey/stop                body: OwnerSignature -> OpView
// Stop allocation: revoke every grant, close every position, swap the volatile side to USDC. USDC stays in the Safe.
// otto/mamoru#617 (spec 019): the strategy an owner chooses. Behind the /ops flag `strategies`, all but the GET: off, or on an
// account it is not for, 409 STRATEGY_NOT_OFFERED. An answer with a code left the strategy as it was; when none came, the GET says.
// GET  /api/accounts/:accountKey/strategy            -> StrategyView
// POST /api/accounts/:accountKey/strategy/keep       -> StrategyView   ("Keep my pools": takes the notice away, chooses nothing)
// POST /api/accounts/:accountKey/strategy/challenge  body: StrategyChoice -> StrategyChallenge
// POST /api/accounts/:accountKey/strategy            body: StrategyRequest -> StrategyView
// Both: 409 STRATEGY_NEEDS_WAY_BACK (no second way back into the account), 409 RECOVERY_PENDING, 409 SIGNER_NOT_OWNER, 503
// STRATEGY_SECURITY_NOT_READ | SIGNER_NOT_READ | OPERATOR_UNAVAILABLE, 409 STRATEGY_IN_FORCE (it is the one the account runs),
// 409 FUNDS_ON_MONAD (`70 / 30` with money on another chain). The second: 409 STRATEGY_CHALLENGE_EXPIRED |
// STRATEGY_CHALLENGE_USED, 400 STRATEGY_PROOF_REFUSED.
// otto/mamoru#618 (spec 020 HB-03): `70 / 30` for an account that does not run its policy yet is one owner transaction instead,
// and the assertion of POST …/strategy once it does.
// POST /api/accounts/:accountKey/strategy-move/prepare  body: { policyId } -> OwnerTxToSign, with `strategyMove`
// POST /api/accounts/:accountKey/strategy-move          body: StrategyMoveRequest -> OpView   (stores the choice; sent again
// after an answer that did not say, it goes to the operator once more and stores nothing)
// Both: what the two above refuse with, and the operator's 409 BRIDGE_IN_FLIGHT | FUNDS_ON_MONAD | RENEWAL_TOO_LARGE, 503
// REMOTE_UNAVAILABLE. The first: 502 BUILD_MISMATCH, 503 STRATEGY_CHECK_UNAVAILABLE.
export type StrategyChoice = { strategy: 'vault' } | { strategy: 'policy'; policyId: string }
/** `id` grows with every choice; `policyId`: the signed policy a `policy` choice runs, null for `vault`. */
export type StrategyChoiceView = { id: number; strategy: 'vault' | 'policy'; policyId: string | null; approvedAt: string }
/** `choice` null: none made in the environment the account is in. `choices`: the newest ones, that one first, for History. */
export type StrategyView = { choice: StrategyChoiceView | null; keptPools: boolean; choices: StrategyChoiceView[] }
/** `challenge` is good for this account and this choice only; `credentialIds`: the passkeys that can approve it, this device's first. */
export type StrategyChallenge = SignInChallenge & { credentialIds: string[] }
export type StrategyRequest = StrategyChoice & SignInRequest
// GET  /api/accounts/:accountKey/ops?after=          -> { ops: OpView[] }
// asset: what the recipient receives. amountUsdc is always the USDC the Safe spends; for EURC/ETH/JPYC
// the operator swaps it on Uniswap with the recipient as the swap output (ETH is unwrapped from WETH).
export type WithdrawAsset = 'USDC' | 'EURC' | 'ETH' | 'JPYC'
// `tier` (otto/mamoru#202, withdraw_tiers): 'savings' pays from the Safe's USDC and its vaults only and is refused with
// 409 SAVINGS_SHORT rather than unwind a position; 'all' or absent is the plan as before (savings first, then positions).
export type TransferRequest = { to: Hex0x; amountUsdc: string; asset?: WithdrawAsset; tier?: WithdrawTier }
export type WithdrawTier = 'savings' | 'all'

// otto/mamoru#155: a withdrawal (the reduce swap-back into USDC, or the payout swap for EURC/ETH/JPYC) that
// would execute meaningfully below the fair price over the last 30 minutes. Never a refusal: prepare still
// returns a plan the owner can sign, carrying this warning so they can choose to wait or accept the quote
// as-is. One leg per diverging swap (usually one; a reduce-then-payout withdrawal can have two).
//
// 'swap-back': reduce converts a position's volatile side back into USDC inside the Safe; the recipient still
// gets the unaffected, fixed transfer amount — the shortfall lands on the account's remaining USDC balance, not
// on what the recipient receives. `token` is the swap's output (USDC) and `sellToken` names what is sold (e.g.
// 'cbBTC'). 'payout': the USDC-to-(EURC|ETH|JPYC) swap whose output IS what the recipient receives — the
// shortfall is what they get less of. `token` is the payout asset; `sellToken` is not set (the source is always
// USDC, per TransferRequest above).
export type PriceDivergenceLeg = {
  kind: 'swap-back' | 'payout'
  token: string // this leg's output, in registry-token-name form: USDC for swap-back, the payout asset for payout
  // REQUIRED and non-empty for 'swap-back' (what is being sold, e.g. 'cbBTC'); absent for 'payout' (the source
  // is always USDC). The app's client boundary rejects a 'swap-back' leg without it — the notice has nothing
  // honest to say for "from selling ___" otherwise, and must not guess by naming `token` (the leg's own OUTPUT)
  // instead (otto/mamoru#155, final Codex gate on 063332d).
  sellToken?: string
  decimals: number
  fairAmount: string // base units: what this leg gives at the 30-minute fair price
  // base units: the live quote at prepare time. Informational only — NOT the binding floor and not what the
  // app shows or computes shortfall from; see `minAmount`.
  quotedAmount: string
  // base units: the floor the operator commits to for this leg.
  // - 'payout' leg: the router's amountOutMinimum baked into ownerTx's already-signed calldata. The owner's
  //   passkey signature binds this on-chain; the operator cannot loosen it without invalidating that signature.
  // - 'swap-back' leg: the reduce step is engine-executed, not part of ownerTx (see the /transfer route comment
  //   above). The owner's signature does NOT bind this floor. It is an operator commitment, enforced by the
  //   engine using exactly the accepted quoteId's minAmount for the reduce it runs — the same trust the engine's
  //   other automated actions already carry, not a new cryptographic guarantee. The app cannot verify this side
  //   and shows "at least" the same way regardless of kind; it is honest about the number, not about who enforces it.
  // Either way, `shortfall`/`shortfallBps` the app computes are against this minimum, not against `quotedAmount`
  // (the quote can only get worse by the time the owner acts; the minimum is the committed worst case) — and the
  // app re-derives both from `fairAmount`/`minAmount` itself rather than trusting `shortfall`/`shortfallBps`
  // below as sent (otto/mamoru#155, security review on 1c54819): those two fields are kept for the operator's own
  // bookkeeping/logs, not as the app's source of truth.
  minAmount: string
  // base units: SHOULD be fairAmount - minAmount, operator-computed, for its own logs — but the app treats this
  // as advisory only (otto/mamoru#155, security review on 1c54819): it re-derives its own fairAmount-minAmount
  // difference and shows the larger (worse) of that and this field, so an operator bug that under-reports here
  // (computing against quotedAmount instead of minAmount, say) cannot understate what the owner sees.
  shortfall: string
  // basis points, SHOULD be shortfall / fairAmount, operator-computed — likewise advisory only. The app computes
  // its own percentage from the shortfall it already settled on above, ceiled, never truncated, so this field
  // cannot cause the shown amount and the shown percentage to disagree, and cannot flatten a real sub-1bp loss
  // to a misleading "0%".
  shortfallBps: number
}
export type PriceDivergenceWarning = {
  code: 'PRICE_DIVERGENCE'
  legs: PriceDivergenceLeg[] // at least one
  shortfallUsdc: string // total worst-case shortfall across every leg (from each leg's minAmount), converted to USDC base units
  // Identifies the exact quote baked into ownerTx's calldata (the amounts above and the router minimum are
  // already fixed at prepare time). Echoed back in OwnerSignature.acceptDivergence on submit; the operator
  // treats a missing or mismatched quoteId while a warning is on file as not accepted, and executes at exactly
  // this quoteId's minAmount per leg, never a looser one. The operator MUST mint a fresh quoteId on every
  // prepare — never reuse one across two different warnings, even where the numbers happen to match exactly.
  // The app does not rely on quoteId alone to invalidate a stale on-screen acceptance (it keys that to the
  // warning object from the specific prepare response), but a reused quoteId would still defeat the operator's
  // own ability to tell which exact numbers were accepted, so it must stay unique per prepare regardless.
  quoteId: string
}
export type TransferPlan = {
  reduce: { tokenId: string; liquidityBps: number }[]
  receive?: { asset: WithdrawAsset; quoted: string; minimum: string; decimals: number; route: string }
  ownerTx: OwnerTxToSign
  // Present only when the quote prices meaningfully below the fair price. Absent for every prepare within
  // tolerance, and absent entirely from an operator built before this field existed — the app then behaves
  // exactly as it does today (otto/mamoru#155).
  divergence?: PriceDivergenceWarning
  // otto/mamoru#371: Mamoru's yield fee this withdrawal pays to the relayer (USDC base units), the amount the owner asked
  // for and the amount sent: equal, unless the Safe could not free both and the fee comes out of it. Absent: no fee.
  fee?: { feeUsdc: string; requestedUsdc: string; sentUsdc: string }
  // otto/mamoru#618 (spec 020 HB-14): what this withdrawal sells of the token the account holds (`70 / 30`), base units.
  // Empty: it sells none. Absent: the account holds none.
  held?: { token: string; amount: string; minimumUsdc: string }[]
}
// GET /api/accounts/:accountKey/withdraw-assets -> { assets: { asset: WithdrawAsset; available: boolean; reason?: string }[] }
export type OwnerTxToSign = {
  safe: Hex0x
  chainId: number
  safeTxHash: Hex0x        // the passkey signs this (WebAuthn challenge)
  // otto/mamoru#613 (spec 018 RC-07): the credentials that can approve on `safe` now, the one this was prepared for first:
  // the passkey prompt asks for these and no other. Added by the Worker; absent while second_passkey_live is off (the
  // browser then asks for the one this device signed in with, as before).
  credentialIds?: string[]
  summary: string[]        // human lines shown before signing
  expiresAt: string
  prepareId: string
  // activate (otto/mamoru#667): the USDC the signed batch pays for the sign-up, and the part of it kept in the account as its
  // ETH reserve. Absent: it pays none. What the screens say of the cost comes from here, not from `summary`.
  startCostUsdc?: string
  startReserveUsdc?: string
  policyId?: string        // renew (otto/mamoru#151): the policy the summary describes; the row shows it only while it is still the offered one
  move?: boolean           // renew: it moves the account to another policy (true) or renews the account's own (false)
  // otto/mamoru#251: this approval also provisions the account's own Safe on another chain, at `address`, whose setup
  // carries `spec`'s sessions; the bridge-out grant it signs mints only there. The Worker recomputes the address.
  remote?: { chainId: number; address: Hex0x; spec: RemoteSpec }
  // otto/mamoru#293, migrate-v4: the step (0 Base, 1 Monad; `chainId` above is the chain of the Safe tx signed) and,
  // when the prepared calls move funds, the Safe they send them to (read from the built calls). Submit refuses another step.
  step?: 0 | 1
  moveTo?: Hex0x
  // otto/mamoru#295 (migrate-v4): the Safe transaction itself, so the Worker can recompute `safeTxHash` from it, check the Safe
  // and the destination, and read the calldata before the owner is asked to sign. Bigints as decimal strings.
  safeTx?: { to: Hex0x; value: string; data: Hex0x; operation: 0 | 1; safeTxGas: string; baseGas: string; gasPrice: string; gasToken: Hex0x; refundReceiver: Hex0x; nonce: string }
  // otto/mamoru#293 (migrate-v4): the exact input `buildMigrateV4` built `safeTx` from.
  input?: MigrateV4Input
  // otto/mamoru#428 (spec 014, step 1 of leaving Monad): the exact input `buildReturnHome` built `safeTx` from. The
  // Worker rebuilds it, and checks the Safe is the row's own and `home` the owner's Base Safe, before the owner signs.
  returnHome?: ReturnHomeInput
  // otto/mamoru#428 (spec 014 RH-07): step A0's exact input to `buildMonadSell`. The Worker rebuilds it on the row's own Safe
  // and checks its amount and price against the chain before the owner signs.
  monadSell?: MonadSellInput
  // otto/mamoru#430: a Stop's exact input to `buildStop` (packages/account/stop). The Worker rebuilds the Stop from it on the
  // row's own Safe and chain, and passes the prepare on only when the hash is the one the owner is asked to sign.
  stop?: StopInput
  // otto/mamoru#618 (spec 020 HB-03): the change of strategy to `70 / 30`, its exact input to `buildStrategyMove`
  // (packages/account/strategy-move). The Worker rebuilds it before the owner signs, and again from what the app sends back
  // with the signature: that rebuilt hash is the proof the choice is stored with.
  strategyMove?: StrategyMoveInput
}
// otto/mamoru#618: every input of the Safe tx that puts an account on the policy of `70 / 30`, JSON-safe (integers as decimal
// strings, times in unix seconds). The sessions, contracts and limits are the builder's own.
export type StrategyMoveInput = {
  chainId: number
  safe: Hex0x
  safeNonce: string
  policyId: string
  capUsdc: string
  sessionKey: Hex0x
  validAfter: number
  validUntil: number
  /** One for each session, in the policy's order. */
  salts: Hex0x[]
  /** Raw units of `asset` for a raw unit of USDC, which size the limits counted in tokens. */
  prices: { asset: string; num: string; den: string }[]
  generation: string
  admit: { pool: string; tokenIds: string[] }[]
  trust: boolean
  attest: Hex0x[]
  reattest: Hex0x[]
  attestData: Hex0x
  revokes: Hex0x[]
  /** A guardian has the account paused and this approval ends it. */
  pauseEnds?: boolean
}
// otto/mamoru#430: every input of a Stop Safe tx, JSON-safe (integers as decimal strings). Pools, tokens and vaults by their
// registry names. `refund`: a Safe-paid Stop (the Safe refunds the relayer); absent, Mamoru pays.
export type StopInput = {
  chainId: number
  safe: Hex0x
  safeNonce: string
  revokes: Hex0x[]
  positions: { tokenId: string; liquidity: string; amount0Min: string; amount1Min: string }[]
  deadline: string
  vaultExits: { vault: string; mode: 'redeem' | 'withdraw'; assets: string; shares: string }[]
  swaps: { token: string; pool: string; amountIn: string; amountOutMinimum: string }[]
  refund?: { safeTxGas: string; baseGas: string; gasPrice: string; refundReceiver: Hex0x }
}
// otto/mamoru#428: every input of a return-home Safe tx on a design-C Safe (packages/account/return-home), JSON-safe.
// `amountUsdc` "0" is a revoke only. `removeIds`: the sessions removed (the same set as Stop).
export type ReturnHomeInput = { chainId: number; safe: Hex0x; safeNonce: string; home: Hex0x; amountUsdc: string; removeIds: Hex0x[] }
// otto/mamoru#428 (spec 014 RH-07, step A0): every input of the owner sale that precedes a return home on a Safe whose
// engine cannot sell (packages/account/return-home, `buildMonadSell`), JSON-safe. The router, the tokens (WMON to USDC), the
// pool fee and the recipient (the Safe itself) are the builder's own: nothing here can point the sale elsewhere.
// `amountIn`: the Safe's whole WMON balance; `amountOutMinimum`: the full sale's quote less 30 bps.
export type MonadSellInput = { chainId: number; safe: Hex0x; safeNonce: string; amountIn: string; amountOutMinimum: string; /** Unix seconds after which the sale reverts (the router's own deadline check, first call of the batch). */ deadline: string }
// otto/mamoru#293 x #295: every input of a migrate-v4 Safe tx, explicit and JSON-safe (integers as decimal strings). The
// operator builds what it prepares with `buildMigrateV4` (packages/account/one-auth) and returns this as `input`; the
// Worker rebuilds the tx from it with the same function and compares hashes.
export type MigrateV4Input = {
  chainId: number
  safe: Hex0x
  safeNonce: string
  step: 0 | 1
  capUsdc: string
  sessionKey: Hex0x
  generation: string
  admit: string[]
  oldPermissionIds: Hex0x[]
  removeIds: Hex0x[]
  noncesBefore: string[]
  home: Hex0x
  homeDomain: number
  moveTo?: Hex0x
  transfers?: { token: Hex0x; amount: string }[]
  /**
   * otto/mamoru#508, the Ethereum sibling only: the owners its home on Base gained after the account was created (a backup
   * owner), in the order they are added (`addOwnerWithThreshold(o, 1)` each, threshold stays 1). Safe puts a new owner
   * first, so the sibling ends with the home's owners in the home's order. Absent or empty: none.
   */
  addOwners?: Hex0x[]
  /**
   * otto/mamoru#613 (spec 018 RC-13), the Ethereum sibling only: what leaves it with the guardians its home on Base has
   * (packages/account/guardian GuardianFollow), before any money moves through it. Absent: it needs nothing.
   */
  guardians?: { module: Hex0x; enable: boolean; drop: { prev: Hex0x; guardian: Hex0x; threshold: 0 | 1 }[]; add: Hex0x[] }
  // otto/mamoru#356, step 0 only (required there): the one remote the V4 session's key may register, pinned in the
  // session (the CCTP domain and the remote session key the remote chain's operator gave); null: none.
  remote?: { domain: number; sessionKey: Hex0x } | null
}
// WebAuthn assertion by a passkey of the account (base64url fields as returned by the browser).
export type OwnerSignature = {
  prepareId: string
  // otto/mamoru#613 (spec 018 RC-02): the credential that answered, for the Worker to resolve to a key of this account
  // (AccountContext.approver). Absent (an older client): the passkey the account was created with.
  credentialId?: string
  authenticatorData: string
  clientDataJSON: string
  signature: string        // DER, base64url
  // otto/mamoru#155, transfer only: the owner explicitly accepted the PriceDivergenceWarning this prepare
  // returned. quoteId must match TransferPlan.divergence.quoteId for this prepareId; the operator executes
  // at exactly that warning's per-leg minAmount, never a looser one. This is a CONSENT GATE, not itself part
  // of the signed payload above (the passkey signs safeTxHash, not this field): for a 'payout' leg the
  // accepted minAmount is independently enforced by what is already baked into that signed calldata, but for
  // a 'swap-back' leg (see PriceDivergenceLeg.minAmount) there is no signature binding it — only the engine
  // honoring the accepted quoteId. Absent on every submit that carried no warning, and on every other kind —
  // an operator that never emits PriceDivergenceWarning never looks at this field.
  acceptDivergence?: { quoteId: string }
}

/** otto/mamoru#618: the signature of a change of strategy, with the input its prepare answered. */
export type StrategyMoveRequest = OwnerSignature & { credentialId: string; strategyMove: StrategyMoveInput }
export type OpView = {
  opId: string
  /** otto/mamoru#340: 'deposit' is USDC sent to the Safe from outside Mamoru (opId `dep-<tx>-<logIndex>`, always confirmed). */
  kind: 'activate' | 'enter' | 'reduce' | 'transfer' | 'exit' | 'renew' | 'migrate-v4' | 'deposit'
  state: 'proposed' | 'submitted' | 'confirmed' | 'failed'
  code?: string
  txHash?: Hex0x
  block?: number
  updatedAt: string
  /** transfer: amount in USDC base units, the asset received, and the recipient. */
  amountUsdc?: string
  /** transfer (otto/mamoru#371): Mamoru's yield fee this withdrawal pays to the relayer, USDC base units, on top of amountUsdc. */
  feeUsdc?: string
  /** activate (otto/mamoru#667): USDC the approval pays for the sign-up, and the part of it that stays in the account as its ETH reserve. Paid only once confirmed. */
  startCostUsdc?: string
  startReserveUsdc?: string
  asset?: string
  to?: Hex0x
  /** deposit: the address that sent it. */
  from?: Hex0x
  /** activate failed with DEPOSIT_OVER_CAP: amountUsdc is the deposit found, capUsdc the cap it exceeded. */
  capUsdc?: string
  /** renew: it only added the grants the account lacked (re-range and harvest in more pools), nothing was renewed. */
  extend?: boolean
  /**
   * Engine ops only (enter/reduce rows born from the engine's journal): the registry pool name the operation
   * acted on, e.g. 'pool:USDC/cbBTC/500'. Absent on owner ops (activate/renew/transfer/exit) and on rows an
   * operator stored before this field existed; the SPA falls back to a neutral, pool-less line for those.
   */
  pool?: string
  /** enter_swap only: the token swapped from and to, and the swapped amount of tokenIn (base units). */
  tokenIn?: string
  tokenOut?: string
  amountIn?: string
  /** harvest only: the fee token a convert step swapped back to the savings asset, when the harvest did that. */
  convert?: string
  /** otto/mamoru#215: a bridge-out (engine row): where its USDC is going and how far it got. */
  bridge?: BridgeProgress
  /**
   * otto/mamoru#219, engine ops only, absent on rows stored before it: the engine's own op kind (`kind` folds a
   * range move, a trim and a harvest into 'reduce'), the decision's reason code, and for a range move why it moved.
   */
  step?: 'enter_swap' | 'enter_mint' | 'increase_liquidity' | 'harvest' | 'convert' | 'rerange' | 'reduce' | 'close_position' | 'bridge_out' | 'vault_deposit' | 'vault_redeem'
  /** otto/mamoru#293: set on every migrate-v4 op, the step it runs (0 Base, 1 the design-C Safe on Monad). */
  migrateStep?: number
  cause?: string
  why?: 'out' | 'edge' | 'widen' | 'merge'
  /** The position acted on (rerange/reduce/harvest/increase) or minted (enter_mint), and its range. */
  tokenId?: string
  tickLower?: number
  tickUpper?: number
  /**
   * enter_swap: the amount of tokenOut the quote expected (base units). vault_redeem (otto/mamoru#472): the USDC (base
   * units) the redeemed shares were worth at the observation; `amountIn` is the shares.
   */
  amountOut?: string
  /**
   * otto/mamoru#413, engine ops of an account that keeps savings: `savingsIn` on a harvest or a harvest sale (its USDC
   * is savings), `savings` on the vault deposit that puts pending savings in the Stable vault.
   */
  savingsIn?: true
  savings?: true
  /** transfer (otto/mamoru#472): what the withdrawal took out of the Stable vaults first, per vault (USDC base units). */
  vaultOut?: { vault: string; amountUsdc: string }[]
  /**
   * transfer (otto/mamoru#202), only when the prepare named a tier: the path, each position it unwound (bps of that
   * position's liquidity) and each token swapped back to USDC. All in the one transaction the owner signed.
   */
  tier?: WithdrawTier
  unwind?: { pool: string; tokenId: string; bps: number }[]
  swapBack?: { token: string; pool: string }[]
  /**
   * otto/mamoru#617 (spec 019 ST-15), an engine op run for the strategy its owner chose, until that move is finished: the
   * choice (its row id), so History shows the change as one entry. `done`: the account got there. `running`: the engine is
   * still on it. Neither: it was left before the end, by a stop or a later choice.
   */
  choice?: { id: number; strategy: 'vault' | 'policy'; done?: true; running?: true }
  /** otto/mamoru#618 (spec 020), a renewal: the owner's transaction that put the account on `70 / 30`, the first step of that change. */
  strategyMove?: true
  /** otto/mamoru#618 (spec 020), engine ops of the token the account holds under `70 / 30`: its buy, the vault redeem that pays it, its sale. */
  hold?: true
  /**
   * What the receipt says this op paid in gas and collected in fees; `usdc` values once a snapshot priced them. `swap`: what
   * the quote of an engine swap expected and what the Safe received (raw units of `token`), and the difference in raw USDC
   * (signed: below zero when it received more).
   */
  facts?: { at: string; gasWei: string; gasUsdc?: string; fees: { tokenId: string; pool: string; fee0: string; fee1: string; usdc?: string }[]; swap?: { token: string; quoted: string; executed: string; usdc: string } }
}

/**
 * otto/mamoru#215: a bridge of savings to the account's own sleeve on another chain (CCTP): the chain, the USDC amount
 * (base units) and how far it got: 'sending' (signed, not yet seen on Base), 'burned' (burned on Base, waiting for
 * Circle's attestation and the mint), 'minted' (arrived), 'failed' (nothing left the account).
 */
export type BridgeProgress = {
  chainId: number
  amountUsdc: string
  state: 'sending' | 'burned' | 'minted' | 'failed'
  /**
   * otto/mamoru#269, all optional (an older operator sends none): the burn's Base transaction and time, when Circle's
   * attestation was seen complete, the mint on the destination chain and when it was seen, the Safe that receives it,
   * and the expected arrival window (burnedAt + 13..19 min, Standard finality; `late` once past its end, still burned).
   */
  burnTx?: Hex0x
  burnedAt?: string
  attestedAt?: string
  mintTx?: Hex0x
  mintedAt?: string
  recipient?: Hex0x
  eta?: { from: string; to: string; late: boolean }
  /** otto/mamoru#245: set while the bridge is past its deadline (a flag: it still counts and is still retried); cleared when it moves on. */
  stuckAt?: string
  stuckReason?: BridgeStuckReason
}

/**
 * otto/mamoru#245: why a bridge is stuck, a fixed code (never an amount or an address). 'not_sent': the burn has not
 * settled on Base; 'burn_unmatched': it landed without exactly this burn; 'no_attestation': Circle has not attested it;
 * 'mint_pending': a mint was sent and has no receipt yet; 'mint_reverted': the mint reverted (retried with backoff, or
 * past the retry cap); 'gas_ceiling': Monad gas above the mint ceiling; 'mint_budget': the relayer's daily mint budget is
 * used up; 'relayer_unfunded': the relayer lacks MON; 'mint_off': this operator sends no mints; 'monad_unreachable': Monad
 * cannot be read.
 */
export type BridgeStuckReason = 'not_sent' | 'burn_unmatched' | 'no_attestation' | 'mint_pending' | 'mint_reverted' | 'gas_ceiling' | 'mint_budget' | 'relayer_unfunded' | 'mint_off' | 'monad_unreachable'

/**
 * otto/mamoru#269: where the account's money is, on every chain it has a Safe on, plus what is on its way between them.
 * One source builds it (the operator of the home chain, which holds the bridge journal), so a burn is never counted twice
 * nor dropped: `totalUsdc` is always the sum of the chains' `totalUsdc` and the in-flight amounts, in USDC base units.
 * Gas (ETH, MON) is shown per chain and never part of any total.
 */
export type MoneyWhy = { code: string; since?: string }
export type MoneyChain = {
  chainId: number
  safe: Hex0x
  explorerUrl: string
  /**
   * `stale`: the chain could not be read now, so this is the last good value (never 0, never left out); `at` is when
   * it was read. `at: null`: it was never read, `totalUsdc` is then 0 only because nothing is known, and the map is not `complete`.
   */
  read: { block: number; at: string | null; stale: boolean }
  /** Every token outside a position, valued in USDC at the pool price shown for the chain (slot0, as funding does). `why`: the engine's last reason for leaving USDC idle, when known. `held`: as in FundingView.idle. */
  idle: { token: string; amount: string; decimals: number; valueUsdc: string; why?: MoneyWhy; held?: true }[]
  positions: (FundingView['positions'][number] & { chainId: number })[]
  gas: { symbol: 'ETH' | 'MON'; amount: string; reserveTarget?: string }
  /** The Safe holds more position NFTs than were read and no ids to read them by: positions may be missing, the map is not `complete`. */
  partial?: boolean
  totalUsdc: string
}
export type MoneyInFlight = {
  id: string
  /** 'cctp': a burn of this account's journal. 'bridge': an amount on its way with no per-transfer detail (the Ethereum to Base route). */
  kind: 'cctp' | 'bridge'
  from: number
  to: number
  recipient: Hex0x
  amountUsdc: string
  stage: 'sending' | 'burned' | 'attested' | 'minting' | 'minted' | 'failed'
  burnTx?: Hex0x
  burnedAt?: string
  attestedAt?: string
  mintTx?: Hex0x
  mintedAt?: string
  eta?: { from: string; to: string; late: boolean }
  feeUsdc: string
  finality: 'standard' | 'fast'
  /** A check that this burn is not already in a chain's read failed: it is counted here, and may also be inside a chain total. The map is not `complete`. */
  unsure?: boolean
  /** otto/mamoru#245: as BridgeProgress, set while the burn is past its deadline. */
  stuckAt?: string
  stuckReason?: BridgeStuckReason
}
export type MoneyMap = {
  totalUsdc: string
  /** false: a chain was never read, a chain read is `partial`, or an in-flight row is `unsure`; the app says so. */
  complete: boolean
  chains: MoneyChain[]
  inFlight: MoneyInFlight[]
}

// Live operator (sprint amendment 2026-09-26 21:40). The Worker authenticates the device session, then
// forwards the same route to the operator with this context in `x-mamoru-account` (base64url JSON)
// and `x-mamoru-sig` = hex HMAC-SHA256(OPERATOR_SECRET, `${method} ${path}\n${header}\n${body}`).
export type AccountContext = {
  accountKey: string
  chainId: number
  address: Hex0x          // counterfactual Safe, recomputed by the operator and compared
  owners: Hex0x[]
  saltNonce: string       // decimal
  passkey: { credentialId: string; x: Hex0x; y: Hex0x }
  /** otto/mamoru#251: the Safe's setup carries these sessions (the account's own Safe on a remote bucket's chain). */
  remote?: RemoteSpec
  /**
   * otto/mamoru#293 (spec 010): a new account created on V4 (setup mode): its Safe's setup enables the one V4 session of
   * this session key with InitV4 {capUsdc, generation 1}. The operator gives the key (POST one-auth-key) and recomputes
   * the address from it; creating the Safe is the owner's whole authorization. otto/mamoru#356: `remote`, the one remote
   * the session's key may register (null: none), is part of that session, so of the address; absent only for a key given
   * before #356 (a fallback-only session the operator never runs).
   */
  oneAuth?: { sessionKey: Hex0x; capUsdc: string; remote?: { domain: number; sessionKey: Hex0x } | null }
  /** otto/mamoru#512: the recovery file's address, set as guardian of the 7-day recovery module inside the Safe's setup. */
  guardian?: Hex0x
  /**
   * otto/mamoru#613 (spec 018 RC-01 to RC-03): the key of the passkey that approves this request, when it is not `passkey`,
   * which only derives the address and never changes. Set by the Worker, in this signed header, from the credential; a key
   * and nothing else: the operator derives its owner address and accepts it only if the Safe has that owner on chain.
   * Never stored. Ignored unless the account is in the /ops flag approve_any_passkey; to cancel a recovery, unless second_passkey_live is on.
   */
  approver?: { x: Hex0x; y: Hex0x }
  /**
   * otto/mamoru#667: on an activate prepare, the Worker's word that the /ops flag start_cost covers this account's
   * environment (the operator cannot tell it for a new account): the sign-up is paid from the first deposit. Here and not in
   * the body, which a Worker from before the flag forwards as the caller wrote it. Never stored. Absent: not charged.
   */
  startCost?: true
}

/**
 * otto/mamoru#251: what fixes the account's own Safe on the chain of a v6 remote bucket (Monad), besides the owner's keys:
 * the remote policy, the remote operator's session key, the validity and the cap its sessions are sized at (raw USDC).
 * `remoteSafe` (packages/account/remote) turns keys + spec into the setup and the address; the Base approval commits to it.
 */
export type RemoteSpec = {
  chainId: number; policyId: string; sessionKey: Hex0x; validAfter: number; validUntil: number; capUsdc: string
  // otto/mamoru#293: a V4 remote Safe (policyId one-auth-v4-remote) names its home account and the home's CCTP domain:
  // both are in its session's Init and its address. `capUsdc` is then the home's C. validAfter/validUntil are 0 (no end).
  home?: Hex0x; homeDomain?: number
}

// otto/mamoru#293 (spec 010, #295): the move of a running account to MamoruActionPolicyV4, for the "What's new" screen.
// `points`: 1-4 one-line reasons. `signatures`: owner signatures in all (2 when the account has a design-C Safe on Monad).
// `currentStep`: the next step still pending (0-based); advances only after the previous step's owner op is confirmed on
// chain (a submitted op does not move it), so a reload resumes.
// `steps[i].summary`: every line the owner signs in that step, plain language; `moveTo`: the full destination Safe when
// the step moves funds (the Monad step: the account's new V4 Safe there). Prepared and submitted through
// POST migrate-v4/prepare {step} and POST migrate-v4 {step, ...signature}. Absent: not offered.
//
// otto/mamoru#428 (spec 014): `policy: 'base-v8'` is the offer to leave Monad and move to the Base-only policy. Its steps
// are, in order: `monad-sell` (only a Safe whose engine cannot sell its WMON: the owner sale, POST monad-sell/prepare and
// monad-sell on the Monad account), `return-home` (the Monad Safe: revoke and send its USDC home, POST return-home/prepare
// and return-home on the Monad account) and `renew` (Base: the renewal that moves to v8, POST renew/prepare and renew).
// One passkey prompt per step. `done` marks a step already finished on chain; `currentStep` is the first one that is not.
// `waiting`: why the step cannot be prepared yet ('unwinding': Mamoru is still turning the Monad position into USDC;
// 'in-flight': its transaction is on its way). An account with no Safe on Monad has the `renew` step alone.
export type WhatsNew = {
  policy: 'one-auth-v4' | 'base-v8'
  points: string[]
  signatures: 1 | 2 | 3
  currentStep: number
  steps: { chain: 'base' | 'monad'; summary: string[]; moveTo?: string; kind?: 'monad-sell' | 'return-home' | 'renew'; done?: boolean; waiting?: 'unwinding' | 'in-flight' }[]
}

// otto/mamoru#428 (spec 014): what the Monad operator answers its Base peer about a design-C Safe leaving Monad (POST
// return-home/status {home}), read from the chain: the sessions SmartSession lists, the Safe's USDC and WMON (base units),
// open positions, and the step that comes next with the lines its prepare would show now.
export type ReturnHomeStatus = {
  next: 'monad-sell' | 'return-home' | 'unwinding' | 'in-flight' | 'done'
  sessions: number
  usdc: string
  wmon: string
  openPositions: number
  block: string
  /** `next` 'monad-sell': the sale's lines. */
  sell?: string[]
  /** The return home's lines for the Safe as read (after the sale, where one comes first: its amount is a minimum). */
  home: string[]
}

// One current and one monthly APY for the account (public, no session). Until positions earn
// fees: the plan's pools' APYs weighted by the policy bucket weights. `pool` = the plan's policyId.
// GET  /api/apy                                      -> ApyView
export type ApyView = {
  pool: string
  currentPct: number | null
  currentWindow: '1h' | '24h'
  currentSource: string
  monthlyPct: number | null
  monthlySource: string
  asOf: string
  /**
   * The plan's pools behind the blended figures above, each with its bucket weight (basis points, sums to
   * 10000) and its own current/monthly APY (null when that one pool has no data). Absent only for a response
   * from an app version before this field existed. otto/mamoru#132.
   */
  byPool?: { pool: string; weight: number; currentPct: number | null; monthlyPct: number | null }[]
}

// In-app feedback (otto/mamoru#72): one button, two paths. 'support' is answered in Mattermost, one thread per
// request; 'bug' and 'idea' land as a short line and wait for weekly triage. Works with or without a session.
// POST /api/feedback -> 200 FeedbackResponse | 400 | 429 FEEDBACK_RATE_LIMITED
export type FeedbackRequest = {
  kind: 'support' | 'bug' | 'idea'
  body: string
  contact?: string
  route: string          // the SPA path the form was opened from, e.g. '/'
  // Attaches the account key only when a session owning an account exists; otherwise this is a no-op. Off by default.
  attachAccount?: boolean
  // Honeypot: a field no person sees and no browser autofills. Any value in it answers success and stores nothing.
  leaveEmpty?: string
}
export type FeedbackResponse = { id: string; received: true }
