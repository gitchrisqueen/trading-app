# Backtest report: gng-g2-v01c-portfolio-a1-02-ETH-PERPETUAL-daily

Backtest only: no order was placed anywhere. Every figure below states its sample size.

## Run

| Item | Value |
|---|---|
| Config sha256 | 144c833051d4883f2fdbca0b9b4fcedd53918d53cde56ce0f025d1d52c8819d5 |
| Ledger sha256 | dbe896a70ff309d602ab381efacc3d2db268736445ea7db4b7e4835fa1e32f87 |
| Code commit | 05736f0ccb9946e13ae0c839450672950d9c3ef6 |
| Instrument, venue | ETH-PERPETUAL, deribit |
| Replay range | 2020-05-01T08:00:00.000Z to 2025-11-01T08:00:00.000Z (end excluded) |
| Data loaded from | 2020-01-29T08:00:00.000Z |
| Data manifest sha256 | eb267d43af8421857c293f10c97f9a33c3f13fdbc5f877dcd5a57af8a40a0f73 |
| Timeframes (HTF / ITF / LTF) | 1D / 60 / 15 |
| Bars replayed | 2894400 |
| Cost settings | {"fillRule":"trade_through","slippageTicks":2,"sameBarMode":"pessimistic","restingGapFill":"limit","makerFee":0.00015,"takerFee":0.00035} (unlisted keys use the SimBroker defaults, docs/backtest-simbroker.md) |
| Starting equity | 1 ETH |
| Funding modelled | yes |
| Metrics seed, draws | 1, 10000 |

## Sample

Trades in the log: 90. In the R metrics: 90. Excluded: 0. Open at the end of the run: 0. Entries that never filled: 75.

Exits: breakeven_stop 5, stop 64, target 21

### Read this first

- 90 trades is below the 100-trade floor of the go/no-go criteria.
- The bootstrap interval rests on 15 weekly blocks (fewer than 30); it is probably too narrow.
- The measured expectancy (-0.384 R) is no larger than the smallest edge this sample can tell from zero (0.575 R).

## Metrics

| Figure | Value | n | Note |
|---|---|---|---|
| Trades with an R multiple | 90 | 90 | 0 excluded |
| Win rate | 23.3% | 90 | 21 wins, 69 losses, 0 breakeven; 95% Wilson 15.8% to 33.1% |
| Expectancy (mean R) | -0.384 | 90 | total -34.53 R; standard error 0.195 |
| 95% block-bootstrap interval of mean R | [-0.783, 0.013] | 90 | 15 weekly blocks, 10000 draws, seed 1; not reliable: fewer than 30 trades or 30 weekly blocks (90 trades, 15 blocks): the interval is too rough to say whether it excludes zero |
| Median R | -1.275 | 90 |  |
| Profit factor | 0.64 | 90 | gross profit 60.56 R, gross loss 95.08 R |
| Average win (R) | 2.884 | 21 |  |
| Average loss (R) | -1.378 | 69 |  |
| Max drawdown (R) | 36.72 | 90 | cumulative R, closed trades |
| Max drawdown (% of equity) | 17.1% at 0.50% risk; 31.7% at 1.00% risk | 90 | fixed fraction of equity risked per trade |
| Longest losing streak | 9 | 90 | trades with R <= 0 |
| Exposure | 0.3% | 90 | share of the replay window in a position |
| Trades per month | 1.36 | 90 | all trades in the log |
| Best year share of total R | n/a (total R is not above 0: a share of it is not meaningful) | 90 |  |
| Best 5% of trades, share of total R | n/a (total R is not above 0: a share of it is not meaningful) | 90 |  |
| Fees (R, a cost) | 18.81 | 90 |  |
| Funding (R, received) | -0.05 | 90 |  |
| Smallest edge this sample reliably tells from zero (95%, 80% power) | 0.575 R | 90 | an edge of 0.404 R (the 95% interval half-width) is missed half the time |

## Results by calendar year (year of exit)

| Year | n | Total R | Mean R | Win rate | |
|---|---|---|---|---|---|
| 2020 | 90 | -34.53 | -0.384 | 23.3% |  |
| 2021 | 0 | n/a | n/a | n/a | small sample |
| 2022 | 0 | n/a | n/a | n/a | small sample |
| 2023 | 0 | n/a | n/a | n/a | small sample |
| 2024 | 0 | n/a | n/a | n/a | small sample |
| 2025 | 0 | n/a | n/a | n/a | small sample |

## Risk-based metrics (no stop needed)

