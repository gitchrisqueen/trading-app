# Walk-forward testing

Several strategy parameters are research guesses (minimum score, strength thresholds, pivot length, exit plan). A
parameter set chosen because it did best on some history says nothing about the future on that same history. Walk-forward
testing fixes the order of events: choose parameters on a **training window**, apply them unchanged to the next,
unseen **test window**, roll forward, and judge the strategy only on the stitched test windows. This is the validation
step of [the strategy alignment plan](plans/strategy-alignment-plan.md) (sections 6 and 8): anchored folds of 12 months
of training and 3 months of testing, with the last 12 months of data locked away for the one go/no-go run
([eval-holdout.md](eval-holdout.md)).

Backtest only: nothing here places an order or talks to an exchange. The engine, the simulated broker, the metric
definitions and the strategy are unchanged. The method is in `src/backtest/walkforward.js`; the command that connects it
to the backtest is `scripts/backtest/walkforward.js`.

```bash
npm run backtest:walkforward -- my-walkforward.json --folds-only     # print the fold table, run nothing
npm run backtest:walkforward -- my-walkforward.json                  # run; writes walkforward/<id>/
npm run backtest:walkforward -- my-walkforward.json --id wf-try-2 --out walkforward --writer my-writer --quiet
```

The command prints the fold table first. `--folds-only` stops there: no data is read and no trial is written, so the
folds can be reviewed before anything runs. `--allow-dirty` and `--writer` are passed to the trial ledger as for
`npm run backtest` ([eval-trials.md](eval-trials.md)).

## The config

```json
{
  "family": "v02-slow-trend",
  "purpose": "walk-forward of the slow-trend gate, exit plan grid",
  "base": {
    "data": {"manifest": "data/deribit/BTC-PERPETUAL/1/manifest.json"},
    "timeframes": "daily",
    "broker": {"fillRule": "trade_through", "slippageTicks": 2, "makerFee": 0.00015, "takerFee": 0.00035}
  },
  "from": "2019-01-01",
  "mode": "anchored", "trainMonths": 12, "testMonths": 3,
  "grid": {"exitPlan": ["plan1", "plan2"], "stopBufferTicks": [1, 2, 3]}
}
```

| Key | Default | Meaning |
|---|---|---|
| `family` | required | The trial-ledger family of every run ([eval-trials.md](eval-trials.md), "Families") |
| `purpose` | empty | Free text, at most 200 characters, added to the purpose of every run |
| `base` | required | A backtest run config ([backtest.md](backtest.md)) without `from`, `to`, `family` or `purpose`: the data, the timeframes, the broker, the rule switches. Everything every candidate shares |
| `from` | required | The first day of a month (`YYYY-MM-01`). The first fold's training window starts at that month's first daily bar |
| `to` | the holdout start | The research end, a UTC date. The last fold ends at or before it. Never later than the holdout start: a later value is refused (below) |
| `mode` | `anchored` | `anchored` (the training window starts at `from` and grows) or `rolling` (it keeps `trainMonths` and slides) |
| `trainMonths`, `testMonths` | 12, 3 | Whole calendar months. The step between folds is `testMonths` |
| `candidates` or `grid` | one required | A list of overrides or a grid of values for the tunable keys below |
| `maxCandidates` | 32 | May be lowered, never raised. A list or a grid above the limit is refused before anything runs |
| `selection` | `profit_score` | The selection rule (below): `profit_score` or `expectancy_r` |
| `minTrainTrades`, `minTrainExpectancyR` | 30, 0 | The floors a candidate must meet on the training window to be selectable: at least `minTrainTrades` trades, and a selection score above `minTrainExpectancyR` (in R, whichever rule is used) |

Unknown keys are refused. The normalised config is hashed (sha256 of its JSON) and the hash is in `report.md`,
`metrics.json` and the purpose of every run.

### Candidate keys

A grid takes the Cartesian product of its values, with keys sorted and values taken in the order written. Both
candidate lists and grids accept only these overrides:

