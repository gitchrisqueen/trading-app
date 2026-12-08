# CME calendar and contract specifications, checked against the research-window data (issue #435)

Part of #424. Question: are the holiday and early-close table (`src/backtest/cmecalendar.js`) and the ES, NQ and GC
specification values (`src/backtest/cmecontracts.js`, `UNIT_OF_MEASURE` in `src/backtest/cmecontinuous.js`) right?
They were rule-derived and `verified: false`, because CME's pages answered HTTP 403 and timed out on 2026-12-08.

## What was read, and what was not

- Dataset: Databento GLBX.MDP3 `ohlcv-1m` and `definition`, converted to the repo's format (196 contracts), fetched
  to 2026-12-07. Top-level manifest sha256 `1b7d82c7d336375a4812c548763e0fd135b047724d9f934b1178327b8f3730e3`. Run on
  **2026-12-08**.
- Bars: only through `loadFuturesBars` (the read guard), only for times before 2025-12-01 00:00 UTC, with no approval
  id, so nothing past the boundary was read and the access log took no line. The script keeps the start time of each
  bar and discards the rest; it never holds a price in a result.
- Definitions: only rows of contracts that expired before 2025-12-01 (ES 28, NQ 28, GC 84), and only tick size, point
  value, unit and currency.
- Nothing else. No strategy statistic, return, price level, range, volatility, volume, zone or setup count was
  computed or printed, and none is in this repo. The script's output is dates, clock times, names and counts.
- Window: trade dates 2018-12-03 to 2025-11-28 (the last whole trade date before the boundary).

Rerun, from a checkout with the converted dataset under `data/` (built by [cme-futures-data.md](../cme-futures-data.md);
the data is not in the repo):

```bash
node scripts/data/check-cme-calendar.js --data data/cme
```

The script prints per root: trade dates expected and found, the five mismatch lists, the abbreviated and short
sessions with the clock time of the last bar's end (US Central), and the specification check. A clean run has every
mismatch list empty. A session counts as short when its last bar ends more than 30 minutes before the 16:00 CT
close (`toleranceMinutes`), so a halt less than 30 minutes early would not show. Unit tests use invented fixtures: `__tests__/backtest.cmecalendarcheck.unit.test.js`.

## Result before the correction (table and units as merged before this change)

| Root | Trade dates found | Table holidays with bars | Early closes the table listed but the data ran full | Short sessions not in the table | Specification mismatches |
|---|---|---|---|---|---|
| ES | 1807 | 48 | 0 | 2 (2018-12-05, 2025-01-09, last bar 08:30 CT) | 0 |
| NQ | 1807 | 48 | 0 | 2 (same dates) | 0 |
| GC | 1805 | 46 | 4 (3 July 2019, 2023, 2024, 2025: full 16:00 CT sessions) | 1 (2020-06-30, last bar 09:11 CT) | 84 of 84 rows: unit `TRYOZ`, code expected `OZT` |

No weekday was missing without a table entry for any root. Three consequences:

1. `assertReconciled` throws on a short session that is not in the table, and the futures pre-registration (section on
   holidays) requires it to pass on the research window. It would have refused ES and NQ runs at 2018-12-05 and
   2025-01-09, and GC runs at 2020-06-30.
2. `definitionToContract` refuses a row unless its unit is the one in `UNIT_OF_MEASURE`. Gold rows say `TRYOZ`, not
   `OZT`, so every gold contract would have been refused.
3. The table's `holiday` kind said "closed or abbreviated: to verify". The data answers it (below).

## What the data shows

**Holidays are mostly abbreviated sessions, not closed days.** Every ES, NQ and GC holiday in the table has bars except
New Year's Day, Christmas Day and Good Friday. The session of the holiday's trade date opens at 17:00 CT the evening
before and ends at the time below.

| Day | ES and NQ, last bar ends (CT) | GC, last bar ends (CT) |
|---|---|---|
| Martin Luther King Jr., Presidents, Memorial, Labor, Independence Day, Thanksgiving Day | 12:00 | 12:00 up to and including 2021-11-25; 13:30 from 2022-01-17 to 2025-11-27, except Independence Day 2025 (12:00) |
| Juneteenth (observed 2022 to 2025) | 12:00 | 13:30 |
| Good Friday | closed, except 2021-04-02 and 2023-04-07 (08:15) | closed in every year |
| New Year's Day, Christmas Day | closed | closed |
| Day after Thanksgiving | 12:15 | 12:45 (2019 to 2023), 13:45 (2024-11-29 and 2025-11-28) |
| Christmas Eve (2018, 2019, 2020, 2024) | 12:15 | 12:45 |
| 3 July when 4 July is a Tuesday to Friday (2019, 2023, 2024, 2025) | 12:15 | full session, 16:00 |
| 2018-12-05 and 2025-01-09 | 08:30 | full session |
| 2020-06-30 | full session | 09:11 |

