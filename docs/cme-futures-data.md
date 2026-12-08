# CME futures data: price, fetch, convert, verify (issue #423)

Code for getting ES, NQ and GC history from Databento dataset GLBX.MDP3 into the repo's 1-minute CSV format. It is
built and tested on small synthetic fixtures only. CI and the unit tests never make a request and never see a key;
the real fetch is run by the owner's coordinator. What to buy and why is in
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
  90 minutes. Requests go to `hist.databento.com` with the Basic-auth header. The only other host the script will
  send it to is `api.databento.com`, and only for a batch file URL under `/v0/batch/download/` over https (see
  "Batch jobs"); any other host, scheme or path is refused before the request. A body that fails is retried up to 3
  times in total, and the error shows its cause. **A retried request may be billed again**; every attempt counts in
  the ledger.
- Without `--resume` the script refuses to start a download when `<out>` or `<out>.raw` is not empty.
- **The download failed or was cut** (no `<out>.raw/fetch.json`): run the same command again with `--resume`, except
  for an `ohlcv-1m` batch request whose ledger entry is `pending` with no id in `<out>.raw/jobs.json` (a kill, a submit
  that timed out, or a 5xx). There, first look the job up in the Databento portal and add its id to `jobs.json`
  (see "Batch jobs", step 1); otherwise `--resume` submits and bills a second job. When `--resume` is safe, it keeps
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
  the request may have been billed; `--resume` buys that file again and the ledger then holds both entries. For an
  `ohlcv-1m` batch request, do not run `--resume` first: a `pending` entry with no id in `<out>.raw/jobs.json` can mean
  the job exists and is billed, and `--resume` would submit and bill a second one. The same holds after a submit that
  timed out or got a 5xx. Look the job up in the Databento portal and add its id to `jobs.json` (see "Batch jobs",
  step 1) before resuming.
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

## Batch jobs for ohlcv-1m

`ohlcv-1m`, the large pull, goes through a Databento batch job by default. `definition` and `statistics` are one small
file each and keep streaming with `timeseries.get_range`; `--no-batch` streams `ohlcv-1m` too. Why: Databento bills a
batch request once and lets its files be downloaded again for 30 days at no charge
(<https://databento.com/docs/faqs/usage-pricing-and-data-credits>; the page does not say whether the charge falls at
submit or at completion, so the script counts it at submit, the cautious choice).

Per `ohlcv-1m` request the script does this, and each step is safe to run again:

1. **Submit** (`batch.submit_job`), once. It asks for `encoding=csv`, `compression=none`, `split_duration=none`,
   `delivery=download`, the same dataset, symbols, schema, `stype_in` and dates as the quote, and no pretty values.
   It is not retried: a second submit could create and bill a second job. Before the call the ledger gets a `pending` entry
   with the quote; after the id arrives the script writes it to `<out>.raw/jobs.json`, and only then settles the entry
   as `finished`. A kill between the answer and that write leaves a `pending` entry and no id: look the job up in the
   Databento portal, add `{ "jobs": { "<root>/<file name>": { "id": "...", "cost_usd": <quote> } } }` to `jobs.json`,
   and run with `--resume`. A refused submit (4xx) is not counted; any other failure is.
2. **Poll** (`batch.list_jobs`), bounded: up to 100 polls, 15 seconds apart (about 25 minutes), printing
   `batch job <id>: <state> (poll n of 100)`. States are `queued`, `processing`, `done` and `expired`. Past the bound it
   stops and says to run `--resume`, which polls the saved job and never submits again. An `expired` job (files are kept
   for 30 days) needs its entry removed from `jobs.json`; the next run submits a new job and is billed again, so the
   cap needs room for the second charge as well as the first, which stays in the ledger. Jobs run one after another,
   each up to about 25 minutes, so a full pull is many such waits: run it in a session with no 30-minute kill, and
   expect to `--resume` after any stop.
3. **List files** (`batch.list_files`) and take the one file whose name ends `.<schema>.csv`, here `.ohlcv-1m.csv`.
   Any other count, none or two or more, stops the run before a download. The other files in the list are ignored and
   not saved by a fetch (a later `--symbology-only` saves `<prefix>.symbology.json`, see "Symbology cross-check" below). What the real list holds is under "What the
   first real run showed" below.
4. **Download** the data file from the URL the list gives, to `<file>.part`, check its size against the list (a
   missing size is an error, and a body longer than the size is cut off) and, when the list gives `sha256:<hex>`, its
   hash (a mismatch is retried, then refused), then rename. A bad download is retried up to 3 times at no charge. The URL must
   be `https` on a Databento host under `/v0/batch/download/`; anything else is refused before any request, so the key
   is never sent elsewhere.

