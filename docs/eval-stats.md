# Overfitting statistics: deflated Sharpe ratio, PBO and the SPA test

Agents will run many variants and parameter sets on the same history and keep the best. The best of many tries looks good by luck alone. The profit score ([eval-profit.md](eval-profit.md)) does not correct for that, and the trial ledger ([eval-trials.md](eval-trials.md)) only counts the tries. These three statistics are the correction. They are the overfitting controls of section 8 of [the strategy alignment plan](plans/strategy-alignment-plan.md):

| Statistic | Threshold | The question it answers |
|---|---|---|
| Deflated Sharpe ratio (DSR) | at least 0.95 | Is the best Sharpe ratio above what the best of N tries would show by luck, given the sample length, skew and fat tails? |
| Probability of backtest overfitting (PBO) | at most 0.25 | When a family's parameter sets are chosen on one half of the history, how often does the chosen one end up below the median on the other half? |
| Hansen's SPA test | p at most 0.05 | Does any of the family's parameter sets beat random entry, allowing for having searched over all of them? |

Code: `src/backtest/overfitting.js` (pure functions, no clock, no `Math.random()`). Command: `npm run eval:stats`. Tests: `__tests__/eval.overfitting.unit.test.js`, `__tests__/eval.stats.run.unit.test.js`. Backtest evaluation only: nothing here places an order or talks to an exchange, and nothing reads the holdout.

## The time basis: net R per week

The R-based statistics use `weekly_r`, the net R of trades that exited in each calendar week. Weeks start
Monday at 00:00 UTC, beginning with the run's `from` week. Weekly Sharpe ratios allow comparison across
trials that trade at different rates.

- **Empty weeks are zero R and stay in the series.** A week with no trade is a week in which the strategy earned nothing, and it is part of its return path. Dropping those weeks would raise the Sharpe ratio of a strategy that trades rarely (its mean per active week is higher, its spread rises less) and make sparse and busy trials incomparable. Keeping them is the conservative reading: for a strategy active in a share f of weeks the Sharpe ratio falls by roughly the square root of f, and the extra zeros raise the kurtosis, which lowers the DSR further.
- **Nothing is annualised inside a formula.** Sharpe ratio, its variance across trials, skewness, kurtosis and T are all per week. The output shows an annualised Sharpe ratio (times the square root of 52) only to be read. Mixing an annualised variance with a weekly Sharpe ratio inflates the expected maximum by the square root of 52; a test pins this.
- **Moments.** Sharpe ratio = mean / sample standard deviation (n - 1). Skewness and kurtosis are population moments, and kurtosis is **raw, not excess** (3 for a normal series), as the ledger stores per trade. The DSR formula takes raw kurtosis. Raw kurtosis can never be below 1 + skew², so a smaller value is refused (`KURTOSIS_NOT_RAW`): that is almost always an excess kurtosis passed by mistake.

## Deflated Sharpe ratio

Bailey and Lopez de Prado, "The deflated Sharpe ratio: correcting for selection bias, backtest overfitting and non-normality", Journal of Portfolio Management 40(5), 2014. The probabilistic Sharpe ratio is from Bailey and Lopez de Prado, "The Sharpe ratio efficient frontier", Journal of Risk 15(2), 2012.

```
SR0 = sqrt(V) [ (1 - g) Phi^-1(1 - 1/N) + g Phi^-1(1 - 1/(N e)) ]          g = 0.5772... (Euler-Mascheroni)
DSR = Phi( (SR - SR0) sqrt(T - 1) / sqrt(1 - skew SR + (kurtosis - 1)/4 SR^2) )
```