A 1-minute bar prints only when a trade happened, so "last bar ends" can be a minute or two before the real halt. The
same time repeats in every year, which is why the table reads as the halt time. The Good Friday jobs-report dates are
the two Fridays the US jobs report fell on Good Friday.

**Specifications.** In all 28 ES, 28 NQ and 84 GC rows: ES tick size 0.25, point value 50, unit `IPNT`, USD; NQ tick
size 0.25, point value 20, unit `IPNT`, USD; GC tick size 0.1, point value 100, unit `TRYOZ`, USD. Tick value
(tick size times point value) is USD 12.50, 5.00 and 10.00. These equal the values in `cmecontracts.js`.

## Public sources

The data is CME's own feed redistributed by Databento, so it is the primary evidence for session behaviour. Public
pages that agree. The two CME notices were found through a web search on 2026-12-08 and their text was read as search
excerpts only: a direct fetch of cmegroup.com timed out from the machine that ran this check, so open them before
relying on them:

- 2018-12-05: CME Special Executive Report S-8289 (equity products, abbreviated session closing 8:30 a.m. CT,
  reopening 5:00 p.m. CT for trade date 6 December), <https://www.cmegroup.com/notices/ser/2018/12/SER-8289.html>.
- 2025-01-09: CME Special Executive Report S-9499R (same hours),
  <https://www.cmegroup.com/content/dam/cmegroup/notices/ser/2025/01/ser-9499r.pdf>.
- Specification and unit codes: Databento's worked example for its definition schema shows `ESU6 IPNT 50.0 ... 12.500`
  and `GCZ6 TRYOZ 100.0 ... 10.000` (tick value, unit, size),
  <https://databento.com/docs/examples/instrument-definitions/contract-notional>.
- Broker notices for the day after Thanksgiving 2024 give 12:15 CT for equity index and 13:45 CT for metals in one
  source and 12:45 in another, so they cannot settle the GC time; the data gives both (12:45 to 2023, 13:45 from
  2024).

The flat-fold daily points (`futuresdaily.js`) now count an abbreviated holiday as a trade date, as the bars do, and
skip only days closed on every root; they used to skip every holiday of the table.

Not found: a CME page or notice for the other holidays that could be read here (CME's calendar page did not answer),
and any notice for the gold halt on 2020-06-30.

## What changed

- `cmecalendar.js`: each entry carries `roots` (the roots it applies to) and, for holidays, `open` (the roots that trade
  an abbreviated session; the others are closed). Added the two days of mourning and the gold halt of 2020-06-30. 3 July
  applies to ES and NQ only. `expectedDayTable(from, to, root)` keeps the entries of one root, and `futuresrun.js`
  passes the root. `verified: true` for an entry whose date is in the window above and whose behaviour the data shows
  for every root it names; false outside the window, and false for 2020-06-30, whose cause no CME notice explains.
  The early-close clock times above are findings in this document. Issue #456 later put them in the table as
  `closes` (a CT minute per root), so setup detection reads them there.
- `cmecontracts.js`: `PRODUCTS[root].verified` is true for tick size, tick value and point value. New
  `rollAnchorVerified: false`: the roll anchors (last trading day, gold first notice day) were not checked here.
- `cmecontinuous.js`: `UNIT_OF_MEASURE.GC` is `TRYOZ`.
- New `src/backtest/cmecalendarcheck.js` (pure checks) and `scripts/data/check-cme-calendar.js` (the command).

After the correction every mismatch list is empty for ES, NQ and GC (rerun the same day, same manifest sha256), so
both refusal conditions of `assertReconciled` (a weekday with no bars and no entry, an unlisted short session) are
empty over the research window. The fee table (#436) is not part of this check and stays `verified: false`.

## For the freeze PR

No value the futures pre-registration fixes changes: tick sizes, point values and the USD tick values behind its cost
table (2 ticks is USD 25.00 for ES, 10.00 for NQ and 20.00 for GC) match the definitions, and the holiday rule it
cites (`assertReconciled` passes on the research window) now holds. Two things the freeze text may want to mention:
holiday sessions are abbreviated, not closed, so a trade date's daily bar on a holiday is shorter than 23 hours
(`buildSessionBars` takes the close from `earlyCloses`, which the caller supplies; setup detection takes it from
the table, issue #456), and the gold unit
code was corrected from `OZT` to `TRYOZ`.

## Left open

- 2020-06-30: gold stopped trading at 09:11 CT, and the next trade date's first bar was at 19:00 CT, not 17:00 CT. No
  CME notice was found, so the table entry stays unverified.
- Roll anchors (ES and NQ last trading day, gold first notice day) are rule-derived; the definitions carry an
  expiration but no first notice day.
- Early-close clock times were not in the code when this was written. Issue #456 added them to the table as `closes`
  and `buildSetups` reads them from a reconciled calendar. They are the last bar's end in the data, so a halt a minute
  or two later than the last trade would read a minute or two early; re-run the script after any change.
