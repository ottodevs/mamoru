# The way back in of the automatic stop (otto/mamoru#553)

Question: an account that the automatic stop took out of the volatile pools, with its high fixed, stays in Stable. Which
rule should bring it back, and is the stop with that rule better than no stop?

These are the numbers of the code as it is now (spec 023 r4). The first version of the rule sold in another way and was
measured too: "Before and after" has both.

## Answer

1. **On recorded prices the data does not tell `hand` and `decay-90` apart.** The rule written before the runs picks `decay-90`
   (floor 85 %, multiplier 2): TRAIN return, mean of the two runs, -1.64 % against -1.75 % of `hand`. The 0.11 points come from
   two hourly windows that overlap, the noise is up to 0.5, and with the first version the same rule picked `hand`. On TEST
   `hand` has the least drawdown of the seven in both runs. It has the best return at 90 % x3, and at 85 % x2 with flows; plain,
   at 85 % x2, `decay-60` makes -3.09 % against its -3.21 %.
2. **In made falls `hand` is the better of the two, and the older the high the more.** It loses less in 38 of 42 runs, and in
   the other four it loses 0.41 points more at most. Its loss hardly depends on the age of the high: three quarters lost in 20
   days cost it 12.6, 13.0 and 12.9 % with a high of 1, 46 and 81 days. The same fall costs `decay-90` 14.6, 21.6 and 24.1 %: its
   high has come down on the way, and its floor with it. In every fall that does not come back `hand` loses the least of
   the seven, or is within 0.01 of it.
3. **So, of these two, the numbers point to `hand`, with one condition: a person.** Under `hand` an account that went out whole
   stays out until somebody starts its high again. `decay-90` comes back by itself, 9 days later in the made fall with a new
   high that got there, though it ended no better for it: -14.4 % against -14.1 % with prices that came all the way back. The
   setting has no default, and this does not give it one.
4. **No account reached its floor on recorded prices**, measured now and not inferred: the nearest was 4.48 % of the high over
   it at 85 % x2, and 1.77 % at 90 % x3. The lowest share was 20 % and 10 %.
5. **Better than no stop when it falls, worse when it rises.** TEST, `decay-90`: -3.35 % against -6.29 % plain, -3.64 % against
   -7.17 % with flows, with half the drawdown. In a week that went up (may2025) 2.04 % against 3.37 %.
6. **On recorded prices most of that is holding less, not the rule.** 70/15/15 with no stop makes -3.25 % and -4.02 % on TEST.
   Over it, `decay-90` makes 0.10 points less plain and 0.38 more with flows, with 0.5 and 1.0 less drawdown; `hand` 0.04 and
   1.19 more, with 1.3 and 1.9 less. **The rule is worth it in falls deeper than the recorded ones**: with three quarters lost
   in 20 days, no stop loses 45.8 %, 70/15/15 29.5 %, `hand` 12.6 % and `decay-90` 14.6 %. When half is lost and
   all of it comes back, 70/15/15 ends between 0.9 points under `hand` and 1.4 over it, plain.

## Protocol

Written before the first runs. The rule of the choice has not changed since; what was added later says so.

