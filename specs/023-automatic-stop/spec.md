# 023: The automatic stop, a piece a strategy may have or not

Ticket: otto/mamoru#553, and otto/mamoru#649 for what had to close before one account has it. Related: #550 (the measure), #552
(exposure, spec 006), #617 (spec 019, the owner's choice), #618 (spec 020, `70 / 30`), #101 (spec 004, the Lab's CPPI).
Status: r5, 30 Dec 2026, after two reviews of r1, one of r2's book, one of r3 and two of r4. Built and **off for every strategy
and every account**. Turning it on is a later decision.

**One sentence:** a strategy that has the stop lets its volatile pools hold `multiplier` times what the account is worth over a
floor, the floor being a part of the highest value the account reached; at each read, what they hold over that is sold.

**It is a limit that is acted on at each read, not a promise about the loss.** What the pools lose between two reads is lost
whole. With floor 85 % and multiplier 2, on v8 at its high:

| The pools fall this much between two reads | The account loses at most |
|---|---|
| 5 % | 1.6 % |
| 20 % | 6.3 % |
| 47 % | 15 %: it is at its floor |
| more than 47 % | it can go through the floor, if the pools hold all they may |

It uses the sessions already signed: it only asks for less of what the policy allows. No contract, grant or approval changes.

## Requirements

### Who has one

- **SP-01** `STRATEGY_STOP` (`packages/policy/src/stop.ts`) says it for each strategy: `refused`, `admitted`, or a stop of its
  own. A strategy that is not in the table has none. Today: `100% vault`, `70 / 30`, and every policy with a bucket on another
  chain or without a Stable bucket are refused; v2, v4, v5 and v8 are admitted; none has its own.
- **SP-02** The engine setting `stop: { floorBps, multiplier, reentry, rearmAt? } | null` (spec 006, per environment or
  canary, validated) gives the numbers. Absent: what the strategy says. Every change of it that changes the rule of any
  strategy is a risky one and is named in the confirmation, a `rearmAt` that is taken away included. The confirmation says
  what the stop does at a read, and the fall between two reads that can go through the floor.
  - **The setting alone turns nothing on.** The ops flag `automatic_stop` names the accounts that may have one, one by one, by
    account key or Safe (`NAMED_ACCOUNT_FLAGS`, as `team_safe_trial`): never everybody, never an environment, nobody today. A
    stop of the strategy's own needs it too. The Worker takes the setting all the same, and the operator reports `not-named`.
  - The newest change of the flag that names an account is the whole list. An account it no longer names has its stop turned
    off, as with `null`: the high is forgotten and it buys back. To add one, write all of them.
  - **Only a change to off takes everyone out** (`KEPT_LIST_FLAGS`). One that is on and names no account, or whose list cannot be
    read, keeps the list before it. The Worker sends the list also when it is empty, and leaves it out when it could not read it;
    a list that did not come is not an empty one (SP-06).
- **SP-03** One function decides, `stopRuleOf`, and it gives the rule or the reason there is none: **the table says whether
  there may be a stop, the setting says which, and the flag says for whom.** A setting never turns on a stop that the table
  refuses; `null` turns off one the strategy has of its own. Numbers that are not right, and a strategy nobody knows, are no
  stop, and the reason is said (SP-09). A caller that does not say the account is named gets none.
- **SP-04** The owner's `vault` wins over both, as over every setting (spec 019 ST-07).

### The rule

