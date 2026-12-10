# T28 futures supply/demand test: results (failed)

Date: 2026-12-10. Issue #425, part of #418 (pre-registration: #420). The test and every rule it applies are fixed in
the pre-registration, [preregistration-futures.md](../go-no-go/preregistration-futures.md), as amended and frozen
before the run. The rulings it cites are quoted in the
[ruling index on #418](https://github.com/gitchrisqueen/trading-app/issues/418#issuecomment-7547649018). Backtest
only: no order was placed and nothing talked to an exchange.

This is the public copy of the results report. The Databento licence allows no external display of raw or derived
data without a separate CME licence (#568), so under rulings 292 and 293 every figure stays in the private records
store, and this copy holds the pre-registered sentence with every number in it replaced by "kept privately"
(pre-registration, section 8, "Public and private copies").

## Verdict: FAIL

The report prints exactly one of the two pre-registered sentences (section 8). With `<reason>` the first that applies,
"too few out-of-sample trades: `<n>` in `<w>` weeks", and every number replaced by "kept privately":

> The OTA-aligned supply/demand strategy does not pass the pre-registered futures bar on ES, NQ and GC (too few
> out-of-sample trades: kept privately in kept privately weeks). As the owner decided on 2026-12-08, supply/demand work
> stops here: no further supply/demand variant is tested, and #404 is closed.

**The holdout was not read (section 7 item 1).** The holdout is read only if the pooled out-of-sample result passes,
and it did not. The approval id `t28-futures-sd-holdout-2026-12-08` was never used: no holdout attempt
(`fsd-holdout-a1`) was started, and the records store holds no futures access log and no holdout record (its published
hash list below names neither `eval/futures-access.jsonl` nor `eval/futures-holdout/`). The holdout window stays unread.

The published hash list names no holdout sets file either, and the store holds none. Section 7 item 1 lists one among
the files the store is committed with, ahead of any holdout read. None was made for this run, because the holdout is
read only if the pooled out-of-sample result passes (section 7 item 1), and it did not, so no read needed one. "Too few
out-of-sample trades" is a statement about the pre-registered trade-count floor and nothing more: section 9 ("What the
result will and will not mean") says what a failed result does and does not show.

The per-instrument and per-cell figures that section 8 prints below the sentence are in the private report. They
cannot change the verdict. Detail kept privately.

## Where the records are

Every record derived from the futures data is in the private records store
([section 7](../go-no-go/preregistration-futures.md), "Where the records live";
[futures-holdout.md](../futures-holdout.md), "Where the T28 records live"): the walk-forwards and their doubled-cost
runs, the logs, the trial ledger lines, the score record, the calendar overlay and the full results report.

This PR publishes the store's final salted hashes in
[`eval/futures-records.sha256`](../../eval/futures-records.sha256), at store head
`42d2cf8727d7130ef5b959a61d90fe5d9f27b3f3`. Each digest is `sha256(<salt> "\n" <file bytes>)` with the store's secret
salt, so it discloses no value; an auditor given the store recomputes every line. Its entries, by path (each folder
entry is one digest over every file under it):

| Entry | What it is |
|---|---|
| `calendar-overlay.json` | the private calendar overlay (#571) |
| `eval/trials/fsd-es-daily.jsonl`, `eval/trials/fsd-es-hourly.jsonl`, `eval/trials/fsd-nq-daily.jsonl`, `eval/trials/fsd-nq-hourly.jsonl`, `eval/trials/fsd-gc-daily.jsonl`, `eval/trials/fsd-gc-hourly.jsonl` | the trial ledger of each cell's writer |
| `fsd-logs/` | the walk-forward and doubled-cost logs |
| `fsd-scores/fsd-score-a2/futures-score.json` | the score record |
| `results/report.md` | the full results report, with every figure |
| `results/walkforward-fsdlogs.tar.gz`, `results/walkforward-fsdlogs.tar.gz.sha256`, `results/walkforward-fsdlogs.sha256` | a tarball of `walkforward/` and `fsd-logs/`, its sha256 and its per-file sha256 list |
| `walkforward/` | the walk-forwards and their doubled-cost runs |

The private records store and its salt are held on a server that the repository owner controls, in the account that
the test's operator runs under. The operator is an agent working for the owner, not the owner himself; it is the host
operator that [futures-holdout.md](../futures-holdout.md) treats as trusted. The owner chose the private backup folder
(ruling 297 (3)) and holds the backups. Restoring a backup is for the owner, or for the operator acting for him, by the
procedure in the same file (the folder is mode 0700, as that file requires). The store's final head, the one named in `eval/futures-records.sha256`, is backed up to a
private folder under ruling 297 (3). Neither the folder nor the salt is published. The host operator reports that the
backup is the full bundle (not the reduced one) and that its sha256 check and `git bundle verify` passed when re-run on
2026-12-10; those facts rest on the private records and no public file shows them. How a backup is made, checked and restored is in
[futures-holdout.md](../futures-holdout.md), "Where the T28 records live" (the paragraph "Check a backup, and restore
from it"). The rule is in [the pre-registration](../go-no-go/preregistration-futures.md), section 6 ("The backup",
ruling 297 (3)) and section 7 ("Where the records live").

The store check (`npm run eval:futures-records -- --records-dir <records-dir> --check`) passes against this file at
that head, with a clean store.

## What ran

| Item | Value |
|---|---|
| Frozen commit | `758091ff85168272bdbcd19770dde791610baf56` (the merge of PR #606, the third amendment; PR #607's third freeze block records it as the frozen commit) |
| Run commit | `c482c048800a06754e3160e12f798f89119dd83f`, the merge of PR #607. `git diff 758091f c482c04` touches only `docs/go-no-go/preregistration-futures.md`, so the code of the two commits is identical (section 10) |
| Dataset | manifest.json sha256 `0d1d18c9659897927c177f6603991b3c088004b10e029ac8981f4166a164ec98`, as in the freeze block |
| Configs | the six `backtests/futures-sd/fsd-*.walkforward.json` files, with the sha256s of the freeze block |
| Attempt ids | `-a2` for five cells, each its first full attempt (second amendment). The one cell replayed under the third amendment used `-a3`; that attempt stopped when the host restarted, a cause outside the strategy and the code, and the cell ran its one allowed re-run as `-a4` (section 10, "Runs, ids and caps"). The cause was logged before the re-run. The `-a3` and earlier trials stay in the private ledger and count toward N. The cell is not named here, as in the amendment |
| Score | `fsd-score-a2`, its first and only run |
| Holdout | not run (above) |

The pre-registration was amended and frozen in these PRs:

- #587: the amendment before the freeze (#420).
- #591: the first freeze block (#420). Its run attempt (`-a1`) stopped on an engine error before any statistic.
- #596: the second amendment: the drop-and-count rule for bars outside any session, `-a2` ids (#425).
- #597: the re-freeze block (#425).
- #606: the third amendment: an all-flat cell is scored as the pre-registration says; one cell replayed as `-a3`; the
  baselines step; an end-to-end rehearsal on synthetic data (#425).
- #607: the third freeze block, frozen commit `758091f` (#425).

Code PRs merged since the first freeze, each listed as a code control in the freeze block:

- #594 (#593): the futures run drops and counts every 1-minute bar that belongs to no session.
- #602 (#598): an all-flat walk-forward gets an all-flat doubled-cost file; the score reads it as zero trades.
- #604 (#600): an all-flat cell names its dataset manifest from its own training trials.

Everything else (trade counts, weeks, R, criterion values, per-instrument and per-cell figures, timings and logs):
detail kept privately.
