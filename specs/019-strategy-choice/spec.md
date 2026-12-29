# 019: An owner chooses the strategy of the account

Ticket: otto/mamoru#617. Related: #552 (volatile exposure, live and never activated), #618 (policy v9 for `70 / 30`),
#598 and spec 017 (one approval on every chain), spec 018 (which passkeys can approve), spec 014 (Monad money home).
Status: r7, 29 Dec 2026. r7 only adds the proposal for new accounts (ST-18 to ST-23, T8), not approved. r5 changed only the screens (ST-10 to ST-13) and split T5, after the owner approved the design. r6
adds the owner's rule of 27 Dec, two ways back in before any choice (ST-17), and what building T1 to T3 settled (ST-04,
ST-05, ST-08). Waits for the three owner decisions at the end.

## Decision (both partners, 23 Dec 2026)

- Two strategies in this release: **`100% vault`** (all the USDC lent in the Stable vaults) and **`70 / 30`** (70 % in
  the vaults, 30 % cbBTC held on the Safe). No slider, no other percentages. More strategies come later.
- **Nothing moves until the owner chooses.** Leaving the screens, not opening the app or tapping `Keep my pools` leaves
  the account as it is.
- **No automatic rebalancing.** If bitcoin rises and the mix becomes 60 / 40, the engine does nothing.
- The choice stays open: the owner can change it from Positions.

**One sentence:** the owner picks a strategy with one passkey approval, and the engine holds the account to it until the
owner picks another.

## State in code (origin/main `418d40a2`)

- `exposure: { volatileBps: 0 }` empties the pool buckets of a policy that has a Stable bucket with vaults (v7, v8),
  sells the volatile tokens and puts the USDC in the vault, inside the sessions already signed
  (`packages/decide/src/exposure.test.ts`). No signature is needed.
- That setting exists per environment, or for the accounts of one canary. Only the newest version for everybody and one
  canary newer than it are in force (`activeVersions`, `apps/mamoru-app/src/api/engine-settings.ts`). A choice stored as
  a canary would be undone by the next settings version, and the engine would buy back into the pools.
- `account_cap_overrides` is the pattern for a value per account: append-only, the newest row wins, one environment,
  carried in the signed settings payload (`accountCaps`). Three things in it are safe for a cap and wrong for a strategy:
  a missing table reads as an empty list, an account that disappears loses its value, and the value spreads to the other
  Safes of the owner (ST-04, ST-05).
- `forAccount` (`apps/mamoru-operator/src/engine-settings.ts`) has two early returns, the local file and the code
  defaults, that carry no share (ST-07).
- `70 / 30` cannot run today: weights are part of the signed policy and no bucket holds a token. It needs #618.
- `weightTargets` scales the pool buckets of a policy and nothing else. The remote Monad bucket of v7 keeps its 15 % at
  share 0 (new entries on Monad are paused, by a setting), and a bucket without a pool, like the one #618 adds, would
  keep its weight too. v8 has no remote bucket.

## Requirements

### The choice

- **ST-01** The strategy of an account is `vault`, or `policy` with the id of a policy. `vault` puts every bucket other
  than Stable at 0, remote ones included, gives their weight to Stable and sells the held token of spec 020. `policy` runs that signed
  policy, lowered only by a setting (ST-07). No row means the policy the account runs today.
