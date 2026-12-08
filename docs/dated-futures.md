# Deribit dated BTC futures: contract rules (issue #402)

The strategy document targets futures; the backtest so far trades only BTC-PERPETUAL. `src/backtest/datedfutures.js` holds the rules for trading Deribit's dated BTC futures instead. It is pure code: no data, no network. Issue #402 is built in four parts: the rules (#408), the history and the adjusted series (#409, the sections "Fetching" and "The continuous series" below), the run path (#410 and #432, the section "Running it" below) and the research backtest and report (#411). This file describes each part as it lands.

## Contracts

- Name: `BTC-<day><MON><yy>`, the day without a zero pad (`BTC-26DEC25`, `BTC-7DEC26`). Expiry is 08:00 UTC on that date.
- Quarterlies expire on the last Friday of March, June, September and December. `quarterlyExpiries(from, to)` lists them. The rule matches the contracts Deribit's chart endpoint returned data for on 2026-12-07 (for example `BTC-28SEP18`, `BTC-26DEC25`, `BTC-27MAR26`).
- Spec (`datedSpec(name)`): inverse, settled in BTC, tick 2.5 USD, contract size 10 USD, maker fee 0.00015 and taker fee 0.00035. These are the values Deribit's public `get_instruments` listed for every BTC dated future on 2026-12-07, checked by hand once and not by CI. To check them again, call `https://www.deribit.com/api/v2/public/get_instruments?currency=BTC&kind=future` and compare `tick_size`, `contract_size`, `maker_commission`, `taker_commission` and `settlement_currency` of the dated entries with `BTC_DATED` and `datedSpec` in the module. The API does not version them, so an older period uses today's values, as for the perpetual (`docs/data.md`).
- `public/get_instruments` with `expired=true` lists only the contracts that expired on the day of the call (one, on 2026-12-07), so names cannot be listed from it. The names come from the quarterly rule, and a name is accepted only when the chart endpoint returns candles for it (the `--dated` fetch fails with the contract name when a contract returns none, see "Fetching the history").

## The roll rule

- Hold the nearest quarterly that is not inside its last `ROLL_DAYS = 7` days (`heldContract(time)`).
- At expiry minus 7 days, 08:00 UTC, close the position on the old contract and open the same size on the next quarterly in the same minute (`rollSchedule(from, to)`).
- A contract inside its last 7 days, or expired, is refused (`assertTradable` throws `ExpiryError`, code `CONTRACT_EXPIRING` or `CONTRACT_EXPIRED`).

