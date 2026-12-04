# Profit eval: the score and its floors

Automated agents will build and tune many strategy variants. They need one number to climb, and it must reward a real, robust edge and nothing else. A raw backtest profit is easy to inflate: by luck, by one good year, by ignoring costs, by taking a handful of trades. The profit score is therefore conservative by construction, and it only counts when a set of floors are all met and every input verifies.

This is the "profit eval" of section 8 of [the strategy alignment plan](plans/strategy-alignment-plan.md) (task E03). It uses the metrics in [backtest-metrics.md](backtest-metrics.md) and the baselines in [backtest-baselines.md](backtest-baselines.md), and it checks the trial ledger ([eval-trials.md](eval-trials.md)) and the holdout lock ([eval-holdout.md](eval-holdout.md)). Backtest evaluation only: no order is placed and nothing talks to an exchange.

## The score

**Score = the lower bound of the 95% weekly block-bootstrap interval of expectancy in R, net of costs, over out-of-sample trades only.**

- *Expectancy in R*: the mean R multiple per trade. R is net profit over the planned initial risk, after fees, slippage and funding (definitions in [backtest-metrics.md](backtest-metrics.md)).
- *Weekly block bootstrap*: `blockBootstrap` in `src/backtest/metrics.js`, the one function the metrics report uses. Whole calendar weeks (by exit, UTC) are drawn with replacement, so trades closed in the same week stay together. The interval is the 2.5th to 97.5th percentile of 10,000 resampled expectancies. The score is the 2.5th percentile.
- *Out-of-sample*: the caller declares the periods (`--oos FROM..TO`). A trade counts only if it was entered and exited inside one declared period. In-sample trades, trades that cross a period edge and trades without a time are left out of the score and counted in `score.json` under `sample`.
- *Capped at the point estimate*: the score is never above the plain mean of the same trades. A percentile interval can in principle sit above the mean on a lopsided sample; the cap removes that.
- A score is not defined (`null`) when the trades fall in fewer than two weekly blocks, or there are no trades.

The score is what agents climb. It is a lower bound, so more trades, a steadier edge and a smaller spread all raise it, and luck in a single run does not. Luck from picking the best of many runs does, until the selection correction (E04) lands: see the last section.

## The floors

All six must pass. Every floor is reported with its measured value, its threshold and what it guards against. The thresholds are in one frozen object, `DEFAULT_CONFIG` in `src/backtest/score.js`. A run scored with any other value is shown but is never eligible.

| Floor | Threshold | Why this number | What it guards against |
|---|---|---|---|
| `min_trades` | at least 100 | Go/no-go criterion 3 in plan section 6. Reported next to the smallest edge that count can detect (`min_detectable_edge_r`, 80% power, from `metrics.js`). | An edge that is luck. With an R spread of 1.8, the 95% interval around the mean at 100 trades is about plus or minus 0.36 R (1.98 x 1.8 / 10); an edge is reliably (80% power) detected from about 0.51 R. 100 is a floor on the sample, not proof of an edge: the lower bound is the proof. |
| `min_weekly_blocks` | at least 30 | The same figure `metrics.js` uses (`MIN_BLOCKS`): below it, it calls the weekly percentile interval unreliable and probably too narrow. Added by this task; the plan's list has no such floor. | A hundred trades bunched into a few weeks. They are few independent draws, and the bootstrap would report an interval far narrower than the truth. |
| `max_drawdown` | at most 20% of equity at 1% risk per trade | Go/no-go criterion 4 (test at 0.5% to 1% risk; the score uses the harsher 1%). 20% is the largest loss of equity the plan accepts before the strategy is judged not worth running; a deeper one is also the point where recovery needs a 25% gain. At 1% risk, 22 straight losses of 1 R cost 1 - 0.99^22, about 19.8%; 23 cost about 20.6%. An account taken to zero fails whatever the percentage. | A profit that needs a drawdown nobody would sit through. |
| `year_concentration` | no calendar year over 0.5 of total R | Plan section 8: no year carrying more than half the result. Over a three-year span this lets one year carry at most half of the R, so the other two together carry at least half; a result that needs a single year to be positive is a bet on that year's regime. A sample inside one calendar year is all one year and fails; two years pass only if neither beats the other. When total R is not above 0 no share is meaningful, and the floor fails. | One lucky year carrying the result. |
| `costs_doubled` | score at or above 0 with fees, slippage and funding doubled | Plan section 8. Costs in the simulated broker are assumptions (fees from the instrument record, a 1 to 2 tick stop slippage, funding off unless set), and its known biases are in [backtest-simbroker.md](backtest-simbroker.md). Doubling asks whether the edge survives being wrong about costs by a factor of two. | An edge smaller than the cost and slippage the model can be wrong by. |
| `random_entry_baseline` | expectancy above the random-entry 95th percentile | Go/no-go criterion 2: the entry rule must beat random entries with the same stops, targets, side mix, trade count and costs, 1,000 seeds. The comparison uses the point estimate, as the baselines report does. | An entry rule that does no better than chance. |

