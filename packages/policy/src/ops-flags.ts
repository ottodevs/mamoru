/**
 * Runtime flags set from /ops (mamoru-astro) and stored in D1 (migrations/d1/0012_ops_flags.sql), read by the app
 * Worker (apps/mamoru-app/src/api/ops-flags.ts's readOpsFlags) and carried to the operator in the engine settings
 * payload (otto/mamoru#129). Replaces the env-var gating the yield ledger used before (operator MAMORU_SNAPSHOT /
 * MAMORU_YIELD_LEDGER, app Worker YIELD_LEDGER): flipping a flag no longer needs a redeploy or an operator restart.
 * Names here are shared between the app and the operator; add a flag by adding one entry.
 */
type OpsFlagDef = {
  label: string
  description: string
  /** Required, no default: honors an account/environment scope in the `accounts` column (true) or is global only (false). */
  scopable: boolean
  /** App flags carried on the session: the SessionView field set when the flag is on for the account. */
  sessionField?: 'depositFirst' | 'userReport' | 'kitchenSink' | 'stoppedInBand' | 'settingsMenu' | 'withdrawTiers' | 'vsBenchmarks' | 'accountSecurity' | 'recoveryKitCopy' | 'recoveryAlertBanner' | 'guardianRecovery' | 'strategies'
}

