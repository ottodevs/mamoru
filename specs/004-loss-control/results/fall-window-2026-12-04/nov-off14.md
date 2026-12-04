### TEST

| Window | Regime | Deposit | Variant | Return % | vs hold % | Max DD % | Worst day % | Ops | Gas | Fees | Out of range % |
|---|---|---|---|---|---|---|---|---|---|---|---|
| nov2026 | crash | 10000 | v8w-live | -4.40 | -0.24 | 7.15 | 5.71 | 850 | 5.88 | 418.40 | 0.73 |
| nov2026 | crash | 10000 | staged-3-6-9-ema | -2.98 | 1.18 | 6.47 | 3.51 | 419 | 3.08 | 328.28 | 0.19 |
| nov2026 | crash | 10000 | cppi85-m2 | -1.49 | 2.67 | 4.62 | 3.80 | 652 | 4.65 | 368.01 | 0.46 |
| nov2026 | crash | 10000 | static-70-15-15 | -0.56 | 1.96 | 3.72 | 3.37 | 556 | 3.79 | 371.31 | 0.98 |

### Per split

| Split | Deposit | Variant | Windows | Mean return % | Mean vs hold % | Worst return % | Worst max DD % | Worst day % | Ops | Gas |
|---|---|---|---|---|---|---|---|---|---|---|
| test | 10000 | v8w-live | 1 | -4.40 | -0.24 | -4.40 | 7.15 | 5.71 | 850 | 5.88 |
| test | 10000 | staged-3-6-9-ema | 1 | -2.98 | 1.18 | -2.98 | 6.47 | 3.51 | 419 | 3.08 |
| test | 10000 | cppi85-m2 | 1 | -1.49 | 2.67 | -1.49 | 4.62 | 3.80 | 652 | 4.65 |
| test | 10000 | static-70-15-15 | 1 | -0.56 | 1.96 | -0.56 | 3.72 | 3.37 | 556 | 3.79 |

### Ranked by net yield (vs hold, after gas)

| Split | Deposit | Rank | Variant | Mean vs hold % | Mean return % | Worst return % | Worst max DD % |
|---|---|---|---|---|---|---|---|
| test | 10000 | 1 | cppi85-m2 | 2.67 | -1.49 | -1.49 | 4.62 |
| test | 10000 | 2 | static-70-15-15 | 1.96 | -0.56 | -0.56 | 3.72 |
| test | 10000 | 3 | staged-3-6-9-ema | 1.18 | -2.98 | -2.98 | 6.47 |
| test | 10000 | 4 | v8w-live | -0.24 | -4.40 | -4.40 | 7.15 |