`--resume` never submits a job twice: a request whose job is in `jobs.json` is not priced, not counted again and not
submitted; it is polled and downloaded again.

Taken from the Python reference pages, which do not show the HTTP form:
<https://databento.com/docs/api-reference-historical/batch/batch-submit-job> (parameters `encoding`, `compression`,
`split_duration` with `none`, `delivery` with `download`; response `id` and `state`),
<https://databento.com/docs/api-reference-historical/batch/batch-list-jobs> (`states`; response `id`, `state`),
<https://databento.com/docs/api-reference-historical/batch/batch-list-files> (response `filename`, `size`, `hash` as
`sha256:<hex>`, `urls.https`) and
<https://databento.com/docs/api-reference-historical/batch/batch-download> (files saved under the job id).
**What the first real run showed (2026-12-08).** A finished `ohlcv-1m` job (CSV, `compression=none`,
`split_duration=none`) listed six files in `batch.list_files`, not one `.csv` plus support files: `manifest.json`,
`condition.json`, `metadata.json`, `<prefix>.ohlcv-1m.csv` (the data), `<prefix>.symbology.json` and
`<prefix>.symbology.csv`, where `<prefix>` is like `glbx-mdp3-20181201-20181231` (dataset, start, end). Each entry has
`filename`, `size`, `hash` (`sha256:` and 64 hex digits) and `urls` with `https` and `ftp`. The `https` URL has the
shape `https://api.databento.com/v0/batch/download/<account segment>/<job id>/<filename>`. A rule of "the one `.csv`"
counted `symbology.csv` as well and stopped with "lists 2 CSV files, expected 1"; the script now selects by the
`.<schema>.csv` ending. In that run the data file's own listed size and hash were the ones to match.

**Verify at the first real run** (the pages do not confirm them): the REST paths `batch.submit_job` (POST, form body),
`batch.list_jobs` and `batch.list_files` (GET; `job_id` as a query field) under the same base URL and Basic-auth scheme
as the other calls; that `states` takes the comma list the script sends; that a job with `split_duration=none` has one
data file (confirmed 2026-12-08, see above); that the download host is `hist.databento.com` or
`api.databento.com` (the docs example and the first real run show `api.databento.com`); that the download takes the same Basic-auth header; and that the batch CSV has the same columns
as the `get_range` CSV (the converter refuses it loudly if not); and that `batch.list_jobs` returns an old saved
job without a `since` filter or paging (a job missing from the list stops the run). A wrong guess fails closed with a named error, and
the first real batch run should be one small `ohlcv-1m` year with `--price-only` first and a low `--max-cost-usd`.

## Symbology cross-check (#484)

