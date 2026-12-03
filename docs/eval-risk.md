# The risk-based bar: C1 to C4, the carry judged series and D1

Prerequisite **P2** of the go/no-go pre-registration ([preregistration.md](go-no-go/preregistration.md), sections 4C,
4D and 9; issue #194). One command computes, for a walk-forward or a run that already exists, the out-of-sample daily
return series and the criteria the document fixes for it, and writes them beside the target. Backtest evaluation only:
nothing is replayed, no trial is written, nothing places an order or talks to an exchange, and the holdout is never
read.

Code: `src/backtest/riskbar.js` (pure functions: the series and the criteria), `src/backtest/riskbar-read.js` (reads
run folders, the walk-forward folder, the doubled-cost result and the log), `scripts/eval/risk.js` (the command).
Tests: `__tests__/eval.riskbar.unit.test.js` (each criterion against hand-computed values) and
`__tests__/eval.riskbar.read.unit.test.js` (run and walk-forward folders, the doubled-cost file, halts, the command).

**The document governs.** Every formula below is the one section 4C or 4D writes. Where the document was silent the
choice made is listed under "Choices where the document is silent", with its reason.

## The command

Section 9 fixes the id, the writer and the log. Run it from the repository root, after the run or walk-forward it
reads, with the same clean tree:

```bash
# a walk-forward (G1, the legacy reference, a zone variant); --run-log is that walk-forward's own log
timeout --signal=TERM 4h node --max-old-space-size=12000 scripts/eval/risk.js \
  --walkforward walkforward/gng-<name>-a1 --run-log gng-logs/<name>-a1.log \
  --id gng-<name>-risk-a1 --writer gng-<name>-risk > gng-logs/<name>-risk-a1.log 2>&1

# a run (tsmom, carry); --costs2x is its doubled-cost twin run
timeout --signal=TERM 4h node --max-old-space-size=12000 scripts/eval/risk.js \
  --run runs/gng-<name>-a1 --costs2x runs/gng-<name>.costs2x-a1 --run-log gng-logs/<name>-a1.log \
  --id gng-<name>-risk-a1 --writer gng-<name>-risk > gng-logs/<name>-risk-a1.log 2>&1
```

`npm run eval:risk -- <arguments>` is the same command without the heap flag. `-a2` exists only under the re-run rule
of section 4.

| Argument | Meaning |
|---|---|
| `--walkforward <folder>` or `--run <folder>` | The target: exactly one |
| `--costs2x <path>` | For a run: its doubled-cost twin run folder. For a walk-forward: the doubled-cost file of issue #173 (or its folder). Optional for a walk-forward, which finds the file itself (below) |
| `--run-log <file>` | The log of the command that made the target, for the halt record of section 1. Needed for every strategy that runs the engine; the benchmarks (tsmom, carry) do not use the engine, so no risk limit applies to them and the log may be left out |
| `--id`, `--writer` | Required. The command writes no trial, so the writer is only recorded in the output, as section 9 says |

It writes `<target>/risk/<id>.json` and `<target>/risk/<id>.md` (inside `walkforward/` or `runs/`, both git-ignored),
prints the `.md` text, and refuses an id that already exists. Exit code 0 whatever the criteria say; 1 only for a bad
argument, an existing output, or (carry runs) a `judged-daily.json` that differs or cannot be written, below.

### The one other file: `judged-daily.json` (carry runs)

For a **carry run** target (`--run`, strategy `carry`), and only then, the command also writes
`<run folder>/judged-daily.json`. It is the only file the command writes into a run folder; everything else goes under
`risk/`. It exists because the go/no-go's pooled carry comparison (issue #163) needs the carry benchmark's judged daily
series (section 4C) and must read the very series this command judged, not compute it a second way. No file is written
for a run of any other strategy, for a walk-forward, or when the run cannot be read.

```json
{"run_id": "<run id>", "ledger_sha256": "<ledger_sha256 of the run's manifest>",
 "points": [{"time": "<ISO 8601 daily point>", "r": <judged daily return>}, ...]}
```

`points` is `judgedReturns` as the bar uses it: one point per daily return, dated at the daily point that ends it,
`r` the USD return on a day short at both ends and 0 otherwise. `run_id` and `ledger_sha256` bind the series to its
run and to the ledger the run's hashes were checked against; a reader refuses a file whose pair does not match its
trial.

The write is atomic (a temp file in the run folder, then a hard link to the final name) and the bytes are deterministic
(2-space JSON, a final newline), so running the command again on the same run leaves the file as it was. A file that is
already there and differs is never replaced: the command stops with exit code 1 before it writes anything else.

Order and failures: the command checks the id, reads the run, then writes `judged-daily.json` first, then
`risk/<id>.json` and `.md`. If a later write fails, `judged-daily.json` stays; running again with the same id is safe, because identical
bytes are kept ("unchanged") and the rest is written then.

Exit code 1 for this file has two causes. `already exists and differs`: the file there is not the series this run now
judges. The run's hashes are verified, so the code that builds the series changed since the file was written. Compare
the file's `points` with the `series.values` of an earlier `risk/<id>.json` of this run; then move the old file aside
by hand (`trash <run>/judged-daily.json`) and run the command again, or stop and file an issue if the series should
not have changed. A fresh `--id` does not help, the file is not per id. `cannot write <file>: <code>`: the run folder
is not writable, or its filesystem refuses hard links (the write needs `link`).

A run killed hard (SIGKILL, or SIGTERM from the `timeout` wrapper) between the temp write and its removal can leave
`.judged-daily.json.<pid>.tmp` in the run folder. It never has the final name and is safe to `trash`.

An all-zero series (a carry run never short at both ends) is written like any other; it is not a pass, and C1 for it is
"not defined".

## What it reads

- **A run folder**, checked against every hash its manifest holds (config, ledger, order and decision records, data
  manifest; `verifyRunHashes` of the baselines). An edited run is not read.
- **A walk-forward folder**: `progress.json` must say `done` (an incomplete walk-forward fails every criterion,
  section 4, "Time caps"), `config.json` must hash to the `config_sha256` in `metrics.json`, and `folds.json` gives each
  fold's test window, whether it was flat and its test run id. Each test run folder is checked as above and must cover
  exactly its fold's test window.
- **The 1-minute bars** of each run's own window, to mark the account at each daily point, as the report does. They
  are loaded through the holdout guard with purpose `research` ([eval-holdout.md](eval-holdout.md)): a window inside
  the holdout is refused, not read. Funding for the `perpetual_long` series is read the same way.
- **The doubled-cost result** and **the log** (below).

Any input that cannot be read becomes the named reason of the criterion that needs it, which then fails. Nothing is
`NaN`, and a missing input is never a pass (section 4: "A criterion that cannot be computed counts as not passing").

## The series (section 4C)

- **Daily points**: `dailyPoints` of `src/backtest/riskmetrics.js` at the venue's daily boundary (Deribit: 08:00 UTC),
  equity marked as the report marks it (`equityPoints`). A daily return is `E(k) / E(k-1) - 1`, dated at the point that
  ends it; -100% after equity reached 0.
- **A run**: its own daily returns in BTC.
- **A walk-forward**: the test runs' daily returns joined in fold order. A flat fold adds a zero return for each daily
  point of its window: one zero for each return a run over that window would have. Every test window starts from a
  fresh 1 BTC, so the joined series is a list of returns, and the equity C2 reads is those returns compounded from 1.
- **The carry benchmark's judged series**: for each daily return, the USD return (BTC equity times the last 1-minute
  close at each daily point, as `usdView` values it) when the position was short at both the point that starts the
  return and the one that ends it, and 0 otherwise. A carry run that is never short has an all-zero series: C1 is not
  defined and fails. Its full BTC series and its USD view are written beside it and decide nothing; they are printed
  in separate tables and are not comparable with it or with each other.

