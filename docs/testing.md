# Testing the trading engine

`src/tradinglogic.js` has a characterisation ("golden") suite. It records what the engine does today, bugs included, so that every later change to its behaviour is deliberate and shows up as a test change in the PR. It was added for task T07 (issue #52) of the [strategy alignment plan](plans/strategy-alignment-plan.md).

## Running it

```bash
npm ci
npm test                                # every suite, with coverage and the per-file floors
npm run test:serial                     # same suites in band with --detectOpenHandles, to find a leaked handle
npx jest tradinglogic --coverage=false  # only the engine suites, faster
```

`npm test` reports some tests as skipped. Those are the Deribit integration tests in `__tests__/deribit.int.test.js`, which skip when no testnet credentials are set. They are not part of this suite.

## How it works

- **Real engine, fake exchange.** Each test builds the real `TradingLogic` class on `__mocks__/fakeDataConnector.js`, an in-memory connector that implements the interface in `src/interfaces/iDataConnector.js` and records every call (`connector.callsTo('placeOrder')`). Order-flow tests assert on those recorded calls. Nothing talks to Deribit.
- **Fixed clock.** `useFixedClock()` in `__tests__/fixtures/harness.js` turns on Jest fake timers with `Date.now()` fixed at `NOW` (one hour after the first fixture bar). Promises, `nextTick` and `setImmediate` stay real.
- **Timeframes.** The harness sets HTF 15, ITF 5 and LTF 1 (minutes), all on `BTC-PERPETUAL`. With HTF / ITF = 3 the trend pivots need 2 bars on each side.
- **Fixtures.** `__tests__/fixtures/candles.js` holds small hand-built candle series with fixed timestamps (one bar per minute from `T0`). Each one has a comment saying what it shows: a clean Drop-Base-Rally and Rally-Base-Drop, a Rally-Base-Rally, a wick-only retest, a full retest, a multi-bar leg-out, a curve series with prices in each third and outside the range, a trade series, and pivot series for each trend.

| File | Covers |
|---|---|
| `tradinglogic.zones.unit.test.js` | `discoverZones`, `updateBaseMap`, `getZonePropertiesAdvanced`, the `charthelper` zone functions. Since T19 the tests that pin the pre-T19 detection set `zoneDetection: 'legacy'` and say so in their title |
| `tradinglogic.freshness.unit.test.js` | `getZoneTouchCount`, `isFreshZone`, freshness scores: the spec rules (visits, T20) and a `legacy` block that pins the count before T20 |
| `tradinglogic.curve.unit.test.js` | `determineCurve`, `getCurve`: the spec rules (nearest fresh zones, price outside the range, Unknown) and, in a `legacy` block, the rules before T22 |
| `tradinglogic.trend.unit.test.js` | `determineTrend`, the unknown-trend path: the spec rules and a `legacy` block |
| `engine.context.unit.test.js` | T22: the curve, the trend and the decision table on their own, with hand-built zones and candles; all 18 cells; the no-throw property test; the `contextRules` guard |
| `tradinglogic.trades.unit.test.js` | `determineTrades`, `getTradeOrder`, `getOpposingZone`, `getOddEnhancers`, `getLegsOut`, `getBORRratio` |
| `tradinglogic.sizing.unit.test.js` | `getRiskInTicks`, `getTradeSize`, `getLeverage`, `getRiskMultiplier`, `getMaxAccountRiskUSD`, `getAccountTotalUSD` |
| `tradinglogic.orders.unit.test.js` | `queueOrder`, `placeQueuedBracketOrders`, `handleMissedEntries`, `updateTrailStops`, `removeBrokenBracketOrders`. Since #179 a queued limit entry that finds price at its entry or inside its zone is not sent; the old stop-market entry is pinned in a `legacy exit rules` block |
| `tradinglogic.bars.unit.test.js` | `getAPIBars`, `addBarToMap`, `removeFirstBarFromMap`, `addSubscribedBarToMap`, `init` and its bar and order callbacks |
| `tradinglogic.bracket.unit.test.js` | The bracket order flow (entry first, `reduce_only` legs after the fill). Written for T02, not part of this suite |
| `engine.trademanager.repeat.unit.test.js` | Issue #121: a finished bracket uid is never placed again (under `exitRules: 'legacy'` never queued again either; under the spec rules a new trade with the same prices goes out under a repeat label, #193); every entry fill ends with legs placed or the position closed; restart, partial-fill and missed-entry neighbours; a synthetic backtest replay of the repeat signal under both settings. Not part of this suite |
| `engine.trademanager.zonepair.unit.test.js` | Issue #193: the zone pair of a uid; one bracket per zone pair queued or on the exchange (a newer decision replaces the queued one, a resting entry is kept, a restart's open order blocks the pair); the re-score of a queued bracket and of a resting entry (dropped or cancelled under the minimum, the fill visit excepted, partial fills, failed cancels, backoff); a pair traded again at the lower freshness; interactions with the #179 missed rule, item 25, the one-bracket guard, the risk limits, confirmation and seiden modes; the legacy settings; seeded replays that count entries and fills per zone pair (seeds 41 and 34); #206 pinned as kept behaviour: a fresh zone's entry sent, cancelled by item 25 and sent again (a synthetic case where the re-send fills; seed 34 sends one pair six times with no fill). Not part of this suite |
| `tradinglogic.events.unit.test.js` | The injected clock and the serial event queue (`enqueueEvent`, `drain`). Written for T10, not part of this suite |
| `engine.strategyengine.unit.test.js` | `StrategyEngine.evaluate` gives TradingLogic's answers on the fixtures. Written for T17, not part of this suite |
| `backtest.replay-equivalence.unit.test.js` | A seeded four-day synthetic replay through the real engine and the simulated broker: the ledger hash and the order calls, pinned on master before the #123 speed work. A change meant to keep every result must leave it passing. Not part of this suite |
| `engine.barseries.unit.test.js` | `BarSeries` gives the old copy-and-sort ranges and touch counts through appends, evictions, edits, inserts and clock moves (#123). Not part of this suite |
| `engine.boundedbars.unit.test.js` | Bounded bar maps (#134): each reader of old bars (zone rescan through the zone registry, confirmation tracker, trend window, freshness counters, one-pass zone selection) against what it gave with every bar, and 20-day synthetic replays under four rule sets run twice, evicting and keeping every bar (`retainAllBars`, a test-only switch), which must give the same ledger, order calls and decisions. Not part of this suite |
| `engine.modules.unit.test.js`, `iBroker.contract.unit.test.js` | The engine module boundaries, the parameters object and the Broker interface. Written for T17, not part of this suite |
| `engine.exits.unit.test.js` | T23: the exit plans along price paths, the stop moves (never away from profit, never to or past price), the technical trail on hand-built zones, the stop-buffer arithmetic, the confirmation entry, the missed-entry rule, the `exitRules` guard, and each rule with partial fills, a rejected stop edit, a failed cancel and a restart; a synthetic backtest replay per exit setting. Not part of this suite |
| `engine.exits.v08a.unit.test.js` | V08a: the structure trail (only toward profit, only from pivots confirmed on closed bars, no lookahead when later bars change) and the time stop (a reduce_only close; a stop or target filling around it, a rejected or partly filled close, a failed cancel, a restart), each on and off; the default-off config and parameter hashes; the `time_stop` exit reason; StrategyEngine and TradingLogic parity with each exit on and off; synthetic backtest replays. Not part of this suite |
| `engine.exits.v08b.unit.test.js` | V08b: the partial target. The leg's price and size (the two target legs never exceed the fill), the stop cut to the position and moved to breakeven after the partial fill, one-cancels-other with three legs, a rejected or partly filled partial leg, the partial and the stop on the same bar, a refused, thrown or silently dropped stop edit, an entry fill after the partial, a restart, the labels; on and off; the default-off config and parameter hashes; the trade log with two exit fills (R, fees in R, excursions, `partial_target`); StrategyEngine and TradingLogic parity on and off; synthetic backtest replays. Not part of this suite |
| `backtest.order-parity.v08b.unit.test.js` | V08b: order parity (as below) on a seeded replay with the partial target on, which reaches a partial fill and the stop edit after it. Not part of this suite |
| `engine.metalabel.unit.test.js` | V07 model: the pinned pre-registered settings, the feature encoding, the training set (only trades closed strictly before the decision, with a net R and zone features), the fit against its own optimality condition and a hand-computed intercept-only case, the break-even rule, the minimum training size, and a lookahead test (trades closing at or after the decision change nothing). See [variant-meta-label.md](variant-meta-label.md). Not part of this suite |
| `engine.metalabel-filter.unit.test.js` | V07b: the default-off config and parameter hashes against master, the run-config checks, the refusals outside a backtest (no trade source, no decision callback, not a backtest, StrategyEngine), the filter's skip and take in `TradingLogic.determineTrades` on hand-built trade histories, and a synthetic replay with the filter on whose ledger, order calls and decisions equal the filter off, where each decision's model read exactly the trades closed before it. Not part of this suite |
| `engine.minriskcost.unit.test.js` | V13: the cost-aware minimum risk on hand-computed cases (limit, market and stop-market entries; inverse and linear contracts; buy and sell; the exact boundary; the issue's worked example), the setting checks and the refusal to start without cost figures, the default-off config and parameter hashes, the run command's cost figures against what a SimBroker charges, the decision record, and StrategyEngine and TradingLogic parity with the filter off and on. Not part of this suite |
| `engine.minriskcost.lookahead.unit.test.js` | V13: the E06b lookahead check (shift, reflect, nudge, truncate at three cuts) on the zones scenario with the filter on and blocking a bracket. Not part of this suite |
| `engine.entryfilters-three.unit.test.js` | V02, V04 and V13 on together: a bracket is queued only when no filter blocks it; the reason is the first that blocks (slow trend, then funding, then minimum risk); the record and the intent carry all three filters' facts; StrategyEngine and TradingLogic agree. Not part of this suite |
| `engine.freshness.unit.test.js` | T20: the visit count on hand-built candles (no return, wick, body, one visit over several bars, two visits, a visit in progress, counting after the leg-out), scores, the one definition of fresh, and a property test that incremental counting equals a full recount. Written for T20, not part of this suite |
| `engine.risklimits.unit.test.js` | T24: each risk limit at, just under and just over its threshold, the trading day boundary, persistence across a restart, the kill switch, the live gate, the one choke point and its placement paths, protective orders never blocked, `flattenOnHalt`, bounded retries, and synthetic backtest replays of a daily-loss trip and a drawdown halt. Not part of this suite |
| `backtest.order-parity.unit.test.js` | E06d: the same seeded bars through the real engine on the Deribit adapter (network faked) and on the simulated broker; the order actions must be equal. See "Order parity" below. Not part of this suite |
| `eval.lookahead.unit.test.js` | E06b: the run command path on synthetic data for `zones`, `tsmom` and `carry`, with bars and funding changed from a cut time on (shift, reflect, nudge, truncate): nothing emitted before the cut may differ, plus leaky stand-ins that must be caught. See [eval-code.md](eval-code.md), "Lookahead test". `npm run eval:lookahead`. Not part of this suite |
| `eval.lookahead.runners.unit.test.js` | Portfolio leg isolation and walk-forward window boundaries on sparse synthetic bars, plus leaky controls for cross-leg reads and training selection, the pooled step fed pre-cut trades only (not a check of `summarise` itself), and a next-window scorer through the real walk-forward selection path. `npm run eval:lookahead`. Not part of this suite |
| `engine.restingentry.unit.test.js` | Issue #192, the invariant that an entry the engine sends ends in a fill or a cancel once price is crossed through it or passes the missed-entry line, so no resting entry blocks `canOpenNewBracket` for the rest of a run. It is bounded by price, not by time: there is no time-based expiry, and the 7-day bound in the replays is an empirical check on three seeds, not a rule. Not covered: a cancel that races a fill or times out, a partial fill followed by a missed-entry move, a zone invalidation while the entry rests, and live queue position (the `touch` fill rule is optimistic); a cancel that fails once is covered. Spec rules: only limit entries at the proximal line, cancelled toward the target at `missedEntryFraction`, filled when price runs through it. Legacy rules: the stop-market entry from inside the zone is cancelled once price is past `missedEntryCancelFraction` of the reward on either side. A guard test fails, with the reason in its message, if the spec rules ever send a non-limit, non-market entry while `specHandleMissedEntries` cancels only toward the target (the combination that stalled before #184). The simulated broker's fill rules (`trade_through`, `touch`, `penetrate_n`) and a gap through the zone, and seeded 12-day replays under both rule sets. Not part of this suite |
| `engine.zones.unit.test.js` | The spec zone detection, invalidation, the bar-eviction rule, the wrong-side bracket guard and the `zoneDetection` switch. Written for T19, not part of this suite |
| `engine.zonefeatures.unit.test.js` | V10a and V10b: the fair value gap, order block, sweep, volume ratios and nesting on hand-built candles (demand and supply, the equal and just-over edges, a missing or zero volume, too few bars), only closed bars read, the features stored once per zone, a replay whose decisions before a cut time do not change when later bars do, and a replay that gives the same decisions with and without bar eviction. See [zone-features.md](zone-features.md). Not part of this suite |
| `engine.zonebreak.unit.test.js` | V03: the break-and-retest rules on hand-built bars through the engine's own zone detection: supply and demand breaks, a bar still forming, an old break, a depth invalidation, fresh and not fresh when broken, entry, stop and target, the reward-to-risk filter, the retest window (no retest, close back inside, a gap through the entry) and the `zoneTradeMode` checks. Not part of this suite |
| `engine.zonebreak-engine.unit.test.js` | V03: `TradingLogic` and `StrategyEngine` queue the same brackets with `zoneTradeMode` absent, `reversal` and `break_retest`; no reversal trade in break mode; the decision record; sizing; the start-up refusals; the retest window in `TradeManager.expireBreakRetests`. Not part of this suite |
| `backtest.zonebreak.unit.test.js` | V03: synthetic replays through the simulated broker (retest filled and target hit, window ended, close back inside before placement, gap through the entry, the reversal rules on the same bars, no lookahead); a config without `zoneTradeMode` or with `reversal` has master's config and parameter hash (pinned on master at 54363d7); the refusals. Not part of this suite |
| `engine.otascore.unit.test.js` | Issue #421: the `ota` score mode, from the "testable as" lines of `docs/plans/ota-core-alignment.md` section 1 (rules 1.1 to 1.10, each test named by its rule): the six enhancers, the total, the score-to-action map, the start-up refusals (P21), the same scores through `StrategyEngine` and `TradingLogic`, the re-score of a queued bracket, and that the default parameters and the other two modes did not move |
| `engine.slowtrend.unit.test.js` | V02: the slow trend on hand-built daily bars (up, down, mixed, flat, too little history, a gap, the 08:00 boundary, no lookahead), its agreement with the benchmark's direction, the gate's branches and the `slowTrendGate` checks. Not part of this suite |
| `engine.slowtrend-gate.unit.test.js` | V02: `TradingLogic` and `StrategyEngine` queue and block the same brackets, gate on and off, on the fixtures with 90 daily bars added before them; the decision record, once per bracket; no cancel of a queued bracket; no lookahead; the start-up refusals. Not part of this suite |
| `backtest.slowtrend-config.unit.test.js` | V02: a config without `slowTrendGate` or with `off` has master's config hash and parameter hash (pinned on master at 3180696); `on` reaches the engine and the trial record; the refusals. Not part of this suite |
| `engine.fundingfilter.unit.test.js` | V04: the funding-decile rule on hand-built hourly rows (the 8-hour measure, gaps, the trailing window, the top-decile boundary, ties, one side only, too little history, the hour-end knowledge time, no lookahead) and the `fundingFilter` checks. Not part of this suite |
| `engine.fundingfilter-gate.unit.test.js` | V04: `TradingLogic` and `StrategyEngine` queue and block the same brackets, filter off and on (hot, flat and short funding), on the fixtures; the decision record, once per bracket; no cancel of a queued bracket; no lookahead; the refusals with no funding source. Not part of this suite |
| `backtest.fundingfilter-config.unit.test.js` | V04: a config without `fundingFilter` or with `off` has master's config hash and parameter hash (pinned on master at 9c96984); `on` reaches the engine and the trial record; the look-back goes through the holdout guard; a seeded replay with later funding rows changed decides the same before them; the refusals. Not part of this suite |
| `engine.fundingfilter-refusals.unit.test.js` | V04, issue #234: `StrategyEngine` and `TradingLogic` refuse `fundingFilter: "on"` with `zoneTradeMode: "break_retest"` and an empty `fundingRows` array; with the filter off both are accepted. Not part of this suite |
| `engine.entryfilters-combined.unit.test.js` | V02 and V04 both on: a bracket is queued only when neither blocks it; the reason is the first filter that blocks (slow trend, then funding) and the record carries both filters' facts; `TradingLogic` and `StrategyEngine` agree. Not part of this suite |
| `backtest.aggregator.calendar.unit.test.js` | Issue #155, the backtest side: weekly and monthly buckets on Deribit's 08:00 UTC daily open (week from Monday 08:00, month from the 1st at 08:00, 28 to 31 days, December into January); weekly and monthly bars from Deribit daily bars with hand-computed OHLCV, partial first and last periods flagged incomplete; the lookahead guard (a week or month is never read before it closes); 1-minute bars give the same weeks and months as the days built from them; validation of the base and bucket offsets; `HistoricalDataConnector` with `1M`, `1W` and `1D` (fired highest first, only once closed) and the warm-up start for them. Not part of this suite: the live Deribit connector and the engine start-up checks (the second half of #155) |
| `engine.weeklymonthly.unit.test.js` | Issue #155, the engine side: every timeframe the existing presets and fixtures use keeps its length and its close; a month is a nominal 30 days whatever the wall clock says (it used to be the wall clock's month); a month bar closes on the next 1st at 08:00 UTC (31-, 30-, 29- and 28-day months, December into January); `TradingLogic` on the monthly preset (constructs live, `getClosedBars` with a month bar); the history windows of the monthly preset and of the weekly preset with a 60-minute LTF. Not part of this suite: a full replay on the weekly or monthly preset |
| `deribit.calendar-bars.unit.test.js` | Issue #155, the live side: the `Deribit` connector builds `1W` and `1M` from daily bars (hand-computed bars, the forming period last, the same bars as the backtest aggregator from the same days, requests of at most 1000 days, days off the 08:00 UTC grid refused with a log line); a failed request in any chunk or a missing day gives no bars, while no data before the instrument existed does not; `subscribeBars` reads the period so far, turns each daily update into the whole week or month bar, starts a new bar on a new period and ignores a late one, and sends no bar from part of a period (a failed or empty first read, a new period first seen mid-week, a day missed during a reconnect) until a fresh read fills it; 1D, 1W and 1M share Deribit's daily channel with one handler, and a listener that throws or rejects is logged without stopping the others. Not part of this suite: a live call (the client is faked) |

Since T17 (issue #62) the rules these tests reach through `TradingLogic` live in pure modules under `src/engine/`
and the order side in `src/engine/trademanager.js`; see [architecture.md](architecture.md) for which module holds
what. The tests still drive the real `TradingLogic`, whose methods delegate to those modules.

The spec-correct counterpart of this suite is the code eval ([eval-code.md](eval-code.md)): a library of golden fixtures with one expected answer per spec rule. This suite pins what the engine does today; the code eval pins what the spec says.

Three kinds of test live in these files:

1. **Golden tests** pin current behaviour that matches the spec or that the spec does not cover.
2. **Known-defect tests** pin current behaviour that the plan (section 4) lists as wrong. The title starts `KNOWN DEFECT (Tnn)` and the body has a `// KNOWN DEFECT (plan section 4, <area>): fixed by Tnn.` comment.
3. **Spec rules** are `test.failing(...)` tests, grouped under `describe('spec rules (not implemented yet)')` in each file. Each states a rule from `wiki/TradingStrategyDoc_text_only.md` that the code does not meet yet. Jest reports a `test.failing` test as passed while its assertion fails. Once the assertion passes, Jest fails the test with "Failing test passed even though it was supposed to fail".

## Changing behaviour on purpose

When a task fixes a defect or implements a spec rule:

1. Make the change in `src/`.
2. Run `npx jest tradinglogic --coverage=false`. The known-defect tests for that defect now fail, and the matching `test.failing` tests now fail with "Failing test passed even though it was supposed to fail".
3. For each `test.failing` that now passes, change `test.failing(` to `test(` and move it out of the `spec rules (not implemented yet)` block.
4. Delete each known-defect test the change fixes, or rewrite it to pin the new, correct result. Do not just flip the expected value without saying why.
5. List every test you changed, and why, in the PR description. A golden test that changes without a reason in the PR is a regression.
6. If coverage of `src/tradinglogic.js` moves, update its floors in `jest.config.js` to whole numbers just under the new measured values.

Never edit a fixture to make a test pass. Add a new fixture instead, so the old tests keep their meaning.

## Pinned defects

From the plan, section 4. Each is still present in the code and has at least one known-defect test.

Fixed by T21 (issue #66) and no longer pinned as defects: the strength angle (price over milliseconds, always about
0), the odds enhancers scored on the opposing zone, the profit zone as one HTF number and the fixed minimum score of 7.
The old scoring is still selectable as `scoringRules: 'legacy'` (a backtest only: the constructors, `init` and
`StrategyEngine` refuse it otherwise), and the `legacy scoring` blocks in the trades test and the replay-equivalence test
pin it, so an A/B backtest compares against exactly what ran before.

Fixed by T20 (issue #65) and no longer pinned as defects: wick-only touches were ignored and one crossing still
counted as fresh. The pre-T20 count is still selectable as `freshnessRules: 'legacy'` (a backtest only: the
constructors and `init` refuse it otherwise), and the `legacy freshness rules` block in the freshness tests pins it.

Fixed by T19 (issue #64) and no longer pinned as defects: legs were not checked (continuation bases counted), the
type followed the price (a broken zone flipped) and the distal line used the body. The pre-T19 detection is still
selectable as `zoneDetection: 'legacy'` for backtest comparison, and its tests now say "legacy detection" in their
titles. The constructor and `init` refuse `legacy` unless the engine was built with `{backtest: true}` (the
backtest runner does this): the same guard T22 added for `contextRules`.

Changed by issue #179, a rule change rather than a pinned defect: a queued limit entry that finds price at its entry or
past it toward the stop (inside the zone, on the stop or beyond) is not sent and leaves the queue (spec section 10).
Before, it went out as a stop-market order at the entry price, a taker fill. The old conversion stays under
`exitRules: 'legacy'` (a backtest only) and is pinned in the `legacy exit rules` block of the orders test and by a
seeded replay in `engine.exits.unit.test.js` that counts entries by order type and liquidity under both settings. Tests
whose price sat exactly on a limit entry now use a price above it, and the replay-equivalence values under the default
`exitRules: 'spec'` were regenerated (see that test's header).

Changed by issue #193, a rule change rather than a pinned defect: under `exitRules: 'spec'` a zone pair (direction and
the two zone times, not the prices) has at most one bracket queued or on the exchange, a bracket's score is read again
with the freshness of now before its entry is placed and while it rests, and a pair may trade again when a later
decision meets the minimum score (spec section 5, item 45). Before, the queue and the repeat guard were keyed by the
bracket uid, whose stop and target move by a few ticks between bars. The old queue stays under `exitRules: 'legacy'`
(a backtest only). Tests that pinned "a finished uid is never queued again" in `engine.trademanager.repeat` now run
under the legacy setting, each with a spec counterpart. The replay-equivalence hashes under the default
`exitRules: 'spec'` moved, because the last entry of that replay is now the newer decision for its zone pair; the
counts did not (see that test's header).

No defect is pinned as a `KNOWN DEFECT` any more: T21 fixed the last two (the strength angle and the odds enhancers
scored on the opposing zone) and T23 fixed the trail.

Not pinned, because they are already fixed: the instrument defect (fixed by T25, issue #70: zones came from `BTC-PERPETUAL` but orders went to the most liquid dated future; now one `instrument` serves every timeframe and every order, and the old map is only `marketSetup: 'legacy'`, which a backtest can select and a live start-up refuses; `tradinglogic.bars.unit.test.js` pins it under "legacy market setup", and `engine.market.unit.test.js` pins the presets), the sizing defects (risk capped at the tick size so size ignored the stop distance, size rounded up, an inverted leverage clamp) and the floored reward-to-risk ratio (fixed by T18, issue #63: `sizing.positionSize` sizes from the stop distance and rounds down, `getBORRratio` returns the raw ratio; the old sizing stays only as `sizingMode: 'legacy'`, which a backtest can select and a live run refuses, and `tradinglogic.sizing.unit.test.js` pins it under "legacy sizing"), the curve, trend and decision-table defects (fixed by T22: the curve used the latest zones and called price outside the range Equal, the trend had no tolerance and an unknown trend threw, and two matrix cells read the ITF zone). The old behaviour is still selectable with `contextRules: 'legacy'`, in a backtest only, and the `legacy` blocks in the curve, trend, trades and bars tests pin it, so an A/B backtest compares against exactly what ran before. The unknown-trend crash of `init` and the overlapping `handleOpenOrders` calls (fixed by T10, issue #55; `tradinglogic.bars.unit.test.js` now pins the fixed behaviour), the zone update and bar eviction defects (fixed by T11, issue #56: `updateBaseMap` now calls `pop()`, and `removeFirstBarFromMap` evicts from the bar map of the timeframe, keeping every bar from the oldest known zone onward; since #134 the spec rules keep only the bars a reader still needs, and the old rule stays under the legacy rule sets, where the `removeFirstBarFromMap` tests pin it), the bracket safety and `placeBracketOrder` result defects (fixed by T02, PR #77) and the Dockerfile run path (fixed by T01, PR #76). The trail stop that stepped by 1R with no preset plan, the stop on the distal line with no buffer and the fixed 2/3 missed-entry rule were fixed by T23 (issue #68): the old rules stay as `exitRules: 'legacy'`, in a backtest only, and the `legacy exit rules` blocks in `tradinglogic.orders.unit.test.js` pin them (the former `KNOWN DEFECT (T23)` test is the first of them). Tests written before T23 whose prices sit on the zone lines (trade selection, the backtest machinery) set `ZONE_LINE_EXITS` from the harness: the opposing-zone target and no stop buffer. The plan's "any position in profit is closed when no orders remain" rule was replaced in T02 by `reconcileOrphanPosition`, which the bracket test covers. Nothing here pins `src/deribit.js`; the fake connector stands in for it.

## Spec rules not implemented yet

1 `test.failing` test. Spec sections refer to `wiki/TradingStrategyDoc_text_only.md`. The five zone
rules (T19) were implemented by issue #64, the three freshness rules (T20) by issue #65, the four odds-enhancer rules
(T21: entry zone, profit zone per trade, ATR strength, minimum score 8) by issue #66 and the two Plan #1 rules (T23)
by issue #68; they are normal tests now. Weekly and monthly bars (spec section 2) were supplied by issue #155; their
two tests in `engine.market.unit.test.js` are normal tests now. The row "the bar map holds its loaded size even while an old zone exists"
was closed by issue #134 with no expiry rule (the engine's readers of old bars were bounded instead, see
`docs/architecture.md`, "Bounded bar maps"); its test in `tradinglogic.bars.unit.test.js` is a normal test now.

| Rule | Spec section | Test file | Task |
|---|---|---|---|
| A 240-minute LTF (`weekly` preset default) can be supplied live | 2 | market | needs the connector to build 240-minute bars (Deribit has no 4h) |

## Driving the engine in a test or a replay

Two hooks added by T10 (issue #55) let a test or a backtest control the engine without Jest fake timers.

**A fake clock.** Every time the engine reads (`getAPIBars` windows, `getBars` ranges, the bracket release grace
period, orphan uids) comes from `this.clock.now()`. Pass your own clock as the third constructor argument:

```js
const clock = {t: Date.UTC(2024, 0, 1), now() { return this.t; }};
const tl = new TradingLogic(connector, false, {clock: clock});
clock.t += 60 * 1000;   // "now" moves only when you move it
```

Without the option the engine uses the wall clock, as before. `useFixedClock()` in the harness still works,
because the default clock reads `Date.now()`.

**Waiting for the event queue.** Bar callbacks, order-update callbacks and the start-up steps of `init` run one
at a time through `tl.enqueueEvent(type, handler)`. After feeding events in, wait until the engine has finished:

```js
connector.emitBar(instrument, timeframe, update);   // or emitOrderUpdate(instrument, orders)
connector.emitOrderUpdate(instrument, orders);
await tl.drain();                                    // resolves when nothing runs and nothing waits
```

Each `emit...` call of the fake connector also resolves to the callback's result: `true` when the event was
handled, `false` when its handler threw (the error is printed with `console.error`, and the next event still
runs). `tl.getEventQueueLength()` is the number of events waiting. Do not call `drain()` from inside a handler: it
rejects there, because it would wait for itself. `maxEventQueueLength` (constructor option, default 100) sets when
a warning about a growing queue prints, and `maxEventDurationMs` (default 60000) sets when an error line about a
long-running handler prints. That alarm uses a real timer, so a test with Jest fake timers drives it with
`jest.advanceTimersByTime()`.

## Order parity

A backtest says something about live trading only if the engine sends the simulated broker the orders it would send
the exchange. `__tests__/backtest.order-parity.unit.test.js` (E06d, issue #90) guards that. Each scenario runs one
seeded bar stream through the real `TradingLogic` twice:

- **Simulated:** engine, `HistoricalDataConnector`, `SimBroker`. This is `npm run backtest`.
- **Live:** engine, the real `Deribit` adapter (`src/deribit.js`), the real `Connection` class of
  `deribit-v2-ws-gitchrisqueen`, and a fake `sendMessage`. That method is the network boundary, so no socket, key or
  testnet is used, and the adapter's request building and the library's own JSON-RPC building both run. The fake
  exchange behind it is a second `SimBroker`, so an order that reaches it fills as it would in a backtest.

The helpers are in `__tests__/fixtures/order-parity.js`. Compare the two lists with each other: the suite pins no
hash, so a rule change (odds enhancers, risk limits) moves both runs together and needs no regeneration. It fails
when the adapter, the broker or the engine's calls to them make the paths differ. Set `PARITY_DEBUG=1` to see the
engine's console output while a scenario runs.

**Normal form.** Every order action is `place`, `edit`, `cancel` or `close`, with the simulated time, and for a place:
instrument, side, order type (`limit`, `stop_market`, `market`), size, price (limit only), stop price (stop-market
only), label and reduce-only. An edit has the order id, size and stop price; a cancel the label; a close the
instrument and `market`.

**Differences found, and how each is handled**

| Difference | Handling |
|---|---|
| The simulated broker takes one `price` argument for all order types, Deribit takes `price` or `stop_price`, and a market order has neither | Normalised: both sides are read as limit price, stop price or none. The wire-shape test checks the real key set of each request |
| `SimBroker` sends a `\|stop` or `\|target` label reduce-only whatever the flag says; Deribit sets `reduce_only` for those labels too | Normalised to the effective flag. A direct test pins the `SimBroker` rule, so a drift there fails |
| A close is a reduce-only market order labelled `close_position` in `SimBroker`, `private/close_position` with type `market` on Deribit | Normalised to one `close` action |
| The replay connector fills a close at the next bar's open and keeps a repeat close before then from opening a second order; live the close fills within milliseconds | Not an order-stream difference: the engine sends the same closes on both paths, and the fake exchange applies the same guard. It cannot change a result because a repeat close finds the position already closed live |
| A refused `editStopOrder` | Same on both sides since issue #151: Deribit and `SimBroker` resolve `false` and neither throws. `TradeManager.moveStop` alerts on `false` or a throw and the next poll retries; `fitStopToPosition` closes the rest at market |
| An order type outside the six strings | Same on both sides since issue #156: `Deribit.placeOrder` and `SimBroker` reject with an error that ends `unsupported order type <type>`, and Deribit sends nothing. A direct test pins it. The engine takes its types from `getOrderTypes()`, so it cannot send one today. `TradeManager` treats the rejection like any refused order (`getOrderPromise` rejects): a failed entry is cancelled by its label and the bracket released when nothing of it is armed, a failed protective leg flattens the bracket, and a failed time-stop close is retried on the next poll |
| A malformed argument: a missing or blank label, a size that is not a finite number above 0, or a price that is not one for a type that takes a price (every type but the two market types) | Same on both sides since issue #258: both call `validateOrderArgs` (`src/interfaces/orderargs.js`) before building a request, and reject with `<Broker>: missing order label`, `<Broker>: invalid order size <size>: must be a finite number above 0` or `<Broker>: invalid order price <price> for <type>: must be a finite number above 0`. Deribit sends nothing and `SimBroker` queues nothing. Exchange-side grid rules (tick, contract size) stay in `SimBroker`. `TradeManager` handles these rejections as it does any other (`getOrderPromise` rejects) |

**What it covers.** Place, edit, cancel and close, with the fields above, over six scenarios: spec rules with limit
entries, plan 2 exits with the technical trail, the zone-target plan, the backtest-only legacy exit rules, confirmation
(market) entries, and a position the engine did not open (a market close). As a set they must reach an entry that fills
with reduce-only stop and target legs, a stop edit, the cancel of an unfilled entry and a market close. Each scenario
must place orders and reach fills. Four mutants of the adapter (a dropped edit, a limit price one tick off, a dropped
cancel, a size one contract short) must each make the comparison fail. They run on the legacy exit rules scenario:
since #179 it is the one that reaches both a stop edit and an entry cancel. Since #197 the default seed no longer
reaches a stop edit there, so that scenario takes the first seed of its candidate list (seed 1 first) that reaches both.

**What it does not cover.**

- Exchange-side behaviour: stops trigger on mark price live and on trade price in the simulation (see
  [backtest-simbroker.md](backtest-simbroker.md)), the exchange's own order validation, rate limits, partial fills, and what Deribit
  answers to a close on a flat position.
- The data side. Bars, the account, the price and the instrument list are read from the replay connector in both
  runs; the live adapter's `getBars`, ticker, portfolio and `init` handshake are not exercised.
- Limit-order time-in-force and post-only handling: a limit that would cross the book is filled at its price in the
  simulation; live it follows the exchange's rules for the order.
- Failures: a rejected order or a failed cancel on the wire. The exit and order suites cover those with the fake
  connector.

**When a parity test fails.**

1. The title says which layer: `the live path sends the same order actions` (the lists differ), `the same orders fill`
   (the lists match but fills do not: an argument the normal form does not carry), `wire shape` (a request key changed;
   after a deliberate upgrade of `deribit-v2-ws-gitchrisqueen`, update `SHAPE` in that test), a mutant test (the
   comparison no longer catches a regression: the normal form lost a field) or a direct-broker test.
2. Re-run the one scenario with the engine's console output on:
   `PARITY_DEBUG=1 npx jest __tests__/backtest.order-parity.unit.test.js --coverage=false -t 'order parity, <start of the scenario name>'`
   (`-t` is a regular expression, so stop before any parenthesis in the name). The
   whole file runs in under a minute on an idle machine (about 30 seconds measured once on 2026-12-03, not reproduced by CI).
3. The failure message of the test `the live path sends the same order actions` names the first differing action by index, with the simulated and the live
   form and both counts. Read it against the table above.
4. Decide where the difference lives: the adapter (`src/deribit.js`), the broker (`src/backtest/simbroker.js`) or the
   engine's call to either. A new difference that cannot change a trading result is normalised in `normalizeSim` or
   `normalizeWire` with a new table row; any other is fixed in its own PR, or pinned as a `KNOWN DEFECT` with an issue.

**Adding a scenario.** Add an entry to `SCENARIOS` in the test file: engine `params`, the `replay` options for
`syntheticReplay` (seed, days), and optionally `prepare(replay)` to seed the exchange before the first bar. The
per-scenario tests run for it without more code. A scenario that places no orders fails the test `the run places orders and reaches fills`, so pick a seed
that trades: `PARITY_DEBUG=1 npx jest __tests__/backtest.order-parity.unit.test.js --coverage=false -t 'reaches fills'`
prints the counts of each action kind and the number of fills per scenario. A scenario may list candidate `seeds` and a
`wants` check instead of one seed (the confirmation scenario does, because market entries are rare); the first seed
whose simulated run satisfies `wants` is used. When a new difference between the paths shows up, normalise it in `normalizeSim` or `normalizeWire` and add
a row to the table above with the reason it cannot change a trading result, or pin it as a `KNOWN DEFECT` with an issue.

## Reading the engine's log

Since T10 (issue #55) an error inside one event no longer ends the process. The engine logs it and handles the
next event. These lines print with `console.error` or `console.warn` whether or not debug is on, so search the
process output for them (the Node process's stdout and stderr; for the Docker image, `docker logs <container>`):

| Line starts with | Meaning | What to do |
|---|---|---|
| `[TradingLogic.js] ERROR Event <type> failed:` | The handler for that event threw; the stack follows. The next event ran. | Read the stack. A repeat on every `bar:<LTF>` event means the engine cannot decide trades (for example `Trend is not known`); open orders are still polled. |
| `[TradingLogic.js] ERROR Startup finished with failed events:` | `init` finished, but the named start-up events failed (see below). The engine is running and subscribed. | Read the matching `Event ... failed` lines above it. |
| `[TradingLogic.js] ERROR Event <type> has been running for` | One handler has run longer than `maxEventDurationMs`. Every later event, order updates included, waits behind it. | Treat it as stuck. Check the exchange connection; restart the process if it does not clear. |
| `[TradingLogic.js] WARNING Event queue has` | More than `maxEventQueueLength` events are waiting. | Same as above: a handler is slow or stuck. |

Start-up event types:

- `startupReconcile`: the first open-orders reconcile failed. The next LTF bar or order update reconciles again.
- `startupAssess:<tf>`: assessing that timeframe failed (for example `Trend is not known` on the LTF). It is
  assessed again on that timeframe's next new bar.
- `startupLoadBars:<tf>`: loading that timeframe's history failed. This one still stops `init`: it rejects with
  `Loading bars for timeframe <tf> failed`, as before T10.

## Coverage

`src/tradinglogic.js` has per-file floors in `jest.config.js`. Statement coverage went from 46.48% (bracket test only) to 91.51% with this suite. The lines left uncovered are mainly the error and retry branches of the bracket-safety code, and debug logging.
Since T17 each file under `src/engine/` has its own floors too; the bracket-safety code and its uncovered error
branches are now in `src/engine/trademanager.js`.
