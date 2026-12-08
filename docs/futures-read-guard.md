# Futures read guard (issue #423, part 2)

The fetch script ([cme-futures-data.md](cme-futures-data.md)) may store bars past the boundary; reading them is
guarded. Use `loadFuturesBars` from `src/backtest/futuresguard.js` instead of `loadBars` for futures files:

- A range that ends at or before 2025-12-01 00:00 UTC (`to` is exclusive) is read with no id.
- A range that reaches the boundary, or has no `to`, is refused unless `approvalId` is listed in the freeze block of
  `docs/go-no-go/preregistration-futures.md`. Codes: `PAST_BOUNDARY` (no id), `BAD_APPROVAL` (wrong or too long),
  `FREEZE_UNREADY` (the file is missing, the block says "not yet filled", or the block is malformed).
- That file does not exist yet (#420 writes it), so every read past the boundary is refused today.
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
| `FREEZE_UNREADY` | `docs/go-no-go/preregistration-futures.md` is missing, its block says `not yet filled`, or the block breaks a rule above | Open that file and fix the block; until #420 writes it every read past the boundary stays refused |
| `RANGE` | `from` or `to` is not a number or a date string `Date.parse` accepts | Pass epoch milliseconds or an ISO string with `Z` |

A relative `docPath` option (tests only) resolves against the current folder; the default resolves against the module,
so it does not depend on where the process starts.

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
| `symbol` looks like `ESZ5`, `NQH6`, `GCG26` | the contract name, for a manifest written by hand |
| an `ES`, `NQ` or `GC` folder in the manifest's path | the converter's layout, `<out>/<ROOT>/<SYMBOL>/manifest.json` |

Why five marks: the converter's `dataset` field is the clean signal, but a manifest copied or rebuilt without it keeps
its contract name and its folder. The BTC manifests (`BTC-PERPETUAL`, `BTC-29MAR24`) carry none of these, so the BTC
paths read as before. The folder mark looks at every folder in the absolute path, so a BTC manifest kept under a parent
folder named `ES`, `NQ` or `GC` is refused too; the error names the mark, and the fix is to move the data. `holdout.js`
is untouched.

Limits: the guard is for honest automation, not a security boundary. A manifest renamed to a path and symbol that match
no mark, and with the `dataset`, `format` and `root` fields removed, reads through `loadBars`. A bars store that was
already loaded (through `loadFuturesBars`) and then handed to the connector as `options.store` is not re-checked; the
guard ran when it was loaded.

## Who issues an id, and how it ends

- An id exists only when the owner (Christopher) approves it in the futures pre-registration, in a reviewed commit that
  also fills the block. No agent adds an id on its own.
- To revoke an id, delete its line in a reviewed commit. The guard re-reads the file on every call, so the next read
  with that id is refused.
- To rotate, add the new id line, then delete the old one.

The guard is for honest automation inside this repo, not a security boundary: anyone can read the CSV directly. It does
not write the access log that the BTC holdout guard writes, and it does not change `holdout.js`, so the BTC windows and
the research, go/no-go and forward purposes behave as before.
