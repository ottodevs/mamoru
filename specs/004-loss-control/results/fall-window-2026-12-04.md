# The fall of November 2026 as a Lab window, and what cuts it (Lab, 4 Dec 2026)

Ticket otto/mamoru#550, part of #101. Everything below is **measured** unless it says "reading". Raw sweeps:
`fall-window-2026-12-04/{hist,hist-controls,nov2026,nov-off7,nov-off14}.{json,md}` and `leg-stable*.json`; variants:
`variants/fall-window-2026-12-04.json` (eight), `variants/fall-window-top4-2026-12-04.json` (the start-offset runs) and
`variants/fall-window-leg-stable-2026-12-04.json` (the Stable pool alone).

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

## The Stable half of the proxy, and the correction for it

The sweep cannot run v8's vaults (#527), so the Stable half sits in the USDC/USDT 0.01% pool. On twelve windows that
pool returns between 0.00% and 0.53% on 5,000 USDC, about what a lending vault pays. On `nov2026` it returns **3.48%**
(179 USDC of fees on 5,000 from 6 Nov; 3.25% on 7,000; 3.10% on 8,500), 0.89% entering on 13 Nov and 3.21% on 20 Nov:
a few hours of very high volume that a 41-tick range catches or misses. A live v8 account holds none of that pool.

Left as it is, this pays the variants that hold more Stable for something v8 does not earn. The `nov2026` figures
below are therefore given twice: as simulated, and **corrected**: the Stable half's pool return taken out (its share
times the return of the pool alone at that size and start date, from `leg-stable*.json`) and a vault at 5% a year put
in. For the two rules that move money to Stable during the run (CPPI 85% and the staged exit) the share used is 85%,
an estimate: their corrected figures carry about half a point of doubt. The other windows are not corrected (the pool
there pays what a vault would, within 0.2 points).

## Results, 10,000 USDC

Return against idle USDC, %, and max drawdown, %.

### `nov2026`, three start dates, corrected

| Variant | 6 Nov | 13 Nov | 20 Nov | Mean |
|---|---|---|---|---|
| held mix 50/25/25 (Stable in a vault) | -8.15 | -6.75 | -4.06 | -6.32 |
| `v8w-live` | -12.59 | -9.79 | -5.91 | -9.43 |
| `static-70-15-15` | -7.78 | -5.79 | -2.49 | -5.35 |
| `cppi85-m2` | -6.40 | -4.49 | -3.71 | -4.87 |
| `staged-3-6-9-ema` | -6.92 | -3.17 | -5.20 | -5.10 |

`no-recentre` from 6 Nov: -16.12.

### `nov2026`, as simulated (Stable half in the USDC/USDT pool)

| Variant | 6 Nov | 13 Nov | 20 Nov | Mean |
|---|---|---|---|---|
| held mix 50/25/25 | -8.35 | -6.90 | -4.16 | -6.47 |
| `v8w-live` | -11.05 / 12.7 | -9.50 / 10.4 | -4.40 / 7.1 | -8.32 |
| `static-70-15-15` | -5.78 / 8.3 | -5.39 / 6.9 | -0.56 / 3.7 | -3.91 |
| `cppi85-m2` | -4.10 / 6.9 | -4.02 / 6.0 | -1.49 / 4.6 | -3.20 |
| `staged-3-6-9-ema` | -4.62 / 7.9 | -2.70 / 8.1 | -2.98 / 6.5 | -3.43 |

From 6 Nov only: `staged-5-10-15-ema` -5.78 / 10.1, `staged-9-10-11-ema` -6.54 / 10.4, `cppi75-m2` -8.28 / 10.8,
`no-recentre` -14.58 / 16.1. The drawdowns are as simulated; they were not corrected.

The corrected v8 account that enters on 6 Nov ends at -12.6%; the live accounts that entered that week ended between
-5.7% and -13.7% (they were on v7 until 26 Nov and part of their money sat idle on Monad).

### TEST, six windows

`nov2026` from 6 Nov corrected where a corrected figure exists; the other five windows as simulated.

| Variant | Mean | Crash (apr2025, feb2026, nov2026) | Calm and rally (may2025, jun2025, calm-2026-05) | Worst window |
|---|---|---|---|---|
| `v8w-live` | -2.52 | -5.90 | +0.87 | -12.59 |
| `static-70-15-15` | -1.50 | -3.60 | +0.60 | -7.78 |
| `cppi85-m2` | -1.29 | -3.12 | +0.53 | -6.40 |
| `staged-3-6-9-ema` | -2.13 | -3.96 | -0.31 | -6.92 |
| `no-recentre` | -3.70 | -8.13 | +0.73 | -16.12 |

