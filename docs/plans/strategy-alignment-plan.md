# Strategy alignment and backtest plan

Status: agreed 2026-12-02. This is the reference plan for bringing the bot in line with
`wiki/TradingStrategyDoc.md` and proving, or disproving, the strategy with a backtest before
any live use.

Companion file: [`wiki/StrategyRulesFromDiagrams.md`](../../wiki/StrategyRulesFromDiagrams.md)
transcribes every rule from the 35 diagrams in `wiki/images/`. Most of the strategy lives only in
those images.

## 1. Where things stand

An adversarial review on 2026-12-02 covered claims, reproducibility, domain expertise, risk and
security, and every reviewer failed the repo. In summary:

- **No evidence of edge.** There is no backtest, win rate, expectancy, or comparison against a
  baseline. The claims "fresher is higher probability" and "Plan #1 gives higher profits" are
  untested.
- **The code differs from the doc.** See the defect list in section 4.
- **`wiki/TradingStrategyDoc_text_only.md` is wrong in places.** It replaces the decision matrix
  with an invented score, invents a minimum score of 6.0 and 4H/1H/15m defaults, and misstates
  freshness and trend. Treat the diagram rulebook as the source, not this file.
- **CI was red on `master` and is fixed.** Jest crashed at `src/deribit.js:1` on Node 22 (run
  46972250732 shows this on a PR with no code change). PR #76 (T01) merged on 2026-12-02 and fixed
  it. That PR changed `jest.config.js`, the `Dockerfile` and the workflows, so the CI and `Dockerfile`
  items below describe `3e9c23a`, before it.
- **The TD Ameritrade path is dead.** TD Ameritrade's API was shut down in 2024 after the
  Schwab migration.

## 2. Decisions (agreed 2026-12-02)

