# Backtest report: gng-g2-tsmom-long-only-a1

Backtest only: no order was placed anywhere. Every figure below states its sample size.

## Run

| Item | Value |
|---|---|
| Config sha256 | 1bc8f32913192e88632ce03290bdc85b2ae5e49b7b7fc541e7166111d7bb1c0e |
| Ledger sha256 | 2f066a3082a6ed35976281eaee914b76050ad35f68a9be1adb1d79d2a6581594 |
| Code commit | 05736f0ccb9946e13ae0c839450672950d9c3ef6 |
| Instrument, venue | BTC-PERPETUAL, deribit |
| Replay range | 2020-05-01T08:00:00.000Z to 2025-11-01T08:00:00.000Z (end excluded) |
| Data loaded from | 2020-02-05T08:00:00.000Z |
| Data manifest sha256 | 6a774aa5e10fef198f14ada2a6eaab600fbda919b613a0e36926214fa65937b1 |
| Strategy | tsmom: one decision per daily close (docs/benchmark-tsmom.md) |
| Bars replayed | 2894400 |
| Cost settings | {"fillRule":"trade_through","slippageTicks":2,"sameBarMode":"pessimistic","restingGapFill":"limit","makerFee":0.00015,"takerFee":0.00035} (unlisted keys use the SimBroker defaults, docs/backtest-simbroker.md) |
| Starting equity | 1 BTC |
| Funding modelled | yes |
| Metrics seed, draws | 1, 10000 |

## Sample

Trades in the log: 46. In the R metrics: 0. Excluded: 46. Open at the end of the run: 0. Entries that never filled: 0.

- Excluded, 46: entry fill matches no recorded bracket

Exits: other 46

### Read this first

- 46 of 46 trades have no R multiple and are in no R metric (see exclusions).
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
| Daily returns | 2010 | 2010 | 2010.00 days, equity 1.000000 to 2.201339 BTC |
| Total return | 120.13% | 2010 | in BTC |
| Annualised return | 15.41% | 2010 | compounded, 365 days a year |
| Annualised volatility | 15.73% | 2010 | daily returns x sqrt(365) |
| Sharpe ratio | 0.99 (standard error 0.43) | 2010 | risk-free rate 0; standard error allows for skew and kurtosis, not autocorrelation |
| Max drawdown | 18.51% | 2011 | daily points |
| Annualised return / max drawdown | 0.83 | 2010 |  |
| Turnover (per year, multiple of mean equity) | 7.41 | 120 | n = fills |
| Fees | 0.023861 BTC (2.39% of start) | 120 | a cost; n = fills |
| Funding (received) | -0.269716 BTC (-26.97% of start) | 1553702 | negative is paid; n = funding rows |
| Exposure | 62.9% | 120 | share of the window with a position; n = fills |
| Average gross leverage | 0.243 | 2010 | position notional / equity at the daily points |

| Year | Daily returns (n) | Return | Annualised volatility | Sharpe | |
|---|---|---|---|---|---|
| 2020 | 244 | 49.38% | 19.94% | 3.11 |  |
| 2021 | 365 | 0.15% | 15.80% | 0.09 |  |
| 2022 | 365 | -8.02% | 6.29% | -1.30 |  |
| 2023 | 365 | 32.25% | 17.33% | 1.70 |  |
| 2024 | 366 | 20.02% | 17.19% | 1.14 |  |
| 2025 | 305 | 0.78% | 15.74% | 0.14 |  |

## Caveats

- This run is the tsmom benchmark (docs/benchmark-tsmom.md). It places no stop, so it has no R multiple: every trade is excluded from the R metrics. Compare it on the risk-based metrics.
- Times are 1-minute bar open times: a fill is dated to the bar it happened in.
- USD figures convert the settlement currency at the exit price (inverse contract) or at 1 (USD stable quote); the exchange index price is not used.
- Stops trigger on trade price in the backtest and on mark price live; there is no margin, no liquidation, no partial fill and no queue model (docs/backtest-simbroker.md, Known biases).
- A backtest of the current engine also measures its known defects (docs/testing.md).

