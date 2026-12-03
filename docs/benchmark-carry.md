# Funding-carry benchmark (`strategy: "carry"`)

A plain funding-carry rule on one perpetual, fixed in advance, so that every zone variant can be compared with it on the
same data and costs ([plan](plans/strategy-alignment-plan.md), section 8, V06: "Funding-carry benchmark (perpetual
only)"). The plan judges a plain carry or trend rule at least as likely to win as any zone variant. This is the second
yardstick, next to the time-series momentum benchmark ([benchmark-tsmom.md](benchmark-tsmom.md)). If it turns out to be
the better strategy, that is a result, not a failure of the benchmark; if it shows no edge, that is a result too.

Backtest only. `src/strategies/carry.js` refuses to start on any connector but the historical one
(`HistoricalDataConnector`), so it cannot be run against the live Deribit connector; a test checks this, and another
checks that nothing in `src/app.js` or `src/engine/` builds it. No live order path is added.

## The idea on an inverse contract

BTC-PERPETUAL is an inverse contract: its size is in USD, and margin, profit, fees and funding are in BTC. The account
holds BTC as collateral. That collateral is the spot leg of a cash-and-carry trade, so no separate spot position is
needed:

- A **short** of `equity x price` USD hedges the collateral. With collateral `E0` BTC at price `P0` and a short of
  `Q = E0 x P0` USD, the BTC equity at price `P` is `E0 + Q x (1/P - 1/P0) = Q / P`, worth `Q` USD whatever `P` is.
  The account is USD-neutral, and it is paid funding whenever the funding rate is positive (longs pay shorts). Because
  the contract pays in BTC, this hedge stays exact as the price moves: the target size changes only with funding and
  fees, so the rule rarely has to resize.
- A **long** on this contract adds BTC exposure to collateral that is already BTC: it is not carry. **The rule never
  goes long.** When funding does not pay shorts, it is flat.
- **Flat** is not neutral. A flat BTC-margined account holds BTC, so in USD it is long BTC; in BTC it earns nothing.

## The rule

One decision per day, at the close of Deribit's daily bar (08:00 UTC):

1. **Signal.** The realised funding of the last `lookbackDays`, from the hourly rows of the fetched funding history.
   Each row's `time_ms` is the END of the hour its `interest_1h` covers ([backtest.md](backtest.md), "Funding history"),
   so the decision at time `t` reads only the rows with `t - lookbackDays < time_ms <= t`: hours that have ended. The
   signal is annualised: `mean(interest_1h) x 24 x annualisationDays`. If fewer than `minCoverage` of the window's
   hours have a row, the day is skipped and the position is kept; the decision record says why.
2. **State.** Flat goes short when the signal is above `entryThresholdAnnualised`. Short stays short while the signal is
   above `exitThresholdAnnualised`, and goes flat when it is not. The direction is only ever short or flat.
3. **Size.** Short `weight x equity x price` USD, where equity is the BTC equity (open position marked at the close)
   and price is the daily close. Rounded down to whole 10 USD contracts.
4. **Rebalance band.** Trade only on a change of state, or when the target differs from the position by more than
   `rebalanceBand` x one equity's worth (`equity x price` USD). Otherwise hold.
5. **Execution.** One market order for the difference, placed at the daily close. The simulated broker fills it at the
   open of the next 1-minute bar minus `slippageTicks` (a sell) or plus (a buy), at the taker fee
   ([backtest-simbroker.md](backtest-simbroker.md), "Market orders"). It is never filled on the bar that produced the
   signal.
6. **No stops, no targets.** A 1x short that hedges the collateral has no price risk to stop out in USD terms.

The funding the account receives or pays is the broker's, not the strategy's: the broker charges funding on every
1-minute bar on the position held at the bar's open, from the same file ([backtest-simbroker.md](backtest-simbroker.md),
"Account"). The strategy reads the file only as its signal.

## Parameters

Every parameter is in one object (`DEFAULTS` in `src/strategies/carry.js`). A config file overrides any of them with
`"carry": {...}`; unknown keys are refused. The block below is the defaults, and
`__tests__/strategies.carry.unit.test.js` fails if the code and this block differ.