Daily equity returns in the settlement currency at the venue's daily close, for any strategy, with or without an R multiple (docs/backtest-metrics.md, "Risk-based metrics").

| Figure | Value | n | Note |
|---|---|---|---|
| Daily returns | 2010 | 2010 | 2010.00 days, equity 1.000000 to 0.875980 ETH |
| Total return | -12.40% | 2010 | in ETH |
| Annualised return | -2.38% | 2010 | compounded, 365 days a year |
| Annualised volatility | 4.71% | 2010 | daily returns x sqrt(365) |
| Sharpe ratio | -0.49 (standard error 0.44) | 2010 | risk-free rate 0; standard error allows for skew and kurtosis, not autocorrelation |
| Max drawdown | 14.01% | 2011 | daily points |
| Annualised return / max drawdown | -0.17 | 2010 |  |
| Turnover (per year, multiple of mean equity) | 87.31 | 180 | n = fills |
| Fees | 0.096798 ETH (9.68% of start) | 180 | a cost; n = fills |
| Funding (received) | -0.000633 ETH (-0.06% of start) | 7812 | negative is paid; n = funding rows |
| Exposure | 0.3% | 180 | share of the window with a position; n = fills |
| Average gross leverage | 0.006 | 2010 | position notional / equity at the daily points |

| Year | Daily returns (n) | Return | Annualised volatility | Sharpe | |
|---|---|---|---|---|---|
| 2020 | 244 | -12.40% | 13.51% | -1.40 |  |
| 2021 | 365 | 0.00% | 0.00% | n/a |  |
| 2022 | 365 | 0.00% | 0.00% | n/a |  |
| 2023 | 365 | 0.00% | 0.00% | n/a |  |
| 2024 | 366 | 0.00% | 0.00% | n/a |  |
| 2025 | 305 | 0.00% | 0.00% | n/a |  |

## Entries that never filled

| Placed | Order | Reason |
|---|---|---|
| 2020-05-02T14:30:00.000Z | buy_limit 213 | cancelled by the engine before it filled |
| 2020-05-03T01:15:00.000Z | sell_limit 219.85 | cancelled by the engine before it filled |
| 2020-05-03T07:00:00.000Z | buy_limit 213.25 | cancelled by the engine before it filled |
| 2020-05-04T11:00:00.000Z | buy_limit 196.75 | cancelled by the engine before it filled |
| 2020-05-04T15:00:00.000Z | buy_limit 203.25 | cancelled by the engine before it filled |
| 2020-05-05T03:15:00.000Z | buy_limit 204.2 | cancelled by the engine before it filled |
| 2020-05-09T14:45:00.000Z | sell_limit 213.65 | cancelled by the engine before it filled |
| 2020-05-14T01:30:00.000Z | sell_limit 200.1 | cancelled by the engine before it filled |
| 2020-05-14T03:00:00.000Z | sell_limit 200.1 | cancelled by the engine before it filled |
| 2020-05-14T06:00:00.000Z | sell_limit 200.1 | cancelled by the engine before it filled |
| 2020-05-14T14:45:00.000Z | sell_limit 203.4 | cancelled by the engine before it filled |
| 2020-05-20T07:15:00.000Z | buy_limit 211.5 | cancelled by the engine before it filled |
| 2020-05-21T08:15:00.000Z | sell_limit 209.5 | cancelled by the engine before it filled |
| 2020-05-21T16:00:00.000Z | sell_limit 199.85 | cancelled by the engine before it filled |
| 2020-05-22T00:00:00.000Z | sell_limit 199.3 | cancelled by the engine before it filled |
| 2020-05-22T18:15:00.000Z | sell_limit 209.5 | cancelled by the engine before it filled |
| 2020-05-22T19:15:00.000Z | sell_limit 209.5 | cancelled by the engine before it filled |
| 2020-05-24T06:00:00.000Z | buy_limit 208.45 | cancelled by the engine before it filled |
| 2020-05-25T07:00:00.000Z | buy_limit 202.05 | cancelled by the engine before it filled |
| 2020-05-25T08:30:00.000Z | buy_limit 202.85 | cancelled by the engine before it filled |
| ... | 55 more | see decisions and requests in the run folder |

## Caveats

- Times are 1-minute bar open times: a fill is dated to the bar it happened in.
- USD figures convert the settlement currency at the exit price (inverse contract) or at 1 (USD stable quote); the exchange index price is not used.
- Stops trigger on trade price in the backtest and on mark price live; there is no margin, no liquidation, no partial fill and no queue model (docs/backtest-simbroker.md, Known biases).
- A backtest of the current engine also measures its known defects (docs/testing.md).

