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

The gate sits on the reversal path only (`determineTrades` and `decideTrades`). The break-and-retest trades of variant
V03 (`zoneTradeMode: "break_retest"`, `determineBreakTrades` and `decideBreakTrades`) do not pass through it. With the
spec exit rules, a bracket the gate passes goes to the queue's zone-pair rules (issue #193), unchanged.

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

Fixed on 2026-12-03, before any result of this variant existed. Exactly two configurations, run once each:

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
  "from": "2024-12-01",
  "to": "2025-12-01",
  "timeframes": "daily",
  "startingEquityBTC": 1
}
```

The gate-on config is the same with `"family": "v02-slow-trend"`, `"purpose": "V02 pair, gate on: ..."` and
`"slowTrendGate": "on"`. `family` and `purpose` are not in the config hash.

- **Instrument and data:** BTC-PERPETUAL, the 1-minute candles and the funding history fetched with
  `--to 2025-12-01` ([benchmark-tsmom.md](benchmark-tsmom.md), "Running it").
- **Costs:** the simulated broker's defaults (no `broker` key): maker 0.015% and taker 0.035% of notional
  (`DEFAULT_MAKER_FEE` and `DEFAULT_TAKER_FEE` in `src/backtest/simbroker.js`), 2 ticks of slippage on market and stop
  fills ([backtest-simbroker.md](backtest-simbroker.md)), with funding from the fetched history, as in the benchmark's
  reference run. The fee rates are the ones Deribit's public API (`public/get_instrument`) reports for BTC-PERPETUAL:
  `maker_commission` 0.00015 and `taker_commission` 0.00035, read on 2026-12-03 (also in the fetched
  `instrument.json`). The API gives today's rates, not the schedule in force from 2024-12 to 2025-12. Third-party
  reviews also quote an older Deribit schedule of 0% maker and 0.05% taker for BTC futures and perpetuals, undated.
  Deribit's legacy fee page that they cite could not be opened. So the fees here may be understated for part of the
  year. At 0% maker and 0.05% taker the fees would be 0.539R (gate off) and 0.288R (gate on) a trade instead of 0.410R
  and 0.255R, and the net means about -1.06R and -0.21R instead of -0.933R and -0.176R. This is a recomputation from the
  runs' own fills, not a re-run.
- **Range: 2024-12-01 to 2025-12-01**, the range of the merged breadth run (PR #157,
  [backtest-portfolio.md](backtest-portfolio.md)). It ends at the holdout boundary. The zone engine loads 93 days of
  history before `from`, which the data covers.
- **Why not the full range.** The plan first named the benchmark's range, 2019-05-01 to 2025-12-01. The first
  full-range attempts were stopped by a 2-hour limit of the tool that ran them, after replaying about 2.0 of the
  3.4 million 1-minute bars, with no result produced. A full run was projected at about 5 hours, because the zone
  engine's cost per bar grows with the length of the run (issue #134). The switch to one year was decided on run time
  alone, before any result of these configurations existed. The full range is issue #190 (V02b, "Depends on: #134").
  (An earlier commit of this page, e8a2755, also named the one-year range, on an estimate of the full run's time; it
  was then set to the full range, and is now back to one year for the reason above. No run had finished at any of
  these changes.)
- **Abandoned trials.** Three full-range trials were started and never finished. They stay in the ledger
  (`eval/trials/v02-slow-trend-gate.jsonl`) as abandoned and count as trials:
  - `tr_0438c42c4d1d5d23`, gate off: stopped by the 2-hour tool limit after about 2.0 million bars.
  - `tr_60e61a5ee86e62f8`, gate on: stopped by the same limit, at about the same point.
  - `tr_671f4d19581404a3`, gate off, a restart of the first: stopped by hand after 390,000 bars, when the result range
    changed to one year.
- **What is reported for both, side by side,** from `npm run backtest:report` on each run folder: trade count,
  expectancy in R with its 95% weekly block-bootstrap interval, and the smallest detectable edge
  ([backtest-metrics.md](backtest-metrics.md)); next to the net figure, the mean R before costs (gross P&L over the
  planned risk), the fees in mean R, and how many entries filled as taker (the first entry fill of each bracket in
  `ledger.json`). Then: how many baseline trades the gate removed (baseline trades whose uid is a `blockedUid` in the
  gate-on run's `decisions.json`) and their mean R; how many trades appear only in the gate-on run and their mean R;
  and, from the gate's own decision records, whether the slow trend changed sign during the year. The benchmark's
  reference figures are for 2019-05-01 to 2025-12-01 and are not a like-for-like comparison for this year.
- **Risk limits.** The engine's risk limits (PR #145, [risk-limits.md](risk-limits.md)) run in every backtest and the
  config cannot turn them off. A halt (for example the 15% drawdown limit) ends entries for the rest of the run, so a
  run's figures cover only the period up to its halt. Each run is made without `--quiet`, with its output kept in a log
  file, and for each configuration the results give: the halt (which limit, the date, the equity), the pauses, the
  first and last entry dates, the trades, wins, mean R before costs, fees in R, net R, and (gate on) how many brackets
  the gate blocked before the halt. If the two runs halt at different dates they cover different periods, and they are
  not compared as if they covered the same year: "the gated run halted later" and "the gated run was better per
  trade" are different claims. A halt in a test window fails a candidate under
  [go-no-go/preregistration.md](go-no-go/preregistration.md), section 1.

**What one year, or one market regime, cannot show.** A trend gate is judged by what it does when the trend changes:
it removes trades that fight a rising market and, separately, trades that fight a falling one. Over one year BTC may
have spent most of its time in one direction, so the gate mostly removes trades on one side and the test says little
about the other. A year has only a few turns of the 28 to 84-day blend, so the trades near a turn, where the gate is
most often wrong, are a handful. And one regime cannot tell "zones only work with the trend" from "this regime
favoured one side": this result is a description of that year, not evidence for or against the variant in general.

**Taker entries (issue #179).** More than half of the zone entries in the breadth run filled as taker: when price is
already inside the zone, the engine sends the queued entry as a stop-market order, and with tight stops the fees are a
large share of R ([backtest-portfolio.md](backtest-portfolio.md), "Where the losses come from"). The gate does not
change that behaviour. Issue #179 was fixed by PR #184 (merged into master as 426a942 on 2026-12-03, after these runs):
a queued limit entry is no longer sent once price is inside its zone. Both runs here were made on code without that
fix, so they carry the old behaviour: 24 of 35 (gate off) and 53 of 120 (gate on) entries filled as taker, and fees
were 0.410R and 0.255R a trade. A run on code with #184 could give different trades and fees; none was made here.

**A resting stop-market entry can end a run's trading (issue #192).** In the gate-on run a sell stop-market entry
placed on 2025-04-11 was never triggered as price rose. The missed-entry rule cancels an entry only when price runs
toward the target, so it was never cancelled, and no new bracket opened for the rest of the year. The gate did not
cause this (it let that short through, in a down trend). It is engine behaviour, reported in issue #192 and not
changed here. That entry came from the stop-market conversion that PR #184 (after these runs) keeps only under
`exitRules: 'legacy'`; under the spec rules on current master the case should not arise, which these runs do not
test.

## Results

Run on 2026-12-03 on the code at commit 6ea4b31 (this pull request, merged with master at 8b6344d). Measured once, not
reproduced by CI. **These trials predate two engine changes merged later:** PR #184 (issue #179, a queued limit entry
inside its zone is no longer sent, 426a942) and PR #207 (issue #193, one bracket per zone pair, 24e1f15). Their figures
are not comparable with runs made on code that has those changes, and none are mixed with them here. The runs took 90.5
s and 107.5 s (`wall_seconds` in their trial records). The two trials are in `eval/trials/v02-slow-trend-gate.jsonl`:

| | Gate off (`zone-baseline`) | Gate on (`v02-slow-trend`) |
|---|---|---|
| Trial | `tr_b2dcec065881cac3` | `tr_f49dca58d878a4ce` |
| Ledger sha256 | `54e92c384fd93c31efcaa0f74d48f315ab0e1701cb0277afdac9fa6d1735219d` | `3d273039d6b8a3202f80646e5e791012fafe28b0b4b195a6efe0f6395f0448ce` |
| How the run ended | **Halted by the drawdown limit** on 2025-01-21 (15.51% against 15%; equity 0.8472 BTC). No entry after that | No halt. **No entry after 2025-04-11**: a resting stop-market entry was never filled or cancelled (issue #192, below) |
| Period the trades cover | first entry 2024-12-22, last 2025-01-21 | first entry 2024-12-25, last 2025-04-11 |
| Pauses (risk limits) | daily loss 2, loss streak 3 | daily loss 3, loss streak 11 |
| Trades (long / short) | 35 (10 / 25) | 120 (18 / 102) |
| Wins | 4 | 30 |
| Mean R before costs | -0.527 | 0.081 |
| Fees, mean R | 0.410 | 0.255 |
| Expectancy, net mean R | -0.933 | -0.176 |
| 95% weekly block-bootstrap interval | -1.567 to -0.661 (5 weekly blocks: too few to rely on) | -0.531 to 0.129 (11 weekly blocks: too few to rely on) |
| Smallest detectable edge, R | 0.68 | 0.48 |
| Entries filled as taker | 24 of 35 | 53 of 120 |
| Equity at the end, BTC | 0.8472 | 0.9290 |

Funding was under 0.005R a trade in both. The gate blocked 3,194 brackets in the gate-on run: 1,040 of them before
its last entry on 2025-04-11 and 371 before the gate-off run's halt. Each bracket is counted once.

**The trades the gate removed.** 25 of the baseline's 35 trades were brackets that the gate-on run blocked. All were
shorts, with a mean of -0.761R. The gate-on run then took different trades: only 2 trades are in both runs, and 118
are in the gate-on run only, with a mean of -0.157R. One bracket is open at a time, so removing a trade frees the slot
for another. The gated run is not the baseline minus some trades.

**The same period.** Up to the baseline's halt (entries to 2025-01-21 11:10 UTC), the gate-on run made 18 trades, all
long, 5 wins: a mean of -0.045R net, 0.256R before costs, 0.295R in fees. Over the same weeks the baseline lost
-0.933R a trade. That is 18 trades against 35 in about four weeks. They are too few to tell a per-trade difference
from noise.

**The slow trend during the year**, from the gate's own decision records (the `slowTrend` of every queued or blocked
bracket, 150 daily bars with a record, none unknown): up from 2024-12-19 to 2025-02-01, down from 2025-02-02 to
2025-04-21, up from 2025-04-22 to 2025-09-23, down on 2025-09-24 and 25, up again to 2025-09-30. So it changed
sign four times. The gate-on run's trading period (to 2025-04-11) holds one up phase and most of one down phase.

**What this shows.** In this year, on these rules, both runs lose money net of costs, and both stop trading early.
The baseline is halted by drawdown after about a month; the gated run is stopped by an engine defect (issue #192)
after about four months. Over the baseline's month, the gate blocked 25 of its 35 trades: all of them shorts against
a rising slow trend, and those 25 lost a mean of -0.761R. That is all the pair shows. The full-run figures in the
table have no matched baseline: the gated run's 120 trades are mostly shorts (102) taken in the falling-trend phase
from February to April, a period in which the baseline was already halted and made no trade. So the table's per-trade
figures, net or before costs, are not a comparison of the gate with no gate. The only matched slice is the one above
("The same period"), and its 18 and 35 trades are too few to tell apart from noise.

**What it cannot show.** These results are exploratory, not a holdout test: the same year was already used by the
breadth run (PR #157) and, for 2025-03 to 2025-06, by T21's A/B runs with the same rule settings
(`eval/trials/v01c-portfolio-runner.jsonl`, `eval/trials/t21-odds-enhancers.jsonl`). The two runs cover different
periods: about one month against about four months. So "the gated run halted later" and "the gated run is better per
trade" are different claims, and neither is established. Neither interval rests on enough weekly blocks to rely on. The
smallest edge the gated run's count can detect is 0.48R, larger than the 0.08R it shows before costs. Under
[go-no-go/preregistration.md](go-no-go/preregistration.md), section 1, a halt in a test window fails a candidate. The
baseline is halted. The gated run is not halted, but its trades stop on 2025-04-11 (issue #192), so it does not cover
the year either. Nothing here says whether zones add anything to the time-series momentum benchmark: the benchmark's
reference run covers 2019-05-01 to 2025-12-01 and has no R. The full range is issue #190.

## Full research range (V02b, issue #190)

Fixed on 2026-12-03, before the gate-on run started. No code and no parameter changes: the two configurations of
"Real-data runs" above, with only the range changed to the benchmark's research range, 2019-05-01 to 2025-12-01,
ending at the holdout boundary. `purpose` names the range; it is not in the config hash.

- **Gate on**, family `v02-slow-trend`, run id `v02b-on`: one new run on this branch.
- **Gate off is not run again.** Its full-range config has the same config hash (`9077656d…`) and parameter hash
  (`383fcc92…`) as the reversal run of issue #187 and the both-off run of issue #188, computed with master's code at
  a0bd226. That trial is cited here instead of a third identical run: `tr_a19c7420c61d42a2` (issue #187), on master
  6da8ac0 plus a documentation commit. The code between 6da8ac0 and a0bd226 is this variant (off by default, its
  hashes pinned by tests) and issue #168's clock-jump check, which a backtest feeds the simulated clock. The two
  commits differ, so the pairing rests on that reading of the diff, and the results say so.
- **Engine.** Both sides run with PR #184 (issue #179), PR #207 (issue #193) and PR #177 (issue #134). The one-year
  results above were made before #184 and #207, so the two ranges differ in engine too and are not one table.
- **Run time.** Measured on 2026-12-03 on one machine for the #187 reversal config: about 8 minutes for the full
  range on master after #177. The 2-hour tool limit no longer applies to a run of that length.
- **Reported:** the list in "Real-data runs" above, for the full range, beside the one-year result and the
  benchmark's reference run, and whether the full range changes what the one-year result suggests.

**How the run was made.** The gate-on config, `$CFG/v02b-on.json`, exactly as run:

```json
{
  "family": "v02-slow-trend",
  "purpose": "V02b pair, gate on: every rule switch at its spec value plus the slow-trend gate, BTC-PERPETUAL, daily preset, default costs; full research range 2019-05-01 to 2025-12-01 (issue #190)",
  "instrument": "BTC-PERPETUAL",
  "data": {"manifest": "data/deribit/BTC-PERPETUAL/1/manifest.json"},
  "fundingHistory": "data/deribit/BTC-PERPETUAL/funding.csv",
  "from": "2019-05-01",
  "to": "2025-12-01",
  "timeframes": "daily",
  "startingEquityBTC": 1,
  "slowTrendGate": "on"
}
```

Its config hash is `9511504d4e3cb42975864d4e64a786603ede54e76435850096c463b4628181c1` (`family` and `purpose` are
not in it); a rerun writes it as `config_hash` in the trial's `started` record. The gate-off side is the reversal
config of [variant-zone-break.md](variant-zone-break.md), "Full research range (V03b, issue #187)" (the JSON in that
page's "Real-data runs" with the same `from` and `to`), config hash
`9077656dde795d43cf890c12c403986145402a154349aa107597cdad82d12856`; its trial `tr_a19c7420c61d42a2` ran on commit
45d7464 (master 6da8ac0 plus that page's documentation commit), and that page gives its command.

The config file and the log live in a folder outside the repo (`$CFG`), because the run command refuses a working
tree with changes or untracked files that are not git-ignored (the trial ledger aside) unless `--allow-dirty` is
given, which this run did not use. From the repo root, with the data fetched under `data/`
([benchmark-tsmom.md](benchmark-tsmom.md), "Running it"):

```bash
node --max-old-space-size=12000 scripts/backtest/run.js --config "$CFG/v02b-on.json" --run-id v02b-on \
  > "$CFG/v02b-on.log" 2>&1
