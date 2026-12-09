# CME sessions, trade dates, holidays, contract facts and the roll schedule (issue #424, part 424a)

Implements the first part of `docs/research/futures-session-model.md` for ES, NQ and GC: pure code, no data and no
network. Back-adjusted series, fills on the held contract and roll costs are part 424b; the opening gap and
first-hour setups are part 424c. Issue #435 later checked the calendar and the specification values against the
research-window data (see "Trading days" below; results kept privately, Databento licence). Nothing in these modules enforces the 2025-12-01 futures boundary:
they read no data. The read guard belongs to the data part (#423).

## Sessions and trade date (`src/backtest/cmesessions.js`)

- Globex week: Sunday 17:00 CT to Friday 16:00 CT, with a 16:00 to 17:00 CT break Monday to Thursday.
- `tradeDate(time)` gives the date on which the minute's session ends, or `null` in the break, on Saturday, on Sunday
  before 17:00 CT and on Friday after 16:00 CT. The Sunday 17:00 CT open is Monday's.
- `sessionBounds(date, closeMinuteCt)` gives a session's open and close in UTC. It runs 23 hours, 17:00 CT the previous
  calendar day to 16:00 CT; an early close passes an earlier minute of the day.
- US Central time follows the rule in force since 2007 (second Sunday of March to first Sunday of November), so the
  17:00 CT open is 23:00 UTC in winter and 22:00 UTC in summer. A DST change falls on a Sunday 02:00 CT, before the
  open, so no session spans one.
- `buildSessionBars(minuteBars, {timeframes, earlyCloses})` builds the `5`, `15`, `60` and `1440` minute bars the
  `daily` and `hourly` presets use. Intraday bars are the existing UTC buckets of `Aggregator`: the CT hour edges are
  UTC hour edges in both seasons and a bucket never spans the break. The `1440` bar is one per trade date, with
  `time` the session open and `closeTime` its close, so it is not a UTC-day bar and it is 23 hours long (less on an
  early close). A minute outside its session is returned in `outside`, never used and never dropped silently.
- `sessionBucket(time)`, the `1D` bucket rule of the `cme` venue, throws for a minute with no trade date. The futures
  run never hands it one: before any bar reaches the engine it drops, and counts in `futures.outside_session_dropped`,
  every 1-minute bar that belongs to no session, meaning one with no trade date (the break, the weekend) or one whose
  trade date the reconciled calendar has the root closed all day (a holiday full close). The rule reads the trade date
  and the calendar, not clock times, invents no trade date, leaves minutes after an early close as they are, and is
  the same in the research and holdout windows ([futures-run.md](futures-run.md), "What the run does", step 4).
- Gaps are kept. A bar opens at its first trade and is never filled from the previous close. A bucket short of minutes
  is `incomplete`; inside a session that is normal, because a minute with no trade prints no record.

## Trading days, holidays and early closes (`src/backtest/cmecalendar.js`)

- Trading days come from the data: `observedSessions(bars)` lists the trade dates that have bars, with first bar, last
  bar end and minute count.
- `expectedDayTable(fromYear, toYear, root, overlay)` is the check on that. It lists US exchange holidays and short
  days (3 July when 4 July is a Tuesday to Friday, the day after Thanksgiving, Christmas Eve and two national days of
  mourning), plus the entries of the private overlay (below). Each entry has `roots` (the roots it applies to; 3 July is
  ES and NQ only) and a holiday has `open`, the roots that trade an **abbreviated** session on it (the rest are
  closed); which holidays are abbreviated for which root is that field, in the code. Issue #435 checked every entry
  against the research-window bars and the definitions; the method and the public sources are in
  [research/cme-calendar-check.md](research/cme-calendar-check.md), which also says how to rerun the check
  (`node scripts/data/check-cme-calendar.js --data data/cme`); its results are kept privately (Databento licence).
  `verified` is true for an entry the check confirmed in trade dates 2018-12-03 to 2025-11-28 and false outside it,
  and false for an overlay entry. CME's calendar page (https://www.cmegroup.com/trading-hours.html) still answers
  HTTP 403 and times out, so no date was read from it.
- **Session closes come from CME documents (issue #571).** Each entry carries `closes`, the session close of each root
  it applies to as a CT minute, and `closeSources`, where each close comes from. Every close in the code is the rule of
  `CLOSE_RULES` in `cmecalendar.js`, the pattern the listed CME Globex holiday schedules and Special Executive Reports
  state. `CLOSE_RULES` holds the rules, and `CME_SCHEDULES` lists each document (URL, the date it prints, and the dates
  whose closes it states):

  | Day | ES and NQ (CT) | GC (CT) | CME documents |
  |---|---|---|---|
  | Holiday halt: Martin Luther King Jr., Presidents, Memorial, Juneteenth, Independence, Labor, Thanksgiving Day | 12:00 | 12:00 to 2021, 13:30 from 2022 | Globex holiday schedules 2018 to 2023 |
  | Day after Thanksgiving | 12:15 | 12:45 | Thanksgiving schedules 2018, 2020 to 2023 |
  | Christmas Eve | 12:15 | 12:45 | Christmas schedules 2018 to 2020 |
  | 3 July (4 July a Tuesday to Friday) | 12:15 | full session (no entry) | Independence Day schedules 2019 and 2023 |
  | Good Friday on a US jobs-report day (2021-04-02, 2023-04-07) | 08:15 | closed | Good Friday schedules 2021 and 2023 |
  | National day of mourning (2018-12-05, 2025-01-09) | 08:30 | not in the entry (ES and NQ only) | SER-8289 (2018-12-03), SER-9499R (2025-01-07) |

  `closeSources[root]` is the URL of the document that states the close for that date. On any other date (a 2018 to 2023
  holiday whose schedule was not read, and every unlisted date from 2024, including the years after the research window,
  which stay `verified: false`), the same rule applies and the source is the rule label (`RULE_SOURCE`). A close neither
  a listed document nor the rule gives is an entry of the private overlay (below). cmegroup.com answered HTTP 403 to the
  machine that checked these, so each document was read on 2026-12-08 from its Internet Archive copy; the URLs in the
  code are cmegroup.com's own. A secondary source (a broker notice) never keeps a close in the code.

## Private calendar overlay (issue #571)

A session close that no CME document states is not in the code. It is an entry of a private overlay file stored
**with the dataset**, outside the repository: `<dataset>/calendar-overlay.json`. The file is not one of the dataset
manifest's files, so adding it does not change the manifest or its sha256. The same file is also a record of the
private records store ([futures-holdout.md](futures-holdout.md), "Where the T28 records live"), committed there as
`calendar-overlay.json`, so the public records hash file `eval/futures-records.sha256` lists it like every other
record: the line `<salted sha256>  calendar-overlay.json`, where the digest is `sha256(<salt> "\n" <file bytes>)` with
the store's `records.salt`. Without the salt the line discloses no value; the overlay's dates, closes and reasons never
enter the repository, its PRs or its issues.

Schema (`cme-calendar-overlay/1`):

```json
{"format": "cme-calendar-overlay/1",
 "entries": [{"root": "GC", "date": "YYYY-MM-DD", "closeMinuteCt": 600, "reason": "why, and the source looked for"}]}
```

Each entry has exactly `root` (ES, NQ or GC), `date` (a real Monday to Friday trade date), `closeMinuteCt` (a whole CT
minute from 1 to 959) and `reason` (non-empty). One entry per root and date. An entry on a date with no table entry adds
an `early` entry for its root (`verified: false`); on a table date it sets that root's close, and adds the root when
the entry left it out. It may replace a rule close only on a date no listed CME document covers; on a covered date, or
for a root a holiday closes, it is refused (`OVERLAY_CONFLICT`).

`loadCalendarOverlay(dataset, {recordsDir})` finds the store (`recordsDir`, else `FUTURES_RECORDS_DIR`), checks its
shape as every records command does (`checkShape` in `recordsstore.js`: mode 0700, a git repository with no remote,
outside this repository) and reads its salt. It then reads the dataset's copy of the overlay, computes its salted digest
with the records code (`saltedDigest`) and compares it with the line for `calendar-overlay.json` in
`eval/futures-records.sha256`, before it parses the file; then it checks the schema. Refusals, each with its own `code`
(a `CalendarOverlayError`), naming the file and never a value:

| Code | Cause |
|---|---|
| `OVERLAY_NO_STORE` | No store is named, or it fails the shape check, or it has no valid `records.salt` |
| `OVERLAY_UNRECORDED` | The records hash file cannot be read, is not in the records format, or lists no `calendar-overlay.json` |
| `OVERLAY_MISSING` | The dataset has no readable `calendar-overlay.json` |
| `OVERLAY_HASH` | The salted digest of the dataset's copy differs from the one the hash file lists |
| `OVERLAY_INVALID` | Not the schema above |
| `OVERLAY_CONFLICT` | An entry replaces a close a CME document states for that date, or opens a root a holiday closes |
 Who loads it: the futures run (`loadSeries` in `futuresrun.js`, before any bar is read), the holdout command (before
the read opens, so a refusal spends nothing), and `scripts/data/check-cme-calendar.js` (`--records-dir`). All take the
dataset directory they already have; the holdout uses the frozen dataset's overlay, checked against the store the read
is logged to (its `--records-dir`; inside the read, `loadSeries` takes that store from the open grant). The table
functions take only a `loadCalendarOverlay` result. A direct call of `reconciledCalendar` on real data must pass
`{overlay}`; without it a
short session only the overlay lists is refused as an unlisted short session.

Tests: inside a Jest run only, `FUTURES_RECORDS_DIR` is ignored and the folder `FUTURES_OVERLAY_TEST_RECORDS` names
(`setupTests.js` sets it to `__tests__/fixtures/overlay-records/`: a synthetic salt and hash file) gives the salt when
no store is named, and the default hash file. Every synthetic dataset carries the synthetic overlay
`__tests__/fixtures/calendar-overlay.synthetic.json`, whose dates and closes are invented. No test, synthetic set or
fixture needs the real overlay or a real store. Outside Jest the variable is ignored.

To change the overlay: edit the file in the dataset directory, copy it into the store as `calendar-overlay.json` and
commit it there, then publish the hashes (`npm run eval:futures-records -- --records-dir <records-dir> --write`) in a
public PR (the hash file only). A run refuses (`OVERLAY_HASH`) until the dataset's copy matches the published line.
Roll back by restoring the previous file in both places (the store keeps it in its history; never rewrite that
history) and publishing again.
- `reconcile(sessions, table)` reports weekdays with no bars and no table entry (`missingUnexplained`), table holidays
  that have bars (`holidaysWithBars`), and short sessions the table does (`shortListed`) or does not
  (`shortUnlisted`) list. `assertReconciled` throws on the first and the last kind, so a missing holiday is never read
  as 23 hours of missing data.

## Usage

```js
const {buildSessionBars} = require('./src/backtest/cmesessions');
const {observedSessions, expectedDayTable, reconcile, assertReconciled} = require('./src/backtest/cmecalendar');
const {frontMonthSchedule} = require('./src/backtest/cmerolls');

const {bars, outside} = buildSessionBars(minuteBars, {earlyCloses: {'2024-11-29': 12 * 60}}); // invented close
const sessions = observedSessions(minuteBars);
assertReconciled(reconcile(sessions, expectedDayTable(2019, 2025)));
const schedule = frontMonthSchedule({
    tradeDates: sessions.map((s) => s.tradeDate),
    volumes: {'2024-03-04': {ESH4: 900, ESM4: 80}},   // volumes[tradeDate][symbol]
    contracts: {ESH4: {lastTradeDate: '2024-03-15'}, ESM4: {lastTradeDate: '2024-06-21'}},
});
```

Run the tests with `npx jest __tests__/backtest.cme.unit.test.js`.

## Contract facts and fees (`src/backtest/cmecontracts.js`)

- `readContractFacts({symbol, tickSize, tickValue})` is the minimal shape this module asks of the `definition` record
  (`tickValue` is the USD value of one tick). #423 defines the converter; when it merges, its definition output
  should map onto these three fields, and nothing else here depends on its format. Point value is derived.
- `checkFacts` and `assertFacts` compare a definition with the specification values: ES tick 0.25 (USD 12.50, point
  value 50), NQ tick 0.25 (USD 5.00, point value 20), GC tick 0.10 (USD 10.00, point value 100). Source: CME's
  contract specifications (`SPEC_PAGES`):
  <https://www.cmegroup.com/markets/equities/sp/e-mini-sandp500.contractSpecs.html>,
  <https://www.cmegroup.com/markets/equities/nasdaq/nasdaq-100.contractSpecs.html> and
  <https://www.cmegroup.com/markets/metals/precious/gold.contractSpecs.html>. They are `verified: true` for tick size,
  tick value and point value: issue #435 checked them against the research-window definition rows (result kept
  privately, Databento licence). Issue #499 checked the roll anchors: `rollAnchorVerified` is true for ES and NQ and
  stays false for GC (first notice day, secondary source only; docs/research/cme-calendar-check.md). The CME
  specification pages were not readable from the build host on 2026-12-08. A mismatch stops the run.
- Fees (issue #436): `FEES` holds a per-side USD figure per root, read on 2026-12-08, including a clearing
  assumption. Sources, conditions and what is not included are in [cme-continuous.md](cme-continuous.md#fees).
  `perSideFee` still refuses a table entry whose `usdPerSide` is null.

## Front-month roll schedule (`src/backtest/cmerolls.js`)

- `frontMonthSchedule({tradeDates, volumes, contracts, refuseDays})` returns the held contract per trade date and the
  rolls. The volume rule is the one in the session model: decide at a session's close, effective at the next open, roll
  to the next contract by last trading day when its volume in the session just ended is higher, never roll back.
- A contract is never held on one of its last `refuseDays` trade dates (default 5, a design default that is untested;
  with 5, the fifth-from-last trade date is the first one refused),
  counted back from the last trading day (ES, NQ) or the first notice day (GC; to verify). If the volume rule has not
  rolled by then the roll is forced. A refusal throws `ExpiryError` from `datedfutures.js`.
- With no `initial`, the first held contract is the volume leader of the first trade date among the contracts with at
  least `refuseDays` trade dates left after that date (an expiring leader is skipped; issue #560). It reads that
  date's own session volume, known only at the close: a one-session look-ahead on the start contract alone, as no
  earlier session is loaded. With none left, it refuses with `CONTRACT_EXPIRING`.
- `contracts` must hold only the cycle to be held (ES and NQ: H, M, U, Z; GC: G, J, M, Q, Z). The next contract is
  the next one listed, so an illiquid month left in is rolled into and then out of, which doubles the roll cost 424b
  counts.
- A contract whose anchor date is past the last trade date given is never refused, because the days left are unknown:
  pass dates that reach past the last roll.
- The schedule feeds 424b ([cme-continuous.md](cme-continuous.md)), which owns the back-adjustment (the generic
  difference adjustment of #409), fills on the held contract and roll costs.

## Opening-gap and first-hour setups (`src/backtest/cmesetups.js`, part 424c)

Implements rules 5.1 to 5.7 of `docs/plans/ota-core-alignment.md` at the defaults of its section 7 (P11 to P16, P20).
Rule 5.8, the professional gap, is off (P16) and has no code. This module detects and exposes; it never scores, sizes
or places an order. The `ota` mode (#421) reads it, and the 8-point score test, the resting-limit check and the
market order of rule 5.6 stay there.

- **RTH.** ES and NQ run 08:30 to 15:00 CT (coordinator ruling 2026-12-08: this matches the 16:00 ET cash-index
  close; there is no 15:15 CT option). `rthWindow(root, date, closeMinuteCt)` gives the UTC window, converted with
  the session calendar, so it is 14:30 to 21:00 UTC in winter and 13:30 to 20:00 UTC in summer. **GC has no verified
  RTH, so no gap setup is ever produced for it** (P14): `buildSetups` returns an empty list.
- **Prior close and open (rule 5.3).** The prior close is the close of the last 1-minute bar that ends at or before
  the RTH close of the previous trade date that has RTH bars. A date the calendar lists closed for the root, or a
  date whose session ends at or before 08:30 CT, is skipped, so the Tuesday after a closed Monday gaps from Friday. A
  weekday the calendar says has RTH but the data does not (a hole) is not skipped: the next date has no gap
  (`gapSkipped` `'prior-day-missing'`, below). An early close uses its own last bar. The open is
  the open of the first 1-minute bar at or after 08:30 CT, so with no 08:30 bar it is the 08:31 bar's open.
- **Gap (rule 5.4).** `gap = open - priorClose`; it is `UP` at `gap >= minGapAtr x ATR`, `DOWN` at the mirror, else
  none (`minGapAtr` is 0.25, P12, an assumption). With no ATR (null, 0) there is no direction. `dailyAtrBefore(daily,
  date)` gives the simple ATR(14) of the `1440` bars of earlier trade dates, and null with fewer than 14; the caller
  supplies it through `atrBefore`, so nothing here picks a bar the strategy has not seen.
- **Fade candidate (rule 5.5).** `gapCandidate(setup, {zones, trend, allowed})` returns a sell for a gap up whose open
  is inside a supply zone (lines inclusive, either order) and the mirror buy. `allowed.SELL` and `allowed.BUY` are the
  trade-matrix answers (rule 4.3), passed in. A sell needs a DOWN, STRONGDOWN or SIDEWAYS trend, a buy UP, STRONGUP or
  SIDEWAYS (STRONGUP and STRONGDOWN count as UP and DOWN, coordinator ruling 2026-12-08); any other value, an unknown trend included, gives none. The record carries `orderTime`, the start of the
  bar after the open bar (08:31 CT with an 08:30 bar), which is the fill time of a market order in rule 5.6.
- **First hour (rule 5.7).** `firstHour` holds the open, high, low and close of the 08:30 to 09:29 CT bars.
  **No look-ahead:** `availableFromMs` is 09:30 CT, and `firstHourAt(setup, barTime)` returns null for any bar that
  starts before it. Bars at or after 09:30 CT never enter the value. `isFirstHourFill(fillMs)` is true for a fill at
  or after 08:30 and before 09:30 CT, which is how a trade records `firstHour`; the default mode only records it.
- **A reconciled calendar is required (issue #456).** `buildSetups(minuteBars, {root, atrBefore, calendar})` takes the
  result of `reconciledCalendar(sessions, root, {from, to})` from `cmecalendar.js`: the holiday and early-close table
  of the root checked against the data's own trade dates (`assertReconciled`). It throws when a weekday has no bars and
  no table entry, or a session is short and not in the table, so an abbreviated or holed day cannot pass as a normal
  one. The session close of each date comes from the table (`closes`, a CT minute per root), never from the caller:
  `earlyCloses` is refused. A bar on a date the calendar's data does not have, or on a date the table lists closed for
  the root, is refused too. A calendar made by hand is refused (`isReconciledCalendar`). The futures run builds one
  from the trade dates it loaded.
- **Holidays and early closes.** Section 5 gives a holiday no behaviour, so none is added: a trade date with no RTH
  bars has no record. An abbreviated session moves the RTH close (and so the next date's prior close) to its table
  close. A session that closes at or before 08:30 CT leaves no RTH; a close between 08:30 and 09:30 CT would keep the
  gap and give no first-hour range (`firstHourFlag` `'early-close'`); that case is tested on `firstHourOf` directly.
  The closes are the `closes` of the calendar table: the ones CME holiday schedules and notices state (above, issue
  #571), and on real data the entries of the dataset's private calendar overlay. An entry outside the checked window
  stays `verified: false`; each record says so in `calendarVerified`.
- **The prior close is the true RTH close.** Each record carries `priorCloseTime` (the start of the bar the prior close
  comes from), `priorRthMinutes` (the RTH bars the prior date had) and `priorRthExpectedMinutes` (390 on a full day,
  fewer on an abbreviated one). When the prior RTH is truncated or holed (more than `maxMissingMinutes` missing) the
  date has **no gap**: `gap` and `gapDirection` are null and `gapSkipped` is `'prior-rth-incomplete'`. Whatever the
  allowance, a prior day without the bar of its last RTH minute (14:59 CT on a full day) also gives no gap
  (`'prior-close-bar-missing'`, coordinator ruling 2026-12-08). `maxMissingMinutes` is one value per root, in
  `PRODUCTS[root].maxMissingMinutes` (issue #513): the smallest that keeps 95% of the research window's full-calendar
  days, 0 for ES, NQ and GC (rule and method in [research/cme-calendar-check.md](research/cme-calendar-check.md); the
  counts are kept privately, Databento licence). `buildSetups`
  alone defaults to 0. When the calendar has RTH on a weekday between the prior record and this one and the data has no RTH bar that day, the
  prior close is not from the previous session and `gapSkipped` is `'prior-day-missing'`. A real minute with no trade
  also prints no bar, so a quiet minute counts as a hole at 0; raise `maxMissingMinutes` only with a reason
  written down (the rule of issue #513 set 0 for the research window). The record also carries its own `rthMinutes`,
  `rthExpectedMinutes`, `abbreviated` (the close is before 16:00 CT) and `closeMinuteCt`.
- **A partial first hour has no first-hour setup.** `firstHour` is null, and `firstHourFlag` says why, when the RTH
  ends before 09:30 CT (`'early-close'`), the first bar is after 08:30 CT (`'late-open'`) or more than
  `maxMissingMinutes` of the 60 minutes have no bar (`'missing-bars'`). `firstHourMinutes` is the bars it had.
- **Late open (coordinator ruling 2026-12-08).** A trade date whose first RTH bar starts after 08:35 CT has no gap
  setup: `lateOpen` is true, `gapDirection` is null and `gapCandidate` gives none. A first bar at 08:35 CT exactly
  still counts. The date keeps its record, its first hour and its close, so the next date's prior close is unchanged.
- **Limits.** Minutes with no trade print no record, so a quiet open can be late; past 08:35 CT that day has no gap
  setup.

```js
const {buildSetups, dailyAtrBefore, gapCandidate, firstHourAt} = require('./src/backtest/cmesetups');
const {observedSessions, reconciledCalendar} = require('./src/backtest/cmecalendar');
const {bars} = buildSessionBars(minuteBars, {timeframes: [1440]});
const calendar = reconciledCalendar(observedSessions(minuteBars), 'ES');
const list = buildSetups(minuteBars, {root: 'ES', calendar, atrBefore: (d) => dailyAtrBefore(bars[1440], d)});
const gap = gapCandidate(list[5], {zones, trend: 'DOWN', allowed: {SELL: true, BUY: false}});
```
