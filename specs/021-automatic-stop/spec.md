# 021: The automatic stop, a piece a strategy may have or not

Ticket: otto/mamoru#553. Related: #550 (the measure), #552 (exposure, spec 006), #617 (spec 019, the owner's choice), #618
(spec 020, `70 / 30`), #101 (spec 004, the Lab's CPPI).
Status: r2, 29 Dec 2026, after two reviews of r1. Built and **off for every strategy and every account**. Turning it on is a
later decision.

**One sentence:** a strategy that has the stop lets its volatile pools hold `multiplier` times what the account is worth over a
floor, the floor being a part of the highest value the account reached; at each read, what they hold over that is sold.

**It is a limit that is acted on at each read, not a promise about the loss.** What the pools lose between two reads is lost
whole. With floor 85 % and multiplier 2, on v8 at its high:

| The pools fall this much between two reads | The account loses at most |
|---|---|
| 5 % | 1.6 % |
| 20 % | 6.3 % |
| 47 % | 15 %: it is at its floor |
| more than 47 % | it goes through the floor |

It uses the sessions already signed: it only asks for less of what the policy allows. No contract, grant or approval changes.

## Requirements

### Who has one

- **SP-01** `STRATEGY_STOP` (`packages/policy/src/stop.ts`) says it for each strategy: `refused`, `admitted`, or a stop of its
  own. A strategy that is not in the table has none. Today: `100% vault`, `70 / 30`, and every policy with a bucket on another
  chain or without a Stable bucket are refused; v2, v4, v5 and v8 are admitted; none has its own.
- **SP-02** The engine setting `stop: { floorBps, multiplier, reentry, rearmAt? } | null` (spec 006, per environment or
  canary, validated) gives the numbers. Absent: what the strategy says. Every change of it that changes the rule of any
  strategy is a risky one and is named in the confirmation, a `rearmAt` that is taken away included. The confirmation says
  what the stop does at a read, and the fall between two reads that goes through the floor.
- **SP-03** One function decides, `stopRuleOf`, and it gives the rule or the reason there is none: **the table says whether
  there may be a stop, and where there may be, the setting says which.** A setting never turns on a stop that the table
  refuses; `null` turns off one the strategy has of its own. Numbers that are not right, and a strategy nobody knows, are no
  stop, and the reason is said (SP-09).
- **SP-04** The owner's `vault` wins over both, as over every setting (spec 019 ST-07).

### The rule

- **SP-05** Limit = `multiplier` × (value − floor). The share in force is that limit over the volatile weight of the policy,
  down to a step of 5 %. Value and prices at the TWAP (30 minutes): one block neither makes a high nor sells. With 85 % and 2
  on v8, whose volatile weight is 50 %: 30 % of the account at the high, nothing from 14 to 15 % under it.
  - The share goes down when the limit is 1/20 under it, and up when the limit is 1/20 over the next step, so a price at the
    edge of a step does not flip it.
  - When the share goes down, every pool the stop cuts is sold to its target. The 5-point band of the ordinary rebalance does
    not apply. The same when the pools hold 1/20 over the limit without a move of the share. So once the sale is
    done the multiplier in force is at most 2.11 where 2 is set.
  - The sale is a step of its own (`stopSaleOf`), one operation a review: the pool most over its target first; in it, the
    token already in the account, and only what is over; then its largest position. What is left under the cost of its gas
    stays. A pool that cannot take a sale now keeps no other one waiting. Until it is done it is the only thing that sells.
  - While it sells, no USDC buys into what it cuts. A token already held may go back into its range: the other way, a sale
    that waits and a range that waits would hold each other.
  - At share 0 the positions close whole, whatever their size. The sales go in the slices of `exposure`.
- **SP-06** The operator keeps, while the stop of an account is on and no longer (`AccountState.stop`), the high and a book of
  what moved. A deposit raises the high and a withdrawal lowers it in proportion, so neither is read as a gain or as a fall.
  - Every arrival of USDC is recorded when the look for deposits finds it, apart from the lists that have a cap, and counted
    once, by transaction. One that a reorg drops is taken back. Every withdrawal is counted once, by operation, whenever its
    block becomes known. They are taken in the order of the chain: an account emptied between two reads starts a new high with
    what comes in next, and what dust lost on the way says nothing of it.
  - Savings are apart. A withdrawal's part of them is what its receipt says was redeemed. A harvest that goes to savings left
    the part the policy manages.
  - **No loss makes the high again, whatever its size.** Only a new high, an account that was emptied, and SP-08 do.
  - It survives a restart. The file is written before the engine acts, on any change of the share and any movement, and on each
    0.1 % the high rises: a crash loses less than that of it. A file that cannot be written: the stop is not read.
  - The book is lost when it is missing, damaged, of another Safe or of another state of the chain, for an account whose stop
    was already on. Then nothing is bought or sold for it, ops is told, and it stays so until somebody sets a `rearmAt` later
    than that. A stop turned on for the first time is told apart from this and starts from the value there is.
  - It is deleted when a stored settings version has no stop, by the owner's `vault`, by a refused strategy and by Stop. When
    the settings or the choice are only not known, no stop runs, ops is told once, and the book is kept for when they are.
