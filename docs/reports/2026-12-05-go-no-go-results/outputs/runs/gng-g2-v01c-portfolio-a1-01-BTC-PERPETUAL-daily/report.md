# Backtest report: gng-g2-v01c-portfolio-a1-01-BTC-PERPETUAL-daily

Backtest only: no order was placed anywhere. Every figure below states its sample size.

## Run

| Item | Value |
|---|---|
| Config sha256 | f841ce509feaed162c7b8d5913c06104598b27441450fc483df4211bdd1f133d |
| Ledger sha256 | b2f32e7d7295e077838fd76574a996169477b183fd7fbd9446d91e56d0591ac8 |
| Code commit | 05736f0ccb9946e13ae0c839450672950d9c3ef6 |
| Instrument, venue | BTC-PERPETUAL, deribit |
| Replay range | 2020-05-01T08:00:00.000Z to 2025-11-01T08:00:00.000Z (end excluded) |
| Data loaded from | 2020-01-29T08:00:00.000Z |
| Data manifest sha256 | 6a774aa5e10fef198f14ada2a6eaab600fbda919b613a0e36926214fa65937b1 |
| Timeframes (HTF / ITF / LTF) | 1D / 60 / 15 |
| Bars replayed | 2894400 |
| Cost settings | {"fillRule":"trade_through","slippageTicks":2,"sameBarMode":"pessimistic","restingGapFill":"limit","makerFee":0.00015,"takerFee":0.00035} (unlisted keys use the SimBroker defaults, docs/backtest-simbroker.md) |
| Starting equity | 1 BTC |
| Funding modelled | yes |
| Metrics seed, draws | 1, 10000 |

## Sample

Trades in the log: 59. In the R metrics: 59. Excluded: 0. Open at the end of the run: 0. Entries that never filled: 50.

Exits: breakeven_stop 2, stop 45, target 12

### Read this first

- 59 trades is below the 100-trade floor of the go/no-go criteria.
- The bootstrap interval rests on 15 weekly blocks (fewer than 30); it is probably too narrow.
- The measured expectancy (-0.372 R) is no larger than the smallest edge this sample can tell from zero (0.632 R).

## Metrics

| Figure | Value | n | Note |
|---|---|---|---|
| Trades with an R multiple | 59 | 59 | 0 excluded |
| Win rate | 20.3% | 59 | 12 wins, 47 losses, 0 breakeven; 95% Wilson 12.0% to 32.3% |
| Expectancy (mean R) | -0.372 | 59 | total -21.94 R; standard error 0.222 |
| 95% block-bootstrap interval of mean R | [-0.776, 0.057] | 59 | 15 weekly blocks, 10000 draws, seed 1; not reliable: fewer than 30 trades or 30 weekly blocks (59 trades, 15 blocks): the interval is too rough to say whether it excludes zero |
| Median R | -1.129 | 59 |  |
| Profit factor | 0.61 | 59 | gross profit 34.97 R, gross loss 56.91 R |
| Average win (R) | 2.915 | 12 |  |
| Average loss (R) | -1.211 | 47 |  |
| Max drawdown (R) | 21.94 | 59 | cumulative R, closed trades |
| Max drawdown (% of equity) | 10.6% at 0.50% risk; 20.4% at 1.00% risk | 59 | fixed fraction of equity risked per trade |
| Longest losing streak | 7 | 59 | trades with R <= 0 |
| Exposure | 0.2% | 59 | share of the replay window in a position |
| Trades per month | 0.89 | 59 | all trades in the log |
| Best year share of total R | n/a (total R is not above 0: a share of it is not meaningful) | 59 |  |
| Best 5% of trades, share of total R | n/a (total R is not above 0: a share of it is not meaningful) | 59 |  |
| Fees (R, a cost) | 11.79 | 59 |  |
| Funding (R, received) | 0.15 | 59 |  |
| Smallest edge this sample reliably tells from zero (95%, 80% power) | 0.632 R | 59 | an edge of 0.445 R (the 95% interval half-width) is missed half the time |

## Results by calendar year (year of exit)

| Year | n | Total R | Mean R | Win rate | |
|---|---|---|---|---|---|
| 2020 | 49 | -19.36 | -0.395 | 20.4% |  |
| 2021 | 10 | -2.58 | -0.258 | 20.0% | small sample |
| 2022 | 0 | n/a | n/a | n/a | small sample |
| 2023 | 0 | n/a | n/a | n/a | small sample |
| 2024 | 0 | n/a | n/a | n/a | small sample |
| 2025 | 0 | n/a | n/a | n/a | small sample |

## Risk-based metrics (no stop needed)