node scripts/backtest/report.js runs/v02b-on --seed 1 --reps 10000
```

The halt and pauses are the log's `RISK LIMIT` lines (the log is not committed); trades, R, fees and funding come from
`tradelog.csv` (gross R is `r_multiple + fees_r - funding_r`); taker entries are the entry fills in `ledger.json` with
`liquidity` `taker`; blocked brackets, removed trades and the slow trend come from `decisions.json` (`blockedUid` and
`slowTrend`) matched by bracket uid against the gate-off run's `tradelog.csv`. The run had a watchdog that sends
`SIGTERM` after 6 hours; it took 451 s.

The comparison figures below come from this script, saved as `$CFG/compare.js` and run with the two run folders
(`node "$CFG/compare.js" runs/v03b-reversal runs/v02b-on`). `$CFG` is any folder outside the repo
(`export CFG=<folder>`). `runs/` is git-ignored, so the gate-off folder `runs/v03b-reversal` must first be made with
the #187 reversal command in [variant-zone-break.md](variant-zone-break.md). The script splits `tradelog.csv` on
commas, which holds for these files (no field is quoted).

```js
const fs = require('fs');
const [off, on] = process.argv.slice(2);
const csv = (d) => {
    const [head, ...rows] = fs.readFileSync(`${d}/tradelog.csv`, 'utf8').trim().split('\n').map(l => l.split(','));
    return rows.map(r => Object.fromEntries(head.map((h, i) => [h, r[i]]))).filter(t => t.r_multiple !== '');
};
const mean = (ts, f) => (ts.reduce((a, t) => a + f(t), 0) / ts.length).toFixed(3);
const net = t => +t.r_multiple;
const gross = t => +t.r_multiple + +t.fees_r - +t.funding_r;
const [a, b] = [csv(off), csv(on)];
const dec = JSON.parse(fs.readFileSync(`${on}/decisions.json`, 'utf8'));
const blocked = new Map();
dec.filter(d => d.blockedUid).forEach(d => { if (!blocked.has(d.blockedUid)) blocked.set(d.blockedUid, d.time); });
const offHalt = Date.parse(a[a.length - 1].exit_time);
const onLast = Date.parse(b[b.length - 1].entry_time);
const times = [...blocked.values()];
console.log('brackets blocked', blocked.size, 'before gate-off halt', times.filter(t => t <= offHalt).length,
    'before gate-on last entry', times.filter(t => t <= onLast).length);
