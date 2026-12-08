# Running a backtest

A backtest replays stored 1-minute candles through the real trading engine (`src/tradinglogic.js`), not a
copy of it. Two pieces make that work:

- `src/backtest/historicalconnector.js` (`HistoricalDataConnector`) looks like the exchange to the engine. It
  implements every method of the connector interface (`docs/connector-interface.md`). Market data comes from the
  bar store and the aggregator (`docs/backtest-data.md`); orders, positions and the account go to the simulated
  broker (`docs/backtest-simbroker.md`). It owns the simulated clock the engine is built with.
- `src/backtest/runner.js` (`runBacktest`) moves time forward one 1-minute bar at a time.

Backtest only: nothing here talks to an exchange or places a real order. Since T22 the default trading rules
are `spec`; `contextRules: "legacy"` reproduces the earlier curve, trend and decision-table rules for a
comparison (see the `contextRules` row below). Since T25, `marketSetup: "legacy"` does the same for the instrument
and timeframes (see the `marketSetup` row below).
Choosing parameters on one window and testing them on the next, unseen one is [backtest-walkforward.md](backtest-walkforward.md).

## Run one

1. Fetch 1-minute candles outside the holdout (`docs/data.md`, `docs/eval-holdout.md`). The data must start
   early enough for the warm-up (below). For a two-week daily-preset run from 2025-09-01:

   ```bash
   npm run fetch:deribit -- --resolution 1 --from 2025-05-01 --to 2025-09-15 --out data/deribit/BTC-PERPETUAL/1
   ```