Why 7. The roll has to happen well before the expiry settlement at 08:00 UTC on the expiry day (Deribit settles at a delivery price taken from its index, see its contract specifications), so no position depends on the last days of a converging contract. It must not be so early that the expiring contract is thin. Measured on 2026-12-07 from the public daily candles (27 quarterlies, `BTC-29MAR19` to `BTC-26SEP25`; the share is the next quarterly's USD turnover divided by the sum of both, over the three days that end N days before expiry, median of the 27): 0.35 at N=2 to 5, 0.36 at N=7, 0.37 at N=10, 0.31 at N=14. The expiring contract is still the larger of the two a week before expiry, so a one-week roll does not trade the thin side, and there is no sharp handover day in the data that argues for another N. Seven days also lands the roll on the same weekday and hour every quarter (Friday 08:00 UTC). This is a judgement from one measurement, not a tested optimum; the report in part D does not tune N.

## What a roll costs

`rollCost({size, oldPrice, newPrice})` prices the two legs: a taker fee on each (`takerFee * amountUsd / price` in BTC) and `slippageTicks` ticks (default 2, the simulated broker's default) against the trader on each. The basis between the two contracts is not a cost of the roll. It sits in the prices the two legs trade at, and `gap = oldPrice - newPrice` is what the adjusted series removes (part B). A long position that rolls in contango sells the old contract and buys the dearer new one: the position carries the same USD size, so the basis shows as the new contract's higher entry price, not as a fee.

The module checks names and times, not sizes or prices: `rollCost` does not test that `size` is a multiple of the contract size, that prices sit on the tick grid or that the two prices are close. The broker and the run path (part C) own those checks.

## Fetching the history

```bash
npm run fetch:deribit -- --dated --from 2018-12-01 --to 2025-12-01
```

`--dated` turns a research range into the contracts it needs (`datedPlan` in `src/backtest/dateddata.js`, from the roll rule above) and fetches each with the ordinary 1-minute path: `public/get_tradingview_chart_data`, one CSV per month and one `manifest.json` per contract under `data/deribit/<contract>/1/` (gitignored). It needs `--from` and `--to`, takes 1-minute candles only and cannot be combined with `--instrument`, `--instruments` or `--out`. It writes no funding file: dated futures have none.

- Each contract is fetched for its own window: from one day before the roll into it to one day after the roll out of it (the first contract starts at `--from`, the last ends at `--to`; no window leaves the range). The day before gives the reference minute of the roll, the day after shows that the old contract's data goes on.
- The range goes through the holdout guard as a research read before anything is fetched. A range that touches the holdout (2025-12-01 00:00 UTC and later) is refused.
- `instrument.json` is written from the rule (`datedSpec`), not from the API: an expired contract is not in `public/get_instruments`. It has no `fetched_at`, and its `source` says so.
- A contract that returns no candle at all in its window stops the run with `no candles for <contract>: check the name against the quarterly rule`. A contract that Deribit listed only part way into its window has no candles before its first day: its first month file starts late and the manifest counts the missing minutes as gaps. The run does not fail, and `loadDatedSeries` fails if a roll then finds no shared minute (below).
- Resume and failure. Run the same command again to resume: finished months are skipped (sha256 in the manifest), a half-written month continues from its `.part` file, and a contract that already finished costs no calls. A non-zero exit leaves the earlier months valid. Measured size of the range 2018-12-01 to 2025-12-01 on 2026-12-08 (once, not reproduced by CI): 29 contracts, 112 month files and 3,762,720 rows, about 186 MB, at least 795 candle calls of up to 5,000 minutes (the fetcher does not count calls; this is the lower bound from the rows) and about 7 minutes at the default 250 ms pause ([the report](reports/2026-12-08-perp-vs-dated-futures.md)).
- Tests run the whole path on a fake API. The real fetch was run in #411 (see the measured size above).

## The continuous series

`backAdjust` in `src/backtest/backadjust.js` is instrument-agnostic: it knows contract names only as keys. A caller for another venue (the futures work of issue #424) passes its own bars and roll list.

Contract:

- Input `bars`: `{[contract]: store}`, each store in the shape of `barstore.loadBars` (`length` and the columns `time`, `open`, `high`, `low`, `close`, `volume`, time strictly increasing, all values finite). Input `rolls`: `[{atMs, from, to}]`, ascending, each `from` equal to the previous `to`; `initial` names the first contract when it differs from `rolls[0].from` or there are no rolls. Optional `fromMs`, `toMs` (a half-open window of bar times) and `maxLookbackBars` (default 60).
- Output: one row per bar. `open`, `high`, `low`, `close` are the adjusted prices (for zones and signals). `rawOpen`, `rawHigh`, `rawLow`, `rawClose` are the held contract's own prices (for fills), `contract[i]` indexes `contracts` (the held contract), `offset[i]` is the shift applied. `rolls` lists each applied roll with the gap and the two reference prices; `stoppedBefore` is the first roll not applied because the held contract's data ended before it (the series stops there); `minAdjustedLow` is the lowest adjusted low.
- Errors (`BackAdjustError.code`): `BAD_ROLLS`, `BAD_BARS`, `BAD_ARGS`, `MISSING_CONTRACT`, `NO_REFERENCE` (the two contracts share no minute in the 60 minutes before a roll), `NO_DATA_AFTER_ROLL` (the new contract has no bar at or after its roll).

The rule, and why it is causal:

1. A bar at time `t` is taken whole from the contract held at `t`: the first contract before the first roll, `rolls[i].to` from `rolls[i].atMs`.
2. At a roll at time `T` the gap is `oldClose - newClose` on the last minute before `T` that both contracts have a bar. Both closes are known at `T`. From `T` on, every bar of the new contract is shifted by the running sum of the gaps: `adjusted = raw + offset`.
3. So a bar's adjusted value depends on its own raw bar and on the rolls at or before it, and each roll's gap depends only on bars strictly before the roll. The past is never rewritten when a later roll happens: the series is anchored at the starting contract's price level, not at today's. A decision at `t` from the adjusted bars up to `t` is the one a live system would make with the same rule, and a test checks it on random data: changing every bar at or after `t` (both contracts) changes no adjusted bar, offset or contract before `t`, and the offset of the bar at `t` itself is unchanged; cutting the data at `t` gives a prefix equal to the full run.
4. The usual back-adjusted series (shift the past to match the newest contract) has the right level today but uses the future: every old price depends on all later rolls. This one does not, at the cost of a price level that drifts from the real market by the sum of the gaps.

What this does not give:

- Differences, ranges and zone edges are exact within a contract stretch and across a roll. Ratios, percentages and anything that needs the real level (a return on price, a stop in percent) are only approximate on the adjusted series; use `raw*` for fills and for the size and the cost of a trade. The adjusted level can in principle go to zero or below after many negative gaps; `minAdjustedLow` reports it, and a caller that divides by price must check it.
- The roll reference is the close of one minute. A thin or stale bar there moves every later adjusted price by the same amount. The 60-minute look-back lets the reference move back when the newest bars are missing, and the roll list shows the reference minute (`refTimeMs`) for each roll.
- A data hole inside a contract's stretch is not filled: the series has no bar for that minute.
- On Deribit the last minute before a Friday 08:00 UTC roll is 07:59, just before the daily settlement (and often a weekly option expiry). A quiet or stale bar there sets the gap for every later price. The reference bars and their gap are in `rolls`; part D should report the gaps and check them before trusting a result.
- Adjusted prices are not on the tick grid. A caller must size, place and cost orders on the `raw*` prices and never round or compare an adjusted price to the grid.

`loadDatedSeries({root, from, to})` in `src/backtest/dateddata.js` does the Deribit half: the plan for the range, the holdout check, `barstore.loadBars` for each contract window (the sha256 of every file is checked there), then `backAdjust`. The contract windows are the ones the fetcher wrote. It throws `DatedDataError` with code `SHORT_SERIES`, and the command to re-run, when the held contract's data ends before its roll (`stoppedBefore`) or the series ends more than one day before `to`, so a run cannot quietly cover less than the range it names. `evalDir` and `loadBarsImpl` are for tests: a run path must never forward them.

## Running it

```bash
npm run backtest -- --config my-dated-run.json
```

A config with `datedFutures` replays the dated contracts through the ordinary backtest command. Run it from the repo root: the default `root` is relative to the current folder. The contracts must be fetched first (`npm run fetch:deribit -- --dated`, above), from the warm-up start of the run to its end. The engine reads about 93 days of history before the first replayed bar (93.7 days for the `daily` preset, 93 for `hourly`, measured with `warmupStart` of `src/backtest/runner.js` on 2026-12-08), so a run from 2019-05-01 needs the fetch from 2019-01-27 or earlier:

```bash
npm run fetch:deribit -- --dated --from 2018-12-01 --to 2025-12-01
```

If a contract is missing the run stops with `Cannot read the manifest of <contract>` and the fetch command for the range it needs.

```json
{
  "family": "dated-futures",
  "purpose": "daily preset on the dated series, research period",
  "datedFutures": {"root": "data/deribit"},
  "from": "2019-05-01",
  "to": "2025-12-01",
  "timeframes": "daily"
}
```

- `datedFutures.root` is the folder the fetcher wrote (default `data/deribit`). It replaces `data`. The instrument is `BTC-DATED`, the continuous series of the held contract; its spec is a dated BTC contract's (tick 2.5 USD, contract size 10 USD, inverse, settled in BTC, taker 0.00035).
- `timeframes` takes the `daily` and `hourly` presets, or an explicit set, as for the perpetual. Every other key means what it means for the perpetual, with these exceptions, refused with a message: the strategy is `zones` only; there is no `fundingHistory`, `broker.fundingRate8h` or `fundingFilter` (dated futures pay no funding); `slowTrendGate`, `minRiskCostMultiple`, `metaLabel` and `riskSizing` are not supported (they read ratios of the price or a volatility of returns, which the adjusted level does not keep); `sizingMode` is `spec`. A portfolio run refuses a dated series; walk-forward and the benchmarks are not built or tested for one.
- Research period only. The range goes through the holdout guard before any manifest is opened: a run whose load range (warm-up included) reaches 2025-12-01 00:00 UTC is refused. The run never forwards the loader's test-only options (`evalDir`, `loadBarsImpl`) and does not forward `evalDir` to the guard, so no config folder can open the holdout to a run. A test asserts both.

### Two price spaces

The engine reads the back-adjusted series: zones, signals and every decision come from it. The simulated broker reads the held contract's own bars (`raw*` in "The continuous series"): every order is placed, filled, sized and costed on raw prices. `src/backtest/datedrun.js` is the one place that translates.

- **Ticks.** The adjusted prices are not on the tick grid (a gap of -13.7 USD is not a multiple of 2.5), and the engine rounds stop buffers and targets to the grid while the broker refuses an off-grid order. The run therefore cuts the offset to a whole number of ticks, per bar and from the rolls at or before it (no look-ahead): `adjusted = raw + tickOffset`. An adjusted price is then on the grid when its raw price is, and the raw price of an order is `adjusted - tickOffset`, exact. No adjusted price is ever rounded to the grid or compared to it: an order whose raw price would be off the grid is refused by the broker and recorded as a rejection. The cut series differs from `backAdjust`'s by at most half a tick (1.25 USD) at any bar.
- **Orders and fills.** An order the engine places at an adjusted price goes to the broker at the raw price; `requests.json` and `ledger.json` hold raw prices only. What the broker reports back (an order's `price`, `stop_price` and `average_price`, the position's `average_price`) reaches the engine as raw plus the offset.
- **Sizing and equity.** `TradingLogic.toFillPrice` (a connector may define it; the perpetual connectors do not) gives the engine the raw price for the entry and the stop of a bracket and for the USD value of the account. The size is sized on raw prices: on the adjusted level it would be wrong by the square of the ratio of the two levels, a factor that grows with every roll (the run test's scenario, with a basis of 12.5 USD on 505, differs by 5 %).
- **The trade log.** The engine writes its planned prices into the bracket id (`S:<stop>|E:<entry>|...`). The report subtracts the offset in force when the entry was ordered (`manifest.dated`) before it computes the planned risk and R, so `planned_*` and R are on raw prices. Since issue #469 each request in `requests.json` also holds `offset`, the offset the connector converted its prices with; the report uses it, and for a run written before it, the offset in force at the request's time.
- **A trade that spans a roll** (issue #469). A stop edit after the roll is sent at the new contract's price; the report converts it back to the entry's contract before it compares it with the plan, so a stop the engine leaves at its planned price is `stop`, and one moved to the planned entry is `breakeven_stop`. Excursions (`mae_r`, `mfe_r`) read each bar and both fills as raw plus the offset of the contract held at its time, so the two contracts' levels are never mixed.

### Rolls

At the first bar of a new contract (expiry minus 7 days, 08:00 UTC, or the first bar after a data gap) a position is closed on the old contract and opened on the new one, in the same minute, as two taker fills. Their prices are the reference prices of the roll (the closes of the last minute both contracts traded before it, `rolls[].fromPrice` and `toPrice` of `loadDatedSeries`), each moved two ticks (the broker's `slippageTicks`) against the trader. The fees and slippage are those of `rollCost`; a test checks the ledger against it. The basis between the contracts is not a cost of the roll: it is in the two prices.

- The two fills are ledger rows with labels `roll:<old>><new>|rollclose` and `|rollopen` and a `roll: true` field. Every ledger row also carries `contract`, the contract held when it was booked. The trade log reads the two rows as part of the open trade: one trade, one R, with the roll's P&L and fees in its net.
- Only the reference prices before the roll are used; nothing at or after it. A test changes every later bar and finds the roll fills unchanged.
- Resting orders (stop, target, entry) keep their prices in the engine's space and move to the new contract's raw prices, so a stop 15 USD under the market stays 15 USD under it.
- **Risk of a resting entry** (issue #469). The engine sized an entry from its planned entry and stop (the bracket id's prices) at the old contract's raw prices. On an inverse contract the risk in BTC is `amount x |1/entry - 1/stop|`, which changes when both raw prices move by the roll's offset change (by about twice that change over the price). At the roll, each resting entry that has not filled is resized to its planned risk, rounded down to whole contracts and never under one contract (one contract can be above the planned risk). The amount is always scaled from the one the engine sized, so the rounding does not compound over several rolls. The trade log reads the plan on the contract the entry filled on, so such a trade's planned prices, risk and R are the new contract's. `dated.rolls[].entries_resized` lists each one (`label`, `from`, `to`). The CME futures run is linear: a shift keeps `amount x distance`, so nothing is resized there.
- **An open position** keeps its size across the roll: the roll closes and reopens the same amount, as rolling the same contracts would. On this inverse contract its BTC risk to the stop after the roll therefore differs from the plan by about twice the offset change over the price, and R is still measured against the planned risk. On a linear contract it does not differ.
- When flat at a roll nothing is booked. `manifest.json` lists every roll of the replay under `dated.rolls` (time, contracts, reference prices, gap, the gap cut to ticks, position, fee, slippage, cost in BTC) and the totals; rolls before the first replayed bar are counted in `rolls_before_replay`.
- There is no funding on a dated future: the run writes none (`funding_btc` is 0) and the report says so instead of the perpetual's funding caveat.

### What it does not do

- An open position is not resized at a roll (see "Rolls"): on this inverse contract its risk after the roll differs from the plan by about twice the offset change over the price.
- The roll happens at the first bar of the new contract. The data has no sub-minute detail, and an order that the engine places in the same minute is placed on the old contract's prices and moved at that bar.
- Reference prices of a thin or stale minute move every later price (see "The continuous series"); read `dated.rolls` before trusting a result.
- Walk-forward and the benchmarks are not built or tested on a dated series, and a portfolio run refuses one. The comparison against the perpetual is in [the #411 report](reports/2026-12-08-perp-vs-dated-futures.md): it finds the four runs not like for like (a drawdown halt on a different date in each, and most entries refused for an off-grid price at the 2.5 USD tick), so it claims no difference.
