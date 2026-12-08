# Futures holdout read (issue #441)

The command that reads the futures holdout once, for the supply/demand test of
[preregistration-futures.md](go-no-go/preregistration-futures.md) (section 7, prerequisite F7). Code:
`src/backtest/futuresholdout.js`; command: `scripts/eval/futures-holdout.js`. Backtest only: nothing here places an
order or talks to an exchange.

## What it does

One invocation reads 2025-12-01 00:00 UTC to 2026-12-07 00:00 UTC once, for every cell that has a holdout parameter
set, with the approval id of section 7, `t28-futures-sd-holdout-2026-12-08`. The id is fixed in the code; the command
has no option for it.

1. Before anything is read, it checks the freeze block, the tree, the six configs, the holdout sets, the dataset
   manifest and the start of the data (see "Refusals"). A refusal reads nothing and writes nothing.
2. It makes one guard call for the whole range, from the earliest warm-up start of the cells to the window end
   (`withFuturesHoldoutRead` in `src/backtest/futuresguard.js`). That call appends one line to
   `eval/futures-access.jsonl`. Inside the grant it opens, every bar is still read through `loadFuturesBars` with the
   approval id, for a range inside the logged one, and the freeze block is read again on each call. No other line is
   written.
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
  freeze PR writes these lines.
- **The holdout sets file** the results PR commits: a JSON object with exactly the six cell keys, each the parameter
  set the cell's fold 22 selected (section 4: `c01` to `c04`), or `null` for a cell with no holdout set. It must be in
  the repo and committed (the tree must be clean).
- **The dataset** each config names (`data/cme`): its `manifest.json` must have the sha256 the freeze block lists.

## Running it

```bash
git fetch origin
npm run eval:futures-log -- --against origin/master        # post `lines` and `log head` on #441 first
timeout --signal=TERM 4h npm run eval:futures-holdout -- --sets <sets file>
npm run eval:futures-log -- --expect-lines <n + 1>          # post the new `lines` and `log head` on #441
```

The 4-hour cap is the one of section 6 ("Runs, ids and caps"). The before and after steps are those of
[futures-read-guard.md](futures-read-guard.md), "The access log". Exit codes: 0 the read finished and its result is
written; 1 refused before any bar was read; 2 the read was made and the command did not finish.

## What it writes

| Path | What | Committed |
|---|---|---|
| `eval/futures-access.jsonl` | One line for the read (and one for a re-run's cause) | Yes, with the report |
| `eval/futures-holdout/<attempt>.record.json` | The record of the read: attempt id, approval id, commit, frozen commit, the pre-registration's sha256, dataset manifest sha256, the six config sha256s, the sets file and its sha256, the window and the logged range, the access-log line hashes (the read line, the head before it, a re-run's cause line), start, end of reads and end times, status, and the result file's sha256 | Yes, with the report |
| `eval/futures-holdout/<attempt>.emitted` | The emission marker | Yes |
| `eval/futures-holdout/<attempt>.result.json` | The classification, H1 to H5 and every figure | Yes |
| `runs/<attempt>/<cell>/` | Each cell's run folder (ledger, orders, manifest); `runs/<attempt>/replay-output.log` holds the console lines held during the replays | No (`runs/` is ignored) |

The record is written as `pending` before the guard call, `reading` after it, `replayed` when the replays end,
`emitting` once the marker exists and `finished` with the result. It may also say `interrupted`, `failed`,
`interrupted-after-emission` or `failed-after-emission`, with the error. Attempt ids are `fsd-holdout-a1` and, for
the one re-run, `fsd-holdout-a2`. No trial is written to the ledger: the read is in the access log.

## The re-run rule (the coordinator's ruling of 2026-12-08, under ruling 269)

The command enforces it from the access log and the records, never from a flag:

- At most one re-run, `fsd-holdout-a2`. A third read is always refused: two read lines under the approval id, two
  cause lines, or any file of `fsd-holdout-a2` beyond a `pending` record.
- Only when the first attempt exited before its result file was written and before any trade, R or metric was printed
  or saved anywhere: its record names the log's read line, has `emitted: false` and status `reading`, `replayed`,
  `interrupted` or `failed`, and there is no marker, result file or run folder of it.