export const OPS_FLAGS = {
  yield_ledger: {
    scopable: false,
    label: 'Yield ledger',
    description: 'The app Worker cron pulls the operator snapshot into D1, and the operator runs the yield-ledger entry baseline (otto/mamoru#129).',
  },
  /**
   * otto/mamoru#633, default off, global (one row for both Workers that share the D1, never per account): the cron writes an account's
   * snapshot, day row, movements and cover in one D1 batch, and never over a newer block (api/yield-ledger.ts). Off, it is the writer that
   * was. It turns on once production and beta both have the code (a Worker without it writes the old way whatever this says), and one row
   * turns it off. Read once at the start of each pull, so one pull is all of one kind; a flag that cannot be read counts as off.
   */
  ledger_together: {
    scopable: false,
    label: 'Yield ledger: one account\'s value, flows and cover written together',
    description: 'The cron pull writes an account\'s snapshot, day row, movements and operator cover in one D1 batch, never over a newer block, so the net against idle USDC never lacks its cover for the minutes a pull takes (otto/mamoru#633). Turn on only when production and beta both run this code; off is the writer as it was.',
  },
  /**
   * Spec 007 (otto/mamoru#151) T7, default off. Gates anything v4-related that runs AFTER the operator has pulled
   * engine settings at least once: the renew row's offer to move a running v2/v3 account to conservadorLiveV4
   * (`Operator.v4Target`, read on every view). Accounts already on v4 keep their renewals and their usage signal
   * whatever the flag says (turning it off never strands one half-moved). It does NOT gate the one earlier, process-wide decision —
   * `apps/mamoru-operator/src/boot.ts`'s `resolveNamedPolicy`, which picks the policy an account named BEFORE any
   * settings pull exists — that one reads `MAMORU_ONCHAIN_POLICY_V4`/`MAMORU_ACTION_POLICY_ADDRESS`/`MAMORU_GAS_POLICY_ADDRESS` from the
   * environment instead, for exactly that timing reason (see its own doc comment).
   */
  onchain_action_policy_v4: {
    scopable: false,
    label: 'On-chain action policy (v4)',
    description: 'Offers running v2/v3 accounts the renewal that moves them to conservadorLiveV4 (otto/mamoru#151, T7). The deployed MamoruActionPolicy and MamoruGasPolicy addresses are operator settings, never hardcoded.',
  },
  /**
   * otto/mamoru#151, default off: offers running v2/v3/v4 accounts the renewal that moves them to conservadorLiveV5, the
   * policy version for MamoruActionPolicyV2 (increase through the policy, the guardian pause, the swap deadline under
   * the policy). Only where the operator has `MAMORU_ACTION_POLICY_V2_ADDRESS` (V2 deployed); while it is on it takes
   * precedence over `onchain_action_policy_v4` for v2/v3 accounts. Accounts already on v5 keep their renewals whatever it says.
   */
  onchain_action_policy_v5: {
    scopable: false,
    label: 'On-chain action policy (v5, MamoruActionPolicyV2)',
    description: 'Offers running v2/v3/v4 accounts the renewal that moves them to conservadorLiveV5 on MamoruActionPolicyV2 (otto/mamoru#151, #171). The V2 address is an operator setting, never hardcoded.',
  },
  /**
   * otto/mamoru#67, default off: a signed-in owner can open a second sleeve of the same account on Monad (chain 143)
   * and Home shows it next to the Base one. Honored on app.mamoru.lol and beta.mamoru.lol alike (prod and beta share this
   * D1 and its flags), never on any other host (apps/mamoru-app/src/api/sleeves.ts). Not scopable: on means every owner.
   */
  monad_sleeves: {
    scopable: false,
    label: 'Monad sleeves',
    description: 'Owners on app.mamoru.lol and beta.mamoru.lol can have a Monad (143) sleeve, deposit USDC there and see its WMON/USDC positions (otto/mamoru#67). On means every owner, prod and beta.',
  },
  /**
   * otto/mamoru#214, default off: offers running v2/v3/v4/v5 accounts on Base the renewal that moves them to
   * conservadorLiveV6 (stables 50 / Balance 35 / BTC exit-only, growth 15 % on the owner's Monad sleeve). Only where
   * the operator has `MAMORU_PAUSE_GATE_ADDRESS` as well; takes precedence over `onchain_action_policy_v5` while on.
   * The renewal itself provisions the owner's Safe on Monad (otto/mamoru#251); the Worker shows that Safe as a sleeve only
   * while `monad_sleeves` is on, so turn both on together.
   */
  multichain_v6: {
    scopable: true,
    label: 'Multichain (v6: Base + Monad growth)',
    description: 'Offers running Base accounts the renewal that moves them to conservadorLiveV6: growth 15 % on the owner\'s Monad sleeve, bridge-out behind MamoruPauseGate (otto/mamoru#214). The renewal provisions the owner\'s Monad Safe; turn on monad_sleeves with it so the app shows it. Scopable to accounts.',
  },
  /**
   * otto/mamoru#231, default off, scoped like multichain_v6: a Start of an account in scope activates it directly on
   * conservadorLiveV6 (Base + its own Safe on Monad, one approval) instead of the operator's default policy. Only where
   * the operator offers v6 at all (MAMORU_PAUSE_GATE_ADDRESS, V3 pinned, a Monad peer). Not for everyone until the one
   * approval fits its gas (#259), the two-chain e2e reaches the Monad LP (#272) and the return leg exists (#278).
   */
  multichain_v6_new: {
    scopable: true,
    label: 'Multichain for new accounts (v6 on Start)',
    description: 'A Start activates the account directly on conservadorLiveV6 (Base + its own Safe on Monad, growth 15 %) instead of the default policy (otto/mamoru#231). Scope it to test accounts until #259, #272 and #278 are done.',
  },
  /**
   * otto/mamoru#293 (spec 010 A1, one authorization), default off, scoped like multichain_v6: an account in scope on a
   * v2-v6 policy is offered the move to MamoruActionPolicyV4 (the "What's new" screen: one owner Safe transaction on Base,
   * a second on Monad for a design-C remote Safe), and its renewals stop once it runs on V4. A1 has no registry, no admin
   * and no guardian: which pools and vaults V4 allows is fixed in code and in the immutable MamoruV4Table, deployed as T8
   * (otto/mamoru#348). Honoured only where the chain's registry file pins all four of MamoruActionPolicyV4,
   * MamoruGasPolicyV2, MamoruMigrationCheck and MamoruV4Table: with any of them unset the operator offers nobody V4,
   * whatever the flag says. Accounts already on V4 stay on it. Keep it scoped to a list of accounts, never everyone,
   * until per-account non-exportable session keys (spec 009 KEY-01) are done.
   */
  one_auth_v4: {
    scopable: true,
    label: 'One authorization (V4)',
    description: 'Offers accounts in scope the move to MamoruActionPolicyV4 (spec 010 A1, otto/mamoru#293): the owner signs once and has no more renewals; pools and vaults are fixed in code and in the immutable T8 contracts, with no registry and no admin. Inert until the four V4 contracts are pinned. Scope it to a list of accounts until KEY-01 (per-account session keys) is done.',
  },
  /**
   * otto/mamoru#210, default off: offers running Base accounts (v2-v6) the renewal that moves them to conservadorLiveV7: v6
   * with the Stable 50 % supplied to ERC-4626 vaults (Morpho gtUSDCp, then Aave waBasUSDC) on MamoruActionPolicyV3's
   * vault family. Scopable to accounts like `multichain_v6`; only where v6's contracts are configured. Takes precedence
   * over `multichain_v6` for an account in both scopes. Not in any default offer.
   */
  vaults_v7: {
    scopable: true,
    label: 'Stable in lending vaults (v7)',
    description: 'Offers running Base accounts the renewal that moves them to conservadorLiveV7: Stable 50 % in Morpho gtUSDCp / Aave waBasUSDC on MamoruActionPolicyV3, USDC/USDT exit only (otto/mamoru#210). Scopable to accounts.',
  },
  /**
   * otto/mamoru#428 (spec 014), default off: no new capital to Monad. In scope, a Start activates conservadorLiveV8 (v7
   * without the Monad bucket, its 15 % on USDC/cbBTC), and every earlier Base account (v2-v7) is offered the renewal that
   * moves it there, ahead of everything else (for a Monad account, step 0 of leaving Monad). Scopable to accounts.
   */
  base_v8: {
    scopable: true,
    label: 'Base only, no Monad (v8)',
    description: 'Starts on conservadorLiveV8 and offers every v2-v7 account the move to it: v7 without the Monad bucket, 15 % USDC/cbBTC, no bridge to Monad (otto/mamoru#428). Scopable to accounts.',
  },
  /**
   * otto/mamoru#210, default off: for a v7 account in scope, the engine winds down its old USDC/USDT positions (the
   * exit-only `stables-lp` bucket) in full; out of scope they are held as they are. Ot has not decided between an
   * automatic and an opt-in migration: until then it is opt-in, per account.
   */
  stables_lp_exit: {
    scopable: true,
    label: 'v7: wind down USDC/USDT (opt-in)',
    description: 'For v7 accounts in scope, the engine exits the old USDC/USDT positions in full and the USDC goes to the lending vaults; out of scope they stay as they are (otto/mamoru#210). Scopable to accounts.',
  },
  /**
   * otto/mamoru#371, default off: Mamoru keeps 10 % of the yield collected from 5 Nov 2026 on, paid to the operator's
   * relayer in the owner's next withdrawal, on its own line of the summary the owner signs (the engine cannot pay anyone
   * but the account). Scopable to accounts.
   */
  yield_fee: {
    scopable: true,
    label: 'Yield fee (10 % at withdrawal)',
    description: 'Withdrawals of accounts in scope pay Mamoru 10 % of the yield collected since 5 Nov 2026, to the relayer, shown in the approval (otto/mamoru#371). Scopable to accounts.',
  },
  /**
   * otto/mamoru#495, default off: a new account must prove a second method (recovery file or own wallet) before it is
   * created, with owners [passkey signer, backup], so no deposit address is ever answered for a one-owner Safe. Scopable
   * by environment, not by account (there is no account yet): scope `beta` turns it on for beta.mamoru.lol alone, `prod`
   * for app.mamoru.lol, `*` for both. Existing accounts are not affected. Keep it off until the onboarding screen ships.
   */
  second_method_required: {
    scopable: true,
    label: 'Second method required at sign-up',
    description: 'New accounts must add a recovery file or their own wallet before they get a deposit address; the Safe is created with both owners (otto/mamoru#495). Scope by environment: beta, prod or * (both). Turn on only once the onboarding screen is live.',
  },
  /**
   * otto/mamoru#461, default off: on Base, the engine of an account in scope reads its position history from each
   * position's mint block instead of the account's activation, and keeps the history cursor near the safe block while
   * it has no position to read. Same events and decisions; far fewer log and block reads when positions change.
   */
  engine_history_lean: {
    scopable: true,
    label: 'Engine: lean position-history reads (Base)',
    description: 'For Base accounts in scope, the engine reads a new position\'s history from its mint block and keeps its history cursor current while idle; same decisions, fewer RPC reads (otto/mamoru#461). Scopable to accounts.',
  },
  /**
   * otto/mamoru#521, default off, app only (the operator ignores it): a signed-in account with nothing in it (never
   * funded, or fully withdrawn) opens on a deposit-first Portfolio instead of a dashboard of zeros. Scopable to accounts
   * (key or Safe address), so it can be reviewed on beta accounts first. Funds in flight never show it.
   */
  deposit_first_empty: {
    scopable: true,
    sessionField: 'depositFirst',
    label: 'Deposit-first screen for empty accounts',
    description: 'A signed-in account with no money (never funded or fully withdrawn, nothing in flight) opens Portfolio on the Add capital card instead of a dashboard of zeros; Positions and History point to it (otto/mamoru#521). Scopable to accounts.',
  },
  /**
   * otto/mamoru#475, default off, app only (the operator ignores it): the REPORT action in Portfolio and its period
   * dialog, and the PDF it downloads (GET /api/accounts/:key/report, otto/mamoru#476). Scopable to accounts (key or
   * Safe address); off, the report route answers 404.
   */
  user_report: {
    scopable: true,
    sessionField: 'userReport',
    label: 'Account report (PDF)',
    description: 'REPORT next to Add capital in Portfolio: pick a period (7 days, 30 days, since start, custom) and download a one-page PDF of the account (otto/mamoru#475, #476). Scopable to accounts.',
  },
  /**
   * otto/mamoru#544, default off, app only (the operator ignores it): /kitchen, the component catalogue: every UI component
   * with its variants and states, drawn from fixture data (never the account's own). Scopable to accounts (key or Safe
   * address); off, the route answers as an unknown page and its code is never fetched. Beta only by owner decision: the production Worker answers 404 and its build ships no catalogue.
   */
  kitchen_sink: {
    scopable: true,
    sessionField: 'kitchenSink',
    label: 'Component catalogue (/kitchen)',
    description: 'Opens /kitchen for the covered accounts, on beta only (never on production, whatever the scope): every component, variant and state of the app on one page, with fixture data only (otto/mamoru#544). Scopable to accounts.',
  },
  /**
   * otto/mamoru#516, default off, app only (the operator ignores it): a stopped account (Stop sent, or Mamoru's
   * permissions removed outside the app) shows in the NEEDS YOUR SIGNATURE band with its restart, instead of a note in
   * the frame. Same text, same restart. Scopable to accounts (key or Safe address).
   */
  stopped_in_signature_band: {
    scopable: true,
    sessionField: 'stoppedInBand',
    label: 'Stopped account in the signature band',
    description: 'A stopped account (Stop sent, or permissions removed outside the app) shows "Mamoru is stopped" in the NEEDS YOUR SIGNATURE band with its restart, on every tab, instead of a note next to the restart (otto/mamoru#516). Scopable to accounts.',
  },
  /**
   * otto/mamoru#519, default off, app only (the operator ignores it): the Portfolio's "vs. idle" pill becomes a select:
   * vs. idle USDC (as today), vs. idle ETH, vs. idle BTC and vs. mix (the tokens deposited, held as they came), from
   * Mamoru's own daily price store (D1 price_daily, refreshed by the app Worker's cron only while this flag is on for
   * anyone). Scopable to accounts (key or Safe address); off, the top row is exactly today's.
   */
  vs_benchmarks: {
    scopable: true,
    sessionField: 'vsBenchmarks',
    label: 'Portfolio: vs. idle ETH / BTC / mix',
    description: 'The "vs. idle" pill in Portfolio becomes a select: vs. idle USDC, vs. idle ETH, vs. idle BTC, vs. mix; chart and figure follow it. Prices from Mamoru\'s daily price store (otto/mamoru#519). Scopable to accounts.',
  },
  /**
   * otto/mamoru#531, default off, app only (the operator ignores it): tell production from beta at sign-in. On
   * app.mamoru.lol the sign-in card links to beta; on beta the passkey is named `Mamoru beta 0x1234…abcd`; on both hosts
   * the top bar shows the signed-in account's short address and its environment. Scoped by environment, not by account
   * (the sign-in card has no account yet): `prod`, `beta` or `*` (both).
   */
  signin_env_hint: {
    scopable: true,
    label: 'Sign-in: tell production from beta',
    description: 'Production sign-in links to beta; beta passkeys are named "Mamoru beta 0x…"; the top bar shows the account and its environment (otto/mamoru#531). Scope by environment: beta, prod or * (both).',
  },
  /**
   * otto/mamoru#545, default off, app only (the operator ignores it): the nav's LOG OUT becomes SETTINGS, a card with Log
   * out, Lock (the app hides the account on this device until the account's passkey signs in again), Language, Theme and
   * Version. Off, the nav keeps LOG OUT exactly as before. Scopable to accounts (key or Safe address).
   */
  settings_menu: {
    scopable: true,
    sessionField: 'settingsMenu',
    label: 'Settings menu (Log out, Lock, Language, Theme, Version)',
    description: 'The nav shows SETTINGS in place of LOG OUT: Log out, Lock with passkey unlock, Language, Theme and Version in one card (otto/mamoru#545). Scopable to accounts.',
  },
  /**
   * otto/mamoru#502, default off: on the operator, the engine of an account in scope reviews on events. Each period it
   * reads only the current tick of its pools, from one slot0 Multicall3 shared by every engine of the chain; the full
   * review (its own trusted observation, then decide and act) runs only when the chain tail saw a log naming the Safe,
   * a pool's tick left the band of the last full review, an operation is open, or the last full review is 1 h old.
   * Without the chain tail watching the Safe, every review is full, as before. Scopable to accounts.
   */
  review_event_driven: {
    scopable: true,
    label: 'Engine: event-driven reviews',
    description: 'For accounts in scope, the engine reads only its pools\' current tick each period (one shared Multicall3) and runs the full review only after a chain-tail event naming the Safe, a tick out of band, an open operation, or 1 h; never acts without a full observation (otto/mamoru#502). Needs the chain tail. Scopable to accounts.',
  },
  /**
   * otto/mamoru#497, default off: the recovery file (guardian of the recovery module, otto/mamoru#512) may start a
   * recovery that makes a new passkey the owner after the module's wait, through Mamoru's relay, and the app shows a pending recovery
   * on the account with its countdown and the live passkey's cancel. Off until the alerts are on (otto/mamoru#512).
   * Scopable to accounts (key or Safe address). The operator finalizes only recoveries it relayed.
   */
  guardian_recovery: {
    scopable: true,
    sessionField: 'guardianRecovery',
    label: 'Recovery with the recovery file — DO NOT ENABLE yet',
    description: 'Accounts in scope can start a recovery with their recovery file: a new passkey becomes the owner after the wait of the account\'s recovery module unless the current passkey cancels (otto/mamoru#497). Not to be turned on until the checklist on otto/mamoru#497 is closed: owner actions signed by the recovered passkey, the lost passkey and its sessions revoked on finalize, and the pending-recovery alert with its cancel in the app. Scopable to accounts.',
  },
  /**
   * otto/mamoru#613 (spec 018 RC-50, RC-26), default off, for everyone or no one: what an account's second passkey may do
   * before any other approval. In the operator, any passkey the Safe has as an owner on chain cancels a recovery that
   * waits, whatever `approve_any_passkey` says; off, only the passkey the account was created with cancels, as before. In the
   * app (T2), any passkey that is an owner of the home signs in, sign-in reads the home's owners for an account whose signers
   * changed (otto/mamoru#660: every other one signs in as with the flag off), and a signer that is gone ends the account's sessions. It goes on once, after the first audit of spec 018, and stays on: off
   * again, a creation passkey that was removed would sign in, and the owner's other one would not. In an emergency it still
   * goes off: a lock-out ends when it is on again, a theft does not. So nothing refuses it, and the text says whom it locks.
   */
  second_passkey_live: {
    scopable: false,
    label: 'Second passkey live',
    description: 'Any passkey that is an owner of the Safe signs in and can cancel a waiting recovery, not only the one the account was created with; a removed one no longer signs in (removed outside Mamoru, once more at most while the chain can be read), and removing a signer signs every other device out (otto/mamoru#613). Once on, it stays on: OFF AGAIN, AN ACCOUNT THAT LIVES ON ITS SECOND PASSKEY (the first one lost) CAN NEITHER SIGN IN NOR APPROVE, not even a withdrawal or a stop, until this is on again, and a removed first passkey would sign in. In an emergency, turning it off is still the right move: a lock-out ends when it is on again, a theft does not. The accounts with a second passkey (read only): SELECT account_key, MAX(verified_at) AS last_sign_in FROM second_passkeys GROUP BY account_key. NOT SCOPABLE: on, it reaches every account at once, beta and production; there is no trial with a few. Before turning it on, after the first audit of spec 018: migrations 0055 and 0056 applied (until then the app reads it as off); three independent RPC providers for Base, each from a different company (two must agree for an account whose signers changed to sign in, so with two, one that fails stops those sign-ins and every choice of a strategy; every other account signs in without waiting for them, otto/mamoru#660), and two or more for Monad and Ethereum (with fewer, no second passkey counts there); and no passkey named twice in D1 (the query is in migration 0056).',
  },
  /**
   * otto/mamoru#613 (spec 018 T1, T2), default off, operator and app: an account in scope approves with any passkey its Safe
   * has as an owner on chain (a second passkey, one a recovery installed), not only with the one it was created with. The app
   * asks for those passkeys and counts them as signers, only with `second_passkey_live` on too. Off, the operator ignores the
   * approving key it is sent and only the creation passkey approves, as before. The cancel of a recovery is not behind this
   * one but behind `second_passkey_live`. Scopable to accounts (key or Safe address). An account whose Safe no longer has
   * the passkey it was created with is in scope whatever this says (the app adds it to the scope the operators read): nobody
   * else can approve for it. One that still has it as an owner may have lost it, and then lives on its second passkey: off, or
   * out of the scope, it cannot approve until it is back. Nothing refuses that, because a stop must always work; the text
   * says it.
   */
  approve_any_passkey: {
    scopable: true,
    label: 'Approve with any passkey of the account',
    description: 'Accounts in scope can approve with a second passkey or with the one a recovery installed (otto/mamoru#613). The operator derives the owner from the key and accepts it only if the Safe has that owner on chain. The app names the passkey that signs only with second_passkey_live on: turn that one on first (spec 018 T2). An account whose Safe no longer has its first passkey (a recovery replaced it) keeps approving with its other ones when this is off or its scope leaves it out: nobody could approve for it otherwise. OFF, OR OUT OF ITS SCOPE, AN ACCOUNT THAT LIVES ON ITS SECOND PASSKEY (the first one lost, but still an owner) CANNOT APPROVE, not even a withdrawal or a stop, until it is back in. In an emergency, turning it off is still the right move: a lock-out ends when it is on again, a theft does not. The accounts with a second passkey (read only): SELECT account_key, MAX(verified_at) AS last_sign_in FROM second_passkeys GROUP BY account_key. Scopable to accounts.',
  },
  /**
   * otto/mamoru#520, default off, app only (the operator ignores it): a visitor without an account sees the four tabs, SIGN
   * IN and OPEN ACCOUNT, and can ask for the example account (10,000 USDC at Mamoru's real rates, from Stats) on every tab,
   * always under its fixed notice; never by default. Scoped by environment like signin_env_hint (there is no account):
   * `prod`, `beta` or `*` (both). Off, the signed-out app is what it was.
   */
  visitor_example: {
    scopable: true,
    label: 'Visitor: four tabs and the example account on request',
    description: 'Without an account: the four tabs, SIGN IN and OPEN ACCOUNT, and "See an example account" (10,000 USDC at Mamoru\'s real rates) behind a fixed notice, only when asked (otto/mamoru#520). Scope by environment: beta, prod or * (both).',
  },
  /**
   * otto/mamoru#202, default off, app only (the operator honours the request's `tier` whatever the flag says; it only
   * narrows a plan, and the app Worker drops `tier` unless this flag covers the account on Base): Withdraw offers Max from
   * savings (the Safe's USDC and its vaults, no unwind) and Max from everything (today's Max), sends the path with the
   * prepare, and shows the withdrawal's steps in the notice area while it settles and in its History row after. Off:
   * today's Withdraw screen. Scopable to accounts (key or Safe address).
   */
  withdraw_tiers: {
    scopable: true,
    sessionField: 'withdrawTiers',
    label: 'Withdraw: Max from savings / Max from everything',
    description: 'Withdraw shows two Max options (savings only, instant; everything, unwinds positions), and the withdrawal\'s steps in the notice area and in History (otto/mamoru#202). Same one signature. Scopable to accounts.',
  },
  /**
   * otto/mamoru#493, default off, app only (the operator ignores it): the account's security level (at risk, basic,
   * protected, fortified) from what its Safe on Base holds (owners, the recovery file) and whether its recovery kit
   * was saved. At risk and basic show a notice in the frame that opens the security panel (level, checklist, an action per
   * missing item: add a wallet or a second passkey as signer, save the recovery kit, cancel a recovery that waits);
   * Settings gets a Security entry to the same panel. Off, the app is what it was. Scopable to accounts (key or Safe address).
   */
  account_security: {
    scopable: true,
    sessionField: 'accountSecurity',
    label: 'Account security level and panel',
    description: 'Shows how secure and recoverable the account is (at risk, basic, protected, fortified), a notice while it is at risk or basic, and a panel to add a signer (own wallet or second passkey) or save the recovery kit; Settings gets Security (otto/mamoru#493). Scopable to accounts.',
  },
  /**
   * otto/mamoru#490, default off, app only (the operator ignores it): the texts about the recovery kit say what it is (the
   * account address, its chains and how to find the account again) and what it is not (it cannot sign and cannot restore
   * access without the passkey, a wallet or the recovery file): onboarding, sign-in, the kit band on Home, How Mamoru works
   * and the security panel. Off, the old texts. Scopable like signin_env_hint where there is no account yet (onboarding,
   * sign-in: scope by environment, beta, prod or *); once signed in only the account scope (key or Safe address) or no
   * scope at all decides, an environment scope never turns it on for a signed-in account.
   */
  recovery_kit_copy: {
    scopable: true,
    sessionField: 'recoveryKitCopy',
    label: 'Recovery kit texts: what it is and what it is not',
    description: 'Onboarding, sign-in, Home, How Mamoru works and the security panel say the recovery kit holds the account address, chains and how to find the account again, and that it cannot sign or restore access (otto/mamoru#490). Scope by environment (beta, prod, *) for the screens before an account; once signed in only an account key or Safe address (or no scope) decides.',
  },
  /**
   * otto/mamoru#512, default off, app only: Home shows a note for each recovery request pending on the owner's Safes (seen
   * by the operators' watch, relayed by Mamoru or started on chain with the recovery file), with the passkey's cancel on
   * the Base Safe. Independent of guardian_recovery (which lets an account start a recovery): the warning can be on for
   * everyone while starting stays off. The watch and its ops alert run whatever this flag says. Scopable to accounts.
   */
  recovery_alert_banner: {
    scopable: true,
    sessionField: 'recoveryAlertBanner',
    label: 'Home: warning for a pending recovery of the account',
    description: 'Home shows a note for each recovery request pending on the owner\'s Safes ("A recovery was started for this account on …; it completes on …. If it was not you, cancel it."), with the passkey cancel on Base (otto/mamoru#512). The detection and the ops alert run without it. Scopable to accounts.',
  },
  /**
   * otto/mamoru#615, default off, app and operator: an account in scope can take the team's Safe (MAMORU_TEAM_SAFE) as a guardian,
   * beside its recovery file or alone. Only where guardian_recovery and recovery_alert_banner cover the account too, and only
   * while that Safe is as it should be on every network. Off, nobody can add it, and nothing changes for who has it: it stays a
   * guardian on chain, the file beside it still recovers and the owner can remove it. Scopable to accounts (key or Safe address).
   */
  team_guardian: {
    scopable: true,
    label: 'The team as a guardian: DO NOT ENABLE yet',
    description: 'Accounts in scope can add the Mamoru Team, a Safe of the team, as a guardian (otto/mamoru#615). Either guardian alone can start a recovery, so the two people of the team together can start one of any account that took it; its owner has the whole wait to cancel. Off, team_safe_trial offers nothing either. Needs guardian_recovery and recovery_alert_banner for the account, and MAMORU_TEAM_SAFE, the same in the app and in every operator. Off, nobody can add it; who has it keeps it until they remove it. Not to be turned on until how the team checks who asks for a recovery is written. Scopable to accounts.',
  },
  /**
   * otto/mamoru#617 (spec 019 ST-16), default off: an owner can choose the strategy of the account with their passkey. The app
   * asks it; the operator only before it prepares the signature of `70 / 30` (otto/mamoru#618). It gates the screens and new choices, never what an account runs: a choice already made
   * stays in force with the flag off. Scopable to accounts (key or Safe address); an environment in the scope turns it on
   * for nobody.
   */
  strategies: {
    scopable: true,
    label: 'Strategies: the owner chooses',
    description: 'The owner can choose the strategy of the account (100% vault, or 70 / 30) with their passkey, or keep the pools (otto/mamoru#617). The app shows it only where account_security is on too. Off, nobody can make a new choice; accounts that already chose keep their strategy. Scopable to accounts.',
    sessionField: 'strategies',
  },
  /**
   * otto/mamoru#615, default off: the accounts that try the team's Safe which one signer created (MAMORU_TEAM_SAFE_BETA). That
   * signer's key alone can recover an account that takes it, for good, so it is for accounts named one by one
   * (NAMED_ACCOUNT_FLAGS), of beta, and never for whoever signs up there.
   */
  team_safe_trial: {
    scopable: true,
    label: 'Mamoru Team: accounts that try the Safe of one signer',
    description: 'The accounts of beta named here, by key or Safe address, are offered the Mamoru Team whose Safe was created by one signer: that one key can start a recovery of them, for good (otto/mamoru#615). Only accounts of the team. Needs team_guardian for the account too. Only the accounts its newest change names: everybody or an environment in the list adds nobody, and with no account in it this is off.',
  },
  /**
   * otto/mamoru#553 (spec 023 SP-02), default off: the accounts that may run the automatic stop. The engine setting `stop` says which
   * one; without this it does nothing, in any environment. Read by the operator. It moves money both ways, so it is for accounts named one
   * by one (NAMED_ACCOUNT_FLAGS), and no list is no decision (KEPT_LIST_FLAGS).
   */
  automatic_stop: {
    scopable: true,
    label: 'Automatic stop: accounts that run it',
    description: 'The accounts named here, by key or Safe address, run the automatic stop of the engine setting `stop` (otto/mamoru#553); every other account ignores it. Adding one sells at the next review what its pools hold over the limit. Taking one out, or turning this off, buys back into the pools at the current price and forgets its high. Only accounts named one by one: everybody or an environment adds nobody, and a change that is on and names no account, or whose list cannot be read, keeps the list before it. To take everyone out, turn it off.',
  },
} as const satisfies Record<string, OpsFlagDef>