Daily equity returns in the settlement currency at the venue's daily close, for any strategy, with or without an R multiple (docs/backtest-metrics.md, "Risk-based metrics").

| Figure | Value | n | Note |
|---|---|---|---|
| Daily returns | 2010 | 2010 | 2010.00 days, equity 1.000000 to 0.858908 BTC |
| Total return | -14.11% | 2010 | in BTC |
| Annualised return | -2.72% | 2010 | compounded, 365 days a year |
| Annualised volatility | 3.65% | 2010 | daily returns x sqrt(365) |
| Sharpe ratio | -0.74 (standard error 0.45) | 2010 | risk-free rate 0; standard error allows for skew and kurtosis, not autocorrelation |
| Max drawdown | 14.11% | 2011 | daily points |
| Annualised return / max drawdown | -0.19 | 2010 |  |
| Turnover (per year, multiple of mean equity) | 53.51 | 118 | n = fills |
| Fees | 0.059005 BTC (5.90% of start) | 118 | a cost; n = fills |
| Funding (received) | 0.001298 BTC (0.13% of start) | 5955 | negative is paid; n = funding rows |
| Exposure | 0.2% | 118 | share of the window with a position; n = fills |
| Average gross leverage | 0.003 | 2010 | position notional / equity at the daily points |

| Year | Daily returns (n) | Return | Annualised volatility | Sharpe | |
|---|---|---|---|---|---|
| 2020 | 244 | -11.84% | 9.93% | -1.85 |  |
| 2021 | 365 | -2.58% | 2.66% | -0.97 |  |
| 2022 | 365 | 0.00% | 0.00% | n/a |  |
| 2023 | 365 | 0.00% | 0.00% | n/a |  |
| 2024 | 366 | 0.00% | 0.00% | n/a |  |
| 2025 | 305 | 0.00% | 0.00% | n/a |  |

## Entries that never filled

| Placed | Order | Reason |
|---|---|---|
| 2020-05-01T15:15:00.000Z | sell_limit 8889.5 | cancelled by the engine before it filled |
| 2020-05-01T23:45:00.000Z | sell_limit 8889.5 | cancelled by the engine before it filled |
| 2020-05-02T01:45:00.000Z | sell_limit 8831.5 | cancelled by the engine before it filled |
| 2020-05-02T03:45:00.000Z | sell_limit 8889.5 | cancelled by the engine before it filled |
| 2020-05-02T09:45:00.000Z | buy_limit 8792 | cancelled by the engine before it filled |
| 2020-05-02T12:45:00.000Z | sell_limit 8981 | cancelled by the engine before it filled |
| 2020-05-04T09:00:00.000Z | sell_limit 8699.5 | cancelled by the engine before it filled |
| 2020-05-04T14:45:00.000Z | sell_limit 8841.5 | cancelled by the engine before it filled |
| 2020-05-06T04:30:00.000Z | sell_limit 9060 | cancelled by the engine before it filled |
| 2020-05-06T07:15:00.000Z | sell_limit 9060 | cancelled by the engine before it filled |
| 2020-05-08T15:30:00.000Z | sell_limit 10039 | cancelled by the engine before it filled |
| 2020-05-08T22:00:00.000Z | sell_limit 10039 | cancelled by the engine before it filled |
| 2020-05-20T05:15:00.000Z | sell_limit 9763 | cancelled by the engine before it filled |
| 2020-05-26T18:00:00.000Z | sell_limit 8834 | cancelled by the engine before it filled |
| 2020-05-26T21:45:00.000Z | sell_limit 8859 | cancelled by the engine before it filled |
| 2020-05-27T02:15:00.000Z | sell_limit 8880 | cancelled by the engine before it filled |
| 2020-05-28T01:45:00.000Z | sell_limit 9247.5 | cancelled by the engine before it filled |
| 2020-05-28T04:30:00.000Z | sell_limit 9202 | cancelled by the engine before it filled |
| 2020-06-20T22:30:00.000Z | sell_limit 9406.5 | cancelled by the engine before it filled |
| 2020-06-21T02:15:00.000Z | sell_limit 9406.5 | cancelled by the engine before it filled |
| ... | 30 more | see decisions and requests in the run folder |

## Caveats

- Times are 1-minute bar open times: a fill is dated to the bar it happened in.
- USD figures convert the settlement currency at the exit price (inverse contract) or at 1 (USD stable quote); the exchange index price is not used.
- Stops trigger on trade price in the backtest and on mark price live; there is no margin, no liquidation, no partial fill and no queue model (docs/backtest-simbroker.md, Known biases).
- A backtest of the current engine also measures its known defects (docs/testing.md).

