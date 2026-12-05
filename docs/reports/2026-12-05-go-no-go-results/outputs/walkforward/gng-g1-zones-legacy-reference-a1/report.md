# Walk-forward gng-g1-zones-legacy-reference-a1

Backtest only. The figures below are out-of-sample in the walk-forward sense: each test window was run with parameters chosen on earlier data only. They are not a forward test, and they say nothing about the future on their own (docs/backtest-walkforward.md, "What walk-forward does not protect against").

- Config sha256: `0967737a25e5f3c08d8022f6eabeeba3e6374e476f35c0947fafab74b110add2`
- Family: `gng-g1-zones-legacy-ref`
- Mode: rolling, 12 months of training, 3 of testing
- Out-of-sample span: 2020-05-01T08:00:00.000Z to 2025-11-01T08:00:00.000Z
- Candidates: 1; folds: 22; runs (trials): 24 (22 training, 2 test)
- Selection: profit_score, floor 30 training trades and a score above 0

## Read this first

- 20 of 22 folds had no selectable candidate and are scored flat (no trades, no test run).
- 1 test trade(s) were still open at the end of their window and are marked to market there (open_at_end); a real forward test would have let them run.

## Stitched out-of-sample result

| Figure | Value | n |
|---|---|---|
| Trades with an R multiple | 176 | 176 |
| Expectancy (R) | -0.018 | 176 |
| 95% bootstrap interval of expectancy | -0.262 to 0.239 | 176 |
| Win rate | 0.455 | 176 |
| Max drawdown (R) | 27.41 | 176 |

The full metrics (by year, drawdown at fixed risk fractions, exclusions) are in `metrics.json`.

The interval treats the stitched trades as one process. It does not account for the choice among 1 candidates in each of 22 folds (24 trials in the ledger): do not quote it as a plain confidence interval. The expectancy is per trade, and folds scored flat add no trades.

## Folds

| Fold | Train | Test | Selected | Train n | Train R | Test n | Test R |
|---|---|---|---|---|---|---|---|
| 1 | 2019-05-01 to 2020-05-01 | 2020-05-01 to 2020-08-01 | none (flat) | n/a | n/a | n/a | n/a |
| 2 | 2019-08-01 to 2020-08-01 | 2020-08-01 to 2020-11-01 | c01 {"scoreMode":"threshold"} | 457 | 0.202 | 118 | 0.022 |
| 3 | 2019-11-01 to 2020-11-01 | 2020-11-01 to 2021-02-01 | none (flat) | n/a | n/a | n/a | n/a |
| 4 | 2020-02-01 to 2021-02-01 | 2021-02-01 to 2021-05-01 | none (flat) | n/a | n/a | n/a | n/a |
| 5 | 2020-05-01 to 2021-05-01 | 2021-05-01 to 2021-08-01 | none (flat) | n/a | n/a | n/a | n/a |
| 6 | 2020-08-01 to 2021-08-01 | 2021-08-01 to 2021-11-01 | none (flat) | n/a | n/a | n/a | n/a |
| 7 | 2020-11-01 to 2021-11-01 | 2021-11-01 to 2022-02-01 | none (flat) | n/a | n/a | n/a | n/a |
| 8 | 2021-02-01 to 2022-02-01 | 2022-02-01 to 2022-05-01 | none (flat) | n/a | n/a | n/a | n/a |
| 9 | 2021-05-01 to 2022-05-01 | 2022-05-01 to 2022-08-01 | c01 {"scoreMode":"threshold"} | 371 | 0.219 | 58 | -0.101 |
| 10 | 2021-08-01 to 2022-08-01 | 2022-08-01 to 2022-11-01 | none (flat) | n/a | n/a | n/a | n/a |
| 11 | 2021-11-01 to 2022-11-01 | 2022-11-01 to 2023-02-01 | none (flat) | n/a | n/a | n/a | n/a |
| 12 | 2022-02-01 to 2023-02-01 | 2023-02-01 to 2023-05-01 | none (flat) | n/a | n/a | n/a | n/a |
| 13 | 2022-05-01 to 2023-05-01 | 2023-05-01 to 2023-08-01 | none (flat) | n/a | n/a | n/a | n/a |
| 14 | 2022-08-01 to 2023-08-01 | 2023-08-01 to 2023-11-01 | none (flat) | n/a | n/a | n/a | n/a |
| 15 | 2022-11-01 to 2023-11-01 | 2023-11-01 to 2024-02-01 | none (flat) | n/a | n/a | n/a | n/a |
| 16 | 2023-02-01 to 2024-02-01 | 2024-02-01 to 2024-05-01 | none (flat) | n/a | n/a | n/a | n/a |
| 17 | 2023-05-01 to 2024-05-01 | 2024-05-01 to 2024-08-01 | none (flat) | n/a | n/a | n/a | n/a |
| 18 | 2023-08-01 to 2024-08-01 | 2024-08-01 to 2024-11-01 | none (flat) | n/a | n/a | n/a | n/a |
| 19 | 2023-11-01 to 2024-11-01 | 2024-11-01 to 2025-02-01 | none (flat) | n/a | n/a | n/a | n/a |
| 20 | 2024-02-01 to 2025-02-01 | 2025-02-01 to 2025-05-01 | none (flat) | n/a | n/a | n/a | n/a |
| 21 | 2024-05-01 to 2025-05-01 | 2025-05-01 to 2025-08-01 | none (flat) | n/a | n/a | n/a | n/a |
| 22 | 2024-08-01 to 2025-08-01 | 2025-08-01 to 2025-11-01 | none (flat) | n/a | n/a | n/a | n/a |

## Training versus test

Over the 2 folds that traded in both windows, the trade-weighted mean R of the selected set was 0.210 in training and -0.018 in testing (a gap of 0.228 R). The training figure is the best of 1 candidates, so it is optimistic by construction; a large gap means the selection mostly found noise. Per-candidate training figures are in `folds.json`.

