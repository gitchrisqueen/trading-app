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
| `tradinglogic.zones.unit.test.js` | `discoverZones`, `updateBaseMap`, `getZonePropertiesAdvanced`, the `charthelper` zone functions |
| `tradinglogic.freshness.unit.test.js` | `getZoneTouchCount`, `isFreshZone` |
| `tradinglogic.curve.unit.test.js` | `determineCurve`, `getCurve`, including price outside the range |
| `tradinglogic.trend.unit.test.js` | `determineTrend`, the unknown-trend path |
| `tradinglogic.trades.unit.test.js` | `determineTrades`, `getTradeOrder`, `getOpposingZone`, `getOddEnhancers`, `getLegsOut`, `getBORRratio` |
| `tradinglogic.sizing.unit.test.js` | `getRiskInTicks`, `getTradeSize`, `getLeverage`, `getRiskMultiplier`, `getMaxAccountRiskUSD`, `getAccountTotalUSD` |
| `tradinglogic.orders.unit.test.js` | `queueOrder`, `placeQueuedBracketOrders`, `handleMissedEntries`, `updateTrailStops`, `removeBrokenBracketOrders` |
| `tradinglogic.bars.unit.test.js` | `getAPIBars`, `addBarToMap`, `removeFirstBarFromMap`, `addSubscribedBarToMap`, `init` and its bar and order callbacks |
| `tradinglogic.bracket.unit.test.js` | The bracket order flow (entry first, `reduce_only` legs after the fill). Written for T02, not part of this suite |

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

| Defect | Test file | Fixed by |
|---|---|---|
| Strength angle is atan(price / milliseconds), so it is always about 0; uses `legEnd.low` for `legEnd.high` | trades | T21 |
| Odds enhancers are scored on the opposing zone, not the entry zone | trades | T21 |
| Risk is capped at the tick size, so size ignores stop distance; size rounds up; leverage clamp is inverted (always 1x) | sizing | T18 |
| `getBORRratio` floors the ratio | trades | T18 |
| Zones: legs are not checked (continuation bases count); type follows price, so a broken zone flips; distal uses the body | zones, curve | T19 |
| Freshness: wick-only touches are ignored | freshness | T20 |
| Curve uses the latest zones, not the nearest; price outside the range is Equal | curve | T22 |
| An unknown trend throws from `determineTrades`, and `init` does not catch it | trend, bars | T10, T22 |
| Trail stop steps by 1R; neither preset plan exists | orders | T23 |
| Zones come from `BTC-PERPETUAL` but orders go to the most liquid dated future | bars | T25 |
| An order update and a bar callback can both be inside `handleOpenOrders` at once | bars | T10 |

Not pinned, because they are already fixed: the zone update and bar eviction defects (fixed by T11, issue #56: `updateBaseMap` now calls `pop()`, and `removeFirstBarFromMap` evicts from the bar map of the timeframe, keeping every bar from the oldest known zone onward, so the map is not yet bounded in practice, see the last row of the spec rules table), the bracket safety and `placeBracketOrder` result defects (fixed by T02, PR #77) and the Dockerfile run path (fixed by T01, PR #76). The plan's "any position in profit is closed when no orders remain" rule was replaced in T02 by `reconcileOrphanPosition`, which the bracket test covers. Nothing here pins `src/deribit.js`; the fake connector stands in for it.

## Spec rules not implemented yet

27 `test.failing` tests. Spec sections refer to `wiki/TradingStrategyDoc_text_only.md`.

| Rule | Spec section | Test file | Task |
|---|---|---|---|
| Demand distal is the lowest wick of the DBR; supply distal the highest wick of the RBD | 4.3 | zones | T19 |
| Continuation (RBR) bases are not zones; a zone needs a leg-in; zone type is fixed at detection | 4 | zones | T19 |
| A wick-only retest is a retracement (not fresh, freshness 1.5); one full retest scores 1.5 | 5 | freshness | T20 |
| Price above supply proximal is High, below demand proximal is Low; nearest fresh zones; no fresh zone means unknown | 6 | curve | T22 |
| Equal highs and lows within tolerance are Sideways; an unknown trend means Wait, not an error | 7, 8 | trend | T22 |
| Odds enhancers on the entry zone; profit zone per trade; ATR strength; minimum score 8 | 9 | trades | T21 |
| Every matrix cell uses the LTF zone | 8 | trades | T22 |
| R:R is not floored | 1 | trades | T18 |
| Size from stop distance, rounded down | 11.5 | sizing | T18 |
| Plan #1: stop to breakeven at 2R, not 1R steps | 11.3 | orders | T23 |
| Orders go to `BTC-PERPETUAL` (decision D1) | 2 | bars | T25 |
| The bar map holds its loaded size even while an old zone exists. Today, once a zone sits near the start of the window, eviction is skipped and the map grows by one bar per new bar (about 1440 a day on the 1-minute LTF). `getZoneTouchCount` scans every bar after a zone and `getBarsMapped` copies and sorts the whole map, so both cost more as it grows. Watch the debug log line `Bar map for timeframe <tf> not trimmed ... Bars held: <n>`, which appears on every new bar while this holds. No spec section states a zone expiry rule, so the spec owner has to supply one | none | bars | none yet, needs the spec owner |

## Coverage

`src/tradinglogic.js` has per-file floors in `jest.config.js`. Statement coverage went from 46.48% (bracket test only) to 91.51% with this suite. The lines left uncovered are mainly `getIncomeLevels` and `setIncomeLevel`, the error and retry branches of the bracket-safety code, and debug logging.
