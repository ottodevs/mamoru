# The automatic stop read from the account's own holdings: the runs of 29 Dec again

Ticket: otto/mamoru#649. The rule: spec 023, SP-06. The published runs: `stop-reentry-2026-12-29.md`.

In the published runs the Lab tells the rule what moved: each deposit and each withdrawal, and nothing else, so what a swap costs is a
loss. The operator is told less. Its book works out from what the account holds, at two sets of prices, what the prices did, and takes
the rest for money. Here the same runs are read by that book, the code of the operator itself (`nextStop`), which is told the engine's
operations and nothing of the money. The question is how far the two end from each other.

85 % x2, `hand`, `ema` and `decayDays: 90`, 10,000 USDC, all 43 windows: the 22 recorded and the 21 made falls. Each with no money in
or out, and with a quarter more at a quarter of the run, 30 % out half way and another quarter at three quarters.

## What comes out

| Runs | Number | The same end to the cent | Return, points: mean and range | Deepest fall, points | The same lowest share | Out as cost, bps of the account | Largest gain of a read, % of the slack |
|---|---|---|---|---|---|---|---|
| recorded, hand | 44 | 21 | -0.009 (-0.691 to 1.290) | 0.007 (-0.501 to 0.458) | 41 | 3.224 to 33.730 | 0.918 to 52.002 |
| recorded, ema | 44 | 28 | 0.025 (-0.047 to 0.930) | -0.003 (-0.129 to 0.043) | 44 | 1.935 to 31.343 | 0.918 to 61.518 |
| recorded, decay-90 | 44 | 26 | 0.031 (-1.236 to 2.433) | -0.005 (-0.892 to 0.775) | 42 | 3.224 to 41.650 | 0.918 to 51.272 |
| made, hand | 42 | 11 | -0.024 (-0.292 to 0.198) | 0.029 (-0.011 to 0.289) | 42 | 5.615 to 10.038 | 0.080 to 0.089 |
| made, ema | 42 | 16 | 0.002 (-0.070 to 0.215) | 0.008 (-0.030 to 0.051) | 42 | 7.861 to 31.943 | 0.079 to 0.089 |
| made, decay-90 | 42 | 1 | 0.003 (-0.590 to 0.747) | 0.007 (-0.027 to 0.044) | 42 | 6.538 to 11.653 | 0.070 to 0.089 |

258 runs, 799,830 reads. All of them were read, and none found money that nobody had moved.

Return and deepest fall are of the time-weighted index, the measure of the published runs, which the book has no part in. A plus in
the last one is a deeper fall.

- **On average the two rules end the same**: 0.03 points apart at most, in either direction, in each of the six groups. 103 of the
  258 runs end the same to the cent.
- **One run can end far from its pair**: from 1.24 points lower to 2.43 higher. The share moves in steps of 5 %, and one step taken a
  read sooner or later changes the rest of the run.
- **In the made falls it is a little lower more often than higher** (71 of 126 runs, 26 higher), by hundredths: the floor is lower by
  what the swaps cost, so the account holds a little more while the price falls.
- What the swaps cost, all that this rule takes off the high, was 0.42 % of the account at most, in 313 days.

## Chance or bias

One start says little: under one and the same rule, eight starts a sample apart end up to 1.8 points from each other. So both rules were
run from eight starts (ten minutes apart in November 2026, an hour in the others), in three windows where the new one ended lower above.