## The criteria

| # | Formula (section 4C) | Threshold | Code |
|---|---|---|---|
| C1 | Sharpe ratio (mean over sample standard deviation of the daily returns, times sqrt(365)) minus 1.96 times its standard error (`sqrt((1 + SR²/2 - skew SR + (kurtosis - 3)/4 SR²) / n)`, daily SR, population skew and raw kurtosis, times sqrt(365)) | above 0 | `seriesMetrics` of riskmetrics.js on the compounded series; `criterionC1` subtracts 1.96 SE |
| C2 | Maximum drawdown of the compounded daily equity; and no halt (section 1) | at most 20% | `seriesMetrics` `max_drawdown`; the halt record (below) |
| C3 | L_y = sum of ln(1 + r) over the daily returns of UTC year y, L their total: L above 0 and no L_y above 0.5 L | holds | `criterionC3` |
| C4 | C1's value on the doubled-cost run | at or above 0 | `criterionC4` |
| D1 | (SR_s - SR_b) - 1.96 sqrt((2 - 2 rho + (SR_s² + SR_b² - 2 SR_s SR_b rho²) / 2) / T), SR the **daily** Sharpe ratios of the strategy and of the `perpetual_long` series over the same T days, rho their correlation (Jobson and Korkie 1981, with Memmel's 2003 correction) | above 0 | `criterionD1`; SR = `seriesMetrics` Sharpe / sqrt(365) |

1.96 is written as 1.96, as the document writes it. A criterion that is not defined (fewer than 3 daily returns, no
variance, a -100% return in C3, no doubled-cost result, no `perpetual_long` series) fails with its reason. For the
carry benchmark C1 to C4 use the judged series, and C4 the judged series of its doubled-cost twin.

**C1 in BTC for ranking.** The output also gives `btc_c1_for_ranking`: C1 on the full BTC daily series, which section 4
("One currency for ranking and comparison") uses to rank the G2 finalists and in the benchmark sentences of section 6.
For every candidate but carry it equals C1.

**Who faces D.** Section 4D names the tsmom candidates and the slow-trend gate (issue #97). The command applies D when
the run's strategy is `tsmom` or when a config holds `slowTrendGate` set to anything other than `off` (the key the
gate's PR adds, written into the normalised config only when on). For carry it says why D does not apply; for any
other candidate, that section 4D does not name it. The `perpetual_long` series is section 4D's: a constant
coin-margined long of 1x the starting equity at the first open (rounded down to 10 USD contracts), bought at the first
open plus the slippage at the taker fee, funding from the run's own history file (checked against its recorded
sha256), marked at the strategy's daily points in BTC and never sold. It is `constantLong` of the baselines at leverage
1 ([backtest-baselines.md](backtest-baselines.md), `constant_long_1x`). For a walk-forward it is one long over the
whole out-of-sample span, at the joined daily points.

## Halts (section 1)

C2 fails when a run halted. The record is the log of the command that made the run, as section 1 says: every
`RISK LIMIT` line whose action is a halt. In a walk-forward log each line belongs to the window named by the nearest
`[walkforward] fold k/F train|test` line before it; a halt in a training window is reported (`training_halts`) and
changes nothing, a halt in a test window fails C2 with "halted by `<limit>`". A halt line before any fold line cannot be
placed and counts as a test halt. The log must be the target's own: a walk-forward log must hold its
`Config sha256: <hash>` line and its `[walkforward] Wrote ...<id>:` line, a run log its `[backtest] Wrote ...<run id>:`
line. A missing, unreadable or foreign log fails C2 for a strategy that runs the engine.

## The doubled-cost result (C4)

- **A run**: `--costs2x` names its twin run. The twin's config must be the run's with maker fee, taker fee and slippage
  ticks exactly doubled (section 4A; funding is not doubled) and nothing else changed except `family` and `purpose`.
- **A walk-forward**: the output of issue #173 (P1). Without `--costs2x` the command looks for exactly one
  `walkforward/<id>/costs2x/<costs2x id>/costs2x.json`; none, or more than one, fails C4 with that reason.

### The doubled-cost file

Proposed on issue #173 for P1 to write (location relative to the walk-forward folder; `<costs2x id>` is the `--id` of
section 9, for example `gng-g1-zones-spec-costs2x-a1`):

