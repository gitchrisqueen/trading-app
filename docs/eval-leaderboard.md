# Leaderboard and the promotion rule

Agents on several machines run strategy variants and benchmarks. The leaderboard is the one place that says, for
everything tried, how it scored and whether it may go forward to the go/no-go run. The leaderboard is generated
locally from committed inputs and both output files are git-ignored.

The leaderboard joins the profit score ([eval-profit.md](eval-profit.md)), the
overfitting statistics ([eval-stats.md](eval-stats.md)), the trial ledger ([eval-trials.md](eval-trials.md)) and the
walk-forward runner ([backtest-walkforward.md](backtest-walkforward.md)). Backtest evaluation only: nothing here places
an order or talks to an exchange, and nothing reads the holdout.

**Eval code and strategy code never change in the same PR.** A PR that changes this file's rules, the score, the
statistics or their thresholds changes no strategy or engine code, and the other way round.

## Files

| Path | What it is | Who writes it |
|---|---|---|
| `eval/leaderboard/leaderboard.json` | Generated JSON (git-ignored) | `npm run eval:leaderboard` only |
| `eval/leaderboard/leaderboard.md` | Generated Markdown (git-ignored) | `npm run eval:leaderboard` only |
| `eval/cards/<trial id>.json` | A run's score card | `npm run eval:card -- runs/<run id>` |
| `eval/cards/wf_<16 hex>.json` | A walk-forward's score card | `npm run eval:card -- --walkforward walkforward/<id>` |

Code: `src/backtest/leaderboard.js` (pure: binds cards to the ledger, scores, applies the promotion rule, renders),
`src/backtest/scorecard.js` (reads run folders, writes cards), `scripts/eval/leaderboard.js` and `scripts/eval/card.js`
(the commands). Tests: `__tests__/eval.leaderboard.unit.test.js`, `__tests__/eval.scorecard.unit.test.js` and the
check, `__tests__/eval.leaderboard.check.unit.test.js`.

```bash
npm run eval:leaderboard                      # generate both files locally
npm run eval:leaderboard -- --check           # verify determinism and ledger counts without writing files
npm run eval:leaderboard -- --out <dir>       # write both files to another folder
```

## Reading and checking the board

Run `npm run eval:leaderboard` and open the local `eval/leaderboard/leaderboard.md`.
Trial PRs commit the ledger and any score cards. Generated files are outside the PR, so trial PRs cannot conflict on
the leaderboard.

The CI test generates both files twice in memory and compares their bytes. It checks that the board counts every
ledger record and pins counts, statistics and a promotion outcome on a synthetic fixture. The top-level started
count covers `started` records, with amendments counted separately. The `--check` command verifies determinism
and ledger counts without writing either file. It has no caller in CI: it is a manual tool, and the Jest test is the
CI control.

**What CI no longer catches.** Until PR #268 a CI test compared the committed board with a regeneration, so it failed
on a hand-edited board, a removed entry, and a ledger file or card added without a regeneration, and the committed
board carried the head hash of every ledger file for review. No committed copy exists now, so none of that is checked
by CI. The generated-twice and count checks are self-consistency checks: they cannot see a removed ledger line, a
removed card or a changed head hash. The only detection of a removed or rewritten ledger or card is
`npm run eval:trials -- --against origin/master`, which a reviewer or the merge lane runs by hand on any PR that
touches `eval/`; no workflow runs it yet.

To roll this back, revert PR #268 and run `npm run eval:leaderboard`: the restored committed files are stale until
regenerated.

## Publishing

CI does not publish the leaderboard yet. Use `--out <dir>` to prepare both files for an artifact or release notes.

## Inputs: what the generator re-derives and what it trusts

The generator reads three things, all committed: the trial ledger (`eval/trials/`, through the ledger's own
functions; a ledger that does not verify stops it), the score cards (`eval/cards/`), and the holdout start date
(`eval/holdout.json`; only the date, never holdout data). It never reads a run folder: run folders are git-ignored and
CI has no market data.

