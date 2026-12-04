# Zone-break continuation (variant V03, `zoneTradeMode`)

The written strategy bets that price turns at a fresh supply or demand zone. The
[plan](plans/strategy-alignment-plan.md) (section 8, V03) lists the opposite bet on the same zones as "a strong
diagnostic": when a zone breaks, trade the continuation on the retest of the broken line. Run both on the same zones,
same data and same exits, and read the pair:

| Reversal (the strategy) | Break and retest (this variant) | What it suggests |
|---|---|---|
| loses | wins | The zones mark real levels, but the course trades them the wrong way round |
| loses | loses | The zones carry no usable information, either way round |
| wins | loses | Supports the course: price respects fresh zones |
| wins | wins | Both sides make money on the same levels: suspect the exits or the sample before the zones |

It is a variant, not a rule of the written strategy, so `eval/rules.json` does not list it. **Off by default.** A
config or a parameters object without `zoneTradeMode`, or with `"reversal"`, behaves exactly as before this variant:
the same normalised config, config hash and parameter hash (pinned in
`__tests__/backtest.zonebreak.unit.test.js`), and the same ledger, requests and decisions (the pinned replay tests are
unchanged). `"break_retest"` replaces the reversal trades: the two are never mixed in one run.

## The rule

At each LTF bar close, in place of the decision table's reversal trades:

1. **Zones.** The LTF zones the engine already detects (spec detection, `src/engine/zones.js`), unchanged. Nothing
   in the detection or the invalidation changes.
2. **Break.** The engine's own invalidation event with the reason "close beyond distal": a closed LTF bar closes
   above a supply zone's distal line or below a demand zone's. Only the bar that closed last counts: a bar still
   forming is never read, and a break found in older bars (for example in the history read at start-up) is never
   traded. A zone removed by the other invalidation reason (a close more than `invalidateDepth`, half the zone, into
   it without closing beyond the distal line) is not a break and is never traded.
3. **Fresh when broken.** The zone must be fresh on the closed bars before the breaking bar, under the engine's
   freshness rules (spec: no visit since its leg-out, `freshMaxVisits` 0). The breaking bar is not read. With the
   default rules this means the first bar to reach the zone also closes beyond it: any earlier visit makes the zone
   not fresh.
4. **Continuation-pattern zones** (rally-base-rally, drop-base-drop) count when the engine detects them. It does not
   by default (`allowContinuation` is off), so the runs below have none.
5. **Direction.** A supply zone broken upward is bought; a demand zone broken downward is sold.
6. **Entry.** A limit at the broken zone's distal line (the old far side, now expected to hold), moved
   `entryOffsetTicks` toward price as every limit entry is (default 0). It is queued at the break bar's close and
   handled by the existing order management: like every queued bracket it goes out at the next LTF update once price
   is within `queuedEntryReadyFraction` (1/3) of the reward from the entry, one bracket per instrument, through the
   risk-limit choke point, and is cancelled by the existing missed-entry rule once price runs `missedEntryFraction`
   (1/3) of the reward toward the target. Since PR #184 (issue #179), a queued limit entry that finds price at or past
   its entry toward the stop is not sent and leaves the queue; that applies to break brackets too.
7. **Stop.** Beyond the zone's proximal line (the other side of the broken zone) by the existing stop buffer:
   max(`stopBufferTicks` x tick, `stopBufferAtr` x ATR of the LTF), rounded away from the entry. So the risk is the
   zone's height plus the buffer, and the existing stop-distance sizing sizes it.