```
walkforward/<walk-forward id>/costs2x/<costs2x id>/
  costs2x.json              written last, only when every fold is done
  progress.json             optional, as the walk-forward writes it
  runs/<run id>/            one run folder per fold that traded, e.g. f01-test-c03-costs2x
```

```json
{
  "kind": "walkforward-costs2x",
  "version": 1,
  "id": "gng-g1-zones-spec-costs2x-a1",
  "writer": "gng-g1-zones-spec-costs2x",
  "status": "done",
  "walkforward": {"id": "gng-g1-zones-spec-a1", "config_sha256": "<metrics.json config_sha256>",
                  "folds_sha256": "<sha256 of the bytes of folds.json>"},
  "costs": {"makerFee": 0.0003, "takerFee": 0.0007, "slippageTicks": 4, "funding_doubled": false},
  "folds": [
    {"fold": 1, "test_from": "2020-05-01T08:00:00.000Z", "test_to": "2020-08-01T08:00:00.000Z", "flat": false,
     "selected": "c03", "source_run_id": "f01-test-c03", "run_id": "f01-test-c03-costs2x",
     "trial_id": "<the ledger trial id of that run>", "ledger_sha256": "<that run manifest's ledger_sha256>"},
    {"fold": 2, "test_from": "2020-08-01T08:00:00.000Z", "test_to": "2020-11-01T08:00:00.000Z", "flat": true,
     "selected": null, "source_run_id": null, "run_id": null, "trial_id": null, "ledger_sha256": null}
  ]
}
```

The reader (`readWalkForwardCosts2x`) refuses the file, and C4 fails, unless: `kind` and `version` match and `status` is
`done`; `id` is a plain folder name; `walkforward` names this walk-forward's folder name, config hash and `folds.json`
hash; `funding_doubled` is `false`; it lists the same folds with the same windows, flat folds, selected candidates and
source test runs (no new selection, a flat fold stays flat); and each run folder verifies against its manifest, carries
the named ledger hash and trial id, and is its fold's test run with maker fee, taker fee and slippage exactly doubled
and nothing else changed except `family` and `purpose`.

