# CME futures run (issue #458)

`npm run backtest` replays one CME futures root (ES, NQ or GC) when its config has `cmeFutures`. The run joins the
merged pieces of [cme-sessions.md](cme-sessions.md), [cme-continuous.md](cme-continuous.md) and the futures read guard
([futures-read-guard.md](futures-read-guard.md)), and reuses the two-price-space connector of the Deribit dated run
([dated-futures.md](dated-futures.md), "Running it"). Code: `src/backtest/futuresrun.js`. What a futures test runs is
fixed by [the futures pre-registration](go-no-go/preregistration-futures.md); this page says how the code meets it.
Backtest only: nothing places an order or talks to an exchange.

```json
{
  "family": "fsd-es-daily",
  "purpose": "ES daily preset, research window",
  "cmeFutures": {"dataset": "data/cme", "root": "ES", "feePerSideUsd": 2.30},
  "from": "2019-05-01",
  "to": "2025-12-01",
  "timeframes": "daily",
  "broker": {"fillRule": "trade_through", "sameBarMode": "pessimistic", "restingGapFill": "limit",
             "slippageTicks": 2},
  "startingEquity": 1000000,
  "scoreMode": "ota"
}
```

This shows the config's keys over the whole research window. The pre-registered runs are the walk-forward's windows,
each at most 12 months (below): do not run one `ota` replay over the six years. What a run and a whole walk-forward cost
is under "Cost of an `ota` run".

## The config

- `cmeFutures.dataset` is the folder `scripts/data/fetch-databento-futures.js` wrote (its top-level `manifest.json`,
  `definitions.csv` and `<ROOT>/<CONTRACT>/` folders, a contract name such as `ESZ2018`; see cme-futures-data.md).
  `cmeFutures.root` is `ES`, `NQ` or `GC`.
- Costs are stated, never defaulted: `cmeFutures.feePerSideUsd` (USD per contract per side, on every fill) and
  `broker.slippageTicks` are required. The pre-registered values (section 5) are ES and NQ 2.30, GC 2.55, 2 ticks;
  `PREREGISTERED_COSTS` in `futuresrun.js` holds them and a test checks them against the document. `FEES` in
  `cmecontracts.js` (2.28 for ES) is not used by a run. The doubled-cost run passes 4.60 (5.10) and 4 ticks.
- `startingEquity` is the deposit in USD (the pre-registration uses 1,000,000 per cell).
- The instrument is `<ROOT>-DATED`, the continuous series of the held contract, on venue `cme`.
- Refused: `data`, `datedFutures`, `instrumentSpec`, `startingEquityBTC`, funding (`fundingHistory`,
  `broker.fundingRate8h`), rate fees (`broker.makerFee`, `broker.takerFee`), the filters that read a price ratio or a
  return volatility (`slowTrendGate`, `fundingFilter`, `minRiskCostMultiple`, `metaLabel`, `riskSizing`), legacy
  sizing, any strategy but `zones`. The `ota*` keys need `scoreMode: 'ota'` (checked when the config loads).
- A futures run is not part of a portfolio. It can be a walk-forward's `base` (below).

## What the run does

1. **Reads only the research window.** A range whose end is after 2025-12-01 00:00 UTC (the futures holdout) is
   refused (`HOLDOUT`) before any manifest is opened. Every contract's bars are read with `loadFuturesBars` and no
   approval id, so the guard would refuse a read past the boundary too. The holdout read is #441's command, not this.
2. **Checks the data.** The dataset manifest lists a sha256 for `definitions.csv` and for each contract manifest; a
   file that differs is refused (`SHA_MISMATCH`), and `loadBars` checks each CSV against its contract manifest. The run
   records the dataset manifest's sha256 (`data.manifest_sha256` in the run manifest and the trial record) and the
   sha256 of every file it read (`data.files`).
