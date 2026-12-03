# Backtest report: t16-zones-current-r2

Backtest only: no order was placed anywhere. Every figure below states its sample size.

## Run

| Item | Value |
|---|---|
| Config sha256 | c8ec6d2bfa763eb078de264872f1a2da87bf5121333a1f8cd3f685d6e43a3859 |
| Ledger sha256 | 1c280bc3f6b87cda3e3d425659cac7542f3d8f5a59448c8371fff20faa2bdc1e |
| Code commit | 2d2d1875c7ea36d3b8ba38b79b6b50ccc1e938c6 |
| Instrument, venue | BTC-PERPETUAL, deribit |
| Replay range | 2018-12-01T00:00:00.000Z to 2025-12-01T00:00:00.000Z (end excluded) |
| Data loaded from | 2018-08-29T08:00:00.000Z |
| Data manifest sha256 | 6a774aa5e10fef198f14ada2a6eaab600fbda919b613a0e36926214fa65937b1 |
| Timeframes (HTF / ITF / LTF) | 1D / 60 / 15 |
| Bars replayed | 3682080 |
| Cost settings | {} (unlisted keys use the SimBroker defaults, docs/backtest-simbroker.md) |
| Starting equity | 1 BTC |
| Funding modelled | NO |
| Metrics seed, draws | 1, 10000 |

## Sample

Trades in the log: 5328. In the R metrics: 5328. Excluded: 0. Open at the end of the run: 0. Entries that never filled: 17708.

Exits: market_flatten 98, stop 3804, target 81, trail_stop 1345

## Metrics

| Figure | Value | n | Note |
|---|---|---|---|
| Trades with an R multiple | 5328 | 5328 | 0 excluded |
| Win rate | 57.7% | 5328 | 3073 wins, 2255 losses, 0 breakeven; 95% Wilson 56.3% to 59.0% |
| Expectancy (mean R) | 1.888 | 5328 | total 10057.84 R; standard error 0.207 |
| 95% block-bootstrap interval of mean R | [1.402, 2.498] | 5328 | 242 weekly blocks, 10000 draws, seed 1 |
| Median R | 0.454 | 5328 |  |
| Profit factor | 4.28 | 5328 | gross profit 13128.32 R, gross loss 3070.48 R |
| Average win (R) | 4.272 | 3073 |  |
| Average loss (R) | -1.362 | 2255 |  |
| Max drawdown (R) | 169.88 | 5328 | cumulative R, closed trades |
| Max drawdown (% of equity) | 57.9% at 0.50% risk; 82.8% at 1.00% risk | 5328 | fixed fraction of equity risked per trade |
| Longest losing streak | 26 | 5328 | trades with R <= 0 |
| Exposure | 5.0% | 5328 | share of the replay window in a position |
| Trades per month | 63.42 | 5328 | all trades in the log |
| Best year share of total R | 28.3% (2024) | 5328 |  |
| Best 5% of trades, share of total R | 82.3% | 5328 | 267 trades |
| Fees (R, a cost) | 2729.73 | 5328 |  |
| Funding (R, received) | 0.00 | 5328 | funding was NOT modelled in this run |
| Smallest edge this sample reliably tells from zero (95%, 80% power) | 0.783 R | 5328 | an edge of 0.548 R (the 95% interval half-width) is missed half the time |

## Results by calendar year (year of exit)

| Year | n | Total R | Mean R | Win rate | |
|---|---|---|---|---|---|
| 2018 | 60 | 28.50 | 0.475 | 65.0% |  |
| 2019 | 775 | 478.18 | 0.617 | 48.6% |  |
| 2020 | 457 | 2584.85 | 5.656 | 56.9% |  |
| 2021 | 850 | 626.14 | 0.737 | 58.4% |  |
| 2022 | 272 | 805.62 | 2.962 | 66.2% |  |
| 2023 | 950 | 1589.18 | 1.673 | 58.6% |  |
| 2024 | 929 | 2846.03 | 3.064 | 62.2% |  |
| 2025 | 1035 | 1099.34 | 1.062 | 56.6% |  |

## Entries that never filled

