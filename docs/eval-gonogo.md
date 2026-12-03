# The go/no-go holdout command

Prerequisite **P5** of the go/no-go pre-registration ([preregistration.md](go-no-go/preregistration.md), sections 5, 6,
8 and 9; issue #196). One command reads the locked holdout **once**, for **both** finalists, and reports each as
consistent, inconsistent, too few trades to tell, or not run, with each of H1 to H6 shown. Backtest only: no order is
placed and nothing talks to an exchange.

Code: `src/backtest/gonogo.js` (the logic), `scripts/eval/gonogo.js` (the command), and `withGonogoRead` in
`src/backtest/holdout.js` (the one guarded read). Tests: `__tests__/eval.gonogo.unit.test.js` and
`__tests__/backtest.holdout.gonogo-read.unit.test.js`. They run on a scratch copy of the eval folder with synthetic bars
and a scratch boundary, and never touch `eval/holdout-access.jsonl` or market data.

**The document governs.** Where it was silent, the choice made is under "Choices where the document is silent".

## Before you run it

Once only. Check each of these first; a refusal (exit code 1) costs nothing, a mistake after the read cannot be undone.

1. The results PR is merged, and it names the two finalists and the parameter set each takes to the holdout. Read them
   there: the G1 parameter set (`--g1-candidate`) and the G2 finalist's config file.
2. Run it inside `tmux` or `screen` (or detach it as section 9 says), so a dropped connection does not kill it. SIGHUP,
   SIGTERM and SIGINT are saved as an "interrupted" result, but a kill that cannot be caught (`kill -9`, out of memory)
   saves nothing beyond the last write. You are at the freeze PR's merge commit (or a later commit that differs only as the refusal table allows), the freeze
   block is filled, and the commit is clean. Create the log folder first: `mkdir -p gng-logs`. `/gng-logs/` must already
   be in `.gitignore` (the freeze PR adds it, section 9); if it is not, the log file the shell creates makes the tree
   dirty and the command refuses.
3. `eval/holdout-access.jsonl` has no line yet (`npm run eval:holdout` shows 0 go/no-go reads).
4. The holdout bars and funding are fetched ([data.md](data.md)) and the data manifest reaches back to the warm-up start.
5. The machine is the one the freeze block records (Node 22, the major version CI uses; at least 12 GB of free memory
   for `--max-old-space-size=12000`).

## The command

Run it from the repository root. Section 9 fixes the id, the writer and the log (`gng-logs/holdout-a1.log`):

```bash
timeout --signal=TERM 4h node --max-old-space-size=12000 scripts/eval/gonogo.js \
  --g1 backtests/go-no-go/g1-zones-spec.walkforward.json --g1-candidate <parameter set fixed in the results PR> \
  --g2 backtests/go-no-go/<G2 finalist config> [--g2-candidate <id, if it is a walk-forward config>] \
  --approval-id ruling-269-2026-12-03 --id gng-holdout-a1 --writer gng-holdout --out runs \
  > gng-logs/holdout-a1.log 2>&1
```

Each finalist is `--gN <file>` or `--gN none`. A file is a run config, or a walk-forward config with `--gN-candidate`
naming the parameter set (`c01`, `c02`, ...) fixed in the results PR. `none` gives "not run" for that goal. The command
accepts `--id gng-holdout-a1` and `--writer gng-holdout` only: there is no second attempt. The exit code is 0 whatever
the result says. **The exit code alone does not say whether the read is spent; the access log does.** The command's own
codes are: 1, it refused before the guard call (nothing read or spent); 2, it failed or was signalled after the guard
call, and it printed `READ SPENT ... Do not rerun`. Under `timeout` and a killer the code can be another: 124 when the
cap fires, 134 for an abort, 137 for an out-of-memory or `kill -9`, and node itself exits 1 on an unhandled rejection.
**Before any rerun, read `eval/holdout-access.jsonl` (`npm run eval:holdout`): any nonzero code with a new line there
means the read is spent, exactly as for exit code 2; only a nonzero code with no new line means it is not.**
`npm run eval:gonogo -- <the same arguments>` is the same command.

The 4 h cap is section 9's for this command. Section 4's compute budget estimates the whole holdout read, two finalists
with one year each and the baselines, at under 1 hour; if the cap is reached the read is spent and "If it stops" below
applies.

## What it refuses, before it reads anything

A refusal never spends the read: each is made before the guard is called and before any bar or funding row is read.

| Refused when | Code |
|---|---|
| The freeze block of the pre-registration is empty, says it is not filled, holds an `(unfilled)` line or names no 40-character frozen commit | `FREEZE_UNFILLED` |
| The freeze block's `Approval id` line does not name the approval id as a whole token (a piece of a hash does not count) | `APPROVAL_NOT_IN_FREEZE` |
| The approval id, run id or writer has a character outside letters, digits, `.`, `_`, `-`, or the approval id is under 6 characters | `BAD_ID` |
| The tree is not clean (a modified file, or an untracked file that is not git-ignored) | `TREE_DIRTY` |
| The frozen commit is not an ancestor of HEAD | `NOT_AT_FREEZE` |
| The pre-registration differs from the frozen commit's outside its freeze block | `DOCUMENT_CHANGED` |
| Anything other than the freeze configs, `.gitignore`, `docs/go-no-go/`, `eval/trials/` and `gng-logs/` differs from the frozen commit | `CODE_CHANGED` |
| The access log does not verify | `LOG_BROKEN` |
| The approval id is already in the access log | `APPROVAL_REUSED` |
| The access log already holds any read (the holdout is spent; section 5 item 5) | `HOLDOUT_SPENT` |
| A finalist config is not in `backtests/go-no-go/`, or the freeze block does not list it with its current sha256 | `CONFIG_NOT_FROZEN` |
| A config cannot be read or parsed, fails the run command's own checks, or lacks its data manifest or funding file | `BAD_FINALIST` |
| The data manifest does not reach back to a finalist's warm-up start | `DATA_TOO_SHORT` |
| An output folder or the result file already exists | `OUTPUT_EXISTS` |

The freeze block lists a config as `` `<file name>` sha256 `<64 hex>` ``, one line each, with the name relative to
`backtests/go-no-go/` (section 8).

## What it does, once

1. **One guard call.** `withGonogoRead` calls the guard once, purpose `gonogo`, with the approval id and the whole range
   it will read: from the earliest start any finalist reads (the bars' warm-up; for carry also its funding look-back) to
   2026-12-01 08:00 UTC. It appends one line to `eval/holdout-access.jsonl`. If no finalist was given, nothing is read and
   the guard is not called.
2. **Each finalist, once.** Inside that read, G1 then G2 are replayed over 2025-12-01 08:00 UTC to 2026-12-01 08:00 UTC,
   at the frozen commit, with the costs, risk limits and parameter set of the config. The loads of bars and funding
   inside the read go through the guard as `research` requests and are allowed only while the read is open, only on the
   same eval folder and only for a range wholly inside the one logged range. Nothing else changes: any other read of
   the holdout is still refused.
3. **What is computed per finalist:** the trade log and metrics (`report.js`); for an R strategy (the zone engine) the
   random-entry baseline with 1,000 seeds and master seed 1 (`baselines.js`); the daily return series and its Sharpe
   ratio and maximum drawdown (`riskbar.js`, with the carry judged series for carry); under D (tsmom, the slow-trend
   gate) the `perpetual_long` daily series (`riskbar-read.js`); and the engine's halt record.
4. **The checks.** H1 mean R above 0 (R strategies). H2 Sharpe ratio above 0 (BTC; for carry, its judged series). H3
   maximum drawdown of the daily equity at most 20%. H4 mean R above the random-entry median, primary model (R
   strategies). H5 no halt. H6 Sharpe ratio at or above the `perpetual_long` Sharpe ratio (strategies under D). The
   result is, in this order: **not run** (the run did not finish); **too few trades to tell** (an R strategy with fewer
   than 30 trades, checked before every other check); **inconsistent** (at least one applicable check fails);
   **consistent**.
5. **No retry.** An error thrown inside one finalist's run (a crash, a data gap, a stopped run, a halt of the process
   it runs in) is "not run" with the error (also in `error.json` of its run folder), and the other finalist still runs.
   Nothing is run twice. What this does not cover: the process being killed (the 4 h cap, out of memory) or a failure
   after both runs. The result file is written as soon as the read is spent and after each finalist, and SIGTERM, SIGINT
   and SIGHUP save it as "interrupted" before exit code 2, so the figures so far survive; see "If it stops".

## What it writes

| Path | Holds |
|---|---|
| `eval/holdout-access.jsonl` | One new line, from the guard (commit it with the holdout report) |
| `<out>/gng-holdout-a1-g1/`, `<out>/gng-holdout-a1-g2/` | The run folders: ledger, requests, decisions, manifest, trade log, metrics, report (`error.json` when the run did not finish) |
| `<out>/gng-holdout-a1-result.json` | Both finalists' figures, the H1 to H6 table and the result, the guard's record. Written right after the guard call (`status` `incomplete`), after each finalist, and at the end (`complete`); `interrupted by SIGTERM` after a signal |
| standard output | The same result as text, and the progress lines |

No trial is written: the read is recorded in the access log, and the holdout runs are not counted in N. The run
manifests say so (`trial.trial_id` is null).

## If it stops, crashes or is killed

The read is spent when the guard call has appended its line, whatever happens next. Do not rerun: a rerun is refused
(`HOLDOUT_SPENT`) and, under section 5 item 5, the holdout is not read again under any approval id.

1. **Tell whether the read is spent:** `eval/holdout-access.jsonl` has one new line (`npm run eval:holdout`), or a rerun
   says `HOLDOUT_SPENT`, whatever the exit code was (1, 2, 124, 134, 137). If the file has no new line, nothing was
   spent: fix the cause and run again.
2. **Where the figures are:** the log `gng-logs/holdout-a1.log`; the run folders `<out>/gng-holdout-a1-g1` and `-g2`
   (a finished one holds the ledger, manifest, trade log and report; a stopped one holds `error.json`); and
   `<out>/gng-holdout-a1-result.json` with its `status`.
3. **What to commit:** the new line of `eval/holdout-access.jsonl`, the log, the result file and the run folders
   (`git add -f`) in the PR that reports the result.
4. **What to report:** each finalist as the file says: a finalist with no finished run is "not run" with the error, and
   the holdout is spent (section 5 item 5; section 6 has the sentence). Testing again needs data after 2026-12-01, a
   new boundary set by the owner and a new pre-registration.

## What it will never do

- Call the guard twice, or read the holdout under a second approval id, after a crash or a result.
- Retry a run, or run a finalist again with other settings.
- Read any bar or funding row before the guard has logged the read, or outside the logged range.
- Change a finalist, a parameter set, a criterion or a sentence of section 6 because of what it finds.
- Run on an unfrozen config, an unfilled freeze block, a dirty tree or changed code.

## Choices where the document is silent

Each takes the reading that makes a second look or a favourable reading harder.

- **One grant.** Every loader calls the guard with `research`, which refuses the holdout, so the read needs a way to let
  the loaders of the one logged read through. `withGonogoRead` opens an in-memory grant for exactly the logged range,
  ends it when the work ends or throws, and cannot be opened twice. The alternative, a scratch eval folder with a later
  boundary, would defeat the guard.
- **The approval id and the run id are different things.** `--approval-id` is the owner's id (section 5 item 2, which the
  freeze block must name); `--id gng-holdout-a1` names the run (section 9).
