# 023: The automatic stop, a piece a strategy may have or not

Ticket: otto/mamoru#553, and otto/mamoru#649 for what had to close before one account has it. Related: #550 (the measure), #552
(exposure, spec 006), #617 (spec 019, the owner's choice), #618 (spec 020, `70 / 30`), #101 (spec 004, the Lab's CPPI).
Status: r7, 31 Dec 2026, after two reviews of r1, one of r2's book, one of r3, two of r4, two of r5 and two of r6. The rule of SP-06
is now checked against histories whose truth is known (SP-11), and not only against the cases that a review thought of. Built and **off
for every strategy and every account**. Turning it on is a later decision.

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
    With money that moved between the two, they are compared in proportion. The first read of a stop is one read. A
    restart does not begin the count again: the file has every read that counts (SP-06).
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
    that counts (SP-07): the same block again, an older one, or one with a part missing, decides nothing.
  - With `exposure` set (spec 006), **the smaller of the two is in force, not their product**: both are a part of the same
    weight.
- **SP-06** The operator keeps, while the stop of an account is on and no longer (`AccountState.stop`), the high, and of the last
  read what the account held, at which prices and what it was worth. **The account itself says what moved.** Nobody is asked who
  moved it, when or in which block: every answer to that can come late, be missing, or be taken back.
  - **The fall is the largest that any order of what moved allows.** While the account holds the same there is one: what the prices did
    to it. When it holds something else, nobody knows whether that moved before the prices or after, so the least they can have left
    counts: in a fall, what it held in the pools at any of those moments over the smallest account it can have been then; in a rise, the
    least it held in them over the largest one. What it held is what it had at the last read, that with what the engine traded since, and what it has
    now. What is not in the pools any more may have been sold after the fall, so the cash there was in it is without what that paid.
    Stable tokens count as cash here, and as what fell only when they are most of what did, or when the pools alone cannot have lost that
    much. What has its first price now was in the largest account too.
  - **What the operator knows that moved is in that least.** The USDC deposits that the observation read up to its own block, but for
    what the account's own operations brought to the Safe; what the harvests put in savings; what a withdrawal made here paid out, less
    what it took from savings; what the engine bought and sold. So a deposit next to a fall hides nothing of it, whenever it came, and
    next to a rise adds nothing to it. Nor does money that went out and came back in one interval. A harvest whose receipt is read a
    review late shows first as money out and then as money in, and the high ends where it was.
  - **What moved is one number**, what the account is worth less that least, known and unknown together: in which order things moved is
    not known, so no part of it says that the account was empty in between.
  - **Under the least, money went out, whatever took it and however little**: a withdrawal, through Mamoru or with another wallet, a
    fee, what a swap cost. The high goes down in proportion. So small movements never add up to a fall.
  - **Over it, up to 0.5 % of the account and 0.10 USDC, it is a gain**: fees and interest. More than that is money that came in, and
    raises the high in proportion. Beside something that is known to have moved no gain is counted: all of it is money. Beside an
    operation of the engine those 0.5 % are at the prices of before: what somebody sent then rose with the pools, or makes less of a
    fall, by as much of the 0.5 % as the prices moved.
  - **The account's own operations are never a loss.** The engine decides them on a read that counts and they land at once, before the
    prices move. So what the prices did is what they did to what it holds now, and what is off that, up to the same slack, is what the
    operations cost. Both are parts of the account that was left: a harvest beside them leaves less to fall. The least counts, as for
    anybody's, when more than that is off it, when the pools hold less than the engine had left in them or rose by more than that did,
    when an operation of the owner is beside it, when a review in between did not count (what the engine did then may have come after
    the fall), and when USDC came in beside one whose hash nobody has yet: that may be what it sold for. One that reverted moved
    nothing. One still on its way counts for the interval it was sent in, and one of a later block than the read for the next.
  - **A withdrawal in the same interval as a fall is not told apart from one before it.** The stop takes the worse of the two: it can
    see up to W / (V − W) more of a fall than there was, with W out of an account of V, and never less. An account of 1,000 with 300 in
    the pools, a fall of a tenth and then 600 out: 370 are left, and the stop reads them at 0.925 of their high, not at 0.97. It sells
    the pools to a share of 3,000 and not of 4,500: 27.75 more. The same if the 600 come back before the read. One that was only
    prepared changes nothing: that is the screen left open.
  - **No fall of a price makes the high again, whatever its size.** Only a new high, an account that a read saw emptied, and SP-08 do. An
    account is empty when a read finds nothing in it, under 0.10 USDC. One that holds something with no price is not empty, below.
  - A pool with no weight in the policy and no TWAP counts at the last one that was read, and at nothing if there never was one:
    never at its spot price, which one block can move. Its first TWAP is money that came in, not a rise. When such a token is all the
    account has, what it is worth is not known, and the account is not read (SP-07).
  - **It survives a restart, and a restart loses nothing.** Every read that counts is written before the engine acts on it. It is one
    write of the state of the operator for each full review of an account that has the stop on, and those come with a price that moved
    0.5 % or with something to do (#502): 39 ms with 20 made-up accounts of 200 operations each, 0.26 s with 100. **A read that cannot be written
    did not happen**: nothing of it stays in memory, the next one is measured from the last one that did, and the stop is not read.
  - The book is lost when it is missing, damaged, of another Safe or of another state of the chain, for an account whose stop was
    already on. Then nothing is bought or sold for it, ops is told, and it stays so until somebody sets a `rearmAt` later than that. It
    is found and told at the first review, whole or not. A stop turned on for the first time is told apart from this and starts from the
    value there is. No movement of money and no reorg loses a book.
  - **A book from before otto/mamoru#649** has no holdings, so it cannot be read: it is a lost one, as above. What else that version
    kept beside it (`came`) is dropped at the first review. No environment has one: the stop has never been on.
  - It is deleted when a stored settings version has no stop, when the flag no longer names the account, by the owner's `vault`,
    by a refused strategy and by Stop.
  - **When the settings, the flag or the choice are only not known, nobody turned it off.** (No pull was ever accepted, the
    operator started without the settings' URL, the setting is damaged, the choice is one this code does not know, the last pull
    had no list of accounts: a Worker from before the flag, or one that could not read its table.) The last
    rule is kept with the book. Under it the account is not read (`RISK_STOP_UNREAD`): it neither buys back nor sells, and ops
    is told. When they are known it goes on from the same high.
- **SP-07** **A read counts when it is whole and of a later block than the last one that did.** Whole: every vault, and the TWAP
  of every pool with weight. Any other changes nothing: no high, no share, no zero of `hand`, no sale, nothing of the "two in a row"
  of SP-05, and the next one that counts is measured from the last one that did. So a block read again, by a retry or after a
  restart, confirms nothing, and a read of an older one gives nothing back.
  - The stop asks the chain nothing of its own: no nonce, no receipt, no transfers. It has no waits and no hour in which it does not
    sell. What it needs is in the observation, or that review does not count.
  - **Not read is one rule, in `decide`** (`RISK_STOP_UNREAD`): only the way out in a depeg, an open release and the exit of a
    chain may be proposed. No sale, no entry, no re-range, no harvest. The owner's own withdrawal and Stop do not ask it.
  - **While it is not read and the prices fall** (they took 0.5 % of the account since the last read that counted), ops gets an alert
    of its own: "the stop is not protecting this account now", with for how long and how much. It repeats every 10 minutes in the
    first hour and every hour after it.
  - **30 minutes without a read that counts are told, whatever the reasons were and however they changed**: that the stop is not
    protecting the account. They are since the block of the last read that counted. An account that was quiet for an hour is told at the
    first review that fails: a little noise, for what is true by then. Neither alert waits for the file to be written.
  - **A review that ends before the stop is asked counts as not read**, and its reason is kept: the account could not be
    read, the review failed, its sessions could not be checked, a transaction prepared for its owner holds it. A review put off
    by the RPC budget and a quiet period of the gate do not: `readAt` (SP-09) says how old the last read is. It counts so from
    the moment the account is named: one whose first reviews all fail has no high yet, and is reported and told as any other.
  - While it sells or is not read, no quiet period of the gate stands in for a review. One that waits for a person (a lost book, a
    rule or a list that is not known) has its quiet periods until there is something to do; its first review, and the one that
    forgets a stop that was turned off, are something to do.
- **SP-08** The way back in is one parameter, `reentry`: `hand` (the high stays until `rearmAt` makes it again), `ema` (it is
  made again when every pool the stop cuts is back over its 7-day average, after one was under it), or `{ decayDays: N }` (it
  comes down to the current value over N days, and the floor with it: a fall that lasts can take more than the floor says from
  where the account was). `rearmAt` works with the three, once.
  - With the three, a share over 0 goes up and down with the value, by itself. Under `hand` **a share of 0 at two reads in a row**
    is the end: an account that went out whole does not go back in until somebody starts its high again, or it is emptied and
    money comes in. It is the share in force that is 0, not the limit alone: a share of 5 % kept by the 1/20 of SP-05 is none. Neither
    what its vault earns nor prices that come back over the old high while it was still selling do it.
    One read at 0 and a good one after it are not: the share comes back at the read after that.
  - **Under `decayDays` an old high sees less of a fall.** `d` days after a high the stop counts 1 − d/N of what the
    account is under it: with 90 days, half of a fall 45 days after the high, a ninth 80 days after it. When the N days are
    over, the high is the value there is. The words of the setting say it.
- **SP-09** `GET /metrics`, in the row that reports the strategy, `stop`: `{ off: <reason> }` without one (`not-set`,
  `not-named`, `refused`, `vault`, `strategy-unknown`, `strategy-unlisted`, `damaged`, or `unknown` when it could not tell).
  With one: the numbers, the high and since when, the floor, the share in force and since when, `selling` (the pools are being
  sold down to it), `readAt` (the block time of the last read that counted: all of this is of then), and `unread`, why the last
  one did not and since when none has, with `lost` when it waits for somebody. The Worker never takes a report it cannot read for
  no stop.

### Off

- **SP-10** Without a stop, the policy, the observation, its hash, the decision, the journal and the settings hash are the ones
  of main, byte for byte. `off-against-main.ts` compares them with main's own code. What changes with it off: `/metrics` has
  the field of SP-09, and the operator works out the reason for it.

### Checked against the truth

- **SP-11** `apps/mamoru-operator/test/stop-oracle.ts` makes histories at random, in a known order: prices, deposits that are seen,
  seen late or not at all, withdrawals through Mamoru or with another wallet, trades of the engine and of others, harvests, receipts
  that come late, first prices, reads that fail or lag, restarts, a disk that does not write. The operator runs over what it would see
  of them. The truth is one number, what the account is worth over its high, and **only a price moves it**. The share is worked out from
  it apart, from the text of this spec.
  - **Without tolerance**: it never buys when the true share is 0, and it never opens by itself an account that `hand` closed.
  - Everything else within the bounds of SP-06 and of the limits below. Outside of them it fails, with the seed and the shortest history
    that still does.
  - A purchase at a true 0 is counted apart, and not failed, in two cases, both in the limits: no read shows either. One is the gain of
    SP-06, money that nobody told and up to 0.5 % of the account, in one that is that near its floor. The other is two movements in one
    interval that hid each other. It is not what the operator worked out that says so, but what happened: in a fall, the pools held more
    at some moment than the reads and the engine say, or more than now with money that nobody told in the account, or such money came
    in after it; in a rise the other way.
  - What it does not make: one pool that moves without the other, a stable token off its price, a reorg, and a position that is moved.
    Those have tests by hand only.
  - There are two kinds. Most have anything in any order. The others have few movements between two reads, and one of them unseen and
    about as large as what SP-06 lets through: a fault at the edge of the 0.5 % showed once in 310,000 histories of the first kind,
    and once in the first 5,000 of the second.
  - A short run of both goes with the tests. The long one is by hand, as `stop-oracle.run.ts` says.

## Decisions

- **A deposit into an account at its floor waits in Stable** with the rest. It raises the high in proportion, so the account is
  as far under it as before. New money that bought in would make the owner's old loss part of a new purchase nobody asked for.
  Its owner chooses another strategy, or somebody starts the high again.
- **The holdings explain the account, not a list of what moved.** r2 to r5 recorded every transfer and every operation and tried to
  add them up to the balance. Each source of that sum can be late, partial or undone by a reorg, and each review found another way
  for a real fall to be held back, or for a wrong high. What the account holds is read whole, in one block, or not at all. What that
  rule cannot tell is written in the limits below.
- **No slack downwards, and one upwards.** A slack downwards would add small withdrawals and costs up to a fall. Without one upwards
  fees would be money that came in: tried in the Lab next to the engine's operations, it made up to 8.3 % of deposits nobody made,
  and runs that end up to 0.76 % lower.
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
- **What the rule on the holdings gives up.** It reads an account, not its history, so it cannot tell these. Each has its test:
  - **A deposit that a reorg takes back after the prices moved.** The high went up with it at one price and comes down without it at
    another. An account of 1,000 with 300 in the pools gets 1,000; the pools fall 30 %; the deposit is gone and somebody sends 50.
    The high is 1,005 where it should be 1,055, and the floor 42 lower: the 210 left in the pools have to fall 50 % before the
    account is at its floor, not 30 %. It takes a reorg of the deposit's block after a read, a fall in between, and it can only lower
    the high by what that fall made of the money that was never there.
  - **An account emptied and filled again between two reads is the same account.** Nobody saw it empty, so it keeps its high in
    proportion. Under `hand`, if it was out at a share of 0, it stays out until a person sets `rearmAt`.
  - **A loss that is not a price is money out.** A vault that loses value, at once or in many steps: the high goes down with it and
    the floor too, and the share stays. An account of 1,000 with 700 in a vault that loses a tenth has its high at 930 and its floor
    at 790, not 850. The stop does not sell for it, but for what the pools are then over the same share of a smaller account. The
    stop is for the prices of the pools; a depeg has its own way out.
  - **A range left and entered again between two reads, and the price back where it was.** Nothing says there was a fall. With 300 in a
    range of 6 % each side, 10 % down and back in five minutes with the range moved in between leaves 5 to 25 less, and the high goes
    down by that. The engine moves a range once a review, so it takes the owner's hand. A position nobody touched has no such case:
    what it is worth depends on the price alone, inside of its range and out of it.
- **The order of a price and a movement inside one interval is not known, and the stop takes the worst.** So it errs to Stable. Against
  a ledger that was told everything, in random histories of 20 reads with a movement of up to 5 % out or 20 % in at most of them, the
  distance to the floor is at most 0.05 % of the high too long, and 0.14 % too short. The large ones are all a large movement beside a
  large price in one interval, and it takes a read to see both: a price that moves 0.5 % brings a read (#502). They are:
  - a withdrawal next to a fall: up to W / (V − W) more of the fall (SP-06);
  - WETH or cbBTC sent by somebody next to a fall: as a fall it counts at most what the prices took from what was sent;
  - a sale with another wallet, or one of the engine that costs more than 0.5 % or that nobody can place (SP-06), next to a fall: the
    fall counts on what was sold too, whole. Half of 300 sold half way down a fall of a fifth reads as 6 %, and was 3 %;
  - a purchase of the engine that never landed and whose receipt is not read yet: the fall counts on what it was going to buy;
  - next to a harvest or a deposit, what the account earned by itself in that interval is money and not a gain: the high goes up by
    that, some cents.
- **What no read can tell.** Two movements that nobody told, or that cannot be told apart, in one interval and with the price moving
  between them. Each leaves the account as something else would have left it, so there is no rule that sees it:
  - bought with another wallet, or sent by somebody, down with the price, and sold again before the next read: neither read held it,
    so what it lost is money out and the high goes down with it. The same for money out with another wallet, or with a withdrawal whose
    outcome nobody read, and as much back unseen, or out of a token with no price, with a fall in the middle. **This is the one case where the stop can stay in the
    pools, or buy, at a share that should be 0.** It takes two movements that nobody told, on both sides of the fall, inside one
    interval;
  - the same the other way: money that nobody told, there for a rise and gone after it. The rise was on a larger account than any read
    says, and looks larger;
  - a price that goes and comes back between two reads, with a movement at the far end of it;
  - up to 0.5 % of the account and 0.10 USDC of what was lost, sent by a stranger in the same interval: it is taken for a gain.
- **Small movements in steps.** Those the operator knows are never a loss, however many: a hundred withdrawals through Mamoru of 4 USDC
  each, fifty harvests, sixty swaps leave the distance to the floor as it was. Of the others, the worst case is:
  - money that goes out with another wallet: never a loss either, at any size, while the account holds the rest as it was. Next to a
    trade with another wallet in the same interval, up to what the price moved in that interval on what was traded counts as a fall: 1.5
    USDC a read for 300 traded and a move of 0.5 %. It errs towards Stable;
  - money that comes in as something else than USDC, or that no read saw, up to 0.5 % of the account and 0.10 USDC a read: a gain.
    An account under its high takes it for a recovery, so **the floor is lower than it should be by at most what came in**, and never
    by more than 15 % of the account with a floor of 85 %. In an account of 940 under a high
    of 1,000: 30 USDC in ten steps, 27 lower; 400 in a hundred, 76. At its high there is no such gap: the high goes up with it.
- **What the account's own swaps cost is not in the fall the stop sees**, by the rule above, and the distance between the spot price a
  sale got and the TWAP is in that cost: up to 0.42 % of the account in a Lab window of 313 days. The high comes down by it, and the
  floor by 85 % of it, so the share can go down a step later. The published runs count it as a loss.
- **In a slow fall that costs money: 0.2 to 0.4 points of return.** Three windows were run again from eight starts an hour apart. In
  this one it costs at most of them: 1 December 2025 to 7 February 2026, 85 % x2, no money in or out, the mean of the eight. In
  points, and in USDC for each 1,000:

  | | `hand` | `ema` | `decayDays: 90` |
  |---|---|---|---|
  | Without the stop | −9.61 (−96.1) | −9.61 (−96.1) | −9.61 (−96.1) |
  | With it, told what moved: the published rule | −4.12 (−41.2) | −4.84 (−48.4) | −4.14 (−41.4) |
  | With it, as the operator reads it | −4.36 (−43.6) | −4.84 (−48.4) | −4.49 (−44.9) |
  | **What the stop saves** | +5.24 (+52.4) | +4.76 (+47.6) | +5.11 (+51.1) |
  | **What reading it from the holdings costs** | −0.24 (−2.4) | 0.00 (0.0) | −0.36 (−3.6) |
  | The same in the worst of the eight starts | −0.93 (−9.3) | 0.00 (0.0) | −0.64 (−6.4) |
  | All 22 recorded windows, mean: saves | +2.41 (+24.1) | +2.21 (+22.1) | +2.38 (+23.8) |
  | All 22 recorded windows, mean: costs | −0.01 (−0.1) | +0.03 (+0.3) | +0.03 (+0.3) |
  | One run of those 22, the ends of its cost | −0.69 to +1.29 (−6.9 to +12.9) | −0.05 to +0.93 (−0.5 to +9.3) | −1.24 to +2.43 (−12.4 to +24.3) |
  | The 21 made falls, mean: saves | +19.10 (+191.0) | +18.52 (+185.2) | +16.34 (+163.4) |
  | The 21 made falls, mean: costs | −0.02 (−0.2) | 0.00 (0.0) | 0.00 (0.0) |

  It is that cost and nothing else: with it counted as a fall, the 16 runs of `hand` and `decayDays: 90` behind this table end as
  the published ones to the cent. **What it buys**: the operator cannot tell what a swap cost from money that left with another
  wallet beside the swap. In four of the same eight starts the 30 % that goes out half way falls in the interval of a swap. Counted
  as a fall, it takes the share to 0 and everything is sold. Under `hand` the account stays out for the rest, 34 days, and under
  `decayDays: 90` for 31. That window kept falling, so there it ends 6 points higher by luck; in a rise it would miss it. The runs:
  `results/stop-holdings-2026-12-30.md` in spec 004.
- **What a stranger can do to it.** Nothing they send keeps it from selling, nor from buying. Up to 0.5 % of the account and 0.10 USDC
  a read it is a gain, and the case above: it costs them all of it, and the account keeps it. In an account just under its floor that is
  one step of the share at most, 5 % of what the pools may hold. As the token that is falling, sent in
  the same interval as the fall, it makes the fall look larger by at most what the prices took from what they sent, so the stop acts
  sooner. A token with no price, sent to an emptied account, keeps it not read: there is nothing in it to protect.
- **What can keep it from selling** is only a read that does not count: a vault or a TWAP that does not answer, a provider that is
  behind, a review that fails. There is no limit of time to it: while it lasts the account neither buys nor sells, ops is told in 30
  minutes, and at once when the prices fall (SP-07).
- **A price read too low for one read sells.** What goes down needs one read, because the stop is for falls. It sells one operation,
  and the next read decides (SP-05). Two wrong reads in a row are a fall: a false exit from the high sells the 30 % that is in the
  pools, 0.5 USDC of pool fees for an account of 1,000 (0.30 % in WETH, 0.05 % in cbBTC) and as much to buy back, plus gas and slippage,
  and under `hand` that share of 0 stays until somebody starts the high again. A vault rate read too low is not a price: it is money
  out, and in again at the next read, and the high ends where it was, or up to that much lower when it was under 0.5 %.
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
  - Those numbers are of the published rule. With the stop read from the holdings, the 132 of `hand` with 10,000 USDC were run again:
    A, the same 4 cut, and with right prices it held nothing back and cost nothing; B, 131 cut, as before, between 0.41 % worse and
    0.67 % better (0.40 % and 0.68 % before). The choice is the same one. `ema` and 1,000 USDC were not run again.
  - Not an option: no cut at all while a pool's spot is over 1 % away. Anybody could hold the stop back with one push, and in real
    falls it moved the return between −1.42 and +1.10 points.

  Measured on this rule at 85 % x2, `hand` and `ema` (1,000 USDC: `hand` only): one pool's TWAP 25 or 50 % too low for 30
  minutes, its spot right, at three moments of 11 recorded windows. Right prices: 19 recorded cells, each with `hand` and one of
  `ema` and `decay-90`. In the made falls spot and TWAP never part by 1 %, so they say nothing of A.
- **A price read too high for two reads or more is a price.** It makes a high, and the way back is a fall.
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