| Window | Way back | Money | Told, points | Holdings, points | Difference: mean (each start) | Starts lower, higher |
|---|---|---|---|---|---|---|
| nov2026 | hand | none | -6.27 to -5.90 | -6.33 to -5.86 | -0.007 (-0.42, -0.07, 0.01, 0.00, 0.06, 0.37, -0.01, -0.00) | 4, 4 |
| nov2026 | hand | in and out | -6.23 to -5.59 | -6.28 to -5.59 | -0.030 (-0.01, -0.05, 0.00, -0.08, -0.00, -0.05, 0.01, -0.05) | 6, 1 |
| nov2026 | decay-90 | none | -6.47 to -5.51 | -6.47 to -5.51 | 0.013 (0.11, -0.02, -0.00, 0.00, 0.02, 0.00, 0.00, -0.00) | 3, 2 |
| nov2026 | decay-90 | in and out | -6.53 to -5.63 | -6.54 to -5.63 | 0.033 (0.04, 0.01, 0.00, 0.00, -0.21, -0.01, 0.45, -0.03) | 3, 4 |
| hourly 2024-12-01 to 2025-03-31 | hand | none | -4.13 to -2.46 | -4.14 to -2.46 | 0.005 (0.05, 0.00, 0.00, 0.00, 0.00, 0.02, -0.03, 0.00) | 1, 3 |
| hourly 2024-12-01 to 2025-03-31 | hand | in and out | -4.08 to -2.62 | -4.07 to -2.62 | 0.007 (0.00, 0.00, 0.00, 0.01, 0.00, -0.04, 0.08, -0.00) | 2, 4 |
| hourly 2024-12-01 to 2025-03-31 | decay-90 | none | -4.12 to -2.32 | -4.12 to -2.18 | -0.108 (-1.24, 0.08, 0.00, -0.09, 0.01, 0.00, 0.00, 0.38) | 2, 4 |
| hourly 2024-12-01 to 2025-03-31 | decay-90 | in and out | -3.91 to -2.65 | -3.91 to -2.22 | 0.091 (-0.08, 0.00, 0.00, 0.30, -0.03, 0.00, 0.00, 0.53) | 2, 4 |
| hourly 2025-12-01 to the end | hand | none | -4.45 to -3.81 | -4.83 to -3.31 | -0.239 (-0.69, -0.93, -0.40, -0.46, 0.98, -0.46, 0.03, 0.03) | 5, 3 |
| hourly 2025-12-01 to the end | hand | in and out | -4.73 to -3.90 | -4.68 to -3.99 | -0.039 (0.20, -0.00, 0.04, 0.05, -0.23, 0.08, -0.09, -0.36) | 4, 4 |
| hourly 2025-12-01 to the end | decay-90 | none | -4.52 to -3.39 | -4.74 to -3.39 | -0.357 (-0.45, -0.48, -0.37, -0.64, 0.00, -0.64, -0.14, -0.13) | 7, 0 |
| hourly 2025-12-01 to the end | decay-90 | in and out | -5.11 to -4.01 | -4.97 to -4.01 | 0.036 (0.05, -0.07, -0.00, 0.29, 0.02, 0.00, 0.00, 0.00) | 2, 4 |
| hourly 2025-12-01 to the end | ema | none | -5.01 to -4.63 | -5.01 to -4.63 | 0.000 (0.00, 0.00, 0.00, 0.00, 0.00, 0.00, 0.00, 0.00) | 0, 1 |
| hourly 2025-12-01 to the end | ema | in and out | -4.86 to -4.11 | -4.86 to -4.11 | -0.006 (0.00, 0.00, 0.00, 0.00, -0.04, 0.00, 0.00, 0.00) | 1, 0 |

- November 2026 and December 2024 to March 2025: the −1.24 and the −0.42 are one start each. Of the others some are higher and some
  lower, and the means are within 0.11 points of zero.
- **December 2025 to the end, no money in or out: it is a cost of this rule, not of the start.** `decay-90` ends lower at seven of
  eight starts and `hand` at five.

The cause is what the engine's own swaps cost. The published rule counts it as a fall, this one as money that left. With one line in
`movesSince` (`flowSince` now) that counts it as a fall (`if (by.engine && !by.owner && moved < 0n) return [known]`, not in the code), the 16 runs of
that window with no money in or out end as the published ones to the cent.

That line has a price. The book cannot tell the cost of a swap from money that left with another wallet beside it. With money in and
out, the 30 % that leaves half way falls in the interval of a swap at four of the eight starts. Those runs sell everything: under
`hand` the share stays at 0 for the rest, 34 days, and under `decay-90` for 31. They end near +2 %, because that window kept falling.

What the stop saves and what this reading costs, the means of the eight starts, in points and in USDC for each 1,000:

