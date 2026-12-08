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
- Before any price or download call, the script calls `metadata.get_dataset_range` and refuses a `--to` after the end
  of the data Databento has for a schema (the dataset's `end` when a schema has none). It refuses rather than clamps,
  so file names stay fixed; the message names the latest `--to` that works. On 2026-12-08 GLBX.MDP3 ended at 2026-12-07
  19:12 UTC, so `--to 2026-12-08` was priced but refused at download (HTTP 422 `dataset_unavailable_range`).
  The endpoint and the `start`, `end` and per-schema `schema.<name>.{start,end}` fields come from
  <https://databento.com/docs/api-reference-historical/metadata/metadata-get-dataset-range>, which shows the Python
  client only. The REST path `metadata.get_dataset_range` with a `dataset` query is assumed from the other
  `metadata.*` calls: verify at the first real run.
- The script calls `metadata.get_cost` for every request it will make, prints each cost and the total, and stops
  before any download when the ledger total (section "Spend ledger") plus the new quotes is over `--max-cost-usd`.
  `--price-only` stops after printing.
- The key is sent as the HTTP Basic-auth user name to `https://hist.databento.com/v0`. It is removed from every error
  message. The Databento docs pages read for this change show the Python client only, so the base URL and the
  Basic-auth scheme are not confirmed by them. The coordinator checks both at the first real run with `--price-only`:
  stop if the call is refused, and never send the key to any other host. Requests time out after 60 seconds and are
  tried up to 3 times on a network error, a 429 or a 5xx; a 4xx other than 429 stops at once. A cost answer that is not
  a number stops the run before any download. An error prints Databento's whole `detail.message` and
  `payload.available_end` (up to 1,000 characters), and for a network error the error's `cause` code and message, all
  with the key removed.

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
- Downloads use Node's `https` module, not the built-in `fetch`, whose body timeout of 300 seconds between chunks
  ended a 58 MB download with `terminated` while the server was still preparing the next file. Now only the script's
  own `DOWNLOAD_TIMEOUT_MS` applies: 30 minutes in total per attempt, not an idle limit, so three attempts can take
  90 minutes. The request still goes to `hist.databento.com` only, with the same Basic-auth header, and the script
  refuses any other host. A body that fails is retried up to 3 times in total, and the error shows its cause. **A retried request may be billed again**; every attempt counts in the ledger.
- Without `--resume` the script refuses to start a download when `<out>` or `<out>.raw` is not empty.
- **The download failed or was cut** (no `<out>.raw/fetch.json`): run the same command again with `--resume`. It keeps
  each raw file that exists under its real name (the `.part` rename means it arrived whole), deletes leftover `.part`
  files, prices and downloads only the missing requests, and prints which files were kept and the cost of what is left.
  `--resume --price-only` prints only that remaining cost and changes nothing on disk. When every file exists it writes
  `<out>.raw/fetch.json`, with each file's `cost_usd` and `source` (`this-run` or `earlier-run`; a kept file's cost is
  its ledger entry, or `null` when the ledger has none), and then converts.
- Deleting `<out>.raw` deletes its ledger too, so the cap forgets what was spent, and the next run downloads and
  bills everything again. Do not do it to start over.

- **The conversion failed after the downloads finished** (`<out>.raw/fetch.json` exists; for example a `FORMAT` error
  on real data): keep `<out>.raw`. Delete only `<out>` and any `<out>.tmp-*` folder, then rebuild with no request and
  no key, giving the same `--from`, `--to` and `--roots`:

  ```bash
  node scripts/data/fetch-databento-futures.js --convert-only --from 2018-12-01 --to 2025-12-01 --roots ES,NQ,GC
  ```

  It refuses when a planned raw file is missing or `<out>` is not empty, and the manifest then carries
  `fetch.converted_only: true` beside the original fetch time and cost. Deleting `<out>.raw` is the only action that
  makes a rerun bill again.
- The quote and the download use the same dataset, symbols, schema, `stype_in` and dates; the download only adds the
  output format (CSV, integer prices and timestamps). The quote doc says CSV and JSON are billed at the smaller binary
  size ([docs/research/cme-futures-data-quote.md](research/cme-futures-data-quote.md), section 3); a failed or retried
  request may still be billed, which is why the ledger counts them. The ceiling is a cap on the quotes, not a promise
  about the bill.

## Spend ledger

`<out>.raw/spend.json` records every request that was sent, as `{ "entries": [...] }`. An entry has `key`
(`<root>/<file name>`), `root`, `schema`, `start`, `end`, `cost_usd` (the `get_cost` quote), `at` and `status`:

- `pending`: written before the request goes out. Counted. A `pending` entry that is left behind means a run was
  killed while the request was in flight (a kill, a power loss, the 30-minute run limit). It stays counted, because
  the request may have been billed; `--resume` buys that file again and the ledger then holds both entries.
- `finished`: the whole body arrived. Counted.
- `failed`: a body was cut, a 5xx came back or nothing came back. Counted, because Databento may have billed it.
  This is deliberately cautious: repeated connection failures that were never billed still use up the cap.
- `refused`: a 4xx answer before any body, such as the 422 above. Not counted.

`--max-cost-usd` is the cap on the counted total across all runs: a run stops before any download when the counted
total plus the quotes still to buy is over it, and before each retry when one more attempt would pass it. The counted
total is printed at the start and at the end. The file is written when an entry is added and again when it is
settled. A kill loses only the outcome of the request in flight, which stays `pending` and counted. Run one fetch
at a time per `<out>`: there is no lock, and two runs at once can overwrite each other's entries.

To seed the ledger with the first two real requests (made before the ledger existed), create the folder and the file
by hand, then run with `--resume`:

```json
{ "entries": [
  { "key": "ES/definition-2018-12-01-2026-12-07.csv", "root": "ES", "schema": "definition", "cost_usd": 0.1012,
    "at": "2026-12-08T00:00:00Z", "status": "finished" },
  { "key": "ES/statistics-2018-12-01-2026-12-07.csv", "root": "ES", "schema": "statistics", "cost_usd": 0.2846,
    "at": "2026-12-08T00:00:00Z", "status": "failed" }
] }
```

Use the file names and dates of your own plan (`--price-only` prints them). `finished` for the definition file also
tells `--resume` the cost of that kept file; the file itself must still exist under `<out>.raw/ES/`. The `failed`
statistics entry counts toward the cap, so the cap is the total across both runs ($0.3858 counted here). Lowering a
`cost_usd` or deleting an entry by hand weakens the cap; edit the ledger only to seed or to remove a `pending`
entry you know was never sent.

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