| Placed | Order | Reason |
|---|---|---|
| 2018-12-18T08:45:00.000Z | buy_limit 3427.5 | cancelled by the engine before it filled |
| 2018-12-18T17:30:00.000Z | buy_limit 3472.5 | cancelled by the engine before it filled |
| 2018-12-18T21:00:00.000Z | buy_limit 3472.5 | cancelled by the engine before it filled |
| 2018-12-19T05:30:00.000Z | buy_limit 3715 | cancelled by the engine before it filled |
| 2018-12-19T09:45:00.000Z | buy_limit 3710.5 | cancelled by the engine before it filled |
| 2018-12-21T13:45:00.000Z | sell_limit 4129.5 | cancelled by the engine before it filled |
| 2018-12-21T22:15:00.000Z | buy_limit 3691 | cancelled by the engine before it filled |
| 2018-12-23T19:30:00.000Z | sell_limit 3985 | cancelled by the engine before it filled |
| 2018-12-25T17:45:00.000Z | buy_limit 3673 | cancelled by the engine before it filled |
| 2018-12-27T19:15:00.000Z | buy_limit 3494.5 | cancelled by the engine before it filled |
| 2018-12-28T16:00:00.000Z | sell_stop_market 3809 | cancelled by the engine before it filled |
| 2018-12-28T21:30:00.000Z | sell_limit 3943.5 | cancelled by the engine before it filled |
| 2018-12-30T00:00:00.000Z | buy_limit 3604 | cancelled by the engine before it filled |
| 2019-01-02T23:45:00.000Z | sell_limit 3900.5 | cancelled by the engine before it filled |
| 2019-01-08T16:00:00.000Z | sell_limit 4053 | cancelled by the engine before it filled |
| 2019-01-10T07:00:00.000Z | sell_limit 3831.5 | cancelled by the engine before it filled |
| 2019-01-14T01:30:00.000Z | buy_limit 3507.5 | cancelled by the engine before it filled |
| 2019-01-16T04:45:00.000Z | sell_limit 3605.5 | cancelled by the engine before it filled |
| 2019-01-16T12:30:00.000Z | sell_limit 3640 | cancelled by the engine before it filled |
| 2019-01-16T14:30:00.000Z | sell_limit 3628 | cancelled by the engine before it filled |
| ... | 17688 more | see decisions and requests in the run folder |

## Caveats

- Funding was not modelled: funding is 0 in every trade. Deribit funding is usually positive, so this flatters long positions (docs/backtest-simbroker.md).
- The data manifest records 634 gap(s) in the bars.
- The engine asked to close an already-closing position 366 time(s); the connector accepted them without a new order (docs/backtest.md, Known limits).
- Times are 1-minute bar open times: a fill is dated to the bar it happened in.
- USD figures convert the settlement currency at the exit price (inverse contract) or at 1 (USD stable quote); the exchange index price is not used.
- Stops trigger on trade price in the backtest and on mark price live; there is no margin, no liquidation, no partial fill and no queue model (docs/backtest-simbroker.md, Known biases).
- A backtest of the current engine also measures its known defects (docs/testing.md).

<!-- baselines:start -->
## Baselines

Backtest analysis only: no order was placed anywhere. What the baselines control for, and what they do not, is in docs/backtest-baselines.md.

Strategy: 5328 trades with an R multiple, expectancy 1.888 R. Window 2018-12-01T00:00:00.000Z to 2025-12-01T00:00:00.000Z (3682080 bars).

### Read this first

- Exposure is not matched: the strategy was in a position 5.0% of the window and the random runs 24.8% on average (more than a factor of 1.5 apart). The time limit and the resampled stops shape how long random trades stay open.
- 1345 of the strategy's 5328 trades exited on a stop the engine moved (breakeven or trail). The baseline has no such rule, so the comparison is the strategy with its stop management against random entries without it.
- Funding was not modelled in the run, so it is not in the baselines either: a perpetual long is flattered the same way as the strategy's longs.

## Random entry

### Random entry, broker fills

1000 seeds (master seed 1); each seed places 5328 trades (2284 long, 3044 short) at random times, no two overlapping. Stop distances and targets are resampled from 5328 of the strategy's trades. Time limit: 3258 minutes. Entry fill: next open plus slippage, taker fee (the broker's market order).

