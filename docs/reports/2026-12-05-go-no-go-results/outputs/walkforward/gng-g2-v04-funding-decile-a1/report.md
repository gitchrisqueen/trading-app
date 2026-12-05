# Walk-forward gng-g2-v04-funding-decile-a1

Backtest only. The figures below are out-of-sample in the walk-forward sense: each test window was run with parameters chosen on earlier data only. They are not a forward test, and they say nothing about the future on their own (docs/backtest-walkforward.md, "What walk-forward does not protect against").

- Config sha256: `54936074575668e8887f6b5b27faa7203afd742cacbce98106ca024e98901516`
- Family: `gng-g2-v04-funding-decile`
- Mode: rolling, 12 months of training, 3 of testing
- Out-of-sample span: 2020-05-01T08:00:00.000Z to 2025-11-01T08:00:00.000Z
- Candidates: 1; folds: 22; runs (trials): 22 (22 training, 0 test)
- Selection: profit_score, floor 30 training trades and a score above 0

## Read this first

- 22 of 22 folds had no selectable candidate and are scored flat (no trades, no test run).
- The stitched out-of-sample log has 0 trades with an R multiple, below the go/no-go floor of 100 (docs/plans/strategy-alignment-plan.md, section 6).

## Stitched out-of-sample result

| Figure | Value | n |
|---|---|---|
| Trades with an R multiple | 0 | 0 |
| Expectancy (R) | n/a | 0 |
| 95% bootstrap interval of expectancy | n/a | 0 |
| Win rate | n/a | 0 |
| Max drawdown (R) | n/a | 0 |

The full metrics (by year, drawdown at fixed risk fractions, exclusions) are in `metrics.json`.

The interval treats the stitched trades as one process. It does not account for the choice among 1 candidates in each of 22 folds (22 trials in the ledger): do not quote it as a plain confidence interval. The expectancy is per trade, and folds scored flat add no trades.

## Folds

| Fold | Train | Test | Selected | Train n | Train R | Test n | Test R |
|---|---|---|---|---|---|---|---|
| 1 | 2019-05-01 to 2020-05-01 | 2020-05-01 to 2020-08-01 | none (flat) | n/a | n/a | n/a | n/a |
| 2 | 2019-08-01 to 2020-08-01 | 2020-08-01 to 2020-11-01 | none (flat) | n/a | n/a | n/a | n/a |
| 3 | 2019-11-01 to 2020-11-01 | 2020-11-01 to 2021-02-01 | none (flat) | n/a | n/a | n/a | n/a |
| 4 | 2020-02-01 to 2021-02-01 | 2021-02-01 to 2021-05-01 | none (flat) | n/a | n/a | n/a | n/a |
| 5 | 2020-05-01 to 2021-05-01 | 2021-05-01 to 2021-08-01 | none (flat) | n/a | n/a | n/a | n/a |
| 6 | 2020-08-01 to 2021-08-01 | 2021-08-01 to 2021-11-01 | none (flat) | n/a | n/a | n/a | n/a |
| 7 | 2020-11-01 to 2021-11-01 | 2021-11-01 to 2022-02-01 | none (flat) | n/a | n/a | n/a | n/a |
| 8 | 2021-02-01 to 2022-02-01 | 2022-02-01 to 2022-05-01 | none (flat) | n/a | n/a | n/a | n/a |
| 9 | 2021-05-01 to 2022-05-01 | 2022-05-01 to 2022-08-01 | none (flat) | n/a | n/a | n/a | n/a |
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

Over the 0 folds that traded in both windows, the trade-weighted mean R of the selected set was n/a in training and n/a in testing (a gap of n/a R). The training figure is the best of 1 candidates, so it is optimistic by construction; a large gap means the selection mostly found noise. Per-candidate training figures are in `folds.json`.

