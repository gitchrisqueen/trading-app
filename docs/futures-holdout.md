# Futures holdout read (issue #441)

The command that reads the futures holdout once, for the supply/demand test of
[preregistration-futures.md](go-no-go/preregistration-futures.md) (section 7, prerequisite F7). Code:
`src/backtest/futuresholdout.js`; command: `scripts/eval/futures-holdout.js`. Backtest only: nothing here places an
order or talks to an exchange.

## Where the T28 records live (rulings 292 and 293, issue #572)

Every record derived from the futures data lives outside this public repository, in a **private records store**
(`<records-dir>` below): a local git repository with no remote, mode 0700, outside this repository's working tree.
Commits there give the immutability that "committed at HEAD" gave here. Inside it the records keep the paths they had
in this repository:

| Record | Path in the store |
|---|---|
| The futures access log (the same hash chain, only moved) | `eval/futures-access.jsonl` |
| The holdout attempts: records, markers, results | `eval/futures-holdout/` |
| The holdout run folders | `runs/<attempt>/` |
| The trial ledger lines of the `fsd-` writers and families, and of any run whose config has `cmeFutures` (they carry metrics from the data) | `eval/trials/<writer>.jsonl` |
| The six walk-forwards and their doubled-cost runs | `walkforward/` |
| The walk-forward logs | `fsd-logs/` |
| The score record | `fsd-scores/<id>/futures-score.json` |
| The private calendar overlay (a copy of the dataset's `calendar-overlay.json`, issue #571; [cme-sessions.md](cme-sessions.md#private-calendar-overlay-issue-571)) | `calendar-overlay.json` |
| The holdout sets file and the results report (and a tarball of `walkforward/` and `fsd-logs/`, if one is kept) | any other path, for example `results/` |
| The store's secret salt (never listed in public, never replaced) | `records.salt` |

Every tracked path in the store must be plain: letters, digits and `._@+-/`, no leading `/`, no `.` or `..` segment,
and no symbolic link (`results/report-final.md`, not `results/Report (final).md`). Otherwise `--write`, `--check` and
the holdout command refuse with `RECORDS_BAD_FILE`: rename or remove the file in the store, commit, and run again.

This repository commits only **`eval/futures-records.sha256`**: the store's HEAD commit and a salted sha256 of each
record the store's git tracks. A plain sha256 of a record with few possible contents could be inverted by trying them
all (a six-cell holdout sets file has 5^6 = 15,625 possible contents), so every digest is
`sha256(<salt> "\n" <file bytes>)`, with the 256-bit random salt of `records.salt`, a file the store tracks and the
public file never lists. Without the salt the public file discloses no value; an auditor given the store (salt
included) recomputes every line. `walkforward/`, `fsd-logs/` and `runs/` are one digest each (the sha256 of the lines
`<salted digest>  <path>` of every file under the folder, sorted by path), so the public file names no window, fold or
cell. Format:

```
# T28 futures records: salted sha256 only, no value (docs/futures-holdout.md, "Where the T28 records live")
store-head <40 hex>
<64 hex>  eval/futures-access.jsonl
<64 hex>  fsd-logs/
...
```

In public, only the T28 verdict word (passed or failed) may appear, with no number (ruling 293). The commands find the
store through `--records-dir <records-dir>` or the environment variable `FUTURES_RECORDS_DIR`; without one, every
command that would write a futures record refuses (`RECORDS_DIR_MISSING`, or `NO_RECORDS_DIR` from the read guard) and
writes nothing here. A walk-forward, doubled-cost run or trial counts as a futures record when its family or writer
starts with `fsd-`, or when its config has `cmeFutures` (whatever it is named). These commands set up, publish and
check the hashes:

```bash
npm run eval:futures-records -- --records-dir <records-dir> --init    # once: write records.salt (mode 0600)
npm run eval:futures-records -- --records-dir <records-dir> --write   # rewrite eval/futures-records.sha256 here
npm run eval:futures-records -- --records-dir <records-dir> --check   # the store against the committed file
```

`--write` refuses a store that fails the checks below, is not clean, or has no committed salt (`RECORDS_NO_SALT`), and
changes no other file. Commit the file in a PR on its own. `--check` is the gate's own store check. `--init` refuses a
store that already has a salt (`RECORDS_SALT_EXISTS`): the published digests depend on it, so it is never replaced.
Create the store once, outside this repository, on a host whose git has a user name and email:

```bash
mkdir <records-dir> && chmod 700 <records-dir> && git -C <records-dir> init
npm run eval:futures-records -- --records-dir <records-dir> --init
git -C <records-dir> add records.salt && git -C <records-dir> commit -m "records store salt"
```

The store is the only copy of the records, so after **every store commit** run the backup (ruling 297 (3), issue #580):

```bash
npm run eval:futures-records -- --records-dir <records-dir> --backup <backup-dir>   # or FUTURES_RECORDS_BACKUP_DIR
```

`<backup-dir>` is a private folder the owner chose: it exists, is mode 0700, and lies outside this repository and
outside the store. The command first runs the store's own checks (clean, committed, no remote, 0700). It writes
`<store head>.bundle` (a `git bundle` of every ref of the store) and `<store head>.bundle.sha256`, runs
`git bundle verify`, then reads the file back and compares its sha256. If the bundle would pass about 200 MB, it
writes `<store head>.reduced.bundle` instead: the small records plus `records-digests.sha256` (the salted digests, in the
public hash file's format), without the bulk run folders, and its output says so. Running it again for the same head
is a no-op when the sha256 is the same. A backup is never a git remote of the store, and it is never put in this
repository. The refusals are `BACKUP_DIR_MISSING`, `BACKUP_DIR_MODE`, `BACKUP_DIR_INSIDE_REPO` and
`BACKUP_DIR_INSIDE_STORE` for the folder, `BACKUP_EXISTS_DIFFERENT`, `BACKUP_BUNDLE_FAILED`,
`BACKUP_VERIFY_FAILED` and `BACKUP_MISMATCH`, plus the store's own codes below. The messages never print git's own
text, because it can name folders. Run it as the user who owns the folder, one run at a time.

**Check a backup, and restore from it.** In `<backup-dir>`, with `<head>` the store head in the file name:

```bash
sha256sum -c <head>.bundle.sha256     # the bundle is the one that was written
git bundle verify <head>.bundle       # git can read it and it is complete
git clone <head>.bundle <new-store> && chmod 700 <new-store>
git -C <new-store> rev-parse HEAD     # prints <head>
```

A `<head>.reduced.bundle` restores one snapshot commit only: the small records, `records.salt` and
`records-digests.sha256`, with no history and without `walkforward/`, `runs/` and `fsd-logs/`. It cannot rebuild the
full store. The restored store has a remote named `origin` (the bundle): run `git -C <new-store> remote remove origin`
before any records command, which refuses a store with a remote (`RECORDS_HAS_REMOTE`).

Before the first backup run `git --version`: the backup was written and tested with git 2.43.0 (`git bundle verify`
and `git bundle list-heads` are what it needs). Use that version or newer; on an older git a good bundle can fail as
`BACKUP_VERIFY_FAILED`, because the message withholds git's text. Run `umask 077` before the `git clone` above, so the
new store is never readable by others. The retention step below also needs the `trash` command of trash-cli on `PATH`
(check with `command -v trash`; it must accept `trash -- <file>`).

**When the backup refuses.** A refusal keeps no new bundle, except `BACKUP_MISMATCH` and the two `BACKUP_TRASH_*`
codes (the retention step, below: the new backup is complete and kept), and a `.partial` file
left by a kill is harmless: the next run replaces it. Only the files named stay on disk.
- `BACKUP_BUNDLE_FAILED`, `BACKUP_VERIFY_FAILED`: nothing is left in `<backup-dir>`. Check the free space of
  `<backup-dir>` (and of the temporary folder for the reduced bundle) and run `git -C <records-dir> fsck`; then run the
  command again.
- `BACKUP_EXISTS_DIFFERENT`: a backup of this head is already there with another sha256, a different `.sha256` file or
  a link in place of the bundle, and it is untouched. Git does not promise the same bundle bytes on every host or git
  version, so this can happen with no fault. Run the check above on the existing files: if both pass, keep them and
  stop (the head is backed up). If one fails, `trash` the bundle and its `.sha256` file, then run the command again.
- `BACKUP_MISMATCH`: the file written does not read back with its sha256. The new bundle and its `.sha256` file stay.
  Check the free space and run `git -C <records-dir> fsck`, `trash` the bundle and its `.sha256` file, run the command
  again. A kill between writing the bundle and its `.sha256` file leaves a bundle without one: the next run writes it.

Retention (issue #611): the backup keeps the backups of the newest 3 store heads and moves every older one to the
trash. Each store head adds one bundle, up to about 200 MB, and the latest full bundle already holds the whole history,
so older full ones add nothing. A reduced bundle holds no history and no run outputs, so **the newest full set always
stays**, even when it is older than the newest 3 heads (up to one more set is then kept). The step runs only after the new backup is written and verified (sha256 read back,
`git bundle verify`): a refused or failed backup moves nothing, and the backup just made is never moved. "Newest" is the
store's commit order, not the file time. A head's backup is one set: `<head>.bundle` and `<head>.bundle.sha256`, plus
`<head>.reduced.bundle` and its `.sha256` when there is one; a set is moved whole. Files are moved with the `trash`
command (trash-cli) and never removed or unlinked: restore one from the trash if you need it. `--keep <n>` changes the
count (a whole number, at least 1; default 3):

```bash
npm run eval:futures-records -- --records-dir <records-dir> --backup <backup-dir> --keep 5
```

Files that are not backup names, links, and sets of a head the store does not know are never touched. The command's
output names the files it moved. Two more refusals come after the new backup is kept: `BACKUP_TRASH_MISSING` (the
`trash` command is not installed: nothing was moved; install trash-cli and run again) and `BACKUP_TRASH_FAILED` (`trash`
failed: its own message is withheld; some older sets may remain; run `trash -- <file>` by hand on one old bundle to see
why, then run again). `BACKUP_KEEP_INVALID` is the refusal for a bad `--keep` through the module, before anything is
written. A trashed bundle still uses disk, and is readable by its owner, until the trash is emptied (the trash folder is
owner-only by default, which the 0700 check on `<backup-dir>` does not cover): the owner empties it, and `trash-restore`
brings a set back. The reduced bundle is built in a temporary folder (mode 0700) that is removed afterwards; a kill
leaves it, and the owner clears it with `trash` on the `records-backup-*` folders in the temporary folder.

**The checks.** Before anything is read or written, every command checks the store's shape and refuses with its own
code: `RECORDS_DIR_MISSING` (not named, or no such folder), `RECORDS_DIR_MODE` (not 0700), `RECORDS_DIR_INSIDE_REPO`
(inside this repository's working tree, or holding it), `RECORDS_NOT_GIT` (not the top folder of a git repository),
`RECORDS_HAS_REMOTE` (it has a git remote: records are never pushed). The holdout command (the read and the re-run
cause) and `--check` then also require: `RECORDS_NO_COMMIT`, `RECORDS_DIRTY` (anything modified, untracked or ignored:
commit the records first; the message names up to five paths), `RECORDS_NO_SALT`, `RECORDS_BAD_FILE` (above),
`RECORDS_HASH_FILE_MISSING` or `RECORDS_HASH_FILE_INVALID` (the public file is missing, not
committed here, or not in the format), `RECORDS_HEAD_MISMATCH` (the store's HEAD is not the published `store-head`),
`RECORDS_HASH_MISMATCH` (a listed record is missing or has another digest), `RECORDS_UNLISTED` (the store tracks a
record the file does not list) and `PUBLIC_RECORD` (this repository tracks `eval/futures-access.jsonl` or
`eval/futures-holdout/`). These run before the command's lock, so a refusal leaves no read, no log line, no record and
no lock.

**A lock left in the store.** A killed command can leave `<records-dir>/eval/futures-holdout/.holdout.lock` or
`<records-dir>/eval/futures-access.jsonl.lock`. Both are untracked files of the store, so the next holdout command,
`--log-rerun-cause` and `--check` refuse with `RECORDS_DIRTY` (its message names the lock) before they reach `LOCKED`
or `LOG_LOCKED`. Recover in this order: confirm that no holdout command runs, `trash` the named lock file, then run
the command again. Never commit a lock: a committed lock moves the store's HEAD off the published one.

The score command and the walk-forward commands check the shape, and refuse (`OUTSIDE_RECORDS`) a record
path outside the store: the output folder they write, and the walk-forward folders, doubled-cost outputs and logs the
score and the doubled-cost run read.

**The flow.** Run the six walk-forwards into the store, commit there and back up; score into the store, commit there and
back up; publish the hashes (a PR with `eval/futures-records.sha256` only, merged); then run the holdout command at a clean tree. After the
read, commit the store, back it up and publish the hashes again: that PR is the public record that the read happened and what its
records hash to. The full report goes into the store (a copy for the vault note is the lane lead's step). The public
results PR, later, holds the pre-registered verdict sentence with every number replaced by "kept privately", and the
hash list.

**What stays checkable from the public hashes.** One read and the re-run rules: the access log's hash chain, its
emission-begin and cause lines and the attempt records work exactly as before, in the store, and each step is pinned
by a published hash before the next one may run. The recompute (gate item 9) scores the store's inputs again and
compares them with the store's score record, whose sha256 is published. The Node pin, the frozen configs (public, as
before) and the dataset manifest sha256 (in the freeze block) are checked as before. A forger who rewrites the store's
history no longer matches the published `store-head` and hashes.

## What it does

One invocation reads 2025-12-01 00:00 UTC to 2026-12-07 00:00 UTC once, for every cell that has a holdout parameter
set, with the approval id of section 7, `t28-futures-sd-holdout-2026-12-08`. The id is fixed in the code; the command
has no option for it.

1. Before anything is read, it checks the freeze block, the tree, the committed score record (the out-of-sample
   gate below), the six configs, the holdout sets, the dataset manifest and the start of the data (see "Refusals").
   A refusal reads nothing and writes nothing.
2. It makes one guard call for the whole range, from the earliest warm-up start of the cells to the window end
   (`withFuturesHoldoutRead` in `src/backtest/futuresguard.js`). That call appends one line to
   `<records-dir>/eval/futures-access.jsonl`. Inside the grant it opens, every bar is still read through `loadFuturesBars` with the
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
- **The holdout sets file**: a JSON object with exactly the six cell keys, each the parameter set the cell's fold 22
  selected (section 4: `c01` to `c04`), or `null` for a cell with no holdout set. It is a file the records store's git
  tracks (the selections come from the walk-forwards), outside `eval/futures-holdout/`, not a symbolic link
  (`SETS_NOT_COMMITTED` otherwise), and its sha256 is published.
- **The score record** (and the score's own inputs, in the store; see gate item 9): the `futures-score.json` that
  `scripts/eval/futures-score.js` wrote for `fsd-score-a1` (or its `-a2` re-run), in the store and committed there.
  See "The out-of-sample gate".
- **The dataset** each config names (`data/cme`): its `manifest.json` must have the sha256 the freeze block lists.

## The out-of-sample gate (section 7 item 1; the coordinator's ruling of 2026-12-08, issue #525)

The holdout is read only if the pooled out-of-sample result passes. The command enforces this from the committed
score record, before the guard call, so a refusal leaves no access-log line and no record. It refuses unless:

1. `--score` names a file inside the records store, outside `eval/futures-holdout/` and not a symbolic link, that the
   store's git tracks. The store's clean and hash checks ("Where the T28 records live") make a tracked file the
   committed, published one.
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

8. Its `provenance.ledger_sha256` is the fingerprint of the trial ledger (this repository's `eval/trials/` and the
   store's, read as one), which must verify:
   the ledger the score read, so N and V of B1 have not changed since. A trial added after the score refuses the
   read until the score is run again.
9. Scored again, it gives the same figures (the coordinator's ruling of 2026-12-08, issue #529). After every check
   above and the checks of the sets, configs and data, the command scores the six cells again from the inputs the
   record names (`provenance.cells`: each cell's walk-forward folder, doubled-cost output and log, relative to the
   records store) and the trial ledger (this repository's `eval/trials/` and the store's, read as one), through the score command's own function (`scoreWithRecord` in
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

The Node version is checked after item 1 and the record's shape check, before items 2 to 9 (issue #537). The score
records the version it ran on (`provenance.node_version`, `process.version`); the gate refuses with
`SCORE_NODE_MISMATCH`, naming both versions, when this run's `process.version` differs, so a version change is reported
as one and not as a float difference in the recompute. A record with no recorded version is refused as `SCORE_INVALID`.
Run the score and the holdout read on the same host with the same Node. A refusal here leaves no access-log line, no
record and no lock.

The recompute takes about as long, and as much memory, as the score command did, and it runs inside the
command's time cap (see "Running it"). The walk-forward folders, doubled-cost outputs and logs the score read are
records of the store, committed and hashed, so they are unchanged at the read. A record naming a path outside the
store (with `../`) is refused (`SCORE_INVALID`); so is a record written before #529, which names none.

The holdout record keeps the score record's path and sha256 (`score`, `score_sha256`), and a re-run must name the
same file content. A gate refusal reads nothing and writes nothing, so running the command again to see the message
is safe.

The order that satisfies the gate: the freeze PR merges; the six walk-forwards run at the run commit, into the
store; the score runs at that commit with a clean tree after them, into the store; the store is committed with the
sets file and backed up (`--backup`), and a PR publishes `eval/futures-records.sha256` and merges; then the holdout
command runs at a clean tree. A score run before the freeze merged names no frozen commit and is refused.

## Running it

The first attempt (`n` is the `lines` the first check prints):

```bash
git fetch origin
export FUTURES_RECORDS_DIR=<records-dir>
npm run eval:futures-records -- --check                     # the store is the published one
npm run eval:futures-log -- --against origin/master        # post `lines` (n) and `log head` on #441
timeout --signal=TERM 4h env NODE_OPTIONS=--max-old-space-size=12000 npm run eval:futures-holdout -- --sets <records-dir>/<sets file> --score <records-dir>/fsd-scores/fsd-score-a1/futures-score.json
npm run eval:futures-log -- --expect-lines <n + 2>          # the read line and the emission-begin line; post the new `lines` and `log head` on #441
```

If the read line was written and the command then stopped before emission began (no marker, no emission-begin line;
an exit 2 or a kill), the log gained only the read line: expect
`n + 1`, not `n + 2`. A kill between the emission-begin line and the marker leaves the attempt spent, by design: the
begin line makes it final (`READ_SPENT` names it), so no re-run is open.

Then commit the store, back it up (`npm run eval:futures-records -- --records-dir <records-dir> --backup <backup-dir>`)
and publish the hashes (`npm run eval:futures-records -- --write`, a PR with that file only).

The one re-run, only when the rule below allows it (`n` is again the `lines` the first check prints, now including
the first attempt's read line):

```bash
git fetch origin
export FUTURES_RECORDS_DIR=<records-dir>
# The store holds the first attempt's files: commit them, back the store up (--backup) and publish the hashes (merged)
# before the next step
npm run eval:futures-log -- --against origin/master        # post `lines` (n) and `log head` on #441
npm run eval:futures-holdout -- --log-rerun-cause "<cause>"   # then record the cause in the Decision-Log
# Commit the store (the cause line), back it up (--backup) and publish the hashes again (merged) before the re-run
timeout --signal=TERM 4h env NODE_OPTIONS=--max-old-space-size=12000 npm run eval:futures-holdout -- --sets <same sets file> --score <same score file>
npm run eval:futures-log -- --expect-lines <n + 3>          # the cause, read and emission-begin lines; post both values
```

Each step that writes to the store is published before the next one may run: the holdout command refuses a store that
is not clean or not the published one (`RECORDS_DIRTY`, `RECORDS_HEAD_MISMATCH`), so the cause line and the first
attempt's records are pinned in public before the re-run reads.

The recompute of gate item 9 runs inside this command, before the guard call, so it counts against the timeout;
it takes about as long as the score command did. A timeout or kill during it leaves only
`<records-dir>/eval/futures-holdout/.holdout.lock` (no record, no access-log line): nothing was read. The next run
refuses `RECORDS_DIRTY` naming that lock: confirm that no holdout command runs, `trash` the lock and start again. The score command ran with `node --max-old-space-size=12000`; both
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

Every path below is in the records store (`<records-dir>/...`); the command writes nothing in this repository. Each
is committed in the store and its sha256 published in `eval/futures-records.sha256`.

| Path in the store | What |
|---|---|
| `eval/futures-access.jsonl` | One line for the read, one for the start of emission (and one for a re-run's cause) |
| `eval/futures-holdout/<attempt>.record.json` | The record of the read: attempt id, approval id, commit, frozen commit, the pre-registration's sha256, dataset manifest sha256, the six config sha256s, the sets file (its path in the store) and its sha256, the score record's path and sha256, the window and the logged range, the access-log line hashes (the read line, the head before it, a re-run's cause line), start, end of reads and end times, status, and the result file's sha256 |
| `eval/futures-holdout/<attempt>.emitted` | The emission marker |
| `eval/futures-holdout/<attempt>.result.json` | The classification, H1 to H5 and every figure |
| `runs/<attempt>/<cell>/` | Each cell's run folder (ledger, orders, manifest); `runs/<attempt>/replay-output.log` holds the console lines held during the replays (one digest in the public file) |

The record is written as `pending` before the guard call, `reading` after it, `replayed` when the replays end. Then
the `emission-begin` line goes into the access log, the marker is created, and the record says `emitting`, then
`finished` with the result. It may also say `interrupted`, `failed`,
`interrupted-after-emission` or `failed-after-emission`, with the error. Attempt ids are `fsd-holdout-a1` and, for
the one re-run, `fsd-holdout-a2`. No trial is written to the ledger: the read is in the access log.

## The re-run rule (the coordinator's ruling of 2026-12-08, under ruling 269)

Source: the coordinator's comment on #441 (https://github.com/gitchrisqueen/trading-app/issues/441), 2026-12-08,
made under ruling 269. The amendment PR before the freeze wrote the ruling into section 7 item 2 of the
pre-registration, replacing "never a second attempt"; this command enforces it.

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
  leaves `<records-dir>/eval/futures-holdout/.holdout.lock`: a re-run is open. In this order: confirm that no holdout
  command runs; `trash` the lock (never commit it); commit the store (the `reading` record and the read line) and back it up (`--backup`); publish
  the hashes in a merged PR; only then `--log-rerun-cause`, as "Running it" shows for the re-run. Every command before
  that refuses `RECORDS_DIRTY` or `RECORDS_HEAD_MISMATCH`. If the kill came between the marker and the record update,
  the marker makes it final.
- A refusal at the guard call (`LOG_LOCKED`, for example) leaves only a `pending` record and no new access-log line:
  nothing was read, and the next invocation is still `fsd-holdout-a1`. If the access log did get the read line (a
  failure between the guard's write and the record's), the command exits 2 and the read is spent.
- After the marker, a failure (a full disk while writing the run folders, for example) is `failed-after-emission`:
  final, with no result file. Report it as "the holdout run did not finish" (section 8) with the record's error.

## Refusals (exit 1, nothing read)

| Code | Cause |
|---|---|
| `FREEZE_UNREADY`, `APPROVAL_NOT_IN_FREEZE`, `FREEZE_INVALID`, `FREEZE_INCOMPLETE` | The freeze block is missing, unfilled, does not list the approval id, lists a line twice or lacks the manifest or a config line |
| `RECORDS_DIR_MISSING`, `RECORDS_DIR_MODE`, `RECORDS_DIR_INSIDE_REPO`, `RECORDS_NOT_GIT`, `RECORDS_HAS_REMOTE`, `RECORDS_NO_COMMIT`, `RECORDS_DIRTY`, `RECORDS_NO_SALT`, `RECORDS_BAD_FILE`, `RECORDS_HASH_FILE_MISSING`, `RECORDS_HASH_FILE_INVALID`, `RECORDS_HEAD_MISMATCH`, `RECORDS_HASH_MISMATCH`, `RECORDS_UNLISTED`, `PUBLIC_RECORD` | The records store is missing, not private, not clean or not the published one ("Where the T28 records live"); checked before the lock |
| `TREE_DIRTY` | Any modified or untracked file in this repository |
| `SETS_NOT_COMMITTED` | The sets file is not a file the records store's git tracks (or is a symbolic link, or under `eval/futures-holdout/`) |
| `NOT_AT_FREEZE`, `CODE_CHANGED` | HEAD does not descend from the frozen commit, or a path outside the allowed ones changed since it |
| `BAD_SETS`, `CONFIG_NOT_FROZEN`, `MANIFEST_NOT_FROZEN`, `DATA_TOO_SHORT` | The sets file, a config or the dataset manifest is not the frozen one, or the data starts after a cell's warm-up |
| `OVERLAY_NO_STORE`, `OVERLAY_UNRECORDED`, `OVERLAY_MISSING`, `OVERLAY_HASH`, `OVERLAY_INVALID` | The dataset's private calendar overlay cannot be checked (no usable store or salt), is not listed in the records hash file, is missing, differs from the salted digest listed, or is not its schema ([cme-sessions.md](cme-sessions.md#private-calendar-overlay-issue-571)); checked with the manifest, before the read |
| `SCORE_MISSING`, `SCORE_NOT_COMMITTED`, `SCORE_INVALID` | No `--score`, a file that cannot be read, one the store's git does not track (or under `eval/futures-holdout/` or outside the store), or one that is not a futures score with `verdicts` and `provenance` (written before #525), or that records no `provenance.node_version` (written before #537); also a record whose `provenance.cells` is missing (written before #529), does not name each of the six cells once, names a path that is absolute or contains `..`, or a `config12` that is not 12 hex digits |
| `SCORE_NODE_MISMATCH` | The score ran on another Node version than this run; the message names both. Run the holdout read on the Node the score ran on, or score again there |
| `SCORE_FAILED`, `SCORE_A8_FAILED` | The pooled out-of-sample result, or A8 for an instrument, did not pass: the holdout stays unread (section 7 item 1) |
| `SCORE_COMMIT_MISMATCH`, `SCORE_MANIFEST_MISMATCH`, `SCORE_CONFIG_MISMATCH` | The score record names another frozen commit, a dirty tree or a commit whose code differs from HEAD (for the score or for any trial it read, or a trial on a dirty tree); another dataset manifest; or another config sha256, or a walk-forward not run from its config |
| `SCORE_LEDGER_CHANGED` | The trial ledger at HEAD does not verify, or is not the ledger the score read: score again |
| `SCORE_RECOMPUTE_FAILED`, `SCORE_RECOMPUTE_MISMATCH` | The cells the record names cannot be scored again (a folder, log or trial missing or changed), or scored again they differ from the committed record (the message names each field): the record is not the score command's unedited output for those inputs and the ledger at HEAD (gate item 9). `SCORE_RECOMPUTE_MISMATCH` also when the record file changed between the gate's checks and the recompute |
| `READ_SPENT`, `CAUSE_NOT_LOGGED`, `THIRD_READ`, `RECORD_MISMATCH`, `LOG_INCONSISTENT`, `RECORD_CHANGED`, `INPUTS_CHANGED` | The re-run rule above |
| `LOG_BROKEN`, `LOG_LOCKED` | The access log does not verify, or its lock is held ([futures-read-guard.md](futures-read-guard.md)) |
| `LOCKED` | (The holdout command meets an untracked lock as `RECORDS_DIRTY` first, naming it; see "A lock left in the store".) `<records-dir>/eval/futures-holdout/.holdout.lock` exists: another holdout command (a read or a re-run cause) runs, or one was killed. Confirm none runs (and that `npm run eval:futures-log` still verifies), then `trash` it; never commit it |

The allowed paths between the frozen commit and HEAD are the pre-registration, `docs/go-no-go/`, `docs/reports/`,
`eval/trials/`, `eval/futures-records.sha256`, and (from before #572, never written here now)
`eval/futures-access.jsonl` and `eval/futures-holdout/`. `CONCURRENT_READ` (exit 2) means another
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
- The pre-registration is not compared with the frozen commit's copy: the freeze block differs from it by design. The
  code check (`CODE_CHANGED`) and the recorded sha256 stand in, and the results PR shows
  `git diff <frozen commit> <run commit>`.
- The cell replays are not interruptible inside a long synchronous stretch; use `timeout -k 5m --signal=TERM 4h` if a
  hard stop is wanted after the cap (a SIGKILL leaves the record at `reading`, as above).

- Like the read guard, this is for honest automation, not a security boundary: anyone with the data can read it
  directly, and anyone who can rewrite the store and its history can rewrite the log and the records. The defence is
  review, the published `eval/futures-records.sha256` (merged on the public master, so the store must match it), the
  `--against` and `--expect-*` checks of the access log, and the issue comments that record its line count and head.
- The store's checks see what git and the file mode show. They do not stop the host operator, who is trusted, from
  copying a record out of the store by hand; ruling 293 is the rule that keeps values private.
- The emission rule sees what this process writes. Output a person writes by hand outside it is outside the rule.
- Tests use small synthetic datasets and a shortened window (a test seam that takes effect only inside a Jest run).
  The command has never run on real data.
