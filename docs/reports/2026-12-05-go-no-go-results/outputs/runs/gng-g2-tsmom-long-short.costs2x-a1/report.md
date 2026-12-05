# Backtest report: gng-g2-tsmom-long-short.costs2x-a1

Backtest only: no order was placed anywhere. Every figure below states its sample size.

## Run

| Item | Value |
|---|---|
| Config sha256 | 623956f264dc99adc47f8f07a6f2bb2b4ff380b5ced783248d9d1ee1c94dac46 |
| Ledger sha256 | c0cf85d8dc92c8e1dad6ff175489d2bfd2719d871f60b4fec1072cf1d30fe52b |
| Code commit | 05736f0ccb9946e13ae0c839450672950d9c3ef6 |
| Instrument, venue | BTC-PERPETUAL, deribit |
| Replay range | 2020-05-01T08:00:00.000Z to 2025-11-01T08:00:00.000Z (end excluded) |
| Data loaded from | 2020-02-05T08:00:00.000Z |
| Data manifest sha256 | 6a774aa5e10fef198f14ada2a6eaab600fbda919b613a0e36926214fa65937b1 |
| Strategy | tsmom: one decision per daily close (docs/benchmark-tsmom.md) |
| Bars replayed | 2894400 |
| Cost settings | {"fillRule":"trade_through","slippageTicks":4,"sameBarMode":"pessimistic","restingGapFill":"limit","makerFee":0.0003,"takerFee":0.0007} (unlisted keys use the SimBroker defaults, docs/backtest-simbroker.md) |
| Starting equity | 1 BTC |
| Funding modelled | yes |
| Metrics seed, draws | 1, 10000 |

## Sample

Trades in the log: 93. In the R metrics: 0. Excluded: 93. Open at the end of the run: 1. Entries that never filled: 0.

- Excluded, 93: entry fill matches no recorded bracket

Exits: end_of_run 1, other 92

### Read this first

- 93 of 93 trades have no R multiple and are in no R metric (see exclusions).
- 1 trade(s) were still open at the end of the run.
- No trades with an R multiple: no metric is defined.

## Metrics

| Figure | Value | n | Note |
|---|---|---|---|
| (no trades) | n/a | 0 | No metric is defined without trades |

## Results by calendar year (year of exit)

| Year | n | Total R | Mean R | Win rate | |
|---|---|---|---|---|---|
| 2020 | 0 | n/a | n/a | n/a | small sample |
| 2021 | 0 | n/a | n/a | n/a | small sample |
| 2022 | 0 | n/a | n/a | n/a | small sample |
| 2023 | 0 | n/a | n/a | n/a | small sample |
| 2024 | 0 | n/a | n/a | n/a | small sample |
| 2025 | 0 | n/a | n/a | n/a | small sample |

## Risk-based metrics (no stop needed)

Daily equity returns in the settlement currency at the venue's daily close, for any strategy, with or without an R multiple (docs/backtest-metrics.md, "Risk-based metrics").

| Figure | Value | n | Note |
|---|---|---|---|
| Daily returns | 2010 | 2010 | 2010.00 days, equity 1.000000 to 2.597119 BTC |
| Total return | 159.71% | 2010 | in BTC |
| Annualised return | 18.92% | 2010 | compounded, 365 days a year |
| Annualised volatility | 20.79% | 2010 | daily returns x sqrt(365) |
| Sharpe ratio | 0.94 (standard error 0.42) | 2010 | risk-free rate 0; standard error allows for skew and kurtosis, not autocorrelation |
| Max drawdown | 20.13% | 2011 | daily points |
| Annualised return / max drawdown | 0.94 | 2010 |  |
| Turnover (per year, multiple of mean equity) | 14.45 | 132 | n = fills |
| Fees | 0.109301 BTC (10.93% of start) | 132 | a cost; n = fills |
| Funding (received) | -0.302327 BTC (-30.23% of start) | 2364480 | negative is paid; n = funding rows |
| Exposure | 100.0% | 132 | share of the window with a position; n = fills |
| Average gross leverage | 0.387 | 2010 | position notional / equity at the daily points |

| Year | Daily returns (n) | Return | Annualised volatility | Sharpe | |
|---|---|---|---|---|---|
| 2020 | 244 | 49.44% | 20.21% | 3.08 |  |
| 2021 | 365 | 5.91% | 19.51% | 0.39 |  |
| 2022 | 365 | 21.61% | 20.69% | 1.05 |  |
| 2023 | 365 | 17.71% | 21.28% | 0.87 |  |
| 2024 | 366 | 13.56% | 21.66% | 0.69 |  |
| 2025 | 305 | 0.94% | 21.26% | 0.16 |  |

## Ledger anomalies

