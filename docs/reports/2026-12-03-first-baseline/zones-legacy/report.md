# Backtest report: t16-zones-legacy-r2

Backtest only: no order was placed anywhere. Every figure below states its sample size.

## Run

| Item | Value |
|---|---|
| Config sha256 | b318f6f680c51c204735ed76ae9ee95b9f99e6a72506da3b0f3c08d1b505f145 |
| Ledger sha256 | 5342f588fe74cddf801e767a72281abac1abf620dc076e49d2b434c764c7af38 |
| Code commit | 2d2d1875c7ea36d3b8ba38b79b6b50ccc1e938c6 |
| Instrument, venue | BTC-PERPETUAL, deribit |
| Replay range | 2018-12-01T00:00:00.000Z to 2025-12-01T00:00:00.000Z (end excluded) |
| Data loaded from | 2018-08-29T08:00:00.000Z |
| Data manifest sha256 | 6a774aa5e10fef198f14ada2a6eaab600fbda919b613a0e36926214fa65937b1 |
| Timeframes (HTF / ITF / LTF) | 1D / 180 / 60 |
| Bars replayed | 3682080 |
| Cost settings | {} (unlisted keys use the SimBroker defaults, docs/backtest-simbroker.md) |
| Starting equity | 1 BTC |
| Funding modelled | NO |
| Metrics seed, draws | 1, 10000 |

## Sample

Trades in the log: 3406. In the R metrics: 3406. Excluded: 0. Open at the end of the run: 1. Entries that never filled: 8244.

Exits: end_of_run 1, market_flatten 55, stop 2318, target 116, trail_stop 916

### Read this first

- 1 trade(s) were still open at the end of the run.
- The measured expectancy (0.118 R) is no larger than the smallest edge this sample can tell from zero (0.144 R).

## Metrics

| Figure | Value | n | Note |
|---|---|---|---|
| Trades with an R multiple | 3406 | 3406 | 0 excluded |
| Win rate | 44.0% | 3406 | 1498 wins, 1908 losses, 0 breakeven; 95% Wilson 42.3% to 45.7% |
| Expectancy (mean R) | 0.118 | 3406 | total 402.55 R; standard error 0.048 |
| 95% block-bootstrap interval of mean R | [0.017, 0.218] | 3406 | 362 weekly blocks, 10000 draws, seed 1 |
| Median R | -0.606 | 3406 |  |
| Profit factor | 1.17 | 3406 | gross profit 2818.51 R, gross loss 2415.96 R |
| Average win (R) | 1.882 | 1498 |  |
| Average loss (R) | -1.266 | 1908 |  |
| Max drawdown (R) | 94.57 | 3406 | cumulative R, closed trades |
| Max drawdown (% of equity) | 45.6% at 0.50% risk; 89.0% at 1.00% risk | 3406 | fixed fraction of equity risked per trade |
| Longest losing streak | 11 | 3406 | trades with R <= 0 |
| Exposure | 6.5% | 3406 | share of the replay window in a position |
| Trades per month | 40.54 | 3406 | all trades in the log |
| Best year share of total R | 39.5% (2020) | 3406 |  |
| Best 5% of trades, share of total R | 288.0% | 3406 | 171 trades |
| Fees (R, a cost) | 1319.96 | 3406 |  |
| Funding (R, received) | 0.00 | 3406 | funding was NOT modelled in this run |
| Smallest edge this sample reliably tells from zero (95%, 80% power) | 0.144 R | 3406 | an edge of 0.101 R (the 95% interval half-width) is missed half the time |

## Results by calendar year (year of exit)

| Year | n | Total R | Mean R | Win rate | |
|---|---|---|---|---|---|
| 2018 | 27 | -10.04 | -0.372 | 29.6% | small sample |
| 2019 | 416 | 68.62 | 0.165 | 43.0% |  |
| 2020 | 612 | 158.88 | 0.260 | 48.2% |  |
| 2021 | 450 | 92.74 | 0.206 | 41.8% |  |
| 2022 | 486 | 69.57 | 0.143 | 43.8% |  |
| 2023 | 510 | 33.59 | 0.066 | 42.2% |  |
| 2024 | 431 | 67.56 | 0.157 | 48.0% |  |
| 2025 | 474 | -78.38 | -0.165 | 40.7% |  |

## Entries that never filled