- **SP-05** Limit = `multiplier` × (value − floor). The share in force is that limit over the volatile weight of the policy,
  down to a step of 5 %. Value and prices at the TWAP (30 minutes): one block neither makes a high nor sells. With 85 % and 2
  on v8, whose volatile weight is 50 %: 30 % of the account at the high, nothing from 14 to 15 % under it.
  - The share goes down when the limit is 1/20 under it, and up when the limit is 1/20 over the next step, so a price at the
    edge of a step does not flip it.
  - **What goes down needs one read. What goes up needs two in a row, and the lower one counts**: the high, the share, and a
    pool that is back over its average (SP-08). A price read too high once makes no high that the next read has fallen from.
    With money that moved between the two, they are compared in proportion. The first read of a stop is one read.
  - When the share goes down, every pool the stop cuts is sold to its target. The 5-point band of the ordinary rebalance does
    not apply. The same when the pools hold 1/20 over the limit at two reads in a row without a move of the share: a rise or
    a deposit did that, not a fall. So once the sale is done the multiplier in force is at most 2.11 where 2 is set.
  - The sale is a step of its own (`stopSaleOf`), one operation a review: the pool most over its target first; in it, the
    token already in the account, and only what is over; then its largest position. What is left under the cost of its gas
    stays. A pool that cannot take a sale now keeps no other one waiting. Until it is done it is the only thing that sells.
  - While it sells, no USDC buys into what it cuts. A token already held may go back into its range: the other way, a sale
    that waits and a range that waits would hold each other.
  - At share 0 a position closes whole, unless it is worth less than the gas of closing it. The sales go in the slices of
    `exposure`.
  - **One low read is not carried on by a good one.** The first low read sells one operation. If the next read has room for a
    higher share and the pools are not over its limit, nothing is sold or bought in it; the one after decides. A read is one
    that counts (SP-07): the same block again, or one with a part that was not asked, decides nothing.
  - With `exposure` set (spec 006), **the smaller of the two is in force, not their product**: both are a part of the same
    weight.
- **SP-06** The operator keeps, while the stop of an account is on and no longer (`AccountState.stop`), the high and a book of
  what moved. A deposit raises the high and a withdrawal lowers it in proportion, so neither is read as a gain or as a fall.
  - Every arrival of USDC, and of the other tokens in the pools of the policy, is recorded when the look for deposits finds it,
    apart from the lists that drop rows, and counted once, by transaction and token, at the price of the read. Every withdrawal
    is counted once, by operation, whenever its block becomes known. They are taken in the order of the chain: an account emptied
    between two reads starts a new high with what comes in next, and what dust lost on the way says nothing of it.
  - **What only every read since then, made again, could answer is not guessed: the book is lost**, as below. Two cases. A reorg
    took back money that was counted, over the slack of SP-07: the high went up with it at one price and would come down without
    it at another. And money that went out and money that came in where either may have been first (one block, or rows joined to
    save room), when one order empties the account and the other does not. The second needs a withdrawal of all there is, so
    nobody else can start it. A deposit that a reorg only moves to another block is the same one.
  - The other tokens are asked for in the same `eth_getLogs` as USDC, which takes a list, and only while the stop of the account
    is on. No request is added.
  - What came in is not money put in when the account is short by the same: the owner bought or sold with another wallet.
  - **Anybody can send a thousand small transfers.** One transaction is one row. Under 0.10 USDC it is not counted and stays in
    the slack of SP-07. The file keeps 200 rows of an account: over that the rest is joined, one row for each token, and nothing
    is lost. Of the ones that are not final yet a review counts 200, first the ones counted before and then the largest; the
    others wait to be final, 10 minutes, as a surplus of SP-07.
  - Savings are apart. A withdrawal's part of them is what its receipt says was redeemed. A harvest that goes to savings left
    the part the policy manages.
  - **No fall of a price makes the high again, whatever its size.** Only a new high, an account that was emptied, and SP-08 do.
    A vault that loses value is no price: over the slack of SP-07 it counts, after its hour, as money taken out, so it lowers
    the high in proportion, and the floor with it.
  - It survives a restart. The file is written before the engine acts, on any change of the share, of the zeros of `hand` and
    any movement, and on each 0.1 % the high rises: a crash loses less than that of it. A file that cannot be written: the stop
    is not read.
  - The book is lost when it is missing, damaged, of another Safe or of another state of the chain, for an account whose stop
    was already on, and in the two cases above. Then nothing is bought or sold for it, ops is told, and it stays so until
    somebody sets a `rearmAt` later than that. A stop turned on for the first time is told apart from this and starts from the
    value there is.
  - It is deleted when a stored settings version has no stop, when the flag no longer names the account, by the owner's `vault`,
    by a refused strategy and by Stop.
  - **When the settings, the flag or the choice are only not known, nobody turned it off.** (No pull was ever accepted, the
    operator started without the settings' URL, the setting is damaged, the choice is one this code does not know, the last pull
    had no list of accounts: a Worker from before the flag, or one that could not read its table.) The last
    rule is kept with the book. Under it the account is not read (`RISK_STOP_UNREAD`): it neither buys back nor sells, and ops
    is told. When they are known it goes on from the same high.
