# 019: An owner chooses the strategy of the account

Ticket: otto/mamoru#617. Related: #552 (volatile exposure, live and never activated), #618 (policy v9 for `70 / 30`),
#598 and spec 017 (one approval on every chain), spec 018 (which passkeys can approve), spec 014 (Monad money home).
Status: r8, 1 Jan 2027. r8 only adds ST-13b, what is shown while an approval is being sent, from the owner's rule of that day. r7 only adds the proposal for new accounts (ST-18 to ST-24, T8), not approved. r5 changed only the screens (ST-10 to ST-13) and split T5, after the owner approved the design. r6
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
- **ST-02** Except for the first choice of a new account (ST-18 to ST-21), a choice is offered and accepted only for an account whose policy has a Stable bucket with vaults (v7, v8 and
  the version of #618). `policy` is accepted only for the version of #618, which is what `70 / 30` means: with an
  assertion when the account already runs it, with the signed policy transaction when it does not. For `70 / 30`, an account
  with money on another chain brings it home first (spec 020 HB-03). The strategy already in force is refused. A stopped account has none; started
  again, `vault` is in force as before, and `70 / 30` needs its policy signed again (spec 020 HB-16).
  Any other account does not see the notice.
- **ST-03** A choice needs proof from a signer that can approve for the account (the set spec 018 defines): a passkey
  assertion over a challenge bound to the account, the environment, the strategy and the policy id, or the signed
  policy transaction of the first `70 / 30` or of a new account (ST-19), checked by the Worker like any owner operation. Each proof makes
  one choice: a challenge is consumed on use, and a signed transaction is unique in the table by the hash it signs. The same transaction sent again by its
  account goes to the operator, which sends it once, and adds no row. One prepared before a later choice, or before another transaction of the Safe, is refused as expired.
  If its row cannot be written although the transaction may have left, the Worker raises an alert and tries for some twenty seconds more. If that fails too, the account
  keeps the strategy it had and buys no bitcoin, the app shows that one, and its owner chooses again. The app shows the strategy the Worker answers, never the one just signed, except while it is being sent (ST-13b).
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
  choice, the review and the farewell. The choice shows each strategy with one line, says that more are on the way where
  there is room for it, and offers `Keep my pools`. The facts of a strategy show only once it is picked, in the same rows and the same
  order for both: the rate of the last 30 days as the app reads it and the part of the capital it is on (left out of both when
  it was not read), the vault by name, the bitcoin held, and the lock-up. The
  review shows the mix now and after, the cost, where to change it later, that the pools close for good when there are
  any, what can go wrong in one line, and the approval. The approval is held and let go; a keyboard, a screen reader and
  reduced motion press it once. Every scene can be left without choosing. From `Change` (ST-14) it opens on the choice,
  and `Keep my pools` is there only while the account has made no choice. Nothing is picked beforehand; `Continue` pressed
  with nothing picked says so. A drawing carries the meaning from the first scene to the last (otto/mamoru#661): a thousand
  grains are the whole capital, each one takes the same area, and the words beside it say the shares: none is written in the
  drawing, and the close names the strategy. Both strategies are drawn before one is picked. The review starts from the mix of today, and the hold
  gathers the grains into the strategy. No part of the Mamoru mark is used to express a strategy or a share. The words of the
  choice and the review say every share too. The approval comes after the risk, the warning and the terms, never over them.
  With reduced motion there is one still drawing for each scene. The stage works by keyboard, at 320 px wide, on a phone on
  its side and with the text at 200 %.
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
  A refusal shows there, with its reason, before anything is signed. Once an approval was answered the app shows the strategy the Worker
  has when it is read again, never what was signed (ST-13b for the time before that). When the answer was lost, or that read failed, nothing else can be
  approved, from this stage, one opened again, or a line of Home or the history, until it is known: when the owner checks, and by itself while the
  app is open. It is done when the strategy has the choice and, for a transaction, the history has it or the account does `70 / 30`. A choice is called
  off when a strategy that was asked for a minute after its answer was lost does not have it: one asked for before says nothing. A transaction that
  was taken is called off only when the history says that it did not go through; one that ran ends as well with a Stop after it. Another strategy chosen after it ends either.
  One that ran and whose choice could not be stored (ST-03) is over too, when a strategy that was asked for a minute after the app knew that it ran does not have it: the owner is told
  that the strategy did not change, and approves `70 / 30` again, which is an assertion by then (ST-02). On an account that does not run by then the owner is told the same, with nothing to approve. Only a reading of the operator ends it: while the account is read without it, nobody knows what it runs, and the app says that it is still checking. If that choice is stored later still, it counts, unless another one was made.
  What came after a transaction is known by the time it was prepared, never by the place in the list: its own choice is stored after the operator
  answered, or never, and an older `70 / 30` is not its own. One that was refused is over only by a choice that the page did not have when it was signed:
  one made on another device while it was read is why it was refused, and the owner hears that. Every case is in the table of `strategy-settle.test.ts`. Closing the stage over the prompt is a no; once the signature is on its way it no longer stops it,
  and the app says how it ended. The review of the first `70 / 30` lists what its transaction does, says in plain sight when
  it ends a pause of a guardian, and offers nothing to sign when the operator did not say either.
- **ST-13b** An exception to "what is shown is what the Worker answers", of 1 January 2027. The owner's rule of that day is that the
  whole interface is optimistic: what a person approved shows at once, and a wait that changes nothing for them is not shown
  (otto/mamoru#682). So from the signature until the answer the app shows the strategy that was chosen: the stage goes to its close,
  the notice is gone, and Positions has its name and says that the change is being made, as it does after the answer. It is not in force yet: no money is counted as placed there and no share
  changes before it is read. If it is refused or its answer is lost, the earlier strategy is back and one line says why; a stage
  that is still open goes back to the review. The same goes for a transaction that was taken and then failed, which its own line in the history
  says; one that lost its turn to a Stop says that. What the stage did not get to say stays on Home, as its one notice, until the
  owner closes it, approves again or reads it in the stage. A recovery and signers that Mamoru does not know come before it, and so does an approval whose answer was lost, which the history does not have: that one goes a day after it was first on the screen, or seven days after its end if nobody has read it. A transaction that failed is not offered again once another strategy was
  chosen after it was prepared, and its notice, once closed, is not back at the next visit; its line in the history stays. An answer is
  waited for three minutes at most. Meanwhile no other strategy can be approved, and Withdraw waits: on Portfolio and History the
  line under the title has the name of the new strategy, so that it is plain why. While nobody can say how it ended, that line says that it is being checked. It is no notice, and holds
  none back. Stop does not wait.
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

Today a new account signs v8 (while `base_v8` is on for it), which has pools, and is offered a strategy only once it runs. Its owner approves three times:
the browser makes the passkey, the new passkey signs a challenge (otto/mamoru#462), and it signs the transaction that lets
Mamoru work (the activation). With `second_method_required` there is a second way in between the second and the third.

- **ST-18** The order is passkey, second way in, strategy, activation, deposit address. The strategy is picked just before the
  activation, on the choice and the review of ST-11, with nothing picked beforehand and no `Keep my pools`: there are none.
- **ST-19** At sign-up the activation is the choice, because each strategy has its own: v8 for `100% vault`, v9 for `70 / 30`.
  What the owner signs names the policy and the policy names the strategy, so the signed transaction is the proof of ST-03
  and there is no approval more than today. The Worker takes the strategy from the policy that was signed, never from the body.
  Only the first activation of an account is a choice, and only when it was prepared as one: that is kept with the prepared
  transaction. The activation of a sign-up without ST-18, a Start and a renewal sign the same policies and choose nothing.
- **ST-20** The row is written before the activation is sent to the operator, and the activation carries it. If it cannot be
  written, nothing is sent and the screen offers to try again. The operator keeps that row as one of a payload before the
  account's first review, so a settings list accepted before the account existed changes nothing, and it refuses an
  activation prepared as a choice that brings no row. An account that chose at sign-up and whose row the operator does not
  have is unknown (ST-06), also after a restart. An activation that fails or expires leaves a choice of an account that runs
  nothing: its owner signs again, for either strategy, and that is still the first activation of ST-19. While one that was
  sent can still land, no other is prepared.
- **ST-21** ST-17 holds: the account exists only once its second way in is proved, and the route of the activation reads it
  again, as the route of a choice does. New accounts get this with `strategies` on for their environment, which /ops accepts
  only while `second_method_required` is on there; that one can be on alone. Turned off in the middle of a sign-up, the
  sign-up ends as it began.
- **ST-22** Left before the second way in is proved, there is no account yet and the sign-up goes on at that step, as today. Left
  after it and before the activation, the account exists, runs nothing and shows no address. Its owner signs in and finds
  the choice again. USDC sent to it all the same stays as USDC. Until an activation is
  sent, another choice replaces the one on screen, and the transaction of the one before is refused as expired (ST-03).
- **ST-23** The review has nothing to move, so it shows no cost and does not wait for one. It says that Mamoru pays the
  activation, and for `70 / 30` that 30 % of each deposit buys bitcoin and pays the fee of that pool.
- **ST-24** HB-03 of spec 020 gets one case more: v9 is also the first policy of a new account that picks `70 / 30`. A Start after a
  Stop still never picks it: `100% vault` is back on v8, and `70 / 30` buys nothing until its policy is signed again (ST-14, HB-16).

### Prompts

| Operation | Prompts | On chain |
|---|---|---|
| Choose `100% vault` | 1 passkey assertion | no, the signed sessions already allow it |
| Choose `70 / 30`, first time | 1 passkey signature | yes, the policy of #618 |
| Change between the two on that policy | 1 passkey assertion | no |
| `Keep my pools`, leave the stage | 0 | no |
| New account, with ST-18 | 3, as today, and the ones of the second way in | the activation, as today |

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

- **S-14** (ST-18, ST-19) A new account picks `100% vault`: with every setting of S-02 and S-03 tried on it, it never holds a pool
  position and ends with all its USDC in the vault, also when the operator's last settings list is older than the account. Another picks `70 / 30`: it never holds one either, and 30 % of its first
  deposit is cbBTC.
- **S-15** (ST-19, ST-20) An activation of v8 sent with `70 / 30` in the body gives `vault`. One prepared in a sign-up without
  ST-18, a Start and a renewal write no row, also when their signature is sent as the one of a sign-up that chooses. One that fails on chain can be signed again for the other strategy. One whose row cannot be written is not
  sent, and the same one tried again is sent once.
- **S-16** (ST-21) /ops refuses `strategies` for new accounts where `second_method_required` is off, and accepts the other way
  round. An activation of an account whose second way in cannot be read is refused.
- **S-17** (ST-22) A sign-up left before the second way in goes on at that step. Left before the activation: no address, nothing
  runs, USDC sent to it stays, and signing in again shows the choice. With the choice changed in another tab, the first transaction is refused.
- **S-18** (ST-24) Each of the two accounts of S-14 is stopped and started again: the first is on `vault`, the second buys nothing
  until it signs again, and neither enters a pool.

S-01 to S-04 and S-10 run on a fork with the same `decide` as production. S-08, S-12 and the
`70 / 30` cases of S-05 wait for #618.

## Threats

- **A stolen session** cannot change a strategy (ST-03).
- **A compromised app Worker** can already set the share for a whole environment (#552). This adds no power: the worst it
  can do is trade between the pools and the vault inside the signed limits, at the cost of the swaps, and on an account
  that signed v9, buy or sell its bitcoin inside the limits of v9. Funds never leave the Safe.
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

8. **T8, new accounts** (ST-18 to ST-24), after the owner's answer to point 3 below and the case of HB-03 in spec 020. Before any
   screen, on a fork: an account whose first policy is v9. Accepts S-14 to S-18.

## Owner decisions still open

1. **Going back to the pools.** Recommended: not offered. The pools are not one of the two strategies, so the review says
   that leaving them is one-way. Allowing it later means accepting `policy` with the id the account already runs. On a
   fork, an account that went back minutes after its first entry bought cbBTC and could not mint with it: the session's own
   budget was spent, and the cbBTC waited idle until it refilled (otto/mamoru#432).
2. **When the notice opens to everybody.** Recommended: when both strategies work, so nobody is asked twice. T1 to T6 can
   run on the team's accounts before that.
3. **New accounts.** Recommended: ST-18 to ST-24. They choose between the two after their second way in and before their address,
   with no approval more than today, and never see the pools.
