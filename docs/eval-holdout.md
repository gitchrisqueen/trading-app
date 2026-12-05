# Holdout lock

Many strategy variants will be tuned against historical data by automated agents. If the final test period leaks into tuning, the result means nothing. So the last 12 months of data are a locked holdout. No ordinary backtest or tuning run may read them. Only the single go/no-go run may, with an approval id from the owner, and that read is written to a log so a second look is visible.

This is the "locked 12-month holdout" overfitting control in section 8 of [the strategy alignment plan](plans/strategy-alignment-plan.md); section 6 of the plan says the holdout stays untouched until the go/no-go run.

## The rule

- The boundary is in `eval/holdout.json`:

  ```json
  { "holdoutStart": "2025-12-01T00:00:00.000Z", "holdoutEnd": null, "frozenAt": "2026-12-02" }
  ```

  `holdoutStart` is exactly 12 months before the first day of the month in which the boundary was frozen. `holdoutEnd` is `null` (open-ended: everything newer than the start is held out).
- **The boundary is fixed once and never moved to a later date.** Moving it later hands tuning data that was held back. A test pins it. Moving it earlier only makes the holdout bigger, but it is still a change to a frozen control: it needs the owner's review.
- Ranges are `[from, to)`: `from` inclusive, `to` exclusive, as in the data fetcher. A range that ends exactly at `holdoutStart` is allowed. All times are UTC. A string time must be a date (`2025-11-30`) or a date-time with `Z` or an offset; a time with no zone is rejected rather than read in local time.
- A missing `to` means "to the end of time" and is treated as overlapping the holdout. A missing or unreadable config refuses every read.

## What the data loader must do

Call the guard before reading any bars:

```js
const { assertRangeAllowed, clampToResearch } = require('../src/backtest/holdout');

assertRangeAllowed({ from, to });                 // research (default): throws HoldoutError on any overlap
const usable = clampToResearch({ from, to });     // or: keep only the part before the holdout (null if none)
```

`HoldoutError` has `name === 'HoldoutError'` and a `code` (`HOLDOUT_LOCKED`, `NO_APPROVAL`, `APPROVAL_REUSED`, `LOG_BROKEN`, `BAD_TIME`, `BAD_RANGE`, `GONOGO_PAST_FORWARD_START`, ...). Do not catch it and retry with a smaller range to find the edge: that is probing the holdout.

## Requesting a go/no-go read

1. The owner approves one go/no-go read and gives an approval id (the id of the approval task). One read may run one
   variant, or several finalists inside the one guard call ([go-no-go/preregistration.md](go-no-go/preregistration.md),
   section 5).
