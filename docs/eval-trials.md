# Trial ledger

Automated agents will run many strategy variants and parameter sets against the same history and keep the best. The best of many tries looks good by luck alone. The standard corrections (deflated Sharpe ratio, probability of backtest overfitting, reality-check tests) all need one input that is easy to lose: an honest count and description of every trial that was run, including the ones that were thrown away. The trial ledger is that record.

This is the "hash-chained trial ledger that the harness writes before it returns any result" overfitting control in section 8 of [the strategy alignment plan](plans/strategy-alignment-plan.md). It sits next to the holdout lock ([eval-holdout.md](eval-holdout.md)), which controls which data may be read; the ledger controls how many looks were taken at the data that may.

## The rule

**A backtest cannot return a result unless its trial was written to the ledger first.** `npm run backtest` (`scripts/backtest/run.js`) does this in order:

1. Check the run id, the family and the code identity. Refuse if the ledger does not verify, if the config has no `family`, or if the working tree is dirty (unless `--allow-dirty`).
2. Create the run folder, then append the `started` record. Only the data manifest has been read (for its hashes); no bar has been loaded or replayed.
3. Replay. On success append `finished`; on any error write `error.json` and append `failed`.

`runFromConfig` has no way to run without a trial: a call with no `trial` throws `NO_TRIAL`.

## What counts as a trial

One call of the run command is one trial, whatever happens to it: a run that finishes, one that fails (a bad range, a warm-up error, a crash in the engine) and one that dies with nothing after `started` (the process is killed, the disk fills). The last kind is an **abandoned** trial and still counts. Re-running a config does not undo the earlier run: it is a **repeat** and is counted separately.

A change to anything that can change a result is a new trial: a rule or sizing mode switch (`contextRules`, `sizingMode`), a broker or cost setting, the timeframes, the instrument, the date range, or the code. Tuning by hand and then running only the best one is the failure the ledger exists to make visible; run every variant you try through the command.

## Portfolio runs

`npm run backtest:portfolio` ([backtest-portfolio.md](backtest-portfolio.md)) runs several legs, each one instrument on
one timeframe set. The rule for the ledger:

- **Every leg is its own trial**, with its own `started` record holding its own instrument, timeframes, costs,
  instrument spec and data hashes. The portfolio itself is not a trial, and its pooled result is not recorded as one:
  it is derived from the legs' trials. So a portfolio of N legs adds N trials to the count. A leg's purpose ends with
  `[portfolio <id>, leg <i> of <N>: <instrument> <preset>]`. All legs share the config's `family`.
- **Every leg is checked before the first replay**: config, instrument, a free run folder, the holdout range including
  the warm-up, data that reaches the warm-up start, a clean tree and a ledger that verifies. One failing check refuses
  the whole portfolio and writes nothing. A bad leg 3 cannot leave legs 1 and 2 run and the rest missing.
- **The legs run one after another, in config order**, through the same code as a single run, so each `started` record
  is written before that leg's data is read. A leg that fails while it runs gets its `failed` record, and the other legs
  still run. The command then exits 1, and no pooled figure is computed.
- **Fixed order and run ids** (`<id>-<leg number>-<instrument>-<preset>`): the same portfolio config gives the same set
  of trials. Running it again is a repeat of each leg, counted as such.
- The pooled trade count is not a count of independent trials or of independent trades: correlated legs (BTC and ETH,
  or one instrument on two timeframe sets) overstate it. See "Pooling" in [backtest-portfolio.md](backtest-portfolio.md).

## Families

`family` is required in the config. It names the strategy variant a trial belongs to, so that statistics can compare like with like (a probability of backtest overfitting is computed over the parameter sets of one family). Rules:

- Lower case letters, digits, `.`, `_` and `-`, starting with a letter or digit, at most 64 characters.
- One family per hypothesis, named after the plan's variant id and a short slug: `zone-baseline`, `v02-slow-trend`, `v03-zone-break`, `v05-tsmom`. All the parameter sets you try for that hypothesis share the family; a new hypothesis gets a new family.
- Do not rename a family to make its count smaller, and do not split one hypothesis across families so each looks small. The overall count across families is recorded too, and the statistics use it.
- `purpose` is free text (at most 500 characters): why this trial was run.

`family` and `purpose` are labels. They are accepted in the config file but are not part of the normalised config, so they do not change the config hash.

## How to run a variant correctly