| Figure | Strategy | Mean | Std dev | 5th | 50th | 95th | 99th | Runs | Share of random runs beaten |
|---|---|---|---|---|---|---|---|---|---|
| Expectancy (R) | 1.888 | -0.822 | 0.062 | -0.916 | -0.827 | -0.710 | -0.653 | 1000 | 100.0% (+/- 0.0 s.e.; 95% 99.6 to 100.0), p = 0.0010 |
| Profit factor | 4.28 | 0.46 | 0.04 | 0.40 | 0.45 | 0.52 | 0.56 | 1000 | 100.0% (+/- 0.0 s.e.; 95% 99.6 to 100.0), p = 0.0010 |
| Max drawdown (R, lower is better) | 169.88 | 4400.52 | 322.23 | 3843.82 | 4417.58 | 4890.49 | 5074.11 | 1000 | 100.0% (+/- 0.0 s.e.; 95% 99.6 to 100.0), p = 0.0010 |

Expectancy 95th percentile of the random runs: -0.710 R (95% interval -0.722 to -0.695). The strategy's 1.888 R is ABOVE it.

Exposure (share of the window in a position): strategy 5.0%, random runs 24.8% on average. Exposure is reported, not matched.

Random runs: mean fees 0.560 R per trade, exits end_of_run 0.0%, stop 90.4%, target 8.9%, time_limit 0.7%.

### Same, with the entry cost bound (maker fee, no slippage on entry)

1000 seeds (master seed 1); each seed places 5328 trades (2284 long, 3044 short) at random times, no two overlapping. Stop distances and targets are resampled from 5328 of the strategy's trades. Time limit: 3258 minutes. Entry fill: next open, maker fee, no slippage (a bound: better than any broker fill).

| Figure | Strategy | Mean | Std dev | 5th | 50th | 95th | 99th | Runs | Share of random runs beaten |
|---|---|---|---|---|---|---|---|---|---|
| Expectancy (R) | 1.888 | -0.613 | 0.061 | -0.700 | -0.617 | -0.502 | -0.449 | 1000 | 100.0% (+/- 0.0 s.e.; 95% 99.6 to 100.0), p = 0.0010 |
| Profit factor | 4.28 | 0.54 | 0.04 | 0.47 | 0.53 | 0.61 | 0.65 | 1000 | 100.0% (+/- 0.0 s.e.; 95% 99.6 to 100.0), p = 0.0010 |
| Max drawdown (R, lower is better) | 169.88 | 3294.18 | 306.09 | 2759.69 | 3309.61 | 3753.91 | 3909.36 | 1000 | 100.0% (+/- 0.0 s.e.; 95% 99.6 to 100.0), p = 0.0010 |

Expectancy 95th percentile of the random runs: -0.502 R (95% interval -0.516 to -0.489). The strategy's 1.888 R is ABOVE it.

Exposure (share of the window in a position): strategy 5.0%, random runs 24.8% on average. Exposure is reported, not matched.

Random runs: mean fees 0.396 R per trade, exits end_of_run 0.0%, stop 90.4%, target 8.9%, time_limit 0.7%.

## Buy and hold

Same bars (3973.5 first open, 90384.5 last close), starting equity 1 coin. Drawdowns use 1-minute closes. Return to drawdown is the total return divided by the maximum drawdown.

| Row | Return (USD) | Max drawdown (USD) | Return / drawdown (USD) | Return (coin) | Max drawdown (coin) | Return / drawdown (coin) |
|---|---|---|---|---|---|---|
| Hold the coin | 2174.7% | 77.6% | 28.01 | 0.0% | 0.0% | n/a |
| Constant coin-margined long, fixed USD size | 4346.0% | 86.2% | 50.43 | 95.5% | 47.1% | 2.03 |
| Strategy at a fixed 1.00% risk per trade (drawdown on closed trades only: understated, so the ratio is an upper bound) | 9.207158413698022e+36% | 82.6% | 1.1147165291357654e+35 | 4.047667902884796e+35% | 82.8% | 4.889814459829176e+33 |
| Strategy, the run's own account (open trades marked) | 4633213175630981120.0% | n/a | n/a | 203686169126008256.0% | n/a | n/a |

- Hold the coin: own the coin from the first open to the last close: no contract, no fee, no funding. In coin terms its return and drawdown are zero.
- Constant long: a constant coin-margined long of fixed USD size (the starting equity at the first open), collateral the starting coin, taker fees on entry (with slippage) and on the end-of-run mark, funding at the run's setting. Funding modelled: NO. Its USD delta is about twice the coin's, because the collateral is the coin too.
- Strategy rows: risk 1% of equity per trade, compounding; coin equity (drawdown on closed trades), and the same equity valued in USD at the close of each exit bar. The risk fraction is the engine's riskPct at this commit (the run manifest does not record it); the USD columns value the coin equity at the close of each exit bar.

<!-- baselines:end -->