- position_flipped at 2020-05-03T08:00:00.000Z
- position_flipped at 2020-07-02T08:00:00.000Z
- position_flipped at 2020-07-05T08:00:00.000Z
- position_flipped at 2020-07-09T08:00:00.000Z
- position_flipped at 2020-07-13T08:00:00.000Z
- position_flipped at 2020-07-14T08:00:00.000Z
- position_flipped at 2020-07-17T08:00:00.000Z
- position_flipped at 2020-07-18T08:00:00.000Z
- position_flipped at 2020-07-20T08:00:00.000Z
- position_flipped at 2020-09-22T08:00:00.000Z
- position_flipped at 2020-10-02T08:00:00.000Z
- position_flipped at 2021-05-07T08:00:00.000Z
- position_flipped at 2021-05-08T08:00:00.000Z
- position_flipped at 2021-05-09T08:00:00.000Z
- position_flipped at 2021-05-10T08:00:00.000Z
- position_flipped at 2021-05-13T08:00:00.000Z
- position_flipped at 2021-07-26T08:00:00.000Z
- position_flipped at 2021-09-26T08:00:00.000Z
- position_flipped at 2021-09-27T08:00:00.000Z
- position_flipped at 2021-12-04T08:00:00.000Z
- position_flipped at 2022-03-03T08:00:00.000Z
- position_flipped at 2022-03-04T08:00:00.000Z
- position_flipped at 2022-03-19T08:00:00.000Z
- position_flipped at 2022-04-07T08:00:00.000Z
- position_flipped at 2022-04-08T08:00:00.000Z
- position_flipped at 2022-04-11T08:00:00.000Z
- position_flipped at 2022-04-16T08:00:00.000Z
- position_flipped at 2022-04-18T08:00:00.000Z
- position_flipped at 2022-04-19T08:00:00.000Z
- position_flipped at 2022-04-26T08:00:00.000Z
- position_flipped at 2022-08-09T08:00:00.000Z
- position_flipped at 2022-08-19T08:00:00.000Z
- position_flipped at 2022-08-23T08:00:00.000Z
- position_flipped at 2022-08-24T08:00:00.000Z
- position_flipped at 2022-09-10T08:00:00.000Z
- position_flipped at 2022-09-12T08:00:00.000Z
- position_flipped at 2022-09-13T08:00:00.000Z
- position_flipped at 2022-09-14T08:00:00.000Z
- position_flipped at 2022-10-04T08:00:00.000Z
- position_flipped at 2022-10-07T08:00:00.000Z
- position_flipped at 2022-10-26T08:00:00.000Z
- position_flipped at 2022-10-28T08:00:00.000Z
- position_flipped at 2022-10-29T08:00:00.000Z
- position_flipped at 2022-11-04T08:00:00.000Z
- position_flipped at 2022-11-05T08:00:00.000Z
- position_flipped at 2022-11-06T08:00:00.000Z
- position_flipped at 2023-01-09T08:00:00.000Z
- position_flipped at 2023-01-11T08:00:00.000Z
- position_flipped at 2023-01-12T08:00:00.000Z
- position_flipped at 2023-03-11T08:00:00.000Z
- position_flipped at 2023-03-13T08:00:00.000Z
- position_flipped at 2023-05-13T08:00:00.000Z
- position_flipped at 2023-05-23T08:00:00.000Z
- position_flipped at 2023-05-24T08:00:00.000Z
- position_flipped at 2023-06-09T08:00:00.000Z
- position_flipped at 2023-06-10T08:00:00.000Z
- position_flipped at 2023-06-21T08:00:00.000Z
- position_flipped at 2023-07-29T08:00:00.000Z
- position_flipped at 2023-07-30T08:00:00.000Z
- position_flipped at 2023-08-17T08:00:00.000Z
- position_flipped at 2023-10-13T08:00:00.000Z
- position_flipped at 2024-01-31T08:00:00.000Z
- position_flipped at 2024-02-05T08:00:00.000Z
- position_flipped at 2024-04-29T08:00:00.000Z
- position_flipped at 2024-05-16T08:00:00.000Z
- position_flipped at 2024-06-01T08:00:00.000Z
- position_flipped at 2024-06-05T08:00:00.000Z
- position_flipped at 2024-06-17T08:00:00.000Z
- position_flipped at 2024-07-20T08:00:00.000Z
- position_flipped at 2024-08-04T08:00:00.000Z
- position_flipped at 2024-09-02T08:00:00.000Z
- position_flipped at 2024-09-04T08:00:00.000Z
- position_flipped at 2024-09-19T08:00:00.000Z
- position_flipped at 2024-09-21T08:00:00.000Z
- position_flipped at 2024-09-24T08:00:00.000Z
- position_flipped at 2025-02-03T08:00:00.000Z
- position_flipped at 2025-02-04T08:00:00.000Z
- position_flipped at 2025-02-12T08:00:00.000Z
- position_flipped at 2025-02-18T08:00:00.000Z
- position_flipped at 2025-02-19T08:00:00.000Z
- position_flipped at 2025-02-21T08:00:00.000Z
- position_flipped at 2025-02-22T08:00:00.000Z
- position_flipped at 2025-02-23T08:00:00.000Z
- position_flipped at 2025-02-24T08:00:00.000Z
- position_flipped at 2025-04-23T08:00:00.000Z
- position_flipped at 2025-09-04T08:00:00.000Z
- position_flipped at 2025-09-15T08:00:00.000Z
- position_flipped at 2025-09-25T08:00:00.000Z
- position_flipped at 2025-09-27T08:00:00.000Z
- position_flipped at 2025-10-11T08:00:00.000Z
- position_flipped at 2025-10-24T08:00:00.000Z
- position_flipped at 2025-10-29T08:00:00.000Z

## Caveats

- This run is the tsmom benchmark (docs/benchmark-tsmom.md). It places no stop, so it has no R multiple: every trade is excluded from the R metrics. Compare it on the risk-based metrics.
- A trade open at the end of the run is marked at the last replayed close, with a pretend taker exit fee, and counted with exit reason end_of_run.
- Times are 1-minute bar open times: a fill is dated to the bar it happened in.
- USD figures convert the settlement currency at the exit price (inverse contract) or at 1 (USD stable quote); the exchange index price is not used.
- Stops trigger on trade price in the backtest and on mark price live; there is no margin, no liquidation, no partial fill and no queue model (docs/backtest-simbroker.md, Known biases).
- A backtest of the current engine also measures its known defects (docs/testing.md).

