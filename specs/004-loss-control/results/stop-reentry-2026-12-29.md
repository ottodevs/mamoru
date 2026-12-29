# The way back in of the automatic stop (otto/mamoru#553)

Question: an account that the automatic stop took out of the volatile pools, with its high fixed, stays in Stable. Which
rule should bring it back, and is the stop with that rule better than no stop?

## Answer

1. **Default recommended: `hand`** (floor 85 %, multiplier 2). It won the choice on TRAIN in both runs, and it is also the best
   of the seven on TEST. The best rule that needs nobody is `decay-90`; the worst are `decay-7`, `decay-14` and `ema`.
2. **No account reached its floor in any run**, with cbBTC falling up to 51 % and WETH up to 65 % inside the data. The share
   shrinks with the cushion and grows back by itself when the value recovers, so "stuck in Stable for ever" did not happen, and
   what `hand` costs once it does is **not measured here**.
3. **Better than no stop when it falls, worse when it rises.** TEST: -3.05 % against -6.29 % (plain), -3.00 % against -7.17 %
   (with flows), and half the drawdown. In a week that went up (may2025) it made 1.31 % against 3.37 %.
4. **Most of that is holding less, not the rule.** 70/15/15 with no stop makes -3.25 % and -4.02 % on TEST. Over it, `hand` adds
   0.20 points plain and 1.02 with flows, with 1.1 and 1.8 points less drawdown. The automatic rules add less, and plain only
   `decay-30` and `decay-60` add anything.

## Protocol, written before the runs

