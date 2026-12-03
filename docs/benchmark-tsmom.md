# Time-series momentum benchmark (`strategy: "tsmom"`)

A plain trend-following rule on one instrument, fixed in advance and informed by the literature, so that every zone
variant can be compared with it on the same data, costs and metrics ([plan](plans/strategy-alignment-plan.md), section
8, V05). It is the yardstick the supply-and-demand variants must beat, and it may turn out to be the better strategy. If
it is, that is a result, not a failure of the benchmark.

Backtest only. `src/strategies/tsmom.js` refuses to start on any connector but the historical one
(`HistoricalDataConnector`), so it cannot be run against the live Deribit connector; a test checks this. Nothing in
`src/app.js` builds it.

## The rule

One decision per day, at the close of Deribit's daily bar (08:00 UTC), on the closed daily bars only:

1. **Signal.** For each lookback L in `lookbackDays`, the past return `close(t) / close(t - L days) - 1`. Its sign is
   +1, -1 or 0. The blend is the equal-weight mean of the signs. Direction = the sign of the blend: long when positive,
   short when negative, flat when zero. With `longOnly` a short becomes flat. The blend sets only the direction, not
   the size: this is a deliberate simplification of Hurst, Ooi and Pedersen, whose position scales with the number
   of agreeing signals. With three lookbacks the long-short rule is flat only when a return is exactly zero.
2. **Size (volatility targeting).** Realised volatility = the sample standard deviation of the last `volWindowDays`
   daily log returns, times `sqrt(annualisationDays)`. Weight = `targetVol / realisedVol`, capped at `maxLeverage`
   (zero volatility takes the cap). Target position = direction x weight x equity, in the instrument's order units:
   for an inverse contract `equity x price x weight` USD (equity in BTC, price the daily close), for a linear one
   `equity x weight / price` base units. Rounded down to whole contracts (10 USD for BTC-PERPETUAL).
3. **Rebalance band.** Trade only when the direction changes (including to or from flat), or when the target differs
   from the position by more than `rebalanceBand` x one equity's worth of position (`equity x price` USD for an
   inverse contract). Otherwise hold.
4. **Execution.** One market order for the difference, placed at the daily close. The simulated broker fills it at the
   open of the next 1-minute bar plus `slippageTicks` (buy) or minus (sell), at the taker fee
   ([backtest-simbroker.md](backtest-simbroker.md), "Market orders"). It is never filled on the bar that produced the
   signal. A flip from long to short is one order.
5. **No stops, no targets.** A hard risk guard only: if equity (with the open position marked at the close) falls below
   `stopBelowEquityFraction` of its starting value, flatten and make no further trade. **The guard is off by default**
   (`null`), so the benchmark runs unguarded unless a config turns it on.

Equity is in the settlement currency (BTC for BTC-PERPETUAL), the same unit as every other run. In a BTC-margined
account the collateral itself moves with the BTC price, so a USD view of the same account adds that exposure; the
benchmark is judged in BTC, as the zone strategy is.

A day whose decision needs a daily close that is missing from the data (a gap of a whole day) is skipped: the position
is kept and the decision record says why.

## Parameters

Every parameter is in one object (`DEFAULTS` in `src/strategies/tsmom.js`). A config file overrides any of them with
`"tsmom": {...}`; unknown keys are refused. The block below is the defaults, and
`__tests__/strategies.tsmom.unit.test.js` fails if the code and this block differ, so a default cannot change without
this document changing too.

<!-- tsmom-defaults:start -->
```json
{
  "lookbackDays": [28, 56, 84],
  "volWindowDays": 60,
  "annualisationDays": 365,
  "targetVol": 0.2,
  "maxLeverage": 1,
  "rebalanceBand": 0.1,
  "longOnly": false,
  "stopBelowEquityFraction": null
}
```
<!-- tsmom-defaults:end -->

