# CME calendar and contract specifications, checked against the research-window data (issue #435)

Part of #424. Question: are the holiday and early-close table (`src/backtest/cmecalendar.js`) and the ES, NQ and GC
specification values (`src/backtest/cmecontracts.js`, `UNIT_OF_MEASURE` in `src/backtest/cmecontinuous.js`) right?
They were rule-derived and `verified: false`, because CME's pages answered HTTP 403 and timed out on 2026-12-08.

**Licence.** Databento answered in writing that showing raw or derived data outside the licensee needs a separate CME
licence (#558, #568). So this document carries no value computed from the data: no clock time read from the bars, no
per-roll value, and no count, maximum, median or pass/fail tally of a check. Each result reads "checked; result kept
privately (Databento licence)". What stays: the methods, the commands, the rules and their fixed constants, CME
notices and contract facts with their source cited, the research-window dates and the dataset sha256 values (a hash
discloses no value; it pins which data a private result came from). The commands print the results locally; do not
paste them back. The owner keeps a private copy of what was removed.

## What was read, and what was not

- Dataset: Databento GLBX.MDP3 `ohlcv-1m` and `definition`, converted to the repo's format, fetched
  to 2026-12-07. Top-level manifest sha256 `1b7d82c7d336375a4812c548763e0fd135b047724d9f934b1178327b8f3730e3`. Run on
  **2026-12-08**.
- Bars: only through `loadFuturesBars` (the read guard), only for times before 2025-12-01 00:00 UTC, with no approval
  id, so nothing past the boundary was read and the access log took no line. The script keeps the start time of each
  bar and discards the rest; it never holds a price in a result.
- Definitions: only rows of contracts that expired before 2025-12-01, and only tick size, point value, unit and
  currency.
- Nothing else. In this run (without `--roll-gaps`) no strategy statistic, return, price level, range, volatility,
  volume, zone or setup count was computed or printed, and none is in this repo. The script's output is dates, clock
  times, names and counts. The one exception is the Roll gaps section (issue #539, below): volume and the gap in ticks
  are printed only for the two reference bars of each roll, in that run, and nothing else. Nothing the script printed
  is in this repo.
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

Checked per root: trade dates expected and found, table holidays with bars, early closes the table listed but the data
ran full, short sessions not in the table, and specification mismatches. Result kept privately (Databento licence).
The table changes it led to are listed under "What changed" below; they are code, and the code is the public record.
Three consequences:

1. `assertReconciled` throws on a short session that is not in the table, and the futures pre-registration (section on
   holidays) requires it to pass on the research window. Without the entries added below it would have refused runs
   over the research window.
2. `definitionToContract` refuses a row unless its unit is the one in `UNIT_OF_MEASURE`. Databento's public definition
   example shows gold as `TRYOZ` (cited under "Public sources"), so a gold contract would have been refused.
3. The table's `holiday` kind said "closed or abbreviated: to verify". The check answered it per holiday and root; the
   answer is now the table's `open` field (below).

## What was checked

**Holidays.** For each holiday of the table and each root: closed (no bars) or an abbreviated session, and, for an
abbreviated session, the clock time of the last bar's end (US Central). Result kept privately (Databento licence). A
1-minute bar prints only when a trade happened, so "last bar ends" can be a minute or two before the real close or
halt. The two days of mourning close at 08:30 CT for ES and NQ, the time the CME notices give (cited below).

**Specifications.** Tick size, point value, unit and currency of every definition row read, against
`cmecontracts.js`. Checked; result kept privately (Databento licence). The values in `cmecontracts.js` (ES tick size
0.25, point value 50; NQ tick size 0.25, point value 20; GC tick size 0.10, point value 100; USD) are CME's published
contract specifications, `SPEC_PAGES` in that file: <https://www.cmegroup.com/markets/equities/sp/e-mini-sandp500.contractSpecs.html>,
<https://www.cmegroup.com/markets/equities/nasdaq/nasdaq-100.contractSpecs.html> and
<https://www.cmegroup.com/markets/metals/precious/gold.contractSpecs.html>. Tick value (tick size times point value) is
USD 12.50, 5.00 and 10.00.

## Public sources

The data is CME's own feed redistributed by Databento, so it is the primary evidence for session behaviour. The two
CME notices below were found through a web search on 2026-12-08 and read as search excerpts only; a direct fetch of
cmegroup.com timed out from the machine that ran this check, so open them before relying on them:

- 2018-12-05: CME Special Executive Report SER-8289 (equity products, abbreviated session closing 8:30 a.m. CT,
  reopening 5:00 p.m. CT for trade date 6 December), <https://www.cmegroup.com/notices/ser/2018/12/SER-8289.html>.
- 2025-01-09: CME Special Executive Report S-9499R (same hours),
  <https://www.cmegroup.com/content/dam/cmegroup/notices/ser/2025/01/ser-9499r.pdf>.
- Specification and unit codes: Databento's worked example for its definition schema shows `ESU6 IPNT 50.0 ... 12.500`
  and `GCZ6 TRYOZ 100.0 ... 10.000` (tick value, unit, size),
  <https://databento.com/docs/examples/instrument-definitions/contract-notional>.
- Broker notices for the day after Thanksgiving 2024 give different times for metals (times not cited here), so they
  cannot settle the GC close.

The flat-fold daily points (`futuresdaily.js`) now count an abbreviated holiday as a trade date, as the bars do, and
skip only days closed on every root; they used to skip every holiday of the table.

Not found: a CME page or notice for the other holidays that could be read here (CME's calendar page did not answer),
and any notice for the gold entry of the table that no CME notice explains. Issue #571 later read CME's own Globex
holiday schedules through their Internet Archive copies (section "Session closes from CME documents" below).

## What changed

- `cmecalendar.js`: each entry carries `roots` (the roots it applies to) and, for holidays, `open` (the roots that trade
  an abbreviated session; the others are closed). Added the two days of mourning (CME notices below) and one gold
  entry no CME notice explains (`verified: false`). 3 July applies to ES and NQ only. `expectedDayTable(from, to, root)` keeps the entries of one root, and `futuresrun.js`
  passes the root. `verified: true` for an entry whose date is in the window above and whose behaviour the data shows
  for every root it names; false outside the window, and false for the gold entry no CME notice explains.
  The early-close clock times came from this check; issue #456 put them in the table as `closes` (a CT minute per
  root), so setup detection reads them there. This document does not repeat them (licence, note at the top).
  Issue #571 replaced them with the closes CME documents state, and moved the gold entry and every close no CME
  document states out of the code (section "Session closes from CME documents" below).
- `cmecontracts.js`: `PRODUCTS[root].verified` is true for tick size, tick value and point value. New
  `rollAnchorVerified: false` when this check was first written; #499 (below) sets it true for ES and NQ.
- `cmecontinuous.js`: `UNIT_OF_MEASURE.GC` is `TRYOZ`.
- New `src/backtest/cmecalendarcheck.js` (pure checks) and `scripts/data/check-cme-calendar.js` (the command).

After the correction the check was rerun the same day on the same manifest sha256; result kept privately (Databento
licence). A clean run has every mismatch list empty, which is what `assertReconciled` (a weekday with no bars and no
entry, an unlisted short session) needs over the research window. The fee table (#436) is not part of this check and stays `verified: false`.

## Roll anchors (issue #499)

Run on **2026-12-08** on the same dataset (manifest sha256
`1b7d82c7d336375a4812c548763e0fd135b047724d9f934b1178327b8f3730e3`). Same limits as above: bars only through
`loadFuturesBars`, only before 2025-12-01 00:00 UTC, no approval id; only definition rows of contracts that expired
before that time; the script keeps the expiration instant of a definition and, per contract, the trade date of its
last bar, and prints dates, names and counts only. The same command prints this section after the calendar and
specification check.

**ES and NQ, last trading day.** The rule: the third Friday of the contract month, or the business day before it when
that Friday is a day the root is closed all day. Checked: each definition's expiration date against the rule, and each
contract's last-bar trade date against its expiration date. Result kept privately (Databento licence). On that
result `PRODUCTS.ES` and `PRODUCTS.NQ` now have `rollAnchorVerified: true`.

**GC, last trading day.** The rule: the third-last business day of the delivery month (held cycle G, J, M, Q, Z),
using the code's holiday table for the business days. Checked: each gold definition's expiration against the rule,
and each contract's last-bar trade date against it. Result kept privately (Databento licence). A 1-minute bar prints
only when a trade happened, so a thin month can stop printing before its last day; that would not move an anchor,
because the first notice day, which the run counts from, is earlier.

**GC, first notice day.** No definition field carries it, so the data cannot confirm it. What was checked:

- `firstNoticeDate` of `futuresrun.js`, applied to every held-cycle contract's expiration, equals the last business day
  of the month before the delivery month computed straight from the contract month, and is earlier than the last
  trading day. Checked over the gold definitions; result kept privately (Databento licence). The per-contract dates
  are printed by the command.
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

`PRODUCTS.GC.rollAnchorVerified` stays **false**: the anchor is a date no primary source was read for. The check
result for each root is kept privately (Databento licence).

**For the freeze PR.** ES and NQ roll counts from the data's own expiration, checked against the third-Friday rule
(result kept privately). Gold counts from a derived first notice day; the freeze text should say it is the rule's date,
secondary-sourced, and that a CME calendar page read later may replace it.

## Days of mourning and the unexplained gold entry (issue #497)

The table carries three entries that are not on a holiday rule: ES and NQ end at 08:30 CT (the time in the CME notices
below) on 2018-12-05 and 2025-01-09, and one gold entry (`verified: false`) that no CME notice explains. Each was
checked against the data; result kept privately (Databento licence). The two notices are cited as **secondary**:
CME's pages did not answer a direct fetch
from the build host, so what follows was read through web search on 2026-12-08, as excerpts and press and broker
summaries of the notices:

- 2018-12-05: CME Special Executive Report SER-8289, dated 2018-12-03 (<https://www.cmegroup.com/notices/ser/2018/12/SER-8289.html>).
  The search excerpt names the 2018-12-05 day of mourning; the 08:30 CT close of equity products and the reopening for
  trade date 6 December come from CME's press release of 2018-12-02 as quoted in the search result.
- 2025-01-09: CME S-9499R, dated 2025-01-07, replacing S-9499 of 2024-12-30
  (<https://www.cmegroup.com/content/dam/cmegroup/notices/ser/2025/01/ser-9499r.pdf>). The search excerpt says equity
  products closed after overnight trading at 08:30 CT and reopened at 17:00 CT for the 2025-01-10 trade date, and
  that metals traded a normal day.
- The gold entry: no CME notice found. Issue #571 moved it out of the code into the private calendar overlay.

Issue #571 read both notices in full through their Internet Archive copies on 2026-12-08: S-8289 (the PDF linked from
the SER page, <https://www.cmegroup.com/notices/ser/2018/12/SER-8289.pdf>, dated 2018-12-03) and S-9499R (dated
2025-01-07) each state the 08:30 a.m. CT close of U.S.-based equity products, so these two closes are now primary.

No question to the owner is open for the two notices.

## Session closes from CME documents (issue #571)

Coordinator ruling (freeze prerequisite): a session close stays in the code only when a published CME holiday or
trading-hours notice states it, cited next to the constant; every other close moves to a private calendar overlay
stored with the dataset, committed to the private records store too, and checked by its salted digest in
`eval/futures-records.sha256`. A broker notice may be cited beside a CME document, never instead
of one.

cmegroup.com answered HTTP 403 to a direct fetch on 2026-12-08, so CME's Globex holiday schedules were read from their
Internet Archive copies (web.archive.org/web/<time>/<cmegroup.com URL>): Excel schedules from 2018 to 2022, PDF
schedules for 2023, and the two Special Executive Reports. `CME_SCHEDULES` in `cmecalendar.js` lists each document
with its cmegroup.com URL, the date it prints and the dates whose closes it states; `CLOSE_RULES` holds the closes
(the table is in [cme-sessions.md](../cme-sessions.md)). Each close in the code is stated by at least one of them; in a
year whose schedule was not read, the same rule applies and the entry's `closeSources` says so. No CME trading-hours
schedule for 2024 or 2025 was found in the archive (only settlement-time notices, which give settlement times, not
halts). So every 2024 and 2025 close the code held before #571 was checked against the rule of the 2018 to 2023
schedules: a close the rule gives stays in the code, labelled rule (`closeSources`); a close only the data explains
moved to the overlay, which replaces the rule close on that date.

The closes the code no longer holds, the gold entry among them, are entries of the private overlay; their dates and
values are kept privately. Proof that the move changes nothing: the reconciled calendar of ES, NQ and GC over the
research window, before 2025-12-01, read through the guard with no approval id, computed with the code before #571
and with the code after it plus the overlay. Result: identical.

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

Counted per root: full-calendar days, days by number of RTH minutes with no bar (0, 1, 2 to 5, 6 to 15, more than 15),
and days without the prior-close bar, over RTH 08:30 to 15:00 CT (390 minutes) for ES and NQ and 07:20 to 12:30 CT (310
minutes, provisional) for GC. The counts start at 2019-05-01, the start of the research window; the 2018-12 warm-up
months are loaded but not counted. Counts kept privately (Databento licence). The rule above turned them into one value
per root, `PRODUCTS[root].maxMissingMinutes` in `src/backtest/cmecontracts.js` (code, the public record). Abbreviated days that still have RTH are checked for the prior-close bar
against their own last RTH minute; result kept privately. Days with no RTH (a closed day, or a session that ends at
08:30 CT, CME SER-8289 and S-9499R cited below) are left out.

GC has no verified RTH (P14), so no gap setup is ever built for it and its count does not decide anything today. Its
window is a stand-in so that the table has a gold row: it ends at the 12:30 CT settlement time named in
`docs/research/futures-session-model.md` and starts at 07:20 CT, the start of the old floor hours (an assumption: no
CME page for it was read). Replace it, and re-run the command, before gold gets a gap setup.

For the freeze PR: the text can cite the rule above, the values in `cmecontracts.js` and the manifest sha256; the
counts stay private (Databento licence).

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
  with no approval id, from the warm-up start 2018-12-01. The rolls dated before 2019-05-01 are warm-up rolls: they
  shift every later price too, so they are counted.
- Printed per roll: root, roll date, the reference minute's time, its distance from the roll, its distance from the last
  minute of the session the roll was decided in, the gap in ticks (old close minus new close over the tick size) and the
  two reference bars' volumes. No other price, no return, range, zone, setup or strategy statistic was printed or is here.
- Stale means more than 5 minutes before the last minute of the session the roll was decided in (fixed before the counts
  were read). The distance from the roll itself is not the test. By the session rule alone (not read from
  the data), Friday 15:59 CT to the Sunday 17:00 CT open is 2941 minutes, 60 fewer or more when a DST change falls in
  that weekend, and 15:59 CT to a weekday 17:00 CT open is 61 minutes.
- Counted per root: rolls, rolls with a zero-volume reference bar, rolls with a stale reference minute, and rolls
  whose gap is not a whole number of ticks; also the new contract's reference volume. A stale count of 0 would show
  the reference minute is recent, not that it is liquid: the last minute of a session can be thin.

**Result.** Checked; result kept privately (Databento licence). The coordinator ruled on it: the settlement rule
below (#555).

**This change makes no roll-rule change.** Whether to add a volume floor, a median over several minutes or anything
else to the reference minute is the coordinator's ruling; it is not made here.

Per-roll values and counts: kept privately (Databento licence).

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
  a large difference on every roll.
- Pass: every roll's absolute difference is at most 10 ticks for GC and at most 4 ticks for ES and NQ. A roll with no
  final settlement for either contract on that trade date is "no settlement" and does not pass; no other date was
  substituted.
- Settlement time differs from the reference minute: GC settles at 12:30 CT (1:30 pm ET, as named in `docs/research/futures-session-model.md`) and ES and NQ at 15:00 CT (the RTH close),
  while the reference minute is the last minute of the session, about 3.5 hours later for GC and about 1 hour later for
  ES and NQ. Some difference is expected and none is adjusted for.
- Printed per roll: root, roll date, trade date, the gap, the settlement spread, their difference and the result, all
  in ticks. Counts, and the maximum and the median of the absolute difference, per root. None of it is here.

**Result.** Checked; result kept privately (Databento licence). The coordinator ruled on it: the settlement rule
below (#555).

What this does not tell: the check cannot separate a settlement taken at a different time of day from a stale or thin
reference close, and this PR does not test either reading. By the ruling, the roll rule, the tolerances and the
reference minute are unchanged here, and nothing that changes a roll rule merges until the lane lead rules on the
result.

Tolerances (fixed by the rule): 4 ticks for ES and NQ, 10 ticks for GC. Per-root counts and per-roll values: kept
privately (Databento licence).

## Roll reference: the settlement rule (issue #555, freeze prerequisite)

The counts of the section above were made under the minute rule and stay as its record. The coordinator then ruled
(2026-12-08, pre-freeze) that each CME roll's gap is the final settlement spread of the decision trade date, old minus
new, with the minute rule as a counted fallback when a leg has no final settlement (rule and code:
[cme-continuous.md](../cme-continuous.md), "The roll reference"). This section describes the checks behind it; their
results are kept privately (Databento licence).

### Publication time (the assumption, and what supports it)

`settlements.csv` has no publication time, so the rule assumes a fixed one per root: GC 12:35 CT, ES and NQ 15:30 CT on
the trade date. Checked on 2026-12-08 against the raw Databento `statistics` files (their `ts_recv`), research window
only (records received and dated before 2025-12-01), for every roll of the three series from the warm-up start
2018-12-01 (the rolls of the section above). A roll fills at the next session's open, 17:00 CT.

- Checked per root and roll: whether both legs have a final settlement; whether an earlier, not-final record with the
  SAME price as the final settlement was published before the fill, and when; whether each fixed time is at or after
  the latest of those first records; and when the final-flag record itself came. Result kept privately (Databento
  licence). The rule uses the final-flag value on the evidence that the same value was public at the fixed time.
- A roll whose legs lack a final settlement takes the minute rule as a counted fallback (rule in
  [cme-continuous.md](../cme-continuous.md)); the fallback count is kept privately.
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
- **`--roll-settle`:** since #555 the roll's gap is the settlement spread, so on every roll that has one the difference
  is 0 ticks by construction; that shows only that the wiring and the fallback count are right. Per root it prints
  rolls, rolls from the settlement spread, fallbacks (minute rule) and rolls by difference. Result kept privately
  (Databento licence). A roll with no settlement still reads "not passed" in that report: it is a fallback. No
  tolerance was changed.

The same command also prints the independent check, which the rule does not make true by construction: on the rolls
that took their gap from the settlement spread, how many reference-minute gaps are within the root's tolerance of it.
These are the pass and fail counts of the #547 check above, as the reference minute and the settlements did not
change, only which of them sets the gap. Result kept privately (Databento licence).

## For the freeze PR (calendar and specifications)

No value the futures pre-registration fixes changes: tick sizes, point values and the USD tick values behind its cost
table (2 ticks is USD 25.00 for ES, 10.00 for NQ and 20.00 for GC, from CME's contract specifications cited above)
were checked against the definitions (result kept privately, Databento licence), and the holiday rule it cites
(`assertReconciled` must pass on the research window) was checked the same way. Two things the freeze text may want to mention:
a holiday the table's `open` field lists for a root is an abbreviated session, not a closed day, so that trade date's
daily bar is shorter than 23 hours
(`buildSessionBars` takes the close from `earlyCloses`, which the caller supplies; setup detection takes it from
the table, issue #456), and the gold unit
code was corrected from `OZT` to `TRYOZ`.

## Left open

- The gold close no CME notice explains is no longer in the code (issue #571): it is an entry of the private calendar
  overlay, which stays unverified.
- Gold first notice day: no definition field carries it and no CME page could be read, so it is checked against its
  own rule and one secondary source that states the same rule (section "Roll anchors"); `rollAnchorVerified` stays
  false for GC.
- Early-close clock times were not in the code when this was written. Issue #456 added them to the table as `closes`
  and `buildSetups` reads them from a reconciled calendar. Issue #571 then kept in the code only the closes the rule
  of the listed CME documents gives, and moved the others to the private calendar overlay. The overlay's closes are
  the last bar's end in the data, so a close a minute or two later than the last trade would read a minute or two
  early; re-run the script after any change.