- **SP-07** A read is believed when it adds up: the last read, plus what is known to have moved, plus or minus what the prices
  can have done to what each pool held, plus or minus 1 % of the account and the smallest entry. One that does not add up is
  not a price. Neither is one with a part that was not read (a vault, the TWAP of a pool with weight), or of an older block than
  the last, or than something the book counted.
  - **A read counts once, by its block, and only when it is whole.** Whole: the vaults, the prices and what came in up to its
    block. Any other may take the share down on the fall it shows and sell, and a sale in hand goes on while that read asks for
    it too. Of the rest only how long a doubt has lasted stays: no high, no zero of `hand`, no step up, nothing of the "two in a
    row" of SP-05, and nothing is bought. The next read that counts is measured from the last one that did. So a block read
    again, by a retry or after a restart, confirms nothing, and neither does a read whose deposits did not come. Such a read
    does not say that the ones before and after it disagree either: two whole zeros around it are two in a row.
  - A pool with no weight in the policy needs no TWAP: without one, what the account has of it counts at the spot price. Anybody
    can send a token of such a pool or a position in it, and that must not decide whether the stop sees the rest.
  - **Not read is one rule, in `decide`** (`RISK_STOP_UNREAD`): only the way out in a depeg, an open release and the exit of a
    chain may be proposed. No sale, no entry, no re-range, no harvest. The owner's own withdrawal and Stop do not ask it.
  - **More than is explained never keeps it from selling.** The surplus is left out: the stop measures what was there at the
    last read, less what the prices took from it, with the high as it was, and may sell on that. Nothing is bought. If nothing
    explains it in an hour it counts as money put in: the high moves in proportion and the share stays. A surplus no larger
    than what the prices could have done is not told from them, and counts as value: the account does have that money.
  - Pool by pool, so the surplus is not in the fall: a pool that holds what its price allows counts as read; in one that holds
    more, what was there fell as its token did. That is more than a position in range loses, up to twice, so it errs towards
    Stable, for that pool and that hour.
  - **Less than is explained, a withdrawal on its way, or one whose receipt is not read: not read, and nothing is sold.** The
    first is told to ops at once. The other two are what a withdrawal always does for some minutes, and are told only if they
    last, as any other reason below. A receipt that comes later explains it. If nothing has when its time is over, it counts as
    money taken out: the high moves in proportion and the share stays. A withdrawal on its way is a doubt only while the account
    is lower than at the last read. Whether one is on its way is what the operator knows of it; the Safe's nonce is asked only
    when an operation of the owner has no outcome yet, and can only say that it is over. Not read, or not in 10 seconds, the
    withdrawal is still on its way. **So with a withdrawal sent, a nonce that does not answer holds back the sale for up to
    the hour below, whatever the fall.** Ops hears of the fall at once and of the silence after 30 minutes.
  - **That time is one hour for all of them together**, and it comes back at 1/24 of the time that passes. A doubt right after
    another has none, one an hour later has 2.5 minutes, one a day later all of it. In a day the stop is without selling for
    two hours at most, whatever the number of doubts, one read more for each. A surplus does not use it.
  - **While it is not read and the prices fall** (the pools have lost 0.5 % of the account since the last read that added up),
    ops gets another alert, apart: "the stop is not protecting this account now", with for how long and how much. It repeats
    every 10 minutes in the first hour and every hour after it.
  - **The deposits up to the block not read: a read that does not count, and it may sell.** Money that came in unseen only makes
    the account look better than it is, so a fall that shows is one. A stop does not start on such a read, nor start again.
  - **A review that ends before the stop is asked counts as not read**, and its reason is kept: the account could not be
    read, the review failed, its sessions could not be checked, a transaction prepared for its owner holds it. A review put off
    by the RPC budget and a quiet period of the gate do not: `readAt` (SP-09) says how old the last read is. It counts so from
    the moment the account is named: one whose first reviews all fail has no high yet, and is reported and told as any other.
  - While it sells, is not read or does not add up, no quiet period of the gate stands in for a review. One that waits for a
    person (a lost book, a rule or a list that is not known) has its quiet periods until there is something to do.
  - **30 minutes without a read that counts are told, whatever the reasons were and however they changed**: once that the stop is
    not protecting the account, and once, apart, that it still sells and buys nothing.
