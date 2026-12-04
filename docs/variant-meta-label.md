# Variant V07: meta-labelling on zone features

Issue #102. A second-stage model that, for a candidate zone trade, estimates the chance that the trade ends with a
net R above 0 from the zone features logged at its decision ([zone-features.md](zone-features.md), V10). It skips the
trade when that chance is under the break-even win rate. Off by default.

**This is the mechanism only.** It is built so that the idea can be tested later. It cannot be trained meaningfully on
the trades this program has. The [plan](plans/strategy-alignment-plan.md), section 8, deferred V07 because it "needs
about 1,000 trades". The zone runs made so far give far fewer: the one-year BTC-PERPETUAL baseline in
[variant-slow-trend.md](variant-slow-trend.md) was halted by the drawdown limit on 2025-01-21 after 35 trades (on an
earlier master), and the full-range zone runs in [variant-slow-trend.md](variant-slow-trend.md) and
[exit-engineering.md](exit-engineering.md) were all halted by the drawdown limit in 2019. Nothing here is tuned, and
no search for a good model is made. Every setting below was fixed before any run, and none is a run parameter.

Split under the four-hour PR rule:

- **V07a (PR #261):** the model as pure functions in `src/engine/metalabel.js`, its tests, and this
  pre-registration.
- **V07b:** the wiring as an optional entry filter beside V02, V04 and V13, off by default, its run-config key and
  walk-forward classification, and one smoke-test pair (below).

## The wiring (V07b)

- **Setting.** Run config `"metaLabel": "on"` (engine parameter `metaLabel: 'on'`); absent or `"off"` is off and is
  not written to the normalised config, the engine parameters or their hashes, so such a config hashes as before.
  Refused with `zoneTradeMode: "break_retest"` (it filters the reversal trades only) and with the benchmarks.
- **Where it acts.** `TradingLogic.entryFilter`, after the other entry filters, on a bracket that passed every rule:
  it can only keep the bracket out of the queue. A blocked bracket is reported once to the decision record
  (`uid: null`, `blockedUid`, `blocked`, `metaLabel`); a kept one carries `metaLabel` and `blocked: null`.
- **What it reads.** The zone features of the bracket's entry zone (the decision's `zoneFeatures`) and the run's own
  zone trades so far, which `runBacktest` builds with the trade log's definitions from the broker's ledger, the order
  requests and the decision records as they stand at the call (`closedTradesSource` in `src/backtest/runner.js`).
  The ledger holds only what has happened, and the model keeps only trades that closed strictly before the decision.
  A test replays a synthetic market with the filter on and checks, for every decision, that the model's count of
  training trades and wins equals the trades of the final trade log that closed before it.
- **Backtest only.** The engine refuses to start with the filter on unless it is a backtest with a trade source and
  a decision callback, so the live engine cannot run it. `StrategyEngine` refuses it: it has neither the zone features
  nor closed trades.
- **Walk-forward.** `metaLabel` is a tunable candidate key, like the other entry filters. It learns only from its own
  run, so in a fold's test window it starts with no trades and takes every trade until 70 wins and 70 losses close.
- **Cost.** The trade source rebuilds the trade log each time the ledger has grown, and a trained model is refitted
  at every candidate. Neither cost was measured at scale: in the smoke pair the model never trained.

## The model (fixed)

**Features.** The seven V10 zone features of the candidate's decision record (`zoneFeatures`), in this order, each
turned into one number:

| Feature | Encoding |
|---|---|
| `fvgPresent` | 1 or 0 |
| `fvgSizeRatio` | log(1 + x), x at least 0 |
| `orderBlock` | 1 or 0 |
| `sweep` | 1 or 0 |
| `legOutVolumeRatio` | log(x), x above 0 |
| `baseVolumeRatio` | log(x), x above 0 |
| `nested` | 1 or 0 |

The logs damp the long right tail of the ratios. A value that is missing (null, or not of its kind) is set to the
training mean of that feature, so it adds nothing to the score. Each feature is standardised by the mean and standard
deviation of the training trades' values; a feature with no spread in the training trades gets weight 0. No other
feature, no interaction and no feature selection: the set is fixed here, as [zone-features.md](zone-features.md) asks,
so the number of features tested is seven, once.

