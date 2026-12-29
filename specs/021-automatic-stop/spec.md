# 021: The automatic stop, a piece a strategy may have or not

Ticket: otto/mamoru#553. Related: #550 (the measure), #552 (exposure, spec 006), #617 (spec 019, the owner's choice), #618
(spec 020, `70 / 30`), #101 (spec 004, the Lab's CPPI).
Status: r1, 29 Dec 2026. Built and **off for every strategy and every account**. Turning it on is a later decision.

**One sentence:** a strategy that has the stop holds in volatile pools at most `multiplier` times what the account is worth
over a floor, the floor being a part of the highest value the account reached, and Stable takes the rest.

It uses the sessions already signed: it only asks for less of what the policy allows. No contract, grant or approval changes.

## Requirements

### Who has one

- **SP-01** `STRATEGY_STOP` (`packages/policy/src/strategy.ts`) says it for each strategy: `refused`, `admitted`, or a stop of
  its own. A strategy that is not in the table is refused. Today: `100% vault`, `70 / 30`, and every policy with a bucket on
  another chain or without a Stable bucket are refused; v2, v4, v5 and v8 are admitted; none has its own.
- **SP-02** The engine setting `stop: { floorBps, multiplier, reentry, rearmAt? } | null` (spec 006, per environment or
  canary, validated, a change of it is a risky one) gives the numbers. Absent: what the strategy says.
- **SP-03** One function decides, `stopOf`: **the table says whether there may be a stop, and where there may be, the setting
  says which.** A setting never turns on a stop that the table refuses; `null` turns off one the strategy has of its own.
- **SP-04** The owner's `vault` wins over both, as over every setting (spec 019 ST-07).

### The rule

- **SP-05** Share in force = `multiplier` × (value − floor) over the volatile weight of the policy, at most all of it, down to
  a step of 5 %. Value and prices at the TWAP: one block neither makes a high nor sells. With 85 % and 2 on v8, whose
  volatile weight is 50 %: 30 % of the account at the high, nothing from 15 % under it. At share 0 the pool positions close
  whole, whatever their size; the sales go in the slices of `exposure`.
- **SP-06** The operator keeps the high of an account while its stop is on and no longer (`AccountState.stopBook`), with the
  block it was read at. A deposit raises it and a withdrawal lowers it in proportion, each counted once, savings apart: what a
  harvest puts in savings left the part the policy manages. It survives a restart. Turned off and on again, it starts from the
  value there is then. One that is missing, cannot be read, is of another Safe, is from the future or is out of proportion to
  what the account holds starts again from the current value, with an alert, and sells nothing.
- **SP-07** When the value or the money in and out was not read up to the block of the review, the high does not move, the stop
  sells nothing, and nothing is bought into what it cuts. After 30 minutes, one alert. The lists of deposits and of mints an
  account keeps are capped (200 rows; the smallest deposit and the newest mint go first), so a full one may miss a row since
  the last read: then the transfers are read from the chain from that block on, and with no answer the read has failed. A
  row that may be missing is never a flow of 0.
- **SP-08** The way back in is one parameter, `reentry`: `hand` (the high stays until `rearmAt` starts it again), `ema` (it
  starts again when every pool the stop cuts is back over its 7-day average, after one was under it), or `{ decayDays: N }`
  (it comes down to the current value over N days). `rearmAt` works with the three.
- **SP-09** `GET /metrics`, in the row that reports the strategy: `stop`, null without one; else the numbers, the high and the
  floor in USDC, the share in force and since when, why the high last started again, and what it cannot read since when.

### Off

- **SP-10** Without a stop, the policy, the observation, its hash, the decision and the settings hash are the ones of before,
  byte for byte.

## The default way back in

**`hand`, with floor 85 % and multiplier 2** (`specs/004-loss-control/results/stop-reentry-2026-12-29.md`). It was the best of seven
on TRAIN in two runs and on TEST. The share grows back by itself as the value recovers; only the high waits for somebody, with
`rearmAt`. Who wants nobody in the loop takes `{ decayDays: 90 }`, the second. Not `ema`, nor a decay of 14 days or less.

Two things the Lab says and a decision to turn it on needs:

- Most of what the stop saves in a fall comes from holding 30 % in volatile pools instead of 50 %, which a lower share gives with
  no rule at all. On TEST: no stop -6.29 %, 70/15/15 without a stop -3.25 %, the stop -3.05 %. When it rises, it earns less.
- No account reached its floor in 16 months with falls of 51 % in cbBTC and 65 % in WETH, so how long one would wait there under
  `hand` is not measured. `hand` needs somebody who looks: `/metrics` has the share in force and since when.

## Limits, to know before turning it on

- **It is no guarantee of the floor.** The volatile side falling more than 1 / `multiplier` between two trades goes through it.
- **It looks when the account is reviewed**: at once when a price leaves a range, else once an hour (#502).
- **It waits when nothing trades**: while the spot price is away from its TWAP (`EHG_PRICE_DIVERGENCE`), in a freeze, without
  relayer gas or with a session used up. A crash of minutes is over before it sells.
- **It sells low and buys back higher** in a fall that turns. That is its price; the Lab run has the number.
- `rearmAt` is part of the setting: it starts again the high of every account the setting reaches, not of one. For one account,
  a canary.
- Volatile tokens (not USDC) sent straight to the Safe read as a gain, and a transaction of the owner outside the app as a fall.
- Each review with the stop on reads the deposits up to its block: one more `eth_getLogs`.
- While that read fails the account buys nothing into its pools (SP-07).
- An operator that runs without engine settings (`MAMORU_DEPTH` alone) runs no stop, a strategy's own included.
- An account with a bucket on another chain cannot have one: the remote bucket would keep its weight under a share of 0.