```bash
git status                       # clean tree outside eval/trials/ (commit your change first)
npm run backtest -- --config my-variant.json
npm run eval:trials              # check the chain and see the counts
git add eval/trials && git commit -m "Trials for <variant>"
```

```json
{
  "family": "v02-slow-trend",
  "purpose": "gate zone trades on the 12-week trend sign",
  "data": {"manifest": "data/deribit/BTC-PERPETUAL/1/manifest.json"},
  "from": "2024-01-01", "to": "2025-01-01",
  "contextRules": "spec", "sizingMode": "spec"
}
```

- The ledger file is `eval/trials/<writer>.jsonl`. The writer defaults to the current branch name (characters other than letters, digits, `.`, `_`, `-` become `-`); pass `--writer <name>` on a detached checkout. Commit the file with the PR that reports the result.
- `--allow-dirty` lets a run go ahead on uncommitted code. It is recorded (`git.allow_dirty`, the changed paths, and a hash of the difference) and the trial is a repeat only of an earlier finished trial with the same config, commit, hash of the difference and data. Prefer committing.
- `--no-report` skips building the report at the end of the run. The trial then carries no metrics (`metrics_error` says so), which weakens the statistics: use it only for smoke runs.
- Never edit a ledger file by hand, and never delete a line. Add the files in the same PR as the code they ran.
- Records are committed to a public repo and can hold absolute paths (the data manifest path, an error message, changed file names). Run from a checkout whose paths you are content to publish, and put no secret or personal data in `purpose`.

## What a record holds

Every line is one JSON object ending with `prev`, the sha256 of the previous line of the same file (64 zeros for the first).

`started` (written before the replay):

| Field | Contents |
|---|---|
| `trial_id` | `tr_` and 16 hex digits of the sha256 of the writer, line number, config hash, commit and time: deterministic for fixed inputs |
| `time` | When the record was written. It is passed in, never read inside the ledger code |
| `git` | `commit`, `dirty`, `allow_dirty`, and when dirty the number of changes, up to 50 paths and `dirty_sha256` (a hash of the diff and the untracked files). `eval/trials/` is excluded, so writing the ledger never makes the tree dirty |
| `config`, `config_hash` | The normalised run config exactly as hashed by the run command |
| `params`, `param_hash` | The full engine parameters (every default written out, including each `legacy` or `spec` switch) and a hash of the parameters, costs, instrument, venue and timeframes. It ignores the date range and the data, so one parameter set tried over two periods keeps one hash |
| `instrument`, `venue`, `from`, `to`, `timeframes`, `timeframe_preset` | What was replayed. The preset is `daily`, `hourly`, `weekly`, `monthly` or `custom` (the timeframes themselves are always written out) |
| `costs` | The resolved broker settings (fill rule, penetration and slippage ticks, same-bar mode, gap fill, fees, funding, starting equity) and the instrument spec, so a default that changes later cannot change what an old record means |
| `data` | The data manifest's sha256 and the sha256 of each CSV file it lists, and for a run with `fundingHistory` the funding file's sha256 (`funding_sha256`) |
| `family`, `purpose` | See above |
| `repeat_of` | The earliest earlier finished trial with the same config hash, commit, hash of the uncommitted difference and data manifest hash, else `null`. The same config on different data is a new trial |
| `run_id`, `writer`, `seq`, `v`, `stage` | The run folder, the file, the line number, the record version, `started` |

`finished`: the same `trial_id`, `config_hash`, `run_id`, `ledger_sha256` (the broker ledger of the run), `wall_seconds`, a small `summary` (bars, fills, order requests) and `metrics`, the inputs the later statistics need from the run's trade log: `n_trades`, `mean_r`, `sd_r` (sample), `skew`, `kurtosis` (not excess), `sharpe_per_trade`, `r_sha256` (a hash of the R series) and `weekly_r` (net R by exit week, weeks starting Monday, from `week_start`). `metrics` is `null` with a `metrics_error` when the report could not be built.

`failed`: the same identifiers, `error` (`name`, `message`) and `bars_replayed`.

The run's own `manifest.json` and `error.json` carry `trial` (`trial_id`, `writer`, `family`), so a result can be matched to its record.

## Concurrency and merges

Two agents run trials on different branches and both add to the ledger. A single shared hash chain cannot merge: each branch extends the same last line, git merges the two text blocks, and the second block's first `prev` no longer matches the line before it. A `merge` record naming both parents would work, but someone has to write it at every merge, in an order that matters, which is the step most likely to be skipped or done wrongly.