A **score card** carries into the repo what the leaderboard needs from the run folders and cannot get from the ledger.
`npm run eval:card` writes it on the machine that has the runs. What the generator does with each part:

| Part of a run card | Re-derived or trusted |
|---|---|
| The card as a whole | `card_sha256` must match its content (catches a careless edit; anyone can recompute it, so it is not a signature) |
| Trial id, run id, family | Re-derived: the trial must be a finished, non-walk-forward trial of the ledger with that run id and family. A card is named after its trial id |
| R multiples of the trades, and their count | Re-derived: the count and the sha256 of the R series in exit-time order must equal the ledger's `n_trades` and `r_sha256` for that trial. The score, the bootstrap, the drawdown, the year shares and the trade count are then recomputed from the card with `scoreRun` |
| Entry and exit times of the trades | Trusted. The ledger hash covers only the R values in exit-time order: entry times are not bound at all, and exit times are bound only by their order. Which weekly block each R falls in (the bootstrap behind the score, the weekly-block floor) and which trades fall inside the out-of-sample periods therefore rest on the card writer |
| The doubled-cost run's trades | Re-derived the same way against its own trial. The doubled-cost config is re-checked from the two ledger records (`costsDoubledCheck`) |
| Out-of-sample periods | Re-derived: they must lie inside the run window and the run and every period must end before the holdout start (from the ledger and `eval/holdout.json`) |
| Random-entry baseline: 95th percentile, its interval, seed count, master seed, the strategy figures it was made on, the weekly series | Trusted. Bound to the run by run id and trade-ledger hash and recorded with the sha256 of `baselines.json`, but not recomputed (that needs the bars). The score's own baseline floor still checks that it was made on exactly the scored trades, with 1,000 seeds and master seed 1 |
| Whether the random-entry baseline applies (`random_entry_applies`, with `random_entry_reason_code` and `random_entry_reason` when it does not) | Copied by the card writer from `baselines.json` before it reads `random_entry`. When it is not `true` (a run with no R trades, or an older `baselines.json` without the field), the card carries no random-entry figures and the reason; the generator refuses a card whose figures and flag disagree, passes no baseline to `scoreRun`, so `floor_random_entry_baseline` fails, and the row's note gives the reason |
| The writer's checks (`run_hashes`, `bars_loaded`, `baselines_match_run`, `trial_ledger_intact`, the `costs2x_` checks, and the rest of `REQUIRED_WRITER_CHECKS`) | Trusted. Each must be present and passed; a missing or failed one fails the entry's inputs |

A walk-forward card holds one fold per test trial of the walk-forward, each with that test run's trades, checked
against the test trial's R hash. Its out-of-sample periods are the test windows the ledger implies
(`testWindows` in `src/backtest/walkforward-trials.js`), never a value from the card.

### Walk-forward cards: the doubled-cost run and the stitched random entry

A walk-forward card may also carry the evidence for two floors (issue #173, pre-registration section 4A, criteria A6
and A7). Each part is optional. A card with neither still verifies, and its `floor_costs_doubled` and
`floor_random_entry_baseline` fail closed ("no 2x-cost run supplied", "no baselines supplied"). A part that is present
must match the ledger, or the whole card is **refused**:

