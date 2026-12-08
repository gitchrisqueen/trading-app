# Futures holdout read (issue #441)

The command that reads the futures holdout once, for the supply/demand test of
[preregistration-futures.md](go-no-go/preregistration-futures.md) (section 7, prerequisite F7). Code:
`src/backtest/futuresholdout.js`; command: `scripts/eval/futures-holdout.js`. Backtest only: nothing here places an
order or talks to an exchange.

## What it does

One invocation reads 2025-12-01 00:00 UTC to 2026-12-07 00:00 UTC once, for every cell that has a holdout parameter
set, with the approval id of section 7, `t28-futures-sd-holdout-2026-12-08`. The id is fixed in the code; the command
has no option for it.

1. Before anything is read, it checks the freeze block, the tree, the committed score record (the out-of-sample
   gate below), the six configs, the holdout sets, the dataset manifest and the start of the data (see "Refusals").
   A refusal reads nothing and writes nothing.
2. It makes one guard call for the whole range, from the earliest warm-up start of the cells to the window end
   (`withFuturesHoldoutRead` in `src/backtest/futuresguard.js`). That call appends one line to
   `eval/futures-access.jsonl`. Inside the grant it opens, every bar is still read through `loadFuturesBars` with the
   approval id, for a range inside the logged one, and the freeze block is read again on each call. The settlements
   that set each roll's gap (issue #555, [cme-continuous.md](cme-continuous.md), "The roll reference") are read the
   same way: `loadFuturesSettlements` with the approval id and the same range, inside the grant, so they add no line;
   it keeps only rows dated before the UTC day of the range's end. No other line is written, so the `--expect-lines`
   counts below are unchanged.
