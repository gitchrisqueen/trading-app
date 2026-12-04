# Go/no-go pre-registration

Task T26a (issue #172), the first part of T26 (issue #71). This document is written before any tuning run. It fixes
what the go/no-go test will run, how a result is chosen, what counts as passing, and the sentence the report will
state for every outcome, so that no result can be explained after the fact. Nothing here runs a backtest, reads the
holdout, or changes engine, broker, metric or eval code. Backtest only: no order is placed and nothing talks to an
exchange.

The program has two goals:

- **G1.** A verdict, with evidence, on whether the documented supply-and-demand strategy
  ([spec](../../wiki/TradingStrategyDoc_text_only.md)) is profitable.
- **G2.** One strategy on the same code base that passes the same bar, or an honest statement that none was found.

Words used below: a **candidate** is one configuration file under `backtests/go-no-go/` (for G1, the whole
walk-forward with its grid; a grid row is a **parameter set**). A **finalist** is the one candidate per goal that goes
to the holdout. **OOS** is the out-of-sample span, the stitched test windows of section 3. The **freeze** is the short
follow-up PR that fills section 8.

## 1. Scope and data

| Item | Fixed value | Why |
|---|---|---|
| Instrument and venue | `BTC-PERPETUAL` on Deribit, inverse contract, P&L and equity in BTC | Plan decision D1 |
| Timeframes | `daily` preset: HTF `1D`, ITF 60, LTF 15 minutes, `marketSetup: "spec"` | Plan decision D3 |
| Data | Deribit 1-minute candles (`data/deribit/BTC-PERPETUAL/1/manifest.json`) and hourly funding history (`data/deribit/BTC-PERPETUAL/funding.csv`), fetched as [data.md](../data.md) says. The freeze block names the sha256 of the manifest and of the funding file; every run must record those two hashes | One data set for every run |
| Research period | Training from 2019-05-01 08:00 UTC; the last test window ends 2025-11-01 08:00 UTC. Everything is before the holdout boundary | Funding history starts on 2019-04-30, so every window from 2019-05-01 has funding from history. The tsmom reference run used the same start |
| Holdout boundary | `holdoutStart` 2025-12-01T00:00:00.000Z in `eval/holdout.json` (frozen 2026-12-02, open-ended) | [eval-holdout.md](../eval-holdout.md) |
| Unused research month | 2025-11-01 08:00 to 2025-12-01 00:00 UTC is in no window | Fold edges sit at 08:00 UTC on the first of a month; the next test window would end 2026-02-01, inside the holdout |
| OOS span | 2020-05-01 08:00 UTC to 2025-11-01 08:00 UTC (66 months, 22 test windows of 3 months) | Section 3 |
| Fees | Maker 0.015% (0.00015), taker 0.035% (0.00035) of notional, written out in every config | Plan section 6. Deribit's own figures are unverified; the venue config holds no fee, so these are the simulated broker's defaults, made explicit |
| Slippage | 2 ticks ($1.00) on every stop-market and market fill | Plan section 6 (1 to 2 ticks); the harsher end |
| Funding | From history (`fundingHistory`), every hour of a held position | Plan section 6. Positive funding is usually paid by longs; leaving it out would flatter them |
| Fill rules | `fillRule: trade_through` (a limit fills only when price trades through it), `sameBarMode: pessimistic` (stop before target in one bar), `restingGapFill: limit`, a stop-market fills at the worse of the stop and the open; an order placed on bar t can fill from bar t+1 | [backtest-simbroker.md](../backtest-simbroker.md), the broker defaults, made explicit |
| Starting equity | 1 BTC per window | Every window starts fresh ([backtest-walkforward.md](../backtest-walkforward.md)) |
| Risk fraction | `riskPct` 0.01 (1% of the realised balance per trade), the engine default. The run config cannot set it | Spec section 13. The plan asks for 0.5% to 1%; the drawdown floors are judged at 1%, the harsher end. Under the profit score's fixed-fraction model a drawdown at 0.5% is never larger than at 1% |
| Other sizing guards | `maxLeverage` 3 and the minimum size, engine defaults. When the leverage cap binds, a trade risks less than 1%: R is unchanged (R is per unit of size), equity figures are smaller | Engine defaults; stated so a reader does not read every trade as a 1% trade |
| Engine commit | One commit for every run (section 8) | A result must come from one code base |

The entry-rule fix tracked in issue #179 (under the spec rules, price already inside a zone is a missed limit entry)
must be merged before the freeze commit, because it changes how every zone candidate trades.

### Risk limits in force during every backtest

The risk limits of PR #145 ([risk-limits.md](../risk-limits.md)) run inside every backtest. The run config cannot set
them, so the engine defaults at the frozen commit apply, unchanged:

| Limit | Setting | Response in a backtest |
|---|---|---|
| `maxDailyLossPct` | 0.03, day starting `dayStartHourUtc` 8 | Pause entries to the next 08:00 UTC |
| `maxDrawdownPct` | 0.15 | **Halt**: no entry for the rest of the window |
| `maxOpenPositions`, `maxOpenRiskPct` | 1, 0.02 | Refuse that entry |
| `lossStreakLimit`, `lossStreakPauseMs` | 5, 24 h | Pause entries for 24 h |
| `maxHandlerErrors` in `handlerErrorWindowMs` | 5 in 10 min of simulated time (the engine clock) | **Halt** |
| `maxHandlerStuckMs` | 3 min of **wall-clock** time (a real timer, `setTimeout`) | **Halt**; the only limit host load can trip |
| `maxFailedCloses` | 5 in a row | **Halt** |
| `maxEquityAgeMs`, `flattenOnHalt` | 60 s, false | The age check does not apply: the historical connector offers no equity snapshot, so the engine reads the simulated account total directly (`TradingLogic.getRiskEquity`). A halt keeps the open position's stop and target |

Why they stay on: they are part of the strategy as it would run on the test network, and changing them needs an
engine change, which the one-commit rule excludes. So that they do not silently cap trades:

1. Every command's standard output and standard error go to one log file
   (`node ... > <log> 2>&1`, without `--quiet`). Each `RISK LIMIT` line belongs to the window named by the nearest
   `[walkforward] fold k/F train|test` line before it. The results PR commits the logs and a table of the lines by
   limit, window and role (training or test).
2. A **halt of any kind in a test window or a holdout run** means the trades after it are missing, so the result is not
   the strategy's full record: that candidate **fails** (criterion A4 and C2 are counted as failed, with the reason
   "halted by `<limit>`"). A halt in a training window is reported and changes nothing else: selection uses the
   trades that window produced. **Exception: `stuck-handler`.** It is the one limit timed by the wall clock, so host
   load, not the strategy, can trip it. A `stuck-handler` halt in any window is an infrastructure stop: the command is
   stopped and handled by the re-run rule of section 4, as a lost host is. A second one in the re-run fails the
   candidate. Every other halt reads simulated time or the simulated account and is the strategy's own.
3. Pauses (daily loss, loss streak) and refused entries are part of the strategy. They are counted and reported, and
   change no criterion.

The time-series momentum and funding-carry benchmarks do not use the engine, so no limit applies to them; the tsmom
configs leave `stopBelowEquityFraction` off (the benchmark default).

## 2. Candidates

The candidate list below is closed. **No candidate may be added after the freeze**, and none may be added before it
except by a reviewed change to this document made while no trial of a `gng-` family exists in the ledger (the unit
test in section 9 checks that).

### G1: the documented strategy

**Candidate G1** is `g1-zones-spec.walkforward.json`: every rule switch on `spec` (`contextRules`, `zoneDetection`,
`freshnessRules`, `scoringRules`, `sizingMode`, `exitRules`, `marketSetup`), `trailMode: off`, `stopBufferTicks` 2,
and a grid over the research defaults that the run config can set. Every grid row is counted as a trial on every
training window.

| Axis | Values, in this order | Basis in the spec's parameter table (section 13) |
|---|---|---|
| Score and entry tier | 1 `threshold` with `limit` entry; 2 `threshold` with `confirmation` entry; 3 `seiden` | `min_score` 8 (medium, the md gives no number), `score_mode` (medium), `entry_mode` (medium, image21). Under `seiden` the score picks the entry type in place of `entryMode`, so `seiden` with each entry mode would be two identical rows: the axis has 3 values, not 4. The confirmation tier of `seiden` is almost unreachable (spec section 9), so tier 3 is in effect a minimum score of 9 with limit entries: this axis is also the minimum-score axis (8 against 9) |
| `exitPlan` | `plan1`, `plan2`, `zone_target` | Decision D2: both preset plans and the opposing-zone target, chosen from out-of-sample results |
| `stopBufferAtr` | 0.1, 0.25 | `stop_buffer_atr` (low, no primary source). 0.1 is the default. 0.25 asks whether stops just past the distal line are taken by noise; at BTC prices the 2-tick floor ($1) is far below either ATR term, so this term sets the buffer |

3 x 3 x 2 = **18 parameter sets**, under the walk-forward cap of 32. The config lists them as `candidates` in the
order tier, then `exitPlan`, then `stopBufferAtr` (c01 is the spec default: `threshold`, `limit`, `plan1`, 0.1); the
order decides the last tie-break. `maxCandidates` is set to 18, so the file cannot grow without failing the command.
The values were chosen from the spec's table alone. No zone result has been used: the only zone runs so far are the
tooling demonstrations of 2025 windows ([backtest-walkforward.md](../backtest-walkforward.md), on an earlier engine,
and the two-week smoke run in [backtest.md](../backtest.md)), and no value here was taken from them.

