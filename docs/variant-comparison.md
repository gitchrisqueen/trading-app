# Variant comparison report

Task V12 of section 8 of [the strategy alignment plan](plans/strategy-alignment-plan.md)
([#106](https://github.com/gitchrisqueen/trading-app/issues/106)). The report puts every variant and benchmark next to
the zone baseline, grouped so that only like is compared with like. It is built from committed inputs only, so anyone
can regenerate it, and a unit test fails when a committed report is not exactly what its inputs give. Backtest
evaluation only: nothing here places an order or talks to an exchange, no backtest is run, and nothing reads the
holdout.

Reports: `docs/reports/<date>-variant-comparison.md`.

```bash
npm run report:variants -- --date 2026-12-04   # pin the committed ledger now and write (or refresh) that report
npm run report:variants -- --check             # write nothing; exit 1 when a committed report is stale
```

Code: `src/backtest/variantcompare.js` (pure: groups, figures, rendering) and `scripts/backtest/variant-report.js`
(the command: snapshot, rebuild, check). Test: `__tests__/backtest.variantcompare.unit.test.js`, whose first test is
the check.

## A report is a dated snapshot

Writing a report pins, in a comment line inside it, the record count and head hash (sha256 of the last line) of every
ledger file, the sha256 of every score card, and the engine epoch of every commit it shows. The check rebuilds each
report from exactly those ledger records and cards, so:

- a trial added later does not change an existing report, and a PR that adds trials does not have to touch it;
- a hand edit of the generated part, a ledger file cut below the pinned records, or a changed card fails the check;
- a newer report is a new run of the command, in its own PR (`--date` with a new date, or the same date to refresh).

Only the part between `<!-- generated:begin ... -->` and `<!-- generated:end -->` is generated. Everything outside the
markers is hand-written commentary that the command keeps as it is.

The leaderboard columns come from the leaderboard built in memory from the same pinned ledger
(`generate` of `scripts/eval/leaderboard.js`), not from the committed leaderboard files. A change to the leaderboard's
promotion rule therefore changes the regenerated report, and its check then fails until the report is regenerated.

## Inputs

| Input | What the report takes from it |
|---|---|
| The trial ledger (`eval/trials/`), pinned | Every started trial: family, run id, commit, market, range, status; for finished trials the trade count, mean R, standard deviation of R, R series hash and weekly R |
| The leaderboard, rebuilt from the pinned ledger and cards | Promoted or not, the failed promotion conditions, N, the holdout start, a row's note |
| `docs/reports/variant-comparison/halts.json` | The risk-limit halt of a trial (limit, date, drawdown at the halt), copied from the committed result doc named in its `source`. It is the fallback for the finished records written before issue #245, which hold no `halt` field: the report reads a record's own `halt` when it has one ([eval-trials.md](eval-trials.md), "The halt record") and this file only for the others |
| git history, when writing | Which epoch boundaries each commit contains (`git merge-base --is-ancestor`). Every trial commit must be present: a squash-merged branch commit is fetched from its PR head (`git fetch origin pull/<n>/head`). Pinned in the report; the check compares the pin with git whenever the full history is there (a shallow CI checkout has none, so CI checks the rest) |

A halt record must name a finished trial with the same run id, and a halt date must lie in the trial's range, or both
the command and the check refuse. A trial with no record shows `not recorded`.

## Grouping: like with like

- **Range.** Two ranges are compared: one year (2024-12-01 to 2025-12-01) and the full research range (2019-05-01 to
  2025-12-01). A full-range trial may start later, up to 2019-07-01, when its market's history is too short for the
  warm-up before 2019-05-01 (the ETH legs of #204 start on 2019-06-17); its start is printed after the market. A trial
  on any other range, and every amended trial, is only counted, by family, under "Not compared here".
- **Engine epoch.** These merged PRs change which trades the zone engine takes, so trials on either side of one are not
  comparable: #149 (T21 odds-enhancer scoring), #145 (T24 risk limits in every backtest), #184 (#179, no entry sent
  once price is inside the zone) and #207 (#193, one bracket per zone pair). Each range has one table per epoch,
  headed with the boundaries its commits contain and lack. No table mixes epochs.
- **Paired baseline.** Within a table, a variant row names the one `zone-baseline` trial on the same commit, market and
  range. With none on that commit, it names the first (by trial id) `zone-baseline` trial of the same epoch, market and
  range, marked `another commit, same epoch`, but only when every such baseline has the same R series; otherwise it
  says the baselines differ, or that there is none. It says `identical R series` when the two R series hashes and trade
  counts are equal: the setting changed no trade.

## Columns

| Column | Meaning |
|---|---|
| Trades | The ledger's `n_trades`: trades with an R multiple. 0 for the benchmarks, which trade positions without a stop |
| Mean R net [95% t interval on per-trade R, no adjustment for dependence] | The ledger's mean R, net of costs, with a plain t interval: mean +/- t(0.975, n-1) x sd / sqrt(n). It treats trades as independent. It is not the leaderboard's score or the variant docs' interval, which are weekly block bootstraps (see Decisions). `(small)` marks fewer than 30 trades, where the spread itself is poorly estimated |
| Smallest detectable edge (R) | (t(0.975, n-1) + 0.8416) x sd / sqrt(n): the smallest true mean this count would tell from zero with 80% power |
| Weekly-close drawdown (R) | The largest fall of cumulative R between weekly closes of the ledger's weekly R series. In R, not in percent of equity, and a lower bound on the trade-by-trade drawdown |
| Halt | From the finished record's `halt` when it has one, else from `halts.json`: the limit, the drawdown at the halt and the date; `none` (with the source's note) or `not recorded` |
| Promoted | `yes`, or `no` with a letter for the list of failed promotion conditions in "Why not promoted" |

Under each table, a row with a leaderboard note (for example a benchmark with no R trades) gets that note.

## Decisions

| Decision | Reason | To undo |
|---|---|---|
| A report pins its inputs instead of always following master | Trials land from several machines through the day; an always-current report would fail every PR that adds a trial, in a file that PR never touched | Check against the whole ledger, as the leaderboard does |
| A t interval on per-trade R, not the weekly block bootstrap of the leaderboard's score and the run reports | The bootstrap resamples weeks of trades, so it needs each trade's R and week. The ledger holds only n, mean, sd and the R sum per week (no trade count per week), and the trade lists live in run folders and score cards; the snapshot has no score card. So the bootstrap cannot run from committed inputs. The t interval ignores serial dependence between trades (for example a losing streak inside one regime), so it can be narrower than the bootstrap; the variant docs' intervals and the leaderboard's score are the ones to quote. The smallest detectable edge here uses the same plain standard error; the run reports use the larger of it and the bootstrap's, so theirs can be larger | Read the trades from score cards once they are committed, and call `blockBootstrap` of `src/backtest/metrics.js` |
| Drawdown in R from weekly closes | The ledger has weekly R, not an equity curve; the halt column gives the percent drawdown where a doc records it | Add an equity drawdown to the ledger's metrics |
| Halts from a sourced input file | The halt is in the run log only. A file that names its source for every record can be checked against the docs by a reviewer, and the command checks it against the ledger | Since issue [#245](https://github.com/gitchrisqueen/trading-app/issues/245) a new finished record holds its halt and the report reads it. The records already in the ledger are never rewritten, so `halts.json` stays for them |
| An epoch is ancestry of the boundary's merge commit | It is exact for trials run on master or on branches made from it. A branch that carried a change before its merge (for example a PR head used for a before-and-after check) is placed before that boundary. The baselines agree at the 2026-12-04 snapshot: every one-year BTC-PERPETUAL daily `zone-baseline` trial without #184 has 35 trades, every one with #184 and without #207 has 91, and every one with #207 has 67 | List exceptions by commit |

## What this report cannot tell you

- **Whether a configuration has a negative edge.** Most trials end at the 15% drawdown halt: a stop that depends on the
  results, at a lower barrier. Their mean R and its interval are taken over the trades up to that stop, so they are
  biased downward, and an interval that lies wholly below zero is not evidence of a negative edge, any more than one
  above zero would be evidence of a positive one.
- **Which row is best.** The intervals are not adjusted for the number of trials (the leaderboard's N, which counts
  distinct configurations: 108 at the 2026-12-04 snapshot); with that many tries the best-looking row is partly luck.
  No row is a "best variant" claim. Ranking and promotion are the leaderboard's, with its deflated Sharpe ratio, PBO
  and SPA controls.
- **Results under other costs.** "Net" is net of each trial's own costs, recorded in its ledger record (`costs`): in
  every compared trial, trade-through fills with 2 ticks of penetration, 2 ticks of slippage, the pessimistic
  same-bar mode, the instrument's maker and taker fees (0.015% and 0.035% for both perpetuals) and the historical
  funding series (`fundingHistory`). The cost model is [backtest-simbroker.md](backtest-simbroker.md); the doubled-cost
  floor is the leaderboard's ([eval-profit.md](eval-profit.md)).

- Whether any configuration is profitable. Every figure is from the research period. The go/no-go run on the locked
  holdout decides, and only for a promoted entry.
- Which of two configurations is better when they halted on different dates: they cover different periods. "It
  halted later" and "it was better per trade" are different claims.
- Anything about a trial that never reached the committed ledger, or about a halt that no committed doc records.
- Whether a halt record was copied correctly: the reviewer compares it with the doc named in its `source`.