Reading a floor as a threshold with a reason: if you think one is wrong, the change is a change to the eval, reviewed on its own. Eval code and strategy code never change in the same PR.

### How the baseline floor is kept honest

- The baselines must be computed on the same trades as the score: same trade count, same expectancy to 1e-9. So the run must be made over the out-of-sample window itself, and the baselines made from that run. A baseline file from a longer run is refused (this also stops a caller from choosing which trades to score).
- The random-entry baseline needs at least 1,000 seeds and master seed 1 (the defaults of `npm run backtest:baselines`). A baseline with fewer seeds has a noisy 95th percentile, and a chosen master seed would let a caller shop for an easy one.
- The score is compared with the 95th percentile itself, not the top of its Monte Carlo interval. The interval is in `score.json` (`threshold_ci95`) for a reader to judge a close call.

### The doubled-cost run and the random entry of a walk-forward

A walk-forward is scored by its own commands, not by `npm run eval:score`: its doubled-cost run doubles fees and
slippage and leaves funding alone, re-runs only each fold's selected parameter set, and its random entry is stitched by
seed across the test runs for both entry models (primary and entry-cost bound). See
[eval-leaderboard.md](eval-leaderboard.md), "The stitched score", and `docs/backtest-walkforward.md`, "The doubled-cost
run". The floors are the ones above; only their inputs are made differently.

### The doubled-cost run

`--costs2x` names a second run folder: the same configuration with fees, slippage and funding doubled. The score checks that it really is that: every config field except `broker` is identical (same window, data, timeframes, engine settings), and `makerFee`, `takerFee`, `slippageTicks` and `fundingRate8h` are exactly twice the first run's resolved values, with the fill rules unchanged. A cheaper second run is refused. Its trades are held to the same out-of-sample periods and scored the same way.

## Eligibility

`eligible` is true only if every floor passes and every check below passes. A missing or unverifiable input is a failed check, never a pass by default. A run that is not eligible still gets its score computed and shown, with the reasons.

| Check | What it verifies |
|---|---|
| `run_hashes` | The manifest's hashes of the config, ledger, order record, decision record and data manifest match the files |
| `trial_finished`, `trial_ledger_intact` | The run's trial is in the trial ledger and finished, for the same run id, config hash and trade-ledger hash, and the ledger only grows from its committed copy (`HEAD`) |
| `holdout_untouched` | The run window is a valid pair of dates, it and every out-of-sample period end before the holdout starts, and the holdout access log verifies and extends its committed copy (`HEAD`) |
| `out_of_sample_declared`, `out_of_sample_inside_run` | At least one period is declared, and each lies inside the run's replay window |
| `baselines_present`, `baselines_match_run` | `baselines.json` exists and was made from this run (run id, config and ledger hashes) |
| `costs2x_supplied`, `costs_doubled_config`, `costs2x_*` | A doubled-cost run was given, is the right run, and itself passes the run checks above (named with the `costs2x_` prefix) |
| `bars_loaded` | The 1-minute bars could be read again, so a trade still open at the end of the run is marked and counted |
| `trial_family_recorded` | The run names a `family`, so the tries behind its score can be counted |
| `all_trades_have_r` | No out-of-sample trade lacks an R multiple. A run cannot drop trades it cannot measure |
| `metrics_match_trade_log` | When `metrics.json` is present, it describes this trade log |
| `default_thresholds` | The thresholds are the defaults |

The score reads trades from the run's ledger itself, as the baselines do. It writes nothing but `score.json`.

## Using it

