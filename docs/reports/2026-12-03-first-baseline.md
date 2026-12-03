# First baseline report (2026-12-03)

Backtest only. Nothing here talks to an exchange or places an order, and there is no path from this report to live
trading. This is task T16 ([#61](https://github.com/gitchrisqueen/trading-app/issues/61)): the first recorded results
of the engine on real history, written so that later work can be compared against them. It is not the go/no-go run
(plan section 8) and it never touched the holdout.

## Read this first

1. **The current-rules result is concentrated in a few tail trades and is not trustworthy as evidence of an edge.**
   The run reports a mean of 1.888 R over 5,328 trades, but the median trade is only 0.454 R, the best 1% of trades
   (the 53 largest) supply 4,845.4 of the 10,057.8 R total (48.2%), and the largest single trade is +642.1 R. Section 4
   shows where the profit comes from: one class of trade ("far" entries, defined after the results came in with a
   threshold chosen by hand) sums to more than all of the reported profit (+10,647.8 R against a total of +10,057.8 R).
   Those trades look like a simulator artefact, which is suspected and not confirmed; it is tracked in
   [#197](https://github.com/gitchrisqueen/trading-app/issues/197). The rest of the trades sum to -590.0 R over 4,018
   trades.
2. **The legacy-rules result is small and also tail-driven.** 3,406 trades, mean 0.118 R, and -0.023 R once the best
   1% (34 trades) is excluded. The mean is below the smallest edge this sample can tell from zero (0.144 R). Its
   positive total (+402.6 R) is the sum of +940.7 R from the 309 "far" entries and -538.1 R from the other 3,097
   trades, so the same suspected artefact could account for all of it.
3. **This is not the pre-registered go/no-go result.** Both runs used code at commit `2d2d187`. That is before
   [#184](https://github.com/gitchrisqueen/trading-app/pull/184) (a queued limit entry is not sent once price is
   inside its zone) and before [#193](https://github.com/gitchrisqueen/trading-app/issues/193) (one bracket per zone
   pair, merged as `24e1f15` through PR #207), and also before T20, T21, T23 and T24. Funding was NOT modelled in these runs: the run
   command at `2d2d187` could not take the historical funding series, so funding is zero in every trade. The go/no-go
   result comes later, from the frozen run, and nothing here should be quoted as it.

The numbers below are reported as they came out, because they are the record later work is measured against. They
must not be read as a result.

## 1. What was run

| Item | Value |
|---|---|
| Code | Commit `2d2d187` = master `ddb6234` plus the three config files in `backtests/` (no engine, broker or metric change; the three files are in this PR). To rebuild it after a squash merge, check out `ddb6234` and add those three files. Master moved on while the runs went; this report describes `2d2d187` only |
| Instrument, timeframes | BTC-PERPETUAL, `daily` preset (HTF `1D`, ITF 60 minutes, LTF 15 minutes) |
| Data | Deribit public API, 1-minute candles, fetched 2026-12-03 with the repo's fetcher. 88 monthly files, 3,838,406 rows, 634 missing minutes. All 634 are in the first month file, the minutes of 2018-08-14 before the instrument's first candle (10:34 UTC); no later gap exists |
| Data manifest sha256 | `6a774aa5e10fef198f14ada2a6eaab600fbda919b613a0e36926214fa65937b1` |
| Funding file | 57,755 hourly rows, sha256 `9c54643add2e8e78a65fb78c5da68912eb256be52f7cb195dc6e7479eec088d0`, fetched but NOT used (see section 7) |
| Data range fetched | 2018-08-14 to `eval/holdout.json` boundary 2025-12-01 (end excluded). The fetch was asked for `--to 2025-12-01`; no read was made at or after the boundary |
| Replay range | 2018-12-01 to 2025-12-01 (end excluded), 3,682,080 one-minute bars. The runs load history from 2018-08-29 08:00 UTC, so the 93-day warm-up would have allowed an earlier start (about 2018-11-16); 2018-12-01 is the month boundary that was chosen, and it is not forced by the warm-up |
| Costs and fills | Broker defaults: `trade_through` fills with 2-tick penetration, 2 ticks of slippage, same-bar mode `pessimistic`, resting orders gap-fill at their limit, maker and taker fees at the broker defaults (0.015% and 0.035%), no funding. Risk 1% per trade (`riskPct` 0.01), leverage cap 3 (spec sizing). Starting equity 1 BTC |
| Trade log and metrics | `npm run backtest:report` (10,000 bootstrap draws, seed 1); baselines `npm run backtest:baselines` with 1,000 seeds, master seed 1. The config sha256 values below are the ledger's canonical config hashes, not the `sha256sum` of the files in `backtests/` |
| Tuning | None. No setting was changed after seeing a result |

### Configurations

| Config file | What it is | Rule areas |
|---|---|---|
| `backtests/zones-legacy.json` | The bot as it was before the rule fixes | `zoneDetection`, `contextRules`, `sizingMode` and `marketSetup` all `legacy` (so the market set-up is the old `1D` / 180 / 60 minutes) |
| `backtests/zones-current.json` | Master's defaults at `2d2d187` | `zoneDetection` `spec` (T19), `contextRules` `spec` (T22), `sizingMode` `spec` (T18), `marketSetup` `spec` (T25) |
| `backtests/speed-check-2019.json` | One calendar year, to measure speed only | Same as `zones-current` |

At `2d2d187` these tasks have NOT landed, so the engine still runs its old rules for them: T20 freshness (spec
section 5), T21 odds-enhancer scoring, T23 entries and exits (preset plans, technical trail, stop buffer, entry
modes, missed-entry parameter) and T24 risk limits (daily loss limit, maximum open positions, kill switch). The
`zones-current` run is therefore a partly aligned engine, not the aligned one.

### Trials and run folders

Every run went through `npm run backtest`, so each has a trial in `eval/trials/t16-baseline-report.jsonl` (8 records,
chain verifies with `npm run eval:trials`).

| Run | Family | Trial id | Result |
|---|---|---|---|
| `t16-speed-2019` | `t16-speed-check` | `tr_a2097e442098ed29` | finished (speed measurement only) |
| `t16-zones-current` | `zones-current` | `tr_fbe3339ec64148d7` | **abandoned**: killed at the 2-hour limit of the tool that ran it, at about 2.7 million of 3.68 million bars |
| `t16-zones-legacy` | `zones-legacy` | `tr_e9d3025519dee613` | **abandoned**: same cause, about 2.78 million bars |
| `t16-zones-current-r2` | `zones-current` | `tr_c875d67854ba023f` | finished: the result reported below |
| `t16-zones-legacy-r2` | `zones-legacy` | `tr_257b639f8912164b` | finished: the result reported below |

The first two full runs were repeated unchanged (same configs, same commit, same data) in a detached process with no
time limit. The ledger counts them as separate trials (5 started, 3 finished, 2 abandoned) and shows no
`repeat_of`, because an abandoned trial is not a finished one. The repeat was needed only because of the time
limit; no setting differed.

| Run | Ledger sha256 | Config sha256 |
|---|---|---|
| `t16-zones-current-r2` | `1c280bc3f6b87cda3e3d425659cac7542f3d8f5a59448c8371fff20faa2bdc1e` | `c8ec6d2bfa763eb078de264872f1a2da87bf5121333a1f8cd3f685d6e43a3859` |
| `t16-zones-legacy-r2` | `5342f588fe74cddf801e767a72281abac1abf620dc076e49d2b434c764c7af38` | `b318f6f680c51c204735ed76ae9ee95b9f99e6a72506da3b0f3c08d1b505f145` |
| `t16-speed-2019` | `421709dd5ab1ba7b6698f76d287d4d83eded46d4a221470fa7ff8039e3eccdfc` | `7a5e1855c17d7e137c6b78e0fa09278c139acfa363ad18bcd17aef741dbe4346` |

File hashes of the run folders (not committed: large; the small summaries are in
`docs/reports/2026-12-03-first-baseline/`):

| Run | `requests.json` | `decisions.json` | `ledger.json` | `metrics.json` | `tradelog.csv` |
|---|---|---|---|---|---|
| current-r2 | `2b88b37c7e1a30cf0e32316c622d303b2449e1d976cbc8127cf71007ae73802a` | `a4205947a747d502d87d620d7dc8f9e5bbf4df5f68ec8b7915d46d3c216d4363` | `cfd1068f15f0e07c0287893baff9eb0a0c7cd72f6db666fc721e1798e0221e81` | `b1e22111c30f04da5e086f0dabd0695b71fb17e40498fffccd64ec8a69fe008c` | `610bdf1b854a1f3c443a833858cb5a8882a84b1578ca961ad6ae26c114426bad` |
| legacy-r2 | `9394a4477a11700d0054dee863fd7c3f555565853ee8f1f9bebd2db72ad3a02c` | `8b3b877cd2aeef333a5c2a35a7ec987a597f683ac9e2bb214fe0505627aa4ec4` | `3bda084a76175875a849f81ec5a682214bd22702857b5df856ee0155d120094f` | `d3225ecb2e61db0f1c1663c1c505f8912d1059458c66436ffab1b4519bd74b64` | `0379db66b0bcb09d30df72cccc8681bb941511d81d561ab5060e7a9e07b8ff09` |

(The `ledger.json` file hash differs from the "ledger sha256" above, which is the hash of the ledger's JSON text as
the run command computes it; both are listed so either can be checked.)

## 2. Run length and speed (issue #134)

- One calendar year (2019, speed-check run, one process alone on the machine): 525,600 bars in 152.99 s, 3,436 bars
  per second.
- Full period, two runs at the same time on the same machine, so each had less than the whole machine: 3,682,080 bars
  in 11,020 s (current, 334 bars per second on average) and 11,330 s (legacy, 325 bars per second), about 3.1 hours each.
- The decay figures below cannot be re-derived from committed files (section 9).
- Decay, from the progress log of the `zones-current` rerun (a line every 10,000 bars, sampled every 2 minutes),
  taking the rate over successive half-hours from the first sample (400,000 bars): 583, 344, 311, 250, 183 and 144 bars
  per second. The speed fell by a factor of about four over the first three hours, and the early rate was higher still
  before the first sample. This is the pattern issue #134 predicts (bar and zone lists that grow without bound). A longer
  period or a lower timeframe would be slower still. The two simultaneous runs may have slowed each other; that was not measured.
- Nothing was split. Each run is one contiguous replay from one engine start, so the zones that exist at a date are the
  ones that engine would have had.

## 3. Results as produced

Every figure carries its sample size (n = trades with an R multiple). R is the net result of a round trip divided by
the risk at the planned stop. Funding is not modelled (section 7).

| | `zones-legacy` (n = 3,406) | `zones-current` (n = 5,328) |
|---|---|---|
| Entry orders placed / filled / never filled | 11,650 / 3,406 / 8,244 | 23,036 / 5,328 / 17,708 |
| Exits by reason | stop 2,318, trail_stop 916, target 116, market_flatten 55, end_of_run 1 | stop 3,804, trail_stop 1,345, target 81, market_flatten 98 |
| Trades open at the end | 1 | 0 |
| Expectancy (mean R) | 0.118 R, standard error 0.048 | 1.888 R, standard error 0.207 |
| 95% block-bootstrap interval of mean R (weekly blocks, 10,000 draws) | 0.017 to 0.218 (362 blocks) | 1.402 to 2.498 (242 blocks) |
| Smallest edge this sample reliably tells from zero (95%, 80% power) | 0.144 R | 0.783 R |
| Win rate (Wilson 95%) | 44.0% (42.3% to 45.7%) | 57.7% (56.3% to 59.0%) |
| Median R | -0.606 | 0.454 |
| Profit factor | 1.17 | 4.28 |
| Average win / average loss (R) | 1.882 / -1.266 | 4.272 / -1.362 |
| Maximum drawdown (closed trades) | 94.57 R | 169.88 R |
| Longest losing streak | 11 | 26 |
| Fees (R) | 1,319.96 (0.388 per trade) | 2,729.73 (0.512 per trade) |
| Funding (R) | 0.00, not modelled | 0.00, not modelled |
| Exposure (share of window in a position) | 6.5% | 5.0% |
| Best 1% of trades, share of total R | 119.2% (34 trades) | 48.2% (53 trades) |
| Mean R without the best 1% | -0.023 (n = 3,372) | 0.988 (n = 5,275) |
| Largest single trade | +39.5 R | +642.1 R |
| Best 5% of trades, share of total R | 288.0% (171 trades) | 82.3% (267 trades) |
| Trades per month | 40.5 | 63.4 |

The legacy interval is above zero by a small margin and its own measured expectancy (0.118 R) is smaller than the
smallest edge the sample can detect (0.144 R): the data cannot tell it from zero with the power the plan asks for. The
best 5% of its trades supply 288% of its total R, which means the other 95% lose. (Two figures for the smallest detectable
edge appear in the legacy files: 0.144 R in the table of `report.md`, and 0.134 R in a warning line of `report.md` and
in `baselines.json`. Both use the larger of the plain and the weekly-block-bootstrap standard error. The 0.144 R figure
comes from the report command's 10,000 bootstrap draws. The 0.134 R figure comes from the baselines command, which
recomputes the metrics with 100 draws (`src/backtest/baselines.js`). This report uses the 10,000-draw figure; the
measured 0.118 R is below both. The per-run files are verbatim copies of the command outputs and were not edited.)
The current-rules numbers are dominated by the trades discussed in section 4. Treat the current run's interval
(1.402 to 2.498) as unreliable: with the largest trade at 642 R and 48.2% of the total R in 1% of the trades, whole-week
resampling understates the uncertainty from the tail.

A block is a calendar week (UTC, Monday to Sunday) in which at least one trade exited. The legacy run has 362 such
weeks out of about 365 in the window and the current run 242, because many current-rules weeks had no exit
(docs/backtest-metrics.md). The best-1% counts above round down (1% of 3,406 is 34.06 and of 5,328 is 53.28) and the
best-5% counts round up (170.3 and 266.4 become 171 and 267), as the report command does.

### Results by calendar year (year of exit)

| Year | legacy n | legacy total R | legacy mean R | current n | current total R | current mean R |
|---|---|---|---|---|---|---|
| 2018 (December only) | 27 | -10.04 | -0.372 | 60 | 28.50 | 0.475 |
| 2019 | 416 | 68.62 | 0.165 | 775 | 478.18 | 0.617 |
| 2020 | 612 | 158.88 | 0.260 | 457 | 2,584.85 | 5.656 |
| 2021 | 450 | 92.74 | 0.206 | 850 | 626.14 | 0.737 |
| 2022 | 486 | 69.57 | 0.143 | 272 | 805.62 | 2.962 |
| 2023 | 510 | 33.59 | 0.066 | 950 | 1,589.18 | 1.673 |
| 2024 | 431 | 67.56 | 0.157 | 929 | 2,846.03 | 3.064 |
| 2025 (to 1 December) | 474 | -78.38 | -0.165 | 1,035 | 1,099.34 | 1.062 |

2018 is one month and is a small sample.

### Comparison with random entry and buy-and-hold

Random entry (1,000 seeds; same trade count, sides, resampled stop distances and targets, same costs; one position at
a time) and buy-and-hold, as the baselines command printed them:

| | `zones-legacy` | `zones-current` |
|---|---|---|
| Strategy expectancy | 0.118 R | 1.888 R |
| Random-entry mean (broker fills) | -0.585 R (95th percentile -0.484 R) | -0.822 R (95th percentile -0.710 R) |
| Share of 1,000 random runs beaten | 100% (p = 0.001, the floor for 1,000 seeds) | 100% (p = 0.001) |
| Random-entry mean, entry cost bound (maker fee, no slippage) | -0.413 R (95th percentile -0.311 R) | -0.613 R (95th percentile -0.502 R) |
| Random-run exposure vs strategy | 19.2% vs 6.5% | 24.8% vs 5.0% |

These comparisons should not be read as the strategy beating chance. The random runs lose heavily because fees are a
large share of R when stops are small: 0.45 R per trade in the legacy random runs and 0.56 R in the current ones, and
90% of the current random trades hit their stop. Both strategy runs also have an exposure that is far from the
random runs' (more than a factor of 1.5, flagged by the command), and about a quarter of the strategy trades
(1,345 current, 916 legacy) exited on a stop the engine had moved, which the random model does not have. In the
current run the strategy figure is dominated by the far-entry class discussed in section 4 (a suspected simulator artefact, unconfirmed, #197), so the percentile says nothing.

Buy-and-hold over the same bars (first open 3,973.5, last close 90,384.5): holding the coin returned +2,174.7% in USD with
a 77.6% maximum drawdown (no fees, no funding). A constant coin-margined long returned +4,346.0% with an 86.2% drawdown.
The strategy rows in the baselines output are not usable: the current-rules row shows a run-account coin return of
about 2e17 percent, which is not a real quantity (it compounds the far-entry trades, a suspected artefact, #197); the legacy run's own account ended at
+2.6% in coin (+2,232.8% in USD at the end price). The legacy strategy row at a fixed 1% risk (+552.5% in coin) is
computed from the R series with compounding and a drawdown on closed trades only, so it is an upper bound.

## 4. The main finding: a class of trades that is probably not a result

After seeing the current-rules numbers (a mean of 1.9 R, a profit factor of 4.3 and a win rate of 58% would be
remarkable for any rule set and are not believable here), the trade log was split to find out where the profit came
from. This split was made after the fact to diagnose the result. It is not a filter, no run was repeated with it, and
no number in section 3 was changed by it.

A trade is "far" when its entry fill is more than two planned risks away from the planned entry price. In these
trades the entry order was placed while the market was already far through the planned entry, so it was marketable
and filled at the open (the documented rule). The protective stop then lies on the profitable side of that fill, is
triggered on the entry bar and is filled at the stop price plus slippage, a price the market did not trade at
after the entry. A gap of thousands of dollars is booked as profit on a risk of 0.5 to 18 dollars. This is how the
trade log reads; the mechanism has not been confirmed by a fix and a re-run (see the end of this section).

| | n | Mean R | Total R | Win rate |
|---|---|---|---|---|
| `zones-current`, all trades | 5,328 | 1.888 | 10,057.8 | 57.7% |
| Of which "far" entries | 1,310 | 8.128 | 10,647.8 | 97.1% |
| Of which "far", same-bar entry and exit | 1,293 | 8.248 | 10,664.1 | 98.1% |
| All other trades | 4,018 | -0.147 | -590.0 | 44.8% |
| `zones-legacy`, all trades | 3,406 | 0.118 | 402.6 | 44.0% |
| Of which "far" entries | 309 | 3.044 | 940.7 | 93.5% |
| All other trades | 3,097 | -0.174 | -538.1 | 39.0% |

Among all 5,328 current trades, 2,803 (52.6%) enter and exit in the same 1-minute bar; in the legacy run 1,184 of
3,406 (34.8%) do. The largest single trades are +642 R, +622 R and +270 R, each a "stop" exit of a trade that
lasted zero minutes. Two examples from the current-rules trade log: trade 949, a long planned at 9,615 with a stop at
9,614.5 (risk 0.5), entered at 9,306 and stopped out at 9,613.5 in the same bar (2020-02-01 13:00 UTC), booked as
+621.8 R; and trade 3889, a short planned at 63,825.5 with a stop at 63,830.5 (risk 5), entered at 67,260.5 and stopped
out at 63,831.5 in the same bar (2024-07-22 07:30 UTC), booked as +642.1 R. The R of a coin-margined contract is not
the linear price move divided by the risk: for trade 949 the inverse-contract gross result is about 635 R (the linear
move is 615 R), less 13.7 R of fees, which gives the booked 621.8 R. 109 current trades are above +20 R and 31 are
below -5 R.

Excluding the "far" entries, both runs lose: -0.147 R over 4,018 trades (current) and -0.174 R over 3,097 trades
(legacy). Those figures are themselves not clean (the same-bar rule also acts inside the "other" group when the
distance is smaller than two risks, and the split threshold is arbitrary), so they are an indication, not a
measurement. The far/other split is a post-hoc partition with a hand-set threshold, and no multiplicity-adjusted
inference was made on it.

Suspected causes, unconfirmed and not fixed here (this report changes no engine or broker code): the same-bar entry-and-stop
check in the simulated broker fills at the stop price rather than at the worse of the stop and the bar open, which is
what the ordinary stop rule documents; and the engine places an entry that is already through the market. See
[#197](https://github.com/gitchrisqueen/trading-app/issues/197).

## 5. Engine alerts and errors during the replay

These counts cannot be re-derived from committed files (section 9).

Counted from the replay logs of the two finished full runs (the engine prints these lines; they are not part of the
run folder).

| Log line | `zones-legacy` | `zones-current` |
|---|---|---|
| `BRACKET ALERT` (all kinds) | 295 | 562 |
| of which `POSITION UNPROTECTED: market close sent` | 240 | 464 |
| `Protective leg failed to place ... Cancelling bracket and closing position` | 55 | 98 |
| `ERROR ... bracket refused` (stop or target on the wrong side of entry) | 18,967 | 1,735 |
| Repeat closes accepted as already pending (run manifest) | 185 | 366 |
| Uncaught exceptions or stack traces | 0 | 0 |

The "bracket refused" lines are the engine's own wrong-side guard rejecting a planned bracket, and are not run failures.
Unprotected positions are closed at market on the next bar and are part of the trade log. Neither run failed.

## 6. Why the diagnosis of sparse trading does not apply

The task description anticipated that the current rules might place almost no orders. They did not: 23,036 entry orders were
placed and 5,328 filled over seven years. The per-timeframe zone counts and how often the curve or trend was
undetermined were therefore not measured for this report; they are not needed to read these results.

## 7. Known biases and limits

- **Funding is not modelled.** At `2d2d187` the run command takes a constant `fundingRate8h`, not the historical series
  that was fetched (later work, [#158](https://github.com/gitchrisqueen/trading-app/pull/158), added a historical
  funding input). The documented default is 0. Perpetual funding was mostly positive in this period (longs pay shorts), so
  the runs flatter long trades and slightly understate the cost of holding them; the size was not measured.
  Positions were held for minutes to days and exposure is 5 to 6.5%, which limits but does not remove the effect.
- **Simulated broker** (docs/backtest-simbroker.md, "Known biases"): stops trigger on trade price, live on mark price;
  no margin, liquidation, partial fills or queue model; the same-bar entry-and-stop rule above; fees and tick sizes are
  today's values applied to the whole history.
- **Entry fills** use the broker's documented rules. Resting limit orders fill at their limit once the market trades
  through it; the 1-minute bar series cannot show whether a real order would have been filled.
- **No forming-bar updates** in the replay (docs/backtest.md, "Known limits"): the engine reacts once per closed bar.
- **Data**: 634 missing minutes in 3.8 million (the first month holds most of them, before the instrument's first
  candle). The data is Deribit's public history, not a vendor-checked set.
- **Metrics**: R uses the planned stop distance; when that is a few dollars, fees and slippage swamp it and R is
  extremely heavy-tailed (docs/backtest-metrics.md). The bootstrap resamples whole weeks, which allows for
  clustering of trades in time but not for the engine's own memory.
- **One path, one period, one instrument, one timeframe preset.** Seven years of one market is a single sample of
  regimes, with trend years and drawdown years that cannot be separated from luck by this data.
- **Multiple looks.** The ledger shows three parameter sets (legacy, current, one-year speed check) and five started trials for this
  report; the abandoned pair repeated unchanged configs.

## 8. What this does and does not show

It shows:

- The harness runs the real engine over seven years of real 1-minute history from a pinned commit with logged
  settings, and finishes in about three hours per configuration.
- At `2d2d187` the engine places a large number of orders (23,036 entry orders current, 11,650 legacy) and completes
  thousands of trades, with unprotected positions and wrong-side brackets occurring in the hundreds to thousands (section 5).
- A class of trades, "far" entries filled at a price far from the plan and stopped out in the same bar at the stop
  price, sums to more than the whole current-rules profit (section 4). The cause is a suspected simulator artefact,
  unconfirmed and tracked in #197; the "far" threshold was set by hand after the results were seen.
- Speed falls several-fold over a full run (section 2).

It does not show:

- Any edge, in either configuration. The legacy figure (0.118 R, interval 0.017 to 0.218, n = 3,406) is smaller than the
  smallest edge the sample can detect, is carried by its best 5% of trades, and is itself 940.7 R of "far" entries
  against -538.1 R for the rest. The current figure is dominated by the same suspected artefact.
- How the aligned strategy (all of T18 to T24) behaves: T20, T21, T23 and T24 have not landed.
- Anything about costs of funding, live slippage, or market impact.

The numbers in this report are the baseline to compare later work against. A comparison made before #197 is fixed
inherits the suspected artefact: after the fix this baseline should be re-run, as a new trial, on the same data. A re-run
should also pick up #184, #193 and funding (the run is not the pre-registered go/no-go result, see "Read this first").

## 9. Files

Small summaries per run are in `docs/reports/2026-12-03-first-baseline/<run>/`: `report.md` (with the baselines
section), `baselines.json` and `manifest.json` (the speed-check folder has `report.md` and `manifest.json`). The
configs are in `backtests/`. The trial ledger file is `eval/trials/t16-baseline-report.jsonl`. To reproduce: fetch the
data as in `docs/data.md` to the same end date, check the manifest hash above, then
the steps below on commit `2d2d187` (or `ddb6234` plus the three config files, see section 1).

1. Fetch the candles, to the same end date (`--to` is exclusive; the funding file is fetched too and is not used by
   these runs):
   `npm run fetch:deribit -- --instrument BTC-PERPETUAL --to 2025-12-01`
2. Check the data. The `manifest.json` in each committed run folder lists the sha256 of every monthly file under
   `data.files` and the manifest hash. If the manifest hash above does not match, compare the per-file hashes: a
   differing file means a different dataset, and results from it must not be compared with this report. The data was
   fetched from Deribit's public API on 2026-12-03; the venue can revise history.
3. Run each configuration (about 3.1 hours each for the full period, 153 seconds for the speed check):
   `npm run backtest -- --config backtests/zones-current.json --run-id t16-zones-current-r2 --writer t16-baseline-report`
   `npm run backtest -- --config backtests/zones-legacy.json --run-id t16-zones-legacy-r2 --writer t16-baseline-report`
   `npm run backtest -- --config backtests/speed-check-2019.json --run-id t16-speed-2019 --writer t16-baseline-report`
4. Write the report and the baselines into each full run folder:
   `npm run backtest:report -- runs/<run id> --seed 1 --reps 10000`
   `npm run backtest:baselines -- runs/<run id> --seeds 1000 --seed 1`

The figures in section 2 (decay of speed) were taken by sampling the progress lines that the run command prints, and
the counts in section 5 by counting alert lines in the same console output. That output was not kept in the repository,
so those figures cannot be re-derived from the committed files; a re-run can reproduce them by saving the console
output of step 3. Running two configurations at the same time on one machine, as was done here, makes each slower.
A re-run after #197 is fixed needs an owner; that is not named here.