export type OpsFlagName = keyof typeof OPS_FLAGS

/**
 * Flags that honor an account (or environment) scope in the `accounts` column; every other flag ignores it. Derived from
 * each definition's `scopable`, so a new flag decides it once, in its entry above. A flag left out would turn global as
 * soon as any row enabled it.
 */
export const SCOPABLE_FLAGS: readonly OpsFlagName[] = (Object.keys(OPS_FLAGS) as OpsFlagName[]).filter((f) => OPS_FLAGS[f].scopable)

/**
 * otto/mamoru#493 (agent test round 1, 7 Dec): account-scoped flags where `beta` in the scope covers every beta
 * account, not only the accounts listed by key or Safe. Only the recovery screens and routes: a flag that moves funds
 * never widens this way. `beta` only, in the Worker (accounts.env) and the operator (the settings pull's beta accounts)
 * alike; production stays listed by account.
 */
export const ENV_SCOPED_ACCOUNT_FLAGS: readonly OpsFlagName[] = ['account_security', 'recovery_alert_banner', 'recovery_kit_copy', 'guardian_recovery', 'team_guardian']

/**
 * otto/mamoru#615: flags that cover the accounts their newest change names one by one, and nobody else: everybody or an environment in
 * the same list adds nobody. A change that names no account is off, and so is one that leaves the scope out, which for other flags
 * keeps the one before.
 */