## Output

`<id>.json`: `kind` `risk-bar`, `version` 1, `id`, `writer`, `created_at`, `git` (`commit`, `dirty`),
`writes_trial: false`, `target` (`kind`, `path`, `id`, `config_sha256`, `strategy`), `judged_series` (`btc` or
`carry_judged_usd`), `series` (`from`, `to`, `daily_returns`, `segments` with each fold's window, run id or flat flag
and count, `values` as `[time, return]` pairs), `criteria` (C1 to C4, each `id`, `value`, `threshold`, `pass`, `reason`,
`inputs`), `passes_c`, `btc_c1_for_ranking`, `btc` (the BTC series when it is not the judged one, and its
`seriesMetrics`), `carry` (judged-series metrics, short days, the USD view), `d` (`applies`, `reason`, and when it
applies `perpetual_long` with its definition, costs, series and metrics, and `D1`), `passes` (C1 to C4, and D1 where D
applies), `doubled_cost` (where it was read from, or why not), `halts`. A target that cannot be read gives `error` and
every criterion failed with that reason.

## Functions for the holdout command (#196)

`src/backtest/riskbar.js` takes series, not folders, so the holdout command can pass its own runs:
`dailyReturns(points)`, `judgedReturns(points, firstOpen)`, `flatReturns(fromMs, toMs, dayOffsetMs)`,
`joinSegments(segments)`, `criterionC1(series)`, `criterionC2(series, halts)`, `criterionC3(series)`,
`criterionC4(doubledSeries, missingReason)`, `criterionD1(series, holdSeries, missingReason)`,
`criteriaC({series, doubled, doubledMissing, halts})`, `haltsFromLog(text, target)` and
`riskBar({btc, btcDoubled, carry, doubledMissing, halts, d})`. A series is `{from_ms, to_ms, returns: [{time, r}]}`.
`src/backtest/riskbar-read.js` gives `readRun(runDir, {loadHistory})` (a run's points, series and carry judged series)
and `perpetualLong(run, series, {loadHistory, bars})`.

## Choices where the document is silent

- **The command's name and flags.** Section 9 fixes only the id, the writer and the log; the name `scripts/eval/risk.js`
  (`npm run eval:risk`) and the flags are this change's.
- **Where it writes.** Beside the target (`<target>/risk/<id>.json`), inside the folders that are already git-ignored,
  so the run commands' clean-tree check is not tripped by an untracked file.
- **A flat fold's zeros**: one per daily return a run over the same window would have, at the same daily points.
- **The year of a daily return (C3)**: the UTC year of the point that ends it (time minus 1 ms), the rule of
  `by_year` in riskmetrics.js and docs/backtest-metrics.md. With 08:00 daily points the return from 31 December 08:00
  to 1 January 08:00 counts in the new year.
- **Halts**: a `stuck-handler` halt is a halt here too. Section 1 sends that case to the re-run rule, which the
  coordinator applies; this command does not decide a re-run, and counting it keeps C2 from passing a run that stopped.
  A halt line that cannot be placed in a window counts as a test halt.
- **The `perpetual_long` series has no exit fee.** Section 4D describes it as bought at the first open with the taker
  fee, charged funding from the history and marked at the daily points; it names no sale. The R path's `perpetual_long`
  row (which closes at the last close with a taker fee and pays the constant rate only) does not fit "funding from the
  same history", so the never-sold `constantLong` is used. Leaving out the exit fee makes the hold's last return
  slightly higher, so D1 is, if anything, harder to pass.
- **D for the slow-trend gate** is detected by the `slowTrendGate` key of its open PR (#159). If that PR merges under
  another key, this detection must change before the freeze.
- **The Sharpe ratio of the joined series** is `seriesMetrics` on the returns compounded from 1: the same returns, up
  to rounding. After a -100% return the compounded equity is 0, and riskmetrics' rule makes every later return -100%;
  C2 (drawdown 100%) and C3 (not defined) fail in that case anyway.
- **The correlation in D1** is the Pearson correlation of the two daily return series; riskmetrics.js has none.

## Limits

- The standard errors assume independent daily returns (section 4C and 4D say so); daily returns of a trend follower
  are autocorrelated, so the true error can be larger.
- The halt record is only as good as the log: the command checks the log belongs to the target, not that it is
  complete beyond its final `Wrote` line.
- For a walk-forward of carry runs the USD view is left in each test run's own report; only the judged series is joined.
- The doubled-cost file format is a proposal until issue #173 builds it; the reader is the one function
  `readWalkForwardCosts2x`, so a change agreed there changes one place.