The design is **one chain per writer**: `eval/trials/<writer>.jsonl`, each file its own hash chain, and a merged view computed from the set of files.

- Two branches write two different files (the writer defaults to the branch name), so a git merge never touches the same lines and never conflicts. The shared history is byte-identical on both sides and merges as a no-op. A test builds two diverging ledgers from one base and merges them.
- The merged view is a pure function of the set of files: every record, ordered by time, then writer, then line number. It does not depend on the order the files were merged in (tested).
- `repeat_of` is written by a writer that can only see the files in its own checkout. The merged view recomputes it over every file, so two writers who each ran the same config count as one new trial and one repeat; the recorded value stays in the table as `repeat_of_recorded`.
- A file name that is not `<writer>.jsonl`, a record whose `writer` differs from its file name, or a trial id that is not derived from its own writer and line (a line copied between files) fails verification, so a renamed or copied file cannot hide or duplicate trials.
- Two checkouts must not share one writer name: if they both extend the same file, the merged file stops chaining and fails verification. Use `--writer` to give each its own.
- Two runs of one writer in one checkout are serialised by a lock file (`<writer>.jsonl.lock`, git-ignored, replaced after 30 seconds if stale), so they cannot fork the chain. A `LOCKED` error that persists means a crash left the file: confirm no run is active, then `trash eval/trials/<writer>.jsonl.lock`.
- Writer names come from branch names, so `feature/x` and `feature-x` give one writer, and `Foo` and `foo` collide on a case-insensitive file system. The collision shows up at merge time as a chain that no longer verifies; give one of the checkouts a `--writer`.

## If the ledger does not verify

One broken file stops every run and `npm run eval:trials`, for every writer, because the count must be complete. The message names the file and line. The fixes below keep every complete record they can. Where a fix has to discard complete records, it says so, and the PR must name what was discarded (the file, how many records, the last head hash), because the trial count is then only a lower bound by that many and the statistics must say so.

| Message | Cause | Fix |
|---|---|---|
| `last line is not newline-terminated`, or `not valid JSON` on the last line | A kill or full disk tore the final write | Keep the complete lines. Copy the file aside (outside the repo), cut only the text after the last newline (a partial record, never a complete one), and run `npm run eval:trials`. If the last line is a whole valid record that only lacks its newline, add the newline instead. The partial text was a record whose write did not finish: a torn `started` means no replay began; a torn `finished` or `failed` leaves an abandoned trial that still counts. Restore the whole file from git (`git checkout HEAD -- eval/trials/<file>`) only when it is damaged anywhere else, and note that this discards its uncommitted trials. `npm run eval:trials -- --runs runs` then lists run folders the ledger does not know: move those folders out of `runs/`, name them in the PR, and re-run those trials (they count again, which is the honest direction) |
| `does not chain to the line before it`, or `out of sequence`, in a file that two branches both extended | Two checkouts shared one writer name | Neither side can be re-chained. Restore the file from the base branch (`git checkout origin/master -- eval/trials/<file>`), give each checkout its own `--writer`, and run again. This discards the records that only the other side held: the PR states how many, the discarded file's last head hash and how many of those trials were not re-run |
| `writer does not match the file name`, `trial_id does not match its inputs`, `not a ledger file name` | A file was renamed or copied, or a line was edited | Restore from git. A file that is not `<writer>.jsonl` is removed by moving it out of `eval/trials/`, not by renaming it into a valid name. A `--writer` that is refused (`BAD_WRITER`) only needs a valid name: letters, digits, `.`, `_`, `-` |
| Any other message on a line (`... is malformed`, `unknown record version`, `unknown stage`, `ends trial ... which is not open`, `different config hash from its started record`) | A line was edited or corrupted | Restore the file from git, as above |
| `does not extend the committed copy`, `fewer lines than the reference copy`, `exists in the reference but not here` | Lines or a file were removed or changed after they were committed | Restore from the ref (`git checkout <ref> -- eval/trials/`). If the loss was deliberate, it is an owner decision: record it in the PR and in the issue, and do not rewrite history |

If a chain is lost for good (the file was never committed), start a new writer, state the lost writer name and its last known head in the PR, and treat the count as a lower bound from then on.

## Commands and the CI check