- **SP-08** The way back in is one parameter, `reentry`: `hand` (the high stays until `rearmAt` makes it again), `ema` (it is
  made again when every pool the stop cuts is back over its 7-day average, after one was under it), or `{ decayDays: N }` (it
  comes down to the current value over N days, and the floor with it: a fall that lasts can take more than the floor says from
  where the account was). `rearmAt` works with the three, once.
  - With the three, a share over 0 goes up and down with the value, by itself. Under `hand` **a share of 0 at two reads in a row**
    is the end: an account that went out whole does not go back in until somebody starts its high again, or it is emptied and
    money comes in. Neither what its vault earns nor prices that come back over the old high while it was still selling do it.
    One read at 0 and a good one after it are not: the share comes back at the read after that.
  - **Under `decayDays` an old high sees less of a fall.** `d` days after a high the stop counts 1 − d/N of what the
    account is under it: with 90 days, half of a fall 45 days after the high, a ninth 80 days after it. When the N days are
    over, the high is the value there is. The words of the setting say it.
- **SP-09** `GET /metrics`, in the row that reports the strategy, `stop`: `{ off: <reason> }` without one (`not-set`,
  `not-named`, `refused`, `vault`, `strategy-unknown`, `strategy-unlisted`, `damaged`, or `unknown` when it could not tell).
  With one: the numbers, the high and since when, the floor, the share in force and since when, `selling` (the pools are being
  sold down to it), `readAt` (the block time of the last read that counted: all of this is of then), and `unread`, why the last
  one did not and since when none has, with `lost` when it waits for somebody and `sells` when nothing is bought and it still
  sells: a surplus, the deposits not read, or a block it counted already. The Worker never takes a report it cannot read for no
  stop.

### Off

- **SP-10** Without a stop, the policy, the observation, its hash, the decision, the journal and the settings hash are the ones
  of main, byte for byte. `off-against-main.ts` compares them with main's own code. What changes with it off: `/metrics` has
  the field of SP-09, and the operator works out the reason for it.

## Decisions

- **A deposit into an account at its floor waits in Stable** with the rest. It raises the high in proportion, so the account is
  as far under it as before. New money that bought in would make the owner's old loss part of a new purchase nobody asked for.
  Its owner chooses another strategy, or somebody starts the high again.
- **No block hash is read, and no nonce to look for transactions made outside the app.** A reorg and such a transaction show as
  money that does not add up, which SP-07 already refuses. A nonce that moves alone (a signer changed) would blind the stop for
  nothing. The one time the nonce is asked is for an operation of the app whose outcome is not known (SP-07).
- **A book that would need a replay is lost, not repaired.** The exact high after a reorg, or of an account that may have been
  emptied inside a block, needs every read and price since then. Until somebody sets a `rearmAt` the account holds what it holds
  and does not trade. It is rare, it is told at once, and a wrong high would move money by itself.
- **`rearmAt` reaches every account of the setting**, and it is the only way out of a lost book. For one account: a canary with
  that account alone, when the stop is in the version of the environment (one canary at a time: a newer one retires the older
  one for every account). Or the flag: taken off it and named again, which starts it from the value there is; between the two it
  has no stop and may buy back.

## Which way back in

Measured in `specs/004-loss-control/results/stop-reentry-2026-12-29.md`. **The setting has no default**: whoever turns the stop on
says which. On recorded prices the two best are not told apart: the rule written before the runs picks `decayDays: 90` with 85 %
x2, 0.11 points of return over `hand` on TRAIN, which is inside the noise, and `hand` is the better of the two on TEST. What tells
them apart is falls deeper than the recorded ones, and how old the high is when they start:

