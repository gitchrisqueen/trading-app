# CME futures data: price, fetch, convert, verify (issue #423)

Code for getting ES, NQ and GC history from Databento dataset GLBX.MDP3 into the repo's 1-minute CSV format. It is
built and tested on small synthetic fixtures only. No data was fetched and no account or key exists in this change; the
real fetch is run later by the owner's coordinator, never by CI. What to buy and why is in
[research/cme-futures-data-quote.md](research/cme-futures-data-quote.md).

## Files

| File | Job |
|---|---|
| `scripts/data/fetch-databento-futures.js` | Prices the request, refuses over the limit, downloads CSV, calls the converter |
| `src/backtest/futuresdata.js` | Pure converter: definitions, bars, final settlements, manifest |

## 1. Price first

```bash
export DATABENTO_API_KEY=...   # the key stays in the environment; the script never prints or writes it
node scripts/data/fetch-databento-futures.js --to 2025-12-01 --max-cost-usd 50 --price-only
```

Run every command from the repository root: a relative `--out` resolves against the current folder. `--to 2025-12-01`
buys the research window only. A later `--to` is allowed (the quote plans a fetch to the purchase day), and the script
prints a warning (also with `--price-only`), because bars from 2025-12-01 on are the futures holdout: stored,
never read.

- `--to` (exclusive, UTC) and `--max-cost-usd` are required. `--to` after today is refused. `--max-cost-usd` above 199
  is refused (the Standard plan month is the ceiling in the quote).
- `--from` defaults to 2018-12-01; `--roots` defaults to ES,NQ,GC; `--out` must be inside the gitignored `data/`
  folder (default `data/cme`).
- The script calls `metadata.get_cost` for every request it will make, prints each cost and the total, and stops
  before any download when the total is over `--max-cost-usd`. `--price-only` stops after printing.
- The key is sent as the HTTP Basic-auth user name to `https://hist.databento.com/v0`. It is removed from every error
  message. The Databento docs pages read for this change show the Python client only, so the base URL and the
  Basic-auth scheme are not confirmed by them. The coordinator checks both at the first real run with `--price-only`:
  stop if the call is refused, and never send the key to any other host. Requests time out after 60 seconds and are
  tried up to 3 times on a network error, a 429 or a 5xx; a 4xx other than 429 stops at once. A cost answer that is not
  a number stops the run before any download.

## 2. Fetch

Run the same command without `--price-only`. Each request asks for `encoding=csv`, `pretty_px=false`,
`pretty_ts=false`, `stype_in=parent` and symbols `ES.FUT` (and `NQ.FUT`, `GC.FUT`), so no DBN decoder is needed.
Raw files go to `<out>.raw/<root>/`, with `ohlcv-1m` cut into calendar-year requests. The converter refuses any price or
timestamp that is not a plain integer, so a request made with pretty values fails loudly.

## Failure and rerun

- A download is written to `<file>.part` and renamed only when the whole body arrived, so a cut download leaves no
  raw file under its real name. Raw files go to `<out>.raw/`; when every download is done the script writes
  `<out>.raw/fetch.json` (fetch time, total cost, each request with its quoted cost).
- The dataset is written to `<out>.tmp-<pid>` and renamed to `<out>` last. A failure removes the staging folder; after
  a kill or power loss, delete any leftover `<out>.tmp-*` folder by hand.
- The script refuses to start a download when `<out>` or `<out>.raw` is not empty.
- **The download failed or was cut** (no `<out>.raw/fetch.json`): delete `<out>.raw` and `<out>`, and run again. There
  is no resume: a rerun prices and downloads everything again and Databento bills the new requests again, so check
  `--price-only` first and keep `--max-cost-usd` at what you can pay twice.
