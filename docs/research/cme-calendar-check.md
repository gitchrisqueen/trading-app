# CME calendar and contract specifications, checked against the research-window data (issue #435)

Part of #424. Question: are the holiday and early-close table (`src/backtest/cmecalendar.js`) and the ES, NQ and GC
specification values (`src/backtest/cmecontracts.js`, `UNIT_OF_MEASURE` in `src/backtest/cmecontinuous.js`) right?
They were rule-derived and `verified: false`, because CME's pages answered HTTP 403 and timed out on 2026-12-08.

**Licence hold.** The Databento User Agreement treats derived information furnished to others as redistribution (#558, #568). Until Databento approves in writing, this document withholds every session clock time read from the bars, marked "time from data, withheld: licence", and any per-roll value. Times a CME notice gives (cited next to them) and the session-model definitions stay. The command below prints the withheld times locally; do not paste them back. The owner keeps a private copy of what was removed.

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
| ES | 1807 | 48 | 0 | 2 (2018-12-05, 2025-01-09, closing at 08:30 CT per the CME notices cited below) | 0 |
| NQ | 1807 | 48 | 0 | 2 (same dates) | 0 |
| GC | 1805 | 46 | 4 (3 July 2019, 2023, 2024, 2025: full 16:00 CT sessions) | 1 (2020-06-30, intraday halt (time from data, withheld: licence)) | 84 of 84 rows: unit `TRYOZ`, code expected `OZT` |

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
| Martin Luther King Jr., Presidents, Memorial, Labor, Independence Day, Thanksgiving Day | time from data, withheld: licence | time from data, withheld: licence (it changes on 2022-01-17; Independence Day 2025 keeps the earlier one) |
| Juneteenth (observed 2022 to 2025) | time from data, withheld: licence | time from data, withheld: licence |
| Good Friday | closed, except 2021-04-02 and 2023-04-07 (time from data, withheld: licence) | closed in every year |
| New Year's Day, Christmas Day | closed | closed |
| Day after Thanksgiving | time from data, withheld: licence | time from data, withheld: licence (it changes for 2024-11-29 and 2025-11-28) |
| Christmas Eve (2018, 2019, 2020, 2024) | time from data, withheld: licence | time from data, withheld: licence |
| 3 July when 4 July is a Tuesday to Friday (2019, 2023, 2024, 2025) | time from data, withheld: licence | full session, 16:00 |
| 2018-12-05 and 2025-01-09 | 08:30 (CME notices cited below) | full session |
| 2020-06-30 | full session | intraday halt (time from data, withheld: licence) |

A 1-minute bar prints only when a trade happened, so "last bar ends" can be a minute or two before the real halt. The
same time repeats in every year, which is why the last bar's end reads as the halt time. The Good Friday jobs-report dates are
the two Fridays the US jobs report fell on Good Friday.

**Specifications.** In all 28 ES, 28 NQ and 84 GC rows: ES tick size 0.25, point value 50, unit `IPNT`, USD; NQ tick
size 0.25, point value 20, unit `IPNT`, USD; GC tick size 0.1, point value 100, unit `TRYOZ`, USD. Tick value
(tick size times point value) is USD 12.50, 5.00 and 10.00. These equal the values in `cmecontracts.js`.

## Public sources

The data is CME's own feed redistributed by Databento, so it is the primary evidence for session behaviour. Public
pages that agree. The two CME notices were found through a web search on 2026-12-08 and their text was read as search
excerpts only: a direct fetch of cmegroup.com timed out from the machine that ran this check, so open them before
relying on them:

- 2018-12-05: CME Special Executive Report SER-8289 (equity products, abbreviated session closing 8:30 a.m. CT,
  reopening 5:00 p.m. CT for trade date 6 December), <https://www.cmegroup.com/notices/ser/2018/12/SER-8289.html>.
- 2025-01-09: CME Special Executive Report S-9499R (same hours),
  <https://www.cmegroup.com/content/dam/cmegroup/notices/ser/2025/01/ser-9499r.pdf>.
- Specification and unit codes: Databento's worked example for its definition schema shows `ESU6 IPNT 50.0 ... 12.500`
  and `GCZ6 TRYOZ 100.0 ... 10.000` (tick value, unit, size),
  <https://databento.com/docs/examples/instrument-definitions/contract-notional>.
- Broker notices for the day after Thanksgiving 2024 give different times for metals (times not cited here), so they
  cannot settle the GC time; the data gives it (time from data, withheld: licence).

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
  The early-close clock times were findings in this document and are now withheld (licence hold, note at the top). Issue #456 later put them in the table as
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
that Friday is a day the root is closed all day. All 28 ES and all 28 NQ definitions expired on that date, at a time from data, withheld: licence
(0 mismatches). For each of the 56 contracts the trade date of its last bar is the expiration date (0 early, 0 late).
`PRODUCTS.ES` and `PRODUCTS.NQ` now have `rollAnchorVerified: true`.

**GC, last trading day.** The rule: the third-last business day of the delivery month. All 84 gold definitions (35 in
the held cycle G, J, M, Q, Z) match it (0 mismatches), using the code's holiday table for the business days. The last
bar of 46 contracts is on that date; of 38, it is earlier (by one weekday for 35, two for 2, eight for 1); none is
later and none has no bars. The one eight-weekday case is a month
outside the held cycle (contract name removed, licence, #558). A 1-minute bar prints only when a trade happened, so a thin month can stop printing before its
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

The data shows all three short sessions (table above): ES and NQ end at 08:30 CT (the time in the CME notices below) on 2018-12-05 and 2025-01-09, and gold has an
intraday halt (time from data, withheld: licence) on 2020-06-30. The two notices are cited as **secondary**: CME's pages did not answer a direct fetch
from the build host, so what follows was read through web search on 2026-12-08, as excerpts and press and broker
summaries of the notices:

- 2018-12-05: CME Special Executive Report SER-8289, dated 2018-12-03 (<https://www.cmegroup.com/notices/ser/2018/12/SER-8289.html>).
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
(a closed day, or a session that ends at 08:30 CT, CME SER-8289 and S-9499R below).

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
  GC) are warm-up rolls: they shift every later price too, so they are counted.
- Printed per roll: root, roll date, the reference minute's time, its distance from the roll, its distance from the last
  minute of the session the roll was decided in, the gap in ticks (old close minus new close over the tick size) and the
  two reference bars' volumes. No other price, no return, range, zone, setup or strategy statistic was printed or is here.
- Stale means more than 5 minutes before the last minute of the session the roll was decided in (fixed before the counts
  were read). The distance from the roll itself is not the test: a weekend before a Monday roll is 2881 to 2941 minutes,
  and 61 minutes is 15:59 CT to the 17:00 CT open.
- A stale count of 0 shows the reference minute is recent, not that it is liquid: the last minute of a session can
  be thin. The median below was read off the per-roll output by hand; the script does not print it, and a re-run on
  a new dataset needs it redone.

| Root | Rolls | Zero-volume reference bar | Stale reference minute | Gap not a whole number of ticks |
|---|---|---|---|---|
| ES | 28 | 0 | 0 | 0 |
| NQ | 28 | 0 | 0 | 0 |
| GC | 35 | 0 | 0 | 0 |

**Result.** No roll has a reference bar with zero volume and none is stale: every reference minute is the last minute
of the session the roll was decided in, or within 1 minute of it. So the roll rule is not changed here. The
reference bars are thin where the new contract is not yet the active month, and that is the open point: the new
contract's reference volume is 1 or 2 contracts in 12 of 35 GC rolls and under 10 in 27 of 35; for NQ it is under 10
in 1 of 28 rolls and for ES in none. A one-contract close can be a wicky price, so the gold gaps (not the equity
ones) rest on a few trades. Any rule change (a volume floor, a median over several minutes) needs the coordinator,
and GC has no gap setup today (P14). The gaps are whole ticks for every roll, as the back-adjustment's tick alignment
expects.

Per-roll values removed pending Databento's written permission (licence, #558); counts above.

Median absolute gap in ticks: **169** over all 35 GC rolls. It is the middle value of the absolute gaps of the 35 GC
rolls, computed once on 2026-12-08, not by a tested script. It is given so the coordinator can rule on the thin
reference volume; it is not a statistic of any strategy.

**This change makes no roll-rule change.** Whether to add a volume floor, a median over several minutes or anything
else to the reference minute is the coordinator's ruling; it is not made here.

**ES**: 28 rolls, 0 with a zero-volume reference bar, 0 stale, 0 with a gap that is not a whole number of ticks

Per-roll values removed pending Databento's written permission (licence, #558); counts above.

**NQ**: 28 rolls, 0 with a zero-volume reference bar, 0 stale, 0 with a gap that is not a whole number of ticks

Per-roll values removed pending Databento's written permission (licence, #558); counts above.

**GC**: 35 rolls, 0 with a zero-volume reference bar, 0 stale, 0 with a gap that is not a whole number of ticks

Per-roll values removed pending Databento's written permission (licence, #558); counts above.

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
  top-level manifest, took no approval id at the time (any id refused; since #555 an id follows the bar guard's rules,
  see [futures-read-guard.md](../futures-read-guard.md)), and drops every row with a session date on or after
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
- Settlement time differs from the reference minute: GC settles at 12:30 CT (1:30 pm ET, as named in `docs/research/futures-session-model.md`) and ES and NQ at 15:00 CT (the RTH close),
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

**Result: the check does not pass.** ES passes (its largest difference is exactly 4 ticks). NQ fails on 12 of 28
rolls and GC on 1 of 35, with 1 more GC roll that has no settlement.

- Edge cases that pass: four NQ rolls sit exactly at the 4-tick edge, and so does one GC roll at the 10-tick edge.
- GC failure: one roll. It is the only GC roll whose gap and spread have opposite signs.
- GC no settlement: the roll of 2023-11-24, trade date 2023-11-23 (US Thanksgiving Day). The data has no final
  settlement for one or both contracts on that date.
- Per-roll values removed pending Databento's written permission (licence, #558); counts above.

What this does not tell: the check cannot separate a settlement taken at a different time of day from a stale or thin
reference close, and this PR does not test either reading. By the ruling, the roll rule, the tolerances and the
reference minute are unchanged here, and nothing that changes a roll rule merges until the lane lead rules on the
failing rolls.

Counts per root (the command above also prints the per-roll table, which is not kept here):

ES: 28 rolls, tolerance 4 ticks, 28 pass, 0 fail, 0 with no settlement, max |difference| 4, median |difference| 1, PASS

Per-roll values removed pending Databento's written permission (licence, #558); counts above.

NQ: 28 rolls, tolerance 4 ticks, 16 pass, 12 fail, 0 with no settlement, max |difference| 17, median |difference| 4, NOT PASSED

Per-roll values removed pending Databento's written permission (licence, #558); counts above.

GC: 35 rolls, tolerance 10 ticks, 33 pass, 1 fail, 1 with no settlement, max |difference| 40, median |difference| 1, NOT PASSED

Per-roll values removed pending Databento's written permission (licence, #558); counts above.

## Roll reference: the settlement rule (issue #555, freeze prerequisite)

The counts of the section above were made under the minute rule and stay as its record. The coordinator then ruled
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
| ES | 28 | 28 | 56 of 56 | time from data, withheld: licence | 0 |
| NQ | 28 | 28 | 56 of 56 | time from data, withheld: licence | 0 |
| GC | 35 | 34 | 68 of 68 | time from data, withheld: licence | 18 |

- On every leg (180 of 180) an earlier, not-final record with the SAME price as the final settlement was published
  before the fill, at the times above. Each fixed time is at or after the latest of those first records: GC 12:35 CT
  and ES and NQ 15:30 CT (the latest first records: time from data, withheld: licence).
- The final flag itself comes later. Every ES and NQ roll is decided on a Friday, and its final-flag records came on
  the Sunday morning, before the Sunday 17:00 CT open. For GC, on the 18 rolls decided Monday to Thursday (36 legs)
  the final-flag record came after the 17:00 CT fill (the delay is withheld: licence); the 16 rolls decided on a Friday had it before.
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

- 2020-06-30: gold stopped trading at its intraday halt (time from data, withheld: licence), and the next session opened later than the normal 17:00 CT open. No
  CME notice was found, so the table entry stays unverified.
- Gold first notice day: no definition field carries it and no CME page could be read, so it is checked against its
  own rule and one secondary source that states the same rule (section "Roll anchors"); `rollAnchorVerified` stays
  false for GC.
- Early-close clock times were not in the code when this was written. Issue #456 added them to the table as `closes`
  and `buildSetups` reads them from a reconciled calendar. They are the last bar's end in the data, so a halt a minute
  or two later than the last trade would read a minute or two early; re-run the script after any change.