**Axes left out: eight.** Six of the research defaults the program named cannot be set by the run config
(`scripts/backtest/run.js` accepts the keys listed in [backtest.md](../backtest.md) only), and setting them needs a
harness change that is outside this task and, after the freeze, forbidden:

| Left out | Stays at | Why it cannot be tuned here |
|---|---|---|
| Minimum score other than 8 and 9 (`minOddsEnhancerScore`) | 8 | Not a run-config key; tier 3 covers 9 |
| The two decision-table cells whose zone timeframe is open (High with Uptrend, Low with Downtrend, spec section 12 item 13) | LTF zone in every cell | Not a parameter of the engine at all: a data-table change |
| Profit-zone score with no opposing fresh zone (spec section 12 item 43) | 0 | Not a run-config key |
| Strength thresholds (`strengthBestAtr`, `strengthGoodAtr`) | 1.5, 1.0 ATR | Not run-config keys |
| Pivot length (`pivotLen`) | 2 bars each side | Not a run-config key |
| Freshness touch rule (`freshnessTouch`) | `wick` | Not a run-config key |
| `trailMode` | `off` | Settable, left out: it is an option of image20 (low confidence), not one of the named gaps, and a fourth axis would take the grid to 36, over the cap |
| `stopBufferTicks` | 2 | Settable, left out: $1 is negligible beside the ATR term |

Even if all six could be set, two values each would give 18 x 64 = 1,152 parameter sets, 36 times the cap. The G1
verdict is therefore a verdict on the documented strategy **at these readings of the gaps**; the report repeats this
table. The grid was also kept at 18 rather than 32 for compute (section 4): that is a shortcut, written down here.

**Reference only, not a candidate:** `g1-zones-legacy-reference.walkforward.json`, every rule switch on `legacy`, one
parameter set, the same folds and costs. It is reported beside G1 so a reader can see what the spec rules changed. It
cannot be a finalist and no verdict sentence depends on it. Its trials count in N (section 4).

### G2: benchmarks and variants

Each G2 candidate has fixed parameters and no grid. Listed in tie-break order:

| # | Candidate | Issue (PR) | Config | Included |
|---|---|---|---|---|
| 1 | Time-series momentum, long-short, the defaults of [benchmark-tsmom.md](../benchmark-tsmom.md) | #100 (#142, merged) | `g2-tsmom-long-short.run.json` | Yes, merged |
| 2 | Time-series momentum, long-only, the same defaults with `longOnly: true` | #100 (#142, merged) | `g2-tsmom-long-only.run.json` | Yes, merged |
| 3 | Funding-carry benchmark, the defaults of [benchmark-carry.md](../benchmark-carry.md) | #101 (#158, merged) | `g2-carry.run.json` | Yes, merged |
| 4 | Slow-trend gate on zone trades | #97 (#159, open) | added by the freeze PR | Only if merged at the freeze commit |
| 5 | Zone-break continuation | #98 (#178, open) | added by the freeze PR | Only if merged at the freeze commit |
| 6 | Funding-decile filter | #99 (#183, open) | added by the freeze PR | Only if merged at the freeze commit |
| 7 | Exit engineering: structure trail and time stop | #103 (#161, open) | added by the freeze PR | Only if merged at the freeze commit |
| 8 | Portfolio runner: BTC-PERPETUAL and ETH-PERPETUAL | #96 (#157, merged) | added by the freeze PR | Yes, merged; kept only if it passes the exclusion rule below at the freeze commit |
| 9 | Cost-aware minimum-risk filter: skip trades whose planned risk is under N round-trip costs | #180 (V13, no PR yet) | added by the freeze PR | Only if merged at the freeze commit |