8. **Target and management.** The preset exit plan in R, unchanged (Plan #1 by default: breakeven at 2R, target 3R).
   A break has no opposing zone to aim at, so a plan without an R target (`zone_target`) is refused in this mode.
9. **Reward-to-risk minimum.** The existing filter (`exits.rewardRiskCheck`), with the plan's own R target as the
   room: Plan #1's 3R meets the 3:1 minimum, Plan #2 is its stated exception, and a `takeProfitAtR` under 3 with
   Plan #1 is refused.
10. **Retest window.** The setup ends after `RETEST_WINDOW_BARS` (8) closed LTF bars after the break bar, or at once
    when one of those bars closes back across the broken distal line (below it after a broken supply, above it after
    a broken demand). An entry still in the queue leaves it; an entry resting unfilled is cancelled (only the entry,
    as the missed-entry rule does; a filled trade is managed by its stop and target as usual). The check runs at
    each LTF update before the queue is placed, on closed bars only. A bar that both fills the limit and closes back
    inside leaves the trade in place: the fill came first.
11. **Not applied.** The curve, the trend, the decision table and the odds-enhancer minimum: their cells and scores
    are reversal rules (the table's cells name which zone to fade), and no source gives them for breaks.

Both decision paths apply it: `TradingLogic.determineTrades` (live and backtest) calls `determineBreakTrades`, and
`StrategyEngine.evaluate` calls `decideBreakTrades`. Both call the one pure module `src/engine/zonebreak.js`; the
window lives in `TradeManager.expireBreakRetests`. The parity tests run both paths on the same bars in both modes.

**Record.** The decision record (`decisions.json`) of a break bracket has `zoneTradeMode: "break_retest"`,
`zone` (the broken zone's type), `oddsEnhancerScore: null` and `breakRetest`: the broken zone's first base bar time
(`zoneTime`), type, pattern, proximal and distal lines, the break bar's time and close, the direction and the window.
The bracket uid's target-zone slot holds the break bar's time (a break has no target zone), so the uid is unique per
zone and break; its entry-zone slot holds the broken zone's time as usual.

## Parameters

| Parameter | Value | Source |
|---|---|---|
| `zoneTradeMode` | absent or `"reversal"` (default), `"break_retest"` | The switch. Not added to `DEFAULT_PARAMS`, so the parameter hash of every run without it is unchanged |
| Break event | the existing invalidation, reason "close beyond distal", LTF bar that closed last | Research default. The task fixes the break as the engine's existing invalidation event, so the variant reads exactly the zones the reversal rules read. The spec's invalidation itself is a research default, low confidence (spec section 5.1) |
| Fresh when broken | spec freshness on the bars before the breaking bar | Research default; the hypothesis is about fresh zones, as the reversal rules are |
| Zone timeframe | LTF only | Research default. The reversal baseline reads the LTF zone in every cell of the decision table (`contextRules: 'spec'`, itself a research default), so the same zones are the LTF's |
| Entry | limit at the distal line, plus `entryOffsetTicks` (0) | Research default (the task's reading: the old far side is the line expected to hold). No source gives a break-and-retest entry |
| Stop | proximal line plus the stop buffer, `stopBufferTicks` 2, `stopBufferAtr` 0.1 | Research default for the line; the buffer values are the existing research defaults (spec section 11.2, item 19) |
| Target and management | the preset plan, `exitPlan` plan1 (breakeven 2R, target 3R) | The existing provisional default (decision D2; spec section 11.3), unchanged |
| `RETEST_WINDOW_BARS` | 8 closed LTF bars, fixed in code | Research default, fixed before any run and never swept. Reason: the bracket goes out one LTF bar after the break (the queue is placed at the next update), so a window of n bars leaves the limit resting for at most n - 1 bars. Eight bars is two bars of the daily preset's ITF (15-minute LTF, 60-minute ITF): long enough for a pullback on the trend timeframe to come back to the line, short enough that a fill is still a test of this break and not a later, unrelated return. On the hourly preset (5-minute LTF) it is 40 minutes. Another value would be another trial in the same family |
| Close back inside | a close strictly across the distal line | Research default, the task's reading |
| Matrix, curve, trend, odds-enhancer minimum | not applied | Research default: they are reversal rules |
| Reward-to-risk minimum | the existing filter, room = the plan's R target | `minRewardRiskRatio` 3 and the Plan #2 exception (spec sections 11.2, 11.3, item 21) |
| Settings it refuses | `exitRules: 'legacy'`, a plan with no R target, `entryMode: 'confirmation'`, `sizingMode: 'legacy'` | Each would change what the trade is (no buffer, no target, a market entry, or a size from the odds score, which a break does not have) |

No source was found for any number in the rule: the plan and the spec name the hypothesis but give no rule for it
(searched for "break", "retest" and "breakout" in `wiki/TradingStrategyDoc_text_only.md` and the plan; the only hit
is the order-type table's mention of stop-limit orders for breakouts, which is not a break-and-retest rule).

Live: the mode is engine code and runs wherever the engine runs, so it is not refused outside a backtest. It adds no
new way to trade: its brackets go through the same queue, placement, sizing, risk limits (T24) and live-trading gate
as every other bracket, and the only extra order action is cancelling its own unfilled entry, with the same call the
missed-entry rule uses. Nothing turns it on unless a parameters object or config sets it. The retest window is
kept in memory only (`TradeManager.breakRetests`): after a restart a resting break entry has no window, and only the
missed-entry rule would cancel it. Settle that before the mode runs on a live bot.

## Lookahead

- A break is known only at the close of its bar: `zonebreak.newBreaks` takes only a bar that has closed, and only
  the one that closed last.
- Freshness reads only the closed bars before the breaking bar; the ATR for the buffer reads closed bars.
- The limit is placed after the break bar's close (at the next LTF update), and the simulated broker fills an order
  only from the bar after it was placed.
- The window reads closed bars only.
- `__tests__/backtest.zonebreak.unit.test.js` replays two bar series that are equal up to the bar after the break and
  differ after it: every decision and every request up to then is the same.

## What it tests, and what it cannot

- **Tests:** whether trading through fresh zones that break does better or worse than fading the same fresh zones,
  with the same exits, sizing and costs.
- **Cannot:** separate "this reading of break-and-retest" from "break-and-retest in general". The window, the entry
  line and the freshness requirement are research defaults; a loss here rejects this rule, not every breakout rule.
- **Not the same trades.** The two runs share zones, not trades. One bracket is open at a time, so a trade in one run
  can block a different one; the pair compares two rule sets on one market, not matched trades.
- **Small samples.** Break trades need a fresh zone broken by the first bar that reaches it; reversal trades need the
  decision table and the odds-enhancer minimum. Either count can be small. The report gives the smallest edge each
  count can tell from zero; a difference inside both intervals is no evidence either way.
- **Fills.** A limit at the broken line fills when price trades through it, with no queue-position model. Retests
  that only touch the line and turn are the ones a real order may miss, so the simulated fills can be kinder than
  live ones.

## Real-data runs (fixed before the first run)

Fixed on 2026-12-03, before any run of this variant. Exactly two configurations, run once each, at the same time,
identical except for the mode:

1. **Reversal**, family `zone-baseline`: the unchanged rules. The settings are the ones pull requests #159 (V02, open)
   and #161 (V08a, merged) pre-registered for their `zone-baseline` runs on the same host (every rule switch at its spec
   value: no switch set, the `daily` preset, the engine defaults, no `broker` key, funding from the fetched history), so
   the baselines are comparable. Only `purpose` differs, and it is not in the config hash. This run is on this branch's
   code, with the switch absent.
2. **Break and retest**, family `v03-zone-break`: the same config plus `"zoneTradeMode": "break_retest"`.

```json
{
  "family": "zone-baseline",
  "purpose": "V03 pair, reversal: every rule switch at its spec value, BTC-PERPETUAL, daily preset, default costs",
  "instrument": "BTC-PERPETUAL",
  "data": {"manifest": "data/deribit/BTC-PERPETUAL/1/manifest.json"},
  "fundingHistory": "data/deribit/BTC-PERPETUAL/funding.csv",
  "from": "2024-12-01",
  "to": "2025-12-01",
  "timeframes": "daily",
  "startingEquityBTC": 1
}
```

The break config is the same with `"family": "v03-zone-break"`, `"purpose": "V03 pair, break and retest: ..."` and
`"zoneTradeMode": "break_retest"`.

- **Instrument and data:** BTC-PERPETUAL, the 1-minute candles and the funding history fetched with
  `--to 2025-12-01` ([benchmark-tsmom.md](benchmark-tsmom.md), "Running it").
- **Costs:** the simulated broker's defaults (no `broker` key: maker 0.015% on limit fills that rested, taker
  0.035% on stop, market and marketable-on-arrival fills, 2 ticks of slippage on stops and market orders;
  [backtest-simbroker.md](backtest-simbroker.md)), with funding from
  the fetched history.
- **Range: 2024-12-01 to 2025-12-01**, the range of the merged breadth run (PR #157). The zone engine loads 93 days
  of history before `from`; the 1-minute data starts in 2018, so the warm-up fits. The range ends at the holdout
  boundary.
- **Change of range, before any result.** The first commit of this page (1244f0c) named the full research range,
  2019-05-01 to 2025-12-01, with a 6-hour cap per run and this one-year range as the fallback. Both full-range runs were
  started on 2026-12-03 and stopped by hand after a few minutes, at 520,000 and 1,080,000 of about 3.4 million bars,
  before either produced any result: trial `tr_a4f28656f653a916` (reversal, `zone-baseline`) and trial
  `tr_dbe54542459ee38d` (break and retest, `v03-zone-break`). They stay in the trial ledger as abandoned. The reason is
  run time alone: the engine's cost per bar grows with the length of the run (issue #134), a full-range zone run was
  projected at about 5 hours on the host that runs these, and a background command in the tool that drives these runs is
  stopped after 2 hours (other full-range zone runs on the same host were stopped that way after about 2.0 of 3.4
  million bars, with no result). The one-year runs reported below took 98.7 s (reversal) and 39.0 s (break and retest)
  of wall time (`wall_seconds` in their trial records). The switch was decided on run time, before any result of these
  configurations existed; nothing else in the configurations changed. The full range is follow-up issue
  [#187](https://github.com/gitchrisqueen/trading-app/issues/187) (V03b, depends on #134).
- **What is reported for both, side by side,** from `npm run backtest:report` on each run folder: trade count,
  expectancy in R with its 95% weekly block-bootstrap interval, win rate, profit factor, maximum drawdown, results by
  year, and the smallest edge each count can tell from zero ([backtest-metrics.md](backtest-metrics.md)). Then a plain
  statement of which reading in the table at the top the pair supports, and how weakly.

**What one year, or one market regime, cannot show.** One year of BTC is one regime.
A break-and-retest rule is a momentum rule; a reversal rule is a mean-reversion rule. A trending year favours the
first and a range-bound year the second, so one year can make either look right for reasons that have nothing to do
with zones. A year also holds few trades of either kind, so the intervals are wide and the smallest edge the counts
can detect is large. The pair over one year describes that year; it is not evidence about the zones in general.

## Results

Run on 2026-12-03 at commit 52190f3, BTC-PERPETUAL, `from` 2024-12-01 to `to` 2025-12-01, the configurations above,
read from each run's log (`RISK LIMIT` lines), `tradelog.csv` and `npm run backtest:report`. Trials
(`eval/trials/v03-zone-break.jsonl`): `tr_af2ba45e8182ce4e` (reversal, `zone-baseline`) and `tr_f1405eb584e8cbd8`
(break and retest, `v03-zone-break`), both finished. The two full-range starts named above are abandoned. Both runs
were made before PR #184 (issue #179) changed how a queued limit entry is handled and before PR #207 (issue #193)
made the queue keep one bracket per zone pair, so they show the engine without those rules; the full-range runs of
#187 (below) used the engine with them. A break bracket is queued without an odds-enhancer score, so #207's re-scoring
never drops it; its zone pair (the broken zone and the break bar) is its own.

**Both runs were halted by the drawdown limit, so neither covers the year.** The risk limits of PR #145 run in every
backtest and the config cannot turn them off ([risk-limits.md](risk-limits.md)). A halt refuses every later entry,
so each figure below is the record up to its halt, and the two sides cover different periods. Under
[the go/no-go pre-registration](go-no-go/preregistration.md) (section 1, "Risk limits in force during every
backtest", item 2), a halt in a test window fails a candidate ("halted by drawdown"); both configurations would fail
on that ground alone.

| | Reversal (`zone-baseline`) | Break and retest (`v03-zone-break`) |
|---|---|---|
| Halt | drawdown 15.51% (limit 15%), equity 0.8472 BTC against a high-water mark of 1.0027 BTC, after the exit at 2025-01-21 11:10 UTC | drawdown 15.45% (limit 15%), equity 0.9598 BTC against a high-water mark of 1.1351 BTC, after the exit at 2025-04-22 02:28 UTC |
| Pauses before the halt | 2 daily-loss (3.14%, 3.30%), 3 loss-streak (5 losses) | 6 loss-streak (5 losses) |
| First and last entry | 2024-12-22 20:04 to 2025-01-21 11:05 UTC | 2024-12-01 12:18 to 2025-04-22 01:47 UTC |
| Period traded (from `from` to the halt) | about 7 weeks | about 20 weeks |
| Trades, wins | 35, 4 | 91, 27 |
| Exits by reason | 30 stop, 4 target, 1 breakeven stop | 61 stop, 27 target, 3 breakeven stop |
| Gross R, then fees, funding and net R (signed contributions) | -18.45, -14.36, +0.16, -32.64 | +19.90, -25.90, -0.09, -6.10 |
| Expectancy, net R per trade (95% weekly block bootstrap) | -0.933 (-1.567 to -0.661) | -0.067 (-0.432 to 0.318) |
| Win rate (95% Wilson) | 11.4% (4.5% to 26.0%) | 29.7% (21.3% to 39.7%) |
| Profit factor | 0.25 | 0.93 |
| Max drawdown, cumulative R | 32.64 | 20.95 |
| Smallest edge the count can tell from zero (95%, 80% power) | 0.682 R | 0.563 R |

R is net of fees, funding and slippage against the planned stop ([backtest-metrics.md](backtest-metrics.md)): gross R
plus the (negative) fees and the funding is net R. The report's own warnings apply to both: each count is under the
100-trade floor, and each bootstrap interval rests on fewer than 30 weekly blocks (5 for the reversal run, 22 for the
break run), so it is probably too narrow. The break run queued 859 break brackets; the retest window, the queue's
readiness rule, the missed-entry rule, one bracket at a time and the pauses left 91 trades.

**Reading.** Only this far:

- On these runs the reversal rules lost: -0.933 R per trade net, an interval wholly below zero (even allowing that it
  is too narrow), and the drawdown halt after about seven weeks.
- The break-and-retest rules lost less per trade (-0.067 R net, an interval that holds zero) and were halted later.
  That is not an edge: the measured figure is far inside the 0.563 R this count can detect, and fees alone (25.90 R)
  were larger than the gross profit (19.90 R). "Halted later" and "better per trade" are different claims, and the
  two sides cover different periods (about 7 weeks against about 20), so the per-trade figures are not a
  like-for-like comparison of the same market.
- Of the four rows in the table at the top, the pair supports none of "break wins" or "reversal wins". It is
  closest to "neither": the reversal rules lost and the break rules did not make money after costs, on the part of
  one year each was allowed to trade. The evidence is weak: one regime, 35 and 91 trades, different periods, and
  both runs stopped by a halt. The full range is issue #187.

## Full research range (V03b, issue #187)

Fixed on 2026-12-03, before either full-range run started. No code and no parameter changes: the same two
configurations as "Real-data runs" above, with only the range changed back to the full research range.

- **Range: 2019-05-01 to 2025-12-01**, the range this page first named (commit 1244f0c), ending at the holdout
  boundary. Everything else is the config above: BTC-PERPETUAL, the `daily` preset, default broker costs, funding
  from the fetched history, 1 BTC starting equity, no rule switch set. The break run adds only
  `"zoneTradeMode": "break_retest"`. `purpose` names the range; it is not in the config hash.
- **Engine.** Master after PR #177 (issue #134, bounded bar maps), which also holds PR #184 (issue #179) and PR
  #207 (issue #193). The one-year results above were made before #184 and #207, so the two ranges also differ in
  engine and are not one table.
- **Run time.** One run is started first as a timing probe; its replay speed over the first minutes gives a
  projected total. Each run keeps the 6-hour wall-clock cap this page first named; a run that passes it is
  stopped and stays in the ledger as abandoned.
- **Reported, side by side:** as listed above, plus each run's drawdown halt and pauses (from its `RISK LIMIT`
  log lines), its first and last entry, mean R before fees and funding, and how many entries filled as taker
  (issue #179). The two full-range runs are not compared with the one-year runs in one table.

**How the runs were made.** Each config is the JSON in "Real-data runs" above with `"from": "2019-05-01"` and
`"to": "2025-12-01"`; the break config also has `"zoneTradeMode": "break_retest"` (config hashes `9077656d…` for the
reversal and `0447fe94…` for the break, in the trial records). From the repo root, with the data fetched under `data/`
as [benchmark-tsmom.md](benchmark-tsmom.md) ("Running it") describes and the code committed. The two config files and
the logs live in a folder outside the repo (`$CFG` below): the run command refuses a working tree with changes or
untracked files that are not git-ignored (the trial ledger aside) unless `--allow-dirty` is given, which these runs
did not use (their trial records show a clean tree).

```bash
node --max-old-space-size=12000 scripts/backtest/run.js --config "$CFG/v03b-reversal.json" --run-id v03b-reversal \
  > "$CFG/v03b-reversal.log" 2>&1
node --max-old-space-size=12000 scripts/backtest/run.js --config "$CFG/v03b-break.json" --run-id v03b-break \
  > "$CFG/v03b-break.log" 2>&1
node scripts/backtest/report.js runs/v03b-reversal --seed 1 --reps 10000
node scripts/backtest/report.js runs/v03b-break --seed 1 --reps 10000
```

- **Outputs.** Each run writes `runs/<run id>/` (git-ignored: `ledger.json`, `requests.json`, `decisions.json`,
  `manifest.json`; the report adds `tradelog.csv`, `metrics.json` and `report.md`) and appends its trial to
  `eval/trials/<branch>.jsonl`, which is committed. The logs are not committed.
- **Where each figure comes from.** The halt and the pauses: `grep 'RISK LIMIT' <log>`, one line per event, in order
  (the halt is the `drawdown` line; its time is the exit of the last trade in `tradelog.csv`, the trade whose loss
  tripped it). First and last entry, exits by reason, gross R, fees and funding: `tradelog.csv` (`entry_time`,
  `exit_reason`, `r_multiple`, `fees_r`, `funding_r`; gross R is `r_multiple + fees_r - funding_r`). Taker entries:
  entry fills in `ledger.json` (label ending `|entry`) with `liquidity` `taker`. Everything else: `report.md` and
  `metrics.json`. The timing probe sampled the log's last `Replayed <n> bars` line once a minute.
- **The 6-hour cap and a run that dies.** The cap was a watchdog around each run that sends `SIGTERM` to the node
  process once 6 hours have passed (neither run came near it). A killed run writes nothing after its `started`
  record, so the ledger counts it as an abandoned trial; keep it, never edit the ledger. The run command refuses an
  existing run folder ("already exists; pick another --run-id"), so a rerun takes a new run id and is a new trial.
  Keep the dead run's folder as evidence until its pull request names the abandoned trial.

### Results, full range

Run on 2026-12-03 at commit 45d7464 (master 6da8ac0 plus the documentation commit above; no code change),
BTC-PERPETUAL, `from` 2019-05-01 to `to` 2025-12-01, read from each run's log (`RISK LIMIT` lines), `tradelog.csv`,
`ledger.json` and `npm run backtest:report` (seed 1, 10,000 draws). Measured on one machine, not reproduced by CI.
Trials (`eval/trials/v03b-zone-break-full-range.jsonl`): `tr_a19c7420c61d42a2` (reversal, `zone-baseline`) and
`tr_4e2f135285c616b0` (break and retest, `v03-zone-break`), both finished, with a clean tree. Both replayed all
3,464,640 bars.

**Run time.** The reversal run was the timing probe: it replayed 2.69 million bars in its first 300 s (about 9,000
bars a second), which projected about 7 minutes for the whole range. It took 470 s; the break run took 1,564 s on the
same machine, with other runs sharing it. Before PR #177 a full run was projected at about 5 hours.

**Both runs were halted by the drawdown limit in 2019, so neither covers the range.** After its halt a run places no
entry for the rest of the 6.6 years: every trade of both runs exited in 2019, and the results by year are 2019
only (2020 to 2025: no trades). Under [the go/no-go pre-registration](go-no-go/preregistration.md) (section 1,
"Risk limits in force during every backtest", item 2) a halt in a test window fails a candidate; both configurations would
fail on that ground alone.

| | Reversal (`zone-baseline`) | Break and retest (`v03-zone-break`) |
|---|---|---|
| Halt | drawdown 15.23% (limit 15%), equity 0.8716 BTC against a high-water mark of 1.0281, after the exit at 2019-07-22 17:04 UTC | drawdown 15.15%, equity 0.8530 BTC against 1.0054, after the exit at 2019-08-10 13:17 UTC |
| Pauses before the halt | 1 daily-loss (3.01%), 2 loss-streak (5 losses) | 1 daily-loss (3.02%), 5 loss-streak |
| First and last entry | 2019-06-04 13:05 to 2019-07-22 16:31 UTC | 2019-05-03 13:47 to 2019-08-10 13:05 UTC |
| Trades, wins | 23, 3 | 45, 8 |
| Exits by reason | 20 stop, 3 target | 37 stop, 8 target |
| Gross R, then fees, funding and net R (signed totals) | -11.27, -2.39, +0.01, -13.65 | -14.34, -7.51, -0.12, -21.97 |
| Mean R before fees and funding; fees, mean R | -0.49; 0.10 | -0.32; 0.17 |
| Entries filled as taker | 0 of 23 | 0 of 45 |
| Expectancy, net R per trade (95% weekly block bootstrap) | -0.593 (-0.954 to -0.039), 7 weekly blocks | -0.488 (-0.934 to -0.070), 15 weekly blocks |
| Win rate (95% Wilson) | 13.0% (4.5% to 32.1%) | 17.8% (9.3% to 31.3%) |
| Profit factor | 0.39 | 0.51 |
| Max drawdown, cumulative R | 16.91 | 21.97 |
| Results by year (exit year) | 2019: 23 trades, -13.65 R; 2020 to 2025: none | 2019: 45 trades, -21.97 R; 2020 to 2025: none |
| Smallest edge the count can tell from zero (95%, 80% power) | 0.849 R | 0.686 R |

Both counts are under the 100-trade floor, and both intervals rest on fewer than 30 weekly blocks, so the report marks
them too rough to say whether they exclude zero. No entry filled as taker: since PR #184 a queued limit entry is no
longer sent as a stop-market order once price is inside its zone (issue #179), so the fees here are maker fees on
entry and taker fees on stops. The default fee rates are the venue's commissions read on 2026-12-02, not
its 2019 schedule ([backtest-simbroker.md](backtest-simbroker.md)); gross R was negative in both runs, so the sign does not depend on
them.

**Reading.** Only this far:

- Both rule sets lost before costs as well as after: -0.49 R and -0.32 R a trade gross. Costs did not turn a winner
  into a loser in either run.
- Of the four rows in the table at the top, the pair is closest to "loses, loses". What it shows is no detectable
  edge either way round in the months each run traded, not that the zones carry no information: a 3R target needs
  about 25% winners to break even before costs, and both win-rate intervals hold 25%. The evidence is weak: one
  stretch of mid-2019 (about 7 weeks of trading for the reversal run and 14 for the break run, different periods),
  23 and 45 trades, and both measured means inside the smallest edge their counts can detect.
- The full range does not answer the question it was meant to: with the risk limits on, as they always are, neither
  rule set reached 2020. Six of the 6.6 years were not traded. A result over those years needs a run that is not
  halted, which the config cannot ask for.
- The one-year runs above (2024-12 to 2025-11, on an engine without #184 and #207) were also both halted. They and
  these runs cover different periods on different engines and are not one comparison.

## Rolling back

`git revert` the pull request: it adds the module, the switch, the window check and tests; with the switch absent the
engine and every hash are master's. The trial records stay in `eval/trials/` ([eval-trials.md](eval-trials.md)); a
revert does not lower the trial count.
Reverting the V03b pull request (issue #187) removes only its section above, its trial file and the regenerated
leaderboard; it changed no code. Its trials still count, as above.