- Zones rules and filters: `contextRules`, `zoneDetection`, `freshnessRules`, `scoringRules`, `scoreMode`,
  `slowTrendGate`, `fundingFilter`, `minRiskCostMultiple`, `metaLabel`, `zoneTradeMode`, `timeframes`. The four entry
  filters only keep brackets out of the queue. `fundingFilter` reads the funding series that `base` sets, and
  `minRiskCostMultiple` reads the fees and slippage that `base` sets (the run command passes the same resolved costs the
  simulated broker uses); neither can change them. `metaLabel` learns only from the zone trades of its own run, so in a
  fold's test window it starts with none and takes every trade until 70 wins and 70 losses have closed.
- Entry and exit parameters: `entryMode`, `exitRules`, `exitPlan`, `trailMode`, `stopBufferTicks`, `stopBufferAtr`,
  `timeStopBars`, `partialTarget`.
- The `ota` score mode's parameters: `otaLimitMinScore`, `otaConfirmMinScore`, `otaTimeMaxBars`, `otaProfitFullR`,
  `otaProfitPartR`, `otaStackGapFraction`. A candidate sets them only together with `scoreMode: 'ota'` (in the candidate
  or in `base`); a candidate that sets one on any other score mode is refused when the config loads, before any fold
  runs (issue #458).
- A `base` with `cmeFutures` (a CME futures root, [futures-run.md](futures-run.md)) needs no `data`; its folds start at
  00:00 UTC on the first of a month (venue `cme`), its `to` may not pass 2025-12-01 (the futures holdout), and
  `metrics.json` adds `futures`: the root, the instrument and the dataset manifest sha256 every window read.

The walk-forward sets `from`, `to`, `family` and `purpose` for each run. The shared `base` sets the market and data
(`data`, `datedFutures`, `cmeFutures`, `instrument`, `instrumentSpec`, `venue`, `marketSetup`), costs and funding (`broker`, `fundingHistory`), and
account (`startingEquityBTC`, `startingEquity`, `sizingMode`, `riskSizing`). Sizing changes position size, account risk
and fee drag in R. The `legacy` sizing mode exists for A/B comparisons and has known defects.

Order type choices in `entryMode` and `exitPlan` can vary because `base` fixes the cost model per order type, including
maker and taker fees and slippage. The pre-registered grid varies `entryMode`.

A candidate can still win partly on order type: the simulator has no queue model, so maker fills are optimistic, and the
doubled-cost run scales maker and taker fees together. Read a selected set whose order-type mix differs from the others
against that limit.

**Adding a run-config key.** Add it to `RUN_CONFIG_KEYS` in `scripts/backtest/run.js`, then classify it in
`src/backtest/walkforward.js`: `TUNABLE_KEYS` for a zones rule, filter, entry or exit parameter, `FIXED_KEYS` (with its
reason) for anything that changes the market, the data, the costs, the funding, the account, the sizing or the strategy
hypothesis. Update the list above and add the key to the allow or refuse table in
`__tests__/backtest.walkforward.unit.test.js`. The tests "every accepted run config key is classified" and "every
classified key is accepted by the run command" fail until the lists agree with the run command. Only top-level keys are
classified; a tunable key's own value (for example a `timeframes` object) is validated by the run command.

The base's `strategy` applies to every candidate, and the benchmark blocks `tsmom` and `carry` are fixed in `base`.
The `tsmom` block also sets account risk through `maxLeverage` and `targetVol`. The selection score uses R multiples,
which the benchmarks lack. The pre-registered walk-forward configs keep strategy fixed, and the G2 benchmarks use
fixed-parameter `.run.json` configs without a grid. [Go/no-go pre-registration](go-no-go/preregistration.md)

## The fold table rule

- Edges are the first of a calendar month at the venue's daily-bar boundary, in UTC. On Deribit a daily bar opens at
  08:00 UTC (`VENUES.deribit.barOffsetsMinutes`), so every edge is `YYYY-MM-01T08:00Z` and a daily bar is never cut
  between training and testing. Months have their real lengths (a fold of 3 test months is 90 to 92 days).
- Fold *k* (from 0): the test window is months `[from + trainMonths + k * testMonths, + testMonths)`. The training window
  ends where the test window starts and begins at `from` (anchored) or `trainMonths` earlier (rolling). Training and
  test never overlap and have no gap. Consecutive test windows touch and never overlap.
- A fold exists only if its test window ends at or before the research end. The research end is never later than the
  holdout start, so **no fold, in training or in testing, reads a bar at or after the holdout boundary**. Because the
  edges sit at 08:00, a test window that should end on `2025-06-01` needs `to` of `2025-06-02` or later: its end is
  `2025-06-01T08:00Z`.
- A research end inside the holdout is refused. The config check calls the holdout guard
  (`assertRangeAllowed`, purpose `research`) on the whole research range, so the refusal is the guard's own
  `HoldoutError` (`HOLDOUT_LOCKED`); the code does not clamp the range or retry a shorter one. Every window run then
  loads its own data through the same guard (`docs/backtest.md`, "Holdout"). There is no go/no-go purpose and no
  approval id anywhere in this code, so nothing here can read the holdout.
- A config with no fold (a research period shorter than `trainMonths + testMonths`) is refused.

## The selection rule

For each fold, every candidate is run on the training window. The candidate to apply is chosen from those training
results only, by `selectCandidate`, on a **selection score** that `scoreTrades` computes (one function, so the rule can
be replaced):

- `profit_score` (the default): the profit score of [eval-profit.md](eval-profit.md), `measure` in
  `src/backtest/score.js` at its default settings: the lower bound of the 95% weekly block bootstrap of the mean R of the
  training trades, never above the mean. It is not defined (null) when the trades fall in fewer than two weekly blocks.
  The profit score's floors (a doubled-cost run, the random-entry baseline, 30 weekly blocks, drawdown and year
  concentration) need extra runs per candidate and are not applied here: they apply to the stitched out-of-sample
  result, when it is scored as the go/no-go evidence. Here the floors below stand in for them.