| # | Decision |
|---|---|
| D1 | Market: **BTC-PERPETUAL** on Deribit, for zones *and* orders. Data is free and continuous, with no rolls or basis. CME futures come later (Databento). |
| D2 | Exits: implement **both** doc preset plans as settings (Plan #1: BE at 2R, TP at 3R; Plan #2: BE at 1R, TP at 2R) plus "target = opposing zone". Choose the default from out-of-sample results. |
| D3 | Timeframes: the doc's **Daily / 60 min / 15 min** (Daily Income Trader), not the code's 1D/180/60. Keep the other trader types as presets. |
| D4 | **Delete** the TD Ameritrade connector and its package. |
| D5 | ThinkorSwim port: **dropped**. thinkScript strategies cannot place live orders, and its conditional orders cannot use the higher-timeframe data this strategy needs. |
| D6 | Work runs as parallel agent tasks: one GitHub issue and one PR per task, in waves. A task starts when the tasks it depends on are merged (section 7). |

## 3. The strategy, as the diagrams define it

**Decision matrix (image5).** Curve is read on the HTF, trend on the ITF, and the zone on the LTF.

| Curve | Supply, down | Supply, sideways | Supply, up | Demand, down | Demand, sideways | Demand, up |
|---|---|---|---|---|---|---|
| High | Sell | Sell | Sell | Wait | Wait | Wait |
| Equilibrium | Sell | Sell | Wait | Wait | Buy | Buy |
| Low | Wait | Wait | Wait | Buy | Buy | Buy |

**Odds enhancers (images 29, 24, 31, 17).** The maximum score is 10.

| Enhancer | Best | Good | Poor |
|---|---|---|---|
| Freshness | 3: no return | 1.5: first retracement | 0: second retracement or more |
| Strength of leg-out | 2 | 1 | 0 |
| Time in base | 2: 3 or fewer candles | 1: 4 to 6 | 0: more than 6 |
| Profit zone (reward to the opposing fresh zone, in units of risk) | 3: 3 or more | 1.5: 2 or more | 0: under 2 |

**Other rules from the diagrams:**

- **Zone shape.** Leg-in (exciting candles), then a base (boring candles, body ≤ 50% of range),
  then a leg-out (exciting candles). DBR is demand (buy). RBD is supply (sell).
- **Lines.** Demand proximal sits at the highest body in the base. Demand distal sits at the
  lowest wick of the whole DBR. Supply is the mirror.
- **Curve.** Take the nearest fresh supply above price and the nearest fresh demand below it.
  Split the range between their proximal lines into thirds: High, Equilibrium, Low.
- **Trend.** Use 2 pivot highs and 2 pivot lows. Higher lows (higher highs optional) is an
  uptrend. Lower highs (lower lows optional) is a downtrend. Roughly equal highs and lows is
  sideways.
- **Orders.** Limit entry, limit target, stop-market for the stop. Never use a stop-limit as a
  protective stop.
- **Sizing.** Risk at most 2% of the account per trade.

## 4. Known defects (file:line at `3e9c23a`, checked with `git show 3e9c23a:<file>`)

| Area | Defect | Where |
|---|---|---|
| **Live safety** | Stop, target and entry are sent together. Stop and target are not `reduce_only`, so a target that fills before the entry opens an opposite position. | `src/tradinglogic.js:1446-1448`, `src/deribit.js:566-571` (a comment there records the choice not to set `reduce_only`) |
| Order result | `placeBracketOrder` always returns true, so a failed bracket is dropped from the queue | `src/tradinglogic.js:1455-1462` |
| Zone updates | `currentBaseMapKeys.pop` has no `()`, so no new zones are found after init | `src/tradinglogic.js:608` |
| Memory | `removeFirstBarFromMap` deletes from the wrong map, so bars are never evicted | `src/tradinglogic.js:722-727` |
| Strength | The angle is computed as atan(price / milliseconds), which is always about 0. Also uses `legEnd.low` where `legEnd.high` is meant | `src/tradinglogic.js:1219-1221` |
| Sizing | Risk is capped at the tick size, so position size ignores stop distance. Rounding is up (`ceil`). The leverage clamp is inverted (pinned to 1x today) | `src/tradinglogic.js:1764-1811` |
| R:R | `getBORRratio` floors the ratio | `src/tradinglogic.js:1760-1762` |
| Zones | DBR/RBD legs are not detected. Supply vs demand is decided by position relative to price, so a broken zone flips type. Distal uses the body, not the wick | `src/charthelper.js:97-107`, `163-186` |
| Freshness | Wick touches are ignored, and one retest still counts as fresh | `src/tradinglogic.js:755-797` |
| Curve | Uses the latest zones, not the nearest by price. Returns EQUAL when price is outside the range | `src/tradinglogic.js:799-866` |
| Trend | An UNKNOWN trend throws, unhandled | `src/tradinglogic.js:1080-1082` |
| Odds enhancers | Scored on the opposing zone, not the entry zone | `src/tradinglogic.js:1056` |
| Trade management | Neither preset plan exists. The stop steps by 1R. Undocumented rule: any position in profit is closed when no orders remain | `src/tradinglogic.js:1690-1750`, `1560-1568` |
| Instruments | Zones come from BTC-PERPETUAL but orders go to the dated future | `src/tradinglogic.js:208-211` |
| Concurrency | Order updates (`handleOrderUpdates`, which calls `handleOpenOrders`) and bar callbacks (which also call `handleOpenOrders`) can run at the same time | `src/tradinglogic.js:219, 260, 1547, 1813-1815` |
| Run path | At `3e9c23a`, `Dockerfile:18` is `CMD ["npm start"]`: one string in exec form, which Docker reads as a program named `npm start`. The image also has no build step. PR #76 changed it to `CMD ["npm","start"]` and added `RUN npm run build` | `Dockerfile:18` at `3e9c23a` |
| Tests | Nothing tests `src/tradinglogic.js` | `__tests__/` |

## 5. Best-guess fills for the gaps

Each value below becomes a named parameter. Defaults are research-based guesses, to be tuned only
on training folds (section 6). The doc's material appears to come from Online Trading Academy's
Core Strategy (Sam Seiden). That attribution is confirmed by secondary sources only.

| Gap | Default | Confidence | Basis |
|---|---|---|---|
| Strength "45° / 60°" (scale-dependent) | Leg-out range ≥ 1.5 × ATR(14) scores 2; ≥ 1.0 × ATR scores 1 | medium | Open-source TradingView S/D indicators |
| Freshness touch | Any wick inside the zone after the leg-out counts as one retracement (consecutive bars inside the zone are one visit) | medium | image29 (retracements drawn at the zone line); wick or body not given |
| Zone invalidation | A close more than 50% into the zone, or any close beyond distal | low | Practitioner notes |
| Distal span | Extreme wick of the base plus the first leg-out candle (the "entire structure" variant is a parameter) | medium | image1, patent US8650115B1 |
| Stop buffer | max(2 ticks, 0.1 × ATR) beyond distal | low | No primary source |
| Minimum score | Default 8. Option for the Seiden thresholds: 9 or more = limit entry, 8 = confirmation, 7 or less = skip | medium | Seiden odds-enhancer sheet (6-factor version) |
| Continuation zones (RBR/DBD) | Off; flag `allowContinuation` | low | Not in the diagrams |
| Pivot length | 2 bars each side; "equal" means within 0.25 × ATR | low | No source; tune |
| Price outside the curve range | Above supply proximal counts as High; below demand proximal counts as Low | reasoned | image14 thirds extended |
| Profit-zone boundary at exactly 2R | Good (1.5) | reasoned | Diagram overlaps |
| Entry | Limit at proximal; confirmation mode = LTF close back across proximal | medium | Doc |
| Missed-entry cancel | Cancel when price reaches 1/3 of the way to target without filling | low | Current code uses 2/3; tune |

Evidence of edge for this family is weak. No peer-reviewed study of supply/demand zones was found.
Osler (2000, FRBNY Economic Policy Review) found published support/resistance levels in FX held
60.8% of the time against 56.2% for random levels: a small effect (figures not re-checked against
the paper for this plan; confirm before citing elsewhere). The backtest therefore has to
beat a random-entry baseline, not just show a profit.

## 6. Backtest design

**Data (free):**

- Deribit `public/get_tradingview_chart_data` for BTC-PERPETUAL. No API key. History from
  2018-08-14 (start date and candles per call, about 5,000, are unconfirmed: T04 records the
  actual API response). 1-minute resolution. There is no 4h resolution, so build it from smaller
  bars.
- `public/get_funding_rate_history` for funding.
- Binance bulk klines (data.binance.vision) as a cross-check.

**Costs (defaults, swept in sensitivity runs):**

- Deribit perpetual fees: assumed maker 0.015%, taker 0.035%. Unverified: T04 records the
  instrument response and its date, and the harness uses that.
- Funding: from history. An earlier estimate of a 60-day mean of about +0.0013% per 8h is
  unverified until T04 records the history.
- Stop slippage: 1 to 2 ticks of $0.50.

**Harness.** It replays history through the real `TradingLogic`, not a reimplementation.

- `HistoricalDataConnector` implements the 16 connector methods that `TradingLogic` calls (counted at `3e9c23a`: `init`,
  `isLoggedIn`, `getBars`, `subscribeBars`, `placeOrder`, `getOpenOrders`, and ten more) from
  CSV bars. The `iDataConnector` file itself declares only `init()`.
- An aggregator builds 15m/60m/1D bars from 1m and emits each bar only when it closes. Asking for
  a bar from the future throws, which guards against lookahead.
- Run loop per base bar:
  1. The broker fills orders that were resting before this bar.
  2. Closed-timeframe callbacks fire in HTF, ITF, LTF order.
  3. Order updates fire.

  Orders placed now are active from the next bar.
- `SimBroker` handles:
  - fills: a limit fills on trade-through (or touch, or N-tick penetration; configurable), and a
    gap past the limit fills at the open
  - stops: stop-market fills at the worse of the stop and the open, plus slippage
  - fees, funding, and inverse-contract P&L in BTC
  - same-bar stop and target: pessimistic by default (stop wins), or resolved on 1m data
- Known bias: live stops trigger on mark price, while the backtest uses trade price.
- Output: a trade log (R multiple, MAE/MFE, fees, exit reason, odds-enhancer breakdown) and
  metrics (expectancy in R with a bootstrap CI, win rate, profit factor, max drawdown, trade
  count, results by year).
- Baselines: random entry with the same trade count, side mix, stop and target in R, and sizing
  (1,000 seeds). Buy-and-hold in USD and in BTC.
- Validation: anchored walk-forward with 12 months of training and 3 months of testing. A final
  holdout stays untouched until the go/no-go run. Record the number of parameter sets tried.
- Engine refactor:
  1. Inject a clock (replace `Date.now()` at `src/tradinglogic.js:24, 299-300, 320-321, 341-342, 361-362,
     381-382, 635, 640-642, 675-676`, `new Date()` at `src/tradinglogic.js:679`, and `new Date()` at `src/utils.js:138`).
  2. Add one serial event queue.
  3. Extract a pure `StrategyEngine` plus a `TradeManager` that talks to a `Broker` interface.
     Deribit and `SimBroker` both implement it, so live and backtest run the same code.

**Go/no-go for testnet** (all required, on out-of-sample data, net of costs):

1. Expectancy above 0R, with the 95% bootstrap lower bound above 0.
2. Above the random-entry baseline's 95th percentile.
3. At least 100 out-of-sample trades. If the daily set cannot reach that, also run the Hourly
   Income Trader set (60/15/5) for robustness.
4. Max drawdown at most 20% at the chosen `riskPct` (test at 0.5% to 1%).
5. No single year carries the result.

Live trading after 4+ weeks on testnet is the owner's decision, not an agent's.

## 7. Work breakdown (parallel waves)

Each task is one GitHub issue, one branch and worktree, and one PR that closes the issue. Tasks in
a wave run in parallel. A task is labelled `agent-blocked` until every task it depends on is
merged, then `agent-ready`. Every PR must pass CI (T01 makes CI meaningful) and add tests for what
it changes.

| ID | Wave | Task | Depends on |
|---|---|---|---|
| T01 | 1 | **Done in PR #76.** CI green on Node 22 and fast: fix the Jest crash at `src/deribit.js:1`, set honest coverage thresholds, fix the `Dockerfile` CMD form and add the build step. Runs only when needed: path filters for docs-only changes, but never on the security gate. Cancel superseded runs, a timeout on every job, a dependency cache, no redundant macOS job, Docker push only on `master` | none |
| T02 | 1 | **Bracket safety:** place stop and target only after the entry fills, both `reduce_only`; `placeBracketOrder` returns false on failure and keeps the order queued | none |
| T03 | 1 | Remove the TD Ameritrade connector, package, UDF adapter, config variables and docs (D4) | none |
| T04 | 1 | Deribit history fetcher: 1m BTC-PERPETUAL candles from 2018-08-14 plus funding history, to CSV in a gitignored data folder; resumable, with checksums | none |
| T05 | 1 | Write the 16 connector methods `TradingLogic` calls into `src/interfaces/iDataConnector.js`, with a contract test for the Deribit connector and a fake connector | none |
| T06 | 1 | Replace `wiki/TradingStrategyDoc_text_only.md` with a spec that matches the diagrams and lists every parameter from section 5 | none |
| T07 | 2 | Characterisation tests for `TradingLogic` (zones, curve, trend, odds enhancers, `getTradeOrder`, sizing, order flow), recording current behavior, with failing tests for the doc rules | T01, T05 |
| T08 | 2 | Bar aggregator (1m to 15m/60m/1D) with the lookahead guard | T04 |
| T09 | 2 | `SimBroker`: fill rules, labels, inverse P&L, fees, slippage, funding, same-bar rule | T05 |
| T10 | 3 | Inject the clock; serial event queue; catch errors per event | T07 |
| T11 | 3 | Fix the `pop()` zone-update bug and the bar-eviction map | T07 |
| T12 | 3 | `HistoricalDataConnector` and the run loop | T08, T09, T10 |
| T13 | 4 | Trade log and metrics | T12 |
| T14 | 4 | Random-entry and buy-and-hold baselines | T12 |
| T15 | 4 | Walk-forward runner | T13 |
| T16 | 4 | As-is baseline report (current logic, BTC-PERPETUAL, D3 timeframes) | T13, T14 |
| T17 | 4 | Extract `StrategyEngine`, `TradeManager` and the `Broker` interface; behaviour stays the same (T07 tests stay green) | T10, T11 |
| T18 | 5 | Sizing from stop distance (tick form and inverse form), remove the leverage multiplier, raw R:R, `riskPct` | T17 |
| T19 | 5 | Zone detection per the diagrams (DBR/RBD legs, `allowContinuation`), wick distal, zone type fixed at detection, invalidation | T17 |
| T20 | 5 | Freshness per section 5 | T19 |
| T21 | 5 | Odds enhancers on the entry zone; ATR strength; profit zone per trade; minimum-score modes | T19, T20 |
| T22 | 5 | Curve (nearest fresh, outside range), trend (2 highs and 2 lows, tolerance, sideways), decision matrix as a data table | T17 |
| T23 | 5 | Preset Plans #1 and #2, technical trail, stop buffer, entry modes, missed-entry parameter | T02, T17 |
| T24 | 5 | Risk limits: daily loss limit, max open positions, kill switch, explicit live-trading gate | T17 |
| T25 | 5 | One instrument (BTC-PERPETUAL) and the D3 timeframe presets | T17 |
| T26 | 6 | Walk-forward tuning and the go/no-go report (section 6) | T15, T16, T18-T25 |
| T27 | 6 | 4+ weeks on Deribit testnet; live is the owner's call | T26 passes, T24 merged |

Elapsed time is set by the waves, not by the sum of hours: each wave takes as long as its slowest
task plus review and merge. Wave 5 tasks all touch the engine, so they start only after T17 splits
it into modules.

## 8. Variants and evals (added 2026-12-02)

A research pass looked for better versions of the strategy to test in parallel, and designed the
evals that agents improve against. Its honest view: about a 10-15% chance that any zone variant
clears the go/no-go bar, and better than even that a plain trend-following or funding-carry
benchmark beats every zone variant on a risk-adjusted basis. Both benchmarks are therefore built
and scored on the same leaderboard. Going live with a benchmark instead of a zone strategy changes
the strategy family, which is the owner's decision.

**Sample size.** A 3R trade has an R spread of about 1.8. Proving a 0.1R edge takes about 1,250
trades; 100 trades only prove an edge of about 0.35R or more. Breadth (V01) is first for that reason.

**Variants run in parallel with the baseline:**

| ID | Variant | Why |
|---|---|---|
| V01 | Breadth: the same rules on ETH-PERPETUAL and on the Hourly and Weekly timeframe sets | More trades with no new parameters |
| V02 | Slow-trend gate on zone trades | Tests whether the zone edge is only the trend |
| V03 | Zone-break continuation (breakout and retest) on the same zones | Opposite hypothesis; a strong diagnostic |
| V04 | Funding-decile filter (optional) | One-sided, weak evidence |
| V05 | Time-series momentum benchmark | Best-evidenced crypto signal (Liu and Tsyvinski, RFS 2021) |
| V06 | Funding-carry benchmark (perpetual only) | Reported positive but declining returns |

Deferred: meta-labelling (V07, needs about 1,000 trades), exit engineering (V08), sizing (V09, applied
only to the winner), and zone-quality features such as fair value gaps and order blocks, which are
logged as features only (V10) because an independent test found no edge in them.

**Profit eval (the leaderboard).** Score = the lower bound of a weekly block bootstrap of
out-of-sample expectancy in R, net of costs. Floors:

- at least 100 trades, shown next to the smallest edge that count can prove
- max drawdown at most 20% at 1% risk
- no year carrying more than half the result
- still at or above 0 at twice the costs
- above the random-entry 95th percentile

Overfitting controls:

- a hash-chained trial ledger that the harness writes before it returns any result
- deflated Sharpe ratio at least 0.95
- probability of backtest overfitting at most 0.25
- Hansen's SPA test at p <= 0.05 against random entry
- a locked 12-month holdout that only the go/no-go command can read

CI checks only that the leaderboard generates deterministically and counts every ledger record (removal of ledger
lines or cards is caught only by `eval:trials -- --against`, run by hand). Generate the board locally with
`npm run eval:leaderboard`. Eval code and strategy code never
change in the same PR. Costs are locked.

**Code eval** (`npm run eval:code`). It has:

- golden fixtures for every rule, including all 18 matrix cells
- an end-to-end lookahead test (changing future bars must not change earlier results)
- live-versus-backtest order parity
- a determinism hash
- hand-computed cost fixtures
- mutation testing at 70% or more on the rule modules

**Prompt eval.** Not built now: an A/B test of task briefs needs about 90 tasks per arm. Instead E07
records, per agent PR: CI pass on first push, review rounds, rework commits, diff size, time to
merge and escaped defects.

| ID | Wave | Task | Depends on |
|---|---|---|---|
| E01 | E | Trial ledger: hash-chained record of every variant and parameter set run | T13 |
| E02 | E | Holdout lock: the final 12 months readable only by the go/no-go command | T04 |
| E03 | E | Profit metrics: bootstrap lower bound of out-of-sample expectancy in R, with the floors | T13, T14 |
| E04 | E | Deflated Sharpe ratio, probability of backtest overfitting, and SPA test, with self-tests | E01, E03 |
| E05 | E | Generated leaderboard, self-consistency checks, and the promotion rule | E03, E04, T15 |
| E06a | E | Golden-fixture library with a rule-to-fixture check (all 18 matrix cells) | T06, T07 |
| E06b | E | End-to-end lookahead test | T12 |
| E06c | E | Determinism test (same seed, same hash) | T10, T12 |
| E06d | E | Live-versus-backtest order parity test | T17 |
| E06e | E | Hand-computed cost fixtures for the simulated broker | T09 |
| E06f | E | Mutation testing on the rule modules, 70% or more | T17 |
| E07 | E | Agent-PR metrics: first-push CI pass, review rounds, rework commits, diff size, time to merge | none |
| V01a | V | Multi-instrument history fetch (ETH-PERPETUAL) | T04 |
| V01b | V | Linear-contract P&L in the simulated broker | T09, V01a |
| V01c | V | Portfolio runner: several instruments and timeframe sets in one run | T12, T25 |
| V02 | V | Slow-trend gate on zone trades | T17, T22, E01 |
| V03 | V | Zone-break continuation variant | T19, T23 |
| V04 | V | Funding-decile filter | T04, T17 |
| V05a | V | Time-series momentum benchmark | T12, T13 |
| V06 | V | Funding-carry benchmark | T09, T12 |
| V07 | V | Meta-labelling on zone features | V01c, V10, E04 |
| V08 | V | Exit engineering: partial targets, structure trail, time stop | T23, E01 |
| V09 | V | Sizing on the winning signal: volatility target, capped fractional Kelly | E05 |
| V10 | V | Zone feature logging (fair value gap, order block, sweep, volume, nesting) | T13, T19 |
| V12 | V | Variant comparison report from the leaderboard | E05, V01c, V02, V03, V05a, V06 |

Two more variant tasks belong to the DEX repo and are tracked there: a DEX time-series momentum
benchmark and DEX regime gates.

## 9. Related work

A crypto variant may run on DEX/DeFi markets in the `trading-strategy-ai-getting-started` repo
(Trading Strategy framework). It is planned separately in that repo.
