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

### Result

Measured on 2026-12-03 with the code at commit 61e05b3 (this pull request), not reproduced by CI. One trial,
`tr_ff20c349cd2eafea`, in `eval/trials/v06-funding-carry.jsonl` (run id `v06-carry-61e05b3`, 59 s of wall time). No
run failed and none was repeated, so the family holds one trial. The report was generated again after one label in it
was corrected ("Days starting" to "Days ending", to match what the code counts); no figure changed.

| | |
|---|---|
| Config sha256 | `fa3bcaa21b6bddd76b542df7e230d82fbcd01fb76abed1ba39d801f8d38e87ca` |
| Ledger sha256 | `66ea0c5b4d194e9fae0fe696f1cab5222f122027cff56f40abe520c7792dd1e9` |
| Requests sha256 | `d8e33a4462922e9f12342147fd02d8445e029d222e7b389b3473963be70c7a4f` |
| Decisions sha256 | `8293947caf188fa365cd394a92cdadc36696dcd8c1023a307db5cb2e86b76eac` |
| Data | manifest sha256 `6a774aa5e10fef198f14ada2a6eaab600fbda919b613a0e36926214fa65937b1`, funding file sha256 `9c54643add2e8e78a65fb78c5da68912eb256be52f7cb195dc6e7479eec088d0` (the same files as the tsmom reference runs); 57,741 funding rows used by the broker, 57,755 loaded for the signal from 2019-04-24 |
| Decisions | 2,406 daily: 55 trades, 2,345 holds, 6 skips (2019-05-01 to 2019-05-06, the funding window not yet 90% covered, as expected) |
| Trades (fills) | 55, all market orders; the account was short on 1,398 of 2,407 days and flat on 1,009, never long |

| Figure | In USD (the fair reading) | In BTC (the leaderboard unit) |
|---|---|---|
| Equity | 5,262.25 to 42,430.82 USD | 1 to 0.4694 BTC |
| Total return | +706.32% | -53.06% |
| Annualised return | 37.25% | -10.84% |
| Annualised volatility | 43.92% | 45.69% |
| Sharpe ratio (standard error), 2,407 daily returns, risk-free rate 0 | 0.94 (0.39) | -0.02 (0.39) |
| Max drawdown | 59.67% | 82.53% |
| Funding received | 15,031.39 USD | 0.4783 BTC |
| Fees paid | 467.26 USD | 0.0175 BTC |
| Days ending short (compounded return in USD, n) | +93.69%, 1,398 | |
| Days ending flat (compounded return in USD, n) | +316.29%, 1,009 | |

Results by calendar year, with the mean of the daily signal (trailing 7-day funding, annualised) and the number of
days that ended short. The signal column is computed from `decisions.json` (the mean of `annualised_funding` over the
year's decisions that have one; the short days count decisions whose `target_position` is below 0).

| Year | Return in USD | Sharpe in USD | Return in BTC | Sharpe in BTC | Mean signal | Days short |
|---|---|---|---|---|---|---|
| 2019 (from May) | +144.64% | 2.52 | +78.03% | 1.72 | 15.19% | 125 |
| 2020 | +69.31% | 1.28 | -58.07% | -1.76 | 8.95% | 226 |
| 2021 | +49.01% | 1.15 | -7.79% | 0.22 | 16.77% | 268 |
| 2022 | -48.77% | -0.83 | +45.97% | 1.81 | -2.16% | 36 |
| 2023 | +100.85% | 2.47 | -21.85% | -0.60 | 6.42% | 253 |
| 2024 | +11.53% | 0.56 | -48.81% | -1.33 | 10.58% | 271 |
| 2025 (to 1 December) | +13.84% | 0.67 | +16.80% | 0.66 | 5.73% | 219 |

**What it shows.**

- **The carry itself paid.** On the 1,398 days that ended short, the account's USD value compounded by +93.69%, about
  18.8% a year (`1.9369^(365/1398) - 1`). Funding received (15,031 USD, about 2.9 times the starting 5,262 USD) was
  32 times the fees (467 USD). That figure includes the small hedge error of each day and is not a statistical test:
  the report gives no Sharpe ratio or standard error for the short days on their own, and their days are not
  contiguous.
- **Most of the USD result is not carry.** The 1,009 flat days compounded by +316.29% in USD because a flat
  BTC-margined account is long BTC. 2022 shows the cost of that: the signal averaged -2.16% a year, the rule was
  short on only 36 days, and the account lost 48.77% in USD with BTC. Over the same period 1 BTC held unhedged went from
  5,262 to about 90,384 USD (the run's start and end USD equity divided by its BTC equity), about +1,618%, far more
  than this rule's +706%.
- **In BTC it loses.** The BTC figures (-53.06%, Sharpe -0.02) are the short-BTC exposure of the hedged days in a
  period when BTC rose about seventeen-fold, plus the funding. They are the leaderboard's unit, and they say a holder
  who counts in BTC would have lost half of it; they do not say carry earns nothing.
- **Against the tsmom benchmark** (same period, data and costs; [benchmark-tsmom.md](benchmark-tsmom.md)): in BTC,
  tsmom long-short ended at 3.33 BTC with a Sharpe of 0.95 (0.38); this rule ended at 0.47 BTC with -0.02 (0.39). On
  the leaderboard's unit the carry rule is far behind. No USD view of tsmom is computed, so the fair carry reading has
  no tsmom figure beside it.
- **Decay.** The mean signal fell from 15.19% (2019) and 16.77% (2021) to 6.42%, 10.58% and 5.73% in 2023 to 2025.
  That is lower in the later years but not a steady decline, and seven yearly means cannot establish a trend.

**What cannot be concluded.** One configuration, one instrument, one venue, about six and a half years. A Sharpe
standard error of 0.39 means the USD Sharpe of 0.94 is about 2.4 standard errors from 0, and most of that return is
the long BTC exposure of the flat days, not the carry. The carry part has no tested significance here. Nothing was
tuned, so the result has no selection bias from this trial, but the rule was chosen with knowledge of the literature
above. The limits below (no margin or liquidation model, trade price not index, the default fees) all apply.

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