const removed = a.filter(t => blocked.has(t.uid));
console.log('removed', removed.length, 'shorts', removed.filter(t => t.side === 'short').length,
    'mean R', mean(removed, net));
const inA = new Set(a.map(t => t.uid));
const only = b.filter(t => !inA.has(t.uid));
console.log('in both', b.length - only.length, 'gate-on only', only.length, 'mean R', mean(only, net));
const same = b.filter(t => Date.parse(t.entry_time) <= offHalt);
console.log('same period', same.length, 'long', same.filter(t => t.side === 'long').length,
    'wins', same.filter(t => net(t) > 0).length, 'net', mean(same, net), 'gross', mean(same, gross));
const days = new Map();
dec.forEach((d) => {
    if (d.slowTrend && d.slowTrend.barTime !== null) days.set(d.slowTrend.barTime, d.slowTrend.direction);
});
const dirs = [...days.entries()].sort((x, y) => x[0] - y[0]).map(e => e[1]);
console.log('daily bars', dirs.length, 'sign changes', dirs.filter((d, i) => i > 0 && d !== dirs[i - 1]).length);
```

Its output on the two run folders:

```text
brackets blocked 20721 before gate-off halt 360 before gate-on last entry 1320
removed 15 shorts 15 mean R -0.321
in both 8 gate-on only 74 mean R -0.374
same period 8 long 8 wins 0 net -1.103 gross -1.017
daily bars 1212 sign changes 68
```

### Results, full range

Gate on: trial `tr_34560fef56a79846` (`eval/trials/v02b-slow-trend-full-range.jsonl`), finished with a clean tree at
commit 6e7f5ee (master a0bd226 plus the documentation commit above), all 3,464,640 bars replayed. Gate off: trial
`tr_a19c7420c61d42a2` (issue #187, `eval/trials/v03b-zone-break-full-range.jsonl`, merged in PR #240), at commit
45d7464 (master 6da8ac0 plus a documentation commit), not run again (above). Reports from `npm run backtest:report`
(seed 1, 10,000 draws). Measured on one machine, not reproduced by CI.

**Both runs were halted by the drawdown limit in 2019, so neither covers the range.** No trade happened after
2019-12-08: the results by year are 2019 only (2020 to 2025: no trades). Under
[go-no-go/preregistration.md](go-no-go/preregistration.md) (section 1, "Risk limits in force during every backtest",
item 2) a halt in a test window fails a candidate; both configurations would fail on that ground alone.

| | Gate off (`zone-baseline`) | Gate on (`v02-slow-trend`) |
|---|---|---|
| Trial | `tr_a19c7420c61d42a2` | `tr_34560fef56a79846` |
| Halt | drawdown 15.23% (limit 15%), equity 0.8716 BTC against a high-water mark of 1.0281, with the last trade's exit, 2019-07-22 17:04 UTC | drawdown 15.17%, equity 0.8524 against 1.0049, with the last trade's exit, 2019-12-08 09:02 UTC |
| Pauses before the halt | 1 daily-loss (3%), 2 loss-streak (5 losses in a row) | 7 loss-streak |
| First and last entry | 2019-06-04 13:05 to 2019-07-22 16:31 UTC | 2019-07-16 05:01 to 2019-12-08 09:00 UTC |
| Trades (long / short), wins | 23 (8 / 15), 3 | 82 (27 / 55), 16 |
| Exits by reason | stop 20, target 3 | stop 62, target 16, breakeven_stop 4 |
| Mean R before fees and funding | -0.49 | -0.21 |
| Fees, mean R | 0.10 | 0.23 |
| Expectancy, net mean R (95% weekly block bootstrap) | -0.593 (-0.954 to -0.039; 7 weekly blocks, too few to rely on) | -0.445 (-0.808 to 0.008; 20 weekly blocks, too few to rely on) |
| Win rate (95% Wilson) | 13.0% (4.5% to 32.1%) | 19.5% (12.4% to 29.4%) |
| Smallest detectable edge, R | 0.85 | 0.59 |
| Entries filled as taker | 0 of 23 | 0 of 82 |
| Equity at the end, BTC; Sharpe in BTC over 2,407 daily returns | 0.8716; -0.89 | 0.8524; -0.52 |

**The trades the gate removed.** The gate-on run blocked 20,721 distinct brackets over the whole replay (the engine
keeps queuing and scoring after a halt): 360 before the gate-off run's halt and 1,320 before its own last entry. 15 of
the gate-off run's 23 trades were brackets the gate blocked, all shorts, with a mean of -0.321 R. 8 trades are in both
runs; 74 are in the gate-on run only, with a mean of -0.374 R. One bracket is open at a time, so the gated run is not
the baseline minus some trades.

**The same period.** Up to the gate-off run's halt (2019-07-22 17:04 UTC) the gate-on run made 8 trades, all long,
none winning: -1.103 R a trade net, -1.017 R before costs. Over the same weeks the gate-off run lost -0.593 R a trade
in 23 trades. 8 and 23 trades are far too few to tell apart.

**The slow trend**, from the gate's decision records (1,212 daily bars with a record, none unknown): up from 2019-05-05
to 2019-08-15, then nine sign changes in short phases to 2019-09-18, then down from 2019-09-18 to 2020-01-12. The
gate-on run's trading period (2019-07-16 to 2019-12-08) holds the end of an up phase, a turn and most of a down
phase; over the whole replay the sign changed 68 times.

**What this shows.** Both rule sets lost money before and after costs over the part of 2019 each traded, and both
were halted, the gated run about four and a half months later than the ungated one. That is all the pair shows.
"Halted later" and "better per trade" are different claims: the two runs cover different periods (about 7 weeks
against about 21), the matched slice is 8 against 23 trades, and the per-trade difference (0.15 R net) is far inside
the smallest edge either count can detect. **Against the one-year result:** the one-year pair (2024-12 to 2025-11, on
an engine without PRs #184 and #207) was also halted (gate off) or stopped early (gate on, issue #192). The full range
does not change what it suggested, and does not add the years it was meant to add: with the risk limits on, as they
always are, neither run reached 2020. **Against the benchmark:** the time-series momentum reference run covers the whole
range, 1 BTC to 3.33 BTC long-short with a Sharpe of 0.95 in BTC ([benchmark-tsmom.md](benchmark-tsmom.md), "Reference
run", commit 945d378); the gated zone run traded five months of it and lost 14.8% of equity. The two are not a
like-for-like comparison: different periods traded, different engines, and the benchmark has no R.

## Rolling back

1. **Switch it off (no code change).** The gate acts only where a config or parameters object sets
   `"slowTrendGate": "on"`. Remove that key, or set it to `"off"`, in the backtest config file or in the `params`
   passed to `TradingLogic` or `StrategyEngine`. Absent or `"off"` is exactly the engine without the gate: the same
   normalised config, config hash and parameter hash (pinned by `__tests__/backtest.slowtrend-config.unit.test.js`).
2. **Remove the code.** `git revert` the pull request's merge commit on a branch. A plain revert also deletes
   `eval/trials/v02-slow-trend-gate.jsonl`, which this pull request adds, and a removed ledger file fails the ledger
   check ([eval-trials.md](eval-trials.md): trials are never deleted). Restore it in the same commit before you push:
   `git checkout <merge-sha> -- eval/trials/v02-slow-trend-gate.jsonl`, then
   `npm run eval:trials -- --against origin/master` must pass. The trial count does not go down.