- The same frozen commit, the same code (the commit of the first attempt is an ancestor of HEAD and the diff touches
  only the allowed paths below), the same pre-registration (sha256), dataset manifest sha256, config hashes and
  holdout sets file.
- The cause is logged in the access log first, as a line of its own:

  ```bash
  npm run eval:futures-holdout -- --log-rerun-cause "<one line, at most 500 characters>"
  ```

  It is refused unless the first attempt may be re-run and no cause is logged yet. The lane lead records the cause in
  the Decision-Log too, before the re-run.
- Any attempt that emitted a result is final, pass or fail.

### When an attempt is final

Detection is by order of writes. While the cells replay nothing about a result exists outside the process: no trade
is saved and every console line is held. When the replays end the command writes the record (`replayed`), then
creates `<attempt>.emitted` (with `O_EXCL`), then rewrites the record (`emitting`, `emitted: true`), and only then
writes the run folders, the figures, the result and the printout.

- An exception in a cell's replay (a data gap, an engine error) is a result: it is written as "not run" with the
  error, and the attempt is final (section 2: a data gap is never re-run).
- SIGTERM, SIGINT or SIGHUP before the marker: the record says `interrupted`, the command exits 2, and the one re-run
  is open once its cause is logged. After the marker: `interrupted-after-emission`, final.
- A kill that leaves no chance to write (SIGKILL, out of memory, a host reboot) leaves the record at `reading`: a
  re-run is open. If it stops between the marker and the record update, the marker makes it final.
- A refusal at the guard call (`LOG_LOCKED`, for example) leaves only a `pending` record: nothing was read, and the
  next invocation is still `fsd-holdout-a1`.

## Refusals (exit 1, nothing read)

| Code | Cause |
|---|---|
| `FREEZE_UNREADY`, `APPROVAL_NOT_IN_FREEZE`, `FREEZE_INVALID`, `FREEZE_INCOMPLETE` | The freeze block is missing, unfilled, does not list the approval id, lists a line twice or lacks the manifest or a config line |
| `TREE_DIRTY` | A modified or untracked file other than `eval/futures-access.jsonl` and `eval/futures-holdout/` |
| `NOT_AT_FREEZE`, `CODE_CHANGED` | HEAD does not descend from the frozen commit, or a path outside the allowed ones changed since it |
| `BAD_SETS`, `CONFIG_NOT_FROZEN`, `MANIFEST_NOT_FROZEN`, `DATA_TOO_SHORT` | The sets file, a config or the dataset manifest is not the frozen one, or the data starts after a cell's warm-up |
| `READ_SPENT`, `CAUSE_NOT_LOGGED`, `THIRD_READ`, `RECORD_MISMATCH`, `LOG_INCONSISTENT`, `INPUTS_CHANGED` | The re-run rule above |
| `LOG_BROKEN`, `LOG_LOCKED` | The access log does not verify, or its lock is held ([futures-read-guard.md](futures-read-guard.md)) |
| `LOCKED` | `eval/futures-holdout/.holdout.lock` exists: another holdout command runs, or one crashed. Confirm none runs, then `trash` it |

The allowed paths between the frozen commit and HEAD are the pre-registration, `docs/go-no-go/`, `docs/reports/`,
`eval/trials/`, `eval/futures-access.jsonl` and `eval/futures-holdout/`. `CONCURRENT_READ` (exit 2) means another
read under the approval id reached the log between the checks and the guard call; the command stops before any bar.

## Limits

- The command does not check section 7 item 1 (the holdout is read only if the pooled out-of-sample result passed and
  the results PR merged): that is the procedure's, and the lane lead's.
- The pre-registration is not compared with the frozen commit's copy. The freeze PR adds the freeze block and the
  re-run ruling to section 7, so the two differ by design; the code check (`CODE_CHANGED`) and the recorded sha256
  stand in for it, and the results PR shows `git diff <frozen commit> <run commit>`.

- Like the read guard, this is for honest automation, not a security boundary: anyone with the data can read it
  directly, and anyone who can rewrite the repo and its history can rewrite the log and the records. The defence is
  review, the `--against` and `--expect-*` checks of the access log, and the issue comments that record its line count
  and head.
- The emission rule sees what this process writes. Output a person writes by hand outside it is outside the rule.
- Tests use small synthetic datasets and a shortened window (a test seam that takes effect only inside a Jest run).
  The command has never run on real data.