1. Run the backtest over the out-of-sample window (the config's `from` and `to` are the window; warm-up data before it is loaded for you). The window must end before the holdout. Give the run a `family`.

   ```bash
   npm run backtest -- --config my-variant.json
   ```

2. Make its baselines with the defaults. Do not pass `--seeds` or `--seed`.

   ```bash
   npm run backtest:baselines -- runs/<run id>
   ```

3. Run the same config again with fees, slippage and funding doubled. Write the doubled fees out in `broker`; `baselines.json` shows the fees the first run used under `settings`.

4. Score it:

   ```bash
   npm run eval:score -- runs/<run id> --oos 2022-01-01..2025-12-01 --costs2x runs/<2x run id>
   ```

   `--oos FROM..TO` takes UTC dates (`2022-01-01`) or date-times with a zone, `TO` exclusive. Repeat it for several periods.

The command prints the summary and each floor, and writes `score.json` into the run folder. Exit codes tell scripts the three outcomes apart:

| Code | Meaning |
|---|---|
| 0 | Eligible |
| 1 | Every input verified, but a floor failed: the edge is not good enough yet |
| 2 | An input is missing or does not verify, or the folder cannot be read. Fix the input |

`score.json` holds `status` (`eligible`, `ineligible`, `input_error`), `eligible`, `score`, the one-line `summary`, `floors`, `checks`, `reasons`, `warnings`, the sample counts, the bootstrap details, the doubled-cost figures, the hashes of what it was made from (`inputs`) and the number of trials the ledger holds for the family (`trials`). The file is overwritten on every call: when the run folder cannot be read at all, or the command line is wrong but names a run folder, it holds `status: input_error` and `eligible: false`, so an old verdict never stands. Exit code 2 means any earlier `score.json` is not current.

### Using the score correctly

- Climb the `score`, never the expectancy. A change that raises expectancy and widens the spread can lower the score.
- Read `min_detectable_edge_r` beside the score. An expectancy no larger than it is a result the sample cannot tell from zero.
- Decide the out-of-sample window before you run. Do not move it after seeing a score.
- Do not tune on the out-of-sample window. Tune on earlier data and score on later data.
- Every run you make is a trial in the ledger, kept or thrown away. The score does not yet correct for how many you made.
- A run that fails a floor is fixed by a better strategy, not by a different window, seed, cost setting or threshold. Those are refused or recorded.

## What the score does not protect against yet

- **Selection among many variants.** The best of many tries looks good by luck, and the score is not adjusted for it. The ledger counts the tries and `score.json` reports the count. The correction (deflated Sharpe ratio, probability of backtest overfitting, the SPA test) is computed separately per family by `npm run eval:stats` ([eval-stats.md](eval-stats.md)); combining it with the score is the leaderboard's promotion rule ([eval-leaderboard.md](eval-leaderboard.md)). A high score from a family with hundreds of trials is weaker evidence than the same score from a family with ten.
- **The out-of-sample claim.** The score takes the caller's word on which data was not used for tuning. It checks the periods against the run window and the holdout, and the baseline check forces the periods to be the whole run, but nothing records which data a parameter was tuned on. The walk-forward task (later) runs the folds itself.
- **Choosing the window.** The ledger records each run's window, so trying many windows shows up as many trials. It is not yet penalised.
- **Regime change.** A lower bound over the past says nothing about a market that changes. The year floor limits the damage from one regime, no more.
- **The simulated broker's known biases.** Stops trigger on trade price, not mark price; there is no queue model, partial fill, margin or liquidation; funding is zero unless the config sets it, which flatters longs when funding is positive; fees are assumptions until the instrument record is checked. The doubled-cost floor is the guard, and it is a blunt one.
- **Dependence beyond a week.** Weekly blocks assume trades more than a week apart are independent. A strategy with serial dependence over months gets an interval that is too narrow.
- **Tail concentration.** A few huge winners can carry a result. `metrics.json` reports the share of total R from the best 5% of trades; there is no floor on it.
- **A hand-edited `baselines.json`.** The scorer binds it to the run by run id, config hash and ledger hash, and records its sha256, but does not recompute the random-entry 95th percentile or the seed count. The leaderboard does not recompute them either: it trusts a score card's copy of these figures ([eval-leaderboard.md](eval-leaderboard.md), "Inputs"). The same holds for the run folder itself: the hashes prove the files agree with each other, not that the engine produced them.
- **Only `scoreRunFolder` is the verified path.** The pure `scoreRun` trusts the checks it is given; the leaderboard never reads `score.json`: it recomputes the score with `scoreRun` from a score card's trades, which it checks against the ledger's R hash.
- **A hand-edited `score.json`.** It is an output, not a proof. The score card writer copies only its periods, run ids and check results from it; the leaderboard re-derives the periods' bounds and trusts the check results ([eval-leaderboard.md](eval-leaderboard.md)).
