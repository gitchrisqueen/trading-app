# Backtest report: gng-holdout-a1-g2

Backtest only: no order was placed anywhere. Every figure below states its sample size.

## Run

| Item | Value |
|---|---|
| Config sha256 | 43cd609f8c83c7cfa95b8065c9b8337eaa0f5c5d438193d0a441ba5c1c05a118 |
| Ledger sha256 | 0b8bf6dc2c7dbebb71358491681cad74cebb6dd70dac029e0402f046aaf2ed51 |
| Code commit | unknown |
| Instrument, venue | BTC-PERPETUAL, deribit |
| Replay range | 2025-12-01T08:00:00.000Z to 2026-12-01T08:00:00.000Z (end excluded) |
| Data loaded from | 2025-11-30T08:00:00.000Z |
| Data manifest sha256 | ce4909bf8ed1067a24b8965dd7bc20406ce5c72129cbc115b35f1207df0f4f29 |
| Strategy | carry: one decision per daily close (docs/benchmark-carry.md) |
| Bars replayed | 525600 |
| Cost settings | {"fillRule":"trade_through","slippageTicks":2,"sameBarMode":"pessimistic","restingGapFill":"limit","makerFee":0.00015,"takerFee":0.00035} (unlisted keys use the SimBroker defaults, docs/backtest-simbroker.md) |
| Starting equity | 1 BTC |
| Funding modelled | yes |
| Metrics seed, draws | 1, 10000 |

## Sample

Trades in the log: 2. In the R metrics: 0. Excluded: 2. Open at the end of the run: 0. Entries that never filled: 0.

- Excluded, 2: entry fill matches no recorded bracket

Exits: other 2

### Read this first

- 2 of 2 trades have no R multiple and are in no R metric (see exclusions).
- No trades with an R multiple: no metric is defined.

## Metrics

| Figure | Value | n | Note |
|---|---|---|---|
| (no trades) | n/a | 0 | No metric is defined without trades |

## Results by calendar year (year of exit)

| Year | n | Total R | Mean R | Win rate | |
|---|---|---|---|---|---|
| 2025 | 0 | n/a | n/a | n/a | small sample |
| 2026 | 0 | n/a | n/a | n/a | small sample |

## Risk-based metrics (no stop needed)

Daily equity returns in the settlement currency at the venue's daily close, for any strategy, with or without an R multiple (docs/backtest-metrics.md, "Risk-based metrics").

| Figure | Value | n | Note |
|---|---|---|---|
| Daily returns | 365 | 365 | 365.00 days, equity 1.000000 to 1.553893 BTC |
| Total return | 55.39% | 365 | in BTC |
| Annualised return | 55.39% | 365 | compounded, 365 days a year |
| Annualised volatility | 29.76% | 365 | daily returns x sqrt(365) |
| Sharpe ratio | 1.63 (standard error 0.97) | 365 | risk-free rate 0; standard error allows for skew and kurtosis, not autocorrelation |
| Max drawdown | 26.87% | 366 | daily points |
| Annualised return / max drawdown | 2.06 | 365 |  |
| Turnover (per year, multiple of mean equity) | 4.20 | 4 | n = fills |
| Fees | 0.001858 BTC (0.19% of start) | 4 | a cost; n = fills |
| Funding (received) | 0.022293 BTC (2.23% of start) | 199620 | negative is paid; n = funding rows |
| Exposure | 47.1% | 4 | share of the window with a position; n = fills |
| Average gross leverage | 0.468 | 365 | position notional / equity at the daily points |

| Year | Daily returns (n) | Return | Annualised volatility | Sharpe | |
|---|---|---|---|---|---|
| 2025 | 30 | 1.15% | 9.70% | 1.48 |  |
| 2026 | 335 | 53.63% | 30.93% | 1.67 |  |

## Risk-based metrics in USD (carry benchmark)

The same account valued in USD: BTC equity times the last 1-minute trade close at each daily point. The carry short hedges the BTC collateral, so this is its fair reading; while flat the account is long BTC (docs/benchmark-carry.md, "Which currency").

| Figure | Value | n | Note |
|---|---|---|---|
| Equity | 86576.00 to 94230.40 USD | 365 | n = daily returns |
| Total return | 8.84% | 365 | in USD |
| Annualised return | 8.84% | 365 | compounded, 365 days a year |
| Annualised volatility | 29.44% | 365 | daily returns x sqrt(365) |
| Sharpe ratio | 0.43 (standard error 1.00) | 365 | risk-free rate 0 |
| Max drawdown | 28.01% | 366 | daily points |
| Funding (received) | 1760.07 USD | 199620 | each payment at the bar open it was valued at; negative is paid |
| Fees | 124.98 USD | 4 | each fee at its fill price |
| Days ending short | 1.43% | 172 | compounded USD return |
| Days ending flat | 7.31% | 193 | compounded USD return |
| Days ending long | 0.00% | 0 | compounded USD return |

| Year | Daily returns (n) | Return in USD | Annualised volatility | Sharpe | |
|---|---|---|---|---|---|
| 2025 | 30 | 3.43% | 39.51% | 1.23 |  |
| 2026 | 335 | 5.23% | 28.43% | 0.34 |  |

## Caveats

- This run is the funding-carry benchmark (docs/benchmark-carry.md). It places no stop, so it has no R multiple: every trade is excluded from the R metrics. Its short hedges the BTC collateral, so the BTC figures above hold a short-BTC exposure while it is short: read it in USD (the USD section).
- Times are 1-minute bar open times: a fill is dated to the bar it happened in.
- USD figures convert the settlement currency at the exit price (inverse contract) or at 1 (USD stable quote); the exchange index price is not used.
- Stops trigger on trade price in the backtest and on mark price live; there is no margin, no liquidation, no partial fill and no queue model (docs/backtest-simbroker.md, Known biases).
- A backtest of the current engine also measures its known defects (docs/testing.md).

