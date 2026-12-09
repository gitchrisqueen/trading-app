# Futures read guard (issue #423, part 2)

The fetch script ([cme-futures-data.md](cme-futures-data.md)) may store bars past the boundary; reading them is
guarded. Use `loadFuturesBars` from `src/backtest/futuresguard.js` instead of `loadBars` for futures files:

- A range that ends at or before 2025-12-01 00:00 UTC (`to` is exclusive) is read with no id.
- A range that reaches the boundary, or has no `to`, is refused unless `approvalId` is listed in the freeze block of
  `docs/go-no-go/preregistration-futures.md`. Codes: `PAST_BOUNDARY` (no id), `BAD_APPROVAL` (wrong or too long),
  `FREEZE_UNREADY` (the file is missing, the block says "not yet filled", or the block is malformed).
- That file exists but has no freeze block yet (the freeze PR adds it), so every read past the boundary is refused
  today (`FREEZE_UNREADY`).
- Every allowed read past the boundary is written to the futures access log before the bars are read (see "The access
  log" below). The log lives in the private records store (issue #572): `<records-dir>/eval/futures-access.jsonl`.
- `from` and `to` must be epoch milliseconds or an ISO 8601 string that ends in `Z` (see "Time bounds").
- The freeze block format is below. It is written by #420 and read on every call.

## The freeze block, exactly

```
<!-- futures-freeze:start -->
- Futures-read approval id: `<id>`
- Futures frozen commit: `<40 hex>`
<!-- futures-freeze:end -->
```

What the parser accepts, and nothing else:

- Each marker line appears once in the whole document, alone on its line, with start before end. A second copy of
  either marker text anywhere (a quote, a code sample) makes the block invalid.
- An id line is exactly `- Futures-read approval id: ` followed by the id in backticks. The bullet is `- ` with no
  indent and no trailing space. The id is `[A-Za-z0-9][A-Za-z0-9._-]{0,63}`: letters, digits, `.`, `_`, `-`, 1 to 64
  characters, starting with a letter or digit. At least one id line; no id twice.
- Exactly one `- Futures frozen commit: ` line with 40 lowercase hex characters (backticks optional).
- No HTML comment and no code fence inside the block.
- Keep every explanation outside the markers. Two phrases inside the block change the result: any line containing
  `not yet filled` (any case) makes the status `unfilled`, so a filled block must not say it anywhere; and any line that
  mentions `Futures-read approval id` but does not match the id line format makes the block invalid.
- Line endings may be LF or CRLF.

The commit line is recorded for people and is not compared to anything: the guard does not check it against a commit or
the file's own history.

## Refusal codes

Every refusal names this page and the pre-registration file in its message.

| Code | Cause | What to do |
|---|---|---|
| `PAST_BOUNDARY` | The range reaches 2025-12-01 00:00 UTC (or has no `to`) and no `approvalId` was given | Read only up to the boundary, or pass the id that the pre-registration lists |
| `BAD_APPROVAL` | The id is not a string, is longer than 64 characters, or is not listed in the freeze block | Use an id from the block; ids are issued only through the pre-registration |
| `FREEZE_UNREADY` | `docs/go-no-go/preregistration-futures.md` is missing, its block says `not yet filled`, or the block breaks a rule above | Open that file and fix the block; until the freeze PR adds the block every read past the boundary stays refused |
| `RANGE` | `from` or `to` is not epoch ms or ISO 8601 with `Z`, or `to` is not after `from` | Pass epoch milliseconds or an ISO string with `Z` |
| `LOG_BROKEN` | `eval/futures-access.jsonl` does not verify (an edited, reordered or malformed line, or a missing newline) | Restore the log from git (if the bad lines are uncommitted, see "The access log"); never edit a line |
| `LOG_LOCKED` | `eval/futures-access.jsonl.lock` exists in the store: another read is running, or a crash left it. For the holdout command an untracked lock in the store refuses `RECORDS_DIRTY` (naming the lock) first, with the same recovery ([futures-holdout.md](futures-holdout.md), "A lock left in the store") | Confirm no read is active (`pgrep -fl node` shows no run that loads futures bars; on a shared or containerised host, ask whoever else runs reads there) and that the log still verifies (`npm run eval:futures-log`), then `trash` the lock file by hand. It is never removed automatically |
| `LOG_IO` | The log or its lock cannot be written (folder missing, no permission) | Fix the folder; the read did not happen |
| `NO_COMMIT` | `git rev-parse HEAD` gave no 40-character SHA, so the log line cannot name the code | Run from a git checkout |

## Time bounds

A bound is a finite number of epoch milliseconds (no more than 8.64e15 in absolute value, the most a JavaScript `Date`
can hold) or a string like `2025-11-30T00:00:00Z`: date, `T`, hour and minute,
optional seconds and up to three decimals, then `Z` (upper case), naming a real calendar day. Everything else is
refused with `RANGE` before anything is read or logged: a date with no time (`2025-11-30`), no offset
(`2025-11-30T00:00:00`), an offset such as `+00:00`, a space instead of `T`, a `Date` object, `NaN`, `Infinity`. The
reason is that `Date.parse` reads a string with no offset in the host's local time, so the same call could mean
different ranges on different machines. `loadFuturesBars` parses the bounds itself and hands `loadBars` epoch
milliseconds, so the wrapped path never sees a string.

## The access log

**Where it lives (issue #572, rulings 292 and 293).** The log is a record derived from the futures data, so it is
written only in the private records store ([futures-holdout.md](futures-holdout.md), "Where the T28 records live"):
`<records-dir>/eval/futures-access.jsonl`, the store named by the `recordsDir` option (the holdout command passes its
`--records-dir`) or, outside a Jest run, by `FUTURES_RECORDS_DIR`. The store must pass the shape check (mode 0700, a
git repository with no remote, outside this repository; codes `RECORDS_DIR_MISSING`, `RECORDS_DIR_MODE`,
`RECORDS_DIR_INSIDE_REPO`, `RECORDS_NOT_GIT`, `RECORDS_HAS_REMOTE`). With no store, a call that would log (an allowed
read past the boundary, a re-run cause, an emission-begin line) is refused with `NO_RECORDS_DIR` and nothing is read or
written; this repository's `eval/` never gets the file. The paths below are relative to `<records-dir>`.

Every allowed read past the boundary (a listed approval id, a range that reaches 2025-12-01 00:00 UTC or has no `to`)
appends one line to `eval/futures-access.jsonl`, under the lock `eval/futures-access.jsonl.lock` (created with
`O_EXCL`, removed when the call ends), before `loadBars` runs, so a read that then fails (a missing CSV, a bad manifest) still leaves its line: the line
records that the read was allowed. If the log cannot be verified, the lock is held, the
commit cannot be named or the write fails, the read is refused and nothing is read. If removing the lock after a write
fails, the line is already in the log and the read is refused with `LOG_IO`; the lock file then stays until removed. Reads that end at or before the
boundary need no id, are not logged and are not range-checked beyond their bounds (an inverted range there is left to
`loadBars`, which refuses it). Refused reads are not logged: they read nothing.

Each line is JSON: `seq` (1, 2, ...), `time` (ISO, when the read was allowed), `approvalId`, `from` and `to` (ISO, or
`null` for an open end), `boundary`, `commit` (the 40-character HEAD of the code) and `prev` (the sha256 of the line
before it, 64 zeros for the first). A re-run cause line of the holdout command (issue #441, `logRerunCause`) also has
`event: "rerun-cause"`, `attempt` (the attempt it opens) and `cause` (one line, at most 500 characters), and `from` and
`to` are `null`: it records why a re-run happens, not a read. It may also carry `record_sha256` (64 lowercase hex
digits, issue #524): the sha256 of a file the line pins into the chain. The holdout command pins the first attempt's
record there. The holdout command also writes an emission-begin line (issue #541, `logEmissionBegin`) before it creates
an attempt's emission marker: `event: "emission-begin"`, `attempt`, a required `record_sha256` (the attempt's record as
it stands), no `cause`, and `from` and `to` `null`. A chain that holds it for an attempt shows the attempt's output
began. A line with any other `event`, or a cause or emission-begin line that breaks these rules, does not verify. These
checks catch accidents and silent edits, not a deliberate forger with host write access: the chain is unkeyed, and the
defence against a rewritten log is the comparison with posted values below. The chain is the same as the BTC log's (`eval/holdout-access.jsonl`), and the id
cap is the same 64 characters. Unlike the BTC log, an approval id is not spent by a read: the freeze block, not the
log, says which ids exist, and one id may appear on many lines.

Check the log from the repo root (issue #459):

```bash
git fetch origin                                    # so origin/master is the current base branch
export FUTURES_RECORDS_DIR=<records-dir>            # or pass --records-dir <records-dir> to each command
npm run eval:futures-log                            # whether the log verifies, its line count and head
npm run eval:futures-log -- --against origin/master # also require the log to extend the copy published on it
npm run eval:futures-log -- --expect-lines 1 --expect-head <sha256>   # also require values recorded earlier
```

The command exits 1 when the log does not verify, and names the first bad line (`lines verified: N` is then the
number of lines before it). `verifies: yes` with `lines: N` means all N lines verify (a clean checkout prints
`lines: 0`). If the bad lines are uncommitted in the store, git has nothing to restore: move the file aside (`trash`),
and tell the owner which reads it held, because each line is the only record of a read that happened. Commit the new
lines in the store and publish the hashes, and never delete or edit one.

A hash chain cannot see lines cut off the end, and a deleted file reads as an empty log. `--against <git ref>` (like
`npm run eval:holdout -- --against` for the BTC log) takes a ref of this public repository. The copy it compares with
is the log at the store commit that ref's `eval/futures-records.sha256` names (`store-head`), and that copy must have
the sha256 the file lists for `eval/futures-access.jsonl`: the public commit, not the store's own history, fixes the
copy. It sees the loss or change of the lines published that way, and only those: the log must start with exactly
those lines, or the command exits 1 with `log has fewer lines than the reference copy` or `line N differs from the
reference copy`. A store that does not hold the named commit, or a copy with another sha256, is an error. Its limits:

- Against a ref with no hash file, or one that lists no log (master today), it checks nothing beyond the chain: every
  log extends an empty copy, an empty or deleted one included.
- It cannot see an unpublished line being removed, such as the line of the holdout read before the hash PR that
  publishes it is merged.
- It compares with the local ref, so run `git fetch origin` first. A ref that does not exist, or a git error, is an
  error, never an empty copy. The comparison is byte for byte, so a checkout that rewrites line endings shows as a
  changed line.

`--expect-lines <n>` and `--expect-head <sha256>` close the uncommitted window by comparing the log with values
recorded outside the repo. For the one futures holdout read (#441):

1. Before the read: run `npm run eval:futures-log -- --against origin/master` and post its `lines` and `log head` in
   a comment on the holdout read's issue.
2. Right after the read: run `npm run eval:futures-log -- --expect-lines <n>` with the count from step 1 plus 2 (the
   holdout read adds its read line and its emission-begin line; a re-run adds its cause line, its read line and its
   emission-begin line, so plus 3), and post the new `lines` and
   `log head` in a comment on the same issue.
3. Commit the log in the store and publish the hashes. Until that PR is merged, and in its review, run
   `npm run eval:futures-log -- --expect-lines <n> --expect-head <sha256>` with the values of step 2, and
   `--against origin/master` once it is merged.

A line removed in the window then fails step 3, because the count or head no longer matches the comment. In code,
`checkFuturesLog({ expectedPrefix })` does what `--against` does. Run `--against` against the base branch on any PR
that touches `eval/futures-records.sha256`.

## The holdout read: one logged call, then a grant (issue #441)

The holdout command ([futures-holdout.md](futures-holdout.md)) reads several contracts of several cells, several times
(the replay, then the report's marks, the baselines and the daily series), over one range. So that the read is logged
once and every load still goes through the guard, `withFuturesHoldoutRead({ from, to, approvalId }, options, work)`
makes one ordinary guard call for the whole range (both ends required, `to` past the boundary), which appends the one
line, and then runs `work` with a grant:

- Inside the grant, a call that passes the same approval id for a range wholly inside the logged one (both ends given,
  `to` after `from`) is allowed without a new line. The freeze block is read again on every such call and must still
  list the id. Any other call is decided as before.
- The grant is in memory, ends when `work` ends or throws, and cannot be opened while another is open (`READ_OPEN`).
  A refused guard call opens none.
- `activeFuturesGrant()` returns `{ approvalId, fromMs, toMs }` or `null`. `futuresrun.js` passes the id to
  `loadFuturesBars` only for a range the grant covers; `cmecontinuous.js` builds a series past the boundary only up to
  the grant's end; and `historicalconnector.js` does not ask the BTC holdout guard about a CME store inside the grant,
  because the futures guard checked it when it was loaded. Outside the grant all three refuse the holdout as before.

## Test options

`loadFuturesBars` and `assertFuturesRead` take the options `docPath`, `evalDir`, `now` and `commitSha` so tests can use
a temporary document and log folder (`evalDir` stands in for the store's `eval/`). `recordsDir` is not a test option:
it names the store anywhere. They take effect only inside a Jest run: `NODE_ENV` is `test` and `JEST_WORKER_ID`
is set, which Jest sets for its workers and a plain `node` process does not. Anywhere else they are ignored, so a script
cannot point the guard at its own document or log. The seam is a check on the environment, not a lock: a script that
sets both variables itself gets the test behaviour, which is the same trust level as editing the CSV directly (see the
last section).

## How a futures manifest is recognised (issue #442)

`loadBars` in `src/backtest/barstore.js` refuses a CME futures manifest with code `FUTURES_GUARDED`, before it opens a
CSV. That covers every reader built on it: `loadHistory` and the `data` option of the historical connector, and
`loadDatedSeries`. `loadFuturesBars` is the only caller of the unguarded reader, `loadBarsBehindFuturesGuard`, and a test
fails if any other source file names it or if a new file imports the bar store without being added to the checked list.

A manifest counts as futures when any one of these holds, so a missing field alone does not open the door:

| Mark | Where it comes from |
|---|---|
| `dataset` starts with `cme-futures` | written by the converter in each contract's manifest |
| `format` starts with `cme-futures` | the converter's top-level manifest |
| `root` is `ES`, `NQ` or `GC` | written by the converter |
| `symbol` looks like `ESZ5`, `NQH6`, `GCG26` or `ESZ2018` | the contract name, for a manifest written by hand |
| an `ES`, `NQ` or `GC` folder in the manifest's path | the converter's layout, `<out>/<ROOT>/<CONTRACT>/manifest.json` |

Why five marks: the converter's `dataset` field is the clean signal, but a manifest copied or rebuilt without it keeps
its contract name and its folder. The BTC manifests (`BTC-PERPETUAL`, `BTC-29MAR24`) carry none of these, so the BTC
paths read as before. The folder mark looks at every folder in the absolute path, so a BTC manifest kept under a parent
folder named `ES`, `NQ` or `GC` is refused too; the error names the mark, and the fix is to move the data. `holdout.js`
is untouched.

Limits: the guard is for honest automation, not a security boundary. A manifest renamed to a path and symbol that match
no mark, and with the `dataset`, `format` and `root` fields removed, reads through `loadBars`. A bars store that was
already loaded (through `loadFuturesBars`) and then handed to the connector as `options.store` is not re-checked; the
guard ran when it was loaded.

## The settlements reader (issue #547)

`loadFuturesSettlements({dataset, from, to, approvalId})` in `src/backtest/futuresguard.js` reads `settlements.csv`
of a converted dataset. It checks the file against the sha256 the dataset's top-level manifest lists and, while it
reads, drops every row dated on or after its last day (it counts them in `.heldBack` and returns none). Since #555 the
roll reference of the CME series uses these settlements, so the holdout command must read them too; the reader follows
`loadFuturesBars`' rules exactly, through `assertFuturesRead` with the same `from`, `to` and approval id:

- No approval id: the last day is 2025-12-01, or the UTC day of `to` if that is earlier. A `to` past the boundary
  refuses (`PAST_BOUNDARY`), as for bars.
- With an approval id: it must be listed in the freeze block (`FREEZE_UNREADY`, `BAD_APPROVAL` otherwise). Inside the
  holdout command's open grant, for a range inside the logged one, it appends no line; outside a grant it appends one,
  as a bar read does. The last day is the UTC day of `to`: a CME settlement of trade date D is published on D, before
  the next UTC midnight, so every row kept was published before `to`.

Other refusals: `MANIFEST` (unreadable dataset, unknown header, malformed row) and `SHA_MISMATCH`.

## Who issues an id, and how it ends

- An id exists only when the owner (Christopher) approves it in the futures pre-registration, in a reviewed commit that
  also fills the block. No agent adds an id on its own.
- To revoke an id, delete its line in a reviewed commit. The guard re-reads the file on every call, so the next read
  with that id is refused.
- To rotate, add the new id line, then delete the old one.

The guard is for honest automation inside this repo, not a security boundary: anyone can read the CSV directly. It
reads four constants from `holdout.js` (the id cap, the genesis hash, the lock suffix and the eval folder) and does not
change it, so the
BTC windows and the research, go/no-go and forward purposes behave as before.
