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
- Every candidate in a walk-forward uses the strategy from its base config. A different strategy is a separate
  hypothesis and gets its own family. [Walk-forward candidate keys](backtest-walkforward.md#candidate-keys)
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
- Records are committed to a public repo, so they never hold a local absolute path: see "Local paths" below. Put no secret or personal data in `purpose` either.
- **The futures test's trials are private (issue #572, rulings 292 and 293).** A trial of an `fsd-` family or writer carries metrics from the futures data, so its ledger file lives in the private records store's `eval/trials/` ([futures-holdout.md](futures-holdout.md), "Where the T28 records live"), never in this repository's. A trial of an `fsd-` family or writer, or of any run whose config has `cmeFutures` (whatever it is named), whose ledger folder is inside the repository is refused before anything is written (`PRIVATE_LEDGER`). The walk-forward and doubled-cost commands send them to the store given by `--records-dir` or `FUTURES_RECORDS_DIR`. `loadLedgers` takes several folders as one ledger (a file name in two of them is an error), so the futures score counts N and V over this repository's ledger and the store's together. Every other family's trials stay here, unchanged.
- If a run happened outside the ledger, or a record cannot be committed, never set it aside: see "Amending the ledger".

## What a record holds

Every line is one JSON object ending with `prev`, the sha256 of the previous line of the same file (64 zeros for the first).

`started` (written before the replay):

| Field | Contents |
|---|---|
| `trial_id` | `tr_` and 16 hex digits of the sha256 of the writer, line number, config hash, commit and time: deterministic for fixed inputs |
| `time` | When the record was written. It is passed in, never read inside the ledger code |
| `git` | `commit`, `dirty`, `allow_dirty`, and when dirty the number of changes, up to 50 paths and `dirty_sha256` (a hash of the diff and the untracked files). `eval/trials/` is excluded, so writing the ledger never makes the tree dirty |
| `config`, `config_hash` | The normalised run config as the run command made it, with its two path settings (`data.manifest`, `fundingHistory`) stored relative (see "Local paths"). `config_hash` is the hash of the config as it was run, so for a run that was given absolute paths it is not the hash of the stored copy; the data hashes below are what identify the data |
| `params`, `param_hash` | The full engine parameters (every default written out, including each `legacy` or `spec` switch) and a hash of the parameters, costs, instrument, venue and timeframes. It ignores the date range and the data, so one parameter set tried over two periods keeps one hash |
| `instrument`, `venue`, `from`, `to`, `timeframes`, `timeframe_preset` | What was replayed. The preset is `daily`, `hourly`, `weekly`, `monthly` or `custom` (the timeframes themselves are always written out) |
| `costs` | The resolved broker settings (fill rule, penetration and slippage ticks, same-bar mode, gap fill, fees, funding, starting equity) and the instrument spec, so a default that changes later cannot change what an old record means |
| `data` | The data manifest's sha256 and the sha256 of each CSV file it lists, and for a run with `fundingHistory` the funding file's sha256 (`funding_sha256`) |
| `family`, `purpose` | See above |
| `repeat_of` | The earliest earlier finished trial with the same config hash, commit, hash of the uncommitted difference and data manifest hash, else `null`. The same config on different data is a new trial |
| `run_id`, `writer`, `seq`, `v`, `stage` | The run folder, the file, the line number, the record version, `started` |

`finished`: the same `trial_id`, `config_hash`, `run_id`, `ledger_sha256` (the broker ledger of the run), `wall_seconds`, a small `summary` (bars, fills, order requests and, since issue #495, the refused orders by reason, `refusals`, as in the run manifest) and `metrics`, the inputs the later statistics need from the run's trade log: `n_trades`, `mean_r`, `sd_r` (sample), `skew`, `kurtosis` (not excess), `sharpe_per_trade`, `r_sha256` (a hash of the R series) and `weekly_r` (net R by exit week, weeks starting Monday, from `week_start`), and, for a record written since issue #163, `weekly_return` (the weekly return on equity, below). `metrics` is `null` with a `metrics_error` when the report could not be built.

### The halt record

Since issue #245, a `finished` record holds `halt`: why the engine's risk limits stopped the run, or `null` when they did not. It comes from the run result (`runBacktest` returns it), which takes it from the engine's own risk limits at the moment they halt, not from the run log. A pause (the daily-loss pause, the loss-streak pause) is not a halt and is not recorded; the first halt of the run is.

| Field | Meaning |
|---|---|
| `kind` | `drawdown`, `clock-check` (the clock-jump and trading-day checks, engine limit `clock-skew`) or `other`. `daily-loss` is reserved: the daily-loss limit pauses and never halts today, so no record carries it |
| `limit` | The engine's own name for the limit that tripped (`drawdown`, `clock-skew`, `kill-switch`, `handler-errors`, `stuck-handler`, `failed-closes`, `state-file`), so an `other` halt still says which |
| `at` | The simulated time the halt was raised: the close of the bar in which the engine saw it |
| `last_fill_at` | The time of the last fill at or before `at`, from the broker ledger (the open time of its bar); `null` when nothing had filled |
| `equity`, `high_water`, `currency` | The equity the limits last observed, their high-water mark, and the settlement currency of both |
| `drawdown_pct` | `(high_water - equity) / high_water` in percent, from those two numbers; `null` when either is unknown |
| `measured`, `threshold`, `reason` | What the engine reported: the measured value and the limit as text, and its reason (`null` when it gave none). Local paths in them are redacted as in `error` |

- **Not halted.** A run that was not halted, a benchmark (`tsmom`, `carry`: they have no risk limits) and a run whose engine reported no halt have `"halt": null`.
- **Record version.** `halt` is an optional field of a `finished` record, like `metrics.weekly_return`, so the record stays version 1 and the hash chain is unchanged: a record is chained by the hash of its line, and a line with the field is one more line. Verification refuses a malformed halt (`halt is malformed`).
- **Older records.** A `finished` record written before issue #245 has no `halt` field, still verifies, is never rewritten, and reads as not recorded (the table's `halt` is `null`). The variant report (`npm run report:variants`, [variant-comparison.md](variant-comparison.md)) takes the halt of such a trial from `docs/reports/variant-comparison/halts.json`.
- **Display only.** The leaderboard run entry carries `halt` and its note says it only when the record has one. No count, score floor, statistic or promotion rule reads it: N, the distinct configurations, DSR, PBO, SPA and the promotion rule are the same with or without the field. The go/no-go pre-registration decides how a halt counts against a candidate.
- **In the table.** The JSON rows of `npm run eval:trials -- --table json` carry `halt` (the record, or `null`). It is not a CSV column.

`failed`: the same identifiers, `error` (`name`, `message`) and `bars_replayed`.

### The weekly return series

Since issue #163, a `finished` record holds `metrics.weekly_return`: the run's weekly return on equity. It is the series the overfitting statistics use for a strategy without R multiples ([eval-stats.md](eval-stats.md), "Benchmarks: two bases"), and it is recorded for **every** run that has daily equity points, R runs included, so one return basis exists across the whole ledger. A strategy with R multiples is still judged on `weekly_r`.

| Field | Contents |
|---|---|
| `basis` | `equity_return` |
| `currency` | The unit of the equity: the settlement currency (`BTC` for BTC-PERPETUAL) |
| `week_start`, `values` | The weeks of `weekly_r` for the same run (weeks start Monday 00:00 UTC, the first on or before `from`), one return per week as a fraction |
| `daily_returns` | How many daily returns were compounded |

- **Daily returns.** The daily equity points of the risk-based metrics ([backtest-metrics.md](backtest-metrics.md), "Risk-based metrics"): equity in the settlement currency at `from`, at each daily edge (08:00 UTC on Deribit) and at `to`, with the open position marked at the last 1-minute close. A daily return is that point's equity over the previous point's equity minus 1 (-1 if the previous equity was not above 0). It is the same series the Sharpe ratio and drawdown of the report use (`riskmetrics.dailyReturns`).
- **Weeks.** A daily return belongs to the week that holds the daily point that ends it, as a trade belongs to the week of its exit. A week's return is the product of its daily gross returns minus 1: (1 + r1)(1 + r2)... - 1. A week with no daily return in it is 0 and stays in the series, as an empty week of `weekly_r` does. A partial first or last week holds only its days inside the window and is not scaled up. A daily point exactly at `to` on a Monday 00:00 is in the last week, as an exit there is. Values are rounded to 12 decimals.
- **No bars.** If the report cannot read the 1-minute bars again, there are no daily equity points: `weekly_return` is `null` and `weekly_return_error` says why.
- **Record version.** `weekly_return` is an optional field inside `metrics`, so the record stays version 1: older code reads it and ignores it, and nothing else in the record changes (an amend record has version 2 because it is a new kind of record). Verification refuses a malformed series (`metrics.weekly_return is malformed`).
- **Older records.** A `finished` record written before issue #163 has no `weekly_return`. It still verifies, is never rewritten, and counts in N; it is left out of the dispersion of weekly return Sharpe ratios, as a failed trial is. To score such a run on this basis, run the trial again.
- **In the table.** The JSON rows of `npm run eval:trials -- --table json` carry `weekly_return` (null when absent), `strategy` (the config's `strategy`, `zones` when it has none) and `fills` (the fill count of the run's `summary`, null when none is recorded; the configuration count uses it). None of the three is a CSV column.

The run's own `manifest.json` and `error.json` carry `trial` (`trial_id`, `writer`, `family`), so a result can be matched to its record.

## Local paths

A record is committed to a public repo, so it must not carry the folder layout of the machine that wrote it (a home directory names its owner, and a `/tmp` path makes a record differ between machines). Three rules, in the order they apply:

1. **Structured paths are made relative (normalised).** The run command stores the config's `data.manifest` and `fundingHistory` relative: a path under the repo becomes relative to the repo, any other absolute path becomes relative to the data root, and a relative path is kept as typed. The data root is `trial.dataRoot` when the code is called with one, else the deepest folder that holds every such file (a manifest at `.../BTC-PERPETUAL/1/manifest.json` and a funding file at `.../BTC-PERPETUAL/funding.csv` are stored as `1/manifest.json` and `funding.csv`). The manifest and funding file hashes in `data` identify the data. A path outside the data root is left absolute, so rule 3 refuses it.
2. **Free text a run produces is redacted.** An error message in a `failed` record and a `metrics_error` in a `finished` record can hold a path the run could not choose (`ENOENT ... open '/home/x/y.csv'`). Refusing would lose the record of what happened, so a path under the repo becomes relative and any other becomes `<local-path>`. The run folder's own `error.json` is local and git-ignored and keeps the full text. A folder name that holds a space (`/Users/Jane Doe/x.csv`) is redacted whole: a space belongs to the path when the next word holds a `/` or `\` and does not start another path.
3. **Everything else is refused.** Before a run folder is made, and again before every line is written, the ledger scans every string in the record (and the changed file names, and the keys of objects). Any of these is refused with a `LOCAL_PATH` error that names the field and the kind of path, never the path: a POSIX absolute path (`/home/...`, `/Users/...`, `/root/...`, `/tmp/...`, `/opt/...`), a `~/` or `~user/` path, a Windows drive (`C:\`, `D:/`) or UNC path, and a `file://` URL. A home directory glued to the letters before it (`opened/home/jane/x`, `failed/Users/jane/x`) is refused too, because it is not a relative path; the letters before it must be one plain word with no `/` or `:`, so a URL such as `https://host/home/page` and a deeper relative path such as `docs/api/home/x` are accepted. A relative path (`data/x.csv`, `../data/x.csv`) is accepted. The check runs in the preflight, before the replay: a refusal happens before any result exists, so a run can never return a result with no trial.

Why normalise some and refuse the rest: a manifest path is something the user must give to run at all, and a relative form loses nothing the data hashes do not already say, so refusing would only make every run from an outside data folder fail. A path inside `purpose`, the family, a cost note or a changed file name has no such need, and silently rewriting a label would change what the record says, so it is refused and the person fixes the label.

Verification does not reject a record that already holds a path: version 1 lines made by older code must still verify, or the chain would break for everyone. `npm run eval:trials` finds them instead (`local paths: ...`, exit 1), and a test fails if a committed record holds one.

A path is recognised only where it starts a word: after the start of the text, white space, a quote, a bracket, or one of `= , : ; | > & * ! #`. A home directory glued to one plain word before it (`path/home/a/b`, `opened/Users/a/b`, `x/root/a`) is treated as a local path: it is refused, or redacted in free text. A path with more before it (`docs/api/home/x`) or a URL (`https://host/home/x`) is not. A space belongs to a path when the next word holds a `/` or `\` and does not start another path, so `/Users/Jane Doe/x.csv` is redacted whole. The limit: a word after a space that holds no later `/` or `\` is not taken as part of the path, so `/Users/Jane Doe: denied` is redacted to `<local-path> Doe: denied`. Keep paths without spaces in free text, and expect a word next to a redacted path to be redacted with it when it holds a `/`.

## Amending the ledger

The ledger can be extended with a run that happened outside it, and cannot be changed in any other way. An `amend` record (record version 2) is one more line on a writer's own chain, like any other line. It never removes or changes an existing record, and `--against` still catches a removed or edited line.

**When to amend.** A run was made without the ledger (before it reached your branch, on a machine that could not write it, by hand), or a record cannot be committed. **What an agent must do when a record cannot be committed:** fix the cause, then amend. Never set the record aside, and never edit or delete a line. Concretely:

1. Find the cause. The writer now refuses local paths, so a record that cannot be committed is one made by older code or by hand: `npm run eval:trials` exits 1 and names the file and line.
2. Write one amend entry for every trial the lost record held (`started` and its `finished` are one trial), with the config hash and commit if you still have them, and `*_unknown` with the reason if you do not.
3. Run the amend command (below), in the same PR as the file you could not commit.
4. Only then move the uncommitted file out of the repo. It was never committed, so nothing shared is removed. Name it in the PR: the file, how many records it held, its last head hash.

**The entry.** The command reads a JSON array, one object per run:

| Field | Contents |
|---|---|
| `family` | The family the run belongs to, as in the config |
| `config_hash`, or `config_hash_unknown` | The sha256 of the run's config, or the reason it is not known |
| `commit`, or `commit_unknown` | The 40-digit commit the run used, or the reason it is not known |
| `param_hash`, or `param_hash_unknown` | The parameter hash (as in a `started` record), or the reason it is not known |
| `ledger_sha256` | Optional: the broker ledger hash of the run, when it is stated somewhere public |
| `run_id` | Optional: the run folder name. It must not be the run id of a trial the ledger holds |
| `run_label` | Optional: a short name. It tells two otherwise identical amended runs apart |
| `reason` | Why the run was outside the ledger, at most 500 characters |
| `added_by` | Who is adding it (a person, or the agent and its task), at most 100 characters |
| `source` | Where the facts come from, such as an issue, a PR or a comment, at most 300 characters |

Take every value from a public record or from git history. Never guess one: use `*_unknown` and say why.

```bash
npm run eval:amend -- --file eval/amendments/<name>.json --writer amend-<name>
npm run eval:trials          # the runs are counted as amended
git add eval/trials eval/amendments && git commit -m "Amend the ledger for <runs>"
```

Keep the entries file (in `eval/amendments/`, outside the ledger folder) in the PR, so a reviewer can read what was added. The records are written together or not at all. Choose a writer name that says what the file holds (`amend-pr142-tsmom-benchmark`), so a reader of the folder knows without opening it. Running the same file twice is refused (`ALREADY_AMENDED`): an entry is hashed over its fields (`entry_sha256`), and one already in the merged ledger is not added again. To amend two runs that are otherwise identical, give each its own `run_label`.

**The record.** `v`, `seq`, `writer`, `trial_id`, `stage` (`amend`), `time` (when the record was written, not when the run happened), the entry fields above (with `null` for an unknown value, and `unknown` holding each reason), `entry_sha256` and `prev`. It has no other field, and none that names another trial.

**What verification rejects.** An amend record fails verification, and so stops every run and `npm run eval:trials`, when it:

- carries a field that is not in the list (`repeat_of`, `replaces`, `supersedes`, `metrics`, `error`, or anything that would point at, replace or end another trial),
- has a `trial_id` that is not derived from its own writer, line, time, config hash and commit (so it cannot copy or reuse an existing trial's id),
- has an `entry_sha256` that does not match its fields (a changed field is seen),
- has a null config hash, commit or parameter hash with no reason, or a reason for a value it also gives,
- is not version 2, or a version 2 line is not an `amend`,
- names a `run_id` that the merged ledger already holds as a trial (it would claim the same run twice). A run that would take a run id an amend record names is refused too.

**What it counts as.** Every amend enters `started`, `amended` and the historical raw tally `new_trials`.
Amends lack metrics and supply no observation to Sharpe dispersion or column to PBO or SPA.

An amend adds zero configurations when its known `run_id` matches a recorded trial in its family (any commit),
or when its known `config_hash` and `commit` both match a recorded trial in its family (the same code commit). A
`config_hash` match on another commit, or with an unknown commit, adds one: it is a run of the configuration on
other code, and a later-commit run counts separately unless its results are identical (issue #272). Each other
amend adds one, including a match on `param_hash` alone.
Ledger validation separately rejects an amend that names a recorded run ID.

**Repeats.** An amended run never has `repeat_of` and never serves as the earlier run for a repeat.
The table marks likely duplicate amends using `amend_duplicate_of`, the earlier amend with the same
family, hashes, run id and run label. Differences in `reason`, `added_by` or `source` do not affect
the marker. The raw tally still includes both records.

**Unknown fields.** A null config hash, commit or parameter hash requires a reason. An unknown
parameter hash adds to the trial totals and to no parameter set. An unknown commit adds to the variant
count under `unknown` when the parameter hash is known.

**An amend written in error.** A wrong entry, a wrong writer name or a run counted twice still verifies, so the "If the ledger does not verify" table does not apply. What to do depends on how far it got:

- Not committed yet: if the amend created the file, `trash eval/trials/<writer>.jsonl`; if it extended a file that is committed, `git checkout HEAD -- eval/trials/<writer>.jsonl`. Then fix the entries file and run the command again.
- Committed on a branch, not merged: restore the file from the base branch (`git checkout origin/master -- eval/trials/<writer>.jsonl`, or remove it if the base does not have it), fix the entries file and run the command again.
- Merged: the line cannot be removed, because `--against` refuses a removed or changed line. The count stays high (it errs on the safe side). Correcting it is the owner's decision, recorded in the PR and the issue, never a rewrite of history. The entry's `source` and `added_by` are the audit trail. A correction that adds a record is a new amend with the right facts and a reason that names the wrong one.

The amend command reads the committed ledger from git `HEAD` to check that no line was cut off. If git cannot be read it prints a warning and goes on without that check; run `npm run eval:trials -- --against origin/master` before you push.

## Concurrency and merges

Two agents run trials on different branches and both add to the ledger. A single shared hash chain cannot merge: each branch extends the same last line, git merges the two text blocks, and the second block's first `prev` no longer matches the line before it. A `merge` record naming both parents would work, but someone has to write it at every merge, in an order that matters, which is the step most likely to be skipped or done wrongly.

The design is **one chain per writer**: `eval/trials/<writer>.jsonl`, each file its own hash chain, and a merged view computed from the set of files.

- Two branches write two different files (the writer defaults to the branch name; the amend command takes `--writer`, so its records go in a file of their own), so a git merge never touches the same lines and never conflicts. The shared history is byte-identical on both sides and merges as a no-op. A test builds two diverging ledgers from one base and merges them.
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
| Any other message on a line (`... is malformed`, `unknown record version`, `unknown stage`, `ends trial ... which is not open`, `different config hash from its started record`, or an amend line: `an amend record may not carry the field ...`, `entry_sha256 does not match the record`, `... is null without a reason`) | A line was edited or corrupted | Restore the file from git, as above. If the line is an amend record that is already merged, it cannot be restored away: see "An amend written in error" |
| None: the ledger verifies, but an amend is wrong (a wrong entry, a wrong writer name, a run counted twice) | The entry was wrong when it was written | See "An amend written in error" in "Amending the ledger": `trash` the file or `git checkout HEAD --` it if it is not committed, restore it from the base branch if it is committed, an owner decision if it is merged |
| `amend record names run <id>, which the ledger already holds` | An amend record and a real run claim the same run id (two branches met) | Restore the file that made the later claim from git and give that run a new run id. Neither line can be edited |
| `does not extend the committed copy`, `fewer lines than the reference copy`, `exists in the reference but not here` | Lines or a file were removed or changed after they were committed | Restore from the ref (`git checkout <ref> -- eval/trials/`). If the loss was deliberate, it is an owner decision: record it in the PR and in the issue, and do not rewrite history |

If a chain is lost for good (the file was never committed), start a new writer, state the lost writer name and its last known head in the PR, and treat the count as a lower bound from then on.

## Commands and the CI check

```bash
npm run eval:trials                              # verify all chains; counts overall and per family
npm run eval:trials -- --sets                    # also the distinct parameter sets of each family
npm run eval:trials -- --table csv               # per-trial table, for the statistics (or --table json)
npm run eval:trials -- --against origin/master   # also require every file to extend the copy on that ref
npm run eval:trials -- --runs runs               # also require every run folder to name a ledger trial
npm run eval:amend -- --file eval/amendments/<name>.json --writer amend-<name>   # add runs made outside the ledger
```

The table has an `amended` column (true for an amend record, whose `status` is `amended`), and `added_by`, `amend_source` and `amend_unknown` (the fields it marks unknown) at the end. For an amended row `purpose` is the reason, `started_at` is when the record was written, and every metric is empty.

The last column is `amend_duplicate_of`: for an amended row whose facts equal those of an earlier amend record it holds that record's trial id (a likely duplicate, still counted), and it is empty for every other row.

**CSV output.** In `--table csv` a text cell that starts with `=`, `+`, `-`, `@`, a tab or a carriage return gets one leading apostrophe (`'`), so a spreadsheet shows it and does not run it as a formula. This covers free text such as `purpose`, `error` and an amend `reason`. A number is written as it is, so a negative `mean_r` stays a number. A program that reads the CSV back strips exactly one leading `'` from such a cell. `--table json` is not changed.

`eval:trials` exits 1 when any chain does not verify, when a file does not extend its reference copy, when a run folder has a result the ledger does not know, or when a record holds a local path (older code made them; it names the line).

The ledger's status counts are `started` (the total of `finished`, `failed`, `abandoned` and `amended`),
`repeats` and `new_trials` (the raw tally of `started` minus `repeats`). The ledger also counts
`param_sets` (distinct `param_hash` values) and `variants` (distinct parameter sets on distinct code).
See below for the configuration counts reported by stats and the leaderboard.

`__tests__/eval.trials.unit.test.js` ("the committed ledger verifies") is the CI check: the files committed under `eval/trials/` must verify as chains. It runs with the rest of the test suite. The append-only check below is a separate test file.

A hash chain cannot see lines cut off the end of a file, or a whole file removed, because nothing after them points back. `--against <ref>` closes that gap by requiring the current files to start with exactly the lines committed on that ref, and the run command applies the same check against `HEAD` before it starts a trial. Reviewers should run `--against origin/master` on any PR that touches `eval/`.

### When the append-only check runs

| Where | What runs | Compares with |
|---|---|---|
| Your machine, `npm test` | `__tests__/eval.trials.append-only.unit.test.js` | the merge base of `HEAD` and `origin/master` (the commit this branch was cut from, or the latest master you merged), so files other PRs added since are not blamed on you |
| Your machine, by hand | `npm run eval:trials -- --against "$(git merge-base HEAD origin/master)"` | the same commit. With plain `--against origin/master` a branch that is behind master fails on files it has not caught up with |
| CI, pull requests | the "Trial ledger stays append-only" step, added by PR #279, which fetches the PR base commit and runs `eval:trials --against` on it. Look for that step name in `.github/workflows/tradingapp_workflow.yml`: if it is absent, no CI step checks this yet and only the local runs above do | the PR base commit |
| CI, the Jest step | the same test file, which is **skipped** in a default shallow checkout | nothing (see below) |

The test compares the files in the checkout (committed or not) with the reference copy and fails when a file was removed, a line was removed or a line was edited. A record or file added after the reference is allowed, which covers an `amend` record and a new writer file. It uses `checkAgainst` and `readRefFiles`, the code behind `--against`, so the two checks cannot disagree. It reads only `eval/trials/`.

**No default branch in the checkout.** A shallow clone (CI's default) has no `origin/master` and no history to find a merge base in. The test then does not pass quietly: Jest reports it as `skipped`, with the name `SKIPPED, not compared: ...` and the reason. A skip is chosen over a failure because a failure would turn every pull request red in a default checkout, where the fix (fetching the base commit) is a workflow change and not a code change. To make it a failure, set `EVAL_TRIALS_REQUIRE_REF=1`. To compare with a specific commit, set `EVAL_TRIALS_REF=<commit or ref>`; it is used as it is, with no merge base, so it must be the PR base commit and not a moving branch tip. A CI Jest step that fetches the PR base commit with `git fetch --no-tags --depth=1 origin <sha>` and sets those two variables would run it for real; until then the CI control is that workflow step (once #279 has merged) and nothing else: a green Jest run in a shallow checkout proves nothing about append-only.

**When it fails.** The message names the file and says `fewer lines than the reference copy`, `line N differs from the reference copy` or `exists in the reference but not here`. Find the reference commit with `git merge-base HEAD origin/master`. Restore the files it names with `git checkout "$(git merge-base HEAD origin/master)" -- eval/trials/<file>.jsonl` (that brings back a removed file or the original lines of an edited one; a file you added by mistake is removed with `trash` or `git rm`), then add your records again as new lines or a new writer file. A deliberate removal is an owner decision recorded in the PR and the issue (see "Amending the ledger"), never a rewrite of history. If the failure appears on a branch that is behind master, merge `origin/master` first and run it again.

## What it uses later

The statistics task (deflated Sharpe ratio and probability of backtest overfitting) reads `npm run eval:trials -- --table json` (built: [eval-stats.md](eval-stats.md), `npm run eval:stats`, which states the conventions it chose for each point below):

- **What is missing from a row.** Amended, failed, abandoned and metric-less trials lack Sharpe and
  weekly metrics and stay out of V. The next usable record of the same configuration can supply its series.
- **Per trade and per week.** `sharpe_per_trade`, `skew` and `kurtosis` are per trade, so trials with different trade frequencies are not comparable on them. `weekly_r` is the series to compute a weekly Sharpe ratio, skew and kurtosis from, when the statistics need a common time basis.
- **Number of trials.** B1 uses `distinct_configurations` across all families, with a floor at the
  candidate's parameter-set count (C for a walk-forward).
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
  Stats and leaderboard also show `new_trials` and `duplicate_records` (raw minus distinct).
  A ledger repeat can cross family or window boundaries, so the raw tally can be below the distinct count.
- **Variance of the Sharpe ratios.** Each V pool takes one weekly Sharpe ratio per configuration from its earliest
  eligible record in merged start order with a varying series. The `all_windows` pool allows plain runs and all
  walk-forward windows. The `one_per_set` pool allows plain runs and each walk-forward candidate's
  widest usable training window per configuration. Use the larger sample variance. Stats rejects
  a pool with more configurations than N with `TRIALS_UNDERCOUNTED`.
- **PBO and SPA.** For a family's plain trials, select one column per distinct configuration from the
  earliest finished record in merged start order with a usable weekly series. When an earlier record lacks
  such a series, use the next one that has it. Both statistics report the number of extra usable candidate
  records omitted. Walk-forward statistics use the windows defined in [eval-stats.md](eval-stats.md).
- **Provenance.** `commit`, `dirty_sha256`, `data` hashes and `config_hash` say whether two trials are the same experiment.

The generated leaderboard counts every trial in the merged ledger and records the head hash of each ledger file.
Trial PRs leave the generated files out of the commit. See [eval-leaderboard.md](eval-leaderboard.md).

## What the ledger cannot prevent

This is a guard for honest automation in this repo. It is **not a security boundary**.

- Anyone can run the engine without the command (call `runBacktest` or `TradingLogic` directly), and that run is in no ledger. The command is the only path that records.
- Someone who can rewrite a ledger file and the git history can forge it. The defences are code review, `--against`, and the run folder audit (`--runs`), which finds results that were not recorded in the checkout it runs in. Run folders are git-ignored, so the audit sees only local ones.
- Deleting a line breaks the chain, but deleting a whole file, or cutting lines off the end, is visible only against a committed copy.
- An amend record is only as honest as the person who wrote it: nothing proves the run it names happened, or that it is the whole list of runs that were left out. Its `source` and `added_by` say where the facts came from, and review reads the entries file against that source. An amended trial can only raise the count; it cannot hide or change one.
- A trial that was run on another machine and never committed is not counted. The count is only as complete as the files that reach the repository: a PR that reports a result must include its trial files.
- A family can be named to hide how much was tried. Review reads the family names against the plan's variant list.
- Parameter changes outside the config (an edit to a default in the code, a different data file with the same name) are caught only through `git.commit`, `dirty_sha256` and the data hashes. Git-ignored files are not part of the code identity, and `--allow-dirty` weakens it to a hash of the difference.
- The ledger records that a trial was run, not that its result was honest: choosing which finished trial to report is a human decision, which the later statistics are there to deflate.
