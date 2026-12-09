# The futures scoring: A1 to A8, B1 to B3 and C1 to C4 per cell, per instrument and pooled

Prerequisite **F6** of the futures supply/demand pre-registration ([preregistration-futures.md](go-no-go/preregistration-futures.md),
section 6; issue #440). One command reads the six walk-forwards of the test and computes every criterion of go/no-go
section 4 that applies, plus A8, for each of the six cells, for each instrument (its two cells together) and pooled over
the six cells. **The pooled result decides, together with A8**; every other figure is printed and decides nothing.
Backtest evaluation only: nothing is replayed, no trial is written, nothing places an order or talks to an exchange, and
the holdout is never read.

Code: `src/backtest/futuresscore.js` (the pooling and the criteria), `scripts/eval/futures-score.js` (the command).
It reuses `stitchedscore.js` (A1 to A7 and the random entry), `overfitting.js` (B1 to B3), `riskbar.js` and
`riskbar-read.js` (C1 to C4 and the walk-forward folder readers); it holds no second copy of a formula.
Tests: `__tests__/eval.futuresscore.unit.test.js` (the pooling against hand-worked figures, six synthetic cells through
every criterion and each way to fail), `__tests__/eval.futuresscore.run.unit.test.js` (a real walk-forward folder
read as each of the six cells, and the command) and `__tests__/eval.futuresscore.allflat.unit.test.js` (an all-flat
walk-forward folder through the doubled-cost command, the score, the command and the gate's recompute).

**What it needs.** The six walk-forwards (`es`, `nq`, `gc`, each `daily` and `hourly`) in the walk-forward format of
[backtest-walkforward.md](backtest-walkforward.md), each with its doubled-cost output
([eval-risk.md](eval-risk.md#the-doubled-cost-file)), its log, and the `baselines.json` of each test run
([backtest-baselines.md](backtest-baselines.md)), whose weekly random-entry series is B3's benchmark. Producing them on
CME data is the job of the futures run path (#458); this command is built and tested on synthetic folders.

It also reads two things that have no option on the command line:

- **The trial ledger**: this repository's `eval/trials` folder and the records store's (issue #572), read as one. It
  must verify, and it must hold the trials of the six walk-forwards (their train and test windows and the doubled-cost
  trials, which are in the store's). A ledger that does not verify stops
  the command with `The trial ledger does not verify: ...`; a walk-forward that is not in it, or is not complete, stops
  it with the walk-forward's id and status. N and V of B1 come from the whole ledger.
- **The 1-minute bars** of each test window, read through the holdout guard with purpose `research` (the manifest named in
  each test run's config). A window that reaches into a holdout, or a bar file that is missing or does not match its
  manifest, stops the command. Nothing is read from the holdout.

Any such stop, a log that cannot be read (`The log of <cell> (<path>) cannot be read`), a log that is empty, truncated or
from a `--quiet` run, and a `stuck-handler` halt in a log, end the command with exit code 2 and no output folder. The
command prints nothing until it has read all six cells, so a long silent run is normal; run it under the time cap below,
with a new `--id` for every attempt (an existing output folder is refused, and no partial file is written).

## The command

```bash
R=<records-dir>
timeout --signal=TERM 4h node --max-old-space-size=12000 scripts/eval/futures-score.js --records-dir $R \
  --id fsd-score-a1 --writer fsd-score \
  --cell es:daily  --walkforward $R/walkforward/fsd-es-daily-a1  --costs2x $R/walkforward/fsd-es-daily-a1/costs2x/<id> \
  --log $R/fsd-logs/es-daily-a1.log \
  --cell es:hourly ... --cell nq:daily ... --cell nq:hourly ... --cell gc:daily ... --cell gc:hourly ...
```

**The score is a private record (rulings 292 and 293, issue #572).** It is written only inside the records store
([futures-holdout.md](futures-holdout.md), "Where the T28 records live"): `--records-dir <records-dir>` (or
`FUTURES_RECORDS_DIR`) names it, and `--out` defaults to `<records-dir>/fsd-scores`. The store must pass the shape
check (mode 0700, a git repository with no remote, outside this repository), and the output folder and every cell's
`--walkforward`, `--costs2x` and `--log` must be inside it (`OUTSIDE_RECORDS`); a refusal there reads and writes
nothing. Commit the score in the store, back the store up (`--backup`, [futures-holdout.md](futures-holdout.md)), then publish the hashes (`npm run eval:futures-records -- --write`, a PR with
`eval/futures-records.sha256` only). The printout holds every figure: keep it in the store too (for example
`... | tee $R/fsd-logs/score-a1.log`), never in a public issue, PR or comment. In public only the verdict word, with no
number.

`npm run eval:futures-score -- <arguments>` is the same command. Each `--cell` opens one cell; the `--walkforward`,
`--costs2x`, `--log` and optional `--config <12 hex>` that follow belong to it. Exactly the six cells, each once; any
other set is refused by name. There is no option for the seeds, the resamples, S, the annualisation or a threshold.

| Exit code | Meaning |
|---|---|
| 0 | The pooled criteria and A8 all pass and every input verified |
| 1 | Verified, but a criterion failed (the test fails) |
| 2 | An input did not verify (the file is written, marked `input_error`), or a cell cannot be scored: nothing is written |

It prints the verdict line, then every criterion of the pooled result, of each instrument and of each cell, with its
value, threshold and detail, and writes `<out>/<id>/futures-score.json`. Output folders are never overwritten.

## What the holdout gate reads (issue #525)

Besides the figures, `futures-score.json` holds two blocks for the holdout command's out-of-sample gate
([futures-holdout.md](futures-holdout.md), "The out-of-sample gate"). No figure depends on them.

| Field | What it holds |
|---|---|
| `verdicts.pooled` | `pass` when every pooled criterion except A8 passed and the inputs verified |
| `verdicts.a8` | `pass` when A8 passed for each of ES, NQ and GC |
| `verdicts.decides` | The result's `status`: `pass` only when both pass |
| `provenance.commit`, `tree_clean`, `dirty_count` | HEAD when the score began (null when HEAD moved before it ended), and whether `git status` listed nothing at both moments (ignored files and the trial ledger `eval/trials/` aside, as the ledger's own check does) |
| `provenance.frozen_commit`, `freeze_error` | The frozen commit of the pre-registration's freeze block, or null and why (no block yet, or one the holdout command cannot read) |
| `provenance.node_version` | The Node version the score ran on (`process.version`); the holdout gate refuses a read on another (`SCORE_NODE_MISMATCH`, #537) |
| `provenance.dataset_manifest_sha256`, `dataset_manifest_note` | The one dataset manifest sha256 that every test run of every cell names (`data.manifest_sha256` in its manifest), or null and why |
| `provenance.config_sha256` | The sha256 of each cell's `backtests/futures-sd/fsd-<cell>.walkforward.json` at that commit |
| `provenance.config_matches_walk_forward` | For each cell, whether that config, normalised as the walk-forward command does, hashes to the cell's walk-forward `config.json` |
| `provenance.trial_code` | The distinct (commit, dirty) pairs the ledger records for every train, test and doubled-cost trial the six cells read, with how many trials each covers |
| `provenance.ledger_sha256`, `ledger_n` | The fingerprint of the ledger the score read (each file's name, line count and chain head) and its N; also in `ledger.sha256` |
| `provenance.cells` | Each cell's `--walkforward`, `--costs2x` and `--log` relative to the records store (`/` separators), and its `--config` (or null): the inputs the holdout gate scores again (#529) |

The holdout gate does not trust these figures as written: it scores the cells of `provenance.cells` again with the
same function this command uses (`scoreWithRecord` in `src/backtest/futuresscore.js`) and the ledger at HEAD, and
refuses on any difference ([futures-holdout.md](futures-holdout.md), gate item 9). The walk-forward folders,
doubled-cost outputs and logs are records of the store (`walkforward/`, `fsd-logs/`), committed and hashed, so they
are unchanged at the read.

Each cell's `inputs` also gains `walk_forward_config_sha256`, `dataset_manifest_sha256` (the distinct values its
test runs name) and `trial_code` (its trials' commits). The command prints one more line, `For the holdout gate: ...`, before the last one. Run it at the
run commit with a clean tree (pre-registration section 10), then commit `futures-score.json` in the records store and
publish the hashes: the gate refuses a file the store's git does not track, a store that is not clean, and a store
whose hashes are not the published ones.

**Results in public.** The public results PR (later) holds the pre-registered verdict sentence with every number
replaced by "kept privately", plus `eval/futures-records.sha256`. The full report goes into the store.

## How each criterion is pooled

| Criterion | What is computed |
|---|---|
| A1 to A6 | The stitched out-of-sample trades of the group's cells in exit-time order, scored by `score.scoreRun`. A halt in any cell's test window fails A4 and C2 |
| A7 | Seed s is the total R over the total trades of seed s in every test run of every cell; 1,000 seeds, master seed 1; both entry models |
| A8 | Each instrument's out-of-sample total R, its two cells together, is above 0. An instrument with no trade fails |
| B1 | Deflated Sharpe ratio of the weekly net R summed over the cells. N is the ledger's count of distinct configurations, never below the parameter sets the group's cells ran; V is the ledger's pool |
| B2 | One matrix: a column per parameter set, each the weekly training R summed over the cells on the non-overlapping training windows (folds 1, 5, 9, ...); S = 16 |
| B3 | Hansen's SPA test of the pooled weekly R against the pooled random-entry weekly series (primary model), 10,000 resamples, seed 1, one model |
| C1 to C4 | The combined USD account: each cell starts every test window with the same USD 1,000,000; on each daily point of any cell the return is the cells' summed P&L over their summed equity at the previous point; a cell without a point that day has no P&L. Windows are joined in fold order, so a window edge makes no return and a flat fold adds zeros. The Sharpe ratio uses sqrt(252). C3 is by calendar year |

A criterion that cannot be computed counts as not passing and says why (`not computable: ...`). B2 has no "not
applicable" case here: the test always has four parameter sets.

**A cell whose every fold was flat** (issue #598). Go/no-go section 3: a flat fold has "no test run, zero trades and
zero return over its 3 months, kept in the stitched result (never skipped)". Such a cell's doubled-cost output is the
all-flat file ([backtest-walkforward.md](backtest-walkforward.md), "The doubled-cost output file"), and the score reads
the cell as follows; nothing else changes, no criterion is added and no threshold moves:

- A1 to A7: it adds no trade, no doubled-cost trade and no random-entry run to its groups.
- A8: its instrument's total R is the other cell's; an instrument whose two cells were both flat has no out-of-sample
  trade and fails ("An instrument with no OOS trade fails", pre-registration section 6).
- B1 and B3: its weekly net R and its random-entry weekly series are zero in every week of its test windows, so the
  pooled series add zeros for it instead of being "not computable".
- B2: its training trials ran, so its columns are added as for any cell.
- C1 to C4: it holds its USD 1,000,000 at a zero return at every daily point of its windows, in the series and in the
  doubled-cost series.

When every cell is flat, the pooled result has zero trades: A2 and A3 fail on their values, C2 passes on a zero
drawdown, B2 is computed from the training trials, and every other criterion cannot be computed and is not passing. The
status is `fail` and the command exits 1, not 2: zero trades is a result, not an input error. The holdout gate's
recompute (#529) runs this same code, so it gets the same record from the same inputs.

A cell with no test run (every fold flat) names its dataset manifest from its own training trials: the
`data.manifest_sha256` each of them recorded in the ledger (issue #600). All of them must name one value, so
`inputs.<cell>.dataset_manifest_sha256` holds that one hash and the record's `provenance.dataset_manifest_sha256` is
the single dataset hash when every cell names the same one. Two refusals, each exit 2 with nothing written:
`FLAT_MANIFEST_MISMATCH` (the training trials name more than one manifest) and `FLAT_MANIFEST_MISSING` (a training
trial records none, for example an amended trial, or the cell has no training trial). A cell that traded keeps its
test runs' manifests as its source; its training trials are not cross-checked against them. The holdout gate's check
is unchanged: it still needs `provenance.dataset_manifest_sha256` to equal the freeze block's manifest, and its
recompute (#529) runs this same code.

## Limits

- Status: the six walk-forwards can run, and the doubled-cost re-run of a futures walk-forward exists (#473, closed);
  `docs/futures-run.md` says the same.
- The six configs are under `backtests/futures-sd/` (`fsd-<root>-<preset>.walkforward.json`); a unit test checks them
  against the pre-registration. The run path that writes the walk-forwards is #458.
- The daily points of a cell come from its test runs as `riskbar-read.js` reads them. The pre-registration wants CME
  trade-date closes; until the futures run path writes its daily series that way, the series are whatever the folders hold.
- A7's random entry on a futures run uses the run's own USD settings: its fee per contract, its slippage in ticks and
  the roll fills of the held contract ([backtest-baselines.md](backtest-baselines.md), "A CME futures run", #466).
- A8 is defined per instrument, so it is computed for each instrument and for the pooled result, not for a single cell.
- B2 adds the cells' columns by parameter-set number (c01 to c04) and checks only that every cell ran the same number of
  sets and the same training windows. The six configs list the grid in the same order (a unit test checks it).
- Every cell must start every window with USD 1,000,000 (#467). A cell whose walk-forward config states another
  `startingEquity`, or none, or whose test run states another, stops the scoring with code `EQUITY`; the six configs
  carry the value and a unit test checks it against the document.
