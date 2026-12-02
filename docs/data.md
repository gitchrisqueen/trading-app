# Historical data for backtesting

`scripts/data/fetch-deribit-history.js` downloads free BTC-PERPETUAL history from Deribit's public API. It needs no account, no API key and no new dependency (built-in `fetch`, Node 18+; the repo uses Node 22 in CI).

The data is for personal backtesting. It is not committed (`/data/` is git-ignored) and not redistributed. Check Deribit's terms before using it for anything else.

## Usage

```bash
# Everything from 2018-08-14 to now, 1-minute candles plus funding
npm run fetch:deribit

# One day, as a quick check
npm run fetch:deribit -- --from 2024-01-01 --to 2024-01-02 --out /tmp/deribit-check/BTC-PERPETUAL/1
```

| Flag | Default | Meaning |
|---|---|---|
| `--instrument` | `BTC-PERPETUAL` | Deribit instrument name |
| `--resolution` | `1` | Minutes (`1 3 5 10 15 30 60 120 180 360 720`) or `1D` |
| `--from` | `2018-08-14` | UTC date or epoch ms, inclusive. Earlier dates return `no_data` |
| `--to` | now | UTC date or epoch ms, exclusive. Only fully formed candles are written |
| `--out` | `data/deribit/<instrument>/<resolution>/` | Candle output directory |
| `--delay-ms` | `250` | Pause between requests |
| `--max-retries` | `6` | Retries on HTTP 429, 5xx or network errors, with exponential backoff (Retry-After is honoured) |
| `--no-funding` | off | Skip funding history |

## Output

```
data/deribit/BTC-PERPETUAL/
  1/
    2018-08.csv ... 2026-12.csv   time_ms,open,high,low,close,volume
    manifest.json
  funding.csv                     time_ms,interest_8h,interest_1h,index_price,prev_index_price
```

- Times are UTC epoch milliseconds, sorted ascending, no duplicates.
- `funding.csv` is hourly and sits one level above the candle directory. It is fetched only for `*-PERPETUAL` instruments.
- `manifest.json` records, per month file, `rows`, `expected`, `gaps`, `sha256` and the covered range (`from_ms`, `to_ms`), plus the same for funding and a summary.

## Resuming and quality

- A month is written to `<month>.<start>.csv.part` page by page and renamed to `<month>.csv` only when the whole month is fetched. A crash never leaves a half-written `.csv`.
- Re-running skips every month whose manifest entry covers the requested range and whose file still matches its `sha256`. A `.part` file is resumed from its last timestamp.
- Gaps are the number of expected candle slots with no row. They are counted in the manifest and never filled. Check `summary.gaps` before trusting a backtest.
- Requests are sequential. Candle windows hold at most 5,000 candles; funding windows span 30 days (720 hourly rows).

## Expected size and time

Measured on a one-day smoke run (1,440 rows, 0 gaps, about 1.8 s wall clock for candles plus funding) and a one-week run (10,080 rows, 3 requests, about 1.8 s, 533 KB). Extrapolation to the full 1-minute history from 2018-08-14 to December 2026, so treat it as an estimate:

- About 4.4 million candles, roughly 53 bytes per row, so about 230 MB of CSV.
- About 900 candle requests (months split the 5,000-candle pages) plus about 100 funding requests.
- At the default 250 ms delay plus request latency, roughly 10 to 15 minutes. Slower if Deribit rate-limits you.
- Funding adds about 70,000 rows (a few MB).

Coarser resolutions are proportionally smaller and faster, for example `--resolution 60` is about 4 MB and about 100 requests (one per month).