**Label.** A training trade is a win when its net R is above 0; a net R of exactly 0 is a loss. Net R is the
`r_multiple` of the trade log ([backtest-metrics.md](backtest-metrics.md)): net P&L after fees and funding over the
planned risk.

**Fit.** Logistic regression with an L2 (ridge) penalty, by Newton's method: minimise the negative log-likelihood
plus 1/2 x L2 x the sum of the squared weights, with **L2 = 1** on the standardised features and no penalty on the
intercept. L2 = 1 is a research default (a standard-normal prior on each standardised weight), not tuned. Newton's
method stops after 100 steps or when no weight moves by 1e-10. The fit is deterministic and uses no library.

**Training set.** Only earlier zone trades that **closed strictly before the decision time**, with a finite net R and
zone features. A trade still open at the decision, or closed at or after it, is never read, so neither its label nor
its features reach the model. The model is refitted on that set at each decision (an expanding window).

**Minimum training size.** The model trains only when the smaller class (wins or losses) has at least 10 trades per
feature, **70**. Below that every trade is taken. Source: Peduzzi, Concato, Kemper, Holford and Feinstein, "A
simulation study of the number of events per variable in logistic regression analysis", Journal of Clinical
Epidemiology 49(12), 1996, 1373-1379, read in its abstract on Europe PMC: "For EPV values of 10 or greater, no major
problems occurred." and "For EPV values less than 10, however, the regression coefficients were biased". With a win
rate near 25%, 70 wins means about 280 closed trades. That is a floor for a stable fit, not for a useful model: the
plan's bar for showing an edge is about 1,000 trades, and this floor is far below it.

**Decision.** With W the mean net R of the training wins and L the mean size of the net R of the training losses, the
break-even win rate is L / (W + L) (0.5 when both are 0). The trade is skipped when the model's chance of a win is
under it, and taken when it is equal or above. At the break-even chance the expected net R is 0 if the trade's win
and loss sizes are the training averages; the model does not predict the size of R, only the chance of a win. A
candidate with no zone features (a legacy-detection zone, or a V03 break-and-retest trade) is taken.

**What it reports.** `{blocked, metaLabel: {trained, trainingTrades, wins, minClass, probability, breakEven}}`, the
shape of the other entry filters' results. `blocked` is null when the trade is taken; untrained results have
`probability` and `breakEven` null.

## Smoke test (fixed before the run, made in V07b)

One pair, at most, to show that the wiring runs end to end. It is not a result about the strategy.

- BTC-PERPETUAL, daily preset, 2024-12-01 to 2025-12-01 (the lane's one-year range; nothing after 2025-12-01, the
  holdout boundary, is read), default costs with the Deribit funding history (`fundingHistory`, as the other one-year
  zone runs use), every other setting at its default, through `npm run backtest` on the V07b branch.
- Two configurations: the filter off (no key; family `zone-baseline`) and the filter on (`"metaLabel": "on"`; family
  `v07-meta-label`). No other runs.
- Expected before running: the filter-on run cannot reach the minimum training size, because the baseline halted
  after 35 trades (on an earlier master), well under the 140 closed trades it needs at best (70 wins and 70 losses;
  about 280 at a 25% win rate). If so, both runs take
  the same trades, and the pair shows only that a config with the filter on runs and takes every trade while
  untrained. The trade set the model reads is the one fixed under Limits (selection feedback). The pair is reported
  as it comes out, with each run's halt reason and date.

## Smoke test result (run 2026-12-04 on commit 5007caa, master 5c097c7 plus V07b)

Trials `tr_59a3801abc6a2e08` (off, family `zone-baseline`) and `tr_c147098c370e5101` (on, family `v07-meta-label`),
both finished, in `eval/trials/v07b-meta-label-filter.jsonl`. No other run was made. Each trial's `started` record
holds its full config (`config`) and config hash (off
`d728fb812c03af3c201feb14ae6ae721af129e8a2abd4da974816f2cc5b41312`, on
`7e2fcd5e5ce6b0f674750ce9f36230da3e34d02101f80cac919e5d4ff5ce6bb0`); add `family` and `purpose` to rebuild a config
file. The data manifest and funding file it names are local inputs fetched with the repo's fetcher.

