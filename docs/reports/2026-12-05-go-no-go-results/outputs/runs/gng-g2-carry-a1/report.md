# Backtest report: gng-g2-carry-a1

Backtest only: no order was placed anywhere. Every figure below states its sample size.

## Run

| Item | Value |
|---|---|
| Config sha256 | f6f89c1aae8f7737ac1b199f55939f6c0e7ac546e8d2401a9da5879bf62e54ce |
| Ledger sha256 | 902ba0b6f26f002dacbd72bc1959b98e55df27e019b830f3a28e5c27658a0f82 |
| Code commit | 05736f0ccb9946e13ae0c839450672950d9c3ef6 |
| Instrument, venue | BTC-PERPETUAL, deribit |
| Replay range | 2020-05-01T08:00:00.000Z to 2025-11-01T08:00:00.000Z (end excluded) |
| Data loaded from | 2020-04-30T08:00:00.000Z |
| Data manifest sha256 | 6a774aa5e10fef198f14ada2a6eaab600fbda919b613a0e36926214fa65937b1 |
| Strategy | carry: one decision per daily close (docs/benchmark-carry.md) |
| Bars replayed | 2894400 |
| Cost settings | {"fillRule":"trade_through","slippageTicks":2,"sameBarMode":"pessimistic","restingGapFill":"limit","makerFee":0.00015,"takerFee":0.00035} (unlisted keys use the SimBroker defaults, docs/backtest-simbroker.md) |
| Starting equity | 1 BTC |
| Funding modelled | yes |
| Metrics seed, draws | 1, 10000 |

## Sample

Trades in the log: 20. In the R metrics: 0. Excluded: 20. Open at the end of the run: 1. Entries that never filled: 0.

- Excluded, 20: entry fill matches no recorded bracket

Exits: end_of_run 1, other 19

### Read this first

- 20 of 20 trades have no R multiple and are in no R metric (see exclusions).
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
| Daily returns | 2010 | 2010 | 2010.00 days, equity 1.000000 to 0.258760 BTC |
| Total return | -74.12% | 2010 | in BTC |
| Annualised return | -21.77% | 2010 | compounded, 365 days a year |
| Annualised volatility | 44.14% | 2010 | daily returns x sqrt(365) |
| Sharpe ratio | -0.34 (standard error 0.43) | 2010 | risk-free rate 0; standard error allows for skew and kurtosis, not autocorrelation |
| Max drawdown | 81.52% | 2011 | daily points |
| Annualised return / max drawdown | -0.27 | 2010 |  |
| Turnover (per year, multiple of mean equity) | 7.69 | 42 | n = fills |
| Fees | 0.007163 BTC (0.72% of start) | 42 | a cost; n = fills |
| Funding (received) | 0.186820 BTC (18.68% of start) | 1540740 | negative is paid; n = funding rows |
| Exposure | 59.6% | 42 | share of the window with a position; n = fills |
| Average gross leverage | 0.584 | 2010 | position notional / equity at the daily points |

| Year | Daily returns (n) | Return | Annualised volatility | Sharpe | |
|---|---|---|---|---|---|
| 2020 | 244 | -55.69% | 45.34% | -2.45 |  |
| 2021 | 365 | -7.77% | 69.69% | 0.23 |  |
| 2022 | 365 | 45.97% | 22.23% | 1.81 |  |
| 2023 | 365 | -21.85% | 32.20% | -0.60 |  |
| 2024 | 366 | -48.81% | 43.21% | -1.33 |  |
| 2025 | 305 | 8.43% | 36.05% | 0.45 |  |

## Risk-based metrics in USD (carry benchmark)

The same account valued in USD: BTC equity times the last 1-minute trade close at each daily point. The carry short hedges the BTC collateral, so this is its fair reading; while flat the account is long BTC (docs/benchmark-carry.md, "Which currency").

| Figure | Value | n | Note |
|---|---|---|---|
| Equity | 8778.50 to 28464.62 USD | 2010 | n = daily returns |
| Total return | 224.25% | 2010 | in USD |
| Annualised return | 23.81% | 2010 | compounded, 365 days a year |
| Annualised volatility | 37.78% | 2010 | daily returns x sqrt(365) |
| Sharpe ratio | 0.75 (standard error 0.43) | 2010 | risk-free rate 0 |
| Max drawdown | 59.67% | 2011 | daily points |
| Funding (received) | 7967.89 USD | 1540740 | each payment at the bar open it was valued at; negative is paid |
| Fees | 240.21 USD | 42 | each fee at its fill price |
| Days ending short | 71.49% | 1197 | compounded USD return |
| Days ending flat | 89.08% | 813 | compounded USD return |
| Days ending long | 0.00% | 0 | compounded USD return |

| Year | Daily returns (n) | Return in USD | Annualised volatility | Sharpe | |
|---|---|---|---|---|---|
| 2020 | 244 | 47.39% | 27.07% | 2.28 |  |
| 2021 | 365 | 49.03% | 42.95% | 1.15 |  |
| 2022 | 365 | -48.77% | 59.47% | -0.83 |  |
| 2023 | 365 | 100.84% | 30.09% | 2.47 |  |
| 2024 | 366 | 11.55% | 25.39% | 0.56 |  |
| 2025 | 305 | 28.62% | 22.67% | 1.44 |  |

## Caveats

- This run is the funding-carry benchmark (docs/benchmark-carry.md). It places no stop, so it has no R multiple: every trade is excluded from the R metrics. Its short hedges the BTC collateral, so the BTC figures above hold a short-BTC exposure while it is short: read it in USD (the USD section).
- A trade open at the end of the run is marked at the last replayed close, with a pretend taker exit fee, and counted with exit reason end_of_run.
- Times are 1-minute bar open times: a fill is dated to the bar it happened in.
- USD figures convert the settlement currency at the exit price (inverse contract) or at 1 (USD stable quote); the exchange index price is not used.
- Stops trigger on trade price in the backtest and on mark price live; there is no margin, no liquidation, no partial fill and no queue model (docs/backtest-simbroker.md, Known biases).
- A backtest of the current engine also measures its known defects (docs/testing.md).

