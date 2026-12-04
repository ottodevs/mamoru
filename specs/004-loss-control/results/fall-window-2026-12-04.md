# The fall of November 2026 as a Lab window, and what cuts it (Lab, 4 Dec 2026)

Ticket otto/mamoru#550, part of #101. Everything below is **measured** unless it says "reading". Raw sweeps:
`fall-window-2026-12-04/{hist,hist-controls,nov2026,nov-off7,nov-off14}.{json,md}`; variants:
`variants/fall-window-2026-12-04.json` (eight) and `variants/fall-window-top4-2026-12-04.json` (the start-offset runs).

## Question

Live accounts fell 8.8% against idle USDC from 6 Nov to 4 Dec 2026 (ETH -31%, BTC -37%). Which rule that `decide`
already has would have cut that, without paying it back in calm and rally windows?

## What changed in the Lab first

- **Window `nov2026`** (TEST, crash): 6 Nov 2026 00:00 UTC to 4 Dec 2026 20:00 UTC, 4,153 samples every 10 minutes,
  dataset `base-2026-11-fall-10m.json`. Base left two seconds a block on 5 Nov 2026 (#445), so the window names its
  first and last sampled block (53,664,000 and 66,120,000, step 3,000); `windowBlocks` returns them as they are. Every
  other window keeps the two-second rule. The start offset counts 300 blocks a minute on such a window.
- **The baseline runs the live re-range settings**, through the sweep's `engine` (#406): lazy, 100 ticks or 25% of the
  width past the edge for 30 minutes, any distance after 6 hours, 2 a week, cost test off, depth sizing 30/500/5, cap
  10,000. Earlier baselines ran the eager trigger.
- Weights are v8's (Stable 50 / WETH-USDC 25 / USDC-cbBTC 25) on `conservador-live-v2`: the sweep does not run v8's
  vaults (#527), so the Stable half sits in the USDC/USDT pool. The volatile buckets, which is what is compared, are v8's.

## Variants

Six named in the ticket before any run, two controls added after the first six ran on the twelve older windows and
before `nov2026` was run on anything:

| Name | What |
|---|---|
| `v8w-live` | the baseline above |
| `no-recentre` | `range.adjust: off`: a position that leaves its range is left there |
| `staged-3-6-9-ema`, `staged-5-10-15-ema`, `staged-9-10-11-ema` | staged exit of a bucket on a fall from its 7-day high, re-entry over the 7-day EMA |
| `cppi85-m2` | CPPI, floor 85% of the account's high, multiplier 2 |
| `static-70-15-15` (control) | weights 70/15/15 and no rule: CPPI 85% x2 holds 30% in the volatile buckets at the high |
| `cppi75-m2` (control) | CPPI, floor 75%: starts at the full 50% and cuts from the first fall |

## Results, 10,000 USDC

Return against idle USDC, %, and max drawdown, %.

### `nov2026`, three start dates

| Variant | 6 Nov | 13 Nov | 20 Nov | Mean |
|---|---|---|---|---|
| held mix 50/25/25 | -8.35 | -6.90 | -4.16 | -6.47 |
| `v8w-live` | -11.05 / 12.7 | -9.50 / 10.4 | -4.40 / 7.1 | -8.32 |
| `static-70-15-15` | -5.78 / 8.3 | -5.39 / 6.9 | -0.56 / 3.7 | -3.91 |
| `cppi85-m2` | -4.10 / 6.9 | -4.02 / 6.0 | -1.49 / 4.6 | -3.20 |
| `staged-3-6-9-ema` | -4.62 / 7.9 | -2.70 / 8.1 | -2.98 / 6.5 | -3.43 |

From 6 Nov only: `staged-5-10-15-ema` -5.78 / 10.1, `staged-9-10-11-ema` -6.54 / 10.4, `cppi75-m2` -8.28 / 10.8,
`no-recentre` -14.58 / 16.1.

The simulated v8 account that enters on 6 Nov ends at -11.0%; the live accounts that entered that week ended between
-5.7% and -13.7% (they were on v7 until 26 Nov and part of their money sat idle on Monad).

### TEST, six windows

| Variant | Mean | Crash (apr2025, feb2026, nov2026) | Calm and rally (may2025, jun2025, calm-2026-05) | Worst window | Worst max DD | Worst day |
|---|---|---|---|---|---|---|
| `v8w-live` | -2.26 | -5.39 | +0.87 | -11.05 | 12.7 | 6.6 |
| `static-70-15-15` | -1.17 | -2.93 | +0.60 | -5.78 | 8.3 | 4.0 |
| `cppi85-m2` | -0.91 | -2.36 | +0.53 | -4.10 | 6.9 | 3.7 |
| `cppi75-m2` | -1.87 | -4.53 | +0.80 | -8.28 | 10.8 | 6.3 |
| `staged-3-6-9-ema` | -1.75 | -3.19 | -0.31 | -4.62 | 7.9 | 3.4 |
| `staged-5-10-15-ema` | -2.16 | -4.19 | -0.13 | -5.78 | 10.1 | 5.2 |
| `staged-9-10-11-ema` | -2.36 | -4.78 | +0.06 | -6.54 | 10.4 | 5.2 |
| `no-recentre` | -3.44 | -7.62 | +0.73 | -14.58 | 16.1 | 9.2 |

### TRAIN, seven windows (mean return / worst max DD)

`v8w-live` -0.52 / 8.4, `static-70-15-15` -0.25 / 5.1, `cppi85-m2` -0.44 / 5.1, `cppi75-m2` -0.78 / 8.2,
`staged-3-6-9-ema` -0.07 / 3.1, `staged-5-10-15-ema` -0.46 / 5.0, `staged-9-10-11-ema` -0.62 / 5.9,
`no-recentre` -0.35 / 8.9.

## Reading

1. On the month-long fall the live rule loses more than every candidate but never re-centring (-11.0% against -14.6%;
   holding the token after a range exit below is worse still), and 2.7 points more than the held mix. It is not the
   worst in every fall: on feb2026 it is the best of the eight (+0.33%), and on apr2025 it ties `cppi75-m2` (-5.45%).
   Over the three crash windows its mean (-5.39%) is the worst but for never re-centring (-7.62%).
2. Holding less of the volatile buckets is what cuts the fall: over the three crash windows 70/15/15 loses 2.93%
   against 5.39% (a cut of 46%; 48% on `nov2026`), with the worst drawdown a third lower (8.3% against 12.7%), for 0.27
   points a window in calm and rally. It is not better on every window: on feb2026 it ends 0.07 under the live rule.
3. On the short windows CPPI 85% x2 is the 70/15/15 control to within 0.2 points: its effect there is its lower
   exposure. On the month-long fall it adds 1.7 points entering on 6 Nov, 1.4 on 13 Nov, and loses 0.9 on 20 Nov, and
   its worst drawdown is 6.9% against 8.3%. Fee income of a 2000-tick range depends on being in range in the hours of
   the highest volume (the control collected 371 USDC in the 20 Nov run against 418 for the baseline with 5,000 in the
   pools), so a gap under a point between two variants on one run is inside that noise. "Equal or a little better than
   the control" is what the data carries.
4. `staged-3-6-9-ema` is the best on TRAIN (-0.07%) and one of the three best on this fall (second on 6 Nov, first on
   13 Nov, third on 20 Nov; mean -3.43% against -3.20% for CPPI 85%), and it loses on the calm TEST windows (-1.57% on
   jun2025, -0.31% mean): the same whipsaw seen in October. The two wider staged exits are no better than the live rule
   outside this fall (`staged-9-10-11-ema`: TRAIN -0.62% against -0.52%, TEST -2.36% against -2.26%). Not candidates.
5. No variant turns the fall into a gain: with BTC -37% the best measured is -4%.

## Not measured

- v8's vaults (the Stable half earns pool fees here, not lending yield).
- The live accounts' real paths: they changed policy on 26 Nov.
- CPPI across deposits and withdrawals, and what an account does after it reaches its floor (it stays in Stable for the
  rest of a 28-day window; nothing here says when it should come back).
- Any rule on more than one start date outside `nov2026`.
