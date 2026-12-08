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
every criterion and each way to fail) and `__tests__/eval.futuresscore.run.unit.test.js` (a real walk-forward folder
read as each of the six cells, and the command).

**What it needs.** The six walk-forwards (`es`, `nq`, `gc`, each `daily` and `hourly`) in the walk-forward format of
[backtest-walkforward.md](backtest-walkforward.md), each with its doubled-cost output
([eval-risk.md](eval-risk.md#the-doubled-cost-file)), its log, and the `baselines.json` of each test run
([backtest-baselines.md](backtest-baselines.md)), whose weekly random-entry series is B3's benchmark. Producing them on
CME data is the job of the futures run path (#458); this command is built and tested on synthetic folders.

## The command

```bash
timeout --signal=TERM 4h node --max-old-space-size=12000 scripts/eval/futures-score.js --id fsd-score-a1 \
  --writer fsd-score --out fsd-scores \
  --cell es:daily  --walkforward walkforward/fsd-es-daily-a1  --costs2x walkforward/fsd-es-daily-a1/costs2x/<id> \
  --log fsd-logs/es-daily-a1.log \
  --cell es:hourly ... --cell nq:daily ... --cell nq:hourly ... --cell gc:daily ... --cell gc:hourly ...
```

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

## Limits

- The six configs under `backtests/futures-sd/` are part 2 of #440. The run path that writes the walk-forwards is #458.
- The daily points of a cell come from its test runs as `riskbar-read.js` reads them. The pre-registration wants CME
  trade-date closes; until the futures run path writes its daily series that way, the series are whatever the folders hold.
- A7's random entry reads each test window's bars through `baselines.costSettings`, which supports inverse contracts only
  (the linear broker task V01b), so on futures folders it stops with that message until the broker supports them.
- Every cell is assumed to start every window with the same equity; the combined return does not depend on the amount.