| Window | Way back | Money | Without the stop | Told | Holdings | The stop saves | This reading costs |
|---|---|---|---|---|---|---|---|
| hourly 2025-12-01 to the end | hand | none | -9.61 (-96.1) | -4.12 (-41.2) | -4.36 (-43.6) | 5.24 (52.4) | -0.24 (-2.4) |
| hourly 2025-12-01 to the end | hand | in and out | -9.59 (-95.9) | -4.29 (-42.9) | -4.33 (-43.3) | 5.26 (52.6) | -0.04 (-0.4) |
| hourly 2025-12-01 to the end | decay-90 | none | -9.61 (-96.1) | -4.14 (-41.4) | -4.49 (-44.9) | 5.11 (51.1) | -0.36 (-3.6) |
| hourly 2025-12-01 to the end | decay-90 | in and out | -9.59 (-95.9) | -4.59 (-45.9) | -4.55 (-45.5) | 5.04 (50.4) | 0.04 (0.4) |
| hourly 2025-12-01 to the end | ema | none | -9.61 (-96.1) | -4.84 (-48.4) | -4.84 (-48.4) | 4.76 (47.6) | 0.00 (0.0) |
| hourly 2025-12-01 to the end | ema | in and out | -9.59 (-95.9) | -4.56 (-45.6) | -4.57 (-45.7) | 5.03 (50.3) | -0.01 (-0.1) |

## The rule after the reviews of `d0374fa4f`

The rule was written again after these runs: the least of every order in place of the two values, one net movement, every read
written (spec 023, r7). The Lab has no reads that fail, no restarts, no receipts and no list of deposits, and in it the engine's
operations are the only thing that moves the holdings but at three reads, so little of that can show here. Read again by it:

- **The table above does not change**: its 48 runs (eight starts, three ways back, with and without money in and out) end the same to
  the cent.
- Of the wide table, six windows (`feb2026`, `mar2025`, `nov2026`, October 2024 to March 2025, and two made falls), 36 runs and 89,142
  reads: 34 end the same to the cent, and two, with money in and out, by 0.05 and 0.10 USDC of 11,226. None found money that nobody
  had moved. The other 37 windows were not run again.

## The windows with the most fees

The book takes a gain for fees up to 0.5 % of the account and 0.10 USDC between two reads. The two windows with the most fees a day:

| Window | Fees a day, % of the deposit | Fees in all, % | Largest gain of a read, bps of the account | The same, % of the slack | Swaps cost, bps | Operations |
|---|---|---|---|---|---|---|
| feb2026 | 0.311 | 2.17 | 12.13 | 24.20 | 13.03 | 439 |
| mar2025 | 0.151 | 1.06 | 1.58 | 3.15 | 5.81 | 501 |

These are the `hand` runs with no money in or out. The largest gain of all the runs is in another window, April 2025 to the end under
`ema`: 30.8 bps, 62 % of the slack. No read of the 799,830 went over it.

## How far to trust it

- The Lab trades at the prices of the read a trade was decided on, and lands it in the next block. The operator lands within its
  deadline, near those prices by its minimum output. A trade that lands elsewhere in between was only tested, not measured.
- It reads at every sample and never fails to. What the book does with a read that fails is in the operator's tests.
- The deposits and the withdrawal are large, 25 and 30 %. Small ones in steps are in the operator's tests (spec 023, Limits).
- 90 % x3 and the other values of `decayDays` were not made again.
- The machine was under heavy load, and some windows were paused and went on later. The Lab does not read the clock, so its figures
  do not depend on it. The seconds in its log do, and none is given here.

## To repeat it

```
bun specs/004-loss-control/results/stop-holdings-2026-12-30/study.ts --jobs 1 --out runs.json
bun specs/004-loss-control/results/stop-holdings-2026-12-30/study.ts --tables runs.json
bun specs/004-loss-control/results/stop-holdings-2026-12-30/study.ts --jobs 1 --only hand,decay-90 --moved 8 --cells "hourly 2024-12-01 to 2025-03-31|hourly 2025-12-01 to the end|nov2026" --starts starts.json
bun specs/004-loss-control/results/stop-holdings-2026-12-30/study.ts --jobs 1 --only none,ema --moved 8 --cells "hourly 2025-12-01 to the end" --starts more.json
bun specs/004-loss-control/results/stop-holdings-2026-12-30/study.ts --pairs starts.json
```

`starts.json` here has the rows of both.