export const NAMED_ACCOUNT_FLAGS: readonly OpsFlagName[] = ['team_safe_trial', 'automatic_stop']

/**
 * otto/mamoru#649: of those, the flags whose off moves money. Only a change to off takes everyone out, and the operators are told
 * so with an empty list. A change that is on and names no account keeps the list before it, and a list that was not read is not
 * sent: the operator then does not know, which is not off.
 */
export const KEPT_LIST_FLAGS: readonly OpsFlagName[] = ['automatic_stop']

/** Session fields (SessionView) the app carries for account-scoped app flags: flag name -> field. Derived from `sessionField`. */
export const SESSION_FLAG_FIELDS = Object.fromEntries(
  (Object.keys(OPS_FLAGS) as OpsFlagName[]).flatMap((f) => {
    const d: OpsFlagDef = OPS_FLAGS[f]
    return d.sessionField ? [[f, d.sessionField]] : []
  }),
) as Record<string, NonNullable<OpsFlagDef['sessionField']>>

/** Every flag off: the value of `readOpsFlags` / the engine settings `flags` with no rows. For defaults and tests. */
export const allFlagsOff = (): Record<OpsFlagName, boolean> => Object.fromEntries(Object.keys(OPS_FLAGS).map((f) => [f, false])) as Record<OpsFlagName, boolean>