The id to symbol mapping of the definitions (#483) gets a second source: each `ohlcv-1m` batch job also lists a
`<prefix>.symbology.json`, Databento's own mapping from instrument id to raw symbol by date. The first fetch did not
save it. `--symbology-only` downloads it again from the saved jobs, and the converter compares it with the definitions.

```
node scripts/data/fetch-databento-futures.js --symbology-only --from <date> --to <date> --roots <list> [--out <dir>]
node scripts/data/fetch-databento-futures.js --convert-only   --from <date> --to <date> --roots <list> [--out <dir>]
```

Give the same `--from`, `--to`, `--roots` and `--out` as the fetch. `--symbology-only` needs `DATABENTO_API_KEY`
exported (to list and download the job's files) but not `--max-cost-usd`, and it cannot be combined with `--price-only`,
`--convert-only`, `--resume` or `--no-batch`. `--convert-only` needs no key, but `<out>` must be empty or missing, as
under "Failure and rerun": after an earlier conversion, move or delete `<out>` (and any `<out>.tmp-*` beside it) first.

- **No new spend.** It never submits a job, never prices anything and never opens the spend ledger. Each file comes from
  the job id saved in `<out>.raw/jobs.json`; a finished job's files can be downloaded again for 30 days at no charge
  (<https://databento.com/docs/faqs/usage-pricing-and-data-credits>, the page cited under "Batch jobs"). A re-download
  adds nothing to the ledger. A missing `jobs.json`, a request with no saved job, a job that is not in the list, not
  done or expired, and a listing without exactly one `.symbology.json` stop it with a message, before any download.
  Nothing is submitted or billed in any of those cases (an expired job would need a new, billed job: not done here).
- **Checked on download.** Size and sha256 come from the listing and are checked before the rename; a listing with no
  sha256 is refused. A file already saved is kept. The symbology file must share its `<prefix>` with the data file.
- **The check.** `--convert-only` (and the conversion at the end of a fetch) reads every `<name>.symbology.json` next to
  its `ohlcv-1m` data file. For every bar kept as an outright, the symbology's raw symbol for that instrument id on the
  bar's UTC day must equal the definitions' raw symbol. A different symbol, or a day with no mapping, refuses the
  conversion with `instrument id <id> on <date>: definitions say <symbol>, symbology says <symbol>`. A bar the
  definitions drop (unknown id, not an outright) is also refused when the symbology says its id is an outright of a
  wanted root that day, because the bar would be lost. The check is independent of the definitions: it uses only the
  symbology file. With some symbology files present and others missing, it refuses rather than check half the data. With
  none, it converts as before and the manifest says `not-run`.
- **Scope.** `definition` and `statistics` were streamed, not batched, so they have no symbology. The check covers the
  `ohlcv-1m` bars only. Settlements are not cross-checked.
- **Manifest.** `symbology_cross_check` in the top-level manifest: `status` (`passed` or `not-run`),
  `outright_bars_checked`, `outside_life_bars_the_symbology_calls_outright` (bars the definitions drop as outside the
  outright's life on a day the symbology calls the id an outright: counted, not refused, so a wrong expiration shows up
  as a number), and `files`, the sha256 of each symbology file by `<root>/<file name>`.
- **What a parent job returns (the real files, 2026-12-08, top-level fields only).** The 27 real files, from jobs
  requested with `stype_in` `parent` and `stype_out` `instrument_id`, all hold `status` 1, `message` "Partially
  resolved" and an empty `not_found`. `partial` lists the symbols that resolve for only part of the job's window (a
  contract listed during the window, or a calendar spread): from a handful per file for ES and NQ to over a thousand
  for GC. `result` is keyed by raw symbol (not by the parent symbol), each value a list of `{ d0, d1, s }` with `s` the
  instrument id, for example (synthetic values) `"ESH0": [{"d0": "2019-01-01", "d1": "2019-02-01", "s": "1111"}]`.
- **Fails closed on its format.** The parser reads the `symbology.resolve` shape the docs give (the page "Symbology" in
  Databento's standards and conventions, section "Batch support files", and the `symbology.resolve` reference):
  `result` of `{ d0, d1, s }` entries. It accepts two shapes of file and refuses everything else:
  - `status` 0 with `message` "OK" and empty `partial` and `not_found`;
  - `status` 1 with `message` "Partially resolved", an empty `not_found`, and a `partial` list in which every symbol
    also has an entry in `result`.

  Any other status, a message that does not match its status, a non-empty `not_found`, a `partial` symbol missing
  from `result` and a non-empty `partial` on a status 0 file are refused. It accepts `stype_out` of `instrument_id`
  (keys are raw symbols) or `raw_symbol` (keys are ids) and refuses anything else, a parent-symbol key such as
  `ES.FUT`, a bad date, or two raw symbols for one id on one day. `symbology.csv` is never read: its columns are not
  documented. The manifest's `symbology_cross_check.file_status` records, per file, the `status`, the `partial` count
  and the `not_found` count (always 0, since a non-empty list is refused).

**If the cross-check refuses a file, or you must convert without it.** Move every `<out>.raw/<root>/*.symbology.json`
to a folder outside `<out>.raw` (moving only some of them is refused), delete `<out>` and any `<out>.tmp-*`, and run
`--convert-only` again. The manifest then shows `symbology_cross_check.status: not-run`. Skipping the check is allowed
but leaves the id mapping with one source; say so in whatever uses the dataset. To download a file again, delete it and
run `--symbology-only` again (a file already saved is kept, not re-checked against the listing; a `.part` file left by a
kill is overwritten).

**Rollback.** The change adds no ledger or `jobs.json` entry and bills nothing. To undo it for a dataset, do the steps
above (the dataset is rebuilt without the check, with the same bars). To undo it in the code, revert the PR.

**Still to verify at the first real run** (the docs do not confirm it): that the file's `d1` is exclusive (the docs
sample chains one entry's `d1` to the next `d0`, and the parser reads `[d0, d1)`). The real files answered the other
question on 2026-12-08: a parent job's keys are raw symbols. A wrong guess fails with a named error, never a silent
pass.

## 3. Output format

```
<out>/manifest.json            sha256, bytes and rows of every file below, plus a summary
<out>/definitions.csv          symbol,instrument_id,root,expiration_ms,tick_size,point_value,unit_of_measure,currency,raw_symbol
<out>/settlements.csv          symbol,instrument_id,session_date,settlement_price,stat_flags
<out>/<ROOT>/<CONTRACT>/bars.csv         time_ms,open,high,low,close,volume
<out>/<ROOT>/<CONTRACT>/manifest.json    the per-file manifest `loadBars` reads (resolution "1", sha256, rows, from_ms,
                                         to_ms, plus raw_symbol and instrument_id)
```

- **Contract names (issue #475).** `<CONTRACT>`, and the `symbol` column in `definitions.csv` and `settlements.csv`, is
  a unique name: the root, the month code and the four-digit expiration year, such as `ESZ2018`. CME reuses a raw
  symbol once it is a decade old (`ESZ8` is the December 2018 and the December 2028 contract), and a definition fetch
  from 2018 can hold both, so the exchange's `raw_symbol` (kept in the `raw_symbol` column and in each contract's
  manifest) is not a key. A contract is identified by its `instrument_id` during its life (see "Reused instrument
  ids" below), and each bar goes to the contract that held its bar's `instrument_id` at the bar's time. Names from
  before this change (`ESZ5`) are gone: rebuild an old dataset with `--convert-only`
  (see "Failure and rerun"), which needs no download. `futuresrun.js`, `cmecontinuous.js` and `cmerolls.js` read the
  name through `parseSymbol`, which accepts a one-, two- or four-digit year.
- The converter refuses a definition set when a raw symbol does not agree with its root, month code and expiration
  year, or when two instrument ids get the same name (one raw symbol and one expiration year, a real ambiguity). The
  message names both ids, their raw symbols and expirations.
- **A moved expiration (issue #478).** CME can move one contract's expiration (GC November 2021, `GCX1`, went from
  18:30 to 17:30 UTC on 2021-11-26, the early close after Thanksgiving). When one `instrument_id` has definition
  records with different expirations, the record with the latest `ts_recv` wins, whatever the file order. Each change
  is printed during conversion (`expiration change: ...`) and listed in the top-level manifest under
  `expiration_changes`: `instrument_id`, `contract`, `old_expiration`, `new_expiration` and `changed_at` (the `ts_recv`
  of the first record with the new expiration). The converter still refuses expirations it cannot order (no `ts_recv`
  column, a shared `ts_recv`, or a flip back to an earlier value) and any change of tick size, unit of measure
  quantity, unit or currency inside one version (below): those would mean the data is not what the code assumes.
- **Reused instrument ids (issue #483).** CME gives an `instrument_id` to a new instrument once the old one has
  expired. In the GC definitions, 423 ids stood for more than one instrument over time, 10 of them an outright at some
  point: id 12709 was the outright `GCN1` until it expired on 2021-07-28 and the spread `GCM2-GSPU114` from
  2021-08-26. So an id names one instrument only during that instrument's life. The converter models this as one
  timeline of versions per id:
  - A version is one identity: `raw_symbol`, `instrument_class` and `asset`. It starts at the first `ts_recv` of its
    records. Records may come in any file order. Inside a version, the moved-expiration rule above holds and every
    other field must stay the same.
  - The version active at a time is the latest one whose start is at or before that time. Before an id's first
    record, the first version is active.
  - Refused: an identity that comes back after another one, two identities at one `ts_recv` (their `ts_recv` ranges
    overlap), and two identities without a `ts_recv` column. In each case the active version is not defined.
  - Each `ohlcv-1m` bar goes to the version active at its `ts_event`. It is kept only when that version is an outright
    of a wanted root and the bar's minute overlaps the outright's life: from its `activation` (when the definition
    file has that column; the latest value among the version's records, the cautious bound) to its expiration.
    Otherwise the bar is dropped and counted in `summary.dropped_bar_rows`, and by reason in
    `summary.dropped_bar_rows_by_reason`: `unknown_instrument` (no definition), `not_outright` (a spread or another
    class or root) or `outside_life`.
  - Bars before an id's first record. The fetch starts on 2018-12-01, so a contract listed earlier first appears in
    the first daily definition snapshot, after it began trading. Such bars go to the first version, and only when it
    is an outright whose life covers them: before its expiration, and after its `activation` when the file gives one.
    Without `activation` there is no lower bound for the first version. That is safe for attribution, because no
    earlier version exists to take the bar. A later version needs no such rule: before its start the id belongs to
    the version before it.
  - Settlements go to the version active at the session (`ts_ref`) and are kept only when the session day overlaps the
    outright's life. When the statistics file has a `ts_event` column, the version active when the record was sent
    must be the same one, or the record is dropped as `other_version`: it was sent after the id passed to another
    instrument. Drops are counted by reason in `summary.settlements_dropped`.
  - The top-level manifest has `reused_instrument_ids`: `count` (ids with two or more versions) and `ever_outright`,
    every reused id that was an outright in some version, with each version's `raw_symbol`, `instrument_class`,
    `asset`, `start` and `contract` (null for a version that is not a kept outright). The conversion log prints one
    line per root with the two counts when any id is reused.
  - `definitions.csv` has one row per outright version, so one `instrument_id` can appear on two rows with two
    contract names. Two outright versions that would get one contract name are refused.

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