| Placed | Order | Reason |
|---|---|---|
| 2018-12-10T12:00:00.000Z | sell_limit 3523.5 | cancelled by the engine before it filled |
| 2018-12-17T23:00:00.000Z | sell_stop_market 3473.5 | cancelled by the engine before it filled |
| 2018-12-18T19:00:00.000Z | buy_limit 3479.5 | cancelled by the engine before it filled |
| 2018-12-21T17:00:00.000Z | sell_limit 4009.5 | cancelled by the engine before it filled |
| 2018-12-21T23:00:00.000Z | buy_limit 3732 | cancelled by the engine before it filled |
| 2018-12-27T20:00:00.000Z | buy_limit 3521 | cancelled by the engine before it filled |
| 2018-12-28T19:00:00.000Z | sell_limit 4029 | cancelled by the engine before it filled |
| 2019-01-04T04:00:00.000Z | sell_limit 3828 | cancelled by the engine before it filled |
| 2019-01-08T03:00:00.000Z | buy_limit 3959.5 | cancelled by the engine before it filled |
| 2019-01-10T07:00:00.000Z | buy_stop_market 3818 | cancelled by the engine before it filled |
| 2019-01-14T06:00:00.000Z | buy_limit 3521.5 | cancelled by the engine before it filled |
| 2019-01-15T21:00:00.000Z | buy_limit 3532.5 | cancelled by the engine before it filled |
| 2019-01-26T08:00:00.000Z | sell_limit 3660 | cancelled by the engine before it filled |
| 2019-01-29T03:00:00.000Z | sell_limit 3428 | cancelled by the engine before it filled |
| 2019-02-03T01:00:00.000Z | buy_limit 3435.25 | cancelled by the engine before it filled |
| 2019-02-03T02:00:00.000Z | buy_limit 3435.25 | cancelled by the engine before it filled |
| 2019-02-03T03:00:00.000Z | buy_limit 3435.25 | cancelled by the engine before it filled |
| 2019-02-03T04:00:00.000Z | buy_limit 3435.25 | cancelled by the engine before it filled |
| 2019-02-03T05:00:00.000Z | buy_limit 3435.25 | cancelled by the engine before it filled |
| 2019-02-03T06:00:00.000Z | buy_limit 3435.25 | cancelled by the engine before it filled |
| ... | 8224 more | see decisions and requests in the run folder |

## Caveats

- Funding was not modelled: funding is 0 in every trade. Deribit funding is usually positive, so this flatters long positions (docs/backtest-simbroker.md).
- The data manifest records 634 gap(s) in the bars.
- The engine asked to close an already-closing position 185 time(s); the connector accepted them without a new order (docs/backtest.md, Known limits).
- A trade open at the end of the run is marked at the last replayed close, with a pretend taker exit fee, and counted with exit reason end_of_run.
- Times are 1-minute bar open times: a fill is dated to the bar it happened in.
- USD figures convert the settlement currency at the exit price (inverse contract) or at 1 (USD stable quote); the exchange index price is not used.
- Stops trigger on trade price in the backtest and on mark price live; there is no margin, no liquidation, no partial fill and no queue model (docs/backtest-simbroker.md, Known biases).
- A backtest of the current engine also measures its known defects (docs/testing.md).

<!-- baselines:start -->
## Baselines

Backtest analysis only: no order was placed anywhere. What the baselines control for, and what they do not, is in docs/backtest-baselines.md.

Strategy: 3406 trades with an R multiple, expectancy 0.118 R. Window 2018-12-01T00:00:00.000Z to 2025-12-01T00:00:00.000Z (3682080 bars).

### Read this first

- 1 trade(s) were still open at the end of the run.
- The measured expectancy (0.118 R) is no larger than the smallest edge this sample can tell from zero (0.134 R).
- Exposure is not matched: the strategy was in a position 6.5% of the window and the random runs 19.2% on average (more than a factor of 1.5 apart). The time limit and the resampled stops shape how long random trades stay open.
- 916 of the strategy's 3406 trades exited on a stop the engine moved (breakeven or trail). The baseline has no such rule, so the comparison is the strategy with its stop management against random entries without it.
- 1 strategy trade(s) were open at the end of the run and are marked to market; baseline trades open at the end are marked the same way.
- The run used legacy sizing. R does not depend on position size, so the comparison in R holds, but the account figures in the buy-and-hold comparison follow the run's own sizing only in "actual_account".
- Funding was not modelled in the run, so it is not in the baselines either: a perpetual long is flattered the same way as the strategy's longs.

## Random entry

### Random entry, broker fills

1000 seeds (master seed 1); each seed places 3406 trades (1581 long, 1825 short) at random times, no two overlapping. Stop distances and targets are resampled from 3406 of the strategy's trades. Time limit: 2359 minutes. Entry fill: next open plus slippage, taker fee (the broker's market order).

