# Dashboard exporter

Issue #531, part of #530. `scripts/dashboard/export.js` reads the state of the running tests and writes one public-safe
`dashboard.json` (schema `trading-app-dashboard/1`, the contract in #530) for the static site under `site/`. Logic:
`src/dashboard/` (`build.js` builds the object, `schema.js` checks it, `leak.js` is the leak rule). Tests:
`__tests__/dashboard.*.unit.test.js`.

## Running it

```bash
node scripts/dashboard/export.js \
  --paper-ledger <carry paper ledger.jsonl, or its folder> \
  --watch-status <carry watcher status file> \
  --testnet-log <carry shadow order log> \
  --issue418-json <file written by: gh issue view 418 -R gitchrisqueen/trading-app --json body> \
  --denylist <denylist.sha256> \
  --out <dashboard.json> \
  [--now <ISO time>]
```

- Every input is read only. The ledger is opened through `src/forward/ledger.js` (its chain is verified), the watcher
  status is checked with the watcher's own schema check, and the order log is read with `readOrderLog`. Nothing is
  written except `--out`, through a temporary file in the same folder and a rename.
- It makes no network call. The #418 body is fetched beforehand by whoever runs it.
- `--now` fixes the clock, so the output is the same for the same inputs (the tests use it).
- Exit code: 0 written; 1 refused (a leak, a schema problem, a failed build or a failed write), and then nothing is
  written and the previous file stays as it was; 2 a usage error (a missing flag, a bad `--now`, a denylist that is
  missing, malformed or empty). One line goes to standard error. It names no input path and quotes no input text.

## What it shows

- **Carry paper test.** Point 0, the earliest end (point 0 plus 56 days) and the cap (plus 182 days) from the ledger's
  POINT0 line, as section 3.1 of `docs/go-no-go/forward-test-carry-testnet.md` fixes them. `days_run` is whole days
  since point 0 (up to the stop, if any). `days_decided` counts daily points with a `decision` record (point 0
  included, so it can be one more than `days_run`). `days_missed` counts points with a `read-failed` alert and no
  decision, as OF1 counts them (section 3.3, "OF1 counts missed points"); a day with neither is not counted. The
  signal is the newest decision's annualised 7-day funding and coverage, with that decision's point (`signal.at`),
  beside the frozen thresholds read from `src/strategies/carry.js`.
- **Paper equity.** Every `paperFill` is booked again with `applyFill` of `src/forward/paperaccount.js`, and every
  snapshot is valued again with `snapshotOf` at its own mark and funding. The series shown is that recomputed value.
  `ledger_check` says whether every snapshot agrees with what the runner logged. The public data are not read, so
  funding is taken from each snapshot, not recomputed.
- **Nothing is judged.** The page shows no pass or fail; the test is judged once, at the end, by the evaluation.
- **Carry testnet account.** The newest `status` line, the fills, refusals and cancels (last 50), and `alerts_24h`:
  refusals plus STATUS lines whose outcome is not `filled`, `hold` or `skip`, in the last 24 hours. Unjudged.
- **Futures test (T28).** Only the `- [ ]` / `- [x]` lines of the #418 body, and only as a plain-English label with
  its done state. The labels live in `src/dashboard/t28titles.js`, keyed by each line's lead: its text (backticks and
  bold removed, spaces collapsed) up to its first `:` or ` (`, whichever comes first. A note appended after the lead
  when a step is ticked keeps the label. A label has no digit, no issue number and no result word. A line with no
  label (a new step, or one whose lead was edited) shows as `New step (label pending)`, so a result, figure or issue
  number typed into the issue never reaches the
  page, and the exporter logs one line with the count (`<N> of the #418 steps have no label`). The test uses licensed
  market data, so its numbers stay private: the page says so and reads no T28 result.

  When the owner adds or edits a step, check the live issue against the labels (read-only):

  ```bash
  gh issue view 418 -R gitchrisqueen/trading-app --json body | node scripts/dashboard/t28-labels-check.js
  ```

  It lists each line with no label, and each line whose lead repeats another line's, and exits 1 when there is one.
  Add a label for each line by pull request (reword a lead in the issue if two lines share one), and
  refresh the snapshot `__tests__/fixtures/dashboard/issue418-checklist.json` in the same pull request.
- **The T28 verdict.** `futures_t28.verdict` is `null`, `"passed"` or `"failed"`, and nothing else. Its one source is
  the reviewed constant in `src/dashboard/t28verdict.js`. It was `{word: null}` until the results were published, and
  is `{word: 'failed', results_pr: 608}` since results PR #608 (`results_pr` is for the record and is not exported).
  The exporter never reads it from the private records store or any report. A word other than these refuses the
  export (exit 1, nothing written). `results_published` is `verdict !== null`. With a verdict set, the T28 card is
  `ended`, its note is `The test has ended. Verdict: <word>.` and it has no next event; the section's `note` is the
  one fixed line `This test uses licensed market data, so its numbers stay private.`, and a step not ticked in #418
  shows as `Not run: the test ended` instead of its label. The site then shows the Ended pill, the word, that line,
  and the steps behind a collapsed `Show the test's steps` toggle; no count, bar or number. With the verdict unset,
  the card and the page are as before. `verdict` is optional in the schema check: a file written before the field
  existed reads as unset.

  How the word was set (one pull request after the results pull request merged): the constant in
  `src/dashboard/t28verdict.js`, and the pin in `__tests__/dashboard.t28verdict.unit.test.js` (the first test of
  "the committed verdict constant") set to the same object. The Past results entry for the test is a separate edit
  to `PAST_RESULTS` in `src/dashboard/build.js`; it is not tied to the constant, so undo both by reverting that pull
  request, never by editing one of them. `site/data/dashboard.sample.json` stays at `"verdict": null`: it is made-up
  data. The page changes at the next export from a checkout that holds the change (the publisher runs at 08:35 and
  20:35 UTC; `site/README.md`, Operate, gives the manual run); check the exported file with
  `node -e 'console.log(require(process.argv[1]).futures_t28.verdict)' <absolute path to dashboard.json>`.
- **Missing or unreadable input.** The card says so in one sentence (`does not exist yet`, or `could not be read
  (<code>)`), and the file is still written.

## The leak rule

`assertPublicSafe(value, {denyHashes})` in `src/dashboard/leak.js` throws on any of: a host name other than
`github.com`, `gitchrisqueen.github.io`, `test.deribit.com` and `www.deribit.com` (also an IP address or `localhost`);
an e-mail address; an absolute local path; a key-like word (`CLIENT_ID`, `CLIENT_SECRET`, `secret`, `token`, ...); a
run of 32 or more hex digits or a long base64-like run; a term on the denylist. It checks keys and values, and reports
the kind and the JSON path only. Free text (a checklist label, an exchange reason) that would break the
rule is shown as `(withheld)`; anything else that breaks it refuses the whole export.

Exchange account user names, the host's own name and the internal system name cannot be told from ordinary words, so
they are caught only through the denylist: one sha256 per line of the lowercased term (a `denylist.sha256` file, the
same format as the public-readiness denylist guard), terms of 3 to 64 characters. The file is kept outside the
repository and passed with `--denylist`; the export refuses to run without it, and refuses a denylist with no term
(exit 2).

## Sample data

`site/data/dashboard.sample.json` is the hand-made synthetic example the site (#532) is tested and captured with. A
test checks that it passes the schema check and the leak rule; another renders the exporter's own output for the
synthetic inputs of `__tests__/fixtures/dashboard/inputs.js` with `site/app.js`.
