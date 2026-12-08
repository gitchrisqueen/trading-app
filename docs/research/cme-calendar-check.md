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
  `rollAnchorVerified: false` when this check was first written; #499 (below) sets it true for ES and NQ.
- `cmecontinuous.js`: `UNIT_OF_MEASURE.GC` is `TRYOZ`.
- New `src/backtest/cmecalendarcheck.js` (pure checks) and `scripts/data/check-cme-calendar.js` (the command).

After the correction every mismatch list is empty for ES, NQ and GC (rerun the same day, same manifest sha256), so
both refusal conditions of `assertReconciled` (a weekday with no bars and no entry, an unlisted short session) are
empty over the research window. The fee table (#436) is not part of this check and stays `verified: false`.

## Roll anchors (issue #499)

Run on **2026-12-08** on the same dataset (manifest sha256
`1b7d82c7d336375a4812c548763e0fd135b047724d9f934b1178327b8f3730e3`). Same limits as above: bars only through
`loadFuturesBars`, only before 2025-12-01 00:00 UTC, no approval id; only definition rows of contracts that expired
before that time; the script keeps the expiration instant of a definition and, per contract, the trade date of its
last bar, and prints dates, names and counts only. The same command prints this section after the calendar and
specification check.

**ES and NQ, last trading day.** The rule: the third Friday of the contract month, or the business day before it when
that Friday is a day the root is closed all day. All 28 ES and all 28 NQ definitions expired on that date, at 08:30 CT
(0 mismatches). For each of the 56 contracts the trade date of its last bar is the expiration date (0 early, 0 late).
`PRODUCTS.ES` and `PRODUCTS.NQ` now have `rollAnchorVerified: true`.

**GC, last trading day.** The rule: the third-last business day of the delivery month. All 84 gold definitions (35 in
the held cycle G, J, M, Q, Z) match it (0 mismatches), using the code's holiday table for the business days. The last
bar of 46 contracts is on that date; of 38, it is earlier (by one weekday for 35, two for 2, eight for 1); none is
later and none has no bars. The one eight-weekday case is GCK2019 (last bar 2019-05-17, expiration 2019-05-29), a month
outside the held cycle. A 1-minute bar prints only when a trade happened, so a thin month can stop printing before its
last day; this does not move an anchor, because the first notice day, which the run counts from, is earlier.

**GC, first notice day.** No definition field carries it, so the data cannot confirm it. What was checked:

- `firstNoticeDate` of `futuresrun.js`, applied to every held-cycle contract's expiration, equals the last business day
  of the month before the delivery month computed straight from the contract month (0 mismatches over 84 contracts),
  and is earlier than the last trading day for all of them. The per-contract dates are printed by the command.
- Secondary source (not CME): <https://futuresclock.com/en/contracts/comex-gc/expiry-calendar/>, read 2026-12-08. It
  states the same two rules and lists, for GCQ6, GCV6, GCZ6, GCG7, GCJ7, GCM7, GCQ7 and GCV7, first notice days
  2026-07-31, 2026-09-30, 2026-11-30, 2027-01-29, 2027-03-31, 2027-05-28, 2027-07-30 and 2027-09-30 and last trading
  days 2026-08-27, 2026-10-28, 2026-12-29, 2027-02-24, 2027-04-28, 2027-06-28, 2027-08-27 and 2027-10-27. The code's
  rule gives the same dates for all 16 (a unit test pins them). That page marks only one of them (GCV6) as an official
  date checked; the rest are "rule calculated", so it supports the rule but is not independent proof of the dates.
  A second search result (a broker page) and a CME calendar page quote the same rule and GCZ26 dates (first notice
  2026-11-30, last trade 2026-12-29); the CME page timed out on a direct fetch, so it was seen only as a search
  excerpt. Barchart lists GCZ25 first notice as 2025-11-28, which equals the code's date.
- The dates the code derives for the research window (2018-11-30 to 2025-07-31) were not matched to any dated public
  listing: none could be read.

`PRODUCTS.GC.rollAnchorVerified` stays **false**: the anchor is a date no primary source was read for. Nothing found
moves a roll date: no mismatch between the code and any rule or data date was found for any root.

**For the freeze PR.** ES and NQ roll counts from the data's own expiration, which the third-Friday rule and the last
bar dates confirm. Gold counts from a derived first notice day; the freeze text should say it is the rule's date,
secondary-sourced, and that a CME calendar page read later may replace it.

## Days of mourning and the gold halt (issue #497)

The data shows all three short sessions (table above): ES and NQ end at 08:30 CT on 2018-12-05 and 2025-01-09, and gold
ends at 09:11 CT on 2020-06-30. The two notices are cited as **secondary**: CME's pages did not answer a direct fetch
from the build host, so what follows was read through web search on 2026-12-08, as excerpts and press and broker
summaries of the notices:

- 2018-12-05: CME Special Executive Report S-8289, dated 2018-12-03 (<https://www.cmegroup.com/notices/ser/2018/12/SER-8289.html>).
  The search excerpt names the 2018-12-05 day of mourning; the 08:30 CT close of equity products and the reopening for
  trade date 6 December come from CME's press release of 2018-12-02 as quoted in the search result, and agree with the
  data.
- 2025-01-09: CME S-9499R, dated 2025-01-07, replacing S-9499 of 2024-12-30
  (<https://www.cmegroup.com/content/dam/cmegroup/notices/ser/2025/01/ser-9499r.pdf>). The search excerpt says equity
  products closed after overnight trading at 08:30 CT and reopened at 17:00 CT for the 2025-01-10 trade date, and
  that metals traded a normal day. This matches the data for ES and NQ (08:30) and for gold (a full session).
- 2020-06-30 (gold halt): no CME notice found, so that table entry stays `verified: false`.

No question to the owner is open for the two notices; the data and these secondary sources agree.

## Missing RTH minutes and `maxMissingMinutes` (issue #513)

Run on **2026-12-08** on the final converted dataset (top-level manifest sha256
`0d1d18c9659897927c177f6603991b3c088004b10e029ac8981f4166a164ec98`; the sections above were run on an earlier conversion,
sha256 `1b7d82c7...`). Command, from a checkout with the dataset under `data/`:

```bash
node scripts/data/check-cme-calendar.js --data data/cme --missing-minutes
```

**What was read.** The bar times of the series a run sees (the held contracts of each root, `loadSeries`, which reads
through `loadFuturesBars`), only before 2025-12-01 00:00 UTC, with no approval id, from 2018-12-01 for the warm-up.
Only the start time of each bar is kept. The counts cover trade dates 2019-05-01 to 2025-11-28. No price, return,
volume, range, zone or setup count was computed or printed, and `data/cme.raw` was not read.

**The rule** (coordinator ruling 2026-12-08, fixed before the counts were read). `maxMissingMinutes` is the smallest
whole number of minutes that keeps at least 95% of the full-calendar days, where a full-calendar day is a weekday the
reconciled calendar says is open and not abbreviated (session close 16:00 CT). A day is kept at `m` when its RTH has at
most `m` minutes with no bar. If that needs more than 15 minutes for any root, nothing is merged and the question
goes back to the coordinator. Separately, whatever the value, a day gives no gap setup unless the prior day has the bar
of its last RTH minute (14:59 CT on a full day; its own last minute on an abbreviated one): `gapSkipped` is
`'prior-close-bar-missing'` (`buildSetups`).

| Root | Window counted | Full-calendar days | 0 missing | 1 | 2 to 5 | 6 to 15 | more than 15 | Days without the prior-close bar | `maxMissingMinutes` |
|---|---|---|---|---|---|---|---|---|---|
| ES | RTH 08:30 to 15:00 CT (390 minutes) | 1642 | 1638 | 0 | 0 | 4 | 0 | 0 | 0 |
| NQ | RTH 08:30 to 15:00 CT (390 minutes) | 1642 | 1638 | 0 | 0 | 4 | 0 | 0 | 0 |
| GC | 07:20 to 12:30 CT (310 minutes), provisional | 1646 | 1642 | 2 | 0 | 0 | 2 | 2 | 0 |

Weekdays left out as abbreviated or closed: ES 76, NQ 76, GC 72. The counts start at 2019-05-01, the start of the
research window; the 2018-12 warm-up months are loaded but not counted, so the calendar sections above (from 2018-12-03)
cover a longer span. Check: 1638 of 1642 full-calendar days (99.76%) have
no missing minute for ES and NQ, and 1642 of 1646 (99.76%) for GC, which is above 95% already at 0 minutes, so the
rule's smallest value is **0 for ES, 0 for NQ and 0 for GC**. No root needs more than 15 minutes. The values are
`PRODUCTS[root].maxMissingMinutes` in `src/backtest/cmecontracts.js`; 0 is also the default `buildSetups` used before,
so no gap setup changes except through the prior-close-bar guard. In this window the guard drops no ES or NQ day: 0
of the 1642 full-calendar days, and 0 of the 58 abbreviated days that still have RTH (counted against their own last
RTH minute), lack the bar. The 58 are in addition to the 1642; the other abbreviated or closed weekdays have no RTH
(a closed day, or a session that ends at 08:30 CT).

GC has no verified RTH (P14), so no gap setup is ever built for it and its count does not decide anything today. Its
window is a stand-in so that the table has a gold row: it ends at the 12:30 CT settlement time named in
`docs/research/futures-session-model.md` and starts at 07:20 CT, the start of the old floor hours (an assumption: no
CME page for it was read). Replace it, and re-run the command, before gold gets a gap setup.

For the freeze PR: the text can cite this table, the rule above, the three values and the manifest sha256.

## For the freeze PR (calendar and specifications)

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
- Gold first notice day: no definition field carries it and no CME page could be read, so it is checked against its
  own rule and one secondary source that states the same rule (section "Roll anchors"); `rollAnchorVerified` stays
  false for GC.
- Early-close clock times were not in the code when this was written. Issue #456 added them to the table as `closes`
  and `buildSetups` reads them from a reconciled calendar. They are the last bar's end in the data, so a halt a minute
  or two later than the last trade would read a minute or two early; re-run the script after any change.