<!-- carry-defaults:start -->
```json
{
  "lookbackDays": 7,
  "annualisationDays": 365,
  "entryThresholdAnnualised": 0.05,
  "exitThresholdAnnualised": 0,
  "minCoverage": 0.9,
  "weight": 1,
  "rebalanceBand": 0.1
}
```
<!-- carry-defaults:end -->

| Parameter | Default | Source |
|---|---|---|
| `lookbackDays` | 7 | Research default. He, Manela, Ross and von Wachter show Bitcoin funding as "the 7-day moving average annualized funding rate" (their Figure 2, read in the paper's text, arXiv v7). That is how they smooth it for display, not a trading rule they test; it is used here as a plain convention and is not tuned |
| `annualisationDays` | 365 | Convention: BTC trades every day, as in [benchmark-tsmom.md](benchmark-tsmom.md) |
| `entryThresholdAnnualised` | 0.05 (5% a year) | Research default, set from the default costs. A round trip at the default taker fee (0.035% a side) costs 0.07% of notional, plus 2 ticks of slippage a side (about 0.002% at 50,000 USD). One look-back window of funding at 5% a year is 0.05 x 7 / 365 = 0.096% of notional, so a position opened at the threshold that lasts one window pays for its round trip. No source fixes the value |
| `exitThresholdAnnualised` | 0 | Research default. The short is kept while the trailing funding still pays shorts, and closed once it does not. The gap between entry and exit is there so that small moves around the entry threshold do not pay a round trip each time |
| `minCoverage` | 0.9 | Research default: a data-quality guard. A window with more than a tenth of its hours missing is not trusted, and the day is skipped (the position is kept) |
| `weight` | 1 (1 x equity) | The cash-and-carry trade holds equal spot and futures legs. He, Manela, Ross and von Wachter: "arbitrageurs who borrow cash to long the spot and simultaneously short the futures would receive the funding rate" (paper text). Here the BTC collateral is the spot leg, so a short of 1 x equity hedges all of it. Values above 1 are refused: that would be a short BTC bet, not carry |
| `rebalanceBand` | 0.10 (10% of one equity's worth) | Convention, the same value as the tsmom benchmark. With an inverse contract the hedge does not drift with the price (above), so the band only acts when funding and fees have changed the equity by more than a tenth |

**Decision time.** The close of Deribit's daily bar at 08:00 UTC, the same as the tsmom benchmark: the connector's only
daily bar ([backtest-data.md](backtest-data.md)). Funding accrues continuously on Deribit, so a daily decision sees
every hour that has ended.

**What was fixed before any result was seen.** All of the above, the instrument (BTC-PERPETUAL), the daily decision
time, the market-order execution, the default costs (the simulated broker's defaults: taker 0.035%, 2 ticks of
slippage), the research period, the one configuration to run and the way it is judged (below). This document was
committed before the first real-data run. No parameter is changed after a run.

## Which currency it is judged in

Every existing metric is in the settlement currency, BTC. For this benchmark that view mixes two things:

| State | In BTC | In USD |
|---|---|---|
| Short (hedged) | Short BTC: equity `= Q / P` rises when the price falls and falls when it rises, plus funding | Flat: `Q` USD, plus funding received, minus fees |
| Flat | Flat: no return | Long BTC: the collateral moves with the price |

Neither currency isolates the carry on its own. The run is therefore reported both ways:

- **The fair reading is in USD**, because the strategy's purpose is to hold a USD-neutral position that collects
  funding. The report adds a section "Risk-based metrics in USD (carry benchmark)": BTC equity times the last 1-minute
  trade close at each daily point, the same return, volatility, Sharpe and drawdown measures, funding received and
  fees in USD (each valued at the price of its own row), and the daily USD returns split by the position held at the
  end of each day (short, flat, long). The **days that end short** are the carry: their USD return is funding minus
  fees minus the small hedge error. The **days that end flat** are a long BTC position in USD, not carry, and must be
  read as such.
- **The BTC figures** are the leaderboard's unit, the same as for every other strategy. For this benchmark the BTC
  number is funding minus fees plus a short BTC position during the short periods. Over a period in which BTC rose,
  that short dominates it. It says what a holder who counts in BTC would have experienced; it does not measure whether
  funding carry earns anything, and it must not be read as a verdict on carry.

The USD view is additive: `usdView` in `src/backtest/riskmetrics.js` is new, it is computed only for a carry run, and
every existing metric output is unchanged. It uses the trade price of the perpetual, not Deribit's index, to convert.

## Running it

**Prerequisites.** The 1-minute candles and the funding history for the research period, fetched as in
[benchmark-tsmom.md](benchmark-tsmom.md), "Running it".

Save the config below outside the repository (for example `/tmp/carry.json`) or commit it first: an untracked file in
the checkout makes the tree dirty.

```json
{
  "family": "v06-funding-carry",
  "purpose": "pre-specified funding-carry benchmark, defaults, default costs",
  "strategy": "carry",
  "instrument": "BTC-PERPETUAL",
  "data": {"manifest": "data/deribit/BTC-PERPETUAL/1/manifest.json"},
  "fundingHistory": "data/deribit/BTC-PERPETUAL/funding.csv",
  "from": "2019-05-01",
  "to": "2025-12-01",
  "startingEquityBTC": 1,
  "carry": {}
}
```

```bash
node --max-old-space-size=12000 scripts/backtest/run.js --config /tmp/carry.json --run-id carry-default
node --max-old-space-size=12000 scripts/backtest/report.js runs/carry-default
```

**Every run is a trial** ([eval-trials.md](eval-trials.md)): the command writes a `started` and a `finished` (or
`failed`) record to `eval/trials/<writer>.jsonl` before it returns a result, and refuses a dirty tree. The trial record
holds the benchmark's full parameter object (`params`, with `strategy: "carry"`), its one daily decision timeframe
(`timeframes: {"decision": "1D"}`, preset `custom`) and the funding file's sha256 (`data.funding_sha256`).

The run loads 1-minute data from the start of the daily bar before the one that holds `from` (the rule reads no price
history), and the funding rows from `lookbackDays` before `from`, both through the holdout guard
([eval-holdout.md](eval-holdout.md)). The run manifest records the rows the broker used (`rows_used`) and the rows the
signal loaded (`signal_rows`, from `signal_from`). `decisions.json` holds one record per daily decision: the funding
rows and coverage of the window, the annualised funding, the direction, the equity, the current and target position,
the action (`trade`, `hold`, `skip`) and the reason.

The report has no R metrics for this strategy (there is no stop, so there is no R multiple, and none is invented):
every trade is counted as excluded. Compare it on the risk-based metrics, in USD first (above).

## Reference run (pre-registered)

Fixed before the first run and committed with this document:

- **Instrument and data:** BTC-PERPETUAL, the fetched 1-minute candles and funding history (the same files as the tsmom
  reference runs).
- **Period:** `from` 2019-05-01 to `to` 2025-12-01 (end excluded), the period of the tsmom reference runs, so the two
  benchmarks can be compared like for like. The holdout starts at 2025-12-01 and is not read.
- **Costs:** the simulated broker's defaults (taker 0.035%, 2 ticks of slippage), funding from the fetched history.
- **Configurations: one.** The defaults above (`"carry": {}`), 1 BTC starting equity. One trial in the family
  `v06-funding-carry`. No other configuration is run, so the trial count of this family is 1 unless a run fails and is
  repeated; any such run stays in the ledger and is named here.
- **Wall-clock cap:** 6 hours. A run that passes it is stopped (it stays in the ledger as an abandoned trial and is
  named here), and the fallback range 2024-12-01 to 2025-12-01 is reported instead. One year and one market regime
  could not show whether the carry holds across bull, bear and quiet funding periods. The tsmom benchmark ran the full
  period in under 90 seconds, so the cap is not expected to bind.
- **Expected at the start:** the funding history starts on 2019-04-30, so the 7-day window is less than 90% covered for
  about the first week of May 2019; those days are skipped (flat) by the `minCoverage` rule.
- **Reported:** trade count (fills), funding received and fees paid (in BTC and in USD), maximum drawdown, Sharpe ratio
  with its standard error and results by year, in USD and in BTC, and the USD returns of the days that end short and
  flat.

The results are added below after the run, unchanged by what they show.

## Evidence for and against

For:

- He, Manela, Ross and von Wachter derive no-arbitrage prices for perpetual futures and test an arbitrage strategy on
  Binance hourly data (BTC from 2020-01-08 to 2024-03-11, their Table 2). For Bitcoin perpetuals it "generates a Sharpe
  ratio of 3.35 under high trading costs typical of retail investors" (paper text). Their strategy is not this rule:
  it holds spot against the perpetual and opens and closes on the size of the futures-spot gap, on another exchange.
- Schmeling, Schrimpf and Todorov (BIS Working Paper 1087, 2023) report that crypto carry, the difference between
  futures and spot prices, averages above 10% a year and can reach up to 60% a year (read from the abstract on the BIS
  page through a fetch tool's summary, not the paper's full text). Their carry is mainly the basis of dated futures,
  not perpetual funding.

Against:

- **Decay.** He, Manela, Ross and von Wachter: "Deviations decline on average about 22 percentage points a year,
  consistent with an increase in arbitrage capital and competition among arbitrageurs", and after 2022 "the average
  deviation reduces by almost 80%" (paper text). Their deviation is the futures-spot gap that funding pays for, so the
  funding a carry position earns should shrink over the same years. The plan's own note for V06 is "reported positive
  but declining returns".
- **Crashes.** Schmeling, Schrimpf and Todorov find that high carry predicts price crashes, and that the cash-and-carry
  position is risky because of "spikes in margins and liquidations amid drawdowns" (abstract, through the same
  summary). This backtest has no margin model (below).
- **Deribit's damper.** Deribit's funding rate is the premium of the mark price over the index, minus a damper:
  "If the Premium Rate is within -0.025% and 0.025%, the actual Funding Rate will be reduced to zero" (Deribit
  Insights, "Perpetual Swap Funding", 13 May 2020, read directly). There is no interest-rate component in that
  formula, so in quiet markets Deribit funding can sit at zero for long stretches, and the benchmark is then flat,
  which in USD is a long BTC position.
- **One instrument and one venue.** The result depends on Deribit's funding history alone.

## Limits

- **One pre-specified configuration.** It is not tuned and must not be. The run counts as one trial in any overfitting
  control.
- **Mark versus trade price.** The broker fills, marks and values funding at the perpetual's 1-minute trade prices, not
  at Deribit's mark or index price. Deribit computes funding from the mark and the index; this backtest only replays
  the funding that was paid.
- **Funding is modelled from history.** The broker charges each hour's realised `interest_1h` on the position held at
  each 1-minute bar's open, valued at that bar's open ([backtest-simbroker.md](backtest-simbroker.md), "Known
  biases"). Hours missing from the file are charged at the last known rate.
- **Fees and slippage** are the simulated broker's defaults: taker 0.035% and 2 ticks on each market order. Deribit's
  real fee schedule may differ; the plan's cost table marks these fees as an assumption.
- **No basis, borrow or margin model.** The spot leg is the collateral itself, so there is no spot borrow and no
  basis between two venues. There is no margin model and no liquidation: a 1x hedged short keeps its USD leverage near
  1 as the price moves, but on Deribit the maintenance margin, the mark-price spread and a fast move could still
  matter, and none of that is simulated.
- **Daily decisions.** Funding that turns within a day is acted on at the next 08:00 UTC close, by design.
- **Currency.** See "Which currency it is judged in": the BTC numbers include a short-BTC exposure; the USD numbers
  include a long-BTC exposure on flat days.
- **Sample.** About six and a half years of daily returns give a Sharpe ratio standard error of roughly 0.4 a year
  ([benchmark-tsmom.md](benchmark-tsmom.md), "Limits"), so only a large difference can be told apart from noise.

## Sources

- He, S., Manela, A., Ross, O., and von Wachter, V. "Fundamentals of Perpetual Futures". arXiv 2212.06888 (v7, 17
  September 2026): https://arxiv.org/abs/2212.06888. Read from the paper's PDF text.
- Schmeling, M., Schrimpf, A., and Todorov, K. "Crypto carry". BIS Working Papers No 1087, April 2023:
  https://www.bis.org/publ/work1087.htm. Read through a fetch tool's summary of that page; the PDF could not be read.
- Deribit Insights, "Perpetual Swap Funding", 13 May 2020: https://insights.deribit.com/education/perpetual-swap-funding/
- Deribit, "Funding Specifications" (sign convention, payment formula), already cited in
  [backtest-simbroker.md](backtest-simbroker.md):
  https://support.deribit.com/hc/en-us/articles/31424939178397-Funding-Specifications. The page refused a direct read
  on 2026-12-03; a search summary of it gives the same damper formula.
