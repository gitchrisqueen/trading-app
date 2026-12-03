# Testing the trading engine

`src/tradinglogic.js` has a characterisation ("golden") suite. It records what the engine does today, bugs included, so that every later change to its behaviour is deliberate and shows up as a test change in the PR. It was added for task T07 (issue #52) of the [strategy alignment plan](plans/strategy-alignment-plan.md).

## Running it

```bash
npm ci
npm test                                # every suite, with coverage and the per-file floors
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
| `tradinglogic.orders.unit.test.js` | `queueOrder`, `placeQueuedBracketOrders`, `handleMissedEntries`, `updateTrailStops`, `removeBrokenBracketOrders` |
| `tradinglogic.bars.unit.test.js` | `getAPIBars`, `addBarToMap`, `removeFirstBarFromMap`, `addSubscribedBarToMap`, `init` and its bar and order callbacks |
| `tradinglogic.bracket.unit.test.js` | The bracket order flow (entry first, `reduce_only` legs after the fill). Written for T02, not part of this suite |
| `engine.trademanager.repeat.unit.test.js` | Issue #121: a finished bracket uid is never queued or placed again; every entry fill ends with legs placed or the position closed; restart, partial-fill and missed-entry neighbours; a synthetic backtest replay of the repeat signal. Not part of this suite |
| `tradinglogic.events.unit.test.js` | The injected clock and the serial event queue (`enqueueEvent`, `drain`). Written for T10, not part of this suite |
| `engine.strategyengine.unit.test.js` | `StrategyEngine.evaluate` gives TradingLogic's answers on the fixtures. Written for T17, not part of this suite |
| `backtest.replay-equivalence.unit.test.js` | A seeded four-day synthetic replay through the real engine and the simulated broker: the ledger hash and the order calls, pinned on master before the #123 speed work. A change meant to keep every result must leave it passing. Not part of this suite |
| `engine.barseries.unit.test.js` | `BarSeries` gives the old copy-and-sort ranges and touch counts through appends, evictions, edits, inserts and clock moves (#123). Not part of this suite |
| `engine.modules.unit.test.js`, `iBroker.contract.unit.test.js` | The engine module boundaries, the parameters object and the Broker interface. Written for T17, not part of this suite |
| `engine.exits.unit.test.js` | T23: the exit plans along price paths, the stop moves (never away from profit, never to or past price), the technical trail on hand-built zones, the stop-buffer arithmetic, the confirmation entry, the missed-entry rule, the `exitRules` guard, and each rule with partial fills, a rejected stop edit, a failed cancel and a restart; a synthetic backtest replay per exit setting. Not part of this suite |
| `engine.exits.v08a.unit.test.js` | V08a: the structure trail (only toward profit, only from pivots confirmed on closed bars, no lookahead when later bars change) and the time stop (a reduce_only close; a stop or target filling around it, a rejected or partly filled close, a failed cancel, a restart), each on and off; the default-off config and parameter hashes; the `time_stop` exit reason; StrategyEngine and TradingLogic parity with each exit on and off; synthetic backtest replays. Not part of this suite |
| `engine.freshness.unit.test.js` | T20: the visit count on hand-built candles (no return, wick, body, one visit over several bars, two visits, a visit in progress, counting after the leg-out), scores, the one definition of fresh, and a property test that incremental counting equals a full recount. Written for T20, not part of this suite |
| `engine.zones.unit.test.js` | The spec zone detection, invalidation, the bar-eviction rule, the wrong-side bracket guard and the `zoneDetection` switch. Written for T19, not part of this suite |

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

No defect is pinned as a `KNOWN DEFECT` any more: T21 fixed the last two (the strength angle and the odds enhancers
scored on the opposing zone) and T23 fixed the trail.

Not pinned, because they are already fixed: the instrument defect (fixed by T25, issue #70: zones came from `BTC-PERPETUAL` but orders went to the most liquid dated future; now one `instrument` serves every timeframe and every order, and the old map is only `marketSetup: 'legacy'`, which a backtest can select and a live start-up refuses; `tradinglogic.bars.unit.test.js` pins it under "legacy market setup", and `engine.market.unit.test.js` pins the presets), the sizing defects (risk capped at the tick size so size ignored the stop distance, size rounded up, an inverted leverage clamp) and the floored reward-to-risk ratio (fixed by T18, issue #63: `sizing.positionSize` sizes from the stop distance and rounds down, `getBORRratio` returns the raw ratio; the old sizing stays only as `sizingMode: 'legacy'`, which a backtest can select and a live run refuses, and `tradinglogic.sizing.unit.test.js` pins it under "legacy sizing"), the curve, trend and decision-table defects (fixed by T22: the curve used the latest zones and called price outside the range Equal, the trend had no tolerance and an unknown trend threw, and two matrix cells read the ITF zone). The old behaviour is still selectable with `contextRules: 'legacy'`, in a backtest only, and the `legacy` blocks in the curve, trend, trades and bars tests pin it, so an A/B backtest compares against exactly what ran before. The unknown-trend crash of `init` and the overlapping `handleOpenOrders` calls (fixed by T10, issue #55; `tradinglogic.bars.unit.test.js` now pins the fixed behaviour), the zone update and bar eviction defects (fixed by T11, issue #56: `updateBaseMap` now calls `pop()`, and `removeFirstBarFromMap` evicts from the bar map of the timeframe, keeping every bar from the oldest known zone onward, so the map is not yet bounded in practice, see the last row of the spec rules table), the bracket safety and `placeBracketOrder` result defects (fixed by T02, PR #77) and the Dockerfile run path (fixed by T01, PR #76). The trail stop that stepped by 1R with no preset plan, the stop on the distal line with no buffer and the fixed 2/3 missed-entry rule were fixed by T23 (issue #68): the old rules stay as `exitRules: 'legacy'`, in a backtest only, and the `legacy exit rules` blocks in `tradinglogic.orders.unit.test.js` pin them (the former `KNOWN DEFECT (T23)` test is the first of them). Tests written before T23 whose prices sit on the zone lines (trade selection, the backtest machinery) set `ZONE_LINE_EXITS` from the harness: the opposing-zone target and no stop buffer. The plan's "any position in profit is closed when no orders remain" rule was replaced in T02 by `reconcileOrphanPosition`, which the bracket test covers. Nothing here pins `src/deribit.js`; the fake connector stands in for it.

## Spec rules not implemented yet

4 `test.failing` tests. Spec sections refer to `wiki/TradingStrategyDoc_text_only.md`. The five zone
rules (T19) were implemented by issue #64, the three freshness rules (T20) by issue #65, the four odds-enhancer rules
(T21: entry zone, profit zone per trade, ATR strength, minimum score 8) by issue #66 and the two Plan #1 rules (T23)
by issue #68; they are normal tests now.

| Rule | Spec section | Test file | Task |
|---|---|---|---|
| Weekly bars (HTF of the `weekly` preset) can be supplied | 2 | market | needs weekly bars in the aggregator and the connector |
| Monthly bars (HTF of the `monthly` preset) can be supplied | 2 | market | needs monthly bars in the aggregator and the connector |
| A 240-minute LTF (`weekly` preset default) can be supplied live | 2 | market | needs the connector to build 240-minute bars (Deribit has no 4h) |
| The bar map holds its loaded size even while an old zone exists. Today, once a zone sits near the start of the window, eviction is skipped and the map grows by one bar per new bar (about 1440 a day on the 1-minute LTF). Since #123 range reads are binary searches and touch counts are extended bar by bar, but `determineTrend` still reads every ITF bar and each new zone is counted from its end, so the work per bar and the memory still grow with the map. Watch the debug log line `Bar map for timeframe <tf> not trimmed ... Bars held: <n>`, which appears on every new bar while this holds. Since T19 an invalidated zone (spec section 5.1) is removed and no longer holds bars, so invalidation is the expiry rule for broken zones; a zone that is never invalidated is still kept, with its bars, so this test still fails. A time-based expiry is not in the source (spec section 12 item 36) and needs the spec owner (issue #134) | 12 item 36 | bars | none yet, needs the spec owner |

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