| Part of a walk-forward card | Re-derived or trusted |
|---|---|
| `costs2x`: one doubled-cost trial per fold that traded, with its trades | Re-derived. The card must name the walk-forward's doubled-cost family (`<family>-costs2x`), list exactly the folds that traded, and name for each a finished trial of that family whose purpose (`costs2x of walk-forward <id> config <12 hex>: fold k/F, candidate cNN`) names this walk-forward, this fold and the candidate the fold's test run used, over the fold's test window. The trades must match the trial's count and R hash, as every card's trades do. A fold that is missing, listed twice, or named by another fold's trial refuses the card |
| The doubled-cost config | Re-derived from the two ledger configs, as the check `costs2x_config_rederived`: the doubled trial must equal its test trial in every setting but the maker fee, the taker fee and the slippage ticks, which must be exactly doubled (`makerFee` x 2, `takerFee` x 2, `slippageTicks` x 2), with the funding rate unchanged, the same data hashes (`data`) and the same code commit. A failure fails the entry's inputs, not the card |
| `baselines`: the stitched random entry | Bound to the ledger, not recomputed. It must name every fold that traded with that test trial's id, run id and trade-ledger hash, and for each the count of scored trades it matched, which must equal the count the card's own trades give for that fold, so the baseline is tied to the sample that is scored. Its figures (the 95th percentile of each entry model, the seed count, the master seed, the strategy figures) are trusted, with the sha256 of `stitched-baselines.json`. The score's own baseline floor checks that they were made on exactly the scored trades with 1,000 seeds and master seed 1, and that the strategy's mean R is above the 95th percentile of **both** models |
| `halts`: the risk-limit halts in test windows, and the sha256 of the log they were read from | Trusted (the log is not committed). Any halt in a test window fails `floor_max_drawdown` with the limit and fold (pre-registration section 1). A `stuck-handler` halt cannot be on a card: the scoring command refuses it |
| `writer_checks`: the checks `npm run eval:stitched-score` made (`WF_REQUIRED_WRITER_CHECKS`) | Trusted. Each must be present and passed when the card carries any of the three parts above; a missing or failed one fails the entry's inputs |

**The two floors, for a walk-forward.** `floor_costs_doubled` (A6) is the profit score of the stitched doubled-cost
trades, at or above 0, on the same out-of-sample split as the main score. `floor_random_entry_baseline` (A7) needs the
strategy's mean R above the 95th percentile of the random entry for **both** entry models, each stitched by seed (see
"The stitched score" below). A single run's card carries one model only and never reaches promotion, so for a single run
the floor checks the primary model alone, as before.

### The stitched score

Two commands make the evidence on the machine that has the runs. Every id, writer and log path is the one section 9 of
the [pre-registration](go-no-go/preregistration.md) fixes. The commands have no option for the seed count, the master
seed, a threshold or a cost multiplier.

```bash
# 1. The doubled-cost re-run: the selected parameter set of each fold, on that fold's test window, at doubled fees and
#    slippage. At most one run per fold, no training run, no new selection; a flat fold stays flat.
timeout --signal=TERM 4h node --max-old-space-size=12000 scripts/backtest/walkforward-costs2x.js \
  walkforward/gng-<name>-a1 --id gng-<name>-costs2x-a1 --writer gng-<name>-costs2x \
  > gng-logs/<name>-costs2x-a1.log 2>&1

# 2. A1 to A7 on the stitched out-of-sample trades, with the stitched random entry
timeout --signal=TERM 4h node --max-old-space-size=12000 scripts/eval/stitched-score.js \
  walkforward/gng-<name>-a1 --costs2x walkforward/gng-<name>-a1/costs2x/gng-<name>-costs2x-a1 \
  --log gng-logs/<name>-a1.log --out stitched-score --id gng-<name>-score-a1 --writer gng-<name>-score \
  > gng-logs/<name>-score-a1.log 2>&1

# 3. The card, then the leaderboard
npm run eval:card -- --walkforward walkforward/gng-<name>-a1 --score stitched-score/gng-<name>-score-a1 \
  --costs2x walkforward/gng-<name>-a1/costs2x/gng-<name>-costs2x-a1
npm run eval:leaderboard
```

(`npm run backtest:walkforward-costs2x` and `npm run eval:stitched-score` run the two scripts; give Node the heap flag
directly for a multi-year run, as for the other commands.)

