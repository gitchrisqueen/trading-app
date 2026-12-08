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
- Nothing else. In this run (without `--roll-gaps`) no strategy statistic, return, price level, range, volatility,
  volume, zone or setup count was computed or printed, and none is in this repo. The script's output is dates, clock
  times, names and counts. The one exception is the Roll gaps section (issue #539, below): volume and the gap in ticks
  are printed only for the two reference bars of each roll, in that run, and nothing else.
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
volume, range, zone or setup count was computed or printed in that run, and `data/cme.raw` was not read.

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

## Roll gaps: the reference minute of each roll (issue #539, the CME side of #431)

Question: each roll's gap in the continuous series comes from ONE 1-minute close on each contract, the last minute
both have a bar before the new session opens (`backadjust.js`, 7200-minute lookback in `cmecontinuous.js`). Is that
minute a current, traded price, or can a thin or stale bar there shift every later adjusted price?

```bash
node scripts/data/check-cme-calendar.js --data data/cme --roll-gaps
```

- Dataset: Databento GLBX.MDP3 `ohlcv-1m` and `definition`, converted to the repo's format, final dataset, top-level
  manifest sha256 `0d1d18c9659897927c177f6603991b3c088004b10e029ac8981f4166a164ec98`. Run on **2026-12-08**.
- Read: the series a run sees (`loadSeries`, which reads through `loadFuturesBars`), only before 2025-12-01 00:00 UTC,
  with no approval id, from the warm-up start 2018-12-01. The rolls dated before 2019-05-01 (2 for ES and NQ, 2 for
  GC) are warm-up rolls: they shift every later price too, so they are listed.
- Printed per roll: root, roll date, the reference minute's time, its distance from the roll, its distance from the last
  minute of the session the roll was decided in, the gap in ticks (old close minus new close over the tick size) and the
  two reference bars' volumes. No other price, no return, range, zone, setup or strategy statistic was printed or is here.
- Stale means more than 5 minutes before the last minute of the session the roll was decided in (fixed before the counts
  were read). The distance from the roll itself is not the test: a weekend before a Monday roll is 2881 to 2941 minutes,
  and 61 minutes is 15:59 CT to the 17:00 CT open.
- A stale count of 0 shows the reference minute is recent, not that it is liquid: the last minute of a session can be
  thin. The "Lowest new-contract volume" column and the two medians below are read off the tables by hand; the script
  does not print them, and a re-run on a new dataset needs them redone.

| Root | Rolls | Zero-volume reference bar | Stale reference minute | Gap not a whole number of ticks | Lowest new-contract volume |
|---|---|---|---|---|---|
| ES | 28 | 0 | 0 | 0 | 22 |
| NQ | 28 | 0 | 0 | 0 | 6 |
| GC | 35 | 0 | 0 | 0 | 1 |

**Result.** No roll has a reference bar with zero volume and none is stale: every reference minute is the last minute
of the session the roll was decided in (one GC roll, 2025-07-25, is 1 minute before it). So the roll rule is not
changed here. The reference bars are thin where the new contract is not yet the active month, and that is the open point:
the new contract's reference volume is 1 or 2 contracts in 12 of 35 GC rolls and under 10 in 27 of 35; for NQ it is 6
at the lowest (1 roll under 10) and for ES 22 at the lowest. The old contract's volume is at least 109 for ES, 19 for
NQ and 10 for GC. A one-contract close can be a wicky price, so the gold gaps (not the equity ones) rest on a few trades.
Any rule change (a volume floor, a median over several minutes) needs the coordinator, and GC has no gap setup today
(P14). The gaps are whole ticks for every roll, as the back-adjustment's tick alignment expects.

**GC rolls whose new contract has 1 or 2 contracts of reference volume (12 of 35).** Taken from the GC table below
(re-run on 2026-12-08, same dataset: the table is identical). "Minutes before the roll" is the distance of the
reference minute from the roll; 61 is the 15:59 CT close to the 17:00 CT open, 2941 is a weekend before a Monday roll.
Each of these reference minutes is the last minute of its decision session, except 2025-07-25, which is 1 minute
before it.

| Roll date | Minutes before the roll | Gap (ticks) | Old volume | New volume |
|---|---|---|---|---|
| 2019-01-25 | 61 | -61 | 45 | 1 |
| 2019-05-27 | 2941 | -54 | 24 | 2 |
| 2019-11-25 | 2941 | -73 | 88 | 1 |
| 2020-05-25 | 2941 | -190 | 43 | 2 |
| 2020-11-24 | 61 | -64 | 24 | 1 |
| 2023-07-25 | 61 | -388 | 49 | 2 |
| 2024-01-25 | 61 | -195 | 16 | 1 |
| 2024-05-27 | 2941 | -223 | 24 | 2 |
| 2025-01-27 | 2941 | -276 | 57 | 1 |
| 2025-05-26 | 2941 | -288 | 97 | 2 |
| 2025-07-25 | 62 | -575 | 29 | 2 |
| 2025-11-24 | 2941 | -364 | 69 | 2 |

Median absolute gap in ticks: **169** over all 35 GC rolls, **131** over the other 23 (new volume 3 or more). The
medians are the middle value of the absolute gaps in the GC table, computed once from it on 2026-12-08, not by a
tested script. They are given so the coordinator can rule on the thin reference volume; they are not a statistic of
any strategy.

**This change makes no roll-rule change.** Whether to add a volume floor, a median over several minutes or anything
else to the reference minute is the coordinator's ruling; it is not made here.

**ES**: 28 rolls, 0 with a zero-volume reference bar, 0 stale, 0 with a gap that is not a whole number of ticks

| Roll date | From to | Reference minute (UTC) | Minutes before the roll | Minutes before the close | Gap (ticks) | Old volume | New volume |
|---|---|---|---|---|---|---|---|
| 2018-12-17 | ESZ2018 to ESH2019 | 2018-12-14T21:59Z | 2941 | 0 | -13 | 109 | 231 |
| 2019-03-11 | ESH2019 to ESM2019 | 2019-03-08T21:59Z | 2881 | 0 | -20 | 143 | 515 |
| 2019-06-17 | ESM2019 to ESU2019 | 2019-06-14T20:59Z | 2941 | 0 | -18 | 305 | 314 |
| 2019-09-16 | ESU2019 to ESZ2019 | 2019-09-13T20:59Z | 2941 | 0 | -10 | 395 | 408 |
| 2019-12-16 | ESZ2019 to ESH2020 | 2019-12-13T21:59Z | 2941 | 0 | -14 | 269 | 213 |
| 2020-03-16 | ESH2020 to ESM2020 | 2020-03-13T20:59Z | 2941 | 0 | 48 | 1731 | 2152 |
| 2020-06-15 | ESM2020 to ESU2020 | 2020-06-12T20:59Z | 2941 | 0 | 45 | 516 | 558 |
| 2020-09-14 | ESU2020 to ESZ2020 | 2020-09-11T20:59Z | 2941 | 0 | 41 | 400 | 251 |
| 2020-12-14 | ESZ2020 to ESH2021 | 2020-12-11T21:59Z | 2941 | 0 | 29 | 346 | 151 |
| 2021-03-15 | ESH2021 to ESM2021 | 2021-03-12T21:59Z | 2881 | 0 | 35 | 265 | 306 |
| 2021-06-14 | ESM2021 to ESU2021 | 2021-06-11T20:59Z | 2941 | 0 | 36 | 320 | 267 |
| 2021-09-13 | ESU2021 to ESZ2021 | 2021-09-10T20:59Z | 2941 | 0 | 36 | 425 | 577 |
| 2021-12-13 | ESZ2021 to ESH2022 | 2021-12-10T21:59Z | 2941 | 0 | 30 | 533 | 443 |
| 2022-03-14 | ESH2022 to ESM2022 | 2022-03-11T21:59Z | 2881 | 0 | 36 | 144 | 199 |
| 2022-06-13 | ESM2022 to ESU2022 | 2022-06-10T20:59Z | 2941 | 0 | -5 | 546 | 318 |
| 2022-09-12 | ESU2022 to ESZ2022 | 2022-09-09T20:59Z | 2941 | 0 | -71 | 1333 | 352 |
| 2022-12-12 | ESZ2022 to ESH2023 | 2022-12-09T21:59Z | 2941 | 0 | -132 | 321 | 228 |
| 2023-03-13 | ESH2023 to ESM2023 | 2023-03-10T21:59Z | 2881 | 0 | -138 | 2399 | 572 |
| 2023-06-12 | ESM2023 to ESU2023 | 2023-06-09T20:59Z | 2941 | 0 | -175 | 7911 | 418 |
| 2023-09-11 | ESU2023 to ESZ2023 | 2023-09-08T20:59Z | 2941 | 0 | -197 | 431 | 126 |
| 2023-12-11 | ESZ2023 to ESH2024 | 2023-12-08T21:59Z | 2941 | 0 | -211 | 12199 | 48 |
| 2024-03-11 | ESH2024 to ESM2024 | 2024-03-08T21:59Z | 2881 | 0 | -257 | 9682 | 202 |
| 2024-06-17 | ESM2024 to ESU2024 | 2024-06-14T20:59Z | 2941 | 0 | -258 | 218 | 79 |
| 2024-09-16 | ESU2024 to ESZ2024 | 2024-09-13T20:59Z | 2941 | 0 | -243 | 300 | 63 |
| 2024-12-16 | ESZ2024 to ESH2025 | 2024-12-13T21:59Z | 2941 | 0 | -281 | 630 | 38 |
| 2025-03-17 | ESH2025 to ESM2025 | 2025-03-14T20:59Z | 2941 | 0 | -209 | 531 | 180 |
| 2025-06-16 | ESM2025 to ESU2025 | 2025-06-13T20:59Z | 2941 | 0 | -207 | 1122 | 42 |
| 2025-09-15 | ESU2025 to ESZ2025 | 2025-09-12T20:59Z | 2941 | 0 | -227 | 623 | 22 |

**NQ**: 28 rolls, 0 with a zero-volume reference bar, 0 stale, 0 with a gap that is not a whole number of ticks

| Roll date | From to | Reference minute (UTC) | Minutes before the roll | Minutes before the close | Gap (ticks) | Old volume | New volume |
|---|---|---|---|---|---|---|---|
| 2018-12-17 | NQZ2018 to NQH2019 | 2018-12-14T21:59Z | 2941 | 0 | -94 | 86 | 45 |
| 2019-03-11 | NQH2019 to NQM2019 | 2019-03-08T21:59Z | 2881 | 0 | -108 | 70 | 44 |
| 2019-06-17 | NQM2019 to NQU2019 | 2019-06-14T20:59Z | 2941 | 0 | -109 | 48 | 49 |
| 2019-09-16 | NQU2019 to NQZ2019 | 2019-09-13T20:59Z | 2941 | 0 | -91 | 19 | 43 |
| 2019-12-16 | NQZ2019 to NQH2020 | 2019-12-13T21:59Z | 2941 | 0 | -104 | 49 | 57 |
| 2020-03-16 | NQH2020 to NQM2020 | 2020-03-13T20:59Z | 2941 | 0 | 51 | 276 | 320 |
| 2020-06-15 | NQM2020 to NQU2020 | 2020-06-12T20:59Z | 2941 | 0 | 48 | 86 | 44 |
| 2020-09-14 | NQU2020 to NQZ2020 | 2020-09-11T20:59Z | 2941 | 0 | 46 | 54 | 41 |
| 2020-12-14 | NQZ2020 to NQH2021 | 2020-12-11T21:59Z | 2941 | 0 | -14 | 85 | 50 |
| 2021-03-15 | NQH2021 to NQM2021 | 2021-03-12T21:59Z | 2881 | 0 | 38 | 47 | 37 |
| 2021-06-14 | NQM2021 to NQU2021 | 2021-06-11T20:59Z | 2941 | 0 | 31 | 59 | 80 |
| 2021-09-13 | NQU2021 to NQZ2021 | 2021-09-10T20:59Z | 2941 | 0 | 38 | 55 | 33 |
| 2021-12-13 | NQZ2021 to NQH2022 | 2021-12-10T21:59Z | 2941 | 0 | -6 | 56 | 41 |
| 2022-03-14 | NQH2022 to NQM2022 | 2022-03-11T21:59Z | 2881 | 0 | -5 | 116 | 126 |
| 2022-06-13 | NQM2022 to NQU2022 | 2022-06-10T20:59Z | 2941 | 0 | -118 | 151 | 144 |
| 2022-09-12 | NQU2022 to NQZ2022 | 2022-09-09T20:59Z | 2941 | 0 | -315 | 194 | 129 |
| 2022-12-12 | NQZ2022 to NQH2023 | 2022-12-09T21:59Z | 2941 | 0 | -457 | 139 | 76 |
| 2023-03-13 | NQH2023 to NQM2023 | 2023-03-10T21:59Z | 2881 | 0 | -521 | 176 | 119 |
| 2023-06-12 | NQM2023 to NQU2023 | 2023-06-09T20:59Z | 2941 | 0 | -706 | 184 | 45 |
| 2023-09-11 | NQU2023 to NQZ2023 | 2023-09-08T20:59Z | 2941 | 0 | -789 | 139 | 14 |
| 2023-12-11 | NQZ2023 to NQH2024 | 2023-12-08T21:59Z | 2941 | 0 | -839 | 211 | 27 |
| 2024-03-11 | NQH2024 to NQM2024 | 2024-03-08T21:59Z | 2881 | 0 | -990 | 159 | 20 |
| 2024-06-17 | NQM2024 to NQU2024 | 2024-06-14T20:59Z | 2941 | 0 | -1043 | 192 | 100 |
| 2024-09-16 | NQU2024 to NQZ2024 | 2024-09-13T20:59Z | 2941 | 0 | -940 | 129 | 6 |
| 2024-12-16 | NQZ2024 to NQH2025 | 2024-12-13T21:59Z | 2941 | 0 | -1144 | 121 | 30 |
| 2025-03-17 | NQH2025 to NQM2025 | 2025-03-14T20:59Z | 2941 | 0 | -814 | 199 | 16 |
| 2025-06-16 | NQM2025 to NQU2025 | 2025-06-13T20:59Z | 2941 | 0 | -858 | 193 | 43 |
| 2025-09-15 | NQU2025 to NQZ2025 | 2025-09-12T20:59Z | 2941 | 0 | -950 | 205 | 15 |

**GC**: 35 rolls, 0 with a zero-volume reference bar, 0 stale, 0 with a gap that is not a whole number of ticks

| Roll date | From to | Reference minute (UTC) | Minutes before the roll | Minutes before the close | Gap (ticks) | Old volume | New volume |
|---|---|---|---|---|---|---|---|
| 2019-01-25 | GCG2019 to GCJ2019 | 2019-01-24T21:59Z | 61 | 0 | -61 | 45 | 1 |
| 2019-03-25 | GCJ2019 to GCM2019 | 2019-03-22T20:59Z | 2941 | 0 | -63 | 88 | 27 |
| 2019-05-27 | GCM2019 to GCQ2019 | 2019-05-24T20:59Z | 2941 | 0 | -54 | 24 | 2 |
| 2019-07-25 | GCQ2019 to GCZ2019 | 2019-07-24T20:59Z | 61 | 0 | -131 | 175 | 11 |
| 2019-11-25 | GCZ2019 to GCG2020 | 2019-11-22T21:59Z | 2941 | 0 | -73 | 88 | 1 |
| 2020-01-27 | GCG2020 to GCJ2020 | 2020-01-24T21:59Z | 2941 | 0 | -63 | 50 | 16 |
| 2020-03-25 | GCJ2020 to GCM2020 | 2020-03-24T20:59Z | 61 | 0 | 15 | 111 | 37 |
| 2020-05-25 | GCM2020 to GCQ2020 | 2020-05-22T20:59Z | 2941 | 0 | -190 | 43 | 2 |
| 2020-07-27 | GCQ2020 to GCZ2020 | 2020-07-24T20:59Z | 2941 | 0 | -277 | 68 | 6 |
| 2020-11-24 | GCZ2020 to GCG2021 | 2020-11-23T21:59Z | 61 | 0 | -64 | 24 | 1 |
| 2021-01-25 | GCG2021 to GCJ2021 | 2021-01-22T21:59Z | 2941 | 0 | -37 | 12 | 4 |
| 2021-03-25 | GCJ2021 to GCM2021 | 2021-03-24T20:59Z | 61 | 0 | -25 | 85 | 21 |
| 2021-05-24 | GCM2021 to GCQ2021 | 2021-05-21T20:59Z | 2941 | 0 | -21 | 21 | 8 |
| 2021-07-26 | GCQ2021 to GCZ2021 | 2021-07-23T20:59Z | 2941 | 0 | -41 | 30 | 6 |
| 2021-11-24 | GCZ2021 to GCG2022 | 2021-11-23T21:59Z | 61 | 0 | -27 | 30 | 4 |
| 2022-01-25 | GCG2022 to GCJ2022 | 2022-01-24T21:59Z | 61 | 0 | -24 | 66 | 4 |
| 2022-03-25 | GCJ2022 to GCM2022 | 2022-03-24T20:59Z | 61 | 0 | -53 | 57 | 15 |
| 2022-05-25 | GCM2022 to GCQ2022 | 2022-05-24T20:59Z | 61 | 0 | -60 | 12 | 5 |
| 2022-07-25 | GCQ2022 to GCZ2022 | 2022-07-22T20:59Z | 2941 | 0 | -178 | 27 | 6 |
| 2022-11-24 | GCZ2022 to GCG2023 | 2022-11-23T21:59Z | 61 | 0 | -150 | 41 | 11 |
| 2023-01-25 | GCG2023 to GCJ2023 | 2023-01-24T21:59Z | 61 | 0 | -169 | 43 | 4 |
| 2023-03-27 | GCJ2023 to GCM2023 | 2023-03-24T20:59Z | 2941 | 0 | -180 | 57 | 4 |
| 2023-05-25 | GCM2023 to GCQ2023 | 2023-05-24T20:59Z | 61 | 0 | -184 | 68 | 8 |
| 2023-07-25 | GCQ2023 to GCZ2023 | 2023-07-24T20:59Z | 61 | 0 | -388 | 49 | 2 |
| 2023-11-24 | GCZ2023 to GCG2024 | 2023-11-23T19:29Z | 211 | 0 | -208 | 10 | 4 |
| 2024-01-25 | GCG2024 to GCJ2024 | 2024-01-24T21:59Z | 61 | 0 | -195 | 16 | 1 |
| 2024-03-22 | GCJ2024 to GCM2024 | 2024-03-21T20:59Z | 61 | 0 | -220 | 25 | 4 |
| 2024-05-27 | GCM2024 to GCQ2024 | 2024-05-24T20:59Z | 2941 | 0 | -223 | 24 | 2 |
| 2024-07-25 | GCQ2024 to GCZ2024 | 2024-07-24T20:59Z | 61 | 0 | -484 | 182 | 14 |
| 2024-11-25 | GCZ2024 to GCG2025 | 2024-11-22T21:59Z | 2941 | 0 | -250 | 101 | 4 |
| 2025-01-27 | GCG2025 to GCJ2025 | 2025-01-24T21:59Z | 2941 | 0 | -276 | 57 | 1 |
| 2025-03-25 | GCJ2025 to GCM2025 | 2025-03-24T20:59Z | 61 | 0 | -284 | 49 | 4 |
| 2025-05-26 | GCM2025 to GCQ2025 | 2025-05-23T20:59Z | 2941 | 0 | -288 | 97 | 2 |
| 2025-07-25 | GCQ2025 to GCZ2025 | 2025-07-24T20:58Z | 62 | 1 | -575 | 29 | 2 |
| 2025-11-24 | GCZ2025 to GCG2026 | 2025-11-21T21:59Z | 2941 | 0 | -364 | 69 | 2 |

## Roll gap against the final settlement spread (issue #547, freeze prerequisite)

Question (coordinator ruling, 2026-12-08, GC ruling on the roll gaps above): the roll rule stays. Does each roll's
minute-based gap agree with the exchange's final settlements for the same trade date? This is one independent check
before the freeze; it changes no rule, tolerance or reference minute.

```bash
node scripts/data/check-cme-calendar.js --data data/cme --roll-settle
```

- Dataset: Databento GLBX.MDP3, final dataset, top-level manifest sha256
  `0d1d18c9659897927c177f6603991b3c088004b10e029ac8981f4166a164ec98`. Run on **2026-12-08**.
- Read: the series a run sees (`loadSeries`, through `loadFuturesBars`, before 2025-12-01 00:00 UTC, no approval id)
  and `settlements.csv` through `loadFuturesSettlements` in `futuresguard.js`. That reader checks the file against the
  top-level manifest, takes no approval id (any id refuses), and drops every row with a session date on or after
  2025-12-01 while it reads, so such a row never reaches the comparison. Only settlements with the final flag count.
- Trade date: the trade date of the session the roll was decided in (the reference minute's session), which is
  `decisionDate` of the roll schedule. For a Monday roll it is the Friday before.
- Signs: the roll gap of the section above is old close minus new close over the tick size. The settlement spread is
  on the same side: old final settlement minus new final settlement over the tick size. The coordinator's "new minus
  old" was aligned to the gap's sign. The difference is gap minus spread, in ticks. A reversed sign would show as
  a large difference on every roll; ES, with a median difference of 1 tick, shows the signs agree.
- Pass: every roll's absolute difference is at most 10 ticks for GC and at most 4 ticks for ES and NQ. A roll with no
  final settlement for either contract on that trade date is "no settlement" and does not pass; no other date was
  substituted.
- Settlement time differs from the reference minute: GC settles at 12:30 CT (1:30 pm ET) and ES and NQ at 15:00 CT,
  while the reference minute is the last minute of the session, about 3.5 hours later for GC and about 1 hour later for
  ES and NQ. Some difference is expected and none is adjusted for.
- Printed per roll: root, roll date, trade date, the gap, the settlement spread, their difference and the result, all
  in ticks. Counts, and the maximum and the median of the absolute difference, per root. No settlement price, no other
  price, return, zone, setup or strategy statistic was printed or is here.

| Root | Rolls | Pass | Fail | No settlement | Tolerance (ticks) | Max abs. difference | Median abs. difference | Root passes |
|---|---|---|---|---|---|---|---|---|
| ES | 28 | 28 | 0 | 0 | 4 | 4 | 1 | yes |
| NQ | 28 | 16 | 12 | 0 | 4 | 17 | 4 | no |
| GC | 35 | 33 | 1 | 1 | 10 | 40 | 1 | no |

**Result: the check does not pass.** ES passes (its largest difference, on the 2022-12-12 roll, is exactly 4 ticks).
NQ fails on 12 of 28 rolls and GC on 1 of 35, with 1 more GC roll that has no settlement.

- NQ failures (difference in ticks): 2020-03-16 (-9), 2020-09-14 (-7), 2020-12-14 (-13), 2021-09-13 (8), 2022-03-14
  (-17), 2022-06-13 (-7), 2023-03-13 (-6), 2023-06-12 (12), 2024-03-11 (12), 2024-09-16 (7), 2025-03-17 (16),
  2025-06-16 (8). Four more NQ rolls sit exactly at the 4-tick edge and pass (2019-12-16, 2022-09-12, 2022-12-12,
  2023-09-11), as does the GC roll of 2020-05-25 at the 10-tick edge.
- GC failure: 2020-03-25, trade date 2020-03-24, gap +15 ticks against a spread of -25 ticks, a difference of 40. It is
  the only GC roll whose gap and spread have opposite signs.
- GC no settlement: 2023-11-24, trade date 2023-11-23 (US Thanksgiving Day). The data has a minute gap for it (-208
  ticks) but no final settlement for one or both contracts on that date.

What this does not tell: the check cannot separate a settlement taken at a different time of day from a stale or thin
reference close, and this PR does not test either reading. For the failing GC roll the section above lists reference
volumes of 111 (old) and 37 (new), so it is not a one-contract bar. By the ruling, the roll rule, the tolerances and the
reference minute are unchanged here, and nothing that changes a roll rule merges until the lane lead rules on the
failing rolls.

Full per-roll table (generated by the command above, nothing edited):

ES: 28 rolls, tolerance 4 ticks, 28 pass, 0 fail, 0 with no settlement, max |difference| 4, median |difference| 1, PASS

| Root | Roll date | Trade date | Gap (ticks) | Settlement spread (ticks) | Difference (ticks) | Result |
|---|---|---|---|---|---|---|
| ES | 2018-12-17 | 2018-12-14 | -13 | -14 | 1 | pass |
| ES | 2019-03-11 | 2019-03-08 | -20 | -20 | 0 | pass |
| ES | 2019-06-17 | 2019-06-14 | -18 | -17 | -1 | pass |
| ES | 2019-09-16 | 2019-09-13 | -10 | -8 | -2 | pass |
| ES | 2019-12-16 | 2019-12-13 | -14 | -13 | -1 | pass |
| ES | 2020-03-16 | 2020-03-13 | 48 | 48 | 0 | pass |
| ES | 2020-06-15 | 2020-06-12 | 45 | 44 | 1 | pass |
| ES | 2020-09-14 | 2020-09-11 | 41 | 42 | -1 | pass |
| ES | 2020-12-14 | 2020-12-11 | 29 | 31 | -2 | pass |
| ES | 2021-03-15 | 2021-03-12 | 35 | 38 | -3 | pass |
| ES | 2021-06-14 | 2021-06-11 | 36 | 37 | -1 | pass |
| ES | 2021-09-13 | 2021-09-10 | 36 | 37 | -1 | pass |
| ES | 2021-12-13 | 2021-12-10 | 30 | 30 | 0 | pass |
| ES | 2022-03-14 | 2022-03-11 | 36 | 36 | 0 | pass |
| ES | 2022-06-13 | 2022-06-10 | -5 | -6 | 1 | pass |
| ES | 2022-09-12 | 2022-09-09 | -71 | -73 | 2 | pass |
| ES | 2022-12-12 | 2022-12-09 | -132 | -128 | -4 | pass |
| ES | 2023-03-13 | 2023-03-10 | -138 | -139 | 1 | pass |
| ES | 2023-06-12 | 2023-06-09 | -175 | -176 | 1 | pass |
| ES | 2023-09-11 | 2023-09-08 | -197 | -198 | 1 | pass |
| ES | 2023-12-11 | 2023-12-08 | -211 | -211 | 0 | pass |
| ES | 2024-03-11 | 2024-03-08 | -257 | -254 | -3 | pass |
| ES | 2024-06-17 | 2024-06-14 | -258 | -259 | 1 | pass |
| ES | 2024-09-16 | 2024-09-13 | -243 | -245 | 2 | pass |
| ES | 2024-12-16 | 2024-12-13 | -281 | -281 | 0 | pass |
| ES | 2025-03-17 | 2025-03-14 | -209 | -209 | 0 | pass |
| ES | 2025-06-16 | 2025-06-13 | -207 | -209 | 2 | pass |
| ES | 2025-09-15 | 2025-09-12 | -227 | -227 | 0 | pass |

NQ: 28 rolls, tolerance 4 ticks, 16 pass, 12 fail, 0 with no settlement, max |difference| 17, median |difference| 4, NOT PASSED

| Root | Roll date | Trade date | Gap (ticks) | Settlement spread (ticks) | Difference (ticks) | Result |
|---|---|---|---|---|---|---|
| NQ | 2018-12-17 | 2018-12-14 | -94 | -92 | -2 | pass |
| NQ | 2019-03-11 | 2019-03-08 | -108 | -108 | 0 | pass |
| NQ | 2019-06-17 | 2019-06-14 | -109 | -106 | -3 | pass |
| NQ | 2019-09-16 | 2019-09-13 | -91 | -89 | -2 | pass |
| NQ | 2019-12-16 | 2019-12-13 | -104 | -108 | 4 | pass |
| NQ | 2020-03-16 | 2020-03-13 | 51 | 60 | -9 | fail |
| NQ | 2020-06-15 | 2020-06-12 | 48 | 51 | -3 | pass |
| NQ | 2020-09-14 | 2020-09-11 | 46 | 53 | -7 | fail |
| NQ | 2020-12-14 | 2020-12-11 | -14 | -1 | -13 | fail |
| NQ | 2021-03-15 | 2021-03-12 | 38 | 37 | 1 | pass |
| NQ | 2021-06-14 | 2021-06-11 | 31 | 34 | -3 | pass |
| NQ | 2021-09-13 | 2021-09-10 | 38 | 30 | 8 | fail |
| NQ | 2021-12-13 | 2021-12-10 | -6 | -7 | 1 | pass |
| NQ | 2022-03-14 | 2022-03-11 | -5 | 12 | -17 | fail |
| NQ | 2022-06-13 | 2022-06-10 | -118 | -111 | -7 | fail |
| NQ | 2022-09-12 | 2022-09-09 | -315 | -311 | -4 | pass |
| NQ | 2022-12-12 | 2022-12-09 | -457 | -453 | -4 | pass |
| NQ | 2023-03-13 | 2023-03-10 | -521 | -515 | -6 | fail |
| NQ | 2023-06-12 | 2023-06-09 | -706 | -718 | 12 | fail |
| NQ | 2023-09-11 | 2023-09-08 | -789 | -785 | -4 | pass |
| NQ | 2023-12-11 | 2023-12-08 | -839 | -842 | 3 | pass |
| NQ | 2024-03-11 | 2024-03-08 | -990 | -1002 | 12 | fail |
| NQ | 2024-06-17 | 2024-06-14 | -1043 | -1040 | -3 | pass |
| NQ | 2024-09-16 | 2024-09-13 | -940 | -947 | 7 | fail |
| NQ | 2024-12-16 | 2024-12-13 | -1144 | -1145 | 1 | pass |
| NQ | 2025-03-17 | 2025-03-14 | -814 | -830 | 16 | fail |
| NQ | 2025-06-16 | 2025-06-13 | -858 | -866 | 8 | fail |
| NQ | 2025-09-15 | 2025-09-12 | -950 | -951 | 1 | pass |

GC: 35 rolls, tolerance 10 ticks, 33 pass, 1 fail, 1 with no settlement, max |difference| 40, median |difference| 1, NOT PASSED

| Root | Roll date | Trade date | Gap (ticks) | Settlement spread (ticks) | Difference (ticks) | Result |
|---|---|---|---|---|---|---|
| GC | 2019-01-25 | 2019-01-24 | -61 | -61 | 0 | pass |
| GC | 2019-03-25 | 2019-03-22 | -63 | -64 | 1 | pass |
| GC | 2019-05-27 | 2019-05-24 | -54 | -56 | 2 | pass |
| GC | 2019-07-25 | 2019-07-24 | -131 | -129 | -2 | pass |
| GC | 2019-11-25 | 2019-11-22 | -73 | -69 | -4 | pass |
| GC | 2020-01-27 | 2020-01-24 | -63 | -63 | 0 | pass |
| GC | 2020-03-25 | 2020-03-24 | 15 | -25 | 40 | fail |
| GC | 2020-05-25 | 2020-05-22 | -190 | -180 | -10 | pass |
| GC | 2020-07-27 | 2020-07-24 | -277 | -277 | 0 | pass |
| GC | 2020-11-24 | 2020-11-23 | -64 | -63 | -1 | pass |
| GC | 2021-01-25 | 2021-01-22 | -37 | -37 | 0 | pass |
| GC | 2021-03-25 | 2021-03-24 | -25 | -23 | -2 | pass |
| GC | 2021-05-24 | 2021-05-21 | -21 | -22 | 1 | pass |
| GC | 2021-07-26 | 2021-07-23 | -41 | -41 | 0 | pass |
| GC | 2021-11-24 | 2021-11-23 | -27 | -25 | -2 | pass |
| GC | 2022-01-25 | 2022-01-24 | -24 | -25 | 1 | pass |
| GC | 2022-03-25 | 2022-03-24 | -53 | -55 | 2 | pass |
| GC | 2022-05-25 | 2022-05-24 | -60 | -60 | 0 | pass |
| GC | 2022-07-25 | 2022-07-22 | -178 | -179 | 1 | pass |
| GC | 2022-11-24 | 2022-11-23 | -150 | -148 | -2 | pass |
| GC | 2023-01-25 | 2023-01-24 | -169 | -168 | -1 | pass |
| GC | 2023-03-27 | 2023-03-24 | -180 | -179 | -1 | pass |
| GC | 2023-05-25 | 2023-05-24 | -184 | -185 | 1 | pass |
| GC | 2023-07-25 | 2023-07-24 | -388 | -388 | 0 | pass |
| GC | 2023-11-24 | 2023-11-23 | -208 | none | none | no settlement |
| GC | 2024-01-25 | 2024-01-24 | -195 | -192 | -3 | pass |
| GC | 2024-03-22 | 2024-03-21 | -220 | -218 | -2 | pass |
| GC | 2024-05-27 | 2024-05-24 | -223 | -224 | 1 | pass |
| GC | 2024-07-25 | 2024-07-24 | -484 | -483 | -1 | pass |
| GC | 2024-11-25 | 2024-11-22 | -250 | -250 | 0 | pass |
| GC | 2025-01-27 | 2025-01-24 | -276 | -277 | 1 | pass |
| GC | 2025-03-25 | 2025-03-24 | -284 | -284 | 0 | pass |
| GC | 2025-05-26 | 2025-05-23 | -288 | -287 | -1 | pass |
| GC | 2025-07-25 | 2025-07-24 | -575 | -576 | 1 | pass |
| GC | 2025-11-24 | 2025-11-21 | -364 | -365 | 1 | pass |

## Roll reference: the settlement rule (issue #555, freeze prerequisite)

The tables of the section above were made under the minute rule and stay as its record. The coordinator then ruled
(2026-12-08, pre-freeze) that each CME roll's gap is the final settlement spread of the decision trade date, old minus
new, with the minute rule as a counted fallback when a leg has no final settlement (rule and code:
[cme-continuous.md](../cme-continuous.md), "The roll reference"). This section holds its evidence, counts only.

### Publication time (the assumption, and what supports it)

`settlements.csv` has no publication time, so the rule assumes a fixed one per root: GC 12:35 CT, ES and NQ 15:30 CT on
the trade date. Checked on 2026-12-08 against the raw Databento `statistics` files (their `ts_recv`), research window
only (records received and dated before 2025-12-01), for every roll of the three series from the warm-up start
2018-12-01 (91: ES 28, NQ 28, GC 35, the rolls of the section above). A roll fills at the next session's open,
17:00 CT.

| Root | Rolls | Rolls with both final settlements | Legs whose price was first published before the fill | Time of that first record (CT) | Rolls whose final-flag record came after the fill |
|---|---|---|---|---|---|
| ES | 28 | 28 | 56 of 56 | 15:00 to 15:22 | 0 |
| NQ | 28 | 28 | 56 of 56 | 15:00 to 15:15 | 0 |
| GC | 35 | 34 | 68 of 68 | 12:30 to 12:35 | 18 |

- On every leg (180 of 180) an earlier, not-final record with the SAME price as the final settlement was published
  before the fill, at the times above. Each fixed time is at or after the latest of those first records: GC 12:35 CT
  (latest 12:35), ES and NQ 15:30 CT (latest 15:22 and 15:15).
- The final flag itself comes later. Every ES and NQ roll is decided on a Friday, and its final-flag records came on
  the Sunday morning, before the Sunday 17:00 CT open. For GC, on the 18 rolls decided Monday to Thursday (36 legs)
  the final-flag record came 44 to 132 minutes after the 17:00 CT fill; the 16 rolls decided on a Friday had it before.
  So the rule uses the final-flag value, on the evidence that the same value was public at the fixed time.
- One GC roll (decided 2023-11-23, Thanksgiving) has no final settlement for either leg: it is the one fallback.
- This cannot be checked for holdout rolls before they are read. [futures-holdout.md](../futures-holdout.md) plans the
  same comparison after the read, as evidence only.

### Re-runs on the settlement rule

Run on **2026-12-08**, same dataset (top-level manifest sha256
`0d1d18c9659897927c177f6603991b3c088004b10e029ac8981f4166a164ec98`; the data did not change):

```bash
node scripts/data/check-cme-calendar.js --data data/cme --roll-settle
```

- **Calendar and specifications (#435) and roll anchors (#499):** every line of these sections is identical to the
  same command run at the previous master commit. They read bar times and definitions only, which this rule does not
  touch.
- **`--roll-settle`:** the series' gap now equals the settlement spread on every roll that has one, so the difference
  is 0 ticks on all of them. Since #555 the roll's gap is the settlement spread, so these 0-tick differences hold by
  construction and show only that the wiring and the fallback count are right; the independent minute-against-spread
  agreement is the #547 table above, made under the minute rule, and the count lines below. No tolerance was changed.

| Root | Rolls | From the settlement spread | Fallbacks (minute rule) | Rolls with difference 0 | Rolls with any other difference |
|---|---|---|---|---|---|
| ES | 28 | 28 | 0 | 28 | 0 |
| NQ | 28 | 28 | 0 | 28 | 0 |
| GC | 35 | 34 | 1 | 34 | 0 |

The report still shows GC as "not passed", because a roll with no settlement does not pass that check; it is the
fallback counted above. The per-roll rows of this re-run are not published here (licence hold); only counts are.

The same command also prints the independent check, which the rule does not make true by construction: on the rolls
that took their gap from the settlement spread, how many reference-minute gaps are within the root's tolerance of it.

| Root | Rolls with a settlement spread | Reference-minute gap within tolerance | Beyond tolerance | Tolerance (ticks) |
|---|---|---|---|---|
| ES | 28 | 28 | 0 | 4 |
| NQ | 28 | 16 | 12 | 4 |
| GC | 34 | 33 | 1 | 10 |

These are the pass and fail counts of the #547 table above, as expected: the reference minute and the settlements did
not change, only which of them sets the gap. Under the new rule the 12 NQ rolls and the 1 GC roll beyond tolerance no
longer carry the minute gap into the series.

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