2. Write a config file:

   ```json
   {
     "family": "zone-baseline",
     "purpose": "two-week smoke run",
     "instrument": "BTC-PERPETUAL",
     "data": {"manifest": "data/deribit/BTC-PERPETUAL/1/manifest.json"},
     "from": "2025-09-01",
     "to": "2025-09-15",
     "timeframes": "daily",
     "broker": {"fillRule": "trade_through", "slippageTicks": 2, "makerFee": 0.00015, "takerFee": 0.00035},
     "startingEquityBTC": 1
   }
   ```

   | Key | Default | Meaning |
   |---|---|---|
   | `instrument` | `BTC-PERPETUAL` | Must be listed in the venue config |
   | `venue` | `deribit` | Venue settings: instrument specs and bar offsets (`HistoricalDataConnector.VENUES`) |
   | `data.manifest` | required | The bar store manifest (`docs/backtest-data.md`) |
   | `from`, `to` | required | Replay range, `[from, to)`. A date (`2025-09-01`, UTC), a date-time with `Z` or an offset on a whole minute, or epoch ms |
   | `timeframes` | `daily` | `daily` (HTF `1D`, ITF 60, LTF 15), `hourly` (60 / 15 / 5), or `{"HTF", "ITF", "LTF"}` with HTF > ITF > LTF. `weekly` (HTF `1W`, ITF `1D`, LTF `weeklyLtfMinutes`, 240 by default) and `monthly` (`1M` / `1W` / `1D`) run since issue #155 ([backtest-data.md](backtest-data.md), "Weekly and monthly bars"); no result for either has been recorded. This is the engine's `timeframePreset` parameter, defined once in `src/engine/market.js` (`docs/architecture.md`, "Market setup (T25)") |
   | `marketSetup` | `spec` | `spec` (the instrument above for zones and orders, the preset above) or `legacy` (the setup before T25, for an A/B comparison: the Daily preset becomes `1D` / 180 / 60; only a backtest may run it). Recorded in the run's config and its hash |
   | `broker` | SimBroker defaults | `fillRule`, `penetrateTicks`, `slippageTicks`, `sameBarMode`, `restingGapFill`, `makerFee`, `takerFee`, `fundingRate8h` |
   | `startingEquityBTC` | 1 | Starting deposit |
   | `freshnessRules` | `spec` | `spec` (freshness as visits to the zone, spec section 5) or `legacy` (the count before T20, for an A/B comparison; only a backtest may run it). Recorded in the run's config and its hash |
   | `scoreMode` | `threshold` | `threshold` (a score of `minOddsEnhancerScore` or more takes a limit entry), `ota` (the six-enhancer OTA score of #421, [architecture.md](architecture.md) "The `ota` score mode": 9 or more a limit entry, 8 a confirmation entry, under 8 skipped; it needs the spec scoring, freshness and exit rules and refuses `exitPlan: 'plan2'`, refused at the config; its `ota*` parameters keep their defaults unless the run config sets them, see the `ota*` row below) or `seiden` (9 or more a limit entry, 8 up to 9 a confirmation entry through the T23 entry rules, under 8 skipped). Recorded in the run's config and its hash |
   | `otaLimitMinScore`, `otaConfirmMinScore`, `otaTimeMaxBars`, `otaProfitFullR`, `otaProfitPartR`, `otaStackGapFraction` | not set | The `ota` score mode's parameters (P1, P2, P3, rule 1.2, P4, P7 of [the spec](plans/ota-core-alignment.md)); unset means the engine default (9, 8, 6, 3, 2, 0.5). Accepted only with `scoreMode: 'ota'` and checked by the same rules as the engine's start-up (limit score above confirmation score, both 0 to 10; `otaTimeMaxBars` a whole number of 1 or more; full R above part R above 0; stack gap 0 or more). Written into the normalised config, and so its hash and the run's parameter hash, only when set: a config without them hashes as before |
   | `scoringRules` | `spec` | `spec` (the odds enhancers score the entry zone, strength is the leg-out range in ATRs, the profit zone is the reward of the trade, the minimum score is 8) or `legacy` (the scoring before T21, for an A/B comparison; only a backtest may run it). Recorded in the run's config and its hash |
   | `sizingMode` | `spec` | `spec` (size from the stop distance, `riskPct` of the realised balance) or `legacy` (the sizing before T18, for an A/B comparison; only a backtest may run it). Recorded in the run's config and its hash |
   | `family` | required | Names the strategy variant for the trial ledger (`docs/eval-trials.md`). A label, not an engine setting: it is not in the normalised config or its hash |
   | `purpose` | empty | Free text for the trial ledger: why this run was made |
   | `contextRules` | `spec` | `spec` (curve, trend and decision table as the spec gives them) or `legacy` (the rules before T22, for an A/B comparison; only a backtest may run them). Recorded in the run's config and its hash |
   | `zoneDetection` | `spec` | `spec` (zone detection per the diagrams) or `legacy` (the detection before T19, for an A/B comparison; only a backtest may run it). Recorded in the run's config and its hash |
   | `exitRules` | `spec` | `spec` (exit plans, stop buffer, entry modes and missed-entry rule of T23) or `legacy` (the entries and exits before T23, for an A/B comparison; only a backtest may run them). Recorded in the run's config and its hash |
   | `exitPlan`, `trailMode`, `entryMode`, `stopBufferTicks`, `stopBufferAtr` | `plan1`, `off`, `limit`, 2, 0.1 | The T23 parameters of the same names (see [architecture.md](architecture.md), Entries and exits). Recorded in the run's config and its hash |
   | `strategy` | `zones` | What is replayed: `zones` (the trading engine) or `tsmom` (the time-series momentum benchmark, [benchmark-tsmom.md](benchmark-tsmom.md)). A `zones` config normalises to exactly what it did before this key existed (no `strategy` field), so its config hash and every output are unchanged; a test pins them. `tsmom` refuses `timeframes`, `contextRules`, `zoneDetection`, `freshnessRules`, `sizingMode`, `marketSetup` and the T23 entry and exit keys |
   | `tsmom` | the defaults in [benchmark-tsmom.md](benchmark-tsmom.md) | Overrides of the benchmark's parameters (`strategy: "tsmom"` only). The normalised config records every parameter, so the hash covers them |
   | `fundingHistory` | none | Path of the fetched `funding.csv` ([data.md](data.md)). Its rows inside the replay range become the broker's `fundingSeries` (below, "Funding history"); the manifest records the file's sha256 and the rows used. Either strategy |
   | `instrumentSpec` | none | Path of the fetched `instrument.json` ([data.md](data.md)) for an instrument the venue config does not list, such as ETH-PERPETUAL (inverse contracts only). The spec is loaded into the normalised config, so its contents are in the config hash and the trial record. A config without it is unchanged ([backtest-portfolio.md](backtest-portfolio.md)) |
   | `startingEquity` | 1 | With `instrumentSpec` only: the deposit in the spec's settlement currency (ETH for ETH-PERPETUAL). Such a config has no `startingEquityBTC`, and `sizingMode: "legacy"` is refused unless it settles in BTC |
   | `datedFutures` | none | `{root}`: replay the continuous series of Deribit dated BTC futures, read from the folder the fetcher wrote (default `data/deribit`), instead of `data`. Zones strategy only, no funding. A config without it is unchanged ([dated-futures.md](dated-futures.md), "Running it") |
   | `cmeFutures` | none | `{dataset, root, feePerSideUsd}`: replay one CME futures root (ES, NQ, GC) from the converted dataset, instead of `data`, with the fee in USD per contract per side; needs `startingEquity` (USD) and `broker.slippageTicks`. Zones strategy only, no funding ([futures-run.md](futures-run.md)) |
   | `carry` | the defaults in [benchmark-carry.md](benchmark-carry.md) | `strategy: "carry"` runs the funding-carry benchmark. This block overrides its parameters; the normalised config records every one, so the hash covers them. `carry` needs `fundingHistory` (its signal), refuses the zone-only keys above and a `tsmom` block; a `carry` block is refused on `zones` and `tsmom` |
   | `timeStopBars` | none (off) | Variant V08a ([exit-engineering.md](exit-engineering.md)): close a position still open this many closed LTF bars after its fill, with a reduce_only market order. An integer; 0 is the same as leaving it out and is not written into the normalised config, so the config hash is unchanged. `trailMode: "structure"` is the same variant's structure trail. Both are refused with `exitRules: "legacy"` and under `tsmom` |
   | `partialTarget` | none (off) | Variant V08b ([exit-engineering.md](exit-engineering.md), "Part 2"): `{"atR": <R>, "fraction": <0 to 1>, "breakeven": <true or false>}` takes `fraction` of the position off with a reduce_only limit at `atR` x risk, then cuts the stop to the rest (and moves it to the entry when `breakeven` is true). `null` is the same as leaving it out and is not written into the normalised config, so the config hash is unchanged. Refused with `exitRules: "legacy"`, with `atR` at or above the plan's target, and under `tsmom` and `carry` |
   | `zoneTradeMode` | `reversal` | `break_retest` trades the continuation on the retest of a fresh zone that broke, instead of the reversal at it, variant V03 ([variant-zone-break.md](variant-zone-break.md)). Written to the normalised config, the engine parameters and their hashes only when `break_retest`, so `reversal` or absent hashes as before. Refused with `tsmom` and `carry`, and in break mode with `exitRules: legacy`, an exit plan with no R target, `entryMode: confirmation` or `sizingMode: legacy`. Each break bracket's record in `decisions.json` carries `breakRetest` (the broken zone and the break) |
   | `slowTrendGate` | off | `on` blocks a zone trade against the slow trend (the benchmark's direction on closed daily bars), variant V02 ([variant-slow-trend.md](variant-slow-trend.md)). Written to the normalised config, the engine parameters and their hashes only when `on`, so `off` or absent hashes as before. Refused with a preset that has no daily bar (`hourly`) and with `tsmom`. With it on, `decisions.json` also holds one record per blocked bracket (`uid: null`, `blockedUid`) |
   | `fundingFilter` | off | `on` keeps a new zone long out of the queue when the funding of the last 8 hours is in the top decile of the trailing year, variant V04 ([variant-funding-decile.md](variant-funding-decile.md)). Written to the normalised config, the engine parameters and their hashes only when `on`, so `off` or absent hashes as before. Needs `fundingHistory` (the rows from a year before `from` are read through the holdout guard and given to the engine; the manifest records `filter_rows` and `filter_from`). Refused with `tsmom`, `carry` and `zoneTradeMode: "break_retest"`. With it on, `decisions.json` also holds one record per blocked bracket (`uid: null`, `blockedUid`) |
   | `minRiskCostMultiple` | none (off) | Variant V13 ([variant-min-risk-cost.md](variant-min-risk-cost.md)): skip a zone trade whose planned risk is under N round-trip costs. A number above 0; `null` is the same as leaving it out and is not written into the normalised config, so the config hash is unchanged. When on, the run command passes N and the fees and slippage the simulated broker will charge to the engine. Refused under `tsmom` and `carry` |
   | `metaLabel` | off | `on` skips a zone trade whose meta-label chance of a win, from a fixed logistic model on the zone features of the run's own zone trades closed before the decision, is under the break-even win rate, variant V07 ([variant-meta-label.md](variant-meta-label.md)). Below 70 wins or 70 losses every trade is taken. Written to the normalised config, the engine parameters and their hashes only when `on`, so `off` or absent hashes as before. Refused with `tsmom`, `carry` and `zoneTradeMode: "break_retest"`. Backtest only: the live engine refuses it. With it on, `decisions.json` also holds one record per blocked bracket (`uid: null`, `blockedUid`) |

   Unknown keys are refused, so a typo cannot silently fall back to a default.

3. Run it:

   ```bash
   npm run backtest -- --config my-config.json            # writes runs/<UTC time>-<config hash>/
   npm run backtest -- --config my-config.json --run-id try-1 --out runs --quiet
   ```

   Every run is a trial in the trial ledger (`docs/eval-trials.md`): the command refuses to start without a `family`
   in the config, on a ledger that does not verify, or on a dirty working tree (`--allow-dirty` overrides that and is
   recorded), and it writes the trial's `started` record before any data is read. `--writer <name>` names the ledger
   file (default: the branch name); `--no-report` skips the metrics summary the ledger keeps. A record never holds a
   local absolute path: the config's data paths are stored relative, and the command refuses a label that holds one
   (`docs/eval-trials.md`, "Local paths").

   Several instruments or timeframe sets in one command, with one pooled result: `npm run backtest:portfolio`
   ([backtest-portfolio.md](backtest-portfolio.md)).

## Default fees and their source

The simulated broker's default fees are maker 0.00015 (0.015% of the traded value) and taker 0.00035 (0.035%)
(`DEFAULT_MAKER_FEE` and `DEFAULT_TAKER_FEE` in `src/backtest/simbroker.js`). A full instrument spec takes its own
rates from `instrument.json` (`docs/data.md`).

Checked on 2026-12-04 against Deribit's public API, `public/get_instrument` for `BTC-PERPETUAL` and
`ETH-PERPETUAL` (`https://www.deribit.com/api/v2/public/get_instrument?instrument_name=<name>`, documented at
`https://docs.deribit.com/api-reference/market-data/public-get_instrument`): both instruments returned
`maker_commission` 0.00015 and `taker_commission` 0.00035. The defaults match.

What this check does not show:

- Deribit's human-readable fee schedule (`https://www.deribit.com/kb/fees`, and the support article on fees)
  could not be read on that date: the first returned a page with no rates in it to a plain fetch (it appears to
  draw them in the browser), and the second answered with a bot challenge. The rates above are therefore the API's,
  not a quote from the schedule page. The API's documentation does not say whether the fields are the base rate before any
  account tier or volume discount; it describes them only as "Maker commission for instrument" and "Taker
  commission for instrument".
- The API gives today's values and does not version them (`docs/data.md`), so a backtest of an older period
  assumes today's rates. The default fees carry no maker rebate and no volume discount.

If Deribit's rates change, a change to the defaults alters every later result and is its own change.

## Output (`runs/<run id>/`, git-ignored)

| File | Contents |
|---|---|
| `ledger.json` | The broker ledger: every deposit, fill, fee and funding payment, oldest first (`docs/backtest-simbroker.md`, "Account") |
| `requests.json` | Every order call the engine made (`placeOrder`, `cancelByLabel`, `editStopOrder`, `closeOpenPosition`) with its arguments and the simulated time; on a dated or CME futures run also `offset`, the offset between the engine's prices and the broker's that the call was converted with (issue #469) |
| `rejections.json` | Every `placeOrder` the simulated broker refused (issue #299): `time` (simulated, ms), `uid`, `label`, `order_type` and the broker's `reason`. `[]` when none. Its sha256 is `rejections_sha256` in the manifest. Runs from before it have no file, and the report then keeps the wording "a broker rejection is not recorded" |
| `decisions.json` | One record each time the engine added a bracket to its queue: uid, time, direction, zone type, timeframe role and value, odds-enhancer breakdown and score, curve and trend keys, reward-to-risk (`docs/backtest-metrics.md`). Reporting only: it changes no decision |
| `manifest.json` | The trial id, the normalised config and its sha256, the data manifest's sha256 and the sha256 of every CSV file loaded, the git commit and `dirty` flag (the same git state as the trial's `started` record, so `eval/trials/` is excluded), the ledger's sha256, a summary (bars replayed, order requests, fills, repeat closes accepted as already pending, refused orders by reason (below), account) and timings |
| `error.json` | Only when the run failed: the trial id, the error, the simulated time reached and the bars replayed. A run that fails during the replay writes no ledger and no manifest, and gets a `failed` record in the trial ledger. If the ledger cannot be written after the results were (a lock or disk error), `ledger.json` and `manifest.json` sit beside `error.json`, and the trial stays `started` (abandoned) or, when the `failed` write works, `failed` |

**Refused orders** (issue #495). `summary.refusals` counts what the broker refused, and the trial's `finished` record
carries the same object:

| Field | Meaning |
|---|---|
| `total` | Every refused `placeOrder` (the rows of `rejections.json`) |
| `by_reason` | The same, as `off_grid` (a price that is not a multiple of the instrument's tick), `size` (an amount that is not a multiple of the contract size) or `other` |
| `entry_by_reason` | The entry orders among them (the label ends in `entry`), by the same reasons |
| `off_grid_stop_edits` | `editStopOrder` requests whose stop price is off the tick grid. The broker refuses those by answering false, not with an error, so they are not in `rejections.json` |

A BTC run only counts them. A CME futures run fails on any off-grid refusal ([futures-run.md](futures-run.md), "Tick
grid"). A manifest or record written before issue #495 has no `refusals`.

Run ids are never reused. The id is checked and its folder created before any data is read; an id that is `.`,
`..`, starts with a dot or holds anything but letters, digits, `.`, `_` and `-` is refused, and so is an id whose
folder already exists, so an earlier run's outputs are never overwritten.

The config hash and the ledger hash are the sha256 of their JSON text. **The same config and the same data give
the same ledger hash**: the connector, the aggregator, the broker and the engine read no wall clock for any
decision and use no randomness. Two runs of one config are compared in
`__tests__/backtest.run-command.unit.test.js`. The timings and `created_at` are wall-clock values and are not part
of any hash.

## Strategies

The run loop drives an object with `init()` and `drain()` through the connector and the broker; nothing in the loop
knows which strategy it is. `strategy` in the config picks the object:

- `zones` builds the real `TradingLogic`, as below.
- `tsmom` builds `TsmomStrategy` (`src/strategies/tsmom.js`). Its `init()` reads the closed daily bars it needs and
  subscribes to the daily bar; its decisions happen in the awaited bar callback, so `drain()` has nothing left to wait
  for. It uses the same event order, the same broker, the same order eligibility (an order placed at a daily close
  fills on the next 1-minute bar at the earliest) and the same lookahead guard. It has no timeframe roles, so
  `runBacktest` is called without `timeframes`. Its warm-up is its own: `historyDays + 1` days before `from`, moved back
  to the 08:00 UTC boundary.
- `carry` builds `CarryStrategy` (`src/strategies/carry.js`, [benchmark-carry.md](benchmark-carry.md)) the same way:
  one daily decision in the bar callback, no timeframe roles. It reads no price history, so its warm-up is one daily
  bar. Its signal is the hourly funding rows from `fundingHistory`, loaded from `lookbackDays` before `from` with
  `loadFundingRows` (`src/backtest/fundinghistory.js`) through the holdout guard; it reads only the rows whose hour has
  ended at the decision time.

## Event order

The engine is built with `new TradingLogic(connector, false, {clock: connector.clock, backtest: true,
params: ...})` (`backtest: true` is what lets `contextRules: 'legacy'`, `zoneDetection: 'legacy'`,
`sizingMode: 'legacy'`, `marketSetup: 'legacy'`, `exitRules: 'legacy'`, `freshnessRules: 'legacy'` and
`scoringRules: 'legacy'` run; a live engine refuses all seven). The runner fills in the
engine's `instrument` (the connector's) and `timeframePreset` (the run's timeframes) parameters, so a backtest and
a live run read the same ones. Going back to the pre-T18 sizing in a live run means reverting the T18 PR. To
compare the two sizings,
set `"sizingMode": "legacy"` in the run config (the table below), or pass `params` to `runBacktest`:

```js
const result = await runBacktest({connector, timeframes, params: {sizingMode: 'legacy'}});
```

`__tests__/backtest.runner.unit.test.js` ("A/B: sizingMode legacy runs in a backtest and gives the pre-T18 size of
10") runs the legacy sizing on the end-to-end scenario. The engine sizes from the connector's `getInstrumentSpec`, so
the broker's tick size, contract size, taker fee and slippage are the ones in the risk. Its timeframe roles come from
the `timeframePreset` parameter, and `init()` runs at the simulated time `from`. Updates for any order placed during `init()` are delivered and the
engine drained. Then, for each 1-minute bar t in `[from, to)`:

| Step | What happens | Clock | Price the engine reads |
|---|---|---|---|
| gap | If bars are missing before t, higher bars that closed during the gap fire (highest timeframe first), then `drain()` | start of t | close before the gap |
| (a) | The broker processes bar t: orders that were resting before t can fill | start of t | close of t-1 |
| (b) | Order updates, fills included, are delivered to the engine; `await engine.drain()` | start of t | close of t-1 |
| (c) | The price becomes bar t's close; the clock moves to the end of bar t | end of t | close of t |
| (d) | Bar callbacks fire for every timeframe whose bar closed at the end of t, highest timeframe first; `await engine.drain()` | end of t | close of t |
| (e) | Updates for orders the engine placed in (d) (their `open` acknowledgement) are delivered; `await engine.drain()` | end of t | close of t |

An order placed during bar t is eligible from bar t+1. The broker enforces it; a test at this level places a
marketable limit in a bar callback and checks that it fills on the next bar. The one exception is the broker's
same-bar check of protective legs placed for an entry that filled on t (`docs/backtest-simbroker.md`, "Same-bar
entry and stop"): those legs are placed in (b), and the broker checks them against bar t, which is pessimistic.

Bar callbacks receive the closed bar in the live subscription shape `{tick, open, high, low, close, volume}`. The
live Deribit channel also sends updates of the forming bar; the replay sends only closed bars, so the engine's
"update the forming bar" path never runs in a backtest. On every LTF bar the engine places queued orders and
polls open orders, as it does live.

## Lookahead guarantees and how they are tested

| Guarantee | Enforced by | Test (`__tests__/backtest.runner.unit.test.js` unless noted) |
|---|---|---|
| `getBars` returns only bars closed at the simulated time | the aggregator reads with `now` = the clock | "getBars returns only bars closed at the simulated time" |
| A request past the simulated time fails, and the run stops | the aggregator's `LookaheadError`, re-thrown and kept in `connector.fatalError`; the runner stops on it after every drain, even when the engine catches it | "a read past the simulated time ...", "the run stops on a lookahead error even when the engine catches it" |
| The price is never a later close | the connector's own price, moved only in step (c); position P&L and account total use it, not the broker's mark | "price and account read-outs never use a later close" |
| No bar or price after the simulated time reaches the engine in a whole run | every bar and price handed to the engine is recorded (`trace: true`) and checked | "no bar or price from after the simulated time ever reaches the engine" |
| Future data cannot change the past | the scenario is run twice, the second time with 40 wild extra bars appended (a crash through the stop, then a spike); the ledger, the order requests and the trace of the shorter run are an exact prefix of the longer run's | "appending future bars changes nothing up to the end of the shorter data" |
| Future data, in any form, cannot change the past of the real run command | `__tests__/eval.lookahead.unit.test.js` (E06b): every strategy and `fundingHistory`, with bars and funding shifted, reflected, nudged or cut from a time T on; the ledger, order requests, decisions, trades and daily equity before T must match the run that never saw T. Leaky stand-ins prove it can fail. What it does not cover is in [eval-code.md](eval-code.md) | `npm run eval:lookahead` |
| Event order within a bar | the runner | "event order within a bar", "at a timeframe boundary every closed timeframe fires, highest first", "a gap fires the bars that closed during it" |
| Next-bar order eligibility | the broker | "an order placed during bar t fills on bar t+1 at the earliest" |
| Determinism | no wall clock, no randomness | "two runs on the same data give the same ledger hash"; `backtest.run-command.unit.test.js` "the same config and data give the same ledger hash" |

The end-to-end test runs the real `TradingLogic` on a hand-built scenario
(`__tests__/fixtures/backtest-scenario.js`, HTF 15 / ITF 5 / LTF 1 minutes): a demand zone with bodies 100 to 101
leads to a queued buy (entry 101, stop 100, target 107), the entry fills, the engine places the reduce-only stop
and target, the target fills, and the ledger is asserted to the last BTC.

## Holdout

Every data load goes through the holdout guard (`docs/eval-holdout.md`) with purpose `research` before any file
is opened: the whole loaded range, warm-up included, must end at or before the holdout start. A config that
reaches into the holdout fails with the guard's `HoldoutError` (`HOLDOUT_LOCKED`). A store passed in memory is
checked the same way. `HistoricalDataConnector` passes a go/no-go purpose and approval id through to the guard
only when it loads from disk; no command here does that.

## Funding history

`fundingHistory` points at the `funding.csv` that `npm run fetch:deribit` writes. Each row is one hour of Deribit's
`public/get_funding_rate_history`. `interest_1h` is the funding that accrued over the hour ending at `time_ms`, and
`interest_8h` is close to the sum of the last eight `interest_1h` values: on the BTC-PERPETUAL file fetched on
2026-12-03 (57,755 rows from 2019-04-30) the median absolute difference is about 0.0000001, against a median
`interest_8h` of about 0.00003. Deribit's API reference only names the fields, so this reading is checked against the
data, not documented by Deribit. `src/backtest/fundinghistory.js` therefore turns each row into
`{time_ms: time_ms - 1 hour, rate: 8 x interest_1h}`, and the broker, which charges `rate_8h x bar_ms / 8 h` per
1-minute bar, charges exactly `interest_1h` of the position over that hour. Only rows whose hour lies inside the replay
range are used, and the range goes through the holdout guard first. Before the first row (BTC-PERPETUAL funding starts
on 2019-04-30) the constant `fundingRate8h` applies (default 0), and a gap in the rows keeps the last rate.

## Warm-up

`init()` loads each timeframe's history ending at the replay start. The windows come from the preset
(`historyDaysFor` in `src/engine/market.js`, which `TradingLogic.getAPIBars` reads; a custom set uses `historyMinutes`
in `src/engine/params.js`):

| Role | Window | Daily preset (`1D` / 60 / 15) | Hourly preset (60 / 15 / 5) |
|---|---|---|---|
| HTF | 3 x 31 = 93 days | 93 daily bars | 2,232 hourly bars |
| ITF | 31 days | 744 hourly bars | 2,976 15-minute bars |
| LTF | 3 days | 288 15-minute bars | 864 5-minute bars |

So the 1-minute data must start 93 days before `from`, moved back to the start of that HTF bar (for the daily
preset, the 08:00 UTC boundary before it). The command computes this (`warmupStart` in `src/backtest/runner.js`),
loads from there, and refuses to run with a `WarmupError` when the data starts later. The connector also refuses
any `getBars` call that starts before the first stored bar, so a change in the engine's windows fails loudly
rather than giving the engine a short history. `warmupStart` reads the same `historyDaysFor` the engine reads, so
there is one definition (`ENGINE_WARMUP_DAYS` is the custom-set default); a test checks it against the windows the
engine actually requests.

Bars before `from` only build the history. They are never replayed, and no order can fill on them.

Daily bars use Deribit's boundary: a day opens at 08:00 UTC. The offset is set in the venue config
(`VENUES.deribit.barOffsetsMinutes`, `{1440: 480}`), so the replay's daily bar covers the same 24 hours as the
daily candle the live bot receives. Hourly and smaller bars are epoch-aligned, as on Deribit.

## Known limits

- **Funding is not modelled by default.** Without `fundingHistory` (or a constant `fundingRate8h`) a run reports
  `funding_modelled: false` in its account summary. Deribit funding is usually positive, so a run without it flatters
  long positions (`docs/backtest-simbroker.md`).
- **Large ledgers.** The broker books a funding row on every 1-minute bar a position is held. The tsmom benchmark
  over 2019-05-01 to 2025-12-01 with `fundingHistory` wrote a 671 MB `ledger.json` of about 2.9 million funding rows
  (measured on 2026-12-03, not reproduced by CI), longer than the longest string V8 can build. The command, the run
  loop and the report therefore write, hash and read the ledger one element at a time
  (`src/backtest/jsonarray.js`), giving exactly the bytes and hash `JSON.stringify` would. Give Node more heap for
  such a run (`node --max-old-space-size=12000 scripts/backtest/run.js ...`). The baselines command
  ([backtest-baselines.md](backtest-baselines.md)) reads and hashes the ledger the same way, and a run with no R trades
  gets buy-and-hold on the risk-based metrics instead of a refusal. It keeps the ledger's rows in memory with the
  funding rows cut to six fields, so it needs the same heap; the full multi-year ledger was not measured with it.
- **Fill timing at the bar open.** Fills in (a) are delivered while the engine's price is still the previous close.
  Live, the engine sees the fill a few milliseconds after it happens, at about the fill price.
- **No forming-bar updates.** Live, bar callbacks fire on every update of the forming bar; the replay fires once per
  closed bar. Assessments and trades are made on new bars only, so this changes when queued orders are placed and
  open orders polled: at most once per LTF bar here, more often live.
- **Market closes wait for the next bar.** `closeOpenPosition` sends a reduce-only market order that fills at the
  next bar's open (SimBroker's rule). Live it fills within milliseconds. Until it fills, the engine still reads the
  position as open, and while a position is unprotected it asks to close again on every order update, including the
  close's own acknowledgement. The connector therefore accepts a repeat close before the next bar without sending
  a new order (`requests.json` records it with `"already pending"`). Without this, one bar loops until the broker's
  delivery limit stops the run, as the first real-data smoke run did.
- **One instrument.** Under `marketSetup: 'spec'` the engine reads and trades the one `instrument`, as live. Under
  `legacy` it sends orders to the most liquid listed instrument; the connector lists only the replayed one, so orders
  go to it either way. Every SimBroker bias applies (`docs/backtest-simbroker.md`, "Known biases").
- **The engine's own decisions** are written out only when a bracket is queued (`decisions.json`): the zone, curve,
  trend and odds-enhancer facts of brackets that were queued. Zones and brackets the engine rejected are not recorded.
  The trade log and metrics are built from the run folder by `npm run backtest:report` (`docs/backtest-metrics.md`).
- **Speed.** Measured on 2026-12-03 on one machine, not reproduced by CI, with the two-week daily-preset run
  above (BTC-PERPETUAL, 2025-09-01 to 2025-09-15, 20,160 bars). On master 0eeb248, before #123, the replay took
  213.91 s (94 bars per second, from the run manifest's `timing`). Most of the time went to
  `StrategyEngine.getBarsMapped`, which copied and sorted the whole bar map for every zone's touch count on every
  bar (82.0% of a profile of the same run on 97308fb). Since #123 the bar map of each timeframe is a `BarSeries`
  (`src/engine/barseries.js`): range reads are binary searches and touch counts are extended bar by bar. At
  commit 643271b the same run takes 2.67 s (7,539 bars per second) and writes the same ledger and requests, byte
  for byte. `npm run bench:replay` replays a seeded synthetic data set (the one the replay-equivalence test pins)
  and prints bars per second, to compare later changes on one machine. Until #134 the speed still fell as a run
  went on, because each bar map kept every bar from its oldest zone onward.
- **Bounded bar maps (#134).** Measured on 2026-12-03 on one shared 8-core machine, not reproduced by CI. Master
  c07ffec against this change at bd78c06 (master c07ffec merged in), daily preset, every rule at its default,
  `npm run backtest` with `scripts/backtest/growth-probe.js` preloaded. The probe prints, every
  `GROWTH_PROBE_EVERY` replayed bars (default 10,080, one week of 1-minute bars), that interval's bars per second,
  the heap, the bars held and the zones held per timeframe. The table below shows selected rows of a run with
  `GROWTH_PROBE_EVERY=43200` (30 days of 1-minute bars), run from the repo root on each checkout:
  `GROWTH_PROBE_EVERY=43200 NODE_OPTIONS="--require ./scripts/backtest/growth-probe.js" npm run backtest -- --config <config> --quiet`,
  with a config of `"timeframes": "daily"`, `"from": "2024-11-01"`, `"to": "2025-11-01"` and the defaults (on
  master, pass the probe's path from this branch). One year, 2024-11-01 to 2025-11-01 (525,600 bars). The 1-minute
  load average was 6.3 at the start and 5.1 at the end of the master run, and 5.1 and 5.7 for this change:

  | 30 days ending | Master bars/s | Master bars held HTF / ITF / LTF | This change bars/s | This change bars held | Zones HTF / ITF / LTF (both) |
  |---|---|---|---|---|---|
  | 2024-11-30 | 33,398 | 119 / 1,234 / 2,506 | 39,501 | 92 / 744 / 288 | 7 / 34 / 37 |
  | 2025-01-29 | 7,006 | 179 / 2,674 / 8,266 | 33,649 | 92 / 744 / 288 | 9 / 36 / 49 |
  | 2025-03-30 | 2,327 | 239 / 4,114 / 14,026 | 11,343 | 92 / 744 / 288 | 12 / 45 / 62 |
  | 2025-06-28 | 1,042 | 329 / 6,274 / 22,666 | 23,019 | 92 / 744 / 288 | 10 / 43 / 47 |
  | 2025-10-26 | 2,820 | 449 / 9,154 / 34,186 | 26,353 | 92 / 744 / 288 | 10 / 39 / 48 |

  The whole year took 178.1 s on master (2,951 bars per second) and 22.4 s with this change (23,435), the run
  manifests' replay timing, with the same ledger, order calls and decisions (the run manifests' hashes: ledger sha256
  `e139ea8b...`, requests `5f0bdd08...`, decisions `55f8ae1d...`). Peak RSS was 270 MB and 241 MB: memory was never
  the limit. The bars held stay at the size `init` loaded (the daily preset's 93-day, 31-day and 3-day windows gave 92
  or 93, 744 and 288 closed bars, by window). The six-week replay of the issue (2025-08-03 08:00 UTC to 2025-09-15)
  gives the same ledger on both (sha256 `89d71837...`); on master it no longer slows much over six weeks, because far
  fewer zones stay valid than when the issue was written (25 LTF zones after six weeks, against 428 then). The full
  history before the holdout, 2019-01-01 to 2025-12-01 (3,637,440 bars), replays in 426 s at 504a65e (8,537 bars per
  second; peak RSS 944 MB). The engine changes since then are 20ec019 (one helper per reader in the retention rule),
  b307e55 (merges master's V08a exits and keeps the bars they read), d1f1d9d (merges #179's limit-entry rule), 3650b3c
  (the trend retention's sentinel) and bd78c06 (merges #193's zone-pair queue); that run was not repeated on them.
  Under the zone-break variant V03 (`"zoneTradeMode": "break_retest"`), the same one-year window on master f575d46
  and on this change at 0053738 gives the same ledger, order calls and decisions (ledger sha256 `1825ee70...`, 214
  fills; 46.4 s and 37.3 s of replay): under V03 the LTF keeps each held zone's bars from the start of counting, so
  it gains less. What still grows is
  the number of valid zones (LTF 116 after six months, 333 after six and a half years), because zones never expire,
  and the work per bar over them (classifying each zone, checking each for invalidation, the zone registry): the
  monthly speed fell from about 24,000 to about 6,300 bars per second over that run. A multi-year replay is
  feasible; a zone expiry rule would still be a spec decision, not needed for speed.
- **Engine defects show up in results.** The smoke run hit a defect where a finished bracket is re-placed and its
  fill is never protected (issue #121, fixed: a finished uid is no longer queued again), and the zone-type defect
  that T19 fixed (issue #64: the type followed the price, so a broken zone flipped). A backtest of today's engine
  measures the defects still open: see the pinned-defect list in [testing.md](testing.md).
