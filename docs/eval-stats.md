# Overfitting statistics: deflated Sharpe ratio, PBO and the SPA test

Agents will run many variants and parameter sets on the same history and keep the best. The best of many tries looks good by luck alone. The profit score ([eval-profit.md](eval-profit.md)) does not correct for that, and the trial ledger ([eval-trials.md](eval-trials.md)) only counts the tries. These three statistics are the correction. They are the overfitting controls of section 8 of [the strategy alignment plan](plans/strategy-alignment-plan.md):

| Statistic | Threshold | The question it answers |
|---|---|---|
| Deflated Sharpe ratio (DSR) | at least 0.95 | Is the best Sharpe ratio above what the best of N tries would show by luck, given the sample length, skew and fat tails? |
| Probability of backtest overfitting (PBO) | at most 0.25 | When a family's parameter sets are chosen on one half of the history, how often does the chosen one end up below the median on the other half? |
| Hansen's SPA test | p at most 0.05 | Does any of the family's parameter sets beat random entry, allowing for having searched over all of them? |

Code: `src/backtest/overfitting.js` (pure functions, no clock, no `Math.random()`). Command: `npm run eval:stats`. Tests: `__tests__/eval.overfitting.unit.test.js`, `__tests__/eval.stats.run.unit.test.js`, `__tests__/eval.stats.no-r.unit.test.js` (strategies without R) and `__tests__/eval.weekly-return.unit.test.js` (the weekly return series). Backtest evaluation only: nothing here places an order or talks to an exchange, and nothing reads the holdout.

The go/no-go's risk-based bar (C1 to C4 on daily returns, the carry judged series and D1, issue #194) is a separate command: [eval-risk.md](eval-risk.md).

## The time basis: net R per week

