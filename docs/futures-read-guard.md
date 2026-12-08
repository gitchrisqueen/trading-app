# Futures read guard (issue #423, part 2)

The fetch script ([cme-futures-data.md](cme-futures-data.md)) may store bars past the boundary; reading them is
guarded. Use `loadFuturesBars` from `src/backtest/futuresguard.js` instead of `loadBars` for futures files:

- A range that ends at or before 2025-12-01 00:00 UTC (`to` is exclusive) is read with no id.
- A range that reaches the boundary, or has no `to`, is refused unless `approvalId` is listed in the freeze block of
  `docs/go-no-go/preregistration-futures.md`. Codes: `PAST_BOUNDARY` (no id), `BAD_APPROVAL` (wrong or too long),
  `FREEZE_UNREADY` (the file is missing, the block says "not yet filled", or the block is malformed).
- That file does not exist yet (#420 writes it), so every read past the boundary is refused today.
- Freeze block format, for #420 to write:

```
<!-- futures-freeze:start -->
- Futures-read approval id: `<id>`
- Futures frozen commit: `<40 hex>`
<!-- futures-freeze:end -->
```

The guard is for honest automation inside this repo, not a security boundary: anyone can read the CSV directly. It does
not write the access log that the BTC holdout guard writes, and it does not change `holdout.js`, so the BTC windows and
the research, go/no-go and forward purposes behave as before.