- **SP-07** A read is believed when it adds up: the last read, plus what is known to have moved, plus or minus what the prices
  can have done to what each pool held, plus or minus 1 % of the account and the smallest entry. One that does not add up is
  not a price. Neither is one with a part that was not read (a vault, a TWAP, the deposits up to its block), or of an older
  block than the last.
  - **Not read is one rule, in `decide`** (`RISK_STOP_UNREAD`): only the way out in a depeg, an open release and the exit of a
    chain may be proposed. No sale, no entry, no re-range, no harvest. The owner's own withdrawal and Stop do not ask it.
  - A difference is told to ops at once. A receipt that comes later explains it. If nothing has in an hour, it counts as money
    that came in or went out: the high moves in proportion and the share stays.
  - A withdrawal on its way is that too, but only while the account is lower than at the last read, and for an hour at most.
  - **While it is not read and the prices fall** (the pools have lost 0.5 % of the account since the last read that added up),
    ops gets another alert, apart: "the stop is not protecting this account now", with for how long and how much. It repeats
    every 10 minutes in the first hour and every hour after it.
  - Any other reason not to read that lasts 30 minutes is told once.
- **SP-08** The way back in is one parameter, `reentry`: `hand` (the high stays until `rearmAt` makes it again), `ema` (it is
  made again when every pool the stop cuts is back over its 7-day average, after one was under it), or `{ decayDays: N }` (it
  comes down to the current value over N days). `rearmAt` works with the three, once.
  - With the three, a share over 0 goes up and down with the value, by itself. Under `hand` a share of 0 is the end: an
    account that went out whole does not go back in until somebody starts its high again, however much its vault earns.
- **SP-09** `GET /metrics`, in the row that reports the strategy, `stop`: `{ off: <reason> }` without one (`not-set`,
  `refused`, `vault`, `strategy-unknown`, `strategy-unlisted`, `damaged`, or `unknown` when it could not tell). With one: the
  numbers, the high and since when, the floor, the share in force and since when, and `unread`, why it is not read and since
  when, with `lost` when it waits for somebody. The Worker never takes a report it cannot read for no stop.

### Off

- **SP-10** Without a stop, the policy, the observation, its hash, the decision, the journal and the settings hash are the ones
  of main, byte for byte. `off-against-main.ts` compares them with main's own code. What changes with it off: `/metrics` has
  the field of SP-09, and the operator works out the reason for it.

## Decisions

- **A deposit into an account at its floor waits in Stable** with the rest. It raises the high in proportion, so the account is
  as far under it as before. New money that bought in would make the owner's old loss part of a new purchase nobody asked for.
  Its owner chooses another strategy, or somebody starts the high again.
- **No block hash and no Safe nonce are read.** A reorg and a transaction made outside the app show as money that does not add
  up, which SP-07 already refuses. A nonce that moves alone (a signer changed) would blind the stop for nothing.
- **`rearmAt` reaches every account of the setting.** For one account, a canary.

## The default way back in

Measured in `specs/004-loss-control/results/stop-reentry-2026-12-29.md`. The runs on r1 chose `hand`. r2 sells in another way
(SP-05), so they are being run again; until that table is there, no default is recommended.

## Limits, to know before turning it on

- **It acts on what it reads, when it reads.** An account is read when the price of a pool moved about 0.5 % since the last
  read, else once an hour (#502); with the RPC budget of the hour spent, every 15 minutes. The value is at the 30-minute TWAP,
  so a fast fall is seen late, and nothing trades while the spot price is over 1 % away from it (`EHG_PRICE_DIVERGENCE`), in a
  freeze, without relayer gas or with a session used up. A crash of minutes is over before it sells.
- **It sells low and buys back higher** in a fall that turns. That is its price; the Lab runs have the number.
- **Money that leaves by another way, under 1 % of the account and 0.10 USDC per read, passes as a fall.** The high stays where
  it was, so the share is lower than it should be: 1 % taken so is 2 points of the account less in the pools with multiplier
  2. It errs towards Stable. Over that, the stop is not read for up to an hour.
- **A stranger can blind it for an hour** by sending the account over 1 % of its value in a token of its pools. It costs them
  that money, which the account keeps, each time. Ops is told at once, and apart if the prices fall meanwhile. USDC sent does
  not do it: it is counted.
- **A provider that does not answer blinds it** too. While it does, the account neither buys nor sells.
- An operator that runs without engine settings (`MAMORU_DEPTH` alone) runs no stop, a strategy's own included.
- An account with a bucket on another chain cannot have one: the remote bucket would keep its weight under a share of 0.

## Order to turn it on, and to go back

1. The Worker and the operator of an environment run this code before any settings version of it has `stop`: the ones before
   refuse the whole version, and go on with the last one they accepted.
2. `bun run operator:replay <sha> --unit mamoru-operator --dry-run` on the live state, once the commit is on main: the
   decisions of the accounts do not change with it off.
3. One account by a canary, with `/metrics` watched: `share`, `unread`, `highSince`.
4. To go back to code without it: first a version without `stop`, then the code. The accounts it held in Stable buy back.
