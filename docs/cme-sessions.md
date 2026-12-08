# CME sessions, trade dates, holidays, contract facts and the roll schedule (issue #424, part 424a)

Implements the first part of `docs/research/futures-session-model.md` for ES, NQ and GC: pure code, no data and no
network. Back-adjusted series, fills on the held contract and roll costs are part 424b; the opening gap and
first-hour setups are part 424c. Nothing here reads CME data (none is on this host). Nothing in these modules
enforces the 2025-12-01 futures boundary: they read no data. The read guard belongs to the data part (#423).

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
- Gaps are kept. A bar opens at its first trade and is never filled from the previous close. A bucket short of minutes
  is `incomplete`; inside a session that is normal, because a minute with no trade prints no record.

## Trading days, holidays and early closes (`src/backtest/cmecalendar.js`)

- Trading days come from the data: `observedSessions(bars)` lists the trade dates that have bars, with first bar, last
  bar end and minute count.
- `expectedDayTable(fromYear, toYear)` is the check on that. It lists US exchange holidays and three short days (3 July
  when 4 July is a Tuesday to Friday, the day after Thanksgiving, Christmas Eve). **Every entry is rule-derived and marked `verified: false`.** CME's calendar page
  (https://www.cmegroup.com/trading-hours.html) answered HTTP 403 to a plain request and timed out through the fetch
  tool on 2026-12-08, so no date was read from CME. Whether a listed holiday is closed or an abbreviated session, and
  each early-close time, are **to verify**.
- `reconcile(sessions, table)` reports weekdays with no bars and no table entry (`missingUnexplained`), table holidays
  that have bars (`holidaysWithBars`), and short sessions the table does (`shortListed`) or does not
  (`shortUnlisted`) list. `assertReconciled` throws on the first and the last kind, so a missing holiday is never read
  as 23 hours of missing data.

## Usage

```js
const {buildSessionBars} = require('./src/backtest/cmesessions');
const {observedSessions, expectedDayTable, reconcile, assertReconciled} = require('./src/backtest/cmecalendar');
const {frontMonthSchedule} = require('./src/backtest/cmerolls');

const {bars, outside} = buildSessionBars(minuteBars, {earlyCloses: {'2024-11-29': 12 * 60}});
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
  value 50), NQ tick 0.25 (USD 5.00, point value 20), GC tick 0.10 (USD 10.00, point value 100). These are
  `verified: false`: the CME specification pages (listed in `SPEC_PAGES`) were not readable on 2026-12-08. A mismatch
  stops the run.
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
- `contracts` must hold only the cycle to be held (ES and NQ: H, M, U, Z; GC: G, J, M, Q, Z). The next contract is
  the next one listed, so an illiquid month left in is rolled into and then out of, which doubles the roll cost 424b
  counts.
- A contract whose anchor date is past the last trade date given is never refused, because the days left are unknown:
  pass dates that reach past the last roll.
- The schedule feeds 424b ([cme-continuous.md](cme-continuous.md)), which owns the back-adjustment (the generic
  difference adjustment of #409), fills on the held contract and roll costs.