| Return | `hand` | `decayDays: 90` |
|---|---|---|
| Three quarters lost in 20 days, a day after the high | -12.6 % | -14.6 % |
| The same, 46 days after the high | -13.0 % | -21.6 % |
| The same, 81 days after the high | -12.9 % | -24.1 % |
| Three quarters lost in 12 hours: 1, 46 and 81 days after | -14.1, -14.4, -14.7 % | -14.6, -18.8, -20.9 % |
| Half lost in 20 days, then another third in 40 | -11.9 % | -14.5 %: its floor comes down with its high |
| Half lost in 20 days and all of it back: 1, 46 and 81 days after | -8.5, -9.1, -9.4 % | -8.3, -8.7, -9.4 % |
| After a share of 0 | out until a person sets `rearmAt` | back by itself, in 9 days in the made fall that got there |
| One read too low that takes the share to 0 | comes back; two in a row stay out | comes back |

**The numbers point to `hand`**, as long as somebody is there to set `rearmAt`: it loses less in 38 of the 42 runs on made
falls, and at most 0.41 points more in the other four. `decayDays: 90` buys not needing that person, and pays with a floor that
is lower the longer the account has been under its high. With 30 days or less it is paid in any long fall, whatever the age of
the high: 18.5 to 28.5 % in the first three rows.

With either, on recorded prices, most of what the stop saves is holding less: 70/15/15 with no stop gets about the same return.
The rule is worth it in falls deeper than those (three quarters in 20 days: -12.6 and -14.6 % against -29.5 %).

## Limits, to know before turning it on