- **Rule under test**: floor 85 % of the high, multiplier 2 (the numbers of otto/mamoru#550). It is the production code:
  `stopStep`, `stopSaleOf` and `decide`, through `EngineSettings.stop`, on the live mix (Stable 50, cbBTC 25, WETH 25) with
  the live settings. 10,000 USDC, a review at every sample.
- **Variants**: `none`; `static-70-15-15` (no stop, the exposure the stop has at its high: 30 %, the fair control);
  `hand` (the high never comes down); `ema` (it starts again when every volatile pool is back over its 7-day average);
  `decay-N` (it comes down to the current value over N days: 7, 14, 30, 60, 90).
- **Stable half**: a vault at 4 % a year (`vault` mode), what a v8 account holds. The Lab's own USDC/USDT pool (`lab` mode)
  runs for three variants only, to tie these runs to `fall-window-2026-12-04.md`.
- **Money in and out**: every `vault` run is done twice, plain and with flows: +25 % of the first deposit at a quarter of the
  run, −30 % of everything half way, +25 % at three quarters.
- **Measure**: a time-weighted index net of gas, so neither a deposit nor a withdrawal is a gain or a fall; its maximum
  drawdown; the mean part of the account in volatile pools; what the stop itself read (high, floor, share, zeros, sales).
- **TRAIN** (choose): the TRAIN windows of `LAB_WINDOWS` that have cbBTC, and the hourly history from Oct and from Dec 2024
  to 31 Mar 2025. **TEST** (report): the TEST windows, `nov2026` also from three later days, and the hourly history from Apr,
  Aug and Dec 2025 to its end. The 16 months whole are a description: they hold both.
- **Choice, on TRAIN only**: among the rules that keep at least half of the drawdown cut of `hand` (mean over the cells),
  the highest mean return, where the windows and the hourly cells weigh the same. Under 0.10 points of difference: the one
  with fewer operations.
- **Second run**, added after the first and before running it: hourly cells only, floor 90 % and multiplier 3, a floor that the
  falls of these months come nearer to. **The default is the rule with the highest TRAIN return as the mean of the two runs**,
  among those that keep half of the drawdown cut of `hand` in both.
- **Third run, forced falls**, added after the first review: made prices, both tokens lose half or three quarters in 20 days or
  in 12 hours, and then come back, stay, or go on down. They describe; they choose nothing.
- **The same falls with an old high**, added after the review of r3: 10 % down in two days after the high, flat from there, and
  the fall starts 45 or 80 days after the high. The return counts from the start of the run, so it has those 10 %.
- **Known before**: TEST had been read with the first version of the rule. The code changed because of the reviews, and because
  a sale of the stop took over 16 reviews in the hourly runs; no parameter was moved to improve a table.

## Results

Return and drawdown in %, time-weighted, net of gas, plain / with flows. The mean of the windows and the mean of the hourly
cells weigh the same. Raw rows, every cell and the scripts: `stop-2026-12-29/`.

Floor 85 %, multiplier 2:

| Variant | TRAIN return | TRAIN drawdown | TEST return | TEST drawdown | TEST part in volatile pools | TEST worst drawdown |
|---|---|---|---|---|---|---|
| none | -2.53 / -3.10 | 8.76 / 8.90 | -6.29 / -7.17 | 13.69 / 14.24 | 48.33 | 23.45 |
| static-70-15-15 | -1.36 / -1.32 | 5.16 / 5.34 | -3.25 / -4.02 | 8.01 / 8.48 | 29.11 | 14.40 |
| hand | -1.31 / -1.22 | 4.73 / 4.67 | -3.21 / -2.83 | 6.71 / 6.56 | 25.51 | 10.66 |
| ema | -1.14 / -1.47 | 5.32 / 5.42 | -3.49 / -3.50 | 7.60 / 7.30 | 27.14 | 12.90 |
| decay-7 | -1.18 / -1.29 | 4.89 / 5.30 | -3.34 / -3.71 | 7.65 / 7.97 | 28.31 | 13.43 |
| decay-14 | -1.90 / -1.34 | 5.51 / 5.16 | -3.61 / -3.42 | 7.69 / 7.68 | 27.83 | 13.24 |
| decay-30 | -1.16 / -0.81 | 4.97 / 4.65 | -3.51 / -3.55 | 7.79 / 7.72 | 27.10 | 13.33 |
| decay-60 | -0.94 / -0.86 | 4.58 / 4.66 | -3.09 / -3.24 | 7.49 / 7.46 | 26.70 | 12.71 |
| **decay-90** | -0.89 / -1.10 | 4.64 / 4.73 | -3.35 / -3.64 | 7.50 / 7.50 | 26.28 | 13.55 |

Floor 90 %, multiplier 3, hourly cells, mean of plain and with flows:

| Variant | TRAIN return | TRAIN drawdown | TEST return | TEST drawdown |
|---|---|---|---|---|
| none | -5.19 | 13.37 | -9.13 | 21.03 |
| static-70-15-15 | -2.49 | 7.92 | -4.85 | 12.48 |
| hand | -2.24 | 6.38 | -3.29 | 7.88 |
| ema | -2.99 | 7.43 | -4.04 | 9.87 |
| decay-7 | -2.85 | 8.27 | -4.50 | 12.03 |
| decay-14 | -4.20 | 8.27 | -4.62 | 11.29 |
| decay-30 | -3.75 | 7.55 | -4.14 | 11.17 |
| decay-60 | -3.08 | 6.99 | -4.68 | 10.51 |
| **decay-90** | -2.28 | 6.79 | -4.21 | 9.96 |

TEST cell by cell, 85 % x2, plain, return / drawdown:

| Cell | none | static-70-15-15 | hand | decay-90 |
|---|---|---|---|---|
| apr2025 | -5.27 / 7.46 | -3.11 / 4.48 | -2.87 / 4.07 | -2.78 / 4.02 |
| may2025 | 3.37 / 0.72 | 2.04 / 0.43 | 2.04 / 0.43 | 2.04 / 0.43 |
| jun2025 | 0.76 / 5.90 | 0.60 / 3.52 | 0.35 / 3.38 | 0.35 / 3.41 |
| calm-2026-05 | -1.56 / 3.48 | -0.81 / 2.03 | -0.75 / 1.95 | -0.75 / 1.95 |
| feb2026 | -0.10 / 8.26 | -0.02 / 4.96 | -0.41 / 4.58 | -0.64 / 4.10 |
| nov2026 | -12.90 / 12.97 | -7.97 / 8.01 | -5.92 / 5.94 | -5.68 / 6.00 |
| nov2026 from 13 Nov | -10.22 / 10.25 | -6.06 / 6.08 | -5.11 / 5.20 | -5.03 / 5.12 |
| nov2026 from 20 Nov | -7.65 / 7.75 | -2.53 / 2.64 | -3.28 / 3.46 | -3.28 / 3.46 |
| nov2026 from 27 Nov | -4.34 / 5.65 | -2.59 / 3.40 | -2.58 / 3.17 | -2.59 / 3.18 |
| hourly, 2025-04-01 to 7 Feb 2026 | -1.87 / 20.31 | 0.23 / 12.74 | -2.41 / 10.66 | -3.05 / 13.55 |
| hourly, 2025-08-01 to 7 Feb 2026 | -13.85 / 23.34 | -7.16 / 12.91 | -6.61 / 10.59 | -6.71 / 12.15 |
| hourly, 2025-12-01 to 7 Feb 2026 | -9.40 / 17.70 | -5.75 / 10.59 | -4.09 / 8.29 | -4.24 / 8.72 |

The 16 months whole (holds TRAIN and TEST, a description), plain and with flows: none -9.14 and -9.68, static 0.38 and -1.35,
`hand` 1.50 and 0.22, `decay-90` 2.02 and 0.70.

**The choice.** First run, mean TRAIN return and part of the drawdown cut of `hand` that is kept: `decay-60` -0.90 (102 %),
`decay-30` -0.99 (97 %), `decay-90` -0.99 (100 %), `decay-7` -1.24 (91 %), `hand` -1.26 (100 %), `ema` -1.31 (84 %), `decay-14`
-1.62 (85 %). The first three are within 0.10 and `decay-90` does the fewest operations. Mean of the two runs: `decay-90` -1.64,
`hand` -1.75, `decay-60` -1.99, `decay-7` -2.04, `ema` -2.15, `decay-30` -2.37, `decay-14` -2.91.

### Falls deeper than the recorded ones

Made prices, 85 % x2, plain: return / drawdown / lowest share. With flows the numbers are within 0.2 points for `hand` and
`decay-90`; `ema` loses 2.1 more where three quarters are lost in 12 hours and come back.

| Both tokens lose | none | static-70-15-15 | hand | ema | decay-30 | decay-90 |
|---|---|---|---|---|---|---|
| half in 20 days, back up in 40 days | -14.20 / 25.61 | -9.35 / 15.64 | -8.47 / 10.36 / 20 | -7.92 / 10.36 / 20 | -8.73 / 12.48 / 40 | -8.29 / 11.18 / 25 |
| half in 20 days, then flat | -25.25 / 26.31 | -15.14 / 16.10 | -9.69 / 10.53 / 20 | -9.97 / 10.84 / 20 | -11.93 / 12.86 / 40 | -10.60 / 11.39 / 25 |
| half in 20 days, then another third in 40 days | -37.48 / 38.35 | -23.67 / 24.32 | -11.86 / 12.35 / 10 | -12.10 / 12.76 / 10 | -19.50 / 20.23 / 40 | -14.53 / 15.16 / 25 |
| half in 12 hours, back up in 40 days | -20.72 / 24.91 | -10.49 / 15.05 | -10.70 / 12.42 / 10 | -8.49 / 12.42 / 10 | -10.84 / 12.58 / 10 | -11.04 / 12.42 / 10 |
| half in 12 hours, then flat | -23.94 / 24.96 | -13.97 / 15.09 | -11.41 / 12.42 / 10 | -11.84 / 12.81 / 10 | -11.84 / 12.68 / 10 | -11.40 / 12.42 / 10 |
| three quarters in 20 days, back up in 40 days | -31.11 / 45.60 | -17.88 / 29.70 | -12.00 / 13.38 / 5 | -11.55 / 13.38 / 5 | -11.38 / 18.87 / 30 | -12.36 / 15.19 / 10 |
| three quarters in 20 days, then flat | -45.75 / 46.52 | -29.52 / 30.39 | -12.64 / 13.44 / 5 | -13.00 / 13.86 / 5 | -18.50 / 19.37 / 30 | -14.60 / 15.34 / 10 |
| three quarters in 12 hours, back up in 40 days | -31.63 / 40.63 | -22.24 / 24.61 | -14.11 / 15.07 / 0 | -8.15 / 15.07 / 0 | -13.97 / 15.61 / 0 | -14.40 / 15.43 / 0 |
| three quarters in 12 hours, then flat | -39.90 / 40.65 | -23.79 / 24.62 | -14.11 / 15.07 / 0 | -14.60 / 15.52 / 0 | -14.93 / 15.74 / 0 | -14.57 / 15.43 / 0 |

- **In 20 days the stop follows the fall**: the share gets to 5 % and not to zero, because it sells as the cushion shrinks.
- **In 12 hours nothing trades while spot is away from its TWAP**, and a sale takes up to 17 hours. With half lost the floor
  holds. With three quarters it does not: the account went to 15.07 % under its high (`hand`), 15.17 % (`decay-90`).
- **After a zero**: `hand` does not come back in the run. `ema` is back in 9 days if prices rise and in 16 if they stay. `decay-90`
  in 9, `decay-60` in 5, `decay-30` in 2 and `decay-14` in one, in both cases, the last two before the pools were empty.
- The short decays forget the high while the fall goes on: with three quarters lost in 20 days and no way back, `decay-7` loses 26.9 %
  and `decay-14` 24.7 % where `hand` loses 12.6 %.

### The same falls, 45 and 80 days after the high

A setting that brings the high down sees less of a fall the older the high is: `decay-90` counts half of it 45 days after the
high, a ninth 80 days after it. Return / drawdown / lowest share, 85 % x2, plain:

| Days after the high: both tokens lose | none | static-70-15-15 | hand | ema | decay-30 | decay-90 |
|---|---|---|---|---|---|---|
| 45 days: half in 20 days, back up in 40 days | -15.15 / 29.16 | -8.62 / 17.84 | -9.12 / 10.99 / 15 | -9.80 / 12.41 / 20 | -6.75 / 14.68 / 40 | -8.72 / 14.57 / 45 |
| 45 days: half in 20 days, then flat | -28.12 / 29.82 | -16.97 / 18.26 | -10.35 / 11.12 / 15 | -11.82 / 12.88 / 20 | -13.87 / 15.05 / 40 | -13.80 / 14.91 / 45 |
| 45 days: half in 12 hours, then flat | -26.33 / 26.84 | -16.10 / 16.70 | -12.00 / 12.64 / 10 | -14.17 / 14.61 / 10 | -13.57 / 13.98 / 15 | -12.58 / 12.97 / 35 |
| 45 days: three quarters in 20 days, back up in 40 days | -25.39 / 48.24 | -13.79 / 31.48 | -12.02 / 13.56 / 5 | -13.19 / 15.20 / 5 | -10.19 / 20.74 / 30 | -14.46 / 22.16 / 35 |
| 45 days: three quarters in 20 days, then flat | -47.87 / 49.08 | -31.04 / 32.15 | -12.97 / 13.62 / 5 | -14.68 / 15.66 / 5 | -20.18 / 21.22 / 30 | -21.63 / 22.59 / 35 |
| 45 days: three quarters in 12 hours, then flat | -40.32 / 40.73 | -24.26 / 24.75 | -14.41 / 15.03 / 0 | -17.23 / 17.63 / 0 | -17.33 / 17.66 / 0 | -18.81 / 19.25 / 20 |
| 80 days: half in 20 days, back up in 40 days | -15.98 / 29.05 | -7.91 / 17.70 | -9.35 / 10.93 / 15 | -9.13 / 12.22 / 20 | -7.90 / 13.88 / 40 | -9.36 / 15.20 / 35 |
| 80 days: half in 20 days, then flat | -28.62 / 29.66 | -17.23 / 18.08 | -10.35 / 11.03 / 15 | -11.95 / 12.73 / 20 | -13.32 / 14.12 / 40 | -14.70 / 15.44 / 35 |
| 80 days: half in 12 hours, then flat | -25.74 / 26.78 | -15.59 / 16.32 | -11.77 / 12.42 / 10 | -13.36 / 14.10 / 10 | -13.00 / 13.63 / 15 | -14.24 / 14.96 / 50 |
| 80 days: three quarters in 20 days, back up in 40 days | -23.54 / 48.63 | -12.87 / 31.59 | -11.94 / 13.54 / 5 | -12.88 / 15.02 / 5 | -10.21 / 20.15 / 30 | -17.56 / 24.62 / 20 |
| 80 days: three quarters in 20 days, then flat | -48.33 / 49.09 | -31.23 / 31.96 | -12.94 / 13.56 / 5 | -14.79 / 15.51 / 5 | -19.79 / 20.50 / 30 | -24.14 / 24.75 / 20 |
| 80 days: three quarters in 12 hours, then flat | -40.13 / 40.95 | -23.88 / 24.56 | -14.72 / 15.33 / 0 | -17.36 / 18.05 / 0 | -16.30 / 16.89 / 0 | -20.91 / 21.58 / 50 |

- **`hand` sees all of the fall whatever the age**: its high was 46 and 81 days old when it started, and it loses as with a new
  one, 0.9 points more at most. It still loses least of the seven in the eight falls that do not come back.
- **An old high goes further through the floor when the fall is of hours.** With three quarters lost in 12 hours, 80 days after the
  high, `hand` got to 0.59 % of the high under its floor and `ema` to 1.96 %; with a new high, 0.07 % both.
- **`decay-90` lets the pools hold more on the way down.** With three quarters lost in 12 hours it never got to 0: its share was
  20 % at the lowest with a high of 46 days and 50 % with one of 81, and it lost 4.4 and 6.2 points more than `hand`. In 20 days,
  8.7 and 11.2 more.
- `decay-60` 45 days after the high is in the same place, -27.6 % where `hand` loses 13.0 %. After 80 days it has made its high
  again and loses 16.8 %. The short ones and `ema` had made theirs about a day before the fall, or less.
- **When the prices come all the way back the slow rule is not the best.** `decay-30` ends 1.4 to 2.4 points over `hand`, and with
  half lost so does 70/15/15 with no stop, by 0.5 and 1.4.
- With flows `hand` moves by 0.4 points at most and is still the first of the seven in the falls that do not come back. `decay-90`
  loses up to 2.5 more. `decay-30` is over `hand` only with the high of 81 days, by 1.3 and 0.2.

### Before and after

The first version sold through the ordinary reduce, with its band. This one sells by its own step down to the target, and what
raises the high or the share needs two reads in a row. Return and drawdown, 85 % x2, plain / with flows:

| Rule | TRAIN return, first version | now | TEST return, first version | now | TEST drawdown, first version | now |
|---|---|---|---|---|---|---|
| hand | -0.98 / -1.21 | -1.31 / -1.22 | -3.05 / -3.00 | -3.21 / -2.83 | 6.96 / 6.71 | 6.71 / 6.56 |
| ema | -1.50 / -1.76 | -1.14 / -1.47 | -3.39 / -3.31 | -3.49 / -3.50 | 7.55 / 7.54 | 7.60 / 7.30 |
| decay-7 | -1.91 / -1.81 | -1.18 / -1.29 | -3.73 / -3.94 | -3.34 / -3.71 | 7.76 / 8.00 | 7.65 / 7.97 |
| decay-14 | -1.69 / -1.86 | -1.90 / -1.34 | -3.72 / -3.89 | -3.61 / -3.42 | 7.60 / 7.70 | 7.69 / 7.68 |
| decay-30 | -1.40 / -1.55 | -1.16 / -0.81 | -3.14 / -3.77 | -3.51 / -3.55 | 7.43 / 7.82 | 7.79 / 7.72 |
| decay-60 | -1.43 / -1.33 | -0.94 / -0.86 | -3.07 / -3.45 | -3.09 / -3.24 | 7.32 / 7.65 | 7.49 / 7.46 |
| decay-90 | -1.34 / -1.12 | -0.89 / -1.10 | -3.35 / -3.58 | -3.35 / -3.64 | 7.54 / 7.52 | 7.50 / 7.50 |

**What the second read costs**, on the same code with and without it (TRAIN and TEST cells, 85 % x2):

| Rule | TRAIN return, without | with | TEST return, without | with | TEST drawdown, without | with |
|---|---|---|---|---|---|---|
| hand | -1.34 / -1.22 | -1.31 / -1.22 | -3.02 / -2.61 | -3.21 / -2.83 | 6.78 / 6.57 | 6.71 / 6.56 |
| ema | -1.65 / -1.36 | -1.14 / -1.47 | -3.19 / -3.38 | -3.49 / -3.50 | 7.13 / 7.27 | 7.60 / 7.30 |
| decay-7 | -1.24 / -1.34 | -1.18 / -1.29 | -3.63 / -3.44 | -3.34 / -3.71 | 7.87 / 7.82 | 7.65 / 7.97 |
| decay-14 | -1.86 / -1.29 | -1.90 / -1.34 | -3.64 / -3.50 | -3.61 / -3.42 | 7.70 / 7.62 | 7.69 / 7.68 |
| decay-30 | -1.16 / -0.83 | -1.16 / -0.81 | -3.72 / -3.47 | -3.51 / -3.55 | 8.03 / 7.68 | 7.79 / 7.72 |
| decay-60 | -0.93 / -0.84 | -0.94 / -0.86 | -3.51 / -3.34 | -3.09 / -3.24 | 7.39 / 7.18 | 7.49 / 7.46 |
| decay-90 | -1.21 / -0.87 | -0.89 / -1.10 | -3.45 / -3.07 | -3.35 / -3.64 | 7.45 / 7.11 | 7.50 / 7.50 |

(Rows of r3, the version it was measured on.)

- For `hand` it costs 0.2 points of return on TEST and nothing on TRAIN; its drawdown is 0.07 and 0.01 lower. For the others
  the difference goes both ways, up to 0.57, and the mean of the seven is 0.04 worse. In the forced falls `hand` moves by 0.01 at most.
- What it buys is not in these tables: the Lab has no wrong read, and what the second read stops is one wrong read.
- Without it the first run would have chosen `decay-60`. One more sign that the order of the rules is inside the noise.

**What r4 changes**: one low read no longer takes the share of `hand` to 0 for good, and two reads that agree on a higher share
end the sale in hand. 328 of the 330 runs with a stop at 85 % x2 are the same to the last digit, and so are the 126 made falls of
r3; the other two move by 0.02 points at most. At 90 % x3, whose share moves more, 22 of 75 move, by 0.6 at most. The choice does
not move.

## What the stop did

| | 85 % x2, 44 runs a rule | 90 % x3, 10 runs a rule | Made falls, 18 runs a rule | With an old high, 24 runs a rule |
|---|---|---|---|---|
| Most over the limit at a read, % of the account | 2.83 | 4.17 | 9.81 | 11.43 |
| Longest sale, reads in a row | 15 | 18 | 17 | 54 |
| Moves of the share in a run, mean, `hand` / `decay-90` | 10 / 9 | 39 / 30 | 10 / 17 | 11 / 11 |
| Runs that reached zero | 0 | 0 | 24 of 126 | 20 of 168 |

The sale of 54 reads (`decay-30`, with flows, three quarters in 12 hours) had 0.23 % of the account left after 19. The rest is one
small position a read, and then a remainder worth less than its gas, which keeps the sale open while the limit is 0.

## How far to trust it

- The months of TEST end lower than they start. That favours the rule that never lowers its high.
- The differences between the rules are small, and moving the start of a window by one sample moves its return by up to 0.5
  points (spec 004). `hand` against `decay-90` on TEST is under 0.25 points in 20 of 24 runs; one hourly run with flows makes
  3.41 of the difference. The hourly cells overlap, so they are not independent.
- The rule does not trade more than no stop: 10,925 operations on volatile pools with `hand` and 11,969 with `decay-90` on TEST,
  plain, against 15,654 with none and 12,301 with 70/15/15.
- Tie to the published runs, on the Lab's own Stable pool, `nov2026`: none -11.04 and static -5.78, as before (-11.05, -5.78). The
  production rule makes -3.87 with 6.77 of drawdown, where the Lab's old CPPI made -4.10 and 6.92.
- The Lab reviews at every sample, never misses one and never reads a wrong price. The operator can do all three.
- It runs the v2 policy with its USDC/USDT pool made into a vault, not the vault path of v8.
- Stable at 4 % a year is an assumption, equal for every variant and in favour of those that hold more of it.
- The session limits refused operations in the 16 months of `none` (525 plain, 1,034 with flows, 309 on the Lab's own Stable
  pool), and in three made falls with flows (`none` 521, `ema` 425, `decay-60` 422): all of those three into WETH, weeks after
  the fall. None was a sale of the stop.

## To repeat it

```
bun specs/004-loss-control/results/stop-2026-12-29/study.ts --jobs 4 --out runs-85x2.json
bun specs/004-loss-control/results/stop-2026-12-29/study.ts --jobs 4 --rule 9000x3 --cells "hourly 20" --out runs-90x3.json
bun specs/004-loss-control/results/stop-2026-12-29/study.ts --jobs 4 --cells forced --out runs-forced.json
bun specs/004-loss-control/results/stop-2026-12-29/score.ts runs-85x2.json runs-90x3.json runs-forced.json
```

The rows of `none` and `static-70-15-15`, but for the falls with an old high, are the ones of r3: with the stop off no decision
changed (`specs/023-automatic-stop/off-against-main.ts`). The tables of `score.ts` are in `stop-2026-12-29/tables.md`. The run without
the second read is the code of r3 with three expressions of `stopStep` changed; its rows are not in the repo.