- **ST-02** A choice is offered and accepted only for an account whose policy has a Stable bucket with vaults (v7, v8 and
  the version of #618). `policy` is accepted only for the version of #618, which is what `70 / 30` means: with an
  assertion when the account already runs it, with the signed policy transaction when it does not. For `70 / 30`, an account
  with money on another chain brings it home first (spec 020 HB-03). The strategy already in force is refused. A stopped account has none; started
  again, `vault` is in force as before, and `70 / 30` needs its policy signed again (spec 020 HB-16).
  Any other account does not see the notice.
- **ST-03** A choice needs proof from a signer that can approve for the account (the set spec 018 defines): a passkey
  assertion over a challenge bound to the account, the environment, the strategy and the policy id, or the signed
  policy transaction of the first `70 / 30`, checked by the Worker like any owner operation. Each proof makes
  one choice: a challenge is consumed on use, and a signed transaction is unique in the table by the hash it signs. The same transaction sent again by its
  account goes to the operator, which sends it once, and adds no row. One prepared before a later choice, or before another transaction of the Safe, is refused as expired.
  If its row cannot be written although the transaction may have left, the Worker raises an alert and tries for some twenty seconds more. If that fails too, the account
  keeps the strategy it had and buys no bitcoin, the app shows that one, and its owner chooses again. The app shows the strategy the Worker answers, never the one just signed.
  A signed-in session alone never changes a strategy (constitution VIII).
- **ST-04** Choices are kept in an append-only table: account, environment, strategy, policy id, time and proof. The
  row is written when the owner approves, so the newest approval wins: a signed transaction whose answer came after a later choice adds none. It covers the Safe it was approved for, in that
  environment, and no other Safe of the owner. A Monad sleeve of an account on `vault` or `70 / 30` buys nothing
  (ST-06) and does not count in ST-08; what it already holds comes home by the return the engine already has
  (otto/mamoru#278), and until then Positions shows it as outside the strategy. An account moved to the other environment
  keeps its row and does not run it: it buys nothing until its owner chooses again there.

### The engine

- **ST-05** The settings payload carries the newest row of each account in a field of its own. If the Worker cannot read
  the table it fails the request; it never serves an empty list in its place. The operator keeps the row it has for an
  account until a payload brings one approved later, so a missing field, a missing account or an older row changes
  nothing. The rest of that payload still applies, because a brake has to arrive. A new row is a change: it is written
  to the last-known-good file and announced. That file always holds every row the operator runs, the kept ones
  included, and an operator with no settings URL runs the rows on its disk. An entry the operator cannot read leaves a
  held `vault` as it is and any other account buying nothing, and no older entry replaces it; the other entries still
  apply. A body refused for its settings brings no choice either, until the settings are fixed: that refusal pages ops.
- **ST-06** When the operator does not know what an account chose, that account **buys nothing**: no vault redeem to fund
  an entry, no swap out of USDC, no mint, no increase, no bridge out, and no re-range started. It sells nothing because
  of this either. Exits, withdrawals and stops run as always. It is unknown when no list was ever accepted, and when the
  row names a policy the account does not run yet. This holds on every result ST-07 names.
- **ST-07** The strategy is applied last, on every result `forAccount` can return: D1, last-known-good, the local file
  and the code defaults. No setting can raise an account above its strategy; any of them can lower it. For the
  bitcoin of `70 / 30`, a setting stops buys and never sells (spec 020 HB-06).
- **ST-08** The operator reports per account the row it runs, whether it comes from a kept list, and whether the move is
  finished. `vault` is finished when no pool position worth its exit is left outside `stables-lp`, no volatile token is
  above the dust floor the engine already uses and no USDC the engine would lend waits outside the vault. USDC over the
  account's cap and harvested USDC under its own floor stay outside on purpose and do not count; USDC a full vault cannot
  take does. With anything unread, another chain of the account included, it is not finished. `70 / 30` is finished as
  spec 020 HB-19 says. Finished stays finished until the next choice. A USDC/USDT position is left as it is and shown in
  Positions.
- **ST-09** On `100% vault` and on `70 / 30`, a price move alone never makes the engine trade. What a deposit or a
  withdrawal does is defined in spec 020, which trades only the amount that arrives or leaves, never the holdings to restore
  the mix. A buy that waited for room in the cap, for gas or for a price gate is still that deposit or choice, not a price move.

### The app

- **ST-10** The notice shows once per account on Portfolio, in the place and colour of `SignBanner`, and goes away for
  good when the owner chooses or taps `Keep my pools`. That tap is stored per account on the server, apart from the
  choices, and is not one. Leaving the stage before the approval (ST-11) keeps the notice.
- **ST-11** The flow is one full-screen stage with four scenes: the introduction (strategies exist, more to come), the
  choice, the review and the farewell. The choice shows each strategy with one line, the shapes of the ones to come and
  `Keep my pools`. The facts of a strategy open only once it is picked: the vault by name, its rate of the last 30 days as the
  app reads it (left out when it was not read) and its terms; for `70 / 30`, the two parts and that nothing is traded. The
  review shows the mix now and after, the cost, where to change it later, that the pools close for good when there are
  any, what can go wrong in one line, and the approval. The approval is held and let go; a keyboard, a screen reader and
  reduced motion press it once. Every scene can be left without choosing. From `Change` (ST-14) it opens on the choice,
  and `Keep my pools` is there only while the account has made no choice. Nothing is picked beforehand. The two stones of
  the mark carry the meaning and stay on stage from the first scene to the last: one for `100% vault`, two for `70 / 30`,
  where the small one covers 30 % of the ink. With reduced motion the scenes change with no movement. The stage works by
  keyboard and at 320 px wide.
- **ST-12** No screen calls a strategy temporary or provisional, promises a date for the next ones, or promises a
  result. The vault is "safer", never "safe" or "without risk". The `70 / 30` review says that the mix moves with the price
  of bitcoin.
- **ST-13** The review shows the estimated cost in USDC (swaps and network fees). If it cannot be estimated, the screen
  says so, offers to try again and the approval waits. The app estimates it from what it already reads: the fee of the pool
  on what has to be sold or bought, and one network fee for each operation, at the mean of the account's last ones. A value
  that is missing leaves it unknown, never smaller. How far a swap moves the price is not known before and is not in it; the
  cost paid is in the detail of the change (ST-15). The transaction of the first `70 / 30` is paid by Mamoru.
- **ST-13a** What the passkey signs is asked for when the review opens, and again before it expires, so nothing is requested
  between the hold and the prompt. A hold belongs to what is on screen: another transaction, renewed under it, lets go of it.
  A refusal shows there, with its reason, before anything is signed. After an approval the app shows the strategy the Worker
  answers when it is read again, never what was signed. When the answer was lost, or that read failed, nothing else can be
  approved, from this stage or one opened again, until the owner checks and it is read. The choice of a transaction is kept
  also when nobody could say whether it left, so that one is done when the history or the account shows it, and called off
  when neither does after a minute. Closing the stage over the prompt is a no; once the signature is on its way it no longer stops it,
  and the app says how it ended. The review of the first `70 / 30` lists what its transaction does, says in plain sight when
  it ends a pause of a guardian, and offers nothing to sign when the operator did not say either.
- **ST-14** Positions shows the strategy, the move while it runs, and a `Change` control that is always available: the
  newest choice wins, also in the middle of a move or while a signature waits to confirm. A stopped account has no strategy
  in force and shows none; started again, `100% vault` is back and `70 / 30` waits for its policy to be signed again.
- **ST-15** History shows the change as **one** entry in the Account bucket, `Changed strategy to 100% vault`. Its detail
  lists the steps with their transactions, the cost paid, that they ran inside the limits the owner signed and that the
  choice stays open. A step is an engine operation run for that row until the move is finished (ST-08), and first of all the policy
  transaction the owner signed for it, when there was one; it carries the row id. Deposits, withdrawals and everything after that are entries of their own. A move left before its end, by a stop or a
  later choice, never reads as finished.
- **ST-16** The whole of it is behind one scopable flag, `strategies`, default off. The flag gates the screens and new
  choices only: turning it off never changes what an account runs.
- **ST-17** A strategy can be chosen only while the account has two ways back in: a second signing method, or its one
  signing method and a recovery that is active. It is the account rule of `accountSecurity` (`packages/account/security`),
  known and at level 1 or more: a recovery that waits or a Safe held by others is level 0 and blocks. Not read also blocks,
  and the screen says that it could not be read, never that something is missing. The route checks it with a read of its
  own at the moment of the choice, not only the screen. While it fails, Portfolio shows the security notice and not the
  one of ST-10; once it holds, the soft security notice of level 1 never hides the one of ST-10. An account that already
  chose keeps its strategy if it falls below the rule later; its next choice waits for the rule.

### New accounts (proposed 29 Dec 2026, otto/mamoru#638, waits for the owner)

Today a new account signs the default policy, which has pools, and is offered a strategy only once it runs. Its owner
approves three times: the browser makes the passkey, the new passkey signs a challenge (otto/mamoru#462), and it signs the
transaction that lets Mamoru work. With `second_method_required` there is a second way in between the second and the third.

- **ST-18** With `strategies` on for the environment, a new account picks its strategy while it is created and never enters
  the pools. Without the flag nothing changes. The flag works by account today; for an account that does not exist yet it is
  read by environment, as `second_method_required` is.
- **ST-19** Whatever it picks, it signs v9, not the default policy. No session of v9 can mint (HB-02), so what keeps the
  account out of the pools is what its owner signed and not a setting. Changing between the two strategies later takes one
  assertion and no transaction. The price: an owner on `100% vault` also signs the right to swap USDC and cbBTC inside the
  limits of v9. The approval says so. HB-03 of spec 020, which allows v9 only from v7 or v8 and never at a Start, changes with it.
- **ST-20** The number of approvals stays at three, plus the ones of the second way in. The choice is on the first screen, and
  the challenge that the new passkey signs carries it: that assertion is the proof of ST-03. The strategy is
  inside the challenge the Worker issues, as in a choice of an account that runs; it is never taken from the body, and the row is
  written in the same step that creates the account.
- **ST-21** ST-17 holds from the start. `strategies` on for new accounts needs `second_method_required` on in the same
  environment, and /ops refuses one without the other. The row exists only once the account does, and that is after the
  second way in is proved.
- **ST-22** A sign-up left half way has no account, no address and no row. One that comes back finds its choice, and can
  change it before the last approval: it goes back to the first screen and its passkey signs a new challenge.
- **ST-23** An account that ends with no row (the write failed, or it was created with the flag off and has not run yet) keeps
  its deposit in USDC, buys nothing and shows the notice of ST-10. It needs nothing new in the engine: v9 with no row it
  knows is the unknown of ST-06.

Two orders were compared. **Choice first** (above) adds no approval. **Choice after the second way in** is the order the
owner named, passkey, second way in, strategy, address; there the choice needs an approval of its own, four in all, because
the hash of the last transaction is the same for both strategies and proves neither.

### Prompts

| Operation | Prompts | On chain |
|---|---|---|
| Choose `100% vault` | 1 passkey assertion | no, the signed sessions already allow it |
| Choose `70 / 30`, first time | 1 passkey signature | yes, the policy of #618 |
| Change between the two on that policy | 1 passkey assertion | no |
| `Keep my pools`, leave the stage | 0 | no |
| New account, with ST-18 | 3, as today, and the ones of the second way in | the policy, as today |

## Scenarios

- **S-01** (ST-01) A v8 account at 50/25/25 picks `100% vault`: it ends with no pool position, no WETH or cbBTC above
  dust and all its USDC above the deposit floor in the vault.
- **S-02** (ST-07) With S-01 done, each of these leaves the account out of the pools: a new settings version for everybody
  at 10000, a canary, the local file, and an override that fails validation and falls back to the code defaults.
- **S-03** (ST-05) With S-01 done, each of these leaves the account out of the pools: a Worker that does not serve the
  field, one that serves it without the account (before and after a restart), one whose table is missing, and a restart
  with the Worker down right after the choice.
- **S-04** (ST-06) An operator starts with no file and no reachable Worker: no vault redeem for an entry, no swap out of
  USDC, no mint, and an out-of-range position stays as it is. A withdrawal still completes. Same with the local file.
- **S-05** (ST-02, ST-03) A valid session with no assertion, a challenge for another account, one for the other strategy,
  one already used, `policy` naming v8, `70 / 30` by assertion on an account that does not run #618, the same signed
  transaction sent twice or encoded in another way, and any choice on a v6 account are all refused, and no row is written.
- **S-06** (ST-04) A choice made in beta changes nothing in production, and a choice for one Safe changes nothing in the
  owner's other Safe.
- **S-07** (ST-10) Leaving the stage, reloading and `Keep my pools`: no choice is written and nothing moves. After
  `Keep my pools` the notice is gone on a second device too.
- **S-08** (ST-09) An account on `70 / 30` lives through bitcoin +50 % and -50 %: zero trades.
- **S-09** (ST-15) After S-01, History has one new entry with its steps, none of them appears alone, and a deposit made
  during the move does.
- **S-10** (ST-01) A v7 account picks `100% vault`, with the Monad pause on and with it off: Base ends in the vault, the
  15 % of the remote bucket included, and nothing is bridged out.
- **S-11** (ST-16) The flag goes off with accounts on `vault`: they stay in the vault, and a new choice is refused.
- **S-12** (ST-04, ST-06) A v8 account on `vault` signs `70 / 30` and picks `100% vault` before the signature confirms: it
  ends on `vault`. If the signature never confirms, it buys nothing.
- **S-13** (ST-17) An account with one passkey and no recovery sees the security notice and no strategy notice, and the
  route refuses its choice. It adds a second passkey, or turns recovery on: the strategy notice appears and the choice is
  accepted. A recovery that waits, and a guardian read that fails, refuse it again; the strategy it runs does not change.

- **S-14** (ST-18, ST-19) A new account that picks `100% vault` and one that picks `70 / 30`: neither ever holds a position of a
  pool, with every setting of S-02 tried on them, and the first ends with all its USDC in the vault.
- **S-15** (ST-20) A challenge issued for one strategy and sent with the other, one used twice and a body that names a strategy
  its challenge does not have: refused, with no account and no row.
- **S-16** (ST-21) `strategies` on for an environment without `second_method_required`: /ops refuses it, and a sign-up there
  goes on as today.
- **S-17** (ST-22, ST-23) A sign-up left after the passkey, one that comes back and changes its choice, and one whose row
  could not be written: no address, the last choice, and a deposit that stays as USDC with the notice.

S-01 to S-04 and S-10 run on a fork with the same `decide` as production. S-08, S-12 and the
`70 / 30` cases of S-05 wait for #618.

## Threats

- **A stolen session** cannot change a strategy (ST-03).
- **A compromised app Worker** can already set the share for a whole environment (#552). This adds no power: the worst it
  can do is trade between the pools and the vault inside the signed limits, at the cost of the swaps. Funds never leave
  the Safe.
- **A lost choice** is the dangerous failure, because it would buy volatile tokens for people who chose none. ST-05 keeps
  the choice and ST-06 makes what is left end in "buy nothing".
- **The vault is not free of bitcoin risk.** It lends against cbBTC, so a crash can reach it (ST-12).

## Tasks

One PR each, in this order; T5a can land at any time before T5b. None deploys, activates a setting or turns the flag on.

1. **T1, store and serve** (ST-01, ST-04, ST-05): migration, reader, the payload field. Accepts S-06.
2. **T2, weights** (ST-01): `vault` in `packages/decide`, remote and token buckets included. Accepts S-10 as a decide test.
3. **T3, operator** (ST-05 to ST-08): keep, apply in `forAccount`, buy nothing when unknown, report. Accepts S-01 to S-04.
   T1 is served in an environment before T3 runs there; otherwise every account there stops buying.
4. **T4, choose** (ST-02, ST-03, ST-16, ST-17): challenge and route, and where `Keep my pools` is kept (ST-10). Accepts
   S-05 and the route of S-13.
5. **T5a, scenes** (ST-11 to ST-13): the stage and the notice as components, with fixtures, in the component catalogue only.
   No route, no request and no flag.
   **T5b, wired** (ST-10, ST-11, ST-13, ST-14, ST-16, ST-17): the notice on Portfolio, the real mix, the cost and its retry, the
   approval, Positions. Until T7 only accounts of the team have the flag: they can look at `70 / 30`, and its approval waits
   as it does without a cost. Accepts S-07, S-11 and the notices of S-13.
6. **T6, History** (ST-15): the entry of a move, from its operations. Accepts S-09. A choice that moves nothing has no
   operation: T5b, the first screen that reads the choice itself, adds its entry.
7. **T7, `70 / 30`** (ST-02, ST-03, ST-09), after #618, with the signed policy transaction in the review.
   Accepts S-08, S-12 and the `70 / 30` cases of S-05.

8. **T8, new accounts** (ST-18 to ST-23), after the owner's answer to point 3 below. Before any code, on a fork: an account whose
   first policy is v9, with no v7 or v8 before it (HB-03 allows it only from those today). Accepts S-14 to S-17.

## Owner decisions still open

1. **Going back to the pools.** Recommended: not offered. The pools are not one of the two strategies, so the review says
   that leaving them is one-way. Allowing it later means accepting `policy` with the id the account already runs. On a
   fork, an account that went back minutes after its first entry bought cbBTC and could not mint with it: the session's own
   budget was spent, and the cbBTC waited idle until it refilled (otto/mamoru#432).
2. **When the notice opens to everybody.** Recommended: when both strategies work, so nobody is asked twice. T1 to T6 can
   run on the team's accounts before that.
3. **New accounts.** Recommended: they choose between the two on the first screen, before the passkey, sign v9 and never see
   the pools (ST-18 to ST-23). To decide: that order, or the choice after the second way in with one approval more.