| Figure | Strategy | Mean | Std dev | 5th | 50th | 95th | 99th | Runs | Share of random runs beaten |
|---|---|---|---|---|---|---|---|---|---|
| Expectancy (R) | 0.118 | -0.585 | 0.064 | -0.678 | -0.592 | -0.484 | -0.396 | 1000 | 100.0% (+/- 0.0 s.e.; 95% 99.6 to 100.0), p = 0.0010 |
| Profit factor | 1.17 | 0.57 | 0.04 | 0.50 | 0.56 | 0.64 | 0.71 | 1000 | 100.0% (+/- 0.0 s.e.; 95% 99.6 to 100.0), p = 0.0010 |
| Max drawdown (R, lower is better) | 94.57 | 2014.10 | 206.10 | 1668.79 | 2033.10 | 2323.20 | 2442.18 | 1000 | 100.0% (+/- 0.0 s.e.; 95% 99.6 to 100.0), p = 0.0010 |

Expectancy 95th percentile of the random runs: -0.484 R (95% interval -0.489 to -0.468). The strategy's 0.118 R is ABOVE it.

Exposure (share of the window in a position): strategy 6.5%, random runs 19.2% on average. Exposure is reported, not matched.

Random runs: mean fees 0.454 R per trade, exits end_of_run 0.0%, stop 86.7%, target 11.5%, time_limit 1.8%.

### Same, with the entry cost bound (maker fee, no slippage on entry)

1000 seeds (master seed 1); each seed places 3406 trades (1581 long, 1825 short) at random times, no two overlapping. Stop distances and targets are resampled from 3406 of the strategy's trades. Time limit: 2359 minutes. Entry fill: next open, maker fee, no slippage (a bound: better than any broker fill).

| Figure | Strategy | Mean | Std dev | 5th | 50th | 95th | 99th | Runs | Share of random runs beaten |
|---|---|---|---|---|---|---|---|---|---|
| Expectancy (R) | 0.118 | -0.413 | 0.063 | -0.505 | -0.421 | -0.311 | -0.222 | 1000 | 100.0% (+/- 0.0 s.e.; 95% 99.6 to 100.0), p = 0.0010 |
| Profit factor | 1.17 | 0.66 | 0.05 | 0.58 | 0.65 | 0.74 | 0.82 | 1000 | 100.0% (+/- 0.0 s.e.; 95% 99.6 to 100.0), p = 0.0010 |
| Max drawdown (R, lower is better) | 94.57 | 1440.60 | 196.48 | 1112.21 | 1455.72 | 1748.51 | 1863.27 | 1000 | 100.0% (+/- 0.0 s.e.; 95% 99.6 to 100.0), p = 0.0010 |

Expectancy 95th percentile of the random runs: -0.311 R (95% interval -0.318 to -0.296). The strategy's 0.118 R is ABOVE it.

Exposure (share of the window in a position): strategy 6.5%, random runs 19.2% on average. Exposure is reported, not matched.

Random runs: mean fees 0.320 R per trade, exits end_of_run 0.0%, stop 86.7%, target 11.5%, time_limit 1.8%.

## Buy and hold

Same bars (3973.5 first open, 90384.5 last close), starting equity 1 coin. Drawdowns use 1-minute closes. Return to drawdown is the total return divided by the maximum drawdown.

| Row | Return (USD) | Max drawdown (USD) | Return / drawdown (USD) | Return (coin) | Max drawdown (coin) | Return / drawdown (coin) |
|---|---|---|---|---|---|---|
| Hold the coin | 2174.7% | 77.6% | 28.01 | 0.0% | 0.0% | n/a |
| Constant coin-margined long, fixed USD size | 4346.0% | 86.2% | 50.43 | 95.5% | 47.1% | 2.03 |
| Strategy at a fixed 1.00% risk per trade (drawdown on closed trades only: understated, so the ratio is an upper bound) | 14741.5% | 90.0% | 163.76 | 552.5% | 89.0% | 6.21 |
| Strategy, the run's own account (open trades marked) | 2232.8% | n/a | n/a | 2.6% | n/a | n/a |

- Hold the coin: own the coin from the first open to the last close: no contract, no fee, no funding. In coin terms its return and drawdown are zero.
- Constant long: a constant coin-margined long of fixed USD size (the starting equity at the first open), collateral the starting coin, taker fees on entry (with slippage) and on the end-of-run mark, funding at the run's setting. Funding modelled: NO. Its USD delta is about twice the coin's, because the collateral is the coin too.
- Strategy rows: risk 1% of equity per trade, compounding; coin equity (drawdown on closed trades), and the same equity valued in USD at the close of each exit bar. The risk fraction is the engine's riskPct at this commit (the run manifest does not record it); the USD columns value the coin equity at the close of each exit bar.

<!-- baselines:end -->