For a strategy with R multiples, every statistic uses one series per trial: `weekly_r` from the ledger, the net R of the trades that exited in each calendar week (weeks start Monday 00:00 UTC, from the run's `from`). A strategy without R multiples uses a weekly return series on the same weeks instead: see "Benchmarks: two bases". Never the per-trade figures: two trials that trade at different rates have per-trade Sharpe ratios that cannot be compared, and the dispersion of the trial Sharpe ratios would mix them.

- **Empty weeks are zero R and stay in the series.** A week with no trade is a week in which the strategy earned nothing, and it is part of its return path. Dropping those weeks would raise the Sharpe ratio of a strategy that trades rarely (its mean per active week is higher, its spread rises less) and make sparse and busy trials incomparable. Keeping them is the conservative reading: for a strategy active in a share f of weeks the Sharpe ratio falls by roughly the square root of f, and the extra zeros raise the kurtosis, which lowers the DSR further.
- **Nothing is annualised inside a formula.** Sharpe ratio, its variance across trials, skewness, kurtosis and T are all per week. The output shows an annualised Sharpe ratio (times the square root of 52) only to be read. Mixing an annualised variance with a weekly Sharpe ratio inflates the expected maximum by the square root of 52; a test pins this.
- **Moments.** Sharpe ratio = mean / sample standard deviation (n - 1). Skewness and kurtosis are population moments, and kurtosis is **raw, not excess** (3 for a normal series), as the ledger stores per trade. The DSR formula takes raw kurtosis. Raw kurtosis can never be below 1 + skew², so a smaller value is refused (`KURTOSIS_NOT_RAW`): that is almost always an excess kurtosis passed by mistake.

## Deflated Sharpe ratio

Bailey and Lopez de Prado, "The deflated Sharpe ratio: correcting for selection bias, backtest overfitting and non-normality", Journal of Portfolio Management 40(5), 2014. The probabilistic Sharpe ratio is from Bailey and Lopez de Prado, "The Sharpe ratio efficient frontier", Journal of Risk 15(2), 2012.

```
SR0 = sqrt(V) [ (1 - g) Phi^-1(1 - 1/N) + g Phi^-1(1 - 1/(N e)) ]          g = 0.5772... (Euler-Mascheroni)
DSR = Phi( (SR - SR0) sqrt(T - 1) / sqrt(1 - skew SR + (kurtosis - 1)/4 SR^2) )
```

- **SR, T, skew, kurtosis**: the candidate's weekly series. The candidate is the family's finished trial with the highest weekly Sharpe ratio, the one a leaderboard would pick, among the trials that are not walk-forward windows (a walk-forward's candidate is its stitched out-of-sample series: see "Walk-forward trials"). `deflatedSharpe` takes any candidate, so the leaderboard can score the one it promotes.
- **N** is the ledger's `new_trials` over **all families**: every trial started, finished, failed or abandoned, minus repeats of a finished trial. A crashed trial counts, because a trial that crashed after showing a bad number is exactly what the correction is for. Amended trials (a run made outside the ledger and recorded afterwards, issue #147) count the same way: they are not `finished`, so they stay out of V. N may not be smaller than the number of finished trials used for V; a call that tries is refused (`TRIALS_UNDERCOUNTED`).
- **V** is the sample variance of the weekly Sharpe ratios of a pool of finished, non-repeat trials with a weekly series that varies, over all families. Two pools are computed and **the one with the larger variance is used** (a larger V raises SR0): `all_windows`, every such trial, and `one_per_set`, one trial per parameter set tried (each walk-forward candidate counted once, on its widest training window; see "Walk-forward trials"). The command prints both. Failed, abandoned and metric-less trials have no Sharpe ratio and are left out of V while counting in N.
- **One-sided.** A candidate below SR0 gives a DSR below one half. The statistic is never folded into an absolute value.
- **Effective number of trials.** Parameter sets of one family are correlated, so the number of independent tries is smaller than N. The command reports rho + (1 - rho) N, with rho the mean pairwise correlation of the weekly series (1 when every trial is the same, N when they are uncorrelated), and **does not use it**: a smaller N raises the DSR, and the count must err toward more trials. Using it would be a separate, reviewed change to the eval.
- **Degenerate cases**, each a named result, never a number: `too_few_weeks` (fewer than 30 weekly values, the same floor `metrics.js` uses for a weekly bootstrap), `zero_return_variance` (the candidate's weekly R does not vary), `too_few_finished_trials` (N above 1 but fewer than two finished trials with a Sharpe ratio, so V cannot be estimated), `zero_trial_variance` (every finished trial has the same Sharpe ratio) and `degenerate_moments` (the estimate's variance is zero for those moments). With **one trial** nothing was selected: SR0 is 0, the DSR is the probabilistic Sharpe ratio against zero, and the result carries `note: single_trial`.

Self-tests: the paper's numerical example (an annualised Sharpe ratio of 2.5 over 1,250 daily returns, N = 100, V = 1/2 annualised, skew -3, kurtosis 10, converted to the daily basis) gives SR0 = 0.1132 and DSR = 0.9004 (the values a secondary source quotes for the paper's example, not checked against the paper's own text), and N = 46 gives 0.9505 (derived, not published); all three were also derived independently; the best of 50 pure-noise strategies in 40 seeded worlds never reaches 0.95 (while a plain PSR against zero calls more than half of them significant); a planted weekly Sharpe ratio of 0.4 among 19 noise strategies passes; and the DSR moves the right way as N, T, skew, kurtosis and V change.

## Probability of backtest overfitting

Bailey, Borwein, Lopez de Prado and Zhu, "The probability of backtest overfitting", Journal of Computational Finance 20(4), 2017, section 2 (combinatorially symmetric cross-validation, CSCV).

1. M is the matrix of weeks by parameter sets of **one family**: one column per `param_hash`, its first finished trial, as [eval-trials.md](eval-trials.md) says, over the trials that are not walk-forward windows (a walk-forward has its own matrix: see "Walk-forward trials"). All columns must cover the same weeks.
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

**The null, in plain words:** none of the family's parameter sets earns more net R per week, on average, than random entry with the same trades' stops, targets, side mix and costs. A small p-value says at least one of them does, after allowing for having looked at all of them.

- **Models and benchmark.** Each parameter set of the family (the same columns as the PBO) is a model. Its benchmark is the random-entry baseline of its own run: `baselines.json` now carries `random_entry.weekly_mean_r`, the mean over the seeds of net R per exit week, bucketed exactly as the ledger buckets the run's `weekly_r` (trades still open at the end left out, as there). It is read from `<runs>/<run id>/baselines.json` and used only if its `run_id` and `ledger_sha256` match the ledger row. This field is the only change to the baselines code, and it is eval code.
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
Every trial still counts in N. The ledger treats a fold with all training trials finished and no test trial as flat,
including a last fold where the run may have stopped before testing. The stitched series scores flat weeks as
zero. Check `flat_folds` before relying on the result. The committed example in
`eval/trials/t15-walk-forward.jsonl` records 13 trials. Its `demo-1` is incomplete with 4 of 6 training trials
and no tests. Its `demo-2` is complete with 6 of 6 training trials and 3 tests.

**The candidate's series: the stitched out-of-sample series.** One calendar of weeks from the first test window's start to the last one's end, with each test trial's `weekly_r` added at its weeks (the week that holds a fold edge gets the exits of both folds) and zeros for a flat fold, which the walk-forward scores flat, not skipped. Fold k's test window starts at its training trials' `to` and ends at fold k + 1's (consecutive test windows touch); the last fold's end is its test trial's `to`, or, when it was flat, its start plus the test length in months read from two folds. A test trial whose dates or series disagree with that window is named `window_mismatch`. A test checks that this series equals the weekly series of the walk-forward's own stitched trade log (`trials.summariseReturns(result.trades, result.window)`), in anchored and rolling mode with a flat fold in the middle and at the end. On `demo-2` it covers 14 weeks from 2025-02-24 and holds the 115 test trades of the demonstration (37, 29 and 49). It is shorter than the 30 weeks the DSR needs, so every statistic of `demo-2` is named, not computed.

**DSR.** SR, T, skew and kurtosis are the stitched series'. N = the larger of the ledger's `new_trials` (every window of every walk-forward, with every other trial) and C, so it never falls below the number of candidates tried and errs high: the F x C training windows and the test windows all count, although the windows of one candidate overlap. V is the pool above; walk-forward windows enter it either all (`all_windows`) or as each candidate's widest finished training window (`one_per_set`); test windows enter only `all_windows`; the stitched series never does.

**PBO (B2).** With `--walkforward`, the command rebuilds each fold table from the matching
`<walkforward>/<id>/config.json`, saved by the runner before the first trial. It takes fold 1, then the first
subsequent fold whose training window starts at or after the end of the last window taken, and repeats in fold order.
For G1 this gives folds 1, 5, 9, 13, 17 and 21, covering 2019-05-01 to 2025-05-01.

Each parameter set contributes one column. The command concatenates its ledger `weekly_r.values` for the selected
training windows in time order, including partial weeks at each window's edges. The matrix uses 16 blocks and
requires at least 64 weekly values per column. Shorter matrices report `too_few_weeks`. Failed, capped, missing
or otherwise unusable training trials in the selected folds yield `training_series_missing`, with the candidate
and fold for each missing part of a column. A missing or mismatched saved config yields
`training_fold_table_missing`. With one parameter set the result is **not applicable** (`not_applicable` in JSON).

**SPA.** The model is the stitched series, and its benchmark is the random-entry weekly series of the **same test runs**, stitched the same way (zeros for a flat fold: no trade, no random entry). Every complete walk-forward of the family whose stitched series covers the same weeks is a model too, so the test allows for having tried several walk-forwards; those over other weeks cannot be aligned and are listed in `not_aligned` (their tries still count in the DSR's N). The benchmark is read from `<walkforward>/<id>/runs/<run id>/baselines.json` when `--walkforward <output folder>` is given; a missing one is named `random_entry_series_missing` with the test runs.

**The ledger is input, not trust.** The hash chain proves that records were not changed, not who wrote them: anyone who can add to `eval/trials/` can write any purpose or run id. The command therefore reads only purposes whose fold and candidate counts are within the runner's own limits (at most 1,000 folds and 32 candidates) and only run ids that name one folder inside `--runs` or `--walkforward`.

**Amended trials.** An amend record (issue #147, `npm run eval:amend`, [eval-trials.md](eval-trials.md)) adds a run made outside the ledger. It is a trial that was run and has no metrics: it counts in N (as a new trial, never a repeat) and stays out of V. The command prints the count (`amended`). A test writes amend records with the ledger's own amend writer and checks both. The committed ledger holds 5, the benchmark runs amended in #147. A walk-forward window with a status the counts above do not list is seen and not finished, so its walk-forward is incomplete.

## The command

```bash
npm run eval:stats                       # every family of eval/trials
npm run eval:stats -- --runs runs        # also read runs/<run id>/baselines.json for the SPA test, and judged-daily.json for carry
npm run eval:stats -- --walkforward walkforward   # fold tables for PBO and test baselines for SPA
npm run eval:stats -- --json             # the full result
npm run eval:stats -- --dir <folder>     # another trial folder (a fixture)
```

Run the pre-registration's B statistics with both output folders:

```bash
npm run eval:stats -- --runs runs --walkforward walkforward --json
```

It reads the merged ledger through the ledger's own functions (the same view as `npm run eval:trials -- --table json`), prints N and its parts, the two pools of V and the one used, the effective number of trials, the thresholds, and for each family the candidate and the three statistics with their inputs (N, finished trials used, weeks, block count, combinations, block length, resamples) and `pass`, `FAIL` or `CANNOT COMPUTE (<reason>: <detail>)`. **It exits 0 whatever the statistics say**, and 1 only on an error (a ledger that does not verify, a bad argument).

For the leaderboard (#86), the functions to call are:

```js
const stats = require('./src/backtest/overfitting');
stats.ledgerStatistics(rows, counts, {benchmarkFor, judgedFor, seed})   // rows = trials.summaryTable(...), counts = trials.countTrials(...)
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

## Benchmarks: two bases

A benchmark that places no stop has no R multiple: the time-series momentum benchmark ([benchmark-tsmom.md](benchmark-tsmom.md)) and the funding-carry benchmark ([benchmark-carry.md](benchmark-carry.md)). Its `weekly_r` is all zeros. The go/no-go pre-registration ([preregistration.md](go-no-go/preregistration.md), section 4B, B1 and B3, and section 4C) judges such a strategy on a weekly return series instead (issue #163). The command picks each family's basis from the `strategy` its trials' configs record in the ledger, never from the files it is given, and prints it on the `basis:` line of the family:

| `basis` | Families | Series per trial | V for the DSR | SPA null |
|---|---|---|---|---|
| `weekly_r` | Zone strategies (configs without `strategy`) | `weekly_r`: net R per exit week | The two pools of weekly R Sharpe ratios (above) | Random entry of the same run |
| `weekly_return_btc` | `strategy: "tsmom"` | `weekly_return`: the weekly return on equity in BTC ([eval-trials.md](eval-trials.md), "The weekly return series") | The two pools of weekly return Sharpe ratios | Zero |
| `carry_judged_weekly_usd` | `strategy: "carry"` | Its judged daily series (pre-registration 4C) compounded into the same weeks | The two pools of weekly return Sharpe ratios in BTC (the one cross-basis case: see "Never mixed") | Zero |

- **Never mixed, with one exception.** One statistic uses one basis, except the carry DSR. Its SR, skew, kurtosis and T are those of the judged USD series, while its SR0 takes V from the pool of weekly BTC return Sharpe ratios (pre-registration 4B, B1, as decided for P3). The carry B1 is therefore a screen for selection bias, not a like-for-like deflation, and it is never ranked against another family's DSR. The JSON says so on the result (`dsr.basis_note`) and the command prints it. A family whose finished trials hold strategies with and without R is named `mixed_bases`. A zone family whose runs made no trade stays on weekly R and is named `no_r_trades`, as before.
- **V per basis.** For a strategy without R, V is the larger of the two pools (`all_windows`, `one_per_set`, as above) of **weekly return** Sharpe ratios: every finished, non-repeat trial whose record holds `weekly_return`, R runs included, since every run records it. A trial without the series (a record from before issue #163, or a failed, abandoned or amended one) counts in N and is left out of this pool. Carry's trials enter the pool with their recorded BTC series; only carry's candidate uses the judged series, so its own judged Sharpe ratio is not in the pool it is deflated against (the exception above). N is the same for both bases: every trial of every family. Strategies with R keep the pools of weekly R. The command prints both pools (`dispersion V`, and `dispersion V for strategies without R`; in JSON `dispersion` and `dispersion_weekly_return`).
- **SPA against zero.** The null: no parameter set of the family has a positive expected weekly return (in BTC; for carry, the judged USD return). The differential is the series itself, the benchmark being 0 (holding the BTC collateral). Everything else is as above: 10,000 resamples, seed 1, mean block length ceil(n^(1/3)) weeks, the consistent p-value, at least 104 weeks. `spa.benchmark` is `zero` or `random_entry`.
- **Walk-forwards** are scored on weekly R only. A walk-forward of a strategy without R is not supported: its stitched series is weekly R, all zero, so it is named, not scored. The go/no-go pre-registration runs tsmom and carry as single runs (section 2), so P3 needs none.
- **PBO** is computed over the family's parameter sets on the same basis. The pre-registration's B2 applies to G1 only; the command prints it for every family.
- **Carry's judged series** is made by the command of issue #194 and read from `<runs>/<run id>/judged-daily.json` (pass `--runs`): `{run_id, ledger_sha256, points: [{time, r}]}`, with `time` the ISO time of the daily point that ends each return and `r` the judged return (the USD return on a day short at both daily points, else 0). It is used only when its run id and trade-ledger hash match the ledger row, every time lies after the run's `from` and at or before its `to`, the times rise strictly and every `r` is a finite number at or above -1. It is compounded exactly as the BTC series is (`trials.summariseEquityReturns`). Every carry run of the family needs one.
- **Named cases.** `no_weekly_return_series`: every finished trial was recorded before the field existed (the committed `v05-tsmom` records). `judged_series_missing`: a carry run has no usable `judged-daily.json` (the committed `v06-funding-carry` record, until #194 writes one). `judged_series_all_zero`: the judged series is 0 on every day (never short at two consecutive daily points), so its Sharpe ratio is not defined; it is named, never reported as 0 or as a pass. `no_weekly_series`: no series varies.

**What can and cannot be compared.**

- A DSR on weekly R and one on weekly returns have different V and different SR0. They are not ranked against each other: the shared bar across families is the risk-based one (pre-registration section 4C, C1 in BTC).
- A Sharpe ratio on weekly returns **in BTC** is measured against holding the coin: in a BTC-margined account, doing nothing earns 0 in BTC while BTC moves. B3 against zero passing says that some parameter set beat holding the BTC collateral, not that it made money in USD. Carry's judged series is in USD on hedged days only, so its null is "no carry earned on hedged days".
- Weekly compounding keeps the week's total return and drops the path inside the week, as `weekly_r` does with the trades inside a week.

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
| N = overall `new_trials` (all families), not the family's | More trials is the conservative direction; families can be split to look small | Pass `counts.families[f].new_trials` as `trials` |
| V over every family's finished trials | The selection was over all of them | Pass one family's Sharpe ratios as `trialSharpes` |
| Effective N reported, not used | A smaller N raises the DSR | Pass `effective_trials.value` as `trials` (rounded up) |
| DSR needs 30 weeks | The floor `metrics.js` uses for a weekly bootstrap | `minWeeks` option |
| One trial: PSR against 0 (`single_trial`) | Nothing was selected, so there is nothing to deflate | None needed |
| S = 16, blocks of at least 4 weeks, oldest weeks dropped | The S of the paper's example; the newest weeks are the most relevant and are kept | `blocks`, `minBlockWeeks` options |
| In-sample tie: the worse out-of-sample set; out-of-sample tie counts against it; logit 0 counts as overfit | Each tie resolved toward overfitting | Change the comparisons in `backtestOverfitting` |
| SPA models = every parameter set of the family, benchmark = each run's own random-entry weekly mean | The test exists to allow for the search over the sets; each set's random entry matches its own trades | Pass one differential |
| SPA mean block length ceil(n^(1/3)) weeks, minimum 104 weeks | Standard rate; measured size above nominal in shorter samples | `blockLength`, `spaMinWeeks` options |
| SPA p counts ties against the model, plus one | Never 0, never flattering | Change the count in `superiorPredictiveAbility` |
| Pass on the consistent SPA p-value | Hansen's recommended p-value | Read `p_upper` (stricter) instead |
| Walk-forward candidate = the stitched out-of-sample series from its test trials | The test windows are the only out-of-sample part; a training window is in-sample by construction | Score a training trial with `deflatedSharpe` directly |
| Walk-forward N = max(ledger `new_trials`, C) | Every window was run and counts; never below the candidates tried | Pass another `trials` to `deflatedSharpe` |
| V = the larger of the two pools (`all_windows`, `one_per_set`) | Both are defensible; the larger V raises SR0 | Pass one pool as `trialSharpes` |
| Walk-forward PBO columns join non-overlapping training windows | B2 fixes these windows for G1 | Pass other columns |
| Walk-forward SPA: stitched series against the stitched random entry of the same test runs; every aligned complete walk-forward of the family is a model | Same trades' benchmark; allows for trying several walk-forwards | Pass one differential |
| Statistics require a complete walk-forward | A missing test after finished training is treated as flat | — |
| Basis from the `strategy` the ledger records (`tsmom`, `carry`: weekly return), not from trade counts or the files given | A file cannot switch a family's basis; a zone family with no trades stays on weekly R | Change `NO_R_STRATEGIES` |
| V for a strategy without R from the pools of weekly return Sharpe ratios | Pre-registration 4B, B1, as amended with issue #163: like with like | Pass another `trialSharpes` |
| A daily return in the week of the point that ends it; an empty week is 0; partial weeks are not scaled | As `weekly_r` buckets an exit | Change `summariseEquityReturns` |
| SPA against zero for a strategy without R | Pre-registration 4B, B3: random entry needs stops and targets in R | Pass other differentials |
| Every carry run needs its judged series, or the family is named | A family is never scored on part of its trials on another basis | None needed |
