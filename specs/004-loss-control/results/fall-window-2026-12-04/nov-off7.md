### TEST

| Window | Regime | Deposit | Variant | Return % | vs hold % | Max DD % | Worst day % | Ops | Gas | Fees | Out of range % |
|---|---|---|---|---|---|---|---|---|---|---|---|
| nov2026 | crash | 10000 | v8w-live | -9.50 | -2.60 | 10.43 | 6.69 | 1301 | 9.03 | 279.55 | 3.64 |
| nov2026 | crash | 10000 | staged-3-6-9-ema | -2.70 | 4.20 | 8.06 | 3.77 | 497 | 3.64 | 504.73 | 0.44 |
| nov2026 | crash | 10000 | cppi85-m2 | -4.02 | 2.88 | 5.96 | 3.74 | 745 | 5.13 | 260.20 | 0.84 |
| nov2026 | crash | 10000 | static-70-15-15 | -5.39 | -1.22 | 6.95 | 4.74 | 942 | 6.68 | 209.03 | 2.35 |

### Per split

| Split | Deposit | Variant | Windows | Mean return % | Mean vs hold % | Worst return % | Worst max DD % | Worst day % | Ops | Gas |
|---|---|---|---|---|---|---|---|---|---|---|
| test | 10000 | v8w-live | 1 | -9.50 | -2.60 | -9.50 | 10.43 | 6.69 | 1301 | 9.03 |
| test | 10000 | staged-3-6-9-ema | 1 | -2.70 | 4.20 | -2.70 | 8.06 | 3.77 | 497 | 3.64 |
| test | 10000 | cppi85-m2 | 1 | -4.02 | 2.88 | -4.02 | 5.96 | 3.74 | 745 | 5.13 |
| test | 10000 | static-70-15-15 | 1 | -5.39 | -1.22 | -5.39 | 6.95 | 4.74 | 942 | 6.68 |

### Ranked by net yield (vs hold, after gas)

| Split | Deposit | Rank | Variant | Mean vs hold % | Mean return % | Worst return % | Worst max DD % |
|---|---|---|---|---|---|---|---|
| test | 10000 | 1 | staged-3-6-9-ema | 4.20 | -2.70 | -2.70 | 8.06 |
| test | 10000 | 2 | cppi85-m2 | 2.88 | -4.02 | -4.02 | 5.96 |
| test | 10000 | 3 | static-70-15-15 | -1.22 | -5.39 | -5.39 | 6.95 |
| test | 10000 | 4 | v8w-live | -2.60 | -9.50 | -9.50 | 10.43 |