2. The go/no-go command calls the guard once, with the whole range it will read:

   ```js
   const res = assertRangeAllowed(
     { from, to, purpose: 'gonogo', approvalId },
     { now: new Date() }                           // the time is passed in, never read inside the guard
   );
   if (res.repeat) report(`REPEAT holdout read #${res.readCount}: the holdout is burned`);
   ```

3. The guard checks the log, refuses an empty id or an id that was used before, appends one line to `eval/holdout-access.jsonl`, and allows the read.
4. Commit the new log line in the PR that reports the result. `npm run eval:holdout` must still pass.

The go/no-go command that does steps 2 and 3 for both finalists of the pre-registration, with the loads inside the one
read allowed by `withGonogoRead`, is described in [eval-gonogo.md](eval-gonogo.md).

Each line records the time, approval id, range, the git commit SHA of the code, the boundary in force, a read count, a `repeat` flag, and `prev`, the SHA-256 of the previous line (64 zeros for the first). Call the guard once per run: a second call with the same id is refused.

## The forward purpose

The carry paper forward test reads main-market data that was recorded after the go/no-go read. It calls the guard once, with purpose `forward`:

```js
assertRangeAllowed({ from, to, purpose: 'forward', approvalId }, { now: new Date() });
```

- The approval id is the owner's id for that test (`ruling-279-2026-12-05`), and it must be listed in the freeze block of the forward-test document (see "The forward approval id is pinned" below). One call per id: a second call with the same id is refused (`APPROVAL_REUSED`). An id spent by a go/no-go read cannot be reused here, and the reverse.
- `from` must be at or after 2026-12-01 08:00 UTC (the end of the spent holdout, `FORWARD_START`), and both `from` and `to` are required. An earlier start is refused (`FORWARD_TOO_EARLY`) before any data is read. A missing id is refused (`NO_APPROVAL`).
- A forward call that reaches the guard's checks is logged in `eval/holdout-access.jsonl` with purpose `forward`, in the same hash chain, allowed or refused. The line adds `outcome` (`allowed` or `refused`) and `refusal` (the error code, or `null`). A refused call does not spend its id. The guard still throws before logging when the time or commit SHA is missing, when the log does not verify, or when the lock is held (`LOG_LOCKED`). Not every call is logged: `withForwardRead` and `withGonogoRead` refuse a request that lacks `from` or `to`, or whose range is inverted, with `BAD_RANGE` before anything is logged (a bare `assertRangeAllowed` forward call with the same fault is logged as a refused line).
- A bare forward call opens no grant: `research` reads still refuse the holdout. To load data after the call, use `withForwardRead` (next section). Forward lines never count as go/no-go reads, so they cannot make a go/no-go read look like a repeat. `npm run eval:holdout` prints the forward counts on a separate line.
- After each forward call, allowed or refused, the caller commits the line it appended to `eval/holdout-access.jsonl` in the PR that reports the result, and `npm run eval:holdout -- --against origin/master` must pass. A refused line is evidence: it is never deleted or edited.
- `verifyLog()` also fails an allowed forward line that starts before `FORWARD_START`, lacks `from` or `to`, or spends an id twice; a refused line may start early.

### Reading the data: `withForwardRead`

The loaders call the guard with purpose `research`, which refuses data after the holdout start. So that the forward read is
logged once and every loader inside it still goes through the guard, the evaluator reads through
`withForwardRead(request, options, work)`, the same shape as `withGonogoRead`:

```js
const result = await withForwardRead(
  { from, to, approvalId },                       // both from and to are required (BAD_RANGE otherwise)
  { now: new Date(), evalDir },
  async (guard) => { /* load the data, run the work */ }
);
```

- It makes the one logged call through `assertRangeAllowed` with purpose forced to `forward`, so every forward check above
  applies: the id pinned in the freeze block, the 64-character cap, the lock, `FORWARD_START` and no reuse. A refusal throws
  before `work` starts, so no data is read. A missing `from` or `to`, or an inverted range, is refused with `BAD_RANGE`
  before that call, so nothing is logged for it.
- Only then does it open an in-memory grant for exactly that range on that eval folder. While `work` runs, a `research`
  request on the same eval folder that lies wholly inside the range is allowed (it logs nothing and returns
  `granted: true`). Nothing else is: a range that reaches outside it, a request with no end, or another eval folder is still
  refused.
- The grant ends in `finally`, when `work` ends or throws. It cannot be opened while another grant (go/no-go or forward) is
  open (`READ_OPEN`). The spent id is terminal: a second read needs a new id.
- It shares one implementation with `withGonogoRead`. `scripts/forward/carry-evaluate.js` uses it; it no longer points the
  loaders at a scratch holdout config.

### The forward approval id is pinned

A forward call is allowed only for an id that the forward-test document
([go-no-go/forward-test-carry-testnet.md](go-no-go/forward-test-carry-testnet.md)) lists in its freeze block. The guard
reads that document at call time, so a new attempt's id needs a new line there and no code change. A refusal is named, is
logged like any other forward refusal, and happens before any data is read. The codes, in the order the guard checks them:

| Code | When |
|---|---|
| `ID_TOO_LONG` | the id is longer than 64 characters |
| `NO_APPROVAL` | the id is empty |
| `FORWARD_NOT_FROZEN` | the freeze block still says it is **not yet filled** (every call is refused, whatever the id: a forward read before the freeze is never legitimate, and the template's own listing line is not a listing) |
| `FORWARD_FREEZE_INVALID` | the document is missing or unreadable, or the block is not in the format below |
| `APPROVAL_NOT_LISTED` | the id is not one of the listed ids |

Then the range rules and `APPROVAL_REUSED` apply as before.

**How the block is read.** The block is the text between the markers `<!-- forward-freeze:start -->` and
`<!-- forward-freeze:end -->`. Each marker must appear exactly once in the whole document, alone on its line; a marker
quoted anywhere else makes the block invalid. Inside the block:

- A line with `not yet filled` anywhere in it means unfilled.
- An id is listed by a line that is exactly (no indent, no trailing space; the id is 1 to 64 letters, digits, `.`, `_` or `-`, starting with a letter or digit):

  ```text
  - Forward-read approval id (O2): `ruling-279-2026-12-05`
  ```

  Any other line that mentions the forward-read approval id is invalid, not ignored. The owner's-decision line that also
  names an id lists nothing. The same id twice is invalid.
- Exactly one line `- Forward frozen commit: <40 hex characters>` (backticks around the SHA are optional) must be filled in.
- Another HTML comment or a code fence inside the block makes it invalid, so a listing cannot hide there.

Lines outside the markers never list an id. The tests pass the document path as `options.forwardFreezeDoc`; the default is the committed document.

**The document is read from the working tree.** The guard reads that file from the working tree of the checkout it runs in, not from a git object, so a change to the freeze block that is not committed is read as written. For the checkout the carry paper runner runs in, the unit's clean-tree check at start and the runner's commit check at every start and daily check make that tree the forward frozen commit's. The evaluation command runs in a clean checkout of the commit that merged the freeze PR, where the freeze block is filled, and the guard logs that checkout's HEAD commit.

## Id length and the append lock

- **Every approval id, for every purpose, is at most 64 characters.** A longer id is refused with `ID_TOO_LONG` before
  anything is read. A refused forward call is still logged, with the first 64 characters of the id, and `verifyLog()` fails any line whose id is longer than 64.
- **Each go/no-go or forward call holds a lock file, `eval/holdout-access.jsonl.lock`**, while it reads the log, decides and appends. The lock is created with `fs.openSync(lock, 'wx')` and removed when the call ends, after success or error. If the lock exists, the call throws `LOG_LOCKED` and the log is unchanged. Research reads take no lock.
- **A stale lock is never removed automatically.** A crash can leave one. Confirm that no go/no-go or forward run is active, check that `npm run eval:holdout` still passes, then delete the file by hand (`trash eval/holdout-access.jsonl.lock`). Do not commit it.

## What burns the holdout

A holdout is burned once anyone has looked at it and then changed a decision because of it. The log shows looks, not intent, so the rule is simple:

- The **first** go/no-go read is the real test.
- Any **second** read needs a different approval id and is flagged `repeat: true` with a count. From then on the holdout is **burned** for every variant, and the report that uses it must say so. A burned holdout cannot be used again as an unseen test; a new one needs new, later data and a new frozen boundary, set by the owner.
- Tuning on holdout results, even by hand, burns it. So does reading the CSV files directly.

## Why it cannot be re-run casually

Every re-run is another chance to pick the variant that looks best by luck. With enough tries, some variant always passes. The id requirement forces a person to approve each look. The hash chain makes a deleted or edited look visible. Do not ask for a second read to "check again".

## Checking the log

```bash
npm run eval:holdout                           # boundary, whether the log verifies, number of go/no-go reads
npm run eval:holdout -- --against origin/master   # also require the log to extend the copy on that branch
```

The command exits 1 if the log does not verify. `verifyLog()` returns false if any line was altered, reordered, or removed from the start or middle, if a line is malformed, or if an approval id appears twice.

A hash chain cannot see lines cut off the **end** of the log, because nothing after them points back. `--against <git ref>` (or `verifyLog({ expectedPrefix })`) closes that gap by requiring the current log to start with exactly the lines already committed on that ref. Reviewers should run it against the base branch on any PR that touches `eval/`.

## Limits

This is a guard for honest automation in this repo. It is **not a security boundary**.

- Anyone with the data can read the CSV files directly, or download the history from the exchange again. Nothing here stops that.
- The log is a plain file in git. Someone who can rewrite it and its history can forge it. The defence is code review, the `--against` check, and the approval ids.
- The guard only protects callers that use it. A loader that skips `assertRangeAllowed` is not protected. Code review must check that every data read goes through it.
- The go/no-go record can be wrong if the caller passes a wrong range; the guard logs what it is told.
- Two runs started at the same moment cannot both append: the second is refused with `LOG_LOCKED`. The lock covers one checkout, not two clones that each append and merge; the `--against` check and review cover that case.
- A go/no-go read may not reach the forward window (issue #358). Its range must end at or before `FORWARD_START`; an open end, or an end even one millisecond later, is refused (`GONOGO_PAST_FORWARD_START`) before anything is appended to the log (the guard reads the log text first, under the lock, and writes nothing). Ranges are half-open, so the committed go/no-go read, which ends exactly at `FORWARD_START`, still verifies. Only purpose `forward`, under the id pinned in the freeze block, reads after `FORWARD_START`.
- The pin reads the document the caller points at (`options.forwardFreezeDoc`, default the committed file), so a caller that passes a different path is outside the guard, like a loader that skips it.