**The two runs are the same run.** Both trials' `finished` records carry the ledger sha256
`6d7f48c400287ce88260ce39a0a5477152424893d4011ca7bb294d195d317254`. The order calls are equal too (the run manifests'
`requests_sha256`, and the 1,528 decision records are equal once the filter-on records' `metaLabel` facts and
`blocked: null` are removed: both checked on 2026-12-04 in the run folders, which are not committed). No bracket was
blocked. The model never trained: at the last decision 66 trades had closed before it, 18 of
them wins and 48 losses, both under the 70 it needs. As fixed before the run, the pair shows only that the filter
runs end to end and takes every trade while untrained. It says nothing about whether the zone features predict
anything.

| | Filter off | Filter on |
|---|---|---|
| How the run ended | **Halted by the drawdown limit**: 15.33% against 15%, equity 1.0204 BTC against a high-water mark of 1.2052, with the last trade's stop exit, 2025-03-22 13:28 UTC. No entry after that | the same |
| Pauses | five loss-streak pauses (5 losses in a row), to 2025-01-06, 2025-03-06, 2025-03-11, 2025-03-16 and 2025-03-22 | the same |
| Period the trades cover | first entry 2024-12-20 17:56 UTC, last entry 2025-03-22 11:52 UTC | the same |
| Trades | 67, all closed, 18 wins | the same |
| Mean net R | -0.117 | the same |
| Mean fees, in R | 0.226 | the same |
| Mean R before fees and funding | 0.109 | the same |
| Entries filled as taker | 0 of 67 | the same |

The halt is the drawdown limit, not the clock check. Under the go/no-go rules a halt in a test window fails a
candidate, so neither configuration is a candidate. The trade count (67) differs from the 35 of the earlier-master
baseline the expectation above was based on. The engine has changed since that baseline (for example issues #179 and
#193), so the two counts are not comparable; both runs of this pair ran on the same commit. Since issue #179 a limit
entry is no longer re-sent as a stop-market order, which is why no entry filled as taker. Fees (0.226R a trade) are
about twice the mean R before costs (0.109R). One year, one market and one regime (the trades end in March 2025) can
show nothing about a model that has not trained.

## Limits

- No sample this program has can train the model meaningfully. A trained model on a few hundred trades would still
  have a wide error on every weight, and seven features tested once still count toward the program's multiple-testing
  total.
- The features are correlated, and the ridge penalty shrinks correlated weights together; individual weights are not
  read as effects.
- **Selection feedback (censoring).** A skipped trade never opens, so it never has an outcome. Once the filter has
  skipped a trade, the training set holds only the trades the filter let through, and the model refits on data its
  own earlier decisions chose. That biases the fitted chance of a win and the break-even rate, and it can keep
  blocking a region of the features it never sees again (the reject-inference problem). Fixed now for V07b: the
  trades passed to the model are the run's own closed zone trades, which with the filter on are the taken trades
  only; no outcome is invented for a skipped trade. Every result with the filter on carries this caveat.
- An expanding window that refits on every earlier trade assumes the chance of a win does not drift over time; a
  regime change is averaged in, not detected.
- The training trades are the run's own earlier trades. Their outcomes depend on the same risk limits, costs and exit
  rules as the candidate's; a change to any of those changes the training set.
- The trades are not independent draws. With the default `maxOpenPositions: 1` two positions never overlap, but
  consecutive trades share zones, market regimes and the account's risk-limit state; the events-per-feature floor
  does not correct for that.
- **A block-everything state.** If the training trades win less often than their break-even rate (the one-year
  baseline above has a mean net R below 0), a trained model shrunk toward the base rate can block almost every
  candidate. A blocked candidate never becomes a closed trade, so the training set stops growing and the model stays
  in that state. Any later filter-on result must report the share of candidates blocked and the training set's win
  rate against its break-even rate.
