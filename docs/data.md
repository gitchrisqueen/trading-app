# Historical data for backtesting

`scripts/data/fetch-deribit-history.js` downloads free perpetual-futures history from Deribit's public API for one or more instruments (BTC-PERPETUAL and ETH-PERPETUAL are the tested ones). It needs no account, no API key and no new dependency (built-in `fetch`, Node 18+; the repo uses Node 22 in CI).

The data is for personal backtesting. It is not committed (`/data/` is git-ignored) and not redistributed. Check Deribit's terms before using it for anything else.

## Usage

```bash
# BTC-PERPETUAL and ETH-PERPETUAL, 1-minute candles plus funding, from each instrument's first day with data
npm run fetch:deribit:all

# One instrument, or any list of instruments
npm run fetch:deribit -- --instrument ETH-PERPETUAL
npm run fetch:deribit -- --instruments BTC-PERPETUAL,ETH-PERPETUAL,SOL_USDC-PERPETUAL --resolution 60

# One day, as a quick check
npm run fetch:deribit -- --from 2024-01-01 --to 2024-01-02 --out /tmp/deribit-check/BTC-PERPETUAL/1
```

| Flag | Default | Meaning |
|---|---|---|
| `--instrument` | `BTC-PERPETUAL` | One Deribit instrument name. Uppercase letters, digits, `_` and `-` only (for example `ETH-PERPETUAL`, `SOL_USDC-PERPETUAL`); anything else is refused before any file or network access, because the name becomes part of the output path |
| `--instruments` | none | Comma-separated list, fetched one after another with the other flags applied to each. Cannot be combined with `--instrument` or `--out`. An error stops the batch; run the same command again to resume, because finished months and funding are skipped |
| `--resolution` | `1` | Minutes (`1 3 5 10 15 30 60 120 180 360 720`) or `1D` |
| `--from` | the instrument's creation day | Inclusive, UTC. See "Time formats" and "Where the start date comes from" |
| `--to` | now | Exclusive, UTC, same formats. Only fully formed candles are written |
| `--out` | `data/deribit/<instrument>/<resolution>/` | Candle output directory. `instrument.json` and the funding files go one level above it, so keep one instrument per parent directory (a shallow `--out` such as `.` writes them outside the folder you meant). Run only one fetch per output directory at a time |
| `--delay-ms` | `250` | Pause between requests |
| `--max-retries` | `6` | Retries on HTTP 429, 5xx or network errors, with exponential backoff (Retry-After is honoured) |
| `--no-funding` | off | Skip funding history |

### Time formats

`--from` and `--to` accept exactly three forms:

- an ISO date or datetime, such as `2024-01-31` or `2024-01-31T08:30:00Z` (no zone means UTC; a numeric offset such as `+02:00` is honoured);
- 13-digit epoch milliseconds, such as `1704067200000`;
- 10-digit epoch seconds, such as `1704067200`.

Anything else is rejected with an error, including numbers of any other length and impossible dates such as `2024-02-31`.

### Where the start date comes from

Without `--from`, the script reads the instrument's `creation_timestamp` from `public/get_instrument` and rounds it down to UTC midnight. It then asks for daily candles from that day. If the first window returns `no_data`, it advances (up to 5,000 days per request) until data starts, and fetches from that day. The first candle actually written is recorded as `first_bar_ms` in the candle `manifest.json`. An explicit `--from` is used as given. `first_bar_ms` is the first candle of the months fetched in the latest run, so it is the instrument's first bar only when `--from` was left at its default.

The `--dated` flag fetches the Deribit dated BTC futures a research range needs, one folder per contract: see `docs/dated-futures.md`.

## Output

```
data/deribit/<instrument>/
  instrument.json                 facts about the instrument, refreshed on every run
  funding.csv                     time_ms,interest_8h,interest_1h,index_price,prev_index_price
  funding.manifest.json           coverage and sha256 of funding.csv
  <resolution>/
    2018-08.csv ... 2026-12.csv   time_ms,open,high,low,close,volume
    manifest.json
```

- Times are UTC epoch milliseconds, sorted ascending, no duplicates.
- Funding is hourly, belongs to the instrument and is shared by every resolution. It is fetched only for `*-PERPETUAL` instruments.
- `manifest.json` records, per month file, `rows`, `expected`, `gaps`, `sha256` and the covered range (`from_ms`, `to_ms`), plus a summary and `first_bar_ms`. `gaps` counts every expected slot with no row, so on the first day it includes the minutes before the instrument's first candle.

### instrument.json

`instrument.json` is written from one `public/get_instrument` call. The call also confirms the instrument exists: an unknown name stops the run with Deribit's error and writes nothing.

| Field | Source (API field) |
|---|---|
| `instrument_name`, `kind`, `instrument_type` | same names |
| `inverse` | derived: `true` when `instrument_type` is `reversed`, `false` for any other value (Deribit lists `linear` for those), `null` when the API omits it |
| `tick_size`, `contract_size` | same names |
| `base_currency`, `quote_currency`, `settlement_currency` | same names |
| `maker_commission`, `taker_commission` | same names. Fractions of the traded value as returned by the API, for example `0.00015` |
| `creation_timestamp` | same name, epoch ms. `creation_date` is its UTC date |
| `fetched_at` | observed: the local time of the call |

These are the values at fetch time. Tick size, contract size and fee rates are not versioned by the API, so a backtest of an old period uses today's values. Observed, not documented by Deribit: a first day that has candles but no funding rows (funding history can start later than the candles), and a first candle that comes a few minutes after `creation_timestamp` (about 2 minutes for ETH-PERPETUAL and about 9 for BTC-PERPETUAL, from smoke runs on 2026-12-02). The `no_data` handling is written from the existing fetcher's behaviour for dates before 2018-08-14 and is covered by tests against a mock, not by a live run.

## Resuming and quality

- A month is written to `<month>.<start>.csv.part` page by page and renamed to `<month>.csv` only when the whole month is fetched. A crash never leaves a half-written `.csv`.
- Re-running skips every month whose manifest entry covers the requested range and whose file still matches its `sha256`. A `.part` file is resumed from its last timestamp.
- `funding.csv` is written once per instrument and covers one contiguous range, recorded in `funding.manifest.json`. A later run for any resolution reuses it. A wider range extends it forward and backward, saving after each 30-day window, so an interrupted fetch resumes from what is on disk. A narrower range never shrinks or rewrites it. A file that no longer matches its `sha256` is fetched again. Widening a range that does not overlap the stored one also fills the gap between them.
- Gaps are the number of expected candle slots with no row. They are counted in the manifest and never filled. Check `summary.gaps` before trusting a backtest.
- Requests are sequential. Candle windows hold at most 5,000 candles; funding windows span 30 days (720 hourly rows).

## Expected size and time

Author-measured on small smoke runs and not independently reproduced, so treat every figure here as an estimate. Extrapolation to the full 1-minute BTC-PERPETUAL history from 2018-08-14 to December 2026 (ETH-PERPETUAL starts later, 2019-03-14, so it is somewhat smaller):

- About 4.4 million candles, roughly 53 bytes per row, so about 230 MB of CSV.
- About 900 candle requests (months split the 5,000-candle pages) plus about 100 funding requests.
- At the default 250 ms delay plus request latency, roughly 10 to 15 minutes. Slower if Deribit rate-limits you.
- Funding adds about 70,000 rows (a few MB).

Coarser resolutions are proportionally smaller and faster, for example `--resolution 60` is about 4 MB and about 100 requests (one per month).