- **The read range** is the earliest of every start the runs read, not only the bars' warm-up, so a carry finalist's
  funding look-back is inside the logged range.
- **The tree at the frozen commit's merge.** The freeze block cannot name its own merge commit, so the command accepts
  HEAD when the frozen commit is its ancestor, the pre-registration is unchanged outside the freeze block and only the
  paths in the refusal table differ (the freeze PR's configs and `.gitignore` line, the results and the ledger).
- **A spent holdout** is refused under any id, not only the same one (section 5 item 5).
- **A figure that cannot be computed does not hold** (section 4's rule): a run that finished but whose series, report or
  baseline cannot be computed is inconsistent with the reason, never consistent.
- **A halt of any kind fails H5**, including `stuck-handler`: section 4's re-run rule does not apply, because section 5
  item 5 forbids a second read.
- **R strategy** means the zone engine (`strategy` zones); the 30-trade check counts its trades with an R multiple.
- **When the report step fails** for an R strategy, its trade count is unknown, so the 30-trade check cannot run: H1 and H4
  fail as not computable and the result is inconsistent, with the reason, never consistent.
- **No finalist** (both `none`) reads nothing and does not call the guard.
- **Point estimates.** H2, H3 and H6 use the Sharpe ratio and maximum drawdown of `riskmetrics.js` as they are, with no
  standard-error adjustment (section 5 item 3: "the holdout checks are point estimates").

## Limits

The guard is a tripwire, not access control: the approval id is public, and anyone with the data can read the files
directly ([eval-holdout.md](eval-holdout.md), "Limits"). The grant is process-wide while it is open: the command runs
nothing else in that process.