```bash
npm run eval:trials                              # verify all chains; counts overall and per family
npm run eval:trials -- --sets                    # also the distinct parameter sets of each family
npm run eval:trials -- --table csv               # per-trial table, for the statistics (or --table json)
npm run eval:trials -- --against origin/master   # also require every file to extend the copy on that ref
npm run eval:trials -- --runs runs               # also require every run folder to name a ledger trial
```

The command exits 1 when any chain does not verify, when a file does not extend its reference copy, or when a run folder has a result the ledger does not know.

The counts are: `started` (every trial), `finished`, `failed`, `abandoned` (a `started` with nothing after it), `repeats` (same config and code as an earlier finished trial), `new_trials` (the rest), `param_sets` (distinct `param_hash` values) and `variants` (distinct parameter sets on distinct code).

`__tests__/eval.trials.unit.test.js` ("the committed ledger verifies") is the CI check: the files committed under `eval/trials/` must verify as chains. It runs with the rest of the test suite, and no workflow was changed.

A hash chain cannot see lines cut off the end of a file, or a whole file removed, because nothing after them points back. `--against <ref>` closes that gap by requiring the current files to start with exactly the lines committed on that ref, and the run command applies the same check against `HEAD` before it starts a trial. Reviewers should run `--against origin/master` on any PR that touches `eval/`.

## What it uses later

The statistics task (deflated Sharpe ratio and probability of backtest overfitting) reads `npm run eval:trials -- --table json`:

- **What is missing from a row.** A failed trial, an abandoned trial (including one whose results exist in a run folder because the process died before `finished` was written) and a finished trial whose report could not be built have no `sharpe_per_trade`, `skew`, `kurtosis` or `weekly_r`. They count in the number of trials and are left out of the dispersion of the Sharpe ratios. The ledger cannot be amended, so the way to give a lost result a row is to run the trial again; that run is a repeat of nothing (the first never finished) and is counted as a new trial, so the count errs high. Trades with no R multiple or no exit time, and a position still open at the end of the run, are not in the R series or the weekly series; the run's `metrics.json` lists them.
- **Per trade and per week.** `sharpe_per_trade`, `skew` and `kurtosis` are per trade, so trials with different trade frequencies are not comparable on them. `weekly_r` is the series to compute a weekly Sharpe ratio, skew and kurtosis from, when the statistics need a common time basis.
- **Number of trials.** `new_trials` overall is the count of distinct things tried; the deflated Sharpe ratio's expected maximum over N trials uses it, not the count of runs that happened to finish. Abandoned and failed trials are included: a trial that crashed after showing a bad number is exactly the one the correction exists for. The independent-trial count is lower than N when parameter sets are correlated; `weekly_r` gives the return series needed to estimate it from the correlation between trials.
- **Variance of the Sharpe ratios.** `sharpe_per_trade` for every finished trial gives the dispersion across trials; `n_trades`, `skew` and `kurtosis` are the other inputs of the deflated Sharpe ratio formula.
- **Probability of backtest overfitting.** For one family, `weekly_r` of every parameter set (one row per `param_hash`, taking the first finished trial) forms the matrix of returns by configuration and time that the combinatorially symmetric cross-validation needs.
- **Provenance.** `commit`, `dirty_sha256`, `data` hashes and `config_hash` say whether two trials are the same experiment.

## What the ledger cannot prevent

This is a guard for honest automation in this repo. It is **not a security boundary**.

- Anyone can run the engine without the command (call `runBacktest` or `TradingLogic` directly), and that run is in no ledger. The command is the only path that records.
- Someone who can rewrite a ledger file and the git history can forge it. The defences are code review, `--against`, and the run folder audit (`--runs`), which finds results that were not recorded in the checkout it runs in. Run folders are git-ignored, so the audit sees only local ones.
- Deleting a line breaks the chain, but deleting a whole file, or cutting lines off the end, is visible only against a committed copy.
- A trial that was run on another machine and never committed is not counted. The count is only as complete as the files that reach the repository: a PR that reports a result must include its trial files.
- A family can be named to hide how much was tried. Review reads the family names against the plan's variant list.
- Parameter changes outside the config (an edit to a default in the code, a different data file with the same name) are caught only through `git.commit`, `dirty_sha256` and the data hashes. Git-ignored files are not part of the code identity, and `--allow-dirty` weakens it to a hash of the difference.
- The ledger records that a trial was run, not that its result was honest: choosing which finished trial to report is a human decision, which the later statistics are there to deflate.