Pass the doubled-cost file or its enclosing folder to `--costs2x`. The version 1 `walkforward-costs2x` document binds
the completed result to the source config and fold hashes. The score card checks the file and its run folders with
the risk-based reader before it records the trades. See [The doubled-cost file](eval-risk.md#the-doubled-cost-file)
for fields and checks.

The doubled-cost command accepts `--config <12 hex>`, `--quiet` and `--allow-dirty` alongside the walk-forward
folder, `--id` and `--writer`. It reads the finished walk-forward folder and checks every test run manifest against
the trial ledger before starting any run. Each traded fold adds a trial of family `<family>-costs2x` and a folder
under `costs2x/<id>/runs/` in the walk-forward folder. The command writes `progress.json` beside `runs/`, then
writes `costs2x.json` after every fold finishes. A failed run leaves progress and any completed runs.

The stitched-score command accepts `--out <dir>` and `--config <12 hex>` alongside the arguments shown above. Pass
the walk-forward's own log from a run with fold logging enabled. The scorer checks the fold count and requires the
training lines and either a test line or a flat line for each fold. It reads both sets of runs, `costs2x.json` and
each test window's 1-minute bars through the holdout guard with purpose `research`.

The verdict at `<out>/<id>/score.json` lists A1 to A7 and records the input file hashes.
`<out>/<id>/stitched-baselines.json` records the baseline figures. Both files record `--writer`. The command writes
no trials. Exit 0 means all criteria passed, 1 means the inputs verified and a criterion failed, and 2 means an
input failed to verify. An incomplete walk-forward, mismatched `costs2x.json` or `stuck-handler` halt stops the
command before it writes the verdict and baselines. Other verification failures appear in the verdict.

**What A1 to A7 are, on the stitched out-of-sample trades** (the trades of every test run that entered and exited inside
its test window; a trade still open at the end of its window is marked to market there and is not scored, as for every
walk-forward score):

| # | In `criteria` | What it computes |
|---|---|---|
| A1 | `profit_score` | The lower bound of the 95% weekly block bootstrap of mean R (10,000 draws, seed 1, capped at the mean), above 0 |
| A2, A3 | `min_trades`, `min_weekly_blocks` | At least 100 trades and 30 weekly blocks |
| A4 | `max_drawdown` | At most 20% at 1% fixed-fraction risk, not ruined, **and no risk-limit halt in any test window** (read from `--log`) |
| A5 | `year_concentration` | The best calendar year carries at most half of the total R, with total R above 0 |
| A6 | `costs_doubled` | The same score on the doubled-cost trades, at or above 0 |
| A7 | `random_entry_baseline` | Mean R above the 95th percentile of the stitched random entry, for the primary market entry and for the entry-cost bound |

**The stitched random entry.** For each test run the command builds the random-entry profile of the scored trades of
that window (trade count, side mix, stop distances and targets in price-R, the longest completed holding time as the
time limit) and draws 1,000 seeds from master seed 1 (`deriveSeeds` of `src/backtest/baselines.js`, the same seeds in
every run). Seed s of the stitched baseline is the total R over the total trades of seed s in every test run: a pooled
mean, not a mean of run means. The 95th percentile is taken over the stitched seeds. A random trade still open at the end
of the window is not counted, as the scored sample does not count the strategy's. Both models use the base run's costs
(not the doubled costs): `random_entry` is the market entry of `docs/backtest-baselines.md` and `entry_cost_bound` the
maker-open entry that bounds the entry-cost gap. A test run with no scored trade adds nothing; a flat fold has no run.
The formulas are those of `baselines.js`; `src/backtest/stitchedscore.js` only stitches them.

A card that does not verify is **refused**: it is listed under "Refused score cards" with the reason, the entry it
names says its card was refused, and it is never scored, never promoted and never dropped. A card file whose name is
not `tr_<16 hex>.json` or `wf_<16 hex>.json`, or that is not a plain file, is refused the same way, and is never
followed or opened as a path built from its content.

## Entries and the same scoring for every entry

The leaderboard reports `distinct_configurations` across the merged ledger, the historical raw tally
`new_trials` (starts and amends minus ledger repeats), and `duplicate_records` (raw minus distinct).
The family table reports the same counts per family. B1 floors N at the candidate's parameter-set
count (C for a walk-forward). The effective number of trials is reported separately.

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

An amend adds zero configurations when its known `config_hash` or `run_id` matches a recorded
trial in its family. Each other amend adds one, including a match on `param_hash` alone.
Amends enter the raw tally and supply no observation to V or column to PBO or SPA.

Each V pool takes one weekly Sharpe ratio per configuration from its earliest eligible record
in merged start order with a varying series. The `all_windows` pool allows plain runs and all
walk-forward windows. The `one_per_set` pool allows plain runs and each walk-forward candidate's
widest usable training window per configuration. Use the larger sample variance. Stats rejects
a pool with more configurations than N with `TRIALS_UNDERCOUNTED`.

The family's plain-trial PBO and SPA use the earliest finished record with a usable weekly series for each
configuration in merged start order. Later usable records of the same configuration are counted in the
family table's duplicate candidate records and in each statistic's JSON `duplicate_records`.

The rows ("entries") are of two kinds, and every row says which it is (`out_of_sample`):

| Kind | Out-of-sample | Statistics beside it |
|---|---|---|
| A walk-forward (one per id and config hash) | `stitched_test_windows`: the stitched test windows are out-of-sample by construction (the parameters were chosen on the training windows only) | The walk-forward's own (`walkForwardStatistics`): DSR of the stitched series, PBO over the candidates' last-fold training windows, SPA against random entry; its status (`complete`, `incomplete`, `ambiguous`) and `flat_folds` |
| A finished trial that is not a walk-forward window (every one, repeats included) | `declared_not_proven`: the run's periods are the caller's word; nothing records which data a parameter was tuned on | The family's (`ledgerStatistics`): PBO and SPA over the family's plain trials; DSR for the family's best weekly Sharpe ratio only (other rows say `not_family_candidate`) |

Failed, abandoned and amended trials have no metrics. The leaderboard reports their counts and amend reasons.
A benchmark with no R trades has a ledger trade count of 0. Older records without weekly return on equity
cannot be scored on that basis.

Every scored entry is scored by the same function, `scoreRun` in `src/backtest/score.js`, at `DEFAULT_CONFIG`: the rank
key is the profit score, the lower bound of the weekly block bootstrap of out-of-sample expectancy in R, net of costs.
An entry with no verified card is shown as **not scored** with the reason.

**Ranking:** promoted entries first, then out-of-sample entries, then by score (highest first; not scored last), then
by entry id. The entry id is a trial id or a hash of family, walk-forward id and config hash, so a name cannot buy a
place in a tie.

### The columns

| Column | Meaning |
|---|---|
| Rank | Position in the order above |
| Entry | Trial id, or `wf_` and 16 hex digits of the walk-forward's family, id and config hash |
| Status, Flat folds | The walk-forward's status and the folds with no test trial |
| Score (R) | The profit score, or `not scored (card missing \| refused)`, or `not defined` (fewer than two weekly blocks) |
| Trades, Ledger trades | Out-of-sample trades scored; for a single run, the ledger's trade count |
| Floors failed | The profit score floors that failed (`none` when all passed) |
| DSR, PBO, SPA p | The value and `pass` or `FAIL`, or `n/a (<reason>)` when it cannot be computed |
| Promoted, Not promoted because | `yes`, or the list of promotion conditions that failed |
| Purpose, Note | The ledger's purpose (free text, escaped) and any note |

Free text from committed files (purposes, family names, amend reasons, refusal reasons) is escaped before it reaches the
Markdown file: line breaks and control characters become spaces, `& < >` become entities, and every Markdown mark
(`| [ ] ( ) * _ \` # ! : .` and the rest) is backslash-escaped, so it cannot add a column or a row, open a link, an
image or HTML, and it is cut at 160 characters. The JSON file holds the text unchanged.

## The promotion rule

`promotionDecision` in `src/backtest/leaderboard.js` is one pure function. An entry is **promoted** (eligible for the
go/no-go run) only if every condition holds. Every other entry gets the list of what failed or could not be computed.
A missing or uncomputable input fails its condition: nothing becomes eligible because an input was missing. There is no
manual override and no provisional promotion.

| Condition | Needs | Source of the threshold |
|---|---|---|
| `out_of_sample` | The entry is a walk-forward: its stitched test windows | This rule (see Decisions) |
| `walk_forward_complete` | Every training and test window finished, none run twice | `groupWalkForwards` |
| `last_fold_traded` | The last fold has a test trial | This rule (see Decisions) |
| `score_card` | A score card that verifies against the ledger | This rule |
| `inputs_verified` | Every check on the card and its runs passed | `scoreRun` checks and the writer's checks |
| `score_above_zero` | Profit score > 0 R | Plan section 6, go/no-go criterion 1 (`SCORE_MIN_EXCLUSIVE`) |
| `floor_min_trades`, `floor_min_weekly_blocks`, `floor_max_drawdown`, `floor_year_concentration`, `floor_costs_doubled`, `floor_random_entry_baseline` | Every profit score floor passes | `DEFAULT_CONFIG` in `src/backtest/score.js`; the list is read from `scoreRun` itself |
| `deflated_sharpe` | DSR >= 0.95 | `THRESHOLDS.dsr_min` in `src/backtest/overfitting.js` |
| `backtest_overfitting` | PBO <= 0.25 | `THRESHOLDS.pbo_max` |
| `spa_random_entry` | SPA consistent p <= 0.05 against random entry | `THRESHOLDS.spa_p_max` |

**What promotion means:** eligible for the one go/no-go run that reads the locked holdout. **What it does not mean:**
evidence of profit. Every figure on the leaderboard is from the research period, and the best of many tries looks good
by luck. The go/no-go run decides, and live trading stays the owner's decision. Both files print this.

**What can be promoted.** Single runs are never out-of-sample by this rule. A walk-forward is promoted only with a card
that carries the doubled-cost run and the stitched random entry (see "The stitched score"): without them its
`floor_costs_doubled` and `floor_random_entry_baseline` fail, because a gate that cannot check a floor must not open.
At the time of writing, the repository has no walk-forward card and the generated board promotes no entry.

## How to add a result

1. Run the backtest or walk-forward through the ledger as usual ([eval-trials.md](eval-trials.md)).
2. For a single run, score it ([eval-profit.md](eval-profit.md)): make its baselines, run it again at doubled costs
   (the doubled-cost run folder must sit beside the run folder, in the same `runs/` folder), then
   `npm run eval:score -- runs/<run id> --oos FROM..TO --costs2x runs/<2x run id>`.
3. Write the card: `npm run eval:card -- runs/<run id>`, or `npm run eval:card -- --walkforward walkforward/<id>` (add
   `--config <12 hex>` when two walk-forwards share an id). For a walk-forward that can be promoted, first make the
   doubled-cost run and the stitched score ("The stitched score"), then add
   `--score <score folder> --costs2x <file or folder>`. The command refuses a run whose bars cannot be read, a name
   that leaves its folder, a card holding a local path, and replacing an existing card with other content unless you
   pass `--replace` (the change then shows in the PR).
4. Commit the ledger file (`eval/trials/<writer>.jsonl`) and any score card in the PR.
5. To review the result locally, run `npm run eval:leaderboard` and open the generated Markdown.

A card is optional: a trial with no card is still on the leaderboard, as not scored.

## What the leaderboard cannot tell you

- Whether a strategy is profitable. Only the go/no-go run on the locked holdout says that.
- Anything about trials that never reached the committed ledger, or about a run made outside it and never amended.
- Whether a card's trusted parts are honest: the random-entry figures, the halts and the writer's checks come from run
  folders and a log that are not committed. The trades' R values are checked against the ledger; a run folder is not.
- Whether trades without an R multiple were left out of a card: the ledger's R hash covers only the trades with one.
- Whether a card's trade times are the run's: the ledger's R hash binds the R values and their exit-time order, not the
  times, so the weekly blocks and the out-of-sample split rest on the card writer.
- Whether a single run's declared out-of-sample periods were really unseen, which is why such a run is never promoted.
- Whether a flat last fold of a walk-forward was really flat or a run stopped early (the ledger cannot tell them apart),
  which is why a flat last fold blocks promotion.
- Selection beyond what N counts: the statistics correct for the tries the ledger records, nothing else.
- Whether ledger lines or whole ledger files were removed after they were committed. The count check uses the
  current ledger, so a shortened ledger can pass with a smaller N. The reviewer or merge lane runs
  `npm run eval:trials -- --against origin/master` on every PR that touches `eval/` ([eval-trials.md](eval-trials.md)).
- Whether the PBO and SPA tests count every comparable try. They are scoped by the family label the writer chooses, and
  SPA only takes walk-forwards of that family over the same weeks as models: a writer who puts each walk-forward in its
  own family, or runs it over different weeks, shrinks the SPA model set. Only the deflated Sharpe ratio (ledger-wide
  N) does not depend on the label. Pooling SPA models across families is issue #191.

## Decisions

Readings made where the plan is silent. Where two readings were defensible, the one less likely to promote a lucky
strategy was taken.

| Decision | Reason | To undo |
|---|---|---|
| Only a walk-forward's stitched test windows are out-of-sample; a single run is never promoted | A single run's periods are the caller's word; the walk-forward chooses parameters on training windows only | Accept `declared_not_proven` in the `out_of_sample` condition |
| A flat last fold blocks promotion | The ledger cannot tell it from a run stopped before its last test window | Drop the `last_fold_traded` condition |
| The score must be above 0 (plan section 6 criterion 1) in addition to the floors | No floor requires the score itself to be above 0; criterion 1 asks for a 95% lower bound above 0 | Remove `score_above_zero` |
| Every finished plain trial is a row, repeats included; the scored card is the one for that trial | Choosing one trial per parameter set would let a writer choose which run to show | Group rows by `param_hash` |
| DSR for a plain row only when it is the family's candidate | `ledgerStatistics` computes the DSR for the family's best weekly Sharpe ratio, the one a selection would pick | Call `deflatedSharpe` per row |
| Cards bind to the ledger through the R hash; the random-entry figures and the writer's checks are trusted | Run folders and bars are not in the repo; recomputing the baseline needs the bars | Commit the baseline inputs or run baselines in CI |
| A walk-forward's doubled-cost runs are their own family (`<family>-costs2x`), with a purpose that is not a walk-forward purpose | Plain trials of the walk-forward's own family would become columns of its PBO and SPA statistics and change them; the pre-registration does the same for the benchmark twins |
| A walk-forward's doubled-cost run doubles fees and slippage and not funding | The pre-registration: funding comes from a history series that the run config cannot scale. `score.js` still doubles a constant funding rate for a single run's doubled-cost run |
| A walk-forward's random-entry profile is that of the scored trades of each test window, and open random trades are not counted | The baseline then matches the scored sample in trade count and side mix, and the strategy figure on the card is the scored one; a trade still open at the end of a window is not scored for the strategy, so it is not counted for the random runs either |
| A halt in a test window fails the drawdown floor; a `stuck-handler` halt stops the scoring | Pre-registration section 1: a halt means trades after it are missing, and a `stuck-handler` halt is an infrastructure stop handled by the re-run rule |
| Numbers in the JSON are rounded to 12 significant digits | A last-bit difference in a math library between machines must not make the check fail | Remove the rounding in `canonical` |
| Ties ranked by entry id, a hash | A chosen name cannot buy a place in a tie. The family name still scopes PBO and SPA (see "What the leaderboard cannot tell you"; issue #191) | Change `compareEntries` |
