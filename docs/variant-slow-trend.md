# Slow-trend gate on zone trades (variant V02, `slowTrendGate`)

The question this variant asks ([plan](plans/strategy-alignment-plan.md), section 8, V02): is the zone edge, if there
is one, only the trend? The gate lets a zone trade through only when it does not fight a slow trend. The same run
with and without the gate, read beside the time-series momentum benchmark ([benchmark-tsmom.md](benchmark-tsmom.md)),
shows whether zones add anything to plain trend following.

It is a variant, not a rule of the written strategy: the spec has no slow trend, and `eval/rules.json` does not list
it. **Off by default.** A config or a parameters object without `slowTrendGate`, or with `"off"`, behaves exactly as
before the gate existed: the same normalised config, config hash and parameter hash (pinned in
`__tests__/backtest.slowtrend-config.unit.test.js`), and the same ledger, requests and decisions (the pinned replay
tests are unchanged).

## The rule

At each LTF decision, for every bracket that passed every rule of the strategy (the decision table, the
reward-to-risk minimum and the odds-enhancer minimum), just before it would be added to the queue:

1. **Slow trend.** Take the daily bars that have closed at the decision time. Deribit's daily bar opens and closes at
   08:00 UTC; the bar still forming is never read, nor anything later. Let t be the open time of the last closed
   daily bar. For each lookback L in 28, 56 and 84 calendar days, take the sign of `close(t) / close(t - L days) - 1`
   (+1, -1 or 0). The blend is the equal-weight mean of the three signs; the direction is the sign of the blend: up,
   down or flat. This is exactly the benchmark's direction (`src/strategies/tsmom.js`, `signal`), and a test checks
   that the two agree on the same closes.
2. **Gate.** A buy is blocked when the direction is down; a sell is blocked when it is up. A flat or unknown
   direction blocks nothing: the gate removes only trades that fight the trend, it does not require agreement.
3. **Too little history or a gap.** If a needed close is missing (fewer than 85 closed daily bars, or a missing day),
   the direction is unknown and the bracket passes.
4. **When it acts.** Only when a bracket would be queued. It does not remove a bracket already waiting in the queue
   (one queued before the trend turned can still be placed), does not cancel an order already resting, and does not
   close a position already open. It can only stop a bracket from being queued: it never places, widens or keeps one.