- **It acts on what it reads, when it reads.** An account is read when the price of a pool moved about 0.5 % since the last
  read, else once an hour (#502); with the RPC budget of the hour spent, every 15 minutes. The value is at the 30-minute TWAP,
  so a fast fall is seen late, and nothing trades while the spot price is over 1 % away from it (`EHG_PRICE_DIVERGENCE`), in a
  freeze, without relayer gas or with a session used up. A crash of minutes is over before it sells.
- **It sells low and buys back higher** in a fall that turns, and holds less in a rise: 2.04 % against 3.37 % in the week of the
  Lab that went up. That is its price.
- **Money that leaves by another way, under 1 % of the account and 0.10 USDC per read, passes as a fall.** The high stays where
  it was, so the share is lower than it should be: 1 % taken so is 2 points of the account less in the pools with multiplier
  2. It errs towards Stable. Over that, the stop is not read for up to an hour.
- **What a stranger can do to it.** Nothing they send keeps it from selling (SP-07). Sent in a way no transfer read explains
  (vault shares, a position), over the slack of 1 % and 0.10 USDC, it keeps the account from buying for an hour, each time. It
  costs them, and the account keeps it: over 10.10 USDC an hour for an account of 1,000, over 500.10 for one of 50,000.
- **What can keep it from selling for that one hour**, and who can cause it:
  - less than is explained: the owner with another wallet, a vault that lost value or a read that is wrong. Not a stranger:
    nothing they send lowers what an account has, but in a pool without a TWAP (below);
  - a withdrawal on its way: only with the owner's signature;
  - a receipt not read: the provider, after a withdrawal the owner signed.

  A stranger cannot start any of them, so neither can they start it again and again.
- **A price read too low for one read sells.** What goes down needs one read, because the stop is for falls. It sells one
  operation, and the next read decides (SP-05). Two wrong reads in a row are a fall: a false exit from the high sells the 30 %
  that is in the pools, 0.5 USDC of pool fees for an account of 1,000 (0.30 % in WETH, 0.05 % in cbBTC) and as much to buy
  back, plus gas and slippage, and under `hand` that share of 0 stays until somebody starts the high again. A vault rate read
  too low is not a price: over the slack it is a difference of SP-07.
- **One pool's wrong price sells the other pool.** Nothing is sold in a pool whose spot price is over 1 % away from its TWAP, so
  the pool that is read wrong is safe. The share is of the whole account, and the healthy pool passes its own gate: it is sold
  down to the new share. One TWAP 25 % too low takes a share of 60 % to about 45 %, one 50 % too low to about 30 %. At 85 % x2 it
  cannot take it to 0 unless it reads 85 % too low or more (55 % at 90 % x3), so it does not leave a `hand` account waiting.
  **Not closed: the owners choose** before the first account.
  - **A. Count the higher price when they differ.** A pool whose spot is over 1 % above its TWAP counts at its spot price in what
    lowers the share, never in the high nor in what raises it. Of 264 wrong prices in the Lab, 6 still cut. With right prices it
    held back 4 cuts in 136,886 reads and cost 0.012 points of return at most. Its cost is a new way to hold the stop back:
    whoever pushes a pool's spot up by more than 1 %, and keeps it there at each read, hides as much of a fall as they push. It is
    also a second price in the rule.
  - **B. Leave it, and know its price.** 262 of those 264 cut. With 10,000 USDC the account ended between 0.54 % worse and 0.68 %
    better; with 1,000 USDC (132 more), between 0.31 % worse and 1.11 % better. Take the range and not an average: 8 of the 11
    windows end lower, and there selling early pays.
  - Not an option: no cut at all while a pool's spot is over 1 % away. Anybody could hold the stop back with one push, and in real
    falls it moved the return between −1.42 and +1.10 points.

  Measured on this rule at 85 % x2, `hand` and `ema` (1,000 USDC: `hand` only): one pool's TWAP 25 or 50 % too low for 30
  minutes, its spot right, at three moments of 11 recorded windows. Right prices: 19 recorded cells, each with `hand` and one of
  `ema` and `decay-90`. In the made falls spot and TWAP never part by 1 %, so they say nothing of A.
- **A price read too high for two reads or more is a price.** It makes a high, and the way back is a fall.
- **A provider that does not answer blinds it**, with no limit of time: without the vaults or the prices there is no read. The
  account neither buys nor sells, and ops is told (SP-07). Without the deposits it only sells.
- **The owner waits for the review that is reading.** A withdrawal and a Stop take their turn after it, as with every review. What
  the stop asks in it ends in 10 seconds, answered or not.
- **A pool with no weight and no TWAP counts at its spot price**, which one block can move. Whoever sent the account over the
  slack in its token can push that pool down at a read, and the account is short of something: nothing is sold for the hour of
  SP-07. It costs them what they sent and the push. It takes a pool whose oracle does not answer.
- **What a sale leaves under its gas can decide for a later deposit.** An owner who then takes out the rest has an account of that
  remainder. Over 0.10 USDC it is not an emptied one: it keeps its high, and a deposit starts as far under it.
- **What is worth less than its gas can keep a sale open.** At a share of 0 it stays in the account, and over 0.02 % of the
  volatile weight it still counts as over the limit: `selling` stays on and the account has a full review at every tick, with no
  quiet period, until its limit is over 0 or the rest is sold. It costs reads, not money. In the Lab it made one sale of 19
  reads last 54.
- An operator that runs without engine settings (`MAMORU_DEPTH` alone) turns no stop on, a strategy's own included. An account
  that had one neither buys nor sells until they are back (SP-06).
- An account with a bucket on another chain cannot have one: the remote bucket would keep its weight under a share of 0.

## Order to turn it on, and to go back

0. **The /ops console has its own copy of the settings and does not know this one yet**: it neither names a change of `stop` in
   the confirmation nor writes the accounts of a flag, and a version made from its form would leave `stop` out, which turns it
   off. A flip of the flag there writes no accounts: on keeps the list, off empties it, and on after off names nobody. It learns
   the three first. A new canary is already compared with what every account it touches runs, the ones that leave the old canary
   included.
1. The Worker and the operator of an environment run this code before any settings version of it has `stop`: the ones before
   refuse the whole version, and go on with the last one they accepted. Every account reports `not-named` or `not-set`.
2. `bun run operator:replay <sha> --unit mamoru-operator --dry-run` on the live state, once the commit is on main: the
   decisions of the accounts do not change with it off.
3. One account in the flag `automatic_stop`, with `/metrics` watched: `shareBps`, `selling`, `unread`, `readAt`, `highSince`.
4. To go back to code without it, the Worker alone included: first nobody in the flag or a version without `stop`, then the
   code. The accounts it held in Stable buy back.
5. A Worker that goes back alone, to code from before the flag or from before otto/mamoru#649 (which sends no list when nobody is
   named), turns nothing off: the operator does not get the list, holds the accounts under their last rule (SP-06), neither
   buys nor sells for them, and tells ops. To turn it off then, a settings version without `stop`.