- **Rule under test**: floor 85 % of the high, multiplier 2 (the numbers of otto/mamoru#550). It is the production code:
  `stopStep`, `stopHighAt` and `decide`, through `EngineSettings.stop`, on the live mix (Stable 50, cbBTC 25, WETH 25) with
  the live settings. 10,000 USDC, a review at every sample.
- **Variants**: `none`; `static-70-15-15` (no stop, the exposure the stop has at its high: 30 %, the fair control);
  `hand` (the high never comes down); `ema` (it starts again when every volatile pool is back over its 7-day average);
  `decay-N` (it comes down to the current value over N days: 7, 14, 30, 60, 90).
- **Stable half**: a vault at 4 % a year (`vault` mode), what a v8 account holds. The Lab's own USDC/USDT pool (`lab` mode)
  runs for three variants only, to tie these runs to `fall-window-2026-12-04.md`.
- **Money in and out**: every `vault` run is done twice, plain and with flows: +25 % of the first deposit at a quarter of the
  run, −30 % of everything half way, +25 % at three quarters.
- **Measure**: a time-weighted index net of gas, so neither a deposit nor a withdrawal is a gain or a fall; its maximum
  drawdown; the mean part of the account in volatile pools; the part of the time with none; operations on volatile pools.
- **TRAIN** (choose): the TRAIN windows of `LAB_WINDOWS` that have cbBTC, and the hourly history from Oct and from Dec 2024
  to 31 Mar 2025. **TEST** (report): the TEST windows, `nov2026` also from three later days, and the hourly history from Apr,
  Aug and Dec 2025 to its end. The 16 months whole are a description: they hold both.
- **Choice, on TRAIN only**: among the rules that keep at least half of the drawdown cut of `hand` (mean over the cells),
  the highest mean return, where the windows and the hourly cells weigh the same. Under 0.10 points of difference: the one
  with fewer operations.
- **Known before**: `none`, `static-70-15-15` and the old Lab stop on `nov2026`, from #550. No re-entry rule had been run.

## Second run, written after reading the first and before running it

In the first run no account reached its floor: at 85 % x2 the largest drawdown of `hand` was 11.13 %, and the time with nothing
in volatile pools was the first entry and no more. It cannot say which rule brings an account back from the floor. So one more
run, on the hourly TRAIN and TEST cells, with **floor 90 % and multiplier 3**: the same 30 % at the high, and a floor that the
falls of these months do reach. Same measures and variants. **What it changes in the choice**: the default is the rule with the
highest TRAIN return as the mean of the two runs, among those that keep half of the drawdown cut of `hand` in both.

## Results

Return % (time-weighted, net of gas) and drawdown %, the mean of the windows and of the hourly cells at the same weight.
Raw rows, every cell and the scripts: `stop-2026-12-29/`.

| Variant | TRAIN plain | TRAIN flows | TRAIN drawdown | TEST plain | TEST flows | TEST drawdown plain / flows | TEST part in volatile pools | TEST worst drawdown |
|---|---|---|---|---|---|---|---|---|
| none | -2.53 | -3.10 | 8.76 / 8.90 | -6.29 | -7.17 | 13.69 / 14.24 | 48.33 | 23.45 |
| static-70-15-15 | -1.36 | -1.32 | 5.16 / 5.34 | -3.25 | -4.02 | 8.01 / 8.48 | 29.11 | 14.40 |
| **hand** | **-0.98** | **-1.21** | 4.55 / 4.84 | **-3.05** | **-3.00** | 6.96 / 6.71 | 25.63 | 11.13 |
| ema | -1.50 | -1.76 | 5.00 / 5.38 | -3.39 | -3.31 | 7.55 / 7.54 | 26.87 | 13.21 |
| decay-7 | -1.91 | -1.81 | 5.50 / 5.40 | -3.73 | -3.94 | 7.76 / 8.00 | 27.26 | 13.86 |
| decay-14 | -1.69 | -1.86 | 5.29 / 5.42 | -3.72 | -3.89 | 7.60 / 7.70 | 27.05 | 13.60 |
| decay-30 | -1.40 | -1.55 | 4.97 / 5.21 | -3.14 | -3.77 | 7.43 / 7.82 | 26.74 | 13.65 |
| decay-60 | -1.43 | -1.33 | 4.99 / 4.84 | -3.07 | -3.45 | 7.32 / 7.65 | 26.53 | 13.46 |
| decay-90 | -1.34 | -1.12 | 4.98 / 4.83 | -3.35 | -3.58 | 7.54 / 7.52 | 26.21 | 13.40 |

TEST cell by cell, plain, return / drawdown:

| Cell | none | static-70-15-15 | hand | decay-90 |
|---|---|---|---|---|
| apr2025 | -5.27 / 7.46 | -3.11 / 4.48 | -3.01 / 4.17 | -3.01 / 4.17 |
| may2025 | 3.37 / 0.72 | 2.04 / 0.43 | 1.31 / 0.37 | 1.31 / 0.37 |
| jun2025 | 0.76 / 5.90 | 0.60 / 3.52 | 0.51 / 3.28 | 0.52 / 3.29 |
| calm-2026-05 | -1.56 / 3.48 | -0.81 / 2.03 | -0.86 / 2.04 | -0.86 / 2.04 |
| feb2026 | -0.10 / 8.26 | -0.02 / 4.96 | -0.85 / 5.33 | -0.82 / 5.30 |
| nov2026 | -12.90 / 12.97 | -7.97 / 8.01 | -6.84 / 6.88 | -6.88 / 6.92 |
| nov2026 from 13 Nov | -10.22 / 10.25 | -6.06 / 6.08 | -4.51 / 4.51 | -4.54 / 4.54 |
| nov2026 from 20 Nov | -7.65 / 7.75 | -2.53 / 2.64 | -2.34 / 2.74 | -2.33 / 2.73 |
| nov2026 from 27 Nov | -4.34 / 5.65 | -2.59 / 3.40 | -2.47 / 3.27 | -2.47 / 3.27 |
| hourly, 1 Apr 2025 to 7 Feb 2026 | -1.87 / 20.31 | 0.23 / 12.74 | -0.40 / 11.13 | -1.26 / 12.63 |
| hourly, 1 Aug 2025 to 7 Feb 2026 | -13.85 / 23.34 | -7.16 / 12.91 | -6.58 / 10.39 | -7.42 / 12.28 |
| hourly, 1 Dec 2025 to 7 Feb 2026 | -9.40 / 17.70 | -5.75 / 10.59 | -5.00 / 9.40 | -5.04 / 9.47 |

The 16 months whole (holds TRAIN and TEST, a description), plain and with flows: none -9.14 and -9.68, static 0.38 and -1.35,
`hand` -0.93 and -1.97, `decay-90` 0.73 and -4.38. With floor 90 % x3 (hourly cells, mean of plain and flows), TRAIN / TEST:
none -5.19 / -9.13, static -2.49 / -4.85, `hand` -1.96 / -3.03, `decay-90` -2.14 / -4.62, `ema` -4.38 / -4.23.

**The choice.** First run, TRAIN return and part of the drawdown cut of `hand` that is kept: `hand` -1.09 (100 %), `decay-90`
-1.23 (95 %), `decay-60` -1.38 (95 %), `decay-30` -1.47 (91 %), `ema` -1.63 (88 %), `decay-14` -1.78 (84 %), `decay-7` -1.86
(82 %). Mean of the two runs: `hand` -1.53, `decay-90` -1.69, `decay-30` -2.19, `decay-60` -2.22, `decay-7` -2.48, `decay-14`
-2.55, `ema` -3.01.

## How far to trust it

- The second run was meant to reach the floor and did not: the largest drawdown of `hand` at 90 % x3 was 9.86 %, and the time
  out of the volatile pools was again the first entry only. The way back **from the floor** is tested in code, not in the Lab.
- The months of TEST end lower than they start. That favours the rule that never lowers its high. A deep fall that turns and
  then goes sideways would favour a rule that does, and the data has none that reaches the floor.
- The differences between the rules are small: 0.14 points between the first two on TRAIN, while moving the start of a window by
  one sample moves its return by up to 0.5 (spec 004). The order `hand`, `decay-90` holds in both runs on TRAIN; the order of the
  others changes between the two runs and is noise. The cells overlap, so they are not independent.
- The rule does not trade more: `hand` does fewer operations on volatile pools than no stop and than 70/15/15 (10,520, 15,654 and
  12,301 on TEST, plain).
- Tie to the published runs, on the Lab's own Stable pool, `nov2026`: none -11.04 and static -5.78, as before (-11.05, -5.78). The
  production rule makes -4.46 with 7.70 of drawdown, where the Lab's old CPPI made -4.10 and 6.92: steps of 5 %, the TWAP and
  sales in slices cost 0.36 points there.
- The Lab reviews at every sample and never misses one. Its falls have no jump between two samples as large as 1 / multiplier.
- Stable at 4 % a year is an assumption, equal for every variant and in favour of those that hold more of it.
- In the 16 months whole, `none` had operations refused by its session limits (525 plain, 1,034 with flows). No other run had any
  but the same variant on the Lab's own Stable pool (309).

## To repeat it

```
bun specs/004-loss-control/results/stop-2026-12-29/study.ts --jobs 5 --out runs-85x2.json
bun specs/004-loss-control/results/stop-2026-12-29/study.ts --jobs 5 --rule 9000x3 --cells "hourly 20" --out runs-90x3.json
bun specs/004-loss-control/results/stop-2026-12-29/score.ts runs-85x2.json runs-90x3.json
```
