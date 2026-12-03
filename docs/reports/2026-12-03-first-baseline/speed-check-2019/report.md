# Backtest report: t16-speed-2019

Backtest only: no order was placed anywhere. Every figure below states its sample size.

## Run

| Item | Value |
|---|---|
| Config sha256 | 7a5e1855c17d7e137c6b78e0fa09278c139acfa363ad18bcd17aef741dbe4346 |
| Ledger sha256 | 421709dd5ab1ba7b6698f76d287d4d83eded46d4a221470fa7ff8039e3eccdfc |
| Code commit | 2d2d1875c7ea36d3b8ba38b79b6b50ccc1e938c6 |
| Instrument, venue | BTC-PERPETUAL, deribit |
| Replay range | 2019-01-01T00:00:00.000Z to 2020-01-01T00:00:00.000Z (end excluded) |
| Data loaded from | 2018-09-29T08:00:00.000Z |
| Data manifest sha256 | 6a774aa5e10fef198f14ada2a6eaab600fbda919b613a0e36926214fa65937b1 |
| Timeframes (HTF / ITF / LTF) | 1D / 60 / 15 |
| Bars replayed | 525600 |
| Cost settings | {} (unlisted keys use the SimBroker defaults, docs/backtest-simbroker.md) |
| Starting equity | 1 BTC |
| Funding modelled | NO |
| Metrics seed, draws | 1, 10000 |

## Sample

Trades in the log: 713. In the R metrics: 713. Excluded: 0. Open at the end of the run: 0. Entries that never filled: 19107.

Exits: market_flatten 59, stop 454, target 9, trail_stop 191

### Read this first

- The measured expectancy (0.521 R) is no larger than the smallest edge this sample can tell from zero (0.706 R).

## Metrics

| Figure | Value | n | Note |
|---|---|---|---|
| Trades with an R multiple | 713 | 713 | 0 excluded |
| Win rate | 49.4% | 713 | 352 wins, 361 losses, 0 breakeven; 95% Wilson 45.7% to 53.0% |
| Expectancy (mean R) | 0.521 | 713 | total 371.18 R; standard error 0.174 |
| 95% block-bootstrap interval of mean R | [0.032, 1.018] | 713 | 39 weekly blocks, 10000 draws, seed 1 |
| Median R | -0.049 | 713 |  |
| Profit factor | 1.62 | 713 | gross profit 968.56 R, gross loss 597.38 R |
| Average win (R) | 2.752 | 352 |  |
| Average loss (R) | -1.655 | 361 |  |
| Max drawdown (R) | 188.15 | 713 | cumulative R, closed trades |
| Max drawdown (% of equity) | 61.6% at 0.50% risk; 85.7% at 1.00% risk | 713 | fixed fraction of equity risked per trade |
| Longest losing streak | 32 | 713 | trades with R <= 0 |
| Exposure | 5.3% | 713 | share of the replay window in a position |
| Trades per month | 59.46 | 713 | all trades in the log |
| Best year share of total R | 100.0% (2019) | 713 |  |
| Best 5% of trades, share of total R | 138.9% | 713 | 36 trades |
| Fees (R, a cost) | 447.52 | 713 |  |
| Funding (R, received) | 0.00 | 713 | funding was NOT modelled in this run |
| Smallest edge this sample reliably tells from zero (95%, 80% power) | 0.706 R | 713 | an edge of 0.494 R (the 95% interval half-width) is missed half the time |

## Results by calendar year (year of exit)

| Year | n | Total R | Mean R | Win rate | |
|---|---|---|---|---|---|
| 2019 | 713 | 371.18 | 0.521 | 49.4% |  |

## Entries that never filled

| Placed | Order | Reason |
|---|---|---|
| 2019-01-01T04:00:00.000Z | sell_stop_market 3687 | cancelled by the engine before it filled |
| 2019-01-01T05:30:00.000Z | buy_limit 3688.5 | cancelled by the engine before it filled |
| 2019-01-10T07:00:00.000Z | sell_limit 3824.5 | cancelled by the engine before it filled |
| 2019-01-11T18:15:00.000Z | sell_limit 3650 | cancelled by the engine before it filled |
| 2019-01-12T04:30:00.000Z | sell_limit 3633.5 | cancelled by the engine before it filled |
| 2019-01-13T14:00:00.000Z | sell_limit 3618.5 | cancelled by the engine before it filled |
| 2019-01-14T02:00:00.000Z | buy_limit 3508.5 | cancelled by the engine before it filled |
| 2019-01-15T04:15:00.000Z | sell_limit 3670 | cancelled by the engine before it filled |
| 2019-01-16T12:15:00.000Z | sell_limit 3665 | cancelled by the engine before it filled |
| 2019-01-18T12:30:00.000Z | buy_limit 3585 | cancelled by the engine before it filled |
| 2019-01-19T10:15:00.000Z | sell_limit 3780 | cancelled by the engine before it filled |
| 2019-01-22T03:00:00.000Z | sell_limit 3540.5 | cancelled by the engine before it filled |
| 2019-01-23T14:30:00.000Z | buy_stop_market 3573.5 | cancelled by the engine before it filled |
| 2019-01-23T15:15:00.000Z | sell_limit 3574.5 | cancelled by the engine before it filled |
| 2019-01-25T12:30:00.000Z | buy_limit 3527.5 | cancelled by the engine before it filled |
| 2019-01-25T14:45:00.000Z | buy_limit 3539.5 | cancelled by the engine before it filled |
| 2019-01-26T03:15:00.000Z | buy_limit 3564.5 | cancelled by the engine before it filled |
| 2019-01-28T08:00:00.000Z | sell_limit 3442.5 | cancelled by the engine before it filled |
| 2019-01-28T20:45:00.000Z | buy_limit 3413 | cancelled by the engine before it filled |
| 2019-01-30T02:00:00.000Z | buy_limit 3376 | cancelled by the engine before it filled |
| ... | 19087 more | see decisions and requests in the run folder |

## Caveats

- Funding was not modelled: funding is 0 in every trade. Deribit funding is usually positive, so this flatters long positions (docs/backtest-simbroker.md).
- The engine asked to close an already-closing position 222 time(s); the connector accepted them without a new order (docs/backtest.md, Known limits).
- Times are 1-minute bar open times: a fill is dated to the bar it happened in.
- USD figures convert the settlement currency at the exit price (inverse contract) or at 1 (USD stable quote); the exchange index price is not used.
- Stops trigger on trade price in the backtest and on mark price live; there is no margin, no liquidation, no partial fill and no queue model (docs/backtest-simbroker.md, Known biases).
- A backtest of the current engine also measures its known defects (docs/testing.md).