5. **Record.** In a backtest, a blocked bracket gets one record in `decisions.json` the first time it is blocked:
   `uid: null` (so the trade log never joins it to an order), `blockedUid` (the bracket's uid), `blocked:
   "Against the slow trend"`, the usual facts (zone, timeframe, curve, trend, reward-to-risk, odds enhancers) and
   `slowTrend` (`direction`, `blend`, `signs`, `barTime`, `reason`). With the gate on, every queued bracket's record
   also carries `blocked: null` and `slowTrend`. In `StrategyEngine.evaluate` a blocked intent has
   `accepted: false`, `reason: "Against the slow trend"` and `slowTrend`.

Both decision paths apply it the same way: `TradingLogic.determineTrades` (live and backtest) through
`TradingLogic.entryFilter`, and `StrategyEngine.decideTrades` through `StrategyEngine.entryFilter`. Both call the one
pure module `src/engine/slowtrend.js`. `entryFilter` is the place for a further entry filter: one function that
returns null when no filter is on, or the reason a bracket may not be queued.

## Parameters

| Parameter | Value | Source |
|---|---|---|
| `slowTrendGate` | absent or `"off"` (default), `"on"` | The switch. Not added to `DEFAULT_PARAMS`, so the parameter hash of every run without it is unchanged |
| Lookbacks | 28, 56 and 84 days, equal weight, fixed in code (`LOOKBACK_DAYS`) | The benchmark's pre-registered lookbacks and their sources ([benchmark-tsmom.md](benchmark-tsmom.md), "Parameters"): the plan's V05 rule names a 12-week return, and the equal-weight blend of several horizons follows Hurst, Ooi and Pedersen. Reusing them makes the gate the benchmark's direction, with no new parameter to tune. A test fails if they differ from `tsmom.DEFAULTS.lookbackDays` |
| Daily bar, calendar days | the timeframe role whose bar is one day (HTF in the `daily` preset) | Research default, untested. A day count is calendar days on the daily bar, whatever the preset. A timeframe set with no daily bar (the `hourly` preset) is refused when the gate is on, in the config, the `TradingLogic` constructor and `init`, and `StrategyEngine.evaluate` |
| Block against only | flat and unknown pass | Research default, untested. The question is whether zones add anything beyond not fighting the trend, so only fighting trades are removed. With three lookbacks the blend is zero only when a return is exactly zero, so "require agreement" would differ almost only on unknown days |
| Unknown passes | a missing close blocks nothing | Research default, untested. In the `daily` preset the engine loads 93 days of daily bars and keeps that window as it runs (`src/engine/market.js`, `HISTORY_DAYS_DEFAULT`), so after start-up 85 closed bars are normally there. No warm-up change was needed |
| Queue time only | no cancel of queued, resting or open brackets | Research default, untested; the task's brief asks for it |

Live: the gate is engine code and runs wherever the engine runs, so it is not refused outside a backtest. It can only
remove entries. Nothing turns it on unless a parameters object or config sets it.

## What it tests, and what it cannot

- **Tests:** whether the zone trades that do not fight the slow trend are better than all zone trades. If the removed
  trades were the losers, the gated run's expectancy rises; if the zone edge is only the trend, the gated run looks
  like a noisier, smaller version of the benchmark.
- **Cannot:** separate "zones add nothing" from "too few trades to tell". The zone strategy trades rarely, so a
  difference between the two runs is usually inside both intervals; the report states the smallest edge each count can
  detect. One bracket is open at a time, so a blocked trade can free the slot for a different one: the gated run is
  not the baseline minus some trades. The comparison counts trades that appear in only one run.
- The benchmark is judged on risk-based metrics (it has no stop, so no R). The zone runs are judged in R. The two are
  read side by side, not on one scale.

## Real-data runs (fixed before the first run)

Fixed on 2026-12-03, before any run of this variant. Exactly two configurations, run once each, at the same time:

1. **Gate off**, family `zone-baseline`: the as-is baseline (issue #61) is not merged, so there is no baseline config
   to reuse. It is pre-registered here as every rule switch at its spec value: no switch set, the `daily` preset, the
   engine defaults, no `broker` key. Master's other `zone-baseline` trials (`eval/trials/t21-odds-enhancers.jsonl`)
   are T21's A/B runs over 2025-03-01 to 2025-06-01 without funding; the `spec` ones have the same rule settings as
   this run, but a different range.
2. **Gate on**, family `v02-slow-trend`: the same config plus `"slowTrendGate": "on"`.

```json
{
  "family": "zone-baseline",
  "purpose": "V02 pair, gate off: every rule switch at its spec value, BTC-PERPETUAL, daily preset, default costs",
  "instrument": "BTC-PERPETUAL",
  "data": {"manifest": "data/deribit/BTC-PERPETUAL/1/manifest.json"},
  "fundingHistory": "data/deribit/BTC-PERPETUAL/funding.csv",
  "from": "2019-05-01",
  "to": "2025-12-01",
  "timeframes": "daily",
  "startingEquityBTC": 1
}
```

The gate-on config is the same with `"family": "v02-slow-trend"`, `"purpose": "V02 pair, gate on: ..."` and
`"slowTrendGate": "on"`. `family` and `purpose` are not in the config hash.

- **Instrument and data:** BTC-PERPETUAL, the 1-minute candles and the funding history fetched with
  `--to 2025-12-01` ([benchmark-tsmom.md](benchmark-tsmom.md), "Running it").
- **Costs:** the simulated broker's defaults (no `broker` key: taker 0.035%, 2 ticks of slippage), with funding from
  the fetched history, as in the benchmark's reference run.
- **Primary range: 2019-05-01 to 2025-12-01**, the benchmark's research range, so the two runs can be read beside its
  reference figures. The zone engine loads 93 days of history before `from`; the 1-minute data starts in 2018, so the
  warm-up fits. The range ends at the holdout boundary.
- **Cap and fallback.** A one-year zone run (2024-12-01 to 2025-12-01, daily preset, BTC) took 159 s on the host
  that runs these (measured 2026-12-03, not reproduced by CI). The cost per bar grows with the length of the run,
  because the engine's bar and base maps grow without bound (issue #134), so a multi-year run can take hours. Each run
  has a wall-clock cap of 6 hours. A run that passes it is stopped; it stays in the trial ledger as an abandoned trial
  and is named in the pull request. The pull request then reports the fallback range, **2024-12-01 to 2025-12-01**,
  for both configurations (the same two configs with only `from` changed), and a follow-up issue for the primary range
  is filed with "Depends on: #134".
- **Change before any run.** The first commit of this page (e8a2755) named the one-year range as the only range, on an
  extrapolation of issue #134's weekly speeds to about a day per multi-year run. The one-year measurement above
  replaced that estimate before any run of this variant, and the range was set back to the benchmark's.
- **What is reported for both, side by side,** from `npm run backtest:report` on each run folder: trade count,
  expectancy in R with its 95% weekly block-bootstrap interval, and the smallest detectable edge
  ([backtest-metrics.md](backtest-metrics.md)). Then: how many baseline trades the gate removed (baseline trades whose
  uid is a `blockedUid` in the gate-on run's `decisions.json`) and their mean R; how many trades appear only in the
  gate-on run and their mean R. The benchmark's reference figures are quoted for its range, 2019-05-01 to
  2025-12-01. If the fallback range is reported, they are not a like-for-like comparison for that year.

**What one year, or one market regime, cannot show.** A trend gate is judged by what it does when the trend changes:
it removes trades that fight a rising market and, separately, trades that fight a falling one. Over one year BTC may
have spent most of its time in one direction, so the gate mostly removes trades on one side and the test says little
about the other. A year has only a few turns of the 28 to 84-day blend, so the trades near a turn, where the gate is
most often wrong, are a handful. And one regime cannot tell "zones only work with the trend" from "this regime
favoured one side": a result over the fallback range is a description of that year, not evidence for or against the
variant in general.

## Results

Not run yet.

## Rolling back

`git revert` the pull request: it adds the module, the switch and tests; with the switch absent the engine and every
hash are master's. The trial records stay in `eval/trials/` ([eval-trials.md](eval-trials.md)); a revert does not
lower the trial count.