3. It replays each cell with a set once, in the order ES daily, ES hourly, NQ daily, NQ hourly, GC daily, GC hourly,
   from 2025-12-01 00:00 UTC, with warm-up bars from before the boundary. The trades stay in memory, and every console
   line (the engine's risk-limit lines among them) is held in a buffer.
4. It writes the record (status `replayed`), then the emission marker, then the outputs: the run folders, the figures,
   the result file and the printout (see "When an attempt is final").
5. Only trades entered at or after the boundary and before the window end, with an exit and an R multiple, count. A
   trade still open at the window end is marked at the last close, as the report does. It computes H1 to H5 pooled,
   as section 7 item 3 defines them:

| Check | Pooled figure | Holds when |
|---|---|---|
| H1 | Mean R of the counted trades of every cell | above 0 |
| H2 | Sharpe ratio of the combined account's daily USD returns, sqrt(252) (as C1 to C4 of section 6) | above 0 |
| H3 | Maximum drawdown of the combined account | at most 20% |
| H4 | Mean R against the median of the pooled random entry (primary model, 1,000 seeds, master seed 1; seed s is the total R over the total trades of seed s in every cell) | mean R above the median |
| H5 | Halts in any cell | none |

The result is **too few trades to tell** with fewer than 30 pooled trades (checked first), **consistent** when H1 to
H5 all hold, **inconsistent** otherwise, and **not run** when no cell has a set or a cell's replay did not finish. A
figure that cannot be computed does not hold. Trades, total and mean R and halts per instrument are printed as
information; they decide nothing.

## Inputs

- **The freeze block** of the pre-registration, which `futuresguard.js` must also accept. Besides the approval id line
  and the frozen commit line, the holdout command needs one line for the dataset manifest and one for each of the six
  configs, in exactly this form:

  ```
  - Dataset manifest.json sha256 `<64 hex>`
  - Config `backtests/futures-sd/fsd-es-daily.walkforward.json` sha256 `<64 hex>`
  ```

  (one `- Config` line for each of `es-daily`, `es-hourly`, `nq-daily`, `nq-hourly`, `gc-daily`, `gc-hourly`). The
  freeze PR writes these lines. A block the command cannot read refuses the read for good once the document is
  frozen, so the freeze PR runs this before it merges; it reads no data and must print `freeze block readable`:

  ```bash
  npm run eval:futures-holdout -- --check-freeze
  ```
- **The holdout sets file** the results PR commits: a JSON object with exactly the six cell keys, each the parameter
  set the cell's fold 22 selected (section 4: `c01` to `c04`), or `null` for a cell with no holdout set. It must be
  committed under one of the paths allowed to change after the freeze (`docs/reports/` is the expected one; see
  "Refusals"), and the tree must be clean.
- **The score record** the results PR commits (and the score's own inputs, still on disk; see gate item 9): the
  `futures-score.json` that `scripts/eval/futures-score.js` wrote for
  `fsd-score-a1` (or its `-a2` re-run), copied under `docs/reports/` and committed. See "The out-of-sample gate".
- **The dataset** each config names (`data/cme`): its `manifest.json` must have the sha256 the freeze block lists.

## The out-of-sample gate (section 7 item 1; the coordinator's ruling of 2026-12-08, issue #525)

The holdout is read only if the pooled out-of-sample result passes. The command enforces this from the committed
score record, before the guard call, so a refusal leaves no access-log line and no record. It refuses unless:

1. `--score` names a file inside the repository, outside `eval/futures-holdout/` and not a symbolic link, that git
   tracks. The tree check makes a tracked file the committed one. `fsd-scores/`, the score command's usual output folder, is ignored, so the
   results PR copies the file under `docs/reports/`.
2. The record shows the pooled result passed: `verdicts.pooled` is `pass`, no pooled criterion other than A8 failed,
   and the inputs verified.
3. A8 passed for each of ES, NQ and GC: `verdicts.a8` is `pass` and the three `a8` rows pass.
4. The record says `pass` overall (`status`, `passes`, `failed`, `verdicts.decides` agree).
5. Its `provenance` names the freeze block's frozen commit; the score ran at one commit with a clean tree; that
   commit is an ancestor of HEAD and only the allowed paths (see "Refusals") differ between them. The same holds for
   every commit in `provenance.trial_code`, the commits the ledger records for the train, test and doubled-cost trials
   the score read, and each of those trials ran on a clean tree (`dirty: false`). So the out-of-sample runs ran on the
   frozen code, not only the score.
6. Its `provenance.dataset_manifest_sha256` is the freeze block's. The score command writes a value there only when
   every test run of every cell names the same dataset manifest.
7. Its `provenance.config_sha256` names the freeze block's sha256 for each of the six configs, and
   `provenance.config_matches_walk_forward` is true for each: the cell's walk-forward was run from that config.

8. Its `provenance.ledger_sha256` is the fingerprint of the trial ledger (`eval/trials/`) at HEAD, which must verify:
   the ledger the score read, so N and V of B1 have not changed since. A trial added after the score refuses the
   read until the score is run again.
9. Scored again, it gives the same figures (the coordinator's ruling of 2026-12-08, issue #529). After every check
   above and the checks of the sets, configs and data, the command scores the six cells again from the inputs the
   record names (`provenance.cells`: each cell's walk-forward folder, doubled-cost output and log, relative to the
   repository root) and the trial ledger at HEAD, through the score command's own function (`scoreWithRecord` in
   `src/backtest/futuresscore.js`; there is no second implementation). It then compares, with the committed record:
   `status`, `passes`, `failed`, `verdicts`, the `a8` rows, `pooled.failed`, `pooled.trades`, `pooled.total_r`, each
   pooled criterion's pass and value, each instrument's trades, total R and failed criteria, every cell's `inputs`
   (the ids and sha256s of what it read, and its trials' commits), and `provenance.trial_code`, `ledger_sha256`,
   `ledger_n`, `dataset_manifest_sha256`, `config_sha256`, `config_matches_walk_forward` and `frozen_commit`. Any
   difference refuses the read and names each field that differs, with both values. `provenance.commit`,
   `tree_clean` and `dirty_count` describe the score's own run and are checked in item 5 instead; `id` and `writer`
   are not compared. The recompute reads research-window artifacts only: the folders and logs above, the ledger, and
   the 1-minute bars of the test windows through the research guard, which refuses any bar at or after the boundary.
   It reads no holdout bar and runs before the guard call, so a refusal here, too, leaves no access-log line, no
   record and no lock.

The Node version is checked before all of them (issue #537). The score records the version it ran on
(`provenance.node_version`, `process.version`); the gate refuses with `SCORE_NODE_MISMATCH`, naming both versions,
when this run's `process.version` differs, so a version change is reported as one and not as a float difference in
the recompute. A record with no recorded version is refused as `SCORE_INVALID`. Run the score and the holdout read on
the same host with the same Node. A refusal here leaves no access-log line, no record and no lock.

The recompute takes about as long, and as much memory, as the score command did, and it runs inside the
command's time cap (see "Running it"). The walk-forward folders, doubled-cost outputs and logs the score read must
still be on the host, at the paths the record names, unchanged: `walkforward/` and `fsd-logs/` are ignored by git, so
keep them from the score until the read. A score run with any of them outside the repository names them with `../`
and is refused (`SCORE_INVALID`); so is a record written before #529, which names none.

The holdout record keeps the score record's path and sha256 (`score`, `score_sha256`), and a re-run must name the
same file content. A gate refusal reads nothing and writes nothing, so running the command again to see the message
is safe.

The order that satisfies the gate: the freeze PR merges; the six walk-forwards run at the run commit; the score runs
at that commit with a clean tree (`eval/trials/` aside) after them; the results PR commits the ledger, the score
record (under `docs/reports/`) and the sets file, and merges; then the holdout command runs at a clean tree. A score
run before the freeze merged names no frozen commit and is refused.

## Running it

The first attempt (`n` is the `lines` the first check prints):

```bash
git fetch origin
npm run eval:futures-log -- --against origin/master        # post `lines` (n) and `log head` on #441
timeout --signal=TERM 4h env NODE_OPTIONS=--max-old-space-size=12000 npm run eval:futures-holdout -- --sets <sets file> --score <score file>
npm run eval:futures-log -- --expect-lines <n + 2>          # the read line and the emission-begin line; post the new `lines` and `log head` on #441
```

The one re-run, only when the rule below allows it (`n` is again the `lines` the first check prints, now including
the first attempt's read line):

```bash
git fetch origin
npm run eval:futures-log -- --against origin/master        # post `lines` (n) and `log head` on #441
npm run eval:futures-holdout -- --log-rerun-cause "<cause>"   # then record the cause in the Decision-Log
timeout --signal=TERM 4h env NODE_OPTIONS=--max-old-space-size=12000 npm run eval:futures-holdout -- --sets <same sets file> --score <same score file>
npm run eval:futures-log -- --expect-lines <n + 3>          # the cause, read and emission-begin lines; post both values
```

The recompute of gate item 9 runs inside this command, before the guard call, so it counts against the timeout;
it takes about as long as the score command did. A timeout or kill during it leaves only
`eval/futures-holdout/.holdout.lock` (no record, no access-log line): nothing was read; confirm that no holdout
command runs, `trash` the lock and start again. The score command ran with `node --max-old-space-size=12000`; both
blocks above give this one the same heap (`env NODE_OPTIONS=--max-old-space-size=12000`). Without it the recompute
may run out of memory, which ends the process like a kill (only the lock is left).

**Planned evidence step after the read (issue #555; not built yet, no re-run).** The roll reference assumes each
holdout roll's settlements were public at a fixed time on the decision date (GC 12:35 CT, ES and NQ 15:30 CT) with
the same price as the final settlement the dataset holds. That was checked on the research window only
([research/cme-calendar-check.md](research/cme-calendar-check.md), "Roll reference: the settlement rule") and cannot
be checked on holdout rolls before they are read. After the read, compare the raw holdout `statistics` records of
each holdout roll's two legs (the time and price of the earliest record against the final one) and add the counts to
the results report as an addendum. This is evidence only: whatever it shows, the attempt is not re-run.

The 4-hour cap is the one of section 6 ("Runs, ids and caps"). The before and after checks are those of
[futures-read-guard.md](futures-read-guard.md), "The access log". Exit codes: 0 the read finished and its result is
written; 1 refused before any bar was read; 2 the read was made and the command did not finish. The command also
exits 2 when it failed after the guard wrote the read line but before the record said so: the read is spent then too.
Before starting, check free disk space and memory: a replay that fails for lack of either is a final "not run".

## What it writes

| Path | What | Committed |
|---|---|---|
| `eval/futures-access.jsonl` | One line for the read, one for the start of emission (and one for a re-run's cause) | Yes, with the report |
| `eval/futures-holdout/<attempt>.record.json` | The record of the read: attempt id, approval id, commit, frozen commit, the pre-registration's sha256, dataset manifest sha256, the six config sha256s, the sets file and its sha256, the score record's path and sha256, the window and the logged range, the access-log line hashes (the read line, the head before it, a re-run's cause line), start, end of reads and end times, status, and the result file's sha256 | Yes, with the report |
| `eval/futures-holdout/<attempt>.emitted` | The emission marker | Yes |
| `eval/futures-holdout/<attempt>.result.json` | The classification, H1 to H5 and every figure | Yes |
| `runs/<attempt>/<cell>/` | Each cell's run folder (ledger, orders, manifest); `runs/<attempt>/replay-output.log` holds the console lines held during the replays | No (`runs/` is ignored) |

The record is written as `pending` before the guard call, `reading` after it, `replayed` when the replays end. Then
the `emission-begin` line goes into the access log, the marker is created, and the record says `emitting`, then
`finished` with the result. It may also say `interrupted`, `failed`,
`interrupted-after-emission` or `failed-after-emission`, with the error. Attempt ids are `fsd-holdout-a1` and, for
the one re-run, `fsd-holdout-a2`. No trial is written to the ledger: the read is in the access log.

## The re-run rule (the coordinator's ruling of 2026-12-08, under ruling 269)

Source: the coordinator's comment on #441 (https://github.com/gitchrisqueen/trading-app/issues/441), 2026-12-08,
made under ruling 269. Section 7 items 2 and 4 of the pre-registration still read "never a second attempt" and "no
second read, under any id". The same comment says the freeze PR writes the ruling into the pre-registration's text;
until it does, the ruling on #441 governs a re-run, and this command enforces it. Whether the freeze PR may change
those lines, when section 10 says it changes nothing but the block, is for the coordinator and the freeze PR to settle.

The command enforces the rule from the access log and the records, never from a flag:

- At most one re-run, `fsd-holdout-a2`. A third read is always refused: two read lines under the approval id, two
  cause lines, or any file of `fsd-holdout-a2` beyond a `pending` record.
- Only when the first attempt exited before its result file was written and before any trade, R or metric was printed
  or saved anywhere: its record names the log's read line, has `emitted: false` and status `reading`, `replayed`,
  `interrupted` or `failed`, and there is no marker, result file or run folder of it.
- The same frozen commit, the same code (the commit of the first attempt is an ancestor of HEAD and the diff touches
  only the allowed paths below), the same pre-registration (sha256), dataset manifest sha256, config hashes,
  holdout sets file and score record (sha256).
- The cause is logged in the access log first, as a line of its own:

  ```bash
  npm run eval:futures-holdout -- --log-rerun-cause "<one line, at most 500 characters>"
  ```

  It is refused unless the first attempt may be re-run and no cause is logged yet. The lane lead records the cause in
  the Decision-Log too, before the re-run.
- The cause line also carries `record_sha256`, the sha256 of the bytes of `fsd-holdout-a1.record.json` as they stand
  when the cause is logged (issue #524). The re-run is refused (`RECORD_CHANGED`) unless the record still has exactly
  that hash, and then it must still say what allowed the re-run (the rule above). A record edited after the cause
  (even by one byte), a record deleted, a cause line with no pin, and a marker written and removed alongside an edited
  record all refuse before any read. Restoring the exact bytes reopens the one re-run. The marker, result file and run
  folders need no pin of their own: the cause is logged only while none of them exists, and a marker or folder that
  appears afterwards blocks the re-run. The re-run's record keeps the pin as `rerun_of.first_record_sha256`.
- Before the marker exists, the command appends a chained `emission-begin` line to the access log (issue #541). It
  names the attempt and carries the sha256 of the attempt's record as it stands. A chain that holds that line for the
  first attempt makes the attempt final, whatever its record, marker, result file and run folders say: the cause is
  refused, and so is a re-run, with `READ_SPENT`, even when the files were edited or deleted to look like an
  interruption. An attempt that failed before emission began has no such line and still logs a cause and re-runs once.
  The line is written after the replays end and before any output, so a refusal at that step leaves no marker and
  no output. If the line is written and a later step fails, the attempt is spent. A begin line with no read line
  before it, or for an attempt that has no read line, makes the log inconsistent (`LOG_INCONSISTENT`).
  Threat model: the host operator is trusted. These controls catch accidents, stale state and silent edits; they do
  not stop a deliberate forger with write access to the log, who can rewrite the whole unkeyed chain. That case is
  covered by comparing the log with the values posted on the issue (`--expect-lines`, `--expect-head`) and by
  committing the records with the report.
- Any attempt that emitted a result is final, pass or fail.

### When an attempt is final

Detection is by order of writes. While the cells replay nothing about a result exists outside the process: no trade
is saved and every console line is held. When the replays end the command writes the record (`replayed`), then
creates `<attempt>.emitted` (with `O_EXCL`), then rewrites the record (`emitting`, `emitted: true`), and only then
writes the run folders, the figures, the result and the printout.

- An exception in a cell's replay (a data gap, an engine error) is a result: it is written as "not run" with the
  error, and the attempt is final (section 2: a data gap is never re-run).
- SIGTERM, SIGINT or SIGHUP before the marker: the record says `interrupted`, the command removes its lock and exits
  2, and the one re-run is open once its cause is logged. After the marker: `interrupted-after-emission`, final.
- A kill that leaves no chance to write (SIGKILL, out of memory, a host reboot) leaves the record at `reading`, and
  leaves `eval/futures-holdout/.holdout.lock`: a re-run is open. Confirm that no holdout command runs, then `trash` the
  lock; never commit it. If the kill came between the marker and the record update, the marker makes it final.
- A refusal at the guard call (`LOG_LOCKED`, for example) leaves only a `pending` record and no new access-log line:
  nothing was read, and the next invocation is still `fsd-holdout-a1`. If the access log did get the read line (a
  failure between the guard's write and the record's), the command exits 2 and the read is spent.
- After the marker, a failure (a full disk while writing the run folders, for example) is `failed-after-emission`:
  final, with no result file. Report it as "the holdout run did not finish" (section 8) with the record's error.

## Refusals (exit 1, nothing read)

| Code | Cause |
|---|---|
| `FREEZE_UNREADY`, `APPROVAL_NOT_IN_FREEZE`, `FREEZE_INVALID`, `FREEZE_INCOMPLETE` | The freeze block is missing, unfilled, does not list the approval id, lists a line twice or lacks the manifest or a config line |
| `TREE_DIRTY` | A modified or untracked file other than `eval/futures-access.jsonl` and `eval/futures-holdout/` |
| `NOT_AT_FREEZE`, `CODE_CHANGED` | HEAD does not descend from the frozen commit, or a path outside the allowed ones changed since it |
| `BAD_SETS`, `CONFIG_NOT_FROZEN`, `MANIFEST_NOT_FROZEN`, `DATA_TOO_SHORT` | The sets file, a config or the dataset manifest is not the frozen one, or the data starts after a cell's warm-up |
| `OVERLAY_UNRECORDED`, `OVERLAY_MISSING`, `OVERLAY_HASH`, `OVERLAY_INVALID` | The dataset's private calendar overlay has no recorded sha256, is missing, differs from its recorded sha256, or is not its schema ([cme-sessions.md](cme-sessions.md#private-calendar-overlay-issue-571)); checked with the manifest, before the read |
| `SCORE_MISSING`, `SCORE_NOT_COMMITTED`, `SCORE_INVALID` | No `--score`, a file that cannot be read, one git does not track (or under `eval/futures-holdout/` or outside the repository), or one that is not a futures score with `verdicts` and `provenance` (written before #525), or that records no `provenance.node_version` (written before #537); also a record whose `provenance.cells` is missing (written before #529), does not name each of the six cells once, names a path that is absolute or contains `..`, or a `config12` that is not 12 hex digits |
| `SCORE_NODE_MISMATCH` | The score ran on another Node version than this run; the message names both. Run the holdout read on the Node the score ran on, or score again there |
| `SCORE_FAILED`, `SCORE_A8_FAILED` | The pooled out-of-sample result, or A8 for an instrument, did not pass: the holdout stays unread (section 7 item 1) |
| `SCORE_COMMIT_MISMATCH`, `SCORE_MANIFEST_MISMATCH`, `SCORE_CONFIG_MISMATCH` | The score record names another frozen commit, a dirty tree or a commit whose code differs from HEAD (for the score or for any trial it read, or a trial on a dirty tree); another dataset manifest; or another config sha256, or a walk-forward not run from its config |
| `SCORE_LEDGER_CHANGED` | The trial ledger at HEAD does not verify, or is not the ledger the score read: score again |
| `SCORE_RECOMPUTE_FAILED`, `SCORE_RECOMPUTE_MISMATCH` | The cells the record names cannot be scored again (a folder, log or trial missing or changed), or scored again they differ from the committed record (the message names each field): the record is not the score command's unedited output for those inputs and the ledger at HEAD (gate item 9). `SCORE_RECOMPUTE_MISMATCH` also when the record file changed between the gate's checks and the recompute |
| `READ_SPENT`, `CAUSE_NOT_LOGGED`, `THIRD_READ`, `RECORD_MISMATCH`, `LOG_INCONSISTENT`, `RECORD_CHANGED`, `INPUTS_CHANGED` | The re-run rule above |
| `LOG_BROKEN`, `LOG_LOCKED` | The access log does not verify, or its lock is held ([futures-read-guard.md](futures-read-guard.md)) |
| `LOCKED` | `eval/futures-holdout/.holdout.lock` exists: another holdout command (a read or a re-run cause) runs, or one was killed. Confirm none runs (and that `npm run eval:futures-log` still verifies), then `trash` it; never commit it |

The allowed paths between the frozen commit and HEAD are the pre-registration, `docs/go-no-go/`, `docs/reports/`,
`eval/trials/`, `eval/futures-access.jsonl` and `eval/futures-holdout/`. `CONCURRENT_READ` (exit 2) means another
read under the approval id reached the log between the checks and the guard call; the command stops before any bar.

## Limits

- Section 7 item 1 is checked through the committed score record (the gate above). The command cannot tell that the
  results PR merged, only that the record is committed at HEAD and that its figures came from the frozen code, data
  and configs; reading at the run commit after the results PR merges stays the procedure's, and the lane lead's.
- The gate recomputes the record's figures from the inputs it names (gate item 9), so a hand-edited verdict, A8 row,
  figure or `trial_code` is refused. It cannot tell whether those inputs (the walk-forward folders, doubled-cost
  outputs and logs, which git ignores) are the ones the walk-forwards wrote: their ids and sha256s must match the
  record's `inputs`, and the trials they name must be in the ledger at HEAD, but a person who rewrites both the folders
  and the ledger consistently is outside what the command can see (see the last item).
- The pre-registration is not compared with the frozen commit's copy: the freeze block, and the ruling text if the
  freeze PR adds it (see the re-run rule above), differ from it by design. The code check (`CODE_CHANGED`) and the
  recorded sha256 stand in, and the results PR shows `git diff <frozen commit> <run commit>`.
- The cell replays are not interruptible inside a long synchronous stretch; use `timeout -k 5m --signal=TERM 4h` if a
  hard stop is wanted after the cap (a SIGKILL leaves the record at `reading`, as above).

- Like the read guard, this is for honest automation, not a security boundary: anyone with the data can read it
  directly, and anyone who can rewrite the repo and its history can rewrite the log and the records. The defence is
  review, the `--against` and `--expect-*` checks of the access log, and the issue comments that record its line count
  and head.
- The emission rule sees what this process writes. Output a person writes by hand outside it is outside the rule.
- Tests use small synthetic datasets and a shortened window (a test seam that takes effect only inside a Jest run).
  The command has never run on real data.