3. **Reconciles the calendar.** The trade dates with bars, for every session wholly inside the load range, must pass
   `assertReconciled` against the calendar table of `cmecalendar.js`: a weekday with no bars and no table entry, or an
   unlisted short session, stops the run (pre-registration section 2). Weekdays before the first or after the last
   trade date with bars count too, so data that starts late or ends early inside the range is refused (`CALENDAR`).
   The table's dates were checked against the research-window data (method in
   [research/cme-calendar-check.md](research/cme-calendar-check.md); results kept privately, Databento licence); an
   entry outside that window is `verified: false`, and each setup record says so in `calendarVerified`. Its session
   closes are the ones CME holiday schedules and notices state; a close no CME document states comes from the
   dataset's private calendar overlay, loaded and checked against its salted digest in the records hash file (the
   store's salt, so the run needs the private records store, named by `FUTURES_RECORDS_DIR`; inside the holdout read,
   the store of its `--records-dir`) before any bar is read. A walk-forward's `--records-dir` names where its records
   go and does not reach this check: set `FUTURES_RECORDS_DIR` to the same store. Refusals: `OVERLAY_NO_STORE`,
   `OVERLAY_MISSING`, `OVERLAY_HASH` and the other codes in
   [cme-sessions.md](cme-sessions.md#private-calendar-overlay-issue-571).
4. **Drops every bar that belongs to no session (issue #593).** Before the schedule, the series and the engine, every
   1-minute bar of every contract read is dropped when it has no trade date (`tradeDate` is `null`: the daily break,
   the weekend) or when its trade date is one the reconciled calendar (`reconciledCalendar`, with the overlay) has the
   root closed all day (`isClosed`: a holiday full close). The rule is keyed on the trade date and the calendar, never
   on a clock time, and no bar is given a trade date it does not have. A minute after an early close keeps its trade
   date and is not dropped here. The drops are counted in the run manifest (`futures.outside_session_dropped`). The
   rule is the same for every load: walk-forward training and test runs, the doubled-cost re-run, the report's second
   load and the holdout command (there is no window-specific branch). Before it, one real bar stamped inside the daily
   break was enough to stop a run with a `1D` timeframe (`sessionBucket` threw).
5. **Picks the held contract.** Contracts of the held cycle (ES and NQ H, M, U, Z; GC G, J, M, Q, Z) from
   `definitions.csv`, each checked by `definitionToContract`. `frontMonthSchedule` rolls on volume at a session's close,
   effective at the next open, never back, and never holds a contract on its last 5 trade dates, counted from the last
   trading day (ES, NQ: the CT date of the definition's expiration) or from first notice day (GC: the last business day
   of the month before the contract month, rule-derived from the same holiday table: to verify).
6. **Builds the series.** `continuousSeries` back-adjusts each roll by the final settlement spread of its decision
   date (issue #555; `settlements.csv` read through `loadFuturesSettlements` with the bars' range), or by the
   reference-minute gap when a leg has no final settlement (counted in `futures.roll_reference`); no look-ahead (see
   [cme-continuous.md](cme-continuous.md), "The roll reference"). Raw CME prices and settlements are on the tick grid,
   so the gaps are whole ticks; the offset is still cut to ticks as in the dated run. Zones,
   signals and every decision read the adjusted series. Orders, fills, sizing and costs use the held contract's raw
   prices (the #432 rule).
7. **Rolls at the next open.** At the first bar of the new contract the open position is closed on the old contract at
   its first open at or after the roll (the session open), and reopened on the new contract at its open, as two fills
   priced by `rollFills`: each moved `slippageTicks` against the trader and charged `feePerSideUsd` per contract.
   Resting stops and targets keep their distance: they move to the new contract by the roll difference. If the old
   contract has no bar in that minute, its reference close is used and `futures.rolls[].fill_from_source` says
   `reference_close`. Flat at a roll, nothing is booked.
8. **Daily bars are trade dates.** The `cme` venue builds the `1D` bar from 17:00 CT to 16:00 CT
   (`sessionBucket`); intraday bars are UTC buckets, whose edges are CT hour edges.

## Tick grid (issue #495)

The engine rounds every price it computes with the tick of the instrument it trades, which on a futures run is the
root's own: ES and NQ 0.25, GC 0.10 (`runSpec`, from `cmecontracts.js`; source: CME's contract specifications: <https://www.cmegroup.com/markets/equities/sp/e-mini-sandp500.contractSpecs.html>,
<https://www.cmegroup.com/markets/equities/nasdaq/nasdaq-100.contractSpecs.html> and
<https://www.cmegroup.com/markets/metals/precious/gold.contractSpecs.html>). The engine reads it through the connector's
instrument spec (`TradingLogic.getTickSize`), the same spec the broker checks orders against, so the two cannot
differ. A limit entry is the zone's line, a bar price of the adjusted series; that series is raw plus a whole number
of ticks, so the entry is on the grid whenever the raw bars are. Stops, targets, partial targets and trailing stops
are rounded to the tick. A confirmation or gap entry is a market order, at no price.

**Every order passes one more rounding before the broker (issue #521).** The engine does not round a limit entry
(`exits.limitEntry` adds `entryOffsetTicks`, which need not be whole ticks), and a breakeven stop sits on the planned
entry, which a confirmation or gap entry takes from a bar close or the RTH open. So the futures connector
(`FuturesConnector._onTick`, the one door every `placeOrder` and `editStopOrder` goes through) rounds the price to the
root's tick the trader's conservative way, by order type: a buy limit down, a sell limit up, a buy stop up, a sell stop
down (a stop moves away from the market). A price already on the grid, a market order and a price that is not a number
pass unchanged. The order's label keeps the price the engine planned. A BTC run never reaches this code: it is the
futures connector's, and its prices and results are unchanged. `__tests__/backtest.futuresrun.rounding.unit.test.js`
pins the limit entry, the stop, the target, the confirmation entry and the gap entry on ES, NQ and GC. The first hour
is a column of the report (`isFirstHourFill`), not an order, so it has no price to round.

On GC, a whole number of 0.10 ticks is given as its decimal (99.6, not 99.60000000000001), in the engine
(`exits.ticksToPrice`) and in the connector's conversion between the two price spaces (`onGrid`). ES and NQ ticks are
binary fractions and multiply exactly.

The run counts the orders whose price the connector moved to the grid, by part of the bracket (`summary.rounded`,
issue #528): `limit` (a resting entry), `stop`, `target`, `stop_edit` (a stop moved after it was placed, which is where
a confirmation or gap entry shows, as its own order is a market order) and `other` (a partial target). A price already
on the grid is not counted, so a run whose prices all start on the grid reports zeros. The counts are in the run
manifest only: the trades, the ledger and the order requests are unchanged.

The run counts the orders the broker refused (`summary.refusals`, [backtest.md](backtest.md), "Refused orders"), and
**fails** (`OFF_GRID`) when any order price was refused as off the grid, an entry or any other order, or a stop edit
was. The check runs after the window's replay, so the window costs its full replay before it fails.
`requests.json` and `rejections.json` are written first; no manifest is, the run gets `error.json` and a `failed`
trial record, so a walk-forward over it stops at that window. A futures run is scored only when every order it
asked for was on the grid. The test that a 0.25 grid on GC is caught is in
`__tests__/backtest.futuresrun.tickgrid.unit.test.js`.

## Money

The contracts are linear and settle in USD. The broker's unit is one dollar per point: one contract is `pointValue`
units (ES 50, NQ 20, GC 100; source: CME's contract specifications, the pages cited under "Tick grid"), so `amount` in the ledger is contracts times the point value, P&L is `amount` times the
price change in USD, and the size step is one contract (sizing rounds down to whole contracts, T28a rule 6.4). The
engine sizes from the per-contract fee shown as a share of the notional at the last raw close, which is the fee to
within the stop's distance over the price. There is no funding. The account is marked at the held contract's raw
close.

## The run manifest

`futures` lists every roll of the replay (effective time, contracts, reference time, gap, the prices the two fills were
priced at and where the old one came from, position, fee, slippage and cost in USD), the totals, the rolls before the
replay and the schedule's roll decisions. `futures.roll_reference` gives the roll reference rule of the loaded series
(issue #555): the assumed publication time, the number of rolls, how many took their gap from the final settlement
spread and how many fell back to the minute rule, with the dates and the contract that lacked a settlement.
`futures.outside_session_dropped` is the number of 1-minute bars of the run's root (all contracts read over the load
range) dropped because they belong to no session (step 4); 0 when none was. It is a count only. `data.files`
lists `settlements.csv` with its sha256. The report reads the held contract's raw bars over the run's own load range
(so its schedule is the run's) and prints a futures caveat.

## Walk-forward

`npm run backtest:walkforward` takes a `base` with `cmeFutures`
([backtest-walkforward.md](backtest-walkforward.md)). Every window is one run of the backtest command, so it is a trial
in the ledger whose record carries the instrument (`ES-DATED`), venue `cme`, the dataset manifest sha256 and the fee per
contract. The pre-registered layout (section 4) is:

```json
{
  "family": "fsd-es-daily",
  "base": {"cmeFutures": {"dataset": "data/cme", "root": "ES", "feePerSideUsd": 2.30}, "timeframes": "daily",
           "broker": {"fillRule": "trade_through", "sameBarMode": "pessimistic", "restingGapFill": "limit",
                      "slippageTicks": 2},
           "startingEquity": 1000000, "scoreMode": "ota"},
  "from": "2019-05-01", "to": "2025-12-01", "mode": "rolling", "trainMonths": 12, "testMonths": 3,
  "selection": "profit_score", "minTrainTrades": 30, "minTrainExpectancyR": 0, "maxCandidates": 4,
  "grid": {"otaTimeMaxBars": [6, 3], "stopBufferAtr": [0.1, 0.25]}
}
```

That gives 22 folds; fold 1 trains 2019-05-01 to 2020-05-01 and tests to 2020-08-01, fold 22 tests 2025-08-01 to
2025-11-01 (a test checks it). This example shows the layout only; the six configs that will be run, with every key
of sections 1 to 5, are in `backtests/futures-sd/` (`fsd-<root>-<preset>.walkforward.json`, #440, F8). A unit test
parses the pre-registration and checks every config against it.

- Folds start at 00:00 UTC on the first of a month. An edge can fall inside a Globex session; a trade belongs to the
  window in which it enters.
- `to` may not pass 2025-12-01. A candidate that sets an `ota*` key on a score mode other than `ota` is refused when
  the config loads.
- Before any trial is written the command checks that the dataset reaches back to the first window's load start: the
  engine's warm-up start less four days (a weekend and a holiday). The calendar check runs over that whole range, so
  the dataset must start on or before it.
- `metrics.json` adds `futures` (the root, the instrument and the dataset manifest sha256 every window read). A
  window that reads a different dataset from the windows before it stops the walk-forward there (`DATA_CHANGED`):
  `progress.json` says `failed` and no result file is written. There is no funding, so no funding warning.
- The doubled-cost re-run (`npm run backtest:walkforward-costs2x`) takes a futures walk-forward: it doubles
  `cmeFutures.feePerSideUsd` and `broker.slippageTicks` (ES and NQ 4.60 and 4 ticks, GC 5.10 and 4 ticks) and changes
  nothing else; `costs2x.json` records them ([backtest-walkforward.md](backtest-walkforward.md), "The doubled-cost
  run").

## Opening-gap and first-hour setups (T28a section 5)

Under `scoreMode: 'ota'`, an ES or NQ run also takes the opening-gap fade of T28a rules 5.5 and 5.6, with the
parameters of the pre-registration (section 3): P11 the gap from the prior RTH close to the RTH open, P12 at least 0.25
times the daily ATR(14), P13 not against the ITF trend, P14 none for GC, P20 RTH 08:30 to 15:00 CT, P22 a market order
at any score of 8 or more. `cmesetups.buildSetups` reads the setups from the series the engine sees (adjusted prices)
and its trade-date daily bars; the run keys them by `orderTime`, the close of the 08:30 CT bar. They are built only for
an `ota` replay (`loadSeries` takes `setups`, `prepare` takes `scoreMode`): any other run, and the report's second load
of the held contract's bars, builds none (issue #481). The run passes the reconciled calendar of the root (the table
checked against the loaded trade dates), so session closes come from the table. A date whose prior RTH is truncated or
holed has no gap, and a date with a partial first hour has no first-hour range (`gapSkipped`, `firstHourFlag`;
[cme-sessions.md](cme-sessions.md)).

- After every 1-minute bar the runner asks the engine (`onMinuteClose`). Only the futures connector offers setups
  (`getGapSetup`), so no other run calls it. A setup is offered once, at its `orderTime`: never later in the day.
- The engine fades a gap up into an LTF supply zone that holds the open, or a gap down into demand, when the trade
  matrix allows the side and the ITF trend is not against it (`cmesetups.gapCandidate`; a strong trend counts as up or
  down). The bracket is the spec plan with a market entry planned at the open: the stop of rule 6.1 beyond the distal
  line, the 3:1 check and the 3R target from the open. It must score at least `otaConfirmMinScore` (8). It is sent at
  once and fills at the next bar's open (the 08:31 CT bar), under the usual market-entry checks (instrument free,
  price within `confirmationMaxSlipR` of the plan). A bracket of the same zone pair already on the exchange stops it.
- A setup on a late open (the first RTH bar after 08:35 CT) has no gap direction (#457). There is no professional gap
  (P16).
- **First hour (rule 5.7, P15 `record`).** `tradelog.csv` of a futures run, and the walk-forward's `trades.csv`, add
  `first_hour`: true when the entry filled from 08:30 to before 09:30 CT on its trade date. It decides nothing. GC has
  no RTH, so it is empty there. A futures walk-forward writes the column in `trades.csv` even when no out-of-sample
  trade exists, so the six cells' files share one header (issue #482).
- The reconciled calendar gives the setups each date's session close (an abbreviated day ends at its table close, not
  16:00 CT). The record carries the prior-close bar time and the prior RTH minute count; a truncated or holed prior RTH
  gives no gap (`gapSkipped`), and a partial first hour gives no first-hour range (`firstHourFlag`). See
  [cme-sessions.md](cme-sessions.md).

- **What the engine did with each setup.** An `ota` run's manifest holds `futures.gap_setups`: `offered` (every
  setup the engine was handed, one per trade date with an RTH open), `no_gap` (offered, no gap direction), `taken` (a
  bracket was sent), `failed` (the handler threw) and `refused` by reason: `no_candidate` (no zone or trend allows
  it), `no_trade_order` (the zone gives no bracket), `score_or_reward_risk` (under 8 or under 3:1), `not_queued` (the
  zone-pair rule) and `market_entry` (the market-entry checks). `offered` equals `no_gap + taken + failed` plus the
  refusals. A handler that fails stops the run with an error naming the minute: it is never read as a day with no gap
  trade.

## Running the six configs

The six walk-forwards are `backtests/futures-sd/fsd-<root>-<preset>.walkforward.json`. They run only after the
pre-registration is frozen (its section 10), at the run commit, with a clean tree, and only on the dataset the freeze
block names. Nothing here has been run on real data. Run every command from the repository root: `dataset` is the
relative path `data/cme`. Stop, and do not run, if any check below differs from the freeze block.

### Before the first run

0. Create the private records store, outside the repository, once ([futures-holdout.md](futures-holdout.md), "Where
   the T28 records live"): `mkdir <records-dir> && chmod 700 <records-dir> && git -C <records-dir> init`, and add no
   remote. Every output below goes there; nothing data-derived is written in the repository. After every store
   commit below, back the store up (`npm run eval:futures-records -- --records-dir <records-dir> --backup <backup-dir>`,
   `<backup-dir>` a private folder, mode 0700, outside the repository and the store; futures-holdout.md has the codes).

1. Fetch the dataset ([cme-futures-data.md](cme-futures-data.md); the key comes from the environment variable
   `DATABENTO_API_KEY`, never from a file in the repo; `data/` is gitignored). Price it first, then fetch the freeze
   block's window, 2018-12-01 (the default `--from`) to 2026-12-07 exclusive. The spend limit is the owner's:
   ```bash
   node scripts/data/fetch-databento-futures.js --to 2026-12-07 --max-cost-usd <limit> --price-only
   node scripts/data/fetch-databento-futures.js --to 2026-12-07 --max-cost-usd <limit>
   ```
   If the fetch stops partway, add `--resume` (keeps the files that arrived).
2. Check that the sha256 of `data/cme/manifest.json` (`sha256sum data/cme/manifest.json`) equals the one in the freeze
   block.
3. Check that the sha256 of each config (`sha256sum backtests/futures-sd/*.walkforward.json`) equals the freeze block's.
4. Print each fold table (no data is read, no trial is written) and check that every one shows 22 folds. If the manifest
   sha256, any config sha256 or a fold count other than 22 differs, stop and do not run any cell, and do not edit a
   config or fetch again to make it match:
   ```bash
   npm run backtest:walkforward -- backtests/futures-sd/fsd-es-daily.walkforward.json --folds-only
   npm run backtest:walkforward -- backtests/futures-sd/fsd-es-hourly.walkforward.json --folds-only
   npm run backtest:walkforward -- backtests/futures-sd/fsd-nq-daily.walkforward.json --folds-only
   npm run backtest:walkforward -- backtests/futures-sd/fsd-nq-hourly.walkforward.json --folds-only
   npm run backtest:walkforward -- backtests/futures-sd/fsd-gc-daily.walkforward.json --folds-only
   npm run backtest:walkforward -- backtests/futures-sd/fsd-gc-hourly.walkforward.json --folds-only
   ```

### Run the six cells

In this order, one at a time, with the ids, writers and log names of the pre-registration (section 6, "Runs, ids and
caps"; the same names as the score command in [eval-futures-score.md](eval-futures-score.md)). Each runs under a
24 h `timeout`. Do not pass `--quiet`: the scoring reads the log. The trial ledger refuses a dirty working tree, so
check first that `git status --porcelain` prints nothing. The walk-forward, its trials and its log go to the records
store (issue #572): `FUTURES_RECORDS_DIR` names it, the walk-forward writes `<records-dir>/walkforward/<id>/` and
`<records-dir>/eval/trials/fsd-*.jsonl`, and the log is tee'd to `<records-dir>/fsd-logs/`. An `fsd-` walk-forward
with no store is refused before it writes anything (`RECORDS_DIR_MISSING`), and so is a trial of an `fsd-` family or
writer into the repository's ledger (`PRIVATE_LEDGER`). Commit the store after each cell, then back it up with
`--backup`.
`set -o pipefail` makes the pipeline fail when the walk-forward fails, not only when `tee` does. **Run one cell at a
time and read its exit code (`echo $?`) before starting the next**; do not paste the six as one block unattended.

```bash
set -o pipefail
export FUTURES_RECORDS_DIR=<records-dir>
mkdir -p "$FUTURES_RECORDS_DIR/fsd-logs"
timeout --signal=TERM 24h \
  npm run backtest:walkforward -- backtests/futures-sd/fsd-es-daily.walkforward.json --id fsd-es-daily-a1 \
  --writer fsd-es-daily 2>&1 | tee "$FUTURES_RECORDS_DIR/fsd-logs/es-daily-a1.log"
timeout --signal=TERM 24h \
  npm run backtest:walkforward -- backtests/futures-sd/fsd-es-hourly.walkforward.json --id fsd-es-hourly-a1 \
  --writer fsd-es-hourly 2>&1 | tee "$FUTURES_RECORDS_DIR/fsd-logs/es-hourly-a1.log"
timeout --signal=TERM 24h \
  npm run backtest:walkforward -- backtests/futures-sd/fsd-nq-daily.walkforward.json --id fsd-nq-daily-a1 \
  --writer fsd-nq-daily 2>&1 | tee "$FUTURES_RECORDS_DIR/fsd-logs/nq-daily-a1.log"
timeout --signal=TERM 24h \
  npm run backtest:walkforward -- backtests/futures-sd/fsd-nq-hourly.walkforward.json --id fsd-nq-hourly-a1 \
  --writer fsd-nq-hourly 2>&1 | tee "$FUTURES_RECORDS_DIR/fsd-logs/nq-hourly-a1.log"
timeout --signal=TERM 24h \
  npm run backtest:walkforward -- backtests/futures-sd/fsd-gc-daily.walkforward.json --id fsd-gc-daily-a1 \
  --writer fsd-gc-daily 2>&1 | tee "$FUTURES_RECORDS_DIR/fsd-logs/gc-daily-a1.log"
timeout --signal=TERM 24h \
  npm run backtest:walkforward -- backtests/futures-sd/fsd-gc-hourly.walkforward.json --id fsd-gc-hourly-a1 \
  --writer fsd-gc-hourly 2>&1 | tee "$FUTURES_RECORDS_DIR/fsd-logs/gc-hourly-a1.log"
```

### The doubled-cost run of each cell

After a cell's walk-forward has finished (exit code 0, `progress.json` `done`, a `metrics.json`), run its doubled-cost
re-run. It reads and writes in the store the same way, under the same wrapper as the walk-forward and the 24 h cap
(the pre-registration, section 6, "Running the cells"). `--id` and `--writer` are required; the command prints its
usage text without them. The id is `<walk-forward family>-costs2x-<attempt>`, the writer
`<walk-forward family>-costs2x`:

```bash
set -o pipefail
export FUTURES_RECORDS_DIR=<records-dir>
FAM=<walk-forward family>      # for example fsd-nq-hourly
A=<attempt>                    # for example a2
systemd-run --user --scope --collect -p MemoryMax=8G -p CPUWeight=20 nice -n 10 timeout --signal=TERM 24h \
  npm run backtest:walkforward-costs2x -- "$FUTURES_RECORDS_DIR/walkforward/$FAM-$A" \
  --id "$FAM-costs2x-$A" --writer "$FAM-costs2x" 2>&1 \
  | tee "$FUTURES_RECORDS_DIR/fsd-logs/${FAM#fsd-}-costs2x-$A.log"
echo $?
test -f "$FUTURES_RECORDS_DIR/walkforward/$FAM-$A/costs2x/$FAM-costs2x-$A/costs2x.json" && echo "costs2x.json written"
```

It writes `walkforward/<walk-forward id>/costs2x/<costs2x id>/costs2x.json`, the folder the score's `--costs2x` takes
([eval-futures-score.md](eval-futures-score.md), "The command"). A walk-forward whose every fold was flat gets an
all-flat `costs2x.json` (`"all_flat": true`) and no run. Commit the store and back it up.

### The random-entry baselines of each test run

Before the score, every test run of every walk-forward needs its `baselines.json`: the score reads its weekly
random-entry series as B3's benchmark ([eval-futures-score.md](eval-futures-score.md), "What it needs"), and without it
B3 cannot be computed, which counts as not passing. The pre-registration's third amendment (section 6) adds this step
to the run procedure; it is a step the pre-registered A7 and B3 already require, not a new criterion. After a cell's
walk-forward and its doubled-cost run, run it on each of that walk-forward's test runs, one at a time, under the same
wrapper with the 4 h cap of every command other than a walk-forward and its doubled-cost run (the pre-registration,
section 6, "Running the cells"), and read each exit code. `NODE_OPTIONS` gives Node a heap under the 8G `MemoryMax`
(`npm run backtest:baselines` passes no heap flag; [backtest-baselines.md](backtest-baselines.md)):

```bash
set -o pipefail
export FUTURES_RECORDS_DIR=<records-dir>
ID=<walk-forward id>      # for example fsd-nq-hourly-a2
WF="$FUTURES_RECORDS_DIR/walkforward/$ID"
if [ ! -f "$WF/metrics.json" ]; then
  echo "no finished walk-forward $ID: check the id; do not start the score"
else
  n=0; ok=yes
  for run in "$WF/runs"/f*-test-*; do
    [ -d "$run" ] || continue   # no test run at all: the pattern matches nothing
    NODE_OPTIONS=--max-old-space-size=7000 systemd-run --user --scope --collect -p MemoryMax=8G -p CPUWeight=20 \
      nice -n 10 timeout --signal=TERM 4h npm run backtest:baselines -- "$run" 2>&1 \
      | tee -a "$FUTURES_RECORDS_DIR/fsd-logs/$ID-baselines.log" || { echo "stopped at $run"; ok=no; break; }
    test -f "$run/baselines.json" || { echo "no baselines.json in $run"; ok=no; break; }
    n=$((n + 1))
  done
  [ "$n" = 0 ] && [ "$ok" = yes ] && echo "no test run: all-flat (confirm all_flat is true in its costs2x.json)"
  echo "test runs with baselines: $n; finished: $ok"
fi
```

A missing or mistyped id prints "no finished walk-forward" and runs nothing. When it prints "no test run: all-flat",
confirm it: the cell's `costs2x/<costs2x id>/costs2x.json` must hold `"all_flat": true`. If it does not, stop: a
walk-forward that traded has test runs. Stop on any failure and do not start the score. A stopped loop can be run
again whole: the command rewrites `baselines.json` and replaces the baselines section of `report.md`. Commit the store
after each cell's baselines and back it up with `--backup` ("Before the first run", step 0). The baselines read the
held contract's bars of the test window through the read guard, and write only into that run folder in the store
(`baselines.json` and a section of its `report.md`; [backtest-baselines.md](backtest-baselines.md), "A CME futures
run"). The T28 run uses its `-a2` (or `-a3`) ids here, as the pre-registration's section 6 says.

### If a cell stops partway

- The stopped cell is abandoned, never resumed (there is no resume). Its `<records-dir>/walkforward/<id>/progress.json` says `failed`
  (`DATA_CHANGED`, `OFF_GRID`, an engine error) or `running` (a kill, including the `timeout` kill: the last window
  listed is the last one that finished). A `done` status with a `metrics.json` is a finished cell. The exit code of the
  pipeline above is non-zero for a failure.
- `OFF_GRID` (see "Tick grid"): the window's replay finished, then failed because the broker refused an order price off
  the root's tick grid. `progress.json` names the window's run id. Open `<records-dir>/walkforward/<id>/runs/<run id>/error.json`
  (its message gives the counts: entry orders, other orders, stop edits), then `rejections.json` (each refused order,
  its label and the broker's reason) and `requests.json` (every price sent) in the same folder. A refused price that
  is a bar price of the data (a limit entry at a zone line) points at raw bars off the grid, a data problem; any other
  refused price points at the engine or the connector, which is the code. Either way `OFF_GRID` is **not** a cause
  outside the strategy and the code: do not use the cell's one re-run on it. Stop, file an issue that says which kind
  it is (a data problem or the code) with no count, price or run id from the data (those stay in the store), and leave
  the decision to the repository owner. The failed window's trial stays in the ledger and counts
  toward N, like any other failure.
- After a `timeout` kill, check with `ps` that no node process of that run is left before starting anything else. This
  document does not verify that the ledger is consistent after a kill: run `npm run eval:trials` (it verifies the
  chain and lists abandoned trials) before any re-run.
- Every trial the stopped attempt wrote stays in the ledger and counts toward N (the deflated Sharpe ratio reads it).
- The pre-registration allows one re-run, only for a cause outside the strategy and the code. It uses a new id and log
  name, for example `--id fsd-es-daily-a2` and `<records-dir>/fsd-logs/es-daily-a2.log`; the `a1` folder stays where it is
  ([backtest-walkforward.md](backtest-walkforward.md), "If a run stops partway").

### Status

The six walk-forwards can run, and the doubled-cost re-run of a futures walk-forward exists (`npm run
backtest:walkforward-costs2x`, issue #473, closed): run it on each finished walk-forward, then the scoring
([eval-futures-score.md](eval-futures-score.md)). A walk-forward in which every fold was flat gets an all-flat
doubled-cost file (issue #598; [backtest-walkforward.md](backtest-walkforward.md), "The doubled-cost run"), and the
score reads that cell as zero trades and zero return, so every finished walk-forward is a scoring input, traded or not.

### Cost of an `ota` run (synthetic data, measured on 2026-12-08, not reproduced by CI)

On a generated random-walk ES dataset of 2,427,480 held 1-minute bars (2018-12-01 to 2025-12-01; the generator is not
in the repo, so these measurements cannot be repeated exactly), on a loaded shared host: loading the series took 23.9 s without the setups and 39.8 s with them (1,759 records; the setups add about
400 MB of live heap, peak resident memory 1.67 GB either way). A replay of 345,060 bars (one year) took 127 s and
660 MB (an earlier measurement whose preset is not stated here, so it does not match the one-year row of the table
below), the figure before issue #514 (the six-year replay did not finish in 50 minutes); the current figures are the
tables below. Real data will differ. When a timer starts an `ota` run, give it a wall-clock limit. An `ota` run is a
window of 12 months or less, as the walk-forward folds are; Node's default heap limit is enough for such a window but
not tested for more.

**After issue #514 (measured once on 2026-12-08, not reproduced by CI).** The cost per replayed bar grew with the
length of the run: an `ota` run keeps every bar (the #134 bound is off under `ota`), and on every new bar the engine
copied every closed bar for the exit ATR, every ITF bar for the trend and every HTF bar for the curve, and the
simulated broker looped over every order ever placed. Those reads now take only the bars and orders they use, with the
same result: on synthetic ES, NQ, GC and BTC runs the ledger, order requests, decisions and trade log are
byte-identical before and after, and so is the run manifest once the fields that name the run, its commit and its
timing are left out (the PR of #514 lists the hashes). On the same generated ES dataset and host, each run under
`nice -n 10` on a host loaded by other work (load average 4 to 12), the replay alone, without loading:

| Replay, from 2019-05-01 | Daily preset, before | Daily, after | Hourly preset, before | Hourly, after |
|---|---|---|---|---|
| 1 year | 86 s | 16 s | 2,986 s | 48 s |
| 2 years | 349 s | 27 s | not run | 119 s |
| 4 years | 973 s | 66 s | not run | 292 s |
| 6 years | not run | 125 s | not run | 553 s |

On this random-walk data the risk limits halt entries on a drawdown (hourly on 2019-11-20, daily on 2022-06-03), so
the later years of those runs replay bars and zones but place no orders. The bars held, and so the heap, still grow
with the run (up to about 2.4 GB of heap in the four-year hourly run), and garbage collection takes a growing
share: the hourly runs took 48 s for one year and 92 s a year over six.

**A whole walk-forward (issue #528; synthetic ES, measured once on 2026-12-08, not reproduced by CI).** The full
`fsd-es-hourly` walk-forward (22 folds, 4 candidates each, 88 training runs) on the generated ES dataset, only the
dataset path changed, under `systemd-run --scope` with a `MemoryMax` (its value was not recorded; the peak below is
far under any cap used here), `CPUWeight=20` and `nice -n 10`, started 2026-12-08 16:31:52 UTC on a host with load
average 8.85, 3.77, 1.41 (the host was also running other work):

| Measure | Value |
|---|---|
| Wall time (`/usr/bin/time`) | 3:17:58, exit status 0 |
| CPU | 103 % of one core (user 11,814 s, system 454 s) |
| Peak resident memory | 1.41 GB |
| Wall time of fold 1, fold 11, fold 22 | 345 s, 553 s, 771 s (4 training runs each) |
| Folds with a selectable candidate | 0 of 22 (no test run, so no test-window cost is in this figure) |

The fold time grows from fold to fold, about 2.2 times from first to last (the bars and zones held grow with the
run, see above; the cause was not isolated here). The wrapper's own END line is missing for this run (its log holds the START line only); the end is taken
from `/usr/bin/time`'s elapsed figure, and the last run manifest was written at 19:49:31 UTC. An earlier attempt of the
same walk-forward was stopped by hand after 2:21:06 for a host reboot (17 of 22 folds); it is not used here.

**Projection of the six cells (marked: a projection, not a measurement).** One training fold of each other cell was run
on synthetic data of the same shape (fold 1 only: ES hourly 345 s, NQ hourly 362 s, GC hourly 293 s, ES daily 191 s,
NQ daily 208 s, GC daily 165 s). Scaling the measured ES hourly walk-forward by those fold-1 ratios gives about 3.3 h
(ES hourly), 3.5 h (NQ hourly), 2.8 h (GC hourly), 1.8 h (ES daily), 2.0 h (NQ daily) and 1.6 h (GC daily): 15.0 h of
single-core work. This leaves out the test runs and the doubled-cost re-runs, which exist only when a fold has a
selectable candidate (none did here), and real data will differ.

| Concurrency | `MemoryMax` per walk-forward | Memory held | Total time if there is no slowdown | Longest walk-forward |
|---|---|---|---|---|
| 1 | 6G | 6 GB | about 15 h | about 3.5 h |
| 2 | 6G | 12 GB | about 7.5 h | about 3.5 h |
| 3 | 6G | 18 GB | about 5 h | about 3.5 h |

Every walk-forward is far under the 24 h `timeout` and under the 12 h target (the task's own target, issue #528) at every
concurrency. The host has 8 CPUs and 31 GB, and the peak resident memory was 1.41 GB, so three runs of 6 GB each leave
13 GB free (the task asked for at least 6 GB free). The "no slowdown" column is an assumption: the runs share memory
bandwidth and the host's other load, which no run here measured.

**Running several at once is not tested and is not what "Run the six cells" above says.** That section runs one cell at
a time. Whether two walk-forwards may append to the one trial ledger and write under the same `--out` folder was not
tested, and no two runs were made at once here; the figures above show only that time and memory would allow it. The
one measured run was started as `systemd-run --user --scope --collect -p MemoryMax=<n>G -p CPUWeight=20 nice -n 10
timeout --signal=TERM 24h <the walk-forward command>` (the `MemoryMax` of that run is not recorded). If running
several is ruled safe, use that form with `MemoryMax=6G`, one command per cell under its own id and log, and check
that `npm run eval:trials` verifies the ledger afterwards. Until then, treat one at a time (about 15 h in all) as the
plan.

**The 0-OFF_GRID check on runs that fill orders (issue #521, #528).** One-fold slices of the six cell types, synthetic
data, each 4 training runs, with their fills and `summary.refusals`: ES daily 308 fills, ES hourly 1,140, NQ daily 450,
NQ hourly 2,036, GC daily 220, GC hourly 790 (and 878 on a second synthetic GC set); the full ES hourly run above: 13,994 fills over 88 runs. Every run reports 0 refusals of any reason,
0 `OFF_GRID` and 0 off-grid stop edits. `summary.rounded` is also 0 for every run: the synthetic prices are generated on
the tick grid, so the connector had nothing to move. Only the unit test (`backtest.futuresrun.rounding.unit.test.js`)
runs a price off the grid and sees a non-zero count; no run of this page does.

**The GC warm-up start (open, issue #560; not fixed here).** A GC window whose first loaded trade date has the expiring
month as the volume leader is refused at the start (`CONTRACT_EXPIRING`, `cmerolls.js`), because the start contract is
the volume leader and a contract in its last 5 trade dates before first notice is never held. The calendar shows 9 of
the 26 window starts exposed if that month leads. Whether any real window is affected depends on the real volumes. No
roll or start rule was changed.

**The six-cell score was not timed on a traded walk-forward.** `npm run eval:futures-score` needs, for each cell, a
walk-forward with a doubled-cost re-run. When this was measured, the doubled-cost command refused a walk-forward in
which every fold was flat (it writes an all-flat file since issue #598). All the synthetic walk-forwards here are flat,
so the command could not be run on them then: pointing the score at the ES hourly folder stopped in 0.33 s with the
missing doubled-cost file. The only score timed is the unit test's, six
copies of one synthetic one-fold cell through the real command with 20 seeds, which ran in 0.36 s (the file's 10 tests
in 19 s wall); that is a floor for the code path, not a projection. The score and the holdout command each run under a
4 h `timeout` ([eval-futures-score.md](eval-futures-score.md), [futures-holdout.md](futures-holdout.md)); the score cost
on real data is not known until a traded walk-forward exists.

### When the gap handler fails

The run stops with an error whose message starts `The opening-gap handler failed at <minute>`. In a walk-forward the run
folder is `walkforward/<id>/runs/<run id>/`, and its `error.json` holds that message, the simulated time and the bars
replayed; the gap counts are not kept on a failure. The message's "engine log" is the line starting
`[TradingLogic.js] ERROR` (the engine prints a handler failure with its stack on its error output, whatever the debug
setting). The `2>&1 | tee` of the commands in "Run the six cells" above writes it to the cell's log, for example
`<records-dir>/fsd-logs/es-daily-a1.log`: search that file for `[TradingLogic.js] ERROR`. For an `fsd-` cell the run
folder is `<records-dir>/walkforward/<id>/runs/<run id>/`. The trial is recorded as failed in the
ledger.

## Daily points (issue #465)

The futures scoring wants the daily USD returns at CME trade-date closes, annualised with sqrt(252)
([the pre-registration](go-no-go/preregistration-futures.md), section 6). The 24-hour grid of the BTC path would put a
zero return on every weekend and holiday, about 365 points a year against sqrt(252). Code:
`src/backtest/futuresdaily.js`.

- A futures run's daily points are its start, then the 16:00 CT close of each trade date that has a 1-minute bar in the
  run's window. The bars say which days had a session, so a closed day has no point, while an abbreviated holiday
  session and a short session each have one
  (the account is marked at the last bar that closed at or before the close). The run's report (`metrics.json`, the
  daily returns that feed the weekly series) uses the same points and sqrt(252).
- A window edge that is not a trade-date close adds no point: the window's last return ends at its last close, named
  `last_ms` on the segment, and `riskbar.joinSegments` accepts a last point before the window's end only when the
  segment names it. The next window starts at its own edge. The stretch between a window's last close and its edge
  (under one session) is in no return of that window, which is what section 6 means by "the equity reset at a window
  edge makes no return".
- A flat fold has no bars. Its zero returns sit on the weekdays that the calendar table of `cmecalendar.js` does not
  list as closed on every root. A holiday whose `open` field lists a root is an abbreviated session with bars (#435),
  so it is a point here too, as in a trading fold. The table's dates were checked against the research-window data
  (method in [research/cme-calendar-check.md](research/cme-calendar-check.md); results kept privately, Databento
  licence).
- `riskbar-read.readRun` reads a futures run: the run's hashes and its dataset manifest are verified (the dataset folder
  of `cmeFutures`, not a `data.manifest`), and the marks are the held contract's raw bars, as the report's are.

## Timing the score and the holdout on a synthetic set (issue #570)

The pre-registered configs are flat on a synthetic set that has no edge, and a flat fold writes no test run, so the
doubled-cost command refuses and the score has nothing to read. `src/backtest/syntheticfutures.js` (command:
`scripts/backtest/synthetic-futures.js`) writes a seeded, deterministic ES, NQ and GC set that the `ota` rules trade
(synthetic only: a random walk, no edge, every candidate loses; contract specs from CME's published pages, cited in the
file; the session calendar is the repository's own, so the output follows the calendar table of the commit that wrote it).
To time a run:

1. `NODE_OPTIONS=--max-old-space-size=12000 node scripts/backtest/synthetic-futures.js <dataset> --root ES,NQ,GC`
   writes the pre-registered window (2018-12-01 to 2026-12-07) in about 2 minutes, 1.4 GB on disk. It needs a host
   with about 14 GB of free memory for the heap and 2 GB of free disk. Add the empty calendar
   overlay (`{"format": "cme-calendar-overlay/1", "entries": []}`) beside it, and in a scratch records store.
2. Copy the six configs outside the repository. Rename the family to `timing-<cell>` and use `timing-` ids and writers,
   never `fsd-`. Set `minTrainTrades` to 1 and `minTrainExpectancyR` to -1000 so the folds select and trade. Point
   `cmeFutures.dataset` at the synthetic set. Never edit `backtests/futures-sd/`.
3. Run from a throwaway checkout, with `FUTURES_RECORDS_DIR` naming a throwaway records store (a futures run writes its
   trials to the store, never to `eval/trials/`). Run serially under `systemd-run --user --scope -p MemoryMax=8G -p
   CPUWeight=20 nice -n 10 timeout --signal=TERM 24h /usr/bin/time -v <command>`, with 24 h for a walk-forward and for
   its doubled-cost run and 4 h for every other command, as the pre-registration's caps. Time the walk-forward, its
   doubled-cost run, `npm run backtest:baselines` on each test run, the score and the holdout. For the holdout, make two
   edits in the throwaway checkout only, never in the repository: in `src/backtest/futuresholdout.js`, change the value
   of `APPROVAL_ID` to a synthetic id such as `timing-synthetic-holdout` (the scratch freeze block of the
   pre-registration names it: never the real id), and in `checkScore` of the same file make the three pass checks that
   follow `pooledFailed` (the `SCORE_FAILED` check on `verdicts.pooled`, the `SCORE_A8_FAILED` check on `verdicts.a8`
   and the final `SCORE_FAILED` check on `status`, `passes`, `failed` and `verdicts.decides`) refuse only `status ===
   'input_error'`, because a set with no edge fails them. Commit both edits and the freeze block in the checkout before
   the walk-forwards, so its trial code is the frozen code. Trash the checkout, the store and the data.

Measured on 2026-12-08 and 2026-12-09 on a shared host (load 1 to 10 while they ran), once, not reproduced by CI. Every
figure is from synthetic data and relaxed thresholds, so it is an upper-bound projection of work, not a prediction for
real data (real data has fewer trades per fold, or more; its figures will differ):

| Step | Wall time | How |
|---|---|---|
| ES hourly walk-forward (22 folds, 110 runs, 1,170 test trades) | 3:50:09 | measured, peak 1.45 GB |
| ES hourly doubled-cost run (22 runs) | 0:07:50 | measured |
| ES daily walk-forward (22 folds, 110 runs) | 2:27:35 | measured, peak 1.14 GB |
| ES daily doubled-cost run | 0:06:04 | measured |
| NQ hourly, GC hourly, NQ daily, GC daily (each with its doubled-cost run) | 3.7 h, 3.8 h, 2.7 h, 2.7 h | projected: the ES time of the same timeframe times the ratio of that cell's 3-fold walk-forward to ES's (0.93, 0.95, 1.04, 1.06) |
| The six walk-forwards and doubled-cost runs | about 19.4 h of one core | 3.97 + 2.56 measured, 12.9 projected |
| `npm run backtest:baselines`, one test run | about 7 s | measured on 24 runs; 132 runs, about 15 minutes |
| `npm run eval:futures-score`, six cells, 1 fold, on the commit before #572 | 2:46 | measured |
| `npm run eval:futures-score`, six cells, 3 folds, on the commit before #572 | 8:08 | measured |
| `npm run eval:futures-score`, six cells, 1 fold, on the commit of this change | 2:25 | measured |
| `npm run eval:futures-score`, 22 folds | about 59 minutes | projected: the line through the two runs on the commit before #572 (5 s plus 161 s a fold) |
| `npm run eval:futures-holdout`, six cells, one-fold score | 9:57, peak 1.6 GB | measured; about 7.5 minutes of it is the replay of the holdout window |
| `npm run eval:futures-holdout`, 22 folds | about 67 minutes | projected: the replay, plus the score's recompute (gate item 9) at 22 folds |

Score plus holdout: about 59 + 67 = 126 minutes (2.1 h), or about 2.4 h with the baselines, against the 3 h target. It
fits, with 0.6 h to spare. The score's B2 and B3 take under 0.2 s at full size (measured on random weekly series); the
time is the reading of the test-window bars and the ledger, which grow with the folds. The 22-fold figures assume that
growth is linear: the 3-fold run took 2.94 times the 1-fold run (3 if linear), and a superlinear part would not show
at three folds. The 1-fold run on the commit of this change took 13 % less than on the commit before #572, so 59
minutes is the safer side; 22 times that run is 53 minutes. The holdout command's own 4 h cap is not near. No cap was changed.

## Not done here

- The random-entry baselines of a futures run are made
  ([backtest-baselines.md](backtest-baselines.md), "A CME futures run"): `npm run backtest:baselines` and the stitched
  random entry of the futures scoring read its fee per contract, its slippage in ticks and the held contract's raw
  prices.
  The futures scoring refuses a cell whose starting equity is not USD 1,000,000 (#467).
- A trade that spans a roll (issue #469, shared with the dated run, [dated-futures.md](dated-futures.md), "Rolls"):
  the contracts are linear, so a resting entry and an open position keep their risk in USD when the roll shifts their
  prices, and nothing is resized. A stop edited after the roll is compared with the plan in the entry's contract, and
  excursions read every price as raw plus the offset of the contract held at its time.