As simulated, all eight (mean / crash / calm and rally / worst window / worst max DD / worst day):
`v8w-live` -2.26 / -5.39 / +0.87 / -11.05 / 12.7 / 6.6; `static-70-15-15` -1.17 / -2.93 / +0.60 / -5.78 / 8.3 / 4.0;
`cppi85-m2` -0.91 / -2.36 / +0.53 / -4.10 / 6.9 / 3.7; `cppi75-m2` -1.87 / -4.53 / +0.80 / -8.28 / 10.8 / 6.3;
`staged-3-6-9-ema` -1.75 / -3.19 / -0.31 / -4.62 / 7.9 / 3.4; `staged-5-10-15-ema` -2.16 / -4.19 / -0.13 / -5.78 /
10.1 / 5.2; `staged-9-10-11-ema` -2.36 / -4.78 / +0.06 / -6.54 / 10.4 / 5.2; `no-recentre` -3.44 / -7.62 / +0.73 /
-14.58 / 16.1 / 9.2.

### TRAIN, seven windows (mean return / worst max DD, as simulated)

`v8w-live` -0.52 / 8.4, `static-70-15-15` -0.25 / 5.1, `cppi85-m2` -0.44 / 5.1, `cppi75-m2` -0.78 / 8.2,
`staged-3-6-9-ema` -0.07 / 3.1, `staged-5-10-15-ema` -0.46 / 5.0, `staged-9-10-11-ema` -0.62 / 5.9,
`no-recentre` -0.35 / 8.9.

## Reading

Figures for `nov2026` are the corrected ones.

1. On the month-long fall the live rule loses more than every candidate but never re-centring (-12.6% against -16.1%;
   holding the token after a range exit below is worse still), and 4.4 points more than the held mix. It is not the
   worst in every fall: on feb2026 it is the best of the eight (+0.33%), and on apr2025 it ties `cppi75-m2` (-5.45%).
   Over the three crash windows its mean (-5.90%) is the worst but for never re-centring (-8.13%).
2. Holding less of the volatile buckets is what cuts the fall: over the three crash windows 70/15/15 loses 3.60%
   against 5.90% (a cut of 39%; 38% on `nov2026`), with the worst simulated drawdown a third lower (8.3% against
   12.7%), for 0.27 points a window in calm and rally. It is not better on every window: on feb2026 it ends 0.07 under
   the live rule.
3. On the short windows CPPI 85% x2 is the 70/15/15 control to within 0.2 points: its effect there is its lower
   exposure. On the month-long fall it adds 1.4 points entering on 6 Nov, 1.3 on 13 Nov, and loses 1.2 on 20 Nov
   (mean 0.5), with its own correction carrying half a point of doubt. "Equal or a little better than the control" is
   what the data carries.
4. `staged-3-6-9-ema` is the best on TRAIN (-0.07%). On this fall, among the four variants, it is second entering
   on 6 Nov, first on 13 Nov and third on 20 Nov, where it also ends 1.1 points under the held mix (mean -5.10%
   against -4.87% for CPPI 85%). It loses on the calm TEST windows (-1.57% on jun2025, -0.31% mean): the same whipsaw
   seen in October. The two wider staged exits are no better than the live rule outside this fall
   (`staged-9-10-11-ema`: TRAIN -0.62% against -0.52%, TEST as simulated -2.36% against -2.26%). Not candidates.
5. No variant turns the fall into a gain: entering on 6 Nov, with BTC -37% over the window, the best is -6.4% (CPPI
   85%, a corrected figure with half a point of doubt); as simulated it was -4.1%. Its mean over the three start dates
   is -4.9%, but the later two did not go through the whole fall.
6. A run-to-run gap under a point between two variants is noise: fee income of a narrow range depends on being in range
   in the few hours of the highest volume, in the volatile pools as in the Stable pool above.

## Not measured

- v8's vaults in the simulator itself: the correction above is arithmetic on the result, not a run with a vault.
- The live accounts' real paths: they changed policy on 26 Nov.
- CPPI across deposits and withdrawals, and what an account does after it reaches its floor (it stays in Stable for the
  rest of a 28-day window; nothing here says when it should come back).
- Any rule on more than one start date outside `nov2026`.