**Rule:** a conditional candidate is included if its PR is merged at the freeze commit; otherwise it is excluded, and
the report names it as **not tested**. Nothing else is a G2 candidate, even if merged (the cost-aware minimum-risk filter is row 9, named above): partial targets (#148),
meta-labelling (#102), sizing (#104) and zone features (#105) are not tested.

**How the freeze PR writes a conditional candidate's config (no other choice is left to it):**

- Zone variants (rows 4 to 7 and 9): a walk-forward config identical to G1's in every key except: one candidate, holding the
  G1 c01 parameter set (`threshold`, `limit`, `plan1`, `stopBufferAtr` 0.1) plus the variant's own switch and
  parameters at the defaults its merged PR documents; `maxCandidates` 1; the family `gng-g2-<variant id>`.
- Portfolio runner (row 8): the instruments BTC-PERPETUAL and ETH-PERPETUAL, the daily preset, the G1 c01 parameter
  set, the same costs, the folds or span of G1, each instrument's own funding history, in the config format its PR
  merges. Its criteria are judged on the combined account and on the pooled trades.
- Each such config also lists its own name in the freeze block, and the unit test checks it exists and shares G1's
  data, costs and fold settings.
- The freeze block records, for each included conditional candidate, its PR's merge commit, every parameter value its
  config sets, and the trial count of its own ledger family at the frozen commit (those trials count in N).
- **Exclusion rule.** A conditional candidate is excluded, and named as not tested, if any default its config takes was
  changed by a commit after this document merged, or if its own PR reports a choice of parameters made from
  research-period results (a grid, a sweep or a comparison of settings on data before the holdout boundary), or if the
  freeze PR cannot state that every research-period run of it (data before 2025-12-01) is in the trial ledger.
- **Not blind.** If an included candidate's own PR reports a research-period result, its OOS stage is not blind and
  the report says so, as for tsmom and carry below.

**Already seen.** The two tsmom configurations and the carry configuration were each run once on 2026-12-03 over
2019-05-01 to 2025-12-01: tsmom Sharpe in BTC 0.95 (standard error 0.38) long-short and 0.90 (0.39) long-only,
maximum drawdown 19.8% and 18.5% ([benchmark-tsmom.md](../benchmark-tsmom.md)); carry Sharpe 0.94 (0.39) in USD and
-0.02 (0.39) in BTC ([benchmark-carry.md](../benchmark-carry.md)). Their parameters were fixed before those runs and
are not changed. Their research-period results are therefore known before this document: for them the OOS stage below
is not blind, and the holdout is their only unseen test. The report says so. Carry's pass criteria use the hedged-day
series of section 4C. That series was not blind either: the carry document reports that the 1,398 days that ended
short compounded by +93.69% in USD over the same span, and the series was defined here after its BTC (-0.02) and USD
(0.94) Sharpe ratios and that figure were all known. The definition differs slightly (section 4C counts a day only when
it starts and ends short), but its sign and rough size were known.

## 3. Selection

### Inside the walk-forward (every zone candidate)

The walk-forward command's own rule ([backtest-walkforward.md](../backtest-walkforward.md), "The selection rule"),
with these settings in every zone config:

| Setting | Value |
|---|---|
| `mode`, `trainMonths`, `testMonths` | `rolling`, 12, 3 |
| `from`, `to` | `2019-05-01`, `2025-12-01` |
| Folds | 22. Fold 1 trains 2019-05-01 to 2020-05-01 and tests 2020-05-01 to 2020-08-01; fold 22 trains 2024-08-01 to 2025-08-01 and tests 2025-08-01 to 2025-11-01 (all at 08:00 UTC) |
| `selection` | `profit_score`: the lower bound of the 95% weekly block bootstrap of the training trades' mean R ([eval-profit.md](../eval-profit.md)), capped at the mean |
| `minTrainTrades`, `minTrainExpectancyR` | 30, 0: a parameter set is selectable only with at least 30 training trades and a score above 0 |
| Ties | More training trades, then the parameter set listed first |
| Nothing selectable | The fold is **flat**: no test run, zero trades and zero return over its 3 months, kept in the stitched result (never skipped) |

The stitched test windows are the candidate's OOS result. Nothing from a test window goes back into selection.

### One finalist per goal

- **G1 finalist:** candidate G1, the only G1 candidate. The parameter set it takes to the holdout is the one selected
  in fold 22; if fold 22 is flat, the one selected in the latest fold that was not flat; if every fold is flat, G1 has
  no parameter set, its holdout run is not made, and its holdout result is "not run" (section 6).
- **G2 finalist:** among the included G2 candidates, ranked by, in order: (1) passes every OOS criterion of section 4
  before not; (2) the higher C1 value in BTC (the lower bound of the OOS Sharpe ratio; section 4, "One currency for
  ranking and comparison"); (3) the higher OOS Sharpe ratio in BTC; (4) the lower OOS maximum drawdown in BTC;
  (5) the order of the G2 table. A zone variant's holdout parameter set is its
  one fixed set. The finalist is chosen this way whether or not anything passed.

Both finalists and every figure that chose them are committed in the results PR before the holdout is read.

## 4. Pass criteria (out of sample)

Every number below is fixed. A criterion that cannot be computed counts as **not passing**, with one exception named
under B2. Costs, seeds and thresholds are the defaults of the commands named; no `--seed`, `--seeds` or threshold
option is passed anywhere.

### A. R-based floors (every strategy with R multiples: G1 and zone variants)

On the stitched OOS trades:

| # | Criterion | Threshold | Source |
|---|---|---|---|
| A1 | Profit score (lower bound of the 95% weekly block bootstrap of mean R, 10,000 draws, seed 1, capped at the mean) | above 0 | [eval-profit.md](../eval-profit.md); plan section 6 item 1 |
| A2 | Trades with an R multiple | at least 100 | `min_trades` |
| A3 | Weekly blocks | at least 30 | `min_weekly_blocks` |
| A4 | Maximum drawdown at 1% fixed-fraction risk, and not ruined; and no halt (section 1) | at most 20% | `max_drawdown` |
| A5 | Share of total R from the best calendar year, with total R above 0 | at most 0.5 | `year_concentration` |
| A6 | Profit score of the doubled-cost run | at or above 0 | `costs_doubled` |
| A7 | Mean R above the 95th percentile of the random-entry baseline (1,000 seeds, master seed 1), for **both** entry models: the primary market entry and the entry-cost bound | both above | `random_entry_baseline`; the second model is added here because a limit-entry strategy with no edge can beat market-entry random trades on the fee and slippage gap alone ([backtest-baselines.md](../backtest-baselines.md)) |

**The doubled-cost run (A6, C4).** Fees and slippage doubled: maker 0.0003, taker 0.0007, 4 ticks. Funding comes from
a history series, which the run config cannot scale, so funding is **not** doubled in any doubled-cost run; the report
says so. For a walk-forward, the parameter set selected in each fold is re-run on that fold's test window at doubled
costs, with no new selection, and the results are stitched; a flat fold stays flat.

**Random entry on a stitched result (A7).** Each test run gets its own baselines; seed s of the stitched baseline is the
total R over the total trades of seed s in every test run. The 95th percentile is taken over the 1,000 stitched seeds.

### B. Trial-adjusted statistics (every strategy)

The statistics of [eval-stats.md](../eval-stats.md) with its thresholds, computed on the OOS series:

| # | Statistic | Threshold | Inputs fixed here |
|---|---|---|---|
| B1 | Deflated Sharpe ratio | at least 0.95 | Weekly net R of the stitched OOS trades (no-R strategies: weekly return on equity, prerequisite P3). **N** = the number of distinct configurations in the ledger at the results PR's head commit, over all families (every configuration of every family: demonstrations, benchmarks, every `gng-` trial, diagnostic runs, abandoned and failed ones). A configuration is identified by `(family, strategy, parameter-set hash)` and, for a run that is not a walk-forward window, also by the run's `from` and `to` dates; for a walk-forward window, also by its fold layout (the config hash and fold count its ledger purpose carries, which cover the train and test months, mode, range, candidates and selection), so two fold layouts of one parameter set count twice, and the train and test windows of one layout (one code revision) are one configuration. The same parameters over another research window, or under another strategy or family, count separately. A later run of a configuration collapses into the earliest run of it only when both finished and their result hashes are identical (`r_sha256` when both hold nonempty trade R; otherwise `ledger_sha256`, and only when both runs recorded fills, because the hash of an empty ledger is the same on every commit), which proves they are equivalent; a finished ledger repeat of the same code, config, dirty diff and data manifest also collapses. A run on another code commit with different results, and every failed or abandoned run (a ledger repeat or a walk-forward window included, since a failed run has no result to match), counts as its own configuration. An amend adds nothing only when its `run_id` matches a recorded trial's in that family (on any commit), or its known `config_hash` and `commit` both equal a recorded trial's in that family (the same commit); a `config_hash` match on another commit, or with an unknown commit, adds one; every other amend, including a match on the parameter-set hash alone, adds one. N therefore errs high, and is never less than the candidate's own parameter-set count. Stats rejects a variance pool with more configurations than N (`TRIALS_UNDERCOUNTED`). The raw record count (`new_trials`) is reported beside it and not used; the effective number of trials is reported and not used. **V** = the larger of the two pools of eval-stats, each pool holding one Sharpe ratio per configuration (its earliest eligible record) and taken from the trials on the strategy's own basis (weekly R for R strategies; weekly BTC return on equity for strategies without R) |
| B2 | Probability of backtest overfitting | at most 0.25 | G1 only (the one candidate that selects among parameter sets). The matrix: one column per G1 parameter set, made of its training trials on the six non-overlapping windows of folds 1, 5, 9, 13, 17 and 21 (2019-05-01 to 2025-05-01), joined in time order; S = 16 blocks. The eval-stats default for a walk-forward (the last fold's 52-week training window alone) cannot be computed, because it needs at least 64 weeks; it is not used. Where a candidate set is instead built from a family's trials, it has one column per distinct configuration (as B1 defines it), taken from the series of the earliest finished record of it that has a usable weekly series, and the number of duplicate records is reported. **Exception:** for a candidate with one parameter set nothing was selected inside its family, so B2 does not apply and is reported as "not applicable", not as a failure |
| B3 | Hansen's SPA test, consistent p-value | at most 0.05 | R strategies: against the random-entry weekly series of the same test runs. No-R strategies: against zero (holding the BTC collateral), on the weekly return on equity of P3. 10,000 resamples, seed 1, mean block length ceil(n^(1/3)) weeks. Where the candidate set is built from a family's trials, it has one column per distinct configuration (as B1 defines it), taken from the series of the earliest finished record of it that has a usable weekly series, and the number of duplicate records is reported |

### C. Risk-based bar (every strategy, the comparable bar)

On the OOS daily return series in BTC ([backtest-metrics.md](../backtest-metrics.md), "Risk-based metrics", PR
#142). For a walk-forward, the series is the test runs' daily returns joined in fold order, a flat fold adding a zero
return for each daily point of its window. For a single run, the run's own series.

| # | Criterion | Threshold |
|---|---|---|
| C1 | Sharpe ratio (mean over sample standard deviation of daily returns, times sqrt(365)) minus 1.96 times its standard error (the Mertens non-normal form of PR #142) | above 0 |
| C2 | Maximum drawdown of the compounded daily equity; and no halt (section 1) | at most 20% |
| C3 | With L_y the sum of ln(1 + r) over the daily returns of UTC year y and L their total: L above 0 and no L_y above 0.5 L | holds |
| C4 | C1's value on the doubled-cost run | at or above 0 |

In a BTC-margined account the account's log return in USD is its log return in BTC plus the log return of BTC itself,
so the BTC Sharpe ratio is the information ratio against holding the coin: C1 is the comparison with buy-and-hold in
the coin, for every strategy except one.

**The funding-carry benchmark is judged on its hedged days only.** Neither of its two currencies isolates the carry
([benchmark-carry.md](../benchmark-carry.md), "Which currency it is judged in"): in BTC a hedged day is also a short BTC
position, and in USD a flat day is a long BTC position. So its **judged series** is, for each daily return of the OOS
span, the USD return (`usdView`: BTC equity times the last 1-minute close at each daily point) when the position was
short at **both** the daily point that starts the return and the one that ends it, and **0** otherwise. A day that
opens flat and ends short, or the reverse, is 0, so no day on which the account was long its collateral enters it. A short of 1 x equity hedges the BTC collateral, so that series holds funding
minus fees minus the hedge error and no BTC exposure; a flat day's BTC move cannot enter it. C1 to C4, B1 and B3 use
that series, and B3's null is zero. A carry run that is never short has an all-zero series: C1 is not defined (zero
variance) and fails. Its full USD and BTC figures are reported beside it and decide nothing. This series was chosen
here, after carry's research-period results were known (section 2, "Already seen").

**One currency for ranking and comparison.** The G2 finalist ranking (section 3) and the benchmark-versus-zone
sentences of section 6 use C1 **in BTC** for every candidate, carry included (its BTC C1 is computed on its full BTC
daily series). Carry's judged-series C1 is printed beside its BTC value and is not used to rank.

### D. Buy-and-hold on risk-adjusted terms (strategies without R, and the slow-trend gate)

For the tsmom candidates and the slow-trend gate (#97), which are trend or long-only strategies (carry is neither: it
is short or flat, and its judged series above holds no BTC exposure, so there is no buy-and-hold to beat):

- The buy-and-hold series is the `perpetual_long` of [backtest-baselines.md](../backtest-baselines.md) over the same
  span, marked at the same daily points in BTC: a constant USD long of the starting equity (rounded down to 10 USD
  contracts), bought at the first open plus 2 ticks at the taker fee, charged funding from the same history.
- D1: with SR_s and SR_b the daily Sharpe ratios of the strategy and of that series over the same T days and rho their
  correlation, (SR_s - SR_b) - 1.96 sqrt((2 - 2 rho + (SR_s^2 + SR_b^2 - 2 SR_s SR_b rho^2) / 2) / T) must be above 0
  (Jobson and Korkie 1981, with Memmel's 2003 correction; normal, independent daily returns assumed, which the report
  states as a limit).

### How a strategy passes out of sample

- With R multiples: all of A, B and C, and D where it applies.
- Without R multiples: all of B and C, and D. A2 and A3 are replaced by "at least 730 daily returns" (two years); the
  OOS span holds about 2,000.

So the zone strategy and the benchmarks face one comparable bar (B and C), and a strategy with stops faces the R
floors on top.

### Prerequisites before the freeze

Some criteria need eval code that is not on master today. Each must be merged in its own reviewed PR, implementing the
formulas above exactly, before the freeze PR; the freeze block names their merge commits. A freeze without them is
invalid. If a prerequisite PR finds a formula here that cannot be built as written, the fix is a reviewed change to
this document before the freeze, while no `gng-` trial exists.

| # | Prerequisite | Needed for |
|---|---|---|
| P1 | Scoring of a stitched walk-forward: A1 to A7, the doubled-cost re-runs and the stitched random entry | A, B3 for walk-forwards |
| P2 | The joined daily series and C1 to C4; the carry judged daily series of section 4C; the `perpetual_long` daily series and D1 | C, D |
| P3 | A weekly return-on-equity series for runs without R (issue #163), in BTC, and for carry the weekly compounding of its judged daily series, so B1 and B3 can be computed for them | B for benchmarks |
| P4 | The B2 matrix from the six non-overlapping training windows | B2 for G1 |
| P5 | The go/no-go command of section 5: one holdout read for both finalists, the holdout figures of section 5 | Section 5 |
| P6 | Trials counted as distinct configurations, not runs (issue #235): N, and the PBO and SPA candidate sets, in the leaderboard and eval-stats | B1, B2, B3 |
| P7 | Close the P6 undercount residuals (issue #265): failed or abandoned repeats, the zero-trade result hash, the walk-forward fold layout in the key | B1, B2, B3 |
| P8 | An amend collapses across commits only on a run_id match (issue #272) | B1, B2, B3 |

The freeze also follows the leaderboard (#86) and the first baseline report (#61), as issue #172 says.

### Compute budget

**Machine class `gng-16`:** 16 vCPUs (x86-64), at least 64 GiB of memory, at least 200 GB of local disk, Linux, the
Node major version CI uses. The freeze block records the host's CPU model, memory and Node version. **Four parallel
slots**, each running one command at a time, each command with its own `--writer` (`gng-<config name>`), so the
ledger's per-writer lock never makes them queue on each other. Each command is one Node process doing its work on one
thread, so four slots leave the host's vCPUs mostly idle and no process waits for a core. Memory: each command gets
`--max-old-space-size=12000` (12,000 MB of heap, section 9), and 4 x 12,000 MB = 48,000 MB is under 64 GiB. The heap
setting is a ceiling, not a measured need: the largest measured peak is 1.7 GB resident for a 6.5-year tsmom run
([benchmark-tsmom.md](../benchmark-tsmom.md)), and a zone replay held under 80 MB of heap over six weeks (issue #134).
The wall-clock `stuck-handler` limit (section 1) is therefore not expected to trip from load; if it does, it follows
the re-run rule below. A walk-forward command is serial inside itself; its
parameter sets cannot be spread over slots without changing the selection rule.

Run counts (zone walk-forwards: folds x parameter sets training runs, plus at most one test run per fold):

| Command | Runs |
|---|---|
| G1 walk-forward | 22 x 18 = 396 training + at most 22 test = at most 418 |
| G1 doubled-cost re-runs | at most 22 |
| G1 legacy reference | 22 + at most 22 = at most 44 |
| tsmom long-short, long-only, carry, and their doubled-cost twins | 6 |
| Each included zone variant (rows 4 to 7 and 9) | at most 44 + at most 22 doubled-cost = at most 66 |
| Portfolio runner, if included | as its command runs the G1 folds: at most 44 + 22 |
| Scoring and baselines (P1 to P5), per candidate and for the holdout | not engine runs; see below |

Without the conditional candidates: at most 490 runs.

Hours per run, from three measurements (each made on 2026-12-03 on one machine, not reproduced by CI):

| Basis | 12-month training run | 3-month test run |
|---|---|---|
| Upper: the weekly replay cost in issue #134 grows about linearly with the week (a least-squares fit gives 1.165 s x week index for weeks of 10,080 bars), so 52 weeks cost 1.165 x 52 x 53 / 2 | 1,605 s | 1.165 x 13 x 14 / 2 = 106 s |
| Lower: the walk-forward demonstration's 4-month training run took 44 s; scaled with the square of the length (52 / 17 weeks) | 412 s | 26 s |
| If issue #134 is fixed: the first week's rate of 7,869 bars a second held for the whole window | 525,600 bars, 67 s | 132,480 bars, 17 s |

| Command | Upper | Lower | #134 fixed |
|---|---|---|---|
| G1 walk-forward (396 x training + 22 x test) | 177.2 h | 45.5 h | 7.5 h |
| G1 legacy reference or one zone variant (22 + 22) | 10.5 h | 2.7 h | 0.5 h |
| Doubled-cost re-runs of one walk-forward (22 test runs) | 0.65 h | 0.16 h | 0.1 h |
| tsmom or carry, one run over the OOS span (tsmom measured 87.8 s for 6.5 years) | under 0.1 h | | |
| Random-entry baselines of one walk-forward's 22 test windows, two entry models (below) | about 0.05 h | | |
| B1 to B3, C, D for one candidate (a few hundred weekly or about 2,000 daily values) | under 0.1 h, estimated | | |
| Holdout read: two finalists, one year each, with baselines | as one G1 training run each, under 1 h | | |

The legacy engine may run at another speed; its row is the same arithmetic.

Scoring work (prerequisites P1 to P5) is not a replay of the engine. The random-entry baseline is a bar scan: 1,000 seeds
of 300 trades on one year of 1-minute bars took 14 seconds for one entry model ([backtest-baselines.md](../backtest-baselines.md),
measured once, not reproduced by CI). Two models on 22 three-month windows is therefore about 22 x 2 x 14 / 4 s, under
3 minutes per walk-forward if time grows with the bars scanned; B3's 10,000 resamples and B2's 12,870 combinations
work on a few hundred weekly values. Every scoring command runs under the 4 h cap below. Seeds, resamples and
combinations are never reduced to fit a cap.

With four slots the wall-clock time is set by the G1 walk-forward, which runs alone in its slot for its whole run: about 7.4 days at the upper estimate, about 1.9 days at the lower.

**Time caps, fixed now.** Every command runs under `timeout --signal=TERM <cap>` (coreutils): **360 h** for the G1
walk-forward (about twice the upper estimate), **24 h** for any other walk-forward, **4 h** for any other command. If a
command reaches its cap:

- The window that was running stays in the ledger as an abandoned trial, and every trial it wrote counts in N.
- A scoring command that reaches its cap leaves its candidate unscored: the candidate fails the criteria that command
  computes, with the reason "compute cap reached in scoring".
- The fold in which the cap was reached and every later fold have no result. The walk-forward is incomplete, eval-stats
  scores only complete walk-forwards, so **the candidate fails every OOS criterion** with the reason "compute cap
  reached at fold k". It is not re-run, and the folds already done are not scored on their own.

**Re-runs.** A command may be re-run once, with the next `--id` of section 9 (`-a2`), the same config and the same
commit, only when it stopped for a cause outside the strategy and the code (the host was lost, out of memory, the disk
filled, a ledger lock error, a `stuck-handler` halt). Before the re-run starts, the program's coordinator, who decides,
posts a comment on issue #71 that names the command, the cause and its evidence (the log's last lines, the out-of-memory
or host record), and states that nothing of the stopped attempt was read except its log and `progress.json`. No re-run
without that comment. Both attempts' trials count. An engine error, a data gap or a cap is never re-run: fixing it would change the frozen code or data, so the candidate fails with that reason. A second
failure of a re-run also fails the candidate.

**Anchored robustness check.** An anchored walk-forward (training from 2019-05-01, growing) of the G1 finalist's one
parameter set, over the same 22 test windows, run after the OOS results and before the results PR merges, **only if
issue #134 is closed at the freeze commit** (without that fix a training window of up to 6.25 years is not feasible:
the upper estimate grows with the square of its length). It is reported and decides nothing: if its stitched profit
score is at or below 0, the G1 sentence adds "The result depends on the training window: an anchored walk-forward of
the same parameter set scored `<x>`." If its stitched profit score is above 0, the G1 sentence adds "An anchored
walk-forward of the same parameter set scored `<x>`." If #134 is open at the freeze commit, the report states
"Anchored robustness check not run: issue #134 was open at the freeze commit." Its trials count in N.

## 5. The holdout protocol

1. **Order.** The OOS stage finishes; the results PR commits every OOS figure, the two finalists and the parameter set
   each takes to the holdout, and merges. Only then is the holdout read.
2. **One read.** The go/no-go command (P5) calls the holdout guard **once**, with purpose `gonogo` and the approval id
   **`ruling-269-2026-12-03`**, recorded in a public comment on issue #71
   (https://github.com/gitchrisqueen/trading-app/issues/71#issuecomment-7373249913). In that comment's own terms it covers exactly one read of the locked holdout, for the finalists named in this document, one per
   goal, in a single session, only after this pre-registration is merged and its freeze block is merged in a separate PR,
   with no parameter change afterwards and no second read. The freeze block repeats the link, and a freeze without it is
   invalid. The call is made for the whole range it will read: from the earlier of the two finalists' warm-up
   starts to 2026-12-01 08:00 UTC. Inside that one read it runs **both finalists**, each once, over
   **2025-12-01 08:00 UTC to 2026-12-01 08:00 UTC** (365 days; the eight hours from the boundary to the first daily
   edge are unused), at the frozen commit, with the costs of section 1 and the parameter set fixed in the results PR.
   Funding history and 1-minute bars for the holdout are fetched after the results PR merges and are read only
   through that command. The guard accepts one call per approval id and logs the range it is given
   ([eval-holdout.md](../eval-holdout.md)); its "one variant" wording describes how ids are issued, not a check in the
   code. Here one id covers both finalists because they are read in that one call, so the log shows exactly one look.
   `__tests__/gonogo.preregistration.unit.test.js` shows, on a scratch copy of the eval folder, that the guard accepts
   one `gonogo` call with this id over a range that covers both finalists and refuses a second call with it
   (`APPROVAL_REUSED`). P5's tests must show that its command makes that one call for both runs.
   The guard is a tripwire with a hash-chained log, not access control: the id is public in this document. The new line of `eval/holdout-access.jsonl` is committed with the holdout report.
3. **What is computed**, for each finalist, on its holdout run: the trade log and metrics (R strategies), the
   risk-based metrics, the random-entry baseline (1,000 seeds, master seed 1, R strategies) and, for strategies under
   D, the `perpetual_long` daily series. The holdout result is one of:
   - **Consistent**: every check holds. R strategies: H1 mean R above 0; H2 BTC Sharpe ratio above 0; H3 maximum
     drawdown of the daily equity at most 20%; H4 mean R above the random-entry median (50th percentile, primary
     model); H5 no halt. Strategies without R: H2, H3, H5. Strategies under D also: H6 Sharpe ratio at or above the
     `perpetual_long` Sharpe ratio.
   - **Inconsistent**: at least one check fails.
   - **Too few trades to tell**: an R strategy with fewer than 30 holdout trades (the trade log's "very small sample"
     line). Checked before the others.
   - **Not run**: the finalist has no parameter set (section 3), or its run did not finish.
   For the carry benchmark, H2 and H3 use its judged series (section 4C) in place of the BTC series. The holdout
   checks are point estimates. Twelve months cannot prove an edge; they can only contradict one.
4. **No parameter changes afterwards**, for any candidate, for any reason. The holdout figures cannot change a
   finalist, a parameter set, a criterion or a sentence of section 6.
5. **No second read.** If anything goes wrong during the read (a crash, a data gap, a run that stops), the run is
   reported as it is: a finalist whose run did not finish is "not run", with the error. The holdout is then spent: it
   is not read again under this or any other approval id. Testing again needs data after 2026-12-01, a new boundary
   set by the owner, and a new pre-registration.

## 6. The verdict table

Each finalist gets one OOS result, taken in this order (the first that applies):

| OOS result | When |
|---|---|
| **Incomplete** | The candidate did not finish (cap, engine error, data gap, failed re-run) |
| **Too few** | R strategy: fewer than 100 trades or fewer than 30 weekly blocks (A2, A3). Strategy without R: fewer than 730 daily returns |
| **Not profitable net of costs** | R strategy: OOS mean R at or below 0. Strategy without R: OOS Sharpe ratio at or below 0 (in BTC; for carry, of its judged series) |
| **Below the bar** | Any other criterion of section 4 fails |
| **Passes** | Every criterion of section 4 holds |

The report states, for G1 (subject "The documented strategy") and for G2 (subject "The G2 finalist, `<name>`"), the
sentence of the matching row. `<...>` is filled with the measured figure.

| OOS result | Holdout result | Sentence |
|---|---|---|
| Passes | Consistent | "`<Subject>` passes the bar: out of sample and on the holdout year. This is a reason to start the test-network stage, not to trade real money." |
| Passes | Too few trades to tell | "`<Subject>` is not shown to be profitable: it passed out of sample, but the holdout year had too few trades (`<n>`) to confirm it." |
| Passes | Inconsistent | "`<Subject>` is not shown to be profitable: it passed out of sample and failed the holdout check (`<failed checks>`)." |
| Passes | Not run | "`<Subject>` is not shown to be profitable: it passed out of sample, but its holdout run did not finish (`<reason>`), and the holdout is spent." |
| Too few | any | "`<Subject>` is not shown to be profitable: too few trades to tell (`<n>` out-of-sample trades in `<w>` weeks; the smallest edge this sample can detect is `<e>` R)." |
| Not profitable net of costs | any | "`<Subject>` is not profitable net of costs: out of sample it made `<m>` R per trade (95% interval `<lo>` to `<hi>`), or a Sharpe ratio of `<s>`, after fees, slippage and funding." |
| Below the bar | any | "`<Subject>` is not shown to be profitable: positive net of costs out of sample, but below the bar (`<failed criteria>`)." |
| Incomplete | any | "`<Subject>` was not tested to completion (`<reason>`): no verdict on its profitability." |

In every row other than "Passes", the holdout figures are printed below the sentence as information; they cannot
change it.

Sentences that are added when their condition holds:

| Condition | Sentence |
|---|---|
| G1 passes and the G2 finalist does not | "No G2 candidate passes the bar; the documented strategy is the one strategy found that passes." |
| Neither the G1 nor the G2 finalist passes | "No strategy tested passes the bar: none was found." |
| The best C1 value in BTC among the benchmarks without stops (tsmom, funding carry) is above the best C1 value in BTC among the zone strategies (G1 and every zone variant) | "The `<benchmark>` benchmark beat every zone strategy tested on the shared risk-based measure (Sharpe ratio lower bound `<x>` against `<y>`). Trading it instead of a zone strategy changes the strategy family, which is the owner's decision." |
| The reverse | "The best zone strategy, `<name>`, beat every benchmark on the shared risk-based measure (`<y>` against `<x>`)." |
| A conditional G2 candidate was not merged at the freeze | "`<Variant>` (#`<issue>`) was not tested: it was not merged when the test was frozen." |
| Always | The table of axes left out (section 2) and "The tsmom results over the research period were known before this test; the holdout year was their only unseen test." |

## 7. What the result will and will not mean

- **One instrument family, one venue.** BTC-PERPETUAL on Deribit (ETH-PERPETUAL only inside the portfolio runner, if
  merged). Nothing here says anything about other markets, venues or timeframe sets.
- **A simulated broker with stated biases** ([backtest-simbroker.md](../backtest-simbroker.md), "Known biases"):
  stops trigger on trade price where live stops trigger on mark price; no queue model, partial fill, margin or
  liquidation; a limit fills only when price trades through it; funding is valued at the bar open; fees are the plan's
  assumed rates, not a checked fee schedule.
- **No live fills.** Every figure is a replay. Latency, rejections, outages and the exchange's own behaviour are not
  in it.
- **Engine defects still open at the frozen commit** are part of the result ([testing.md](../testing.md)).
- **Multiple testing is corrected only for what the ledger records.** Runs made outside it are invisible to N.
- **Passing is a reason to go to the test network (T27), not to trade real money.** Real-money trading is the owner's
  decision and needs at least four weeks on the test network first. Failing is a result too: it is reported in the
  same words, with the same prominence.

## 8. Freeze

The coordinator fills the block below in one short follow-up PR, before the first tuning run. That PR changes nothing
in this repository except the lines between the markers, the configs of the conditional candidates it includes
(section 2) and one `/gng-logs/` line in `.gitignore` (section 9). **Any other change to this document, to `backtests/go-no-go/`, or to code, data or configs used by the
runs, after the freeze, invalidates the run.** All go/no-go runs are made at the freeze PR's merge commit; the frozen
commit named below is the master commit that PR branched from, and the results PR shows that the diff between the two
touches only the freeze block, those configs and that `.gitignore` line. Every `gng-` trial must record the run commit with a clean tree (no
`--allow-dirty`).

<!-- freeze:start -->
**FREEZE BLOCK — filled by the freeze PR (T26, issue #71).** Every value below was read on 2026-12-04 from the command
or artifact named beside it.

- Frozen commit (master SHA the freeze PR branches from): `3535ad4ed26c331efa1e044aadb749d32beca27c`
  (`git rev-parse origin/master` when the freeze branch was created, 2026-12-04 04:28 UTC; the merge of PR #268).
- Freeze date (UTC): 2026-12-04
- Final candidate list (G1, the included G2 candidates with their merge PRs, the not-tested ones):
  - G1: `g1-zones-spec.walkforward.json`, 18 parameter sets. Reference only, not a candidate:
    `g1-zones-legacy-reference.walkforward.json`.
  - G2, in the tie-break order of section 2:
    1. Time-series momentum, long-short, #100 (PR #142, merge `81ef24b`): `g2-tsmom-long-short.run.json`. Included.
    2. Time-series momentum, long-only, #100 (PR #142, merge `81ef24b`): `g2-tsmom-long-only.run.json`. Included.
    3. Funding-carry benchmark, #101 (PR #158, merge `54363d7`): `g2-carry.run.json`. Included.
    4. Slow-trend gate, #97 (PR #159, merge `c27cf56`): `g2-v02-slow-trend.walkforward.json`. Included.
    5. Zone-break continuation, #98 (PR #178, merge `f575d46`): `g2-v03-zone-break.walkforward.json`. Included.
    6. Funding-decile filter, #99 (PR #183, merge `06b2f61`): `g2-v04-funding-decile.walkforward.json`. Included.
    7. Exit engineering, structure trail and time stop, #103 (PR #161, merge `61bd80f`):
       `g2-v08a-exit.walkforward.json`. Included.
    8. Portfolio runner, BTC-PERPETUAL and ETH-PERPETUAL, #96 (PR #157, merge `9c96984`):
       `g2-v01c-portfolio.portfolio.json`. Included: it passes the exclusion rule (below).
    9. Cost-aware minimum risk, #180 (PR #210, merge `e874e56`): **excluded, not tested.** PR #210 is merged, but its
       own page (`docs/variant-min-risk-cost.md`, "The values of N", Disclosure) states that whoever chose the values of
       N had seen the one-year breadth run's median stop distances and mean fees in R. That run (2024-12-01 to
       2025-12-01, PR #157) is research-period data, so its values of N were set after research-period results were
       seen. Section 2's exclusion rule applies (its reading is under "How the exclusion rule was checked" below). Its
       18 trials stay in N.
  - Not tested, not G2 candidates (section 2): partial targets (#148), meta-labelling (#102), sizing (#104), zone
    features (#105).
- Conditional candidate configs added (file names under `backtests/go-no-go/`): `g2-v02-slow-trend.walkforward.json`,
  `g2-v03-zone-break.walkforward.json`, `g2-v04-funding-decile.walkforward.json`, `g2-v08a-exit.walkforward.json`,
  `g2-v01c-portfolio.portfolio.json`.
- Prerequisites P1 to P8 and their merge commits (`gh pr view <n> --json mergeCommit`; each is an ancestor of the
  frozen commit, `git merge-base --is-ancestor`):
  - P1 #173, PR #214: `19020218530ca408e053b671cbe48935ac523ab0`
  - P2 #194, PR #205: `33e2fbcffdb16d14c95c0a1c61150e7a78c1c064`
  - P3 #163, PR #208: `3d3962aa893e3b1e661cd85487c2139f256001c2`
  - P4 #195, PR #211: `c07ffec7c7b635561f50dcaa6f1b89b2eaf0e0e1`
  - P5 #196, PR #217: `8b296f05b0ae31f8c97823e55423b632bc9b6587`
  - P6 #235, PR #247: `bd30d8d6610338a61b8724c80d0057727ed775cc`
  - P7 #265, PR #267: `d597ff257261e254aa0b381cea13b190976ac379`
  - P8 #272, PR #276: `08eda7eead4666daac6b99295f422f756b30be1b`
  - Also merged before the freeze, as sections 1 and 4 require: the entry-rule fix #179 (PR #184, `426a942`), the
    leaderboard #86 (PR #181, `824f701`) and the first baseline report #61 (PR #219, `715e210`).
- Data manifest sha256 and funding file sha256 (BTC-PERPETUAL; ETH-PERPETUAL if the portfolio runner is included),
  from `sha256sum` on the files the configs name:
  - BTC-PERPETUAL `data/deribit/BTC-PERPETUAL/1/manifest.json` sha256
    `6a774aa5e10fef198f14ada2a6eaab600fbda919b613a0e36926214fa65937b1`; `data/deribit/BTC-PERPETUAL/funding.csv`
    sha256 `9c54643add2e8e78a65fb78c5da68912eb256be52f7cb195dc6e7479eec088d0`. The data ends before 2025-12-01 00:00
    UTC (last month file `2025-11.csv`; `to_ms` 1764547200000 in `funding.manifest.json`). The same two hashes are in
    the `data` of master's BTC trial records (for example `tr_ad1614900edd1501`).
  - ETH-PERPETUAL `data/deribit/ETH-PERPETUAL/1/manifest.json` sha256
    `eb267d43af8421857c293f10c97f9a33c3f13fdbc5f877dcd5a57af8a40a0f73`; `data/deribit/ETH-PERPETUAL/funding.csv`
    sha256 `2aaff8b03fa6497358d4eb5c31a06f98f38deea8c14c1b662041fd1584a1a665`. Fetched for this freeze on 2026-12-04
    with the repository's fetcher (`scripts/data/fetch-deribit-history.js --instrument ETH-PERPETUAL --to 2025-12-01`),
    because no ETH data was on the freeze host; nothing at or after the holdout boundary was fetched. The same two
    hashes are in master's ETH trial records (for example `tr_baec7d5e16f5933b`). The ETH leg's `instrumentSpec`
    (`data/deribit/ETH-PERPETUAL/instrument.json`) loads tick 0.05, contract size 1, inverse, maker 0.00015, taker
    0.00035; the file also holds its fetch time, so the loaded values, not its sha256, are what a run records.
  - ETH leg start: ETH-PERPETUAL 1-minute data starts 2019-03-14 13:03 UTC (`first_bar_ms` of its manifest). The
    portfolio config spans G1's out-of-sample span (2020-05-01 08:00 to 2025-11-01 08:00 UTC) for both legs, so both
    legs start 2020-05-01 08:00 UTC and the ETH warm-up (93 days, from 2020-01-29 08:00 UTC) is inside the data. The
    later ETH start of the V13 full-range runs, 2019-06-17 (PR #255, issue #204, set from the data before any ETH
    full-range result), applies only to a range starting 2019-05-01 and does not bind here.
- Machine (CPU model, vCPUs, memory, Node version): the freeze host, AMD EPYC 9354P 32-Core Processor, x86-64, 8 vCPUs
  (`nproc`), 31 GiB of memory (`free -g`), Linux, Node v22.23.4. This host is below the machine class `gng-16` of
  section 4 (16 vCPUs, at least 64 GiB); it is recorded as the host the freeze was made on.
- sha256 of every file under `backtests/go-no-go/`, one line each as `` `<file name>` sha256 `<64 hex>` ``; and the
  `Config sha256` that `--folds-only` prints for each walk-forward config:
  - `g1-zones-legacy-reference.walkforward.json` sha256 `b90e8f925666ef9257a6b49c7cc525836598456b2ff487db94e0bacd3b4f7529`
  - `g1-zones-spec.walkforward.json` sha256 `0bd8cd37cdde618d1abc5a7d0308b086c99e38a82b9debf346671b21c30c21b4`
  - `g2-carry.costs2x.run.json` sha256 `b085722a1acf796b5cbb92e0251ae53f17289bfeaf324eb894f236c0ad15b999`
  - `g2-carry.run.json` sha256 `ffd3d0c8455586a8d29f78414c323fdf7a1edc9644676fc5ef86c5440d7a3f07`
  - `g2-tsmom-long-only.costs2x.run.json` sha256 `b024fec07d202308befd0574a4270ec196276fe92d1c4323c38bb14fd7f5beb3`
  - `g2-tsmom-long-only.run.json` sha256 `2fee65d2582b867f8fa27c8cab41c1826abe39c15e55b9a504f339cee112e745`
  - `g2-tsmom-long-short.costs2x.run.json` sha256 `66f81a5575161689288e55ff577611283a9ad5a4ac21b1a29f3b13e9c11bf3e8`
  - `g2-tsmom-long-short.run.json` sha256 `4343c2b25a55eee6de130185d6fcd4deed415c4be15d83d818995702fc4ecc38`
  - `g2-v01c-portfolio.portfolio.json` sha256 `04933acd0a611dcf55b0856c4e343b4aa5eb562cc71dd8df5158429e4810990a`
  - `g2-v02-slow-trend.walkforward.json` sha256 `9d035245e1e9664da35e1dcd5194ff7ad16c3e0f386bc3204cf58effc0d76d6c`
  - `g2-v03-zone-break.walkforward.json` sha256 `324e12d3303fdf75b9cd608eaa958894b257e9cbf54ebd37fdb5125168c99576`
  - `g2-v04-funding-decile.walkforward.json` sha256 `cfe3bb728e8ee6257116980c118b5bf1d0450e3f30ae973853d4a4d1e23ed5e0`
  - `g2-v08a-exit.walkforward.json` sha256 `10ce89bd1ecf9bc6bf10e922fe9bf66aa9c60f65132f1481ec4a9ebf8e3b007f`
  - `Config sha256` (`npm run backtest:walkforward -- backtests/go-no-go/<file> --folds-only`):
    `g1-zones-spec` `12956565a0d2b708ce399fca5ed2c914a2f420495d6a00da784d80bf56580635`,
    `g1-zones-legacy-reference` `0967737a25e5f3c08d8022f6eabeeba3e6374e476f35c0947fafab74b110add2` (both equal the facts
    block), `g2-v02-slow-trend` `6834e14e01f5c867a1d4e71012319c1e9736f8bb1d060b2ef5ae8cd40d465b7f`,
    `g2-v03-zone-break` `f48f8aaea6d24918357e0b73b2da156622ca575230b7ccd5e2c6ea47e361e949`,
    `g2-v04-funding-decile` `54936074575668e8887f6b5b27faa7203afd742cacbce98106ca024e98901516`,
    `g2-v08a-exit` `ea25e33f9defc01473d0c9a4ba80a6c9667778eed01bc9e0369070830a0d8a22`. Each conditional walk-forward has
    22 folds, from 2019-05-01 08:00 UTC to 2025-11-01 08:00 UTC.
- Each included conditional candidate: merge commit, parameter values, ledger family and its trial count, the
  statement "every research-period run of it is in the trial ledger", and whether its PR reported a research-period
  result:
  - Common to rows 4 to 7: every key of `g1-zones-spec.walkforward.json` except `family`, `purpose`,
    `maxCandidates` 1 and one candidate, the G1 c01 set (`scoreMode` `threshold`, `entryMode` `limit`, `exitPlan`
    `plan1`, `stopBufferAtr` 0.1) plus the variant's switch. Its own family `gng-g2-<variant id>` holds 0 trials at
    the frozen commit (no `gng-` trial exists). Counts of the variant's research family are from
    `npm run eval:leaderboard` at the frozen commit (N = 110 distinct configurations, 146 raw records).
  - Row 4, slow-trend gate: merge `c27cf5634a5ef09905ca7f97a8396d10ff3c0402`; `slowTrendGate` `on` (lookbacks 28,
    56, 84 days, fixed in code). Family `gng-g2-v02-slow-trend`, 0 trials; research family `v02-slow-trend`,
    3 distinct, 3 raw. Every research-period run of it is in the trial ledger: four gate-on trials
    (`tr_60e61a5ee86e62f8`, `tr_f49dca58d878a4ce`, `tr_34560fef56a79846`, and `tr_a93f877baeccbb5c` in family
    `diag-192-resting-entry`). Its PR reported a research-period result (2024-12-01 to 2025-12-01; the full range
    in PR #250): its OOS stage is not blind.
  - Row 5, zone-break continuation: merge `f575d46668ee9e528a1db19d77bc62a847217afd`; `zoneTradeMode`
    `break_retest` (`RETEST_WINDOW_BARS` 8, fixed in code). Family `gng-g2-v03-zone-break`, 0 trials; research
    family `v03-zone-break`, 3 distinct, 3 raw. Every research-period run of it is in the trial ledger: five
    break-and-retest trials (`tr_dbe54542459ee38d`, `tr_f1405eb584e8cbd8`, `tr_4e2f135285c616b0`, and the issue #134
    checks `tr_51ab3f5caa2db680`, `tr_13b3dff9fed8781a` in family `zone-baseline`). Its PR reported a research-period
    result (one year; the full range in PR #240): its OOS stage is not blind.
  - Row 6, funding-decile filter: merge `06b2f618a4b1839e4706223d2cf98579e66410ff`; `fundingFilter` `on` (8-hour
    measure, 365-day window, 7,884 minimum measures, longs only, fixed in code). Family `gng-g2-v04-funding-decile`,
    0 trials; research family `v04-funding-decile`, 3 distinct, 3 raw. Every research-period run of it is in the
    trial ledger: three filter-on trials (`tr_1567ce25cdb2f16a`, `tr_ffecc13af09bf947`, `tr_7318a8664b9eee24`). Its
    PR reported a research-period result (one year; the full range in PR #254): its OOS stage is not blind.
  - Row 7, exit engineering: merge `61bd80f0f258061c365a759117c22c29df72c86a`; `trailMode` `structure` and
    `timeStopBars` 96 (both off by default; 96 is the value the PR fixed before any run from a first-passage
    argument, not from a result; `pivotLen` 2 unchanged). Family `gng-g2-v08a-exit`, 0 trials; research family
    `v08-exit-engineering`, 12 distinct, 12 raw. Every research-period run of it is in the trial ledger: three
    trials of this configuration (`tr_f352ac78d2edf096`, `tr_72f4e8cb45d5a088`, `tr_37fa96b7c938ee84`) and six of
    one exit alone. Its PR reported research-period results for three settings (one year; the full range in PR #248)
    and set no parameter from them: section 2 names the configuration with both exits, and 96 was fixed before any
    run. Its OOS stage is not blind.
  - Row 8, portfolio runner: merge `9c9698435ba1340bf8620b325234eb2758191ca0`; two legs, BTC-PERPETUAL and
    ETH-PERPETUAL on the daily preset, each with its own data and funding history and 1 unit of its settlement
    currency, sharing the G1 c01 set, G1's rule switches, `trailMode` `off`, `stopBufferTicks` 2 and G1's `broker`,
    from 2020-05-01 08:00 to 2025-11-01 08:00 UTC (one run over the out-of-sample span, as for the benchmarks: the
    portfolio command has no walk-forward). Family `gng-g2-v01c-portfolio`, 0 trials; research family `v01-breadth`,
    4 distinct, 4 raw. Every research-period run of it is in the trial ledger: the breadth run's four legs
    (`tr_93fd67ab88983277`, `tr_a4c25e76fadb1070`, `tr_76001e718f2759a4`, `tr_dc67a95a75cd2eca`); every later
    portfolio run on master is a V13 run, also in the ledger. Its PR reported a research-period result (2024-12-01
    to 2025-12-01): its OOS stage is not blind.
    Commands (section 9 has no portfolio row, so they are fixed here): attempt 1 is
    `timeout --signal=TERM 4h node --max-old-space-size=12000 scripts/backtest/portfolio.js --config backtests/go-no-go/g2-v01c-portfolio.portfolio.json --out runs --run-id gng-g2-v01c-portfolio-a1 --writer gng-g2-v01c-portfolio > gng-logs/g2-v01c-portfolio-a1.log 2>&1`,
    then `node --max-old-space-size=12000 scripts/backtest/report.js runs/<leg>` for each leg folder,
    `gng-g2-v01c-portfolio-a1-01-BTC-PERPETUAL-daily` and `gng-g2-v01c-portfolio-a1-02-ETH-PERPETUAL-daily`. Cap 4 h
    (section 4, "any other command"). `-a2` (run id `gng-g2-v01c-portfolio-a2`, log `g2-v01c-portfolio-a2.log`) only
    under section 4's re-run rule.
    Scoring: the command keeps independent accounts per leg, in BTC and in ETH, with no conversion and no combined
    equity curve (`docs/backtest-portfolio.md`, "Capital model"), and the scoring commands of P1 to P3
    (`eval:score`, `eval:risk`, `scripts/eval/stitched-score.js`) each take one run folder or one walk-forward, not a
    portfolio. So no command at the frozen commit forms the combined account or scores the pooled trades that section
    2 judges row 8 on, and no rule for forming them is added here: one chosen later would be a choice made after the
    freeze. Under section 4 ("A criterion that cannot be computed counts as not passing"), every criterion of row 8
    counts as not passing, so row 8 cannot pass out of sample. No doubled-cost twin is added for it, for the same
    reason. It is run so that its trials and per-leg results are on record.
  - How the exclusion rule was checked, for rows 4 to 8: no commit after this document merged (`8b6344d`) changed a
    default the configs take. `git log` from each variant's merge to the frozen commit is empty for
    `src/engine/slowtrend.js`, `zonebreak.js` and `fundingfilter.js`; `src/engine/exits.js` (V08a) has three later
    commits (PRs #184, #177, #222), which add the partial target, off by default, and change no V08a value. The
    values of `DEFAULT_PARAMS` are unchanged since `8b6344d` (only comments were added), and the portfolio modules
    have no commit since `8b6344d`. None of the five PRs reports a choice of parameters made from research-period
    results. Reading of that clause: a PR "reports a choice of parameters made from research-period results" when
    the candidate's parameter values were set after research-period results were seen; the parenthetical names the
    forms those results take. A comparison that sets no parameter is not such a choice. Every variant PR ran an on
    and off pair, and row 7's PR ran three exit settings, all with values fixed before any run; section 2 itself
    names row 7's configuration. Row 9 is excluded on its own disclosure, that its values of N were set after the
    breadth run's stop distances and fees in R (research-period results) were seen, not because it compared three
    values.
    The ledger statements rest on three checks: every trial id cited by the variant's page and its merge PR is in
    `eval/trials/`; the run, walk-forward and portfolio commands write a `started` record before reading data and
    have no option to skip the ledger; and every ledger file on the freeze host (1,602 files, worktrees included)
    holds no trial absent from master's ledger. Ledgers on other hosts were not inspected.
- Approval id `ruling-269-2026-12-03`, issue #71 comment URL (expected: https://github.com/gitchrisqueen/trading-app/issues/71#issuecomment-7373249913):
  approval id `ruling-269-2026-12-03`;
  https://github.com/gitchrisqueen/trading-app/issues/71#issuecomment-7373249913 (resolves; posted 2026-12-03 09:09
  UTC from the repository owner's account by the program's coordinating agent session, under the owner's delegation
  of 2026-12-03, as the comment states; the delegation record is private).
- Issue #134 open or closed at the frozen commit (decides the anchored check): **closed** (2026-12-03 23:01 UTC, by
  PR #177, merge `6da8ac0713c8f035faa155efd413116628593def`, an ancestor of the frozen commit). The anchored
  robustness check of section 4 runs.
<!-- freeze:end -->

## 9. Configs and the test that guards them

The configs are in `backtests/go-no-go/`. Their data paths are relative to the repository root, so run the commands
from there. To print a walk-forward's fold table without running anything:

```bash
npm run backtest:walkforward -- backtests/go-no-go/g1-zones-spec.walkforward.json --folds-only
```

It ends with the line `Config sha256: <hash>`. The values at this document's commit are in the facts block below
(`configSha256`), and the unit test recomputes them, so a config that changes without this document changing fails CI.

### The commands

Run every command from the repository root, on the frozen commit, with a clean tree (no `--allow-dirty`). `<name>` is
the config file name without `.walkforward.json` or `.run.json`; `a1` is the first attempt and `a2` the one re-run
section 4 allows. Logs go to `gng-logs/`. The run commands refuse a tree with an untracked file that is not
git-ignored, so the freeze PR adds `/gng-logs/` to `.gitignore` (`/runs/` and `/walkforward/` already are), and the
results PR adds the logs with `git add -f`.

| Config | Command (one line, attempt `a1`) | Cap |
|---|---|---|
| `g1-zones-spec.walkforward.json` | `timeout --signal=TERM 360h node --max-old-space-size=12000 scripts/backtest/walkforward.js backtests/go-no-go/g1-zones-spec.walkforward.json --out walkforward --id gng-g1-zones-spec-a1 --writer gng-g1-zones-spec > gng-logs/g1-zones-spec-a1.log 2>&1` | 360 h |
| `g1-zones-legacy-reference.walkforward.json` and each conditional zone walk-forward | the same with that config, `--id gng-<name>-a1`, `--writer gng-<name>`, log `gng-logs/<name>-a1.log` | 24 h |
| each `.run.json` (tsmom, carry and their twins) | `timeout --signal=TERM 4h node --max-old-space-size=12000 scripts/backtest/run.js --config backtests/go-no-go/<name>.run.json --out runs --run-id gng-<name>-a1 --writer gng-<name> > gng-logs/<name>-a1.log 2>&1`, then `node --max-old-space-size=12000 scripts/backtest/report.js runs/gng-<name>-a1` | 4 h |

Commands owned by the prerequisites. Their flags are fixed by the prerequisite PRs; these ids, writers and logs are
fixed now. A command that writes no trial still takes a `--writer` value, which it records in its output for the
results PR. `<name>` is the candidate's config name, as above; `a2` exists only under the re-run rule of section 4.

| Owner | Command | `--id` (attempt 1, then 2) | `--writer` | Log | Cap |
|---|---|---|---|---|---|
| P1 | Doubled-cost re-run of the G1 walk-forward (A6, C4) | `gng-g1-zones-spec-costs2x-a1`, `-a2` | `gng-g1-zones-spec-costs2x` | `gng-logs/g1-zones-spec-costs2x-a1.log` | 4 h |
| P1 | Doubled-cost re-run of any other zone walk-forward | `gng-<name>-costs2x-a1`, `-a2` | `gng-<name>-costs2x` | `gng-logs/<name>-costs2x-a1.log` | 4 h |
| P1 | Stitched scoring of A1 to A7, with the stitched random entry | `gng-<name>-score-a1`, `-a2` | `gng-<name>-score` | `gng-logs/<name>-score-a1.log` | 4 h |
| P2 | C1 to C4, D1 and, for carry, the judged series | `gng-<name>-risk-a1`, `-a2` | `gng-<name>-risk` | `gng-logs/<name>-risk-a1.log` | 4 h |
| P3, P4 | B1 to B3 for every candidate: `npm run eval:stats -- --runs runs --walkforward walkforward --json` with the P3 and P4 additions, output redirected to `gng-logs/eval-stats-a1.json`, standard error output to `gng-logs/eval-stats-a1.err` (`2> gng-logs/eval-stats-a1.err`) | `gng-eval-stats-a1`, `-a2` | `gng-eval-stats` | `gng-logs/eval-stats-a1.json` | 4 h |
| P5 | The holdout read (section 5), both finalists in one call | `gng-holdout-a1` only; never a second attempt | `gng-holdout` | `gng-logs/holdout-a1.log` | 4 h |

The doubled-cost rows re-run only the selected parameter set of each fold on that fold's test window, with no training run
(section 4, "The doubled-cost run"): at most 22 test runs, which is why their 4 h cap is workable.

Each writer is distinct, so parallel commands never wait on one ledger lock. Do not pass `--quiet` to a walk-forward:
its progress lines and the `RISK LIMIT` lines (section 1) are the record.

### Running and watching the long command

- **Detach it** so it survives the session: `systemd-run --user --unit=gng-<name>-a1 --working-directory=<repo>
  <command>` (wrap the command in `bash -c '...'` for the redirect), or `nohup bash -c '<command>' &`. Record the unit
  name or process id in the run notes.
- **Progress.** The log has one line per window started: `[walkforward] fold k/22 train cNN`, `[walkforward] fold k/22
  test with cNN` or `[walkforward] fold k/22 no selectable candidate: flat`. `walkforward/<id>/progress.json` lists
  each finished window with its run id and trial id and has `status` `running`, `failed` or `done`.
- **Slow or hung.** At the upper estimate one 12-month training window takes about 27 minutes. A command whose log and
  `progress.json` have not changed for **3 hours** is hung: stop it with `kill -TERM <pid>` (the exact process id,
  never a pattern). A hang is treated as an engine failure: the candidate fails with the reason "hung at fold k", and
  it is not re-run. If the process died with no line in the log (out of memory, host lost), that is an outside cause
  and the re-run rule of section 4 applies.
- **Risk-limit lines.** At least every 3 hours, run `grep -nE 'fold [0-9]+/22|RISK LIMIT' gng-logs/<name>-a1.log | tail`, which shows each limit line
  under the fold line it belongs to. A
  `stuck-handler` line means the engine halted on a wall-clock limit: stop the command with `kill -TERM <pid>` and
  follow the re-run rule of section 4. Any other `RISK LIMIT` line is not a reason to stop: it is recorded for the
  halt rule of section 1 (A4, C2) and the table of limit lines in the results PR.
- **Surviving logout.** `systemd-run --user` units stop at logout unless lingering is enabled for the user
  (`loginctl enable-linger <user>`); `nohup` does not need it.
- **No resume.** The walk-forward command has no resume option. After an outside cause the one permitted re-run
  (`-a2`) starts from fold 1, and every trial of `a1` stays in the ledger and counts in N.

`__tests__/gonogo.preregistration.unit.test.js` reads the facts block below and fails if a named config is missing,
does not parse, is refused by the run or walk-forward command's own config checks for any window, exceeds the
candidate cap, reaches into the holdout, disagrees with this section's fold arithmetic (number of folds, first and
last dates) or with the grid of section 2, if a walk-forward's normalised config hash differs from `configSha256`,
if a doubled-cost twin is not exactly double, or if a `gng-` trial exists while the freeze block is unfilled. Once the
freeze block is filled, it also fails if any file under `backtests/go-no-go/` has a sha256 the block does not list.

<!-- gng-facts:start -->
```json
{
  "candidateCap": 32,
  "oosSpan": {"from": "2020-05-01T08:00:00.000Z", "to": "2025-11-01T08:00:00.000Z"},
  "walkforwards": {
    "g1-zones-spec.walkforward.json": {
      "role": "G1 candidate", "family": "gng-g1-zones-spec", "parameterSets": 18, "folds": 22,
      "configSha256": "12956565a0d2b708ce399fca5ed2c914a2f420495d6a00da784d80bf56580635",
      "firstTrainFrom": "2019-05-01T08:00:00.000Z", "firstTestFrom": "2020-05-01T08:00:00.000Z",
      "lastTrainFrom": "2024-08-01T08:00:00.000Z", "lastTestTo": "2025-11-01T08:00:00.000Z"
    },
    "g1-zones-legacy-reference.walkforward.json": {
      "role": "G1 reference only", "family": "gng-g1-zones-legacy-ref", "parameterSets": 1, "folds": 22,
      "configSha256": "0967737a25e5f3c08d8022f6eabeeba3e6374e476f35c0947fafab74b110add2",
      "firstTrainFrom": "2019-05-01T08:00:00.000Z", "firstTestFrom": "2020-05-01T08:00:00.000Z",
      "lastTrainFrom": "2024-08-01T08:00:00.000Z", "lastTestTo": "2025-11-01T08:00:00.000Z"
    }
  },
  "runs": {
    "g2-tsmom-long-short.run.json": {"role": "G2 candidate 1", "family": "gng-g2-tsmom"},
    "g2-tsmom-long-only.run.json": {"role": "G2 candidate 2", "family": "gng-g2-tsmom"},
    "g2-tsmom-long-short.costs2x.run.json": {"role": "doubled costs of G2 candidate 1",
      "family": "gng-g2-tsmom-costs2x", "twinOf": "g2-tsmom-long-short.run.json"},
    "g2-tsmom-long-only.costs2x.run.json": {"role": "doubled costs of G2 candidate 2",
      "family": "gng-g2-tsmom-costs2x", "twinOf": "g2-tsmom-long-only.run.json"},
    "g2-carry.run.json": {"role": "G2 candidate 3", "family": "gng-g2-carry"},
    "g2-carry.costs2x.run.json": {"role": "doubled costs of G2 candidate 3",
      "family": "gng-g2-carry-costs2x", "twinOf": "g2-carry.run.json"}
  },
  "g1Grid": {
    "tier": [
      {"scoreMode": "threshold", "entryMode": "limit"},
      {"scoreMode": "threshold", "entryMode": "confirmation"},
      {"scoreMode": "seiden", "entryMode": "limit"}
    ],
    "exitPlan": ["plan1", "plan2", "zone_target"],
    "stopBufferAtr": [0.1, 0.25]
  },
  "costs": {"makerFee": 0.00015, "takerFee": 0.00035, "slippageTicks": 2},
  "costs2x": {"makerFee": 0.0003, "takerFee": 0.0007, "slippageTicks": 4}
}
```
<!-- gng-facts:end -->

The doubled-cost runs are their own families (`gng-g2-tsmom-costs2x`, `gng-g2-carry-costs2x`), so they never become
columns of a benchmark family's statistics; they are distinct configurations, so they still count in N.
