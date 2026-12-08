# Engine architecture

Task T17 (issue #62) split `src/tradinglogic.js`, one class of about 2,800 lines, into modules with clear inputs
and outputs. Nothing about what the engine does changed: the same rules, the same defaults, the same order flow
and the same known defects (each still pinned in [testing.md](testing.md) and fixed by its own task). The proof
is that the characterisation suites, the bracket-flow tests and the code eval ([eval-code.md](eval-code.md)) pass
with no assertion edited.

The split lets the rule tasks of wave 5 (T18 to T25 in the [plan](plans/strategy-alignment-plan.md), section 7)
each change one module, test it on its own and merge without colliding with the others.

## Module map

```
src/app.js
  └─ TradingLogic (src/tradinglogic.js)          orchestrator: same constructor, method names and events
       ├─ params        (src/engine/params.js)   one parameters object: tl.params
       ├─ rule modules  (src/engine/*.js)         pure functions, no I/O, no `this`
       │    candles · zones · freshness · curve · trend · oddsenhancers · matrix · tradeplan · sizing · exits
       ├─ TradeManager  (src/engine/trademanager.js)   order side, owns the order state
       │    └─ Broker   (src/interfaces/iBroker.js)    orders, position, account
       └─ data connector (src/interfaces/iDataConnector.js)   bars, prices, subscriptions

StrategyEngine (src/engine/strategyengine.js)    evaluate(snapshot): the rule modules in one pure call
ChartHelper    (src/charthelper.js)              old helper class, now delegates to candles and zones
```

| Module | What it holds | Inputs | Output |
|---|---|---|---|
| `params.js` | Every number or switch the rules use, named, with the value the code used before T17 | overrides | a mutable copy of the defaults |
| `market.js` | The market setup (T25): the instrument, the timeframe presets (`daily`, `hourly`, `weekly`, `monthly`, or a custom triple), the history window per preset, and the start-up checks that refuse an unknown instrument, a preset whose bars cannot be supplied, and `marketSetup: 'legacy'` outside a backtest | parameters, the connector's instrument list | `{HTF, ITF, LTF}`, days of history, or an error |
| `candles.js` | Bar body and range, boring and exciting bars, base extremes, zone time, true range and ATR | a bar, a base or bars | numbers, booleans |
| `zones.js` | Zone detection (spec and legacy), zone type, proximal and distal lines, invalidation, the bar-eviction rule, zone maps, latest and opposing zone | bars, zones, current price, parameters | zones, zone maps, invalidated zones |
| `zonebreak.js` | Variant V03, off by default: break-and-retest trades on the same zones instead of reversal trades (`zoneTradeMode: 'break_retest'`): which invalidations are tradable breaks, fresh when broken, the bracket (limit at the broken distal line, stop beyond the proximal line plus the buffer, the plan's R target), the retest window ([variant-zone-break.md](variant-zone-break.md)). Called from `TradingLogic.determineBreakTrades`, `StrategyEngine.decideBreakTrades` and `TradeManager.expireBreakRetests` | the zone update's invalidated zones, closed bars, tick and ATR, parameters | break brackets with their setup; why a setup ends, or null |
| `freshness.js` | Visit count (spec) with an incremental per-zone counter, fresh test, freshness score; the pre-T20 count (whole range, or a counter fed one bar at a time) as `legacyGetZoneTouchCount` | a zone, the bars, a counter kept per zone | `{count, fresh, score}` |
| `barseries.js` | `BarSeries`: the bar map of one timeframe, a Map kept in time order, with binary-search range reads and per-zone touch counts that are extended, not recounted (issue #123) | bars | the same ranges and counts as the old copy-and-sort code |
| `curve.js` | Nearest fresh supply and demand, curve placement, HTF reward and risk; the pre-T22 curve as `placeOnCurveLegacy` | HTF zone maps, HTF bars, price | `{placement, htfReward, htfRisk}` |
| `trend.js` | Pivots, trend; the pre-T22 trend as `determineTrendLegacy` | ITF bars, parameters | `{trend, HL, HH, LL, LH}` |
| `oddsenhancers.js` | The four scores of the entry zone (T21): strength and time measured once at detection and stored on the zone, the profit zone per trade, the total, the minimum-score decision; the pre-T21 scoring as `legacy*` functions | the entry zone with its measures, the freshness score, the trade's reward and risk | `{freshness, strength, time, profitZone}`, `{accepted, entryMode, reason}` |
| `matrix.js` | The 18-cell decision table of image5 as data (`DECISION_TABLE`); the pre-T22 table as `lookupLegacy` | curve key, trend key | list of `{zone, timeframe}` cells; empty means Wait |
| `tradeplan.js` | Entry, stop and target; bracket order object (refused when the stop or target is on the wrong side of the entry); uid and label; reward-to-risk | zones, price, odds enhancers, order types | bracket orders, numbers, strings |
| `sizing.js` | `positionSize` (size from the stop distance, tick form and inverse form, round down, leverage check), config checks, the instrument-spec view, and the legacy sizing kept for backtests | entry, stop, equity, instrument spec, parameters | `{size, reason, ...}`, numbers |
| `exits.js` | Entries and exits (T23): stop buffer, limit and confirmation entries, the exit plans and their targets, the reward-to-risk filter per plan, the stop moves (breakeven, technical trail), the missed-entry rule, the parameter checks | a bracket, prices, bars, zone lines, parameters | prices, `{stop, reason}` or null, booleans |
| `metalabel.js` | Variant V07 ([variant-meta-label.md](variant-meta-label.md)), off by default: a fixed L2-penalised logistic regression on the zone features of earlier closed zone trades, the take-or-skip rule against the break-even win rate (an entry filter, backtest only), and its start-up check | a candidate's zone features, earlier trades `{exitTime, r, features}`, the decision time | `{blocked, metaLabel}` |
| `minriskcost.js` | Variant V13 ([variant-min-risk-cost.md](variant-min-risk-cost.md)), off by default: the cost-aware minimum risk, an entry filter applied when a bracket is queued, and its start-up check | a bracket's planned entry, stop and entry order type, the tick size, parameters | `null` (off) or `{blocked, minRiskCost}` |
| `strategyengine.js` | `evaluate(snapshot)`: the modules above, run in `init`'s order | bars per timeframe, prices, existing bases, parameters, current time | curve, trend, zones, trade intents |
| `trademanager.js` | Queue, bracket placement and state machine, reconcile, missed entries, stop moves (spec and legacy), broken-bracket clean-up, and the risk-limit choke point (`entryRiskRefusal`, `enforceRiskLimits`, T24) | a Broker and its host (TradingLogic) | orders on the broker |
| `risklimits.js` | Risk limits (T24): daily loss, drawdown, open positions and open risk, loss streak, engine health, kill switch, the risk state file; see [risk-limits.md](risk-limits.md) | equity, trade results, handler and close outcomes, the clock, parameters | `null` or why an entry is refused; pause or halt |
| `livegate.js` | The live-trading gate (T24): test network free, any other host only with both settings | the API host, the environment | allowed or refused, with a message |
| `slowtrend.js` | Variant V02, off by default: the slow trend (the benchmark's 28, 56 and 84-day direction on closed daily bars) and the gate that keeps a bracket against it out of the queue ([variant-slow-trend.md](variant-slow-trend.md)). Called from `TradingLogic.entryFilter` and `StrategyEngine.entryFilter` | `slowTrendGate`, the bracket's side, the daily bars, the current time | null when off, else `{blocked, slowTrend}` |
| `fundingfilter.js` | Variant V04, off by default: the 8-hour funding measure, its decile in the trailing year, and the veto that keeps a new long out of the queue when it is in the top decile ([variant-funding-decile.md](variant-funding-decile.md)). Called from `TradingLogic.entryFilter` and `StrategyEngine.entryFilter`; refuses to start with the filter on and no funding rows (none live) | `fundingFilter`, the bracket's side, the funding rows (`fundingRows`), the current time | null when off, else `{blocked, fundingFilter}` |

## Data that flows between modules

1. **Bars in.** The data connector fills `tl.barMap` (per timeframe, a `BarSeries` since issue #123) through
   `getAPIBars` and the bar subscriptions. Each event runs through the serial event queue and the injected clock added by T10; both are
   unchanged.
2. **Bases and zones.** `updateBaseMap` reads a window of bars (`StrategyEngine.getBarsMapped`). Under
   `zoneDetection: 'spec'` (the default since T19) `zones.updateZoneMap` finds each leg-in, base and leg-out,
   fixes the zone's type and lines on it, and removes the zones a close has invalidated (they go to
   `tl.getInvalidatedZones(timeframe)`, for the log only). Under `'legacy'` `zones.legacyDiscoverBasesFromBars`
   finds every run of boring bars, as before T19. `discoverZones` sorts the zones with `zones.classifyZones`, using
   `freshness` for each, into `tl.zoneMap`.
3. **Curve and trend.** On the HTF, `curve.determine` sets `tl.curve`, `tl.htfReward` and `tl.htfRisk`. On the
   ITF, `trend.determine` sets `tl.trend`. Both follow `params.contextRules` (below). An unknown curve or trend
   is a named value (`UNKOWN`, the historical spelling), never an error.
4. **Trade intents.** On the LTF, `determineTrades` asks `matrix.lookupFor` which zones to trade (nothing for an
   unknown curve or trend), builds each trade
   with `tradeplan` (entry and stop from the zone, target from the opposing zone, scores from `oddsenhancers`),
   applies the entry mode, stop buffer and exit plan with `exits.applySpecPlan` (T23, under `exitRules: 'spec'`),
   filters on reward-to-risk (`exits.rewardRiskCheck`) and score, and queues the bracket on the TradeManager.
5. **Orders out.** The TradeManager places queued brackets when price is ready, sized through the host's
   `getBracketTradeSize` (which calls `sizing.positionSize`; size 0 means the trade is skipped and the reason is
   logged). It places the entry first and
   the reduce_only stop and target after the fill, keeps one bracket per instrument, and reconciles on every poll.
   It reaches the exchange only through its Broker.
6. **Zone pairs (issue #193) and finished brackets (issue #121).** A bracket uid names its stop, entry, target and
   zone times; its zone pair (`tradeplan.getZonePairKey`) is the direction and the two zone times, without the
   prices, which move by a few ticks from one LTF bar to the next. Under `exitRules: 'spec'` a zone pair has at most
   one bracket queued or on the exchange (a newer decision replaces the queued one; a decision while the pair's
   bracket is on the exchange is not queued), the score of a queued or resting bracket is read again with the
   freshness of now (`rescore`, from the record `_scored` kept since its decision; the visit that fills it is
   excepted), and a pair may trade again when a later decision meets the minimum score (spec section 5, item 45).
   The counts are `getZonePairCounts()` and the backtest manifest's `summary.zone_pair_queue`. Once a bracket
   finishes (a leg filled, the entry was cancelled or missed, or it was flattened), the TradeManager remembers its
   uid and never places that uid again in the same process; a new trade whose uid equals a finished one goes out
   under a repeat label (`<uid>|r2`), so an exchange update for the finished label is never read as one for the new
   trade. Under `exitRules: 'legacy'` (backtest only) the rule before #193 stands: a finished uid is never queued
   again either, and each uid is queued on its own; the first refused repeat prints one `console.warn` line. The set
   holds the `finishedUidsLimit` most recent uids. Independently,
   every entry fill ends with reduce_only legs placed for the filled amount or the position closed at market: a
   fill for a finished uid, for a bracket being cleaned up or flattened, or for an untracked uid that no bracket
   can own is closed at once, and a fill whose arming throws is closed by `flattenIfNotArmed`.

`StrategyEngine.evaluate` runs steps 2 to 4 for all three timeframes in one call, with everything it reads passed
in the snapshot. `__tests__/engine.strategyengine.unit.test.js` checks it against TradingLogic on 480 fixture
cases per rule set, spec and legacy (curve, trend, HTF reward and risk, zones per timeframe, the orders queued,
and under the legacy rules the unknown-trend error).

## How the split keeps behaviour the same

- **One copy of each value.** The old numeric fields (`tl.minRewardRiskRatio`, `tl.tickValue`, `tl.minTickSize`,
  `tl.contractMultiple`, ...) are accessors on `tl.params`; the TradeManager reads the same object. The order
  state (`tl.activeBracket`, `tl.orders`, `tl.ordersQueue`, `tl._arming`, ...) is defined once, on the
  TradeManager, and TradingLogic's fields read and write it.
- **Same entry points.** Every public method of TradingLogic keeps its name. Methods whose code moved are
  one-line delegates that return the moved method's own result (no extra `await`), so promise timing is unchanged.
- **Same hooks.** Code that used to call `this.getTradeSize`, `this.getOddEnhancers`, `this.handleOpenOrders` and
  the like still calls them on the TradingLogic, so a test or a subclass that replaces one still sees its
  replacement used.
- **One connector.** `tl._DataConnector` is the TradeManager's `broker`, so replacing it moves the order side
  too, as it did when the order code read `this._DataConnector` on every call.
- **What a TradingLogic override no longer reaches.** Calls between order-side methods (for example
  `placeQueuedBracketOrders` to `placeBracketOrder`, or `flattenBracket` to `closeBracket`) now stay inside the
  TradeManager. A spy or subclass override of one of those methods on a TradingLogic instance still catches calls
  made through TradingLogic, but not calls the TradeManager makes to itself. Override the TradeManager method
  (`tl.tradeManager`) for those. No code or test in this repo did that.
- **Moved, not rewritten.** The TradeManager methods are the old method bodies, with only the references to the
  connector, the clock, the trading timeframe and the sizing helpers pointed at the broker and the host.

## Rolling back

T17 changes code only: no data, file format, parameter value or deploy setting. Reverting its squash commit
restores the single-file engine. Check a rollback (or any later change to the modules) with `npm test`: the
characterisation suites and `eval.golden.unit.test.js` pin behaviour against fixtures that do not depend on the
split, while `__tests__/engine.strategyengine.unit.test.js` only checks that StrategyEngine and TradingLogic agree
(both now use the same modules).

## Who owns which module next

| Task | Module | Change |
|---|---|---|
| T18 | `sizing.js`, `tradeplan.js` (`getBORRratio`) | Size from stop distance, round down, no leverage multiplier, raw R:R |
| T19 | `zones.js`, `candles.js` | Zone detection per the diagrams, wick distal, zone type fixed at detection |
| T20 (landed) | `freshness.js` | Freshness per spec section 5: visits, incremental counter; the old count stays as `freshnessRules: 'legacy'` |
| T21 (landed) | `oddsenhancers.js` | Scores on the entry zone, ATR strength, profit zone per trade, minimum-score modes; the old scoring stays as `scoringRules: 'legacy'` |
| T22 (landed) | `curve.js`, `trend.js`, `matrix.js` | Nearest fresh zones, price outside the range, sideways tolerance, the spec's table; the old rules stay as `contextRules: 'legacy'` |
| T23 (landed) | `exits.js`, `trademanager.js` (entries and exits) | Preset plans, technical trail, stop buffer, entry modes, missed-entry parameter; the old rules stay as `exitRules: 'legacy'` |
| T24 (landed) | `risklimits.js`, `livegate.js`, `trademanager.js` (the choke point) | Daily loss limit, drawdown stop, max open positions and open risk, loss-streak pause, engine-health limits, kill switch, live-trading gate ([risk-limits.md](risk-limits.md)) |
| T25 (landed) | `market.js`, `params.js` (`instrument`, `timeframePreset`, `marketSetup`), `tradinglogic.js` `init` | One instrument and the D3 timeframe presets; the old map and the Daily / 180 / 60 set stay as `marketSetup: 'legacy'` |
| V03 (landed) | `zonebreak.js`, `tradinglogic.js` (`determineBreakTrades`, `expireBreakRetests`), `strategyengine.js` (`decideBreakTrades`), `trademanager.js` (the retest window) | Break-and-retest trades on the same zones, `zoneTradeMode: 'break_retest'`; absent or `reversal` is the engine before it. Rolled back by reverting its PR |
| V02 (landed) | `slowtrend.js`, the `entryFilter` of `tradinglogic.js` and `strategyengine.js` | The slow-trend gate, `slowTrendGate: 'on'`; absent or `off` is the engine before it. Rolled back by reverting its PR |
| V04 (landed) | `fundingfilter.js`, the `entryFilter` of `tradinglogic.js` and `strategyengine.js`, `fundingRows` through `runner.js` | The funding-decile filter, `fundingFilter: 'on'`; absent or `off` is the engine before it. Rolled back by reverting its PR |

Each task changes the defaults it owns in `params.js`. A changed default is a behaviour change and follows
[testing.md](testing.md): the matching known-defect and spec tests move in the same PR.

## Parameters

Every value below is the value the code used before T17, except the sizing rows marked T18 and the
zone-detection rows added by T19 (issue #64). Names are the keys of `tl.params` (and of `createParams()`
in `src/engine/params.js`).

| Parameter | Value | Used by |
|---|---|---|
| `excitingBodyFraction` | 0.5 | candles: a bar is exciting when its body is more than this share of its range |
| `baseMinSize` | 2 | zones, legacy detection only: fewest boring bars in a base |
| `zoneDetection` | `spec` | zones (T19): `spec` (spec sections 4, 4.3, 5.1) or `legacy` (the pre-T19 detection, kept for backtest A/B comparison; the constructor and `init` refuse it unless the engine was built with `{backtest: true}`, as the backtest runner does). The wrong-side bracket guard in `tradeplan.js` applies under both |
| `allowContinuation` | false | zones (T19): also detect Rally-Base-Rally and Drop-Base-Drop. Research default, untested: no image shows them |
| `minLegInCandles`, `minLegOutCandles` | 1, 1 | zones (T19): fewest exciting candles in each leg. Research default, untested (spec section 12 item 2) |
| `distalSpan` | `base_plus_first_legout` | zones (T19): the candles the distal wick is taken from; `entire_structure` adds the last leg-in candle (image1, image11). The default is a research default, untested |
| `proximalMode` | `base_body` | zones (T19): the highest base body (demand) or lowest base body (supply), image1. The only value |
| `invalidateDepth` | 0.5 | zones (T19): a close more than this share of the zone height into the zone removes it, as does any close beyond the distal line. Research default, untested (spec section 5.1) |
| `invalidatedZoneHistory` | 50 | zones (T19): removed zones kept per timeframe for the log. Not a strategy value |
| `freshnessRules`, `freshnessTouch`, `freshMaxVisits` | `spec`, `wick`, 0 | freshness (T20), see the Freshness section below |
| `freshMaxTouches` | 1 | freshness, `legacy` rules only: a zone is fresh at or below this touch count |
| `curveDivisions` | 3 | curve: the supply-to-demand range is split into thirds |
| `initialHtfReward`, `initialHtfRisk` | 1, 11 | curve: reward and risk before the first curve |
| `pivotCount` | 2 | trend: pivot highs and lows needed |
| `scoringRules`, `scoreMode` | `spec`, `threshold` | odds enhancers (T21), see the Odds enhancers section below. `scoreMode` is `threshold`, `seiden` or `ota` (#421, the OTA score below) |
| `otaLimitMinScore`, `otaConfirmMinScore` (#421) | 9, 8 | `scoreMode: 'ota'` only: the score for a limit entry, and for a confirmation entry (7 and under is no trade). Spec P1, P2 |
| `otaTimeMaxBars` (#421) | 6 | `scoreMode: 'ota'` only: the most base candles that still score the time point. Spec P3 |
| `otaProfitFullR`, `otaProfitPartR` (#421) | 3, 2 | `scoreMode: 'ota'` only: reward over risk that scores 2 and 1 profit-margin points. Spec rule 1.2 and P4 |
| `freshnessFreshMaxTouches`, `freshnessScoreFresh` | 1, 3 | odds enhancers: freshness score |
| `freshnessRetestedTouches`, `freshnessScoreRetested`, `freshnessScoreStale` | 2, 1.5, 0 | odds enhancers: freshness score |
| `strengthBestAtr`, `strengthGoodAtr` (T21) | 1.5, 1.0 | odds enhancers: leg-out range over ATR for a strength of `strengthScoreStrong` or `strengthScoreMedium`. Research defaults, untested |
| `strengthScoreStrong`, `strengthScoreMedium`, `strengthScoreWeak` | 2, 1, 0 | odds enhancers: strength score |
| `strengthAngleStrong`, `strengthAngleMedium` | 60, 45 | odds enhancers, legacy scoring only: the angle in degrees the md gives |
| `timeMaxBarsBest`, `timeScoreBest` | 3, 2 | odds enhancers: time score |
| `timeMaxBarsGood`, `timeScoreGood`, `timeScoreSlow` | 6, 1, 0 | odds enhancers: time score |
| `profitZoneRatioBest`, `profitZoneScoreBest` | 3, 3 | odds enhancers: profit-zone score |
| `profitZoneRatioGood`, `profitZoneScoreGood`, `profitZoneScoreNone` | 2, 1.5, 0 | odds enhancers: profit-zone score |
| `maxOddsEnhancerScore` | 10 | legacy sizing: the risk multiplier divides the score by this |
| `minRewardRiskRatio` | 3 | trade filter |
| `minOddsEnhancerScore` (T21) | 8 | trade filter, spec scoring. Was 7, with no stated basis; the md gives no number, so 8 is a research default, untested |
| `seidenLimitMinScore`, `seidenConfirmMinScore` (T21) | 9, 8 | trade filter, `scoreMode: 'seiden'` only. Research defaults from a six-factor sheet, untested |
| `legacyMinOddsEnhancerScore` (T21) | 7 | trade filter, legacy scoring only: the fixed minimum before T21 |
| `sizingMode` (T18) | `spec` | sizing: `spec` sizes from the stop distance. `legacy` is the pre-T18 sizing for backtest comparison: refused unless the engine's `backtest` option is true |
| `riskPct` (T18) | 0.01 | sizing: share of the realised balance the loss at the stop may use. Above 0.02 it is refused at start-up; a later change above 0.02 is clamped to 0.02 |
| `includeCostsInRisk` (T18) | true | sizing: the loss at the stop includes the taker fee on the stop fill and the stop slippage |
| `exitSlippageTicks` (T18) | 2 | sizing: stop slippage in ticks when the instrument spec carries none (the simulated broker's default) |
| `maxLeverage` (T18) | 3 | sizing: notional over equity never above this. A larger size is cut to it. It was 100 and fed the legacy multiplier, now `legacyMaxLeverage` |
| `tickValue` | 10 | the tick-form helpers `getRiskInTicks` and `getTradeSize`, and legacy sizing (USD) |
| `minTickSize` | 0.5 | sizing (USD) |
| `contractMultiple` | 10 | sizing, blank bracket trade size |
| `minRiskMultiplier` | 1 | legacy sizing |
| `minLeverage`, `legacyMaxLeverage` | 0, 100 | legacy sizing: passed by `placeBracketOrder` |
| `maxAccountRiskPercent` | 0.02 | legacy sizing: default of `getMaxAccountRiskUSD` |
| `leverageCapFraction` | 0.75 | legacy sizing: share of the exchange leverage used |
| `fallbackLeverage`, `leverageFloor` | 1, 1 | legacy sizing: leverage when none is reported; lower clamp |
| `leverageDefaultMin`, `leverageDefaultMax` | 1, 100 | legacy sizing: defaults of `getLeverage()` |
| `riskMultiplierDefaultOeScore` | 5 | legacy sizing: default score of `getRiskMultiplier()` |
| `queuedEntryReadyFraction` | 1/3 | trade manager: a queued limit entry goes out within this share of the reward |
| `missedEntryCancelFraction` | 2/3 | trade manager, `exitRules: 'legacy'` only: an open entry is cancelled past this share of the reward, either way |
| `trailStepR` | 1 | trade manager, `exitRules: 'legacy'` only: trail stop step in multiples of the bracket's risk |
| Entries and exits | see below | T23 |
| `bracketReleaseGraceMs` | 15000 | trade manager: wait before freeing a flat bracket |
| `finishedUidsLimit` | 200 | trade manager: finished bracket uids remembered and never placed again (#121; never queued again under `exitRules: 'legacy'`) |
| `uidMaxLength`, `uidSuffixReserve` | 64, 7 | trade plan: the uid length warning |
| `maxAPIBarInterval` | 5000 | bars: bars per `getBars` request |
| `historyMinutes` | HTF 133920, ITF 44640, LTF 4320, other 1 | bars: history loaded at start for a custom timeframe set and under `marketSetup: 'legacy'` (3 x 31 days, 31 days, 3 days). A named preset has its own windows, see "Market setup (T25)" |
| `marketSetup` | `spec` | `spec`: one instrument, the preset below. `legacy`: the pre-T25 setup, backtest only (a live start-up refuses it) |
| `instrument` | `BTC-PERPETUAL` | market data on every timeframe, zones and every order. The connector must list it, or start-up is refused. Under `legacy` it is the HTF and ITF instrument and the fallback |
| `timeframePreset` | `daily` | `daily`, `hourly`, `weekly`, `monthly`, or a custom `{HTF, ITF, LTF}` (`setIncomeLevel` sets it) |
| `weeklyLtfMinutes` | 240 | the `weekly` preset's LTF: 240 or 60 |
| `maxEventQueueLength`, `maxEventDurationMs` | 100, 60000 | event queue warnings (the constructor options still win) |
| Risk limits (T24) | see [risk-limits.md](risk-limits.md) | `maxDailyLossPct` 0.03, `dayStartHourUtc` 8, `maxDrawdownPct` 0.15, `maxOpenPositions` 1, `maxOpenRiskPct` 0.02, `lossStreakLimit` 5, `lossStreakPauseMs` 24 h, `maxHandlerErrors` 5 in `handlerErrorWindowMs` 10 min, `maxHandlerStuckMs` 3 min, `maxFailedCloses` 5, `closeRetryBaseMs` 1 s, `closeRetryMaxMs` 60 s, `maxEquityAgeMs` 60 s, `flattenOnHalt` false. Research defaults, untested. Checked before every entry in one choke point in the TradeManager |

### Market setup (T25)

`src/engine/market.js` is the one definition of the instrument and the timeframes. `TradingLogic` reads it at
construction (HTF, ITF and LTF come from `timeframePreset`), in `getAPIBars` (history windows), and in `init` (the
instrument checks). The backtest runner and `npm run backtest` take their presets from it too: the run config's
`timeframes` becomes the engine's `timeframePreset` and its `instrument` the engine's `instrument`.

| Preset | HTF | ITF | LTF | History loaded at start (HTF / ITF / LTF) | Can start today |
|---|---|---|---|---|---|
| `daily` (default) | Daily | 60 | 15 | 93 / 31 / 3 days | yes |
| `hourly` | 60 | 15 | 5 | 93 / 31 / 3 days | yes |
| `weekly` | Weekly | Daily | `weeklyLtfMinutes` (240 default, or 60) | 364 / 93 / 31 days (research defaults, untested) | in a backtest; live only with `weeklyLtfMinutes: 60` |
| `monthly` | Monthly | Weekly | Daily | 730 / 364 / 93 days (research defaults, untested) | yes |

Daily and hourly keep the windows the engine used before T25 (3 x 31 days, 31 days, 3 days). A custom triple uses
`historyMinutes`, unless it equals a preset (the weekly preset with either LTF counts as the weekly preset).

Weekly and monthly bars (issue #155): Deribit's chart data has no resolution above 1D, so `1W` and `1M` are built from
Deribit's daily bars, which open at 08:00 UTC. A week runs Monday 08:00 UTC to the next Monday 08:00 UTC; a month runs
from the 1st at 08:00 UTC to the next 1st at 08:00 UTC ([backtest-data.md](backtest-data.md), "Weekly and monthly
bars"). In a backtest the aggregator builds them from 1-minute bars. Live, the `Deribit` connector reads daily bars
and builds them with the same aggregator (`barsFromDays`): `getBars` for history, and `subscribeBars` on Deribit's daily
channel, where 1D, 1W and 1M share one handler and each update gives the whole week or month so far. A month bar is
closed at the next month's start (`utils.getBarCloseTime`); `utils.getTimeFrameInMinutes('1M')` is a nominal 30
days (before #155 it was the length of the wall clock's month), so whatever divides one timeframe by another (the
trend pivot size from HTF / ITF) reads a month as 30/7 weeks. Only `1W` and `1M` are supplied above one day. The live
connector never builds a week or month from part of its days: `getBars` returns no bars when a daily request failed or
a day is missing, and a subscription sends a bar only when it holds every day from the period's first day to the
update, reading the days again first when it does not (a failed first read, a new period, days missed during a
reconnect); otherwise it logs a line and sends nothing. One listener on the shared daily channel that throws or
rejects is logged and does not stop the others.

Start-up refuses a preset that cannot be supplied, with the role and the reason, instead of approximating it:

- A 240-minute LTF live: Deribit has no 4h resolution and the connector does not yet build it from smaller bars.
  The backtest aggregator can build it, so `weekly` starts in a backtest; live it starts only with
  `weeklyLtfMinutes: 60`.
- Any timeframe above one day other than `1W` and `1M` (for example `2W`, or a plain 10080 minutes).

`__tests__/engine.market.unit.test.js` holds a `test.failing` for the missing piece (a 240-minute bar live). When it
lands, the test starts passing, Jest reports it, and the test becomes a normal test.

Instrument: one instrument serves market data on every timeframe, the zones and every order (decision D1). Instrument
facts for sizing come from the instrument spec. `marketSetup: 'legacy'` (backtest only) rebuilds the old map: HTF and
ITF read `instrument`, the LTF and every order use the most liquid listed instrument, and the Daily set is
1D / 180 / 60. The `intraday` set (30 / 5 / 1) is a custom triple that also starts live (see below).

#### Choosing the preset when running live

`src/app.js` reads the environment variable `INCOMELEVEL` and passes it to `setIncomeLevel`. The values are
case-sensitive: `Intra-Day` (30 / 5 / 1, a custom triple), `Hourly`, `Daily` (the default when unset), `Weekly` and
`Monthly`. Today `Intra-Day`, `Hourly`, `Daily` and `Monthly` start; `Weekly` is refused (its 240-minute LTF). Any
other value is
refused too, instead of falling back to Daily. There is no environment variable for the instrument: it is the
`instrument` parameter, default `BTC-PERPETUAL`.

A refusal (unknown level, a preset whose bars cannot be supplied, an instrument the exchange does not list, `legacy`
outside a backtest) prints `Cannot start trading: <reason>` and the process exits with code 1. The container script starts it with `--restart unless-stopped`, so a refusal restarts it in a loop: watch `docker logs` for `Cannot start trading`. The instrument check
runs in `init`, after the connector has connected, so the connection is already open when it fails.

The live default changed with T25 from Daily / 180 / 60 to Daily / 60 / 15 (spec decision D3). Outside a backtest
there is no way back to the old set; `marketSetup: 'legacy'` is refused. An existing deployment that relied on the old
default sees different timeframes after upgrading.

### Sizing (T18)

`TradingLogic.getBracketTradeSize(bracketOrder)` returns `{size, reason}`; the TradeManager places nothing when
the size is 0 and logs the reason. In `spec` mode it calls `sizing.positionSize`:

- **Tick form** (linear contracts): `size = floor(equity USD x riskPct / (stop ticks x tick value))`.
- **Inverse form** (`BTC-PERPETUAL`, `ETH-PERPETUAL`: size in USD, P&L in the coin):
  `size USD = equity coin x riskPct / |1/entry - 1/stop|`.
- With `includeCostsInRisk` the stop fills `exitSlippageTicks` (or the spec's `slippageTicks`) beyond the stop, and
  the taker fee on that fill is added to the loss. The risk budget is spent on that total.
- The size rounds **down** to the instrument's size step. Below the minimum size (the spec's `minSize`, else one
  step) or when the stop is under one tick from the entry, the trade is skipped. Nothing rounds up to one lot.
- A separate check cuts the size so notional over equity is at most `maxLeverage`. It never raises a size.
- Equity is the realised balance in the instrument's settlement currency: the connector's total
  (`getAccountTotalBTC`, or the optional `getAccountTotal(currency)`) less the open position's
  `floating_profit_loss`. The connector has no account timestamp, so "stale" means not logged in or no current
  price. Equity that is zero, negative, unknown or not a number gives no trade.
- The instrument facts (tick size, contract size, inverse or linear, minimum size, taker fee, settlement
  currency) come from the constructor option `instrumentSpec`, else the connector's optional
  `getInstrumentSpec(instrument)` (`Deribit` reads them from its instrument list, `SimBroker` from its spec).
  With neither, no trade is sized.

When no trade is sized the engine says why even with debug off: `console.warn` prints
`[TradingLogic.js] WARN no trade sized: <reason>` once per distinct reason (numbers ignored, at most 50 reasons per
engine). With debug on the log also has `Sizing | Size: ... | Skipped: <reason>` for every bracket and
`Will not place order with 0 or infinity +/- value. ... | Reason: <reason>` from the TradeManager. The reasons, and
what to check for each:

| Reason starts with | Check |
|---|---|
| `no instrument spec for sizing` | The connector has no `getInstrumentSpec`, or it returned nothing. `Deribit` fills its specs in `retrieveAPIInstruments`, so they are empty before the first load and after a failed load: with debug on, look for `Could not get Instruments Error` in the log |
| `instrument spec must be an object`, `instrument spec <field> must be ...` (for example `tickValue`, `takerFee must be in [0, 1)`, `slippageTicks must be 0 or more`) | The spec is missing or has a bad field; the message names it |
| `equity is zero, unknown or stale` | Not logged in, no current price, a zero or negative balance, or a position the exchange has not reported yet (size and floating P&L null) |
| `entry ... and stop ... must be prices above 0`, `the stop fill (...) is not above 0` | Bad bracket prices, or a stop so close to 0 that the slippage reaches it |
| `stop is ... ticks from the entry: less than one tick` | The stop sits less than one tick from the entry |
| `size ... is below the minimum size ...` | The risk budget buys less than one contract; `after the Nx leverage cap` means the cap did it |
| `riskPct ... must be above 0`, `maxLeverage ... must be above 0` | A parameter changed after start-up |
| `the loss at the stop is not a finite number` | Numeric overflow |
| `sizingMode must be one of spec, legacy` | `params.sizingMode` was changed to an unknown value after start-up |
| `sizingMode "legacy" is for backtest comparison only` | `params.sizingMode` was changed to `legacy` on a live engine |

Limits of the risk bound. `riskPct` bounds the loss at the stop price plus the assumed slippage and the taker fee on
the stop fill. It does not cover the entry fee (a limit entry pays the maker fee; a market entry pays a taker fee,
for example 0.0005 of notional: 56,480 USD x 0.0005 / 60000 = 0.00047 BTC, 4.7% of the 0.01 BTC budget in the
600-point example of the sizing tests), a stop that fills through a gap by more than the assumed slippage, or a
mark-price trigger. The live slippage is `exitSlippageTicks` (2), the simulator's default, not a measured live
value. Risk is not added up across brackets: the engine opens one bracket per instrument, and a new bracket is sized
from the realised balance while another position is open elsewhere. Because the balance leaves out unrealised P&L,
an open losing position leaves it above current equity.

`sizingMode: 'legacy'` keeps the pre-T18 calculation in `sizing.legacyBracketSize` (risk capped at one tick, size
rounded up, a leverage multiplier with an inverted clamp) so a backtest can compare the two. The engine takes the
`backtest` constructor option (false by default; the backtest runner sets it). `legacy` in a live engine throws at
construction and in `init`, and `getBracketTradeSize` returns no size if the mode changes later. Run configs and
hashes made before T18 will not match new ones, because the normalised run config gained a `sizingMode` key. To
undo T18, `git revert` its squash commit on `master`; nothing is deployed, so a revert needs no migration.

### Risk sizing (V09, issue #104)

An optional engine parameter, `riskSizing`, replaces the fixed `riskPct` with a risk share from a volatility target
(closed HTF bars only) and a capped fractional Kelly estimate (closed trades only), never above the 2% hard cap. It is
not in `DEFAULT_PARAMS`, so a run without it is unchanged, and the engine refuses it outside a backtest and with
`sizingMode: 'legacy'`. The TradeManager hands each closed trade's equity change and recorded risk share to
`TradingLogic.recordSizingTrade`. Rules, defaults and pre-registered runs: [sizing.md](sizing.md).

### Context rules (T22)

These are new in T22. `contextRules` changes when the live engine decides to buy, sell or wait. Every value that no
diagram gives is a research default: a guess the source does not give, untested (spec sections 7, 12 and 13).

| Parameter | Value | Used by |
|---|---|---|
| `contextRules` | `spec` | curve, trend, matrix. `spec`: nearest fresh zones, High or Low outside the range, Unknown without a fresh zone on a side, equal pivots within a tolerance, an unknown curve or trend means Wait, every matrix cell reads the LTF zone. `legacy`: exactly the behaviour before T22, for backtest comparison only. `TradingLogic` and `StrategyEngine` refuse it unless built with `backtest: true` (the backtest runner does that; a config file selects it with `"contextRules": "legacy"`), and `init` checks again, so a live start-up cannot run it |
| `pivotLen` | 2 | trend (`spec`): bars on each side of a pivot, whatever the timeframe preset (image7 gives 2 pivots; the bar count is a research default). `legacy` keeps the HTF-to-ITF ratio minus one |
| `equalToleranceAtr` | 0.25 | trend (`spec`): two pivots are equal when they differ by at most this many ATRs (research default) |
| `atrPeriod`, `atrSmoothing` | 14, `simple` | trend (`spec`): ATR(14) as the simple mean of the last 14 true ranges (the spec does not say which smoothing; research default). Another smoothing is refused with an error until it is added |

`curveDivisions` (3, image14) and `pivotCount` (2, image7) are unchanged. `pivotCount` is used by `legacy` only.

**Rolling back T22.** To compare, run the same backtest config twice, once with `"contextRules": "spec"` and once
with `"legacy"`. To undo the change, `git revert <sha>` the T22 squash commit on `master` (the repo squash-merges, so
there is no `-m` flag; find the sha with `git log --oneline -- src/engine/matrix.js`). Run
configs and hashes made before T22 will not match new ones, because the normalised config gained a
`contextRules` key. Nothing is deployed, so a revert needs no migration.

**Rolling back T19.** `zoneDetection: 'legacy'` is for backtest comparison only: the constructors and `init`
refuse it unless the engine was built with `{backtest: true}`, so it does not roll back a live engine. To undo the
change, `git revert <sha>` the T19 squash commit on `master` (the repo squash-merges, so there is no `-m` flag;
find the sha with `git log --oneline -- src/engine/zones.js`). The revert also removes the wrong-side bracket guard
in `tradeplan.js`, which applies under both detections. Run configs and hashes made before T19 will not match new
ones, because the normalised config gained a `zoneDetection` key. Nothing is deployed, so a revert needs no
migration.

**What to watch under the spec detection (T19).** Two log lines show what the zone rules did: `Zone invalidated on
timeframe <tf>: ...` (debug log; a zone removed by a close beyond its distal line or past `invalidateDepth`) and
`[TradingLogic.js] ERROR buy bracket refused: ...` or `sell bracket refused: ...` (always printed; the wrong-side
guard refused a bracket). `tl.getInvalidatedZones(timeframe)` lists the last 50 removals per timeframe. Zero orders
for a long stretch is not by itself a fault: when the HTF holds no fresh supply above price or no fresh demand
below it, the curve is Unknown and the decision table says Wait (the two-week replay on the T19 pull request,
2025-09-01 to 2025-09-15, placed no order for this reason).

### Odds enhancers (T21)

`scoringRules` changes how the live engine scores a setup and which setups it trades. The bot is not deployed. The
old behaviour is selectable for backtest comparison only: `scoringRules: 'legacy'` is refused by the constructors,
`init` and `StrategyEngine.evaluate` unless the engine was built with `backtest: true`, and a run config selects it with
`"scoringRules": "legacy"` (the run config, its hash and the trial record carry the switch). Sources are image29
(freshness), image24 (strength), image31 (time) and image17 (profit zone); numbers the diagrams do not give are
research defaults, untested, and are labelled so in the table and in spec sections 9, 12 and 13.

| Part | `spec` (default) | `legacy` (before T21) |
|---|---|---|
| Which zone is scored | The entry zone, the one the trade enters | The opposing (target) zone |
| Freshness | The T20 score of the entry zone: 3, 1.5 or 0 (image29) | Same score, on the opposing zone |
| Strength | Leg-out range over ATR(14), measured at detection: at least `strengthBestAtr` (1.5) scores 2, at least `strengthGoodAtr` (1.0) scores 1, else 0 (image24 has no numbers: research default) | An angle, `atan(price / milliseconds)`, always about 0 degrees; read `legEnd.low` for the high |
| Time | Base candles as zone detection counts them: 3 or fewer scores 2, 4 to 6 scores 1, more than 6 scores 0 (md, image31) | Same, on the opposing zone |
| Profit zone | Reward of this trade over its risk: 3 or more scores 3, 2 or more scores 1.5 (exactly 2 is Good), else 0 (image17) | One number for the whole higher timeframe, `htfReward / htfRisk` |
| Minimum score | `minOddsEnhancerScore` 8 (`threshold`), or `scoreMode: 'seiden'` | Fixed 7 (`legacyMinOddsEnhancerScore`) |

**Strength: exactly what is measured.** `oddsEnhancers.computeMeasures` takes the exciting candles from the zone's first
leg-out candle (a spec zone: through its `legOutEndTime`; a plain base from the legacy detection: the first run of
exciting bars after it) and cuts the run at the first candle that closes against the first one. Zone detection ends a
leg-out only at a boring candle, so without the cut a rally followed by an exciting drop would count as one wide move;
price coming back toward the zone is not moving away from it. The cut is a research default (image24 shows no reversal).
`legOutRange` is the highest high minus the lowest low of those candles. The ATR is `candles.getAtr` (simple mean of
the true range, `atrPeriod` 14) read at the zone's **last base bar**, over that bar and the bars before it (fifteen
bars are fetched so the oldest true range has a previous close). That value is known before the leg-out starts: no bar
after the base enters it, and a huge leg-out does not inflate its own yardstick. `strengthAtr` is the range over that ATR
(`Infinity` for a zero ATR with a leg-out, 0 for no leg-out).

**Measured once, at detection.** `oddsEnhancers.measureZones` runs after every zone update (`TradingLogic.updateBaseMap`,
`StrategyEngine.updateBases`) and stores `zone.measures = {baseCandles, legOutBars, legOutRange, atr, atrBarTime,
strengthAtr}` on each zone that has none. The newest zone is rebuilt on every scan while its leg-out may still grow, so
it is measured again with the bars up to now, reusing the ATR of the earlier measure; an older zone keeps its measures.
Scoring reads `zone.measures` and never the bar map. A zone passed in without measures (plain bars in a test) is
measured on the spot and not stored. Nothing is measured under `legacy`.

**Profit zone per trade.** Reward is the distance from the planned entry to the near (proximal) line of the nearest
**fresh** opposing zone ahead of the entry in the trade's direction (`nearestOpposingReward`; the fresh zones are
`freshsupply` for a buy and `freshdemand` for a sell, from the T20 definition). Risk is the distance from the planned
entry to the planned stop. The planned entry and stop are the trade plan's own (`plannedEntryAndStop`): under
`exitRules: 'spec'` (T23) the limit entry (the proximal line plus `entryOffsetTicks`) and the stop beyond the distal
line by the stop buffer, `max(stopBufferTicks x tick, stopBufferAtr x ATR)`; under the legacy exit rules the zone lines.
The limit entry stands in for a confirmation entry, which has no price until its confirming bar closes. The bracket's
target is not what the score reads: the plan's target (3R for Plan #1) is set after scoring, and the opposing zone
that `getOpposingZoneFrom` picks as the target need not be fresh, so a trade can exist with a profit-zone score of 0.

**Open spec question: no opposing fresh zone.** The spec says only that reward is measured to the opposing fresh zone
(section 9, section 12 item 15). It is silent when there is none ahead, or when the only opposing zone has been revisited.
This change scores 0, the conservative reading: image17 shows a reward in units of risk, not unlimited room. The
golden fixtures `enhancer.profit.no_fresh_opposing` and `.supply` pin it. Spec owner to confirm.

**Minimum score and `scoreMode`.**

| Score | `threshold` (default, `minOddsEnhancerScore` 8) | `seiden` |
|---|---|---|
| 9 or more | limit entry | limit entry |
| 8 or more, under 9 (8 and 8.5) | limit entry | confirmation entry |
| under 8 (7.5 and below) | skipped | skipped |

`oddsEnhancers.decide(score, params)` returns `{accepted, entryMode, reason}`. `StrategyEngine` puts `entryMode` on every
intent (`'limit'`, `'confirmation'`, or null when not accepted) and `TradingLogic` passes it to `onDecision`. Scores of
7.5 and 8.5 occur because freshness and the profit zone score 1.5; the sheet the seiden numbers come from gives whole
numbers only, so 8.5 as a confirmation entry and 7.5 as a skip are this change's reading (open spec question).

**The `ota` score mode (#421).** `scoreMode: 'ota'` scores a zone with the six odds enhancers of the Online Trading Academy
(OTA) sheet and maps the total to an action, as `docs/plans/ota-core-alignment.md` section 1 specifies (the spec cites the
source). Each enhancer is its own pure function in `src/engine/otascore.js`. The five `ota` keys in the table above are not
in `DEFAULT_PARAMS` (a key added there would change every parameter hash and so every recorded config): an absent key means
the default, read through `otaParam`, and the keys are checked at start-up only when the mode is `ota`.

| Enhancer (rule) | Points | Rule |
|---|---|---|
| Strength of the move (1.1) | 0 to 2 | leg-out range over ATR: `strengthBestAtr` (1.5) or more 2, `strengthGoodAtr` (1.0) or more 1 |
| Profit margin (1.2) | 0 to 2 | room to the nearest opposing fresh zone over risk: `otaProfitFullR` (3) 2, `otaProfitPartR` (2) 1, no zone 0 |
| Big picture (1.3) | 0 to 2 | one point for the curve (a buy on Low, a sell on High) and one for the trend (a buy on Up, a sell on Down) |
| Retracements (1.4) | 0 to 2 | visits before the traded one: none 2, one 1, two or more 0; the visit in progress is the traded one and is not counted |
| Time at the level (1.5) | 0 to 1 | a base of `otaTimeMaxBars` (6) candles or fewer |
| Arrival (1.6) | 0 to 1 | 1 when no opposing zone formed after the zone's leg-out and before the bar that reached it (a sharp return) |

The total is an integer from 0 to 10. Rule 1.8, the score-to-action map: `otaLimitMinScore` (9) or more is a limit entry,
`otaConfirmMinScore` (8) is a confirmation entry, anything lower is no trade. The interface #422 builds on:
`oddsEnhancers.decide(score, params)` returns `{accepted, entryMode, reason}` and `oddsEnhancers.entryParams(params, score)`
gives the exit rules the entry mode, exactly as for `seiden`; the intent carries `entryMode`. The confirmation fill and the
choice among stacked zones are not part of this mode. Start-up refusals (P21): `ota` needs `scoringRules`, `freshnessRules`
and `exitRules` `spec` and refuses `exitPlan: 'plan2'`, because Plan #2 is exempt from the 3:1 minimum and every `ota` trade
must meet it (`assertScoringRules`, and the backtest config check). The bracket's `oddsEnhancer` object holds the six keys
(`strength`, `profitMargin`, `bigPicture`, `retracements`, `time`, `arrival`) instead of the four, so a decision record under
`ota` has no `freshness` or `profitZone` entry. A queued bracket is re-scored for rule 1.4 only. `ota` keeps every bar (it
reads the bars of a visit in progress), which is the unbounded-bar path of #134. Nothing in this change is a claim of edge.

**Seiden mode and the confirmation entry (T23).** Under `scoreMode: 'seiden'` the score picks the entry mode of each
setup, and the global `entryMode` is not used: `oddsEnhancers.entryParams(params, score)` hands `exits.applySpecPlan` the
mode (a limit entry at the limit score or more, a confirmation entry under it), so a confirmation setup is built with the
market entry at the confirming close and waits, as T23's confirmation entry does, until a confirming bar exists. In
`threshold` mode the global `entryMode` of T23 applies as before. The confirmation order is part of the spec exit rules:
under `exitRules: 'legacy'` (backtest only) a confirmation decision places nothing and the intent is refused
(`Confirmation entry needs exitRules spec`).

**Open spec question: seiden's confirmation tier is almost unreachable.** A confirmation entry needs price to have come
back to the zone (T23 item 38), and the return is a visit, so at the confirming bar the zone's freshness is 1.5, not 3.
The other three enhancers add up to a whole number or a half: with freshness 1.5 the totals that can occur are
1.5 plus strength 0 to 2, time 0 to 2 and a profit zone of 0, 1.5 or 3, which gives 8.5 but never exactly 8. So of the
two scores the table calls a confirmation entry (8 and 8.5), only 8.5 can be reached at a confirming bar, and only with
strength 2, time 2 and profit zone 3. The thresholds come from a six-factor sheet and do not carry over to these four
enhancers; the spec owner should rule on them (score before the return, or other thresholds). The mechanism works and
is tested; with these numbers it would rarely trade.

**Where old bars are still read after this change** (issue #134). Scoring no longer reads old bars: strength and time
come from the stored measures (the ATR is read from the fifteen bars before a zone's last base bar, once, at detection),
freshness from the T20 counter, the profit zone from zone lines and the market's tick and ATR. Still reading old bars:
the curve's `legOutDirection` (every fresh HTF zone scans the HTF bar array for its first exciting bar after the
base), `determineTrend` (every ITF bar on every ITF bar), the exit rules' market (`getExitMarket` and the engine's
`closedBars`: every closed bar of the zone's timeframe is read for the ATR of the stop buffer, on each trade
decision), and the zone rescan, which reads only the bars from the newest zone's first leg-in. Under `scoringRules:
'legacy'` `getLegsOut` also reads from the opposing zone's end. Each of these was bounded later by issue #134 (see
"Bounded bar maps" below), and the bar map is now trimmed under the spec rules.

**Measured by hand, not reproduced by CI.** Measured on 2026-12-03 with the code of commit 90b59d0 (this branch merged
with T23, V05a and E03; the commits after it change only docs and the ledger). BTC-PERPETUAL 1-minute Deribit candles,
daily preset (1D / 60 / 15), replay 2025-03-01 to 2025-06-01 (132,480 bars, all before the holdout), everything else at
its default (spec zone detection, context rules, freshness, sizing and exit rules; no funding). Each scoring mode is one
trial in the ledger `eval/trials/t21-odds-enhancers.jsonl` (family `zone-baseline`). The same two configs were run at
the earlier commit de60b4e as well and gave the same ledger hashes as at 90b59d0 (the table below), so the later
changes (a merge, a refactor of the tier code, the `scoreMode` config key) changed no result. To reproduce:

```bash
# 1. The candles (warm-up starts 93 days before `from`, so fetch from 2024-11-25)
npm run fetch:deribit -- --resolution 1 --from 2024-11-25 --to 2025-06-01 --out data/deribit/BTC-PERPETUAL/1
# 2. Check you have the same candles: "data" > "manifest_sha256" of a trial record in the ledger is
#    6a774aa5e10fef198f14ada2a6eaab600fbda919b613a0e36926214fa65937b1; compare it with
#    `sha256sum data/deribit/BTC-PERPETUAL/1/manifest.json`
# 3. Run the config twice, changing only scoringRules (spec and legacy). Commit first: the command refuses a dirty tree.
#    --writer keeps the ledger file separate from this branch's; omit it to write to a file named after your branch
npm run backtest -- --config <config file> --run-id <id> --writer <name>
# config: {"family": "zone-baseline", "purpose": "...", "instrument": "BTC-PERPETUAL",
#          "data": {"manifest": "data/deribit/BTC-PERPETUAL/1/manifest.json"},
#          "from": "2025-03-01", "to": "2025-06-01", "timeframes": "daily", "startingEquityBTC": 1,
#          "scoringRules": "spec"}            (and "legacy")
```

`scoreMode` is a config key too (`"scoreMode": "seiden"`; default `threshold`) and is recorded in the config, its hash
and the trial record. No seiden run is reported here.

| | `legacy` scoring (minimum 7) | `spec` scoring (minimum 8) |
|---|---|---|
| Brackets queued (`decisions.json`) | 432 | 499 |
| `placeOrder` requests | 274 | 347 |
| Fills (ledger): entries / stops / targets | 86 / 63 / 23 | 108 / 85 / 23 |
| Trades in the report | 86 | 108 |
| Win rate | 26.7% | 21.3% |
| Realised P&L, fees (BTC) | -0.0384, 0.1250 | -0.1101, 0.1602 |
| Expectancy per trade (R), bootstrap 95% interval | -0.316 [-0.569, 0.047] | -0.437 [-0.760, 0.021] |
| Ledger sha256 | `280c7f71...097f` | `8792df92...b98a` |

The ledger also holds the earlier trials of the same two configs: two run before T23 was merged into this branch (the
old exit rules), and two at commit de60b4e (the same results as at 90b59d0). The first two: 191 and 217 brackets, 100 and 142 fills, positive realised P&L. They are counted and not reported: the exit
rules differ, so the rows are not comparable, and the sign of the P&L is a reminder of how much the exit rules matter.

The distribution of scores comes from a throwaway wrapper (not in the repo, so not reproducible from the repo) that
replays the same config and records the score of every bracket the engine evaluates, once per distinct bracket
(direction, stop, entry and target prices). Its ledger hashes equal the two trials' `ledger_sha256` above, so it changed
no decision. It counts distinct brackets, not queue events (the 499 and 432 queue events repeat some prices when a zone
pair re-forms). 1,055 distinct brackets were evaluated; 781 of them pass the reward-to-risk filter of the exit rules
(the same 781 under both scorings). The highest score each of the 781 reached:

| Score | 2 | 3 | 3.5 | 4 | 4.5 | 5 | 5.5 | 6 | 6.5 | 7 | 7.5 | 8 | 8.5 | 9 | 10 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `legacy` | 12 | 0 | 0 | 72 | 0 | 97 | 18 | 91 | 90 | 138 | 0 | 133 | 62 | 0 | 68 |
| `spec` | 2 | 12 | 13 | 16 | 10 | 35 | 7 | 30 | 87 | 26 | 87 | 84 | 48 | 121 | 203 |

| Brackets passing the filter and reaching at least | 7 | 8 | 9 |
|---|---|---|---|
| `legacy` | 401 | 263 | 68 |
| `spec` | 569 | 456 | 324 |

Under `seiden` the 781 would split into 324 limit entries (9 or more), 132 confirmation entries on the score alone (8
up to 9: 84 at exactly 8 and 48 at 8.5) and 325 skipped; see the open question above for why the 84 cannot be reached at
a confirming bar.

What this says: 108 trades in three months under the spec scoring (86 under the legacy scoring) is a count the report
itself calls too small to say whether the interval excludes zero, and both expectancies are negative with intervals that
reach zero. The spec scoring sits near the top of its range: 456 of 781 reach the minimum of 8 and 324 reach 9, so the
minimum filters little. Among the 499 queued brackets the mean scores are freshness 2.84, strength 1.40, time 1.97 and
profit zone 2.99 (of 3, 2, 2 and 3; the legacy scoring's means over its 432 are 2.48, 0.99, 1.82 and 2.81). The profit
zone is almost always 3 because the reward-to-risk filter and the profit zone both read reward over risk to an opposing
zone, so in practice only freshness and strength separate setups. These counts say how often the rules fire; they are
not evidence of an edge, and not of its absence either (no baseline, no out-of-sample split, no funding, one window, one
run each, and the minimum 8, `strengthBestAtr` and `strengthGoodAtr` are untuned research defaults).

**Rolling back T21.** `scoringRules: 'legacy'` is for backtest comparison only and does not roll back a live engine. To
undo the change, `git revert <sha>` the T21 squash commit on `master` (find it with `git log --oneline --grep T21`).
Reverting also removes `eval/trials/t21-odds-enhancers.jsonl`, the trial records of the replay above; keep a copy of
that file if the count of trials must stay complete, and expect conflicts with later tasks that touch the same files. Run configs and hashes made before T21 will not
match new ones, because the normalised config gained a `scoringRules` key. Nothing is deployed, so a revert needs no
migration.

### Freshness (T20)

`freshnessRules` changes how the live engine judges whether a zone has been used up. The bot is not deployed.
Source: image29 only ("Fresh Level" is a level price has not returned to; score 3 / 1.5 / 0 for no return, a 1st
retracement, a 2nd or later one). Everything else below is a research default, untested.

| Parameter | Value | Used by |
|---|---|---|
| `freshnessRules` | `spec` | `spec`: count visits to the zone (`src/engine/freshness.js`). `legacy`: exactly the count before T20 (crossings of the zone's wick range; a wick that pokes in and leaves is missed, and a zone with one crossing, its own leg-out, was still fresh), for backtest comparison only. `TradingLogic` and `StrategyEngine` refuse it unless built with `backtest: true`, and `init` checks again (a config file selects it with `"freshnessRules": "legacy"`) |
| `freshnessTouch` | `wick` | a bar overlaps the zone by its whole high-to-low range (`wick`, research default, untested: image29 draws retracements at the zone line and gives no wick or body rule) or only by its open-to-close body (`body`) |
| `freshMaxVisits` | 0 | a zone is fresh while its visits are at most this many. 0 follows spec section 12 item 9 (a zone scored 1.5 is not fresh; research default) |

The rules, as `freshness.js` implements them:

- **Where counting starts.** After the leg-out ends (`legOutEndTime` on a spec zone), not after the base. A plain base
  (found by the legacy zone detection) has no leg-out time: counting starts after its last base bar and skips the
  exciting bars that follow at once.
- **What a visit is.** A run of consecutive bars that overlap the zone between its proximal and distal lines (a plain
  base: between its lowest and highest candle body, where the legacy detection draws its lines). A line touched exactly
  counts. A bar that spans the zone counts. Price must leave the zone completely (a bar with no overlap) before a new
  visit can start. A gap over the zone is not a visit.
- **Score.** 0 visits 3, 1 visit 1.5, 2 or more 0.
- **One definition of fresh.** `isFreshVisits(visits, freshMaxVisits)`. `classifyZones` fills `freshsupply` and
  `freshdemand` from it, and the curve reads those maps, so the curve and the score cannot disagree. Trade selection
  does not need a fresh entry zone: it takes the latest zone of the cell and the freshness enhancer scores it (a
  1.5 or 0 zone can still trade if the minimum score allows it). Open spec question: spec section 9 says the profit
  zone reads the opposing fresh zone, but the engine picks the opposing zone without a freshness test. That belongs to
  T21 (profit zone per trade) and is not changed here.
- **A visit in progress counts.** The bar in progress at the newest bar is examined each time it changes, so a zone
  that price is inside is not fresh. The one place this reaches the curve is price inside an HTF zone: spec section 6
  used to say a price inside a fresh zone is High or Low, which cannot happen now (inside means visited). Price above
  a supply proximal line or below a demand proximal line is still reachable by a gap over the zone.
- **The visit that fills an entry is the retracement being traded.** A bracket takes its odds-enhancer scores when it
  is queued, and the queue is never re-scored, so the bracket keeps the freshness it was queued with (3 for an
  untouched zone) when its own limit order is touched. After that visit the zone has 1 visit: it is no longer fresh
  and a new signal on it scores 1.5. A zone first evaluated when price is already inside it scores 1.5, the
  conservative reading.
- **Incremental count.** `TradingLogic.freshnessTrackers` keeps one counter per timeframe and zone key: the visit
  count, whether a visit is open and the last bar examined (with the state before it, so the bar in progress can be
  examined again). A new bar advances the counter; old bars are not scanned again. The counter is rebuilt when the
  zone's lines, its leg-out end or `freshnessTouch` change. `StrategyEngine.evaluate` does the same through
  `snapshot.freshnessStates` (returned in its result). Bars are sorted once per assessment, not once per zone.
  A test checks incremental counting against a full recount on 300 random series.
- **Do the old bars still have to be kept for freshness?** No: with a counter, freshness reads only the bars after the
  last one it examined. The engine still keeps every bar from the first leg-in bar of its oldest zone
  (`zones.getOldestRetainedTime`), and that is not for freshness: `getLegsOut` (the strength enhancer) and the curve's
  `legOutDirection` read a zone's leg-out from the bar map, and the zone scan restarts from the newest zone's leg-in.
  So issue #134 was not closed by this change. It was closed later by engineering alone, with no zone-expiry rule
  (see "Bounded bar maps" below).

**Real-data replay, `legacy` against `spec` freshness.** Measured on 2026-12-03, not reproduced by CI. BTC-PERPETUAL
1-minute Deribit candles, daily preset (1D / 60 / 15), replay 2025-03-01 to 2025-06-01 (132,480 bars, all before the
holdout), everything else at its default (spec zone detection, spec context rules, spec sizing, no funding). One run
each. To reproduce the brackets, `placeOrder` and fills rows: fetch the data (the warm-up starts 93 days before
`from`), then run the same config twice, changing only `freshnessRules`:

```bash
npm run fetch:deribit -- --resolution 1 --from 2024-11-25 --to 2025-06-01 --out data/deribit/BTC-PERPETUAL/1
# config: {"instrument": "BTC-PERPETUAL", "data": {"manifest": "data/deribit/BTC-PERPETUAL/1/manifest.json"},
#          "from": "2025-03-01", "to": "2025-06-01", "timeframes": "daily", "startingEquityBTC": 1,
#          "freshnessRules": "spec"}          (and "legacy")
npm run backtest -- --config <config file> --run-id <id>
```

The brackets row is `decisions.json`, `placeOrder` is `requests.json` and fills is `ledger.json` in the run folder.
The three zone rows and the Curve Unknown row came from a throwaway wrapper that counted zones and curve results at each
assessment; it is not in the repo, so those rows are not reproducible from the repo. The runs were first made on the T20 branch
before it was merged with the bar-series change (#136), and repeated at commit 5cc012b (the branch merged with #136 and
#139): every figure in the table was identical. The synthetic replay under `legacy` freshness is byte-identical to
master's pinned ledger and request hashes (`backtest.replay-equivalence.unit.test.js`).

| | `legacy` | `spec` |
|---|---|---|
| Distinct zones seen: HTF / ITF / LTF | 15 / 315 / 1131 | 15 / 315 / 1131 (detection is the same) |
| Mean zones held per assessment: HTF / ITF / LTF | 4.19 / 15.96 / 24.65 | 4.19 / 15.96 / 24.65 |
| Mean zones judged fresh per assessment: HTF / ITF / LTF | 2.60 / 13.87 / 18.58 | 1.37 / 5.24 / 11.49 |
| Curve Unknown (HTF assessments, one per daily bar) | 63 of 93 (68%) | 77 of 93 (83%) |
| Brackets queued (`decisions.json`) | 395 | 191 |
| `placeOrder` requests | 350 | 161 |
| Fills (ledger) | 214 | 100 |
| Realised P&L, fees (BTC) | 0.196, 0.171 | 0.114, 0.084 |

Under the spec rules the engine queued about half the brackets and the curve was Unknown on 83% of days, so the
trade count is lower but not near zero: 100 fills in three months. The legacy count flatters freshness (a zone whose
only visits are wick touches stays fresh and scores 3), which is where the extra brackets came from. These counts
say how often the rules fire; they are not evidence of an edge (no baseline, no out-of-sample split, no funding, one
window). The two runs differ only in `freshnessRules`.

**Rolling back T20.** `freshnessRules: 'legacy'` is for backtest comparison only and does not roll back a live engine.
To undo the change, `git revert <sha>` the T20 squash commit on `master` (find the sha with
`git log --oneline --grep '(#141)'`). Run configs and hashes made before T20 will not match new ones,
because the normalised config gained a `freshnessRules` key. Nothing is deployed, so a revert needs no migration.

`new TradingLogic(connector, debug, {params: {...}})` overrides a default for one engine. Nothing in `src/app.js`
passes it, so the live engine runs on the defaults above.

### Entries and exits (T23)

T23 changes how the live engine enters and manages a trade. The bot is not deployed. The rules are in
`src/engine/exits.js` (pure functions); `TradingLogic.getTradeOrder` and `StrategyEngine` apply them when a bracket
is built, and the TradeManager applies the stop moves and the missed-entry rule on each poll of the open orders.
A default marked "research default" is a guess the source does not give. It is untested.

| Parameter | Value | Used by |
|---|---|---|
| `exitRules` | `spec` | `spec`: the rules below. `legacy`: exactly the behaviour before T23 (stop on the distal line, target at the opposing zone, the stop stepped `trailStepR` risk units at a time, the entry cancelled `missedEntryCancelFraction` of the reward away in either direction), kept in `TradeManager.legacyUpdateTrailStops` and `legacyHandleMissedEntries` for backtest comparison only. `TradingLogic` and `StrategyEngine` refuse it unless built with `backtest: true`, and `init` checks again (`exits.assertExitRules`, next to `assertContextRules`). A backtest config selects it with `"exitRules": "legacy"` |
| `exitPlan` | `plan1` | `plan1`: breakeven at 2R, target 3R. `plan2`: breakeven at 1R, target 2R. `zone_target` (the spec's `opposing_zone`): target at the opposing zone's proximal line, no breakeven (spec section 11.3). Plan #1 is the provisional default (decision D2), untested |
| `breakevenAtR`, `takeProfitAtR` | null, null | overrides of the plan's levels in R; null keeps the plan's values |
| `trailMode` | `off` | `technical` turns on the technical trail (image20). Off by default (spec section 11.4) |
| `entryMode` | `limit` | `limit`: a resting limit at the proximal line plus `entryOffsetTicks`. `confirmation`: a market order on the close of the first LTF bar that closes back across the proximal line after price entered the zone (spec item 22). Research default, untested |
| `entryOffsetTicks` | 0 | the limit sits this many ticks before the proximal line, toward price (spec item 20). Research default |
| `stopBufferTicks`, `stopBufferAtr` | 2, 0.1 | the stop sits beyond the distal line by `max(stopBufferTicks x tick, stopBufferAtr x ATR)`, rounded away from the entry to the tick (spec section 11.2, item 19). The ATR is `candles.getAtr` over the closed bars of the zone's timeframe (`atrPeriod`, `atrSmoothing`). Research default, untested |
| `confirmationMaxSlipR` | 0.25 | a confirmation (market) entry is not sent when price is more than this many R worse than the confirming close, because the size, stop and target were set from that close. Research default, untested |
| `minStopDistanceTicks` | 2 | a stop is only moved to a price at least this many ticks from the current price, so the exchange accepts it and it does not trigger at once. Research default, untested |
| `missedEntryFraction` | 1/3 | an unfilled entry is cancelled once price has moved more than this share of the reward from the entry toward the target (spec item 25). Research default, untested |

How they apply:

- **Building the bracket.** The entry, the buffered stop and the plan's target replace the zone lines. Plan targets
  are rounded toward the entry to the tick. The opposing zone's line is kept on the bracket as `zoneTarget`.
- **Reward-to-risk filter** (`exits.rewardRiskCheck`). The room is the distance from the entry to the opposing zone
  over the risk (with the buffer). Plan #1 and the zone target need `minRewardRiskRatio` (3), or the plan's own R
  target if that is larger. Plan #2 needs only room for its 2R target: the spec's explicit exception (item 21). An
  opposing zone on the wrong side of the entry is negative room and never passes.
- **Stop moves** (`TradeManager.specUpdateStops`, once the entry is filled and no entry rests). The R is the label's
  risk: the stop the trade was planned with. Breakeven is the entry price: the spec states no fee allowance (item
  26). The best price seen since the fill is kept in memory per bracket uid, so a level reached between two polls
  still counts. With `trailMode: 'technical'`, each time an opposing zone is violated after the fill (its first LTF
  close beyond its distal line comes after the fill; a zone already broken before it does not count) the trail stop
  is the newest fresh zone in the trade's direction that started after the violation, at its distal line plus the
  buffer (items 28 and 29). The zone list is read only through `getZoneMapFor`,
  `zones.getZoneProperties` and, for zones the detection has already removed, `getInvalidatedZones`. The move used
  is the most profitable candidate that is toward profit and at least `minStopDistanceTicks` from price on the
  losing side; otherwise the stop stays. A stop edit that fails leaves the old stop resting (it still protects) and
  the next poll retries. No edit runs while legs are being armed or resized, or for a finished bracket.
- **Confirmation entries.** The bracket carries a market entry (`buy_market` or `sell_market`; `Deribit` sends them
  without a price). It is single-shot: it is sent on the first queue pass only if the instrument is free, no LTF
  bar later than the one after the confirming bar has closed, price is at least `minStopDistanceTicks` clear of the
  stop, at most `confirmationMaxSlipR` worse than the confirming close and short of the missed-entry line. Placed or
  not, it leaves the queue, so it is never sent later at a worse price. The stop and target follow the fill as for
  any entry. A connector without market order types cannot take confirmation entries: no bracket is built.
- **Missed entries** (`TradeManager.specHandleMissedEntries`): only the entry is cancelled; legs placed for a partial
  fill stay and protect it.
- **A fresh zone's entry can be sent again (issue #206, kept on purpose).** The placement line
  (`queuedEntryReadyFraction`, 1/3 of the reward from the entry) and the missed-entry line (`missedEntryFraction`, 1/3
  of the way to the target, item 25) are the same distance, so they meet. While a zone is never visited its score does
  not change, so price that crosses that line back and forth sends the limit, cancels it as missed and sends it again
  under a repeat label (`<uid>|r2`, `|r3`, ...). A re-sent entry is a real entry and can fill, so this is strategy
  behaviour, not only order churn. The behaviour is kept as it is and pinned by
  `__tests__/engine.trademanager.zonepair.unit.test.js` (a small synthetic case where the re-send fills, and replay
  seed 34 where one pair is sent six times in about two hours, each cancelled by item 25, none filled). Evidence,
  measured on 2026-12-04 and not reproduced by CI: in synthetic seeds 1-200, holding re-sends back changes the results
  of 10 seeds; on an uncommitted diagnostic run on BTC-PERPETUAL, daily preset, 2024-12-01 to 2025-02-01, holding them
  back changes fills from 62 to 50 and trades from 31 to 25. Neither sample says whether the hold is better or worse.
  The alternative, one limit-entry placement per zone pair per visit-free stretch, is issue #319, deferred until after
  the go/no-go verdict; it would be a strategy change with its own pre-registered trial family.

Limits. After a restart the best price starts again from the current price, so a breakeven level reached before
the restart and given back is not applied until price reaches it again; the stop stays where it rests, which is the
safe side. Likewise the technical trail counts violations from the first poll after the restart. If legs are
re-armed from the label (a missed fill update, or legs that disappeared), they go back to the
planned stop, and the next poll moves the stop toward profit again from the best price seen. A confirmation entry's
label carries the confirming close as its entry; the send is refused past `confirmationMaxSlipR`, but the market
fill itself can still slip beyond the price checked, which changes the real risk.

**Rolling back T23.** To compare, run the same backtest config with `"exitRules": "spec"` and with `"legacy"`. To
undo the change, `git revert <sha>` the T23 squash commit on `master` (find it with
`git log --oneline -- src/engine/exits.js`). Run configs and hashes made before T23 will not match new ones,
because the normalised config gained the exit keys. Nothing is deployed, so a revert needs no migration.

**Rolling back #179** (a queued limit entry is not sent once price is at its entry or inside its zone). Revert the
#179 squash commit on `master`, not the T23 one: `git revert <sha>`, finding the commit with
`git log --oneline -S isLimitEntryMissed -- src/engine/trademanager.js`. `exitRules: 'legacy'` brings back the old
stop-market entry, but it is backtest-only and also restores the pre-T23 exits, so it cannot undo this rule in a live
engine. With the debug log on, the line `Limit entry missed: price ... is at or past the entry ...` from
`placeQueuedBracketOrders` shows the rule firing. The replay-equivalence pins under the default `exitRules: 'spec'`
move back with the revert. Run configs and hashes are unchanged by #179 (it adds no config key).

**Rolling back #193** (one bracket per zone pair, the re-score, repeat labels). Revert the #193 squash commit on
`master` (`git log --oneline -S getZonePairKey -- src/engine/tradeplan.js`). As for #179, `exitRules: 'legacy'` is
backtest-only, so it is a comparison, not a live rollback. With the debug log on, the lines `Replaced in the queue
by`, `Not queued: zone pair`, `Stale score:` and `Cancelling the resting entry` show the rules firing. #193 adds no
config key, so run configs and hashes are unchanged; the manifest gains `summary.zone_pair_queue`. Labels with a
repeat marker (`|r2`) that rest on the exchange after a rollback parse as before (the prices and zone times keep
their places), so a restart still adopts and protects them.

### Exit engineering variant V08a (structure trail and time stop)

Two research exits, both off by default, documented in [exit-engineering.md](exit-engineering.md). Neither is a
course rule.

| Parameter | Value | Used by |
|---|---|---|
| `trailMode` | `off` | `structure` trails the stop behind the newest swing pivot confirmed on closed LTF bars after the fill (`exits.structureTrailStop`, pivots from `trend.getPivots` with `pivotLen`), plus the stop buffer. A third value of the existing key, so the technical and structure trails cannot run together |
| `timeStopBars` | not set (0, off) | a position still open this many closed LTF bars after its fill is closed with a reduce_only market order labelled `<uid>|tstop` (`TradeManager.closeAtTimeStop`). Not in `DEFAULT_PARAMS`, so the recorded parameters of a run without it are unchanged. Research default 96 for the daily preset's runs |

`exits.assertExitRules` refuses a `timeStopBars` that is not an integer of 0 or more, and either exit with
`exitRules: 'legacy'`. In `TradeManager.specUpdateStops` the time stop is checked first for each bracket whose stop
and target rest; the structure stop is one more candidate for `exits.nextStop`, beside breakeven. A sent time stop
finishes the bracket; while its close has not filled, the bracket waits in a new state, `closing`, with its
reduce_only legs resting (`TradeManager.settleTimeStop`): flat, they are cancelled and the instrument is freed;
still open after `bracketReleaseGraceMs`, the rest is closed with `flattenBracket`. `StrategyEngine` only validates
the two settings: they act on the order side.

### Exit engineering variant V08b (partial target)

A research exit, off by default, documented in [exit-engineering.md](exit-engineering.md), "Part 2". Not a course
rule.

| Parameter | Value | Used by |
|---|---|---|
| `partialTarget` | not set (`null`, off) | `{atR, fraction, breakeven}`: a third reduce_only leg, a limit labelled `<uid>|ptgt` for `fraction` of the fill (whole size steps) at `atR` x risk, placed between the stop and the final target, which is cut to the rest (`TradeManager.partialLegFor`, `exits.partialLeg`). Its fill cuts the stop to the position and, with `breakeven`, moves it to the entry in one `editStopOrder` (`TradeManager.fitStopToPosition`, `exits.stopAfterPartial`). Not in `DEFAULT_PARAMS`, so the recorded parameters of a run without it are unchanged. Research default `{atR: 1, fraction: 0.5, breakeven: true}` |

`exits.assertExitRules` refuses a malformed group, an `atR` at or above the plan's take-profit level, and the setting
with `exitRules: 'legacy'`. `TradeManager.closeBracket` takes the partial leg's label as a fourth argument, and every
cancel of a bracket passes `partialLabel(uid)`, which is `false` when the setting is off, so the order calls of a run
without it are unchanged. A final target fill that leaves a position open (the partial leg never filled) closes the
rest with `flattenBracket`. Each poll's `specUpdateStops` first cuts a stop larger than the position
(`refitStopIfLarger`); one still larger after an edit to that size was sent closes the rest. `StrategyEngine` only
validates the setting: it acts on the order side.

### Bounded bar maps (#134)

Before #134 the bar map of a timeframe kept every bar from the first leg-in bar of its oldest zone, and zones do not
expire, so each map grew by one bar per bar for the whole run and several readers walked it on every bar. No trading
rule changed: no zone expires and every result is the same. Each reader of old bars was bounded instead, under the
spec rules (zone detection, freshness, scoring, context and exit rules all `spec`, `TradingLogic.usesBoundedBars`):

| Reader | Before | Now | Why the result is the same |
|---|---|---|---|
| Zone rescan (`updateSpecZoneMap`) | from the newest zone's first leg-in bar; when that zone is invalidated, from the next older zone's, which can be far back | from the scan cut (the newest scan start used so far); the part below it comes from the zone registry (`zones.ZoneRegistry`, `updateZoneMapBounded`) | the registry holds every structure found with its first invalidating bar; a structure below the cut has only final bars, so a scan of every bar would find it again with the same lines and the same invalidation. A test runs both on random series where the newest bar changes before the next one arrives |
| Zone measures (T21) | read at detection | unchanged; the `atrPeriod` + 1 bars before the cut are kept for zones the next scan finds | the ATR window is set by `atrPeriod` |
| Freshness (T20) | visit counter per zone | unchanged; each counter's last bar is kept | the counter already reads only new bars |
| Curve leg-out direction | every HTF bar, for each fresh zone | the zone's type, fixed from its first leg-out bar when found | that bar is the first exciting bar after the base; the newest zone was found again just before the curve, older ones when their leg-out was final |
| Trend (`determineTrend`) | every ITF bar on every ITF bar | the bars from the left bars of the third newest pivot of each side (`trend.specRetainFromIndex`) | only the newest pivot of a side can vanish when the newest bar changes; new bars only add pivots |
| ATR of the exits and the trend | every closed bar | the newest `atrPeriod` + 2 bars | the simple ATR reads `atrPeriod` + 1 bars |
| Confirmation entry (`confirmationEntry`) | every closed bar after the zone's leg-out | a tracker per zone, carried forward on each update while entries may be confirmed | every bar but the newest closed one can only end the search |
| Technical trail | closed LTF bars after each opposing zone | the bars since the position's fill are kept | a zone still held has no close beyond its distal line in the bars evicted, or the update would have removed it |
| Structure trail and time stop (V08a) | closed LTF bars from `pivotLen` bars before the fill | the same bars are kept while the position is open | they read nothing older |
| Zone break (V03, `zoneTradeMode: 'break_retest'`) | the LTF zones the last update removed, and each broken zone's visits counted from scratch on the bars before the break (`zoneBreak.freshBeforeBreak`) | the bounded zone update records what it removed, as the full update does; the LTF keeps each held zone's bars from the start of counting (`retainedForBreaks`) | it reads the bars it read before. Under this variant the LTF map is bounded by its oldest zone, as before #134 |
| Zone selection (`getLatestZone`, `getOpposingZoneFrom`, `getNewestBaseTime`) | a sort of the zone map on each call | one pass in the same order | the order of the old sort is decided by the key's string followed by a comma |

`getRetainedFromTime` takes the oldest bar any of them needs; after a new bar, `trimBarMap` evicts the bars before it,
but never below the size `init` loaded. Bound per timeframe: the loaded size (on the daily preset with the default
windows of 93, 31 and 3 days, a replay loads 92 HTF, 744 ITF and 288 LTF bars), or the bars since the oldest time a reader needs, if
more: the scan cut less `atrPeriod` + 1 bars, the trend's third newest pivots, an open position's fill less `pivotLen`
bars. None of these depends on how
long the run is, except under the zone-break variant V03, where the LTF also keeps every held zone's bars from the
start of counting. Until a timeframe's first zone is found, every bar is kept (the first scan reads them all).

Under a legacy rule set (backtest comparison only) the old rule stands: every bar from the oldest zone on, read as
before. The assumption all incremental state here shares with the T20 counter: only the newest bar of a timeframe
changes, and bars arrive in time order. In a replay every bar arrives closed. A restart rebuilds everything from the
window `init` loads, as before #134: the registry, the trackers and the scan cut start empty, and a zone older than
the window is not known again, so a restarted engine is not the same as one that ran on.

**Proof.** `__tests__/backtest.replay-equivalence.unit.test.js` passes with its pinned values unchanged.
`__tests__/engine.boundedbars.unit.test.js` replays 20 synthetic days under five rule sets (V03 among them) twice, evicting and keeping
every bar (`retainAllBars`, a property for tests that no configuration can set), and requires the same ledger, order
calls and decisions. The six-week real-data check and the measurements are in `docs/backtest.md`, "Known limits".

**What still grows.** Zones still never expire, so the zone maps, the freshness counters and the registry grow with
the run, and each bar still classifies every zone (`discoverZones`) and checks every zone for invalidation. That work
per bar grows with the number of zones. Over the full history before the holdout (2019 to 2025) the LTF held 116
valid zones after six months and 333 at the end, and the replay took 426 s; see `docs/backtest.md`, "Known limits".

### Cost-aware minimum risk variant V13

An entry filter, off by default, documented in [variant-min-risk-cost.md](variant-min-risk-cost.md). Not a course
rule.

| Parameter | Value | Used by |
|---|---|---|
| `minRiskCostMultiple` | not set (off) | N: a bracket whose risk fraction \|E - S\| / E is under N times the cost of its stop-out path is not queued (`minriskcost.filterBracket`, called by `TradingLogic.entryFilter` and `StrategyEngine.entryFilter`) |
| `minRiskMakerFee`, `minRiskTakerFee`, `minRiskSlippageTicks` | not set | the cost figures, written by the backtest run command from the resolved broker settings when the filter is on. Missing while on: the engine refuses to start |
| `metaLabel` | not set (off) | `'on'`: a bracket whose meta-label chance of a win is under the break-even win rate is not queued (`metalabel.decide`, called by `TradingLogic.entryFilter`; StrategyEngine refuses it). Backtest only: needs the engine options `metaLabelTrades` (the run's closed zone trades, from `runBacktest`) and `onDecision` |

None of the four is in `DEFAULT_PARAMS`, so the recorded parameters of a run without the filter are unchanged.