| Parameter | Default | Source |
|---|---|---|
| `lookbackDays` | 28, 56, 84 (4, 8 and 12 weeks), equal weight | A pre-registered convention, informed by the literature but not derived from it. Liu and Tsyvinski find a strong time-series momentum effect in cryptocurrency returns (Review of Financial Studies 34(6), 2021; NBER working paper 24877); in the working paper the current week's Bitcoin return predicts returns one to four weeks ahead (read through a search summary of the paper, not from its text). That is a one-week lookback predicting a forward horizon, not evidence for these lookbacks. Hurst, Ooi and Pedersen blend 1, 3 and 12-month signals with equal weight; the plan's V05 rule names a 12-week return. The set 4, 8 and 12 weeks takes the equal-weight blend from Hurst, Ooi and Pedersen at weekly scales and ends at the plan's 12 weeks. It was fixed before any run and is not tuned |
| `volWindowDays` | 60 | Convention. Moskowitz, Ooi and Pedersen scale each position by an exponentially weighted ex-ante volatility with a centre of mass of 60 days; a simple 60-day window is used here because it is easy to check by hand |
| `annualisationDays` | 365 | Convention: BTC trades every day, so a year has 365 daily returns |
| `targetVol` | 0.20 (20% a year) | Convention, not a literature value. Moskowitz, Ooi and Pedersen size each instrument to 40% a year; Hurst, Ooi and Pedersen target 10% for a diversified portfolio. 20% lies between them for a single instrument |
| `maxLeverage` | 1 (1 x equity) | Set so the benchmark is not flattered by leverage. With BTC's realised volatility usually above 20%, the weight is usually below 1 and the cap rarely binds |
| `rebalanceBand` | 0.10 (10% of one equity's worth) | Convention, to limit turnover from small changes in volatility and equity. No source fixes the value |
| `longOnly` | false | The literature rule is long-short; long-only is reported alongside because a short in a BTC-margined account is a different bet from a long |
| `stopBelowEquityFraction` | null (off) | Not part of the literature rule. Available as a hard floor for a run that needs one |

**What was fixed before any result was seen.** All of the above, the instrument (BTC-PERPETUAL), the daily decision
time, the market-order execution, the default costs (the simulated broker's defaults: taker 0.035%, 2 ticks of
slippage) and the research period of the first real-data run (from the start of the fetched funding history to the
holdout boundary, so that funding is modelled for the whole run). No parameter was changed after a run. Each
configuration run counts as one trial per variant: one for long-short and one for long-only.

## Running it

**Prerequisites.** Fetch the 1-minute candles and the funding history for the research period
([data.md](data.md)). This writes `data/deribit/BTC-PERPETUAL/1/` (monthly CSV files and `manifest.json`) and
`data/deribit/BTC-PERPETUAL/funding.csv`, both git-ignored:

```bash
npm run fetch:deribit -- --instrument BTC-PERPETUAL --resolution 1 --to 2025-12-01
```

On 2026-12-03 this fetched 3,838,406 candles from 2018-08-14 and 57,755 hourly funding rows from 2019-04-30 (measured
once, not reproduced by CI). A multi-year run writes a large ledger: the reference runs below each wrote a 671 MB
`ledger.json`. They took 87.8 s (long-short) and 70.9 s (long-only) each, replay and report together (`wall_seconds`
in their trial records). An earlier run of the same long-short config at commit 199ac97, timed with `/usr/bin/time`,
replayed in 51 s with a peak resident memory of 1.7 GB. The commands give Node `--max-old-space-size=12000`: that is
headroom above the measured peak, not a measured need.

Save the config below as `tsmom.json` outside the repository (for example `/tmp/tsmom.json`, and pass that path), or
commit it first: an untracked file in the checkout makes the tree dirty (below). For long-only set `"longOnly": true`.

```json
{
  "family": "v05-tsmom",
  "purpose": "pre-specified time-series momentum benchmark, long-short, default costs",
  "strategy": "tsmom",
  "instrument": "BTC-PERPETUAL",
  "data": {"manifest": "data/deribit/BTC-PERPETUAL/1/manifest.json"},
  "fundingHistory": "data/deribit/BTC-PERPETUAL/funding.csv",
  "from": "2019-05-01",
  "to": "2025-12-01",
  "startingEquityBTC": 1,
  "tsmom": {"longOnly": false}
}
```

```bash
node --max-old-space-size=12000 scripts/backtest/run.js --config tsmom.json --run-id tsmom-ls
node --max-old-space-size=12000 scripts/backtest/report.js runs/tsmom-ls
```

**Every run is a trial.** The command appends a `started` and a `finished` (or `failed`) record to the tracked file
`eval/trials/<writer>.jsonl`, where the writer is the branch name unless `--writer <name>` is given. It refuses a tree
with any uncommitted change, including an untracked file that is not git-ignored, unless `--allow-dirty` (which is
recorded; `eval/trials/` itself is excluded). Running the same config again on the same
commit and data is recorded as a repeat, and it still counts: do not re-run the benchmark to explore. Commit the file
with the PR that reports the result. A `LOCKED` error or a chain that does not verify is handled as
[eval-trials.md](eval-trials.md), "If the ledger does not verify", describes.

The trial record holds the benchmark's full
parameter object (`params`, with `strategy: "tsmom"`) and its one daily decision timeframe (`timeframes:
{"decision": "1D"}`, preset `custom`). Long-short and long-only are two parameter sets of the family `v05-tsmom`.
The trial's `finished` metrics come from the R series of the trade log, which is empty for this strategy; read the
risk-based metrics in the run's report. The larger heap is needed for a multi-year run
([backtest.md](backtest.md), "Known limits").

The run loads `historyDays + 1` = 86 days of 1-minute data before `from` (moved back to the 08:00 UTC boundary), so the
first decision has its full history; a shorter data set is refused with a `WarmupError`. Everything goes through the
holdout guard, as every run does ([eval-holdout.md](eval-holdout.md)). `decisions.json` holds one record per daily
decision: the returns, signs, blend, direction, realised volatility, weight, equity, current and target position, the
action (`trade`, `hold`, `skip`, `stopped`) and the reason.

The report has no R metrics for this strategy (there is no stop, so there is no R multiple, and none is invented):
every trade is counted as excluded. Compare it on the risk-based metrics, which the report gives for every run
([backtest-metrics.md](backtest-metrics.md), "Risk-based metrics").

**Against holding.** `npm run backtest:baselines -- runs/tsmom-ls` compares the run with holding, on the same daily
points and the same metric code, and says that the random-entry baseline does not apply (no R, so no stop distance to
copy). It gives holding the coin (USD only), a constant long at 1x equity, and a constant long at the benchmark's own
average leverage, each in the settlement currency and in USD, in tables that are never merged. The longs take their
funding from the run's `fundingHistory`, checked against the hash the run recorded. It reads the multi-year ledger in
pieces, so it can run on these runs; it needs the same `--max-old-space-size=12000`. Definitions, funding treatment and
limits are in [backtest-baselines.md](backtest-baselines.md), "A run with no R trades". This replaces the one-off script
that produced the hold comparison in the pull request that added this benchmark (measured on 2026-12-03, not reproduced
by CI); the command's rows are defined as that comparison's were, but its figures were not checked against that
script's on the real data, which this change did not run.

## Reference run

Measured on 2026-12-03 with the code at commit 945d378 (pull request #142), not reproduced by CI. The research period
2019-05-01 to 2025-12-01, default costs, funding from the fetched history, 1 BTC starting equity, the defaults above
(long-short) and `longOnly: true` (long-only). One trial each in `eval/trials/v05a-tsmom-benchmark.jsonl`.

| | Long-short | Long-only |
|---|---|---|
| Trial | `tr_470803881dd1e3c9` | `tr_de28070d71a19360` |
| Config sha256 | `f0e7387c2392c61745ccc80d8ddb896c1fdff4fc4f42670121eeb841af945123` | `483b670fc7e3ec6f7a72d6c68ac6bed06e019ed689c58481693bc1d987deed02` |
| Ledger sha256 | `710468c07e631bd7fc1c5e28c5d31f3906b7ae4a0badd1db83e2d45e787007c8` | `b8003121e1bc9b153271154d7763207d3f102fa96b2adea89a68d183d0a8519e` |
| Requests sha256 | `228f37fa989d7ac6dc6a95e2d400646733c9ce87934f37dbcb3df912198edacd` | `796ce4b467ba72c081e83165e98c38bdcfb2804a0704533aba5e6a7f4f688502` |
| Decisions sha256 | `fcdfa95c6c752c0f34b1c4b0a206227f2f87e3d9ae77a9207c7ddfdad98572af` | `e601b447756308049a57bfcc6cf9ee724d3e932c97cad872d75aa5ea3b32b741` |
| Equity, BTC | 1 to 3.3294 | 1 to 2.3119 |
| Sharpe in BTC (standard error), 2,407 daily returns, risk-free rate 0 | 0.95 (0.38) | 0.90 (0.39) |
| Max drawdown in BTC | 19.8% | 18.5% |
| Fees paid / funding paid, BTC | 0.0666 / 0.3930 | 0.0271 / 0.3237 |

Both runs read the data manifest with sha256 `6a774aa5e10fef198f14ada2a6eaab600fbda919b613a0e36926214fa65937b1` and the
funding file with sha256 `9c54643add2e8e78a65fb78c5da68912eb256be52f7cb195dc6e7479eec088d0` (57,741 rows used); each
run's `manifest.json` records both, and from this pull request on, a run with `fundingHistory` also records the funding
file's sha256 in its trial record (`data.funding_sha256`). A re-run of the same config on the same data must reproduce
the ledger sha256. A different hash means the data, the code or the config changed: compare the data manifest and
funding hashes first, then the commit.

The reference run ids were `v05a-ls-945d378` and `v05a-lo-945d378`; the commands above use `tsmom-ls` as an example
name. Rolling back this benchmark is a `git revert` of its pull request: it adds files and a `strategy` switch, the
`zones` path is pinned to master's hashes by `__tests__/backtest.strategy-seam.unit.test.js`, and nothing is deployed.
The records in `eval/trials/` stay: trials are never deleted ([eval-trials.md](eval-trials.md)), so a revert does not
lower the trial count.

## Evidence for and against

For:

- Liu and Tsyvinski (RFS 2021) report a strong time-series momentum effect in cryptocurrency returns.
- Time-series momentum is documented across many futures markets over long histories (Moskowitz, Ooi and Pedersen,
  Journal of Financial Economics 104(2), 2012; Hurst, Ooi and Pedersen, Journal of Portfolio Management 44(1), 2017).
- Rozario, Holt, West and Ng report a decade of trend following in cryptocurrencies, with 255% walk-forward
  annualised returns (arXiv 2009.12155). The abstract says nothing about transaction costs, so read the figure as an
  upper bound.

Against:

- Hudson and Urquhart (Annals of Operations Research 297, 2021) tested nearly 15,000 technical rules with
  data-snooping controls. In sample every rule class was predictive in every coin, but the abstract ends: "there is no
  predictability for Bitcoin in the out-of-sample period", while the other coins kept theirs. This benchmark trades
  Bitcoin.
- One instrument gives no diversification: the benchmark's result depends on a handful of long BTC trends.

## Limits

- **One pre-specified configuration per variant.** It is not tuned, and it must not be: a tuned benchmark is no longer
  a fair yardstick. Each run counts as one trial in any overfitting control.
- **The simulated broker's biases apply** ([backtest-simbroker.md](backtest-simbroker.md), "Known biases"): no margin
  or liquidation, fills at the next 1-minute open with tick slippage, no queue or volume limit. Funding is modelled only
  when `fundingHistory` (or a constant `fundingRate8h`) is given, and it is valued at the bar open, not the index price.
- **Daily decisions.** Moves inside a day are not acted on, by design. The market order fills one minute after the
  close, so a gap at 08:00 is paid.
- **Inverse contract.** Returns are in BTC. A BTC-margined account is also long its BTC collateral, so in USD its
  exposure is about (1 + w) times equity for a long of weight w and (1 - w) for a short, where an account held in USD
  would have w. The benchmark makes no attempt to hedge the collateral.
- **Sample.** About six and a half years of daily returns give a Sharpe ratio standard error of roughly 0.4 a year,
  so only a large difference between two strategies can be told apart from noise. The report gives the standard error
  for each run.

## Sources

- Liu, Y., and Tsyvinski, A. "Risks and Returns of Cryptocurrency". Review of Financial Studies 34(6), 2021,
  2689-2727. Working paper: https://www.nber.org/papers/w24877
- Moskowitz, T., Ooi, Y. H., and Pedersen, L. H. "Time series momentum". Journal of Financial Economics 104(2), 2012,
  228-250.
- Hurst, B., Ooi, Y. H., and Pedersen, L. H. "A Century of Evidence on Trend-Following Investing". Journal of
  Portfolio Management 44(1), 2017.
- Hudson, R., and Urquhart, A. "Technical trading and cryptocurrencies". Annals of Operations Research 297(1),
  2021, 191-220: https://doi.org/10.1007/s10479-019-03357-1
- Rozario, E., Holt, S., West, J., and Ng, S. "A Decade of Evidence of Trend Following Investing in
  Cryptocurrencies", 2020: https://arxiv.org/abs/2009.12155