- **The conversion failed after the downloads finished** (`<out>.raw/fetch.json` exists; for example a `FORMAT` error
  on real data): keep `<out>.raw`. Delete only `<out>` and any `<out>.tmp-*` folder, then rebuild with no request and
  no key, giving the same `--from`, `--to` and `--roots`:

  ```bash
  node scripts/data/fetch-databento-futures.js --convert-only --from 2018-12-01 --to 2025-12-01
  ```

  It refuses when a planned raw file is missing or `<out>` is not empty, and the manifest then carries
  `fetch.converted_only: true` beside the original fetch time and cost. Deleting `<out>.raw` is the only action that
  makes a rerun bill again.
- The quote and the download use the same dataset, symbols, schema, `stype_in` and dates; the download only adds the
  output format (CSV, integer prices and timestamps). The quote doc says CSV and JSON are billed at the smaller binary
  size ([docs/research/cme-futures-data-quote.md](research/cme-futures-data-quote.md), section 3); a failed or retried
  request may still be billed, which is why the ceiling is one run's quote, not a promise about the bill.

## 3. Output format

```
<out>/manifest.json            sha256, bytes and rows of every file below, plus a summary
<out>/definitions.csv          symbol,instrument_id,root,expiration_ms,tick_size,point_value,unit_of_measure,currency
<out>/settlements.csv          symbol,instrument_id,session_date,settlement_price,stat_flags
<out>/<ROOT>/<SYMBOL>/bars.csv         time_ms,open,high,low,close,volume
<out>/<ROOT>/<SYMBOL>/manifest.json    the per-file manifest `loadBars` reads (resolution "1", sha256, rows, from_ms, to_ms)
```

- One bars file per outright contract. Spreads are dropped using `instrument_class`: only `F` (future) is kept; `S`
  (future spread) and everything else is left out. Their bar rows are counted in `summary.dropped_bar_rows`.
- Prices are exact decimals from Databento's 1e-9 fixed-point integers, not floats.
- Field names are Databento's `definition` schema ([docs](https://databento.com/docs/schemas-and-data-formats/instrument-definitions)):
  `raw_symbol`, `instrument_id`, `asset` (the root), `instrument_class`, `expiration` (ns since epoch, stored as
  `expiration_ms`), `min_price_increment` (1e-9 fixed point, stored as `tick_size`), `unit_of_measure_qty` (1e-9 fixed
  point, stored as `point_value`) and `currency`. `point_value` is the contract size as the exchange names it, and for
  these three products it is the dollars per index point or per troy ounce only when `unit_of_measure` says so; the
  roll and fill code (#424) must check the first real file before it relies on it.
- Settlements come from the `statistics` schema ([docs](https://databento.com/docs/schemas-and-data-formats/statistics)),
  `stat_type` 3. The last record per instrument and session date counts, and only if `stat_flags` bit 0 (value 1) is set (final;
  [GLBX.MDP3 notes](https://databento.com/docs/venues-and-datasets/glbx-mdp3)). `session_date` is the UTC date of
  `ts_ref`, which is a date, never a local time.

## 4. Check `ts_event` is the bar start

The `ohlcv-1m` page says `ts_event` is the inclusive start of the bar, and the converter uses it as `time_ms`
unchanged. `verifyBarStart(bars, trades)` checks that on a sample: for each bar, the trades inside
`[time_ms, time_ms + 1 minute)` must give its open (first), close (last), high and low. A bar stamped at its end fails.
The unit tests run it on a synthetic sample in both directions. At the first real fetch the coordinator runs it once on a
trades sample for one liquid minute window and records the result in the task.

## 5. Verify the manifest

`loadBars({ manifestPath })` (see [backtest-data.md](backtest-data.md)) hashes each file against its manifest entry and
throws `SHA_MISMATCH` on a change. To check the top-level manifest, hash each listed file with `sha256sum` and compare.

## Past the boundary

Fetching data at or after 2025-12-01 00:00 UTC is allowed; the files are stored and never read by the research code. A
read guard refuses those bars without the futures approval id: see [futures-read-guard.md](futures-read-guard.md).

## Data stays out of the repo

`data/` is gitignored (`/data/` in `.gitignore`) and a test checks it. Databento data is not assumed to be
redistributable; never commit it.