- **SR, T, skew, kurtosis** come from the candidate's weekly series. For a plain family, take the earliest
  usable record of each distinct configuration (the same record PBO and SPA use as that configuration's column),
  then pick the one with the highest weekly Sharpe ratio. A later run of a configuration never supplies the
  candidate. For a walk-forward, use its stitched out-of-sample series. `deflatedSharpe` can also score a
  supplied candidate series.
- **N** starts at `distinct_configurations` across the merged ledger. B1 floors N at the candidate's
  parameter-set count (C for a walk-forward).
  The base key uses family, strategy (default `zones`), and `param_hash`. A plain run adds the started
  record's `from` and `to`. A walk-forward window adds its fold layout instead: the config hash and fold
  count its purpose carries. The config hash covers train and test months, mode, range, candidates and
  selection, so a change to any of them is another layout. Two layouts of one parameter set and revision
  count twice. The train and test windows of one layout share a key for the same code revision (commit
  and dirty diff).

  For plain runs with the same key, a finished ledger repeat can retain its configuration when its config,
  commit, dirty diff and data manifest match. Other later runs collapse only on proof of equivalence
  to the earliest record in merged start order. Both records must have finished and have matching
  result hashes. Use `r_sha256` when both have nonempty trade R. Otherwise (a strategy without R) use
  `ledger_sha256`, and only when both runs recorded fills (`summary.fills` above zero): the hash of an
  empty ledger is the same on every commit, so two zero-trade runs on different commits count twice.
  Walk-forward windows on a new revision also need matching results to collapse across revisions.
  A failed or abandoned run counts as its own configuration, whether it repeats a finished run's config
  and code, runs on a later commit or is a walk-forward window: it has no result to match. Diagnostic
  runs count under the same rules.
- **Reported counts.** Text and JSON show distinct configurations, the historical raw tally `new_trials`
  (started trials and amends, minus ledger repeats), and `duplicate_records` (raw minus distinct).
- **V.** Each V pool takes one weekly Sharpe ratio per configuration from its earliest
  eligible record in merged start order with a varying series. The `all_windows` pool allows plain runs and all
  walk-forward windows. The `one_per_set` pool allows plain runs and each walk-forward candidate's
  widest usable training window per configuration. Use the larger sample variance. Stats rejects
  a pool with more configurations than N with `TRIALS_UNDERCOUNTED`. Trials without a weekly Sharpe ratio stay out of V.
- **One-sided.** A candidate below SR0 gives a DSR below one half. The statistic is never folded into an absolute value.
- **Effective number of trials.** Parameter sets of one family are correlated, so the number of independent tries is smaller than N. The command reports rho + (1 - rho) N, with rho the mean pairwise correlation of the weekly series (1 when every trial is the same, N when they are uncorrelated), and **does not use it**: a smaller N raises the DSR, and the count must err toward more trials. Using it would be a separate, reviewed change to the eval.
- **Degenerate cases**, each a named result, never a number: `too_few_weeks` (fewer than 30 weekly values, the same floor `metrics.js` uses for a weekly bootstrap), `zero_return_variance` (the candidate's weekly R does not vary), `too_few_finished_trials` (N above 1 but fewer than two finished trials with a Sharpe ratio, so V cannot be estimated), `zero_trial_variance` (every finished trial has the same Sharpe ratio) and `degenerate_moments` (the estimate's variance is zero for those moments). With **one trial** nothing was selected: SR0 is 0, the DSR is the probabilistic Sharpe ratio against zero, and the result carries `note: single_trial`.

Self-tests: the paper's numerical example (an annualised Sharpe ratio of 2.5 over 1,250 daily returns, N = 100, V = 1/2 annualised, skew -3, kurtosis 10, converted to the daily basis) gives SR0 = 0.1132 and DSR = 0.9004 (the values a secondary source quotes for the paper's example, not checked against the paper's own text), and N = 46 gives 0.9505 (derived, not published); all three were also derived independently; the best of 50 pure-noise strategies in 40 seeded worlds never reaches 0.95 (while a plain PSR against zero calls more than half of them significant); a planted weekly Sharpe ratio of 0.4 among 19 noise strategies passes; and the DSR moves the right way as N, T, skew, kurtosis and V change.

## Probability of backtest overfitting

Bailey, Borwein, Lopez de Prado and Zhu, "The probability of backtest overfitting", Journal of Computational Finance 20(4), 2017, section 2 (combinatorially symmetric cross-validation, CSCV).

1. M is the matrix of weeks by distinct configuration of **one family**. Each column uses the earliest
   finished record with a usable weekly series in merged ledger start order. If the first record failed,
   was abandoned or has no series, the next usable record supplies the column. Walk-forward windows
   have their own matrix. All columns must cover the same weeks.
2. The weeks are cut into **S = 16** contiguous blocks of equal length (the value of the paper's worked example), each at least 4 weeks, so at least 64 weeks are needed. When S does not divide the weeks, the oldest `T mod S` weeks are dropped and reported (`weeks_dropped`).
3. For each of the C(16, 8) = 12,870 ways to pick half the blocks: the chosen blocks, in time order, are in-sample; the rest are out-of-sample. All combinations are used. Above 100,000 combinations (only possible with a larger S passed in) a seeded sample of that many distinct combinations is drawn and `enumerated` is false.
4. The performance of a column on a set of weeks is its weekly Sharpe ratio (mean / sample sd). A column that does not vary has a Sharpe ratio of plus or minus infinity by the sign of its mean (0 at a zero mean), so a riskless gain ranks first.
5. n* is the column with the best in-sample Sharpe ratio. **Tie rule:** among tied columns, the one that is worst out-of-sample.
6. Its out-of-sample rank r is 1 plus the number of columns strictly worse; a tie counts against it. w = r / (N + 1) and the logit is ln(w / (1 - w)).
7. **PBO is the share of combinations with a logit at or below 0**: the chosen set did no better than the median out-of-sample. The paper integrates the logit density up to and including 0.

The result holds the PBO, every logit (`logits`, and in the command a summary: quartiles, median, count at or below zero), the block layout and the combination count. Named cases: `too_few_parameter_sets` (fewer than 2), `too_few_weeks` (fewer than 4 weeks per block), `misaligned_weeks` (the sets were run over different weeks).

Self-tests: two hand-worked 2-by-8 matrices (PBO 1 and PBO 0, logits ln 0.5 and ln 2, arithmetic in the test); logit-by-logit equality with a slow reference implementation that concatenates the weeks directly, on four random matrices including uneven blocks; a check that the selected set is the in-sample best and is ranked out-of-sample (catches the halves swapped; swapping them over all combinations only reorders them, so the PBO value alone cannot catch it); the tie rules; pure noise gives a mean PBO between 0.4 and 0.6 over 10 seeded worlds; a planted edge gives a PBO below 0.05.

## Hansen's SPA test against random entry

Hansen, "A test for superior predictive ability", Journal of Business and Economic Statistics 23(4), 2005. The stationary bootstrap is from Politis and Romano, "The stationary bootstrap", Journal of the American Statistical Association 89(428), 1994.

**The null hypothesis.** None of the family's configurations earns more net R per week on average than random
entry with the same trades' stops, targets, side mix and costs. The test accounts for the number of models.

- **Models and benchmark.** Each distinct configuration supplies the same column as in PBO. The benchmark
  is that record's own random-entry weekly mean R from `baselines.json`. The reader uses it only when
  `run_id` and `ledger_sha256` match the ledger row. A missing benchmark is reported for the selected run.
  No-R strategies use weekly return on equity (carry uses its judged series) and zero as the benchmark.
  PBO and SPA report `duplicate_records` for extra usable candidate records omitted from their columns.
- **Relative performance** d_k,t = R_k,t - B_k,t, the model's weekly R minus its benchmark's (Hansen's loss is minus the return).
- **Statistic.** T = max(0, max_k sqrt(n) mean(d_k) / w_k), with w_k² the stationary-bootstrap variance gamma_0 + 2 sum k(n, i) gamma_i, k(n, i) = ((n - i)/n)(1 - q)^i + (i/n)(1 - q)^(n - i).
- **Bootstrap.** 10,000 resamples. One stationary-bootstrap index series per resample is shared by every model, which keeps the dependence between models. **Mean block length: ceil(n^(1/3)) weeks** (8 for 344 weeks), the usual rate for block bootstraps of a mean; dependence in weekly R comes from trades that span weeks and from regimes, and a fixed short block would ignore the second. The random source is injected and seeded (seed 1 by default, `--seed` to change).
- **Three p-values.** Each resample's statistic recentres the means: lower g = max(mean, 0); consistent g = mean if mean >= -sqrt(w² / n x 2 ln ln n), else 0; upper g = mean. p_lower <= p_consistent <= p_upper always. **The pass rule uses the consistent p-value**, Hansen's recommendation: it does not let models far below the benchmark dilute the test (the upper p-value, close to White's reality check, does).
- **Counting.** p = (1 + resamples at or above T) / (resamples + 1): a tie counts against the model and p is never 0. Hansen counts strictly above, over the resamples alone.
- **Named cases:** `random_entry_series_missing` (a run has no `baselines.json` or an older one without the weekly series: make it with `npm run backtest:baselines` and pass `--runs`), `misaligned_weeks`, `too_few_weeks` (below 104 weeks, see below) and `zero_differential_variance`. A model whose differential does not vary is left out and listed in `dropped`.

**Size.** With the variance held fixed in each resample, as Hansen does, the test rejects a little more often than its nominal 5% in short samples. Measured on 2026-12-03 with this code on pure-noise models (400 seeded worlds each, 199 resamples; not reproduced by CI): about 8% at 120 to 200 weeks with 5 models, about 6% at 340 weeks with 10 models, and 5% at 200 weeks with one model. That is why the test needs at least 104 weeks. The CI test (200 worlds, 5 models, 200 weeks) requires a rejection rate between 1% and 11%.

Self-tests: a planted edge among noise models is found (p below 0.01) and named; p falls as the edge grows; the statistic doubles when the sample is four times longer; a clearly worse model gives a statistic of 0 and p = 1 (catches a two-sided statistic); the kernel variance equals the variance of 20,000 bootstrap means within 5%; the mean block length of the index series is 1/q; p_lower <= p_consistent <= p_upper.

## Walk-forward trials

The walk-forward runner ([backtest-walkforward.md](backtest-walkforward.md)) writes every window run as a trial, and only the trial's `purpose` says which walk-forward, fold, role and candidate it was: `walk-forward <id> config <hash12>: <F> folds x <C> candidates; fold <k>/<F> <train|test>, candidate <cNN>`. One parameter set therefore has several finished trials: one per training window (nested in time when the folds are anchored) and a test trial for each fold where it was selected. Treating those as the plain trials above would pick one candidate's first training window as a column, line up weeks that do not match, and choose an in-sample training window as the family's best. So the statistics read walk-forward trials separately.

Code: `src/backtest/walkforward-trials.js` reads the purpose (the one parser; a test formats a purpose with the walk-forward's own `windowPurpose` and parses it back, so a change to the format fails), groups the trials, counts them and stitches the test windows. `ledgerStatistics` gives each family a `walk_forwards` list; a family's own `dsr`, `pbo` and `spa` cover only its trials that are not walk-forward windows (`walk_forward_trials_only` when there are none).

**Counts, from the ledger alone.** The command groups walk-forwards by family, id and config hash. It reports the
planned fold and candidate counts from each trial's purpose, training and test trials by status, all flat folds
and every trial that did not finish. A walk-forward is `complete` when all training and test trials finished,
`incomplete` when trials failed or the run stopped partway, and `ambiguous` when a window has duplicate trials.
The statistics require a complete walk-forward. PBO also checks training series for its selected windows.
Every distinct configuration tried counts in N. A fold with all training trials finished and no test trial is flat,
including a last fold where the run may have stopped before testing. The stitched series scores flat weeks as
zero. Check `flat_folds` before relying on the result. The committed example in
`eval/trials/t15-walk-forward.jsonl` records 13 trials. Its `demo-1` is incomplete with 4 of 6 training trials
and no tests. Its `demo-2` is complete with 6 of 6 training trials and 3 tests.

**The candidate's series: the stitched out-of-sample series.** One calendar of weeks from the first test window's start to the last one's end, with each test trial's `weekly_r` added at its weeks (the week that holds a fold edge gets the exits of both folds) and zeros for a flat fold, which the walk-forward scores flat, not skipped. Fold k's test window starts at its training trials' `to` and ends at fold k + 1's (consecutive test windows touch); the last fold's end is its test trial's `to`, or, when it was flat, its start plus the test length in months read from two folds. A test trial whose dates or series disagree with that window is named `window_mismatch`. A test checks that this series equals the weekly series of the walk-forward's own stitched trade log (`trials.summariseReturns(result.trades, result.window)`), in anchored and rolling mode with a flat fold in the middle and at the end. On `demo-2` it covers 14 weeks from 2025-02-24 and holds the 115 test trades of the demonstration (37, 29 and 49). It is shorter than the 30 weeks the DSR needs, so every statistic of `demo-2` is named, not computed.

**DSR.** SR, T, skew and kurtosis come from the stitched series. N = max(ledger distinct configurations, C).
Each pool uses at most one observation per configuration, as described above. Only the stitched test
series supplies the walk-forward candidate's own Sharpe ratio.

**PBO (B2).** With `--walkforward`, the command rebuilds each fold table from the matching
`<walkforward>/<id>/config.json`, saved by the runner before the first trial. It takes fold 1, then the first
subsequent fold whose training window starts at or after the end of the last window taken, and repeats in fold order.
For G1 this gives folds 1, 5, 9, 13, 17 and 21, covering 2019-05-01 to 2025-05-01.

Each parameter set contributes one column. The command concatenates its ledger `weekly_r.values` for the selected
training windows in time order, including partial weeks at each window's edges. The matrix uses S = 16 blocks (the
`B2_BLOCKS` constant in `src/backtest/walkforward-pbo.js`, the S of row B2 of the go/no-go pre-registration) and
requires at least 64 weekly values per column. Shorter matrices report `too_few_weeks`. Failed, capped, missing
or otherwise unusable training trials in the selected folds yield `training_series_missing`, with the candidate
and fold for each missing part of a column. A missing or mismatched saved config yields
`training_fold_table_missing`, and so does running without `--walkforward`, because there is then no fold table to read
(the walk-forward's own last fold is never used instead). A walk-forward of more than 100 folds
(`MAX_B2_FOLDS`, in `src/backtest/walkforward-pbo.js`; the G1 layout has 22) yields `too_many_folds`; the fix is a longer test step or a shorter research period, or a reviewed change to the constant (the cap enters no B2 figure). the fold count is checked from the ledger purpose and
from the saved config before any fold list is built, and the folds are never cut short. With one parameter set the result is **not applicable** (`not_applicable` in JSON).

**SPA.** The model is the stitched series, and its benchmark is the random-entry weekly series of the **same test runs**, stitched the same way (zeros for a flat fold: no trade, no random entry). Every complete walk-forward of the family whose stitched series covers the same weeks is a model too, so the test allows for having tried several walk-forwards; those over other weeks cannot be aligned and are listed in `not_aligned` (their tries still count in the DSR's N). The benchmark is read from `<walkforward>/<id>/runs/<run id>/baselines.json` when `--walkforward <output folder>` is given; a missing one is named `random_entry_series_missing` with the test runs.

**The ledger is input, not trust.** The hash chain proves that records were not changed, not who wrote them: anyone who can add to `eval/trials/` can write any purpose or run id. The command therefore reads only purposes whose fold and candidate counts are within the runner's own limits (at most 1,000 folds and 32 candidates) and only run ids that name one folder inside `--runs` or `--walkforward`.

**Amended trials.** An amend adds zero configurations when its known `config_hash` or `run_id` matches a recorded
trial in its family. Each other amend adds one, including a match on `param_hash` alone.
Amends enter the raw tally and supply no observation to V or column to PBO or SPA. See [eval-trials.md](eval-trials.md).

## The command

```bash
npm run eval:stats                       # every family of eval/trials
npm run eval:stats -- --runs runs        # also read runs/<run id>/baselines.json for the SPA test
npm run eval:stats -- --walkforward walkforward   # fold tables for PBO and test baselines for SPA
npm run eval:stats -- --json             # the full result
npm run eval:stats -- --dir <folder>     # another trial folder (a fixture)
```

Run the pre-registration's B statistics with both output folders:

```bash
npm run eval:stats -- --runs runs --walkforward walkforward --json
```

The command reads the merged ledger and prints distinct configurations, raw and duplicate records, both pools
of V, the effective number of trials and the thresholds. Each family shows its candidate, statistics and
inputs, with `pass`, `FAIL` or `CANNOT COMPUTE (<reason>: <detail>)`. The command exits 0 for statistical
results and 1 for errors such as a malformed ledger or an invalid argument.

For the leaderboard (#86), the functions to call are:

```js
const stats = require('./src/backtest/overfitting');
stats.ledgerStatistics(rows, counts, {benchmarkFor, seed})   // rows = trials.summaryTable(...), counts = trials.countTrials(...)
stats.walkForwardStatistics(rows, counts, id, {config12, benchmarkFor, seed})   // one walk-forward, or null
stats.deflatedSharpe({weekly, trials, trialSharpes}, {minWeeks})
stats.backtestOverfitting(columns, {blocks, random})
stats.superiorPredictiveAbility({differentials, random}, {reps, blockLength, minWeeks})
stats.THRESHOLDS                                             // {dsr_min: 0.95, pbo_max: 0.25, spa_p_max: 0.05}
```

Pass `trainingFoldsFor` to request B2 from either ledger function. The callback takes the walk-forward group and
returns its fold table or `null`. Existing library calls without that callback use the last-fold PBO calculation.

A statistic has `status` and `value`. It reports `passes` when `ok`, and `reason` and `detail` when
`cannot_compute`. A one-set B2 result has status `not_applicable`. The trial-adjusted result of
`walkForwardStatistics(...)` is the same entry as in `families[f].walk_forwards`. It includes `dsr`, `pbo`
and `spa`, the counts, status and stitched series metadata. A result of `cannot_compute` does not pass.

How the leaderboard uses them (which statistics sit beside which entry, and the promotion rule): [eval-leaderboard.md](eval-leaderboard.md).

## Benchmarks

A benchmark run that trades without an R multiple (the time-series momentum benchmark, [benchmark-tsmom.md](benchmark-tsmom.md), has no stop, so no R) records `n_trades: 0` and a `weekly_r` of zeros. The three statistics cannot cover it: the command names its family with `no_r_trades`. Scoring benchmarks needs a weekly series on a basis comparable across families, such as the weekly return on equity from the risk-based metrics, in the ledger's `finished` record. That is a change to the ledger record format, tracked in issue #163 rather than made here.

## What these statistics can and cannot tell you

- They correct for the tries the ledger knows about. A trial run outside the ledger is invisible ([eval-trials.md](eval-trials.md), "What the ledger cannot prevent").
- The DSR assumes the trial Sharpe ratios behave like draws around zero with variance V. When most trials are deliberately different strategies rather than noise around one idea, V is large and SR0 high: conservative, but it can fail a real edge found among many unrelated tries.
- The PBO says how reliable the selection *within one family* is. It says nothing about whether the family as a whole has an edge (a family of uniformly good sets has a PBO near one half too, because the choice among equals is a coin flip). Read it with the DSR and the SPA test.
- The SPA test compares with the *expected* random-entry path (the mean over the seeds). The profit score's random-entry floor (above the 95th percentile of the seeds) is the stricter check of the entry rule on its own.
- Weekly blocks assume independence beyond a block; the SPA bootstrap's blocks and the PBO's 4-week minimum help, but a strategy with dependence over many months is treated as having more information than it has.
- Each statistic is computed on the history the trials were run on. None of them replaces the holdout ([eval-holdout.md](eval-holdout.md)).

## Decisions

Every reading where the plan is silent, with the reason and how to undo it, is in this section. Where two readings were defensible, the one less likely to pass a lucky strategy was chosen.

| Decision | Reason | To undo |
|---|---|---|
| Weekly net R (`weekly_r`) for every statistic, not per trade | Trials that trade at different rates are only comparable on a common time basis | Pass per-trade series to the pure functions; the ledger keeps both |
| Empty weeks are 0 R and kept | Part of the return path; dropping them flatters rare traders | Filter zeros before `weeklyMoments` |
| N starts at overall `distinct_configurations` | Counts configurations across all families | Use a different ledger |
| V over eligible configurations in all families | The search spans all families | Limit `trialSharpes` |
| Effective N reported, not used | A smaller N raises the DSR | Pass `effective_trials.value` as `trials` (rounded up) |
| DSR needs 30 weeks | The floor `metrics.js` uses for a weekly bootstrap | `minWeeks` option |
| One trial: PSR against 0 (`single_trial`) | Nothing was selected, so there is nothing to deflate | None needed |
| S = 16, blocks of at least 4 weeks, oldest weeks dropped | The S of the paper's example; the newest weeks are the most relevant and are kept | `blocks`, `minBlockWeeks` options |
| In-sample tie: the worse out-of-sample set; out-of-sample tie counts against it; logit 0 counts as overfit | Each tie resolved toward overfitting | Change the comparisons in `backtestOverfitting` |
| SPA uses one model per configuration | The selected run supplies its own random-entry series | Pass one model |
| SPA mean block length ceil(n^(1/3)) weeks, minimum 104 weeks | Standard rate; measured size above nominal in shorter samples | `blockLength`, `spaMinWeeks` options |
| SPA p counts ties against the model, plus one | Never 0, never flattering | Change the count in `superiorPredictiveAbility` |
| Pass on the consistent SPA p-value | Hansen's recommended p-value | Read `p_upper` (stricter) instead |
| Walk-forward candidate = the stitched out-of-sample series from its test trials | The test windows are the only out-of-sample part; a training window is in-sample by construction | Score a training trial with `deflatedSharpe` directly |
| Walk-forward N = max(distinct configurations, C) | N covers at least the candidates tried | Use a different ledger |
| V = the larger of the two pools (`all_windows`, `one_per_set`) | Both are defensible; the larger V raises SR0 | Pass one pool as `trialSharpes` |
| Walk-forward PBO columns join non-overlapping training windows | B2 fixes these windows for G1 | Pass other columns |
| Walk-forward SPA: stitched series against the stitched random entry of the same test runs; every aligned complete walk-forward of the family is a model | Same trades' benchmark; allows for trying several walk-forwards | Pass one differential |
| Statistics require a complete walk-forward | A missing test after finished training is treated as flat | — |