- `expectancy_r`: the mean R of the training trades.

1. A candidate is **selectable** only if its training window has at least `minTrainTrades` trades with an R multiple and
   an exit time, and a selection score above `minTrainExpectancyR` (an undefined score fails). A candidate that fails a
   floor is never selected, however good its other figures look.
2. The highest selection score in training wins.
3. A tie goes to the candidate with more training trades, then to the one listed first. The result does not depend on
   anything but the training figures and the config order.
4. If nothing is selectable, the fold records **no trade**: no test run is made, and the test window is scored as flat
   (zero trades), not skipped. The stitched metrics' window still spans that fold, and `report.md` says how many folds
   were flat.

The selected candidate's overrides are then used, unchanged, for one run on the test window. Nothing from the test run
goes back into selection.

## What counts as a trial

Every window run is one call of the backtest command's own code (`runFromConfig`), so it is a trial in the ledger
([eval-trials.md](eval-trials.md)) and is written before any bar is read, with the walk-forward's family:

- each candidate on each training window: `folds x candidates` trials;
- the selected candidate on each test window: one trial per fold that traded.

Mixed strategies would pool distinct hypotheses into one trial count and one family. Use a separate family for
each strategy hypothesis. [Trial ledger family rules](eval-trials.md#families)

A fold that is flat adds no test trial. The purpose of every run reads
`walk-forward <id> config <hash12>: <F> folds x <C> candidates; fold <k>/<F> <train|test>, candidate <cNN>`, so the
later statistics can count the trials of one walk-forward, and tell training runs from test runs, from the ledger alone.
How `npm run eval:stats` reads them (the counts, the stitched series and each statistic) is in
[eval-stats.md](eval-stats.md), "Walk-forward trials". How a walk-forward is scored and promoted on the
leaderboard: [eval-leaderboard.md](eval-leaderboard.md).
`metrics.json` repeats the count (`counts`, `trial_count_note`). The runs are serial: the ledger takes a per-writer
lock for each run, so parallel candidates would only queue. Commit `eval/trials/<writer>.jsonl` with the PR that reports
a walk-forward result.

Before any trial is written, the command checks that every candidate gives a valid run config for every window and
that the data starts early enough for each candidate's first training window (its warm-up), so a config the run
command would refuse does not leave `failed` trials behind. It cannot see a problem that only shows during a replay
(a gap in the data, an engine error): see "If a run stops partway".

`--writer` names the ledger file `eval/trials/<writer>.jsonl`; without it the writer is the current branch name, as for
`npm run backtest`.

## If a run stops partway

A failure in window *N* of *M* (a data gap, a dirty working tree refused by the ledger, an engine error, a kill) stops
the command with a non-zero exit. The message names the fold, the role (train or test), the candidate and the run
folder, for example `fold 2 train, candidate c01 (run folder walkforward/<id>/runs/f02-train-c01): ...`.

- On disk: `walkforward/<id>/config.json`, `runs/<run id>/` for every window that ran, and `progress.json`, which lists
  each finished window with its run id and trial id, the window that failed, and a `status` of `running`, `failed` or
  `done`. `folds.json`, `trades.csv`, `equity.csv`, `metrics.json` and `report.md` are written only when every window
  has run, so a partial run has no result files to mistake for a result. (A kill leaves `status: running`: the last
  window listed is the last one that finished.)
- A futures walk-forward stops with `DATA_CHANGED` at the first window that reads a different dataset manifest from the
  windows before it (the data was fetched or converted again during the run). The message names the fold, role and
  candidate; `progress.json` says `failed` and no result file is written ([futures-run.md](futures-run.md)).
- A futures window also stops with `OFF_GRID` when the broker refused an order price off the root's tick grid
  ([futures-run.md](futures-run.md), "Tick grid"; triage under "If a cell stops partway").
- In the ledger: every trial written stays, and counts. A window that was started and did not finish is an abandoned
  or `failed` trial (`npm run eval:trials`).
- There is no resume. A rerun with the same `--id` is refused because the folder exists; a rerun with a new `--id` runs
  every window again and writes new trials, so it raises the number of tries for the family. Fix the cause first, and
  check `--folds-only` and the data range before running again.

## The warm-up and state decision

Each window is a fresh run of the engine through the backtest command (`docs/backtest.md`, "Warm-up"). Three rules
follow, and a test window sees only what was known at its start:

- **Warm-up comes from before the window.** The run loads 1-minute bars from `warmupStart` (93 days before the window for
  the daily preset, moved back to the start of the timeframe bar) up to the window's end and no further. For a test
  window the warm-up bars are training-period bars. That is allowed: they were all known at the test window's start.
- **Nothing after the window's end is loaded**, for training or for testing. A training run cannot see test data, and a
  test run cannot see the bars after its own end. This is stronger than only forbidding lookahead inside the replay.
- **No state is carried between windows.** The engine, its zone history (zones, touch counts, visits), its queued
  brackets, its open positions and the account all start fresh in every window; the account starts at
  `startingEquityBTC`. The test run does not continue from the end of the training run: that run used the other
  candidates' parameters as well as the chosen one, and a continuing engine would have to be replayed through the
  training window with the *selected* parameters, which the harness knows only after the fact. Zones older than the
  warm-up window are therefore not visible at the start of a window, in training and in testing alike, which is how a
  restarted engine would begin.
- **Positions never cross a fold boundary in the result.** A trade still open when a window ends is marked to market at
  the last replayed close with a pretend taker exit fee, flagged `open_at_end`, and counted with exit reason
  `end_of_run`, as the trade log already does ([backtest-metrics.md](backtest-metrics.md)). The report counts them.

The cost of the fresh start is that the first days of every window trade on a history of at most the warm-up length. That
is the same for every candidate, and for training and testing.

Each window's trade log is checked against its window: a trade that enters before the window, or at or after its end, or
exits after it, stops the run (`OUTSIDE_WINDOW`).

## Stitching and the output

`walkforward/<id>/` (git-ignored; the id is `wf-<first 12 hex of the config hash>` unless `--id` is given, and an
existing folder is refused):

| File | Contents |
|---|---|
| `config.json` | The normalised config that was hashed |
| `folds.json` | Per fold: the windows, every candidate's training trades and mean R (and why one was not selectable), the selected candidate and its overrides, the training and test figures, run ids and trial ids |
| `trades.csv` | The stitched out-of-sample trade log: the test windows' trades in fold order, with the trade log's columns, then `fold`, `candidate_id` (the parameter set that made the trade) and `run_trade_id` (its id inside its run). `trade_id` is renumbered over the whole log |
| `equity.csv` | The cumulative R of the stitched trades by exit time. It adds R multiples; it is not a compounded balance, because each window starts from a fresh account |
| `metrics.json` | The stitched metrics (`out_of_sample`, from `computeMetrics`, unchanged), the trial counts, the training-versus-test figures and the warnings |
| `report.md` | The same, readable: the config hash, the "Read this first" warnings, the stitched figures with their sample sizes, one row per fold, and the decay |
| `runs/<run id>/` | The run folder of every window (`docs/backtest.md`, "Output") |

The standard metrics are computed on the stitched log with the replay window set to the span of the test windows, so
exposure and trades per month include flat folds. The bootstrap interval in `report.md` treats the stitched trades as
one process: it does not account for the choice among candidates in each fold, and the report says so beside it.

## Reading training versus test

`report.md` gives, for the folds that traded, the trade-weighted mean R of the selected candidate in training and in
testing, and the gap. Read it this way:

- The training figure is the **best of C candidates** on data the selection could look at, so it is optimistic by
  construction, even with no skill at all. Some gap is expected.
- A test figure near the training figure, with enough trades behind both, is what a robust parameter would show.
- A test figure far below it (the gap close to the training figure itself) means the selection mostly found noise.
- A gap that is large in one fold and small in the others is a regime effect or luck: look at the per-fold table before
  the pooled number, and at the trade count of each side. A fold with fewer than 10 test trades is called thin in the
  report; its test figure says little.
- Test figures above training ones, on a handful of trades, are luck. Do not tune on that.
- `folds.json` has every candidate's training figures. If the selected candidate beat the others by little, the choice
  was close to arbitrary and its test result is close to a draw from the candidates.

## The doubled-cost run

The profit score's doubled-cost floor needs the same walk-forward at doubled costs (`docs/eval-profit.md`). For a
walk-forward that is not a second walk-forward: selection must not be redone at doubled costs, because a candidate
chosen at the harsher costs would be a second selection from the same data. So the doubled-cost command
`scripts/backtest/walkforward-costs2x.js` re-runs only the parameter set each fold's test run used, on that fold's test
window, with the maker fee, the taker fee and the slippage ticks doubled (the fees written out first, so the doubled
config states the numbers it ran with) and funding left alone: funding comes from the funding history series, which the
run config cannot scale. There is no training run. A flat fold has no test run and so no doubled-cost run. Each doubled
run is one run of the run command's own code, a ledger trial of the family `<walk-forward family>-costs2x` with a purpose
that names the walk-forward, the fold and the candidate (it is not a walk-forward purpose, so it is never a window of one).

```bash
node scripts/backtest/walkforward-costs2x.js walkforward/<id> --id <name> --writer <name>
```

**A futures walk-forward** (`base` with `cmeFutures`, [futures-run.md](futures-run.md)) is doubled the same way, with
the costs its config states: `cmeFutures.feePerSideUsd` (USD per contract per side) and `broker.slippageTicks` are
doubled, and nothing else changes (the pre-registration, section 5: ES and NQ 2.30 and 2 ticks become 4.60 and 4 ticks,
GC 2.55 and 2 ticks become 5.10 and 4 ticks). A futures run has no rate fee and no funding. The command's check before
any trial is the trial settings, a free run folder and the dataset manifests of the range (a range at the futures
holdout is refused); the replay repeats the calendar and data checks. The score's check that a doubled run is exactly
that compares `feePerSideUsd` and `slippageTicks` instead of the rate fees.

It reads the finished walk-forward folder, the trial ledger and the test run manifests. It writes
`<walk-forward folder>/costs2x/<costs2x id>/` with `runs/<test run id>-costs2x/` and `progress.json`. When every fold
finishes, it writes `costs2x.json` beside them. A failed run stops the command before it writes `costs2x.json`.

**A walk-forward whose every fold was flat** (issue #598). The pre-registration says a fold with nothing selectable "is
**flat**: no test run, zero trades and zero return over its 3 months, kept in the stitched result (never skipped)"
(go/no-go section 3) and, for this run, "a flat fold stays flat" (section 4). So when every fold of a complete
walk-forward is flat, the command makes no run and writes no trial, and writes a `costs2x.json` with every fold flat,
`"all_flat": true` and no fee or slippage (below), built from the walk-forward's own records only (its `folds.json` and
the ledger's test windows). `progress.json` has status `done` and no windows, and `runs/` is empty. It still refuses
everything it refused before: a walk-forward the ledger does not show as complete (a training window failed or is
missing), a folder whose `progress.json` is not `done`, and a `folds.json` that does not match the ledger. Until this
change it refused an all-flat walk-forward ("has no test run: every fold was flat, nothing to re-run").

**If it stops partway.** What is left: `progress.json` (status `failed`, the folds done and the one that failed), the run
folders of the folds done, and their finished trials in the ledger; there is no `costs2x.json`. The ledger is append
only, so nothing is rolled back, and the output folder blocks its own `--id`. If no doubled-cost trial finished before
the failure, `trash` the folder or take a new `--id`. If any fold's trial finished, a plain new `--id` is refused (below):
the only route is the one permitted `-a2` re-run. The command refuses to run a walk-forward that already has a finished doubled-cost trial in the ledger (at most one
finished run per fold), unless its `--id` ends in `-a2`: the pre-registration's one permitted re-run, which starts from
fold 1 and is allowed only for a cause outside the strategy and the code, after the coordinator's comment on issue #71
that section 4 requires (the coordinator decides; the command cannot check the comment). After an `-a2` re-run the walk-forward holds two
`costs2x/<id>/costs2x.json` files, and the reader refuses to choose: pass `--costs2x <folder>` to name the one to use.
Both attempts' trials count in N,
and the card names the doubled trial of each fold it uses. Failed and abandoned
doubled-cost trials do not block a re-run and, like every trial, count in N. A walk-forward whose doubled-cost run
cannot be completed has no A6 and fails it ("incomplete"); it is not scored on the folds that finished. The command is
safe to remove: reverting its code changes nothing in the ledger, and no service runs it.

### The doubled-cost output file

The stitched score, walk-forward score card and risk-based bar read
`<walk-forward folder>/costs2x/<costs2x id>/costs2x.json`. The file lists one entry per fold in fold order.

```json
{
  "kind": "walkforward-costs2x", "version": 1, "id": "<--id>", "writer": "<--writer>", "status": "done",
  "walkforward": {"id": "<walk-forward id>", "config_sha256": "<metrics.json config_sha256>",
                  "folds_sha256": "<sha256 of the bytes of folds.json>"},
  "costs": {"makerFee": 0.0003, "takerFee": 0.0007, "slippageTicks": 4, "funding_doubled": false},
  "folds": [
    {"fold": 1, "test_from": "<ISO>", "test_to": "<ISO>", "flat": false, "selected": "c03",
     "source_run_id": "f01-test-c03", "run_id": "f01-test-c03-costs2x", "trial_id": "tr_...",
     "ledger_sha256": "<64 hex>"},
    {"fold": 2, "test_from": "<ISO>", "test_to": "<ISO>", "flat": true, "selected": null,
     "source_run_id": null, "run_id": null, "trial_id": null, "ledger_sha256": null}
  ]
}
```

For a futures walk-forward `costs` is `{"feePerSideUsd": 4.6, "slippageTicks": 4, "funding_doubled": false}`.

For a walk-forward whose every fold was flat the file has `"all_flat": true` after `walkforward`, `costs` is
`{"funding_doubled": false}` (no run was made, so no fee or slippage was applied), and every fold is flat with null run
fields. Only such a file has `all_flat`. A reader refuses an `all_flat` value other than `true`, an `all_flat` file
that lists a fold that traded, and one that names a fee or slippage. The stitched score reads it as zero trades: A1 to
A7 are not passing on their floors, not an input error.

Each doubled run lives in `runs/<run_id>/` beside the file. Its manifest records `trial_id` and `ledger_sha256`.
A flat fold adds a zero return for each daily point of `test_from` to `test_to` in the risk-based series.

## What walk-forward does not protect against

- **Too few trades per fold.** A daily-preset test window of three months may hold only a handful of trades. The
  per-fold figures are then noise and the stitched figure carries the evidence; the plan's floor is 100 out-of-sample
  trades (section 6) and `report.md` warns below it. Selection on a few training trades is also noise: raise
  `minTrainTrades`.
- **Regimes absent from the research period.** Walk-forward tests the rule of choosing parameters on the past against the
  next three months of the same history. It cannot test a regime the history does not hold.
- **Repeated redesign of the grid after seeing out-of-sample results.** Every look at a stitched result and every change
  of grid, folds or selection that follows is a new try at the same data. The ledger records each run and cannot prevent
  the redesign; the deflated Sharpe ratio and the probability of backtest overfitting, which count those tries, are the
  later correction ([eval-trials.md](eval-trials.md)). Keep one family per hypothesis, and do not widen the grid because
  the result disappointed.
- **Training windows that overlap in anchored mode.** Fold 2's training window contains fold 1's, so the selections are
  not independent samples, and the test windows are the only independent part.
- **The test windows are not fully independent of each other either**: they are adjacent, so a slow trend that spans two
  of them counts in both.
- **The holdout.** Walk-forward uses only research data. It does not replace the single go/no-go run on the holdout.
- **The simulator's own limits**: no queue model, trade-price stops, no funding unless configured, and the engine's open
  defects ([backtest.md](backtest.md), "Known limits"). They apply to every window.
- **The selection score ignores drawdown, year concentration and costs beyond the trade-count floor.** The default
  profit score is a lower bound on the mean R, so a spread-out edge ranks above one from a few large wins, but a candidate
  that needs a 40% drawdown can still win a training window. `expectancy_r` ignores even the spread.

## A demonstration on real data (tooling only)

**This shows that the command works end to end and how long it takes. It is not evidence about the strategy.** The
grid has two candidates, the windows are two to four months, the selection floor was set to accept a negative training
expectancy (`minTrainExpectancyR: -100`) only so that every fold would run a test window, and the engine still has the
open defects listed in [backtest.md](backtest.md) ("Known limits"). Its trials are in the ledger under the family
`wf-tooling-demo`.

Config: BTC-PERPETUAL 1-minute Deribit bars, daily preset, anchored, `from` 2025-01-01, `to` 2025-06-02, 2 months of
training, 1 of testing, `minTrainTrades` 1, candidates `exitPlan: plan1` and `plan2`, taker fee 0.035%, 2 ticks of
slippage, no funding. That gives 3 folds (test windows March, April and May 2025) and 9 runs.

The config is `docs/examples/walkforward-tooling-demo.json`. Its normalised config hash is
`75477052579497dbcee86078c4acfb39b078b8642ffcffc965e5e2fb07ff7a34`, and the nine runs of this demonstration carry
`config 754770525794` in their ledger purposes. Run `npm run backtest:walkforward -- docs/examples/walkforward-tooling-demo.json
--folds-only` to print its fold table and its config hash (the command prints `Config sha256:` after the table). The data path in it is relative: put the fetched bars under `data/deribit/BTC-PERPETUAL/1/`
(`docs/data.md`) first.

Measured on 2026-12-03 on one machine, not reproduced by CI. The per-run figures are the replay seconds in each run's
`manifest.json` `timing` (run folders are git-ignored, so they are not in the PR); the ledger's `wall_seconds` are
larger because they include loading and the report:

| Item | Measured |
|---|---|
| Whole command, 3 folds, 9 runs | 143 s (05:05:51 to 05:08:14 UTC, from the shell's clock) |
| Per run (the manifest's `timing`, replay only) | 1.0 to 1.6 s for a one-month test window (about 29,000 to 45,000 bars per second); 3.7 s (2 months), 14 to 15 s (3 months) and 43 to 44 s (4 months) for training windows |
| Stitched out-of-sample trades | 115 (37, 29 and 49 by fold) |

To size a grid before running it: the number of runs is `folds x candidates + folds` at most, and an anchored training
window grows with each fold, so the cost is dominated by the last folds. Time one run of the longest training window (T);
the whole command then costs at most about `folds x candidates x T`, plus the test runs.

The replay slows as a window grows (about 23,000 bars per second at 2 months down to about 4,000 at 4 months), the
effect issue #134 describes. An anchored 12-month training window run for every candidate will therefore cost far more
than these numbers scale to: time a single 12-month run before choosing a grid size.

The first attempt of the day (4 trials of fold 1 and 2, before a documentation edit made the working tree dirty and the
command refused the next trial) is in the ledger too: it ran with the floor at its default of 0, no candidate was
selectable, and it is counted as the 4 trials it was.
